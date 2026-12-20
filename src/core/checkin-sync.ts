/**
 * 闪卡复习 -> 小驴打卡同步服务（Track A / V2 原生复习共用）
 */
import { findMatchingCheckinItemId, getBridgeSafely, logCheckinEventOutcome, type CheckinBridgeApi } from "@/libs/ecosystem-bridge-kit";
import { getCardsBridgeCallerProof } from "@/core/bridge-caller-proof";

/** 读取打卡项当前单位；未安装/未就绪/查询失败时安静返回 undefined。 */
function findCheckinItemUnit(itemId: string): string | undefined {
    const id = String(itemId ?? "").trim();
    if (!id || typeof window === "undefined") return undefined;
    const checkin = getBridgeSafely<CheckinBridgeApi>("checkin");
    if (!checkin || typeof checkin.queryItems !== "function") return undefined;
    try {
        const items = checkin.queryItems({ includeArchived: true });
        return Array.isArray(items) ? items.find(item => item.id === id)?.unit?.trim() : undefined;
    } catch {
        return undefined;
    }
}

export interface SyncReviewCheckinParams {
    configuredItemId?: string;
    reviewedCount: number;
    today: string;
    note?: string;
    /**
     * 同一场复习 / 同一个原生评分事件的稳定键。
     * 同一天多场复习必须不同，重试必须相同；缺省保留旧的日级键以兼容外部调用。
     */
    occurrenceKey?: string;
    /** 事件实际发生时间（原生评分用事件 ts；插件会话用收工时刻）。 */
    occurredAt?: string;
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
    // 不硬编码 unit：打卡按完成日修订单位入账，避免项目设成「次」时 mapping-changed。
    // 同时用 occurrenceKey 区分同一天多场复习/多个原生评分事件，重试仍保持幂等。
    const itemUnit = findCheckinItemUnit(itemId) || "项";
    const occurrenceKey = String(params.occurrenceKey ?? "").trim() || "daily";
    const outcome = await logCheckinEventOutcome({
        itemId,
        value: reviewedCount,
        externalRef: `cards:${itemId}:${today}:${occurrenceKey}`,
        note: note ?? `完成闪卡复习 ${reviewedCount} ${itemUnit}`,
        occurredAt: params.occurredAt,
        callerProof: getCardsBridgeCallerProof(),
    });
    return { ok: outcome.state === "applied" && outcome.data === true, autoMatched, itemId };
}
