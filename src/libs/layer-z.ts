/**
 * F-01 动态层级：制卡回执条与 lvPrompt 不再写死超大 z-index。
 * - 以 window.siyuan.zIndex 为宿主基准，并把分配到的层级写回预留：
 *   思源原生 Dialog / 菜单执行 `++window.siyuan.zIndex`，随后打开的原生确认框必然更高；
 * - 回执条是低层可交互浮条（低于任何已打开对话框与确认框 1100/1350）；
 * - lvPrompt 是模态输入层（1300 起），上限 1349 低于确认框 1350。
 */

type ZHostWindow = Window & { siyuan?: { zIndex?: unknown } };
type ZLike = { style?: { zIndex?: string } } | null | undefined;

export const LV_Z_CONFIRM_MAX = 1349;
export const LV_Z_RECEIPT_MIN = 10;
export const LV_Z_RECEIPT_MAX = 1090;
export const LV_Z_PROMPT_BASE = 1300;

function hostWindow(): ZHostWindow | null {
    return typeof window === "undefined" ? null : (window as unknown as ZHostWindow);
}

function cleanZ(v: unknown): number {
    const n = typeof v === "number" ? v : Number(v);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

export function readSiyuanZ(): number {
    return cleanZ(hostWindow()?.siyuan?.zIndex);
}

/** 预留宿主层级：保证后续原生 Dialog `++zIndex` 高于当前浮层。 */
export function reserveSiyuanZ(z: number): void {
    const host = hostWindow()?.siyuan;
    if (!host || typeof host !== "object") return;
    const next = Math.max(cleanZ(host.zIndex), cleanZ(z));
    try {
        host.zIndex = next;
    } catch { /* readonly host keeps ordering by DOM fallback */ }
}

function elementZ(el: Element): number {
    const inline = cleanZ((el as ZLike)?.style?.zIndex);
    let computed = 0;
    try {
        if (typeof getComputedStyle === "function") computed = cleanZ(getComputedStyle(el).zIndex);
    } catch { /* ignore */ }
    return Math.max(inline, computed);
}

/** 当前已打开对话框的实测层级（原生 Dialog 内联值 + 插件 CSS 覆盖值）。 */
export function measureOpenDialogZ(): number[] {
    if (typeof document === "undefined") return [];
    const out: number[] = [];
    try {
        document.querySelectorAll(".b3-dialog, .b3-dialog__container").forEach((el) => {
            const z = elementZ(el);
            if (z > 0) out.push(z);
        });
    } catch { /* ignore */ }
    return out;
}

/** 回执条层级：随宿主/已打开对话框动态收敛，不压过任何对话框或确认框。 */
export function resolveReceiptZ(): number {
    const sys = readSiyuanZ();
    let z = Math.min(Math.max(LV_Z_RECEIPT_MIN, sys) + 1, LV_Z_RECEIPT_MAX);
    const dialogs = measureOpenDialogZ();
    if (dialogs.length > 0) {
        z = Math.min(z, Math.max(1, Math.min(...dialogs) - 1));
    }
    return Math.max(1, z);
}

/** lvPrompt 层级：高于当前内容/对话框，上限 1349 低于确认框。 */
export function resolvePromptZ(): number {
    const sys = readSiyuanZ();
    const dialogs = measureOpenDialogZ();
    const aboveDialogs = dialogs.length > 0 ? Math.max(...dialogs) + 1 : 0;
    const z = Math.max(LV_Z_PROMPT_BASE, sys + 1, aboveDialogs);
    return Math.min(Math.max(1, z), LV_Z_CONFIRM_MAX);
}
