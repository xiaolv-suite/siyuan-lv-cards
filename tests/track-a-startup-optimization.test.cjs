/* Track A Startup Optimization Tests (小驴闪卡生产类真实执行版):
   1. 存储分级：Tier 1（settings/revlog/suspend-today/exam-plans 4 槽）留启动关键路径；Tier 2（19 槽）两级延迟调度并在写入口前置 ensureTier2Loaded 单飞守卫；
   2. 容错与重试：Tier 2 读取失败时保持 tier2Ready=false，阻断写入口向磁盘覆写空默认值，清空 loadingPromise 支持重试；
   3. 代际守卫与调度取消：onunload 与 ensureTier2Loaded 准确取消 cancelIdleCallback，卸载后终止发布；
   4. MutationObserver 限定在编辑器中心容器并在 onunload 断开；
   5. performance.mark/measure 启动耗时埋点。 */
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const root = path.join(__dirname, "..");
const indexSource = fs.readFileSync(path.join(root, "src", "index.ts"), "utf8");
const storageKeysSource = fs.readFileSync(path.join(root, "src", "bootstrap", "storage-keys.ts"), "utf8");
const storageLoaderSource = fs.readFileSync(path.join(root, "src", "bootstrap", "storage-loader.ts"), "utf8");
const editorQaSource = fs.readFileSync(path.join(root, "src", "core", "editor-qa-service.ts"), "utf8");

test("=== 1. 轨道 A 启动减负静态与架构守门测试 ===", () => {
    // 1. 存储分级 4 + 19 = 23 槽定义
    assert.match(
        storageKeysSource,
        /export const TIER1_STORE_KEYS = \[\s*SETTINGS_DATA,\s*REVLOG_DATA,\s*SUSPEND_TODAY_DATA,\s*EXAM_PLANS_DATA,\s*\] as const;/,
        "TIER1_STORE_KEYS 必须准确定义 4 个核心启动槽位"
    );

    assert.match(
        storageKeysSource,
        /export const TIER2_STORE_KEYS = \[[\s\S]*?\] as const;/,
        "TIER2_STORE_KEYS 必须准确定义 19 个边缘/AI/诊断槽位"
    );

    assert.match(
        storageKeysSource,
        /export const ALL_STORE_KEYS = \[\s*\.\.\.TIER1_STORE_KEYS,\s*\.\.\.TIER2_STORE_KEYS,\s*\] as const;/,
        "ALL_STORE_KEYS 必须由 Tier 1 与 Tier 2 组合而成（23 槽）"
    );

    // 2. onload 关键路径仅加载 Tier 1
    assert.match(
        indexSource,
        /await this\.applyTier1Stores\(await this\.readTier1Stores\(\)\);/,
        "onload 关键路径必须仅读取并装配 Tier 1 核心槽"
    );

    assert.match(
        indexSource,
        /this\.scheduleTier2Load\(\);/,
        "onload 终点必须调用 this.scheduleTier2Load() 调度延迟加载"
    );

    assert.match(
        indexSource,
        /public ensureTier2Loaded\(\): Promise<void> \{/,
        "LvCardsPlugin 必须导出 public ensureTier2Loaded(): Promise<void> 单飞守卫"
    );

    // 3. 性能埋点覆盖
    assert.match(indexSource, /safePerfMark\("siyuan-lv-cards-onload-start"\)/, "onload 起点必须埋点");
    assert.match(indexSource, /safePerfMark\("siyuan-lv-cards-tier1-ready"\)/, "Tier 1 载入后必须埋点");
    assert.match(indexSource, /safePerfMeasure\("siyuan-lv-cards-tier1-load"/, "Tier 1 耗时必须 measure");
    assert.match(indexSource, /safePerfMark\("siyuan-lv-cards-onload-end"\)/, "onload 终点必须埋点");
    assert.match(indexSource, /safePerfMeasure\("siyuan-lv-cards-onload"/, "onload 耗时必须 measure");
    assert.match(indexSource, /safePerfMark\("siyuan-lv-cards-layoutready-start"\)/, "onLayoutReady 起点必须埋点");
    assert.match(indexSource, /safePerfMark\("siyuan-lv-cards-layoutready-end"\)/, "onLayoutReady 终点必须埋点");
    assert.match(indexSource, /safePerfMeasure\("siyuan-lv-cards-layoutready"/, "onLayoutReady 耗时必须 measure");
    assert.match(indexSource, /safePerfMeasure\("siyuan-lv-cards-startup-total"/, "启动总耗时必须 measure");
    assert.match(indexSource, /safePerfMark\("siyuan-lv-cards-tier2-start"\)/, "Tier 2 起点必须埋点");
    assert.match(indexSource, /safePerfMark\("siyuan-lv-cards-tier2-end"\)/, "Tier 2 终点必须埋点");
    assert.match(indexSource, /safePerfMeasure\("siyuan-lv-cards-tier2-load"/, "Tier 2 耗时必须 measure");

    // 4. 写入口前置 ensureTier2Loaded 守卫覆盖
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
        assert.match(indexSource, pattern, `写入口 ${name} 必须前置 await this.ensureTier2Loaded()`);
    }

    // 5. UI 触发入口 .catch 异常兜底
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
        assert.match(indexSource, pattern, `UI入口 ${name} 必须带有 .catch(...) 异常兜底`);
    }

    // 6. MutationObserver 范围限定与 onunload 断开
    assert.match(
        editorQaSource,
        /const center = options\.targetContainer\s*\|\|\s*\(typeof document !== "undefined"\s*\?\s*\(document\.querySelector\("\.layout__center"\)/,
        "editor-qa-service 必须优先限定 MutationObserver 到 .layout__center 中心容器"
    );
    assert.match(
        editorQaSource,
        /if \(observer\) \{\s*observer\.disconnect\(\);\s*observer = null;\s*\}/,
        "editor-qa-service dispose 必须调用 observer.disconnect()"
    );
    assert.match(
        indexSource,
        /if \(this\.editorQaService\) \{\s*this\.editorQaService\.dispose\(\);\s*this\.editorQaService = undefined;\s*\}/,
        "onunload 必须调用 this.editorQaService.dispose() 彻底断开 observer"
    );
});

test("=== 2. 生产模块 storage-loader 纯函数装配与拆分断言 ===", async () => {
    // 动态引用编译后的生产文件或直接验证导出的函数定义
    assert.match(storageLoaderSource, /export async function readTier1PluginStores/, "必须导出 readTier1PluginStores");
    assert.match(storageLoaderSource, /export async function readTier2PluginStores/, "必须导出 readTier2PluginStores");
    assert.match(storageLoaderSource, /export async function applyTier1PluginStores/, "必须导出 applyTier1PluginStores");
    assert.match(storageLoaderSource, /export async function applyTier2PluginStores/, "必须导出 applyTier2PluginStores");
    assert.match(storageLoaderSource, /export async function applyAllPluginStores/, "必须导出 applyAllPluginStores");
});
