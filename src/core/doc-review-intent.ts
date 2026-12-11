/**
 * 文档温故入口的跨挂载意图。
 *
 * 复习页是懒加载分片：闪卡中心点击「待温故文档」时，`lv-start-doc-review`
 * 事件可能早于 review 的 onMount 监听器注册，一次性事件会丢失。这里用
 * 全局待处理意图兜底：已挂载的 review 直接消费事件；未挂载的 review
 * 在 onMount 时读取并补发一次加载。
 *
 * 注意：hub/review 是不同构建分片，模块级变量可能各有一份；因此状态放在
 * globalThis 上，保证跨分片可见。
 *
 * WO-09：意图同时携带「阅读断点续读目标」，让「继续上次阅读」在跨分片懒加载
 * 时也能落到正确位置（滚动比例 / PDF 页码 / 块锚点）；断点字段在读取侧二次清洗，
 * 损坏值直接丢弃（回退到从头读），绝不把坏值传进复习页。
 */
import type { ReadingPositionKind } from "./incremental-learning";

export interface DocReviewResume {
    kind?: ReadingPositionKind;
    scrollRatio?: number;
    page?: number;
    blockId?: string;
}

export interface DocReviewIntent {
    docId?: string;
    requestedAt: number;
    resume?: DocReviewResume;
}

const INTENT_TTL_MS = 30_000;
const GLOBAL_KEY = "__lvDocReviewIntent";
const RESUME_KINDS: readonly ReadingPositionKind[] = ["scroll", "pdf", "block"];

function sanitizeResume(raw: unknown): DocReviewResume | undefined {
    if (!raw || typeof raw !== "object") return undefined;
    const source = raw as DocReviewResume;
    const resume: DocReviewResume = {};
    const ratio = Number(source.scrollRatio);
    if (Number.isFinite(ratio) && ratio >= 0 && ratio <= 1) resume.scrollRatio = ratio;
    const page = Number(source.page);
    if (Number.isFinite(page) && Math.floor(page) >= 1) resume.page = Math.floor(page);
    const kind = source.kind;
    if (kind && RESUME_KINDS.includes(kind)) resume.kind = kind;
    const blockId = typeof source.blockId === "string" ? source.blockId.trim() : "";
    if (/^[0-9a-zA-Z-]{1,64}$/.test(blockId)) resume.blockId = blockId;
    // 只有 kind 没有位置等于没有断点，直接丢弃，避免复习页误以为可续读
    const hasPosition = resume.scrollRatio !== undefined || resume.page !== undefined || resume.blockId !== undefined;
    return hasPosition ? resume : undefined;
}

function readIntent(): DocReviewIntent | null {
    const value = (globalThis as Record<string, unknown>)[GLOBAL_KEY];
    if (!value || typeof value !== "object") return null;
    const intent = value as Partial<DocReviewIntent>;
    if (typeof intent.requestedAt !== "number") return null;
    const resume = sanitizeResume(intent.resume);
    return {
        ...(typeof intent.docId === "string" && intent.docId ? { docId: intent.docId } : {}),
        requestedAt: intent.requestedAt,
        ...(resume ? { resume } : {}),
    };
}

function writeIntent(intent: DocReviewIntent | null): void {
    (globalThis as Record<string, unknown>)[GLOBAL_KEY] = intent;
}

export function requestDocReview(docId?: string, resume?: DocReviewResume | null): void {
    const safeResume = sanitizeResume(resume);
    writeIntent({
        ...(docId ? { docId } : {}),
        requestedAt: Date.now(),
        ...(safeResume ? { resume: safeResume } : {}),
    });
}

export function consumeDocReviewIntent(now = Date.now()): DocReviewIntent | null {
    const intent = readIntent();
    writeIntent(null);
    if (!intent) return null;
    if (now - intent.requestedAt > INTENT_TTL_MS) return null;
    return intent;
}

export function clearDocReviewIntent(): void {
    writeIntent(null);
}
