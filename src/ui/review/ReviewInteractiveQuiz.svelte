<script lang="ts">
  import { isImeComposing } from "@/libs/core/lv-ime";
    import LvIcon from "@/ui/kit/LvIcon.svelte";
    import type { InteractiveQuizData } from "@/core/quiz-interactive";
    import { ensureKatex } from "@/libs/math-render";

    let {
        interactiveQuiz = null,
        showAnswer = false,
        selectedChoiceKeys = [],
        userJudgeChoice = null,
        typingInput = "",
        t = null,
        onOptionPick,
        onSubmitChoice,
        onJudgePick,
        onFillCheck,
        onTypingInput,
    }: {
        interactiveQuiz?: InteractiveQuizData | null;
        showAnswer?: boolean;
        selectedChoiceKeys?: string[];
        userJudgeChoice?: boolean | null;
        typingInput?: string;
        t?: any;
        onOptionPick: (key: string) => void;
        onSubmitChoice: () => void;
        onJudgePick: (choice: boolean) => void;
        onFillCheck: () => void;
        onTypingInput?: (val: string) => void;
    } = $props();

    function qt(key: string, fallback: string): string {
        const v = t?.review?.[key];
        return typeof v === "string" && v.trim() ? v : fallback;
    }

    function qtf(key: string, fallback: string, vars: Record<string, string | number>): string {
        let text = qt(key, fallback);
        for (const [name, value] of Object.entries(vars)) {
            text = text.replace(new RegExp(`\\$\\{${name}\\}`, "g"), String(value));
        }
        return text;
    }

    function autoFocusInput(node: HTMLElement) {
        // 移动端不自动弹软键盘，避免遮挡题目上下文与视口震荡（WCAG / Apple HIG 可访问性准则）
        const isTouchMobile = typeof window !== "undefined" && (window.innerWidth <= 768 || "ontouchstart" in window || (navigator.maxTouchPoints > 0));
        if (isTouchMobile) return;
        setTimeout(() => {
            try { node.focus(); } catch {}
        }, 50);
    }

    // 2026-11-21 走查修复（bug⑩）：QA 选项/解析为纯文本（生成时数学 span 结构已丢失），
    // 原 {text} 插值使数学卡选项显示原始 TeX（如 y = \pm \frac{b}{c} x）。
    // 方案：检测 TeX 命令 → KaTeX renderToString（throwOnError:false，输出为转义 HTML 无注入面）→ {@html} 呈现；失败回退纯文本。
    const TEX_CMD_RE = /\\[a-zA-Z]+/;
    let renderedOptions = $state<Record<string, string>>({});
    let renderedAnalysis = $state("");

    $effect(() => {
        if (!interactiveQuiz) { renderedOptions = {}; renderedAnalysis = ""; return; }
        const opts = interactiveQuiz.options ?? [];
        const analysis = interactiveQuiz.analysis ?? "";
        const needRender = opts.some((o) => TEX_CMD_RE.test(o.text ?? "")) || TEX_CMD_RE.test(analysis);
        if (!needRender) { renderedOptions = {}; renderedAnalysis = ""; return; }
        let cancelled = false;
        void (async () => {
            const ok = await ensureKatex();
            if (!ok || cancelled) return;
            const katex = (window as any).katex;
            if (!katex || typeof katex.renderToString !== "function") return;
            const next: Record<string, string> = {};
            for (const o of opts) {
                const t = o.text ?? "";
                if (!TEX_CMD_RE.test(t)) continue;
                try {
                    next[o.key] = katex.renderToString(t, { throwOnError: false, output: "html" });
                } catch { /* 单项失败回退纯文本 */ }
            }
            let analysisHtml = "";
            if (TEX_CMD_RE.test(analysis)) {
                try { analysisHtml = katex.renderToString(analysis, { throwOnError: false, output: "html" }); } catch { /* ignore */ }
            }
            if (cancelled) return;
            renderedOptions = next;
            renderedAnalysis = analysisHtml;
        })();
        return () => { cancelled = true; };
    });

    // 键盘可达性：单选/判断 radiogroup 使用 roving tabindex + 方向键/Home/End 移动焦点；
    // 方向键只移动焦点，不自动提交（Enter/Space 激活按钮，避免方向键误触 100ms 自动翻面）。
    let optionButtons: HTMLButtonElement[] = [];
    let judgeButtons: HTMLButtonElement[] = [];
    let activeChoiceIndex = $state(0);
    let activeJudgeIndex = $state(0);

    $effect(() => {
        const quiz = interactiveQuiz;
        if (!quiz) return;
        if (quiz.kind === "choice") {
            // 多选保持用户当前 roving 焦点，不因勾选变化重置（否则会跳到首项/焦点漂移）
            if (!quiz.isMultiple) {
                const selectedIdx = quiz.options.findIndex((o) => selectedChoiceKeys.includes(o.key));
                activeChoiceIndex = selectedIdx >= 0 ? selectedIdx : 0;
            }
        } else if (quiz.kind === "judge") {
            activeJudgeIndex = userJudgeChoice === true ? 0 : userJudgeChoice === false ? 1 : 0;
        }
    });

    function focusChoiceAt(index: number) {
        const count = interactiveQuiz?.options.length ?? 0;
        if (count <= 0) return;
        const next = ((index % count) + count) % count;
        activeChoiceIndex = next;
        optionButtons[next]?.focus();
    }

    function onChoiceKeydown(e: KeyboardEvent) {
        if (!interactiveQuiz || interactiveQuiz.kind !== "choice") return;
        if ((e.key === "Enter" || e.key === " ") && (e.target as HTMLElement | null)?.closest?.("button")) {
            e.stopPropagation();
            return;
        }
        if (e.key === "ArrowDown" || e.key === "ArrowRight") {
            e.preventDefault();
            e.stopPropagation();
            focusChoiceAt(activeChoiceIndex + 1);
        } else if (e.key === "ArrowUp" || e.key === "ArrowLeft") {
            e.preventDefault();
            e.stopPropagation();
            focusChoiceAt(activeChoiceIndex - 1);
        } else if (e.key === "Home") {
            e.preventDefault();
            e.stopPropagation();
            focusChoiceAt(0);
        } else if (e.key === "End") {
            e.preventDefault();
            e.stopPropagation();
            focusChoiceAt((interactiveQuiz.options.length || 1) - 1);
        }
    }

    function focusJudgeAt(index: number) {
        const next = ((index % 2) + 2) % 2;
        activeJudgeIndex = next;
        judgeButtons[next]?.focus();
    }

    function onJudgeKeydown(e: KeyboardEvent) {
        if (e.key === "ArrowLeft" || e.key === "ArrowUp" || e.key === "Home") {
            e.preventDefault();
            e.stopPropagation();
            focusJudgeAt(0);
        } else if (e.key === "ArrowRight" || e.key === "ArrowDown" || e.key === "End") {
            e.preventDefault();
            e.stopPropagation();
            focusJudgeAt(1);
        }
    }

    // 翻面后读屏播报对错与正确答案（role=status aria-live=polite）
    const resultAnnouncement = $derived.by(() => {
        if (!showAnswer || !interactiveQuiz) return "";
        if (interactiveQuiz.kind === "choice" && interactiveQuiz.options.length >= 2) {
            const correctKeys = interactiveQuiz.options.filter((o) => o.isAnswer).map((o) => o.key);
            if (correctKeys.length === 0) return "";
            const selected = selectedChoiceKeys.filter((k) => interactiveQuiz.options.some((o) => o.key === k));
            if (selected.length === 0) {
                return qt("quizResultUnanswered", "未作答") + qtf("quizResultAnswerSuffix", "，正确答案：${keys}", { keys: correctKeys.join("、") });
            }
            const allMatch = correctKeys.length === selected.length && selected.every((k) => correctKeys.includes(k));
            const hasWrong = selected.some((k) => !correctKeys.includes(k));
            const verdict = allMatch
                ? qt("quizResultCorrect", "回答正确")
                : (!hasWrong && selected.length < correctKeys.length ? qt("quizResultPartial", "回答部分正确") : qt("quizResultWrong", "回答错误"));
            return verdict + qtf("quizResultAnswerSuffix", "，正确答案：${keys}", { keys: correctKeys.join("、") });
        }
        if (interactiveQuiz.kind === "judge") {
            if (interactiveQuiz.judgeAnswer === null || interactiveQuiz.judgeAnswer === undefined) return "";
            const expected = interactiveQuiz.judgeAnswer ? qt("quizJudgeTrueWord", "正确") : qt("quizJudgeFalseWord", "错误");
            if (userJudgeChoice === null || userJudgeChoice === undefined) {
                return qtf("quizResultAnswerOnly", "正确答案：${answer}", { answer: expected });
            }
            return userJudgeChoice === interactiveQuiz.judgeAnswer
                ? qt("quizResultJudgeCorrect", "判断正确")
                : qtf("quizResultJudgeWrong", "判断错误，正确答案：${answer}", { answer: expected });
        }
        if (interactiveQuiz.kind === "fill") {
            const expected = interactiveQuiz.fillExpected || "";
            if (!expected) return qt("quizFillRevealed", "已揭晓答案");
            return qtf("quizFillRevealedWithAnswer", "已揭晓答案，正确答案：${answer}", { answer: expected });
        }
        return "";
    });
</script>

{#if interactiveQuiz}
    <div class="lv-sr-only" role="status" aria-live="polite" aria-atomic="true" data-testid="quiz-result-announcer">{resultAnnouncement}</div>
    <!-- 交互式选择题选项矩阵（点击或按 A/B/C/D 作答） -->
    {#if interactiveQuiz.kind === "choice" && interactiveQuiz.options.length >= 2}
        <div
            class="lv-interactive-choice-container"
            role={interactiveQuiz.isMultiple ? "group" : "radiogroup"}
            aria-label={interactiveQuiz.isMultiple ? qt("quizOptionListMultiAria", "多选题选项列表") : qt("quizOptionListSingleAria", "单选题选项列表")}
            tabindex="-1"
            onkeydown={onChoiceKeydown}
        >
            <div class="lv-interactive-choice-prompt">
                <LvIcon name="check" size={14} />
                <span>
                    {#if interactiveQuiz.isMultiple}
                        {qt("quizMultiPrompt", "多选作答（点击选项）")}
                    {:else}
                        {qt("quizSinglePrompt", "选择作答（点击选项")}<span class="lv-quiz-kbd-hint">{qt("quizSingleKbdHint", "或敲键盘 A/B/C/D")}</span>{qt("quizParenClose", "）")}
                    {/if}
                </span>
                {#if interactiveQuiz.isShuffled}
                    <span class="lv-choice-shuffled-badge" title={qt("quizShuffledTitle", "选项顺序已随机打乱，打破位置记忆")}>
                        <LvIcon name="refresh" size={12} />
                        <span>{qt("quizShuffled", "选项已乱序")}</span>
                    </span>
                {/if}
            </div>
            <div class="lv-interactive-choice-grid">
                {#each interactiveQuiz.options as opt, idx (opt.key)}
                    <button
                        bind:this={optionButtons[idx]}
                        type="button"
                        role={interactiveQuiz.isMultiple ? "checkbox" : "radio"}
                        aria-checked={selectedChoiceKeys.includes(opt.key)}
                        aria-disabled={showAnswer}
                        aria-keyshortcuts={opt.key}
                        tabindex={interactiveQuiz.isMultiple ? 0 : (idx === activeChoiceIndex ? 0 : -1)}
                        class="lv-interactive-choice-card"
                        class:lv-choice-selected={selectedChoiceKeys.includes(opt.key)}
                        class:lv-choice-correct={showAnswer && opt.isAnswer}
                        class:lv-choice-wrong={showAnswer && selectedChoiceKeys.includes(opt.key) && !opt.isAnswer}
                        onfocus={() => { activeChoiceIndex = idx; }}
                        onclick={() => { if (!showAnswer) onOptionPick(opt.key); }}
                    >
                        <span class="lv-choice-key-badge">{opt.key}</span>
                        {#if renderedOptions[opt.key]}
                            <span class="lv-choice-text-body">{@html renderedOptions[opt.key]}</span>
                        {:else}
                            <span class="lv-choice-text-body">{opt.text}</span>
                        {/if}
                        {#if showAnswer && interactiveQuiz.isShuffled && opt.originalKey && opt.originalKey !== opt.key}
                            <span class="lv-choice-orig-badge" title={qtf("quizOptionOrigTitle", "原题中为选项 ${key}", { key: opt.originalKey })}>{qt("quizOrigShort", "原")} {opt.originalKey}</span>
                        {/if}
                        <span class="lv-choice-kbd-badge" aria-hidden="true">{opt.key}</span>
                        {#if showAnswer}
                            {#if opt.isAnswer}
                                <span class="lv-choice-result-pill lv-result-correct">
                                    <LvIcon name="check" size={12} />
                                    <span>{qt("quizCorrectAnswer", "正确答案")}{#if interactiveQuiz.isShuffled && opt.originalKey && opt.originalKey !== opt.key}&nbsp;· {qt("quizOrigShort", "原")} {opt.originalKey}{/if}</span>
                                </span>
                            {:else if selectedChoiceKeys.includes(opt.key)}
                                <span class="lv-choice-result-pill lv-result-wrong">
                                    <LvIcon name="close" size={12} />
                                    <span>{qt("quizYourChoice", "你的选择")}{#if interactiveQuiz.isShuffled && opt.originalKey && opt.originalKey !== opt.key}&nbsp;· {qt("quizOrigShort", "原")} {opt.originalKey}{/if}</span>
                                </span>
                            {/if}
                        {/if}
                    </button>
                {/each}
            </div>
            {#if interactiveQuiz.isMultiple && !showAnswer}
                <div class="lv-choice-submit-row">
                    <button
                        type="button"
                        class="b3-button lv-btn-primary lv-choice-submit-btn"
                        disabled={selectedChoiceKeys.length === 0}
                        aria-keyshortcuts="Enter"
                        onclick={onSubmitChoice}
                    >
                        <LvIcon name="check" size={14} /> {qtf("quizSubmitMultiple", "确认提交多选 (${count} 项)", { count: selectedChoiceKeys.length })}<span class="lv-quiz-kbd-hint"> · Enter</span>
                    </button>
                </div>
            {/if}
        </div>
    {/if}

    <!-- 交互式判断题按钮组（点击或按 T/F 作答） -->
    {#if interactiveQuiz.kind === "judge"}
        <div class="lv-interactive-judge-container" role="radiogroup" aria-label={qt("quizJudgeGroupAria", "判断题正误判定")} tabindex="-1" onkeydown={onJudgeKeydown}>
            <div class="lv-interactive-choice-prompt">
                <LvIcon name="target" size={14} />
                <span>{qt("quizJudgePrompt", "判断作答（点击判定")}<span class="lv-quiz-kbd-hint">{qt("quizJudgeKbdHint", "或敲键盘 T/F")}</span>{qt("quizParenClose", "）")}</span>
            </div>
            <div class="lv-interactive-judge-grid">
                <button
                    bind:this={judgeButtons[0]}
                    type="button"
                    role="radio"
                    aria-checked={userJudgeChoice === true}
                    aria-disabled={showAnswer}
                    aria-keyshortcuts="t 1"
                    tabindex={activeJudgeIndex === 0 ? 0 : -1}
                    class="lv-interactive-judge-btn lv-judge-btn--true"
                    class:lv-judge-selected={userJudgeChoice === true}
                    class:lv-judge-correct={showAnswer && interactiveQuiz.judgeAnswer === true}
                    class:lv-judge-wrong={showAnswer && userJudgeChoice === true && interactiveQuiz.judgeAnswer === false}
                    onfocus={() => { activeJudgeIndex = 0; }}
                    onclick={() => { if (!showAnswer) onJudgePick(true); }}
                >
                    <span class="lv-judge-circle-icon"><LvIcon name="check" size={18} /></span>
                    <div class="lv-judge-text-wrap">
                        <strong class="lv-judge-main-label">{qt("quizJudgeTrueMain", "正确 / 对")}</strong>
                        <small class="lv-judge-sub-label">{qt("quizJudgeTrueSub", "True")}</small>
                    </div>
                    <span class="lv-judge-kbd-badge" aria-hidden="true">T / 1</span>
                    {#if showAnswer && interactiveQuiz.judgeAnswer === true}
                        <span class="lv-judge-result-badge lv-result-correct"><LvIcon name="check" size={12} /> <span>{qt("quizCorrectConclusion", "正确结论")}</span></span>
                    {/if}
                </button>
                <button
                    bind:this={judgeButtons[1]}
                    type="button"
                    role="radio"
                    aria-checked={userJudgeChoice === false}
                    aria-disabled={showAnswer}
                    aria-keyshortcuts="f 2"
                    tabindex={activeJudgeIndex === 1 ? 0 : -1}
                    class="lv-interactive-judge-btn lv-judge-btn--false"
                    class:lv-judge-selected={userJudgeChoice === false}
                    class:lv-judge-correct={showAnswer && interactiveQuiz.judgeAnswer === false}
                    class:lv-judge-wrong={showAnswer && userJudgeChoice === false && interactiveQuiz.judgeAnswer === true}
                    onfocus={() => { activeJudgeIndex = 1; }}
                    onclick={() => { if (!showAnswer) onJudgePick(false); }}
                >
                    <span class="lv-judge-circle-icon"><LvIcon name="close" size={18} /></span>
                    <div class="lv-judge-text-wrap">
                        <strong class="lv-judge-main-label">{qt("quizJudgeFalseMain", "错误 / 错")}</strong>
                        <small class="lv-judge-sub-label">{qt("quizJudgeFalseSub", "False")}</small>
                    </div>
                    <span class="lv-judge-kbd-badge" aria-hidden="true">F / 2</span>
                    {#if showAnswer && interactiveQuiz.judgeAnswer === false}
                        <span class="lv-judge-result-badge lv-result-correct"><LvIcon name="check" size={12} /> <span>{qt("quizCorrectConclusion", "正确结论")}</span></span>
                    {/if}
                </button>
            </div>
        </div>
    {/if}

    <!-- 交互式填空即时打字槽 -->
    {#if interactiveQuiz.kind === "fill" && !showAnswer}
        <div class="lv-interactive-fill-container">
            <div class="lv-interactive-fill-inner">
                <span class="lv-fill-icon"><LvIcon name="edit" size={15} /></span>
                <input
                    type="text"
                    class="b3-text-field lv-fill-input"
                    use:autoFocusInput
                    value={typingInput}
                    spellcheck="false"
                    autocomplete="off"
                    oninput={(e) => onTypingInput?.((e.target as HTMLInputElement).value)}
                    placeholder={qt("quizFillPlaceholder", "在此输入作答...")}
                    onkeydown={(e) => { if (isImeComposing(e)) return; if (e.key === "Enter") onFillCheck(); }}
                />
                <button type="button" class="b3-button lv-btn-primary lv-btn-tool lv-fill-submit-btn" aria-keyshortcuts="Enter" onclick={onFillCheck}>
                    <LvIcon name="check" size={13} /> <span>{qt("quizFillSubmit", "判定")}</span>
                </button>
            </div>
        </div>
    {/if}

    <!-- 填空题翻面：明示标准答案与用户作答（此前只显示解析，答案不可见） -->
    {#if showAnswer && interactiveQuiz.kind === "fill"}
        <div class="lv-interactive-fill-answer" data-testid="quiz-fill-answer" role="status">
            <div class="lv-fill-answer-row">
                <span class="lv-fill-answer-label">{qt("quizCorrectAnswer", "正确答案")}</span>
                <strong class="lv-fill-answer-value">{interactiveQuiz.fillExpected || "—"}</strong>
            </div>
            {#if typingInput.trim()}
                <div class="lv-fill-answer-row lv-fill-answer-row--user">
                    <span class="lv-fill-answer-label">{qt("quizFillYourAnswer", "你的作答")}</span>
                    <span class="lv-fill-answer-user">{typingInput.trim()}</span>
                </div>
            {:else}
                <div class="lv-fill-answer-row lv-fill-answer-row--user">
                    <span class="lv-fill-answer-user">{qt("quizFillNoAnswer", "（未作答）")}</span>
                </div>
            {/if}
        </div>
    {/if}

    <!-- 翻面后参考解析卡片（若存在解析或存在乱序映射提示） -->
    {#if showAnswer && (interactiveQuiz.analysis || (interactiveQuiz.isShuffled && interactiveQuiz.originalAnswerKeys && interactiveQuiz.originalAnswerKeys.length > 0))}
        <div class="lv-interactive-analysis-card">
            <div class="lv-analysis-head">
                <span class="lv-analysis-icon"><LvIcon name="lightbulb" size={16} /></span>
                <strong>{qt("quizAnalysisTitle", "参考解析")}</strong>
                {#if interactiveQuiz.isShuffled && interactiveQuiz.originalAnswerKeys && interactiveQuiz.originalAnswerKeys.length > 0}
                    <span class="lv-choice-mapping-pill" title={qt("quizShuffleMappingTitle", "选项乱序对照关系")}>
                        {qtf("quizShuffleMapping", "原题 ${orig} ➔ 当前 ${cur}", { orig: interactiveQuiz.originalAnswerKeys.join("、"), cur: interactiveQuiz.shuffledAnswerKeys?.join("、") || "" })}
                    </span>
                {/if}
            </div>
            {#if interactiveQuiz.analysis}
                {#if renderedAnalysis}
                    <p class="lv-analysis-text">{@html renderedAnalysis}</p>
                {:else}
                    <p class="lv-analysis-text">{interactiveQuiz.analysis}</p>
                {/if}
            {/if}
        </div>
    {/if}
{/if}
