import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import zh from "../public/i18n/zh-CN.json";
import en from "../public/i18n/en.json";

const ROOT = resolve(import.meta.dirname, "..");
const read = (rel: string) => readFileSync(resolve(ROOT, rel), "utf8");

describe("V3 Neon 单仓走查 P1/P2 修复回归", () => {
    it("P1-1: dashboard.svelte 沉睡知识扫描 SQL 使用 GLOB 代替在 SiYuan 3.8.12 失效的 LIKE '%==%=='", () => {
        const dash = read("src/ui/dashboard.svelte");
        expect(dash).not.toContain("markdown LIKE '%==%=='");
        expect(dash).toContain("markdown GLOB '*==*==*'");
    });

    it("P1-2: deck-manager.svelte .lv-deck-manager 显式 overflow: visible 且支持底部向上翻转防菜单裁切", () => {
        const dm = read("src/ui/deck-manager.svelte");
        expect(dm).toMatch(/\.lv-deck-manager\s*\{[\s\S]*?overflow:\s*visible;/);
        expect(dm).toContain("lv-dm-more-menu--up");
        expect(dm).toContain("moreMenuFlipUp");
    });

    it("P2-1: manager.svelte 与双语文案已同步全库检索口径，不再提示仅作用于当前页", () => {
        const mgr = read("src/ui/manager.svelte");
        expect(mgr).not.toContain("当前页无匹配项，筛选仅作用于已加载页");
        expect(zh.manager.filterPlaceholder).not.toContain("当前页");
        expect(en.manager.filterPlaceholder).not.toContain("this page");
        expect(zh.manager.filterEmptyCurrentPage).not.toContain("已加载的这一页");
        expect(en.manager.filterEmptyCurrentPage).not.toContain("only to the loaded page");
    });

    it("P2-2: check-i18n 缺失的 10 个双语键（含 Wave 1 4 键与历史 6 键）在 zh-CN/en 均已补齐", () => {
        const pairs: Array<[unknown, unknown]> = [
            [zh.manager.statusSuspended, en.manager.statusSuspended],
            [zh.manager.batchSuspend, en.manager.batchSuspend],
            [zh.manager.batchUnsuspend, en.manager.batchUnsuspend],
            [zh.settings.v2StatusLabel, en.settings.v2StatusLabel],
            [zh.settings.storageFileCol, en.settings.storageFileCol],
            [zh.challenge.stopTitle, en.challenge.stopTitle],
            [zh.occlusion.clearTitle, en.occlusion.clearTitle],
            [zh.occlusion.removeTitle, en.occlusion.removeTitle],
            [zh.occlusion.discardTitle, en.occlusion.discardTitle],
            [zh.pairing.exitTitle, en.pairing.exitTitle],
        ];
        for (const [z, e] of pairs) {
            expect(typeof z).toBe("string");
            expect(typeof e).toBe("string");
            expect((z as string).trim().length).toBeGreaterThan(0);
            expect((e as string).trim().length).toBeGreaterThan(0);
        }
    });

    it("P2-3: marketplace-studio 作者/协议元信息与 quick-card 弹窗模板栏允许安全换行防裁切", () => {
        const market = read("src/ui/marketplace-studio.svelte");
        expect(market).toMatch(/\.lv-deck-meta-info\s*\{[\s\S]*?flex-wrap:\s*wrap;/);
        expect(market).toMatch(/\.lv-deck-license\s*\{[\s\S]*?white-space:\s*nowrap;/);

        const qc = read("src/ui/quick-card.svelte");
        expect(qc).toMatch(/@container\s+lv-quickcard\s*\(min-width:\s*481px\)\s*and\s*\(max-width:\s*780px\)\s*\{[\s\S]*?flex-wrap:\s*wrap;/);
    });

    it("AX-8: ReviewDocumentCanvas.svelte 不再直接从 'siyuan' 导入 Protyle，统一经 src/api/siyuan 收口", () => {
        const canvas = read("src/ui/review/ReviewDocumentCanvas.svelte");
        expect(canvas).not.toMatch(/from\s+["']siyuan["']/);
        expect(canvas).toContain("createSiYuanProtyle");
        const apiSiyuan = read("src/api/siyuan.ts");
        expect(apiSiyuan).toContain("export function createSiYuanProtyle");
    });
});
