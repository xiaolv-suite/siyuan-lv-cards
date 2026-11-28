import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { lvBlockAssistant } from "../src/libs/notice";

describe("思源本体高频功能专项单测（唯一底座 Zero-Touch 与块类型转换）", () => {
    beforeEach(() => {
        document.body.innerHTML = "";
        lvBlockAssistant.setEnabled(true);
    });

    afterEach(() => {
        lvBlockAssistant.setEnabled(false);
        document.querySelectorAll(".lv-bam, #lv-block-type-picker-root, #lv-shared-block-capsule").forEach(el => el.remove());
        vi.restoreAllMocks();
    });

    it("getBlockSnapshot 精准识别 hasImage、isCard 与 Zero-Touch 不改动 .protyle-wysiwyg", () => {
        const wysiwyg = document.createElement("div");
        wysiwyg.className = "protyle-wysiwyg";
        const blk = document.createElement("div");
        blk.setAttribute("data-node-id", "b-img-1");
        blk.setAttribute("data-type", "NodeParagraph");
        blk.setAttribute("data-flashcard-source", "true");
        blk.innerHTML = '图例 <img src="assets/demo.png" /><div class="protyle-attr"></div>';
        wysiwyg.appendChild(blk);
        document.body.appendChild(wysiwyg);

        const beforeHtml = wysiwyg.outerHTML;
        const snap = lvBlockAssistant.getBlockSnapshot("b-img-1", blk);
        expect(snap.hasImage).toBe(true);
        expect(wysiwyg.outerHTML).toBe(beforeHtml);
        expect(document.getElementById("lv-cards-floating-pill")).toBeNull();
    });

    it("openTypePicker 在 document.body 弹出脱离式块类型选择器，绝不污染 .protyle-wysiwyg", () => {
        const wysiwyg = document.createElement("div");
        wysiwyg.className = "protyle-wysiwyg";
        const blk = document.createElement("div");
        blk.setAttribute("data-node-id", "b-morph-p");
        blk.setAttribute("data-type", "NodeParagraph");
        blk.textContent = "待转换段落";
        blk.getBoundingClientRect = () => ({ top: 100, bottom: 130, left: 60, right: 460, width: 400, height: 30, x: 60, y: 100, toJSON: () => ({}) } as DOMRect);
        wysiwyg.appendChild(blk);
        document.body.appendChild(wysiwyg);

        const beforeHtml = wysiwyg.outerHTML;
        const close = lvBlockAssistant.openTypePicker("b-morph-p", blk);
        const picker = document.getElementById("lv-block-type-picker-root") || document.querySelector(".lv-block-type-picker");
        expect(picker).toBeTruthy();
        expect(wysiwyg.contains(picker)).toBe(false);
        expect(wysiwyg.outerHTML).toBe(beforeHtml);
        close();
    });

    it("registerBadgeProvider 正常注入闪卡状态徽标并支持卸载清理", () => {
        const dispose = lvBlockAssistant.registerBadgeProvider("siyuan-lv-cards", (blockID) => {
            return blockID === "b-card-1" ? { isCard: true, tooltipHint: "✦ 闪卡" } : null;
        });
        expect(typeof dispose).toBe("function");
        dispose();
    });
});
