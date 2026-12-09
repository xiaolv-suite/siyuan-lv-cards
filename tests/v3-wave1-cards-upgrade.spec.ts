import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import * as siyuanMod from "siyuan";
import { resolveV2Track } from "../src/api/v2-contract";
import { detectFlashcardV2, detectFlashcardV2Result, isV2EndpointMissing, resetV2DetectCache } from "../src/api/v2-detect";
import { RequestError } from "../src/libs/request";
import {
    loadDueQueueDualTrack,
    reviewCardDualTrack,
    undoReviewDualTrack,
    queryCardsDualTrack,
    setV2EditLaterSafe,
    summarizeV2OverviewDualTrack,
    openNativeV2ReviewTab,
} from "../src/api/v2-adapter";
import { enrollCardsDualTrack } from "../src/api/due-shared";
import { safeNodeContains } from "../src/libs/lv-notice-kit";
import { sanitizeTextForSpeech, speakAnswerText } from "../src/core/review-audio";
import { buildMemoryStatusSummary } from "../src/core/memory-status";
import { buildImportPreview } from "../src/core/anki-preview";
import { parseAnkiPackage } from "../src/core/anki-package";
import { buildAnki2DbBytes, buildApkg, nodeSqliteAdapter } from "./helpers/anki-fixture";
import { findDormantKnowledgeBlocks } from "../src/core/dormant-knowledge";
import { normalizeImportedLvCard, parseLvCardsPackage } from "../src/core/lvcards-package";
import { validateCardEntry } from "../src/core/card-entry-gate";
import { buildCardsBridge } from "../src/api/external-bridge";
import { createCardFromWrongQuestion, setupEcosystemIntegrations } from "../src/bootstrap/ecosystem-setup";
import { createDisposerRegistry } from "../src/core/disposer-registry";
import { defaultSettings } from "../src/core/settings";
import { emptyRevlog } from "../src/core/revlog";
import { createReviewHistorySnapshot, pushReviewHistory } from "../src/core/review-history";
import { buildImportExecutionPlan } from "../src/core/lvcards-diff-inspector";

describe("第三版 Wave 1 · 小驴闪卡核心强化与 v3.9 三轨兼容专项回归", () => {
    beforeEach(() => {
        resetV2DetectCache();
        vi.restoreAllMocks();
        document.body.innerHTML = "";
        localStorage.clear();
    });

    afterEach(() => {
        cleanup();
        resetV2DetectCache();
        vi.restoreAllMocks();
    });

    describe("1. 三轨探测与 3.8.12 零 V2 请求保障", () => {
        it("resolveV2Track 准确划分 Track A / B / C，404 探测一次后会话级熔断", async () => {
            expect(resolveV2Track(null)).toBe("track-a");
            expect(resolveV2Track("Legacy")).toBe("track-a");
            expect(resolveV2Track("Unknown")).toBe("track-a");
            expect(resolveV2Track("Preparing")).toBe("track-b");
            expect(resolveV2Track("LegacyDiverged")).toBe("track-b");
            expect(resolveV2Track("Active")).toBe("track-c");

            const postSpy = vi.spyOn(siyuanMod, "fetchSyncPost").mockRejectedValue({ status: 404, message: "HTTP 404" });
            const first = await detectFlashcardV2();
            expect(first).toBeNull();
            expect(isV2EndpointMissing()).toBe(true);
            expect(postSpy).toHaveBeenCalledTimes(1);

            // 未 force 时不再骚扰 3.8.12 内核
            const second = await detectFlashcardV2();
            expect(second).toBeNull();
            expect(postSpy).toHaveBeenCalledTimes(1);

            // force: true 允许手动重探
            postSpy.mockResolvedValueOnce({ code: 0, data: { state: "Active" } } as any);
            const forced = await detectFlashcardV2({ force: true });
            expect(forced?.state).toBe("Active");
            expect(isV2EndpointMissing()).toBe(false);
        });

        it("rc.1 后台加载超时标记 transient，不熔断、不误判 Legacy，可继续重试", async () => {
            const postSpy = vi.spyOn(siyuanMod, "fetchSyncPost")
                .mockRejectedValue(new RequestError("kernel timeout", "timeout"));

            const first = await detectFlashcardV2Result({ startup: true, attempts: 2, timeoutMs: 50 });
            expect(first.transient).toBe(true);
            expect(first.reason).toBe("timeout");
            expect(first.status).toBeNull();
            expect(isV2EndpointMissing()).toBe(false);
            expect(postSpy).toHaveBeenCalledTimes(2);

            postSpy.mockResolvedValueOnce({ code: 0, data: { state: "Active" } } as any);
            const retry = await detectFlashcardV2Result({ attempts: 1, timeoutMs: 50 });
            expect(retry.transient).toBe(false);
            expect(retry.status?.state).toBe("Active");
            expect(isV2EndpointMissing()).toBe(false);
        });

        it("Track A（3.8.12）入组与队列读取 0 次 /api/flashcard/* 调用；Track B 写保护拦截", async () => {
            const postSpy = vi.spyOn(siyuanMod, "fetchSyncPost");
            const legacyAdd = vi.fn().mockResolvedValue({});
            await enrollCardsDualTrack({
                v2State: null,
                deckID: "d-legacy",
                blockIDs: ["blk-1"],
                legacyAddFn: legacyAdd,
            });
            expect(legacyAdd).toHaveBeenCalledWith("d-legacy", ["blk-1"]);
            expect(postSpy.mock.calls.some(([u]) => String(u).startsWith("/api/flashcard/"))).toBe(false);

            await expect(enrollCardsDualTrack({
                v2State: "LegacyDiverged",
                deckID: "d-legacy",
                blockIDs: ["blk-1"],
                legacyAddFn: legacyAdd,
            })).rejects.toThrow(/LegacyDiverged/);

            await expect(enrollCardsDualTrack({
                v2State: "Preparing",
                deckID: "d-legacy",
                blockIDs: ["blk-1"],
                legacyAddFn: legacyAdd,
            })).rejects.toThrow(/Preparing/);
        });
    });

    describe("2. SiYuan v3.9.0-alpha.8 8 处协议错配修复契约", () => {
        it("startSession 传必填 sessionID + 非卡包 limit + reinforcement 枚举；reviewCard 传 buryUntil 与 eventID；undoReview 真撤销", async () => {
            const captured: Array<{ url: string; payload: any }> = [];
            vi.spyOn(siyuanMod, "fetchSyncPost").mockImplementation(async (url: string, payload?: any) => {
                captured.push({ url, payload });
                if (url === "/api/flashcard/startSession") {
                    return { code: 0, data: { session: { id: payload.sessionID } } } as any;
                }
                if (url === "/api/flashcard/getSessionQueue") {
                    return {
                        code: 0,
                        data: {
                            cards: [{
                                card: { id: "c-v2", sourceID: "b-v2" },
                                reviewState: { cardID: "c-v2", state: "review", reps: 3, lapses: 1, stability: 8.5, difficulty: 5.2, stateRevisionID: "rev-10" },
                                sessionCard: { id: "sc-1", cardID: "c-v2", sessionID: payload.sessionID, status: "queued" },
                            }],
                        },
                    } as any;
                }
                if (url === "/api/flashcard/reviewCard") {
                    return { code: 0, data: { event: { eventID: "evt-99" }, buriedSiblingIDs: ["c-sib"], reviewState: { stateRevisionID: "rev-11" } } } as any;
                }
                if (url === "/api/flashcard/undoReview") {
                    return { code: 0, data: {} } as any;
                }
                return { code: 0, data: {} } as any;
            });

            // 1 & 2. startSession 非卡包范围 + 突击强化模式
            const q = await loadDueQueueDualTrack({ v2State: "Active", scopeKey: "", isCram: true });
            const startCall = captured.find(c => c.url === "/api/flashcard/startSession");
            expect(startCall).toBeTruthy();
            expect(typeof startCall!.payload.sessionID).toBe("string");
            expect(startCall!.payload.sessionID.length).toBeGreaterThan(0);
            expect(startCall!.payload.newLimit).toBeGreaterThan(0);
            expect(startCall!.payload.reviewLimit).toBeGreaterThan(0);
            expect(startCall!.payload.reviewMode).toBe("reinforcement");

            // 3. reviewCard 补全 buryUntil > reviewedAt，且返回 eventID
            const rev = await reviewCardDualTrack({ v2State: "Active", card: q.cards[0], rating: 3, isCram: true });
            const revCall = captured.find(c => c.url === "/api/flashcard/reviewCard");
            expect(revCall!.payload.reviewMode).toBe("reinforcement");
            expect(revCall!.payload.buryUntil).toBeGreaterThan(revCall!.payload.reviewedAt);
            expect(rev.eventID).toBe("evt-99");
            expect(rev.nextStateRevisionID).toBe("rev-11");

            // 6. undoReview 真撤销
            const undone = await undoReviewDualTrack({ v2State: "Active", cardID: "c-v2", reviewEventID: rev.eventID });
            expect(undone).toBe(true);
            const undoCall = captured.find(c => c.url === "/api/flashcard/undoReview");
            expect(undoCall!.payload.reviewEventID).toBe("evt-99");
            expect(undoCall!.payload.cardID).toBe("c-v2");

            // 原生页签也必须映射 practice -> reinforcement
            const openSpy = vi.spyOn(siyuanMod, "openTab").mockImplementation(() => ({}) as any);
            openNativeV2ReviewTab({ cardIDs: ["c-v2"], reviewMode: "practice" });
            expect((openSpy.mock.calls[0][0] as any).card.reviewMode).toBe("reinforcement");
        });

        it("setFlashcardEditLater 发送 { cardID, enabled, changedAt }；queryCards 无 total 时按 limit+1 判定续页", async () => {
            const captured: Array<{ url: string; payload: any }> = [];
            vi.spyOn(siyuanMod, "fetchSyncPost").mockImplementation(async (url: string, payload?: any) => {
                captured.push({ url, payload });
                if (url === "/api/flashcard/queryCards") {
                    // Alpha.8 响应无 total 字段，返回 21 条（pageSize+1）证明还有下一页
                    const cards = Array.from({ length: 21 }, (_, idx) => ({
                        card: { id: `vc-${idx}`, sourceID: `vb-${idx}` },
                        sourceType: "quick",
                        sourceTitle: `卡片 ${idx}`,
                        references: [{ entityID: `vb-${idx}`, entityType: "block" }],
                    }));
                    return { code: 0, data: { cards } } as any;
                }
                return { code: 0, data: {} } as any;
            });

            // 4. setCardEditLater 单数契约
            await setV2EditLaterSafe(["vc-1"], "补充例句");
            const editCall = captured.find(c => c.url === "/api/flashcard/setCardEditLater");
            expect(editCall!.payload).toMatchObject({
                cardID: "vc-1",
                enabled: true,
                note: "补充例句",
            });
            expect(typeof editCall!.payload.changedAt).toBe("number");
            expect(editCall!.payload.cardIDs).toBeUndefined();
            expect(editCall!.payload.clear).toBeUndefined();

            // 5. queryCards 无 total 时不再截断为 1 页
            const page1 = await queryCardsDualTrack({ v2State: "Active", page: 1, pageSize: 20 });
            const qCall = captured.find(c => c.url === "/api/flashcard/queryCards");
            expect(qCall!.payload.options.limit).toBe(21);
            expect(page1.blocks).toHaveLength(20);
            expect(page1.pageCount).toBe(2);
            expect(page1.total).toBe(21);
        });

        it("只读概览 summarizeV2OverviewDualTrack 严禁触发 startSession", async () => {
            const calledUrls: string[] = [];
            vi.spyOn(siyuanMod, "fetchSyncPost").mockImplementation(async (url: string) => {
                calledUrls.push(url);
                if (url === "/api/flashcard/listEntities") {
                    return { code: 0, data: { entities: [{ entityID: "rs-1", payload: { name: "英语" } }] } } as any;
                }
                if (url === "/api/flashcard/summarizeReviewSets") {
                    return { code: 0, data: { summaries: { "rs-1": { reviewSetID: "rs-1", cards: 42, due: 7 } } } } as any;
                }
                if (url === "/api/flashcard/getStatistics") {
                    return {
                        code: 0,
                        data: {
                            overview: { currentCards: 42, reviewStates: { new: 2, learning: 1, review: 4, relearning: 0 } },
                            dashboard: { pastDue: 7 },
                        },
                    } as any;
                }
                return { code: 0, data: {} } as any;
            });

            const ov = await summarizeV2OverviewDualTrack("Active");
            expect(ov.totalCards).toBe(42);
            expect(ov.dueCount).toBe(7);
            expect(ov.newCount).toBe(2);
            expect(ov.oldCount).toBe(5);
            expect(calledUrls).not.toContain("/api/flashcard/startSession");
        });

        it("ReviewHistorySnapshot 保留 v2EventID 供撤销使用", () => {
            const stack: any[] = [];
            const snap = createReviewHistorySnapshot({
                queue: [],
                pendingRequeues: [],
                reviewedIDs: [],
                skippedIDs: [],
                current: { cardID: "vc-1", blockID: "vb-1" },
                showAnswer: true,
                cardHtml: "<p>Q</p>",
                expectedText: "A",
                faceError: "",
                occlusion: null,
                counters: { new: 0, review: 0, forget: 0, skip: 0 },
                v2EventID: "evt-v2-777",
                snapshotSeq: 1,
            });
            pushReviewHistory(stack, snap);
            expect(stack[0].v2EventID).toBe("evt-v2-777");
        });
    });

    describe("3. 安卓 WebView Node.contains 非 Node 防呆", () => {
        it("safeNodeContains 对 null / window / 非 Node 对象安全返回 false 绝不抛 TypeError", () => {
            const div = document.createElement("div");
            const child = document.createElement("span");
            div.appendChild(child);

            expect(safeNodeContains(div, child)).toBe(true);
            expect(safeNodeContains(div, null)).toBe(false);
            expect(safeNodeContains(div, undefined)).toBe(false);
            expect(safeNodeContains(div, window)).toBe(false);
            expect(safeNodeContains(div, { nodeType: 99 })).toBe(false);
            expect(safeNodeContains(null, child)).toBe(false);
            expect(safeNodeContains({ contains: () => { throw new TypeError("not a Node"); } }, child)).toBe(false);
        });
    });

    describe("4. 复习专业度（TTS 净化 / 记忆状态微条 / Anki 拆卡 / 休眠去代码块）", () => {
        it("sanitizeTextForSpeech 剥离 KaTeX MathML、LaTeX 公式源码与 Markdown 符号", () => {
            const katexHtml = `<p>**牛顿定律**：<span class="katex"><span class="katex-mathml"><math><semantics><mrow><mi>F</mi><mo>=</mo><mi>m</mi><mi>a</mi></mrow><annotation encoding="application/x-tex">F=ma</annotation></semantics></math></span><span class="katex-html">F=ma</span></span> 反映 ==加速度== 与合外力关系</p>`;
            const cleaned = sanitizeTextForSpeech(katexHtml);
            expect(cleaned).not.toContain("application/x-tex");
            expect(cleaned).not.toContain("**");
            expect(cleaned).not.toContain("==");
            expect(cleaned).toContain("牛顿定律");
            expect(cleaned).toContain("加速度");

            const rawMd = "## 质能方程\n质能公式 $$E = mc^2$$ 以及行内 $a^2 + b^2 = c^2$，参考 `code` [链接](https://a.b)";
            const cleanRaw = sanitizeTextForSpeech(rawMd);
            expect(cleanRaw).not.toContain("E = mc^2");
            expect(cleanRaw).not.toContain("a^2");
            expect(cleanRaw).not.toContain("##");
            expect(cleanRaw).toContain("质能方程");
            expect(cleanRaw).toContain("链接");

            // speakAnswerText 在关闭或纯公式时安全处理
            expect(speakAnswerText("$$\\frac{1}{2}$$", "", { ttsEnabled: true })).toBeNull();
        });

        it("buildMemoryStatusSummary 准确区分 FSRS 参数与经典 Riff 模式且不造假", () => {
            const fsrsHigh = buildMemoryStatusSummary({
                state: 2,
                reps: 5,
                lapses: 2,
                stability: 3.2,
                difficulty: 7.4,
                retrievability: 0.62,
            });
            expect(fsrsHigh.isFsrs).toBe(true);
            expect(fsrsHigh.stabilityText).toBe("3.2 天");
            expect(fsrsHigh.difficultyText).toBe("7.4/10");
            expect(fsrsHigh.riskTone).toBe("high");
            expect(fsrsHigh.riskLabel).toContain("62%");

            const riffCard = buildMemoryStatusSummary({ state: 2, reps: 4, lapses: 0 });
            expect(riffCard.isFsrs).toBe(false);
            expect(riffCard.stabilityText).toBeNull();
            expect(riffCard.difficultyText).toBeNull();
            expect(riffCard.riskTone).toBe("low");
        });

        it("Anki 导入支持双面卡与 {{c1::}} / {{c2::}} 多挖空无损拆分", () => {
            const db = buildAnki2DbBytes(
                [
                    { guid: "g-rev", flds: "Apple\x1f苹果" },
                    { guid: "g-mc", flds: "{{c1::TCP}} 提供可靠传输，{{c2::UDP}} 无连接\x1f网络协议" },
                ],
                [
                    { nid: 1700000000000 },
                    { nid: 1700000000000 }, // 同一 note 生成 2 张卡（正反双面）
                    { nid: 1700000000001 },
                ],
            );
            const pkg = parseAnkiPackage(buildApkg(db), nodeSqliteAdapter);
            const preview = buildImportPreview(pkg, { splitMultiCloze: true, splitReversed: true });

            const revForward = preview.cards.find(c => c.guid === "g-rev");
            const revBack = preview.cards.find(c => c.guid === "g-rev:rev");
            expect(revForward?.question).toBe("Apple");
            expect(revForward?.answer).toBe("苹果");
            expect(revBack?.question).toBe("苹果");
            expect(revBack?.answer).toBe("Apple");
            expect(revBack?.isReversed).toBe(true);

            const mc1 = preview.cards.find(c => c.guid === "g-mc:c1");
            const mc2 = preview.cards.find(c => c.guid === "g-mc:c2");
            expect(mc1?.question).toBe("==TCP== 提供可靠传输，UDP 无连接");
            expect(mc2?.question).toBe("TCP 提供可靠传输，==UDP== 无连接");
        });

        it("findDormantKnowledgeBlocks 自动过滤代码块与行内代码 `a == b`", () => {
            const found = findDormantKnowledgeBlocks([
                { id: "c1", type: "c", markdown: "if (a == 1 && b == 2) {}", ial: "" },
                { id: "p-inline-code", type: "p", markdown: "判断 `a == b` 与 `c == d` 是否相等", ial: "" },
                { id: "p-fence", type: "p", markdown: "```js\nconst x = a == b ? 1 : c == d;\n```", ial: "" },
                { id: "p-real", type: "p", markdown: "TCP 拥塞控制采用 ==慢启动== 与 ==拥塞避免==。", ial: "" },
            ]);
            expect(found.map(f => f.blockID)).toEqual(["p-real"]);
            expect(found[0].highlightTexts).toEqual(["慢启动", "拥塞避免"]);
        });
    });

    describe("5. 跨插件断点打通（考试 .lvcards / 错题回流 qid / 拾遗牌组与摘录反思）", () => {
        it("兼容解析小驴考试导出的多块结构 .lvcards 卡片并生成合法单块属性卡", () => {
            const examPkgJson = JSON.stringify({
                format: "lvcards.v1",
                version: 1,
                createdAt: Date.now(),
                generator: "siyuan-exam/v0.15.9",
                deck: { id: "bank-1", name: "高等数学错题" },
                cards: [
                    {
                        id: "q-101",
                        kind: "qa",
                        question: "极限 lim(x->0) sin(x)/x 等于？\n\nA. 0\nB. 1",
                        answer: "**正确答案**：B\n\n**解析**：\n重要极限之一。",
                        markdown: "## 题目\n极限 lim(x->0) sin(x)/x 等于？\n\nA. 0\nB. 1\n\n---\n\n## 答案\n**正确答案**：B\n\n**解析**：\n重要极限之一。",
                        memo: "重要极限之一。",
                        tags: ["高数", "极限"],
                    },
                ],
            });
            const parsed = parseLvCardsPackage(examPkgJson);
            expect(parsed.ok).toBe(true);
            if (!parsed.ok) return;

            const normalized = normalizeImportedLvCard(parsed.package.cards[0]);
            expect(normalized.card.markdown).not.toContain("\n\n");
            expect(normalized.attrs?.["custom-lv-attr-subtype"]).toBe("direct");
            expect(normalized.attrs?.["custom-lv-answer"]).toContain("正确答案");
            expect(normalized.attrs?.["custom-exam-card-qid"]).toBe("q-101");

            const gate = validateCardEntry({
                blockID: normalized.card.id,
                markdown: normalized.card.markdown,
                attrs: normalized.attrs,
            });
            expect(gate.ok).toBe(true);
        });

        it("错题推闪卡按 qid 幂等去重并在复习事件同步携带 qid 回流", async () => {
            const sqlMock = vi.spyOn(siyuanMod, "fetchSyncPost").mockImplementation(async (url: string) => {
                if (url === "/api/query/sql") {
                    return { code: 0, data: [{ id: "existing-card-blk-1" }] } as any;
                }
                if (url === "/api/riff/getRiffDecks") {
                    return { code: 0, data: [{ id: "deck-exam", name: "小驴考试错题回炉" }] } as any;
                }
                return { code: 0, data: {} } as any;
            });
            vi.stubGlobal("fetch", vi.fn(async (url: string) => {
                if (String(url).includes("/api/riff/getRiffDecks")) {
                    return new Response(JSON.stringify({ code: 0, data: [{ id: "deck-exam", name: "小驴考试错题回炉" }] }), { status: 200 });
                }
                return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 });
            }));

            const plugin: any = {
                flashcardV2: null,
                settings: defaultSettings(),
                blockQidCache: new Map<string, string>(),
                wrongQuestionBlockMap: new Map<string, string>(),
            };
            const ok = await createCardFromWrongQuestion(plugin, {
                qid: "q-exam-88",
                question: "测试错题",
                answer: "A",
            });
            expect(ok).toBe(true);
            expect(plugin.wrongQuestionBlockMap.get("q-exam-88")).toBe("existing-card-blk-1");
            expect(plugin.blockQidCache.get("existing-card-blk-1")).toBe("q-exam-88");
            // 未触发重复 createDocWithMd
            expect(sqlMock.mock.calls.some(([u]) => u === "/api/filetree/createDocWithMd")).toBe(false);
        });

        it("拾遗 → 闪卡：保留目标 deckName 并对普通高亮按「摘录 + 反思」安全制卡", async () => {
            let receivedInput: any = null;
            const bridge = buildCardsBridge({
                getStats: () => ({ todayReviews: 0, todayNew: 0, todayForget: 0, streak: 0, dueCount: 0, historyDays: 0 }),
                getDueSummary: async () => ({ unreviewedCount: 0, unreviewedNewCardCount: 0, unreviewedOldCardCount: 0, updatedAt: "" }),
                openHub: () => {},
                openReview: () => {},
                createCard: async (input) => {
                    receivedInput = input;
                    return { ok: true, data: { createdBlockID: "blk-new-1", blockID: "blk-new-1", kind: "atomic", enrolled: true } };
                },
            });

            // 普通高亮划词无 back 时自动包裹「摘录 + 反思」
            const res = await bridge.createCard!({
                front: "间隔重复的本质是顺应遗忘曲线。",
                deckName: "小驴拾遗 · 阅读笔记",
                sourceBlockId: "src-glean-1",
                tags: ["认知科学"],
            });
            expect(res.ok).toBe(true);
            expect(receivedInput.deckName).toBe("小驴拾遗 · 阅读笔记");
            expect(receivedInput.content).toContain("摘录");
            expect(receivedInput.cardAttrs?.["custom-lv-attr-subtype"]).toBe("direct");
            expect(receivedInput.cardAttrs?.["custom-lv-answer"]).toContain("反思与要点");
            expect(validateCardEntry({
                blockID: "draft",
                markdown: receivedInput.content,
                attrs: receivedInput.cardAttrs,
            }).ok).toBe(true);

            // 多行 back（含换行和 ==）走免侵入属性问答不破损
            await bridge.createCard!({
                front: "什么是工作记忆？",
                back: "临时信息暂存系统\n\n> 来源：《认知心理学》",
                deckName: "心理学",
            });
            expect(receivedInput.deckName).toBe("心理学");
            expect(receivedInput.cardAttrs?.["custom-lv-answer"]).toContain("临时信息暂存系统");
        });
    });
});
