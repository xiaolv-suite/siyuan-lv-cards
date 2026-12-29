import vm from "node:vm";
import { describe, expect, it } from "vitest";
import {
    DEFAULT_FSRS_WEIGHTS,
    createFsrsOptimizerWorkerSource,
    fitFsrsWeights,
    fitFsrsWeightsAsync,
    fitFsrsWeightsSliced,
    type FsrsReviewSample,
    type FsrsWorkerLike,
} from "@/core/fsrs-optimizer";

const DAY = 86_400_000;
const T0 = Date.UTC(2026, 0, 5, 9, 0, 0);

function lcg(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        return state / 4294967296;
    };
}

function makeSyntheticSamples(seed: number, cards = 50, perCard = 6): FsrsReviewSample[] {
    const rand = lcg(seed);
    const out: FsrsReviewSample[] = [];
    for (let c = 0; c < cards; c++) {
        let ts = T0 + c * 3_600_000;
        for (let i = 0; i < perCard; i++) {
            const gap = i === 0 ? 0 : 1 + Math.floor(rand() * 8);
            ts += gap * DAY;
            const r = rand();
            const rating = i === 0 ? 3 : (r < 0.22 ? 1 : r < 0.35 ? 2 : r < 0.85 ? 3 : 4);
            out.push({ cardID: `c-${c}`, rating, reviewedAt: ts, elapsedDays: gap });
        }
    }
    return out;
}

/**
 * 在隔离 vm 沙箱里真正执行 Worker 脚本源码（无外层闭包、零宿主泄漏），
 * 真实验证 `createFsrsOptimizerWorkerSource()` 的自包含性与消息协议。
 */
function createVmBackedWorker(source: string): { worker: FsrsWorkerLike; terminated: () => boolean } {
    let isTerminated = false;
    const sandboxSelf: {
        onmessage: ((ev: { data: unknown }) => void) | null;
        postMessage: (data: unknown) => void;
    } = {
        onmessage: null,
        postMessage: (data: unknown) => {
            if (isTerminated) return;
            queueMicrotask(() => {
                if (!isTerminated) worker.onmessage?.({ data });
            });
        },
    };
    const context = vm.createContext({
        self: sandboxSelf,
        Math,
        Number,
        Array,
        Object,
        String,
        Boolean,
        Error,
    });
    vm.runInContext(source, context);

    const worker: FsrsWorkerLike = {
        onmessage: null,
        onerror: null,
        postMessage(message: unknown) {
            if (isTerminated) return;
            setTimeout(() => {
                if (isTerminated) return;
                sandboxSelf.onmessage?.({ data: structuredClone(message) });
            }, 0);
        },
        terminate() {
            isTerminated = true;
        },
    };
    return { worker, terminated: () => isTerminated };
}

describe("T-W3-05 · FSRS 优化器 Worker 卸载与 <16ms 时间片安全回退", () => {
    it("Worker 脚本在隔离沙箱独立运行，结果与同步 fitFsrsWeights 逐字段一致且自动回收 terminate", async () => {
        const samples = makeSyntheticSamples(42, 45, 6);
        const syncResult = fitFsrsWeights(samples, { maxRounds: 4 });

        let terminatedCheck: (() => boolean) | null = null;
        const progressRounds: number[] = [];
        const workerResult = await fitFsrsWeightsAsync(samples, {
            maxRounds: 4,
            workerFactory: (_url, source) => {
                expect(source).toBe(createFsrsOptimizerWorkerSource());
                const created = createVmBackedWorker(source);
                terminatedCheck = created.terminated;
                return created.worker;
            },
            onProgress: (p) => progressRounds.push(p.round),
        });

        expect(workerResult.executionMode).toBe("worker");
        expect(terminatedCheck?.()).toBe(true);
        expect(progressRounds).toEqual([1, 2, 3, 4]);
        expect(workerResult.weights).toEqual(syncResult.weights);
        expect(workerResult.before).toEqual(syncResult.before);
        expect(workerResult.after).toEqual(syncResult.after);
        expect(workerResult.rounds).toEqual(syncResult.rounds);
        expect(workerResult.improved).toEqual(syncResult.improved);
        expect(workerResult.validation).toEqual(syncResult.validation);
    });

    it("无 Worker 环境与 CSP 构造异常均安全回退至时间片拟合，结果与同步口径完全一致", async () => {
        const samples = makeSyntheticSamples(99, 45, 6);
        const syncResult = fitFsrsWeights(samples, { maxRounds: 3 });

        // 1) preferWorker=false（等价无 Worker 环境）
        const noWorkerResult = await fitFsrsWeightsAsync(samples, {
            maxRounds: 3,
            preferWorker: false,
        });
        expect(noWorkerResult.executionMode).toBe("main-sliced");
        expect(noWorkerResult.weights).toEqual(syncResult.weights);
        expect(noWorkerResult.after).toEqual(syncResult.after);

        // 2) Worker 构造被 CSP 阻断抛错 → 自动无感降级
        const cspFallback = await fitFsrsWeightsAsync(samples, {
            maxRounds: 3,
            workerFactory: () => {
                throw new Error("SecurityError: Blocked blob worker by CSP");
            },
        });
        expect(cspFallback.executionMode).toBe("main-sliced");
        expect(cspFallback.weights).toEqual(syncResult.weights);
        expect(cspFallback.after).toEqual(syncResult.after);
    });

    it("时间片回退在大样本下严格让出事件循环，单步主线程阻塞 < 16ms", async () => {
        const largeSamples = makeSyntheticSamples(2026, 200, 8); // 1600 条复习样本
        let yieldCount = 0;
        let maxSingleSliceMs = 0;
        let sliceStartedAt = performance.now();

        const res = await fitFsrsWeightsSliced(largeSamples, {
            maxRounds: 2,
            stepBudgetMs: 6,
            yieldFn: async () => {
                const elapsed = performance.now() - sliceStartedAt;
                if (elapsed > maxSingleSliceMs) maxSingleSliceMs = elapsed;
                yieldCount += 1;
                await new Promise<void>((resolve) => setTimeout(resolve, 0));
                sliceStartedAt = performance.now();
            },
        });
        const finalSlice = performance.now() - sliceStartedAt;
        if (finalSlice > maxSingleSliceMs) maxSingleSliceMs = finalSlice;

        expect(res.executionMode).toBe("main-sliced");
        expect(res.validation.ok).toBe(true);
        expect(yieldCount).toBeGreaterThan(0);
        // 严格验证主线程单步阻塞低于单帧预算（16ms）
        expect(maxSingleSliceMs).toBeLessThan(16);
    });

    it("AbortSignal 中断 Worker / 时间片拟合时立刻收尾且返回合法权重，不抛错", async () => {
        const samples = makeSyntheticSamples(7, 45, 6);
        const controller = new AbortController();
        controller.abort();
        const aborted = await fitFsrsWeightsAsync(samples, {
            maxRounds: 6,
            signal: controller.signal,
        });
        expect(aborted.rounds).toBe(0);
        expect(aborted.weights).toEqual(DEFAULT_FSRS_WEIGHTS);
        expect(aborted.validation.ok).toBe(true);

        // 样本不足依然诚实报错
        await expect(fitFsrsWeightsAsync(samples.slice(0, 10), { minSamples: 200 })).rejects.toThrow(/样本不足/);
    });
});
