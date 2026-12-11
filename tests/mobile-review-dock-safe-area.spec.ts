import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const read = (file: string) => readFileSync(resolve(import.meta.dirname, "..", file), "utf8");

describe("移动端复习评分栏安全区", () => {
    it("390 宽固定评分栏整体上移宿住状态栏高度，并保留底部安全区", () => {
        const review = read("src/ui/review.svelte");
        const mobileBlock = review.slice(review.indexOf("--lv-host-statusbar-h: 28px"));
        expect(mobileBlock.length).toBeGreaterThan(0);
        expect(mobileBlock).toMatch(/bottom:\s*calc\(\s*var\(--lv-keyboard-inset,\s*0px\)\s*\+\s*var\(--lv-host-statusbar-h,\s*0px\)\s*\+\s*6px\s*\)/);
        expect(mobileBlock).toMatch(/padding:[^;]*env\(safe-area-inset-bottom/);
    });
});
