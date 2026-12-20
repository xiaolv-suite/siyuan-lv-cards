import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { TopbarController, type TopbarHost } from "@/bootstrap/topbar-controller";

const indexScss = readFileSync(resolve(import.meta.dirname, "../src/index.scss"), "utf8");
const indexTs = readFileSync(resolve(import.meta.dirname, "../src/index.ts"), "utf8");
const noticeKitSource = readFileSync(resolve(import.meta.dirname, "../src/libs/lv-notice-kit.ts"), "utf8");

describe("顶栏直达复习入口显隐（P2-2 回归）", () => {
    let liveSettings: { topbarDirectReview: boolean; modules: { review: boolean }; dailyReviewTarget: number };
    let pinnedCalls: boolean[];
    let addedTopBars: number;
    let openedTabs: string[];
    let lastCallback: (() => void) | null;
    let host: TopbarHost;

    beforeEach(() => {
        liveSettings = { topbarDirectReview: false, modules: { review: true }, dailyReviewTarget: 20 };
        pinnedCalls = [];
        addedTopBars = 0;
        openedTabs = [];
        lastCallback = null;
        host = {
            i18n: { topbarTitle: "小驴闪卡" },
            settings: liveSettings,
            revlog: { days: {} },
            examPlans: { plans: [] },
            getSettings: () => liveSettings,
            addIcons: () => {},
            addTopBar: (opts) => {
                addedTopBars += 1;
                lastCallback = opts.callback;
                const el = document.createElement("div");
                el.id = opts.id;
                el.className = "toolbar__item";
                document.body.appendChild(el);
                return el;
            },
            removeTopBar: (id) => document.getElementById(id)?.remove(),
            openTabOf: (tab) => openedTabs.push(tab),
            openReviewTab: () => openedTabs.push("lv-cards-review"),
            hasDueCards: () => true,
            showTopbarMenu: () => {},
            setTopbarEntryPinned: (pinned) => pinnedCalls.push(pinned),
        };
    });

    afterEach(() => {
        document.body.innerHTML = "";
    });

    it("开关开启：topbar item 存在、非 display:none、带 data-lv-pinned，并通知罗盘钉住", () => {
        liveSettings.topbarDirectReview = true;
        const ctrl = new TopbarController(host, "<svg></svg>");

        ctrl.applyTopbarVisibility(true);

        const el = ctrl.getElement();
        expect(el).toBeTruthy();
        expect(el?.isConnected).toBe(true);
        expect(el?.hasAttribute("data-lv-pinned")).toBe(true);
        expect(el?.getAttribute("data-lv-pinned")).toBe("true");
        expect(el?.style.display).not.toBe("none");
        expect(pinnedCalls).toEqual([true]);
        expect(addedTopBars).toBe(1);
        // 角标刷新等自愈调用不会把已钉住的入口再次藏掉
        ctrl.ensureTopBarElement();
        expect(el?.style.display).not.toBe("none");
        expect(el?.getAttribute("data-lv-pinned")).toBe("true");
    });

    it("开关关闭：已有 topbar item 被隐藏且不占位，并通知罗盘收回", () => {
        const ctrl = new TopbarController(host, "<svg></svg>");
        const el = ctrl.ensureTopBarElement();
        expect(el).toBeTruthy();

        ctrl.applyTopbarVisibility(true);

        expect(el?.style.display).toBe("none");
        expect(el?.hasAttribute("data-lv-pinned")).toBe(false);
        expect(pinnedCalls).toEqual([false]);
        // 关闭后再次刷新角标不会把入口重新显示出来
        ctrl.ensureTopBarElement();
        expect(el?.style.display).toBe("none");
    });

    it("关闭且尚未挂载：不主动创建顶栏节点（不占位）", () => {
        const ctrl = new TopbarController(host, "<svg></svg>");

        ctrl.applyTopbarVisibility(true);

        expect(addedTopBars).toBe(0);
        expect(ctrl.getElement()).toBeNull();
        expect(pinnedCalls).toEqual([false]);
    });

    it("运行中切换开关：无需重建控制器即可出现/隐藏", () => {
        liveSettings.topbarDirectReview = false;
        const ctrl = new TopbarController(host, "<svg></svg>");
        const el = ctrl.ensureTopBarElement();
        ctrl.applyTopbarVisibility(true);
        expect(el?.style.display).toBe("none");

        liveSettings.topbarDirectReview = true;
        ctrl.applyTopbarVisibility();
        expect(el?.style.display).not.toBe("none");
        expect(el?.getAttribute("data-lv-pinned")).toBe("true");

        liveSettings.topbarDirectReview = false;
        ctrl.applyTopbarVisibility();
        expect(el?.style.display).toBe("none");
        expect(el?.hasAttribute("data-lv-pinned")).toBe(false);
        expect(pinnedCalls).toEqual([false, true, false]);
    });

    it("开关开启且有到期卡：点击顶栏直达复习（行为不变）", () => {
        liveSettings.topbarDirectReview = true;
        const ctrl = new TopbarController(host, "<svg></svg>");
        ctrl.applyTopbarVisibility(true);
        expect(lastCallback).toBeTypeOf("function");

        lastCallback!();
        expect(openedTabs).toEqual(["lv-cards-review"]);
    });

    it("移动端不创建/不钉住桌面顶栏入口（不强行挤占）", () => {
        liveSettings.topbarDirectReview = true;
        const mobileTopBar = document.createElement("div");
        mobileTopBar.id = "mobileTopBar";
        document.body.appendChild(mobileTopBar);
        const ctrl = new TopbarController(host, "<svg></svg>");

        ctrl.applyTopbarVisibility(true);

        expect(addedTopBars).toBe(0);
        expect(pinnedCalls).toEqual([]);
        expect(ctrl.getElement()).toBeNull();
    });

    it("样式契约：顶栏收敛由共享 lv-notice-kit 精确白名单接管，闪卡本地不保留宽选择器", () => {
        // KIT-01：移除了闪卡本地宽 [id^="plugin_siyuan-"]/[id*="lv-cards"] 规则，
        // 统一由 lv-notice-kit 注入 #lv-topbar-convergence-style（8 插件精确 id + managed 标记 + toolbar 作用域）。
        expect(indexScss).not.toContain('[id^="plugin_siyuan-"]');
        expect(indexScss).not.toContain('[id*="lv-cards"]');
        expect(noticeKitSource).toContain("lv-topbar-convergence-style");
        expect(noticeKitSource).toContain("data-lv-convergence-managed");
        expect(noticeKitSource).toContain("data-lv-topbar-converging");
        expect(noticeKitSource).toContain("LV_ECOSYSTEM_PLUGIN_IDS");
        expect(noticeKitSource).toContain("data-lv-pinned");
        expect(noticeKitSource).not.toContain('id*="home"');
    });

    it("启动与保存设置都会同步入口显隐（接线回归）", () => {
        const layoutReady = indexTs.slice(indexTs.indexOf("public onLayoutReady"), indexTs.indexOf("private paintFirstBadgeAfterV2Probe"));
        expect(layoutReady).toContain("applyTopbarVisibility(true)");
        const saveSettings = indexTs.slice(indexTs.indexOf("public async saveSettingsNow"), indexTs.indexOf("public saveSettingsSoon"));
        expect(saveSettings).toContain("applyTopbarVisibility()");
        expect(indexTs).toContain("setTopbarEntryPinned");
        expect(indexTs).toContain('lvLaunchpad.setPluginState("siyuan-lv-cards", target)');
    });
});
