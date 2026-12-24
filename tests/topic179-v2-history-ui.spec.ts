/**
 * 12.41 Phase 3 · 来源历史/恢复 UI 行为回归（SourceHistoryPanel）：
 * Legacy 0 请求降级、正常查看/选择/取消确认/确认恢复、409 冲突提示且不重试、500 失败后重试复用同一 operationID。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import * as siyuanMod from "siyuan";
import SourceHistoryPanel from "../src/ui/source-history-panel.svelte";
import zh from "../public/i18n/zh-CN.json";

type Captured = { url: string; payload: any };
const BLOCK = "20261201000001-quick01";

function installKernelMock(captured: Captured[], opts: {
    restore?: (payload: any, attempt: number) => any;
    currentRevision?: { value: string };
} = {}) {
    const state = opts.currentRevision ?? { value: "rev-current" };
    let restoreAttempt = 0;
    let restoreCalls = 0;
    vi.spyOn(siyuanMod, "fetchSyncPost").mockImplementation(async (url: string, payload?: any) => {
        captured.push({ url, payload });
        if (url === "/api/flashcard/queryCards") {
            return {
                code: 0,
                data: {
                    total: 1,
                    cards: [{
                        card: { id: "c-1", sourceID: "src-1" },
                        sourceType: "block",
                        sourceBlockID: BLOCK,
                        reviewSetIDs: ["rs-1"],
                        reviewState: { cardID: "c-1", state: "review", due: Date.now(), stateRevisionID: "state-rev-1" },
                    }],
                },
            } as any;
        }
        if (url === "/api/flashcard/getEntity") {
            return { code: 0, data: { found: true, revision: { entityID: "src-1", entityType: "cardSource", revisionID: state.value } } } as any;
        }
        if (url === "/api/flashcard/getSourceHistory") {
            return {
                code: 0,
                data: {
                    currentRevisionID: state.value,
                    total: 2,
                    hasMore: false,
                    revisions: [
                        { revisionID: state.value, updatedAt: 1_800_000_000_000, sourceType: "block", payload: { preview: "当前版本预览" } },
                        { revisionID: "rev-old", updatedAt: 1_799_999_000_000, sourceType: "block", payload: { preview: "历史版本预览内容" } },
                    ],
                },
            } as any;
        }
        if (url === "/api/flashcard/restoreSourceHistory") {
            restoreCalls += 1;
            restoreAttempt += 1;
            if (opts.restore) return opts.restore(payload, restoreAttempt) as any;
            state.value = "rev-restored";
            return { code: 0, data: { revision: { revisionID: "rev-restored" } } } as any;
        }
        return { code: 0, data: {} } as any;
    });
    return { restoreCalls: () => restoreCalls, state };
}

beforeEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = "";
});

afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    document.body.innerHTML = "";
});

async function openHistory(): Promise<void> {
    await fireEvent.click(screen.getByRole("button", { name: "查看来源历史" }));
    await screen.findByText("历史版本预览内容");
}

async function selectOldAndOpenConfirm(): Promise<void> {
    const selectBtns = screen.getAllByRole("button", { name: "选择" });
    // 当前版本按钮禁用，历史版本（旧）按钮可点
    await fireEvent.click(selectBtns[selectBtns.length - 1]);
    const restoreBtn = await screen.findByRole("button", { name: "恢复到此版本" });
    await fireEvent.click(restoreBtn);
}

describe("12.41 Phase 3 · SourceHistoryPanel 行为", () => {
    it("Legacy 状态：显示降级说明且 0 次 V2 请求", async () => {
        const captured: Captured[] = [];
        vi.spyOn(siyuanMod, "fetchSyncPost").mockImplementation(async (url: string, payload?: any) => {
            captured.push({ url, payload });
            return { code: 0, data: {} } as any;
        });
        render(SourceHistoryPanel, { blockID: BLOCK, v2State: "Legacy", t: zh });
        await fireEvent.click(screen.getByRole("button", { name: "查看来源历史" }));
        await screen.findByText("仅思源 3.9+ 闪卡 V2 支持来源历史");
        expect(captured).toHaveLength(0);
    });

    it("Active：加载历史 → 选择旧版本 → 取消确认不写 → 确认恢复带 expectedRevisionID 并刷新/回调", async () => {
        const captured: Captured[] = [];
        const { restoreCalls } = installKernelMock(captured);
        const onRestored = vi.fn();
        render(SourceHistoryPanel, { blockID: BLOCK, v2State: "Active", t: zh, onRestored });
        await openHistory();
        await screen.findByText("当前版本：rev-current");

        // 选择旧版本后先出现确认区；取消不得发起 restore
        await selectOldAndOpenConfirm();
        await screen.findByText("确认恢复来源版本？");
        expect(captured.some(c => c.url === "/api/flashcard/restoreSourceHistory")).toBe(false);
        await fireEvent.click(screen.getByRole("button", { name: "取消" }));
        await waitFor(() => expect(screen.queryByText("确认恢复来源版本？")).toBeNull());
        expect(restoreCalls()).toBe(0);

        // 再次选择并确认恢复
        await selectOldAndOpenConfirm();
        await fireEvent.click(screen.getByRole("button", { name: "确认恢复" }));
        await screen.findByText("已恢复到所选版本");
        await waitFor(() => expect(onRestored).toHaveBeenCalledWith(BLOCK));
        const restoreCallsCaptured = captured.filter(c => c.url === "/api/flashcard/restoreSourceHistory");
        expect(restoreCallsCaptured).toHaveLength(1);
        expect(restoreCallsCaptured[0].payload).toMatchObject({
            sourceID: "src-1",
            revisionID: "rev-old",
            expectedRevisionID: "rev-current",
        });
        expect(typeof restoreCallsCaptured[0].payload.operationID).toBe("string");
        expect(restoreCallsCaptured[0].payload.operationID.length).toBeGreaterThan(0);
        // 恢复后已重新拉取历史与当前版本
        expect(captured.filter(c => c.url === "/api/flashcard/getSourceHistory").length).toBeGreaterThanOrEqual(2);
        await screen.findByText("当前版本：rev-restored");
    });

    it("409 冲突：显式提示版本冲突、关闭确认区、不自动重试", async () => {
        const captured: Captured[] = [];
        const { restoreCalls } = installKernelMock(captured, {
            restore: () => ({ code: 409, msg: "expectedRevisionID mismatch" }),
        });
        render(SourceHistoryPanel, { blockID: BLOCK, v2State: "Active", t: zh });
        await openHistory();
        await selectOldAndOpenConfirm();
        await fireEvent.click(screen.getByRole("button", { name: "确认恢复" }));
        await screen.findByText(/版本冲突/);
        expect(restoreCalls()).toBe(1);
        expect(screen.queryByText("确认恢复来源版本？")).toBeNull();
    });

    it("500 失败保留确认区，重试复用同一 operationID 且 payload 完全一致并成功", async () => {
        const captured: Captured[] = [];
        const { state } = { state: { value: "rev-current" } };
        const { restoreCalls } = installKernelMock(captured, {
            currentRevision: state,
            restore: (payload: any, attempt: number) => {
                if (attempt === 1) return { code: 500, msg: "transient error" };
                state.value = "rev-restored";
                return { code: 0, data: { revision: { revisionID: "rev-restored" } } };
            },
        });
        render(SourceHistoryPanel, { blockID: BLOCK, v2State: "Active", t: zh });
        await openHistory();
        await selectOldAndOpenConfirm();
        await fireEvent.click(screen.getByRole("button", { name: "确认恢复" }));
        await screen.findByText(/恢复失败：/);
        expect(screen.getByText("确认恢复来源版本？")).toBeTruthy();
        const retryBtn = await screen.findByRole("button", { name: "重试" });
        await fireEvent.click(retryBtn);
        await screen.findByText("已恢复到所选版本");
        expect(restoreCalls()).toBe(2);
        const calls = captured.filter(c => c.url === "/api/flashcard/restoreSourceHistory");
        expect(calls).toHaveLength(2);
        expect(calls[0].payload.operationID).toBe(calls[1].payload.operationID);
        // 幂等重试：operationID 与 updatedAt 及全部 payload 必须完全一致（不能每次 Date.now() 重新生成）
        expect(calls[1].payload).toEqual(calls[0].payload);
        expect(typeof calls[0].payload.updatedAt).toBe("number");
    });

    it("确认区焦点与键盘：打开自动聚焦确认按钮，Esc 取消并回焦恢复按钮，取消按钮同样回焦；成功后回焦刷新按钮", async () => {
        const captured: Captured[] = [];
        installKernelMock(captured);
        render(SourceHistoryPanel, { blockID: BLOCK, v2State: "Active", t: zh });
        await openHistory();
        await selectOldAndOpenConfirm();
        await waitFor(() => expect((document.activeElement as HTMLElement | null)?.textContent?.trim()).toContain("确认恢复"));

        // Esc 取消确认区并回焦「恢复到此版本」
        await fireEvent.keyDown(document.activeElement as HTMLElement, { key: "Escape" });
        await waitFor(() => expect(screen.queryByText("确认恢复来源版本？")).toBeNull());
        await waitFor(() => expect((document.activeElement as HTMLElement | null)?.textContent?.trim()).toBe("恢复到此版本"));

        // 再次打开确认区并点取消：同样回焦恢复按钮
        await selectOldAndOpenConfirm();
        await waitFor(() => expect((document.activeElement as HTMLElement | null)?.textContent?.trim()).toContain("确认恢复"));
        await fireEvent.click(screen.getByRole("button", { name: "取消" }));
        await waitFor(() => expect(screen.queryByText("确认恢复来源版本？")).toBeNull());
        await waitFor(() => expect((document.activeElement as HTMLElement | null)?.textContent?.trim()).toBe("恢复到此版本"));

        // 成功恢复后焦点回到面板顶部刷新按钮（原恢复按钮已随选择态消失）
        await selectOldAndOpenConfirm();
        await waitFor(() => expect((document.activeElement as HTMLElement | null)?.textContent?.trim()).toContain("确认恢复"));
        await fireEvent.click(screen.getByRole("button", { name: "确认恢复" }));
        await screen.findByText("已恢复到所选版本");
        await waitFor(() => expect((document.activeElement as HTMLElement | null)?.textContent?.trim()).toBe("刷新历史"));
    });
});
