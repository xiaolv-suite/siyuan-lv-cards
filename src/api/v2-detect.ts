import { fetchSyncPost } from "siyuan";
import { normalizeMigrationStatus, type FlashcardV2State, type MigrationStatus } from "./v2-contract";
import { requestWithPolicy } from "../libs/request";
import { unwrapKernelData } from "../libs/kernel-response";

export { normalizeMigrationStatus };
export type { FlashcardV2State, MigrationStatus };

export const V2_TIMEOUT_MS = 3000;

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

export async function detectFlashcardV2(options: { force?: boolean } = {}): Promise<MigrationStatus | null> {
    if (!options.force && v2EndpointMissing404) {
        return null;
    }
    try {
        const resp: any = await requestWithPolicy(
            () => (fetchSyncPost as any)("/api/flashcard/getMigrationStatus", {}),
            {
                timeoutMs: V2_TIMEOUT_MS,
                readOnly: true,
                retries: 1,
                dedupeKey: options.force ? undefined : "v2:getMigrationStatus:{}",
                latestKey: "v2:getMigrationStatus",
            },
        );
        if (resp && typeof resp === "object" && resp.code === 404) {
            v2EndpointMissing404 = true;
            return null;
        }
        v2EndpointMissing404 = false;
        const data = unwrapKernelData<unknown>(resp);
        return normalizeMigrationStatus(data);
    } catch (err) {
        if (is404Error(err)) {
            v2EndpointMissing404 = true;
        }
        return null;
    }
}
