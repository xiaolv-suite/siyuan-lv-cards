import { beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import LvCardsPlugin from "../src/index";
import {
    TIER1_STORE_KEYS,
    TIER2_STORE_KEYS,
    ALL_STORE_KEYS,
    SETTINGS_DATA,
    REVLOG_DATA,
    SUSPEND_TODAY_DATA,
    EXAM_PLANS_DATA,
    KNOWLEDGE_OBJECTS_DATA,
} from "../src/bootstrap/storage-keys";
import {
    readTier1PluginStores,
    readTier2PluginStores,
    applyTier1PluginStores,
    applyTier2PluginStores,
} from "../src/bootstrap/storage-loader";
import { startEditorQaService } from "../src/core/editor-qa-service";

describe("轨道 A 启动优化与存储分级（小驴闪卡）", () => {
    const rootDir = path.resolve(__dirname, "..");
    const indexSource = fs.readFileSync(path.join(rootDir, "src", "index.ts"), "utf-8");

    describe("一、静态与架构守门测试", () => {
        it("Tier 1 与 Tier 2 键名拆分严格符合 4 + 19 = 23 槽定义", () => {
            expect(TIER1_STORE_KEYS).toHaveLength(4);
            expect(TIER1_STORE_KEYS).toEqual([
                SETTINGS_DATA,
                REVLOG_DATA,
                SUSPEND_TODAY_DATA,
                EXAM_PLANS_DATA,
            ]);

            expect(TIER2_STORE_KEYS).toHaveLength(19);
            expect(ALL_STORE_KEYS).toHaveLength(23);
            expect(ALL_STORE_KEYS).toEqual([...TIER1_STORE_KEYS, ...TIER2_STORE_KEYS]);
            expect(LvCardsPlugin.TIER1_KEYS).toEqual(TIER1_STORE_KEYS);
            expect(LvCardsPlugin.TIER2_KEYS).toEqual(TIER2_STORE_KEYS);
            expect(LvCardsPlugin.STORE_KEYS).toEqual(ALL_STORE_KEYS);
        });

        it("onload 关键路径仅加载 Tier 1 并调度 Tier 2", () => {
            expect(indexSource).toMatch(/await this\.applyTier1Stores\(await this\.readTier1Stores\(\)\);/);
            expect(indexSource).toMatch(/this\.scheduleTier2Load\(\);/);
        });

        it("启动埋点涵盖 onload / tier1 / tier2 / layoutready 耗时测量", () => {
            expect(indexSource).toMatch(/safePerfMark\("siyuan-lv-cards-onload-start"\)/);
            expect(indexSource).toMatch(/safePerfMark\("siyuan-lv-cards-tier1-ready"\)/);
            expect(indexSource).toMatch(/safePerfMeasure\("siyuan-lv-cards-tier1-load", "siyuan-lv-cards-onload-start", "siyuan-lv-cards-tier1-ready"\)/);
            expect(indexSource).toMatch(/safePerfMark\("siyuan-lv-cards-onload-end"\)/);
            expect(indexSource).toMatch(/safePerfMeasure\("siyuan-lv-cards-onload", "siyuan-lv-cards-onload-start", "siyuan-lv-cards-onload-end"\)/);
            expect(indexSource).toMatch(/safePerfMark\("siyuan-lv-cards-layoutready-start"\)/);
            expect(indexSource).toMatch(/safePerfMark\("siyuan-lv-cards-layoutready-end"\)/);
            expect(indexSource).toMatch(/safePerfMeasure\("siyuan-lv-cards-layoutready", "siyuan-lv-cards-layoutready-start", "siyuan-lv-cards-layoutready-end"\)/);
            expect(indexSource).toMatch(/safePerfMeasure\("siyuan-lv-cards-startup-total", "siyuan-lv-cards-onload-start", "siyuan-lv-cards-layoutready-end"\)/);
            expect(indexSource).toMatch(/safePerfMark\("siyuan-lv-cards-tier2-start"\)/);
            expect(indexSource).toMatch(/safePerfMark\("siyuan-lv-cards-tier2-end"\)/);
            expect(indexSource).toMatch(/safePerfMeasure\("siyuan-lv-cards-tier2-load", "siyuan-lv-cards-tier2-start", "siyuan-lv-cards-tier2-end"\)/);
        });

        it("写入口均前置 await this.ensureTier2Loaded() 守卫", () => {
            const guardPatterns = [
                { name: "dumpData", pattern: /async dumpData\(\): Promise<Record<string, unknown>>\s*\{\s*await this\.ensureTier2Loaded\(\);/ },
                { name: "restoreData", pattern: /async restoreData\(data: Record<string, unknown>\): Promise<boolean>\s*\{\s*await this\.ensureTier2Loaded\(\);/ },
                { name: "saveKnowledgeObjects", pattern: /async saveKnowledgeObjects\(\)\s*\{\s*await this\.ensureTier2Loaded\(\);/ },
                { name: "saveCardRelations", pattern: /async saveCardRelations\(\)\s*\{\s*await this\.ensureTier2Loaded\(\);/ },
                { name: "tagErrorReason", pattern: /tagErrorReason\(cardID: string, reason: ErrorReason, blockID\?: string\)\s*\{[\s\S]*?ensureTier2Loaded\(\)/ },
                { name: "saveInbox", pattern: /async saveInbox\(\)\s*\{\s*await this\.ensureTier2Loaded\(\);/ },
                { name: "mutateInbox", pattern: /private async mutateInbox\(mutate: \(next: InboxData\) => number \| boolean \| void\): Promise<void>\s*\{\s*await this\.ensureTier2Loaded\(\);/ },
                { name: "saveLearningGoals", pattern: /async saveLearningGoals\(\)\s*\{\s*await this\.ensureTier2Loaded\(\);/ },
                { name: "saveEntryContexts", pattern: /async saveEntryContexts\(\)\s*\{\s*await this\.ensureTier2Loaded\(\);/ },
                { name: "saveContentLifecycles", pattern: /async saveContentLifecycles\(\)\s*\{\s*await this\.ensureTier2Loaded\(\);/ },
                { name: "saveKillSwitch", pattern: /async saveKillSwitch\(\)\s*\{\s*await this\.ensureTier2Loaded\(\);/ },
                { name: "mutateKillSwitch", pattern: /private async mutateKillSwitch\(mutate: \(next: AIKillSwitchData\) => void\): Promise<AIKillSwitchData>\s*\{\s*await this\.ensureTier2Loaded\(\);/ },
                { name: "clearSessionState", pattern: /public async clearSessionState\(\): Promise<void>\s*\{\s*await this\.ensureTier2Loaded\(\);/ },
                { name: "cancelPendingAiJobs", pattern: /private async cancelPendingAiJobs\(\): Promise<number>\s*\{\s*await this\.ensureTier2Loaded\(\);/ },
                { name: "rememberSourceFingerprint", pattern: /private async rememberSourceFingerprint\([\s\S]*?\): Promise<void>\s*\{\s*await this\.ensureTier2Loaded\(\);/ },
                { name: "reconcileSourceHealthForScan", pattern: /async reconcileSourceHealthForScan\([\s\S]*?\): Promise<void>\s*\{\s*await this\.ensureTier2Loaded\(\);/ },
                { name: "acknowledgeSourceHealth", pattern: /async acknowledgeSourceHealth\(blockID: string\): Promise<void>\s*\{\s*await this\.ensureTier2Loaded\(\);/ },
                { name: "getMaintenanceRepairController", pattern: /private async getMaintenanceRepairController\(\)\s*\{\s*await this\.ensureTier2Loaded\(\);/ },
                { name: "saveBlockContentVersion", pattern: /(?:private|public) async saveBlockContentVersion\([\s\S]*?\): Promise<boolean \| string>\s*\{\s*await this\.ensureTier2Loaded/ },
                { name: "acceptContentVersion", pattern: /async acceptContentVersion\([\s\S]*?\): Promise<void>\s*\{\s*await this\.ensureTier2Loaded\(\);/ },
                { name: "clearCostLedger", pattern: /private async clearCostLedger\(\): Promise<void>\s*\{\s*await this\.ensureTier2Loaded\(\);/ },
                { name: "exportCostLedger", pattern: /private async exportCostLedger\(\): Promise<void>\s*\{\s*await this\.ensureTier2Loaded\(\);/ },
                { name: "restoreBackupFromFile", pattern: /private async restoreBackupFromFile\(text: string\)\s*\{\s*await this\.ensureTier2Loaded\(\);/ },
                { name: "persistAIJobs", pattern: /private async persistAIJobs\(previous: AIJobsData\): Promise<void>\s*\{\s*await this\.ensureTier2Loaded\(\);/ },
                { name: "persistAIJobsOnce", pattern: /private async persistAIJobsOnce\(operationId: string\): Promise<void>\s*\{\s*await this\.ensureTier2Loaded\(\);/ },
            ];

            for (const { name, pattern } of guardPatterns) {
                expect(indexSource, `写入口 ${name} 必须前置 await this.ensureTier2Loaded()`).toMatch(pattern);
            }
        });

        it("UI 触发入口均带有 .catch 异常兜底", () => {
            const uiPatterns = [
                { name: "openTabOf", pattern: /openTabOf\(type: string, data\?: Record<string, unknown>\)\s*\{\s*void this\.ensureTier2Loaded\(\)\.catch\(/ },
                { name: "openSetting", pattern: /openSetting\(\): void\s*\{\s*void this\.ensureTier2Loaded\(\)\.catch\(/ },
                { name: "openSettingsDialog", pattern: /openSettingsDialog\([\s\S]*?\)\s*\{\s*void this\.ensureTier2Loaded\(\)\.catch\(/ },
                { name: "openDeckPicker", pattern: /openDeckPicker\([\s\S]*?\)\s*\{\s*void this\.ensureTier2Loaded\(\)\.catch\(/ },
                { name: "openQuickCard", pattern: /openQuickCard\([\s\S]*?\)\s*\{\s*void this\.ensureTier2Loaded\(\)\.catch\(/ },
                { name: "openQuickCardFromSelection", pattern: /openQuickCardFromSelection\([\s\S]*?\)\s*\{\s*void this\.ensureTier2Loaded\(\)\.catch\(/ },
                { name: "openOnboarding", pattern: /openOnboarding\(\)\s*\{\s*void this\.ensureTier2Loaded\(\)\.catch\(/ },
                { name: "openHubMobileDialog", pattern: /openHubMobileDialog\([\s\S]*?\)\s*\{\s*void this\.ensureTier2Loaded\(\)\.catch\(/ },
            ];

            for (const { name, pattern } of uiPatterns) {
                expect(indexSource, `UI入口 ${name} 必须带有 .catch(...) 兜底`).toMatch(pattern);
            }
        });
    });

    describe("二、生产模块 readTier1 / readTier2 与 apply 纯函数测试", () => {
        it("readTier1PluginStores 仅读取 4 个核心槽位", async () => {
            const loadedKeys: string[] = [];
            const mockLoader = async (key: string) => {
                loadedKeys.push(key);
                return { key, ok: true };
            };

            const result = await readTier1PluginStores(mockLoader);
            expect(loadedKeys).toEqual([...TIER1_STORE_KEYS]);
            expect(Object.keys(result)).toEqual([...TIER1_STORE_KEYS]);
        });

        it("readTier2PluginStores 读取 19 个边缘槽位且失败时抛出异常", async () => {
            const loadedKeys: string[] = [];
            const mockLoader = async (key: string) => {
                if (key === KNOWLEDGE_OBJECTS_DATA) {
                    throw new Error("Disk read error on knowledge-objects");
                }
                loadedKeys.push(key);
                return { key };
            };

            await expect(readTier2PluginStores(mockLoader)).rejects.toThrow("Disk read error on knowledge-objects");
        });

        it("applyTier1PluginStores 装配 settings/revlog/suspendToday/examPlans 并建立快照", async () => {
            const mockHost: any = {};
            await applyTier1PluginStores(mockHost, {
                [SETTINGS_DATA]: { onboarded: true },
                [REVLOG_DATA]: { entries: [] },
                [SUSPEND_TODAY_DATA]: { date: "2026-11-22", cardIDs: ["c1"] },
                [EXAM_PLANS_DATA]: { plans: [] },
            });

            expect(mockHost.settings.onboarded).toBe(true);
            expect(mockHost.suspendToday.cardIDs).toEqual(["c1"]);
            expect(mockHost.persistedSettingsSnapshot).toBeDefined();
            expect(mockHost.persistedRevlogSnapshot).toBeDefined();
        });

        it("applyTier2PluginStores 装配 Tier 2 字段并建立快照", async () => {
            const mockHost: any = {};
            await applyTier2PluginStores(mockHost, {
                [KNOWLEDGE_OBJECTS_DATA]: { version: 1, objects: [{ id: "ko-1", fact: "Concept", instances: [] }] },
            });

            expect(mockHost.knowledgeObjects.objects).toHaveLength(1);
            expect(mockHost.knowledgeObjects.objects[0].id).toBe("ko-1");
        });
    });

    describe("三、真实生产类 LvCardsPlugin 运行时行为验证", () => {
        let plugin: LvCardsPlugin;
        let loadedKeys: string[];
        let savedData: Record<string, unknown>;

        beforeEach(() => {
            loadedKeys = [];
            savedData = {};
            plugin = new LvCardsPlugin();

            (plugin as any).i18n = {};
            (plugin as any).name = "siyuan-lv-cards";
            (plugin as any).addIcons = () => {};
            (plugin as any).addTopBar = () => ({ remove() {} });
            (plugin as any).addCommand = () => {};
            (plugin as any).addTab = () => ({});
            (plugin as any).eventBus = { on: () => {}, off: () => {} };
            (plugin as any).ensureTopBarElement = () => document.createElement("div");
            (plugin as any).loadData = async (key: string) => {
                loadedKeys.push(key);
                return null;
            };
            (plugin as any).saveData = async (key: string, data: unknown) => {
                savedData[key] = data;
            };
        });

        it("onload 关键路径仅加载 4 个 Tier 1 槽位，Tier 2 保持未加载状态", async () => {
            await plugin.onload();

            expect(loadedKeys).toEqual([...TIER1_STORE_KEYS]);
            expect(loadedKeys).toHaveLength(4);
            expect((plugin as any).tier2Ready).toBe(false);
            expect((plugin as any).settings).toBeDefined();
            expect((plugin as any).revlog).toBeDefined();
            expect((plugin as any).suspendToday).toBeDefined();
            expect((plugin as any).examPlans).toBeDefined();

            plugin.onunload();
        });

        it("调用 ensureTier2Loaded() 按需触发 Tier 2 加载并置 ready=true", async () => {
            await plugin.onload();
            expect((plugin as any).tier2Ready).toBe(false);

            await plugin.ensureTier2Loaded();

            expect((plugin as any).tier2Ready).toBe(true);
            // 验证 Tier 2 键均已读取（INTAKE_JOURNAL 走独立的 readPluginJsonFile 接口）
            for (const key of TIER2_STORE_KEYS) {
                if (key !== "external-card-intake-v1.json") {
                    expect(loadedKeys).toContain(key);
                }
            }

            plugin.onunload();
        });

        it("并发多次调用 ensureTier2Loaded() 复用同一个 loadingPromise 单飞守卫", async () => {
            await plugin.onload();

            let loadCount = 0;
            const originalLoadData = (plugin as any).loadData;
            (plugin as any).loadData = async (key: string) => {
                loadCount++;
                await new Promise((r) => setTimeout(r, 10));
                return originalLoadData(key);
            };

            const p1 = plugin.ensureTier2Loaded();
            const p2 = plugin.ensureTier2Loaded();
            const p3 = plugin.ensureTier2Loaded();

            expect(p1).toBe(p2);
            expect(p2).toBe(p3);

            await Promise.all([p1, p2, p3]);
            expect((plugin as any).tier2Ready).toBe(true);

            plugin.onunload();
        });

        it("Tier 2 读取失败时保持 tier2Ready=false，阻断写操作且支持后续重试", async () => {
            await plugin.onload();

            let failTier2 = true;
            (plugin as any).loadData = async (key: string) => {
                if (failTier2 && key === KNOWLEDGE_OBJECTS_DATA) {
                    throw new Error("Disk read I/O error");
                }
                return null;
            };

            // 首次调用读取失败
            await expect(plugin.ensureTier2Loaded()).rejects.toThrow("Disk read I/O error");
            expect((plugin as any).tier2Ready).toBe(false);
            expect((plugin as any).tier2LoadingPromise).toBeUndefined();

            // 依赖 Tier 2 的写操作被拦截，绝不会向磁盘写入空默认值
            let saveAttempted = false;
            (plugin as any).persist.save = async () => {
                saveAttempted = true;
            };

            await expect(plugin.saveKnowledgeObjects()).rejects.toThrow("Disk read I/O error");
            expect(saveAttempted).toBe(false);

            // 故障恢复后可顺利重试
            failTier2 = false;
            await plugin.ensureTier2Loaded();
            expect((plugin as any).tier2Ready).toBe(true);

            plugin.onunload();
        });

        it("onload 与冷启动 15 秒空转期间零 Tier 2 loadData 风暴，仅在按需调用 ensureTier2Loaded 时分批读取", async () => {
            vi.useFakeTimers();
            try {
                await plugin.onload();
                expect(loadedKeys).toEqual([...TIER1_STORE_KEYS]);
                expect(loadedKeys).toHaveLength(4);

                // 推进冷启动与 15 秒静置期：Tier 2 绝不自动并发拉取 19 个文件
                await vi.advanceTimersByTimeAsync(15_000);
                expect(loadedKeys).toHaveLength(4);
                expect((plugin as any).tier2Ready).toBe(false);

                // 用户首次打开主页/设置等触发 ensureTier2Loaded 后，按需分批完成 19 槽装载
                await plugin.ensureTier2Loaded();
                expect((plugin as any).tier2Ready).toBe(true);
                expect(loadedKeys.length).toBeGreaterThan(4);
            } finally {
                plugin.onunload();
                vi.useRealTimers();
            }
        });

        it("cancelIdleCallback 准确取消待执行的 idle 调度", async () => {
            const idleCancellations: number[] = [];
            const originalCancelIdle = (window as any).cancelIdleCallback;
            (window as any).cancelIdleCallback = (id: number) => {
                idleCancellations.push(id);
            };

            try {
                (plugin as any).tier2IdleId = 9988;
                (plugin as any).cancelTier2Schedule();
                expect(idleCancellations).toContain(9988);
                expect((plugin as any).tier2IdleId).toBeUndefined();
            } finally {
                (window as any).cancelIdleCallback = originalCancelIdle;
                plugin.onunload();
            }
        });

        it("onunload 清理定时器与 cancelIdleCallback，并做代际守卫防卸载后发布", async () => {
            const idleCancellations: number[] = [];
            const originalCancelIdle = (window as any).cancelIdleCallback;
            (window as any).cancelIdleCallback = (id: number) => {
                idleCancellations.push(id);
            };

            try {
                await plugin.onload();
                (plugin as any).tier2IdleId = 7766;

                // 模拟一个挂起的 Tier 2 读取
                let gateResolve: () => void = () => {};
                const gate = new Promise<void>((r) => { gateResolve = r; });
                (plugin as any).readTier2Stores = async () => {
                    await gate;
                    return { [KNOWLEDGE_OBJECTS_DATA]: { late: true } };
                };

                const pendingLoad = plugin.ensureTier2Loaded();

                // 立即执行 onunload
                plugin.onunload();

                expect((plugin as any).isUnloading).toBe(true);
                expect(idleCancellations).toContain(7766);
                expect((plugin as any).tier2IdleId).toBeUndefined();

                // 此时慢速 I/O 终于返回
                gateResolve();
                await pendingLoad;

                // 验证代际守卫：卸载后未发布数据，tier2Ready 保持 false
                expect((plugin as any).tier2Ready).toBe(false);
            } finally {
                (window as any).cancelIdleCallback = originalCancelIdle;
            }
        });
    });

    describe("四、MutationObserver 范围收敛测试", () => {
        beforeEach(() => {
            document.body.innerHTML = "";
        });

        it("MutationObserver 优先限定在 .layout__center 中心容器", () => {
            const center = document.createElement("div");
            center.className = "layout__center";
            document.body.appendChild(center);

            let observedTarget: Node | null = null;
            const originalObserve = MutationObserver.prototype.observe;
            MutationObserver.prototype.observe = function (target: Node, options?: MutationObserverInit) {
                observedTarget = target;
                return originalObserve.call(this, target, options);
            };

            try {
                const service = startEditorQaService({
                    onEditQuestion: vi.fn(),
                });

                expect(observedTarget).toBe(center);

                service.dispose();
            } finally {
                MutationObserver.prototype.observe = originalObserve;
            }
        });

        it("无 .layout__center 时优雅降级到 document.body", () => {
            let observedTarget: Node | null = null;
            const originalObserve = MutationObserver.prototype.observe;
            MutationObserver.prototype.observe = function (target: Node, options?: MutationObserverInit) {
                observedTarget = target;
                return originalObserve.call(this, target, options);
            };

            try {
                const service = startEditorQaService({
                    onEditQuestion: vi.fn(),
                });

                expect(observedTarget).toBe(document.body);

                service.dispose();
            } finally {
                MutationObserver.prototype.observe = originalObserve;
            }
        });
    });
});
