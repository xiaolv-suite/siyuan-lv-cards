/**
 * 闪卡-22 回归：
 *   1) 全仓 src（scss/svelte/css）不再有字面量 <12px 的 font-size（54 处清零）；
 *   2) 制卡工作台（StudioWorkbench + QuickCard）在 ≤680px / 粗指针下所有可点控件 ≥44×44，
 *      44px 触控约束带 !important 防宿主 .b3-button 覆盖；桌面细指针紧凑规则不改；
 *   3) 桌面侧栏字号抬到 12px 后保持 nowrap + ellipsis，不换行不撑宽。
 */
import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const read = (rel: string) => readFileSync(resolve(root, rel), "utf8").replace(/\r\n/g, "\n");

function walk(dir: string, out: string[] = []): string[] {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
        const p = resolve(dir, ent.name);
        if (ent.isDirectory()) walk(p, out);
        else if (/\.(scss|svelte|css)$/.test(ent.name)) out.push(p);
    }
    return out;
}

describe("闪卡-22 · 制卡工作台粗指针 44px 命中区 + 全仓 <12px 字号清零", () => {
    it("全仓 src 源码字面量 font-size <12px 归零", () => {
        const hits: string[] = [];
        for (const file of walk(resolve(root, "src"))) {
            const text = readFileSync(file, "utf8");
            for (const m of text.matchAll(/font-size\s*:\s*(\d+(?:\.\d+)?)px/g)) {
                if (parseFloat(m[1]) < 12) hits.push(`${file.slice(root.length + 1)}: ${m[0]}`);
            }
        }
        expect(hits).toEqual([]);
    });

    it("QuickCard 窄屏/粗指针块覆盖工作台全部可点控件 ≥44×44，且不压桌面细指针", () => {
        const quick = read("src/ui/quick-card.svelte");
        const idx = quick.indexOf("@media (max-width: 680px), (pointer: coarse)");
        expect(idx).toBeGreaterThan(-1);
        const block = quick.slice(idx);
        expect(block).toMatch(/\.b3-button,\s*button\s*\{\s*min-height:\s*44px !important;\s*min-width:\s*44px !important;\s*\}/);
        expect(block).toMatch(/\.lv-qc-template button\s*\{[\s\S]*?min-height:\s*44px;/);
        expect(block).toMatch(/\.lv-qc-new,\s*input\.b3-text-field\s*\{\s*min-height:\s*44px;\s*\}/);
        expect(block).toMatch(/\.lv-qc-source-search-close,\s*\.lv-qc-source-clear\s*\{[\s\S]*?width:\s*44px;[\s\S]*?height:\s*44px;/);
        expect(block).toMatch(/\.lv-qc-doc-checkbox \.lv-check,\s*\.lv-qc-bidi-toggle \.lv-check\s*\{[\s\S]*?width:\s*44px;[\s\S]*?height:\s*44px;[\s\S]*?min-width:\s*44px;[\s\S]*?min-height:\s*44px;/);
        expect(block).toMatch(/\.lv-qc-actions \.b3-button--cancel\s*\{\s*min-width:\s*60px !important;\s*\}/);
        // 桌面（1440 细指针）不命中该媒体查询块：块外仍保留原 32/40px 紧凑基线
        expect(quick.slice(0, idx)).toMatch(/\.lv-qc-source-clear,[\s\S]*?width:\s*32px;\s*height:\s*32px;/);
    });

    it("StudioWorkbench ≤680 media/container 与粗指针按钮 44px（原 32px 已升级）", () => {
        const studio = read("src/ui/studio-workbench.svelte");
        const mediaIdx = studio.indexOf("@media (max-width: 680px)");
        const containerIdx = studio.indexOf("@container lv-studio (max-width: 680px)");
        const coarseIdx = studio.indexOf("@media (pointer: coarse)");
        expect(mediaIdx).toBeGreaterThan(-1);
        expect(containerIdx).toBeGreaterThan(mediaIdx);
        expect(coarseIdx).toBeGreaterThan(containerIdx);
        const mediaBlock = studio.slice(mediaIdx, containerIdx);
        const containerBlock = studio.slice(containerIdx, coarseIdx);
        for (const block of [mediaBlock, containerBlock]) {
            expect(block).not.toContain("min-height: 32px");
            expect(block).toMatch(/\.lv-studio-modes \.b3-button\s*\{\s*min-height:\s*44px !important;\s*min-width:\s*44px !important;/);
            expect(block).toMatch(/\.lv-studio-tools \.b3-button\s*\{\s*min-height:\s*44px !important;\s*min-width:\s*44px !important;/);
            expect(block).toMatch(/\.lv-studio-replace button\s*\{[^}]*min-height:\s*44px !important;\s*min-width:\s*44px !important;\s*\}/);
            expect(block).toMatch(/\.lv-studio-ai-notice \.b3-button\s*\{\s*min-height:\s*44px !important;\s*min-width:\s*44px !important;\s*\}/);
        }
        expect(studio.slice(coarseIdx)).toMatch(/\.lv-studio \.b3-button\s*\{\s*min-height:\s*44px;\s*min-width:\s*44px;\s*\}/);
    });

    it("AI 制卡向导（工作台 AI 模式）按钮/下拉/步骤节点在粗指针与窄屏下均 ≥44px", () => {
        const ai = read("src/ui/ai-wizard.svelte");
        const idx = ai.indexOf("@media (max-width: 680px), (pointer: coarse)");
        expect(idx).toBeGreaterThan(-1);
        const block = ai.slice(idx);
        expect(block).toMatch(/\.lv-aiwiz\s*\{[\s\S]*?button,\s*\.b3-button\s*\{\s*min-height:\s*44px !important;\s*min-width:\s*44px !important;\s*\}/);
        expect(block).toMatch(/select\.b3-select,\s*input\.b3-text-field\s*\{\s*min-height:\s*44px !important;\s*\}/);
        const steps = read("src/ui/kit/LvSteps.svelte");
        expect(steps).toMatch(/@media \(max-width: 680px\), \(pointer: coarse\) \{[\s\S]*?\.lv-step\s*\{\s*min-height:\s*44px;\s*min-width:\s*44px;\s*\}/);
    });

    it("桌面侧栏字号不再 <12px 且抬字号后用 nowrap+ellipsis 防换行溢出", () => {
        const hub = read("src/ui/hub.svelte");
        expect(hub).not.toMatch(/\.lv-r54-sidebar-text\s*\{\s*font-size:\s*(?:9|10|11(?:\.\d+)?)px/);
        expect(hub).toMatch(/\.lv-r54-sidebar-text\s*\{[^}]*font-size:\s*12px;[^}]*white-space:\s*nowrap;[^}]*text-overflow:\s*ellipsis;/);
        expect(hub).toMatch(/\.lv-r54-more-entry\s*\{[\s\S]*?font-size:\s*12px;/);
        expect(hub).toMatch(/\.lv-r54-more-unpin-all\s*\{[\s\S]*?font-size:\s*12px;/);
    });
});
