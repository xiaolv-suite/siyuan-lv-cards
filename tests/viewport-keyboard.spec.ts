import { describe, expect, it } from "vitest";
import { computeKeyboardFocusScrollDelta, computeKeyboardViewportState } from "@/core/viewport-keyboard";

describe("viewport-keyboard 软键盘避让计算器", () => {
    it("高度差超过阈值时判定键盘开启并返回避让距离", () => {
        const state = computeKeyboardViewportState(800, 500, 120);
        expect(state.isKeyboardOpen).toBe(true);
        expect(state.keyboardInset).toBe(300);
    });

    it("高度差未达阈值时判定键盘关闭且避让为0", () => {
        const state = computeKeyboardViewportState(800, 750, 120);
        expect(state.isKeyboardOpen).toBe(false);
        expect(state.keyboardInset).toBe(0);
    });

    it("视口高度等于或大于窗口高度时安全返回关闭状态", () => {
        const state = computeKeyboardViewportState(800, 800, 120);
        expect(state.isKeyboardOpen).toBe(false);
        expect(state.keyboardInset).toBe(0);
    });
});

describe("viewport-keyboard 键盘弹出时聚焦字段滚动避让", () => {
    it("聚焦字段落在粘底制卡栏之后时向下滚动到栏上方并保留 12px 间距", () => {
        // 模拟 390x460 键盘视口：字段 140..251，制卡栏 264..349
        expect(
            computeKeyboardFocusScrollDelta({
                focusTop: 300,
                focusBottom: 411,
                scrollerTop: 100,
                scrollerBottom: 460,
                viewportBottom: 460,
                dockTop: 264,
            })
        ).toBe(159);
    });

    it("字段已在制卡栏上方则无需滚动", () => {
        expect(
            computeKeyboardFocusScrollDelta({
                focusTop: 140,
                focusBottom: 251,
                scrollerTop: 100,
                scrollerBottom: 460,
                viewportBottom: 460,
                dockTop: 264,
            })
        ).toBe(0);
    });

    it("字段滚出容器顶部时向上滚回可见区", () => {
        expect(
            computeKeyboardFocusScrollDelta({
                focusTop: 80,
                focusBottom: 191,
                scrollerTop: 100,
                scrollerBottom: 460,
                viewportBottom: 460,
                dockTop: 264,
            })
        ).toBe(-32);
    });

    it("无粘底操作栏时以可视视口与滚动容器下边界较小值为准，异常 dock 位置被忽略", () => {
        expect(
            computeKeyboardFocusScrollDelta({
                focusTop: 300,
                focusBottom: 411,
                scrollerTop: 100,
                scrollerBottom: 500,
                viewportBottom: 460,
                dockTop: null,
            })
        ).toBe(0);
        expect(
            computeKeyboardFocusScrollDelta({
                focusTop: 300,
                focusBottom: 411,
                scrollerTop: 100,
                scrollerBottom: 460,
                viewportBottom: 460,
                dockTop: 900,
            })
        ).toBe(0);
    });
});
