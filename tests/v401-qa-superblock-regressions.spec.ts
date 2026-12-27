import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import zh from "../public/i18n/zh-CN.json";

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
    openDeckPicker: vi.fn(),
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
    };
});

import QuestionAttrDialog from "@/ui/question-attr-dialog.svelte";
import SuperblockCardDialog from "@/ui/superblock-card-dialog.svelte";
import ReviewCardBody from "@/ui/review/ReviewCardBody.svelte";
import ReviewProgressHeader from "@/ui/review/ReviewProgressHeader.svelte";
import { openPluginCardQuestionDialog, makePluginSuperblockCard } from "@/bootstrap/editor-qa-init";
import { parseRiffBlocksResponse } from "@/bootstrap/editor-qa-init";
import { enrollCardsDualTrack } from "@/api/due-shared";
import { buildSuperblockMarkdown } from "@/core/superblock-card";
import {
    isAttrQaCard,
    maskMarkedAnswersForQuestion,
    extractExpectedCardAnswer,
} from "@/core/card-face";
import { computeBlockMenuItems, type BlockMenuConfig } from "@/bootstrap/block-menu";
import { setupEcosystemIntegrations } from "@/bootstrap/ecosystem-setup";
import { buildCardsBridge } from "@/api/external-bridge";
import { createDisposerRegistry } from "@/core/disposer-registry";
import { defaultSettings } from "@/core/settings";
import { emptyRevlog } from "@/core/revlog";
import { lvBlockAssistant } from "@/libs/notice";
import * as siyuanMod from "siyuan";

describe("v4.0.1 专项回归（属性问答卡假入组根治 + 一键超级块制卡）", () => {
    beforeEach(() => {
        cleanup();
        vi.clearAllMocks();
        document.body.innerHTML = "";
        localStorage.clear();
        mocks.svelteDialog.mockImplementation(() => ({ close: mocks.dialogClose }));
        mocks.loadQuestionAttrDialog.mockResolvedValue(QuestionAttrDialog);
        mocks.loadSuperblockCardDialog.mockResolvedValue(SuperblockCardDialog);
        mocks.setBlockAttrs.mockResolvedValue(undefined);
        mocks.getBlockAttrs.mockResolvedValue({});
        mocks.sqlQuery.mockResolvedValue([]);
        mocks.flushTransaction.mockResolvedValue(undefined);
        mocks.getRiffCardsByBlockIDs.mockResolvedValue({ blocks: [] });
        mocks.updateBlock.mockResolvedValue(true);
        mocks.deleteBlock.mockResolvedValue(true);
    });

    afterEach(() => {
        cleanup();
        window.getSelection()?.removeAllRanges();
        document.body.innerHTML = "";
    });

    describe("一、属性问答卡「假入组」Bug 根治", () => {
        it("parseRiffBlocksResponse 兼容数组与 { blocks: { [id]: [...] } } 映射格式，不把无卡组无 riffCard 的条目误判为已入组", () => {
            const mapResp = {
                "blk-1": [
                    { id: "blk-1", deckID: "deck-a", ial: '{: id="blk-1" custom-riff-decks="deck-a"}' },
                ],
            };
            const parsedMap = parseRiffBlocksResponse(mapResp, "blk-1");
            expect(parsedMap.deckIDs).toEqual(["deck-a"]);
            expect(parsedMap.hasCardRecord).toBe(true);

            // 若内核仅返回裸块结构而无 deckID / custom-riff-decks / riffCard，不得误判为已入组
            const bareResp = [{ id: "blk-2" }];
            const parsedBare = parseRiffBlocksResponse(bareResp, "blk-2");
            expect(parsedBare.deckIDs).toEqual([]);
            expect(parsedBare.hasCardRecord).toBe(false);
        });

        it("QuestionAttrDialog 在 isAlreadyCard=true 时仍回填原归属卡组，并在切换下拉框新卡组后真实传回 targetDeckID（绝不丢弃为 undefined）", async () => {
            const onSave = vi.fn().mockResolvedValue(undefined);
            render(QuestionAttrDialog, {
                blockID: "blk-switch",
                initialQuestion: "原问题",
                initialAnswer: "原答案",
                isAlreadyCard: true,
                existingDeckIDs: ["d-1"],
                previewText: "正文内容",
                decks: [
                    { id: "d-1", name: "卡组一", size: 3, created: "", updated: "" },
                    { id: "d-2", name: "卡组二", size: 5, created: "", updated: "" },
                ],
                t: {},
                aiSettings: {},
                onSave,
                onClear: vi.fn(),
                onClose: vi.fn(),
            });

            const trigger = screen.getByRole("combobox", { name: "选择同步加入或调整的卡组" });
            await waitFor(() => expect(trigger.getAttribute("data-deck-id")).toBe("d-1"));

            await fireEvent.click(trigger);
            await fireEvent.click(await screen.findByRole("treeitem", { name: /卡组二/ }));
            expect(trigger.getAttribute("data-deck-id")).toBe("d-2");

            await fireEvent.click(screen.getByText("保存闪卡问题"));
            expect(onSave).toHaveBeenCalledWith(expect.objectContaining({
                targetDeckID: "d-2",
            }));
        });

        it("已有卡片在弹窗切换至新卡组 d-2 时真实调用入组并提示「已保存并加入卡组「卡组二」」", async () => {
            const wysiwyg = document.createElement("div");
            wysiwyg.className = "protyle-wysiwyg";
            const blk = document.createElement("div");
            blk.setAttribute("data-node-id", "blk-move-deck");
            blk.setAttribute("custom-riff-decks", "d-1");
            blk.setAttribute("custom-riff-title", "旧问题");
            blk.textContent = "测试段落";
            wysiwyg.appendChild(blk);
            document.body.appendChild(wysiwyg);

            mocks.getRiffDecks.mockResolvedValue([
                { id: "d-1", name: "卡组一", size: 1, created: "", updated: "" },
                { id: "d-2", name: "卡组二", size: 2, created: "", updated: "" },
            ]);
            mocks.addRiffCards.mockResolvedValue({ id: "d-2", name: "卡组二", size: 3 });
            mocks.getBlockAttrs.mockResolvedValue({
                "custom-riff-title": "新问题",
                "custom-riff-decks": "d-1,d-2",
            });

            const showNotice = vi.fn();
            const plugin: any = {
                i18n: { ...zh, cardQuestionTitle: "属性问答" },
                settings: {},
                showNotice,
                v2SourceIndex: { markBlockAdded: vi.fn(), hasBlock: vi.fn(() => false) },
            };

            await openPluginCardQuestionDialog(plugin, "blk-move-deck");
            const onSave = mocks.svelteDialog.mock.calls[0][0].props.onSave;
            const res = await onSave({
                question: "新问题",
                answer: "新答案",
                subtype: "recite",
                targetDeckID: "d-2",
            });

            expect(res).not.toBe(false);
            expect(mocks.addRiffCards).toHaveBeenCalledWith("d-2", ["blk-move-deck"]);
            expect(showNotice).toHaveBeenCalledWith(expect.stringContaining("已保存并加入卡组「卡组二」"), expect.any(Number), "info");
        });

        it("入组实证校验（零假成功）：addRiffCards 返回但内核属性与 Riff 查询均未见目标卡组时，显式报错并返回 false 保窗", async () => {
            const wysiwyg = document.createElement("div");
            wysiwyg.className = "protyle-wysiwyg";
            const blk = document.createElement("div");
            blk.setAttribute("data-node-id", "blk-fake-enroll");
            blk.textContent = "容易假入组的段落";
            wysiwyg.appendChild(blk);
            document.body.appendChild(wysiwyg);

            mocks.getRiffDecks.mockResolvedValue([
                { id: "d-target", name: "目标卡组", size: 0, created: "", updated: "" },
            ]);
            // 内核 addRiffCards 返回空/未抛错，但后续实证查询 custom-riff-decks 仍缺失
            mocks.addRiffCards.mockResolvedValue(null);
            mocks.getBlockAttrs.mockResolvedValue({
                "custom-lv-attr-subtype": "recite",
                "custom-riff-title": "这是问题",
                // 注意：缺少 custom-riff-decks
            });
            mocks.getRiffCardsByBlockIDs.mockResolvedValue({ blocks: [] });

            const markBlockAdded = vi.fn();
            const showNotice = vi.fn();
            const plugin: any = {
                i18n: { ...zh, cardQuestionTitle: "属性问答" },
                settings: {},
                showNotice,
                v2SourceIndex: { markBlockAdded, hasBlock: vi.fn(() => false) },
            };

            await openPluginCardQuestionDialog(plugin, "blk-fake-enroll");
            const onSave = mocks.svelteDialog.mock.calls[0][0].props.onSave;
            const res = await onSave({
                question: "这是问题",
                answer: "",
                subtype: "recite",
                targetDeckID: "d-target",
            });

            expect(res).toBe(false);
            expect(markBlockAdded).not.toHaveBeenCalled();
            expect(mocks.dialogClose).not.toHaveBeenCalled();
            expect(showNotice).toHaveBeenCalledWith(expect.stringMatching(/未.*加入|未能写入|入组/), expect.any(Number), "error");
        });

        it("loadDecksPromise 异步未返回时点击保存，onSave 等待卡组列表并自动入组（不因异步竞态漏入组）", async () => {
            const wysiwyg = document.createElement("div");
            wysiwyg.className = "protyle-wysiwyg";
            const blk = document.createElement("div");
            blk.setAttribute("data-node-id", "blk-race");
            blk.textContent = "竞态测试块";
            wysiwyg.appendChild(blk);
            document.body.appendChild(wysiwyg);

            let resolveDecks!: (v: any[]) => void;
            mocks.getRiffDecks.mockReturnValueOnce(new Promise(r => { resolveDecks = r; }));
            mocks.addRiffCards.mockResolvedValue({ id: "d-async", name: "异步卡组", size: 1 });
            mocks.getBlockAttrs.mockResolvedValue({ "custom-riff-decks": "d-async" });

            const showNotice = vi.fn();
            const plugin: any = {
                i18n: zh,
                settings: {},
                showNotice,
                v2SourceIndex: { markBlockAdded: vi.fn(), hasBlock: vi.fn(() => false) },
            };

            await openPluginCardQuestionDialog(plugin, "blk-race");
            const onSave = mocks.svelteDialog.mock.calls[0][0].props.onSave;

            // 用户在 loadDecksPromise 尚未落定前就按 Ctrl+Enter 保存（此时 targetDeckID 为空）
            const savePromise = onSave({
                question: "竞态问题？",
                answer: "答案",
                subtype: "recite",
                targetDeckID: undefined,
            });
            resolveDecks([{ id: "d-async", name: "异步卡组", size: 0, created: "", updated: "" }]);

            const res = await savePromise;
            expect(res).not.toBe(false);
            expect(mocks.addRiffCards).toHaveBeenCalledWith("d-async", ["blk-race"]);
            expect(showNotice).toHaveBeenCalledWith(expect.stringContaining("已保存并加入卡组「异步卡组」"), expect.any(Number), "info");
        });

        it("Track C (V2 Active) createQuickSources 返回 0 sources 时显式抛错且绝不静默回落 legacyAddFn 诱发 LegacyDiverged", async () => {
            mocks.sqlQuery.mockResolvedValue([{ id: "blk-v2-qa", markdown: "正文", ial: '{: id="blk-v2-qa"}' }]);
            mocks.getBlockAttrs.mockResolvedValue({
                "custom-lv-attr-subtype": "recite",
                "custom-riff-title": "V2 属性问答",
            });
            vi.spyOn(siyuanMod, "fetchSyncPost").mockResolvedValue({
                code: 0,
                msg: "",
                data: { sources: [] },
            } as any);
            const legacyAdd = vi.fn().mockResolvedValue({ id: "deck-v2", name: "测试组" });

            await expect(enrollCardsDualTrack({
                v2State: "Active",
                deckID: "deck-v2",
                blockIDs: ["blk-v2-qa"],
                mode: "basic",
                legacyAddFn: legacyAdd,
            })).rejects.toThrow(/0 sources/);

            expect(legacyAdd).not.toHaveBeenCalled();
        });
    });

    describe("二、块助手一键「超级块制卡」（make-superblock-card）", () => {
        it("注册动作 make-superblock-card 并升级种子至默认启用列表，且在 block-menu 与 LvCards 桥上暴露", () => {
            // 模拟老版本已 seed 过 v1 标记，仍应补种 make-superblock-card
            localStorage.setItem("lv_cards_ba_actions_seeded_v1", "1");
            const registerActionSpy = vi.spyOn(lvBlockAssistant, "registerAction");

            const plugin: any = {
                disposerRegistry: createDisposerRegistry(),
                v2SourceIndex: { hasBlock: vi.fn(() => false) },
                revlog: emptyRevlog(),
                settings: defaultSettings(),
                eventBus: { on: vi.fn(), off: vi.fn() },
                dumpData: vi.fn(async () => ({})),
                restoreData: vi.fn(async () => true),
                openTabOf: vi.fn(),
                refreshDueBadge: vi.fn(),
                getDueCount: vi.fn(() => 0),
                ensureTopBarElement: vi.fn(() => null),
                makeSuperblockCard: vi.fn(),
            };

            setupEcosystemIntegrations(plugin);

            const registeredSb = registerActionSpy.mock.calls.find(c => c[0]?.id === "make-superblock-card")?.[0];
            expect(registeredSb).toBeDefined();
            expect(registeredSb?.supportsBatch).toBe(true);
            expect(registeredSb?.sourcePluginId).toBe("siyuan-lv-cards");

            const cfg = lvBlockAssistant.getStoreConfig();
            expect(cfg.enabledActionIds).toContain("make-superblock-card");

            const bridge = buildCardsBridge({
                getStats: vi.fn() as any,
                getDueSummary: vi.fn() as any,
                openHub: vi.fn(),
                openReview: vi.fn(),
                makeSuperblockCard: plugin.makeSuperblockCard,
            });
            expect(typeof bridge.makeSuperblockCard).toBe("function");

            const menuConfig: BlockMenuConfig = {
                blockIDs: ["b1", "b2"],
                modules: {},
                i18n: zh,
                actions: {
                    addToDeck: vi.fn(),
                    removeFromDeck: vi.fn(),
                    makeSuperblockCard: vi.fn(),
                },
            };
            const items = computeBlockMenuItems(menuConfig);
            const sbMenuItem = items.find(i => i.id === "make-superblock-card");
            expect(sbMenuItem).toBeDefined();
            sbMenuItem?.click();
            expect(menuConfig.actions.makeSuperblockCard).toHaveBeenCalledWith("b1", ["b1", "b2"]);

            plugin.disposerRegistry.dispose();
        });

        it("只读与 data-flashcard-source=false 严格拦截，零写入调用", async () => {
            const wysiwyg = document.createElement("div");
            wysiwyg.className = "protyle-wysiwyg";
            const b1 = document.createElement("div");
            b1.setAttribute("data-node-id", "b-ro-1");
            b1.setAttribute("data-readonly", "true");
            b1.textContent = "只读题干";
            const b2 = document.createElement("div");
            b2.setAttribute("data-node-id", "b-excl-2");
            b2.setAttribute("data-flashcard-source", "false");
            b2.textContent = "排除块";
            wysiwyg.append(b1, b2);
            document.body.appendChild(wysiwyg);

            const showNotice = vi.fn();
            const plugin: any = { i18n: zh, settings: {}, showNotice };

            const r1 = await makePluginSuperblockCard(plugin, "b-ro-1");
            expect(r1.ok).toBe(false);
            expect(mocks.updateBlock).not.toHaveBeenCalled();
            expect(mocks.deleteBlock).not.toHaveBeenCalled();
            expect(mocks.addRiffCards).not.toHaveBeenCalled();

            const r2 = await makePluginSuperblockCard(plugin, "b-excl-2");
            expect(r2.ok).toBe(false);
            expect(mocks.updateBlock).not.toHaveBeenCalled();
            expect(mocks.addRiffCards).not.toHaveBeenCalled();
        });

        it("场景①（选中多块 batchIDs.length>=2）：合并为 {{{col ... }}} 超级块、先写后删、真实入组", async () => {
            const wysiwyg = document.createElement("div");
            wysiwyg.className = "protyle-wysiwyg";
            for (const [id, text] of [["m-1", "什么是数据标注？"], ["m-2", "通过分类画框处理数据"], ["m-3", "用于机器学习训练"]] as const) {
                const el = document.createElement("div");
                el.setAttribute("data-node-id", id);
                el.textContent = text;
                wysiwyg.appendChild(el);
            }
            document.body.appendChild(wysiwyg);

            mocks.getBlockMarkdown
                .mockResolvedValueOnce("什么是数据标注？")
                .mockResolvedValueOnce("通过分类画框处理数据")
                .mockResolvedValueOnce("用于机器学习训练");
            mocks.getRiffDecks.mockResolvedValue([{ id: "d-single", name: "AI 记忆卡", size: 2, created: "", updated: "" }]);
            mocks.addRiffCards.mockResolvedValue({ id: "d-single", name: "AI 记忆卡", size: 3 });
            mocks.getBlockAttrs.mockResolvedValue({ "custom-riff-decks": "d-single" });

            const showNotice = vi.fn();
            const plugin: any = {
                i18n: zh,
                settings: {},
                showNotice,
                v2SourceIndex: { markBlockAdded: vi.fn(), hasBlock: vi.fn(() => false) },
            };

            const res = await makePluginSuperblockCard(plugin, "m-1", ["m-1", "m-2", "m-3"]);
            expect(res.ok).toBe(true);
            expect(mocks.updateBlock).toHaveBeenCalledWith(
                "markdown",
                buildSuperblockMarkdown(["什么是数据标注？", "通过分类画框处理数据", "用于机器学习训练"]),
                "m-1",
            );
            expect(mocks.addRiffCards).toHaveBeenCalledWith("d-single", ["m-1"]);
            expect(mocks.deleteBlock).toHaveBeenCalledWith("m-2");
            expect(mocks.deleteBlock).toHaveBeenCalledWith("m-3");
            expect(showNotice).toHaveBeenCalledWith(expect.stringContaining("AI 记忆卡"), expect.any(Number), "info");
        });

        it("场景① 写入或入组失败回滚保护：严禁误删原块并恢复首块", async () => {
            const wysiwyg = document.createElement("div");
            wysiwyg.className = "protyle-wysiwyg";
            const b1 = document.createElement("div");
            b1.setAttribute("data-node-id", "rb-1");
            b1.textContent = "问题块";
            const b2 = document.createElement("div");
            b2.setAttribute("data-node-id", "rb-2");
            b2.textContent = "答案块";
            wysiwyg.append(b1, b2);
            document.body.appendChild(wysiwyg);

            mocks.getBlockMarkdown
                .mockResolvedValueOnce("问题块")
                .mockResolvedValueOnce("答案块");
            mocks.getRiffDecks.mockResolvedValue([{ id: "d-1", name: "卡组", size: 0, created: "", updated: "" }]);
            mocks.addRiffCards.mockRejectedValue(new Error("内核写入失败"));

            const showNotice = vi.fn();
            const plugin: any = { i18n: zh, settings: {}, showNotice };

            const res = await makePluginSuperblockCard(plugin, "rb-1", ["rb-1", "rb-2"]);
            expect(res.ok).toBe(false);
            expect(mocks.deleteBlock).not.toHaveBeenCalled();
            // 应尝试将首块回滚为原 markdown
            expect(mocks.updateBlock).toHaveBeenLastCalledWith("markdown", "问题块", "rb-1");
            expect(showNotice).toHaveBeenCalledWith(expect.stringContaining("内核写入失败"), expect.any(Number), "error");
        });

        it("场景②（当前块已是 NodeSuperBlock）：校验 >=2 子块，不足拦截，达标一步入组", async () => {
            const wysiwyg = document.createElement("div");
            wysiwyg.className = "protyle-wysiwyg";
            const sbBad = document.createElement("div");
            sbBad.setAttribute("data-node-id", "sb-bad");
            sbBad.setAttribute("data-type", "NodeSuperBlock");
            const onlyChild = document.createElement("div");
            onlyChild.setAttribute("data-node-id", "sb-c1");
            onlyChild.textContent = "仅有1个子块";
            sbBad.appendChild(onlyChild);
            wysiwyg.appendChild(sbBad);
            document.body.appendChild(wysiwyg);

            mocks.getChildBlocks.mockResolvedValueOnce([{ id: "sb-c1", type: "p" }]);
            mocks.getBlockMarkdown.mockResolvedValueOnce("{{{col\n仅有1个子块\n}}}");

            const showNotice = vi.fn();
            const plugin: any = { i18n: zh, settings: {}, showNotice };

            const badRes = await makePluginSuperblockCard(plugin, "sb-bad");
            expect(badRes.ok).toBe(false);
            expect(mocks.addRiffCards).not.toHaveBeenCalled();

            // 达标超级块（2 个子块）
            const sbGood = document.createElement("div");
            sbGood.setAttribute("data-node-id", "sb-good");
            sbGood.setAttribute("data-type", "NodeSuperBlock");
            const c1 = document.createElement("div");
            c1.setAttribute("data-node-id", "sb-g1");
            c1.textContent = "正面题干";
            const c2 = document.createElement("div");
            c2.setAttribute("data-node-id", "sb-g2");
            c2.textContent = "背面答案";
            sbGood.append(c1, c2);
            wysiwyg.appendChild(sbGood);

            mocks.getChildBlocks.mockResolvedValueOnce([{ id: "sb-g1", type: "p" }, { id: "sb-g2", type: "p" }]);
            mocks.getBlockMarkdown.mockResolvedValueOnce("{{{col\n正面题干\n\n背面答案\n}}}");
            mocks.getRiffDecks.mockResolvedValue([{ id: "d-sb", name: "超级块卡组", size: 1, created: "", updated: "" }]);
            mocks.addRiffCards.mockResolvedValue({ id: "d-sb", name: "超级块卡组", size: 2 });
            mocks.getBlockAttrs.mockResolvedValue({ "custom-riff-decks": "d-sb" });

            const goodRes = await makePluginSuperblockCard(plugin, "sb-good");
            expect(goodRes.ok).toBe(true);
            expect(mocks.addRiffCards).toHaveBeenCalledWith("d-sb", ["sb-good"]);
        });

        it("场景③（选中单个普通块）：弹出轻量对话框，支持输入背面答案直接包裹或一键并入下一相邻块", async () => {
            const wysiwyg = document.createElement("div");
            wysiwyg.className = "protyle-wysiwyg";
            const singleEl = document.createElement("div");
            singleEl.setAttribute("data-node-id", "single-1");
            singleEl.textContent = "什么是 FSRS 算法？";
            const nextEl = document.createElement("div");
            nextEl.setAttribute("data-node-id", "single-next");
            nextEl.textContent = "自由间隔重复调度算法。";
            wysiwyg.append(singleEl, nextEl);
            document.body.appendChild(wysiwyg);

            mocks.getBlockMarkdown
                .mockResolvedValueOnce("什么是 FSRS 算法？")
                .mockResolvedValueOnce("自由间隔重复调度算法。");
            mocks.getRiffDecks.mockResolvedValue([{ id: "d-1", name: "核心概念", size: 4, created: "", updated: "" }]);
            mocks.addRiffCards.mockResolvedValue({ id: "d-1", name: "核心概念", size: 5 });
            mocks.getBlockAttrs.mockResolvedValue({ "custom-riff-decks": "d-1" });

            const showNotice = vi.fn();
            const plugin: any = {
                i18n: zh,
                settings: {},
                showNotice,
                v2SourceIndex: { markBlockAdded: vi.fn(), hasBlock: vi.fn(() => false) },
            };

            await makePluginSuperblockCard(plugin, "single-1");
            expect(mocks.svelteDialog).toHaveBeenCalledTimes(1);
            const dialogCall = mocks.svelteDialog.mock.calls[0][0];
            expect(dialogCall.props.frontPreview).toBe("什么是 FSRS 算法？");
            expect(dialogCall.props.nextSibling?.id).toBe("single-next");

            // 方式 A：输入背面答案直接包裹为超级块
            await dialogCall.props.onWrapWithAnswer({
                frontText: "什么是 FSRS 算法？",
                backAnswer: "基于记忆稳定性与难度的现代间隔重复调度器。",
                deckID: "d-1",
            });
            expect(mocks.updateBlock).toHaveBeenCalledWith(
                "markdown",
                buildSuperblockMarkdown(["什么是 FSRS 算法？", "基于记忆稳定性与难度的现代间隔重复调度器。"]),
                "single-1",
            );
            expect(mocks.deleteBlock).not.toHaveBeenCalled();

            // 方式 B：一键并入下一相邻块
            vi.clearAllMocks();
            mocks.addRiffCards.mockResolvedValue({ id: "d-1", name: "核心概念", size: 6 });
            mocks.getBlockAttrs.mockResolvedValue({ "custom-riff-decks": "d-1" });
            await dialogCall.props.onMergeNext({
                frontText: "什么是 FSRS 算法？",
                deckID: "d-1",
            });
            expect(mocks.updateBlock).toHaveBeenCalledWith(
                "markdown",
                buildSuperblockMarkdown(["什么是 FSRS 算法？", "自由间隔重复调度算法。"]),
                "single-1",
            );
            expect(mocks.deleteBlock).toHaveBeenCalledWith("single-next");
        });

        it("场景① 多卡组走轻量卡组选择器，选定后合并并真实入组", async () => {
            const wysiwyg = document.createElement("div");
            wysiwyg.className = "protyle-wysiwyg";
            for (const [id, text] of [["md-1", "正面问题"], ["md-2", "背面答案"]] as const) {
                const el = document.createElement("div");
                el.setAttribute("data-node-id", id);
                el.textContent = text;
                wysiwyg.appendChild(el);
            }
            document.body.appendChild(wysiwyg);

            mocks.getBlockMarkdown
                .mockResolvedValueOnce("正面问题")
                .mockResolvedValueOnce("背面答案");
            mocks.getRiffDecks.mockResolvedValue([
                { id: "deck-a", name: "卡组 A", size: 1, created: "", updated: "" },
                { id: "deck-b", name: "卡组 B", size: 2, created: "", updated: "" },
            ]);
            mocks.addRiffCards.mockResolvedValue({ id: "deck-b", name: "卡组 B", size: 3 });
            mocks.getBlockAttrs.mockResolvedValue({ "custom-riff-decks": "deck-b" });

            const openDeckPicker = vi.fn(async (_ids: string[], opts: any) => {
                expect(opts.skipAdd).toBe(true);
                await opts.onPicked("deck-b", "卡组 B");
            });
            const plugin: any = {
                i18n: zh,
                settings: {},
                showNotice: vi.fn(),
                openDeckPicker,
                v2SourceIndex: { markBlockAdded: vi.fn(), hasBlock: vi.fn(() => false) },
            };

            const res = await makePluginSuperblockCard(plugin, "md-1", ["md-1", "md-2"]);
            expect(openDeckPicker).toHaveBeenCalledTimes(1);
            expect(res.ok).toBe(true);
            expect(res.deckID).toBe("deck-b");
            expect(mocks.addRiffCards).toHaveBeenCalledWith("deck-b", ["md-1"]);
            expect(mocks.deleteBlock).toHaveBeenCalledWith("md-2");
        });

        it("QuestionAttrDialog 异步收到 lv-cards:decks-updated 时自动选中 existingDeckIDs 对应卡组", async () => {
            const onSave = vi.fn().mockResolvedValue(undefined);
            render(QuestionAttrDialog, {
                blockID: "blk-async-match",
                initialQuestion: "已有问题",
                isAlreadyCard: true,
                existingDeckIDs: ["d-2"],
                previewText: "正文",
                decks: [],
                decksLoading: true,
                t: {},
                aiSettings: {},
                onSave,
                onClear: vi.fn(),
                onClose: vi.fn(),
            });

            document.dispatchEvent(new CustomEvent("lv-cards:decks-updated", {
                detail: {
                    blockID: "blk-async-match",
                    decks: [
                        { id: "d-1", name: "卡组一", size: 1, created: "", updated: "" },
                        { id: "d-2", name: "卡组二", size: 5, created: "", updated: "" },
                    ],
                },
            }));

            const trigger = screen.getByRole("combobox", { name: "选择同步加入或调整的卡组" });
            await waitFor(() => expect(trigger.getAttribute("data-deck-id")).toBe("d-2"));
            expect(trigger.textContent).toContain("卡组二");
        });

        it("SuperblockCardDialog 渲染与交互：模式切换、IME 合成期防误触、失败返回 false 保窗不关闭", async () => {
            const onWrapWithAnswer = vi.fn().mockResolvedValue(false);
            const onMergeNext = vi.fn().mockResolvedValue(undefined);
            const onClose = vi.fn();

            const { container } = render(SuperblockCardDialog, {
                blockID: "sb-ui-1",
                frontPreview: "什么是间隔重复？",
                nextSibling: { id: "sb-ui-next", preview: "利用遗忘曲线安排复习时间" },
                decks: [
                    { id: "d-1", name: "默认卡组", size: 1, created: "", updated: "" },
                    { id: "d-2", name: "专业课", size: 3, created: "", updated: "" },
                ],
                onWrapWithAnswer,
                onMergeNext,
                onClose,
            });

            const dialogEl = container.querySelector(".lv-sb-dialog") as HTMLElement;
            // IME 合成期按 Enter / Esc 不触发提交或关闭
            await fireEvent.keyDown(dialogEl, { key: "Enter", ctrlKey: true, isComposing: true });
            await fireEvent.keyDown(dialogEl, { key: "Escape", keyCode: 229 });
            expect(onWrapWithAnswer).not.toHaveBeenCalled();
            expect(onClose).not.toHaveBeenCalled();

            // 填写背面答案并切换卡组
            const backInput = screen.getByLabelText("背面答案（超级块第 2 块）") as HTMLTextAreaElement;
            await fireEvent.input(backInput, { target: { value: "按记忆曲线动态调整间隔。" } });
            const deckTrigger = screen.getByTestId("lv-sb-deck-picker");
            await fireEvent.click(deckTrigger);
            const deckRow = document.querySelector('[data-dtp-row="d-2"]') as HTMLElement | null;
            expect(deckRow).toBeTruthy();
            await fireEvent.click(deckRow!);

            // onWrapWithAnswer 返回 false 时保持弹窗不关闭
            await fireEvent.click(screen.getByText("包裹超级块并入组"));
            expect(onWrapWithAnswer).toHaveBeenCalledWith({
                frontText: "什么是间隔重复？",
                backAnswer: "按记忆曲线动态调整间隔。",
                deckID: "d-2",
            });
            expect(onClose).not.toHaveBeenCalled();

            // 切换为「一键并入下一相邻块」模式并提交
            await fireEvent.click(screen.getByRole("tab", { name: /一键并入下一相邻块/ }));
            expect(screen.getByText("利用遗忘曲线安排复习时间")).toBeTruthy();
            await fireEvent.click(screen.getByText("合并相邻块并制卡"));
            expect(onMergeNext).toHaveBeenCalledWith({
                frontText: "什么是间隔重复？",
                deckID: "d-2",
            });
            expect(onClose).toHaveBeenCalledTimes(1);
        });
    });

    describe("三、老板实图确认专项（N 块拖选框选合并制卡 + 属性问答超级块整体作答案）", () => {
        it("鼠标拖选（window.getSelection）跨越 4 个兄弟块且无框选类时，全部 N 块打包为 {{{col ...}}} 超级块并真实入组", async () => {
            const wysiwyg = document.createElement("div");
            wysiwyg.className = "protyle-wysiwyg";
            const blocks: HTMLElement[] = [];
            for (const [id, text] of [
                ["drag-1", "3. Render () 里面发生了什么"],
                ["drag-2", "renderer->Render()"],
                ["drag-3", "1. Renderer 遍历所有 Actor;"],
                ["drag-4", "所以：Render() 隐含了 Update。"],
            ] as const) {
                const el = document.createElement("div");
                el.setAttribute("data-node-id", id);
                el.setAttribute("data-type", "NodeParagraph");
                el.textContent = text;
                wysiwyg.appendChild(el);
                blocks.push(el);
            }
            document.body.appendChild(wysiwyg);

            // 模拟用户鼠标从第 1 块拖选到第 4 块（无 .protyle-wysiwyg--select，且 BA 仅传入主块 ["drag-1"]）
            const range = document.createRange();
            range.setStart(blocks[0].firstChild!, 0);
            range.setEnd(blocks[3].firstChild!, blocks[3].firstChild!.textContent!.length);
            const sel = window.getSelection();
            sel?.removeAllRanges();
            sel?.addRange(range);

            mocks.getBlockMarkdown
                .mockResolvedValueOnce("3. Render () 里面发生了什么")
                .mockResolvedValueOnce("renderer->Render()")
                .mockResolvedValueOnce("1. Renderer 遍历所有 Actor;")
                .mockResolvedValueOnce("所以：Render() 隐含了 Update。");
            mocks.getRiffDecks.mockResolvedValue([{ id: "d-vtk", name: "VTK", size: 2, created: "", updated: "" }]);
            mocks.addRiffCards.mockResolvedValue({ id: "d-vtk", name: "VTK", size: 3 });
            mocks.getBlockAttrs.mockResolvedValue({ "custom-riff-decks": "d-vtk" });

            const showNotice = vi.fn();
            const plugin: any = {
                i18n: zh,
                settings: {},
                showNotice,
                v2SourceIndex: { markBlockAdded: vi.fn(), hasBlock: vi.fn(() => false) },
            };

            const res = await makePluginSuperblockCard(plugin, "drag-1", ["drag-1"]);
            expect(res.ok).toBe(true);
            expect(mocks.svelteDialog).not.toHaveBeenCalled();
            expect(mocks.updateBlock).toHaveBeenCalledWith(
                "markdown",
                buildSuperblockMarkdown([
                    "3. Render () 里面发生了什么",
                    "renderer->Render()",
                    "1. Renderer 遍历所有 Actor;",
                    "所以：Render() 隐含了 Update。",
                ]),
                "drag-1",
            );
            expect(mocks.addRiffCards).toHaveBeenCalledWith("d-vtk", ["drag-1"]);
            expect(mocks.deleteBlock).toHaveBeenCalledTimes(3);
            expect(mocks.deleteBlock).toHaveBeenCalledWith("drag-2");
            expect(mocks.deleteBlock).toHaveBeenCalledWith("drag-3");
            expect(mocks.deleteBlock).toHaveBeenCalledWith("drag-4");
        });

        it("乱序 batchIDs 与父子嵌套混选（NodeList + NodeListItem）按文档序去重并过滤后代节点，合并 5 个顶层块", async () => {
            const wysiwyg = document.createElement("div");
            wysiwyg.className = "protyle-wysiwyg";

            const p1 = document.createElement("div");
            p1.setAttribute("data-node-id", "top-1");
            p1.className = "protyle-wysiwyg--select";
            p1.textContent = "标题块";

            const p2 = document.createElement("div");
            p2.setAttribute("data-node-id", "top-2");
            p2.className = "protyle-wysiwyg--select";
            p2.textContent = "代码调用";

            const list = document.createElement("div");
            list.setAttribute("data-node-id", "top-3");
            list.setAttribute("data-type", "NodeList");
            list.className = "list protyle-wysiwyg--select";
            const li1 = document.createElement("div");
            li1.setAttribute("data-node-id", "top-3-li1");
            li1.setAttribute("data-type", "NodeListItem");
            li1.textContent = "1. 步骤一";
            const li2 = document.createElement("div");
            li2.setAttribute("data-node-id", "top-3-li2");
            li2.setAttribute("data-type", "NodeListItem");
            li2.textContent = "2. 步骤二";
            list.append(li1, li2);

            const p4 = document.createElement("div");
            p4.setAttribute("data-node-id", "top-4");
            p4.className = "protyle-wysiwyg--select";
            p4.textContent = "所以：";

            const p5 = document.createElement("div");
            p5.setAttribute("data-node-id", "top-5");
            p5.className = "protyle-wysiwyg--select";
            p5.textContent = "总结句";

            wysiwyg.append(p1, p2, list, p4, p5);
            document.body.appendChild(wysiwyg);

            mocks.getBlockMarkdown
                .mockResolvedValueOnce("标题块")
                .mockResolvedValueOnce("代码调用")
                .mockResolvedValueOnce("1. 步骤一\n2. 步骤二")
                .mockResolvedValueOnce("所以：")
                .mockResolvedValueOnce("总结句");
            mocks.getRiffDecks.mockResolvedValue([{ id: "d-5", name: "五块卡组", size: 0, created: "", updated: "" }]);
            mocks.addRiffCards.mockResolvedValue({ id: "d-5", name: "五块卡组", size: 1 });
            mocks.getBlockAttrs.mockResolvedValue({ "custom-riff-decks": "d-5" });

            const plugin: any = {
                i18n: zh,
                settings: {},
                showNotice: vi.fn(),
                v2SourceIndex: { markBlockAdded: vi.fn(), hasBlock: vi.fn(() => false) },
            };

            // 故意传入乱序且包含被 top-3 覆盖的后代节点 top-3-li1 / top-3-li2
            const res = await makePluginSuperblockCard(plugin, "top-4", ["top-4", "top-3-li2", "top-1", "top-3", "top-5", "top-3-li1", "top-2"]);
            expect(res.ok).toBe(true);
            expect(mocks.updateBlock).toHaveBeenCalledWith(
                "markdown",
                buildSuperblockMarkdown(["标题块", "代码调用", "1. 步骤一\n2. 步骤二", "所以：", "总结句"]),
                "top-1",
            );
            expect(mocks.deleteBlock).toHaveBeenCalledTimes(4);
            expect(mocks.deleteBlock).not.toHaveBeenCalledWith("top-3-li1");
            expect(mocks.deleteBlock).not.toHaveBeenCalledWith("top-3-li2");
        });

        it("带 custom-riff-title 的超级块：正面展示属性提问（不退化为顶部小徽章），背面完整展示第 1 子块+全部子块（不拆框），extractExpectedCardAnswer 含全块正文", () => {
            const sbAttrHtml = `
<div data-node-id="sb-vtk" data-type="NodeSuperBlock" class="sb" data-sb-layout="col" custom-riff-title="是什么">
    <div data-node-id="sb-sub-1" data-type="NodeHeading" class="h3">3. Render () 里面发生了什么</div>
    <div data-node-id="sb-sub-2" data-type="NodeParagraph" class="p">renderer->Render()</div>
    <div data-node-id="sb-sub-3" data-type="NodeList" class="list">
        <div data-node-id="sb-sub-4" data-type="NodeListItem" class="li">1. Renderer 遍历所有 Actor;</div>
    </div>
    <div data-node-id="sb-sub-5" data-type="NodeParagraph" class="p">所以：Render() 隐含了 Update。</div>
    <div class="protyle-attr"><div class="protyle-attr--refcount">✦ 问: 是什么</div></div>
</div>`.trim();

            expect(isAttrQaCard(sbAttrHtml, "是什么", "")).toBe(true);
            expect(isAttrQaCard(sbAttrHtml)).toBe(true);
            // 含挖空的超级块仍走挖空语义
            expect(isAttrQaCard(sbAttrHtml.replace("renderer->Render()", "<span data-type=\"mark\">renderer->Render()</span>"), "是什么", "")).toBe(false);

            // 问题态遮罩：仅显属性提问，绝不剧透第 1 子块或后续子块
            const maskedFront = maskMarkedAnswersForQuestion(sbAttrHtml, "是什么", "");
            expect(maskedFront).toContain("是什么");
            expect(maskedFront).toContain("lv-qa-attr-question-stage");
            expect(maskedFront).not.toContain("3. Render () 里面发生了什么");
            expect(maskedFront).not.toContain("renderer->Render()");

            // 期望答案（朗读/判分）：包含第 1 子块与后续全部子块，不含 .protyle-attr 文本
            const expected = extractExpectedCardAnswer(sbAttrHtml, "是什么", "");
            expect(expected).toContain("3. Render () 里面发生了什么");
            expect(expected).toContain("renderer->Render()");
            expect(expected).toContain("1. Renderer 遍历所有 Actor;");
            expect(expected).toContain("所以：Render() 隐含了 Update。");
            expect(expected).not.toContain("✦ 问: 是什么");

            // ReviewCardBody 正面：展示属性问题舞台，不退化为 .lv-riff-title-badge 顶部灰标
            const frontView = render(ReviewCardBody, {
                cardHtml: sbAttrHtml,
                maskedCardHtml: maskedFront,
                showAnswer: false,
                customRiffTitle: "是什么",
                customRiffAnswer: "",
                cardAttrs: { "custom-riff-title": "是什么", "custom-lv-attr-subtype": "recite" },
                t: {},
            });
            expect(frontView.container.querySelector(".lv-riff-title-badge")).toBeNull();
            expect(frontView.container.querySelector(".lv-qa-attr-question-stage")?.textContent).toContain("是什么");
            expect(frontView.container.textContent).not.toContain("3. Render () 里面发生了什么");

            // ReviewCardBody 背面：完整呈现整个超级块（含第1子块+全部子块），不切出「超级块答案 (背面)」
            frontView.rerender({
                cardHtml: sbAttrHtml,
                maskedCardHtml: maskedFront,
                showAnswer: true,
                customRiffTitle: "是什么",
                customRiffAnswer: "",
                cardAttrs: { "custom-riff-title": "是什么", "custom-lv-attr-subtype": "recite" },
                t: {},
            });
            expect(frontView.container.querySelector(".lv-qa-attr-answer-stage")).not.toBeNull();
            expect(frontView.container.textContent).not.toContain("超级块答案 (背面)");
            expect(frontView.container.textContent).toContain("3. Render () 里面发生了什么");
            expect(frontView.container.textContent).toContain("renderer->Render()");
            expect(frontView.container.textContent).toContain("1. Renderer 遍历所有 Actor;");
            expect(frontView.container.textContent).toContain("所以：Render() 隐含了 Update。");

            // 顶栏卡型徽章：显示属性问答而非仅超级块
            const headerView = render(ReviewProgressHeader, {
                cardHtml: sbAttrHtml,
                customRiffTitle: "是什么",
                customRiffAnswer: "",
                cardAttrs: { "custom-riff-title": "是什么" },
                t: { cardTypeBadgeSuperBlock: "超级块", cardTypeBadgeAttrQa: "属性问答" },
            });
            expect(headerView.getByTestId("review-tag-type").textContent).toContain("属性问答");
        });

        it("普通无属性提问的超级块闪卡保持原行为：第 1 子块为问题、后续全部子块为「超级块答案 (背面)」", () => {
            const plainSbHtml = `
<div data-node-id="sb-plain" data-type="NodeSuperBlock" class="sb" data-sb-layout="col">
    <div data-node-id="sb-p1" data-type="NodeParagraph" class="p">普通超级块第一行问题</div>
    <div data-node-id="sb-p2" data-type="NodeParagraph" class="p">普通超级块第二行答案</div>
    <div data-node-id="sb-p3" data-type="NodeParagraph" class="p">普通超级块第三行补充</div>
</div>`.trim();

            expect(isAttrQaCard(plainSbHtml)).toBe(false);
            const maskedFront = maskMarkedAnswersForQuestion(plainSbHtml);
            expect(maskedFront).toContain("普通超级块第一行问题");
            expect(maskedFront).not.toContain("普通超级块第二行答案");
            expect(maskedFront).toContain("lv-sb-answer-placeholder");

            const expected = extractExpectedCardAnswer(plainSbHtml);
            expect(expected).not.toContain("普通超级块第一行问题");
            expect(expected).toContain("普通超级块第二行答案");
            expect(expected).toContain("普通超级块第三行补充");

            const view = render(ReviewCardBody, {
                cardHtml: plainSbHtml,
                maskedCardHtml: maskedFront,
                showAnswer: false,
                customRiffTitle: "",
                customRiffAnswer: "",
                cardAttrs: {},
                t: {},
            });
            expect(view.container.textContent).toContain("普通超级块第一行问题");
            expect(view.container.textContent).not.toContain("普通超级块第二行答案");

            view.rerender({
                cardHtml: plainSbHtml,
                maskedCardHtml: maskedFront,
                showAnswer: true,
                customRiffTitle: "",
                customRiffAnswer: "",
                cardAttrs: {},
                t: {},
            });
            expect(view.container.textContent).toContain("超级块答案 (背面)");
            expect(view.container.textContent).toContain("普通超级块第二行答案");
            expect(view.container.textContent).toContain("普通超级块第三行补充");
        });

        it("openPluginCardQuestionDialog 在 NodeSuperBlock 子块触发时自动识别外层超级块、默认选中「整个超级块」并支持范围切换与实证入组", async () => {
            const wysiwyg = document.createElement("div");
            wysiwyg.className = "protyle-wysiwyg";
            const sb = document.createElement("div");
            sb.setAttribute("data-node-id", "sb-outer");
            sb.setAttribute("data-type", "NodeSuperBlock");
            sb.className = "sb";

            const c1 = document.createElement("div");
            c1.setAttribute("data-node-id", "sb-c1");
            c1.setAttribute("data-type", "NodeHeading");
            c1.textContent = "3. Render () 里面发生了什么";
            const c2 = document.createElement("div");
            c2.setAttribute("data-node-id", "sb-c2");
            c2.setAttribute("data-type", "NodeParagraph");
            c2.textContent = "renderer->Render()";
            const c3 = document.createElement("div");
            c3.setAttribute("data-node-id", "sb-c3");
            c3.setAttribute("data-type", "NodeParagraph");
            c3.textContent = "所以：Render() 隐含了 Update。";
            const attrEl = document.createElement("div");
            attrEl.className = "protyle-attr";
            attrEl.textContent = "✦ 问: 旧属性";
            sb.append(c1, c2, c3, attrEl);
            wysiwyg.appendChild(sb);
            document.body.appendChild(wysiwyg);

            mocks.getRiffDecks.mockResolvedValue([{ id: "d-sb-qa", name: "VTK", size: 1, created: "", updated: "" }]);
            mocks.addRiffCards.mockResolvedValue({ id: "d-sb-qa", name: "VTK", size: 2 });
            mocks.getBlockAttrs.mockResolvedValue({
                "custom-riff-title": "是什么",
                "custom-riff-decks": "d-sb-qa",
            });

            const showNotice = vi.fn();
            const plugin: any = {
                i18n: zh,
                settings: {},
                showNotice,
                v2SourceIndex: { markBlockAdded: vi.fn(), hasBlock: vi.fn(() => false) },
            };

            // 从第 1 个子块 sb-c1 触发（子块无独立属性提问 -> 默认整个超级块）
            await openPluginCardQuestionDialog(plugin, "sb-c1");
            expect(mocks.svelteDialog).toHaveBeenCalledTimes(1);
            const dialogProps = mocks.svelteDialog.mock.calls[0][0].props;
            expect(dialogProps.superblockScope).toBeTruthy();
            expect(dialogProps.superblockScope.defaultScope).toBe("superblock");
            expect(dialogProps.superblockScope.superBlockID).toBe("sb-outer");
            expect(dialogProps.superblockScope.subBlockCount).toBe(3);

            // 渲染 QuestionAttrDialog 验证范围切换 UI 与实时预览正文
            const view = render(QuestionAttrDialog, {
                ...dialogProps,
                decks: [{ id: "d-sb-qa", name: "VTK", size: 1, created: "", updated: "" }],
                decksLoading: false,
            });
            const sbScopeBtn = screen.getByRole("button", { name: /整个超级块（全部 3 段作答案）/ });
            const pScopeBtn = screen.getByRole("button", { name: /仅当前段落/ });
            expect(sbScopeBtn.getAttribute("aria-pressed")).toBe("true");
            expect(pScopeBtn.getAttribute("aria-pressed")).toBe("false");
            expect(view.container.querySelector(".lv-qa-answer-content")?.textContent).toContain("renderer->Render()");
            expect(view.container.querySelector(".lv-qa-answer-content")?.textContent).toContain("所以：Render() 隐含了 Update。");
            expect(view.container.querySelector(".lv-qa-answer-content")?.textContent).not.toContain("✦ 问: 旧属性");

            // 切换到「仅当前段落」后预览区实时切换为当前段落正文
            await fireEvent.click(pScopeBtn);
            expect(pScopeBtn.getAttribute("aria-pressed")).toBe("true");
            expect(view.container.querySelector(".lv-qa-answer-content")?.textContent).not.toContain("renderer->Render()");

            // 切回「整个超级块」并填写提问保存 -> 向外层 sb-outer 写入属性并入组
            await fireEvent.click(sbScopeBtn);
            const qInput = screen.getByLabelText("背诵提问内容");
            await fireEvent.input(qInput, { target: { value: "是什么" } });
            await fireEvent.click(screen.getByText("保存闪卡问题"));

            await waitFor(() => {
                expect(mocks.setBlockAttrs).toHaveBeenCalledWith(
                    "sb-outer",
                    expect.objectContaining({ "custom-riff-title": "是什么", "custom-lv-attr-subtype": "recite" }),
                );
                expect(mocks.addRiffCards).toHaveBeenCalledWith("d-sb-qa", ["sb-outer"]);
                expect(mocks.dialogClose).toHaveBeenCalledTimes(1);
            });

            // 若子块已有独立属性提问，则默认选中「仅当前段落」
            cleanup();
            vi.clearAllMocks();
            c2.setAttribute("custom-riff-title", "子块独立问题");
            await openPluginCardQuestionDialog(plugin, "sb-c2");
            const childProps = mocks.svelteDialog.mock.calls[0][0].props;
            expect(childProps.superblockScope.defaultScope).toBe("paragraph");
            expect(childProps.blockID).toBe("sb-c2");

            // 若直接在 NodeSuperBlock 本身触发，默认选中「整个超级块（全部 3 段作答案）」
            cleanup();
            vi.clearAllMocks();
            await openPluginCardQuestionDialog(plugin, "sb-outer");
            const outerProps = mocks.svelteDialog.mock.calls[0][0].props;
            expect(outerProps.superblockScope.defaultScope).toBe("superblock");
            expect(outerProps.blockID).toBe("sb-outer");
            expect(outerProps.previewText).toContain("3. Render () 里面发生了什么");
            expect(outerProps.previewText).toContain("所以：Render() 隐含了 Update。");

            // 若外层超级块入组实证校验失败（custom-riff-decks 未落盘），返回 false 保窗不关闭
            mocks.getRiffDecks.mockResolvedValue([{ id: "d-fail", name: "失败组", size: 0, created: "", updated: "" }]);
            mocks.addRiffCards.mockResolvedValue(null);
            mocks.getBlockAttrs.mockResolvedValue({ "custom-riff-title": "外层问题" });
            mocks.getRiffCardsByBlockIDs.mockResolvedValue({ blocks: [] });

            const failRes = await childProps.onSave({
                question: "外层问题",
                answer: "",
                subtype: "recite",
                targetDeckID: "d-fail",
                targetBlockID: "sb-outer",
                scope: "superblock",
            });
            expect(failRes).toBe(false);
            expect(mocks.dialogClose).not.toHaveBeenCalled();
            expect(showNotice).toHaveBeenCalledWith(expect.stringMatching(/未能.*加入|入组/), expect.any(Number), "error");
        });

        it("direct 直接问答型作用于超级块时：正面展示整个超级块正文题干（不漏答案），背面展示 custom-lv-answer", () => {
            const directSbHtml = `
<div data-node-id="sb-direct" data-type="NodeSuperBlock" class="sb" custom-lv-attr-subtype="direct" custom-lv-answer="调用 Update() 刷新渲染管线">
    <div data-node-id="sb-d1" data-type="NodeParagraph" class="p">Render() 与 Mapper 的关系是什么？</div>
    <div data-node-id="sb-d2" data-type="NodeParagraph" class="p">提示：遍历 Actor 后发生了什么？</div>
</div>`.trim();

            expect(isAttrQaCard(directSbHtml)).toBe(true);
            const maskedFront = maskMarkedAnswersForQuestion(directSbHtml);
            expect(maskedFront).toContain("Render() 与 Mapper 的关系是什么？");
            expect(maskedFront).toContain("提示：遍历 Actor 后发生了什么？");
            expect(maskedFront).not.toContain("调用 Update() 刷新渲染管线");

            const view = render(ReviewCardBody, {
                cardHtml: directSbHtml,
                maskedCardHtml: maskedFront,
                showAnswer: false,
                customRiffTitle: "",
                customRiffAnswer: "调用 Update() 刷新渲染管线",
                cardAttrs: { "custom-lv-attr-subtype": "direct", "custom-lv-answer": "调用 Update() 刷新渲染管线" },
                t: {},
            });
            expect(view.container.textContent).toContain("Render() 与 Mapper 的关系是什么？");
            expect(view.container.textContent).toContain("提示：遍历 Actor 后发生了什么？");
            expect(view.container.textContent).not.toContain("调用 Update() 刷新渲染管线");

            view.rerender({
                cardHtml: directSbHtml,
                maskedCardHtml: maskedFront,
                showAnswer: true,
                customRiffTitle: "",
                customRiffAnswer: "调用 Update() 刷新渲染管线",
                cardAttrs: { "custom-lv-attr-subtype": "direct", "custom-lv-answer": "调用 Update() 刷新渲染管线" },
                t: {},
            });
            expect(view.container.textContent).toContain("调用 Update() 刷新渲染管线");
            expect(view.container.textContent).not.toContain("超级块答案 (背面)");
        });
    });
});
