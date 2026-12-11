import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import MisconceptionPanel from "../src/ui/misconception-panel.svelte";
import zhJson from "../public/i18n/zh-CN.json";
import { CAMP_STORAGE_KEY, emptyCamp, recordCampError, saveCamp, createLocalStorageCampStore } from "../src/core/misconception-camp";
import type { MisconceptionCluster } from "../src/core/misconception-cluster";

const clusters: MisconceptionCluster[] = [{
    id: "pair:防抖__vs__节流",
    clusterType: "confusion-pair",
    concepts: ["防抖", "节流"],
    primaryReason: "concept-confusion",
    reasonCounts: { "concept-confusion": 3 },
    totalOccurrences: 3,
    affectedCardIDs: ["card-a", "card-b"],
    cardTitles: ["防抖与节流的区别", "节流实现"],
    dates: ["2026-12-10", "2026-12-11"],
    lastOccurredDate: "2026-12-11",
    severity: "high",
    severityKey: "misconceptionCluster.severity.high",
    interventions: {},
}];

async function seedCamp() {
    const store = createLocalStorageCampStore();
    if (!store) throw new Error("test env has no localStorage");
    let state = emptyCamp(Date.now());
    state = recordCampError(state, { cardID: "card-a", title: "防抖与节流的区别", reason: "concept-confusion" }, Date.now() - 1000);
    state = recordCampError(state, { cardID: "card-a", title: "防抖与节流的区别", reason: "memory-blank" }, Date.now());
    state = recordCampError(state, { cardID: "card-b", title: "节流实现", reason: "step-error" }, Date.now());
    await saveCamp(store, state);
}

describe("WO-12 ③ 持久错题训练营 UI（跨会话渲染 / 分批训练 / 移出）", () => {
    beforeEach(() => {
        localStorage.removeItem(CAMP_STORAGE_KEY);
    });
    afterEach(() => {
        cleanup();
        localStorage.removeItem(CAMP_STORAGE_KEY);
    });

    it("挂载后从本机台账读回错题，展示营内张数、累计次数与分批按钮", async () => {
        await seedCamp();
        render(MisconceptionPanel, { clusters, i18n: zhJson, onOpenCard: () => {} });

        await waitFor(() => expect(screen.getByText(/营内 2 张/)).toBeTruthy());
        expect(screen.getByText(/累计错题 3 次/)).toBeTruthy();
        expect(screen.getAllByText("防抖与节流的区别").length).toBeGreaterThan(0);
        expect(screen.getByText(/第 1 批/)).toBeTruthy();
    });

    it("点训练批走宿主回调（未接线时退回原生复习），并带上该批卡片 ID", async () => {
        await seedCamp();
        const onTrainCampCards = vi.fn(() => Promise.resolve());
        render(MisconceptionPanel, { clusters, i18n: zhJson, onOpenCard: () => {}, onTrainCampCards });

        const batchButton = await waitFor(() => screen.getByText(/第 1 批/).closest("button") as HTMLButtonElement);
        await fireEvent.click(batchButton);

        await waitFor(() => expect(onTrainCampCards).toHaveBeenCalledTimes(1));
        const [cardIDs, batchIndex] = onTrainCampCards.mock.calls[0];
        expect(batchIndex).toBe(0);
        expect([...cardIDs].sort()).toEqual(["card-a", "card-b"]);
    });

    it("移出某张卡后立刻落盘：重新挂载仍保持「已移出」状态", async () => {
        await seedCamp();
        const first = render(MisconceptionPanel, { clusters, i18n: zhJson, onOpenCard: () => {} });
        const removeButtons = await waitFor(() => screen.getAllByText("移出"));
        await fireEvent.click(removeButtons[0]);
        await waitFor(() => expect(screen.queryAllByText("移出")).toHaveLength(1));
        first.unmount();

        const raw = localStorage.getItem(CAMP_STORAGE_KEY);
        expect(raw ?? "").toContain("removedAt");

        render(MisconceptionPanel, { clusters, i18n: zhJson, onOpenCard: () => {} });
        await waitFor(() => expect(screen.getByText(/营内 2 张/)).toBeTruthy());
        // 默认筛选不含已移出 → 只剩 1 张可移出
        expect(screen.queryAllByText("移出")).toHaveLength(1);
    });

    it("「同步误解簇」把当前簇并入台账并持久化", async () => {
        render(MisconceptionPanel, { clusters, i18n: zhJson, onOpenCard: () => {} });
        const syncButton = await waitFor(() => screen.getByText("同步误解簇"));
        await fireEvent.click(syncButton);

        await waitFor(() => expect(screen.getByText(/营内 2 张/)).toBeTruthy());
        const raw = localStorage.getItem(CAMP_STORAGE_KEY) ?? "";
        expect(raw).toContain("card-a");
        expect(raw).toContain("card-b");
        expect(raw).not.toContain("stability");
        expect(raw).not.toContain("revlog");
    });
});
