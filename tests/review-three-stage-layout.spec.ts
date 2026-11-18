import { afterEach, describe, expect, it, vi } from "vitest";
import { render, fireEvent, cleanup } from "@testing-library/svelte";
import ReviewRatingBar from "@/ui/review/ReviewRatingBar.svelte";
import ReviewProgressHeader from "@/ui/review/ReviewProgressHeader.svelte";

describe("复习页面深度 UI/UX 重构：三段式弹性布局、元信息分层与评分栏贴底", () => {
    afterEach(() => {
        cleanup();
    });

    const mockT = {
        review: {
            showAnswer: "显示答案",
            clozeRevealNext: "揭晓下一空",
            clozeRevealAll: "全部揭晓",
            unknown: "不认识",
            vague: "模糊",
            know: "认识",
            againBtn: "重来",
            hard: "困难",
            good: "良好",
            easy: "简单",
            ratingAriaLabel: "评分操作区",
            returnHome: "返回主页",
            budgetLabel: "会话总倒计时",
            budgetDone: "时间到",
            requeueChip: "重考",
            tagNew: "新卡",
            reps: "复习",
            lapses: "遗忘",
            leechChip: "易混淆",
            issueChip: "格式问题",
        },
        cardTypeBadgeNative: "原生闪卡",
    };

    it("1. ReviewRatingBar 贴底评分栏：四键制下渲染重来/困难/良好/简单，并携带预测间隔时间", async () => {
        const onRate = vi.fn();
        const dueMap: Record<string, string> = {
            "1": "< 10分",
            "2": "1天",
            "3": "3天",
            "4": "7天",
        };

        const { getByText, container } = render(ReviewRatingBar, {
            props: {
                showAnswer: true,
                ratingStyle: "four",
                dueText: (r: string) => dueMap[r] ?? `${r}天`,
                suggestedRating: 3,
                t: mockT,
                onRevealAnswer: vi.fn(),
                onRate,
            },
        });

        // 按钮文本与 Anki 预期时间
        expect(getByText("重来")).toBeTruthy();
        expect(getByText("< 10分")).toBeTruthy();
        expect(getByText("困难")).toBeTruthy();
        expect(getByText("1天")).toBeTruthy();
        expect(getByText("良好")).toBeTruthy();
        expect(getByText("3天")).toBeTruthy();
        expect(getByText("简单")).toBeTruthy();
        expect(getByText("7天")).toBeTruthy();

        // 评分操作与按键高亮
        const goodBtn = getByText("良好").closest("button");
        expect(goodBtn).toBeTruthy();
        expect(goodBtn?.classList.contains("lv-b3")).toBe(true);
        expect(goodBtn?.classList.contains("lv-btn-suggested")).toBe(true);

        await fireEvent.click(goodBtn!);
        expect(onRate).toHaveBeenCalledWith(3);
    });

    it("2. ReviewRatingBar 未翻面态：渲染全宽贴底「显示答案」主操作按钮", async () => {
        const onRevealAnswer = vi.fn();
        const { getByText } = render(ReviewRatingBar, {
            props: {
                showAnswer: false,
                stepRevealedCount: 0,
                faceReady: true,
                t: mockT,
                onRevealAnswer,
                onRate: vi.fn(),
            },
        });

        const revealBtn = getByText("显示答案");
        expect(revealBtn).toBeTruthy();
        expect(revealBtn.closest("button")?.classList.contains("lv-btn-wide")).toBe(true);
        await fireEvent.click(revealBtn);
        expect(onRevealAnswer).toHaveBeenCalledTimes(1);
    });

    it("3. ReviewProgressHeader 分层收纳：主信息行、进度指示条与卡面诊断元信息分层", () => {
        const { getByTestId, container } = render(ReviewProgressHeader, {
            props: {
                headScopeLabel: "核心考点卡组",
                currentProgress: 5,
                reviewedCount: 4,
                totalCount: 20,
                sessionForget: 1,
                current: {
                    state: 0,
                    reps: 2,
                    lapses: 0,
                },
                t: mockT,
            },
        });

        // 顶层主信息条
        const headRow = getByTestId("review-head-row");
        expect(headRow).toBeTruthy();
        expect(headRow.querySelector(".lv-head-left")).toBeTruthy();
        expect(headRow.querySelector(".lv-head-center")).toBeTruthy();

        // 进度文字
        const progressText = getByTestId("review-progress-text");
        expect(progressText.textContent).toContain("5 / 20");

        // 中层进度条
        const progressBar = getByTestId("review-progress-bar");
        expect(progressBar).toBeTruthy();

        // 底层诊断元信息条
        const metaBar = container.querySelector(".lv-card-meta-bar");
        expect(metaBar).toBeTruthy();
        expect(getByTestId("review-tag-new")).toBeTruthy();
        expect(getByTestId("review-tag-reps")).toBeTruthy();
    });
});
