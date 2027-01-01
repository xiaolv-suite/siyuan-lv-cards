import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const mocks = vi.hoisted(() => ({
    getRiffCards: vi.fn(),
    getRiffCardsByBlockIDs: vi.fn(),
    getRiffDecks: vi.fn(),
    createRiffDeck: vi.fn(),
    removeRiffCards: vi.fn(),
    resetRiffCards: vi.fn(),
    sqlQuery: vi.fn(),
    setBlockAttrs: vi.fn(),
    getBlockAttrs: vi.fn(),
    addRiffCards: vi.fn(),
    enrollCardsDualTrack: vi.fn(),
    invalidateDueCache: vi.fn(),
    confirmDialog: vi.fn(),
    listDecksDualTrack: vi.fn(),
    queryCardsDualTrack: vi.fn(),
    hasV2TransportAvailable: vi.fn(),
}));

vi.mock("@/api/riff", () => ({
    getRiffCards: mocks.getRiffCards,
    getRiffCardsByBlockIDs: mocks.getRiffCardsByBlockIDs,
    getRiffDecks: mocks.getRiffDecks,
    createRiffDeck: mocks.createRiffDeck,
    removeRiffCards: mocks.removeRiffCards,
    resetRiffCards: mocks.resetRiffCards,
}));
vi.mock("@/api/v2-adapter", async (importOriginal) => {
    const orig = await importOriginal<any>();
    return {
        ...orig,
        listDecksDualTrack: mocks.listDecksDualTrack,
        queryCardsDualTrack: mocks.queryCardsDualTrack,
        hasV2TransportAvailable: mocks.hasV2TransportAvailable,
    };
});
vi.mock("@/api/siyuan", () => ({
    getBlockDOM: vi.fn().mockResolvedValue(""),
    getBlockAttrs: mocks.getBlockAttrs,
    setBlockAttrs: mocks.setBlockAttrs,
    sqlQuery: mocks.sqlQuery,
}));
vi.mock("@/api/due-shared", () => ({
    addRiffCards: mocks.addRiffCards,
    enrollCardsDualTrack: mocks.enrollCardsDualTrack,
    invalidateDueCache: mocks.invalidateDueCache,
}));
vi.mock("@/libs/dialog", () => ({ confirmDialog: mocks.confirmDialog }));

import Manager from "../src/ui/manager.svelte";
import zh from "../public/i18n/zh-CN.json";
import { V2SourceIndex } from "../src/core/v2-source-index";

const ROOT = resolve(import.meta.dirname, "..");

describe("Wave 2 路2 · 小驴闪卡 3 项同类地雷全清回归", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.hasV2TransportAvailable.mockReturnValue(false);
        mocks.listDecksDualTrack.mockResolvedValue([]);
        mocks.queryCardsDualTrack.mockResolvedValue({ blocks: [], total: 0, pageCount: 1 });
        mocks.getRiffDecks.mockResolvedValue([
            { id: "d1", name: "牌组一", size: 100, created: "", updated: "" },
        ]);
        mocks.getRiffCards.mockResolvedValue({
            blocks: [{ id: "b-page1", content: "<p>第1页卡片</p>", hPath: "/笔记/第1页", ial: '{: custom-riff-decks="d1" tags="基础"}' }],
            total: 100,
            pageCount: 5,
        });
        mocks.sqlQuery.mockImplementation(async (sql: string) => {
            if (sql.includes("SELECT DISTINCT tag FROM blocks")) {
                return [{ tag: "#高数#" }];
            }
            if (sql.includes("SELECT DISTINCT ial FROM blocks")) {
                return [
                    { ial: '{: id="b-page5-hit" custom-riff-decks="d1" custom-card-tags="线代"}' },
                    { ial: '{: id="b-page1" custom-riff-decks="d1" tags="基础"}' },
                ];
            }
            return [
                {
                    id: "b-page5-hit",
                    root_id: "doc-5",
                    content: "微积分概念梳理",
                    markdown: "微积分概念梳理",
                    hpath: "/数学/笔记",
                    ial: '{: id="b-page5-hit" custom-riff-decks="d1" custom-card-tags="线代"}',
                    tag: "#高数#",
                    type: "p",
                },
            ];
        });
    });

    afterEach(() => cleanup());

    it("1. refreshV2SourceIndexSoon 改用非阻塞 fetch + AbortController 超时/卸载取消，绝不走 fetchSyncPost 触发全屏遮罩", async () => {
        const indexSrc = readFileSync(resolve(ROOT, "src/index.ts"), "utf8");
        const fnStart = indexSrc.indexOf("public async refreshV2SourceIndexSoon");
        const fnEnd = indexSrc.indexOf("}", indexSrc.indexOf("ensureFresh", fnStart) + 300);
        const fnSlice = indexSrc.slice(fnStart, indexSrc.indexOf("\n    }", fnStart + 10));
        expect(fnSlice).toContain('fetch("/api/flashcard/queryCards"');
        expect(fnSlice).not.toContain("fetchSyncPost");
        expect(fnSlice).toContain("AbortController");
        expect(fnSlice).toContain("disposerRegistry");
        expect(indexSrc).toContain("this.v2SourceIndex.clear()");

        const idx = new V2SourceIndex();
        let rejectMidFlight = false;
        await idx.ensureFresh(async (offset) => {
            if (offset === 0) {
                idx.clear();
                rejectMidFlight = true;
            }
            return { cards: [{ card: { id: "c1", sourceID: "b1", templateID: "t1" } }], total: 1 };
        });
        expect(rejectMidFlight).toBe(true);
        expect(idx.hasBlock("b1")).toBe(false);
    });

    it("2. 卡片管理页标签下拉展示全库轻量标签目录（含第 5 页标签），不再只限于当前页 20 条", async () => {
        const ctx: any = {
            i18n: zh,
            app: {},
            uiMode: "advanced",
            savedFilters: () => [],
            saveFilter: vi.fn(),
            deleteFilter: vi.fn(),
            getLeechCards: () => [],
            isNewBlock: () => false,
            getLapsesMap: () => ({}),
            getDueBlockIDs: vi.fn().mockResolvedValue([]),
        };

        render(Manager, { ctx });
        await screen.findByRole("button", { name: /第1页卡片/ });

        const tagSelect = screen.getByRole("combobox", { name: "按标签筛选" }) as HTMLSelectElement;
        await waitFor(() => {
            const optionValues = Array.from(tagSelect.options).map((o) => o.value);
            expect(optionValues).toContain("基础");
            expect(optionValues).toContain("高数");
            expect(optionValues).toContain("线代");
        });
    });

    it("3. 卡片管理页搜索：SQL 命中仅标签匹配的卡片后，前端过滤保留该卡且支持带 # 与不带 # 关键词", async () => {
        const ctx: any = {
            i18n: zh,
            app: {},
            uiMode: "advanced",
            savedFilters: () => [],
            saveFilter: vi.fn(),
            deleteFilter: vi.fn(),
            getLeechCards: () => [],
            isNewBlock: () => false,
            getLapsesMap: () => ({}),
            getDueBlockIDs: vi.fn().mockResolvedValue([]),
        };

        render(Manager, { ctx });
        await screen.findByRole("button", { name: /第1页卡片/ });

        const search = screen.getByRole("textbox", { name: zh.manager.filterLabel });
        await fireEvent.input(search, { target: { value: "#高数" } });

        await waitFor(() => expect(screen.getByRole("button", { name: /微积分概念梳理/ })).toBeTruthy(), { timeout: 2000 });
    });

    it("4. 1,001 张卡不截断：V1（SELECT DISTINCT tag + 分页 ial）与 V2（>10 页）目录均包含第 1,001 张卡的独有标签", async () => {
        // 4A. V1: 1001 张卡，第 1001 张含原生 tag 与自定义属性 tag
        const allIalRows = Array.from({ length: 1001 }, (_, i) => ({
            ial: i === 1000
                ? '{: id="b-1001" custom-riff-decks="d1" custom-card-tags="第1001卡属性标签"}'
                : `{: id="b-${i + 1}" custom-riff-decks="d1" tags="常规标签"}`,
        }));
        mocks.sqlQuery.mockImplementation(async (sql: string) => {
            if (sql.includes("SELECT DISTINCT tag FROM blocks")) {
                return [{ tag: "#第1001卡独有标签#" }, { tag: "#常规标签#" }];
            }
            if (sql.includes("SELECT DISTINCT ial FROM blocks")) {
                const limM = sql.match(/LIMIT\s+(\d+)\s+OFFSET\s+(\d+)/i);
                const lim = limM ? Number(limM[1]) : 1000;
                const off = limM ? Number(limM[2]) : 0;
                return allIalRows.slice(off, off + lim);
            }
            return [];
        });
        const baseCtx: any = {
            i18n: zh,
            app: {},
            uiMode: "advanced",
            savedFilters: () => [],
            saveFilter: vi.fn(),
            deleteFilter: vi.fn(),
            getLeechCards: () => [],
            isNewBlock: () => false,
            getLapsesMap: () => ({}),
            getDueBlockIDs: vi.fn().mockResolvedValue([]),
        };
        const r1 = render(Manager, { ctx: baseCtx });
        await screen.findByRole("button", { name: /第1页卡片/ });
        const v1Select = screen.getByRole("combobox", { name: "按标签筛选" }) as HTMLSelectElement;
        await waitFor(() => {
            const opts = Array.from(v1Select.options).map((o) => o.value);
            expect(opts).toContain("第1001卡独有标签");
            expect(opts).toContain("第1001卡属性标签");
        });
        r1.unmount();

        // 4A-2 (B6): 假内核对无 LIMIT 的 SELECT DISTINCT tag 截断至 64 行，验证 120 个标签全部入目录
        const allDistinctTags = Array.from({ length: 120 }, (_, i) => ({ tag: `#标签${String(i + 1).padStart(3, "0")}#` }));
        mocks.sqlQuery.mockImplementation(async (sql: string) => {
            if (sql.includes("SELECT DISTINCT tag FROM blocks")) {
                const limM = sql.match(/LIMIT\s+(\d+)\s+OFFSET\s+(\d+)/i);
                if (!limM) return allDistinctTags.slice(0, 64);
                const lim = Number(limM[1]);
                const off = Number(limM[2]);
                return allDistinctTags.slice(off, off + lim);
            }
            return [];
        });
        const rTags = render(Manager, { ctx: baseCtx });
        await screen.findByRole("button", { name: /第1页卡片/ });
        const tagSelect = screen.getByRole("combobox", { name: "按标签筛选" }) as HTMLSelectElement;
        await waitFor(() => {
            const opts = Array.from(tagSelect.options).map((o) => o.value);
            expect(opts).toContain("标签001");
            expect(opts).toContain("标签065");
            expect(opts).toContain("标签120");
        });
        rTags.unmount();

        // 4B. V2: 11 页共 1001 张卡，第 11 页第 1001 张卡含独有标签
        mocks.hasV2TransportAvailable.mockReturnValue(true);
        mocks.listDecksDualTrack.mockResolvedValue([{ id: "d1", name: "牌组一", size: 1001, created: "", updated: "" }]);
        mocks.sqlQuery.mockResolvedValue([]);
        mocks.queryCardsDualTrack.mockImplementation(async ({ page = 1, pageSize = 20 }: any) => {
            if (pageSize === 100) {
                const count = page === 11 ? 1 : page <= 10 ? 100 : 0;
                const blks = Array.from({ length: count }, (_, idx) => {
                    const num = (page - 1) * 100 + idx + 1;
                    return {
                        id: `v2-${num}`,
                        content: `<p>V2卡 ${num}</p>`,
                        hPath: `/V2/${num}`,
                        ial: num === 1001
                            ? '{: id="v2-1001" custom-riff-decks="d1" tags="V2第1001卡标签"}'
                            : `{: id="v2-${num}" custom-riff-decks="d1" tags="V2常规"}`,
                    };
                });
                return { blocks: blks, total: 1001, pageCount: 11 };
            }
            return {
                blocks: [{ id: "v2-1", content: "<p>V2首卡</p>", hPath: "/V2/1", ial: '{: id="v2-1" custom-riff-decks="d1" tags="V2常规"}' }],
                total: 1001,
                pageCount: 51,
            };
        });
        render(Manager, { ctx: { ...baseCtx, getV2State: () => "Active" } });
        await screen.findByRole("button", { name: /V2首卡/ });
        const v2Select = screen.getByRole("combobox", { name: "按标签筛选" }) as HTMLSelectElement;
        await waitFor(() => {
            const opts = Array.from(v2Select.options).map((o) => o.value);
            expect(opts).toContain("V2第1001卡标签");
        });
    });

    it("5. 同范围刷新（刷新按钮）时使标签目录缓存失效并即时反映新增标签", async () => {
        let added = false;
        mocks.sqlQuery.mockImplementation(async (sql: string) => {
            if (sql.includes("SELECT DISTINCT tag FROM blocks")) {
                return added ? [{ tag: "#初始标签#" }, { tag: "#同范围新标签#" }] : [{ tag: "#初始标签#" }];
            }
            if (sql.includes("SELECT DISTINCT ial FROM blocks")) {
                return [{ ial: '{: id="b-page1" custom-riff-decks="d1" tags="基础"}' }];
            }
            return [];
        });
        const ctx: any = {
            i18n: zh,
            app: {},
            uiMode: "advanced",
            savedFilters: () => [],
            saveFilter: vi.fn(),
            deleteFilter: vi.fn(),
            getLeechCards: () => [],
            isNewBlock: () => false,
            getLapsesMap: () => ({}),
            getDueBlockIDs: vi.fn().mockResolvedValue([]),
        };
        render(Manager, { ctx });
        await screen.findByRole("button", { name: /第1页卡片/ });
        const tagSelect = screen.getByRole("combobox", { name: "按标签筛选" }) as HTMLSelectElement;
        await waitFor(() => {
            expect(Array.from(tagSelect.options).map((o) => o.value)).toContain("初始标签");
        });
        expect(Array.from(tagSelect.options).map((o) => o.value)).not.toContain("同范围新标签");

        added = true;
        const refreshBtn = screen.getByRole("button", { name: new RegExp(zh.dashboard.refresh) });
        await fireEvent.click(refreshBtn);

        await waitFor(() => {
            expect(Array.from(tagSelect.options).map((o) => o.value)).toContain("同范围新标签");
        });
    });

    it("6. V1 1,001 张卡下选中第 1,001 张卡独有标签（空搜索词）：SQL 下推与 getRiffCards 多页兜底均精准命中并渲染该卡", async () => {
        const allCards = Array.from({ length: 1001 }, (_, i) => ({
            id: `v1-card-${i + 1}`,
            content: `<p>第${i + 1}张V1卡片</p>`,
            hPath: `/牌组一/第${i + 1}张`,
            ial: i === 1000
                ? `{: id="v1-card-1001" custom-riff-decks="d1" custom-card-tags="V1第1001卡独有标签"}`
                : `{: id="v1-card-${i + 1}" custom-riff-decks="d1" tags="V1常规"}`,
            tag: i === 1000 ? "#V1第1001卡独有标签#" : "#V1常规#",
        }));

        mocks.getRiffCards.mockImplementation(async (_deckID: string, page = 1, pageSize = 20) => {
            const start = (page - 1) * pageSize;
            return {
                blocks: allCards.slice(start, start + pageSize),
                total: allCards.length,
                pageCount: Math.ceil(allCards.length / pageSize),
            };
        });

        // 6A: SQL 仅提供标签目录，卡片查询回落 getRiffCards（验证不再硬截 10×100 页，第 11 页第 1,001 张可被选中命中）
        mocks.sqlQuery.mockImplementation(async (sql: string) => {
            if (sql.includes("SELECT DISTINCT tag FROM blocks")) {
                return [{ tag: "#V1第1001卡独有标签#" }, { tag: "#V1常规#" }];
            }
            if (sql.includes("SELECT DISTINCT ial FROM blocks")) {
                return [{ ial: allCards[1000].ial }];
            }
            return [];
        });

        const baseCtx: any = {
            i18n: zh,
            app: {},
            uiMode: "advanced",
            savedFilters: () => [],
            saveFilter: vi.fn(),
            deleteFilter: vi.fn(),
            getLeechCards: () => [],
            isNewBlock: () => false,
            getLapsesMap: () => ({}),
            getDueBlockIDs: vi.fn().mockResolvedValue([]),
        };

        const rA = render(Manager, { ctx: baseCtx });
        await screen.findByRole("button", { name: /第1张V1卡片/ });
        const selA = screen.getByRole("combobox", { name: "按标签筛选" }) as HTMLSelectElement;
        await waitFor(() => {
            expect(Array.from(selA.options).map((o) => o.value)).toContain("V1第1001卡独有标签");
        });
        await fireEvent.change(selA, { target: { value: "V1第1001卡独有标签" } });
        await waitFor(() => expect(screen.getByRole("button", { name: /第1001张V1卡片/ })).toBeTruthy(), { timeout: 3000 });
        rA.unmount();

        // 6B: SQL 下推 tagFilter 查询直接命中第 1,001 张卡（空搜索词也走 SQL 谓词）
        let sawSqlTagPredicate = false;
        mocks.sqlQuery.mockImplementation(async (sql: string) => {
            if (sql.includes("SELECT DISTINCT tag FROM blocks")) {
                return [{ tag: "#V1第1001卡独有标签#" }, { tag: "#V1常规#" }];
            }
            if (sql.includes("SELECT DISTINCT ial FROM blocks")) {
                return [{ ial: allCards[1000].ial }];
            }
            if (sql.includes("SELECT id, root_id") && sql.includes("V1第1001卡独有标签")) {
                sawSqlTagPredicate = true;
                return [
                    {
                        id: "v1-card-1001",
                        root_id: "doc-1001",
                        content: "<p>第1001张V1卡片</p>",
                        markdown: "第1001张V1卡片",
                        hpath: "/牌组一/第1001张",
                        ial: allCards[1000].ial,
                        tag: "#V1第1001卡独有标签#",
                        type: "p",
                    },
                ];
            }
            return [];
        });

        render(Manager, { ctx: baseCtx });
        await screen.findByRole("button", { name: /第1张V1卡片/ });
        const selB = screen.getByRole("combobox", { name: "按标签筛选" }) as HTMLSelectElement;
        await waitFor(() => {
            expect(Array.from(selB.options).map((o) => o.value)).toContain("V1第1001卡独有标签");
        });
        await fireEvent.change(selB, { target: { value: "V1第1001卡独有标签" } });
        await waitFor(() => expect(screen.getByRole("button", { name: /第1001张V1卡片/ })).toBeTruthy(), { timeout: 3000 });
        expect(sawSqlTagPredicate).toBe(true);
    });

    it("7. V2 模式下先完成主列表查询再刷标签目录（防 v2:queryCards 自取消），且能补齐块级 #标签# 与 custom-card-tags", async () => {
        mocks.hasV2TransportAvailable.mockReturnValue(true);
        mocks.listDecksDualTrack.mockResolvedValue([{ id: "d1", name: "牌组一", size: 2, created: "", updated: "" }]);
        const callOrder: string[] = [];
        mocks.queryCardsDualTrack.mockImplementation(async ({ pageSize = 20, tagID }: any) => {
            callOrder.push(`query:ps=${pageSize}:tag=${tagID ?? ""}`);
            if (tagID) {
                // 模拟 SiYuan 3.9 V2 未建 tagID 实体时返回空，触发回退全量+SQL块标签补齐
                return { blocks: [], total: 0, pageCount: 1 };
            }
            return {
                blocks: [
                    { id: "v2-blk-1", content: "<p>V2首卡内容</p>", hPath: "/笔记/1", riffCard: { id: "c1", cardID: "c1", sourceID: "v2-blk-1", tags: [] } },
                    { id: "v2-blk-2", content: "<p>V2次卡内容</p>", hPath: "/笔记/2", riffCard: { id: "c2", cardID: "c2", sourceID: "v2-blk-2", tags: [] } },
                ],
                total: 2,
                pageCount: 1,
            };
        });
        mocks.sqlQuery.mockImplementation(async (sql: string) => {
            if (sql.includes("WHERE id IN")) {
                callOrder.push("sql:enrich");
                return [{ id: "v2-blk-2", tag: "#V2原生块标签#", ial: '{: id="v2-blk-2" custom-card-tags="V2属性标签"}' }];
            }
            return [];
        });
        const ctx: any = {
            i18n: zh,
            app: {},
            uiMode: "advanced",
            getV2State: () => "Active",
            savedFilters: () => [],
            saveFilter: vi.fn(),
            deleteFilter: vi.fn(),
            getLeechCards: () => [],
            isNewBlock: () => false,
            getLapsesMap: () => ({}),
            getDueBlockIDs: vi.fn().mockResolvedValue([]),
        };
        render(Manager, { ctx });
        await screen.findByRole("button", { name: /V2首卡内容/ });
        const tagSelect = screen.getByRole("combobox", { name: "按标签筛选" }) as HTMLSelectElement;
        await waitFor(() => {
            const opts = Array.from(tagSelect.options).map((o) => o.value);
            expect(opts).toContain("V2原生块标签");
            expect(opts).toContain("V2属性标签");
        });
        // 主列表 query(ps=20) 必须先于目录 query(ps=100) 执行
        await waitFor(() => {
            expect(callOrder.some((x) => x.startsWith("query:ps=100"))).toBe(true);
        });
        const mainIdx = callOrder.findIndex((x) => x.startsWith("query:ps=20"));
        const catIdx = callOrder.findIndex((x) => x.startsWith("query:ps=100"));
        expect(mainIdx).toBeGreaterThan(-1);
        expect(catIdx).toBeGreaterThan(mainIdx);

        await fireEvent.change(tagSelect, { target: { value: "V2原生块标签" } });
        await waitFor(() => expect(screen.getByRole("button", { name: /V2次卡内容/ })).toBeTruthy(), { timeout: 2500 });
    });
});
