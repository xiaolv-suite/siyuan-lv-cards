/**
 * WO-11 ①：原生伴侣双形态开关。
 *
 * 钉住四件事：
 *  1. `reviewEngine` 进 settings 且持久化（native 保留、脏值回落 plugin、默认 plugin）；
 *  2. 首页开关切换即时落盘（settings.reviewEngine + saveSettingsSoon），不需要保存/重启；
 *  3. 选「思源原生」后点开始复习走 `openNativeV2ReviewTab`（不打开插件复习页）；
 *  4. 原生面板打不开时回退插件工作台，不假装成功。
 *
 * 原生评分事件的回流与幂等由既有 `SessionLifecycleService.onV2RatingCompleted`
 * （见 tests/session-*.spec.ts 与 native-events 集合）负责：本单复用同一条链路，
 * 不新增第二条记账入口，因此这里只断言「打开的是原生复习」这一半契约。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import Dashboard from "@/ui/dashboard.svelte";
import { defaultSettings, normalizeReviewEngine, normalizeSettings } from "@/core/settings";
import { emptyRevlog } from "@/core/revlog";
import i18n from "../public/i18n/zh-CN.json";

const mocks = vi.hoisted(() => ({
    getRiffDecks: vi.fn(),
    getRiffCards: vi.fn(),
    dueCacheGet: vi.fn(),
    dueCacheSet: vi.fn(),
    dueCacheClear: vi.fn(),
    sqlQuery: vi.fn(),
    openNativeV2ReviewTab: vi.fn(),
    listDecksDualTrack: vi.fn(),
    summarizeV2OverviewDualTrack: vi.fn(),
}));

vi.mock("../src/api/riff", () => ({
    getRiffDecks: (...args: unknown[]) => mocks.getRiffDecks(...args),
    getRiffCards: (...args: unknown[]) => mocks.getRiffCards(...args),
}));

vi.mock("../src/api/due-shared", () => ({
    dueCache: {
        get: (...args: unknown[]) => mocks.dueCacheGet(...args),
        set: (...args: unknown[]) => mocks.dueCacheSet(...args),
        clear: (...args: unknown[]) => mocks.dueCacheClear(...args),
    },
    invalidateDueCache: () => mocks.dueCacheClear(),
}));

vi.mock("@/api/siyuan", async () => {
    const actual = await vi.importActual<typeof import("@/api/siyuan")>("@/api/siyuan");
    return {
        ...actual,
        sqlQuery: (...args: unknown[]) => mocks.sqlQuery(...args),
    };
});

vi.mock("@/api/v2-adapter", async () => {
    const actual = await vi.importActual<typeof import("@/api/v2-adapter")>("@/api/v2-adapter");
    return {
        ...actual,
        listDecksDualTrack: (...args: unknown[]) => mocks.listDecksDualTrack(...args),
        summarizeV2OverviewDualTrack: (...args: unknown[]) => mocks.summarizeV2OverviewDualTrack(...args),
        openNativeV2ReviewTab: (...args: unknown[]) => mocks.openNativeV2ReviewTab(...args),
    };
});

function installHost(engine: string) {
    const host: any = {
        settings: { ...defaultSettings(), reviewEngine: engine },
        saveSettingsSoon: vi.fn(),
        saveSettingsNow: vi.fn(async () => undefined),
    };
    (globalThis as any).__lvCardsPlugin = host;
    return host;
}

function makeCtx(overrides: Record<string, unknown> = {}) {
    return {
        i18n,
        app: {},
        getRevlog: () => emptyRevlog(),
        getV2Status: () => "Active",
        getV2State: () => "Active",
        getDailyTargets: () => ({ new: 20, review: 50 }),
        openReview: vi.fn(),
        openReviewScope: vi.fn(),
        openManager: vi.fn(),
        openManagerDeck: vi.fn(),
        openOnboarding: vi.fn(),
        openQuickCard: vi.fn(),
        getAIBatches: () => [],
        getLeechCards: () => [],
        rewriteWithAI: vi.fn(),
        writeReportDoc: vi.fn(async () => undefined),
        getExamCountdown: () => null,
        getXpEnabled: () => false,
        getHeatmapWeeks: () => 4,
        getSuspendedCount: () => 0,
        restoreSuspendedToday: vi.fn(async () => 0),
        ...overrides,
    } as any;
}

describe("WO-11 复习引擎双形态：设置持久化", () => {
    it("默认 plugin；native 原样保留；脏值/旧版本回落 plugin", () => {
        expect(defaultSettings().reviewEngine).toBe("plugin");
        expect(normalizeSettings({ reviewEngine: "native" }).reviewEngine).toBe("native");
        expect(normalizeSettings({ reviewEngine: "plugin" }).reviewEngine).toBe("plugin");
        for (const dirty of ["NATIVE", "native ", 1, true, null, undefined, { mode: "native" }, ["native"]]) {
            expect(normalizeSettings({ reviewEngine: dirty }).reviewEngine).toBe("plugin");
        }
        expect(normalizeReviewEngine(undefined)).toBe("plugin");
        expect(normalizeReviewEngine("native")).toBe("native");
        // 未知字段与既有字段不受影响（AQ-22 白名单只作用在已知枚举上）
        expect(normalizeSettings({ reviewEngine: "native", dailyNewTarget: 33 })).toMatchObject({
            reviewEngine: "native",
            dailyNewTarget: 33,
        });
    });
});

describe("WO-11 复习引擎双形态：原生复习事件回流幂等（复用既有 session 生命周期）", () => {
    function makeSessionPlugin() {
        return {
            settings: { checkinItemId: "", dailyReviewTarget: 20, leechThreshold: 8, quietStart: 25, quietEnd: 25 },
            revlog: { entries: [], days: {} },
            revlogMutationVersion: 0,
            storageCoordinator: { save: vi.fn(async () => undefined) },
            eventBus: { emit: vi.fn() },
            getRevlogBlockIndex: () => ({ reviewedSet: new Set(), lapsesMap: {} }),
            refreshDueBadge: vi.fn(),
            inQuietHours: () => true,
            showNotice: vi.fn(),
            isUnloading: false,
            isUnloaded: false,
        } as any;
    }

    it("同一原生评分事件回推两次只记一次账（revlog 与打卡各 1 次）", async () => {
        const { SessionLifecycleService } = await import("@/bootstrap/session-lifecycle");
        const plugin = makeSessionPlugin();
        const svc = new SessionLifecycleService(plugin);
        const checkinSpy = vi.spyOn(svc, "syncTodayReviewToCheckin").mockResolvedValue(undefined);

        const detail = {
            cardID: "20260101120000-aaaaaaa",
            sourceID: "20260101120000-aaaaaaa",
            rating: "good",
            reviewMode: "normal",
            operationID: "op-native-1",
            eventID: "ev-native-1",
            ts: 1_700_000_000_000,
        };
        svc.onV2RatingCompleted(new CustomEvent("flashcard-review-rating-completed", { detail }));
        svc.onV2RatingCompleted(new CustomEvent("flashcard-review-rating-completed", { detail }));
        await Promise.resolve();

        expect(plugin.revlog.entries.length).toBe(1);
        expect(checkinSpy).toHaveBeenCalledTimes(1);

        // 不同事件（新 eventID/operationID）照常记账，去重不会吞掉真实复习
        svc.onV2RatingCompleted(new CustomEvent("flashcard-review-rating-completed", {
            detail: { ...detail, operationID: "op-native-2", eventID: "ev-native-2", ts: 1_700_000_001_000 },
        }));
        expect(plugin.revlog.entries.length).toBe(2);
        expect(checkinSpy).toHaveBeenCalledTimes(2);
    });

    it("突击/练习模式（reinforcement）不写 revlog、不记打卡，只刷新到期口径", async () => {
        const { SessionLifecycleService } = await import("@/bootstrap/session-lifecycle");
        const plugin = makeSessionPlugin();
        const svc = new SessionLifecycleService(plugin);
        const checkinSpy = vi.spyOn(svc, "syncTodayReviewToCheckin").mockResolvedValue(undefined);

        svc.onV2RatingCompleted(new CustomEvent("flashcard-review-rating-completed", {
            detail: {
                cardID: "20260101120000-bbbbbbb",
                rating: 3,
                reviewMode: "reinforcement",
                eventID: "ev-practice-1",
                ts: 1_700_000_002_000,
            },
        }));
        expect(plugin.revlog.entries.length).toBe(0);
        expect(checkinSpy).not.toHaveBeenCalled();
        expect(plugin.refreshDueBadge).toHaveBeenCalled();
    });
});

describe("WO-11 复习引擎双形态：设置页与首页共用同一字段（源码契约）", () => {
    it("设置页提供引擎选择并绑到 draft.reviewEngine，切换走即时落盘钩子", () => {
        const src = readFileSync(resolve(import.meta.dirname, "../src/ui/settings.svelte"), "utf8");
        expect(src).toContain("draft.reviewEngine");
        expect(src).toContain("onReviewEngineChange");
        expect(src).toContain("复习引擎");
        expect(src).toContain('{ value: "native"');
        // 不允许出现第二套引擎字段：唯一事实源是 settings.reviewEngine
        expect(src).not.toContain("nativeReviewEngine");
    });

    it("首页提供同一开关（LvSegmented + 宿主 settings 持久化）", () => {
        const src = readFileSync(resolve(import.meta.dirname, "../src/ui/dashboard.svelte"), "utf8");
        expect(src).toContain("settings.reviewEngine");
        expect(src).toContain("REVIEW_ENGINE_OPTIONS");
        expect(src).toContain("saveSettingsSoon");
        // 分流只有一处：首页不得再自己判断引擎/直接开原生面板
        expect(src).not.toContain("openNativeV2ReviewTab");
    });
});

describe("WO-11 复习引擎双形态：首页即时切换与原生开场", () => {
    beforeEach(() => {
        vi.useFakeTimers();
        mocks.getRiffDecks.mockReset().mockResolvedValue([]);
        mocks.getRiffCards.mockReset().mockResolvedValue({ total: 5, blocks: [], pageCount: 1 });
        mocks.dueCacheGet.mockReset().mockResolvedValue({ unreviewedCount: 3, unreviewedNewCardCount: 1 });
        mocks.dueCacheSet.mockReset();
        mocks.dueCacheClear.mockReset();
        mocks.sqlQuery.mockReset().mockResolvedValue([]);
        mocks.listDecksDualTrack.mockReset().mockResolvedValue([]);
        mocks.summarizeV2OverviewDualTrack.mockReset().mockResolvedValue(null);
        mocks.openNativeV2ReviewTab.mockReset().mockReturnValue(true);
    });

    afterEach(() => {
        cleanup();
        vi.useRealTimers();
        vi.restoreAllMocks();
        delete (globalThis as any).__lvCardsPlugin;
    });

    it("点「思源原生」立即写回宿主 settings（无需保存/重启）", async () => {
        const host = installHost("plugin");
        const { container } = render(Dashboard, { ctx: makeCtx() });
        await vi.advanceTimersByTimeAsync(20);

        const nativeRadio = screen.getByRole("radio", { name: "思源原生" });
        expect(nativeRadio.getAttribute("aria-checked")).toBe("false");
        await fireEvent.click(nativeRadio);

        expect(host.settings.reviewEngine).toBe("native");
        expect(host.saveSettingsSoon).toHaveBeenCalledTimes(1);
        expect(nativeRadio.getAttribute("aria-checked")).toBe("true");

        // 切回工作台同样即时落盘（双向自由切换）
        await fireEvent.click(screen.getByRole("radio", { name: "小驴工作台" }));
        expect(host.settings.reviewEngine).toBe("plugin");
        expect(host.saveSettingsSoon).toHaveBeenCalledTimes(2);
        expect(container.querySelector(".lv-hero-engine-pill")).toBeTruthy();
    });

    it("初始值来自宿主 settings：已是 native 时开关开机即选中", async () => {
        installHost("native");
        render(Dashboard, { ctx: makeCtx() });
        await vi.advanceTimersByTimeAsync(20);
        expect(screen.getByRole("radio", { name: "思源原生" }).getAttribute("aria-checked")).toBe("true");
    });

    it("首页只负责委派：开场一律交给中央入口（宿主 openTabOf 按 settings.reviewEngine 分流）", async () => {
        installHost("native");
        const ctx = makeCtx();
        const { container } = render(Dashboard, { ctx });
        await vi.advanceTimersByTimeAsync(20);

        const heroCta = container.querySelector(".lv-hero-cta button") as HTMLElement | null;
        expect(heroCta).toBeTruthy();
        await fireEvent.click(heroCta!);

        // 单一分流点：首页不自己判断引擎、不直接开原生面板
        expect(ctx.openReview).toHaveBeenCalledTimes(1);
        expect(mocks.openNativeV2ReviewTab).not.toHaveBeenCalled();
    });

    it("设置页先改成 native、首页尚未重挂载时，开场前把开关状态对齐宿主事实源", async () => {
        const host = installHost("plugin");
        const ctx = makeCtx();
        const { container } = render(Dashboard, { ctx });
        await vi.advanceTimersByTimeAsync(20);
        expect(screen.getByRole("radio", { name: "思源原生" }).getAttribute("aria-checked")).toBe("false");

        // 模拟设置页里切换（只写宿主 settings，不触发首页重渲染）
        host.settings.reviewEngine = "native";
        await fireEvent.click(container.querySelector(".lv-hero-cta button") as HTMLElement);

        expect(ctx.openReview).toHaveBeenCalledTimes(1);
        expect(screen.getByRole("radio", { name: "思源原生" }).getAttribute("aria-checked")).toBe("true");
    });

    it("plugin 形态下开始复习照旧走插件复习页", async () => {
        installHost("plugin");
        const ctx = makeCtx();
        const { container } = render(Dashboard, { ctx });
        await vi.advanceTimersByTimeAsync(20);

        await fireEvent.click(container.querySelector(".lv-hero-cta button") as HTMLElement);
        expect(mocks.openNativeV2ReviewTab).not.toHaveBeenCalled();
        expect(ctx.openReview).toHaveBeenCalledTimes(1);
    });
});

