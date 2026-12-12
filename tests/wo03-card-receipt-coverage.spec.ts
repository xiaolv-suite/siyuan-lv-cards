/**
 * WO-03：全链路 8 秒回执覆盖（源码级契约）。
 * 钉住 6 类遗漏入口全部走同一个 showCardReceipt，且「卡片挂在用户现成块」的入口严格 deleteBlockOnUndo:false。
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const editorSrc = readFileSync(resolve(import.meta.dirname, "../src/bootstrap/editor-qa-init.ts"), "utf8");
const dialogSrc = readFileSync(resolve(import.meta.dirname, "../src/bootstrap/dialog-actions.ts"), "utf8");
const wizardSrc = readFileSync(resolve(import.meta.dirname, "../src/ui/ai-wizard.svelte"), "utf8");

function calls(source: string, pattern: RegExp): number {
    return (source.match(pattern) ?? []).length;
}

describe("WO-03 全链路制卡回执", () => {
    it("编辑器侧 6 类入口全部接入统一回执（Alt+Q 单/多块、挖空、遮挡、超级块、合并）", () => {
        // 1 个定义 + >= 11 个调用点（单块 Alt+Q / 多块合并 / 挖空 3 / 遮挡 1 / 超级块 4 / 场景 C 1）
        expect(calls(editorSrc, /showCreatedCardReceipt\(/g)).toBeGreaterThanOrEqual(12);
        // 原地已有块必须严格禁止撤销删块
        const falseFlags = calls(editorSrc, /showCreatedCardReceipt\([^)]*deleteBlockOnUndo:\s*false/g);
        expect(falseFlags).toBeGreaterThanOrEqual(11);
        expect(editorSrc).not.toMatch(/showCreatedCardReceipt\([^)]*deleteBlockOnUndo:\s*true/);
    });

    it("AI 批量制卡两条路径（问答 onCreate + 自动卡型 commitTypedCards）都回传真实块并挂回执", () => {
        expect(dialogSrc).toContain("LV_EVENTS.cardsCreated");
        expect(dialogSrc).toContain("showCardReceipt(plugin, {");
        expect(dialogSrc).toContain("onCardsCreated");
        expect(wizardSrc).toContain("onCardsCreated?.(createdBlockIDs, deckID)");
    });

    it("回执支持 blockIDs 批量，且撤销会遍历全部块", () => {
        expect(dialogSrc).toContain("blockIDs?: string[]");
        expect(dialogSrc).toContain("function receiptBlockIDs");
        expect(dialogSrc).toContain("for (const blockID of blockIDs)");
    });
});
