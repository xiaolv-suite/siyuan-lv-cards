import fs from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/svelte";
import { defaultSettings, stripSecretsForStorage } from "../src/core/settings";
import { applyTier1PluginStores } from "../src/bootstrap/storage-loader";
import { CARDS_SECRET_SLOTS } from "../src/core/secrets";
import { createStorageCoordinator } from "../src/core/storage-coordinator";
import { ALL_STORE_KEYS } from "../src/bootstrap/storage-keys";
import { cleanAnkiField } from "../src/core/anki-clean";
import { buildImportPreview } from "../src/core/anki-preview";
import { composeCardLine, composeImportMarkdown, pairImportedBlocks } from "../src/core/anki-import";
import { parseAnkiPackage } from "../src/core/anki-package";
import { buildAnki2DbBytes, buildApkg, nodeSqliteAdapter } from "./helpers/anki-fixture";
import { maskDelimitedQaInHtml, parseDelimitedQa, upgradeLegacyCardToStandard } from "../src/core/delimited-qa";
import { handleClozeClick, revealSingleCloze } from "../src/core/cloze-stepper";
import { handleCardContentClick } from "../src/core/card-interactions";
import { maskMarkedAnswersForQuestion, renderUnifiedCardFace, sanitizeReviewCardDomHtml } from "../src/core/card-face";
import { normalizeMediaRef } from "../src/core/media-refs";
import { startEditorQaService, decorateEditorBlock } from "../src/core/editor-qa-service";
import { BLOCK_ACTIONS, inferBlockKindFromElement, isBlockElementReadOnly, resolveBlockActions } from "../src/core/block-actions";
import { buildBlockSnapshot, executeBlockAction, findActiveProtyleBlockElement } from "../src/core/block-action-executor";
import { purgeCardFromReviewHistory } from "../src/core/review-history";
import { lvAi, lvBlockAssistant } from "../src/libs/notice";
import { aiChat } from "../src/api/ai";
import LvCardsPlugin from "../src/index";
import ReviewOcclusionOverlay from "../src/ui/review/ReviewOcclusionOverlay.svelte";
import zhCN from "../public/i18n/zh-CN.json";
import enUS from "../public/i18n/en.json";

describe("R9 全生态盲区补查回归测试套件 (P0 / P1 / P2 + msg#3893)", () => {
    beforeAll(() => {
        if (typeof navigator !== "undefined") {
            try {
                Object.defineProperty(navigator, "locks", {
                    value: {
                        request: async (_name: string, optsOrCallback: any, maybeCallback?: any) => {
                            const cb = typeof optsOrCallback === "function" ? optsOrCallback : maybeCallback;
                            return await cb();
                        },
                    },
                    configurable: true,
                    writable: true,
                });
            } catch {}
        }
    });

    afterAll(() => {
        if (typeof navigator !== "undefined") {
            try { delete (navigator as any).locks; } catch {}
        }
    });

    beforeEach(() => {
        document.body.innerHTML = "";
        localStorage.clear();
        vi.restoreAllMocks();
    });

    afterEach(() => {
        cleanup();
        vi.restoreAllMocks();
    });

    describe("1. [P0-R9-CARDS-1] 老用户 settings.json 旧明文密钥迁移与 Fail-Closed 保护", () => {
        it("启动加载发现旧明文密钥且 setSecrets 写入成功时：自动迁入槽位并在存储脱敏保留 *Configured: true", async () => {
            const savedPayloads: Array<{ key: string; data: unknown }> = [];
            const host: any = {
                siyuan: { config: { secrets: { items: [] } } },
            };
            const fetchFn = vi.fn().mockResolvedValue({
                ok: true,
                status: 200,
                clone() { return this; },
                json: async () => ({
                    code: 0,
                    data: {
                        items: [
                            { name: CARDS_SECRET_SLOTS.aiKey, value: "sk-legacy-1" },
                            { name: CARDS_SECRET_SLOTS.aiFallbackKey, value: "sk-legacy-fb" },
                            { name: CARDS_SECRET_SLOTS.ankiClientKey, value: "anki-legacy" },
                        ],
                    },
                }),
            });
            const plugin: any = {
                secretHost: host,
                secretFetchFn: fetchFn,
                getSecret: (slot: string) => host.siyuan.config.secrets.items.find((i: any) => i.name === slot)?.value ?? "",
                storageCoordinator: {
                    isSlotReadOnly: () => false,
                    save: vi.fn(async (key: string, data: unknown) => { savedPayloads.push({ key, data }); }),
                },
            };

            await applyTier1PluginStores(plugin, {
                "settings.json": {
                    ...defaultSettings(),
                    aiKey: "sk-legacy-1",
                    aiFallbackKey: "sk-legacy-fb",
                    ankiClientKey: "anki-legacy",
                },
            });

            expect(fetchFn).toHaveBeenCalledTimes(1);
            expect(plugin.settings.aiKey).toBe("sk-legacy-1");
            expect(plugin.settings.aiKeyConfigured).toBe(true);
            expect(plugin.secretSlotBound).toEqual({
                aiKey: true,
                aiFallbackKey: true,
                ankiClientKey: true,
            });
            expect(savedPayloads).toHaveLength(1);
            const persisted = savedPayloads[0].data as any;
            expect(persisted.aiKey).toBe("");
            expect(persisted.aiFallbackKey).toBe("");
            expect(persisted.ankiClientKey).toBe("");
            expect(persisted.aiKeyConfigured).toBe(true);
            expect(persisted.aiFallbackKeyConfigured).toBe(true);
            expect(persisted.ankiClientKeyConfigured).toBe(true);
        });

        it("setSecrets 写入失败时：严禁静默抹除老用户明文密钥，也不得假报 *Configured: true", async () => {
            const host: any = { siyuan: { config: { secrets: { items: [] } } } };
            const fetchFn = vi.fn().mockResolvedValue({
                ok: false,
                status: 500,
                clone() { return this; },
            });
            const plugin: any = {
                secretHost: host,
                secretFetchFn: fetchFn,
                getSecret: () => "",
                storageCoordinator: {
                    isSlotReadOnly: () => false,
                    save: vi.fn(),
                },
            };

            await applyTier1PluginStores(plugin, {
                "settings.json": {
                    ...defaultSettings(),
                    aiKey: "sk-keep-me",
                },
            });

            expect(plugin.settings.aiKey).toBe("sk-keep-me");
            expect(plugin.settings.aiKeyConfigured).toBe(false);
            expect(plugin.secretSlotBound.aiKey).toBe(false);

            const stripped = stripSecretsForStorage(plugin.settings, { boundFields: plugin.secretSlotBound });
            expect(stripped.aiKey).toBe("sk-keep-me");
            expect(stripped.aiKeyConfigured).toBe(false);
        });
    });

    describe("2. [P1-R9-CARDS-1 & P2] Anki Cloze/安全解码/嵌套括号/层级卡组/delimited-qa/card-face/media-refs", () => {
        it("单字段 Anki Cloze 不再问答同源翻倍或遮蔽题干，且转义行首 #/-/>", () => {
            const db = buildAnki2DbBytes(
                [{ guid: "g-single", mid: "m-single-cloze", flds: "# 法国的首都是 {{c1::巴黎}}。" }],
                [{ nid: 1700000000000 }],
            );
            const rawPkg = parseAnkiPackage(buildApkg(db), nodeSqliteAdapter);
            const pkg = {
                ...rawPkg,
                models: [{ id: "m-single-cloze", name: "Cloze", fieldNames: ["Text"], templateNames: ["Cloze"] }],
                notes: [{ guid: "g-single", modelId: "m-single-cloze", tags: [], fields: ["# 法国的首都是 {{c1::巴黎}}。"], sortField: "", mod: 1 }],
                cards: [{ id: "c1", noteGuid: "g-single", deckId: "2059400110", ord: 0, type: 0, queue: 0, due: 0, ivl: 0, factor: 2500, reps: 0, lapses: 0 }],
            };

            const preview = buildImportPreview(pkg);
            expect(preview.cards).toHaveLength(1);
            expect(preview.cards[0].question).toBe("# 法国的首都是 ==巴黎==。");
            expect(preview.cards[0].answer).toBe("");
            expect(preview.cards[0].deckName).toBe("日语::N2");

            const line = composeCardLine(preview.cards[0]);
            expect(line).toBe("\\# 法国的首都是 ==巴黎==。");
            expect(line).not.toContain("==\\# 法国的首都是");

            const md = composeImportMarkdown([
                { ...preview.cards[0], guid: "g-dash", question: "- 列表题 ==答案==" },
                { ...preview.cards[0], guid: "g-quote", question: "> 引述题 ==答案==" },
            ]);
            expect(md).toBe("\\- 列表题 ==答案==\n\n\\> 引述题 ==答案==");

            const paired = pairImportedBlocks(
                [{ id: "b1", content: "# 法国的首都是 ==巴黎==。" }],
                [preview.cards[0]],
            );
            expect(paired.byGuid.get("g-single")).toBe("b1");
        });

        it("parseAnkiPackage 保留 col.decks 中的 :: 层级卡组名", () => {
            const db = buildAnki2DbBytes([{ guid: "g-hier", flds: "问\x1f答" }], [{ nid: 1700000000000 }]);
            const pkg = parseAnkiPackage(buildApkg(db), nodeSqliteAdapter);
            expect(pkg.decks?.some(d => d.name === "日语::N2")).toBe(true);
        });

        it("cleanAnkiField 先安全解码（防御超界码点 RangeError）再剥离 HTML 标签，并兼容嵌套 {} 公式挖空", () => {
            const xss = cleanAnkiField("&lt;script&gt;alert(1)&lt;/script&gt;合法文本 &#99999999; &#x4e2d;");
            expect(xss.text).not.toContain("<script>");
            expect(xss.text).toContain("合法文本");
            expect(xss.text).toContain("中");

            const nested = cleanAnkiField("公式 {{c1::\\frac{1}{2}::分数}} 答案");
            expect(nested.cloze).toBe(true);
            expect(nested.text).toBe("公式 ==\\frac{1}{2}== 答案");
            expect(nested.losses.some(l => l.includes("分数"))).toBe(true);
        });

        it("delimited-qa 移除 slot.title 明文泄题，设置 data-cloze-idx/data-real-answer 并支持逐空点击揭晓", () => {
            const parsed = parseDelimitedQa("面积公式 {{c1::\\frac{1}{2}bh::底乘高}}");
            expect(parsed?.answer).toBe("\\frac{1}{2}bh");

            const upgraded = upgradeLegacyCardToStandard("集合 {{c1::{a, b}}}");
            expect(upgraded?.markdown).toBe("集合 =={a, b}==");

            const host = document.createElement("div");
            host.innerHTML = "<p>首空 {{c1::Paris::首都}} 与次空 {{c1::\\frac{1}{2}}}</p>";
            const changed = maskDelimitedQaInHtml(host);
            expect(changed).toBe(true);

            const marks = Array.from(host.querySelectorAll("mark.lv-masked")) as HTMLElement[];
            expect(marks).toHaveLength(2);
            expect(marks[0].title).not.toContain("Paris");
            expect(marks[0].getAttribute("data-cloze-idx")).toBe("1");
            expect(marks[0].getAttribute("data-real-answer")).toBe("Paris");
            expect(marks[1].getAttribute("data-cloze-idx")).toBe("2");
            expect(marks[1].getAttribute("data-real-answer")).toBe("\\frac{1}{2}");

            const r1 = handleClozeClick(marks[0], host);
            expect(r1).toEqual({ revealed: true, allRevealed: false });
            expect(marks[0].textContent).toBe("Paris");
            const r2 = handleClozeClick(marks[1], host);
            expect(r2).toEqual({ revealed: true, allRevealed: true });
            expect(marks[1].textContent).toBe("\\frac{1}{2}");
        });

        it("card-face & cloze-stepper：公式/图片挖空有 textContent 兜底且 renderUnifiedCardFace 跳过代码块 ==", () => {
            const mathHtml = '<p>公式 <span data-type="mark"><span data-type="inline-math" data-content="E=mc^2"></span></span> 完毕</p>';
            const holder = document.createElement("div");
            holder.innerHTML = maskMarkedAnswersForQuestion(mathHtml);
            const mark = holder.querySelector("span[data-type='mark']") as HTMLElement;
            expect(mark.getAttribute("data-real-answer")).toBe("E=mc^2");
            expect(mark.getAttribute("data-real-html")).toContain("inline-math");
            expect(revealSingleCloze(mark)).toBe(true);
            expect(mark.querySelector('[data-type="inline-math"]')).toBeTruthy();

            const codeFace = renderUnifiedCardFace({ markdown: "判等 `if (a == b)` 属于 ==比较运算==" });
            expect(codeFace.extractedAnswers).toEqual(["比较运算"]);
            expect(codeFace.questionHtml).toContain("<code>if (a == b)</code>");
        });

        it("normalizeMediaRef 兼容 /assets/ 前导斜杠", () => {
            expect(normalizeMediaRef("/assets/diagram.png")).toBe("assets/diagram.png");
            expect(normalizeMediaRef("/assets/sub/pic.jpg?box=nb1")).toBe("assets/sub/pic.jpg?box=nb1");
        });
    });

    describe("3. [P1-R9-CARDS-2 & msg#3893] 块助手深水区与复习区彻底隔离", () => {
        it("卡块退化为普通块时不残留双胶囊僵尸，且识别 custom-lv-question/custom-riff-answer/custom-lv-attr-subtype 并严守 .protyle-attr 零注入", async () => {
            const wysiwyg = document.createElement("div");
            wysiwyg.className = "protyle-wysiwyg";
            document.body.appendChild(wysiwyg);

            const block = document.createElement("div");
            block.setAttribute("data-node-id", "b-attr3");
            block.setAttribute("data-type", "NodeParagraph");
            block.setAttribute("custom-lv-question", "属性题干");
            block.getBoundingClientRect = () => ({ top: 100, left: 40, right: 640, bottom: 140, width: 600, height: 40, x: 40, y: 100, toJSON: () => ({}) } as DOMRect);
            const attr = document.createElement("div");
            attr.className = "protyle-attr";
            block.appendChild(attr);
            wysiwyg.appendChild(block);

            const svc = startEditorQaService({
                targetContainer: wysiwyg,
                onEditQuestion: vi.fn(),
                isEnabled: () => true,
            });
            block.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
            expect(attr.childElementCount).toBe(0);
            expect(document.querySelectorAll("#lv-cards-floating-pill.lv-card-badge-pill--card")).toHaveLength(1);

            // 模拟卡片退化为普通块后再悬浮触发普通胶囊复用
            block.removeAttribute("custom-lv-question");
            block.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
            const pills = document.querySelectorAll(".lv-card-badge-pill");
            expect(pills).toHaveLength(1);
            expect(pills[0].classList.contains("lv-card-badge-pill--ordinary")).toBe(true);
            expect(attr.childElementCount).toBe(0);

            // 动态添加 custom-riff-answer 属性块并悬停
            const block2 = document.createElement("div");
            block2.setAttribute("data-node-id", "b-ans-only");
            block2.setAttribute("custom-riff-answer", "背面答案");
            block2.getBoundingClientRect = () => ({ top: 160, left: 40, right: 640, bottom: 200, width: 600, height: 40, x: 40, y: 160, toJSON: () => ({}) } as DOMRect);
            const attr2 = document.createElement("div");
            attr2.className = "protyle-attr";
            block2.appendChild(attr2);
            wysiwyg.appendChild(block2);
            block2.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
            expect(document.querySelectorAll("#lv-cards-floating-pill.lv-card-badge-pill--card")).toHaveLength(1);
            expect(attr2.childElementCount).toBe(0);
            expect(wysiwyg.querySelectorAll(".lv-card-badge-pill")).toHaveLength(0);

            svc.dispose();
        });

        it("onTitleEditEvent 遵守总开关门控", () => {
            const onEdit = vi.fn();
            let enabled = false;
            const svc = startEditorQaService({
                onEditQuestion: onEdit,
                isEnabled: () => enabled,
            });
            document.dispatchEvent(new CustomEvent("flashcard-title-edit", { detail: { blockId: "blk-off" } }));
            expect(onEdit).not.toHaveBeenCalled();
            enabled = true;
            document.dispatchEvent(new CustomEvent("flashcard-title-edit", { detail: { blockId: "blk-on" } }));
            expect(onEdit).toHaveBeenCalledWith("blk-on");
            svc.dispose();
        });

        it("[msg#3893] 复习区 .lv-review .lv-card-content 内即使有 [data-node-id][custom-riff-decks]，editor-qa-service 也 100% 忽略", () => {
            const reviewRoot = document.createElement("div");
            reviewRoot.className = "lv-review";
            const cardContent = document.createElement("div");
            cardContent.className = "lv-card-content lv-masked lv-cloze-clickable";
            const embeddedBlock = document.createElement("div");
            embeddedBlock.setAttribute("data-node-id", "2026111323-fake");
            embeddedBlock.setAttribute("custom-riff-decks", "deck-1");
            const attr = document.createElement("div");
            attr.className = "protyle-attr";
            embeddedBlock.appendChild(attr);
            cardContent.appendChild(embeddedBlock);
            reviewRoot.appendChild(cardContent);
            document.body.appendChild(reviewRoot);

            const onOpenBam = vi.fn();
            const svc = startEditorQaService({
                targetContainer: document.body,
                onEditQuestion: vi.fn(),
                onOpenBlockActions: onOpenBam,
                isEnabled: () => true,
            });
            svc.scan(document);
            embeddedBlock.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));

            expect(attr.querySelector(".lv-card-badge-pill")).toBeNull();
            expect(decorateEditorBlock(embeddedBlock, vi.fn(), onOpenBam)).toBe(false);
            expect(onOpenBam).not.toHaveBeenCalled();

            // 复习区 HTML 清洗会移除 .protyle-attr 与 custom-* 属性
            const clean = sanitizeReviewCardDomHtml(cardContent.innerHTML);
            expect(clean).not.toContain("protyle-attr");
            expect(clean).not.toContain("custom-riff-decks");

            svc.dispose();
        });

        it("[msg#3893] 点击复习区挖空（普通 mark 与 delimited-qa）100% 揭晓并可阻止冒泡", () => {
            const card = document.createElement("div");
            card.innerHTML = maskMarkedAnswersForQuestion('<p>答案是 <span data-type="mark">间隔重复</span></p>');
            document.body.appendChild(card);

            const mark = card.querySelector("span[data-type='mark']") as HTMLElement;
            const res = handleCardContentClick(mark, false, card, true);
            expect(res?.type).toBe("cloze-reveal");
            expect(mark.textContent).toBe("间隔重复");

            // 当 allowClozeReveal = false（选择题/判断题）时点击不揭晓
            const card2 = document.createElement("div");
            card2.innerHTML = maskMarkedAnswersForQuestion('<p>答案是 <span data-type="mark">不可点</span></p>');
            const mark2 = card2.querySelector("span[data-type='mark']") as HTMLElement;
            expect(handleCardContentClick(mark2, false, card2, false)).toBeNull();
            expect(mark2.classList.contains("lv-step-revealed")).toBe(false);
        });

        it("只读文档禁写并过滤写动作；双分屏同文档优先激活窗；AV 块识别为 av/isAv", async () => {
            const wndLeft = document.createElement("div");
            wndLeft.className = "layout__wnd";
            const protyleLeft = document.createElement("div");
            protyleLeft.className = "protyle";
            const wyLeft = document.createElement("div");
            wyLeft.className = "protyle-wysiwyg";
            const blkLeft = document.createElement("div");
            blkLeft.setAttribute("data-node-id", "shared-id-1");
            blkLeft.textContent = "左屏文本";
            wyLeft.appendChild(blkLeft);
            protyleLeft.appendChild(wyLeft);
            wndLeft.appendChild(protyleLeft);

            const wndRight = document.createElement("div");
            wndRight.className = "layout__wnd layout__wnd--active";
            const protyleRight = document.createElement("div");
            protyleRight.className = "protyle";
            const wyRight = document.createElement("div");
            wyRight.className = "protyle-wysiwyg";
            wyRight.setAttribute("contenteditable", "false");
            const blkRight = document.createElement("div");
            blkRight.setAttribute("data-node-id", "shared-id-1");
            blkRight.setAttribute("data-type", "NodeAttributeView");
            blkRight.textContent = "右屏AV";
            wyRight.appendChild(blkRight);
            protyleRight.appendChild(wyRight);
            wndRight.appendChild(protyleRight);

            document.body.append(wndLeft, wndRight);

            const activeFound = findActiveProtyleBlockElement("shared-id-1");
            expect(activeFound).toBe(blkRight);
            expect(isBlockElementReadOnly(blkRight)).toBe(true);
            expect(inferBlockKindFromElement(blkRight)).toBe("av");

            const snap = await buildBlockSnapshot("shared-id-1");
            expect(snap.blockKind).toBe("av");
            expect(snap.isAv).toBe(true);
            expect(snap.isReadOnly).toBe(true);

            const filtered = resolveBlockActions(snap, {});
            expect(filtered.some(a => a.id === "edit-card-qa")).toBe(false);
            expect(filtered.some(a => a.id === "morph-block-type")).toBe(false);
            expect(filtered.some(a => a.id === "copy-block-id")).toBe(true);

            const openCardQuestionDialog = vi.fn();
            const editAction = BLOCK_ACTIONS.find(a => a.id === "edit-card-qa")!;
            await executeBlockAction(editAction, "shared-id-1", {
                i18n: {},
                openCardQuestionDialog,
                openDeckPicker: vi.fn(),
                makeClozeCard: vi.fn(),
                openOcclusionFlow: vi.fn(),
                addInboxItems: vi.fn(() => 0),
                removeCardsFromDeck: vi.fn(),
                addDocToReview: vi.fn(),
                removeDocFromReview: vi.fn(),
            }, undefined, snap);
            expect(openCardQuestionDialog).not.toHaveBeenCalled();

            // 额外验证 custom-sy-readonly 与 custom-siyuan-readonly 均判为只读
            const blkSyRo = document.createElement("div");
            blkSyRo.setAttribute("custom-sy-readonly", "true");
            expect(isBlockElementReadOnly(blkSyRo)).toBe(true);
            const blkSiyuanRo = document.createElement("div");
            blkSiyuanRo.setAttribute("custom-siyuan-readonly", "1");
            expect(isBlockElementReadOnly(blkSiyuanRo)).toBe(true);
        });

        it("ReviewOcclusionOverlay 在答案态允许点击穿透打开灯箱", () => {
            const view = render(ReviewOcclusionOverlay, {
                occl: { v: 1, rects: [{ x: 0.1, y: 0.1, w: 0.3, h: 0.3 }] },
                occlBox: { l: 0, t: 0, w: 200, h: 100 },
                showAnswer: true,
            });
            const svg = view.container.querySelector(".lv-occl-overlay") as SVGElement;
            expect(svg.style.pointerEvents).toBe("none");
        });
    });

    describe("4. [P1-R9-CARDS-3] 联合还原丢弃脏定时器、生命周期重启用、快捷键/i18n/AI/打印/撤销清洗", () => {
        it("restoreData 还原写盘后丢弃挂起定时器，严禁旧内存覆盖刚还原的磁盘且过滤非白名单键", async () => {
            const disk: Record<string, unknown> = {
                "settings.json": { dailyReviewTarget: 100 },
            };
            let hasPending = true;
            let flushedOldMemory = false;
            let discarded = false;
            const reloadedWith: Array<{ keys: string[]; discardPending?: boolean }> = [];

            const coordinator = createStorageCoordinator({
                loadData: async (k) => disk[k],
                saveData: async (k, v) => { disk[k] = v; },
                getIsUnloading: () => false,
                triggerSettingsSave: async () => { flushedOldMemory = true; },
                discardPendingTimers: () => { hasPending = false; discarded = true; },
                hasPendingTimers: () => hasPending,
                reloadLocalStoresBounded: async (keys, opts) => {
                    reloadedWith.push({ keys, discardPending: opts?.discardPending });
                },
            });

            const ok = await coordinator.restoreData({
                "settings.json": { dailyReviewTarget: 42 },
                "evil-unknown-file.json": { hack: true },
            });
            expect(ok).toBe(true);
            expect(discarded).toBe(true);
            expect(flushedOldMemory).toBe(false);
            expect(disk["settings.json"]).toEqual({ dailyReviewTarget: 42 });
            expect(disk["evil-unknown-file.json"]).toBeUndefined();
            expect(reloadedWith).toEqual([{ keys: ["settings.json"], discardPending: true }]);
            expect(ALL_STORE_KEYS.length).toBeGreaterThan(0);
        });

        it("LvCardsPlugin 支持卸载后再重载，uninstall() await onunload()", async () => {
            const plugin = new LvCardsPlugin({ app: {}, name: "siyuan-lv-cards" } as any);
            plugin.i18n = {} as any;
            plugin.loadData = vi.fn().mockResolvedValue(null);
            plugin.saveData = vi.fn().mockResolvedValue(undefined);
            plugin.addIcons = vi.fn();
            plugin.addTopBar = vi.fn(() => document.createElement("div"));
            plugin.addCommand = vi.fn();
            plugin.addTab = vi.fn();
            plugin.eventBus = { on: vi.fn(), off: vi.fn(), emit: vi.fn() } as any;

            await plugin.onload();
            expect(plugin.isUnloading).toBe(false);
            expect(plugin.isUnloaded).toBe(false);

            await plugin.onunload();
            expect(plugin.isUnloading).toBe(true);
            expect(plugin.isUnloaded).toBe(true);
            expect(plugin.disposerRegistry.isDisposed).toBe(true);

            // 停用再启用：重新 onload 必须重建 disposerRegistry 并复位卸载标志
            await plugin.onload();
            expect(plugin.isUnloading).toBe(false);
            expect(plugin.isUnloaded).toBe(false);
            expect(plugin.disposerRegistry.isDisposed).toBe(false);

            await plugin.uninstall();
            expect(plugin.isUnloaded).toBe(true);
        });

        it("i18n 字典补齐 refresh、非空 ttsVoiceHint/Placeholder，无键值差异，且用户文案去除生硬 FSRS", () => {
            expect((zhCN as any).refresh).toBeTruthy();
            expect((enUS as any).refresh).toBeTruthy();
            expect(zhCN.settings.ttsVoiceHint.length).toBeGreaterThan(0);
            expect(zhCN.settings.ttsVoiceDefaultPlaceholder.length).toBeGreaterThan(0);
            expect(enUS.settings.ttsVoiceHint.length).toBeGreaterThan(0);
            expect(enUS.settings.ttsVoiceDefaultPlaceholder.length).toBeGreaterThan(0);
            expect(zhCN.review.suspendedToast).not.toContain("FSRS");
            expect(zhCN.review.retireCardDesc).not.toContain("FSRS");
            expect(zhCN.review.retireCardDone).not.toContain("FSRS");
            expect(zhCN.review.cardDismissed).not.toContain("FSRS");
            expect(enUS.review.suspendedToast).not.toContain("FSRS");
            expect(enUS.review.retireCardDesc).not.toContain("FSRS");
            expect(enUS.review.retireCardDone).not.toContain("FSRS");
            expect(enUS.review.cardDismissed).not.toContain("FSRS");
            const reviewSvelte = fs.readFileSync(path.resolve(__dirname, "..", "src", "ui", "review.svelte"), "utf-8");
            expect(reviewSvelte).not.toContain("FSRS 进度");
            expect(reviewSvelte).not.toContain("FSRS 排期");
        });

        it("aiChat 在 lvAi.getConfig() 已剥离明文 apiKey 且 hasSecret=true 时仍可正常发起请求", async () => {
            const spyChat = vi.spyOn(lvAi, "chat").mockResolvedValue({ content: "ok", provider: "custom", model: "m" } as any);
            vi.spyOn(lvAi, "getConfig").mockReturnValue({ endpoint: "https://api.example.com/v1", model: "gpt-4o-mini", hasSecret: true } as any);

            const out = await aiChat({ mode: "custom", endpoint: "https://api.example.com/v1", apiKey: "", model: "gpt-4o-mini" }, "sys", "usr");
            expect(out).toBe("ok");
            expect(spyChat).toHaveBeenCalledTimes(1);
        });

        it("index.scss @media print 隐藏 .lv-card-badge-pill 且不污染宿主全局 button；ai-wizard 含 IME 守卫", () => {
            const scss = fs.readFileSync(path.resolve(__dirname, "..", "src", "index.scss"), "utf-8");
            expect(scss).toMatch(/@media print\s*\{[\s\S]*\.lv-card-badge-pill/);
            expect(scss).not.toMatch(/@media print\s*\{[^}]*\bbutton\b/);

            const wiz = fs.readFileSync(path.resolve(__dirname, "..", "src", "ui", "ai-wizard.svelte"), "utf-8");
            expect(wiz).toContain("e.isComposing || e.keyCode === 229");
        });

        it("purgeCardFromReviewHistory 清洗撤销栈中已取消制卡或已删块卡片的快照与队列引用", () => {
            const stack: any[] = [
                {
                    current: { cardID: "c1", blockID: "b1" },
                    queue: [{ cardID: "c1", blockID: "b1" }, { cardID: "c2", blockID: "b2" }],
                    pendingRequeues: [{ card: { cardID: "c1", blockID: "b1" }, readyAt: 1 }],
                },
                {
                    current: { cardID: "c2", blockID: "b2" },
                    queue: [{ cardID: "c1", blockID: "b1" }, { cardID: "c2", blockID: "b2" }],
                    pendingRequeues: [{ card: { cardID: "c1", blockID: "b1" }, readyAt: 1 }],
                },
            ];
            const cleaned = purgeCardFromReviewHistory(stack, "c1", "b1");
            expect(cleaned).toHaveLength(1);
            expect(cleaned[0].current.cardID).toBe("c2");
            expect(cleaned[0].queue.map((x: any) => x.cardID)).toEqual(["c2"]);
            expect(cleaned[0].pendingRequeues).toHaveLength(0);
        });

        it("保存闪卡独立设置未修改块动作偏好时，不覆写资产库刚写入 lv_block_action_store_v1 的配置", async () => {
            const assetStore = {
                version: 1,
                enabledActionIds: ["edit-card-qa", "copy-block-ref"],
                pinnedActionIds: ["copy-block-ref"],
                updatedAt: Date.now(),
            };
            localStorage.setItem("lv_block_action_store_v1", JSON.stringify(assetStore));
            const saveSpy = vi.spyOn(lvBlockAssistant, "saveStoreConfig");

            const plugin = new LvCardsPlugin({ app: {}, name: "siyuan-lv-cards" } as any);
            plugin.i18n = { settingsTitle: "设置", settingsSaved: "已保存" } as any;
            plugin.settings = defaultSettings();
            plugin.saveSettingsNow = vi.fn(async () => undefined);

            const chunkLoaders = await import("../src/bootstrap/chunk-loaders");
            vi.spyOn(chunkLoaders, "loadSettingsPanel").mockResolvedValue((() => undefined) as any);
            const { openPluginSettingsDialog } = await import("../src/bootstrap/dialog-actions");
            const dialogModule = await import("../src/libs/dialog");
            let capturedCtx: any;
            vi.spyOn(dialogModule, "svelteDialog").mockImplementation((args: any) => {
                capturedCtx = args.props.ctx;
                return { close: vi.fn(), dialog: { element: document.createElement("div") } as any, component: { destroy: vi.fn() } };
            });

            await openPluginSettingsDialog(plugin);
            expect(capturedCtx).toBeDefined();
            // 模拟资产库在设置弹窗打开期间修改了配置
            const updatedAssetStore = {
                version: 1,
                enabledActionIds: ["edit-card-qa"],
                pinnedActionIds: ["edit-card-qa"],
                updatedAt: Date.now() + 1000,
            };
            localStorage.setItem("lv_block_action_store_v1", JSON.stringify(updatedAssetStore));

            await capturedCtx.save({ ...capturedCtx.settings, dailyNewTarget: 33 });
            expect(saveSpy).not.toHaveBeenCalled();
            expect(JSON.parse(localStorage.getItem("lv_block_action_store_v1")!).enabledActionIds).toEqual(["edit-card-qa"]);
        });
    });
});
