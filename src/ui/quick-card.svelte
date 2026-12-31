<script lang="ts">
  import { isImeComposing } from "@/libs/core/lv-ime";
    import { sanitizeLvUserError } from "@/libs/lv-notice-kit";
    import { onDestroy, onMount, tick } from "svelte";
    import { type RiffDeck } from "@/api/riff";
    import { searchDocs, type DocSearchHit } from "@/api/siyuan";
    import { createReviewSetOrRiffDeck, listDecksDualTrack } from "@/api/v2-adapter";
    import * as dueSharedApi from "@/api/due-shared";
    import type { FlashcardV2State } from "@/api/v2-contract";
    import { inspectCardLearnability, validateQaDraft, hasMarkedAnswer, type CardSplitDraft } from "@/core/flashcard-quality";
    import type { AttrQaSubtype } from "@/core/block-attributes";
    import { buildCreationMaskPreview } from "@/core/card-face";
    import { parsePastedQuestionText } from "@/core/question-splitter";
    import { extractDroppedBlockText } from "@/core/drag-drop";
    import { type DeckOrderMap, type DeckParentMap, normalizeDeckOrderMap, normalizeDeckParentMap } from "@/core/deck-tree";
    import {
        createDeckListRefreshGate,
        emitDeckListChanged,
        subscribeDeckListChanged,
    } from "@/core/deck-list-events";
    import { compressImageFile } from "@/core/image-compress";
    import { showMessage, lvLaunchpad, lvSurfaceStack } from "@/libs/notice";
    import { ensureKatex, mathTextToHtml } from "@/libs/math-render";
    import { safeNodeContains } from "@/libs/lv-notice-kit";
    import DeckTreePicker from "./deck-tree-picker.svelte";
    import LvKbd from "./kit/LvKbd.svelte";
    import LvIcon from "./kit/LvIcon.svelte";

    let { i18n, onCreate, onClose, registerBeforeClose, embedded = false, activeDoc = null, initialDeckID = "", initialQ = "", onDeckUsed, getV2State, deckParentMap, deckOrderMap, getDeckTreeLayout }: {
        i18n: any;
        getV2State?: () => FlashcardV2State | null;
        /** 卡组树父子映射；用于树形选择器的层级。 */
        deckParentMap?: DeckParentMap;
        /** 卡组树同级排序；用于树形选择器的展示顺序。 */
        deckOrderMap?: DeckOrderMap;
        /** 宿主最新层级读取器：移动/改父级后无需重开页面即可刷新树。 */
        getDeckTreeLayout?: () => { parentMap?: DeckParentMap; orderMap?: DeckOrderMap };
        /** markdown（问题 + ==答案== 挖空式单块）与目标卡组 */
        onCreate: (
            markdown: string,
            deckID: string,
            deckName: string,
            q?: string,
            a?: string,
            docID?: string,
            options?: { sourceDocID?: string; sourceTitle?: string; backlink?: boolean; inPlace?: boolean; examAttrs?: Record<string, string> },
        ) => Promise<{ docID: string; blockID: string } | void>;
        onClose: () => void;
        registerBeforeClose?: (fn: (() => boolean | "keep") | null) => void;
        embedded?: boolean;
        activeDoc?: { name: string; docId: string } | null;
        /** R58 记住上次卡组：宿主传入的初选卡组（上次成功制卡使用的卡组） */
        initialDeckID?: string;
        /** R59 选中文本制卡：宿主传入的题面预填（编辑器选区文本） */
        initialQ?: string;
        /** R58 成功制卡后回传卡组，宿主持久化为「上次卡组」 */
        onDeckUsed?: (deckID: string, deckName: string) => void;
    } = $props();
    const t = $derived(i18n);
    const tx = $derived.by(() => (key: string, fallback: string, params?: Record<string, string | number>): string => {
        let cur: any = i18n;
        for (const part of String(key || "").split(".")) cur = cur && typeof cur === "object" ? cur[part] : undefined;
        let value = typeof cur === "string" && cur ? cur : fallback;
        if (params) for (const [name, val] of Object.entries(params)) value = value.replace(new RegExp(`\\$\\{${name}\\}`, "g"), String(val));
        return value;
    });

    function resolveV2(): FlashcardV2State | null {
        if (getV2State) return getV2State();
        if (Object.prototype.hasOwnProperty.call(dueSharedApi, "resolveDueV2State")) {
            return (dueSharedApi as any).resolveDueV2State();
        }
        return ((globalThis as any).__lvCardsPlugin?.flashcardV2?.state ?? null) as FlashcardV2State | null;
    }

    function docTitleFromHPath(hPath: string, fallbackID: string): string {
        const leaf = String(hPath ?? "").split("/").filter(Boolean).pop() ?? "";
        return leaf.replace(/\.sy$/i, "").trim() || fallbackID;
    }

    function displayHPath(hPath: string): string {
        return String(hPath ?? "").replace(/^\//, "").split("/").filter(Boolean).join(" / ");
    }

    // svelte-ignore state_referenced_locally -- 制卡弹窗打开时快照当前编辑文档
    const currentDocId = activeDoc?.docId ?? "";
    // svelte-ignore state_referenced_locally -- 制卡弹窗打开时快照当前编辑文档
    const currentDocName = activeDoc?.name ?? "";

    // svelte-ignore state_referenced_locally -- 来源文档在快速制卡打开时固化初值
    let sourceDocID = $state(currentDocId);
    // svelte-ignore state_referenced_locally -- 来源标题/路径为打开时快照
    let sourceTitle = $state(currentDocId ? docTitleFromHPath(currentDocName, currentDocId) : "");
    // svelte-ignore state_referenced_locally -- 来源标题/路径为打开时快照
    let sourceHPath = $state(currentDocName);
    // 反链开关与来源选择相互独立：清除来源时一并关闭。
    let linkSourceDoc = $state(Boolean(currentDocId));
    let insertInPlace = $state(false);

    let sourcePickerOpen = $state(false);
    let sourceQuery = $state("");
    let sourceResults = $state<DocSearchHit[]>([]);
    let sourceSearchBusy = $state(false);
    let sourceSearchSeq = 0;
    let sourceActiveIndex = $state(0);
    let sourceSearchTimer: ReturnType<typeof setTimeout> | null = null;
    let sourceSearchInputEl = $state<HTMLInputElement | null>(null);
    let sourceListEl = $state<HTMLElement | null>(null);
    let sourceReplaceBtnEl = $state<HTMLButtonElement | null>(null);

    const sourceIsCurrentDoc = $derived(Boolean(sourceDocID && sourceDocID === currentDocId));
    const sourceDisplayPath = $derived(sourceHPath ? displayHPath(sourceHPath) : "");
    const currentDocHit = $derived<DocSearchHit | null>(currentDocId ? {
        id: currentDocId,
        title: docTitleFromHPath(currentDocName, currentDocId),
        hPath: currentDocName,
    } : null);
    const sourceBadgeText = $derived(sourceIsCurrentDoc
        ? (t.quickCardSourceCurrent ?? "正在编辑")
        : (t.quickCardSourceSelected ?? "已选择"));
    const sourceActiveDescendant = $derived(
        sourceResults[sourceActiveIndex] ? `lv-qc-source-opt-${sourceResults[sourceActiveIndex].id}` : undefined,
    );

    // svelte-ignore state_referenced_locally -- 选区预填为打开时一次性快照
    const initialTrimmedQ = initialQ.trim();
    // svelte-ignore state_referenced_locally -- 选区预填为打开时一次性快照
    let q = $state(initialTrimmedQ);
    let a = $state("");
    let dirtyGuardOpen = $state(false);
    let lastFocusBeforeGuard: HTMLElement | null = null;
    let decks: RiffDeck[] = $state([]);
    /** 宿主最新层级快照；为 null 时回退到打开时传入的 props。 */
    let liveParentMap = $state<DeckParentMap | null>(null);
    let liveOrderMap = $state<DeckOrderMap | null>(null);
    const treeParentMap = $derived(liveParentMap ?? normalizeDeckParentMap(deckParentMap));
    const treeOrderMap = $derived(liveOrderMap ?? normalizeDeckOrderMap(deckOrderMap));
    // svelte-ignore state_referenced_locally -- 上次卡组为打开时快照
    let selected = $state(initialDeckID);
    let newName = $state("");
    let busy = $state(false);
    let deckLoadBusy = $state(false);
    let deckLoadError = $state("");
    /** 卡组目录变更后置脏；选择器打开/聚焦时按闸门刷新，避免旧列表。 */
    const deckRefreshGate = createDeckListRefreshGate();
    let unsubscribeDeckChanges: (() => void) | null = null;
    let errorMsg = $state("");
    let template = $state<TemplateKind>("qa");
    let isBidirectional = $state(false);
    let previewAnswer = $state(false);
    let maskPreviewEnabled = $state(false);
    let createdNotice = $state("");
    // 失败重试幂等：记住已完成的拆分下标 / 双向卡第一张，避免重复制卡。
    let splitCreationProgress = $state<{ fingerprint: string; created: number; sharedDocID?: string }>({
        fingerprint: "",
        created: 0,
    });
    let bidiCreationProgress = $state<{ fingerprint: string; firstDone: boolean; firstDocID?: string }>({
        fingerprint: "",
        firstDone: false,
    });

    function creationFingerprint(value: unknown): string {
        try {
            return JSON.stringify(value);
        } catch {
            return String(value);
        }
    }

    // R59/R60 卡面表达支持问答/属性问答（3子型）/挖空/阶梯列表/超级块/选择题/公式推导
    type TemplateKind = "qa" | "attr-qa" | "cloze" | "sequence" | "superblock" | "choice" | "formula";
    type ChoiceMode = "single" | "multiple" | "judge";
    let attrSubType = $state<AttrQaSubtype>("recite");
    let attrHint = $state("");
    let choiceMode = $state<ChoiceMode>("single");
    let optionTexts = $state<{ text: string }[]>([
        { text: "" },
        { text: "" },
        { text: "" },
        { text: "" },
    ]);
    let correctKeys = $state<string[]>([]);
    let analysis = $state("");

    // CF-01: 编辑器块拖拽落入制卡输入框
    let isDraggingOver = $state(false);

    function onDragOver(e: DragEvent) {
        e.preventDefault();
        if (e.dataTransfer) {
            e.dataTransfer.dropEffect = "copy";
        }
        isDraggingOver = true;
    }

    function onDragLeave() {
        isDraggingOver = false;
    }

    function onDrop(e: DragEvent) {
        e.preventDefault();
        isDraggingOver = false;
        const dropped = extractDroppedBlockText(e.dataTransfer);
        if (dropped && dropped.text) {
            q = dropped.text;
            if (dropped.hasCloze) {
                template = "cloze";
            }
            showMessage(tx("c1252_cards_0237", "已成功从编辑器拖拽置入卡片内容"), 1800, "info");
        }
    }

    function mergeCurrentDocHit(hits: DocSearchHit[]): DocSearchHit[] {
        if (!currentDocHit) return hits;
        const rest = hits.filter(hit => hit.id !== currentDocHit.id);
        return [currentDocHit, ...rest];
    }

    async function runSourceSearch(query: string): Promise<void> {
        const seq = ++sourceSearchSeq;
        sourceSearchBusy = true;
        try {
            const hits = await searchDocs(query, 20);
            if (seq !== sourceSearchSeq) return;
            sourceResults = mergeCurrentDocHit(hits);
            sourceActiveIndex = 0;
        } catch {
            if (seq !== sourceSearchSeq) return;
            sourceResults = mergeCurrentDocHit([]);
            sourceActiveIndex = 0;
        } finally {
            if (seq === sourceSearchSeq) sourceSearchBusy = false;
        }
    }

    function scheduleSourceSearch(): void {
        if (sourceSearchTimer) clearTimeout(sourceSearchTimer);
        sourceSearchTimer = setTimeout(() => {
            sourceSearchTimer = null;
            void runSourceSearch(sourceQuery);
        }, 180);
    }

    function openSourcePicker(): void {
        if (busy) return;
        sourcePickerOpen = true;
        sourceQuery = "";
        void runSourceSearch("");
        void tick().then(() => sourceSearchInputEl?.focus());
    }

    function closeSourcePicker(restoreFocus = true): void {
        sourcePickerOpen = false;
        if (sourceSearchTimer) {
            clearTimeout(sourceSearchTimer);
            sourceSearchTimer = null;
        }
        sourceSearchSeq++;
        sourceSearchBusy = false;
        if (restoreFocus) {
            void tick().then(() => sourceReplaceBtnEl?.focus());
        }
    }

    function chooseSource(hit: DocSearchHit): void {
        if (!hit?.id) return;
        sourceDocID = hit.id;
        sourceTitle = hit.title || docTitleFromHPath(hit.hPath, hit.id);
        sourceHPath = hit.hPath || "";
        if (hit.id !== currentDocId) insertInPlace = false;
        closeSourcePicker();
    }

    function clearSource(): void {
        sourceDocID = "";
        sourceTitle = "";
        sourceHPath = "";
        linkSourceDoc = false;
        insertInPlace = false;
        closeSourcePicker(false);
        void tick().then(() => sourceReplaceBtnEl?.focus());
    }

    function moveSourceActive(delta: number): void {
        if (sourceResults.length === 0) return;
        sourceActiveIndex = (sourceActiveIndex + delta + sourceResults.length) % sourceResults.length;
        const id = sourceResults[sourceActiveIndex]?.id;
        if (id) {
            const row = sourceListEl?.querySelector<HTMLElement>(`#lv-qc-source-opt-${id}`);
            row?.scrollIntoView?.({ block: "nearest" });
        }
    }

    function onSourceSearchKeydown(e: KeyboardEvent): void {
        if (isImeComposing(e)) return;
        if (e.key === "ArrowDown") {
            e.preventDefault();
            moveSourceActive(1);
        } else if (e.key === "ArrowUp") {
            e.preventDefault();
            moveSourceActive(-1);
        } else if (e.key === "Enter") {
            e.preventDefault();
            const hit = sourceResults[sourceActiveIndex];
            if (hit) chooseSource(hit);
        } else if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            closeSourcePicker();
        }
    }

    /** 统一生成来源保存选项：无来源时返回空对象，反链关闭时显式传 backlink:false。 */
    function sourceSaveOptions(): Record<string, unknown> {
        if (!sourceDocID) return {};
        return {
            sourceDocID,
            sourceTitle: sourceTitle || sourceDocID,
            backlink: linkSourceDoc,
            inPlace: insertInPlace && sourceIsCurrentDoc,
        };
    }

    /** 就地追加目标：只有来源仍是当前编辑文档时才允许写入当前文档。 */
    function sourceTargetDocID(): string | undefined {
        return insertInPlace && sourceIsCurrentDoc && currentDocId ? currentDocId : undefined;
    }

    // 智能拆单与符号快捷工具条状态 (CF-06 / CF-07)
    const SAVED_SYMBOL_TAB_KEY = "lv-cards.quick-card.symbol-tab";
    function loadSavedSymbolTab(): "math" | "pinyin" | "format" {
        try {
            const v = localStorage.getItem(SAVED_SYMBOL_TAB_KEY);
            if (v === "math" || v === "pinyin" || v === "format") return v;
        } catch { /* 防御 */ }
        return "math";
    }
    let smartPasteModalOpen = $state(false);
    let smartPasteInputText = $state("");
    let symbolDockOpen = $state(false);

    $effect(() => {
        if (!smartPasteModalOpen) return;
        const pop = lvSurfaceStack?.push?.({
            id: "lv-qc-smart-paste",
            type: "dialog",
            dismiss: () => {
                if (!smartPasteModalOpen || editorRoot?.closest("[hidden], [inert]")) return false;
                smartPasteModalOpen = false;
                return true;
            },
        });
        return () => pop?.();
    });

    $effect(() => {
        if (!symbolDockOpen) return;
        const pop = lvSurfaceStack?.push?.({
            id: "lv-qc-symbol-dock",
            type: "menu",
            dismiss: () => {
                if (!symbolDockOpen || editorRoot?.closest("[hidden], [inert]")) return false;
                symbolDockOpen = false;
                return true;
            },
        });
        return () => pop?.();
    });
    let symbolTab = $state<"math" | "pinyin" | "format">(loadSavedSymbolTab());
    function setSymbolTab(tab: "math" | "pinyin" | "format") {
        symbolTab = tab;
        try {
            localStorage.setItem(SAVED_SYMBOL_TAB_KEY, tab);
        } catch { /* 防御 */ }
    }
    let lastFocusedField = $state<"q" | "a">("q");

    const OPTION_LETTERS = ["A", "B", "C", "D", "E", "F"] as const;
    const nonEmptyOptions = $derived(optionTexts.map((o, i) => ({ key: OPTION_LETTERS[i], text: o.text.trim() })).filter(o => o.text.length > 0));
    const validCorrectKeys = $derived(correctKeys.filter(k => nonEmptyOptions.some(o => o.key === k)));

    function setChoiceMode(mode: ChoiceMode) {
        choiceMode = mode;
        if (mode === "judge") {
            optionTexts = [{ text: "对" }, { text: "错" }];
            correctKeys = [];
        } else if (optionTexts.length < 2) {
            optionTexts = [{ text: "" }, { text: "" }];
        }
    }
    function toggleCorrectKey(key: string) {
        if (choiceMode === "judge") {
            correctKeys = [key];
            return;
        }
        if (choiceMode === "single") {
            correctKeys = [key];
            return;
        }
        correctKeys = correctKeys.includes(key) ? correctKeys.filter(k => k !== key) : [...correctKeys, key].sort();
    }
    function addOption() {
        if (optionTexts.length < 6) optionTexts = [...optionTexts, { text: "" }];
    }
    function removeOption(index: number) {
        if (optionTexts.length <= 2) return;
        const removedKey = OPTION_LETTERS[index];
        optionTexts = optionTexts.filter((_, i) => i !== index);
        correctKeys = correctKeys
            .filter(k => k !== removedKey)
            .map(k => {
                const kIdx = OPTION_LETTERS.indexOf(k as any);
                if (kIdx > index && kIdx > 0) {
                    return OPTION_LETTERS[kIdx - 1];
                }
                return k;
            });
    }

    /** 序列化选择/判断题为思源块：题干 + 选项行 + 遮罩答案行，属性经 examAttrs 落 custom-exam-* */
    function serializeChoiceCard(): { markdown: string; examAttrs: Record<string, string>; qText: string; aText: string } {
        const cleanQ = q.trim().replace(/\n\s*\n+/g, "\n");
        const cleanAnalysis = analysis.trim().replace(/\s*\n+\s*/g, " ");
        if (choiceMode === "judge") {
            const answerText = correctKeys[0] === "A" ? "对" : "错";
            return {
                markdown: `${cleanQ}\n==正确答案：${answerText}==`,
                examAttrs: {
                    "custom-exam-type": "judge",
                    "custom-exam-answer": answerText,
                    ...(cleanAnalysis ? { "custom-exam-analysis": cleanAnalysis } : {}),
                },
                qText: cleanQ,
                aText: answerText,
            };
        }
        const optionLines = nonEmptyOptions.map(o => `${o.key}. ${o.text.replace(/\s*\n+\s*/g, " ")}`).join("\n");
        const answerLetters = validCorrectKeys.join("");
        const answerSummary = validCorrectKeys.map(k => `${k}．${nonEmptyOptions.find(o => o.key === k)?.text ?? ""}`).join("；");
        return {
            markdown: `${cleanQ}\n${optionLines}\n==正确答案：${answerLetters}${cleanAnalysis ? `（${cleanAnalysis}）` : ""}==`,
            examAttrs: {
                "custom-exam-type": choiceMode,
                "custom-exam-answer": answerLetters,
                ...(cleanAnalysis ? { "custom-exam-analysis": cleanAnalysis } : {}),
            },
            qText: cleanQ,
            aText: `正确答案：${answerLetters}${cleanAnalysis ? `（${cleanAnalysis}）` : ""} — ${answerSummary}`,
        };
    }

    function resetChoiceForm() {
        q = "";
        analysis = "";
        correctKeys = [];
        optionTexts = [{ text: "" }, { text: "" }, { text: "" }, { text: "" }];
    }
    let editorRoot: HTMLDivElement;
    let qTextareaEl: HTMLTextAreaElement | undefined = $state();
    let aTextareaEl: HTMLTextAreaElement | undefined = $state();
    let newNameInputEl: HTMLInputElement | undefined = $state();
    let imageInputEl: HTMLInputElement | undefined = $state();
    let imageProcessing = $state(false);
    let disposed = false;
    let deckAutoFocused = false;
    onDestroy(() => {
        disposed = true;
        unsubscribeDeckChanges?.();
        unsubscribeDeckChanges = null;
        if (sourceSearchTimer) clearTimeout(sourceSearchTimer);
    });

    async function handleImageUpload(e: Event) {
        const input = e.currentTarget as HTMLInputElement;
        const file = input.files?.[0];
        if (!file) return;
        imageProcessing = true;
        try {
            const dataUrl = await compressImageFile(file, 500 * 1024);
            const alt = file.name ? file.name.replace(/\.[^.]+$/, "") : "image";
            insertSnippet(`\n\n![${alt}](${dataUrl})\n\n`);
            lvLaunchpad.haptic(10);
            showMessage(tx("c1252_cards_0238", "图片已压缩并插入卡面"), 2000, "info");
        } catch (err: any) {
            showMessage(tx("c1252_cards_0239", "图片处理失败: ") + (err?.message ?? err), 3000, "error");
        } finally {
            imageProcessing = false;
            if (input) input.value = "";
        }
    }

    function insertCloze() {
        if (!qTextareaEl) return;
        const start = qTextareaEl.selectionStart ?? 0;
        const end = qTextareaEl.selectionEnd ?? 0;
        const selectedText = q.slice(start, end);
        const marker = "____";

        if (selectedText) {
            q = q.slice(0, start) + marker + q.slice(end);
            if (!a.trim()) {
                a = selectedText;
            }
        } else {
            q = q.slice(0, start) + marker + q.slice(start);
        }
        const nextPos = start + marker.length;
        setTimeout(() => {
            if (qTextareaEl) {
                qTextareaEl.focus();
                qTextareaEl.setSelectionRange(nextPos, nextPos);
            }
        }, 0);
    }

    function insertSnippet(snippet: string) {
        // 真机教训：实时读取 document.activeElement 重算聚焦目标，不单依赖失焦事件
        const active = typeof document !== "undefined" ? document.activeElement : null;
        if (active === aTextareaEl) lastFocusedField = "a";
        else if (active === qTextareaEl) lastFocusedField = "q";
        const targetEl = lastFocusedField === "a" && aTextareaEl ? aTextareaEl : qTextareaEl;
        if (!targetEl) return;
        const start = targetEl.selectionStart ?? 0;
        const end = targetEl.selectionEnd ?? 0;
        const val = targetEl.value;
        const newVal = val.slice(0, start) + snippet + val.slice(end);
        if (targetEl === aTextareaEl) {
            a = newVal;
        } else {
            q = newVal;
        }
        const nextPos = start + snippet.length;
        setTimeout(() => {
            targetEl.focus();
            targetEl.setSelectionRange(nextPos, nextPos);
        }, 0);
    }

    function applySmartSplit(rawText: string) {
        const parsed = parsePastedQuestionText(rawText);
        if (!parsed) {
            errorMsg = "未能识别出题目结构，请确认文本包含题干、选项（A. ... B. ...）或答案。";
            return;
        }
        q = parsed.stem;
        analysis = parsed.analysis;
        if (parsed.type === "single" || parsed.type === "multiple") {
            template = "choice";
            choiceMode = parsed.type;
            optionTexts = parsed.options.map(o => ({ text: o.text }));
            correctKeys = parsed.correctKeys;
        } else if (parsed.type === "judge") {
            template = "choice";
            choiceMode = "judge";
            optionTexts = [{ text: "对" }, { text: "错" }];
            correctKeys = parsed.correctKeys;
        } else if (parsed.type === "fill") {
            template = "cloze";
            a = parsed.answer;
        } else {
            template = "qa";
            a = parsed.answer;
        }
        smartPasteModalOpen = false;
        smartPasteInputText = "";
        previewAnswer = false;
        errorMsg = "";
        createdNotice = `⚡ 已智能拆分填入「${parsed.type === "single" ? "单选题" : parsed.type === "multiple" ? "多选题" : parsed.type === "judge" ? "判断题" : parsed.type === "fill" ? "填空题" : "问答题"}」`;
    }

    const isMac = typeof navigator !== "undefined" && /(Mac|iPhone|iPod|iPad)/i.test(navigator.userAgent || navigator.platform || "");

    const canCreateDeck = $derived(decks.some(d => d.id === selected) || !!newName.trim());
    const clozeParts = $derived(q.split("____"));
    const hasClozeMarker = $derived(clozeParts.length > 1);
    const liveMaskPreview = $derived(
        maskPreviewEnabled && q.trim()
            ? buildCreationMaskPreview({
                template,
                q,
                a,
                attrSubtype: template === "attr-qa" ? attrSubType : null,
            })
            : null
    );

    // 公式模板预览：复用宿主 KaTeX（与复习卡面同一渲染源），加载完成后触发一次重算。
    let katexEpoch = $state(0);
    const formulaQuestionHtml = $derived.by(() => {
        katexEpoch;
        return mathTextToHtml(q);
    });
    const formulaAnswerHtml = $derived.by(() => {
        katexEpoch;
        // 与保存语义保持一致：答案统一规范为 $...$ 公式挖空后再渲染预览。
        return mathTextToHtml(cleanFormulaCloze(a));
    });

    // 制卡必须要素硬核核查（未满足不可完成制卡）
    const deckReady = $derived(Boolean(decks.some(d => d.id === selected) || !!newName.trim()));
    const stemReady = $derived(q.trim().length > 0);
    const answerCheck = $derived.by(() => {
        if (template === "choice") {
            if (choiceMode === "judge") {
                const hasAns = correctKeys.length > 0;
                return {
                    ready: hasAns,
                    label: hasAns ? "判断答案已就绪" : "必须选择「对」或「错」",
                    readyLabel: "判断项已指定",
                    focusField: "judge",
                };
            }
            if (choiceMode === "single") {
                const optOk = nonEmptyOptions.length >= 2;
                const ansOk = validCorrectKeys.length === 1;
                return {
                    ready: optOk && ansOk,
                    label: !optOk ? "至少填写2个选项" : !ansOk ? "需选定1个正确答案" : "单选与答案已就绪",
                    readyLabel: "单选与答案已就绪",
                    focusField: !optOk ? "option" : "answerKey",
                };
            }
            if (choiceMode === "multiple") {
                const optOk = nonEmptyOptions.length >= 2;
                const ansOk = validCorrectKeys.length >= 2;
                return {
                    ready: optOk && ansOk,
                    label: !optOk ? "至少填写2个选项" : !ansOk ? "多选需指定≥2个正确项" : "多选与答案已就绪",
                    readyLabel: "多选与答案已就绪",
                    focusField: !optOk ? "option" : "answerKey",
                };
            }
        }
        if (template === "cloze") {
            // 与质量门禁同口径：题干内联挖空必须成对闭合（hasMarkedAnswer），
            // 单个未闭合的 "=="（如数学式 a == b）此前会被 includes("==") 误判为就绪，
            // 提交时才被门禁以 invalid-markup 打回——制作页应提前拦截并给出同样语义的提示。
            const hasMarker = q.includes("____") || hasMarkedAnswer(q);
            const ansOk = a.trim().length > 0 || hasMarkedAnswer(q);
            return {
                ready: hasMarker && ansOk,
                label: !hasMarker ? "题干需包含空位(____或==答案==)" : !ansOk ? "需填写挖空内容" : "挖空要素已就绪",
                readyLabel: "挖空要素已就绪",
                focusField: !hasMarker ? "q" : "a",
            };
        }
        // qa, superblock, formula
        const hasA = a.trim().length > 0;
        return {
            ready: hasA,
            label: hasA ? "答案内容已就绪" : "必须填写答案内容",
            readyLabel: "答案已就绪",
            focusField: "a",
        };
    });

    const isAllMandatorySatisfied = $derived(deckReady && stemReady && answerCheck.ready);

    // 选择题、挖空题、属性问答、超级块与公式题不走纯文本问答校验（校验由 answerCheck 承担，允许合法 == 或多段语法）
    const draftIssues = $derived(template !== "qa" ? [] : validateQaDraft(q, a));
    const overloadNotice = $derived(inspectCardLearnability({ question: q, answer: a, template: template === "choice" || template === "formula" || template === "sequence" || template === "attr-qa" ? "qa" : template }));
    let showSplitPreview = $state(false);
    const canSubmit = $derived(
        !busy && isAllMandatorySatisfied && (template !== "qa" || draftIssues.length === 0)
    );

    function cleanFormulaCloze(ans: string): string {
        let clean = ans.trim();
        if (clean.startsWith("$$") && clean.endsWith("$$") && clean.length > 4) {
            clean = "$" + clean.slice(2, -2).trim() + "$";
        } else if (!clean.startsWith("$")) {
            clean = `$${clean}$`;
        }
        return clean.replace(/\n\s*\n+/g, "\n");
    }

    function serializeDraftByTemplate(draft: CardSplitDraft): string {
        const question = draft.q.trim();
        const answer = draft.a.trim();
        if (template === "cloze") {
            if (question.includes("____")) {
                return question.split("____").join(`==${answer}==`);
            }
            if (question.includes("==")) {
                return answer && !question.includes(answer) ? `${question}\n> 💡 ${answer}` : question;
            }
        }
        if (template === "superblock") {
            // 超级块契约：第 1 个非空子块=题干、第 2 个起=答案（parseSuperBlockMarkdown 按空行切块）。
            // 题干内部若含空行，第二段会被内核解析误当作答案块——先把题干内空行合并为单换行，
            // 保证整段题干落在第一个子块内。
            return `{{{col\n${question.replace(/\n\s*\n+/g, "\n")}\n\n${answer}\n}}}`;
        }
        if (template === "formula") {
            return `${question}\n==${cleanFormulaCloze(answer)}==`;
        }
        if (template === "qa" || template === "attr-qa") {
            return answer;
        }
        return answer;
    }

    async function confirmSplitCreate() {
        if (busy || !canCreateDeck || overloadNotice.splitDrafts.length < 2) return;
        busy = true;
        errorMsg = "";
        createdNotice = "";
        try {
            let deckID = selected;
            let deckName = decks.find(d => d.id === deckID)?.name ?? "";
            if (newName.trim()) {
                const deck = await createReviewSetOrRiffDeck(resolveV2(), newName.trim());
                if (deck) {
                    deckID = deck.id;
                    deckName = deck.name;
                    decks = [...decks, deck];
                    selected = deckID;
                    emitDeckListChanged("create", deck.id);
                }
                newName = "";
            }
            if (!deckID) {
                errorMsg = t.quickCardNeedDeck;
                return;
            }
            const drafts = overloadNotice.splitDrafts;
            const sourceOpts = sourceSaveOptions();
            const initialDocID = sourceTargetDocID();
            const fingerprint = creationFingerprint({
                template,
                deckID,
                initialDocID,
                sourceOpts,
                drafts: drafts.map(draft => [draft.q.trim(), draft.a.trim()]),
            });
            if (splitCreationProgress.fingerprint !== fingerprint) {
                splitCreationProgress = { fingerprint, created: 0, sharedDocID: initialDocID };
            }
            let sharedDocID = splitCreationProgress.sharedDocID;
            for (let index = splitCreationProgress.created; index < drafts.length; index++) {
                const draft = drafts[index];
                const draftOpts = {
                    ...sourceOpts,
                    examAttrs: {
                        ...(template === "qa" || template === "attr-qa" ? { "custom-riff-title": draft.q.trim(), "custom-lv-card-type": "qa" } : {}),
                    },
                };
                const splitArgs: any[] = [
                    serializeDraftByTemplate(draft),
                    deckID,
                    deckName,
                    draft.q.trim(),
                    draft.a.trim(),
                ];
                if (sharedDocID || Object.keys(draftOpts).length > 0) {
                    splitArgs.push(sharedDocID);
                    splitArgs.push(draftOpts);
                }
                const res = await (onCreate as any)(...splitArgs);
                if (!sharedDocID && res && res.docID) {
                    sharedDocID = res.docID;
                }
                splitCreationProgress = { ...splitCreationProgress, created: index + 1, sharedDocID };
            }
            splitCreationProgress = { fingerprint: "", created: 0 };
            if (disposed) return;
            showSplitPreview = false;
            rememberDeck(deckID, deckName);
            if (embedded) {
                q = "";
                a = "";
                isBidirectional = false;
                previewAnswer = false;
                if (template === "choice") {
                    if (choiceMode === "judge") {
                        optionTexts = [{ text: "对" }, { text: "错" }];
                    } else {
                        optionTexts = [{ text: "" }, { text: "" }, { text: "" }, { text: "" }];
                    }
                    correctKeys = [];
                    analysis = "";
                }
                createdNotice = insertInPlace
                    ? (t.quickCardDocInPlaceDone ?? "已在当前笔记就地制卡并加入卡组")
                    : (t.quickCardSplitDone ?? "已拆分为 ${n} 张原子卡并加入卡组").replace("${n}", String(drafts.length));
            } else {
                onClose();
            }
        } catch (e: any) {
            if (disposed) return;
            errorMsg = sanitizeLvUserError(e);
        } finally {
            if (!disposed) busy = false;
        }
    }

    function setTemplate(value: TemplateKind) {
        template = value;
        previewAnswer = false;
        if (value === "formula") {
            void ensureKatex().then((ok) => { if (ok && !disposed) katexEpoch += 1; });
        }
    }

    async function loadDecks() {
        if (deckLoadBusy) {
            deckRefreshGate.markDirty();
            return;
        }
        deckLoadBusy = true;
        deckLoadError = "";
        try {
            const loadedDecks = await listDecksDualTrack(resolveV2());
            if (disposed) return;
            // 以服务端快照整体替换：只合并会让已删除/重命名的卡组继续留在列表里。
            decks = Array.isArray(loadedDecks) ? [...loadedDecks] : [];
            deckRefreshGate.markLoaded();
            if (decks.length > 0 && !decks.some(d => d.id === selected)) {
                // 优先回到「上次卡组」；上次卡组已不存在时回落到第一个卡组
                selected = decks.some(d => d.id === initialDeckID) ? initialDeckID : decks[0].id;
            }
            // 空库引导：没有任何卡组时把焦点交给「新建卡组名称」，让创建路径自己走到用户面前
            if (decks.length === 0 && !deckAutoFocused && !newName.trim()) {
                deckAutoFocused = true;
                setTimeout(() => newNameInputEl?.focus(), 60);
            }
        } catch (e: any) {
            if (disposed) return;
            deckRefreshGate.markDirty();
            deckLoadError = sanitizeLvUserError(e);
        } finally {
            if (!disposed) deckLoadBusy = false;
        }
    }

    /** 宿主最新层级读取器：移动卡组后只刷 decks 会让树层级停在旧快照。 */
    function refreshDeckLayout(): void {
        if (!getDeckTreeLayout) return;
        try {
            const layout = getDeckTreeLayout();
            liveParentMap = normalizeDeckParentMap(layout?.parentMap);
            liveOrderMap = normalizeDeckOrderMap(layout?.orderMap);
        } catch {
            // 读取失败时保留当前层级，避免选择器突然变平铺。
        }
    }

    /** 打开/聚焦卡组选择器时补一次快照；短时间内的连续聚焦不重复请求。 */
    function refreshDecksIfStale(force = false): void {
        if (disposed || busy) return;
        refreshDeckLayout();
        if (!force && !deckRefreshGate.shouldRefresh()) return;
        void loadDecks();
    }

    function handleDeckListChanged(): void {
        refreshDeckLayout();
        deckRefreshGate.markDirty();
        // 页面仍挂载时后台刷新；busy 中则留给下一次打开/聚焦补刷。
        if (!busy) void loadDecks();
    }

    /** R58/R60 一键示例：仅在内容为空时可用，避免覆盖用户已输入的草稿 */
    const SAMPLE_DRAFTS: Record<TemplateKind, { q: string; a: string }> = {
        qa: { q: "间隔记忆模型中的「稳定性」代表什么？", a: "表示记忆当前的坚固程度，即记忆保留率从 100% 衰减至 90% 所需的时间。" },
        "attr-qa": { q: "什么是哈希表（Hash Table）的核心优势？", a: "哈希表通过散列函数建立键到内存地址的映射，平均情况下具有 O(1) 的极速查找与插入时间复杂度。" },
        cloze: { q: "细胞进行有氧呼吸的主要场所是____。", a: "线粒体" },
        sequence: { q: "请列举敏捷软件开发的 4 大核心价值观：", a: "个体和互动高于流程和工具\n工作的软件高于详尽的文档\n客户合作高于合同谈判\n响应变化高于遵循计划" },
        // 超级块契约：答案必须独立成段（a 非空），题干含空行会被解析成答案块——示例同口径
        superblock: { q: "细胞呼吸分为哪三个阶段？", a: "糖酵解、柠檬酸循环、氧化磷酸化。" },
        choice: { q: "地球绕太阳公转一周大约需要多长时间？", a: "" },
        formula: { q: "爱因斯坦质能方程的数学表达式是什么？", a: "E = mc^2" },
    };
    const CHOICE_SAMPLE = {
        stem: SAMPLE_DRAFTS.choice.q,
        mode: "single" as ChoiceMode,
        options: ["1 天", "30 天", "365 天", "10 年"],
        correctKeys: ["C"],
        analysis: "地球公转周期约为一年（365.25 天）",
    };
    const canFillSample = $derived(!busy && !q.trim() && !a.trim() && !nonEmptyOptions.some(o => o.text) && correctKeys.length === 0 && !analysis.trim());
    function fillSample() {
        if (!canFillSample) return;
        if (template === "choice") {
            // 选择题示例必须同时填题干：只填选项/正确答案会让「填入示例」后仍是空题干，
            // 用户直接提交就被「必须填写题干内容」拦下（roadmap WO-04 选择题示例漏题干）。
            q = CHOICE_SAMPLE.stem;
            choiceMode = CHOICE_SAMPLE.mode;
            optionTexts = CHOICE_SAMPLE.options.map(text => ({ text }));
            correctKeys = [...CHOICE_SAMPLE.correctKeys];
            analysis = CHOICE_SAMPLE.analysis;
            setTimeout(() => qTextareaEl?.focus(), 0);
            return;
        }
        const sample = SAMPLE_DRAFTS[template];
        q = sample.q;
        a = sample.a;
        previewAnswer = false;
        setTimeout(() => qTextareaEl?.focus(), 0);
    }

    onMount(() => {
        refreshDeckLayout();
        unsubscribeDeckChanges = subscribeDeckListChanged(handleDeckListChanged);
        void loadDecks();
        void ensureKatex().then((ok) => { if (ok && !disposed) katexEpoch += 1; });
    });

    /** 记住上次卡组：成功制卡（含批量拆卡）后回传宿主持久化 */
    function rememberDeck(deckID: string, deckName: string) {
        if (deckID) onDeckUsed?.(deckID, deckName);
    }

    function reportMissingMandatory(): boolean {
        if (!deckReady) {
            errorMsg = t.quickCardMandatoryDeckMissing ?? "制卡失败：必须选择现有卡组或输入新卡组名称";
            newNameInputEl?.focus();
            return false;
        }
        if (!stemReady) {
            errorMsg = t.quickCardMandatoryStemMissing ?? "制卡失败：必须填写题干内容";
            qTextareaEl?.focus();
            return false;
        }
        if (!answerCheck.ready) {
            errorMsg = `制卡失败：${answerCheck.label}`;
            if (answerCheck.focusField === "a") {
                aTextareaEl?.focus();
            } else if (answerCheck.focusField === "q") {
                qTextareaEl?.focus();
            } else if (answerCheck.focusField === "option") {
                const firstEmptyOptInput = editorRoot?.querySelector(".lv-qc-option-row input") as HTMLInputElement | null;
                firstEmptyOptInput?.focus();
            } else if (answerCheck.focusField === "answerKey") {
                const firstKeyBtn = editorRoot?.querySelector(".lv-qc-option-key") as HTMLButtonElement | null;
                firstKeyBtn?.focus();
            } else if (answerCheck.focusField === "judge") {
                const firstJudgeBtn = editorRoot?.querySelector(".lv-qc-judge-pick button") as HTMLButtonElement | null;
                firstJudgeBtn?.focus();
            }
            return false;
        }
        return true;
    }

    async function confirm() {
        if (!reportMissingMandatory()) {
            return;
        }
        if (!canSubmit) {
            return;
        }
        busy = true;
        errorMsg = "";
        createdNotice = "";
        try {
            let deckID = selected;
            let deckName = decks.find(d => d.id === deckID)?.name ?? "";
            if (newName.trim()) {
                const deck = await createReviewSetOrRiffDeck(resolveV2(), newName.trim());
                if (deck) {
                    deckID = deck.id;
                    deckName = deck.name;
                    decks = [...decks, deck];
                    selected = deckID;
                    emitDeckListChanged("create", deck.id);
                }
                newName = "";
            }
            if (!deckID || (!newName.trim() && !decks.some(d => d.id === deckID))) {
                errorMsg = t.quickCardNeedDeck;
                return;
            }
            const sourceOpts = sourceSaveOptions();
            const targetDocID = sourceTargetDocID();

            // R59 选择/判断题分支：序列化题型块 + 经 examAttrs 写入 custom-exam-* 属性
            if (template === "choice") {
                const { markdown, examAttrs, qText, aText } = serializeChoiceCard();
                const opts = { ...sourceOpts, examAttrs };
                const callArgs: any[] = [markdown, deckID, deckName, qText, aText];
                if (targetDocID || Object.keys(opts).length > 0) {
                    callArgs.push(targetDocID);
                    callArgs.push(opts);
                }
                await (onCreate as any)(...callArgs);
                if (disposed) return;
                rememberDeck(deckID, deckName);
                lvLaunchpad.haptic(10); // Mobile Spec v1：制卡成功触感确认
                if (embedded) {
                    resetChoiceForm();
                    previewAnswer = false;
                    createdNotice = insertInPlace
                        ? (t.quickCardDocInPlaceDone ?? "已在当前笔记就地制卡并加入卡组")
                        : (t.quickCardChoiceDone ?? "题型卡已生成并加入卡组");
                } else {
                    onClose();
                }
                return;
            }

            if (template === "qa" || template === "attr-qa") {
                const question = q.trim();
                const answer = a.trim();
                const cleanHint = attrHint.trim().replace(/[\r\n]+/g, " ");
                const isAttrDirect = template === "attr-qa" && attrSubType === "direct";
                const isAttrDual = template === "attr-qa" && attrSubType === "dual";
                const isAttrRecite = template === "attr-qa" && attrSubType === "recite";
                const markdown = isAttrDirect ? question : answer;
                const baseAttrs: Record<string, string> = isAttrDirect
                    ? {
                        "custom-lv-answer": answer,
                        "custom-lv-card-type": "qa",
                        "custom-lv-attr-subtype": "direct",
                    }
                    : isAttrDual
                    ? {
                        "custom-riff-title": question,
                        "custom-lv-answer": answer,
                        "custom-lv-card-type": "qa",
                        "custom-lv-attr-subtype": "dual",
                        "custom-lv-bidi": "true",
                    }
                    : isAttrRecite
                    ? {
                        "custom-riff-title": question,
                        "custom-lv-card-type": "qa",
                        "custom-lv-attr-subtype": "recite",
                        ...(cleanHint ? { "custom-lv-hint": cleanHint } : {}),
                    }
                    : {
                        "custom-riff-title": question,
                        "custom-lv-card-type": "qa",
                    };
                const opts = {
                    ...sourceOpts,
                    examAttrs: baseAttrs,
                };
                if (isBidirectional) {
                    // 双向卡片：生成正向与反向两张免侵入问答卡（正文零涂黄）。
                    // 失败重试时只补未完成的那一张，避免第一张重复。
                    const bidiFingerprint = creationFingerprint({
                        template,
                        deckID,
                        question,
                        answer,
                        isAttrDual,
                        isBidirectional: true,
                        targetDocID,
                        sourceOpts,
                    });
                    if (bidiCreationProgress.fingerprint !== bidiFingerprint) {
                        bidiCreationProgress = { fingerprint: bidiFingerprint, firstDone: false };
                    }
                    let firstDocID = bidiCreationProgress.firstDocID;
                    if (!bidiCreationProgress.firstDone) {
                        const firstArgs: any[] = [markdown, deckID, deckName, question, answer];
                        if (targetDocID || Object.keys(opts).length > 0) {
                            firstArgs.push(targetDocID);
                            firstArgs.push(opts);
                        }
                        const first = await (onCreate as any)(...firstArgs);
                        firstDocID = first?.docID;
                        bidiCreationProgress = {
                            ...bidiCreationProgress,
                            firstDone: true,
                            firstDocID,
                        };
                    }
                    const reverseAttrs: Record<string, string> = isAttrDual
                        ? {
                            "custom-riff-title": answer,
                            "custom-lv-answer": question,
                            "custom-lv-card-type": "qa",
                            "custom-lv-attr-subtype": "dual",
                            "custom-lv-bidi": "true",
                        }
                        : {
                            "custom-riff-title": answer,
                            "custom-lv-card-type": "qa",
                        };
                    const secondOpts = {
                        ...sourceOpts,
                        examAttrs: reverseAttrs,
                    };
                    const secondArgs: any[] = [question, deckID, deckName, answer, question, firstDocID, secondOpts];
                    await (onCreate as any)(...secondArgs);
                    bidiCreationProgress = { fingerprint: "", firstDone: false };
                } else {
                    const callArgs: any[] = [markdown, deckID, deckName, question, answer];
                    if (targetDocID || Object.keys(opts).length > 0) {
                        callArgs.push(targetDocID);
                        callArgs.push(opts);
                    }
                    await (onCreate as any)(...callArgs);
                }
                if (disposed) return;
                rememberDeck(deckID, deckName);
                lvLaunchpad.haptic(10);
                if (embedded) {
                    q = "";
                    a = "";
                    attrHint = "";
                    // 2026-11-21 走查修复：先快照双向标记再重置——原顺序使双向分支成为死代码，成功提示恒为普通文案
                    const wasBidirectional = isBidirectional;
                    isBidirectional = false;
                    previewAnswer = false;
                    createdNotice = insertInPlace
                        ? (t.quickCardDocInPlaceDone ?? "已在当前笔记就地制卡并加入卡组")
                        : (wasBidirectional ? (t.quickCardBidiDone ?? "双向问答卡片已生成（2 张 · 零挖空正文纯净）") : (t.quickCardDone ?? "已制卡（正文零污染）"));
                } else {
                    onClose();
                }
                return;
            }

            const question = q.trim();
            const answer = a.trim();
            if (template === "sequence") {
                const items = answer
                    .split("\n")
                    .map(l => l.trim().replace(/^[-*+]\s+/, "").trim())
                    .filter(Boolean);
                // 阶梯卡契约（parseSequenceCard 首分支）：入组块必须是列表块本身，
                // 题干仅存 custom-riff-title 属性（免侵入）。此前把"题干段+列表"混排成
                // 多块 Markdown——内核 appendBlock 会拆成兄弟块，入组与属性只挂题干段，
                // 复习端拿到的块里没有任何列表项，阶梯卡退化为空壳。
                const markdown = items.map(it => `* ${it}`).join("\n");
                const opts = {
                    ...sourceOpts,
                    examAttrs: {
                        "custom-lv-card-type": "sequence",
                        "custom-riff-title": question,
                    },
                };
                const callArgs: any[] = [markdown, deckID, deckName, question, answer];
                if (targetDocID || Object.keys(opts).length > 0) {
                    callArgs.push(targetDocID);
                    callArgs.push(opts);
                }
                await (onCreate as any)(...callArgs);
                if (disposed) return;
                rememberDeck(deckID, deckName);
                lvLaunchpad.haptic(10);
                if (embedded) {
                    q = "";
                    a = "";
                    previewAnswer = false;
                    createdNotice = "阶梯列表卡已成功创建并加入卡组";
                } else {
                    onClose();
                }
            } else {
                // 该分支仅服务挖空/超级块/公式三个模板（问答、属性问答、选择题与序列卡已在上方分支提前返回）
                const singleBlockQ = question.replace(/\n\s*\n+/g, "\n");
                const singleBlockClozeA = answer.replace(/\n\s*\n+/g, "\n");
                const markdown = template === "cloze"
                    ? (singleBlockQ.includes("____")
                        ? singleBlockQ.split("____").join(`==${singleBlockClozeA}==`)
                        : (singleBlockQ.includes("==") && singleBlockClozeA && !singleBlockQ.includes(singleBlockClozeA) ? `${singleBlockQ}\n> 💡 ${singleBlockClozeA}` : singleBlockQ))
                    : template === "superblock"
                    ? // 题干内空行合并为单换行：防止第二段被超级块解析误当作答案块
                        `{{{col\n${singleBlockQ}\n\n${answer}\n}}}`
                    : `${singleBlockQ}\n==${cleanFormulaCloze(answer)}==`;
                const callArgs: any[] = [markdown, deckID, deckName, question, answer];
                if (targetDocID || Object.keys(sourceOpts).length > 0) {
                    callArgs.push(targetDocID);
                    callArgs.push(sourceOpts);
                }
                await (onCreate as any)(...callArgs);
                if (disposed) return;
                rememberDeck(deckID, deckName);
                lvLaunchpad.haptic(10); // Mobile Spec v1：制卡成功触感确认
                if (embedded) {
                    q = "";
                    a = "";
                    previewAnswer = false;
                    createdNotice = insertInPlace
                        ? (t.quickCardDocInPlaceDone ?? "已在当前笔记就地制卡并加入卡组")
                        : t.quickCardDone;
                } else {
                    onClose();
                }
            }
        } catch (e: any) {
            if (disposed) return;
            errorMsg = sanitizeLvUserError(e);
        } finally {
            if (!disposed) busy = false;
        }
    }

    const isDirty = $derived(Boolean(
        q.trim() !== initialTrimmedQ
        || a.trim()
        || newName.trim()
        || attrHint.trim()
        || analysis.trim()
        || optionTexts.some(o => o.text.trim())
        || correctKeys.length > 0,
    ));

    function openDirtyGuard(): void {
        if (typeof document !== "undefined" && document.activeElement instanceof HTMLElement) {
            if (!document.activeElement.closest('[data-testid="quick-card-dirty-guard"]')) {
                lastFocusBeforeGuard = document.activeElement;
            }
        }
        dirtyGuardOpen = true;
    }

    function keepEditingFromGuard(): void {
        dirtyGuardOpen = false;
        const target = lastFocusBeforeGuard;
        lastFocusBeforeGuard = null;
        void tick().then(() => {
            if (target?.isConnected && typeof target.focus === "function") {
                target.focus({ preventScroll: true });
            } else {
                const fallback = editorRoot?.querySelector<HTMLElement>("textarea, input");
                fallback?.focus({ preventScroll: true });
            }
        });
    }

    function discardFromGuard(): void {
        dirtyGuardOpen = false;
        lastFocusBeforeGuard = null;
        onClose();
    }

    async function saveAndCloseFromGuard(): Promise<void> {
        dirtyGuardOpen = false;
        lastFocusBeforeGuard = null;
        await confirm();
    }

    function requestClose(): void {
        if (busy) return;
        if ((!embedded || Boolean(registerBeforeClose)) && isDirty) {
            openDirtyGuard();
            return;
        }
        onClose();
    }

    $effect(() => {
        if (!registerBeforeClose) return;
        const fn = (): boolean | "keep" => {
            if (busy) return "keep";
            if (!isDirty) return true;
            openDirtyGuard();
            return "keep";
        };
        registerBeforeClose(fn);
        return () => registerBeforeClose(null);
    });

    function onKeydown(e: KeyboardEvent) {
        if (isImeComposing(e)) return;
        const inEditor = editorRoot && !editorRoot.closest("[hidden], [inert]")
            && safeNodeContains(editorRoot, e.target);
        if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && !e.repeat && !e.defaultPrevented && inEditor) {
            e.preventDefault();
            confirm();
        } else if ((e.ctrlKey || e.metaKey) && (e.key === "1" || e.key === "2" || e.key === "3" || e.key === "4" || e.key === "5") && !e.repeat && inEditor) {
            // R58/R59/R60 模板快捷键：Ctrl+1/2/3/4/5 切换表达模板
            e.preventDefault();
            setTemplate(e.key === "1" ? "qa" : e.key === "2" ? "cloze" : e.key === "3" ? "superblock" : e.key === "4" ? "choice" : "formula");
        } else if (e.key === "Escape" && !e.defaultPrevented && editorRoot && !editorRoot.closest("[hidden], [inert]")
            && (safeNodeContains(editorRoot, e.target) || e.target === document.body || e.target === document.documentElement)) {
            if (smartPasteModalOpen) {
                e.preventDefault();
                e.stopPropagation();
                smartPasteModalOpen = false;
            } else if (symbolDockOpen) {
                e.preventDefault();
                e.stopPropagation();
                symbolDockOpen = false;
            } else if (dirtyGuardOpen) {
                e.preventDefault();
                e.stopPropagation();
                keepEditingFromGuard();
            } else if (!busy && !embedded) {
                e.preventDefault();
                e.stopPropagation();
                requestClose();
            }
        }
    }
</script>

<svelte:window onkeydown={onKeydown} />

<div class="lv-quickcard b3-typography" bind:this={editorRoot}>
    <div class="lv-qc-toolbar">
        <div class="lv-qc-template" role="group" aria-label={t.quickCardTemplateLabel} data-prevent-swipe="true">
            <button type="button" class="lv-qc-tpl-btn" class:lv-qc-template-active={template === "qa"} aria-pressed={template === "qa"} disabled={busy} onclick={() => setTemplate("qa")} aria-keyshortcuts="Control+1 Meta+1" title={`${t.quickCardTemplateQA} (Ctrl+1)`}>
                <LvIcon name="message" size={15} /> <strong>{t.quickCardTemplateQA}</strong>
            </button>
            <button type="button" class="lv-qc-tpl-btn" class:lv-qc-template-active={template === "attr-qa"} aria-pressed={template === "attr-qa"} disabled={busy} onclick={() => setTemplate("attr-qa")} title="免侵入属性问答：正文作为答案，问题存于块属性，正文保持 100% 纯净零污染">
                <LvIcon name="target" size={15} /> <strong>{t.cardTypeBadgeAttrQa ?? "属性问答"}</strong>
            </button>
            <button type="button" class="lv-qc-tpl-btn" class:lv-qc-template-active={template === "cloze"} aria-pressed={template === "cloze"} disabled={busy} onclick={() => setTemplate("cloze")} aria-keyshortcuts="Control+2 Meta+2" title={`${t.quickCardTemplateCloze} (Ctrl+2)`}>
                <LvIcon name="edit" size={15} /> <strong>{t.quickCardTemplateCloze}</strong>
            </button>
            <button type="button" class="lv-qc-tpl-btn" class:lv-qc-template-active={template === "sequence"} aria-pressed={template === "sequence"} disabled={busy} onclick={() => setTemplate("sequence")} title="阶梯列表：每行一个要点，复习时按空格逐行展开">
                <LvIcon name="list" size={15} /> <strong>{t.sequenceBadge ?? "阶梯列表"}</strong>
            </button>
            <button type="button" class="lv-qc-tpl-btn" class:lv-qc-template-active={template === "superblock"} aria-pressed={template === "superblock"} disabled={busy} onclick={() => setTemplate("superblock")} title={`${t.quickCardTemplateSuperBlockDesc} (Ctrl+3)`} aria-keyshortcuts="Control+3 Meta+3">
                <LvIcon name="cards" size={15} /> <strong>{t.quickCardTemplateSuperBlock}</strong>
            </button>
            <button type="button" class="lv-qc-tpl-btn" class:lv-qc-template-active={template === "choice"} aria-pressed={template === "choice"} disabled={busy} onclick={() => setTemplate("choice")} title={`${t.quickCardTemplateChoiceDesc ?? "选择题 / 多选题 / 判断题，复习时点选作答"} (Ctrl+4)`} aria-keyshortcuts="Control+4 Meta+4">
                <LvIcon name="check" size={15} /> <strong>{t.quickCardTemplateChoice ?? "选择题"}</strong>
            </button>
            <button type="button" class="lv-qc-tpl-btn" class:lv-qc-template-active={template === "formula"} aria-pressed={template === "formula"} disabled={busy} onclick={() => setTemplate("formula")} title={`${t.quickCardTemplateFormulaDesc ?? "把公式主体存为 ==挖空==，复习时只遮公式并自动 KaTeX 高保真渲染"} (Ctrl+5)`} aria-keyshortcuts="Control+5 Meta+5">
                <LvIcon name="code" size={15} /> <strong>{t.quickCardTemplateFormula ?? "公式挖空"}</strong>
            </button>
        </div>
        <span class="lv-qc-scroll-hint" aria-hidden="true">{t.quickCardScrollHint ?? "左右滑动查看更多模板 →"}</span>
        <div class="lv-qc-deck">
            <div class="lv-qc-label-bar">
                <span class="lv-qc-label">{t.deckPickerTitle}{#if decks.length > 0}（{decks.length}）{/if}</span>
            </div>
            {#if decks.length > 0}
                <div class="lv-qc-deck-inputs lv-qc-deck-inputs--pick">
                    <div class="lv-qc-deck-picker" onfocusin={() => refreshDecksIfStale()}>
                        <DeckTreePicker
                            decks={decks}
                            value={selected}
                            onSelect={(deckID) => (selected = deckID)}
                            deckParentMap={treeParentMap}
                            deckOrderMap={treeOrderMap}
                            i18n={i18n}
                            ariaLabel={t.deckPickerTitle}
                            placeholder={t.quickCardNeedDeck}
                            disabled={busy}
                            testid="lv-qc-deck-picker"
                            onOpen={() => refreshDecksIfStale(true)}
                        />
                    </div>
                    <input class="b3-text-field lv-qc-new" aria-label={t.deckNewName} placeholder={t.deckNewName} bind:value={newName} bind:this={newNameInputEl} disabled={busy} />
                    <button
                        type="button"
                        class="b3-button b3-button--small b3-button--outline lv-btn-tool lv-qc-deck-refresh"
                        disabled={deckLoadBusy || busy}
                        title={t.quickCardDeckRefresh ?? "刷新卡组列表"}
                        aria-label={t.quickCardDeckRefresh ?? "刷新卡组列表"}
                        onclick={() => void loadDecks()}
                    >
                        <LvIcon name="refresh" size={12} />
                    </button>
                </div>
            {:else if deckLoadBusy}
                <div class="ft__smaller ft__on-surface" role="status" aria-busy="true">{t.quickCardDeckLoading ?? "正在读取卡组…"}</div>
            {:else}
                <!-- R58 空库创建流：不再渲染死下拉，输入框即创建入口 -->
                <div class="lv-qc-deck-inputs">
                    <input
                        class="b3-text-field lv-qc-new lv-qc-new--solo"
                        aria-label={t.deckNewName}
                        placeholder={t.deckNewName}
                        bind:value={newName}
                        bind:this={newNameInputEl}
                        disabled={busy}
                    />
                    <button
                        type="button"
                        class="b3-button b3-button--small b3-button--outline lv-btn-tool lv-qc-deck-refresh"
                        disabled={deckLoadBusy || busy}
                        title={t.quickCardDeckRefresh ?? "刷新卡组列表"}
                        aria-label={t.quickCardDeckRefresh ?? "刷新卡组列表"}
                        onclick={() => void loadDecks()}
                    >
                        <LvIcon name="refresh" size={12} />
                    </button>
                </div>
            {/if}
            {#if deckLoadError}
                <div class="lv-qc-deck-error" role="alert">
                    <span>{(t.quickCardDeckLoadFail ?? "读取卡组失败：${error}").replace("${error}", deckLoadError)}</span>
                    <button type="button" class="b3-button b3-button--small b3-button--outline lv-btn-tool" disabled={deckLoadBusy} onclick={() => void loadDecks()}><LvIcon name="refresh" size={13} /> <span>{t.quickCardDeckRetry ?? "重试"}</span></button>
                </div>
            {:else if decks.length === 0 && !deckLoadBusy}
                <div class="ft__smaller ft__on-surface lv-qc-deck-hint">{t.quickCardDeckEmptyHint ?? "当前还没有卡组：在上方输入名称，制卡时会自动创建并选中。"}</div>
            {/if}
        </div>
    </div>

    <!-- 智能试题文本拆单卡片 -->
    {#if smartPasteModalOpen}
        <div class="lv-qc-smart-paste-card" role="dialog" aria-label={t.quickCardSmartSplitModalTitle ?? "智能试题文本拆单与识别填入"}>
            <div class="lv-qc-smart-paste-head">
                <span class="lv-qc-smart-paste-title">
                    <LvIcon name="zap" size={14} /> <strong>{t.quickCardSmartSplitModalTitle ?? "智能试题文本拆单与识别填入"}</strong>
                </span>
                <span style="display: inline-flex; align-items: center; gap: 4px;">
                    {#if smartPasteInputText.trim()}
                        <button
                            type="button"
                            class="b3-button b3-button--small b3-button--outline lv-btn-tool"
                            title={t.quickCardSmartSplitClear ?? "清空文本"}
                            onclick={() => (smartPasteInputText = "")}
                        >
                            <LvIcon name="trash" size={12} />
                            <span>{t.quickCardSmartSplitClear ?? "清空"}</span>
                        </button>
                    {/if}
                    <button type="button" class="b3-button b3-button--small lv-btn-ghost lv-btn-tool" onclick={() => (smartPasteModalOpen = false)}>
                        <LvIcon name="close" size={12} />
                    </button>
                </span>
            </div>
            <textarea
                class="b3-text-field fn__block lv-qc-smart-paste-input"
                bind:value={smartPasteInputText}
                placeholder={t.quickCardSmartSplitModalPlaceholder ?? "直接粘贴整段试题文本（支持任意排版：单选、多选、判断、填空、问答，自动拆分题干、A/B/C/D 选项、答案与解析）"}
                rows="4"
            ></textarea>
            <div class="lv-qc-smart-paste-foot">
                <button
                    type="button"
                    class="b3-button b3-button--small lv-btn-primary"
                    disabled={!smartPasteInputText.trim()}
                    onclick={() => applySmartSplit(smartPasteInputText)}
                >
                    <LvIcon name="zap" size={12} /> <span>{t.quickCardSmartSplitApply ?? "一键智能拆分填入"}</span>
                </button>
                <span class="ft__smaller ft__on-surface">{tx("c1252_cards_0116", "粘贴后自动识别题型并分发到各输入框")}</span>
            </div>
        </div>
    {/if}
    <div class="lv-qc-source" data-testid="qc-source-bar" role="group" aria-label={t.quickCardSourceLabel ?? "来源笔记"}>
        <div class="lv-qc-source-main">
            <span class="lv-qc-source-icon" aria-hidden="true"><LvIcon name="book" size={14} /></span>
            <div class="lv-qc-source-text">
                <div class="lv-qc-source-topline">
                    <span class="lv-qc-source-label">{t.quickCardSourceLabel ?? "来源笔记"}</span>
                    {#if sourceDocID}
                        <span class="lv-qc-source-badge" class:is-current={sourceIsCurrentDoc} data-testid="qc-source-badge">{sourceBadgeText}</span>
                    {/if}
                </div>
                <div class="lv-qc-source-title" title={sourceTitle || (t.quickCardSourceUnlinked ?? "未关联笔记")} data-testid="qc-source-title">
                    {sourceDocID ? sourceTitle : (t.quickCardSourceUnlinked ?? "未关联笔记")}
                </div>
                <div class="lv-qc-source-path" title={sourceHPath} data-testid="qc-source-path" data-hpath={sourceHPath}>
                    {#if sourceDocID}
                        {sourceDisplayPath || sourceDocID}
                    {:else}
                        {t.quickCardSourceUnlinkedPath ?? "卡片将作为独立卡片保存"}
                    {/if}
                </div>
            </div>
        </div>
        <div class="lv-qc-source-actions">
            <button
                type="button"
                class="b3-button b3-button--small b3-button--outline lv-qc-source-btn"
                bind:this={sourceReplaceBtnEl}
                aria-haspopup="listbox"
                aria-expanded={sourcePickerOpen}
                aria-controls="lv-qc-source-picker"
                onclick={() => sourcePickerOpen ? closeSourcePicker() : openSourcePicker()}
                disabled={busy}
                data-testid="qc-source-replace"
            >
                <LvIcon name="search" size={12} /> <span>{t.quickCardSourceReplace ?? "更换"}</span>
            </button>
            {#if sourceDocID}
                <button
                    type="button"
                    class="lv-qc-source-clear"
                    aria-label={t.quickCardSourceClear ?? "清除来源笔记"}
                    title={t.quickCardSourceClear ?? "清除来源笔记"}
                    onclick={clearSource}
                    disabled={busy}
                    data-testid="qc-source-clear"
                >
                    <LvIcon name="close" size={12} />
                </button>
            {/if}
        </div>
    </div>
    {#if sourcePickerOpen}
        <!-- svelte-ignore a11y_no_noninteractive_element_interactions -- 仅用于把 Esc 关闭冒泡限制在选择器内 -->
        <div
            class="lv-qc-source-picker"
            id="lv-qc-source-picker"
            role="group"
            aria-label={t.quickCardSourcePickerTitle ?? "选择来源笔记"}
            onkeydown={(e) => {
                if (e.key === "Escape" && !e.defaultPrevented) {
                    e.stopPropagation();
                    closeSourcePicker();
                }
            }}
        >
            <div class="lv-qc-source-search">
                <LvIcon name="search" size={13} />
                <input
                    class="b3-text-field lv-qc-source-search-input"
                    bind:this={sourceSearchInputEl}
                    bind:value={sourceQuery}
                    oninput={scheduleSourceSearch}
                    onkeydown={onSourceSearchKeydown}
                    placeholder={t.quickCardSourceSearchPlaceholder ?? "搜索标题或路径"}
                    aria-label={t.quickCardSourceSearchPlaceholder ?? "搜索标题或路径"}
                    role="combobox"
                    aria-expanded="true"
                    aria-controls="lv-qc-source-list"
                    aria-autocomplete="list"
                    aria-activedescendant={sourceActiveDescendant}
                    disabled={busy}
                />
                <button type="button" class="lv-qc-source-search-close" aria-label={t.quickCardSourceClosePicker ?? "关闭笔记选择"} title={t.quickCardSourceClosePicker ?? "关闭笔记选择"} onclick={() => closeSourcePicker()}>
                    <LvIcon name="close" size={12} />
                </button>
            </div>
            <div class="lv-qc-source-list" id="lv-qc-source-list" role="listbox" aria-label={t.quickCardSourcePickerTitle ?? "选择来源笔记"} bind:this={sourceListEl}>
                {#if sourceSearchBusy}
                    <div class="lv-qc-source-empty" role="status">{t.quickCardSourceSearching ?? "正在搜索…"}</div>
                {:else if sourceResults.length === 0}
                    <div class="lv-qc-source-empty">
                        <b>{t.quickCardSourceSearchEmpty ?? "没有找到相关笔记"}</b>
                        <span>{t.quickCardSourceSearchHint ?? "试试标题、路径或学科关键词。"}</span>
                    </div>
                {:else}
                    {#each sourceResults as hit, idx (hit.id)}
                        <button
                            type="button"
                            id={`lv-qc-source-opt-${hit.id}`}
                            class="lv-qc-source-row"
                            class:is-active={idx === sourceActiveIndex}
                            class:is-current={hit.id === currentDocId}
                            role="option"
                            aria-selected={idx === sourceActiveIndex}
                            onclick={() => chooseSource(hit)}
                            onmouseenter={() => (sourceActiveIndex = idx)}
                        >
                            <LvIcon name="book" size={13} />
                            <span class="lv-qc-source-row-main">
                                <span class="lv-qc-source-row-title">{hit.title || hit.id}</span>
                                <span class="lv-qc-source-row-path">{displayHPath(hit.hPath) || hit.id}</span>
                            </span>
                            {#if hit.id === currentDocId}
                                <span class="lv-qc-source-row-badge">{t.quickCardSourceCurrentBadge ?? "当前文档"}</span>
                            {/if}
                        </button>
                    {/each}
                {/if}
            </div>
            <div class="lv-qc-source-foot">
                <span class="lv-qc-source-kbd-hint">{t.quickCardSourceKeyboard ?? "↑↓ 选择 · Enter 确认 · Esc 关闭"}</span>
                <button type="button" class="lv-qc-source-clear-link" onclick={clearSource}>{t.quickCardSourceClearAction ?? "清除来源"}</button>
            </div>
        </div>
    {/if}
    {#if sourceDocID}
        <div class="lv-qc-doc-options" role="group" aria-label={t.quickCardSourceOptionsLabel ?? "来源笔记选项"}>
            <label class="lv-qc-doc-checkbox" title={t.quickCardDocLinkTip ?? "在来源笔记中显示卡片入口"}>
                <input type="checkbox" class="lv-check" bind:checked={linkSourceDoc} disabled={busy} />
                <span>{t.quickCardDocLink ?? "关联笔记反链"}</span>
            </label>
            <label class="lv-qc-doc-checkbox" class:is-disabled={!sourceIsCurrentDoc} title={t.quickCardDocInPlaceTip ?? "仅当来源是正在编辑的文档时可用"}>
                <input type="checkbox" class="lv-check" bind:checked={insertInPlace} disabled={!sourceIsCurrentDoc || busy} />
                <span>{t.quickCardDocInPlace ?? "就地追加到本文档"}</span>
            </label>
            <span class="lv-qc-source-hint">
                {#if !sourceIsCurrentDoc}
                    {t.quickCardSourceInPlaceUnavailable ?? "已选其他笔记，就地追加不可用；不会写入当前文档"}
                {:else}
                    {t.quickCardSourceInPlaceHint ?? "仅当来源是正在编辑的文档"}
                {/if}
            </span>
        </div>
    {:else}
        <div class="lv-qc-source-hint lv-qc-source-hint--standalone">{t.quickCardSourceUnlinkedHint ?? "未关联笔记，反链与就地追加不可用"}</div>
    {/if}
    <div class="lv-qc-content">
        <section class="lv-qc-editor" aria-label={t.quickCardEditorLabel}>
            {#if template === "attr-qa"}
                <div class="lv-qc-attr-subtypes" role="group" aria-label={t.attrQaSubtypeLabel ?? "属性问答子型"} data-testid="qc-attr-subtypes">
                    <button
                        type="button"
                        class="lv-qc-subtype-btn"
                        class:lv-qc-subtype-active={attrSubType === "direct"}
                        aria-pressed={attrSubType === "direct"}
                        disabled={busy}
                        onclick={() => { attrSubType = "direct"; isBidirectional = false; previewAnswer = false; }}
                        title="正面=块正文题干，背面=答案属性 (custom-lv-answer)"
                    >
                        <strong>{tx("c1252_cards_0117", "直接问答型")}</strong>
                        <span>{tx("c1252_cards_0118", "正文题干 → 属性答案")}</span>
                    </button>
                    <button
                        type="button"
                        class="lv-qc-subtype-btn"
                        class:lv-qc-subtype-active={attrSubType === "recite"}
                        aria-pressed={attrSubType === "recite"}
                        disabled={busy}
                        onclick={() => { attrSubType = "recite"; isBidirectional = false; previewAnswer = false; }}
                        title="正面=标题/关键词提示，背面=完整块正文或要点对照，支持提示展开自评"
                    >
                        <strong>{tx("c1252_cards_0119", "背诵自测型")}</strong>
                        <span>{tx("c1252_cards_0120", "标题/提示 → 完整背诵")}</span>
                    </button>
                    <button
                        type="button"
                        class="lv-qc-subtype-btn"
                        class:lv-qc-subtype-active={attrSubType === "dual"}
                        aria-pressed={attrSubType === "dual"}
                        disabled={busy}
                        onclick={() => { attrSubType = "dual"; previewAnswer = false; }}
                        title="正面=概念/术语/外语表达，背面=释义/例句/译文，支持正反双向复习"
                    >
                        <strong>{tx("c1252_cards_0121", "双面对照型")}</strong>
                        <span>{tx("c1252_cards_0122", "概念 ↔ 释义/译文")}</span>
                    </button>
                </div>
            {/if}
            <div class="lv-qc-field">
                <div class="lv-qc-label-bar lv-qc-label-bar--wrap" style="margin-bottom: 6px;">
                    <span class="lv-qc-label lv-qc-label--nowrap">{template === "attr-qa" ? (attrSubType === "direct" ? "题干（正文问题）" : attrSubType === "dual" ? "概念 / 术语 / 外语表达" : "背诵标题 / 提示词") : t.quickCardQ} <span class="lv-qc-count" class:lv-qc-count-warn={q.length > 60}>{q.length} {tx("c1252_cards_0123", "字")}</span></span>
                    <span class="lv-qc-field-tools">
                        <input
                            type="file"
                            accept="image/*"
                            style="display: none;"
                            aria-label="选择图片文件"
                            bind:this={imageInputEl}
                            onchange={handleImageUpload}
                        />
                        <button
                            type="button"
                            class="b3-button b3-button--small b3-button--outline lv-btn-tool"
                            aria-label="插入图片素材"
                            title="插入图片素材 (压缩至500KB内)"
                            disabled={busy || imageProcessing}
                            onclick={(e) => { e.stopPropagation(); imageInputEl?.click(); }}
                        >
                            <LvIcon name="image" size={12} />
                            <span>{imageProcessing ? "处理中…" : "插入图片"}</span>
                        </button>
                        <button
                            type="button"
                            class="b3-button b3-button--small b3-button--outline lv-btn-tool"
                            aria-label={t.quickCardSmartSplit ?? "智能拆单"}
                            title={t.quickCardSmartSplitTip ?? "粘贴包含题干、选项与答案的整段文本，一键智能拆分填入"}
                            onclick={(e) => { e.stopPropagation(); smartPasteModalOpen = !smartPasteModalOpen; }}
                        >
                            <LvIcon name="zap" size={12} />
                            <span>{t.quickCardSmartSplit ?? "智能拆单"}</span>
                        </button>
                        <button
                            type="button"
                            class="b3-button b3-button--small b3-button--outline lv-btn-tool"
                            aria-expanded={symbolDockOpen}
                            aria-controls="lv-qc-symbol-dock"
                            aria-label={t.quickCardSymbolsToggle ?? "插入符号"}
                            title={t.quickCardSymbolsTip ?? "展开数理公式、拼音与格式快捷输入栏"}
                            onclick={(e) => { e.stopPropagation(); symbolDockOpen = !symbolDockOpen; }}
                        >
                            <LvIcon name="code" size={12} />
                            <span>{t.quickCardSymbolsToggle ?? "插入符号"}</span>
                            <LvIcon name={symbolDockOpen ? "chevron-up" : "chevron-down"} size={11} />
                        </button>
                        {#if template === "cloze"}
                            <button
                                type="button"
                                class="b3-button b3-button--small b3-button--outline lv-btn-tool lv-cloze-shortcut-btn"
                                title={t.quickCardClozeInsertHint ?? "选中文字设为挖空，或光标处插入空位 (Ctrl+H)"}
                                aria-label={t.quickCardClozeInsert ?? "插入挖空 (Ctrl+H)"}
                                aria-keyshortcuts="Control+h Meta+h"
                                onclick={(e) => { e.stopPropagation(); insertCloze(); }}
                            >
                                <LvIcon name="edit" size={12} />
                                <span>{lvLaunchpad.isMobileFrontend() ? "一键挖空" : (t.quickCardClozeInsert ?? "一键挖空 (Ctrl+H)")}</span>
                            </button>
                        {/if}
                        {#if canFillSample}
                            <button
                                type="button"
                                class="b3-button b3-button--small b3-button--outline lv-btn-tool"
                                aria-label={t.quickCardSampleFill ?? "填入示例"}
                                title={t.quickCardSampleFillTip ?? "填入一条示例草稿，照着改成你自己的内容（不会覆盖已输入内容）"}
                                onclick={(e) => { e.stopPropagation(); fillSample(); }}
                            >
                                <LvIcon name="lightbulb" size={12} />
                                <span>{t.quickCardSampleFill ?? "填入示例"}</span>
                            </button>
                        {/if}
                    </span>
                </div>
                <!-- 快捷数理、拼音与格式工具栏（按需展开，减少首屏挤压） -->
                {#if symbolDockOpen}
                <div id="lv-qc-symbol-dock" class="lv-qc-symbol-dock" role="toolbar" aria-label="快捷符号工具条">
                    <div class="lv-qc-symbol-tabs" role="tablist">
                        <button type="button" class="lv-qc-symbol-tab-btn" class:lv-qc-symbol-tab-active={symbolTab === "math"} onclick={() => setSymbolTab("math")}>{t.quickCardSymbolMath ?? "数理"}</button>
                        <button type="button" class="lv-qc-symbol-tab-btn" class:lv-qc-symbol-tab-active={symbolTab === "pinyin"} onclick={() => setSymbolTab("pinyin")}>{t.quickCardSymbolPinyin ?? "拼音"}</button>
                        <button type="button" class="lv-qc-symbol-tab-btn" class:lv-qc-symbol-tab-active={symbolTab === "format"} onclick={() => setSymbolTab("format")}>{t.quickCardSymbolFormat ?? "格式"}</button>
                    </div>
                    <div class="lv-qc-symbol-chips">
                        {#if symbolTab === "math"}
                            <button type="button" class="lv-chip-tool" title="上标 x²" aria-label="上标 x²" onclick={() => insertSnippet("x^2")}>x²</button>
                            <button type="button" class="lv-chip-tool" title="根号 √x" aria-label="根号 √x" onclick={() => insertSnippet("\\sqrt{x}")}>√x</button>
                            <button type="button" class="lv-chip-tool" title="分式 a/b" aria-label="分式 a/b" onclick={() => insertSnippet("\\frac{a}{b}")}>a/b</button>
                            <button type="button" class="lv-chip-tool" title="求和 ∑" aria-label="求和 ∑" onclick={() => insertSnippet("\\sum_{i=1}^n")}>∑</button>
                            <button type="button" class="lv-chip-tool" title="积分 ∫" aria-label="积分 ∫" onclick={() => insertSnippet("\\int")}>∫</button>
                            <button type="button" class="lv-chip-tool" title="圆周率 π" aria-label="圆周率 π" onclick={() => insertSnippet("\\pi")}>π</button>
                            <button type="button" class="lv-chip-tool" title="正负号 ±" aria-label="正负号 ±" onclick={() => insertSnippet("\\pm")}>±</button>
                            <button type="button" class="lv-chip-tool" title="小于等于 ≤" aria-label="小于等于 ≤" onclick={() => insertSnippet("\\le")}>≤</button>
                            <button type="button" class="lv-chip-tool" title="大于等于 ≥" aria-label="大于等于 ≥" onclick={() => insertSnippet("\\ge")}>≥</button>
                            <button type="button" class="lv-chip-tool" title="无穷大 ∞" aria-label="无穷大 ∞" onclick={() => insertSnippet("\\infty")}>∞</button>
                            <button type="button" class="lv-chip-tool" title="希腊字母 α" aria-label="希腊字母 α" onclick={() => insertSnippet("\\alpha")}>α</button>
                            <button type="button" class="lv-chip-tool" title="希腊字母 β" aria-label="希腊字母 β" onclick={() => insertSnippet("\\beta")}>β</button>
                        {:else if symbolTab === "pinyin"}
                            {#each ["ā", "á", "ǎ", "à", "ō", "ó", "ǒ", "ò", "ē", "é", "ě", "è", "ī", "í", "ǐ", "ì", "ū", "ú", "ǔ", "ù", "ǖ", "ǘ", "ǚ", "ǜ"] as py (py)}
                                <button type="button" class="lv-chip-tool" aria-label={`拼音 ${py}`} onclick={() => insertSnippet(py)}>{py}</button>
                            {/each}
                        {:else if symbolTab === "format"}
                            <button type="button" class="lv-chip-tool" title="挖空标记" aria-label="挖空标记" onclick={() => insertSnippet("==答案==")}>{tx("c1252_cards_0124", "==挖空==")}</button>
                            <button type="button" class="lv-chip-tool" title="加粗" aria-label="加粗" onclick={() => insertSnippet("**加粗**")}>{tx("c1252_cards_0125", "**粗体**")}</button>
                            <button type="button" class="lv-chip-tool" title="行内代码" aria-label="行内代码" onclick={() => insertSnippet("`代码`")}>{tx("c1252_cards_0126", "`代码`")}</button>
                            <button type="button" class="lv-chip-tool" title="行内公式" aria-label="行内公式" onclick={() => insertSnippet("$公式$")}>{tx("c1252_cards_0127", "$公式$")}</button>
                            <button type="button" class="lv-chip-tool" title="块级公式" aria-label="块级公式" onclick={() => insertSnippet("\n$$\n公式\n$$\n")}>{tx("c1252_cards_0128", "$$公式块$$")}</button>
                            <button type="button" class="lv-chip-tool" title="引用" aria-label="引用" onclick={() => insertSnippet("> ")}>{tx("c1252_cards_0129", "> 引用")}</button>
                        {/if}
                    </div>
                </div>
                {/if}
                <textarea
                    bind:this={qTextareaEl}
                    class="b3-text-field fn__block"
                    class:lv-drag-over={isDraggingOver}
                    aria-label={t.quickCardQ}
                    rows="4"
                    bind:value={q}
                    placeholder={template === "cloze" ? t.quickCardClozeHint : t.quickCardQ}
                    disabled={busy}
                    spellcheck="false"
                    onfocus={() => (lastFocusedField = "q")}
                    ondragover={onDragOver}
                    ondragleave={onDragLeave}
                    ondrop={onDrop}
                    onkeydown={(e) => {
                        if (template === "cloze" && (e.ctrlKey || e.metaKey) && (e.key === "h" || e.key === "H")) {
                            e.preventDefault();
                            e.stopPropagation();
                            insertCloze();
                        }
                    }}
                ></textarea>
                {#if q.length > 15 && (/(?:^|\n)\s*[A-D][.、:：\s]/m.test(q) || /(?:答案|解析)[:：]/i.test(q) || /[（(]\s*[A-D√×对错]\s*[)）]/.test(q))}
                    <div class="lv-qc-split-prompt" role="alert">
                        <span class="lv-qc-split-prompt-text">
                            <LvIcon name="zap" size={13} /> {t.quickCardSmartSplitPrompt ?? "检测到题干中包含选项或答案内容"}
                        </span>
                        <button
                            type="button"
                            class="b3-button b3-button--small lv-btn-primary"
                            onclick={() => applySmartSplit(q)}
                        >
                            ⚡ {t.quickCardSmartSplitApply ?? "一键自动拆分到各选项与答案"}
                        </button>
                    </div>
                {/if}
                {#if template === "cloze"}<div class="ft__smaller ft__on-surface lv-qc-help">{t.quickCardClozeHint}</div>{/if}
            </div>
            {#if template === "choice"}
                <!-- R59 选择/判断题专属样态：模式切换 + 选项行 + 正确项点选 + 解析 -->
                <div class="lv-qc-choice-modes" role="group" aria-label={t.quickCardChoiceModeLabel ?? "题型"}>
                    <button type="button" class="b3-button b3-button--small lv-studio-mode-btn" class:lv-studio-mode-active={choiceMode === "single"} aria-pressed={choiceMode === "single"} disabled={busy} onclick={() => setChoiceMode("single")}>
                        <span>{t.quickCardChoiceSingle ?? "单选"}</span>
                    </button>
                    <button type="button" class="b3-button b3-button--small lv-studio-mode-btn" class:lv-studio-mode-active={choiceMode === "multiple"} aria-pressed={choiceMode === "multiple"} disabled={busy} onclick={() => setChoiceMode("multiple")}>
                        <span>{t.quickCardChoiceMultiple ?? "多选"}</span>
                    </button>
                    <button type="button" class="b3-button b3-button--small lv-studio-mode-btn" class:lv-studio-mode-active={choiceMode === "judge"} aria-pressed={choiceMode === "judge"} disabled={busy} onclick={() => setChoiceMode("judge")}>
                        <span>{t.quickCardChoiceJudge ?? "判断"}</span>
                    </button>
                </div>
                {#if choiceMode !== "judge"}
                    <div class="lv-qc-options" role="group" aria-label={t.quickCardOptionsLabel ?? "选项（点击字母标记正确答案）"}>
                        {#each optionTexts as opt, i (i)}
                            <div class="lv-qc-option-row" class:lv-qc-option-correct={correctKeys.includes(OPTION_LETTERS[i])}>
                                <button
                                    type="button"
                                    class="lv-qc-option-key"
                                    class:lv-qc-option-key-on={correctKeys.includes(OPTION_LETTERS[i])}
                                    disabled={busy || !opt.text.trim()}
                                    title={t.quickCardMarkCorrect ?? "标记为正确答案"}
                                    aria-pressed={correctKeys.includes(OPTION_LETTERS[i])}
                                    onclick={() => toggleCorrectKey(OPTION_LETTERS[i])}
                                >{OPTION_LETTERS[i]}</button>
                                <input class="b3-text-field fn__flex-1" aria-label={`${t.quickCardOption ?? "选项"} ${OPTION_LETTERS[i]}`} placeholder={`${t.quickCardOption ?? "选项"} ${OPTION_LETTERS[i]}`} bind:value={opt.text} disabled={busy} />
                                {#if optionTexts.length > 2}
                                    <button type="button" class="b3-button b3-button--small lv-btn-ghost lv-btn-tool" aria-label={`${t.quickCardRemoveOption ?? "删除选项"} ${OPTION_LETTERS[i]}`} disabled={busy} onclick={() => removeOption(i)}>
                                        <LvIcon name="close" size={12} />
                                    </button>
                                {/if}
                            </div>
                        {/each}
                        {#if optionTexts.length < 6}
                            <button type="button" class="b3-button b3-button--small b3-button--outline lv-btn-tool" disabled={busy} onclick={addOption}>
                                <LvIcon name="plus" size={12} /> <span>{t.quickCardAddOption ?? "添加选项"}</span>
                            </button>
                        {/if}
                    </div>
                {:else}
                    <div class="lv-qc-judge-pick" role="group" aria-label={t.quickCardJudgePickLabel ?? "判定正确答案"}>
                        <span class="ft__smaller ft__on-surface">{t.quickCardJudgePickLabel ?? "判定正确答案"}：</span>
                        <button type="button" class="b3-button b3-button--small b3-button--outline lv-deck-quick-btn" class:lv-btn-primary={correctKeys[0] === "A"} aria-pressed={correctKeys[0] === "A"} disabled={busy} onclick={() => toggleCorrectKey("A")}>{tx("c1252_cards_0130", "对")}</button>
                        <button type="button" class="b3-button b3-button--small b3-button--outline lv-deck-quick-btn" class:lv-btn-primary={correctKeys[0] === "B"} aria-pressed={correctKeys[0] === "B"} disabled={busy} onclick={() => toggleCorrectKey("B")}>{tx("c1252_cards_0131", "错")}</button>
                    </div>
                {/if}
                <label class="lv-qc-field">
                    <div class="lv-qc-label-bar" style="margin-bottom: 4px;">
                        <span class="lv-qc-label">{t.quickCardAnalysis ?? "解析（可选，复习揭晓时显示）"}</span>
                    </div>
                    <input class="b3-text-field fn__block" aria-label={t.quickCardAnalysis ?? "解析（可选，复习揭晓时显示）"} placeholder={t.quickCardAnalysisPlaceholder ?? "一句话说明为什么选它"} bind:value={analysis} disabled={busy} />
                </label>
            {/if}
            {#if template !== "choice"}
                <label class="lv-qc-field">
                    <div class="lv-qc-label-bar" style="display: flex; align-items: center; justify-content: space-between; margin-bottom: 4px;">
                        <span class="lv-qc-label">{template === "attr-qa" ? (attrSubType === "direct" ? "背面答案（写入 custom-lv-answer）" : attrSubType === "dual" ? "释义 / 例句 / 译文" : "完整背诵正文 / 要点对照") : t.quickCardA} <span class="lv-qc-count" class:lv-qc-count-warn={a.length > 120}>{a.length} {tx("c1252_cards_0123", "字")}</span></span>
                    </div>
                    <textarea
                        bind:this={aTextareaEl}
                        class="b3-text-field fn__block"
                        aria-label={t.quickCardA}
                        rows="4"
                        bind:value={a}
                        placeholder={template === "superblock" ? (t.quickCardSuperBlockHint ?? "答案区支持多段文字，段落之间空行将自动拆分成独立的答案子块") : template === "sequence" ? "每行输入一个要点（按回车换行，复习时按空格逐行阶梯展开回忆）" : template === "formula" ? "输入公式表达式（如 E = mc^2）与推导解析" : template === "attr-qa" ? (attrSubType === "direct" ? "输入标准答案（仅存于块属性 custom-lv-answer，正文保持纯粹题干）" : attrSubType === "dual" ? "输入释义、例句或译文（支持正反双向复习）" : "输入完整背诵正文或记忆要点对照") : t.quickCardA}
                        disabled={busy}
                        spellcheck="false"
                        onfocus={() => (lastFocusedField = "a")}
                    ></textarea>
                </label>
            {/if}
            {#if template === "attr-qa" && attrSubType === "recite"}
                <label class="lv-qc-field">
                    <div class="lv-qc-label-bar" style="margin-bottom: 4px;">
                        <span class="lv-qc-label">{tx("c1252_cards_0132", "关键词提示（可选 · 复习时可先展开提示再自评）")}</span>
                    </div>
                    <input class="b3-text-field fn__block" aria-label="关键词提示" placeholder="例如：核心步骤关键词或记忆线索（留空则不显示提示按钮）" bind:value={attrHint} disabled={busy} />
                </label>
            {/if}
            {#if template === "qa" || (template === "attr-qa" && attrSubType === "dual")}
                <label class="lv-qc-bidi-toggle">
                    <input type="checkbox" class="lv-check" bind:checked={isBidirectional} disabled={busy} />
                    <span>{template === "attr-qa" ? "同时生成正反双向卡片（概念 ↔ 释义各 1 张）" : (t.quickCardBidiLabel ?? "生成双向卡片（互为问答 A ↔ B）")}</span>
                </label>
            {/if}
            <div class="lv-qc-guidance">
                <p class="lv-qc-guidance-main">{t.quickCardOneFactHint}</p>
                {#if template === "choice"}
                    <p class="lv-qc-guidance-extra">{t.quickCardChoiceFormHint ?? "生成后复习端会呈现可点击的选项卡片；多选需点选全部正确项。"}</p>
                {:else if template === "qa"}
                    <p class="lv-qc-guidance-extra">{t.quickCardChoiceHint ?? "小提示：题面里按「A. … B. … C. … D. …」列出选项，复习时也能自动识别为可点击的选择题；也可以用「选择题」模板结构化编辑。"}</p>
                {:else if template === "cloze"}
                    <p class="lv-qc-guidance-extra">{t.quickCardClozeMoreHint ?? "小提示：一段话里挖 1–2 个关键词最有效；挖空越多，回忆线索越少。"}</p>
                {:else if template === "formula"}
                    <p class="lv-qc-guidance-extra">{t.quickCardFormulaHint ?? "小提示：支持 $E=mc^2$ 行内公式或独立公式块，复习时自动 KaTeX 高保真渲染。"}</p>
                {:else}
                    <p class="lv-qc-guidance-extra">{t.quickCardSuperMoreHint ?? "小提示：适合「一题多问」或分步骤的推导；每个问答对会生成独立卡片。"}</p>
                {/if}
            </div>
        </section>
        <section class="lv-qc-preview" aria-label={t.quickCardPreviewTitle}>
            <div class="lv-qc-preview-heading">
                <div class="lv-qc-preview-tags">
                    <span>{t.quickCardPreviewTitle}</span>
                    <span class="lv-chip2 lv-chip2--default">
                        {#if template === "choice"}<LvIcon name="check" size={14} /> {choiceMode === "judge" ? (t.cardTypeBadgeJudge ?? "判断") : choiceMode === "multiple" ? (t.cardTypeBadgeMulti ?? "多选") : (t.cardTypeBadgeChoice ?? "单选")}
                        {:else if template === "qa" && isBidirectional}<LvIcon name="swap" size={14} /> {t.cardTypeBadgeBidi ?? "双向"}
                        {:else if template === "attr-qa"}<LvIcon name="target" size={14} /> {attrSubType === "direct" ? "直接问答" : attrSubType === "dual" ? "双面对照" : (t.cardTypeBadgeAttrQa ?? "属性问答")}
                        {:else if template === "sequence"}<LvIcon name="list" size={14} /> {t.sequenceBadge ?? "阶梯列表"}
                        {:else if template === "superblock"}<LvIcon name="cards" size={14} /> {t.cardTypeBadgeSuperBlock ?? "超级块"}
                        {:else if template === "cloze"}<LvIcon name="edit" size={14} /> {t.cardTypeBadgeCloze ?? "挖空"}
                        {:else if template === "formula"}<LvIcon name="code" size={14} /> {t.quickCardTemplateFormula ?? "公式"}
                        {:else}<LvIcon name="message" size={14} /> {t.cardTypeBadgeQA ?? "问答"}
                        {/if}
                    </span>
                </div>
                <button
                    type="button"
                    class="b3-button b3-button--small b3-button--outline lv-btn-tool"
                    class:lv-btn-primary={maskPreviewEnabled}
                    aria-pressed={maskPreviewEnabled}
                    data-testid="qc-mask-preview-toggle"
                    title="开启/关闭问题态遮罩即时预览（复用 4 类原生卡型与挖空遮罩，当场确认不泄题）"
                    onclick={() => (maskPreviewEnabled = !maskPreviewEnabled)}
                >
                    <LvIcon name="cards" size={13} /> <span>{maskPreviewEnabled ? "问题态遮罩预览" : "普通预览"}</span>
                </button>
                <button type="button" class="b3-button b3-button--small b3-button--outline lv-btn-tool lv-qc-reveal" aria-expanded={previewAnswer} aria-controls="lv-qc-preview-face" onclick={() => (previewAnswer = !previewAnswer)}>
                    <LvIcon name="eye" size={13} /> <span>{previewAnswer ? t.quickCardHideAnswer : t.quickCardShowAnswer}</span>
                </button>
            </div>
            <div class="ft__smaller ft__on-surface lv-qc-preview-sub">
                {#if liveMaskPreview && !previewAnswer}
                    <span data-testid="qc-mask-leak-badge" style="color: {liveMaskPreview.leaksAnswer ? 'var(--lv-color-danger)' : 'var(--lv-color-success)'}; font-weight: 600;">
                        {liveMaskPreview.leaksAnswer ? "⚠️ 检测到答案可能暴露在问题面，建议改用挖空/属性隔离" : "🔒 问题态遮罩已生效 · 当场确认不泄题"}
                    </span>
                {:else}
                    {t.quickCardPreviewNote}
                {/if}
            </div>
            <div
                class="lv-qc-preview-face lv-unified-face"
                id="lv-qc-preview-face"
                role="button"
                tabindex="0"
                aria-label={t.quickCardPreviewTitle ?? "卡面预览"}
                aria-pressed={previewAnswer}
                title={previewAnswer ? (t.quickCardHideAnswer ?? "收起答案") : (t.quickCardShowAnswer ?? "查看答案")}
                onclick={() => { if (q.trim()) previewAnswer = !previewAnswer; }}
                onkeydown={(e) => {
                    if ((e.key === "Enter" || e.key === " ") && q.trim()) {
                        e.preventDefault();
                        previewAnswer = !previewAnswer;
                    }
                }}
            >
                <span class="lv-qc-preview-label">{t.quickCardPreviewFront}</span>
                {#if q.trim()}
                    {#if maskPreviewEnabled && liveMaskPreview && template !== "choice"}
                        <div class="lv-qc-masked-face" data-testid="qc-mask-preview-body">
                            {@html previewAnswer ? liveMaskPreview.answerHtml : liveMaskPreview.questionHtml}
                        </div>
                    {:else if template === "choice"}
                        <p>{q}</p>
                        {#if choiceMode !== "judge"}
                            <div class="lv-qc-preview-options">
                                {#each nonEmptyOptions as o (o.key)}
                                    <span class="lv-qc-preview-option" class:lv-qc-preview-option-correct={previewAnswer && correctKeys.includes(o.key)}>{o.key}．{o.text}</span>
                                {/each}
                            </div>
                        {/if}
                    {:else if template === "cloze" && hasClozeMarker}
                        <p>{#each clozeParts as part, i (i)}{part}{#if i < clozeParts.length - 1}<span class="lv-qc-mask">{t.quickCardHiddenAnswer}</span>{/if}{/each}</p>
                    {:else if template === "sequence"}
                        <div class="lv-sequence-preview-box">
                            <p style="font-weight: 600; margin-bottom: 8px;">{q}</p>
                            <div class="lv-card-answer-divider"></div>
                            {#if a.trim()}
                                <div class="lv-seq-preview-items" style="display: flex; flex-direction: column; gap: 6px;">
                                    {#each a.split("\n").map(l => l.trim()).filter(Boolean) as item, idx (item + ":" + idx)}
                                        <div class="lv-seq-prev-row" style="display: flex; align-items: center; gap: 8px; padding: 4px 8px; border-radius: 4px; background: color-mix(in srgb, var(--lv-color-brand) 6%, transparent);">
                                            <span style="font-size: var(--lv-type-meta-size); font-weight: 700; width: 18px; height: 18px; border-radius: 50%; background: color-mix(in srgb, var(--lv-color-brand) 18%, transparent); display: flex; align-items: center; justify-content: center; color: var(--lv-color-brand);">{idx + 1}</span>
                                            <span style="font-size: 13px;">{previewAnswer ? item : "［ 阶梯骨架 · 按空格逐行展开 ］"}</span>
                                        </div>
                                    {/each}
                                </div>
                            {:else}
                                <p class="lv-qc-placeholder">{tx("c1252_cards_0133", "在左侧答案区每行输入一个要点即可实时预览阶梯")}</p>
                            {/if}
                        </div>
                    {:else if template === "superblock"}
                        <div class="lv-sb-question-section">
                            <p>{q}</p>
                        </div>
                        <div class="lv-card-answer-divider"></div>
                        <div class="lv-sb-answer-placeholder" aria-hidden="true">
                            <span class="lv-mask-slot">{tx("c1252_cards_0134", "［ 超级块答案（")}{a.trim().split(/\n{2,}/).filter(Boolean).length || 1} {tx("c1252_cards_0135", "块内容）· 点击查看答案揭晓 ］")}</span>
                        </div>
                    {:else if template === "attr-qa"}
                        <div class="lv-qa-attr-hero">
                            <span class="lv-qa-attr-badge" aria-label="问">{attrSubType === "direct" ? "直接问答" : attrSubType === "dual" ? "双面对照" : "背诵自测"}</span>
                            <div class="lv-qa-attr-title">{q}</div>
                        </div>
                        {#if attrSubType === "recite" && attrHint.trim()}
                            <div class="ft__smaller ft__on-surface" style="margin: 6px 0;">{tx("c1252_cards_0136", "💡 关键词提示：")}{attrHint.trim()}</div>
                        {/if}
                        <div class="lv-card-answer-divider"></div>
                        <div class="lv-qa-answer-placeholder" aria-hidden="true">
                            <span class="lv-mask-slot">{attrSubType === "direct" ? "［ 答案属性 (custom-lv-answer) · 点击查看答案揭晓 ］" : attrSubType === "dual" ? "［ 释义 / 译文对照（支持双向）· 点击查看答案揭晓 ］" : "［ 笔记正文答案（复习时遮蔽）· 点击查看答案揭晓 ］"}</span>
                        </div>
                    {:else if template === "formula"}
                        <p class="lv-qc-formula-preview" data-testid="qc-formula-preview-question">{@html formulaQuestionHtml}</p>
                        <span class="lv-qc-formula-note">{t.quickCardFormulaHint ?? "公式挖空：答案中的公式主体会在复习时被遮住"}</span>
                    {:else}
                        <p>{q}{#if template === "qa" && a.trim()}<span class="lv-qc-mask">{t.quickCardHiddenAnswer}</span>{/if}</p>
                    {/if}
                {:else}
                    <p class="lv-qc-placeholder">{t.quickCardPreviewEmpty}</p>
                {/if}
                {#if previewAnswer && !(maskPreviewEnabled && liveMaskPreview && template !== "choice")}
                    <div class="lv-qc-preview-answer">
                        <span class="lv-qc-preview-label">{t.quickCardPreviewBack}</span>
                        {#if template === "choice"}
                            <p>{serializeChoiceCard().aText}</p>
                        {:else if template === "cloze" && hasClozeMarker && a.trim()}
                            <p>{q.split("____").join(a)}</p>
                        {:else if template === "attr-qa"}
                            <div class="lv-qa-attr-answer-wrap">
                                <span class="ft__smaller" style="color: var(--lv-color-brand); font-weight: 600;">{tx("c1252_cards_0137", "参考答案（笔记正文）：")}</span>
                                <p style="white-space: pre-wrap; margin-top: 4px;">{a}</p>
                            </div>
                        {:else if template === "formula" && a.trim()}
                            <p class="lv-qc-formula-preview" data-testid="qc-formula-preview-answer">{@html formulaAnswerHtml}</p>
                        {:else if a.trim()}
                            <p>{a}</p>
                        {:else}
                            <p class="lv-qc-placeholder">{t.quickCardPreviewEmpty}</p>
                        {/if}
                    </div>
                {/if}
            </div>
        </section>
    </div>
    {#if overloadNotice.overloaded}
        <div class="lv-qc-overload-tip" role="status">
            <div class="lv-qc-overload-main">
                <div class="lv-qc-overload-badges">
                    {#each overloadNotice.issues as issue (issue.kind)}
                        <span class="lv-chip2 lv-chip2--warn" title={issue.detail}>{issue.label}</span>
                    {/each}
                </div>
                <div>{overloadNotice.suggestion}</div>
            </div>
            {#if overloadNotice.splitDrafts.length >= 2}
                <div class="lv-qc-split-actions">
                    <button
                        type="button"
                        class="b3-button b3-button--small b3-button--outline lv-btn-tool"
                        disabled={busy}
                        onclick={() => (showSplitPreview = !showSplitPreview)}
                    >
                        <LvIcon name="eye" size={12} />
                        <span>{showSplitPreview ? "收起拆卡预览" : `预览拆分（${overloadNotice.splitDrafts.length} 张）`}</span>
                    </button>
                    <button
                        type="button"
                        class="b3-button b3-button--small lv-btn-primary lv-btn-tool"
                        disabled={busy || !canCreateDeck}
                        onclick={confirmSplitCreate}
                    >
                        <LvIcon name="zap" size={12} />
                        <span>{tx("c1252_cards_0138", "一键拆分为")} {overloadNotice.splitDrafts.length} {tx("c1252_cards_0139", "张原子卡入组")}</span>
                    </button>
                </div>
                {#if showSplitPreview}
                    <ol class="lv-qc-split-list">
                        {#each overloadNotice.splitDrafts as draft, idx (idx)}
                            <li><strong>#{idx + 1} {tx("c1252_cards_0140", "问：")}</strong>{draft.q} <span class="ft__on-surface">→</span> <strong>{tx("c1252_cards_0141", "答：")}</strong>{draft.a}</li>
                        {/each}
                    </ol>
                {/if}
            {/if}
        </div>
    {/if}
    {#if createdNotice}
        {#key createdNotice}
        <div class="lv-qc-success" role="status" aria-live="polite">
            <LvIcon name="check" size={15} />
            <span class="lv-qc-success-text">{createdNotice}</span>
            <span class="lv-qc-success-hint">{t.quickCardContinueHint ?? "可继续写下一张"}</span>
        </div>
        {/key}
    {/if}
    {#if errorMsg}
        <div class="ft__smaller lv-qc-error" role="alert" aria-live="assertive">{errorMsg}</div>
    {/if}
    {#if dirtyGuardOpen}
        <div
            class="lv-qc-dirty-guard"
            role="alertdialog"
            aria-modal="true"
            aria-label={t.quickCardDirtyTitle ?? "放弃未保存的卡片草稿？"}
            data-testid="quick-card-dirty-guard"
            style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px;padding:10px 12px;margin-bottom:8px;border-radius:var(--lv-r-m);border:1px solid var(--lv-color-warning, var(--lv-border));background:var(--lv-color-surface)"
        >
            <span style="font-size:13px;font-weight:500">{t.quickCardDirtyTitle ?? "当前草稿尚未制卡，要如何处理？"}</span>
            <div style="display:flex;gap:8px;flex-wrap:wrap">
                <button type="button" class="b3-button b3-button--small lv-btn-primary" disabled={busy} onclick={() => void saveAndCloseFromGuard()}>
                    {t.quickCardDirtySaveClose ?? "保存并关闭"}
                </button>
                <button type="button" class="b3-button b3-button--small b3-button--cancel" disabled={busy} onclick={discardFromGuard}>
                    {t.quickCardDirtyDiscard ?? "放弃修改"}
                </button>
                <button type="button" class="b3-button b3-button--small b3-button--outline" disabled={busy} onclick={keepEditingFromGuard}>
                    {t.quickCardDirtyKeep ?? "继续编辑"}
                </button>
            </div>
        </div>
    {/if}
    <div class="b3-dialog__action lv-qc-actions">
        <span
            class="lv-qc-ready-hint"
            class:lv-qc-ready-hint--ok={isAllMandatorySatisfied}
            data-testid="quick-card-ready-hint"
        >
            {#if !deckReady}
                ⚠️ {t.quickCardMandatoryDeckMissing ?? "必须选择或新建卡组"}
            {:else if !stemReady}
                ⚠️ {t.quickCardMandatoryStemMissing ?? "必须填写题干内容"}
            {:else if !answerCheck.ready}
                ⚠️ {answerCheck.label}
            {:else}
                <LvIcon name="check" size={12} /> <span>{t.quickCardMandatoryReady ?? "要素齐全，可立即制卡"}</span>
            {/if}
        </span>
        {#if !embedded || lvLaunchpad.isMobileFrontend()}
            <button
                class="b3-button b3-button--cancel"
                disabled={busy}
                title={`${window.siyuan?.languages?.cancel ?? "取消"} (Esc)`}
                aria-keyshortcuts="Escape"
                onclick={requestClose}
            >
                {window.siyuan?.languages?.cancel ?? "取消"}
            </button>
        {/if}
        <button
            class="b3-button lv-btn-primary"
            disabled={!canSubmit}
            aria-keyshortcuts={isMac ? "Meta+Enter" : "Control+Enter"}
            title={lvLaunchpad.isMobileFrontend() ? t.quickCardCreate : `${t.quickCardCreate} (${isMac ? "⌘+Enter" : "Ctrl+Enter"})`}
            onclick={confirm}
        >
            {t.quickCardCreate} {#if !lvLaunchpad.isMobileFrontend()}<LvKbd k={isMac ? "⌘ ↵" : "Ctrl ↵"} />{/if}
        </button>
    </div>
</div>

<style>
    .lv-quickcard {
        width: 100%;
        flex: 1 1 auto;
        min-width: 0;
        min-height: 0;
        overflow-y: auto;
        overflow-x: hidden;
        padding: var(--lv-sp-4) var(--lv-sp-4) 0;
        container: lv-quickcard / inline-size;
        box-sizing: border-box;
    }
    :global(.lv-mobile-sheet-dialog) .lv-quickcard {
        height: 100%;
        display: flex;
        flex-direction: column;
        padding: var(--lv-sp-3) var(--lv-sp-3) 0;
    }
    .lv-qc-source {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: var(--lv-sp-2);
        padding: calc(var(--lv-space-unit) * 3) calc(var(--lv-space-unit) * 5);
        margin-bottom: var(--lv-sp-2);
        border-radius: var(--lv-r-m);
        background: color-mix(in srgb, var(--lv-primary-soft) 38%, var(--lv-color-surface));
        border: 1px solid var(--lv-primary-border);
        font-size: var(--lv-type-meta-size);
        min-width: 0;
    }
    .lv-qc-source-main {
        display: flex;
        align-items: flex-start;
        gap: calc(var(--lv-space-unit) * 3);
        min-width: 0;
        flex: 1 1 auto;
    }
    .lv-qc-source-icon {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        color: var(--lv-color-brand);
        flex-shrink: 0;
        margin-top: 2px;
    }
    .lv-qc-source-text {
        display: flex;
        flex-direction: column;
        gap: 1px;
        min-width: 0;
        flex: 1 1 auto;
    }
    .lv-qc-source-topline {
        display: flex;
        align-items: center;
        gap: 6px;
        min-width: 0;
    }
    .lv-qc-source-label {
        font-size: var(--lv-type-meta-size);
        color: var(--lv-color-text-muted);
        flex-shrink: 0;
    }
    .lv-qc-source-badge {
        display: inline-flex;
        align-items: center;
        padding: 1px 6px;
        border-radius: var(--lv-r-pill);
        border: 1px solid var(--lv-primary-border);
        background: var(--lv-primary-soft);
        color: var(--lv-color-brand);
        font-size: 12px;
        font-weight: var(--lv-fw-semibold);
        white-space: nowrap;

        &.is-current {
            color: var(--lv-color-success);
            border-color: color-mix(in srgb, var(--lv-color-success) 35%, transparent);
            background: color-mix(in srgb, var(--lv-color-success) 12%, transparent);
        }
    }
    .lv-qc-source-title {
        font-size: var(--lv-type-body-size);
        font-weight: var(--lv-fw-semibold);
        color: var(--lv-color-text);
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        min-width: 0;
    }
    .lv-qc-source-path {
        font-size: var(--lv-type-meta-size);
        color: var(--lv-color-text-muted);
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        min-width: 0;
    }
    .lv-qc-source-actions {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        flex-shrink: 0;
    }
    .lv-qc-source-btn {
        white-space: nowrap;
    }
    .lv-qc-source-clear,
    .lv-qc-source-search-close {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 28px;
        height: 28px;
        padding: 0;
        border-radius: var(--lv-r-circle);
        border: 1px solid var(--lv-border);
        background: transparent;
        color: var(--lv-color-text-muted);
        cursor: pointer;
        touch-action: manipulation;

        &:hover:not(:disabled) {
            color: var(--lv-color-danger);
            border-color: color-mix(in srgb, var(--lv-color-danger) 40%, transparent);
        }
        &:focus-visible {
            outline: none;
            box-shadow: var(--lv-focus-ring);
        }
    }
    .lv-qc-source-picker {
        margin: -4px 0 var(--lv-sp-2);
        padding: calc(var(--lv-space-unit) * 4) calc(var(--lv-space-unit) * 5);
        border: 1px solid var(--lv-border);
        border-radius: var(--lv-r-m);
        background: var(--lv-color-surface);
        box-shadow: var(--lv-shadow-2);
    }
    .lv-qc-source-search {
        display: flex;
        align-items: center;
        gap: 6px;
        color: var(--lv-color-text-muted);
    }
    .lv-qc-source-search-input {
        flex: 1 1 auto;
        min-width: 0;
        height: 32px;
    }
    .lv-qc-source-list {
        display: flex;
        flex-direction: column;
        gap: 2px;
        max-height: 224px;
        overflow-y: auto;
        overscroll-behavior: contain;
        margin-top: 6px;
        padding-right: 2px;
    }
    .lv-qc-source-row {
        display: flex;
        align-items: center;
        gap: 8px;
        width: 100%;
        min-width: 0;
        min-height: 40px;
        padding: 6px 8px;
        border: 1px solid transparent;
        border-radius: var(--lv-r-s);
        background: transparent;
        color: inherit;
        font: inherit;
        text-align: left;
        cursor: pointer;
        touch-action: manipulation;

        &:hover,
        &.is-active {
            background: var(--lv-primary-soft);
            border-color: var(--lv-primary-border);
        }
        &:focus-visible {
            outline: none;
            box-shadow: var(--lv-focus-ring);
        }
    }
    .lv-qc-source-row-main {
        display: flex;
        flex-direction: column;
        gap: 1px;
        min-width: 0;
        flex: 1 1 auto;
    }
    .lv-qc-source-row-title {
        font-size: var(--lv-type-control-size);
        font-weight: var(--lv-fw-semibold);
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }
    .lv-qc-source-row-path {
        font-size: var(--lv-type-meta-size);
        color: var(--lv-color-text-muted);
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }
    .lv-qc-source-row-badge {
        flex-shrink: 0;
        padding: 1px 6px;
        border-radius: var(--lv-r-pill);
        background: var(--lv-primary-soft);
        color: var(--lv-color-brand);
        font-size: 12px;
        font-weight: var(--lv-fw-semibold);
        white-space: nowrap;
    }
    .lv-qc-source-empty {
        display: flex;
        flex-direction: column;
        align-items: center;
        gap: 2px;
        padding: 16px 10px;
        color: var(--lv-color-text-muted);
        font-size: var(--lv-type-meta-size);
        text-align: center;
    }
    .lv-qc-source-foot {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: var(--lv-sp-2);
        margin-top: 6px;
        padding-top: 6px;
        border-top: 1px dashed color-mix(in srgb, var(--lv-color-text) 12%, transparent);
        color: var(--lv-color-text-muted);
        font-size: var(--lv-type-meta-size);
    }
    .lv-qc-source-kbd-hint {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }
    .lv-qc-source-clear-link {
        flex-shrink: 0;
        padding: 2px;
        border: none;
        background: transparent;
        color: var(--lv-color-brand);
        font-size: var(--lv-type-meta-size);
        cursor: pointer;
        touch-action: manipulation;

        &:hover {
            text-decoration: underline;
        }
        &:focus-visible {
            outline: none;
            box-shadow: var(--lv-focus-ring);
            border-radius: 4px;
        }
    }
    .lv-qc-doc-options {
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 6px var(--lv-sp-3);
        margin: -2px 0 var(--lv-sp-3);
        font-size: var(--lv-type-meta-size);
    }
    .lv-qc-doc-checkbox {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        cursor: pointer;
        user-select: none;

        &.is-disabled {
            opacity: 0.55;
            cursor: not-allowed;
        }
    }
    .lv-qc-source-hint {
        flex: 1 1 100%;
        font-size: var(--lv-type-meta-size);
        color: var(--lv-color-text-muted);
    }
    .lv-qc-source-hint--standalone {
        margin: -2px 0 var(--lv-sp-3);
    }
    .lv-qc-overload-tip {
        margin: var(--lv-sp-2) 0;
        padding: calc(var(--lv-space-unit) * 4) calc(var(--lv-space-unit) * 7);
        border-radius: var(--lv-r-m);
        background: var(--lv-warn-soft);
        border: 1px solid color-mix(in srgb, var(--lv-color-warning) 28%, transparent);
        color: var(--lv-color-on-warning-soft);
        font-size: var(--lv-type-control-size);
        line-height: var(--lv-lh-meta);
        max-width: 56em;
        text-wrap: pretty;
        display: flex;
        flex-direction: column;
        gap: var(--lv-sp-2);
    }
    .lv-qc-overload-badges {
        display: flex;
        flex-wrap: wrap;
        gap: 6px;
        margin-bottom: 4px;
    }
    .lv-qc-split-actions {
        display: flex;
        flex-wrap: wrap;
        gap: var(--lv-sp-2);
        align-items: center;
    }
    .lv-qc-split-list {
        margin: 4px 0 0;
        padding-left: 18px;
        display: flex;
        flex-direction: column;
        gap: 4px;
        font-size: var(--lv-type-meta-size);
    }
    .lv-qc-toolbar {
        display: flex;
        flex-wrap: wrap;
        align-items: flex-end;
        justify-content: space-between;
        gap: var(--lv-sp-3);
        margin-bottom: var(--lv-sp-4);
        padding-bottom: var(--lv-sp-3);
        border-bottom: 1px solid color-mix(in srgb, var(--lv-color-text) 8%, transparent);
    }
    .lv-qc-template {
        display: inline-flex;
        flex-wrap: wrap;
        max-width: 100%;
        padding: calc(var(--lv-space-unit) * 1 + var(--lv-space-hairline));
        border-radius: var(--lv-r-l, 12px);
        background: color-mix(in srgb, var(--lv-color-text) 6%, transparent);
        border: 1px solid var(--lv-border);
        gap: calc(var(--lv-space-unit) * 1 + var(--lv-space-hairline));
        box-sizing: border-box;
    }
    .lv-qc-template button {
        flex: none;
        white-space: nowrap;
        display: inline-flex;
        align-items: center;
        gap: calc(var(--lv-space-unit) * 3);
        min-height: 38px;
        padding: 0 calc(var(--lv-space-unit) * 8);
        border: none;
        border-radius: var(--lv-r-pill);
        background: transparent;
        color: var(--lv-color-text-muted);
        font-size: var(--lv-type-control-size);
        font-weight: var(--lv-fw-emphasis);
        cursor: pointer;
        touch-action: manipulation;
        user-select: none;
        -webkit-user-select: none;
        transition: transform var(--lv-dur-1) var(--lv-ease), background var(--lv-dur-1) var(--lv-ease), border-color var(--lv-dur-1) var(--lv-ease), box-shadow var(--lv-dur-1) var(--lv-ease), color var(--lv-dur-1) var(--lv-ease), opacity var(--lv-dur-1) var(--lv-ease);
    }
    .lv-qc-template button:hover:not(:disabled) {
        color: var(--lv-color-text);
        background: color-mix(in srgb, var(--lv-color-text) 4%, transparent);
    }
    .lv-qc-template button:focus-visible,
    .lv-qc-reveal:focus-visible,
    .lv-qc-toolbar :global(input:focus-visible),
    .lv-qc-toolbar :global(select:focus-visible),
    .lv-qc-editor :global(textarea:focus-visible) {
        outline: none;
        box-shadow: var(--lv-focus-ring);
        border-color: var(--lv-color-brand);
    }
    :global(.lv-drag-over) {
        border-color: var(--b3-theme-primary) !important;
        background: color-mix(in srgb, var(--b3-theme-primary) 8%, transparent) !important;
        box-shadow: 0 0 0 2px color-mix(in srgb, var(--b3-theme-primary) 30%, transparent) !important;
    }
    .lv-qc-template button:disabled { cursor: not-allowed; opacity: .55; }
    .lv-qc-template button.lv-qc-template-active {
        background: var(--lv-color-surface);
        color: var(--lv-color-brand);
        font-weight: var(--lv-fw-bold);
        box-shadow: 0 2px 8px color-mix(in srgb, black 6%, transparent), var(--lv-inset-shine);
    }
    .lv-qc-scroll-hint {
        display: none;
        align-items: center;
        gap: 4px;
        font-size: var(--lv-type-meta-size);
        color: var(--lv-color-text-muted);
        letter-spacing: 0.01em;
        user-select: none;
        -webkit-user-select: none;
    }
    .lv-qc-attr-subtypes {
        display: grid;
        grid-template-columns: repeat(3, minmax(0, 1fr));
        gap: var(--lv-sp-2);
        margin-bottom: var(--lv-sp-3);
    }
    .lv-qc-subtype-btn {
        display: flex;
        flex-direction: column;
        align-items: flex-start;
        gap: 2px;
        padding: 8px 10px;
        border-radius: var(--lv-r-m);
        border: 1px solid var(--lv-border);
        background: var(--lv-color-surface);
        color: var(--lv-color-text-muted);
        cursor: pointer;
        text-align: left;
        font-size: var(--lv-type-meta-size);
        transition: border-color var(--lv-dur-1) var(--lv-ease), background var(--lv-dur-1) var(--lv-ease), color var(--lv-dur-1) var(--lv-ease);
        strong { font-size: var(--lv-type-control-size); color: var(--lv-color-text); }
        span { font-size: var(--lv-type-meta-size); opacity: 0.85; }
        &:hover:not(:disabled) { border-color: var(--lv-primary-border); }
    }
    .lv-qc-subtype-btn.lv-qc-subtype-active {
        border-color: var(--lv-color-brand);
        background: color-mix(in srgb, var(--lv-primary-soft) 55%, var(--lv-color-surface));
        color: var(--lv-color-brand);
        strong { color: var(--lv-color-brand); }
    }
    @container lv-quickcard (max-width: 560px) {
        .lv-qc-attr-subtypes { grid-template-columns: 1fr; }
    }
    .lv-qc-content { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--lv-sp-4); align-items: start; }
    .lv-qc-editor { min-width: 0; }
    .lv-qc-deck { flex: 1 1 360px; max-width: 520px; min-width: min(320px, 100%); margin: 0; }
    .lv-qc-deck-inputs {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: var(--lv-sp-2);
        .lv-qc-deck-picker { flex: 1 1 180px; min-width: 0; }
        .lv-qc-new { flex: 1 1 160px; min-width: 0; margin: 0; }
        .lv-qc-deck-refresh { flex: 0 0 auto; margin-left: auto; }
    }
    .lv-qc-label-bar { display: flex; align-items: center; justify-content: space-between; gap: var(--lv-sp-2); min-height: 28px; }
    .lv-qc-label-bar > .lv-qc-label { margin-bottom: 0; }
    .lv-qc-editor > .lv-qc-field > .lv-qc-label-bar { min-height: 32px; }
    .lv-qc-editor > .lv-qc-field > .lv-qc-label-bar > .lv-qc-label { font-size: var(--lv-type-body-size); }
    .lv-qc-label-bar--wrap { flex-wrap: wrap; }
    .lv-qc-label--nowrap { white-space: nowrap; flex-shrink: 0; }
    .lv-qc-field-tools { display: inline-flex; gap: 6px; align-items: center; flex-wrap: wrap; max-width: 100%; }
    .lv-qc-count {
        margin-left: 6px;
        font-size: var(--lv-type-caption-size);
        font-weight: var(--lv-fw-normal);
        color: var(--lv-color-text-muted);
        font-variant-numeric: tabular-nums;
    }
    .lv-qc-count-warn { color: var(--lv-color-warning); font-weight: var(--lv-fw-semibold); }
    /* R59 选择/判断题表单样态 */
    .lv-qc-choice-modes {
        display: inline-flex;
        gap: calc(var(--lv-space-unit) * 1);
        margin-bottom: var(--lv-sp-3);
    }
    .lv-qc-options {
        display: flex;
        flex-direction: column;
        gap: var(--lv-sp-2);
        margin-bottom: var(--lv-sp-3);
    }
    .lv-qc-option-row {
        display: flex;
        align-items: center;
        gap: var(--lv-sp-2);
    }
    .lv-qc-option-key {
        display: grid;
        width: 28px;
        height: 28px;
        flex: none;
        place-items: center;
        border: 1px solid var(--lv-border);
        border-radius: var(--lv-r-circle);
        background: var(--lv-color-surface);
        color: var(--lv-color-text-muted);
        font-size: var(--lv-type-caption-size);
        font-weight: var(--lv-fw-bold);
        cursor: pointer;
        touch-action: manipulation;
        user-select: none;
        -webkit-user-select: none;
        transition: border-color var(--lv-dur-1) var(--lv-ease), background var(--lv-dur-1) var(--lv-ease), color var(--lv-dur-1) var(--lv-ease);
    }
    .lv-qc-option-key-on {
        border-color: var(--lv-color-brand);
        background: var(--lv-color-brand);
        color: var(--lv-color-on-brand);
    }
    .lv-qc-option-correct input { border-color: var(--lv-primary-border); }
    .lv-qc-judge-pick {
        display: flex;
        align-items: center;
        gap: var(--lv-sp-2);
        margin-bottom: var(--lv-sp-3);
    }
    .lv-qc-preview-options {
        display: flex;
        flex-direction: column;
        gap: calc(var(--lv-space-unit) * 1);
        margin-top: calc(var(--lv-space-unit) * 2);
    }
    .lv-qc-preview-option {
        padding: calc(var(--lv-space-unit) * 1) calc(var(--lv-space-unit) * 3);
        border: 1px solid var(--lv-border);
        border-radius: var(--lv-r-s);
        font-size: var(--lv-type-control-size);
    }
    .lv-qc-preview-option-correct {
        border-color: var(--lv-color-brand);
        background: var(--lv-primary-soft);
        color: var(--lv-color-brand);
        font-weight: var(--lv-fw-semibold);
    }
    /* R53：表单控件撑满面板宽度（宿主 .b3-text-field 默认定宽） */
    .lv-quickcard :global(.b3-text-field),
    .lv-quickcard :global(.b3-select) {
        width: 100%;
        touch-action: manipulation;
        transition: border-color var(--lv-dur-1) var(--lv-ease), box-shadow var(--lv-dur-1) var(--lv-ease);
    }
    .lv-quickcard .lv-qc-field { margin-bottom: var(--lv-sp-3); }
    .lv-qc-bidi-toggle {
        display: inline-flex;
        align-items: center;
        gap: var(--lv-sp-2);
        font-size: var(--lv-type-control-size);
        color: var(--lv-color-text-muted);
        cursor: pointer;
        margin-bottom: var(--lv-sp-2);
        user-select: none;
        &:hover { color: var(--lv-color-text); }
    }
    .lv-quickcard .lv-qc-label {
        font-size: var(--lv-type-control-size);
        font-weight: var(--lv-fw-semibold);
        color: var(--lv-color-text-muted);
        margin-bottom: var(--lv-sp-1);
    }
    .lv-quickcard .lv-qc-new { margin-top: 0; }
    .lv-quickcard .lv-qc-deck-hint { margin-top: var(--lv-sp-1); }
    .lv-qc-deck-error { display: flex; align-items: center; gap: var(--lv-sp-2); margin-top: var(--lv-sp-1); color: var(--lv-color-danger); font-size: 12px; overflow-wrap: anywhere; }
    .lv-quickcard .lv-qc-help { margin-top: calc(var(--lv-space-unit) * 2 + var(--lv-space-hairline)); }
    .lv-qc-guidance {
        margin: 0;
        color: var(--lv-color-text-muted);
        font-size: var(--lv-type-control-size);
        line-height: var(--lv-lh-reading, 1.65);
        max-width: 48em;
        text-wrap: pretty;
    }
    .lv-qc-preview { display: flex; min-width: 0; flex-direction: column; gap: 6px; margin: 0; }
    .lv-qc-preview-heading { display: flex; justify-content: space-between; align-items: center; min-height: 32px; gap: calc(var(--lv-space-unit) * 4); font-size: var(--lv-type-body-size); font-weight: var(--lv-fw-semibold); }
    .lv-qc-preview-tags { display: inline-flex; align-items: center; gap: var(--lv-sp-2); }
    .lv-qc-preview-sub { margin-bottom: calc(var(--lv-space-unit) * 1); color: var(--lv-color-text-muted); font-size: var(--lv-type-meta-size); }
    .lv-qc-reveal {
        border-radius: var(--lv-r-pill);
        padding: calc(var(--lv-space-unit) * 2) calc(var(--lv-space-unit) * 6);
        font-size: var(--lv-type-control-size);
        display: inline-flex;
        align-items: center;
        gap: calc(var(--lv-space-unit) * 2 + var(--lv-space-hairline));
    }
    .lv-qc-preview-face {
        min-width: 0;
        min-height: 258px;
        padding: calc(var(--lv-space-unit) * 12);
        border: 1px solid var(--lv-border);
        border-radius: var(--lv-r-dialog);
        background: var(--lv-color-surface);
        box-shadow: var(--lv-shadow-1), var(--lv-inset-shine);
        cursor: pointer;
        user-select: none;
        -webkit-user-select: none;
        transition: border-color var(--lv-dur-1) var(--lv-ease), box-shadow var(--lv-dur-2) var(--lv-ease);

        &:hover { border-color: var(--lv-primary-border); box-shadow: var(--lv-shadow-2), var(--lv-inset-shine); }
        &:focus-visible { outline: none; box-shadow: var(--lv-focus-ring); border-color: var(--lv-color-brand); }
        display: flex;
        flex-direction: column;
        justify-content: center;
        transition: box-shadow var(--lv-dur-2) var(--lv-ease), border-color var(--lv-dur-2) var(--lv-ease);
    }
    .lv-qc-preview-label {
        display: inline-flex;
        align-items: center;
        gap: calc(var(--lv-space-unit) * 2);
        padding: calc(var(--lv-space-unit) * 1) calc(var(--lv-space-unit) * 4);
        border-radius: var(--lv-r-pill);
        background: var(--lv-primary-soft);
        color: var(--lv-color-brand);
        font-size: var(--lv-type-meta-size);
        font-weight: var(--lv-fw-semibold);
        width: fit-content;
    }
    .lv-qc-preview-face p { margin: calc(var(--lv-space-unit) * 8) 0 0; font-size: 18px; line-height: var(--lv-lh-loose); white-space: pre-wrap; overflow-wrap: anywhere; max-width: 48em; text-wrap: pretty; }
    .lv-qc-preview-face .lv-qc-formula-preview { white-space: normal; }
    .lv-qc-formula-note {
        display: inline-block;
        margin-top: calc(var(--lv-space-unit) * 3);
        font-size: var(--lv-type-meta-size);
        color: var(--lv-color-text-muted);
    }
    .lv-qc-preview-face :global(.katex-display) {
        margin: calc(var(--lv-space-unit) * 3) 0;
        overflow-x: auto;
        overflow-y: hidden;
    }
    .lv-qc-preview-answer { margin-top: calc(var(--lv-space-unit) * 9); padding-top: 16px; border-top: 1px solid color-mix(in srgb, var(--lv-color-text) 8%, transparent); }
    .lv-qc-preview-answer p { margin-top: calc(var(--lv-space-unit) * 4); }
    .lv-qc-mask {
        display: inline-block;
        margin-left: calc(var(--lv-space-unit) * 2);
        padding: var(--lv-space-hairline) calc(var(--lv-space-unit) * 3);
        border-radius: var(--lv-r-tag);
        background: var(--lv-primary-soft);
        color: var(--lv-color-brand);
        font-size: var(--lv-type-meta-size);
        font-weight: var(--lv-fw-emphasis);
        border: 1px dashed var(--lv-primary-border);
    }
    .lv-qc-placeholder { color: var(--lv-color-text-muted); opacity: .65; }
    .lv-qc-reveal { align-self: flex-start; min-height: 44px; }
    .lv-qc-guidance {
        margin: 0;
        display: flex;
        flex-direction: column;
        gap: 2px;
    }
    .lv-qc-guidance-main { margin: 0; color: var(--lv-color-text-muted); font-size: var(--lv-type-meta-size); }
    .lv-qc-guidance-extra {
        margin: 0;
        color: var(--lv-color-text-muted);
        font-size: var(--lv-type-caption-size);
        opacity: 0.85;
    }
    .lv-qc-success {
        display: flex;
        align-items: center;
        gap: 8px;
        flex-wrap: wrap;
        margin: var(--lv-sp-2) 0;
        padding: 10px 14px;
        border-radius: var(--lv-r-m);
        background: color-mix(in srgb, var(--lv-color-success) 8%, var(--lv-color-surface));
        border: 1px solid color-mix(in srgb, var(--lv-color-success) 26%, transparent);
        color: var(--lv-color-success);
        font-size: var(--lv-type-control-size);
        font-weight: var(--lv-fw-medium);
        max-width: 100%;
        box-sizing: border-box;
        /* Mobile Spec v1：制卡成功 inline 微动效（随 {#key} 重放） */
        animation: lvQcSuccessPop 0.26s var(--lv-ease, ease) both;
    }
    @keyframes lvQcSuccessPop {
        from { opacity: 0; transform: translateY(3px) scale(0.98); }
        to { opacity: 1; transform: translateY(0) scale(1); }
    }
    @media (prefers-reduced-motion: reduce) {
        .lv-qc-success { animation: none; }
    }
    .lv-qc-success-text { color: var(--lv-color-success); }
    .lv-qc-success-hint {
        margin-left: auto;
        color: var(--lv-color-text-muted);
        font-size: var(--lv-type-meta-size);
        font-weight: var(--lv-fw-normal);
    }
    @container lv-quickcard (min-width: 781px) {
        .lv-qc-content { grid-template-columns: minmax(0, 1fr) minmax(300px, .88fr); gap: 20px; }
        .lv-qc-preview { position: sticky; top: var(--lv-sp-4); }
    }
    @media (max-width: 780px) {
        .lv-quickcard {
            padding: 8px 10px 0;
        }
        .lv-qc-toolbar {
            flex-direction: column;
            align-items: stretch;
            gap: 6px;
            margin-bottom: 6px;
            padding-bottom: 6px;
        }
        .lv-qc-template {
            display: flex;
            max-width: 100%;
            overflow-x: auto;
            scrollbar-width: none;
            flex-wrap: nowrap;
            -webkit-overflow-scrolling: touch;
            padding: 2px 20px 2px 2px;
            gap: 3px;
            -webkit-mask-image: linear-gradient(to right, #000 calc(100% - 22px), transparent 100%);
            mask-image: linear-gradient(to right, #000 calc(100% - 22px), transparent 100%);
            &::-webkit-scrollbar { display: none; }
            button {
                flex: none;
                white-space: nowrap;
                padding: 0 10px;
                min-height: 32px;
                font-size: 12.5px;
            }
        }
        .lv-qc-scroll-hint { display: flex; }
        .lv-qc-deck { flex: 0 0 auto; width: 100%; max-width: none; margin: 0; }
        .lv-qc-label-bar {
            margin-bottom: 2px;
            .lv-qc-label { font-size: 12px; margin-bottom: 0; }
        }
        .lv-qc-source {
            padding: 6px 8px;
            margin-bottom: 6px;
            align-items: flex-start;
            gap: 4px;
        }
        .lv-qc-source-title {
            font-size: 12px;
        }
        .lv-qc-source-path {
            font-size: var(--lv-type-meta-size);
        }
        .lv-qc-source-picker {
            padding: 6px;
        }
        .lv-qc-source-list {
            max-height: 180px;
        }
        .lv-qc-source-row {
            min-height: 44px;
        }
        .lv-qc-source-search-close,
        .lv-qc-source-clear {
            width: 32px;
            height: 32px;
        }
        .lv-qc-symbol-dock {
            padding: 2px 6px;
            margin-bottom: 4px;
            .lv-qc-symbol-tab-btn { min-height: 26px; padding: 2px 6px; font-size: var(--lv-type-meta-size); }
            .lv-chip-tool { min-height: 26px; padding: 2px 6px; font-size: var(--lv-type-meta-size); }
        }
        .lv-qc-editor textarea.b3-text-field {
            min-height: 80px;
            font-size: 15px;
            line-height: 1.45;
        }
        .lv-qc-field { margin-bottom: 8px; }
        .lv-qc-guidance { font-size: var(--lv-type-meta-size); margin-top: 4px; }
        .lv-qc-preview { margin-top: 4px; }
        .lv-qc-preview-sub { display: none; }
        .lv-qc-preview-face {
            min-height: 88px;
            padding: 10px 12px;
            p { margin-top: 6px; font-size: 14.5px; line-height: 1.45; }
        }
        .lv-qc-actions {
            position: sticky;
            bottom: 0;
            z-index: var(--lv-z-card-control);
            margin-top: auto;
            flex-wrap: wrap;
            justify-content: stretch;
            background: var(--lv-color-surface);
            border-top: 1px solid var(--lv-border);
            padding: var(--lv-sp-2) 0 max(var(--lv-sp-2), env(safe-area-inset-bottom));
        }
        .lv-qc-ready-hint {
            width: 100%;
            font-size: var(--lv-type-meta-size);
        }
        .lv-qc-actions .b3-button--cancel {
            min-height: 40px;
            min-width: 60px;
            font-size: 13.5px;
        }
        .lv-qc-actions .lv-btn-primary {
            flex: 1;
            min-height: 40px;
            font-size: 14px;
        }
    }
    @container lv-quickcard (max-width: 780px) {
        .lv-quickcard {
            padding: 8px 10px 0;
        }
        .lv-qc-toolbar {
            flex-direction: column;
            align-items: stretch;
            gap: 6px;
            margin-bottom: 6px;
            padding-bottom: 6px;
        }
        .lv-qc-template {
            display: flex;
            max-width: 100%;
            overflow-x: auto;
            scrollbar-width: none;
            flex-wrap: nowrap;
            -webkit-overflow-scrolling: touch;
            padding: 2px 20px 2px 2px;
            gap: 3px;
            -webkit-mask-image: linear-gradient(to right, #000 calc(100% - 22px), transparent 100%);
            mask-image: linear-gradient(to right, #000 calc(100% - 22px), transparent 100%);
            &::-webkit-scrollbar { display: none; }
            button {
                flex: none;
                white-space: nowrap;
                padding: 0 10px;
                min-height: 32px;
                font-size: 12.5px;
            }
        }
        .lv-qc-scroll-hint { display: flex; }
        .lv-qc-deck { flex: 0 0 auto; width: 100%; max-width: none; margin: 0; }
        .lv-qc-label-bar {
            margin-bottom: 2px;
            .lv-qc-label { font-size: 12px; margin-bottom: 0; }
        }
        .lv-qc-source {
            padding: 6px 8px;
            margin-bottom: 6px;
            align-items: flex-start;
            gap: 4px;
        }
        .lv-qc-source-title {
            font-size: 12px;
        }
        .lv-qc-source-path {
            font-size: var(--lv-type-meta-size);
        }
        .lv-qc-source-picker {
            padding: 6px;
        }
        .lv-qc-source-list {
            max-height: 180px;
        }
        .lv-qc-source-row {
            min-height: 44px;
        }
        .lv-qc-source-search-close,
        .lv-qc-source-clear {
            width: 32px;
            height: 32px;
        }
        .lv-qc-symbol-dock {
            padding: 2px 6px;
            margin-bottom: 4px;
            .lv-qc-symbol-tab-btn { min-height: 26px; padding: 2px 6px; font-size: var(--lv-type-meta-size); }
            .lv-chip-tool { min-height: 26px; padding: 2px 6px; font-size: var(--lv-type-meta-size); }
        }
        .lv-qc-editor textarea.b3-text-field {
            min-height: 80px;
            font-size: 15px;
            line-height: 1.45;
        }
        .lv-qc-field { margin-bottom: 8px; }
        .lv-qc-guidance { font-size: var(--lv-type-meta-size); margin-top: 4px; }
        .lv-qc-preview { margin-top: 4px; }
        .lv-qc-preview-sub { display: none; }
        .lv-qc-preview-face {
            min-height: 88px;
            padding: 10px 12px;
            p { margin-top: 6px; font-size: 14.5px; line-height: 1.45; }
        }
        .lv-qc-actions {
            position: sticky;
            bottom: 0;
            z-index: var(--lv-z-card-control);
            margin-top: auto;
            flex-wrap: wrap;
            justify-content: stretch;
            background: var(--lv-color-surface);
            border-top: 1px solid var(--lv-border);
            padding: var(--lv-sp-2) 0 max(var(--lv-sp-2), env(safe-area-inset-bottom));
        }
        .lv-qc-ready-hint {
            width: 100%;
            font-size: var(--lv-type-meta-size);
        }
        .lv-qc-actions .b3-button--cancel {
            min-height: 40px;
            min-width: 60px;
            font-size: 13.5px;
        }
        .lv-qc-actions .lv-btn-primary {
            flex: 1;
            min-height: 40px;
            font-size: 14px;
        }
    }
    @container lv-quickcard (min-width: 481px) and (max-width: 780px) {
        .lv-qc-template {
            display: flex;
            flex-wrap: wrap;
            overflow-x: visible;
            padding: 3px;
            gap: 4px;
            border-radius: var(--lv-r-l, 12px);
            -webkit-mask-image: none;
            mask-image: none;
            button {
                padding: 0 10px;
                min-height: 32px;
                font-size: 12.5px;
            }
        }
        .lv-qc-scroll-hint { display: none; }
    }
    @container lv-quickcard (max-width: 480px) {
        .lv-qc-preview-heading { flex-direction: column; gap: 3px; }
        .lv-qc-preview-face { padding: 10px 12px; }
        .lv-qc-deck-inputs .lv-qc-deck-picker { flex: 1 1 100%; }
    }
    .lv-quickcard .lv-qc-error {
        color: var(--lv-color-danger);
        margin-bottom: var(--lv-sp-2);
        max-width: 48em;
        text-wrap: pretty;
        line-height: var(--lv-lh-reading, 1.65);
    }
    .lv-quickcard .b3-button {
        touch-action: manipulation;
        user-select: none;
        -webkit-user-select: none;
        &:focus-visible {
            outline: none;
            box-shadow: var(--lv-focus-ring);
        }
    }
    .lv-quickcard .lv-qc-actions {
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        justify-content: flex-end;
        gap: var(--lv-sp-2);
        /* sticky 底栏必须自带不透明底层与分隔线，否则滚动时预览内容会穿透。 */
        background: var(--lv-color-surface, var(--b3-theme-surface));
        border-top: 1px solid var(--lv-border, var(--b3-border-color));
        padding-top: var(--lv-sp-2);
        padding-bottom: max(var(--lv-sp-2), env(safe-area-inset-bottom));
    }
    /* Hub 内嵌：页面滚动容器是 .lv-hub-studio-panel。收掉 quickcard 自身的 overflow，
       让制卡底栏相对面板吸底；1440×960 首屏无需先滚到页尾。 */
    :global(.lv-hub-studio-panel) .lv-quickcard {
        overflow: visible;
    }
    :global(.lv-hub-studio-panel) .lv-qc-actions {
        position: sticky;
        bottom: 0;
        z-index: var(--lv-z-card-control, 1);
    }
    .lv-qc-ready-hint {
        margin-right: auto;
        display: inline-flex;
        align-items: center;
        gap: 4px;
        font-size: var(--lv-type-meta-size);
        color: var(--lv-color-text-muted);
    }
    .lv-qc-ready-hint--ok {
        color: var(--lv-color-success);
        font-weight: var(--lv-fw-medium);
    }
    .lv-quickcard .lv-qc-actions :global(.lv-kbd2) {
        margin-left: calc(var(--lv-space-unit) * 3);
        /* 宿主 b3-typography kbd 是白底——主按钮内回到透明 + on-primary 描边 */
        background: transparent;
        color: var(--lv-color-on-brand);
        border-color: color-mix(in srgb, var(--lv-color-on-brand) 40%, transparent);
        opacity: 0.9;
    }
    .lv-quickcard .b3-dialog__action { justify-content: flex-end; }
    .lv-qc-smart-paste-card {
        margin-bottom: var(--lv-sp-3);
        padding: 12px 14px;
        background: color-mix(in srgb, var(--lv-primary-soft) 30%, var(--lv-color-surface));
        border: 1px solid var(--lv-primary-border);
        border-radius: var(--lv-r-m);
        box-shadow: var(--lv-shadow-1);
    }
    .lv-qc-smart-paste-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        margin-bottom: 6px;
    }
    .lv-qc-smart-paste-title {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        color: var(--lv-color-brand);
        font-size: var(--lv-type-control-size);
    }
    .lv-qc-smart-paste-input {
        margin-bottom: 8px;
        resize: vertical;
    }
    .lv-qc-smart-paste-foot {
        display: flex;
        align-items: center;
        gap: 10px;
    }
    .lv-qc-symbol-dock {
        margin-bottom: 6px;
        padding: 4px 8px;
        background: var(--lv-color-surface);
        border: 1px solid var(--lv-border);
        border-radius: var(--lv-r-s);
        display: flex;
        align-items: center;
        gap: 8px;
        overflow-x: auto;
    }
    .lv-qc-symbol-tabs {
        display: inline-flex;
        gap: 2px;
        border-right: 1px solid var(--lv-border);
        padding-right: 6px;
        flex-shrink: 0;
    }
    .lv-qc-symbol-tab-btn {
        min-height: 28px;
        padding: 4px 8px;
        font-size: 12px;
        border: none;
        background: transparent;
        color: var(--lv-color-text-muted);
        border-radius: 6px;
        cursor: pointer;
        touch-action: manipulation;
        transition: background 0.15s ease, color 0.15s ease;
    }
    .lv-qc-symbol-tab-active {
        background: var(--lv-primary-soft);
        color: var(--lv-color-brand);
        font-weight: var(--lv-fw-bold);
    }
    .lv-qc-symbol-chips {
        display: inline-flex;
        gap: 6px;
        align-items: center;
        flex-wrap: nowrap;
        overflow-x: auto;
    }
    .lv-chip-tool {
        min-height: 28px;
        padding: 2px 8px;
        font-size: 12px;
        border: 1px solid var(--lv-border);
        background: var(--lv-color-surface);
        color: var(--lv-color-text);
        border-radius: 6px;
        cursor: pointer;
        touch-action: manipulation;
        flex-shrink: 0;
        transition: border-color 0.15s ease, background 0.15s ease;
        @media (max-width: 640px) {
            min-height: 38px;
            padding: 4px 10px;
            font-size: 13px;
        }
        &:hover {
            border-color: var(--lv-color-brand);
            color: var(--lv-color-brand);
        }
    }
    .lv-qc-split-prompt {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        margin-top: 6px;
        padding: 6px 10px;
        background: color-mix(in srgb, var(--lv-primary-soft) 25%, var(--lv-color-surface));
        border: 1px dashed var(--lv-primary-border);
        border-radius: var(--lv-r-s);
    }
    .lv-qc-split-prompt-text {
        font-size: 12px;
        color: var(--lv-color-text);
        display: inline-flex;
        align-items: center;
        gap: 4px;
    }
    /* 闪卡-22：制卡工作台 390 粗指针下全部可点控件 ≥44×44 命中区；
       桌面细指针（1440）不命中本块，紧凑基线不撑大。 */
    @media (max-width: 680px), (pointer: coarse) {
        .lv-quickcard {
            .b3-button,
            button {
                min-height: 44px !important;
                min-width: 44px !important;
            }
            .lv-qc-template button {
                min-height: 44px;
                padding: 0 12px;
            }
            .lv-qc-new,
            input.b3-text-field {
                min-height: 44px;
            }
            .lv-qc-source-search-close,
            .lv-qc-source-clear {
                width: 44px;
                height: 44px;
                min-width: 44px;
                min-height: 44px;
            }
            .lv-qc-source-clear-link {
                min-height: 44px;
                min-width: 44px;
                padding: 0 8px;
            }
            /* topic#203（孙堃 msg#23143）：符号页签与次级工具胶囊视觉 32px，借透明 ::after 保 44px 纵向热区 */
            .lv-qc-symbol-tab-btn,
            .lv-chip-tool {
                position: relative;
                min-height: 32px;
                min-width: 36px;
                padding: 4px 10px;

                &::after {
                    content: "";
                    position: absolute;
                    top: 50%;
                    left: 0;
                    right: 0;
                    height: 44px;
                    transform: translateY(-50%);
                }
            }
            .lv-qc-subtype-btn {
                min-height: 44px;
            }
            .lv-qc-doc-checkbox,
            .lv-qc-bidi-toggle {
                min-height: 44px;
                align-items: center;
            }
            .lv-qc-doc-checkbox .lv-check,
            .lv-qc-bidi-toggle .lv-check {
                appearance: none;
                -webkit-appearance: none;
                position: relative;
                width: 44px;
                height: 44px;
                min-width: 44px;
                min-height: 44px;
                margin: -14px -14px -14px -14px;
                border: 0;
                background: transparent;
                cursor: pointer;
                flex: none;
            }
            .lv-qc-doc-checkbox .lv-check::after,
            .lv-qc-bidi-toggle .lv-check::after {
                content: "";
                position: absolute;
                left: 15px;
                top: 15px;
                width: 14px;
                height: 14px;
                box-sizing: border-box;
                border: 1.5px solid var(--lv-border-strong, var(--b3-border-color, #94a3b8));
                border-radius: 4px;
                background: var(--lv-color-surface, var(--b3-theme-surface, #fff));
            }
            .lv-qc-doc-checkbox .lv-check:checked::after,
            .lv-qc-bidi-toggle .lv-check:checked::after {
                border-color: var(--lv-color-brand, var(--b3-theme-primary, #6366f1));
                background: var(--lv-color-brand, var(--b3-theme-primary, #6366f1));
            }
            .lv-qc-doc-checkbox .lv-check:checked::before,
            .lv-qc-bidi-toggle .lv-check:checked::before {
                content: "";
                position: absolute;
                left: 19px;
                top: 17px;
                width: 7px;
                height: 11px;
                border-right: 2px solid var(--lv-color-on-brand, #fff);
                border-bottom: 2px solid var(--lv-color-on-brand, #fff);
                transform: rotate(40deg);
                z-index: 1;
            }
            .lv-qc-actions .b3-button {
                min-height: 44px !important;
                min-width: 44px !important;
            }
            .lv-qc-actions .b3-button--cancel {
                min-width: 60px !important;
            }
        }
    }
</style>
