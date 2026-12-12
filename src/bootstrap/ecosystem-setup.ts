/**
 * 小驴全生态互联与协议集成器（Ecosystem Setup）
 * 统管小驴罗盘、穿透搜索、全生态灾备、跨插件自动化（错题联动/拾遗联动/雷切联邦）与对外窗口桥。
 */

import {
    lvNotify,
    lvTicker,
    notifyBatchCardCreation,
    lvBackup,
    lvLaunchpad,
    lvOmnisearch,
    lvAutomation,
    lvBlockAssistant,
    lvSnapshotVault,
    type LvSearchResultItem,
} from "@/libs/notice";
import { lvLog } from "@/libs/log";
import { localDate, calcStreak } from "@/core/revlog";
import { rollDateIfNeeded } from "@/core/suspend-today";
import { cachedDueCount, getDueCardsDualTrack, invalidateDueCache, addRiffCards, enrollCardsDualTrack } from "@/api/due-shared";
import { mountCardsBridge } from "@/api/external-bridge";
import { getBridgeSafely, type RaikiriBridgeApi, type RaikiriHomeModuleOptions } from "@/libs/ecosystem-bridge-kit";

/**
 * 向小驴雷切注册首页小组件（自家安全壳，替代 kit 的同名便捷函数）：
 * - 宿主把 home surface 退役后会抛 `HomeSurfaceRetiredError`，kit 版只吞同步异常、异步拒绝会冒到控制台，
 *   且下次启动还会再撞一次；这里同步/异步都拦截，并在识别到退役后本次会话不再重试。
 * - 返回值始终是退订函数，卸载时注销小组件，不留悬挂 handle 或重复注册。
 */
let raikiriHomeSurfaceRetired = false;

function isHomeSurfaceRetired(error: unknown): boolean {
    const name = (error as any)?.name;
    const code = String((error as any)?.code ?? "");
    const message = error instanceof Error ? error.message : String(error ?? "");
    return name === "HomeSurfaceRetiredError"
        || code === "HOME_SURFACE_RETIRED"
        || /HomeSurfaceRetired|home\s*surface\s*(has\s*been\s*)?retired/i.test(message);
}

function registerRaikiriHomeModuleGuarded(options: RaikiriHomeModuleOptions): () => void {
    if (typeof window === "undefined" || raikiriHomeSurfaceRetired) return () => {};
    const raikiri = getBridgeSafely<RaikiriBridgeApi>("raikiri");
    if (!raikiri || typeof raikiri.registerHomeModule !== "function") return () => {};
    let unregister: (() => void) | null = null;
    try {
        const handle: any = raikiri.registerHomeModule(options);
        if (typeof handle === "function") {
            unregister = handle as () => void;
        } else if (handle && typeof handle.unregister === "function") {
            unregister = () => handle.unregister();
        } else if (handle && typeof handle.then === "function") {
            // 异步注册：拒绝也要吞掉，退役时本次会话不再重试
            handle.then((resolved: any) => {
                if (typeof resolved === "function") unregister = resolved;
                else if (resolved && typeof resolved.unregister === "function") unregister = () => resolved.unregister();
            }).catch((error: unknown) => {
                if (isHomeSurfaceRetired(error)) {
                    raikiriHomeSurfaceRetired = true;
                    lvLog("info", "[raikiri] 首页小组件已退役，跳过注册（本次会话不再重试）");
                    return;
                }
                lvLog("warn", `[raikiri] 首页小组件异步注册失败: ${error instanceof Error ? error.message : String(error)}`);
            });
        }
    } catch (error) {
        if (isHomeSurfaceRetired(error)) {
            raikiriHomeSurfaceRetired = true;
            lvLog("info", "[raikiri] 首页小组件已退役，跳过注册（本次会话不再重试）");
            return () => {};
        }
        lvLog("warn", `[raikiri] 首页小组件注册失败: ${error instanceof Error ? error.message : String(error)}`);
        return () => {};
    }
    return () => {
        const off = unregister;
        unregister = null;
        if (!off) return;
        try {
            off();
        } catch (error) {
            if (!isHomeSurfaceRetired(error)) {
                lvLog("warn", `[raikiri] 首页小组件注销失败: ${error instanceof Error ? error.message : String(error)}`);
            }
        }
    };
}
import { createExternalCardIntake, INTAKE_JOURNAL, type IntakeInput } from "@/core/external-card-intake";
import { type ExtractEnvelope } from "@/core/incremental-learning";
import { validateCardEntry } from "@/core/card-entry-gate";
import { executeQuickCardCreation } from "@/core/card-operations";
import { readPluginJsonFile, writePluginJsonFile } from "@/api/plugin-json-file";
import { openTab, fetchSyncPost } from "siyuan";
import { getNotebooks, createDocWithMd, setBlockAttrs, sqlQuery, canOpenMobileFile, openMobileFile } from "@/api/siyuan";
import { addInboxItem, normalizeInbox } from "@/core/inbox";
import { storesChangedEvent, LV_EVENTS } from "@/libs/events";
import { SUSPEND_TODAY_DATA, INBOX_DATA } from "@/bootstrap/storage-keys";
import { TAB_DASHBOARD, TAB_REVIEW } from "@/bootstrap/tab-registrars";
import { registerPluginCommands } from "@/bootstrap/commands";
import { findActiveProtyleBlockElement, findFloatingPillAnchor } from "@/core/block-dom-utils";
import { isCardEditorBlock } from "@/core/editor-qa-service";
import { isBlockFlashcardExcluded } from "@/core/block-attributes";
import { isEncryptedNotebookBlocked } from "@/core/encrypted-notebook";
import { createCardsVaultAdapter } from "@/core/vault-adapter";

const todayDate = () => localDate(Date.now());

function cloneStore<T>(value: T): T {
    return JSON.parse(JSON.stringify(value));
}

export function isTransientKernelError(detail: string): boolean {
    return /access is denied|timeout|econn|network|fetch failed|failed to fetch|connection reset|socket|is busy|database.*locked|code=-1/i.test(detail || "");
}

export async function retryTransientKernel<T>(fn: () => Promise<T>, maxRetries = 2, baseDelayMs = 500): Promise<T> {
    let lastErr: unknown;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
        try {
            return await fn();
        } catch (err) {
            lastErr = err;
            const detail = err instanceof Error ? err.message : String(err);
            if (attempt >= maxRetries || !isTransientKernelError(detail)) throw err;
            await new Promise<void>((resolve) => setTimeout(resolve, baseDelayMs * (attempt + 1)));
        }
    }
    throw lastErr;
}

export function friendlyCardGateMessage(detail: string): string {
    const issueMap: Array<[RegExp, string]> = [
        [/missing-block/i, "来源块不存在或已被删除（题目原文可能已被移动/清理，已尝试新建独立卡片兜底）"],
        [/empty-card/i, "卡片内容为空"],
        [/missing-answer/i, "缺少答案，无法成卡"],
        [/missing-question/i, "缺少题干，无法成卡"],
        [/invalid-markup/i, "卡片标记格式无法识别"],
        [/invalid-occlusion/i, "遮挡卡目标缺失"],
    ];
    for (const [re, text] of issueMap) {
        if (re.test(detail)) return `${text}（原文: ${detail}）`;
    }
    if (isTransientKernelError(detail)) return `内核瞬时抖动，已自动重试仍失败（原文: ${detail}）`;
    return detail;
}

const wrongQuestionFlights = new Map<string, Promise<boolean>>();

async function findExistingWrongQuestionCardId(qid: string): Promise<string> {
    const safeQid = qid
        .replace(/\\/g, "\\\\")
        .replace(/'/g, "''")
        .replace(/%/g, "\\%")
        .replace(/_/g, "\\_");
    const rows = await sqlQuery(
        `SELECT id FROM blocks WHERE (ial LIKE '%custom-exam-card-qid="${safeQid}"%' ESCAPE '\\' OR ial LIKE '%custom-exam-qid="${safeQid}"%' ESCAPE '\\' OR ial LIKE '%custom-exam-id="${safeQid}"%' ESCAPE '\\') LIMIT 1`,
    );
    return Array.isArray(rows) && rows[0]?.id ? String(rows[0].id).trim() : "";
}

export async function createCardFromWrongQuestion(plugin: any, payload: any): Promise<boolean> {
    if (!payload) return false;
    const rawQid = String(payload.qid || payload.questionId || payload.id || "").trim();
    if (rawQid) {
        const active = wrongQuestionFlights.get(rawQid);
        if (active) return active;
        const flight = runCreateCardFromWrongQuestion(plugin, payload);
        wrongQuestionFlights.set(rawQid, flight);
        try {
            return await flight;
        } finally {
            if (wrongQuestionFlights.get(rawQid) === flight) {
                wrongQuestionFlights.delete(rawQid);
            }
        }
    }
    return runCreateCardFromWrongQuestion(plugin, payload);
}

/** 错题自动联动的独立卡面：题干+选项 / 答案（缺失时用解析），都没有则拒绝生成废卡。 */
export function buildWrongQuestionFallbackCardMarkdown(payload: any): string | null {
    const question = String(payload?.question || payload?.title || payload?.stem || "").trim();
    if (!question) return null;
    const options = Array.isArray(payload?.options)
        ? payload.options.map((option: any) => String(option ?? "").trim()).filter(Boolean)
        : [];
    const optionsText = options.length
        ? "\n" + options.map((option: string, index: number) => `${String.fromCharCode(65 + index)}. ${option}`).join("\n")
        : "";
    const answer = String(payload?.answer || payload?.standardAnswer || "").trim();
    const analysis = String(payload?.analysis || payload?.explanation || payload?.memo || "").trim();
    const back = answer || analysis;
    if (!back) return null;
    const cleanQ = (question + optionsText).replace(/==/g, "").replace(/\s*\n+\s*/g, " ").trim();
    const cleanA = back.replace(/==/g, "").replace(/\s*\n+\s*/g, " ").trim();
    if (!cleanQ || !cleanA) return null;
    return `${cleanQ} ==${cleanA}==`;
}

async function runCreateCardFromWrongQuestion(plugin: any, payload: any): Promise<boolean> {
    if (!payload) return false;
    try {
        const analysis = String(payload.analysis || payload.explanation || payload.memo || "").trim();
        const sourceBlockId = payload.blockId || payload.blockID;
        const qid = String(payload.qid || payload.questionId || payload.id || "").trim();
        const v2State = plugin?.flashcardV2?.state ?? null;

        const cacheQid = (blkId: string) => {
            if (!blkId || !qid) return;
            if (!plugin.blockQidCache) plugin.blockQidCache = new Map<string, string>();
            plugin.blockQidCache.set(blkId, qid);
            if (!plugin.wrongQuestionBlockMap) plugin.wrongQuestionBlockMap = new Map<string, string>();
            plugin.wrongQuestionBlockMap.set(qid, blkId);
        };

        const riff = await import("@/api/riff");
        const decks = v2State === "Active"
            ? await import("@/api/v2-adapter").then(m => m.listDecksDualTrack(v2State)).catch(() => [])
            : await riff.getRiffDecks().catch(() => []);
        const preferredDeckName = String(payload.deckName || "小驴考试错题回炉").trim();
        let deckID = decks.find((d: any) => d?.name === preferredDeckName)?.id ?? decks[0]?.id ?? "";
        if (!deckID) {
            try {
                const created = v2State === "Active"
                    ? await import("@/api/v2-adapter").then(m => m.createReviewSetOrRiffDeck(v2State, preferredDeckName))
                    : await riff.createRiffDeck(preferredDeckName);
                deckID = created?.id ?? "";
            } catch {
                deckID = "default";
            }
        }

        // 按题号 qid 幂等去重：SQL 查重失败必须 fail-closed 中止，严禁吞错继续新建重复卡
        if (qid) {
            let existingCardBlockId: string = plugin?.wrongQuestionBlockMap?.get?.(qid) ?? "";
            if (!existingCardBlockId) {
                existingCardBlockId = await findExistingWrongQuestionCardId(qid);
            }
            if (existingCardBlockId) {
                cacheQid(existingCardBlockId);
                try {
                    await retryTransientKernel(() => enrollCardsDualTrack({
                        v2State,
                        deckID,
                        blockIDs: [existingCardBlockId],
                        legacyAddFn: addRiffCards,
                    }), 2, 500);
                } catch {}
                return true;
            }
        }

        if (sourceBlockId) {
            try {
                const sid = String(sourceBlockId);
                if (qid) {
                    try { await setBlockAttrs(sid, { "custom-exam-card-qid": qid, "custom-exam-qid": qid }); } catch {}
                    cacheQid(sid);
                }
                await retryTransientKernel(() => enrollCardsDualTrack({
                    v2State,
                    deckID,
                    blockIDs: [sid],
                    legacyAddFn: addRiffCards,
                }), 2, 500);
                notifyBatchCardCreation(`已自动同步错题到待复习闪卡`);
                return true;
            } catch {}
        }

        const cardMd = buildWrongQuestionFallbackCardMarkdown(payload);
        if (!cardMd) return false;

        // 与外部收卡 / UI 快速制卡共用同一严格解析器（Fix #3 口径）：
        // 显式目标本被删除/关闭/加密锁定时 fail-closed，绝不静默回退默认本。
        const intakeTarget = await resolveExternalIntakeTargetNotebook(plugin);
        if (!intakeTarget.id) {
            if (intakeTarget.message) {
                lvLog("warn", `[lvAutomation] createCardFromWrongQuestion 目标本不可用: ${intakeTarget.message}`);
            }
            return false;
        }
        const defaultNb = intakeTarget.id;

        const examAttrs: Record<string, string> = {};
        if (payload.examType) examAttrs["custom-exam-type"] = String(payload.examType);
        if (qid) {
            examAttrs["custom-exam-card-qid"] = qid;
            examAttrs["custom-exam-qid"] = qid;
        }

        // 写链（createDocWithMd + appendBlock + addRiffCards）严禁包裹在 retryTransientKernel 中盲目重放
        let created: { docID: string; blockID: string } | null = null;
        try {
            created = await executeQuickCardCreation({
                nbId: defaultNb,
                deckID,
                markdown: cardMd,
                sourceBlockID: sourceBlockId ? String(sourceBlockId) : undefined,
                sourceTitle: payload.examName || payload.paperName || "小驴考试错题",
                examAttrs: Object.keys(examAttrs).length > 0 ? examAttrs : undefined,
                v2State,
            });
        } catch (writeErr) {
            if (qid) {
                const recoveredBlockId = await findExistingWrongQuestionCardId(qid).catch(() => "");
                if (recoveredBlockId) {
                    cacheQid(recoveredBlockId);
                    await enrollCardsDualTrack({
                        v2State,
                        deckID,
                        blockIDs: [recoveredBlockId],
                        legacyAddFn: addRiffCards,
                    });
                    notifyBatchCardCreation(`已自动将考试错题转化为闪卡入库`);
                    return true;
                }
            }
            throw writeErr;
        }

        cacheQid(created.blockID);

        if (analysis) {
            try {
                await retryTransientKernel(() => setBlockAttrs(created.blockID, { memo: analysis.replace(/==/g, "").trim() }));
            } catch {}
        }

        notifyBatchCardCreation(`已自动将考试错题转化为闪卡入库`);
        return true;
    } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        lvLog("warn", `[lvAutomation] createCardFromWrongQuestion failed: ${detail}`);
        try {
            lvNotify.silent({
                source: "小驴闪卡",
                category: "exam-card-sync-fail",
                message: `[错题联动] 自动制卡失败: ${friendlyCardGateMessage(detail)}`,
                level: "warn",
            });
        } catch {}
        return false;
    }
}

export interface ExternalIntakeTargetNotebook {
    id: string;
    /** 显式目标本不可用时的可读原因；绝不回退默认本。 */
    message?: string;
}

/**
 * 外部 createCard / extract 的落点解析（6807 边界走查 P1-3）。
 *
 * 与 UI 快速制卡共用同一个严格解析器 `plugin.targetNotebook()`：
 * - 显式 targetNotebookId 不可用（删除 / 关闭 / 加密锁定 / 加密解锁）→ 返回空 ID + 中文原因，fail-closed；
 * - 未指定目标本 → 仍按原逻辑回退（小驴空间命名本 → 第一个可用本）；
 * - 旧宿主没有严格解析器时才走本地回退；显式目标同样不允许静默换本。
 */
export async function resolveExternalIntakeTargetNotebook(plugin: any): Promise<ExternalIntakeTargetNotebook> {
    const targetID = String(plugin?.settings?.targetNotebookId ?? "").trim();
    if (typeof plugin?.targetNotebook === "function") {
        const picked = await plugin.targetNotebook();
        const id = String(picked?.id ?? "").trim();
        if (id) return { id };
        // 显式指定过目标本：严格解析失败就是不可用，绝不能换默认本。
        if (targetID) return { id: "", message: "目标笔记本不可用，请重新选择" };
        return { id: "" };
    }
    // 兼容旧宿主：只有缺少严格 targetNotebook 时才使用旧回退；显式目标仍 fail-closed。
    const nbs = await getNotebooks();
    const rawList = Array.isArray(nbs) ? nbs : ((nbs as any)?.notebooks ?? []);
    const list = rawList.filter((n: any) => n?.id && !isEncryptedNotebookBlocked(n));
    if (targetID) {
        const matched = list.find((n: any) => String(n?.id ?? "") === targetID);
        return matched?.id ? { id: String(matched.id) } : { id: "", message: "目标笔记本不可用，请重新选择" };
    }
    const fallback = list.find((n: any) => /(🐴\s*)?小驴(生态|空间|笔记本|闪卡)/.test(String(n?.name ?? ""))) ?? list[0];
    return fallback?.id ? { id: String(fallback.id) } : { id: "" };
}

export function getExternalIntake(plugin: any) {
    if (!plugin.externalIntake) plugin.externalIntake = createExternalCardIntake({
        load: () => readPluginJsonFile(plugin.name, INTAKE_JOURNAL),
        save: async (data: any) => {
            await writePluginJsonFile(plugin.name, INTAKE_JOURNAL, data);
        },
        targetNotebook: () => resolveExternalIntakeTargetNotebook(plugin),
        find: async (nb: string, path: string) => {
            const { findDocIDByHPath } = await import("@/api/siyuan");
            const direct = await findDocIDByHPath(nb, path);
            if (direct || !path.startsWith("/小驴闪卡/")) return direct;
            for (const alias of ["05-小驴闪卡", "05-小驴闪卡 · 记忆与复习", "06-小驴闪卡 (siyuan-lv-cards)"]) {
                const found = await findDocIDByHPath(nb, path.replace("/小驴闪卡/", `/${alias}/`));
                if (found) return found;
            }
            return null;
        },
        create: createDocWithMd,
        attrs: setBlockAttrs,
        firstBlock: async (docID: string) => {
            const { getChildBlocks } = await import("@/api/siyuan");
            const blocks = await getChildBlocks(docID);
            const first = blocks.find((block: any) => block.type === "p" || block.type === "l");
            if (!first?.id) throw new Error("Atomic card block not confirmed");
            return first.id;
        },
        ensureDeck: async (preferredDeckName?: string) => {
            const v2State = plugin?.flashcardV2?.state ?? null;
            const targetName = String(preferredDeckName ?? "").trim();
            const riff = await import("@/api/riff");
            const decks = v2State === "Active"
                ? await import("@/api/v2-adapter").then(m => m.listDecksDualTrack(v2State)).catch(() => [])
                : await riff.getRiffDecks();
            if (targetName) {
                const matched = decks.find((d: any) => d?.name === targetName);
                if (matched?.id) return matched.id;
                const created = v2State === "Active"
                    ? await import("@/api/v2-adapter").then(m => m.createReviewSetOrRiffDeck(v2State, targetName))
                    : await riff.createRiffDeck(targetName);
                if (created?.id) return created.id;
            }
            if (decks[0]?.id) return decks[0].id;
            const fallbackCreated = v2State === "Active"
                ? await import("@/api/v2-adapter").then(m => m.createReviewSetOrRiffDeck(v2State, "外部原子卡"))
                : await riff.createRiffDeck("外部原子卡");
            return fallbackCreated?.id ?? "";
        },
        enroll: async (deck: string, block: string) => {
            await enrollCardsDualTrack({
                v2State: plugin?.flashcardV2?.state ?? null,
                deckID: deck,
                blockIDs: [block],
                legacyAddFn: addRiffCards,
            });
        },
        markSourceCarded: async (sourceBlockId: string, createdBlockId: string) => {
            await setBlockAttrs(sourceBlockId, {
                "custom-lv-carded": "true",
                "custom-lv-card-block": createdBlockId,
            });
        },
        verifySourceBlock: async (sourceBlockId: string) => {
            const { isValidSiyuanBlockId, getBlockDOM } = await import("@/api/siyuan");
            if (!isValidSiyuanBlockId(sourceBlockId)) return false;
            try {
                const dom = await getBlockDOM(sourceBlockId);
                return Boolean(dom && dom.trim());
            } catch {
                return false;
            }
        },
        inbox: async (docID: string) => {
            const current = await readPluginJsonFile(plugin.name, INBOX_DATA) as { version?: number; items?: unknown } | null;
            if (current && (current.version !== 1 || !Array.isArray(current.items))) throw new Error("Invalid material inbox; no replacement written");
            const next = normalizeInbox(current);
            addInboxItem(next, docID);
            await writePluginJsonFile(plugin.name, INBOX_DATA, next);
            const raw = await readPluginJsonFile(plugin.name, INBOX_DATA);
            if (!normalizeInbox(raw).items.some(item => item.blockID === docID)) throw new Error("Extract inbox readback failed");
            plugin.inbox = next;
            plugin.persistedInboxSnapshot = cloneStore(next);
            plugin.notifyInboxChanged();
        },
    });
    return plugin.externalIntake;
}

export function receiveCardsExtract(plugin: any, envelope: ExtractEnvelope) {
    return getExternalIntake(plugin)(envelope, "extract");
}

export function createCardsExternalAtomicCard(plugin: any, input: IntakeInput) {
    const content = input.content.replace(/\s*\n+\s*/g, " ").trim();
    const qid = String(input.qid || input.cardAttrs?.["custom-exam-qid"] || input.cardAttrs?.["custom-exam-card-qid"] || "").trim();
    const mergedCardAttrs = qid
        ? { ...(input.cardAttrs ?? {}), "custom-exam-qid": qid, "custom-exam-card-qid": qid }
        : input.cardAttrs;
    if (!(input.sourceBlockId && qid)) {
        const decision = validateCardEntry({ blockID: "external-draft", markdown: content, attrs: mergedCardAttrs });
        if (!decision.ok) return Promise.resolve({ ok: false as const, code: "invalid-card", message: "Atomic card requires an independently recallable question and answer" });
    }
    if (qid && input.sourceBlockId) {
        if (!plugin.blockQidCache) plugin.blockQidCache = new Map<string, string>();
        plugin.blockQidCache.set(input.sourceBlockId, qid);
    }
    return getExternalIntake(plugin)({ ...input, content, cardAttrs: mergedCardAttrs, ...(qid ? { qid } : {}) }, "atomic");
}

export function handleCardsQuickAction(plugin: any, action: string): void {
    const act = String(action || "").toLowerCase();
    if (act.includes("复习") || act.includes("review") || act.includes("会话")) {
        plugin.openReviewTab();
    } else if (act.includes("抽取") || act.includes("选区") || act.includes("制卡")) {
        plugin.openQuickCard();
    } else if (act.includes("重新计算") || act.includes("曲线") || act.includes("排期") || act.includes("fsrs")) {
        invalidateDueCache();
        plugin.refreshDueBadge();
        plugin.showNotice("已重新计算卡片遗忘曲线排期与待复习卡池", 2500, "info");
    } else if (act.includes("水蛭")) {
        plugin.openTabOf(TAB_DASHBOARD, { tab: "maintenance" });
    } else if (act.includes("牌组") || act.includes("卡组") || act.includes("卡包")) {
        plugin.openTabOf(TAB_DASHBOARD, { tab: "decks" });
    } else if (act.includes("管理")) {
        plugin.openTabOf(TAB_DASHBOARD, { tab: "manage" });
    } else {
        plugin.openTabOf(TAB_DASHBOARD);
    }
}

const registeredLaunchpadPlugins = new WeakSet<object>();

export function registerCardsLaunchpad(plugin: any): void {
    const due = plugin.getDueCount();
    const badge = due > 0 ? `${due} 待复习` : undefined;
    const topBarElement = plugin.ensureTopBarElement() || undefined;
    if (registeredLaunchpadPlugins.has(plugin)) {
        lvLaunchpad.updateItem("siyuan-lv-cards", { badge, topBarElement });
        return;
    }
    registeredLaunchpadPlugins.add(plugin);
    const unreg = lvLaunchpad.register({
        id: "siyuan-lv-cards",
        name: "闪卡",
        fullName: "小驴闪卡",
        svgIcon: "iconLvCards",
        color: "#f43f5e",
        desc: "间隔复习 · 记忆曲线",
        digit: 6,
        badge,
        badgeType: "error",
        badgeProvider: () => {
            const n = plugin.getDueCount();
            return n > 0 ? `${n} 待复习` : undefined;
        },
        actions: [
            "开始今日复习",
            "快速制卡",
            "水蛭卡预警",
            "管理卡组",
        ],
        topBarElement,
        onClick: () => plugin.openTabOf(TAB_DASHBOARD),
        onAction: (action: string) => handleCardsQuickAction(plugin, action),
    });
    plugin.disposerRegistry.register(() => {
        registeredLaunchpadPlugins.delete(plugin);
        unreg();
    });
}

export async function searchCardsForOmnisearch(plugin: any, keyword: string): Promise<LvSearchResultItem[]> {
    const kw = (keyword || "").trim();
    if (!kw) return [];
    const safeKw = kw.replace(/\\/g, "\\\\").replace(/'/g, "''").replace(/%/g, "\\%").replace(/_/g, "\\_");
    const results: LvSearchResultItem[] = [];
    try {
        const v2State = plugin?.flashcardV2?.state ?? null;
        const decks = v2State === "Active"
            ? await import("@/api/v2-adapter").then(m => m.listDecksDualTrack(v2State)).catch(() => [])
            : await import("@/api/riff").then(m => m.getRiffDecks()).catch(() => []);
        const isDeckGenericQuery = kw.includes("牌组") || kw.includes("卡组") || kw.includes("卡包") || kw.includes("deck");
        for (const deck of decks) {
            if (deck.name && (isDeckGenericQuery || deck.name.toLowerCase().includes(kw.toLowerCase()))) {
                results.push({
                    id: `deck-${deck.id}`,
                    source: "闪卡",
                    category: "deck",
                    title: `牌组: ${deck.name}`,
                    snippet: `共包含 ${deck.size ?? 0} 张闪卡`,
                    badge: `${deck.size ?? 0} 张`,
                    onClick: () => {
                        plugin.openTabOf(TAB_DASHBOARD, { tab: "manage" });
                    },
                });
            }
        }
        const rows = await sqlQuery(
            `SELECT id, content, markdown, ial, root_id, updated FROM blocks WHERE (ial LIKE '%custom-riff-decks=%' OR ial LIKE '%custom-flashcard%') AND (content LIKE '%${safeKw}%' ESCAPE '\\\\' OR markdown LIKE '%${safeKw}%' ESCAPE '\\\\') ORDER BY updated DESC LIMIT 15`
        ).catch(() => []);
        const seenCardIds = new Set<string>();
        if (Array.isArray(rows)) {
            for (const row of rows) {
                if (isBlockFlashcardExcluded(row.ial)) continue;
                const blockId = String(row.id);
                if (!blockId || seenCardIds.has(blockId)) continue;
                seenCardIds.add(blockId);
                const content = String(row.content || row.markdown || "").trim();
                const firstLine = content.split("\n")[0] || content;
                results.push({
                    id: blockId,
                    source: "闪卡",
                    category: "card",
                    title: firstLine.length > 36 ? firstLine.slice(0, 36) + "..." : firstLine,
                    snippet: content.length > 80 ? content.slice(0, 80) + "..." : content,
                    badge: "记忆卡",
                    linkBlockId: blockId,
                    onClick: () => {
                        plugin.openTabOf(TAB_REVIEW, { scope: `card:${blockId}` });
                    },
                });
            }
        }
        const v2BlockIDs = plugin.v2SourceIndex?.getAllSourceBlockIDs?.() as Set<string> | undefined;
        if (v2BlockIDs && v2BlockIDs.size > 0) {
            const v2Candidates = Array.from(v2BlockIDs).filter(id => !seenCardIds.has(id)).slice(0, 50);
            if (v2Candidates.length > 0) {
                const inList = v2Candidates.map(id => `'${String(id).replace(/'/g, "''")}'`).join(",");
                const v2Rows = await sqlQuery(
                    `SELECT id, content, markdown, ial, updated FROM blocks WHERE id IN (${inList}) AND (content LIKE '%${safeKw}%' ESCAPE '\\\\' OR markdown LIKE '%${safeKw}%' ESCAPE '\\\\') ORDER BY updated DESC LIMIT 15`
                ).catch(() => []);
                if (Array.isArray(v2Rows)) {
                    for (const row of v2Rows) {
                        if (isBlockFlashcardExcluded(row.ial)) continue;
                        const blockId = String(row.id);
                        if (!blockId || seenCardIds.has(blockId)) continue;
                        seenCardIds.add(blockId);
                        const content = String(row.content || row.markdown || "").trim();
                        const firstLine = content.split("\n")[0] || content;
                        results.push({
                            id: blockId,
                            source: "闪卡",
                            category: "card",
                            title: firstLine.length > 36 ? firstLine.slice(0, 36) + "..." : firstLine,
                            snippet: content.length > 80 ? content.slice(0, 80) + "..." : content,
                            badge: "V2 记忆卡",
                            linkBlockId: blockId,
                            onClick: () => {
                                plugin.openTabOf(TAB_REVIEW, { scope: `card:${blockId}` });
                            },
                        });
                    }
                }
            }
        }
    } catch {}
    return results;
}

function seedFlashcardActionsInStoreOnce(): void {
    try {
        if (typeof localStorage === "undefined") return;
        const SEED_KEY = "lv_cards_ba_actions_seeded_v1";
        const SEED_SUPERBLOCK_KEY = "lv_cards_ba_superblock_seeded_v1";
        const needBaseSeed = localStorage.getItem(SEED_KEY) !== "1";
        const needSuperblockSeed = localStorage.getItem(SEED_SUPERBLOCK_KEY) !== "1";
        if (!needBaseSeed && !needSuperblockSeed) return;

        const targetIds = needBaseSeed
            ? ["remove-from-deck", "add-to-inbox", "make-superblock-card"]
            : ["make-superblock-card"];
        const cfg = lvBlockAssistant.getStoreConfig?.();
        if (cfg && Array.isArray(cfg.enabledActionIds)) {
            const nextEnabled = [...cfg.enabledActionIds];
            let changed = false;
            for (const id of targetIds) {
                if (!nextEnabled.includes(id)) {
                    nextEnabled.push(id);
                    changed = true;
                }
            }
            if (changed) {
                lvBlockAssistant.saveStoreConfig({ ...cfg, enabledActionIds: nextEnabled });
            }
        }
        if (needBaseSeed) localStorage.setItem(SEED_KEY, "1");
        if (needSuperblockSeed) localStorage.setItem(SEED_SUPERBLOCK_KEY, "1");
    } catch {}
}

export function setupEcosystemIntegrations(plugin: any): void {
    // 唯一块助手底座接管（不传入自定义 openMenuFn，由共享 #lv-shared-block-capsule 与纯 --b3-* .lv-bam 统一接管）
    if (typeof lvBlockAssistant?.ensureLeader === "function") {
        plugin.disposerRegistry.register(
            lvBlockAssistant.ensureLeader("siyuan-lv-cards"),
        );
    }

    if (typeof lvBlockAssistant?.registerBadgeProvider === "function") {
        plugin.disposerRegistry.register(
            lvBlockAssistant.registerBadgeProvider("siyuan-lv-cards", (blockID: string, blockEl?: HTMLElement | null) => {
                const targetEl = blockEl || (typeof document !== "undefined" ? findActiveProtyleBlockElement(blockID) : null);
                if (isBlockFlashcardExcluded(targetEl)) {
                    return null;
                }
                const isDomCard = Boolean(targetEl && isCardEditorBlock(targetEl));
                const isV2Card = Boolean(plugin.v2SourceIndex?.hasBlock?.(blockID));
                if (!isDomCard && !isV2Card) {
                    return null;
                }
                const q = (targetEl?.getAttribute?.("custom-riff-title") || targetEl?.getAttribute?.("custom-lv-question") || "").trim();
                return {
                    isCard: true,
                    tooltipHint: q ? `✦ 闪卡 · 问: ${q.slice(0, 40)}` : "✦ 闪卡",
                };
            }),
        );
    }

    if (typeof lvBlockAssistant?.registerAction === "function") {
        // 3.9 加密本准入：块助手入口也不能绕过（属性写入会落到加密本）。
        const assertEncryptedAllowed = async (blockIDs: string[]): Promise<boolean> => {
            try {
                const result = await plugin.checkEncryptedBlocks?.(blockIDs);
                if (!result || result.ok) return false;
                plugin.showNotice(plugin.encryptedNotebookBlockedText?.(result)
                    || "加密笔记本暂不支持闪卡制卡、入组、文档温故与复习。请改用普通笔记本。", 3400, "error");
                return true;
            } catch {
                return false;
            }
        };
        seedFlashcardActionsInStoreOnce();
        const flashcardActions = [
            {
                id: "edit-card-qa",
                group: "study" as const,
                label: "闪卡制卡 / 属性问答",
                subtitle: "零污染属性提问 · 主动回忆工作台",
                glyph: "✏️",
                sourceType: "ecosystem" as const,
                sourcePlugin: "小驴闪卡",
                sourcePluginId: "siyuan-lv-cards",
                requiresPlugin: "siyuan-lv-cards",
                featured: true,
                badgeText: "闪卡 · Alt+Q",
                singleOnly: true,
                preferredBlockKinds: ["paragraph", "quote"],
                installed: true,
                isAvailable: (s: any) => !s?.isDocument && !s?.isReadOnly,
                execute: async (blockID: string) => {
                    const blocked = await assertEncryptedAllowed([blockID]);
                    if (blocked) return;
                    await plugin.openCardQuestionDialog(blockID);
                },
            },
            {
                id: "make-cloze",
                group: "study" as const,
                label: "挖空制卡",
                subtitle: "单块或多块框选制作挖空闪卡（支持划词挖空、已有 ==高亮== 直入与多块挖空）",
                glyph: "🎯",
                sourceType: "ecosystem" as const,
                sourcePlugin: "小驴闪卡",
                sourcePluginId: "siyuan-lv-cards",
                requiresPlugin: "siyuan-lv-cards",
                supportsBatch: true,
                excludedBlockKinds: ["code", "math", "table"],
                installed: true,
                isAvailable: (s: any) => !s?.isDocument && !s?.isReadOnly && s?.blockKind !== "code" && s?.blockKind !== "math" && s?.blockKind !== "table",
                execute: async (blockID: string, _snap: any, batchIDs?: string[]) => {
                    await plugin.makeClozeCard(blockID, undefined, undefined, batchIDs);
                },
            },
            {
                id: "make-occlusion",
                group: "study" as const,
                label: "制作遮挡卡",
                subtitle: "在图片区域标记并生成遮挡记忆卡",
                glyph: "🖼️",
                sourceType: "ecosystem" as const,
                sourcePlugin: "小驴闪卡",
                sourcePluginId: "siyuan-lv-cards",
                requiresPlugin: "siyuan-lv-cards",
                singleOnly: true,
                excludedBlockKinds: ["code", "math"],
                installed: true,
                isAvailable: (s: any) => !s?.isReadOnly && Boolean(s?.hasImage),
                execute: async (blockID: string) => {
                    await plugin.openDeckPicker([blockID], {
                        skipAdd: true,
                        onPicked: (deckID: string) => void plugin.openOcclusionEditor(blockID, deckID),
                    });
                },
            },
            {
                id: "make-superblock-card",
                group: "study" as const,
                label: "超级块制卡",
                subtitle: "选中多块一键合并为超级块闪卡并加入卡组（支持已有超级块直入）",
                glyph: "🧱",
                sourceType: "ecosystem" as const,
                sourcePlugin: "小驴闪卡",
                sourcePluginId: "siyuan-lv-cards",
                requiresPlugin: "siyuan-lv-cards",
                featured: true,
                badgeText: "超级块",
                supportsBatch: true,
                installed: true,
                isAvailable: (s: any) => !s?.isDocument && !s?.isReadOnly,
                execute: async (blockID: string, _snap: any, batchIDs?: string[]) => {
                    const blocked = await assertEncryptedAllowed(batchIDs && batchIDs.length > 1 ? batchIDs : [blockID]);
                    if (blocked) return;
                    await plugin.makeSuperblockCard(blockID, batchIDs);
                },
            },
            {
                id: "add-to-deck",
                group: "study" as const,
                label: "加入卡组",
                subtitle: "收录入指定卡组并开启间隔重复复习",
                glyph: "📚",
                sourceType: "ecosystem" as const,
                sourcePlugin: "小驴闪卡",
                sourcePluginId: "siyuan-lv-cards",
                requiresPlugin: "siyuan-lv-cards",
                supportsBatch: true,
                installed: true,
                isAvailable: (s: any) => !s?.isDocument && !s?.isReadOnly && Boolean(s?.isCard || s?.hasCloze || s?.hasQaPattern),
                execute: async (blockID: string, _snap: any, batchIDs?: string[]) => {
                    const ids = batchIDs && batchIDs.length > 1 ? batchIDs : [blockID];
                    await plugin.openDeckPicker(ids);
                },
            },
            {
                id: "remove-from-deck",
                group: "study" as const,
                label: "移出卡组",
                subtitle: "将当前闪卡从复习卡组中移除（保留正文块）",
                glyph: "📤",
                sourceType: "ecosystem" as const,
                sourcePlugin: "小驴闪卡",
                sourcePluginId: "siyuan-lv-cards",
                requiresPlugin: "siyuan-lv-cards",
                destructive: true,
                supportsBatch: true,
                installed: true,
                isAvailable: (s: any) => !s?.isDocument && !s?.isReadOnly && Boolean(s?.isCard),
                execute: async (blockID: string, _snap: any, batchIDs?: string[]) => {
                    const ids = batchIDs && batchIDs.length > 1 ? batchIDs : [blockID];
                    await plugin.removeCardsFromDeck(ids);
                    lvBlockAssistant.refreshCapsule(blockID);
                },
            },
            {
                id: "add-to-inbox",
                group: "study" as const,
                label: "加入材料收件箱",
                subtitle: "暂存至制卡收集箱供集中批处理",
                glyph: "📥",
                sourceType: "ecosystem" as const,
                sourcePlugin: "小驴闪卡",
                sourcePluginId: "siyuan-lv-cards",
                requiresPlugin: "siyuan-lv-cards",
                supportsBatch: true,
                installed: true,
                isAvailable: (s: any) => !s?.isDocument && Boolean(s?.hasText || s?.hasImage),
                execute: async (blockID: string, _snap: any, batchIDs?: string[]) => {
                    const ids = batchIDs && batchIDs.length > 1 ? batchIDs : [blockID];
                    await plugin.addInboxItems(ids);
                    plugin.showNotice(`已将 ${ids.length} 个内容块收入闪卡材料收件箱`, 2200, "info");
                },
            },
        ];
        for (const act of flashcardActions) {
            plugin.disposerRegistry.register(lvBlockAssistant.registerAction(act));
        }
    }

    plugin.disposerRegistry.register(mountCardsBridge({
        getStats: async () => {
            const day = plugin.revlog.days[todayDate()];
            return {
                todayReviews: day?.review ?? 0,
                todayNew: day?.new ?? 0,
                todayForget: day?.forget ?? 0,
                streak: calcStreak(plugin.revlog),
                dueCount: await cachedDueCount(plugin.flashcardV2?.state ?? null).catch(() => 0),
                historyDays: Object.keys(plugin.revlog.days).length,
            };
        },
        getDueSummary: async () => {
            const d = await getDueCardsDualTrack("", plugin.flashcardV2?.state ?? null).catch(() => null);
            const today = todayDate();
            const dayStat = plugin.revlog?.days?.[today];
            const todayReviewed = (dayStat?.new ?? 0) + (dayStat?.review ?? 0);
            return {
                unreviewedCount: d?.unreviewedCount ?? 0,
                unreviewedNewCardCount: d?.unreviewedNewCardCount ?? 0,
                unreviewedOldCardCount: d?.unreviewedOldCardCount ?? 0,
                todayReviewedCount: todayReviewed,
                updatedAt: new Date().toISOString(),
            };
        },
        openHub: (tab: any) => plugin.openTabOf(TAB_DASHBOARD, tab ? { tab } : undefined),
        openReview: (opts: any) => plugin.openTabOf(TAB_REVIEW, opts as Record<string, unknown>),
        receiveExtract: async (envelope: ExtractEnvelope) => receiveCardsExtract(plugin, envelope),
        createCard: async (input: IntakeInput) => createCardsExternalAtomicCard(plugin, input),
        openCardQuestionDialog: (blockID?: string) => void plugin.openCardQuestionDialog(blockID),
        openBlockActionCenter: (blockID: string, anchor?: HTMLElement) => void plugin.openBlockActionCenter(blockID, anchor || document.body),
        openDeckPicker: (blockIDs: string[]) => plugin.openDeckPicker(blockIDs),
        makeClozeCard: (blockID: string, range?: Range | null, text?: string, batchIDs?: string[]) => plugin.makeClozeCard(blockID, range, text, batchIDs),
        openOcclusionFlow: (blockID: string) => plugin.openDeckPicker([blockID], {
            skipAdd: true,
            onPicked: (deckID: string) => void plugin.openOcclusionEditor(blockID, deckID),
        }),
        makeSuperblockCard: (blockID: string, batchIDs?: string[]) => plugin.makeSuperblockCard(blockID, batchIDs),
        removeCardsFromDeck: (blockIDs: string[]) => plugin.removeCardsFromDeck(blockIDs),
    }));

    plugin.disposerRegistry.register(registerRaikiriHomeModuleGuarded({
        moduleId: "cards-due-summary",
        title: "待复习闪卡",
        icon: "iconLvCards",
        category: "learning",
        supportedDevices: ["desktop", "sidebar", "mobile"],
        sizes: ["small", "medium", "wide"],
        description: "待复习闪卡统计与今日记忆节奏",
        source: { pluginId: "siyuan-lv-cards", name: "小驴闪卡" },
        read: async () => {
            const due = await getDueCardsDualTrack("", plugin.flashcardV2?.state ?? null).catch(() => null);
            const today = todayDate();
            const todayReviewed = plugin.revlog?.days?.[today]?.review ?? 0;
            const streak = calcStreak(plugin.revlog);
            const totalDue = due?.unreviewedCount ?? 0;
            return {
                items: [
                    { label: "待复习", value: `${due?.unreviewedOldCardCount ?? 0} 张` },
                    { label: "新卡片", value: `${due?.unreviewedNewCardCount ?? 0} 张` },
                    { label: "今日已学", value: `${todayReviewed} 张` },
                ],
                stat: {
                    value: String(totalDue),
                    label: "今日待复习",
                    sub: `连续学习 ${streak} 天`,
                },
                emptyHint: totalDue === 0 ? "今日闪卡已全部复习完毕 🎉" : "",
                status: "ready",
            };
        },
        open: () => plugin.openTabOf(TAB_REVIEW),
    }));

    plugin.disposerRegistry.register(lvNotify.registerPlugin("siyuan-lv-cards"));

    plugin.disposerRegistry.register(lvBackup.register(
        "siyuan-lv-cards",
        async () => plugin.dumpData(),
        async (data: any) => plugin.restoreData(data),
    ));

    if (typeof lvSnapshotVault?.register === "function") {
        const vaultUnreg = lvSnapshotVault.register(createCardsVaultAdapter(plugin));
        plugin.disposerRegistry.register(() => {
            try { vaultUnreg(); } catch {}
            try { lvSnapshotVault.unregister("siyuan-lv-cards"); } catch {}
        });
    }

    plugin.disposerRegistry.register(lvTicker.onDateCross("siyuan-lv-cards", async (todayKey: string) => {
        lvLog("info", `[lvTicker] date crossed to ${todayKey}, recalculating due pool`);
        if (rollDateIfNeeded(plugin.suspendToday)) {
            await plugin.storageCoordinator.save(SUSPEND_TODAY_DATA, plugin.suspendToday);
        }
        invalidateDueCache();
        plugin.refreshDueBadge();
        try {
            (plugin.eventBus as any).emit(LV_EVENTS.storesChanged, storesChangedEvent([SUSPEND_TODAY_DATA]));
        } catch {}
    }));

    registerCardsLaunchpad(plugin);
    lvLaunchpad.registerHostApi({
        openTab,
        openMobileFileById: canOpenMobileFile() ? (app: any, id: string) => openMobileFile(app, id) : undefined,
        fetchSyncPost,
        app: plugin.app,
    });
    plugin.disposerRegistry.register(lvLaunchpad.ensureUnifiedEntry(plugin));

    plugin.disposerRegistry.register(lvOmnisearch.registerProvider("siyuan-lv-cards", (keyword) => {
        return searchCardsForOmnisearch(plugin, keyword);
    }));

    plugin.disposerRegistry.register(lvAutomation.registerRule({
        id: "rule-exam-to-cards",
        name: "考试做错题 ➔ 自动同步闪卡生成复习卡",
        desc: "小驴考试做错题时，自动在闪卡生成待复习卡片（默认关闭，可在自动化设置中开启）",
        enabled: false,
        triggerSource: "siyuan-exam",
        triggerType: "wrong-question",
        actionPlugin: "siyuan-lv-cards",
        actionName: "create-card",
        execute: async (payload: any) => {
            return await createCardFromWrongQuestion(plugin, payload);
        },
    }));

    plugin.disposerRegistry.register(lvAutomation.registerRule({
        id: "rule-glean-to-cards",
        name: "拾遗高亮 ➔ 自动同步闪卡生成复习卡",
        desc: "小驴拾遗高亮制卡请求时，自动在闪卡生成待复习新卡",
        enabled: true,
        triggerSource: "siyuan-glean",
        triggerType: "create-card-request",
        actionPlugin: "siyuan-lv-cards",
        actionName: "create-card",
        execute: async (payload: any) => {
            const front = String(payload?.front || "").trim();
            const back = String(payload?.back || "").trim();
            if (!front) return false;
            const targetDeckName = String(payload?.deckName || payload?.sourceTitle || "小驴拾遗").trim() || "小驴拾遗";
            let content = front;
            const cardAttrs: Record<string, string> = {};
            if (back) {
                const safeInline = !back.includes("\n") && !back.includes("==") && !front.includes("==");
                if (safeInline) {
                    content = `${front} ==${back}==`;
                } else {
                    cardAttrs["custom-lv-attr-subtype"] = "direct";
                    cardAttrs["custom-lv-answer"] = back.replace(/[\r\n]+/g, " ").trim();
                    cardAttrs["custom-riff-answer"] = back.replace(/[\r\n]+/g, " ").trim();
                }
            } else if (!front.includes("==") && !/::/.test(front)) {
                const reflection = payload?.sourceTitle
                    ? `💡 反思与要点（来自《${String(payload.sourceTitle).trim()}》）：请结合原文回顾该摘录的核心含义与启发`
                    : "💡 反思与要点：请回顾该摘录的核心含义、适用场景与个人启发";
                content = front.startsWith(">") ? front : `> 📌 摘录：${front}`;
                cardAttrs["custom-lv-attr-subtype"] = "direct";
                cardAttrs["custom-lv-answer"] = reflection;
                cardAttrs["custom-riff-answer"] = reflection;
            }
            return (await createCardsExternalAtomicCard(plugin, {
                content,
                sourceBlockId: payload?.sourceBlockId,
                sourceDocId: payload?.sourceDocId,
                sourceTitle: payload?.sourceTitle,
                deckName: targetDeckName,
                tags: payload?.tags,
                requestId: payload?.requestId,
                ...(Object.keys(cardAttrs).length > 0 ? { cardAttrs } : {}),
            })).ok;
        },
    }));

    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
        const onIncrementalExtract = (evt: Event) => {
            const detail = (evt as CustomEvent).detail;
            if (detail) {
                const envelope: ExtractEnvelope = {
                    content: String(detail?.text || detail?.content || detail?.front || ""),
                    sourceBlockId: String(detail?.sourceBlockId || ""),
                    sourceDocId: detail?.sourceDocId || detail?.docId,
                    sourceTitle: detail?.sourceTitle || detail?.docTitle,
                    tags: detail?.tags,
                    requestId: detail?.requestId,
                };
                void receiveCardsExtract(plugin, envelope);
            }
        };
        window.addEventListener("lv-cards:incremental-extract", onIncrementalExtract);
        plugin.disposerRegistry.register(() => {
            window.removeEventListener("lv-cards:incremental-extract", onIncrementalExtract);
        });

        const onNoticeMuteForever = (evt: Event) => {
            const detail = (evt as CustomEvent<{ category?: string; source?: string }>).detail;
            const cat = detail?.category;
            if (cat === "daily-review-reminder" || cat === "exam-milestone" || detail?.source === "小驴闪卡") {
                if (plugin.settings?.reminderEnabled !== false) {
                    plugin.settings.reminderEnabled = false;
                    if (typeof plugin.saveSettingsNow === "function") {
                        void plugin.saveSettingsNow().catch(() => {});
                    }
                }
            }
        };
        window.addEventListener("lv-notice-mute-forever", onNoticeMuteForever);
        plugin.disposerRegistry.register(() => {
            window.removeEventListener("lv-notice-mute-forever", onNoticeMuteForever);
        });
    }
}

export function setupPluginMenusAndCommands(plugin: any): void {
    plugin.protyleSlash = [
        {
            filter: ["flashcard", "card", "shanka", "zhika", "sk", "zk", "小驴闪卡", "闪卡", "制作闪卡"],
            html: `<div class="b3-list-item__first"><span class="b3-list-item__text">${plugin.i18n.slashMakeCard ?? "小驴闪卡：将当前块制卡"}</span><span class="b3-list-item__meta">Flashcard</span></div>`,
            id: "lv-cards-slash-make",
            callback: (_p: any, n: any) => { const id = n?.getAttribute("data-node-id"); if (id) void plugin.openDeckPicker([id]); else void plugin.openQuickCard(); },
        },
        {
            filter: ["qa", "q", "wd", "wenda", "question", "wentika", "属性问答", "问答卡", "设为问答卡", "免侵入制卡", "闪卡问题"],
            html: `<div class="b3-list-item__first"><span class="b3-list-item__text">${plugin.i18n.slashSetCardQuestion ?? "小驴闪卡：设为免侵入属性问答卡"}</span><span class="b3-list-item__meta">Alt+Q / Q&amp;A</span></div>`,
            id: "lv-cards-slash-attr-qa",
            callback: (_p: any, n: any) => {
                const id = n?.getAttribute("data-node-id") || n?.closest?.("[data-node-id]")?.getAttribute("data-node-id");
                if (id) void plugin.openCardQuestionDialog(id); else void plugin.openActiveBlockQuestionDialog();
            },
        },
        {
            filter: ["block", "action", "kuai", "kuaizhushou", "zhushou", "cz", "caozuo", "块助手", "操作中心", "块操作中心", "块级操作"],
            html: `<div class="b3-list-item__first"><span class="b3-list-item__text">${plugin.i18n.slashBlockActionCenter ?? "小驴块助手：打开块操作中心"}</span><span class="b3-list-item__meta">Alt+B / Action</span></div>`,
            id: "lv-cards-slash-block-action",
            callback: (_p: any, n: any) => {
                const id = n?.getAttribute("data-node-id") || n?.closest?.("[data-node-id]")?.getAttribute("data-node-id");
                if (id) {
                    const targetEl = (findActiveProtyleBlockElement(id, n) || n) as HTMLElement;
                    const anchor = findFloatingPillAnchor(id) || targetEl || document.body;
                    void plugin.openBlockActionCenter(id, anchor);
                } else void plugin.openActiveBlockActionCenter();
            },
        },
    ];

    registerPluginCommands({
        addCommand: (opts: any) => plugin.addCommand(opts), i18n: plugin.i18n,
        openDashboard: (tab?: string) => plugin.openTabOf(TAB_DASHBOARD, tab ? { tab } : undefined),
        openReview: (opts?: any) => plugin.openTabOf(TAB_REVIEW, opts),
        openManager: () => plugin.openTabOf(TAB_DASHBOARD, { tab: "manage" }),
        openQuickCard: () => plugin.openQuickCard(), openAIWizard: () => plugin.openAIWizard(),
        openRepairDrill: () => plugin.openRepairDrill(), openPalette: () => plugin.openPalette(),
        copyDiagnostics: () => plugin.copyDiagnostics(), openChallenge: () => plugin.openChallenge(),
        openMarkerCards: () => plugin.openMarkerCards(), openPairing: () => plugin.openPairing(),
        openHelpDoc: () => plugin.openHelpDoc(), createSampleWorkspace: () => plugin.createSampleWorkspace(),
        openDynamicBoard: () => plugin.openOrCreateDynamicBoardDoc(), togglePresentationPrivacy: () => plugin.togglePresentationPrivacy(),
        openCurrentBlockQuestionDialog: () => plugin.openActiveBlockQuestionDialog(), openBlockActionCenter: () => plugin.openActiveBlockActionCenter(),
        isBlockAssistantEnabled: () => lvBlockAssistant.isEnabled(),
        // WO-13：双向导出 / 模板设计器 / 外部导入（均为只读导出或 V2 实体写入，不碰用户 Markdown）
        openAnkiExport: () => plugin.openAnkiExport(), openPrintSheet: () => plugin.openPrintSheet(),
        openTemplateEditor: () => plugin.openTemplateEditor(), openExternalImport: () => plugin.openExternalImport(),
    });

    plugin.eventBus.on("click-flashcard-action", plugin.sessionService.onNativeCardAction);
    plugin.disposerRegistry.register(() => plugin.eventBus.off("click-flashcard-action", plugin.sessionService.onNativeCardAction));
    plugin.eventBus.on("flashcard-review-card-shown", plugin.sessionService.onV2CardShown);
    plugin.disposerRegistry.register(() => plugin.eventBus.off("flashcard-review-card-shown", plugin.sessionService.onV2CardShown));
    plugin.eventBus.on("flashcard-review-rating-completed", plugin.sessionService.onV2RatingCompleted);
    plugin.disposerRegistry.register(() => plugin.eventBus.off("flashcard-review-rating-completed", plugin.sessionService.onV2RatingCompleted));
    plugin.eventBus.on("flashcard-review-undone", plugin.sessionService.onV2ReviewUndone);
    plugin.disposerRegistry.register(() => plugin.eventBus.off("flashcard-review-undone", plugin.sessionService.onV2ReviewUndone));
    plugin.eventBus.on("click-blockicon", plugin.editorMenuListeners.onBlockIcon);
    plugin.disposerRegistry.register(() => plugin.eventBus.off("click-blockicon", plugin.editorMenuListeners.onBlockIcon));
    plugin.eventBus.on("open-menu-content", plugin.editorMenuListeners.onMenuContent);
    plugin.disposerRegistry.register(() => plugin.eventBus.off("open-menu-content", plugin.editorMenuListeners.onMenuContent));
    plugin.eventBus.on("open-menu-doctree", plugin.editorMenuListeners.onDocTreeMenu);
    plugin.disposerRegistry.register(() => plugin.eventBus.off("open-menu-doctree", plugin.editorMenuListeners.onDocTreeMenu));
    // 3.9 图片 `<img>` 右键只发 open-menu-image（不走 click-blockicon / open-menu-content），
    // 不订阅这一路会让图片右键整组小驴菜单缺失。
    plugin.eventBus.on("open-menu-image", plugin.editorMenuListeners.onMenuImage);
    plugin.disposerRegistry.register(() => plugin.eventBus.off("open-menu-image", plugin.editorMenuListeners.onMenuImage));
}

import { type TopbarMenuConfig } from "@/bootstrap/topbar-menu";

export function buildPluginTopbarMenuProps(plugin: any): TopbarMenuConfig {
    return {
        v2State: plugin.flashcardV2 ? plugin.flashcardV2.state : null,
        modules: plugin.settings.modules,
        presentationPrivacy: {
            enabled: plugin.presentationPrivacyController.getState().enabled,
            profile: plugin.presentationPrivacyController.getState().profile,
        },
        i18n: plugin.i18n,
        actions: {
            openDashboard: () => plugin.openTabOf(TAB_DASHBOARD),
            openReview: () => plugin.openTabOf(TAB_REVIEW),
            openManager: () => plugin.openTabOf(TAB_DASHBOARD, { tab: "manage" }),
            openQuickCard: () => plugin.openQuickCard(),
            openOnboarding: () => plugin.openOnboarding(),
            openAIWizard: () => plugin.openAIWizard(),
            openSettingsDialog: () => plugin.openSettingsDialog(),
            togglePresentationPrivacy: () => plugin.togglePresentationPrivacy(),
        },
    };
}
