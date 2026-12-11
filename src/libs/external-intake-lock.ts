/**
 * 同源（含备份/还原快照与外部制卡收件箱）跨窗口互斥锁。
 *
 * 安全上下文（https / localhost）优先用 Web Locks API 做跨窗互斥；
 * 局域网 http://192.168.x.x:6806 或部分 Android WebView 没有 navigator.locks，
 * 此时降级为「同页串行队列」——只损失跨窗互斥，绝不让备份/恢复/外部接入直接报错炸库。
 * 降级队列对失败任务静默续链，单个失败绝不卡死后续任务。
 */

/** 同页串行队列尾节点（无 navigator.locks 时的唯一互斥通道） */
let fallbackQueue: Promise<unknown> = Promise.resolve();

const LOCK_NAME = "lv-cards:external-intake-v1";
const LOCK_TIMEOUT_MS = 15000;

function withPageQueue<T>(task: () => Promise<T>): Promise<T> {
    const run = fallbackQueue.then(task, task);
    fallbackQueue = run.catch(() => undefined);
    return run;
}

function isLockApiUnavailable(err: unknown): boolean {
    const name = (err as { name?: string } | null)?.name ?? "";
    const message = String((err as { message?: string } | null)?.message ?? "");
    return name === "NotSupportedError"
        || name === "SecurityError"
        || name === "InvalidStateError"
        || /not supported|insecure|secure context/i.test(message);
}

export function withExternalIntakeLock<T>(task: () => Promise<T>): Promise<T> {
    const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
    if (!locks || typeof locks.request !== "function") {
        // 非安全 HTTP / 无 Web Locks 环境：单窗互斥锁兜底，不阻断备份与外部接入。
        return withPageQueue(task);
    }
    let ctrl: AbortController | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
        ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
        timer = ctrl ? setTimeout(() => ctrl!.abort(new Error("External intake lock acquisition timeout")), LOCK_TIMEOUT_MS) : null;
        const opts = ctrl ? { signal: ctrl.signal } : undefined;
        const request = locks.request(LOCK_NAME, opts as any, async () => {
            if (timer) clearTimeout(timer);
            return await task();
        });
        return Promise.resolve(request)
            .then((value) => value as T)
            .catch((err) => {
                // 宿主声明 Web Locks 不可用（部分 WebView）→ 退化为同页队列，绝不把任务丢给用户报错。
                if (isLockApiUnavailable(err)) return withPageQueue(task);
                throw err;
            })
            .finally(() => {
                if (timer) clearTimeout(timer);
            }) as Promise<T>;
    } catch (err) {
        if (timer) clearTimeout(timer);
        if (isLockApiUnavailable(err)) return withPageQueue(task);
        // 同步抛错（API 存在但实现拒绝）同样按不可用降级，避免直接炸掉备份链路。
        return withPageQueue(task);
    }
}
