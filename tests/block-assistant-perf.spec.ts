import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { lvBlockAssistant } from "../src/libs/notice";
import { isCardEditorBlock } from "../src/core/editor-qa-service";

describe("block-assistant-perf 唯一块助手扫描缓存与性能门禁", () => {
    beforeEach(() => {
        document.body.innerHTML = "";
        lvBlockAssistant.setEnabled(true);
    });

    afterEach(() => {
        lvBlockAssistant.setEnabled(false);
        document.querySelectorAll(".lv-bam, #lv-shared-block-capsule").forEach(el => el.remove());
        vi.restoreAllMocks();
    });

    it("scanPlugins 使用有界 TTL 缓存，连续调用不重复触发插件全量扫描", () => {
        lvBlockAssistant.scanPlugins(true);
        const s1 = lvBlockAssistant.getScanCacheStatus();
        for (let i = 0; i < 20; i++) {
            lvBlockAssistant.scanPlugins(false);
        }
        const s2 = lvBlockAssistant.getScanCacheStatus();
        expect(s2.scanCount).toBe(s1.scanCount);
        expect(s2.ttlMs).toBe(5000);
    });

    it("500 个编辑器块判定保持 O(1) 且不产生任何 #lv-cards-floating-pill 残留", () => {
        const wysiwyg = document.createElement("div");
        wysiwyg.className = "protyle-wysiwyg";
        const blocks: HTMLElement[] = [];
        for (let i = 0; i < 500; i++) {
            const blk = document.createElement("div");
            blk.setAttribute("data-node-id", `blk-perf-${i}`);
            if (i % 5 === 0) blk.setAttribute("data-flashcard-source", "true");
            wysiwyg.appendChild(blk);
            blocks.push(blk);
        }
        document.body.appendChild(wysiwyg);

        const t0 = performance.now();
        let cardCount = 0;
        for (const blk of blocks) {
            if (isCardEditorBlock(blk)) cardCount += 1;
        }
        const elapsed = performance.now() - t0;

        expect(cardCount).toBe(100);
        expect(elapsed).toBeLessThan(200);
        expect(document.getElementById("lv-cards-floating-pill")).toBeNull();
    });
});
