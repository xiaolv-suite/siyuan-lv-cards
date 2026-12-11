import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import QuickCard from "../src/ui/quick-card.svelte";

const mocks = vi.hoisted(() => ({
    getRiffDecks: vi.fn(),
}));

vi.mock("../src/api/riff", () => ({
    getRiffDecks: mocks.getRiffDecks,
    createRiffDeck: vi.fn(),
}));

vi.mock("@/api/siyuan", async () => {
    const actual = await vi.importActual<typeof import("@/api/siyuan")>("@/api/siyuan");
    return { ...actual, searchDocs: vi.fn(async () => []) };
});

const i18n = {
    quickCardQ: "问题",
    quickCardA: "答案",
    quickCardCreate: "制卡",
    quickCardNeedDeck: "请选择或新建卡组",
    deckPickerTitle: "选择卡组",
    deckNewName: "新建卡组名称",
    quickCardTemplateLabel: "卡面表达",
    quickCardPreviewTitle: "卡面预览",
    quickCardPreviewFront: "回忆面",
    quickCardPreviewBack: "核对面",
    quickCardEditorLabel: "编辑卡片",
    quickCardSourceLabel: "来源笔记",
    quickCardSourceCurrent: "正在编辑",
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
};

function renderQuickCard(onCreate: ReturnType<typeof vi.fn>) {
    render(QuickCard, {
        i18n,
        onCreate,
        onClose: vi.fn(),
        embedded: true,
        activeDoc: null,
        initialDeckID: "deck-1",
        getV2State: () => null,
    });
}

async function fillQa(question: string, answer: string) {
    await fireEvent.input(await screen.findByRole("textbox", { name: "问题" }), { target: { value: question } });
    await fireEvent.input(screen.getByRole("textbox", { name: "答案" }), { target: { value: answer } });
    const picker = await screen.findByRole("combobox", { name: "选择卡组" });
    await waitFor(() => expect(picker.textContent).toContain("默认卡组"));
}

describe("quick-card 拆分/双向卡失败重试幂等", () => {
    beforeEach(() => {
        mocks.getRiffDecks.mockReset().mockResolvedValue([{ id: "deck-1", name: "默认卡组", size: 0 }]);
        Object.defineProperty(window, "siyuan", {
            configurable: true,
            value: { languages: { cancel: "取消" } },
        });
    });

    afterEach(cleanup);

    it("一键拆分第 2 张失败后重试，只补第 2 张，不重复第 1 张", async () => {
        const onCreate = vi.fn()
            .mockResolvedValueOnce({ docID: "doc-1", blockID: "b-1" })
            .mockRejectedValueOnce(new Error("boom"))
            .mockResolvedValueOnce({ docID: "doc-1", blockID: "b-2" });
        renderQuickCard(onCreate);
        await fillQa("什么是有丝分裂？什么是减数分裂？", "有丝分裂产生体细胞；减数分裂产生生殖细胞");

        const splitBtn = await screen.findByRole("button", { name: /一键拆分为 2 张原子卡入组/ });
        await fireEvent.click(splitBtn);
        expect(await screen.findByText("boom")).toBeTruthy();
        expect(onCreate).toHaveBeenCalledTimes(2);

        await fireEvent.click(splitBtn);
        await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(3));
        expect(onCreate.mock.calls[0][3]).toBe("什么是有丝分裂？");
        expect(onCreate.mock.calls[0][4]).toBe("有丝分裂产生体细胞");
        expect(onCreate.mock.calls[1][3]).toBe("什么是减数分裂？");
        expect(onCreate.mock.calls[1][4]).toBe("减数分裂产生生殖细胞");
        expect(onCreate.mock.calls[2][3]).toBe("什么是减数分裂？");
        expect(onCreate.mock.calls[2][4]).toBe("减数分裂产生生殖细胞");
    });

    it("双向卡第 2 张失败后重试，只补反向卡，不重复正向卡", async () => {
        const onCreate = vi.fn()
            .mockResolvedValueOnce({ docID: "doc-1", blockID: "b-forward" })
            .mockRejectedValueOnce(new Error("reverse failed"))
            .mockResolvedValueOnce({ docID: "doc-1", blockID: "b-reverse" });
        renderQuickCard(onCreate);
        await fillQa("线粒体的主要功能是什么？", "有氧呼吸的主要场所");
        await fireEvent.click(screen.getByRole("checkbox", { name: /生成双向卡片/ }));

        const createBtn = screen.getByRole("button", { name: /^制卡/ });
        await fireEvent.click(createBtn);
        expect(await screen.findByText("reverse failed")).toBeTruthy();
        expect(onCreate).toHaveBeenCalledTimes(2);

        await fireEvent.click(createBtn);
        await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(3));
        expect(onCreate.mock.calls[0][3]).toBe("线粒体的主要功能是什么？");
        expect(onCreate.mock.calls[0][4]).toBe("有氧呼吸的主要场所");
        expect(onCreate.mock.calls[1][3]).toBe("有氧呼吸的主要场所");
        expect(onCreate.mock.calls[1][4]).toBe("线粒体的主要功能是什么？");
        expect(onCreate.mock.calls[2][3]).toBe("有氧呼吸的主要场所");
        expect(onCreate.mock.calls[2][4]).toBe("线粒体的主要功能是什么？");
    });
});
