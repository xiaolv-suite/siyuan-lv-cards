import { sanitizeLvUserError } from "@/libs/lv-notice-kit";
/**
 * 小驴闪卡 · Revlog 按设备写月分片存储与无损迁移引擎 (Wave 1B)
 *
 * 核心设计（对齐全生态 lv-diary-envelope & DecksMD 架构）：
 * 1. 分片键：(deviceId, YYYY-MM)，其中 YYYY-MM 严格取写入月 recordedAt（绝不取业务时间）；
 * 2. 写合并与刷盘：普通评分/撤销 2s 或 10 条合并 flush；关键操作（清空/重置/恢复/卸载）即时 flush；
 * 3. 设备隔离：每设备只写、只压缩自身分片，物理消除多端同步 LWW 静默覆盖；
 * 4. 冲突自愈：自动扫描并幂等重放 sync-conflict / 冲突副本，消费后清理；
 * 5. 无损迁移与对账：迁入前保留 30 天 .bak 快照（含 SHA-256）；支持旧 revlog.json + 全设备分片双读去重合并；输出结构化对账单摘要。
 */

import {
    emptyRevlog,
    normalizeRevlog,
    recalcDays,
    type DayStat,
    type RevlogData,
    type RevlogEntry,
} from "./revlog";

export const REVLOG_SHARD_DIR = "revlog-shards";
export const REVLOG_SHARD_FLUSH_DELAY_MS = 2000;
export const REVLOG_SHARD_FLUSH_LIMIT = 10;
export const REVLOG_BAK_RETENTION_DAYS = 30;
export const REVLOG_BAK_RETENTION_MS = REVLOG_BAK_RETENTION_DAYS * 86_400_000;
export const REVLOG_DEVICE_ID_STORAGE_KEY = "lv_cards_device_id_v1";

export interface RevlogShardRecord {
    v: 1;
    eventId: string;
    deviceId: string;
    seq: number;
    op: "append" | "rollback";
    recordedAt: string;
    entry?: RevlogEntry;
    targetEventId?: string;
    cardID?: string;
}

export interface RevlogShardFile {
    v: 1;
    deviceId: string;
    month: string;
    records: RevlogShardRecord[];
}

export interface RevlogBackupSnapshot {
    schema: "revlog-bak-v1";
    createdAt: number;
    expiresAt: number;
    sha256: string;
    data: RevlogData;
}

export interface RevlogMigrationReport {
    originalCount: number;
    migratedCount: number;
    shardTotalCount: number;
    conflictCount: number;
    rollbackAnchor: {
        bakKey: string;
        sha256: string;
        createdAt: number;
        expiresAt: number;
    } | null;
    deviceShardsWritten: string[];
    reconciled: boolean;
    summaryText: string;
}

export interface ShardedRevlogMeta extends Omit<RevlogData, "version"> {
    version: 1 | 2;
    sharded?: boolean;
    shardKeys?: string[];
    preShardDays?: Record<string, DayStat>;
    lastMigrationReport?: RevlogMigrationReport;
}

export interface RevlogShardStorage {
    listKeys: (prefix?: string) => Promise<string[]>;
    readJson: (key: string) => Promise<unknown | null>;
    writeJson: (key: string, value: unknown) => Promise<void>;
    removeKey?: (key: string) => Promise<void>;
}

export class MemoryRevlogShardStorage implements RevlogShardStorage {
    public readonly files = new Map<string, unknown>();

    async listKeys(prefix = ""): Promise<string[]> {
        const clean = prefix.replace(/^\/+/, "");
        return [...this.files.keys()]
            .filter((k) => (!clean ? true : k.startsWith(clean)))
            .sort();
    }

    async readJson(key: string): Promise<unknown | null> {
        if (!this.files.has(key)) return null;
        return JSON.parse(JSON.stringify(this.files.get(key)));
    }

    async writeJson(key: string, value: unknown): Promise<void> {
        this.files.set(key, JSON.parse(JSON.stringify(value)));
    }

    async removeKey(key: string): Promise<void> {
        this.files.delete(key);
    }
}

// Pure TypeScript FIPS 180-4 SHA-256 (zero node:crypto dependency)
const SHA256_K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function utf8Encode(str: string): Uint8Array {
    if (typeof TextEncoder !== "undefined") {
        return new TextEncoder().encode(str);
    }
    const bytes: number[] = [];
    for (let i = 0; i < str.length; i++) {
        const c = str.charCodeAt(i);
        if (c < 0x80) {
            bytes.push(c);
        } else if (c < 0x800) {
            bytes.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
        } else if (c >= 0xd800 && c <= 0xdbff && i + 1 < str.length) {
            const c2 = str.charCodeAt(++i);
            const cp = 0x10000 + (((c & 0x3ff) << 10) | (c2 & 0x3ff));
            bytes.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
        } else {
            bytes.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
        }
    }
    return new Uint8Array(bytes);
}

export function sha256Hex(input: string): string {
    const msg = utf8Encode(input);
    const bitLen = msg.length * 8;
    const padLen = ((msg.length + 8) >> 6) + 1;
    const padded = new Uint8Array(padLen * 64);
    padded.set(msg);
    padded[msg.length] = 0x80;
    const view = new DataView(padded.buffer);
    view.setUint32(padded.length - 8, Math.floor(bitLen / 0x100000000), false);
    view.setUint32(padded.length - 4, bitLen >>> 0, false);

    let h0 = 0x6a09e667;
    let h1 = 0xbb67ae85;
    let h2 = 0x3c6ef372;
    let h3 = 0xa54ff53a;
    let h4 = 0x510e527f;
    let h5 = 0x9b05688c;
    let h6 = 0x1f83d9ab;
    let h7 = 0x5be0cd19;

    const w = new Uint32Array(64);
    for (let offset = 0; offset < padded.length; offset += 64) {
        for (let i = 0; i < 16; i++) {
            w[i] = view.getUint32(offset + i * 4, false);
        }
        for (let i = 16; i < 64; i++) {
            const s0 =
                ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^
                ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^
                (w[i - 15] >>> 3);
            const s1 =
                ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^
                ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^
                (w[i - 2] >>> 10);
            w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
        }
        let a = h0;
        let b = h1;
        let c = h2;
        let d = h3;
        let e = h4;
        let f = h5;
        let g = h6;
        let h = h7;
        for (let i = 0; i < 64; i++) {
            const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
            const ch = (e & f) ^ (~e & g);
            const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
            const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
            const maj = (a & b) ^ (a & c) ^ (b & c);
            const temp2 = (S0 + maj) >>> 0;
            h = g;
            g = f;
            f = e;
            e = (d + temp1) >>> 0;
            d = c;
            c = b;
            b = a;
            a = (temp1 + temp2) >>> 0;
        }
        h0 = (h0 + a) >>> 0;
        h1 = (h1 + b) >>> 0;
        h2 = (h2 + c) >>> 0;
        h3 = (h3 + d) >>> 0;
        h4 = (h4 + e) >>> 0;
        h5 = (h5 + f) >>> 0;
        h6 = (h6 + g) >>> 0;
        h7 = (h7 + h) >>> 0;
    }
    return [h0, h1, h2, h3, h4, h5, h6, h7].map((n) => n.toString(16).padStart(8, "0")).join("");
}

export function sanitizeDeviceId(raw: string): string {
    const input = raw == null ? "" : String(raw);
    if (input === "") return "enc__empty";
    if (/^[A-Za-z0-9_-]{1,64}$/.test(input) && !input.startsWith("enc__")) {
        return input;
    }
    const bytes = utf8Encode(input);
    if (bytes.length <= 48) {
        let hex = "";
        for (let i = 0; i < bytes.length; i++) {
            hex += bytes[i].toString(16).padStart(2, "0");
        }
        return `enc__h__${hex}`;
    }
    return `enc__s__${sha256Hex(input)}`;
}

export function resolveRevlogDeviceId(): string {
    try {
        if (typeof localStorage !== "undefined") {
            const stored = localStorage.getItem(REVLOG_DEVICE_ID_STORAGE_KEY);
            if (stored && stored.trim()) return sanitizeDeviceId(stored);
        }
        const syId = typeof window !== "undefined" ? (window as any)?.siyuan?.config?.system?.id : undefined;
        const generated = sanitizeDeviceId(
            typeof syId === "string" && syId.trim()
                ? syId.trim().slice(0, 16)
                : `dev-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
        );
        if (typeof localStorage !== "undefined") {
            localStorage.setItem(REVLOG_DEVICE_ID_STORAGE_KEY, generated);
        }
        return generated;
    } catch {
        return "dev-local";
    }
}

export function getRevlogWriteShardMonth(recordedAt: string | number): string {
    if (typeof recordedAt === "number") {
        if (!Number.isFinite(recordedAt)) {
            throw new Error(`[REVLOG-SHARD-DATE] Invalid numeric recordedAt: ${recordedAt}`);
        }
        return new Date(recordedAt).toISOString().slice(0, 7);
    }
    const raw = String(recordedAt || "").trim();
    const m = raw.match(/^(\d{4}-\d{2})-/);
    if (!m) {
        throw new Error(`[REVLOG-SHARD-DATE] Invalid recordedAt timestamp: "${recordedAt}"`);
    }
    return m[1];
}

export function revlogShardKey(deviceId: string, month: string): string {
    return `${REVLOG_SHARD_DIR}/${sanitizeDeviceId(deviceId)}-${month}.json`;
}

export function isConflictCopyKey(key: string): boolean {
    const clean = String(key || "").trim();
    if (!clean) return false;
    return /(?:sync-conflict|conflict|冲突|\(\d+\))/i.test(clean);
}

export function isRevlogBackupKey(key: string): boolean {
    return /^revlog\.pre-shard\.[^/]+\.bak\.json$/i.test(String(key || "").trim());
}

export function isOwnDeviceShardKey(key: string, deviceId: string): boolean {
    const safeDev = sanitizeDeviceId(deviceId);
    const escaped = safeDev.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`^${REVLOG_SHARD_DIR}/${escaped}-\\d{4}-\\d{2}\\.json$`).test(key) && !isConflictCopyKey(key);
}

export function isShardFileKey(key: string): boolean {
    return key.startsWith(`${REVLOG_SHARD_DIR}/`) && key.endsWith(".json") && !isConflictCopyKey(key);
}

export function deterministicLegacyRevlogEventId(entry: RevlogEntry, occurrenceIdx = 0): string {
    const sig = `${entry.ts}|${entry.cardID}|${entry.deckID}|${entry.blockID}|${entry.rating}|${entry.source}|${entry.dur ?? ""}|${occurrenceIdx}`;
    return `legacy-${sha256Hex(sig).slice(0, 16)}`;
}

export function legacyFallbackDedupKey(entry: RevlogEntry): string {
    return `${entry.ts}|${entry.cardID}|${entry.rating}|${entry.source}`;
}

function sanitizeRevlogEntry(raw: unknown): RevlogEntry | null {
    if (!raw || typeof raw !== "object") return null;
    const o = raw as Record<string, unknown>;
    const ts = Number(o.ts);
    if (!Number.isFinite(ts) || ts < 0 || ts > 4102444800000) return null;
    if (typeof o.cardID !== "string" || !o.cardID) return null;
    const rating = Number(o.rating);
    if (!Number.isInteger(rating) || rating < 0 || rating > 4) return null;
    return {
        ts,
        cardID: o.cardID,
        deckID: typeof o.deckID === "string" ? o.deckID : "",
        blockID: typeof o.blockID === "string" ? o.blockID : "",
        rating,
        source: o.source === "native" ? "native" : "plugin",
        ...(Number.isFinite(Number(o.dur)) && Number(o.dur) >= 0 && Number(o.dur) <= 3600
            ? { dur: Math.round(Number(o.dur)) }
            : {}),
    };
}

function extractRecordsFromPayload(raw: unknown, fallbackDeviceId = "unknown"): RevlogShardRecord[] {
    if (!raw) return [];
    let list: unknown[] = [];
    if (Array.isArray(raw)) {
        list = raw;
    } else if (typeof raw === "object") {
        const obj = raw as Record<string, unknown>;
        if (Array.isArray(obj.records)) {
            list = obj.records;
        } else if (Array.isArray(obj.entries)) {
            // Legacy RevlogData payload inside a conflict copy
            const seenCount = new Map<string, number>();
            const out: RevlogShardRecord[] = [];
            for (let i = 0; i < obj.entries.length; i++) {
                const entry = sanitizeRevlogEntry(obj.entries[i]);
                if (!entry) continue;
                const baseKey = legacyFallbackDedupKey(entry);
                const occ = seenCount.get(baseKey) ?? 0;
                seenCount.set(baseKey, occ + 1);
                out.push({
                    v: 1,
                    eventId: deterministicLegacyRevlogEventId(entry, occ),
                    deviceId: fallbackDeviceId,
                    seq: i + 1,
                    op: "append",
                    recordedAt: new Date(entry.ts).toISOString(),
                    entry,
                });
            }
            return out;
        }
    }

    const out: RevlogShardRecord[] = [];
    for (let i = 0; i < list.length; i++) {
        const item = list[i] as Record<string, unknown> | null;
        if (!item || typeof item !== "object") continue;
        const op = item.op === "rollback" ? "rollback" : "append";
        const dev = sanitizeDeviceId(typeof item.deviceId === "string" ? item.deviceId : fallbackDeviceId);
        const seq = Number.isFinite(Number(item.seq)) ? Number(item.seq) : i + 1;
        const recordedAt = typeof item.recordedAt === "string" && item.recordedAt.trim()
            ? item.recordedAt.trim()
            : new Date().toISOString();
        if (op === "rollback") {
            const eventId = typeof item.eventId === "string" && item.eventId.trim()
                ? item.eventId.trim()
                : `rb-${dev}-${seq}`;
            out.push({
                v: 1,
                eventId,
                deviceId: dev,
                seq,
                op: "rollback",
                recordedAt,
                targetEventId: typeof item.targetEventId === "string" ? item.targetEventId : undefined,
                cardID: typeof item.cardID === "string" ? item.cardID : undefined,
            });
            continue;
        }
        const entry = sanitizeRevlogEntry(item.entry ?? item);
        if (!entry) continue;
        const eventId = typeof item.eventId === "string" && item.eventId.trim()
            ? item.eventId.trim()
            : deterministicLegacyRevlogEventId(entry, 0);
        out.push({
            v: 1,
            eventId,
            deviceId: dev,
            seq,
            op: "append",
            recordedAt,
            entry,
        });
    }
    return out;
}

const shardLocks = new Map<string, Promise<unknown>>();

async function withShardLock<T>(key: string, task: () => Promise<T>): Promise<T> {
    const prev = shardLocks.get(key) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(task);
    const tail = run.catch(() => undefined);
    shardLocks.set(key, tail);
    try {
        return await run;
    } finally {
        if (shardLocks.get(key) === tail) {
            shardLocks.delete(key);
        }
    }
}

async function appendRecordsToShard(
    storage: RevlogShardStorage,
    deviceId: string,
    month: string,
    newRecords: RevlogShardRecord[],
): Promise<string> {
    const key = revlogShardKey(deviceId, month);
    await withShardLock(key, async () => {
        const existingRaw = await storage.readJson(key).catch(() => null);
        const existing = extractRecordsFromPayload(existingRaw, deviceId);
        const seen = new Set(existing.map((r) => r.eventId));
        const merged = [...existing];
        for (const rec of newRecords) {
            if (seen.has(rec.eventId)) continue;
            seen.add(rec.eventId);
            merged.push(rec);
        }
        const filePayload: RevlogShardFile = {
            v: 1,
            deviceId: sanitizeDeviceId(deviceId),
            month,
            records: merged,
        };
        await storage.writeJson(key, filePayload);
    });
    return key;
}

export interface PurgeRevlogShardsResult {
    /** 已物理删除的分片/冲突副本键 */
    removedKeys: string[];
    /** 无 removeKey 实现时被就地清空的分片键（降级路径） */
    emptiedKeys: string[];
    /** 删除失败仍需人工关注的键 */
    failedKeys: string[];
}

/**
 * 还原 / 清空复习记录时物理删除全部 revlog 分片（含他端设备分片与冲突副本）。
 * 只删分片目录内的 .json，绝不触碰 revlog.json 元数据、.bak 快照等其它槽位；
 * 若存储适配器未实现 removeKey，则降级为把分片内容就地写空（仍可阻断重启后旧分片复活）。
 */
export async function purgeRevlogShards(storage: RevlogShardStorage): Promise<PurgeRevlogShardsResult> {
    const result: PurgeRevlogShardsResult = { removedKeys: [], emptiedKeys: [], failedKeys: [] };
    if (!storage || typeof storage.listKeys !== "function") {
        result.failedKeys.push(`${REVLOG_SHARD_DIR}/*`);
        return result;
    }
    // topic#150 LV-B-03：列目录失败不能当成「没有分片」直接报成功。
    let keys: string[];
    try {
        keys = await storage.listKeys(`${REVLOG_SHARD_DIR}/`);
    } catch {
        result.failedKeys.push(`${REVLOG_SHARD_DIR}/*`);
        return result;
    }
    const isShardKey = (k: string) => k.startsWith(`${REVLOG_SHARD_DIR}/`) && k.endsWith(".json");
    const shardKeys = [...new Set(keys)].filter(isShardKey);
    for (const key of shardKeys) {
        if (storage.removeKey) {
            try {
                await storage.removeKey(key);
                result.removedKeys.push(key);
            } catch {
                result.failedKeys.push(key);
            }
            continue;
        }
        try {
            await storage.writeJson(key, { v: 1, deviceId: "", month: "", records: [] } satisfies RevlogShardFile);
            result.emptiedKeys.push(key);
        } catch {
            result.failedKeys.push(key);
        }
    }
    // 删除后重新 listKeys 回读核验：任何残留分片键都记为失败（降级写空的键除外），不得假成功。
    try {
        const remaining = (await storage.listKeys(`${REVLOG_SHARD_DIR}/`)).filter(isShardKey);
        for (const key of remaining) {
            if (result.emptiedKeys.includes(key)) continue;
            result.removedKeys = result.removedKeys.filter((k) => k !== key);
            result.emptiedKeys = result.emptiedKeys.filter((k) => k !== key);
            if (!result.failedKeys.includes(key)) result.failedKeys.push(key);
        }
    } catch {
        if (!result.failedKeys.includes(`${REVLOG_SHARD_DIR}/*`)) result.failedKeys.push(`${REVLOG_SHARD_DIR}/*`);
    }
    return result;
}

export async function pruneExpiredRevlogBackups(
    storage: RevlogShardStorage,
    now = Date.now(),
): Promise<string[]> {
    const removed: string[] = [];
    if (!storage.removeKey) return removed;
    const keys = await storage.listKeys("revlog.pre-shard.").catch(() => [] as string[]);
    for (const key of keys) {
        if (!isRevlogBackupKey(key)) continue;
        try {
            const raw = (await storage.readJson(key)) as Partial<RevlogBackupSnapshot> | null;
            const expiresAt = Number(raw?.expiresAt ?? 0);
            if (expiresAt > 0 && expiresAt < now) {
                await storage.removeKey(key);
                removed.push(key);
            }
        } catch {
            // 读异常不误删备份
        }
    }
    return removed;
}

export async function createRevlogBackupSnapshot(
    storage: RevlogShardStorage,
    legacyData: RevlogData,
    now = Date.now(),
): Promise<{ bakKey: string; sha256: string; createdAt: number; expiresAt: number }> {
    const normalized = normalizeRevlog(legacyData);
    const serializedData = JSON.stringify(normalized);
    const sha256 = sha256Hex(serializedData);
    const d = new Date(now);
    const stamp = `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, "0")}${String(d.getUTCDate()).padStart(2, "0")}-${String(d.getUTCHours()).padStart(2, "0")}${String(d.getUTCMinutes()).padStart(2, "0")}${String(d.getUTCSeconds()).padStart(2, "0")}`;
    const bakKey = `revlog.pre-shard.${stamp}.bak.json`;
    const expiresAt = now + REVLOG_BAK_RETENTION_MS;
    const snapshot: RevlogBackupSnapshot = {
        schema: "revlog-bak-v1",
        createdAt: now,
        expiresAt,
        sha256,
        data: normalized,
    };
    await storage.writeJson(bakKey, snapshot);
    await pruneExpiredRevlogBackups(storage, now).catch(() => []);
    return { bakKey, sha256, createdAt: now, expiresAt };
}

export async function restoreRevlogFromBackupSnapshot(
    storage: RevlogShardStorage,
    bakKey: string,
): Promise<RevlogData> {
    let raw: Partial<RevlogBackupSnapshot> | null = null;
    try {
        raw = (await storage.readJson(bakKey)) as Partial<RevlogBackupSnapshot> | null;
    } catch (err) {
        // 分片文件被截断/手改成坏 JSON：包装为可诊断的备份无效错误，不把 SyntaxError 抛给启动链路。
        throw new Error(`[REVLOG-BAK-INVALID] Backup snapshot "${bakKey}" is not valid JSON: ${sanitizeLvUserError(err)}`);
    }
    if (!raw || raw.schema !== "revlog-bak-v1" || !raw.data || typeof raw.sha256 !== "string") {
        throw new Error(`[REVLOG-BAK-INVALID] Backup snapshot "${bakKey}" missing or invalid`);
    }
    const normalized = normalizeRevlog(raw.data);
    const actualSha = sha256Hex(JSON.stringify(normalized));
    if (actualSha !== raw.sha256) {
        throw new Error(`[REVLOG-BAK-CORRUPT] Backup snapshot "${bakKey}" SHA-256 mismatch`);
    }
    return normalized;
}

/**
 * 仅压缩当前设备自身分片（折叠同卡已撤销条目与幂等去重），绝不改写他端分片。
 */
export async function compactOwnRevlogShards(
    storage: RevlogShardStorage,
    deviceId: string,
): Promise<{ compactedKeys: string[]; removedRecords: number }> {
    const safeDev = sanitizeDeviceId(deviceId);
    const keys = await storage.listKeys(REVLOG_SHARD_DIR).catch(() => [] as string[]);
    const ownKeys = keys.filter((k) => isOwnDeviceShardKey(k, safeDev));
    const compactedKeys: string[] = [];
    let removedRecords = 0;

    for (const key of ownKeys) {
        await withShardLock(key, async () => {
            const raw = await storage.readJson(key).catch(() => null);
            const records = extractRecordsFromPayload(raw, safeDev);
            if (records.length === 0) return;

            const deduped = new Map<string, RevlogShardRecord>();
            for (const r of records) {
                if (!deduped.has(r.eventId)) deduped.set(r.eventId, r);
            }
            const unique = [...deduped.values()];
            const rolledBackTargets = new Set<string>();
            const consumedRollbacks = new Set<string>();
            for (const r of unique) {
                if (r.op === "rollback" && r.targetEventId && unique.some((a) => a.op === "append" && a.eventId === r.targetEventId)) {
                    rolledBackTargets.add(r.targetEventId);
                    consumedRollbacks.add(r.eventId);
                }
            }
            const kept = unique.filter((r) => {
                if (r.op === "append" && rolledBackTargets.has(r.eventId)) return false;
                if (r.op === "rollback" && consumedRollbacks.has(r.eventId)) return false;
                return true;
            });
            if (kept.length !== records.length) {
                removedRecords += records.length - kept.length;
                const month = key.match(/(\d{4}-\d{2})\.json$/)?.[1] ?? getRevlogWriteShardMonth(Date.now());
                await storage.writeJson(key, {
                    v: 1,
                    deviceId: safeDev,
                    month,
                    records: kept,
                } satisfies RevlogShardFile);
                compactedKeys.push(key);
            }
        });
    }
    return { compactedKeys, removedRecords };
}

export interface MergeRevlogShardsResult {
    revlog: RevlogData;
    report: RevlogMigrationReport;
    shardKeys: string[];
    maxSeqByDevice: Record<string, number>;
    eventIdByEntryKey: Map<string, string>;
}

/**
 * 双读合并 + 存量迁移 + 冲突副本自愈重放 + 结构化对账单产出
 */
export async function loadAndMergeRevlogWithShards(options: {
    storage: RevlogShardStorage;
    deviceId: string;
    legacyRaw?: unknown;
    now?: number;
    migrateLegacy?: boolean;
}): Promise<MergeRevlogShardsResult> {
    const { storage, now = Date.now(), migrateLegacy = true } = options;
    const safeDev = sanitizeDeviceId(options.deviceId);

    const legacyRaw = options.legacyRaw !== undefined
        ? options.legacyRaw
        : await storage.readJson("revlog.json").catch(() => null);
    const legacyObj = (legacyRaw && typeof legacyRaw === "object" ? legacyRaw : null) as Partial<ShardedRevlogMeta> | null;
    const legacyNormalized = legacyRaw ? normalizeRevlog(legacyRaw) : emptyRevlog();
    const originalCount = legacyNormalized.entries.length;

    const listedShardDirKeys = await storage.listKeys(`${REVLOG_SHARD_DIR}/`).catch(() => [] as string[]);
    const listedRootKeys = await storage.listKeys("revlog").catch(() => [] as string[]);
    const allDiscoveredKeys = new Set<string>([
        ...listedShardDirKeys,
        ...listedRootKeys,
        ...(Array.isArray(legacyObj?.shardKeys) ? legacyObj!.shardKeys! : []),
    ]);

    const shardKeys = [...allDiscoveredKeys].filter((k) => isShardFileKey(k)).sort();
    const conflictKeys = [...allDiscoveredKeys].filter((k) => isConflictCopyKey(k)).sort();

    // 1. 读取所有分片记录（含他端设备分片，绝不丢他端记录）
    const allRecords: RevlogShardRecord[] = [];
    for (const sk of shardKeys) {
        try {
            const raw = await storage.readJson(sk);
            const recs = extractRecordsFromPayload(raw, safeDev);
            allRecords.push(...recs);
        } catch {
            // 单分片读取损坏不阻断其余分片
        }
    }

    // 2. 扫描合法冲突副本 -> 严格先写目标设备写月分片并确认成功，最后才删除已消费的冲突副本
    //    任何读取异常、JSON 损坏、解析为空/非法的冲突副本，以及分片写盘失败时，一律 Fail-Closed 保留原冲突副本绝不删除！
    let conflictCount = 0;
    const consumableConflicts: Array<{ ck: string; byMonth: Map<string, RevlogShardRecord[]> }> = [];
    for (const ck of conflictKeys) {
        try {
            const raw = await storage.readJson(ck);
            if (!raw || (typeof raw !== "object" && !Array.isArray(raw))) {
                // 损坏或非结构化冲突副本：Fail-Closed 保留不删
                continue;
            }
            const recs = extractRecordsFromPayload(raw, safeDev);
            if (recs.length === 0) {
                // 空或无法提取有效记录的冲突副本：Fail-Closed 保留不删
                continue;
            }
            conflictCount += recs.length;
            const byMonth = new Map<string, RevlogShardRecord[]>();
            for (const r of recs) {
                allRecords.push(r);
                const recToPersist: RevlogShardRecord = {
                    ...r,
                    deviceId: safeDev,
                    recordedAt: r.recordedAt || new Date(now).toISOString(),
                };
                const month = getRevlogWriteShardMonth(recToPersist.recordedAt || now);
                const arr = byMonth.get(month) ?? [];
                arr.push(recToPersist);
                byMonth.set(month, arr);
            }
            consumableConflicts.push({ ck, byMonth });
        } catch {
            // JSON 损坏或读失败：Fail-Closed 保留冲突副本绝不删除
        }
    }

    // 先写盘成功并回读核验，再逐一删除已被消费的合法冲突副本
    const deviceShardsWrittenSet = new Set<string>();
    for (const item of consumableConflicts) {
        const writtenForItem: Array<{ key: string; expectedEventIds: string[] }> = [];
        for (const [month, recs] of item.byMonth) {
            const writtenKey = await appendRecordsToShard(storage, safeDev, month, recs);
            writtenForItem.push({ key: writtenKey, expectedEventIds: recs.map((r) => r.eventId) });
            deviceShardsWrittenSet.add(writtenKey);
            if (!shardKeys.includes(writtenKey)) shardKeys.push(writtenKey);
        }
        // 回读确认目标分片已耐久包含所有重放事件后再删冲突副本
        let verified = true;
        for (const w of writtenForItem) {
            const readbackRaw = await storage.readJson(w.key).catch(() => null);
            const readbackRecs = extractRecordsFromPayload(readbackRaw, safeDev);
            const readbackIds = new Set(readbackRecs.map((r) => r.eventId));
            if (!w.expectedEventIds.every((id) => readbackIds.has(id))) {
                verified = false;
                break;
            }
        }
        if (verified && storage.removeKey) {
            await storage.removeKey(item.ck).catch(() => {});
        }
    }

    // 3. 存量 legacy revlog.json 迁入本设备写月分片（30 天 .bak + SHA-256 + 幂等去重）
    const existingShardEventIds = new Set(allRecords.map((r) => r.eventId));
    const existingFallbackSigs = new Set(
        allRecords
            .filter((r) => r.op === "append" && r.entry)
            .map((r) => legacyFallbackDedupKey(r.entry!)),
    );

    let rollbackAnchor: RevlogMigrationReport["rollbackAnchor"] =
        legacyObj?.lastMigrationReport?.rollbackAnchor ?? null;
    let migratedCount = 0;

    if (legacyNormalized.entries.length > 0) {
        const pendingLegacyRecords: RevlogShardRecord[] = [];
        const occCount = new Map<string, number>();
        let seqCounter = allRecords.reduce((m, r) => (r.deviceId === safeDev ? Math.max(m, r.seq) : m), 0);

        for (const entry of legacyNormalized.entries) {
            const sig = legacyFallbackDedupKey(entry);
            const occ = occCount.get(sig) ?? 0;
            occCount.set(sig, occ + 1);
            const eid = deterministicLegacyRevlogEventId(entry, occ);
            if (existingShardEventIds.has(eid) || (occ === 0 && existingFallbackSigs.has(sig))) {
                continue;
            }
            const recordedAt = new Date(entry.ts || now).toISOString();
            pendingLegacyRecords.push({
                v: 1,
                eventId: eid,
                deviceId: safeDev,
                seq: ++seqCounter,
                op: "append",
                recordedAt,
                entry,
            });
            existingShardEventIds.add(eid);
        }

        if (migrateLegacy && pendingLegacyRecords.length > 0) {
            // 铁律①：迁移前自动保留 30 天 .bak 快照（含 SHA-256）
            rollbackAnchor = await createRevlogBackupSnapshot(storage, legacyNormalized, now);
            const byMonth = new Map<string, RevlogShardRecord[]>();
            for (const rec of pendingLegacyRecords) {
                const month = getRevlogWriteShardMonth(rec.recordedAt);
                const arr = byMonth.get(month) ?? [];
                arr.push(rec);
                byMonth.set(month, arr);
            }
            for (const [month, recs] of byMonth) {
                const writtenKey = await appendRecordsToShard(storage, safeDev, month, recs);
                deviceShardsWrittenSet.add(writtenKey);
                if (!shardKeys.includes(writtenKey)) shardKeys.push(writtenKey);
                migratedCount += recs.length;
            }
            allRecords.push(...pendingLegacyRecords);
        } else if (!migrateLegacy) {
            // 仅双读合并场景（不落盘迁移）
            allRecords.push(...pendingLegacyRecords);
        }
    }

    // 4. 幂等去重 + 回放 append/rollback 构建权威内存 RevlogData
    const byEventId = new Map<string, RevlogShardRecord>();
    for (const r of allRecords) {
        if (!byEventId.has(r.eventId)) {
            byEventId.set(r.eventId, r);
        }
    }

    const orderedRecords = [...byEventId.values()].sort((a, b) => {
        const tsA = a.entry?.ts ?? Date.parse(a.recordedAt || "") ?? 0;
        const tsB = b.entry?.ts ?? Date.parse(b.recordedAt || "") ?? 0;
        if (tsA !== tsB) return tsA - tsB;
        if (a.seq !== b.seq) return a.seq - b.seq;
        return a.eventId.localeCompare(b.eventId);
    });

    const activeByEventId = new Map<string, RevlogEntry>();
    const eventOrder: string[] = [];
    const maxSeqByDevice: Record<string, number> = {};

    for (const rec of orderedRecords) {
        maxSeqByDevice[rec.deviceId] = Math.max(maxSeqByDevice[rec.deviceId] ?? 0, rec.seq);
        if (rec.op === "append" && rec.entry) {
            if (!activeByEventId.has(rec.eventId)) {
                activeByEventId.set(rec.eventId, rec.entry);
                eventOrder.push(rec.eventId);
            }
        } else if (rec.op === "rollback") {
            if (rec.targetEventId && activeByEventId.has(rec.targetEventId)) {
                activeByEventId.delete(rec.targetEventId);
            } else if (rec.cardID) {
                for (let i = eventOrder.length - 1; i >= 0; i--) {
                    const eid = eventOrder[i];
                    const e = activeByEventId.get(eid);
                    if (e && e.cardID === rec.cardID) {
                        activeByEventId.delete(eid);
                        break;
                    }
                }
            }
        }
    }

    const mergedEntries: RevlogEntry[] = [];
    const eventIdByEntryKey = new Map<string, string>();
    for (const eid of eventOrder) {
        const e = activeByEventId.get(eid);
        if (!e) continue;
        mergedEntries.push(e);
        eventIdByEntryKey.set(legacyFallbackDedupKey(e), eid);
    }

    // 保留旧库截断前快照 days 与 knownCards 并集
    const mergedDays: Record<string, DayStat> = {
        ...(legacyObj?.preShardDays ?? {}),
        ...(legacyNormalized.days ?? {}),
    };
    const mergedKnown = new Set<string>(legacyNormalized.knownCards ?? []);
    for (const e of mergedEntries) {
        if (e.rating > 0) mergedKnown.add(e.cardID);
    }

    const merged: RevlogData = {
        version: 1,
        entries: mergedEntries,
        days: mergedDays,
        knownCards: [...mergedKnown].slice(0, 20000),
    };
    recalcDays(merged);

    // 截断超过 20,000 条的内存保留窗口（磁盘分片完整永久保留）
    if (merged.entries.length > 20000) {
        merged.entries.splice(0, merged.entries.length - 20000);
    }

    const shardTotalCount = activeByEventId.size;
    const reconciled = shardTotalCount >= originalCount || originalCount === 0;
    const deviceShardsWritten = [...deviceShardsWrittenSet].sort();
    const report: RevlogMigrationReport = {
        originalCount,
        migratedCount,
        shardTotalCount,
        conflictCount,
        rollbackAnchor,
        deviceShardsWritten,
        reconciled,
        summaryText: `原条数 ${originalCount} · 本次迁入分片 ${migratedCount} · 分片总有效条数 ${shardTotalCount} · 消费冲突副本 ${conflictCount}${rollbackAnchor ? ` · 回滚锚点 ${rollbackAnchor.bakKey} (SHA-256: ${rollbackAnchor.sha256.slice(0, 12)}…)` : ""}`,
    };

    return {
        revlog: merged,
        report,
        shardKeys: [...new Set(shardKeys)].sort(),
        maxSeqByDevice,
        eventIdByEntryKey,
    };
}

/**
 * 构建写月分片批量写入器：
 * - 普通写：2s 防抖 / 10 条阈值立即 flush；
 * - 关键操作（清空/恢复/卸载）：flushNow() 即时刷盘；
 * - 严格按 (deviceId, YYYY-MM) 写入自身分片。
 */
export class RevlogShardBatchWriter {
    private pending: RevlogShardRecord[] = [];
    private flushTimer: ReturnType<typeof setTimeout> | null = null;
    private activeFlush: Promise<string[]> | null = null;
    private seq: number;
    private retryAttempts = 0;
    private disposed = false;

    constructor(
        private readonly storage: RevlogShardStorage,
        private readonly deviceId: string,
        private readonly options: {
            flushDelayMs?: number;
            flushLimit?: number;
            maxRetryAttempts?: number;
            initialSeq?: number;
            now?: () => number;
            onFlushed?: (writtenKeys: string[]) => void;
            onError?: (err: unknown) => void;
        } = {},
    ) {
        this.seq = options.initialSeq ?? 0;
    }

    public setInitialSeq(seq: number): void {
        if (seq > this.seq) this.seq = seq;
    }

    public hasPending(): boolean {
        return this.pending.length > 0 || this.flushTimer !== null || this.activeFlush !== null;
    }

    public getPendingCount(): number {
        return this.pending.length;
    }

    public getRetryAttempts(): number {
        return this.retryAttempts;
    }

    public enqueueAppend(
        entry: RevlogEntry,
        opts: { eventId?: string; recordedAtMs?: number } = {},
    ): string {
        const nowMs = opts.recordedAtMs ?? this.options.now?.() ?? Date.now();
        const recordedAt = new Date(nowMs).toISOString();
        const seq = ++this.seq;
        const eventId = opts.eventId?.trim() || `${sanitizeDeviceId(this.deviceId)}-${nowMs}-${seq}`;
        this.pending.push({
            v: 1,
            eventId,
            deviceId: sanitizeDeviceId(this.deviceId),
            seq,
            op: "append",
            recordedAt,
            entry,
        });
        this.scheduleOrFlushByThreshold();
        return eventId;
    }

    public enqueueRollback(
        cardID: string,
        opts: { targetEventId?: string; eventId?: string; recordedAtMs?: number } = {},
    ): string {
        const nowMs = opts.recordedAtMs ?? this.options.now?.() ?? Date.now();
        const recordedAt = new Date(nowMs).toISOString();
        const seq = ++this.seq;
        const eventId = opts.eventId?.trim() || `rb-${sanitizeDeviceId(this.deviceId)}-${nowMs}-${seq}`;
        this.pending.push({
            v: 1,
            eventId,
            deviceId: sanitizeDeviceId(this.deviceId),
            seq,
            op: "rollback",
            recordedAt,
            cardID,
            targetEventId: opts.targetEventId,
        });
        this.scheduleOrFlushByThreshold();
        return eventId;
    }

    private scheduleOrFlushByThreshold(): void {
        const limit = this.options.flushLimit ?? REVLOG_SHARD_FLUSH_LIMIT;
        const delayMs = this.options.flushDelayMs ?? REVLOG_SHARD_FLUSH_DELAY_MS;
        if (this.pending.length >= limit) {
            void this.flushNow().catch((e) => this.options.onError?.(e));
            return;
        }
        if (!this.flushTimer) {
            this.flushTimer = setTimeout(() => {
                this.flushTimer = null;
                void this.flushNow().catch((e) => this.options.onError?.(e));
            }, delayMs);
        }
    }

    public async flushNow(): Promise<string[]> {
        if (this.flushTimer) {
            clearTimeout(this.flushTimer);
            this.flushTimer = null;
        }
        if (this.activeFlush) {
            await this.activeFlush;
            if (this.pending.length === 0) return [];
        }
        if (this.pending.length === 0) return [];

        const batch = this.pending.splice(0, this.pending.length);
        const run = (async () => {
            const byMonth = new Map<string, RevlogShardRecord[]>();
            for (const rec of batch) {
                const month = getRevlogWriteShardMonth(rec.recordedAt);
                const arr = byMonth.get(month) ?? [];
                arr.push(rec);
                byMonth.set(month, arr);
            }
            const written: string[] = [];
            try {
                for (const [month, records] of byMonth) {
                    const key = await appendRecordsToShard(this.storage, this.deviceId, month, records);
                    written.push(key);
                }
                this.retryAttempts = 0;
                this.options.onFlushed?.(written);
                return written;
            } catch (err) {
                // 失败时将未落盘批次放回队列头部，并重排有限退避重试定时器（绝不丢队列或静默停摆）
                this.pending.unshift(...batch);
                this.retryAttempts += 1;
                const maxRetries = this.options.maxRetryAttempts ?? 5;
                if (!this.disposed && this.retryAttempts <= maxRetries && !this.flushTimer) {
                    const baseDelay = Math.max(200, this.options.flushDelayMs ?? REVLOG_SHARD_FLUSH_DELAY_MS);
                    const backoffMs = Math.min(30_000, baseDelay * Math.pow(2, this.retryAttempts - 1));
                    this.flushTimer = setTimeout(() => {
                        this.flushTimer = null;
                        void this.flushNow().catch(() => {});
                    }, backoffMs);
                }
                this.options.onError?.(err);
                throw err;
            }
        })();

        this.activeFlush = run;
        try {
            return await run;
        } finally {
            if (this.activeFlush === run) {
                this.activeFlush = null;
            }
        }
    }

    public discardPending(): void {
        this.disposed = true;
        if (this.flushTimer) {
            clearTimeout(this.flushTimer);
            this.flushTimer = null;
        }
        this.pending = [];
    }
}
