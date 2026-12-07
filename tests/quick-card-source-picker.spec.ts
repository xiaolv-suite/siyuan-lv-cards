import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import QuickCard from "../src/ui/quick-card.svelte";

const mocks = vi.hoisted(() => ({
    getRiffDecks: vi.fn(),
    searchDocs: vi.fn(),
}));

vi.mock("../src/api/riff", () => ({ getRiffDecks: mocks.getRiffDecks, createRiffDeck: vi.fn() }));

vi.mock("@/api/siyuan", async () => {
    const actual = await vi.importActual<typeof import("@/api/siyuan")>("@/api/siyuan");
    return {
        ...actual,
        searchDocs: mocks.searchDocs,
    };
});

const i18n = {
    quickCardQ: "问题",
    quickCardA: "答案",
    quickCardCreate: "制卡",
    quickCardNeedDeck: "请选择或新建卡组",
    quickCardDone: "已制卡并加入卡组",
    quickCardFail: "制卡失败，请重试",
    quickCardDeckLoading: "正在读取卡组…",
    quickCardDeckLoadFail: "读取卡组失败：${error}",
    quickCardDeckRetry: "重试读取",
    quickCardDeckFallback: "也可以直接输入新卡组名称继续。",
    quickCardTemplateLabel: "卡面表达",
    quickCardTemplateQA: "问答表达",
    quickCardTemplateCloze: "挖空表达",
    quickCardTemplateSuperBlock: "超级块表达",
    quickCardTemplateQADesc: "先想出答案，再翻开核对",
    quickCardTemplateClozeDesc: "回忆句子里被遮住的关键内容",
    quickCardTemplateSuperBlockDesc: "第 1 块为题面，后续所有块为答案（支持多段）",
    quickCardSuperBlockHint: "答案区支持多段文字",
    cardTypeBadgeSuperBlock: "超级块",
    quickCardClozeHint: "在题面中用 ____ 标记要隐藏的答案位置",
    quickCardPreviewTitle: "卡面预览",
    quickCardPreviewNote: "保存后由思源正式渲染",
    quickCardPreviewFront: "回忆面",
    quickCardPreviewBack: "核对面",
    quickCardEditorLabel: "编辑卡片",
    quickCardOneFactHint: "尽量只问一个可核对的知识点",
    quickCardShowAnswer: "查看答案",
    quickCardHideAnswer: "返回题面",
    quickCardHiddenAnswer: "答案（复习时隐藏）",
    quickCardPreviewEmpty: "填写题面或答案后预览",
    deckPickerTitle: "选择卡组",
    deckNewName: "新建卡组名称",
    quickCardSourceLabel: "来源笔记",
    quickCardSourceCurrent: "正在编辑",
    quickCardSourceSelected: "已选择",
    quickCardSourceUnlinked: "未关联笔记",
    quickCardSourceUnlinkedPath: "卡片将作为独立卡片保存",
    quickCardSourceUnlinkedHint: "未关联笔记，反链与就地追加不可用",
    quickCardSourceReplace: "更换",
    quickCardSourceClear: "清除来源笔记",
    quickCardSourcePickerTitle: "选择来源笔记",
    quickCardSourceClosePicker: "关闭笔记选择",
    quickCardSourceSearchPlaceholder: "搜索标题或路径",
    quickCardSourceSearching: "正在搜索…",
    quickCardSourceSearchEmpty: "没有找到相关笔记",
    quickCardSourceSearchHint: "试试标题、路径或学科关键词。",
    quickCardSourceCurrentBadge: "当前文档",
    quickCardSourceKeyboard: "↑↓ 选择 · Enter 确认 · Esc 关闭",
    quickCardSourceClearAction: "清除来源",
    quickCardSourceOptionsLabel: "来源笔记选项",
    quickCardSourceInPlaceHint: "仅当来源是正在编辑的文档",
    quickCardSourceInPlaceUnavailable: "已选其他笔记，就地追加不可用；不会写入当前文档",
    quickCardDocLink: "关联笔记反链",
    quickCardDocLinkTip: "在来源笔记中显示卡片入口",
    quickCardDocInPlace: "就地追加到本文档",
    quickCardDocInPlaceTip: "仅当来源是正在编辑的文档时可用",
    quickCardDocInPlaceDone: "已在当前笔记就地制卡并加入卡组",
};

const CURRENT_DOC = { name: "/学习/生物化学/第三章", docId: "doc-current" };
const OTHER_HIT = {
    id: "doc-other",
    title: "光合作用的光反应",
    hPath: "/学习/生物化学/第四章",
    notebookID: "nb-1",
};

function renderQuickCard(activeDoc: { name: string; docId: string } | null = CURRENT_DOC) {
    const onCreate = vi.fn(async () => ({ docID: "doc-created", blockID: "blk-created" }));
    render(QuickCard, {
        i18n,
        onCreate,
        onClose: vi.fn(),
        embedded: true,
        activeDoc,
    });
    return onCreate;
}

async function fillQa(question: string, answer: string) {
    await fireEvent.input(await screen.findByRole("textbox", { name: "问题" }), { target: { value: question } });
    await fireEvent.input(screen.getByRole("textbox", { name: "答案" }), { target: { value: answer } });
}

async function openPicker() {
    await fireEvent.click(screen.getByTestId("qc-source-replace"));
    return screen.getByRole("combobox", { name: "搜索标题或路径" }) as HTMLInputElement;
}

describe("快速制卡来源笔记选择器", () => {
    beforeEach(() => {
        mocks.getRiffDecks.mockReset().mockResolvedValue([{ id: "deck-1", name: "默认卡组", size: 0 }]);
        mocks.searchDocs.mockReset().mockResolvedValue([OTHER_HIT]);
        Object.defineProperty(window, "siyuan", {
            configurable: true,
            value: { languages: { cancel: "取消" } },
        });
    });

    afterEach(() => {
        cleanup();
        Object.defineProperty(window, "innerWidth", { configurable: true, value: 1024 });
    });

    it("默认选中当前文档，显示标题与完整 hPath，保存时携带来源", async () => {
        const onCreate = renderQuickCard();

        expect((await screen.findByTestId("qc-source-title")).textContent?.trim()).toBe("第三章");
        expect(screen.getByTestId("qc-source-path").textContent?.trim()).toBe("学习 / 生物化学 / 第三章");
        expect(screen.getByTestId("qc-source-path").getAttribute("data-hpath")).toBe(CURRENT_DOC.name);
        expect(screen.getByTestId("qc-source-badge").textContent).toBe("正在编辑");

        const backlink = screen.getByRole("checkbox", { name: "关联笔记反链" }) as HTMLInputElement;
        const inPlace = screen.getByRole("checkbox", { name: "就地追加到本文档" }) as HTMLInputElement;
        expect(backlink.checked).toBe(true);
        expect(backlink.disabled).toBe(false);
        expect(inPlace.disabled).toBe(false);
        expect(inPlace.checked).toBe(false);

        await fillQa("光合作用的场所是哪里？", "叶绿体");
        await fireEvent.click(screen.getByRole("button", { name: /制卡/ }));

        await waitFor(() => expect(onCreate).toHaveBeenCalledWith(
            "叶绿体",
            "deck-1",
            "默认卡组",
            "光合作用的场所是哪里？",
            "叶绿体",
            undefined,
            expect.objectContaining({
                sourceDocID: "doc-current",
                sourceTitle: "第三章",
                backlink: true,
                inPlace: false,
            }),
        ));
    });

    it("来源仍是当前文档时可就地追加，保存目标为当前文档", async () => {
        const onCreate = renderQuickCard();
        const inPlace = await screen.findByRole("checkbox", { name: "就地追加到本文档" }) as HTMLInputElement;
        expect(inPlace.disabled).toBe(false);
        await fireEvent.click(inPlace);
        expect(inPlace.checked).toBe(true);

        await fillQa("有氧呼吸的主要场所？", "线粒体");
        await fireEvent.click(screen.getByRole("button", { name: /制卡/ }));

        await waitFor(() => expect(onCreate).toHaveBeenCalledWith(
            "线粒体",
            "deck-1",
            "默认卡组",
            "有氧呼吸的主要场所？",
            "线粒体",
            "doc-current",
            expect.objectContaining({
                sourceDocID: "doc-current",
                backlink: true,
                inPlace: true,
            }),
        ));
    });

    it("搜索并改选其他笔记：来源更新、就地追加禁用，反链开关保持独立", async () => {
        const onCreate = renderQuickCard();
        const input = await openPicker();
        expect(screen.getByTestId("qc-source-badge").textContent).toBe("正在编辑");

        await fireEvent.input(input, { target: { value: "光合" } });
        await waitFor(() => expect(mocks.searchDocs).toHaveBeenCalledWith("光合", 20));

        const listbox = await screen.findByRole("listbox", { name: "选择来源笔记" });
        const options = within(listbox).getAllByRole("option");
        expect(options[0].textContent).toContain("当前文档");
        const other = options.find(option => option.textContent?.includes("光合作用的光反应"));
        expect(other).toBeTruthy();
        await fireEvent.click(other!);

        await waitFor(() => expect(screen.getByTestId("qc-source-title").textContent?.trim()).toBe("光合作用的光反应"));
        expect(screen.getByTestId("qc-source-path").textContent?.trim()).toBe("学习 / 生物化学 / 第四章");
        expect(screen.getByTestId("qc-source-badge").textContent).toBe("已选择");

        const backlink = screen.getByRole("checkbox", { name: "关联笔记反链" }) as HTMLInputElement;
        const inPlace = screen.getByRole("checkbox", { name: "就地追加到本文档" }) as HTMLInputElement;
        expect(backlink.checked).toBe(true);
        expect(inPlace.disabled).toBe(true);
        expect(inPlace.checked).toBe(false);
        expect(screen.getByText(/已选其他笔记，就地追加不可用/)).toBeTruthy();

        await fillQa("光反应发生在哪里？", "类囊体薄膜");
        await fireEvent.click(screen.getByRole("button", { name: /制卡/ }));

        await waitFor(() => expect(onCreate).toHaveBeenCalledWith(
            "类囊体薄膜",
            "deck-1",
            "默认卡组",
            "光反应发生在哪里？",
            "类囊体薄膜",
            undefined,
            expect.objectContaining({
                sourceDocID: "doc-other",
                sourceTitle: "光合作用的光反应",
                backlink: true,
                inPlace: false,
            }),
        ));
    });

    it("清除来源后反链与就地追加关闭，卡片按独立卡片保存", async () => {
        const onCreate = renderQuickCard();
        await fireEvent.click(screen.getByTestId("qc-source-clear"));

        await waitFor(() => expect(screen.getByTestId("qc-source-title").textContent?.trim()).toBe("未关联笔记"));
        expect(screen.getByTestId("qc-source-path").textContent?.trim()).toBe("卡片将作为独立卡片保存");
        expect(screen.queryByTestId("qc-source-badge")).toBeNull();

        expect(screen.queryByRole("checkbox", { name: "关联笔记反链" })).toBeNull();
        expect(screen.queryByRole("checkbox", { name: "就地追加到本文档" })).toBeNull();
        expect(screen.getByText(/未关联笔记，反链与就地追加不可用/)).toBeTruthy();

        await fillQa("细胞呼吸的第一阶段在哪里？", "细胞质基质");
        await fireEvent.click(screen.getByRole("button", { name: /制卡/ }));

        await waitFor(() => expect(onCreate).toHaveBeenCalledWith(
            "细胞质基质",
            "deck-1",
            "默认卡组",
            "细胞呼吸的第一阶段在哪里？",
            "细胞质基质",
            undefined,
            { examAttrs: { "custom-riff-title": "细胞呼吸的第一阶段在哪里？", "custom-lv-card-type": "qa" } },
        ));
    });

    it("390 宽度下可用键盘上下选择、Enter 确认、Esc 关闭并回焦更换按钮", async () => {
        Object.defineProperty(window, "innerWidth", { configurable: true, value: 390 });
        renderQuickCard(CURRENT_DOC);

        let input = await openPicker();
        expect(screen.getByRole("listbox", { name: "选择来源笔记" })).toBeTruthy();
        expect(screen.getAllByRole("option").length).toBeGreaterThanOrEqual(2);

        await fireEvent.keyDown(input, { key: "ArrowDown" });
        expect(input.getAttribute("aria-activedescendant")).toBe(`lv-qc-source-opt-${OTHER_HIT.id}`);
        await fireEvent.keyDown(input, { key: "Enter" });

        await waitFor(() => expect(screen.getByTestId("qc-source-title").textContent?.trim()).toBe("光合作用的光反应"));
        expect(screen.queryByRole("listbox", { name: "选择来源笔记" })).toBeNull();

        input = await openPicker();
        await fireEvent.keyDown(input, { key: "Escape" });
        await waitFor(() => expect(screen.queryByRole("listbox", { name: "选择来源笔记" })).toBeNull());
        await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId("qc-source-replace")));
    });
});
