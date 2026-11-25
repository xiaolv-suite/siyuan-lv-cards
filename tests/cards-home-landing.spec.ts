import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/svelte";
import i18n from "../public/i18n/zh-CN.json";

const mockState = vi.hoisted(() => ({
    openTabCalls: [] as any[],
    allTabs: [] as any[],
    mobileDialogs: [] as any[],
}));

vi.mock("siyuan", () => {
    class MockPlugin {
        app = {};
        name = "siyuan-lv-cards";
        i18n = {};
        eventBus = { on: vi.fn(), off: vi.fn(), emit: vi.fn() };
        addTab = vi.fn();
        addCommand = vi.fn();
        addIcons = vi.fn();
        addTopBar = vi.fn(() => document.createElement("div"));
        removeTopBar = vi.fn();
        loadData = vi.fn(async () => null);
        saveData = vi.fn(async () => {});
    }
    return {
        Plugin: MockPlugin,
        Menu: class { addItem() {} addSeparator() {} open() {} },
        Dialog: class {
            element: HTMLElement;
            destroy: () => void;
            constructor(opts: { content: string; destroyCallback?: () => void }) {
                const el = document.createElement("div");
                el.className = "b3-dialog--open";
                el.innerHTML = `<div class="b3-dialog__container"><div class="b3-dialog__body">${opts.content}</div></div>`;
                document.body.appendChild(el);
                this.element = el;
                this.destroy = () => {
                    el.remove();
                    opts.destroyCallback?.();
                };
                mockState.mobileDialogs.push(this);
            }
        },
        openTab: vi.fn((opts: any) => {
            mockState.openTabCalls.push(opts);
            return Promise.resolve({ id: "new-tab" });
        }),
        getAllTabs: vi.fn(() => mockState.allTabs),
        fetchSyncPost: vi.fn(async () => ({ code: 0, data: {} })),
        showMessage: vi.fn(),
        openMobileFileById: vi.fn(),
        getFrontend: vi.fn(() => "desktop"),
        confirm: vi.fn(),
    };
});

vi.mock("@/api/riff", () => ({
    getRiffDecks: vi.fn(async () => []),
    getRiffCards: vi.fn(async () => ({ blocks: [], total: 0, pageCount: 1 })),
    getRiffCardsByBlockIDs: vi.fn(async () => ({ blocks: [] })),
    getRiffDueCards: vi.fn(async () => ({ cards: [] })),
    removeRiffCards: vi.fn(),
    resetRiffCards: vi.fn(),
}));

vi.mock("@/api/siyuan", () => ({
    getNotebooks: vi.fn(async () => []),
    getBlockDOM: vi.fn(async () => ""),
    setBlockAttrs: vi.fn(async () => {}),
    sqlQuery: vi.fn(async () => []),
    probeAssetRefs: vi.fn(async () => ({ missing: [], unknown: [] })),
    getBlockDocMap: vi.fn(async () => new Map()),
    getDocTitles: vi.fn(async () => new Map()),
}));

vi.mock("@/api/due-shared", () => ({
    cachedDueCount: vi.fn(async () => 5),
    cachedDueBlockIDs: vi.fn(async () => []),
    dueCache: { get: vi.fn(async () => ({ cards: [], unreviewedCount: 0, unreviewedNewCardCount: 0, unreviewedOldCardCount: 0 })) },
    invalidateDueCache: vi.fn(),
    addRiffCards: vi.fn(),
}));

vi.mock("@/api/flashcardV2", () => ({
    detectFlashcardV2: vi.fn(async () => null),
    getFlashcardStatistics: vi.fn(),
    summarizeStatistics: vi.fn(),
}));

import LvCardsPlugin from "@/index";
import { openPluginTab } from "@/bootstrap/tab-openers";
import { TAB_DASHBOARD, TAB_REVIEW, buildHubMountProps, registerDashboardTab } from "@/bootstrap/tab-registrars";
import { TopbarController, type TopbarHost } from "@/bootstrap/topbar-controller";
import { MobileDialogController } from "@/bootstrap/mobile-dialog-controller";
import { emptyRevlog } from "@/core/revlog";
import Hub from "@/ui/hub.svelte";

function makeHubProps() {
    return {
        i18n,
        dashboardBase: {
            i18n,
            app: {},
            getRevlog: emptyRevlog,
            getV2Status: () => null,
            getDailyTargets: () => ({ new: 10, review: 20 }),
            openReview: vi.fn(),
            openOnboarding: vi.fn(),
            getAIBatches: () => [],
            getLeechCards: () => [],
            rewriteWithAI: vi.fn(),
            writeReportDoc: vi.fn(),
            getExamCountdown: () => null,
            getXpEnabled: () => false,
            getHeatmapWeeks: () => 4,
        },
        managerCtx: {
            i18n,
            app: {},
            savedFilters: () => [],
            saveFilter: vi.fn(),
            deleteFilter: vi.fn(),
            getLeechCards: () => [],
            isNewBlock: () => false,
            getLapsesMap: () => ({}),
            getDueBlockIDs: async () => [],
            blockContent: async () => "",
            saveBlockContent: vi.fn(async () => true),
        },
        exam: null,
        inbox: null,
        goals: { get: () => ({ version: 1, goals: [] }), save: vi.fn(), remove: vi.fn() },
        maintenance: {
            scan: vi.fn(async () => ({ items: [] })),
            previewRepair: vi.fn(),
            applyRepair: vi.fn(),
            suspendToday: vi.fn(),
            unsuspendToday: vi.fn(),
            isSuspendedToday: () => false,
            openSource: vi.fn(),
            openCard: vi.fn(),
        },
        recovery: { load: vi.fn(async () => ({ aiJobs: [], inboxCount: 0, suspendedCount: 0, session: null })) },
    } as any;
}

describe("小驴闪卡主入口必须直接落回闪卡中心主页（Hub overview/today）", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        document.body.innerHTML = "";
        mockState.openTabCalls = [];
        mockState.allTabs = [];
        mockState.mobileDialogs = [];
    });

    afterEach(() => {
        cleanup();
    });

    it("无参数打开 Hub 时默认落点必须为 overview（今日主页），而非卡组管理 decks", async () => {
        const plugin = new LvCardsPlugin();
        plugin.i18n = i18n as any;
        const props = buildHubMountProps(plugin, {
            loadHubMount: async () => () => ({ destroy: () => {} }),
            loadReviewMount: async () => () => ({ destroy: () => {} }),
            mountChunkFallback: () => {},
        });
        expect(props.initialTab).toBe("overview");

        const view = render(Hub, makeHubProps());
        await waitFor(() => {
            const activeTab = view.container.querySelector(".lv-r54-sidebar [aria-selected='true']");
            expect(activeTab?.textContent).toContain("今日");
        });
        expect(view.container.querySelector(".lv-pagehead, .lv-first-use, .lv-hero")).not.toBeNull();
        expect(view.container.querySelector(".lv-deck-manager")).toBeNull();
    });

    it("当 Hub 已打开且停留在卡组管理/闪卡明细/学习/设置子页时，再次调用 openPluginTab(TAB_DASHBOARD) 必须切回今日主页 overview", async () => {
        const view = render(Hub, { ...makeHubProps(), initialTab: "manage" });
        await waitFor(() => {
            const activeTab = view.container.querySelector(".lv-r54-sidebar [aria-selected='true']");
            expect(activeTab?.textContent).toContain("卡组");
        });

        const hubEl = view.container.querySelector(".lv-hub") as HTMLElement;
        expect(hubEl).not.toBeNull();

        const plugin = new LvCardsPlugin();
        plugin.i18n = i18n as any;
        plugin.isMobileHost = () => false;

        const switchTabSpy = vi.fn();
        mockState.allTabs = [
            {
                id: "1764000000099",
                model: { type: `${plugin.name}${TAB_DASHBOARD}` },
                parent: { switchTab: switchTabSpy },
                headElement: document.createElement("li"),
                panelElement: view.container,
            },
        ];

        openPluginTab(plugin, TAB_DASHBOARD);

        await waitFor(() => {
            const activeTab = view.container.querySelector(".lv-r54-sidebar [aria-selected='true']");
            expect(activeTab?.textContent).toContain("今日");
        });
        expect(view.container.querySelector(".lv-pagehead, .lv-first-use, .lv-hero")).not.toBeNull();
    });

    it("当闪卡中心已停留在子页（如 manage/decks）且当前在复习页时，点击主入口必须切回闪卡中心并回到主页 overview", () => {
        const plugin = new LvCardsPlugin();
        plugin.i18n = i18n as any;
        plugin.isMobileHost = () => false;

        const hubEl = document.createElement("div");
        hubEl.className = "lv-hub";
        const dispatchedEvents: CustomEvent[] = [];
        hubEl.addEventListener("lv-switch-tab", (e) => dispatchedEvents.push(e as CustomEvent));

        const panelElement = document.createElement("div");
        panelElement.appendChild(hubEl);
        const headElement = document.createElement("li");
        const clickSpy = vi.fn();
        headElement.click = clickSpy;
        const switchTabSpy = vi.fn();

        mockState.allTabs = [
            {
                id: "1764000000001",
                model: { type: `${plugin.name}${TAB_REVIEW}` },
                headElement: document.createElement("li"),
                panelElement: document.createElement("div"),
            },
            {
                id: "1764000000002",
                model: { type: `${plugin.name}${TAB_DASHBOARD}` },
                parent: { switchTab: switchTabSpy },
                headElement,
                panelElement,
            },
        ];

        openPluginTab(plugin, TAB_DASHBOARD);

        expect(mockState.openTabCalls).toHaveLength(0);
        expect(switchTabSpy.mock.calls.length + clickSpy.mock.calls.length).toBeGreaterThanOrEqual(1);
        expect(dispatchedEvents).toHaveLength(1);
        expect(dispatchedEvents[0].detail.tab).toBe("overview");
    });

    it("Ctrl+R 懒恢复的闪卡中心页签（无 model，仅 headElement data-initdata 且旧 data 为 manage）重开主入口时，必须聚焦原页签并回到 overview 主页", async () => {
        const plugin = new LvCardsPlugin();
        plugin.i18n = i18n as any;
        plugin.isMobileHost = () => false;
        plugin.storageCoordinator.setTier2Ready(true);

        const mountedProps: any[] = [];
        const registeredTabs: any[] = [];
        plugin.addTab = vi.fn((def: any) => {
            registeredTabs.push(def);
            return () => ({});
        }) as any;

        registerDashboardTab(plugin, {
            loadHubMount: async () => (_el: HTMLElement, props: any) => {
                mountedProps.push(props);
                return { destroy: () => {} };
            },
            loadReviewMount: async () => () => ({ destroy: () => {} }),
            mountChunkFallback: () => {},
        });

        const headElement = document.createElement("li");
        headElement.setAttribute(
            "data-initdata",
            JSON.stringify({
                instance: "Custom",
                customModelType: `${plugin.name}${TAB_DASHBOARD}`,
                customModelData: { tab: "manage" },
            }),
        );
        const panelElement = document.createElement("div");
        const switchTabSpy = vi.fn();

        mockState.allTabs = [
            {
                id: "lazy-restored-tab-uuid",
                model: undefined,
                parent: { switchTab: switchTabSpy },
                headElement,
                panelElement,
            },
        ];

        // 1. 点击主入口，应匹配懒恢复页签而非重复 openTab
        openPluginTab(plugin, TAB_DASHBOARD);
        expect(mockState.openTabCalls).toHaveLength(0);
        expect(switchTabSpy).toHaveBeenCalledWith(headElement);

        // 2. 模拟思源随后触发展开该懒恢复页签 init()（携带旧 data: { tab: "manage" }）
        const dashTabDef = registeredTabs.find((t) => t.type === TAB_DASHBOARD);
        dashTabDef.init.call({
            element: panelElement,
            data: { tab: "manage" },
        });
        await waitFor(() => expect(mountedProps).toHaveLength(1));

        // 必须覆盖旧 data.tab，落地 overview 主页
        expect(mountedProps[0].initialTab).toBe("overview");
    });

    it("TopbarController 即使开启 topbarDirectReview 且存在待复习卡片，点击顶栏图标也必须打开闪卡中心主页而非直进复习页", () => {
        const opened: string[] = [];
        const host: TopbarHost = {
            i18n: { topbarTitle: "小驴闪卡" },
            settings: {
                topbarDirectReview: true,
                modules: { review: true },
                dailyReviewTarget: 20,
            },
            revlog: { days: {} },
            examPlans: { plans: [] },
            addIcons: vi.fn(),
            addTopBar: vi.fn((opts: any) => {
                const el = document.createElement("div");
                (el as any).__cb = opts.callback;
                return el;
            }),
            removeTopBar: vi.fn(),
            openTabOf: (tab) => opened.push(tab),
            showTopbarMenu: vi.fn(),
        };

        const ctrl = new TopbarController(host, "<svg id='iconLvCards'></svg>");
        const el = ctrl.ensureTopBarElement() as any;
        (ctrl as any).lastDue = 12;
        el.__cb();

        expect(opened).toEqual([TAB_DASHBOARD]);
    });

    it("移动端 MobileDialogController 已打开在子页时，无参调用 openHub() 必须关闭复习弹窗并将 Hub 切回 overview 主页", async () => {
        const mountedHubs: { el: HTMLElement; props: any }[] = [];
        const ctrl = new MobileDialogController({
            plugin: {
                i18n,
                app: {},
                settings: { uiMode: "advanced", modules: {} },
                revlog: emptyRevlog(),
                examPlans: { plans: [] },
                aiBatches: { batches: [] },
                aiJobs: { jobs: [] },
                inbox: { items: [] },
                learningGoals: { goals: [] },
                knowledgeObjects: { objects: [] },
                cardRelations: { relations: [] },
                errorTags: { tags: {} },
                contentLifecycles: { lifecycles: [] },
                sourceHealth: { entries: [] },
                suspendToday: { date: "", cardIDs: [] },
                entryContexts: { contexts: [] },
                eventBus: { on: vi.fn(), off: vi.fn(), emit: vi.fn() },
            },
            getDeps: () => ({
                loadHubMount: async () => (el: HTMLElement, props: any) => {
                    const hub = document.createElement("div");
                    hub.className = "lv-hub";
                    el.appendChild(hub);
                    mountedHubs.push({ el: hub, props });
                    return { destroy: () => {} };
                },
                loadReviewMount: async () => () => ({ destroy: () => {} }),
                mountChunkFallback: () => {},
            }),
            getI18n: () => i18n as any,
            ensureTier2Loaded: async () => {},
            reportDialogOpenFailure: vi.fn(),
        });

        await ctrl.openHub({ tab: "manage" });
        expect(mountedHubs).toHaveLength(1);
        expect(mountedHubs[0].props.initialTab).toBe("manage");

        const switched: CustomEvent[] = [];
        mountedHubs[0].el.addEventListener("lv-switch-tab", (e) => switched.push(e as CustomEvent));

        await ctrl.openHub();
        expect(switched).toHaveLength(1);
        expect(switched[0].detail.tab).toBe("overview");
    });
});
