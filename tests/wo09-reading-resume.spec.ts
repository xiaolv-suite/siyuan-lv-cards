import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
    emptyReadingPositions,
    getReadingPosition,
    normalizeReadingPositions,
    parseReadingPosition,
    removeReadingPosition,
    resolveReadingResume,
    saveReadingPosition,
} from "@/core/incremental-learning";
import {
    buildDocReadingResume,
    buildPdfResumeHref,
    describeDocReadingResume,
    detectDocReadingKind,
    isPdfReadingTarget,
} from "@/core/document-review";
import {
    clearDocReviewIntent,
    consumeDocReviewIntent,
    requestDocReview,
} from "@/core/doc-review-intent";

const T0 = 1_800_000_000_000;
const DOC = "20261211000000-doc0001";

describe("WO-09 阅读断点：滚动 / PDF 页码 / 块锚点", () => {
    it("保存后可原样恢复滚动位置", () => {
        const data = emptyReadingPositions();
        const saved = saveReadingPosition(data, { docId: DOC, scrollRatio: 0.4213 }, T0);
        expect(saved).toMatchObject({ docId: DOC, kind: "scroll", scrollRatio: 0.4213 });

        const resume = resolveReadingResume(getReadingPosition(data, DOC));
        expect(resume).toEqual({
            docId: DOC,
            mode: "scroll",
            kind: "scroll",
            scrollRatio: 0.4213,
            degraded: false,
        });
    });

    it("滚动比例越界时保存侧夹紧，读取侧仍可恢复", () => {
        const data = emptyReadingPositions();
        saveReadingPosition(data, { docId: DOC, scrollRatio: 9.9 }, T0);
        expect(data.positions[DOC].scrollRatio).toBe(1);
        saveReadingPosition(data, { docId: DOC, scrollRatio: -3 }, T0);
        expect(data.positions[DOC].scrollRatio).toBe(0);
    });

    it("PDF 页码断点保存并生成 #page 恢复地址", () => {
        const data = emptyReadingPositions();
        const saved = saveReadingPosition(data, { docId: DOC, kind: "pdf", page: 7, totalPages: 42, scrollRatio: 0.2 }, T0);
        expect(saved).toMatchObject({ kind: "pdf", page: 7, totalPages: 42 });

        const resume = buildDocReadingResume(
            { docId: DOC, hpath: "/assets/操作手册.pdf", title: "操作手册" },
            getReadingPosition(data, DOC),
        );
        expect(resume.kind).toBe("pdf-page");
        expect(resume.page).toBe(7);
        expect(resume.href).toBe("/assets/操作手册.pdf#page=7");
        expect(resume.degraded).toBe(false);
        expect(describeDocReadingResume(resume)).toBe("从第 7 页继续");
    });

    it("PDF 页码超过总页数时写入侧收敛，读回仍是合法断点", () => {
        const data = emptyReadingPositions();
        const saved = saveReadingPosition(data, { docId: DOC, kind: "pdf", page: 99, totalPages: 10, scrollRatio: 0 }, T0);
        expect(saved).toMatchObject({ page: 10, totalPages: 10 });
        const resume = resolveReadingResume(getReadingPosition(data, DOC));
        expect(resume).toMatchObject({ mode: "page", page: 10, degraded: false });
    });

    it("块锚点断点走 block 恢复；块 ID 非法时退化为滚动断点", () => {
        const data = emptyReadingPositions();
        saveReadingPosition(data, { docId: DOC, kind: "block", blockId: "20261211000000-abc1234", scrollRatio: 0.5 }, T0);
        const resume = buildDocReadingResume({ docId: DOC, hpath: "/笔记/长文" }, getReadingPosition(data, DOC));
        expect(resume.kind).toBe("block");
        expect(resume.blockId).toBe("20261211000000-abc1234");

        const data2 = emptyReadingPositions();
        const saved = saveReadingPosition(data2, { docId: DOC, kind: "block", blockId: "带 空格 的非法 id", scrollRatio: 0.3 }, T0);
        expect(saved!.kind).toBe("scroll");
        expect(saved!.blockId).toBeUndefined();
    });

    it("未读过的文档没有断点：回退开头并标记 missing", () => {
        const resume = resolveReadingResume(null);
        expect(resume).toMatchObject({ mode: "start", degraded: true, reason: "missing", scrollRatio: 0 });
        expect(describeDocReadingResume(buildDocReadingResume({ docId: DOC }, null))).toBe("断点不可用，已回到开头");
    });

    it("损坏断点安全回退到开头，不抛错也不误读", () => {
        const corruptCases: unknown[] = [
            "not-an-object",
            42,
            { docId: "", kind: "scroll", scrollRatio: 0.5 },
            { docId: DOC, kind: "unknown-kind", scrollRatio: 0.5 },
            { docId: DOC, kind: "scroll", scrollRatio: "half" },
            { docId: DOC, kind: "scroll", scrollRatio: 2 },
            { docId: DOC, kind: "scroll", scrollRatio: -0.1 },
            { docId: DOC, kind: "pdf", scrollRatio: 0.1 },
            { docId: DOC, kind: "pdf", scrollRatio: 0.1, page: 12, totalPages: 10 },
            { docId: DOC, kind: "block", scrollRatio: 0.1, blockId: "非法 id" },
        ];
        for (const corrupt of corruptCases) {
            const parsed = parseReadingPosition(corrupt);
            expect(parsed.ok).toBe(false);
            if (!parsed.ok) expect(parsed.reason).toBe("corrupt");

            const resume = resolveReadingResume(corrupt);
            expect(resume.mode).toBe("start");
            expect(resume.scrollRatio).toBe(0);
            expect(resume.degraded).toBe(true);
            expect(resume.reason).toBe("corrupt");
        }
    });

    it("损坏断点文件整体清洗：只保留合法条目，其它键不影响", () => {
        const normalized = normalizeReadingPositions({
            version: 1,
            positions: {
                [DOC]: { docId: DOC, kind: "scroll", scrollRatio: 0.25, updatedAt: T0 },
                broken: { docId: "broken", kind: "scroll", scrollRatio: 5 },
                pdf: { docId: "pdf-doc", kind: "pdf", page: 3, scrollRatio: 0, updatedAt: T0 },
            },
        });
        expect(Object.keys(normalized.positions).sort()).toEqual([DOC, "pdf-doc"].sort());
        expect(getReadingPosition(normalized, "broken")).toBeNull();
        expect(removeReadingPosition(normalized, DOC)).toBe(true);
        expect(removeReadingPosition(normalized, DOC)).toBe(false);
    });
});

describe("WO-09 文档温故恢复目标与跨挂载意图", () => {
    it("识别 PDF 目标并替换已有页码片段", () => {
        expect(isPdfReadingTarget("/assets/a.pdf")).toBe(true);
        expect(isPdfReadingTarget("/assets/a.PDF?t=1")).toBe(true);
        expect(isPdfReadingTarget("/笔记/长文")).toBe(false);
        expect(detectDocReadingKind("/assets/a.pdf")).toBe("pdf");
        expect(buildPdfResumeHref("/assets/a.pdf?t=1#page=2", 5)).toBe("/assets/a.pdf?t=1#page=5");
        expect(buildPdfResumeHref("", 3)).toBe("");
    });

    it("PDF 断点缺失时从第 1 页开始并说明原因", () => {
        const resume = buildDocReadingResume({ docId: DOC, hpath: "/assets/scan.pdf" }, null);
        expect(resume.kind).toBe("pdf-page");
        expect(resume.page).toBe(1);
        expect(resume.href).toBe("/assets/scan.pdf#page=1");
        expect(resume.degraded).toBe(true);
        expect(resume.reason).toBe("missing");
        expect(describeDocReadingResume(resume)).toBe("断点不可用，已从第 1 页开始");
    });

    it("显式传入 pdfSrc 时优先用它拼恢复地址", () => {
        const data = emptyReadingPositions();
        saveReadingPosition(data, { docId: DOC, kind: "pdf", page: 4, scrollRatio: 0 }, T0);
        const resume = buildDocReadingResume(
            { docId: DOC, hpath: "/笔记/引用" },
            getReadingPosition(data, DOC),
            { pdfSrc: "assets/book.pdf" },
        );
        expect(resume.href).toBe("assets/book.pdf#page=4");
    });

    it("温故意图携带续读位置，并在跨分片读取时清洗坏值", () => {
        clearDocReviewIntent();
        requestDocReview(DOC, { kind: "scroll", scrollRatio: 0.66, page: 12 });
        const intent = consumeDocReviewIntent();
        expect(intent?.docId).toBe(DOC);
        expect(intent?.resume).toEqual({ kind: "scroll", scrollRatio: 0.66, page: 12 });
        expect(consumeDocReviewIntent()).toBeNull();
    });

    it("意图里的非法断点值被丢弃（不会把坏位置传进复习页）", () => {
        clearDocReviewIntent();
        requestDocReview(DOC, { kind: "scroll", scrollRatio: 8, page: 0, blockId: "非法 id" });
        const intent = consumeDocReviewIntent();
        expect(intent?.docId).toBe(DOC);
        expect(intent?.resume).toBeUndefined();
    });

    describe("意图过期", () => {
        beforeEach(() => {
            clearDocReviewIntent();
            vi.useFakeTimers();
            vi.setSystemTime(new Date("2026-12-11T00:00:00Z"));
        });
        afterEach(() => {
            clearDocReviewIntent();
            vi.useRealTimers();
        });

        it("30 秒内的续读意图仍有效，超时后连同位置一起作废", () => {
            requestDocReview(DOC, { scrollRatio: 0.5 });
            expect(consumeDocReviewIntent(Date.now() + 29_999)?.resume).toEqual({ scrollRatio: 0.5 });

            requestDocReview(DOC, { scrollRatio: 0.5 });
            expect(consumeDocReviewIntent(Date.now() + 30_001)).toBeNull();
        });
    });
});
