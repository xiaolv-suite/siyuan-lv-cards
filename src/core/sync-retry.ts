/**
 * 思源同步锁瞬态错误探测与指数退避重试（纯逻辑，node 可单测）
 */

const SYNC_LOCK_PATTERN = /正在应用同步改动|处理或取消恢复结束后可继续编辑|applying\s*sync|sync\s*(?:lock|in\s*progress)|database\s*(?:is\s*)?locked/i;

export function isSyncLockTransientError(err: unknown): boolean {
    const raw = err instanceof Error ? err.message : String(err ?? "");
    if (!raw) return false;
    if (SYNC_LOCK_PATTERN.test(raw)) return true;
    const hasNegOne = /code[=：:]\s*-1\b/i.test(raw) || (typeof err === "object" && err !== null && (err as { code?: unknown }).code === -1);
    return hasNegOne && /同步|sync|lock|busy/i.test(raw);
}

export interface RetryOnSyncLockOptions {
    delaysMs?: readonly number[];
    onRetry?: (attempt: number, totalRetries: number, err: unknown) => void;
    isCancelled?: () => boolean;
    sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

export async function retryOnSyncLock<T>(
    task: () => Promise<T>,
    options: RetryOnSyncLockOptions = {},
): Promise<T> {
    const delays = options.delaysMs ?? [1200, 2500];
    const sleepFn = options.sleep ?? defaultSleep;
    let attempt = 0;

    while (true) {
        try {
            return await task();
        } catch (err) {
            if (options.isCancelled?.()) throw err;
            if (!isSyncLockTransientError(err) || attempt >= delays.length) {
                throw err;
            }
            const delay = delays[attempt] ?? 1200;
            attempt += 1;
            options.onRetry?.(attempt, delays.length, err);
            await sleepFn(delay);
            if (options.isCancelled?.()) throw err;
        }
    }
}
