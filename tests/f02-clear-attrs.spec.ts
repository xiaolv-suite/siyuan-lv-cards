/**
 * F-02 清键规范：撤销屏蔽 / 取消隐藏（恢复）/ 清答案统一传 null。
 * 行为等价（内核 null 与 "" 均删除键），但不留空值死键，与生态约定一致。
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const read = (rel: string) => readFileSync(resolve(import.meta.dirname, "..", rel), "utf8");

describe("F-02 清键统一 null", () => {
    it("review.svelte 撤销屏蔽改传 null", () => {
        const src = read("src/ui/review.svelte");
        expect(src).toMatch(/setBlockAttrs\(snap\.dismissedBlockID,\s*\{\s*\[ATTR_LV_DISMISSED\]:\s*null\s*\}\)/);
        expect(src).not.toMatch(/\[ATTR_LV_DISMISSED\]:\s*""/);
    });

    it("manager.svelte 取消隐藏/恢复卡片改传 null，且类型允许 null", () => {
        const src = read("src/ui/manager.svelte");
        expect(src).toMatch(/setAttrsFn\(id,\s*\{\s*"custom-lv-dismissed":\s*null\s*\}\)/);
        expect(src).not.toMatch(/"custom-lv-dismissed":\s*""/);
        expect(src).toMatch(/Record<string,\s*string \| null>/);
    });

    it("editor-qa-init.ts 清答案属性改传 null（不再混用空串）", () => {
        const src = read("src/bootstrap/editor-qa-init.ts");
        expect(src).toMatch(/\.\.\.\(newA \? \{\} : \{\s*"custom-riff-answer":\s*null,\s*"custom-lv-answer":\s*null,\s*"custom-card-answer":\s*null,\s*\}\)/);
        expect(src).not.toMatch(/"custom-riff-answer":\s*""/);
        expect(src).not.toMatch(/"custom-lv-answer":\s*""/);
    });
});
