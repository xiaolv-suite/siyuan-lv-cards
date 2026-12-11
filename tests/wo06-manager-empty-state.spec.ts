import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import * as siyuanMod from "siyuan";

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
}));

vi.mock("@/api/riff", () => ({
    getRiffCards: mocks.getRiffCards,
    getRiffCardsByBlockIDs: mocks.getRiffCardsByBlockIDs,
    getRiffDecks: mocks.getRiffDecks,
    createRiffDeck: mocks.createRiffDeck,
    removeRiffCards: mocks.removeRiffCards,
    resetRiffCards: mocks.resetRiffCards,
}));
vi.mock("@/api/siyuan", () => ({
    getBlockDOM: vi.fn().mockResolvedValue(""),
    getBlockAttrs: mocks.getBlockAttrs,
    setBlockAttrs: mocks.setBlockAttrs,
    sqlQuery: mocks.sqlQuery,
    probeAssetRefs: vi.fn().mockResolvedValue([]),
}));
vi.mock("@/api/due-shared", () => ({
    addRiffCards: mocks.addRiffCards,
    enrollCardsDualTrack: mocks.enrollCardsDualTrack,
    invalidateDueCache: mocks.invalidateDueCache,
}));
vi.mock("@/libs/dialog", () => ({ confirmDialog: mocks.confirmDialog }));

import Manager from "../src/ui/manager.svelte";
import zh from "../public/i18n/zh-CN.json";

const block = (id: string, text: string) => ({
    id,
    content: `<p>${text}</p>`,
    hPath: `/测试/${text}`,
    ial: `{: custom-riff-decks="d1"}`,
});

function makeCtx(overrides: Record<string, unknown> = {}) {
    return {
        i18n: zh,
        app: {},
        uiMode: "advanced",
        savedFilters: () => [],
        saveFilter: vi.fn(),
        deleteFilter: vi.fn(),
        getLeechCards: () => [],
        isNewBlock: () => false,
        isSuspendedCard: () => false,
        getLapsesMap: () => ({}),
        getDueBlockIDs: vi.fn().mockResolvedValue([]),
        saveDeckParentMap: vi.fn(),
        ...overrides,
    } as any;
}

/** V1 双卡组：d1 两张、d2 一张 */
function v1Pages(deckID: string) {
    if (deckID === "d1") return { blocks: [block("b1", "甲卡一"), block("b2", "甲卡二")], total: 2, pageCount: 1 };
    if (deckID === "d2") return { blocks: [block("b9", "乙卡一")], total: 1, pageCount: 1 };
    return { blocks: [block("b1", "甲卡一"), block("b2", "甲卡二"), block("b9", "乙卡一")], total: 3, pageCount: 1 };
}

/**
 * 重新取一次列表：加载态会重建 <div role=list>，旧引用会变成脱离文档的陈旧节点，
 * 必须每次重新查询，否则断言的是上一屏的 DOM。
 */
async function rows(): Promise<string[]> {
    // 0 行时管理器渲染的是空态而不是 <div role=list>，所以这里必须容忍列表不存在
    const list = screen.queryByRole("list", { name: zh.manager.title });
    if (!list) return [];
    return within(list).queryAllByRole("listitem").map(item => item.textContent ?? "");
}

describe("WO-06 管理页空态根治与同源多卡", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.getRiffDecks.mockResolvedValue([
            { id: "d1", name: "组一", size: 2, created: "", updated: "" },
            { id: "d2", name: "组二", size: 1, created: "", updated: "" },
        ]);
        mocks.getRiffCards.mockImplementation((deckID: string) => Promise.resolve(v1Pages(deckID)));
        mocks.getRiffCardsByBlockIDs.mockImplementation((ids: string[]) => Promise.resolve({
            blocks: ids.map(id => block(id, id)),
        }));
        mocks.sqlQuery.mockResolvedValue([]);
        mocks.getBlockAttrs.mockResolvedValue({});
        mocks.setBlockAttrs.mockResolvedValue(undefined);
        mocks.enrollCardsDualTrack.mockResolvedValue({});
        mocks.removeRiffCards.mockResolvedValue(null);
    });

    afterEach(() => {
        cleanup();
        vi.restoreAllMocks();
    });

    it("带旧筛选切到另一个非空卡组：清掉陈旧筛选，不再落 0 张假的空态", async () => {
        render(Manager, { ctx: makeCtx() });

        await screen.findByText("组一");
        await fireEvent.click(screen.getByText("组一"));
        await waitFor(async () => expect(await rows()).toHaveLength(2));

        // 施加一个在 d1 上必然 0 命中的结果筛选（暂停卡）
        const statusSelect = screen.getByLabelText(zh.manager.statusLabel) as HTMLSelectElement;
        await fireEvent.change(statusSelect, { target: { value: "suspended" } });
        await waitFor(() => expect((screen.getByLabelText(zh.manager.statusLabel) as HTMLSelectElement).value).toBe("suspended"));
        await waitFor(async () => expect(await rows()).toHaveLength(0));

        // 切到另一个非空卡组：旧筛选必须被清掉，否则会继续显示 0 张
        await fireEvent.click(screen.getByText("组二"));
        await waitFor(async () => {
            const texts = await rows();
            expect(texts).toHaveLength(1);
            expect(texts.join("\n")).toContain("乙卡一");
        });
        expect((screen.getByLabelText(zh.manager.statusLabel) as HTMLSelectElement).value).toBe("all");
        expect((screen.getByLabelText(zh.manager.cardTypeFilter) as HTMLSelectElement).value).toBe("all");
    });

    it("卡型筛选不再触发全库重拉（只作用于当前页，不落假空态）", async () => {
        render(Manager, { ctx: makeCtx() });

        await screen.findByText("组一");
        await fireEvent.click(screen.getByText("组一"));
        await waitFor(async () => expect(await rows()).toHaveLength(2));

        const callsBefore = mocks.getRiffCards.mock.calls.length;
        const typeSelect = screen.getByLabelText(zh.manager.cardTypeFilter) as HTMLSelectElement;
        // 大纲挖空：本页两张普通卡都不匹配 → 当前页 0 行，但绝不整库重拉
        await fireEvent.change(typeSelect, { target: { value: "outline-cloze" } });
        await waitFor(async () => expect(await rows()).toHaveLength(0));
        expect(typeSelect.value).toBe("outline-cloze");
        // 卡型筛选是客户端筛选：不再为了它把整库拉一遍
        expect(mocks.getRiffCards.mock.calls.length).toBe(callsBefore);
        // 页面提示的是「当前页没有匹配项」，不能让用户以为卡组是空的
        expect(screen.getByText(zh.manager.filterEmptyCurrentPage)).toBeTruthy();
    });
});

describe("WO-06 同源多卡：平铺单卡视图", () => {
    /** 1 个源块 3 张卡：block / cloze / image-occlusion */
    const sameSource = () => [
        { card: { id: "card-a", sourceID: "blk-1" }, reviewState: { reps: 1, due: 1, state: "review" }, sourceType: "block" },
        { card: { id: "card-b", sourceID: "blk-1" }, reviewState: { reps: 1, due: 1, state: "review" }, sourceType: "cloze" },
        { card: { id: "card-c", sourceID: "blk-1" }, reviewState: { reps: 1, due: 1, state: "review" }, sourceType: "image-occlusion" },
    ];

    let previewPayloads: any[] = [];

    beforeEach(() => {
        vi.clearAllMocks();
        previewPayloads = [];
        mocks.getRiffDecks.mockResolvedValue([{ id: "d1", name: "组一", size: 3, created: "", updated: "" }]);
        mocks.getRiffCards.mockImplementation(async () => v1Pages(""));
        mocks.getRiffCardsByBlockIDs.mockImplementation(async (ids: string[]) => ({
            blocks: ids.map(id => block(id, id)),
        }));
        mocks.sqlQuery.mockResolvedValue([]);
        mocks.getBlockAttrs.mockResolvedValue({});
        mocks.setBlockAttrs.mockResolvedValue(undefined);
        mocks.invalidateDueCache.mockReturnValue(undefined);
        vi.spyOn(siyuanMod, "fetchSyncPost").mockImplementation(async (url: string, payload?: any) => {
            if (url === "/api/flashcard/previewReviewSet") {
                previewPayloads.push(payload);
                const flat = payload?.options?.groupBySource === false;
                const cards = flat ? sameSource() : [sameSource()[0]];
                return { code: 0, data: { cards, total: flat ? 3 : 1 } } as any;
            }
            if (url === "/api/flashcard/listEntities") {
                return { code: 0, data: { entities: [], total: 0 } } as any;
            }
            if (url === "/api/flashcard/getStatistics") {
                return { code: 0, data: { overview: { currentCards: 3 }, dashboard: { pastDue: 0 } } } as any;
            }
            return { code: 0, data: { cards: [], total: 0, entities: [] } } as any;
        });
    });

    afterEach(() => {
        cleanup();
        vi.restoreAllMocks();
    });

    it("默认按卡源折叠，切到平铺单卡后 1 源 3 卡分别成行，可按卡型筛出图片遮挡卡", async () => {
        render(Manager, { ctx: makeCtx({ getV2State: () => "Active" }) });

        await screen.findByText("组一");
        await fireEvent.click(screen.getByText("组一"));
        await waitFor(async () => expect(await rows()).toHaveLength(1));

        // 切到「平铺单卡」（按钮文案随状态切换）
        await fireEvent.click(screen.getByRole("button", { name: /按卡源折叠/ }));
        await waitFor(async () => expect(await rows()).toHaveLength(3));
        // 内核侧确实以 groupBySource:false 查询
        expect(previewPayloads.some(p => p?.options?.groupBySource === false)).toBe(true);
        expect((await rows()).join("\n")).toContain("同源 3 张");

        // 卡型筛选走 sourceType：只保留图片遮挡那一张
        const typeSelect = screen.getByLabelText(zh.manager.cardTypeFilter) as HTMLSelectElement;
        await fireEvent.change(typeSelect, { target: { value: "occlusion" } });
        await waitFor(async () => expect(await rows()).toHaveLength(1));
        expect(typeSelect.value).toBe("occlusion");
    });
});
