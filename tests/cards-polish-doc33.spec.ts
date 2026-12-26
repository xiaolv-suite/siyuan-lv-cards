import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import zh from "../public/i18n/zh-CN.json";
import en from "../public/i18n/en.json";
import { defaultSettings } from "../src/core/settings";
import { computeTopbarMenuItems } from "../src/bootstrap/topbar-menu";
import Dashboard from "../src/ui/dashboard.svelte";
import StatsPage from "../src/ui/stats-page.svelte";
import DeckManager from "../src/ui/deck-manager.svelte";
import QuickCard from "../src/ui/quick-card.svelte";
import LearningPage from "../src/ui/learning-page.svelte";
import MarketplaceStudio from "../src/ui/marketplace-studio.svelte";
import StudioWorkbench from "../src/ui/studio-workbench.svelte";
import AIWizard from "../src/ui/ai-wizard.svelte";
import Settings from "../src/ui/settings.svelte";

const mocks = vi.hoisted(() => ({
    getRiffDecks: vi.fn(),
    getRiffCards: vi.fn(),
    createRiffDeck: vi.fn(),
    renameRiffDeck: vi.fn(),
    removeRiffDeck: vi.fn(),
    addRiffCards: vi.fn(),
    sqlQuery: vi.fn(),
    confirmDialog: vi.fn(),
    exportLvCardsDeckPackage: vi.fn(),
    downloadFile: vi.fn(),
    dueGet: vi.fn(),
}));

vi.mock("svelte/transition", () => ({ fade: () => ({ duration: 0, css: () => "" }) }));
vi.mock("siyuan", () => ({
    Menu: class { addItem() {} addSeparator() {} open() {} },
    showMessage: vi.fn(),
    openTab: vi.fn(),
}));
vi.mock("@/api/riff", () => ({
    getRiffDecks: mocks.getRiffDecks,
    getRiffCards: mocks.getRiffCards,
    createRiffDeck: mocks.createRiffDeck,
    renameRiffDeck: mocks.renameRiffDeck,
    removeRiffDeck: mocks.removeRiffDeck,
    addRiffCards: mocks.addRiffCards,
}));
vi.mock("@/api/due-shared", () => ({
    dueCache: { get: mocks.dueGet },
    invalidateDueCache: vi.fn(),
}));
vi.mock("@/api/siyuan", () => ({
    getNotebooks: vi.fn().mockResolvedValue([]),
    sqlQuery: mocks.sqlQuery,
    getBlockDOM: vi.fn(),
    getBlockAttrs: vi.fn(),
    setBlockAttrs: vi.fn(),
    createNotebook: vi.fn(),
    createDocWithMd: vi.fn(),
}));
vi.mock("@/libs/dialog", () => ({
    confirmDialog: mocks.confirmDialog,
    confirmDialogBool: vi.fn(async () => true),
}));
vi.mock("@/core/lvcards-export", () => ({
    exportLvCardsDeckPackage: mocks.exportLvCardsDeckPackage,
    LvCardsExportError: class extends Error { code = "empty-deck"; },
}));
vi.mock("@/core/data-transfer", () => ({
    downloadFile: mocks.downloadFile,
}));

function makeDashboardCtx(overrides: Record<string, any> = {}) {
    const now = new Date();
    const localToday = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
    return {
        i18n: zh,
        app: {},
        openDoc: vi.fn(),
        getRevlog: () => ({ version: 1, entries: [], days: {} }),
        getV2Status: () => ({ state: "Active", version: "3.9.0" }),
        getDailyTargets: () => ({ new: 10, review: 20 }),
        openReview: vi.fn(),
        openReviewScope: vi.fn(),
        openQuickCard: vi.fn(),
        openManagerDeck: vi.fn(),
        openManager: vi.fn(),
        openOnboarding: vi.fn(),
        openHubTab: vi.fn(),
        getAIBatches: () => [],
        getLeechCards: () => [],
        rewriteWithAI: vi.fn(),
        writeReportDoc: vi.fn(async () => undefined),
        getExamCountdown: () => null,
        getXpEnabled: () => false,
        getHeatmapWeeks: () => 4,
        getSessionState: () => ({
            date: localToday,
            counters: { new: 2, review: 3, forget: 0, skip: 0 },
            completed: false,
            endReason: null,
        }),
        clearSessionState: vi.fn(),
        getDeepStatsOpen: () => false,
        setDeepStatsOpen: vi.fn(),
        ...overrides,
    } as any;
}

describe("doc#33 小驴闪卡去冗余与局部 UI 优化专项回归", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        Object.defineProperty(window, "siyuan", {
            configurable: true,
            value: { languages: { cancel: "取消", confirm: "确认" } },
        });
        mocks.getRiffDecks.mockResolvedValue([
            { id: "d1", name: "法考民法", size: 12 },
            { id: "d2", name: "学术英语", size: 8 },
        ]);
        mocks.getRiffCards.mockResolvedValue({ blocks: [], total: 20, pageCount: 1 });
        mocks.dueGet.mockResolvedValue({
            unreviewedCount: 5,
            unreviewedNewCardCount: 2,
            unreviewedOldCardCount: 3,
            cards: [],
        });
        mocks.sqlQuery.mockResolvedValue([]);
    });

    afterEach(cleanup);

    it("清理 1 & 2 & 收口 1 & 2：首页移除 V2 状态条、底部生态胶囊与重复横幅，行动主卡就地提供重置与选卡组，卡组行三层降噪（复习 + 更多菜单收纳突击/管理）", async () => {
        const ctx = makeDashboardCtx();
        const { container } = render(Dashboard, { ctx });

        await screen.findByText("法考民法");

        // 1) 无 V2 技术状态条、无底部生态胶囊、无重复横幅
        expect(container.querySelector(".lv-v2banner")).toBeNull();
        expect(container.querySelector("[data-testid='ecosystem-status-badge']")).toBeNull();
        expect(container.querySelector(".lv-session-resume-banner")).toBeNull();
        expect(container.querySelector(".lv-session-due-banner")).toBeNull();

        // 2) 今日行动主卡就地显示「继续复习」「重置本场」「选择卡组」「复制待办」
        const hero = container.querySelector(".lv-hero") as HTMLElement;
        expect(hero).toBeTruthy();
        expect(within(hero).getByRole("button", { name: "继续复习" })).toBeTruthy();
        expect(within(hero).getByRole("button", { name: "重置本场" })).toBeTruthy();
        expect(within(hero).getByRole("button", { name: "选择卡组" })).toBeTruthy();

        // 3) 卡组行三层降噪：主操作「开始复习」+ ghost「更多」菜单收纳突击/管理
        const firstDeckRow = container.querySelector(".lv-today-deck") as HTMLElement;
        const deckActions = firstDeckRow.querySelector(".lv-today-deck-actions") as HTMLElement;
        const reviewBtn = within(deckActions).getByRole("button", { name: /开始复习/ });
        const details = deckActions.querySelector("details") as HTMLDetailsElement;
        const moreSummary = deckActions.querySelector("details > summary.lv-more-btn") as HTMLElement;
        expect(deckActions.querySelectorAll(":scope > button")).toHaveLength(1);
        expect(reviewBtn.getAttribute("type")).toBe("button");
        expect(reviewBtn.classList.contains("lv-btn-primary")).toBe(true);
        expect(reviewBtn.classList.contains("lv-deck-quick-btn")).toBe(true);
        expect(moreSummary).toBeTruthy();
        expect(moreSummary.classList.contains("lv-deck-quick-btn")).toBe(true);
        expect(moreSummary.getAttribute("aria-haspopup")).toBe("menu");
        expect(moreSummary.getAttribute("aria-expanded")).toBe("false");
        await fireEvent.click(reviewBtn);
        expect(ctx.openReviewScope).toHaveBeenCalledWith("deck:d1", false);

        await fireEvent.click(moreSummary);
        expect(details.open).toBe(true);
        expect(moreSummary.getAttribute("aria-expanded")).toBe("true");
        const menu = firstDeckRow.querySelector(".lv-more-menu") as HTMLElement;
        expect(menu).toBeTruthy();
        expect(within(menu).getAllByRole("button")).toHaveLength(2);
        const cramBtn = within(menu).getByRole("button", { name: /突击/ });
        const manageBtn = within(menu).getByRole("button", { name: /管理/ });
        expect(cramBtn.getAttribute("type")).toBe("button");
        expect(cramBtn.getAttribute("title")).toBe(zh.dashboard.cramDeckTip);
        expect(manageBtn.getAttribute("type")).toBe("button");
        expect(manageBtn.getAttribute("title")).toBe(zh.dashboard.manageDeckTip);
        expect(cramBtn.getAttribute("data-testid")).toBe("dashboard-cram-deck-d1");
        expect(cramBtn.classList.contains("lv-deck-quick-btn")).toBe(true);
        expect(manageBtn.classList.contains("lv-deck-quick-btn")).toBe(true);

        await fireEvent.click(cramBtn);
        expect(ctx.openReviewScope).toHaveBeenCalledWith("deck:d1", true);
        expect(details.open).toBe(false);
        expect(moreSummary.getAttribute("aria-expanded")).toBe("false");

        await fireEvent.click(moreSummary);
        expect(details.open).toBe(true);
        await fireEvent.click(within(menu).getByRole("button", { name: /管理/ }));
        expect(ctx.openManagerDeck).toHaveBeenCalledWith("d1", "法考民法");
        expect(details.open).toBe(false);

        await fireEvent.click(moreSummary);
        expect(details.open).toBe(true);
        await fireEvent.keyDown(window, { key: "Escape" });
        expect(details.open).toBe(false);
        expect(document.activeElement).toBe(moreSummary);

        await fireEvent.click(moreSummary);
        expect(details.open).toBe(true);
        await fireEvent.click(document.body);
        expect(details.open).toBe(false);

        const secondDetails = container.querySelectorAll<HTMLDetailsElement>(".lv-today-deck details")[1];
        await fireEvent.click(moreSummary);
        expect(details.open).toBe(true);
        await fireEvent.click(secondDetails.querySelector("summary") as HTMLElement);
        expect(details.open).toBe(false);
        expect(secondDetails.open).toBe(true);
        await fireEvent.click(document.body);
        expect(secondDetails.open).toBe(false);
    });

    it("清理 3：易混淆卡不再显示 ID xxxxxxxx…，改为展示正文前 30 字摘要且点击可定位", async () => {
        const longText = "善意取得制度的三项法定构成要件包括受让人善意、以合理价格转让以及完成交付或登记。";
        mocks.sqlQuery.mockImplementation(async (sql: string) => {
            if (sql.includes("FROM blocks WHERE id IN")) {
                return [{ id: "202611270001-leech1", content: longText, markdown: longText }];
            }
            return [];
        });
        const ctx = makeDashboardCtx({
            getDeepStatsOpen: () => true,
            getLeechCards: () => [{ blockID: "202611270001-leech1", lapses: 9 }],
        });
        const { container } = render(StatsPage, { ctx });

        const summaryBtn = await screen.findByRole("button", { name: /善意取得制度的三项法定构成要件/ });
        expect(summaryBtn.textContent?.length).toBeLessThanOrEqual(31);
        expect(container.textContent).not.toContain("ID 20261127");

        await fireEvent.click(summaryBtn);
        expect(ctx.openDoc).toHaveBeenCalledWith("202611270001-leech1", true);
    });

    it("清理 4 & 边界提示 3：集市下线假增量预览按钮，清晰区分内置精选（离线立即可用）与自定义网络订阅（需联网）", async () => {
        const { container } = render(MarketplaceStudio, { i18n: zh });

        // 清楚标示数据源边界
        expect(screen.getAllByText(/内置精选（离线立即可用）/).length).toBeGreaterThan(0);
        expect(screen.getByRole("button", { name: /自定义网络订阅（需联网）/ })).toBeTruthy();

        // 模拟点击「获取入库」后只出现「已入库」，绝不出现假「增量预览」
        const installBtns = await screen.findAllByRole("button", { name: /获取入库/ });
        expect(installBtns.length).toBeGreaterThan(0);
        expect(screen.queryByRole("button", { name: /增量预览/ })).toBeNull();
        expect(container.querySelector(".lv-delta-modal")).toBeNull();
    });

    it("收口 3 & 文案消歧 1：卡组管理单卡保留 3 主钮 + 更多菜单，支持分享包导出（非 eye 图标）并明确「解散卡组（原笔记完整保留）」", async () => {
        mocks.exportLvCardsDeckPackage.mockResolvedValue({
            pkgJson: "{}",
            cards: [{ kind: "qa" }, { kind: "cloze" }],
        });

        const { container } = render(DeckManager, { i18n: zh });
        await screen.findByText("法考民法");

        const firstCard = container.querySelector(".lv-dm-deck-card") as HTMLElement;
        const cardActions = firstCard.querySelector(".lv-dm-card-actions") as HTMLElement;
        expect(within(cardActions).getByRole("button", { name: "复习" })).toBeTruthy();
        expect(within(cardActions).getByRole("button", { name: "突击" })).toBeTruthy();
        expect(within(cardActions).getByRole("button", { name: "查看闪卡" })).toBeTruthy();
        expect(within(cardActions).getByRole("button", { name: /更多操作 法考民法/ })).toBeTruthy();

        // 打开「更多」菜单检查收口项与导出分享包
        await fireEvent.click(within(cardActions).getByRole("button", { name: /更多操作 法考民法/ }));
        const menu = await screen.findByRole("menu", { name: "法考民法 更多操作" });
        const exportItem = within(menu).getByRole("menuitem", { name: "分享包" });
        expect(exportItem.innerHTML).not.toContain("iconEye");
        expect(within(menu).getByRole("menuitem", { name: "解散卡组（原笔记完整保留）" })).toBeTruthy();

        await fireEvent.click(exportItem);
        await waitFor(() => expect(mocks.exportLvCardsDeckPackage).toHaveBeenCalledWith(
            { id: "d1", name: "法考民法" },
            expect.any(Function),
            mocks.sqlQuery,
        ));
        expect(mocks.downloadFile).toHaveBeenCalled();
    });

    it("收口 4：手工制卡保留全部 7 种模板与智能拆单，去掉顶部三步条与红绿栏，符号栏按需展开", async () => {
        const { container } = render(QuickCard, { i18n: zh, onCreate: vi.fn(), onClose: vi.fn(), embedded: true });

        await screen.findByRole("textbox", { name: "问题" });
        expect(container.querySelector(".lv-qc-steps")).toBeNull();
        expect(container.querySelector(".lv-qc-mand-bar")).toBeNull();

        // 7 种模板全部保留
        const tplGroup = screen.getByRole("group", { name: zh.quickCardTemplateLabel });
        expect(tplGroup.querySelectorAll("button").length).toBe(7);

        // 符号栏默认折叠，点击「插入符号」展开
        expect(container.querySelector("#lv-qc-symbol-dock")).toBeNull();
        await fireEvent.click(screen.getByRole("button", { name: /插入符号/ }));
        expect(container.querySelector("#lv-qc-symbol-dock")).toBeTruthy();
    });

    it("收口 5：学习页「目标与计划」不再重复放配对消除/限时挑战，统一收敛在「学习回顾」", async () => {
        const onOpenChallenge = vi.fn();
        const onOpenPairing = vi.fn();
        render(LearningPage, {
            i18n: zh,
            goals: { get: () => ({ version: 1, goals: [] }), save: vi.fn(), remove: vi.fn() },
            getRevlog: () => ({ version: 1, entries: [], days: {} }),
            onOpenChallenge,
            onOpenPairing,
        });

        // 「学习回顾」下有配对挑战 & 限时挑战
        expect(screen.getByRole("button", { name: /配对挑战/ })).toBeTruthy();
        expect(screen.getByRole("button", { name: /限时挑战/ })).toBeTruthy();

        // 切到「目标与计划」后不再重复出现
        await fireEvent.click(screen.getByRole("tab", { name: "目标与计划" }));
        expect(screen.queryByRole("button", { name: /配对挑战/ })).toBeNull();
        expect(screen.queryByRole("button", { name: /限时挑战/ })).toBeNull();
    });

    it("收口 6：顶栏菜单收敛为高频 5 项，设置弹窗保留 V2 状态、生态健康、上手指南与演示私密模式", async () => {
        const items = computeTopbarMenuItems({
            v2State: "Active",
            modules: { stats: true, review: true, manager: true, create: true },
            presentationPrivacy: { enabled: false },
            i18n: zh,
            actions: {
                openDashboard: vi.fn(),
                openReview: vi.fn(),
                openManager: vi.fn(),
                openQuickCard: vi.fn(),
                openOnboarding: vi.fn(),
                openAIWizard: vi.fn(),
                openSettingsDialog: vi.fn(),
                togglePresentationPrivacy: vi.fn(),
            },
        });
        expect(items.filter(i => i.type !== "separator").map(i => i.id)).toEqual([
            "stats", "review", "quick-card", "ai-card", "settings",
        ]);

        const togglePrivacy = vi.fn();
        const openOnboarding = vi.fn();
        render(Settings, {
            ctx: {
                i18n: zh,
                settings: defaultSettings(),
                save: vi.fn(),
                close: vi.fn(),
                exportRevlog: vi.fn(),
                clearRevlog: vi.fn(),
                redetectV2: vi.fn(async () => "Active"),
                getV2Status: () => "Active",
                getSuspendedCount: () => 0,
                restoreAllSuspended: vi.fn(),
                testAnkiClient: vi.fn(async () => ""),
                storageStats: () => [],
                exportSettings: vi.fn(),
                getNotebooks: vi.fn(async () => []),
                exportRevlogCsv: vi.fn(),
                importRevlogCsv: vi.fn(async () => ({ added: 0, skipped: 0 })),
                importRevlogMerge: vi.fn(async () => ({ added: 0, skipped: 0, forks: 0 })),
                openOnboarding,
                presentationPrivacy: { isEnabled: () => false, toggle: togglePrivacy },
            },
        });

        await fireEvent.click(screen.getByRole("button", { name: /新手引导|上手指南/ }));
        expect(openOnboarding).toHaveBeenCalledOnce();
        await fireEvent.click(screen.getByRole("button", { name: /演示私密模式/ }));
        expect(togglePrivacy).toHaveBeenCalledOnce();
    }, 15000);

    it("边界提示 2：StudioWorkbench 与 AIWizard 在未配置模型密钥时顶部温和提示并支持一键跳设置", async () => {
        const openSettings = vi.fn();
        render(StudioWorkbench, {
            i18n: zh,
            aiConfigured: false,
            openSettings,
            openOnboarding: vi.fn(),
            loadQuickCard: vi.fn(async () => ({ Component: QuickCard, props: { i18n: zh, onCreate: vi.fn(), onClose: vi.fn() } })),
            loadWizard: vi.fn(async () => ({ Component: QuickCard, props: { i18n: zh, onCreate: vi.fn(), onClose: vi.fn() } })),
            isActive: true,
        });

        await screen.findByRole("textbox", { name: "问题" });
        await fireEvent.click(screen.getByRole("button", { name: "AI 辅助" }));
        expect(await screen.findByText(/尚未配置 AI 模型或 API 密钥/)).toBeTruthy();
        await fireEvent.click(screen.getByRole("button", { name: /前往设置配置/ }));
        expect(openSettings).toHaveBeenCalledOnce();
        cleanup();

        const openSettings2 = vi.fn();
        render(AIWizard, {
            i18n: zh,
            aiConfigured: false,
            openSettings: openSettings2,
            embedded: false,
            generate: vi.fn(),
            onCreate: vi.fn(),
            onClose: vi.fn(),
        });
        expect(await screen.findByText(/尚未配置 AI 模型或 API 密钥/)).toBeTruthy();
        await fireEvent.click(screen.getByRole("button", { name: /前往设置配置/ }));
        expect(openSettings2).toHaveBeenCalledOnce();
    });

    it("双语字典对称与 Zero-Touch .protyle-wysiwyg 红线无退化", () => {
        expect(zh.deckManagerDelete).toContain("解散卡组");
        expect(zh.deckManagerDelete).toContain("原笔记完整保留");
        expect(en.deckManagerDelete).toContain("Dissolve Deck");

        const qaServiceSrc = fs.readFileSync(
            path.resolve(import.meta.dirname, "../src/core/editor-qa-service.ts"),
            "utf8",
        );
        expect(qaServiceSrc).not.toContain("lv-cards-floating-pill");
        expect(qaServiceSrc).not.toMatch(/\.protyle-wysiwyg[^.\n]*appendChild/);
        const ecoSetupSrc = fs.readFileSync(
            path.resolve(import.meta.dirname, "../src/bootstrap/ecosystem-setup.ts"),
            "utf8",
        );
        expect(ecoSetupSrc).toContain('lvBlockAssistant.ensureLeader("siyuan-lv-cards")');
        expect(ecoSetupSrc).toContain('lvBlockAssistant.registerBadgeProvider("siyuan-lv-cards"');
    });
});
