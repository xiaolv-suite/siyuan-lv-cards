/**
 * WO-12 本地真实日志 FSRS 19 维权重优化器单测。
 * 契约：19 维边界 / FSRS-5 前向模型 / 训练行递推 / logLoss 指标 / 有界坐标下降 /
 *       写入预览与幂等 / 失败回滚。
 * 合成复习全部用固定种子 LCG 生成（禁用 Math.random），保证同一输入两次拟合 toEqual。
 */
import { describe, expect, it } from "vitest";
import {
    DEFAULT_FSRS_WEIGHTS,
    FSRS_WEIGHT_BOUNDS,
    FSRS_WEIGHT_COUNT,
    applyFsrsWeights,
    buildSchedulerPresetPayload,
    buildTrainingRows,
    extractUnknownFieldName,
    evaluateWeights,
    fitFsrsWeights,
    previewFsrsWeightWrite,
    validateFsrsWeights,
    type FsrsPresetIO,
    type FsrsPresetSnapshot,
    type FsrsReviewSample,
} from "@/core/fsrs-optimizer";

const W = DEFAULT_FSRS_WEIGHTS;
const DAY = 86400000;
/** 2026-01-05 09:00 UTC 起算（固定时间，不依赖当前时间） */
const T0 = Date.UTC(2026, 0, 5, 9, 0, 0);

// ---- 与模块独立的 FSRS-5 前向模型（用于生成合成日志与手算期望值） ----

const s0 = (g: number) => W[g - 1];
const d0 = (g: number) => Math.min(10, Math.max(1, W[4] - Math.exp(W[5] * (g - 1)) + 1));
const rOf = (t: number, s: number) => Math.pow(1 + (19 / 81) * (t > 0 ? t : 0) / s, -0.5);

function nextS(prevS: number, prevD: number, r: number, g: number, t: number): number {
    if (g === 1) {
        return W[11] * Math.pow(prevD, -W[12]) * (Math.pow(prevS + 1, W[13]) - 1) * Math.exp((1 - r) * W[14]);
    }
    if (!(t >= 1)) {
        // 同日/短时
        return prevS * Math.exp(W[17] * (g - 3 + W[18]));
    }
    return prevS * (1 + Math.exp(W[8]) * (11 - prevD) * Math.pow(prevS, -W[9]) * (Math.exp((1 - r) * W[10]) - 1));
}

function nextD(prevD: number, g: number): number {
    const merged = W[7] * d0(4) + (1 - W[7]) * (prevD - W[6] * (g - 3));
    return Math.min(10, Math.max(1, merged));
}

/** 确定性 LCG（数值来自 Numerical Recipes），禁用 Math.random */
function lcg(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        return state / 4294967296;
    };
}

/** 以官方默认权重为真值生成合成复习：由模型预测 R，再用 LCG 抽真实检索结果 */
function syntheticReviews(seed: number, cards = 60, perCard = 8): FsrsReviewSample[] {
    const rand = lcg(seed);
    const out: FsrsReviewSample[] = [];
    for (let c = 0; c < cards; c++) {
        let prevTs = 0;
        let prevS = 0;
        let prevD = 0;
        const firstTs = T0 + c * 3600000;
        for (let i = 0; i < perCard; i++) {
            const gap = i === 0 ? 0 : 1 + Math.floor(rand() * 9); // 1..9 天
            const reviewedAt = i === 0 ? firstTs : prevTs + gap * DAY;
            const preS = i === 0 ? s0(3) : prevS;
            const preD = i === 0 ? d0(3) : prevD;
            const elapsed = i === 0 ? 0 : gap;
            const r = rOf(elapsed, preS);
            const recalled = i === 0 ? true : rand() < r;
            const roll = rand();
            const rating = recalled ? (roll < 0.1 ? 2 : roll < 0.85 ? 3 : 4) : 1;
            out.push({ cardID: `card-${c}`, rating, reviewedAt, elapsedDays: elapsed });
            prevS = nextS(preS, preD, r, rating, elapsed);
            prevD = nextD(preD, rating);
            prevTs = reviewedAt;
        }
    }
    return out;
}

/** 复制默认权重并按 { 下标: 值 } 覆盖若干维 */
function pad19(over: Record<number, number> = {}): number[] {
    const out = DEFAULT_FSRS_WEIGHTS.slice();
    for (const [key, value] of Object.entries(over)) {
        out[Number(key)] = value;
    }
    return out;
}

/** 第 i 维在首轮坐标下降里的步长（区间 10%） */
const firstStep = (i: number) => 0.1 * (FSRS_WEIGHT_BOUNDS[i][1] - FSRS_WEIGHT_BOUNDS[i][0]);

/** 内存版预设读写通道：可注入首次写入失败 */
function makeIO(snapshot: FsrsPresetSnapshot | null, opts: { failFirstWrite?: boolean } = {}) {
    type WriteInput = Parameters<FsrsPresetIO["writePreset"]>[0];
    const writes: WriteInput[] = [];
    const reads: string[] = [];
    let current: FsrsPresetSnapshot | null = snapshot ? { ...snapshot, weights: snapshot.weights.slice() } : null;
    let failed = false;
    const io: FsrsPresetIO = {
        readPreset: async (presetID: string) => {
            reads.push(presetID);
            return current ? { ...current, weights: current.weights.slice() } : null;
        },
        writePreset: async (input: WriteInput) => {
            writes.push(input);
            if (opts.failFirstWrite && !failed) {
                failed = true;
                throw new Error("内核拒绝写入（revisionID 冲突）");
            }
            const revisionID = `rev-${writes.length}`;
            current = { presetID: input.presetID, weights: input.weights.slice(), revisionID };
            return { revisionID };
        },
    };
    return { io, writes, reads };
}

describe("19 维常量与边界自检", () => {
    it("维度、边界表长度与默认权重全部合法：19 维且每维在界内", () => {
        expect(FSRS_WEIGHT_COUNT).toBe(19);
        expect(DEFAULT_FSRS_WEIGHTS).toHaveLength(19);
        expect(FSRS_WEIGHT_BOUNDS).toHaveLength(19);
        FSRS_WEIGHT_BOUNDS.forEach(([min, max]) => {
            expect(Number.isFinite(min)).toBe(true);
            expect(Number.isFinite(max)).toBe(true);
            expect(min).toBeLessThan(max);
        });
        DEFAULT_FSRS_WEIGHTS.forEach((value, index) => {
            expect(Number.isFinite(value)).toBe(true);
            const [min, max] = FSRS_WEIGHT_BOUNDS[index];
            expect(value).toBeGreaterThanOrEqual(min);
            expect(value).toBeLessThanOrEqual(max);
        });
    });

    it("默认权重通过校验：ok=true、issues 与 outOfBounds 均为空", () => {
        expect(validateFsrsWeights(DEFAULT_FSRS_WEIGHTS)).toEqual({ ok: true, issues: [], outOfBounds: [] });
    });
});

describe("非法权重校验", () => {
    it("少一维/多一维 → ok:false，指出维度错误且 outOfBounds 为空", () => {
        const short = validateFsrsWeights(DEFAULT_FSRS_WEIGHTS.slice(0, 18));
        expect(short.ok).toBe(false);
        expect(short.issues[0]).toContain("必须是 19 维");
        expect(short.issues[0]).toContain("当前是 18 维");
        expect(short.outOfBounds).toEqual([]);

        const long = validateFsrsWeights([...DEFAULT_FSRS_WEIGHTS, 0]);
        expect(long.ok).toBe(false);
        expect(long.issues[0]).toContain("当前是 20 维");
        expect(long.outOfBounds).toEqual([]);
    });

    it("含 NaN/Infinity/字符串 → ok:false，逐维人话报错且不混进 outOfBounds", () => {
        const bad = pad19({ 2: Number.NaN, 7: Number.POSITIVE_INFINITY, 9: "0.5" as unknown as number });
        const result = validateFsrsWeights(bad);
        expect(result.ok).toBe(false);
        expect(result.outOfBounds).toEqual([]);
        expect(result.issues).toHaveLength(3);
        expect(result.issues[0]).toContain("第 2 维");
        expect(result.issues[0]).toContain("NaN");
        expect(result.issues[1]).toContain("第 7 维");
        expect(result.issues[1]).toContain("Infinity");
        expect(result.issues[2]).toContain("第 9 维");
        expect(result.issues[2]).toContain("字符串");
    });

    it("越界（负值与超大）→ outOfBounds 精确逐项带 index/value/min/max", () => {
        const result = validateFsrsWeights(pad19({ 0: -1, 18: 1e6 }));
        expect(result.ok).toBe(false);
        expect(result.outOfBounds).toEqual([
            { index: 0, value: -1, min: 0.1, max: 100 },
            { index: 18, value: 1e6, min: 0, max: 4 },
        ]);
        expect(result.issues).toHaveLength(2);
        expect(result.issues[0]).toContain("第 0 维");
        expect(result.issues[1]).toContain("第 18 维");
    });

    it("非数组输入（null/字符串/对象）→ ok:false，提示必须是 19 维数字数组", () => {
        for (const raw of [null, undefined, "0.4,1.1", { length: 19 }]) {
            const result = validateFsrsWeights(raw);
            expect(result.ok).toBe(false);
            expect(result.issues[0]).toContain("数组");
            expect(result.outOfBounds).toEqual([]);
        }
    });
});

describe("buildTrainingRows 训练行递推", () => {
    it("新卡首条：elapsedDays=0、S=S0(rating)、D=D0(rating)、recalled=1", () => {
        const rows = buildTrainingRows([{ cardID: "a", rating: 3, reviewedAt: T0 }]);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toEqual({
            cardID: "a",
            seq: 0,
            rating: 3,
            elapsedDays: 0,
            stability: s0(3),
            difficulty: d0(3),
            recalled: 1,
        });
    });

    it("跨卡分组互不影响：每张卡都从自己的 S0/D0 起算", () => {
        const rows = buildTrainingRows([
            { cardID: "b", rating: 4, reviewedAt: T0 },
            { cardID: "a", rating: 1, reviewedAt: T0 + DAY },
            { cardID: "c", rating: 2, reviewedAt: T0 + 2 * DAY },
        ]);
        expect(rows.map(r => r.cardID)).toEqual(["a", "b", "c"]);
        expect(rows.map(r => r.elapsedDays)).toEqual([0, 0, 0]);
        expect(rows.map(r => r.seq)).toEqual([0, 0, 0]);
        expect(rows[0].stability).toBeCloseTo(s0(1), 12);
        expect(rows[1].stability).toBeCloseTo(s0(4), 12);
        expect(rows[2].stability).toBeCloseTo(s0(2), 12);
    });

    it("乱序输入按 reviewedAt 升序重排，seq 递增且间隔按时间差推算", () => {
        const rows = buildTrainingRows([
            { cardID: "a", rating: 3, reviewedAt: T0 + 2 * DAY },
            { cardID: "a", rating: 3, reviewedAt: T0 },
            { cardID: "a", rating: 3, reviewedAt: T0 + DAY },
        ]);
        expect(rows.map(r => r.seq)).toEqual([0, 1, 2]);
        expect(rows[0].elapsedDays).toBe(0);
        expect(rows[1].elapsedDays).toBeCloseTo(1, 10);
        expect(rows[2].elapsedDays).toBeCloseTo(1, 10);
    });

    it("非法评分与非法时间戳样本被跳过，不产生训练行", () => {
        const rows = buildTrainingRows([
            { cardID: "a", rating: 0, reviewedAt: T0 },
            { cardID: "a", rating: 5, reviewedAt: T0 + DAY },
            { cardID: "a", rating: 2.5, reviewedAt: T0 + 2 * DAY },
            { cardID: "a", rating: Number.NaN, reviewedAt: T0 + 3 * DAY },
            { cardID: "a", rating: 3, reviewedAt: Number.NaN },
            { cardID: "a", rating: 3, reviewedAt: -1 },
            { cardID: "", rating: 3, reviewedAt: T0 + 4 * DAY },
        ]);
        expect(rows).toEqual([]);
    });

    it("缺省 elapsedDays 时按同卡相邻样本时间差推算", () => {
        const rows = buildTrainingRows([
            { cardID: "a", rating: 3, reviewedAt: T0 },
            { cardID: "a", rating: 3, reviewedAt: T0 + 3 * DAY },
        ]);
        expect(rows[1].elapsedDays).toBeCloseTo(3, 10);
    });

    it("显式 elapsedDays 优先于时间差", () => {
        const rows = buildTrainingRows([
            { cardID: "a", rating: 3, reviewedAt: T0 },
            { cardID: "a", rating: 3, reviewedAt: T0 + 60000, elapsedDays: 7 },
        ]);
        expect(rows[1].elapsedDays).toBe(7);
    });

    it("recalled 口径：rating>1 记 1，rating=1 记 0", () => {
        const rows = buildTrainingRows([
            { cardID: "a", rating: 1, reviewedAt: T0 },
            { cardID: "b", rating: 2, reviewedAt: T0 },
            { cardID: "c", rating: 3, reviewedAt: T0 },
            { cardID: "d", rating: 4, reviewedAt: T0 },
        ]);
        expect(rows.map(r => r.recalled)).toEqual([0, 1, 1, 1]);
        expect(rows.map(r => r.rating)).toEqual([1, 2, 3, 4]);
    });

    it("同日复习（不足 1 天）：rating>1 走 w[17]/w[18] 短时分支，难度走均值回归", () => {
        const rows = buildTrainingRows([
            { cardID: "a", rating: 3, reviewedAt: T0 },
            { cardID: "a", rating: 3, reviewedAt: T0 + 60000 }, // 1 分钟后 = 同日
        ]);
        expect(rows[1].elapsedDays).toBeCloseTo(1 / 1440, 12);
        expect(rows[1].stability).toBeCloseTo(s0(3) * Math.exp(W[17] * (0 + W[18])), 12);
        expect(rows[1].difficulty).toBeCloseTo(W[7] * d0(4) + (1 - W[7]) * d0(3), 12);
    });
});

describe("evaluateWeights 指标", () => {
    it("几乎全记住的样本 → logLoss 低、accuracy 高、指标有限", () => {
        const reviews: FsrsReviewSample[] = [];
        for (let c = 0; c < 30; c++) {
            for (let i = 0; i < 6; i++) {
                reviews.push({ cardID: `c-${c}`, rating: 3, reviewedAt: T0 + c * 3600000 + i * DAY, elapsedDays: i === 0 ? 0 : 1 });
            }
        }
        const metrics = evaluateWeights(reviews, DEFAULT_FSRS_WEIGHTS);
        expect(metrics.samples).toBe(180);
        expect(Number.isFinite(metrics.logLoss)).toBe(true);
        expect(Number.isFinite(metrics.rmse)).toBe(true);
        expect(Number.isFinite(metrics.accuracy)).toBe(true);
        expect(metrics.logLoss).toBeLessThan(0.5);
        expect(metrics.accuracy).toBeGreaterThanOrEqual(0.95);
        expect(metrics.rmse).toBeLessThan(0.5);
    });

    it("全遗忘样本 → logLoss 显著更高，且指标仍有限", () => {
        const reviews: FsrsReviewSample[] = [];
        for (let c = 0; c < 40; c++) {
            for (let i = 0; i < 3; i++) {
                reviews.push({ cardID: `c-${c}`, rating: 1, reviewedAt: T0 + c * 3600000 + i * 5 * DAY, elapsedDays: i === 0 ? 0 : 5 });
            }
        }
        const forgotten = evaluateWeights(reviews, DEFAULT_FSRS_WEIGHTS);
        expect(forgotten.samples).toBe(120);
        expect(Number.isFinite(forgotten.logLoss)).toBe(true);
        expect(forgotten.logLoss).toBeGreaterThan(2);
        expect(forgotten.logLoss).toBeGreaterThan(0.5);
    });

    it("无样本时四项归零、samples=0，不产生 NaN", () => {
        expect(evaluateWeights([], DEFAULT_FSRS_WEIGHTS)).toEqual({ logLoss: 0, rmse: 0, accuracy: 0, samples: 0 });
    });
});

describe("fitFsrsWeights 有界坐标下降", () => {
    it("400+ 条合成复习：improved=true、logLoss 不升、19 维权重全部合法且落在边界内", () => {
        const reviews = syntheticReviews(20260105);
        expect(reviews.length).toBeGreaterThanOrEqual(400);
        // 起点故意偏离真值一整个首轮步长：坐标下降应把它走回来
        const start = DEFAULT_FSRS_WEIGHTS.slice();
        start[4] = start[4] + firstStep(4);
        start[8] = start[8] + firstStep(8);
        expect(validateFsrsWeights(start).ok).toBe(true);

        const result = fitFsrsWeights(reviews, { initialWeights: start });
        expect(result.improved).toBe(true);
        expect(result.after.logLoss).toBeLessThanOrEqual(result.before.logLoss);
        expect(result.before.samples).toBe(reviews.length);
        expect(result.after.samples).toBe(reviews.length);
        expect(result.validation.ok).toBe(true);
        expect(result.weights).toHaveLength(19);
        result.weights.forEach((value, index) => {
            const [min, max] = FSRS_WEIGHT_BOUNDS[index];
            expect(Number.isFinite(value)).toBe(true);
            expect(value).toBeGreaterThanOrEqual(min);
            expect(value).toBeLessThanOrEqual(max);
        });
        expect(result.rounds).toBeGreaterThanOrEqual(1);
        expect(result.rounds).toBeLessThanOrEqual(12);
        // after 与「用返回权重复算」完全一致
        expect(evaluateWeights(reviews, result.weights)).toEqual(result.after);
    });

    it("以官方默认权重为起点：拟合不会让 logLoss 变差，权重仍然全部合法", () => {
        const reviews = syntheticReviews(20260105);
        const result = fitFsrsWeights(reviews, { maxRounds: 2 });
        expect(result.validation.ok).toBe(true);
        expect(result.weights).toHaveLength(19);
        expect(result.after.logLoss).toBeLessThanOrEqual(result.before.logLoss);
        // 起点就是官方默认值，因此 before 必须等于用默认权重直接评估的成绩
        expect(result.before).toEqual(evaluateWeights(reviews, DEFAULT_FSRS_WEIGHTS));
    });

    it("确定性：同一输入两次拟合结果 toEqual", () => {
        const reviews = syntheticReviews(777);
        const start = DEFAULT_FSRS_WEIGHTS.slice();
        start[4] = start[4] + firstStep(4);
        const first = fitFsrsWeights(reviews, { initialWeights: start, maxRounds: 3 });
        const second = fitFsrsWeights(reviews, { initialWeights: start, maxRounds: 3 });
        expect(second).toEqual(first);
        expect(first.rounds).toBe(3);
    });

    it("样本不足（10 条）→ 抛出中文错误并说明至少需要多少条", () => {
        const reviews: FsrsReviewSample[] = [];
        for (let i = 0; i < 10; i++) {
            reviews.push({ cardID: "only", rating: 3, reviewedAt: T0 + i * DAY, elapsedDays: i === 0 ? 0 : 1 });
        }
        expect(() => fitFsrsWeights(reviews)).toThrow(/至少需要 200 条/);
        expect(() => fitFsrsWeights(reviews)).toThrow(/当前仅 10 条/);
        // minSamples 可下调：10 条时不再抛错，且仍返回合法权重
        const relaxed = fitFsrsWeights(reviews, { minSamples: 10, maxRounds: 1 });
        expect(relaxed.validation.ok).toBe(true);
    });

    it("signal.aborted 时提前返回当前最优，不抛错", () => {
        const reviews = syntheticReviews(4242);
        const result = fitFsrsWeights(reviews, { signal: { aborted: true } });
        expect(result.rounds).toBe(0);
        expect(result.improved).toBe(false);
        expect(result.weights).toHaveLength(19);
        expect(result.validation.ok).toBe(true);
        expect(result.after).toEqual(result.before);
    });

    it("maxRounds 硬上限 12：传 99 也只跑 12 轮", () => {
        const reviews = syntheticReviews(99, 40, 6);
        const result = fitFsrsWeights(reviews, { maxRounds: 99 });
        expect(result.rounds).toBeLessThanOrEqual(12);
        expect(result.validation.ok).toBe(true);
    });
});

describe("previewFsrsWeightWrite 写入预览", () => {
    const current: FsrsPresetSnapshot = { presetID: "preset-1", weights: DEFAULT_FSRS_WEIGHTS.slice(), revisionID: "rev-old" };

    it("与当前快照一致（含 1e-9 内微扰）→ action=skip，无变更维", () => {
        expect(previewFsrsWeightWrite(current, DEFAULT_FSRS_WEIGHTS, "preset-1")).toEqual({
            action: "skip",
            changedIndexes: [],
            diffs: [],
            signature: `preset-1|${DEFAULT_FSRS_WEIGHTS.map(v => v.toFixed(8)).join(",")}`,
        });
        const tiny = pad19({ 3: DEFAULT_FSRS_WEIGHTS[3] + 1e-10 });
        expect(previewFsrsWeightWrite(current, tiny, "preset-1").action).toBe("skip");
    });

    it("改动 2 维 → action=update，changedIndexes/diffs 精确，signature 每维 8 位小数", () => {
        const next = pad19({ 0: W[0] + 0.01, 5: W[5] + 0.001 });
        const preview = previewFsrsWeightWrite(current, next, "preset-1");
        expect(preview.action).toBe("update");
        expect(preview.changedIndexes).toEqual([0, 5]);
        expect(preview.diffs).toEqual([
            { index: 0, before: W[0], after: next[0] },
            { index: 5, before: W[5], after: next[5] },
        ]);
        expect(preview.signature).toBe(`preset-1|${next.map(v => v.toFixed(8)).join(",")}`);
        expect(preview.signature.startsWith("preset-1|")).toBe(true);
        expect(preview.signature.split("|")[1].split(",")).toHaveLength(19);
    });

    it("权重非法 → 直接抛错，不产出预览", () => {
        expect(() => previewFsrsWeightWrite(current, DEFAULT_FSRS_WEIGHTS.slice(0, 18), "preset-1")).toThrow(/非法/);
        expect(() => previewFsrsWeightWrite(current, pad19({ 0: -1 }), "preset-1")).toThrow(/越界|非法/);
    });

    it("current 缺失（空预设）→ action=update，19 维全部视为待写入", () => {
        const next = pad19({ 2: W[2] + 0.5 });
        const preview = previewFsrsWeightWrite(null, next, "preset-1");
        expect(preview.action).toBe("update");
        expect(preview.changedIndexes).toHaveLength(19);
        expect(preview.changedIndexes[0]).toBe(0);
        expect(preview.changedIndexes[18]).toBe(18);
        expect(preview.diffs).toHaveLength(19);
    });
});

describe("applyFsrsWeights 写入 / 幂等 / 回滚", () => {
    const snapshotOf = (): FsrsPresetSnapshot => ({
        presetID: "preset-1",
        weights: DEFAULT_FSRS_WEIGHTS.slice(),
        revisionID: "rev-old",
        name: "默认预设",
    });
    const nextWeights = (): number[] => pad19({ 0: W[0] + 0.01, 8: W[8] + 0.1 });

    it("权重与预设一致 → skipped，一次 writePreset 都不调（幂等）", async () => {
        const { io, writes } = makeIO(snapshotOf());
        const result = await applyFsrsWeights(io, {
            presetID: "preset-1",
            weights: DEFAULT_FSRS_WEIGHTS,
            newID: () => "op-1",
            now: () => 1767000000000,
        });
        expect(result).toEqual({ applied: false, skipped: true, rolledBack: false });
        expect(writes).toHaveLength(0);
    });

    it("正常写入：writePreset 调用 1 次，带 expectedRevisionID 与注入的 operationID/updatedAt", async () => {
        const { io, writes, reads } = makeIO(snapshotOf());
        const weights = nextWeights();
        const result = await applyFsrsWeights(io, {
            presetID: "preset-1",
            weights,
            newID: () => "op-42",
            now: () => 1767000000000,
        });
        expect(result.applied).toBe(true);
        expect(result.skipped).toBe(false);
        expect(result.rolledBack).toBe(false);
        expect(result.revisionID).toBe("rev-1");
        expect(result.previousWeights).toEqual(DEFAULT_FSRS_WEIGHTS);
        expect(writes).toHaveLength(1);
        expect(writes[0].presetID).toBe("preset-1");
        expect(writes[0].weights).toEqual(weights);
        expect(writes[0].expectedRevisionID).toBe("rev-old");
        expect(writes[0].operationID).toBe("op-42");
        expect(writes[0].updatedAt).toBe(1767000000000);
        expect(writes[0].name).toBe("默认预设");
        expect(reads).toHaveLength(1);
    });

    it("writePreset 抛错 → 回滚：第二次写入的是原权重，rolledBack=true", async () => {
        const { io, writes } = makeIO(snapshotOf(), { failFirstWrite: true });
        const result = await applyFsrsWeights(io, {
            presetID: "preset-1",
            weights: nextWeights(),
            newID: () => "op-7",
            now: () => 1767000000000,
        });
        expect(result.applied).toBe(false);
        expect(result.skipped).toBe(false);
        expect(result.rolledBack).toBe(true);
        expect(result.error).toContain("内核拒绝写入");
        expect(result.previousWeights).toEqual(DEFAULT_FSRS_WEIGHTS);
        expect(writes).toHaveLength(2);
        expect(writes[0].weights).toEqual(nextWeights());
        expect(writes[1].weights).toEqual(DEFAULT_FSRS_WEIGHTS);
        expect(writes[1].expectedRevisionID).toBe("rev-old");
        expect(writes[1].operationID).toBe("op-7-rollback");
    });

    it("verify 回读校验抛错 → 同样回滚到原权重", async () => {
        const { io, writes } = makeIO(snapshotOf());
        const result = await applyFsrsWeights(io, {
            presetID: "preset-1",
            weights: nextWeights(),
            newID: () => "op-9",
            now: () => 1767000000000,
            verify: () => {
                throw new Error("回读权重与预期不一致");
            },
        });
        expect(result.applied).toBe(false);
        expect(result.rolledBack).toBe(true);
        expect(result.error).toContain("回读权重与预期不一致");
        expect(writes).toHaveLength(2);
        expect(writes[1].weights).toEqual(DEFAULT_FSRS_WEIGHTS);
        expect(writes[1].operationID).toBe("op-9-rollback");
    });

    it("原预设无可回滚权重（readPreset 返 null）→ rolledBack=false，error 说明原因", async () => {
        const { io, writes } = makeIO(null);
        const result = await applyFsrsWeights(io, {
            presetID: "preset-1",
            weights: nextWeights(),
            newID: () => "op-11",
            now: () => 1767000000000,
            verify: () => {
                throw new Error("新预设回读为空");
            },
        });
        expect(result.applied).toBe(false);
        expect(result.rolledBack).toBe(false);
        expect(result.previousWeights).toBeUndefined();
        expect(result.error).toContain("原预设无可回滚权重");
        expect(writes).toHaveLength(1);
    });

    it("权重非法 → 抛出且 0 次写入、0 次读取", async () => {
        const { io, writes, reads } = makeIO(snapshotOf());
        await expect(
            applyFsrsWeights(io, { presetID: "preset-1", weights: DEFAULT_FSRS_WEIGHTS.slice(0, 18) }),
        ).rejects.toThrow(/非法/);
        await expect(applyFsrsWeights(io, { presetID: "preset-1", weights: pad19({ 0: 1e6 }) })).rejects.toThrow(/非法/);
        expect(writes).toHaveLength(0);
        expect(reads).toHaveLength(0);
    });

    it("读原预设失败 → 不写入任何值，applied=false", async () => {
        const writes: unknown[] = [];
        const io: FsrsPresetIO = {
            readPreset: async () => {
                throw new Error("内核 SQL 超时");
            },
            writePreset: async input => {
                writes.push(input);
                return { revisionID: "rev-x" };
            },
        };
        const result = await applyFsrsWeights(io, { presetID: "preset-1", weights: nextWeights() });
        expect(result.applied).toBe(false);
        expect(result.rolledBack).toBe(false);
        expect(result.error).toContain("读取原预设失败");
        expect(writes).toHaveLength(0);
    });
});

describe("WO-12 收口：内核预设 payload 白名单（6807 unknown field 回归）", () => {
    const snapshotOf = (): FsrsPresetSnapshot => ({
        presetID: "preset-1",
        weights: DEFAULT_FSRS_WEIGHTS.slice(),
        revisionID: "rev-old",
        name: "默认预设",
    });
    const nextWeights = (): number[] => pad19({ 0: W[0] + 0.01, 8: W[8] + 0.1 });

    it("buildSchedulerPresetPayload 剔除实体框架字段、保留业务字段、只留一个权重字段", () => {
        const built = buildSchedulerPresetPayload({
            id: "preset-1",
            entityID: "preset-1",
            entityType: "schedulerPreset",
            revisionID: "rev-old",
            createdAt: 1,
            updatedAt: 2,
            deleted: false,
            version: 1,
            name: "默认预设",
            requestRetention: 0.9,
            maximumInterval: 36500,
            weights: DEFAULT_FSRS_WEIGHTS.slice(),
        }, nextWeights());
        expect(built.weightKey).toBe("weights");
        // id 是内核 payload 的合法字段（实测可写），框架字段只剔实体信封字段
        expect(built.dropped).toEqual(["createdAt", "deleted", "entityID", "entityType", "revisionID", "updatedAt", "version"]);
        expect(Object.keys(built.payload).sort()).toEqual([
            "buryNewSiblings", "buryReviewSiblings", "id", "leechAction", "leechThreshold",
            "maximumInterval", "name", "newLimit", "requestRetention", "reviewLimit",
            "schedulerVersion", "weights",
        ]);
        expect(built.payload.weights).toEqual(nextWeights());
        expect(built.payload.id).toBe("preset-1");
    });

    it("真机 payload 用 parameters 存权重时：写回同一字段，且不再多塞一份 weights", () => {
        const built = buildSchedulerPresetPayload({ name: "自定义", parameters: DEFAULT_FSRS_WEIGHTS.slice(), weights: [] }, nextWeights());
        expect(built.weightKey).toBe("parameters");
        expect(built.payload.parameters).toEqual(nextWeights());
        expect(Object.prototype.hasOwnProperty.call(built.payload, "weights")).toBe(false);
    });

    it("extractUnknownFieldName 能解析内核三种错误写法，其它报错返回 null", () => {
        expect(extractUnknownFieldName(new Error('json: unknown field "createdAt"'))).toBe("createdAt");
        expect(extractUnknownFieldName(new Error("Unknown field 'updatedAt'"))).toBe("updatedAt");
        expect(extractUnknownFieldName(new Error("unknown field revisionID"))).toBe("revisionID");
        expect(extractUnknownFieldName(new Error("revisionID 冲突"))).toBeNull();
        expect(extractUnknownFieldName(null)).toBeNull();
    });

    it("内核拒「未知字段」→ 自适应剔除后重试成功，最终 payload 不含该字段", async () => {
        const writes: Array<Parameters<FsrsPresetIO["writePreset"]>[0]> = [];
        const io: FsrsPresetIO = {
            readPreset: async () => snapshotOf(),
            writePreset: async (input) => {
                writes.push(input);
                if (writes.length === 1) throw new Error('json: unknown field "requestRetention"');
                return { revisionID: "rev-1" };
            },
        };
        const result = await applyFsrsWeights(io, {
            presetID: "preset-1",
            weights: nextWeights(),
            basePayload: { name: "默认预设", requestRetention: 0.9, createdAt: 1 },
            newID: () => "op-1",
            now: () => 1767000000000,
        });
        expect(result.applied).toBe(true);
        expect(writes).toHaveLength(2);
        expect(Object.prototype.hasOwnProperty.call(writes[0].payload ?? {}, "requestRetention")).toBe(true);
        expect(Object.prototype.hasOwnProperty.call(writes[1].payload ?? {}, "requestRetention")).toBe(false);
        expect(Object.prototype.hasOwnProperty.call(writes[1].payload ?? {}, "createdAt")).toBe(false);
        expect(writes[1].payload?.name).toBe("默认预设");
        expect(writes[1].payload?.weights).toEqual(nextWeights());
    });

    it("未知字段剔不完（内核反复拒）→ 失败并回滚，回滚载荷同样不含框架字段", async () => {
        const writes: Array<Parameters<FsrsPresetIO["writePreset"]>[0]> = [];
        const io: FsrsPresetIO = {
            readPreset: async () => snapshotOf(),
            writePreset: async (input) => {
                writes.push(input);
                if (!String(input.operationID).endsWith("-rollback")) {
                    const keys = Object.keys(input.payload ?? {});
                    if (keys.includes("bogusFieldA")) throw new Error('json: unknown field "bogusFieldA"');
                    if (keys.includes("bogusFieldB")) throw new Error('json: unknown field "bogusFieldB"');
                }
                return { revisionID: `rev-${writes.length}` };
            },
        };
        const result = await applyFsrsWeights(io, {
            presetID: "preset-1",
            weights: nextWeights(),
            basePayload: { name: "默认预设", bogusFieldA: 1, bogusFieldB: 2, createdAt: 1 },
            maxFieldRetries: 1,
            newID: () => "op-5",
            now: () => 1767000000000,
        });
        expect(result.applied).toBe(false);
        expect(result.rolledBack).toBe(true);
        expect(result.error).toContain("bogusFieldB");
        expect(result.error).toContain("已剔除内核不接受的字段");
        const rollback = writes[writes.length - 1];
        expect(Object.prototype.hasOwnProperty.call(rollback.payload ?? {}, "createdAt")).toBe(false);
        expect(rollback.payload?.weights).toEqual(DEFAULT_FSRS_WEIGHTS);
    });

    it("不传 basePayload 时用内置完整默认业务字段集（内核 code 0 形状，不再是会被拒的最小集）", async () => {
        const writes: Array<Parameters<FsrsPresetIO["writePreset"]>[0]> = [];
        const io: FsrsPresetIO = {
            readPreset: async () => snapshotOf(),
            writePreset: async (input) => {
                writes.push(input);
                return { revisionID: "rev-1" };
            },
        };
        const result = await applyFsrsWeights(io, { presetID: "preset-1", weights: nextWeights() });
        expect(result.applied).toBe(true);
        const payload = writes[0].payload ?? {};
        expect(Object.keys(payload).sort()).toEqual([
            "buryNewSiblings", "buryReviewSiblings", "id", "leechAction", "leechThreshold",
            "maximumInterval", "name", "newLimit", "requestRetention", "reviewLimit",
            "schedulerVersion", "weights",
        ]);
        expect(payload.id).toBe("preset-1");
        expect(payload.requestRetention).toBe(0.9);
        expect(payload.maximumInterval).toBe(36500);
        expect(payload.newLimit).toBe(200);
        expect(payload.reviewLimit).toBe(500);
        expect(payload.leechAction).toBe("tag");
        expect(payload.leechThreshold).toBe(8);
        expect(payload.buryNewSiblings).toBe(true);
        expect(payload.buryReviewSiblings).toBe(true);
        expect(payload.schedulerVersion).toBe("go-fsrs-v3.3.1-fsrs6");
        expect(payload.weights).toEqual(nextWeights());
        expect(Object.prototype.hasOwnProperty.call(payload, "createdAt")).toBe(false);
        expect(Object.prototype.hasOwnProperty.call(payload, "updatedAt")).toBe(false);
        expect(Object.prototype.hasOwnProperty.call(payload, "revisionID")).toBe(false);
    });
});
