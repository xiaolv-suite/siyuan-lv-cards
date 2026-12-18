import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { Plugin } from "siyuan";
import LvCardsPlugin from "../src/index";
import { shouldHandleWindowShortcut } from "../src/core/review-shortcuts";
import { resolveQuizKeyboardAction } from "../src/core/quiz-interactive";
import {
    maskMarkedAnswersForQuestion,
    buildHeadingCardDomHtml,
    scopeCustomCardCss,
} from "../src/core/card-face";
import { maskDelimitedQaInHtml } from "../src/core/delimited-qa";
import {
    createRatingOpStream,
    beginPendingRateOp,
    settleRateOp,
    appendRateUndoOp,
    resolveEffectiveRateOps,
    classifyRatingWriteError,
} from "../src/core/rating-state-machine";
import { createReviewHistorySnapshot } from "../src/core/review-history";
import {
    attachCardSourceBacklink,
    buildCardAnswerAttrs,
    extractCardAnswerAttr,
} from "../src/core/block-attributes";
import { getDeckEcosystemBadge } from "../src/core/deck-management";
import {
    serializeLvCardsPackage,
    parseLvCardsPackage,
    normalizeImportedLvCard,
} from "../src/core/lvcards-package";
import { normalizeSettings } from "../src/core/settings";
import { SessionLifecycleService } from "../src/bootstrap/session-lifecycle";
import { createHostBridge } from "../src/api/host-bridge";
import { getRiffDueCards, SIYUAN_BUILTIN_DECK_ID } from "../src/api/riff";
import {
    getDueCardsDualTrack,
    setActiveReviewSessionProvider,
    deductCardsFromDueCache,
    dueCache,
    invalidateDueCache,
} from "../src/api/due-shared";
import ReviewCardBody from "../src/ui/review/ReviewCardBody.svelte";
import ReviewContextDrawer from "../src/ui/review/ReviewContextDrawer.svelte";
import ReviewOcclusionOverlay from "../src/ui/review/ReviewOcclusionOverlay.svelte";
import zhCN from "../public/i18n/zh-CN.json";

const ROOT = path.resolve(__dirname, "..");

describe("v4.2 Wave 1A 小驴闪卡全量回归验收测试集", () => {
    beforeEach(() => {
        vi.restoreAllMocks();
        setActiveReviewSessionProvider(null);
        invalidateDueCache();
        document.body.innerHTML = "";
    });

    afterEach(() => {
        cleanup();
        vi.unstubAllGlobals();
        setActiveReviewSessionProvider(null);
        invalidateDueCache();
    });

    it("1. [P0] shouldHandleWindowShortcut 全面拦截 IME/Protyle可编辑区/隐藏后台页签/前景弹窗并覆盖 12 宿主页", () => {
        const container = document.createElement("div");
        document.body.appendChild(container);

        // 普通可见目标放行
        expect(shouldHandleWindowShortcut({ isComposing: false, keyCode: 82, target: container }, container)).toBe(true);

        // IME 合成期拦截
        expect(shouldHandleWindowShortcut({ isComposing: true, keyCode: 82, target: container }, container)).toBe(false);
        expect(shouldHandleWindowShortcut({ isComposing: false, keyCode: 229, target: container }, container)).toBe(false);

        // 思源 Protyle [contenteditable="true"] 祖先拦截
        const protyle = document.createElement("div");
        protyle.setAttribute("contenteditable", "true");
        const innerSpan = document.createElement("span");
        protyle.appendChild(innerSpan);
        document.body.appendChild(protyle);
        expect(shouldHandleWindowShortcut({ isComposing: false, keyCode: 82, target: innerSpan }, container)).toBe(false);

        // 后台隐藏容器 (.fn__none / display:none / detached) 拦截
        const hiddenTab = document.createElement("div");
        hiddenTab.className = "fn__none";
        const hiddenInner = document.createElement("div");
        hiddenTab.appendChild(hiddenInner);
        document.body.appendChild(hiddenTab);
        expect(shouldHandleWindowShortcut({ isComposing: false, keyCode: 82, target: document.body }, hiddenInner)).toBe(false);

        container.remove();
        expect(shouldHandleWindowShortcut({ isComposing: false, keyCode: 82, target: document.body }, container)).toBe(false);
        document.body.appendChild(container);

        // 前景弹窗遮挡时拦截背景容器快捷键
        const dlg = document.createElement("div");
        dlg.className = "b3-dialog";
        document.body.appendChild(dlg);
        expect(shouldHandleWindowShortcut({ isComposing: false, keyCode: 82, target: document.body }, container)).toBe(false);

        // 12 个宿主组件全部将窗口 keydown 监听（<svelte:window onkeydown={...}> 或 window.addEventListener）
        // 直接绑定给在入口处即调用 shouldHandleWindowShortcut(...) 的处理器；
        // 注：goals-page.svelte 编辑态有意使用 { allowInputs: true } 仅对表单内 Ctrl+Enter 保存放行，同时仍拦截 [contenteditable="true"]。
        const pages = [
            "src/ui/dashboard.svelte",
            "src/ui/challenge-mode.svelte",
            "src/ui/review/ReviewDocumentCanvas.svelte",
            "src/ui/manager.svelte",
            "src/ui/hub.svelte",
            "src/ui/learning-page.svelte",
            "src/ui/inbox-page.svelte",
            "src/ui/exam-page.svelte",
            "src/ui/goals-page.svelte",
            "src/ui/maintenance-page.svelte",
            "src/ui/review/ReviewDonePanel.svelte",
            "src/ui/review/ReviewReadyDashboard.svelte",
        ];
        for (const p of pages) {
            const src = fs.readFileSync(path.join(ROOT, p), "utf8");
            const svelteBindMatch = src.match(/<svelte:window\b[^>]*onkeydown=\{(\w+)\}/);
            const listenerMatch = src.match(/window\.addEventListener\(\s*["']keydown["']\s*,\s*(\w+)/);
            const handlerName = svelteBindMatch?.[1] ?? listenerMatch?.[1];
            expect(handlerName, `${p} 必须通过 <svelte:window onkeydown={...}> 或 window.addEventListener("keydown", ...) 绑定处理器`).toBeTruthy();
            const fnRegex = new RegExp(`function\\s+${handlerName}\\s*\\([^)]*\\)\\s*\\{([\\s\\S]*?)\\n\\s{4}\\}`);
            const fnMatch = src.match(fnRegex);
            expect(fnMatch, `${p} 未找到处理器 ${handlerName}`).not.toBeNull();
            expect(fnMatch![1]).toContain("shouldHandleWindowShortcut(");
        }
    });

    it("2. [P0] 阶梯列表卡拆分 showAnswer 与 isPeeking，长按透视不永久剧透且 Space 单步推进", async () => {
        const seqCardHtml = `<div data-node-id="b-seq" data-lv-card-type="sequence"><ul><li>阶梯题干</li><li>要点一</li><li>要点二</li><li>要点三</li></ul></div>`;
        const { container, rerender, component } = render(ReviewCardBody, {
            cardHtml: seqCardHtml,
            currentCardID: "c-seq-1",
            showAnswer: false,
            isPeeking: false,
            cardAttrs: { "custom-lv-card-type": "sequence" },
            t: {},
        });

        expect(container.querySelectorAll(".lv-sequence-item.is-revealed")).toHaveLength(0);

        // 临时透视：展示所有要点，但松手恢复后必须重新遮蔽
        await rerender({
            cardHtml: seqCardHtml,
            currentCardID: "c-seq-1",
            showAnswer: false,
            isPeeking: true,
            cardAttrs: { "custom-lv-card-type": "sequence" },
            t: {},
        });
        expect(container.querySelectorAll(".lv-sequence-item.is-revealed")).toHaveLength(3);

        await rerender({
            cardHtml: seqCardHtml,
            currentCardID: "c-seq-1",
            showAnswer: false,
            isPeeking: false,
            cardAttrs: { "custom-lv-card-type": "sequence" },
            t: {},
        });
        expect(container.querySelectorAll(".lv-sequence-item.is-revealed")).toHaveLength(0);

        // 单步推进：每次 Space 只推进 1 项，不会第一下全展开
        expect((component as any).stepSequenceCard(false)).toBe(true);
        await Promise.resolve();
        expect(container.querySelectorAll(".lv-sequence-item.is-revealed")).toHaveLength(1);

        const seqSrc = fs.readFileSync(path.join(ROOT, "src/ui/review/ReviewSequenceCard.svelte"), "utf8");
        expect(seqSrc).not.toContain('window.addEventListener("keydown"');
    });

    it("3. [v3.8.12] getRiffDueCards('') 并入思源内置卡包 20230218211946-2kw8jgx 并按 cardID 去重", async () => {
        vi.stubGlobal("fetch", vi.fn(async (url: string, init?: any) => {
            const body = JSON.parse(init?.body ?? "{}");
            if (url.includes("getRiffDecks")) {
                return { ok: true, json: async () => ({ code: 0, msg: "", data: [{ id: "d-custom", name: "自定义", size: 2 }] }) };
            }
            if (url.includes("getRiffDueCards") && body.deckID === "d-custom") {
                return {
                    ok: true,
                    json: async () => ({
                        code: 0,
                        msg: "",
                        data: {
                            cards: [
                                { deckID: "d-custom", cardID: "c-shared", blockID: "b1", lapses: 0, reps: 0, state: 0, lastReview: 0, nextDues: {} },
                            ],
                        },
                    }),
                };
            }
            if (url.includes("getRiffDueCards") && body.deckID === SIYUAN_BUILTIN_DECK_ID) {
                return {
                    ok: true,
                    json: async () => ({
                        code: 0,
                        msg: "",
                        data: {
                            cards: [
                                { deckID: SIYUAN_BUILTIN_DECK_ID, cardID: "c-shared", blockID: "b1", lapses: 0, reps: 0, state: 0, lastReview: 0, nextDues: {} },
                                { deckID: SIYUAN_BUILTIN_DECK_ID, cardID: "c-builtin", blockID: "b2", lapses: 0, reps: 1, state: 2, lastReview: 0, nextDues: {} },
                            ],
                        },
                    }),
                };
            }
            return { ok: true, json: async () => ({ code: 0, msg: "", data: null }) };
        }));

        const res = await getRiffDueCards("");
        expect(res.cards.map(c => c.cardID)).toEqual(["c-shared", "c-builtin"]);
        expect(res.unreviewedCount).toBe(2);
    });

    it("4. [v3.8.12] 活跃复习会话期间禁止发 reviewedCards:[] 清空内核 skipCardCache，且跨 scope 绝不误借他组/笔记本/文档卡片", async () => {
        const fetchSpy = vi.fn(async (url: string, init?: any) => {
            const body = JSON.parse(init?.body ?? "{}");
            if (url.includes("getRiffDecks")) {
                return { ok: true, json: async () => ({ code: 0, msg: "", data: [{ id: "d1", name: "D1", size: 2 }, { id: "d2", name: "D2", size: 1 }] }) };
            }
            if (url.includes("getRiffDueCards")) {
                expect(body.reviewedCards.length).toBeGreaterThan(0);
                return { ok: true, json: async () => ({ code: 0, msg: "", data: { cards: [] } }) };
            }
            return { ok: true, json: async () => ({ code: 0, msg: "", data: null }) };
        });
        vi.stubGlobal("fetch", fetchSpy);

        const c1 = { deckID: "d1", cardID: "c1", blockID: "b1", lapses: 0, reps: 0, state: 0, lastReview: 0, nextDues: {} };
        const c2 = { deckID: "d1", cardID: "c2", blockID: "b2", lapses: 0, reps: 0, state: 1, lastReview: 0, nextDues: {} };
        const c3 = { deckID: "d2", cardID: "c3", blockID: "b3", lapses: 0, reps: 0, state: 0, lastReview: 0, nextDues: {} };

        // 4.1 全局会话中已跳过 c1（reviewedIDs 仍为空）：同 scope 与子 deck 筛选均从会话剩余卡推导且不发 reviewedCards:[]
        setActiveReviewSessionProvider(() => ({
            scopeKey: "",
            reviewedIDs: [],
            skippedIDs: ["c1"],
            remainingCards: [c1, c2, c3],
        }));

        const resAll = await getDueCardsDualTrack("");
        expect(fetchSpy).not.toHaveBeenCalled();
        expect(resAll.cards.map(c => c.cardID)).toEqual(["c2", "c3"]);

        const resDeck1 = await getDueCardsDualTrack("deck:d1");
        expect(fetchSpy).not.toHaveBeenCalled();
        expect(resDeck1.cards.map(c => c.cardID)).toEqual(["c2"]);

        // 4.2 活跃 deck:d1 会话（reviewedIDs=[]，含 skippedIDs=[] 与非空两种情况）下，跨查未缓存的 deck:d2 / notebook:nb1 / doc:doc1：
        // 严禁向内核发送 reviewedCards: []，且绝不把 d1 的卡冒充为 d2/notebook/doc，安全返回 []
        for (const skipped of [[], ["c1"]]) {
            fetchSpy.mockClear();
            setActiveReviewSessionProvider(() => ({
                scopeKey: "deck:d1",
                reviewedIDs: [],
                skippedIDs: skipped,
                remainingCards: [c1, c2],
            }));

            const crossD2 = await getDueCardsDualTrack("deck:d2");
            const crossNb = await getDueCardsDualTrack("notebook:nb1");
            const crossDoc = await getDueCardsDualTrack("doc:doc1");
            expect(fetchSpy).not.toHaveBeenCalled();
            expect(crossD2.cards).toEqual([]);
            expect(crossNb.cards).toEqual([]);
            expect(crossDoc.cards).toEqual([]);
        }

        // 4.3 dueCache 命中时（全局 "" 与 deck:d2），在 deck:d1 活跃会话中跨查直接返回缓存扣减结果，仍 0 次发空 reviewedCards:[]
        setActiveReviewSessionProvider(null);
        vi.stubGlobal("fetch", vi.fn(async (url: string, init?: any) => {
            const body = JSON.parse(init?.body ?? "{}");
            if (url.includes("getRiffDecks")) {
                return { ok: true, json: async () => ({ code: 0, msg: "", data: [{ id: "d1", name: "D1", size: 1 }, { id: "d2", name: "D2", size: 1 }] }) };
            }
            if (url.includes("getRiffDueCards") && body.deckID === "d1") {
                return { ok: true, json: async () => ({ code: 0, msg: "", data: { cards: [c1, c2] } }) };
            }
            if (url.includes("getRiffDueCards") && body.deckID === "d2") {
                return { ok: true, json: async () => ({ code: 0, msg: "", data: { cards: [c3] } }) };
            }
            return { ok: true, json: async () => ({ code: 0, msg: "", data: { cards: [] } }) };
        }));
        await dueCache.get("");
        await dueCache.get("deck:d2");
        fetchSpy.mockClear();
        vi.stubGlobal("fetch", fetchSpy);

        for (const skipped of [[], ["c1"]]) {
            setActiveReviewSessionProvider(() => ({
                scopeKey: "deck:d1",
                reviewedIDs: [],
                skippedIDs: skipped,
                remainingCards: [c1, c2],
            }));
            const resCrossGlobal = await getDueCardsDualTrack("");
            const resCrossD2Cached = await getDueCardsDualTrack("deck:d2");
            expect(fetchSpy).not.toHaveBeenCalled();
            expect(resCrossGlobal.cards.map(c => c.cardID)).toEqual(skipped.length ? ["c2", "c3"] : ["c1", "c2", "c3"]);
            expect(resCrossD2Cached.cards.map(c => c.cardID)).toEqual(["c3"]);
        }

        // dueCache 本地扣减也不触网
        (dueCache as any).updateAll?.(() => resAll);
        deductCardsFromDueCache(["c2"]);
    });

    it("5. [v3.8.12] Callout / List 子列表 / Blockquote 2+子块 / Heading 原生卡型遮罩对齐", () => {
        // Callout：保留标题，仅遮 .callout-content
        const calloutHtml = `<div data-type="NodeCallout" class="callout"><div class="callout-info"><span class="callout-title">提示块标题</span></div><div class="callout-content"><p>核心答案秘密</p></div></div>`;
        const maskedCallout = maskMarkedAnswersForQuestion(calloutHtml);
        expect(maskedCallout).toContain("提示块标题");
        expect(maskedCallout).not.toContain("核心答案秘密");

        // List：保留顶层问题，遮蔽嵌套子列表
        const listHtml = `<div data-type="NodeList" class="list"><div data-type="NodeListItem" class="li"><div class="p">列表提问主干</div><div data-type="NodeList" class="list"><div class="li"><div class="p">子列表答案条目</div></div></div></div></div>`;
        const maskedList = maskMarkedAnswersForQuestion(listHtml);
        expect(maskedList).toContain("列表提问主干");
        expect(maskedList).not.toContain("子列表答案条目");

        // Blockquote 2+ 子块：保留第 1 子块作题面，遮蔽第 2+ 子块
        const quoteDiv = document.createElement("div");
        quoteDiv.innerHTML = `<div data-type="NodeBlockquote"><div data-node-id="q1"><p>引述提问首块</p></div><div data-node-id="q2"><p>引述背面答案</p></div></div>`;
        expect(maskDelimitedQaInHtml(quoteDiv)).toBe(true);
        expect(quoteDiv.innerHTML).toContain("引述提问首块");
        expect(quoteDiv.innerHTML).not.toContain("引述背面答案");

        // Heading：提取后续同级答案块并在问题态遮蔽
        const headingDom = `<div data-node-id="h-1" data-type="NodeHeading" data-subtype="h2"><h2>什么是梯度下降？</h2></div>`;
        const docContent = `${headingDom}<div data-node-id="p-1" data-type="NodeParagraph"><p>沿负梯度方向迭代最小化目标函数。</p></div><div data-node-id="h-2" data-type="NodeHeading" data-subtype="h2"><h2>下一节标题</h2></div>`;
        const built = buildHeadingCardDomHtml(headingDom, docContent, "h-1");
        expect(built).toContain("沿负梯度方向迭代最小化目标函数");
        expect(built).not.toContain("下一节标题");
        const maskedHeading = maskMarkedAnswersForQuestion(built);
        expect(maskedHeading).toContain("什么是梯度下降？");
        expect(maskedHeading).not.toContain("沿负梯度方向迭代最小化目标函数");
    });

    it("6. [C1 & C2] 评分状态机 rate/rate_undo、遮挡 2.0 撤销字段、防二次 rollbackRevlog 与分享包 extraAttrs", () => {
        // C1 状态机
        const stream = createRatingOpStream();
        beginPendingRateOp(stream, { opId: "op-1", cardID: "c1", blockID: "b1", rating: 3, track: "track-a", ts: 1000 });
        expect(classifyRatingWriteError({ status: 504, message: "timeout" })).toBe("unknown");
        expect(classifyRatingWriteError({ status: 400, message: "invalid" })).toBe("rejected");
        settleRateOp(stream, "op-1", "applied");
        beginPendingRateOp(stream, { opId: "op-2", cardID: "c2", blockID: "b2", rating: 1, track: "track-a", ts: 2000 });
        settleRateOp(stream, "op-2", "applied");
        appendRateUndoOp(stream, { opId: "u-1", targetOpId: "op-2", cardID: "c2", blockID: "b2", track: "track-a", ts: 2100 });
        expect(resolveEffectiveRateOps(stream).map(o => o.opId)).toEqual(["op-1"]);

        // review-history 保留遮挡 2.0 mode / activeGroup / occlusionActiveGroup
        const snap = createReviewHistorySnapshot({
            queue: [],
            pendingRequeues: [],
            reviewedIDs: [],
            skippedIDs: [],
            current: { cardID: "c1" },
            showAnswer: false,
            cardHtml: "",
            expectedText: "",
            faceError: "",
            occlusion: { v: 2, mode: "hide-one-show-others", activeGroup: 2, rects: [{ x: 0, y: 0, w: 0.2, h: 0.2, group: 2 }] } as any,
            occlusionActiveGroup: 2,
            counters: { new: 0, review: 0, forget: 0, skip: 0 },
            rateOpId: "op-1",
        });
        expect((snap.occlusion as any)?.mode).toBe("hide-one-show-others");
        expect((snap.occlusion as any)?.activeGroup).toBe(2);
        expect(snap.occlusionActiveGroup).toBe(2);
        expect(snap.rateOpId).toBe("op-1");

        // onV2ReviewUndone 防二次 rollbackRevlog
        const rollbackSpy = vi.fn();
        const lifecycle = new SessionLifecycleService({
            revlog: { entries: [], days: {} },
            settings: {},
            storageCoordinator: { save: vi.fn(async () => {}) },
            refreshDueBadge: vi.fn(),
        });
        (lifecycle as any).rollbackRevlog = rollbackSpy;
        lifecycle.markNativeEventHandled(["undo:evt-99"], "c-v2");
        lifecycle.onV2ReviewUndone(new CustomEvent("flashcard-review-undone", { detail: { cardID: "c-v2", reviewEventID: "evt-99" } }));
        expect(rollbackSpy).not.toHaveBeenCalled();

        // C2 分享包 extraAttrs 往返完整性
        const json = serializeLvCardsPackage(
            { id: "d-exam", name: "小驴考试错题回炉" },
            [{ id: "q-1", markdown: "题干", kind: "qa", question: "题干", answer: "答案", extraAttrs: { "custom-exam-qid": "q-1", "custom-lv-answer": "答案" } }],
        );
        const parsed = parseLvCardsPackage(json);
        expect(parsed.ok).toBe(true);
        if (parsed.ok) {
            expect(parsed.package.cards[0].extraAttrs?.["custom-exam-qid"]).toBe("q-1");
            const norm = normalizeImportedLvCard(parsed.package.cards[0]);
            expect(norm.attrs?.["custom-lv-answer"]).toBe("答案");
        }
    });

    it("7. [P1/P2/跨插件/目录] ::富文本兄弟遮蔽、Ctrl+D 拦截、CSS 作用域防逃逸、direct 编辑与 /05-小驴闪卡 目录", () => {
        // 7.1 delimited-qa 不提前 return true，遮蔽后续富文本兄弟节点并续扫下段
        const qaHost = document.createElement("div");
        qaHost.innerHTML = `<p>术语甲 :: <strong>重点答案</strong> 和 <code>secret()</code></p><p>术语乙 :: 第二段答案</p>`;
        expect(maskDelimitedQaInHtml(qaHost)).toBe(true);
        expect(qaHost.textContent).not.toContain("重点答案");
        expect(qaHost.textContent).not.toContain("secret()");
        expect(qaHost.textContent).not.toContain("第二段答案");

        // 7.2 resolveQuizKeyboardAction 拦截 Ctrl+D 与可编辑节点
        const quiz = {
            kind: "choice" as const,
            options: [{ key: "A", text: "1" }, { key: "B", text: "2" }, { key: "C", text: "3" }, { key: "D", text: "4" }],
            isMultiple: false,
            correctKeys: ["A"],
            hasInteractiveWidgets: true,
        };
        expect(resolveQuizKeyboardAction({ key: "d", ctrlKey: true }, quiz, [], false)).toBeNull();
        expect(resolveQuizKeyboardAction({ key: "d", metaKey: true }, quiz, [], false)).toBeNull();
        const editableDiv = document.createElement("div");
        editableDiv.setAttribute("contenteditable", "true");
        expect(resolveQuizKeyboardAction({ key: "a", target: editableDiv }, quiz, [], false)).toBeNull();
        expect(resolveQuizKeyboardAction({ key: "d" }, quiz, [], false)).toEqual({ type: "pick-option", optionKey: "D" });

        // 7.3 scopeCustomCardCss 均衡花括号防逃逸
        const evilCss = "p { color: red; } } .b3-button { display: none; }";
        const scoped = scopeCustomCardCss(evilCss, ".lv-review .lv-card");
        // 检查注入内层不存在 depth < 0 的提前闭合
        const inner = scoped.slice(".lv-review .lv-card {".length, -1);
        let depth = 0;
        for (const ch of inner) {
            if (ch === "{") depth++;
            if (ch === "}") depth--;
            expect(depth).toBeGreaterThanOrEqual(0);
        }
        expect(depth).toBe(0);

        // 7.4 attachCardSourceBacklink 单超级块不裂块 & direct 属性答案编辑
        const backlinked = attachCardSourceBacklink("问题 ==答案==", "blk-src", "来源标题");
        expect(backlinked.startsWith("{{{row\n")).toBe(true);
        expect(backlinked.endsWith("\n}}}")).toBe(true);

        const directPatch = buildCardAnswerAttrs("新直接答案", "direct");
        expect(extractCardAnswerAttr({ "custom-lv-attr-subtype": "direct", "custom-lv-answer": "旧答案", ...directPatch })).toBe("新直接答案");

        // 7.5 跨插件与目录
        expect(getDeckEcosystemBadge("小驴考试错题回炉")?.origin).toBe("exam");
        expect(createHostBridge().resolveTargetHPath("错题本", true)).toBe("/05-小驴闪卡/错题本");
        expect(zhCN.settings.obImportNbName).toBe("Obsidian 导入");
        expect(normalizeSettings({ ratingKeyScheme: "jkl", shuffleChoiceOptions: false })).toMatchObject({
            ratingKeyScheme: "jkl",
            shuffleChoiceOptions: false,
        });
        expect(LvCardsPlugin.prototype.onDataChanged).not.toBe(Plugin.prototype.onDataChanged);

        // 7.6 z-index、tab-registrars、toolbar 双向绑定、星标与上下文清洗、配对去重
        const scss = fs.readFileSync(path.join(ROOT, "src/index.scss"), "utf8");
        expect(scss).toMatch(/\.b3-dialog\.lv-cards-dialog\s*\{\s*z-index:\s*var\(--lv-z-modal,\s*1300\) !important;/);
        const tabReg = fs.readFileSync(path.join(ROOT, "src/bootstrap/tab-registrars.ts"), "utf8");
        expect(tabReg).toContain("ratingKeyScheme: plugin.settings.ratingKeyScheme");
        expect(tabReg).toContain("shuffleChoiceOptions: plugin.settings.shuffleChoiceOptions");

        const reviewSrc = fs.readFileSync(path.join(ROOT, "src/ui/review.svelte"), "utf8");
        expect(reviewSrc).toContain("bind:showMoreToolbar");
        expect(reviewSrc).toContain("starredCardCount={sessionStarredCardIDs.size}");
        expect(reviewSrc).toContain("lv-review-nonstage-scroll");
        expect(reviewSrc).toContain("(b as any).riffCardID");
    });

    it("8. [P2] ReviewContextDrawer DOM 清洗与 ReviewOcclusionOverlay 切卡复位 activeGroup", () => {
        const ctxRender = render(ReviewContextDrawer, {
            open: true,
            blocks: [{ id: "b1", html: `<div contenteditable="true" custom-lv-answer="secret"><div class="protyle-attr">attr</div><p>上下文正文</p></div>` }],
            t: {},
        });
        expect(ctxRender.container.querySelector('[contenteditable="true"]')).toBeNull();
        expect(ctxRender.container.querySelector(".protyle-attr")).toBeNull();
        expect(ctxRender.container.textContent).toContain("上下文正文");

        // ReviewOcclusionOverlay 源码包含切卡复位 activeGroup
        const occlSrc = fs.readFileSync(path.join(ROOT, "src/ui/review/ReviewOcclusionOverlay.svelte"), "utf8");
        expect(occlSrc).toContain("activeGroup = undefined;");
    });
});
