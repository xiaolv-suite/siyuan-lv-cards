/**
 * WO-11 ②：统一制卡回执条（定位原块 / 立即试刷 / 8 秒撤销）。
 *
 * 钉住四件事：
 *  1. 三个动作各自只做一件事，且都作用于“本次这张卡”；
 *  2. 8 秒撤销窗口：窗口内可撤，超时后不提供撤销（点了也不删任何东西）；
 *  3. 撤销是幂等的一次性动作：重复点只删除一次；
 *  4. 撤销链路顺序固定（先解卡组归属 → 再删 V2 卡源 → 最后删块），块正文被用户改过则保留正文。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
    removeV2CardsByBlockIDs: vi.fn(),
    removeCardsFromDeckFlow: vi.fn(),
    deleteBlock: vi.fn(),
    getBlockMarkdown: vi.fn(),
    flushTransaction: vi.fn(),
    getRiffCardsByBlockIDs: vi.fn(),
    openNativeV2ReviewTab: vi.fn(),
    openBlockById: vi.fn(),
    executeQuickCardCreation: vi.fn(),
}));

vi.mock("@/api/v2-adapter", () => ({
    removeV2CardsByBlockIDs: mocks.removeV2CardsByBlockIDs,
    openNativeV2ReviewTab: mocks.openNativeV2ReviewTab,
    hasV2TransportAvailable: () => true,
    isV2Active: (state: string | null) => state === "Active",
}));

vi.mock("@/core/card-operations", () => ({
    executeQuickCardCreation: (...args: unknown[]) => mocks.executeQuickCardCreation(...args),
    removeCardsFromDeckFlow: (...args: unknown[]) => mocks.removeCardsFromDeckFlow(...args),
}));

vi.mock("@/api/riff", () => ({
    getRiffCardsByBlockIDs: (...args: unknown[]) => mocks.getRiffCardsByBlockIDs(...args),
    getRiffDecks: vi.fn(async () => []),
}));

vi.mock("@/api/siyuan", async () => {
    const actual = await vi.importActual<typeof import("@/api/siyuan")>("@/api/siyuan");
    return {
        ...actual,
        deleteBlock: (...args: unknown[]) => mocks.deleteBlock(...args),
        getBlockMarkdown: (...args: unknown[]) => mocks.getBlockMarkdown(...args),
        flushTransaction: (...args: unknown[]) => mocks.flushTransaction(...args),
    };
});

vi.mock("@/api/due-shared", async () => {
    const actual = await vi.importActual<typeof import("@/api/due-shared")>("@/api/due-shared");
    return {
        ...actual,
        invalidateDueCache: vi.fn(),
        addRiffCards: vi.fn(async () => {}),
        enrollCardsDualTrack: vi.fn(async () => ({})),
        formatRiffCardEntryError: (_e: unknown, _i18n: unknown, fallback: string) => String(fallback || "制卡失败"),
    };
});

vi.mock("@/libs/lv-notice-kit", async () => {
    const actual = await vi.importActual<typeof import("@/libs/lv-notice-kit")>("@/libs/lv-notice-kit");
    return {
        ...actual,
        openBlockById: (...args: unknown[]) => mocks.openBlockById(...args),
    };
});

import {
    CARD_RECEIPT_GRACE_MS,
    CARD_RECEIPT_UNDO_MS,
    CardReceiptController,
    createQuickCard,
    destroyCardReceipt,
    showCardReceipt,
    tryJustCreatedCard,
    undoJustCreatedCard,
    type CardReceiptPorts,
    type CardReceiptSnapshot,
    type CardReceiptTarget,
} from "@/bootstrap/dialog-actions";

const BLOCK = "20260101120000-aaaaaaa";
const DOC = "20260101110000-docdoc1";
const DECK = "deck-1";

function makePlugin(overrides: Record<string, unknown> = {}) {
    const plugin: any = {
        flashcardV2: { state: "Active" },
        cardRelations: { version: 1, relations: [] },
        cardRelationsMutations: vi.fn(async () => undefined),
        settings: {},
        showNotice: vi.fn(),
        openReviewTab: vi.fn(),
        i18n: { clozeFail: "挖空失败" },
        ...overrides,
    };
    return plugin;
}

/** 纯状态机：注入可控时钟，验证 8 秒窗口与三动作路由 */
function makePorts() {
    let now = 1_000_000;
    const timers: Array<{ fn: () => void; at: number }> = [];
    const records: CardReceiptSnapshot[] = [];
    const ports: CardReceiptPorts & {
        advance: (ms: number) => void;
        records: CardReceiptSnapshot[];
        calls: { locate: number; tryNow: number; undo: number };
        failUndo: boolean;
    } = {
        now: () => now,
        schedule: (fn, ms) => {
            const handle = { fn, at: now + ms };
            timers.push(handle);
            return handle;
        },
        cancel: (handle) => {
            const idx = timers.indexOf(handle as { fn: () => void; at: number });
            if (idx >= 0) timers.splice(idx, 1);
        },
        locate: vi.fn(() => {
            ports.calls.locate += 1;
        }),
        tryNow: vi.fn(() => {
            ports.calls.tryNow += 1;
        }),
        undo: vi.fn(async () => {
            ports.calls.undo += 1;
            if (ports.failUndo) throw new Error("撤销失败");
        }),
        onChange: (state) => records.push(state),
        records,
        calls: { locate: 0, tryNow: 0, undo: 0 },
        advance: (ms) => {
            now += ms;
            for (const t of [...timers]) {
                if (t.at > now) continue;
                const idx = timers.indexOf(t);
                if (idx >= 0) timers.splice(idx, 1);
                t.fn();
            }
        },
        failUndo: false,
    };
    return ports;
}

describe("WO-11 回执条：8 秒撤销窗口（状态机）", () => {
    const target: CardReceiptTarget = { blockID: BLOCK, docID: DOC, deckID: DECK };

    it("窗口内提供撤销，恰好 8 秒后撤销失效且不再提供", async () => {
        const ports = makePorts();
        const controller = new CardReceiptController(ports, target);
        controller.show(target);
        expect(CARD_RECEIPT_UNDO_MS).toBe(8000);
        expect(controller.canUndo).toBe(true);
        expect(controller.snapshot()).toMatchObject({ undoOffered: true, closed: false, blockID: BLOCK });

        ports.advance(CARD_RECEIPT_UNDO_MS - 1);
        expect(controller.canUndo).toBe(true);

        ports.advance(1);
        expect(controller.canUndo).toBe(false);
        expect(controller.snapshot().undoOffered).toBe(false);
        // 超时后点撤销：不调用删除端口
        await expect(controller.undo()).resolves.toBe(false);
        expect(ports.calls.undo).toBe(0);
        expect(controller.isClosed).toBe(true);
    });

    it("三个动作各自路由到自己的端口，且撤销是幂等一次性动作", async () => {
        const ports = makePorts();
        const controller = new CardReceiptController(ports, target);
        controller.show(target);

        await expect(controller.locate()).resolves.toBe(true);
        expect(ports.calls.locate).toBe(1);
        expect(ports.calls.undo).toBe(0);

        controller.show(target);
        await expect(controller.tryNow()).resolves.toBe(true);
        expect(ports.calls.tryNow).toBe(1);
        expect(ports.calls.undo).toBe(0);

        controller.show(target);
        await expect(controller.undo()).resolves.toBe(true);
        expect(ports.calls.undo).toBe(1);
        // 撤销成功后回执关闭，重复点不再删除（绝不二次删除）
        await expect(controller.undo()).resolves.toBe(false);
        expect(ports.calls.undo).toBe(1);
    });

    it("撤销失败时回执保留（可重试），不会假装成功", async () => {
        const ports = makePorts();
        ports.failUndo = true;
        const controller = new CardReceiptController(ports, target);
        controller.show(target);
        await expect(controller.undo()).resolves.toBe(false);
        expect(ports.calls.undo).toBe(1);
        expect(controller.isClosed).toBe(false);
    });

    it("重复 show 重置窗口（新回执替换旧回执）", () => {
        const ports = makePorts();
        const controller = new CardReceiptController(ports, target);
        controller.show(target);
        ports.advance(CARD_RECEIPT_UNDO_MS - 1);
        controller.show({ ...target, blockID: "20260101120001-bbbbbbb" });
        ports.advance(2);
        expect(controller.canUndo).toBe(true);
        expect(controller.snapshot().blockID).toBe("20260101120001-bbbbbbb");
    });
});

describe("WO-11 回执条：撤销/试刷的真实链路", () => {
    const target: CardReceiptTarget = { blockID: BLOCK, docID: DOC, deckID: DECK, markdownSnapshot: "Q :: A" };

    beforeEach(() => {
        mocks.removeV2CardsByBlockIDs.mockReset().mockResolvedValue({ hadCards: true, blockIDs: [BLOCK], cardIDs: ["c1"], sourceIDs: ["s1"] });
        mocks.removeCardsFromDeckFlow.mockReset().mockResolvedValue({ hadCards: true, removedCount: 1, cardIDs: [BLOCK] });
        mocks.deleteBlock.mockReset().mockResolvedValue(undefined);
        mocks.getBlockMarkdown.mockReset().mockResolvedValue("Q :: A");
        mocks.flushTransaction.mockReset().mockResolvedValue(undefined);
        mocks.getRiffCardsByBlockIDs.mockReset().mockResolvedValue({ total: 1, blocks: [{ id: "card-1" }] });
        mocks.openNativeV2ReviewTab.mockReset().mockReturnValue(true);
        mocks.openBlockById.mockReset().mockResolvedValue(true);
        document.body.innerHTML = "";
    });

    afterEach(() => {
        destroyCardReceipt();
        document.body.innerHTML = "";
        vi.restoreAllMocks();
    });

    it("撤销顺序固定：先解卡组归属 → 再删 V2 卡源 → 最后删块（0 孤儿）", async () => {
        const plugin = makePlugin();
        const result = await undoJustCreatedCard(plugin, target);
        expect(result).toEqual({ deletedBlock: true, keptBlock: false, mode: "deleted" });
        expect(mocks.removeV2CardsByBlockIDs).toHaveBeenCalledTimes(2);
        // 第 1 次带 deckID（解除归属），第 2 次不带（删卡源）
        expect(mocks.removeV2CardsByBlockIDs.mock.calls[0][0]).toMatchObject({ blockIDs: [BLOCK], deckID: DECK });
        expect(mocks.removeV2CardsByBlockIDs.mock.calls[1][0]).toEqual({ blockIDs: [BLOCK] });
        expect(mocks.deleteBlock).toHaveBeenCalledWith(BLOCK);
        expect(mocks.deleteBlock.mock.invocationCallOrder[0]).toBeGreaterThan(mocks.removeV2CardsByBlockIDs.mock.invocationCallOrder[1]);
    });

    it("块正文已被用户改动时只回滚卡片、保留正文（不吞用户编辑）", async () => {
        mocks.getBlockMarkdown.mockResolvedValue("Q :: A 我自己补的补充说明");
        const plugin = makePlugin();
        const result = await undoJustCreatedCard(plugin, target);
        expect(result).toEqual({ deletedBlock: false, keptBlock: true, mode: "edited" });
        expect(mocks.deleteBlock).not.toHaveBeenCalled();
        expect(mocks.removeV2CardsByBlockIDs).toHaveBeenCalledTimes(2);
    });

    it("挖空卡（挂在用户现成块上）撤销只回滚卡片与归属，绝不删用户正文", async () => {
        const plugin = makePlugin();
        const result = await undoJustCreatedCard(plugin, { ...target, deleteBlockOnUndo: false });
        expect(result).toEqual({ deletedBlock: false, keptBlock: true, mode: "card-only" });
        expect(mocks.removeV2CardsByBlockIDs).toHaveBeenCalledTimes(2);
        expect(mocks.deleteBlock).not.toHaveBeenCalled();
    });

    it("旧轨（非 V2）撤销走既有 removeCardsFromDeckFlow + 删块", async () => {
        const plugin = makePlugin({ flashcardV2: { state: "Legacy" } });
        await undoJustCreatedCard(plugin, target);
        expect(mocks.removeV2CardsByBlockIDs).not.toHaveBeenCalled();
        expect(mocks.removeCardsFromDeckFlow).toHaveBeenCalledTimes(1);
        expect(mocks.deleteBlock).toHaveBeenCalledWith(BLOCK);
    });

    it("立即试刷只针对本次卡：原生 practice 模式 + 单张 cardID，不碰卡组队列", async () => {
        const plugin = makePlugin();
        const mode = await tryJustCreatedCard(plugin, target);
        expect(mode).toBe("native");
        expect(mocks.openNativeV2ReviewTab).toHaveBeenCalledTimes(1);
        expect(mocks.openNativeV2ReviewTab.mock.calls[0][0]).toMatchObject({ cardIDs: ["card-1"], reviewMode: "practice" });
        expect(plugin.openReviewTab).not.toHaveBeenCalled();
    });

    it("拿不到卡 ID 时退化为突击模式（不写复习记录），仍不针对整个队列", async () => {
        mocks.getRiffCardsByBlockIDs.mockResolvedValue({ total: 0, blocks: [] });
        const plugin = makePlugin();
        const mode = await tryJustCreatedCard(plugin, target);
        expect(mode).toBe("legacy");
        expect(plugin.openReviewTab).toHaveBeenCalledWith({ cram: true });
        expect(mocks.openNativeV2ReviewTab).not.toHaveBeenCalled();
    });

    it("回执条渲染三动作；定位与试刷可用，超时后撤销按钮被禁用", async () => {
        vi.useFakeTimers();
        try {
            const plugin = makePlugin();
            const controller = showCardReceipt(plugin, { ...target });
            expect(controller).toBeTruthy();
            const root = document.getElementById("lv-card-receipt");
            expect(root).toBeTruthy();
            const buttons = [...root!.querySelectorAll("button")].map(b => b.textContent?.trim());
            expect(buttons).toContain("定位原块");
            expect(buttons).toContain("立即试刷");
            expect(buttons.some(t => t?.startsWith("撤销"))).toBe(true);
            // 可见倒计时：按钮文案带秒数，不是静静躺着
            expect(buttons.some(t => /撤销 \(\d+s\)/.test(t || ""))).toBe(true);
            // 同一时刻只有一条回执
            showCardReceipt(plugin, { ...target });
            expect(document.querySelectorAll("#lv-card-receipt").length).toBe(1);

            const undoBtn = [...document.querySelectorAll("#lv-card-receipt button")]
                .find(b => b.textContent?.trim().startsWith("撤销")) as HTMLButtonElement;
            vi.advanceTimersByTime(CARD_RECEIPT_UNDO_MS);
            expect(undoBtn.disabled).toBe(true);
            expect(undoBtn.textContent).toContain("已过撤销窗口");
            undoBtn.click();
            await Promise.resolve();
            expect(mocks.removeV2CardsByBlockIDs).not.toHaveBeenCalled();
        } finally {
            vi.useRealTimers();
        }
    });
});

describe("WO-03 批量回执：Alt+Q 多块 / AI 批量制卡共用同一条 8 秒撤销链路", () => {
    const A = "20260101120000-batchaa";
    const B = "20260101120001-batchbb";
    const target: CardReceiptTarget = { blockID: A, blockIDs: [A, B], deckID: DECK };

    beforeEach(() => {
        mocks.removeV2CardsByBlockIDs.mockReset().mockResolvedValue({ hadCards: true, blockIDs: [A, B], cardIDs: ["c1", "c2"], sourceIDs: ["s1", "s2"] });
        mocks.removeCardsFromDeckFlow.mockReset().mockResolvedValue({ hadCards: true, removedCount: 2, cardIDs: [A, B] });
        mocks.deleteBlock.mockReset().mockResolvedValue(undefined);
        mocks.getRiffCardsByBlockIDs.mockReset().mockResolvedValue({ total: 2, blocks: [{ id: "c1" }, { id: "c2" }] });
        document.body.innerHTML = "";
    });

    afterEach(() => {
        destroyCardReceipt();
        document.body.innerHTML = "";
        vi.restoreAllMocks();
    });

    it("撤销覆盖所有块：先解归属 → 再删卡源 → 最后逐块删除", async () => {
        const plugin = makePlugin();
        const result = await undoJustCreatedCard(plugin, target);
        expect(result).toEqual({ deletedBlock: true, keptBlock: false, mode: "deleted" });
        expect(mocks.removeV2CardsByBlockIDs).toHaveBeenCalledTimes(2);
        expect(mocks.removeV2CardsByBlockIDs.mock.calls[0][0]).toMatchObject({ blockIDs: [A, B], deckID: DECK });
        expect(mocks.removeV2CardsByBlockIDs.mock.calls[1][0]).toEqual({ blockIDs: [A, B] });
        expect(mocks.deleteBlock).toHaveBeenCalledWith(A);
        expect(mocks.deleteBlock).toHaveBeenCalledWith(B);
    });

    it("原地已有块批量（deleteBlockOnUndo:false）：只回滚卡片与归属，所有正文保留", async () => {
        const plugin = makePlugin();
        const result = await undoJustCreatedCard(plugin, { ...target, deleteBlockOnUndo: false });
        expect(result).toEqual({ deletedBlock: false, keptBlock: true, mode: "card-only" });
        expect(mocks.removeV2CardsByBlockIDs).toHaveBeenCalledTimes(2);
        expect(mocks.deleteBlock).not.toHaveBeenCalled();
    });

    it("立即试刷批量卡：一次性带上本次全部 cardID，仍走 practice（不写排期）", async () => {
        const plugin = makePlugin();
        await expect(tryJustCreatedCard(plugin, target)).resolves.toBe("native");
        expect(mocks.openNativeV2ReviewTab).toHaveBeenCalledTimes(1);
        expect(mocks.openNativeV2ReviewTab.mock.calls[0][0]).toMatchObject({ cardIDs: ["c1", "c2"], reviewMode: "practice" });
    });

    it("批量回执标题如实显示张数，不是只显示一张", () => {
        const plugin = makePlugin();
        const controller = showCardReceipt(plugin, target);
        expect(controller).toBeTruthy();
        const title = document.querySelector("#lv-card-receipt .lv-receipt-title");
        expect(title?.textContent).toContain("2 张闪卡");
        controller?.destroy();
    });
});

describe("WO-11 回执条：快速制卡成功必出回执（旁路失败不得吞掉回执）", () => {
    function makeQuickCardPlugin(overrides: Record<string, unknown> = {}) {
        return {
            flashcardV2: { state: "Active" },
            settings: {},
            i18n: { quickCardDone: "已制卡", flashcardNeedsAnswer: "缺少答案" },
            targetNotebook: async () => ({ id: "nb-1", name: "小驴闪卡" }),
            checkEncryptedNotebook: async () => ({ ok: true }),
            rememberSourceFingerprint: vi.fn(async () => undefined),
            showNotice: vi.fn(),
            knowledgeObjectsMutations: vi.fn(async () => undefined),
            v2SourceIndex: { markBlockRemoved: vi.fn() },
            ...overrides,
        } as any;
    }

    beforeEach(() => {
        document.body.innerHTML = "";
        mocks.executeQuickCardCreation.mockReset().mockResolvedValue({ docID: DOC, blockID: BLOCK });
        mocks.getBlockMarkdown.mockReset().mockResolvedValue("Q :: A");
    });

    afterEach(() => {
        destroyCardReceipt();
        document.body.innerHTML = "";
        vi.restoreAllMocks();
    });

    it("创建成功即挂回执条（挂 body，不挂在制卡弹窗内）", async () => {
        const plugin = makeQuickCardPlugin();
        await createQuickCard(plugin, "Q :: A", DECK, "默认卡组");
        const bar = document.getElementById("lv-card-receipt");
        expect(bar).toBeTruthy();
        expect(bar!.parentElement).toBe(document.body);
        expect(bar!.getAttribute("data-lv-card-receipt")).toBe(BLOCK);
        expect(plugin.showNotice).not.toHaveBeenCalled();
    });

    it("来源指纹旁路抛错时回执仍在（旧实现会因此整条丢失）", async () => {
        const plugin = makeQuickCardPlugin({
            rememberSourceFingerprint: vi.fn(async () => { throw new Error("sqlite busy"); }),
        });
        await expect(createQuickCard(plugin, "Q :: A", DECK, "默认卡组")).resolves.toMatchObject({ blockID: BLOCK });
        expect(document.getElementById("lv-card-receipt")).toBeTruthy();
    });
});

describe("WO-11 回执条：8s timeout / 250ms 轮询生命周期（P1 泄漏回归）", () => {
    const target: CardReceiptTarget = { blockID: BLOCK, docID: DOC, deckID: DECK };
    const NEXT = "20260101120001-bbbbbbb";

    afterEach(() => {
        destroyCardReceipt();
        vi.useRealTimers();
        document.body.innerHTML = "";
        vi.restoreAllMocks();
    });

    it("8 秒到期即停止 250ms 轮询：回执保留并启动 4 秒宽限计时", () => {
        vi.useFakeTimers();
        const plugin = makePlugin();
        const controller = showCardReceipt(plugin, { ...target });
        expect(controller).toBeTruthy();
        expect(document.getElementById("lv-card-receipt")).toBeTruthy();
        // 挂载后恰好两个计时器：8s 撤销窗口 + 250ms 文案轮询
        expect(vi.getTimerCount()).toBe(2);

        vi.advanceTimersByTime(CARD_RECEIPT_UNDO_MS);

        // 窗口结束：回执保留（仍可定位/试刷），倒计时 interval 与 8s timeout 已清空，只剩宽限计时
        expect(controller!.isClosed).toBe(false);
        const bar = document.getElementById("lv-card-receipt");
        expect(bar).toBeTruthy();
        const undoBtn = bar!.querySelector(".lv-receipt-btn--undo") as HTMLButtonElement;
        expect(undoBtn.disabled).toBe(true);
        expect(undoBtn.textContent).toContain("已过撤销窗口");
        expect(vi.getTimerCount()).toBe(1);
    });

    it("过期后再等 4 秒自动收起（不再永久挡底部）", () => {
        vi.useFakeTimers();
        const plugin = makePlugin();
        const controller = showCardReceipt(plugin, { ...target })!;
        vi.advanceTimersByTime(CARD_RECEIPT_UNDO_MS);
        expect(document.getElementById("lv-card-receipt")).toBeTruthy();

        vi.advanceTimersByTime(3_999);
        expect(document.getElementById("lv-card-receipt")).toBeTruthy();
        vi.advanceTimersByTime(1);

        expect(controller.isClosed).toBe(true);
        expect(document.getElementById("lv-card-receipt")).toBeNull();
        expect(vi.getTimerCount()).toBe(0);
    });

    it("过期后 hover/聚焦暂停自动收起，离开后重新计时", () => {
        vi.useFakeTimers();
        const plugin = makePlugin();
        showCardReceipt(plugin, { ...target });
        vi.advanceTimersByTime(CARD_RECEIPT_UNDO_MS);
        const bar = document.getElementById("lv-card-receipt")!;

        bar.dispatchEvent(new Event("pointerenter"));
        vi.advanceTimersByTime(CARD_RECEIPT_GRACE_MS);
        expect(document.getElementById("lv-card-receipt")).toBeTruthy();

        bar.dispatchEvent(new Event("focusin"));
        vi.advanceTimersByTime(CARD_RECEIPT_GRACE_MS);
        expect(document.getElementById("lv-card-receipt")).toBeTruthy();

        bar.dispatchEvent(new Event("focusout"));
        vi.advanceTimersByTime(CARD_RECEIPT_GRACE_MS - 1);
        expect(document.getElementById("lv-card-receipt")).toBeTruthy();
        vi.advanceTimersByTime(1);
        expect(document.getElementById("lv-card-receipt")).toBeNull();
    });

    it("新回执替换旧回执：旧控制器被 destroy、旧 interval 不残留，仅新回执计时", () => {
        vi.useFakeTimers();
        const plugin = makePlugin();
        const oldController = showCardReceipt(plugin, { ...target })!;
        expect(vi.getTimerCount()).toBe(2);

        const newController = showCardReceipt(plugin, { ...target, blockID: NEXT })!;

        expect(oldController.isClosed).toBe(true);
        expect(newController.isClosed).toBe(false);
        // 旧 8s timeout + 旧 250ms ticker 均已清掉，只剩新回执的两个计时器
        expect(vi.getTimerCount()).toBe(2);
        expect(document.querySelectorAll("#lv-card-receipt").length).toBe(1);
        expect(document.getElementById("lv-card-receipt")?.getAttribute("data-lv-card-receipt")).toBe(NEXT);
    });

    it("插件卸载收口 destroyCardReceipt：DOM 与全部定时器清空，重复调用幂等", () => {
        vi.useFakeTimers();
        const plugin = makePlugin();
        showCardReceipt(plugin, { ...target });
        expect(vi.getTimerCount()).toBe(2);

        destroyCardReceipt();

        expect(document.getElementById("lv-card-receipt")).toBeNull();
        expect(vi.getTimerCount()).toBe(0);
        expect(() => destroyCardReceipt()).not.toThrow();
        expect(vi.getTimerCount()).toBe(0);
    });

    it("关闭按钮关闭回执后同样停止轮询（负向：closed 后不再占用 interval）", () => {
        vi.useFakeTimers();
        const plugin = makePlugin();
        showCardReceipt(plugin, { ...target });
        const closeBtn = document.querySelector("#lv-card-receipt .lv-receipt-close") as HTMLButtonElement;
        closeBtn.click();
        expect(document.getElementById("lv-card-receipt")).toBeNull();
        expect(vi.getTimerCount()).toBe(0);
    });
});
