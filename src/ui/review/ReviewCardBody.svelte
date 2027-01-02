<script lang="ts">
    import LvIcon from "../kit/LvIcon.svelte";
    import { resolveReviewFaceKind, type ReviewFaceKind, resolveAttrQaSubtype, sanitizeBlockBodyHtmlForFace, sanitizeReviewCardDomHtml, renderSuperBlockAnswerFace, scopeCustomCardCss, renderAttrQaQuestionFace, renderAttrQaAnswerFace, formatMarkdownToSafeHtml } from "@/core/card-face";
    import { isMeaningfulCardAnswerAttr } from "@/core/flashcard-quality";
    import { cleanChoiceHtml, type InteractiveQuizData } from "@/core/quiz-interactive";
    import { mathTokensPresent, renderMathIn } from "@/libs/math-render";
    import { mermaidTokensPresent, renderMermaidIn } from "@/libs/mermaid-render";
    import { parseSequenceCard, advanceSequenceStep, revealAllSequence, resetSequenceProgress, type SequenceCardModel } from "@/core/sequence-card";
    import ReviewInteractiveQuiz from "./ReviewInteractiveQuiz.svelte";
    import ReviewSequenceCard from "./ReviewSequenceCard.svelte";

    interface Props {
        cardHtml?: string;
        faceError?: string;
        currentCardID?: string;
        showAnswer?: boolean;
        isPeeking?: boolean;
        maskedCardHtml?: string;
        interactiveQuiz?: InteractiveQuizData | null;
        selectedChoiceKeys?: string[];
        userJudgeChoice?: boolean | null;
        typingInput?: string;
        cardFontScale?: number;
        customCardCss?: string;
        customRiffTitle?: string;
        /** 免侵入问答卡自定义答案（custom-riff-answer）；为空表示回退笔记正文 */
        customRiffAnswer?: string;
        /** 翻转问答自测开关（R 键激活） */
        reversedRecall?: boolean;
        cardAttrs?: Record<string, string> | null;
        faceKind?: ReviewFaceKind;
        faceHints?: string[];
        faceHintText?: (key: string) => string;
        t: any;
        onRetryFace?: () => void;
        onCardContentClick?: (e: MouseEvent) => void;
        onCardContentDblClick?: (e: MouseEvent) => void;
        onOptionPick?: (key: string) => void;
        onSubmitChoice?: () => void;
        onJudgePick?: (choice: boolean) => void;
        onFillCheck?: () => void;
        onTypingInput?: (val: string) => void;
        onSequenceFullyRevealed?: () => void;
        onToggleReversed?: () => void;
        /** 旧版考试联动卡（缺题型属性）兜底提示 + 一键修复入口 */
        legacyExamCard?: boolean;
        onRepairLegacyExamCard?: () => void;
    }

    let {
        cardHtml = "",
        faceError = "",
        currentCardID = "",
        showAnswer = false,
        isPeeking = false,
        maskedCardHtml = "",
        interactiveQuiz = null,
        selectedChoiceKeys = [],
        userJudgeChoice = null,
        typingInput = "",
        cardFontScale = 1,
        customCardCss = "",
        customRiffTitle = "",
        customRiffAnswer = "",
        reversedRecall = false,
        cardAttrs = null,
        faceKind,
        faceHints = [],
        faceHintText = (k: string) => k,
        t,
        onRetryFace = () => {},
        onCardContentClick = () => {},
        onCardContentDblClick = () => {},
        onOptionPick = () => {},
        onSubmitChoice = () => {},
        onJudgePick = () => {},
        onFillCheck = () => {},
        onTypingInput = () => {},
        onSequenceFullyRevealed = () => {},
        onToggleReversed,
        legacyExamCard = false,
        onRepairLegacyExamCard,
    }: Props = $props();

    /** 判断当前卡片是否为 RemNote 风格列表阶梯展开卡 */
    const kind = $derived(faceKind ?? resolveReviewFaceKind(cardHtml, cardAttrs, customRiffTitle, customRiffAnswer));
    const isSeq = $derived(kind === "sequence");
    let seqModel = $state<SequenceCardModel | null>(null);

    $effect(() => {
        if (isSeq && cardHtml) {
            seqModel = parseSequenceCard(cardHtml, customRiffTitle, currentCardID);
        } else {
            seqModel = null;
        }
    });

    $effect(() => {
        if (showAnswer && seqModel && !seqModel.isFullyRevealed) {
            seqModel = revealAllSequence(seqModel);
        }
    });

    export function stepSequenceCard(forceAll = false): boolean {
        if (!isSeq || !seqModel || seqModel.isFullyRevealed) return false;
        if (forceAll) {
            seqModel = revealAllSequence(seqModel);
            onSequenceFullyRevealed();
            return false;
        }
        seqModel = advanceSequenceStep(seqModel);
        if (seqModel.isFullyRevealed) {
            onSequenceFullyRevealed();
        }
        return true;
    }

    export function resetSequenceCard(): boolean {
        if (!isSeq || !seqModel) return false;
        seqModel = resetSequenceProgress(seqModel);
        return true;
    }

    const effectiveShowAnswer = $derived(showAnswer || isPeeking);

    /** 判断当前卡片是否为属性问答卡（涵盖直接问答 / 背诵自测 / 双面对照 3 子型；遮挡卡须保留原图不走纯文本替换） */
    const isQaCard = $derived(kind === "attr-qa");
    const attrQaSubtype = $derived(
        isQaCard ? (resolveAttrQaSubtype(cardAttrs, cardHtml, customRiffTitle, customRiffAnswer) ?? "recite") : null
    );
    const attrBidiEnabled = $derived(
        attrQaSubtype === "dual" && String(cardAttrs?.["custom-lv-bidi"] ?? "").trim().toLowerCase() !== "false"
    );
    const attrHint = $derived(String(cardAttrs?.["custom-lv-hint"] || "").trim());
    let hintExpanded = $state(false);
    $effect(() => {
        void currentCardID;
        hintExpanded = false;
    });

    const effectiveCustomAnswer = $derived.by(() => {
        const trimmed = (customRiffAnswer ?? "").trim();
        return trimmed && isMeaningfulCardAnswerAttr(trimmed) ? trimmed : "";
    });

    /** 属性问答卡答案面：按 direct / recite / dual 3 子型精确呈现（无效属性绝不覆盖有效正文） */
    const attrQaAnswerHtml = $derived.by(() => {
        const customA = effectiveCustomAnswer;
        if (attrQaSubtype === "direct" || (!customRiffTitle && customA)) {
            const safeBody = sanitizeBlockBodyHtmlForFace(cardHtml);
            if (reversedRecall) {
                return renderAttrQaAnswerFace(
                    safeBody,
                    customA,
                    t?.reviewAttrAnswerOriginalPrompt ?? "原题干 (正文)",
                    "",
                    "",
                    { subtype: "direct", reversed: true },
                );
            }
            return renderAttrQaAnswerFace(
                formatMarkdownToSafeHtml(customA),
                safeBody,
                t?.reviewAttrAnswerCustom ?? "参考答案",
                "",
                "",
                { subtype: "direct", questionIsHtml: true },
            );
        }
        if (reversedRecall) {
            // 翻转作答：题面为自定义答案或受控富文本正文（保留图片/公式等富内容，剥离属性与编辑器装饰），背面为题干概念
            const hasCustom = Boolean(customA);
            const prompt = hasCustom ? customA : sanitizeBlockBodyHtmlForFace(cardHtml);
            return renderAttrQaAnswerFace(
                formatMarkdownToSafeHtml(customRiffTitle),
                prompt,
                t?.reviewAttrAnswerOriginalPrompt ?? "题干 / 概念名称",
                "",
                "",
                { subtype: attrQaSubtype, questionIsHtml: !hasCustom, reversed: true },
            );
        }
        if (!customA) return renderAttrQaAnswerFace(cardHtml, customRiffTitle, undefined, "", "", { subtype: attrQaSubtype });
        return renderAttrQaAnswerFace(
            formatMarkdownToSafeHtml(customA),
            customRiffTitle,
            t?.reviewAttrAnswerCustom ?? "参考答案",
            cardHtml,
            t?.reviewAttrAnswerNote ?? "笔记原文",
            { subtype: attrQaSubtype },
        );
    });

    /** 属性问答卡问题面：支持直接问答、背诵自测与双面对照 */
    const attrQaQuestionHtml = $derived.by(() => {
        const customA = effectiveCustomAnswer;
        if (attrQaSubtype === "direct" || (!customRiffTitle && customA)) {
            if (reversedRecall) {
                return renderAttrQaQuestionFace(customA, { subtype: "direct", reversed: true });
            }
            return renderAttrQaQuestionFace(sanitizeBlockBodyHtmlForFace(cardHtml), { subtype: "direct", questionIsHtml: true });
        }
        if (reversedRecall) {
            const hasCustom = Boolean(customA);
            return renderAttrQaQuestionFace(
                hasCustom ? customA : sanitizeBlockBodyHtmlForFace(cardHtml),
                { subtype: attrQaSubtype, questionIsHtml: !hasCustom, reversed: true },
            );
        }
        return renderAttrQaQuestionFace(customRiffTitle, { subtype: attrQaSubtype });
    });

    const canClickCloze = $derived(!interactiveQuiz || interactiveQuiz.kind === "free-recall");

    const faceHtml = $derived(effectiveShowAnswer
        ? isQaCard ? attrQaAnswerHtml : kind === "superblock" ? renderSuperBlockAnswerFace(cardHtml) : cardHtml
        : isQaCard ? attrQaQuestionHtml : maskedCardHtml);
    const rawDisplayHtml = $derived(interactiveQuiz?.kind === "choice" && interactiveQuiz.options.length >= 2
        ? cleanChoiceHtml(faceHtml, interactiveQuiz.options)
        : faceHtml);
    let displayHtml = $derived(sanitizeReviewCardDomHtml(rawDisplayHtml));

    let contentEl = $state<HTMLDivElement | null>(null);
    /** 公式揭晓瞬间锁高，改由 style:min-height 声明式落地，不再直写 DOM style。 */
    let lockedMinHeight = $state("");

    /**
     * 自定义卡面 CSS 限定在复习卡面内：创建真实的 style 元素并用 textContent 写入，
     * 绝不把 CSS 拼成 HTML 字符串再交给模板插值，闭合标签注入面彻底消失。
     */
    $effect(() => {
        const root = contentEl;
        void displayHtml;
        const scoped = scopeCustomCardCss(customCardCss, ".lv-review .lv-card");
        if (!root) return;
        let styleEl = root.querySelector<HTMLStyleElement>("style[data-lv-custom-card-css]");
        if (!scoped) {
            styleEl?.remove();
            return;
        }
        if (!styleEl) {
            styleEl = document.createElement("style");
            styleEl.setAttribute("data-lv-custom-card-css", "true");
            root.prepend(styleEl);
        }
        styleEl.textContent = scoped;
    });

    $effect(() => {
        if (!cardHtml && !displayHtml) return;
        // 追踪 showAnswer：翻面时答案区公式揭晓，重新触发 KaTeX 渲染；锁高避免公式展开瞬间卡面高度跳动
        void showAnswer;
        if (mathTokensPresent(displayHtml) || mathTokensPresent(cardHtml)) {
            const prevHeight = contentEl?.clientHeight ?? 0;
            if (prevHeight > 0) {
                lockedMinHeight = `${prevHeight}px`;
            }
            const timer = setTimeout(() => {
                try {
                    if (contentEl && typeof (window as any).siyuan?.initKaTeX === "function") {
                        (window as any).siyuan.initKaTeX(contentEl);
                    }
                } catch {}
                void renderMathIn(contentEl).finally(() => {
                    lockedMinHeight = "";
                });
            }, 0);
            return () => {
                clearTimeout(timer);
                lockedMinHeight = "";
            };
        }
    });

    /**
     * mermaid：内核 getBlockDOM 只给代码块源码，卡面按需加载宿主同款 mermaid 渲染；
     * 卸载/切卡时取消在途渲染，避免把上一张图贴到新卡面。
     */
    $effect(() => {
        const root = contentEl;
        void displayHtml;
        void showAnswer;
        if (!root || (!mermaidTokensPresent(displayHtml) && !mermaidTokensPresent(cardHtml))) return;
        let cancelled = false;
        const timer = setTimeout(() => {
            if (cancelled) return;
            void renderMermaidIn(root, () => !cancelled && root.isConnected);
        }, 0);
        return () => {
            cancelled = true;
            clearTimeout(timer);
        };
    });

    /**
     * 超长图识别（3.9 原生遮挡图 / 长截图）：5:1 长图在 max-height 约束下会被等比压成细条，
     * 遮挡框随之挤成不可点的小方块。这里按自然宽高比打方向标记，交给 CSS 分方向放宽尺寸；
     * 图片经 {@html} 注入，模板无法绑定，只能在 DOM 更新后标记。
     */
    $effect(() => {
        const root = contentEl;
        void displayHtml;
        if (!root) return;
        markLongImages(root);
    });

    /** 可点击揭晓的挖空 mark 补键盘可达性（tabindex/role/aria-label），翻面或交互题型时移除。 */
    $effect(() => {
        const root = contentEl;
        void displayHtml;
        void effectiveShowAnswer;
        void canClickCloze;
        if (!root) return;
        const clickable = !effectiveShowAnswer && canClickCloze;
        const marks = root.querySelectorAll<HTMLElement>("mark:not(.lv-step-revealed), span[data-type='mark']:not(.lv-step-revealed)");
        for (const mark of marks) {
            if (clickable) {
                mark.setAttribute("tabindex", "0");
                mark.setAttribute("role", "button");
                mark.setAttribute("aria-label", t?.review?.clozeRevealAria ?? "点击或按 Enter 揭晓挖空");
            } else {
                mark.removeAttribute("tabindex");
                mark.removeAttribute("role");
                mark.removeAttribute("aria-label");
            }
        }
    });

    function onContentKeydown(e: KeyboardEvent) {
        if (e.key !== "Enter" && e.key !== " ") return;
        const target = e.target as HTMLElement | null;
        if (!target || typeof target.closest !== "function") return;
        const mark = target.closest("mark, span[data-type='mark']") as HTMLElement | null;
        if (!mark || !contentEl?.contains(mark)) return;
        if (effectiveShowAnswer || !canClickCloze) return;
        e.preventDefault();
        onCardContentClick(e as unknown as MouseEvent);
    }

    function markLongImages(root: HTMLElement) {
        const images = Array.from(root.querySelectorAll("img"));
        for (const img of images) {
            const mark = () => {
                try {
                    const width = img.naturalWidth;
                    const height = img.naturalHeight;
                    if (!width || !height) return;
                    const ratio = width / height;
                    const orientation = ratio >= 3 ? "wide" : ratio <= 1 / 3 ? "tall" : "";
                    if (orientation) {
                        img.setAttribute("data-lv-image-orientation", orientation);
                        img.classList.add("lv-long-image");
                    } else {
                        img.removeAttribute("data-lv-image-orientation");
                        img.classList.remove("lv-long-image");
                    }
                } catch {
                    // 未解码/已卸载的图片：保持默认样式
                }
            };
            if (img.complete) {
                mark();
            } else {
                img.addEventListener("load", mark, { once: true });
            }
        }
    }
</script>

{#if !cardHtml && faceError}
    <!-- AS-3：卡面加载失败占位（不白屏；重试不丢队列位置） -->
    <div
        class="lv-center"
        style="display: flex; flex-direction: column; gap: calc(var(--lv-space-unit) * 5); align-items: center; justify-content: center; min-height: 220px"
        role="alert"
        aria-live="assertive"
        data-testid="review-face-error"
    >
        <span style="font-size: var(--lv-type-hero-size)"><LvIcon name="warning" size={30} /></span>
        <span class="ft__smaller ft__on-surface" style="text-align: center; max-width: 48em; text-wrap: pretty; line-height: var(--lv-lh-reading, 1.65);">{faceError}</span>
        <button
            type="button"
            class="b3-button b3-button--outline b3-button--small lv-btn-tool"
            title={t?.dashboard?.refresh ?? "刷新"}
            onclick={onRetryFace}
            data-testid="review-retry-face-btn"
        >
            <LvIcon name="refresh" size={12} />
            <span>{t?.dashboard?.refresh ?? "刷新"}</span>
        </button>
    </div>
{:else if !cardHtml}
    <div class="lv-center" style="min-height: 220px" role="status" aria-busy="true" data-testid="review-face-loading">
        <span class="ft__smaller ft__on-surface">{t?.dashboard?.loading ?? "加载中..."}</span>
    </div>
{:else}
    {#if legacyExamCard}
        <div class="lv-legacy-exam-hint" role="note" data-testid="legacy-exam-card-hint">
            <LvIcon name="warning" size={14} />
            <span>{t?.review?.legacyExamCardHint ?? "这是一张旧版考试联动卡，缺少题型信息；可先预览再修复为判断/单选/多选交互卡。"}</span>
            {#if onRepairLegacyExamCard}
                <button
                    type="button"
                    class="b3-button b3-button--small b3-button--outline"
                    onclick={onRepairLegacyExamCard}
                    data-testid="legacy-exam-repair-btn"
                >
                    {t?.review?.legacyExamRepairBtn ?? "一键修复"}
                </button>
            {/if}
        </div>
    {/if}
    {#key currentCardID}
        {#if isSeq && seqModel}
            <!-- RemNote 风格列表阶梯展开卡视图（Zero CLS + 状态机步进） -->
            <ReviewSequenceCard
                bind:model={seqModel}
                {t}
                {showAnswer}
                {isPeeking}
                onFullyRevealed={onSequenceFullyRevealed}
            />
        {:else}
            <!-- 闪卡自定义题面标题（custom-riff-title）：若为问答卡，已在卡面正文内作为主问答渲染；若非问答卡，展示顶部情境徽章 -->
            {#if customRiffTitle && !isQaCard}
                <div class="lv-riff-title-badge" title="闪卡自定义题面">
                    <LvIcon name="target" size={12} />
                    <span>{customRiffTitle}</span>
                </div>
            {/if}

            <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
            <!-- 灵动感（R53 纪律内）：切卡 140ms 单次淡入，只动 opacity；翻面淡入由 lv-anim-glow 承担 -->
            <div
                class="lv-card-content lv-unified-face"
                bind:this={contentEl}
                class:has-interactive-choice={interactiveQuiz?.kind === "choice" && interactiveQuiz.options.length >= 2}
                class:lv-masked={!effectiveShowAnswer}
                class:lv-cloze-clickable={!effectiveShowAnswer && canClickCloze}
                onclick={onCardContentClick}
                ondblclick={onCardContentDblClick}
                onkeydown={onContentKeydown}
                style:font-size={`${cardFontScale || 1}em`}
                style:min-height={lockedMinHeight || null}
                data-testid="review-card-content"
            >
                {@html displayHtml}
            </div>

            {#if isQaCard && ((attrQaSubtype === "recite" && attrHint && !effectiveShowAnswer) || (attrBidiEnabled && onToggleReversed))}
                <div class="lv-qa-attr-controls" data-prevent-swipe="true">
                    {#if attrQaSubtype === "recite" && attrHint && !effectiveShowAnswer}
                        <button
                            type="button"
                            class="b3-button b3-button--small b3-button--outline lv-btn-tool"
                            data-testid="attr-qa-hint-toggle"
                            aria-expanded={hintExpanded}
                            onclick={(e) => { e.stopPropagation(); hintExpanded = !hintExpanded; }}
                        >
                            <LvIcon name="lightbulb" size={12} />
                            <span>{hintExpanded ? "收起提示" : "展开关键词提示"}</span>
                        </button>
                    {/if}
                    {#if attrBidiEnabled && onToggleReversed}
                        <button
                            type="button"
                            class="b3-button b3-button--small b3-button--outline lv-btn-tool"
                            data-testid="attr-qa-dual-toggle"
                            onclick={(e) => { e.stopPropagation(); onToggleReversed?.(); }}
                        >
                            <LvIcon name="swap" size={12} />
                            <span>{reversedRecall ? "切换为正向 (概念 → 释义)" : "切换为反向 (释义 → 概念)"}</span>
                        </button>
                    {/if}
                </div>
                {#if attrQaSubtype === "recite" && attrHint && !effectiveShowAnswer && hintExpanded}
                    <div class="lv-qa-hint-callout" data-testid="attr-qa-hint-body" role="note">
                        <LvIcon name="lightbulb" size={13} />
                        <span>{attrHint}</span>
                    </div>
                {/if}
            {/if}

            <!-- 交互式题型作答组件（选择题/判断题/填空题） -->
            <ReviewInteractiveQuiz
                {interactiveQuiz}
                {t}
                showAnswer={effectiveShowAnswer}
                {selectedChoiceKeys}
                {userJudgeChoice}
                {typingInput}
                {onOptionPick}
                {onSubmitChoice}
                {onJudgePick}
                {onFillCheck}
                {onTypingInput}
            />
        {/if}
    {/key}
{/if}

{#if faceHints.length > 0 && !faceError && !isSeq}
    <!-- AS-3：富内容提示行（特征告知 + 窄屏横滚提示；只读不遮挡） -->
    <div
        class="fn__flex fn__flex-wrap ft__smaller ft__on-surface lv-face-hints"
        style="gap: calc(var(--lv-space-unit) * 3); margin-top: var(--lv-sp-2)"
        role="note"
        data-testid="review-face-hints"
    >
        {#each faceHints as hintKey (hintKey)}
            <span class="lv-chip2 lv-chip2--default">{faceHintText(hintKey)}</span>
        {/each}
        <span class="ft__on-surface">{t?.aiFace?.scrollHint ?? "可横向滚动"}</span>
    </div>
{/if}

<style lang="scss">
    .lv-legacy-exam-hint {
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 8px;
        margin-bottom: var(--lv-sp-2);
        padding: 8px 12px;
        border: 1px solid color-mix(in srgb, var(--lv-color-warning, #b45309) 40%, var(--lv-border));
        border-radius: var(--lv-r-m);
        background: color-mix(in srgb, var(--lv-color-warning, #b45309) 8%, var(--lv-color-surface));
        color: var(--lv-color-text);
        font-size: var(--lv-type-meta-size);
        line-height: 1.5;

        > span {
            flex: 1 1 220px;
            min-width: 0;
        }

        @media (max-width: 680px) {
            padding: 4px 8px;
            margin-bottom: 6px;
            gap: 4px 6px;
            border-radius: var(--lv-r-s);
            font-size: var(--lv-type-meta-size, 12px);
            line-height: 1.45;

            > span {
                flex: 1 1 120px;
            }

            .b3-button {
                min-height: 28px;
                padding: 2px 8px;
                font-size: var(--lv-type-meta-size, 12px);
            }
        }
        @container (max-width: 680px) {
            padding: 4px 8px;
            margin-bottom: 6px;
            gap: 4px 6px;
            border-radius: var(--lv-r-s);
            font-size: var(--lv-type-meta-size, 12px);
            line-height: 1.45;

            > span {
                flex: 1 1 120px;
            }

            .b3-button {
                min-height: 28px;
                padding: 2px 8px;
                font-size: var(--lv-type-meta-size, 12px);
            }
        }
    }

    .lv-center {
        margin: auto;
        color: var(--lv-color-text-muted);

        .b3-button {
            touch-action: manipulation;
            user-select: none;
            -webkit-user-select: none;

            &:focus-visible {
                outline: none;
                box-shadow: var(--lv-focus-ring);
            }
        }
    }

    .lv-card-content {
        overflow-x: auto;
        max-width: 100%;
        min-width: 0;
        box-sizing: border-box;

        &.lv-masked {
            :global(mark),
            :global(span[data-type="mark"]) {
                background: color-mix(in srgb, var(--lv-color-brand, #5E59CB) 14%, var(--lv-color-surface)) !important;
                border: 1.5px dashed color-mix(in srgb, var(--lv-color-brand, #5E59CB) 60%, transparent) !important;
                border-radius: var(--lv-r-pill, 999px) !important;
                color: var(--lv-color-brand, #5E59CB) !important;
                font-weight: 600 !important;
                padding: 1px 10px !important;
                margin: 0 4px !important;
                box-shadow: 0 1px 3px color-mix(in srgb, var(--lv-color-brand, #5E59CB) 12%, transparent);
                display: inline-flex !important;
                align-items: center !important;
                justify-content: center !important;
                vertical-align: baseline;
                cursor: default;
                user-select: none !important;
                -webkit-user-select: none !important;
                transition: background-color 0.15s ease-out, border-color 0.15s ease-out, color 0.15s ease-out, box-shadow 0.15s ease-out, transform 0.15s ease-out, opacity 0.15s ease-out;
            }

            &.lv-cloze-clickable {
                :global(mark:not(.lv-step-revealed)),
                :global(span[data-type="mark"]:not(.lv-step-revealed)) {
                    cursor: pointer !important;

                    &::after {
                        content: "💭点击揭晓";
                        font-size: var(--lv-type-meta-size);
                        opacity: 0.85;
                        font-weight: 500;
                        margin-left: 2px;
                        pointer-events: none;
                    }

                    &:hover {
                        background: color-mix(in srgb, var(--lv-color-brand, #5E59CB) 22%, var(--lv-color-surface)) !important;
                        border-color: var(--lv-color-brand, #5E59CB) !important;
                        transform: translateY(-1px);
                        box-shadow: 0 2px 6px color-mix(in srgb, var(--lv-color-brand, #5E59CB) 25%, transparent) !important;
                    }
                }
            }

            &:not(.lv-cloze-clickable) {
                :global(mark:not(.lv-step-revealed)),
                :global(span[data-type="mark"]:not(.lv-step-revealed)) {
                    cursor: default !important;

                    &::after {
                        content: "［ ？ ］";
                        font-size: var(--lv-type-meta-size);
                        opacity: 0.72;
                        font-weight: 500;
                        margin-left: 2px;
                        pointer-events: none;
                    }
                }
            }
        }

        &:not(.lv-masked) {
            :global(mark),
            :global(span[data-type="mark"]) {
                background: color-mix(in srgb, var(--lv-color-success, #10B981) 16%, transparent) !important;
                color: var(--lv-color-text) !important;
                border-radius: var(--lv-r-s);
                padding: 1px 6px;
                font-weight: 600;
                border-bottom: 2px solid var(--lv-color-success, #10B981);
            }
        }

        :global(p) {
            max-width: 48em;
            margin: var(--lv-sp-2) 0;
            text-wrap: pretty;
            line-height: var(--lv-lh-reading, 1.65);
        }

        :global(img) {
            max-width: 100%;
            max-height: 52vh;
            height: auto;
            object-fit: contain;
            border-radius: var(--lv-r-m);
            box-shadow: var(--lv-shadow-card);
            margin: var(--lv-sp-2) 0;
            display: inline-block;
            vertical-align: middle;
            cursor: zoom-in;
            transition: box-shadow var(--lv-dur-1) var(--lv-ease), filter var(--lv-dur-1) var(--lv-ease);
            &:hover {
                // 只用不改变几何的悬停反馈：任何 transform/scale 都会让遮挡蒙版
                // 在 hover 后与原图错位（遮罩几何在载入时按实际绘制矩形算好，不会跟着缩放重算）。
                box-shadow: var(--lv-shadow-card), 0 0 0 2px color-mix(in srgb, var(--lv-color-brand, #5E59CB) 38%, transparent);
                filter: brightness(1.02);
            }
        }

        // 3.9 原生 5:1 超长图/长截图：max-height 会把竖长图等比压成一条细窄的缝，
        // 横向长图也会被压得看不清遮挡框。按原始方向放开限制：
        // - 横向长图保持自然宽度，在卡面内横向滚动（遮罩按实际绘制矩形贴合）；
        // - 纵向长图保持容器宽度、纵向自然排布（页面滚动），不再截成细条。
        :global(img.lv-long-image[data-lv-image-orientation="wide"]) {
            max-width: none !important;
            max-height: none !important;
            width: auto !important;
            height: auto !important;
        }

        :global(img.lv-long-image[data-lv-image-orientation="tall"]) {
            max-width: 100% !important;
            max-height: none !important;
            width: auto !important;
            height: auto !important;
        }

        // T-P2-11：宽公式（块级/行间）各自成为独立横滑容器，390px 卡面不被撑宽
        :global(.language-math),
        :global(.katex-display) {
            display: block;
            max-width: 100%;
            min-width: 0;
            box-sizing: border-box;
            overflow-x: auto;
            overflow-y: hidden;
            -webkit-overflow-scrolling: touch;
            scrollbar-width: thin;
            padding: var(--lv-sp-2) var(--lv-sp-3);
            border-radius: var(--lv-r-m);
            background: color-mix(in srgb, var(--lv-color-canvas) 85%, transparent);
            margin: var(--lv-sp-2) 0;
        }

        :global(.render-node[data-type="math"]),
        :global([data-type="NodeMathBlock"]) {
            max-width: 100%;
            min-width: 0;
            box-sizing: border-box;
        }

        :global(.katex-display) > :global(.katex) {
            display: inline-block;
            min-width: max-content;
            text-align: left;
        }

        :global(pre),
        :global([data-type="NodeCodeBlock"]) {
            max-width: 100%;
            min-width: 0;
            box-sizing: border-box;
            overflow-x: auto;
            -webkit-overflow-scrolling: touch;
            scrollbar-width: thin;
        }

        :global(pre) {
            padding: var(--lv-sp-3) var(--lv-sp-4);
            border-radius: var(--lv-r-m);
            background: var(--lv-color-canvas);
            border: 1px solid var(--lv-border);
            margin: var(--lv-sp-2) 0;
        }

        :global(blockquote) {
            border-left: 3px solid var(--lv-color-brand);
            padding: var(--lv-sp-2) var(--lv-sp-3);
            margin: var(--lv-sp-2) 0;
            background: var(--lv-surface-hover);
            border-radius: 0 var(--lv-r-s) var(--lv-r-s) 0;
            color: var(--lv-color-text-muted);
            font-style: italic;
        }

        :global(ul),
        :global(ol) {
            padding-left: calc(var(--lv-space-unit) * 6);
            margin: var(--lv-sp-2) 0;
            :global(li) {
                margin: calc(var(--lv-space-unit) * 2) 0;
                line-height: var(--lv-lh-reading-loose);
                padding-left: calc(var(--lv-space-unit) * 1);
                &::marker {
                    color: var(--lv-color-brand);
                    font-weight: var(--lv-fw-semibold);
                }
            }
        }

        // T-P2-11：表格独立横滑——外层包装（.table / NodeTable / .lv-table-wrap）承担滚动，裸表自滚动兜底
        :global(.table),
        :global([data-type="NodeTable"]),
        :global(.lv-table-wrap) {
            display: block;
            max-width: 100%;
            min-width: 0;
            box-sizing: border-box;
            overflow-x: auto;
            overflow-y: hidden;
            -webkit-overflow-scrolling: touch;
            scrollbar-width: thin;
            margin: var(--lv-sp-3) 0;
        }

        :global(.table) :global(table),
        :global([data-type="NodeTable"]) :global(table),
        :global(.lv-table-wrap) :global(table) {
            display: table;
            width: max-content;
            min-width: 100%;
            max-width: none;
            overflow: visible;
        }

        :global(table) {
            display: block;
            overflow-x: auto;
            overflow-y: hidden;
            -webkit-overflow-scrolling: touch;
            scrollbar-width: thin;
            box-sizing: border-box;
            max-width: 100%;
            width: max-content;
            min-width: 100%;
            border-collapse: collapse;
            margin: var(--lv-sp-3) 0;
            :global(th),
            :global(td) {
                padding: var(--lv-sp-2) var(--lv-sp-3);
                border: 1px solid var(--lv-border);
            }
            :global(td) {
                font-variant-numeric: tabular-nums;
            }
            :global(th) {
                background: var(--lv-color-canvas);
                font-weight: var(--lv-fw-semibold);
            }
        }

        :global(.lv-mermaid-rendered) {
            display: block;
            max-width: 100%;
            min-width: 0;
            box-sizing: border-box;
            overflow-x: auto;
            overflow-y: hidden;
            -webkit-overflow-scrolling: touch;
            scrollbar-width: thin;
        }

        :global(.lv-mermaid-rendered) :global(svg) {
            display: block;
        }

        :global(img),
        :global(video),
        :global(svg) {
            max-width: 100% !important;
            height: auto !important;
            border-radius: var(--lv-r-m);
        }

        :global(.lv-qa-attr-stage) {
            display: flex;
            flex-direction: column;
            gap: 8px;
            width: 100%;
        }

        :global(.lv-qa-attr-hero) {
            display: flex;
            align-items: flex-start;
            gap: 8px;
            margin: 2px 0 6px;
        }

        :global(.lv-qa-attr-badge) {
            display: inline-flex;
            align-items: center;
            justify-content: center;
            min-width: 24px;
            height: 24px;
            padding: 0 5px;
            border-radius: var(--lv-r-s);
            background: var(--lv-color-brand);
            color: var(--lv-color-on-brand);
            font-size: var(--lv-type-meta-size);
            font-weight: var(--lv-fw-semibold);
            flex-shrink: 0;
            margin-top: 1px;
            box-shadow: 0 1px 2px rgba(0, 0, 0, 0.12);
        }

        :global(.lv-qa-attr-title) {
            font-size: var(--lv-type-heading-size);
            line-height: var(--lv-type-heading-line);
            font-weight: var(--lv-fw-semibold);
            color: var(--lv-color-text);
            flex: 1;
            text-wrap: pretty;
        }

        :global(.lv-qa-answer-placeholder) {
            display: flex;
            align-items: center;
            justify-content: center;
            padding: 10px 14px;
            border-radius: var(--lv-r-m);
            background: color-mix(in srgb, var(--lv-color-brand) 4%, var(--lv-color-canvas));
            border: 1px dashed color-mix(in srgb, var(--lv-color-brand) 25%, transparent);
            color: var(--lv-color-text-muted);
            font-size: var(--lv-type-body-size);
            text-align: center;
            margin: 6px 0;
            cursor: pointer;
            user-select: none;
            transition: background-color var(--lv-dur-1) var(--lv-ease), border-color var(--lv-dur-1) var(--lv-ease), color var(--lv-dur-1) var(--lv-ease), box-shadow var(--lv-dur-1) var(--lv-ease), transform var(--lv-dur-1) var(--lv-ease), opacity var(--lv-dur-1) var(--lv-ease);

            &:hover {
                border-color: var(--lv-color-brand);
                background: color-mix(in srgb, var(--lv-color-brand) 8%, var(--lv-color-canvas));
                color: var(--lv-color-brand);
            }
        }

        :global(.lv-qa-keyboard-hint) {
            display: flex;
            align-items: center;
            justify-content: center;
            gap: var(--lv-sp-2);
            font-size: var(--lv-type-meta-size);
            color: var(--lv-color-text-muted);
            margin-top: calc(var(--lv-space-unit) * 1);
            user-select: none;
            opacity: 0.85;

            @media (max-width: 640px) {
                display: none;
            }
        }

        :global(.lv-qa-kbd) {
            display: inline-block;
            padding: 1px 5px;
            font-size: var(--lv-type-meta-size);
            font-family: var(--b3-font-family-code, monospace);
            color: var(--lv-color-text);
            background: color-mix(in srgb, var(--lv-color-text) 8%, var(--lv-color-surface));
            border: 1px solid var(--lv-border);
            border-radius: var(--lv-r-xs);
            box-shadow: 0 1px 0 rgba(0, 0, 0, 0.1);
        }
    }

    .lv-riff-title-badge {
        display: inline-flex;
        align-items: center;
        gap: 5px;
        margin-bottom: var(--lv-sp-2);
        padding: 2px 8px;
        border-radius: var(--lv-r-tag);
        background: color-mix(in srgb, var(--lv-color-brand) 10%, var(--lv-color-surface));
        border: 1px solid color-mix(in srgb, var(--lv-color-brand) 30%, transparent);
        color: var(--lv-color-brand);
        font-size: var(--lv-type-caption-size);
        font-weight: var(--lv-fw-medium);
    }
    .lv-qa-attr-controls {
        display: flex;
        flex-wrap: wrap;
        gap: var(--lv-sp-2);
        margin-top: var(--lv-sp-2);
    }
    .lv-qa-hint-callout {
        display: flex;
        align-items: flex-start;
        gap: 6px;
        margin-top: var(--lv-sp-2);
        padding: 8px 12px;
        border-radius: var(--lv-r-m);
        background: color-mix(in srgb, var(--lv-color-brand) 8%, var(--lv-color-surface));
        border: 1px solid color-mix(in srgb, var(--lv-color-brand) 24%, transparent);
        color: var(--lv-color-text);
        font-size: var(--lv-type-control-size);
        line-height: 1.5;
    }
</style>
