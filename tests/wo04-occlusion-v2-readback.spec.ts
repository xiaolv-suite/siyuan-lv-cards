/**
 * WO-04 图片遮挡双端一致性：
 * 1) 3.9 原生/OCR 遮挡卡只把几何放在 imageConfig，打开编辑器必须反向读回（否则二次保存清空原生框）；
 * 2) 入组失败绝不吞错关窗：保留已画框、就地报错可重试。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import OcclusionEditor from "../src/ui/occlusion-editor.svelte";

const mocks = vi.hoisted(() => ({
    getBlockDOM: vi.fn(),
    getBlockAttrs: vi.fn(),
    setBlockAttrs: vi.fn(),
    hasV2TransportAvailable: vi.fn(() => true),
    queryFlashcards: vi.fn(),
    getFlashcardRenderModel: vi.fn(),
}));

vi.mock("../src/api/siyuan", () => ({
    getBlockDOM: mocks.getBlockDOM,
    getBlockAttrs: mocks.getBlockAttrs,
    setBlockAttrs: mocks.setBlockAttrs,
}));

vi.mock("../src/api/v2-client", () => ({
    hasV2TransportAvailable: mocks.hasV2TransportAvailable,
    queryFlashcards: mocks.queryFlashcards,
    getFlashcardRenderModel: mocks.getFlashcardRenderModel,
}));

function renderEditor(onSave: () => Promise<void>) {
    return render(OcclusionEditor, {
        blockID: "block-img",
        i18n: { occlusion: { title: "图片遮挡制卡", drawHint: "拖动框选", undo: "撤销", clear: "清空", editorAria: "遮挡编辑器", save: "保存", dismissError: "知道了" }, occlusionNoImage: "块内没有图片" },
        onSave,
        onClose: vi.fn(),
    });
}

const nativeImageConfig = {
    assetID: "assets/diagram.png",
    shapes: [
        { id: "shape-1", type: "rectangle", x: 0.1, y: 0.1, width: 0.2, height: 0.2, label: "左心房" },
        { id: "shape-2", type: "rectangle", x: 0.5, y: 0.5, width: 0.25, height: 0.25, label: "右心室" },
    ],
    groups: [
        { id: "group-1", shapeIDs: ["shape-1"], displayOrder: 0 },
        { id: "group-2", shapeIDs: ["shape-2"], displayOrder: 1 },
    ],
    frontMode: "hideAllAnswerOne",
};

beforeEach(() => {
    mocks.getBlockDOM.mockReset().mockResolvedValue('<img src="assets/diagram.png" />');
    mocks.getBlockAttrs.mockReset().mockResolvedValue({});
    mocks.setBlockAttrs.mockReset().mockResolvedValue(undefined);
    mocks.hasV2TransportAvailable.mockReset().mockReturnValue(true);
    mocks.queryFlashcards.mockReset().mockResolvedValue({
        cards: [{ sourceType: "image-occlusion", sourceStatus: "active", card: { id: "card-occl", sourceID: "src-occl" } }],
    });
    mocks.getFlashcardRenderModel.mockReset().mockResolvedValue({
        source: { generationConfig: nativeImageConfig },
        card: { variantData: {} },
    });
});

afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
});

describe("WO-04 图片遮挡 · 原生 V2 双向一致", () => {
    it("块属性没有 custom-lv-occlusion 时，从原生 imageConfig 反向读回遮挡框", async () => {
        const { container } = renderEditor(vi.fn(async () => {}));

        await waitFor(() => {
            const overlay = container.querySelector("svg.lv-occed-overlay");
            expect(overlay?.querySelectorAll("rect").length).toBe(2);
        });
        expect(mocks.queryFlashcards).toHaveBeenCalledTimes(1);
        expect(mocks.getFlashcardRenderModel).toHaveBeenCalledWith({ cardID: "card-occl" });
        // 反向读回后保存按钮显示 2 个框，说明几何真的进了编辑器状态
        expect(screen.getByRole("button", { name: /保存 \(2\)/ })).toBeTruthy();
    });

    it("入组失败不关窗：保留已画框并就地报错（旧实现吞错关窗丢框）", async () => {
        // 本用例只关心失败态，先让块没有任何原生遮挡几何
        mocks.queryFlashcards.mockResolvedValue({ cards: [] });
        const onSave = vi.fn(async () => { throw new Error("思源原生遮挡卡源写入失败"); });
        renderEditor(onSave);

        await screen.findByTestId("occlusion-add-preset");
        const addBtn = screen.getByTestId("occlusion-add-preset");
        await waitFor(() => expect(addBtn.hasAttribute("disabled")).toBe(false));
        await fireEvent.click(addBtn);
        await fireEvent.click(screen.getByRole("button", { name: /保存 \(1\)/ }));

        await waitFor(() => expect(screen.getByText("思源原生遮挡卡源写入失败")).toBeTruthy());
        // 弹窗未关闭、框仍在（保存按钮仍显示 1 个框）
        expect(screen.getByRole("button", { name: /保存 \(1\)/ })).toBeTruthy();
    });
});
