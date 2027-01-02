import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import Onboarding from "../src/ui/onboarding.svelte";

const { getNotebooks } = vi.hoisted(() => ({ getNotebooks: vi.fn() }));
vi.mock("@/api/siyuan", () => ({ getNotebooks }));

const mockI18n = {
    onboardingStep: "步骤",
    onboardingSkip: "跳过",
    onboardingPersonaQ: "你想怎么用它？",
    onboardingPersonaHint: "选一个画像，一键配好模块与参数",
    onboardingHowTitle: "怎么做",
    onboardingHowDesc: "说明",
    personaExam: "考试冲刺",
    personaExam_desc: "考试倒排与错题强化",
    personaNotes: "常青笔记",
    personaNotes_desc: "概念连接与长效记忆",
    personaLanguage: "语言学习",
    personaLanguage_desc: "听写拼读与双向词卡",
    onboardingTypesTitle: "支持的卡片表达",
    onboardingTypeQa: "问答",
    onboardingTypeQaDesc: "先回忆，再核对",
    onboardingTypeCloze: "挖空",
    onboardingTypeClozeDesc: "遮住重点句子",
    onboardingTypeFormula: "公式",
    onboardingTypeFormulaDesc: "数学符号与表达式",
    onboardingTypeList: "清单",
    onboardingTypeListDesc: "步骤与要点",
    onboardingTypeConcept: "概念",
    onboardingTypeConceptDesc: "术语与定义",
    onboardingSampleTitle: "生成示例卡片",
    onboardingSampleHint: "选择用来存放示例卡片的笔记本",
    onboardingSampleNotice: "示例卡片保存在指定笔记本中",
    onboardingNotebook: "目标笔记本",
    onboardingBack: "返回上一步",
    onboardingCreate: "生成示例卡片",
    onboardingNoNotebook: "未找到可用笔记本",
    onboardingFirstCardTitle: "60 秒做成你的第一张卡",
    onboardingFirstCardHint: "选好笔记本，一键生成示例卡，马上进入第一张卡的复习闭环。",
    onboardingFirstCardProgress: "① 做卡 → ② 复习 → ③ 完成",
    onboardingFirstCardCta: "一键生成并开始第一张卡",
    onboardingReviewTitle: "复习你的第一张卡",
    onboardingReviewHint: "先回忆，再翻面核对答案。",
    onboardingReviewReveal: "显示答案",
    onboardingReviewGood: "记住了，完成首卡",
    onboardingDoneGoalsHint: "每日目标、AI 与高级选项都可以在设置中随时调整。",
    onboardingPersonaOptional: "顺手选个使用画像（可选，稍后可在设置修改）",
    onboardingDoneTitle: "太棒了！已准备好示例卡片",
    onboardingDoneDesc: "你随时可以在思源中划选文本继续制卡",
    onboardingHelp: "查看帮助指南",
    onboardingOpenSamples: "打开示例笔记",
    onboardingFinish: "开始复习体验",
    dashboard: { loading: "加载中…", refresh: "重试" },
};

function baseProps(extra: Record<string, unknown> = {}) {
    return {
        i18n: mockI18n,
        applyPersona: vi.fn(),
        createSampleCards: vi.fn(async () => "doc-samples-1"),
        openReview: vi.fn(),
        openHelp: vi.fn(),
        openSampleDoc: vi.fn(),
        onClose: vi.fn(),
        ...extra,
    };
}

describe("onboarding component flow", () => {
    beforeEach(() => {
        getNotebooks.mockReset().mockResolvedValue([
            { id: "nb-1", name: "学习笔记" },
            { id: "nb-2", name: "工作工作区" },
        ]);
    });

    afterEach(cleanup);

    it("puts the 60s first-card loop first: create -> reveal -> rate, then optional persona/goals", async () => {
        const props = baseProps();
        render(Onboarding, props);

        expect(screen.getByText("步骤 1 / 3")).toBeTruthy();
        expect(screen.getByText("60 秒做成你的第一张卡")).toBeTruthy();
        expect(screen.getByText("① 做卡 → ② 复习 → ③ 完成")).toBeTruthy();
        // 首屏不再先讲画像/每日目标，直接给做卡入口
        expect(screen.queryByText("你想怎么用它？")).toBeNull();
        expect(screen.queryByText(mockI18n.onboardingDoneGoalsHint)).toBeNull();

        const createBtn = screen.getByRole("button", { name: /一键生成并开始第一张卡/ });
        await waitFor(() => expect((createBtn as HTMLButtonElement).disabled).toBe(false));
        await fireEvent.click(createBtn);
        expect(props.createSampleCards).toHaveBeenCalledWith("nb-1");

        // 步骤 2：当场复习第一张卡，答案默认收起
        await waitFor(() => expect(screen.getByText("步骤 2 / 3")).toBeTruthy());
        expect(screen.getByText("复习你的第一张卡")).toBeTruthy();
        expect(document.querySelector('[data-lv="onboarding-first-card"]')).toBeTruthy();
        expect(document.querySelector('[data-lv="onboarding-first-answer"]')).toBeNull();
        await fireEvent.click(screen.getByRole("button", { name: /显示答案/ }));
        expect(document.querySelector('[data-lv="onboarding-first-answer"]')).toBeTruthy();

        // 评分完成首卡闭环 → 步骤 3 才谈画像/每日目标/高级设置
        await fireEvent.click(screen.getByRole("button", { name: /记住了，完成首卡/ }));
        await waitFor(() => expect(screen.getByText("步骤 3 / 3")).toBeTruthy());
        expect(screen.getByText("太棒了！已准备好示例卡片")).toBeTruthy();
        expect(screen.getByText(mockI18n.onboardingDoneGoalsHint)).toBeTruthy();

        await fireEvent.click(screen.getByText("考试冲刺"));
        expect(props.applyPersona).toHaveBeenCalledWith("exam");

        await fireEvent.click(screen.getByRole("button", { name: /开始复习体验/ }));
        expect(props.openReview).toHaveBeenCalledOnce();
        expect(props.onClose).toHaveBeenCalledOnce();
    });

    it("allows skipping the onboarding wizard at any time", async () => {
        const props = baseProps();
        render(Onboarding, props);

        const skipBtn = screen.getByRole("button", { name: "跳过" });
        await fireEvent.click(skipBtn);
        expect(props.onClose).toHaveBeenCalledOnce();
    });
});
