import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import LegacyExamManualDialog from "@/ui/legacy-exam-manual-dialog.svelte";
import type {
    LegacyManualPortalActions,
    LegacyManualPortalSnapshot,
    LegacyManualPreviewResult,
} from "@/core/legacy-exam-manual";

const item = {
    blockId: "blk-unmatched-ui",
    qid: "q-old-ui",
    stem: "【判断示例】题库里已删除的旧题摘要",
    fullStem: "【判断示例】题库里已删除的旧题摘要",
    optionsPrefill: ["甲", "乙"],
    oldTypeHint: "判断线索",
    reason: "未在考试题库中找到同题号或同题干的题目，保留为旧版降级卡",
    kept: false,
};

const snapshot: LegacyManualPortalSnapshot = {
    generatedAt: 1,
    summary: { repairable: 1, unmatched: 1, alreadyOk: 0 },
    sourceCount: 2,
    warnings: [],
    items: [item],
    keptCount: 0,
    manualBackupCount: 0,
    batchBackupCount: 0,
};

const preview: LegacyManualPreviewResult = {
    ok: true,
    item: {
        blockId: item.blockId,
        status: "repairable",
        matchBy: "qid",
        qid: "q-ui-source",
        beforeMarkdown: "【判断示例】旧题干 ==见题目解析==",
        beforeAttrs: {
            id: item.blockId,
            updated: "20261224000000",
            memo: "原备注",
            "custom-exam-card-qid": "q-old-ui",
        },
        afterMarkdown: "【判断示例】新题干",
        afterAttrs: {
            "custom-exam-type": "judge",
            "custom-exam-answer": "对",
            "custom-exam-legacy-repaired": "1",
        },
    },
    source: {
        blockId: "src-ui",
        qid: "q-ui-source",
        examType: "judge",
        stem: "题库新题干",
        options: [],
        answer: "对",
        analysis: "新解析",
    },
};

function makeActions(overrides: Partial<LegacyManualPortalActions> = {}): LegacyManualPortalActions {
    let kept = false;
    return {
        scan: vi.fn(async () => ({
            ...snapshot,
            items: [{ ...item, kept }],
            keptCount: kept ? 1 : 0,
        })),
        toggleKeep: vi.fn(async (_id, next) => {
            kept = next;
            return { ok: true, kept: next, keptCount: next ? 1 : 0 };
        }),
        searchSources: vi.fn(async () => ({
            ok: true,
            total: 1,
            truncated: false,
            sources: [{
                blockId: "src-ui",
                qid: "q-ui-source",
                examType: "judge",
                stem: "题库新题干",
                options: [],
                answer: "对",
                analysis: "新解析",
            }],
        })),
        preview: vi.fn(async () => preview),
        apply: vi.fn(async () => ({ ok: true, applied: true, backupId: "manual-ui", item: preview.item })),
        rollbackManual: vi.fn(async () => ({ ok: true, remaining: 0, removed: true })),
        rollbackBatch: vi.fn(async () => ({ ok: true })),
        batchRepair: vi.fn(async () => ({ ok: true, applied: 0 })),
        close: vi.fn(),
        ...overrides,
    };
}

afterEach(() => {
    cleanup();
});

describe("12.41 未匹配旧卡人工入口面板（Svelte 组件）", () => {
    it("列出 unmatched 旧卡（blockId/摘要/旧类型线索/原因），保留原样仅调本地标记并显示已保留", async () => {
        const actions = makeActions();
        render(LegacyExamManualDialog, { i18n: {}, focusBlockId: "", actions });

        await waitFor(() => expect(screen.getByText("blk-unmatched-ui")).toBeTruthy());
        expect(screen.getByText("【判断示例】题库里已删除的旧题摘要")).toBeTruthy();
        expect(screen.getByText("判断线索")).toBeTruthy();
        expect(screen.getByText("未在考试题库中找到同题号或同题干的题目，保留为旧版降级卡")).toBeTruthy();
        expect(screen.getByText("未匹配旧卡（1）")).toBeTruthy();
        expect(screen.getByText("重新扫描")).toBeTruthy();

        await fireEvent.click(screen.getByTestId("legacy-manual-keep-blk-unmatched-ui"));
        await waitFor(() => expect(actions.toggleKeep).toHaveBeenCalledWith("blk-unmatched-ui", true));
        await waitFor(() => expect(screen.getByText("已保留原样")).toBeTruthy());
        expect(screen.getByTestId("legacy-manual-keep-blk-unmatched-ui").textContent).toContain("撤销保留");
        expect(screen.getByText("已标记保留原样（仅本地标记，未写入笔记）")).toBeTruthy();

        await fireEvent.click(screen.getByTestId("legacy-manual-rescan"));
        await waitFor(() => expect((actions.scan as any).mock.calls.length).toBeGreaterThanOrEqual(2));
    });

    it("手动修正面板：搜索/选择题源→预检→确认写入时携带预检快照；切换手工填写可改题型/答案", async () => {
        const actions = makeActions();
        render(LegacyExamManualDialog, { i18n: {}, focusBlockId: "", actions });
        await waitFor(() => expect(screen.getByTestId("legacy-manual-fix-blk-unmatched-ui")).toBeTruthy());

        await fireEvent.click(screen.getByTestId("legacy-manual-fix-blk-unmatched-ui"));
        await waitFor(() => expect(actions.searchSources).toHaveBeenCalledWith("q-old-ui"));
        await waitFor(() => expect(screen.getByText("题库新题干")).toBeTruthy());

        await fireEvent.click(screen.getByText("题库新题干"));
        await waitFor(() => expect(screen.getByText(/已选题源/)).toBeTruthy());
        await fireEvent.click(screen.getByTestId("legacy-manual-preview-btn"));
        await waitFor(() => expect(actions.preview).toHaveBeenCalledWith({
            blockId: "blk-unmatched-ui",
            mode: "source",
            sourceBlockId: "src-ui",
        }));
        await waitFor(() => expect(screen.getByTestId("legacy-manual-preview-panel")).toBeTruthy());
        const previewPanel = within(screen.getByTestId("legacy-manual-preview-panel"));
        expect(previewPanel.getByText("修复预览")).toBeTruthy();
        expect(previewPanel.getByText(/旧题干/)).toBeTruthy();
        expect(previewPanel.getByText(/新题干/)).toBeTruthy();

        await fireEvent.click(screen.getByTestId("legacy-manual-apply-btn"));
        await waitFor(() => expect(actions.apply).toHaveBeenCalledWith({
            blockId: "blk-unmatched-ui",
            mode: "source",
            sourceBlockId: "src-ui",
            expectedBefore: {
                markdown: "【判断示例】旧题干 ==见题目解析==",
                attrs: {
                    id: "blk-unmatched-ui",
                    updated: "20261224000000",
                    memo: "原备注",
                    "custom-exam-card-qid": "q-old-ui",
                },
            },
        }));
        await waitFor(() => expect(screen.getByText(/独立备份已保存/)).toBeTruthy());

        // 重新选择卡片并切到手工填写模式，字段可编辑且走 manual 载荷
        await waitFor(() => expect(screen.getByTestId("legacy-manual-fix-blk-unmatched-ui")).toBeTruthy());
        await fireEvent.click(screen.getByTestId("legacy-manual-fix-blk-unmatched-ui"));
        await waitFor(() => expect(screen.getByText("手工填写题型/答案")).toBeTruthy());
        await fireEvent.click(screen.getByText("手工填写题型/答案"));
        expect((screen.getByTestId("legacy-manual-type") as HTMLSelectElement).value).toBe("judge");
        {
            const select = screen.getByTestId("legacy-manual-type") as HTMLSelectElement;
            const option = select.querySelector('option[value="fill"]') as HTMLOptionElement;
            option.selected = true;
            select.value = "fill";
            await fireEvent.change(select, { target: { value: "fill" } });
        }
        await waitFor(() => expect((screen.getByTestId("legacy-manual-type") as HTMLSelectElement).value).toBe("fill"));
        {
            const select = screen.getByTestId("legacy-manual-type") as HTMLSelectElement;
            const option = select.querySelector('option[value="judge"]') as HTMLOptionElement;
            option.selected = true;
            select.value = "judge";
            await fireEvent.change(select, { target: { value: "judge" } });
        }
        await waitFor(() => expect((screen.getByTestId("legacy-manual-type") as HTMLSelectElement).value).toBe("judge"));
        await fireEvent.input(screen.getByTestId("legacy-manual-answer"), { target: { value: "对" } });
        await fireEvent.click(screen.getByTestId("legacy-manual-preview-btn"));
        await waitFor(() => expect(actions.preview).toHaveBeenLastCalledWith({
            blockId: "blk-unmatched-ui",
            mode: "manual",
            manual: {
                examType: "judge",
                stem: "【判断示例】题库里已删除的旧题摘要",
                options: "甲\n乙",
                answer: "对",
                analysis: "",
            },
        }));
    });
});
