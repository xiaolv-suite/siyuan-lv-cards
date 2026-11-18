import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
    centerEditorTargetBlock,
    queryEditorTargetBlockElements,
    scheduleEditorCenterScroll,
} from "../src/core/editor-navigation";

/**
 * 20261117-01 视口双跳修复（在画布中编辑/定位标题/打开原块编辑）：
 * openTab 改为 cb-get-hl 上下文定位后，由 scheduleEditorCenterScroll 在目标块
 * 渲染完成时平滑居中（block:center），并补居中覆盖内核稍晚的原生定位。
 */

describe("editor-navigation 编辑器目标块居中调度", () => {
    let host: HTMLDivElement;

    beforeEach(() => {
        host = document.createElement("div");
        document.body.appendChild(host);
    });

    afterEach(() => {
        host.remove();
        vi.useRealTimers();
    });

    function buildProtyle(parent: ParentNode, blockId: string, wrapperClass = "protyle") {
        const protyle = document.createElement("div");
        protyle.className = wrapperClass;
        const block = document.createElement("div");
        block.setAttribute("data-node-id", blockId);
        block.textContent = "目标块";
        protyle.appendChild(block);
        parent.appendChild(protyle);
        return { protyle, block };
    }

    it("queryEditorTargetBlockElements 命中编辑器内目标块，排除复习画布内嵌 protyle", () => {
        const { block } = buildProtyle(host, "20260101120000-aaaaaaa");
        // 复习视图内嵌文档画布：同 id 渲染在 lv-doc-canvas-wrapper 内，必须排除
        const canvasWrapper = document.createElement("div");
        canvasWrapper.className = "lv-doc-canvas-wrapper";
        buildProtyle(canvasWrapper, "20260101120000-aaaaaaa");
        host.appendChild(canvasWrapper);

        const els = queryEditorTargetBlockElements(host, "20260101120000-aaaaaaa");
        expect(els).toHaveLength(1);
        expect(els[0]).toBe(block);
        expect(els[0].closest(".lv-doc-canvas-wrapper")).toBeNull();
    });

    it("centerEditorTargetBlock 对全部命中元素执行滚动（分屏各居中一次），未命中返回 false", () => {
        const b1 = buildProtyle(host, "20260101120000-bbbbbbb").block;
        const pane2 = document.createElement("div");
        host.appendChild(pane2);
        const b2 = buildProtyle(pane2, "20260101120000-bbbbbbb").block;

        const scrolled: HTMLElement[] = [];
        const ok = centerEditorTargetBlock(host, "20260101120000-bbbbbbb", (el) => scrolled.push(el));
        expect(ok).toBe(true);
        expect(scrolled).toEqual([b1, b2]);

        const miss = centerEditorTargetBlock(host, "20260101120000-notexist", (el) => scrolled.push(el));
        expect(miss).toBe(false);
        expect(scrolled).toHaveLength(2);
    });

    it("scheduleEditorCenterScroll 轮询等待渲染完成后居中，并补居中覆盖内核原生定位", () => {
        vi.useFakeTimers();
        const scrolled: HTMLElement[] = [];
        let scope: ParentNode | null = null; // 编辑器尚未打开

        scheduleEditorCenterScroll("20260101120000-ccccccc", {
            getScope: () => scope,
            scroll: (el) => scrolled.push(el),
            delayMs: 160,
            intervalMs: 120,
            settleMs: 450,
            settlePasses: 2,
            timeoutMs: 3500,
        });

        vi.advanceTimersByTime(600); // 尚未渲染
        expect(scrolled).toHaveLength(0);

        // protyle 渲染出目标块
        scope = host;
        buildProtyle(host, "20260101120000-ccccccc");
        vi.advanceTimersByTime(200);
        expect(scrolled).toHaveLength(1); // 首次命中即居中

        vi.advanceTimersByTime(450);
        expect(scrolled).toHaveLength(2); // 补居中 1（覆盖内核原生定位）
        vi.advanceTimersByTime(450);
        expect(scrolled).toHaveLength(3); // 补居中 2

        vi.advanceTimersByTime(3000);
        expect(scrolled).toHaveLength(3); // settle 次数用尽，不再滚动
    });

    it("超时未渲染则放弃居中（交由内核原生定位兜底），且空 blockId 直接短路", () => {
        vi.useFakeTimers();
        const scrolled: HTMLElement[] = [];

        scheduleEditorCenterScroll("20260101120000-ddddddd", {
            getScope: () => host,
            scroll: (el) => scrolled.push(el),
            timeoutMs: 500,
            intervalMs: 100,
        });
        vi.advanceTimersByTime(1200);
        expect(scrolled).toHaveLength(0);

        scheduleEditorCenterScroll("", { getScope: () => host, scroll: (el) => scrolled.push(el) });
        vi.advanceTimersByTime(2000);
        expect(scrolled).toHaveLength(0);
    });
});
