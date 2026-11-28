import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import zh from "../public/i18n/zh-CN.json";
import { defaultSettings } from "../src/core/settings";
import Settings from "../src/ui/settings.svelte";
import { lvBlockAssistant } from "../src/libs/notice";

vi.mock("svelte/transition", () => ({ fade: () => ({ duration: 0, css: () => "" }) }));
vi.mock("siyuan", () => ({ showMessage: vi.fn(), openTab: vi.fn() }));
vi.mock("../src/api/riff", () => ({
    createRiffDeck: vi.fn(),
    getRiffDecks: vi.fn().mockResolvedValue([]),
    getRiffCards: vi.fn().mockResolvedValue({ blocks: [] }),
    renameRiffDeck: vi.fn(),
    removeRiffDeck: vi.fn(),
}));
vi.mock("../src/api/due-shared", () => ({
    dueCache: { get: vi.fn().mockResolvedValue({ unreviewedCount: 0, cards: [] }) },
    invalidateDueCache: vi.fn(),
}));
vi.mock("../src/api/siyuan", () => ({
    getNotebooks: vi.fn().mockResolvedValue([]),
    sqlQuery: vi.fn().mockResolvedValue([]),
    getBlockDOM: vi.fn(),
    getBlockAttrs: vi.fn(),
}));

describe("Wave 1 唯一块助手收编与设置面板收口回归", () => {
    beforeEach(() => {
        document.body.innerHTML = "";
        Object.defineProperty(window, "innerWidth", { value: 1280, configurable: true });
        Object.defineProperty(window, "innerHeight", { value: 800, configurable: true });
        Object.defineProperty(window, "siyuan", {
            configurable: true,
            value: { languages: { cancel: "取消" } },
        });
    });

    afterEach(() => {
        cleanup();
        lvBlockAssistant.setEnabled(false);
        document.querySelectorAll(".lv-bam, .lv-bam-mobile-mask, #lv-shared-block-capsule").forEach(el => el.remove());
        vi.restoreAllMocks();
    });

    it("[A1] openPluginBlockActionCenter 直接交由共享 lvBlockAssistant.openMenu 打开唯一 --b3-* 菜单", async () => {
        const { openPluginBlockActionCenter } = await import("@/bootstrap/editor-qa-init");
        lvBlockAssistant.setEnabled(true);
        const leaderDispose = lvBlockAssistant.ensureLeader("siyuan-lv-cards");
        const openSpy = vi.spyOn(lvBlockAssistant, "openMenu");

        const heading = document.createElement("div");
        heading.setAttribute("data-node-id", "blk-heading-1");
        heading.setAttribute("data-type", "NodeHeading");
        heading.textContent = "测试标题";
        document.body.appendChild(heading);

        const plugin: any = {
            i18n: {},
            isUnloaded: false,
            isUnloading: false,
            settings: defaultSettings(),
            showNotice: vi.fn(),
        };

        await openPluginBlockActionCenter(plugin, "blk-heading-1", heading);
        expect(openSpy).toHaveBeenCalledWith("blk-heading-1", heading);
        leaderDispose();
    });

    it("[A2] index.scss 已剥离重复 .lv-card-badge-pill 与 .lv-bam 样式，避免与共享底座冲突", () => {
        const scss = readFileSync(resolve(import.meta.dirname, "../src/index.scss"), "utf8");
        expect(scss).not.toContain(".lv-bam {");
        expect(scss).not.toContain(".lv-card-badge-pill {");
    });

    it("[A3] 设置页已收敛重复块助手动作面板，直达 lvBlockAssistant.openStoreDialog()", async () => {
        const openStoreSpy = vi.spyOn(lvBlockAssistant, "openStoreDialog").mockImplementation(() => {});
        const settings = defaultSettings();

        const { container } = render(Settings, {
            props: {
                ctx: {
                    i18n: zh,
                    settings,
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
                },
            },
        });

        expect(container.querySelector(".lv-settings-action-panel")).toBeNull();
        expect(container.querySelector(".lv-priority-pill")).toBeNull();
        const storeBtn = await screen.findByRole("button", { name: /打开块助手功能库/ });
        await fireEvent.click(storeBtn);
        expect(openStoreSpy).toHaveBeenCalledTimes(1);
    });
});
