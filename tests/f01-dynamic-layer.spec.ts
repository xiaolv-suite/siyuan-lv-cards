/**
 * F-01 动态层级回归：
 * - 回执条不再写死 2147483000、lvPrompt 不再写死 3000；
 * - 层级跟随 window.siyuan.zIndex 动态收敛，并预留宿主层级使后续原生确认框更高；
 * - lvPrompt 栈清理 / 上层浮层优先 / 上限 1349 低于确认框 1350。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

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

import { lvSurfaceStack } from "@/libs/lv-notice-kit";
import {
    LV_Z_CONFIRM_MAX,
    LV_Z_PROMPT_BASE,
    LV_Z_RECEIPT_MAX,
    measureOpenDialogZ,
    readSiyuanZ,
    reserveSiyuanZ,
    resolvePromptZ,
    resolveReceiptZ,
} from "@/libs/layer-z";
import { lvPrompt } from "@/ui/kit/lvPrompt";
import { destroyCardReceipt, showCardReceipt } from "@/bootstrap/dialog-actions";

const read = (rel: string) => readFileSync(resolve(import.meta.dirname, "..", rel), "utf8");
const keydown = (target: EventTarget, key: string) =>
    target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));

describe("F-01 动态层级纯函数", () => {
    beforeEach(() => {
        Object.defineProperty(window, "siyuan", { configurable: true, writable: true, value: { zIndex: 10 } });
        document.body.innerHTML = "";
    });
    afterEach(() => {
        document.body.innerHTML = "";
    });

    it("回执条层级跟随宿主动态收敛且不越界，并给宿主预留更高层级", () => {
        Object.defineProperty(window, "siyuan", { configurable: true, writable: true, value: { zIndex: 10 } });
        expect(resolveReceiptZ()).toBe(11);
        Object.defineProperty(window, "siyuan", { configurable: true, writable: true, value: { zIndex: 200 } });
        expect(resolveReceiptZ()).toBe(201);
        Object.defineProperty(window, "siyuan", { configurable: true, writable: true, value: { zIndex: 5000 } });
        const capped = resolveReceiptZ();
        expect(capped).toBeLessThanOrEqual(LV_Z_RECEIPT_MAX);
        expect(capped).toBeLessThanOrEqual(LV_Z_CONFIRM_MAX);

        Object.defineProperty(window, "siyuan", { configurable: true, writable: true, value: { zIndex: 10 } });
        const receiptZ = resolveReceiptZ();
        reserveSiyuanZ(receiptZ);
        expect(readSiyuanZ()).toBe(receiptZ);
        // 宿主随后打开原生确认框：++siyuan.zIndex 必须严格高于回执条
        expect(++(window as any).siyuan.zIndex).toBeGreaterThan(receiptZ);
    });

    it("已打开对话框期间回执条降到其下方，lvPrompt 位于内容/对话框之上而低于确认框上限", () => {
        Object.defineProperty(window, "siyuan", { configurable: true, writable: true, value: { zIndex: 11 } });
        const dialog = document.createElement("div");
        dialog.className = "b3-dialog";
        dialog.style.zIndex = "11";
        document.body.appendChild(dialog);
        expect(measureOpenDialogZ()).toContain(11);
        expect(resolveReceiptZ()).toBeLessThan(11);

        Object.defineProperty(window, "siyuan", { configurable: true, writable: true, value: { zIndex: 10 } });
        expect(resolvePromptZ()).toBe(LV_Z_PROMPT_BASE);
        Object.defineProperty(window, "siyuan", { configurable: true, writable: true, value: { zIndex: 5000 } });
        expect(resolvePromptZ()).toBe(LV_Z_CONFIRM_MAX);
        expect(LV_Z_CONFIRM_MAX).toBeLessThan(1350);
    });
});

describe("F-01 lvPrompt / 回执条接入 lvSurfaceStack", () => {
    beforeEach(() => {
        Object.defineProperty(window, "siyuan", { configurable: true, writable: true, value: { zIndex: 10 } });
        document.body.innerHTML = "";
    });
    afterEach(() => {
        destroyCardReceipt();
        document.body.innerHTML = "";
    });

    it("lvPrompt 动态层级不压过宿主后续原生确认框，关闭后栈清理干净", async () => {
        const pending = lvPrompt("重命名", "输入名称", "旧值");
        const mask = document.querySelector<HTMLElement>(".lvx-prompt-dialog")!;
        const z = Number(mask.style.zIndex);
        expect(z).toBeGreaterThanOrEqual(LV_Z_PROMPT_BASE);
        expect(z).toBeLessThanOrEqual(LV_Z_CONFIRM_MAX);
        expect(lvSurfaceStack.top()?.layer).toBe("modal");
        expect((window as any).siyuan.zIndex).toBeGreaterThanOrEqual(z);
        // 原生确认框（++siyuan.zIndex）严格高于 prompt
        expect(++(window as any).siyuan.zIndex).toBeGreaterThan(z);

        keydown(document, "Escape");
        await expect(pending).resolves.toBeNull();
        expect(document.querySelector(".lvx-prompt-dialog")).toBeNull();
        expect(lvSurfaceStack.top()).toBeUndefined();
    });

    it("lvPrompt 上层浮层优先消费 Esc/Enter，不误关下层也不穿透提交", async () => {
        const pending = lvPrompt("重命名", "输入名称", "旧值");
        const input = document.querySelector<HTMLInputElement>(".lvx-prompt-dialog input")!;
        input.value = "新值";
        const dismiss = vi.fn(() => true);
        const pop = lvSurfaceStack.push({ id: "f01-higher-modal", type: "dialog", layer: "modal", dismiss });
        try {
            keydown(window, "Escape");
            expect(dismiss).toHaveBeenCalledTimes(1);
            keydown(window, "Enter");
            expect(document.querySelector(".lvx-prompt-dialog")).not.toBeNull();
        } finally {
            pop();
        }
        keydown(document, "Enter");
        await expect(pending).resolves.toBe("新值");
        expect(lvSurfaceStack.top()).toBeUndefined();
    });

    it("回执条动态层级、低于原生确认框；Esc/关闭/替换/销毁均清理浮层栈", async () => {
        const plugin = { flashcardV2: { state: "Active" }, settings: {}, showNotice: vi.fn(), i18n: {} } as any;
        const first = showCardReceipt(plugin, { blockID: "20261214091000-f01a001" })!;
        const bar = document.getElementById("lv-card-receipt") as HTMLElement;
        const z = Number(bar.style.zIndex);
        expect(z).toBeLessThanOrEqual(LV_Z_RECEIPT_MAX);
        expect(z).toBeLessThan(1100);
        expect(lvSurfaceStack.top()?.type).toBe("card");
        expect(++(window as any).siyuan.zIndex).toBeGreaterThan(z);

        // Esc 关闭回执并清理栈与 DOM
        keydown(window, "Escape");
        expect(first.isClosed).toBe(true);
        expect(document.getElementById("lv-card-receipt")).toBeNull();
        expect(lvSurfaceStack.top()).toBeUndefined();

        // 新回执替换旧回执后栈中仍只有一条当前回执
        const oldOne = showCardReceipt(plugin, { blockID: "20261214091000-f01b001" })!;
        const nextOne = showCardReceipt(plugin, { blockID: "20261214091000-f01b002" })!;
        expect(oldOne.isClosed).toBe(true);
        expect(nextOne.isClosed).toBe(false);
        expect(lvSurfaceStack.top()?.layer).toBe("notice-card");
        destroyCardReceipt();
        expect(lvSurfaceStack.top()).toBeUndefined();
        expect(document.getElementById("lv-card-receipt")).toBeNull();
    });

    it("源码中不再保留固定超大 z-index（回执条 / lvPrompt），确认框固定在 1350 令牌最上", () => {
        const actions = read("src/bootstrap/dialog-actions.ts");
        const prompt = read("src/ui/kit/lvPrompt.ts");
        const dialog = read("src/libs/dialog.ts");
        const scss = read("src/index.scss");
        expect(actions).not.toContain("2147483000");
        expect(prompt).not.toContain('zIndex = "3000"');
        expect(actions).toContain("lvSurfaceStack.push");
        expect(prompt).toContain("lvSurfaceStack.push");
        expect(actions).toContain("resolveReceiptZ");
        expect(prompt).toContain("resolvePromptZ");
        expect(dialog).toContain('"lv-confirm-dialog"');
        expect(scss).toMatch(/\.b3-dialog\.lv-cards-dialog\.lv-confirm-dialog\s*\{\s*z-index:\s*var\(--lv-z-confirm,\s*1350\) !important;/);
    });
});
