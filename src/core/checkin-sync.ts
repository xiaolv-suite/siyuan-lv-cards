/**
 * 闪卡复习 -> 小驴打卡同步服务（Track A / V2 原生复习共用）
 */
import { findMatchingCheckinItemId, logCheckinEventSafely } from "@/libs/ecosystem-bridge-kit";
import { getCardsBridgeCallerProof } from "@/core/bridge-caller-proof";

export interface SyncReviewCheckinParams {
    configuredItemId?: string;
    reviewedCount: number;
    today: string;
    note?: string;
}

export async function syncReviewCheckinProgress(
    params: SyncReviewCheckinParams,
): Promise<{ ok: boolean; autoMatched: boolean; itemId?: string }> {
    const { reviewedCount, today, note } = params;
    if (!Number.isFinite(reviewedCount) || reviewedCount <= 0) {
        return { ok: false, autoMatched: false };
    }
    let itemId = String(params.configuredItemId ?? "").trim();
    let autoMatched = false;
    if (!itemId) {
        itemId = (await findMatchingCheckinItemId().catch(() => null)) ?? "";
        if (itemId) autoMatched = true;
    }
    if (!itemId) {
        return { ok: false, autoMatched: false };
    }
    const ok = await logCheckinEventSafely({
        itemId,
        value: reviewedCount,
        unit: "张",
        externalRef: `cards:${itemId}:${today}`,
        note: note ?? `完成闪卡复习 ${reviewedCount} 张`,
        callerProof: getCardsBridgeCallerProof(),
    });
    return { ok, autoMatched, itemId };
}
