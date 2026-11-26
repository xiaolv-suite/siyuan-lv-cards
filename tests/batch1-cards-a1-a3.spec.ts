import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "@testing-library/svelte";
import zh from "../public/i18n/zh-CN.json";
import { defaultSettings } from "../src/core/settings";
import Settings from "../src/ui/settings.svelte";
import { closeBlockActionMenu, openBlockActionMenu } from "../src/ui/block-action-menu";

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

const createAnchor = () => {
    const anchor = document.createElement("button");
    anchor.className = "lv-card-badge-pill";
    anchor.getBoundingClientRect = () => ({
        top: 100,
        bottom: 122,
        left: 200,
        right: 280,
        width: 80,
        height: 22,
        x: 200,
        y: 100,
        toJSON: () => {},
    }) as DOMRect;
    document.body.appendChild(anchor);
    return anchor;
};

describe("Batch 1 闪卡 A1–A3 菜单对齐与设置联动回归", () => {
    beforeEach(() => {
        closeBlockActionMenu();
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
        closeBlockActionMenu();
        delete (window as any).__LV_BLOCK_ASSISTANT__;
        vi.restoreAllMocks();
        vi.resetModules();
    });

    it("[A1] openPluginBlockActionCenter 对折叠/副本双胞胎双向去重，并对 cut-block/delete-block 标危险且沉底隔离", async () => {
        const { openPluginBlockActionCenter } = await import("@/bootstrap/editor-qa-init");
        const { lvBlockAssistant } = await import("@/libs/notice");
        lvBlockAssistant.setEnabled(true);

        const origGetActions = lvBlockAssistant.getActions.bind(lvBlockAssistant);
        const origGetStoreConfig = lvBlockAssistant.getStoreConfig.bind(lvBlockAssistant);
        vi.spyOn(lvBlockAssistant, "getActions").mockImplementation(() => ([
            { id: "toggle-fold-block", group: "native", label: "旧折叠", glyph: "📂", installed: true, execute: vi.fn() },
            { id: "toggle-block-fold", group: "native", label: "折叠 / 展开子分支", glyph: "📂", installed: true, execute: vi.fn() },
            { id: "native-clone-block", group: "organization", label: "旧克隆", glyph: "📑", installed: true, execute: vi.fn() },
            { id: "duplicate-block", group: "organization", label: "制作副本", glyph: "📑", installed: true, execute: vi.fn() },
            // 故意省略 destructive: true，验证 editor-qa-init 对 cut-block 与 delete-block 兜底标记危险
            { id: "cut-block", group: "organization", label: "剪切块", glyph: "✂️", installed: true, execute: vi.fn() },
            { id: "delete-block", group: "native", label: "删除块", glyph: "🗑️", installed: true, execute: vi.fn() },
        ] as any));
        vi.spyOn(lvBlockAssistant, "getStoreConfig").mockImplementation(() => ({
            version: 1,
            enabledActionIds: [],
            pinnedActionIds: ["duplicate-block", "cut-block"],
        }));

        const heading = document.createElement("div");
        heading.setAttribute("data-node-id", "blk-heading-1");
        heading.setAttribute("data-type", "NodeHeading");
        heading.textContent = "测试标题";
        document.body.appendChild(heading);

        const anchor = createAnchor();
        const plugin: any = {
            i18n: {},
            isUnloaded: false,
            isUnloading: false,
            settings: { blockActionPreferences: { disabledActionIds: [], pinnedActionIds: [] } },
            showNotice: vi.fn(),
        };

        await openPluginBlockActionCenter(plugin, "blk-heading-1", anchor);

        const menu = document.querySelector(".lv-bam") as HTMLElement;
        expect(menu).toBeTruthy();

        // 1. 折叠与副本均只保留新标准 ID，不重复渲染旧 ID
        expect(menu.querySelectorAll('.lv-bam__item[data-action-id="toggle-block-fold"]')).toHaveLength(1);
        expect(menu.querySelectorAll('.lv-bam__item[data-action-id="toggle-fold-block"]')).toHaveLength(0);
        expect(menu.querySelectorAll('.lv-bam__item[data-action-id="duplicate-block"]')).toHaveLength(1);
        expect(menu.querySelectorAll('.lv-bam__item[data-action-id="native-clone-block"]')).toHaveLength(0);

        // 2. 危险项不得进入顶部快捷栏，且统一标 danger 并沉底在危险分隔线下方
        expect(menu.querySelector('.lv-bam__quick-bar [data-action-id="cut-block"]')).toBeNull();
        expect(menu.querySelector('.lv-bam__quick-bar [data-action-id="duplicate-block"]')).toBeTruthy();

        const dangerDivider = menu.querySelector(".lv-bam__divider--danger");
        const dangerSection = menu.querySelector(".lv-bam__section--danger");
        expect(dangerDivider).toBeTruthy();
        expect(dangerSection).toBeTruthy();
        expect(dangerDivider?.nextElementSibling).toBe(dangerSection);

        const sections = Array.from(menu.querySelectorAll(".lv-bam__section"));
        expect(sections.at(-1)).toBe(dangerSection);

        const cutBtn = dangerSection!.querySelector('[data-action-id="cut-block"]');
        const delBtn = dangerSection!.querySelector('[data-action-id="delete-block"]');
        expect(cutBtn?.classList.contains("lv-bam__item--danger")).toBe(true);
        expect(delBtn?.classList.contains("lv-bam__item--danger")).toBe(true);

        void origGetActions;
        void origGetStoreConfig;
    });

    it("[A1] 动态折展文案同时覆盖 toggle-fold-block 与 toggle-block-fold", () => {
        for (const foldId of ["toggle-fold-block", "toggle-block-fold"] as const) {
            const anchor = createAnchor();
            const ext = foldId === "toggle-block-fold"
                ? [{ id: "toggle-block-fold", group: "native" as const, labelKey: "toggle-block-fold", fallbackLabel: "折叠 / 展开", glyph: "📂" }]
                : [];

            openBlockActionMenu({
                snapshot: { blockID: "blk-f1", blockKind: "heading", hasText: true, isFolded: true },
                presence: {},
                externalActions: ext,
                onAction: vi.fn(),
                anchor,
            });
            expect(document.querySelector(`[data-action-id="${foldId}"] .lv-bam__label`)?.textContent).toBe("展开子分支");
            closeBlockActionMenu();

            openBlockActionMenu({
                snapshot: { blockID: "blk-f2", blockKind: "heading", hasText: true, isFolded: false },
                presence: {},
                externalActions: ext,
                onAction: vi.fn(),
                anchor,
            });
            expect(document.querySelector(`[data-action-id="${foldId}"] .lv-bam__label`)?.textContent).toBe("折叠子分支");
            closeBlockActionMenu();
        }
    });

    it("[A2] 移动端 <=640px 下资产库按钮与快捷按钮 >=44px 且具备 8px touchmove 防滑误触，scss 项高度为 44px", () => {
        const scss = readFileSync(resolve(import.meta.dirname, "../src/index.scss"), "utf8");
        expect(scss).toMatch(/@media\s*\(max-width:\s*640px\)[\s\S]*?&__item\s*\{\s*min-height:\s*44px;/);

        Object.defineProperty(window, "innerWidth", { value: 390, configurable: true });
        const openStoreDialog = vi.fn();
        (window as any).LvBlockAssistant = { openStoreDialog };

        const anchor = createAnchor();
        const onAction = vi.fn();
        openBlockActionMenu({
            snapshot: { blockID: "blk-m1", blockKind: "paragraph", hasText: true },
            presence: {},
            preferences: { pinnedActionIds: ["copy-block-ref"] },
            onAction,
            anchor,
        });

        const storeBtn = document.querySelector(".lv-bam__store-btn") as HTMLButtonElement;
        const quickBtn = document.querySelector(".lv-bam__quick-btn") as HTMLButtonElement;
        expect(storeBtn.style.minHeight).toBe("44px");
        expect(quickBtn.style.minHeight).toBe("44px");

        // touchmove 超过 8px 时，touchend 不得误触发
        quickBtn.dispatchEvent(new TouchEvent("touchstart", { touches: [{ clientX: 10, clientY: 10 } as any] }));
        quickBtn.dispatchEvent(new TouchEvent("touchmove", { touches: [{ clientX: 25, clientY: 10 } as any] }));
        quickBtn.dispatchEvent(new TouchEvent("touchend", { cancelable: true }));
        expect(onAction).not.toHaveBeenCalled();

        storeBtn.dispatchEvent(new TouchEvent("touchstart", { touches: [{ clientX: 10, clientY: 10 } as any] }));
        storeBtn.dispatchEvent(new TouchEvent("touchmove", { touches: [{ clientX: 10, clientY: 24 } as any] }));
        storeBtn.dispatchEvent(new TouchEvent("touchend", { cancelable: true }));
        expect(openStoreDialog).not.toHaveBeenCalled();

        // 干净轻触（未滑动）应正常触发
        storeBtn.dispatchEvent(new TouchEvent("touchstart", { touches: [{ clientX: 10, clientY: 10 } as any] }));
        storeBtn.dispatchEvent(new TouchEvent("touchend", { cancelable: true }));
        expect(openStoreDialog).toHaveBeenCalledTimes(1);

        delete (window as any).LvBlockAssistant;
    });

    it("[A3] 设置页优先常驻槽位未命中 BLOCK_ACTIONS 时回退查询 window.__LV_BLOCK_ASSISTANT__.getActions() 并完整显示", () => {
        (window as any).__LV_BLOCK_ASSISTANT__ = {
            getActions: () => [
                { id: "duplicate-block", label: "制作副本", glyph: "📑" },
                { id: "toggle-block-fold", label: "折叠 / 展开子分支", glyph: "📂" },
                { id: "copy-block-content", label: "复制 Markdown", glyph: "📄" },
            ],
        };

        const settings = defaultSettings();
        settings.blockActionPreferences = {
            disabledActionIds: [],
            pinnedActionIds: ["edit-card-qa", "duplicate-block", "toggle-block-fold", "copy-block-content"],
        };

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

        const pills = Array.from(container.querySelectorAll(".lv-priority-pill"));
        expect(pills).toHaveLength(4);
        const text = pills.map(el => el.textContent).join(" | ");
        expect(text).toContain("编辑问答");
        expect(text).toContain("制作副本");
        expect(text).toContain("折叠 / 展开子分支");
        expect(text).toContain("复制 Markdown");
    });

    it("[A3] openPluginSettingsDialog 同步 lv_block_action_store_v1 时完整保留 lv-kit 置顶动作（不被 localIds 过滤丢弃）", async () => {
        localStorage.setItem("lv_block_action_store_v1", JSON.stringify({
            version: 1,
            enabledActionIds: ["edit-card-qa", "toggle-block-fold", "duplicate-block"],
            pinnedActionIds: ["edit-card-qa", "duplicate-block", "toggle-block-fold"],
            updatedAt: Date.now(),
        }));

        const chunkLoaders = await import("@/bootstrap/chunk-loaders");
        vi.spyOn(chunkLoaders, "loadSettingsPanel").mockResolvedValue((() => undefined) as any);
        const dialogModule = await import("@/libs/dialog");
        let capturedCtx: any;
        vi.spyOn(dialogModule, "svelteDialog").mockImplementation((args: any) => {
            capturedCtx = args.props.ctx;
            return { close: vi.fn(), dialog: { element: document.createElement("div") } as any, component: { destroy: vi.fn() } };
        });

        const { openPluginSettingsDialog } = await import("@/bootstrap/dialog-actions");
        const plugin: any = {
            i18n: zh,
            settings: defaultSettings(),
            isMobileHost: () => false,
            saveSettingsNow: vi.fn(async () => undefined),
            setupBadgeTimer: vi.fn(),
            showNotice: vi.fn(),
        };

        await openPluginSettingsDialog(plugin);
        expect(capturedCtx.settings.blockActionPreferences.pinnedActionIds).toEqual([
            "edit-card-qa",
            "duplicate-block",
            "toggle-block-fold",
        ]);
        expect(capturedCtx.settings.blockActionPreferences.disabledActionIds).not.toContain("toggle-fold-block");
        localStorage.removeItem("lv_block_action_store_v1");
    });
});
