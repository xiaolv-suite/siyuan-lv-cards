import { queryBlockElementById } from "../libs/lv-notice-kit";

export function findFloatingPillAnchor(blockID: string): HTMLElement | null {
    if (typeof document === "undefined" || !blockID) return null;
    const escaped = typeof CSS !== "undefined" && typeof CSS.escape === "function"
        ? CSS.escape(blockID)
        : blockID.replace(/"/g, '\\"');
    return document.querySelector(`#lv-shared-block-capsule[data-block-id="${escaped}"]`) as HTMLElement | null;
}

export interface VirtualAnchorRect {
    left: number;
    top: number;
    right: number;
    bottom: number;
    width: number;
    height: number;
}

export function createVirtualBlockAnchor(rect: VirtualAnchorRect, sourceEl?: HTMLElement | null): HTMLElement {
    const base = sourceEl || (typeof document !== "undefined" ? document.body : null);
    const domRect = typeof DOMRect === "function"
        ? new DOMRect(rect.left, rect.top, rect.width, rect.height)
        : ({ ...rect, x: rect.left, y: rect.top, toJSON: () => rect } as DOMRect);
    return {
        getBoundingClientRect: () => domRect,
        getAttribute: (name: string) => base?.getAttribute?.(name) ?? null,
        closest: (sel: string) => base?.closest?.(sel) ?? null,
        matches: (sel: string) => base?.matches?.(sel) ?? false,
        dataset: base?.dataset ?? {},
        nodeType: 1,
    } as unknown as HTMLElement;
}

export function resolveCompactBlockAnchor(
    blockID: string,
    candidate?: HTMLElement | null,
    preferCaret = false,
): HTMLElement | null {
    const floating = findFloatingPillAnchor(blockID);
    if (floating) return floating;
    if (candidate && candidate !== document.body && !candidate.hasAttribute?.("data-node-id")) {
        const r = candidate.getBoundingClientRect?.();
        if (r && r.width > 0 && r.height > 0) return candidate;
    }
    const blockEl = (candidate?.hasAttribute?.("data-node-id") ? candidate : null)
        || findActiveProtyleBlockElement(blockID, candidate);
    if (preferCaret && typeof document !== "undefined") {
        try {
            const sel = document.getSelection();
            if (sel && sel.rangeCount > 0) {
                const range = sel.getRangeAt(0);
                const caretRect = range.getBoundingClientRect();
                if (caretRect && (caretRect.width > 0 || caretRect.height > 0)) {
                    return createVirtualBlockAnchor({
                        left: caretRect.left,
                        top: caretRect.top,
                        right: Math.max(caretRect.right, caretRect.left + 24),
                        bottom: Math.max(caretRect.bottom, caretRect.top + 22),
                        width: Math.max(24, caretRect.width),
                        height: Math.max(22, caretRect.height),
                    }, blockEl);
                }
            }
        } catch { /* ignore */ }
    }
    if (blockEl && typeof blockEl.getBoundingClientRect === "function") {
        const rect = blockEl.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
            const size = 28;
            const left = Math.max(rect.left, rect.right - size);
            return createVirtualBlockAnchor({
                left,
                top: rect.top,
                right: rect.right,
                bottom: rect.top + size,
                width: size,
                height: size,
            }, blockEl);
        }
    }
    return candidate && candidate !== document.body ? candidate : null;
}

/**
 * 双分屏同文档优先级解析：优先当前锚点所属 Protyle / 激活分屏 `.layout__wnd--active .protyle:not(.fn__none)`，
 * 再回退到普通可见 Protyle，最后兜底 queryBlockElementById。
 */
export function findActiveProtyleBlockElement(blockID: string, anchor?: Element | null): HTMLElement | null {
    if (typeof document === "undefined" || !blockID) return null;
    const escaped = typeof CSS !== "undefined" && typeof CSS.escape === "function"
        ? CSS.escape(blockID)
        : blockID.replace(/"/g, '\\"');
    if (anchor) {
        const anchorProtyle = anchor.closest?.(".protyle");
        if (anchorProtyle) {
            const inSameProtyle = anchorProtyle.querySelector(`.protyle-wysiwyg [data-node-id="${escaped}"]`) as HTMLElement | null;
            if (inSameProtyle) return inSameProtyle;
        }
    }
    const activeEl = document.querySelector(`.layout__wnd--active .protyle:not(.fn__none) .protyle-wysiwyg [data-node-id="${escaped}"]`) as HTMLElement | null;
    if (activeEl) return activeEl;
    const visibleEl = document.querySelector(`.protyle:not(.fn__none) .protyle-wysiwyg [data-node-id="${escaped}"]`) as HTMLElement | null;
    if (visibleEl) return visibleEl;
    return (document.querySelector(`.protyle-wysiwyg [data-node-id="${escaped}"]`) as HTMLElement | null)
        || (queryBlockElementById(blockID) as HTMLElement | null)
        || (document.querySelector(`[data-node-id="${escaped}"]`) as HTMLElement | null);
}
