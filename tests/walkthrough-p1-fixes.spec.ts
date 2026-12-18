import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import zh from "../public/i18n/zh-CN.json";
import en from "../public/i18n/en.json";
import { defaultSettings, hasSiyuanAiApiKey } from "../src/core/settings";
import { createAICardService } from "../src/core/ai-card-service";
import { emptyKillSwitch } from "../src/core/ai-kill-switch";
import { emptyCostLedger } from "../src/core/ai-cost-ledger";
import { emptyDenyList } from "../src/core/ai-source-deny";
import { emptyAIJobs } from "../src/core/ai-jobs";
import { buildHubMountProps } from "../src/bootstrap/tab-registrars";
import { createAIWizardView } from "../src/bootstrap/dialog-actions";
import QuickCard from "../src/ui/quick-card.svelte";
import DeckManager from "../src/ui/deck-manager.svelte";
import MarketplaceStudio from "../src/ui/marketplace-studio.svelte";
import Dashboard from "../src/ui/dashboard.svelte";
import StatsPage from "../src/ui/stats-page.svelte";
import { lvSurfaceStack } from "../src/libs/notice";

const mocks = vi.hoisted(() => ({
    getRiffDecks: vi.fn(),
    getRiffCards: vi.fn(),
    createRiffDeck: vi.fn(),
    renameRiffDeck: vi.fn(),
    removeRiffDeck: vi.fn(),
    addRiffCards: vi.fn(),
    sqlQuery: vi.fn(),
    dueGet: vi.fn(),
    confirmDialog: vi.fn(),
}));

vi.mock("svelte/transition", () => ({ fade: () => ({ duration: 0, css: () => "" }) }));
vi.mock("siyuan", () => ({
    Dialog: class {
        element = document.createElement("div");
        destroy = vi.fn();
    },
    Menu: class { addItem() {} addSeparator() {} open() {} },
    showMessage: vi.fn(),
    openTab: vi.fn(),
    getAllEditor: vi.fn(() => []),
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
    addRiffCards: mocks.addRiffCards,
    formatRiffCardEntryError: (_e: unknown, _t: unknown, m: string) => m,
}));
vi.mock("@/api/siyuan", () => ({
    getNotebooks: vi.fn().mockResolvedValue([]),
    sqlQuery: mocks.sqlQuery,
    getBlockDOM: vi.fn(),
    getBlockAttrs: vi.fn(),
    setBlockAttrs: vi.fn(),
    createNotebook: vi.fn(),
    createDocWithMd: vi.fn(),
    flushTransaction: vi.fn(),
    exportMdContent: vi.fn(),
    appendBlock: vi.fn(),
    probeAssetRefs: vi.fn(),
    getBlockDocMap: vi.fn(),
    getDocTitles: vi.fn(),
}));
vi.mock("@/libs/dialog", async importOriginal => {
    const actual = await importOriginal<typeof import("../src/libs/dialog")>();
    return {
        ...actual,
        confirmDialog: mocks.confirmDialog,
        confirmDialogBool: vi.fn(async () => true),
    };
});
vi.mock("@/bootstrap/chunk-loaders", async importOriginal => {
    const actual = await importOriginal<typeof import("../src/bootstrap/chunk-loaders")>();
    return {
        ...actual,
        loadAIWizard: vi.fn(async () => ({})),
        loadAIWizardEmbedded: vi.fn(async () => ({ Component: {}, mount: vi.fn() })),
    };
});

describe("walkthrough-gemini-c P1 & P2 专项回归 (lv_cards 20261127-02)", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        Object.defineProperty(window, "siyuan", {
            configurable: true,
            value: { languages: { cancel: "取消", confirm: "确认", close: "关闭" }, config: {} },
        });
        mocks.getRiffDecks.mockResolvedValue([
            { id: "d1", name: "法考民法", size: 12 },
            { id: "d2", name: "学术英语", size: 8 },
        ]);
        mocks.getRiffCards.mockResolvedValue({ blocks: [], total: 20, pageCount: 1 });
        mocks.dueGet.mockResolvedValue({
            unreviewedCount: 3,
            unreviewedNewCardCount: 1,
            unreviewedOldCardCount: 2,
            cards: [],
        });
        mocks.sqlQuery.mockResolvedValue([]);
    });

    afterEach(() => {
        cleanup();
        for (const id of ["lv-qc-smart-paste", "lv-qc-symbol-dock", "lv-dm-more-menu", "lv-market-cart-drawer"]) {
            lvSurfaceStack.pop(id);
        }
    });

    it("P1-1：暗色模式集市主按钮使用 --lv-color-on-brand 且 index.scss 补齐 --b3-theme-on-primary 映射", () => {
        const marketSrc = fs.readFileSync(path.resolve(import.meta.dirname, "../src/ui/marketplace-studio.svelte"), "utf8");
        const scssSrc = fs.readFileSync(path.resolve(import.meta.dirname, "../src/index.scss"), "utf8");

        expect(marketSrc).toMatch(/&\.lv-btn--primary\s*\{[\s\S]*?color:\s*var\(--lv-color-on-brand,\s*#ffffff\)/);
        expect(scssSrc).toContain("--b3-theme-primary: var(--lv-color-brand);");
        expect(scssSrc).toContain("--b3-theme-on-primary: var(--lv-color-on-brand);");
        expect(scssSrc).toContain("--lv-color-on-brand: rgb(24, 24, 32);");
    });

    it("P1-2：默认 aiMode='siyuan' 开箱未配置思源 AI 密钥时，健康状态、向导视图与生成守卫均判为未配置", async () => {
        expect(hasSiyuanAiApiKey()).toBe(false);

        const plugin = {
            i18n: zh,
            app: {},
            settings: defaultSettings(),
            revlog: { version: 1, entries: [], days: {} },
            flashcardV2: { state: "Active", version: "3.9.0" },
            sessionState: null,
            inbox: { items: [] },
            suspendToday: { cardIDs: [] },
            sourceHealth: { entries: [] },
            aiBatches: { version: 1, batches: [] },
            aiCardService: {
                getReviewableAIJob: vi.fn(async () => null),
            },
            saveSettingsSoon: vi.fn(),
            openAIWizard: vi.fn(),
            openRepairDrill: vi.fn(),
            openChallenge: vi.fn(),
            openPairing: vi.fn(),
            openQuickCard: vi.fn(),
            openSettingsDialog: vi.fn(),
            openPalette: vi.fn(),
            openTabOf: vi.fn(),
            openOnboarding: vi.fn(),
            openSiYuanTarget: vi.fn(),
            clearSessionState: vi.fn(),
            togglePresentationPrivacy: undefined,
            isMobileHost: () => false,
        } as any;

        const hubProps = buildHubMountProps(plugin, {} as any);
        const getHealth = hubProps.getSettingsHealth as () => { aiConfigured: boolean };
        expect(getHealth().aiConfigured).toBe(false);

        const wizardView = await createAIWizardView(plugin);
        expect(wizardView.props.aiConfigured).toBe(false);

        const service = createAICardService({
            getSettings: () => defaultSettings(),
            getI18n: () => zh,
            getKillSwitch: () => emptyKillSwitch(),
            setKillSwitch: () => {},
            getCostLedger: () => emptyCostLedger(),
            setCostLedger: () => {},
            getAIDenyList: () => emptyDenyList(),
            setAIDenyList: () => {},
            getAIBatches: () => ({ version: 1, batches: [] }),
            setAIBatches: () => {},
            getAIJobs: () => emptyAIJobs(),
            setAIJobs: () => {},
            saveSlot: async () => {},
            saveSlotOnce: async () => {},
            showNotice: () => {},
            withDocLock: async (_docId, action) => await action(),
            targetNotebook: async () => null,
            rememberSourceFingerprint: async () => {},
        });
        await expect(service.generate("测试资料段落", { count: 1, language: "zh", type: "qa" }))
            .rejects.toThrow(zh.aiElig["not-configured"]);

        // 思源自身已配置有效 openAI.apiKey 时，全部转为已配置
        (window as any).siyuan.config = { ai: { openAI: { apiKey: "  sk-test-123  " } } };
        expect(hasSiyuanAiApiKey()).toBe(true);
        expect(getHealth().aiConfigured).toBe(true);
        const wizardConfigured = await createAIWizardView(plugin);
        expect(wizardConfigured.props.aiConfigured).toBe(true);
    });

    it("topic#136：custom 缺 Key + 思源内置 AI 可用 → 健康状态/向导按有效模式 siyuan 判定且不静默改 aiMode", async () => {
        Object.defineProperty(window, "siyuan", {
            configurable: true,
            value: { languages: { cancel: "取消", confirm: "确认", close: "关闭" }, config: { ai: { openAI: { apiKey: "sk-builtin" } } } },
        });
        const settings = {
            ...defaultSettings(),
            aiMode: "custom" as const,
            aiEndpoint: "https://open.bigmodel.cn/api/paas/v4/chat/completions",
            aiModel: "glm-4-flash",
            aiKey: "",
            aiKeyConfigured: false,
        };
        const plugin = {
            i18n: zh,
            app: {},
            settings,
            revlog: { version: 1, entries: [], days: {} },
            flashcardV2: { state: "Active", version: "3.9.0" },
            sessionState: null,
            inbox: { items: [] },
            suspendToday: { cardIDs: [] },
            sourceHealth: { entries: [] },
            aiBatches: { version: 1, batches: [] },
            aiCardService: { getReviewableAIJob: vi.fn(async () => null) },
            saveSettingsSoon: vi.fn(),
            saveSettingsNow: vi.fn(async () => {}),
            openAIWizard: vi.fn(),
            openRepairDrill: vi.fn(),
            openChallenge: vi.fn(),
            openPairing: vi.fn(),
            openQuickCard: vi.fn(),
            openSettingsDialog: vi.fn(),
            openPalette: vi.fn(),
            openTabOf: vi.fn(),
            openOnboarding: vi.fn(),
            openSiYuanTarget: vi.fn(),
            clearSessionState: vi.fn(),
            togglePresentationPrivacy: undefined,
            isMobileHost: () => false,
        } as any;

        const hubProps = buildHubMountProps(plugin, {} as any);
        const getHealth = hubProps.getSettingsHealth as () => any;
        const health = getHealth();
        expect(health.aiConfigured).toBe(true);
        expect(health.aiEffectiveMode).toBe("siyuan");
        expect(health.aiAutoFallback).toBe(true);
        expect(health.aiFallbackReason).toBe("key-missing");

        const wizardView = await createAIWizardView(plugin);
        expect(wizardView.props.aiConfigured).toBe(true);
        expect(wizardView.props.aiMode).toBe("custom");
        expect(wizardView.props.aiEffectiveMode).toBe("siyuan");
        expect(wizardView.props.aiAutoFallback).toBe(true);
        expect(wizardView.props.aiFallbackReason).toBe("key-missing");
        expect(wizardView.props.aiKeyMissing).toBe(false);
        const route = wizardView.props.describeRoute();
        expect(route.autoFallback).toBe(true);
        expect(route.label).toContain("自动使用思源内置 AI");
        expect(route.label).not.toContain("直连该端点");
        expect(wizardView.props.modelTrustKnown()).toBe(true);
        // 自动回退是运行时有效模式：设置里的 aiMode 仍是用户保存的 custom，手动切换按钮仍可用
        expect(plugin.settings.aiMode).toBe("custom");
        expect(typeof wizardView.props.switchToSiyuanAi).toBe("function");
    });

    it("P1-3 & P2：quick-card 工具栏可安全换行、模板条支持横向滚动与窄屏右侧渐隐提示", () => {
        const qcSrc = fs.readFileSync(path.resolve(import.meta.dirname, "../src/ui/quick-card.svelte"), "utf8");
        expect(qcSrc).toMatch(/\.lv-qc-toolbar\s*\{[\s\S]*?flex-wrap:\s*wrap;[\s\S]*?gap:\s*var\(--lv-sp-3\);/);
        expect(qcSrc).toMatch(/\.lv-qc-template\s*\{[\s\S]*?max-width:\s*100%;[\s\S]*?overflow-x:\s*auto;/);
        expect(qcSrc).toMatch(/\.lv-qc-deck-inputs\s*\{[\s\S]*?flex-wrap:\s*wrap;/);
        expect(qcSrc).toContain("mask-image: linear-gradient(to right, #000 calc(100% - 22px), transparent 100%)");
    });

    it("P1-4(a)：quick-card 在嵌入与弹窗模式下按 Esc 均优先关闭智能拆单与符号栏且阻止穿透", async () => {
        // 1) 嵌入模式：Esc 关闭智能拆单，不触发 onClose
        const onCloseEmbedded = vi.fn();
        const { container } = render(QuickCard, { i18n: zh, onCreate: vi.fn(), onClose: onCloseEmbedded, embedded: true });
        await screen.findByRole("textbox", { name: "问题" });

        await fireEvent.click(screen.getByRole("button", { name: /智能拆单/ }));
        expect(screen.getByRole("dialog", { name: /智能试题文本拆单/ })).toBeTruthy();

        const esc1 = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
        window.dispatchEvent(esc1);
        await waitFor(() => expect(screen.queryByRole("dialog", { name: /智能试题文本拆单/ })).toBeNull());
        expect(esc1.defaultPrevented).toBe(true);
        expect(onCloseEmbedded).not.toHaveBeenCalled();

        // 嵌入模式下符号栏同样可被 Esc 关闭
        await fireEvent.click(screen.getByRole("button", { name: /插入符号/ }));
        expect(container.querySelector("#lv-qc-symbol-dock")).toBeTruthy();
        const esc2 = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
        window.dispatchEvent(esc2);
        await waitFor(() => expect(container.querySelector("#lv-qc-symbol-dock")).toBeNull());
        expect(esc2.defaultPrevented).toBe(true);
        expect(onCloseEmbedded).not.toHaveBeenCalled();
        cleanup();

        // 2) 弹窗模式：首次 Esc 关闭智能拆单，第二次 Esc 才关闭整个弹窗
        const onCloseModal = vi.fn();
        render(QuickCard, { i18n: zh, onCreate: vi.fn(), onClose: onCloseModal, embedded: false });
        const qBox = await screen.findByRole("textbox", { name: "问题" });
        await fireEvent.click(screen.getByRole("button", { name: /智能拆单/ }));
        expect(screen.getByRole("dialog", { name: /智能试题文本拆单/ })).toBeTruthy();

        qBox.focus();
        await fireEvent.keyDown(qBox, { key: "Escape" });
        await waitFor(() => expect(screen.queryByRole("dialog", { name: /智能试题文本拆单/ })).toBeNull());
        expect(onCloseModal).not.toHaveBeenCalled();

        await fireEvent.keyDown(qBox, { key: "Escape" });
        expect(onCloseModal).toHaveBeenCalledOnce();
    });

    it("P1-4(b)：deck-manager 更多菜单按 Esc 关闭并调用 preventDefault 与 stopPropagation", async () => {
        render(DeckManager, { i18n: zh });
        await screen.findByText("法考民法");

        await fireEvent.click(screen.getByRole("button", { name: /更多操作 法考民法/ }));
        expect(await screen.findByRole("menu", { name: "法考民法 更多操作" })).toBeTruthy();

        const parentSpy = vi.fn();
        window.addEventListener("keydown", parentSpy);
        try {
            const esc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
            window.dispatchEvent(esc);
            await waitFor(() => expect(screen.queryByRole("menu", { name: "法考民法 更多操作" })).toBeNull());
            expect(esc.defaultPrevented).toBe(true);
            expect(parentSpy).not.toHaveBeenCalled();
        } finally {
            window.removeEventListener("keydown", parentSpy);
        }
    });

    it("P1-4(c) & P2：集市购物车抽屉支持 Esc 关闭且自定义订阅 select 有防溢出约束", async () => {
        const marketSrc = fs.readFileSync(path.resolve(import.meta.dirname, "../src/ui/marketplace-studio.svelte"), "utf8");
        expect(marketSrc).toMatch(/\.lv-select\s*\{[\s\S]*?max-width:\s*100%;[\s\S]*?min-width:\s*0;/);

        const { container } = render(MarketplaceStudio, { i18n: zh });
        const addAllBtns = await screen.findAllByRole("button", { name: /全包入篮/ });
        await fireEvent.click(addAllBtns[0]);

        const cartBtn = await screen.findByRole("button", { name: /闪卡篮/ });
        await fireEvent.click(cartBtn);
        expect(container.querySelector(".lv-cart-drawer")).toBeTruthy();

        const esc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
        window.dispatchEvent(esc);
        await waitFor(() => expect(container.querySelector(".lv-cart-drawer")).toBeNull());
        expect(esc.defaultPrevented).toBe(true);
    });

    it("P2：dashboard 考试横幅支持折行，SQL 失败时清空旧 leechSummaries，且 i18n 已清理无用键", async () => {
        const dashSrc = fs.readFileSync(path.resolve(import.meta.dirname, "../src/ui/dashboard.svelte"), "utf8");
        expect(dashSrc).toMatch(/class="lv-glass lv-exam-banner"[^>]*flex-wrap:\s*wrap/);

        expect((zh as Record<string, unknown>)["studio.deltaPreviewTitle"]).toBeUndefined();
        expect((zh as Record<string, unknown>)["studio.deltaDemoNote"]).toBeUndefined();
        expect((en as Record<string, unknown>)["studio.deltaPreviewTitle"]).toBeUndefined();
        expect((en as Record<string, unknown>)["studio.deltaDemoNote"]).toBeUndefined();

        let failSql = false;
        mocks.sqlQuery.mockImplementation(async (sql: string) => {
            if (sql.includes("FROM blocks WHERE id IN")) {
                if (failSql) throw new Error("sql failed");
                return [{ id: "leech-1", content: "这是一条会被失败刷新清理的旧易混淆摘要", markdown: "" }];
            }
            return [];
        });

        const now = new Date();
        const localToday = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
        const ctx = {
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
            getLeechCards: () => [{ blockID: "leech-1", lapses: 7 }],
            rewriteWithAI: vi.fn(),
            writeReportDoc: vi.fn(async () => undefined),
            getExamCountdown: () => null,
            getXpEnabled: () => false,
            getHeatmapWeeks: () => 4,
            getSessionState: () => ({
                date: localToday,
                counters: { new: 0, review: 0, forget: 0, skip: 0 },
                completed: false,
                endReason: null,
            }),
            clearSessionState: vi.fn(),
            getDeepStatsOpen: () => true,
            setDeepStatsOpen: vi.fn(),
        } as any;

        render(StatsPage, { ctx });
        await screen.findByText(/这是一条会被失败刷新清理/);

        failSql = true;
        await fireEvent.click(screen.getByTestId("stats-refresh-btn"));
        await waitFor(() => expect(screen.queryByText(/这是一条会被失败刷新清理/)).toBeNull());
    });

    it("CSS 卫生门禁：修改文件中 0 :has(、0 blur>=15px、0 裸 :root", () => {
        const files = [
            "../src/index.scss",
            "../src/ui/marketplace-studio.svelte",
            "../src/ui/quick-card.svelte",
            "../src/ui/deck-manager.svelte",
            "../src/ui/dashboard.svelte",
            "../src/ui/stats-page.svelte",
            "../src/ui/kit/LvHeatmap.svelte",
            "../src/ui/kit/LvCalendar.svelte",
        ];
        for (const rel of files) {
            const content = fs.readFileSync(path.resolve(import.meta.dirname, rel), "utf8");
            expect(content).not.toMatch(/:has\(/);
            const blurs = [...content.matchAll(/blur\(\s*(\d+(?:\.\d+)?)px\s*\)/g)].map(m => Number(m[1]));
            expect(blurs.filter(v => v >= 15)).toEqual([]);
            const bareRoots = content.split("\n").filter(line => /^\s*:root\b/.test(line));
            expect(bareRoots).toEqual([]);
        }
    });
});
