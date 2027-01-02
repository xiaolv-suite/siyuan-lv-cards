import { sanitizeLvUserError } from "@/libs/lv-notice-kit";
/**
 * 示例卡与示例工作区生成引擎（AR-4）
 * 包含新手引导示例卡（Onboarding Samples）与独立示例工作区（Sample Workspace）的创建、
 * 断点标记恢复、防重复建卡、以及卡组按名复用逻辑。
 */

import { createRiffDeck, getRiffCards, getRiffDecks, removeRiffDeck } from "../api/riff";
import { addRiffCards } from "../api/due-shared";
import {
    createReviewSetOrRiffDeck,
    hasV2TransportAvailable,
    isV2Active,
    listDecksDualTrack,
    removeReviewSetOrRiffDeck,
    removeV2CardsByBlockIDs,
} from "../api/v2-adapter";
import * as dueSharedApi from "../api/due-shared";
import type { FlashcardV2State } from "../api/v2-contract";
import { appendBlock, createDocWithMd, deleteBlock, flushTransaction, setBlockAttrs, sqlQuery } from "../api/siyuan";
import { allTypeSampleCards } from "./sample-cards";
import { parseInteractiveQuiz } from "./quiz-interactive";
import { parseSequenceCard } from "./sequence-card";
import { parseIalAttrs } from "./block-attributes";
import { appendIalLine } from "../libs/core/lv-ial";
import { getChildBlocks } from "../api/siyuan";
import { createNativeAdvancedSource, createNativeBasicSource } from "../api/native-source-create";
import { createPluginCardSource, normalizeExamQuizData, normalizeSequenceData, type FlashcardPluginTransport } from "../api/v2-plugin-types";
import { mutateFlashcardEntities, queryFlashcards, reconcileFlashcardSource, setFlashcardReviewSetMemberships } from "../api/v2-client";
import {
    SANDBOX_ATTR,
    SANDBOX_DECK_NAME,
    SANDBOX_DOC_PATH,
    clearSandboxState,
    readSandboxState,
    writeSandboxState,
} from "./sandbox-mode";
export { sampleCards, allTypeSampleCards } from "./sample-cards";

export interface SampleDocResult {
    docID: string;
    createdCount: number;
    alreadyExisted: boolean;
    /** 入组失败块数（仅在有失败时返回；引导路径不因个别块失败整体中断）。 */
    failed?: number;
}

/**
 * 解析示例入组用的 V2 状态：显式参数优先（含显式 null = 强制 Legacy），
 * 未传时回落到宿主单例（与 due-shared 的 resolveDueV2State 同一口径），
 * 让老调用方不传第三参也能在 V2 Active 下走双轨，避免制造 legacy 卡与分歧。
 */
function resolveSampleV2State(explicit?: FlashcardV2State | null): FlashcardV2State | null {
    if (explicit !== undefined) return explicit;
    try {
        const host = (globalThis as any).__lvCardsPlugin;
        return (host?.flashcardV2?.state ?? null) as FlashcardV2State | null;
    } catch {
        return null;
    }
}

/**
 * 按名称查找或创建 Riff 卡组（重试不重复建组，自动合并清理同名空白重复卡组）
 */
export async function findOrCreateRiffDeck(
    deckName: string,
    v2State?: FlashcardV2State | null,
): Promise<{ id: string; name: string }> {
    const resolvedV2State = resolveSampleV2State(v2State);
    if (isV2Active(resolvedV2State) && hasV2TransportAvailable()) {
        // V2-first：原生 reviewSet 列表/创建；不改动已有重复 reviewSet（避免误删用户卡组）
        const decks = await listDecksDualTrack(resolvedV2State);
        const matches = (Array.isArray(decks) ? decks : []).filter(d => d.name === deckName);
        if (matches.length > 0) {
            const chosen = matches.find(d => (Number(d.size) || 0) > 0) ?? matches[0];
            return { id: String(chosen.id), name: chosen.name || deckName };
        }
        const created = await createReviewSetOrRiffDeck(resolvedV2State, deckName);
        if (!created?.id) throw new Error("创建 V2 卡组失败");
        return { id: String(created.id), name: created.name || deckName };
    }
    const decks = await getRiffDecks();
    const matches = decks.filter(d => d.name === deckName);
    if (matches.length > 0) {
        const chosen = matches.find(d => (Number(d.size) || 0) > 0) ?? matches[0];
        for (const dup of matches) {
            if (dup.id !== chosen.id && (Number(dup.size) || 0) === 0) {
                try {
                    await removeRiffDeck(String(dup.id));
                } catch {
                    // 旁路清理容错
                }
            }
        }
        return { id: String(chosen.id), name: chosen.name };
    }
    const created = await createRiffDeck(deckName);
    const newId = (created as any)?.id ?? created;
    return { id: String(newId), name: deckName };
}

/**
 * WO-04：全类型示例卡创建引擎（24 张，覆盖全部卡型）。
 * 幂等：kind 写入块属性 custom-lv-sample，重跑只补缺失块；attrs 单独补写（存量块不带考试/属性问答/遮挡属性时补齐）。
 * 直接收集 appendBlock 返回的块 ID，不依赖异步 SQLite 索引延迟。
 */
async function createAllTypeSamples(docID: string, extraAttrs?: Record<string, string>): Promise<{ created: number; blockIDs: string[] }> {
    const escapedDoc = docID.replace(/'/g, "''");
    const existing = await sqlQuery(
        `SELECT id, ial FROM blocks WHERE root_id='${escapedDoc}' AND (ial LIKE '%custom-lv-sample=%' OR markdown LIKE '%lv-cards-sample:%') LIMIT 200`,
    );

    let created = 0;
    const blockIDs: string[] = [];
    for (const item of allTypeSampleCards()) {
        const found = existing.find(row => String(row.ial ?? "").includes(`custom-lv-sample="${item.kind}"`));
        let blockID = found?.id ? String(found.id) : "";
        if (!blockID) {
            // 注意：不能把 `{: custom-lv-sample=...}` 拼进 markdown。考试类示例的 md 本身
            // 已带 `{: custom-exam-* }` IAL 行，再拼一行会出现两条连续 IAL，思源会把正文
            // 判成属性而丢内容（真机实测 choice-single/choice-multi/judge/fill 四类变空块）。
            // 幂等标记统一走块属性写入。
            const r = await appendBlock("markdown", item.md, docID);
            if (r?.length && r[0]) {
                blockID = String(r[0]);
                created += 1;
            }
        }
        if (blockID) {
            blockIDs.push(blockID);
            // 幂等标记 + 卡型属性（断点恢复：存量块缺 attrs 时补写）
            try {
                await setBlockAttrs(blockID, { ...(item.attrs ?? {}), "custom-lv-sample": item.kind, ...(extraAttrs ?? {}) });
            } catch {
                // 属性写入旁路容错
            }
        }
    }
    if (created > 0) {
        try {
            await flushTransaction();
        } catch {
            // 旁路容错
        }
    }
    return { created, blockIDs };
}

/**
 * 幂等把块并入卡组（只补缺失且过滤坏块），V2 双轨感知：
 * - 已在卡组判定 = Legacy `getRiffCards` 并集 +（V2 Active 时）`fetchV2CardBlockIDs`；
 * - 入组走 `enrollCardsDualTrack`（V2 Active → createQuickSources + reviewSet 成员关系；
 *   Legacy/未知 → legacyAddFn 即 addRiffCards），缺失块一次提交；
 * - 不抛错：示例工作区是引导路径，个别块失败只记 failed 并在控制台留一行 warn。
 */
async function ensureDeckMembership(
    deckID: string,
    blockIDs: string[],
    v2State?: FlashcardV2State | null,
): Promise<{ joined: number; failed: number }> {
    const uniqueIDs = [...new Set(blockIDs.filter(Boolean))];
    if (uniqueIDs.length === 0) return { joined: 0, failed: 0 };
    try {
        const escaped = uniqueIDs.map(id => `'${id.replace(/'/g, "''")}'`).join(",");
        const rows = await sqlQuery(`SELECT id, markdown FROM blocks WHERE id IN (${escaped}) LIMIT ${Math.max(uniqueIDs.length, 1)}`);
        const validIds: string[] = [];
        for (const row of rows) {
            const id = String(row.id);
            const md = String(row.markdown ?? "").trim();
            // 过滤空导语行或无内容段落，杜绝将无答案的引导文本误当作卡片入库
            if (!md) continue;
            validIds.push(id);
        }
        const targetIds = validIds.length > 0 ? validIds : uniqueIDs;

        // V2 Active：块级「已有卡源」不等于「已加入本卡组」。fetchV2CardBlockIDs 只说明
        // 这些块有 V2 卡，若拿它预判 inDeck，会把 24 张示例块全判成已入组，导致
        // setReviewSetMemberships 完全不执行、卡组 0 张。V2 下直接交给
        // enrollCardsDualTrack：已存在卡只补 include 成员关系，幂等且不会重复建卡。
        const inDeck = new Set<string>();
        if (v2State !== "Active") {
            try {
                const deckCards = await getRiffCards(deckID, 1, 200);
                for (const block of deckCards.blocks) inDeck.add(String(block.id));
            } catch {
                // 卡组读取失败按空集处理：仍尝试入组，重复入组由内核幂等去重
            }
        }

        const missing = v2State === "Active" ? targetIds : targetIds.filter(id => !inDeck.has(id));
        if (missing.length === 0) return { joined: 0, failed: 0 };

        // 双保险：V2 Active 下把旧 riff 卡组 id 映射成 3.9 reviewSet 实体 id。
        let targetDeckID = deckID;
        if (v2State === "Active") {
            try {
                const resolver = (dueSharedApi as any).resolveV2ReviewSetID;
                if (typeof resolver === "function") targetDeckID = await resolver(deckID);
            } catch {
                // 解析失败保留原值，让 enroll 把内核错误如实抛出。
            }
        }

        const enrollFn = Object.prototype.hasOwnProperty.call(dueSharedApi, "enrollCardsDualTrack")
            ? (dueSharedApi as any).enrollCardsDualTrack
            : undefined;
        try {
            if (v2State === "Active") {
                // WO-07 P1：示例块按卡型分流。整组走 createQuickSources 时，挖空/超级块/
                // 真题/属性问答/阶梯/遮挡都不是「quick 块卡」能建的，实测 24 块只成 1 张。
                const routed = await enrollSampleBlocksByKind(targetDeckID, missing, makeDefaultSampleEnrollDeps());
                for (const skip of routed.skipped) {
                    console.warn(`[lv-cards] 示例块未入组（kind=${skip.kind || "?"}）：${skip.reason}`);
                }
                return { joined: routed.joined, failed: routed.failed };
            }
            if (v2State && typeof enrollFn === "function") {
                await enrollFn({
                    v2State,
                    deckID: targetDeckID,
                    blockIDs: missing,
                    mode: "quick",
                    legacyAddFn: addRiffCards,
                });
            } else {
                await addRiffCards(targetDeckID, missing);
            }
        } catch (e) {
            // 不中断引导：把失败块数如实返回，由调用方/日志暴露，绝不静默当成成功。
            console.warn(`[lv-cards] 示例卡组入组失败（${missing.length} 块）：`, e);
            return { joined: 0, failed: missing.length };
        }
        return { joined: missing.length, failed: 0 };
    } catch (e) {
        console.warn(`[lv-cards] 示例卡组入组前置检查失败（${uniqueIDs.length} 块）：`, e);
        return { joined: 0, failed: uniqueIDs.length };
    }
}

/**
 * 创建新手引导示例卡（24 张全类型：qa/cloze/分组挖空/属性问答 3 子型/客观题/超级块/分隔符/阶梯/备注/遮挡…）
 * 具备标记断点恢复：半途失败时只补缺失块，且幂等入组（V2 双轨感知，老调用不传 v2State 也能跑）。
 */
export async function createOnboardingSampleCards(
    nbId: string,
    i18n: Record<string, any>,
    v2State?: FlashcardV2State | null,
): Promise<string> {
    const resolvedV2State = resolveSampleV2State(v2State);
    const deckName = String(i18n.onboardingDeckName ?? "示例卡组");
    const deck = await findOrCreateRiffDeck(deckName, resolvedV2State);

    const docID = await createDocWithMd(nbId, "小驴闪卡/示例卡", "");
    if (!docID) {
        throw new Error(i18n.quickCardFail ?? "创建示例卡文档失败");
    }

    const { blockIDs } = await createAllTypeSamples(docID);

    const escapedDoc = docID.replace(/'/g, "''");
    const rows = await sqlQuery(`SELECT id FROM blocks WHERE root_id='${escapedDoc}' AND ial LIKE '%custom-lv-sample=%' LIMIT 200`);
    const allBlockIDs = [...new Set([...blockIDs, ...rows.map(row => String(row.id))])];
    await ensureDeckMembership(deck.id, allBlockIDs, resolvedV2State);

    // 兼容旧版 5 张示例（正文注释标记）：仍存在时一并入组，避免老用户示例「消失」
    const legacy = await sqlQuery(
        `SELECT id FROM blocks WHERE root_id='${escapedDoc}' AND markdown LIKE '%lv-cards-sample:%' LIMIT 200`,
    );
    if (legacy.length > 0) {
        await ensureDeckMembership(deck.id, legacy.map(row => String(row.id)), resolvedV2State);
    }

    return docID;
}

/**
 * 生成全套示例工作区文档（命令面板调用）——与引导示例同一套 24 张全类型内容。
 * `failed` 仅在有块入组失败时返回，便于命令面板提示「部分卡未入组」而不是静默成功。
 */
export async function createFullSampleWorkspace(
    nbId: string,
    i18n: Record<string, any>,
    v2State?: FlashcardV2State | null,
): Promise<SampleDocResult> {
    const resolvedV2State = resolveSampleV2State(v2State);
    const deck = await findOrCreateRiffDeck("示例卡组", resolvedV2State);

    const docID = await createDocWithMd(nbId, "小驴闪卡/示例卡片", "");
    if (!docID) {
        throw new Error(i18n.quickCardFail ?? "创建示例卡片文档失败");
    }

    const escapedDoc = docID.replace(/'/g, "''");
    const existing = await sqlQuery(
        `SELECT id FROM blocks WHERE root_id='${escapedDoc}' AND (ial LIKE '%custom-lv-sample=%' OR content LIKE '示例 %') LIMIT 200`,
    );
    if (existing.length > 0) {
        // 幂等 + 断点恢复：已存在的示例文档补齐缺失卡型并入组
        const { created, blockIDs } = await createAllTypeSamples(docID);
        const rows = await sqlQuery(`SELECT id FROM blocks WHERE root_id='${escapedDoc}' AND ial LIKE '%custom-lv-sample=%' LIMIT 200`);
        const legacy = await sqlQuery(`SELECT id FROM blocks WHERE root_id='${escapedDoc}' AND content LIKE '示例 %' LIMIT 200`);
        const ids = [...new Set([...blockIDs, ...rows.map(r => String(r.id)), ...legacy.map(r => String(r.id))])];
        const membership = await ensureDeckMembership(deck.id, ids, resolvedV2State);
        return {
            docID,
            createdCount: created,
            alreadyExisted: created === 0,
            ...(membership.failed > 0 ? { failed: membership.failed } : {}),
        };
    }

    const { created, blockIDs } = await createAllTypeSamples(docID);

    const rows = await sqlQuery(`SELECT id FROM blocks WHERE root_id='${escapedDoc}' AND ial LIKE '%custom-lv-sample=%' LIMIT 200`);
    const ids = [...new Set([...blockIDs, ...rows.map(r => String(r.id))])];
    let failed = 0;
    if (ids.length > 0) {
        failed = (await ensureDeckMembership(deck.id, ids, resolvedV2State)).failed;
    }

    return {
        docID,
        createdCount: created,
        alreadyExisted: false,
        ...(failed > 0 ? { failed } : {}),
    };
}

/**
 * 旧版 5 张示例创建（保留：i18n onboardingSample1–5 驱动的演示路径仍被引用时不破坏）
 * @deprecated R59 起引导流程改用 createOnboardingSampleCards（全类型）
 */
export async function createLegacyFiveSamples(docID: string, i18n: Record<string, any>): Promise<string[]> {
    const samples = [
        i18n.onboardingSample1,
        i18n.onboardingSample2,
        i18n.onboardingSample3,
        i18n.onboardingSample4,
        i18n.onboardingSample5,
    ] as const;

    const escapedDoc = docID.replace(/'/g, "''");
    const existing = await sqlQuery(
        `SELECT id, markdown FROM blocks WHERE root_id='${escapedDoc}' AND markdown LIKE '%lv-cards-sample:%' LIMIT 200`,
    );

    const kinds = ["qa", "cloze", "cloze-2", "formula", "list"] as const;
    const ids: string[] = [];
    for (let i = 0; i < samples.length; i++) {
        const kind = kinds[i];
        const found = existing.find(row => String(row.markdown ?? "").includes(`lv-cards-sample:${kind} `));
        if (found?.id) {
            ids.push(String(found.id));
            continue;
        }
        const r = await appendBlock("markdown", appendIalLine(samples[i], { "custom-lv-sample": `legacy-${kind}` }), docID);
        if (r?.length) ids.push(r[0]);
    }
    return ids;
}

export interface SandboxWorkspaceResult {
    docID: string;
    deckID: string;
    createdCount: number;
    alreadyExisted: boolean;
    failed?: number;
}

export interface SandboxClearResult {
    cleared: boolean;
    deletedDocs: number;
    deletedBlocks: number;
    deletedDecks: number;
    residual: number;
}

/**
 * 进入 30 秒体验沙盒：独立文档 + 独立示例卡组，所有块带 custom-lv-sandbox 标记。
 * 幂等：已存在带标记的沙盒文档时只补齐缺失示例并复用卡组，不重复建文档/卡组。
 */
export async function createSandboxWorkspace(
    nbId: string,
    i18n: Record<string, any>,
    v2State?: FlashcardV2State | null,
): Promise<SandboxWorkspaceResult> {
    const resolvedV2State = resolveSampleV2State(v2State);
    const prevState = readSandboxState();
    let docID = "";
    let alreadyExisted = false;
    try {
        const docs = await sqlQuery(
            `SELECT id FROM blocks WHERE type='d' AND ial LIKE '%${SANDBOX_ATTR}=%' LIMIT 20`,
        );
        const found = (Array.isArray(docs) ? docs : []).map(row => String(row.id || "")).find(Boolean);
        if (found) {
            docID = found;
            alreadyExisted = true;
        }
    } catch {
        // SQL 索引不可用时回退到本地状态里的沙盒文档
    }
    if (!docID && prevState?.active && prevState.docID) {
        docID = prevState.docID;
        alreadyExisted = true;
    }
    if (!docID) {
        const created = await createDocWithMd(nbId, SANDBOX_DOC_PATH, "");
        if (!created) throw new Error(i18n.quickCardFail ?? "创建体验沙盒文档失败");
        docID = created;
    }
    try {
        await setBlockAttrs(docID, { [SANDBOX_ATTR]: "1" });
    } catch { // redline-ok: empty-catch-risky
        // 属性写入失败时仍以本地状态兜底，稍后重新进入会补写
    }
    const deck = await findOrCreateRiffDeck(SANDBOX_DECK_NAME, resolvedV2State);
    const escapedDoc = docID.replace(/'/g, "''");
    const existing = await sqlQuery(
        `SELECT id FROM blocks WHERE root_id='${escapedDoc}' AND ial LIKE '%custom-lv-sample=%' LIMIT 200`,
    );
    const { created, blockIDs } = await createAllTypeSamples(docID, { [SANDBOX_ATTR]: "1" });
    const rows = await sqlQuery(
        `SELECT id FROM blocks WHERE root_id='${escapedDoc}' AND ial LIKE '%custom-lv-sample=%' LIMIT 200`,
    );
    const ids = [...new Set([
        ...blockIDs,
        ...(Array.isArray(existing) ? existing.map(r => String(r.id || "")) : []),
        ...(Array.isArray(rows) ? rows.map(r => String(r.id || "")) : []),
    ].filter(Boolean))];
    const membership = await ensureDeckMembership(deck.id, ids, resolvedV2State);
    writeSandboxState({
        docID,
        deckID: deck.id,
        notebookId: nbId,
        startedAt: alreadyExisted && prevState?.startedAt ? prevState.startedAt : Date.now(),
    });
    return {
        docID,
        deckID: deck.id,
        createdCount: created,
        alreadyExisted: alreadyExisted && created === 0,
        ...(membership.failed > 0 ? { failed: membership.failed } : {}),
    };
}

/**
 * 一键彻底清空体验沙盒：只按块属性标记、固定沙盒卡组名与本地状态反查；
 * 先删 V2 卡片/卡源与卡组，再删文档与残留块，绝不触碰未标记的真实数据。
 */
export async function clearSandboxWorkspace(
    v2State?: FlashcardV2State | null,
): Promise<SandboxClearResult> {
    const resolvedV2State = resolveSampleV2State(v2State);
    const state = readSandboxState();
    const rowByID = new Map<string, Record<string, unknown>>();
    const docIDs = new Set<string>();
    try {
        const rows = await sqlQuery(`SELECT id, root_id, type FROM blocks WHERE ial LIKE '%${SANDBOX_ATTR}=%' LIMIT 500`);
        for (const row of Array.isArray(rows) ? rows : []) {
            const id = String(row.id || "");
            if (!id) continue;
            rowByID.set(id, row);
            const rootID = String(row.root_id || "");
            if (String(row.type || "") === "d" || (!rootID && id)) docIDs.add(id);
            if (rootID) docIDs.add(rootID);
        }
    } catch {
        // SQL 不可用时至少清理本地状态记录的沙盒文档与卡组
    }
    if (state?.docID) {
        docIDs.add(state.docID);
        rowByID.set(state.docID, { id: state.docID, type: "d" });
    }
    const deckIDs = new Set<string>();
    if (state?.deckID) deckIDs.add(state.deckID);
    const hasSandboxEvidence = docIDs.size > 0 || Boolean(state?.active);
    if (hasSandboxEvidence) {
        try {
            const listed = await listDecksDualTrack(resolvedV2State);
            for (const deck of Array.isArray(listed) ? listed : []) {
                if (String(deck?.name ?? "") === SANDBOX_DECK_NAME && deck?.id) deckIDs.add(String(deck.id));
            }
        } catch {
            // 卡组列表读取失败时仍按本地状态 deckID 清理
        }
        if (deckIDs.size === 0) {
            try {
                for (const deck of await getRiffDecks()) {
                    if (String(deck?.name ?? "") === SANDBOX_DECK_NAME && deck?.id) deckIDs.add(String(deck.id));
                }
            } catch {
                // ignore
            }
        }
    }
    const allBlockIDs = [...new Set([...rowByID.keys(), ...(state?.docID ? [state.docID] : [])])];
    if (allBlockIDs.length > 0) {
        try {
            await removeV2CardsByBlockIDs({ blockIDs: allBlockIDs });
        } catch {
            // V2 不可用时继续走 legacy 清理
        }
    }
    let deletedDecks = 0;
    for (const deckID of deckIDs) {
        try {
            await removeReviewSetOrRiffDeck(resolvedV2State, deckID);
            deletedDecks += 1;
        } catch {
            // 继续清理下一个沙盒卡组；残留由下方回读统计
        }
    }
    let deletedDocs = 0;
    let deletedBlocks = 0;
    for (const docID of docIDs) {
        try {
            const ok = await deleteBlock(docID);
            if (ok !== false) deletedDocs += 1;
        } catch { // redline-ok: empty-catch-risky
            // 继续尝试逐块清理
        }
    }
    for (const blockID of allBlockIDs) {
        if (docIDs.has(blockID)) continue;
        try {
            const ok = await deleteBlock(blockID);
            if (ok !== false) deletedBlocks += 1;
        } catch { // redline-ok: empty-catch-risky
            // 忽略单块失败，residual 回读会如实报告
        }
    }
    let residual = 0;
    try {
        const left = await sqlQuery(`SELECT id FROM blocks WHERE ial LIKE '%${SANDBOX_ATTR}=%' LIMIT 500`);
        residual = Array.isArray(left) ? left.length : 0;
    } catch {
        residual = 0;
    }
    if (residual === 0) clearSandboxState();
    return {
        cleared: residual === 0,
        deletedDocs,
        deletedBlocks,
        deletedDecks,
        residual,
    };
}

// ---------------------------------------------------------------------------
// WO-07 P1：示例卡按卡型路由入组（0 张/1 张 → 按卡型实际可建数）
//
// 背景（6807 真机）：24 个 `custom-lv-sample` 块整组走 createQuickSources，只有 1 个
// 形成了 V2 卡——因为「同族卡型」并不同一个创建入口：
//   · 分组挖空/挖空 → createAdvancedSource(cloze)
//   · 超级块问答 → createBasicSource(子块)
//   · 小组件/阶梯/属性问答/真题 → plugin:* 插件卡型（单块零拷贝）
//   · 图片遮挡 → createAdvancedSource(imageOcclusion)，内联 SVG 没有 assetID，必须如实报不可建
// 这里把「kind → 创建通道」抽成纯函数（可单测），再逐个通道落库并如实统计。
// ---------------------------------------------------------------------------

export type SampleEnrollRoute =
    | { channel: "quick" }
    | { channel: "basic"; direction: "forward" | "bidirectional" }
    | { channel: "advanced"; mode: "cloze" }
    | { channel: "occlusion" }
    | { channel: "plugin"; typeName: "attr-qa" | "exam-quiz" | "sequence"; dual?: boolean }
    | { channel: "unsupported"; reason: string };

export interface SampleBlockSnapshot {
    id: string;
    /** custom-lv-sample 的 kind（老示例/link5 可能为空） */
    kind: string;
    markdown: string;
    type: string;
    attrs: Record<string, string>;
    childIDs: string[];
}

/** kind → 创建通道。纯函数：attrs/type 参与「存量块无 kind」的兜底判定。 */
export function resolveSampleEnrollRoute(
    kind: string,
    attrs: Record<string, string> | null | undefined = {},
    blockType = "",
): SampleEnrollRoute {
    const k = String(kind ?? "").trim().toLowerCase();
    const a = attrs ?? {};
    const cardType = String(a["custom-lv-card-type"] ?? "").toLowerCase();
    const examType = String(a["custom-exam-type"] ?? "").toLowerCase();

    if (k.startsWith("occlusion")) return { channel: "occlusion" };
    if (k === "choice-single") return { channel: "plugin", typeName: "exam-quiz" };
    if (k === "choice-multi") return { channel: "plugin", typeName: "exam-quiz" };
    if (k === "judge") return { channel: "plugin", typeName: "exam-quiz" };
    if (k === "sequence" || cardType === "sequence" || blockType === "l") {
        if (k === "sequence" || cardType === "sequence") return { channel: "plugin", typeName: "sequence" };
    }
    if (k.startsWith("attr-") || a["custom-lv-attr-subtype"]) {
        return { channel: "plugin", typeName: "attr-qa", dual: String(a["custom-lv-bidi"] ?? "") === "true" };
    }
    if (k === "superblock" || k === "superblock-row") return { channel: "basic", direction: "forward" };
    if (k === "cloze" || k === "cloze-single" || k === "cloze-group" || k === "superblock-cloze" || k === "fill") {
        return { channel: "advanced", mode: "cloze" };
    }
    if (examType === "single" || examType === "multiple" || examType === "judge") {
        return { channel: "plugin", typeName: "exam-quiz" };
    }
    if (cardType === "cloze") return { channel: "advanced", mode: "cloze" };
    return { channel: "quick" };
}

/** 去掉示例正文的「示例 · xxx：」前缀，用作题干 */
function stripSamplePrefix(text: string): string {
    return String(text ?? "").replace(/^\s*示例\s*·[^：:]*[：:]\s*/, "").trim();
}

/** 属性问答 pluginData：题干/答案全部来自块属性与正文，零涂黄 */
export function buildAttrQaSamplePayload(block: SampleBlockSnapshot): Record<string, unknown> {
    const a = block.attrs ?? {};
    const subtype = String(a["custom-lv-attr-subtype"] ?? "").trim();
    const body = stripSamplePrefix(block.markdown);
    const question = String(a["custom-riff-title"] ?? a["custom-lv-question"] ?? "").trim() || body;
    const answer = String(a["custom-lv-answer"] ?? a["custom-memo"] ?? "").trim()
        || (subtype === "recite" ? String(block.markdown ?? "").trim() : body);
    return {
        question,
        answer,
        hint: String(a["custom-lv-hint"] ?? "").trim() || undefined,
        subtype: subtype || undefined,
        bidi: String(a["custom-lv-bidi"] ?? "") === "true",
        textFallback: `Q：${question}\nA：${answer}`,
    };
}

/** 考试真题 pluginData：选项/答案/解析来自 custom-exam-* 与正文，单块零拷贝 */
export function buildExamQuizSamplePayload(block: SampleBlockSnapshot): Record<string, unknown> {
    const quiz = parseInteractiveQuiz({ markdown: block.markdown, attrs: block.attrs ?? {} });
    if (quiz.kind === "choice" && quiz.options.length >= 2) {
        return normalizeExamQuizData({
            kind: quiz.isMultiple ? "multiple" : "single",
            stem: stripSamplePrefix(quiz.stem) || stripSamplePrefix(block.markdown).split("\n")[0],
            options: quiz.options.map(option => ({ key: option.key, text: option.text, correct: option.isAnswer })),
            analysis: quiz.analysis || undefined,
            examRef: { blockID: block.id },
            textFallback: "",
        }) as unknown as Record<string, unknown>;
    }
    if (quiz.kind === "judge" && quiz.judgeAnswer !== null) {
        return normalizeExamQuizData({
            kind: "judge",
            stem: stripSamplePrefix(quiz.stem) || stripSamplePrefix(block.markdown).split("\n")[0],
            judgeAnswer: quiz.judgeAnswer,
            analysis: quiz.analysis || undefined,
            examRef: { blockID: block.id },
            textFallback: "",
        }) as unknown as Record<string, unknown>;
    }
    throw new Error("示例块无法解析出选择题选项或判断题答案");
}

/** 阶梯列表 pluginData：要点来自列表块自身（题干在 custom-riff-title） */
/**
 * 从 SQL 取出的是 **Markdown**（`* 要点` / `1. 要点`），不是 HTML；
 * parseSequenceCard 走 DOM 解析只吃 HTML，所以这里先按 Markdown 列表行兜底。
 */
function parseMarkdownListItems(markdown: string): string[] {
    return String(markdown ?? "")
        .split(/\r?\n/)
        .map(line => line.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "").replace(/<[^>]+>/g, "").trim())
        .filter(Boolean);
}

export function buildSequenceSamplePayload(block: SampleBlockSnapshot): Record<string, unknown> {
    const parsed = parseSequenceCard(block.markdown ?? "", String(block.attrs?.["custom-riff-title"] ?? ""), block.id);
    let texts = parsed.items
        .map(item => item.cleanText || String(item.rawHtml ?? "").replace(/<[^>]+>/g, "").trim())
        .filter(Boolean);
    if (texts.length < 2) texts = parseMarkdownListItems(block.markdown ?? "");
    if (texts.length < 2) throw new Error("示例列表块不足 2 个要点");
    return normalizeSequenceData({
        title: parsed.questionTitle || undefined,
        items: texts.map((text, index) => ({ id: `item-${index}`, text, blockID: block.id })),
        textFallback: "",
    }) as unknown as Record<string, unknown>;
}

export interface SampleEnrollChannelCounts {
    /** 已有 V2 卡、只补成员关系的块数（重跑幂等） */
    existing: number;
    quick: number;
    basic: number;
    advanced: number;
    plugin: number;
    occlusion: number;
    unsupported: number;
}

export interface SampleEnrollResult {
    /** 成功建出卡源的示例块数 */
    joined: number;
    failed: number;
    /** 实际生成的 V2 卡片数（dual 双模板会多于块数） */
    cards: number;
    byChannel: SampleEnrollChannelCounts;
    skipped: Array<{ blockID: string; kind: string; reason: string }>;
}

export interface SampleEnrollDeps {
    readBlocks(ids: string[]): Promise<SampleBlockSnapshot[]>;
    /** 已有 V2 卡的块（幂等：重跑只补成员关系，不重复建源） */
    existingBlocks(ids: string[]): Promise<Set<string>>;
    ensureMembership(deckID: string, blockIDs: string[]): Promise<void>;
    quickEnroll(deckID: string, ids: string[]): Promise<void>;
    occlusionEnroll(blockID: string, deckID: string): Promise<unknown>;
    createBasic(input: { sourceID: string; blockIDs: string[]; direction: "forward" | "bidirectional"; reviewSetIDs: string[] }): Promise<{ cardIDs: string[] }>;
    createAdvanced(input: { sourceID: string; blockIDs: string[]; mode: "cloze"; reviewSetIDs: string[] }): Promise<{ cardIDs: string[] }>;
    createPlugin(input: {
        typeName: "attr-qa" | "exam-quiz" | "sequence";
        blockIDs: string[];
        reviewSetIDs: string[];
        pluginData: Record<string, unknown>;
        templates?: Array<{ variantKey: string; name: string }>;
    }): Promise<{ cardIDs: string[] }>;
    newID(): string;
}

/**
 * 按卡型逐块入组。任何单块失败只记 skipped 并继续，最后如实返回计数，
 * 绝不把失败静默算成成功（旧实现整组 quick 失败只回 joined:0）。
 */
export async function enrollSampleBlocksByKind(
    deckID: string,
    blockIDs: string[],
    deps: SampleEnrollDeps,
): Promise<SampleEnrollResult> {
    const ids = [...new Set((blockIDs ?? []).map(id => String(id ?? "").trim()).filter(Boolean))];
    const result: SampleEnrollResult = {
        joined: 0,
        failed: 0,
        cards: 0,
        byChannel: { existing: 0, quick: 0, basic: 0, advanced: 0, plugin: 0, occlusion: 0, unsupported: 0 },
        skipped: [],
    };
    if (ids.length === 0 || !deckID) return result;

    // 新建块后 SQLite 索引可能还没落地：V2 卡源校验会报 entity was not found /
    // membership reference is invalid。先 flush 一次事务，再对这类错误做一次延迟重试。
    try {
        await flushTransaction();
    } catch {
        // flush 失败不影响后续（重试逻辑仍在）
    }

    const snapshots = await deps.readBlocks(ids);
    const byID = new Map(snapshots.map(snapshot => [snapshot.id, snapshot]));
    // 幂等：已有 V2 卡的块只补「加入本卡组」，绝不重复建源（重跑生成示例不会翻倍）
    let alreadyHasCard = new Set<string>();
    try {
        alreadyHasCard = await deps.existingBlocks(ids);
    } catch {
        alreadyHasCard = new Set<string>();
    }

    // quick 通道合并成一次提交（同一卡组批量建块卡）
    const quickIDs: string[] = [];

    for (const id of ids) {
        const block = byID.get(id);
        if (!block) {
            result.failed += 1;
            result.skipped.push({ blockID: id, kind: "", reason: "块不存在或不可读" });
            continue;
        }
        // 超级块的卡绑在子块上：只查父块会误判「还没有卡」，重跑就重复建源
        const hasCardOnChildren = block?.childIDs?.some(childID => alreadyHasCard.has(childID)) ?? false;
        if (alreadyHasCard.has(id) || hasCardOnChildren) {
            try {
                await deps.ensureMembership(deckID, [id]);
                result.byChannel.existing += 1;
                result.joined += 1;
            } catch (err) {
                const message = sanitizeLvUserError(err);
                result.failed += 1;
                result.skipped.push({ blockID: id, kind: block.kind, reason: message });
            }
            continue;
        }
        const route = resolveSampleEnrollRoute(block.kind, block.attrs, block.type);
        try {
            if (route.channel === "quick") {
                quickIDs.push(id);
                result.byChannel.quick += 1;
                result.joined += 1;
                continue;
            }
            if (route.channel === "unsupported") {
                result.byChannel.unsupported += 1;
                result.failed += 1;
                result.skipped.push({ blockID: id, kind: block.kind, reason: route.reason });
                continue;
            }
            if (route.channel === "occlusion") {
                try {
                    await deps.occlusionEnroll(id, deckID);
                    result.byChannel.occlusion += 1;
                    result.joined += 1;
                } catch (err) {
                    // 内联 SVG / Canvas 没有 assetID：原生遮挡卡只能绑图片资源，如实报不可建
                    const message = sanitizeLvUserError(err);
                    result.byChannel.unsupported += 1;
                    result.failed += 1;
                    result.skipped.push({ blockID: id, kind: block.kind, reason: message });
                }
                continue;
            }
            if (route.channel === "basic") {
                const targetIDs = block.childIDs.length > 0 ? block.childIDs : [id];
                const created = await attemptWithIndexRetry(() => deps.createBasic({
                    sourceID: deps.newID(),
                    blockIDs: targetIDs,
                    direction: route.direction,
                    reviewSetIDs: [deckID],
                }));
                result.byChannel.basic += 1;
                result.joined += 1;
                result.cards += created.cardIDs.length;
                continue;
            }
            if (route.channel === "advanced") {
                const created = await attemptWithIndexRetry(() => deps.createAdvanced({
                    sourceID: deps.newID(),
                    blockIDs: [id],
                    mode: route.mode,
                    reviewSetIDs: [deckID],
                }));
                result.byChannel.advanced += 1;
                result.joined += 1;
                result.cards += created.cardIDs.length;
                continue;
            }
            // plugin 通道
            const payload = route.typeName === "attr-qa"
                ? buildAttrQaSamplePayload(block)
                : route.typeName === "exam-quiz"
                    ? buildExamQuizSamplePayload(block)
                    : buildSequenceSamplePayload(block);
            const created = await attemptWithIndexRetry(() => deps.createPlugin({
                typeName: route.typeName,
                blockIDs: [id],
                pluginData: payload,
                reviewSetIDs: [deckID],
                ...(route.typeName === "attr-qa" && route.dual
                    ? { templates: [
                        { variantKey: "attr-qa:forward", name: "属性问答 · 正向" },
                        { variantKey: "attr-qa:reverse", name: "属性问答 · 反向" },
                    ] }
                    : {}),
            }));
            result.byChannel.plugin += 1;
            result.joined += 1;
            result.cards += created.cardIDs.length;
        } catch (err) {
            const message = sanitizeLvUserError(err);
            result.failed += 1;
            result.skipped.push({ blockID: id, kind: block.kind, reason: message });
        }
    }

    if (quickIDs.length > 0) {
        try {
            await attemptWithIndexRetry(() => deps.quickEnroll(deckID, quickIDs));
            result.cards += quickIDs.length;
        } catch (err) {
            const message = sanitizeLvUserError(err);
            result.joined -= quickIDs.length;
            result.byChannel.quick = 0;
            result.failed += quickIDs.length;
            for (const id of quickIDs) {
                result.skipped.push({ blockID: id, kind: byID.get(id)?.kind ?? "", reason: message });
            }
        }
    }
    return result;
}

function makeSampleOpID(): string {
    try {
        if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
    } catch {
        // 受限环境兜底
    }
    return `lv-sample-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/** 新建块后索引延迟导致的一次性失败（V2 卡源引用/成员关系校验先于 SQLite 索引落地） */
function isIndexLagError(err: unknown): boolean {
    const message = err instanceof Error ? err.message : String(err ?? "");
    // 索引延迟 + 批量建源时的内核 3s 超时都属于「重试一次就好」的瞬时失败
    return /entity was not found|reference is invalid|not found|timeout|504/i.test(message);
}

/** 对索引延迟类错误做一次延迟重试（先 flush 再重试，其他错误原样抛出） */
async function attemptWithIndexRetry<T>(run: () => Promise<T>): Promise<T> {
    try {
        return await run();
    } catch (err) {
        if (!isIndexLagError(err)) throw err;
        await new Promise(resolve => setTimeout(resolve, 400));
        try {
            await flushTransaction();
        } catch {
            // 重试前 flush 失败不阻断
        }
        return await run();
    }
}

/** V2 传输层：交给 v2-plugin-types 建 plugin:* 卡源（与 bootstrap 同一套接口） */
const lvPluginTransport: FlashcardPluginTransport = {
    mutateEntities: payload => mutateFlashcardEntities(payload as any) as any,
    reconcileSource: payload => reconcileFlashcardSource(payload as any) as any,
    setReviewSetMemberships: payload => setFlashcardReviewSetMemberships(payload as any) as any,
};

/** 生产默认依赖：读块 → 分通道落库。测试注入假实现即可覆盖全部分支。 */
export function makeDefaultSampleEnrollDeps(): SampleEnrollDeps {
    return {
        async readBlocks(ids) {
            const escaped = ids.map(id => `'${id.replace(/'/g, "''")}'`).join(",");
            const rows = await sqlQuery(
                `SELECT id, markdown, type, ial FROM blocks WHERE id IN (${escaped}) LIMIT ${Math.max(ids.length, 1)}`,
            );
            const out: SampleBlockSnapshot[] = [];
            for (const row of rows) {
                const id = String(row.id ?? "");
                const ial = String(row.ial ?? "");
                const attrs = parseIalAttrs(ial) as Record<string, string>;
                const type = String(row.type ?? "");
                const kind = String((attrs as Record<string, unknown>)["custom-lv-sample"] ?? "").trim();
                let childIDs: string[] = [];
                // 超级块（s）= 子块组成的卡面；native 基础卡要绑子块，不能绑超级块本身
                if (type === "s" || kind.startsWith("superblock")) {
                    try {
                        childIDs = (await getChildBlocks(id)).map(child => String(child.id)).filter(Boolean);
                    } catch {
                        childIDs = [];
                    }
                }
                out.push({ id, kind, markdown: String(row.markdown ?? ""), type, attrs, childIDs });
            }
            return out;
        },
        async existingBlocks(ids) {
            const { fetchV2CardBlockIDs } = await import("../api/v2-adapter");
            return await fetchV2CardBlockIDs(ids);
        },
        async ensureMembership(deckID, ids) {
            if (ids.length === 0) return;
            // 成员关系只认 cardID：先按块反查已有 V2 卡
            const res = await queryFlashcards({
                query: { version: 1, root: { operator: "predicate", field: "blockID", comparator: "in", value: ids } },
                options: { now: Date.now(), includeInactive: false, includeSuspended: true, includeBuried: true, includePaused: true, limit: 500 },
            });
            const cardIDs = ((res as any)?.cards ?? [])
                .map((item: any) => String(item?.card?.id ?? item?.id ?? ""))
                .filter(Boolean);
            if (cardIDs.length === 0) return;
            await setFlashcardReviewSetMemberships({
                operationID: makeSampleOpID(),
                reviewSetID: deckID,
                cardIDs,
                mode: "include",
                changedAt: Date.now(),
            } as any);
        },
        async quickEnroll(deckID, ids) {
            await (dueSharedApi as any).enrollCardsDualTrack({
                v2State: "Active",
                deckID,
                blockIDs: ids,
                mode: "quick",
                legacyAddFn: addRiffCards,
            });
        },
        async occlusionEnroll(blockID, deckID) {
            return await (dueSharedApi as any).enrollCardsDualTrack({
                v2State: "Active",
                deckID,
                blockIDs: [blockID],
                mode: "occlusion",
                legacyAddFn: addRiffCards,
            });
        },
        async createBasic(input) {
            const created = await createNativeBasicSource({
                sourceID: input.sourceID,
                blockIDs: input.blockIDs,
                direction: input.direction,
                reviewSetIDs: input.reviewSetIDs,
            });
            return { cardIDs: created.cardIDs };
        },
        async createAdvanced(input) {
            const created = await createNativeAdvancedSource({
                sourceID: input.sourceID,
                blockIDs: input.blockIDs,
                mode: input.mode,
                reviewSetIDs: input.reviewSetIDs,
            });
            return { cardIDs: created.cardIDs };
        },
        async createPlugin(input) {
            const created = await createPluginCardSource(lvPluginTransport, {
                typeName: input.typeName,
                blockIDs: input.blockIDs,
                reviewSetIDs: input.reviewSetIDs,
                pluginData: input.pluginData,
                templates: input.templates,
            });
            return { cardIDs: created.cardIDs };
        },
        newID: () => makeSampleOpID(),
    };
}
