/**
 * 统一持久化队列（AQ-4 + T-W2-12 同步友好落盘）：插件私有数据的 saveData 调用全部经过这里——
 * - 同 key 串行（前一笔完成后才写下一笔，故障注入不会用旧数据覆盖先写数据）；
 * - 有限重试（默认 2 次尝试 + 退避），重试耗尽才上报失败；
 * - 序列化内容哈希短路：与上次已落盘内容相同则跳过同步写盘（可用 seed 注入启动基线）；
 * - T-W2-12：每个 key 复用 lv-kit `lvSyncSafePersist`：eventBus `sync-start` 期间暂存不写盘，
 *   `sync-end` 后默认 2500ms 合并为一次写入；`dispose()` 释放监听/定时器且之后不再写盘；
 * - 可观测：ok/fail 计数、最近成功时间、最近错误，诊断可导出；失败回调由宿主提示用户。
 */

import {
    lvSyncSafePersist,
    type LvSyncSafeEventTarget,
    type LvSyncSafePersist,
} from "@/libs/core/lv-sync-safe-persist";

export interface PersistStats {
    key: string;
    ok: number;
    fail: number;
    lastOkTs: number;
    lastError: string;
}

export interface PersistOptions {
    /** 总尝试次数（含首次），默认 2 */
    attempts?: number;
    /** 重试退避毫秒，默认 500 */
    retryDelayMs?: number;
    /** 最终失败回调（限流由宿主处理） */
    onFail?: (key: string, error: Error) => void;
    /** 每次成功回调（宿主刷新 lastWrite 展示） */
    onOk?: (key: string) => void;
    /** T-W2-12：eventBus 适配器（sync-start/sync-end）；不传则不监听全局 window 事件 */
    syncSafeEventTarget?: LvSyncSafeEventTarget | null;
    /** T-W2-12：sync-end 后合并写盘延迟毫秒（默认 2500ms） */
    syncSafeCoalesceMs?: number;
}

export interface PersistQueue {
    save(key: string, data: unknown): Promise<void>;
    /**
     * 幂等写入：相同 key + operationId 在已完成或进行中时复用同一结果，
     * 用于提交按钮/恢复任务等可能被重复触发的写操作。
     */
    saveOnce(key: string, operationId: string, data: unknown): Promise<void>;
    /** 注入已落盘基线（启动装载后调用），使无变更写入短路 */
    seed(key: string, data: unknown): void;
    /** 等待全部在途写入完成并触发各 key flush（卸载前冲刷；上限 deadlineMs 防止无限等待） */
    waitAll(deadlineMs?: number): Promise<boolean>;
    stats(): PersistStats[];
    /** 是否存在尚未成功的写入（诊断用） */
    hasFailures(): boolean;
    /** T-W2-12：卸载时释放同步监听/合并定时器，并丢弃未落盘暂存；之后 save 不再写盘 */
    dispose(): void;
}

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

function snapshot<T>(data: T): T {
    // saveData is asynchronous; callers often continue mutating their runtime
    // object before the queued write starts. Capture an immutable payload at
    // enqueue time so a later mutation can never overwrite this operation's
    // intended snapshot. All plugin stores are JSON-compatible plain data.
    try {
        if (typeof structuredClone === "function") return structuredClone(data);
    } catch { /* fall through to JSON clone */ }
    try {
        return JSON.parse(JSON.stringify(data)) as T;
    } catch {
        // Preserve legacy behavior for a non-serializable test double; the
        // host will report the actual serialization failure if any.
        return data;
    }
}

export function createPersist(impl: (key: string, data: unknown) => Promise<void>, opts: PersistOptions = {}): PersistQueue {
    const attempts = Math.max(1, opts.attempts ?? 2);
    const retryDelayMs = Math.max(0, opts.retryDelayMs ?? 500);
    const stores = new Map<string, LvSyncSafePersist<unknown>>();
    const operations = new Map<string, Promise<void>>();
    const MAX_IDEMPOTENCY_KEYS = 1024;
    const statsMap = new Map<string, PersistStats>();
    const statOf = (key: string): PersistStats => {
        let s = statsMap.get(key);
        if (!s) {
            s = { key, ok: 0, fail: 0, lastOkTs: 0, lastError: "" };
            statsMap.set(key, s);
        }
        return s;
    };

    let disposed = false;
    let syncing = false;
    const syncTarget = opts.syncSafeEventTarget ?? null;
    const onSyncStart = () => {
        if (disposed) return;
        syncing = true;
        for (const store of stores.values()) store.handleSyncStart();
    };
    const onSyncEnd = () => {
        if (disposed) return;
        syncing = false;
        for (const store of stores.values()) store.handleSyncEnd();
    };
    if (syncTarget && typeof syncTarget.addEventListener === "function") {
        try {
            syncTarget.addEventListener("sync-start", onSyncStart);
            syncTarget.addEventListener("sync-end", onSyncEnd);
        } catch { /* ignore */ }
    }

    async function attempt(key: string, data: unknown): Promise<void> {
        let lastError: Error = new Error("not attempted");
        for (let i = 0; i < attempts; i++) {
            if (i > 0) {
                await sleep(retryDelayMs * i);
            }
            try {
                await impl(key, data);
                const s = statOf(key);
                s.ok += 1;
                s.lastOkTs = Date.now();
                opts.onOk?.(key);
                return;
            } catch (e) {
                lastError = e instanceof Error ? e : new Error(String(e));
                if ((e as any)?.code === 410 || lastError.message?.includes("lifecycle has ended") || lastError.message?.includes("Plugin lifecycle")) {
                    (lastError as any).code = 410;
                    break;
                }
            }
        }
        const s = statOf(key);
        s.fail += 1;
        s.lastError = lastError.message;
        opts.onFail?.(key, lastError);
        throw lastError;
    }

    const getStore = (key: string): LvSyncSafePersist<unknown> => {
        let store = stores.get(key);
        if (!store) {
            store = lvSyncSafePersist<unknown>({
                write: async (payload) => {
                    /* 保持 AQ-4 的异步调度语义：写操作不在 save() 同步栈内启动 */
                    await Promise.resolve();
                    await attempt(key, payload);
                },
                eventTarget: null,
                coalesceMs: opts.syncSafeCoalesceMs,
            });
            stores.set(key, store);
            if (syncing) store.handleSyncStart();
        }
        return store;
    };

    const queue: PersistQueue = {
        async save(key: string, data: unknown): Promise<void> {
            if (disposed) return;
            const payload = snapshot(data);
            await getStore(key).save(payload);
        },
        saveOnce(key: string, operationId: string, data: unknown): Promise<void> {
            if (disposed) return Promise.resolve();
            const id = `${key}\u0000${operationId}`;
            const existing = operations.get(id);
            if (existing) return existing;
            const pending = queue.save(key, data);
            operations.set(id, pending);
            while (operations.size > MAX_IDEMPOTENCY_KEYS) {
                const oldest = operations.keys().next().value;
                if (oldest === undefined) break;
                operations.delete(oldest);
            }
            // Keep completed operations for the lifetime of the queue so a
            // duplicate click after success remains a no-op. Failed writes are
            // removed and can be retried explicitly by the caller.
            pending.catch(() => {
                if (operations.get(id) === pending) operations.delete(id);
            });
            return pending;
        },
        seed(key: string, data: unknown): void {
            if (disposed) return;
            getStore(key).markPersisted(snapshot(data));
        },
        async waitAll(deadlineMs = 3000): Promise<boolean> {
            // 卸载/重载前强制冲刷：即使正处于 sync-start 暂存期，也必须把 pending 写盘，
            // 不能因 syncing=true 让 flush() 直接返回 "syncing" 而丢失最后改动。
            syncing = false;
            const all = Promise.all([...stores.values()].map((store) => {
                if (store.isSyncing()) store.handleSyncEnd();
                return store.flush().catch(() => undefined);
            })).then(() => true);
            let timer: ReturnType<typeof setTimeout> | undefined;
            const deadline = new Promise<boolean>(resolve => {
                timer = setTimeout(() => resolve(false), Math.max(0, deadlineMs));
            });
            try {
                return await Promise.race([all, deadline]);
            } finally {
                if (timer !== undefined) clearTimeout(timer);
            }
        },
        stats(): PersistStats[] {
            return [...statsMap.values()];
        },
        hasFailures(): boolean {
            return [...statsMap.values()].some(s => s.fail > 0);
        },
        dispose(): void {
            if (disposed) return;
            disposed = true;
            syncing = false;
            if (syncTarget && typeof syncTarget.removeEventListener === "function") {
                try {
                    syncTarget.removeEventListener("sync-start", onSyncStart);
                    syncTarget.removeEventListener("sync-end", onSyncEnd);
                } catch { /* ignore */ }
            }
            for (const store of stores.values()) store.dispose();
            stores.clear();
            operations.clear();
        },
    };

    return queue;
}
