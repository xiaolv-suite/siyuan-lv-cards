<script lang="ts">
    import { onMount } from "svelte";
    import { trapFocus } from "@/libs/focus-trap";
    import { listV2CardTags, previewSmartDeckDualTrack, type V2NativeTag } from "@/api/v2-adapter";
    import type { FlashcardV2State } from "@/api/v2-contract";
    import {
        SMART_DECK_MAX_RULES,
        createEmptySmartDeck,
        createSmartDeckTemplate,
        normalizeSmartDecks,
        normalizeSmartDeck,
        parseSmartDeckNativeQueryText,
        smartDeckHasFilter,
        validateSmartDeckForSave,
        type SmartDeckCondition,
        type SmartDeckOrder,
        type SmartDeckPriority,
        type SmartDeckReviewState,
        type SmartDeckRule,
        type SmartDeckTemplateKind,
    } from "@/core/smart-deck";
    import LvIcon from "./kit/LvIcon.svelte";

    interface Props {
        t: Record<string, any>;
        v2State: FlashcardV2State | null;
        reviewEngine: string;
        decks: readonly { id: string; name: string }[];
        rules: readonly SmartDeckRule[];
        deckParentMap?: Record<string, string>;
        onSave: (rules: SmartDeckRule[]) => Promise<void> | void;
        onStart: (rule: SmartDeckRule) => void;
        onClose: () => void;
    }

    let { t, v2State, reviewEngine, decks, rules, deckParentMap = {}, onSave, onStart, onClose }: Props = $props();

    const tx = $derived.by(() => (key: string, fallback: string, params?: Record<string, string | number>): string => {
        let cur: any = t;
        for (const part of String(key || "").split(".")) cur = cur && typeof cur === "object" ? cur[part] : undefined;
        let value = typeof cur === "string" && cur ? cur : fallback;
        if (params) for (const [name, val] of Object.entries(params)) value = value.replace(new RegExp(`\\$\\{${name}\\}|\\{${name}\\}`, "g"), String(val));
        return value;
    });

    const available = $derived(v2State === "Active" && reviewEngine !== "native");
    const unavailableText = $derived.by(() => {
        if (reviewEngine === "native") return tx("c1254_cards_0004", "当前为思源原生复习引擎，请切换为小驴沉浸工作台后使用智能牌组");
        return tx("c1254_cards_0003", "智能牌组需要思源 3.9+ 闪卡 V2 引擎");
    });

    let nativeQueryText = $state("");
    let nativeQueryError = $state("");
    let view = $state<"list" | "edit">("list");
    let draft = $state<SmartDeckRule | null>(null);
    let editingExisting = $state(false);
    let formError = $state<"" | "nameRequired" | "ruleRequired">("");
    let saveError = $state("");
    let listError = $state("");
    let saving = $state(false);
    let confirmDeleteId = $state("");
    let tags = $state<V2NativeTag[]>([]);
    let tagsLoading = $state(false);
    let tagsError = $state("");
    let preview = $state<{ ruleId: string; eligibleCount: number; matchedTotal: number; conflictCount: number; notDueCount: number; sessionCardIDs: string[]; loading: boolean; error: string } | null>(null);
    let listCounts = $state<Record<string, { loading: boolean; eligible?: number; matched?: number; conflict?: number; error?: string }>>({});
    let countsGeneration = 0;
    let previewSeq = 0;
    let backdropPointerDown = $state(false);

    const conditionTypes: Array<{ type: SmartDeckCondition["type"]; labelKey: string; fallback: string }> = [
        { type: "overdueDays", labelKey: "c1254_cards_0024", fallback: "逾期天数" },
        { type: "reviewState", labelKey: "c1254_cards_0025", fallback: "卡片状态" },
        { type: "lapses", labelKey: "c1254_cards_0026", fallback: "遗忘次数" },
        { type: "leech", labelKey: "c1254_cards_0027", fallback: "水蛭卡" },
        { type: "tags", labelKey: "c1254_cards_0028", fallback: "标签" },
        { type: "priority", labelKey: "c1254_cards_0029", fallback: "优先级" },
    ];
    const reviewStates: Array<{ value: SmartDeckReviewState; labelKey: string; fallback: string }> = [
        { value: "new", labelKey: "c1254_cards_0049", fallback: "新卡" },
        { value: "learning", labelKey: "c1254_cards_0050", fallback: "学习中" },
        { value: "review", labelKey: "c1254_cards_0051", fallback: "复习中" },
        { value: "relearning", labelKey: "c1254_cards_0052", fallback: "重学" },
    ];
    const priorities: Array<{ value: SmartDeckPriority; labelKey: string; fallback: string }> = [
        { value: "exam", labelKey: "c1254_cards_0044", fallback: "考试" },
        { value: "high", labelKey: "c1254_cards_0045", fallback: "高" },
        { value: "normal", labelKey: "c1254_cards_0046", fallback: "普通" },
        { value: "low", labelKey: "c1254_cards_0047", fallback: "低" },
        { value: "unset", labelKey: "c1254_cards_0048", fallback: "未设置" },
    ];
    const templateMeta: Array<{ kind: SmartDeckTemplateKind; labelKey: string; fallback: string; descKey: string; descFallback: string }> = [
        { kind: "lapses", labelKey: "c1254_cards_0076", fallback: "错题重练", descKey: "c1254_cards_0079", descFallback: "遗忘次数 ≥ 2 次，上限 30 张" },
        { kind: "overdue", labelKey: "c1254_cards_0077", fallback: "逾期总攻", descKey: "c1254_cards_0080", descFallback: "逾期 ≥ 7 天，上限 50 张" },
        { kind: "reviewState", labelKey: "c1254_cards_0078", fallback: "巩固复习", descKey: "c1254_cards_0081", descFallback: "复习中/重学，上限 30 张" },
    ];
    const orderOptions: Array<{ value: SmartDeckOrder; labelKey: string; fallback: string }> = [
        { value: "dueAsc", labelKey: "c1254_cards_0054", fallback: "最逾期优先" },
        { value: "dueDesc", labelKey: "c1254_cards_0055", fallback: "最近到期优先" },
        { value: "random", labelKey: "c1254_cards_0056", fallback: "随机顺序" },
    ];

    function cloneRule(rule: SmartDeckRule): SmartDeckRule {
        return JSON.parse(JSON.stringify(rule)) as SmartDeckRule;
    }

    async function loadTags(): Promise<void> {
        if (!available) return;
        tagsLoading = true;
        tagsError = "";
        try {
            tags = await listV2CardTags(v2State);
        } catch (error: any) {
            tagsError = String(error?.message ?? error);
        } finally {
            tagsLoading = false;
        }
    }

    async function refreshListCounts(list: readonly SmartDeckRule[]): Promise<void> {
        const generation = ++countsGeneration;
        if (!available) {
            listCounts = {};
            return;
        }
        const next: Record<string, { loading: boolean; eligible?: number; matched?: number; conflict?: number; error?: string }> = {};
        for (const rule of list) next[rule.id] = { loading: true };
        listCounts = next;
        await Promise.all(list.map(async (rule) => {
            try {
                const result = await previewSmartDeckDualTrack({
                    v2State,
                    rule,
                    now: Date.now(),
                    deckParentMap,
                    latestKey: `smart-deck-list:${rule.id}`,
                });
                if (generation !== countsGeneration) return;
                listCounts = {
                    ...listCounts,
                    [rule.id]: result
                        ? { loading: false, eligible: result.eligibleCount, matched: result.matchedTotal, conflict: result.conflictCount }
                        : { loading: false, error: tx("c1254_cards_0105", "暂不可预览") },
                };
            } catch (error: any) {
                if (generation !== countsGeneration) return;
                listCounts = { ...listCounts, [rule.id]: { loading: false, error: String(error?.message ?? error) } };
            }
        }));
    }

    onMount(() => {
        void loadTags();
        void refreshListCounts(rules);
    });

    function startNew(): void {
        draft = createEmptySmartDeck(Date.now());
        editingExisting = false;
        formError = "";
        saveError = "";
        nativeQueryText = "";
        nativeQueryError = "";
        preview = null;
        view = "edit";
    }

    function startTemplate(kind: SmartDeckTemplateKind): void {
        draft = createSmartDeckTemplate(kind, Date.now());
        editingExisting = false;
        formError = "";
        saveError = "";
        nativeQueryText = "";
        nativeQueryError = "";
        preview = null;
        view = "edit";
    }

    function startEdit(rule: SmartDeckRule): void {
        draft = cloneRule(rule);
        editingExisting = true;
        formError = "";
        saveError = "";
        nativeQueryText = rule.query ? JSON.stringify(rule.query, null, 2) : "";
        nativeQueryError = "";
        preview = null;
        view = "edit";
    }

    function backToList(): void {
        view = "list";
        draft = null;
        preview = null;
        formError = "";
        saveError = "";
        nativeQueryText = "";
        nativeQueryError = "";
        confirmDeleteId = "";
    }

    /** 高级：原生思源 3.9 Flashcard QueryAST(v1) 检索表达式输入；空文本表示不使用。 */
    function applyNativeQueryText(text: string): void {
        nativeQueryText = text;
        if (!draft) return;
        const trimmed = text.trim();
        if (!trimmed) {
            delete draft.query;
            nativeQueryError = "";
            return;
        }
        const parsed = parseSmartDeckNativeQueryText(trimmed);
        if ("query" in parsed) {
            draft.query = parsed.query;
            nativeQueryError = "";
        } else {
            delete draft.query;
            nativeQueryError = parsed.error;
        }
    }

    function retryPreview(): void {
        if (!draft) return;
        const seq = ++previewSeq;
        void runPreview(JSON.parse(JSON.stringify(draft)) as SmartDeckRule, seq);
    }

    function addCondition(type: SmartDeckCondition["type"]): void {
        if (!draft) return;
        switch (type) {
            case "overdueDays":
                draft.conditions.push({ type: "overdueDays", op: "gte", value: 7 });
                break;
            case "reviewState":
                draft.conditions.push({ type: "reviewState", in: ["review", "relearning"] });
                break;
            case "lapses":
                draft.conditions.push({ type: "lapses", op: "gte", value: 2 });
                break;
            case "leech":
                draft.conditions.push({ type: "leech", value: true });
                break;
            case "tags":
                draft.conditions.push({ type: "tags", mode: "any", tagIDs: [] });
                break;
            case "priority":
                draft.conditions.push({ type: "priority", in: ["exam"] });
                break;
        }
    }

    function removeCondition(index: number): void {
        if (!draft) return;
        draft.conditions.splice(index, 1);
    }

    function toggleValue(list: string[], value: string): void {
        const idx = list.indexOf(value);
        if (idx >= 0) list.splice(idx, 1);
        else list.push(value);
    }

    function selectDeck(deckId: string): void {
        if (!draft) return;
        const scope = draft.scope;
        if (scope.decks === "all") {
            draft.scope = { ...scope, decks: [deckId] };
            return;
        }
        toggleValue(scope.decks, deckId);
        if (scope.decks.length === 0) draft.scope = { ...scope, decks: "all" };
    }

    $effect(() => {
        if (view !== "edit" || !draft) return;
        const payload = JSON.stringify(draft);
        const queryError = nativeQueryError;
        const seq = ++previewSeq;
        if (queryError) {
            preview = {
                ruleId: draft.id || "preview",
                eligibleCount: 0,
                matchedTotal: 0,
                conflictCount: 0,
                notDueCount: 0,
                sessionCardIDs: [],
                loading: false,
                error: `原生 Query 表达式无效：${queryError}`,
            };
            return;
        }
        const timer = setTimeout(() => { void runPreview(JSON.parse(payload) as SmartDeckRule, seq); }, 300);
        return () => clearTimeout(timer);
    });

    async function runPreview(candidate: SmartDeckRule, seq: number): Promise<void> {
        if (!available || seq !== previewSeq) return;
        const normalized = normalizeSmartDeck({
            ...candidate,
            id: candidate.id || "preview",
            name: candidate.name.trim() || "preview",
        });
        if (!normalized || !smartDeckHasFilter(normalized)) {
            preview = { ruleId: candidate.id, eligibleCount: 0, matchedTotal: 0, conflictCount: 0, notDueCount: 0, sessionCardIDs: [], loading: false, error: "" };
            return;
        }
        preview = {
            ruleId: normalized.id,
            eligibleCount: preview?.ruleId === normalized.id ? preview.eligibleCount : 0,
            matchedTotal: preview?.ruleId === normalized.id ? preview.matchedTotal : 0,
            conflictCount: preview?.ruleId === normalized.id ? preview.conflictCount : 0,
            notDueCount: preview?.ruleId === normalized.id ? preview.notDueCount : 0,
            sessionCardIDs: [],
            loading: true,
            error: "",
        };
        try {
            const result = await previewSmartDeckDualTrack({
                v2State,
                rule: normalized,
                now: Date.now(),
                deckParentMap,
                latestKey: `smart-deck-preview:${normalized.id}`,
            });
            if (seq !== previewSeq) return;
            if (!result) {
                preview = { ruleId: normalized.id, eligibleCount: 0, matchedTotal: 0, conflictCount: 0, notDueCount: 0, sessionCardIDs: [], loading: false, error: tx("c1254_cards_0066", "预览失败，点击重试") };
                return;
            }
            preview = {
                ruleId: normalized.id,
                eligibleCount: result.eligibleCount,
                matchedTotal: result.matchedTotal,
                conflictCount: result.conflictCount,
                notDueCount: result.notDueCount,
                sessionCardIDs: result.sessionCardIDs,
                loading: false,
                error: "",
            };
        } catch (error: any) {
            if (seq !== previewSeq) return;
            preview = { ruleId: normalized.id, eligibleCount: 0, matchedTotal: 0, conflictCount: 0, notDueCount: 0, sessionCardIDs: [], loading: false, error: String(error?.message ?? error) };
        }
    }

    async function saveDraft(startAfter: boolean): Promise<void> {
        if (!draft || saving) return;
        formError = "";
        saveError = "";
        if (nativeQueryError) {
            saveError = `原生 Query 表达式无效：${nativeQueryError}`;
            return;
        }
        const errors = validateSmartDeckForSave(draft);
        if (errors.length > 0) {
            formError = errors[0];
            return;
        }
        const now = Date.now();
        const normalized = normalizeSmartDeck({
            ...draft,
            name: draft.name.trim(),
            createdAt: draft.createdAt || now,
            updatedAt: now,
        });
        if (!normalized) {
            formError = "nameRequired";
            return;
        }
        if (!editingExisting && rules.length >= SMART_DECK_MAX_RULES) {
            saveError = tx("c1254_cards_0101", "最多保存 20 条智能牌组规则");
            return;
        }
        const nextRules = editingExisting
            ? rules.map((rule) => (rule.id === normalized.id ? normalized : rule))
            : [...rules, normalized];
        const normalizedList = normalizeSmartDecks(nextRules);
        saving = true;
        try {
            await onSave(normalizedList);
            if (startAfter) {
                onStart(normalized);
                return;
            }
            backToList();
            void refreshListCounts(normalizedList);
        } catch (error: any) {
            saveError = tx("c1254_cards_0072", "保存失败：${error}", { error: String(error?.message ?? error) });
        } finally {
            saving = false;
        }
    }

    async function removeRule(rule: SmartDeckRule): Promise<void> {
        listError = "";
        const nextRules = rules.filter((item) => item.id !== rule.id);
        try {
            await onSave(normalizeSmartDecks(nextRules));
            confirmDeleteId = "";
            void refreshListCounts(nextRules);
        } catch (error: any) {
            listError = tx("c1254_cards_0107", "删除失败：${error}", { error: String(error?.message ?? error) });
        }
    }

    function handleEscape(): void {
        if (saving) return;
        onClose();
    }

    function ruleSummary(rule: SmartDeckRule): string {
        const parts: string[] = [];
        if (rule.scope.decks !== "all") {
            parts.push(tx("c1254_cards_0097", "卡组 {n} 个", { n: rule.scope.decks.length }));
        }
        for (const cond of rule.conditions) {
            if (cond.type === "overdueDays") parts.push(tx("c1254_cards_0031", "逾期 ≥ {n} 天", { n: cond.value }));
            else if (cond.type === "reviewState") {
                const labels = cond.in.map((s) => {
                    const meta = reviewStates.find((item) => item.value === s);
                    return meta ? tx(meta.labelKey, meta.fallback) : s;
                });
                parts.push(labels.join("/"));
            } else if (cond.type === "lapses") {
                const op = cond.op === "lte" ? tx("c1254_cards_0034", "≤") : cond.op === "eq" ? tx("c1254_cards_0035", "=") : tx("c1254_cards_0033", "≥");
                parts.push(`${tx("c1254_cards_0026", "遗忘次数")} ${op} ${cond.value}${tx("c1254_cards_0036", "次")}`);
            } else if (cond.type === "leech") {
                parts.push(cond.value ? tx("c1254_cards_0037", "仅水蛭卡") : tx("c1254_cards_0038", "排除水蛭卡"));
            } else if (cond.type === "tags") {
                const mode = cond.mode === "all" ? tx("c1254_cards_0040", "包含全部标签") : cond.mode === "none" ? tx("c1254_cards_0041", "不包含标签") : tx("c1254_cards_0039", "包含任一标签");
                parts.push(`${mode} (${cond.tagIDs.length})`);
            } else if (cond.type === "priority") {
                const labels = cond.in.map((p) => {
                    const meta = priorities.find((item) => item.value === p);
                    return meta ? tx(meta.labelKey, meta.fallback) : p;
                });
                parts.push(labels.join("/"));
            }
        }
        if (rule.query) parts.push(tx("c1254_cards_0303", "原生 Query"));
        if (parts.length === 0) return tx("c1254_cards_0099", "无附加条件");
        return parts.join(" · ");
    }

    function tagName(tagID: string): string {
        return tags.find((tag) => tag.id === tagID)?.name ?? tagID;
    }

    function conditionTitle(type: SmartDeckCondition["type"]): string {
        const meta = conditionTypes.find((item) => item.type === type);
        return meta ? tx(meta.labelKey, meta.fallback) : type;
    }

    const listHasRules = $derived(rules.length > 0);
    const limitValue = $derived.by(() => {
        if (!preview || preview.loading || preview.error) return 0;
        const rule = draft;
        return rule ? Math.min(preview.sessionCardIDs.length, rule.limit) : preview.sessionCardIDs.length;
    });
</script>

<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
<div
    class="lv-modal-backdrop lv-glass lv-smart-deck"
    role="presentation"
    tabindex="-1"
    onpointerdown={(e) => { backdropPointerDown = e.target === e.currentTarget; }}
    onclick={(e) => { if (backdropPointerDown && e.target === e.currentTarget) onClose(); backdropPointerDown = false; }}
>
    <div
        class="lv-smart-deck__dialog"
        role="dialog"
        aria-modal="true"
        aria-label={tx("c1254_cards_0005", "智能牌组")}
        tabindex="-1"
        use:trapFocus={{ onEscape: handleEscape, surfaceId: "lv-smart-deck-dialog" }}
        onclick={(e) => e.stopPropagation()}
        data-testid="smart-deck-dialog"
    >
        {#if view === "list"}
            <div class="lv-smart-deck__head">
                <span class="lv-smart-deck__title"><LvIcon name="target" size={18} /> {tx("c1254_cards_0005", "智能牌组")}</span>
                <div class="fn__flex-1"></div>
                <button type="button" class="b3-button b3-button--small b3-button--outline" aria-label={tx("c1254_cards_0014", "关闭")} onclick={onClose}>
                    <LvIcon name="close" size={13} />
                </button>
            </div>
            <div class="lv-smart-deck__body">
                {#if !available}
                    <div class="lv-notice lv-smart-deck__notice" role="status">{unavailableText}</div>
                {:else}
                    <div class="lv-smart-deck__desc">{tx("c1254_cards_0002", "按规则创建临时复习集，不移动卡片；评分正常写入记忆排期")}</div>
                    <div class="lv-smart-deck__templates">
                        <span class="lv-smart-deck__label">{tx("c1254_cards_0075", "快捷模板")}</span>
                        <div class="lv-smart-deck__template-row">
                            {#each templateMeta as tpl (tpl.kind)}
                                <button
                                    type="button"
                                    class="b3-button b3-button--small b3-button--outline lv-smart-deck__template-btn"
                                    title={tx(tpl.descKey, tpl.descFallback)}
                                    onclick={() => startTemplate(tpl.kind)}
                                >
                                    <strong>{tx(tpl.labelKey, tpl.fallback)}</strong>
                                    <span class="ft__smaller ft__on-surface">{tx(tpl.descKey, tpl.descFallback)}</span>
                                </button>
                            {/each}
                        </div>
                    </div>
                    {#if listError}<div class="lv-form__error" role="alert">{listError}</div>{/if}
                    {#if !listHasRules}
                        <p class="lv-smart-deck__empty">{tx("c1254_cards_0007", "还没有智能牌组；可以从模板开始，或新建一条规则。")}</p>
                    {:else}
                        <ul class="lv-smart-deck__list">
                            {#each rules as rule (rule.id)}
                                {@const count = listCounts[rule.id]}
                                <li class="lv-smart-deck__item">
                                    <div class="lv-smart-deck__item-main">
                                        <strong class="lv-smart-deck__item-name">{rule.name}</strong>
                                        <span class="ft__smaller ft__on-surface">{ruleSummary(rule)}</span>
                                        <span class="ft__smaller ft__on-surface">
                                            {#if count?.loading}{tx("c1254_cards_0106", "统计中…")}
                                            {:else if count?.eligible !== undefined}{tx("c1254_cards_0060", "当前可复习 {n} 张", { n: count.eligible })}
                                            {:else if count?.error}{count.error}
                                            {:else}{tx("c1254_cards_0105", "暂不可预览")}{/if}
                                            · {rule.limit}{tx("c1254_cards_0058", "张")}
                                        </span>
                                    </div>
                                    <div class="lv-smart-deck__item-actions">
                                        {#if confirmDeleteId === rule.id}
                                            <span class="ft__smaller lv-text-danger">{tx("c1254_cards_0013", "只删除规则，不会删除卡片或复习记录。")}</span>
                                            <button type="button" class="b3-button b3-button--small lv-btn-danger" onclick={() => void removeRule(rule)}>{tx("c1254_cards_0011", "确认删除")}</button>
                                            <button type="button" class="b3-button b3-button--small b3-button--outline" onclick={() => (confirmDeleteId = "")}>{tx("c1254_cards_0012", "取消")}</button>
                                        {:else}
                                            <button type="button" class="b3-button b3-button--small lv-btn-primary" onclick={() => onStart(rule)}>{tx("c1254_cards_0008", "开始复习")}</button>
                                            <button type="button" class="b3-button b3-button--small b3-button--outline" onclick={() => startEdit(rule)}>{tx("c1254_cards_0009", "编辑")}</button>
                                            <button type="button" class="b3-button b3-button--small b3-button--outline" onclick={() => (confirmDeleteId = rule.id)}>{tx("c1254_cards_0010", "删除")}</button>
                                        {/if}
                                    </div>
                                </li>
                            {/each}
                        </ul>
                    {/if}
                {/if}
            </div>
            <div class="lv-smart-deck__footer">
                <button type="button" class="b3-button b3-button--small b3-button--outline" onclick={onClose}>{tx("c1254_cards_0014", "关闭")}</button>
                <button type="button" class="b3-button b3-button--small lv-btn-primary" disabled={!available || saving} onclick={startNew}>
                    <LvIcon name="plus" size={13} /> {tx("c1254_cards_0006", "新建智能牌组")}
                </button>
            </div>
        {:else if draft}
            <div class="lv-smart-deck__head">
                <button type="button" class="b3-button b3-button--small b3-button--text" onclick={backToList}>← {tx("c1254_cards_0073", "取消")}</button>
                <span class="lv-smart-deck__title">{draft.name.trim() || tx("c1254_cards_0006", "新建智能牌组")}</span>
                <div class="fn__flex-1"></div>
                <button type="button" class="b3-button b3-button--small b3-button--outline" aria-label={tx("c1254_cards_0014", "关闭")} onclick={onClose}>
                    <LvIcon name="close" size={13} />
                </button>
            </div>
            <div class="lv-smart-deck__body lv-smart-deck__editor">
                <div class="lv-smart-deck__form">
                    {#if !available}
                        <div class="lv-notice lv-smart-deck__notice" role="status">{unavailableText}</div>
                    {/if}
                    <label class="lv-smart-deck__field">
                        <span>{tx("c1254_cards_0015", "名称")}</span>
                        <input class="b3-text-field fn__block" type="text" maxlength="40" placeholder={tx("c1254_cards_0016", "如：错题重练")} bind:value={draft.name} disabled={saving} />
                    </label>
                    <div class="lv-smart-deck__field">
                        <span>{tx("c1254_cards_0017", "范围")}</span>
                        <div class="lv-smart-deck__chips" role="group" aria-label={tx("c1254_cards_0017", "范围")}>
                            <button type="button" class="b3-chip" class:is-active={draft.scope.decks === "all"} onclick={() => (draft.scope = { ...draft.scope, decks: "all" })}>{tx("c1254_cards_0018", "全部卡片")}</button>
                            <button type="button" class="b3-chip" class:is-active={draft.scope.decks !== "all"} onclick={() => (draft.scope = { ...draft.scope, decks: draft.scope.decks === "all" ? [] : draft.scope.decks })}>{tx("c1254_cards_0019", "指定卡组")}</button>
                        </div>
                        {#if draft.scope.decks !== "all"}
                            <div class="lv-smart-deck__deck-picker">
                                {#if decks.length === 0}
                                    <span class="ft__smaller ft__on-surface">{tx("c1254_cards_0021", "暂无可选卡组")}</span>
                                {:else}
                                    {#each decks as deck (deck.id)}
                                        <button type="button" class="b3-chip" class:is-active={draft.scope.decks.includes(deck.id)} onclick={() => selectDeck(deck.id)}>{deck.name}</button>
                                    {/each}
                                {/if}
                            </div>
                            <label class="lv-smart-deck__check">
                                <input type="checkbox" bind:checked={draft.scope.includeChildren} />
                                <span>{tx("c1254_cards_0020", "包含子卡组")}</span>
                            </label>
                        {/if}
                    </div>
                    <div class="lv-smart-deck__field">
                        <span>{tx("c1254_cards_0022", "条件（全部满足）")}</span>
                        <details class="lv-smart-deck__cond" open={Boolean(nativeQueryText.trim())}>
                            <summary class="ft__smaller">{tx("c1254_cards_0103", "高级：思源原生 query 检索表达式（3.9 QueryAST v1）")}</summary>
                            <p class="ft__smaller ft__on-surface">{tx("c1254_cards_0104", "可选。直接填写思源 3.9 原生闪卡 query JSON（version/root），与上方条件及范围取交集；留空则不使用。")}</p>
                            <textarea
                                class="b3-text-field fn__block ft__smaller"
                                rows="4"
                                spellcheck="false"
                                aria-label={tx("c1254_cards_0103", "高级：思源原生 query 检索表达式（3.9 QueryAST v1）")}
                                placeholder={'{"version":1,"root":{"operator":"predicate","field":"lapses","comparator":"greaterOrEqual","value":2}}'}
                                value={nativeQueryText}
                                oninput={(e) => applyNativeQueryText((e.currentTarget as HTMLTextAreaElement).value)}
                                disabled={saving}
                                data-testid="smart-deck-native-query-input"
                            ></textarea>
                            {#if nativeQueryError}
                                <div class="lv-form__error" role="alert" data-testid="smart-deck-native-query-error">
                                    {tx("c1254_cards_0304", "Query 表达式无效：${error}", { error: nativeQueryError })}
                                </div>
                            {:else if nativeQueryText.trim()}
                                <span class="ft__smaller ft__on-surface" data-testid="smart-deck-native-query-ok">{tx("c1254_cards_0305", "原生 Query 校验通过，将合并进预览统计")}</span>
                            {/if}
                        </details>
                        {#if draft.conditions.length === 0}
                            <p class="ft__smaller ft__on-surface">{tx("c1254_cards_0102", "可添加逾期、状态、遗忘次数、标签等条件；也可只按指定卡组范围筛选。")}</p>
                        {/if}
                        {#each draft.conditions as cond, index (index)}
                            <div class="lv-smart-deck__cond" data-testid="smart-deck-condition">
                                <div class="lv-smart-deck__cond-head">
                                    <strong>{conditionTitle(cond.type)}</strong>
                                    <button type="button" class="b3-button b3-button--small b3-button--text lv-text-danger" aria-label={tx("c1254_cards_0030", "移除条件")} onclick={() => removeCondition(index)}>
                                        <LvIcon name="trash" size={12} />
                                    </button>
                                </div>
                                {#if cond.type === "overdueDays"}
                                    <label class="lv-smart-deck__inline-field">
                                        <span>{tx("c1254_cards_0031", "逾期 ≥ {n} 天", { n: "" })}</span>
                                        <input class="b3-text-field b3-text-field--small" type="number" min="0" max="3650" step="1" bind:value={cond.value} />
                                        <span>{tx("c1254_cards_0032", "天")}</span>
                                    </label>
                                {:else if cond.type === "reviewState"}
                                    <div class="lv-smart-deck__chips">
                                        {#each reviewStates as state (state.value)}
                                            <button type="button" class="b3-chip" class:is-active={cond.in.includes(state.value)} onclick={() => toggleValue(cond.in, state.value)}>{tx(state.labelKey, state.fallback)}</button>
                                        {/each}
                                    </div>
                                {:else if cond.type === "lapses"}
                                    <div class="lv-smart-deck__inline-field">
                                        <select class="b3-select b3-select--small" bind:value={cond.op} aria-label={tx("c1254_cards_0026", "遗忘次数")}>
                                            <option value="gte">{tx("c1254_cards_0033", "≥")}</option>
                                            <option value="lte">{tx("c1254_cards_0034", "≤")}</option>
                                            <option value="eq">{tx("c1254_cards_0035", "=")}</option>
                                        </select>
                                        <input class="b3-text-field b3-text-field--small" type="number" min="0" max="100" step="1" bind:value={cond.value} />
                                        <span>{tx("c1254_cards_0036", "次")}</span>
                                    </div>
                                {:else if cond.type === "leech"}
                                    <div class="lv-smart-deck__chips">
                                        <button type="button" class="b3-chip" class:is-active={cond.value === true} onclick={() => (cond.value = true)}>{tx("c1254_cards_0037", "仅水蛭卡")}</button>
                                        <button type="button" class="b3-chip" class:is-active={cond.value === false} onclick={() => (cond.value = false)}>{tx("c1254_cards_0038", "排除水蛭卡")}</button>
                                    </div>
                                {:else if cond.type === "tags"}
                                    <div class="lv-smart-deck__chips">
                                        <button type="button" class="b3-chip" class:is-active={cond.mode === "any"} onclick={() => (cond.mode = "any")}>{tx("c1254_cards_0039", "包含任一标签")}</button>
                                        <button type="button" class="b3-chip" class:is-active={cond.mode === "all"} onclick={() => (cond.mode = "all")}>{tx("c1254_cards_0040", "包含全部标签")}</button>
                                        <button type="button" class="b3-chip" class:is-active={cond.mode === "none"} onclick={() => (cond.mode = "none")}>{tx("c1254_cards_0041", "不包含标签")}</button>
                                    </div>
                                    {#if tagsLoading}
                                        <span class="ft__smaller ft__on-surface">{tx("c1254_cards_0108", "正在加载标签…")}</span>
                                    {:else if tagsError}
                                        <span class="ft__smaller lv-text-danger">{tx("c1254_cards_0109", "标签加载失败")}</span>
                                    {:else if tags.length === 0}
                                        <span class="ft__smaller ft__on-surface">{tx("c1254_cards_0042", "暂无可选卡片标签；可在思源闪卡中为卡片打标签后使用")}</span>
                                    {:else}
                                        <div class="lv-smart-deck__chips">
                                            {#each tags as tag (tag.id)}
                                                <button type="button" class="b3-chip" class:is-active={cond.tagIDs.includes(tag.id)} title={tagName(tag.id)} onclick={() => toggleValue(cond.tagIDs, tag.id)}>{tag.name}</button>
                                            {/each}
                                        </div>
                                    {/if}
                                    <label class="lv-smart-deck__check">
                                        <input type="checkbox" checked={cond.includeChildren === true} onchange={(e) => (cond.includeChildren = (e.currentTarget as HTMLInputElement).checked)} />
                                        <span>{tx("c1254_cards_0043", "含子标签")}</span>
                                    </label>
                                {:else if cond.type === "priority"}
                                    <div class="lv-smart-deck__chips">
                                        {#each priorities as priority (priority.value)}
                                            <button type="button" class="b3-chip" class:is-active={cond.in.includes(priority.value)} onclick={() => toggleValue(cond.in, priority.value)}>{tx(priority.labelKey, priority.fallback)}</button>
                                        {/each}
                                    </div>
                                {/if}
                            </div>
                        {/each}
                        <div class="lv-smart-deck__chips lv-smart-deck__add-conditions" role="group" aria-label={tx("c1254_cards_0023", "添加条件")}>
                            <span class="ft__smaller ft__on-surface">{tx("c1254_cards_0023", "添加条件：")}</span>
                            {#each conditionTypes as item (item.type)}
                                <button type="button" class="b3-chip" onclick={() => addCondition(item.type)}>+ {tx(item.labelKey, item.fallback)}</button>
                            {/each}
                        </div>
                    </div>
                    <div class="lv-smart-deck__row">
                        <label class="lv-smart-deck__field">
                            <span>{tx("c1254_cards_0053", "排序")}</span>
                            <select class="b3-select fn__block" bind:value={draft.order} disabled={saving}>
                                {#each orderOptions as option (option.value)}
                                    <option value={option.value}>{tx(option.labelKey, option.fallback)}</option>
                                {/each}
                            </select>
                        </label>
                        <label class="lv-smart-deck__field">
                            <span>{tx("c1254_cards_0057", "上限")}</span>
                            <div class="lv-smart-deck__inline-field">
                                <input class="b3-text-field fn__block" type="number" min="1" max="500" step="1" bind:value={draft.limit} disabled={saving} />
                                <span>{tx("c1254_cards_0058", "张")}</span>
                            </div>
                        </label>
                    </div>
                    {#if formError}<div class="lv-form__error" role="alert">{formError === "nameRequired" ? tx("c1254_cards_0068", "请填写智能牌组名称") : tx("c1254_cards_0069", "请至少设置一个条件或指定卡组范围")}</div>{/if}
                    {#if saveError}<div class="lv-form__error" role="alert">{saveError}</div>{/if}
                </div>
                <aside class="lv-smart-deck__preview" aria-live="polite" data-testid="smart-deck-preview">
                    <div class="lv-smart-deck__preview-title">{tx("c1254_cards_0059", "实时预览")}</div>
                    {#if !available}
                        <p class="ft__smaller ft__on-surface">{unavailableText}</p>
                    {:else if preview?.loading}
                        <p class="ft__smaller ft__on-surface">{tx("c1254_cards_0065", "正在统计…")}</p>
                    {:else if preview?.error}
                        <p class="lv-form__error" role="alert">{preview.error}</p>
                        <button type="button" class="b3-button b3-button--small b3-button--outline" onclick={retryPreview}>{tx("c1254_cards_0067", "刷新预览")}</button>
                    {:else if preview}
                        <div class="lv-smart-deck__preview-big">{tx("c1254_cards_0060", "当前可复习 {n} 张", { n: preview.eligibleCount })}</div>
                        {#if preview.eligibleCount > 0}<div class="lv-smart-deck__preview-take">{tx("c1254_cards_0064", "本场按上限取前 {n} 张", { n: limitValue })}</div>{/if}
                        <ul class="lv-smart-deck__preview-list">
                            <li>{tx("c1254_cards_0061", "规则命中 {m} 张", { m: preview.matchedTotal })}</li>
                            {#if preview.conflictCount > 0}<li class="lv-text-danger">{tx("c1254_cards_0062", "冲突排除 {n} 张", { n: preview.conflictCount })}</li>{/if}
                            {#if preview.notDueCount > 0}<li>{tx("c1254_cards_0063", "未到期/已暂停 {n} 张", { n: preview.notDueCount })}</li>{/if}
                        </ul>
                        {#if preview.conflictCount > 0}
                            <p class="ft__smaller lv-text-danger">{tx("c1254_cards_0084", "另有 ${n} 张因未解决同步冲突已跳过；请在思源「管理闪卡 → 冲突」处理后再刷新。", { n: preview.conflictCount })}</p>
                        {/if}
                    {:else}
                        <p class="ft__smaller ft__on-surface">{tx("c1254_cards_0102", "可添加逾期、状态、遗忘次数、标签等条件；也可只按指定卡组范围筛选。")}</p>
                    {/if}
                    <p class="ft__smaller ft__on-surface lv-smart-deck__preview-foot">{tx("c1254_cards_0002", "按规则创建临时复习集，不移动卡片；评分正常写入记忆排期")}</p>
                </aside>
            </div>
            <div class="lv-smart-deck__footer">
                <button type="button" class="b3-button b3-button--small b3-button--outline" disabled={saving} onclick={backToList}>{tx("c1254_cards_0073", "取消")}</button>
                <button type="button" class="b3-button b3-button--small b3-button--outline" disabled={!available || saving} onclick={() => void saveDraft(false)}>{tx("c1254_cards_0070", "保存")}</button>
                <button type="button" class="b3-button b3-button--small lv-btn-primary" disabled={!available || saving} onclick={() => void saveDraft(true)}>{tx("c1254_cards_0071", "保存并开始")}</button>
            </div>
        {/if}
    </div>
</div>

<style>
    .lv-smart-deck {
        position: fixed;
        inset: 0;
        z-index: 60;
        display: flex;
        align-items: center;
        justify-content: center;
        padding: 16px;
    }
    .lv-smart-deck__dialog {
        width: min(920px, 100%);
        max-height: calc(100dvh - 32px);
        display: flex;
        flex-direction: column;
        background: var(--lv-color-surface);
        color: var(--lv-text-1);
        border: 1px solid var(--lv-border);
        border-radius: var(--lv-r-l);
        box-shadow: var(--lv-shadow-dialog);
        overflow: hidden;
    }
    .lv-smart-deck__head,
    .lv-smart-deck__footer {
        display: flex;
        align-items: center;
        gap: 8px;
        padding: 12px 16px;
        border-bottom: 1px solid var(--lv-border);
        flex: 0 0 auto;
    }
    .lv-smart-deck__footer {
        border-bottom: 0;
        border-top: 1px solid var(--lv-border);
        justify-content: flex-end;
        flex-wrap: wrap;
    }
    .lv-smart-deck__title {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        font-size: var(--lv-type-title-size);
        font-weight: var(--lv-fw-semibold);
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }
    .lv-smart-deck__body {
        padding: 14px 16px;
        overflow-y: auto;
        display: flex;
        flex-direction: column;
        gap: 12px;
        min-height: 0;
    }
    .lv-smart-deck__editor {
        display: grid;
        grid-template-columns: minmax(0, 1.3fr) minmax(220px, 0.7fr);
        gap: 16px;
        align-items: start;
    }
    .lv-smart-deck__form {
        display: flex;
        flex-direction: column;
        gap: 12px;
        min-width: 0;
    }
    .lv-smart-deck__field {
        display: flex;
        flex-direction: column;
        gap: 6px;
        font-size: 13px;
        color: var(--lv-text-2);
        min-width: 0;
    }
    .lv-smart-deck__notice {
        padding: 8px 10px;
        border-radius: var(--lv-r-s);
        background: var(--lv-data-amber-soft);
        color: var(--lv-data-amber);
        font-size: 12.5px;
    }
    .lv-smart-deck__desc,
    .lv-smart-deck__empty {
        margin: 0;
        color: var(--lv-text-2);
        font-size: 13px;
    }
    .lv-smart-deck__label {
        font-size: 12px;
        font-weight: var(--lv-fw-semibold);
        color: var(--lv-text-3);
    }
    .lv-smart-deck__templates {
        display: flex;
        flex-direction: column;
        gap: 6px;
    }
    .lv-smart-deck__template-row {
        display: grid;
        grid-template-columns: repeat(3, minmax(0, 1fr));
        gap: 8px;
    }
    .lv-smart-deck__template-btn {
        display: flex;
        flex-direction: column;
        align-items: flex-start;
        gap: 2px;
        text-align: left;
        min-height: 44px;
        height: auto;
        padding: 8px 10px;
    }
    .lv-smart-deck__list {
        list-style: none;
        margin: 0;
        padding: 0;
        display: flex;
        flex-direction: column;
        gap: 8px;
    }
    .lv-smart-deck__item {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        padding: 10px 12px;
        border: 1px solid var(--lv-border-subtle);
        border-radius: var(--lv-r-s);
        background: var(--lv-bg-app);
        flex-wrap: wrap;
    }
    .lv-smart-deck__item-main {
        display: flex;
        flex-direction: column;
        gap: 2px;
        min-width: 0;
        flex: 1 1 220px;
    }
    .lv-smart-deck__item-name {
        font-size: 14px;
        color: var(--lv-text-1);
    }
    .lv-smart-deck__item-actions {
        display: flex;
        align-items: center;
        gap: 6px;
        flex-wrap: wrap;
    }
    .lv-smart-deck__chips {
        display: flex;
        flex-wrap: wrap;
        gap: 6px;
        align-items: center;
    }
    .lv-smart-deck__deck-picker {
        display: flex;
        flex-wrap: wrap;
        gap: 6px;
        max-height: 132px;
        overflow-y: auto;
        padding: 6px;
        border: 1px solid var(--lv-border-subtle);
        border-radius: var(--lv-r-s);
    }
    .lv-smart-deck__check {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        font-size: 12.5px;
        color: var(--lv-text-2);
        min-height: 32px;
    }
    .lv-smart-deck__cond {
        border: 1px solid var(--lv-border-subtle);
        border-radius: var(--lv-r-s);
        padding: 8px 10px;
        display: flex;
        flex-direction: column;
        gap: 8px;
        background: var(--lv-bg-app);
    }
    .lv-smart-deck__cond-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        font-size: 13px;
        color: var(--lv-text-1);
    }
    .lv-smart-deck__inline-field {
        display: flex;
        align-items: center;
        gap: 8px;
        flex-wrap: wrap;
    }
    .lv-smart-deck__inline-field input {
        width: 96px;
    }
    .lv-smart-deck__row {
        display: grid;
        grid-template-columns: 1fr 1fr;
        gap: 12px;
    }
    .lv-smart-deck__preview {
        border: 1px solid var(--lv-border);
        border-radius: var(--lv-r-s);
        background: var(--lv-bg-app);
        padding: 12px;
        display: flex;
        flex-direction: column;
        gap: 8px;
        min-width: 0;
    }
    .lv-smart-deck__preview-title {
        font-size: 12px;
        font-weight: var(--lv-fw-semibold);
        color: var(--lv-text-3);
    }
    .lv-smart-deck__preview-big {
        font-size: 20px;
        font-weight: var(--lv-fw-semibold);
        color: var(--lv-accent);
    }
    .lv-smart-deck__preview-take {
        font-size: 12.5px;
        color: var(--lv-text-2);
    }
    .lv-smart-deck__preview-list {
        margin: 0;
        padding-left: 18px;
        font-size: 12.5px;
        color: var(--lv-text-2);
        display: flex;
        flex-direction: column;
        gap: 2px;
    }
    .lv-smart-deck__preview-foot {
        margin: 4px 0 0;
    }
    .lv-btn-danger {
        color: var(--lv-danger);
        border-color: var(--lv-danger);
    }
    .lv-text-danger {
        color: var(--lv-danger);
    }
    @media (max-width: 760px) {
        .lv-smart-deck {
            padding: 0;
            align-items: flex-end;
        }
        .lv-smart-deck__dialog {
            width: 100%;
            max-height: 92dvh;
            border-radius: var(--lv-r-l) var(--lv-r-l) 0 0;
        }
        .lv-smart-deck__editor {
            grid-template-columns: 1fr;
        }
        .lv-smart-deck__template-row {
            grid-template-columns: 1fr;
        }
        .lv-smart-deck__row {
            grid-template-columns: 1fr;
        }
        .lv-smart-deck__dialog button {
            min-height: 44px;
        }
        /* topic#203（孙堃 msg#23143）：智能卡组纯展示规则徽标收为 26px 紧凑标签，不撑成 52px 大块 */
        .lv-smart-deck__dialog .b3-chip {
            box-sizing: border-box;
            min-height: 26px;
            padding: 3px 10px;
            line-height: 1.25;
        }
        .lv-smart-deck__dialog button.b3-chip {
            box-sizing: border-box;
            position: relative;
            min-height: 30px;
            padding: 4px 10px;
        }
        .lv-smart-deck__dialog button.b3-chip::after {
            content: "";
            position: absolute;
            top: 50%;
            left: 0;
            right: 0;
            height: 44px;
            transform: translateY(-50%);
        }
    }
</style>
