import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import ReviewAiCoach from "../src/ui/review/ReviewAiCoach.svelte";
import ReviewActionModals from "../src/ui/review/ReviewActionModals.svelte";
import RecoveryPage from "../src/ui/recovery-page.svelte";

const deferred = <T,>() => {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
};

const cardA = {
    cardID: "card-a",
    blockID: "block-a",
    question: "卡片 A 问题：什么是 ATP？",
    answer: "三磷酸腺苷",
};

const cardB = {
    cardID: "card-b",
    blockID: "block-b",
    question: "卡片 B 问题：什么是 DNA？",
    answer: "脱氧核糖核酸",
};

afterEach(() => {
    cleanup();
    document.body.innerHTML = "";
});

describe("topic#170 LV-P0-1: ReviewAiCoach 切卡竞态隔离", () => {
    it("费曼自检：卡 A 慢响应在切到卡 B 后返回，不得串卡或残留 busy", async () => {
        const dA = deferred<string>();
        const requestFeynman = vi.fn(() => dA.promise);
        const view = render(ReviewAiCoach, { props: { card: cardA, requestFeynman } });

        await fireEvent.click(screen.getByRole("button", { name: "AI 陪练" }));
        await fireEvent.click(screen.getByRole("tab", { name: "费曼自检" }));
        await fireEvent.input(screen.getByRole("textbox", { name: /用自己的话讲一遍/ }), { target: { value: "我的讲解 A" } });
        await fireEvent.click(screen.getByRole("button", { name: "检查我的讲解" }));
        await waitFor(() => expect(requestFeynman).toHaveBeenCalledTimes(1));

        await view.rerender({ card: cardB, requestFeynman });
        // 切卡后 busy 必须立即清空，不得继续显示「正在请求」
        expect(document.body.textContent).not.toContain("正在请求…");

        dA.resolve(JSON.stringify({ omissions: ["卡A专属遗漏"], ambiguities: [], followUpQuestions: [] }));
        await new Promise((r) => setTimeout(r, 20));
        expect(document.body.textContent).not.toContain("卡A专属遗漏");
        expect(document.body.textContent).not.toContain("正在请求…");
    });

    it("错因追问：卡 A 慢响应在切到卡 B 后返回，不得串卡或残留 busy", async () => {
        const dA = deferred<string>();
        const requestErrorCause = vi.fn(() => dA.promise);
        const view = render(ReviewAiCoach, { props: { card: cardA, requestErrorCause } });

        await fireEvent.click(screen.getByRole("button", { name: "AI 陪练" }));
        await fireEvent.click(screen.getByRole("tab", { name: "错因追问" }));
        await fireEvent.click(screen.getByRole("button", { name: "帮我定位错因" }));
        await waitFor(() => expect(requestErrorCause).toHaveBeenCalledTimes(1));

        await view.rerender({ card: cardB, requestErrorCause });
        expect(document.body.textContent).not.toContain("正在请求…");

        dA.resolve(JSON.stringify([{ probeQuestion: "卡A专属追问？", suspectedCause: "卡A错因", diagnosticOptions: ["是"] }]));
        await new Promise((r) => setTimeout(r, 20));
        expect(document.body.textContent).not.toContain("卡A错因");
        expect(document.body.textContent).not.toContain("卡A专属追问");
    });

    it("坏卡改写：卡 A 的 suggest 在切到卡 B 后返回，不得挂出卡 A diff 或确认写回按钮", async () => {
        const dSuggest = deferred<{ afterMarkdown: string; reason?: string }>();
        const repair = {
            loadTarget: vi.fn(async () => ({
                blockID: "ai-block-a",
                markdown: "卡A原文 ==旧答案==",
                attrs: { "custom-lv-ai-card": "true" },
                target: "plugin-created-block" as const,
            })),
            suggest: vi.fn(() => dSuggest.promise),
            readMarkdown: vi.fn(async () => "卡A原文 ==旧答案=="),
            writeMarkdown: vi.fn(async () => {}),
        };
        const view = render(ReviewAiCoach, { props: { card: cardA, repair } });

        await fireEvent.click(screen.getByRole("button", { name: "AI 陪练" }));
        await fireEvent.click(screen.getByRole("tab", { name: "修卡" }));
        await fireEvent.click(screen.getByRole("button", { name: "生成改写建议" }));
        await waitFor(() => expect(repair.suggest).toHaveBeenCalledTimes(1));

        await view.rerender({ card: cardB, repair });
        dSuggest.resolve({ afterMarkdown: "卡A改写结果 ==新答案==", reason: "测试" });
        await new Promise((r) => setTimeout(r, 20));

        expect(document.body.textContent).not.toContain("卡A改写结果");
        expect(screen.queryByRole("button", { name: "确认写回" })).toBeNull();
        expect(repair.writeMarkdown).not.toHaveBeenCalled();
    });

    it("提示：切卡后立即清空 hintBusy 且丢弃卡 A 慢响应", async () => {
        const dHint = deferred<string>();
        const requestHint = vi.fn(() => dHint.promise);
        const view = render(ReviewAiCoach, { props: { card: cardA, requestHint } });

        await fireEvent.click(screen.getByRole("button", { name: "AI 陪练" }));
        await fireEvent.click(screen.getByRole("button", { name: "请求第 1 阶提示" }));
        await waitFor(() => expect(requestHint).toHaveBeenCalledTimes(1));

        await view.rerender({ card: cardB, requestHint });
        expect(document.body.textContent).not.toContain("正在请求…");

        dHint.resolve(JSON.stringify({ guidingQuestions: ["卡A专属提示"], hint: "卡A线索" }));
        await new Promise((r) => setTimeout(r, 20));
        expect(document.body.textContent).not.toContain("卡A专属提示");
    });

    it("切卡时触发 AbortSignal 中止旧请求", async () => {
        const signals: AbortSignal[] = [];
        const requestFeynman = vi.fn((_p: unknown, opts?: { signal?: AbortSignal }) => {
            if (opts?.signal) signals.push(opts.signal);
            return deferred<string>().promise;
        });
        const view = render(ReviewAiCoach, { props: { card: cardA, requestFeynman } });

        await fireEvent.click(screen.getByRole("button", { name: "AI 陪练" }));
        await fireEvent.click(screen.getByRole("tab", { name: "费曼自检" }));
        await fireEvent.input(screen.getByRole("textbox", { name: /用自己的话讲一遍/ }), { target: { value: "讲解 A" } });
        await fireEvent.click(screen.getByRole("button", { name: "检查我的讲解" }));
        await waitFor(() => expect(signals).toHaveLength(1));
        expect(signals[0].aborted).toBe(false);

        await view.rerender({ card: cardB, requestFeynman });
        expect(signals[0].aborted).toBe(true);
    });
});

describe("topic#170 LV-UX-02: 归档隐藏恢复指引修正", () => {
    it("移出复习弹窗指向真实路径「卡组 → 闪卡明细 → 状态：已暂停」", () => {
        render(ReviewActionModals, {
            props: {
                t: { review: {} },
                showRetireModal: true,
                onDismissCard: vi.fn(),
                onClosePause: vi.fn(),
                onConfirmPause: vi.fn(),
                onCloseSessionOptions: vi.fn(),
                onApplySessionOptions: vi.fn(),
                onCloseMemoEditor: vi.fn(),
                onSaveMemo: vi.fn(),
                onCloseRetireModal: vi.fn(),
                onConfirmRetire: vi.fn(),
                onCloseZoomedImage: vi.fn(),
            },
        });
        const text = document.body.textContent ?? "";
        expect(text).not.toContain("卡组 → 已隐藏");
        expect(text).toContain("卡组 → 闪卡明细 → 状态：已暂停");
    });

    it("全仓文案无「卡组 → 已隐藏」，且 manager.svelte V2 resume 同步清除 custom-lv-dismissed", () => {
        const root = process.cwd();
        const zh = readFileSync(resolve(root, "public/i18n/zh-CN.json"), "utf8");
        const reviewSrc = readFileSync(resolve(root, "src/ui/review.svelte"), "utf8");
        const managerSrc = readFileSync(resolve(root, "src/ui/manager.svelte"), "utf8");
        expect(zh).not.toContain("卡组 → 已隐藏");
        expect(reviewSrc).not.toContain("卡组 → 已隐藏");
        expect(zh).toContain("卡组 → 闪卡明细 → 状态：已暂停");

        const resumeBlock = managerSrc.slice(
            managerSrc.indexOf('await manageV2CardsSafe(suspend ? "suspend" : "resume", cardIDs);'),
            managerSrc.indexOf("} else {", managerSrc.indexOf('await manageV2CardsSafe(suspend ? "suspend" : "resume", cardIDs);')),
        );
        expect(resumeBlock).toContain("custom-lv-dismissed");
        expect(resumeBlock).toContain("if (!suspend)");
    });
});

describe("topic#170 LV-UX-03: 恢复中心直接恢复今日暂缓", () => {
    it("传入 restoreSuspendedToday 时直接提供一键恢复主按钮，维护页降为次要入口", async () => {
        const restoreSuspendedToday = vi.fn(async () => 0);
        const openMaintenance = vi.fn();
        render(RecoveryPage, {
            props: {
                i18n: {
                    recoveryCenter: {
                        title: "待处理与恢复",
                        subtitle: "从留下的现场继续",
                        loading: "加载中",
                        refresh: "刷新",
                        refreshing: "刷新中",
                        retry: "重试",
                        loadFailed: "${error}",
                        refreshFailed: "${error}",
                        empty: "已全部完成",
                        startLearning: "开始",
                        suspendedTitle: "今日暂缓",
                        suspendedCount: "${count} 张卡今天暂缓",
                        todayOnly: "仅影响今天",
                        suspendedDescription: "暂缓是可逆的",
                        restoreSuspendedToday: "一键恢复今日暂缓",
                        restoringSuspendedToday: "恢复中…",
                        restoreSuspendedFailed: "恢复失败：${error}",
                        openMaintenance: "打开维护页",
                        noUnknownRating: "不会重复评分",
                    },
                },
                load: vi.fn().mockResolvedValue({ aiJobs: [], inboxCount: 0, suspendedCount: 3, session: null }),
                openAI: vi.fn(),
                openDeck: vi.fn(),
                openInbox: vi.fn(),
                openMaintenance,
                openReview: vi.fn(),
                openOnboarding: vi.fn(),
                restoreSuspendedToday,
            } as any,
        });

        const restoreBtn = await screen.findByRole("button", { name: "一键恢复今日暂缓" });
        await fireEvent.click(restoreBtn);
        await waitFor(() => expect(restoreSuspendedToday).toHaveBeenCalledTimes(1));
        expect(openMaintenance).not.toHaveBeenCalled();
    });
});
