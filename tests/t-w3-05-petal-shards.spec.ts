import { describe, expect, it } from "vitest";
import { createStorageCoordinator } from "@/core/storage-coordinator";
import { MemoryRevlogShardStorage } from "@/core/revlog-shards";
import {
    PETAL_SHARD_DIR,
    SHARDED_PETAL_KEYS,
    buildPetalShardKey,
    loadAndMergePetalSlot,
} from "@/core/petal-shards";
import {
    ERROR_TAGS_DATA,
    EXAM_PLANS_DATA,
    INBOX_DATA,
    PROGRESSIVE_QUEUE_DATA,
    READING_POSITIONS_DATA,
} from "@/bootstrap/storage-keys";
import type { InboxData } from "@/core/inbox";
import type { ErrorTagsData } from "@/core/error-reasons";
import type { ExamPlansData } from "@/core/exam";
import type { ProgressiveQueueData, ReadingPositionData } from "@/core/incremental-learning";

function createDualDeviceEnv(initialLegacy: Record<string, unknown> = {}) {
    const legacyFiles = new Map<string, unknown>();
    const legacyWrites: Array<{ key: string; device: string }> = [];
    for (const [k, v] of Object.entries(initialLegacy)) {
        legacyFiles.set(k, JSON.parse(JSON.stringify(v)));
    }
    const sharedShardStorage = new MemoryRevlogShardStorage();
    let clock = 1_760_000_000_000;
    const nextTick = () => {
        clock += 100;
        return clock;
    };

    const makeDevice = (deviceId: string) =>
        createStorageCoordinator({
            pluginName: "siyuan-lv-cards",
            loadData: async (key) => {
                const raw = legacyFiles.get(key);
                return raw === undefined ? null : JSON.parse(JSON.stringify(raw));
            },
            saveData: async (key, data) => {
                legacyWrites.push({ key, device: deviceId });
                legacyFiles.set(key, JSON.parse(JSON.stringify(data)));
            },
            getIsUnloading: () => false,
            petalShardStorage: sharedShardStorage,
            petalShardDeviceId: deviceId,
            petalShardNow: nextTick,
        });

    return {
        legacyFiles,
        legacyWrites,
        sharedShardStorage,
        devA: makeDevice("device-alpha"),
        devB: makeDevice("device-beta"),
        devC: makeDevice("device-gamma"),
    };
}

describe("T-W3-05 · 高频 petal JSON 分片存储（多端并发写入 0 整包覆盖）", () => {
    it("双端并发写入 5 类高频槽位：各自仅写专属分片、0 整包覆盖旧文件、合并后双端数据 100% 保留", async () => {
        const today = new Date().toISOString().slice(0, 10);
        const env = createDualDeviceEnv({
            [INBOX_DATA]: {
                version: 1,
                items: [{ blockID: "blk-base", status: "inbox", addedAt: 1000, updatedAt: 1000 }],
            } satisfies InboxData,
            [ERROR_TAGS_DATA]: {
                version: 1,
                tags: [{ cardID: "card-base", reason: "memory-blank", date: today }],
            } satisfies ErrorTagsData,
            [EXAM_PLANS_DATA]: {
                version: 1,
                plans: [{
                    id: "plan-base",
                    name: "基线考试",
                    examDate: "2027-06-01",
                    scopeKind: "all",
                    scopeId: "",
                    scopeName: "全部",
                    cramDays: 7,
                    enabled: true,
                    createdAt: 1000,
                }],
            } satisfies ExamPlansData,
            [PROGRESSIVE_QUEUE_DATA]: {
                version: 1,
                extracts: [{
                    id: "ext-base",
                    content: "基线摘录",
                    source: "manual",
                    status: "rough",
                    tags: [],
                    manualPriority: 0,
                    sourceWeight: 0.9,
                    pinned: false,
                    demoted: false,
                    dueAt: 1000,
                    createdAt: 1000,
                    updatedAt: 1000,
                }],
            } satisfies ProgressiveQueueData,
            [READING_POSITIONS_DATA]: {
                version: 1,
                positions: {
                    "doc-base": { docId: "doc-base", kind: "scroll", scrollRatio: 0.25, updatedAt: 1000 },
                },
            } satisfies ReadingPositionData,
        });

        // 1) 双端并发启动读取同一份旧单文件基线
        const loadedA = await env.devA.readAllStores();
        const loadedB = await env.devB.readAllStores();

        // 2) Device A 离线写入 5 槽各自一条新数据
        const inboxA = loadedA[INBOX_DATA] as InboxData;
        await env.devA.save(INBOX_DATA, {
            version: 1,
            items: [...inboxA.items, { blockID: "blk-from-a", status: "staged", addedAt: 2000, updatedAt: 2000 }],
        });

        const errA = loadedA[ERROR_TAGS_DATA] as ErrorTagsData;
        await env.devA.save(ERROR_TAGS_DATA, {
            version: 1,
            tags: [...errA.tags, { cardID: "card-a", reason: "concept-confusion", date: today }],
        });

        const plansA = loadedA[EXAM_PLANS_DATA] as ExamPlansData;
        await env.devA.save(EXAM_PLANS_DATA, {
            version: 1,
            plans: [...plansA.plans, {
                id: "plan-a",
                name: "设备 A 考试",
                examDate: "2027-07-01",
                scopeKind: "all",
                scopeId: "",
                scopeName: "全部",
                cramDays: 5,
                enabled: true,
                createdAt: 2000,
            }],
        });

        const queueA = loadedA[PROGRESSIVE_QUEUE_DATA] as ProgressiveQueueData;
        await env.devA.save(PROGRESSIVE_QUEUE_DATA, {
            version: 1,
            extracts: [...queueA.extracts, {
                id: "ext-a",
                content: "设备 A 粗摘录",
                source: "glean",
                status: "rough",
                tags: ["a"],
                manualPriority: 1,
                sourceWeight: 1.1,
                pinned: false,
                demoted: false,
                dueAt: 2000,
                createdAt: 2000,
                updatedAt: 2000,
            }],
        });

        const posA = loadedA[READING_POSITIONS_DATA] as ReadingPositionData;
        await env.devA.save(READING_POSITIONS_DATA, {
            version: 1,
            positions: {
                ...posA.positions,
                "doc-a": { docId: "doc-a", kind: "scroll", scrollRatio: 0.6, updatedAt: 2000 },
            },
        });

        // 3) Device B 在尚未拉取 Device A 改动前，基于旧快照并发写入 5 槽各自一条新数据
        const inboxB = loadedB[INBOX_DATA] as InboxData;
        await env.devB.save(INBOX_DATA, {
            version: 1,
            items: [...inboxB.items, { blockID: "blk-from-b", status: "selected", addedAt: 2100, updatedAt: 2100 }],
        });

        const errB = loadedB[ERROR_TAGS_DATA] as ErrorTagsData;
        await env.devB.save(ERROR_TAGS_DATA, {
            version: 1,
            tags: [...errB.tags, { cardID: "card-b", reason: "step-error", date: today }],
        });

        const plansB = loadedB[EXAM_PLANS_DATA] as ExamPlansData;
        await env.devB.save(EXAM_PLANS_DATA, {
            version: 1,
            plans: [...plansB.plans, {
                id: "plan-b",
                name: "设备 B 考试",
                examDate: "2027-08-01",
                scopeKind: "deck",
                scopeId: "deck-1",
                scopeName: "英语",
                cramDays: 10,
                enabled: true,
                createdAt: 2100,
            }],
        });

        const queueB = loadedB[PROGRESSIVE_QUEUE_DATA] as ProgressiveQueueData;
        await env.devB.save(PROGRESSIVE_QUEUE_DATA, {
            version: 1,
            extracts: [...queueB.extracts, {
                id: "ext-b",
                content: "设备 B 粗摘录",
                source: "inbox",
                status: "confirmed",
                tags: ["b"],
                manualPriority: 2,
                sourceWeight: 1,
                pinned: true,
                demoted: false,
                dueAt: 2100,
                createdAt: 2100,
                updatedAt: 2100,
            }],
        });

        const posB = loadedB[READING_POSITIONS_DATA] as ReadingPositionData;
        await env.devB.save(READING_POSITIONS_DATA, {
            version: 1,
            positions: {
                ...posB.positions,
                "doc-b": { docId: "doc-b", kind: "pdf", scrollRatio: 0.4, page: 12, totalPages: 40, updatedAt: 2100 },
            },
        });

        // 断言 ①：0 整包覆写 —— 5 个共享根文件一次 saveData 都未被触发
        expect(env.legacyWrites).toEqual([]);

        // 断言 ②：每端仅写入自己的设备分片，物理隔离（5 槽 × 2 设备 = 10 分片）
        for (const key of SHARDED_PETAL_KEYS) {
            expect(env.sharedShardStorage.files.has(buildPetalShardKey(key, "device-alpha"))).toBe(true);
            expect(env.sharedShardStorage.files.has(buildPetalShardKey(key, "device-beta"))).toBe(true);
        }
        expect(env.sharedShardStorage.files.size).toBe(10);

        // 断言 ③：任意设备（含第三台设备 C）重读后，基线 + 设备 A + 设备 B 全部无损合并
        const merged = await env.devC.readAllStores();
        expect((merged[INBOX_DATA] as InboxData).items.map((x) => x.blockID).sort()).toEqual([
            "blk-base",
            "blk-from-a",
            "blk-from-b",
        ]);
        expect((merged[ERROR_TAGS_DATA] as ErrorTagsData).tags.map((x) => x.cardID).sort()).toEqual([
            "card-a",
            "card-b",
            "card-base",
        ]);
        expect((merged[EXAM_PLANS_DATA] as ExamPlansData).plans.map((x) => x.id).sort()).toEqual([
            "plan-a",
            "plan-b",
            "plan-base",
        ]);
        expect((merged[PROGRESSIVE_QUEUE_DATA] as ProgressiveQueueData).extracts.map((x) => x.id).sort()).toEqual([
            "ext-a",
            "ext-b",
            "ext-base",
        ]);
        expect(Object.keys((merged[READING_POSITIONS_DATA] as ReadingPositionData).positions).sort()).toEqual([
            "doc-a",
            "doc-b",
            "doc-base",
        ]);
    });

    it("并发删除与并发更新互不覆盖：设备 A 更新条目 1、设备 B 删除条目 2，合并后同时生效", async () => {
        const env = createDualDeviceEnv({
            [INBOX_DATA]: {
                version: 1,
                items: [
                    { blockID: "blk-1", status: "inbox", addedAt: 100, updatedAt: 100 },
                    { blockID: "blk-2", status: "inbox", addedAt: 200, updatedAt: 200 },
                ],
            } satisfies InboxData,
        });

        await env.devA.readAllStores();
        await env.devB.readAllStores();

        // 设备 A 修改 blk-1 状态为 selected，保留 blk-2
        await env.devA.save(INBOX_DATA, {
            version: 1,
            items: [
                { blockID: "blk-1", status: "selected", addedAt: 100, updatedAt: 500 },
                { blockID: "blk-2", status: "inbox", addedAt: 200, updatedAt: 200 },
            ],
        });

        // 设备 B 删除 blk-2，未改动 blk-1
        await env.devB.save(INBOX_DATA, {
            version: 1,
            items: [
                { blockID: "blk-1", status: "inbox", addedAt: 100, updatedAt: 100 },
            ],
        });

        const merged = (await env.devC.readAllStores())[INBOX_DATA] as InboxData;
        expect(merged.items).toHaveLength(1);
        expect(merged.items[0].blockID).toBe("blk-1");
        expect(merged.items[0].status).toBe("selected");
    });

    it("同步冲突副本（sync-conflict）自动纳入合并且可确定性收敛", async () => {
        const storage = new MemoryRevlogShardStorage();
        await storage.writeJson(`${PETAL_SHARD_DIR}/inbox--dev-a.json`, {
            v: 1,
            slot: "inbox",
            deviceId: "dev-a",
            updatedAt: 1000,
            entries: {
                "blk-1": { value: { blockID: "blk-1", status: "inbox", addedAt: 100, updatedAt: 100 }, ts: 1000, seq: 1, deviceId: "dev-a" },
            },
        });
        await storage.writeJson(`${PETAL_SHARD_DIR}/inbox--dev-a.json.sync-conflict-20261230`, {
            v: 1,
            slot: "inbox",
            deviceId: "dev-a",
            updatedAt: 2000,
            entries: {
                "blk-1": { value: { blockID: "blk-1", status: "selected", addedAt: 100, updatedAt: 2000 }, ts: 2000, seq: 2, deviceId: "dev-a" },
                "blk-conflict": { value: { blockID: "blk-conflict", status: "staged", addedAt: 200, updatedAt: 2000 }, ts: 2000, seq: 3, deviceId: "dev-a" },
            },
        });

        const res = await loadAndMergePetalSlot({
            storage,
            key: INBOX_DATA,
            legacyRaw: null,
            deviceId: "dev-a",
        });

        expect(res.conflictKeys).toEqual([`${PETAL_SHARD_DIR}/inbox--dev-a.json.sync-conflict-20261230`]);
        const items = (res.data as InboxData).items;
        expect(items.find((x) => x.blockID === "blk-1")?.status).toBe("selected");
        expect(items.find((x) => x.blockID === "blk-conflict")?.status).toBe("staged");
    });

    it("dumpData 导出全设备合并态；restoreData 仅清理被恢复槽位的旧分片", async () => {
        const env = createDualDeviceEnv({});
        await env.devA.readAllStores();
        await env.devB.readAllStores();

        await env.devA.save(INBOX_DATA, {
            version: 1,
            items: [{ blockID: "blk-a", status: "inbox", addedAt: 100, updatedAt: 100 }],
        });
        await env.devB.save(INBOX_DATA, {
            version: 1,
            items: [{ blockID: "blk-b", status: "staged", addedAt: 200, updatedAt: 200 }],
        });
        await env.devA.save(READING_POSITIONS_DATA, {
            version: 1,
            positions: { "doc-keep": { docId: "doc-keep", kind: "scroll", scrollRatio: 0.5, updatedAt: 300 } },
        });

        // dumpData 返回双端合并态
        const dump = await env.devC.dumpData();
        const dumpedInbox = (dump.stores as Record<string, unknown>)[INBOX_DATA] as InboxData;
        expect(dumpedInbox.items.map((x) => x.blockID).sort()).toEqual(["blk-a", "blk-b"]);

        // 仅恢复 inbox.json：inbox 分片被删净，未恢复的 reading-positions 分片保留
        const ok = await env.devC.restoreData({
            stores: {
                [INBOX_DATA]: {
                    version: 1,
                    items: [{ blockID: "blk-restored", status: "selected", addedAt: 999, updatedAt: 999 }],
                },
            },
        });
        expect(ok).toBe(true);
        const afterRestore = await env.devC.readAllStores();
        expect((afterRestore[INBOX_DATA] as InboxData).items.map((x) => x.blockID)).toEqual(["blk-restored"]);
        expect(Object.keys((afterRestore[READING_POSITIONS_DATA] as ReadingPositionData).positions)).toEqual(["doc-keep"]);
    });
});
