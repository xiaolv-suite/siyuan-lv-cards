/**
 * WO-06 · 维护中心 / 学习日历 / 备考页 / 集市入库 V2 化回归
 *
 * 覆盖三块：
 * 1) `collectV2InvalidSources` / `summarizeInvalidSources` 纯函数（常规、全失效、空输入、重复与空串、降级）；
 * 2) `runDualTrackSource` 双轨原语（V2 Active / V1 回退 / V2 异常无感降级 / 两条路径返回一致）；
 * 3) 点位级双轨切换（维护中心失效源、学习日历、备考页卡组、集市入库）全部走注入 stub，不碰真实内核。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import i18n from "../public/i18n/zh-CN.json";
import { emptyRevlog } from "../src/core/revlog";
import {
    collectV2InvalidSources,
    normalizeCardBlockIDs,
    runDualTrackSource,
    summarizeInvalidSources,
} from "../src/core/maintenance-v2-sources";

const v2 = vi.hoisted(() => ({
    active: false,
    transport: true,
    listDecks: vi.fn(),
    queryCards: vi.fn(),
    fetchBlocks: vi.fn(),
}));
const riff = vi.hoisted(() => ({
    getRiffDecks: vi.fn(),
    getRiffCards: vi.fn(),
    getRiffCardsByBlockIDs: vi.fn(),
}));
const siyuanApi = vi.hoisted(() => ({ getNotebooks: vi.fn() }));
const v2Client = vi.hoisted(() => ({
    inspectInvalid: vi.fn(),
    listConflicts: vi.fn(),
}));

vi.mock("../src/api/v2-client", async (importOriginal) => {
    const actual = await importOriginal<any>();
    return {
        ...actual,
        inspectFlashcardInvalidSources: (...args: any[]) => v2Client.inspectInvalid(...args),
        listFlashcardConflicts: (...args: any[]) => v2Client.listConflicts(...args),
    };
});

vi.mock("../src/api/v2-adapter", async (importOriginal) => {
    const actual = await importOriginal<any>();
    return {
        ...actual,
        isV2Active: () => v2.active,
        hasV2TransportAvailable: () => v2.transport,
        listDecksDualTrack: (...args: any[]) => v2.listDecks(...args),
        queryCardsDualTrack: (...args: any[]) => v2.queryCards(...args),
        fetchV2CardBlockIDs: (...args: any[]) => v2.fetchBlocks(...args),
    };
});
vi.mock("../src/api/riff", async (importOriginal) => ({ ...(await importOriginal<any>()), ...riff }));
vi.mock("../src/api/siyuan", async (importOriginal) => ({ ...(await importOriginal<any>()), ...siyuanApi }));

import { probeExistingCardBlocks } from "../src/bootstrap/maintenance-fallback";
import { installMarketplaceItemToDeck, chooseInstallNotebook } from "../src/core/marketplace-service";
import { DEFAULT_MARKETPLACE_CATALOG, type MarketplaceItem } from "../src/core/marketplace";
import LearningPage from "../src/ui/learning-page.svelte";
import ExamPage from "../src/ui/exam-page.svelte";
import MaintenancePage from "../src/ui/maintenance-page.svelte";

beforeEach(() => {
    v2.active = false;
    v2.transport = true;
    v2.listDecks.mockReset();
    v2.queryCards.mockReset();
    v2.fetchBlocks.mockReset();
    v2Client.inspectInvalid.mockReset();
    v2Client.listConflicts.mockReset();
    v2Client.inspectInvalid.mockResolvedValue({ sources: [] });
    v2Client.listConflicts.mockResolvedValue([]);
    riff.getRiffDecks.mockReset();
    riff.getRiffCards.mockReset();
    riff.getRiffCardsByBlockIDs.mockReset();
    siyuanApi.getNotebooks.mockReset();
    riff.getRiffDecks.mockResolvedValue([]);
    riff.getRiffCards.mockResolvedValue({ blocks: [], total: 0, pageCount: 1 });
    riff.getRiffCardsByBlockIDs.mockResolvedValue({ blocks: [] });
    Object.defineProperty(window, "siyuan", {
        configurable: true,
        value: { languages: { cancel: "取消", confirm: "确定" } },
    });
    window.localStorage.clear();
});

afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
});

function localDateForTest(ts: number): string {
    const d = new Date(ts);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

// ---------------------------------------------------------------------------
// 1. 纯函数：失效源清单
// ---------------------------------------------------------------------------

describe("collectV2InvalidSources · V2 失效源判定", () => {
    it("常规：按输入顺序拆分有效源与失效源", async () => {
        const probe = vi.fn(async () => new Set(["b-1", "b-3"]));
        const result = await collectV2InvalidSources({ cardBlockIDs: ["b-1", "b-2", "b-3", "b-4"], probe });

        expect(probe).toHaveBeenCalledTimes(1);
        expect(probe).toHaveBeenCalledWith(["b-1", "b-2", "b-3", "b-4"]);
        expect(result).toEqual({ valid: ["b-1", "b-3"], invalid: ["b-2", "b-4"], degraded: false });
    });

    it("全失效：探测结果为空集时所有块都进 invalid", async () => {
        const result = await collectV2InvalidSources({
            cardBlockIDs: ["a", "b", "c"],
            probe: async () => new Set<string>(),
        });

        expect(result.valid).toEqual([]);
        expect(result.invalid).toEqual(["a", "b", "c"]);
        expect(result.degraded).toBe(false);
    });

    it("空输入：不触发探测，原样返回空清单", async () => {
        const probe = vi.fn(async () => new Set<string>());
        for (const input of [[], ["", "   "], [null, undefined, 42 as unknown as string]]) {
            const result = await collectV2InvalidSources({ cardBlockIDs: input, probe });
            expect(result).toEqual({ valid: [], invalid: [], degraded: false });
        }
        expect(probe).not.toHaveBeenCalled();
    });

    it("重复与空串：去空白、大小写不敏感去重后只探测一次，保留首次写法", async () => {
        const probe = vi.fn(async () => new Set(["b-1"]));
        const result = await collectV2InvalidSources({
            cardBlockIDs: [" b-1 ", "B-1", "", "  ", null, "b-2", "B-2", "b-1"],
            probe,
        });

        expect(probe).toHaveBeenCalledWith(["b-1", "b-2"]);
        expect(result.valid).toEqual(["b-1"]);
        expect(result.invalid).toEqual(["b-2"]);
    });

    it("探测结果带空白/大小写混写时仍能正确匹配", async () => {
        const result = await collectV2InvalidSources({
            cardBlockIDs: ["b-1", "b-2"],
            probe: async () => new Set([" B-1 "]),
        });

        expect(result.valid).toEqual(["b-1"]);
        expect(result.invalid).toEqual(["b-2"]);
    });

    it("探测抛错时 fail-open：不误报坏卡，标记降级", async () => {
        const result = await collectV2InvalidSources({
            cardBlockIDs: ["b-1", "b-2"],
            probe: async () => {
                throw new Error("kernel offline");
            },
        });

        expect(result.valid).toEqual(["b-1", "b-2"]);
        expect(result.invalid).toEqual([]);
        expect(result.degraded).toBe(true);
    });

    it("probe 缺失/返回空值时同样降级放行", async () => {
        expect(await collectV2InvalidSources({ cardBlockIDs: ["b-1"], probe: null })).toEqual({
            valid: ["b-1"], invalid: [], degraded: true,
        });
        expect(await collectV2InvalidSources({ cardBlockIDs: ["b-1"], probe: async () => null })).toEqual({
            valid: ["b-1"], invalid: [], degraded: true,
        });
    });

    it("normalizeCardBlockIDs 单独可用（UI/调用方复用）", () => {
        expect(normalizeCardBlockIDs([" A ", "a", "", null, "b"])).toEqual(["A", "b"]);
    });
});

describe("summarizeInvalidSources · 汇总文案数据", () => {
    it("按样例上限汇总数量并标记是否还有更多", () => {
        expect(summarizeInvalidSources(null)).toEqual({
            total: 0, invalid: 0, valid: 0, degraded: false, samples: [], hasMore: false,
        });

        const collection = { valid: ["v-1", "v-2"], invalid: ["i-1", "i-2", "i-3"], degraded: false };
        const summary = summarizeInvalidSources(collection, { sampleLimit: 2 });
        expect(summary.total).toBe(5);
        expect(summary.invalid).toBe(3);
        expect(summary.valid).toBe(2);
        expect(summary.samples).toEqual(["i-1", "i-2"]);
        expect(summary.hasMore).toBe(true);

        expect(summarizeInvalidSources(collection, { sampleLimit: 10 }).hasMore).toBe(false);
        expect(summarizeInvalidSources({ valid: [], invalid: [], degraded: true }).degraded).toBe(true);
    });
});

// ---------------------------------------------------------------------------
// 2. 双轨原语
// ---------------------------------------------------------------------------

describe("runDualTrackSource · 双轨读取原语", () => {
    it("未 Active 时只走 V1，不产生任何 V2 请求", async () => {
        const v2Call = vi.fn(async () => "v2");
        const v1Call = vi.fn(async () => "v1");

        expect(await runDualTrackSource({ v2Active: false, v2: v2Call, v1: v1Call })).toBe("v1");
        expect(v2Call).not.toHaveBeenCalled();
        expect(v1Call).toHaveBeenCalledTimes(1);
    });

    it("V2 Active 时走 V2，且不再触发 V1", async () => {
        const v2Call = vi.fn(async () => "v2");
        const v1Call = vi.fn(async () => "v1");

        expect(await runDualTrackSource({ v2Active: true, v2: v2Call, v1: v1Call })).toBe("v2");
        expect(v2Call).toHaveBeenCalledTimes(1);
        expect(v1Call).not.toHaveBeenCalled();
    });

    it("V2 抛错时无感降级到 V1（不向页面抛错、不返回空结果）", async () => {
        const v1Call = vi.fn(async () => ({ blocks: ["fallback"] }));
        const result = await runDualTrackSource({
            v2Active: true,
            v2: async () => {
                throw new Error("v2 transport down");
            },
            v1: v1Call,
        });

        expect(v1Call).toHaveBeenCalledTimes(1);
        expect(result).toEqual({ blocks: ["fallback"] });
    });

    it("V1 也失败时保留 V1 原错误语义", async () => {
        await expect(runDualTrackSource({
            v2Active: true,
            v2: async () => {
                throw new Error("v2");
            },
            v1: async () => {
                throw new Error("v1 boom");
            },
        })).rejects.toThrow("v1 boom");
    });

    it("同一份数据在 V2 Active 与 V1 回退两条路径上返回结构一致", async () => {
        const payload = [{ id: "deck-1", name: "原生卡组", size: 3, created: "", updated: "" }];
        const viaV2 = await runDualTrackSource({ v2Active: true, v2: async () => payload, v1: async () => [] });
        const viaV1 = await runDualTrackSource({ v2Active: false, v2: async () => [], v1: async () => payload });

        expect(viaV2).toEqual(viaV1);
    });
});

// ---------------------------------------------------------------------------
// 3. 点位：维护中心保存前置探测（maintenance-fallback）
// ---------------------------------------------------------------------------

describe("maintenance-fallback · 卡片来源探测双轨", () => {
    it("V1 轨道保持原 getRiffCardsByBlockIDs 行为", async () => {
        riff.getRiffCardsByBlockIDs.mockResolvedValue({ blocks: [{ id: "blk-1" }, { id: "blk-2" }] });
        const result = await probeExistingCardBlocks(["blk-1", "blk-2"]);

        expect(riff.getRiffCardsByBlockIDs).toHaveBeenCalledWith(["blk-1", "blk-2"]);
        expect(v2.fetchBlocks).not.toHaveBeenCalled();
        expect(result).toEqual({ blocks: [{ id: "blk-1" }, { id: "blk-2" }] });
    });

    it("V2 Active 时用原生卡源反查，返回结构保持一致", async () => {
        v2.active = true;
        v2.fetchBlocks.mockResolvedValue(new Set(["blk-2"]));
        const result = await probeExistingCardBlocks(["blk-1", "blk-2"]);

        expect(v2.fetchBlocks).toHaveBeenCalledWith(["blk-1", "blk-2"]);
        expect(riff.getRiffCardsByBlockIDs).not.toHaveBeenCalled();
        expect(result).toEqual({ blocks: [{ id: "blk-2" }] });
    });

    it("V2 探测抛错时无感回退 V1，不让保存链路报错", async () => {
        v2.active = true;
        v2.fetchBlocks.mockRejectedValue(new Error("v2 down"));
        riff.getRiffCardsByBlockIDs.mockResolvedValue({ blocks: [{ id: "blk-1" }] });

        await expect(probeExistingCardBlocks(["blk-1"])).resolves.toEqual({ blocks: [{ id: "blk-1" }] });
        expect(riff.getRiffCardsByBlockIDs).toHaveBeenCalledTimes(1);
    });

    it("空输入不发任何请求", async () => {
        await expect(probeExistingCardBlocks([])).resolves.toEqual({ blocks: [] });
        expect(v2.fetchBlocks).not.toHaveBeenCalled();
        expect(riff.getRiffCardsByBlockIDs).not.toHaveBeenCalled();
    });
});

// ---------------------------------------------------------------------------
// 4. 点位：学习日历卡源双轨
// ---------------------------------------------------------------------------

describe("learning-page · 学习日历卡源双轨", () => {
    const pageProps = () => ({
        i18n,
        goals: { get: () => ({ version: 1, goals: [] }), save: vi.fn(), remove: vi.fn() },
        getRevlog: emptyRevlog,
        getDailyTargets: () => ({ new: 5, review: 10 }),
        initialTab: "calendar" as const,
    });

    it("V1 轨道逐页读 getRiffCards，并照旧产出预测", async () => {
        const today = localDateForTest(Date.now());
        riff.getRiffCards.mockResolvedValue({
            blocks: [{ riffCard: { due: `${today}T12:00:00`, state: 2 } }],
            pageCount: 1,
        });
        const { container } = render(LearningPage, pageProps());

        await waitFor(() => expect(container.querySelector(".lv-cal .tiny")?.textContent)
            .toContain(`${i18n.learningPage.forecastDue} 1`));
        expect(riff.getRiffCards).toHaveBeenCalledWith("", 1, 100);
        expect(v2.queryCards).not.toHaveBeenCalled();
    });

    it("V2 Active 改读 queryCardsDualTrack，两条路径的预测结果一致", async () => {
        const today = localDateForTest(Date.now());
        const blocks = [{ id: "blk-1", riffCard: { due: `${today}T12:00:00`, state: 2 } }];
        riff.getRiffCards.mockResolvedValue({ blocks, total: 1, pageCount: 1 });
        v2.queryCards.mockResolvedValue({ blocks, total: 1, pageCount: 1 });

        const v1View = render(LearningPage, pageProps());
        await waitFor(() => expect(v1View.container.querySelector(".lv-cal .tiny")?.textContent)
            .toContain(`${i18n.learningPage.forecastDue} 1`));
        const v1Caption = v1View.container.querySelector(".lv-cal .tiny")?.textContent;
        v1View.unmount();

        v2.active = true;
        const v2View = render(LearningPage, pageProps());
        await waitFor(() => expect(v2View.container.querySelector(".lv-cal .tiny")?.textContent)
            .toContain(`${i18n.learningPage.forecastDue} 1`));

        expect(v2.queryCards).toHaveBeenCalledWith(expect.objectContaining({ deckID: "", page: 1, pageSize: 100 }));
        expect(v2View.container.querySelector(".lv-cal .tiny")?.textContent).toBe(v1Caption);
    });
});

// ---------------------------------------------------------------------------
// 5. 点位：备考页卡组来源双轨（Esc/焦点改造保持原样，这里只验证卡组来源）
// ---------------------------------------------------------------------------

describe("exam-page · 范围卡组来源双轨", () => {
    const examT = {
        dashboard: { refresh: "重试" },
        review: { scopeNotebooks: "笔记本" },
        exam: {
            title: "考试冲刺", pageSub: "每日建议", newPlan: "新建考试计划", scopeAll: "全部范围",
            needName: "请填写计划名称", needDate: "请选择考试日期", untitled: "未命名计划", planName: "计划名称",
            examDateLabel: "考试日期", scopeLabel: "范围", totalCardsLabel: "总卡量", totalCardsHint: "可选",
            cramDaysLabel: "考前天数", editPlan: "编辑考试计划", delete: "删除", emptyHint: "暂无计划",
            loadFailed: "加载失败", cramOn: "冲刺", daysLeft: "剩 ${n} 天", passed: "已过", startToday: "开始今日",
            resume: "恢复", edit: "编辑", report: "报告", writeDoc: "写入", archive: "归档", pause: "暂停", enable: "启用",
            dailyTarget: "每日", cardsUnit: "张", pace: "进度", adviceExpired: "已结束", adviceCapacityUnknown: "未知 ${observed}",
            adviceToday: "今日 ${n}", adviceBehind: "落后 ${n}", adviceOverCap: "需 ${n}", advicePreview: "参考",
        },
    };
    const examProps = () => ({
        i18n: examT,
        plans: { version: 1 as const, plans: [] },
        onSavePlan: vi.fn(async () => ({ version: 1 as const, plans: [] })),
        onDeletePlan: vi.fn(async () => ({ version: 1 as const, plans: [] })),
        onReviewScope: vi.fn(),
        onReport: vi.fn(),
        onWriteReport: vi.fn(async () => undefined),
        onError: vi.fn(),
        getRevlog: () => ({ entries: [] }),
        getDailyCap: () => 20,
    });
    const decks = [{ id: "deck-1", name: "原生卡组", size: 3, created: "", updated: "" }];

    async function openEditorAndReadDeckOptions() {
        await fireEvent.click(await screen.findByRole("button", { name: "+ 新建考试计划" }));
        await waitFor(() => expect(screen.getByRole("option", { name: "原生卡组" })).toBeTruthy());
        return screen.getAllByRole("option").map((option) => option.textContent?.trim());
    }

    it("V1 轨道仍走 getRiffDecks", async () => {
        riff.getRiffDecks.mockResolvedValue(decks);
        siyuanApi.getNotebooks.mockResolvedValue([]);
        render(ExamPage, examProps());

        const options = await openEditorAndReadDeckOptions();
        expect(riff.getRiffDecks).toHaveBeenCalledTimes(1);
        expect(v2.listDecks).not.toHaveBeenCalled();
        expect(options).toEqual(["全部范围", "原生卡组"]);
    });

    it("V2 Active 改读原生卡组，两条路径下拉项完全一致", async () => {
        riff.getRiffDecks.mockResolvedValue(decks);
        siyuanApi.getNotebooks.mockResolvedValue([]);
        const v1View = render(ExamPage, examProps());
        const v1Options = await openEditorAndReadDeckOptions();
        v1View.unmount();
        cleanup();

        v2.active = true;
        v2.listDecks.mockResolvedValue(decks);
        render(ExamPage, examProps());
        const v2Options = await openEditorAndReadDeckOptions();

        expect(v2.listDecks).toHaveBeenCalledTimes(1);
        expect(riff.getRiffDecks).toHaveBeenCalledTimes(1);
        expect(v2Options).toEqual(v1Options);
    });
});

// ---------------------------------------------------------------------------
// 6. 点位：维护中心 V2 失效源展示
// ---------------------------------------------------------------------------

describe("maintenance-page · V2 失效源扫描与展示", () => {
    const maintenanceProps = (overrides: Record<string, unknown> = {}) => ({
        i18n,
        maintenance: {
            scan: vi.fn(async () => ({ items: [] })),
            suspendToday: vi.fn(async () => undefined),
            unsuspendToday: vi.fn(async () => undefined),
            isSuspendedToday: () => false,
            openSource: vi.fn(async () => undefined),
            openCard: vi.fn(),
            ...overrides,
        },
    });

    it("非 V2 轨道完全不渲染该区块，也不产生 V2 请求", async () => {
        riff.getRiffCards.mockResolvedValue({ blocks: [], pageCount: 1 });
        const { container } = render(MaintenancePage, maintenanceProps());

        await waitFor(() => expect(container.querySelector(".lv-maint-v2")).toBeNull());
        expect(v2Client.inspectInvalid).not.toHaveBeenCalled();
        expect(v2Client.listConflicts).not.toHaveBeenCalled();
        expect(v2.queryCards).not.toHaveBeenCalled();
        expect(v2.fetchBlocks).not.toHaveBeenCalled();
    });

    it("V2 Active 时直接调原生 inspectInvalidSources/listConflicts 展示失效源与冲突，并可单条跳转打开源块", async () => {
        v2.active = true;
        v2Client.inspectInvalid.mockResolvedValue({
            sources: [
                { sourceID: "src-gone", revisionID: "rev-1", blockIDs: ["blk-gone"], cardCount: 1, reason: "missing" },
            ],
        });
        v2Client.listConflicts.mockResolvedValue([
            {
                entityType: "cardSource",
                entityID: "src-conflict",
                selectedRevisionID: "rev-a",
                detectedAt: Date.now(),
                revisions: [{ revisionID: "rev-a", updatedAt: 1, deleted: false }, { revisionID: "rev-b", updatedAt: 2, deleted: false }],
            },
        ]);
        const openSource = vi.fn(async () => undefined);
        const { container } = render(MaintenancePage, maintenanceProps({ openSource }));

        await waitFor(() => expect(container.querySelector(".lv-maint-v2")).toBeTruthy());
        await waitFor(() => expect(container.textContent?.replace(/\s+/g, " ")).toContain("V2 失效源卡片 1 张"));
        expect(container.textContent).toContain("blk-gone");
        expect(container.textContent).not.toContain("blk-alive");
        expect(container.textContent).toContain("V2 未解决冲突 1 组");
        expect(container.textContent).toContain("cardSource:src-conflict");
        expect(v2Client.inspectInvalid).toHaveBeenCalledWith({});
        expect(v2Client.listConflicts).toHaveBeenCalledWith({ limit: 100, offset: 0 });
        expect(v2.queryCards).not.toHaveBeenCalled();
        expect(v2.fetchBlocks).not.toHaveBeenCalled();

        const openButton = Array.from(container.querySelectorAll<HTMLButtonElement>(".lv-maint-v2-item button"))
            .find((button) => button.textContent?.includes("打开源块"));
        expect(openButton).toBeTruthy();
        await fireEvent.click(openButton!);
        await waitFor(() => expect(openSource).toHaveBeenCalledWith("blk-gone"));
    });

    it("原生端点失败时展示明确错误，不伪造坏卡也不回退旧客户端扫描", async () => {
        v2.active = true;
        v2Client.inspectInvalid.mockRejectedValue(new Error("kernel busy"));
        v2Client.listConflicts.mockRejectedValue(new Error("kernel busy"));
        const { container } = render(MaintenancePage, maintenanceProps());

        await waitFor(() => expect(container.querySelector(".lv-maint-repair-error")).toBeTruthy());
        expect(container.textContent).toContain("检测 V2 失效源失败：");
        expect(container.textContent).toContain("读取 V2 冲突失败：");
        expect(v2.queryCards).not.toHaveBeenCalled();
        expect(v2.fetchBlocks).not.toHaveBeenCalled();
    });
});

// ---------------------------------------------------------------------------
// 7. 点位：集市入库（卡组来源双轨 + 加密笔记本排除）
// ---------------------------------------------------------------------------

describe("marketplace-service · 入库双轨与加密笔记本排除", () => {
    const item = DEFAULT_MARKETPLACE_CATALOG.items[0] as MarketplaceItem;

    function deps(overrides: Record<string, unknown> = {}) {
        return {
            getRiffDecks: vi.fn(async () => [{ id: "deck-existing", name: item.title, size: 0, created: "", updated: "" }]),
            createDocWithMd: vi.fn(async () => "doc-1"),
            appendBlock: vi.fn(async () => ["blk-1"]),
            addRiffCards: vi.fn(async () => null),
            setBlockAttrs: vi.fn(async () => undefined),
            ...overrides,
        } as any;
    }

    it("chooseInstallNotebook 排除加密本，并优先小驴统一空间", () => {
        const choice = chooseInstallNotebook([
            { id: "nb-plain", name: "普通本" },
            { id: "nb-encrypted", name: "加密本", encrypted: true },
            { id: "nb-lv", name: "小驴闪卡空间" },
        ]);

        expect(choice.notebook?.id).toBe("nb-lv");
        expect(choice.encryptedNames).toEqual(["加密本"]);
    });

    it("全部笔记本都加密时 chooseInstallNotebook 返回空落点", () => {
        const choice = chooseInstallNotebook([{ id: "nb-1", name: "加密本", encrypted: true }]);
        expect(choice.notebook).toBeNull();
        expect(choice.encryptedNames).toEqual(["加密本"]);
    });

    it("入库落点跳过加密笔记本（即便它命中「小驴」命名）", async () => {
        const createDocWithMd = vi.fn(async () => "doc-1");
        const result = await installMarketplaceItemToDeck(item, deps({
            createDocWithMd,
            getNotebooks: async () => [
                { id: "nb-encrypted", name: "小驴闪卡空间", encrypted: true },
                { id: "nb-plain", name: "普通本" },
            ],
        }));

        expect(result.success).toBe(true);
        expect(createDocWithMd).toHaveBeenCalledWith("nb-plain", expect.any(String), expect.any(String));
    });

    it("只有加密笔记本可用时直接拒绝入库并给出可定位原因", async () => {
        const createDocWithMd = vi.fn(async () => "doc-1");
        const result = await installMarketplaceItemToDeck(item, deps({
            createDocWithMd,
            getNotebooks: async () => [{ id: "nb-encrypted", name: "加密本", encrypted: true }],
        }));

        expect(result.success).toBe(false);
        expect(result.error).toContain("加密笔记本");
        expect(result.error).toContain("加密本");
        expect(createDocWithMd).not.toHaveBeenCalled();
    });

    it("V1 轨道查组走 getRiffDecks，V2 Active 走原生卡组，结果一致", async () => {
        const existing = { id: "deck-from-mock", name: item.title, size: 2, created: "", updated: "" };
        riff.getRiffDecks.mockResolvedValue([existing]);

        const v1Result = await installMarketplaceItemToDeck(item, deps({
            getRiffDecks: undefined,
            getNotebooks: async () => [{ id: "nb-plain", name: "普通本" }],
        }));
        expect(riff.getRiffDecks).toHaveBeenCalledTimes(1);
        expect(v2.listDecks).not.toHaveBeenCalled();
        expect(v1Result.deckId).toBe("deck-from-mock");

        riff.getRiffDecks.mockClear();
        v2.active = true;
        v2.listDecks.mockResolvedValue([existing]);
        const v2Result = await installMarketplaceItemToDeck(item, deps({
            getRiffDecks: undefined,
            getNotebooks: async () => [{ id: "nb-plain", name: "普通本" }],
        }));

        expect(v2.listDecks).toHaveBeenCalledTimes(1);
        expect(riff.getRiffDecks).not.toHaveBeenCalled();
        expect(v2Result.deckId).toBe(v1Result.deckId);
        expect(v2Result.deckName).toBe(v1Result.deckName);
        expect(v2Result.count).toBe(v1Result.count);
    });
});
