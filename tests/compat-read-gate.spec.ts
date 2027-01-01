import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import {
    SETTINGS_COMPAT_VERSIONS,
    SETTINGS_STORAGE_SCHEMA_VERSION,
    REVLOG_COMPAT_VERSIONS,
    REVLOG_STORAGE_SCHEMA_VERSION,
    createCompatQuarantine,
    migrateRevlogStorage,
    parseRevlogStorageCompat,
    parseSettingsStorageCompat,
} from "../src/core/compat-read-gate";
import { applyTier1PluginStores } from "../src/bootstrap/storage-loader";
import { SETTINGS_DATA, REVLOG_DATA } from "../src/bootstrap/storage-keys";
import { defaultSettings, normalizeSettings } from "../src/core/settings";
import { normalizeRevlog } from "../src/core/revlog";
import { loadAndMergeRevlogWithShards, MemoryRevlogShardStorage } from "../src/core/revlog-shards";

const FIXTURE_DIR = path.join(import.meta.dirname, "fixtures", "compat");
const readFixture = (name: string): string => fs.readFileSync(path.join(FIXTURE_DIR, name), "utf8");

const settingsV2026120 = readFixture("settings-v1-v2026.12.0.json");
const settingsV20261275 = readFixture("settings-v1-v2026.12.75.json");
const revlogV1Legacy = readFixture("revlog-v1-legacy.json");
const revlogV2ShardedMeta = readFixture("revlog-v2-sharded-meta.json");

function makeCompatPlugin() {
    const save = vi.fn(async (_key: string, _data: unknown) => {});
    return {
        plugin: {
            storageCoordinator: {
                save,
                markSlotReadOnly: vi.fn(),
                isSlotReadOnly: () => false,
                rememberPersisted: vi.fn(),
            },
        } as any,
        save,
    };
}

describe("四原语第二批 · 兼容读门禁（settings/revlog 历史版本真快照）", () => {
    it("schema 版本盘点与仓内历史一致：settings 仅 v1，revlog v1(legacy)->v2(sharded)", () => {
        expect(SETTINGS_STORAGE_SCHEMA_VERSION).toBe(1);
        expect(SETTINGS_COMPAT_VERSIONS).toEqual([]);
        expect(REVLOG_STORAGE_SCHEMA_VERSION).toBe(2);
        expect(REVLOG_COMPAT_VERSIONS).toEqual([1]);
        // 仓内不存在 v0（N-2）或 settings v2；fixture 覆盖全部实际历史版本。
        const oldSettings = JSON.parse(settingsV2026120);
        const recentSettings = JSON.parse(settingsV20261275);
        expect(oldSettings.version).toBe(1);
        expect(recentSettings.version).toBe(1);
        expect(oldSettings).toHaveProperty("xpEnabled");
        expect(oldSettings).toHaveProperty("starredCards");
        expect(oldSettings).not.toHaveProperty("reviewEngine");
        expect(recentSettings).toHaveProperty("reviewEngine");
        expect(JSON.parse(revlogV1Legacy).version).toBe(1);
        expect(JSON.parse(revlogV2ShardedMeta)).toMatchObject({ version: 2, sharded: true });
    });

    it("settings v1 历史真快照（v2026.12.0 / v2026.12.75）可被当前加载器读取，不触发隔离", async () => {
        const quarantined: unknown[] = [];
        for (const raw of [settingsV2026120, settingsV20261275]) {
            const parsed = parseSettingsStorageCompat(raw, {
                quarantine: (input) => { quarantined.push(input); return "q/should-not"; },
            });
            expect(parsed.ok).toBe(true);
            expect(parsed.code).toBe("ok");
            expect(parsed.quarantined).toBe(false);
            expect(parsed.value?.version).toBe(1);
            const normalized = normalizeSettings(parsed.value);
            expect(normalized.version).toBe(1);
            expect(normalized.dailyNewTarget).toBe(20);
            expect(normalized.dailyReviewTarget).toBe(200);
        }
        expect(quarantined).toEqual([]);

        // 真实加载链路：旧 v2026.12.0 形状可直接装配，默认值补齐且不标记只读。
        const { plugin } = makeCompatPlugin();
        await applyTier1PluginStores(plugin, { [SETTINGS_DATA]: JSON.parse(settingsV2026120) });
        expect(plugin.settings.version).toBe(1);
        expect(plugin.settings.dailyNewTarget).toBe(20);
        expect(plugin.settings.persona).toBe("custom");
        expect(plugin.settings).toHaveProperty("xpEnabled", false);
        expect(plugin.storageCoordinator.markSlotReadOnly).not.toHaveBeenCalled();
        // 历史缺省字段补齐到当前 v2027.1.0 schema 默认值。
        expect(plugin.settings.reviewEngine).toBe(defaultSettings().reviewEngine);
        expect(plugin.settings.mcpWritesEnabled).toBe(false);
    });

    it("settings 未知/未来版本与坏 JSON 一律 fail-closed、隔离原文且不覆写原槽位", async () => {
        for (const [payload, code, errorPattern] of [
            [{ version: 0, dailyNewTarget: 999 }, "schema-version-mismatch", /不匹配/],
            [{ version: 2, dailyNewTarget: 999 }, "schema-version-mismatch", /未来版本/],
            ["{broken-json", "invalid-json", /JSON 解析失败/],
        ] as const) {
            const rawText = typeof payload === "string" ? payload : JSON.stringify(payload);
            const calls: any[] = [];
            const parsed = parseSettingsStorageCompat(payload, {
                quarantine: (input) => { calls.push(input); return `q/${input.code}`; },
            });
            expect(parsed.ok).toBe(false);
            expect(parsed.code).toBe(code);
            expect(parsed.quarantined).toBe(true);
            expect(parsed.error).toMatch(errorPattern);
            expect(calls).toHaveLength(1);
            expect(calls[0].raw).toBe(rawText);
            expect(calls[0].boundary).toBe("storage-load");
        }

        // 加载链路 fail-closed：未来 settings 不应用、不落盘默认值覆盖、原槽标只读、原文进隔离。
        const { plugin, save } = makeCompatPlugin();
        await applyTier1PluginStores(plugin, {
            [SETTINGS_DATA]: { version: 2, dailyNewTarget: 999, modules: { review: false } },
        });
        expect(plugin.settings.dailyNewTarget).toBe(defaultSettings().dailyNewTarget);
        expect(plugin.settings.modules.review).toBe(defaultSettings().modules.review);
        expect(plugin.storageCoordinator.markSlotReadOnly).toHaveBeenCalledWith(
            SETTINGS_DATA,
            expect.stringContaining("settings compat gate: schema-version-mismatch"),
        );
        expect(save).not.toHaveBeenCalledWith(SETTINGS_DATA, expect.anything());
        expect(save).toHaveBeenCalledWith(
            expect.stringMatching(/^quarantine\.settings\.json\.schema-version-mismatch\..*\.json$/),
            expect.objectContaining({ code: "schema-version-mismatch", raw: expect.stringContaining('"version":2') }),
        );
        expect(plugin.compatQuarantine).toHaveLength(1);
        expect(plugin.compatQuarantine[0]).toMatchObject({ source: "settings.json", code: "schema-version-mismatch" });
    });

    it("revlog v1(legacy) 历史真快照经 compatVersions 串行 migrate 升级到 v2 并可被当前加载器迁移", async () => {
        const quarantined: unknown[] = [];
        const parsed = parseRevlogStorageCompat(revlogV1Legacy, {
            quarantine: (input) => { quarantined.push(input); return "q/should-not"; },
        });
        expect(parsed.ok).toBe(true);
        expect(parsed.code).toBe("ok");
        expect(parsed.quarantined).toBe(false);
        expect(quarantined).toEqual([]);
        expect(parsed.value?.version).toBe(2); // parser 在 migrate 返回后写入递增版本号
        expect(parsed.value?.sharded).toBe(false);
        expect((parsed.value?.entries as unknown[]).length).toBe(2);
        expect(parsed.value?.knownCards).toEqual(["card-legacy-1", "card-legacy-2"]);

        // 纯迁移步保持幂等可复算，且拒绝未知 fromVersion。
        const migrated = migrateRevlogStorage(1, JSON.parse(revlogV1Legacy)) as Record<string, unknown>;
        expect(migrated.version).toBe(1);
        expect((migrated.entries as unknown[]).length).toBe(2);
        expect(() => migrateRevlogStorage(0, {})).toThrow(/unsupported revlog storage schema v0/);

        // 当前分片加载器可直接消费迁移后的 v2 中间态，把 v1 条目迁入写月分片并保留原条目。
        const storage = new MemoryRevlogShardStorage();
        const merged = await loadAndMergeRevlogWithShards({
            storage,
            deviceId: "dev-compat",
            legacyRaw: parsed.value,
            now: Date.UTC(2026, 11, 2, 10, 0, 0),
            migrateLegacy: true,
        });
        expect(merged.report.originalCount).toBe(2);
        expect(merged.report.migratedCount).toBe(2);
        expect(merged.report.reconciled).toBe(true);
        expect(merged.revlog.entries.map((entry) => entry.cardID)).toEqual(["card-legacy-1", "card-legacy-2"]);
        expect((await storage.listKeys("revlog-shards/")).some((key) => key.includes("dev-compat-"))).toBe(true);

        // applyTier1PluginStores 走 sessionService 时收到的是已迁移到 v2 且保留 entries 的对象。
        const { plugin } = makeCompatPlugin();
        const hydrate = vi.fn(async (raw: any) => {
            plugin.revlog = normalizeRevlog(raw);
            return { migratedCount: 2 };
        });
        plugin.sessionService = { hydrateRevlogShards: hydrate };
        await applyTier1PluginStores(plugin, { [REVLOG_DATA]: JSON.parse(revlogV1Legacy) });
        expect(hydrate).toHaveBeenCalledTimes(1);
        const handed = hydrate.mock.calls[0][0];
        expect(handed.version).toBe(2);
        expect(handed.sharded).toBe(false);
        expect(handed.entries).toHaveLength(2);
        expect(plugin.revlog.entries).toHaveLength(2);
    });

    it("revlog v2 分片元数据历史真快照可直接被当前加载器读取", async () => {
        const parsed = parseRevlogStorageCompat(revlogV2ShardedMeta);
        expect(parsed.ok).toBe(true);
        expect(parsed.code).toBe("ok");
        expect(parsed.value?.version).toBe(2);
        expect(parsed.value?.sharded).toBe(true);
        expect(parsed.value?.entries).toEqual([]);
        expect(parsed.value?.shardKeys).toEqual(["revlog-shards/dev-cards-2026-11.json"]);

        const { plugin } = makeCompatPlugin();
        const hydrate = vi.fn(async (raw: any) => {
            plugin.revlog = normalizeRevlog(raw);
            return { migratedCount: 0 };
        });
        plugin.sessionService = { hydrateRevlogShards: hydrate };
        await applyTier1PluginStores(plugin, { [REVLOG_DATA]: JSON.parse(revlogV2ShardedMeta) });
        expect(hydrate).toHaveBeenCalledTimes(1);
        expect(hydrate.mock.calls[0][0]).toMatchObject({ version: 2, sharded: true });
        expect(plugin.storageCoordinator.markSlotReadOnly).not.toHaveBeenCalled();
    });

    it("revlog 未知/未来版本与坏 JSON 一律 fail-closed、隔离原文且不触发分片迁移", async () => {
        for (const [payload, code, errorPattern] of [
            [{ version: 0, entries: [] }, "schema-version-mismatch", /不匹配/],
            [{ version: 3, sharded: true, entries: [] }, "schema-version-mismatch", /未来版本/],
            [{ version: "2", entries: [] }, "schema-version-mismatch", /不合法/],
            ["{broken-json", "invalid-json", /JSON 解析失败/],
        ] as const) {
            const calls: any[] = [];
            const parsed = parseRevlogStorageCompat(payload, {
                quarantine: (input) => { calls.push(input); return `q/${input.code}`; },
            });
            expect(parsed.ok).toBe(false);
            expect(parsed.code).toBe(code);
            expect(parsed.quarantined).toBe(true);
            expect(parsed.error).toMatch(errorPattern);
            expect(calls).toHaveLength(1);
            expect(calls[0].source).toBe("revlog.json");
        }

        const { plugin, save } = makeCompatPlugin();
        const hydrate = vi.fn(async () => ({ migratedCount: 99 }));
        plugin.sessionService = { hydrateRevlogShards: hydrate };
        await applyTier1PluginStores(plugin, {
            [REVLOG_DATA]: { version: 3, sharded: true, entries: [{ cardID: "future-card" }] },
        });
        expect(hydrate).not.toHaveBeenCalled();
        expect(plugin.revlog.entries).toEqual([]);
        expect(plugin.storageCoordinator.markSlotReadOnly).toHaveBeenCalledWith(
            REVLOG_DATA,
            expect.stringContaining("revlog compat gate: schema-version-mismatch"),
        );
        expect(save).not.toHaveBeenCalledWith(REVLOG_DATA, expect.anything());
        expect(save).toHaveBeenCalledWith(
            expect.stringMatching(/^quarantine\.revlog\.json\.schema-version-mismatch\..*\.json$/),
            expect.objectContaining({ code: "schema-version-mismatch", raw: expect.stringContaining('"version":3') }),
        );
        expect(plugin.compatQuarantine.some((entry: any) => entry.source === "revlog.json")).toBe(true);
    });

    it("createCompatQuarantine 在无 storageCoordinator 时仍记录内存隔离并可注入 saveHook", () => {
        const hook = vi.fn(async () => {});
        const plugin: any = { saveCompatQuarantine: hook };
        const quarantine = createCompatQuarantine(plugin, () => Date.UTC(2027, 0, 2, 12, 0, 0));
        const result = parseSettingsStorageCompat("{bad", { quarantine });
        expect(result.ok).toBe(false);
        expect(result.quarantined).toBe(true);
        expect(result.quarantinePath).toMatch(/^quarantine\.settings\.json\.invalid-json\.2027-01-02T12-00-00-000Z\.json$/);
        expect(hook).toHaveBeenCalledTimes(1);
        expect(plugin.compatQuarantine).toHaveLength(1);
        expect(plugin.compatQuarantine[0].raw).toBe("{bad");
    });
});
