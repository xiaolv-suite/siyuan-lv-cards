import { describe, expect, it, vi } from "vitest";
import {
    CHUNK_JOB_STORAGE_KEY,
    CHUNK_LIMITS,
    chunkJobProgress,
    createChunkJob,
    createLocalChunkJobStore,
    markChunkDone,
    markChunkFailed,
    nextPendingChunk,
    normalizeChunkJob,
    planDocumentChunks,
    resumeChunkJob,
    runChunkJob,
    splitMarkdownSections,
    type ChunkJob,
} from "../src/core/ai/workflow/doc-chunking";

function makeJob(source: string, options: { maxCharsPerChunk?: number; maxChunks?: number } = {}) {
    const plan = planDocumentChunks(source, options);
    return { plan, job: createChunkJob(plan, { jobId: "chunk-test", sourceLabel: "doc:test" }) };
}

function memoryStorage() {
    const map = new Map<string, string>();
    return {
        getItem: (key: string) => map.get(key) ?? null,
        setItem: (key: string, value: string) => { map.set(key, value); },
        removeItem: (key: string) => { map.delete(key); },
        size: () => map.size,
    };
}

describe("WO-08 长文档分块：规划", () => {
    it("按 1–3 级标题切块并保留标题路径", () => {
        const doc = [
            "# 第一章",
            "引言内容。",
            "## 1.1 小节",
            "小节内容。",
            "### 1.1.1 更细",
            "更细内容。",
            "#### 只作块内结构",
            "四级标题内容。",
            "# 第二章",
            "第二章内容。",
        ].join("\n\n");
        const sections = splitMarkdownSections(doc);
        expect(sections.filter(section => section.title).map(section => section.title)).toEqual(["第一章", "1.1 小节", "1.1.1 更细", "第二章"]);
        const plan = planDocumentChunks(doc, { maxCharsPerChunk: 80, minCharsPerChunk: 10 });
        expect(plan.chunks.length).toBeGreaterThanOrEqual(3);
        expect(plan.droppedChars).toBe(0);
        expect(plan.truncated).toBe(false);
        expect(plan.chunks[0].headingPath.length).toBeGreaterThanOrEqual(0);
        expect(plan.chunks.every(chunk => chunk.text.trim().length > 0)).toBe(true);
        expect(plan.chunks.every(chunk => chunk.charCount === chunk.text.length)).toBe(true);
    });

    it("同一文档重复规划得到同样的块键（续跑不漂移）", () => {
        const doc = "# 甲\n内容甲\n# 乙\n内容乙\n# 丙\n内容丙";
        const first = planDocumentChunks(doc, { maxCharsPerChunk: 12, minCharsPerChunk: 0 });
        const second = planDocumentChunks(doc, { maxCharsPerChunk: 12, minCharsPerChunk: 0 });
        expect(first.chunks.map(chunk => chunk.key)).toEqual(second.chunks.map(chunk => chunk.key));
        expect(new Set(first.chunks.map(chunk => chunk.key)).size).toBe(first.chunks.length);
    });

    it("单块超上限时按段落续切，任何块都不超上限", () => {
        const longParagraph = "甲".repeat(1200);
        const doc = `# 长节\n${longParagraph}\n\n${longParagraph}\n\n${longParagraph}`;
        const plan = planDocumentChunks(doc, { maxCharsPerChunk: 500, minCharsPerChunk: 0, maxChunks: 20 });
        expect(plan.chunks.length).toBeGreaterThan(1);
        for (const chunk of plan.chunks) expect(chunk.charCount).toBeLessThanOrEqual(500);
        expect(plan.totalChars).toBeGreaterThan(3000);
    });

    it("超出块数上限时如实标记 truncated/droppedChars（不静默截断）", () => {
        const doc = Array.from({ length: 8 }, (_, i) => `# 第${i}节\n${"内容".repeat(80)}`).join("\n\n");
        const plan = planDocumentChunks(doc, { maxCharsPerChunk: 200, minCharsPerChunk: 0, maxChunks: 3 });
        expect(plan.chunks).toHaveLength(3);
        expect(plan.truncated).toBe(true);
        expect(plan.droppedChars).toBeGreaterThan(0);
        expect(plan.warnings.join("")).toContain("超出单次上限");
    });

    it("空文档不产出块并给出原因", () => {
        const plan = planDocumentChunks("   \n\n  ");
        expect(plan.chunks).toEqual([]);
        expect(plan.warnings.length).toBeGreaterThan(0);
    });
});

describe("WO-08 长文档分块：作业续跑", () => {
    it("逐块执行、进度可算、完成后不再有 pending", async () => {
        const { job } = makeJob("# 甲\n内容甲\n\n# 乙\n内容乙\n\n# 丙\n内容丙", { maxCharsPerChunk: 20, minCharsPerChunk: 0 });
        const requested: number[] = [];
        const progress: number[] = [];
        const result = await runChunkJob(job, {
            generate: async chunk => {
                requested.push(chunk.index);
                return { cardKeys: [`card:${chunk.index}`], outputs: [{ index: chunk.index }] };
            },
            onProgress: (_job, snapshot) => progress.push(snapshot.percent),
        });
        expect(result.stopped).toBe("finished");
        expect(requested).toEqual(job.chunks.map(chunk => chunk.index));
        expect(progress.length).toBeGreaterThan(0);
        const snapshot = chunkJobProgress(result.job);
        expect(snapshot.done).toBe(job.chunks.length);
        expect(snapshot.finished).toBe(true);
        expect(snapshot.cardCount).toBe(job.chunks.length);
    });

    it("失败块可续跑：只重发失败块，已完成块不重复请求", async () => {
        const { job } = makeJob("# 甲\n内容甲\n\n# 乙\n内容乙\n\n# 丙\n内容丙", { maxCharsPerChunk: 20, minCharsPerChunk: 0 });
        const requested: number[] = [];
        const first = await runChunkJob(job, {
            generate: async chunk => {
                requested.push(chunk.index);
                if (chunk.index === 1) throw new Error("网络中断");
                return { cardKeys: [`card:${chunk.index}`], outputs: [{ index: chunk.index }] };
            },
        });
        expect(first.stopped).toBe("finished");
        expect(requested).toEqual([0, 1, 2]);
        expect(chunkJobProgress(first.job).failed).toBe(1);
        expect(first.job.chunks[1].error).toContain("网络中断");

        const resumed = resumeChunkJob(first.job);
        expect(resumed.retryIndexes).toEqual([1]);
        const retried: number[] = [];
        const second = await runChunkJob(resumed.job, {
            generate: async chunk => {
                retried.push(chunk.index);
                return { cardKeys: [`card:${chunk.index}`], outputs: [{ index: chunk.index }] };
            },
        });
        expect(retried).toEqual([1]); // 完成块 0/2 未被重发
        expect(chunkJobProgress(second.job).failed).toBe(0);
        expect(second.job.chunks[0].attempts).toBe(1);
        expect(second.job.chunks[1].attempts).toBe(2);
    });

    it("中断遗留的 running 块在续跑时被重置为 pending", () => {
        const { job } = makeJob("# 甲\n甲\n# 乙\n乙", { maxCharsPerChunk: 10, minCharsPerChunk: 0 });
        const interrupted: ChunkJob = { ...job, chunks: job.chunks.map((chunk, index) => (index === 1 ? { ...chunk, status: "running" } : chunk)) };
        const resumed = resumeChunkJob(interrupted);
        expect(resumed.retryIndexes).toContain(1);
        expect(resumed.job.chunks[1].status).toBe("pending");
    });

    it("重复卡片键跨块去重：同一内容只记一次、不重复建卡", () => {
        const { job } = makeJob("# 甲\n甲\n# 乙\n乙", { maxCharsPerChunk: 10, minCharsPerChunk: 0 });
        const first = markChunkDone(job, 0, ["same", "a"]);
        expect(first.newCardKeys).toEqual(["same", "a"]);
        const second = markChunkDone(first.job, 1, ["same", "b"]);
        expect(second.newCardKeys).toEqual(["b"]);
        expect(second.duplicateCardKeys).toEqual(["same"]);
        expect(second.job.cardKeys).toEqual(["same", "a", "b"]);
    });

    it("最大请求次数到顶即停手，剩余块保持 pending 以便续跑", async () => {
        const { job } = makeJob("# 甲\n甲\n# 乙\n乙\n# 丙\n丙\n# 丁\n丁", { maxCharsPerChunk: 8, minCharsPerChunk: 0 });
        let calls = 0;
        const result = await runChunkJob(job, {
            maxRequests: 2,
            generate: async chunk => {
                calls += 1;
                return { cardKeys: [`c:${chunk.index}`] };
            },
        });
        expect(calls).toBe(2);
        expect(result.stopped).toBe("max-requests");
        expect(chunkJobProgress(result.job).pending).toBe(job.chunks.length - 2);
        expect(nextPendingChunk(result.job)).not.toBeNull();
    });

    it("取消信号立即停手，不再发新请求", async () => {
        const { job } = makeJob("# 甲\n甲\n# 乙\n乙\n# 丙\n丙", { maxCharsPerChunk: 8, minCharsPerChunk: 0 });
        const controller = new AbortController();
        let calls = 0;
        const result = await runChunkJob(job, {
            signal: controller.signal,
            generate: async chunk => {
                calls += 1;
                if (chunk.index === 0) controller.abort();
                return { cardKeys: [`c:${chunk.index}`] };
            },
        });
        expect(result.stopped).toBe("aborted");
        expect(calls).toBe(1);
        expect(markChunkFailed(job, 0, "x").chunks[0].status).toBe("failed");
    });

    it("作业存储：正常写读、坏 JSON 与坏结构一律丢弃", () => {
        const storage = memoryStorage();
        const store = createLocalChunkJobStore(CHUNK_JOB_STORAGE_KEY, storage);
        const { job } = makeJob("# 甲\n甲\n# 乙\n乙", { maxCharsPerChunk: 10, minCharsPerChunk: 0 });
        store.save(job);
        const loaded = store.load();
        expect(loaded?.jobId).toBe(job.jobId);
        expect(loaded?.chunks.map(chunk => chunk.key)).toEqual(job.chunks.map(chunk => chunk.key));
        storage.setItem(CHUNK_JOB_STORAGE_KEY, "{not-json");
        expect(store.load()).toBeNull();
        storage.setItem(CHUNK_JOB_STORAGE_KEY, JSON.stringify({ schema: 1, jobId: "x", chunks: [{ index: 0 }] }));
        expect(store.load()).toBeNull();
        store.clear();
        expect(storage.size()).toBe(0);
    });

    it("结构校正：未知 status / 空文本 / 重复下标都被拒绝", () => {
        const base = {
            schema: 1,
            jobId: "j",
            chunks: [{ index: 0, key: "k", text: "t", status: "pending" }],
        };
        expect(normalizeChunkJob(base)).not.toBeNull();
        expect(normalizeChunkJob({ ...base, chunks: [{ ...base.chunks[0], status: "weird" }] })).toBeNull();
        expect(normalizeChunkJob({ ...base, chunks: [{ ...base.chunks[0], text: "  " }] })).toBeNull();
        expect(normalizeChunkJob({ ...base, chunks: [base.chunks[0], base.chunks[0]] })).toBeNull();
        expect(normalizeChunkJob({ ...base, schema: 2 })).toBeNull();
    });

    it("上限常量与默认值一致（分块请求有上限）", () => {
        expect(CHUNK_LIMITS.maxChunks).toBeGreaterThan(0);
        expect(CHUNK_LIMITS.maxCharsPerChunk).toBeGreaterThan(CHUNK_LIMITS.minCharsPerChunk);
        const { job } = makeJob("# 甲\n甲", {});
        expect(job.chunks).toHaveLength(1);
        expect(chunkJobProgress(job)).toMatchObject({ total: 1, done: 0, pending: 1, finished: false });
    });
});
