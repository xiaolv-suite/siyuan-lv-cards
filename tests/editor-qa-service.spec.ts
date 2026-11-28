import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
    isBlockElementReadOnly,
    isCardEditorBlock,
    isInsidePluginReviewOrPreview,
    isValidEditorBlock,
    refreshFloatingPill,
} from "../src/core/editor-qa-service";
import { lvBlockAssistant } from "../src/libs/notice";

describe("editor-qa-service 闪卡领域判定与唯一块助手桥接", () => {
    beforeEach(() => {
        document.body.innerHTML = "";
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it("源码级红线：已彻底剥离 #lv-cards-floating-pill 与重复 MutationObserver/hover 监听", () => {
        const src = readFileSync(resolve(import.meta.dirname, "../src/core/editor-qa-service.ts"), "utf8");
        expect(src).not.toContain("lv-cards-floating-pill");
        expect(src).not.toContain("MutationObserver");
        expect(src).not.toContain("mouseover");
        expect(src).not.toMatch(/\.protyle-wysiwyg[^.\n]*appendChild/);
    });

    it("isCardEditorBlock 兼容 v3.8 属性与 v3.9 data-flashcard-source='true'，且严格排除 'false'", () => {
        const b1 = document.createElement("div");
        b1.setAttribute("custom-riff-decks", "d1");
        expect(isCardEditorBlock(b1)).toBe(true);

        // SiYuan v3.9 删除/排除态：即使残留 custom-riff-decks，data-flashcard-source="false" 必须判为 false
        b1.setAttribute("data-flashcard-source", "false");
        expect(isCardEditorBlock(b1)).toBe(false);

        const b2 = document.createElement("div");
        b2.setAttribute("data-flashcard-source", "true");
        expect(isCardEditorBlock(b2)).toBe(true);

        const b3 = document.createElement("div");
        b3.setAttribute("custom-lv-question", "什么是间隔重复？");
        expect(isCardEditorBlock(b3)).toBe(true);
    });

    it("isValidEditorBlock 排除文档根节点、标题块与 .lv-review/.lv-cards-dialog 子树", () => {
        const wy = document.createElement("div");
        wy.className = "protyle-wysiwyg";
        const normal = document.createElement("div");
        normal.setAttribute("data-node-id", "n1");
        wy.appendChild(normal);
        document.body.appendChild(wy);
        expect(isValidEditorBlock(normal)).toBe(true);

        const review = document.createElement("div");
        review.className = "lv-review";
        const embedded = document.createElement("div");
        embedded.setAttribute("data-node-id", "e1");
        review.appendChild(embedded);
        document.body.appendChild(review);
        expect(isInsidePluginReviewOrPreview(embedded)).toBe(true);
        expect(isValidEditorBlock(embedded)).toBe(false);
    });

    it("isBlockElementReadOnly 识别只读块，refreshFloatingPill 委托 lvBlockAssistant.refreshCapsule", () => {
        const wy = document.createElement("div");
        wy.className = "protyle-wysiwyg";
        wy.setAttribute("contenteditable", "false");
        const b = document.createElement("div");
        b.setAttribute("data-node-id", "ro-1");
        wy.appendChild(b);
        document.body.appendChild(wy);

        expect(isBlockElementReadOnly(b)).toBe(true);

        const spy = vi.spyOn(lvBlockAssistant, "refreshCapsule").mockImplementation(() => {});
        expect(refreshFloatingPill("ro-1")).toBe(true);
        expect(spy).toHaveBeenCalledWith("ro-1");
    });
});
