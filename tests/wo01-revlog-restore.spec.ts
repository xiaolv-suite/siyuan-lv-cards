/**
 * WO-01 数据安全：手动备份 → 删分片 → 还原不复活，以及清空复习记录时同步删净分片。
 *
 * 覆盖 roadmap v4 WO-01 第 ① 项（去掉与 WO-04 串行的手动备份 flush 段）：
 * - core/revlog-shards.purgeRevlogShards 必须删净本机 + 他端 + 冲突副本分片，且不碰其它槽位；
 * - StorageCoordinator.restoreData（快照还原）后分片目录必须清空，重启水合不得把旧明细合并回来；
 * - SessionLifecycleService.clearRevlog / restoreBackupFromFile 同样要清分片并接 compactOwnShards。
 */
import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("@/libs/dialog", () => ({
    confirmDialogBool: vi.fn(async () => true),
    confirmDialog: vi.fn(),
    simpleDialog: vi.fn(),
    svelteDialog: vi.fn(),
    setDialogMounter: vi.fn(),
}));

const previewRestoreMock = vi.hoisted(() => vi.fn());
vi.mock("@/bootstrap/chunk-loaders", () => ({
    loadHubServices: async () => ({ previewRestore: previewRestoreMock }),
}));

import {
    MemoryRevlogShardStorage,
    loadAndMergeRevlogWithShards,
    purgeRevlogShards,
    revlogShardKey,
} from "@/core/revlog-shards";
import { createStorageCoordinator } from "@/core/storage-coordinator";
import { SessionLifecycleService } from "@/bootstrap/session-lifecycle";

const OWN_DEVICE = "dev-own";
const OTHER_DEVICE = "dev-other";

function shardFile(deviceId: string, month: string, cards: string[]) {
    return {
        v: 1,
        deviceId,
        month,
        records: cards.map((cardID, idx) => ({
            v: 1,
            eventId: `${deviceId}-${month}-${cardID}-${idx}`,
            deviceId,
            seq: idx + 1,
            op: "append" as const,
            recordedAt: `${month}-01T00:00:00.000Z`,
            entry: {
                ts: Date.parse(`${month}-01T00:00:00.000Z`),
                cardID,
                deckID: "deck-1",
                blockID: `blk-${cardID}`,
                rating: 3,
                source: "native" as const,
            },
        })),
    };
}

function legacyRevlog(cards: string[]) {
    return {
        version: 1 as const,
        entries: cards.map((cardID, idx) => ({
            ts: Date.parse("2026-10-01T00:00:00.000Z") + idx,
            cardID,
            deckID: "deck-1",
            blockID: `blk-${cardID}`,
            rating: 3 as const,
            source: "native" as const,
        })),
        days: {},
    };
}

function seedShards(storage: MemoryRevlogShardStorage) {
    storage.files.set(revlogShardKey(OWN_DEVICE, "2026-12"), shardFile(OWN_DEVICE, "2026-12", ["card-own"]));
    storage.files.set(revlogShardKey(OTHER_DEVICE, "2026-11"), shardFile(OTHER_DEVICE, "2026-11", ["card-other"]));
    storage.files.set(
        "revlog-shards/dev-own-2026-12.sync-conflict-20261210-101010-ABCDEF.json",
        shardFile(OWN_DEVICE, "2026-12", ["card-conflict"]),
    );
    // 非分片槽位：purge 绝不能误删
    storage.files.set("revlog.json", { version: 1, entries: [], days: {} });
    storage.files.set("settings.json", { theme: "dark" });
    storage.files.set("revlog.pre-shard.20261210-101010.bak.json", { schema: "revlog-bak-v1" });
}

function shardKeysOf(storage: MemoryRevlogShardStorage): string[] {
    return [...storage.files.keys()].filter((k) => k.startsWith("revlog-shards/"));
}

async function hydrate(storage: MemoryRevlogShardStorage, legacyRaw: unknown) {
    return loadAndMergeRevlogWithShards({ storage, deviceId: OWN_DEVICE, legacyRaw, migrateLegacy: false });
}

describe("WO-01 ① 备份/还原 · 分片不复活", () => {
    let storage: MemoryRevlogShardStorage;

    beforeEach(() => {
        storage = new MemoryRevlogShardStorage();
        seedShards(storage);
        previewRestoreMock.mockReset();
    });

    it("purgeRevlogShards 删净本机/他端/冲突副本分片，保留 revlog.json 与 .bak 快照", async () => {
        const result = await purgeRevlogShards(storage);

        expect(result.removedKeys.sort()).toEqual([
            "revlog-shards/dev-other-2026-11.json",
            "revlog-shards/dev-own-2026-12.json",
            "revlog-shards/dev-own-2026-12.sync-conflict-20261210-101010-ABCDEF.json",
        ].sort());
        expect(result.failedKeys).toEqual([]);
        expect(shardKeysOf(storage)).toEqual([]);
        expect(storage.files.has("revlog.json")).toBe(true);
        expect(storage.files.has("settings.json")).toBe(true);
        expect(storage.files.has("revlog.pre-shard.20261210-101010.bak.json")).toBe(true);
    });

    it("快照还原后分片目录清空，重启水合只保留还原内容（备份→删分片→还原不复活）", async () => {
        const stores: Record<string, unknown> = {
            "revlog.json": legacyRevlog(["card-own"]),
            "settings.json": { theme: "dark" },
        };
        const coordinator = createStorageCoordinator({
            loadData: async (key) => stores[key] ?? null,
            saveData: async (key, value) => { stores[key] = value; },
            getIsUnloading: () => false,
            revlogShardStorage: storage,
        });

        // 还原前：旧分片确实会被水合进来（证明测试场景真实）
        const before = await hydrate(storage, stores["revlog.json"]);
        expect([...new Set(before.revlog.entries.map((e) => e.cardID))].sort()).toEqual(["card-conflict", "card-other", "card-own"].sort());

        const restored = legacyRevlog(["card-restored"]);
        const ok = await coordinator.restoreData({ stores: { "revlog.json": restored } });
        expect(ok).toBe(true);
        expect(stores["revlog.json"]).toEqual(restored);
        expect(shardKeysOf(storage)).toEqual([]);

        // 重启水合：旧记录（含他端分片/冲突副本）不得复活
        const after = await hydrate(storage, stores["revlog.json"]);
        expect(after.revlog.entries.map((e) => e.cardID)).toEqual(["card-restored"]);
    });

    it("clearRevlog 删净含他端在内的全部分片，并把元数据 shardKeys 归零", async () => {
        const saved: Array<[string, unknown]> = [];
        const plugin: any = {
            revlog: legacyRevlog(["card-own"]),
            persistedRevlogSnapshot: legacyRevlog(["card-own"]),
            revlogMutationVersion: 0,
            storageCoordinator: {
                save: async (key: string, value: unknown) => { saved.push([key, value]); },
            },
            refreshDueBadge: vi.fn(),
            showNotice: vi.fn(),
            toastStorageFail: vi.fn(),
            i18n: { settingsSaved: "已保存" },
            disposerRegistry: { register: vi.fn() },
            isUnloading: false,
        };
        const service = new SessionLifecycleService(plugin);
        service.getShardStorage = () => storage;

        await service.clearRevlog();

        expect(shardKeysOf(storage)).toEqual([]);
        expect(plugin.revlog.entries).toEqual([]);
        const meta = saved.find(([key]) => key === "revlog.json")?.[1] as any;
        expect(meta?.shardKeys).toEqual([]);
        // 清空后重启水合也不会复活任何旧明细
        const after = await hydrate(storage, { version: 2, sharded: true, entries: [] });
        expect(after.revlog.entries).toEqual([]);
    });

    it("restoreBackupFromFile 还原后清分片并压缩本机墓碑，旧明细不复活", async () => {
        const stores: Record<string, unknown> = {
            "revlog.json": legacyRevlog(["card-own"]),
            "settings.json": { theme: "dark" },
        };
        const restored = legacyRevlog(["card-restored"]);
        previewRestoreMock.mockReturnValue({
            ok: true,
            files: { "revlog.json": restored },
            perKey: [{ key: "revlog.json", action: "replace" }],
            summary: { replace: 1, add: 0, unchanged: 0 },
            createdAt: Date.now(),
        });
        const compactSpy = vi.fn(async () => ({ compactedKeys: [], removedRecords: 0 }));
        const plugin: any = {
            revlog: legacyRevlog(["card-own"]),
            persistedRevlogSnapshot: legacyRevlog(["card-own"]),
            revlogMutationVersion: 0,
            constructor: { STORE_KEYS: ["revlog.json"] },
            ensureTier2Loaded: async () => {},
            readAllStores: async () => ({ ...stores }),
            applyLoadedStores: async (loaded: Record<string, unknown>) => { Object.assign(stores, loaded); },
            storageCoordinator: {
                save: async (key: string, value: unknown) => { stores[key] = value; },
            },
            refreshDueBadge: vi.fn(),
            showNotice: vi.fn(),
            toastStorageFail: vi.fn(),
            i18n: { backup: { restoreDone: "已还原" } },
            disposerRegistry: { register: vi.fn() },
            isUnloading: false,
        };
        const service = new SessionLifecycleService(plugin);
        service.getShardStorage = () => storage;
        service.compactOwnShards = compactSpy;

        await service.restoreBackupFromFile(JSON.stringify({ stores: { "revlog.json": restored } }));

        expect(stores["revlog.json"]).toEqual(restored);
        expect(shardKeysOf(storage)).toEqual([]);
        expect(compactSpy).toHaveBeenCalledTimes(1);

        const after = await hydrate(storage, stores["revlog.json"]);
        expect(after.revlog.entries.map((e) => e.cardID)).toEqual(["card-restored"]);
    });
});
