import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import ReviewAiCoach from "../src/ui/review/ReviewAiCoach.svelte";
import { AICanceledError } from "../src/core/ai/transport/errors";

afterEach(() => {
    cleanup();
    document.body.innerHTML = "";
});

const card = {
    cardID: "card-1",
    blockID: "block-1",
    question: "光合作用的能量转换是怎样的？",
    answer: "光能转化为化学能并储存在葡萄糖中",
};

function renderCoach(overrides: Record<string, unknown> = {}) {
    const requestHint = vi.fn(async () => JSON.stringify({
        guidingQuestions: ["这一步输入的是什么形式的能量？"],
        hint: "想想叶绿体里发生了什么。",
    }));
    const requestFeynman = vi.fn(async () => JSON.stringify({
        omissions: ["没有提到 ATP 的角色"],
        ambiguities: [],
        followUpQuestions: ["光反应发生在哪里？"],
    }));
    const requestErrorCause = vi.fn(async () => JSON.stringify([{
        probeQuestion: "你把输入输出弄反了吗？",
        suspectedCause: "概念混淆",
        diagnosticOptions: ["是", "否"],
    }]));
    const view = render(ReviewAiCoach, {
        props: { card, requestHint, requestFeynman, requestErrorCause, ...overrides },
    });
    return { ...view, requestHint, requestFeynman, requestErrorCause };
}

describe("WO-08 复习页 AI 陪练：零自动外发", () => {
    it("挂载后只有一个按钮，不发任何请求、面板不展开", () => {
        const { requestHint, requestFeynman, requestErrorCause } = renderCoach();
        expect(screen.getByRole("button", { name: "AI 陪练" })).toBeTruthy();
        expect(screen.queryByRole("region", { name: "AI 复习陪练" })).toBeNull();
        expect(requestHint).not.toHaveBeenCalled();
        expect(requestFeynman).not.toHaveBeenCalled();
        expect(requestErrorCause).not.toHaveBeenCalled();
    });

    it("默认关闭态切到 Markdown/超长题面的卡：不触发 effect 死循环，展开后仍可请求", async () => {
        /* P0 回归：旧实现用裸 question 当 key，且关闭态 closeCoachSession 返回
           新对象但 cardKey 不变，Svelte 5 会 effect 无限重跑。 */
        const markdownCard = {
            ...card,
            cardID: "card-md",
            blockID: "block-md",
            question: "**粗体** ==挖空== ![图](a.png) " + "很长的题面".repeat(30),
        };
        const nextCard = {
            ...card,
            cardID: "card-next",
            blockID: "block-next",
            question: "第二张卡 `code` 题面",
        };
        const view = renderCoach({ card: markdownCard });
        expect(screen.getByRole("button", { name: "AI 陪练" })).toBeTruthy();
        await view.rerender({ card: nextCard });
        expect(screen.getByRole("button", { name: "AI 陪练" })).toBeTruthy();
        await fireEvent.click(screen.getByRole("button", { name: "AI 陪练" }));
        await fireEvent.click(screen.getByRole("button", { name: "请求第 1 阶提示" }));
        await waitFor(() => expect(view.requestHint).toHaveBeenCalledTimes(1));
    });

    it("点开面板仍不请求；点第 1 阶才发 1 次（逐阶揭示，最多 3 次）", async () => {
        const { requestHint } = renderCoach();
        await fireEvent.click(screen.getByRole("button", { name: "AI 陪练" }));
        expect(requestHint).not.toHaveBeenCalled();
        expect(screen.getByText("默认不显示提示。点一下才去请求，逐阶揭示，随时可关。")).toBeTruthy();

        await fireEvent.click(screen.getByRole("button", { name: "请求第 1 阶提示" }));
        await waitFor(() => expect(requestHint).toHaveBeenCalledTimes(1));
        expect(requestHint.mock.calls[0][0].stage).toBe(1);
        await waitFor(() => expect(screen.getByText(/这一步输入的是什么形式的能量/)).toBeTruthy());

        await fireEvent.click(screen.getByRole("button", { name: "再来一阶（2/3）" }));
        await waitFor(() => expect(requestHint).toHaveBeenCalledTimes(2));
        expect(requestHint.mock.calls[1][0].stage).toBe(2);
        await fireEvent.click(screen.getByRole("button", { name: "再来一阶（3/3）" }));
        await waitFor(() => expect(requestHint).toHaveBeenCalledTimes(3));
        expect(requestHint.mock.calls[2][0].stage).toBe(3);
        // 第 3 阶之后不再有请求入口
        await waitFor(() => expect(screen.queryByRole("button", { name: /再来一阶/ })).toBeNull());
        expect(screen.getByText("已到第 3 阶，不再请求。")).toBeTruthy();
        expect(requestHint).toHaveBeenCalledTimes(3);
    });

    it("关闭面板后不再出现可请求按钮（可随时关闭）", async () => {
        const { requestHint } = renderCoach();
        await fireEvent.click(screen.getByRole("button", { name: "AI 陪练" }));
        await fireEvent.click(screen.getByRole("button", { name: "关闭" }));
        expect(screen.queryByRole("button", { name: "请求第 1 阶提示" })).toBeNull();
        expect(requestHint).not.toHaveBeenCalled();
    });

    it("提示泄漏答案时屏蔽并提示「已屏蔽泄题片段」", async () => {
        const requestHint = vi.fn(async () => JSON.stringify({
            guidingQuestions: ["这段过程里，光能转化为化学能是关键吗？"],
            hint: "答案就是光能转化为化学能。",
        }));
        renderCoach({ requestHint });
        await fireEvent.click(screen.getByRole("button", { name: "AI 陪练" }));
        await fireEvent.click(screen.getByRole("button", { name: "请求第 1 阶提示" }));
        await waitFor(() => expect(requestHint).toHaveBeenCalledTimes(1));
        await waitFor(() => expect(document.body.textContent).toContain("已屏蔽"));
        expect(document.body.textContent).not.toContain("答案就是光能转化为化学能。");
    });

    it("未配置 AI：明确提示且不提供请求入口（不假成功）", async () => {
        renderCoach({ configured: false });
        await fireEvent.click(screen.getByRole("button", { name: "AI 陪练" }));
        expect(document.body.textContent).toContain("AI 尚未配置");
        expect(screen.queryByRole("button", { name: "请求第 1 阶提示" })).toBeNull();
    });
});

describe("WO-08 复习页 AI 陪练：费曼与错因", () => {
    it("费曼自检显示遗漏/追问，并明说不评分不改排期", async () => {
        const { requestFeynman } = renderCoach();
        await fireEvent.click(screen.getByRole("button", { name: "AI 陪练" }));
        await fireEvent.click(screen.getByRole("tab", { name: "费曼自检" }));
        expect(document.body.textContent).toContain("不评分、不改你的评分与复习安排、不会自动入库");
        const textarea = screen.getByRole("textbox", { name: "用自己的话讲一遍这张卡（讲清楚「为什么/怎么用」）" });
        await fireEvent.input(textarea, { target: { value: "植物把光变成能量。" } });
        await fireEvent.click(screen.getByRole("button", { name: "检查我的讲解" }));
        await waitFor(() => expect(requestFeynman).toHaveBeenCalledTimes(1));
        await waitFor(() => expect(document.body.textContent).toContain("没有提到 ATP 的角色"));
        expect(document.body.textContent).toContain("光反应发生在哪里？");
        expect(document.body.textContent).not.toMatch(/\b评分\s*[:：]\s*\d/);
    });

    it("模型偷塞评分/调度字段时提示「已丢弃」且不显示具体分数", async () => {
        const requestFeynman = vi.fn(async () => JSON.stringify({
            omissions: ["缺少结论"],
            score: 88,
            interval: 7,
            ease: 2.5,
        }));
        renderCoach({ requestFeynman });
        await fireEvent.click(screen.getByRole("button", { name: "AI 陪练" }));
        await fireEvent.click(screen.getByRole("tab", { name: "费曼自检" }));
        await fireEvent.input(screen.getByRole("textbox", { name: /用自己的话讲一遍/ }), { target: { value: "随便讲讲" } });
        await fireEvent.click(screen.getByRole("button", { name: "检查我的讲解" }));
        await waitFor(() => expect(document.body.textContent).toContain("已丢弃 3 个越权字段"));
        expect(document.body.textContent).not.toContain("88");
    });

    it("错因追问点按钮才请求，并展示排查问题与选项", async () => {
        const { requestErrorCause } = renderCoach();
        await fireEvent.click(screen.getByRole("button", { name: "AI 陪练" }));
        await fireEvent.click(screen.getByRole("tab", { name: "错因追问" }));
        expect(requestErrorCause).not.toHaveBeenCalled();
        await fireEvent.click(screen.getByRole("button", { name: "帮我定位错因" }));
        await waitFor(() => expect(requestErrorCause).toHaveBeenCalledTimes(1));
        await waitFor(() => expect(document.body.textContent).toContain("概念混淆"));
        expect(document.body.textContent).toContain("是");
    });
});

describe("WO-08 复习页 AI 陪练：坏卡改写仅限插件自建卡", () => {
    it("用户笔记原文：显示红线说明，不提供确认写回", async () => {
        const repair = {
            loadTarget: vi.fn(async () => ({ blockID: "user-block", markdown: "用户原文 ==答案==", target: "user-note" })),
            suggest: vi.fn(async () => ({ afterMarkdown: "改写后", reason: "测试" })),
            readMarkdown: vi.fn(async () => "用户原文 ==答案=="),
            writeMarkdown: vi.fn(async () => {}),
        };
        renderCoach({ repair });
        await fireEvent.click(screen.getByRole("button", { name: "AI 陪练" }));
        await fireEvent.click(screen.getByRole("tab", { name: "修卡" }));
        await fireEvent.click(screen.getByRole("button", { name: "生成改写建议" }));
        await waitFor(() => expect(document.body.textContent).toContain("不能原地改写"));
        expect(screen.queryByRole("button", { name: "确认写回" })).toBeNull();
        expect(repair.suggest).not.toHaveBeenCalled();
        expect(repair.writeMarkdown).not.toHaveBeenCalled();
    });

    it("插件自建卡：先展示 diff，确认后才写回，并可撤销", async () => {
        const store = { value: "旧问题 ==旧答案==" };
        const repair = {
            loadTarget: vi.fn(async () => ({ blockID: "ai-block", markdown: store.value, attrs: { "custom-lv-ai-card": "true" }, target: "plugin-created-block" })),
            suggest: vi.fn(async () => ({ afterMarkdown: "新问题 ==新答案==", reason: "拆空" })),
            readMarkdown: vi.fn(async () => store.value),
            writeMarkdown: vi.fn(async (_blockID: string, markdown: string) => { store.value = markdown; }),
        };
        renderCoach({ repair });
        await fireEvent.click(screen.getByRole("button", { name: "AI 陪练" }));
        await fireEvent.click(screen.getByRole("tab", { name: "修卡" }));
        await fireEvent.click(screen.getByRole("button", { name: "生成改写建议" }));
        await waitFor(() => expect(document.body.textContent).toContain("改动预览"));
        expect(repair.suggest).toHaveBeenCalledTimes(1);
        expect(repair.writeMarkdown).not.toHaveBeenCalled();
        // diff 里同时有旧值（删除）与新值（新增）
        expect(document.body.textContent).toContain("旧问题");
        expect(document.body.textContent).toContain("新问题");

        await fireEvent.click(screen.getByRole("button", { name: "确认写回" }));
        await waitFor(() => expect(repair.writeMarkdown).toHaveBeenCalledTimes(1));
        expect(store.value).toBe("新问题 ==新答案==");
        await waitFor(() => expect(screen.getByRole("button", { name: "撤销本次改写" })).toBeTruthy());
        await fireEvent.click(screen.getByRole("button", { name: "撤销本次改写" }));
        await waitFor(() => expect(repair.writeMarkdown).toHaveBeenCalledTimes(2));
        expect(store.value).toBe("旧问题 ==旧答案==");
    });
});

describe("P0 AbortSignal 真透传（12.39 收口 LV-P0-1）", () => {
    it("review.svelte 宿主适配器四路全部透传 options.signal 到 coachChat", () => {
        const reviewSrc = readFileSync(resolve(process.cwd(), "src/ui/review.svelte"), "utf8");
        const coachHookSrc = readFileSync(resolve(process.cwd(), "src/ui/review/hooks/use-review-coach.ts"), "utf8");
        expect(coachHookSrc).toMatch(/const coachRequest = async \([^)]*opts\?:\s*\{\s*signal\?:\s*AbortSignal\s*\}/);
        expect(coachHookSrc).toMatch(/service\.coachChat\(\{[\s\S]*?signal:\s*opts\.signal/);
        expect(coachHookSrc).toMatch(/suggest:\s*async\s*\([^)]*opts\?:\s*\{\s*signal\?:\s*AbortSignal\s*\}/);
        expect(coachHookSrc).toMatch(/coachRequest\("card-repair",\s*buildPluginSourceRepairPrompt\([^;]*\),\s*opts\)/);
        expect(coachHookSrc).toMatch(/coachRequest\("card-repair",\s*buildBadCardRewritePrompt\([^;]*\),\s*opts\)/);
        expect(reviewSrc).toMatch(/requestHint=\{\(payload,\s*opts\)\s*=>\s*coachRequest\("hint",\s*payload,\s*opts\)\}/);
        expect(reviewSrc).toMatch(/requestFeynman=\{\(payload,\s*opts\)\s*=>\s*coachRequest\("feynman",\s*payload,\s*opts\)\}/);
        expect(reviewSrc).toMatch(/requestErrorCause=\{\(payload,\s*opts\)\s*=>\s*coachRequest\("error-cause",\s*payload,\s*opts\)\}/);
    });

    it("切卡时四路请求均真正收到 AbortSignal 并触发 abort，无写回、无错误提示", async () => {
        const captured: Record<string, AbortSignal | undefined> = {};
        const abortRejecting = (key: string) => (
            _payload: unknown,
            opts?: { signal?: AbortSignal },
        ) => new Promise<string>((_resolve, reject) => {
            captured[key] = opts?.signal;
            opts?.signal?.addEventListener("abort", () => {
                reject(new AICanceledError());
            }, { once: true });
        });
        const writeMarkdown = vi.fn(async () => {});
        const writePluginData = vi.fn(async () => {});
        const repair = {
            loadTarget: vi.fn(async () => ({
                blockID: "ai-block",
                markdown: "旧问题 ==旧答案==",
                attrs: { "custom-lv-ai-card": "true" },
                target: "plugin-created-block" as const,
            })),
            suggest: vi.fn((_target: unknown, opts?: { signal?: AbortSignal }) =>
                new Promise<{ afterMarkdown: string }>((_resolve, reject) => {
                    captured.repair = opts?.signal;
                    opts?.signal?.addEventListener("abort", () => {
                        reject(new AICanceledError());
                    }, { once: true });
                })),
            readMarkdown: vi.fn(async () => "旧问题 ==旧答案=="),
            writeMarkdown,
            writePluginData,
        };
        const view = renderCoach({
            requestHint: vi.fn(abortRejecting("hint")),
            requestFeynman: vi.fn(abortRejecting("feynman")),
            requestErrorCause: vi.fn(abortRejecting("cause")),
            repair,
        });

        await fireEvent.click(screen.getByRole("button", { name: "AI 陪练" }));
        await fireEvent.click(screen.getByRole("button", { name: "请求第 1 阶提示" }));
        await fireEvent.click(screen.getByRole("tab", { name: "费曼自检" }));
        await fireEvent.input(screen.getByRole("textbox", { name: /用自己的话讲一遍/ }), { target: { value: "我的解释" } });
        await fireEvent.click(screen.getByRole("button", { name: "检查我的讲解" }));
        await fireEvent.click(screen.getByRole("tab", { name: "错因追问" }));
        await fireEvent.click(screen.getByRole("button", { name: "帮我定位错因" }));
        await fireEvent.click(screen.getByRole("tab", { name: "修卡" }));
        await fireEvent.click(screen.getByRole("button", { name: "生成改写建议" }));

        await waitFor(() => {
            expect(captured.hint).toBeInstanceOf(AbortSignal);
            expect(captured.feynman).toBeInstanceOf(AbortSignal);
            expect(captured.cause).toBeInstanceOf(AbortSignal);
            expect(captured.repair).toBeInstanceOf(AbortSignal);
        });
        expect(captured.hint?.aborted).toBe(false);
        expect(captured.feynman?.aborted).toBe(false);
        expect(captured.cause?.aborted).toBe(false);
        expect(captured.repair?.aborted).toBe(false);

        await view.rerender({
            card: { cardID: "card-2", blockID: "block-2", question: "第二张卡的问题是什么？", answer: "第二张卡的答案" },
        });
        await Promise.resolve();
        await Promise.resolve();

        expect(captured.hint?.aborted).toBe(true);
        expect(captured.feynman?.aborted).toBe(true);
        expect(captured.cause?.aborted).toBe(true);
        expect(captured.repair?.aborted).toBe(true);
        expect(writeMarkdown).not.toHaveBeenCalled();
        expect(writePluginData).not.toHaveBeenCalled();
        expect(document.body.textContent).not.toContain("请求失败");
        expect(document.body.textContent).not.toContain("已取消");
    });
});
