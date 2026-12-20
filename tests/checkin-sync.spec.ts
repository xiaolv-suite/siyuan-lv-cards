import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
    findMatchingCheckinItemId: vi.fn(),
    queryItems: vi.fn(),
    logCheckinEventOutcome: vi.fn(),
}));

vi.mock("@/libs/ecosystem-bridge-kit", async (importOriginal) => {
    const actual = await importOriginal<typeof import("@/libs/ecosystem-bridge-kit")>();
    return {
        ...actual,
        findMatchingCheckinItemId: mocks.findMatchingCheckinItemId,
        getBridgeSafely: vi.fn(() => ({ queryItems: mocks.queryItems })),
        logCheckinEventOutcome: mocks.logCheckinEventOutcome,
    };
});

import { syncReviewCheckinProgress } from "@/core/checkin-sync";

describe("checkin-sync：闪卡复习 → 打卡", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.findMatchingCheckinItemId.mockResolvedValue("chk-1");
        mocks.queryItems.mockReturnValue([{ id: "chk-1", name: "闪卡复习", kind: "count", unit: "次" }]);
        mocks.logCheckinEventOutcome.mockResolvedValue({ state: "applied", data: true });
    });

    it("同一天不同 occurrenceKey 生成不同 externalRef，多场复习都能各自入账", async () => {
        await syncReviewCheckinProgress({ reviewedCount: 3, today: "2026-12-10", occurrenceKey: "session:100" });
        await syncReviewCheckinProgress({ reviewedCount: 4, today: "2026-12-10", occurrenceKey: "session:200" });

        const refs = mocks.logCheckinEventOutcome.mock.calls.map(([input]) => input.externalRef);
        expect(refs).toEqual([
            "cards:chk-1:2026-12-10:session:100",
            "cards:chk-1:2026-12-10:session:200",
        ]);
    });

    it("不硬编码 unit，按打卡项单位生成 note，避免「张/次」mapping-changed", async () => {
        await syncReviewCheckinProgress({
            reviewedCount: 5,
            today: "2026-12-10",
            occurrenceKey: "native:op-1",
            occurredAt: "2026-12-10T08:00:00.000Z",
        });

        const [input] = mocks.logCheckinEventOutcome.mock.calls[0];
        expect(input.unit).toBeUndefined();
        expect(input.note).toBe("完成闪卡复习 5 次");
        expect(input.externalRef).toBe("cards:chk-1:2026-12-10:native:op-1");
        expect(input.occurredAt).toBe("2026-12-10T08:00:00.000Z");
    });

    it("配置了 itemId 时不再自动匹配；无单位时 note 用中性「项」", async () => {
        mocks.queryItems.mockReturnValue([{ id: "chk-2", name: "复习", kind: "count" }]);
        await syncReviewCheckinProgress({
            configuredItemId: "chk-2",
            reviewedCount: 1,
            today: "2026-12-10",
            occurrenceKey: "session:1",
        });

        expect(mocks.findMatchingCheckinItemId).not.toHaveBeenCalled();
        const [input] = mocks.logCheckinEventOutcome.mock.calls[0];
        expect(input.itemId).toBe("chk-2");
        expect(input.note).toBe("完成闪卡复习 1 项");
    });
});
