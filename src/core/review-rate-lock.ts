/**
 * topic#150 LV-B-10 / LV-A-01：评分写回执 unknown 后按卡锁定评分入口，直到用户显式刷新队列核对。
 */
export function isReceiptUnknownLocked(unknownCardID: string | null | undefined, cardID: string | null | undefined): boolean {
    const locked = String(unknownCardID ?? "").trim();
    const currentId = String(cardID ?? "").trim();
    return Boolean(locked && currentId && locked === currentId);
}
