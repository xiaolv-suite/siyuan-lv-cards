/**
 * SK2 回归锁定（卡源侧）：已随 v2026.12.17 发布的四项修复里，
 *  1. 问答制卡入口与挖空/遮挡/超级块并列；
 *  2. 两种卡源（问答属性源 / 代码图表块源）各只产生一张卡，重复提交不造第二张；
 *  3. 仅退组保留原卡与源块，且不碰其他卡组的既有归属；
 *  4. 卡面代码与 Mermaid 渲染只渲染一次、不叠图。
 *
 * 口径：不测内核真实写入，只钉「后续改动不得破坏卡源」的链路契约。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
    fetchSyncPost: vi.fn(),
    queryFlashcards: vi.fn(),
    previewFlashcardReviewSet: vi.fn(),
    manageFlashcards: vi.fn(),
    manageFlashcardSourceLifecycle: vi.fn(),
    setFlashcardReviewSetMemberships: vi.fn(),
    listFlashcardEntities: vi.fn(),
    getFlashcardEntity: vi.fn(),
    mutateFlashcardEntities: vi.fn(),
    hasV2TransportAvailable: vi.fn(() => true),
    addRiffCards: vi.fn(),
    getRiffCardsByBlockIDs: vi.fn(),
    getBlockAttrs: vi.fn(),
    setBlockAttrs: vi.fn(),
    getBlockMarkdown: vi.fn(),
    sqlQuery: vi.fn(),
    flushTransaction: vi.fn(),
}));

vi.mock("siyuan", async (importOriginal) => {
    const actual = await importOriginal<any>();
    return { ...actual, fetchSyncPost: h.fetchSyncPost, openTab: vi.fn() };
});

vi.mock("../src/libs/request", () => ({
    requestWithPolicy: async (executor: (signal?: unknown) => Promise<unknown>) => executor(undefined),
    RequestError: class RequestError extends Error {},
}));

vi.mock("../src/api/v2-client", () => ({
    hasV2TransportAvailable: h.hasV2TransportAvailable,
    queryFlashcards: h.queryFlashcards,
    previewFlashcardReviewSet: h.previewFlashcardReviewSet,
    manageFlashcards: h.manageFlashcards,
    manageFlashcardSourceLifecycle: h.manageFlashcardSourceLifecycle,
    setFlashcardReviewSetMemberships: h.setFlashcardReviewSetMemberships,
    listFlashcardEntities: h.listFlashcardEntities,
    getFlashcardEntity: h.getFlashcardEntity,
    mutateFlashcardEntities: h.mutateFlashcardEntities,
    startFlashcardSession: vi.fn(),
    getFlashcardSessionQueue: vi.fn(),
    updateFlashcardSessionCard: vi.fn(),
    reviewFlashcardV2: vi.fn(),
    undoFlashcardReview: vi.fn(),
    finishFlashcardSession: vi.fn(),
    getFlashcardRenderModel: vi.fn(),
    deleteFlashcardReviewSet: vi.fn(),
    summarizeFlashcardReviewSets: vi.fn(),
    getFlashcardStatistics: vi.fn(),
    setFlashcardEditLater: vi.fn(),
    saveFlashcardTag: vi.fn(),
    setFlashcardTagAssignments: vi.fn(),
    getFlashcardStudyPolicy: vi.fn(),
    saveFlashcardStudyPolicy: vi.fn(),
}));

vi.mock("../src/api/riff", () => ({
    addRiffCards: h.addRiffCards,
    getRiffCardsByBlockIDs: h.getRiffCardsByBlockIDs,
}));

vi.mock("../src/api/siyuan", async (importOriginal) => {
    const actual = await importOriginal<any>();
    return {
        ...actual,
        getBlockAttrs: h.getBlockAttrs,
        setBlockAttrs: h.setBlockAttrs,
        getBlockMarkdown: h.getBlockMarkdown,
        sqlQuery: h.sqlQuery,
        flushTransaction: h.flushTransaction,
    };
});

import { enrollCardsDualTrack } from "../src/api/due-shared";
import { removeV2CardsByBlockIDs } from "../src/api/v2-adapter";
import { computeBlockMenuItems } from "../src/bootstrap/block-menu";
import {
    formatMarkdownToSafeHtml,
    isAttrQaCard,
    renderAttrQaAnswerFace,
    renderAttrQaQuestionFace,
    sanitizeReviewCardDomHtml,
} from "../src/core/card-face";
import { removeCardsFromDeckFlow } from "../src/core/card-operations";
import { buildV2FacePlan } from "../src/core/v2-face-renderer";
import { mermaidTokensPresent, renderMermaidIn } from "../src/libs/mermaid-render";

const BLOCK = "20261214090000-sk2qa01";
const CODE_BLOCK = "20261214090001-sk2cd01";
const DECK_A = "rs-sk2-a";
const DECK_B = "rs-sk2-b";
const CARD_ID = "card-sk2-1";
const SOURCE_ID = "src-sk2-1";

function setKernelCards(cards: any[]): void {
    h.queryFlashcards.mockImplementation(async () => ({ cards }));
}

beforeEach(() => {
    h.fetchSyncPost.mockReset().mockResolvedValue({ code: 0, data: {} });
    h.queryFlashcards.mockReset().mockResolvedValue({ cards: [] });
    h.previewFlashcardReviewSet.mockReset().mockResolvedValue({ cards: [] });
    h.manageFlashcards.mockReset().mockResolvedValue({});
    h.manageFlashcardSourceLifecycle.mockReset().mockResolvedValue({});
    h.setFlashcardReviewSetMemberships.mockReset().mockResolvedValue({});
    h.listFlashcardEntities.mockReset().mockImplementation(async (payload: any) => ({
        entities: payload?.entityType === "reviewSet"
            ? [{ entityID: DECK_A, entityType: "reviewSet", payload: { id: DECK_A, name: "卡组 A" } }]
            : [],
        total: payload?.entityType === "reviewSet" ? 1 : 0,
    }));
    h.getFlashcardEntity.mockReset().mockResolvedValue(null);
    h.mutateFlashcardEntities.mockReset().mockResolvedValue({ revisions: [] });
    h.hasV2TransportAvailable.mockReset().mockReturnValue(true);
    h.addRiffCards.mockReset().mockResolvedValue({});
    h.getRiffCardsByBlockIDs.mockReset().mockResolvedValue({ blocks: [] });
    h.getBlockAttrs.mockReset().mockResolvedValue({});
    h.setBlockAttrs.mockReset().mockResolvedValue(undefined);
    h.getBlockMarkdown.mockReset().mockResolvedValue("");
    h.sqlQuery.mockReset().mockResolvedValue([]);
    h.flushTransaction.mockReset().mockResolvedValue(undefined);
    document.body.innerHTML = "";
});

afterEach(() => {
    delete (window as any).mermaid;
    document.body.innerHTML = "";
    vi.restoreAllMocks();
});

describe("SK2 锁定 · 问答制卡入口与挖空/遮挡/超级块并列", () => {
    function menuIDs(): string[] {
        const noop = () => undefined;
        return computeBlockMenuItems({
            blockIDs: [BLOCK],
            modules: { inbox: true },
            i18n: {},
            actions: {
                addToDeck: noop,
                addToInbox: noop,
                makeCloze: noop,
                makeOcclusion: noop,
                makeSuperblockCard: noop,
                setCardQuestion: noop,
                removeFromDeck: noop,
                addDocReview: noop,
            },
            isAlreadyCard: true,
        }).map(item => item.id);
    }

    it("问答制卡紧跟在超级块/遮挡/挖空之后，不被文档温故/收件箱隔开", () => {
        const ids = menuIDs();
        expect(ids.indexOf("set-card-question")).toBeGreaterThan(-1);
        expect(ids.indexOf("set-card-question")).toBe(ids.indexOf("make-superblock-card") + 1);
        expect(ids.indexOf("make-occlusion")).toBeLessThan(ids.indexOf("set-card-question"));
        expect(ids.indexOf("add-to-inbox")).toBeLessThan(ids.indexOf("set-card-question"));
        expect(ids.indexOf("add-doc-review")).toBeLessThan(ids.indexOf("set-card-question"));
    });

    it("负向：没有 setCardQuestion 回调时不凭空出现问答入口，也不打乱其他入口", () => {
        const noop = () => undefined;
        const ids = computeBlockMenuItems({
            blockIDs: [BLOCK],
            modules: { inbox: true },
            i18n: {},
            actions: {
                addToDeck: noop,
                addToInbox: noop,
                makeCloze: noop,
                makeOcclusion: noop,
                makeSuperblockCard: noop,
                removeFromDeck: noop,
            },
        }).map(item => item.id);
        expect(ids).not.toContain("set-card-question");
        expect(ids).toContain("make-superblock-card");
    });
});

describe("SK2 锁定 · 两种卡源各只产生一张卡", () => {
    const cases = [
        {
            name: "问答属性源",
            blockID: BLOCK,
            markdown: "同一操作多次执行结果一致",
            attrs: { "custom-riff-title": "什么是幂等性？", "custom-lv-card-type": "qa" },
        },
        {
            name: "代码/图表块源",
            blockID: CODE_BLOCK,
            markdown: "流程 ==状态 A 到状态 B==\n\n```mermaid\ngraph TD\n  A-->B\n```",
            attrs: {},
        },
    ];

    for (const testCase of cases) {
        it(`${testCase.name}：首次入组建 1 张，重复提交只补成员关系，不再建第二张`, async () => {
            const kernelCards: any[] = [];
            setKernelCards(kernelCards);
            h.sqlQuery.mockResolvedValue([{
                id: testCase.blockID,
                type: "p",
                markdown: testCase.markdown,
                ial: Object.entries(testCase.attrs).map(([k, v]) => `${k}="${v}"`).join(" "),
            }]);
            h.getBlockAttrs.mockResolvedValue(testCase.attrs);
            h.fetchSyncPost.mockImplementation(async (path: string, payload: any) => {
                if (path === "/api/flashcard/createQuickSources") {
                    kernelCards.push({ blockID: testCase.blockID, card: { id: CARD_ID, sourceID: SOURCE_ID } });
                    return { code: 0, data: { sourceIDs: [SOURCE_ID], cardIDs: [CARD_ID] } };
                }
                if (path === "/api/flashcard/setReviewSetMemberships") return { code: 0, data: payload };
                return { code: 0, data: {} };
            });

            const first: any = await enrollCardsDualTrack({
                v2State: "Active",
                deckID: DECK_A,
                blockIDs: [testCase.blockID],
            });
            // 模拟用户慢回执/重复点击后的第二次提交：内核此刻已有这张卡。
            const second: any = await enrollCardsDualTrack({
                v2State: "Active",
                deckID: DECK_A,
                blockIDs: [testCase.blockID],
            });

            const creates = h.fetchSyncPost.mock.calls.filter(([path]) => path === "/api/flashcard/createQuickSources");
            const memberships = h.fetchSyncPost.mock.calls.filter(([path]) => path === "/api/flashcard/setReviewSetMemberships");
            expect(creates).toHaveLength(1);
            expect(creates[0][1].blockIDs).toEqual([testCase.blockID]);
            expect(memberships).toHaveLength(2);
            expect(memberships.map(([, payload]) => payload.cardIDs)).toEqual([[CARD_ID], [CARD_ID]]);
            expect(first.cardIDs).toEqual([CARD_ID]);
            expect(second.cardIDs).toEqual([CARD_ID]);
            expect(second.existingCardIDs).toEqual([CARD_ID]);
            // 两次提交合计只存在一张唯一卡，绝不产生第二张。
            expect(new Set([...first.cardIDs, ...second.cardIDs]).size).toBe(1);
        });
    }

    it("负向：内核返回 0 source 且没有既有卡时显式失败，不静默造出第二张", async () => {
        setKernelCards([]);
        h.sqlQuery.mockResolvedValue([{ id: BLOCK, type: "p", markdown: "问 :: 答", ial: "" }]);
        h.fetchSyncPost.mockResolvedValue({ code: 0, data: { sourceIDs: [], cardIDs: [] } });

        await expect(enrollCardsDualTrack({
            v2State: "Active",
            deckID: DECK_A,
            blockIDs: [BLOCK],
        })).rejects.toThrow(/0 sources/);
        expect(h.fetchSyncPost.mock.calls.filter(([path]) => path === "/api/flashcard/createQuickSources")).toHaveLength(1);
    });
});

describe("SK2 锁定 · 两种卡源的问答与代码/图表卡面", () => {
    it("问答属性源：题面不泄答，揭晓面含答案与代码块，一张卡只有一组正/背引用", () => {
        const question = "幂等性是什么？";
        const answer = "同一操作多次执行结果一致\n\n```ts\nconst ok = retry();\n```";
        const attrs = { "custom-riff-title": question, "custom-riff-answer": answer, "custom-lv-card-type": "qa" };

        expect(isAttrQaCard("<p>笔记正文</p>", null, null, attrs)).toBe(true);

        const front = renderAttrQaQuestionFace(question, { subtype: "recite" });
        expect(front).toContain(question);
        expect(front).not.toContain("多次执行结果一致");

        const back = renderAttrQaAnswerFace(formatMarkdownToSafeHtml(answer), question, "参考答案", "", "笔记原文", { subtype: "recite" });
        expect(back).toContain(question);
        expect(back).toContain("多次执行结果一致");
        expect(back).toContain("<pre><code");

        const plan = buildV2FacePlan({
            card: { id: "c-qa", variantKey: "forward", variantData: {} },
            source: { sourceType: "qa" },
            references: [
                { entityID: "20261214090002-sk2q001", entityType: "block", role: "question", sort: 0 },
                { entityID: "20261214090003-sk2a001", entityType: "block", role: "answer", sort: 1 },
            ],
        });
        expect(plan.frontRefIDs).toHaveLength(1);
        expect(plan.backRefIDs).toHaveLength(1);
        expect(plan.frontRefIDs).not.toEqual(plan.backRefIDs);
    });

    it("代码/图表块源：代码换行与缩进保留，mermaid 只渲染一次，二次调用不叠图", async () => {
        const html = [
            '<div data-type="NodeCodeBlock" class="code-block" fold="1" style="max-height: 1.7em">',
            '  <div class="protyle-action"><span class="protyle-action__language">TypeScript</span></div>',
            '  <div class="hljs"><div></div><div contenteditable="true" spellcheck="false">const x = 1;\n  return x;</div></div>',
            "</div>",
            '<div data-type="NodeCodeBlock" class="code-block">',
            '  <div class="protyle-action"><span class="protyle-action__language">mermaid</span></div>',
            '  <div class="hljs"><div></div><div>graph TD\n  A--&gt;B</div></div>',
            "</div>",
        ].join("");

        const out = sanitizeReviewCardDomHtml(html);
        expect(out).toContain('data-subtype="typescript"');
        expect(out).toContain('data-subtype="mermaid"');
        expect(out).toContain("const x = 1;\n  return x;");
        expect(out.match(/data-subtype="mermaid"/g)).toHaveLength(1);
        expect(mermaidTokensPresent(out)).toBe(true);

        const host = document.createElement("div");
        host.innerHTML = out;
        document.body.appendChild(host);
        (window as any).mermaid = {
            initialize: vi.fn(),
            render: vi.fn(async () => ({ svg: '<svg data-lv-sk2="mermaid"></svg>' })),
        };

        await expect(renderMermaidIn(host)).resolves.toBe(1);
        expect(host.querySelectorAll(".lv-mermaid-rendered svg")).toHaveLength(1);
        // 慢回执/重复触发的第二次渲染：已完成的图不再渲染，不会叠出第二张 SVG。
        await expect(renderMermaidIn(host)).resolves.toBe(0);
        expect(host.querySelectorAll(".lv-mermaid-rendered svg")).toHaveLength(1);

        const plan = buildV2FacePlan({
            card: { id: "c-code", variantKey: "forward", variantData: {} },
            source: { sourceType: "block" },
            references: [{ entityID: CODE_BLOCK, entityType: "block", role: "primary", sort: 0 }],
        });
        expect(plan.frontRefIDs).toEqual([CODE_BLOCK]);
        expect(plan.frontRefIDs).toHaveLength(1);
    });

    it("负向：没有 mermaid 的普通代码块不会被误渲染成图表，也不改动代码内容", async () => {
        const html = [
            '<div data-type="NodeCodeBlock" class="code-block">',
            '  <div class="protyle-action"><span class="protyle-action__language">YAML</span></div>',
            '  <div class="hljs"><div></div><div>task:\n  id: fix</div></div>',
            "</div>",
        ].join("");
        const out = sanitizeReviewCardDomHtml(html);
        expect(mermaidTokensPresent(out)).toBe(false);

        const host = document.createElement("div");
        host.innerHTML = out;
        document.body.appendChild(host);
        (window as any).mermaid = { initialize: vi.fn(), render: vi.fn() };

        await expect(renderMermaidIn(host)).resolves.toBe(0);
        expect((window as any).mermaid.render).not.toHaveBeenCalled();
        expect(host.querySelector(".lv-mermaid-rendered")).toBeNull();
        expect(host.textContent).toContain("task:\n  id: fix");
    });
});

describe("SK2 锁定 · 仅退组保留原卡、源块与其他组关联", () => {
    it("从指定卡组移除：只改该组成员关系，卡与源保留，其他组归属原样", async () => {
        const blockID = BLOCK;
        const memberships = new Map<string, Set<string>>([
            [DECK_A, new Set([CARD_ID])],
            [DECK_B, new Set([CARD_ID])],
        ]);
        h.queryFlashcards.mockResolvedValue({
            cards: [{ blockID, card: { id: CARD_ID, sourceID: SOURCE_ID } }],
        });
        h.setFlashcardReviewSetMemberships.mockImplementation(async (payload: any) => {
            memberships.get(payload.reviewSetID)?.clear();
            return {};
        });
        h.previewFlashcardReviewSet.mockImplementation(async (payload: any) => ({
            cards: [...(memberships.get(payload.reviewSetID) ?? [])].map(id => ({ blockID, card: { id } })),
        }));
        h.getBlockAttrs.mockResolvedValue({
            "custom-riff-decks": `${DECK_A},${DECK_B}`,
            "custom-riff-title": "什么是幂等性？",
        });

        const relations = {
            version: 1,
            relations: [{ from: blockID, to: "20261214090004-sk2rel1", type: "prerequisite" }],
        } as any;
        const mutateRelations = vi.fn(async (mutator: (next: any) => void) => mutator(relations));

        const res = await removeCardsFromDeckFlow([blockID], relations, mutateRelations, {
            deckID: DECK_A,
            v2State: "Active",
            isDynamicDeck: false,
        });

        expect(res).toMatchObject({
            hadCards: true,
            verified: true,
            removedCount: 1,
            cardIDs: [blockID],
        });
        // 只动 A 组，B 组成员关系从未被写入。
        expect(h.setFlashcardReviewSetMemberships).toHaveBeenCalledTimes(1);
        expect(h.setFlashcardReviewSetMemberships.mock.calls[0][0]).toMatchObject({
            reviewSetID: DECK_A,
            cardIDs: [CARD_ID],
            mode: "automatic",
        });
        expect(memberships.get(DECK_B)?.has(CARD_ID)).toBe(true);
        // 源块与卡源都在：不调 manageSourceLifecycle / manageCards，也不删块或清关系图。
        expect(h.manageFlashcardSourceLifecycle).not.toHaveBeenCalled();
        expect(h.manageFlashcards).not.toHaveBeenCalled();
        expect(h.getRiffCardsByBlockIDs).not.toHaveBeenCalled();
        expect(mutateRelations).not.toHaveBeenCalled();
        expect(relations.relations).toHaveLength(1);
        // 块 IAL 只摘掉 A 组，B 组归属保留。
        expect(h.setBlockAttrs).toHaveBeenCalledWith(blockID, { "custom-riff-decks": DECK_B });
    });

    it("无 deckID 仅退组：解除卡所在的全部组归属，但不删卡、不删源，其他卡不受影响", async () => {
        const blockID = BLOCK;
        const otherCard = "card-sk2-other";
        const memberships = new Map<string, Set<string>>([
            [DECK_A, new Set([CARD_ID])],
            [DECK_B, new Set([otherCard])],
        ]);
        h.queryFlashcards.mockResolvedValue({
            cards: [{ blockID, card: { id: CARD_ID, sourceID: SOURCE_ID } }],
        });
        h.listFlashcardEntities.mockResolvedValue({
            entities: [
                { entityID: DECK_A, entityType: "reviewSet", payload: { id: DECK_A, name: "卡组 A" } },
                { entityID: DECK_B, entityType: "reviewSet", payload: { id: DECK_B, name: "卡组 B" } },
            ],
            total: 2,
        });
        h.previewFlashcardReviewSet.mockImplementation(async (payload: any) => ({
            cards: [...(memberships.get(payload.reviewSetID) ?? [])].map(id => ({ blockID, card: { id } })),
        }));
        h.setFlashcardReviewSetMemberships.mockImplementation(async (payload: any) => {
            for (const id of payload.cardIDs) memberships.get(payload.reviewSetID)?.delete(id);
            return {};
        });

        const res = await removeV2CardsByBlockIDs({ blockIDs: [blockID], detachOnly: true });

        expect(res).toMatchObject({ hadCards: true, verified: true, cardIDs: [CARD_ID], sourceIDs: [SOURCE_ID] });
        expect(h.setFlashcardReviewSetMemberships).toHaveBeenCalledTimes(1);
        expect(h.setFlashcardReviewSetMemberships.mock.calls[0][0].reviewSetID).toBe(DECK_A);
        expect(memberships.get(DECK_A)?.size).toBe(0);
        // 其他组的卡原样保留，不受本次退组影响。
        expect(memberships.get(DECK_B)?.has(otherCard)).toBe(true);
        expect(h.manageFlashcards).not.toHaveBeenCalled();
        expect(h.manageFlashcardSourceLifecycle).not.toHaveBeenCalled();
    });

    it("负向：成员关系写入被内核忽略时不得报成功，也不删源或改块属性", async () => {
        const blockID = BLOCK;
        h.queryFlashcards.mockResolvedValue({
            cards: [{ blockID, card: { id: CARD_ID, sourceID: SOURCE_ID } }],
        });
        h.setFlashcardReviewSetMemberships.mockResolvedValue({});
        // 内核“返回成功”但回读仍命中：必须判失败。
        h.previewFlashcardReviewSet.mockResolvedValue({
            cards: [{ blockID, card: { id: CARD_ID } }],
        });
        h.getBlockAttrs.mockResolvedValue({ "custom-riff-decks": DECK_A });

        const relations = { version: 1, relations: [] } as any;
        const mutateRelations = vi.fn(async (mutator: (next: any) => void) => mutator(relations));
        const res = await removeCardsFromDeckFlow([blockID], relations, mutateRelations, {
            deckID: DECK_A,
            v2State: "Active",
            isDynamicDeck: false,
        });

        expect(res).toMatchObject({ hadCards: true, verified: false, removedCount: 0 });
        expect(h.manageFlashcardSourceLifecycle).not.toHaveBeenCalled();
        expect(h.manageFlashcards).not.toHaveBeenCalled();
        expect(h.setBlockAttrs).not.toHaveBeenCalled();
        expect(mutateRelations).not.toHaveBeenCalled();
    });
});
