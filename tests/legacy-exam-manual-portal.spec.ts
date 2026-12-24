import { fireEvent, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
    blocks: new Map<string, { markdown: string; attrs: Record<string, string> }>(),
    disk: new Map<string, unknown>(),
    attrRows: [] as Array<Record<string, string>>,
    blockRows: [] as Array<Record<string, string>>,
}));

const portalState = vi.hoisted(() => ({
    close: null as null | (() => void),
    title: "",
}));

vi.mock("@/api/siyuan", () => ({
    getBlockAttrs: vi.fn(async (id: string) => ({ ...(state.blocks.get(id)?.attrs ?? {}) })),
    getBlockMarkdown: vi.fn(async (id: string) => state.blocks.get(id)?.markdown ?? ""),
    updateBlock: vi.fn(async (_type: string, markdown: string, id: string) => {
        const block = state.blocks.get(id);
        if (!block) return false;
        block.markdown = markdown;
        return true;
    }),
    setBlockAttrs: vi.fn(async () => {}),
    sqlQuery: vi.fn(async (stmt: string) => {
        if (stmt.includes("FROM attributes")) return state.attrRows;
        if (stmt.includes("SELECT id, markdown FROM blocks")) return [];
        if (stmt.includes("FROM blocks")) return state.blockRows;
        return [];
    }),
}));

vi.mock("@/api/plugin-json-file", () => ({
    readPluginJsonFile: vi.fn(async (_plugin: string, key: string) => state.disk.get(key) ?? null),
    writePluginJsonFile: vi.fn(async (_plugin: string, key: string, value: unknown) => {
        state.disk.set(key, value);
    }),
}));

vi.mock("@/libs/dialog", () => ({
    confirmDialogBool: vi.fn(async () => true),
    simpleDialog: vi.fn((args: { title: string; ele: HTMLElement; callback?: () => void }) => {
        portalState.title = args.title;
        document.body.appendChild(args.ele);
        let closed = false;
        const close = () => {
            if (closed) return;
            closed = true;
            args.callback?.();
            args.ele.remove();
        };
        portalState.close = close;
        return { close, dialog: { element: args.ele } };
    }),
}));

import { repairCurrentLegacyExamCardWithManualEntry } from "@/bootstrap/legacy-exam-manual-host";

const PLUGIN = "siyuan-lv-cards";

beforeEach(() => {
    state.blocks.clear();
    state.disk.clear();
    state.attrRows = [];
    state.blockRows = [];
    portalState.close = null;
    portalState.title = "";
});

afterEach(() => {
    document.body.innerHTML = "";
});

describe("12.41 旧卡修复入口：未匹配直接打开人工确认面板", () => {
    it("当前卡未匹配时以 focusBlockId 打开弹窗，关闭后返回 applied=false 且不改任何卡", async () => {
        const markdown = "【判断示例】题库未收录的旧题。 ==见题目解析==";
        state.blocks.set("blk-portal-entry", {
            markdown,
            attrs: {
                id: "blk-portal-entry",
                memo: "原备注",
                "custom-riff-decks": "deck-1",
                "custom-exam-card-qid": "q-missing-portal",
            },
        });
        state.blockRows.push({ id: "blk-portal-entry", markdown, ial: "" });

        const pending = repairCurrentLegacyExamCardWithManualEntry({ name: PLUGIN, i18n: {} }, "blk-portal-entry");
        await waitFor(() => expect(document.querySelector('[data-testid="legacy-manual-entry"]')).toBeTruthy());
        await waitFor(() => expect(document.body.textContent).toContain("blk-portal-entry"));
        expect(document.body.textContent).toContain("题库未收录的旧题。");
        expect(document.body.textContent).toContain("判断线索");
        expect(portalState.title).toContain("人工确认");
        // 焦点卡自动选中并预填，不写卡
        await waitFor(() => expect(document.querySelector('[data-testid="legacy-manual-preview-btn"]')).toBeTruthy());
        expect(state.blocks.get("blk-portal-entry")!.markdown).toBe(markdown);
        expect((await import("@/api/siyuan")).updateBlock).not.toHaveBeenCalled();
        expect((await import("@/api/siyuan")).setBlockAttrs).not.toHaveBeenCalled();

        fireEvent.click(document.querySelector('[data-testid="legacy-manual-close"]')!);
        await waitFor(() => expect(portalState.close).toBeTruthy());
        const result = await pending;
        expect(result).toMatchObject({ ok: true, applied: false });
        expect(state.blocks.get("blk-portal-entry")!.markdown).toBe(markdown);
    });
});
