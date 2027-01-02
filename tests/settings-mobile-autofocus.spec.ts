import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/svelte";
import zh from "../public/i18n/zh-CN.json";
import { defaultSettings } from "../src/core/settings";

const fakes = vi.hoisted(() => ({
    detectSqlite: vi.fn(),
    confirm: vi.fn(),
    getNotebooks: vi.fn(),
    createNotebook: vi.fn(),
    createDoc: vi.fn(),
    sqlQuery: vi.fn(),
    getDecks: vi.fn(),
    getCards: vi.fn(),
    createDeck: vi.fn(),
    addCards: vi.fn(),
    setBlockAttrs: vi.fn(),
}));

vi.mock("siyuan", () => ({ showMessage: vi.fn() }));
vi.mock("../src/api/anki-host", () => ({ detectSqlite: fakes.detectSqlite, openSqliteFile: vi.fn() }));
vi.mock("../src/libs/dialog", () => ({ confirmDialog: vi.fn(), confirmDialogBool: fakes.confirm }));
vi.mock("../src/api/siyuan", () => ({
    getNotebooks: fakes.getNotebooks,
    createNotebook: fakes.createNotebook,
    createDocWithMd: fakes.createDoc,
    sqlQuery: fakes.sqlQuery,
    setBlockAttrs: fakes.setBlockAttrs,
}));
vi.mock("../src/api/riff", () => ({
    createRiffDeck: fakes.createDeck,
    getRiffDecks: fakes.getDecks,
    getRiffCards: fakes.getCards,
}));
vi.mock("../src/api/due-shared", () => ({
    addRiffCards: fakes.addCards,
    enrollCardsDualTrack: vi.fn(),
    formatRiffCardEntryError: (_e: unknown, _t: unknown, message: string) => message,
}));

import Settings from "../src/ui/settings.svelte";

function makeCtx() {
    return {
        i18n: zh,
        settings: defaultSettings(),
        save: vi.fn(async () => {}),
        close: vi.fn(),
        exportRevlog: vi.fn(),
        clearRevlog: vi.fn(),
        backup: { export: vi.fn(), restore: vi.fn(async () => {}) },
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

const originalMatchMedia = window.matchMedia;
function stubMatchMedia(impl: ((query: string) => boolean) | "throw" | null) {
    if (impl === null) {
        Object.defineProperty(window, "matchMedia", { configurable: true, writable: true, value: undefined });
        return;
    }
    const fn = (query: string) => {
        if (impl === "throw") throw new Error("matchMedia unavailable");
        return {
            matches: impl(query),
            media: query,
            onchange: null,
            addListener: () => {},
            removeListener: () => {},
            addEventListener: () => {},
            removeEventListener: () => {},
            dispatchEvent: () => false,
        };
    };
    Object.defineProperty(window, "matchMedia", { configurable: true, writable: true, value: fn });
}

beforeEach(() => {
    vi.clearAllMocks();
    fakes.detectSqlite.mockReturnValue({ available: false });
    fakes.confirm.mockResolvedValue(true);
    fakes.getNotebooks.mockResolvedValue([]);
    fakes.getDecks.mockResolvedValue([]);
    fakes.getCards.mockResolvedValue({ blocks: [], total: 0, pageCount: 0 });
    fakes.sqlQuery.mockResolvedValue([]);
});

afterEach(() => {
    cleanup();
    if (originalMatchMedia) {
        Object.defineProperty(window, "matchMedia", { configurable: true, writable: true, value: originalMatchMedia });
    } else {
        Object.defineProperty(window, "matchMedia", { configurable: true, writable: true, value: undefined });
    }
});

describe("settings 移动端打开不自动聚焦搜索框", () => {
    for (const [label, activeQuery] of [
        ["pointer: coarse", "(pointer: coarse)"],
        ["max-width: 680px", "(max-width: 680px)"],
    ]) {
        it(`${label}：聚焦设置容器，搜索框保持未聚焦`, async () => {
            stubMatchMedia((query) => query === activeQuery);
            const view = render(Settings, { ctx: makeCtx() as any });
            const root = view.container.querySelector(".lv-settings") as HTMLElement;
            const input = view.container.querySelector(".lv-searchbar input") as HTMLInputElement;
            expect(root).toBeTruthy();
            expect(input).toBeTruthy();
            expect(root.getAttribute("tabindex")).toBe("-1");
            await waitFor(() => expect(document.activeElement).toBe(root));
            expect(document.activeElement).not.toBe(input);
        });
    }

    it("桌面端（matchMedia 均不匹配）保留原自动聚焦搜索框行为", async () => {
        stubMatchMedia(() => false);
        const view = render(Settings, { ctx: makeCtx() as any });
        const input = view.container.querySelector(".lv-searchbar input") as HTMLInputElement;
        await waitFor(() => expect(document.activeElement).toBe(input));
    });

    it("matchMedia 不可用/抛错时按桌面端兜底聚焦搜索框", async () => {
        for (const impl of [null, "throw"] as const) {
            stubMatchMedia(impl);
            const view = render(Settings, { ctx: makeCtx() as any });
            const input = view.container.querySelector(".lv-searchbar input") as HTMLInputElement;
            await waitFor(() => expect(document.activeElement).toBe(input));
            view.unmount();
        }
    });
});

describe("T-P1-05（BX-4）settings live previews for appearance and review settings", () => {
    it("renders answer and appearance previews from current settings values", () => {
        stubMatchMedia(() => false);
        const ctx = makeCtx();
        ctx.settings = {
            ...defaultSettings(),
            ratingStyle: "three",
            ratingKeyScheme: "number",
            timeoutMode: "forget",
            timeoutSeconds: 45,
            typingEnabled: true,
            choiceEnabled: true,
            ratingDensity: "compact",
            hideMetaUntilAnswer: true,
            cardMaxWidth: 640,
            cardFontScale: 1.2,
        };
        const view = render(Settings, { ctx: ctx as any });

        const answer = view.container.querySelector('[data-lv="settings-answer-preview"]') as HTMLElement;
        expect(answer).toBeTruthy();
        expect(answer.dataset.ratingStyle).toBe("three");
        expect(answer.dataset.ratingScheme).toBe("number");
        expect(answer.dataset.timeoutMode).toBe("forget");
        const keys = Array.from(answer.querySelectorAll(".lv-settings-preview-key")).map(el => el.textContent?.trim());
        expect(keys).toEqual(["1", "2", "3"]);
        expect(answer.querySelector('[data-lv="settings-preview-timeout"]')?.textContent).toContain("45s");
        expect(answer.querySelector('[data-lv="settings-preview-timeout"]')?.textContent).toContain("到点揭示并提醒自评");
        expect(answer.querySelector('[data-lv="settings-preview-typing"]')).toBeTruthy();
        expect(answer.querySelector('[data-lv="settings-preview-choice"]')).toBeTruthy();

        const appearance = view.container.querySelector('[data-lv="settings-appearance-preview"]') as HTMLElement;
        expect(appearance).toBeTruthy();
        expect(appearance.dataset.density).toBe("compact");
        expect(appearance.dataset.hideMeta).toBe("true");
        expect(appearance.querySelector('[data-lv="settings-preview-meta"]')).toBeNull();
        expect(appearance.style.maxWidth).toBe("220px");
        expect(appearance.style.fontSize).toBe("1.2em");
    });

    it("updates previews immediately when rating style, key scheme and density change", async () => {
        stubMatchMedia(() => false);
        const view = render(Settings, { ctx: makeCtx() as any });
        const answer = view.container.querySelector('[data-lv="settings-answer-preview"]') as HTMLElement;
        const appearance = view.container.querySelector('[data-lv="settings-appearance-preview"]') as HTMLElement;

        // 默认四档 + 双键位
        expect(Array.from(answer.querySelectorAll(".lv-settings-preview-key")).map(el => el.textContent?.trim()))
            .toEqual(["1/J", "2/K", "3/L", "4/;"]);
        expect(appearance.dataset.density).toBe("cozy");
        expect(appearance.querySelector('[data-lv="settings-preview-meta"]')).toBeTruthy();

        // 切换到三档 + 数字键 → 作答预览立刻从 4 枚按钮变为 3 枚并显示数字键
        const radioByText = (label: string) =>
            Array.from(view.container.querySelectorAll<HTMLElement>('[role="radio"]')).find(el => el.textContent?.trim() === label) as HTMLElement;
        await fireEvent.click(radioByText(zh.settings.ratingThree));
        await fireEvent.click(radioByText(zh.settings.ratingKeySchemeNumber));
        await waitFor(() => expect(answer.dataset.ratingStyle).toBe("three"));
        expect(answer.dataset.ratingScheme).toBe("number");
        expect(Array.from(answer.querySelectorAll(".lv-settings-preview-key")).map(el => el.textContent?.trim()))
            .toEqual(["1", "2", "3"]);

        // 外观密度切到紧凑 → 预览卡参数即时变化
        await fireEvent.click(radioByText(zh.settings.densityCompact));
        await waitFor(() => expect(appearance.dataset.density).toBe("compact"));
        expect(appearance.style.padding).not.toBe("");
    });
});
