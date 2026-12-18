import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(__dirname, "..");
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");

describe("Q-01 小驴闪卡层级令牌统一", () => {
    it("弹窗根用 --lv-z-modal(1300)，确认框固定在 --lv-z-confirm(1350)", () => {
        const scss = read("src/index.scss");
        expect(scss).toMatch(/\.b3-dialog\.lv-cards-dialog\s*\{\s*z-index:\s*var\(--lv-z-modal,\s*1300\) !important;/);
        expect(scss).toMatch(/\.b3-dialog\.lv-cards-dialog\.lv-confirm-dialog\s*\{\s*z-index:\s*var\(--lv-z-confirm,\s*1350\) !important;/);
        expect(scss).not.toMatch(/\.b3-dialog\.lv-cards-dialog\s*\{\s*z-index:\s*1100\s*!important;/);
        expect(scss).not.toMatch(/\.lv-confirm-dialog\s*\{\s*z-index:\s*1350\s*!important;/);
        const modalZ = Number(scss.match(/\.b3-dialog\.lv-cards-dialog\s*\{[\s\S]{0,200}?var\(--lv-z-modal,\s*(\d+)\)/)?.[1] ?? 0);
        const confirmZ = Number(scss.match(/\.lv-confirm-dialog\s*\{[\s\S]{0,120}?var\(--lv-z-confirm,\s*(\d+)\)/)?.[1] ?? 0);
        expect(modalZ).toBe(1300);
        expect(confirmZ).toBe(1350);
        expect(modalZ).toBeLessThan(confirmZ);
    });

    it("瞬态拖拽 ghost 不再使用 9999；撤销条与文档浮动条/商店抽屉收敛到令牌", () => {
        const manager = read("src/ui/manager.svelte");
        expect(manager).not.toContain('zIndex: "9999"');
        expect(manager).toMatch(/zIndex:\s*"0"/);
        expect(manager).toMatch(/\.lv-undo-toast\s*\{[\s\S]{0,600}?z-index:\s*var\(--lv-z-pop,\s*1000\);/);

        const studio = read("src/ui/marketplace-studio.svelte");
        expect(studio).toMatch(/\.lv-cart-drawer-mask\s*\{[\s\S]{0,600}?z-index:\s*var\(--lv-z-sheet,\s*1080\);/);
        expect(studio).toMatch(/\.lv-cart-drawer\s*\{[\s\S]{0,600}?z-index:\s*calc\(var\(--lv-z-sheet,\s*1080\) \+ 1\);/);

        const canvas = read("src/ui/review/ReviewDocumentCanvas.svelte");
        expect(canvas).toMatch(/\.lv-doc-floating-bar\s*\{[\s\S]{0,600}?z-index:\s*var\(--lv-z-float,\s*960\);/);
        expect(canvas).not.toMatch(/\.lv-doc-floating-bar\s*\{[\s\S]{0,600}?z-index:\s*980;/);
    });
});
