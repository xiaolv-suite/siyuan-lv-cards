/**
 * topic#150 LV-B-10 / LV-A-01：评分写回执 unknown 后按卡锁定评分入口，直到用户显式刷新队列核对。
 */
export function isReceiptUnknownLocked(unknownCardID: string | null | undefined, cardID: string | null | undefined): boolean {
    const locked = String(unknownCardID ?? "").trim();
    const currentId = String(cardID ?? "").trim();
    return Boolean(locked && currentId && locked === currentId);
}

/**
 * 刷新队列后才决定是否解除 unknown 锁：仅刷新成功（loadQueue 返回 true）才清空；
 * 刷新失败（网络/内核错误或被更新的加载取代）保持锁定，避免用户再次评分造成二次写入。
 */
export function resolveUnknownReceiptCardIDAfterRefresh(currentUnknownCardID: string, refreshedOk: boolean): string {
    return refreshedOk ? "" : String(currentUnknownCardID ?? "");
}
