/**
 * FSRS 权重优化器 Web Worker 卸载与时间片安全回退（T-W3-05）
 *
 * - 优先使用内联 Blob Web Worker（零额外静态文件、不依赖相对 URL、Electron/浏览器全端防 404），
 *   把 19 维有界坐标下降计算完全迁出主线程；
 * - 无 Worker 环境（Node/happy-dom/受限 WebView）或 CSP 拦截 `blob:` Worker 时，自动无缝回退到
 *   协作式时间片拟合（`fitFsrsWeightsSliced`），每片严格按预算（默认 8ms，硬封顶 14ms < 16ms）让出事件循环，
 *   保证主线程单步阻塞 `< 16ms`；
 * - 与同步 `fitFsrsWeights` 保持 100% 确定性数学口径一致（同一输入产出逐字段相等）。
 */

import {
    DEFAULT_FSRS_WEIGHTS,
    FSRS_WEIGHT_BOUNDS,
    FSRS_WEIGHT_COUNT,
    validateFsrsWeights,
    type FitOptions,
    type FitResult,
    type FsrsMetrics,
    type FsrsReviewSample,
} from "./fsrs-constants";

export interface FsrsWorkerLike {
    onmessage: ((event: { data: unknown }) => void) | null;
    onerror: ((event: { message?: string; error?: unknown }) => void) | null;
    postMessage(message: unknown): void;
    terminate(): void;
}

export interface FitProgress {
    round: number;
    maxRounds: number;
    dim: number;
    totalDims: number;
    logLoss: number;
}

export interface FitAsyncOptions extends FitOptions {
    /** 信号支持标准 AbortSignal 或轻量 `{ aborted: boolean }` */
    signal?: AbortSignal | { aborted: boolean };
    /** 是否优先使用 Web Worker（默认 true） */
    preferWorker?: boolean;
    /** 时间片回退时的单步预算毫秒数（默认 8ms，夹紧到 [1, 14]，保证单步 < 16ms） */
    stepBudgetMs?: number;
    /** 测试/宿主可注入自定义 Worker 构造工厂 */
    workerFactory?: (blobUrl: string, source: string) => FsrsWorkerLike;
    /** 测试可注入让出事件循环函数 */
    yieldFn?: () => Promise<void>;
    /** 测试可注入单调时钟函数（毫秒） */
    nowFn?: () => number;
    /** 进度回调（每轮或每片可选上报） */
    onProgress?: (progress: FitProgress) => void;
}

export interface FitAsyncResult extends FitResult {
    executionMode: "worker" | "main-sliced";
}

const DEFAULT_MAX_ROUNDS = 6;
const HARD_MAX_ROUNDS = 12;
const DEFAULT_MIN_SAMPLES = 200;
const DECAY = -0.5;
const FACTOR = 19 / 81;
const S_MIN = 0.01;
const S_MAX = 1e6;
const EXP_CAP = Math.log(S_MAX);
const D_MIN = 1;
const D_MAX = 10;
const P_MIN = 1e-6;
const DAY_MS = 86400000;
const TS_MAX = 4102444800000;
const DEFAULT_STEP_BUDGET_MS = 8;
const MAX_STEP_BUDGET_MS = 14;
const SAMPLE_YIELD_STRIDE = 128;

/**
 * 纯 JS 自包含 Worker 脚本源码（字符串字面量，彻底免疫 Vite/Rollup 压缩混淆对闭包的改名）。
 * 数学递推与 `fitFsrsWeights` 逐公式一致。
 */
const FSRS_OPTIMIZER_WORKER_SCRIPT = `"use strict";
(function () {
  var DECAY = -0.5;
  var FACTOR = 19 / 81;
  var S_MIN = 0.01;
  var S_MAX = 1e6;
  var EXP_CAP = Math.log(S_MAX);
  var D_MIN = 1;
  var D_MAX = 10;
  var P_MIN = 1e-6;
  var DAY_MS = 86400000;
  var TS_MAX = 4102444800000;

  function safeExp(x) {
    if (Number.isNaN(x)) return 1;
    if (x === Infinity || x > EXP_CAP) return S_MAX;
    if (x === -Infinity || x < -745) return 0;
    return Math.exp(x);
  }
  function clampS(s) {
    if (Number.isNaN(s) || s === -Infinity) return S_MIN;
    if (s === Infinity) return S_MAX;
    return Math.min(S_MAX, Math.max(S_MIN, s));
  }
  function clampD(d) {
    if (Number.isNaN(d) || d === -Infinity) return D_MIN;
    if (d === Infinity) return D_MAX;
    return Math.min(D_MAX, Math.max(D_MIN, d));
  }
  function normRating(r) {
    if (!Number.isFinite(r)) return 3;
    var g = Math.round(r);
    return g < 1 ? 1 : g > 4 ? 4 : g;
  }
  function clampWeights(weights, bounds) {
    var out = [];
    for (var i = 0; i < bounds.length; i++) {
      var min = bounds[i][0], max = bounds[i][1];
      var v = Number.isFinite(weights[i]) ? weights[i] : min;
      out.push(Math.min(max, Math.max(min, v)));
    }
    return out;
  }
  function validate(raw, bounds) {
    var issues = [];
    var outOfBounds = [];
    if (!Array.isArray(raw)) {
      return { ok: false, issues: ["权重必须是数组（19 维数字），当前不是数组"], outOfBounds: outOfBounds };
    }
    if (raw.length !== bounds.length) {
      issues.push("权重必须是 " + bounds.length + " 维，当前是 " + raw.length + " 维");
    }
    var limit = Math.min(raw.length, bounds.length);
    for (var i = 0; i < limit; i++) {
      var value = raw[i];
      if (typeof value !== "number" || !Number.isFinite(value)) {
        issues.push("第 " + i + " 维权重不是有限数字");
        continue;
      }
      var min = bounds[i][0], max = bounds[i][1];
      if (value < min || value > max) {
        outOfBounds.push({ index: i, value: value, min: min, max: max });
        issues.push("第 " + i + " 维权重 " + value + " 超出合法区间 [" + min + ", " + max + "]");
      }
    }
    return { ok: issues.length === 0 && outOfBounds.length === 0, issues: issues, outOfBounds: outOfBounds };
  }
  function retrievability(t, s) {
    var cs = clampS(s);
    var ct = Number.isFinite(t) && t > 0 ? t : 0;
    if (ct === 0) return 1;
    var r = Math.pow(1 + (FACTOR * ct) / cs, DECAY);
    if (Number.isNaN(r) || r < 0) return 0;
    if (r === Infinity || r > 1) return 1;
    return r;
  }
  function initS(g, w) { return clampS(w[normRating(g) - 1]); }
  function initD(g, w) { return clampD(w[4] - safeExp(w[5] * (normRating(g) - 1)) + 1); }
  function nextD(prevD, g, w) {
    var ng = normRating(g);
    var d0 = initD(4, w);
    var stepped = prevD - w[6] * (ng - 3);
    return clampD(w[7] * d0 + (1 - w[7]) * stepped);
  }
  function nextS(prevS, prevD, r, g, t, w) {
    var s = clampS(prevS);
    var d = clampD(prevD);
    var ng = normRating(g);
    var recall = Number.isFinite(r) ? Math.min(1, Math.max(0, r)) : 0;
    if (ng === 1) {
      return clampS(w[11] * Math.pow(d, -w[12]) * (Math.pow(s + 1, w[13]) - 1) * safeExp((1 - recall) * w[14]));
    }
    if (!(t >= 1)) {
      return clampS(s * safeExp(w[17] * (ng - 3 + w[18])));
    }
    var gain = safeExp(w[8]) * (11 - d) * Math.pow(s, -w[9]) * (safeExp((1 - recall) * w[10]) - 1);
    return clampS(s * (1 + gain));
  }
  function normalizeSamples(reviews) {
    var list = Array.isArray(reviews) ? reviews : [];
    var out = [];
    for (var i = 0; i < list.length; i++) {
      var raw = list[i];
      if (!raw || typeof raw !== "object") continue;
      var cardID = typeof raw.cardID === "string" ? raw.cardID.trim() : "";
      if (!cardID) continue;
      var rating = Number(raw.rating);
      if (!Number.isFinite(rating) || !Number.isInteger(rating) || rating < 1 || rating > 4) continue;
      var reviewedAt = Number(raw.reviewedAt);
      if (!Number.isFinite(reviewedAt) || reviewedAt < 0 || reviewedAt > TS_MAX) continue;
      out.push({ cardID: cardID, rating: rating, reviewedAt: reviewedAt, elapsedDays: raw.elapsedDays, order: i });
    }
    out.sort(function (a, b) {
      if (a.cardID < b.cardID) return -1;
      if (a.cardID > b.cardID) return 1;
      if (a.reviewedAt !== b.reviewedAt) return a.reviewedAt - b.reviewedAt;
      return a.order - b.order;
    });
    return out;
  }
  function resolveElapsed(sample, prevAt) {
    var explicit = sample.elapsedDays;
    if (typeof explicit === "number" && Number.isFinite(explicit) && explicit >= 0) return explicit;
    if (!Number.isFinite(prevAt) || !Number.isFinite(sample.reviewedAt)) return 0;
    var days = (sample.reviewedAt - prevAt) / DAY_MS;
    return days > 0 ? days : 0;
  }
  function clampProb(p) {
    if (!Number.isFinite(p)) return P_MIN;
    return Math.min(1 - P_MIN, Math.max(P_MIN, p));
  }
  function evaluateMetrics(samples, weights) {
    var n = samples.length;
    if (n === 0) return { logLoss: 0, rmse: 0, accuracy: 0, samples: 0 };
    var logLoss = 0, squared = 0, hits = 0;
    var index = 0;
    while (index < n) {
      var cardID = samples[index].cardID;
      var stability = 0, difficulty = 0, prevAt = 0, seq = 0;
      while (index < n && samples[index].cardID === cardID) {
        var sample = samples[index];
        var g = sample.rating;
        var elapsedDays, rowS, rowD;
        if (seq === 0) {
          elapsedDays = 0;
          rowS = initS(g, weights);
          rowD = initD(g, weights);
        } else {
          elapsedDays = resolveElapsed(sample, prevAt);
          rowS = stability;
          rowD = difficulty;
        }
        var r = retrievability(elapsedDays, rowS);
        var p = clampProb(r);
        var y = g > 1 ? 1 : 0;
        logLoss += -(y * Math.log(p) + (1 - y) * Math.log(1 - p));
        squared += (p - y) * (p - y);
        if ((p >= 0.5 ? 1 : 0) === y) hits += 1;
        stability = nextS(rowS, rowD, r, g, elapsedDays, weights);
        difficulty = nextD(rowD, g, weights);
        prevAt = sample.reviewedAt;
        seq += 1;
        index += 1;
      }
    }
    return { logLoss: logLoss / n, rmse: Math.sqrt(squared / n), accuracy: hits / n, samples: n };
  }
  self.onmessage = function (ev) {
    try {
      var msg = ev && ev.data ? ev.data : {};
      var bounds = msg.bounds;
      var defaults = msg.defaults;
      var maxRounds = msg.maxRounds;
      var minSamples = msg.minSamples;
      var initial = msg.initialWeights && validate(msg.initialWeights, bounds).ok ? msg.initialWeights.slice() : defaults.slice();
      var samples = normalizeSamples(msg.reviews);
      if (samples.length < minSamples) {
        self.postMessage({
          type: "error",
          message: "真实复习样本不足：拟合至少需要 " + minSamples + " 条有效复习记录，当前仅 " + samples.length + " 条（请先积累更多本地复习日志，至少还差 " + (minSamples - samples.length) + " 条）"
        });
        return;
      }
      var before = evaluateMetrics(samples, initial);
      var current = initial.slice();
      var currentLoss = before.logLoss;
      var rounds = 0;
      for (var round = 0; round < maxRounds; round++) {
        var scale = 0.1 / Math.pow(2, round);
        for (var i = 0; i < bounds.length; i++) {
          var min = bounds[i][0], max = bounds[i][1];
          var step = scale * (max - min);
          var bestValue = current[i];
          var bestLoss = currentLoss;
          var dirs = [1, -1];
          for (var dIdx = 0; dIdx < 2; dIdx++) {
            var value = Math.min(max, Math.max(min, current[i] + dirs[dIdx] * step));
            if (value === current[i]) continue;
            var candidate = current.slice();
            candidate[i] = value;
            var loss = evaluateMetrics(samples, candidate).logLoss;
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
        rounds += 1;
        current = clampWeights(current, bounds);
        if (!validate(current, bounds).ok) {
          current = clampWeights(initial, bounds);
          currentLoss = evaluateMetrics(samples, current).logLoss;
        }
        self.postMessage({
          type: "progress",
          round: rounds,
          maxRounds: maxRounds,
          dim: bounds.length,
          totalDims: bounds.length,
          logLoss: currentLoss,
          weights: current.slice(),
          before: before
        });
      }
      var validation = validate(current, bounds);
      var after = evaluateMetrics(samples, current);
      self.postMessage({
        type: "result",
        result: {
          weights: current.slice(),
          validation: validation,
          before: before,
          after: after,
          rounds: rounds,
          improved: after.logLoss < before.logLoss
        }
      });
    } catch (workerErr) {
      self.postMessage({
        type: "error",
        message: workerErr && typeof workerErr.message === "string" && workerErr.message ? workerErr.message : "FSRS Worker 优化失败"
      });
    }
  };
})();
`;

export function createFsrsOptimizerWorkerSource(): string {
    return FSRS_OPTIMIZER_WORKER_SCRIPT;
}

interface NormalizedSample {
    cardID: string;
    rating: number;
    reviewedAt: number;
    elapsedDays?: number;
    order: number;
}

function defaultNow(): number {
    if (typeof performance !== "undefined" && typeof performance.now === "function") {
        return performance.now();
    }
    return Date.now();
}

function defaultYield(): Promise<void> {
    return new Promise((resolve) => {
        setTimeout(resolve, 0);
    });
}

function clampRounds(raw: number | undefined): number {
    if (typeof raw !== "number" || !Number.isFinite(raw)) return DEFAULT_MAX_ROUNDS;
    return Math.max(1, Math.min(HARD_MAX_ROUNDS, Math.round(raw)));
}

function clampMinSamples(raw: number | undefined): number {
    if (typeof raw !== "number" || !Number.isFinite(raw)) return DEFAULT_MIN_SAMPLES;
    return Math.max(1, Math.round(raw));
}

function clampStepBudgetMs(raw: number | undefined): number {
    if (typeof raw !== "number" || !Number.isFinite(raw)) return DEFAULT_STEP_BUDGET_MS;
    return Math.max(1, Math.min(MAX_STEP_BUDGET_MS, raw));
}

function sanitizeInitialWeights(raw: readonly number[] | undefined): number[] {
    if (!raw) return DEFAULT_FSRS_WEIGHTS.slice();
    return validateFsrsWeights(raw).ok ? raw.slice() : DEFAULT_FSRS_WEIGHTS.slice();
}

function safeExp(x: number): number {
    if (Number.isNaN(x)) return 1;
    if (x === Infinity || x > EXP_CAP) return S_MAX;
    if (x === -Infinity || x < -745) return 0;
    return Math.exp(x);
}

function clampStability(s: number): number {
    if (Number.isNaN(s) || s === -Infinity) return S_MIN;
    if (s === Infinity) return S_MAX;
    return Math.min(S_MAX, Math.max(S_MIN, s));
}

function clampDifficulty(d: number): number {
    if (Number.isNaN(d) || d === -Infinity) return D_MIN;
    if (d === Infinity) return D_MAX;
    return Math.min(D_MAX, Math.max(D_MIN, d));
}

function normalizeRating(rating: number): number {
    if (!Number.isFinite(rating)) return 3;
    const g = Math.round(rating);
    return g < 1 ? 1 : g > 4 ? 4 : g;
}

function clampWeights(weights: readonly number[]): number[] {
    const out: number[] = [];
    for (let i = 0; i < FSRS_WEIGHT_COUNT; i++) {
        const [min, max] = FSRS_WEIGHT_BOUNDS[i];
        const v = Number.isFinite(weights[i]) ? weights[i] : min;
        out.push(Math.min(max, Math.max(min, v)));
    }
    return out;
}

function retrievability(elapsedDays: number, stability: number): number {
    const s = clampStability(stability);
    const t = Number.isFinite(elapsedDays) && elapsedDays > 0 ? elapsedDays : 0;
    if (t === 0) return 1;
    const r = Math.pow(1 + (FACTOR * t) / s, DECAY);
    if (Number.isNaN(r) || r < 0) return 0;
    if (r === Infinity || r > 1) return 1;
    return r;
}

function initialStability(rating: number, weights: readonly number[]): number {
    return clampStability(weights[normalizeRating(rating) - 1]);
}

function initialDifficulty(rating: number, weights: readonly number[]): number {
    return clampDifficulty(weights[4] - safeExp(weights[5] * (normalizeRating(rating) - 1)) + 1);
}

function nextDifficulty(previousDifficulty: number, rating: number, weights: readonly number[]): number {
    const g = normalizeRating(rating);
    const d0 = initialDifficulty(4, weights);
    const stepped = previousDifficulty - weights[6] * (g - 3);
    return clampDifficulty(weights[7] * d0 + (1 - weights[7]) * stepped);
}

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
        return clampStability(
            weights[11] * Math.pow(d, -weights[12]) * (Math.pow(s + 1, weights[13]) - 1) * safeExp((1 - recall) * weights[14]),
        );
    }
    if (!(elapsedDays >= 1)) {
        return clampStability(s * safeExp(weights[17] * (g - 3 + weights[18])));
    }
    const gain = safeExp(weights[8]) * (11 - d) * Math.pow(s, -weights[9]) * (safeExp((1 - recall) * weights[10]) - 1);
    return clampStability(s * (1 + gain));
}

function normalizeSamples(reviews: readonly FsrsReviewSample[]): NormalizedSample[] {
    const list = Array.isArray(reviews) ? reviews : [];
    const out: NormalizedSample[] = [];
    for (let i = 0; i < list.length; i++) {
        const raw = list[i];
        if (!raw || typeof raw !== "object") continue;
        const cardID = typeof raw.cardID === "string" ? raw.cardID.trim() : "";
        if (!cardID) continue;
        const rating = Number(raw.rating);
        if (!Number.isFinite(rating) || !Number.isInteger(rating) || rating < 1 || rating > 4) continue;
        const reviewedAt = Number(raw.reviewedAt);
        if (!Number.isFinite(reviewedAt) || reviewedAt < 0 || reviewedAt > TS_MAX) continue;
        out.push({ cardID, rating, reviewedAt, elapsedDays: raw.elapsedDays, order: i });
    }
    out.sort((a, b) => {
        if (a.cardID < b.cardID) return -1;
        if (a.cardID > b.cardID) return 1;
        if (a.reviewedAt !== b.reviewedAt) return a.reviewedAt - b.reviewedAt;
        return a.order - b.order;
    });
    return out;
}

function resolveElapsedDays(sample: NormalizedSample, previousReviewedAt: number): number {
    const explicit = sample.elapsedDays;
    if (typeof explicit === "number" && Number.isFinite(explicit) && explicit >= 0) return explicit;
    if (!Number.isFinite(previousReviewedAt) || !Number.isFinite(sample.reviewedAt)) return 0;
    const days = (sample.reviewedAt - previousReviewedAt) / DAY_MS;
    return days > 0 ? days : 0;
}

function clampProbability(p: number): number {
    if (!Number.isFinite(p)) return P_MIN;
    return Math.min(1 - P_MIN, Math.max(P_MIN, p));
}

function evaluateMetricsSync(samples: readonly NormalizedSample[], weights: readonly number[]): FsrsMetrics {
    const n = samples.length;
    if (n === 0) return { logLoss: 0, rmse: 0, accuracy: 0, samples: 0 };
    let logLoss = 0;
    let squared = 0;
    let hits = 0;
    let index = 0;
    while (index < n) {
        const cardID = samples[index].cardID;
        let stability = 0;
        let difficulty = 0;
        let prevAt = 0;
        let seq = 0;
        while (index < n && samples[index].cardID === cardID) {
            const sample = samples[index];
            const g = sample.rating;
            let elapsedDays: number;
            let rowS: number;
            let rowD: number;
            if (seq === 0) {
                elapsedDays = 0;
                rowS = initialStability(g, weights);
                rowD = initialDifficulty(g, weights);
            } else {
                elapsedDays = resolveElapsedDays(sample, prevAt);
                rowS = stability;
                rowD = difficulty;
            }
            const r = retrievability(elapsedDays, rowS);
            const p = clampProbability(r);
            const y = g > 1 ? 1 : 0;
            logLoss += -(y * Math.log(p) + (1 - y) * Math.log(1 - p));
            squared += (p - y) * (p - y);
            if ((p >= 0.5 ? 1 : 0) === y) hits += 1;
            stability = nextStability(rowS, rowD, r, g, elapsedDays, weights);
            difficulty = nextDifficulty(rowD, g, weights);
            prevAt = sample.reviewedAt;
            seq += 1;
            index += 1;
        }
    }
    return { logLoss: logLoss / n, rmse: Math.sqrt(squared / n), accuracy: hits / n, samples: n };
}

/**
 * 协作式时间片 FSRS 权重拟合（无 Worker / CSP 拦截时的安全回退）：
 * 每超过 `stepBudgetMs`（默认 8ms，硬上限 14ms）即让出主线程，保证单步阻塞 `< 16ms`。
 */
export async function fitFsrsWeightsSliced(
    reviews: readonly FsrsReviewSample[],
    options: FitAsyncOptions = {},
): Promise<FitAsyncResult> {
    const maxRounds = clampRounds(options.maxRounds);
    const minSamples = clampMinSamples(options.minSamples);
    const initial = sanitizeInitialWeights(options.initialWeights);
    const signal = options.signal;
    const budgetMs = clampStepBudgetMs(options.stepBudgetMs);
    const nowFn = options.nowFn || defaultNow;
    const yieldFn = options.yieldFn || defaultYield;

    let sliceStart = nowFn();
    const maybeYield = async (): Promise<void> => {
        if (nowFn() - sliceStart >= budgetMs) {
            await yieldFn();
            sliceStart = nowFn();
        }
    };

    const samples = normalizeSamples(reviews);
    if (samples.length < minSamples) {
        throw new Error(
            `真实复习样本不足：拟合至少需要 ${minSamples} 条有效复习记录，当前仅 ${samples.length} 条` +
                `（请先积累更多本地复习日志，至少还差 ${minSamples - samples.length} 条）`,
        );
    }

    const evaluateMetricsSliced = async (weights: readonly number[]): Promise<FsrsMetrics> => {
        const n = samples.length;
        if (n === 0) return { logLoss: 0, rmse: 0, accuracy: 0, samples: 0 };
        let logLoss = 0;
        let squared = 0;
        let hits = 0;
        let index = 0;
        let processedSinceCheck = 0;
        while (index < n) {
            const cardID = samples[index].cardID;
            let stability = 0;
            let difficulty = 0;
            let prevAt = 0;
            let seq = 0;
            while (index < n && samples[index].cardID === cardID) {
                const sample = samples[index];
                const g = sample.rating;
                let elapsedDays: number;
                let rowS: number;
                let rowD: number;
                if (seq === 0) {
                    elapsedDays = 0;
                    rowS = initialStability(g, weights);
                    rowD = initialDifficulty(g, weights);
                } else {
                    elapsedDays = resolveElapsedDays(sample, prevAt);
                    rowS = stability;
                    rowD = difficulty;
                }
                const r = retrievability(elapsedDays, rowS);
                const p = clampProbability(r);
                const y = g > 1 ? 1 : 0;
                logLoss += -(y * Math.log(p) + (1 - y) * Math.log(1 - p));
                squared += (p - y) * (p - y);
                if ((p >= 0.5 ? 1 : 0) === y) hits += 1;
                stability = nextStability(rowS, rowD, r, g, elapsedDays, weights);
                difficulty = nextDifficulty(rowD, g, weights);
                prevAt = sample.reviewedAt;
                seq += 1;
                index += 1;
                processedSinceCheck += 1;
                if (processedSinceCheck >= SAMPLE_YIELD_STRIDE) {
                    processedSinceCheck = 0;
                    await maybeYield();
                }
            }
        }
        return { logLoss: logLoss / n, rmse: Math.sqrt(squared / n), accuracy: hits / n, samples: n };
    };

    await maybeYield();
    const before = await evaluateMetricsSliced(initial);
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
                if (signal?.aborted) {
                    aborted = true;
                    break;
                }
                const value = Math.min(max, Math.max(min, current[i] + direction * step));
                if (value === current[i]) continue;
                const candidate = current.slice();
                candidate[i] = value;
                const loss = (await evaluateMetricsSliced(candidate)).logLoss;
                if (loss < bestLoss) {
                    bestLoss = loss;
                    bestValue = value;
                }
                await maybeYield();
            }
            if (aborted) break;
            if (bestValue !== current[i]) {
                current = current.slice();
                current[i] = bestValue;
                currentLoss = bestLoss;
            }
        }
        if (aborted) break;
        rounds += 1;
        current = clampWeights(current);
        if (!validateFsrsWeights(current).ok) {
            current = clampWeights(initial);
            currentLoss = (await evaluateMetricsSliced(current)).logLoss;
        }
        options.onProgress?.({
            round: rounds,
            maxRounds,
            dim: FSRS_WEIGHT_COUNT,
            totalDims: FSRS_WEIGHT_COUNT,
            logLoss: currentLoss,
        });
        await maybeYield();
    }

    const validation = validateFsrsWeights(current);
    const after = await evaluateMetricsSliced(current);
    return {
        weights: current.slice(),
        validation,
        before,
        after,
        rounds,
        improved: after.logLoss < before.logLoss,
        executionMode: "main-sliced",
    };
}

function canUseNativeBlobWorker(): boolean {
    const g = globalThis as unknown as {
        Worker?: unknown;
        Blob?: unknown;
        URL?: { createObjectURL?: unknown; revokeObjectURL?: unknown };
    };
    return typeof g.Worker === "function"
        && typeof g.Blob === "function"
        && typeof g.URL?.createObjectURL === "function";
}

function isAbortSignal(signal: FitAsyncOptions["signal"]): signal is AbortSignal {
    return Boolean(signal && typeof (signal as AbortSignal).addEventListener === "function");
}

/**
 * 异步 FSRS 权重优化主入口：
 * 1. 优先在独立 Web Worker 中执行完整有界坐标下降（主线程 0 阻塞）；
 * 2. 当宿主无 Worker/Blob 支持或被 CSP 阻断时，自动回退至 `<16ms` 时间片执行。
 */
export async function fitFsrsWeightsAsync(
    reviews: readonly FsrsReviewSample[],
    options: FitAsyncOptions = {},
): Promise<FitAsyncResult> {
    const maxRounds = clampRounds(options.maxRounds);
    const minSamples = clampMinSamples(options.minSamples);
    const initial = sanitizeInitialWeights(options.initialWeights);
    const signal = options.signal;

    // 预检：样本不足立即报错；已提前取消则直接返回初始基线（无需创建 Worker）
    const samples = normalizeSamples(reviews);
    if (samples.length < minSamples) {
        throw new Error(
            `真实复习样本不足：拟合至少需要 ${minSamples} 条有效复习记录，当前仅 ${samples.length} 条` +
                `（请先积累更多本地复习日志，至少还差 ${minSamples - samples.length} 条）`,
        );
    }
    if (signal?.aborted) {
        const before = evaluateMetricsSync(samples, initial);
        return {
            weights: initial.slice(),
            validation: validateFsrsWeights(initial),
            before,
            after: before,
            rounds: 0,
            improved: false,
            executionMode: "main-sliced",
        };
    }

    const useWorker = options.preferWorker !== false && (typeof options.workerFactory === "function" || canUseNativeBlobWorker());
    if (!useWorker) {
        return fitFsrsWeightsSliced(reviews, options);
    }

    const source = createFsrsOptimizerWorkerSource();
    let blobUrl: string | null = null;
    let worker: FsrsWorkerLike | null = null;
    try {
        if (typeof options.workerFactory === "function") {
            blobUrl = "blob:lv-fsrs-optimizer-injected";
            worker = options.workerFactory(blobUrl, source);
        } else {
            const blob = new Blob([source], { type: "text/javascript" });
            blobUrl = URL.createObjectURL(blob);
            worker = new Worker(blobUrl) as unknown as FsrsWorkerLike;
        }
    } catch {
        // CSP 限制 blob: Worker 或受限宿主构造失败 → 无缝降级至 <16ms 时间片回退
        if (blobUrl && typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function" && !options.workerFactory) {
            try { URL.revokeObjectURL(blobUrl); } catch { /* 清理失败忽略 */ }
        }
        return fitFsrsWeightsSliced(reviews, options);
    }

    let workerStarted = false;
    let latestWeights = initial.slice();
    let latestRounds = 0;
    let latestBefore: FsrsMetrics | null = null;

    const cleanup = () => {
        if (worker) {
            try { worker.terminate(); } catch { /* 忽略 terminate 异常 */ }
            worker = null;
        }
        if (blobUrl && !options.workerFactory && typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
            try { URL.revokeObjectURL(blobUrl); } catch { /* 忽略 revoke 异常 */ }
        }
        blobUrl = null;
    };

    try {
        return await new Promise<FitAsyncResult>((resolve, reject) => {
            let settled = false;
            const settle = (fn: () => void) => {
                if (settled) return;
                settled = true;
                if (isAbortSignal(signal)) {
                    signal.removeEventListener("abort", onAbort);
                }
                cleanup();
                fn();
            };

            const onAbort = () => {
                const before = latestBefore ?? evaluateMetricsSync(samples, initial);
                const after = evaluateMetricsSync(samples, latestWeights);
                settle(() => resolve({
                    weights: latestWeights.slice(),
                    validation: validateFsrsWeights(latestWeights),
                    before,
                    after,
                    rounds: latestRounds,
                    improved: after.logLoss < before.logLoss,
                    executionMode: "worker",
                }));
            };

            if (isAbortSignal(signal)) {
                signal.addEventListener("abort", onAbort, { once: true });
            }

            worker!.onmessage = (event) => {
                workerStarted = true;
                const msg = (event?.data ?? {}) as Record<string, unknown>;
                if (msg.type === "progress") {
                    if (Array.isArray(msg.weights)) latestWeights = (msg.weights as number[]).slice();
                    if (typeof msg.round === "number") latestRounds = msg.round;
                    if (msg.before && typeof msg.before === "object") latestBefore = msg.before as FsrsMetrics;
                    options.onProgress?.({
                        round: Number(msg.round ?? 0),
                        maxRounds: Number(msg.maxRounds ?? maxRounds),
                        dim: Number(msg.dim ?? FSRS_WEIGHT_COUNT),
                        totalDims: Number(msg.totalDims ?? FSRS_WEIGHT_COUNT),
                        logLoss: Number(msg.logLoss ?? 0),
                    });
                    if (signal?.aborted) onAbort();
                    return;
                }
                if (msg.type === "result" && msg.result && typeof msg.result === "object") {
                    const res = msg.result as FitResult;
                    settle(() => resolve({ ...res, executionMode: "worker" }));
                    return;
                }
                if (msg.type === "error") {
                    const errMsg = typeof msg.message === "string" && msg.message ? msg.message : "FSRS Worker 优化失败";
                    settle(() => reject(new Error(errMsg)));
                }
            };

            worker!.onerror = () => {
                // Worker 启动前即因 CSP/执行环境失败 → 降级至时间片安全执行
                settle(() => {
                    if (!workerStarted) {
                        void fitFsrsWeightsSliced(reviews, options).then(resolve, reject);
                    } else {
                        void fitFsrsWeightsSliced(reviews, options).then(resolve, reject);
                    }
                });
            };

            worker!.postMessage({
                reviews,
                bounds: FSRS_WEIGHT_BOUNDS,
                defaults: DEFAULT_FSRS_WEIGHTS,
                initialWeights: initial,
                maxRounds,
                minSamples,
            });
        });
    } catch (err) {
        cleanup();
        throw err;
    }
}
