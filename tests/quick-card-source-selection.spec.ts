import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
    executeQuickCardCreation: vi.fn(),
    getBlockDocMap: vi.fn(),
    svelteDialog: vi.fn(),
    loadQuickCard: vi.fn(),
}));

vi.mock("@/core/card-operations", () => ({
    executeQuickCardCreation: mocks.executeQuickCardCreation,
}));

vi.mock("@/api/siyuan", async () => {
    const actual = await vi.importActual<typeof import("@/api/siyuan")>("@/api/siyuan");
    return {
        ...actual,
        getBlockDocMap: mocks.getBlockDocMap,
    };
});

vi.mock("@/libs/dialog", async () => {
    const actual = await vi.importActual<typeof import("@/libs/dialog")>("@/libs/dialog");
    return {
        ...actual,
        svelteDialog: mocks.svelteDialog,
    };
});

vi.mock("@/bootstrap/chunk-loaders", async () => {
    const actual = await vi.importActual<typeof import("@/bootstrap/chunk-loaders")>("@/bootstrap/chunk-loaders");
    return {
        ...actual,
        loadQuickCard: mocks.loadQuickCard,
    };
});

import { openPluginQuickCardFromSelection } from "@/bootstrap/dialog-actions";

const SELECTION_BLOCK = "20240101000000-selblk";
const SAME_DOC = "20240101000000-samedoc";
const OTHER_DOC = "20240101000000-otherdoc";

function makePlugin() {
    return {
        i18n: { quickCardTitle: "快速制卡", quickCardDone: "已制卡" },
        isMobileHost: () => false,
        settings: { lastQuickCardDeck: "" },
        saveSettingsSoon: vi.fn(),
        targetNotebook: vi.fn().mockResolvedValue({ id: "nb-1" }),
        flashcardV2: { state: null },
        knowledgeObjectsMutations: vi.fn(),
        rememberSourceFingerprint: vi.fn(),
        showNotice: vi.fn(),
    };
}

async function openSelectionDialog(plugin: ReturnType<typeof makePlugin>) {
    await openPluginQuickCardFromSelection(plugin, SELECTION_BLOCK, "选中的文本");
    const call = mocks.svelteDialog.mock.calls.at(-1)?.[0];
    expect(call).toBeTruthy();
    return call.props as {
        onCreate: (
            markdown: string,
            deckID: string,
            deckName: string,
            q?: string,
            a?: string,
            docID?: string,
            options?: Record<string, unknown>,
        ) => Promise<unknown>;
    };
}

describe("选区快速制卡来源笔记保存路径回归", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.executeQuickCardCreation.mockResolvedValue({ docID: "doc-quick", blockID: "blk-new" });
        mocks.loadQuickCard.mockResolvedValue(function DummyQuickCard() {});
        mocks.svelteDialog.mockImplementation(() => ({
            dialog: { element: document.createElement("div"), destroy: vi.fn() },
        }));
        mocks.getBlockDocMap.mockResolvedValue(new Map([
            [SELECTION_BLOCK, { rootID: SAME_DOC, notebookID: "nb-1" }],
        ]));
    });

    it("来源笔记仍是选区原文时把选区块 ID 传入保存路径，反链精确指回原段落", async () => {
        const plugin = makePlugin();
        const props = await openSelectionDialog(plugin);

        await props.onCreate(
            "细胞核的作用是 ==遗传信息库==",
            "deck-1",
            "默认卡组",
            "细胞核的作用是",
            "遗传信息库",
            undefined,
            { sourceDocID: SAME_DOC, sourceTitle: "细胞生物学", backlink: true },
        );

        expect(mocks.executeQuickCardCreation).toHaveBeenCalledWith(expect.objectContaining({
            sourceDocID: SAME_DOC,
            sourceBlockID: SELECTION_BLOCK,
            sourceTitle: "细胞生物学",
            backlink: true,
        }));
    });

    it("改选其它笔记或取消关联反链时不再把旧选区块 ID 带入保存路径", async () => {
        const plugin = makePlugin();
        const props = await openSelectionDialog(plugin);

        await props.onCreate(
            "问题一 ==答案一==",
            "deck-1",
            "默认卡组",
            "问题一",
            "答案一",
            undefined,
            { sourceDocID: OTHER_DOC, sourceTitle: "别的笔记", backlink: true },
        );
        expect(mocks.executeQuickCardCreation.mock.calls.at(-1)?.[0]).toEqual(expect.objectContaining({
            sourceDocID: OTHER_DOC,
            sourceBlockID: undefined,
        }));

        await props.onCreate(
            "问题二 ==答案二==",
            "deck-1",
            "默认卡组",
            "问题二",
            "答案二",
            undefined,
            { sourceDocID: SAME_DOC, sourceTitle: "细胞生物学", backlink: false },
        );
        expect(mocks.executeQuickCardCreation.mock.calls.at(-1)?.[0]).toEqual(expect.objectContaining({
            sourceDocID: SAME_DOC,
            sourceBlockID: undefined,
            backlink: false,
        }));
    });
});
