/**
 * WO-05 ⑤：TopbarController 活引用与直达复习。
 *
 * 真实事故：插件在启动 Tier1 加载、设置保存回滚、撤销等时机整体替换 `plugin.settings` /
 * `plugin.revlog` / `plugin.examPlans`。控制器若只捕获构造时的初始对象，
 * `doneToday` 恒 0、`activePlan` 恒 undefined、`topbarDirectReview` 永远读不到用户选择。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const cachedDueCountMock = vi.fn(async () => 7);
vi.mock("@/api/due-shared", () => ({
    cachedDueCount: (...args: any[]) => cachedDueCountMock(...args),
}));

import { TopbarController, type TopbarHost } from "@/bootstrap/topbar-controller";

describe("TopbarController 活引用注入（WO-05 ⑤）", () => {
    let liveSettings: any;
    let liveRevlog: any;
    let livePlans: any;
    let openedTabs: string[];
    let lastCallback: (() => void) | null;
    let bar: HTMLDivElement | null;

    function makeHost(overrides: Partial<TopbarHost> = {}): TopbarHost {
        return {
            i18n: { topbarTitle: "小驴闪卡" },
            // 构造时旧快照：一旦控制器只认它，下面所有断言都会失败
            settings: { topbarDirectReview: false, modules: { review: false }, dailyReviewTarget: 0 },
            revlog: { days: {} },
            examPlans: { plans: [] },
            getSettings: () => liveSettings,
            getRevlog: () => liveRevlog,
            getExamPlans: () => livePlans,
            addIcons: () => {},
            addTopBar: (opts) => {
                lastCallback = opts.callback;
                const el = document.createElement("div");
                el.id = opts.id;
                document.body.appendChild(el);
                bar = el;
                return el;
            },
            removeTopBar: () => {},
            openTabOf: (tab: string) => openedTabs.push(tab),
            openReviewTab: () => openedTabs.push("lv-cards-review"),
            hasDueCards: () => true,
            showTopbarMenu: () => {},
            ...overrides,
        };
    }

    beforeEach(() => {
        cachedDueCountMock.mockReset();
        cachedDueCountMock.mockResolvedValue(7);
        openedTabs = [];
        lastCallback = null;
        bar = null;
        liveSettings = { topbarDirectReview: false, modules: { review: true }, dailyReviewTarget: 200 };
        liveRevlog = { days: {} };
        livePlans = { plans: [] };
    });

    afterEach(() => {
        document.body.innerHTML = "";
    });

    it("替换后的 examPlans/revlog 立即生效（activePlan 不再恒 undefined）", async () => {
        const examDate = new Date(Date.now() + 10 * 86_400_000).toISOString().slice(0, 10);
        livePlans = { plans: [{ id: "p1", name: "期末冲刺", examDate, enabled: true }] };
        const ctrl = new TopbarController(makeHost(), "<svg></svg>");
        const el = ctrl.ensureTopBarElement()!;
        ctrl.refreshDueBadge();
        await vi.waitFor(() => expect(cachedDueCountMock).toHaveBeenCalled());
        // 构造时的初始 examPlans 是空数组：只认它的话标题永远是「7 张待复习」，不会出现备考倒计时
        await vi.waitFor(() => {
            expect(el.getAttribute("title") ?? "").toContain("期末冲刺");
        });
        // 只断言「计划名 + 剩余天数」已渲染；不写死 10，避免 UTC/本地日期边界造成 9/10 抖动
        expect(el.getAttribute("title")).toMatch(/期末冲刺 · \d+ 天/);
    });

    it("topbarDirectReview 开启且有到期卡 → 直达复习页", () => {
        liveSettings = { ...liveSettings, topbarDirectReview: true };
        const ctrl = new TopbarController(makeHost(), "<svg></svg>");
        ctrl.ensureTopBarElement();
        expect(lastCallback).toBeTypeOf("function");
        lastCallback!();
        expect(openedTabs).toEqual(["lv-cards-review"]);
    });

    it("开关关闭时点击顶栏回到闪卡主页", () => {
        liveSettings = { ...liveSettings, topbarDirectReview: false };
        const ctrl = new TopbarController(makeHost(), "<svg></svg>");
        ctrl.ensureTopBarElement();
        lastCallback!();
        expect(openedTabs).toEqual(["lv-cards-dashboard"]);
    });

    it("开关在运行中被用户打开后无需重建控制器即生效", () => {
        const ctrl = new TopbarController(makeHost(), "<svg></svg>");
        ctrl.ensureTopBarElement();
        liveSettings = { ...liveSettings, topbarDirectReview: true };
        lastCallback!();
        expect(openedTabs).toEqual(["lv-cards-review"]);
        void bar;
    });
});
