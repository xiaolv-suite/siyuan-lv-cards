import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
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

    it("翻面后不因 disabled 丢焦点，并用 aria-disabled 保持可聚焦", async () => {
        const { getAllByRole, rerender } = render(ReviewInteractiveQuiz, {
            props: {
                interactiveQuiz: choiceQuiz,
                showAnswer: false,
                selectedChoiceKeys: ["B"],
                userJudgeChoice: null,
                typingInput: "",
                onOptionPick: vi.fn(),
                onSubmitChoice: vi.fn(),
                onJudgePick: vi.fn(),
                onFillCheck: vi.fn(),
            },
        });
        const radios = getAllByRole("radio") as HTMLButtonElement[];
        radios[1].focus();
        expect(document.activeElement).toBe(radios[1]);

        rerender({
            interactiveQuiz: choiceQuiz,
            showAnswer: true,
            selectedChoiceKeys: ["B"],
            userJudgeChoice: null,
            typingInput: "",
            onOptionPick: vi.fn(),
            onSubmitChoice: vi.fn(),
            onJudgePick: vi.fn(),
            onFillCheck: vi.fn(),
        });

        const after = getAllByRole("radio") as HTMLButtonElement[];
        expect(after[1].disabled).toBe(false);
        expect(after[1].getAttribute("aria-disabled")).toBe("true");
        expect(document.activeElement).toBe(after[1]);
    });

    it("翻面后用 role=status 播报对错与正确答案", () => {
        const { getByTestId } = render(ReviewInteractiveQuiz, {
            props: {
                interactiveQuiz: choiceQuiz,
                showAnswer: true,
                selectedChoiceKeys: ["B"],
                userJudgeChoice: null,
                typingInput: "",
                onOptionPick: vi.fn(),
                onSubmitChoice: vi.fn(),
                onJudgePick: vi.fn(),
                onFillCheck: vi.fn(),
            },
        });
        const announcer = getByTestId("quiz-result-announcer");
        expect(announcer.getAttribute("role")).toBe("status");
        expect(announcer.getAttribute("aria-live")).toBe("polite");
        expect(announcer.textContent).toContain("回答错误");
        expect(announcer.textContent).toContain("正确答案：A");
    });

    it("单选题 radiogroup 使用 roving tabindex，方向键移动焦点且不自动提交", async () => {
        const onOptionPick = vi.fn();
        const { getAllByRole, container } = render(ReviewInteractiveQuiz, {
            props: {
                interactiveQuiz: choiceQuiz,
                showAnswer: false,
                selectedChoiceKeys: [],
                userJudgeChoice: null,
                typingInput: "",
                onOptionPick,
                onSubmitChoice: vi.fn(),
                onJudgePick: vi.fn(),
                onFillCheck: vi.fn(),
            },
        });
        const radios = getAllByRole("radio") as HTMLButtonElement[];
        expect(radios[0].tabIndex).toBe(0);
        expect(radios[1].tabIndex).toBe(-1);
        radios[0].focus();
        await fireEvent.keyDown(container.querySelector(".lv-interactive-choice-container")!, { key: "ArrowDown" });
        expect(document.activeElement).toBe(radios[1]);
        expect(radios[1].tabIndex).toBe(0);
        expect(radios[0].tabIndex).toBe(-1);
        expect(onOptionPick).not.toHaveBeenCalled();
    });

    it("接入 i18n 双语键：英文 UI 渲染不混中文（多选/单选/判断/填空）", () => {
        const en = JSON.parse(readFileSync(resolve(__dirname, "../public/i18n/en.json"), "utf8"));
        const base = {
            t: { review: en.review },
            showAnswer: true,
            selectedChoiceKeys: ["B"],
            userJudgeChoice: false,
            typingInput: "",
            onOptionPick: vi.fn(),
            onSubmitChoice: vi.fn(),
            onJudgePick: vi.fn(),
            onFillCheck: vi.fn(),
        };
        const multi = render(ReviewInteractiveQuiz, {
            props: { ...base, interactiveQuiz: { ...choiceQuiz, kind: "choice", isMultiple: true, options: [{ key: "A", text: "Photon", isAnswer: true }, { key: "B", text: "Electron", isAnswer: false }] } as any },
        });
        expect(multi.container.textContent).toContain("Multiple choice");
        expect(multi.container.textContent).toContain("Correct answer");
        expect(multi.container.textContent).not.toMatch(/[\u4e00-\u9fff]/);
        cleanup();

        const single = render(ReviewInteractiveQuiz, {
            props: { ...base, interactiveQuiz: { ...choiceQuiz, kind: "choice", isMultiple: false, options: [{ key: "A", text: "Photon", isAnswer: true }, { key: "B", text: "Electron", isAnswer: false }] } as any },
        });
        expect(single.container.textContent).toContain("Correct answer");
        expect(single.container.textContent).not.toMatch(/[\u4e00-\u9fff]/);
        cleanup();

        const judge = render(ReviewInteractiveQuiz, {
            props: { ...base, interactiveQuiz: { ...judgeQuiz, kind: "judge", judgeAnswer: true } as any },
        });
        expect(judge.container.textContent).toContain("True");
        expect(judge.container.textContent).toContain("Incorrect");
        expect(judge.container.textContent).not.toMatch(/[\u4e00-\u9fff]/);
        cleanup();

        const fill = render(ReviewInteractiveQuiz, {
            props: { ...base, showAnswer: false, interactiveQuiz: { ...fillQuiz, kind: "fill", fillExpected: "quantum" } as any },
        });
        expect(fill.getByPlaceholderText("Type your answer...")).toBeTruthy();
        expect(fill.container.textContent).not.toMatch(/[\u4e00-\u9fff]/);
        cleanup();
    });

    it("填空题翻面显示标准答案与用户作答，并播报正确答案", () => {
        const fillQuiz = {
            kind: "fill",
            options: [],
            isMultiple: false,
            judgeAnswer: null,
            fillExpected: "量子",
            analysis: "普朗克在1900年提出了量子假说。",
            hasInteractiveWidgets: true,
        } as any;
        const { getByTestId } = render(ReviewInteractiveQuiz, {
            props: {
                interactiveQuiz: fillQuiz,
                showAnswer: true,
                selectedChoiceKeys: [],
                userJudgeChoice: null,
                typingInput: "量子",
                onOptionPick: vi.fn(),
                onSubmitChoice: vi.fn(),
                onJudgePick: vi.fn(),
                onFillCheck: vi.fn(),
            },
        });
        const answerBox = getByTestId("quiz-fill-answer");
        expect(answerBox.textContent).toContain("正确答案");
        expect(answerBox.textContent).toContain("量子");
        expect(answerBox.textContent).toContain("你的作答");
        const announcer = getByTestId("quiz-result-announcer");
        expect(announcer.textContent).toContain("已揭晓答案，正确答案：量子");
    });

    it("选择题未选择直接翻面时播报未作答而不是部分正确", () => {
        const { getByTestId } = render(ReviewInteractiveQuiz, {
            props: {
                interactiveQuiz: { ...choiceQuiz, kind: "choice", isMultiple: false, options: [{ key: "A", text: "光子", isAnswer: true }, { key: "B", text: "电子", isAnswer: false }] } as any,
                showAnswer: true,
                selectedChoiceKeys: [],
                userJudgeChoice: null,
                typingInput: "",
                onOptionPick: vi.fn(),
                onSubmitChoice: vi.fn(),
                onJudgePick: vi.fn(),
                onFillCheck: vi.fn(),
            },
        });
        const announcer = getByTestId("quiz-result-announcer");
        expect(announcer.textContent).toContain("未作答");
        expect(announcer.textContent).toContain("正确答案：A");
        expect(announcer.textContent).not.toContain("部分正确");
    });
});
