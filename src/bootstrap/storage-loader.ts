import { sanitizeLvUserError } from "@/libs/lv-notice-kit";
/**
 * 小驴闪卡 25 槽持久化存储批量装载器（Storage Loader）
 *
 * 负责：
 * 1. 25 槽持久化存储文件的并发批量读取；
 * 2. 单槽损坏/丢失时的防御性容错（单个坏键不影响其他槽位读取，不阻断插件启动）；
 * 3. 25 槽字段的白名单结构清洗与归一化（normalize）；
 * 4. 为所有乐观写入存储建立不可变回滚快照（persisted snapshots）。
 */

import { lvLog } from "@/libs/log";
import { zipLoaded, loadStore } from "@/libs/store";
import { localDate } from "@/core/revlog";
import { extractLegacyStarredCards, normalizeSettings, stripSecretsForStorage } from "@/core/settings";
import { CARDS_SECRET_SLOTS, readCardsSecretSlotState, bindCardsSecretSlots, type CardsSecretField, type CardsSecretSlot, type CardsSecretSlotState } from "@/core/secrets";
import { normalizeRevlog } from "@/core/revlog";
import { normalizeSuspendToday } from "@/core/suspend-today";
import { normalizeKillSwitch } from "@/core/ai-kill-switch";
import { normalizeExamPlans } from "@/core/exam";
import { normalizeSessionState } from "@/core/session-state";
import { normalizeKnowledgeObjects } from "@/core/knowledge-objects";
import { normalizeCardRelations } from "@/core/card-relations";
import { normalizeErrorTags } from "@/core/error-reasons";
import { normalizeInbox } from "@/core/inbox";
import { normalizeGoals } from "@/core/learning-goal";
import { normalizeEntryContexts } from "@/core/entry-context";
import { normalizeLifecycles } from "@/core/content-lifecycle";
import { normalizeSourceHealth } from "@/core/source-health-store";
import { normalizeLedger, normalizeObLedger } from "@/core/import-ledgers";
import { normalizeContentVersions } from "@/core/content-versions";
import { normalizeDenyList } from "@/core/ai-source-deny";
import { normalizeCostLedger } from "@/core/ai-cost-ledger";
import { emptyAIBatches, normalizeAIBatches } from "@/core/ai-batches";
import { emptyAIJobs, normalizeAIJobs } from "@/core/ai-jobs";
import { hydrateProgressiveReading } from "@/bootstrap/host-delegates";
import {
    ALL_STORE_KEYS,
    TIER1_STORE_KEYS,
    TIER2_STORE_KEYS,
    SETTINGS_DATA,
    REVLOG_DATA,
    SUSPEND_TODAY_DATA,
    EXAM_PLANS_DATA,
    AI_BATCHES_DATA,
    SESSION_STATE_DATA,
    AI_JOBS_DATA,
    KNOWLEDGE_OBJECTS_DATA,
    CARD_RELATIONS_DATA,
    ERROR_TAGS_DATA,
    INBOX_DATA,
    LEARNING_GOALS_DATA,
    ENTRY_CONTEXTS_DATA,
    CONTENT_LIFECYCLES_DATA,
    SOURCE_HEALTH_DATA,
    AI_KILL_SWITCH_DATA,
    ANKI_LEDGER_DATA,
    CONTENT_VERSIONS_DATA,
    AI_DENY_LIST_DATA,
    AI_COST_LEDGER_DATA,
    OB_LEDGER_DATA,
    MAINTENANCE_REPAIR_JOURNAL_DATA,
} from "./storage-keys";

function cloneStore<T>(value: T): T {
    return JSON.parse(JSON.stringify(value));
}

function createEmptyRepairJournal() {
    return { version: 1, entries: [] };
}

const todayDate = () => localDate(Date.now());

/** 记录当前装载后的持久化基线：未变更的后续保存由 PersistQueue/StorageCoordinator 哈希短路跳过。 */
function seedPersisted(plugin: any, key: string, data: unknown): void {
    if (typeof plugin?.storageCoordinator?.rememberPersisted === "function") {
        plugin.storageCoordinator.rememberPersisted(key, data);
    } else if (typeof plugin?.persist?.seed === "function") {
        plugin.persist.seed(key, data);
    }
}

export function isExplicitNotFoundError(err: unknown): boolean {
    if (!err || typeof err !== "object") {
        const msg = String(err ?? "").toLowerCase();
        return msg.includes("404") || msg.includes("enoent") || msg.includes("not found") || msg.includes("no such file") || msg.includes("not exist");
    }
    const obj = err as { code?: unknown; status?: unknown; message?: unknown; msg?: unknown };
    if (obj.code === 404 || obj.status === 404 || obj.code === "ENOENT") return true;
    const msg = `${String(obj.message ?? "")} ${String(obj.msg ?? "")}`.toLowerCase();
    return msg.includes("404") || msg.includes("enoent") || msg.includes("not found") || msg.includes("no such file") || msg.includes("not exist") || msg.includes("不存在");
}

/**
 * 并发读取所有持久化存储文件，单槽损坏不阻断其余槽位；
 * 若显式传入 onSlotReadError，则在非 404 异常（I/O、权限、JSON 解析损坏）时上报失败槽位。
 */
export async function readAllPluginStores(
    dataLoader: (key: string) => Promise<unknown>,
    keys: readonly string[] = ALL_STORE_KEYS,
    onSlotReadError?: (key: string, err: unknown) => void,
): Promise<Record<string, unknown>> {
    const values = await Promise.all(
        keys.map(async (key) => {
            try {
                const raw = await dataLoader(key);
                if (typeof raw === "string") {
                    const trimmed = raw.trim();
                    if (!trimmed) return null;
                    if (key.endsWith(".json")) {
                        try {
                            return JSON.parse(trimmed);
                        } catch (parseErr) {
                            lvLog("error", `parse ${key} failed: ${parseErr instanceof Error ? parseErr.message : String(parseErr)}`);
                            onSlotReadError?.(key, parseErr);
                            return undefined;
                        }
                    }
                }
                return raw;
            } catch (e) {
                lvLog("error", `load ${key} failed: ${sanitizeLvUserError(e)}`);
                if (!isExplicitNotFoundError(e)) {
                    onSlotReadError?.(key, e);
                }
                return undefined;
            }
        }),
    );
    return zipLoaded(keys, values);
}

/**
 * 读取 Tier 1 核心启动存储槽位（4 槽：settings/revlog/suspend-today/exam-plans）
 */
export async function readTier1PluginStores(
    dataLoader: (key: string) => Promise<unknown>,
    onSlotReadError?: (key: string, err: unknown) => void,
): Promise<Record<string, unknown>> {
    return readAllPluginStores(dataLoader, TIER1_STORE_KEYS, onSlotReadError);
}

/**
 * 读取 Tier 2 边缘/AI/诊断等延迟存储槽位（19 槽）。
 * 注意：采用严格 Promise.all 读取，遇到读取失败不吞异常直接抛出，
 * 供上层 ensureTier2Loaded 守卫保持 tier2Ready=false，阻止空默认态覆写磁盘。
 */
export async function readTier2PluginStores(
    dataLoader: (key: string) => Promise<unknown>,
): Promise<Record<string, unknown>> {
    const keys = TIER2_STORE_KEYS;
    const values: unknown[] = [];
    const batchSize = 4;
    for (let i = 0; i < keys.length; i += batchSize) {
        const batch = keys.slice(i, i + batchSize);
        const batchValues = await Promise.all(batch.map((key) => dataLoader(key)));
        values.push(...batchValues);
    }
    return zipLoaded(keys, values);
}

export interface StorageApplyOptions {
    loadHubServices?: () => Promise<any>;
}

export { TIER1_STORE_KEYS, TIER2_STORE_KEYS, ALL_STORE_KEYS } from "./storage-keys";

/**
 * 将 Tier 1 核心启动数据归一化后装配到宿主，并建立不可变基础快照
 */
export async function applyTier1PluginStores(
    plugin: any,
    loaded: Record<string, unknown>,
): Promise<void> {
    const settings = normalizeSettings(loaded[SETTINGS_DATA]);
    const slotAiKey = readCardsSecretSlotState(plugin, CARDS_SECRET_SLOTS.aiKey);
    const slotFallbackKey = readCardsSecretSlotState(plugin, CARDS_SECRET_SLOTS.aiFallbackKey);
    const slotAnkiKey = readCardsSecretSlotState(plugin, CARDS_SECRET_SLOTS.ankiClientKey);

    const boundFields: Partial<Record<CardsSecretField, boolean>> = {};
    const legacyFields: CardsSecretField[] = [];
    const migrationUpdates: Partial<Record<CardsSecretSlot, string>> = {};
    const healedFields: CardsSecretField[] = [];
    // 读不到密钥表时不能判定「已清空」；若本轮因其它字段迁移/自愈需要落盘，
    // 这些字段的旧 *Configured=true 必须原样保留，不能被 stripSecretsForStorage 的未知分支顺带清掉。
    const preservedConfiguredFields: CardsSecretField[] = [];

    const syncSecretSlot = (
        field: CardsSecretField,
        configuredField: "aiKeyConfigured" | "aiFallbackKeyConfigured" | "ankiClientKeyConfigured",
        slot: CardsSecretSlotState,
    ) => {
        if (slot.value) {
            settings[field] = slot.value;
            settings[configuredField] = true;
            boundFields[field] = true;
            return;
        }
        const legacyVal = typeof settings[field] === "string" ? settings[field].trim() : "";
        if (legacyVal) {
            legacyFields.push(field);
            migrationUpdates[CARDS_SECRET_SLOTS[field]] = legacyVal;
            return;
        }
        // 一次性自愈（topic#108）：槽位确认存在但为空 + 无明文 + 旧声明 true → 清为 false。
        // 读不到密钥表（只读窗口/非管理员）时不动，避免把真实存在的 Key 误判为丢失。
        // 自愈后下一轮启动 flag 已为 false，条件不再成立，天然幂等。
        if (!slot.available) {
            if (settings[configuredField] === true) preservedConfiguredFields.push(field);
            return;
        }
        if (settings[configuredField] === true) {
            settings[configuredField] = false;
            healedFields.push(field);
        }
    };

    syncSecretSlot("aiKey", "aiKeyConfigured", slotAiKey);
    syncSecretSlot("aiFallbackKey", "aiFallbackKeyConfigured", slotFallbackKey);
    syncSecretSlot("ankiClientKey", "ankiClientKeyConfigured", slotAnkiKey);

    let shouldPersist = healedFields.length > 0;
    for (const field of healedFields) {
        boundFields[field] = false;
    }

    if (legacyFields.length > 0) {
        const bindRes = await bindCardsSecretSlots({
            updates: migrationUpdates,
            host: plugin?.secretHost ?? plugin?.host,
            fetchFn: plugin?.secretFetchFn ?? plugin?.fetchFn,
            plugin,
        });
        let bindFailed = false;
        for (const field of legacyFields) {
            const configuredField = `${field}Configured` as "aiKeyConfigured" | "aiFallbackKeyConfigured" | "ankiClientKeyConfigured";
            if (bindRes.ok) {
                boundFields[field] = true;
                settings[configuredField] = true;
            } else {
                boundFields[field] = false;
                settings[configuredField] = false;
                bindFailed = true;
            }
        }
        // 绑定失败也必须落盘剥离后的 settings（明文只留会话内存，绝不留在磁盘 settings.json）
        shouldPersist = true;
        if (bindFailed) plugin?.showStorageFail?.();
    }

    if (
        shouldPersist
        && typeof plugin?.storageCoordinator?.save === "function"
        && !plugin.storageCoordinator.isSlotReadOnly?.(SETTINGS_DATA)
    ) {
        const stripped = stripSecretsForStorage(settings, { boundFields });
        for (const field of preservedConfiguredFields) {
            if (field === "aiKey") stripped.aiKeyConfigured = true;
            else if (field === "aiFallbackKey") stripped.aiFallbackKeyConfigured = true;
            else stripped.ankiClientKeyConfigured = true;
        }
        try {
            await plugin.storageCoordinator.save(SETTINGS_DATA, stripped);
        } catch {
            // 落盘失败时内存态仍以槽位为准（读取侧不再依赖 flag），下次启动会重试自愈
        }
    }

    plugin.secretSlotBound = boundFields;
    plugin.settings = settings;
    const legacyStarred = extractLegacyStarredCards(loaded[SETTINGS_DATA]);
    if (legacyStarred.length > 0 && typeof plugin.migrateLegacyStarredCards === "function") {
        await plugin.migrateLegacyStarredCards(legacyStarred);
    }
    if (typeof plugin?.sessionService?.hydrateRevlogShards === "function") {
        const report = await plugin.sessionService.hydrateRevlogShards(loaded[REVLOG_DATA]);
        if (!report) {
            plugin.revlog = normalizeRevlog(loaded[REVLOG_DATA]);
            plugin.revlogMutationVersion = (plugin.revlogMutationVersion ?? 0) + 1;
            plugin.persistedRevlogSnapshot = cloneStore(plugin.revlog);
        }
    } else {
        plugin.revlog = normalizeRevlog(loaded[REVLOG_DATA]);
        plugin.revlogMutationVersion = (plugin.revlogMutationVersion ?? 0) + 1;
        plugin.persistedRevlogSnapshot = cloneStore(plugin.revlog);
    }
    plugin.suspendToday = normalizeSuspendToday(loaded[SUSPEND_TODAY_DATA]);
    plugin.examPlans = normalizeExamPlans(loaded[EXAM_PLANS_DATA]);

    // 建立 Tier 1 不可变快照基线，供乐观写入失败时回滚
    plugin.persistedSettingsSnapshot = normalizeSettings(cloneStore(plugin.settings));
    if (!plugin.persistedRevlogSnapshot) {
        plugin.persistedRevlogSnapshot = cloneStore(plugin.revlog);
    }
    // 启动基线：settings 按实际落盘形态（剥离密钥 + configured flags）注入；其余 Tier 1 槽位按归一化态注入。
    const seededSettings = stripSecretsForStorage(settings, { boundFields });
    for (const field of preservedConfiguredFields) {
        if (field === "aiKey") seededSettings.aiKeyConfigured = true;
        else if (field === "aiFallbackKey") seededSettings.aiFallbackKeyConfigured = true;
        else seededSettings.ankiClientKeyConfigured = true;
    }
    seedPersisted(plugin, SETTINGS_DATA, seededSettings);
    if (loaded[REVLOG_DATA] !== undefined && loaded[REVLOG_DATA] !== null) {
        seedPersisted(plugin, REVLOG_DATA, loaded[REVLOG_DATA]);
    }
    seedPersisted(plugin, SUSPEND_TODAY_DATA, plugin.suspendToday);
    seedPersisted(plugin, EXAM_PLANS_DATA, plugin.examPlans);
}

/**
 * 将 Tier 2 边缘/AI/诊断等非启动关键路径存储归一化后装配到宿主
 */
export async function applyTier2PluginStores(
    plugin: any,
    loaded: Record<string, unknown>,
    options?: StorageApplyOptions,
): Promise<void> {
    plugin.killSwitch = normalizeKillSwitch(loaded[AI_KILL_SWITCH_DATA]);
    plugin.sessionState = normalizeSessionState(loaded[SESSION_STATE_DATA], todayDate());

    // 知识对象与关系图
    plugin.knowledgeObjects = normalizeKnowledgeObjects(loaded[KNOWLEDGE_OBJECTS_DATA]);
    plugin.cardRelations = normalizeCardRelations(loaded[CARD_RELATIONS_DATA]);
    plugin.errorTags = normalizeErrorTags(loaded[ERROR_TAGS_DATA]);
    plugin.inbox = normalizeInbox(loaded[INBOX_DATA]);
    plugin.learningGoals = normalizeGoals(loaded[LEARNING_GOALS_DATA]);
    plugin.entryContexts = normalizeEntryContexts(loaded[ENTRY_CONTEXTS_DATA]);
    plugin.contentLifecycles = normalizeLifecycles(loaded[CONTENT_LIFECYCLES_DATA]);
    plugin.sourceHealth = normalizeSourceHealth(loaded[SOURCE_HEALTH_DATA]);

    // 导入台账与版本控制
    plugin.ankiLedger = normalizeLedger(loaded[ANKI_LEDGER_DATA]);
    plugin.contentVersions = normalizeContentVersions(loaded[CONTENT_VERSIONS_DATA]);
    plugin.aiDenyList = normalizeDenyList(loaded[AI_DENY_LIST_DATA]);
    plugin.costLedger = normalizeCostLedger(loaded[AI_COST_LEDGER_DATA]);
    plugin.obLedger = normalizeObLedger(loaded[OB_LEDGER_DATA]);

    // 批量修复事务日志
    const rawJournal = loaded[MAINTENANCE_REPAIR_JOURNAL_DATA];
    if (rawJournal && Array.isArray((rawJournal as any).entries) && (rawJournal as any).entries.length && options?.loadHubServices) {
        try {
            const hubSvc = await options.loadHubServices();
            plugin.repairJournal = hubSvc.normalizeRepairJournal(rawJournal);
        } catch {
            plugin.repairJournal = createEmptyRepairJournal();
        }
    } else {
        plugin.repairJournal = createEmptyRepairJournal();
    }

    // AI 批次与任务
    plugin.aiBatches = await loadStore(plugin, {
        key: AI_BATCHES_DATA,
        fallback: emptyAIBatches,
        normalize: normalizeAIBatches,
    }, loaded[AI_BATCHES_DATA]);

    plugin.aiJobs = await loadStore(plugin, {
        key: AI_JOBS_DATA,
        fallback: emptyAIJobs,
        normalize: normalizeAIJobs,
    }, loaded[AI_JOBS_DATA]);

    // 建立 Tier 2 不可变快照基线，供乐观写入失败时回滚
    plugin.persistedSessionStateSnapshot = cloneStore(plugin.sessionState);
    plugin.persistedInboxSnapshot = cloneStore(plugin.inbox);
    plugin.persistedAIBatchesSnapshot = cloneStore(plugin.aiBatches);
    plugin.persistedCostLedgerSnapshot = cloneStore(plugin.costLedger);
    plugin.persistedAIJobsSnapshot = cloneStore(plugin.aiJobs);
    plugin.persistedAIDenyListSnapshot = cloneStore(plugin.aiDenyList);
    plugin.persistedErrorTagsSnapshot = cloneStore(plugin.errorTags);

    // WO-09：渐进阅读队列与阅读断点（独立槽位；hydrate 不写盘，并安装跨分片断点桥）
    hydrateProgressiveReading(plugin, loaded);

    // Tier 2 启动基线：归一化后的槽位内容视为已落盘，后续无变更写入直接短路。
    const seededTier2: Record<string, unknown> = {
        [AI_KILL_SWITCH_DATA]: plugin.killSwitch,
        [SESSION_STATE_DATA]: plugin.sessionState,
        [KNOWLEDGE_OBJECTS_DATA]: plugin.knowledgeObjects,
        [CARD_RELATIONS_DATA]: plugin.cardRelations,
        [ERROR_TAGS_DATA]: plugin.errorTags,
        [INBOX_DATA]: plugin.inbox,
        [LEARNING_GOALS_DATA]: plugin.learningGoals,
        [ENTRY_CONTEXTS_DATA]: plugin.entryContexts,
        [CONTENT_LIFECYCLES_DATA]: plugin.contentLifecycles,
        [SOURCE_HEALTH_DATA]: plugin.sourceHealth,
        [ANKI_LEDGER_DATA]: plugin.ankiLedger,
        [CONTENT_VERSIONS_DATA]: plugin.contentVersions,
        [AI_DENY_LIST_DATA]: plugin.aiDenyList,
        [AI_COST_LEDGER_DATA]: plugin.costLedger,
        [OB_LEDGER_DATA]: plugin.obLedger,
        [MAINTENANCE_REPAIR_JOURNAL_DATA]: plugin.repairJournal,
        [AI_BATCHES_DATA]: plugin.aiBatches,
        [AI_JOBS_DATA]: plugin.aiJobs,
    };
    for (const [key, value] of Object.entries(seededTier2)) seedPersisted(plugin, key, value);
}

/**
 * 将读取到的全部 25 槽原始数据装配到宿主（全量恢复与单测兼容入口）
 */
export async function applyAllPluginStores(
    plugin: any,
    loaded: Record<string, unknown>,
    options?: StorageApplyOptions,
): Promise<void> {
    await applyTier1PluginStores(plugin, loaded);
    await applyTier2PluginStores(plugin, loaded, options);
}
