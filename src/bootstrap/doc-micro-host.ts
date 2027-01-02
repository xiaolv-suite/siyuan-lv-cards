/**
 * R57 文档内伴生微复习浮窗宿主控制器：
 * - 活动文档解析 + 加密/只读/开关/V2 入口守卫；
 * - 只读徽章计数（500ms 去抖、200 cap、按 rootID 缓存、无轮询）；
 * - 徽章 body portal（不注入 protyle DOM）与位置跟随；
 * - 首次点击才懒加载独立 micro chunk / 面板组件；切文档/禁用/卸载自动收尾；
 * - 命令入口与 Esc/焦点由面板组件按 lvSurfaceStack 处理。
 */
import { getAllEditors } from "@/api/siyuan";
import { previewDocDueCountDualTrack } from "@/api/doc-micro-adapter";
import { resolvePortalRoot } from "@/libs/core/lv-window-bus";
import { getOtherActiveReviewSession, subscribeReviewSessionChange } from "@/api/review-session-coordinator";
import { DOC_MICRO_COUNT_CAP, resolveDocMicroEntryState } from "@/core/doc-micro-review";
import { syncReviewCheckinProgress } from "@/core/checkin-sync";
import { localDate } from "@/core/revlog";
import { tx } from "@/libs/i18n-tx";
import { loadChunk } from "@/libs/chunk-loader";
import { LV_EVENTS } from "@/libs/events";
import { TAB_DASHBOARD } from "@/bootstrap/tab-constants";

export interface DocMicroController {
    refreshNow(): Promise<void>;
    openPanel(): Promise<void>;
    closePanel(): Promise<void>;
    dispose(): void;
}

interface ActiveDocContext {
    rootID: string;
    title: string;
    protyleEl: HTMLElement;
    readOnly: boolean;
}

interface BadgeCountCacheEntry {
    supported: boolean;
    eligibleCount: number;
    conflictCount: number;
    countLabel: string;
    fetchedAt: number;
}

const REFRESH_DEBOUNCE_MS = 500;

function readV2State(plugin: any): string | null {
    try {
        if (plugin?.flashcardV2?.state) return String(plugin.flashcardV2.state);
        if (typeof plugin?.getV2State === "function") {
            const s = plugin.getV2State();
            if (s) return String(s);
        }
    } catch { /* ignore */ }
    return null;
}

function readSettings(plugin: any): Record<string, any> {
    try {
        if (plugin?.settings && typeof plugin.settings === "object") return plugin.settings;
        if (typeof plugin?.getSettings === "function") {
            const s = plugin.getSettings();
            if (s && typeof s === "object") return s;
        }
    } catch { /* ignore */ }
    return {};
}

function i18nOf(plugin: any): any {
    return plugin?.i18n && typeof plugin.i18n === "object" ? plugin.i18n : {};
}

function notify(plugin: any, message: string, timeout = 2600, type: "info" | "error" = "info"): void {
    try {
        if (typeof plugin?.showNotice === "function") {
            plugin.showNotice(message, timeout, type);
            return;
        }
        if (typeof plugin?.showMessage === "function") {
            plugin.showMessage(message, timeout, type);
        }
    } catch { /* ignore */ }
}

function otherReviewTitle(i18n: any, other: { owner?: string } | null | undefined): string {
    return other?.owner === "native"
        ? tx(i18n, "docMicro.nativeActiveTitle", "思源原生复习进行中")
        : tx(i18n, "docMicro.mainActiveTitle", "主复习进行中");
}

function isReadOnlyProtyle(protyle: any, el: HTMLElement): boolean {
    if (!protyle || !el) return true;
    if (protyle.disabled === true || protyle.options?.action?.includes?.("readonly")) return true;
    const cls = el.classList;
    if (cls?.contains("protyle--readonly") || cls?.contains("protyle--read")) return true;
    if (el.getAttribute("data-readonly") === "true" || el.getAttribute("readonly") === "true") return true;
    const wysiwyg = el.querySelector(".protyle-wysiwyg") as HTMLElement | null;
    if (wysiwyg && wysiwyg.getAttribute("contenteditable") === "false") return true;
    return false;
}

function resolveActiveDoc(): ActiveDocContext | null {
    if (typeof document === "undefined") return null;
    let editors: any[] = [];
    try {
        editors = getAllEditors() || [];
    } catch {
        editors = [];
    }
    const active =
        editors.find((e) => e?.protyle?.element?.classList?.contains("protyle--focus")) ||
        editors.find((e) => e?.headElement?.classList?.contains("item--focus")) ||
        editors.find((e) => e?.protyle?.element?.classList?.contains("protyle--wysiwyg")) ||
        editors[editors.length - 1] ||
        null;
    const protyle = active?.protyle || active || null;
    const el = (protyle?.element || active?.element || null) as HTMLElement | null;
    const rootID = String(protyle?.block?.rootID || active?.block?.rootID || "").trim();
    if (!el || !rootID || typeof el.getBoundingClientRect !== "function") return null;
    const ownerDoc = el.ownerDocument ?? document;
    if (ownerDoc.body && !ownerDoc.body.contains(el)) return null;
    const titleInput = el.querySelector?.(".protyle-title__input") as HTMLInputElement | HTMLTextAreaElement | null;
    const title = String(
        protyle?.title?.textContent ||
        titleInput?.value ||
        titleInput?.textContent ||
        el.querySelector?.(".protyle-title")?.textContent ||
        "",
    ).trim() || rootID;
    return { rootID, title, protyleEl: el, readOnly: isReadOnlyProtyle(protyle, el) };
}

export function createDocMicroController(
    plugin: any,
    options: { loadPanel?: (target: HTMLElement, props: Record<string, unknown>) => Promise<{ destroy(): void }> } = {},
): DocMicroController {
    const disposers: Array<() => void> = [];
    const countCache = new Map<string, BadgeCountCacheEntry>();
    let disposed = false;
    let portalRoot: HTMLDivElement | null = null;
    let badgeEl: HTMLButtonElement | null = null;
    let badgeVisible = false;
    let currentDoc: ActiveDocContext | null = null;
    let panelOpen = false;
    let panelRootID = "";
    let panelHost: HTMLDivElement | null = null;
    let panelHandle: { destroy(): void } | null = null;
    let panelRequestClose: (() => Promise<void>) | null = null;
    let panelOpening: Promise<void> | null = null;
    let refreshTimer: ReturnType<typeof setTimeout> | null = null;
    let positionRaf: number | null = null;
    let refreshSeq = 0;

    const ensurePortal = (): HTMLDivElement => {
        const targetHost = resolvePortalRoot(currentDoc?.protyleEl);
        const ownerDoc = targetHost.ownerDocument ?? document;
        const ownerWin = ownerDoc.defaultView ?? window;
        if (portalRoot && portalRoot.isConnected && portalRoot.parentElement === targetHost) return portalRoot;
        portalRoot?.remove();
        portalRoot = ownerDoc.createElement("div");
        portalRoot.className = "lv-doc-micro-root";
        const hostZ = Number((ownerWin as any)?.siyuan?.zIndex ?? (window as any)?.siyuan?.zIndex);
        const z = (Number.isFinite(hostZ) && hostZ > 0 ? hostZ : 1300) + 20;
        portalRoot.style.position = "fixed";
        portalRoot.style.inset = "0";
        portalRoot.style.pointerEvents = "none";
        portalRoot.style.zIndex = String(z);
        targetHost.appendChild(portalRoot);
        return portalRoot;
    };

    const ensureBadge = (): HTMLButtonElement => {
        if (badgeEl && badgeEl.isConnected) return badgeEl;
        const root = ensurePortal();
        badgeEl = document.createElement("button");
        badgeEl.type = "button";
        badgeEl.className = "lv-doc-micro-badge";
        badgeEl.dataset.testid = "doc-micro-badge";
        badgeEl.style.display = "none";
        badgeEl.addEventListener("click", () => { void onBadgeClick(); });
        root.appendChild(badgeEl);
        return badgeEl;
    };

    const hideBadge = (): void => {
        badgeVisible = false;
        if (badgeEl) badgeEl.style.display = "none";
    };

    const positionBadge = (): void => {
        if (!badgeEl || !badgeVisible || !currentDoc) return;
        const rect = currentDoc.protyleEl.getBoundingClientRect();
        if (!rect || rect.width <= 0 || rect.height <= 0) {
            badgeEl.style.display = "none";
            return;
        }
        badgeEl.style.display = "inline-flex";
        const viewportW = window.innerWidth || document.documentElement.clientWidth || 1024;
        const top = Math.max(12, Math.round(rect.top + 14));
        const right = Math.max(12, Math.round(viewportW - rect.right + 14));
        badgeEl.style.top = `${top}px`;
        badgeEl.style.right = `${right}px`;
    };

    const schedulePosition = (): void => {
        if (typeof requestAnimationFrame !== "function") {
            positionBadge();
            return;
        }
        if (positionRaf !== null) return;
        positionRaf = requestAnimationFrame(() => {
            positionRaf = null;
            positionBadge();
        });
    };

    const cacheKeyFor = (rootID: string, v2State: string | null): string => `${rootID}|${v2State || ""}|${localDate(Date.now())}`;

    const showBadge = (count: BadgeCountCacheEntry, mainActive: boolean): void => {
        const btn = ensureBadge();
        const i18n = i18nOf(plugin);
        const label = tx(i18n, "docMicro.badge", "本文档 ${n} 张待复习", { n: count.countLabel });
        btn.textContent = `✦ ${label}`;
        btn.title = mainActive
            ? tx(i18n, "docMicro.badgeMainBusy", "主复习进行中，暂不能打开文档微复习")
            : tx(i18n, "docMicro.badgeAria", "打开本文档微复习，${n} 张待复习", { n: count.countLabel });
        btn.setAttribute("aria-label", btn.title);
        btn.dataset.mainActive = mainActive ? "true" : "false";
        btn.classList.toggle("lv-doc-micro-badge--busy", mainActive);
        badgeVisible = true;
        btn.style.display = "inline-flex";
        positionBadge();
    };

    const destroyPanelNow = (): void => {
        if (panelHost) {
            try { panelHandle?.destroy(); } catch { /* ignore */ }
            panelHandle = null;
            try { panelHost.remove(); } catch { /* ignore */ }
            panelHost = null;
        }
        panelRequestClose = null;
        panelOpen = false;
        panelRootID = "";
        panelOpening = null;
    };

    const focusTriggerNextTask = (): void => {
        const focus = () => {
            if (disposed) return;
            try {
                if (badgeEl?.isConnected && badgeVisible) {
                    badgeEl.focus({ preventScroll: true });
                    return;
                }
            } catch { /* ignore */ }
            try {
                const host = document.querySelector(".lv-cards-root .lv-review") as HTMLElement | null;
                host?.focus?.({ preventScroll: true } as FocusOptions);
            } catch { /* ignore */ }
        };
        if (typeof setTimeout === "function") setTimeout(focus, 0);
        else focus();
    };

    /** 请求面板优雅关闭（等待在途回执 + finish abandoned）；无面板则直接清理。 */
    const closePanel = async (): Promise<void> => {
        if (!panelHost && !panelOpen) return;
        const req = panelRequestClose;
        if (typeof req === "function") {
            try {
                await req();
                return;
            } catch { /* fallthrough */ }
        }
        destroyPanelNow();
    };

    const loadPanelModule = async (): Promise<(target: HTMLElement, props: Record<string, unknown>) => Promise<{ destroy(): void }> | { destroy(): void }> => {
        if (typeof options.loadPanel === "function") return options.loadPanel;
        if (process.env.DEV_MODE || process.env.NODE_ENV === "test") {
            return async (target, props) => {
                const { mount, unmount } = await import("svelte");
                const mod: any = await import("@/ui/doc-micro/DocMicroPanel.svelte");
                const Comp = mod.default;
                const app = mount(Comp, { target, props });
                return { destroy: () => { void unmount(app); } };
            };
        }
        return async (target, props) => {
            const mod = await loadChunk("micro");
            return mod.mount(target, props);
        };
    };

    async function checkEncrypted(rootID: string): Promise<boolean> {
        try {
            const res = typeof plugin?.checkEncryptedBlocks === "function"
                ? await plugin.checkEncryptedBlocks([rootID])
                : null;
            return Boolean(res && res.ok === false);
        } catch {
            // 预检失败放行，交给内核最终校验（与 3.9 加密准入既有口径一致）
            return false;
        }
    }

    const openPanel = async (): Promise<void> => {
        if (disposed) return;
        if (panelOpen) return;
        if (panelOpening) return panelOpening;
        const i18n = i18nOf(plugin);
        const settings = readSettings(plugin);
        if (settings.docMicroReviewEnabled !== true) {
            notify(plugin, tx(i18n, "docMicro.disabledCommand", "文档内微复习未开启，请先在设置中开启「文档内微复习」"), 3200, "info");
            return;
        }
        const v2State = readV2State(plugin);
        if (v2State !== "Active") {
            notify(plugin, tx(i18n, "docMicro.unsupported", "文档微复习需要思源 3.9+ 闪卡 V2 引擎"), 3200, "info");
            return;
        }
        const doc = resolveActiveDoc();
        if (!doc) {
            notify(plugin, tx(i18n, "docMicro.noActiveDoc", "请先打开一个文档"), 2600, "info");
            return;
        }
        if (await checkEncrypted(doc.rootID)) {
            notify(plugin, tx(i18n, "docMicro.encryptedBlocked", "当前文档位于加密笔记本或未解锁，暂不支持文档微复习"), 3200, "info");
            return;
        }
        if (doc.readOnly) {
            notify(plugin, tx(i18n, "docMicro.readonlyBlocked", "当前文档只读，暂不支持文档微复习"), 3000, "info");
            return;
        }
        const otherActive = getOtherActiveReviewSession("doc-micro");
        if (otherActive) {
            notify(plugin, otherReviewTitle(i18n, otherActive), 3000, "info");
            return;
        }
        const openPromise = (async () => {
            const mountPanel = await loadPanelModule();
            if (disposed) return;
            const root = ensurePortal();
            panelHost = document.createElement("div");
            panelHost.className = "lv-doc-micro-panel-host";
            root.appendChild(panelHost);
            panelRequestClose = null;
            const ctx = {
                i18n: i18nOf(plugin),
                rootID: doc.rootID,
                docTitle: doc.title,
                v2State: () => readV2State(plugin),
                settings: () => readSettings(plugin),
                appendRevlog: (entry: any) => { try { plugin?.appendRevlog?.(entry); } catch { /* ignore */ } },
                markNativeEventHandled: (keys: readonly (string | undefined | null)[], cardID?: string) => {
                    try { plugin?.markNativeEventHandled?.(keys, cardID); } catch { /* ignore */ }
                },
                syncCheckin: (operationID: string) => {
                    const s = readSettings(plugin);
                    void syncReviewCheckinProgress({
                        configuredItemId: s.checkinItemId,
                        reviewedCount: 1,
                        today: localDate(Date.now()),
                        occurrenceKey: `rate:${operationID}`,
                        occurredAt: new Date().toISOString(),
                    }).catch(() => {});
                },
                openFullReview: (scopeKey: string) => {
                    try {
                        if (typeof plugin?.openReviewTab === "function") plugin.openReviewTab({ scope: scopeKey });
                        else if (typeof plugin?.openReview === "function") plugin.openReview({ scope: scopeKey });
                        else if (typeof plugin?.openTabOf === "function") plugin.openTabOf("lv-cards-review", { scope: scopeKey });
                    } catch { /* ignore */ }
                },
                openMaintenance: () => {
                    try {
                        if (typeof plugin?.openTabOf === "function") plugin.openTabOf(TAB_DASHBOARD, { tab: "maintenance" });
                        else if (typeof plugin?.openDashboard === "function") plugin.openDashboard("maintenance");
                    } catch { /* ignore */ }
                },
                notify: (message: string, timeout = 2600, type: "info" | "error" = "info") => notify(plugin, message, timeout, type),
                onMutated: () => {
                    countCache.clear();
                    scheduleRefresh(120);
                },
                registerCloseRequest: (fn: (() => Promise<void>) | null) => {
                    panelRequestClose = typeof fn === "function" ? fn : null;
                },
                onClosed: (opts?: { focusTrigger?: boolean }) => {
                    destroyPanelNow();
                    countCache.clear();
                    scheduleRefresh(80);
                    if (opts?.focusTrigger === true) focusTriggerNextTask();
                },
            };
            try {
                panelHandle = await mountPanel(panelHost, { ctx });
                panelOpen = true;
                panelRootID = doc.rootID;
            } catch (e) {
                destroyPanelNow();
                throw e;
            }
        })();
        panelOpening = openPromise;
        try {
            await openPromise;
        } catch (e: any) {
            destroyPanelNow();
            notify(plugin, tx(i18n, "docMicro.loadFailed", "加载文档微复习失败：${error}", { error: String(e?.message || e) }), 3600, "error");
        } finally {
            if (panelOpening === openPromise) panelOpening = null;
        }
    };

    const onBadgeClick = async (): Promise<void> => {
        const i18n = i18nOf(plugin);
        const otherActive = getOtherActiveReviewSession("doc-micro");
        if (otherActive) {
            notify(plugin, otherReviewTitle(i18n, otherActive), 3000, "info");
            return;
        }
        await openPanel();
    };

    const refreshNow = async (): Promise<void> => {
        if (disposed) return;
        const seq = ++refreshSeq;
        const settings = readSettings(plugin);
        if (settings.docMicroReviewEnabled !== true) {
            hideBadge();
            if (panelOpen) await closePanel();
            return;
        }
        const v2State = readV2State(plugin);
        const doc = v2State === "Active" ? resolveActiveDoc() : null;
        const mainActive = Boolean(getOtherActiveReviewSession("doc-micro"));
        if (!doc) {
            hideBadge();
            currentDoc = null;
            if (panelOpen) await closePanel();
            return;
        }
        if (panelOpen && panelRootID && panelRootID !== doc.rootID) {
            await closePanel();
        }
        const encrypted = await checkEncrypted(doc.rootID);
        if (seq !== refreshSeq) return;
        const entry = resolveDocMicroEntryState({
            enabled: true,
            v2Active: v2State === "Active",
            hasActiveDoc: true,
            encrypted,
            readOnly: doc.readOnly,
            mainSessionActive: mainActive,
        });
        if (!entry.showBadge) {
            hideBadge();
            currentDoc = null;
            if (panelOpen) await closePanel();
            return;
        }
        currentDoc = doc;
        const key = cacheKeyFor(doc.rootID, v2State);
        let cached = countCache.get(key);
        if (!cached) {
            try {
                const count = await previewDocDueCountDualTrack({
                    v2State: readV2State(plugin) as any,
                    rootID: doc.rootID,
                    cap: DOC_MICRO_COUNT_CAP,
                    latestKey: `doc-micro:count:${doc.rootID}`,
                });
                if (seq !== refreshSeq || disposed) return;
                cached = {
                    supported: count.supported,
                    eligibleCount: count.eligibleCount,
                    conflictCount: count.conflictCount,
                    countLabel: count.countLabel,
                    fetchedAt: Date.now(),
                };
                if (count.supported) countCache.set(key, cached);
            } catch {
                if (seq !== refreshSeq || disposed) return;
                hideBadge();
                return;
            }
        }
        if (!cached?.supported || cached.eligibleCount <= 0) {
            hideBadge();
            return;
        }
        showBadge(cached, mainActive);
    };

    const scheduleRefresh = (delay = REFRESH_DEBOUNCE_MS): void => {
        if (disposed) return;
        if (refreshTimer) clearTimeout(refreshTimer);
        refreshTimer = setTimeout(() => {
            refreshTimer = null;
            void refreshNow();
        }, delay);
    };

    const onDomEvent = (): void => { scheduleRefresh(REFRESH_DEBOUNCE_MS); };
    const onFocusIn = (): void => { scheduleRefresh(250); };
    const onViewportChange = (): void => {
        schedulePosition();
        scheduleRefresh(300);
    };

    const bindEvent = (target: any, event: string, handler: (...args: any[]) => void): void => {
        try {
            if (!target || typeof target.on !== "function") return;
            target.on(event, handler);
            disposers.push(() => {
                try { target.off?.(event, handler); } catch { /* ignore */ }
            });
        } catch { /* ignore */ }
    };

    const start = (): void => {
        const eventBus = plugin?.eventBus;
        for (const ev of ["loaded-protyle-static", "loaded-protyle", "switch-protyle", "destroy-protyle", "opened-notebook", "closed-notebook", "sync-end"]) {
            bindEvent(eventBus, ev, onDomEvent);
        }
        for (const ev of [LV_EVENTS.reviewed, LV_EVENTS.cardsCreated, LV_EVENTS.storesChanged]) {
            bindEvent(eventBus, ev, () => {
                countCache.clear();
                scheduleRefresh(120);
            });
        }
        bindEvent(eventBus, LV_EVENTS.settingsChanged, () => {
            countCache.clear();
            if (readSettings(plugin).docMicroReviewEnabled !== true) {
                hideBadge();
                void closePanel();
            }
            scheduleRefresh(80);
        });
        disposers.push(subscribeReviewSessionChange(() => {
            scheduleRefresh(60);
        }));
        if (typeof document !== "undefined") {
            document.addEventListener("focusin", onFocusIn, true);
            disposers.push(() => document.removeEventListener("focusin", onFocusIn, true));
            window.addEventListener("resize", onViewportChange, { passive: true });
            disposers.push(() => window.removeEventListener("resize", onViewportChange));
            window.addEventListener("scroll", onViewportChange, { capture: true, passive: true });
            disposers.push(() => window.removeEventListener("scroll", onViewportChange, true));
            document.addEventListener("visibilitychange", onDomEvent);
            disposers.push(() => document.removeEventListener("visibilitychange", onDomEvent));
        }
        scheduleRefresh(0);
    };

    const dispose = (): void => {
        if (disposed) return;
        disposed = true;
        if (refreshTimer) {
            clearTimeout(refreshTimer);
            refreshTimer = null;
        }
        if (positionRaf !== null && typeof cancelAnimationFrame === "function") {
            cancelAnimationFrame(positionRaf);
            positionRaf = null;
        }
        const req = panelRequestClose;
        if (typeof req === "function") {
            try { void req(); } catch { /* ignore */ }
        }
        destroyPanelNow();
        hideBadge();
        for (const d of disposers.splice(0)) {
            try { d(); } catch { /* ignore */ }
        }
        try { badgeEl?.remove(); } catch { /* ignore */ }
        try { portalRoot?.remove(); } catch { /* ignore */ }
        badgeEl = null;
        portalRoot = null;
        countCache.clear();
    };

    start();
    return { refreshNow, openPanel, closePanel, dispose };
}

/** 插件 onLayoutReady 调用：创建控制器并注册 disposer 自动销毁。 */
export function setupDocMicroReview(plugin: any): DocMicroController {
    const controller = createDocMicroController(plugin);
    try {
        plugin?.disposerRegistry?.register?.(() => controller.dispose());
    } catch { /* ignore */ }
    return controller;
}
