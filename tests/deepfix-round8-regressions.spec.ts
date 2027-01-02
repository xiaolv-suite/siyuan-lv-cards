import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import fs from "node:fs";
import path from "node:path";

import { normalizeSettings, stripSecretsForStorage, defaultSettings } from "@/core/settings";
import { bindCardsSecretSlots, CARDS_SECRET_SLOTS } from "@/core/secrets";
import { formatSettingsExportJson } from "@/core/data-transfer";
import { lvBlockAssistant } from "@/libs/notice";
import { registerPluginCommands } from "@/bootstrap/commands";
import { decideBacklogWarning } from "@/core/badge-reminder";
import { BadgeReminderService } from "@/bootstrap/badge-reminder-service";
import { createStorageCoordinator } from "@/core/storage-coordinator";
import { executeUnmakeCard } from "@/core/card-actions";
import { cleanAnkiField } from "@/core/anki-clean";
import { mergeRiffDecks } from "@/core/deck-management";
import { extractSuggestedQuestionFromAiResponse, buildAttrQaClearAttrs } from "@/core/block-attributes";
import { resolveReviewKeyAction } from "@/core/review-shortcuts";
import { MobileDialogController } from "@/bootstrap/mobile-dialog-controller";
import { parseRevlogCsv } from "@/core/revlog-csv";
import { computeWeekOverview } from "@/core/report-writer";
import { emptyRevlog, localDate } from "@/core/revlog";
import LvHeatmap from "@/ui/kit/LvHeatmap.svelte";
import LearningPage from "@/ui/learning-page.svelte";
import i18n from "../public/i18n/zh-CN.json";

describe("八轮全生态深度修复回归套件 (P0 / P1 / P2)", () => {
    beforeEach(() => {
        document.body.innerHTML = "";
        vi.restoreAllMocks();
    });

    afterEach(() => {
        cleanup();
        lvBlockAssistant.setEnabled(false);
        document.querySelectorAll(".lv-bam, .lv-bam-mobile-mask, #lv-shared-block-capsule").forEach(el => el.remove());
    });

    describe("P0-CARDS-1: 设置密钥脱敏、Killswitch 与布局防护", () => {
        it("stripSecretsForStorage 与 formatSettingsExportJson 剥离明文密钥，且只按槽位证据保留已配置标记", () => {
            const raw = {
                ...defaultSettings(),
                aiKey: "sk-secret-primary-123456",
                aiFallbackKey: "sk-secret-fallback-789",
                ankiClientKey: "anki-secret-xyz",
            };
            // topic#110：没有 setSecrets 成功证据时，明文会被剥掉，*Configured 不得假报 true
            const stripped = stripSecretsForStorage(raw);
            expect(stripped.aiKey).toBe("");
            expect(stripped.aiFallbackKey).toBe("");
            expect(stripped.ankiClientKey).toBe("");
            expect(stripped.aiKeyConfigured).toBe(false);
            expect(stripped.aiFallbackKeyConfigured).toBe(false);
            expect(stripped.ankiClientKeyConfigured).toBe(false);

            // 调用方显式确认落库后，才允许保留 true
            const bound = stripSecretsForStorage(raw, {
                boundFields: { aiKey: true, aiFallbackKey: true, ankiClientKey: true },
            });
            expect(bound.aiKeyConfigured).toBe(true);
            expect(bound.aiFallbackKeyConfigured).toBe(true);
            expect(bound.ankiClientKeyConfigured).toBe(true);

            const exported = formatSettingsExportJson(raw);
            expect(exported).not.toContain("sk-secret-primary-123456");
            expect(exported).not.toContain("sk-secret-fallback-789");
            expect(exported).not.toContain("anki-secret-xyz");
            expect(normalizeSettings(JSON.parse(exported)).aiKeyConfigured).toBe(false);
        });

        it("bindCardsSecretSlots 合并既有 secrets 并调用 /api/setting/setSecrets", async () => {
            const host: any = {
                siyuan: {
                    config: {
                        secrets: {
                            items: [{ name: "existing_other_secret", value: "keep-me", allowedHosts: null }],
                        },
                    },
                },
            };
            const fetchFn = vi.fn(async (url: string) => ({
                ok: true,
                status: 200,
                clone() { return this; },
                json: async () => url === "/api/system/getConf"
                    ? { code: 0, data: { conf: { secrets: { items: [{ name: "existing_other_secret", value: "keep-me", allowedHosts: null }] } } } }
                    : {
                        code: 0,
                        data: {
                            items: [
                                { name: "existing_other_secret", value: "keep-me", allowedHosts: null },
                                { name: CARDS_SECRET_SLOTS.aiKey, value: "sk-bound-999", allowedHosts: null },
                            ],
                        },
                    },
            }));
            const res = await bindCardsSecretSlots({
                updates: { [CARDS_SECRET_SLOTS.aiKey]: "sk-bound-999" },
                host,
                fetchFn: fetchFn as any,
            });
            expect(res.ok).toBe(true);
            expect(fetchFn).toHaveBeenCalledTimes(2);
            expect(fetchFn.mock.calls[0][0]).toBe("/api/system/getConf");
            const [url, init] = fetchFn.mock.calls[1];
            expect(url).toBe("/api/setting/setSecrets");
            const sent = JSON.parse(init.body);
            expect(sent.items).toEqual([
                { name: "existing_other_secret", value: "keep-me", allowedHosts: null },
                { name: CARDS_SECRET_SLOTS.aiKey, value: "sk-bound-999" },
            ]);
        });

        it("B4 bindCardsSecretSlots 走共享锁回读：两写者并发交错时双方槽位均保留", async () => {
            let serverItems: Array<{ name: string; value: string; allowedHosts: string[] | null }> = [
                { name: "existing_other_secret", value: "keep-me", allowedHosts: null },
            ];
            const makeMockFetch = (delayMs: number) => vi.fn(async (url: string, init?: any) => {
                if (url === "/api/system/getConf") {
                    if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
                    const snapshot = serverItems.map((it) => ({ ...it }));
                    return { ok: true, status: 200, clone() { return this; }, json: async () => ({ code: 0, data: { conf: { secrets: { items: snapshot } } } }) };
                }
                const body = JSON.parse(String(init?.body ?? "{}"));
                serverItems = body.items.map((it: any) => ({ ...it }));
                const echoed = serverItems.map((it) => ({ ...it }));
                return { ok: true, status: 200, clone() { return this; }, json: async () => ({ code: 0, data: { items: echoed } }) };
            });
            const staleHostA: any = { siyuan: { config: { secrets: { items: [{ name: "existing_other_secret", value: "keep-me", allowedHosts: null }] } } } };
            const staleHostB: any = { siyuan: { config: { secrets: { items: [{ name: "existing_other_secret", value: "keep-me", allowedHosts: null }] } } } };
            const [resA, resB] = await Promise.all([
                bindCardsSecretSlots({ updates: { [CARDS_SECRET_SLOTS.aiKey]: "sk-writer-a" }, host: staleHostA, fetchFn: makeMockFetch(15) as any }),
                bindCardsSecretSlots({ updates: { [CARDS_SECRET_SLOTS.ankiClientKey]: "anki-writer-b" }, host: staleHostB, fetchFn: makeMockFetch(0) as any }),
            ]);
            expect(resA.ok).toBe(true);
            expect(resB.ok).toBe(true);
            expect(serverItems.map((it) => `${it.name}=${it.value}`).sort()).toEqual([
                "existing_other_secret=keep-me",
                `${CARDS_SECRET_SLOTS.aiKey}=sk-writer-a`,
                `${CARDS_SECRET_SLOTS.ankiClientKey}=anki-writer-b`,
            ].sort());
        });

        it("settings.svelte 已移除 v0.1 内部版本标签与重复外观挂载，并规范双行顶栏与通栏底栏结构", () => {
            const src = fs.readFileSync(path.resolve(__dirname, "..", "src", "ui", "settings.svelte"), "utf-8");
            expect(src).toContain("lv-settings-head");
            expect(src).toContain("lv-settings-body");
            expect(src).toContain("lv-cards-settings");
            expect(src).toContain("await ctx.killswitch[action]()");
            expect(src).not.toContain("{m.phase}");
            expect(src).not.toContain("lv-settings-prefs-slot");
            expect(src).not.toContain("mountLvUiPrefsSectionAction");
            expect(src).not.toContain("createLvUiPrefsSection");
        });
    });

    describe("P0-KIT-2: 唯一块助手总开关、Selection 解析、菜单视口钳制与代码块过滤", () => {
        it("总开关关闭时零注入胶囊，动态关闭立即清理所有胶囊与菜单且 0 #lv-cards-floating-pill", async () => {
            lvBlockAssistant.setEnabled(false);
            const leaderDispose = lvBlockAssistant.ensureLeader("siyuan-lv-cards");
            const anchor = document.createElement("button");
            document.body.appendChild(anchor);
            lvBlockAssistant.openMenu("b-disabled", anchor);
            expect(document.querySelector(".lv-bam")).toBeNull();
            expect(document.getElementById("lv-cards-floating-pill")).toBeNull();

            lvBlockAssistant.setEnabled(true);
            lvBlockAssistant.openMenu("b-disabled", anchor);
            await waitFor(() => {
                expect(document.querySelector(".lv-bam")).toBeTruthy();
            });

            lvBlockAssistant.setEnabled(false);
            expect(document.querySelector(".lv-bam")).toBeNull();
            expect(document.getElementById("lv-shared-block-capsule")).toBeNull();
            expect(document.getElementById("lv-cards-floating-pill")).toBeNull();
            leaderDispose();
        });

        it("关闭态 Alt+B 命令不呼出块操作中心", () => {
            const registered: Record<string, () => void> = {};
            const openBlockActionCenter = vi.fn();
            registerPluginCommands({
                addCommand: (opts) => { registered[opts.langKey] = opts.callback as any; },
                i18n: {},
                openDashboard: vi.fn(),
                openReview: vi.fn(),
                openQuickCard: vi.fn(),
                openRepairDrill: vi.fn(),
                openPalette: vi.fn(),
                copyDiagnostics: vi.fn(async () => {}),
                openChallenge: vi.fn(async () => {}),
                openMarkerCards: vi.fn(),
                openPairing: vi.fn(async () => {}),
                openHelpDoc: vi.fn(),
                createSampleWorkspace: vi.fn(async () => {}),
                openBlockActionCenter,
                isBlockAssistantEnabled: () => false,
                listLegacyHotkeyBindings: () => ["blockActionCenter"],
            });

            registered.blockActionCenter();
            expect(openBlockActionCenter).not.toHaveBeenCalled();
        });

        it("Alt+Q 与 Alt+B 在 activeElement 为根文档容器时优先从 Selection 解析真实正文块", async () => {
            lvBlockAssistant.setEnabled(true);
            const leaderDispose = lvBlockAssistant.ensureLeader("siyuan-lv-cards");
            const { openPluginActiveBlockActionCenter } = await import("@/bootstrap/editor-qa-init");
            const wysiwyg = document.createElement("div");
            wysiwyg.className = "protyle-wysiwyg";
            wysiwyg.setAttribute("data-node-id", "doc-root-999");
            wysiwyg.setAttribute("contenteditable", "true");
            wysiwyg.tabIndex = 0;

            const pBlock = document.createElement("div");
            pBlock.setAttribute("data-node-id", "blk-real-123");
            pBlock.setAttribute("data-type", "NodeParagraph");
            const pText = document.createTextNode("正文段落内容");
            pBlock.appendChild(pText);
            const attr = document.createElement("div");
            attr.className = "protyle-attr";
            pBlock.appendChild(attr);
            wysiwyg.appendChild(pBlock);
            document.body.appendChild(wysiwyg);

            wysiwyg.focus();
            const range = document.createRange();
            range.setStart(pText, 1);
            range.setEnd(pText, 3);
            const sel = document.getSelection()!;
            sel.removeAllRanges();
            sel.addRange(range);

            const fakePlugin: any = {
                i18n: {},
                settings: defaultSettings(),
                showNotice: vi.fn(),
            };
            openPluginActiveBlockActionCenter(fakePlugin);
            await waitFor(() => {
                const bam = document.querySelector(".lv-bam");
                expect(bam).toBeTruthy();
                expect(bam?.getAttribute("data-block-id")).toBe("blk-real-123");
                expect(bam?.getAttribute("data-block-id")).not.toBe("doc-root-999");
            });
            leaderDispose();
        });

        it("共享底座 openMenu 锚点靠近视口底边时仍将菜单 top 钳制在视口内", async () => {
            lvBlockAssistant.setEnabled(true);
            const leaderDispose = lvBlockAssistant.ensureLeader("siyuan-lv-cards");
            const anchor = document.createElement("button");
            anchor.getBoundingClientRect = () => ({
                top: 880,
                bottom: 902,
                left: 1000,
                right: 1120,
                width: 120,
                height: 22,
                x: 1000,
                y: 880,
                toJSON: () => ({}),
            }) as DOMRect;
            document.body.appendChild(anchor);

            Object.defineProperty(window, "innerHeight", { value: 900, configurable: true });
            Object.defineProperty(window, "innerWidth", { value: 1440, configurable: true });

            lvBlockAssistant.openMenu("b1", anchor);
            await waitFor(() => {
                const menu = document.querySelector(".lv-bam") as HTMLElement;
                expect(menu).toBeTruthy();
                const topPx = parseInt(menu.style.top, 10);
                expect(topPx).toBeGreaterThanOrEqual(12);
                expect(topPx).toBeLessThan(880);
            });
            leaderDispose();
        });

        it("代码块排除 morph-block-type", () => {
            const actions = lvBlockAssistant.getEnabledActions(false, { blockID: "b-code", blockKind: "code", hasText: true });
            expect(actions.map(a => a.id)).not.toContain("morph-block-type");
            expect(lvBlockAssistant.getActions().find(a => a.id === "morph-block-type")).toBeTruthy();
        });
    });

    describe("P1: 新用户 20782 天误报、Tier 1 Fail-Closed、取消制卡与统计", () => {
        it("无历史复习记录或 ts <= 0 时绝不触发 20782 天积压误报", () => {
            expect(decideBacklogWarning({
                reminderEnabled: true,
                lastDue: 10,
                inQuiet: false,
                lastRevlogTs: 0,
                today: "2026-11-25",
                alreadyWarnedToday: false,
            })).toEqual({ shouldWarn: false, days: 0 });

            const showNotice = vi.fn();
            const svc = new BadgeReminderService({
                revlog: emptyRevlog(),
                settings: { reminderEnabled: true, quietStart: "23:00", quietEnd: "08:00" },
                lastDue: 5,
                showNotice,
                i18n: { backlogWarn: "已经 ${n} 天没复习闪卡了" },
            });
            svc.checkBacklogWarn();
            expect(showNotice).not.toHaveBeenCalled();
        });

        it("Tier 1 读取遇到非 404 I/O 异常时置槽位只读并阻断后续覆写，404 不存在仍可正常写入", async () => {
            const saveData = vi.fn().mockResolvedValue(undefined);
            const coordinator = createStorageCoordinator({
                loadData: async (key) => {
                    if (key === "revlog.json") throw new Error("EIO: disk hardware failure");
                    if (key === "settings.json") {
                        const err: any = new Error("404 file not exist");
                        err.code = 404;
                        throw err;
                    }
                    return null;
                },
                saveData,
                getIsUnloading: () => false,
            });

            await coordinator.readTier1Stores();
            expect(coordinator.isSlotReadOnly("revlog.json")).toBe(true);
            expect(coordinator.isSlotReadOnly("settings.json")).toBe(false);

            await expect(coordinator.save("revlog.json", { version: 1, entries: [], days: {} }))
                .rejects.toThrow(/read-only/i);
            expect(saveData).not.toHaveBeenCalledWith("revlog.json", expect.anything());

            await expect(coordinator.save("settings.json", { version: 1 })).resolves.toBeUndefined();
            expect(saveData).toHaveBeenCalledWith("settings.json", { version: 1 });
        });

        it("executeUnmakeCard 绝不吞掉 removeFromDeck 或 setBlockAttrs 失败", async () => {
            await expect(executeUnmakeCard("b-1", {
                deckID: "deck-1",
                removeFromDeck: async () => ({ success: false, error: "思源原生 该块不是闪卡" }),
                setBlockAttrs: vi.fn(),
            })).rejects.toThrow("该块不是闪卡");

            await expect(executeUnmakeCard("b-2", {
                removeFromDeck: async () => ({ success: true }),
                setBlockAttrs: async () => { throw new Error("setBlockAttrs failed"); },
            })).rejects.toThrow("setBlockAttrs failed");
        });

        it("统计中心与热力图统一统计有效正式评分总量 day.new + day.review", () => {
            const recentDateStr = localDate(Date.now() - 86_400_000);
            const days = [
                { date: recentDateStr, stat: { new: 4, review: 0, forget: 0 } },
            ];
            const heatView = render(LvHeatmap, { days });
            const cell = heatView.container.querySelector(".lv-cell-today") as HTMLElement;
            expect(cell.getAttribute("style")).not.toContain("transparent");
            expect(cell.getAttribute("title")).toContain(`${recentDateStr}: 4`);

            const week = computeWeekOverview({
                heat: [{ date: "2026-11-25", stat: { new: 4, review: 0, forget: 0 } }],
                now: new Date(2026, 10, 25, 12, 0),
            }) as any;
            expect(week.totalRatings).toBe(4);
            expect(week.days[2].active).toBe(true);

            const revlog = emptyRevlog();
            revlog.days[recentDateStr] = { new: 4, review: 0, forget: 0 };
            const lp = render(LearningPage, {
                i18n,
                goals: { get: () => ({ version: 1, goals: [] }), save: vi.fn(), remove: vi.fn() },
                getRevlog: () => revlog,
            });
            expect(lp.container.textContent).toContain("4");
        });
    });

    describe("P1: Anki Cloze 冒号、>20000 卡组分页与删源守卫、AI 拟题校验", () => {
        it("Anki Cloze 保留答案中的单冒号（如时间 09:30），并正常剥离 :: 提示", () => {
            const r1 = cleanAnkiField("会议在 {{c1::09:30}} 开始");
            expect(r1.text).toBe("会议在 ==09:30== 开始");
            expect(r1.losses).toEqual([]);

            const r2 = cleanAnkiField("午餐在 {{c1::12:30::time}}");
            expect(r2.text).toBe("午餐在 ==12:30==");
            expect(r2.losses).toHaveLength(1);
            expect(r2.losses[0]).toContain("time");
        });

        it("mergeRiffDecks 突破 400 页截断完整合并 20,001 张卡；触及上限截断时严禁删源卡组", async () => {
            // 1. 401 页共 20,001 张卡：完整合并后可删除源卡组
            const getRiffCardsFull = vi.fn().mockImplementation(async (_deckId: string, page: number, pageSize: number) => {
                const start = (page - 1) * pageSize;
                const total = 20001;
                if (start >= total) return { blocks: [], total };
                const count = Math.min(pageSize, total - start);
                const blocks = Array.from({ length: count }, (_, idx) => ({ id: `card-${start + idx}` }));
                return { blocks, total };
            });
            const addRiffCards = vi.fn().mockResolvedValue(null);
            const removeRiffDeck = vi.fn().mockResolvedValue(null);

            const fullRes = await mergeRiffDecks("src-big", "dst-big", {
                getRiffCards: getRiffCardsFull,
                addRiffCards,
                removeRiffDeck,
            }, { deleteSourceDeck: true });
            expect(fullRes.mergedCount).toBe(20001);
            expect(fullRes.truncated).toBeUndefined();
            expect(removeRiffDeck).toHaveBeenCalledWith("src-big");

            // 2. 触及 maxPages 上限且仍有剩余卡：严禁调用 removeRiffDeck
            const removeGuardSpy = vi.fn().mockResolvedValue(null);
            const getRiffCardsMore = vi.fn().mockImplementation(async (_deckId: string, page: number, pageSize: number) => ({
                blocks: Array.from({ length: pageSize }, (_, idx) => ({ id: `c-${page}-${idx}` })),
                total: 500,
            }));
            const truncRes = await mergeRiffDecks("src-trunc", "dst-trunc", {
                getRiffCards: getRiffCardsMore,
                addRiffCards: vi.fn().mockResolvedValue(null),
                removeRiffDeck: removeGuardSpy,
            }, { deleteSourceDeck: true, maxPages: 2 });
            expect(truncRes.mergedCount).toBe(100);
            expect(truncRes.truncated).toBe(true);
            expect(removeGuardSpy).not.toHaveBeenCalled();
        });

        it("extractSuggestedQuestionFromAiResponse 拦截提示词回显与裸 JSON，提取合规问题", () => {
            expect(extractSuggestedQuestionFromAiResponse(
                "[问] 如何理解下述核心概念？\n[答] 请为以下学习笔记内容提炼核心要点"
            ).ok).toBe(false);
            expect(extractSuggestedQuestionFromAiResponse('[{"foo": "bar"}]').ok).toBe(false);
            expect(extractSuggestedQuestionFromAiResponse('{"broken_json": ').ok).toBe(false);
            expect(extractSuggestedQuestionFromAiResponse('[{"q": "什么是红黑树的旋转？"}]')).toEqual({
                ok: true,
                question: "什么是红黑树的旋转？",
            });
        });

        it("aiChat 严禁将 RuleFallbackProvider 离线规则回显冒充为 AI 成功响应", async () => {
            const { getSharedAiRouter } = await import("@/libs/lv-ai-router");
            const { aiChat } = await import("@/api/ai");
            const router = getSharedAiRouter();
            const chatSpy = vi.spyOn(router, "chat").mockResolvedValueOnce({
                ok: true,
                content: "[问] 离线规则回显",
                provider: "rule_fallback" as any,
                model: "rule-fallback",
                latencyMs: 1,
            });
            const origFetch = globalThis.fetch;
            globalThis.fetch = vi.fn().mockResolvedValue({ ok: false, status: 404 }) as any;
            try {
                await expect(aiChat(
                    { mode: "siyuan", endpoint: "", apiKey: "", model: "" },
                    "sys",
                    "user",
                )).rejects.toThrow();
            } finally {
                chatSpy.mockRestore();
                globalThis.fetch = origFetch;
            }
        });
    });

    describe("P2: ? 焦点防抢占、移动端弹窗并发锁、跨行 CSV 与属性全清", () => {
        it("? 快捷键在输入框或复习容器外不抢占响应", () => {
            const input = document.createElement("input");
            expect(resolveReviewKeyAction(
                { key: "?", target: input },
                { peekOpen: false, helpOpen: false, showAnswer: false, faceReady: true, hasCurrent: true, hasLastAnswered: false, isTargetInsideRoot: true },
            )).toBeNull();

            expect(resolveReviewKeyAction(
                { key: "?", target: document.body },
                { peekOpen: false, helpOpen: false, showAnswer: false, faceReady: true, hasCurrent: true, hasLastAnswered: false, isTargetInsideRoot: false },
            )).toBeNull();
        });

        it("MobileDialogController 串行化并发 openHub，且 closeAll 能取消异步挂起弹窗防孤儿", async () => {
            let resolveMount!: (fn: any) => void;
            const loadHubMount = vi.fn(() => new Promise<any>((res) => { resolveMount = res; }));
            const mounter = vi.fn(() => ({ destroy: vi.fn() }));
            const ctrl = new MobileDialogController({
                plugin: {
                    i18n: {},
                    settings: { modules: {}, lastHubTab: "decks", dailyNewTarget: 20, dailyReviewTarget: 200 },
                    revlog: emptyRevlog(),
                    examPlans: { plans: [] },
                    aiBatches: { batches: [] },
                    aiJobs: { jobs: [] },
                    inbox: { items: [] },
                    learningGoals: { goals: [] },
                    knowledgeObjects: { objects: [] },
                    cardRelations: { relations: [] },
                    errorTags: { tags: [] },
                    entryContexts: { contexts: [] },
                    contentLifecycles: { lifecycles: [] },
                    sourceHealth: { entries: [] },
                    suspendToday: { date: "", cardIDs: [] },
                    eventBus: { on: vi.fn(), off: vi.fn(), emit: vi.fn() },
                },
                getDeps: () => ({
                    loadHubMount,
                    loadReviewMount: vi.fn(),
                    mountChunkFallback: vi.fn(),
                    loadHubServices: vi.fn(),
                }),
                getI18n: () => ({}),
                ensureTier2Loaded: vi.fn(async () => {}),
                reportDialogOpenFailure: vi.fn(),
            });

            const p1 = ctrl.openHub();
            const p2 = ctrl.openHub();
            expect(loadHubMount).toHaveBeenCalledTimes(1);

            ctrl.closeAll();
            resolveMount(mounter);
            await Promise.all([p1, p2]);
            expect(ctrl.isHubOpen()).toBe(false);
        });

        it("parseRevlogCsv 状态机正确解析跨行引号字段", () => {
            const csv = [
                "date,ts,cardID,deckID,blockID,rating,source,duration,note",
                '2026-11-25,1795576000000,"card-1","deck-\nmultiline","blk-1",3,plugin,12,"line1\nline2"',
                '2026-11-25,1795576001000,"card-2","deck-""q""",blk-2,4,native,8,"ok"',
            ].join("\n");
            const res = parseRevlogCsv(csv);
            expect(res.entries).toHaveLength(2);
            expect(res.entries[0]).toMatchObject({
                cardID: "card-1",
                deckID: "deck-\nmultiline",
                blockID: "blk-1",
                rating: 3,
                dur: 12,
            });
            expect(res.entries[1]).toMatchObject({
                cardID: "card-2",
                deckID: 'deck-"q"',
                blockID: "blk-2",
                rating: 4,
                source: "native",
            });
        });

        it("buildAttrQaClearAttrs 一并清除 custom-lv-card-type", () => {
            const attrs = buildAttrQaClearAttrs();
            expect(attrs["custom-lv-card-type"]).toBeNull();
        });
    });
});
