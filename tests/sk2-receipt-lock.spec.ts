/**
 * SK2 回归锁定（回执侧）：已随 v2026.12.17 发布的统一制卡回执。
 *
 * 本文件补锁「慢回执 / 重复点击 / 迟到回执」三类真实抖动：
 *  - 8 秒撤销提示可见；过期后 hover/聚焦只暂停自动收起，不复活撤销；
 *  - 撤销在途时重复点击只删一次；慢撤销跨过 8 秒窗口仍只删一次；
 *  - 旧卡撤销迟到完成（甚至在新回执挂出之后）不得关闭新回执、不得误删新卡；
 *  - 失败保留回执可重试；过期后不再自动重试。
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
    destroyCardReceipt,
    showCardReceipt,
    type CardReceiptPorts,
    type CardReceiptSnapshot,
    type CardReceiptTarget,
} from "@/bootstrap/dialog-actions";

const BLOCK_A = "20261214091000-sk2a001";
const BLOCK_B = "20261214091001-sk2b001";
const DOC = "20261214090000-sk2doc1";
const DECK = "rs-sk2-receipt";

function makePlugin(overrides: Record<string, unknown> = {}) {
    return {
        flashcardV2: { state: "Active" },
        cardRelations: { version: 1, relations: [] },
        cardRelationsMutations: vi.fn(async () => undefined),
        settings: {},
        showNotice: vi.fn(),
        openReviewTab: vi.fn(),
        i18n: {},
        ...overrides,
    } as any;
}

function makeTarget(blockID = BLOCK_A): CardReceiptTarget {
    return { blockID, docID: DOC, deckID: DECK };
}

function deferred<T = void>() {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

/** 纯状态机 + 可控慢撤销：验证在途/迟到语义，不依赖 DOM 计时。 */
function makePorts() {
    let now = 1_000_000;
    const timers: Array<{ fn: () => void; at: number }> = [];
    const records: CardReceiptSnapshot[] = [];
    const slow = deferred();
    const ports: CardReceiptPorts & {
        advance: (ms: number) => void;
        records: CardReceiptSnapshot[];
        calls: { locate: number; tryNow: number; undo: number };
        slow: typeof slow;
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
        locate: vi.fn(() => { ports.calls.locate += 1; }),
        tryNow: vi.fn(() => { ports.calls.tryNow += 1; }),
        undo: vi.fn(() => {
            ports.calls.undo += 1;
            return ports.slow.promise;
        }),
        onChange: (state) => records.push(state),
        records,
        calls: { locate: 0, tryNow: 0, undo: 0 },
        advance: (ms) => {
            now += ms;
            for (const timer of [...timers]) {
                if (timer.at > now) continue;
                const idx = timers.indexOf(timer);
                if (idx >= 0) timers.splice(idx, 1);
                timer.fn();
            }
        },
        slow,
    };
    return ports;
}

async function flushMicrotasks(rounds = 20): Promise<void> {
    for (let i = 0; i < rounds; i += 1) await Promise.resolve();
}

describe("SK2 回执锁定 · 8 秒提示与 hover/聚焦暂停", () => {
    afterEach(() => {
        destroyCardReceipt();
        vi.useRealTimers();
        document.body.innerHTML = "";
        vi.restoreAllMocks();
    });

    it("新回执可见 8 秒倒计时与撤销提示；悬停只暂停收起，不复活已过期撤销", async () => {
        vi.useFakeTimers();
        const plugin = makePlugin();
        const controller = showCardReceipt(plugin, makeTarget())!;
        const bar = document.getElementById("lv-card-receipt")!;
        const sub = bar.querySelector(".lv-receipt-sub")!;
        const undoBtn = bar.querySelector(".lv-receipt-btn--undo") as HTMLButtonElement;

        expect(sub.textContent).toContain("8 秒内可撤销（剩 8 秒）");
        expect(undoBtn.textContent).toBe("撤销 (8s)");
        expect(undoBtn.getAttribute("aria-label")).toContain("8 秒");

        vi.advanceTimersByTime(CARD_RECEIPT_UNDO_MS - 1);
        expect(undoBtn.textContent).toBe("撤销 (1s)");
        vi.advanceTimersByTime(1);
        expect(controller.isClosed).toBe(false);
        expect(undoBtn.disabled).toBe(true);
        expect(undoBtn.textContent).toBe("已过撤销窗口");
        expect(sub.textContent).toContain("撤销窗口已结束");

        // 悬停暂停 4 秒自动收起。
        bar.dispatchEvent(new Event("pointerenter"));
        vi.advanceTimersByTime(CARD_RECEIPT_GRACE_MS);
        expect(document.getElementById("lv-card-receipt")).toBeTruthy();

        // 负向：悬停只影响收起，不延长 8 秒撤销窗口；禁用按钮点击不删任何东西。
        undoBtn.click();
        await Promise.resolve();
        expect(mocks.removeV2CardsByBlockIDs).not.toHaveBeenCalled();
        expect(controller.canUndo).toBe(false);

        bar.dispatchEvent(new Event("pointerleave"));
        vi.advanceTimersByTime(CARD_RECEIPT_GRACE_MS - 1);
        expect(document.getElementById("lv-card-receipt")).toBeTruthy();
        vi.advanceTimersByTime(1);
        expect(document.getElementById("lv-card-receipt")).toBeNull();
        expect(controller.isClosed).toBe(true);
    });

    it("聚焦暂停收起，失焦后重新计时；两者都不会取消仍在窗口内的撤销按钮", () => {
        vi.useFakeTimers();
        const plugin = makePlugin();
        const controller = showCardReceipt(plugin, makeTarget())!;
        const bar = document.getElementById("lv-card-receipt")!;
        const undoBtn = bar.querySelector(".lv-receipt-btn--undo") as HTMLButtonElement;
        expect(undoBtn.disabled).toBe(false);

        bar.dispatchEvent(new Event("focusin"));
        vi.advanceTimersByTime(3_000);
        expect(undoBtn.disabled).toBe(false);
        bar.dispatchEvent(new Event("focusout"));
        vi.advanceTimersByTime(CARD_RECEIPT_UNDO_MS - 3_000);
        expect(controller.isClosed).toBe(false);
        expect(undoBtn.disabled).toBe(true);

        bar.dispatchEvent(new Event("focusin"));
        vi.advanceTimersByTime(CARD_RECEIPT_GRACE_MS);
        expect(document.getElementById("lv-card-receipt")).toBeTruthy();
        bar.dispatchEvent(new Event("focusout"));
        vi.advanceTimersByTime(CARD_RECEIPT_GRACE_MS);
        expect(document.getElementById("lv-card-receipt")).toBeNull();
    });
});

describe("SK2 回执锁定 · 慢回执与迟到回执（纯状态机）", () => {
    it("慢撤销跨过 8 秒窗口仍只删一次，成功后回执正常收起", async () => {
        const ports = makePorts();
        const controller = new CardReceiptController(ports, makeTarget());
        controller.show(makeTarget());
        ports.advance(CARD_RECEIPT_UNDO_MS - 100);

        const pending = controller.undo();
        expect(ports.calls.undo).toBe(1);
        expect(controller.snapshot()).toMatchObject({ busy: true, undoOffered: false, expired: false });

        ports.advance(200);
        expect(controller.snapshot()).toMatchObject({ busy: true, expired: true });

        ports.slow.resolve();
        await expect(pending).resolves.toBe(true);
        expect(controller.isClosed).toBe(true);
        expect(ports.calls.undo).toBe(1);

        // 迟到完成后再次点击：回执已关闭，绝不二次删除。
        await expect(controller.undo()).resolves.toBe(false);
        expect(ports.calls.undo).toBe(1);
    });

    it("负向：慢撤销在窗口结束后失败，不假装成功、不自动重试，也不给出可撤销假象", async () => {
        const ports = makePorts();
        const controller = new CardReceiptController(ports, makeTarget());
        controller.show(makeTarget());
        ports.advance(CARD_RECEIPT_UNDO_MS - 50);

        const pending = controller.undo();
        ports.advance(100);
        ports.slow.reject(new Error("network timeout"));

        await expect(pending).resolves.toBe(false);
        expect(ports.calls.undo).toBe(1);
        expect(controller.isClosed).toBe(false);
        expect(controller.canUndo).toBe(false);
        expect(ports.records.at(-1)).toMatchObject({ undoOffered: false, expired: true, closed: false });

        // 窗口已过：再点撤销不再发请求（不做自动/手动重试）。
        await expect(controller.undo()).resolves.toBe(false);
        expect(ports.calls.undo).toBe(1);
    });
});

describe("SK2 回执锁定 · 重复点击", () => {
    it("撤销在途时重复点击被忽略：只执行一次删除", async () => {
        const ports = makePorts();
        const controller = new CardReceiptController(ports, makeTarget());
        controller.show(makeTarget());

        const first = controller.undo();
        await expect(controller.undo()).resolves.toBe(false);
        expect(ports.calls.undo).toBe(1);
        // 重复点击不得把仍在途的回执提前关掉（否则用户看不到撤销结果）。
        expect(controller.isClosed).toBe(false);
        expect(controller.snapshot()).toMatchObject({ busy: true, closed: false });

        ports.slow.resolve();
        await expect(first).resolves.toBe(true);
        expect(controller.isClosed).toBe(true);
        expect(ports.calls.undo).toBe(1);
    });

    it("负向：撤销成功后回执关闭，再点撤销仍是 0 次删除", async () => {
        const ports = makePorts();
        const controller = new CardReceiptController(ports, makeTarget());
        controller.show(makeTarget());

        const first = controller.undo();
        ports.slow.resolve();
        await expect(first).resolves.toBe(true);
        await expect(controller.undo()).resolves.toBe(false);
        await expect(controller.undo()).resolves.toBe(false);
        expect(ports.calls.undo).toBe(1);
    });
});

describe("SK2 回执锁定 · 迟到回执（真实回执条替换）", () => {
    const targetA = makeTarget(BLOCK_A);
    const targetB = makeTarget(BLOCK_B);

    beforeEach(() => {
        document.body.innerHTML = "";
        mocks.removeV2CardsByBlockIDs.mockReset();
        mocks.deleteBlock.mockReset().mockResolvedValue(undefined);
        mocks.getBlockMarkdown.mockReset().mockResolvedValue("");
        mocks.getRiffCardsByBlockIDs.mockReset().mockResolvedValue({ total: 0, blocks: [] });
        mocks.openBlockById.mockReset().mockResolvedValue(true);
        mocks.openNativeV2ReviewTab.mockReset().mockReturnValue(true);
    });

    afterEach(() => {
        destroyCardReceipt();
        vi.useRealTimers();
        document.body.innerHTML = "";
        vi.restoreAllMocks();
    });

    it("旧卡撤销迟到完成：新回执仍打开、仍可撤销，旧删除只针对旧块", async () => {
        vi.useFakeTimers();
        const slow = deferred<any>();
        mocks.removeV2CardsByBlockIDs
            .mockImplementationOnce(() => slow.promise)
            .mockResolvedValue({ hadCards: true, blockIDs: [BLOCK_A], cardIDs: ["cA"], sourceIDs: ["sA"] });

        const plugin = makePlugin();
        const first = showCardReceipt(plugin, { ...targetA })!;
        const pending = first.undo();
        await flushMicrotasks();
        expect(mocks.removeV2CardsByBlockIDs.mock.calls[0][0]).toMatchObject({ blockIDs: [BLOCK_A], deckID: DECK });

        // 用户没等回执完成就继续制卡：新回执替换旧回执。
        const second = showCardReceipt(plugin, { ...targetB })!;
        expect(first.isClosed).toBe(true);
        expect(second.isClosed).toBe(false);

        // 旧卡的删除这时才返回（迟到回执）。
        slow.resolve({ hadCards: true, blockIDs: [BLOCK_A], cardIDs: ["cA"], sourceIDs: ["sA"] });
        await expect(pending).resolves.toBe(true);
        await flushMicrotasks();

        // 新回执没有被旧回调关闭，也没有误删新卡。
        expect(second.isClosed).toBe(false);
        expect(second.canUndo).toBe(true);
        expect(document.querySelectorAll("#lv-card-receipt")).toHaveLength(1);
        expect(document.getElementById("lv-card-receipt")?.getAttribute("data-lv-card-receipt")).toBe(BLOCK_B);
        expect(mocks.removeV2CardsByBlockIDs.mock.calls.some(([payload]) => payload?.blockIDs?.includes(BLOCK_B))).toBe(false);
    });

    it("负向：旧卡迟到失败只影响旧回执，不关闭新回执、不触发自动重试", async () => {
        vi.useFakeTimers();
        const slow = deferred<any>();
        mocks.removeV2CardsByBlockIDs.mockImplementationOnce(() => slow.promise);

        const plugin = makePlugin();
        const first = showCardReceipt(plugin, { ...targetA })!;
        const pending = first.undo();
        await flushMicrotasks();

        const second = showCardReceipt(plugin, { ...targetB })!;
        slow.reject(new Error("late failure"));
        await expect(pending).resolves.toBe(false);
        await flushMicrotasks();

        expect(first.isClosed).toBe(true);
        expect(second.isClosed).toBe(false);
        expect(second.canUndo).toBe(true);
        expect(mocks.removeV2CardsByBlockIDs).toHaveBeenCalledTimes(1);
        expect(mocks.removeV2CardsByBlockIDs.mock.calls[0][0]).toMatchObject({ blockIDs: [BLOCK_A], deckID: DECK });
    });
});
