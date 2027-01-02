import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import ExamPage from "../src/ui/exam-page.svelte";

vi.mock("../src/ui/kit/lvConfirm", () => ({
    lvConfirm: vi.fn(async (args: { content: string }) => window.confirm(args.content)),
}));

const { getRiffDecks, getNotebooks, getRiffCards, getNotebookRiffCards, batchSetRiffCardsDueTime } = vi.hoisted(() => ({
    getRiffDecks: vi.fn(),
    getNotebooks: vi.fn(),
    getRiffCards: vi.fn(),
    getNotebookRiffCards: vi.fn(),
    batchSetRiffCardsDueTime: vi.fn(),
}));
vi.mock("../src/api/riff", () => ({ getRiffDecks, getRiffCards, getNotebookRiffCards, batchSetRiffCardsDueTime }));
vi.mock("../src/api/siyuan", () => ({ getNotebooks }));

const t = {
    dashboard: { refresh: "重试" },
    review: { scopeNotebooks: "笔记本" },
    exam: {
        title: "考试冲刺", pageSub: "每日建议", newPlan: "新建考试计划", scopeAll: "全部范围",
        needName: "请填写计划名称", needDate: "请选择考试日期", untitled: "未命名计划", planName: "计划名称",
        examDateLabel: "考试日期", scopeLabel: "范围", totalCardsLabel: "总卡量", totalCardsHint: "可选",
        cramDaysLabel: "考前天数", editPlan: "编辑考试计划", delete: "删除", emptyHint: "暂无计划",
        loadFailed: "加载失败", cramOn: "冲刺", daysLeft: "剩 ${n} 天", passed: "已过", startToday: "开始今日",
        resume: "恢复", edit: "编辑", report: "报告", writeDoc: "写入", archive: "归档", pause: "暂停", enable: "启用",
        dailyTarget: "每日", cardsUnit: "张", pace: "进度", adviceExpired: "已结束", adviceCapacityUnknown: "未知 ${observed}",
        adviceToday: "今日 ${n}", adviceBehind: "落后 ${n}", adviceOverCap: "需 ${n}", advicePreview: "参考",
    },
};

function ymd(offsetDays: number): string {
    const d = new Date();
    d.setHours(12, 0, 0, 0);
    d.setDate(d.getDate() + offsetDays);
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
function compact(offsetDays: number): string {
    return `${ymd(offsetDays).replace(/-/g, "")}000000`;
}

const makePlan = (extra: Record<string, unknown> = {}) => ({
    id: "p-sprint", name: "期末冲刺", examDate: ymd(5),
    scopeKind: "all" as const, scopeId: "", scopeName: "全部范围",
    cramDays: 7, enabled: true, createdAt: Date.now() - 86400000, ...extra,
});

const base = (plans: any[], extra: Record<string, unknown> = {}) => ({
    i18n: t,
    plans: { version: 1 as const, plans },
    onSavePlan: vi.fn(async () => ({ version: 1 as const, plans })),
    onDeletePlan: vi.fn(async () => ({ version: 1 as const, plans: [] })),
    onReviewScope: vi.fn(), onReport: vi.fn(),
    onWriteReport: vi.fn(async () => undefined), onError: vi.fn(),
    getRevlog: () => ({ entries: [] }), getDailyCap: () => 20,
    ...extra,
});

describe("T-P2-11 exam-page 考前冲刺压缩排期提示", () => {
    beforeEach(() => {
        getRiffDecks.mockReset().mockResolvedValue([]);
        getNotebooks.mockReset().mockResolvedValue([]);
        getRiffCards.mockReset().mockResolvedValue({ pageCount: 1, total: 0, blocks: [] });
        getNotebookRiffCards.mockReset().mockResolvedValue({ pageCount: 1, total: 0, blocks: [] });
        batchSetRiffCardsDueTime.mockReset().mockResolvedValue(null);
        Object.defineProperty(window, "siyuan", { configurable: true, value: { languages: { cancel: "取消", confirm: "确定" } } });
        Object.defineProperty(window, "confirm", { configurable: true, value: vi.fn(() => true) });
    });
    afterEach(cleanup);

    it("剩余 ≤30 天自动提示，可「暂不」收起；31 天/停用计划不提示", async () => {
        render(ExamPage, base([
            makePlan({ id: "near", name: "近考", examDate: ymd(5) }),
            makePlan({ id: "far", name: "远考", examDate: ymd(31) }),
            makePlan({ id: "off", name: "停用", examDate: ymd(5), enabled: false }),
        ]));
        await waitFor(() => expect(screen.getAllByTestId("exam-sprint-prompt").length).toBe(1));
        const prompt = screen.getByTestId("exam-sprint-prompt");
        expect(prompt.textContent).toContain("距考试还剩 5 天：开启考前冲刺压缩排期？");
        expect(prompt.textContent).toContain("至少复习 2 轮");
        expect(screen.getByTestId("exam-sprint-start").textContent).toContain("开启压缩排期");

        await fireEvent.click(screen.getByTestId("exam-sprint-dismiss"));
        await waitFor(() => expect(screen.queryByTestId("exam-sprint-prompt")).toBeNull());
    });

    it("确认后把超考期卡片压回考前：首轮考前 + 保留考前卡；取消则不写入", async () => {
        const plan = makePlan();
        getRiffCards.mockResolvedValue({
            pageCount: 1,
            total: 3,
            blocks: [
                { id: "b-before", riffCard: { cardID: "c-before", due: compact(2) } },
                { id: "b-after1", riffCard: { cardID: "c-after1", due: compact(12) } },
                { id: "b-after2", riffCard: { cardID: "c-after2", due: compact(15) } },
            ],
        });
        render(ExamPage, base([plan]));
        await waitFor(() => expect(screen.getByTestId("exam-sprint-start")).toBeTruthy());
        (window.confirm as ReturnType<typeof vi.fn>).mockClear();
        await fireEvent.click(screen.getByTestId("exam-sprint-start"));
        await waitFor(() => expect(batchSetRiffCardsDueTime).toHaveBeenCalledTimes(1));
        expect(window.confirm).toHaveBeenCalledOnce();
        expect(window.confirm.mock.calls[0][0]).toContain("2 张到期日在考试日之后");
        expect(window.confirm.mock.calls[0][0]).toContain("2 轮");
        const payload = batchSetRiffCardsDueTime.mock.calls[0][0] as Array<{ id: string; due: string }>;
        expect(payload.map((x) => x.id).sort()).toEqual(["c-after1", "c-after2"]);
        for (const item of payload) {
            expect(item.due < compact(5)).toBe(true); // 压回考试日 00:00 之前
        }
        await waitFor(() => {
            const note = screen.getByTestId("exam-sprint-note");
            expect(note.textContent).toContain("已把 2 张超考期卡片压回考前");
            expect(note.textContent).toContain("2 轮");
        });

        // 取消：不写入
        cleanup();
        batchSetRiffCardsDueTime.mockClear();
        (window.confirm as ReturnType<typeof vi.fn>).mockReturnValueOnce(false);
        render(ExamPage, base([plan]));
        await waitFor(() => expect(screen.getByTestId("exam-sprint-start")).toBeTruthy());
        await fireEvent.click(screen.getByTestId("exam-sprint-start"));
        await waitFor(() => {
            const cancelled = screen.getByTestId("exam-sprint-note");
            expect(cancelled.textContent).toContain("已取消，未修改任何到期日");
        });
        expect(batchSetRiffCardsDueTime).not.toHaveBeenCalled();
    });

    it("没有超考期卡片 → 如实提示无需压缩，不弹确认不写入", async () => {
        getRiffCards.mockResolvedValue({
            pageCount: 1,
            total: 1,
            blocks: [{ id: "b1", riffCard: { cardID: "c1", due: compact(2) } }],
        });
        render(ExamPage, base([makePlan()]));
        await waitFor(() => expect(screen.getByTestId("exam-sprint-start")).toBeTruthy());
        (window.confirm as ReturnType<typeof vi.fn>).mockClear();
        await fireEvent.click(screen.getByTestId("exam-sprint-start"));
        await waitFor(() => {
            expect(screen.getByTestId("exam-sprint-note").textContent).toContain("没有到期日落在考试日之后的卡片");
        });
        expect(window.confirm).not.toHaveBeenCalled();
        expect(batchSetRiffCardsDueTime).not.toHaveBeenCalled();
    });

    it("写入失败如实提示并保留原到期日", async () => {
        getRiffCards.mockResolvedValue({
            pageCount: 1,
            total: 1,
            blocks: [{ id: "b-after", riffCard: { cardID: "c-after", due: compact(9) } }],
        });
        batchSetRiffCardsDueTime.mockRejectedValueOnce(new Error("内核拒绝"));
        const onError = vi.fn();
        render(ExamPage, base([makePlan()], { onError }));
        await waitFor(() => expect(screen.getByTestId("exam-sprint-start")).toBeTruthy());
        await fireEvent.click(screen.getByTestId("exam-sprint-start"));
        await waitFor(() => {
            expect(screen.getByTestId("exam-sprint-note").textContent).toContain("均未能改期");
        });
    });
});
