import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
    fetchSyncPost: vi.fn(),
}));

vi.mock("siyuan", () => ({
    fetchSyncPost: mocks.fetchSyncPost,
}));

import { setBlockFold } from "../src/api/siyuan";

describe("siyuan.setBlockFold：按 fold 值分派内核端点", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.fetchSyncPost.mockResolvedValue({ code: 0, msg: "", data: null });
    });

    it("fold=1 调用 /api/block/foldBlock", async () => {
        await setBlockFold("20260101000000-abcdefg", 1);
        expect(mocks.fetchSyncPost).toHaveBeenCalledWith("/api/block/foldBlock", { id: "20260101000000-abcdefg" });
    });

    it("fold=0 调用 /api/block/unfoldBlock", async () => {
        await setBlockFold("20260101000000-abcdefg", 0);
        expect(mocks.fetchSyncPost).toHaveBeenCalledWith("/api/block/unfoldBlock", { id: "20260101000000-abcdefg" });
    });

    it("不再调用不存在的 /api/block/setFold", async () => {
        await setBlockFold("20260101000000-abcdefg", 1);
        await setBlockFold("20260101000000-abcdefg", 0);
        const endpoints = mocks.fetchSyncPost.mock.calls.map(call => call[0]);
        expect(endpoints).not.toContain("/api/block/setFold");
    });
});
