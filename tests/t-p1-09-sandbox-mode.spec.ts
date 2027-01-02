import fs from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
    SANDBOX_ATTR,
    SANDBOX_DECK_NAME,
    SANDBOX_DOC_PATH,
    clearSandboxState,
    isSandboxActive,
    readSandboxState,
    writeSandboxState,
} from "../src/core/sandbox-mode";

const h = vi.hoisted(() => {
    type Block = { id: string; root_id: string; type: string; markdown: string; attrs: Record<string, string> };
    const state = {
        blocks: new Map<string, Block>(),
        decks: [] as Array<{ id: string; name: string; size?: number }>,
        docs: [] as string[],
        seq: 0,
        removedDeckIDs: [] as string[],
        removedV2BlockIDs: [] as string[][],
    };
    const reset = () => {
        state.blocks.clear();
        state.decks = [];
        state.docs = [];
        state.seq = 0;
        state.removedDeckIDs = [];
        state.removedV2BlockIDs = [];
    };
    const ial = (b: Block) => Object.entries(b.attrs).map(([k, v]) => `${k}="${v}"`).join(" ");
    const sandboxBlocks = () => [...state.blocks.values()].filter(b => b.attrs[SANDBOX_ATTR] === "1");
    const mocks = {
        createDocWithMd: vi.fn(async (_nb: string, docPath: string) => {
            const id = `doc-sandbox-${++state.seq}`;
            state.docs.push(docPath);
            state.blocks.set(id, { id, root_id: "", type: "d", markdown: "", attrs: {} });
            return id;
        }),
        sqlQuery: vi.fn(async (stmt: string) => {
            if (/WHERE type='d' AND ial LIKE '%custom-lv-sandbox=%'/.test(stmt)) {
                return sandboxBlocks().filter(b => b.type === "d").map(b => ({ id: b.id }));
            }
            if (/FROM blocks WHERE root_id='([^']+)'/.test(stmt) && /custom-lv-sample=/.test(stmt)) {
                const m = stmt.match(/root_id='([^']+)'/)!;
                return [...state.blocks.values()]
                    .filter(b => b.root_id === m[1] && b.attrs["custom-lv-sample"])
                    .map(b => ({ id: b.id, ial: ial(b) }));
            }
            if (/SELECT id, root_id, type FROM blocks WHERE ial LIKE '%custom-lv-sandbox=%'/.test(stmt)) {
                return sandboxBlocks().map(b => ({ id: b.id, root_id: b.root_id, type: b.type }));
            }
            if (/SELECT id FROM blocks WHERE ial LIKE '%custom-lv-sandbox=%'/.test(stmt)) {
                return sandboxBlocks().map(b => ({ id: b.id }));
            }
            if (/WHERE id IN \(/.test(stmt)) {
                const ids = [...stmt.matchAll(/'([^']+)'/g)].map(m => m[1]);
                return ids.map(id => state.blocks.get(id)).filter(Boolean).map(b => ({ id: b!.id, markdown: b!.markdown || "示例内容" }));
            }
            return [];
        }),
        appendBlock: vi.fn(async (_type: string, md: string, parentID: string) => {
            const id = `blk-sandbox-${++state.seq}`;
            state.blocks.set(id, { id, root_id: parentID, type: "p", markdown: md, attrs: {} });
            return [id];
        }),
        setBlockAttrs: vi.fn(async (id: string, attrs: Record<string, string>) => {
            const existing = state.blocks.get(id) ?? { id, root_id: "", type: "d", markdown: "", attrs: {} };
            existing.attrs = { ...existing.attrs, ...attrs };
            state.blocks.set(id, existing);
        }),
        deleteBlock: vi.fn(async (id: string) => {
            if (state.blocks.has(id)) {
                const isDoc = state.blocks.get(id)!.type === "d";
                state.blocks.delete(id);
                if (isDoc) {
                    for (const [bid, b] of [...state.blocks.entries()]) {
                        if (b.root_id === id) state.blocks.delete(bid);
                    }
                }
            }
            return true;
        }),
        flushTransaction: vi.fn(async () => undefined),
        getChildBlocks: vi.fn(async () => []),
        getRiffDecks: vi.fn(async () => state.decks.map(d => ({ ...d }))),
        createRiffDeck: vi.fn(async (name: string) => {
            const deck = { id: `deck-${++state.seq}`, name, size: 0 };
            state.decks.push(deck);
            return deck;
        }),
        removeRiffDeck: vi.fn(async (deckID: string) => {
            state.removedDeckIDs.push(deckID);
            state.decks = state.decks.filter(d => d.id !== deckID);
        }),
        getRiffCards: vi.fn(async () => ({ blocks: [], total: 0, page: 1, pageCount: 1 })),
        addRiffCards: vi.fn(async () => undefined),
        enrollCardsDualTrack: vi.fn(async () => undefined),
        allTypeSampleCards: vi.fn(() => [
            { kind: "qa", md: "问答示例" },
            { kind: "cloze", md: "挖空示例" },
            { kind: "choice-single", md: "选择示例", attrs: { "custom-exam-type": "single" } },
        ]),
        removeReviewSetOrRiffDeck: vi.fn(async (_v2: unknown, deckID: string) => {
            state.removedDeckIDs.push(deckID);
            state.decks = state.decks.filter(d => d.id !== deckID);
        }),
        removeV2CardsByBlockIDs: vi.fn(async (params: { blockIDs: string[] }) => {
            state.removedV2BlockIDs.push([...params.blockIDs]);
            return { hadCards: true, blockIDs: params.blockIDs, cardIDs: params.blockIDs, sourceIDs: [], verified: true };
        }),
        listDecksDualTrack: vi.fn(async () => state.decks.map(d => ({ ...d }))),
    };
    return { state, reset, mocks };
});

const { state, reset, mocks } = h;

vi.mock("../src/api/siyuan", () => ({
    createDocWithMd: h.mocks.createDocWithMd,
    sqlQuery: h.mocks.sqlQuery,
    appendBlock: h.mocks.appendBlock,
    setBlockAttrs: h.mocks.setBlockAttrs,
    deleteBlock: h.mocks.deleteBlock,
    flushTransaction: h.mocks.flushTransaction,
    getChildBlocks: h.mocks.getChildBlocks,
}));
vi.mock("../src/api/riff", () => ({
    getRiffDecks: h.mocks.getRiffDecks,
    createRiffDeck: h.mocks.createRiffDeck,
    removeRiffDeck: h.mocks.removeRiffDeck,
    getRiffCards: h.mocks.getRiffCards,
}));
vi.mock("../src/api/due-shared", () => ({
    addRiffCards: h.mocks.addRiffCards,
    enrollCardsDualTrack: h.mocks.enrollCardsDualTrack,
}));
vi.mock("../src/api/v2-adapter", () => ({
    createReviewSetOrRiffDeck: vi.fn(),
    hasV2TransportAvailable: () => false,
    isV2Active: () => false,
    listDecksDualTrack: h.mocks.listDecksDualTrack,
    removeReviewSetOrRiffDeck: h.mocks.removeReviewSetOrRiffDeck,
    removeV2CardsByBlockIDs: h.mocks.removeV2CardsByBlockIDs,
}));
vi.mock("../src/api/v2-client", () => ({
    mutateFlashcardEntities: vi.fn(),
    queryFlashcards: vi.fn(async () => ({ cards: [] })),
    reconcileFlashcardSource: vi.fn(),
    setFlashcardReviewSetMemberships: vi.fn(),
}));
vi.mock("../src/core/sample-cards", () => ({
    sampleCards: () => [],
    allTypeSampleCards: h.mocks.allTypeSampleCards,
}));
vi.mock("../src/help", () => ({
    sampleCards: () => [],
    allTypeSampleCards: h.mocks.allTypeSampleCards,
}));

import { clearSandboxWorkspace, createSandboxWorkspace } from "../src/core/workspace-samples";

const i18n = { quickCardFail: "建卡失败" };

describe("T-P1-09 30 秒可逆体验沙盒（闪卡）", () => {
    beforeEach(() => {
        reset();
        clearSandboxState();
        localStorage.clear();
        vi.clearAllMocks();
    });

    it("默认不自动启用，空库一键进入后生成独立示例文档与沙盒卡组", async () => {
        expect(isSandboxActive()).toBe(false);
        expect(readSandboxState()).toBeNull();

        const res = await createSandboxWorkspace("nb-1", i18n, null);

        expect(res.createdCount).toBe(3);
        expect(res.alreadyExisted).toBe(false);
        expect(res.docID).toMatch(/^doc-sandbox-/);
        expect(isSandboxActive()).toBe(true);
        expect(readSandboxState()?.docID).toBe(res.docID);
        expect(state.docs).toEqual([SANDBOX_DOC_PATH]);
        expect(state.decks.map(d => d.name)).toEqual([SANDBOX_DECK_NAME]);
        const sandboxBlocks = [...state.blocks.values()].filter(b => b.attrs[SANDBOX_ATTR] === "1");
        expect(sandboxBlocks.filter(b => b.type === "d")).toHaveLength(1);
        expect(sandboxBlocks.filter(b => b.attrs["custom-lv-sample"])).toHaveLength(3);
        expect(mocks.addRiffCards).toHaveBeenCalledWith(res.deckID, expect.arrayContaining(sandboxBlocks.filter(b => b.type !== "d").map(b => b.id)));
    });

    it("重复进入幂等：不重复建文档、卡组或示例卡", async () => {
        const first = await createSandboxWorkspace("nb-1", i18n, null);
        const second = await createSandboxWorkspace("nb-1", i18n, null);

        expect(second.docID).toBe(first.docID);
        expect(second.deckID).toBe(first.deckID);
        expect(second.createdCount).toBe(0);
        expect(second.alreadyExisted).toBe(true);
        expect(state.docs).toHaveLength(1);
        expect(state.decks).toHaveLength(1);
        expect([...state.blocks.values()].filter(b => b.attrs[SANDBOX_ATTR] === "1")).toHaveLength(4);
    });

    it("使用后一键清空零残留，且不触碰真实卡库、卡组与块", async () => {
        // 预置真实数据（不带沙盒标记）
        state.blocks.set("real-doc", { id: "real-doc", root_id: "", type: "d", markdown: "", attrs: {} });
        state.blocks.set("real-block", { id: "real-block", root_id: "real-doc", type: "p", markdown: "真实卡片", attrs: { "custom-lv-sample": "qa" } });
        state.decks.push({ id: "real-deck", name: "我的真实卡组", size: 5 });

        const res = await createSandboxWorkspace("nb-1", i18n, null);
        const sandboxIDs = [...state.blocks.values()].filter(b => b.attrs[SANDBOX_ATTR] === "1").map(b => b.id);
        expect(sandboxIDs.length).toBe(4);

        const cleared = await clearSandboxWorkspace(null);

        expect(cleared.cleared).toBe(true);
        expect(cleared.residual).toBe(0);
        expect(cleared.deletedDecks).toBe(1);
        expect(cleared.deletedDocs).toBe(1);
        expect(mocks.removeV2CardsByBlockIDs).toHaveBeenCalledTimes(1);
        expect(state.removedV2BlockIDs[0]).toEqual(expect.arrayContaining(sandboxIDs));
        expect(state.removedDeckIDs).toEqual([res.deckID]);
        expect(isSandboxActive()).toBe(false);
        expect(readSandboxState()).toBeNull();
        expect([...state.blocks.keys()]).toEqual(expect.arrayContaining(["real-doc", "real-block"]));
        expect([...state.blocks.keys()].some(id => id.includes("sandbox"))).toBe(false);
        expect(state.decks.map(d => d.name)).toEqual(["我的真实卡组"]);
    });

    it("真实库为空或仅有真实数据时清空为安全 no-op，不会误删未标记文档", async () => {
        state.blocks.set("real-doc", { id: "real-doc", root_id: "", type: "d", markdown: "", attrs: {} });
        state.decks.push({ id: "real-deck", name: SANDBOX_DECK_NAME, size: 3 });

        const cleared = await clearSandboxWorkspace(null);

        expect(cleared.cleared).toBe(true);
        expect(cleared.residual).toBe(0);
        expect(mocks.deleteBlock).not.toHaveBeenCalled();
        // 固定名称卡组可能属于用户真实卡组时也必须清理风险？不——只有本地记录或沙盒文档存在才清卡组
        expect(state.blocks.has("real-doc")).toBe(true);
    });

    it("状态存储可写入/读取/清空且默认关闭", () => {
        expect(isSandboxActive()).toBe(false);
        writeSandboxState({ docID: "d1", deckID: "k1", notebookId: "nb", startedAt: 123 });
        expect(isSandboxActive()).toBe(true);
        expect(readSandboxState()).toEqual({ active: true, docID: "d1", deckID: "k1", notebookId: "nb", startedAt: 123 });
        clearSandboxState();
        expect(isSandboxActive()).toBe(false);
    });

    it("UI 接线：空库 CTA、常驻顶栏清空按钮与活跃横幅均已接线且未新增 CSS 样式块", () => {
        const root = path.resolve(import.meta.dirname, "..");
        const hub = fs.readFileSync(path.join(root, "src/ui/hub.svelte"), "utf8");
        const dashboard = fs.readFileSync(path.join(root, "src/ui/dashboard.svelte"), "utf8");
        const index = fs.readFileSync(path.join(root, "src/index.ts"), "utf8");
        expect(hub).toContain('data-testid="sandbox-active-banner"');
        expect(hub).toContain('data-testid="sandbox-clear-hub"');
        expect(dashboard).toContain('data-testid="sandbox-enter-dashboard"');
        expect(dashboard).toContain('data-testid="sandbox-active-dashboard"');
        expect(index).toContain("syncSandboxTopbar");
        expect(index).toContain("SANDBOX_TOPBAR_ID");
        expect(index).toContain("enterExperienceSandbox");
        expect(index).toContain("clearExperienceSandbox");
    });
});
