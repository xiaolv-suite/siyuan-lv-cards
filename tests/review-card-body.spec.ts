import { afterEach, describe, expect, it, vi } from "vitest";
import { render, fireEvent, cleanup } from "@testing-library/svelte";
import ReviewCardBody from "@/ui/review/ReviewCardBody.svelte";

describe("ReviewCardBody 卡面正文渲染与题型呈现组件", () => {
    afterEach(() => {
        cleanup();
    });

    const mockT = {
        dashboard: {
            refresh: "刷新",
            loading: "加载中...",
        },
        aiFace: {
            scrollHint: "可横向滚动查看完整内容",
        },
    };

    it("加载失败状态展示错误提示与重试按钮", async () => {
        const onRetryFace = vi.fn();
        const { getByTestId, getByText } = render(ReviewCardBody, {
            props: {
                cardHtml: "",
                faceError: "网络连接失败",
                t: mockT,
                onRetryFace,
            },
        });

        expect(getByTestId("review-face-error")).toBeTruthy();
        expect(getByText("网络连接失败")).toBeTruthy();

        const retryBtn = getByTestId("review-retry-face-btn");
        await fireEvent.click(retryBtn);
        expect(onRetryFace).toHaveBeenCalledTimes(1);
    });

    it("空卡面且无错误时展示加载中状态", () => {
        const { getByTestId, getByText } = render(ReviewCardBody, {
            props: {
                cardHtml: "",
                faceError: "",
                t: mockT,
            },
        });

        expect(getByTestId("review-face-loading")).toBeTruthy();
        expect(getByText("加载中...")).toBeTruthy();
    });

    it("正常渲染卡面正文内容并响应单击与双击交互", async () => {
        const onCardContentClick = vi.fn();
        const onCardContentDblClick = vi.fn();

        const { getByTestId, getByText, rerender } = render(ReviewCardBody, {
            props: {
                cardHtml: "<p>闪卡完整内容答案</p>",
                maskedCardHtml: "<p>闪卡[__]内容答案</p>",
                showAnswer: false,
                t: mockT,
                onCardContentClick,
                onCardContentDblClick,
            },
        });

        const content = getByTestId("review-card-content");
        expect(content.classList.contains("lv-masked")).toBe(true);
        expect(getByText("闪卡[__]内容答案")).toBeTruthy();

        await fireEvent.click(content);
        expect(onCardContentClick).toHaveBeenCalledTimes(1);

        await fireEvent.dblClick(content);
        expect(onCardContentDblClick).toHaveBeenCalledTimes(1);

        // 翻面到答案态
        rerender({
            cardHtml: "<p>闪卡完整内容答案</p>",
            maskedCardHtml: "<p>闪卡[__]内容答案</p>",
            showAnswer: true,
            t: mockT,
        });

        expect(content.classList.contains("lv-masked")).toBe(false);
        expect(getByText("闪卡完整内容答案")).toBeTruthy();
    });

    it("展示富内容提示徽章", () => {
        const { getByTestId, getByText } = render(ReviewCardBody, {
            props: {
                cardHtml: "<p>复杂公式与表格内容</p>",
                faceHints: ["table", "math"],
                faceHintText: (k) => (k === "table" ? "包含表格" : "包含公式"),
                t: mockT,
            },
        });

        expect(getByTestId("review-face-hints")).toBeTruthy();
        expect(getByText("包含表格")).toBeTruthy();
        expect(getByText("包含公式")).toBeTruthy();
        expect(getByText("可横向滚动查看完整内容")).toBeTruthy();
    });

    it("属性问答卡在正面完全遮蔽笔记正文，且支持 reversedRecall 翻转问答自测", () => {
        const { getByText, queryByText, rerender } = render(ReviewCardBody, {
            props: {
                cardHtml: "<p>闭包是函数与其词法环境的组合。</p>",
                customRiffTitle: "什么是闭包？",
                showAnswer: false,
                reversedRecall: false,
                t: mockT,
            },
        });

        // 正面：必须展示题干问题，绝不泄露正文答案
        expect(getByText("什么是闭包？")).toBeTruthy();
        expect(queryByText("闭包是函数与其词法环境的组合")).toBeNull();

        // 翻面：呈现答案
        rerender({
            cardHtml: "<p>闭包是函数与其词法环境的组合。</p>",
            customRiffTitle: "什么是闭包？",
            showAnswer: true,
            reversedRecall: false,
            t: mockT,
        });
        expect(getByText("闭包是函数与其词法环境的组合。")).toBeTruthy();

        // 激活 reversedRecall（翻转问答）：正面以笔记正文为题面，反面揭晓概念标题
        rerender({
            cardHtml: "<p>闭包是函数与其词法环境的组合。</p>",
            customRiffTitle: "什么是闭包？",
            showAnswer: false,
            reversedRecall: true,
            t: mockT,
        });
        expect(getByText("闭包是函数与其词法环境的组合。")).toBeTruthy();
        expect(queryByText("什么是闭包？")).toBeNull();

        // 翻转模式下翻面揭晓原概念
        rerender({
            cardHtml: "<p>闭包是函数与其词法环境的组合。</p>",
            customRiffTitle: "什么是闭包？",
            showAnswer: true,
            reversedRecall: true,
            t: mockT,
        });
        expect(getByText("什么是闭包？")).toBeTruthy();
    });

    it("零标记属性问答 3 子型：直接问答展示正文题干，背诵自测支持提示展开，双面对照支持方向切换", async () => {
        const onToggleReversed = vi.fn();
        // 1. 直接问答型：正面=块正文题干，背面=custom-lv-answer
        const { getByText, queryByText, getByTestId, rerender } = render(ReviewCardBody, {
            props: {
                currentCardID: "c-direct",
                cardHtml: "<p>什么是幂等性？</p>",
                customRiffTitle: "",
                customRiffAnswer: "重复执行产生相同结果",
                cardAttrs: { "custom-lv-attr-subtype": "direct", "custom-lv-answer": "重复执行产生相同结果" },
                showAnswer: false,
                t: mockT,
            },
        });
        expect(getByText("什么是幂等性？")).toBeTruthy();
        expect(queryByText("重复执行产生相同结果")).toBeNull();
        rerender({
            currentCardID: "c-direct",
            cardHtml: "<p>什么是幂等性？</p>",
            customRiffTitle: "",
            customRiffAnswer: "重复执行产生相同结果",
            cardAttrs: { "custom-lv-attr-subtype": "direct", "custom-lv-answer": "重复执行产生相同结果" },
            showAnswer: true,
            t: mockT,
        });
        expect(getByText("重复执行产生相同结果")).toBeTruthy();

        // 2. 背诵自测型：正面=标题，支持点击展开关键词提示
        rerender({
            currentCardID: "c-recite",
            cardHtml: "<p>完整背诵正文要点</p>",
            customRiffTitle: "背诵标题",
            customRiffAnswer: "",
            cardAttrs: { "custom-lv-attr-subtype": "recite", "custom-lv-hint": "核心关键词提示" },
            showAnswer: false,
            t: mockT,
        });
        expect(getByText("背诵标题")).toBeTruthy();
        expect(queryByText("完整背诵正文要点")).toBeNull();
        expect(queryByText("核心关键词提示")).toBeNull();
        await fireEvent.click(getByTestId("attr-qa-hint-toggle"));
        expect(getByTestId("attr-qa-hint-body").textContent).toContain("核心关键词提示");

        // 3. 双面对照型：支持点击切换正反方向
        rerender({
            currentCardID: "c-dual",
            cardHtml: "<p>ephemeral definition</p>",
            customRiffTitle: "ephemeral",
            customRiffAnswer: "短暂的",
            cardAttrs: { "custom-lv-attr-subtype": "dual", "custom-lv-bidi": "true" },
            showAnswer: false,
            reversedRecall: false,
            onToggleReversed,
            t: mockT,
        });
        expect(getByText("ephemeral")).toBeTruthy();
        await fireEvent.click(getByTestId("attr-qa-dual-toggle"));
        expect(onToggleReversed).toHaveBeenCalledTimes(1);
    });

    it("双面对照关闭双向开关（custom-lv-bidi=\"false\"）时，复习面严禁显示反向切换按钮", () => {
        const onToggleReversed = vi.fn();
        const { queryByTestId, getByText } = render(ReviewCardBody, {
            props: {
                currentCardID: "c-dual-no-bidi",
                cardHtml: "<p>idempotent definition</p>",
                customRiffTitle: "idempotent",
                customRiffAnswer: "幂等的",
                cardAttrs: { "custom-lv-attr-subtype": "dual", "custom-lv-bidi": "false" },
                showAnswer: false,
                reversedRecall: false,
                onToggleReversed,
                t: mockT,
            },
        });
        expect(getByText("idempotent")).toBeTruthy();
        expect(queryByTestId("attr-qa-dual-toggle")).toBeNull();
    });

    it("显式 recite 与 dual 携带无效答案属性（custom-riff-answer=???）时回退有效正文，dual 反向不把 ??? 当题干", () => {
        // 1. recite 正向：主答案展示有效正文「重复执行产生相同结果」，绝不展示 ???
        const reciteView = render(ReviewCardBody, {
            props: {
                currentCardID: "c-recite-invalid-attr",
                cardHtml: "<p>重复执行产生相同结果</p>",
                customRiffTitle: "何谓幂等性？",
                customRiffAnswer: "???",
                cardAttrs: {
                    "custom-lv-attr-subtype": "recite",
                    "custom-riff-title": "何谓幂等性？",
                    "custom-riff-answer": "???",
                },
                showAnswer: true,
                t: mockT,
            },
        });
        expect(reciteView.getByText("重复执行产生相同结果")).toBeTruthy();
        expect(reciteView.queryByText("???")).toBeNull();
        reciteView.unmount();

        // 2. dual 正向与反向：均以有效正文作为释义/反向题干，绝不把 ??? 当题干或主答案
        const dualView = render(ReviewCardBody, {
            props: {
                currentCardID: "c-dual-invalid-attr",
                cardHtml: "<p>重复执行产生相同结果</p>",
                customRiffTitle: "何谓幂等性？",
                customRiffAnswer: "???",
                cardAttrs: {
                    "custom-lv-attr-subtype": "dual",
                    "custom-riff-title": "何谓幂等性？",
                    "custom-riff-answer": "???",
                    "custom-lv-bidi": "true",
                },
                showAnswer: true,
                reversedRecall: false,
                t: mockT,
            },
        });
        expect(dualView.getByText("重复执行产生相同结果")).toBeTruthy();
        expect(dualView.queryByText("???")).toBeNull();

        dualView.rerender({
            currentCardID: "c-dual-invalid-attr",
            cardHtml: "<p>重复执行产生相同结果</p>",
            customRiffTitle: "何谓幂等性？",
            customRiffAnswer: "???",
            cardAttrs: {
                "custom-lv-attr-subtype": "dual",
                "custom-riff-title": "何谓幂等性？",
                "custom-riff-answer": "???",
                "custom-lv-bidi": "true",
            },
            showAnswer: false,
            reversedRecall: true,
            t: mockT,
        });
        expect(dualView.getByText("重复执行产生相同结果")).toBeTruthy();
        expect(dualView.queryByText("???")).toBeNull();
        expect(dualView.queryByText("何谓幂等性？")).toBeNull();
    });

    it.each(["", "???"])("双面对照纯图片释义正文（属性 %j）在正向、反向题面及揭晓态均完整保留图片且剥离装饰/属性泄题", async (customAnswer) => {
        const { validateCardEntry } = await import("@/core/card-entry-gate");
        const { validateFlashcardMarkdown } = await import("@/core/flashcard-quality");
        const { parseCardAttrsMetadata } = await import("@/core/card-face");

        const markdown = "![](assets/definition.png)";
        const cardHtml = '<div class="p" custom-riff-title="Choose the concept" custom-riff-answer="???"><div class="protyle-action"></div><div contenteditable="true"><span data-type="img"><img src="assets/definition.png" alt=""></span></div><div class="protyle-attr">&#8203;</div></div>';
        const attrs = {
            "custom-lv-attr-subtype": "dual",
            "custom-lv-bidi": "true",
            "custom-riff-title": "Choose the concept",
            "custom-riff-answer": customAnswer,
        };

        expect(validateCardEntry({ blockID: "image-dual", markdown, attrs })).toMatchObject({ ok: true, kind: "attribute-qa" });
        expect(validateFlashcardMarkdown(markdown, attrs)).toBeNull();
        const meta = parseCardAttrsMetadata(attrs, "", "", 0, () => null);
        expect(meta.customRiffAnswer).toBe("");

        // 1. 正向揭晓答案：主答案区呈现图片
        const forward = render(ReviewCardBody, {
            props: {
                currentCardID: "image-dual",
                cardHtml,
                cardAttrs: attrs,
                customRiffTitle: meta.customRiffTitle,
                customRiffAnswer: meta.customRiffAnswer,
                reversedRecall: false,
                showAnswer: true,
                t: mockT,
            },
        });
        expect(forward.getByTestId("review-card-content").querySelector(".lv-card-a-body img")?.getAttribute("src")).toBe("assets/definition.png");
        forward.unmount();

        // 2. 反向问题态：题干区完整呈现图片，且剥离 protyle 装饰与 custom-riff-title 防泄题
        const reversedQ = render(ReviewCardBody, {
            props: {
                currentCardID: "image-dual",
                cardHtml,
                cardAttrs: attrs,
                customRiffTitle: meta.customRiffTitle,
                customRiffAnswer: meta.customRiffAnswer,
                reversedRecall: true,
                showAnswer: false,
                t: mockT,
            },
        });
        const questionEl = reversedQ.getByTestId("review-card-content").querySelector(".lv-qa-attr-title");
        expect(questionEl?.textContent?.trim()).toBe("");
        expect(questionEl?.querySelector("img")?.getAttribute("src")).toBe("assets/definition.png");
        expect(questionEl?.querySelector(".protyle-attr, .protyle-action")).toBeNull();
        expect(questionEl?.querySelector("[custom-riff-title]")).toBeNull();
        expect(questionEl?.querySelector("[contenteditable]")).toBeNull();
        expect(reversedQ.queryByText("Choose the concept")).toBeNull();

        // 3. 反向揭晓态：上方题干仍完整保留图片且只读无 contenteditable，下方揭晓原概念标题
        reversedQ.rerender({
            currentCardID: "image-dual",
            cardHtml,
            cardAttrs: attrs,
            customRiffTitle: meta.customRiffTitle,
            customRiffAnswer: meta.customRiffAnswer,
            reversedRecall: true,
            showAnswer: true,
            t: mockT,
        });
        const revealedEl = reversedQ.getByTestId("review-card-content");
        expect(revealedEl.querySelector(".lv-qa-attr-title img")?.getAttribute("src")).toBe("assets/definition.png");
        expect(revealedEl.querySelector(".lv-qa-attr-title [contenteditable]")).toBeNull();
        expect(revealedEl.querySelector(".lv-card-a-body")?.textContent).toContain("Choose the concept");
    });

    it("可点击揭晓的挖空 mark 具备键盘可达性（tabindex/role/aria-label + Enter 触发）", async () => {
        const onCardContentClick = vi.fn();
        const cardHtml = `<p>光合作用的场所是 <span data-type="mark">叶绿体</span>。</p>`;
        const { getByTestId, rerender } = render(ReviewCardBody, {
            props: {
                cardHtml,
                maskedCardHtml: cardHtml,
                showAnswer: false,
                t: mockT,
                onCardContentClick,
            },
        });
        const content = getByTestId("review-card-content");
        const mark = content.querySelector("span[data-type='mark']") as HTMLElement;
        expect(mark.getAttribute("tabindex")).toBe("0");
        expect(mark.getAttribute("role")).toBe("button");
        expect(mark.getAttribute("aria-label")).toBeTruthy();
        await fireEvent.keyDown(mark, { key: "Enter" });
        expect(onCardContentClick).toHaveBeenCalledTimes(1);

        rerender({ cardHtml, maskedCardHtml: cardHtml, showAnswer: true, t: mockT, onCardContentClick });
        const markAfter = getByTestId("review-card-content").querySelector("span[data-type='mark']") as HTMLElement;
        expect(markAfter.getAttribute("tabindex")).toBeNull();
    });

    it("旧版考试联动卡显示兜底提示与一键修复按钮", async () => {
        const onRepairLegacyExamCard = vi.fn();
        const { getByTestId, getByText } = render(ReviewCardBody, {
            props: {
                cardHtml: `<p>【判断示例】题干 <span data-type="mark">见题目解析</span></p>`,
                showAnswer: false,
                t: mockT,
                legacyExamCard: true,
                onRepairLegacyExamCard,
            },
        });
        expect(getByTestId("legacy-exam-card-hint")).toBeTruthy();
        expect(getByText(/旧版考试联动卡/)).toBeTruthy();
        await fireEvent.click(getByTestId("legacy-exam-repair-btn"));
        expect(onRepairLegacyExamCard).toHaveBeenCalledTimes(1);
    });
});
