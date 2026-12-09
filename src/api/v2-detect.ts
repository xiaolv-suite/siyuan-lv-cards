import { fetchSyncPost } from "siyuan";
import { normalizeMigrationStatus, type FlashcardV2State, type MigrationStatus } from "./v2-contract";
import { requestWithPolicy, RequestError } from "../libs/request";
import { unwrapKernelData } from "../libs/kernel-response";

export { normalizeMigrationStatus };
export type { FlashcardV2State, MigrationStatus };

/** 单次探测超时；rc.1 的 getMigrationStatus 会等待后台闪卡加载，启动探测需要多次重试。 */
export const V2_TIMEOUT_MS = 3000;
export const V2_STARTUP_ATTEMPTS = 4;

/**
 * 会话级 404 熔断标记：SiYuan v3.1~v3.8.12 无 `/api/flashcard/*` 路由，
 * 首次探测返回 404 后自动置为 true，后续静默走 Track A（0 次 V2 请求），除非显式传 force: true。
 */
let v2EndpointMissing404 = false;

export function isV2EndpointMissing(): boolean {
    return v2EndpointMissing404;
}

export function resetV2DetectCache(): void {
    v2EndpointMissing404 = false;
}

function is404Error(err: unknown): boolean {
    if (!err || typeof err !== "object") return false;
    const status = (err as { status?: unknown }).status;
    if (status === 404) return true;
    const msg = String((err as { message?: unknown }).message ?? "");
    return /\b404\b|not found/i.test(msg);
}

function isTimeoutError(err: unknown): boolean {
    return err instanceof RequestError && err.kind === "timeout";
}

export type V2DetectReason = "missing" | "timeout" | "error";

/**
 * 探测结果。`transient` 表示宿主仍在加载或网络暂时失败：
 * 调用方应保留上一次已知状态并稍后重试，不能当成 Legacy/无 V2 永久缓存。
 */
export interface V2DetectResult {
    status: MigrationStatus | null;
    reason?: V2DetectReason;
    transient: boolean;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise(resolve => {
        if (signal?.aborted) {
            resolve();
            return;
        }
        const timer = setTimeout(() => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
        }, ms);
        const onAbort = () => {
            clearTimeout(timer);
            resolve();
        };
        signal?.addEventListener("abort", onAbort, { once: true });
    });
}

async function probeFlashcardV2(options: {
    timeoutMs: number;
    force: boolean;
    signal?: AbortSignal;
}): Promise<V2DetectResult> {
    try {
        const resp: any = await requestWithPolicy(
            () => (fetchSyncPost as any)("/api/flashcard/getMigrationStatus", {}),
            {
                timeoutMs: options.timeoutMs,
                readOnly: true,
                retries: 0,
                signal: options.signal,
                dedupeKey: options.force ? undefined : "v2:getMigrationStatus:{}",
                latestKey: "v2:getMigrationStatus",
            },
        );
        if (resp && typeof resp === "object" && resp.code === 404) {
            v2EndpointMissing404 = true;
            return { status: null, reason: "missing", transient: false };
        }
        v2EndpointMissing404 = false;
        const data = unwrapKernelData<unknown>(resp);
        return { status: normalizeMigrationStatus(data), transient: false };
    } catch (err) {
        if (is404Error(err)) {
            v2EndpointMissing404 = true;
            return { status: null, reason: "missing", transient: false };
        }
        return {
            status: null,
            reason: isTimeoutError(err) ? "timeout" : "error",
            transient: true,
        };
    }
}

/**
 * 带重试的 V2 探测。启动阶段（startup: true）默认 4 次 × 3 秒，覆盖 rc.1
 * 闪卡后台加载的等待窗口；404 仍只探一次并熔断，不把超时误判成 Legacy。
 */
export async function detectFlashcardV2Result(options: {
    force?: boolean;
    startup?: boolean;
    timeoutMs?: number;
    attempts?: number;
    signal?: AbortSignal;
} = {}): Promise<V2DetectResult> {
    if (!options.force && v2EndpointMissing404) {
        return { status: null, reason: "missing", transient: false };
    }

    const attempts = Math.max(1, options.attempts ?? (options.startup ? V2_STARTUP_ATTEMPTS : 2));
    const timeoutMs = Math.max(250, options.timeoutMs ?? V2_TIMEOUT_MS);
    let last: V2DetectResult = { status: null, reason: "error", transient: true };

    for (let attempt = 0; attempt < attempts; attempt++) {
        if (options.signal?.aborted) break;
        last = await probeFlashcardV2({
            timeoutMs,
            force: Boolean(options.force),
            signal: options.signal,
        });
        if (!last.transient) return last;
        if (attempt + 1 < attempts) {
            await sleep(Math.min(500 * 2 ** attempt, 3000), options.signal);
        }
    }
    return last;
}

/**
 * 兼容旧调用方：只返回状态。启动链路请用 `detectFlashcardV2Result`，
 * 以便在 transient 时保留上一次已知状态。
 */
export async function detectFlashcardV2(options: {
    force?: boolean;
    signal?: AbortSignal;
} = {}): Promise<MigrationStatus | null> {
    return (await detectFlashcardV2Result({ ...options, attempts: 2 })).status;
}
