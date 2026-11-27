import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
    sqlQuery: vi.fn(),
    setBlockAttrs: vi.fn(),
    getBlockDOM: vi.fn(),
    getRiffDecks: vi.fn(),
    createRiffDeck: vi.fn(),
    addRiffCards: vi.fn(),
    svelteDialog: vi.fn(),
    dialogClose: vi.fn(),
    loadQuestionAttrDialog: vi.fn(),
    loadHubServices: vi.fn(),
    loadMarkerCards: vi.fn(),
    getAllEditor: vi.fn(),
}));

vi.mock("siyuan", () => ({
    showMessage: vi.fn(),
    openTab: vi.fn(),
    fetchSyncPost: vi.fn(),
    getAllEditor: mocks.getAllEditor,
    Dialog: class {
        element = document.createElement("div");
        destroy() {}
    },
}));

vi.mock("@/api/siyuan", async () => {
    const actual = await vi.importActual<typeof import("@/api/siyuan")>("@/api/siyuan");
    return {
        ...actual,
        sqlQuery: mocks.sqlQuery,
        setBlockAttrs: mocks.setBlockAttrs,
        getBlockDOM: mocks.getBlockDOM,
    };
});

vi.mock("@/api/riff", async () => {
    const actual = await vi.importActual<typeof import("@/api/riff")>("@/api/riff");
    return {
        ...actual,
        getRiffDecks: mocks.getRiffDecks,
        createRiffDeck: mocks.createRiffDeck,
    };
});

vi.mock("@/api/due-shared", async () => {
    const actual = await vi.importActual<typeof import("@/api/due-shared")>("@/api/due-shared");
    return {
        ...actual,
        addRiffCards: mocks.addRiffCards,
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
        loadQuestionAttrDialog: mocks.loadQuestionAttrDialog,
        loadHubServices: mocks.loadHubServices,
        loadMarkerCards: mocks.loadMarkerCards,
    };
});

import { openPluginCardQuestionDialog } from "@/bootstrap/editor-qa-init";
import { openPluginMarkerCards } from "@/bootstrap/dialog-actions";
import { buildReviewMountProps } from "@/bootstrap/tab-registrars";

describe("r2fix-cards 二轮盲区清零回归测试", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.svelteDialog.mockImplementation(() => ({ close: mocks.dialogClose }));
        mocks.loadQuestionAttrDialog.mockResolvedValue(() => {});
        mocks.setBlockAttrs.mockResolvedValue(undefined);
        mocks.sqlQuery.mockResolvedValue([]);
    });

    afterEach(() => {
        document.body.innerHTML = "";
    });

    it("[P2] editor-qa-init 默认卡组 addRiffCards 入组失败时提示错误并返回 false 保窗不吞错", async () => {
        const wysiwyg = document.createElement("div");
        wysiwyg.className = "protyle-wysiwyg";
        const blk = document.createElement("div");
        blk.setAttribute("data-node-id", "blk-default-fail");
        blk.textContent = "测试内容块";
        wysiwyg.appendChild(blk);
        document.body.appendChild(wysiwyg);

        mocks.getRiffDecks.mockResolvedValue([{ id: "deck-default", name: "小驴闪卡", size: 0, created: "", updated: "" }]);
        mocks.addRiffCards.mockRejectedValue(new Error("默认卡组写入失败"));

        const showNotice = vi.fn();
        const plugin: any = {
            i18n: { cardQuestionTitle: "属性问答" },
            settings: {},
            showNotice,
        };

        await openPluginCardQuestionDialog(plugin, "blk-default-fail");
        expect(mocks.svelteDialog).toHaveBeenCalledTimes(1);
        const onSave = mocks.svelteDialog.mock.calls[0][0].props.onSave as (p: any) => Promise<boolean | void>;

        const result = await onSave({
            question: "这是什么？",
            answer: "测试答案",
            subtype: "recite",
            // 不传 targetDeckID，强制走默认卡组分支
        });

        expect(result).toBe(false);
        expect(showNotice).toHaveBeenCalledWith(expect.stringContaining("默认卡组写入失败"), 3500, "error");
        expect(mocks.dialogClose).not.toHaveBeenCalled();
    });

    it("[P1] tab-registrars getContextBlocks 为同文档兄弟块查询补充显式 LIMIT 2000", async () => {
        mocks.sqlQuery
            .mockResolvedValueOnce([{ root_id: "doc-root-1" }])
            .mockResolvedValueOnce([{ id: "b-1" }, { id: "b-2" }, { id: "b-3" }]);
        mocks.getBlockDOM.mockResolvedValue("<div>dom</div>");

        const props = buildReviewMountProps({
            i18n: { review: {} },
            app: {},
            settings: { lastReviewScope: "all", starredCards: [] },
            entryContexts: { contexts: [] },
            learningGoals: { goals: [] },
            contentLifecycles: { lifecycles: {} },
            revlog: { entries: [] },
        } as any, { scope: "all", cram: false }) as any;

        const out = await props.ctx.getContextBlocks("b-2");
        expect(out).toHaveLength(2);
        const sibSql = mocks.sqlQuery.mock.calls[1]?.[0] as string;
        expect(sibSql).toMatch(/LIMIT\s+2000\b/i);
    });

    it("[P1] dialog-actions openPluginMarkerCards 为文档块扫描补充显式 LIMIT 2000", async () => {
        mocks.getAllEditor.mockReturnValue([
            { protyle: { element: { classList: { contains: () => true } }, block: { rootID: "doc-marker-1" } } },
        ]);
        mocks.loadHubServices.mockResolvedValue({
            extractMarkerCardItems: () => ({ items: [] }),
        });

        const openDeckPicker = vi.fn((_decks: any[], opts: { onPicked: (deckID: string) => Promise<void> }) => {
            void opts.onPicked("deck-1");
        });
        const plugin: any = {
            settings: { markerEnabled: true },
            i18n: { markerNone: "无标记" },
            openDeckPicker,
            showNotice: vi.fn(),
        };

        await openPluginMarkerCards(plugin);
        await vi.waitFor(() => expect(mocks.sqlQuery).toHaveBeenCalledTimes(1));
        const markerSql = mocks.sqlQuery.mock.calls[0]?.[0] as string;
        expect(markerSql).toMatch(/LIMIT\s+2000\b/i);
    });
});
