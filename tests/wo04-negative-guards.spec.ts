/**
 * WO-04 负向门禁：加密本 / 只读 / 空块列表（`WHERE id IN ()`）三条最容易漏的失败路径。
 * 只钉「拦不拦、写没写」，不测内核真实行为。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
    executeQuickCardCreation: vi.fn(),
    createFullSampleWorkspace: vi.fn(),
    createOnboardingSampleCards: vi.fn(),
    helpMarkdown: vi.fn(() => "# help"),
    svelteDialog: vi.fn(),
    sqlQuery: vi.fn(),
    createDocWithMd: vi.fn(),
    loadQuestionAttrDialog: vi.fn(),
    loadDeckPicker: vi.fn(),
    loadMarkerCards: vi.fn(),
    loadSuperblockCardDialog: vi.fn(),
    loadClozeMarkDialog: vi.fn(),
    loadOcclusionEditor: vi.fn(),
    loadHubServices: vi.fn(),
}));

vi.mock("@/core/card-operations", () => ({
    executeQuickCardCreation: mocks.executeQuickCardCreation,
    checkDuplicateCards: vi.fn(async () => 0),
    removeCardsFromDeckFlow: vi.fn(async () => ({ hadCards: false, removedCount: 0, cardIDs: [] })),
}));

vi.mock("@/libs/dialog", async () => {
    const actual = await vi.importActual<typeof import("@/libs/dialog")>("@/libs/dialog");
    return { ...actual, svelteDialog: mocks.svelteDialog };
});

vi.mock("@/bootstrap/chunk-loaders", async () => {
    const actual = await vi.importActual<typeof import("@/bootstrap/chunk-loaders")>("@/bootstrap/chunk-loaders");
    return {
        ...actual,
        loadQuestionAttrDialog: mocks.loadQuestionAttrDialog,
        loadDeckPicker: mocks.loadDeckPicker,
        loadMarkerCards: mocks.loadMarkerCards,
        loadSuperblockCardDialog: mocks.loadSuperblockCardDialog,
        loadClozeMarkDialog: mocks.loadClozeMarkDialog,
        loadOcclusionEditor: mocks.loadOcclusionEditor,
        loadHubServices: mocks.loadHubServices,
    };
});

vi.mock("@/api/siyuan", async () => {
    const actual = await vi.importActual<typeof import("@/api/siyuan")>("@/api/siyuan");
    return {
        ...actual,
        sqlQuery: mocks.sqlQuery,
        createDocWithMd: mocks.createDocWithMd,
        createDocByMd: mocks.createDocWithMd,
        appendBlock: vi.fn(async () => []),
        setBlockAttrs: vi.fn(async () => {}),
        flushTransaction: vi.fn(async () => {}),
    };
});

import { createQuickCard, openPluginDeckPicker, openPluginHelpDoc, createSampleWorkspace } from "@/bootstrap/dialog-actions";
import { makePluginClozeCard, openPluginCardQuestionDialog } from "@/bootstrap/editor-qa-init";

function encryptedResult(name = "私密笔记本") {
    return { ok: false, notebookIDs: ["nb-secret"], names: [name], blockedBlockIDs: [] };
}

function makePlugin(overrides: Record<string, unknown> = {}) {
    const plugin: any = {
        i18n: {
            onboardingNoNotebook: "请先选择笔记本",
            quickCardDone: "已制卡",
            deckAdded: "已加入 ${n} 张",
            flashcardNeedsAnswer: "块还没有答案",
            helpTitle: "帮助",
        },
        settings: { modules: {}, deckParentMap: {}, deckOrderMap: {} },
        isMobileHost: () => false,
        showNotice: vi.fn(),
        targetNotebook: vi.fn(async () => ({ id: "nb-1", name: "普通笔记本" })),
        checkEncryptedNotebook: vi.fn(async () => ({ ok: true, notebookIDs: [], names: [], blockedBlockIDs: [] })),
        checkEncryptedBlocks: vi.fn(async () => ({ ok: true, notebookIDs: [], names: [], blockedBlockIDs: [] })),
        encryptedNotebookBlockedText: () => "「私密笔记本」是加密笔记本，暂不支持闪卡制卡。",
        flashcardV2: { state: null },
        hostBridge: { withDocLock: async (_d: string, action: () => Promise<unknown>) => action() },
        rememberSourceFingerprint: vi.fn(),
        knowledgeObjectsMutations: vi.fn(),
        openSiYuanTarget: vi.fn(),
        openDeckPicker: vi.fn(),
        refreshDueBadge: vi.fn(),
        ...overrides,
    };
    return plugin;
}

beforeEach(() => {
    mocks.executeQuickCardCreation.mockReset().mockResolvedValue({ docID: "doc-1", blockID: "blk-1" });
    mocks.createFullSampleWorkspace.mockReset().mockResolvedValue({ docID: "doc-sample", createdCount: 24, alreadyExisted: false });
    mocks.svelteDialog.mockReset();
    mocks.sqlQuery.mockReset().mockResolvedValue([]);
    mocks.createDocWithMd.mockReset().mockResolvedValue("doc-help");
    mocks.loadHubServices.mockReset().mockResolvedValue({
        createFullSampleWorkspace: mocks.createFullSampleWorkspace,
        helpMarkdown: mocks.helpMarkdown,
        extractMarkerCardItems: () => ({ items: [], wholeIds: [] }),
    });
});

describe("WO-04 负向 · 加密本前置拦截（0 写入）", () => {
    it("createQuickCard：落点是加密本时直接抛错，绝不写块也不入组", async () => {
        const plugin = makePlugin({ checkEncryptedNotebook: vi.fn(async () => encryptedResult()) });
        await expect(createQuickCard(plugin, "问 :: 答", "deck-1", "卡组一")).rejects.toThrow("加密笔记本");
        expect(mocks.executeQuickCardCreation).not.toHaveBeenCalled();
    });

    it("createSampleWorkspace：加密本里不建示例文档、不批量入组", async () => {
        const plugin = makePlugin({ checkEncryptedNotebook: vi.fn(async () => encryptedResult()) });
        await createSampleWorkspace(plugin);
        expect(mocks.createFullSampleWorkspace).not.toHaveBeenCalled();
        expect(plugin.showNotice).toHaveBeenCalled();
    });

    it("openPluginHelpDoc：加密本里不生成帮助文档", async () => {
        const plugin = makePlugin({ checkEncryptedNotebook: vi.fn(async () => encryptedResult()) });
        await openPluginHelpDoc(plugin);
        expect(mocks.createDocWithMd).not.toHaveBeenCalled();
    });

    it("Alt+Q 属性问答：块在加密本时在打开弹窗前拦截（不加载弹窗、不写属性）", async () => {
        mocks.loadQuestionAttrDialog.mockReset();
        const plugin = makePlugin({ checkEncryptedBlocks: vi.fn(async () => ({ ...encryptedResult(), blockedBlockIDs: ["blk-secret"] })) });
        await openPluginCardQuestionDialog(plugin, "blk-secret");
        expect(mocks.loadQuestionAttrDialog).not.toHaveBeenCalled();
        expect(mocks.svelteDialog).not.toHaveBeenCalled();
        expect(plugin.showNotice).toHaveBeenCalledWith(expect.stringContaining("加密笔记本"), 3400, "error");
    });

    it("挖空制卡：加密本块返回 encrypted-notebook 且不修改原文", async () => {
        const plugin = makePlugin({ checkEncryptedBlocks: vi.fn(async () => ({ ...encryptedResult(), blockedBlockIDs: ["blk-secret"] })) });
        const result = await makePluginClozeCard(plugin, "blk-secret", null, "要被挖空的词");
        expect(result).toEqual({ ok: false, reason: "encrypted-notebook" });
    });
});

describe("WO-04 负向 · 卡组选择器空块列表（WHERE id IN ()）", () => {
    it("空 blockIDs 时 onBeforeConfirm 直接放行，不再拼 WHERE id IN ()", async () => {
        mocks.loadDeckPicker.mockResolvedValue({});
        const plugin = makePlugin();
        await openPluginDeckPicker(plugin, [], { skipAdd: true });
        const props: any = mocks.svelteDialog.mock.calls.at(-1)?.[0]?.props;
        expect(props).toBeTruthy();
        // skipAdd：只做加密本预检，不跑块门禁、不查 SQL
        await expect(props.onBeforeConfirm()).resolves.toBeUndefined();
        expect(mocks.sqlQuery).not.toHaveBeenCalled();

        await openPluginDeckPicker(plugin, []);
        const props2: any = mocks.svelteDialog.mock.calls.at(-1)?.[0]?.props;
        await expect(props2.onBeforeConfirm()).resolves.toBe(true);
        expect(mocks.sqlQuery).not.toHaveBeenCalledWith(expect.stringContaining("IN ()"));
    });

    it("skipAdd 也要跑加密本预检：加密块的选组被拦下", async () => {
        mocks.loadDeckPicker.mockResolvedValue({});
        const plugin = makePlugin({ checkEncryptedBlocks: vi.fn(async () => ({ ...encryptedResult(), blockedBlockIDs: ["blk-secret"] })) });
        await openPluginDeckPicker(plugin, ["blk-secret"], { skipAdd: true });
        const props: any = mocks.svelteDialog.mock.calls.at(-1)?.[0]?.props;
        await expect(props.onBeforeConfirm()).rejects.toThrow("加密笔记本");
    });
});
