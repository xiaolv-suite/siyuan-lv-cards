/**
 * 高频写入 petal JSON 按设备分片存储引擎（T-W3-05）
 *
 * 覆盖 5 个高频业务槽位：
 * - inbox.json（材料收件箱）
 * - error-tags.json（错因标注）
 * - exam-plans.json（考试计划）
 * - incremental-reading-queue.json（渐进阅读队列）
 * - incremental-reading-positions.json（渐进阅读断点）
 *
 * 设计原则：
 * 1. 设备隔离：每台设备只写 `petal-shards/<slot>--<deviceId>.json`，绝不整包覆写共享 `<slot>.json` 与他端分片；
 * 2. 实体级 LWW-Element-Set 合并：按实体主键比对 `(ts, seq, deviceId)`，支持多端并发新增、更新与墓碑删除，零整包覆盖；
 * 3. 向后兼容：自动双读历史单文件 `<slot>.json` 基线 + 全部设备分片（含云同步冲突副本）；
 * 4. 灾备协同：导出取合并态，恢复仅清理被恢复槽位的旧分片。
 */

import { stableSerialize } from "@/libs/stable-serialize";
import { normalizeInbox, type InboxData, type InboxItem } from "./inbox";
import { normalizeErrorTags, type ErrorTag, type ErrorTagsData } from "./error-reasons";
import { normalizeExamPlans, type ExamPlan, type ExamPlansData } from "./exam";
import {
    normalizeProgressiveQueue,
    normalizeReadingPositions,
    type ProgressiveExtract,
    type ProgressiveQueueData,
    type ReadingPosition,
    type ReadingPositionData,
} from "./incremental-learning";
import {
    resolveRevlogDeviceId,
    sanitizeDeviceId,
    type RevlogShardStorage,
} from "./revlog-shards";

export const PETAL_SHARD_DIR = "petal-shards";

export const SHARDED_PETAL_SLOT_MAP = {
    "inbox.json": "inbox",
    "error-tags.json": "error-tags",
    "exam-plans.json": "exam-plans",
    "incremental-reading-queue.json": "incremental-reading-queue",
    "incremental-reading-positions.json": "incremental-reading-positions",
} as const;

export type ShardedPetalKey = keyof typeof SHARDED_PETAL_SLOT_MAP;
export type ShardedPetalSlot = (typeof SHARDED_PETAL_SLOT_MAP)[ShardedPetalKey];

export const SHARDED_PETAL_KEYS = Object.keys(SHARDED_PETAL_SLOT_MAP) as ShardedPetalKey[];

export type PetalShardStorage = RevlogShardStorage;

export interface PetalShardEntry {
    value?: unknown;
    deleted?: boolean;
    ts: number;
    seq: number;
    deviceId: string;
}

export interface PetalShardFile {
    v: 1;
    slot: ShardedPetalSlot;
    deviceId: string;
    updatedAt: number;
    entries: Record<string, PetalShardEntry>;
}

export interface PetalSlotLoadResult {
    data: unknown;
    shardKeys: string[];
    ownShard: PetalShardFile | null;
    maxSeq: number;
    conflictKeys: string[];
}

export interface PetalSlotWriteResult {
    wrote: boolean;
    shardKey: string;
    changedKeys: string[];
    deletedKeys: string[];
    shard: PetalShardFile;
}

export interface PetalShardPurgeResult {
    removedKeys: string[];
    failedKeys: string[];
}

function cloneJson<T>(value: T): T {
    return JSON.parse(JSON.stringify(value)) as T;
}

export function isShardedPetalKey(key: string): key is ShardedPetalKey {
    return Object.prototype.hasOwnProperty.call(SHARDED_PETAL_SLOT_MAP, key);
}

export function getPetalSlotName(key: ShardedPetalKey): ShardedPetalSlot {
    return SHARDED_PETAL_SLOT_MAP[key];
}

export function buildPetalShardKey(key: ShardedPetalKey, deviceId: string): string {
    const slot = getPetalSlotName(key);
    const safeDev = sanitizeDeviceId(deviceId);
    return `${PETAL_SHARD_DIR}/${slot}--${safeDev}.json`;
}

export function isConflictShardKey(key: string): boolean {
    const base = key.split("/").pop() || key;
    return /sync-conflict|conflict|\(\d+\)\.json$/i.test(base);
}

export function extractSlotEntities(key: ShardedPetalKey, raw: unknown): Map<string, unknown> {
    const map = new Map<string, unknown>();
    if (raw === null || raw === undefined) return map;
    switch (key) {
        case "inbox.json": {
            const data = normalizeInbox(raw);
            for (const item of data.items) map.set(item.blockID, item);
            return map;
        }
        case "error-tags.json": {
            const data = normalizeErrorTags(raw);
            for (const tag of data.tags) map.set(`${tag.cardID}|${tag.date}`, tag);
            return map;
        }
        case "exam-plans.json": {
            const data = normalizeExamPlans(raw);
            for (const plan of data.plans) map.set(plan.id, plan);
            return map;
        }
        case "incremental-reading-queue.json": {
            const data = normalizeProgressiveQueue(raw);
            for (const item of data.extracts) map.set(item.id, item);
            return map;
        }
        case "incremental-reading-positions.json": {
            const data = normalizeReadingPositions(raw);
            for (const [docId, pos] of Object.entries(data.positions)) {
                map.set(docId, pos);
            }
            return map;
        }
    }
}

export function materializeSlotData(key: ShardedPetalKey, entities: Map<string, unknown>, now?: number): unknown {
    switch (key) {
        case "inbox.json": {
            const items = Array.from(entities.values()) as InboxItem[];
            items.sort((a, b) => (Number(a?.addedAt) || 0) - (Number(b?.addedAt) || 0) || String(a?.blockID ?? "").localeCompare(String(b?.blockID ?? "")));
            return normalizeInbox({ version: 1, items } as InboxData);
        }
        case "error-tags.json": {
            const tags = Array.from(entities.values()) as ErrorTag[];
            tags.sort((a, b) => String(a?.date ?? "").localeCompare(String(b?.date ?? "")) || String(a?.cardID ?? "").localeCompare(String(b?.cardID ?? "")));
            return normalizeErrorTags({ version: 1, tags } as ErrorTagsData, now);
        }
        case "exam-plans.json": {
            const plans = Array.from(entities.values()) as ExamPlan[];
            plans.sort((a, b) => (Number(a?.createdAt) || 0) - (Number(b?.createdAt) || 0) || String(a?.id ?? "").localeCompare(String(b?.id ?? "")));
            return normalizeExamPlans({ version: 1, plans } as ExamPlansData);
        }
        case "incremental-reading-queue.json": {
            const extracts = Array.from(entities.values()) as ProgressiveExtract[];
            extracts.sort((a, b) => (Number(a?.createdAt) || 0) - (Number(b?.createdAt) || 0) || String(a?.id ?? "").localeCompare(String(b?.id ?? "")));
            return normalizeProgressiveQueue({ version: 1, extracts } as ProgressiveQueueData);
        }
        case "incremental-reading-positions.json": {
            const positions: Record<string, ReadingPosition> = {};
            for (const docId of Array.from(entities.keys()).sort()) {
                const pos = entities.get(docId) as ReadingPosition | undefined;
                if (pos) positions[docId] = pos;
            }
            return normalizeReadingPositions({ version: 1, positions } as ReadingPositionData);
        }
    }
}

function isValidPetalShardFile(raw: unknown, expectedSlot: ShardedPetalSlot): raw is PetalShardFile {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
    const obj = raw as Partial<PetalShardFile>;
    if (obj.v !== 1 || obj.slot !== expectedSlot) return false;
    if (typeof obj.deviceId !== "string" || !obj.deviceId.trim()) return false;
    if (!obj.entries || typeof obj.entries !== "object" || Array.isArray(obj.entries)) return false;
    return true;
}

function normalizeShardEntry(raw: unknown, fallbackDeviceId: string): PetalShardEntry | null {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const obj = raw as Partial<PetalShardEntry>;
    const ts = Number(obj.ts);
    const seq = Number(obj.seq);
    if (!Number.isFinite(ts) || ts < 0) return null;
    const deviceId = typeof obj.deviceId === "string" && obj.deviceId.trim() ? obj.deviceId.trim() : fallbackDeviceId;
    if (obj.deleted === true) {
        return { deleted: true, ts, seq: Number.isFinite(seq) ? seq : 0, deviceId };
    }
    if (obj.value === undefined) return null;
    return { value: obj.value, ts, seq: Number.isFinite(seq) ? seq : 0, deviceId };
}

function compareEntries(a: PetalShardEntry, b: PetalShardEntry): number {
    if (a.ts !== b.ts) return a.ts - b.ts;
    if (a.seq !== b.seq) return a.seq - b.seq;
    return a.deviceId.localeCompare(b.deviceId);
}

export async function listPetalSlotShardKeys(storage: PetalShardStorage, key: ShardedPetalKey): Promise<string[]> {
    const slot = getPetalSlotName(key);
    const prefix = `${PETAL_SHARD_DIR}/${slot}--`;
    const allKeys = await storage.listKeys(prefix);
    return allKeys
        .filter((k) => k.startsWith(prefix))
        .sort();
}

export async function loadAndMergePetalSlot(options: {
    storage: PetalShardStorage;
    key: ShardedPetalKey;
    legacyRaw: unknown;
    deviceId?: string;
    now?: number;
}): Promise<PetalSlotLoadResult> {
    const { storage, key, legacyRaw, now } = options;
    const slot = getPetalSlotName(key);
    const ownDeviceId = sanitizeDeviceId(options.deviceId || resolveRevlogDeviceId());
    const ownShardKey = buildPetalShardKey(key, ownDeviceId);
    const shardKeys = await listPetalSlotShardKeys(storage, key);
    const conflictKeys: string[] = [];

    const entities = extractSlotEntities(key, legacyRaw);
    const winners = new Map<string, PetalShardEntry>();
    let ownShard: PetalShardFile | null = null;
    let maxSeq = 0;

    for (const shardKey of shardKeys) {
        if (isConflictShardKey(shardKey)) conflictKeys.push(shardKey);
        const rawShard = await storage.readJson(shardKey);
        if (!isValidPetalShardFile(rawShard, slot)) continue;
        if (shardKey === ownShardKey) {
            ownShard = cloneJson(rawShard);
        }
        for (const [entityKey, rawEntry] of Object.entries(rawShard.entries)) {
            const entry = normalizeShardEntry(rawEntry, rawShard.deviceId);
            if (!entry) continue;
            if (entry.deviceId === ownDeviceId && entry.seq > maxSeq) {
                maxSeq = entry.seq;
            }
            const prev = winners.get(entityKey);
            if (!prev || compareEntries(entry, prev) > 0) {
                winners.set(entityKey, entry);
            }
        }
    }

    for (const [entityKey, entry] of winners) {
        if (entry.deleted) {
            entities.delete(entityKey);
        } else {
            entities.set(entityKey, cloneJson(entry.value));
        }
    }

    const data = materializeSlotData(key, entities, now);
    return { data, shardKeys, ownShard, maxSeq, conflictKeys };
}

export async function purgePetalSlotShards(
    storage: PetalShardStorage,
    key: ShardedPetalKey,
): Promise<PetalShardPurgeResult> {
    const removedKeys: string[] = [];
    const failedKeys: string[] = [];
    let keys: string[];
    try {
        keys = await listPetalSlotShardKeys(storage, key);
    } catch {
        return { removedKeys: [], failedKeys: [`${PETAL_SHARD_DIR}/${getPetalSlotName(key)}--*`] };
    }
    for (const shardKey of keys) {
        try {
            if (typeof storage.removeKey === "function") {
                await storage.removeKey(shardKey);
            } else {
                await storage.writeJson(shardKey, {
                    v: 1,
                    slot: getPetalSlotName(key),
                    deviceId: "purged",
                    updatedAt: Date.now(),
                    entries: {},
                } satisfies PetalShardFile);
            }
            removedKeys.push(shardKey);
        } catch {
            failedKeys.push(shardKey);
        }
    }
    return { removedKeys, failedKeys };
}

/**
 * 槽位级多端分片读写器：
 * - 记录每个槽位最后一次装载/保存的基线实体表；
 * - 保存时仅对变更与删除实体生成增量条目写入当前设备专属分片，绝不整包覆盖 `<slot>.json` 与他端分片。
 */
export class PetalShardManager {
    private readonly storage: PetalShardStorage;
    private readonly deviceId: string;
    private readonly nowFn: () => number;
    private readonly baseSnapshots = new Map<ShardedPetalKey, Map<string, unknown>>();
    private readonly ownShards = new Map<ShardedPetalKey, PetalShardFile>();
    private readonly seqBySlot = new Map<ShardedPetalKey, number>();

    constructor(options: {
        storage: PetalShardStorage;
        deviceId?: string;
        now?: () => number;
    }) {
        this.storage = options.storage;
        this.deviceId = sanitizeDeviceId(options.deviceId || resolveRevlogDeviceId());
        this.nowFn = options.now || (() => Date.now());
    }

    public getDeviceId(): string {
        return this.deviceId;
    }

    public rememberBaseline(key: ShardedPetalKey, data: unknown): void {
        this.baseSnapshots.set(key, extractSlotEntities(key, data));
    }

    public clearSlotCache(key: ShardedPetalKey): void {
        this.baseSnapshots.delete(key);
        this.ownShards.delete(key);
        this.seqBySlot.delete(key);
    }

    public async readMerged(key: ShardedPetalKey, legacyRaw: unknown): Promise<unknown> {
        const res = await loadAndMergePetalSlot({
            storage: this.storage,
            key,
            legacyRaw,
            deviceId: this.deviceId,
            now: this.nowFn(),
        });
        this.baseSnapshots.set(key, extractSlotEntities(key, res.data));
        if (res.ownShard) {
            this.ownShards.set(key, res.ownShard);
        }
        const prevSeq = this.seqBySlot.get(key) ?? 0;
        if (res.maxSeq > prevSeq) {
            this.seqBySlot.set(key, res.maxSeq);
        }
        return res.data;
    }

    public async saveDelta(key: ShardedPetalKey, nextData: unknown): Promise<PetalSlotWriteResult> {
        const slot = getPetalSlotName(key);
        const shardKey = buildPetalShardKey(key, this.deviceId);
        let ownShard = this.ownShards.get(key) ?? null;
        if (!ownShard) {
            const diskShard = await this.storage.readJson(shardKey);
            if (isValidPetalShardFile(diskShard, slot)) {
                ownShard = cloneJson(diskShard);
                let maxSeq = this.seqBySlot.get(key) ?? 0;
                for (const rawEntry of Object.values(ownShard.entries)) {
                    const entry = normalizeShardEntry(rawEntry, this.deviceId);
                    if (entry && entry.seq > maxSeq) maxSeq = entry.seq;
                }
                this.seqBySlot.set(key, maxSeq);
            } else {
                ownShard = {
                    v: 1,
                    slot,
                    deviceId: this.deviceId,
                    updatedAt: 0,
                    entries: {},
                };
            }
        }

        const prevEntities = this.baseSnapshots.get(key) ?? new Map<string, unknown>();
        const hasBaseline = this.baseSnapshots.has(key);
        const nextEntities = extractSlotEntities(key, nextData);
        const ts = this.nowFn();
        let seq = this.seqBySlot.get(key) ?? 0;

        const changedKeys: string[] = [];
        const deletedKeys: string[] = [];

        for (const [entityKey, nextVal] of nextEntities) {
            const prevVal = prevEntities.get(entityKey);
            if (!prevEntities.has(entityKey) || stableSerialize(prevVal) !== stableSerialize(nextVal)) {
                seq += 1;
                ownShard.entries[entityKey] = {
                    value: cloneJson(nextVal),
                    ts,
                    seq,
                    deviceId: this.deviceId,
                };
                changedKeys.push(entityKey);
            }
        }

        // 仅在存在已读基线时才发墓碑，避免冷启动直写误删他端尚未拉取的实体。
        if (hasBaseline) {
            for (const entityKey of prevEntities.keys()) {
                if (!nextEntities.has(entityKey)) {
                    seq += 1;
                    ownShard.entries[entityKey] = {
                        deleted: true,
                        ts,
                        seq,
                        deviceId: this.deviceId,
                    };
                    deletedKeys.push(entityKey);
                }
            }
        }

        if (changedKeys.length === 0 && deletedKeys.length === 0) {
            this.baseSnapshots.set(key, nextEntities);
            this.ownShards.set(key, ownShard);
            return { wrote: false, shardKey, changedKeys, deletedKeys, shard: ownShard };
        }

        ownShard.updatedAt = ts;
        await this.storage.writeJson(shardKey, ownShard);
        this.seqBySlot.set(key, seq);
        this.ownShards.set(key, ownShard);
        this.baseSnapshots.set(key, nextEntities);
        return { wrote: true, shardKey, changedKeys, deletedKeys, shard: ownShard };
    }

    public async purgeSlot(key: ShardedPetalKey): Promise<PetalShardPurgeResult> {
        const res = await purgePetalSlotShards(this.storage, key);
        if (res.failedKeys.length === 0) {
            this.clearSlotCache(key);
        }
        return res;
    }
}
