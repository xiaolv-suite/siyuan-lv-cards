import { sanitizeLvUserError } from "@/libs/lv-notice-kit";
/**
 * 小驴闪卡 25 槽持久化存储中枢（StorageCoordinator）
 *
 * 核心职责：
 * 1. Tier 1（4 槽）与 Tier 2（19 槽）分级加载与按需就绪守卫（ensureTier2Loaded）；
 * 2. 全生态 25 槽持久化数据导出与原子恢复灾备签名（dumpData / restoreData）；
 * 3. 卸载与灾备前的循环排空冲刷（flush）：
 *    采用 Promise.allSettled 循环全排空慢链、失败链与并发新写，限轮（50 轮）显式报错，杜绝数据静默丢失。
 */

import { lvLog } from "@/libs/log";
import { stableSerialize } from "@/libs/stable-serialize";
import { withExternalIntakeLock } from "@/libs/external-intake-lock";
import { readPluginJsonFile, writePluginJsonFile } from "@/api/plugin-json-file";
import { createPluginRevlogShardStorage } from "@/api/revlog-shard-storage";
import { purgeRevlogShards, type RevlogShardStorage } from "@/core/revlog-shards";
import {
    isShardedPetalKey,
    PetalShardManager,
    SHARDED_PETAL_KEYS,
    type PetalShardStorage,
    type ShardedPetalKey,
} from "@/core/petal-shards";
import { INTAKE_JOURNAL, assertSafeIntakeRestore } from "@/core/external-card-intake";
import { applyRestoreTransaction } from "@/core/data-transfer";
import { ALL_STORE_KEYS, REVLOG_DATA, SETTINGS_DATA, TIER1_STORE_KEYS } from "@/bootstrap/storage-keys";
import { stripSecretsForStorage, type LvCardsSettings } from "@/core/settings";
import {
    readAllPluginStores,
    readTier1PluginStores,
    readTier2PluginStores,
} from "@/bootstrap/storage-loader";

function safePerfMark(name: string): void {
    if (typeof performance !== "undefined" && typeof performance.mark === "function") {
        try { performance.mark(name); } catch { /* ignore */ }
    }
}

function safePerfMeasure(name: string, startMark: string, endMark: string): void {
    if (typeof performance !== "undefined" && typeof performance.measure === "function") {
        try { performance.measure(name, startMark, endMark); } catch { /* ignore */ }
    }
}

export interface StorageCoordinatorOptions {
    pluginName?: string;
    loadData: (key: string) => Promise<unknown>;
    saveData: (key: string, data: unknown) => Promise<void>;
    saveOnce?: (key: string, operationId: string, data: unknown) => Promise<void>;
    applyTier1Stores?: (loaded: Record<string, unknown>) => Promise<void> | void;
    applyTier2Stores?: (loaded: Record<string, unknown>) => Promise<void> | void;
    reloadLocalStoresBounded?: (keys: string[], options?: { discardPending?: boolean }) => Promise<void>;
    getIsUnloading: () => boolean;
    triggerRevlogSave?: () => Promise<void> | void;
    triggerSettingsSave?: () => Promise<void>;
    getMergedRevlog?: () => unknown;
    discardPendingTimers?: () => void;
    hasPendingTimers?: () => boolean;
    loadHubServices?: () => Promise<any>;
    /** 已落盘基线注入（委托给 PersistQueue.seed；启动装载/恢复后调用） */
    rememberPersisted?: (key: string, data: unknown) => void;
    /**
     * Revlog 分片存储（测试注入或宿主复用同一实例）。
     * 未提供时按 pluginName + loadData/saveData 自建：真实思源走内核 /api/file 直读直写，
     * 纯 plugin-data 环境退化为同实例已知键集合。
     */
    revlogShardStorage?: RevlogShardStorage;
    /** 高频 petal JSON（inbox/error-tags/exam-plans/incremental-reading-*）分片存储（测试可注入） */
    petalShardStorage?: PetalShardStorage;
    /** 分片写入设备标识（默认取 resolveRevlogDeviceId） */
    petalShardDeviceId?: string;
    /** 分片时间戳提供器（测试可注入确定时钟） */
    petalShardNow?: () => number;
}

export class StorageCoordinator {
    public readonly pluginName: string;
    private readonly options: StorageCoordinatorOptions;

    private tier2Ready = false;
    public tier2LoadingPromise: Promise<void> | undefined;
    private tier2ScheduledTimer: ReturnType<typeof setTimeout> | undefined;
    public tier2IdleId: any = undefined;
    private tier2LoadGeneration = 0;

    /** 在途写操作链条字典，按 key 串行聚合 */
    private readonly saveChains = new Map<string, Promise<void>>();
    /** 每槽最近成功落盘（或启动装载）内容哈希：相同内容跳过 saveData */
    private readonly persistedHashes = new Map<string, string>();
    /** 标识当前是否正处于 flush 排空周期中 */
    private isFlushing = false;
    /** Tier 1 读取失败的只读保护槽位（key -> 失败原因），阻断以空默认值覆写原数据 */
    private readonly readOnlySlots = new Map<string, string>();
    /** 懒创建的分片存储（宿主未注入时使用） */
    private fallbackShardStorage: RevlogShardStorage | null = null;
    /** 高频 petal JSON 按设备分片管理器（懒初始化） */
    private petalShardManager: PetalShardManager | null = null;

    constructor(options: StorageCoordinatorOptions) {
        this.options = options;
        this.pluginName = options.pluginName || "siyuan-lv-cards";
    }

    private hashOf(data: unknown): string {
        try { return stableSerialize(data); } catch { return String(data); }
    }

    /** 记录某槽当前磁盘内容基线（启动装载后），供后续无变更写入短路。 */
    public rememberPersisted(key: string, data: unknown): void {
        this.persistedHashes.set(key, this.hashOf(data));
        const manager = this.resolvePetalShardManager();
        if (manager && isShardedPetalKey(key)) {
            manager.rememberBaseline(key, data);
        }
        this.options.rememberPersisted?.(key, data);
    }

    public get isTier2Ready(): boolean {
        return this.tier2Ready;
    }

    public get isFlushingActive(): boolean {
        return this.isFlushing;
    }

    public setTier2Ready(ready: boolean): void {
        this.tier2Ready = ready;
    }

    public getLoadGeneration(): number {
        return this.tier2LoadGeneration;
    }

    public incrementLoadGeneration(): number {
        return ++this.tier2LoadGeneration;
    }

    public markSlotReadOnly(key: string, reason: string): void {
        this.readOnlySlots.set(key, reason || "read failed");
    }

    public clearSlotReadOnly(key: string): void {
        this.readOnlySlots.delete(key);
    }

    public isSlotReadOnly(key: string): boolean {
        return this.readOnlySlots.has(key);
    }

    public getReadOnlySlots(): string[] {
        return Array.from(this.readOnlySlots.keys());
    }

    /** 还原/清空后要删净的 revlog 分片存储（只碰 revlog-shards/ 目录，不碰其它槽位）。 */
    private resolveRevlogShardStorage(): RevlogShardStorage {
        if (this.options.revlogShardStorage) return this.options.revlogShardStorage;
        if (!this.fallbackShardStorage) {
            this.fallbackShardStorage = createPluginRevlogShardStorage({
                name: this.pluginName,
                loadData: (key) => this.options.loadData(key),
                saveData: (key, data) => this.options.saveData(key, data),
            });
        }
        return this.fallbackShardStorage;
    }

    private resolvePetalShardManager(): PetalShardManager | null {
        if (this.petalShardManager) return this.petalShardManager;
        if (this.options.petalShardStorage) {
            this.petalShardManager = new PetalShardManager({
                storage: this.options.petalShardStorage,
                deviceId: this.options.petalShardDeviceId,
                now: this.options.petalShardNow,
            });
            return this.petalShardManager;
        }
        const hasKernelEnv = typeof window !== "undefined"
            && Boolean((window as any).siyuan || (window as any).__lvForceKernelFileApi)
            && !(window as any).__lvRevlogUsePluginDataOnly;
        if (!hasKernelEnv) return null;
        this.petalShardManager = new PetalShardManager({
            storage: this.resolveRevlogShardStorage(),
            deviceId: this.options.petalShardDeviceId,
            now: this.options.petalShardNow,
        });
        return this.petalShardManager;
    }

    public isPetalShardingActive(): boolean {
        return this.resolvePetalShardManager() !== null;
    }

    /** 合并指定高频槽位的历史单文件与全部设备分片；非分片槽位或未启用分片时原样返回。 */
    public async readShardedSlot(key: string, legacyRaw: unknown): Promise<unknown> {
        const manager = this.resolvePetalShardManager();
        if (!manager || !isShardedPetalKey(key)) return legacyRaw;
        try {
            return await manager.readMerged(key, legacyRaw);
        } catch (err) {
            lvLog("warn", `[petal-shards] merge ${key} failed, fallback to legacy blob: ${sanitizeLvUserError(err)}`);
            return legacyRaw;
        }
    }

    private async mergeLoadedPetalSlots(
        loaded: Record<string, unknown>,
        keys: readonly string[],
    ): Promise<Record<string, unknown>> {
        const manager = this.resolvePetalShardManager();
        if (!manager) return loaded;
        const shardedKeys = keys.filter((k): k is ShardedPetalKey => isShardedPetalKey(k));
        if (shardedKeys.length === 0) return loaded;
        const mergedEntries = await Promise.all(
            shardedKeys.map(async (key) => [key, await this.readShardedSlot(key, loaded[key])] as const),
        );
        const out = { ...loaded };
        for (const [key, value] of mergedEntries) {
            out[key] = value;
        }
        return out;
    }

    // =========================================================================
    // 1. 分级装载调度 (Tier 1 & Tier 2)
    // =========================================================================

    public async readTier1Stores(): Promise<Record<string, unknown>> {
        const failed = new Set<string>();
        const loaded = await readTier1PluginStores(
            (key) => this.options.loadData(key),
            (key, err) => {
                failed.add(key);
                this.markSlotReadOnly(key, sanitizeLvUserError(err));
            },
        );
        for (const key of TIER1_STORE_KEYS) {
            if (!failed.has(key)) {
                this.clearSlotReadOnly(key);
            }
        }
        return this.mergeLoadedPetalSlots(loaded, TIER1_STORE_KEYS);
    }

    public async readTier2Stores(): Promise<Record<string, unknown>> {
        const loaded = await readTier2PluginStores((key) =>
            key === INTAKE_JOURNAL
                ? readPluginJsonFile(this.pluginName, key).catch(() => null)
                : this.options.loadData(key),
        );
        return this.mergeLoadedPetalSlots(loaded, Object.keys(loaded));
    }

    public async readAllStores(): Promise<Record<string, unknown>> {
        const loaded = await readAllPluginStores(
            (key) => (key === INTAKE_JOURNAL ? readPluginJsonFile(this.pluginName, key) : this.options.loadData(key)),
            ALL_STORE_KEYS,
        );
        return this.mergeLoadedPetalSlots(loaded, ALL_STORE_KEYS);
    }

    public cancelTier2Schedule(): void {
        if (this.tier2ScheduledTimer !== undefined) {
            clearTimeout(this.tier2ScheduledTimer);
            this.tier2ScheduledTimer = undefined;
        }
        if (this.tier2IdleId !== undefined) {
            if (typeof window !== "undefined" && typeof (window as any).cancelIdleCallback === "function") {
                try {
                    (window as any).cancelIdleCallback(this.tier2IdleId);
                } catch {
                    /* ignore */
                }
            }
            this.tier2IdleId = undefined;
        }
    }

    public scheduleTier2Load(): void {
        // 冷启动 I/O 减负：启动期（onload/onLayoutReady）不再定时并发发起 19 路 Tier 2 loadData，
        // 统一由首次打开闪卡主页/复习/设置/弹窗或写入口守卫触发 ensureTier2Loaded() 按需懒加载。
        if (this.tier2Ready || this.tier2LoadingPromise || this.options.getIsUnloading()) return;
        this.cancelTier2Schedule();
    }

    public ensureTier2Loaded(): Promise<void> {
        if (this.tier2Ready) return Promise.resolve();
        if (this.tier2LoadingPromise) return this.tier2LoadingPromise;
        this.cancelTier2Schedule();
        this.tier2LoadingPromise = (async () => {
            try {
                await this.loadTier2Storage();
            } finally {
                this.tier2LoadingPromise = undefined;
            }
        })();
        return this.tier2LoadingPromise;
    }

    private async loadTier2Storage(): Promise<void> {
        if (this.options.getIsUnloading()) return;
        if (typeof this.options.loadData !== "function") {
            this.tier2Ready = true;
            return;
        }
        const currentGen = ++this.tier2LoadGeneration;
        safePerfMark("siyuan-lv-cards-tier2-start");
        try {
            const loaded = await this.readTier2Stores();
            if (this.options.getIsUnloading() || currentGen !== this.tier2LoadGeneration) {
                return;
            }
            if (this.options.applyTier2Stores) {
                await this.options.applyTier2Stores(loaded);
            }
            if (this.options.getIsUnloading() || currentGen !== this.tier2LoadGeneration) {
                return;
            }
            this.tier2Ready = true;
            safePerfMark("siyuan-lv-cards-tier2-end");
            safePerfMeasure("siyuan-lv-cards-tier2-load", "siyuan-lv-cards-tier2-start", "siyuan-lv-cards-tier2-end");
        } catch (err) {
            this.tier2Ready = false;
            lvLog("error", `[storage] Tier 2 load failed: ${sanitizeLvUserError(err)}`);
            throw err;
        }
    }

    // =========================================================================
    // 2. 写操作排队与并发链管理
    // =========================================================================

    /**
     * 将写操作加入当前 coordinator 监管的串行链条
     */
    public queueSave(key: string, data: unknown): Promise<void> {
        const prev = this.saveChains.get(key) || Promise.resolve();
        const write = async (): Promise<void> => {
            const payloadHash = this.hashOf(data);
            if (this.persistedHashes.get(key) === payloadHash) return;
            const manager = this.resolvePetalShardManager();
            if (manager && isShardedPetalKey(key)) {
                await manager.saveDelta(key, data);
                this.persistedHashes.set(key, payloadHash);
                return;
            }
            await this.options.saveData(key, data);
            this.persistedHashes.set(key, payloadHash);
        };
        const currentSave = prev.then(write, write);

        this.saveChains.set(key, currentSave);

        // 清理在途链：确保派生 Promise 静默消费错误，杜绝 Node unhandledRejection 逃逸
        currentSave
            .catch(() => {})
            .finally(() => {
                if (this.saveChains.get(key) === currentSave) {
                    this.saveChains.delete(key);
                }
            });

        return currentSave;
    }

    public save(key: string, data: unknown): Promise<void> {
        if (this.readOnlySlots.has(key)) {
            const reason = this.readOnlySlots.get(key) || "read failed";
            return Promise.reject(new Error(`[storage] slot "${key}" is read-only after Tier 1 load failure (${reason}); write blocked`));
        }
        return this.queueSave(key, data);
    }

    public saveOnce(key: string, operationId: string, data: unknown): Promise<void> {
        if (this.readOnlySlots.has(key)) {
            const reason = this.readOnlySlots.get(key) || "read failed";
            return Promise.reject(new Error(`[storage] slot "${key}" is read-only after Tier 1 load failure (${reason}); write blocked`));
        }
        const opKey = `${key}:${operationId}`;
        const prev = this.saveChains.get(opKey) || Promise.resolve();
        const write = async (): Promise<void> => {
            const payloadHash = this.hashOf(data);
            if (this.persistedHashes.get(key) === payloadHash) return;
            const manager = this.resolvePetalShardManager();
            if (manager && isShardedPetalKey(key)) {
                await manager.saveDelta(key, data);
                this.persistedHashes.set(key, payloadHash);
                return;
            }
            if (this.options.saveOnce) await this.options.saveOnce(key, operationId, data);
            else await this.options.saveData(key, data);
            this.persistedHashes.set(key, payloadHash);
        };
        const currentSave = prev.then(write, write);

        this.saveChains.set(opKey, currentSave);
        currentSave
            .catch(() => {})
            .finally(() => {
                if (this.saveChains.get(opKey) === currentSave) {
                    this.saveChains.delete(opKey);
                }
            });

        return currentSave;
    }

    public hasPendingWrites(): boolean {
        const hasTimers = Boolean(this.options.hasPendingTimers?.());
        return hasTimers || this.saveChains.size > 0;
    }

    // =========================================================================
    // 3. 全排空冲刷 (flush: allSettled 慢链/失败链/并发新写排空 + 50 轮上限)
    // =========================================================================

    public async flush(): Promise<void> {
        this.isFlushing = true;
        const flushErrors: unknown[] = [];
        const MAX_ROUNDS = 50;

        try {
            let rounds = 0;
            while (this.hasPendingWrites() && rounds < MAX_ROUNDS) {
                rounds++;

                // 1. 清空并触发待写定时器（如设置保存与 revlog 延时写入）
                if (this.options.triggerSettingsSave) {
                    try {
                        await this.options.triggerSettingsSave();
                    } catch (e) {
                        flushErrors.push(e);
                    }
                }
                if (this.options.triggerRevlogSave) {
                    try {
                        await this.options.triggerRevlogSave();
                    } catch (e) {
                        flushErrors.push(e);
                    }
                }

                // 2. allSettled 等待当前在途写链全部结算，失败不中断排空、慢链不遗漏
                const activeChains = Array.from(this.saveChains.values());
                if (activeChains.length > 0) {
                    const results = await Promise.allSettled(activeChains);
                    for (const res of results) {
                        if (res.status === "rejected") {
                            flushErrors.push(res.reason);
                        }
                    }
                }
            }

            if (this.hasPendingWrites()) {
                const remainingKeys = Array.from(this.saveChains.keys());
                throw new Error(
                    `[StorageCoordinator] Flush failed to drain within ${MAX_ROUNDS} rounds: remaining [${remainingKeys.join(", ")}]`,
                );
            }

            if (flushErrors.length > 0) {
                const firstErr = flushErrors[0];
                const aggregate = Object.assign(
                    firstErr instanceof Error ? firstErr : new Error(String(firstErr)),
                    { flushErrors },
                );
                throw aggregate;
            }
        } finally {
            this.isFlushing = false;
        }
    }

    // =========================================================================
    // 4. 25 槽联合灾备切面 (dumpData / restoreData)
    // =========================================================================

    public async dumpData(): Promise<Record<string, unknown>> {
        await this.ensureTier2Loaded();
        return withExternalIntakeLock(() => this.dumpDataLocked());
    }

    private async dumpDataLocked(): Promise<Record<string, unknown>> {
        await this.ensureTier2Loaded();
        await this.flush();

        const rawStores = await this.readAllStores();
        const stores = { ...rawStores };
        if (this.options.getMergedRevlog) {
            const mergedRevlog = this.options.getMergedRevlog();
            if (mergedRevlog && typeof mergedRevlog === "object") {
                stores[REVLOG_DATA] = JSON.parse(JSON.stringify(mergedRevlog));
            }
        }
        if (stores[SETTINGS_DATA] && typeof stores[SETTINGS_DATA] === "object" && !Array.isArray(stores[SETTINGS_DATA])) {
            stores[SETTINGS_DATA] = stripSecretsForStorage(stores[SETTINGS_DATA] as LvCardsSettings);
        }
        return {
            v: 1,
            plugin: this.pluginName,
            timestamp: Date.now(),
            exportedAt: new Date().toISOString(),
            stores,
        };
    }

    public async restoreData(data: Record<string, unknown>): Promise<boolean> {
        await this.ensureTier2Loaded();
        return withExternalIntakeLock(() => this.restoreDataLocked(data));
    }

    private async restoreDataLocked(data: Record<string, unknown>): Promise<boolean> {
        await this.ensureTier2Loaded();
        if (!data || typeof data !== "object" || Array.isArray(data)) return false;
        const rawRestore = data.stores && typeof data.stores === "object" && !Array.isArray(data.stores)
            ? (data.stores as Record<string, unknown>)
            : data;
        const allowedKeys = new Set<string>(ALL_STORE_KEYS);
        const restoreFiles: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(rawRestore)) {
            if (allowedKeys.has(k)) {
                restoreFiles[k] = v;
            }
        }
        if (Object.keys(restoreFiles).length === 0) return false;

        try {
            // 还原前先取消并丢弃内存中的防抖待写定时器，严禁在写盘后把旧内存覆写回刚还原的磁盘文件
            this.options.discardPendingTimers?.();
            const currentFiles = await this.readAllStores();
            if (Object.prototype.hasOwnProperty.call(restoreFiles, INTAKE_JOURNAL)) {
                assertSafeIntakeRestore(currentFiles[INTAKE_JOURNAL], restoreFiles[INTAKE_JOURNAL]);
                restoreFiles[INTAKE_JOURNAL] ??= { v: 1, entries: [] };
            }

            await applyRestoreTransaction({
                restoreFiles,
                currentFiles,
                saveFile: (key, val) =>
                    key === INTAKE_JOURNAL
                        ? writePluginJsonFile(this.pluginName, key, val ?? { v: 1, entries: [] })
                        : this.options.saveData(key, val),
                rollbackFailedKey: true,
                logError: (msg) => lvLog("error", msg),
            });

            if (Object.prototype.hasOwnProperty.call(restoreFiles, INTAKE_JOURNAL)) {
                const readback = await readPluginJsonFile(this.pluginName, INTAKE_JOURNAL);
                if (JSON.stringify(readback) !== JSON.stringify(restoreFiles[INTAKE_JOURNAL])) {
                    await writePluginJsonFile(
                        this.pluginName,
                        INTAKE_JOURNAL,
                        currentFiles[INTAKE_JOURNAL] ?? { v: 1, entries: [] },
                    );
                    throw new Error("Restored intake journal readback failed");
                }
            }

            for (const key of Object.keys(restoreFiles)) {
                this.clearSlotReadOnly(key);
            }
            this.options.discardPendingTimers?.();
            // 仅当快照实际替换了 revlog.json 时才允许删净分片目录（含他端分片/冲突副本），
            // 否则旧备份/未产生复习记录设备的快照/手工裁切快照会把本机当前复习明细分片误删。
            let shardPurgeOk = true;
            if (Object.prototype.hasOwnProperty.call(restoreFiles, REVLOG_DATA)) {
                try {
                    const purged = await purgeRevlogShards(this.resolveRevlogShardStorage());
                    if (purged.failedKeys.length > 0) {
                        shardPurgeOk = false;
                        lvLog("error", `[lvBackup] revlog shard purge incomplete: ${purged.failedKeys.join(", ")}`);
                    } else if (purged.removedKeys.length + purged.emptiedKeys.length > 0) {
                        lvLog("info", `[storage] purged ${purged.removedKeys.length + purged.emptiedKeys.length} stale revlog shard(s) after restore`);
                    }
                } catch (purgeErr) {
                    shardPurgeOk = false;
                    lvLog("error", `[lvBackup] revlog shard purge failed: ${purgeErr instanceof Error ? purgeErr.message : String(purgeErr)}`);
                }
            }
            const petalManager = this.resolvePetalShardManager();
            if (petalManager) {
                for (const shardedKey of SHARDED_PETAL_KEYS) {
                    if (!Object.prototype.hasOwnProperty.call(restoreFiles, shardedKey)) continue;
                    const purged = await petalManager.purgeSlot(shardedKey);
                    if (purged.failedKeys.length > 0) {
                        shardPurgeOk = false;
                        lvLog("error", `[lvBackup] petal shard purge incomplete (${shardedKey}): ${purged.failedKeys.join(", ")}`);
                    }
                }
            }
            if (this.options.reloadLocalStoresBounded) {
                await this.options.reloadLocalStoresBounded(Object.keys(restoreFiles), { discardPending: true });
            }
            return shardPurgeOk;
        } catch (e) {
            lvLog("error", `[lvBackup] restore failed: ${sanitizeLvUserError(e)}`);
            return false;
        }
    }
}

export function createStorageCoordinator(options: StorageCoordinatorOptions): StorageCoordinator {
    return new StorageCoordinator(options);
}
