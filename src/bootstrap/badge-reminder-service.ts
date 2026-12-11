/**
 * 角标刷新与周期提醒调度器（Badge & Reminder Service）
 * 统管每分钟心跳驱动的角标对齐、每日复习提醒、积压预警与备考节点提醒。
 */

import { lvTicker, notifyDailyReviewReminder, lvNotify, type CardNoticeOptions } from "@/libs/notice";

type Wave1bCardOptions = CardNoticeOptions & { allowMute?: boolean; startupDigest?: boolean };
import { localDate } from "@/core/revlog";
import { cachedDueCount } from "@/api/due-shared";
import {
    isWithinQuietHours,
    decideBacklogWarning,
    decideExamMilestoneReminder,
    shouldTriggerDailyReminder,
} from "@/core/badge-reminder";
import { TAB_DASHBOARD, TAB_REVIEW } from "@/bootstrap/tab-registrars";
import { presentationShouldSuppressNotification } from "@/core/presentation-privacy";

const todayDate = () => localDate(Date.now());

/** 积压阈值：与设置项一致（1-90 天），非法值回 3 天；避免把 0/NaN 当成「天天提醒」或「永不提醒」 */
function normalizeBacklogDays(value: unknown): number {
    const n = typeof value === "number" ? value : Number(value);
    if (!Number.isFinite(n)) return 3;
    return Math.min(90, Math.max(1, Math.round(n)));
}

export class BadgeReminderService {
    private readonly plugin: any;
    private _reminderShownFor = "";
    private backlogWarnedFor = "";
    private examNotifiedFor = "";

    constructor(plugin: any) {
        this.plugin = plugin;
    }

    public get reminderShownFor(): string {
        try {
            return (typeof localStorage !== "undefined" ? localStorage.getItem("lv_cards_reminder_shown_date") : null) || this._reminderShownFor;
        } catch {
            return this._reminderShownFor;
        }
    }

    public set reminderShownFor(val: string) {
        this._reminderShownFor = val;
        try {
            if (typeof localStorage !== "undefined") {
                if (val) localStorage.setItem("lv_cards_reminder_shown_date", val);
                else localStorage.removeItem("lv_cards_reminder_shown_date");
            }
        } catch {}
    }

    public inQuietHours(): boolean {
        return isWithinQuietHours(this.plugin.settings.quietStart, this.plugin.settings.quietEnd);
    }

    public setupBadgeTimer(): void {
        if (this.plugin.badgeTimerUnsub) {
            this.plugin.badgeTimerUnsub();
            this.plugin.badgeTimerUnsub = null;
        }
        if (this.plugin.badgeTimer) {
            clearInterval(this.plugin.badgeTimer);
            this.plugin.badgeTimer = null;
        }
        const sec = this.plugin.settings.badgeRefreshSec;
        if (!sec || sec < 5) return;

        this.plugin.badgeTimerUnsub = lvTicker.onMinute("siyuan-lv-cards", () => {
            this.plugin.refreshDueBadge();
            this.checkDailyReminder();
            this.checkBacklogWarn();
            this.checkExamMilestones();
        });
    }

    public checkBacklogWarn(): void {
        const entries = this.plugin.revlog?.entries;
        if (!Array.isArray(entries) || entries.length === 0) return;
        let lastValidTs = 0;
        for (let i = entries.length - 1; i >= 0; i--) {
            const ts = Number(entries[i]?.ts);
            if (Number.isFinite(ts) && ts > 0) {
                lastValidTs = ts;
                break;
            }
        }
        if (lastValidTs <= 0) return;

        const decision = decideBacklogWarning({
            reminderEnabled: this.plugin.settings.reminderEnabled,
            lastDue: this.plugin.lastDue,
            inQuiet: this.inQuietHours(),
            lastRevlogTs: lastValidTs,
            today: todayDate(),
            alreadyWarnedToday: this.backlogWarnedFor === todayDate(),
        });
        // backlogDays 过去是假开关：判定函数把阈值硬编码成 3 天，设置页填 7 天也仍按 3 天弹。
        // 这里用判定函数返回的 days（任一前置条件不满足时为 0）与用户阈值比较，阈值即用户所见。
        const threshold = normalizeBacklogDays(this.plugin.settings.backlogDays);
        if (decision.days > 0 && decision.days >= threshold) {
            this.backlogWarnedFor = todayDate();
            // 自动旁路提醒：演示私密模式下收敛（投屏/录屏时不把学习节奏弹到屏幕上）
            if (!presentationShouldSuppressNotification()) {
                this.plugin.showNotice(this.plugin.i18n.backlogWarn.replace("${n}", String(decision.days)), 4000, "info");
            }
        }
    }

    public checkExamMilestones(): void {
        const decision = decideExamMilestoneReminder({
            examEnabled: Boolean(this.plugin.settings.modules.exam && (this.plugin.settings.examEnabled || this.plugin.examPlans.plans.some((p: any) => p.enabled))),
            reminderEnabled: this.plugin.settings.reminderEnabled,
            inQuiet: this.inQuietHours(),
            plans: this.plugin.examPlans.plans,
            today: todayDate(),
            lastNotifiedKey: this.examNotifiedFor,
        });
        if (decision.shouldNotify && decision.plan && decision.daysLeft !== undefined && decision.key) {
            this.examNotifiedFor = decision.key;
            const milestoneOpts: Wave1bCardOptions = {
                source: "小驴闪卡",
                category: "exam-milestone",
                title: this.plugin.i18n.examNotifTitle || "备考倒计时提醒",
                message: this.plugin.i18n.examNotifBody.replace("${name}", decision.plan.name).replace("${n}", String(decision.daysLeft)),
                level: "warn",
                duration: 10000,
                allowMute: true,
                startupDigest: true,
                actions: [
                    {
                        label: "查看看板",
                        primary: true,
                        onClick: () => this.plugin.openTabOf(TAB_DASHBOARD),
                    },
                ],
            };
            lvNotify.card(milestoneOpts);
        }
    }

    public checkDailyReminder(): void {
        if (this.inQuietHours()) return;
        if (
            lvNotify.isMutedToday("daily-review-reminder")
            || lvNotify.isCategoryMuted?.("daily-review-reminder")
            || lvNotify.isCategorySnoozed?.("daily-review-reminder")
        ) {
            return;
        }
        const today = todayDate();
        if (!shouldTriggerDailyReminder({
            reminderEnabled: this.plugin.settings.reminderEnabled,
            reminderTime: this.plugin.settings.reminderTime,
            alreadyShownToday: this.reminderShownFor === today,
        })) return;

        const v2State = this.plugin?.flashcardV2?.state ?? null;
        cachedDueCount(v2State).then(count => {
            if (count <= 0) {
                this.reminderShownFor = today;
                return;
            }
            notifyDailyReviewReminder({
                count,
                title: this.plugin.i18n.topbarTitle || "今日复习提醒",
                message: this.plugin.i18n.badgeDue.replace("${n}", String(count)),
                onStartReview: () => this.plugin.openTabOf(TAB_REVIEW),
            });
            this.reminderShownFor = today;
        }).catch(() => {});
    }
}

export function createBadgeReminderService(plugin: any): BadgeReminderService {
    return new BadgeReminderService(plugin);
}
