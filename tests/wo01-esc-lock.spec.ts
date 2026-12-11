/**
 * WO-01 ②③ 非安全上下文锁降级 + Esc 焦点栈（含负向对照）。
 *
 * - external-intake-lock：局域网 http / Android WebView 无 navigator.locks 时降级为单窗串行队列，
 *   不得再 Promise.reject 炸掉备份与外部制卡；宿主声明 API 不可用时也要退化而不是报错。
 * - Esc 抢层：接入 lvSurfaceStack 的浮层经真实 lv-notice-kit 栈仲裁，栈顶子层先关、父层不被误关；
 *   未接入的旧式捕获陷阱（负向对照）会在捕获阶段吃掉 Esc、销毁父窗并丢弃未保存内容。
 * - 点外回焦：延时到下一轮任务再回焦触发按钮，且尊重用户已落到别的按钮/输入上的焦点。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

import { withExternalIntakeLock } from "@/libs/external-intake-lock";
import { lvSurfaceStack } from "@/libs/lv-notice-kit";
import { trapFocus, restoreFocusAfterClose, restoreFocusDeferred } from "@/libs/focus-trap";

function clearSurfaceStack(): void {
    for (let i = 0; i < 20; i++) {
        const top = lvSurfaceStack.top();
        if (!top) return;
        lvSurfaceStack.pop(top.id);
    }
}

function pressEscapeOn(target: EventTarget = window): KeyboardEvent {
    const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    target.dispatchEvent(event);
    return event;
}

describe("WO-01 ② 非安全上下文互斥锁降级", () => {
    const originalLocks = Object.getOwnPropertyDescriptor(navigator, "locks");

    const setLocks = (value: unknown) => {
        Object.defineProperty(navigator, "locks", { value, configurable: true, writable: true });
    };

    afterEach(() => {
        if (originalLocks) Object.defineProperty(navigator, "locks", originalLocks);
        else delete (navigator as any).locks;
    });

    it("无 navigator.locks（http 局域网）时退化为单窗串行队列：不 reject，任务严格按序执行", async () => {
        setLocks(undefined);
        expect(typeof window).toBe("object"); // 旧实现走到这里会直接 Promise.reject

        const order: string[] = [];
        let releaseFirst!: () => void;
        const gate = new Promise<void>((resolve) => { releaseFirst = resolve; });
        const first = withExternalIntakeLock(async () => {
            order.push("a-start");
            await gate;
            order.push("a-end");
            return 1;
        });
        const second = withExternalIntakeLock(async () => {
            order.push("b-start");
            order.push("b-end");
            return 2;
        });

        await Promise.resolve();
        expect(order).toEqual(["a-start"]); // 第二个任务必须排队等待
        releaseFirst();
        await expect(first).resolves.toBe(1);
        await expect(second).resolves.toBe(2);
        expect(order).toEqual(["a-start", "a-end", "b-start", "b-end"]);
    });

    it("宿主声明 Web Locks 不可用（NotSupportedError/SecurityError）时同样降级执行而不是抛错", async () => {
        setLocks({
            request: () => Promise.reject(Object.assign(new Error("Web Locks not supported in insecure context"), { name: "NotSupportedError" })),
        });
        await expect(withExternalIntakeLock(async () => "ok")).resolves.toBe("ok");

        setLocks({
            request: () => Promise.reject(Object.assign(new Error("blocked by policy"), { name: "SecurityError" })),
        });
        await expect(withExternalIntakeLock(async () => "again")).resolves.toBe("again");
    });

    it("真实业务异常不被降级吞掉", async () => {
        setLocks({ request: () => Promise.reject(new Error("disk I/O failure")) });
        await expect(withExternalIntakeLock(async () => "never")).rejects.toThrow("disk I/O failure");
    });

    it("失败任务不会卡死后续队列", async () => {
        setLocks(undefined);
        await expect(withExternalIntakeLock(async () => { throw new Error("first failed"); })).rejects.toThrow("first failed");
        await expect(withExternalIntakeLock(async () => "second ok")).resolves.toBe("second ok");
    });
});

describe("WO-01 ③ Esc 浮层栈仲裁", () => {
    let dialogEl: HTMLElement;
    let input: HTMLInputElement;

    beforeEach(() => {
        clearSurfaceStack();
        document.body.innerHTML = "";
        dialogEl = document.createElement("div");
        dialogEl.setAttribute("role", "dialog");
        input = document.createElement("input");
        dialogEl.appendChild(input);
        document.body.appendChild(dialogEl);
        input.focus();
    });

    afterEach(() => {
        clearSurfaceStack();
        document.body.innerHTML = "";
        vi.useRealTimers();
    });

    it("真实 lv-notice-kit 栈：栈顶子层先关，父弹窗不被 Esc 抢关", () => {
        const parentEscape = vi.fn(() => true);
        const trap = trapFocus(dialogEl, { onEscape: parentEscape, surfaceId: "wo01-dialog", surfaceType: "dialog" });
        expect(lvSurfaceStack.top()?.id).toBe("wo01-dialog");
        expect((lvSurfaceStack.top() as any).priority).toBeGreaterThanOrEqual(300);

        const childDismiss = vi.fn(() => true);
        lvSurfaceStack.push({
            id: "wo01-child-popup",
            type: "menu",
            priority: (lvSurfaceStack.top()?.priority ?? 200) + 10,
            dismiss: childDismiss,
        });

        const esc = pressEscapeOn(window);
        expect(childDismiss).toHaveBeenCalledTimes(1);
        expect(parentEscape).not.toHaveBeenCalled(); // 父弹窗必须保留
        expect(esc.defaultPrevented).toBe(true);

        // 子层关闭后再按 Esc，才轮到父弹窗
        pressEscapeOn(window);
        expect(parentEscape).toHaveBeenCalledTimes(1);
        trap.release();
        expect(lvSurfaceStack.top()).toBeUndefined();
    });

    it("负向对照：未接入栈的旧式捕获陷阱会在内层消费前抢走 Esc，销毁父窗", () => {
        const inner = document.createElement("div");
        const innerInput = document.createElement("input");
        inner.appendChild(innerInput);
        dialogEl.appendChild(inner);
        const innerConsumed = vi.fn((e: KeyboardEvent) => {
            if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
            }
        });
        inner.addEventListener("keydown", innerConsumed);

        const legacyClose = vi.fn();
        const legacyTrap = trapFocus(dialogEl, { onEscape: legacyClose }); // 无 surfaceId = 旧捕获行为

        innerInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));

        // 旧实现的破坏性结果：内层的 preventDefault 根本来不及执行，父窗已被关闭
        expect(legacyClose).toHaveBeenCalledTimes(1);
        expect(innerConsumed).not.toHaveBeenCalled();
        legacyTrap.release();
    });
});

describe("WO-01 ③ 关闭后延时回焦", () => {
    let trigger: HTMLButtonElement;
    let layer: HTMLElement;
    let layerInput: HTMLInputElement;

    beforeEach(() => {
        vi.useFakeTimers();
        document.body.innerHTML = "";
        trigger = document.createElement("button");
        trigger.textContent = "打开";
        document.body.appendChild(trigger);
        trigger.focus();
        layer = document.createElement("div");
        layerInput = document.createElement("input");
        layer.appendChild(layerInput);
        document.body.appendChild(layer);
    });

    afterEach(() => {
        vi.runAllTimers();
        vi.useRealTimers();
        document.body.innerHTML = "";
    });

    it("用户点外落到别的输入框时尊重其焦点，不回抢", () => {
        const trap = trapFocus(layer, { onEscape: () => true, restoreOnRelease: false, surfaceId: "wo01-focus" });
        const other = document.createElement("input");
        document.body.appendChild(other);
        other.focus();

        trap.release();
        restoreFocusDeferred(trigger);
        vi.runAllTimers();

        expect(document.activeElement).toBe(other);
    });

    it("点空白处焦点掉回 body 时，下一轮任务把焦点还给触发按钮", () => {
        const trap = trapFocus(layer, { onEscape: () => true, restoreOnRelease: false, surfaceId: "wo01-focus-2" });
        layer.remove(); // 关闭并移除浮层 → 焦点掉回 body
        (document.activeElement as HTMLElement | null)?.blur?.();
        expect(document.activeElement).toBe(document.body);

        trap.release();
        restoreFocusDeferred(trigger);
        vi.runAllTimers();

        expect(document.activeElement).toBe(trigger);
    });

    it("点外关闭：浏览器默认聚焦晚于关闭当轮时，延时校正仍把焦点还给触发按钮", () => {
        const trap = trapFocus(layer, { onEscape: () => true, restoreOnRelease: false, surfaceId: "wo01-focus-3" });
        trap.release();
        restoreFocusAfterClose(trigger, layer);
        expect(document.activeElement).toBe(trigger); // 关闭当轮同步归还

        // 真实浏览器：这一轮事件的默认聚焦随后落到被点容器（tabindex=-1，非交互目标）
        const clicked = document.createElement("div");
        clicked.tabIndex = -1;
        document.body.appendChild(clicked);
        clicked.focus();
        expect(document.activeElement).toBe(clicked);

        vi.runAllTimers();
        expect(document.activeElement).toBe(trigger); // 延时校正把焦点还给触发按钮
    });

    it("负向对照：只做当轮同步回焦（旧实现）时，焦点会停在被点容器上", () => {
        trigger.focus();
        const legacyTrap = trapFocus(layer, { onEscape: () => true });
        const clicked = document.createElement("div");
        clicked.tabIndex = -1;
        document.body.appendChild(clicked);

        legacyTrap.release(); // 当轮同步回焦
        clicked.focus(); // 浏览器默认聚焦晚到一步，覆盖回来
        vi.runAllTimers(); // 旧实现没有任何延时校正
        expect(document.activeElement).toBe(clicked); // 修复前必 FAIL 的终态
    });

    it("负向对照：旧的一关闭流程立即回焦，会把用户刚点上的焦点抢走", () => {
        // 旧实现 = release() 当轮直接 prevFocus.focus()
        trigger.focus();
        const legacyTrap = trapFocus(layer, { onEscape: () => true }); // restoreOnRelease 默认 true
        expect(document.activeElement).toBe(layerInput);
        const other = document.createElement("input");
        document.body.appendChild(other);
        other.focus();

        legacyTrap.release();
        expect(document.activeElement).toBe(trigger); // 旧行为：用户新焦点被覆盖（这就是修复要解决的问题）
        vi.runAllTimers();
    });
});
