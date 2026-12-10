/**
 * 闪卡复习会话与状态机生命周期调度器（Session Lifecycle）
 * 统管 Revlog 读写追加、定时防抖排空、WebSocket 过滤同步、灾备恢复与多端重载。
 */

import { lvLog } from "@/libs/log";
import { localDate, appendRevlog as doAppendRevlog, rollbackLastRevlogEntry, calcStreak, emptyRevlog, DEFAULT_LEECH_THRESHOLD, type RevlogEntry } from "@/core/revlog";
import {
    RevlogShardBatchWriter,
    compactOwnRevlogShards,
    legacyFallbackDedupKey,
    loadAndMergeRevlogWithShards,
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
import { dispatchCardReviewedEvent } from "@/api/external-bridge";
import { syncReviewCheckinProgress } from "@/core/checkin-sync";
import {
    normalizeNativeCardAction,
    normalizeFlashcardV2CardShown,
    normalizeFlashcardV2RatingCompleted,
    normalizeFlashcardV2Undone,
    NativeEventDeduper,
} from "@/core/native-events";
import { LV_EVENTS, reviewedEvent, streakChangedEvent, storesChangedEvent } from "@/libs/events";
import { loadHubServices } from "@/bootstrap/chunk-loaders";
import { confirmDialogBool } from "@/libs/dialog";
import { applyRestoreTransaction } from "@/core/data-transfer";
import { REVLOG_DATA } from "@/bootstrap/storage-keys";

function cloneStore<T>(value: T): T {
    return JSON.parse(JSON.stringify(value));
}

const todayDate = () => localDate(Date.now());

export class SessionLifecycleService {
    private readonly plugin: any;
    private readonly nativeDeduper = new NativeEventDeduper();
    private readonly v2SourceIdByCard = new Map<string, string>();
    private revlogShardStorage: RevlogShardStorage | null = null;
    private revlogShardWriter: RevlogShardBatchWriter | null = null;
    private revlogDeviceId = "";
    private knownShardKeys = new Set<string>();
    private revlogMetaMarkedSharded = false;
    private revlogDirty = false;
    private revlogRetryTimer: ReturnType<typeof setTimeout> | null = null;
    private revlogRetryCount = 0;
    private eventIdByEntryKey = new Map<string, string>();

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
            return res.report;
        } catch (err) {
            lvLog("warn", `[revlog-shards] hydrate failed, fallback to normalized revlog: ${err instanceof Error ? err.message : String(err)}`);
            return null;
        }
    }

    public async compactOwnShards(): Promise<{ compactedKeys: string[]; removedRecords: number }> {
        return compactOwnRevlogShards(this.getShardStorage(), this.getDeviceId());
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
                if (typeof document !== "undefined" && document.hidden) return;

                if (this.plugin.docSyncTimer) {
                    clearTimeout(this.plugin.docSyncTimer);
                }
                this.plugin.docSyncTimer = setTimeout(() => {
                    this.plugin.docSyncTimer = null;
                    try {
                        invalidateDueCache();
                        this.plugin.refreshDueBadge();
                        if (cmd === "syncMergeResult") {
                            void detectFlashcardV2Result({ force: true, attempts: 2 }).then((result) => {
                                // 同步合并后宿主可能仍在后台加载闪卡：transient 时保留旧状态，等下一轮事件/启动重探。
                                if (result.transient) return;
                                if (!this.plugin.isUnloading && !this.plugin.isUnloaded) {
                                    const prevState = this.plugin.flashcardV2?.state ?? null;
                                    this.plugin.flashcardV2 = result.status;
                                    if ((result.status?.state ?? null) !== prevState) {
                                        invalidateDueCache();
                                        this.plugin.refreshDueBadge?.();
                                    }
                                    if (result.status?.state === "Active") {
                                        void this.plugin.refreshV2SourceIndexSoon?.();
                                    }
                                }
                            }).catch(() => {});
                        }
                        (this.plugin.eventBus as any).emit(LV_EVENTS.storesChanged, storesChangedEvent());
                    } catch {}
                }, 1500);
            }
        } catch {}
    };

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

    public onV2RatingCompleted = (event: CustomEvent): void => {
        try {
            const ev = normalizeFlashcardV2RatingCompleted(event?.detail, this.v2SourceIdByCard, Date.now());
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
                this.plugin.showNotice(`已自动埋藏 ${ev.buriedSiblingIDs.length} 张同源兄弟卡`, 2600, "info");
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
        const fullEntry = { ts: entry.ts ?? Date.now(), ...revlogFields } as RevlogEntry;
        doAppendRevlog(this.plugin.revlog, fullEntry);
        this.revlogDirty = true;
        const shardEid = this.getShardWriter().enqueueAppend(fullEntry, {
            eventId: eventID || operationID || undefined,
        });
        this.eventIdByEntryKey.set(legacyFallbackDedupKey(fullEntry), shardEid);
        const streakAfter = calcStreak(this.plugin.revlog);
        this.scheduleRevlogSave();

        const entryBlockID = entry.blockID;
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
                cardID: entry.cardID, deckID: entry.deckID, blockID: entry.blockID,
                rating: entry.rating, source: entry.source,
            }));
            if (streakAfter !== streakBefore) {
                (this.plugin.eventBus as any).emit(LV_EVENTS.streakChanged, streakChangedEvent(streakAfter));
            }
            const opId = operationID || eventID;
            dispatchCardReviewedEvent({
                cardID: entry.cardID,
                deckID: entry.deckID,
                blockID: entry.blockID,
                rating: entry.rating,
                source: entry.source,
                ts: entry.ts,
                ...(resolvedQid ? { qid: resolvedQid } : {}),
                ...(opId ? { opId } : {}),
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
        }
        return removed;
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
            lvLog("error", `[sync] reload failed: ${e instanceof Error ? e.message : String(e)}`);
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
            const devId = this.getDeviceId();
            const shardKeys = await storage.listKeys("revlog-shards/").catch(() => [] as string[]);
            for (const sk of shardKeys) {
                if (sk.startsWith(`revlog-shards/${devId}-`)) {
                    await storage.writeJson(sk, { v: 1, deviceId: devId, month: sk.match(/(\d{4}-\d{2})\.json$/)?.[1] || "", records: [] });
                }
            }
            const metaPayload: ShardedRevlogMeta = {
                version: 2,
                sharded: true,
                entries: [],
                days: {},
                knownCards: [],
                shardKeys: [...this.knownShardKeys].sort(),
            };
            this.revlogMetaMarkedSharded = true;
            await this.plugin.storageCoordinator.save(REVLOG_DATA, metaPayload);
            if (version === this.plugin.revlogMutationVersion) this.plugin.persistedRevlogSnapshot = next;
            this.plugin.showNotice(this.plugin.i18n.settingsSaved, 2000, "info");
        } catch {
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
        await this.plugin.applyLoadedStores(await this.plugin.readAllStores());
        this.plugin.refreshDueBadge();
        this.plugin.showNotice(dict.restoreDone ?? "restored", 2500, "info");
        lvLog("info", "[backup] restored");
    }
}

export function createSessionLifecycleService(plugin: any): SessionLifecycleService {
    return new SessionLifecycleService(plugin);
}
