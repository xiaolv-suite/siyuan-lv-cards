/**
 * T-P1-09：30 秒可逆体验沙盒契约。
 *
 * 沙盒只使用带 `custom-lv-sandbox="1"` 标记的独立示例文档与固定名称卡组；
 * 默认关闭（本地状态键不存在），进入后可由顶栏常驻按钮一键彻底清空，
 * 清空只按沙盒标记与固定卡组名反查，绝不触碰真实卡库、标签或块引用。
 */

export const SANDBOX_DECK_NAME = "30秒体验沙盒";
export const SANDBOX_DOC_PATH = "小驴闪卡/30秒体验沙盒";
export const SANDBOX_ATTR = "custom-lv-sandbox";
export const SANDBOX_STORAGE_KEY = "lv-cards-sandbox-v1";
export const SANDBOX_TOPBAR_ID = "topbar-lv-cards-sandbox-clear";

export interface SandboxState {
    active: boolean;
    docID: string;
    deckID: string;
    notebookId: string;
    startedAt: number;
}

function storage(): Storage | null {
    try {
        return typeof localStorage !== "undefined" ? localStorage : null;
    } catch {
        return null;
    }
}

export function readSandboxState(): SandboxState | null {
    try {
        const raw = storage()?.getItem(SANDBOX_STORAGE_KEY);
        if (!raw) return null;
        const parsed = JSON.parse(raw) as Partial<SandboxState> | null;
        if (!parsed || parsed.active !== true) return null;
        return {
            active: true,
            docID: String(parsed.docID ?? ""),
            deckID: String(parsed.deckID ?? ""),
            notebookId: String(parsed.notebookId ?? ""),
            startedAt: Number(parsed.startedAt) || 0,
        };
    } catch {
        return null;
    }
}

export function writeSandboxState(state: Omit<SandboxState, "active">): void {
    try {
        storage()?.setItem(SANDBOX_STORAGE_KEY, JSON.stringify({ active: true, ...state }));
    } catch {
        /* 隐私模式/配额失败时仍可凭块属性发现并清空沙盒 */
    }
}

export function clearSandboxState(): void {
    try {
        storage()?.removeItem(SANDBOX_STORAGE_KEY);
    } catch {
        /* ignore */
    }
}

export function isSandboxActive(): boolean {
    return Boolean(readSandboxState()?.active);
}
