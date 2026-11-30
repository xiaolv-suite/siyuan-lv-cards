import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
    buildUnmakeCardAttributes,
    executeUnmakeCard,
    executeDeleteBlock,
    isCardActionBusy,
} from "../src/core/card-actions";
import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/svelte";
import ReviewActionModals from "../src/ui/review/ReviewActionModals.svelte";

/**
 * 20261117-03：复习界面增加“删卡（取消制卡）”与“删块（物理删除笔记块）”就地快捷操作
 * 1. 取消制卡：解定制卡属性，移出卡组并清空排期，原笔记正文 100% 完整保留；
 * 2. 物理删除原块：调用思源 /api/block/deleteBlock 物理删除原笔记块，附带危险二次确认。
 */

describe("review-unmake-and-delete 删卡与删块业务核心逻辑", () => {
    it("buildUnmakeCardAttributes 清空所有制卡与问答属性（全部设为 null 真删不留死键）", () => {
        const attrs = buildUnmakeCardAttributes();
        expect(attrs["custom-riff-decks"]).toBeNull();
        expect(attrs["custom-riff-title"]).toBeNull();
        expect(attrs["custom-riff-answer"]).toBeNull();
        expect(attrs["custom-riff-occlusion"]).toBeNull();
        expect(attrs["custom-lv-question"]).toBeNull();
        expect(attrs["custom-card-title"]).toBeNull();
        expect(attrs["custom-card-answer"]).toBeNull();
        expect(attrs["custom-lv-card-type"]).toBeNull();
        expect(attrs["custom-lv-starred"]).toBeNull();
        expect(attrs["custom-lv-dismissed"]).toBeNull();
        expect(attrs["custom-lv-error-reason"]).toBeNull();
        expect(attrs["custom-exam-type"]).toBeNull();
        expect(attrs["custom-exam-answer"]).toBeNull();
        expect(attrs["custom-exam-analysis"]).toBeNull();
    });

    it("executeUnmakeCard 移出卡组、解定制卡属性并刷新到期缓存", async () => {
        const removeFromDeck = vi.fn().mockResolvedValue(undefined);
        const setBlockAttrs = vi.fn().mockResolvedValue(undefined);
        const invalidateCache = vi.fn();

        const res = await executeUnmakeCard("block-123", {
            removeFromDeck,
            setBlockAttrs,
            invalidateCache,
        });

        expect(res.success).toBe(true);
        expect(res.action).toBe("unmake");
        expect(removeFromDeck).toHaveBeenCalledWith("block-123");
        expect(setBlockAttrs).toHaveBeenCalledWith(
            "block-123",
            expect.objectContaining({ "custom-riff-decks": null, "custom-riff-title": null })
        );
        expect(invalidateCache).toHaveBeenCalled();
    });

    it("executeDeleteBlock 调用 deleteBlock、尝试清理卡组并刷新到期缓存", async () => {
        const deleteBlock = vi.fn().mockResolvedValue(true);
        const removeFromDeck = vi.fn().mockResolvedValue(undefined);
        const invalidateCache = vi.fn();

        const res = await executeDeleteBlock("block-456", {
            deleteBlock,
            removeFromDeck,
            invalidateCache,
        });

        expect(res.success).toBe(true);
        expect(res.action).toBe("delete");
        expect(deleteBlock).toHaveBeenCalledWith("block-456");
        expect(removeFromDeck).toHaveBeenCalledWith("block-456");
        expect(invalidateCache).toHaveBeenCalled();
    });

    it("isCardActionBusy 正确识别 retireBusy 与 deleteBusy 忙碌态", () => {
        expect(isCardActionBusy(false, false, false, false, false)).toBe(false);
        expect(isCardActionBusy(false, false, false, true, false)).toBe(true);
        expect(isCardActionBusy(false, false, false, false, true)).toBe(true);
    });
});

describe("ReviewActionModals 删卡与删块 UI 交互与二次确认", () => {
    afterEach(() => {
        cleanup();
        vi.restoreAllMocks();
    });

    const mockT = {
        review: {
            retireCardTitle: "卡片处置与移出",
            suspendToday: "今天不学",
        },
        common: {
            cancel: "取消",
        },
    };

    it("在处置模态中提供取消制卡与物理删块选项", async () => {
        const onUnmakeCard = vi.fn();
        const onConfirmDeleteBlock = vi.fn();
        const onCloseRetireModal = vi.fn();

        render(ReviewActionModals, {
            props: {
                t: mockT,
                showRetireModal: true,
                onCloseRetireModal,
                onUnmakeCard,
                onConfirmDeleteBlock,
                onClosePause: vi.fn(),
                onConfirmPause: vi.fn(),
                onCloseSessionOptions: vi.fn(),
                onApplySessionOptions: vi.fn(),
                onCloseMemoEditor: vi.fn(),
                onSaveMemo: vi.fn(),
                onConfirmRetire: vi.fn(),
                onCloseZoomedImage: vi.fn(),
            },
        });

        expect(screen.getByText("取消制卡（清空排期进度）")).toBeTruthy();
        expect(screen.getByText("删除原笔记块（物理删除）")).toBeTruthy();
        expect(screen.getByText("高危不可逆")).toBeTruthy();

        // 点击取消制卡
        const unmakeBtn = screen.getByRole("button", { name: "取消制卡" });
        await fireEvent.click(unmakeBtn);
        expect(onUnmakeCard).toHaveBeenCalled();

        // 初始状态下不展示二次确认警告框
        expect(screen.queryByText(/确定物理删除原笔记块/)).toBeNull();

        // 点击“物理删块…”展开内联二次确认警告框
        const deleteBtn = screen.getByRole("button", { name: "物理删块…" });
        await fireEvent.click(deleteBtn);
        expect(screen.getByText(/确定物理删除原笔记块/)).toBeTruthy();
        expect(screen.getByText("永久删除思源笔记中的原笔记块与全部正文")).toBeTruthy();

        // 点击二次确认框中的“确认永久删除原块”
        const finalConfirmBtn = screen.getByRole("button", { name: "确认永久删除原块" });
        await fireEvent.click(finalConfirmBtn);
        expect(onConfirmDeleteBlock).toHaveBeenCalled();
    });

    it("showDeleteModal 独立弹窗展示危险警示与二次确认", async () => {
        const onConfirmDeleteBlock = vi.fn();
        const onCloseDeleteModal = vi.fn();

        render(ReviewActionModals, {
            props: {
                t: mockT,
                showDeleteModal: true,
                onCloseDeleteModal,
                onConfirmDeleteBlock,
                onClosePause: vi.fn(),
                onConfirmPause: vi.fn(),
                onCloseSessionOptions: vi.fn(),
                onApplySessionOptions: vi.fn(),
                onCloseMemoEditor: vi.fn(),
                onSaveMemo: vi.fn(),
                onCloseRetireModal: vi.fn(),
                onConfirmRetire: vi.fn(),
                onCloseZoomedImage: vi.fn(),
            },
        });

        const dialog = screen.getByRole("dialog", { name: "物理删除原笔记块" });
        expect(dialog.textContent).toContain("⚠️ 物理删除原笔记块确认");
        expect(dialog.textContent).toContain("该笔记块及其正文内容将在思源中被直接删除");

        // 点击取消
        await fireEvent.click(screen.getByRole("button", { name: "取消（保留原块）" }));
        expect(onCloseDeleteModal).toHaveBeenCalled();

        // 点击确认永久删除
        await fireEvent.click(screen.getByRole("button", { name: "确认永久删除原块" }));
        expect(onConfirmDeleteBlock).toHaveBeenCalled();
    });
});
