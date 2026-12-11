/**
 * W1 发版前 P1 止血 · 数据 / 原生事件回归单（Gemini 终审 P1-A1 + P1-A2）
 *
 * A1 外部收卡 null 容错：
 *   私有 JSON 文件正文是字面量 null（历史 saveData(null) 残留）时按空记录回退，
 *   `readAllStores`/启动路径不再报 `load external-card-intake-v1.json failed: Invalid private JSON document`，
 *   外部收卡仍能正常建立第一条记录。
 *
 * A2 原生评分 blockID 污染：
 *   未收到 shown 事件且 sourceID/cardID 是实体 UUID 时，评分不得把 UUID 当块 ID 写进
 *   cardBlockRegistry 或 revlog.blockID；正常 shown 之后仍能正确映射到真实块。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readPluginJsonFile } from "../src/api/plugin-json-file";
import { readAllPluginStores } from "../src/bootstrap/storage-loader";
import { INTAKE_JOURNAL, createExternalCardIntake } from "../src/core/external-card-intake";
import {
    lookupCardBlockID,
    normalizeFlashcardV2CardShown,
    normalizeFlashcardV2RatingCompleted,
    registerCardBlockID,
    resetCardBlockRegistry,
    resolveNativeBlockID,
} from "../src/core/native-events";

const BLOCK_A = "20260101120000-aaaaaaa";
const BLOCK_B = "20260101120001-bbbbbbb";
const BLOCK_C = "20260101120002-ccccccc";
const CARD_UUID = "8f2c1d4e-9a3b-4c5d-8e7f-1a2b3c4d5e6f";
const SOURCE_UUID = "1b7e4c92-3f5a-4d68-9c0e-2a6d8b7f5e31";

const respond = (body: string, status = 200) => (async () => new Response(body, { status })) as any;

beforeEach(() => resetCardBlockRegistry());

describe("A1 私有 JSON 文件 null 容错", () => {
    it("正文为字面量 null 时按空记录返回 null，不抛 Invalid private JSON document", async () => {
        expect(await readPluginJsonFile("siyuan-lv-cards", INTAKE_JOURNAL, respond("null"))).toBeNull();
        expect(await readPluginJsonFile("siyuan-lv-cards", INTAKE_JOURNAL, respond(" null \n"))).toBeNull();
    });

    it("空响应体/空 JSON 字符串仍是损坏读，继续拒绝（容错不放宽）", async () => {
        await expect(readPluginJsonFile("siyuan-lv-cards", INTAKE_JOURNAL, respond(""))).rejects.toThrow();
        await expect(readPluginJsonFile("siyuan-lv-cards", INTAKE_JOURNAL, respond('""'))).rejects.toThrow();
        await expect(readPluginJsonFile("siyuan-lv-cards", INTAKE_JOURNAL, respond("[]"))).rejects.toThrow();
    });

    it("readAllStores（启动路径）读 null 文件不再产生 load ... failed", async () => {
        const stores = await readAllPluginStores(
            (key) => (key === INTAKE_JOURNAL
                ? readPluginJsonFile("siyuan-lv-cards", INTAKE_JOURNAL, respond("null"))
                : Promise.resolve(null)),
            [INTAKE_JOURNAL],
        );
        expect(stores[INTAKE_JOURNAL]).toBeNull();
    });

    it("空日志（null / 空串 / 字符串 \"null\"）下外部收卡仍能正常建卡并落库", async () => {
        for (const empty of [null, "", undefined, "null"]) {
            const saved: any[] = [];
            const intake = createExternalCardIntake({
                load: async () => empty,
                save: async (journal) => { saved.push(structuredClone(journal)); },
                targetNotebook: async () => "nb",
                find: async () => null,
                create: async () => "new-doc",
                attrs: async () => {},
                firstBlock: async () => "child-block",
                ensureDeck: async () => "deck",
                enroll: async () => {},
                inbox: async () => {},
            });
            const res = await intake({ content: `Atomic ${String(empty)}`, requestId: `r-${String(empty)}` }, "atomic");
            expect(res.ok).toBe(true);
            expect(res.ok && res.data.blockID).toBe("child-block");
            expect(saved.length).toBeGreaterThan(0);
            expect(saved[saved.length - 1]).toMatchObject({ v: 1 });
            expect(saved[saved.length - 1].entries.length).toBe(1);
        }
    });
});

describe("A2 原生评分 blockID 不落 UUID", () => {
    it("只有 UUID 形态的 sourceID 时 blockID 为空", () => {
        const ev = normalizeFlashcardV2RatingCompleted({
            cardID: CARD_UUID,
            sourceID: SOURCE_UUID,
            rating: "good",
            ts: 1000,
        });
        expect(ev?.blockID).toBe("");
        expect(ev?.sourceID).toBe(SOURCE_UUID);
        expect(ev?.cardID).toBe(CARD_UUID);
    });

    it("显式 blockID 字段仍按内核权威采信；兜底路径（卡片/卡源/索引）不采信 UUID", () => {
        // 内核把字段明确标成 blockID 时不二次猜测；被污染的是「猜出来」的兜底路径。
        expect(resolveNativeBlockID({ blockID: BLOCK_C }, CARD_UUID, SOURCE_UUID)).toBe(BLOCK_C);
        expect(resolveNativeBlockID({}, CARD_UUID, SOURCE_UUID)).toBe("");
        expect(resolveNativeBlockID({}, CARD_UUID, BLOCK_C)).toBe(BLOCK_C);
    });

    it("UUID 形态的卡 ID 不进登记表，shown 事件也不留脏块", () => {
        registerCardBlockID(CARD_UUID, SOURCE_UUID);
        expect(lookupCardBlockID(CARD_UUID)).toBe("");
        const shown = normalizeFlashcardV2CardShown({ cardID: CARD_UUID, sourceID: SOURCE_UUID });
        expect(shown?.blockID).toBeUndefined();
        expect(lookupCardBlockID(CARD_UUID)).toBe("");
    });

    it("cardID→blockID 查询口（v2SourceIndex 适配器）只采纳块形状的值", () => {
        const index: Record<string, string> = { [CARD_UUID]: SOURCE_UUID, "card-with-block": BLOCK_B };
        const lookup = { get: (cardID: string) => index[cardID] };
        expect(resolveNativeBlockID({}, CARD_UUID, SOURCE_UUID, lookup)).toBe("");
        expect(resolveNativeBlockID({}, "card-with-block", SOURCE_UUID, lookup)).toBe(BLOCK_B);
        // Map 形态仍然可用（历史调用方）
        expect(resolveNativeBlockID({}, "card-with-block", "", new Map([["card-with-block", BLOCK_B]]))).toBe(BLOCK_B);
    });

    it("收到 shown 事件后仍能正确映射真实块", () => {
        normalizeFlashcardV2CardShown({ cardID: CARD_UUID, sourceID: SOURCE_UUID, blockID: BLOCK_A });
        expect(lookupCardBlockID(CARD_UUID)).toBe(BLOCK_A);
        expect(normalizeFlashcardV2RatingCompleted({ cardID: CARD_UUID, rating: 3 })?.blockID).toBe(BLOCK_A);
        expect(normalizeFlashcardV2RatingCompleted({ cardID: CARD_UUID, sourceID: SOURCE_UUID, rating: 4 })?.blockID).toBe(BLOCK_A);
    });

    it("到期卡内部身份（v2-adapter 组卡）仍用卡源实体 ID 站位，但落库前被写边界收口", async () => {
        // 组卡契约不变：没有真实块引用的 V2 卡 blockID = 卡源实体 UUID，v2HasBlockRef=false。
        // 保证「不污染 revlog」的是 appendRevlog 的写边界，不是把内部身份改空（那会打乱卡身份消费方）。
        const { SessionLifecycleService } = await import("../src/bootstrap/session-lifecycle");
        const plugin = {
            settings: { checkinItemId: "", dailyReviewTarget: 20, leechThreshold: 8 },
            revlog: { entries: [], days: {}, cards: {} },
            revlogMutationVersion: 0,
            storageCoordinator: { save: vi.fn(async () => undefined) },
            eventBus: { emit: vi.fn() },
            getRevlogBlockIndex: () => ({ reviewedSet: new Set(), lapsesMap: {}, blockLastTs: {} }),
            refreshDueBadge: vi.fn(),
            showNotice: vi.fn(),
            v2SourceIndex: { getBlockIDByCardID: () => "" },
        } as any;
        const svc = new SessionLifecycleService(plugin);
        vi.spyOn(svc, "syncTodayReviewToCheckin").mockResolvedValue(undefined);

        // 插件引擎评分：复习页直接把 current.blockID（此处为卡源 UUID）交给 appendRevlog
        svc.appendRevlog({ cardID: CARD_UUID, deckID: "deck-1", blockID: SOURCE_UUID, rating: 3, source: "plugin" });
        expect(plugin.revlog.entries.at(-1)?.blockID).toBe("");

        // 合成卡源（图片遮挡 lv-occlusion-<blockID>）同样不落库
        svc.appendRevlog({ cardID: CARD_UUID, deckID: "deck-1", blockID: `lv-occlusion-${BLOCK_A}`, rating: 3, source: "plugin" });
        expect(plugin.revlog.entries.at(-1)?.blockID).toBe("");

        // 真实块 ID 照常写入（含首尾空白被归一化；历史非块形状的兼容 ID 不扩大拦截）
        svc.appendRevlog({ cardID: CARD_UUID, deckID: "deck-1", blockID: ` ${BLOCK_A} `, rating: 3, source: "plugin" });
        expect(plugin.revlog.entries.at(-1)?.blockID).toBe(BLOCK_A);
        svc.appendRevlog({ cardID: CARD_UUID, deckID: "deck-1", blockID: "block-compat-1", rating: 3, source: "plugin" });
        expect(plugin.revlog.entries.at(-1)?.blockID).toBe("block-compat-1");
    });

    it("端到端：未收到 shown 且 sourceID 为 UUID 时 revlog.blockID 为空", async () => {
        const { SessionLifecycleService } = await import("../src/bootstrap/session-lifecycle");
        const plugin = {
            settings: { checkinItemId: "", dailyReviewTarget: 20, leechThreshold: 8 },
            revlog: { entries: [], days: {}, cards: {} },
            revlogMutationVersion: 0,
            storageCoordinator: { save: vi.fn(async () => undefined) },
            eventBus: { emit: vi.fn() },
            getRevlogBlockIndex: () => ({ reviewedSet: new Set(), lapsesMap: {}, blockLastTs: {} }),
            refreshDueBadge: vi.fn(),
            showNotice: vi.fn(),
            // 索引还没就绪 / 索引里存的也是实体 UUID
            v2SourceIndex: { getBlockIDByCardID: () => SOURCE_UUID },
        } as any;
        const svc = new SessionLifecycleService(plugin);
        const checkinSpy = vi.spyOn(svc, "syncTodayReviewToCheckin").mockResolvedValue(undefined);

        svc.onV2RatingCompleted(new CustomEvent("flashcard-review-rating-completed", {
            detail: { cardID: CARD_UUID, sourceID: SOURCE_UUID, rating: "good", reviewMode: "normal", eventID: "ev-p1-1", ts: 1_700_000_000_000 },
        }));
        await Promise.resolve();

        expect(plugin.revlog.entries.length).toBe(1);
        expect(plugin.revlog.entries[0].blockID).toBe("");
        expect(checkinSpy).toHaveBeenCalledTimes(1);
    });

    it("端到端：shown 事件登记真实块后，评分写入正确 blockID", async () => {
        const { SessionLifecycleService } = await import("../src/bootstrap/session-lifecycle");
        const plugin = {
            settings: { checkinItemId: "", dailyReviewTarget: 20, leechThreshold: 8 },
            revlog: { entries: [], days: {}, cards: {} },
            revlogMutationVersion: 0,
            storageCoordinator: { save: vi.fn(async () => undefined) },
            eventBus: { emit: vi.fn() },
            getRevlogBlockIndex: () => ({ reviewedSet: new Set(), lapsesMap: {}, blockLastTs: {} }),
            refreshDueBadge: vi.fn(),
            showNotice: vi.fn(),
            v2SourceIndex: { getBlockIDByCardID: (cardID: string) => (cardID === CARD_UUID ? BLOCK_A : "") },
        } as any;
        const svc = new SessionLifecycleService(plugin);
        vi.spyOn(svc, "syncTodayReviewToCheckin").mockResolvedValue(undefined);

        // 未收到 shown 事件：运行时也靠 v2SourceIndex 补全真实块
        svc.onV2RatingCompleted(new CustomEvent("flashcard-review-rating-completed", {
            detail: { cardID: CARD_UUID, sourceID: SOURCE_UUID, rating: "good", reviewMode: "normal", eventID: "ev-p1-2", ts: 1_700_000_001_000 },
        }));
        await Promise.resolve();
        expect(plugin.revlog.entries.at(-1)?.blockID).toBe(BLOCK_A);

        // 收到 shown 事件后同样正确
        svc.onV2CardShown(new CustomEvent("flashcard-review-card-shown", {
            detail: { cardID: CARD_UUID, sourceID: SOURCE_UUID, blockID: BLOCK_A },
        }));
        svc.onV2RatingCompleted(new CustomEvent("flashcard-review-rating-completed", {
            detail: { cardID: CARD_UUID, sourceID: SOURCE_UUID, rating: "easy", reviewMode: "normal", eventID: "ev-p1-3", ts: 1_700_000_002_000 },
        }));
        await Promise.resolve();
        expect(plugin.revlog.entries.at(-1)?.blockID).toBe(BLOCK_A);
    });
});
