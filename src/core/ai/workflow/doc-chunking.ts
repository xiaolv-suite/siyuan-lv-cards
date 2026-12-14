/**
 * WO-08 ① 长文档按标题自动分块 + 分块请求上限 + 进度 + 失败续跑（纯逻辑，node 可单测）。
 *
 * 为什么必须分块：3.9 制卡提示词有上下文预算，长文档一次性发送会被 `needsBatching` 拦下
 * （用户只收到「材料过长」）。过去没有替代路径，只能让用户手动剪材料。本模块提供：
 *
 *  1) 按标题切分（默认 1–3 级标题），小段落合并、超大段按段落/硬边界再切，块数有上限；
 *  2) 可持久化的分块作业（`ChunkJob`）：逐块 pending → running → done/failed，
 *     进度可算、失败可单块重试，续跑只请求 pending/failed 的块；
 *  3) 卡片内容键去重：已建过的卡（`job.cardKeys`）在续跑时被跳过，**同一内容绝不重复建卡**；
 *  4) 超上限时如实标记 `truncated`/`droppedChars`，由 UI 告知用户（不静默截断）。
 *
 * 边界：不联网、不写库、不 import siyuan；请求由调用方逐块发起（`native-commit` / 向导）。
 */

import { fnv1a } from "./provenance";

export const CHUNK_SCHEMA = 1 as const;

export const CHUNK_LIMITS = {
    /** 单块材料上限（字符）——约为提示词保守预算的 1/4，留足系统提示与输出空间 */
    maxCharsPerChunk: 6000,
    /** 一次作业最多请求多少块（防长文档把预算/耐心耗尽） */
    maxChunks: 12,
    /** 低于该长度的相邻小节合并进同一块，避免「一句话一块」的请求风暴 */
    minCharsPerChunk: 400,
    /** 默认按 1–3 级标题切分；更深标题只作为块内结构 */
    maxHeadingLevel: 3,
} as const;

export interface DocumentChunk {
    index: number;
    /** 稳定块键（标题路径 + 内容指纹）：同一文档重复规划得到同样的 key，续跑不漂移 */
    key: string;
    /** 块标题（取该块首个标题，无标题为空串） */
    title: string;
    /** 标题路径（祖先标题链，供 UI 显示「在文档的哪一节」） */
    headingPath: string[];
    text: string;
    charCount: number;
}

export interface ChunkPlan {
    chunks: DocumentChunk[];
    totalChars: number;
    /** 超上限被丢弃的字符数（0=完整覆盖） */
    droppedChars: number;
    /** 是否因 maxChunks 上限未覆盖全文 */
    truncated: boolean;
    warnings: string[];
}

export interface ChunkPlanOptions {
    maxCharsPerChunk?: number;
    maxChunks?: number;
    minCharsPerChunk?: number;
    maxHeadingLevel?: number;
}

interface Section {
    title: string;
    level: number;
    headingPath: string[];
    lines: string[];
}

const HEADING_RE = /^(#{1,6})\s+(.*)$/;

function normalizeMarkdown(markdown: string): string {
    return String(markdown ?? "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

/** 按标题切小节；前言（首个标题之前）作为 level 0 小节 */
export function splitMarkdownSections(markdown: string, maxHeadingLevel: number = CHUNK_LIMITS.maxHeadingLevel): Section[] {
    const lines = normalizeMarkdown(markdown).split("\n");
    const sections: Section[] = [];
    const stack: { level: number; title: string }[] = [];
    let current: Section = { title: "", level: 0, headingPath: [], lines: [] };
    const flush = () => {
        if (current.lines.some(line => line.trim()) || current.title) sections.push(current);
    };
    for (const line of lines) {
        const matched = HEADING_RE.exec(line);
        if (matched && matched[1].length <= maxHeadingLevel) {
            const level = matched[1].length;
            flush();
            while (stack.length > 0 && stack[stack.length - 1].level >= level) stack.pop();
            const headingPath = stack.map(item => item.title);
            stack.push({ level, title: matched[2].trim() });
            current = { title: matched[2].trim(), level, headingPath, lines: [line] };
            continue;
        }
        // 更深层标题不是分块边界：保留在块内作为结构
        current.lines.push(line);
    }
    flush();
    return sections;
}

function sectionText(section: Section): string {
    return section.lines.join("\n").trim();
}

/** 把超长文本按段落（空行）再切；单段仍超长时按句末标点/硬边界切 */
function splitOversizeText(text: string, maxChars: number): string[] {
    const trimmed = text.trim();
    if (trimmed.length <= maxChars) return [trimmed];
    const paragraphs = trimmed.split(/\n{2,}/).map(part => part.trim()).filter(Boolean);
    const parts: string[] = [];
    let buffer = "";
    const pushBuffer = () => {
        if (buffer.trim()) parts.push(buffer.trim());
        buffer = "";
    };
    for (const paragraph of paragraphs) {
        if (paragraph.length > maxChars) {
            pushBuffer();
            let rest = paragraph;
            while (rest.length > maxChars) {
                // 优先在句末/换行处断开，实在找不到就硬切（保证每块不超上限）
                const window = rest.slice(0, maxChars);
                const cut = Math.max(window.lastIndexOf("\n"), window.lastIndexOf("。"), window.lastIndexOf("；"), window.lastIndexOf(". "));
                const size = cut > maxChars * 0.5 ? cut + 1 : maxChars;
                parts.push(rest.slice(0, size).trim());
                rest = rest.slice(size);
            }
            if (rest.trim()) parts.push(rest.trim());
            continue;
        }
        if (buffer.length + paragraph.length + 2 > maxChars) pushBuffer();
        buffer = buffer ? `${buffer}\n\n${paragraph}` : paragraph;
    }
    pushBuffer();
    return parts.filter(Boolean);
}

/**
 * 规划分块。纯函数、确定性：同一输入（含同一组选项）永远得到同样的块序列与 key。
 */
export function planDocumentChunks(markdown: string, options: ChunkPlanOptions = {}): ChunkPlan {
    const maxChars = Math.max(500, Math.floor(options.maxCharsPerChunk ?? CHUNK_LIMITS.maxCharsPerChunk));
    const maxChunks = Math.max(1, Math.floor(options.maxChunks ?? CHUNK_LIMITS.maxChunks));
    const minChars = Math.max(0, Math.floor(options.minCharsPerChunk ?? CHUNK_LIMITS.minCharsPerChunk));
    const maxHeadingLevel = Math.max(1, Math.min(6, Math.floor(options.maxHeadingLevel ?? CHUNK_LIMITS.maxHeadingLevel)));
    const source = normalizeMarkdown(markdown);
    const warnings: string[] = [];
    const sections = splitMarkdownSections(source, maxHeadingLevel);

    // 1) 小节 → 文本块（相邻小段落合并到 minChars，但单块不超 maxChars）
    interface RawChunk { title: string; headingPath: string[]; text: string }
    const rawChunks: RawChunk[] = [];
    let pending: RawChunk | null = null;
    const flushPending = () => {
        if (pending && pending.text.trim()) rawChunks.push(pending);
        pending = null;
    };
    for (const section of sections) {
        const text = sectionText(section);
        if (!text) continue;
        if (text.length > maxChars) {
            flushPending();
            const parts = splitOversizeText(text, maxChars);
            parts.forEach((part, partIndex) => {
                rawChunks.push({
                    title: partIndex === 0 ? section.title : `${section.title || "正文"}（续 ${partIndex + 1}）`,
                    headingPath: section.headingPath,
                    text: part,
                });
            });
            continue;
        }
        if (!pending) {
            pending = { title: section.title, headingPath: section.headingPath, text };
            continue;
        }
        const merged = `${pending.text}\n\n${text}`;
        if (pending.text.length < minChars && merged.length <= maxChars) {
            pending = { ...pending, text: merged };
        } else {
            flushPending();
            pending = { title: section.title, headingPath: section.headingPath, text };
        }
    }
    flushPending();

    // 2) 上限与丢弃统计（如实告知，不静默）
    const kept = rawChunks.slice(0, maxChunks);
    const dropped = rawChunks.slice(maxChunks);
    const droppedChars = dropped.reduce((sum, chunk) => sum + chunk.text.length, 0);
    if (dropped.length > 0) {
        warnings.push(`文档共 ${rawChunks.length} 块，超出单次上限 ${maxChunks} 块：已规划前 ${maxChunks} 块，剩余 ${droppedChars} 字符未包含，可调大上限或分段生成。`);
    }

    let totalChars = 0;
    const chunks: DocumentChunk[] = kept.map((chunk, index) => {
        totalChars += chunk.text.length;
        return {
            index,
            key: `chunk:${fnv1a(`${chunk.headingPath.join(">")}|${chunk.title}|${chunk.text}`)}`,
            title: chunk.title,
            headingPath: [...chunk.headingPath],
            text: chunk.text,
            charCount: chunk.text.length,
        };
    });
    if (source.trim() && chunks.length === 0) {
        warnings.push("文档没有可切分的正文内容。");
    } else if (!source.trim()) {
        warnings.push("文档为空，没有可切分的正文。");
    }
    return {
        chunks,
        totalChars,
        droppedChars,
        truncated: dropped.length > 0,
        warnings,
    };
}

// ---------------------------------------------------------------------------
// 分块作业（可持久化、可续跑）
// ---------------------------------------------------------------------------

export type ChunkStatus = "pending" | "running" | "done" | "failed";

export interface ChunkJobChunk extends DocumentChunk {
    status: ChunkStatus;
    attempts: number;
    error?: string;
    /** 该块已成功入库的卡片内容键（续跑据此跳过重复卡） */
    cardKeys: string[];
    /** 该块已生成的草稿（续跑复用，不再重发该块请求；形状由调用方定义） */
    outputs?: unknown[];
}

export interface ChunkJob {
    schema: typeof CHUNK_SCHEMA;
    jobId: string;
    createdAt: number;
    updatedAt: number;
    /** 来源标签（UI 展示，不含正文） */
    sourceLabel: string;
    plan: { totalChars: number; droppedChars: number; truncated: boolean; warnings: string[] };
    chunks: ChunkJobChunk[];
    /** 全作业已建卡内容键（跨块去重的事实源） */
    cardKeys: string[];
    /** 已经发起过的请求数（每块一次，失败重试另计） */
    requests: number;
}

export interface ChunkProgress {
    total: number;
    done: number;
    failed: number;
    pending: number;
    running: number;
    percent: number;
    /** 是否全部块都已结束（done 或 failed） */
    finished: boolean;
    cardCount: number;
}

export function createChunkJob(plan: ChunkPlan, opts: { jobId: string; sourceLabel?: string; now?: number }): ChunkJob {
    const now = opts.now ?? Date.now();
    return {
        schema: CHUNK_SCHEMA,
        jobId: opts.jobId,
        createdAt: now,
        updatedAt: now,
        sourceLabel: opts.sourceLabel ?? "",
        plan: {
            totalChars: plan.totalChars,
            droppedChars: plan.droppedChars,
            truncated: plan.truncated,
            warnings: [...plan.warnings],
        },
        chunks: plan.chunks.map(chunk => ({ ...chunk, status: "pending" as ChunkStatus, attempts: 0, cardKeys: [] })),
        cardKeys: [],
        requests: 0,
    };
}

/** 下一个待请求的块（pending 优先；resume 时失败块已被重置为 pending） */
export function nextPendingChunk(job: ChunkJob): ChunkJobChunk | null {
    return job.chunks.find(chunk => chunk.status === "pending") ?? null;
}

export function markChunkRunning(job: ChunkJob, index: number, now = Date.now()): ChunkJob {
    return {
        ...job,
        updatedAt: now,
        requests: job.requests + 1,
        chunks: job.chunks.map(chunk => (chunk.index === index
            ? { ...chunk, status: "running", attempts: chunk.attempts + 1, error: undefined, outputs: undefined }
            : chunk)),
    };
}

/**
 * 标记某块完成，并把该块产出的卡片键并入作业总键。
 * 返回 `newCardKeys`：仅本次新增（已存在的不重复计入），供调用方据此决定真正要入库的卡。
 */
export function markChunkDone(
    job: ChunkJob,
    index: number,
    cardKeys: readonly string[],
    now = Date.now(),
    outputs?: readonly unknown[],
): { job: ChunkJob; newCardKeys: string[]; duplicateCardKeys: string[] } {
    const fresh: string[] = [];
    const duplicates: string[] = [];
    for (const key of cardKeys) {
        const clean = String(key ?? "").trim();
        if (!clean) continue;
        if (job.cardKeys.includes(clean)) duplicates.push(clean);
        else if (!fresh.includes(clean)) fresh.push(clean);
    }
    const next: ChunkJob = {
        ...job,
        updatedAt: now,
        cardKeys: [...job.cardKeys, ...fresh],
        chunks: job.chunks.map(chunk => (chunk.index === index
            ? {
                ...chunk,
                status: "done",
                error: undefined,
                cardKeys: [...chunk.cardKeys, ...fresh],
                ...(outputs ? { outputs: [...outputs] } : {}),
            }
            : chunk)),
    };
    return { job: next, newCardKeys: fresh, duplicateCardKeys: duplicates };
}

export function markChunkFailed(job: ChunkJob, index: number, error: string, now = Date.now()): ChunkJob {
    return {
        ...job,
        updatedAt: now,
        chunks: job.chunks.map(chunk => (chunk.index === index
            ? { ...chunk, status: "failed", error: String(error ?? "").slice(0, 400) }
            : chunk)),
    };
}

export function chunkJobProgress(job: ChunkJob): ChunkProgress {
    const total = job.chunks.length;
    const done = job.chunks.filter(chunk => chunk.status === "done").length;
    const failed = job.chunks.filter(chunk => chunk.status === "failed").length;
    const running = job.chunks.filter(chunk => chunk.status === "running").length;
    const pending = job.chunks.filter(chunk => chunk.status === "pending").length;
    return {
        total,
        done,
        failed,
        pending,
        running,
        percent: total === 0 ? 0 : Math.round(((done + failed) / total) * 100),
        finished: total > 0 && done + failed === total,
        cardCount: job.cardKeys.length,
    };
}

/** 续跑：把 failed（以及中断遗留的 running）重置为 pending；done 块永不重发 */
export function resumeChunkJob(job: ChunkJob, now = Date.now()): { job: ChunkJob; retryIndexes: number[] } {
    const retry: number[] = [];
    const chunks = job.chunks.map(chunk => {
        if (chunk.status === "failed" || chunk.status === "running") {
            retry.push(chunk.index);
            return { ...chunk, status: "pending" as ChunkStatus, error: undefined };
        }
        return chunk;
    });
    return { job: { ...job, chunks, updatedAt: now }, retryIndexes: retry };
}

/**
 * 存储层校正：任何结构不对的记录一律丢弃（宁可重新规划，也不拿坏状态去请求/写库）。
 */
export function normalizeChunkJob(raw: unknown): ChunkJob | null {
    const isObject = (value: unknown): value is Record<string, any> => Boolean(value && typeof value === "object" && !Array.isArray(value));
    if (!isObject(raw) || raw.schema !== CHUNK_SCHEMA) return null;
    if (typeof raw.jobId !== "string" || !raw.jobId.trim()) return null;
    if (!Array.isArray(raw.chunks) || raw.chunks.length === 0) return null;
    const seenIndexes = new Set<number>();
    const chunks: ChunkJobChunk[] = [];
    for (const candidate of raw.chunks) {
        if (!isObject(candidate)) return null;
        const index = Number(candidate.index);
        if (!Number.isInteger(index) || index < 0 || seenIndexes.has(index)) return null;
        if (typeof candidate.key !== "string" || !candidate.key) return null;
        if (typeof candidate.text !== "string" || !candidate.text.trim()) return null;
        const status = candidate.status;
        if (status !== "pending" && status !== "running" && status !== "done" && status !== "failed") return null;
        seenIndexes.add(index);
        chunks.push({
            index,
            key: candidate.key,
            title: String(candidate.title ?? ""),
            headingPath: Array.isArray(candidate.headingPath) ? candidate.headingPath.map(String) : [],
            text: candidate.text,
            charCount: Number(candidate.charCount) || candidate.text.length,
            status,
            attempts: Math.max(0, Math.floor(Number(candidate.attempts) || 0)),
            ...(typeof candidate.error === "string" ? { error: candidate.error } : {}),
            cardKeys: Array.isArray(candidate.cardKeys) ? candidate.cardKeys.map(String).filter(Boolean) : [],
            ...(Array.isArray(candidate.outputs) ? { outputs: candidate.outputs.filter(item => Boolean(item && typeof item === "object")) } : {}),
        });
    }
    const plan = isObject(raw.plan) ? raw.plan : {};
    return {
        schema: CHUNK_SCHEMA,
        jobId: raw.jobId,
        createdAt: Number(raw.createdAt) || 0,
        updatedAt: Number(raw.updatedAt) || 0,
        sourceLabel: String(raw.sourceLabel ?? ""),
        plan: {
            totalChars: Number(plan.totalChars) || 0,
            droppedChars: Number(plan.droppedChars) || 0,
            truncated: plan.truncated === true,
            warnings: Array.isArray(plan.warnings) ? plan.warnings.map(String) : [],
        },
        chunks: chunks.sort((a, b) => a.index - b.index),
        cardKeys: Array.isArray(raw.cardKeys) ? raw.cardKeys.map(String).filter(Boolean) : [],
        requests: Math.max(0, Math.floor(Number(raw.requests) || 0)),
    };
}

/** 分块作业存储（向导注入 localStorage；测试注入内存实现） */
export interface ChunkJobStore {
    load(): ChunkJob | null;
    save(job: ChunkJob): void;
    clear(): void;
}

export const CHUNK_JOB_STORAGE_KEY = "lv-ai-chunk-job-v1";

interface StorageLike {
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
    removeItem(key: string): void;
}

export function createLocalChunkJobStore(storageKey = CHUNK_JOB_STORAGE_KEY, storage?: StorageLike): ChunkJobStore {
    const resolve = (): StorageLike | null => {
        if (storage) return storage;
        try {
            return typeof localStorage !== "undefined" ? localStorage : null;
        } catch {
            return null;
        }
    };
    return {
        load(): ChunkJob | null {
            const store = resolve();
            if (!store) return null;
            try {
                const raw = store.getItem(storageKey);
                return raw ? normalizeChunkJob(JSON.parse(raw)) : null;
            } catch {
                return null;
            }
        },
        save(job: ChunkJob): void {
            const store = resolve();
            if (!store) return;
            try {
                store.setItem(storageKey, JSON.stringify(job));
            } catch {
                // 存储不可用/超配额：静默降级为内存态，续跑能力失效但当前生成不受影响
            }
        },
        clear(): void {
            const store = resolve();
            if (!store) return;
            try {
                store.removeItem(storageKey);
            } catch {
                // 同上
            }
        },
    };
}

/**
 * 分块作业逐块执行的驱动（生成器由调用方注入，便于单测与复用）。
 * - 只请求 pending 块；每块完成即回调 `onProgress`（UI 进度条）；
 * - 单块失败只标记 failed，不中断其余块（续跑时重试该块）；
 * - 终止失败（额度耗尽/认证/取消等）由 `shouldStop` 判定后立即停手，不再请求后续块；
 * - `maxRequests` 到顶即停手，剩余块保持 pending，供下一次续跑。
 */
export async function runChunkJob(
    job: ChunkJob,
    handlers: {
        generate: (chunk: ChunkJobChunk, job: ChunkJob) => Promise<{ cardKeys: readonly string[]; outputs?: readonly unknown[] }>;
        onProgress?: (job: ChunkJob, progress: ChunkProgress) => void;
        maxRequests?: number;
        signal?: AbortSignal;
        /** SK4：终止失败（重试无益）返回 true——标记该块失败后立即停手，绝不自动请求下一块 */
        shouldStop?: (error: unknown) => boolean;
    },
): Promise<{ job: ChunkJob; error?: string; stopped: "finished" | "max-requests" | "aborted" | "failed" }> {
    let current = job;
    let issued = 0;
    const maxRequests = Math.max(1, Math.floor(handlers.maxRequests ?? CHUNK_LIMITS.maxChunks));
    for (;;) {
        if (handlers.signal?.aborted) return { job: current, stopped: "aborted" };
        const chunk = nextPendingChunk(current);
        if (!chunk) return { job: current, stopped: "finished" };
        if (issued >= maxRequests) return { job: current, stopped: "max-requests" };
        current = markChunkRunning(current, chunk.index);
        handlers.onProgress?.(current, chunkJobProgress(current));
        issued += 1;
        try {
            const produced = await handlers.generate(chunk, current);
            const marked = markChunkDone(current, chunk.index, produced.cardKeys, Date.now(), produced.outputs);
            current = marked.job;
            handlers.onProgress?.(current, chunkJobProgress(current));
        } catch (e) {
            const message = e instanceof Error ? e.message : String(e ?? "unknown");
            current = markChunkFailed(current, chunk.index, message);
            handlers.onProgress?.(current, chunkJobProgress(current));
            if (handlers.signal?.aborted) return { job: current, stopped: "aborted" };
            // SK4：额度耗尽/认证/隐私等终止失败绝不能继续请求下一块（取消已在上面拦截）。
            if (handlers.shouldStop?.(e)) return { job: current, stopped: "failed", error: message };
        }
    }
}
