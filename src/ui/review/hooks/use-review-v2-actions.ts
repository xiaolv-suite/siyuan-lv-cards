/**
 * 复习页 3.9 V2 原生卡动作与卡组树展开 Hook（从 review.svelte 拆出，T-W3-05）
 *
 * 负责：
 * - 星标联动原生旗标（setFlag）；
 * - 「今天不学」联动原生 bury（含 V1 skip 降级）；
 * - 原生「稍后编辑」标记；
 * - 复习中调整卡片所属卡组（setReviewSetMemberships）；
 * - 卡组树父组范围展开为 `reviewSetIDs[]`。
 */

import { showMessage } from "@/libs/notice";
import { skipReviewRiffCard, type RiffDeck, type RiffDueCard } from "@/api/riff";
import {
    hasV2TransportAvailable,
    manageV2CardsSafe,
    setV2CardFlag,
    setV2ReviewSetMembershipsSafe,
} from "@/api/v2-adapter";
import { setFlashcardEditLater } from "@/api/v2-client";
import { invalidateDueCache } from "@/api/due-shared";
import { friendlyError } from "@/api/errors";
import type { FlashcardV2State } from "@/api/v2-contract";

export type ReviewQueueCardLike = RiffDueCard & {
    isV2Card?: boolean;
    deckID: string;
    cardID: string;
    blockID: string;
};

export interface ReviewV2ActionsDeps {
    getCurrentCard: () => ReviewQueueCardLike | null;
    getV2State: () => FlashcardV2State | null;
    getScopeKey: () => string;
    getPresentedDecks: () => readonly RiffDeck[];
    getCurrentRiffTitle: () => string;
    getI18n: () => any;
    tx: (key: string, fallback: string, params?: Record<string, string | number>) => string;
    onCardDeckUpdated: (card: ReviewQueueCardLike, targetDeckID: string) => void;
    setNativeFlagBusy: (busy: boolean) => void;
    getNativeFlagBusy: () => boolean;
}

/**
 * 卡组树父组复习连子树一起刷（`reviewSetIDs[]`）：
 * 返回空数组 = 非卡组范围或无子组，调用方沿用 scopeKey 单值路径。
 */
export function buildReviewSetIDsForScope(
    scope: string,
    parentMap: Record<string, string> | undefined,
    deckList: readonly RiffDeck[],
): string[] {
    if (!scope.startsWith("deck:")) return [];
    const root = scope.slice(5).trim();
    if (!root || !parentMap || Object.keys(parentMap).length === 0) return [];
    const childrenOf = new Map<string, string[]>();
    for (const [child, parent] of Object.entries(parentMap)) {
        if (!child || !parent) continue;
        const list = childrenOf.get(parent);
        if (list) list.push(child);
        else childrenOf.set(parent, [child]);
    }
    const ids: string[] = [];
    const walk = (id: string, depth: number) => {
        if (!id || depth > 12 || ids.includes(id)) return;
        ids.push(id);
        for (const child of childrenOf.get(id) ?? []) walk(child, depth + 1);
    };
    walk(root, 0);
    if (ids.length <= 1) return [];
    const known = new Set(deckList.map((d) => d.id));
    const filtered = ids.filter((id) => known.size === 0 || known.has(id));
    return filtered.length > 1 ? filtered : [];
}

export function createReviewV2Actions(deps: ReviewV2ActionsDeps) {
    const nativeFlaggedByPlugin = new Set<string>();

    const isV2ActiveCard = (): boolean => {
        const card = deps.getCurrentCard();
        return deps.getV2State() === "Active" && Boolean(card?.isV2Card);
    };

    const syncNativeFlagForStar = async (cardID: string, starred: boolean): Promise<void> => {
        if (!cardID) return;
        if (deps.getV2State() !== "Active") return;
        try {
            if (starred) {
                await setV2CardFlag([cardID], 1);
                nativeFlaggedByPlugin.add(cardID);
            } else if (nativeFlaggedByPlugin.has(cardID)) {
                await setV2CardFlag([cardID], 0);
                nativeFlaggedByPlugin.delete(cardID);
            }
        } catch {
            return;
        }
    };

    const buryNativelyForSuspend = async (card: ReviewQueueCardLike): Promise<void> => {
        if (!card?.cardID) return;
        const endOfDay = new Date();
        endOfDay.setHours(23, 59, 59, 999);
        if (deps.getV2State() === "Active" && card.isV2Card) {
            try {
                const ok = await manageV2CardsSafe("bury", [card.cardID], {
                    buriedUntil: endOfDay.getTime(),
                    reason: "suspend-today",
                });
                if (ok) return;
            } catch {
                // 内核不支持 bury 时回退至今日跳过
            }
        }
        try {
            await skipReviewRiffCard(card.deckID, card.cardID);
        } catch {
            return;
        }
    };

    const toggleNativeFlagCurrent = async (): Promise<void> => {
        const card = deps.getCurrentCard();
        if (!card || deps.getNativeFlagBusy()) return;
        if (!isV2ActiveCard()) {
            showMessage(deps.tx("c1254_cards_0110", "原生旗标只在思源 3.9 闪卡（V2 Active）下可用"), 2600, "info");
            return;
        }
        deps.setNativeFlagBusy(true);
        try {
            const next = !nativeFlaggedByPlugin.has(card.cardID);
            await setV2CardFlag([card.cardID], next ? 1 : 0);
            if (next) nativeFlaggedByPlugin.add(card.cardID);
            else nativeFlaggedByPlugin.delete(card.cardID);
            showMessage(
                next
                    ? deps.tx("c1254_cards_0111", "已打思源原生旗标 1")
                    : deps.tx("c1254_cards_0112", "已清除原生旗标"),
                1800,
                "info",
            );
        } catch (e: unknown) {
            showMessage(friendlyError(e, deps.getI18n()), 2600, "error");
        } finally {
            deps.setNativeFlagBusy(false);
        }
    };

    const markCurrentEditLater = async (): Promise<void> => {
        const card = deps.getCurrentCard();
        if (!card) return;
        if (!isV2ActiveCard()) {
            showMessage(deps.tx("c1254_cards_0113", "稍后编辑标记只在思源 3.9 闪卡（V2 Active）下可用"), 2600, "info");
            return;
        }
        const note = String(deps.getCurrentRiffTitle() || "").trim() || "复习时标记：稍后回原文修订";
        try {
            await setFlashcardEditLater({
                cardID: card.cardID,
                enabled: true,
                note: note.slice(0, 80),
                changedAt: Date.now(),
            });
            showMessage(deps.tx("c1254_cards_0114", "已标记稍后编辑（原生稍后修订清单可见）"), 2000, "info");
        } catch (e: unknown) {
            showMessage(friendlyError(e, deps.getI18n()), 2600, "error");
        }
    };

    const moveCurrentToDeck = async (targetDeckID: string): Promise<boolean> => {
        const card = deps.getCurrentCard();
        const cleanTarget = String(targetDeckID || "").trim();
        if (!card?.cardID || !cleanTarget) return false;
        const v2State = deps.getV2State();
        const t = deps.getI18n();
        if (v2State !== "Active" || !card.isV2Card || !hasV2TransportAvailable()) {
            showMessage(t.review.moveDeckV2Only, 3000, "info");
            return false;
        }
        const scopeKey = deps.getScopeKey();
        const sourceDeckID = String(card.deckID || (scopeKey.startsWith("deck:") ? scopeKey.slice(5) : "")).trim();
        if (sourceDeckID === cleanTarget) return true;
        const presentedDecks = deps.getPresentedDecks();
        const targetDeck = presentedDecks.find((d) => d.id === cleanTarget) as any;
        const sourceDeck = presentedDecks.find((d) => d.id === sourceDeckID) as any;
        try {
            await setV2ReviewSetMembershipsSafe(cleanTarget, [card.cardID], "include");
            if (sourceDeckID) {
                await setV2ReviewSetMembershipsSafe(
                    sourceDeckID,
                    [card.cardID],
                    sourceDeck?.isDynamic ? "exclude" : "automatic",
                );
            }
            deps.onCardDeckUpdated(card, cleanTarget);
            invalidateDueCache();
            const deckName = targetDeck?.name ?? cleanTarget;
            showMessage(t.review.moveDeckDone.replace("${deck}", deckName), 2400, "info");
            return true;
        } catch (e: unknown) {
            showMessage(friendlyError(e, t), 3600, "error");
            return false;
        }
    };

    return {
        nativeFlaggedByPlugin,
        isV2ActiveCard,
        syncNativeFlagForStar,
        buryNativelyForSuspend,
        toggleNativeFlagCurrent,
        markCurrentEditLater,
        moveCurrentToDeck,
    };
}
