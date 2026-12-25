import { afterEach, describe, expect, it, vi } from "vitest";
import { render, fireEvent, cleanup } from "@testing-library/svelte";
import ReviewRequeueWaiting from "@/ui/review/ReviewRequeueWaiting.svelte";

describe("ReviewRequeueWaiting 短暂重考倒计时等待面板", () => {
    afterEach(() => {
        cleanup();
    });

    const mockT = {
        dashboard: {
            refresh: "刷新",
        },
        review: {
            requeueWaitingTitle: "等待重考中",
            requeueWaitingSub: "卡片已暂存，${n} 秒后重新出题",
            requeueSummary: "本轮小结",
            undoLast: "撤销上一张",
            doneNew: "新卡",
            doneReview: "复习",
            doneForget: "遗忘",
            doneSkip: "跳过",
            doneAnsweredLabel: "本场作答",
            doneQuizAccuracy: "实战命中率 ${rate}% (${correct}/${total})",
        },
    };

    it("正确渲染标题、倒计时与范围，并触发刷新", async () => {
        const onRefresh = vi.fn();
        const { getByText, getByTestId } = render(ReviewRequeueWaiting, {
            props: {
                headScopeLabel: "默认牌组",
                requeueWaitSeconds: 15,
                historyLength: 2,
                t: mockT,
                onRefresh,
            },
        });

        expect(getByText("复习 · 默认牌组")).toBeTruthy();
        expect(getByText("等待重考中")).toBeTruthy();
        expect(getByText("卡片已暂存，15 秒后重新出题")).toBeTruthy();

        const refreshBtn = getByTestId("review-requeue-refresh-btn");
        await fireEvent.click(refreshBtn);
        expect(onRefresh).toHaveBeenCalledTimes(1);
    });

    it("有作答历史时撤销按钮可用并支持点击", async () => {
        const onUndo = vi.fn();
        const { getByTestId } = render(ReviewRequeueWaiting, {
            props: {
                historyLength: 3,
                actionBusy: false,
                t: mockT,
                onUndo,
            },
        });

        const undoBtn = getByTestId("review-requeue-undo-btn");
        expect(undoBtn.hasAttribute("disabled")).toBe(false);

        await fireEvent.click(undoBtn);
        expect(onUndo).toHaveBeenCalledTimes(1);
    });

    it("支持消费 repeatDue 等候页提前作答按钮（canLearnAhead + onLearnAhead）", async () => {
        const onLearnAhead = vi.fn();
        const { getByTestId, queryByTestId, rerender } = render(ReviewRequeueWaiting, {
            props: {
                requeueWaitSeconds: 30,
                historyLength: 1,
                t: mockT,
                canLearnAhead: true,
                onLearnAhead,
            },
        });

        const earlyBtn = getByTestId("review-requeue-learn-ahead-btn");
        await fireEvent.click(earlyBtn);
        expect(onLearnAhead).toHaveBeenCalledTimes(1);

        rerender({ canLearnAhead: false, onLearnAhead });
        expect(queryByTestId("review-requeue-learn-ahead-btn")).toBeNull();
    });

    it("无历史或处于繁忙状态时撤销按钮禁用", async () => {
        const onUndo = vi.fn();
        const { getByTestId, rerender } = render(ReviewRequeueWaiting, {
            props: {
                historyLength: 0,
                actionBusy: false,
                t: mockT,
                onUndo,
            },
        });

        const undoBtn = getByTestId("review-requeue-undo-btn");
        expect(undoBtn.hasAttribute("disabled")).toBe(true);

        // 切换为繁忙状态
        rerender({
            historyLength: 2,
            actionBusy: true,
        });
        expect(undoBtn.hasAttribute("disabled")).toBe(true);
    });

    it("等待页保留本轮小结：新学/复习/遗忘/跳过、已评分与正确率", async () => {
        const { getByTestId, getByText } = render(ReviewRequeueWaiting, {
            props: {
                headScopeLabel: "默认牌组",
                requeueWaitSeconds: 9,
                historyLength: 3,
                newCount: 2,
                reviewCount: 5,
                forgetCount: 3,
                skipCount: 1,
                quizTotal: 8,
                quizCorrect: 6,
                t: mockT,
            },
        });

        const summary = getByTestId("review-requeue-summary");
        expect(summary.textContent).toContain("本轮小结");
        expect(summary.textContent).toContain("2新卡");
        expect(summary.textContent).toContain("5复习");
        expect(summary.textContent).toContain("3遗忘");
        expect(summary.textContent).toContain("1跳过");
        expect(summary.textContent).toContain("本场作答 10");
        expect(getByTestId("review-requeue-accuracy").textContent).toContain("75% (6/8)");
        expect(getByText("卡片已暂存，9 秒后重新出题")).toBeTruthy();
    });
});
