/**
 * topic#136 UI：custom 缺 Key 自动回退时，工作台与向导不再误报「尚未配置」，
 * 并明确提示当前自动使用思源内置 AI（原自定义端点缺 Key / 未填写）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import zh from "../public/i18n/zh-CN.json";
import StudioWorkbench from "../src/ui/studio-workbench.svelte";
import AIWizard from "../src/ui/ai-wizard.svelte";
import AIWizardStub from "./stubs/AIWizardStub.svelte";

vi.mock("svelte/transition", () => ({ fade: () => ({ duration: 0, css: () => "" }) }));
const { getRiffDecks, createRiffDeck } = vi.hoisted(() => ({ getRiffDecks: vi.fn(), createRiffDeck: vi.fn() }));
vi.mock("@/api/riff", () => ({ getRiffDecks, createRiffDeck }));
vi.mock("@/api/ai", () => ({ classifyAiFailure: () => ({ cls: "network" }), isAICanceled: () => false, failureActionFor: () => "retry" }));
vi.mock("siyuan", () => ({ showMessage: vi.fn() }));

beforeEach(() => {
    getRiffDecks.mockReset().mockResolvedValue([]);
    createRiffDeck.mockReset();
    Object.defineProperty(window, "siyuan", { configurable: true, value: { languages: { cancel: "Cancel", confirm: "Save" } } });
});

afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
});

describe("topic#136 · 工作台自动回退提示", () => {
    it("aiConfigured=true + aiAutoFallback：不再显示「尚未配置」，显示自动使用内置 AI 说明", async () => {
        const openSettings = vi.fn();
        render(StudioWorkbench, {
            i18n: zh,
            aiConfigured: true,
            aiEffectiveMode: "siyuan",
            aiAutoFallback: true,
            aiFallbackReason: "key-missing",
            openSettings,
            openOnboarding: vi.fn(),
            loadQuickCard: vi.fn(async () => ({ Component: AIWizardStub, props: {} })),
            loadWizard: vi.fn(async () => ({ Component: AIWizardStub, props: {} })),
            isActive: false,
        });

        await fireEvent.click(screen.getByRole("button", { name: /AI 辅助/ }));
        expect((await screen.findAllByText(zh.aiAutoFallbackKeyTitle)).length).toBeGreaterThan(0);
        expect(screen.getAllByText(zh.aiAutoFallbackDesc).length).toBeGreaterThan(0);
        expect(screen.queryByText(/尚未配置 AI 模型/)).toBeNull();
        // 仍保留前往设置入口（用户可显式切到内置 AI / 补 Key）
        await fireEvent.click(screen.getByRole("button", { name: /前往设置配置/ }));
        expect(openSettings).toHaveBeenCalledOnce();
    });

    it("aiConfigured=false（内置也不可用）保留原配置引导", async () => {
        render(StudioWorkbench, {
            i18n: zh,
            aiConfigured: false,
            openSettings: vi.fn(),
            openOnboarding: vi.fn(),
            loadQuickCard: vi.fn(async () => ({ Component: AIWizardStub, props: {} })),
            loadWizard: vi.fn(async () => ({ Component: AIWizardStub, props: {} })),
            isActive: false,
        });
        await fireEvent.click(screen.getByRole("button", { name: /AI 辅助/ }));
        expect((await screen.findAllByText(/尚未配置 AI 模型/)).length).toBeGreaterThan(0);
    });
});

describe("topic#136 · AI 向导自动回退提示（非嵌入弹窗模式）", () => {
    it("custom 缺 Key 自动回退：显示说明且不显示未配置横幅", async () => {
        render(AIWizard, {
            i18n: zh,
            generate: vi.fn(),
            onCreate: vi.fn(),
            onClose: vi.fn(),
            closeLabel: "Close",
            aiConfigured: true,
            aiMode: "custom",
            aiEffectiveMode: "siyuan",
            aiAutoFallback: true,
            aiFallbackReason: "key-missing",
        });
        expect(await screen.findByText(zh.aiAutoFallbackKeyTitle)).toBeTruthy();
        expect(screen.getByText(zh.aiAutoFallbackDesc)).toBeTruthy();
        expect(screen.queryByText(/尚未配置 AI 模型/)).toBeNull();
    });

    it("custom 缺端点自动回退：使用缺端点说明", async () => {
        render(AIWizard, {
            i18n: zh,
            generate: vi.fn(),
            onCreate: vi.fn(),
            onClose: vi.fn(),
            closeLabel: "Close",
            aiConfigured: true,
            aiMode: "custom",
            aiEffectiveMode: "siyuan",
            aiAutoFallback: true,
            aiFallbackReason: "endpoint-missing",
        });
        expect(await screen.findByText(zh.aiAutoFallbackEndpointTitle)).toBeTruthy();
    });
});
