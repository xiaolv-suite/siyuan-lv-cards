/**
 * 本地真实日志 FSRS 19 维权重优化器（Wave 3 · WO-12）——纯 TS、零依赖、零 IO、零网络。
 *
 * 契约（UI / api 层按这份接线）：
 *
 * 1. 19 维权重，顺序即 w[0..18]（FSRS-5 口径）：
 *    - w[0..3]  = 首次评分为 1..4 时的初始稳定性 S0(g) = w[g-1]
 *    - w[4],w[5] = 初始难度 D0(g) = w[4] - exp(w[5]*(g-1)) + 1，结果 clamp 到 [1,10]
 *    - w[6]     = 难度更新步长 D' = D - w[6]*(g-3)
 *    - w[7]     = 难度均值回归比例 D'' = w[7]*D0(4) + (1-w[7])*D'，结果 clamp 到 [1,10]
 *    - w[8..10] = 记住（rating>1）后的稳定性增益
 *    - w[11..14]= 遗忘（rating=1）后的稳定性
 *    - w[15],w[16] = 本模型不参与递推的保留位（仍纳入边界校验，避免优化器把越界值写回真机）
 *    - w[17],w[18] = 同日/短时复习（elapsedDays < 1 天，含 0 与负数）的稳定性增益
 *    可提取性 R(t,S) = (1 + (19/81)*t/S)^(-0.5)，t 单位为天。
 *
 * 2. 边界：FSRS_WEIGHT_BOUNDS 每维一个 [min,max]，长度恒为 19；DEFAULT_FSRS_WEIGHTS 每维都在界内。
 *    任何写入真机之前必须先跑 validateFsrsWeights()，ok=false 一律不得落盘。
 *
 * 3. 拟合口径（只用调用方注入的本地 revlog 明细，不联网）：
 *    - 按 cardID 分组、按 reviewedAt 升序重建「每次复习前」的 S/D（同卡首条 = S0/D0）；
 *    - elapsedDays 显式值优先（有限且 >= 0），缺省时按同卡相邻样本时间差推算；时间戳相等的同日
 *      多次复习 elapsedDays=0，走 w[17]/w[18] 短时分支；
 *    - sample.state 只作上游口径记录（新卡提示），递推只看 reviewedAt/elapsedDays——同一事实不设两处真相；
 *    - options.now 只用于剔除 reviewedAt 在未来的样本（同步时钟漂移），不参与任何递推；
 *    - 标签 = 真实评分（rating>1 记记住，rating=1 记遗忘），用该行 pre-review 的 S/D + elapsedDays
 *      预测 R，算二元交叉熵（clamp 1e-6）/RMSE/accuracy；
 *    - 注意：训练行的 S/D 必须用「待评估的那组权重」重建，否则权重无法影响 logLoss，优化器无从收敛。
 *      buildTrainingRows() 对外固定用官方默认权重，evaluateWeights()/fitFsrsWeights() 内部按候选权重重建。
 *    - 优化器 = 有界坐标下降：每轮 19 维逐个试 ±step（step 从该维区间的 10% 起、逐轮减半），
 *      只接受让 logLoss 严格下降的方向；maxRounds 默认 6、硬上限 12；每轮结束把权重夹回边界并自检；
 *      signal.aborted 时提前返回当前最优（不抛错）。
 *    - 确定性：全程无 Math.random()、不读当前时间；同一输入两次调用结果 toEqual。
 *    - 数值护栏：S 夹到 [0.01, 1e6]，D 夹到 [1,10]，exp 上限 1e6，R 夹到 [0,1]，概率夹到 [1e-6,1-1e-6]，
 *      保证任何中间量都不会把 NaN/Infinity 带进指标与权重。
 *
 * 4. 写入 / 回滚 / 幂等口径：
 *    - previewFsrsWeightWrite 只做比对（按 1e-9），不写；与快照完全一致 → action="skip"。
 *    - applyFsrsWeights 先读快照 → 生成 preview → skip 时一次 writePreset 都不调（幂等，可反复点）；
 *      update 时写入并带上写入前捕获的 expectedRevisionID；写入后用 verify 回读校验。
 *    - 写失败或 verify 抛错 → 用写入前捕获的原权重 + 原 revisionID 再写一次回滚；
 *      原权重缺失或原权重不在合法边界内 → 不写回，rolledBack=false 并在 error 里说明
 *      「原预设无可回滚权重」，绝不用未校验的权重覆盖真机。
 *    - operationID / updatedAt 由调用方注入（newID / now）；不注入时用确定性兜底（哈希 / 0），
 *      保证同一次操作可重放、可去重。
 *
 * 5. 诚实边界：本模块不 import siyuan、不发任何网络请求，读写全由 FsrsPresetIO 注入。
 *    思源 3.9 内核「原生预设」的真实字段名、revisionID 语义与并发冲突码「以真机为准」——
 *    本模块只保证读写契约、比对口径与回滚顺序，字段映射由 api 层适配后注入。
 */

// ------------- 常量 -------------

/** 权重维度（FSRS-5 为 19 维）。 */
export const FSRS_WEIGHT_COUNT = 19;

/** FSRS-5 官方默认 19 维权重（顺序即 w[0..18]）。 */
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

/** 每维合法区间 [min, max]，长度必须 19（下标即维度）。 */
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

/** 拟合轮次默认值。 */
const DEFAULT_MAX_ROUNDS = 6;
/** 拟合轮次硬上限。 */
const HARD_MAX_ROUNDS = 12;
/** 拒绝拟合的最小有效样本数。 */
const DEFAULT_MIN_SAMPLES = 200;

/** 遗忘曲线衰减指数（FSRS-5 固定常数）。 */
const DECAY = -0.5;
/** 遗忘曲线缩放常数（FSRS-5 固定常数 19/81）。 */
const FACTOR = 19 / 81;
/** 稳定性下限（避免 S^-w 指数爆炸）。 */
const S_MIN = 0.01;
/** 稳定性上限（S 的指数溢出护栏）。 */
const S_MAX = 1e6;
/** safeExp 的指数上界（对应 1e6，预先算好避免每次 Math.log）。 */
const EXP_CAP = Math.log(S_MAX);
/** 难度区间。 */
const D_MIN = 1;
const D_MAX = 10;
/** 概率 clamp，避免 log(0)。 */
const P_MIN = 1e-6;
/** 一天毫秒数。 */
const DAY_MS = 86400000;
/** 时间戳合法上界（2100-01-01），脏时间戳不进训练集。 */
const TS_MAX = 4102444800000;
/** 权重比对容差（预览/幂等判定）。 */
const WEIGHT_EPSILON = 1e-9;

// ------------- 类型 -------------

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

export interface FsrsTrainingRow {
    cardID: string;
    seq: number;
    rating: number;
    elapsedDays: number;
    /** 该次复习前的记忆稳定性（由模型递推得到） */
    stability: number;
    /** 该次复习前的难度 */
    difficulty: number;
    /** 真实检索结果：rating > 1 视为记住 */
    recalled: 0 | 1;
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

export interface FsrsPresetSnapshot {
    presetID: string;
    weights: number[];
    revisionID?: string;
    name?: string;
}

export interface FsrsPresetIO {
    readPreset: (presetID: string) => Promise<FsrsPresetSnapshot | null>;
    /**
     * 写内核原生预设；实现方负责带上 expectedRevisionID（有则传）。
     * `payload` 是已经过内核字段白名单清洗的完整预设载荷（含 name/weights 等），
     * 实现方应原样提交，不要自行把 getEntity 读到的 createdAt/updatedAt 之类塞回去。
     */
    writePreset: (input: {
        presetID: string;
        weights: number[];
        payload?: Record<string, unknown>;
        expectedRevisionID?: string;
        operationID: string;
        updatedAt: number;
        name?: string;
    }) => Promise<{ revisionID?: string }>;
}

export interface FsrsPresetWritePreview {
    action: "skip" | "update";
    changedIndexes: number[];
    /** 逐维 before/after，UI 直接渲染（只含变更维，与 changedIndexes 等长同序） */
    diffs: Array<{ index: number; before: number; after: number }>;
    signature: string;
}

export interface ApplyWeightsInput {
    presetID: string;
    weights: readonly number[];
    /** getEntity 读到的原始预设 payload（用于保留 name/retention 等内核字段，写前会被白名单清洗） */
    basePayload?: Record<string, unknown>;
    /** 权重数组在 payload 里的字段名（真机探测结果；缺省自动探测 weights/parameters/fsrsWeights） */
    weightKey?: string;
    /** 内核拒「未知字段」时最多剔除重试几次（默认 6，上限 12） */
    maxFieldRetries?: number;
    newID?: () => string;
    now?: () => number;
    /** 写入后失败校验（如回读不一致）抛错 → 触发回滚 */
    verify?: (snapshot: FsrsPresetSnapshot | null) => Promise<void> | void;
}

export interface ApplyWeightsResult {
    applied: boolean;
    skipped: boolean;
    rolledBack: boolean;
    previousWeights?: number[];
    revisionID?: string;
    error?: string;
}

// ------------- 数值护栏 -------------

/** 带溢出护栏的 exp：NaN→1（中性），+∞→1e6，-∞→0。 */
function safeExp(x: number): number {
    if (Number.isNaN(x)) {
        return 1;
    }
    if (x === Infinity) {
        return S_MAX;
    }
    if (x === -Infinity) {
        return 0;
    }
    if (x > EXP_CAP) {
        return S_MAX;
    }
    if (x < -745) {
        return 0;
    }
    return Math.exp(x);
}

/** 稳定性夹到 [0.01, 1e6]；NaN→下限，±∞→对应端点。 */
function clampStability(s: number): number {
    if (Number.isNaN(s)) {
        return S_MIN;
    }
    if (s === Infinity) {
        return S_MAX;
    }
    if (s === -Infinity) {
        return S_MIN;
    }
    return Math.min(S_MAX, Math.max(S_MIN, s));
}

/** 难度夹到 [1,10]；NaN→下限。 */
function clampDifficulty(d: number): number {
    if (Number.isNaN(d)) {
        return D_MIN;
    }
    if (d === Infinity) {
        return D_MAX;
    }
    if (d === -Infinity) {
        return D_MIN;
    }
    return Math.min(D_MAX, Math.max(D_MIN, d));
}

/** 评分归一化到 1..4（非整数四舍五入后夹边界）。 */
function normalizeRating(rating: number): number {
    if (!Number.isFinite(rating)) {
        return 3;
    }
    const g = Math.round(rating);
    if (g < 1) {
        return 1;
    }
    if (g > 4) {
        return 4;
    }
    return g;
}

/** 权重逐维夹到合法边界（NaN 取该维下限）。 */
function clampWeightAt(index: number, value: number): number {
    const [min, max] = FSRS_WEIGHT_BOUNDS[index];
    const v = Number.isFinite(value) ? value : min;
    return Math.min(max, Math.max(min, v));
}

function clampWeights(weights: readonly number[]): number[] {
    const out: number[] = [];
    for (let i = 0; i < FSRS_WEIGHT_COUNT; i++) {
        out.push(clampWeightAt(i, weights[i]));
    }
    return out;
}

// ------------- FSRS-5 前向模型 -------------

/** 可提取性 R(t,S) = (1 + FACTOR*t/S)^DECAY，t 单位为天。 */
function retrievability(elapsedDays: number, stability: number): number {
    const s = clampStability(stability);
    const t = Number.isFinite(elapsedDays) && elapsedDays > 0 ? elapsedDays : 0;
    if (t === 0) {
        return 1;
    }
    const r = Math.pow(1 + (FACTOR * t) / s, DECAY);
    if (Number.isNaN(r)) {
        return 0;
    }
    if (r === Infinity || r > 1) {
        return 1;
    }
    if (r < 0) {
        return 0;
    }
    return r;
}

/** 初始稳定性 S0(g) = w[g-1]。 */
function initialStability(rating: number, weights: readonly number[]): number {
    const g = normalizeRating(rating);
    return clampStability(weights[g - 1]);
}

/** 初始难度 D0(g) = w[4] - exp(w[5]*(g-1)) + 1，clamp [1,10]。 */
function initialDifficulty(rating: number, weights: readonly number[]): number {
    const g = normalizeRating(rating);
    return clampDifficulty(weights[4] - safeExp(weights[5] * (g - 1)) + 1);
}

/** 难度更新 + 均值回归：D'' = w7*D0(4) + (1-w7)*(D - w6*(g-3))，clamp [1,10]。 */
function nextDifficulty(previousDifficulty: number, rating: number, weights: readonly number[]): number {
    const g = normalizeRating(rating);
    const d0 = initialDifficulty(4, weights);
    const stepped = previousDifficulty - weights[6] * (g - 3);
    const merged = weights[7] * d0 + (1 - weights[7]) * stepped;
    return clampDifficulty(merged);
}

/** 同日/短时的判定：不足 1 天（含 0 与负数）视为同一次短时复习。 */
function isShortTerm(elapsedDays: number): boolean {
    return !(elapsedDays >= 1);
}

/**
 * 复习后的稳定性（FSRS-5 三分支）：
 *  - rating=1（遗忘）：S' = w11 * D^(-w12) * ((S+1)^w13 - 1) * exp((1-R)*w14)
 *  - rating>1 且同日/短时：S' = S * exp(w17 * (g-3+w18))
 *  - rating>1 且跨天：S' = S * (1 + exp(w8) * (11-D) * S^(-w9) * (exp((1-R)*w10) - 1))
 */
function nextStability(
    previousStability: number,
    previousDifficulty: number,
    r: number,
    rating: number,
    elapsedDays: number,
    weights: readonly number[],
): number {
    const s = clampStability(previousStability);
    const d = clampDifficulty(previousDifficulty);
    const g = normalizeRating(rating);
    const recall = Number.isFinite(r) ? Math.min(1, Math.max(0, r)) : 0;
    if (g === 1) {
        const forgotten =
            weights[11] *
            Math.pow(d, -weights[12]) *
            (Math.pow(s + 1, weights[13]) - 1) *
            safeExp((1 - recall) * weights[14]);
        return clampStability(forgotten);
    }
    if (isShortTerm(elapsedDays)) {
        return clampStability(s * safeExp(weights[17] * (g - 3 + weights[18])));
    }
    const gain = safeExp(weights[8]) * (11 - d) * Math.pow(s, -weights[9]) * (safeExp((1 - recall) * weights[10]) - 1);
    return clampStability(s * (1 + gain));
}

// ------------- 训练行构建 -------------

interface NormalizedSample {
    cardID: string;
    rating: number;
    reviewedAt: number;
    elapsedDays?: number;
    /** 原始输入下标：同一卡片同一时间戳时用它稳定排序 */
    order: number;
}

/** 清洗 + 排序（cardID 升序 → reviewedAt 升序 → 原始顺序），非法样本直接丢弃。 */
function normalizeSamples(reviews: readonly FsrsReviewSample[], options: { now?: number } = {}): NormalizedSample[] {
    const limit = typeof options.now === "number" && Number.isFinite(options.now) ? options.now : null;
    const list = Array.isArray(reviews) ? reviews : [];
    const out: NormalizedSample[] = [];
    for (let i = 0; i < list.length; i++) {
        const raw = list[i];
        if (!raw || typeof raw !== "object") {
            continue;
        }
        const cardID = typeof raw.cardID === "string" ? raw.cardID.trim() : "";
        if (!cardID) {
            continue;
        }
        const rating = Number(raw.rating);
        if (!Number.isFinite(rating) || !Number.isInteger(rating) || rating < 1 || rating > 4) {
            continue;
        }
        const reviewedAt = Number(raw.reviewedAt);
        if (!Number.isFinite(reviewedAt) || reviewedAt < 0 || reviewedAt > TS_MAX) {
            continue;
        }
        // now 只用于剔除「未来样本」（同步时钟漂移/伪造时间戳），不改写时间
        if (limit !== null && reviewedAt > limit) {
            continue;
        }
        out.push({ cardID, rating, reviewedAt, elapsedDays: raw.elapsedDays, order: i });
    }
    out.sort((a, b) => {
        if (a.cardID < b.cardID) {
            return -1;
        }
        if (a.cardID > b.cardID) {
            return 1;
        }
        if (a.reviewedAt !== b.reviewedAt) {
            return a.reviewedAt - b.reviewedAt;
        }
        return a.order - b.order;
    });
    return out;
}

/** 某条样本的「距上次复习天数」：显式值优先（有限且 >=0），否则按时间差推算。 */
function resolveElapsedDays(sample: NormalizedSample, previousReviewedAt: number): number {
    const explicit = sample.elapsedDays;
    if (typeof explicit === "number" && Number.isFinite(explicit) && explicit >= 0) {
        return explicit;
    }
    if (!Number.isFinite(previousReviewedAt) || !Number.isFinite(sample.reviewedAt)) {
        return 0;
    }
    const days = (sample.reviewedAt - previousReviewedAt) / DAY_MS;
    return days > 0 ? days : 0;
}

/** 由已排序样本 + 一组权重重建训练行（同卡首条按新卡 S0/D0 起算）。 */
function buildRowsFromNormalized(samples: readonly NormalizedSample[], weights: readonly number[]): FsrsTrainingRow[] {
    const rows: FsrsTrainingRow[] = [];
    let index = 0;
    while (index < samples.length) {
        const cardID = samples[index].cardID;
        let stability = 0;
        let difficulty = 0;
        let previousReviewedAt = 0;
        let seq = 0;
        while (index < samples.length && samples[index].cardID === cardID) {
            const sample = samples[index];
            const g = sample.rating;
            let elapsedDays: number;
            let rowStability: number;
            let rowDifficulty: number;
            if (seq === 0) {
                // 同卡第一条 = 新卡首评：没有「上次复习」，间隔按 0 天算
                elapsedDays = 0;
                rowStability = initialStability(g, weights);
                rowDifficulty = initialDifficulty(g, weights);
            } else {
                elapsedDays = resolveElapsedDays(sample, previousReviewedAt);
                rowStability = stability;
                rowDifficulty = difficulty;
            }
            rows.push({
                cardID,
                seq,
                rating: g,
                elapsedDays,
                stability: rowStability,
                difficulty: rowDifficulty,
                recalled: g > 1 ? 1 : 0,
            });
            // 用本次真实评分推进到「下一次复习前」的状态
            const r = retrievability(elapsedDays, rowStability);
            stability = nextStability(rowStability, rowDifficulty, r, g, elapsedDays, weights);
            difficulty = nextDifficulty(rowDifficulty, g, weights);
            previousReviewedAt = sample.reviewedAt;
            seq += 1;
            index += 1;
        }
    }
    return rows;
}

/**
 * 构建训练行（对外口径固定使用官方默认权重）。
 * @param options.now 注入的「当前时间」：只用于剔除 reviewedAt 在未来的样本（同步时钟漂移），
 *                    不参与任何递推，缺席则不设上界。
 */
export function buildTrainingRows(reviews: readonly FsrsReviewSample[], options: { now?: number } = {}): FsrsTrainingRow[] {
    const samples = normalizeSamples(reviews, options);
    return buildRowsFromNormalized(samples, DEFAULT_FSRS_WEIGHTS);
}

// ------------- 指标 -------------

function clampProbability(p: number): number {
    if (!Number.isFinite(p)) {
        return P_MIN;
    }
    return Math.min(1 - P_MIN, Math.max(P_MIN, p));
}

/** 对训练行逐行预测 R，算 logLoss / RMSE / accuracy（二元交叉熵 clamp 1e-6）。 */
function metricsOf(rows: readonly FsrsTrainingRow[]): FsrsMetrics {
    if (rows.length === 0) {
        // 无样本：四项归零但不给 NaN；UI 必须先看 samples 再展示
        return { logLoss: 0, rmse: 0, accuracy: 0, samples: 0 };
    }
    let logLoss = 0;
    let squared = 0;
    let hits = 0;
    for (const row of rows) {
        const p = clampProbability(retrievability(row.elapsedDays, row.stability));
        const y = row.recalled === 1 ? 1 : 0;
        logLoss += -(y * Math.log(p) + (1 - y) * Math.log(1 - p));
        squared += (p - y) * (p - y);
        if ((p >= 0.5 ? 1 : 0) === y) {
            hits += 1;
        }
    }
    return {
        logLoss: logLoss / rows.length,
        rmse: Math.sqrt(squared / rows.length),
        accuracy: hits / rows.length,
        samples: rows.length,
    };
}

/**
 * 用一组权重评估本地复习样本的预测质量。
 * 训练行的 S/D 由这组权重自身递推（否则权重无法影响 logLoss，指标会恒等于默认权重的成绩）。
 * 权重非法直接抛错（不允许拿未校验的参数出指标）。
 */
export function evaluateWeights(reviews: readonly FsrsReviewSample[], weights: readonly number[]): FsrsMetrics {
    const validation = validateFsrsWeights(weights);
    if (!validation.ok) {
        throw new Error(`FSRS 权重非法，无法评估：${validation.issues.join("；")}`);
    }
    const samples = normalizeSamples(reviews);
    return metricsOf(buildRowsFromNormalized(samples, weights));
}

// ------------- 校验 -------------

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

// ------------- 拟合 -------------

function clampRounds(raw: number | undefined): number {
    if (typeof raw !== "number" || !Number.isFinite(raw)) {
        return DEFAULT_MAX_ROUNDS;
    }
    return Math.max(1, Math.min(HARD_MAX_ROUNDS, Math.round(raw)));
}

function clampMinSamples(raw: number | undefined): number {
    if (typeof raw !== "number" || !Number.isFinite(raw)) {
        return DEFAULT_MIN_SAMPLES;
    }
    return Math.max(1, Math.round(raw));
}

/** 起点权重：缺省/非法一律退化为官方默认（拟合产出仍保证合法，不因起点脏而中断）。 */
function sanitizeInitialWeights(raw: readonly number[] | undefined): number[] {
    if (!raw) {
        return DEFAULT_FSRS_WEIGHTS.slice();
    }
    return validateFsrsWeights(raw).ok ? raw.slice() : DEFAULT_FSRS_WEIGHTS.slice();
}

/**
 * 有界坐标下降拟合 FSRS 19 维权重（确定性，只依赖注入的复习样本）。
 * 样本数 < minSamples（默认 200）→ 抛错（说明还差多少条真实复习）。
 * signal.aborted 时提前返回当前最优（不抛错）。
 */
export function fitFsrsWeights(reviews: readonly FsrsReviewSample[], options: FitOptions = {}): FitResult {
    const maxRounds = clampRounds(options.maxRounds);
    const minSamples = clampMinSamples(options.minSamples);
    const initial = sanitizeInitialWeights(options.initialWeights);
    const signal = options.signal;
    const samples = normalizeSamples(reviews);
    const rowsFor = (weights: readonly number[]): FsrsTrainingRow[] => buildRowsFromNormalized(samples, weights);
    const lossOf = (weights: readonly number[]): number => metricsOf(rowsFor(weights)).logLoss;

    const initialRows = rowsFor(initial);
    if (initialRows.length < minSamples) {
        throw new Error(
            `真实复习样本不足：拟合至少需要 ${minSamples} 条有效复习记录，当前仅 ${initialRows.length} 条` +
                `（请先积累更多本地复习日志，至少还差 ${minSamples - initialRows.length} 条）`,
        );
    }

    const before = metricsOf(initialRows);
    let current = initial.slice();
    let currentLoss = before.logLoss;
    let rounds = 0;
    let aborted = signal?.aborted === true;

    for (let round = 0; round < maxRounds && !aborted; round++) {
        const scale = 0.1 / Math.pow(2, round);
        for (let i = 0; i < FSRS_WEIGHT_COUNT; i++) {
            if (signal?.aborted) {
                aborted = true;
                break;
            }
            const [min, max] = FSRS_WEIGHT_BOUNDS[i];
            const step = scale * (max - min);
            let bestValue = current[i];
            let bestLoss = currentLoss;
            for (const direction of [1, -1]) {
                const value = Math.min(max, Math.max(min, current[i] + direction * step));
                if (value === current[i]) {
                    continue;
                }
                const candidate = current.slice();
                candidate[i] = value;
                const loss = lossOf(candidate);
                // 只接受严格下降；同分不动（保证确定性，不做无意义抖动）
                if (loss < bestLoss) {
                    bestLoss = loss;
                    bestValue = value;
                }
            }
            if (bestValue !== current[i]) {
                current = current.slice();
                current[i] = bestValue;
                currentLoss = bestLoss;
            }
        }
        if (aborted) {
            break;
        }
        rounds += 1;
        // 每轮结束显式夹回边界并自检（坐标步长只取界内值，这里是护栏）
        current = clampWeights(current);
        if (!validateFsrsWeights(current).ok) {
            current = clampWeights(initial);
            currentLoss = lossOf(current);
        }
    }

    const validation = validateFsrsWeights(current);
    const after = metricsOf(rowsFor(current));
    return {
        weights: current.slice(),
        validation,
        before,
        after,
        rounds,
        improved: after.logLoss < before.logLoss,
    };
}

// ------------- 写入预览 -------------

/** 快照里的权重（19 维有限数字才认；否则视为「没有可比对的原值」）。 */
function snapshotWeightsOf(current: FsrsPresetSnapshot | null | undefined): number[] | null {
    if (!current || !Array.isArray(current.weights) || current.weights.length !== FSRS_WEIGHT_COUNT) {
        return null;
    }
    if (!current.weights.every(v => typeof v === "number" && Number.isFinite(v))) {
        return null;
    }
    return current.weights.slice();
}

function weightSignature(presetID: string, weights: readonly number[]): string {
    return `${presetID}|${weights.map(v => v.toFixed(8)).join(",")}`;
}

/**
 * 生成写入预览（不写任何东西）：
 *  - 权重非法 → 抛错；
 *  - 与 current 逐维一致（1e-9）→ action="skip"；
 *  - 否则 action="update"，给出 changedIndexes 与逐维 diffs。
 * current 缺失时按「空预设」处理：19 维全部视为待写入，diffs 的 before 取官方默认值仅用于 UI 展示。
 */
export function previewFsrsWeightWrite(
    current: FsrsPresetSnapshot | null | undefined,
    nextWeights: readonly number[],
    presetID: string,
): FsrsPresetWritePreview {
    const validation = validateFsrsWeights(nextWeights);
    if (!validation.ok) {
        throw new Error(`FSRS 权重非法，拒绝生成写入预览：${validation.issues.join("；")}`);
    }
    const next = nextWeights.slice();
    const before = snapshotWeightsOf(current);
    const changedIndexes: number[] = [];
    const diffs: FsrsPresetWritePreview["diffs"] = [];
    for (let i = 0; i < FSRS_WEIGHT_COUNT; i++) {
        const previous = before ? before[i] : DEFAULT_FSRS_WEIGHTS[i];
        const changed = before ? Math.abs(next[i] - previous) > WEIGHT_EPSILON : true;
        if (changed) {
            changedIndexes.push(i);
            diffs.push({ index: i, before: previous, after: next[i] });
        }
    }
    return {
        action: changedIndexes.length === 0 ? "skip" : "update",
        changedIndexes,
        diffs,
        signature: weightSignature(String(presetID ?? ""), next),
    };
}

// ------------- 写入 / 回滚 / 幂等 -------------

/**
 * 内核 `schedulerPreset` 的 payload 是**严格 JSON 字段白名单**：把 `getEntity` 读到的整包
 * 原样回传会被 `json: unknown field "createdAt"` 之类拒掉（6807 实测）。这些是 V2 实体
 * 框架字段，不属于预设 payload，写入前必须剔除。
 */
export const SCHEDULER_PRESET_FRAME_FIELDS = [
    "entityID",
    "entityType",
    "revisionID",
    "createdAt",
    "updatedAt",
    "deleted",
    "version",
    "schemaVersion",
] as const;

/**
 * 内置完整默认业务字段集（形状来自 6807 实测的 kernel-accepted payload）。
 * 只写 {name, weights} 或 {name, weights, schedulerVersion} 都会被内核拒
 * `scheduler preset values are invalid`，所以无 base 时必须把这些字段补齐。
 */
export const DEFAULT_SCHEDULER_PRESET_FIELDS: Readonly<Record<string, unknown>> = Object.freeze({
    requestRetention: 0.9,
    maximumInterval: 36500,
    newLimit: 200,
    reviewLimit: 500,
    leechAction: "tag",
    leechThreshold: 8,
    buryNewSiblings: true,
    buryReviewSiblings: true,
    schedulerVersion: "go-fsrs-v3.3.1-fsrs6",
});

/** 权重数组的候选字段名（真机字段名以探测为准） */
export const FSRS_WEIGHT_FIELD_CANDIDATES = ["weights", "parameters", "fsrsWeights"] as const;

export interface FsrsPresetPayloadBuild {
    payload: Record<string, unknown>;
    /** 被剔除的字段（框架字段 + 内核拒过的未知字段），用于 UI 说明与单测断言 */
    dropped: string[];
    weightKey: string;
}

/**
 * 构造可直接提交给内核的 `schedulerPreset` payload：
 *  - 剔除 V2 实体框架字段（createdAt/updatedAt/revisionID/id…）；
 *  - 保留内核认识的预设业务字段（name/requestRetention/maximumInterval…）；
 *  - 只把权重写进探测到的字段名（缺省 weights），绝不多塞一份。
 */
export function buildSchedulerPresetPayload(
    basePayload: Record<string, unknown> | null | undefined,
    weights: readonly number[],
    options: {
        weightKey?: string;
        extraDrop?: readonly string[];
        /** 预设实体 ID：内核 payload 里本来就带 id，缺了写不进去 */
        presetID?: string;
        /** 预设名（缺省沿用 base.name，再缺省用中文默认名） */
        name?: string;
        /** 是否用内置默认业务字段打底（默认 true；只有调用方明确要「原样最小集」时才关） */
        fillDefaults?: boolean;
    } = {},
): FsrsPresetPayloadBuild {
    const base = basePayload && typeof basePayload === "object" ? basePayload : {};
    const extraDrop = new Set((options.extraDrop ?? []).map((key) => String(key ?? "").trim()).filter(Boolean));
    const frameDrop = new Set<string>([...SCHEDULER_PRESET_FRAME_FIELDS, ...extraDrop]);
    const dropped: string[] = [];
    const payload: Record<string, unknown> = options.fillDefaults === false
        ? {}
        : { ...DEFAULT_SCHEDULER_PRESET_FIELDS };
    for (const [key, value] of Object.entries(base)) {
        if (frameDrop.has(key)) {
            dropped.push(key);
            continue;
        }
        payload[key] = value;
    }
    const presetID = String(options.presetID ?? base.id ?? "").trim();
    if (presetID) payload.id = presetID;
    if (options.name) payload.name = options.name;
    else if (!payload.name) payload.name = "小驴闪卡预设";
    const requested = String(options.weightKey ?? "").trim();
    // 优先认「非空」的权重数组（有些预设会同时留一个空 weights 占位）
    const existing = FSRS_WEIGHT_FIELD_CANDIDATES.find((key) => Array.isArray(base?.[key]) && (base[key] as unknown[]).length > 0)
        ?? FSRS_WEIGHT_FIELD_CANDIDATES.find((key) => Array.isArray(base?.[key]));
    const weightKey = requested || existing || "weights";
    // 只保留一个权重字段：其它候选字段若是数组，同步清掉，避免内核看到两份权重的歧义
    for (const key of FSRS_WEIGHT_FIELD_CANDIDATES) {
        if (key !== weightKey && Object.prototype.hasOwnProperty.call(payload, key)) {
            delete payload[key];
            dropped.push(key);
        }
    }
    payload[weightKey] = weights.slice();
    return { payload, dropped: [...new Set(dropped)].sort(), weightKey };
}

/** 从内核错误里解析被拒的未知字段名（`json: unknown field "createdAt"` / `Unknown field 'x'`），解析不出返回 null */
export function extractUnknownFieldName(error: unknown): string | null {
    const message = error instanceof Error
        ? error.message
        : typeof error === "string"
            ? error
            : error && typeof error === "object" && typeof (error as { message?: unknown }).message === "string"
                ? String((error as { message: string }).message)
                : "";
    if (!message) return null;
    const doubleQuoted = /unknown\s+field\s+"([^"]+)"/i.exec(message);
    if (doubleQuoted) return doubleQuoted[1].trim() || null;
    const singleQuoted = /unknown\s+field\s+'([^']+)'/i.exec(message);
    if (singleQuoted) return singleQuoted[1].trim() || null;
    const bare = /unknown\s+field\s+([A-Za-z0-9_.-]+)/i.exec(message);
    if (bare) return bare[1].trim() || null;
    return null;
}

function messageOf(error: unknown): string {
    if (error instanceof Error && error.message) {
        return error.message;
    }
    if (typeof error === "string" && error) {
        return error;
    }
    return "未知错误";
}

/** FNV-1a：确定性短哈希（不注入 newID 时的 operationID 兜底，不使用随机数）。 */
function stableHash(input: string): string {
    let hash = 0x811c9dc5;
    for (let i = 0; i < input.length; i++) {
        hash ^= input.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    return hash.toString(36);
}

function makeOperationID(newID: (() => string) | undefined, presetID: string, signature: string): string {
    if (typeof newID === "function") {
        try {
            const value = newID();
            if (typeof value === "string" && value.trim()) {
                return value.trim();
            }
        } catch {
            // 落到确定性兜底
        }
    }
    return `fsrs-w-${stableHash(String(presetID))}-${stableHash(signature)}`;
}

function readTimestamp(now: (() => number) | undefined): number {
    if (typeof now !== "function") {
        return 0;
    }
    try {
        const value = now();
        return typeof value === "number" && Number.isFinite(value) ? Math.round(value) : 0;
    } catch {
        return 0;
    }
}

/**
 * 把一组已校验权重写入内核原生预设：幂等（一致即跳过）、失败可回滚。
 * 顺序固定：校验权重 → 读快照 → 比对（skip 即返回）→ 写入 → verify → 失败则回滚。
 */
export async function applyFsrsWeights(io: FsrsPresetIO, input: ApplyWeightsInput): Promise<ApplyWeightsResult> {
    const validation = validateFsrsWeights(input.weights);
    if (!validation.ok) {
        throw new Error(`FSRS 权重非法，拒绝写入：${validation.issues.join("；")}`);
    }
    const presetID = typeof input.presetID === "string" ? input.presetID.trim() : "";
    if (!presetID) {
        throw new Error("预设 ID 为空，拒绝写入");
    }
    if (!io || typeof io.readPreset !== "function" || typeof io.writePreset !== "function") {
        throw new Error("预设读写通道未注入，拒绝写入");
    }
    const nextWeights = input.weights.slice();

    let current: FsrsPresetSnapshot | null = null;
    try {
        current = await io.readPreset(presetID);
    } catch (error) {
        // 读不到原值就无法保证可回滚，宁可不写
        return {
            applied: false,
            skipped: false,
            rolledBack: false,
            error: `读取原预设失败，未写入：${messageOf(error)}`,
        };
    }

    const preview = previewFsrsWeightWrite(current, nextWeights, presetID);
    if (preview.action === "skip") {
        // 幂等：一次 writePreset 都不调
        return { applied: false, skipped: true, rolledBack: false };
    }

    const captured = snapshotWeightsOf(current);
    const previousWeights = captured && validateFsrsWeights(captured).ok ? captured : undefined;
    const previousRevisionID = current?.revisionID;
    const name = current?.name;
    const operationID = makeOperationID(input.newID, presetID, preview.signature);
    const updatedAt = readTimestamp(input.now);

    // 内核字段白名单：只提交业务字段（name/weights/…），框架字段先剔除；被内核点名拒掉的未知字段再自适应剔除重试
    const built = buildSchedulerPresetPayload(input.basePayload, nextWeights, {
        weightKey: input.weightKey,
        presetID,
        ...(name ? { name } : {}),
    });
    if (name && !Object.prototype.hasOwnProperty.call(built.payload, "name")) built.payload.name = name;
    let pendingPayload = built.payload;
    const droppedFields = new Set(built.dropped);
    const configuredRetries = Number(input.maxFieldRetries);
    const maxFieldRetries = Number.isFinite(configuredRetries)
        ? Math.max(0, Math.min(12, Math.floor(configuredRetries)))
        : 6;

    try {
        let written: { revisionID?: string } | undefined;
        let retries = 0;
        for (;;) {
            try {
                written = await io.writePreset({
                    presetID,
                    weights: nextWeights.slice(),
                    payload: pendingPayload,
                    ...(previousRevisionID ? { expectedRevisionID: previousRevisionID } : {}),
                    operationID,
                    updatedAt,
                    ...(name ? { name } : {}),
                });
                break;
            } catch (error) {
                const field = extractUnknownFieldName(error);
                if (field && retries < maxFieldRetries && Object.prototype.hasOwnProperty.call(pendingPayload, field)) {
                    const nextPayload = { ...pendingPayload };
                    delete nextPayload[field];
                    pendingPayload = nextPayload;
                    droppedFields.add(field);
                    retries += 1;
                    continue;
                }
                throw error;
            }
        }
        if (input.verify) {
            const snapshot = await io.readPreset(presetID);
            await input.verify(snapshot);
        }
        return {
            applied: true,
            skipped: false,
            rolledBack: false,
            revisionID: written?.revisionID,
            ...(previousWeights ? { previousWeights: previousWeights.slice() } : {}),
        };
    } catch (error) {
        const reason = messageOf(error);
        const droppedNote = droppedFields.size > 0
            ? `（已剔除内核不接受的字段：${[...droppedFields].sort().join("、")}）`
            : "";
        if (!previousWeights) {
            return {
                applied: false,
                skipped: false,
                rolledBack: false,
                error: `写入失败${droppedNote}且原预设无可回滚权重（原快照缺失或其权重不在合法边界内）：${reason}`,
            };
        }
        // 回滚用「写入前捕获的原权重」；revisionID 回读一次取最新，读不到则沿用快照
        let rollbackRevision = previousRevisionID;
        try {
            const fresh = await io.readPreset(presetID);
            if (fresh && fresh.revisionID) {
                rollbackRevision = fresh.revisionID;
            }
        } catch {
            // 回读失败：仍按写入前快照回滚
        }
        const rollbackBuilt = buildSchedulerPresetPayload(input.basePayload, previousWeights, {
            weightKey: built.weightKey,
            extraDrop: [...droppedFields],
            presetID,
            ...(name ? { name } : {}),
        });
        if (name && !Object.prototype.hasOwnProperty.call(rollbackBuilt.payload, "name")) rollbackBuilt.payload.name = name;
        try {
            await io.writePreset({
                presetID,
                weights: previousWeights.slice(),
                payload: rollbackBuilt.payload,
                ...(rollbackRevision ? { expectedRevisionID: rollbackRevision } : {}),
                operationID: `${operationID}-rollback`,
                updatedAt: readTimestamp(input.now),
                ...(name ? { name } : {}),
            });
        } catch (rollbackError) {
            return {
                applied: false,
                skipped: false,
                rolledBack: false,
                previousWeights: previousWeights.slice(),
                error: `写入失败${droppedNote}且回滚也失败：${reason}；回滚错误：${messageOf(rollbackError)}`,
            };
        }
        return {
            applied: false,
            skipped: false,
            rolledBack: true,
            previousWeights: previousWeights.slice(),
            error: `写入失败${droppedNote}，已回滚到原权重：${reason}`,
        };
    }
}
