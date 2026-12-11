import { computeBadgeDescriptor } from "@/core/badge-reminder";
import { cachedDueCount } from "@/api/due-shared";
import type { FlashcardV2State } from "@/api/v2-contract";
import { lvLog } from "@/libs/log";
import { lvTicker, safeNodeContains } from "@/libs/lv-notice-kit";
import { todayKey, type ExamPlan } from "@/core/exam";
import type { subMenu } from "siyuan";

export interface TopbarHost {
    i18n: Record<string, any>;
    settings: {
        topbarDirectReview: boolean;
        modules: { review?: boolean };
        dailyReviewTarget: number;
    };
    revlog: { days: Record<string, { new?: number; review?: number }> };
    examPlans: { plans: any[] };
    /**
     * 活引用注入（首选）：插件会在启动 Tier1 加载、设置保存回滚、撤销等时机整体替换
     * `plugin.settings` / `plugin.revlog` / `plugin.examPlans`。控制器若只捕获构造时的初始对象，
     * `doneToday` 会恒 0、`activePlan` 恒 undefined、`topbarDirectReview` 永远读不到用户选择。
     */
    getSettings?: () => TopbarHost["settings"];
    getRevlog?: () => TopbarHost["revlog"];
    getExamPlans?: () => TopbarHost["examPlans"];
    addIcons: (svg: string) => void;
    addTopBar: (options: {
        id: string;
        icon: string;
        title: string;
        position: "right" | "left";
        callback: () => void;
        contextMenu?: (menu: subMenu) => void;
    }) => HTMLElement;
    removeTopBar: (id: string) => void;
    openTabOf: (tab: string) => void;
    /** 顶栏直达复习（topbarDirectReview 开关）；缺省时退回打开闪卡主页 */
    openReviewTab?: () => void;
    /** 顶栏右键菜单里的「开始复习」等入口复用同一判定 */
    hasDueCards?: () => boolean;
    /** 官方 addTopBar contextMenu 通道：把顶栏右键菜单条目追加进思源原生 subMenu */
    showTopbarMenu: (menu: subMenu) => void;
    showMessage?: (msg: string, timeout?: number, type?: "info" | "error") => void;
    onDueCountChanged?: (newDue: number) => void;
    getV2State?: () => FlashcardV2State | null;
}

export class TopbarController {
    public static readonly TOPBAR_ICON_ID = "topbar-lv-cards";
    public static readonly ICON_SVG = '<symbol id="iconLvCards" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="6" y="6" width="14" height="16" rx="2.5" fill="none"/><path d="M4 18V5a2.5 2.5 0 0 1 2.5-2.5H17" fill="none"/><path d="m10 14 2.2 2.2 4.3-4.4" fill="none"/></symbol><symbol id="icon-lv-cards" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="6" y="6" width="14" height="16" rx="2.5" fill="none"/><path d="M4 18V5a2.5 2.5 0 0 1 2.5-2.5H17" fill="none"/><path d="m10 14 2.2 2.2 4.3-4.4" fill="none"/></symbol>';

    private host: TopbarHost;
    private topBarElement: HTMLElement | null = null;
    private topBarContextMenuHandler: ((evt: MouseEvent) => void) | null = null;
    private badgeTimerUnsub: (() => void) | null = null;
    private badgeSeq = 0;
    private lastDue = 0;
    private iconSvg: string;

    constructor(host: TopbarHost, iconSvg: string) {
        this.host = host;
        this.iconSvg = iconSvg;
    }

    /** 每次读取都走活引用：插件替换 settings/revlog/examPlans 后无需重建控制器 */
    private liveSettings(): TopbarHost["settings"] {
        try {
            return this.host.getSettings ? this.host.getSettings() : this.host.settings;
        } catch {
            return this.host.settings;
        }
    }

    private liveRevlog(): TopbarHost["revlog"] {
        try {
            return this.host.getRevlog ? this.host.getRevlog() : this.host.revlog;
        } catch {
            return this.host.revlog;
        }
    }

    private liveExamPlans(): TopbarHost["examPlans"] {
        try {
            return this.host.getExamPlans ? this.host.getExamPlans() : this.host.examPlans;
        } catch {
            return this.host.examPlans;
        }
    }

    /** 顶栏点击：topbarDirectReview 开启且有到期卡时直达复习，否则打开闪卡主页 */
    private handleIconClick(): void {
        try {
            if (!this.liveSettings().topbarDirectReview || !this.host.openReviewTab) {
                this.host.openTabOf("lv-cards-dashboard");
                return;
            }
            const hasDue = this.host.hasDueCards ? this.host.hasDueCards() : this.lastDue > 0;
            if (hasDue) {
                this.host.openReviewTab();
                return;
            }
            this.host.openTabOf("lv-cards-dashboard");
        } catch {
            this.host.openTabOf("lv-cards-dashboard");
        }
    }

    public getLastDue(): number {
        return this.lastDue;
    }

    public getElement(): HTMLElement | null {
        return this.topBarElement;
    }

    /** 挂载每分钟到期徽标刷新（lvTicker onMinute 订阅，destroy 时随 badgeTimerUnsub 一并释放） */
    public startBadgeTimer() {
        if (this.badgeTimerUnsub) {
            this.badgeTimerUnsub();
            this.badgeTimerUnsub = null;
        }
        this.badgeTimerUnsub = lvTicker.onMinute("siyuan-lv-cards", () => {
            this.refreshDueBadge();
        });
    }

    public destroy() {
        if (this.badgeTimerUnsub) {
            this.badgeTimerUnsub();
            this.badgeTimerUnsub = null;
        }
        if (this.topBarElement) {
            if (this.topBarContextMenuHandler) {
                try {
                    this.topBarElement.removeEventListener("contextmenu", this.topBarContextMenuHandler);
                } catch {}
                this.topBarContextMenuHandler = null;
            }
            try {
                this.host.removeTopBar(TopbarController.TOPBAR_ICON_ID);
            } catch {}
            this.topBarElement = null;
        }
    }

    public ensureTopBarElement(): HTMLElement | null {
        if (!document.getElementById("iconLvCards")) {
            this.host.addIcons(this.iconSvg);
        }
        // 优先复用当前持有的连通节点
        if (this.topBarElement && this.topBarElement.isConnected && safeNodeContains(document, this.topBarElement)) {
            return this.topBarElement;
        }
        // 优先在 DOM 树中探测思源可能已挂载的既有元素（杜绝重复调用 addTopBar 产生双重节点与顶栏闪烁）
        if (typeof document !== "undefined") {
            const existing = document.getElementById("plugin_siyuan-lv-cards:topbar-lv-cards")
                || document.getElementById("topbar-lv-cards");
            if (existing && existing.isConnected && safeNodeContains(document, existing)) {
                this.topBarElement = existing;
                return this.topBarElement;
            }
        }
        try {
            if (this.topBarElement && this.topBarContextMenuHandler) {
                try {
                    this.topBarElement.removeEventListener("contextmenu", this.topBarContextMenuHandler);
                } catch {}
                this.topBarContextMenuHandler = null;
            }
            this.topBarElement = this.host.addTopBar({
                id: TopbarController.TOPBAR_ICON_ID,
                icon: "iconLvCards",
                title: this.host.i18n.topbarTitle || "小驴闪卡",
                position: "right",
                callback: () => this.handleIconClick(),
                // 官方 contextMenu 通道：右键菜单并入思源原生顶栏条目菜单，不再 preventDefault 拦截
                contextMenu: (menu) => this.host.showTopbarMenu(menu),
            });
            if (this.topBarElement) {
                this.topBarElement.style.position = "relative";
            }
        } catch (e) {
            lvLog("warn", "ensureTopBarElement failed: " + (e instanceof Error ? e.message : String(e)));
        }
        return this.topBarElement;
    }

    public refreshDueBadge(todayDateStr?: string) {
        const topBar = this.topBarElement ?? this.ensureTopBarElement();
        if (!topBar) return;
        const seq = ++this.badgeSeq;
        const v2State = this.host.getV2State ? this.host.getV2State() : undefined;
        cachedDueCount(v2State).then(count => {
            if (seq !== this.badgeSeq) return;
            const prevDue = this.lastDue;
            this.lastDue = count;
            const settings = this.liveSettings();
            const revlog = this.liveRevlog();
            const plans = this.liveExamPlans()?.plans ?? [];
            const activePlan = plans.find((p: any) => p.enabled && p.examDate);
            const today = todayDateStr ?? todayKey();
            const todayStat = revlog?.days?.[today];
            const descriptor = computeBadgeDescriptor({
                reviewEnabled: !!settings?.modules?.review,
                count,
                activeExamPlan: activePlan,
                dailyReviewTarget: settings?.dailyReviewTarget ?? 0,
                doneToday: (todayStat?.new ?? 0) + (todayStat?.review ?? 0),
                i18n: this.host.i18n,
            });
            this.renderBadge(descriptor, activePlan, topBar);
            if (count !== prevDue) {
                this.host.onDueCountChanged?.(count);
            }
        }).catch((e) => {
            lvLog("warn", "refreshDueBadge failed: " + (e instanceof Error ? e.message : String(e)));
        });
    }

    public renderBadge(desc: ReturnType<typeof computeBadgeDescriptor>, _plan?: ExamPlan, topBar?: HTMLElement | null) {
        const bar = topBar ?? this.ensureTopBarElement();
        if (!bar) return;
        // 去除顶栏刺眼的红底数字小球，保持顶栏清爽干净
        const badge = bar.querySelector<HTMLElement>(".lv-badge");
        if (badge) {
            badge.remove();
        }

        // 将到期卡数与状态优雅呈现在顶栏图标原生悬浮提示中（带严格属性变更防抖，避免无意义的 DOM mutation）
        const baseTitle = this.host.i18n.topbarTitle || "小驴闪卡";
        const targetTitle = (desc.visible && desc.title) ? `${baseTitle} (${desc.title})` : baseTitle;
        const targetAria = (desc.visible && desc.title) ? `${baseTitle}，${desc.title}` : baseTitle;

        if (bar.getAttribute("title") !== targetTitle) {
            bar.setAttribute("title", targetTitle);
        }
        if (bar.getAttribute("aria-label") !== targetAria) {
            bar.setAttribute("aria-label", targetAria);
        }
    }
}
