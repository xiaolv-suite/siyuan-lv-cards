<script lang="ts">
  import { isImeComposing } from "@/libs/core/lv-ime";
    import { sanitizeLvUserError } from "@/libs/lv-notice-kit";
    // BI-4 材料筛选收件箱子页（Hub 懒加载 chunk，不占主包预算）。
    // 品质线对齐 manager 页：LvPage 页头 + LvSegmented 筛选 + 毛玻璃批量条（LvChip 计数）
    // + 行级 LvSkeleton 标题加载 + LvEmpty 空态 + LvLive 读屏播报 + 破坏性操作 confirmDialog
    // + 行内打开来源（BI-6 openSource 建议）。流转：inbox → staged → selected / dismissed；
    // 只读收集不产生 due。
    import { showMessage } from "@/libs/notice";
    import { confirmDialog } from "@/libs/dialog";
    import LvPage from "./kit/LvPage.svelte";
    import LvSegmented from "./kit/LvSegmented.svelte";
    import LvEmpty from "./kit/LvEmpty.svelte";
    import LvSkeleton from "./kit/LvSkeleton.svelte";
    import LvChip from "./kit/LvChip.svelte";
    import LvIcon from "./kit/LvIcon.svelte";
    import LvLive from "./kit/LvLive.svelte";
    import type { InboxData, InboxItem, InboxStatus } from "@/core/inbox";
    import {
        PROGRESSIVE_SOURCE_WEIGHT,
        progressiveQueueStats,
        rankProgressiveQueue,
        type ProgressiveExtract,
        type ProgressiveQueueData,
    } from "@/core/incremental-learning";
    import { shouldHandleWindowShortcut } from "@/core/review-shortcuts";
    import { extractPlainTextFromHtml } from "@/core/inert-html";

    // WO-09 渐进阅读队列适配器（可选注入）：队列与 FSRS 物理隔离，粗摘录只在这里轮转，
    // 未确认前不产生 V2 卡、不占到期待办。宿主未注入时整块面板自动隐藏，收件箱行为不变。
    type ProgressiveQueueAdapter = {
        get: () => ProgressiveQueueData;
        subscribe?: (cb: () => void) => () => void;
        setPinned?: (id: string, pinned: boolean) => ProgressiveQueueData;
        setDemoted?: (id: string, demoted: boolean) => ProgressiveQueueData;
        setPriority?: (id: string, priority: number) => ProgressiveQueueData;
        confirm?: (id: string) => ProgressiveQueueData;
        dismiss?: (id: string) => ProgressiveQueueData;
        /** 只有用户确认后才允许生成标准 V2 卡并进入 FSRS */
        promote?: (id: string) => Promise<{ ok: boolean; message?: string }>;
    };

    let pageRootEl = $state<HTMLElement | null>(null);

    let {
        i18n,
        inbox,
        progressive,
    }: {
        i18n: any;
        inbox: {
            get: () => InboxData;
            subscribe: (cb: () => void) => () => void;
            setStatus: (blockIDs: string[], status: InboxStatus) => InboxData;
            undoSelection: (blockIDs: string[]) => InboxData;
            remove: (blockIDs: string[]) => InboxData;
            add: (blockIDs: string[]) => number;
            makeCards: (blockIDs: string[]) => Promise<void>;
            openSource: (blockID: string) => Promise<void>;
            titles: (ids: string[]) => Promise<Map<string, string>>;
        };
        progressive?: ProgressiveQueueAdapter;
    } = $props();

    const t = $derived(i18n.inbox);
    const tx = $derived.by(() => (key: string, fallback: string, params?: Record<string, string | number>): string => {
        let cur: any = i18n;
        for (const part of String(key || "").split(".")) cur = cur && typeof cur === "object" ? cur[part] : undefined;
        let value = typeof cur === "string" && cur ? cur : fallback;
        if (params) for (const [name, val] of Object.entries(params)) value = value.replace(new RegExp(`\\$\\{${name}\\}`, "g"), String(val));
        return value;
    });

    // BX-10：订阅收件箱变更（块菜单收集/其他入口），自动同步快照——不再依赖手动 ⟳
    $effect(() => {
        const unsub = inbox.subscribe(() => {
            snapshot = inbox.get();
        });
        return unsub;
    });

    const FILTERS: { id: InboxStatus; labelKey: string }[] = [
        { id: "inbox", labelKey: "tabInbox" },
        { id: "staged", labelKey: "tabStaged" },
        { id: "selected", labelKey: "tabSelected" },
        { id: "dismissed", labelKey: "tabDismissed" },
    ];

    // svelte-ignore state_referenced_locally -- 初值快照刻意的：后续变更经 inbox 订阅/操作回调整体替换 snapshot（BX-10）
    let snapshot = $state<InboxData>(inbox.get());
    let filter = $state<InboxStatus>("inbox");
    let searchQuery = $state("");
    let checked = $state<string[]>([]);
    let titles = $state<Map<string, string>>(new Map());
    let making = $state(false);
    let makeError = $state("");
    // 来源打开是异步宿主操作：逐行锁定重复点击，并保留可重试错误。
    let sourcePendingId = $state("");
    let sourceError = $state("");
    let sourceErrorId = $state("");
    let live = $state("");

    // ---- WO-09 渐进阅读队列 ----
    let progressiveSnapshot = $state<ProgressiveQueueData | null>(null);
    let queueOpen = $state(false);
    let queueBusyId = $state("");
    let queueError = $state("");
    let queueNow = $state(Date.now());

    $effect(() => {
        if (!progressive) {
            progressiveSnapshot = null;
            return;
        }
        progressiveSnapshot = progressive.get();
        queueNow = Date.now();
        const unsub = progressive.subscribe?.(() => {
            progressiveSnapshot = progressive!.get();
            queueNow = Date.now();
        });
        // 队列按「到期 + 优先级」排序：面板停留时每分钟重算一次，避免过期条目一直沉底
        const ticker = setInterval(() => { queueNow = Date.now(); }, 60_000);
        return () => {
            clearInterval(ticker);
            unsub?.();
        };
    });

    const progressiveRows = $derived(
        progressiveSnapshot ? rankProgressiveQueue(progressiveSnapshot.extracts, queueNow) : [],
    );
    const progressiveStats = $derived(
        progressiveSnapshot
            ? progressiveQueueStats(progressiveSnapshot, queueNow)
            : { rough: 0, confirmed: 0, dueNow: 0, pinned: 0 },
    );

    const SOURCE_LABELS: Record<string, string> = {
        glean: "拾遗摘录",
        inbox: "收件箱材料",
        "document-review": "文档温故",
        manual: "手动摘录",
    };

    function sourceLabel(extract: ProgressiveExtract): string {
        return SOURCE_LABELS[extract.source] ?? "摘录";
    }

    function priorityLabel(extract: ProgressiveExtract): string {
        const weight = extract.sourceWeight ?? PROGRESSIVE_SOURCE_WEIGHT[extract.source] ?? 1;
        return `优先级 ${extract.manualPriority > 0 ? `+${extract.manualPriority}` : extract.manualPriority} · 来源权重 ${weight}`;
    }

    function togglePinned(extract: ProgressiveExtract) {
        if (!progressive?.setPinned) return;
        progressiveSnapshot = progressive.setPinned(extract.id, !extract.pinned);
        announce(extract.pinned ? "已取消置顶" : "已置顶，排在队列最前");
    }

    function toggleDemoted(extract: ProgressiveExtract) {
        if (!progressive?.setDemoted) return;
        progressiveSnapshot = progressive.setDemoted(extract.id, !extract.demoted);
        announce(extract.demoted ? "已恢复排队" : "已降权，排到队列末尾");
    }

    function bumpPriority(extract: ProgressiveExtract, delta: number) {
        if (!progressive?.setPriority) return;
        progressiveSnapshot = progressive.setPriority(extract.id, extract.manualPriority + delta);
        announce(`手动优先级已调整为 ${extract.manualPriority + delta}`);
    }

    function confirmExtract(extract: ProgressiveExtract) {
        if (!progressive?.confirm) return;
        progressiveSnapshot = progressive.confirm(extract.id);
        announce("已确认可转卡；确认不等于入组，仍需点「转标准卡」");
    }

    function dismissExtract(extract: ProgressiveExtract) {
        if (!progressive?.dismiss) return;
        progressiveSnapshot = progressive.dismiss(extract.id);
        announce("已移出渐进阅读队列");
    }

    function promoteExtract(extract: ProgressiveExtract) {
        const promote = progressive?.promote;
        if (!promote || queueBusyId) return;
        queueError = "";
        confirmDialog({
            title: "转成标准复习卡？",
            content: `<div class="b3-typography">将把这条摘录生成为标准 V2 卡并进入 3.9 FSRS 排期，同时保留原文来源引用。摘录本身在此之前一直不占到期数。</div>`,
            confirm: async () => {
                queueBusyId = extract.id;
                try {
                    const result = await promote(extract.id);
                    progressiveSnapshot = progressive.get();
                    const msg = result.ok ? "已生成标准复习卡" : (result.message ?? "转卡未完成");
                    if (result.ok) showMessage(msg, 2200, "info");
                    else {
                        queueError = msg;
                        showMessage(msg, 3500, "error");
                    }
                    announce(msg);
                } catch (e: any) {
                    queueError = e?.message ?? "转卡失败";
                    showMessage(queueError, 3500, "error");
                } finally {
                    queueBusyId = "";
                }
            },
        });
    }

    const visible = $derived(
        snapshot.items
            .filter(i => i.status === filter)
            .filter(i => {
                if (!searchQuery.trim()) return true;
                const q = searchQuery.trim().toLowerCase();
                const title = (titles.get(i.blockID) ?? "").toLowerCase();
                return title.includes(q) || i.blockID.toLowerCase().includes(q);
            })
            .sort((a, b) => a.addedAt - b.addedAt),
    );
    const checkedSet = $derived(new Set(checked));
    const counts = $derived(
        snapshot.items.reduce(
            (acc, i) => { acc[i.status]++; return acc; },
            { inbox: 0, staged: 0, selected: 0, dismissed: 0 } as Record<InboxStatus, number>,
        ),
    );
    const allChecked = $derived(visible.length > 0 && visible.every(i => checkedSet.has(i.blockID)));

    // 块菜单或向导可能在当前页打开时更新收件箱；清理已经不存在的选择，
    // 避免批量操作误作用于隐藏或已删除的记录。
    $effect(() => {
        const ids = new Set(snapshot.items.map(i => i.blockID));
        const next = checked.filter(id => ids.has(id));
        if (next.length !== checked.length) checked = next;
    });

    // 标题解析：块 content 首行（失败置空串→回退短 ID，行骨架随之解除）
    const pendingTitles = new Set<string>();
    $effect(() => {
        const missing = visible
            .map(i => i.blockID)
            .filter(id => !titles.has(id) && !pendingTitles.has(id));
        if (missing.length === 0) { return; }
        for (const id of missing) { pendingTitles.add(id); }
        inbox.titles(missing).then(m => {
            const merged = new Map(titles);
            for (const id of missing) {
                merged.set(id, m.get(id) ?? "");
                pendingTitles.delete(id);
            }
            titles = merged;
        }).catch(() => {
            const merged = new Map(titles);
            for (const id of missing) {
                merged.set(id, "");
                pendingTitles.delete(id);
            }
            titles = merged;
        });
    });

    function stripHtml(html: string): string {
        // topic#150 LV-A-03：走共享惰性 <template> 文本提取，不再用游离 div.innerHTML 接收内核块 DOM
        return extractPlainTextFromHtml(html ?? "");
    }

    function titleOf(item: InboxItem): string {
        const text = stripHtml(titles.get(item.blockID) ?? "");
        return text || item.blockID.slice(0, 8);
    }

    function snippetOf(item: InboxItem): string {
        const s = titleOf(item);
        return s.length > 80 ? `${s.slice(0, 80)}…` : s;
    }

    function plainSnippet(text: string, max = 80): string {
        const clean = String(text ?? "")
            .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
            .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
            .replace(/[*_`>#]/g, "")
            .replace(/\s+/g, " ")
            .trim();
        return clean.length > max ? `${clean.slice(0, max)}…` : clean;
    }

    function announce(msg: string) {
        live = msg;
    }

    function toggle(id: string) {
        checked = checkedSet.has(id) ? checked.filter(x => x !== id) : [...checked, id];
    }

    function toggleAll() {
        checked = allChecked ? [] : visible.map(i => i.blockID);
    }

    function statusLabel(status: InboxStatus): string {
        const f = FILTERS.find(x => x.id === status);
        return f ? (t[f.labelKey] ?? status) : status;
    }

    function applyStatus(status: InboxStatus) {
        if (checked.length === 0) { return; }
        const n = checked.length;
        snapshot = inbox.setStatus(checked, status);
        checked = [];
        const msg = t.bulkDone.replace("${n}", String(n)).replace("${status}", statusLabel(status));
        showMessage(msg, 2000, "info");
        announce(msg);
    }

    function undoSel() {
        if (checked.length === 0) { return; }
        const n = checked.length;
        snapshot = inbox.undoSelection(checked);
        checked = [];
        const msg = t.undoneNotice.replace("${n}", String(n));
        showMessage(msg, 2000, "info");
        announce(msg);
    }

    function removeChecked() {
        if (checked.length === 0) { return; }
        const n = checked.length;
        confirmDialog({
            title: t.remove,
            content: `<div class="b3-typography">${t.deleteConfirm.replace("${n}", String(n))}</div>`,
            confirm: () => {
                snapshot = inbox.remove(checked);
                checked = [];
                showMessage(t.removedNotice, 2000, "info");
                announce(t.removedNotice);
            },
        });
    }

    // 送去制卡：向导成功回调里清收件箱；完成后手动刷新快照
    async function sendToCards() {
        if (checked.length === 0 || making) { return; }
        making = true;
        makeError = "";
        try {
            await inbox.makeCards(checked);
            checked = [];
            snapshot = inbox.get();
        } catch (e: any) {
            makeError = e?.message ?? t.makeCardsFailed;
            showMessage(makeError, 3500, "error");
        }
        making = false;
    }

    async function openSource(blockID: string) {
        if (sourcePendingId) return;
        sourcePendingId = blockID;
        sourceError = "";
        sourceErrorId = "";
        try {
            await inbox.openSource(blockID);
        } catch (e) {
            const detail = sanitizeLvUserError(e);
            sourceError = (t.openFailed ?? "打开来源失败：${error}，请重试").replace("${error}", detail);
            sourceErrorId = blockID;
            showMessage(sourceError, 3500, "error");
        } finally {
            sourcePendingId = "";
        }
    }

    function refresh() {
        snapshot = inbox.get();
        checked = [];
        showMessage(t.refreshedNotice, 1500, "info");
    }

    function onWindowKeydown(e: KeyboardEvent) {
        if (!shouldHandleWindowShortcut(e, pageRootEl)) return;
        if (e.key === "/" || ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f")) {
            e.preventDefault();
            const input = document.querySelector(".lv-inbox-search-input") as HTMLInputElement | null;
            input?.focus();
            input?.select();
        } else if (e.key === "r" && !e.ctrlKey && !e.metaKey && !e.altKey) {
            e.preventDefault();
            refresh();
        } else if (e.key === "a" && !e.ctrlKey && !e.metaKey && !e.altKey && visible.length > 0) {
            e.preventDefault();
            toggleAll();
        }
    }
</script>

<svelte:window onkeydown={onWindowKeydown} />

<LvPage bind:rootEl={pageRootEl} eyebrow="制卡收件箱" title={t.title} subtitle={`${t.tabInbox} ${counts.inbox} · ${t.tabStaged} ${counts.staged} · ${t.tabSelected} ${counts.selected} · ${t.tabDismissed} ${counts.dismissed}`}>
    {#snippet actions()}
        <input
            class="b3-text-field lv-inbox-search-input"
            type="search"
            placeholder={i18n.settings?.searchPlaceholder ?? "搜索材料…"}
            aria-label="搜索材料"
            title="搜索材料 (/)"
            aria-keyshortcuts="/"
            spellcheck="false"
            autocomplete="off"
            bind:value={searchQuery}
            onkeydown={(e) => { if (isImeComposing(e)) return; if (e.key === "Escape" && searchQuery) { e.stopPropagation(); searchQuery = ""; } }}
        />
        <LvSegmented
            options={FILTERS.map(f => ({ value: f.id, label: `${t[f.labelKey]} (${counts[f.id]})` }))}
            value={filter}
            onchange={(id: string) => { filter = id as InboxStatus; checked = []; }}
            ariaLabel={t.filterGroupLabel}
        />
        <button
            class="b3-button b3-button--small b3-button--outline lv-btn-tool"
            title={`${allChecked ? t.unselectAll : t.selectAll} (a)`}
            aria-keyshortcuts="a"
            disabled={visible.length === 0}
            onclick={toggleAll}
        >
            <LvIcon name="check" size={12} />
            <span>{allChecked ? t.unselectAll : t.selectAll}</span>
        </button>
        <button
            class="b3-button b3-button--small b3-button--outline lv-btn-tool"
            title={`${t.refresh} (r)`}
            aria-keyshortcuts="r"
            onclick={refresh}
        >
            <LvIcon name="refresh" size={13} />
            <span>{t.refresh}</span>
        </button>
    {/snippet}

    {#if makeError}<div class="lv-inbox-error" role="alert" aria-live="assertive">{makeError}</div>{/if}
    {#if sourceError}
        <div class="lv-inbox-error" role="alert" aria-live="assertive">
            <span>{sourceError}</span>
            {#if sourceErrorId && !sourcePendingId}
                <button class="b3-button b3-button--small b3-button--outline lv-btn-tool" onclick={() => openSource(sourceErrorId)}><LvIcon name="refresh" size={12} /> <span>{t.retry ?? "重试"}</span></button>
            {/if}
        </div>
    {/if}
    {#if progressive && progressiveSnapshot && progressiveRows.length === 0}
        <section class="lv-progressive lv-progressive--empty" aria-label="渐进阅读队列">
            <div class="lv-progressive-empty">
                <LvIcon name="book" size={13} />
                <span class="lv-progressive-empty-title">{tx("c1252_cards_0166", "渐进阅读队列")}</span>
                <span class="ft__smaller ft__on-surface">{tx("c1252_cards_0167", "暂无摘录：在「文档温故」里选中文字点「摘录选中」，或在小驴拾遗里高亮摘录，都会排进这里；未确认前不占到期待办。")}</span>
            </div>
        </section>
    {/if}
    {#if progressive && progressiveSnapshot && progressiveRows.length > 0}
        <section class="lv-progressive" aria-label="渐进阅读队列">
            <button
                type="button"
                class="lv-progressive-head"
                aria-expanded={queueOpen}
                onclick={() => (queueOpen = !queueOpen)}
            >
                <LvIcon name="book" size={13} />
                <span class="lv-progressive-title">{tx("c1252_cards_0166", "渐进阅读队列")}</span>
                <LvChip tone="primary">{progressiveRows.length} {tx("c1252_cards_0168", "条待读")}</LvChip>
                {#if progressiveStats.pinned > 0}<LvChip tone="warn">{tx("c1252_cards_0169", "置顶")} {progressiveStats.pinned}</LvChip>{/if}
                {#if progressiveStats.confirmed > 0}<LvChip>{tx("c1252_cards_0170", "已确认")} {progressiveStats.confirmed}</LvChip>{/if}
                <span class="lv-progressive-hint ft__smaller ft__on-surface">{tx("c1252_cards_0171", "与 FSRS 隔离 · 粗摘录不占到期待办")}</span>
                <span class="lv-progressive-caret" aria-hidden="true">{queueOpen ? "收起" : "展开"}</span>
            </button>
            {#if queueError}<div class="lv-inbox-error" role="alert" aria-live="assertive">{queueError}</div>{/if}
            {#if queueOpen}
                <ul class="lv-progressive-list">
                    {#each progressiveRows as entry (entry.extract.id)}
                        <li class="lv-progressive-row" class:is-confirmed={entry.extract.status === "confirmed"}>
                            <div class="lv-progressive-main">
                                <div class="lv-progressive-text" title={entry.extract.content}>{plainSnippet(entry.extract.content)}</div>
                                <div class="lv-progressive-meta ft__smaller ft__on-surface">
                                    <span>{sourceLabel(entry.extract)}</span>
                                    <span aria-hidden="true">·</span>
                                    <span>{priorityLabel(entry.extract)}</span>
                                    {#if entry.overdueDays > 0}<span>{tx("c1252_cards_0172", "· 已放置")} {entry.overdueDays} {tx("c1252_cards_0173", "天")}</span>{/if}
                                    {#if entry.extract.sourceTitle}<span>· {entry.extract.sourceTitle}</span>{/if}
                                    {#if entry.extract.status === "confirmed"}<span>{tx("c1252_cards_0174", "· 已确认可转卡")}</span>{/if}
                                </div>
                            </div>
                            <div class="lv-progressive-actions">
                                {#if progressive.setPinned}
                                    <button
                                        class="b3-button b3-button--small lv-btn-ghost lv-btn-tool"
                                        class:is-on={entry.extract.pinned}
                                        aria-pressed={entry.extract.pinned}
                                        title={entry.extract.pinned ? "取消置顶" : "置顶（排到最前）"}
                                        onclick={() => togglePinned(entry.extract)}
                                    >
                                        <LvIcon name="star" size={12} />
                                        <span>{entry.extract.pinned ? "已置顶" : "置顶"}</span>
                                    </button>
                                {/if}
                                {#if progressive.setDemoted}
                                    <button
                                        class="b3-button b3-button--small lv-btn-ghost lv-btn-tool"
                                        class:is-off={entry.extract.demoted}
                                        aria-pressed={entry.extract.demoted}
                                        title={entry.extract.demoted ? "恢复排队" : "降权（排到末尾）"}
                                        onclick={() => toggleDemoted(entry.extract)}
                                    >
                                        <LvIcon name="swap" size={12} />
                                        <span>{entry.extract.demoted ? "已降权" : "降权"}</span>
                                    </button>
                                {/if}
                                {#if progressive.setPriority}
                                    <button
                                        class="b3-button b3-button--small lv-btn-ghost lv-btn-tool"
                                        title="手动优先级 +1"
                                        disabled={entry.extract.manualPriority >= 5}
                                        onclick={() => bumpPriority(entry.extract, 1)}
                                    >
                                        <span>{tx("c1252_cards_0175", "优先级 +")}</span>
                                    </button>
                                    <button
                                        class="b3-button b3-button--small lv-btn-ghost lv-btn-tool"
                                        title="手动优先级 -1"
                                        disabled={entry.extract.manualPriority <= -5}
                                        onclick={() => bumpPriority(entry.extract, -1)}
                                    >
                                        <span>{tx("c1252_cards_0176", "优先级 −")}</span>
                                    </button>
                                {/if}
                                {#if progressive.confirm && entry.extract.status === "rough"}
                                    <button
                                        class="b3-button b3-button--small b3-button--outline lv-btn-tool"
                                        title="确认这条摘录可以转成复习卡（确认本身不入组）"
                                        onclick={() => confirmExtract(entry.extract)}
                                    >
                                        <LvIcon name="check" size={12} />
                                        <span>{tx("c1252_cards_0177", "确认可转卡")}</span>
                                    </button>
                                {/if}
                                {#if progressive.promote}
                                    <button
                                        class="b3-button b3-button--small lv-btn-primary lv-btn-tool"
                                        title="生成标准 V2 卡并进入 3.9 FSRS（保留来源引用）"
                                        disabled={queueBusyId === entry.extract.id || entry.extract.status === "rough"}
                                        onclick={() => promoteExtract(entry.extract)}
                                    >
                                        <LvIcon name="cards" size={12} />
                                        <span>{queueBusyId === entry.extract.id ? "转卡中…" : "转标准卡"}</span>
                                    </button>
                                {/if}
                                {#if progressive.dismiss}
                                    <button
                                        class="b3-button b3-button--small lv-btn-ghost lv-btn-tool"
                                        title="移出渐进阅读队列"
                                        onclick={() => dismissExtract(entry.extract)}
                                    >
                                        <LvIcon name="ban" size={12} />
                                        <span>{tx("c1252_cards_0164", "移出")}</span>
                                    </button>
                                {/if}
                            </div>
                        </li>
                    {/each}
                </ul>
            {/if}
        </section>
    {/if}

    {#if visible.length === 0}
        <LvEmpty text={t.empty} />
    {:else}        {#if checked.length > 0}
            <div class="lv-glass lv-batchbar">
                <LvChip tone="primary">{t.selectedCount.replace("${n}", String(checked.length))}</LvChip>
                <div class="fn__flex-1"></div>
                {#if filter === "inbox"}
                    <button class="b3-button b3-button--outline lv-btn-tool" disabled={making} onclick={() => applyStatus("staged")}><LvIcon name="inbox" size={12} /> <span>{t.stage}</span></button>
                    <button class="b3-button b3-button--outline lv-btn-tool" disabled={making} onclick={() => applyStatus("selected")}><LvIcon name="check" size={12} /> <span>{t.select}</span></button>
                    <button class="b3-button b3-button--outline lv-btn-tool" disabled={making} onclick={() => applyStatus("dismissed")}><LvIcon name="close" size={12} /> <span>{t.dismiss}</span></button>
                {:else if filter === "staged"}
                    <button class="b3-button b3-button--outline lv-btn-tool" disabled={making} onclick={() => applyStatus("selected")}><LvIcon name="check" size={12} /> <span>{t.select}</span></button>
                    <button class="b3-button b3-button--outline lv-btn-tool" disabled={making} onclick={() => applyStatus("dismissed")}><LvIcon name="close" size={12} /> <span>{t.dismiss}</span></button>
                    <button class="b3-button b3-button--outline lv-btn-tool" disabled={making} onclick={() => applyStatus("inbox")}><LvIcon name="chevron-left" size={12} /> <span>{t.back}</span></button>
                {:else if filter === "selected"}
                    <button class="b3-button lv-btn-primary lv-btn-tool" disabled={making} onclick={sendToCards}><LvIcon name="cards" size={12} /> <span>{t.sendToCards}</span></button>
                    <button class="b3-button b3-button--outline lv-btn-tool" disabled={making} onclick={undoSel}><LvIcon name="refresh" size={12} /> <span>{t.undoSelection}</span></button>
                {:else}
                    <button class="b3-button b3-button--outline lv-btn-tool" disabled={making} onclick={() => applyStatus("inbox")}><LvIcon name="refresh" size={12} /> <span>{t.restore}</span></button>
                    <button class="b3-button b3-button--outline lv-btn-tool" style="color: var(--lv-color-danger)" disabled={making} onclick={removeChecked}><LvIcon name="trash" size={12} /> <span>{t.remove}</span></button>
                {/if}
                <button class="b3-button b3-button--small lv-btn-tool" disabled={making} onclick={() => (checked = [])}><span>{t.batchCancel}</span></button>
            </div>
        {/if}
        <div class="lv-list">
            {#each visible as item (item.blockID)}
                <div class="lv-row" class:lv-row--selected={checkedSet.has(item.blockID)}>
                    <input
                        type="checkbox"
                        class="lv-check"
                        aria-label={t.selectItem}
                        checked={checkedSet.has(item.blockID)}
                        onclick={(e: Event) => { e.stopPropagation(); toggle(item.blockID); }}
                    />
                    <button type="button" class="lv-content" onclick={() => toggle(item.blockID)}>
                        {#if titles.has(item.blockID)}
                            <div class="lv-text" title={titleOf(item)}>{snippetOf(item)}</div>
                        {:else}
                            <div class="lv-text"><LvSkeleton shape="row" count={1} height={14} /></div>
                        {/if}
                        <div class="lv-meta ft__smaller ft__on-surface">{new Date(item.addedAt).toLocaleString()}</div>
                    </button>
                    <button
                        class="b3-button b3-button--small lv-btn-ghost lv-btn-tool"
                        title={t.openSource}
                        disabled={Boolean(sourcePendingId)}
                        aria-busy={sourcePendingId === item.blockID}
                        onclick={(e: Event) => { e.stopPropagation(); void openSource(item.blockID); }}
                    >
                        <LvIcon name="eye" size={12} />
                        <span>{sourcePendingId === item.blockID ? (t.opening ?? "打开中…") : t.openSource}</span>
                    </button>
                </div>
            {/each}
        </div>
    {/if}
</LvPage>

<LvLive message={live} />

<style>
    .b3-button {
        touch-action: manipulation;
        user-select: none;
        -webkit-user-select: none;
        &:focus-visible {
            outline: none;
            box-shadow: var(--lv-focus-ring);
        }
    }
    .lv-inbox-search-input {
        width: 160px;
        height: 28px;
        padding: 0 calc(var(--lv-space-unit) * 5);
        border-radius: var(--lv-r-pill);
        font-size: var(--lv-type-control-size);
        touch-action: manipulation;
        transition: border-color var(--lv-dur-1) var(--lv-ease), box-shadow var(--lv-dur-2) var(--lv-ease);
        &:focus-visible,
        &:focus {
            outline: none;
            border-color: var(--lv-color-brand);
            box-shadow: var(--lv-focus-ring);
        }
    }
    .lv-inbox-error {
        color: var(--lv-color-danger);
        background: var(--lv-danger-soft);
        border: 1px solid var(--lv-danger-border);
        border-radius: var(--lv-r-m);
        padding: var(--lv-sp-2) var(--lv-sp-3);
        margin-bottom: var(--lv-sp-3);
        font-size: var(--lv-type-body-size);
        display: flex;
        align-items: center;
        gap: var(--lv-sp-2);
        max-width: 48em;
        text-wrap: pretty;
        line-height: var(--lv-lh-reading, 1.65);
    }
    /* ---- WO-09 渐进阅读队列（与 FSRS 隔离的独立轮转） ---- */
    .lv-progressive {
        margin-bottom: var(--lv-sp-3);
        border: 1px solid var(--lv-border);
        border-radius: var(--lv-r-m);
        background: var(--lv-color-surface);
        box-shadow: var(--lv-shadow-1);
        overflow: hidden;
    }
    .lv-progressive-head {
        width: 100%;
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: var(--lv-sp-2);
        min-height: 44px;
        padding: var(--lv-sp-2) var(--lv-sp-3);
        border: 0;
        border-radius: var(--lv-r-m) var(--lv-r-m) 0 0;
        background: color-mix(in srgb, var(--lv-primary-soft) 42%, var(--lv-color-surface));
        color: var(--lv-color-text);
        font-size: var(--lv-type-body-size);
        font-weight: var(--lv-fw-emphasis);
        text-align: left;
        cursor: pointer;
        touch-action: manipulation;
        user-select: none;
        -webkit-user-select: none;
        &:focus-visible {
            outline: none;
            box-shadow: var(--lv-focus-ring);
        }
    }
    .lv-progressive-title { flex: 0 0 auto; }
    /* 空态：入口要看得见，否则用户永远不知道摘录去哪了 */
    .lv-progressive-empty {
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: var(--lv-sp-2);
        min-height: 44px;
        padding: var(--lv-sp-2) var(--lv-sp-3);
        color: var(--lv-color-text-muted);
        line-height: var(--lv-lh-reading, 1.65);
        text-wrap: pretty;
    }
    .lv-progressive-empty-title {
        flex: 0 0 auto;
        color: var(--lv-color-text);
        font-size: var(--lv-type-body-size);
        font-weight: var(--lv-fw-emphasis);
    }
    .lv-progressive-hint { flex: 1 1 12em; min-width: 0; font-weight: var(--lv-fw-normal); }
    .lv-progressive-caret {
        flex: 0 0 auto;
        color: var(--lv-color-text-muted);
        font-size: var(--lv-type-meta-size);
        font-weight: var(--lv-fw-normal);
    }
    .lv-progressive-list {
        list-style: none;
        margin: 0;
        padding: var(--lv-sp-2) var(--lv-sp-3) var(--lv-sp-3);
        display: flex;
        flex-direction: column;
        gap: var(--lv-sp-2);
    }
    .lv-progressive-row {
        display: flex;
        align-items: flex-start;
        justify-content: space-between;
        flex-wrap: wrap;
        gap: var(--lv-sp-2);
        padding: var(--lv-sp-2) var(--lv-sp-3);
        border: 1px solid var(--lv-border);
        border-radius: var(--lv-r-s);
        background: var(--lv-color-surface);
        transition: border-color var(--lv-dur-2) var(--lv-ease), box-shadow var(--lv-dur-2) var(--lv-ease);
        &:hover {
            border-color: var(--lv-border-strong);
            box-shadow: var(--lv-shadow-1);
        }
    }
    .lv-progressive-row.is-confirmed {
        border-color: var(--lv-primary-border);
        background: color-mix(in srgb, var(--lv-primary-soft) 24%, var(--lv-color-surface));
    }
    .lv-progressive-main { flex: 1 1 18em; min-width: 0; }
    .lv-progressive-text {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        line-height: var(--lv-lh-reading, 1.65);
    }
    .lv-progressive-meta {
        display: flex;
        flex-wrap: wrap;
        gap: calc(var(--lv-space-unit) * 1.5);
        margin-top: calc(var(--lv-space-unit) * 1);
        font-variant-numeric: tabular-nums;
    }
    .lv-progressive-actions {
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: calc(var(--lv-space-unit) * 1.5);
    }
    .lv-progressive-actions .b3-button { min-height: 32px; }
    .lv-progressive-actions .is-on { color: var(--lv-color-brand); }
    .lv-progressive-actions .is-off { color: var(--lv-color-text-muted); }

    .lv-batchbar {
        position: sticky;
        top: var(--lv-sp-2);
        z-index: var(--lv-z-review-peek);
        display: flex;
        align-items: center;
        gap: var(--lv-sp-2);
        flex-wrap: wrap;
        padding: calc(var(--lv-space-unit) * 3) var(--lv-sp-3);
        border: 1px solid var(--lv-primary-border);
        border-radius: var(--lv-r-m);
        background: var(--lv-primary-soft);
        box-shadow: var(--lv-shadow-2), var(--lv-inset-shine);
        margin-bottom: var(--lv-sp-3);
        animation: lv-modal-pop var(--lv-dur-1) var(--lv-ease);

        @supports (backdrop-filter: blur(10px)) or (-webkit-backdrop-filter: blur(10px)) {
            background: color-mix(in srgb, var(--lv-primary-soft) 85%, var(--lv-color-surface));
            backdrop-filter: blur(10px) saturate(1.15);
            -webkit-backdrop-filter: blur(10px) saturate(1.15);
        }
    }
    .lv-list {
        display: flex;
        flex-direction: column;
        gap: var(--lv-sp-2);
    }
    .lv-row {
        display: flex;
        align-items: center;
        gap: var(--lv-sp-3);
        padding: var(--lv-sp-3) var(--lv-sp-4);
        background: var(--lv-color-surface);
        border: 1px solid var(--lv-border);
        border-radius: var(--lv-r-l);
        box-shadow: var(--lv-shadow-1);
        content-visibility: auto;
        contain-intrinsic-size: 0 52px;
        transition: border-color var(--lv-dur-2) var(--lv-ease),
            box-shadow var(--lv-dur-2) var(--lv-ease),
            transform var(--lv-dur-1) var(--lv-ease);
        position: relative;
        cursor: default;
    }
    .lv-row:hover {
        transform: translateY(-1px);
        border-color: var(--lv-border-strong);
        box-shadow: var(--lv-shadow-2);
    }
    .lv-row--selected {
        background: color-mix(in srgb, var(--lv-primary-soft) 40%, var(--lv-color-surface));
        border-color: var(--lv-primary-border);
    }
    .lv-row--selected::before {
        content: "";
        position: absolute;
        left: 0;
        top: 0;
        bottom: 0;
        width: 3px;
        border-radius: var(--lv-r-m) 0 0 var(--lv-r-m);
        background: var(--lv-color-brand);
    }
    .lv-check { cursor: pointer; }
    .lv-content {
        flex: 1;
        min-width: 0;
        padding: 0;
        border: 0;
        background: transparent;
        color: inherit;
        font: inherit;
        text-align: left;
        cursor: pointer;
        touch-action: manipulation;
        user-select: none;
        -webkit-user-select: none;
    }
    .lv-content:focus-visible {
        outline: none;
        box-shadow: var(--lv-focus-ring);
        border-radius: var(--lv-r-s);
    }
    .lv-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .lv-meta { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-variant-numeric: tabular-nums; }

    @media (max-width: 740px) {
        .lv-batchbar {
            flex-wrap: nowrap;
            overflow-x: auto;
            max-width: 100%;
            box-sizing: border-box;
            scrollbar-width: none;
            -webkit-overflow-scrolling: touch;
            &::-webkit-scrollbar { display: none; }
            .fn__flex-1 { display: none; }
            > * { flex: 0 0 auto; white-space: nowrap; }
        }
        .lv-row { flex-wrap: wrap; }
        .lv-row > .b3-button { margin-left: calc(var(--lv-space-unit) * 14); }
        /* 移动端：队列说明让位给操作按钮；按钮换行而不是横向裁切，触控区 ≥44px */
        .lv-progressive-hint { display: none; }
        .lv-progressive-main { flex-basis: 100%; }
        .lv-progressive-actions {
            width: 100%;
            flex-wrap: wrap;
            overflow: visible;
        }
        .lv-progressive-actions .b3-button {
            min-height: 44px;
            flex: 1 1 auto;
        }
    }
    @media (max-width: 420px) {
        .lv-row {
            padding: var(--lv-sp-2) var(--lv-sp-3);
            gap: var(--lv-sp-2);
            .lv-content { flex-basis: calc(100% - 28px); }
            > .b3-button { width: calc(100% - 28px); margin-left: 28px; }
        }
    }
</style>

