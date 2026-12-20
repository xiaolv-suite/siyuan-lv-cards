/**
 * topic#150 LV-B-10 + LV-A-01：评分回执 unknown 后按卡锁定评分条，刷新队列核对后解锁；正常评分不回归。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "@testing-library/svelte";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import ReviewRatingBar from "@/ui/review/ReviewRatingBar.svelte";
import { isReceiptUnknownLocked, resolveUnknownReceiptCardIDAfterRefresh } from "@/core/review-rate-lock";

const read = (rel: string) => readFileSync(resolve(import.meta.dirname, "..", rel), "utf8").replace(/\r\n/g, "\n");

const t = {
    review: {
        showAnswer: "显示答案",
        againBtn: "重来",
        hard: "困难",
        good: "良好",
        easy: "简单",
        unknown: "重来",
        vague: "模糊",
        know: "认识",
        ratingAriaLabel: "评分操作区",
        revealAnswerAria: "显示答案",
    },
};

describe("topic#150 LV-B-10 / LV-A-01 · unknown 评分回执锁", () => {
    afterEach(() => {
        cleanup();
        vi.restoreAllMocks();
    });

    it("锁状态仅命中同一张卡；清空/换卡后解除；刷新队列失败保持 unknown 锁、成功才清空", () => {
        expect(isReceiptUnknownLocked("card-1", "card-1")).toBe(true);
        expect(isReceiptUnknownLocked("card-1", "card-2")).toBe(false);
        expect(isReceiptUnknownLocked("", "card-1")).toBe(false);
        expect(isReceiptUnknownLocked("card-1", "")).toBe(false);
        expect(resolveUnknownReceiptCardIDAfterRefresh("card-1", false), "刷新失败不得解锁").toBe("card-1");
        expect(resolveUnknownReceiptCardIDAfterRefresh("card-1", true), "刷新成功才解锁").toBe("");
    });

    it("ReviewRatingBar 在 receiptUnknown 时禁用全部评分按钮且点击不触发 onRate；解锁后恢复正常", async () => {
        const onRate = vi.fn();
        const base = {
            showAnswer: true,
            faceReady: true,
            ratingStyle: "four" as const,
            ratingKeyScheme: "both" as const,
            suggestedRating: null,
            actionBusy: false,
            canUndo: false,
            t,
            onRevealAnswer: vi.fn(),
            onRate,
        };
        const locked = render(ReviewRatingBar, { props: { ...base, receiptUnknown: true } });
        const lockedBtns = [...locked.container.querySelectorAll<HTMLButtonElement>(".lv-btn-rate")];
        expect(lockedBtns.length).toBe(4);
        for (const b of lockedBtns) expect(b.disabled).toBe(true);
        await lockedBtns[0].click();
        expect(onRate).not.toHaveBeenCalled();
        cleanup();

        const open = render(ReviewRatingBar, { props: { ...base, receiptUnknown: false } });
        const openBtns = [...open.container.querySelectorAll<HTMLButtonElement>(".lv-btn-rate")];
        expect(openBtns.length).toBe(4);
        for (const b of openBtns) expect(b.disabled).toBe(false);
        await openBtns[0].click();
        expect(onRate).toHaveBeenCalledWith(1);
    });

    it("review.svelte：unknown 分支置 per-card 锁、rate() 前置拦截、刷新队列按钮解锁并传 receiptUnknown", () => {
        const src = read("src/ui/review.svelte");
        expect(src).toMatch(/import \{ isReceiptUnknownLocked, resolveUnknownReceiptCardIDAfterRefresh \} from "@\/core\/review-rate-lock"/);
        expect(src).toContain('let unknownReceiptCardID = $state("")');
        expect(src).toContain("isReceiptUnknownLocked(unknownReceiptCardID, current?.cardID)");
        // unknown 才落锁
        expect(src).toMatch(/if \(outcome === "unknown"\) \{\s*\/\/[^\n]*\n\s*unknownReceiptCardID = card\.cardID;/);
        // rate() 在最前按 unknownReceiptLocked 拦截，早于 rateInFlight
        const rateBody = src.slice(src.indexOf("function rate(rating: Rating"), src.indexOf("async function rateInner"));
        expect(rateBody).toContain("if (unknownReceiptLocked)");
        expect(rateBody.indexOf("if (unknownReceiptLocked)")).toBeLessThan(rateBody.indexOf("if (rateInFlight)"));
        expect(rateBody).not.toMatch(/return rateInFlight;\s*\}\s*showMessage/);
        // 刷新队列：loadQueue 返回成功标志，仅成功才清锁（失败/被取代保持锁定可重试）
        expect(src).toContain("async function loadQueue(): Promise<boolean>");
        expect(src).toMatch(/errorMsg = friendlyError\(e, t\);\s*return false;/);
        expect(src).toMatch(/async function refreshQueueAfterUnknownReceipt\(\) \{\s*\/\/[^\n]*\n\s*const refreshedOk = await loadQueue\(\);\s*unknownReceiptCardID = resolveUnknownReceiptCardIDAfterRefresh\(unknownReceiptCardID, refreshedOk\);/);
        expect(src).not.toMatch(/refreshQueueAfterUnknownReceipt[\s\S]{0,260}finally\s*\{\s*unknownReceiptCardID = ""/);
        expect(src).toContain('data-testid="review-unknown-receipt-banner"');
        expect(src).toContain('data-testid="review-unknown-refresh-btn"');
        expect(src).toContain("receiptUnknown={unknownReceiptLocked}");
        // skip 同样被锁
        expect(src).toMatch(/async function skip\(\) \{\s*if \(!current \|\| sessionPaused \|\| actionBusy \|\| unknownReceiptLocked\)/);
    });
});
