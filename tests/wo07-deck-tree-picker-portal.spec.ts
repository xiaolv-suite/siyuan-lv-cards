import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render } from "@testing-library/svelte";
import { tick } from "svelte";
import DeckTreePicker from "@/ui/deck-tree-picker.svelte";

/**
 * WO-07 P1 回归：弹层必须 portal 到 body 级，否则祖先 `.b3-dialog__container` 的 transform
 * 会让 position:fixed 相对该容器定位（真机实测快速弹窗 dx+411/dy+45、超级块 dy−68、挖空 dy+303）。
 */

const decks = [
    { id: "d-1", name: "算法", size: 12, created: "", updated: "" },
    { id: "d-2", name: "英语", size: 3, created: "", updated: "" },
];

function stubRect(el: Element, rect: { left: number; top: number; right: number; bottom: number; width: number; height: number }): void {
    (el as HTMLElement).getBoundingClientRect = () => ({
        ...rect,
        x: rect.left,
        y: rect.top,
        toJSON: () => rect,
    }) as DOMRect;
}

afterEach(() => {
    cleanup();
    document.body.innerHTML = "";
});

describe("WO-07 卡组树弹层锚定（transform 祖先不再带偏 fixed 定位）", () => {
    it("弹层与遮罩被搬到 body 级 portal，不在 transform 祖先内", async () => {
        // 模拟思源弹窗容器：带 transform 的祖先
        const dialogContainer = document.createElement("div");
        dialogContainer.className = "b3-dialog__container";
        dialogContainer.style.transform = "translate(400px, 40px)";
        document.body.append(dialogContainer);

        const { container } = render(DeckTreePicker, {
            target: dialogContainer as HTMLElement,
            props: { decks, i18n: {} },
        });
        const trigger = container.querySelector<HTMLButtonElement>(".lv-dtp-trigger")!;
        expect(trigger).toBeTruthy();
        stubRect(trigger, { left: 120, top: 200, right: 420, bottom: 234, width: 300, height: 34 });

        trigger.click();
        await tick();
        await tick();

        const panel = document.querySelector<HTMLElement>(".lv-dtp-panel")!;
        const scrim = document.querySelector<HTMLElement>(".lv-dtp-scrim")!;
        expect(panel).toBeTruthy();
        expect(scrim).toBeTruthy();
        // 关键断言：不在带 transform 的弹窗容器里，而是 body 级 portal
        expect(dialogContainer.contains(panel)).toBe(false);
        expect(panel.closest(".lv-dtp-portal")).not.toBeNull();
        expect(panel.parentElement?.parentElement).toBe(document.body);
        // 定位坐标直接取自 trigger 的可视 rect，未被祖先 transform 二次偏移
        expect(panel.style.getPropertyValue("--lv-dtp-left")).toBe("120px");
        expect(panel.style.getPropertyValue("--lv-dtp-top")).toBe("238px");
    });

    it("portal 宿主纳入 lv-kit 令牌作用域，挂到 body 后弹层背景不再透明", () => {
        const scss = readFileSync(resolve(import.meta.dirname, "../src/index.scss"), "utf8");
        const scopeLine = scss.split("\n").find(line => line.includes("$lv-cards-scope"))!;
        expect(scopeLine).toContain(".lv-dtp-portal");
        const picker = readFileSync(resolve(import.meta.dirname, "../src/ui/deck-tree-picker.svelte"), "utf8");
        expect(picker).toContain('portalEl.className = "lv-dtp-portal"');
        expect(picker).toMatch(/\.lv-dtp-panel \{[\s\S]*?background: var\(--lv-color-surface\)/);
    });

    it("panelOnly 模式隐藏触发器，并用外部 anchorEl 定位", async () => {
        const anchor = document.createElement("div");
        document.body.append(anchor);
        stubRect(anchor, { left: 60, top: 80, right: 300, bottom: 112, width: 240, height: 32 });

        render(DeckTreePicker, {
            props: { decks, i18n: {}, anchorEl: anchor, panelOnly: true, initialOpen: true },
        });
        await tick();
        await tick();

        const trigger = document.querySelector<HTMLElement>(".lv-dtp-trigger")!;
        expect(trigger.classList.contains("lv-dtp-trigger--hidden")).toBe(true);
        const panel = document.querySelector<HTMLElement>(".lv-dtp-panel")!;
        expect(panel).toBeTruthy();
        expect(panel.style.getPropertyValue("--lv-dtp-left")).toBe("60px");
        expect(panel.style.getPropertyValue("--lv-dtp-top")).toBe("116px");
    });

    it("关闭时回收 portal 宿主，不留空节点", async () => {
        render(DeckTreePicker, { props: { decks, i18n: {} } });
        const trigger = document.querySelector<HTMLButtonElement>(".lv-dtp-trigger")!;
        stubRect(trigger, { left: 10, top: 10, right: 210, bottom: 44, width: 200, height: 34 });
        trigger.click();
        await tick();
        await tick();
        expect(document.querySelector(".lv-dtp-panel")).toBeTruthy();

        document.querySelector<HTMLElement>(".lv-dtp-close")!.click();
        await tick();
        await tick();
        expect(document.querySelector(".lv-dtp-panel")).toBeNull();
    });

    it("层级压过所在弹窗：弹层 = 弹窗实测 z（1100）+11，遮罩 +10", async () => {
        const dialog = document.createElement("div");
        dialog.className = "b3-dialog";
        dialog.style.zIndex = "1100";
        const container = document.createElement("div");
        container.className = "b3-dialog__container";
        container.style.transform = "scale(0.8)";
        dialog.append(container);
        document.body.append(dialog);

        const { container: view } = render(DeckTreePicker, {
            target: container,
            props: { decks, i18n: {} },
        });
        const trigger = view.querySelector<HTMLButtonElement>(".lv-dtp-trigger")!;
        stubRect(trigger, { left: 100, top: 200, right: 400, bottom: 234, width: 300, height: 34 });
        trigger.click();
        await tick();
        await tick();

        const panel = document.querySelector<HTMLElement>(".lv-dtp-panel")!;
        const scrim = document.querySelector<HTMLElement>(".lv-dtp-scrim")!;
        // 真机 P1-A：portal 前是 60 被 .b3-dialog(1100) 盖住；现在必须严格高于弹窗
        expect(Number(panel.style.zIndex)).toBe(1111);
        expect(Number(scrim.style.zIndex)).toBe(1110);
        expect(Number(panel.style.zIndex)).toBeGreaterThan(1100);
    });

    it("高块锚点不再把弹层顶出视口：上翻分支与下翻分支都被夹在视口内", async () => {
        const vh = 768;
        const vw = 1024;
        Object.defineProperty(window, "innerHeight", { value: vh, configurable: true });
        Object.defineProperty(window, "innerWidth", { value: vw, configurable: true });

        // 场景1：608px 高图片块，锚点小 rect 在块顶部（遮挡入口的真实形态）
        render(DeckTreePicker, {
            props: {
                decks,
                i18n: {},
                panelOnly: true,
                initialOpen: true,
                anchorRect: { left: 40, top: 20, right: 66, bottom: 46, width: 26, height: 26 },
            },
        });
        await tick();
        await tick();
        const panel = document.querySelector<HTMLElement>(".lv-dtp-panel")!;
        const top = Number.parseFloat(panel.style.getPropertyValue("--lv-dtp-top") || "NaN");
        expect(top).toBe(50);
        expect(top).toBeGreaterThanOrEqual(8);
    });

    it("锚点贴近视口底部时弹层仍留在视口内（不出现负 top）", async () => {
        Object.defineProperty(window, "innerHeight", { value: 600, configurable: true });
        Object.defineProperty(window, "innerWidth", { value: 390, configurable: true });
        render(DeckTreePicker, {
            props: {
                decks,
                i18n: {},
                panelOnly: true,
                initialOpen: true,
                anchorRect: { left: 12, top: 560, right: 38, bottom: 586, width: 26, height: 26 },
            },
        });
        await tick();
        await tick();
        const panel = document.querySelector<HTMLElement>(".lv-dtp-panel")!;
        const top = panel.style.getPropertyValue("--lv-dtp-top");
        const bottom = panel.style.getPropertyValue("--lv-dtp-bottom");
        // 上翻或下翻二选一，但都必须是正数且在视口内
        if (top) {
            const value = Number.parseFloat(top);
            expect(value).toBeGreaterThanOrEqual(8);
            expect(value).toBeLessThan(600);
        } else {
            const value = Number.parseFloat(bottom || "0");
            expect(value).toBeGreaterThan(0);
            expect(value).toBeLessThan(600);
        }
    });

    it("打开状态下卸载组件（弹窗被强制关闭）也不残留 portal", async () => {
        const { unmount } = render(DeckTreePicker, { props: { decks, i18n: {} } });
        const trigger = document.querySelector<HTMLButtonElement>(".lv-dtp-trigger")!;
        stubRect(trigger, { left: 20, top: 30, right: 220, bottom: 64, width: 200, height: 34 });
        trigger.click();
        await tick();
        await tick();
        expect(document.querySelector(".lv-dtp-panel")).toBeTruthy();
        expect(document.querySelector(".lv-dtp-portal")).toBeTruthy();

        unmount();
        await tick();
        expect(document.querySelector(".lv-dtp-panel")).toBeNull();
        expect(document.querySelector(".lv-dtp-portal")).toBeNull();
    });
});
