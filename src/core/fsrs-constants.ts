/**
 * FSRS-5 19 维权重常量与边界校验（无外部导入叶子模块，供优化器主模块与 Worker 模块共用，避免循环依赖）。
 */

export const FSRS_WEIGHT_COUNT = 19;

export const DEFAULT_FSRS_WEIGHTS: readonly number[] = [
    0.40255,
    1.18385,
    3.173,
    15.69105,
    7.1949,
    0.5345,
    1.4604,
    0.0046,
    1.54575,
    0.1192,
    1.01925,
    1.9395,
    0.11,
    0.29605,
    2.2698,
    0.2315,
    2.9898,
    0.51655,
    0.6621,
];

export const FSRS_WEIGHT_BOUNDS: ReadonlyArray<readonly [number, number]> = [
    [0.1, 100], // w0   S0(Again)
    [0.1, 100], // w1   S0(Hard)
    [0.1, 100], // w2   S0(Good)
    [0.1, 100], // w3   S0(Easy)
    [1, 10], //    w4   D0 基准
    [0.001, 4], // w5   D0 衰减
    [0.001, 4], // w6   难度更新步长
    [0, 1], //     w7   难度均值回归
    [0, 6], //     w8   记住后稳定性增益
    [0, 1], //     w9   稳定性衰减指数
    [0.001, 6], // w10  记住后可提取性增益
    [0.001, 4], // w11  遗忘后稳定性基准
    [0.001, 0.5], // w12 遗忘难度指数
    [0.001, 4], // w13  遗忘稳定性饱和
    [0, 4], //     w14  遗忘可提取性惩罚
    [0, 4], //     w15  保留位
    [0, 4], //     w16  保留位
    [0, 4], //     w17  同日/短时增益
    [0, 4], //     w18  同日/短时偏移
];

export interface FsrsReviewSample {
    cardID: string;
    /** 1=Again 2=Hard 3=Good 4=Easy */
    rating: number;
    /** 毫秒时间戳（本地 revlog 的 reviewedAt） */
    reviewedAt: number;
    /** 距上次复习的天数；缺省时按同卡相邻样本时间差推算 */
    elapsedDays?: number;
    /** 新卡首次评分时可省略 */
    state?: "new" | "learning" | "review" | "relearning";
}

export interface FsrsMetrics {
    logLoss: number;
    rmse: number;
    accuracy: number;
    samples: number;
}

export interface FsrsWeightValidation {
    ok: boolean;
    issues: string[];
    outOfBounds: Array<{ index: number; value: number; min: number; max: number }>;
}

export interface FitOptions {
    initialWeights?: readonly number[];
    maxRounds?: number;
    /** 少于此样本数拒绝拟合（默认 200） */
    minSamples?: number;
    signal?: { aborted: boolean };
}

export interface FitResult {
    weights: number[];
    validation: FsrsWeightValidation;
    before: FsrsMetrics;
    after: FsrsMetrics;
    rounds: number;
    improved: boolean;
}

function describeValue(value: unknown): string {
    if (typeof value === "number") {
        return Number.isNaN(value) ? "NaN" : String(value);
    }
    if (typeof value === "string") {
        return `字符串 "${value}"`;
    }
    if (value === null) {
        return "null";
    }
    if (value === undefined) {
        return "undefined";
    }
    return typeof value;
}

/** 19 维权重合法性校验：非数组 / 长度≠19 / 非有限数字 / 越界，逐项收进 issues 与 outOfBounds。 */
export function validateFsrsWeights(raw: unknown): FsrsWeightValidation {
    const issues: string[] = [];
    const outOfBounds: FsrsWeightValidation["outOfBounds"] = [];
    if (!Array.isArray(raw)) {
        return { ok: false, issues: ["权重必须是数组（19 维数字），当前不是数组"], outOfBounds };
    }
    if (raw.length !== FSRS_WEIGHT_COUNT) {
        issues.push(`权重必须是 ${FSRS_WEIGHT_COUNT} 维，当前是 ${raw.length} 维`);
    }
    const limit = Math.min(raw.length, FSRS_WEIGHT_COUNT);
    for (let i = 0; i < limit; i++) {
        const value = raw[i];
        if (typeof value !== "number" || !Number.isFinite(value)) {
            issues.push(`第 ${i} 维权重不是有限数字（${describeValue(value)}）`);
            continue;
        }
        const [min, max] = FSRS_WEIGHT_BOUNDS[i];
        if (value < min || value > max) {
            outOfBounds.push({ index: i, value, min, max });
            issues.push(`第 ${i} 维权重 ${value} 超出合法区间 [${min}, ${max}]`);
        }
    }
    return { ok: issues.length === 0 && outOfBounds.length === 0, issues, outOfBounds };
}
