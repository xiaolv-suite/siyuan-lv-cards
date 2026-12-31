/**
 * AS-1 真模态焦点陷阱（纯 DOM 工具，happy-dom 可单测）。
 * WAI-ARIA Dialog 口径：打开时焦点移入（首个可聚焦元素）、Tab/Shift+Tab 在容器内循环、
 * Esc 触发关闭回调、释放时归还焦点到打开前宿主。
 * 边界口径：本模块只管焦点行为，不做任何关闭/销毁——关闭语义归调用方（libs/dialog 已有
 * AR-2 关闭一次性与焦点归还；svelteDialog 接线时 restoreOnRelease=false 防双重归还）。
 */

import { isImeComposing } from "./core/lv-ime";
import { lvSurfaceStack, safeNodeContains, type LvSurfaceHandle } from "./lv-notice-kit";

const FOCUSABLE_SELECTOR = "a[href],button,input,select,textarea,[tabindex]";

/** 文档序中的键盘焦点目标；不依赖布局尺寸，保留 display:contents 内的可见控件。 */
export function getFocusable(container: HTMLElement): HTMLElement[] {
    return [...container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)]
        .filter(el => {
            if (el.tabIndex < 0 || el.matches(":disabled,input[type='hidden']")) return false;
            // visibility 可由后代恢复为 visible；display:none、hidden、inert 与 aria-hidden 则隐藏整个子树。
            const visibility = getComputedStyle(el).visibility;
            if (visibility === "hidden" || visibility === "collapse") return false;
            const formControl = el.matches("button,input,select,textarea");
            for (let ancestor: HTMLElement | null = el; ancestor; ancestor = ancestor.parentElement) {
                if (
                    ancestor.hidden ||
                    ancestor.hasAttribute("inert") ||
                    ancestor.getAttribute("aria-hidden") === "true" ||
                    getComputedStyle(ancestor).display === "none"
                ) {
                    return false;
                }
                // 禁用 fieldset 的首个 legend 例外；仍须继续检查外层 fieldset。
                if (formControl && ancestor.matches("fieldset[disabled]")) {
                    const legend = [...ancestor.children].find(child => child.tagName === "LEGEND");
                    if (!safeNodeContains(legend, el)) return false;
                }
            }
            return true;
        });
}

export interface TrapOptions {
    /** Esc 触发（本模块只回调，不执行关闭；返回 false/"keep" 可阻止栈顶移除） */
    onEscape?: () => boolean | void | "keep";
    /** 释放时归还焦点到打开前宿主（默认 true；libs/dialog 自带归还时传 false 防双重） */
    restoreOnRelease?: boolean;
    /** 自定义初始聚焦目标（元素、CSS 选择器或提取函数） */
    initialFocus?: HTMLElement | string | (() => HTMLElement | null);
    /** 是否在创建 trap 时自动执行初始聚焦（默认 true） */
    autoFocus?: boolean;
    /** 可选：接入全局 lvSurfaceStack，确保前景弹窗优先于底层通知胶囊响应 Esc */
    surfaceId?: string;
    surfaceType?: LvSurfaceHandle["type"];
    /** 可选：入栈优先级；缺省取 nextSurfacePriority()（高于 200 档且高于当前栈顶） */
    surfacePriority?: number;
}

/**
 * 计算下一个浮层栈优先级：基础 300（高于快速弹窗/通知胶囊的 200 档），
 * 且永远高于当前栈顶，保证「子层先于父层」响应 Esc，而不是父窗把子层一起关掉。
 */
export function nextSurfacePriority(): number {
    let topPriority = 0;
    try {
        const top = lvSurfaceStack.top();
        if (typeof top?.priority === "number" && Number.isFinite(top.priority)) topPriority = top.priority;
    } catch { /* 栈不可用按空栈处理 */ }
    return Math.max(300, topPriority + 10);
}

/** 该元素是否是用户主动落焦的交互目标（点到别的按钮/输入时应尊重它自己的焦点） */
function isUserFocusTarget(el: Element | null): boolean {
    if (!el || el === document.body || el === document.documentElement) return false;
    const node = el as HTMLElement;
    if (node.isContentEditable) return true;
    if (/^(INPUT|TEXTAREA|SELECT|BUTTON|A)$/.test(node.tagName)) return true;
    const tabindex = node.getAttribute?.("tabindex");
    return tabindex !== null && tabindex !== undefined && Number(tabindex) >= 0;
}

/**
 * 关闭浮层后的延时回焦：浏览器会在这一轮事件里做默认聚焦（点外时落在被点容器上），
 * 因此不能在关闭/pointerdown 当轮抢焦点，而是等下一轮任务再决定：
 * - 打开前的触发元素已被移除 → 什么都不做；
 * - 用户已把焦点交给别的按钮/输入 → 尊重它，不回抢；
 * - 焦点掉到 body / 只剩被关闭层的残留节点 → 把焦点还给触发元素。
 */
export function restoreFocusDeferred(
    prevFocus: HTMLElement | null,
    opts: { delayMs?: number; respectOtherFocus?: boolean } = {},
): void {
    if (!prevFocus) return;
    const run = () => {
        try {
            if (!prevFocus.isConnected) return;
            const active = document.activeElement as HTMLElement | null;
            if (active === prevFocus) return;
            if (opts.respectOtherFocus !== false && isUserFocusTarget(active)) return;
            prevFocus.focus({ preventScroll: true });
        } catch { /* 回焦旁路 */ }
    };
    try {
        setTimeout(run, Math.max(0, opts.delayMs ?? 0));
    } catch { /* 无定时器环境旁路 */ }
}

export interface FocusTrap {
    release: () => void;
    destroy: () => void;
    focusInitial: () => boolean;
    getFocusables: () => HTMLElement[];
}

/**
 * 关闭浮层后的回焦：先同步把「焦点掉回 body / 仍留在被关层」的情况下还给触发按钮
 * （Esc、关闭按钮等即时路径保持既有手感），再排一次下一轮任务的校正，
 * 以覆盖「点外关闭时浏览器默认聚焦在关闭当轮才落地」的真实设备时序。
 */
export function restoreFocusAfterClose(
    prevFocus: HTMLElement | null,
    closingLayer?: HTMLElement | null,
    opts: { delayMs?: number; respectOtherFocus?: boolean } = {},
): void {
    if (!prevFocus) return;
    try {
        if (!prevFocus.isConnected) return;
        const active = document.activeElement as HTMLElement | null;
        const focusLost = !active || active === document.body || active === document.documentElement;
        const focusStillInLayer = Boolean(active && closingLayer && safeNodeContains(closingLayer, active));
        if ((focusLost || focusStillInLayer) && active !== prevFocus) {
            prevFocus.focus({ preventScroll: true });
        }
    } catch { /* 同步回焦旁路 */ }
    restoreFocusDeferred(prevFocus, opts);
}

/**
 * 捕获容器内焦点：记打开前宿主 → 焦点移入首个可聚焦元素 → Tab 循环（Shift 反向）→
 * Esc 回调；release 移除监听并按选项归还焦点。重复 release 幂等。
 * 传入 surfaceId 时不再在捕获阶段拦截 Esc，改由 lvSurfaceStack 栈顶仲裁（子层优先）。
 */
export function trapFocus(container: HTMLElement, opts: TrapOptions = {}): FocusTrap {
    const restoreOnRelease = opts.restoreOnRelease !== false;
    const shouldAutoFocus = opts.autoFocus !== false;
    /** 接入了 lvSurfaceStack 的浮层：Esc 只由栈顶仲裁，绝不在捕获阶段劫持父窗/子层 */
    const surfaceManaged = Boolean(opts.surfaceId);
    let prevFocus: HTMLElement | null = null;
    try {
        prevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    } catch { /* 旁路 */ }

    const focusables = () => getFocusable(container);

    const resolveInitialTarget = (): HTMLElement => {
        if (opts.initialFocus) {
            if (typeof opts.initialFocus === "function") {
                const target = opts.initialFocus();
                if (target instanceof HTMLElement && safeNodeContains(container, target)) return target;
            } else if (typeof opts.initialFocus === "string") {
                const target = container.querySelector<HTMLElement>(opts.initialFocus);
                if (target) return target;
            } else if (opts.initialFocus instanceof HTMLElement && safeNodeContains(container, opts.initialFocus)) {
                return opts.initialFocus;
            }
        }
        const first = focusables()[0];
        return first ?? container;
    };

    const focusInitial = (): boolean => {
        try {
            const target = resolveInitialTarget();
            target.focus({ preventScroll: true });
            return document.activeElement === target;
        } catch {
            return false;
        }
    };

    if (shouldAutoFocus) {
        focusInitial();
    }

    const onKeydown = (e: Event) => {
        const ke = e as KeyboardEvent;
        // IME composition owns Escape/Tab while the candidate window is active;
        // do not close the dialog or move focus until composition is complete.
        if (isImeComposing(ke)) {
            return;
        }
        if (ke.key === "Escape") {
            // 已接入浮层栈：Esc 归 lvSurfaceStack 仲裁（栈顶子层优先），这里不再捕获劫持。
            if (surfaceManaged) return;
            ke.preventDefault();
            ke.stopPropagation();
            opts.onEscape?.();
            return;
        }
        if (ke.key !== "Tab") {
            return;
        }
        const items = focusables();
        if (items.length === 0) {
            // 无可聚焦元素：吃掉 Tab 防焦点逃逸
            ke.preventDefault();
            return;
        }
        const current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        const idx = current ? items.indexOf(current) : -1;
        const delta = ke.shiftKey ? -1 : 1;
        const next = items[idx < 0 ? (ke.shiftKey ? items.length - 1 : 0) : (idx + delta + items.length) % items.length];
        ke.preventDefault();
        try {
            next.focus({ preventScroll: true });
        } catch { /* 聚焦旁路 */ }
    };

    container.addEventListener("keydown", onKeydown, true);
    let released = false;
    const popSurface = opts.surfaceId
        ? lvSurfaceStack.push({
            id: opts.surfaceId,
            type: opts.surfaceType ?? "dialog",
            priority: typeof opts.surfacePriority === "number" ? opts.surfacePriority : nextSurfacePriority(),
            dismiss: () => {
                if (released || container.closest("[hidden], [inert]")) return false;
                const res = opts.onEscape?.();
                return res === false || res === "keep" ? res : true;
            },
        })
        : undefined;
    const release = () => {
        if (released) {
            return;
        }
        released = true;
        popSurface?.();
        container.removeEventListener("keydown", onKeydown, true);
        if (restoreOnRelease && prevFocus && safeNodeContains(document, prevFocus)) {
            try {
                prevFocus.focus({ preventScroll: true });
            } catch { /* 归还旁路 */ }
        }
    };
    return {
        release,
        destroy: release,
        focusInitial,
        getFocusables: focusables,
    };
}
