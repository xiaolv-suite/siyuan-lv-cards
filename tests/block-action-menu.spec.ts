import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { waitFor } from "@testing-library/svelte";
import { lvBlockAssistant } from "../src/libs/notice";
import { lvSurfaceStack } from "../src/libs/lv-notice-kit";

describe("block-action-menu 共享唯一底座 .lv-bam 菜单 UI 契约", () => {
    beforeEach(() => {
        document.body.innerHTML = "";
        lvBlockAssistant.setEnabled(true);
        Object.defineProperty(window, "innerWidth", { value: 1280, configurable: true });
        Object.defineProperty(window, "innerHeight", { value: 800, configurable: true });
        Object.defineProperty(window, "siyuan", {
            configurable: true,
            value: { languages: { cancel: "取消" } },
        });
    });

    afterEach(() => {
        lvBlockAssistant.setEnabled(false);
        document.querySelectorAll(".lv-bam, .lv-bam-mobile-mask, #lv-shared-block-capsule").forEach(el => el.remove());
        while (lvSurfaceStack.top()) {
            lvSurfaceStack.pop(lvSurfaceStack.top()!.id);
        }
        vi.restoreAllMocks();
    });

    it("openMenu 挂载共享纯 --b3-* .lv-bam 菜单至 document.body，且 Esc 栈正常收起", async () => {
        const leaderDispose = lvBlockAssistant.ensureLeader("siyuan-lv-cards");
        const block = document.createElement("div");
        block.setAttribute("data-node-id", "blk-menu-1");
        block.setAttribute("data-type", "NodeParagraph");
        block.textContent = "测试段落";
        block.getBoundingClientRect = () => ({ top: 100, bottom: 130, left: 80, right: 500, width: 420, height: 30, x: 80, y: 100, toJSON: () => ({}) } as DOMRect);
        document.body.appendChild(block);

        lvBlockAssistant.openMenu("blk-menu-1", block);
        await waitFor(() => {
            const menu = document.querySelector(".lv-bam") as HTMLElement | null;
            expect(menu).toBeTruthy();
            expect(menu?.parentElement).toBe(document.body);
            expect(menu?.getAttribute("data-block-id")).toBe("blk-menu-1");
        });

        expect(document.getElementById("lv-cards-floating-pill")).toBeNull();

        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
        await waitFor(() => {
            expect(document.querySelector(".lv-bam")).toBeNull();
        });
        leaderDispose();
    });

    it("总开关关闭时 openMenu 绝不渲染 .lv-bam", () => {
        const leaderDispose = lvBlockAssistant.ensureLeader("siyuan-lv-cards");
        lvBlockAssistant.setEnabled(false);
        const anchor = document.createElement("button");
        document.body.appendChild(anchor);
        lvBlockAssistant.openMenu("blk-off", anchor);
        expect(document.querySelector(".lv-bam")).toBeNull();
        leaderDispose();
    });
});
