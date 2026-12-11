/**
 * WO-12 P2 回归（`:::` 双卡终验带出的两条）：
 * 1) `t.onClose is not a function`：onClose 必须可选，成功/取消/Esc 都不能因为缺回调报错；
 * 2) 预览计数按「卡数」显示：`:::` 一块出两张，不能再说「制卡 1 张」。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import MarkerCards from "../src/ui/marker-cards.svelte";
import i18n from "../public/i18n/zh-CN.json";

const items = [
    { blockID: "b1", kind: "qa" as const, front: "扩容", back: "增加副本数" },
    { blockID: "b2", kind: "qa" as const, front: "扩容双向", back: "增加副本数双向", reversed: true, dualFormat: "triple-colon" as const },
];

function renderMarker(overrides: Record<string, unknown> = {}) {
    return render(MarkerCards, { i18n, items, onCreate: vi.fn(async () => undefined), ...overrides });
}

describe("WO-12 标记符制卡面板：双向计数与 onClose 兜底", () => {
    afterEach(() => cleanup());

    it("双向候选项显示「双向 · 2 张」徽标，并按卡数统计（2 块 → 3 张）", async () => {
        renderMarker();
        expect(screen.getByText("双向 · 2 张")).toBeTruthy();
        // 《制卡 ${n} 张》按卡数：1 张单向 + 1 块双向(2 张) = 3
        expect(screen.getByRole("button", { name: /制卡 3 张/ })).toBeTruthy();
        expect(screen.getByText(/双向卡按正反两张计，预计共 3 张/)).toBeTruthy();
    });

    it("取消勾选双向项后按块数回落（只剩 1 张）", async () => {
        renderMarker();
        const checkboxes = screen.getAllByRole("checkbox") as HTMLInputElement[];
        await fireEvent.click(checkboxes[1]);
        expect(screen.getByRole("button", { name: /制卡 1 张/ })).toBeTruthy();
        // 全部取消勾选时按钮禁用
        await fireEvent.click(checkboxes[0]);
        expect((screen.getByRole("button", { name: /制卡 0 张/ }) as HTMLButtonElement).disabled).toBe(true);
    });

    it("不传 onClose 时确认制卡不再抛错（旧问题：面板里出现 t.onClose is not a function）", async () => {
        const onCreate = vi.fn(async () => undefined);
        renderMarker({ onCreate });
        await fireEvent.click(screen.getByRole("button", { name: /制卡 3 张/ }));
        await Promise.resolve();
        expect(onCreate).toHaveBeenCalledTimes(1);
        const created = onCreate.mock.calls[0][0] as typeof items;
        expect(created.map((item) => item.blockID)).toEqual(["b1", "b2"]);
        expect(screen.queryByRole("alert")).toBeNull();
    });

    it("传了 onClose 时成功后自动关闭一次", async () => {
        const onClose = vi.fn();
        renderMarker({ onClose });
        await fireEvent.click(screen.getByRole("button", { name: /制卡 3 张/ }));
        await Promise.resolve();
        expect(onClose).toHaveBeenCalledTimes(1);
    });

    it("onCreate 失败时显示错误、不关闭弹窗", async () => {
        const onClose = vi.fn();
        const onCreate = vi.fn(async () => {
            throw new Error("标记制卡入组失败（decks=deck-x）：内核拒绝");
        });
        renderMarker({ onCreate, onClose });
        await fireEvent.click(screen.getByRole("button", { name: /制卡 3 张/ }));
        await Promise.resolve();
        expect(screen.getByRole("alert").textContent ?? "").toContain("标记制卡入组失败");
        expect(onClose).not.toHaveBeenCalled();
    });
});
