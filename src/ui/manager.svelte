<script lang="ts">
  import { isImeComposing } from "@/libs/core/lv-ime";
  import { resolvePortalRoot, safeCopyText } from "@/libs/core/lv-window-bus";
    import { computeVirtualRange, createVirtualListState } from "@/libs/core/lv-virtual-list";
    import { onMount, tick, untrack } from "svelte";
    import { openTab } from "siyuan";
    import * as siyuanApi from "@/api/siyuan";
    import { extractDecksFromIal } from "@/core/deck-management";
    import {
        buildDeckTree,
        buildDeckTreeCardCounts,
        getDeckSubtreeIDs,
        normalizeDeckOrderMap,
        normalizeDeckParentMap,
        replayDeckMoveOnLatest,
        type DeckCardMembership,
        type DeckDropZone,
        type DeckOrderMap,
        type DeckParentMap,
    } from "@/core/deck-tree";
    import DeckTreePanel from "./deck-tree-panel.svelte";
    import { DeckTreeEpochCache } from "./deck-tree-cache";
    import { emitDeckListChanged } from "@/core/deck-list-events";
    import {
        CARD_DRAG_MIME,
        DECK_DRAG_MIME,
        buildCardDragPayload,
        buildCardDropUndo,
        dragGhostLabel,
        encodeDragPayload,
        executeCardDrop,
        executeCardDropUndo,
        parseCardDragPayload,
        parseDeckDragPayload,
        planCardDrop,
    } from "@/core/card-drag";
    import { safeDocTitleFromHPath, showDocTreeNativeMenu } from "@/libs/lv-notice-kit";
    import { showMessage } from "@/libs/notice";
    import { getRiffCards, getRiffDecks, createRiffDeck, removeRiffCards, resetRiffCards, type SearchBlock, type RiffDeck } from "@/api/riff";
    import {
        probeCardsByBlocks,
        listDecksDualTrack,
        queryCardsDualTrack,
        manageV2CardsSafe,
        createReviewSetOrRiffDeck,
        setV2ReviewSetMembershipsSafe,
        hasV2TransportAvailable,
        setV2CardFlag,
        setV2CardPreset,
        clearV2CardPreset,
        unburyV2Cards,
        listV2SchedulerPresets,
        listV2CardTags,
        saveV2CardTag,
        assignV2CardTags,
        saveV2NotebookStudyPolicy,
        type V2NativePreset,
        type V2NativeTag,
    } from "@/api/v2-adapter";
    import { type FlashcardV2State } from "@/api/v2-contract";
    import * as dueSharedApi from "@/api/due-shared";
    import { invalidateDueCache } from "@/api/due-shared";

    const getSqlQueryFn = () => (Object.prototype.hasOwnProperty.call(siyuanApi, "sqlQuery") ? (siyuanApi as any).sqlQuery : undefined) as ((sql: string) => Promise<any[]>) | undefined;
    const getBlockAttrsFn = () => (Object.prototype.hasOwnProperty.call(siyuanApi, "getBlockAttrs") ? (siyuanApi as any).getBlockAttrs : undefined) as ((id: string) => Promise<Record<string, string>>) | undefined;
    const getSetBlockAttrsFn = () => (Object.prototype.hasOwnProperty.call(siyuanApi, "setBlockAttrs") ? (siyuanApi as any).setBlockAttrs : undefined) as ((id: string, attrs: Record<string, string | null>) => Promise<void>) | undefined;
    const getAddRiffCardsFn = () => (Object.prototype.hasOwnProperty.call(dueSharedApi, "addRiffCards") ? (dueSharedApi as any).addRiffCards : undefined) as ((deckID: string, blockIDs: string[]) => Promise<unknown>) | undefined;
    const getEnrollDualTrackFn = () => (Object.prototype.hasOwnProperty.call(dueSharedApi, "enrollCardsDualTrack") ? (dueSharedApi as any).enrollCardsDualTrack : undefined) as ((opts: any) => Promise<unknown>) | undefined;
    // V2 queryCards 是全局 latest-wins：主列表、标签目录、卡组计数并发会互相取消。
    // 管理器内统一串行，既保持既有“主列表先于标签目录”的约束，也让树计数稳定。
    let v2QueryQueue: Promise<unknown> = Promise.resolve();
    function runV2Query<T>(task: () => Promise<T>): Promise<T> {
        const next = v2QueryQueue.then(task, task);
        v2QueryQueue = next.then(() => undefined, () => undefined);
        return next;
    }
    import { friendlyError } from "@/api/errors";
    import { confirmDialog } from "@/libs/dialog";
    import { trapFocus } from "@/libs/focus-trap";
    import { parseManagerView } from "@/core/settings";
    import { readBlockQuestionTitle } from "@/core/block-attributes";
    import { shouldHandleWindowShortcut } from "@/core/review-shortcuts";

    let pageRootEl = $state<HTMLElement | null>(null);
    import { srExportLine, composeSrExport } from "@/core/obsidian-import";
    import { isSequenceCard } from "@/core/sequence-card";
    import { localDate } from "@/core/revlog";
    import CardDetail from "./card-detail.svelte";
    import LvPage from "./kit/LvPage.svelte";
    import LvEmpty from "./kit/LvEmpty.svelte";
    import LvError from "./kit/LvError.svelte";
    import LvSkeleton from "./kit/LvSkeleton.svelte";
    import LvChip from "./kit/LvChip.svelte";
    import LvIcon from "./kit/LvIcon.svelte";

    export interface ManagerCtx {
        i18n: any;
        /** 2026-12-10 走查修复（P1-1）：复习模块关闭时隐藏卡组内复习入口 */
        modules?: Record<string, boolean> | null;
        /** BI-14：界面模式（simple=隐藏高级批量操作；显示性控制，不删配置） */
        uiMode?: "simple" | "advanced";
        /** BI-17：管理器视图状态持久化（可选——旧宿主不传则不恢复筛选） */
        view?: { initial: string | null; save: (v: string) => void };
        app: any;
        getV2State?: () => FlashcardV2State | null;
        openDoc?: (id: string, zoomIn?: boolean) => void;
        openOnboarding?: () => void;
        savedFilters: () => { name: string; filter: string }[];
        saveFilter: (name: string, filter: string) => void;
        /** T05 分面（docs/40）：块学习记录与关联疑问（可选——旧宿主不传则分面显示空态） */
        getBlockHistory?: (blockID: string) => { rating: number; ts: number; dur: number | null }[];
        getBlockIssues?: (blockID: string) => { addedAt: number; status: string }[];
        /** T05 内容版本快照（最新在前；可选——旧宿主不传则不显示版本） */
        contentVersionsOf?: (blockID: string) => { md: string; at: number; via: "editor" | "ai"; accepted?: boolean }[];
        /** T05：用户核对确认某版本 */
        acceptContentAt?: (blockID: string, at: number) => void | Promise<void>;
        deleteFilter: (name: string) => void;
        getLeechCards: () => { blockID: string; lapses: number }[];
        /** 星标收藏卡片 ID 集合（对标 Quizlet Starred / Anki Flagged） */
        getStarredCardIDs?: () => string[];
        toggleStarCard?: (blockID: string) => Promise<boolean>;
        /** 暂停状态读写（Track A 与 today-suspend / custom-lv-dismissed 对齐） */
        isSuspendedCard?: (cardID: string) => boolean;
        suspendCards?: (cardIDs: string[]) => Promise<void>;
        unsuspendCards?: (cardIDs: string[]) => Promise<void>;
        /** 状态过滤（M6·FR2）：新卡=本地 revlog 无记录 */
        isNewBlock: (blockID: string) => boolean;
        /** 遗忘次数映射（272）：lapses 排序用 */
        getLapsesMap: () => Record<string, number>;
        /** 今日到期块 ID 清单（内核到期卡片，含 blockID） */
        getDueBlockIDs: () => Promise<string[]>;
        /** 订阅跨前端存储重载事件，自动刷新当前分页与到期筛选 */
        onStoresChanged?: (cb: () => void) => () => void;
        /** 订阅评分事件，保持卡片状态/到期筛选与总览同一时点 */
        onReviewed?: (cb: () => void) => () => void;
        /** BK-2：关系视图/增删（v0.123.0；可选——旧宿主不传则详情不显示关系区） */
        relationsOfBlock?: (blockID: string) => { relation: { from: string; to: string; type: string; createdAt: number }; direction: "outgoing" | "incoming" }[];
        addRelation?: (from: string, to: string, type: string) => void;
        removeRelation?: (from: string, to: string, type: string) => void;
        detachCards?: (blockIDs: string[]) => Promise<void> | void;
        /** BK-1：知识对象快照与操作（可选——旧宿主不传则详情不显示知识对象区） */
        ko?: {
            snapshot: (blockID: string) => { registered: boolean; fact: string; instances: { cardID: string; cardType: string; capability: string | null; disabled: boolean }[] };
            register: (blockID: string, fact: string) => void | Promise<void>;
            toggle: (blockID: string, cardID: string, disabled: boolean) => void | Promise<void>;
            remove: (blockID: string, cardID: string) => void | Promise<void>;
            derive: (blockID: string, cardType: string) => Promise<void>;
        };
        /** BI-5/6/7：内容状态生命周期（可选——旧宿主不传则详情不显示内容状态区） */
        lc?: {
            snapshot: (blockID: string) => import("@/core/content-lifecycle").ContentLifecycle | null;
            open: (blockID: string) => void | Promise<void>;
            transition: (blockID: string, to: import("@/core/content-lifecycle").ContentState, reason: string) => boolean | Promise<boolean>;
            /** cram=false 正式复习 / true 练习（突击）模式；blockID 传入时记 BI-3 卡片入口 */
            openReview: (cram: boolean, blockID?: string) => void;
            makeCards: (blockID: string, content: string) => void;
        };
        /** BX-2 W2：卡片内容读写（可选——旧宿主不传则详情不显示编辑入口） */
        blockContent?: (blockID: string) => Promise<string | null>;
        saveBlockContent?: (blockID: string, md: string) => Promise<boolean | string>;
        /** 内容保存并回读预览后通知宿主（维护页可借此返回并重新扫描）。 */
        onCardContentSaved?: (blockID: string) => void | Promise<void>;
        deckScope?: { id: string; name: string } | null;
        clearDeckScope?: () => void;
        /** 卡组树父子映射（deckID → parentDeckID）；未提供时只在本页生效。 */
        deckParentMap?: DeckParentMap;
        /** 卡组树同级排序（父 key（根层 ""）→ 有序子 deckID）；未提供时只在本页生效。 */
        deckOrderMap?: DeckOrderMap;
        /** 持久化卡组树父子映射；失败时应抛错，由本页回滚。 */
        saveDeckParentMap?: (map: DeckParentMap) => void | Promise<void>;
        /** 持久化卡组树同级排序；失败时应抛错，由本页回滚。 */
        saveDeckOrderMap?: (map: DeckOrderMap) => void | Promise<void>;
        /** 原子持久化父子映射 + 同级排序（拖拽同时改两者）；失败时应抛错，由本页回滚。 */
        saveDeckTreeLayout?: (layout: { parentMap: DeckParentMap; orderMap: DeckOrderMap }) => void | Promise<void>;
        /** 保存前读取磁盘最新层级（跨窗口合并）；失败时回退到内存 getter。 */
        readLatestDeckTreeLayout?: () => Promise<{ parentMap: DeckParentMap; orderMap: DeckOrderMap }>;
        openDecksTab?: () => void;
        openReviewScope?: (scope: string, cram?: boolean) => void;
        /** 维护页定点打开的卡片；只读导航参数，不改变筛选或调度。 */
        initialBlockID?: string;
        onInitialBlockConsumed?: () => void;
        /** 3.9 加密本准入：批量块被拒时返回提示文案（"" = 放行）。旧宿主不传则不拦。 */
        encryptedBlocksBlockedText?: (blockIDs: readonly string[]) => Promise<string>;
    }

    let { ctx }: { ctx: ManagerCtx } = $props();
    const t = $derived(ctx.i18n);
    // 详情面板 i18n 视图矫正（v0.206.12）：relations 实际在 review.relations（v0.11x 起的组路径漂移），
    // 面板内 34 处 t.relations/t.lc/t.editor 直读不改——在此构造兼容视图，缺组回落顶层
    const detailT = $derived.by(() => {
        const i = ctx.i18n as any;
        return new Proxy(i, {
            get(target, key: string) {
                if (key === "relations" && !target.relations) return target.review?.relations;
                return target[key];
            },
        });
    });

    const PAGE_SIZE = 20;
    let loading = $state(true);
    let page = $state(1);
    let viewReady = $state(false);
    let disposed = false;
    let restorePositionOnLoad = false;
    let restoreScrollTop = 0;
    let restoreFocusId = "";
    /** T-P1-05：切页返回时待恢复的已选行键（首次加载后与当前页行求交） */
    let pendingRestoreSelected: string[] | null = null;
    let liveScrollTop = 0;
    let focusedControlId = "";
    let viewSaveTimer: ReturnType<typeof setTimeout> | null = null;
    const lapsesMap = $derived(ctx.getLapsesMap ? ctx.getLapsesMap() : {});
    let total = $state(0);
    let pageCount = $state(1);
    let blocks: SearchBlock[] = $state([]);
    let errorMsg = $state("");
    let filterText = $state("");
    /** 防抖后的过滤词（548）：输入停顿 200ms 才触发过滤重算 */
    let deferredFilter = $state("");
    let filterDirty = $state(false);
    let filterTimer: ReturnType<typeof setTimeout> | null = null;
    let starTogglingSet = $state<Set<string>>(new Set());
    let starredSet = $state<Set<string>>(untrack(() => new Set(ctx.getStarredCardIDs?.() ?? [])));
    $effect(() => {
        const dirty = filterDirty;
        const nextFilter = filterText;
        if (filterTimer) { clearTimeout(filterTimer); }
        if (!dirty) return;
        filterTimer = setTimeout(() => {
            deferredFilter = nextFilter;
            // 搜索仅作用于内核返回的当前分页；切词后回到第 1 页并重新取数。
            page = 1;
            resetScrollPosition();
            filterDirty = false;
            void load(false);
        }, 200);
        return () => { if (filterTimer) { clearTimeout(filterTimer); } };
    });
    let sortMode = $state<"default" | "path" | "content" | "lapses">("default");
    let leechOnly = $state(false);
    let starredOnly = $state(false);
    let statusFilter = $state<"all" | "new" | "review" | "due" | "suspended">("all");
    let cardTypeFilter = $state<"all" | "outline-cloze" | "superblock" | "attr-qa" | "sequence" | "doc-review" | "occlusion" | "choice" | "typed-answer">("all");
    let tagFilter = $state("");
    /**
     * WO-06：V2「1 个源块 N 张卡」的呈现方式。
     * - `source`（默认）：按卡源折叠，一块一行（旧行为，键盘/拖拽/详情都以块为单位）；
     * - `card`：平铺单卡，一张卡一行，同源兄弟卡不再被吞，可分别暂停/旗标/删除。
     * 只有 V2 Active 且拿到 cardID 的行才可能平铺，V1 永远等价于折叠。
     */
    let groupMode = $state<"source" | "card">("source");
    /** 3.9 原生标签 ID → 名称；queryCards 只返回 tagID，展示/筛选统一转名称。 */
    let nativeTagNameByID = $state<Record<string, string>>({});

    /** 当前页里同一个源块的行数（平铺模式下列表就是「卡」的粒度，用户需要知道同源有几张）。 */
    function siblingCardCount(b: SearchBlock): number {
        const bid = String(b.id ?? "");
        if (!bid) return 1;
        return (blocks as SearchBlock[]).filter(x => String(x.id ?? "") === bid).length;
    }

    function resolveTagFilterID(): string {
        const name = tagFilter.trim();
        if (!name) return "";
        for (const [id, tagName] of Object.entries(nativeTagNameByID)) {
            if (tagName === name) return id;
        }
        return tagFilter;
    }

    /** 行内 cardID（V2 才有；V1 行没有）。 */
    function rowCardID(b: SearchBlock | null | undefined): string {
        const rc = (b as any)?.riffCard;
        return String(rc?.cardID ?? rc?.id ?? "").trim();
    }

    /**
     * 列表行身份（选择/React key/批量操作的唯一键）。
     * 折叠模式恒等于 blockID（与历史行为 100% 一致）；平铺模式用 cardID，
     * 这样同源多卡可以各自被选中、各自被操作。
     */
    function rowKeyOf(b: SearchBlock): string {
        if (groupMode === "card") {
            const cid = rowCardID(b);
            if (cid) return cid;
        }
        return String(b.id ?? "");
    }

    /** 行键 → 当前页的行对象（平铺模式同一块可能有多行，必须按行取）。 */
    function selectedRow(key: string): SearchBlock | null {
        for (const b of blocks as SearchBlock[]) {
            if (rowKeyOf(b) === key) return b;
        }
        return null;
    }

    /** 把行键还原成块 ID（V1 操作、拖拽载荷、detachCards 仍以块为单位）。 */
    function rowKeysToBlockIDs(keys: readonly string[]): string[] {
        const blockByKey = new Map<string, string>();
        for (const b of blocks as SearchBlock[]) {
            const key = rowKeyOf(b);
            const id = String(b.id ?? "");
            if (key && id) blockByKey.set(key, id);
        }
        const out: string[] = [];
        for (const key of keys) {
            const id = blockByKey.get(key) ?? key;
            if (id && !out.includes(id)) out.push(id);
        }
        return out;
    }

    /**
     * WO-06 空态根因 1：切换卡组作用域（含宿主 deckScope 变化）时必须清掉上一个作用域的
     * 结果型筛选（搜索词/状态/卡型/标签/易混淆/星标），否则新卡组会被旧筛选过滤成 0 张假空态。
     */
    function resetResultFilters(): void {
        filterText = "";
        deferredFilter = "";
        filterDirty = false;
        if (filterTimer) { clearTimeout(filterTimer); filterTimer = null; }
        statusFilter = "all";
        cardTypeFilter = "all";
        tagFilter = "";
        leechOnly = false;
        starredOnly = false;
        pickedSaved = "";
        page = 1;
    }

    /** 卡源类型（V2 原生 sourceType）：卡型筛选的主依据，含图片遮挡等原生高级卡源。 */
    function rowSourceType(b: SearchBlock): string {
        const rc = (b as any)?.riffCard;
        return String(rc?.sourceType ?? (b as any)?.sourceType ?? "").trim().toLowerCase();
    }

    function matchesCardType(b: SearchBlock, type: string): boolean {
        const st = rowSourceType(b);
        switch (type) {
            case "occlusion":
                return /^(image-)?occlusion$/.test(st)
                    || blockMatchesAttr(b, "custom-lv-card-type", "occlusion")
                    || blockMatchesAttr(b, "custom-lv-occlusion", "true")
                    || /lv-occlusion=/.test(String((b as any).ial ?? ""));
            case "choice":
                return /^(single|multi|multiple)?-?choice$/.test(st)
                    || st.includes("choice")
                    || blockMatchesAttr(b, "custom-lv-card-type", "choice")
                    || blockMatchesAttr(b, "custom-exam-type", "choice");
            case "typed-answer":
                return st.includes("typed") || st.includes("input-answer")
                    || blockMatchesAttr(b, "custom-lv-card-type", "typed-answer");
            default:
                return false;
        }
    }    let catalogTags = $state<string[]>([]);
    let tagCatalogScopeKey = "";
    let tagCatalogSeq = 0;
    let dueSet = $state(new Set<string>());
    let loadSeq = 0;  // AR-6：分页/刷新请求序号
    let dueSeq = 0;   // AR-6：到期清单请求序号
    let dueLoading = $state(false);
    let dueError = $state("");
    let savedList = $state<{ name: string; filter: string }[]>([]);
    let pickedSaved = $state("");
    let selected: string[] = $state([]);
    let batchBusy = $state<"remove" | "reset" | "suspend" | "unsuspend" | null>(null);
    let batchError = $state("");
    let detail: SearchBlock | null = $state(null);
    let detailRelations: { relation: { from: string; to: string; type: string; createdAt: number }; direction: "outgoing" | "incoming" }[] = $state([]);
    let detailKo: { registered: boolean; fact: string; instances: { cardID: string; cardType: string; capability: string | null; disabled: boolean }[] } | null = $state(null);
    let detailVersions: { md: string; at: number; via: "editor" | "ai"; accepted?: boolean }[] = $state([]);
    let detailLc: import("@/core/content-lifecycle").ContentLifecycle | null = $state(null);
    let initialDetailOpened = "";
    let detailRequestSeq = 0;
    let deckBackdropPointerDown = false;
    let storesChangedTimer: ReturnType<typeof setTimeout> | null = null;
    // svelte-ignore state_referenced_locally -- Hub creates a fresh Manager for each deck route.
    let deckScope = $state(ctx.deckScope ?? null);

    // 卡组树 Phase 1：父子映射只做插件侧元数据，所有计数/列表按 blockID 去重。
    let availableDecks = $state<RiffDeck[]>([]);
    // svelte-ignore state_referenced_locally -- ctx 是宿主的稳定配置入口，仅取初值。
    let deckParentMap = $state<DeckParentMap>(normalizeDeckParentMap(ctx.deckParentMap));
    // svelte-ignore state_referenced_locally -- 同上，仅取初值。
    let deckOrderMap = $state<DeckOrderMap>(normalizeDeckOrderMap(ctx.deckOrderMap));
    const deckTree = $derived(buildDeckTree(availableDecks, deckParentMap, deckOrderMap));
    let treeExpandedIDs = $state<Set<string>>(new Set());
    let treeRootsExpanded = false;
    let treeDrawerOpen = $state(false);
    let deckMemberships = $state<DeckCardMembership[]>([]);
    let deckCountsLoaded = $state(false);
    let deckCountsLoading = $state(false);
    let deckCountsError = $state("");
    let deckCountsSeq = 0;
    let treeMoveDeckID = $state("");
    let treeMoveParentID = $state("");
    let treeMoveBusy = $state(false);
    let treeMoveError = $state("");
    const subtreeCache = new DeckTreeEpochCache<string, SearchBlock[]>();
    const deckBlocksCache = new DeckTreeEpochCache<string, SearchBlock[]>();
    const deckCounts = $derived(
        deckCountsLoaded ? buildDeckTreeCardCounts(deckTree, deckMemberships) : null,
    );
    const deckMembershipMap = $derived.by(() => {
        const out = new Map<string, string[]>();
        for (const item of deckMemberships) {
            const list = out.get(item.blockID) ?? [];
            if (!list.includes(item.deckID)) list.push(item.deckID);
            out.set(item.blockID, list);
        }
        return out;
    });
    const deckNameByID = $derived(new Map(availableDecks.map(d => [d.id, d.name])));

    function stripHtml(html: string): string {
        if (!html) return "";
        return html.replace(/<[^>]*>/g, "").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").trim();
    }

    const plainTextCache = new Map<string, string>();
    function getPlainText(id: string, html: string): string {
        let cached = plainTextCache.get(id);
        if (cached === undefined) {
            cached = stripHtml(html);
            plainTextCache.set(id, cached);
        }
        return cached;
    }

    function blockMatchesAttr(b: any, attrName: string, expectedVal?: string): boolean {
        if (!b) return false;
        if (b[attrName] !== undefined && b[attrName] !== null) {
            return expectedVal !== undefined ? String(b[attrName]) === expectedVal : true;
        }
        if (b.ial && typeof b.ial === "object") {
            const val = b.ial[attrName];
            if (val !== undefined && val !== null) {
                return expectedVal !== undefined ? String(val) === expectedVal : true;
            }
            try {
                const raw = JSON.stringify(b.ial);
                if (expectedVal) {
                    return raw.includes(`${attrName}="${expectedVal}"`) || raw.includes(`"${attrName}":"${expectedVal}"`);
                }
                return raw.includes(attrName);
            } catch { /* ignore */ }
        }
        if (typeof b.ial === "string") {
            if (expectedVal) {
                return b.ial.includes(`${attrName}="${expectedVal}"`) || b.ial.includes(`${attrName}='${expectedVal}'`);
            }
            return b.ial.includes(attrName);
        }
        if (typeof b.content === "string") {
            if (expectedVal) {
                return b.content.includes(`${attrName}="${expectedVal}"`);
            }
            return b.content.includes(attrName);
        }
        return false;
    }

    function getAttrQaQuestion(b: SearchBlock): string {
        return readBlockQuestionTitle(b as unknown as Record<string, any>);
    }

    /** 列表行标题：属性问答优先显示题干，避免只显示答案；没有题干才回退正文。 */
    function cardRowTitle(b: SearchBlock): string {
        return getAttrQaQuestion(b) || stripHtml(b.content) || t.manager.emptyContentFallback;
    }

    function getAttrQaAnswer(b: SearchBlock): string {
        const directVal = b["custom-lv-answer"] || b["custom-card-answer"] || b["custom-riff-answer"];
        if (directVal) return String(directVal).trim();
        if (b.content && typeof b.content === "string") {
            const m = b.content.match(/custom-lv-answer="([^"]+)"|custom-card-answer="([^"]+)"|custom-riff-answer="([^"]+)"/);
            if (m) return (m[1] || m[2] || m[3] || "").trim();
        }
        if ((b as any).ial) {
            if (typeof (b as any).ial === "string") {
                const m = (b as any).ial.match(/custom-lv-answer="([^"]+)"|custom-card-answer="([^"]+)"|custom-riff-answer="([^"]+)"/);
                if (m) return (m[1] || m[2] || m[3] || "").trim();
            } else if (typeof (b as any).ial === "object") {
                const a = (b as any).ial["custom-lv-answer"] || (b as any).ial["custom-card-answer"] || (b as any).ial["custom-riff-answer"];
                if (a) return String(a).trim();
            }
        }
        return "";
    }

    function isAttrQaBlock(b: SearchBlock): boolean {
        return Boolean(getAttrQaQuestion(b) || getAttrQaAnswer(b) || blockMatchesAttr(b, "custom-lv-attr-subtype"));
    }

    let leechBlockIDSet = $derived.by(() => {
        if (!leechOnly) return null;
        return new Set(ctx.getLeechCards().map(l => l.blockID));
    });

    let starredIDSet = $derived.by(() => {
        if (!starredOnly) return null;
        return starredSet;
    });

    function parseTagText(raw: string, out: Set<string>): void {
        const text = String(raw ?? "").trim();
        if (!text) return;
        const hashWrappedRe = /#([^\s#\r\n](?:[^#\r\n]*[^\s#\r\n])?)#/g;
        const rest = text.replace(hashWrappedRe, (_m, inner: string) => {
            const clean = inner.trim();
            if (clean) out.add(clean);
            return " ";
        });
        for (const tok of rest.split(/[,\s]+/)) {
            const clean = tok.replace(/^#+|#+$/g, "").trim();
            if (clean) out.add(clean);
        }
    }

    function getBlockTags(b: SearchBlock): string[] {
        const out = new Set<string>();
        const rcTags = (b as any)?.riffCard?.tags;
        if (Array.isArray(rcTags)) {
            for (const tag of rcTags) {
                if (typeof tag !== "string" || !tag.trim()) continue;
                parseTagText(nativeTagNameByID[tag] ?? tag, out);
            }
        } else if (typeof rcTags === "string") {
            parseTagText(rcTags, out);
        }
        const rcTag = (b as any)?.riffCard?.tag;
        if (typeof rcTag === "string") parseTagText(rcTag, out);
        const directTag = (b as any)?.tag;
        if (typeof directTag === "string") parseTagText(directTag, out);
        const directTags = (b as any)?.tags;
        if (Array.isArray(directTags)) {
            for (const tag of directTags) if (typeof tag === "string" && tag.trim()) parseTagText(tag, out);
        } else if (typeof directTags === "string") {
            parseTagText(directTags, out);
        }
        const ialObj = (b as any)?.ial && typeof (b as any).ial === "object" ? (b as any).ial : null;
        if (ialObj) {
            for (const attrKey of ["custom-card-tags", "custom-riff-tags", "tags", "tag"]) {
                const v = ialObj[attrKey];
                if (typeof v === "string") parseTagText(v, out);
            }
        }
        const ialRaw = typeof (b as any)?.ial === "string" ? (b as any).ial : "";
        if (ialRaw) {
            for (const attrKey of ["custom-card-tags", "custom-riff-tags", "tags", "tag"]) {
                const m = ialRaw.match(new RegExp(`${attrKey}=["']([^"']+)["']`));
                if (m?.[1]) parseTagText(m[1], out);
            }
        }
        return Array.from(out);
    }

    function isCardSuspended(b: SearchBlock): boolean {
        const rc = (b as any)?.riffCard;
        if (rc?.suspended) return true;
        if (blockMatchesAttr(b, "custom-lv-dismissed", "true")) return true;
        const cid = String(rc?.cardID ?? rc?.id ?? (b as any)?.riffCardID ?? "");
        if (cid && ctx.isSuspendedCard?.(cid)) return true;
        if (ctx.isSuspendedCard?.(b.id)) return true;
        return false;
    }

    const availableTags = $derived.by(() => {
        const set = new Set<string>(catalogTags);
        for (const b of blocks) {
            for (const tag of getBlockTags(b)) set.add(tag);
        }
        if (tagFilter && !set.has(tagFilter)) set.add(tagFilter);
        return Array.from(set).sort((a, b) => a.localeCompare(b));
    });

    async function refreshTagCatalog(isV2: boolean, v2State: FlashcardV2State | null, deckIDs: string[], force = false): Promise<void> {
        const scopeKey = `${isV2 ? "v2" : "v1"}:${deckIDs.join(",")}`;
        if (!force && tagCatalogScopeKey === scopeKey) return;
        const seq = ++tagCatalogSeq;
        const collected = new Set<string>();
        const sqlFn = getSqlQueryFn();
        if (typeof sqlFn === "function") {
            try {
                const escDeck = (id: string) => id.replace(/\\/g, "\\\\").replace(/'/g, "''").replace(/%/g, "\\%").replace(/_/g, "\\_");
                const deckClause = deckIDs.length > 0
                    ? ` AND (${deckIDs.map(id => `ial LIKE '%${escDeck(id)}%' ESCAPE '\\'`).join(" OR ")})`
                    : "";
                const tagPageSize = 500;
                const maxTagBatches = 200;
                let lastTagBatchSig = "";
                for (let batch = 0; batch < maxTagBatches; batch++) {
                    const offset = batch * tagPageSize;
                    const distinctTagRows = await sqlFn(
                        `SELECT DISTINCT tag FROM blocks WHERE ial LIKE '%custom-riff-decks=%'${deckClause} AND tag != '' ORDER BY tag LIMIT ${tagPageSize} OFFSET ${offset}`,
                    );
                    if (disposed || seq !== tagCatalogSeq) return;
                    if (!Array.isArray(distinctTagRows) || distinctTagRows.length === 0) break;
                    const sig = `${distinctTagRows.length}:${String(distinctTagRows[0]?.tag ?? "")}:${String(distinctTagRows[distinctTagRows.length - 1]?.tag ?? "")}`;
                    if (batch > 0 && sig === lastTagBatchSig) break;
                    lastTagBatchSig = sig;
                    for (const row of distinctTagRows) {
                        if (typeof row?.tag === "string") parseTagText(row.tag, collected);
                    }
                    if (distinctTagRows.length < tagPageSize) break;
                }
                const ialPageSize = 1000;
                const maxIalBatches = 500;
                let lastBatchSig = "";
                for (let batch = 0; batch < maxIalBatches; batch++) {
                    const offset = batch * ialPageSize;
                    const ialRows = await sqlFn(
                        `SELECT DISTINCT ial FROM blocks WHERE ial LIKE '%custom-riff-decks=%'${deckClause} AND (ial LIKE '%custom-card-tags=%' OR ial LIKE '%custom-riff-tags=%' OR ial LIKE '%tags=%' OR ial LIKE '%tag=%') LIMIT ${ialPageSize} OFFSET ${offset}`,
                    );
                    if (disposed || seq !== tagCatalogSeq) return;
                    if (!Array.isArray(ialRows) || ialRows.length === 0) break;
                    const sig = `${ialRows.length}:${String(ialRows[0]?.ial ?? "")}:${String(ialRows[ialRows.length - 1]?.ial ?? "")}`;
                    if (batch > 0 && sig === lastBatchSig) break;
                    lastBatchSig = sig;
                    for (const row of ialRows) {
                        if (typeof row?.tag === "string") parseTagText(row.tag, collected);
                        if (typeof row?.ial === "string") {
                            for (const attrKey of ["custom-card-tags", "custom-riff-tags", "tags", "tag"]) {
                                const m = row.ial.match(new RegExp(`${attrKey}=["']([^"']+)["']`));
                                if (m?.[1]) parseTagText(m[1], collected);
                            }
                        }
                    }
                    if (ialRows.length < ialPageSize) break;
                }
            } catch { /* keep collected tags */ }
        }
        if (isV2) {
            try {
                const nativeTags = await listV2CardTags(v2State).catch(() => [] as V2NativeTag[]);
                if (nativeTags.length > 0) {
                    nativeTagNameByID = Object.fromEntries(nativeTags.map(tag => [tag.id, tag.name]));
                }
                const maxSafePages = 2000;
                const batchSize = 100;
                const v2Blocks: SearchBlock[] = [];
                const seenV2 = new Set<string>();
                const v2DeckIDs = deckIDs.length > 0 ? deckIDs : [""];
                for (const v2DeckID of v2DeckIDs) {
                    for (let p = 1; p <= maxSafePages; p++) {
                        const res = await runV2Query(() => queryCardsDualTrack({ v2State: v2State!, deckID: v2DeckID, page: p, pageSize: batchSize, latestKey: "v2:manager:tags" }));
                        if (disposed || seq !== tagCatalogSeq) return;
                        for (const b of res?.blocks ?? []) {
                            if (b.id && seenV2.has(b.id)) continue;
                            if (b.id) seenV2.add(b.id);
                            v2Blocks.push(b);
                            for (const tag of getBlockTags(b)) collected.add(tag);
                        }
                        if (!res || p >= Math.max(1, res.pageCount ?? 1) || (res.blocks?.length ?? 0) === 0) break;
                    }
                }
                if (v2Blocks.length > 0) {
                    await enrichBlocksWithSqlTags(v2Blocks);
                    if (disposed || seq !== tagCatalogSeq) return;
                    for (const b of v2Blocks) {
                        for (const tag of getBlockTags(b)) collected.add(tag);
                    }
                }
            } catch { /* keep collected tags */ }
        }
        if (disposed || seq !== tagCatalogSeq) return;
        tagCatalogScopeKey = scopeKey;
        catalogTags = Array.from(collected).sort((a, b) => a.localeCompare(b));
    }

    const hasActiveFilters = $derived(
        Boolean(filterText.trim() || statusFilter !== "all" || cardTypeFilter !== "all" || tagFilter || leechOnly || starredOnly || sortMode !== "default" || pickedSaved)
    );
    const hasResultFilters = $derived(
        Boolean(filterText.trim() || statusFilter !== "all" || cardTypeFilter !== "all" || tagFilter || leechOnly || starredOnly)
    );

    let mobileFiltersOpen = $state(false);
    const activeSecondaryFilterCount = $derived(
        (deckScope ? 1 : 0)
        + (sortMode !== "default" ? 1 : 0)
        + (statusFilter !== "all" ? 1 : 0)
        + (cardTypeFilter !== "all" ? 1 : 0)
        + (tagFilter ? 1 : 0)
        + (leechOnly ? 1 : 0)
        + (starredOnly ? 1 : 0)
    );

    function applyFilterAndSort(source: SearchBlock[], lowerFilter: string): SearchBlock[] {
        const cleanTagKw = lowerFilter.replace(/^#+|#+$/g, "").trim();
        let arr = source.filter(b => {
            if (!lowerFilter) return true;
            const plain = getPlainText(b.id, b.content).toLowerCase();
            const hpath = String(b.hPath ?? "").toLowerCase();
            const qaQ = getAttrQaQuestion(b).toLowerCase();
            const qaA = getAttrQaAnswer(b).toLowerCase();
            if (plain.includes(lowerFilter) || hpath.includes(lowerFilter) || qaQ.includes(lowerFilter) || qaA.includes(lowerFilter)) {
                return true;
            }
            const tags = getBlockTags(b);
            return tags.some(tag => {
                const tl = tag.toLowerCase();
                return tl.includes(lowerFilter) || (cleanTagKw.length > 0 && tl.includes(cleanTagKw));
            });
        });
        if (leechOnly && leechBlockIDSet) {
            arr = arr.filter(b => leechBlockIDSet.has(b.id));
        }
        if (starredOnly && starredIDSet) {
            arr = arr.filter(b => starredIDSet.has(b.id));
        }
        if (tagFilter) {
            arr = arr.filter(b => getBlockTags(b).includes(tagFilter));
        }
        if (statusFilter === "new") {
            arr = arr.filter(b => ctx.isNewBlock(b.id));
        } else if (statusFilter === "review") {
            arr = arr.filter(b => !ctx.isNewBlock(b.id));
        } else if (statusFilter === "due") {
            arr = arr.filter(b => dueSet.has(b.id));
        } else if (statusFilter === "suspended") {
            arr = arr.filter(b => isCardSuspended(b));
        }
        if (cardTypeFilter === "outline-cloze") {
            arr = arr.filter(b => (b.content?.includes("NodeList") || b.content?.includes("<ul") || b.content?.includes("<ol") || b.content?.includes("NodeListItem")) && (b.content?.includes("lv-masked") || b.content?.includes("data-type=\"mark\"")));
        } else if (cardTypeFilter === "superblock") {
            arr = arr.filter(b => b.content?.includes("NodeSuperBlock") || b.content?.includes("data-type=\"NodeSuperBlock\"") || b.content?.includes("{{{col") || b.content?.includes("{{{row"));
        } else if (cardTypeFilter === "attr-qa") {
            arr = arr.filter(b => isAttrQaBlock(b));
        } else if (cardTypeFilter === "sequence") {
            arr = arr.filter(b => (b as any).type === "l" || blockMatchesAttr(b, "custom-lv-card-type", "sequence") || b.content?.includes("NodeList") || b.content?.includes("NodeListItem") || isSequenceCard(b.content));
        } else if (cardTypeFilter === "doc-review") {
            arr = arr.filter(b => (b as any).type === "d" || blockMatchesAttr(b, "custom-lv-note-review", "true"));
        } else if (cardTypeFilter === "occlusion" || cardTypeFilter === "choice" || cardTypeFilter === "typed-answer") {
            // 原生高级卡源的卡型筛选只能靠 sourceType（图片遮挡/选择/打字答案），
            // 旧实现只认块内容特征，V2 原生卡一律筛不出来。
            arr = arr.filter(b => matchesCardType(b, cardTypeFilter));
        }
        if (sortMode === "path") {
            return [...arr].sort((a, b) => ((a.hPath as string) ?? "").localeCompare((b.hPath as string) ?? ""));
        }
        if (sortMode === "content") {
            return [...arr].sort((a, b) => getPlainText(a.id, a.content).localeCompare(getPlainText(b.id, b.content)));
        }
        if (sortMode === "lapses") {
            return [...arr].sort((a, b) => (lapsesMap[b.id] ?? 0) - (lapsesMap[a.id] ?? 0));
        }
        return arr;
    }

    let libraryQueryActive = $state(false);
    const MANAGER_VIRTUAL_THRESHOLD = 200;
    const MANAGER_ROW_HEIGHT = 68;
    let managerScrollTop = $state(0);
    let managerViewportHeight = $state(600);
    let allFilteredBlocks = $derived(
        libraryQueryActive
            ? blocks
            : applyFilterAndSort(blocks, deferredFilter ? deferredFilter.toLowerCase() : "")
    );
    let managerVirtualRange = $derived(computeVirtualRange({
        itemCount: allFilteredBlocks.length,
        viewportHeight: managerViewportHeight,
        rowHeight: MANAGER_ROW_HEIGHT,
        scrollTop: managerScrollTop,
        overscan: 6,
    }));
    let filteredBlocks = $derived(
        allFilteredBlocks.length > MANAGER_VIRTUAL_THRESHOLD
            ? allFilteredBlocks.slice(managerVirtualRange.start, managerVirtualRange.end)
            : allFilteredBlocks
    );

    async function enrichBlocksWithSqlTags(list: SearchBlock[]): Promise<void> {
        const sqlFn = getSqlQueryFn();
        if (typeof sqlFn !== "function" || list.length === 0) return;
        const ids = Array.from(new Set(list.map(b => b.id).filter(id => /^[0-9a-zA-Z-]+$/.test(String(id)))));
        if (ids.length === 0) return;
        const byId = new Map<string, { tag?: string; ial?: string }>();
        for (let i = 0; i < ids.length; i += 50) {
            const chunk = ids.slice(i, i + 50);
            const inList = chunk.map(id => `'${id.replace(/'/g, "''")}'`).join(",");
            try {
                const rows = await sqlFn(
                    `SELECT id, tag, ial FROM blocks WHERE id IN (${inList}) AND (tag != '' OR ial LIKE '%custom-card-tags=%' OR ial LIKE '%custom-riff-tags=%' OR ial LIKE '%tags=%' OR ial LIKE '%tag=%') LIMIT ${chunk.length}`,
                );
                if (Array.isArray(rows)) {
                    for (const r of rows) {
                        if (r?.id) byId.set(String(r.id), { tag: typeof r.tag === "string" ? r.tag : undefined, ial: typeof r.ial === "string" ? r.ial : undefined });
                    }
                }
            } catch { /* 旁路：SQL 不可用时不阻断 V2 列表 */ }
        }
        if (byId.size === 0) return;
        for (const b of list as any[]) {
            const hit = byId.get(b.id);
            if (!hit) continue;
            if (hit.tag && !b.tag) b.tag = hit.tag;
            if (hit.ial && !b.ial) b.ial = hit.ial;
        }
    }

    async function fetchAllV2CardsForLibrary(v2State: FlashcardV2State, deckID: string, flatByCard = false): Promise<SearchBlock[]> {
        const queryPages = async (useTagPredicate: boolean): Promise<SearchBlock[]> => {
            const out: SearchBlock[] = [];
            const seen = new Set<string>();
            const maxSafePages = 2000;
            const batchSize = 100;
            for (let p = 1; p <= maxSafePages; p++) {
                const res = await runV2Query(() => queryCardsDualTrack({
                    v2State,
                    deckID,
                    page: p,
                    pageSize: batchSize,
                    latestKey: "v2:manager:library",
                    ...(flatByCard ? { groupBySource: false } : {}),
                    ...(statusFilter === "suspended" ? { suspended: true } : {}),
                    ...(useTagPredicate && tagFilter ? { tagID: resolveTagFilterID() } : {}),
                }));
                const prevSize = seen.size;
                for (const b of res?.blocks ?? []) {
                    const key = flatByCard ? (rowCardID(b) || b.id) : b.id;
                    if (!b.id || seen.has(key)) continue;
                    seen.add(key);
                    out.push(b);
                }
                if (!res || p >= Math.max(1, res.pageCount ?? 1) || (res.blocks?.length ?? 0) === 0) break;
                if ((res.blocks?.length ?? 0) > 0 && seen.size === prevSize) break;
            }
            return out;
        };
        let out = await queryPages(Boolean(tagFilter));
        if (tagFilter && out.length === 0) {
            out = await queryPages(false);
        }
        await enrichBlocksWithSqlTags(out);
        return out;
    }

    async function fetchAllRiffCardsForLibrary(deckID: string): Promise<SearchBlock[]> {
        const kw = deferredFilter.trim();
        const cleanSelectedTag = tagFilter.replace(/^#+|#+$/g, "").trim();
        const sqlFn = getSqlQueryFn();
        const escSqlLike = (s: string) => s.replace(/\\/g, "\\\\").replace(/'/g, "''").replace(/%/g, "\\%").replace(/_/g, "\\_");
        if ((kw || cleanSelectedTag) && typeof sqlFn === "function") {
            try {
                const deckClause = deckID
                    ? ` AND ial LIKE '%${escSqlLike(deckID)}%' ESCAPE '\\'`
                    : "";
                const clauses: string[] = [];
                if (kw) {
                    const safeKw = escSqlLike(kw);
                    const cleanKw = kw.replace(/^#+|#+$/g, "").trim();
                    const safeTagKw = escSqlLike(cleanKw || kw);
                    clauses.push(
                        `(content LIKE '%${safeKw}%' ESCAPE '\\' OR markdown LIKE '%${safeKw}%' ESCAPE '\\' OR hpath LIKE '%${safeKw}%' ESCAPE '\\' OR ial LIKE '%${safeTagKw}%' ESCAPE '\\' OR tag LIKE '%${safeTagKw}%' ESCAPE '\\')`,
                    );
                }
                if (cleanSelectedTag) {
                    const safeSelTag = escSqlLike(cleanSelectedTag);
                    clauses.push(
                        `(ial LIKE '%${safeSelTag}%' ESCAPE '\\' OR tag LIKE '%${safeSelTag}%' ESCAPE '\\')`,
                    );
                }
                const sqlLimit = 2000;
                const rows = await sqlFn(
                    `SELECT id, root_id, box, content, markdown, hpath, ial, type, name, tag FROM blocks WHERE ial LIKE '%custom-riff-decks=%'${deckClause} AND ${clauses.join(" AND ")} ORDER BY updated DESC LIMIT ${sqlLimit}`,
                );
                if (Array.isArray(rows) && rows.length > 0 && rows.length < sqlLimit) {
                    const seen = new Set<string>();
                    const mapped: SearchBlock[] = [];
                    for (const r of rows) {
                        const id = String(r?.id ?? "");
                        if (!id || seen.has(id)) continue;
                        seen.add(id);
                        mapped.push({
                            id,
                            rootID: r.root_id ? String(r.root_id) : undefined,
                            box: r.box ? String(r.box) : undefined,
                            type: r.type ? String(r.type) : undefined,
                            name: r.name ? String(r.name) : undefined,
                            tag: r.tag ? String(r.tag) : undefined,
                            content: String(r.content || r.markdown || ""),
                            hPath: r.hpath ? String(r.hpath) : undefined,
                            ial: r.ial,
                        } as SearchBlock);
                    }
                    return mapped;
                }
            } catch {
                // 回落分页拉取
            }
        }
        // 多页拉取兜底（支持未进 SQL 索引或跨页状态/标签筛选，按真实页数拉完不截 10 页）
        const out: SearchBlock[] = [];
        const seen = new Set<string>();
        const maxSafePages = 2000;
        const batchSize = 100;
        for (let p = 1; p <= maxSafePages; p++) {
            const res = await getRiffCards(deckID, p, batchSize);
            if (!res || !Array.isArray(res.blocks)) break;
            const prevSize = seen.size;
            for (const b of res.blocks) {
                if (!b.id || seen.has(b.id)) continue;
                seen.add(b.id);
                out.push(b);
            }
            if (p >= Math.max(1, res.pageCount ?? 1) || res.blocks.length === 0) break;
            if (res.blocks.length > 0 && seen.size === prevSize) break;
        }
        return out;
    }

    const DECK_COUNT_PAGE_SIZE = 100;
    const DECK_COUNT_CONCURRENCY = 4;

    async function fetchAllBlocksForDeck(
        deckID: string,
        isV2: boolean,
        v2State: FlashcardV2State | null,
    ): Promise<SearchBlock[]> {
        const cacheKey = `${isV2 ? "v2" : "v1"}:${deckID}`;
        return deckBlocksCache.get(cacheKey, async () => {
            const out: SearchBlock[] = [];
            const seen = new Set<string>();
            const maxSafePages = 2000;
            for (let p = 1; p <= maxSafePages; p++) {
                const res = isV2
                    ? await runV2Query(() => queryCardsDualTrack({ v2State: v2State!, deckID, page: p, pageSize: DECK_COUNT_PAGE_SIZE, latestKey: "v2:manager:deckcounts" }))
                    : await getRiffCards(deckID, p, DECK_COUNT_PAGE_SIZE);
                const rows = res?.blocks ?? [];
                const prevSize = seen.size;
                for (const b of rows) {
                    if (!b.id || seen.has(b.id)) continue;
                    seen.add(b.id);
                    out.push(b);
                }
                if (!res || p >= Math.max(1, res.pageCount ?? 1) || rows.length === 0) break;
                if (rows.length > 0 && seen.size === prevSize) break;
            }
            return out;
        });
    }

    async function loadDeckTreeCounts(force = false): Promise<void> {
        if (!force && (deckCountsLoading || deckCountsLoaded)) return;
        if (availableDecks.length === 0) {
            deckMemberships = [];
            deckCountsLoaded = true;
            deckCountsLoading = false;
            deckCountsError = "";
            return;
        }
        const seq = ++deckCountsSeq;
        deckCountsLoading = true;
        deckCountsError = "";
        try {
            const v2State = ctx.getV2State?.() ?? null;
            const isV2 = v2State === "Active" && hasV2TransportAvailable();
            const decks = availableDecks.slice();
            const memberships: DeckCardMembership[] = [];
            for (let i = 0; i < decks.length; i += DECK_COUNT_CONCURRENCY) {
                const chunk = decks.slice(i, i + DECK_COUNT_CONCURRENCY);
                const results = await Promise.all(
                    chunk.map(d => fetchAllBlocksForDeck(d.id, isV2, v2State)),
                );
                if (disposed || seq !== deckCountsSeq) return;
                for (let j = 0; j < chunk.length; j++) {
                    for (const b of results[j]) {
                        if (b.id) memberships.push({ deckID: chunk[j].id, blockID: b.id });
                    }
                }
            }
            if (disposed || seq !== deckCountsSeq) return;
            deckMemberships = memberships;
            deckCountsLoaded = true;
        } catch (e: any) {
            if (seq === deckCountsSeq) deckCountsError = friendlyError(e, t) || "卡组计数加载失败";
        } finally {
            if (seq === deckCountsSeq) deckCountsLoading = false;
        }
    }

    function subtreeScopeKey(deckIDs: string[]): string {
        const v2State = ctx.getV2State?.() ?? null;
        const isV2 = v2State === "Active" && hasV2TransportAvailable();
        return `${isV2 ? "v2" : "v1"}:${deckIDs.join(",")}`;
    }

    function invalidateSubtreePools(): void {
        subtreeCache.invalidate();
        deckBlocksCache.invalidate();
    }

    function fetchSubtreeBlocks(deckIDs: string[]): Promise<SearchBlock[]> {
        if (deckIDs.length === 0) return Promise.resolve([]);
        const key = subtreeScopeKey(deckIDs);
        const v2State = ctx.getV2State?.() ?? null;
        const isV2 = v2State === "Active" && hasV2TransportAvailable();
        return subtreeCache.get(key, async () => {
            const chunks = await Promise.all(deckIDs.map(id => fetchAllBlocksForDeck(id, isV2, v2State)));
            const seen = new Set<string>();
            const out: SearchBlock[] = [];
            for (const rows of chunks) {
                for (const b of rows) {
                    if (!b.id || seen.has(b.id)) continue;
                    seen.add(b.id);
                    out.push(b);
                }
            }
            if (isV2) await enrichBlocksWithSqlTags(out);
            return out;
        });
    }

    function scopeDeckIDs(): string[] {
        return deckScope ? getDeckSubtreeIDs(deckTree, deckScope.id) : [];
    }

    function selectDeckFromTree(deckID: string | null): void {
        if (!deckID) {
            if (deckScope === null) return;
            deckScope = null;
            // 作用域切换必须清掉上一个作用域的结果型筛选，否则新范围会被旧筛选过滤成 0 张假空态
            resetResultFilters();
            selected = [];
            resetScrollPosition();
            ctx.clearDeckScope?.();
            // Hub 的 {#key managerDeckScope?.id} 在“本地树选择”时 key 未变，
            // 清 Host scope 不保证 remount，因此这里必须自己重新取全部卡片。
            void load();
            return;
        }
        const node = deckTree.byID.get(deckID);
        if (!node) return;
        const changedScope = deckScope?.id !== node.id;
        deckScope = { id: node.id, name: node.deck.name };
        if (changedScope) resetResultFilters();
        page = 1;
        selected = [];
        treeDrawerOpen = false;
        expandDeckPath(node.id);
        resetScrollPosition();
        void load();
    }

    function toggleTreeExpanded(deckID: string): void {
        const next = new Set(treeExpandedIDs);
        if (next.has(deckID)) next.delete(deckID);
        else next.add(deckID);
        treeExpandedIDs = next;
    }

    function expandDeckPath(deckID: string): void {
        const node = deckTree.byID.get(deckID);
        if (!node) return;
        const next = new Set(treeExpandedIDs);
        let changed = false;
        for (const id of node.path) {
            if (id === deckID || next.has(id)) continue;
            next.add(id);
            changed = true;
        }
        if (changed) treeExpandedIDs = next;
    }

    function openMoveDeck(deckID: string): void {
        if (!deckTree.byID.has(deckID)) return;
        treeMoveDeckID = deckID;
        treeMoveParentID = deckParentMap[deckID] ?? "";
        treeMoveError = "";
        treeDrawerOpen = false;
    }

    /**
     * 侧栏「新建卡组」：复用 V2/Classic 双轨创建逻辑与统一刷新收口，
     * 不再让用户为了建一个卡组跳回卡组管理页。
     */
    async function createDeckFromPanel(name: string): Promise<string | null> {
        const clean = name.trim();
        if (!clean) return null;
        const v2State = ctx.getV2State?.() ?? null;
        try {
            const created = (v2State === "Active" && hasV2TransportAvailable())
                ? await createReviewSetOrRiffDeck(v2State, clean)
                : ((await createRiffDeck?.(clean)) as RiffDeck | null | undefined);
            const createdID = String((created as any)?.id ?? (created as any)?.deck?.id ?? "");
            if (!createdID) throw new Error("创建卡组返回空");
            const nextDeck = created ?? ({ id: createdID, name: clean, size: 0, created: "", updated: "" } as RiffDeck);
            availableDecks = [...availableDecks.filter(deck => deck.id !== createdID), { ...nextDeck, name: nextDeck.name || clean }];
            emitDeckListChanged("create", createdID);
            showMessage((t.managerUi?.deckCreated ?? "").replace("{name}", clean), 1800, "info");
            await refreshAfterMutation();
            return createdID;
        } catch (e: any) {
            // 由侧栏内联表单就地提示，避免 toast + 行内错误双份噪音。
            throw new Error(friendlyError(e, t));
        }
    }

    const moveDeckCandidates = $derived.by(() => {
        if (!treeMoveDeckID) return [] as { id: string; name: string; depth: number }[];
        const blocked = new Set(getDeckSubtreeIDs(deckTree, treeMoveDeckID));
        return deckTree.order
            .filter(node => !blocked.has(node.id))
            .map(node => ({ id: node.id, name: node.deck.name, depth: node.depth }));
    });

    const treeMoveDeckName = $derived(
        treeMoveDeckID ? (deckTree.byID.get(treeMoveDeckID)?.deck.name ?? "") : "",
    );

    async function latestDeckLayout(): Promise<{ parentMap: DeckParentMap; orderMap: DeckOrderMap }> {
        if (typeof ctx.readLatestDeckTreeLayout === "function") {
            try {
                const latest = await ctx.readLatestDeckTreeLayout();
                if (latest) {
                    return {
                        parentMap: normalizeDeckParentMap(latest.parentMap),
                        orderMap: normalizeDeckOrderMap(latest.orderMap),
                    };
                }
            } catch {
                // 磁盘读取失败时回退到内存 getter，至少不阻塞本次移动。
            }
            return {
                parentMap: normalizeDeckParentMap(ctx.deckParentMap ?? deckParentMap),
                orderMap: normalizeDeckOrderMap(ctx.deckOrderMap ?? deckOrderMap),
            };
        }
        // 没有宿主读取器（组件测试/旧宿主）时以本地状态为基线。
        return {
            parentMap: normalizeDeckParentMap(deckParentMap),
            orderMap: normalizeDeckOrderMap(deckOrderMap),
        };
    }

    async function submitMoveDeck(): Promise<void> {
        if (!treeMoveDeckID || treeMoveBusy) return;
        const movedID = treeMoveDeckID;
        const previousParent = deckParentMap;
        const previousOrder = deckOrderMap;
        treeMoveBusy = true;
        try {
            // 以宿主最新层级为基线重放，避免覆盖另一个窗口刚建立的父子关系。
            const latest = await latestDeckLayout();
            const result = replayDeckMoveOnLatest({
                latestParentMap: latest.parentMap,
                latestOrderMap: latest.orderMap,
                decks: availableDecks,
                movedID,
                targetID: treeMoveParentID || null,
                zone: "inside",
            });
            if (result.ok === false) {
                treeMoveError = result.message || "无法设置卡组分组。";
                return;
            }
            deckParentMap = result.parentMap;
            deckOrderMap = result.orderMap;
            if (ctx.saveDeckTreeLayout) {
                await ctx.saveDeckTreeLayout({ parentMap: result.parentMap, orderMap: result.orderMap });
            } else {
                await ctx.saveDeckParentMap?.(result.parentMap);
                await ctx.saveDeckOrderMap?.(result.orderMap);
            }
            expandDeckPath(movedID);
            emitDeckListChanged("move", movedID);
            treeMoveDeckID = "";
            treeMoveParentID = "";
            treeMoveError = "";
            showMessage(t.manager.treeMoved ?? "", 1800, "info");
            await refreshAfterMutation();
        } catch (e: any) {
            deckParentMap = previousParent;
            deckOrderMap = previousOrder;
            treeMoveError = friendlyError(e, t) || "保存卡组分组失败";
        } finally {
            treeMoveBusy = false;
        }
    }

    // ---------- 拖拽入组 / 卡组节点拖拽（topic#89） ----------
    let cardDropBusy = $state(false);
    let deckDropBusy = $state(false);
    let undoState = $state<{ message: string; busy: boolean; run: () => Promise<void> } | null>(null);
    let undoTimer: ReturnType<typeof setTimeout> | null = null;

    function setUndoNotice(message: string, run: () => Promise<void>): void {
        if (undoTimer) clearTimeout(undoTimer);
        undoState = { message, busy: false, run };
        undoTimer = setTimeout(() => {
            undoState = null;
            undoTimer = null;
        }, 8000);
    }

    async function runUndo(): Promise<void> {
        if (!undoState || undoState.busy) return;
        const state = undoState;
        state.busy = true;
        try {
            await state.run();
            undoState = null;
            if (undoTimer) clearTimeout(undoTimer);
            undoTimer = null;
            showMessage(t.managerUi?.undone ?? "", 1600, "info");
        } catch (e) {
            state.busy = false;
            showMessage(friendlyError(e), 3200, "error");
        }
    }

    function v2RemoveModeForDeck(deckID: string): "automatic" | "exclude" {
        const deck = availableDecks.find(d => d.id === deckID) as any;
        return deck?.isDynamic ? "exclude" : "automatic";
    }

    /** 3.9 加密本准入：批量块被拒时返回提示（"" 放行）。 */
    async function encryptedBlockedTextFor(blockIDs: readonly string[]): Promise<string> {
        if (typeof ctx.encryptedBlocksBlockedText !== "function" || blockIDs.length === 0) return "";
        try {
            return await ctx.encryptedBlocksBlockedText(blockIDs);
        } catch {
            return "";
        }
    }

    async function addCardsToDeck(deckID: string, blockIDs: string[]): Promise<void> {
        const blocked = await encryptedBlockedTextFor(blockIDs);
        if (blocked) {
            showMessage(blocked, 3400, "error");
            throw new Error(blocked);
        }
        const v2State = ctx.getV2State?.() ?? null;
        if (v2State === "Active" && hasV2TransportAvailable()) {
            await setV2ReviewSetMembershipsSafe(deckID, resolveSelectedV2CardIDs(blockIDs), "include");
            return;
        }
        const enrollFn = getEnrollDualTrackFn();
        const addFn = getAddRiffCardsFn();
        if (typeof enrollFn === "function") {
            await enrollFn({ v2State, deckID, blockIDs, legacyAddFn: addFn });
        } else if (typeof addFn === "function") {
            await addFn(deckID, blockIDs);
        }
    }

    async function removeCardsFromDeck(deckID: string, blockIDs: string[]): Promise<void> {
        const v2State = ctx.getV2State?.() ?? null;
        if (v2State === "Active" && hasV2TransportAvailable()) {
            await setV2ReviewSetMembershipsSafe(deckID, resolveSelectedV2CardIDs(blockIDs), v2RemoveModeForDeck(deckID));
            return;
        }
        await removeRiffCards(deckID, blockIDs);
    }

    function onCardDragStart(event: DragEvent, b: SearchBlock): void {
        if (batchBusy !== null || cardDropBusy || !event.dataTransfer) {
            event.preventDefault();
            return;
        }
        // 拖拽载荷仍以块 ID 为单位（跨卡组移动/复制的既有语义），
        // 平铺模式下把选中行键折算回块 ID 并去重，避免把 cardID 当块 ID 传出去。
        const keys = selected.includes(rowKeyOf(b)) ? [...selected] : [rowKeyOf(b)];
        const blockIDs = rowKeysToBlockIDs(keys);
        const payload = buildCardDragPayload(blockIDs, deckScope?.id ?? "");
        event.dataTransfer.setData(CARD_DRAG_MIME, encodeDragPayload(payload));
        event.dataTransfer.effectAllowed = "copyMove";
        // 批量拖拽 ghost 显示数量，避免用户误以为只拖了 1 张（msg#10809 P1-6）
        try {
            const portalRoot = resolvePortalRoot(event.currentTarget instanceof HTMLElement ? event.currentTarget : null);
            const ownerDoc = portalRoot.ownerDocument ?? document;
            const ownerWin = ownerDoc.defaultView ?? window;
            const ghost = ownerDoc.createElement("div");
            ghost.className = "lv-drag-ghost";
            ghost.textContent = dragGhostLabel(blockIDs, stripHtml(b.content));
            Object.assign(ghost.style, {
                position: "fixed",
                top: "-1000px",
                left: "-1000px",
                maxWidth: "220px",
                padding: "6px 10px",
                border: "1px solid var(--lv-border, rgba(0,0,0,.12))",
                borderRadius: "8px",
                background: "var(--lv-color-surface, #fff)",
                color: "var(--lv-color-text, #222)",
                boxShadow: "0 4px 12px rgba(0,0,0,.16)",
                fontSize: "13px",
                whiteSpace: "nowrap",
                overflow: "hidden",
                textOverflow: "ellipsis",
                // Q-01：瞬态拖拽 ghost 只用于 setDragImage 且下一 tick 移除，无需高层级。
                zIndex: "0",
                pointerEvents: "none",
            });
            portalRoot.appendChild(ghost);
            event.dataTransfer.setDragImage(ghost, 12, 12);
            ownerWin.setTimeout(() => ghost.remove(), 0);
        } catch {
            /* 自定义 ghost 失败时回退浏览器默认拖拽图 */
        }
    }

    async function handleCardDrop(targetDeckID: string, event: DragEvent): Promise<void> {
        if (cardDropBusy) return;
        const payload = parseCardDragPayload(event.dataTransfer?.getData(CARD_DRAG_MIME) ?? "");
        if (!payload) return;
        const plan = planCardDrop({
            payload,
            targetDeckID,
            addOnly: Boolean(event.ctrlKey || event.metaKey),
        });
        if (plan.mode === "noop") {
            if (plan.note === "same-deck") showMessage(t.managerUi?.alreadyInDeck ?? "", 1800, "info");
            return;
        }
        cardDropBusy = true;
        try {
            const alreadyInTarget = new Set(
                plan.blockIDs.filter(id => (deckMembershipMap.get(id) ?? []).includes(plan.targetDeckID)),
            );
            const result = await executeCardDrop(plan, { add: addCardsToDeck, remove: removeCardsFromDeck });
            if (result.ok === false) {
                showMessage(friendlyError(result.error ?? (t.managerUi?.addDeckFailed ?? "")), 3200, "error");
                return;
            }
            const targetName = deckNameByID.get(plan.targetDeckID) ?? plan.targetDeckID;
            const sourceName = plan.removeDeckIDs[0]
                ? (deckNameByID.get(plan.removeDeckIDs[0]) ?? plan.removeDeckIDs[0])
                : "";
            const count = plan.blockIDs.length;
            let message: string;
            if (result.removed) {
                message = count === 1
                    ? `已从「${sourceName}」移到「${targetName}」`
                    : `${count} 张卡片已从「${sourceName}」移到「${targetName}」`;
            } else if (plan.note === "no-source") {
                message = count === 1
                    ? `已加入「${targetName}」，未从其他组移除`
                    : `${count} 张卡片已加入「${targetName}」，未从其他组移除`;
            } else {
                message = count === 1 ? `已加入「${targetName}」` : `${count} 张卡片已加入「${targetName}」`;
            }
            if (result.error && !result.removed) {
                message = plan.removeDeckIDs.length
                    ? `已加入「${targetName}」，但未能从「${sourceName}」移除：${result.error}`
                    : `已加入「${targetName}」，但处理失败：${result.error}`;
            }
            invalidateDueCache();
            await refreshAfterMutation();
            const addedBlockIDs = plan.blockIDs.filter(id => !alreadyInTarget.has(id));
            // 计数/归属尚未加载时无法判断“原本是否已在目标组”，宁可不提供撤销，也不误删既有归属
            const undo = deckCountsLoaded ? buildCardDropUndo(plan, result, addedBlockIDs) : null;
            if (undo) {
                // 只保留带撤销的底部条，避免双 toast（msg#10809 P1-4）
                setUndoNotice(message, async () => {
                    const undone = await executeCardDropUndo(undo, { add: addCardsToDeck, remove: removeCardsFromDeck });
                    if (!undone.ok) throw new Error(undone.error || "撤销失败");
                    invalidateDueCache();
                    await refreshAfterMutation();
                });
            } else if (!deckCountsLoaded) {
                showMessage(message + (t.managerUi?.undoUnavailableSuffix ?? ""), 3600, result.error ? "error" : "info");
            } else {
                showMessage(message, result.error ? 4200 : 2200, result.error ? "error" : "info");
            }
        } catch (e) {
            showMessage(friendlyError(e), 3200, "error");
        } finally {
            cardDropBusy = false;
        }
    }

    async function handleDeckDrop(targetDeckID: string | null, zone: DeckDropZone, event: DragEvent): Promise<void> {
        if (deckDropBusy) return;
        const payload = parseDeckDragPayload(event.dataTransfer?.getData(DECK_DRAG_MIME) ?? "");
        if (!payload) return;
        const movedID = payload.deckID;
        if (targetDeckID === movedID) return;
        const previousParent = deckParentMap;
        const previousOrder = deckOrderMap;
        deckDropBusy = true;
        try {
            const latest = await latestDeckLayout();
            const latestTree = buildDeckTree(availableDecks, latest.parentMap, latest.orderMap);
            if (targetDeckID && getDeckSubtreeIDs(latestTree, movedID).includes(targetDeckID)) {
                showMessage(t.managerUi?.cannotDropIntoSelf ?? "", 2500, "error");
                return;
            }
            const result = replayDeckMoveOnLatest({
                latestParentMap: latest.parentMap,
                latestOrderMap: latest.orderMap,
                decks: availableDecks,
                movedID,
                targetID: targetDeckID,
                zone,
            });
            if (result.ok === false) {
                showMessage(result.message, 2500, "error");
                return;
            }
            if (
                JSON.stringify(result.parentMap) === JSON.stringify(latest.parentMap)
                && JSON.stringify(result.orderMap) === JSON.stringify(latest.orderMap)
            ) {
                // 本次移动在最新层级上是 no-op，但仍采纳其它窗口的更新，避免本地继续用旧快照。
                deckParentMap = latest.parentMap;
                deckOrderMap = latest.orderMap;
                return;
            }
            const movedName = deckNameByID.get(movedID) ?? movedID;
            const targetName = targetDeckID ? (deckNameByID.get(targetDeckID) ?? targetDeckID) : "全部卡组";
            deckParentMap = result.parentMap;
            deckOrderMap = result.orderMap;
            if (ctx.saveDeckTreeLayout) {
                await ctx.saveDeckTreeLayout({ parentMap: result.parentMap, orderMap: result.orderMap });
            } else {
                await ctx.saveDeckParentMap?.(result.parentMap);
                await ctx.saveDeckOrderMap?.(result.orderMap);
            }
            expandDeckPath(movedID);
            emitDeckListChanged("move", movedID);
            const message = zone === "after" && targetDeckID
                ? `已将「${movedName}」移到「${targetName}」下方`
                : targetDeckID
                    ? `已移动「${movedName}」到「${targetName}」下`
                    : `已移动「${movedName}」到根层`;
            await refreshAfterMutation();
            setUndoNotice(message, async () => {
                // 若其它窗口在本场移动后又改了层级，撤销旧快照会覆盖它们；此时安全跳过。
                const latest = await latestDeckLayout();
                if (
                    JSON.stringify(latest.parentMap) !== JSON.stringify(result.parentMap)
                    || JSON.stringify(latest.orderMap) !== JSON.stringify(result.orderMap)
                ) {
                    showMessage(t.managerUi?.undoSkippedStale ?? "", 3200, "info");
                    return;
                }
                deckParentMap = previousParent;
                deckOrderMap = previousOrder;
                if (ctx.saveDeckTreeLayout) {
                    await ctx.saveDeckTreeLayout({ parentMap: previousParent, orderMap: previousOrder });
                } else {
                    await ctx.saveDeckParentMap?.(previousParent);
                    await ctx.saveDeckOrderMap?.(previousOrder);
                }
                emitDeckListChanged("move", movedID);
                await refreshAfterMutation();
            });
        } catch (e) {
            deckParentMap = previousParent;
            deckOrderMap = previousOrder;
            showMessage(friendlyError(e), 3200, "error");
        } finally {
            deckDropBusy = false;
        }
    }

    function getCardDeckNames(blockID: string): string[] {
        const ids = deckMembershipMap.get(blockID);
        if (!ids || ids.length === 0) return [];
        const names: string[] = [];
        for (const id of ids) {
            const name = deckNameByID.get(id);
            if (name && !names.includes(name)) names.push(name);
        }
        return names;
    }

    function refreshManagerData(): void {
        invalidateSubtreePools();
        void loadDeckTreeCounts(true);
        void load();
    }

    /** 卡片/卡组成员变化后统一收口：失效子树缓存、重算树计数、重取当前列表。 */
    async function refreshAfterMutation(): Promise<void> {
        invalidateSubtreePools();
        const list = load();
        const counts = loadDeckTreeCounts(true);
        await Promise.all([list, counts]);
    }

    $effect(() => {
        const tree = deckTree;
        if (tree.byID.size === 0) return;
        const next = new Set(treeExpandedIDs);
        let changed = false;
        if (!treeRootsExpanded) {
            for (const root of tree.roots) {
                if (root.children.length > 0 && !next.has(root.id)) {
                    next.add(root.id);
                    changed = true;
                }
            }
            treeRootsExpanded = true;
        }
        if (deckScope?.id) {
            const node = tree.byID.get(deckScope.id);
            for (const id of node?.path ?? []) {
                if (id !== deckScope.id && !next.has(id)) {
                    next.add(id);
                    changed = true;
                }
            }
        }
        if (changed) treeExpandedIDs = next;
    });

    async function load(refreshCatalog: boolean | unknown = true) {
        const shouldForceCatalog = refreshCatalog !== false;
        // AR-6：快速分页/刷新并发时只接受最后一次响应
        const seq = ++loadSeq;
        loading = true;
        errorMsg = "";
        try {
            const v2State = ctx.getV2State?.() ?? null;
            const isV2 = v2State === "Active" && hasV2TransportAvailable();
            if (availableDecks.length === 0) {
                try {
                    const dl = isV2 ? await listDecksDualTrack(v2State) : (getRiffDecks ? await getRiffDecks() : []);
                    availableDecks = dl ?? [];
                } catch { /* 旁路 */ }
            }
            const activeDeckIDs = scopeDeckIDs();
            const isSubtreeScope = Boolean(deckScope && activeDeckIDs.length > 1);
            const sqlFn = getSqlQueryFn();
            const needsFullLibrarySearch = Boolean(
                deferredFilter.trim()
                || tagFilter
                || statusFilter === "suspended"
                // WO-06 空态根因 3：卡型/排序只是「当前页的呈现筛选」，不再触发全库重拉。
                // 旧实现把 cardTypeFilter/sortMode 也算进来，切一次卡型就把整库拉一遍，
                // 失败或被杀就落 0 张假空态；现在卡型筛选走 applyFilterAndSort（当前页）。
                || (typeof sqlFn === "function" && (statusFilter !== "all" || leechOnly || starredOnly)),
            );
            if (isSubtreeScope) {
                // 父组作用域：先取整棵子树的 blockID 并集，再在内存里筛选/分页。
                // 同一张卡属于多个子组时只保留一行（blockID 去重）。
                const pool = await fetchSubtreeBlocks(activeDeckIDs);
                if (seq !== loadSeq) return;
                for (const b of pool) {
                    plainTextCache.set(b.id, stripHtml(b.content));
                }
                const matched = applyFilterAndSort(pool, deferredFilter.trim().toLowerCase());
                const nextTotal = matched.length;
                const nextPageCount = Math.max(1, Math.ceil(nextTotal / PAGE_SIZE));
                if (page > nextPageCount) page = nextPageCount;
                const start = (page - 1) * PAGE_SIZE;
                libraryQueryActive = true;
                blocks = matched.slice(start, start + PAGE_SIZE);
                applyLoadedSelection();
                total = nextTotal;
                pageCount = nextPageCount;
            } else if (needsFullLibrarySearch && (isV2 || typeof sqlFn === "function" || tagFilter || statusFilter === "suspended")) {
                const pool = isV2
                    ? await fetchAllV2CardsForLibrary(v2State!, deckScope?.id ?? "", groupMode === "card")
                    : await fetchAllRiffCardsForLibrary(deckScope?.id ?? "");
                if (seq !== loadSeq) return;
                for (const b of pool) {
                    plainTextCache.set(b.id, stripHtml(b.content));
                }
                const matched = applyFilterAndSort(pool, deferredFilter.trim().toLowerCase());
                const nextTotal = matched.length;
                const nextPageCount = Math.max(1, Math.ceil(nextTotal / PAGE_SIZE));
                if (page > nextPageCount) {
                    page = nextPageCount;
                }
                const start = (page - 1) * PAGE_SIZE;
                libraryQueryActive = true;
                blocks = matched.slice(start, start + PAGE_SIZE);
                applyLoadedSelection();
                total = nextTotal;
                pageCount = nextPageCount;
            } else {
                libraryQueryActive = false;
                const cards = isV2
                    ? await runV2Query(() => queryCardsDualTrack({
                        v2State,
                        deckID: deckScope?.id ?? "",
                        page,
                        pageSize: PAGE_SIZE,
                        latestKey: "v2:manager:list",
                        ...(groupMode === "card" ? { groupBySource: false } : {}),
                    }))
                    : await getRiffCards(deckScope?.id ?? "", page, PAGE_SIZE);
                if (seq !== loadSeq) {
                    return; // 旧页响应不覆盖筛选、页码与选择
                }
                const nextPageCount = Math.max(1, cards.pageCount);
                if (page > nextPageCount) {
                    page = nextPageCount;
                    void load(false);
                    return;
                }
                // 同一块可同时属于内置卡组与自定义卡组（Svelte each 键不可重复）。
                // 折叠模式按块 ID 去重（一行一内容）；平铺模式按 cardID 去重（同源多卡各自一行）。
                const seen = new Set<string>();
                blocks = (cards.blocks ?? []).filter(b => {
                    if (!b.id) return false;
                    const key = groupMode === "card" ? (rowCardID(b) || b.id) : b.id;
                    if (seen.has(key)) return false;
                    seen.add(key);
                    plainTextCache.set(b.id, stripHtml(b.content));
                    return true;
                });
                if (isV2 && blocks.length > 0) {
                    await enrichBlocksWithSqlTags(blocks);
                    if (seq !== loadSeq) return;
                }
                applyLoadedSelection();
                total = cards.total;
                pageCount = nextPageCount;
            }
            if (seq === loadSeq) {
                void refreshTagCatalog(isV2, v2State, activeDeckIDs, shouldForceCatalog).then(() => {
                    if (!disposed && seq === loadSeq && availableDecks.length > 0
                        && !deckCountsLoaded && !deckCountsLoading) {
                        void loadDeckTreeCounts();
                    }
                });
            }
        } catch (e: any) {
            if (disposed) return;
            if (seq === loadSeq) {
                errorMsg = friendlyError(e, t);
            }
        } finally {
            if (disposed) return;
            if (seq === loadSeq) {
                loading = false;
                await restoreViewPosition();
            }
        }
    }

    async function restoreViewPosition() {
        if (disposed || !restorePositionOnLoad || loading || dueLoading || errorMsg || dueError) return;
        // 列表替换加载骨架后再恢复；到期筛选还需等其独立查询完成。
        await tick();
        if (disposed || !restorePositionOnLoad || loading || dueLoading) return;
        const pageEl = document.getElementById("lv-manager-page");
        if (pageEl) pageEl.scrollTop = restoreScrollTop;
        const focusEl = restoreFocusId ? document.getElementById(restoreFocusId) : null;
        if (focusEl instanceof HTMLElement && focusEl.isConnected) focusEl.focus({ preventScroll: true });
        restorePositionOnLoad = false;
    }

    function goto(p: number) {
        page = Math.min(Math.max(1, p), pageCount);
        resetScrollPosition();
        void load(false);
    }

    function resetScrollPosition() {
        restorePositionOnLoad = false;
        liveScrollTop = 0;
        const pageEl = document.getElementById("lv-manager-page");
        if (pageEl) pageEl.scrollTop = 0;
    }

    /** T-P1-05：加载完成后再决定选择集合——首次返回恢复已选行，其余刷新沿用清空语义。 */
    function applyLoadedSelection() {
        if (pendingRestoreSelected) {
            const wanted = new Set(pendingRestoreSelected);
            pendingRestoreSelected = null;
            const rowKeys = [...new Set(allFilteredBlocks.map(b => rowKeyOf(b)))];
            selected = rowKeys.filter(k => wanted.has(k));
        } else {
            // 新请求对应新结果，旧页面的选择不能作用于新分页或筛选结果。
            selected = [];
        }
    }

    function serializeView(): string {
        const payload: Record<string, unknown> = {
            filter: filterText,
            sort: sortMode,
            leechOnly,
            starredOnly,
            status: statusFilter,
            page,
            scrollTop: liveScrollTop,
            focusId: focusedControlId,
        };
        // T-P1-05：切页保现场——非默认筛选项与已选行随视图状态一起持久化。
        if (cardTypeFilter !== "all") payload.cardType = cardTypeFilter;
        if (tagFilter) payload.tag = tagFilter;
        if (groupMode !== "source") payload.groupMode = groupMode;
        if (selected.length > 0) payload.selected = selected.slice(0, 500);
        return JSON.stringify(payload);
    }

    function scheduleViewSave() {
        if (disposed) return;
        if (viewSaveTimer) clearTimeout(viewSaveTimer);
        // 滚动/焦点切换高频触发：400ms 合并窗口 + saveSettingsSoon 防抖，避免每个滚动停点都写同步盘。
        viewSaveTimer = setTimeout(() => {
            viewSaveTimer = null;
            if (!disposed && viewReady) {
                ctx.view?.save(serializeView());
            }
        }, 400);
    }

    function capturePageScroll(event: Event) {
        const el = event.currentTarget as HTMLElement;
        liveScrollTop = el.scrollTop;
        managerScrollTop = el.scrollTop;
        managerViewportHeight = el.clientHeight || managerViewportHeight;
        scheduleViewSave();
    }

    function capturePageFocus(event: FocusEvent) {
        const target = event.target instanceof HTMLElement ? event.target : null;
        const row = target?.closest<HTMLElement>("[data-manager-card-id]");
        focusedControlId = target?.id || row?.id || "";
        scheduleViewSave();
    }

    function clearDeckScope() {
        deckScope = null;
        resetResultFilters();
        selected = [];
        ctx.clearDeckScope?.();
        resetScrollPosition();
        void load();
    }

    function onDeckFilterChange(e: Event) {
        const val = (e.currentTarget as HTMLSelectElement).value;
        if (!val) {
            clearDeckScope();
        } else {
            const found = availableDecks.find(d => d.id === val);
            if (found) {
                deckScope = { id: found.id, name: found.name };
                resetResultFilters();
                selected = [];
                expandDeckPath(found.id);
                resetScrollPosition();
                void load();
            }
        }
    }

    function toggleSelect(id: string) {
        selected = selected.includes(id) ? selected.filter(x => x !== id) : [...selected, id];
    }

    const isAllSelected = $derived(allFilteredBlocks.length > 0 && allFilteredBlocks.every(b => selected.includes(rowKeyOf(b))));

    function toggleSelectAll() {
        if (isAllSelected) {
            selected = [];
        } else {
            // 平铺模式下同源多卡的行键各不相同，这里按行键去重后全选
            selected = [...new Set(allFilteredBlocks.map(b => rowKeyOf(b)))];
        }
    }

    /** 「今日到期」切换过滤项时拉取内核到期清单（AR-6：每次切入都重拉，评分后 due 集不陈旧） */
    async function onStatusChange() {
        const seq = ++dueSeq;
        dueError = "";
        dueSet = new Set();
        if (statusFilter !== "due") {
            dueLoading = false;
            void load(false);
            return;
        }
        dueLoading = true;
        try {
            const ids = await ctx.getDueBlockIDs();
            if (seq === dueSeq && statusFilter === "due") {
                dueSet = new Set(ids);
                await load(false);
            }
        } catch (e: any) {
            if (disposed) return;
            if (seq === dueSeq && statusFilter === "due") {
                dueError = friendlyError(e, t) || t.manager.dueLoadFailed;
            }
        } finally {
            if (disposed) return;
            if (seq === dueSeq) {
                dueLoading = false;
                await restoreViewPosition();
            }
        }
    }

    function applyStatusFilter(event: Event) {
        // Svelte 的自定义 change 处理先于 bind:value，显式读取本次选择。
        statusFilter = (event.currentTarget as HTMLSelectElement).value as typeof statusFilter;
        page = 1;
        resetScrollPosition();
        selected = [];
        void onStatusChange();
    }

    function applyTagFilter(event: Event) {
        // Svelte 的自定义 change 处理先于 bind:value，显式读取本次选择后再触发全库检索。
        tagFilter = (event.currentTarget as HTMLSelectElement).value;
        page = 1;
        selected = [];
        resetScrollPosition();
        void load(false);
    }

    function applyCardTypeFilter(event: Event) {
        cardTypeFilter = (event.currentTarget as HTMLSelectElement).value as typeof cardTypeFilter;
        selected = [];
        resetScrollPosition();
    }

    function toggleLeechFilter() {
        leechOnly = !leechOnly;
        selected = [];
        page = 1;
        resetScrollPosition();
        void load(false);
    }

    function toggleStarredFilter() {
        starredOnly = !starredOnly;
        selected = [];
        page = 1;
        resetScrollPosition();
        void load(false);
    }

    function clearFilters() {
        if (filterTimer) {
            clearTimeout(filterTimer);
            filterTimer = null;
        }
        filterDirty = false;
        filterText = "";
        deferredFilter = "";
        statusFilter = "all";
        cardTypeFilter = "all";
        tagFilter = "";
        sortMode = "default";
        pickedSaved = "";
        leechOnly = false;
        starredOnly = false;
        selected = [];
        page = 1;
        resetScrollPosition();
        // 使尚未完成的到期查询失效，避免旧结果重新打开到期过滤。
        dueSeq += 1;
        dueLoading = false;
        dueError = "";
        dueSet = new Set();
        void load();
    }

    /** 选中卡导出 CSV（274）：blockID,路径,内容（引号转义，BOM 便于 Excel） */
    function exportSelected() {
        if (selected.length === 0) { return; }
        const picked = blocks.filter(b => selected.includes(rowKeyOf(b)));
        const esc = (v: string) => `"${v.replace(/"/g, '""')}"`;
        const rows = ["blockID,path,content"];
        for (const b of picked) {
            rows.push(`${b.id},${esc((b.hPath as string) ?? "")},${esc(stripHtml(b.content))}`);
        }
        const blob = new Blob(["\uFEFF" + rows.join("\n")], { type: "text/csv;charset=utf-8" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `lv-cards-selected-${localDate(Date.now())}.csv`;
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    }

    /** W3：选中卡导出 Obsidian SR markdown（qa→「问 :: 答 #flashcards」；多挖空/无标记→cloze 原样） */
    function exportObsidianSr() {
        if (selected.length === 0) { return; }
        const picked = blocks.filter(b => selected.includes(rowKeyOf(b)));
        const lines = picked.map(b => srExportLine(stripHtml(b.content)));
        const md = composeSrExport(lines);
        const blob = new Blob([md], { type: "text/markdown" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `lv-cards-obsidian-${localDate(Date.now())}.md`;
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        showMessage(t.manager.obExportDone.replace("${n}", String(lines.filter(l => l.kind === "qa").length)).replace("${c}", String(lines.filter(l => l.kind === "cloze").length)), 2500, "info");
    }

    async function resolveSelectedDeckMappings(blockIDs: string[]): Promise<Map<string, string[]>> {
        const deckToIds = new Map<string, string[]>();
        const addDeck = (deckId: string, blkId: string) => {
            const clean = String(deckId || "").trim();
            if (!clean) return;
            const list = deckToIds.get(clean) ?? [];
            if (!list.includes(blkId)) list.push(blkId);
            deckToIds.set(clean, list);
        };
        const blockById = new Map(blocks.map(b => [b.id, b]));
        for (const id of blockIDs) {
            const foundDecks = new Set<string>();
            if (deckScope?.id) foundDecks.add(deckScope.id);
            const blk = blockById.get(id) as any;
            if (blk?.ial) {
                for (const d of extractDecksFromIal(String(blk.ial))) foundDecks.add(d);
            }
            if (blk?.riffCard?.deckID) foundDecks.add(String(blk.riffCard.deckID));
            const attrsFn = getBlockAttrsFn();
            if (foundDecks.size === 0 && typeof attrsFn === "function") {
                try {
                    const attrs = await attrsFn(id);
                    for (const d of String(attrs?.["custom-riff-decks"] || "").split(",").map(s => s.trim()).filter(Boolean)) {
                        foundDecks.add(d);
                    }
                } catch {}
            }
            for (const d of foundDecks) addDeck(d, id);
        }
        return deckToIds;
    }

    function resolveSelectedV2CardIDs(blockIDs: string[]): string[] {
        const byKey = new Map<string, any>();
        const blockById = new Map(blocks.map(b => [b.id, b]));
        for (const b of blocks as SearchBlock[]) {
            const key = rowKeyOf(b);
            if (key) byKey.set(key, b);
        }
        return blockIDs.map(id => {
            // 平铺模式传来的是 cardID 行键；折叠模式行键就是 blockID，两者都能命中
            const blk = byKey.get(id) ?? blockById.get(id) as any;
            return String(blk?.riffCard?.cardID ?? blk?.riffCard?.id ?? blk?.riffCardID ?? id);
        }).filter(Boolean);
    }

    /** 当前作用域是否动态卡组（按查询条件自动收卡）：徽章提示 + 移出走 exclude 语义。 */
    const scopeIsDynamic = $derived.by(() => {
        if (!deckScope) return false;
        const matched = availableDecks.find(d => d.id === deckScope?.id) as any;
        return Boolean((deckScope as any)?.isDynamic ?? matched?.isDynamic);
    });

    /** 选中卡里同时挂在多个卡组的数量：原生排期是一张卡一份，需要提示用户「改排期会连坐」。 */
    const sharedScheduleCount = $derived(
        (selected as string[]).filter((key) => {
            const blk = selectedRow(key);
            if (!blk) return false;
            return getCardDeckNames(blk.id).length > 1;
        }).length,
    );

    function resolveV2MembershipRemoveMode(): "automatic" | "exclude" {
        const matched = availableDecks.find(d => d.id === deckScope?.id) as any;
        const isDynamic = Boolean((deckScope as any)?.isDynamic ?? matched?.isDynamic);
        return isDynamic ? "exclude" : "automatic";
    }

    function batchRemove() {
        if (selected.length === 0 || batchBusy) return;
        // 平铺单卡视图下行键是 cardID：V2 批量操作按行键解析 cardID，V1 操作回退到块 ID
        const keys = [...selected];
        const blockIDs = rowKeysToBlockIDs(keys);
        confirmDialog({
            title: t.manager.batchRemove,
            content: `<div class="b3-typography">${t.manager.batchConfirm.replace("${n}", String(selected.length))}</div>`,
            confirm: async () => {
                if (batchBusy) return;
                const count = keys.length;
                batchBusy = "remove";
                batchError = "";
                try {
                    const v2State = ctx.getV2State?.() ?? null;
                    if (v2State === "Active" && hasV2TransportAvailable()) {
                        const cardIDs = resolveSelectedV2CardIDs(keys);
                        if (deckScope?.id) {
                            await setV2ReviewSetMembershipsSafe(deckScope.id, cardIDs, resolveV2MembershipRemoveMode());
                        } else {
                            await manageV2CardsSafe("remove", cardIDs);
                        }
                    } else {
                        const deckToIds = await resolveSelectedDeckMappings(blockIDs);
                        if (deckToIds.size > 0) {
                            for (const [dId, ids] of deckToIds.entries()) {
                                await removeRiffCards(dId, ids);
                            }
                        } else {
                            await removeRiffCards("", blockIDs);
                        }
                    }
                    if (ctx.detachCards) {
                        await ctx.detachCards(blockIDs);
                    }
                    invalidateDueCache(); // AT-4：删卡改变到期数
                    selected = [];
                    showMessage(t.manager.batchDone.replace("${n}", String(count)), 2000, "info");
                    await refreshAfterMutation();
                } catch (e: any) {
                    batchError = friendlyError(e, t);
                    showMessage(batchError, 3500, "error");
                } finally {
                    batchBusy = null;
                }
            },
        });
    }

    function batchReset() {
        if (selected.length === 0 || batchBusy) return;
        const keys = [...selected];
        const blockIDs = rowKeysToBlockIDs(keys);
        confirmDialog({
            title: t.manager.batchReset,
            content: `<div class="b3-typography">${t.manager.batchConfirm.replace("${n}", String(selected.length))}</div>`,
            confirm: async () => {
                if (batchBusy) return;
                const count = keys.length;
                batchBusy = "reset";
                batchError = "";
                try {
                    const v2State = ctx.getV2State?.() ?? null;
                    if (v2State === "Active" && hasV2TransportAvailable()) {
                        await manageV2CardsSafe("reset", resolveSelectedV2CardIDs(keys));
                    } else {
                        await resetRiffCards("0", "", "", blockIDs);
                        // SiYuan v3.8.12 ResetFlashcards 会先删后建并生成全新 cardID，回读最新 riffCardID 同步更新本地引用
                        const refreshed = await probeCardsByBlocks(blockIDs, { v2State: null }).catch(() => null);
                        const refreshedBlocks = refreshed?.riffBlocks ?? [];
                        if (refreshedBlocks.length) {
                            const freshByBlock = new Map<string, any>(refreshedBlocks.map((nb: any) => [String(nb.id), nb]));
                            blocks = blocks.map(blk => {
                                const fresh = freshByBlock.get(blk.id);
                                if (!fresh) return blk;
                                return {
                                    ...blk,
                                    ...(fresh.riffCard ? { riffCard: fresh.riffCard } : {}),
                                    ...(fresh.riffCardID ? { riffCardID: fresh.riffCardID } : {}),
                                };
                            });
                        }
                    }
                    invalidateDueCache(); // AT-4：重置调度数据改变到期数
                    selected = [];
                    showMessage(t.manager.batchResetDone.replace("${n}", String(count)), 2000, "info");
                    await load();
                } catch (e: any) {
                    batchError = friendlyError(e, t);
                    showMessage(batchError, 3500, "error");
                } finally {
                    batchBusy = null;
                }
            },
        });
    }

    async function batchSuspend(suspend: boolean) {
        if (selected.length === 0 || batchBusy) return;
        const keys = [...selected];
        const blockIDs = rowKeysToBlockIDs(keys);
        const cardIDs = resolveSelectedV2CardIDs(keys);
        batchBusy = suspend ? "suspend" : "unsuspend";
        batchError = "";
        try {
            const v2State = ctx.getV2State?.() ?? null;
            if (v2State === "Active" && hasV2TransportAvailable()) {
                await manageV2CardsSafe(suspend ? "suspend" : "resume", cardIDs);
                if (!suspend) {
                    const setAttrsFn = getSetBlockAttrsFn();
                    if (typeof setAttrsFn === "function") {
                        await Promise.all(blockIDs.map(id => setAttrsFn(id, { "custom-lv-dismissed": null }).catch(() => {})));
                    }
                }
            } else {
                const setAttrsFn = getSetBlockAttrsFn();
                if (suspend) {
                    await ctx.suspendCards?.(cardIDs);
                    if (typeof setAttrsFn === "function") {
                        await Promise.all(blockIDs.map(id => setAttrsFn(id, { "custom-lv-dismissed": "true" }).catch(() => {})));
                    }
                } else {
                    await ctx.unsuspendCards?.(cardIDs);
                    if (typeof setAttrsFn === "function") {
                        await Promise.all(blockIDs.map(id => setAttrsFn(id, { "custom-lv-dismissed": null }).catch(() => {})));
                    }
                }
            }
            invalidateDueCache();
            selected = [];
            showMessage(
                (suspend ? (t.managerUi?.suspendedN ?? "") : (t.managerUi?.unsuspendedN ?? "")).replace("{n}", String(blockIDs.length)),
                2200,
                "info",
            );
            await load();
        } catch (e: any) {
            batchError = friendlyError(e, t);
            showMessage(batchError, 3500, "error");
        } finally {
            batchBusy = null;
        }
    }

    /**
     * WO-06：解除原生埋藏。复习页「今天不学」/兄弟卡埋藏把卡推进 buried 状态后，
     * 管理页需要一个显式出口把卡放回队列（不再只能等次日）。
     */
    async function batchUnbury() {
        if (selected.length === 0 || batchBusy) return;
        const cardIDs = resolveSelectedV2CardIDs([...selected]);
        if (cardIDs.length === 0) return;
        batchBusy = "suspend";
        batchError = "";
        try {
            const ok = await unburyV2Cards(cardIDs);
            if (!ok) throw new Error("当前内核不支持解除埋藏");
            invalidateDueCache();
            showMessage((t.managerUi?.unburiedN ?? "").replace("{n}", String(cardIDs.length)), 2200, "info");
            selected = [];
            await load();
        } catch (e: any) {
            batchError = friendlyError(e, t);
            showMessage(batchError, 3500, "error");
        } finally {
            batchBusy = null;
        }
    }

    // ---- 3.9 原生管理（暂停/旗标/排期预设/标签）----
    type NativeManageKind = "flag" | "preset" | "tag";
    let nativeManageKind = $state<NativeManageKind | null>(null);
    let nativeBusy = $state(false);
    let nativeError = $state("");
    let nativePresets = $state<V2NativePreset[]>([]);
    let nativeTags = $state<V2NativeTag[]>([]);
    let nativeSelectedPresetID = $state("");
    let nativePresetScope = $state<"card" | "notebook">("card");
    let nativeSelectedTagIDs = $state<string[]>([]);
    let nativeNewTagName = $state("");

    function isV2NativeManageAvailable(): boolean {
        return (ctx.getV2State?.() ?? null) === "Active" && hasV2TransportAvailable();
    }

    async function openNativeManage(kind: NativeManageKind) {
        if (!isV2NativeManageAvailable()) {
            showMessage(t.managerUi?.v2Unavailable ?? "", 3200, "info");
            return;
        }
        nativeManageKind = kind;
        nativeError = "";
        nativeNewTagName = "";
        nativeBusy = true;
        try {
            if (kind === "preset") {
                nativePresets = await listV2SchedulerPresets("Active");
                nativeSelectedPresetID = nativePresets[0]?.id ?? "";
                nativePresetScope = "card";
            } else if (kind === "tag") {
                nativeTags = await listV2CardTags("Active");
                nativeSelectedTagIDs = [];
            }
        } catch (e: any) {
            nativeError = friendlyError(e, t);
        } finally {
            nativeBusy = false;
        }
    }

    function closeNativeManage() {
        if (nativeBusy) return;
        nativeManageKind = null;
        nativeError = "";
    }

    async function applyNativeFlag(flag: number) {
        if (nativeBusy || selected.length === 0) return;
        nativeBusy = true;
        nativeError = "";
        try {
            const cardIDs = resolveSelectedV2CardIDs([...selected]);
            if (cardIDs.length === 0) throw new Error("未找到可写入的原生卡片 ID");
            await setV2CardFlag(cardIDs, flag as 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7);
            showMessage((flag === 0 ? (t.managerUi?.flagCleared ?? "") : (t.managerUi?.flagSet ?? "")).replace("{n}", String(cardIDs.length)).replace("{flag}", String(flag)), 2400, "info");
            nativeManageKind = null;
            selected = [];
            await load();
        } catch (e: any) {
            nativeError = friendlyError(e, t);
            showMessage(nativeError, 3600, "error");
        } finally {
            nativeBusy = false;
        }
    }

    async function applyNativePreset() {
        if (nativeBusy || selected.length === 0) return;
        const presetID = nativeSelectedPresetID.trim();
        if (!presetID) {
            nativeError = "请选择一个排期预设";
            return;
        }
        nativeBusy = true;
        nativeError = "";
        try {
            if (nativePresetScope === "card") {
                const cardIDs = resolveSelectedV2CardIDs([...selected]);
                if (cardIDs.length === 0) throw new Error("未找到可写入的原生卡片 ID");
                await setV2CardPreset(cardIDs, presetID);
                showMessage((t.managerUi?.presetApplied ?? "").replace("{n}", String(cardIDs.length)), 2400, "info");
            } else {
                const selectedSet = new Set(selected);
                const notebookIDs = new Set<string>();
                for (const blk of blocks as any[]) {
                    if (!selectedSet.has(blk.id)) continue;
                    const notebookID = String(blk?.riffCard?.notebookID ?? "").trim();
                    if (notebookID) notebookIDs.add(notebookID);
                }
                if (notebookIDs.size === 0) {
                    throw new Error("选中的卡片未返回笔记本信息，无法写入笔记本学习策略");
                }
                for (const notebookID of notebookIDs) {
                    await saveV2NotebookStudyPolicy("Active", notebookID, presetID);
                }
                showMessage((t.managerUi?.notebookPresetUpdated ?? "").replace("{n}", String(notebookIDs.size)), 2400, "info");
            }
            nativeManageKind = null;
            selected = [];
            await load();
        } catch (e: any) {
            nativeError = friendlyError(e, t);
            showMessage(nativeError, 3600, "error");
        } finally {
            nativeBusy = false;
        }
    }

    async function applyNativeTags() {
        if (nativeBusy || selected.length === 0) return;
        nativeBusy = true;
        nativeError = "";
        try {
            const tagIDs = [...nativeSelectedTagIDs];
            const newName = nativeNewTagName.trim();
            if (newName) {
                const existing = nativeTags.find(tag => tag.name.trim().toLowerCase() === newName.toLowerCase());
                if (existing) {
                    tagIDs.push(existing.id);
                } else {
                    const saved = await saveV2CardTag(newName);
                    tagIDs.push(saved.id);
                    nativeTags = [...nativeTags, saved];
                }
            }
            const uniqueTagIDs = [...new Set(tagIDs)];
            if (uniqueTagIDs.length === 0) throw new Error("请选择或输入至少一个原生标签");
            let updated = 0;
            for (const rowKey of selected) {
                const blk = selectedRow(rowKey);
                const cardID = rowCardID(blk) || String(blk?.riffCardID ?? "");
                if (!blk || !cardID) continue;
                // setTagAssignments 会原子替换每张卡片的标签集合，先保留原有 cardTagIDs 再追加。
                const current = Array.isArray((blk as any)?.riffCard?.cardTagIDs) ? (blk as any).riffCard.cardTagIDs.map(String) : [];
                const next = [...new Set([...current, ...uniqueTagIDs])];
                await assignV2CardTags([cardID], next);
                updated += 1;
            }
            showMessage((t.managerUi?.tagsAdded ?? "").replace("{n}", String(updated)), 2400, "info");
            nativeManageKind = null;
            nativeNewTagName = "";
            nativeSelectedTagIDs = [];
            selected = [];
            await load();
        } catch (e: any) {
            nativeError = friendlyError(e, t);
            showMessage(nativeError, 3600, "error");
        } finally {
            nativeBusy = false;
        }
    }

    /**
     * WO-06：从选中卡片上移除原生标签（其余标签保留）。
     * setTagAssignments 是原子替换，所以必须「当前标签 − 要移除的标签」后再整体写回。
     */
    async function removeNativeTags() {
        if (nativeBusy || selected.length === 0) return;
        const removed = [...nativeSelectedTagIDs];
        if (removed.length === 0) return;
        nativeBusy = true;
        nativeError = "";
        try {
            let updated = 0;
            for (const rowKey of selected) {
                const blk = selectedRow(rowKey);
                const cardID = rowCardID(blk) || String(blk?.riffCardID ?? "");
                if (!blk || !cardID) continue;
                const current: string[] = Array.isArray((blk as any)?.riffCard?.cardTagIDs)
                    ? (blk as any).riffCard.cardTagIDs.map(String)
                    : [];
                const next = current.filter(id => !removed.includes(id));
                if (next.length === current.length) continue; // 没有该标签，跳过无谓写入
                await assignV2CardTags([cardID], next);
                updated += 1;
            }
            showMessage(updated > 0 ? (t.managerUi?.tagsRemoved ?? "").replace("{n}", String(updated)) : (t.managerUi?.noTagsToRemove ?? ""), 2400, "info");
            nativeManageKind = null;
            nativeSelectedTagIDs = [];
            selected = [];
            await load();
        } catch (e: any) {
            nativeError = friendlyError(e, t);
            showMessage(nativeError, 3600, "error");
        } finally {
            nativeBusy = false;
        }
    }

    /** WO-06：清除单卡预设覆盖（回落到卡组/笔记本预设），保留卡型与排期。 */
    async function clearNativePreset() {
        if (nativeBusy || selected.length === 0) return;
        nativeBusy = true;
        nativeError = "";
        try {
            const cardIDs = resolveSelectedV2CardIDs([...selected]);
            if (cardIDs.length === 0) throw new Error("未找到可写入的原生卡片 ID");
            await clearV2CardPreset(cardIDs);
            showMessage((t.managerUi?.presetOverrideCleared ?? "").replace("{n}", String(cardIDs.length)), 2400, "info");
            nativeManageKind = null;
            selected = [];
            await load();
        } catch (e: any) {
            nativeError = friendlyError(e, t);
            showMessage(nativeError, 3600, "error");
        } finally {
            nativeBusy = false;
        }
    }

    let showDeckModal = $state(false);
    let modalMode = $state<"add" | "move">("add");
    let selectedDeckId = $state("");
    let newDeckNameInput = $state("");
    let deckActionBusy = $state(false);

    async function openBatchDeckModal(mode: "add" | "move") {
        if (selected.length === 0 || batchBusy !== null) return;
        modalMode = mode;
        selectedDeckId = "";
        newDeckNameInput = "";
        try {
            const v2State = ctx.getV2State?.() ?? null;
            availableDecks = (v2State === "Active" && hasV2TransportAvailable())
                ? await listDecksDualTrack(v2State)
                : ((await getRiffDecks?.()) ?? []);
            if (availableDecks.length > 0) {
                const firstOther = availableDecks.find(d => d.id !== deckScope?.id) ?? availableDecks[0];
                selectedDeckId = firstOther.id;
            }
            showDeckModal = true;
        } catch (e: any) {
            showMessage(friendlyError(e, t), 3000, "error");
        }
    }

    async function submitBatchDeckAction() {
        if (deckActionBusy || selected.length === 0) return;
        let targetDeckId = selectedDeckId;
        let targetDeckName = "";
        const v2State = ctx.getV2State?.() ?? null;

        if (newDeckNameInput.trim()) {
            try {
                deckActionBusy = true;
                const created = (v2State === "Active" && hasV2TransportAvailable())
                    ? await createReviewSetOrRiffDeck(v2State, newDeckNameInput.trim())
                    : ((await createRiffDeck?.(newDeckNameInput.trim())) as any);
                targetDeckId = created?.id ?? created?.deck?.id ?? "";
                targetDeckName = newDeckNameInput.trim();
                if (targetDeckId) {
                    const createdDeck = (created?.deck ?? created) as RiffDeck;
                    availableDecks = [...availableDecks.filter(deck => deck.id !== targetDeckId), { ...createdDeck, id: targetDeckId, name: targetDeckName }];
                    emitDeckListChanged("create", targetDeckId);
                }
            } catch (e: any) {
                deckActionBusy = false;
                showMessage(friendlyError(e, t), 3500, "error");
                return;
            }
        } else {
            const found = availableDecks.find(d => d.id === targetDeckId);
            targetDeckName = found?.name ?? targetDeckId;
        }

        if (!targetDeckId) {
            showMessage(t.managerUi?.needTargetDeck ?? "", 2500, "info");
            return;
        }

        deckActionBusy = true;
        batchError = "";
        const blockIDs = [...selected];
        const encryptedBlocked = await encryptedBlockedTextFor(blockIDs);
        if (encryptedBlocked) {
            deckActionBusy = false;
            batchError = encryptedBlocked;
            showMessage(encryptedBlocked, 3400, "error");
            return;
        }
        try {
            if (v2State === "Active" && hasV2TransportAvailable()) {
                const cardIDs = resolveSelectedV2CardIDs(blockIDs);
                await setV2ReviewSetMembershipsSafe(targetDeckId, cardIDs, "include");
                if (modalMode === "move" && deckScope?.id && deckScope.id !== targetDeckId) {
                    await setV2ReviewSetMembershipsSafe(deckScope.id, cardIDs, resolveV2MembershipRemoveMode());
                }
            } else {
                const enrollFn = getEnrollDualTrackFn();
                const addFn = getAddRiffCardsFn();
                if (typeof enrollFn === "function") {
                    await enrollFn({ v2State, deckID: targetDeckId, blockIDs, legacyAddFn: addFn });
                } else if (typeof addFn === "function") {
                    await addFn(targetDeckId, blockIDs);
                }
                if (modalMode === "move" && deckScope?.id && deckScope.id !== targetDeckId) {
                    // topic#89：移动统一为「只移出当前卡组，保留其他卡组」，与 V2/拖拽语义对齐
                    await removeRiffCards(deckScope.id, blockIDs);
                }
            }
            invalidateDueCache();
            const effectiveMove = modalMode === "move" && Boolean(deckScope?.id);
            const doneMsg = effectiveMove
                ? (t.manager.batchMoveDone ?? "已将 ${n} 张卡片移动至卡组「${deck}」").replace("${n}", String(blockIDs.length)).replace("${deck}", targetDeckName)
                : (t.manager.batchAddDone ?? "已将 ${n} 张卡片加入卡组「${deck}」").replace("${n}", String(blockIDs.length)).replace("${deck}", targetDeckName);
            showMessage(doneMsg, 2500, "info");
            selected = [];
            showDeckModal = false;
            await refreshAfterMutation();
        } catch (e: any) {
            batchError = friendlyError(e, t);
            showMessage(batchError, 3500, "error");
        } finally {
            deckActionBusy = false;
        }
    }

    /** 键盘快捷删除当前焦点卡片；删除后把焦点留在相邻卡片，避免回到页面顶部。 */
    function removeOne(b: SearchBlock, rowIndex: number) {
        if (batchBusy) return;
        confirmDialog({
            title: t.manager.deleteCard,
            content: `<div class="b3-typography">${t.manager.deleteConfirm}</div>`,
            confirm: async () => {
                if (batchBusy) return;
                batchBusy = "remove";
                batchError = "";
                try {
                    const v2State = ctx.getV2State?.() ?? null;
                    if (v2State === "Active" && hasV2TransportAvailable()) {
                        const cardIDs = resolveSelectedV2CardIDs([b.id]);
                        if (deckScope?.id) {
                            await setV2ReviewSetMembershipsSafe(deckScope.id, cardIDs, resolveV2MembershipRemoveMode());
                        } else {
                            await manageV2CardsSafe("remove", cardIDs);
                        }
                    } else {
                        const deckIDs = new Set<string>();
                        if (deckScope?.id) deckIDs.add(deckScope.id);
                        if (b.ial) {
                            for (const d of extractDecksFromIal(String(b.ial))) deckIDs.add(d);
                        }
                        if (deckIDs.size === 0) {
                            const attrsFn = getBlockAttrsFn();
                            const attrs = typeof attrsFn === "function" ? await attrsFn(b.id).catch(() => ({} as Record<string, string>)) : ({} as Record<string, string>);
                            for (const d of String(attrs?.["custom-riff-decks"] || "").split(",").map(s => s.trim()).filter(Boolean)) {
                                deckIDs.add(d);
                            }
                        }
                        if (deckIDs.size > 0) {
                            for (const deckID of deckIDs) {
                                await removeRiffCards(deckID, [b.id]);
                            }
                        } else {
                            await removeRiffCards("", [b.id]);
                        }
                    }
                    if (ctx.detachCards) {
                        await ctx.detachCards([b.id]);
                    }
                    invalidateDueCache();
                    showMessage(t.manager.deleteDone, 2000, "info");
                    await refreshAfterMutation();
                    if (page > pageCount) {
                        page = pageCount;
                        await load(false);
                    }
                    await tick();
                    focusRowAt(Math.min(rowIndex, filteredBlocks.length - 1));
                } catch (e: any) {
                    batchError = friendlyError(e, t);
                    showMessage(batchError, 3500, "error");
                } finally {
                    batchBusy = null;
                }
            },
        });
    }

    async function focusRowAt(index: number) {
        if (index < 0 || index >= allFilteredBlocks.length) return;
        let rel = index;
        if (allFilteredBlocks.length > MANAGER_VIRTUAL_THRESHOLD) {
            const state = createVirtualListState({
                itemCount: allFilteredBlocks.length, viewportHeight: managerViewportHeight,
                rowHeight: MANAGER_ROW_HEIGHT, scrollTop: managerScrollTop, overscan: 6,
            });
            const top = state.ensureVisible(index, "nearest");
            managerScrollTop = top;
            liveScrollTop = top;
            const pageEl = document.getElementById("lv-manager-page");
            if (pageEl) pageEl.scrollTop = top;
            await tick();
            rel = index - managerVirtualRange.start;
        }
        const rows = Array.from(document.querySelectorAll<HTMLElement>(".lv-list .lv-row-main"));
        rows[rel]?.focus({ preventScroll: true });
    }

    function onRowKeydown(event: KeyboardEvent, b: SearchBlock, rowIndex: number) {
        // 仅处理无修饰键的列表导航，避免抢占浏览器/宿主的组合快捷键。
        if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
        if (event.key === "ArrowUp" || event.key === "ArrowDown") {
            event.preventDefault();
            focusRowAt(rowIndex + (event.key === "ArrowUp" ? -1 : 1));
        } else if (event.key === "Enter") {
            event.preventDefault();
            openDetail(b);
        } else if (event.key === "Delete") {
            event.preventDefault();
            removeOne(b, rowIndex);
        }
    }

    function escapeHtmlText(str: string): string {
        return str
            .replace(/&/g, "&amp;")
            .replace(/</g, "&lt;")
            .replace(/>/g, "&gt;")
            .replace(/"/g, "&quot;")
            .replace(/'/g, "&#39;");
    }

    function highlightSearchHit(text: string, query: string): string {
        const clean = text || "";
        const q = query.trim();
        if (!q) return escapeHtmlText(clean);
        const escapedQuery = q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const parts = clean.split(new RegExp(`(${escapedQuery})`, "gi"));
        return parts.map(part => {
            if (part.toLowerCase() === q.toLowerCase()) {
                return `<mark class="lv-search-hit">${escapeHtmlText(part)}</mark>`;
            }
            return escapeHtmlText(part);
        }).join("");
    }

    function openDetail(b: SearchBlock) {
        detailRequestSeq += 1;
        detail = b;
        // BK-2：详情打开时载入该块的关系视图（本地镜像，增删后经 ctx 刷新）
        detailRelations = ctx.relationsOfBlock?.(b.id) ?? [];
        detailKo = ctx.ko ? ctx.ko.snapshot(b.id) : null;
        detailVersions = ctx.contentVersionsOf?.(b.id) ?? [];
        // BI-5：详情打开时载入内容状态快照（null=未开档）
        detailLc = ctx.lc ? ctx.lc.snapshot(b.id) : null;
    }

    // 维护页可以在管理器已挂载时再次请求定点打开；监听上下文变化，避免只在首次加载时处理。
    $effect(() => {
        const targetID = ctx.initialBlockID?.trim();
        if (!targetID) {
            initialDetailOpened = "";
            return;
        }
        if (targetID === initialDetailOpened) return;
        initialDetailOpened = targetID;
        const seq = ++detailRequestSeq;
        let cancelled = false;
        void (async () => {
            try {
                const detailProbe = await probeCardsByBlocks([targetID], {
                    v2State: ctx.getV2State?.() ?? null,
                    fallbackOnEmpty: true,
                });
                const detailCards = detailProbe.byBlock.get(targetID) ?? [];
                const probed = detailCards.find(c => c.raw)?.raw
                    ?? detailProbe.cards.find(c => c.blockID === targetID && c.raw)?.raw
                    ?? detailProbe.riffBlocks?.find((b: any) => String(b?.id ?? "") === targetID);
                let target = (probed ? { ...probed, id: targetID } : null)
                    ?? blocks.find(b => b.id === targetID);
                if (!target && detailCards.length > 0) {
                    // V2 探针记录无原始块正文（raw 仅 riff 有）：用编号命中 byBlock 的卡记录，
                    // 正文优先经宿主 blockContent 读取；读不到也打开详情（不误报「未找到卡片」）。
                    const first = detailCards[0];
                    let content = "";
                    if (ctx.blockContent) {
                        try {
                            const md = await ctx.blockContent(targetID);
                            if (md !== null) content = md;
                        } catch { /* 读取失败仍打开详情空正文 */ }
                    }
                    target = {
                        id: targetID,
                        content,
                        riffCard: {
                            id: first.cardID,
                            cardID: first.cardID,
                            sourceID: first.sourceID,
                            sourceType: first.sourceType,
                            deckID: first.reviewSetIDs[0] ?? "",
                            ...(first.stateRevisionID ? { stateRevisionID: first.stateRevisionID } : {}),
                        },
                    } as SearchBlock;
                }
                if (!target && ctx.blockContent) {
                    const md = await ctx.blockContent(targetID);
                    if (md !== null) {
                        target = { id: targetID, content: md } as SearchBlock;
                    }
                }
                if (!cancelled && seq === detailRequestSeq) {
                    if (target) {
                        openDetail(target);
                    } else {
                        showMessage(t.managerUi?.cardNotFound ?? "", 2500, "info");
                    }
                }
            } catch {
                // 定点详情失败不影响管理器列表；列表错误仍由本次 load 负责呈现。
            } finally {
                if (!cancelled) ctx.onInitialBlockConsumed?.();
            }
        })();
        return () => { cancelled = true; };
    });

    async function handleCardDetailSaved(blockID: string) {
        if (!blockID) return;
        // 详情编辑成功后：即时更新本地 detail 与 blocks 列表项，杜绝关抽屉后看到旧内容的感知脱节
        if (ctx.blockContent) {
            try {
                const latestMd = await ctx.blockContent(blockID);
                if (latestMd !== null) {
                    if (detail && detail.id === blockID) {
                        detail = { ...detail, content: latestMd };
                    }
                    const targetIdx = blocks.findIndex(b => b.id === blockID);
                    if (targetIdx >= 0) {
                        blocks[targetIdx] = { ...blocks[targetIdx], content: latestMd };
                    }
                }
            } catch {
                // 非致命刷新
            }
        }
        await ctx.onCardContentSaved?.(blockID);
        if (detail?.id === blockID) {
            detailVersions = ctx.contentVersionsOf?.(blockID) ?? [];
        }
    }

    function openDoc(block: SearchBlock) {
        try {
            if (ctx.openDoc) {
                ctx.openDoc(block.id, false);
            } else {
                openTab({ app: ctx.app, doc: { id: block.id, zoomIn: false } });
            }
        } catch (e: unknown) {
            showMessage(friendlyError(e, t), 2500, "error");
        }
    }

    async function openNativeDocMenu(block: SearchBlock, e: MouseEvent) {
        let boxId = typeof block.box === "string" ? block.box : "";
        let rootId = typeof block.rootID === "string" ? block.rootID : "";
        const sqlFn = getSqlQueryFn();
        if ((!boxId || !rootId) && typeof sqlFn === "function") {
            try {
                const rows = await sqlFn(`SELECT box, root_id FROM blocks WHERE id = '${block.id.replace(/'/g, "''")}' LIMIT 1`);
                if (rows && rows[0]) {
                    boxId = boxId || String(rows[0].box ?? "");
                    rootId = rootId || String(rows[0].root_id ?? "");
                }
            } catch {}
        }
        if (boxId) {
            await showDocTreeNativeMenu({
                notebookId: boxId,
                docId: rootId || block.id,
                position: { x: e.clientX, y: e.clientY },
            });
        }
    }

    onMount(() => {
        savedList = ctx.savedFilters();
        // BI-17：返回卡库时恢复筛选、排序、页码、滚动位置和最后焦点。
        const v = parseManagerView(ctx.view?.initial ?? undefined);
        if (v) {
            filterText = v.filter;
            deferredFilter = v.filter;
            sortMode = v.sort as typeof sortMode;
            leechOnly = v.leechOnly;
            starredOnly = v.starredOnly === true;
            statusFilter = v.status as typeof statusFilter;
            page = v.page;
            restoreScrollTop = v.scrollTop;
            restoreFocusId = v.focusId;
            liveScrollTop = v.scrollTop;
            focusedControlId = v.focusId;
            if (v.cardType) cardTypeFilter = v.cardType as typeof cardTypeFilter;
            if (v.tag) tagFilter = v.tag;
            if (v.groupMode === "card") groupMode = "card";
            if (v.selected && v.selected.length > 0) pendingRestoreSelected = [...v.selected];
            restorePositionOnLoad = true;
        }
        viewReady = true;
        if (statusFilter === "due") void onStatusChange();
        else void load();
        // 同步/其他窗口写入后，当前管理器保持筛选和页签位置但重读卡片快照。
        const offStores = ctx.onStoresChanged?.(() => {
            starredSet = new Set(ctx.getStarredCardIDs?.() ?? []);
            // 其它窗口可能刚改了层级；空闲时同步到本地，避免继续用挂载快照。
            if (!deckDropBusy && !treeMoveBusy) {
                deckParentMap = normalizeDeckParentMap(ctx.deckParentMap ?? deckParentMap);
                deckOrderMap = normalizeDeckOrderMap(ctx.deckOrderMap ?? deckOrderMap);
            }
            if (storesChangedTimer) clearTimeout(storesChangedTimer);
            storesChangedTimer = setTimeout(() => {
                storesChangedTimer = null;
                invalidateSubtreePools();
                void loadDeckTreeCounts(true);
                void load();
                if (statusFilter === "due") void onStatusChange();
            }, 180);
        });
        const offReviewed = ctx.onReviewed?.(() => {
            starredSet = new Set(ctx.getStarredCardIDs?.() ?? []);
            if (storesChangedTimer) clearTimeout(storesChangedTimer);
            storesChangedTimer = setTimeout(() => {
                storesChangedTimer = null;
                invalidateSubtreePools();
                void loadDeckTreeCounts(true);
                void load();
                if (statusFilter === "due") void onStatusChange();
            }, 180);
        });
        return () => {
            disposed = true;
            offStores?.();
            offReviewed?.();
            if (viewSaveTimer) {
                clearTimeout(viewSaveTimer);
                viewSaveTimer = null;
            }
            if (viewReady) ctx.view?.save(serializeView());
            if (storesChangedTimer) {
                clearTimeout(storesChangedTimer);
                storesChangedTimer = null;
            }
            if (filterTimer) {
                clearTimeout(filterTimer);
                filterTimer = null;
            }
        };
    });

    // BI-17：视图变化即持久化（经 scheduleViewSave 防抖排队，避免高频输入与滚动瞬时写盘）
    $effect(() => {
        void [filterText, sortMode, leechOnly, starredOnly, statusFilter, page, cardTypeFilter, tagFilter, groupMode, selected];
        if (viewReady) scheduleViewSave();
    });

    function saveCurrent() {
        if (!filterText.trim()) {
            return;
        }
        ctx.saveFilter(filterText.trim(), filterText.trim());
        savedList = ctx.savedFilters();
        pickedSaved = filterText.trim();
        showMessage(t.manager.filterSaved, 1500, "info");
    }

    function applySaved() {
        const f = savedList.find(x => x.name === pickedSaved);
        if (f) {
            filterText = f.filter;
            selected = [];
            filterDirty = true;
        }
    }

    function deleteSaved() {
        if (!pickedSaved) return;
        const name = pickedSaved;
        confirmDialog({
            title: t.manager.deleteSaved,
            content: `<div class="b3-typography">${t.manager.deleteSavedConfirm ?? "确定删除已保存的筛选？此操作不可撤销。"}</div>`,
            confirm: () => {
                ctx.deleteFilter(name);
                savedList = ctx.savedFilters();
                if (pickedSaved === name) pickedSaved = "";
            },
        });
    }

    function onWindowKeydown(e: KeyboardEvent) {
        if (!shouldHandleWindowShortcut(e, pageRootEl)) return;
        if (e.key === "/" || ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f")) {
            e.preventDefault();
            const input = document.getElementById("lv-manager-filter") as HTMLInputElement | null;
            input?.focus();
            input?.select();
        } else if (e.key === "r" && !e.ctrlKey && !e.metaKey && !e.altKey) {
            if (!loading && batchBusy === null) {
                e.preventDefault();
                refreshManagerData();
            }
        }
    }
</script>

<svelte:window onkeydown={onWindowKeydown} />

<LvPage
    bind:rootEl={pageRootEl}
    pageId="lv-manager-page"
    onscroll={capturePageScroll}
    onfocusin={capturePageFocus}
    eyebrow="卡片管理"
    title={t.manager.title}
    subtitle={t.manager.scopeNote}
>
    {#snippet actions()}
        <div class="lv-filter-wrap">
            <input
                id="lv-manager-filter"
                class="b3-text-field lv-filter"
                type="text"
                aria-label={t.manager.filterLabel}
                title={`${t.manager.filterPlaceholder} (/)`}
                aria-keyshortcuts="/"
                placeholder={t.manager.filterPlaceholder}
                spellcheck="false"
                autocomplete="off"
                bind:value={filterText}
                oninput={() => { selected = []; filterDirty = true; }}
                onkeydown={(e) => { if (isImeComposing(e)) return; if (e.key === "Escape" && filterText) { e.stopPropagation(); filterText = ""; selected = []; filterDirty = true; } }}
            />
            {#if filterText}
                <button
                    type="button"
                    class="lv-filter-clear"
                    aria-label={t.manager.clearSearch ?? "清空搜索"}
                    onclick={() => { filterText = ""; selected = []; filterDirty = true; }}
                ><LvIcon name="close" size={12} /></button>
            {/if}
        </div>
        <button
            type="button"
            class="b3-button b3-button--small b3-button--outline lv-btn-tool lv-mgr-filter-toggle"
            class:lv-mgr-filter-toggle--active={mobileFiltersOpen || activeSecondaryFilterCount > 0}
            aria-expanded={mobileFiltersOpen}
            aria-controls="lv-mgr-filters-panel"
            onclick={() => (mobileFiltersOpen = !mobileFiltersOpen)}
        >
            <span>{t.managerUi?.filter ?? "筛选"}{activeSecondaryFilterCount > 0 ? ` (${activeSecondaryFilterCount})` : ""}</span>
            <span aria-hidden="true">{mobileFiltersOpen ? "▴" : "▾"}</span>
        </button>
        <button
            class="b3-button b3-button--small b3-button--outline lv-btn-tool lv-mgr-refresh-btn"
            disabled={loading || batchBusy !== null}
            title={`${loading ? t.dashboard.loading : t.dashboard.refresh} (r)`}
            aria-keyshortcuts="r"
            onclick={refreshManagerData}
        >
            <LvIcon name="refresh" size={13} />
            <span class="lv-mgr-refresh-label">{loading ? t.dashboard.loading : t.dashboard.refresh}</span>
        </button>
        <button
            type="button"
            class="b3-button b3-button--small b3-button--outline lv-btn-tool lv-mgr-tree-toggle"
            aria-haspopup="dialog"
            aria-expanded={treeDrawerOpen}
            aria-controls="lv-mgr-tree-drawer"
            aria-label={t.deckTree?.open ?? "卡组目录"}
            onclick={() => (treeDrawerOpen = true)}
        >
            <LvIcon name="cards" size={13} />
            <span>{t.deckTree?.open ?? "卡组"}</span>
        </button>
    {/snippet}

    <!-- T-管理器 R53 工具行：排序/筛选/保存独立于页头搜索；窄屏默认折叠进面板 -->
    <div class="lv-mgr-toolbar">
        <div id="lv-mgr-filters-panel" class="lv-mgr-filters-panel" class:is-open={mobileFiltersOpen}>
        {#if filterText}
            <button class="b3-button b3-button--small lv-btn-ghost" title={t.manager.saveFilter} disabled={!filterText.trim()} onclick={saveCurrent}><LvIcon name="star" size={15} /> {t.manager.saveFilter}</button>
        {/if}
        {#if savedList.length > 0 || filterText}
            <select class="b3-select lv-sort" bind:value={pickedSaved} onchange={applySaved} aria-label={t.manager.savedFilters}>
                <option value="" disabled>{t.manager.savedFilters}</option>
                {#each savedList as f (f.name)}<option value={f.name}>{f.name}</option>{/each}
            </select>
            {#if pickedSaved}
                <button class="b3-button b3-button--small lv-btn-ghost" title={t.manager.deleteSaved} aria-label={t.manager.deleteSaved} onclick={deleteSaved}><LvIcon name="ban" size={15} /></button>
            {/if}
        {/if}
        <select
            class="b3-select lv-sort lv-deck-selector"
            value={deckScope?.id ?? ""}
            onchange={onDeckFilterChange}
            title={deckScope?.name ? `卡组范围：${deckScope.name}` : "选择当前卡组范围"}
            aria-label="卡组范围"
        >
            <option value="">{t.managerUi?.allDecks ?? "全部卡组"}</option>
            {#each deckTree.order as node (node.id)}
                <option value={node.id}>{`${"— ".repeat(node.depth)}${node.deck.name}`} ({node.deck.size ?? 0})</option>
            {/each}
        </select>
        <select class="b3-select lv-sort" bind:value={sortMode} onchange={() => (selected = [])} title={t.manager.sortLabel} aria-label={t.manager.sortLabel}>
            <option value="default">{t.manager.sortDefault}</option>
            <option value="path">{t.manager.sortPath}</option>
            <option value="content">{t.manager.sortContent}</option>
            <option value="lapses">{t.manager.sortLapses}</option>
        </select>
        <select class="b3-select lv-sort" bind:value={statusFilter} disabled={loading || dueLoading} onchange={applyStatusFilter} title={t.manager.statusLabel} aria-label={t.manager.statusLabel}>
            <option value="all">{t.manager.statusAll}</option>
            <option value="new">{t.manager.statusNew}</option>
            <option value="review">{t.manager.statusReview}</option>
            <option value="due">{t.manager.statusDue}</option>
            <option value="suspended">{t.manager.statusSuspended ?? "状态：已暂停"}</option>
        </select>
        {#if availableTags.length > 0}
            <select
                class="b3-select lv-sort"
                bind:value={tagFilter}
                onchange={applyTagFilter}
                title="按标签筛选"
                aria-label="按标签筛选"
            >
                <option value="">{t.managerUi?.tagAll ?? "标签：全部"}</option>
                {#each availableTags as tag (tag)}
                    <option value={tag}>#{tag}</option>
                {/each}
            </select>
        {/if}
        <select class="b3-select lv-sort" bind:value={cardTypeFilter} onchange={applyCardTypeFilter} title={t.manager.cardTypeFilter ?? "卡型"} aria-label={t.manager.cardTypeFilter ?? "卡型"}>
            <option value="all">{t.manager.cardTypeAll ?? "卡型：全部"}</option>
            <option value="attr-qa">{t.manager.cardTypeAttrQa ?? "卡型：属性问答"}</option>
            <option value="sequence">{t.managerUi?.typeSequence ?? "📋 阶梯列表"}</option>
            <option value="doc-review">{t.managerUi?.typeDocReview ?? "📄 文档温故"}</option>
            <option value="outline-cloze">{t.manager.cardTypeOutlineCloze ?? "卡型：大纲挖空"}</option>
            <option value="superblock">{t.manager.cardTypeSuperBlock ?? "卡型：超级块"}</option>
            <option value="occlusion">{t.manager.cardTypeOcclusion ?? "卡型：图片遮挡"}</option>
            <option value="choice">{t.manager.cardTypeChoice ?? "卡型：选择/多选"}</option>
            <option value="typed-answer">{t.manager.cardTypeTypedAnswer ?? "卡型：打字作答"}</option>
        </select>
        {#if ctx.uiMode !== "simple"}
            <button
                type="button"
                class="lv-chipbtn"
                class:lv-chipbtn-active={groupMode === "card"}
                title={t.manager.groupByCardHint ?? "1 个源块的多张卡分别成行（可分别暂停/旗标/删除）"}
                aria-pressed={groupMode === "card"}
                onclick={() => { groupMode = groupMode === "card" ? "source" : "card"; selected = []; page = 1; void load(); }}
            ><LvIcon name="cards" size={12} /> {groupMode === "card"
                ? (t.manager.groupByCardOn ?? "平铺单卡")
                : (t.manager.groupBySource ?? "按卡源折叠")}</button>
        {/if}
        {#if ctx.uiMode !== "simple"}
            <button
                class="lv-chipbtn"
                class:lv-chipbtn-active={leechOnly}
                title={t.manager.leechFilter}
                onclick={toggleLeechFilter}
            >{t.manager.leechFilter}</button>
            <button
                class="lv-chipbtn"
                class:lv-chipbtn-active={starredOnly}
                title={t.manager.starredFilter ?? "只看星标收藏卡片"}
                onclick={toggleStarredFilter}
            ><LvIcon name="star" size={12} /> {t.manager.starredFilter ?? "星标卡"}</button>
        {/if}
        {#if hasActiveFilters}
            <button
                type="button"
                class="b3-button b3-button--small b3-button--outline lv-btn-tool"
                title="重置全部筛选"
                aria-label="重置全部筛选"
                onclick={clearFilters}
            >
                <LvIcon name="close" size={12} />
                <span>{t.managerUi?.reset ?? "重置"}</span>
            </button>
        {/if}
        </div>
        <div class="lv-toolbar-right">
            <div class="lv-mgr-counts" data-lv="manager-counts" role="status" aria-live="polite" style="display: flex; gap: 10px; align-items: center; flex-wrap: wrap">
                <span class="lv-toolbar-caption" data-count="total">{t.managerUi?.countTotal ?? t.manager.total}: <strong>{total}</strong></span>
                <span class="lv-toolbar-caption" data-count="filtered">{t.managerUi?.countFiltered ?? "筛选命中"}: <strong>{filteredBlocks.length}</strong></span>
                <span class="lv-toolbar-caption" data-count="selected">{t.managerUi?.countSelected ?? "已选"}: <strong>{selected.length}</strong></span>
            </div>
            {#if filteredBlocks.length > 0}
                <button
                    type="button"
                    class="b3-button b3-button--small b3-button--outline lv-btn-tool lv-select-all-btn"
                    onclick={toggleSelectAll}
                    title={isAllSelected ? (t.manager.unselectAll ?? "取消全选") : (t.manager.selectAll ?? "全选本页")}
                >
                    <LvIcon name="check" size={12} />
                    <span>{isAllSelected ? (t.manager.unselectAll ?? "取消全选") : (t.manager.selectAll ?? "全选本页")}</span>
                </button>
            {/if}
        </div>
    </div>
    <div class="lv-mgr-split">
        <aside class="lv-mgr-tree-pane" aria-label="卡组目录">
            <DeckTreePanel
                i18n={t}
                tree={deckTree}
                counts={deckCounts}
                selectedID={deckScope?.id ?? null}
                expandedIDs={treeExpandedIDs}
                loading={deckCountsLoading}
                error={deckCountsError}
                onSelect={selectDeckFromTree}
                onToggle={toggleTreeExpanded}
                onMove={openMoveDeck}
                onCreate={createDeckFromPanel}
                onCardDrop={(deckID, event) => void handleCardDrop(deckID, event)}
                onDeckDrop={(targetID, zone, event) => void handleDeckDrop(targetID, zone, event)}
                onRetry={refreshManagerData}
                onOpenDecks={ctx.openDecksTab}
                onEscape={() => (treeDrawerOpen = false)}
            />
        </aside>
        <section class="lv-mgr-cards-pane" aria-label="卡片列表">
    {#if deckScope}
        <div class="lv-mgr-deck-scope" role="region" aria-label="当前卡组管理">
            <div class="lv-deck-scope-left">
                {#if ctx.openDecksTab}
                    <button
                        type="button"
                        class="b3-button b3-button--small b3-button--outline lv-btn-tool"
                        onclick={() => ctx.openDecksTab?.()}
                        title="返回卡组管理列表"
                    >
                        <LvIcon name="chevron-left" size={13} />
                        <span>{t.managerUi?.backToDecks ?? "返回卡组列表"}</span>
                    </button>
                {/if}
                <div class="lv-deck-scope-info" role="status">
                    <span class="lv-deck-scope-icon"><LvIcon name="book" size={15} /></span>
                    <span>{t.manager.deckScopeLabel ?? "当前卡组"}：<strong class="lv-deck-scope-name">{deckScope.name}</strong></span>
                    <span class="ft__smaller ft__on-surface">({total} {t.managerUi?.cardsUnit ?? "张闪卡"})</span>
                    {#if scopeIsDynamic}
                        <span class="lv-chip2 lv-chip2--primary" title="动态卡组：按查询条件自动收卡，移出时写 exclude 而非直接解绑">{t.managerUi?.dynamicDeck ?? "动态卡组"}</span>
                    {/if}
                </div>
            </div>
            <div class="lv-deck-scope-actions">
                {#if ctx.openReviewScope && (!ctx.modules || ctx.modules.review !== false)}
                    <button
                        type="button"
                        class="b3-button b3-button--small lv-btn-primary"
                        disabled={total === 0}
                        onclick={() => ctx.openReviewScope?.(`deck:${deckScope.id}`)}
                        title="开始复习本卡组"
                    >
                        <LvIcon name="learn" size={13} />
                        <span>{t.managerUi?.reviewGroup ?? "复习本组"}</span>
                    </button>
                    <button
                        type="button"
                        class="b3-button b3-button--small b3-button--outline lv-btn-tool"
                        disabled={total === 0}
                        onclick={() => ctx.openReviewScope?.(`deck:${deckScope.id}`, true)}
                        title="突击练习本卡组（不计入遗忘）"
                    >
                        <LvIcon name="zap" size={13} />
                        <span>{t.managerUi?.cram ?? "突击"}</span>
                    </button>
                {/if}
                <button class="b3-button b3-button--small b3-button--outline lv-btn-tool" onclick={clearDeckScope} title="清除卡组限制，查看全部闪卡">
                    <LvIcon name="close" size={12} />
                    <span>{t.manager.deckScopeClear ?? "查看全部卡组"}</span>
                </button>
            </div>
        </div>
    {/if}

    {#if selected.length > 0}
        <div class="lv-glass lv-batchbar">
            <LvChip tone="primary">{t.manager.batchSelected.replace("${n}", String(selected.length))}</LvChip>
            {#if batchError}<span class="lv-batch-error" role="alert" aria-live="assertive">{batchError}</span>{/if}
            <div class="fn__flex-1"></div>
            {#if ctx.uiMode !== "simple"}
                <button class="b3-button b3-button--outline lv-btn-tool" disabled={batchBusy !== null} onclick={() => openBatchDeckModal("add")}>
                    <LvIcon name="plus" size={14} /> <span>{t.manager.batchAddDeck ?? "加入卡组"}</span>
                </button>
                <button class="b3-button b3-button--outline lv-btn-tool" disabled={batchBusy !== null} onclick={() => openBatchDeckModal("move")}>
                    <LvIcon name="book" size={14} /> <span>{t.manager.batchMoveDeck ?? "移动到卡组"}</span>
                </button>
                <button class="b3-button b3-button--outline lv-btn-tool" disabled={batchBusy !== null} onclick={() => void batchSuspend(true)}>
                    <LvIcon name="pause" size={14} /> <span>{batchBusy === "suspend" ? t.dashboard.loading : (t.manager.batchSuspend ?? "暂停")}</span>
                </button>
                <button class="b3-button b3-button--outline lv-btn-tool" disabled={batchBusy !== null} onclick={() => void batchSuspend(false)}>
                    <LvIcon name="play" size={14} /> <span>{batchBusy === "unsuspend" ? t.dashboard.loading : (t.manager.batchUnsuspend ?? "恢复")}</span>
                </button>
                {#if isV2NativeManageAvailable()}
                    <button
                        class="b3-button b3-button--outline lv-btn-tool"
                        disabled={batchBusy !== null}
                        title="解除原生埋藏（今天不学/兄弟卡埋藏后放回队列）"
                        onclick={() => void batchUnbury()}
                    >
                        <LvIcon name="play" size={14} /> <span>{t.managerUi?.unbury ?? "解除埋藏"}</span>
                    </button>
                    <button class="b3-button b3-button--outline lv-btn-tool" disabled={batchBusy !== null} title="写入思源 3.9 原生卡片旗标" onclick={() => void openNativeManage("flag")}>
                        <LvIcon name="flag" size={14} /> <span>{t.managerUi?.flag ?? "旗标"}</span>
                    </button>
                    <button class="b3-button b3-button--outline lv-btn-tool" disabled={batchBusy !== null} title="应用原生排期预设（卡片或笔记本）" onclick={() => void openNativeManage("preset")}>
                        <LvIcon name="calendar" size={14} /> <span>{t.managerUi?.preset ?? "预设"}</span>
                    </button>
                    <button class="b3-button b3-button--outline lv-btn-tool" disabled={batchBusy !== null} title="追加思源 3.9 原生闪卡标签" onclick={() => void openNativeManage("tag")}>
                        <LvIcon name="list" size={14} /> <span>{t.managerUi?.nativeTags ?? "原生标签"}</span>
                    </button>
                {/if}
                <button class="b3-button b3-button--outline lv-btn-tool" disabled={batchBusy !== null} onclick={exportSelected}><LvIcon name="book" size={14} /> <span>{t.manager.exportCsv}</span></button>
                <!-- W3：导出 Obsidian SR markdown（qa/挖空自动分型；可用我们的导入器回导） -->
                <button class="b3-button b3-button--outline lv-btn-tool" disabled={batchBusy !== null} title={t.manager.obExportHint} onclick={exportObsidianSr}><LvIcon name="cards" size={14} /> <span>{t.manager.obExport}</span></button>
                <button class="b3-button b3-button--outline lv-btn-tool" disabled={batchBusy !== null} onclick={batchReset}><LvIcon name="refresh" size={14} /> <span>{batchBusy === "reset" ? t.dashboard.loading : t.manager.batchReset}</span></button>
            {/if}
            <button class="b3-button b3-button--outline lv-btn-tool lv-menu-danger" disabled={batchBusy !== null} onclick={batchRemove}><LvIcon name="trash" size={14} /> <span>{batchBusy === "remove" ? t.dashboard.loading : t.manager.batchRemove}</span></button>
            <button class="b3-button b3-button--small b3-button--outline lv-btn-tool" disabled={batchBusy !== null} onclick={() => (selected = [])}><span>{t.manager.batchCancel}</span></button>
        </div>
    {/if}

    {#if nativeManageKind}
        <!-- 3.9 原生管理：暂停/恢复已直连 manageCards；旗标/预设/标签在此写入内核。 -->
        <div class="lv-modal-backdrop" role="presentation">
            <div
                class="lv-deck-modal lv-card2 b3-typography"
                role="dialog"
                aria-modal="true"
                aria-labelledby="lv-native-manage-title"
                use:trapFocus={{ onEscape: () => { if (nativeBusy) return "keep"; closeNativeManage(); }, surfaceId: "lv-manager-native-manage" }}
            >
                <div class="lv-deck-modal-head">
                    <span id="lv-native-manage-title" style="font-weight: var(--lv-fw-bold); font-size: var(--lv-type-label-size)">
                        {nativeManageKind === "flag" ? "原生旗标" : nativeManageKind === "preset" ? "原生排期预设" : "原生闪卡标签"}
                    </span>
                    <button type="button" class="b3-button b3-button--small b3-button--outline lv-btn-tool" disabled={nativeBusy} aria-label={t.common?.close ?? "关闭"} onclick={closeNativeManage}><LvIcon name="close" size={13} /></button>
                </div>
                <p class="ft__smaller ft__on-surface" style="margin: var(--lv-sp-2) 0">
                    {(t.managerUi?.nativeWriteHint ?? "将对已选的 {n} 张卡片写入思源 3.9 原生闪卡数据（与原生复习面板保持一致）。").replace("{n}", String(selected.length))}
                </p>
                {#if nativeError}<p class="lv-batch-error" role="alert" aria-live="assertive" style="margin: var(--lv-sp-2) 0">{nativeError}</p>{/if}
                {#if nativeBusy && nativeManageKind !== "flag"}
                    <div class="lv-loading"><LvSkeleton shape="row" count={2} height={36} /></div>
                {:else if nativeManageKind === "flag"}
                    <div class="fn__flex-wrap" style="display: flex; flex-wrap: wrap; gap: var(--lv-sp-2); margin: var(--lv-sp-3) 0">
                        {#each [1, 2, 3, 4, 5, 6, 7] as flag (flag)}
                            <button type="button" class="b3-button b3-button--outline lv-btn-tool" disabled={nativeBusy} onclick={() => void applyNativeFlag(flag)}>
                                <LvIcon name="flag" size={13} /> <span>{(t.managerUi?.flagN ?? "旗标 {n}").replace("{n}", String(flag))}</span>
                            </button>
                        {/each}
                        <button type="button" class="b3-button b3-button--outline lv-btn-tool" disabled={nativeBusy} onclick={() => void applyNativeFlag(0)}>
                            <LvIcon name="ban" size={13} /> <span>{t.managerUi?.clearFlag ?? "清除旗标"}</span>
                        </button>
                    </div>
                {:else if nativeManageKind === "preset"}
                    <div style="margin: var(--lv-sp-3) 0">
                        <div class="ft__smaller" style="margin-bottom: calc(var(--lv-space-unit) * 2); color: var(--lv-color-text-muted)">{t.managerUi?.schedulePreset ?? "排期预设"}</div>
                        <select class="b3-select fn__block" bind:value={nativeSelectedPresetID} disabled={nativeBusy}>
                            {#each nativePresets as preset (preset.id)}
                                <option value={preset.id}>{preset.name}</option>
                            {/each}
                        </select>
                        {#if nativePresets.length === 0}
                            <p class="ft__smaller ft__on-surface" style="margin-top: var(--lv-sp-2)">{t.managerUi?.noNativePreset ?? "尚未在思源原生闪卡中创建排期预设。"}</p>
                        {/if}
                        {#if sharedScheduleCount > 0}
                            <p class="ft__smaller ft__on-surface" style="margin-top: var(--lv-sp-2)">
                                {(t.managerUi?.sharedScheduleHint ?? "其中 {n} 张卡同时挂在多个卡组：思源原生排期是「一张卡一份」，改这里会同时影响它所在的所有卡组。").replace("{n}", String(sharedScheduleCount))}
                            </p>
                        {/if}
                    </div>
                    <div style="margin: var(--lv-sp-3) 0">
                        <label class="fn__flex" style="gap: var(--lv-sp-2); align-items: center; margin-bottom: var(--lv-sp-2)">
                            <input type="radio" bind:group={nativePresetScope} value="card" disabled={nativeBusy} />
                            <span>{t.managerUi?.presetScopeCard ?? "仅选中卡片（单卡预设覆盖）"}</span>
                        </label>
                        <label class="fn__flex" style="gap: var(--lv-sp-2); align-items: center">
                            <input type="radio" bind:group={nativePresetScope} value="notebook" disabled={nativeBusy} />
                            <span>{t.managerUi?.presetScopeNotebook ?? "所在笔记本默认（写入学习策略）"}</span>
                        </label>
                    </div>
                {:else}
                    <div style="max-height: 220px; overflow: auto; margin: var(--lv-sp-3) 0; border: 1px solid var(--lv-border-subtle, rgba(0,0,0,.08)); border-radius: var(--lv-r-s); padding: var(--lv-sp-2)">
                        {#if nativeTags.length === 0}
                            <p class="ft__smaller ft__on-surface" style="margin: 0">{t.managerUi?.noNativeTags ?? "暂无原生标签，可在下方输入新标签名创建。"}</p>
                        {:else}
                            {#each nativeTags as tag (tag.id)}
                                <label class="fn__flex" style="gap: var(--lv-sp-2); align-items: center; margin-bottom: var(--lv-sp-2)">
                                    <input
                                        type="checkbox"
                                        checked={nativeSelectedTagIDs.includes(tag.id)}
                                        disabled={nativeBusy}
                                        onchange={(e) => {
                                            const checked = (e.currentTarget as HTMLInputElement).checked;
                                            nativeSelectedTagIDs = checked
                                                ? [...nativeSelectedTagIDs, tag.id]
                                                : nativeSelectedTagIDs.filter(id => id !== tag.id);
                                        }}
                                    />
                                    <span>#{tag.name}</span>
                                </label>
                            {/each}
                        {/if}
                    </div>
                    <div style="margin: var(--lv-sp-3) 0">
                        <div class="ft__smaller" style="margin-bottom: calc(var(--lv-space-unit) * 2); color: var(--lv-color-text-muted)">{t.managerUi?.newTag ?? "或新建标签"}</div>
                        <input class="b3-text-field fn__block" placeholder="输入新标签名称" bind:value={nativeNewTagName} disabled={nativeBusy} />
                    </div>
                {/if}
                <div class="fn__flex" style="justify-content: flex-end; gap: var(--lv-sp-2); margin-top: var(--lv-sp-4)">
                    <button class="b3-button b3-button--cancel" disabled={nativeBusy} onclick={closeNativeManage}>{window.siyuan?.languages?.cancel ?? "取消"}</button>
                    {#if nativeManageKind === "preset"}
                        {#if nativePresetScope === "card"}
                            <button
                                class="b3-button b3-button--outline"
                                disabled={nativeBusy}
                                title={t.manager.clearPresetHint ?? "清除这几张卡片的单卡预设覆盖，回落到卡组/笔记本预设"}
                                onclick={() => void clearNativePreset()}
                            >{t.manager.clearPreset ?? "清除覆盖"}</button>
                        {/if}
                        <button class="b3-button lv-btn-primary" disabled={nativeBusy || nativePresets.length === 0} onclick={() => void applyNativePreset()}>
                            {nativeBusy ? "…" : (window.siyuan?.languages?.confirm ?? "确认")}
                        </button>
                    {:else if nativeManageKind === "tag"}
                        <button
                            class="b3-button b3-button--outline"
                            disabled={nativeBusy || nativeSelectedTagIDs.length === 0}
                            title={t.manager.removeTagHint ?? "从选中卡片上移除这些原生标签（其余标签保留）"}
                            onclick={() => void removeNativeTags()}
                        >{t.manager.removeTag ?? "移除标签"}</button>
                        <button class="b3-button lv-btn-primary" disabled={nativeBusy} onclick={() => void applyNativeTags()}>
                            {nativeBusy ? "…" : (window.siyuan?.languages?.confirm ?? "确认")}
                        </button>
                    {/if}
                </div>
            </div>
        </div>
    {/if}

    {#if showDeckModal}
        <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
        <div
            class="lv-modal-backdrop"
            onpointerdown={(e) => { deckBackdropPointerDown = e.target === e.currentTarget; }}
            onclick={(e) => {
                const isSameTarget = deckBackdropPointerDown && e.target === e.currentTarget;
                deckBackdropPointerDown = false;
                if (isSameTarget && !deckActionBusy) showDeckModal = false;
            }}
            role="presentation"
        >
            <div class="lv-deck-modal lv-card2 b3-typography" role="dialog" aria-modal="true" aria-labelledby="lv-deck-modal-title" use:trapFocus={{ onEscape: () => { if (deckActionBusy) return "keep"; showDeckModal = false; }, surfaceId: "lv-manager-deck-modal" }}>
                <div class="lv-deck-modal-head">
                <span id="lv-deck-modal-title" style="font-weight: var(--lv-fw-bold); font-size: var(--lv-type-label-size)">
                    {modalMode === "move" ? (t.manager.batchMoveDeck ?? "移动卡片至目标卡组") : (t.manager.batchAddDeck ?? "添加卡片至目标卡组")}
                </span>
                <button type="button" class="b3-button b3-button--small b3-button--outline lv-btn-tool" disabled={deckActionBusy} aria-label={t.common?.close ?? "关闭"} onclick={() => { if (!deckActionBusy) showDeckModal = false; }}><LvIcon name="close" size={13} /></button>
            </div>
            <p class="ft__smaller ft__on-surface" style="margin: var(--lv-sp-2) 0">
                {modalMode === "move"
                    ? (t.manager.batchMovePrompt ?? `将已选的 ${selected.length} 张卡片从当前卡组移出，并加入新卡组：`)
                    : (t.manager.batchAddPrompt ?? `将已选的 ${selected.length} 张卡片加入目标卡组：`)}
            </p>
            <div style="margin-bottom: var(--lv-sp-2)">
                <div class="ft__smaller" style="margin-bottom: calc(var(--lv-space-unit) * 2); color: var(--lv-color-text-muted)">{t.deckPickerTitle ?? "选择已有卡组"}</div>
                <select
                    class="b3-select fn__block"
                    bind:value={selectedDeckId}
                    onchange={(e) => { selectedDeckId = (e.currentTarget as HTMLSelectElement).value; }}
                    disabled={deckActionBusy || availableDecks.length === 0}
                >
                    {#each deckTree.order as node (node.id)}
                        <option value={node.id}>{`${"— ".repeat(node.depth)}${node.deck.name}`}</option>
                    {/each}
                </select>
            </div>
            <div style="margin-bottom: var(--lv-sp-4)">
                <div class="ft__smaller" style="margin-bottom: calc(var(--lv-space-unit) * 2); color: var(--lv-color-text-muted)">{t.deckNewName ?? "或新建卡组"}</div>
                <input
                    class="b3-text-field fn__block"
                    placeholder={t.deckNewName ?? "输入新卡组名称"}
                    bind:value={newDeckNameInput}
                    disabled={deckActionBusy}
                    onkeydown={(e) => {
                        if (isImeComposing(e)) return;
                        if (e.key === "Enter" && !deckActionBusy && newDeckNameInput.trim()) {
                            e.preventDefault();
                            submitBatchDeckAction();
                        }
                    }}
                />
            </div>
            <div class="fn__flex" style="justify-content: flex-end; gap: var(--lv-sp-2)">
                <button class="b3-button b3-button--cancel" disabled={deckActionBusy} onclick={() => (showDeckModal = false)}>{window.siyuan?.languages?.cancel ?? "取消"}</button>
                <button class="b3-button lv-btn-primary" disabled={deckActionBusy} onclick={submitBatchDeckAction}>
                    {deckActionBusy ? "…" : (window.siyuan?.languages?.confirm ?? "确认")}
                </button>
            </div>
        </div>
        </div>
    {/if}

    {#if loading}
        <div class="lv-card2 lv-loading">
            <LvSkeleton shape="row" count={4} height={44} />
        </div>
    {:else if errorMsg}
        <LvError message={errorMsg} onretry={load} retryLabel={t.dashboard.refresh} />
    {:else if dueError}
        <LvError message={dueError} onretry={() => { void onStatusChange(); }} retryLabel={t.dashboard.refresh} />
    {:else if filteredBlocks.length === 0}
        {#if hasResultFilters}
            <LvEmpty
                text={t.manager.filterEmptyCurrentPage ?? "没有匹配当前搜索或筛选条件的闪卡；可以清除筛选后继续浏览。"}
                actionLabel={t.manager.filterClear}
                onaction={clearFilters}
            />
        {:else}
            <!-- 宿主未提供上手入口时不渲染看似可点但无动作的按钮。 -->
            <LvEmpty
                text={t.manager.empty}
                actionLabel={ctx.openOnboarding ? t.dashboard.onboardingStart : ""}
                onaction={ctx.openOnboarding ? () => ctx.openOnboarding!() : undefined}
            />
        {/if}
        {#if pageCount > 1}
            <div class="lv-mgr-pager">
                <button class="b3-button b3-button--outline b3-button--small lv-btn-tool" disabled={page <= 1} onclick={() => goto(page - 1)}><LvIcon name="chevron-left" size={12} /> <span>{t.manager.prev}</span></button>
                <span class="lv-pager">{page} / {pageCount}</span>
                <button class="b3-button b3-button--outline b3-button--small lv-btn-tool" disabled={page >= pageCount} onclick={() => goto(page + 1)}><span>{t.manager.next}</span> <LvIcon name="chevron-right" size={12} /></button>
            </div>
        {/if}
    {:else}
        <div class="lv-list" role="list" aria-label={t.manager.title}>
            {#if allFilteredBlocks.length > MANAGER_VIRTUAL_THRESHOLD}
                <div aria-hidden="true" style="height:{managerVirtualRange.offsetTop}px"></div>
            {/if}
            {#each filteredBlocks as b, rowIndex (rowKeyOf(b))}
                <div
                    class="lv-row"
                    class:lv-row--selected={selected.includes(rowKeyOf(b))}
                    role="listitem"
                    draggable={batchBusy === null && cardDropBusy === false ? "true" : undefined}
                    ondragstart={(event) => onCardDragStart(event, b)}
                >
                    <input
                        type="checkbox"
                        class="lv-check"
                        aria-label={(t.manager.selectCard ?? "Select card ${id}").replace("${id}", b.id)}
                        checked={selected.includes(rowKeyOf(b))}
                        onclick={(e: Event) => { e.stopPropagation(); toggleSelect(rowKeyOf(b)); }}
                    />
                    <button
                        type="button"
                        class="lv-row-main"
                        id={`lv-manager-card-${encodeURIComponent(b.id)}`}
                        data-manager-card-id
                        aria-label={cardRowTitle(b)}
                        aria-keyshortcuts="ArrowUp ArrowDown Delete Enter"
                        disabled={batchBusy !== null}
                        onclick={() => openDetail(b)}
                        oncontextmenu={async (e) => { e.preventDefault(); await openNativeDocMenu(b, e); }}
                        onkeydown={(event) => onRowKeydown(event, b, rowIndex)}
                    >
                        <span class="lv-content">
                            <span class="lv-text" title={cardRowTitle(b)}>{@html highlightSearchHit(cardRowTitle(b), deferredFilter)}</span>
                            <span class="lv-meta ft__smaller ft__on-surface">
                                {#if (ctx.getStarredCardIDs?.() ?? []).includes(b.id)}
                                    <span class="lv-chip2 lv-chip2--warn" title="星标重点卡"><LvIcon name="star" size={11} /> {t.managerUi?.starredBadge ?? "星标"}</span>
                                {/if}
                                {#if typeof (b as any).riffCard?.flag === "number" && (b as any).riffCard.flag > 0}
                                    <span class="lv-chip2 lv-chip2--warn" title="思源原生旗标"><LvIcon name="flag" size={11} /> {t.managerUi?.nativeFlagBadge ?? "原生旗标"} {(b as any).riffCard.flag}</span>
                                {/if}
                                {#if String((b as any).riffCard?.presetOverrideID ?? "").trim()}
                                    <span class="lv-chip2 lv-chip2--default" title="思源原生排期预设覆盖"><LvIcon name="calendar" size={11} /> {t.managerUi?.nativePresetBadge ?? "原生预设"}</span>
                                {/if}
                                {#if groupMode === "card"}
                                    <span class="lv-chip2 lv-chip2--default" title={`原生卡片 ID：${rowCardID(b) || "未知"}`}>
                                        <LvIcon name="cards" size={10} />
                                        {#if String((b as any).riffCard?.variantKey ?? "").trim()}
                                            {String((b as any).riffCard?.variantKey)}
                                            {#if siblingCardCount(b) > 1}{(t.managerUi?.sameSourceN ?? "· 同源 {n} 张").replace("{n}", String(siblingCardCount(b)))}{/if}
                                        {:else if siblingCardCount(b) > 1}
                                            {(t.managerUi?.sameSourceNPlain ?? "同源 {n} 张").replace("{n}", String(siblingCardCount(b)))}
                                        {:else}
                                            {t.managerUi?.singleCard ?? "单卡"}
                                        {/if}
                                    </span>
                                {/if}
                                {#if isAttrQaBlock(b)}
                                    <span class="lv-chip2 lv-chip2--default" style="color: var(--lv-color-brand); border-color: color-mix(in srgb, var(--lv-color-brand) 30%, transparent); background: color-mix(in srgb, var(--lv-color-brand) 8%, var(--lv-color-surface));" title={getAttrQaQuestion(b) ? `属性提问：${getAttrQaQuestion(b)}` : `属性答案：${getAttrQaAnswer(b)}`}>
                                        <LvIcon name="edit" size={10} /> {t.cardTypeBadgeAttrQa ?? "属性问答"}
                                    </span>
                                {/if}
                                {#if (b as any).type === "l" || blockMatchesAttr(b, "custom-lv-card-type", "sequence") || isSequenceCard(b.content)}
                                    <span class="lv-chip2 lv-chip2--default" style="color: var(--lv-color-brand); border-color: color-mix(in srgb, var(--lv-color-brand) 30%, transparent); background: color-mix(in srgb, var(--lv-color-brand) 8%, var(--lv-color-surface));" title="RemNote 风格列表阶梯展开卡">
                                        <LvIcon name="list" size={10} /> {t.sequenceBadge ?? "阶梯列表"}
                                    </span>
                                {/if}
                                {#if (b as any).type === "d" || blockMatchesAttr(b, "custom-lv-note-review", "true")}
                                    <span class="lv-chip2 lv-chip2--default" style="color: var(--lv-color-data-text, #0369a1); border-color: color-mix(in srgb, var(--lv-color-data, #0284c7) 30%, transparent); background: color-mix(in srgb, var(--lv-color-data, #0284c7) 8%, var(--lv-color-surface));" title="整篇文档间隔温故">
                                        <LvIcon name="book" size={10} /> {t.docReviewBadge ?? "文档温故"}
                                    </span>
                                {/if}
                                {#if !stripHtml(b.content)}
                                    <span class="lv-chip2 lv-chip2--error" title="原笔记块内容为空或已丢失"><LvIcon name="warning" size={11} /> {t.managerUi?.contentMissing ?? "内容缺失"}</span>
                                {/if}
                                {#if isCardSuspended(b)}
                                    <span class="lv-chip2 lv-chip2--warn" title={t.manager.statusSuspended ?? "状态：已暂停"}>{t.manager.statusSuspended ?? "状态：已暂停"}</span>
                                {:else if ctx.isNewBlock(b.id)}
                                    <span class="lv-chip2 lv-chip2--primary">{t.manager.statusNew ?? "新"}</span>
                                {:else if dueSet.has(b.id)}
                                    <span class="lv-chip2 lv-chip2--default">{t.manager.statusDue ?? "到期"}</span>
                                {/if}
                                {#if (lapsesMap[b.id] ?? 0) >= 4}
                                    <span class="lv-chip2 lv-chip2--warn" title={`已遗忘 ${lapsesMap[b.id]} 次`}><LvIcon name="warning" size={14} /> {lapsesMap[b.id]}</span>
                                {/if}
                                {#if getCardDeckNames(b.id).length > 0}
                                    <span class="lv-card-deck-chips" title={getCardDeckNames(b.id).join(" · ")}>
                                        {#each getCardDeckNames(b.id).slice(0, 2) as deckName (deckName)}
                                            <span class="lv-card-deck-chip">{deckName}</span>
                                        {/each}
            {#if allFilteredBlocks.length > MANAGER_VIRTUAL_THRESHOLD}
                <div aria-hidden="true" style="height:{managerVirtualRange.paddingBottom}px"></div>
            {/if}
                                        {#if getCardDeckNames(b.id).length > 2}
                                            <span class="lv-card-deck-chip">+{getCardDeckNames(b.id).length - 2}</span>
                                        {/if}
                                    </span>
                                {/if}
                                <span>{safeDocTitleFromHPath(b, b.hPath ?? "")} {b.name ? "· " + b.name : ""}</span>
                            </span>
                        </span>
                        <span class="lv-arrow" aria-hidden="true"><LvIcon name="chevron-right" size={12} /></span>
                    </button>
                    {#if ctx.toggleStarCard}
                        <button
                            type="button"
                            class="b3-button b3-button--small lv-btn-ghost lv-mgr-star-btn"
                            class:lv-btn-starred={starredSet.has(b.id)}
                            title={starredSet.has(b.id) ? "取消星标" : "加入星标重点"}
                            aria-label={starredSet.has(b.id) ? "取消星标" : "加入星标重点"}
                            aria-pressed={starredSet.has(b.id)}
                            disabled={starTogglingSet.has(b.id)}
                            onclick={async (e) => {
                                e.stopPropagation();
                                if (starTogglingSet.has(b.id)) return;
                                if (ctx.toggleStarCard) {
                                    const nextBusy = new Set(starTogglingSet);
                                    nextBusy.add(b.id);
                                    starTogglingSet = nextBusy;
                                    try {
                                        const added = await ctx.toggleStarCard(b.id);
                                        const nextStarred = new Set(starredSet);
                                        if (added) nextStarred.add(b.id);
                                        else nextStarred.delete(b.id);
                                        starredSet = nextStarred;
                                    } finally {
                                        const nextAfter = new Set(starTogglingSet);
                                        nextAfter.delete(b.id);
                                        starTogglingSet = nextAfter;
                                    }
                                }
                            }}
                        >
                            <LvIcon name="star" size={13} />
                        </button>
                    {/if}
                    <button
                        type="button"
                        class="b3-button b3-button--small b3-button--outline lv-btn-tool lv-mgr-copy-btn"
                        title={t.manager.copyRef ?? "复制块引用 ((id '内容'))"}
                        onclick={async (e: Event) => {
                            e.stopPropagation();
                            const cleanText = (stripHtml(b.content) || "闪卡").slice(0, 30);
                            const text = `(( ${b.id} "${cleanText}" ))`;
                            const ownerDoc = e.currentTarget instanceof HTMLElement ? e.currentTarget.ownerDocument : undefined;
                            if (await safeCopyText(text, ownerDoc)) {
                                showMessage(t.manager.copyRefSuccess ?? "已复制块引用到剪贴板", 2000, "info");
                            } else {
                                showMessage("复制失败", 2000, "error");
                            }
                        }}
                    >
                        <LvIcon name="book" size={12} />
                        <span class="lv-mgr-btn-text">{t.manager.copyRef ?? "复制块引"}</span>
                    </button>
                    <button class="b3-button b3-button--small lv-mgr-doc-btn" onclick={(e: Event) => { e.stopPropagation(); openDoc(b); }} title={t.manager.openDoc}>
                        <LvIcon name="target" size={12} />
                        <span class="lv-mgr-opendoc-label lv-mgr-btn-text">{t.manager.openDoc}</span>
                    </button>
                </div>
            {/each}
        </div>
        <!-- T-管理器 R53：分页在列表底部 -->
        {#if pageCount > 1}
            <div class="lv-mgr-pager">
                <button class="b3-button b3-button--outline b3-button--small lv-btn-tool" disabled={page <= 1} onclick={() => goto(page - 1)}><LvIcon name="chevron-left" size={12} /> <span>{t.manager.prev}</span></button>
                <span class="lv-pager">{page} / {pageCount}</span>
                <button class="b3-button b3-button--outline b3-button--small lv-btn-tool" disabled={page >= pageCount} onclick={() => goto(page + 1)}><span>{t.manager.next}</span> <LvIcon name="chevron-right" size={12} /></button>
            </div>
        {/if}
    {/if}
        </section>
    </div>
</LvPage>

{#if undoState}
    <div class="lv-undo-toast" role="status" aria-live="polite">
        <span class="lv-undo-toast-msg">{undoState.message}</span>
        <button
            type="button"
            class="b3-button b3-button--small lv-undo-toast-btn"
            disabled={undoState.busy}
            onclick={() => void runUndo()}
        >{undoState.busy ? "撤销中…" : "撤销"}</button>
    </div>
{/if}

{#if treeDrawerOpen}
    <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
    <div
        class="lv-mgr-tree-drawer-backdrop"
        role="presentation"
        onclick={() => (treeDrawerOpen = false)}
    ></div>
    <div
        id="lv-mgr-tree-drawer"
        class="lv-mgr-tree-drawer lv-card2"
        role="dialog"
        aria-modal="true"
        aria-label={t.deckTree?.treeLabel ?? "卡组树"}
        use:trapFocus={{ onEscape: () => { treeDrawerOpen = false; }, surfaceId: "lv-manager-tree-drawer" }}
    >
        <div class="lv-mgr-tree-drawer-head">
            <strong>{t.deckTree?.title ?? "卡组"}</strong>
            <button
                type="button"
                class="b3-button b3-button--small b3-button--outline lv-btn-tool lv-mgr-tree-drawer-close"
                aria-label={t.common?.close ?? "关闭"}
                onclick={() => (treeDrawerOpen = false)}
            ><LvIcon name="close" size={13} /></button>
        </div>
        <DeckTreePanel
            i18n={t}
            tree={deckTree}
            counts={deckCounts}
            selectedID={deckScope?.id ?? null}
            expandedIDs={treeExpandedIDs}
            loading={deckCountsLoading}
            error={deckCountsError}
            onSelect={selectDeckFromTree}
            onToggle={toggleTreeExpanded}
            onMove={openMoveDeck}
            onCreate={createDeckFromPanel}
            onCardDrop={(deckID, event) => void handleCardDrop(deckID, event)}
            onDeckDrop={(targetID, zone, event) => void handleDeckDrop(targetID, zone, event)}
            onRetry={refreshManagerData}
            onOpenDecks={ctx.openDecksTab}
            onEscape={() => (treeDrawerOpen = false)}
        />
    </div>
{/if}

{#if treeMoveDeckID}
    <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
    <div
        class="lv-modal-backdrop"
        role="presentation"
        onclick={(event) => {
            if (event.target === event.currentTarget && !treeMoveBusy) treeMoveDeckID = "";
        }}
    >
        <div
            class="lv-deck-modal lv-card2 b3-typography"
            role="dialog"
            aria-modal="true"
            aria-labelledby="lv-mgr-move-deck-title"
            use:trapFocus={{ onEscape: () => { if (!treeMoveBusy) treeMoveDeckID = ""; }, surfaceId: "lv-manager-tree-move" }}
        >
            <div class="lv-deck-modal-head">
                <span id="lv-mgr-move-deck-title" style="font-weight: var(--lv-fw-bold); font-size: var(--lv-type-label-size)">
                    {t.deckTree?.moveTitle ?? "移动到分组"}
                </span>
                <button
                    type="button"
                    class="b3-button b3-button--small b3-button--outline lv-btn-tool"
                    disabled={treeMoveBusy}
                    aria-label={t.common?.close ?? "关闭"}
                    onclick={() => { if (!treeMoveBusy) treeMoveDeckID = ""; }}
                ><LvIcon name="close" size={13} /></button>
            </div>
            <p class="ft__smaller ft__on-surface" style="margin: var(--lv-sp-2) 0">
                {(t.deckTree?.movePrompt ?? "选择「{name}」的父组。只调整卡组树的层级，不改卡片内容、卡组归属或复习记录。")
                    .replace("{name}", treeMoveDeckName)}
            </p>
            <select class="b3-select fn__block" bind:value={treeMoveParentID} disabled={treeMoveBusy}>
                <option value="">{t.deckTree?.rootLevel ?? "根层（不分组）"}</option>
                {#each moveDeckCandidates as candidate (candidate.id)}
                    <option value={candidate.id}>{`${"— ".repeat(candidate.depth)}${candidate.name}`}</option>
                {/each}
            </select>
            {#if treeMoveError}
                <p class="lv-batch-error" role="alert" style="margin: var(--lv-sp-2) 0 0">{treeMoveError}</p>
            {/if}
            <div class="fn__flex" style="justify-content: flex-end; gap: var(--lv-sp-2); margin-top: var(--lv-sp-3)">
                <button class="b3-button b3-button--cancel" disabled={treeMoveBusy} onclick={() => (treeMoveDeckID = "")}>
                    {window.siyuan?.languages?.cancel ?? "取消"}
                </button>
                <button class="b3-button lv-btn-primary" disabled={treeMoveBusy} onclick={submitMoveDeck}>
                    {treeMoveBusy ? "…" : (window.siyuan?.languages?.confirm ?? "确认")}
                </button>
            </div>
        </div>
    </div>
{/if}

{#if detail}
    {#key detail.id}
    <CardDetail
        block={detail}
        t={detailT}
        onOpenDoc={() => {
            const target = detail;
            detailRequestSeq += 1;
            detail = null;
            if (target) openDoc(target);
        }}
        onClose={() => { detailRequestSeq += 1; detail = null; }}
        historyEntries={ctx.getBlockHistory?.(detail!.id) ?? []}
        issues={ctx.getBlockIssues?.(detail!.id) ?? []}
        versions={detailVersions}
        sourceHistoryCtx={{
            v2State: ctx.getV2State?.() ?? null,
            onRestored: async (blockID: string) => {
                if (detail?.id === blockID && ctx.blockContent) {
                    try {
                        const latestMd = await ctx.blockContent(blockID);
                        if (latestMd !== null && detail?.id === blockID) {
                            detail = { ...detail, content: latestMd };
                            const idx = blocks.findIndex(b => b.id === blockID);
                            if (idx >= 0) blocks[idx] = { ...blocks[idx], content: latestMd };
                            detailVersions = ctx.contentVersionsOf?.(blockID) ?? [];
                        }
                    } catch { /* 恢复已成功；本地详情刷新失败不报错 */ }
                }
                await ctx.onCardContentSaved?.(blockID);
                if (detail?.id === blockID) {
                    detailRelations = ctx.relationsOfBlock?.(blockID) ?? detailRelations;
                    detailKo = ctx.ko ? ctx.ko.snapshot(blockID) : detailKo;
                    detailLc = ctx.lc ? ctx.lc.snapshot(blockID) : detailLc;
                }
            },
        }}
        acceptVersion={ctx.acceptContentAt ? async (at) => {
            const blockID = detail?.id;
            if (!blockID) return;
            await ctx.acceptContentAt!(blockID, at);
            if (detail?.id === blockID) detailVersions = ctx.contentVersionsOf?.(blockID) ?? [];
        } : undefined}
        lcCtx={ctx.lc ? {
            snapshot: detailLc,
            onopen: async () => {
                const blockID = detail?.id;
                if (!blockID) return;
                await ctx.lc!.open(blockID);
                if (detail?.id === blockID) detailLc = ctx.lc!.snapshot(blockID);
            },
            ontransition: async (to, reason) => {
                const blockID = detail?.id;
                if (!blockID) return false;
                const ok = await ctx.lc!.transition(blockID, to, reason);
                if (detail?.id === blockID) detailLc = ctx.lc!.snapshot(blockID);
                return ok;
            },
            // BI-6：建议动作 → 经理页真实入口（建议可跳过，点击才执行；无隐式写入）
            onaction: (action) => {
                const b = detail;
                if (!b) return;
                if (action === "openSource" || action === "explain" || action === "revise") {
                    // 经理页无独立解释/修订入口，统一回落原文（阅读理解与修订都在编辑器完成）
                    openDoc(b);
                } else if (action === "makeCards") {
                    ctx.lc!.makeCards(b.id, b.content ?? "");
                } else if (action === "formalReview") {
                    ctx.lc!.openReview(false, b.id);
                } else if (action === "practice") {
                    ctx.lc!.openReview(true, b.id);
                } else if (action === "wrapUp") {
                    detail = null;
                }
            },
        } : undefined}
        relationsCtx={ctx.relationsOfBlock ? {
            relations: detailRelations,
            onadd: async (f, to, ty) => {
                await ctx.addRelation?.(f, to, ty);
                const blockID = detail?.id;
                if (blockID) detailRelations = ctx.relationsOfBlock?.(blockID) ?? [];
            },
            onremove: async (f, to, ty) => {
                const blockID = detail?.id;
                if (!blockID) return;
                await ctx.removeRelation?.(f, to, ty);
                if (detail?.id === blockID) detailRelations = ctx.relationsOfBlock?.(blockID) ?? [];
            },
        } : undefined}
        koCtx={ctx.ko ? {
            snapshot: detailKo ?? { registered: false, fact: "", instances: [] },
            deriving: false,
            onregister: async () => {
                const blockID = detail?.id;
                if (!blockID) return;
                await ctx.ko?.register(blockID, detail?.content ?? "");
                if (detail?.id === blockID) detailKo = ctx.ko!.snapshot(blockID);
            },
            ontoggle: async (cardID, disabled) => {
                const blockID = detail?.id;
                if (!blockID) return;
                await ctx.ko?.toggle(blockID, cardID, disabled);
                if (detail?.id === blockID) detailKo = ctx.ko!.snapshot(blockID);
            },
            onremove: async (cardID) => {
                const blockID = detail?.id;
                if (!blockID) return;
                await ctx.ko?.remove(blockID, cardID);
                if (detail?.id === blockID) detailKo = ctx.ko!.snapshot(blockID);
            },
        } : undefined}
        editorCtx={ctx.blockContent && ctx.saveBlockContent ? {
            load: () => ctx.blockContent!(detail!.id),
            save: (md) => ctx.saveBlockContent!(detail!.id, md),
        } : undefined}
        onSaved={handleCardDetailSaved}
    />
    {/key}
{/if}

<style lang="scss">
    .b3-button {
        touch-action: manipulation;
        user-select: none;
        -webkit-user-select: none;

        &:focus-visible {
            outline: none;
            box-shadow: var(--lv-focus-ring);
        }
    }
    .lv-toolbar-right {
        margin-left: auto;
        display: inline-flex;
        align-items: center;
        gap: var(--lv-sp-2);
        flex-shrink: 0;
    }
    .lv-select-all-btn {
        border-radius: var(--lv-r-pill);
        padding: calc(var(--lv-space-unit) * 1) calc(var(--lv-space-unit) * 5);
        font-size: var(--lv-type-meta-size);
        font-weight: var(--lv-fw-semibold);
        color: var(--lv-color-brand);
        border-color: var(--lv-primary-border);
        white-space: nowrap;
        &:hover {
            background: var(--lv-primary-soft);
        }
    }
    .lv-filter-wrap {
        position: relative;
        display: inline-flex;
        align-items: center;

        .lv-filter {
            padding-right: calc(var(--lv-space-unit) * 7);
        }
    }
    .lv-filter-clear {
        position: absolute;
        right: calc(var(--lv-space-unit) * 3);
        width: 18px;
        height: 18px;
        border: 0;
        border-radius: var(--lv-r-circle);
        background: color-mix(in srgb, var(--lv-color-text) 12%, transparent);
        color: var(--lv-color-text-muted);
        font-size: var(--lv-type-caption-size);
        display: grid;
        place-items: center;
        cursor: pointer;
        transition: background var(--lv-dur-1) var(--lv-ease), color var(--lv-dur-1) var(--lv-ease);

        &:hover {
            background: color-mix(in srgb, var(--lv-color-text) 22%, transparent);
            color: var(--lv-color-text);
        }
    }
    .lv-filter {
        width: min(100%, 280px);
        height: 38px;
        min-height: 38px;
        line-height: var(--lv-lh-control-lg);
        border-radius: var(--lv-r-pill);
        padding: calc(var(--lv-space-unit) * 4) var(--lv-sp-4) calc(var(--lv-space-unit) * 4) calc(var(--lv-space-unit) * 7);
        border: 1px solid var(--lv-border);
        background: var(--lv-color-surface);
        box-sizing: border-box;
        box-shadow: var(--lv-shadow-1);
        transition: border-color var(--lv-dur-1) var(--lv-ease), box-shadow var(--lv-dur-2) var(--lv-ease);
        &:focus-visible,
        &:focus {
            outline: none;
            border-color: var(--lv-color-brand);
            box-shadow: var(--lv-focus-ring);
        }
    }
    .lv-pager { font-size: var(--lv-type-control-size); color: var(--lv-color-text-muted); font-variant-numeric: tabular-nums; }
    .lv-loading {
        display: flex;
        flex-direction: column;
        gap: var(--lv-sp-2);
    }

    .lv-deck-modal {
        position: relative;
        z-index: var(--lv-z-modal-card);
        width: min(440px, 92vw);
        max-height: min(86vh, 86dvh);
        overflow-y: auto;
        overscroll-behavior: contain;
        box-sizing: border-box;
        padding: var(--lv-sp-4);
        border-radius: var(--lv-r-dialog);
        box-shadow: var(--lv-shadow-3), var(--lv-inset-shine);
        background: var(--lv-color-surface);
        border: 1px solid var(--lv-border);
        animation: lv-modal-pop var(--lv-dur-2) var(--lv-ease);

        #lv-deck-modal-title {
            text-wrap: balance;
        }

        p {
            max-width: 48em;
            text-wrap: pretty;
            line-height: var(--lv-lh-reading, 1.65);
        }

        .b3-text-field,
        .b3-select {
            touch-action: manipulation;
            transition: border-color var(--lv-dur-1) var(--lv-ease), box-shadow var(--lv-dur-1) var(--lv-ease);

            &:focus-visible {
                outline: none;
                box-shadow: var(--lv-focus-ring);
                border-color: var(--lv-color-brand);
            }
        }
    }
    .lv-deck-modal-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: var(--lv-sp-2);
        padding-bottom: var(--lv-sp-2);
        border-bottom: 1px solid color-mix(in srgb, var(--lv-color-text) 8%, transparent);
    }

    .lv-batchbar {
        position: sticky;
        top: var(--lv-sp-2);
        z-index: var(--lv-z-review-peek);
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: var(--lv-sp-2);
        border: 1px solid var(--lv-primary-border);
        border-radius: var(--lv-r-m);
        background: var(--lv-primary-soft);
        box-shadow: var(--lv-shadow-2), var(--lv-inset-shine);
        padding: calc(var(--lv-space-unit) * 3) var(--lv-sp-3);
        margin-bottom: var(--lv-sp-2);
        animation: lv-modal-pop var(--lv-dur-1) var(--lv-ease);

        @supports (backdrop-filter: blur(10px)) or (-webkit-backdrop-filter: blur(10px)) {
            background: color-mix(in srgb, var(--lv-primary-soft) 85%, var(--lv-color-surface));
            backdrop-filter: blur(10px) saturate(1.15);
            -webkit-backdrop-filter: blur(10px) saturate(1.15);
        }
    }
    .lv-undo-toast {
        position: fixed;
        left: 50%;
        bottom: calc(24px + env(safe-area-inset-bottom, 0px));
        transform: translateX(-50%);
        z-index: var(--lv-z-pop, 1000);
        display: flex;
        align-items: center;
        gap: var(--lv-sp-3);
        max-width: min(92vw, 520px);
        padding: calc(var(--lv-space-unit) * 3) var(--lv-sp-4);
        border: 1px solid var(--lv-border);
        border-radius: var(--lv-r-pill);
        background: var(--lv-color-surface);
        color: var(--lv-color-text);
        box-shadow: var(--lv-shadow-2);
        font-size: var(--lv-type-body-size, 13px);
    }
    .lv-undo-toast-msg {
        flex: 1;
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }
    .lv-undo-toast-btn {
        flex: 0 0 auto;
        white-space: nowrap;
    }
    .lv-batch-error {
        color: var(--lv-color-danger);
        font-size: var(--lv-type-control-size);
        max-width: min(42vw, 420px);
        overflow-wrap: anywhere;
    }
    .lv-check {
        cursor: pointer;
        width: 17px;
        height: 17px;
        accent-color: var(--lv-color-brand);
        flex-shrink: 0;
    }

    /* T-管理器 R53 工具行：排序/筛选独立于页头（与 .lv-list 同级） */
    .lv-mgr-toolbar {
        display: flex;
        align-items: center;
        gap: var(--lv-sp-2);
        flex-wrap: wrap;
        margin-bottom: var(--lv-sp-3);

        .lv-sort {
            height: 30px;
            min-height: 30px;
            max-width: 140px;
            /* 不被工具行压窄，否则内容会先于换行被裁掉 */
            flex: 0 0 auto;
            font-size: var(--lv-type-control-size);
            border-radius: var(--lv-r-pill);
            border: 1px solid var(--lv-border);
            background-color: var(--lv-color-surface);
            line-height: var(--lv-lh-control-lg);
            padding: calc(var(--lv-space-unit) * 2) calc(var(--lv-space-unit) * 5);
            /* 给思源 3.9 的下拉箭头留出 26px，文字不再与箭头重合 */
            padding-right: calc(var(--lv-space-unit) * 13);
            box-sizing: border-box;
            text-align: center;
            text-align-last: center;
            vertical-align: middle;
            box-shadow: var(--lv-shadow-1);
            cursor: pointer;
            transition: border-color var(--lv-dur-1) var(--lv-ease), box-shadow var(--lv-dur-2) var(--lv-ease);

            &:focus-visible,
            &:focus {
                outline: none;
                border-color: var(--lv-color-brand);
                box-shadow: var(--lv-focus-ring);
            }

            option {
                text-align: left;
                line-height: normal;
            }
        }
        .lv-toolbar-caption { margin-left: auto; font-size: 12px; color: var(--lv-color-text-muted); font-variant-numeric: tabular-nums; }
    }
    .lv-mgr-deck-scope {
        display: flex;
        min-width: 0;
        align-items: center;
        justify-content: space-between;
        gap: var(--lv-sp-3);
        margin: 0 0 var(--lv-sp-3);
        padding: 8px 14px;
        border-radius: var(--lv-r-m);
        border: 1px solid var(--lv-primary-border);
        background: var(--lv-primary-soft);
        color: var(--lv-color-text-muted);
        font-size: var(--lv-type-control-size);
        box-shadow: var(--lv-shadow-1), var(--lv-inset-shine);
        flex-wrap: wrap;

        .lv-deck-scope-left {
            display: flex;
            align-items: center;
            gap: var(--lv-sp-3);
            min-width: 0;
            flex-wrap: wrap;
        }
        .lv-deck-scope-info {
            display: inline-flex;
            align-items: center;
            gap: 6px;
            color: var(--lv-color-text);
        }
        .lv-deck-scope-icon {
            color: var(--lv-color-brand);
            display: inline-flex;
            align-items: center;
        }
        .lv-deck-scope-name {
            font-size: var(--lv-type-body-size);
            font-weight: var(--lv-fw-bold);
            color: var(--lv-color-brand);
        }
        .lv-deck-scope-actions {
            display: inline-flex;
            align-items: center;
            gap: var(--lv-sp-2);
            flex-wrap: wrap;
            margin-left: auto;
        }
    }
    .lv-deck-selector {
        max-width: min(320px, 46vw) !important;
        font-weight: 500;
        border-color: color-mix(in srgb, var(--lv-color-brand) 40%, var(--lv-border)) !important;
    }
    .lv-mgr-deck-scope strong { color: var(--lv-color-text); overflow-wrap: anywhere; }

    /* T-管理器 R53 分页：列表底部居中（与 .lv-list 同级） */
    .lv-mgr-pager {
        display: flex;
        align-items: center;
        justify-content: center;
        gap: var(--lv-sp-3);
        margin-top: var(--lv-sp-4);
        padding-top: var(--lv-sp-3);
        border-top: 1px solid color-mix(in srgb, var(--lv-color-text) 8%, transparent);
        .lv-pager { font-size: var(--lv-type-control-size); color: var(--lv-color-text-muted); font-variant-numeric: tabular-nums; }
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

    .lv-list {
        display: flex;
        flex-direction: column;
        gap: var(--lv-sp-2);

        .lv-row {
            display: flex; align-items: center; gap: var(--lv-sp-3);
            padding: var(--lv-sp-3) var(--lv-sp-4);
            background: var(--lv-color-surface);
            border: 1px solid var(--lv-border);
            border-radius: var(--lv-r-l);
            box-shadow: var(--lv-shadow-1);
            content-visibility: auto;
            contain-intrinsic-size: 0 52px;
            transition: transform var(--lv-dur-2) var(--lv-ease),
                border-color var(--lv-dur-2) var(--lv-ease),
                background-color var(--lv-dur-2) var(--lv-ease),
                box-shadow var(--lv-dur-2) var(--lv-ease);
            position: relative;

            &[draggable="true"] { cursor: grab; }
            &[draggable="true"]:active { cursor: grabbing; }

            &::before {
                content: "";
                position: absolute;
                left: 0; top: 20%; bottom: 20%;
                width: 3px;
                border-radius: var(--lv-r-track);
                background: var(--lv-color-brand);
                opacity: 0;
                transition: opacity var(--lv-dur-2) var(--lv-ease);
            }

            &.lv-row--selected {
                background: color-mix(in srgb, var(--lv-primary-soft) 55%, var(--lv-color-surface));
                border-color: var(--lv-primary-border);
                &::before { opacity: 1; }
            }

            &:hover {
                transform: translateY(-1px);
                border-color: var(--lv-border-strong);
                background: color-mix(in srgb, var(--lv-primary-softer) 40%, var(--lv-color-surface));
                box-shadow: var(--lv-shadow-2);
                &::before { opacity: 1; }
                .lv-arrow { opacity: 1; transform: translateX(0); }
            }

            :global(.lv-search-hit) {
                background: color-mix(in srgb, var(--lv-color-warning) 28%, transparent);
                color: var(--lv-color-text);
                font-weight: var(--lv-fw-semibold);
                border-radius: var(--lv-r-track);
                padding: 0 calc(var(--lv-space-unit) * 1);
            }

            .lv-row-main {
                display: flex;
                align-items: center;
                gap: var(--lv-sp-3);
                flex: 1;
                min-width: 0;
                margin: calc(var(--lv-sp-3) * -1) 0;
                padding: var(--lv-sp-3) 0;
                border: 0;
                background: transparent;
                color: inherit;
                text-align: left;
                cursor: pointer;
                touch-action: manipulation;
                user-select: none;
                -webkit-user-select: none;

                &:focus-visible {
                    outline: none;
                    box-shadow: var(--lv-focus-ring);
                    border-radius: var(--lv-r-s);
                }
            }

            /* span 需块化，否则 overflow:hidden 不生效——窄屏文字会压到行内按钮上（2026-11-17 走查：补 display: flex/column/width: 0 彻底根除移动端 390px 标题塌陷为竖条缺陷） */
            .lv-content { display: flex; flex-direction: column; justify-content: center; flex: 1 1 auto; min-width: 0; width: 0; }
            .lv-text, .lv-meta { display: block; width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

            .lv-arrow {
                color: var(--lv-color-brand);
                font-size: var(--lv-type-title-size);
                opacity: 0;
                transform: translateX(-4px);
                transition: opacity var(--lv-dur-2) var(--lv-ease), transform var(--lv-dur-2) var(--lv-ease);
            }
        }
    }

    .lv-mgr-filter-toggle {
        display: none;
    }
    .lv-mgr-filters-panel {
        display: contents;
    }

    /* 窄屏工具栏：搜索、筛选和批量动作分行，避免中文按钮互相挤压。 */
    @container lv-hub (max-width: 740px) {
        .lv-filter {
            width: min(100%, 320px);
            flex: 1 1 180px;
        }
        .lv-mgr-toolbar {
            align-items: stretch;
            .lv-sort { flex: 1 1 135px; max-width: none; }
            .lv-chipbtn { flex: 0 1 auto; }
            .lv-toolbar-caption { width: auto; margin-left: 0; }
        }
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
    }

    /* Mobile Spec v2：≤680px 默认仅展示单行「搜索框 + [筛选 ▾]」，折叠 4 个 select 与次级筛选，保障卡片列表占屏 ≥ 65% */
    @container lv-hub (max-width: 680px) {
        :global(#lv-manager-page .lv-pagehead-main) {
            display: none;
        }
        :global(#lv-manager-page .lv-pagehead) {
            margin-bottom: var(--lv-sp-2);
        }
        :global(#lv-manager-page .lv-pagehead-actions) {
            display: flex;
            flex-wrap: nowrap;
            width: 100%;
            gap: var(--lv-sp-2);
            align-items: center;
        }
        .lv-filter-wrap {
            flex: 1 1 0;
            min-width: 0;
        }
        .lv-filter {
            width: 100%;
            min-width: 0;
            height: 36px;
        }
        /* topic#203（孙堃 msg#23143）：工具栏次级筛选胶囊视觉收至 32px，借透明 ::after 保留 44px 纵向热区不叠邻居 */
        .lv-mgr-toolbar :global(.lv-chipbtn) {
            position: relative;
            min-height: 32px;
            padding: 4px 10px;
        }
        .lv-mgr-toolbar :global(.lv-chipbtn)::after {
            content: "";
            position: absolute;
            top: 50%;
            left: 0;
            right: 0;
            height: 44px;
            transform: translateY(-50%);
        }
        .lv-mgr-filter-toggle {
            display: inline-flex;
            align-items: center;
            gap: var(--lv-sp-1);
            min-height: 44px !important;
            height: 44px !important;
            padding: 0 var(--lv-sp-3);
            flex-shrink: 0;
            white-space: nowrap;
            touch-action: manipulation;

            &.lv-mgr-filter-toggle--active {
                border-color: var(--lv-color-brand);
                color: var(--lv-color-brand);
                background: var(--lv-primary-soft);
            }
        }
        .lv-mgr-refresh-btn {
            min-height: 44px !important;
            min-width: 44px !important;
            height: 44px !important;
            padding: 0 var(--lv-sp-2);
            flex-shrink: 0;
            justify-content: center;
            touch-action: manipulation;
            .lv-mgr-refresh-label {
                display: none;
            }
        }
        .lv-select-all-btn,
        .lv-mgr-star-btn,
        .lv-btn-tool {
            min-height: 38px !important;
            height: 38px !important;
            touch-action: manipulation;
        }
        .lv-mgr-toolbar {
            margin-bottom: var(--lv-sp-2);
            gap: var(--lv-sp-2);
        }
        .lv-mgr-filters-panel {
            display: none;

            &.is-open {
                display: grid;
                grid-template-columns: repeat(2, minmax(0, 1fr));
                gap: var(--lv-sp-2);
                width: 100%;
                padding: var(--lv-sp-2);
                background: var(--lv-color-surface);
                border: 1px solid var(--lv-border);
                border-radius: var(--lv-r-m);

                .lv-deck-selector {
                    max-width: none !important;
                    grid-column: 1 / -1;
                }
                .lv-sort {
                    width: 100%;
                    max-width: none;
                }
                .lv-chipbtn {
                    justify-content: center;
                    width: 100%;
                }
            }
        }
        .lv-toolbar-right {
            display: flex;
            align-items: center;
            justify-content: space-between;
            width: 100%;
            gap: var(--lv-sp-2);
        }
        .lv-mgr-deck-scope {
            padding: var(--lv-sp-2) var(--lv-sp-3);
            margin-bottom: var(--lv-sp-2);
            gap: var(--lv-sp-2);
        }
    }

    @media (max-width: 680px) {
        :global(#lv-manager-page .lv-pagehead-main) {
            display: none;
        }
        :global(#lv-manager-page .lv-pagehead) {
            margin-bottom: var(--lv-sp-2);
        }
        :global(#lv-manager-page .lv-pagehead-actions) {
            display: flex;
            flex-wrap: nowrap;
            width: 100%;
            gap: var(--lv-sp-2);
            align-items: center;
        }
        .lv-filter-wrap {
            flex: 1 1 0;
            min-width: 0;
        }
        .lv-filter {
            width: 100%;
            min-width: 0;
            height: 36px;
        }
        /* topic#203（孙堃 msg#23143）：工具栏次级筛选胶囊视觉收至 32px，借透明 ::after 保留 44px 纵向热区不叠邻居 */
        .lv-mgr-toolbar :global(.lv-chipbtn) {
            position: relative;
            min-height: 32px;
            padding: 4px 10px;
        }
        .lv-mgr-toolbar :global(.lv-chipbtn)::after {
            content: "";
            position: absolute;
            top: 50%;
            left: 0;
            right: 0;
            height: 44px;
            transform: translateY(-50%);
        }
        .lv-mgr-filter-toggle {
            display: inline-flex;
            align-items: center;
            gap: var(--lv-sp-1);
            min-height: 44px !important;
            height: 44px !important;
            padding: 0 var(--lv-sp-3);
            flex-shrink: 0;
            white-space: nowrap;
            touch-action: manipulation;

            &.lv-mgr-filter-toggle--active {
                border-color: var(--lv-color-brand);
                color: var(--lv-color-brand);
                background: var(--lv-primary-soft);
            }
        }
        .lv-mgr-refresh-btn {
            min-height: 44px !important;
            min-width: 44px !important;
            height: 44px !important;
            padding: 0 var(--lv-sp-2);
            flex-shrink: 0;
            justify-content: center;
            touch-action: manipulation;
            .lv-mgr-refresh-label {
                display: none;
            }
        }
        .lv-select-all-btn,
        .lv-mgr-star-btn,
        .lv-btn-tool {
            min-height: 38px !important;
            height: 38px !important;
            touch-action: manipulation;
        }
        .lv-mgr-toolbar {
            margin-bottom: var(--lv-sp-2);
            gap: var(--lv-sp-2);
        }
        .lv-mgr-filters-panel {
            display: none;

            &.is-open {
                display: grid;
                grid-template-columns: repeat(2, minmax(0, 1fr));
                gap: var(--lv-sp-2);
                width: 100%;
                padding: var(--lv-sp-2);
                background: var(--lv-color-surface);
                border: 1px solid var(--lv-border);
                border-radius: var(--lv-r-m);

                .lv-deck-selector {
                    max-width: none !important;
                    grid-column: 1 / -1;
                }
                .lv-sort {
                    width: 100%;
                    max-width: none;
                }
                .lv-chipbtn {
                    justify-content: center;
                    width: 100%;
                }
            }
        }
        .lv-toolbar-right {
            display: flex;
            align-items: center;
            justify-content: space-between;
            width: 100%;
            gap: var(--lv-sp-2);
        }
        .lv-mgr-deck-scope {
            padding: var(--lv-sp-2) var(--lv-sp-3);
            margin-bottom: var(--lv-sp-2);
            gap: var(--lv-sp-2);
        }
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
        .lv-list .lv-row {
            /* 2026-11-17 走查：≤680px 移动窄屏采用两行自适应卡片布局，
               第一行 checkbox + row-main 占满整行（宽度 270px+，根治标题塌陷为 18px 竖条缺陷），
               第二行靠右排 3 个小操作按钮，兼顾标题可读性与拇指触控。 */
            flex-wrap: wrap;
            padding: 10px 12px;
            gap: 4px var(--lv-sp-2);

            .lv-check {
                align-self: flex-start;
                margin-top: 4px;
            }
            .lv-row-main {
                flex: 1 1 calc(100% - 32px);
                width: calc(100% - 32px);
                min-width: 0;
            }
            .lv-content {
                display: flex;
                flex-direction: column;
                width: 100%;
                min-width: 0;
            }
            .lv-text {
                width: 100%;
                font-size: 13.5px;
                font-weight: 550;
                line-height: 1.4;
                white-space: nowrap;
                overflow: hidden;
                text-overflow: ellipsis;
            }
            .lv-meta {
                width: 100%;
                margin-top: 4px;
                white-space: nowrap;
                overflow: hidden;
                text-overflow: ellipsis;
            }
            .lv-arrow { display: none; }

            .lv-mgr-star-btn {
                margin-left: auto;
            }
            > .b3-button {
                flex: none;
                width: auto;
                min-height: 28px !important;
                height: 28px !important;
                padding: 0 var(--lv-sp-2);
                border-radius: 6px;
            }
            > .lv-btn-tool span,
            .lv-mgr-btn-text,
            .lv-mgr-opendoc-label { display: none !important; }
        }
    }

    @container lv-hub (max-width: 420px) {
        .lv-list .lv-row {
            flex-wrap: wrap;
            padding: 10px 12px;
            gap: 4px var(--lv-sp-2);

            .lv-check {
                align-self: flex-start;
                margin-top: 4px;
            }
            .lv-row-main {
                flex: 1 1 calc(100% - 32px);
                width: calc(100% - 32px);
                min-width: 0;
            }
            .lv-content {
                display: flex;
                flex-direction: column;
                width: 100%;
                min-width: 0;
            }
            .lv-text {
                width: 100%;
                font-size: 13.5px;
                font-weight: 550;
                line-height: 1.4;
                white-space: nowrap;
                overflow: hidden;
                text-overflow: ellipsis;
            }
            .lv-meta {
                width: 100%;
                margin-top: 4px;
                white-space: nowrap;
                overflow: hidden;
                text-overflow: ellipsis;
            }
            .lv-arrow { display: none; }

            .lv-mgr-star-btn {
                margin-left: auto;
            }
            > .b3-button {
                flex: none;
                width: auto;
                min-height: 28px !important;
                height: 28px !important;
                padding: 0 var(--lv-sp-2);
                border-radius: 6px;
            }
            > .lv-btn-tool span,
            .lv-mgr-btn-text,
            .lv-mgr-opendoc-label { display: none !important; }
        }
    }

    .lv-mgr-split {
        display: grid;
        grid-template-columns: minmax(220px, 248px) minmax(0, 1fr);
        align-items: start;
        gap: var(--lv-sp-3);
        margin-top: var(--lv-sp-3);
    }
    .lv-mgr-tree-pane {
        position: sticky;
        top: 8px;
        min-width: 0;
        max-height: calc(100vh - 140px);
        max-height: calc(100dvh - 140px);
        overflow: auto;
    }
    .lv-mgr-cards-pane {
        min-width: 0;
    }
    .lv-mgr-tree-toggle {
        display: none !important;
    }
    .lv-card-deck-chips {
        display: inline-flex;
        align-items: center;
        gap: 3px;
        min-width: 0;
        max-width: 210px;
        overflow: hidden;
    }
    .lv-card-deck-chip {
        display: inline-block;
        max-width: 110px;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        padding: 0 5px;
        border: 1px solid var(--lv-border);
        border-radius: var(--lv-r-tag, 4px);
        background: color-mix(in srgb, var(--lv-color-brand) 7%, transparent);
        color: var(--lv-color-brand);
        font-size: 12px;
        line-height: 16px;
    }
    .lv-mgr-tree-drawer-backdrop {
        position: fixed;
        inset: 0;
        z-index: var(--lv-z-drawer, 300);
        background: color-mix(in srgb, #000 42%, transparent);
    }
    .lv-mgr-tree-drawer {
        position: fixed;
        left: 0;
        right: 0;
        bottom: 0;
        z-index: var(--lv-z-drawer-content, 301);
        display: flex;
        flex-direction: column;
        max-height: 72vh;
        max-height: 72dvh;
        padding: var(--lv-sp-3);
        padding-bottom: calc(var(--lv-sp-3) + env(safe-area-inset-bottom, 0px));
        border-radius: var(--lv-r-card, 12px) var(--lv-r-card, 12px) 0 0;
        background: var(--lv-color-surface);
        box-shadow: 0 -12px 40px color-mix(in srgb, #000 28%, transparent);
    }
    .lv-mgr-tree-drawer-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: var(--lv-sp-2);
        padding-bottom: var(--lv-sp-2);
    }
    .lv-mgr-tree-drawer-close {
        min-width: 44px !important;
        min-height: 44px !important;
        width: 44px !important;
        height: 44px !important;
        padding: 0 !important;
        justify-content: center;
    }
    .lv-mgr-tree-drawer :global(.lv-deck-tree-panel) {
        flex: 1;
        min-height: 0;
        max-height: calc(72vh - 56px);
        max-height: calc(72dvh - 56px);
        border: 0;
        border-radius: 0;
    }
    @container lv-hub (max-width: 900px) {
        .lv-mgr-split {
            grid-template-columns: minmax(188px, 216px) minmax(0, 1fr);
        }
    }
    @container lv-hub (max-width: 768px) {
        .lv-mgr-split {
            display: block;
            margin-top: var(--lv-sp-2);
        }
        .lv-mgr-tree-pane {
            display: none;
        }
        .lv-mgr-tree-toggle {
            display: inline-flex !important;
            min-height: 44px !important;
            height: 44px !important;
        }
    }
    @media (max-width: 768px) {
        .lv-mgr-split {
            display: block;
            margin-top: var(--lv-sp-2);
        }
        .lv-mgr-tree-pane {
            display: none;
        }
        .lv-mgr-tree-toggle {
            display: inline-flex !important;
            min-height: 44px !important;
            height: 44px !important;
        }
    }
</style>
