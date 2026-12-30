import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, waitFor } from "@testing-library/svelte";
import fs from "node:fs";
import path from "node:path";
import * as siyuanMod from "siyuan";
import {
    cachedDueCount,
    dueCache,
    getDueCardsDualTrack,
    invalidateDueCache,
    setDueV2StateProvider,
} from "../src/api/due-shared";
import { TopbarController } from "../src/bootstrap/topbar-controller";
import { BadgeReminderService } from "../src/bootstrap/badge-reminder-service";
import { SessionLifecycleService } from "../src/bootstrap/session-lifecycle";
import { initCardsBridgeCallerProof, clearCardsBridgeCallerProof } from "../src/core/bridge-caller-proof";
import { readCardsForExport } from "../src/core/lvcards-export";
import {
    normalizeImportedLvCard,
    parseLvCardsPackage,
    serializeLvCardsPackage,
} from "../src/core/lvcards-package";
import DeckPicker from "../src/ui/deck-picker.svelte";
import ChallengeMode from "../src/ui/challenge-mode.svelte";
import PairingGame from "../src/ui/pairing-game.svelte";
import ReviewAnswerSection from "../src/ui/review/ReviewAnswerSection.svelte";
import ReviewRatingBar from "../src/ui/review/ReviewRatingBar.svelte";
import { extractExpectedCardAnswer, parseCardAttrsMetadata, resolveRealExpectedAnswer } from "../src/core/card-face";
import { stepLadderHint } from "../src/core/hint-ladder";
import { isSyncLockTransientError, retryOnSyncLock } from "../src/core/sync-retry";
import { friendlyError } from "../src/api/errors";
import { requestKernelData } from "../src/libs/kernel-request";

const root = path.resolve(import.meta.dirname, "..");

describe("v3.1 小驴闪卡 3.9+ V2 双轨兼容与合规回归", () => {
    beforeEach(() => {
        vi.restoreAllMocks();
        setDueV2StateProvider(null);
        invalidateDueCache();
        document.body.innerHTML = "";
        localStorage.clear();
        delete (window as any).siyuanCheckin;
    });

    afterEach(() => {
        cleanup();
        setDueV2StateProvider(null);
        invalidateDueCache();
        vi.restoreAllMocks();
        delete (window as any).siyuanCheckin;
    });

    it("1. due-shared / TopbarController / BadgeReminderService 在 V2 Active 下走只读双轨汇总且严禁 startSession", async () => {
        const calls: string[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(async (input: any) => {
            const url = typeof input === "string" ? input : String(input?.url ?? "");
            calls.push(url);
            if (url.includes("/api/riff/getRiffDueCards")) {
                return new Response(JSON.stringify({ code: 0, msg: "", data: { cards: [], unreviewedCount: 0, unreviewedNewCardCount: 0, unreviewedOldCardCount: 0 } }), { status: 200 });
            }
            if (url.includes("/api/riff/getRiffDecks")) {
                return new Response(JSON.stringify({ code: 0, msg: "", data: [{ id: "d1", name: "D1", size: 1, created: "", updated: "" }] }), { status: 200 });
            }
            return new Response(JSON.stringify({ code: 0, msg: "", data: {} }), { status: 200 });
        });
        vi.spyOn(siyuanMod, "fetchSyncPost").mockImplementation(async (url: string) => {
            calls.push(url);
            if (url === "/api/flashcard/listEntities") {
                return {
                    code: 0,
                    data: {
                        entities: [{ entityID: "rs-1", entityType: "reviewSet", payload: { name: "V2 卡包" } }],
                    },
                } as any;
            }
            if (url === "/api/flashcard/summarizeReviewSets") {
                return {
                    code: 0,
                    data: { summaries: { "rs-1": { reviewSetID: "rs-1", cards: 12, due: 5 } } },
                } as any;
            }
            if (url === "/api/flashcard/getStatistics") {
                return {
                    code: 0,
                    data: {
                        overview: { currentCards: 12, reviewStates: { new: 2, learning: 1, review: 2, relearning: 0 } },
                        dashboard: { pastDue: 5 },
                    },
                } as any;
            }
            if (url === "/api/flashcard/queryCards") {
                return {
                    code: 0,
                    data: {
                        total: 1,
                        cards: [{
                            card: { id: "c-v2-1", sourceID: "b-v2-1" },
                            reviewState: { state: "review", due: Date.now() - 1000, reps: 1, lapses: 0 },
                        }],
                    },
                } as any;
            }
            return { code: 0, data: {} } as any;
        });

        setDueV2StateProvider(() => "Active");
        const due = await getDueCardsDualTrack("");
        expect(due.unreviewedCount).toBe(5);
        expect(due.unreviewedNewCardCount).toBe(2);
        expect(due.unreviewedOldCardCount).toBe(3);
        expect(due.cards.map(c => c.blockID)).toEqual(["b-v2-1"]);
        expect(calls).not.toContain("/api/flashcard/startSession");
        expect(calls).not.toContain("/api/riff/getRiffDueCards");

        // TopbarController 与 BadgeReminderService 同步走 V2
        const barEl = document.createElement("div");
        const topbar = new TopbarController({
            i18n: { topbarTitle: "小驴闪卡", badgeDue: "待复习 ${n}" },
            settings: { topbarDirectReview: false, modules: { review: true }, dailyReviewTarget: 20 },
            revlog: { days: {} },
            examPlans: { plans: [] },
            addIcons: vi.fn(),
            addTopBar: () => barEl,
            removeTopBar: vi.fn(),
            openTabOf: vi.fn(),
            showTopbarMenu: vi.fn(),
            getV2State: () => "Active",
        }, "");
        topbar.refreshDueBadge();
        await waitFor(() => expect(topbar.getLastDue()).toBe(5));

        expect(await cachedDueCount("Active")).toBe(5);
        const showNotice = vi.fn();
        const badgeSvc = new BadgeReminderService({
            flashcardV2: { state: "Active" },
            settings: { reminderEnabled: true, reminderTime: "00:00", quietStart: 25, quietEnd: 25, modules: { exam: false } },
            examPlans: { plans: [] },
            i18n: { topbarTitle: "小驴闪卡", badgeDue: "待复习 ${n}" },
            openTabOf: vi.fn(),
            showNotice,
        });
        badgeSvc.checkDailyReminder();
        await waitFor(() => expect(badgeSvc.reminderShownFor).not.toBe(""));

        // 负向验证：Track A（null / Legacy）0 次 /api/flashcard/* 调用
        calls.length = 0;
        setDueV2StateProvider(() => null);
        invalidateDueCache();
        const trackADue = await dueCache.get("");
        expect(trackADue.unreviewedCount).toBe(0);
        expect(calls.some(u => u.startsWith("/api/flashcard/"))).toBe(false);
        expect(calls).toContain("/api/riff/getRiffDueCards");
    });

    it("2. DeckPicker / ChallengeMode / PairingGame 在 V2 Active 下切用 listDecksDualTrack 与双轨读", async () => {
        const calls: string[] = [];
        vi.spyOn(siyuanMod, "fetchSyncPost").mockImplementation(async (url: string) => {
            calls.push(url);
            if (url === "/api/flashcard/listEntities") {
                return {
                    code: 0,
                    data: { entities: [{ entityID: "rs-pick", entityType: "reviewSet", payload: { name: "V2 精选卡包" } }] },
                } as any;
            }
            if (url === "/api/flashcard/summarizeReviewSets") {
                return {
                    code: 0,
                    data: { summaries: { "rs-pick": { reviewSetID: "rs-pick", cards: 3, due: 1 } } },
                } as any;
            }
            if (url === "/api/flashcard/getStatistics") {
                return {
                    code: 0,
                    data: {
                        overview: { currentCards: 3, reviewStates: { new: 1, learning: 0, review: 2, relearning: 0 } },
                        dashboard: { pastDue: 1 },
                    },
                } as any;
            }
            if (url === "/api/flashcard/queryCards") {
                return {
                    code: 0,
                    data: {
                        total: 1,
                        cards: [{
                            card: { id: "c-p1", sourceID: "b-p1" },
                            reviewState: { state: "new", due: Date.now() - 1000, reps: 0, lapses: 0 },
                        }],
                    },
                } as any;
            }
            if (url === "/api/block/getBlockDOM") {
                return { code: 0, data: { dom: "<div>示例题干 <mark>答案词</mark></div>" } } as any;
            }
            return { code: 0, data: {} } as any;
        });

        render(DeckPicker, {
            props: {
                getV2State: () => "Active",
                onConfirm: vi.fn(),
                onClose: vi.fn(),
            },
        });
        await waitFor(() => expect(document.body.textContent).toContain("V2 精选卡包"));
        expect(calls).toContain("/api/flashcard/listEntities");
        expect(calls).not.toContain("/api/riff/getRiffDecks");
        cleanup();

        render(ChallengeMode, {
            props: {
                i18n: { challenge: { title: "挑战", desc: "限时 ${n} 分钟", start: "开始", empty: "空", readFailed: "失败", duration: "时长" } },
                onExit: vi.fn(),
                getV2State: () => "Active",
            },
        });
        expect(calls).not.toContain("/api/riff/getRiffDueCards");
        cleanup();

        calls.length = 0;
        render(PairingGame, {
            props: {
                i18n: {
                    dashboard: { loading: "加载中", refresh: "刷新" },
                    pairing: { title: "配对", loading: "加载中", notEnough: "不足", empty: "空" },
                },
                onExit: vi.fn(),
                getV2State: () => "Active",
            },
        });
        await waitFor(() => expect(calls).toContain("/api/flashcard/queryCards"));
        expect(calls).toContain("/api/flashcard/listEntities");
        expect(calls).not.toContain("/api/riff/getRiffDecks");
        expect(calls).not.toContain("/api/riff/getRiffCards");
    });

    it("3. .lvcards 导出/解析/归一化保留属性问答卡 custom-lv-answer，并兼容缺 ial 旧环境", async () => {
        const query = vi.fn().mockImplementation(async (sql: string) => {
            expect(sql).toContain("LIMIT 1");
            return [{
                id: "blk-qa-1",
                markdown: "什么是 FSRS 中的稳定性？",
                memo: "记忆保留 90% 天数",
                ial: '{: id="blk-qa-1" custom-lv-card-type="qa" custom-lv-attr-subtype="direct" custom-lv-answer="稳定性是指记忆保留率从 100% 降到 90% 所需的时间" }',
            }];
        });

        const cards = await readCardsForExport(["blk-qa-1"], query, 400);
        expect(cards).toHaveLength(1);
        expect(cards[0].kind).toBe("qa");
        expect(cards[0].answer).toBe("稳定性是指记忆保留率从 100% 降到 90% 所需的时间");
        expect(cards[0].extraAttrs?.["custom-lv-answer"]).toBe("稳定性是指记忆保留率从 100% 降到 90% 所需的时间");

        const json = serializeLvCardsPackage({ id: "d1", name: "测试" }, cards);
        const parsed = parseLvCardsPackage(json);
        expect(parsed.ok).toBe(true);
        if (parsed.ok) {
            const norm = normalizeImportedLvCard(parsed.package.cards[0]);
            expect(norm.card.extraAttrs?.["custom-lv-answer"]).toBe("稳定性是指记忆保留率从 100% 降到 90% 所需的时间");
            expect(norm.attrs?.["custom-lv-attr-subtype"]).toBe("direct");
        }

        // 负向/兼容验证：SQLite 缺 ial 列时自动回退 SELECT id, markdown, memo
        const fallbackQuery = vi.fn().mockImplementation(async (sql: string) => {
            if (sql.includes("ial")) throw new Error("no such column: ial");
            return [{ id: "blk-2", markdown: "普通 ==挖空== 卡", memo: null }];
        });
        const fallbackCards = await readCardsForExport(["blk-2"], fallbackQuery, 400);
        expect(fallbackCards[0].kind).toBe("cloze");
        expect(fallbackCards[0].extraAttrs).toBeUndefined();
    });

    it("4. onV2RatingCompleted 接入小驴打卡同步，且突击强化模式不误记打卡", async () => {
        const recordEventsBatch = vi.fn().mockResolvedValue([{ kind: "recorded" }]);
        const testCardsPlugin = { name: "siyuan-lv-cards", loadData: async () => null, saveData: async () => {} };
        (window as any).siyuan = { ws: { app: { plugins: [testCardsPlugin] } } };
        (window as any).siyuanCheckin = {
            protocol: 1,
            capabilities: ["events.record.batch"],
            whenReady: async () => true,
            hasCapability: (c: string) => c === "events.record.batch",
            recordEventsBatch,
            getItems: async () => ({ items: [{ id: "chk-cards-1", title: "闪卡复习" }] }),
        };
        initCardsBridgeCallerProof(testCardsPlugin);
        const fakePlugin: any = {
            settings: { checkinItemId: "chk-cards-1", dailyReviewTarget: 20, leechThreshold: 8, quietStart: 25, quietEnd: 25 },
            revlog: { entries: [], days: {} },
            revlogMutationVersion: 0,
            storageCoordinator: { save: vi.fn().mockResolvedValue(undefined) },
            eventBus: { emit: vi.fn() },
            getRevlogBlockIndex: () => ({ reviewedSet: new Set(), lapsesMap: {} }),
            refreshDueBadge: vi.fn(),
            inQuietHours: () => true,
            showNotice: vi.fn(),
        };
        const svc = new SessionLifecycleService(fakePlugin);

        try {
            // 负向验证：reinforcement 模式不记录 revlog 也不发打卡
            svc.onV2RatingCompleted(new CustomEvent("flashcard-review-rating-completed", {
                detail: { cardID: "c1", sourceID: "b1", rating: "good", reviewMode: "reinforcement", eventID: "e-reinf" },
            }));
            await Promise.resolve();
            expect(recordEventsBatch).not.toHaveBeenCalled();

            // 正向验证：normal 模式触发 appendRevlog 并同步打卡
            svc.onV2RatingCompleted(new CustomEvent("flashcard-review-rating-completed", {
                detail: { cardID: "c2", sourceID: "b2", rating: "good", reviewMode: "normal", eventID: "e-norm" },
            }));
            await waitFor(() => expect(recordEventsBatch).toHaveBeenCalledTimes(1));
            expect(recordEventsBatch.mock.calls[0][0][0].itemId).toBe("chk-cards-1");
            expect(recordEventsBatch.mock.calls[0][0][0].value).toBe(1);
        } finally {
            clearCardsBridgeCallerProof(testCardsPlugin);
        }
    });

    it("5. workspace-samples.ts 所有 SQL 带 LIMIT，plugin.json publish.resources 完整且 icon.png <= 20KB", () => {
        const wsSrc = fs.readFileSync(path.join(root, "src/core/workspace-samples.ts"), "utf8");
        const sqlCalls = [...wsSrc.matchAll(/sqlQuery\(\s*(`[^`]+`|"[^"]+")/g)];
        expect(sqlCalls.length).toBeGreaterThanOrEqual(7);
        for (const m of sqlCalls) {
            expect(m[1]).toMatch(/\bLIMIT\b/i);
        }

        const pluginJson = JSON.parse(fs.readFileSync(path.join(root, "plugin.json"), "utf8"));
        const resources: string[] = pluginJson?.publish?.resources ?? [];
        expect(resources).toEqual(expect.arrayContaining([
            "chunks/hub.js",
            "chunks/hub.css",
            "chunks/review.js",
            "chunks/review.css",
            "chunks/dialogs.js",
            "chunks/dialogs.css",
            "lv-kit-ai-hub.js",
            "lv-kit-ba-store.js",
            "lv-kit-compass.js",
            "lv-kit-compass-dock.js",
            "lv-kit-reconcile.js",
            "lv-kit-runtime.js",
            "lv-kit-vault.js",
        ]));
        expect(resources).not.toContain("kernel.js");
        expect(resources).not.toContain("plugin.json");

        const iconSize = fs.statSync(path.join(root, "icon.png")).size;
        expect(iconSize).toBeLessThanOrEqual(20 * 1024);
    });

    it("6. [Android] 复习页去除双“显示答案”按钮重复：仅底部 ReviewRatingBar 保留主 CTA", () => {
        const mockT = {
            review: {
                hintBtn: "提示",
                showAnswer: "显示答案",
                clozeRevealNext: "揭晓下一空",
                clozeRevealAll: "全部揭晓",
            },
        };
        const ansView = render(ReviewAnswerSection, {
            props: { showAnswer: false, faceReady: true, t: mockT },
        });
        expect(ansView.getByTestId("review-advance-hint-btn")).toBeTruthy();
        expect(ansView.queryByTestId("review-reveal-btn")).toBeNull();

        const barView = render(ReviewRatingBar, {
            props: {
                showAnswer: false,
                stepRevealedCount: 0,
                faceReady: true,
                t: mockT,
                onRevealAnswer: vi.fn(),
                onRate: vi.fn(),
            },
        });
        expect(barView.getAllByTestId("review-reveal-btn")).toHaveLength(1);
    });

    it("7. [Android] 数值填空/挖空提示严禁回落为“见答案解析（共5字）”，优先提取真实答案", () => {
        const domOnlyPlaceholder = `<div data-node-id="n0">一段路程为 100 米：<span data-type="mark">见答案解析</span></div>`;
        expect(extractExpectedCardAnswer(domOnlyPlaceholder)).toBe("");

        const domWithPlaceholderMark = `<div data-node-id="n1" custom-exam-type="fill" custom-exam-answer="5 m/s">【数值填空示例】一段路程为 100 米，走完用了 20 秒：<span data-type="mark">见答案解析</span></div>`;
        expect(extractExpectedCardAnswer(domWithPlaceholderMark)).toBe("5 m/s");

        const meta = parseCardAttrsMetadata(
            { "custom-exam-type": "fill", "custom-exam-answer": "5 m/s" },
            "见答案解析",
            "【数值填空示例】一段路程为 100 米，走完用了 20 秒",
            1,
            () => null,
        );
        expect(meta.expectedText).toBe("5 m/s");
        expect(resolveRealExpectedAnswer(["见答案解析", "见解析", "5 m/s"])).toBe("5 m/s");

        const hint = stepLadderHint(domWithPlaceholderMark, null, undefined, { expectedText: "见答案解析" });
        expect(hint?.text).not.toContain("见…（共 5 字）");
        expect(hint?.text).toContain("5");

        const plainNumericHint = stepLadderHint(
            `<div data-real-answer="42">10 + 32 = <span data-type="mark">见答案解析</span></div>`,
            null,
            undefined,
            { expectedText: "见答案解析" },
        );
        expect(plainNumericHint?.text).toBe("首字线索：4…（共 2 字）");
    });

    it("8. [Android] 思源同步锁瞬态错误自动指数退避重试，持续失败时收敛为中文友好提示", async () => {
        const syncErr = new Error("kernel error (code=-1): 正在应用同步改动，处理或取消恢复结束后可继续编辑");
        expect(isSyncLockTransientError(syncErr)).toBe(true);
        expect(isSyncLockTransientError(new Error("kernel error (code=404)"))).toBe(false);

        const sleepMock = vi.fn().mockResolvedValue(undefined);
        const onRetryMock = vi.fn();
        let calls = 0;
        const okResult = await retryOnSyncLock(
            async () => {
                calls += 1;
                if (calls < 3) throw syncErr;
                return "recovered";
            },
            { delaysMs: [1200, 2500], sleep: sleepMock, onRetry: onRetryMock },
        );
        expect(okResult).toBe("recovered");
        expect(calls).toBe(3);
        expect(sleepMock).toHaveBeenNthCalledWith(1, 1200);
        expect(sleepMock).toHaveBeenNthCalledWith(2, 2500);
        expect(onRetryMock).toHaveBeenCalledTimes(2);

        // 负向验证：非同步锁普通错误不重试，立即抛出
        const sleepNonSync = vi.fn().mockResolvedValue(undefined);
        await expect(
            retryOnSyncLock(async () => { throw new Error("network timeout"); }, { sleep: sleepNonSync }),
        ).rejects.toThrow("network timeout");
        expect(sleepNonSync).not.toHaveBeenCalled();

        // 持续失败后 friendlyError 剥离 kernel error (code=-1): 前缀并给出温和中文刷新提示
        const friendly = friendlyError(syncErr);
        expect(friendly).not.toContain("kernel error (code=-1)");
        expect(friendly).toContain("正在应用同步改动");
        expect(friendly).toContain("刷新");
    });

    it("9. [msg#6464/6484] 内核层同步锁退避重试、负码友好映射、不透明底栏、窄分栏@container镜像与快捷键隐藏", async () => {
        // 9a. requestKernelData 遇同步锁 code=-1 自动退避重试（含 write 场景），普通 code=-1 不重试
        let syncCalls = 0;
        const okVal = await requestKernelData(
            async () => {
                syncCalls += 1;
                if (syncCalls < 3) return { code: -1, msg: "正在应用同步改动，处理或取消恢复结束后可继续编辑", data: null };
                return { code: 0, msg: "", data: { done: true } };
            },
            "/api/riff/reviewRiffCard",
            {},
            5000,
            { readOnly: false, retryDelayMs: 1 },
        );
        expect(okVal).toEqual({ done: true });
        expect(syncCalls).toBe(3);

        let normalCalls = 0;
        await expect(
            requestKernelData(
                async () => {
                    normalCalls += 1;
                    return { code: -1, msg: "card missing", data: null };
                },
                "/api/riff/reviewRiffCard",
                {},
                5000,
                { readOnly: false, retryDelayMs: 1 },
            ),
        ).rejects.toThrow("card missing");
        expect(normalCalls).toBe(1);

        // 9b. friendlyError 支持负错误码 hints 匹配
        expect(friendlyError(new Error("kernel error (code=-1): other"), { "ec-1": "内核暂忙，请重试" })).toBe("内核暂忙，请重试");

        // 9c. 底栏不透明实体背景 & loadDocReviewQueue 接入 friendlyError & @container 窄分栏
        const reviewSrc = fs.readFileSync(path.join(root, "src/ui/review.svelte"), "utf8");
        const docSessionSrc = fs.readFileSync(path.join(root, "src/ui/review/hooks/use-review-doc-session.ts"), "utf8");
        expect(docSessionSrc).toContain('deps.tx("c1254_cards_0142", "加载文档温故队列失败：") + friendlyError(outcome.error, deps.getI18n())');
        expect(reviewSrc).not.toContain("color-mix(in srgb, var(--lv-bg-page, var(--b3-theme-background)) 0%, transparent)");

        const hubSrc = fs.readFileSync(path.join(root, "src/ui/hub.svelte"), "utf8");
        expect(hubSrc).not.toContain("color-mix(in srgb, var(--lv-color-surface) 94%, transparent)");

        const settingsSrc = fs.readFileSync(path.join(root, "src/ui/settings.svelte"), "utf8");
        expect(settingsSrc).not.toContain("color-mix(in srgb, var(--lv-color-surface) 94%, transparent)");

        const ratingBarSrc = fs.readFileSync(path.join(root, "src/ui/review/ReviewRatingBar.svelte"), "utf8");
        expect(ratingBarSrc).toContain("@container (max-width: 740px)");
        expect(ratingBarSrc).toContain("@container (max-width: 640px)");

        // 9d. 窄屏/移动端隐藏桌面快捷键提示
        const idxScss = fs.readFileSync(path.join(root, "src/index.scss"), "utf8");
        expect(idxScss).toContain(".lv-quiz-kbd-hint");
        expect(idxScss).toContain(".lv-choice-kbd-badge");
        expect(idxScss).toContain("@container (max-width: 640px)");
        const quizSrc = fs.readFileSync(path.join(root, "src/ui/review/ReviewInteractiveQuiz.svelte"), "utf8");
        expect(quizSrc).toContain('<span class="lv-quiz-kbd-hint"> · Enter</span>');
        const modalsSrc = fs.readFileSync(path.join(root, "src/ui/review/ReviewActionModals.svelte"), "utf8");
        expect(modalsSrc).toContain("lv-desktop-kbd-hint");
    });
});
