import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, within } from "@testing-library/svelte";
import ReviewCardBody from "@/ui/review/ReviewCardBody.svelte";
import ReviewProgressHeader from "@/ui/review/ReviewProgressHeader.svelte";
import { maskMarkedAnswersForQuestion, resolveReviewFaceKind } from "@/core/card-face";
import { handleClozeClick, stepNextCloze } from "@/core/cloze-stepper";
import { buildV2FacePlan, buildV2SuperblockClozeFaces } from "@/core/v2-face-renderer";

const doc = (tail: string, attrs = "") => `<div data-node-id="root" data-type="NodeSuperBlock" class="sb" data-sb-layout="row" ${attrs}>
<div data-node-id="p1" data-type="NodeParagraph">第一段语境</div>
<div data-node-id="p2" data-type="NodeParagraph">第二段语境</div>
<div data-node-id="p3" data-type="NodeParagraph">第三段语境 ${tail}</div></div>`;
const mark = (text: string) => `<span data-type="mark">${text}</span>`;

function card(cardHtml: string) {
    const maskedCardHtml = maskMarkedAnswersForQuestion(cardHtml);
    return { cardHtml, maskedCardHtml, currentCardID: "card", t: {} };
}

describe("多行挖空超级块的复习语义", () => {
    afterEach(cleanup);

    it("只有末段有挖空的旧卡：三段保持原位，点击及整体揭晓不出现超级块背面", async () => {
        const props = card(doc(mark("隐藏答案")));
        const view = render(ReviewCardBody, props);
        const face = view.getByTestId("review-card-content");
        for (const clue of ["第一段语境", "第二段语境", "第三段语境"]) expect(face.textContent).toContain(clue);
        expect(face.textContent).not.toContain("隐藏答案");
        expect(face.querySelector(".lv-sb-answer-placeholder")).toBeNull();
        const blank = face.querySelector<HTMLElement>("[data-cloze-idx]")!;
        expect(handleClozeClick(blank, face)).toEqual({ revealed: true, allRevealed: true });
        expect(blank.textContent).toBe("隐藏答案");
        await view.rerender({ ...props, showAnswer: true });
        expect(face.querySelector(".lv-sb-answer-section")).toBeNull();
        expect(face.querySelector("[data-node-id='p3']")?.textContent).toContain("隐藏答案");
        await view.rerender({ ...props, currentCardID: "next", showAnswer: false });
        expect(view.getByTestId("review-card-content").textContent).not.toContain("隐藏答案");
    });

    it("两个挖空都在末段时按顺序揭晓，选择题分支同样不拆分背面", async () => {
        const props = card(doc(`${mark("甲答案")} 和 ${mark("乙答案")}`));
        const view = render(ReviewCardBody, props);
        const face = view.getByTestId("review-card-content");
        expect(stepNextCloze(face)).toMatchObject({ revealed: true, allRevealed: false });
        expect(face.textContent).toContain("甲答案");
        expect(face.textContent).not.toContain("乙答案");
        const interactiveQuiz = {
            kind: "choice" as const, stem: "", isMultiple: false, judgeAnswer: null, fillExpected: "", analysis: "", hasInteractiveWidgets: true,
            options: [{ key: "A", text: "选项一", isAnswer: true }, { key: "B", text: "选项二", isAnswer: false }],
        };
        await view.rerender({ ...props, interactiveQuiz, showAnswer: true });
        expect(face.classList.contains("has-interactive-choice")).toBe(true);
        expect(face.querySelector(".lv-sb-answer-section")).toBeNull();
        expect(face.textContent).toContain("乙答案");
    });

    it("V2 只遮活动分组并保留整段，过期 ID 回退至原生挖空", async () => {
        const html = doc('<span data-occlusion-id="active" data-type="mark">首空</span> <span data-occlusion-id="other">旁组语境</span> <strong data-occlusion-id="second">后空</strong>');
        const plan = buildV2FacePlan({
            source: { sourceType: "cloze", generationConfig: { occlusions: [
                { id: "active", groupIDs: ["current"] }, { id: "second", groupIDs: ["current"] }, { id: "other", groupIDs: ["other"] },
            ] } },
            card: { variantData: { groupID: "current" } },
        });
        const faceKind = resolveReviewFaceKind(html, {}, "", "", plan.activeOcclusionIDs);
        expect(faceKind).toBe("superblock-cloze");
        const grouped = buildV2SuperblockClozeFaces(html, plan.activeOcclusionIDs)!;
        const props = { ...card(html), faceKind, cardHtml: grouped.answerHtml, maskedCardHtml: grouped.frontHtml };
        const view = render(ReviewCardBody, props);
        const face = view.getByTestId("review-card-content");
        expect(face.textContent).toContain("旁组语境");
        expect(face.textContent).not.toContain("首空");
        expect(face.textContent).not.toContain("后空");
        expect(stepNextCloze(face)).toMatchObject({ revealed: true, allRevealed: false });
        expect(face.textContent).toContain("首空");
        expect(face.textContent).not.toContain("后空");
        await view.rerender({ ...props, showAnswer: true });
        expect(face.querySelector("[data-node-id='p3']")?.textContent).toContain("后空");
        expect(face.querySelector(".lv-sb-answer-section")).toBeNull();
        expect(buildV2SuperblockClozeFaces(html, ["missing"])).toBeNull();
        expect(maskMarkedAnswersForQuestion(html)).toContain("data-cloze-idx");
    });

    it("V2 逐空恢复公式、图片和格式，且不会恢复编辑器属性或内联事件", () => {
        const html = doc('<span data-occlusion-id="rich" data-type="mark"><strong>公式说明</strong><span data-type="inline-math" data-content="x^2"></span><img src="/assets/diagram.png" alt="配图" onerror="unsafe()"></span> <img data-occlusion-id="image" src="/assets/standalone.png" alt="独立图">');
        const grouped = buildV2SuperblockClozeFaces(html, ["rich", "image"])!;
        const view = render(ReviewCardBody, { ...card(html), cardHtml: grouped.answerHtml, maskedCardHtml: grouped.frontHtml, faceKind: "superblock-cloze" });
        const face = view.getByTestId("review-card-content");
        expect(face.querySelector("img, strong, [data-type='inline-math']")).toBeNull();
        expect(stepNextCloze(face)).toMatchObject({ revealed: true, allRevealed: false });
        expect(face.querySelector("strong")?.textContent).toBe("公式说明");
        expect(face.querySelector("[data-type='inline-math']")?.getAttribute("data-content")).toBe("x^2");
        expect(face.querySelector("img[alt='配图']")?.getAttribute("onerror")).toBeNull();
        expect(face.querySelector("img[alt='独立图']")).toBeNull();
        expect(stepNextCloze(face)).toMatchObject({ revealed: true, allRevealed: true });
        expect(face.querySelector("img[alt='独立图']")?.getAttribute("src")).toBe("/assets/standalone.png");
    });

    it("普通超级块分面及阶梯组件保留，通用 HTML 高亮不触发旧卡回退", async () => {
        const html = doc("<mark>普通高亮</mark>");
        const props = card(html);
        const view = render(ReviewCardBody, props);
        const face = view.getByTestId("review-card-content");
        expect(face.querySelector(".lv-sb-answer-placeholder")).toBeTruthy();
        expect(face.textContent).not.toContain("普通高亮");
        await view.rerender({ ...props, showAnswer: true });
        expect(face.querySelector(".lv-sb-answer-section")?.textContent).toContain("普通高亮");
        await view.rerender({ ...card(doc(mark("阶梯节点"))), currentCardID: "sequence", cardAttrs: { "custom-lv-card-type": "sequence" } });
        expect(view.container.querySelector(".lv-sequence-card-container")).toBeTruthy();
    });

    it("徽标按挖空语义；普通超级块、明确问答或阶梯不被高亮抢占", () => {
        const h = render(ReviewProgressHeader, { cardHtml: doc(mark("熟记")), t: {} });
        expect(h.getByTestId("review-tag-type").textContent).toContain("挖空");
        h.unmount();
        for (const [attrs, title] of [
            [{}, "超级块"],
            [{ "custom-lv-card-type": "superblock" }, "超级块"],
            [{ "custom-lv-attr-subtype": "recite", "custom-riff-title": "明确问题" }, "属性问答"],
            [{ "custom-lv-card-type": "sequence" }, "阶梯展开"],
        ] as const) {
            const html = doc(Object.keys(attrs).length ? mark("附带高亮") : "普通答案");
            const p = render(ReviewProgressHeader, { cardHtml: html, cardAttrs: attrs, t: {} });
            expect(within(p.container).getByTestId("review-tag-type").textContent).toContain(title);
            p.unmount();
        }
    });
});
