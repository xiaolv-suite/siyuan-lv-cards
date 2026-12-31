/**
 * 小驴闪卡 · 安全密钥槽位管理（5 槽位零 CAS 密钥边界）
 *
 * 严格遵循全生态安全规范：
 * 1. 明文密钥（aiKey / aiFallbackKey / ankiClientKey）严禁落入 settings.json / localStorage / DOM value；
 * 2. 统一通过 plugin.getSecret(slot) 读取，通过单窗单飞合并 POST /api/setting/setSecrets 写入；
 * 3. settings.json 仅保留脱敏后的状态标记（*Configured: boolean），密钥字段持久化前强制置空。
 */

export const CARDS_SECRET_SLOTS = {
    aiKey: "lv_ai_secret_tier2_apikey",
    aiFallbackKey: "lv_ai_secret_tier2_fallback_apikey",
    ankiClientKey: "lv_cards_anki_client_key",
} as const;

export const CARDS_SECRET_FETCH_TIMEOUT_MS = 10_000;

export type CardsSecretField = keyof typeof CARDS_SECRET_SLOTS;
export type CardsSecretSlot = (typeof CARDS_SECRET_SLOTS)[CardsSecretField];

export interface SecretItemRecord {
    name?: string;
    key?: string;
    value: string;
    allowedHosts?: string[] | null;
}

export interface SecretPluginHost {
    getSecret?: (name: string) => string;
}

const singleFlightQueues = new WeakMap<object, Promise<unknown>>();
const fallbackQueueOwner = {};

export interface CardsSecretSlotState {
    value: string;
    /**
     * 是否真正读到了密钥表（getSecret 给出非空值，或本窗口持有 secrets 配置）。
     * false 时「空」只代表**未知**，不能据此判定未配置——只读窗口/设置窗口里
     * getSecret 可能不可用，若直接当空处理会把真实存在的 Key 误判为丢失。
     */
    available: boolean;
}

/** 读取槽位，同时区分「确认没有」与「读不到」——AI 状态派生必须用这个，不能只看空串。 */
export function readCardsSecretSlotState(
    plugin: SecretPluginHost | null | undefined,
    slot: CardsSecretSlot,
): CardsSecretSlotState {
    let getSecretValue = "";
    if (plugin && typeof plugin.getSecret === "function") {
        try {
            getSecretValue = String(plugin.getSecret(slot) ?? "");
            if (getSecretValue) return { value: getSecretValue, available: true };
        } catch {
            // fallback to global secrets cache if available
        }
    }
    try {
        const siyuan = (globalThis as any)?.window?.siyuan;
        // 只读工作区 / 发布模式：内核会返回空的密钥表（HideConfSecret），此时「空」不代表未配置
        if (siyuan?.isPublish === true || siyuan?.config?.readonly === true) {
            return { value: getSecretValue, available: false };
        }
        const secrets = siyuan?.config?.secrets;
        if (Array.isArray(secrets?.items)) {
            const found = secrets.items.find((it: any) => it && (it.name === slot || it.key === slot));
            const value = found && typeof found.value === "string" ? found.value : "";
            return { value, available: true };
        }
        // secrets 配置存在但还没有 items（空密钥表）：本窗口能看到密钥表，判定为「确认空」
        if (secrets && typeof secrets === "object") {
            return { value: getSecretValue, available: true };
        }
    } catch {
        // ignore
    }
    return { value: getSecretValue, available: false };
}

export function readCardsSecretSlot(plugin: SecretPluginHost | null | undefined, slot: CardsSecretSlot): string {
    return readCardsSecretSlotState(plugin, slot).value;
}

export type CardsSecretFieldName = keyof typeof CARDS_SECRET_SLOTS;
export const CARDS_SECRET_FIELDS: readonly CardsSecretFieldName[] = ["aiKey", "aiFallbackKey", "ankiClientKey"];

export interface CardsSecretPresence {
    /** 真正可用的密钥值（槽位优先，其次待迁移明文）；不会回退到旧 flag 的值 */
    value: string;
    /** 是否真的存在可用 Key（槽位或明文；密钥表不可读时才参考 *Configured 声明） */
    hasKey: boolean;
    /** 是否读到了密钥表；false = 只有 flag 可参考 */
    slotKnown: boolean;
    via: "slot" | "plaintext" | "flag" | "none";
}

/**
 * 密钥存在性的单一事实源：**槽位/明文优先，旧 `*Configured` 只在密钥表不可读时兜底**。
 *
 * 背景（topic#108 根因）：`*Configured` 是保存时写的持久化声明，槽位被清空、跨设备导入、
 * 生态快照还原后都不会自动变；把它当「有 Key」用会显示「已绑定」并在制卡时放行一个没有 Key 的请求。
 * 这里只派生状态，不改用户选择（aiMode/custom 端点原样保留）。
 */
export function resolveSecretPresence(
    plugin: SecretPluginHost | null | undefined,
    field: CardsSecretFieldName,
    plaintext?: string | null,
    configuredFlag?: boolean,
): CardsSecretPresence {
    const slotState = readCardsSecretSlotState(plugin, CARDS_SECRET_SLOTS[field]);
    if (slotState.value) {
        return { value: slotState.value, hasKey: true, slotKnown: true, via: "slot" };
    }
    const plain = typeof plaintext === "string" ? plaintext : "";
    if (plain.trim()) {
        // 原样使用明文（不做 trim），避免把用户粘进来的密钥字符改掉导致鉴权失败
        return { value: plain, hasKey: true, slotKnown: slotState.available, via: "plaintext" };
    }
    if (!slotState.available && configuredFlag === true) {
        return { value: "", hasKey: true, slotKnown: false, via: "flag" };
    }
    return { value: "", hasKey: false, slotKnown: slotState.available, via: "none" };
}

/**
 * 按真实槽位为 stripSecretsForStorage 生成 boundFields：
 * 槽位有值 → true（可信，允许清明文并保留 *Configured）；确认槽位为空 → false；
 * 读不到密钥表 → 不填（未知则既不盖章也不清明文）。
 */
export function readSecretSlotBoundFields(
    plugin: SecretPluginHost | null | undefined,
): Partial<Record<CardsSecretFieldName, boolean>> {
    const out: Partial<Record<CardsSecretFieldName, boolean>> = {};
    for (const field of CARDS_SECRET_FIELDS) {
        const state = readCardsSecretSlotState(plugin, CARDS_SECRET_SLOTS[field]);
        if (state.value) out[field] = true;
        else if (state.available) out[field] = false;
    }
    return out;
}

export type SecretBindReadbackReason = "ok" | "secret_unverified" | "secret_readback_mismatch";

export interface SecretBindReadbackResult {
    ok: boolean;
    reason: SecretBindReadbackReason;
    /** 服务端回显的完整密钥表；响应不含 items 时为 null（不可当作落库证据） */
    items: SecretItemRecord[] | null;
}

/**
 * 校验 `POST /api/setting/setSecrets` 的响应，判断写入是否真的落库。
 *
 * - 响应不含 `data.items` → `secret_unverified`（服务端没回显就**不能**当成功；
 *   旧实现此时拿请求体回填本地缓存再回读比对，等于自己证明自己）；
 * - 回显表里目标槽缺失或值不一致（清除时仍存在）→ `secret_readback_mismatch`；
 * - 全部一致 → `ok`，并把回显表作为权威状态交还调用方更新缓存。
 */
export function verifySecretBindReadback(
    data: unknown,
    updates: Partial<Record<string, string>>,
): SecretBindReadbackResult {
    const rawItems = data && typeof data === "object" && Array.isArray((data as { items?: unknown }).items)
        ? (data as { items: unknown[] }).items
        : null;
    if (!rawItems) return { ok: false, reason: "secret_unverified", items: null };
    const items: SecretItemRecord[] = rawItems.filter(Boolean).map((it: any) => ({
        name: String(it.name || it.key || ""),
        value: typeof it.value === "string" ? it.value : "",
        allowedHosts: it.allowedHosts ?? null,
    }));
    for (const [slot, expectedValue] of Object.entries(updates)) {
        const expected = typeof expectedValue === "string" ? expectedValue : "";
        const found = items.find(it => it.name === slot || (it as any).key === slot);
        if (expected) {
            if (!found || found.value !== expected) {
                return { ok: false, reason: "secret_readback_mismatch", items };
            }
        } else if (found) {
            return { ok: false, reason: "secret_readback_mismatch", items };
        }
    }
    return { ok: true, reason: "ok", items };
}

export async function bindCardsSecretSlots(options: {
    updates: Partial<Record<CardsSecretSlot, string>>;
    host?: any;
    fetchFn?: typeof fetch;
    plugin?: SecretPluginHost;
    /** 单次 setSecrets 写入超时（毫秒），默认 CARDS_SECRET_FETCH_TIMEOUT_MS。 */
    timeoutMs?: number;
}): Promise<{ ok: boolean; readOnlyFallback: boolean; reason: string }> {
    const entries = Object.entries(options.updates).filter(
        (pair): pair is [CardsSecretSlot, string] => typeof pair[0] === "string" && typeof pair[1] === "string",
    );
    if (entries.length === 0) {
        return { ok: true, readOnlyFallback: false, reason: "no_changes" };
    }

    const host = options.host ?? (typeof window !== "undefined" ? (window as any) : {});
    const isReadOnly =
        host?.isReadOnly === true ||
        host?.siyuan?.isReadOnly === true ||
        host?.isAdmin === false ||
        host?.settingsWindow === true ||
        host?.openInWindow === true;

    if (isReadOnly) {
        return { ok: false, readOnlyFallback: true, reason: "readonly_or_non_admin" };
    }

    const queueKey = (host && typeof host === "object") ? (host as object) : fallbackQueueOwner;
    const prev = singleFlightQueues.get(queueKey) || Promise.resolve();
    const run = prev.catch(() => {}).then(async () => {
        const fetchImpl = options.fetchFn || host?.fetch || (typeof fetch === "function" ? fetch : null);
        if (!fetchImpl) {
            return { ok: false, readOnlyFallback: true, reason: "fetch_unavailable" };
        }

        const existingItems: SecretItemRecord[] = Array.isArray(host?.siyuan?.config?.secrets?.items)
            ? host.siyuan.config.secrets.items
                .filter(Boolean)
                .map((it: any) => ({
                    name: it.name || it.key || "",
                    value: typeof it.value === "string" ? it.value : "",
                    allowedHosts: it.allowedHosts ?? null,
                }))
            : [];

        const nextItems = [...existingItems];
        for (const [slot, val] of entries) {
            const idx = nextItems.findIndex((it) => it.name === slot);
            if (!val) {
                if (idx >= 0) nextItems.splice(idx, 1);
            } else {
                const record: SecretItemRecord = {
                    name: slot,
                    value: val,
                    allowedHosts: idx >= 0 ? (nextItems[idx].allowedHosts ?? null) : null,
                };
                if (idx >= 0) nextItems[idx] = record;
                else nextItems.push(record);
            }
        }

        let resp: Response;
        const controller = typeof AbortController === "function" ? new AbortController() : null;
        const timeoutMs = Number.isFinite(options.timeoutMs) && (options.timeoutMs ?? 0) > 0
            ? options.timeoutMs!
            : CARDS_SECRET_FETCH_TIMEOUT_MS;
        let timedOut = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        if (controller) {
            timer = setTimeout(() => {
                timedOut = true;
                controller.abort();
            }, timeoutMs);
        }
        try {
            try {
                resp = await fetchImpl("/api/setting/setSecrets", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ items: nextItems }),
                    ...(controller ? { signal: controller.signal } : {}),
                });
            } catch (err) {
                return {
                    ok: false,
                    readOnlyFallback: true,
                    reason: timedOut ? "request_timeout" : (err instanceof Error ? err.message : "network_error"),
                };
            }
        } finally {
            if (timer) clearTimeout(timer);
        }

        if (resp.status === 401 || resp.status === 403) {
            return { ok: false, readOnlyFallback: true, reason: `http_${resp.status}` };
        }
        if (!resp.ok) {
            return { ok: false, readOnlyFallback: false, reason: `http_${resp.status}` };
        }

        let json: { code?: number; msg?: string; data?: unknown } | null = null;
        try {
            const cloned = typeof resp.clone === "function" ? resp.clone() : resp;
            json = await cloned.json() as { code?: number; msg?: string; data?: unknown };
        } catch {
            // 响应不可解析 = 无法证明落库
            return { ok: false, readOnlyFallback: false, reason: "secret_unverified" };
        }
        if (typeof json?.code === "number" && json.code !== 0) {
            return {
                ok: false,
                readOnlyFallback: json.code === 401 || json.code === 403,
                reason: json.msg || `api_code_${json.code}`,
            };
        }
        // 写后核验只认服务端回显的 data.items：绝不拿「刚 POST 的请求体」回读自证
        const verification = verifySecretBindReadback(json?.data, options.updates);
        if (verification.items && host?.siyuan?.config) {
            if (!host.siyuan.config.secrets) host.siyuan.config.secrets = { items: [] };
            host.siyuan.config.secrets.items = verification.items;
        }
        if (!verification.ok) {
            return { ok: false, readOnlyFallback: false, reason: verification.reason };
        }
        return { ok: true, readOnlyFallback: false, reason: "ok" };
    });

    singleFlightQueues.set(queueKey, run);
    return run;
}
