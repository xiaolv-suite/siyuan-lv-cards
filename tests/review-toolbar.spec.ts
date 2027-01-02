import { afterEach, describe, expect, it, vi } from "vitest";
import { render, fireEvent, cleanup } from "@testing-library/svelte";
import ReviewToolbar from "@/ui/review/ReviewToolbar.svelte";

describe("ReviewToolbar 复习顶栏与更多命令气泡组件", () => {
    afterEach(() => {
        cleanup();
    });

    const mockT = {
        review: {
            scopeTitle: "复习范围",
            scopeAll: "全部卡片",
            scopeNew: "仅新卡",
            scopeOld: "仅旧卡",
            purposeTitle: "会话目的",
            purposeFormal: "正式复习",
            purposeInformal: "随性自测",
            fontScaleTitle: "调整卡面字号",
            prefsTitle: "本场偏好",
            tbPrefs: "本场偏好",
            tbMarkIssue: "标记疑问",
            issueChip: "待修",
            issueMarked: "已标记疑问",
            pauseTitle: "暂停",
            tbPause: "暂停本场",
            undoTitle: "撤销",
            tbUndo: "撤销",
            skip: "跳过",
            tbEdit: "编辑",
            tbMore: "更多",
            tbMoreDesc: "更多动作",
            openInEditor: "在编辑器中打开",
            helpTitle: "快捷键帮助",
            tbHelp: "快捷键帮助",
            retireCard: "移出复习…",
        },
        dashboard: {
            decks: "卡组",
        },
        purpose: {
            review: { name: "复习", end: "完成" },
        },
    };

    it("阶段 B 精简顶栏：常驻范围摘要胶囊与撤销、跳过、编辑、星标、更多 5 个高频按钮", async () => {
        const onOpenInEditor = vi.fn();
        const { getByText, getByTitle } = render(ReviewToolbar, {
            props: {
                scopeKey: "all",
                purpose: "review" as any,
                decks: [],
                notebooks: [],
                current: { cardID: "c1", blockID: "b1" },
                t: mockT,
                onScopeChange: vi.fn(),
                onAdjustFontScale: vi.fn(),
                onToggleStar: vi.fn(),
                onToggleMarkIssue: vi.fn(),
                onPause: vi.fn(),
                onUndo: vi.fn(),
                onSkip: vi.fn(),
                onToggleContext: vi.fn(),
                onTogglePrefs: vi.fn(),
                onTogglePeek: vi.fn(),
                onOpenInEditor,
                onRefreshCard: vi.fn(),
                onOpenMemoEditor: vi.fn(),
                onOpenRetireModal: vi.fn(),
                onOpenHelp: vi.fn(),
            },
        });

        expect(getByText("全部卡片")).toBeTruthy();
        expect(getByText("撤销")).toBeTruthy();
        expect(getByText("跳过")).toBeTruthy();
        const editBtn = getByTitle("在编辑器中打开 (E)");
        expect(editBtn.getAttribute("aria-keyshortcuts")).toBe("e");
        await fireEvent.click(editBtn);
        expect(onOpenInEditor).toHaveBeenCalledOnce();
    });

    it("点击跳过按钮触发 onSkip 回调", async () => {
        const onSkip = vi.fn();
        const { getByText } = render(ReviewToolbar, {
            props: {
                scopeKey: "all",
                current: { cardID: "c1" },
                t: mockT,
                onAdjustFontScale: vi.fn(),
                onToggleStar: vi.fn(),
                onToggleMarkIssue: vi.fn(),
                onPause: vi.fn(),
                onUndo: vi.fn(),
                onSkip,
                onToggleContext: vi.fn(),
                onTogglePrefs: vi.fn(),
                onTogglePeek: vi.fn(),
                onOpenInEditor: vi.fn(),
                onRefreshCard: vi.fn(),
                onOpenMemoEditor: vi.fn(),
                onOpenRetireModal: vi.fn(),
                onOpenHelp: vi.fn(),
            },
        });

        const skipBtn = getByText("跳过");
        await fireEvent.click(skipBtn);
        expect(onSkip).toHaveBeenCalled();
    });

    it("点击更多动作展开折叠菜单，包含本场偏好、暂停、移出复习、标记疑问与字号调整", async () => {
        const onPause = vi.fn();
        const onOpenRetireModal = vi.fn();
        const { getByText, getByTitle } = render(ReviewToolbar, {
            props: {
                scopeKey: "all",
                current: { cardID: "c1" },
                t: mockT,
                onAdjustFontScale: vi.fn(),
                onToggleStar: vi.fn(),
                onToggleMarkIssue: vi.fn(),
                onPause,
                onUndo: vi.fn(),
                onSkip: vi.fn(),
                onToggleContext: vi.fn(),
                onTogglePrefs: vi.fn(),
                onTogglePeek: vi.fn(),
                onOpenInEditor: vi.fn(),
                onRefreshCard: vi.fn(),
                onOpenMemoEditor: vi.fn(),
                onOpenRetireModal,
                onOpenHelp: vi.fn(),
            },
        });

        await fireEvent.click(getByText(/更多/));
        expect(getByTitle("缩小卡面字号")).toBeTruthy();
        expect(getByTitle("放大卡面字号")).toBeTruthy();
        expect(getByText("移出复习…")).toBeTruthy();

        await fireEvent.click(getByTitle("暂停"));
        expect(onPause).toHaveBeenCalledOnce();
    });

    it("顶栏移除常驻突击按钮，突击快刷收进更多菜单且保留回调与突击状态渲染", async () => {
        const onOpenCramModal = vi.fn();
        const { getByTestId, queryByTestId, getByRole, rerender } = render(ReviewToolbar, {
            props: {
                scopeKey: "all",
                current: { cardID: "c1" },
                t: mockT,
                isCramMode: false,
                onOpenCramModal,
                onAdjustFontScale: vi.fn(),
                onToggleStar: vi.fn(),
                onToggleMarkIssue: vi.fn(),
                onPause: vi.fn(),
                onUndo: vi.fn(),
                onSkip: vi.fn(),
                onToggleContext: vi.fn(),
                onTogglePrefs: vi.fn(),
                onTogglePeek: vi.fn(),
                onOpenInEditor: vi.fn(),
                onRefreshCard: vi.fn(),
                onOpenMemoEditor: vi.fn(),
                onOpenRetireModal: vi.fn(),
                onOpenHelp: vi.fn(),
            },
        });

        // T-P0-06：顶栏不再常驻突击按钮，避免与「上限一键进 Cram」重复
        expect(queryByTestId("review-tb-cram-btn")).toBeNull();

        await fireEvent.click(getByRole("button", { name: /更多/ }));
        const cramBtn = getByTestId("review-menu-cram-btn");
        expect(cramBtn).toBeTruthy();
        expect(cramBtn.textContent).toContain("考前突击快刷");
        expect(cramBtn.textContent).not.toContain("⚡");

        await fireEvent.click(cramBtn);
        expect(onOpenCramModal).toHaveBeenCalledOnce();

        // 重新渲染为 isCramMode: true：菜单项高亮且显示突击中
        rerender({ isCramMode: true });
        await fireEvent.click(getByRole("button", { name: /更多/ }));
        const cramBtnActive = getByTestId("review-menu-cram-btn");
        expect(cramBtnActive.classList.contains("lv-active")).toBe(true);
        expect(cramBtnActive.textContent).toContain("突击快刷中");
    });

    it("更多菜单「调整所属卡组」展开卡组列表：当前卡组禁用并标注当前，选择目标卡组触发 onMoveToDeck", async () => {
        const onMoveToDeck = vi.fn();
        const { getByTestId, getByText } = render(ReviewToolbar, {
            props: {
                scopeKey: "all",
                purpose: "review" as any,
                decks: [
                    { id: "deck-1", name: "默认牌组" },
                    { id: "deck-2", name: "目标牌组" },
                ],
                current: { cardID: "c1", deckID: "deck-1" },
                t: mockT,
                onMoveToDeck,
                onAdjustFontScale: vi.fn(),
                onToggleStar: vi.fn(),
                onToggleMarkIssue: vi.fn(),
                onPause: vi.fn(),
                onUndo: vi.fn(),
                onSkip: vi.fn(),
                onToggleContext: vi.fn(),
                onTogglePrefs: vi.fn(),
                onTogglePeek: vi.fn(),
                onOpenInEditor: vi.fn(),
                onRefreshCard: vi.fn(),
                onOpenMemoEditor: vi.fn(),
                onOpenRetireModal: vi.fn(),
                onOpenHelp: vi.fn(),
            },
        });

        await fireEvent.click(getByText(/更多/));
        await fireEvent.click(getByTestId("review-menu-adjust-deck-btn"));
        const currentOpt = getByTestId("review-deck-option-deck-1") as HTMLButtonElement;
        expect(currentOpt.disabled).toBe(true);
        expect(currentOpt.textContent).toContain("当前");

        const targetOpt = getByTestId("review-deck-option-deck-2") as HTMLButtonElement;
        expect(targetOpt.disabled).toBe(false);
        await fireEvent.click(targetOpt);
        expect(onMoveToDeck).toHaveBeenCalledWith("deck-2");
    });

    it("canReverseRecall 为 false 时，更多菜单隐藏「翻转问答自测 (R)」入口", async () => {
        const { getByText, queryByTitle } = render(ReviewToolbar, {
            props: {
                scopeKey: "all",
                current: { cardID: "c1" },
                t: mockT,
                canReverseRecall: false,
                onAdjustFontScale: vi.fn(),
                onToggleStar: vi.fn(),
                onToggleMarkIssue: vi.fn(),
                onPause: vi.fn(),
                onUndo: vi.fn(),
                onSkip: vi.fn(),
                onToggleContext: vi.fn(),
                onTogglePrefs: vi.fn(),
                onTogglePeek: vi.fn(),
                onOpenInEditor: vi.fn(),
                onRefreshCard: vi.fn(),
                onOpenMemoEditor: vi.fn(),
                onOpenRetireModal: vi.fn(),
                onOpenHelp: vi.fn(),
            },
        });

        await fireEvent.click(getByText(/更多/));
        expect(queryByTitle(/翻转问答自测/)).toBeNull();
    });
});
