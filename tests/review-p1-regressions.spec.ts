import { describe, expect, it } from "vitest";
import { readFileSync } from "fs";
import { resolve } from "path";

const read = (rel: string) => readFileSync(resolve(import.meta.dirname, "..", rel), "utf8");

describe("闪卡 P1 回归契约（S1/S3）", () => {
    it("S1：文档温故面板提到 current 分支之外，且入口有懒加载待处理意图", () => {
        const review = read("src/ui/review.svelte");
        expect(review).toContain("{:else if isDocumentReview && currentDocReviewItem}");
        expect(review).toContain("consumeDocReviewIntent()");
        const dashboard = read("src/ui/dashboard.svelte");
        expect(dashboard).toContain("requestDocReview()");
    });

    it("S3：评分手势带阻止重复撤销，根容器忽略手势带目标，undo 有重入锁", () => {
        const review = read("src/ui/review.svelte");
        expect(review).toContain('closest(".lv-actions-dock-band")');
        expect(review).toContain("let undoBusy = false;");
        expect(review).toContain("if (undoBusy || submitting");
        const bar = read("src/ui/review/ReviewRatingBar.svelte");
        expect(bar).toContain("e.stopPropagation();");
    });
});
