/**
 * WO-11（中央分流）：复习引擎的单一分流点。
 *
 * 所有「打开复习」的入口——`openReviewTab` / `openReviewScope` / `openReviewWithEntry`、
 * 顶栏直达、命令面板、生态桥——最终都落到 `LvCardsPlugin.openTabOf(TAB_REVIEW, …)`。
 * 本测试钉住这一处：
 *  1. native 形态命中原生复习（全部范围 / 单卡组，含突击→practice）；
 *  2. 原生面板打不开时回退插件并提示，绝不假装成功；
 *  3. plugin 形态行为完全不变；
 *  4. 无法无损映射到原生语义的范围（笔记本/单卡/带入口上下文）留在工作台并说明原因；
 *  5. 移动端沿用既有全屏复习弹窗形态。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
    openNativeV2ReviewTab: vi.fn(),
    listDecksDualTrack: vi.fn(),
}));

vi.mock("@/api/v2-adapter", async () => {
    const actual = await vi.importActual<typeof import("@/api/v2-adapter")>("@/api/v2-adapter");
    return {
        ...actual,
        openNativeV2ReviewTab: (...args: unknown[]) => mocks.openNativeV2ReviewTab(...args),
        listDecksDualTrack: (...args: unknown[]) => mocks.listDecksDualTrack(...args),
    };
});

import LvCardsPlugin, { resolveReviewEngineLaunch } from "@/index";
import { TAB_REVIEW } from "@/bootstrap/tab-constants";
import { defaultSettings } from "@/core/settings";

describe("WO-11 中央分流：resolveReviewEngineLaunch（纯函数）", () => {
    it("plugin / 脏值一律走插件工作台（默认行为不变）", () => {
        for (const engine of ["plugin", "PLUGIN", "", null, undefined, 1, true, { mode: "native" }]) {
            expect(resolveReviewEngineLaunch(engine, {})).toEqual({ kind: "plugin", reason: "engine-plugin" });
            expect(resolveReviewEngineLaunch(engine, { scope: "deck:d1" })).toEqual({ kind: "plugin", reason: "engine-plugin" });
        }
    });

    it("native：全部范围与单卡组映射到原生复习（含突击→practice）", () => {
        expect(resolveReviewEngineLaunch("native")).toEqual({ kind: "native", reviewMode: "normal" });
        expect(resolveReviewEngineLaunch("native", { scope: "" })).toEqual({ kind: "native", reviewMode: "normal" });
        expect(resolveReviewEngineLaunch("native", { scope: "all" })).toEqual({ kind: "native", reviewMode: "normal" });
        expect(resolveReviewEngineLaunch("native", { scope: "deck:d1" })).toEqual({
            kind: "native",
            reviewSetIDs: ["d1"],
            reviewMode: "normal",
        });
        expect(resolveReviewEngineLaunch("native", { scope: "deck:d1", cram: true })).toEqual({
            kind: "native",
            reviewSetIDs: ["d1"],
            reviewMode: "practice",
        });
        expect(resolveReviewEngineLaunch("native", { cram: true })).toEqual({ kind: "native", reviewMode: "practice" });
        // 去掉首尾空白仍然识别
        expect(resolveReviewEngineLaunch("native", { scope: " deck:d2 " })).toEqual({
            kind: "native",
            reviewSetIDs: ["d2"],
            reviewMode: "normal",
        });
    });

    it("native：笔记本 / 单卡 / 空卡组 / 带入口上下文都不硬送原生（避免静默变全库复习）", () => {
        expect(resolveReviewEngineLaunch("native", { scope: "notebook:nb1" })).toEqual({ kind: "plugin", reason: "unsupported-scope" });
        expect(resolveReviewEngineLaunch("native", { scope: "card:20260101120000-aaaaaaa" })).toEqual({ kind: "plugin", reason: "unsupported-scope" });
        expect(resolveReviewEngineLaunch("native", { scope: "deck:" })).toEqual({ kind: "plugin", reason: "unsupported-scope" });
        expect(resolveReviewEngineLaunch("native", { scope: "weird" })).toEqual({ kind: "plugin", reason: "unsupported-scope" });
        expect(
            resolveReviewEngineLaunch("native", { scope: "all", entry: { entryKind: "report", sourceID: "x", returnPoint: "hub:exam" } }),
        ).toEqual({ kind: "plugin", reason: "entry-context" });
    });

    it("native：移动端沿用插件全屏复习弹窗", () => {
        expect(resolveReviewEngineLaunch("native", { scope: "deck:d1" }, { isMobile: true })).toEqual({ kind: "plugin", reason: "mobile" });
    });
});

describe("WO-11 中央分流：openTabOf 是唯一分流点（真实 LvCardsPlugin）", () => {
    let plugin: LvCardsPlugin;
    let hostOpenTab: ReturnType<typeof vi.spyOn>;
    let notice: ReturnType<typeof vi.spyOn>;

    function mountPlugin(engine: string) {
        plugin = new LvCardsPlugin({ app: {}, id: "siyuan-lv-cards", name: "siyuan-lv-cards", i18n: {} } as any);
        plugin.i18n = { ...(plugin.i18n ?? {}), menuReview: "复习", menuDashboard: "闪卡中心" } as any;
        plugin.settings = { ...defaultSettings(), reviewEngine: engine } as any;
        (plugin as any).ensureTier2Loaded = vi.fn(async () => undefined);
        plugin.isMobileHost = () => false;
        // 默认：全局 all 一眼就出卡（真实实现是 1.6s 的 DOM 观察，单测里直接给定结果）
        (plugin as any).watchNativeOpenOutcome = async () => "ready";
        hostOpenTab = vi.spyOn(plugin.hostBridge, "openTab");
        notice = vi.spyOn(plugin, "showNotice");
        return plugin;
    }

    beforeEach(() => {
        mocks.openNativeV2ReviewTab.mockReset().mockReturnValue(true);
        mocks.listDecksDualTrack.mockReset().mockResolvedValue([{ id: "set-a" }, { id: "set-b" }, { id: "set-a" }]);
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it("native + 全部范围：openReviewTab 打开原生面板，不再创建插件复习页", async () => {
        mountPlugin("native");
        plugin.openReviewTab({ scope: "all" });
        await vi.waitFor(() => expect(mocks.openNativeV2ReviewTab).toHaveBeenCalledTimes(1), { timeout: 3000 });
        // 默认（预设可解析）走全局 all；并集只在全局不可用时兜底
        expect(mocks.openNativeV2ReviewTab.mock.calls[0][0]).toEqual({ reviewMode: "normal" });
        expect(hostOpenTab).not.toHaveBeenCalled();
    });

    it("native + 卡组范围（openReviewScope）：原生面板带 reviewSetIDs", () => {
        mountPlugin("native");
        plugin.openReviewScope("deck", "deck-42");
        expect(mocks.openNativeV2ReviewTab).toHaveBeenCalledTimes(1);
        expect(mocks.openNativeV2ReviewTab.mock.calls[0][0]).toEqual({ reviewSetIDs: ["deck-42"], reviewMode: "normal" });
        expect(hostOpenTab).not.toHaveBeenCalled();
    });

    it("native + 突击：原生 practice 模式（不写复习记录）", () => {
        mountPlugin("native");
        plugin.openReviewTab({ scope: "deck:d9", cram: true });
        expect(mocks.openNativeV2ReviewTab.mock.calls[0][0]).toEqual({ reviewSetIDs: ["d9"], reviewMode: "practice" });
    });

    it("原生面板打不开时回退插件复习页并提示，不假装成功", async () => {
        mountPlugin("native");
        mocks.openNativeV2ReviewTab.mockReturnValue(false);
        plugin.openReviewTab({ scope: "all" });
        await vi.waitFor(() => expect(hostOpenTab).toHaveBeenCalledTimes(1), { timeout: 3000 });
        expect((hostOpenTab.mock.calls[0][0] as any)?.custom?.id).toContain(TAB_REVIEW);
        expect(notice).toHaveBeenCalledTimes(1);
        expect(String((notice.mock.calls[0] as any[])[0])).toContain("回退");
    });

    it("plugin 形态：行为与改造前完全一致（不调用原生面板）", () => {
        mountPlugin("plugin");
        plugin.openReviewTab({ scope: "deck:d1" });
        expect(mocks.openNativeV2ReviewTab).not.toHaveBeenCalled();
        expect(hostOpenTab).toHaveBeenCalledTimes(1);
        expect(notice).not.toHaveBeenCalled();
    });

    it("native + 笔记本范围：留在工作台并说明原因（不静默变全库复习）", () => {
        mountPlugin("native");
        plugin.openTabOf(TAB_REVIEW, { scope: "notebook:nb1" });
        expect(mocks.openNativeV2ReviewTab).not.toHaveBeenCalled();
        expect(hostOpenTab).toHaveBeenCalledTimes(1);
        expect(String((notice.mock.calls[0] as any[])[0])).toContain("笔记本");
    });

    it("native + 入口上下文（要回跳到来源）：留在工作台复习页", () => {
        mountPlugin("native");
        plugin.openReviewWithEntry("all", false, { entryKind: "report", sourceID: "goal-1", returnPoint: "hub:exam" });
        expect(mocks.openNativeV2ReviewTab).not.toHaveBeenCalled();
        expect(hostOpenTab).toHaveBeenCalledTimes(1);
    });

    it("native + 移动端：仍用插件全屏复习弹窗（不改 390 交互）", () => {
        mountPlugin("native");
        plugin.isMobileHost = () => true;
        const mobileSpy = vi.spyOn(plugin.mobileDialogController, "openReviewMobileDialog").mockResolvedValue(undefined as any);
        plugin.openTabOf(TAB_REVIEW, { scope: "deck:d1" });
        expect(mocks.openNativeV2ReviewTab).not.toHaveBeenCalled();
        expect(mobileSpy).toHaveBeenCalledTimes(1);
    });

    it("顶栏/命令面板等直接 openTabOf(TAB_REVIEW) 的调用同样被分流", async () => {
        mountPlugin("native");
        plugin.openTabOf(TAB_REVIEW);
        await vi.waitFor(() => expect(mocks.openNativeV2ReviewTab).toHaveBeenCalled(), { timeout: 3000 });
        // 全局 all 先行（默认预预设可解析），不直接拼并集
        expect(mocks.openNativeV2ReviewTab.mock.calls[0][0]).toEqual({ reviewMode: "normal" });
        expect(hostOpenTab).not.toHaveBeenCalled();
    });

    it("全部范围：先走原生全局 all（语义最完整，不传复习集）", async () => {
        mountPlugin("native");
        plugin.openReviewTab({ scope: "all" });
        await vi.waitFor(() => expect(mocks.openNativeV2ReviewTab).toHaveBeenCalledTimes(1), { timeout: 3000 });
        expect(mocks.openNativeV2ReviewTab.mock.calls[0][0]).toEqual({ reviewMode: "normal" });
        expect(mocks.listDecksDualTrack).not.toHaveBeenCalled();
        expect(hostOpenTab).not.toHaveBeenCalled();
        expect(notice).not.toHaveBeenCalled();
    });

    it("全局 all 不可用（内核 scheduler preset 报错）时兜底走复习集并集（去重）", async () => {
        mountPlugin("native");
        (plugin as any).watchNativeOpenOutcome = async () => "failed";
        plugin.openReviewTab({ scope: "all" });
        await vi.waitFor(() => expect(mocks.listDecksDualTrack).toHaveBeenCalledTimes(1), { timeout: 3000 });
        await vi.waitFor(() => expect(mocks.openNativeV2ReviewTab).toHaveBeenCalledTimes(2), { timeout: 3000 });
        expect(mocks.openNativeV2ReviewTab.mock.calls[0][0]).toEqual({ reviewMode: "normal" });
        expect(mocks.openNativeV2ReviewTab.mock.calls[1][0]).toEqual({ reviewSetIDs: ["set-a", "set-b"], reviewMode: "normal" });
        expect(hostOpenTab).not.toHaveBeenCalled();
        expect(notice).not.toHaveBeenCalled();
    });

    it("记住「全局不可用」后不再重复开空白页签：第二次直接并集", async () => {
        mountPlugin("native");
        (plugin as any).watchNativeOpenOutcome = async () => "failed";
        plugin.openReviewTab({ scope: "all" });
        await vi.waitFor(() => expect(mocks.openNativeV2ReviewTab).toHaveBeenCalledTimes(2), { timeout: 3000 });
        plugin.openReviewTab({ scope: "all" });
        await vi.waitFor(() => expect(mocks.openNativeV2ReviewTab).toHaveBeenCalledTimes(3), { timeout: 3000 });
        expect(mocks.openNativeV2ReviewTab.mock.calls[2][0]).toEqual({ reviewSetIDs: ["set-a", "set-b"], reviewMode: "normal" });
    });

    it("全部范围 + 突击：全局失败时同样走并集，但用 practice（不写复习记录）", async () => {
        mountPlugin("native");
        (plugin as any).watchNativeOpenOutcome = async () => "failed";
        plugin.openReviewTab({ scope: "all", cram: true });
        await vi.waitFor(() => expect(mocks.openNativeV2ReviewTab).toHaveBeenCalledTimes(2), { timeout: 3000 });
        expect(mocks.openNativeV2ReviewTab.mock.calls[1][0]).toMatchObject({ reviewSetIDs: ["set-a", "set-b"], reviewMode: "practice" });
    });

    it("两条原生路径都不可用且没有复习集时：明确提示并留在工作台", async () => {
        mountPlugin("native");
        (plugin as any).watchNativeOpenOutcome = async () => "failed";
        mocks.listDecksDualTrack.mockResolvedValue([]);
        plugin.openReviewTab({ scope: "all" });
        await vi.waitFor(() => expect(hostOpenTab).toHaveBeenCalled(), { timeout: 3000 });
        expect(mocks.openNativeV2ReviewTab).toHaveBeenCalledTimes(1);
        expect(String((notice.mock.calls[0] as any[])[0])).toContain("复习集");
    });

    it("native 下连续开两次仍然都走原生（不粘住状态）", async () => {
        mountPlugin("native");
        plugin.openTabOf(TAB_REVIEW, { scope: "deck:d1" });
        plugin.openTabOf(TAB_REVIEW, { scope: "deck:d1" });
        expect(mocks.openNativeV2ReviewTab).toHaveBeenCalledTimes(2);
        expect(hostOpenTab).not.toHaveBeenCalled();
        expect(notice).not.toHaveBeenCalled();
    });
});
