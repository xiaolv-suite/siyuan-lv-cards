import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { render, fireEvent, cleanup, waitFor } from "@testing-library/svelte";

import { buildUnmakeCardAttributes } from "@/core/card-actions";
import {
    parseOcclusion,
    serializeOcclusion,
    type OcclusionData,
} from "@/core/occlusion";
import * as occlusionMod from "@/core/occlusion";
import {
    parseDateString,
    parseDocReviewItem,
    buildDocReviewQuerySql,
} from "@/core/document-review";
import * as docReviewMod from "@/core/document-review";
import {
    normalizeFlashcardV2RatingCompleted,
    NativeEventDeduper,
} from "@/core/native-events";
import { SessionLifecycleService } from "@/bootstrap/session-lifecycle";
import ReviewOcclusionOverlay from "@/ui/review/ReviewOcclusionOverlay.svelte";

describe("v4.1 小驴闪卡 P1 全量清零 + 图片遮挡 2.0 (TDD)", () => {
    afterEach(() => {
        cleanup();
        vi.restoreAllMocks();
    });

    describe("1. buildUnmakeCardAttributes 全部 22 个属性置为 null 真删不留死键", () => {
        it("22 个属性键全为 null 且无空字符串残留", () => {
            const attrs = buildUnmakeCardAttributes();
            const entries = Object.entries(attrs);
            expect(entries).toHaveLength(22);
            for (const [k, v] of entries) {
                expect(v, `attr ${k} should be null`).toBeNull();
            }
            // P0：考试推送联动键必须一并清空，否则取消制卡后考试永远认为“已推送”
            expect(attrs["custom-exam-qid"]).toBeNull();
            expect(attrs["custom-exam-card-qid"]).toBeNull();
        });
    });

    describe("2. deck-manager.svelte 解散卡组弹窗防 XSS", () => {
        it("对 deck.name 转义或改走纯文本 lvConfirm，禁止裸字符串拼入 confirmDialog", () => {
            const src = readFileSync(resolve(import.meta.dirname, "../src/ui/deck-manager.svelte"), "utf8");
            expect(src).toMatch(/lvConfirm|escapeHtml/);
            expect(src).not.toMatch(/confirmDialog\(\{\s*title,\s*content,/);
        });
    });

    describe("3. review.svelte loadQueue 每次 await 后请求作用域守卫（requestScope / isCurrentQueue）", () => {
        it("V2 cram 全量兜底 queryCardsDualTrack 与 legacy 分页每次 await 后均有 !isCurrentQueue() 守卫", () => {
            const src = readFileSync(resolve(import.meta.dirname, "../src/ui/review.svelte"), "utf8");
            expect(src).toContain("asyncScopes.queue.isCurrent(queueToken)");
            const v2CramBlock = src.slice(src.indexOf("queryCardsDualTrack({"), src.indexOf("if ((cramActive || isCramMode) && v2State !== \"Active\")"));
            expect(v2CramBlock).toMatch(/if\s*\(\s*!isCurrentQueue\(\)\s*\)\s*return\s+false;/);

            const legacyCramBlock = src.slice(src.indexOf("if ((cramActive || isCramMode) && v2State !== \"Active\")"), src.indexOf("for (const c of cards)"));
            expect(legacyCramBlock).toMatch(/if\s*\(\s*!isCurrentQueue\(\)\s*\)\s*return\s+false;/);
        });
    });

    describe("4. card-operations.ts 禁止 removeRiffCards('', ids)", () => {
        it("源码与运行时绝不传空 deckID 给 removeRiffCards，改由 getRiffDecks 遍历安全移除", () => {
            const src = readFileSync(resolve(import.meta.dirname, "../src/core/card-operations.ts"), "utf8");
            expect(src).not.toContain('removeRiffCards("",');
            expect(src).toContain("getRiffDecks");
        });
    });

    describe("5. editor-qa-init.ts 替换裸 [data-node-id] 查询为 findActiveProtyleBlockElement + CSS.escape", () => {
        it("editor-qa-init.ts 不再包含裸 document.querySelector(`[data-node-id=\"...\"]`)", () => {
            const src = readFileSync(resolve(import.meta.dirname, "../src/bootstrap/editor-qa-init.ts"), "utf8");
            expect(src).not.toMatch(/document\.querySelector\(`\[data-node-id=/);
        });
    });

    describe("6. 同步核查：V2 operationID 去重防双计 & document-review 非法日期/closed 本重查", () => {
        it("6a. V2 Active 下 rate() 预注册 operationID，onV2RatingCompleted 命中同 operationID 时不双计 revlog", () => {
            const deduper = new NativeEventDeduper();
            expect(typeof (deduper as any).markSeen).toBe("function");
            expect(typeof (deduper as any).seenKeys).toBe("function");

            const ev = normalizeFlashcardV2RatingCompleted(
                {
                    cardID: "c-v2-1",
                    sourceID: "b-v2-1",
                    rating: "good",
                    operationID: "op-v2-123",
                    eventID: "evt-v2-456",
                    reviewMode: "normal",
                },
                undefined,
                1000,
            );
            expect(ev?.operationID).toBe("op-v2-123");

            const revlog = {
                entries: [] as any[],
                days: {},
                cards: {},
            };
            const plugin = {
                revlog,
                revlogMutationVersion: 0,
                persistedRevlogSnapshot: null,
                getRevlogBlockIndex: () => ({ lapsesMap: {}, blockLastTs: {} }),
                refreshDueBadge: vi.fn(),
                settings: {},
                eventBus: { emit: vi.fn() },
                scheduleRevlogSave: vi.fn(),
            };
            const svc = new SessionLifecycleService(plugin);
            expect(typeof (svc as any).markNativeEventHandled).toBe("function");

            // rate() 提交 V2 时预先记录 operationID 并写一次 revlog
            (svc as any).markNativeEventHandled(["op-v2-123"], "c-v2-1", 1000);
            svc.appendRevlog({
                cardID: "c-v2-1",
                deckID: "d-1",
                blockID: "b-v2-1",
                rating: 3,
                source: "plugin",
                operationID: "op-v2-123",
            } as any);
            expect(revlog.entries).toHaveLength(1);

            // 即使 5 秒后内核回推带不同 eventID 但同 operationID 的完成事件，也不得双计
            svc.onV2RatingCompleted(
                new CustomEvent("flashcard-review-rating-completed", {
                    detail: {
                        cardID: "c-v2-1",
                        sourceID: "b-v2-1",
                        rating: "good",
                        operationID: "op-v2-123",
                        eventID: "evt-v2-999",
                        reviewMode: "normal",
                        ts: 6000,
                    },
                }),
            );
            expect(revlog.entries).toHaveLength(1);
        });

        it("6b. document-review parseDateString 非法日期返回 null 且 parseDocReviewItem 视为立即到期；closed 笔记本支持解锁重查", async () => {
            expect(parseDateString("not-a-date")).toBeNull();
            expect(parseDateString("20260230")).toBeNull();
            expect(parseDateString("20261345")).toBeNull();

            const item = parseDocReviewItem(
                {
                    id: "doc-corrupt-date",
                    content: "坏日期测试文档",
                    hpath: "/测试",
                    ial: '{: custom-lv-note-review="true" custom-lv-note-last-review="bad-date" custom-lv-note-interval="10"}',
                },
                new Date(2026, 10, 30, 12, 0, 0),
            );
            expect(item.isDue).toBe(true);

            expect(typeof (docReviewMod as any).queryDocReviewRowsWithClosedFallback).toBe("function");
            let unlocked = false;
            const sqlQuery = vi.fn(async () =>
                unlocked
                    ? [{ id: "doc-in-closed-nb", content: "已解锁文档", hpath: "/归档", ial: '{: custom-lv-note-review="true"}' }]
                    : [],
            );
            const openNotebook = vi.fn(async (id: string) => {
                if (id === "nb-closed") unlocked = true;
            });
            const rows = await (docReviewMod as any).queryDocReviewRowsWithClosedFallback({
                sqlQuery,
                listAllNotebooks: async () => [
                    { id: "nb-open", name: "打开本", closed: false },
                    { id: "nb-closed", name: "关闭本", closed: true },
                ],
                openNotebook,
            });
            expect(openNotebook).toHaveBeenCalledWith("nb-closed");
            expect(rows).toHaveLength(1);
            expect(rows[0].id).toBe("doc-in-closed-nb");
        });
    });

    describe("7. 亮点「图片遮挡 2.0（Hide All, Guess One）」", () => {
        it("7a. 100% 向后兼容存量 v1 矩形数组，同时支持 v2 mode / group / label 往返解析", () => {
            // 存量 v1 原封不动解析
            const v1 = { v: 1 as const, rects: [{ x: 0.1, y: 0.2, w: 0.3, h: 0.2 }] };
            expect(parseOcclusion(serializeOcclusion(v1))).toEqual(v1);

            // v2 全遮猜一 + 分组 + label
            const v2 = {
                v: 2 as const,
                mode: "hide-all-guess-one" as const,
                activeGroup: 1,
                rects: [
                    { x: 0.1, y: 0.1, w: 0.2, h: 0.15, group: 1, label: "左心室" },
                    { x: 0.4, y: 0.1, w: 0.2, h: 0.15, group: 1, label: "左心室" },
                    { x: 0.2, y: 0.6, w: 0.3, h: 0.15, group: 2, label: "主动脉" },
                ],
            };
            const parsed = parseOcclusion(serializeOcclusion(v2));
            expect(parsed).toEqual(v2);
            expect((occlusionMod as any).resolveOcclusionMode(parsed)).toBe("hide-all-guess-one");
            expect((occlusionMod as any).getOcclusionTargetGroups(parsed)).toEqual([1, 2]);
        });

        it("7b. hide-all-guess-one 问题态所有框全遮防剧透，仅同组目标脉冲高亮，其余组别中性遮罩", () => {
            const v2Occl: OcclusionData = {
                v: 2,
                mode: "hide-all-guess-one",
                activeGroup: 1,
                rects: [
                    { x: 0.1, y: 0.1, w: 0.2, h: 0.15, group: 1, label: "左心室" },
                    { x: 0.4, y: 0.1, w: 0.2, h: 0.15, group: 1, label: "左心室" },
                    { x: 0.2, y: 0.6, w: 0.3, h: 0.15, group: 2, label: "主动脉" },
                ],
            };
            const { getByTestId } = render(ReviewOcclusionOverlay, {
                props: {
                    occl: v2Occl,
                    occlBox: { l: 0, t: 0, w: 400, h: 300 },
                    showAnswer: false,
                },
            });

            const r0 = getByTestId("review-occl-rect-0");
            const r1 = getByTestId("review-occl-rect-1");
            const r2 = getByTestId("review-occl-rect-2");

            // 全部遮罩防剧透（opacity = 1）
            expect(r0.getAttribute("opacity")).toBe("1");
            expect(r1.getAttribute("opacity")).toBe("1");
            expect(r2.getAttribute("opacity")).toBe("1");

            // 同组 1 的 r0、r1 均为 target 脉冲高亮；组 2 的 r2 为中性遮罩
            expect(r0.getAttribute("data-occl-role")).toBe("target");
            expect(r1.getAttribute("data-occl-role")).toBe("target");
            expect(r2.getAttribute("data-occl-role")).toBe("other");
            expect(r0.classList.contains("lv-occl-rect--target")).toBe(true);
            expect(r2.classList.contains("lv-occl-rect--neutral")).toBe(true);
        });

        it("7c. hide-one-guess-one 问题态仅遮当前考核组，其余组别保持透明不遮挡", () => {
            const v2HideOne: OcclusionData = {
                v: 2,
                mode: "hide-one-guess-one",
                activeGroup: 2,
                rects: [
                    { x: 0.1, y: 0.1, w: 0.2, h: 0.15, group: 1, label: "左心室" },
                    { x: 0.2, y: 0.6, w: 0.3, h: 0.15, group: 2, label: "主动脉" },
                ],
            };
            const { getByTestId } = render(ReviewOcclusionOverlay, {
                props: {
                    occl: v2HideOne,
                    occlBox: { l: 0, t: 0, w: 400, h: 300 },
                    showAnswer: false,
                },
            });

            const r0 = getByTestId("review-occl-rect-0");
            const r1 = getByTestId("review-occl-rect-1");
            expect(r0.getAttribute("opacity")).toBe("0");
            expect(r0.getAttribute("data-occl-role")).toBe("other-open");
            expect(r1.getAttribute("opacity")).toBe("1");
            expect(r1.getAttribute("data-occl-role")).toBe("target");
        });

        it("7d. 考核框支持直接打字自检回忆，揭晓态清晰区分当前考核项与其余项", async () => {
            const v2Occl: OcclusionData = {
                v: 2,
                mode: "hide-all-guess-one",
                activeGroup: 1,
                rects: [
                    { x: 0.1, y: 0.1, w: 0.2, h: 0.15, group: 1, label: "Aorta" },
                    { x: 0.2, y: 0.6, w: 0.3, h: 0.15, group: 2, label: "Vena Cava" },
                ],
            };
            const { getByTestId, rerender } = render(ReviewOcclusionOverlay, {
                props: {
                    occl: v2Occl,
                    occlBox: { l: 0, t: 0, w: 400, h: 300 },
                    showAnswer: false,
                },
            });

            const input = getByTestId("review-occl-type-input") as HTMLInputElement;
            await fireEvent.input(input, { target: { value: "aorta" } });
            await fireEvent.keyDown(input, { key: "Enter" });

            const feedback = getByTestId("review-occl-type-feedback");
            expect(feedback.getAttribute("data-matched")).toBe("true");

            // 揭晓态：目标组与其余组明确区分
            await rerender({
                occl: v2Occl,
                occlBox: { l: 0, t: 0, w: 400, h: 300 },
                showAnswer: true,
            });
            const r0 = getByTestId("review-occl-rect-0");
            const r1 = getByTestId("review-occl-rect-1");
            expect(r0.getAttribute("data-occl-role")).toBe("target");
            expect(r1.getAttribute("data-occl-role")).toBe("other");
            expect(r0.getAttribute("opacity")).toBe("0.12");
            expect(Number(r1.getAttribute("opacity"))).toBeLessThan(Number(r0.getAttribute("opacity")));
        });

        it("7e. occlusion-editor 与 review.svelte 接入 ResizeObserver 且全生态源码零 :has(", () => {
            const editorSrc = readFileSync(resolve(import.meta.dirname, "../src/ui/occlusion-editor.svelte"), "utf8");
            const overlaySrc = readFileSync(resolve(import.meta.dirname, "../src/ui/review/ReviewOcclusionOverlay.svelte"), "utf8");
            const reviewSrc = readFileSync(resolve(import.meta.dirname, "../src/ui/review.svelte"), "utf8");
            expect(editorSrc).toContain("ResizeObserver");
            expect(editorSrc).toContain("hide-all-guess-one");
            expect(editorSrc).toContain("hide-one-guess-one");
            expect(reviewSrc).toContain("ResizeObserver");
            expect(editorSrc).not.toContain(":has(");
            expect(overlaySrc).not.toContain(":has(");
        });
    });
});
