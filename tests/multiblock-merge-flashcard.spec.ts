import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";

const mocks = vi.hoisted(() => ({
    sqlQuery: vi.fn(),
    setBlockAttrs: vi.fn(),
    getBlockAttrs: vi.fn(),
    getBlockDOM: vi.fn(),
    getBlockMarkdown: vi.fn(),
    getChildBlocks: vi.fn(),
    updateBlock: vi.fn(),
    deleteBlock: vi.fn(),
    flushTransaction: vi.fn(),
    getRiffDecks: vi.fn(),
    createRiffDeck: vi.fn(),
    getRiffCardsByBlockIDs: vi.fn(),
    addRiffCards: vi.fn(),
    svelteDialog: vi.fn(),
    dialogClose: vi.fn(),
    loadQuestionAttrDialog: vi.fn(),
    loadSuperblockCardDialog: vi.fn(),
    loadClozeMarkDialog: vi.fn(),
    listDecksDualTrack: vi.fn(),
    createReviewSetOrRiffDeck: vi.fn(),
    setV2ReviewSetMembershipsSafe: vi.fn(),
    removeCardsFromDeckFlow: vi.fn(),
}));

vi.mock("siyuan", () => ({
    showMessage: vi.fn(),
    openTab: vi.fn(),
    openMobileFileById: vi.fn(),
    fetchSyncPost: vi.fn(),
    getAllEditor: vi.fn(() => []),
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
        getBlockAttrs: mocks.getBlockAttrs,
        getBlockDOM: mocks.getBlockDOM,
        getBlockMarkdown: mocks.getBlockMarkdown,
        getChildBlocks: mocks.getChildBlocks,
        updateBlock: mocks.updateBlock,
        deleteBlock: mocks.deleteBlock,
        flushTransaction: mocks.flushTransaction,
    };
});

vi.mock("@/api/riff", async () => {
    const actual = await vi.importActual<typeof import("@/api/riff")>("@/api/riff");
    return {
        ...actual,
        getRiffDecks: mocks.getRiffDecks,
        createRiffDeck: mocks.createRiffDeck,
        getRiffCardsByBlockIDs: mocks.getRiffCardsByBlockIDs,
    };
});

vi.mock("@/api/due-shared", async () => {
    const actual = await vi.importActual<typeof import("@/api/due-shared")>("@/api/due-shared");
    return {
        ...actual,
        addRiffCards: mocks.addRiffCards,
    };
});

vi.mock("@/api/v2-adapter", async () => {
    const actual = await vi.importActual<typeof import("@/api/v2-adapter")>("@/api/v2-adapter");
    return {
        ...actual,
        listDecksDualTrack: mocks.listDecksDualTrack,
        createReviewSetOrRiffDeck: mocks.createReviewSetOrRiffDeck,
        setV2ReviewSetMembershipsSafe: mocks.setV2ReviewSetMembershipsSafe,
    };
});

vi.mock("@/core/card-operations", async () => {
    const actual = await vi.importActual<typeof import("@/core/card-operations")>("@/core/card-operations");
    return {
        ...actual,
        removeCardsFromDeckFlow: mocks.removeCardsFromDeckFlow,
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
        loadSuperblockCardDialog: mocks.loadSuperblockCardDialog,
        loadClozeMarkDialog: mocks.loadClozeMarkDialog,
    };
});

import QuestionAttrDialog from "@/ui/question-attr-dialog.svelte";
import SuperblockCardDialog from "@/ui/superblock-card-dialog.svelte";
import ClozeMarkDialog from "@/ui/cloze-mark-dialog.svelte";
import ReviewCardBody from "@/ui/review/ReviewCardBody.svelte";
import ReviewHelpAndPeek from "@/ui/review/ReviewHelpAndPeek.svelte";
import { computeBlockMenuItems, type BlockMenuConfig } from "@/bootstrap/block-menu";
import { createEditorMenuListeners } from "@/bootstrap/editor-menu-listeners";
import {
    makePluginSuperblockCard,
    makePluginMergedAttrQaCard,
    makePluginClozeCard,
    readBlockSourceMarkdown,
} from "@/bootstrap/editor-qa-init";
import { addRiffCards as gatedAddRiffCards } from "@/api/due-shared";
import { getBlockMarkdown, stripOuterIalLinesFenceAware } from "@/api/siyuan";
import { buildSuperblockMarkdown } from "@/core/superblock-card";
import {
    isAttrQaCard,
    maskMarkedAnswersForQuestion,
    extractExpectedCardAnswer,
} from "@/core/card-face";
import { parseSuperBlockMarkdown } from "@/core/flashcard-quality";
import { resolveReviewKeyAction, shouldIgnoreReviewKeydown, type ReviewShortcutContext } from "@/core/review-shortcuts";
import * as siyuanMod from "siyuan";

describe("topic#41 / doc#68 多块框选右键菜单精简与多块制卡重塑 + C 键上下文", () => {
    beforeEach(() => {
        cleanup();
        vi.clearAllMocks();
        document.body.innerHTML = "";
        localStorage.clear();
        mocks.svelteDialog.mockImplementation(() => ({ close: mocks.dialogClose }));
        mocks.loadQuestionAttrDialog.mockResolvedValue(QuestionAttrDialog);
        mocks.loadSuperblockCardDialog.mockResolvedValue(SuperblockCardDialog);
        mocks.loadClozeMarkDialog.mockResolvedValue(ClozeMarkDialog);
        mocks.setBlockAttrs.mockResolvedValue(undefined);
        mocks.getBlockAttrs.mockResolvedValue({});
        mocks.sqlQuery.mockResolvedValue([]);
        mocks.flushTransaction.mockResolvedValue(undefined);
        mocks.getRiffCardsByBlockIDs.mockResolvedValue({ blocks: [] });
        mocks.updateBlock.mockResolvedValue(true);
        mocks.deleteBlock.mockResolvedValue(true);
        mocks.listDecksDualTrack.mockResolvedValue([{ id: "d-v2", name: "V2 记忆卡组", size: 1, created: "", updated: "" }]);
        mocks.setV2ReviewSetMembershipsSafe.mockResolvedValue(true);
        mocks.removeCardsFromDeckFlow.mockResolvedValue({ hadCards: false, cardIDs: [], removedCount: 0 });
    });

    afterEach(() => {
        cleanup();
        window.getSelection()?.removeAllRanges();
        document.body.innerHTML = "";
    });

    describe("1. 多块框选（>= 2 块）右键菜单大瘦身，单块零破坏", () => {
        it("多块选中时：右键菜单仅保留「合并为超级块闪卡」「合并为属性问答闪卡」「合并为挖空闪卡」三项，绝无 ×N 批量噪点", () => {
            const addToDeck = vi.fn();
            const addToInbox = vi.fn();
            const openBlockActionCenter = vi.fn();
            const removeFromDeck = vi.fn();
            const makeSuperblockCard = vi.fn();
            const mergeAttrQaCard = vi.fn();
            const makeCloze = vi.fn();

            const config: BlockMenuConfig = {
                blockIDs: ["b-1", "b-2", "b-3"],
                modules: { inbox: true },
                i18n: {
                    menuBlockActionCenter: "小驴块助手：展开块操作中心",
                    menuAddToDeck: "小驴闪卡：添加到卡组",
                    menuAddToInbox: "小驴闪卡：加入材料收件箱",
                    menuMakeSuperblockBatch: "小驴闪卡：合并为超级块闪卡",
                    menuMergeAttrQaCard: "小驴闪卡：合并为属性问答闪卡",
                    menuMakeClozeBatch: "小驴闪卡：合并为挖空闪卡",
                },
                actions: {
                    addToDeck,
                    addToInbox,
                    openBlockActionCenter,
                    removeFromDeck,
                    setCardQuestion: vi.fn(),
                    makeCloze,
                    makeOcclusion: vi.fn(),
                    makeSuperblockCard,
                    mergeAttrQaCard,
                },
            };

            const items = computeBlockMenuItems(config);
            expect(items).toHaveLength(3);
            expect(items.map(i => i.id)).toEqual(["make-superblock-card", "merge-attr-qa-card", "make-cloze"]);
            expect(items[0].label).toBe("小驴闪卡：合并为超级块闪卡");
            expect(items[1].label).toBe("小驴闪卡：合并为属性问答闪卡");
            expect(items[2].label).toBe("小驴闪卡：合并为挖空闪卡");
            expect(items.some(i => /×\d/.test(i.label))).toBe(false);

            items[0].click();
            expect(makeSuperblockCard).toHaveBeenCalledWith("b-1", ["b-1", "b-2", "b-3"]);

            items[1].click();
            expect(mergeAttrQaCard).toHaveBeenCalledWith("b-1", ["b-1", "b-2", "b-3"]);

            items[2].click();
            expect(makeCloze).toHaveBeenCalledWith("b-1", ["b-1", "b-2", "b-3"]);
        });

        it("click-blockicon 监听器在多块框选（3 块）时只注入一个「小驴闪卡」子菜单，内含这 3 项", () => {
            const addedItems: any[] = [];
            const wysiwyg = document.createElement("div");
            wysiwyg.className = "protyle-wysiwyg";
            const els = ["blk-a", "blk-b", "blk-c"].map((id) => {
                const el = document.createElement("div");
                el.setAttribute("data-node-id", id);
                wysiwyg.appendChild(el);
                return el;
            });
            document.body.appendChild(wysiwyg);

            const plugin: any = {
                settings: { modules: { inbox: true } },
                i18n: {},
                v2SourceIndex: { hasBlock: () => false },
                openDeckPicker: vi.fn(),
                openBlockActionCenter: vi.fn(),
                openCardQuestionDialog: vi.fn(),
                addInboxItems: vi.fn(),
                makeClozeCard: vi.fn(),
                openOcclusionEditor: vi.fn(),
                makeSuperblockCard: vi.fn(),
                mergeAttrQaCard: vi.fn(),
                removeCardsFromDeck: vi.fn(),
                showNotice: vi.fn(),
            };
            const listeners = createEditorMenuListeners(plugin);
            listeners.onBlockIcon({
                detail: {
                    blockElements: els,
                    menu: { addItem: (item: any) => addedItems.push(item) },
                },
            });

            expect(addedItems).toHaveLength(1);
            expect(addedItems[0].type).toBe("submenu");
            expect(addedItems[0].label).toBe("小驴闪卡");
            expect(addedItems[0].submenu).toHaveLength(3);
            expect(addedItems[0].submenu.map((i: any) => i.label)).toEqual([
                "合并为超级块闪卡",
                "合并为属性问答闪卡",
                "合并为挖空闪卡",
            ]);
            expect(addedItems[0].submenu.some((i: any) => /×\d/.test(i.label))).toBe(false);
        });

        it("单块选中时：保持原有菜单项完整不受影响", () => {
            const items = computeBlockMenuItems({
                blockIDs: ["single-1"],
                modules: { inbox: true },
                i18n: {},
                isAlreadyCard: false,
                actions: {
                    addToDeck: vi.fn(),
                    addToInbox: vi.fn(),
                    makeCloze: vi.fn(),
                    makeOcclusion: vi.fn(),
                    makeSuperblockCard: vi.fn(),
                    mergeAttrQaCard: vi.fn(),
                    setCardQuestion: vi.fn(),
                    removeFromDeck: vi.fn(),
                },
            });
            const ids = items.map(i => i.id);
            expect(ids).toContain("add-to-deck");
            expect(ids).toContain("set-card-question");
            expect(ids).toContain("add-to-inbox");
            expect(ids).toContain("make-cloze");
            expect(ids).toContain("make-superblock-card");
            expect(ids).not.toContain("merge-attr-qa-card");
        });
    });

    describe("2. 合并为垂直超级块闪卡（V1 + V2 双协议与乱序/残留清理/跨层防护）", () => {
        it("乱序传入多块时按页面从上到下顺序合并为 {{{col}}} 垂直超级块，清理首块旧属性问答标记，并在 V2 Active 成功入组", async () => {
            const wysiwyg = document.createElement("div");
            wysiwyg.className = "protyle-wysiwyg";
            for (const [id, text] of [["top-1", "第一行问题"], ["top-2", "第二行答案A"], ["top-3", "第三行答案B"]] as const) {
                const el = document.createElement("div");
                el.setAttribute("data-node-id", id);
                el.textContent = text;
                wysiwyg.appendChild(el);
            }
            document.body.appendChild(wysiwyg);

            let currentTop1Md = "第一行问题";
            mocks.getBlockMarkdown.mockImplementation(async (id: string) => {
                if (id === "top-1") return currentTop1Md;
                if (id === "top-2") return "第二行答案A";
                if (id === "top-3") return "第三行答案B";
                return "";
            });
            mocks.updateBlock.mockImplementation(async (_t: any, md: string, id: string) => {
                if (id === "top-1") currentTop1Md = md;
                return true;
            });
            // 模拟首块此前带过遗留属性问答标记，合并为普通超级块闪卡时应清除以免抢占题面
            mocks.getBlockAttrs.mockImplementation(async (id: string) => {
                if (id === "top-1") {
                    return { "custom-riff-title": "遗留旧问题", "custom-lv-attr-subtype": "recite" };
                }
                return {};
            });
            vi.spyOn(siyuanMod, "fetchSyncPost").mockImplementation(async (url: string) => {
                if (url === "/api/flashcard/createQuickSources") {
                    return { code: 0, msg: "", data: { sourceIDs: ["src-sb-1"], cardIDs: ["card-sb-1"] } } as any;
                }
                if (url === "/api/flashcard/setReviewSetMemberships") {
                    return { code: 0, msg: "", data: {} } as any;
                }
                return { code: 0, msg: "", data: {} } as any;
            });

            const plugin: any = {
                i18n: {},
                settings: {},
                flashcardV2: { state: "Active" },
                showNotice: vi.fn(),
                refreshDueBadge: vi.fn(),
                v2SourceIndex: {
                    markBlockAdded: vi.fn(),
                    markBlockRemoved: vi.fn(),
                    hasBlock: vi.fn(() => false),
                },
            };

            // 故意乱序传入
            const res = await makePluginSuperblockCard(plugin, "top-3", ["top-3", "top-1", "top-2"]);
            expect(res.ok).toBe(true);
            expect(res.blockID).toBe("top-1");

            expect(mocks.updateBlock).toHaveBeenCalledWith(
                "markdown",
                buildSuperblockMarkdown(["第一行问题", "第二行答案A", "第三行答案B"], "row"),
                "top-1",
            );
            expect(mocks.updateBlock.mock.calls[0][1]).toMatch(/^\{\{\{row\n/);
            // 应清理首块遗留属性问答键
            expect(mocks.setBlockAttrs).toHaveBeenCalledWith(
                "top-1",
                expect.objectContaining({
                    "custom-riff-title": null,
                    "custom-lv-attr-subtype": null,
                    "custom-lv-card-type": "superblock",
                }),
            );
            expect(mocks.deleteBlock).toHaveBeenCalledWith("top-2");
            expect(mocks.deleteBlock).toHaveBeenCalledWith("top-3");
            expect(plugin.v2SourceIndex.markBlockAdded).toHaveBeenCalledWith("top-1", "", "basic", "d-v2");
            expect(plugin.v2SourceIndex.markBlockRemoved).toHaveBeenCalledWith("top-2");
            expect(plugin.v2SourceIndex.markBlockRemoved).toHaveBeenCalledWith("top-3");
        });

        it("跨不同容器层级（例如一段在引述块内、一段在正文根）时拦截并给出友好提示，零写入", async () => {
            const wysiwyg = document.createElement("div");
            wysiwyg.className = "protyle-wysiwyg";
            const bq = document.createElement("div");
            bq.setAttribute("data-node-id", "bq-1");
            bq.setAttribute("data-type", "NodeBlockquote");
            const inner = document.createElement("div");
            inner.setAttribute("data-node-id", "inner-1");
            inner.textContent = "引述内段落";
            bq.appendChild(inner);
            const outer = document.createElement("div");
            outer.setAttribute("data-node-id", "outer-1");
            outer.textContent = "外部段落";
            wysiwyg.append(bq, outer);
            document.body.appendChild(wysiwyg);

            const showNotice = vi.fn();
            const res = await makePluginSuperblockCard({ i18n: {}, settings: {}, showNotice }, "inner-1", ["inner-1", "outer-1"]);
            expect(res.ok).toBe(false);
            expect(res.reason).toBe("cross-parent");
            expect(mocks.updateBlock).not.toHaveBeenCalled();
            expect(mocks.deleteBlock).not.toHaveBeenCalled();
            expect(showNotice).toHaveBeenCalledWith(expect.stringContaining("不同容器层级"), expect.any(Number), "info");
        });

        it("嵌套超级块 Kramdown 解析不截断：当其中一块本身是 {{{row}}} 时 parseSuperBlockMarkdown 正确识别外层两子块", () => {
            const nestedSb = buildSuperblockMarkdown([
                "外层题干",
                "{{{row\n内层第一块\n\n内层第二块\n}}}",
            ]);
            expect(nestedSb.startsWith("{{{row\n")).toBe(true);
            const parsed = parseSuperBlockMarkdown(nestedSb);
            expect(parsed).not.toBeNull();
            expect(parsed?.question).toBe("外层题干");
            expect(parsed?.answers).toHaveLength(1);
            expect(parsed?.answers[0]).toContain("内层第一块");
            expect(parsed?.answers[0]).toContain("内层第二块");
        });

        it("端到端真实调用链：getBlockKramdown -> getBlockMarkdown -> readBlockSourceMarkdown -> makePluginSuperblockCard 完整保留围栏代码块与 $$ 公式内的字面量 {: ...} 行且剥离外层真实 IAL", async () => {
            const wysiwyg = document.createElement("div");
            wysiwyg.className = "protyle-wysiwyg";
            const b1 = document.createElement("div");
            b1.setAttribute("data-node-id", "e2e-code-1");
            b1.textContent = "问题：思源 IAL 示例";
            const b2 = document.createElement("div");
            b2.setAttribute("data-node-id", "e2e-code-2");
            b2.textContent = "代码块内容";
            const b3 = document.createElement("div");
            b3.setAttribute("data-node-id", "e2e-math-3");
            b3.textContent = "公式内容";
            wysiwyg.append(b1, b2, b3);
            document.body.appendChild(wysiwyg);

            const rawKramdownById: Record<string, string> = {
                "e2e-code-1": "问题：思源 IAL 示例\n{: id=\"e2e-code-1\"}",
                "e2e-code-2": "```text\n{: id=\"literal-inside-code\"}\n```\n{: id=\"e2e-code-2\" custom-foo=\"bar\"}",
                "e2e-math-3": "$$\n{: id=\"literal-inside-math\"}\n$$\n{: id=\"e2e-math-3\"}",
            };

            const actualSiyuan = await vi.importActual<typeof import("@/api/siyuan")>("@/api/siyuan");
            vi.spyOn(siyuanMod, "fetchSyncPost").mockImplementation(async (url: string, payload: any) => {
                if (url === "/api/block/getBlockKramdown") {
                    return { code: 0, msg: "", data: { kramdown: rawKramdownById[payload?.id] ?? "" } } as any;
                }
                return { code: 0, msg: "", data: {} } as any;
            });
            mocks.getBlockMarkdown.mockImplementation((id: string) => actualSiyuan.getBlockMarkdown(id));
            mocks.getRiffDecks.mockResolvedValue([{ id: "d-e2e", name: "代码测试组", size: 0, created: "", updated: "" }]);
            mocks.addRiffCards.mockResolvedValue({ id: "d-e2e", name: "代码测试组", size: 1 });
            mocks.getBlockAttrs.mockImplementation(async (id: string) => (id === "e2e-code-1" ? { "custom-riff-decks": "d-e2e" } : {}));

            // 1) 直接验证真实 getBlockMarkdown 与 stripOuterIalLinesFenceAware
            expect(stripOuterIalLinesFenceAware(rawKramdownById["e2e-code-2"])).toBe("```text\n{: id=\"literal-inside-code\"}\n```");
            expect(await getBlockMarkdown("e2e-code-2")).toBe("```text\n{: id=\"literal-inside-code\"}\n```");
            const readCode = await readBlockSourceMarkdown("e2e-code-2", b2);
            expect(readCode).toBe("```text\n{: id=\"literal-inside-code\"}\n```");
            const readMath = await readBlockSourceMarkdown("e2e-math-3", b3);
            expect(readMath).toBe("$$\n{: id=\"literal-inside-math\"}\n$$");

            // 2) 走完整多块合并入组流程，验证 updateBlock 产物完整保留代码块内与公式内字面 {: ...} 且剥离外层 IAL
            const plugin: any = {
                i18n: {},
                settings: {},
                showNotice: vi.fn(),
                refreshDueBadge: vi.fn(),
                v2SourceIndex: { markBlockAdded: vi.fn(), markBlockRemoved: vi.fn(), hasBlock: vi.fn(() => false) },
            };
            const res = await makePluginSuperblockCard(plugin, "e2e-code-1", ["e2e-code-1", "e2e-code-2", "e2e-math-3"]);
            expect(res.ok).toBe(true);
            const writtenMd = mocks.updateBlock.mock.calls.find(c => c[2] === "e2e-code-1")?.[1] as string;
            expect(writtenMd).toContain("{: id=\"literal-inside-code\"}");
            expect(writtenMd).toContain("{: id=\"literal-inside-math\"}");
            expect(writtenMd).not.toContain("{: id=\"e2e-code-1\"}");
            expect(writtenMd).not.toContain("{: id=\"e2e-code-2\"");
            expect(writtenMd).not.toContain("{: id=\"e2e-math-3\"}");
        });

        it("表格单元格与列表部分选中拦截：全选列表可安全整组替换为超级块，部分列表项与表格单元格友好拦截零写入", async () => {
            const wysiwyg = document.createElement("div");
            wysiwyg.className = "protyle-wysiwyg";
            const listEl = document.createElement("div");
            listEl.setAttribute("data-node-id", "list-root");
            listEl.setAttribute("data-type", "NodeList");
            listEl.className = "list";
            const li1 = document.createElement("div");
            li1.setAttribute("data-node-id", "li-1");
            li1.setAttribute("data-type", "NodeListItem");
            li1.textContent = "* 要点一";
            const li2 = document.createElement("div");
            li2.setAttribute("data-node-id", "li-2");
            li2.setAttribute("data-type", "NodeListItem");
            li2.textContent = "* 要点二";
            const li3 = document.createElement("div");
            li3.setAttribute("data-node-id", "li-3");
            li3.setAttribute("data-type", "NodeListItem");
            li3.textContent = "* 要点三";
            listEl.append(li1, li2, li3);

            const td1 = document.createElement("td");
            td1.setAttribute("data-node-id", "td-1");
            td1.setAttribute("data-type", "NodeTableCell");
            const td2 = document.createElement("td");
            td2.setAttribute("data-node-id", "td-2");
            td2.setAttribute("data-type", "NodeTableCell");
            wysiwyg.append(listEl, td1, td2);
            document.body.appendChild(wysiwyg);

            // 部分列表项选中应拦截
            const partialRes = await makePluginSuperblockCard({ i18n: {}, settings: {}, showNotice: vi.fn() }, "li-1", ["li-1", "li-2"]);
            expect(partialRes.ok).toBe(false);
            expect(partialRes.reason).toBe("partial-list");
            expect(mocks.updateBlock).not.toHaveBeenCalled();

            // 表格单元格应拦截
            const tdRes = await makePluginSuperblockCard({ i18n: {}, settings: {}, showNotice: vi.fn() }, "td-1", ["td-1", "td-2"]);
            expect(tdRes.ok).toBe(false);
            expect(tdRes.reason).toBe("table-cell");

            // 全选整组列表项时应直接替换 list-root，不逐个删子块
            mocks.getBlockMarkdown.mockImplementation(async (id: string) => {
                if (id === "li-1") return "* 要点一";
                if (id === "li-2") return "* 要点二";
                if (id === "li-3") return "* 要点三";
                if (id === "list-root") return "* 要点一\n* 要点二\n* 要点三";
                return "";
            });
            mocks.getRiffDecks.mockResolvedValue([{ id: "d-list", name: "列表卡组", size: 0, created: "", updated: "" }]);
            mocks.addRiffCards.mockResolvedValue({ id: "d-list", name: "列表卡组", size: 1 });
            mocks.getBlockAttrs.mockResolvedValue({ "custom-riff-decks": "d-list" });
            const fullListRes = await makePluginSuperblockCard(
                { i18n: {}, settings: {}, showNotice: vi.fn(), v2SourceIndex: { markBlockAdded: vi.fn(), markBlockRemoved: vi.fn(), hasBlock: vi.fn(() => false) } },
                "li-1",
                ["li-1", "li-2", "li-3"],
            );
            expect(fullListRes.ok).toBe(true);
            expect(fullListRes.blockID).toBe("list-root");
            expect(mocks.updateBlock).toHaveBeenCalledWith(
                "markdown",
                buildSuperblockMarkdown(["* 要点一", "* 要点二", "* 要点三"], "row"),
                "list-root",
            );
            expect(mocks.deleteBlock).not.toHaveBeenCalled();
        });
    });

    describe("3. 合并为属性问答闪卡（先确认零副作用 + 垂直超级块整块作答案）", () => {
        it("用户打开弹窗后点取消/关闭时：100% 零副作用，绝不修改或删除任何原文块", async () => {
            const wysiwyg = document.createElement("div");
            wysiwyg.className = "protyle-wysiwyg";
            for (const [id, text] of [["aq-1", "### 核心原理"], ["aq-2", "步骤一详情"], ["aq-3", "步骤二详情"]] as const) {
                const el = document.createElement("div");
                el.setAttribute("data-node-id", id);
                el.textContent = text;
                wysiwyg.appendChild(el);
            }
            document.body.appendChild(wysiwyg);

            mocks.getBlockMarkdown
                .mockResolvedValueOnce("### 核心原理")
                .mockResolvedValueOnce("步骤一详情")
                .mockResolvedValueOnce("步骤二详情");
            mocks.getRiffDecks.mockResolvedValue([{ id: "d-qa", name: "问答卡组", size: 0, created: "", updated: "" }]);

            let capturedProps: any = null;
            mocks.svelteDialog.mockImplementation((opts: any) => {
                capturedProps = opts.props;
                return { close: mocks.dialogClose };
            });

            const plugin: any = {
                i18n: {},
                settings: {},
                showNotice: vi.fn(),
                v2SourceIndex: { markBlockAdded: vi.fn(), hasBlock: vi.fn(() => false) },
            };

            const openRes = await makePluginMergedAttrQaCard(plugin, "aq-1", ["aq-1", "aq-2", "aq-3"]);
            expect(openRes.ok).toBe(true);
            expect(mocks.svelteDialog).toHaveBeenCalledTimes(1);

            // 弹窗打开时预填了首块摘要且尚未做任何写操作
            expect(capturedProps.initialQuestion).toBe("核心原理");
            expect(capturedProps.initialSubtype).toBe("recite");
            expect(mocks.updateBlock).not.toHaveBeenCalled();
            expect(mocks.setBlockAttrs).not.toHaveBeenCalled();
            expect(mocks.deleteBlock).not.toHaveBeenCalled();
            expect(mocks.addRiffCards).not.toHaveBeenCalled();

            // 模拟用户取消/关闭弹窗
            capturedProps.onClose();
            expect(mocks.dialogClose).toHaveBeenCalledTimes(1);
            expect(mocks.updateBlock).not.toHaveBeenCalled();
            expect(mocks.setBlockAttrs).not.toHaveBeenCalled();
            expect(mocks.deleteBlock).not.toHaveBeenCalled();
            expect(mocks.addRiffCards).not.toHaveBeenCalled();
        });

        it("确认后合并为垂直 {{{col}}} 超级块 + 写入属性问答标记（属性为问题，整个超级块为答案），并在 V1 与 V2 下均可正常复习", async () => {
            const wysiwyg = document.createElement("div");
            wysiwyg.className = "protyle-wysiwyg";
            for (const [id, text] of [["mqa-2", "细节补充"], ["mqa-1", "什么是内存屏障？"]] as const) {
                const el = document.createElement("div");
                el.setAttribute("data-node-id", id);
                el.textContent = text;
                wysiwyg.appendChild(el);
            }
            // 按 DOM 文档序：mqa-2 在前，mqa-1 在后 -> 故意验证按文档序重排
            document.body.appendChild(wysiwyg);

            mocks.getBlockMarkdown
                .mockResolvedValueOnce("细节补充")
                .mockResolvedValueOnce("什么是内存屏障？");
            mocks.getRiffDecks.mockResolvedValue([{ id: "d-qa", name: "系统架构", size: 2, created: "", updated: "" }]);
            mocks.addRiffCards.mockResolvedValue({ id: "d-qa", name: "系统架构", size: 3 });
            mocks.getBlockAttrs.mockImplementation(async (id: string) => {
                if (id === "mqa-2") return { "custom-riff-decks": "d-qa" };
                return {};
            });

            let capturedProps: any = null;
            mocks.svelteDialog.mockImplementation((opts: any) => {
                capturedProps = opts.props;
                return { close: mocks.dialogClose };
            });

            const plugin: any = {
                i18n: {},
                settings: {},
                showNotice: vi.fn(),
                refreshDueBadge: vi.fn(),
                v2SourceIndex: {
                    markBlockAdded: vi.fn(),
                    markBlockRemoved: vi.fn(),
                    hasBlock: vi.fn(() => false),
                },
            };

            await makePluginMergedAttrQaCard(plugin, "mqa-1", ["mqa-1", "mqa-2"]);
            // 确认保存，修改问题为自定义提问，留空答案使整个超级块作为背面答案
            const saved = await capturedProps.onSave({
                question: "内存屏障的作用是什么？",
                answer: "",
                subtype: "recite",
                targetDeckID: "d-qa",
                hint: "CPU 乱序",
            });
            expect(saved).not.toBe(false);

            // 应按文档序 mqa-2 在前、mqa-1 在后合并
            expect(mocks.updateBlock).toHaveBeenCalledWith(
                "markdown",
                buildSuperblockMarkdown(["细节补充", "什么是内存屏障？"], "row"),
                "mqa-2",
            );
            expect(mocks.setBlockAttrs).toHaveBeenCalledWith(
                "mqa-2",
                expect.objectContaining({
                    "custom-riff-title": "内存屏障的作用是什么？",
                    "custom-lv-attr-subtype": "recite",
                    "custom-lv-hint": "CPU 乱序",
                    "custom-riff-answer": null,
                    "custom-lv-answer": null,
                }),
            );
            expect(mocks.addRiffCards).toHaveBeenCalledWith("d-qa", ["mqa-2"]);
            expect(mocks.deleteBlock).toHaveBeenCalledWith("mqa-1");

            // 验证复习渲染：正面仅显属性问题，背面显整个超级块全部子块
            const mergedDom = `
<div data-node-id="mqa-2" data-type="NodeSuperBlock" class="sb" data-sb-layout="col" custom-riff-title="内存屏障的作用是什么？" custom-lv-attr-subtype="recite">
    <div data-node-id="sub-1" data-type="NodeParagraph" class="p">细节补充</div>
    <div data-node-id="sub-2" data-type="NodeParagraph" class="p">什么是内存屏障？</div>
</div>`.trim();

            expect(isAttrQaCard(mergedDom, "内存屏障的作用是什么？", "")).toBe(true);
            const frontHtml = maskMarkedAnswersForQuestion(mergedDom, "内存屏障的作用是什么？", "");
            expect(frontHtml).toContain("内存屏障的作用是什么？");
            expect(frontHtml).not.toContain("细节补充");
            expect(frontHtml).not.toContain("什么是内存屏障？");

            const expectedAnswer = extractExpectedCardAnswer(mergedDom, "内存屏障的作用是什么？", "");
            expect(expectedAnswer).toContain("细节补充");
            expect(expectedAnswer).toContain("什么是内存屏障？");

            const view = render(ReviewCardBody, {
                cardHtml: mergedDom,
                maskedCardHtml: frontHtml,
                showAnswer: true,
                customRiffTitle: "内存屏障的作用是什么？",
                customRiffAnswer: "",
                cardAttrs: { "custom-riff-title": "内存屏障的作用是什么？", "custom-lv-attr-subtype": "recite" },
                t: {},
            });
            expect(view.container.textContent).toContain("内存屏障的作用是什么？");
            expect(view.container.textContent).toContain("细节补充");
            expect(view.container.textContent).toContain("什么是内存屏障？");
        });

        it("写入属性或入组失败时自动回滚首块原文且绝不删除其余块", async () => {
            const wysiwyg = document.createElement("div");
            wysiwyg.className = "protyle-wysiwyg";
            for (const [id, text] of [["f-1", "原文一"], ["f-2", "原文二"]] as const) {
                const el = document.createElement("div");
                el.setAttribute("data-node-id", id);
                el.textContent = text;
                wysiwyg.appendChild(el);
            }
            document.body.appendChild(wysiwyg);

            mocks.getBlockMarkdown
                .mockResolvedValueOnce("原文一")
                .mockResolvedValueOnce("原文二");
            mocks.getRiffDecks.mockResolvedValue([{ id: "d-1", name: "默认", size: 0, created: "", updated: "" }]);
            mocks.addRiffCards.mockRejectedValue(new Error("V2 写入失败"));

            let capturedProps: any = null;
            mocks.svelteDialog.mockImplementation((opts: any) => {
                capturedProps = opts.props;
                return { close: mocks.dialogClose };
            });

            const plugin: any = { i18n: {}, settings: {}, showNotice: vi.fn() };
            await makePluginMergedAttrQaCard(plugin, "f-1", ["f-1", "f-2"]);

            const ok = await capturedProps.onSave({
                question: "测试问题",
                answer: "",
                subtype: "recite",
                targetDeckID: "d-1",
            });
            expect(ok).toBe(false);
            expect(mocks.deleteBlock).not.toHaveBeenCalled();
            expect(mocks.updateBlock).toHaveBeenLastCalledWith("markdown", "原文一", "f-1");
        });
    });

    describe("4. 复习页 C 键快捷展开/收起「上下文预览」抽屉", () => {
        function baseCtx(overrides: Partial<ReviewShortcutContext> = {}): ReviewShortcutContext {
            return {
                peekOpen: false,
                helpOpen: false,
                showAnswer: false,
                faceReady: true,
                hasCurrent: true,
                hasLastAnswered: false,
                ratingStyle: "four",
                isTargetInsideRoot: true,
                ...overrides,
            };
        }

        it("非输入框态单按 c / C 映射为 toggle-context", () => {
            const p1 = vi.fn();
            const p2 = vi.fn();
            expect(resolveReviewKeyAction({ key: "c", preventDefault: p1 }, baseCtx())).toBe("toggle-context");
            expect(p1).toHaveBeenCalled();
            expect(resolveReviewKeyAction({ key: "C", preventDefault: p2 }, baseCtx({ showAnswer: true }))).toBe("toggle-context");
            expect(p2).toHaveBeenCalled();
            expect(resolveReviewKeyAction({ key: "c" }, baseCtx({ hasCurrent: false }))).toBeNull();
        });

        it("Ctrl+C / Cmd+C 复制、Alt+C、IME 合成期或输入框内按 c 时绝不误触发 toggle-context", () => {
            const input = document.createElement("input");
            const editable = document.createElement("div");
            editable.setAttribute("contenteditable", "true");

            expect(resolveReviewKeyAction({ key: "c", ctrlKey: true }, baseCtx())).toBeNull();
            expect(resolveReviewKeyAction({ key: "c", metaKey: true }, baseCtx())).toBeNull();
            expect(resolveReviewKeyAction({ key: "c", altKey: true }, baseCtx())).toBeNull();
            expect(resolveReviewKeyAction({ key: "c", target: input }, baseCtx())).toBeNull();
            expect(resolveReviewKeyAction({ key: "c", target: editable }, baseCtx())).toBeNull();
            expect(shouldIgnoreReviewKeydown({ key: "c", ctrlKey: true })).toBe(true);
            expect(shouldIgnoreReviewKeydown({ key: "c", metaKey: true })).toBe(true);
            expect(shouldIgnoreReviewKeydown({ key: "c", isComposing: true })).toBe(true);
        });

        it("快捷键帮助浮层展示 C：展开/收起上下文", () => {
            const view = render(ReviewHelpAndPeek, {
                helpOpen: true,
                peek: null,
                t: {},
                onCloseHelp: vi.fn(),
                onClosePeek: vi.fn(),
            });
            expect(view.container.textContent).toContain("展开 / 收起上下文");
        });
    });

    describe("5. 多块框选挖空制卡 & 单块无选区交互闭环 & 超级块入组真实 Kramdown 放行", () => {
        it("多块框选（含已有 ==答案==）直接按页面序合并为垂直 {{{row}}} 超级块挖空卡并入组删除残块", async () => {
            const wysiwyg = document.createElement("div");
            wysiwyg.className = "protyle-wysiwyg";
            for (const id of ["clz-1", "clz-2"]) {
                const el = document.createElement("div");
                el.setAttribute("data-node-id", id);
                wysiwyg.appendChild(el);
            }
            document.body.appendChild(wysiwyg);

            mocks.getBlockMarkdown
                .mockResolvedValueOnce("概念：==本地优先软件==")
                .mockResolvedValueOnce("特征：离线可写、低延迟同步");
            mocks.getRiffDecks.mockResolvedValue([{ id: "d-clz", name: "挖空卡组", size: 1, created: "", updated: "" }]);
            mocks.addRiffCards.mockResolvedValue({ id: "d-clz", name: "挖空卡组", size: 2 });
            mocks.getBlockAttrs.mockImplementation(async (id: string) => (id === "clz-1" ? { "custom-riff-decks": "d-clz" } : {}));

            const plugin: any = {
                i18n: {},
                settings: {},
                showNotice: vi.fn(),
                refreshDueBadge: vi.fn(),
                v2SourceIndex: { markBlockAdded: vi.fn(), markBlockRemoved: vi.fn(), hasBlock: vi.fn(() => false) },
            };

            const res = await makePluginClozeCard(plugin, "clz-1", undefined, undefined, ["clz-2", "clz-1"]);
            expect(res && res.ok).toBe(true);
            expect(mocks.updateBlock).toHaveBeenCalledWith(
                "markdown",
                buildSuperblockMarkdown(["概念：==本地优先软件==", "特征：离线可写、低延迟同步"], "row"),
                "clz-1",
            );
            expect(mocks.updateBlock.mock.calls[0][1]).toMatch(/^\{\{\{row\n/);
            expect(mocks.setBlockAttrs).toHaveBeenCalledWith("clz-1", { "custom-lv-card-type": "cloze" });
            expect(mocks.addRiffCards).toHaveBeenCalledWith("d-clz", ["clz-1"]);
            expect(mocks.deleteBlock).toHaveBeenCalledWith("clz-2");
        });

        it("多块框选（无现有 ==答案==）先弹标记挖空窗：取消 0 副作用；标空确认后合并为垂直 {{{row}}} 入组", async () => {
            const wysiwyg = document.createElement("div");
            wysiwyg.className = "protyle-wysiwyg";
            for (const id of ["mc-1", "mc-2"]) {
                const el = document.createElement("div");
                el.setAttribute("data-node-id", id);
                wysiwyg.appendChild(el);
            }
            document.body.appendChild(wysiwyg);

            mocks.getBlockMarkdown
                .mockResolvedValueOnce("第一段陈述")
                .mockResolvedValueOnce("第二段要点");
            mocks.getRiffDecks.mockResolvedValue([{ id: "d-mc", name: "默认卡组", size: 0, created: "", updated: "" }]);
            mocks.addRiffCards.mockResolvedValue({ id: "d-mc", name: "默认卡组", size: 1 });
            mocks.getBlockAttrs.mockImplementation(async (id: string) => (id === "mc-1" ? { "custom-riff-decks": "d-mc" } : {}));

            let capturedProps: any = null;
            let capturedCallback: any = null;
            mocks.svelteDialog.mockImplementation((opts: any) => {
                capturedProps = opts.props;
                capturedCallback = opts.callback;
                return { close: mocks.dialogClose };
            });

            const plugin: any = {
                i18n: {},
                settings: {},
                showNotice: vi.fn(),
                refreshDueBadge: vi.fn(),
                v2SourceIndex: { markBlockAdded: vi.fn(), markBlockRemoved: vi.fn(), hasBlock: vi.fn(() => false) },
            };

            const pendingPromise = makePluginClozeCard(plugin, "mc-1", undefined, undefined, ["mc-1", "mc-2"]);
            await waitFor(() => expect(mocks.svelteDialog).toHaveBeenCalledTimes(1));

            // 1) 取消弹窗 -> 100% 零副作用
            expect(mocks.updateBlock).not.toHaveBeenCalled();
            expect(mocks.deleteBlock).not.toHaveBeenCalled();
            capturedCallback?.();
            const cancelRes = await pendingPromise;
            expect(cancelRes && cancelRes.ok).toBe(false);
            expect(mocks.updateBlock).not.toHaveBeenCalled();

            // 2) 再次触发并确认标记 ==要点==
            mocks.getBlockMarkdown
                .mockResolvedValueOnce("第一段陈述")
                .mockResolvedValueOnce("第二段要点");
            const p2 = makePluginClozeCard(plugin, "mc-1", undefined, undefined, ["mc-1", "mc-2"]);
            await waitFor(() => expect(mocks.svelteDialog).toHaveBeenCalledTimes(2));
            const ok = await capturedProps.onConfirm({
                blocks: ["第一段==陈述==", "第二段要点"],
                deckID: "d-mc",
            });
            expect(ok).toBe(true);
            const confirmRes = await p2;
            expect(confirmRes && confirmRes.ok).toBe(true);
            expect(mocks.updateBlock).toHaveBeenCalledWith(
                "markdown",
                buildSuperblockMarkdown(["第一段==陈述==", "第二段要点"], "row"),
                "mc-1",
            );
            expect(mocks.deleteBlock).toHaveBeenCalledWith("mc-2");
        });

        it("单块无划词选区点击「挖空制卡」：无现有 ==答案== 时弹出标记窗（取消零副作用，确认后更新并入组）", async () => {
            const wysiwyg = document.createElement("div");
            wysiwyg.className = "protyle-wysiwyg";
            const el = document.createElement("div");
            el.setAttribute("data-node-id", "sc-1");
            wysiwyg.appendChild(el);
            document.body.appendChild(wysiwyg);

            mocks.getBlockMarkdown.mockResolvedValue("单块原文内容");
            mocks.getRiffDecks.mockResolvedValue([{ id: "d-sc", name: "单块卡组", size: 0, created: "", updated: "" }]);
            mocks.addRiffCards.mockResolvedValue({ id: "d-sc", name: "单块卡组", size: 1 });
            mocks.getBlockAttrs.mockResolvedValue({ "custom-riff-decks": "d-sc" });

            let capturedProps: any = null;
            mocks.svelteDialog.mockImplementation((opts: any) => {
                capturedProps = opts.props;
                return { close: mocks.dialogClose };
            });

            const plugin: any = {
                i18n: {},
                settings: {},
                showNotice: vi.fn(),
                refreshDueBadge: vi.fn(),
                v2SourceIndex: { markBlockAdded: vi.fn(), hasBlock: vi.fn(() => false) },
            };

            const p = makePluginClozeCard(plugin, "sc-1");
            await waitFor(() => expect(mocks.svelteDialog).toHaveBeenCalledTimes(1));
            expect(capturedProps.isMultiBlock).toBe(false);
            const saved = await capturedProps.onConfirm({ blocks: ["单块==原文==内容"], deckID: "d-sc" });
            expect(saved).toBe(true);
            const res = await p;
            expect(res && res.ok).toBe(true);
            expect(mocks.updateBlock).toHaveBeenCalledWith("markdown", "单块==原文==内容", "sc-1");
            expect(mocks.addRiffCards).toHaveBeenCalledWith("d-sc", ["sc-1"]);
        });
    });
});
