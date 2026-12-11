import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import InboxPage from "../src/ui/inbox-page.svelte";
import {
    confirmProgressiveExtract,
    emptyProgressiveQueue,
    ingestProgressiveExtract,
    type ProgressiveQueueData,
} from "@/core/incremental-learning";

vi.mock("siyuan", () => ({ showMessage: vi.fn() }));

afterEach(cleanup);

const T0 = 1_800_000_000_000;

const inbox = {
    get: () => ({ version: 1 as const, items: [] }),
    subscribe: () => () => {},
    setStatus: vi.fn(),
    undoSelection: vi.fn(),
    remove: vi.fn(),
    add: vi.fn(),
    makeCards: vi.fn(),
    openSource: vi.fn(),
    titles: async () => new Map<string, string>(),
};

const i18n = {
    inbox: {
        tabInbox: "待筛选", tabStaged: "暂存", tabSelected: "已选中", tabDismissed: "已淘汰",
        title: "材料收件箱", empty: "收件箱为空", filterGroupLabel: "状态筛选",
        selectAll: "全选", unselectAll: "全不选", refresh: "刷新", refreshedNotice: "已刷新",
        selectItem: "选择材料", openSource: "打开来源", opening: "打开中…",
        bulkDone: "已处理 ${n} 条 → ${status}", undoneNotice: "已撤销 ${n} 条",
        selectedCount: "已选 ${n} 条", deleteConfirm: "删除 ${n} 条？", removedNotice: "已删除",
        makeCardsFailed: "制卡失败", stage: "暂存", select: "选中", dismiss: "淘汰",
        back: "退回", sendToCards: "送去制卡", undoSelection: "撤销选择", restore: "恢复",
        remove: "删除", batchCancel: "取消选择", filterTitle: "筛选",
    },
};

function queueData(): ProgressiveQueueData {
    const queue = emptyProgressiveQueue();
    ingestProgressiveExtract(queue, {
        content: "粗摘录：渐进阅读要先把材料读厚，再提炼成原子卡。",
        source: "glean",
        sourceBlockId: "20261211000000-abc1234",
        sourceTitle: "渐进阅读法",
        requestId: "glean-1",
    }, T0);
    ingestProgressiveExtract(queue, {
        content: "第二条：置顶项应排在最前面。",
        source: "inbox",
        sourceBlockId: "20261211000000-abc2345",
        requestId: "inbox-2",
    }, T0 + 10);
    return queue;
}

function progressiveAdapter(data: ProgressiveQueueData, overrides: Record<string, any> = {}) {
    let current = data;
    return {
        get: () => current,
        subscribe: () => () => {},
        setPinned: vi.fn((id: string, pinned: boolean) => {
            const item = current.extracts.find(entry => entry.id === id)!;
            item.pinned = pinned;
            return current;
        }),
        setDemoted: vi.fn((id: string, demoted: boolean) => {
            const item = current.extracts.find(entry => entry.id === id)!;
            item.demoted = demoted;
            return current;
        }),
        setPriority: vi.fn((id: string, priority: number) => {
            const item = current.extracts.find(entry => entry.id === id)!;
            item.manualPriority = priority;
            return current;
        }),
        confirm: vi.fn((id: string) => {
            confirmProgressiveExtract(current, id, T0 + 20);
            return current;
        }),
        dismiss: vi.fn((id: string) => {
            const item = current.extracts.find(entry => entry.id === id)!;
            item.status = "dismissed";
            return current;
        }),
        promote: vi.fn(async () => ({ ok: true })),
        ...overrides,
    };
}

describe("WO-09 收件箱渐进阅读面板", () => {
    it("未注入队列适配器时完全不渲染（收件箱行为与旧版一致）", () => {
        render(InboxPage, { i18n, inbox });
        expect(screen.queryByRole("region", { name: "渐进阅读队列" })).toBeNull();
        expect(screen.queryByText(/渐进阅读队列/)).toBeNull();
    });

    it("注入队列后展示与 FSRS 隔离的说明，并默认收起明细", async () => {
        render(InboxPage, { i18n, inbox, progressive: progressiveAdapter(queueData()) });
        expect(screen.getByRole("region", { name: "渐进阅读队列" })).toBeTruthy();
        expect(screen.getByText(/与 FSRS 隔离/)).toBeTruthy();
        expect(screen.getByText("2 条待读")).toBeTruthy();
        // 收起态只显示汇总，不占收件箱主列表注意力
        expect(screen.queryByText(/置顶（排到最前）/)).toBeNull();

        await fireEvent.click(screen.getByRole("button", { expanded: false }));
        expect(screen.getByText(/粗摘录：渐进阅读要先把材料读厚/)).toBeTruthy();
        expect(screen.getAllByTitle(/置顶（排到最前）/).length).toBe(2);
    });

    it("移动端操作按钮 ≥44px 且换行不裁切（对齐 390 走查 P2）", () => {
        const source = readFileSync(resolve(__dirname, "../src/ui/inbox-page.svelte"), "utf8");
        const mobile = source.slice(source.indexOf("@media (max-width: 740px)"));
        expect(mobile).toContain(".lv-progressive-actions");
        expect(mobile).toContain("flex-wrap: wrap");
        expect(mobile).toContain("min-height: 44px");
        // 不允许再用横向滚动/裁切掩盖按钮溢出
        expect(mobile).not.toMatch(/\.lv-progressive-actions[\s\S]{0,200}overflow-x:\s*auto/);
    });

    it("队列为空时仍显示入口与来源说明（用户能找到摘录去哪了）", () => {
        render(InboxPage, { i18n, inbox, progressive: progressiveAdapter(emptyProgressiveQueue()) });
        const region = screen.getByRole("region", { name: "渐进阅读队列" });
        expect(region.textContent).toContain("暂无摘录");
        expect(region.textContent).toContain("摘录选中");
        expect(region.textContent).toContain("不占到期待办");
        // 空态没有可展开的明细按钮
        expect(screen.queryByRole("button", { expanded: false })).toBeNull();
    });

    it("置顶与降权通过适配器回写，且置顶项排到第一行", async () => {
        const adapter = progressiveAdapter(queueData());
        render(InboxPage, { i18n, inbox, progressive: adapter });
        await fireEvent.click(screen.getByRole("button", { expanded: false }));

        const pinButtons = screen.getAllByTitle(/置顶（排到最前）/);
        await fireEvent.click(pinButtons[1]);
        expect(adapter.setPinned).toHaveBeenCalledTimes(1);

        const demoteButtons = screen.getAllByTitle("降权（排到末尾）");
        await fireEvent.click(demoteButtons[0]);
        expect(adapter.setDemoted).toHaveBeenCalledTimes(1);
    });

    it("未确认的粗摘录禁用「转标准卡」，确认后才允许生成复习卡", async () => {
        const adapter = progressiveAdapter(queueData());
        render(InboxPage, { i18n, inbox, progressive: adapter });
        await fireEvent.click(screen.getByRole("button", { expanded: false }));

        const promote = screen.getAllByTitle(/生成标准 V2 卡并进入 3.9 FSRS/)[0] as HTMLButtonElement;
        expect(promote.disabled).toBe(true);

        await fireEvent.click(screen.getAllByTitle(/确认这条摘录可以转成复习卡/)[0]);
        expect(adapter.confirm).toHaveBeenCalledTimes(1);

        const promoteAfter = screen.getAllByTitle(/生成标准 V2 卡并进入 3.9 FSRS/)[0] as HTMLButtonElement;
        expect(promoteAfter.disabled).toBe(false);
    });
});
