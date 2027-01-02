/**
 * T-P2-11 复习态水蛭急救条（纯逻辑，零持久化）：
 * - 单卡在本次复习中连续遗忘（rating=1）达到阈值（默认 4）时，当场提示「换种记法」；
 * - 提供 AI 拆成 2 张短卡 / 原地改写 / 先暂停 三个出口的辅助判定；
 * - 连错记录只保存在内存（调用方 $state），不写入 revlog/卡片属性/任何持久化 JSON，数据零污染。
 */

export const LEECH_RESCUE_THRESHOLD = 4;

export type WrongStreakMap = Readonly<Record<string, number>>;

/**
 * 记录一次评分：
 * - rating === 1（忘记）→ 该卡连错次数 +1；
 * - rating >= 2（想起）→ 清零该卡连错；
 * - 空 cardID / 非法评分不修改。返回新对象，不修改入参。
 */
export function recordRatingForRescue(
    streaks: WrongStreakMap | null | undefined,
    cardID: string,
    rating: number,
): WrongStreakMap {
    const id = String(cardID ?? "").trim();
    const base: Record<string, number> = { ...(streaks ?? {}) };
    if (!id) return base;
    const score = Number(rating);
    if (score === 1) {
        base[id] = Math.max(0, Math.floor(Number(base[id]) || 0)) + 1;
    } else if (Number.isFinite(score) && score >= 2) {
        delete base[id];
    }
    return base;
}

export function wrongStreakFor(streaks: WrongStreakMap | null | undefined, cardID: string): number {
    const id = String(cardID ?? "").trim();
    if (!id) return 0;
    return Math.max(0, Math.floor(Number((streaks ?? {})[id]) || 0));
}

/** 是否应当当场显示水蛭急救条（单卡连续遗忘 ≥ 阈值） */
export function shouldOfferLeechRescue(
    streaks: WrongStreakMap | null | undefined,
    cardID: string,
    threshold: number = LEECH_RESCUE_THRESHOLD,
): boolean {
    const limit = Math.max(1, Math.floor(Number(threshold) || LEECH_RESCUE_THRESHOLD));
    return wrongStreakFor(streaks, cardID) >= limit;
}

/** 处理完成（原地改写已保存 / 已暂停 / 已打开 AI 拆卡）后清除该卡连错记录 */
export function clearLeechRescue(streaks: WrongStreakMap | null | undefined, cardID: string): WrongStreakMap {
    const id = String(cardID ?? "").trim();
    const next: Record<string, number> = { ...(streaks ?? {}) };
    if (id) delete next[id];
    return next;
}

/**
 * 构造交给 AI 向导的拆卡素材：
 * 在原卡 Markdown 前附一段明确指令，要求拆成 2 张更短、更聚焦的原子卡（每张只问一个知识点）。
 * 不修改原卡内容，只是把原文带入向导供用户确认。
 */
export function buildLeechSplitMaterial(markdown: string, opts: { lang?: "zh" | "en" } = {}): string {
    const lang = opts.lang === "en" ? "en" : "zh";
    const body = String(markdown ?? "").replace(/\r\n/g, "\n").trim();
    const instruction = lang === "en"
        ? "Split this often-forgotten flashcard into 2 shorter, focused atomic cards. Each card should ask for only one fact and keep a brief answer. Preserve the original facts; do not invent new content."
        : "请把下面这张总是记不住的闪卡拆成 2 张更短、更聚焦的原子卡：每张只问一个知识点，并给出简短答案；保留原卡事实，不要编造内容。";
    const divider = lang === "en" ? "Original card:" : "原卡内容：";
    return `${instruction}\n${divider}\n${body}`;
}
