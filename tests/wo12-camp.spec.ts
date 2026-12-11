import { describe, expect, it } from "vitest";
import {
    CAMP_DEFAULT_BATCH_SIZE,
    CAMP_MAX_ENTRIES,
    CAMP_STORAGE_KEY,
    campLocalDate,
    campStats,
    createLocalStorageCampStore,
    deleteCampEntries,
    emptyCamp,
    filterCamp,
    buildCampFromClusters,
    loadCamp,
    normalizeCampEntries,
    parseCamp,
    planCampTrainingBatches,
    recordCampError,
    removeCampEntries,
    saveCamp,
    serializeCamp,
    type CampState,
    type CampStore,
} from "@/core/misconception-camp";
import type { MisconceptionCluster } from "@/core/misconception-cluster";

const DAY = 86400000;
const NOW = new Date(2026, 11, 11, 9, 0, 0).getTime();

function memoryStore(seed: Record<string, string> = {}): CampStore & { data: Map<string, string> } {
    const data = new Map(Object.entries(seed));
    return {
        data,
        getItem: (key) => (data.has(key) ? data.get(key)! : null),
        setItem: (key, value) => {
            data.set(key, value);
        },
        removeItem: (key) => {
            data.delete(key);
        },
    };
}

function cluster(overrides: Partial<MisconceptionCluster> = {}): MisconceptionCluster {
    return {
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
        ...overrides,
    };
}

describe("WO-12 错题营持久化：跨会话不丢、与 revlog/FSRS 隔离", () => {
    it("存储键独立于 revlog/FSRS，且台账里没有调度字段", async () => {
        expect(CAMP_STORAGE_KEY).not.toMatch(/revlog|fsrs|riff/i);
        const state = recordCampError(emptyCamp(NOW), { cardID: "card-a", reason: "memory-blank" }, NOW);
        const payload = JSON.parse(serializeCamp(state));
        expect(Object.keys(payload).sort()).toEqual(["entries", "updatedAt", "version"]);
        const entryKeys = Object.keys(payload.entries[0]);
        for (const forbidden of ["due", "stability", "difficulty", "scheduledDays", "reps", "lapses", "elapsedDays"]) {
            expect(entryKeys).not.toContain(forbidden);
        }
    });

    it("会话 A 记录 → 存盘 → 会话 B 读回，累计次数与错误类型都在", async () => {
        const store = memoryStore();
        const sessionA = await loadCamp(store, NOW);
        expect(sessionA.persisted).toBe(false);

        let state = recordCampError(sessionA.state, { cardID: "card-a", title: "闭包", reason: "memory-blank" }, NOW - DAY);
        state = recordCampError(state, { cardID: "card-a", reason: "concept-confusion" }, NOW);
        state = recordCampError(state, { cardID: "card-b", reason: "step-error" }, NOW);
        await saveCamp(store, state);

        // 新会话：新开一个 store 句柄（同一物理存储）
        const sessionB = await loadCamp(memoryStore(Object.fromEntries(store.data)), NOW + DAY);
        expect(sessionB.persisted).toBe(true);
        expect(sessionB.issues).toEqual([]);
        const cardA = sessionB.state.entries.find((entry) => entry.cardID === "card-a")!;
        expect(cardA.totalCount).toBe(2);
        expect(cardA.reasons).toEqual({ "memory-blank": 1, "concept-confusion": 1 });
        expect(cardA.title).toBe("闭包");
        expect(cardA.lastDate).toBe(campLocalDate(NOW));
        expect(sessionB.state.entries).toHaveLength(2);
    });

    it("台账 JSON 损坏/版本不符时回退空台账并给出提示，而不是崩溃", async () => {
        const broken = await loadCamp(memoryStore({ [CAMP_STORAGE_KEY]: "{不是 json" }), NOW);
        expect(broken.persisted).toBe(false);
        expect(broken.state.entries).toEqual([]);
        expect(broken.issues.join("")).toContain("JSON 损坏");

        const wrongVersion = await loadCamp(memoryStore({ [CAMP_STORAGE_KEY]: JSON.stringify({ version: 99, entries: [] }) }), NOW);
        expect(wrongVersion.persisted).toBe(false);
        expect(wrongVersion.issues.join("")).toContain("版本不符");
    });

    it("坏条目逐条剔除，好的记录继续可用（不让一条脏数据毁掉整营）", () => {
        const raw = JSON.stringify({
            version: 1,
            updatedAt: NOW,
            entries: [
                { cardID: "card-a", totalCount: 2, reasons: { "memory-blank": 2 }, lastSeenAt: NOW },
                { cardID: "", totalCount: 1 },
                { totalCount: 3 },
                { cardID: "card-b", totalCount: "x", reasons: { "not-a-reason": 5 } },
            ],
        });
        const state = parseCamp(raw);
        expect(state.entries.map((entry) => entry.cardID)).toEqual(["card-a", "card-b"]);
        expect(state.entries[1].totalCount).toBe(0);
        expect(state.entries[1].reasons).toEqual({});
    });

    it("同卡重复条目合并（次数取大、时间取新、标题补齐）", () => {
        const merged = normalizeCampEntries([
            { cardID: "card-a", totalCount: 1, reasons: {}, firstSeenAt: NOW - DAY, lastSeenAt: NOW - DAY, lastDate: "2026-12-10" },
            { cardID: "card-a", totalCount: 4, reasons: { "step-error": 4 }, firstSeenAt: NOW, lastSeenAt: NOW, lastDate: "2026-12-11", title: "流程卡" },
        ]);
        expect(merged).toHaveLength(1);
        expect(merged[0].totalCount).toBe(4);
        expect(merged[0].firstSeenAt).toBe(NOW - DAY);
        expect(merged[0].lastSeenAt).toBe(NOW);
        expect(merged[0].title).toBe("流程卡");
    });

    it("超过上限按最近发生时间淘汰（防无限膨胀）", () => {
        const entries = Array.from({ length: CAMP_MAX_ENTRIES + 10 }, (_m, i) => ({
            cardID: `card-${i}`,
            totalCount: 1,
            reasons: {},
            firstSeenAt: NOW - i * DAY,
            lastSeenAt: NOW - i * DAY,
            lastDate: campLocalDate(NOW - i * DAY),
        }));
        const kept = normalizeCampEntries(entries);
        expect(kept).toHaveLength(CAMP_MAX_ENTRIES);
        expect(kept[0].cardID).toBe("card-0"); // 最近的一批留下
    });

    it("存储不可用时抛明确错误（调用方据此显示「本机不持久化」）", async () => {
        await expect(loadCamp(null as unknown as CampStore, NOW)).rejects.toThrow(/训练营存储不可用/);
        await expect(saveCamp({ getItem: () => null } as unknown as CampStore, emptyCamp(NOW))).rejects.toThrow(/训练营存储不可用/);
        expect(createLocalStorageCampStore({} as unknown as Storage)).toBeNull();
    });
});

describe("WO-12 错题营写入：从误解簇同步、移出与再次进营", () => {
    it("从误解簇合并：累计次数只增不减，并带上簇归属与标题", () => {
        const previous = recordCampError(emptyCamp(NOW), { cardID: "card-a", reason: "memory-blank" }, NOW - 5 * DAY);
        const state = buildCampFromClusters([cluster()], previous, NOW);
        const cardA = state.entries.find((entry) => entry.cardID === "card-a")!;
        // 旧计数 1，本次簇 3 次摊到 2 张卡 = 2 → 取 max(1, 2) = 2
        expect(cardA.totalCount).toBe(2);
        expect(cardA.clusterIDs).toEqual(["pair:防抖__vs__节流"]);
        expect(cardA.title).toBe("防抖与节流的区别");
        expect(state.entries.find((entry) => entry.cardID === "card-b")!.totalCount).toBe(2);
    });

    it("手动移出：默认筛选不再出现，再次答错自动回到训练营", () => {
        let state = recordCampError(emptyCamp(NOW), { cardID: "card-a", reason: "memory-blank" }, NOW);
        state = removeCampEntries(state, ["card-a"], NOW + 1);
        expect(state.entries[0].removedAt).toBe(NOW + 1);
        expect(filterCamp(state, {}, NOW + 2)).toHaveLength(0);
        expect(filterCamp(state, { includeRemoved: true }, NOW + 2)).toHaveLength(1);

        state = recordCampError(state, { cardID: "card-a", reason: "step-error" }, NOW + 3);
        expect(state.entries[0].removedAt).toBeUndefined();
        expect(filterCamp(state, {}, NOW + 3)).toHaveLength(1);
        expect(state.entries[0].totalCount).toBe(2);
    });

    it("彻底删除后台账不再保留该卡", () => {
        let state = recordCampError(emptyCamp(NOW), { cardID: "card-a" }, NOW);
        state = recordCampError(state, { cardID: "card-b" }, NOW);
        state = deleteCampEntries(state, ["card-a"], NOW + 1);
        expect(state.entries.map((entry) => entry.cardID)).toEqual(["card-b"]);
    });

    it("空 cardID / 非法的错误类型不会污染台账", () => {
        const state = recordCampError(recordCampError(emptyCamp(NOW), { cardID: "  " }, NOW), { cardID: "card-a", reason: "不存在的类型" }, NOW);
        expect(state.entries).toHaveLength(1);
        expect(state.entries[0].reasons).toEqual({});
        expect(state.entries[0].totalCount).toBe(1);
    });
});

describe("WO-12 错题营筛选与分批训练", () => {
    let state: CampState = emptyCamp(NOW);
    state = recordCampError(state, { cardID: "card-a", title: "闭包", reason: "memory-blank" }, NOW - 3 * DAY);
    state = recordCampError(state, { cardID: "card-a", title: "闭包", reason: "memory-blank" }, NOW - 2 * DAY);
    state = recordCampError(state, { cardID: "card-a", title: "闭包", reason: "concept-confusion" }, NOW - DAY);
    state = recordCampError(state, { cardID: "card-b", title: "节流", reason: "step-error" }, NOW - 10 * DAY);
    state = recordCampError(state, { cardID: "card-c", title: "防抖", reason: "memory-blank" }, NOW);

    it("按错误类型 / 次数下限 / 时间窗 / 关键词 / 指定卡集合筛选", () => {
        expect(filterCamp(state, { reasons: ["memory-blank"] }, NOW).map((e) => e.cardID).sort()).toEqual(["card-a", "card-c"]);
        expect(filterCamp(state, { minCount: 3 }, NOW).map((e) => e.cardID)).toEqual(["card-a"]);
        expect(filterCamp(state, { sinceDays: 5 }, NOW).map((e) => e.cardID).sort()).toEqual(["card-a", "card-c"]);
        expect(filterCamp(state, { query: "闭包" }, NOW).map((e) => e.cardID)).toEqual(["card-a"]);
        expect(filterCamp(state, { cardIDs: ["card-c"] }, NOW).map((e) => e.cardID)).toEqual(["card-c"]);
        expect(filterCamp(state, {}, NOW)).toHaveLength(3);
    });

    it("分批训练：默认每批 10 张、次数优先、同输入同一分批", () => {
        const many = emptyCamp(NOW);
        let bulk = many;
        for (let i = 0; i < 25; i += 1) {
            bulk = recordCampError(bulk, { cardID: `card-${String(i).padStart(2, "0")}`, at: NOW - i * 1000 }, NOW);
            if (i % 3 === 0) bulk = recordCampError(bulk, { cardID: `card-${String(i).padStart(2, "0")}`, at: NOW }, NOW);
        }
        const entries = filterCamp(bulk, {}, NOW);
        const batches = planCampTrainingBatches(entries);
        expect(batches).toHaveLength(Math.ceil(25 / CAMP_DEFAULT_BATCH_SIZE));
        expect(batches.every((batch) => batch.length <= CAMP_DEFAULT_BATCH_SIZE)).toBe(true);
        expect(batches.flat()).toHaveLength(25);
        // 次数最多的卡排在第一批最前
        const busiest = [...entries].sort((a, b) => b.totalCount - a.totalCount || b.lastSeenAt - a.lastSeenAt)[0];
        expect(batches[0][0].cardID).toBe(busiest.cardID);
        // 可复现：同一输入 → 同一分批
        expect(planCampTrainingBatches(entries)).toEqual(batches);
    });

    it("分批大小可调、最近优先排序生效", () => {
        const entries = filterCamp(state, {}, NOW);
        const recent = planCampTrainingBatches(entries, { batchSize: 1, order: "recent-desc" });
        expect(recent).toHaveLength(3);
        expect(recent[0][0].cardID).toBe("card-c");
        expect(recent[1][0].cardID).toBe("card-a");
    });

    it("campStats 汇总卡数/总错误数/各类型计数", () => {
        const stats = campStats(state);
        expect(stats.cards).toBe(3);
        expect(stats.totalErrors).toBe(5);
        expect(stats.reasons["memory-blank"]).toBe(3);
        expect(stats.reasons["step-error"]).toBe(1);
        expect(stats.lastSeenAt).toBe(NOW);
    });
});

describe("WO-12 错题营编解码稳定性", () => {
    it("serialize → parse 往返无损（含中文标题与多错误类型）", () => {
        let state = recordCampError(emptyCamp(NOW), { cardID: "card-a", title: "闭包与作用域", reason: "memory-blank" }, NOW);
        state = recordCampError(state, { cardID: "card-a", reason: "concept-confusion" }, NOW + 1);
        const roundTrip = parseCamp(serializeCamp(state));
        expect(roundTrip.entries).toEqual(state.entries);
    });

    it("空字符串/非对象输入都回退空台账", () => {
        expect(parseCamp("").entries).toEqual([]);
        expect(parseCamp(null).entries).toEqual([]);
        expect(parseCamp(42).entries).toEqual([]);
        expect(parseCamp({ version: 1, entries: "oops" }).entries).toEqual([]);
    });
});
