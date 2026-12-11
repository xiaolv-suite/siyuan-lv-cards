/**
 * AI 外发前置门禁（3.9）：加密笔记本准入 + 来源禁止外发（ai-source-deny）统一收口。
 *
 * 背景：AI 有 6 个入口（读文档/读本/选本/落盘本/水蛭重写/属性拟题），过去每个入口各自判
 * `aiMode`、各自猜「能不能发」，加密本与禁止外发名单只要有一个入口漏判就会把内容送出去。
 * 本模块把「目标块/文档/笔记本 → 是否允许外发」收敛成一个纯编排函数：
 *
 *   1) 加密本：3.9 加密本跨接口读写语义不稳定，一律不外发（未解锁/已解锁同样拒绝）；
 *   2) 禁止外发名单：按 文档 / 笔记本 两级匹配（isDenied 语义）；
 *   3) 解析失败：放行（与 encrypted-notebook gate 的失败策略一致，最终仍由内核与名单兜底），
 *      但把失败原因带回，调用方可选择提示。
 *
 * 依赖全部可注入（gate / isDenied / blockDocMap），默认从宿主插件单例读取，
 * 因此本模块可 node 单测，也能在未接线的旧宿主上安全降级（拿不到门禁=放行）。
 */

import { getBlockDocMap } from "@/api/siyuan";
import {
    encryptedNotebookBlockedMessage,
    type EncryptedCheckResult,
    type EncryptedNotebookGate,
} from "../../encrypted-notebook";
import { isDenied, type DenyListData } from "./source-deny";

/** 只用到 gate 的两个异步准入方法（便于测试替身） */
export type AiEncryptedGateLike = Pick<EncryptedNotebookGate, "checkNotebook" | "checkBlocks"> & {
    invalidate?: EncryptedNotebookGate["invalidate"];
    prime?: EncryptedNotebookGate["prime"];
    encryptedNotebookIDs?: EncryptedNotebookGate["encryptedNotebookIDs"];
    isEncryptedNotebookID?: EncryptedNotebookGate["isEncryptedNotebookID"];
    encryptedNotebookName?: EncryptedNotebookGate["encryptedNotebookName"];
};

export interface AiEgressRequest {
    /** 目标块（属性拟题、水蛭重写、入组等） */
    blockIDs?: readonly string[];
    /** 来源文档（读文档入口；路由段可自行给 docId） */
    docIDs?: readonly string[];
    /** 来源/落点笔记本（读本、选本、落盘本） */
    notebookIDs?: readonly string[];
    /** 展示用标签（提示文案里指代本次目标，如「当前块」「来源文档」） */
    label?: string;
}

export interface AiEgressDeps {
    gate?: AiEncryptedGateLike | null;
    denyList?: DenyListData | null;
    blockDocMap?: (blockIDs: string[]) => Promise<Map<string, { rootID?: string; notebookID?: string }>>;
    i18n?: Record<string, any> | null;
}

export interface AiEgressResult {
    ok: boolean;
    /** encrypted=命中加密本；denied=来源在禁止外发名单；check-failed=解析失败（放行） */
    reason?: "encrypted" | "denied" | "check-failed";
    /** 用户可读的阻断原因（ok 时为空串） */
    message: string;
    /** 本次涉及的文档/笔记本（解析后） */
    docIDs: string[];
    notebookIDs: string[];
}

interface HostLike {
    encryptedNotebooks?: AiEncryptedGateLike;
    aiDenyList?: DenyListData;
    aiCardService?: { isSourceDenied?: (kind: "doc" | "notebook", id: string) => boolean };
}

/** 宿主插件单例（index.ts onload 时挂到 window.__lvCardsPlugin；未挂载时降级为无门禁） */
export function resolveAiEgressHost(): HostLike | null {
    try {
        const host = (globalThis as any)?.__lvCardsPlugin as HostLike | undefined;
        return host ?? null;
    } catch {
        return null;
    }
}

/** 合并注入依赖与宿主单例：显式注入优先，缺省回落宿主；都没有则返回空依赖（放行） */
export function resolveAiEgressDeps(overrides: AiEgressDeps = {}): AiEgressDeps {
    const host = resolveAiEgressHost();
    return {
        gate: overrides.gate !== undefined ? overrides.gate : (host?.encryptedNotebooks ?? null),
        denyList: overrides.denyList !== undefined ? overrides.denyList : (host?.aiDenyList ?? null),
        blockDocMap: overrides.blockDocMap ?? ((ids: string[]) => getBlockDocMap([...ids]) as Promise<Map<string, { rootID?: string; notebookID?: string }>>),
        i18n: overrides.i18n ?? null,
    };
}

function uniqueIDs(ids: readonly string[] | undefined): string[] {
    return [...new Set((ids ?? []).map(id => String(id ?? "").trim()).filter(Boolean))];
}

function dedupe(values: string[]): string[] {
    return [...new Set(values.filter(Boolean))];
}

/**
 * 判定一次外发是否允许。纯编排（IO 只在 blockDocMap / gate 内），无缓存、无副作用。
 * 顺序：先加密本（更严格），再禁止外发名单。
 */
export async function checkAiEgressAllowed(
    request: AiEgressRequest,
    deps: AiEgressDeps = {},
): Promise<AiEgressResult> {
    // 与宿主单例合并（显式注入优先；未注入的项回落宿主，避免调用方漏传导致静默放行）
    deps = resolveAiEgressDeps(deps);
    const blockIDs = uniqueIDs(request.blockIDs);
    const docIDs = uniqueIDs(request.docIDs);
    const notebookIDs = uniqueIDs(request.notebookIDs);

    // 块 → 文档/笔记本（仅在要判禁止外发名单且确实给了块时才解析；解析失败只降级不阻断）
    const hasJudge = Boolean(deps.gate || deps.denyList);
    let resolved = blockIDs.length === 0;
    if (hasJudge && deps.denyList && blockIDs.length > 0) {
        try {
            const map = await deps.blockDocMap?.(blockIDs);
            if (map) {
                resolved = true;
                for (const info of map.values()) {
                    const doc = String(info?.rootID ?? "").trim();
                    const nb = String(info?.notebookID ?? "").trim();
                    if (doc) docIDs.push(doc);
                    if (nb) notebookIDs.push(nb);
                }
            }
        } catch {
            // 解析失败：继续用显式传入的 doc/notebook 判定
        }
    }
    const uniqDocs = dedupe(docIDs);
    const uniqNotebooks = dedupe(notebookIDs);

    // 1) 加密本：已确认属于加密本的一律不外发
    if (deps.gate) {
        if (uniqNotebooks.length > 0) {
            const results: EncryptedCheckResult[] = [];
            for (const nb of uniqNotebooks) {
                try {
                    results.push(await deps.gate.checkNotebook(nb));
                } catch {
                    // 单个笔记本读取失败不阻断其余判定
                }
            }
            const hit = results.find(r => r && r.ok === false);
            if (hit) {
                return {
                    ok: false,
                    reason: "encrypted",
                    message: encryptedNotebookBlockedMessage(deps.i18n, hit),
                    docIDs: uniqDocs,
                    notebookIDs: uniqNotebooks,
                };
            }
        }
        // 块级判定同时覆盖「来源文档根块」：读文档入口只拿得到 docId，文档根块本身也是块
        const scopeBlocks = dedupe([...blockIDs, ...uniqDocs]);
        if (scopeBlocks.length > 0) {
            try {
                const hit = await deps.gate.checkBlocks(scopeBlocks);
                if (hit && hit.ok === false) {
                    return {
                        ok: false,
                        reason: "encrypted",
                        message: encryptedNotebookBlockedMessage(deps.i18n, hit),
                        docIDs: uniqDocs,
                        notebookIDs: dedupe([...uniqNotebooks, ...hit.notebookIDs]),
                    };
                }
            } catch {
                // 块归属读取失败：放行（与 gate 失败策略一致）
            }
        }
    }

    // 2) 禁止外发名单（文档 + 笔记本两级）
    const denyList = deps.denyList;
    if (denyList) {
        for (const docID of uniqDocs) {
            if (isDenied(denyList, { docId: docID }).denied) {
                return {
                    ok: false,
                    reason: "denied",
                    message: (deps.i18n as any)?.aiWizard?.srcDenied ?? "该来源已登记为禁止外发，已阻断本次 AI 请求",
                    docIDs: uniqDocs,
                    notebookIDs: uniqNotebooks,
                };
            }
        }
        for (const notebookID of uniqNotebooks) {
            if (isDenied(denyList, { notebookId: notebookID }).denied) {
                return {
                    ok: false,
                    reason: "denied",
                    message: (deps.i18n as any)?.aiWizard?.srcDeniedNb ?? "该来源笔记本已登记为禁止外发，已阻断本次 AI 请求",
                    docIDs: uniqDocs,
                    notebookIDs: uniqNotebooks,
                };
            }
        }
    }

    return {
        ok: true,
        message: "",
        docIDs: uniqDocs,
        notebookIDs: uniqNotebooks,
        ...(hasJudge && blockIDs.length > 0 && !resolved ? { reason: "check-failed" as const } : {}),
    };
}

/** 账本/用量登记入口：从宿主插件取 AI 服务（未就绪返回 null，调用方静默跳过） */
export function resolveCardsAiCardService(): {
    recordExternalUsage?: (input: { task: string; mode: string; modelId?: string | null; tokensIn: number; tokensOut: number }) => Promise<void>;
} | null {
    const host = resolveAiEgressHost() as (HostLike & { aiCardService?: any }) | null;
    const service = host?.aiCardService;
    return service && typeof service.recordExternalUsage === "function" ? service : null;
}
