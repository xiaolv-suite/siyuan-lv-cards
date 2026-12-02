import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import zh from "../public/i18n/zh-CN.json";
import { defaultSettings } from "../src/core/settings";
import AIWizard from "../src/ui/ai-wizard.svelte";
import Settings from "../src/ui/settings.svelte";

const mocks = vi.hoisted(() => ({
    getRiffDecks: vi.fn(),
    createRiffDeck: vi.fn(),
    aiChat: vi.fn(),
    detectSqlite: vi.fn(),
    getNotebooks: vi.fn(),
}));

vi.mock("svelte/transition", () => ({ fade: () => ({ duration: 0, css: () => "" }) }));
vi.mock("siyuan", () => ({ showMessage: vi.fn() }));
vi.mock("@/api/riff", () => ({
    getRiffDecks: mocks.getRiffDecks,
    createRiffDeck: mocks.createRiffDeck,
    getRiffCards: vi.fn(),
}));
vi.mock("@/api/ai", async importOriginal => {
    const actual = await importOriginal<typeof import("../src/api/ai")>();
    return {
        ...actual,
        aiChat: mocks.aiChat,
    };
});
vi.mock("../src/api/anki-host", () => ({
    detectSqlite: mocks.detectSqlite,
    openSqliteFile: vi.fn(),
}));
vi.mock("../src/libs/dialog", () => ({
    confirmDialog: vi.fn(),
    confirmDialogBool: vi.fn(async () => false),
}));
vi.mock("../src/api/siyuan", () => ({
    getNotebooks: mocks.getNotebooks,
    createNotebook: vi.fn(),
    createDocWithMd: vi.fn(),
    sqlQuery: vi.fn(),
    setBlockAttrs: vi.fn(),
}));
vi.mock("../src/api/due-shared", () => ({
    addRiffCards: vi.fn(),
    formatRiffCardEntryError: (_e: unknown, _t: unknown, message: string) => message,
}));

function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

function makeSettingsCtx() {
    const s = defaultSettings();
    s.aiMode = "custom";
    s.aiEndpoint = "https://api.example.com/v1";
    s.aiModel = "gpt-4o-mini";
    return {
        i18n: zh,
        settings: s,
        save: vi.fn(),
        close: vi.fn(),
        exportRevlog: vi.fn(),
        clearRevlog: vi.fn(),
        redetectV2: vi.fn(async () => ""),
        getV2Status: vi.fn(() => ""),
        getSuspendedCount: vi.fn(() => 0),
        restoreAllSuspended: vi.fn(),
        testAnkiClient: vi.fn(async () => ""),
        storageStats: vi.fn(() => []),
        exportSettings: vi.fn(),
        getNotebooks: vi.fn(async () => []),
        exportRevlogCsv: vi.fn(),
        importRevlogCsv: vi.fn(async () => ({ added: 0, skipped: 0 })),
        importRevlogMerge: vi.fn(async () => ({ added: 0, skipped: 0, forks: 0 })),
    };
}

describe("AI 等待页补漏与主页术语微润回归", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.getRiffDecks.mockResolvedValue([{ id: "deck-a", name: "Default" }]);
        mocks.detectSqlite.mockReturnValue({ available: true });
        mocks.getNotebooks.mockResolvedValue([]);
        Object.defineProperty(window, "siyuan", {
            configurable: true,
            value: { languages: { cancel: "取消", confirm: "确定" } },
        });
    });

    afterEach(() => {
        cleanup();
    });

    it("AIWizard Step 2 单卡重新生成展示紧凑 .lv-ai-thinking，并支持 AbortSignal 真取消", async () => {
        const gen = { mode: "custom" as const, modelId: "test", templateHash: "tpl" };
        const regenDeferred = deferred<{ cards: { q: string; a: string }[]; jobId: string; gen: typeof gen }>();
        const generate = vi.fn()
            .mockResolvedValueOnce({
                cards: [{ q: "原始问题", a: "原始答案" }],
                jobId: "job-1",
                gen,
            })
            .mockImplementationOnce(() => regenDeferred.promise);

        const view = render(AIWizard, {
            i18n: zh,
            generate,
            onCreate: vi.fn(),
            onClose: vi.fn(),
            initialSource: "间隔重复复习原理与主动回忆机制。",
        });

        // Step 1 -> 预检确认 -> 生成进入 Step 2
        await fireEvent.click(await screen.findByRole("button", { name: /生成/ }));
        await fireEvent.click(screen.getByRole("checkbox", { name: zh.aiWizard.preflightConsent }));
        await fireEvent.click(screen.getByRole("button", { name: zh.aiWizard.preflightConfirm }));
        await screen.findByDisplayValue("原始问题");

        // 点击单卡重生成按钮
        const regenBtn = screen.getByRole("button", { name: zh.aiWizard.regenerate }) as HTMLButtonElement;
        vi.useFakeTimers();
        try {
            await fireEvent.click(regenBtn);

            expect(generate).toHaveBeenCalledTimes(2);
            const signal = generate.mock.calls[1][2]?.signal as AbortSignal | undefined;
            expect(signal).toBeTruthy();
            expect(signal?.aborted).toBe(false);

            // 挂载紧凑设计态 .lv-ai-thinking，按钮图标进入旋转态，且已注入全局样式
            const thinkingCard = view.container.querySelector(".lv-aiwiz-card .lv-ai-thinking.lv-ai-thinking--compact");
            expect(thinkingCard).toBeTruthy();
            expect(document.getElementById("lv-chunk-style-lv-kit-ai-hub")?.textContent).toContain(".lv-ai-thinking");
            expect(thinkingCard?.textContent).toContain("已思考 0 秒");
            expect(thinkingCard?.textContent).toContain("正在重新生成 #1");
            expect(regenBtn.querySelector(".lv-aiwiz-regen-spin")).toBeTruthy();

            await vi.advanceTimersByTimeAsync(4100);
            expect(thinkingCard?.textContent).toContain("已思考 4 秒");
            expect(thinkingCard?.textContent).toContain("正在提炼关键知识点与高频易错点");

            // 点击卡片内取消按钮：真中止 AbortSignal，立即关闭等待卡并保留原始候选
            const cancelBtn = thinkingCard!.querySelector(".lv-ai-thinking__cancel") as HTMLButtonElement;
            expect(cancelBtn).toBeTruthy();
            await fireEvent.click(cancelBtn);

            expect(signal?.aborted).toBe(true);
            expect(view.container.querySelector(".lv-aiwiz-card .lv-ai-thinking")).toBeNull();
            expect(screen.getByDisplayValue("原始问题")).toBeTruthy();
        } finally {
            vi.useRealTimers();
        }

        // 迟到响应不得覆盖已取消的草稿
        regenDeferred.resolve({
            cards: [{ q: "迟到新问题", a: "迟到新答案" }],
            jobId: "job-late",
            gen,
        });
        await waitFor(() => expect(screen.queryByDisplayValue("迟到新问题")).toBeNull());
        expect(screen.getByDisplayValue("原始问题")).toBeTruthy();
    });

    it("设置中心测试 AI 连接展示紧凑 .lv-ai-thinking，并支持 AbortSignal 真取消", async () => {
        const pingDeferred = deferred<string>();
        mocks.aiChat.mockImplementationOnce(() => pingDeferred.promise);

        const view = render(Settings, { ctx: makeSettingsCtx() });
        const aiSection = view.container.querySelector("#sec-aiSection") as HTMLElement | null;
        expect(aiSection).toBeTruthy();
        const testBtn = Array.from(aiSection!.querySelectorAll("button"))
            .find(btn => btn.textContent?.includes("测试 AI 连接")) as HTMLButtonElement | undefined;
        expect(testBtn).toBeTruthy();
        await fireEvent.click(testBtn!);

        expect(mocks.aiChat).toHaveBeenCalledOnce();
        const opts = mocks.aiChat.mock.calls[0][3] as { timeoutMs?: number; signal?: AbortSignal };
        expect(opts.timeoutMs).toBe(10000);
        expect(opts.signal).toBeTruthy();
        expect(opts.signal?.aborted).toBe(false);

        const thinkingCard = view.container.querySelector("#sec-aiSection .lv-ai-thinking.lv-ai-thinking--compact");
        expect(thinkingCard).toBeTruthy();
        expect(thinkingCard?.textContent).toContain("已思考");
        expect(thinkingCard?.textContent).toContain("取消测试");

        // 点击取消测试：中止 AbortSignal，收起等待卡，丢弃迟到响应
        const cancelBtn = thinkingCard!.querySelector(".lv-ai-thinking__cancel") as HTMLButtonElement;
        await fireEvent.click(cancelBtn);

        expect(opts.signal?.aborted).toBe(true);
        expect(view.container.querySelector("#sec-aiSection .lv-ai-thinking")).toBeNull();

        pingDeferred.resolve("pong");
        await Promise.resolve();
        expect(view.container.textContent).not.toContain("连接成功：服务商响应正常");
    });

    it("主页待复习横幅已合并进主卡且突击按钮保留柔和化术语", () => {
        expect(zh.dashboard.cramAll).toBe("突击快刷（不改排期）");
        const dashboardSrc = readFileSync(resolve(import.meta.dirname, "../src/ui/dashboard.svelte"), "utf8");
        expect(dashboardSrc).not.toContain("lv-session-due-banner");
        expect(dashboardSrc).not.toContain("lv-session-resume-banner");
        expect(dashboardSrc).not.toContain("根据 FSRS 记忆曲线算法");
        expect(dashboardSrc).not.toContain("Cram 考前突击快刷（不改排期）");
    });
});
