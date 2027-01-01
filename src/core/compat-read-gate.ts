/**
 * 兼容读门禁（四原语第二批）：宿主持久化 schema 的版本读取边界。
 *
 * 复用 kit 的 lv-boundary-schema（parseLvStorageBoundary）：
 * - settings.json：schema version 1（仓内全部历史版本仅 v1，无更早版本）；
 * - revlog.json：当前 schema version 2（分片元数据），兼容版本 v1（分片前单文件整包 revlog）；
 *   命中 compatVersions 时按版本号串行 migrate 升级到 v2，再交给既有 shard hydrate/normalize 流程；
 * - 未知版本（如 v0）与未来版本（如 settings v2、revlog v3）一律 fail-closed 并隔离原文；
 * - 隔离回调把原文落到独立 quarantine.*.json（并记录在 plugin.compatQuarantine），不覆盖原槽位。
 *
 * 旧/缺失 version 字段的载荷按 v1 兼容（与既有 normalizeSettings / normalizeRevlog 语义一致），
 * 避免历史测试夹具或极端残缺文件因缺字段被误判；显式出现的非法/陌生版本仍严格 fail-closed。
 */
import {
    parseLvStorageBoundary,
    type LvBoundaryMigrator,
    type LvBoundaryParseResult,
    type LvBoundaryQuarantine,
    type LvSchema,
} from "@/libs/core/lv-boundary-schema";
import { SETTINGS_VERSION } from "@/core/settings";
import { sanitizeLvUserError } from "@/libs/lv-notice-kit";

export const SETTINGS_STORAGE_SCHEMA_VERSION = SETTINGS_VERSION;
export const REVLOG_STORAGE_SCHEMA_VERSION = 2;
/** revlog 全部历史 schema 版本：v1 分片前单文件 -> v2 分片元数据。N-2（v0）在仓内从未存在。 */
export const REVLOG_COMPAT_VERSIONS: readonly number[] = [1];
/** settings 历史 schema 版本仅 v1（全部历史版本），无更低兼容版本。 */
export const SETTINGS_COMPAT_VERSIONS: readonly number[] = [];

const SETTINGS_STORAGE_SCHEMA: LvSchema = {
    type: "object",
    required: ["version"],
    properties: {
        version: { type: "number", integer: true, min: 1 },
    },
    additionalProperties: true,
};

const REVLOG_STORAGE_SCHEMA: LvSchema = {
    type: "object",
    required: ["version"],
    properties: {
        version: { type: "number", integer: true, min: 1 },
        entries: { type: "array", optional: true, items: { type: "unknown" } },
        days: { type: "object", optional: true, additionalProperties: { type: "unknown" } },
        knownCards: { type: "array", optional: true, items: { type: "string" } },
        sharded: { type: "boolean", optional: true },
        shardKeys: { type: "array", optional: true, items: { type: "string" } },
        preShardDays: { type: "object", optional: true, additionalProperties: { type: "unknown" } },
        lastMigrationReport: { type: "unknown", optional: true },
    },
    additionalProperties: true,
};

export interface CompatStorageOptions {
    source?: string;
    quarantine?: LvBoundaryQuarantine;
}

export interface CompatQuarantineRecord {
    file: string;
    source: string;
    code: string;
    reason: string;
    issues: readonly unknown[];
    raw: string;
    capturedAt: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
    return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** 缺失 version 的旧/残缺载荷按 fallbackVersion 兼容；显式版本（含非法值）原样交给边界校验。 */
function normalizeLegacyPayloadInput(raw: unknown, fallbackVersion: number): unknown {
    if (isPlainRecord(raw) && !Object.prototype.hasOwnProperty.call(raw, "version")) {
        return { ...raw, version: fallbackVersion };
    }
    if (typeof raw === "string" && raw.trim()) {
        try {
            const parsed = JSON.parse(raw);
            if (isPlainRecord(parsed) && !Object.prototype.hasOwnProperty.call(parsed, "version")) {
                return JSON.stringify({ ...parsed, version: fallbackVersion });
            }
        } catch {
            // 非 JSON 原文原样交给 lv-boundary-schema 产出 invalid-json 并隔离。
            return raw;
        }
    }
    return raw;
}

function toBoundaryRaw(input: unknown): unknown {
    if (typeof input === "string" || input === undefined || input === null) return input;
    try {
        return JSON.stringify(input);
    } catch {
        return input;
    }
}

/** 解析 settings.json 兼容读边界（version=1）。 */
export function parseSettingsStorageCompat(
    raw: unknown,
    options: CompatStorageOptions = {},
): LvBoundaryParseResult<Record<string, unknown>> {
    const normalized = normalizeLegacyPayloadInput(raw, SETTINGS_STORAGE_SCHEMA_VERSION);
    return parseLvStorageBoundary<Record<string, unknown>>(
        toBoundaryRaw(normalized),
        SETTINGS_STORAGE_SCHEMA,
        {
            source: options.source || "settings.json",
            expectedSchemaVersion: SETTINGS_STORAGE_SCHEMA_VERSION,
            schemaVersionField: "version",
            compatVersions: SETTINGS_COMPAT_VERSIONS,
            quarantine: options.quarantine,
        },
    );
}

/** revlog.json v1 -> v2 的纯迁移步（串行链由 lv-boundary-schema 按版本号逐级调用）。 */
export function migrateRevlogStorage(fromVersion: number, value: unknown): unknown {
    if (fromVersion === 1) {
        const record = isPlainRecord(value) ? value : {};
        const entries = Array.isArray(record.entries) ? record.entries : [];
        const days = isPlainRecord(record.days) ? record.days : {};
        const knownCards = Array.isArray(record.knownCards)
            ? record.knownCards.filter((card): card is string => typeof card === "string")
            : [];
        // 保留 entries 交给既有 loadAndMergeRevlogWithShards 迁入写月分片；版本号由边界解析器写入 v2。
        return { ...record, entries, days, knownCards, sharded: false };
    }
    throw new Error(`unsupported revlog storage schema v${fromVersion}`);
}

const REVLOG_MIGRATOR: LvBoundaryMigrator = (fromVersion, value) => migrateRevlogStorage(fromVersion, value);

/** 解析 revlog.json 兼容读边界（current=2，兼容 v1 -> v2 串行迁移）。 */
export function parseRevlogStorageCompat(
    raw: unknown,
    options: CompatStorageOptions = {},
): LvBoundaryParseResult<Record<string, unknown>> {
    const normalized = normalizeLegacyPayloadInput(raw, 1);
    return parseLvStorageBoundary<Record<string, unknown>>(
        toBoundaryRaw(normalized),
        REVLOG_STORAGE_SCHEMA,
        {
            source: options.source || "revlog.json",
            expectedSchemaVersion: REVLOG_STORAGE_SCHEMA_VERSION,
            schemaVersionField: "version",
            compatVersions: REVLOG_COMPAT_VERSIONS,
            migrate: REVLOG_MIGRATOR,
            quarantine: options.quarantine,
        },
    );
}

/**
 * 隔离回调工厂：失败原文落到独立 quarantine.*.json（独立 key，不覆盖原槽位），
 * 同时记入 plugin.compatQuarantine 供诊断；写入失败不覆盖原始 fail-closed 结果。
 */
export function createCompatQuarantine(
    plugin: unknown,
    now: () => number = Date.now,
): LvBoundaryQuarantine {
    return (input) => {
        const capturedAt = new Date(now()).toISOString();
        const safeSource = String(input.source || "storage").replace(/[^A-Za-z0-9._-]/g, "_");
        const stamp = capturedAt.replace(/[:.]/g, "-");
        const file = `quarantine.${safeSource}.${input.code}.${stamp}.json`;
        const record: CompatQuarantineRecord = {
            file,
            source: input.source,
            code: input.code,
            reason: input.reason,
            issues: input.issues,
            raw: input.raw,
            capturedAt,
        };
        const host = isPlainRecord(plugin) ? plugin as Record<string, unknown> : null;
        if (host) {
            const existing = Array.isArray(host.compatQuarantine) ? host.compatQuarantine as unknown[] : [];
            existing.push(record);
            host.compatQuarantine = existing;
        }
        try {
            const coordinator = host?.storageCoordinator as { save?: (key: string, data: unknown) => unknown } | undefined;
            if (coordinator && typeof coordinator.save === "function") {
                const result = coordinator.save(file, record);
                if (result && typeof (result as Promise<unknown>).catch === "function") {
                    void (result as Promise<unknown>).catch(() => {});
                }
                return file;
            }
            const saveHook = host?.saveCompatQuarantine as ((key: string, data: unknown) => unknown) | undefined;
            if (typeof saveHook === "function") {
                const result = saveHook(file, record);
                if (result && typeof (result as Promise<unknown>).catch === "function") {
                    void (result as Promise<unknown>).catch(() => {});
                }
                return file;
            }
        } catch (error) {
            const message = sanitizeLvUserError(error);
            if (host) {
                const errors = Array.isArray(host.compatQuarantineErrors) ? host.compatQuarantineErrors as unknown[] : [];
                errors.push({ file, error: message });
                host.compatQuarantineErrors = errors;
            }
            return "";
        }
        return file;
    };
}
