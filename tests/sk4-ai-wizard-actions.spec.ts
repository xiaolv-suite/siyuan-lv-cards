/**
 * SK4 UI 回归：失败动作按类别呈现，且重试沿用原输入。
 * - quota/auth：不出现「重试」，出现「打开 AI 设置」；
 * - network：出现「重试」，点击后同一份材料再次请求；
 * - canceled：静默，不提示重试。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import AIWizard from "../src/ui/ai-wizard.svelte";

vi.mock("svelte/transition", () => ({ fade: () => ({ duration: 0, css: () => "" }) }));

const aiMocks = vi.hoisted(() => ({ cls: "network", canceled: false }));
vi.mock("@/api/ai", () => ({
    classifyAiFailure: () => ({ cls: aiMocks.cls, detail: aiMocks.cls }),
    failureActionFor: (cls: string) => (cls === "quota" || cls === "auth" || cls === "unknown" ? "settings"
        : cls === "network" || cls === "server" || cls === "rate-limit" ? "retry"
            : cls === "privacy" || cls === "parse" ? "source" : "none"),
    isAICanceled: () => aiMocks.canceled,
}));

const { getRiffDecks } = vi.hoisted(() => ({ getRiffDecks: vi.fn() }));
vi.mock("@/api/riff", () => ({ getRiffDecks, createRiffDeck: vi.fn() }));
vi.mock("siyuan", () => ({ showMessage: vi.fn() }));

function mockMessage(path: string): any {
    const fn = () => path;
    return new Proxy(fn, {
        get(_target, property) {
            if (property === "replace") return (search: string, replacement: string) => path.replace(search, replacement);
            if (property === "toString" || property === "valueOf" || property === Symbol.toPrimitive) return () => path;
            if (property === "then") return undefined;
            return mockMessage(`${path}.${String(property)}`);
        },
        apply: () => path,
    });
}
const mockI18n = mockMessage("t");

async function sendFromStep1() {
    await fireEvent.click(await screen.findByRole("button", { name: /t.aiWizard.generate/ }));
    await fireEvent.click(screen.getByRole("checkbox"));
    await fireEvent.click(screen.getByRole("button", { name: /t.aiWizard.preflightConfirm/ }));
}

describe("SK4 AI 向导：失败动作与输入保留", () => {
    beforeEach(() => {
        aiMocks.cls = "network";
        aiMocks.canceled = false;
        getRiffDecks.mockResolvedValue([{ id: "deck-a", name: "Default" }]);
        Object.defineProperty(window, "siyuan", {
            configurable: true,
            value: { languages: { confirm: "Confirm", cancel: "Cancel" } },
        });
    });
    afterEach(cleanup);

    it("额度耗尽：明确文案 + 打开设置，不出现重试，材料仍在", async () => {
        aiMocks.cls = "quota";
        const generate = vi.fn().mockRejectedValue(new Error("HTTP 402 insufficient_quota"));
        const openSettings = vi.fn();
        render(AIWizard, {
            i18n: mockI18n,
            generate,
            onCreate: vi.fn(),
            onClose: vi.fn(),
            closeLabel: "Close",
            initialSource: "This is test lecture notes with enough content to review.",
            openSettings,
        });
        await sendFromStep1();
        await waitFor(() => expect(generate).toHaveBeenCalledTimes(1));
        expect(await screen.findByText("t.aiError.quota")).toBeTruthy();
        expect(screen.queryByRole("button", { name: "t.aiError.retry" })).toBeNull();
        await fireEvent.click(screen.getByRole("button", { name: "t.aiError.openSettings" }));
        expect(openSettings).toHaveBeenCalledTimes(1);
        expect((screen.getByPlaceholderText(/t.aiWizard.sourceEditHint/) as HTMLTextAreaElement).value)
            .toContain("test lecture notes");
    });

    it("临时失败：出现重试，点击后同一份材料再请求一次", async () => {
        aiMocks.cls = "network";
        const generate = vi.fn()
            .mockRejectedValueOnce(new Error("Failed to fetch"))
            .mockResolvedValueOnce({ cards: [{ q: "Q1", a: "A1" }], jobId: "job-1", gen: { model: "m", provider: "p" } });
        render(AIWizard, {
            i18n: mockI18n,
            generate,
            onCreate: vi.fn(),
            onClose: vi.fn(),
            closeLabel: "Close",
            initialSource: "This is test lecture notes with enough content to review.",
        });
        await sendFromStep1();
        expect(await screen.findByText("t.aiError.network")).toBeTruthy();
        expect((screen.getByPlaceholderText(/t.aiWizard.sourceEditHint/) as HTMLTextAreaElement).value)
            .toContain("test lecture notes");
        await fireEvent.click(screen.getByRole("button", { name: "t.aiError.retry" }));
        await waitFor(() => expect(generate).toHaveBeenCalledTimes(2));
        // 第二次请求仍带原文材料（不丢输入）
        expect(String(generate.mock.calls[1][0])).toContain("test lecture notes");
        expect(await screen.findByDisplayValue("Q1")).toBeTruthy();
    });

    it("取消：静默，不提示重试也没有错误文案", async () => {
        aiMocks.canceled = true;
        const generate = vi.fn().mockRejectedValue(new Error("AI canceled"));
        render(AIWizard, {
            i18n: mockI18n,
            generate,
            onCreate: vi.fn(),
            onClose: vi.fn(),
            closeLabel: "Close",
            initialSource: "This is test lecture notes with enough content to review.",
        });
        await sendFromStep1();
        await waitFor(() => expect(generate).toHaveBeenCalledTimes(1));
        expect(screen.queryByRole("button", { name: "t.aiError.retry" })).toBeNull();
        expect(screen.queryByText("t.aiError.canceled")).toBeNull();
    });
});
