import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { sanitizeReviewCardDomHtml, maskMarkedAnswersForQuestion } from "@/core/card-face";
import { parseSequenceCard, parseSequenceFastFallback } from "@/core/sequence-card";
import ReviewSequenceCard from "@/ui/review/ReviewSequenceCard.svelte";
import ReviewHelpAndPeek from "@/ui/review/ReviewHelpAndPeek.svelte";
import ChallengeMode from "@/ui/challenge-mode.svelte";
import CardDetail from "@/ui/card-detail.svelte";

const { dueGet, getBlockDOM, getBlockAttrs } = vi.hoisted(() => ({
    dueGet: vi.fn(),
    getBlockDOM: vi.fn(),
    getBlockAttrs: vi.fn().mockResolvedValue({}),
}));

vi.mock("@/api/due-shared", () => ({ dueCache: { get: dueGet } }));
vi.mock("@/api/siyuan", () => ({ getBlockDOM, getBlockAttrs }));
vi.mock("@/ui/kit/lvConfirm", () => ({
    lvConfirm: (args: { content: string }) => Promise.resolve(window.confirm(args.content)),
}));

describe("batch2 UI audit fixes: sanitizeReviewCardDomHtml & card-face sanitization", () => {
    beforeEach(() => {
        dueGet.mockReset();
        getBlockDOM.mockReset();
        getBlockAttrs.mockResolvedValue({});
        Object.defineProperty(window, "siyuan", {
            configurable: true,
            value: { languages: { cancel: "Cancel" } },
        });
    });

    afterEach(cleanup);

    it("sanitizeReviewCardDomHtml strips contenteditable, .protyle-attr, script, event handlers, and javascript: URLs", () => {
        const dirty = `<div contenteditable="true" custom-riff-decks="d1" onclick="alert(1)"><span class="protyle-attr">attr</span><p>Safe <a href="javascript:alert(1)">Link</a><img src="x" onerror="alert(2)"></p><script>window.__xss=1</script></div>`;
        const clean = sanitizeReviewCardDomHtml(dirty);
        expect(clean).not.toContain("contenteditable");
        expect(clean).not.toContain("custom-riff-decks");
        expect(clean).not.toContain("protyle-attr");
        expect(clean).not.toContain("<script");
        expect(clean).not.toContain("onclick");
        expect(clean).not.toContain("onerror");
        expect(clean).not.toContain("javascript:");
        expect(clean).toContain("Safe");
    });

    it("parseSequenceCard and ReviewSequenceCard strip editor decorations and avoid {@html} on plain cleanText", () => {
        const dirtyList = `<div data-type="NodeList" data-node-id="list-1"><div data-type="NodeListItem" data-node-id="li-1"><div class="protyle-action">*</div><div class="p" contenteditable="true">要点一<script>evil()</script></div><div class="protyle-attr">ref</div></div></div>`;
        const model = parseSequenceCard(dirtyList, "测试题干", "card-1");
        expect(model.items[0]?.rawHtml).not.toContain("contenteditable");
        expect(model.items[0]?.rawHtml).not.toContain("<script");
        expect(model.items[0]?.rawHtml).not.toContain("protyle-attr");

        const fallback = parseSequenceFastFallback(`<ul><li><span contenteditable="true">要点A</span><script>x</script></li></ul>`, "题", "c2");
        expect(fallback.items[0]?.rawHtml).not.toContain("contenteditable");
        expect(fallback.items[0]?.rawHtml).not.toContain("<script");

        const { container } = render(ReviewSequenceCard, {
            props: {
                model: {
                    cardId: "c-seq",
                    blockId: "b-seq",
                    questionTitle: "列表记忆",
                    items: [
                        { index: 0, id: "i0", rawHtml: `<div contenteditable="true" onclick="x()">第一点<span class="protyle-attr">attr</span><script>evil()</script></div>`, cleanText: "第一点", status: "revealed" },
                        { index: 1, id: "i1", rawHtml: "", cleanText: "<img src=x onerror=alert(1)>", status: "revealed" },
                    ],
                    revealedCount: 2,
                    totalCount: 2,
                    isFullyRevealed: true,
                },
                t: {},
                showAnswer: true,
            },
        });
        expect(container.querySelector("[contenteditable]")).toBeNull();
        expect(container.querySelector(".protyle-attr")).toBeNull();
        expect(container.querySelector("script")).toBeNull();
        expect(container.querySelector("img")).toBeNull();
        expect(container.textContent).toContain("<img src=x onerror=alert(1)>");
    });

    it("ReviewHelpAndPeek revealed state sanitizes peek.html", () => {
        const { container } = render(ReviewHelpAndPeek, {
            props: {
                helpOpen: false,
                peek: {
                    html: `<div contenteditable="true" onclick="alert(1)"><span class="protyle-attr">meta</span>答案文本<script>evil()</script></div>`,
                    revealed: true,
                },
                t: { review: { peekTitle: "回看" } },
                onCloseHelp: vi.fn(),
                onClosePeek: vi.fn(),
            },
        });
        const body = container.querySelector(".lv-peek-body")!;
        expect(body.textContent).toContain("答案文本");
        expect(body.querySelector("[contenteditable]")).toBeNull();
        expect(body.querySelector(".protyle-attr")).toBeNull();
        expect(body.querySelector("script")).toBeNull();
        expect(body.innerHTML).not.toContain("onclick");
    });

    it("ChallengeMode revealed state sanitizes cards[idx].dom", async () => {
        dueGet.mockResolvedValueOnce({ cards: [{ blockID: "b1", cardID: "c1" }] });
        getBlockDOM.mockResolvedValueOnce(`<div contenteditable="true" custom-riff-decks="d1"><span class="protyle-attr">hide</span>答案卡面<script>evil()</script></div>`);

        const { container } = render(ChallengeMode, {
            i18n: {
                challenge: {
                    title: "Challenge", desc: "${n}", start: "Start", loading: "Loading",
                    empty: "Empty", loadError: "Err", readFailed: "Fail", readPartial: "${n}",
                    retry: "Retry", stop: "Stop", unknown: "Unknown", known: "Known",
                    doneTitle: "Done", skipped: "0", closeBtn: "Close",
                },
                review: { showAnswer: "Show" },
            },
            onExit: vi.fn(),
        });

        await fireEvent.click(screen.getByRole("button", { name: /Start/ }));
        const card = await screen.findByTestId("challenge-card");
        await fireEvent.click(card);
        expect(card.textContent).toContain("答案卡面");
        expect(container.querySelector("[contenteditable]")).toBeNull();
        expect(container.querySelector(".protyle-attr")).toBeNull();
        expect(container.querySelector("script")).toBeNull();
        expect(card.innerHTML).not.toContain("custom-riff-decks");
    });

    it("unrevealed ordinary superblock strips editor attrs/scripts while keeping answer subblocks masked", async () => {
        const superBlockDom = `<div data-type="NodeSuperBlock" class="sb" contenteditable="true" custom-riff-decks="d1"><div data-node-id="q1" class="p" contenteditable="true" onclick="alert(1)">超级块题面<span class="protyle-attr">qattr</span><script>evil()</script></div><div data-node-id="a1" class="p" contenteditable="true">绝密答案子块<span class="protyle-attr">aattr</span></div></div>`;

        // 1. maskMarkedAnswersForQuestion 直接返回已清洗且未泄题的题面
        const masked = maskMarkedAnswersForQuestion(superBlockDom);
        expect(masked).toContain("超级块题面");
        expect(masked).not.toContain("绝密答案子块");
        expect(masked).not.toContain("contenteditable");
        expect(masked).not.toContain("protyle-attr");
        expect(masked).not.toContain("onclick");
        expect(masked).not.toContain("<script");
        expect(masked).not.toContain("custom-riff-decks");

        // 2. ReviewHelpAndPeek 未揭晓超级块态
        const peekView = render(ReviewHelpAndPeek, {
            props: {
                helpOpen: false,
                peek: { html: superBlockDom, revealed: false },
                t: { review: { peekTitle: "回看" } },
                onCloseHelp: vi.fn(),
                onClosePeek: vi.fn(),
            },
        });
        const peekBody = peekView.container.querySelector(".lv-peek-body")!;
        expect(peekBody.textContent).toContain("超级块题面");
        expect(peekBody.textContent).not.toContain("绝密答案子块");
        expect(peekBody.querySelector("[contenteditable]")).toBeNull();
        expect(peekBody.querySelector(".protyle-attr")).toBeNull();
        expect(peekBody.querySelector("script")).toBeNull();
        expect(peekBody.innerHTML).not.toContain("onclick");
        cleanup();

        // 3. ChallengeMode 未揭晓超级块态
        dueGet.mockResolvedValueOnce({ cards: [{ blockID: "sb-chal", cardID: "c-sb" }] });
        getBlockDOM.mockResolvedValueOnce(superBlockDom);
        const chalView = render(ChallengeMode, {
            i18n: {
                challenge: {
                    title: "Challenge", desc: "${n}", start: "Start", loading: "Loading",
                    empty: "Empty", loadError: "Err", readFailed: "Fail", readPartial: "${n}",
                    retry: "Retry", stop: "Stop", unknown: "Unknown", known: "Known",
                    doneTitle: "Done", skipped: "0", closeBtn: "Close",
                },
                review: { showAnswer: "Show" },
            },
            onExit: vi.fn(),
        });
        await fireEvent.click(screen.getByRole("button", { name: /Start/ }));
        const chalCard = await screen.findByTestId("challenge-card");
        expect(chalCard.textContent).toContain("超级块题面");
        expect(chalCard.textContent).not.toContain("绝密答案子块");
        expect(chalView.container.querySelector("[contenteditable]")).toBeNull();
        expect(chalView.container.querySelector(".protyle-attr")).toBeNull();
        expect(chalView.container.querySelector("script")).toBeNull();
        expect(chalCard.innerHTML).not.toContain("onclick");
    });

    it("CardDetail sanitizes superblock answer face and renders plain Markdown fallback as text", async () => {
        getBlockDOM.mockResolvedValueOnce(
            `<div data-type="NodeSuperBlock" class="sb" contenteditable="true"><div data-node-id="p1" class="p" contenteditable="true">题干</div><div data-node-id="p2" class="p" contenteditable="true">答案<span class="protyle-attr">attr</span><script>evil()</script></div></div>`,
        );
        const view = render(CardDetail, {
            block: { id: "sb-1", content: "# 标题 <img src=x onerror=alert(1)>" } as any,
            t: {
                dashboard: { loading: "Loading", refresh: "Retry" },
                detail: { facetContent: "Content", facetSource: "Source", facetHistory: "History", facetIssues: "Issues", diffLoadFail: "Fail" },
                editor: { loadFail: "Fail" },
                manager: { detailTitle: "Details", close: "Close", openDoc: "Open", detailBlockId: "ID" },
            },
            onOpenDoc: vi.fn(),
            onClose: vi.fn(),
        });

        // Initial loading state renders plain markdown block.content as safe text
        const previewBefore = view.container.querySelector(".lv-detail-preview")!;
        expect(previewBefore.querySelector("img")).toBeNull();
        expect(previewBefore.textContent).toContain("# 标题 <img src=x onerror=alert(1)>");

        await screen.findByText("答案");
        const previewAfter = view.container.querySelector(".lv-detail-preview")!;
        expect(previewAfter.querySelector("[contenteditable]")).toBeNull();
        expect(previewAfter.querySelector(".protyle-attr")).toBeNull();
        expect(previewAfter.querySelector("script")).toBeNull();
    });
});
