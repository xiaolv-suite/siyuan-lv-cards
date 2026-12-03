/**
 * 复习卡片记忆状态微条纯逻辑（Memory Status Strip）
 *
 * 借鉴 Anki 25 FSRS Card Info 的调度可解释性：
 * 展示克制柔和的稳定性（S）、难度（D）与当前遗忘风险评估（R% / 风险等级），
 * 在经典 Riff 模式下若无 FSRS S/D 则诚实展示复习次数与遗忘风险，绝不伪造调度参数。
 */

export interface MemoryStatusInput {
    state?: number;
    reps?: number;
    lapses?: number;
    stability?: number;
    difficulty?: number;
    retrievability?: number;
    lastReview?: number;
    leechThreshold?: number;
    now?: number;
}

export interface MemoryStatusSummary {
    isFsrs: boolean;
    stateLabel: string;
    stabilityText: string | null;
    difficultyText: string | null;
    retrievabilityPct: number | null;
    riskLabel: string;
    riskTone: "low" | "medium" | "high" | "new";
}

/**
 * FSRS 幂律遗忘曲线可提取性估算：R = (1 + 19/81 * elapsedDays / S)^(-0.5)
 */
export function estimateRetrievability(stabilityDays: number, elapsedDays: number): number | null {
    if (!Number.isFinite(stabilityDays) || stabilityDays <= 0) return null;
    if (!Number.isFinite(elapsedDays) || elapsedDays < 0) return null;
    const factor = 19 / 81;
    const r = Math.pow(1 + (factor * elapsedDays) / stabilityDays, -0.5);
    return Math.max(0, Math.min(1, r));
}

export function formatStabilityDays(stability: number): string {
    if (!Number.isFinite(stability) || stability <= 0) return "<1 天";
    if (stability < 1) return `${Math.max(1, Math.round(stability * 24))} 小时`;
    if (stability < 10) return `${stability.toFixed(1)} 天`;
    return `${Math.round(stability)} 天`;
}

export function buildMemoryStatusSummary(input: MemoryStatusInput): MemoryStatusSummary {
    const state = Number(input.state ?? 0);
    const reps = Math.max(0, Number(input.reps ?? 0));
    const lapses = Math.max(0, Number(input.lapses ?? 0));
    const leechThreshold = Math.max(2, Number(input.leechThreshold ?? 4));
    const now = input.now ?? Date.now();

    const stateLabel = state === 0 && reps === 0
        ? "新卡"
        : state === 1
            ? "学习中"
            : "巩固中";

    const hasS = typeof input.stability === "number" && Number.isFinite(input.stability) && input.stability > 0;
    const hasD = typeof input.difficulty === "number" && Number.isFinite(input.difficulty) && input.difficulty > 0;
    const isFsrs = hasS || hasD;

    const stabilityText = hasS ? formatStabilityDays(input.stability!) : null;
    const difficultyText = hasD ? `${Math.min(10, Math.max(1, input.difficulty!)).toFixed(1)}/10` : null;

    let retrievabilityPct: number | null = null;
    if (typeof input.retrievability === "number" && Number.isFinite(input.retrievability)) {
        const raw = input.retrievability > 1 ? input.retrievability : input.retrievability * 100;
        retrievabilityPct = Math.max(0, Math.min(100, Math.round(raw)));
    } else if (hasS && typeof input.lastReview === "number" && input.lastReview > 0) {
        const elapsedDays = Math.max(0, (now - input.lastReview) / 86_400_000);
        const r = estimateRetrievability(input.stability!, elapsedDays);
        if (r !== null) retrievabilityPct = Math.round(r * 100);
    }

    let riskTone: MemoryStatusSummary["riskTone"] = "low";
    let riskLabel = "遗忘风险低";

    if (state === 0 && reps === 0) {
        riskTone = "new";
        riskLabel = "首次记忆";
    } else if (lapses >= leechThreshold || (retrievabilityPct !== null && retrievabilityPct < 70)) {
        riskTone = "high";
        riskLabel = retrievabilityPct !== null
            ? `高遗忘风险 · 保持率 ${retrievabilityPct}%`
            : `易遗忘 (已忘 ${lapses} 次)`;
    } else if (lapses > 0 || state === 1 || (retrievabilityPct !== null && retrievabilityPct < 86)) {
        riskTone = "medium";
        riskLabel = retrievabilityPct !== null
            ? `适中风险 · 保持率 ${retrievabilityPct}%`
            : `待巩固 (已复习 ${reps} 次)`;
    } else {
        riskTone = "low";
        riskLabel = retrievabilityPct !== null
            ? `低风险 · 保持率 ${retrievabilityPct}%`
            : `记忆稳固 (已复习 ${reps} 次)`;
    }

    return {
        isFsrs,
        stateLabel,
        stabilityText,
        difficultyText,
        retrievabilityPct,
        riskLabel,
        riskTone,
    };
}
