import { afterEach, describe, expect, it, vi } from "vitest";
import { render, fireEvent, cleanup } from "@testing-library/svelte";
import ReviewInteractiveQuiz from "@/ui/review/ReviewInteractiveQuiz.svelte";
import type { InteractiveQuizData } from "@/core/quiz-interactive";

describe("ReviewInteractiveQuiz 交互式题型作答组件", () => {
    afterEach(() => {
        cleanup();
    });

    const choiceQuiz: InteractiveQuizData = {
        kind: "choice",
        isMultiple: false,
        options: [
            { key: "A", text: "光子", isAnswer: true },
            { key: "B", text: "电子", isAnswer: false },
            { key: "C", text: "质子", isAnswer: false },
        ],
        rawAnswer: "A",
    };

    const judgeQuiz: InteractiveQuizData = {
        kind: "judge",
        judgeAnswer: true,
        rawAnswer: "对",
    };

    const fillQuiz: InteractiveQuizData = {
        kind: "fill",
        fillAnswers: ["量子"],
        rawAnswer: "量子",
        analysis: "普朗克在1900年提出了量子假说。",
    };

    it("单选题选项渲染与点击选项", async () => {
        const onOptionPick = vi.fn();
        const { getByText } = render(ReviewInteractiveQuiz, {
            props: {
                interactiveQuiz: choiceQuiz,
                showAnswer: false,
                selectedChoiceKeys: ["A"],
                userJudgeChoice: null,
                typingInput: "",
                onOptionPick,
                onSubmitChoice: vi.fn(),
                onJudgePick: vi.fn(),
                onFillCheck: vi.fn(),
            },
        });

        expect(getByText("光子")).toBeTruthy();
        expect(getByText("电子")).toBeTruthy();

        await fireEvent.click(getByText("电子"));
        expect(onOptionPick).toHaveBeenCalledWith("B");
    });

    it("多选题显示确认提交按钮并可点击", async () => {
        const multiQuiz: InteractiveQuizData = {
            ...choiceQuiz,
            isMultiple: true,
        };
        const onSubmitChoice = vi.fn();
        const { getByText } = render(ReviewInteractiveQuiz, {
            props: {
                interactiveQuiz: multiQuiz,
                showAnswer: false,
                selectedChoiceKeys: ["A", "B"],
                userJudgeChoice: null,
                typingInput: "",
                onOptionPick: vi.fn(),
                onSubmitChoice,
                onJudgePick: vi.fn(),
                onFillCheck: vi.fn(),
            },
        });

        const submitBtn = getByText(/确认提交多选/);
        expect(submitBtn).toBeTruthy();

        await fireEvent.click(submitBtn);
        expect(onSubmitChoice).toHaveBeenCalled();
    });

    it("判断题正确/错误按钮点击", async () => {
        const onJudgePick = vi.fn();
        const { getByText } = render(ReviewInteractiveQuiz, {
            props: {
                interactiveQuiz: judgeQuiz,
                showAnswer: false,
                selectedChoiceKeys: [],
                userJudgeChoice: null,
                typingInput: "",
                onOptionPick: vi.fn(),
                onSubmitChoice: vi.fn(),
                onJudgePick,
                onFillCheck: vi.fn(),
            },
        });

        const trueBtn = getByText("正确 / 对");
        await fireEvent.click(trueBtn);
        expect(onJudgePick).toHaveBeenCalledWith(true);

        const falseBtn = getByText("错误 / 错");
        await fireEvent.click(falseBtn);
        expect(onJudgePick).toHaveBeenCalledWith(false);
    });

    it("填空题输入与回车触发判定，答案态展示参考解析", async () => {
        const onFillCheck = vi.fn();
        const { getByPlaceholderText, rerender, getByText } = render(ReviewInteractiveQuiz, {
            props: {
                interactiveQuiz: fillQuiz,
                showAnswer: false,
                selectedChoiceKeys: [],
                userJudgeChoice: null,
                typingInput: "量子",
                onOptionPick: vi.fn(),
                onSubmitChoice: vi.fn(),
                onJudgePick: vi.fn(),
                onFillCheck,
            },
        });

        const input = getByPlaceholderText(/在此输入作答|在此输入你的填空答案/);
        await fireEvent.keyDown(input, { key: "Enter" });
        expect(onFillCheck).toHaveBeenCalled();

        // 翻面后呈现参考解析
        rerender({
            interactiveQuiz: fillQuiz,
            showAnswer: true,
            selectedChoiceKeys: [],
            userJudgeChoice: null,
            typingInput: "量子",
            onOptionPick: vi.fn(),
            onSubmitChoice: vi.fn(),
            onJudgePick: vi.fn(),
            onFillCheck,
        });

        expect(getByText(/普朗克在1900年提出了量子假说/)).toBeTruthy();
    });

    it("选择题乱序状态下展示乱序徽标，翻面后显示原题键位与解析对照映射", async () => {
        const shuffledQuiz: InteractiveQuizData = {
            kind: "choice",
            isMultiple: false,
            stem: "测试题干",
            options: [
                { key: "A", originalKey: "B", text: "电子（原B正确项）", isAnswer: true },
                { key: "B", originalKey: "A", text: "光子（原A干扰项）", isAnswer: false },
            ],
            hasInteractiveWidgets: true,
            isShuffled: true,
            originalAnswerKeys: ["B"],
            shuffledAnswerKeys: ["A"],
            keyMapping: { A: "B", B: "A" },
            analysis: "本题原选项为 B，考查电子跃迁理论。",
            fillExpected: "B",
            judgeAnswer: null,
        };

        const { getByText, rerender, queryByText } = render(ReviewInteractiveQuiz, {
            props: {
                interactiveQuiz: shuffledQuiz,
                showAnswer: false,
                selectedChoiceKeys: ["A"],
                userJudgeChoice: null,
                typingInput: "",
                onOptionPick: vi.fn(),
                onSubmitChoice: vi.fn(),
                onJudgePick: vi.fn(),
                onFillCheck: vi.fn(),
            },
        });

        // 未翻面前展示“选项已乱序”徽标，不提前剧透原题键
        expect(getByText("选项已乱序")).toBeTruthy();
        expect(queryByText("原 B")).toBeNull();

        // 翻面揭晓答案
        rerender({
            interactiveQuiz: shuffledQuiz,
            showAnswer: true,
            selectedChoiceKeys: ["A"],
            userJudgeChoice: null,
            typingInput: "",
            onOptionPick: vi.fn(),
            onSubmitChoice: vi.fn(),
            onJudgePick: vi.fn(),
            onFillCheck: vi.fn(),
        });

        // 翻面后呈现原选项徽标与解析对照映射
        expect(getByText("原 B")).toBeTruthy();
        expect(getByText(/原题 B ➔ 当前 A/)).toBeTruthy();
        expect(getByText((content) => content.includes("正确答案") && content.includes("原 B"))).toBeTruthy();
        expect(getByText(/本题原选项为 B/)).toBeTruthy();
    });
});
