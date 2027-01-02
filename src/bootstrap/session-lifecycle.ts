import { sanitizeLvUserError } from "@/libs/lv-notice-kit";
/**
 * 闪卡复习会话与状态机生命周期调度器（Session Lifecycle）
 * 统管 Revlog 读写追加、定时防抖排空、WebSocket 过滤同步、灾备恢复与多端重载。
 */

import { lvLog } from "@/libs/log";
import { tx } from "@/libs/i18n-tx";
import { localDate, appendRevlog as doAppendRevlog, rollbackLastRevlogEntry, calcStreak, emptyRevlog, DEFAULT_LEECH_THRESHOLD, type RevlogEntry } from "@/core/revlog";
import {
    RevlogShardBatchWriter,
    compactOwnRevlogShards,
    legacyFallbackDedupKey,
    loadAndMergeRevlogWithShards,
    purgeRevlogShards,
    resolveRevlogDeviceId,
    type RevlogMigrationReport,
    type RevlogShardStorage,
    type ShardedRevlogMeta,
} from "@/core/revlog-shards";
import { createPluginRevlogShardStorage } from "@/api/revlog-shard-storage";
import { setBlockAttrs } from "@/api/siyuan";
import { buildLeechAttrs } from "@/core/block-attributes";
import { invalidateDueCache } from "@/api/due-shared";
import { detectFlashcardV2Result } from "@/api/v2-detect";

import { syncReviewCheckinProgress } from "@/core/checkin-sync";
import { logCheckinEventOutcome } from "@/libs/ecosystem-bridge-kit";
import { getCardsBridgeCallerProof } from "@/core/bridge-caller-proof";
import {
    normalizeNativeCardAction,
    normalizeFlashcardV2CardShown,
    normalizeFlashcardV2RatingCompleted,
    normalizeFlashcardV2Undone,
    sanitizeRevlogBlockID,
    NativeEventDeduper,
    type CardBlockLookup,
} from "@/core/native-events";
import { LV_EVENTS, reviewedEvent, streakChangedEvent, storesChangedEvent } from "@/libs/events";
import { loadHubServices } from "@/bootstrap/chunk-loaders";
import { confirmDialogBool } from "@/libs/dialog";
import { applyRestoreTransaction } from "@/core/data-transfer";
import { REVLOG_DATA } from "@/bootstrap/storage-keys";

/** 墓碑压缩周期：每 6 小时折叠一次本机分片中的已撤销条目（只在有降维空间时改写落盘） */
const REVLOG_COMPACT_INTERVAL_MS = 6 * 60 * 60 * 1000;

function cloneStore<T>(value: T): T {
    return JSON.parse(JSON.stringify(value));
}

const todayDate = () => localDate(Date.now());

export class SessionLifecycleService {
    private readonly plugin: any;
    private readonly nativeDeduper = new NativeEventDeduper();
    private readonly v2SourceIdByCard = new Map<string, string>();
    /** 懒建的 V2 卡源索引 cardID→blockID 查询口（见 getCardBlockLookup） */
    private cardBlockLookup: CardBlockLookup | null = null;
    private revlogShardStorage: RevlogShardStorage | null = null;
    private revlogShardWriter: RevlogShardBatchWriter | null = null;
    private revlogDeviceId = "";
    private knownShardKeys = new Set<string>();
    private revlogCompactTimer: ReturnType<typeof setInterval> | null = null;
    private revlogMetaMarkedSharded = false;
    private revlogDirty = false;
    private revlogRetryTimer: ReturnType<typeof setTimeout> | null = null;
    private revlogRetryCount = 0;
    private eventIdByEntryKey = new Map<string, string>();
    /** 后台窗口攒下的 syncMergeResult：可见时补刷角标与仓储广播 */
    private pendingForegroundRefresh = false;
    private foregroundUnsub: (() => void) | null = null;

    constructor(plugin: any) {
        this.plugin = plugin;
    }

    public getDeviceId(): string {
        if (!this.revlogDeviceId) {
            this.revlogDeviceId = resolveRevlogDeviceId();
        }
        return this.revlogDeviceId;
    }

    public getShardStorage(): RevlogShardStorage {
        if (!this.revlogShardStorage) {
            this.revlogShardStorage = createPluginRevlogShardStorage(this.plugin);
        }
        return this.revlogShardStorage;
    }

    private getShardWriter(): RevlogShardBatchWriter {
        if (!this.revlogShardWriter) {
            this.revlogShardWriter = new RevlogShardBatchWriter(
                this.getShardStorage(),
                this.getDeviceId(),
                {
                    flushDelayMs: 2000,
                    flushLimit: 10,
                    onFlushed: (writtenKeys) => {
                        for (const k of writtenKeys) this.knownShardKeys.add(k);
                        this.plugin.scheduleVaultAutoBackup?.();
                    },
                },
            );
        }
        return this.revlogShardWriter;
    }

    public hasPendingRevlogWrites(): boolean {
        return Boolean(this.revlogDirty || this.plugin.saveRevlogTimer || this.revlogRetryTimer || this.revlogShardWriter?.hasPending());
    }

    public isRevlogDirty(): boolean {
        return this.revlogDirty || Boolean(this.revlogShardWriter?.hasPending());
    }

    public async hydrateRevlogShards(legacyRaw: unknown): Promise<RevlogMigrationReport | null> {
        try {
            const storage = this.getShardStorage();
            const deviceId = this.getDeviceId();
            const res = await loadAndMergeRevlogWithShards({
                storage,
                deviceId,
                legacyRaw,
                migrateLegacy: !this.plugin.storageCoordinator?.isSlotReadOnly?.(REVLOG_DATA),
            });
            this.plugin.revlog = res.revlog;
            this.plugin.revlogMutationVersion = (this.plugin.revlogMutationVersion ?? 0) + 1;
            this.plugin.persistedRevlogSnapshot = cloneStore(res.revlog);
            this.plugin.revlogMigrationReport = res.report;
            this.knownShardKeys = new Set(res.shardKeys);
            this.eventIdByEntryKey = res.eventIdByEntryKey;
            this.getShardWriter().setInitialSeq(res.maxSeqByDevice[deviceId] ?? 0);

            const rawObj = (legacyRaw && typeof legacyRaw === "object" ? legacyRaw : null) as Partial<ShardedRevlogMeta> | null;
            this.revlogMetaMarkedSharded = Boolean(rawObj?.sharded);

            if (
                (res.report.migratedCount > 0 || res.report.conflictCount > 0)
                && this.plugin.storageCoordinator
                && !this.plugin.storageCoordinator.isSlotReadOnly?.(REVLOG_DATA)
            ) {
                const metaPayload: ShardedRevlogMeta = {
                    version: 2,
                    sharded: true,
                    entries: [],
                    days: res.revlog.days,
                    knownCards: res.revlog.knownCards,
                    shardKeys: res.shardKeys,
                    preShardDays: res.revlog.days,
                    lastMigrationReport: res.report,
                };
                this.revlogMetaMarkedSharded = true;
                void this.plugin.storageCoordinator.save(REVLOG_DATA, metaPayload).catch(() => {});
            }
            this.scheduleShardCompaction();
            return res.report;
        } catch (err) {
            lvLog("warn", `[revlog-shards] hydrate failed, fallback to normalized revlog: ${sanitizeLvUserError(err)}`);
            return null;
        }
    }

    public async compactOwnShards(): Promise<{ compactedKeys: string[]; removedRecords: number }> {
        return compactOwnRevlogShards(this.getShardStorage(), this.getDeviceId());
    }

    /**
     * 定期墓碑压缩：只折叠本机分片里「已撤销 append + 其 rollback」死对与重复事件，
     * 绝不改写他端设备分片。启动期首轮水合成功后挂一个 6 小时定时器，插件卸载时注销。
     */
    private scheduleShardCompaction(): void {
        if (this.revlogCompactTimer !== null) return;
        if (typeof setInterval !== "function") return;
        try {
            const timer = setInterval(() => {
                if (this.plugin?.isUnloading) return;
                void this.compactOwnShards().catch(() => {});
            }, REVLOG_COMPACT_INTERVAL_MS);
            (timer as { unref?: () => void }).unref?.();
            this.revlogCompactTimer = timer;
            this.plugin?.disposerRegistry?.register?.(() => this.disposeShardCompaction());
        } catch {
            this.revlogCompactTimer = null;
        }
    }

    public disposeShardCompaction(): void {
        if (this.revlogCompactTimer === null) return;
        try {
            clearInterval(this.revlogCompactTimer as unknown as number);
        } catch { /* 旁路 */ }
        this.revlogCompactTimer = null;
    }

    public isCardRelatedWsEvent(detail: any): boolean {
        if (!detail) return false;
        const cmd = detail.cmd;
        if (cmd === "syncMergeResult") return true;
        try {
            if (typeof detail.data === "string") {
                return /riff|custom-riff|custom-lv-question|flashcard|data-flashcard-source/i.test(detail.data);
            }
            if (Array.isArray(detail.data)) {
                for (let i = 0; i < detail.data.length; i++) {
                    const tx = detail.data[i];
                    if (!tx) continue;
                    const ops = tx.doOperations;
                    if (Array.isArray(ops)) {
                        for (let j = 0; j < ops.length; j++) {
                            const op = ops[j];
                            if (!op) continue;
                            const action = op.action;
                            if (action === "setAttr" || action === "updateAttrView") return true;
                            const opData = typeof op.data === "string" ? op.data : "";
                            if (opData && (opData.includes("custom-riff") || opData.includes("custom-lv-question") || opData.includes("flashcard") || opData.includes("riff"))) {
                                return true;
                            }
                        }
                    }
                }
                return false;
            }
            const raw = JSON.stringify(detail.data || "");
            return /riff|custom-riff|custom-lv-question|flashcard|data-flashcard-source/i.test(raw);
        } catch {
            return false;
        }
    }

    public onWsMain = (event: CustomEvent<any>): void => {
        try {
            const cmd = event?.detail?.cmd;
            if (cmd === "transactions" || cmd === "savedoc" || cmd === "syncMergeResult") {
                if (!this.isCardRelatedWsEvent(event.detail)) return;
                const hidden = typeof document !== "undefined" && document.hidden;
                if (hidden && cmd !== "syncMergeResult") return;
                // 后台窗口不丢 syncMergeResult：它会改变 V2 状态与全局到期口径，跳过就只能等下次启动才发现；
                // 后台只做状态重探与缓存失效（无 UI 开销），角标/事件广播推迟到回到前台补刷。
                if (hidden) {
                    this.pendingForegroundRefresh = true;
                    this.ensureForegroundRefreshHook();
                }
                this.scheduleCardDataRefresh(cmd, hidden);
            }
        } catch {}
    };

    /** 前台补刷：后台攒下的 syncMergeResult 在可见时一次性兑现（缓存失效 + 角标 + 仓储广播） */
    private flushPendingForegroundRefresh(): void {
        if (!this.pendingForegroundRefresh) return;
        this.pendingForegroundRefresh = false;
        try {
            invalidateDueCache();
            this.plugin.refreshDueBadge?.();
            (this.plugin.eventBus as any).emit(LV_EVENTS.storesChanged, storesChangedEvent());
        } catch {}
    }

    private ensureForegroundRefreshHook(): void {
        if (this.foregroundUnsub || typeof document === "undefined" || typeof document.addEventListener !== "function") return;
        const onVisible = () => {
            if (typeof document !== "undefined" && document.hidden) return;
            this.flushPendingForegroundRefresh();
        };
        document.addEventListener("visibilitychange", onVisible);
        this.foregroundUnsub = () => {
            try {
                document.removeEventListener("visibilitychange", onVisible);
            } catch {}
        };
        this.plugin?.disposerRegistry?.register?.(() => this.disposeForegroundRefreshHook());
    }

    public disposeForegroundRefreshHook(): void {
        this.foregroundUnsub?.();
        this.foregroundUnsub = null;
        this.pendingForegroundRefresh = false;
    }

    private scheduleCardDataRefresh(cmd: string, background: boolean): void {
        if (this.plugin.docSyncTimer) {
            clearTimeout(this.plugin.docSyncTimer);
        }
        this.plugin.docSyncTimer = setTimeout(() => {
            this.plugin.docSyncTimer = null;
            try {
                if (!background) {
                    invalidateDueCache();
                    this.plugin.refreshDueBadge();
                }
                if (cmd === "syncMergeResult") {
                    void detectFlashcardV2Result({ force: true, attempts: 2 }).then((result) => {
                        // 同步合并后宿主可能仍在后台加载闪卡：transient 时保留旧状态，等下一轮事件/启动重探。
                        if (result.transient) return;
                        if (!this.plugin.isUnloading && !this.plugin.isUnloaded) {
                            const prevState = this.plugin.flashcardV2?.state ?? null;
                            this.plugin.flashcardV2 = result.status;
                            if ((result.status?.state ?? null) !== prevState) {
                                invalidateDueCache();
                                if (!background) this.plugin.refreshDueBadge?.();
                                else this.pendingForegroundRefresh = true;
                            }
                            if (result.status?.state === "Active") {
                                void this.plugin.refreshV2SourceIndexSoon?.();
                            }
                        }
                    }).catch(() => {});
                }
                if (!background) {
                    (this.plugin.eventBus as any).emit(LV_EVENTS.storesChanged, storesChangedEvent());
                }
            } catch {}
        }, 1500);
    }

    public onNativeCardAction = (event: CustomEvent): void => {
        try {
            const normalized = normalizeNativeCardAction(event?.detail, Date.now());
            if (!normalized) {
                lvLog("warn", "[native] dropped");
                return;
            }
            if (this.nativeDeduper.seen((event?.detail as any)?.eid, normalized.cardID, normalized.ts)) {
                lvLog("info", "[native] deduped");
                return;
            }
            if (normalized.timeEstimated) {
                lvLog("info", "[native] estimated");
            }
            this.appendRevlog({
                ts: normalized.ts,
                cardID: normalized.cardID,
                deckID: normalized.deckID,
                blockID: normalized.blockID,
                rating: normalized.rating,
                source: "native",
            });
        } catch {}
    };

    public onV2CardShown = (event: CustomEvent): void => {
        try {
            const shown = normalizeFlashcardV2CardShown(event?.detail);
            if (!shown || !shown.sourceID) return;
            this.v2SourceIdByCard.set(shown.cardID, shown.sourceID);
            if (this.v2SourceIdByCard.size > 1000) {
                const firstKey = this.v2SourceIdByCard.keys().next().value;
                if (firstKey) this.v2SourceIdByCard.delete(firstKey);
            }
        } catch {}
    };

    public markNativeEventHandled(keys: readonly (string | undefined | null)[], cardID?: string, ts = Date.now()): void {
        this.nativeDeduper.markSeen(keys, cardID, ts);
    }

    /**
     * V2 卡源索引的 cardID→blockID 反向查询（懒建、无状态）：
     * 原生评分事件常常只带 cardID + sourceID，索引里已有真实块身份时用来补全；
     * 索引未就绪/没有该卡、或索引给回实体 UUID 时都返回 undefined，由 native-events 的形状校验兜住。
     */
    private getCardBlockLookup(): CardBlockLookup {
        if (!this.cardBlockLookup) {
            this.cardBlockLookup = {
                get: (cardID: string): string | undefined => {
                    const index = this.plugin?.v2SourceIndex;
                    if (!index || typeof index.getBlockIDByCardID !== "function") return undefined;
                    const mapped = String(index.getBlockIDByCardID(cardID) ?? "").trim();
                    return mapped || undefined;
                },
            };
        }
        return this.cardBlockLookup;
    }

    public onV2RatingCompleted = (event: CustomEvent): void => {
        try {
            // cardID→blockID 第二来源：V2 卡源索引（shown 事件/复习页登记之外的一条补全路径）。
            const ev = normalizeFlashcardV2RatingCompleted(event?.detail, this.v2SourceIdByCard, Date.now(), this.getCardBlockLookup());
            if (!ev) return;
            if (this.nativeDeduper.seenKeys([ev.operationID, ev.eventID], ev.cardID, ev.ts)) {
                return;
            }
            if (!ev.isReinforcement) {
                this.appendRevlog({
                    ts: ev.ts,
                    cardID: ev.cardID,
                    deckID: ev.deckID,
                    blockID: ev.blockID,
                    rating: ev.rating,
                    source: "native",
                    ...(ev.operationID ? { operationID: ev.operationID } : {}),
                    ...(ev.eventID ? { eventID: ev.eventID } : {}),
                });
                // 每个原生评分事件单独 +1；用 operationID/eventID 作为幂等键，重试同事件不重复。
                void this.syncTodayReviewToCheckin(
                    1,
                    ev.operationID || ev.eventID || `native:${ev.cardID}:${ev.ts}`,
                    new Date(ev.ts).toISOString(),
                );
            } else {
                invalidateDueCache();
                this.plugin.refreshDueBadge();
            }
            if (ev.buriedSiblingIDs.length > 0 && typeof this.plugin.showNotice === "function") {
                this.plugin.showNotice(tx(this.plugin.i18n, "c1254_cards_0301", "已自动埋藏 ${count} 张同源兄弟卡", { count: ev.buriedSiblingIDs.length }), 2600, "info");
            }
        } catch {}
    };

    public syncTodayReviewToCheckin(reviewedDelta = 1, occurrenceKey?: string, occurredAt?: string): Promise<void> {
        const today = todayDate();
        if (!Number.isFinite(reviewedDelta) || reviewedDelta <= 0) return Promise.resolve();
        return syncReviewCheckinProgress({
            configuredItemId: this.plugin?.settings?.checkinItemId,
            reviewedCount: reviewedDelta,
            today,
            occurrenceKey: occurrenceKey ?? `native:${today}:${Date.now()}`,
            occurredAt: occurredAt ?? new Date().toISOString(),
        }).then(() => undefined).catch(() => {});
    }

    public onV2ReviewUndone = (event: CustomEvent): void => {
        try {
            const undone = normalizeFlashcardV2Undone(event?.detail);
            if (!undone) return;
            const rawDetail = (event?.detail ?? {}) as Record<string, unknown>;
            const opId = typeof rawDetail.operationID === "string" ? rawDetail.operationID.trim() : "";
            const dedupeKeys = [
                undone.reviewEventID ? `undo:${undone.reviewEventID}` : undefined,
                opId ? `undo-op:${opId}` : undefined,
            ];
            if (this.nativeDeduper.seenKeys(dedupeKeys, undone.cardID, Date.now())) {
                return;
            }
            this.nativeDeduper.markSeen(dedupeKeys, undone.cardID, Date.now());
            if (!undone.reviewMode || undone.reviewMode === "normal") {
                this.rollbackRevlog(undone.cardID);
            } else {
                invalidateDueCache();
                this.plugin.refreshDueBadge();
            }
        } catch {}
    };

    public appendRevlog(entry: Omit<RevlogEntry, "ts"> & { ts?: number; qid?: string; operationID?: string; eventID?: string }): void {
        if (!this.plugin.persistedRevlogSnapshot) {
            this.plugin.persistedRevlogSnapshot = cloneStore(this.plugin.revlog);
        }
        this.plugin.revlogMutationVersion += 1;
        const today = todayDate();
        const streakBefore = calcStreak(this.plugin.revlog);
        const { qid: explicitQid, operationID, eventID, ...revlogFields } = entry;
        if (operationID || eventID) {
            this.nativeDeduper.markSeen([operationID, eventID], entry.cardID, entry.ts ?? Date.now());
        }
        // 块身份写边界：实体 UUID / lv- 合成卡源绝不落进 revlog.blockID。
        // V2 到期卡把「卡源实体 UUID」当内部身份站位（v2HasBlockRef=false），复习页评分会把
        // 该值原样回传；若照单落库，水蛭属性/文档温故就会写到不存在的块上（P1 原生评分污染）。
        // 这里是所有 revlog 写入（插件评分 + 原生事件回流）的唯一收口，拦一次即全场干净。
        const safeBlockID = sanitizeRevlogBlockID(revlogFields.blockID);
        const fullEntry = { ts: entry.ts ?? Date.now(), ...revlogFields, blockID: safeBlockID } as RevlogEntry;
        doAppendRevlog(this.plugin.revlog, fullEntry);
        this.revlogDirty = true;
        const shardEid = this.getShardWriter().enqueueAppend(fullEntry, {
            eventId: eventID || operationID || undefined,
        });
        this.eventIdByEntryKey.set(legacyFallbackDedupKey(fullEntry), shardEid);
        const streakAfter = calcStreak(this.plugin.revlog);
        this.scheduleRevlogSave();

        const entryBlockID = safeBlockID;
        if (entryBlockID) {
            const { lapsesMap } = this.plugin.getRevlogBlockIndex();
            const lapses = lapsesMap[entryBlockID] ?? 0;
            const threshold = this.plugin.settings.leechThreshold || DEFAULT_LEECH_THRESHOLD;
            if (lapses >= threshold) {
                void setBlockAttrs(entryBlockID, buildLeechAttrs(true, lapses)).catch(() => {});
            }
        }

        invalidateDueCache();
        this.plugin.refreshDueBadge();
        void today;
        try {
            const resolvedQid = explicitQid || (entryBlockID ? this.plugin.blockQidCache?.get?.(entryBlockID) : undefined);
            (this.plugin.eventBus as any).emit(LV_EVENTS.reviewed, reviewedEvent({
                cardID: entry.cardID, deckID: entry.deckID, blockID: safeBlockID,
                rating: entry.rating, source: entry.source,
            }));
            if (streakAfter !== streakBefore) {
                (this.plugin.eventBus as any).emit(LV_EVENTS.streakChanged, streakChangedEvent(streakAfter));
            }
            const bridgeRead = typeof window !== "undefined" ? (window as any).__lvChunks?.["siyuan-lv-cards:bridge-read"] : null;
            bridgeRead?.dispatchCardReviewedEvent?.({
                cardID: entry.cardID,
                deckID: entry.deckID,
                blockID: safeBlockID,
                rating: entry.rating,
                source: entry.source,
                ts: entry.ts,
                ...(resolvedQid ? { qid: resolvedQid } : {}),
                ...(operationID ? { operationID } : {}),
                ...(eventID ? { eventID } : {}),
            });
        } catch {}
    }

    public rollbackRevlog(cardID?: string): RevlogEntry | null {
        if (!this.plugin.persistedRevlogSnapshot) {
            this.plugin.persistedRevlogSnapshot = cloneStore(this.plugin.revlog);
        }
        this.plugin.revlogMutationVersion += 1;
        const removed = rollbackLastRevlogEntry(this.plugin.revlog, cardID);
        if (removed) {
            this.revlogDirty = true;
            const targetEventId = this.eventIdByEntryKey.get(legacyFallbackDedupKey(removed));
            this.getShardWriter().enqueueRollback(removed.cardID, { targetEventId });
            this.scheduleRevlogSave();
            invalidateDueCache();
            this.plugin.refreshDueBadge();
            // 撤销回撤打卡：评分时每张卡单独 +1 打卡增量，撤销后必须记一条等额冲销，
            // 否则「评 2 张撤 1 张」会让打卡比实际复习数多 1。
            this.rollbackCheckinForRevlog(removed);
        }
        return removed;
    }

    /**
     * 打卡增量冲销：打卡桥没有删除接口，用一条独立 externalRef 的 -1 事件抵扣，
     * 重试幂等（同卡片同时间戳只冲一次）。桥未安装/未配置/拒收时只记诊断，绝不阻断撤销。
     */
    private rollbackCheckinForRevlog(entry: RevlogEntry): void {
        try {
            const itemId = String(this.plugin?.settings?.checkinItemId ?? "").trim();
            if (!itemId) return;
            if (!Number.isFinite(entry.rating) || entry.rating <= 0) return;
            const day = localDate(entry.ts);
            const ref = `cards:${itemId}:${day}:rollback:${entry.cardID}:${entry.ts}`;
            void logCheckinEventOutcome({
                itemId,
                value: -1,
                externalRef: ref,
                note: "闪卡评分已撤销，回撤 1 次打卡增量",
                occurredAt: new Date(entry.ts).toISOString(),
                callerProof: getCardsBridgeCallerProof(),
            }).then((outcome) => {
                if (outcome.state !== "applied" || outcome.data !== true) {
                    lvLog("info", `[checkin] rollback event not confirmed (${outcome.state}${outcome.message ? `: ${outcome.message}` : ""})`);
                }
            }).catch((err) => {
                lvLog("info", `[checkin] rollback event bridge error: ${sanitizeLvUserError(err)}`);
            });
        } catch {
            // 旁路
        }
    }

    public scheduleRevlogSave(): void {
        if (this.plugin.saveRevlogTimer) {
            clearTimeout(this.plugin.saveRevlogTimer);
        }
        if (this.revlogRetryTimer) {
            clearTimeout(this.revlogRetryTimer);
            this.revlogRetryTimer = null;
        }
        if (this.getShardWriter().getPendingCount() >= 10) {
            void this.flushRevlogSave().catch(() => {});
            return;
        }
        this.plugin.saveRevlogTimer = setTimeout(() => {
            void this.flushRevlogSave().catch(() => {});
        }, 2000);
    }

    public flushRevlogSave(options: { syncMeta?: boolean } = {}): Promise<void> {
        if (this.plugin.saveRevlogTimer) {
            clearTimeout(this.plugin.saveRevlogTimer);
            this.plugin.saveRevlogTimer = null;
        }
        if (this.revlogRetryTimer) {
            clearTimeout(this.revlogRetryTimer);
            this.revlogRetryTimer = null;
        }
        const next = cloneStore(this.plugin.revlog);
        const prevShardCount = this.knownShardKeys.size;

        return this.getShardWriter().flushNow().then((writtenKeys) => {
            const hasNewShard = writtenKeys.some((k) => !this.knownShardKeys.has(k)) || this.knownShardKeys.size !== prevShardCount;
            for (const k of writtenKeys) this.knownShardKeys.add(k);

            const shouldWriteMeta = Boolean(options.syncMeta || hasNewShard || !this.revlogMetaMarkedSharded);
            if (!shouldWriteMeta || !this.plugin.storageCoordinator) {
                this.revlogDirty = this.getShardWriter().hasPending();
                this.revlogRetryCount = 0;
                this.plugin.persistedRevlogSnapshot = next;
                this.plugin.scheduleVaultAutoBackup?.();
                return;
            }

            const metaPayload: ShardedRevlogMeta = {
                version: 2,
                sharded: true,
                entries: [],
                days: next.days,
                knownCards: next.knownCards,
                shardKeys: [...this.knownShardKeys].sort(),
                preShardDays: next.days,
                ...(this.plugin.revlogMigrationReport ? { lastMigrationReport: this.plugin.revlogMigrationReport } : {}),
            };
            this.revlogMetaMarkedSharded = true;
            return this.plugin.storageCoordinator.save(REVLOG_DATA, metaPayload).then(() => {
                this.revlogDirty = this.getShardWriter().hasPending();
                this.revlogRetryCount = 0;
                this.plugin.persistedRevlogSnapshot = next;
                this.plugin.scheduleVaultAutoBackup?.();
            });
        }).catch((err) => {
            this.revlogDirty = true;
            if (!this.plugin.isUnloading && this.revlogRetryCount < 5 && !this.revlogRetryTimer) {
                this.revlogRetryCount += 1;
                const backoffMs = Math.min(30_000, 2000 * Math.pow(2, this.revlogRetryCount - 1));
                this.revlogRetryTimer = setTimeout(() => {
                    this.revlogRetryTimer = null;
                    void this.flushRevlogSave(options).catch(() => {});
                }, backoffMs);
            }
            throw err;
        });
    }

    public handleDataChanged(files?: unknown): void {
        if (this.plugin.isUnloading) return;
        try {
            if (files === "sync" || files === "overwrite") {
                this.scheduleReloadLocalStores([]);
                return;
            }
            const raw = Array.isArray(files) ? files : (files as any)?.files;
            if (!Array.isArray(raw) || raw.length === 0) return;

            const related = raw.filter((f): f is string => {
                if (typeof f !== "string") return false;
                const norm = f.replace(/\\/g, "/").toLowerCase();
                return norm.includes("/storage/petal/siyuan-lv-cards/") || norm.includes("storage/petal/siyuan-lv-cards/");
            });
            if (related.length === 0) return;

            const isRemoteSync = (files as any)?.type === "sync";
            const now = Date.now();
            const lastWrites = this.plugin.storageLastWrite ?? {};
            const allEchoes = !isRemoteSync && related.every((f) => {
                const name = f.split(/[\\/]/).pop();
                return name ? now - (lastWrites[name] ?? 0) < 1200 : false;
            });
            if (allEchoes) return;

            this.scheduleReloadLocalStores(related);
        } catch {
            // 协议差异不容阻断宿主
        }
    }

    public scheduleReloadLocalStores(files: string[]): void {
        if (this.plugin.isUnloading) return;
        if (this.plugin.reloadTimer) clearTimeout(this.plugin.reloadTimer);
        this.plugin.reloadTimer = setTimeout(() => {
            this.plugin.reloadTimer = null;
            if (!this.plugin.isUnloading) {
                void this.reloadLocalStoresBounded(files);
            }
        }, 2000);
    }

    public discardPendingSaveTimers(): void {
        if (this.plugin.saveRevlogTimer) {
            clearTimeout(this.plugin.saveRevlogTimer);
            this.plugin.saveRevlogTimer = null;
        }
        if (this.revlogRetryTimer) {
            clearTimeout(this.revlogRetryTimer);
            this.revlogRetryTimer = null;
        }
        this.revlogDirty = false;
        this.revlogShardWriter?.discardPending();
        if (this.plugin.settingsSaveTimer) {
            clearTimeout(this.plugin.settingsSaveTimer);
            this.plugin.settingsSaveTimer = null;
        }
    }

    public async reloadLocalStoresBounded(files: string[] = [], options?: { discardPending?: boolean }): Promise<void> {
        if (this.plugin.isUnloading) return;
        if (this.plugin.reloadInFlight) {
            this.plugin.reloadQueued = true;
            return;
        }
        this.plugin.reloadInFlight = true;
        try {
            if (options?.discardPending) {
                // 灾备还原路径：先取消并丢弃挂起的内存脏缓冲，绝不用旧内存覆写刚还原的磁盘文件
                this.discardPendingSaveTimers();
            } else {
                if (this.plugin.saveRevlogTimer || this.hasPendingRevlogWrites()) {
                    await this.flushRevlogSave({ syncMeta: true });
                }
                if (this.plugin.settingsSaveTimer) {
                    clearTimeout(this.plugin.settingsSaveTimer);
                    this.plugin.settingsSaveTimer = null;
                    await this.plugin.saveSettingsNow();
                }
            }
            await this.plugin.persist?.waitAll?.(3000);
            if (this.plugin.isUnloading) return;
            const loaded = await this.plugin.readAllStores();
            if (this.plugin.isUnloading) return;
            await this.plugin.applyLoadedStores(loaded);
            invalidateDueCache();
            this.plugin.refreshDueBadge();
            try {
                (this.plugin.eventBus as any).emit(LV_EVENTS.storesChanged, storesChangedEvent(files));
            } catch {}
            lvLog("info", "[sync] reloaded stores");
        } catch (e) {
            lvLog("error", `[sync] reload failed: ${sanitizeLvUserError(e)}`);
        } finally {
            this.plugin.reloadInFlight = false;
            if (this.plugin.reloadQueued && !this.plugin.isUnloading) {
                this.plugin.reloadQueued = false;
                void this.reloadLocalStoresBounded(files);
            } else {
                this.plugin.reloadQueued = false;
            }
        }
    }

    public async clearRevlog(): Promise<void> {
        const previous = cloneStore(this.plugin.persistedRevlogSnapshot ?? this.plugin.revlog);
        const next = emptyRevlog();
        const version = ++this.plugin.revlogMutationVersion;
        this.discardPendingSaveTimers();
        this.plugin.revlog = next;
        this.plugin.refreshDueBadge();
        try {
            const storage = this.getShardStorage();
            // 清空复习记录必须连他端设备分片与冲突副本一起物理删净，否则重启水合会把旧分片重新合并回来。
            const purged = await purgeRevlogShards(storage);
            if (purged.failedKeys.length > 0) {
                throw new Error(`[revlog-shards] purge incomplete: ${purged.failedKeys.join(", ")}`);
            }
            this.knownShardKeys.clear();
            const metaPayload: ShardedRevlogMeta = {
                version: 2,
                sharded: true,
                entries: [],
                days: {},
                knownCards: [],
                shardKeys: [],
            };
            this.revlogMetaMarkedSharded = true;
            await this.plugin.storageCoordinator.save(REVLOG_DATA, metaPayload);
            if (version === this.plugin.revlogMutationVersion) this.plugin.persistedRevlogSnapshot = next;
            this.plugin.showNotice(this.plugin.i18n.settingsSaved, 2000, "info");
            lvLog("info", `[revlog-shards] cleared ${purged.removedKeys.length + purged.emptiedKeys.length} shard file(s)`);
        } catch (err) {
            lvLog("error", `[revlog-shards] clear failed: ${sanitizeLvUserError(err)}`);
            if (version === this.plugin.revlogMutationVersion) {
                this.plugin.revlog = cloneStore(this.plugin.persistedRevlogSnapshot ?? previous);
                this.plugin.refreshDueBadge();
            }
            this.plugin.toastStorageFail();
        }
    }

    public async restoreBackupFromFile(text: string): Promise<void> {
        await this.plugin.ensureTier2Loaded();
        let parsed: unknown;
        try {
            parsed = JSON.parse(text);
        } catch {
            throw new Error((this.plugin.i18n as any).backup?.badJson ?? "invalid JSON");
        }
        const current = await this.plugin.readAllStores();
        const { previewRestore } = await loadHubServices();
        const preview = previewRestore(parsed, current, [...this.plugin.constructor.STORE_KEYS]);
        const dict = (this.plugin.i18n as any).backup ?? {};
        if (!preview.ok) {
            throw new Error(`${dict.badBundle ?? "backup rejected"}: ${preview.errors.slice(0, 3).join("; ")}`);
        }
        const actLabel = { replace: dict.actReplace ?? "overwrite", add: dict.actAdd ?? "add", unchanged: dict.actUnchanged ?? "keep" } as const;
        const rows = preview.perKey
            .slice(0, 12)
            .map(k => `<li>${actLabel[k.action]} · ${k.key}</li>`)
            .join("") + (preview.perKey.length > 12 ? `<li>… +${preview.perKey.length - 12}</li>` : "");
        const created = preview.createdAt ? new Date(preview.createdAt).toLocaleString() : "—";
        const ok = await confirmDialogBool({
            title: dict.restoreTitle ?? "Restore backup",
            content: `<div class="b3-typography"><p>${(dict.restoreWarn ?? "").replace("${created}", created)
                .replace("${r}", preview.summary.replace)
                .replace("${a}", preview.summary.add)
                .replace("${u}", preview.summary.unchanged)}</p><ul>${rows}</ul></div>`,
        });
        if (!ok) return;

        this.discardPendingSaveTimers();
        await applyRestoreTransaction({
            restoreFiles: preview.files,
            currentFiles: current,
            saveFile: (key, data) => this.plugin.storageCoordinator.save(key, cloneStore(data)),
            logError: (msg) => lvLog("error", msg),
        });
        this.discardPendingSaveTimers();
        // 还原已写入磁盘后，必须同步删净旧的分片目录（含他端分片/冲突副本）：
        // 否则下次启动 loadAndMergeRevlogWithShards 会把还原前的旧记录重新合并回来。
        const purged = await purgeRevlogShards(this.getShardStorage());
        if (purged.failedKeys.length > 0) {
            throw new Error(`[backup] restore applied but revlog shard purge incomplete: ${purged.failedKeys.join(", ")}`);
        }
        this.knownShardKeys.clear();
        this.revlogMetaMarkedSharded = false;
        await this.plugin.applyLoadedStores(await this.plugin.readAllStores());
        // 还原后的复习记录已按新元数据重新水合/迁移，顺手折叠一次本机墓碑（他端分片不碰）。
        await this.compactOwnShards().catch(() => undefined);
        this.plugin.refreshDueBadge();
        this.plugin.showNotice(dict.restoreDone ?? "restored", 2500, "info");
        lvLog("info", `[backup] restored; purged ${purged.removedKeys.length + purged.emptiedKeys.length} stale revlog shard(s)`);
    }
}

export function createSessionLifecycleService(plugin: any): SessionLifecycleService {
    return new SessionLifecycleService(plugin);
}
