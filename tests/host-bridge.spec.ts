import { describe, it, expect, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { createHostBridge, HostBridge } from "../src/api/host-bridge";
import { createPluginContext } from "../src/core/plugin-context";
import { defaultSettings } from "../src/core/settings";
import LvCardsPlugin from "../src/index";

describe("S1: HostBridge 与 IPluginContext 窄契约测试", () => {
    describe("HostBridge 基础能力与生命周期", () => {
        it("默认实例化具备标准插件名称与零计数器", () => {
            const bridge = createHostBridge();
            expect(bridge).toBeInstanceOf(HostBridge);
            expect(bridge.pluginName).toBe("siyuan-lv-cards");
            expect(bridge.getAllTabs()).toEqual([]);
            expect(bridge.getActiveTab()).toBeNull();
            expect(bridge.callCounts.getAllTabs).toBe(1);
            expect(bridge.callCounts.getActiveTab).toBe(1);
        });

        it("parseDocPath 精准提取文档标题与原始路径", () => {
            const bridge = createHostBridge();
            expect(bridge.parseDocPath("/01-知识库/研发/小驴闪卡设计")).toEqual({
                title: "小驴闪卡设计",
                path: "/01-知识库/研发/小驴闪卡设计",
            });
            expect(bridge.parseDocPath("单个标题")).toEqual({
                title: "单个标题",
                path: "单个标题",
            });
            expect(bridge.parseDocPath("")).toEqual({
                title: "",
                path: "",
            });
            expect(bridge.parseDocPath(null)).toEqual({
                title: "",
                path: "",
            });
            expect(bridge.parseDocPath(undefined)).toEqual({
                title: "",
                path: "",
            });
        });

        it("resolveTargetHPath 区分资产中枢与根路径", () => {
            const bridge = createHostBridge();
            expect(bridge.resolveTargetHPath("复习计划", true)).toBe("/07-小驴闪卡/复习计划");
            expect(bridge.resolveTargetHPath("复习计划", false)).toBe("/复习计划");
            expect(bridge.resolveTargetHPath("  带空格标题  ", true)).toBe("/07-小驴闪卡/带空格标题");
        });

        it("选区提取 getSelectionInfo 与 getSelectionText 具备无异常降级容错", () => {
            const bridge = createHostBridge();
            const info = bridge.getSelectionInfo();
            expect(info).toHaveProperty("text");
            expect(info).toHaveProperty("blockId");
            const text = bridge.getSelectionText();
            expect(typeof text).toBe("string");
        });

        it("withDocLock 成功转发并记录调用计数", async () => {
            let executed = false;
            const bridge = createHostBridge({
                withDocLock: async (docId, action) => {
                    executed = true;
                    return await action();
                },
            });

            const res = await bridge.withDocLock("doc-123", async () => "result-ok");
            expect(res).toBe("result-ok");
            expect(executed).toBe(true);
            expect(bridge.callCounts.withDocLock).toBe(1);
        });

        it("showNotice 委托给自定义处理器并杜绝递归", () => {
            let noticeMsg = "";
            let callDepth = 0;
            const bridge = createHostBridge({
                showNotice: (msg) => {
                    callDepth++;
                    if (callDepth > 1) {
                        throw new Error("检测到递归调用！");
                    }
                    noticeMsg = msg;
                },
            });

            bridge.showNotice("测试提示消息", 3000, "info");
            expect(noticeMsg).toBe("测试提示消息");
            expect(bridge.callCounts.showNotice).toBe(1);
        });

        it("fetchKernelJson 对非法 endpoint 进行前置校验，对合法路径正常转发", async () => {
            const bridge = createHostBridge({
                fetchKernelJson: async (endpoint, payload) => {
                    return { code: 0, data: { endpoint, payload } };
                },
            });

            const res = await bridge.fetchKernelJson("/api/query/sql", { stmt: "SELECT 1" });
            expect(res.code).toBe(0);
            expect(res.data.endpoint).toBe("/api/query/sql");

            // 缺省桥接对非法路径抛错
            const fallbackBridge = createHostBridge();
            await expect(fallbackBridge.fetchKernelJson("http://evil.com/api")).rejects.toThrow("Invalid kernel endpoint");
        });

        it("生态事件 subscribeEcosystemEvent 与 emitEcosystemEvent 可靠通信", () => {
            let received: any = null;
            const bridge = createHostBridge();
            const unsub = bridge.subscribeEcosystemEvent("lv-test-event", (detail) => {
                received = detail;
            });

            bridge.emitEcosystemEvent("lv-test-event", { value: 42 });
            expect(received).toEqual({ value: 42 });
            unsub();
        });
    });

    describe("IPluginContext 窄契约隔离", () => {
        it("正确暴露窄契约属性与方法，且具备只读与状态解耦", async () => {
            let isUnloading = false;
            let savedSettings = false;
            const settings = defaultSettings();
            const mockStorage = {
                loadData: vi.fn(),
                saveData: vi.fn(),
                ensureTier2Loaded: vi.fn(),
                dumpData: vi.fn(),
                restoreData: vi.fn(),
                flush: vi.fn(),
                isTier2Ready: true,
            };

            const bridge = createHostBridge({ pluginName: "siyuan-lv-cards" });

            const ctx = createPluginContext({
                name: "siyuan-lv-cards",
                displayName: "小驴闪卡",
                i18n: { title: "闪卡" },
                hostBridge: bridge,
                storage: mockStorage,
                eventBus: {},
                getIsUnloading: () => isUnloading,
                getSettings: () => settings,
                saveSettingsNow: async () => { savedSettings = true; },
            });

            expect(ctx.name).toBe("siyuan-lv-cards");
            expect(ctx.displayName).toBe("小驴闪卡");
            expect(ctx.i18n.title).toBe("闪卡");
            expect(ctx.isUnloading).toBe(false);
            isUnloading = true;
            expect(ctx.isUnloading).toBe(true);

            expect(ctx.getSettings()).toBe(settings);
            await ctx.saveSettingsNow();
            expect(savedSettings).toBe(true);
        });
    });

    describe("生产主入口 LvCardsPlugin 直调收口至 hostBridge 验证", () => {
        it("showNotice 经由 hostBridge 发送并递增计数", () => {
            const plugin = new LvCardsPlugin({
                app: {} as any,
                id: "siyuan-lv-cards",
                name: "siyuan-lv-cards",
                i18n: { storageWriteFail: "写入失败" },
            } as any);

            const initialCount = plugin.hostBridge.callCounts.showNotice;
            plugin.showNotice("测试通知");
            expect(plugin.hostBridge.callCounts.showNotice).toBe(initialCount + 1);
        });

        it("openSiYuanTarget 经由 hostBridge.openTab 路由", () => {
            const plugin = new LvCardsPlugin({
                app: {} as any,
                id: "siyuan-lv-cards",
                name: "siyuan-lv-cards",
                i18n: {},
            } as any);

            const initialOpenTab = plugin.hostBridge.callCounts.openTab;
            plugin.openSiYuanTarget("block-target-123");
            expect(plugin.hostBridge.callCounts.openTab).toBe(initialOpenTab + 1);
        });

        it("openTabOf 经由 hostBridge.getAllTabs 与 openTab 路由", () => {
            const plugin = new LvCardsPlugin({
                app: {} as any,
                id: "siyuan-lv-cards",
                name: "siyuan-lv-cards",
            } as any);
            plugin.i18n = { menuDashboard: "闪卡中心", menuReview: "复习" };

            const initialGetAll = plugin.hostBridge.callCounts.getAllTabs;
            const initialOpenTab = plugin.hostBridge.callCounts.openTab;
            plugin.openTabOf("dashboard");
            expect(plugin.hostBridge.callCounts.getAllTabs).toBe(initialGetAll + 1);
            expect(plugin.hostBridge.callCounts.openTab).toBe(initialOpenTab + 1);
        });

        it("负向守门断言：src/index.ts 绝无直接 import showMessage 或直调 showMessage 旁路", () => {
            const indexPath = path.resolve(__dirname, "../src/index.ts");
            const indexSource = fs.readFileSync(indexPath, "utf8");

            // 1. 断言 index.ts 绝无 import showMessage
            expect(indexSource).not.toMatch(/import\s+[^;]*\bshowMessage\b[^;]*from/);

            // 2. 断言 index.ts 中绝无直接 showMessage(...) 函数调用
            const directCalls = indexSource.match(/(?<![\w.$])showMessage\s*\(/g);
            expect(directCalls, `检测到残留的直接 showMessage(...) 调用:\n${directCalls?.join("\n")}`).toBeNull();
        });

        it("主类各类业务通知动作均经由 hostBridge.showNotice 路由并精确递增计数", () => {
            const plugin = new LvCardsPlugin({
                app: {} as any,
                id: "siyuan-lv-cards",
                name: "siyuan-lv-cards",
            } as any);
            plugin.i18n = {
                storageWriteFail: "存储故障",
                presentationPrivacyTipActive: "私密已开启",
                presentationPrivacyTipExited: "私密已退出",
            };

            const startCount = plugin.hostBridge.callCounts.showNotice;

            // 动作 1：快速业务动作通知
            plugin.handleQuickAction("曲线");
            expect(plugin.hostBridge.callCounts.showNotice).toBe(startCount + 1);

            // 动作 2：私密演示模式切换通知
            plugin.togglePresentationPrivacy();
            expect(plugin.hostBridge.callCounts.showNotice).toBe(startCount + 2);

            // 动作 3：通用业务提示通知
            plugin.showNotice("操作成功");
            expect(plugin.hostBridge.callCounts.showNotice).toBe(startCount + 3);
        });
    });
});
