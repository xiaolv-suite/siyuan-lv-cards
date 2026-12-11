import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
    loaded: null as null | { components?: Record<string, any>; mountDialogComponent?: (comp: any, target: HTMLElement, props: Record<string, any>) => { destroy: () => void } },
    mounted: [] as Array<{ props: Record<string, any>; destroy: ReturnType<typeof vi.fn>; target: HTMLElement }>,
    decks: [
        { id: "d-1", name: "算法", size: 5, created: "", updated: "" },
        { id: "d-2", name: "英语", size: 2, created: "", updated: "" },
    ],
}));

vi.mock("@/bootstrap/chunk-loaders", () => ({
    loadDialogsModule: vi.fn(async () => h.loaded),
}));

vi.mock("@/api/v2-adapter", () => ({
    listDecksDualTrack: vi.fn(async () => h.decks),
}));

import { openOcclusionDeckFlow, pickDeckWithTree } from "@/ui/deck-tree-picker-launcher";

function installFakeChunk(behaviour: "select" | "cancel" | "missing" | "throw") {
    if (behaviour === "missing") {
        h.loaded = { components: {} };
        return;
    }
    h.loaded = {
        components: { DeckTreePicker: function FakePicker() { return null; } },
        mountDialogComponent: (comp: any, target: HTMLElement, props: Record<string, any>) => {
            const destroy = vi.fn();
            h.mounted.push({ props, destroy, target });
            if (behaviour === "throw") throw new Error("mount boom");
            // 下一轮微任务里模拟用户动作（选中后组件会紧接着触发 onClose）
            void Promise.resolve().then(() => {
                if (behaviour === "select") {
                    props.onSelect?.("d-2", "英语");
                    props.onClose?.();
                } else {
                    props.onClose?.();
                }
            });
            return { destroy };
        },
    };
}

beforeEach(() => {
    h.mounted.length = 0;
    h.loaded = null;
    document.body.innerHTML = "";
});

afterEach(() => {
    vi.clearAllMocks();
});

describe("WO-07 统一卡组树浮层启动器", () => {
    it("选中后返回卡组并回收挂载宿主（不残留 DOM、销毁组件）", async () => {
        installFakeChunk("select");
        const anchor = document.createElement("div");
        document.body.append(anchor);

        const picked = await pickDeckWithTree({ anchorEl: anchor, decks: h.decks, i18n: {} });

        expect(picked).toEqual({ deckID: "d-2", deckName: "英语" });
        expect(h.mounted).toHaveLength(1);
        expect(h.mounted[0].props).toMatchObject({
            panelOnly: true,
            initialOpen: true,
            anchorEl: anchor,
        });
        // 遮挡入口用 26px 小锚点（不是整块），避免高块把弹层顶出视口
        expect(h.mounted[0].props.anchorRect).toMatchObject({ width: 26, height: 26 });
        expect(h.mounted[0].destroy).toHaveBeenCalledTimes(1);
        expect(document.querySelector("[data-lv-deck-tree-popover]")).toBeNull();
    });

    it("取消/点外部返回 null，不误报选中", async () => {
        installFakeChunk("cancel");
        const picked = await pickDeckWithTree({ anchorEl: document.createElement("div"), decks: h.decks });
        expect(picked).toBeNull();
        expect(document.querySelector("[data-lv-deck-tree-popover]")).toBeNull();
    });

    it("dialogs chunk 缺 DeckTreePicker 时明确抛错（不静默退回旧模态）", async () => {
        installFakeChunk("missing");
        await expect(pickDeckWithTree({ anchorEl: document.createElement("div"), decks: h.decks }))
            .rejects.toThrow(/缺少 DeckTreePicker/);
    });

    it("挂载异常时回收宿主并把错误抛给调用方", async () => {
        installFakeChunk("throw");
        await expect(pickDeckWithTree({ anchorEl: document.createElement("div"), decks: h.decks }))
            .rejects.toThrow(/mount boom/);
        expect(document.querySelector("[data-lv-deck-tree-popover]")).toBeNull();
    });

    it("无卡组时直接返回 null，不挂载空浮层", async () => {
        installFakeChunk("select");
        const picked = await pickDeckWithTree({ anchorEl: document.createElement("div"), decks: [] });
        expect(picked).toBeNull();
    });
});

describe("WO-07 遮挡制卡入口走统一树选择器", () => {
    function fakePlugin() {
        return {
            i18n: {},
            settings: { deckParentMap: {}, deckOrderMap: {} },
            flashcardV2: { state: "Active" },
            openOcclusionEditor: vi.fn(async () => {}),
            showNotice: vi.fn(),
        };
    }

    it("选中卡组后以 (blockID, deckID) 打开遮挡编辑器", async () => {
        installFakeChunk("select");
        const plugin = fakePlugin();
        await openOcclusionDeckFlow(plugin, "blk-1");
        expect(plugin.openOcclusionEditor).toHaveBeenCalledWith("blk-1", "d-2");
        expect(plugin.showNotice).not.toHaveBeenCalled();
    });

    it("取消选择时不开遮挡编辑器（skipAdd 语义：只选不建）", async () => {
        installFakeChunk("cancel");
        const plugin = fakePlugin();
        await openOcclusionDeckFlow(plugin, "blk-1");
        expect(plugin.openOcclusionEditor).not.toHaveBeenCalled();
    });

    it("选择器不可用时提示用户且不继续", async () => {
        installFakeChunk("missing");
        const plugin = fakePlugin();
        await openOcclusionDeckFlow(plugin, "blk-1");
        expect(plugin.openOcclusionEditor).not.toHaveBeenCalled();
        expect(plugin.showNotice).toHaveBeenCalledWith(expect.stringContaining("卡组选择器打开失败"), 4000, "error");
    });
});
