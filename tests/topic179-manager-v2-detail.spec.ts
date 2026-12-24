/**
 * 12.41 Phase 1 复核 P2 回归：V2 Active 下管理器 initialBlockID 定点详情应使用 probeCardsByBlocks.byBlock 命中卡记录，
 * 即使 V2 record 无 raw 且本地 blocks 列表未加载，也能经 blockContent（哪怕返回 null）打开详情而不误报未找到卡片。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/svelte";
import Manager from "../src/ui/manager.svelte";
import fullI18n from "../public/i18n/zh-CN.json";

const mocks = vi.hoisted(() => ({
    probeCardsByBlocks: vi.fn(),
    queryCardsDualTrack: vi.fn(),
    listDecksDualTrack: vi.fn(),
    getRiffCards: vi.fn(),
    getRiffCardsByBlockIDs: vi.fn(),
    confirmDialog: vi.fn(),
}));

vi.mock("@/api/riff", () => ({
    getRiffCards: mocks.getRiffCards,
    getRiffCardsByBlockIDs: mocks.getRiffCardsByBlockIDs,
    removeRiffCards: vi.fn(),
    resetRiffCards: vi.fn(),
    getRiffDecks: vi.fn().mockResolvedValue([]),
    createRiffDeck: vi.fn(),
}));

vi.mock("@/api/due-shared", () => ({
    invalidateDueCache: vi.fn(),
    dueCache: { get: vi.fn(), peek: vi.fn(), invalidate: vi.fn() },
}));

vi.mock("@/api/siyuan", () => ({
    getBlockDOM: vi.fn().mockResolvedValue("<p></p>"),
    getBlockAttrs: vi.fn().mockResolvedValue({}),
    setBlockAttrs: vi.fn().mockResolvedValue(undefined),
    sqlQuery: vi.fn().mockResolvedValue([]),
}));

vi.mock("@/libs/dialog", () => ({
    confirmDialog: mocks.confirmDialog,
}));

vi.mock("@/api/v2-adapter", async (importOriginal) => {
    const actual = await importOriginal<any>();
    return {
        ...actual,
        hasV2TransportAvailable: () => true,
        isV2Active: (state: string | null) => state === "Active",
        listDecksDualTrack: mocks.listDecksDualTrack,
        queryCardsDualTrack: mocks.queryCardsDualTrack,
        probeCardsByBlocks: mocks.probeCardsByBlocks,
    };
});

const TARGET = "20261201000001-v2card1";

function makeCtx(overrides: Record<string, unknown> = {}) {
    return {
        i18n: fullI18n,
        app: {},
        savedFilters: () => [],
        saveFilter: vi.fn(),
        deleteFilter: vi.fn(),
        getLeechCards: () => [],
        isNewBlock: () => false,
        getLapsesMap: () => ({}),
        getDueBlockIDs: vi.fn().mockResolvedValue([]),
        getV2State: () => "Active",
        initialBlockID: TARGET,
        blockContent: vi.fn().mockResolvedValue(null),
        onInitialBlockConsumed: vi.fn(),
        ...overrides,
    } as any;
}

beforeEach(() => {
    vi.clearAllMocks();
    mocks.listDecksDualTrack.mockResolvedValue([]);
    mocks.queryCardsDualTrack.mockResolvedValue({ blocks: [], total: 0, pageCount: 1 });
    mocks.getRiffCards.mockResolvedValue({ blocks: [], total: 0, pageCount: 1 });
    mocks.getRiffCardsByBlockIDs.mockResolvedValue({ blocks: [] });
    const card = {
        cardID: "card-v2-1",
        sourceID: "src-v2-1",
        sourceType: "block",
        reviewSetIDs: ["rs-v2"],
        stateRevisionID: "state-rev-v2",
        blockID: TARGET,
        origin: "v2",
        hasCardRecord: true,
    };
    mocks.probeCardsByBlocks.mockResolvedValue({
        byBlock: new Map([[TARGET, [card]]]),
        cards: [card],
        track: "v2",
        readable: true,
        degraded: false,
    });
});

afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
});

describe("12.41 Phase 1 复核 P2 · manager V2 Active 定点详情", () => {
    it("V2 卡记录无 raw 且本地列表为空：按 byBlock 命中并打开详情，不误报未找到", async () => {
        const ctx = makeCtx();
        render(Manager, { ctx });
        await waitFor(() => expect(mocks.probeCardsByBlocks).toHaveBeenCalledWith([TARGET], expect.objectContaining({ v2State: "Active" })));
        await waitFor(() => expect(ctx.blockContent).toHaveBeenCalledWith(TARGET));
        const dialog = await screen.findByRole("dialog");
        expect(dialog).toBeTruthy();
        expect(screen.queryByText(/未找到对应卡片/)).toBeNull();
        await waitFor(() => expect(ctx.onInitialBlockConsumed).toHaveBeenCalled());
    });
});
