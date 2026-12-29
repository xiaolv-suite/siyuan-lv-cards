import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { allTypeSampleCards } from "@/core/sample-cards";

const root = path.resolve(__dirname, "..");
const read = (relative: string) => readFileSync(path.join(root, relative), "utf8");

describe("WO-09 P1 修复：原生 bury 载荷字段与示例卡数量文案", () => {
    it("「今天不学」的原生 bury 使用内核实收字段 buriedUntil + reason", () => {
        const source = read("src/ui/review.svelte") + "\n" + read("src/ui/review/hooks/use-review-v2-actions.ts");

        // 内核 3.9 实测：buryUntil/buryReason 不会被识别，必须用 buriedUntil + reason
        const payload = source.match(/manageV2CardsSafe\("bury", \[card\.cardID\], \{([\s\S]*?)\}\);/);
        expect(payload).toBeTruthy();
        // 去掉行内注释后再断言，避免注释里提到的旧字段名造成误判
        const body = payload![1]
            .split("\n")
            .filter(line => !line.trim().startsWith("//"))
            .join("\n");
        expect(body).toContain("buriedUntil: endOfDay.getTime()");
        expect(body).toContain('reason: "suspend-today"');
        expect(body).not.toMatch(/buryUntil\b/);
        expect(body).not.toMatch(/buryReason\b/);
        expect(source).not.toMatch(/buryUntil:/);
        expect(source).not.toMatch(/buryReason:/);
    });

    it("示例卡数量不写死：一律取 allTypeSampleCards().length（当前 24 张）", () => {
        expect(allTypeSampleCards().length).toBe(24);

        const review = read("src/ui/review.svelte");
        const dashboard = read("src/ui/review/ReviewReadyDashboard.svelte");

        // 两处历史文案都不得再出现写死的「13 张」
        expect(review).not.toContain("13 张");
        expect(dashboard).not.toContain("13 张");

        expect(review).toContain('tx("c1254_cards_0138", "已为您生成 ${n} 张全类型内置示例闪卡 ✓", { n: allTypeSampleCards().length })');
        expect(dashboard).toContain("一键生成内置示例闪卡（${allTypeSampleCards().length} 张）");
    });
});
