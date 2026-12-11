/**
 * 同源兄弟卡防剧透与分散机制（对标 Anki Bury Siblings 机制）。
 * 当一个原笔记块包含多个挖空或正反双向卡时，同一会话中同日出现会产生即时语境剧透。
 * 本模块提供纯函数，用于同源兄弟卡识别、安全分散与推迟，确保每一次提取努力（Desirable Difficulty）真实有效。
 */
import {
    DEFAULT_HORIZON_DAYS,
    DEFAULT_PROTECTED_PRIORITIES,
    addDaysMs,
    buildLoadPreview,
    dayKeyFromMs,
    dayOffsetFrom,
    priorityWeight,
    shiftToDay,
    startOfDayMs,
    type DueMove,
    type HelperCardInput,
    type LoadPreview,
} from "./fsrs-helper";

export interface SiblingCardLike {
    blockID?: string;
    sourceBlockId?: string;
    cardID: string;
    rootID?: string;
    docId?: string;
    sourceDocId?: string;
    [key: string]: unknown;
}

/**
 * 提取卡片的同源关键标识（支持按块或按文档）
 */
export function getSiblingKey(card: SiblingCardLike, mode: "block" | "doc" = "block"): string {
    if (!card) return "";
    if (mode === "doc") {
        return String(card.sourceDocId ?? card.docId ?? card.rootID ?? card.sourceBlockId ?? card.blockID ?? "");
    }
    return String(card.sourceBlockId ?? card.blockID ?? "");
}

export interface BurySiblingsResult<T> {
    retained: T[];
    buriedCards: T[];
    buriedCount: number;
    buriedBlockIDs: string[];
}

/**
 * 依据 blockID / sourceBlockId 过滤同源兄弟卡：
 * 同一会话队列中，每个源块优先仅保留 1 张卡片进行测试，其余兄弟卡推迟到后续复习，杜绝虚假熟练感。
 */
export function filterBurySiblings<T extends SiblingCardLike>(cards: readonly T[]): BurySiblingsResult<T> {
    const seen = new Set<string>();
    const retained: T[] = [];
    const buriedCards: T[] = [];
    const buriedBlockIDs: string[] = [];

    for (const card of cards) {
        const bid = getSiblingKey(card, "block");
        if (!bid) {
            retained.push(card);
            continue;
        }
        if (!seen.has(bid)) {
            seen.add(bid);
            retained.push(card);
        } else {
            buriedCards.push(card);
            if (!buriedBlockIDs.includes(bid)) {
                buriedBlockIDs.push(bid);
            }
        }
    }

    return {
        retained,
        buriedCards,
        buriedCount: buriedCards.length,
        buriedBlockIDs,
    };
}

/**
 * 计算队列中相邻同源卡片的冲突对数（用于量化检验打散效果）
 */
export function countSiblingClashes<T extends SiblingCardLike>(cards: readonly T[]): number {
    let clashes = 0;
    for (let i = 0; i < cards.length - 1; i++) {
        const k1 = getSiblingKey(cards[i], "block");
        const k2 = getSiblingKey(cards[i + 1], "block");
        if (k1 && k2 && k1 === k2) {
            clashes++;
        }
    }
    return clashes;
}

/**
 * 将同源卡片分组为字典
 */
export function groupSiblingCards<T extends SiblingCardLike>(cards: readonly T[]): Map<string, T[]> {
    const buckets = new Map<string, T[]>();
    for (const card of cards) {
        const bid = getSiblingKey(card, "block");
        if (!bid) continue;
        const b = buckets.get(bid) ?? [];
        b.push(card);
        buckets.set(bid, b);
    }
    return buckets;
}

/**
 * 同源卡片最大间距分散（Disperse Siblings / 轮转错峰错位排列）：
 * 1. 采用轮转分层策略（Round-Robin Layers），第一轮先让各个源块的首张卡片相继登场，确保前置卡片覆盖面最大化；
 * 2. 在后续轮次中引入循环错位步长（Round Stride Shift），杜绝前一轮末尾与后一轮起始出现相同源块；
 * 3. 无 blockID 的卡片作为中立缓冲垫（Buffer Cards），均匀穿插到各轮次中拉大间距。
 */
export function disperseSiblings<T extends SiblingCardLike>(cards: readonly T[]): T[] {
    if (!Array.isArray(cards) || cards.length <= 2) return [...(cards || [])];

    const buckets = new Map<string, T[]>();
    const noBlock: T[] = [];

    for (const card of cards) {
        const bid = getSiblingKey(card, "block");
        if (!bid) {
            noBlock.push(card);
            continue;
        }
        const b = buckets.get(bid) ?? [];
        b.push(card);
        buckets.set(bid, b);
    }

    if (buckets.size === 0) return [...noBlock];
    if (buckets.size === 1 && noBlock.length === 0) return [...cards];

    const bucketKeys = Array.from(buckets.keys());
    let maxLen = 0;
    for (const list of buckets.values()) {
        if (list.length > maxLen) maxLen = list.length;
    }

    const dispersed: T[] = [];
    for (let round = 0; round < maxLen; round++) {
        // 错位步长：每一轮循环平移，避免相邻轮次交界处相同的桶首尾相接
        const offset = round % bucketKeys.length;
        const reorderedKeys = [
            ...bucketKeys.slice(offset),
            ...bucketKeys.slice(0, offset)
        ];

        for (const k of reorderedKeys) {
            const list = buckets.get(k)!;
            if (round < list.length) {
                const card = list[round];
                // 检查是否与上一张相同，若相同且有缓冲卡，则先垫入一张缓冲卡
                if (dispersed.length > 0) {
                    const lastCard = dispersed[dispersed.length - 1];
                    const lastKey = getSiblingKey(lastCard, "block");
                    if (lastKey && lastKey === k && noBlock.length > 0) {
                        dispersed.push(noBlock.shift()!);
                    }
                }
                dispersed.push(card);
            }
        }
    }

    // 收尾将剩余的无 block 卡平滑追加
    if (noBlock.length > 0) {
        dispersed.push(...noBlock);
    }

    return dispersed;
}

// ---- 跨天打散（WO-10）：同源多卡不落在同一天 ----

export interface CrossDaySiblingOptions {
    now?: number;
    horizonDays?: number;
    /** 同源卡之间至少间隔的天数（默认 1 = 不同一天；2 = 至少隔一天） */
    minGapDays?: number;
    /** 可选：落位日单日上限 */
    capPerDay?: number;
    /** 受保护优先级（默认 ["exam"]，这些卡不搬） */
    protectPriorities?: readonly string[];
}

export interface CrossDaySiblingGroup {
    sourceBlockID: string;
    cardIDs: string[];
    /** 打散后每张卡所在本地日期（顺序同 cardIDs） */
    days: string[];
}

export interface CrossDaySiblingPlan {
    kind: "sibling";
    moves: DueMove[];
    groups: CrossDaySiblingGroup[];
    before: LoadPreview;
    after: LoadPreview;
    /** 窗口内找不到合规落位（或被保护）的卡数 */
    skipped: number;
    movedCards: number;
}

interface CrossDaySlot {
    cardID: string;
    sourceBlockID: string;
    dueMs: number;
    priority: string;
    locked: boolean;
    day: number;
    effectiveDue: number;
}

/**
 * 跨天打散同源姐妹卡：
 * - 同源（sourceBlockID 相同）的卡不再落在同一天（可配置 minGapDays）；
 * - 每组里「优先级高 / 到期早」的卡留在原地，其余只向后推迟到最近的合规日；
 * - 重复执行幂等：已打散的输入不再产生 moves；
 * - 逾期卡与受保护优先级（exam）/锁定卡不动，计入 skipped，不假装成功。
 */
export function planSiblingCrossDayDispersion(
    cards: readonly HelperCardInput[] | null | undefined,
    opts: CrossDaySiblingOptions = {},
): CrossDaySiblingPlan {
    const now = Number(opts.now ?? Date.now());
    const horizon = clampInt(opts.horizonDays ?? DEFAULT_HORIZON_DAYS, 1, 365);
    const minGap = clampInt(opts.minGapDays ?? 1, 1, 30);
    const cap = Number.isFinite(Number(opts.capPerDay)) && Number(opts.capPerDay) > 0 ? Math.floor(Number(opts.capPerDay)) : 0;
    const protectedSet = new Set((opts.protectPriorities ?? DEFAULT_PROTECTED_PRIORITIES).map(p => String(p).trim().toLowerCase()));

    const slots: CrossDaySlot[] = [];
    const seen = new Set<string>();
    let skipped = 0;
    for (const raw of cards ?? []) {
        const cardID = String(raw?.cardID ?? "").trim();
        const dueMs = Number(raw?.dueMs);
        if (!cardID || !Number.isFinite(dueMs) || dueMs <= 0 || seen.has(cardID)) {
            skipped += 1;
            continue;
        }
        seen.add(cardID);
        slots.push({
            cardID,
            sourceBlockID: String(raw?.sourceBlockID ?? "").trim(),
            dueMs,
            priority: String(raw?.priority ?? "").trim() || "unset",
            locked: raw?.locked === true,
            day: 0,
            effectiveDue: dueMs,
        });
    }

    const counts: number[] = new Array(horizon).fill(0);
    const inHorizon: CrossDaySlot[] = [];
    for (const slot of slots) {
        const offset = dayOffsetFrom(now, slot.dueMs);
        if (offset >= horizon) continue; // 窗口外不参与
        slot.day = Math.max(0, offset);
        counts[slot.day] += 1;
        inHorizon.push(slot);
    }

    const bySource = new Map<string, CrossDaySlot[]>();
    for (const slot of inHorizon) {
        if (!slot.sourceBlockID) continue;
        const bucket = bySource.get(slot.sourceBlockID) ?? [];
        bucket.push(slot);
        bySource.set(slot.sourceBlockID, bucket);
    }

    const moves: DueMove[] = [];
    const groups: CrossDaySiblingGroup[] = [];
    const sourceKeys = [...bySource.keys()].sort((a, b) => a.localeCompare(b));
    for (const sourceKey of sourceKeys) {
        const bucket = bySource.get(sourceKey)!;
        if (bucket.length < 2) continue;
        const ordered = [...bucket].sort((a, b) => {
            const w = priorityWeight(a.priority) - priorityWeight(b.priority);
            if (w !== 0) return w; // 高优先级先占位
            if (a.dueMs !== b.dueMs) return a.dueMs - b.dueMs;
            return a.cardID.localeCompare(b.cardID);
        });
        const keptDays: number[] = [];
        for (const slot of ordered) {
            const priority = slot.priority.trim().toLowerCase();
            const movable = !slot.locked
                && dayOffsetFrom(now, slot.dueMs) >= 0
                && !protectedSet.has(priority)
                && !protectedSet.has("*");
            const conflicts = keptDays.some(day => Math.abs(day - slot.day) < minGap);
            if (!conflicts) {
                keptDays.push(slot.day);
                continue;
            }
            if (!movable) {
                skipped += 1;
                keptDays.push(slot.day);
                continue;
            }
            let target: number | null = null;
            for (let day = slot.day + 1; day < horizon; day++) {
                if (keptDays.some(kept => Math.abs(kept - day) < minGap)) continue;
                if (cap > 0 && counts[day] >= cap) continue;
                target = day;
                break;
            }
            if (target === null) {
                skipped += 1;
                keptDays.push(slot.day);
                continue;
            }
            const toDue = shiftToDay(slot.dueMs, addDaysMs(startOfDayMs(now), target));
            counts[slot.day] -= 1;
            counts[target] += 1;
            slot.day = target;
            slot.effectiveDue = toDue;
            keptDays.push(target);
            moves.push({
                cardID: slot.cardID,
                fromDue: slot.dueMs,
                toDue,
                fromDate: dayKeyFromMs(slot.dueMs),
                toDate: dayKeyFromMs(toDue),
                shiftDays: target - dayOffsetFrom(now, slot.dueMs),
                reason: "sibling",
            });
        }
        groups.push({
            sourceBlockID: sourceKey,
            cardIDs: ordered.map(slot => slot.cardID),
            days: ordered.map(slot => dayKeyFromMs(slot.effectiveDue)),
        });
    }

    moves.sort((a, b) => (a.toDue !== b.toDue ? a.toDue - b.toDue : a.cardID.localeCompare(b.cardID)));
    const effectiveDueByCard = new Map(slots.map(slot => [slot.cardID, slot.effectiveDue]));
    return {
        kind: "sibling",
        moves,
        groups,
        before: buildLoadPreview(cards, { now, horizonDays: horizon, capPerDay: cap || undefined }),
        after: buildLoadPreview(
            slots.map(slot => ({
                cardID: slot.cardID,
                sourceBlockID: slot.sourceBlockID,
                dueMs: effectiveDueByCard.get(slot.cardID) ?? slot.dueMs,
                priority: slot.priority,
                locked: slot.locked,
            })),
            { now, horizonDays: horizon, capPerDay: cap || undefined },
        ),
        skipped,
        movedCards: moves.length,
    };
}

function clampInt(value: number, min: number, max: number): number {
    const n = Math.floor(Number(value));
    if (!Number.isFinite(n)) return min;
    return Math.min(max, Math.max(min, n));
}
