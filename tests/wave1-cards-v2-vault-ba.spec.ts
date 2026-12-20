import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { lvBlockAssistant, lvSnapshotVault } from "../src/libs/notice";
import { setLvEcosystemToggles, getLvEcosystemToggles } from "../src/libs/lv-notice-kit";
import { V2SourceIndex } from "../src/core/v2-source-index";
import { isBlockFlashcardExcluded, isBlockV2FlashcardSource } from "../src/core/block-attributes";
import { findDormantKnowledgeBlocks, isBlockEnrolledAsCard } from "../src/core/dormant-knowledge";
import { validateCardEntry } from "../src/core/card-entry-gate";
import { checkAltQDuplicateCard } from "../src/bootstrap/editor-qa-init";
import { setupEcosystemIntegrations } from "../src/bootstrap/ecosystem-setup";
import { createDisposerRegistry } from "../src/core/disposer-registry";
import { buildV2FacePlan, applyV2ClozeMaskToHtml } from "../src/core/v2-face-renderer";
import { partitionReviewCardsByQuality } from "../src/core/review-queue-quality";
import {
    normalizeFlashcardV2CardShown,
    normalizeFlashcardV2RatingCompleted,
    normalizeFlashcardV2Undone,
    NativeEventDeduper,
} from "../src/core/native-events";
import {
    createCardsVaultAdapter,
    sanitizeCardsSnapshot,
    countCardsSnapshotRecords,
    buildCardsVaultPreviewDiff,
} from "../src/core/vault-adapter";
import { aiChat, describeAiDestination, classifyAiFailure, LvAiPolicyBlockedError } from "../src/api/ai";
import { defaultSettings } from "../src/core/settings";
import { emptyRevlog } from "../src/core/revlog";
import * as siyuanMod from "siyuan";
import { loadDueQueueDualTrack, queryCardsDualTrack, reviewCardDualTrack, getV2MigrationNotice } from "../src/api/v2-adapter";

describe("Wave 1 · 小驴闪卡全量升级专项测试（唯一块助手 + v3.9 双轨 + lvSnapshotVault + AI 隐私闸门）", () => {
    beforeEach(() => {
        document.body.innerHTML = "";
        localStorage.clear();
        setLvEcosystemToggles({
            blockAssistant: false,
            aiSiyuanOnly: false,
            autoSnapshotVault: true,
        });
    });

    afterEach(() => {
        setLvEcosystemToggles({
            blockAssistant: false,
            aiSiyuanOnly: false,
            autoSnapshotVault: true,
        });
        lvSnapshotVault.unregister("siyuan-lv-cards");
        document.querySelectorAll(".lv-bam, #lv-shared-block-capsule, #lv-cards-floating-pill").forEach(el => el.remove());
        vi.restoreAllMocks();
    });

    describe("1. 唯一块助手（lvBlockAssistant）接管与 BadgeProvider", () => {
        it("setupEcosystemIntegrations 不传 custom openMenuFn、注册 badgeProvider，且 0 #lv-cards-floating-pill", () => {
            const ensureSpy = vi.spyOn(lvBlockAssistant, "ensureLeader");
            const badgeSpy = vi.spyOn(lvBlockAssistant, "registerBadgeProvider");
            const disposerRegistry = createDisposerRegistry();
            const v2SourceIndex = new V2SourceIndex();
            v2SourceIndex.markBlockAdded("blk-v2-1", "card-v2-1", "cloze");

            const plugin: any = {
                disposerRegistry,
                v2SourceIndex,
                revlog: emptyRevlog(),
                settings: defaultSettings(),
                eventBus: { on: vi.fn(), off: vi.fn() },
                dumpData: vi.fn(async () => ({ v: 1, stores: {} })),
                restoreData: vi.fn(async () => true),
                openTabOf: vi.fn(),
                refreshDueBadge: vi.fn(),
                getDueCount: vi.fn(() => 0),
                ensureTopBarElement: vi.fn(() => null),
            };

            setupEcosystemIntegrations(plugin);

            // 严禁传入自定义 openMenuFn
            expect(ensureSpy).toHaveBeenCalledWith("siyuan-lv-cards");
            expect(ensureSpy.mock.calls[0].length).toBe(1);
            expect(lvBlockAssistant.getSharedCapsuleStatus().cardsLeaderActive).toBe(false);
            expect(document.getElementById("lv-cards-floating-pill")).toBeNull();

            // BadgeProvider 注入验证（V2 块命中、excluded 块排除）
            expect(badgeSpy).toHaveBeenCalledTimes(1);
            const providerFn = badgeSpy.mock.calls[0][1];
            expect(providerFn("blk-v2-1", null)).toEqual({ isCard: true, tooltipHint: "✦ 闪卡" });

            const excludedEl = document.createElement("div");
            excludedEl.setAttribute("data-flashcard-source", "false");
            excludedEl.setAttribute("custom-riff-decks", "legacy-d1");
            expect(providerFn("blk-v2-1", excludedEl)).toBeNull();

            // 卸载后彻底注销
            disposerRegistry.dispose();
            expect(lvSnapshotVault.getAdapters().some(a => a.pluginId === "siyuan-lv-cards")).toBe(false);
        });
    });

    describe("2. SiYuan v3.9 Flashcard V2 防御性双轨兼容", () => {
        it("V2SourceIndex 支持 12 类 V2 卡源索引与多块 references 映射，且严格排除 data-flashcard-source='false'", async () => {
            const idx = new V2SourceIndex();
            await idx.ensureFresh(async () => ({
                total: 3,
                cards: [
                    {
                        card: { id: "c-quick", sourceID: "b-quick" },
                        sourceType: "quick",
                        references: [{ entityID: "b-quick", entityType: "block", role: "content" }],
                    },
                    {
                        card: { id: "c-basic", sourceID: "s-basic" },
                        sourceType: "basic",
                        references: [
                            { entityID: "b-q", entityType: "block", role: "question" },
                            { entityID: "b-a", entityType: "block", role: "answer" },
                        ],
                    },
                    {
                        card: { id: "c-del", sourceID: "b-del", generationStatus: "deleted" },
                        sourceType: "cloze",
                        sourceStatus: "deleted",
                    },
                ],
            }));

            expect(idx.hasBlock("b-quick")).toBe(true);
            expect(idx.hasBlock("b-q")).toBe(true);
            expect(idx.hasBlock("b-a")).toBe(true);
            expect(idx.hasBlock("b-del")).toBe(false);
            expect(idx.getBlockIDByCardID("c-quick")).toBe("b-quick");

            idx.markExcluded("b-quick", true);
            expect(idx.hasBlock("b-quick")).toBe(false);
            expect(idx.isExcluded("b-quick")).toBe(true);
        });

        it("data-flashcard-source='false' 守卫：制卡门禁拦截、沉睡扫描跳过、DOM 判定返回 false", () => {
            expect(isBlockFlashcardExcluded({ "data-flashcard-source": "false" })).toBe(true);
            expect(isBlockV2FlashcardSource({ "data-flashcard-source": "true" })).toBe(true);
            expect(isBlockV2FlashcardSource({ "data-flashcard-source": "false" })).toBe(false);

            expect(isBlockEnrolledAsCard('data-flashcard-source="false" custom-riff-decks="d1"', "==高亮==")).toBe(false);
            const candidates = findDormantKnowledgeBlocks([
                { id: "b-excluded", markdown: "不要制卡 ==高亮==", ial: '{: id="b-excluded" data-flashcard-source="false"}' },
                { id: "b-real-dormant", markdown: "待挖掘 ==知识点==", ial: '{: id="b-real-dormant"}' },
            ]);
            expect(candidates.map(c => c.blockID)).toEqual(["b-real-dormant"]);

            const gateRes = validateCardEntry({
                blockID: "b-excluded",
                markdown: "内容 ==答案==",
                attrs: { "data-flashcard-source": "false" },
                exists: true,
            });
            expect(gateRes.ok).toBe(false);
            expect(gateRes.issue).toBe("excluded-source");
        });

        it("Alt+Q 防重复制卡保护：已入目标卡包或 V2 索引时拦截重复入组，excluded 时阻断", () => {
            const dup1 = checkAltQDuplicateCard({
                domAttrs: { "custom-riff-decks": "deck-1,deck-2" },
                targetDeckID: "deck-2",
            });
            expect(dup1.alreadyCard).toBe(true);
            expect(dup1.duplicateInTargetDeck).toBe(true);

            const dup2 = checkAltQDuplicateCard({
                domAttrs: { "data-flashcard-source": "true" },
                targetDeckID: "",
                isInV2Index: true,
            });
            expect(dup2.alreadyCard).toBe(true);
            expect(dup2.duplicateInTargetDeck).toBe(true);

            const excluded = checkAltQDuplicateCard({
                domAttrs: { "data-flashcard-source": "false", "custom-riff-decks": "deck-1" },
                targetDeckID: "deck-1",
            });
            expect(excluded.excluded).toBe(true);
            expect(excluded.alreadyCard).toBe(false);
        });

        it("7 个 V2 flashcard-review-* 生命周期事件归一化、去重与撤销回滚，旧版缺少字段不崩溃", () => {
            // 3.9 快捷卡源以块 ID 为 source ID：P1 收紧后只有块形状的 sourceID 才回填 blockID，
            // fixture 用真实块 ID 形状（14 位时间戳 + '-' + 7 位 base62）。
            const SOURCE_BLOCK = "20260101120000-v2blk01";
            const sourceCache = new Map<string, string>();
            const shown = normalizeFlashcardV2CardShown({
                cardID: "v2-c1",
                sourceID: SOURCE_BLOCK,
                sourceType: "cloze",
                reviewMode: "normal",
            });
            expect(shown?.sourceID).toBe(SOURCE_BLOCK);
            if (shown) sourceCache.set(shown.cardID, shown.sourceID);

            const deduper = new NativeEventDeduper();
            const completed = normalizeFlashcardV2RatingCompleted({
                cardID: "v2-c1",
                rating: "good",
                eventID: "evt-100",
                reviewMode: "normal",
                buriedSiblingIDs: ["v2-c2"],
            }, sourceCache, 123456);
            expect(completed).toMatchObject({
                cardID: "v2-c1",
                blockID: SOURCE_BLOCK,
                rating: 3,
                isReinforcement: false,
                buriedSiblingIDs: ["v2-c2"],
            });
            expect(deduper.seen(completed!.eventID, completed!.cardID, completed!.ts)).toBe(false);
            expect(deduper.seen(completed!.eventID, completed!.cardID, completed!.ts)).toBe(true);

            const practice = normalizeFlashcardV2RatingCompleted({ cardID: "v2-c3", rating: "again", reviewMode: "practice" });
            expect(practice?.isReinforcement).toBe(true);

            const undone = normalizeFlashcardV2Undone({ cardID: "v2-c1", reviewEventID: "evt-100" });
            expect(undone?.cardID).toBe("v2-c1");
            expect(normalizeFlashcardV2RatingCompleted(null)).toBeNull();
            expect(normalizeFlashcardV2RatingCompleted({})).toBeNull();
        });

        it("V2 双轨数据适配：Active 走 /api/flashcard/*，Legacy/null 走 /api/riff/*，LegacyDiverged 返回明确引导", async () => {
            expect(getV2MigrationNotice("LegacyDiverged")).toContain("LegacyDiverged");
            expect(getV2MigrationNotice("Preparing")).toContain("Preparing");
            expect(getV2MigrationNotice("Active")).toBeNull();

            const postSpy = vi.spyOn(siyuanMod, "fetchSyncPost").mockImplementation(async (url: string, data?: any) => {
                if (url === "/api/flashcard/startSession") return { code: 0, data: { session: { id: "sess-1" } } } as any;
                if (url === "/api/flashcard/getSessionQueue") {
                    return {
                        code: 0,
                        data: {
                            cards: [{
                                card: { id: "vc-1", sourceID: "vb-1", variantKey: "g1", variantData: { groupID: "g1" } },
                                reviewState: { cardID: "vc-1", state: "review", reps: 2, lapses: 0, stateRevisionID: "rev-1" },
                                sessionCard: { id: "sc-1", cardID: "vc-1", sessionID: "sess-1", status: "queued" },
                            }],
                        },
                    } as any;
                }
                if (url === "/api/flashcard/reviewCard") {
                    expect(data?.rating).toBe("good");
                    return { code: 0, data: { buriedSiblingIDs: ["vc-2"], leechTagged: false } } as any;
                }
                if (url === "/api/flashcard/queryCards") {
                    return {
                        code: 0,
                        data: {
                            total: 1,
                            cards: [{ card: { id: "vc-1", sourceID: "vb-1" }, sourceType: "cloze", references: [{ entityID: "vb-1", entityType: "block" }] }],
                        },
                    } as any;
                }
                return { code: 0, data: {} } as any;
            });

            const q = await loadDueQueueDualTrack({ v2State: "Active", scopeKey: "" });
            expect(q.cards).toHaveLength(1);
            expect(q.cards[0].isV2Card).toBe(true);

            const rev = await reviewCardDualTrack({ v2State: "Active", card: q.cards[0], rating: 3 });
            expect(rev.buriedSiblingIDs).toEqual(["vc-2"]);

            const list = await queryCardsDualTrack({ v2State: "Active", page: 1, pageSize: 20 });
            expect(list.total).toBe(1);
            expect(list.blocks[0].id).toBe("vb-1");

            // Legacy/null 绝不调用 /api/flashcard/*
            postSpy.mockClear();
            vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ code: 0, data: { cards: [], unreviewedCount: 0, unreviewedNewCardCount: 0, unreviewedOldCardCount: 0 } }), { status: 200 })));
            await expect(loadDueQueueDualTrack({ v2State: null, scopeKey: "deck:d1" })).resolves.toBeDefined();
            expect(postSpy.mock.calls.some(([u]) => String(u).startsWith("/api/flashcard/"))).toBe(false);
        });

        it("V2 卡面渲染：分组挖空仅遮当前 groupID（其余组明文透出），质量门禁放行 V2 多块卡", () => {
            const plan = buildV2FacePlan({
                card: { id: "c1", variantKey: "g1", variantData: { groupID: "g1" } },
                source: {
                    sourceType: "cloze",
                    generationConfig: {
                        occlusions: [
                            { id: "occ-1", groupIDs: ["g1"], displayOrder: 1 },
                            { id: "occ-2", groupIDs: ["g2"], displayOrder: 2 },
                        ],
                    },
                },
                references: [{ entityID: "b1", entityType: "block", role: "content", sort: 0 }],
            });
            expect(plan.activeOcclusionIDs).toEqual(["occ-1"]);
            const html = applyV2ClozeMaskToHtml(
                '<p><span data-occlusion-id="occ-1">隐藏词</span> 与 <span data-occlusion-id="occ-2">上下文词</span></p>',
                plan.activeOcclusionIDs,
                false,
            );
            expect(html).not.toContain("隐藏词");
            expect(html).toContain("上下文词");

            const qRes = partitionReviewCardsByQuality(
                [{ blockID: "b1", cardID: "c1", isV2Card: true }],
                [{ id: "b1", markdown: "多块正向题干无挖空符号" }],
            );
            expect(qRes.valid).toHaveLength(1);
        });
    });

    describe("3. lvSnapshotVault 跨机容灾底座接入", () => {
        it("导出快照剥离全部明文密钥与瞬态噪音槽，空库 countRecords=0，非空准确生成 diff 并安全恢复", async () => {
            const rawEmpty = {
                v: 1,
                stores: {
                    "settings.json": {
                        ...defaultSettings(),
                        aiPromptTemplate: "sk-settings-note task-list-template",
                        aiKey: "sk-live-secret-999999",
                        aiFallbackKey: "sk-fb-888888",
                        ankiClientKey: "anki-tok-777",
                    },
                    "custom-notes.json": {
                        items: [{
                            note: "sk-ordinary-text Bearer abc123456 task-list-template",
                            token: "user-token",
                            secret: "user-secret",
                            apiKey: "user-api-key",
                            password: "p@ssw0rd!",
                        }],
                    },
                    "revlog.json": emptyRevlog(),
                    "ai-jobs.json": { version: 1, jobs: [{ id: "j1" }] },
                    "content-versions.json": { version: 1, versions: {} },
                },
            };
            const sanitizedEmpty = sanitizeCardsSnapshot(rawEmpty);
            const serialized = JSON.stringify(sanitizedEmpty);
            // 显式槽位与显式瞬态槽策略保留
            expect(serialized).not.toContain("sk-live-secret-999999");
            expect(serialized).not.toContain("sk-fb-888888");
            expect(serialized).not.toContain("anki-tok-777");
            expect((sanitizedEmpty.stores as any)["settings.json"].aiKey).toBe("");
            expect((sanitizedEmpty.stores as any)["settings.json"].aiKeyConfigured).toBe(false);
            expect((sanitizedEmpty.stores as any)["ai-jobs.json"]).toBeUndefined();
            expect((sanitizedEmpty.stores as any)["content-versions.json"]).toBeUndefined();
            // KIT-02 无损：非显式槽普通字段/文本逐字节保留
            expect((sanitizedEmpty.stores as any)["settings.json"].aiPromptTemplate).toBe("sk-settings-note task-list-template");
            expect((sanitizedEmpty.stores as any)["custom-notes.json"]).toEqual(rawEmpty.stores["custom-notes.json"]);
            expect(serialized).toContain("sk-ordinary-text");
            expect(serialized).toContain("p@ssw0rd!");
            expect(countCardsSnapshotRecords(sanitizedEmpty)).toBe(0);

            const populated = {
                v: 1,
                stores: {
                    "settings.json": defaultSettings(),
                    "revlog.json": { version: 1, entries: [{ ts: 1, cardID: "c1", deckID: "d1", blockID: "b1", rating: 3 }], days: { "2026-11-28": { new: 1, review: 0, forget: 0 } } },
                    "inbox.json": { version: 1, items: [{ id: "b2", status: "new" }] },
                },
            };
            expect(countCardsSnapshotRecords(populated)).toBe(2);

            const diff = buildCardsVaultPreviewDiff(sanitizedEmpty, populated);
            expect(diff.currentCount).toBe(0);
            expect(diff.incomingCount).toBe(2);
            expect(diff.summary).toContain("本机 0 条");
            expect(diff.summary).toContain("快照 2 条");

            const restoreData = vi.fn(async () => true);
            const refreshDueBadge = vi.fn();
            const adapter = createCardsVaultAdapter({
                dumpData: async () => populated,
                restoreData,
                refreshDueBadge,
            });
            const unreg = lvSnapshotVault.register(adapter);
            expect(lvSnapshotVault.getAdapters().some(a => a.pluginId === "siyuan-lv-cards")).toBe(true);
            const ok = await adapter.importMerge(populated);
            expect(ok).toBe(true);
            expect(restoreData).toHaveBeenCalledTimes(1);
            expect(refreshDueBadge).toHaveBeenCalledTimes(1);

            unreg();
            expect(lvSnapshotVault.getAdapters().some(a => a.pluginId === "siyuan-lv-cards")).toBe(false);
        });
    });

    describe("4. AI 隐私统一闸门（aiSiyuanOnly / 共享密钥授权 / 去向标签）", () => {
        it("aiSiyuanOnly=true 时硬拦截自定义外部 AI 调用（0 网络请求）并分类为不可回退 privacy 终止错", async () => {
            const fetchSpy = vi.fn();
            vi.stubGlobal("fetch", fetchSpy);
            setLvEcosystemToggles({ aiSiyuanOnly: true });
            expect(getLvEcosystemToggles().aiSiyuanOnly).toBe(true);

            const err = await aiChat(
                { mode: "custom", endpoint: "https://api.openai.com/v1", apiKey: "sk-user-key-1234", model: "gpt-4o-mini", fallbackEndpoint: "https://backup.example.com/v1" },
                "sys",
                "user",
            ).catch(e => e);

            expect(err).toBeInstanceOf(LvAiPolicyBlockedError);
            expect(err.code).toBe("ai_siyuan_only");
            expect(fetchSpy).not.toHaveBeenCalled();
            expect(classifyAiFailure(err).cls).toBe("privacy");
        });

        it("describeAiDestination 准确区分思源内置 AI 与外部接口去向", () => {
            expect(describeAiDestination({ mode: "siyuan" }).label).toBe("思源内置 AI");
            expect(describeAiDestination({ mode: "custom", endpoint: "https://api.deepseek.com/v1" }).label).toContain("api.deepseek.com");
        });
    });
});
