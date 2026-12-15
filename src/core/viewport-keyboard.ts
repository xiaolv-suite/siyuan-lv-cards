/**
 * 视口尺寸变化与软键盘避让计算器（Viewport & Keyboard Inset Utility）
 */

export interface KeyboardViewportState {
    isKeyboardOpen: boolean;
    keyboardInset: number;
}

/**
 * 根据窗口实际高度与 visualViewport 高度差计算软键盘弹出状态与避让距离（px）
 */
export function computeKeyboardViewportState(
    windowHeight: number,
    viewportHeight: number,
    threshold = 120
): KeyboardViewportState {
    const diff = windowHeight - viewportHeight;
    if (diff > threshold) {
        return { isKeyboardOpen: true, keyboardInset: diff };
    }
    return { isKeyboardOpen: false, keyboardInset: 0 };
}

export interface KeyboardFocusScrollInput {
    /** 聚焦字段相对视口顶部的上边界 */
    focusTop: number;
    /** 聚焦字段相对视口顶部的下边界 */
    focusBottom: number;
    /** 滚动容器可见区上边界 */
    scrollerTop: number;
    /** 滚动容器可见区下边界 */
    scrollerBottom: number;
    /** 可视视口下边界（含 visualViewport 高度） */
    viewportBottom: number;
    /** 粘底操作栏上边界；缺省/不可见时不参与避让 */
    dockTop?: number | null;
    /** 聚焦字段与边界保留的最小间距 */
    margin?: number;
}

/**
 * 计算键盘弹出时为让聚焦字段落在粘底操作栏之上，滚动容器需要调整的 scrollTop 增量。
 * 返回值 > 0 表示向下滚，< 0 表示向上滚，0 表示无需滚动。
 */
export function computeKeyboardFocusScrollDelta(input: KeyboardFocusScrollInput): number {
    const margin = input.margin ?? 12;
    const topLimit = Math.max(0, input.scrollerTop);
    let bottomLimit = Math.min(input.viewportBottom, input.scrollerBottom);
    if (input.dockTop != null && input.dockTop >= topLimit && input.dockTop < bottomLimit) {
        bottomLimit = Math.min(bottomLimit, input.dockTop);
    }
    if (input.focusBottom > bottomLimit - margin) {
        return Math.ceil(input.focusBottom - (bottomLimit - margin));
    }
    if (input.focusTop < topLimit + margin) {
        return -Math.ceil(topLimit + margin - input.focusTop);
    }
    return 0;
}
