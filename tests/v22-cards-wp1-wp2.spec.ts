import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
    LV_CARDS_IMPORT_LIMITS,
    normalizeImportedLvCard,
    parseLvCardsPackage,
    planLvCardImportBatches,
} from "../src/core/lvcards-package";
import { dispatchCardReviewedEvent } from "../src/core/bridge-read-service";

const read = (rel: string) => readFileSync(resolve(import.meta.dirname, "..", rel), "utf8");

describe("v2026.12.22 闪卡 WP1/WP2 契约锁", () => {
    it("A-C-03: 390 移动仪表盘主控件（刷新/开始复习/卡组主钮）≥44px；可用时间胶囊按 topic#203（孙堃 msg#23143）收为 30px 紧凑胶囊", () => {
        const dash = read("src/ui/dashboard.svelte");
        const block = dash.slice(dash.indexOf("@media (max-width: 780px), (pointer: coarse) {"));
        expect(block).not.toBe("");
        // 主动作保持 44px !important；可用时间胶囊收为 30px 视觉消除 145×46px 膨胀
        expect(block).toMatch(/\.lv-btn-action\s*\{\s*min-height:\s*44px !important;/);
        expect(block).toMatch(/\.lv-hero-budget-pill\s*\{[\s\S]*?min-height:\s*30px !important;/);
        expect(block).toMatch(/\.lv-hero-budget-pill\s+\.lv-hero-budget-select\s*\{[\s\S]*?min-height:\s*28px !important;/);
        expect(block).toMatch(/\.lv-hero-cta :global\(\.b3-button\)\s*\{\s*height:\s*auto !important;\s*min-height:\s*44px !important;/);
        expect(block).toMatch(/\.lv-today-deck-main-btn\s*\{\s*min-height:\s*44px !important;/);
        expect(block).toMatch(/\.lv-deck-quick-btn\s*\{\s*min-height:\s*44px !important;/);
    });

    it("A-C-05: .lvcards 数量/单卡/总长/包体上限均在解析阶段拒绝", () => {
        const makeRaw = (cards: Array<{ markdown: string; id?: string }>) =>
            JSON.stringify({ format: "lvcards.v1", deck: { name: "上限测试" }, cards });

        const overCount = parseLvCardsPackage(makeRaw(
            Array.from({ length: LV_CARDS_IMPORT_LIMITS.maxCards + 1 }, (_, i) => ({ id: `c${i}`, markdown: "Q ==A==" })),
        ));
        expect(overCount.ok).toBe(false);
        if (!overCount.ok) expect(overCount.error).toContain("卡片数量超过上限");

        const overSingle = parseLvCardsPackage(makeRaw([
            { id: "big", markdown: "a".repeat(LV_CARDS_IMPORT_LIMITS.maxCardMarkdownChars + 1) },
        ]));
        expect(overSingle.ok).toBe(false);
        if (!overSingle.ok) expect(overSingle.error).toContain("单卡上限");

        const perCard = "a".repeat(LV_CARDS_IMPORT_LIMITS.maxCardMarkdownChars);
        const cardsOverTotal = Array.from(
            { length: Math.ceil(LV_CARDS_IMPORT_LIMITS.maxTotalMarkdownChars / perCard.length) + 1 },
            (_, i) => ({ id: `t${i}`, markdown: perCard }),
        );
        const overTotal = parseLvCardsPackage(makeRaw(cardsOverTotal));
        expect(overTotal.ok).toBe(false);
        if (!overTotal.ok) expect(overTotal.error).toContain("总长度超过上限");

        const overPackage = parseLvCardsPackage(" ".repeat(LV_CARDS_IMPORT_LIMITS.maxPackageChars + 1));
        expect(overPackage.ok).toBe(false);
        if (!overPackage.ok) expect(overPackage.error).toContain("体积超过上限");
    });

    it("A-C-05: 导入批次按卡数与字符双上限切分", () => {
        const cards = Array.from({ length: 450 }, (_, i) => ({ id: `c${i}`, markdown: `Q${i} ==A${i}==` }));
        const batches = planLvCardImportBatches(cards);
        expect(batches.map(b => b.length)).toEqual([200, 200, 50]);

        const bigCards = [
            { id: "a", markdown: "x".repeat(60) },
            { id: "b", markdown: "y".repeat(60) },
            { id: "c", markdown: "z".repeat(10) },
        ];
        const byChars = planLvCardImportBatches(bigCards, { maxCards: 200, maxChars: 100 });
        expect(byChars.map(b => b.map(c => c.id))).toEqual([["a"], ["b", "c"]]);
    });

    it("A-E-03: 闪卡解析/规范化保留考试题源属性（custom-exam-qid/card-qid/source-id）", () => {
        const pkg = {
            format: "lvcards.v1",
            deck: { name: "联动包" },
            cards: [
                {
                    id: "q-renamed-1",
                    markdown: "题目 ==答案==",
                    extraAttrs: {
                        "custom-exam-qid": "imp-bank-q1",
                        "custom-exam-card-qid": "imp-bank-q1",
                        "custom-exam-source-id": "orig-qid-1",
                    },
                },
            ],
        };
        const parsed = parseLvCardsPackage(JSON.stringify(pkg));
        expect(parsed.ok).toBe(true);
        if (!parsed.ok) return;
        const extraAttrs = parsed.package.cards[0].extraAttrs;
        expect(extraAttrs).toEqual({
            "custom-exam-qid": "imp-bank-q1",
            "custom-exam-card-qid": "imp-bank-q1",
            "custom-exam-source-id": "orig-qid-1",
        });
        const normalized = normalizeImportedLvCard(parsed.package.cards[0]);
        expect(normalized.card.extraAttrs).toEqual(extraAttrs);
        expect(normalized.attrs).toEqual(extraAttrs);
    });

    it("A-E-01: lv-cards:reviewed 载荷携带稳定 operationID/eventID/qid 并优先用作幂等键", () => {
        const dispatchSpy = vi.spyOn(window, "dispatchEvent");
        try {
            dispatchCardReviewedEvent({
                cardID: "card-1",
                deckID: "deck-1",
                blockID: "block-1",
                rating: 3,
                source: "native",
                ts: 1791045009999,
                qid: "q-external-1",
                operationID: "op-123",
                eventID: "evt-456",
            });
            const first = dispatchSpy.mock.calls[0][0] as CustomEvent;
            expect(first.type).toBe("lv-cards:reviewed");
            expect(first.detail).toMatchObject({
                plugin: "lv-cards",
                v: 1,
                cardID: "card-1",
                deckID: "deck-1",
                blockID: "block-1",
                rating: 3,
                source: "native",
                qid: "q-external-1",
                operationID: "op-123",
                eventID: "evt-456",
                opId: "op-123",
                idempotencyKey: "op-123",
            });

            dispatchCardReviewedEvent({
                cardID: "card-2",
                deckID: "deck-1",
                blockID: "block-2",
                rating: 2,
                source: "native",
                ts: 100,
                eventID: "evt-only",
            });
            const second = dispatchSpy.mock.calls[1][0] as CustomEvent;
            expect(second.detail).toMatchObject({
                eventID: "evt-only",
                opId: "evt-only",
                idempotencyKey: "evt-only",
            });
            expect(second.detail.operationID).toBeUndefined();
        } finally {
            dispatchSpy.mockRestore();
        }
    });

    it("A-E-01: appendRevlog 唯一收口派发带 stable keys 与 qid 的事件", async () => {
        const { SessionLifecycleService } = await import("../src/bootstrap/session-lifecycle");
        const blockID = "20260101120000-aaaaaaa";
        const plugin = {
            settings: { checkinItemId: "", dailyReviewTarget: 20, leechThreshold: 8 },
            revlog: { entries: [], days: {}, cards: {} },
            revlogMutationVersion: 0,
            storageCoordinator: { save: vi.fn(async () => undefined) },
            eventBus: { emit: vi.fn() },
            getRevlogBlockIndex: () => ({ reviewedSet: new Set(), lapsesMap: {}, blockLastTs: {} }),
            refreshDueBadge: vi.fn(),
            showNotice: vi.fn(),
            blockQidCache: new Map([[blockID, "q-cached"]]),
        } as any;
        const svc = new SessionLifecycleService(plugin);
        vi.spyOn(svc, "syncTodayReviewToCheckin").mockResolvedValue(undefined);
        (window as any).__lvChunks = {
            ...((window as any).__lvChunks ?? {}),
            "siyuan-lv-cards:bridge-read": await import("../src/core/bridge-read-service"),
        };
        const dispatchSpy = vi.spyOn(window, "dispatchEvent");
        try {
            svc.appendRevlog({
                cardID: "card-9",
                deckID: "deck-9",
                blockID,
                rating: 3,
                source: "native",
                operationID: "op-native-1",
                eventID: "evt-native-2",
            } as any);
            const reviewed = dispatchSpy.mock.calls
                .map(call => call[0] as CustomEvent)
                .filter(ev => ev?.type === "lv-cards:reviewed");
            expect(reviewed).toHaveLength(1);
            expect(reviewed[0].detail).toMatchObject({
                cardID: "card-9",
                deckID: "deck-9",
                blockID,
                rating: 3,
                qid: "q-cached",
                operationID: "op-native-1",
                eventID: "evt-native-2",
                opId: "op-native-1",
                idempotencyKey: "op-native-1",
            });
        } finally {
            dispatchSpy.mockRestore();
        }
    });
});
