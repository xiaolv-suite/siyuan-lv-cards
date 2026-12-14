/**
 * 加密笔记本准入（3.9 适配）· 薄适配器
 *
 * doc#139 v2 契约 A：唯一事实源收敛到 `src/libs/lv-encrypted-notebook.ts`
 * （由 lv-kit 同步，零内核依赖、纯 DI）。本文件只保留闪卡侧兼容导出与 i18n 提示文案：
 *
 * 1) 归一化 Notebook 访问标记（encrypted / unlocked / state）——委托共享实现；
 * 2) 一个可缓存的 gate：块 → 笔记本 → 是否加密（IO 由调用方注入，便于单测）——委托共享实现；
 * 3) 统一提示文案，避免每个入口各写一套（闪卡 i18n 键与旧模板保持 100% 兼容）。
 *
 * 兼容说明：
 * - 闪卡旧语义是「缓存只在手动 invalidate 前有效」，因此适配器固定传 `ttlMs: 0`；
 * - 共享实现补齐了旧 `:56` 漏判的 `unlocked === true`（已解锁的加密本仍不纳入闪卡写入）；
 * - 失败策略不变：取不到笔记本列表或块归属时放行（保持旧行为），只拦“已确认属于加密本”的目标。
 */

import {
    createEncryptedNotebookGate as createSharedEncryptedNotebookGate,
    getWorkspaceWriteBanner,
    type EncryptedCheckResult,
    type EncryptedNotebookGate,
    type EncryptedNotebookGateDeps,
    type WorkspaceWriteBanner,
    type WorkspaceWriteBannerInput,
} from "@/libs/lv-encrypted-notebook";

export type {
    NotebookAccessLike,
    EncryptedCheckResult,
    EncryptedNotebookGateDeps,
    EncryptedNotebookGate,
} from "@/libs/lv-encrypted-notebook";

export {
    isEncryptedNotebook,
    isEncryptedNotebookBlocked,
} from "@/libs/lv-encrypted-notebook";

/**
 * 闪卡 gate：共享实现 + 闪卡旧缓存语义（`ttlMs: 0`，仅手动 invalidate）。
 * 显式覆盖 ttl 而不是让调用方传：`index.ts` 与旧单测都不感知 TTL。
 */
export function createEncryptedNotebookGate(deps: EncryptedNotebookGateDeps): EncryptedNotebookGate {
    return createSharedEncryptedNotebookGate({ ...deps, ttlMs: 0 });
}

function pickTemplate(i18n: Record<string, any> | null | undefined, keys: string[], fallback: string): string {
    for (const key of keys) {
        const value = i18n?.[key];
        if (typeof value === "string" && value.trim()) return value;
    }
    return fallback;
}

/** 单个/少量笔记本被拒时的用户提示（含名称，便于用户定位）。 */
export function encryptedNotebookBlockedMessage(
    i18n: Record<string, any> | null | undefined,
    result: EncryptedCheckResult,
): string {
    if (result.ok) return "";
    const name = String(result.names[0] ?? "").trim();
    if (!name) {
        return pickTemplate(i18n, ["encryptedNotebookBlockedUnknown"], "内容位于加密笔记本，暂不支持闪卡制卡、入组、文档温故与复习。请改用普通笔记本。");
    }
    const template = pickTemplate(i18n, ["encryptedNotebookBlocked"], "「${name}」是加密笔记本，暂不支持闪卡制卡、入组、文档温故与复习。请改用普通笔记本。");
    return template.replace("${name}", name);
}

/** 批量操作部分被跳过时的提示（不抛出，尽量完成其余块）。 */
export function encryptedNotebookSkippedMessage(
    i18n: Record<string, any> | null | undefined,
    skipped: number,
): string {
    const template = pickTemplate(i18n, ["encryptedNotebookSkipped"], "已跳过 ${n} 个加密笔记本中的块：加密笔记本暂不支持闪卡制卡、入组、文档温故与复习。");
    return template.replace("${n}", String(Math.max(0, skipped)));
}

/* ---------- GH6：3.8 宿主能力受限提示 ---------- */

/**
 * GH6：3.8 内核的 `lsNotebooks` 不带 `encrypted` / `unlocked` / `state`，
 * 写入口按契约 A fail-open 放行，加密本识别与只读判断都不可用。
 * 只读宿主版本，不发起任何内核调用；3.9 及以上返回 false。
 */
export function isKernel38Host(): boolean {
    const version = (globalThis as unknown as {siyuan?: {config?: {system?: {kernelVersion?: unknown}}}})
        .siyuan?.config?.system?.kernelVersion;
    return typeof version === "string" && /^3\.8(?:\.|$)/.test(version.trim());
}

/**
 * GH6：工作区写入横幅 + 3.8 降级提示。
 * `degradedText` 由调用方从 i18n 取；只在「降级」是唯一原因时替换共享实现的中文兜底文案，
 * 其余原因原样返回，3.9 及以上不显示。
 */
export function kernel38WriteBanner(
    input: Omit<WorkspaceWriteBannerInput, "degraded38">,
    degradedText: string,
): WorkspaceWriteBanner {
    const banner = getWorkspaceWriteBanner({...input, degraded38: isKernel38Host()});
    return banner.reasons.length === 1 && banner.reasons[0] === "degraded_3_8" ? {...banner, text: degradedText} : banner;
}
