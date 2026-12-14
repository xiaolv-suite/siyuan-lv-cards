/**
 * 闪卡 AI 去向标签（第二波）：只读复用 `describeAiRoute` 的真实尝试链，
 * UI 不得再按 `aiMode` 自行猜「思源内置 AI」。零网络、零配置写入。
 */
import { describeAiRoute, loadAiRouterConfig, LV_AI_ROUTER_STORAGE_KEY, type AiRoutePlan } from "@/libs/lv-ai-router";
import { resolveLvAiDestinationLabel } from "@/libs/lv-notice-kit";

export interface CardsAiRouteLabel {
    /** 一行完整去向（首跳 → …，带出机标记） */
    label: string;
    /** 首跳名称（端点或通道名） */
    first: string;
    /** 后续可能降级的通道 */
    rest: string;
    leavesDevice: boolean;
    /** 整链被策略阻断时的原因（不承诺任何后备） */
    blockedReason?: string;
}

/** 纯函数：把只读计划转成标签；便于单测 */
export function labelFromRoutePlan(plan: AiRoutePlan): CardsAiRouteLabel {
    const names = plan.hops.map(h => h.tierName);
    const egress = plan.leavesDevice ? "（含外发）" : "（纯本地）";
    return {
        label: names.length > 0 ? `${names.join(" → ")}${egress}` : plan.summary,
        first: names[0] ?? plan.summary,
        rest: names.slice(1).join(" → "),
        leavesDevice: plan.leavesDevice,
        blockedReason: names.length === 0 ? (plan.blocked[0]?.blockedReason ?? plan.summary) : undefined,
    };
}

/**
 * 本机端点判定（localhost 族）：这些端点由用户自己的机器承载，不需要 API Key。
 * 只认回环/本机名，不含局域网 IP（192.168.x.x 等仍按外部端点要求 Key）。
 */
export function isLocalAiEndpoint(endpoint: string): boolean {
    const raw = String(endpoint ?? "").trim();
    if (!raw) return false;
    let host = "";
    try {
        host = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`).hostname.toLowerCase();
    } catch {
        return false;
    }
    const bare = host.replace(/^\[|\]$/g, "");
    return bare === "localhost" || bare === "127.0.0.1" || bare === "::1" || bare === "0.0.0.0" || bare.endsWith(".localhost");
}

export type CardsAiEligibilityReason = "ok" | "endpoint-missing" | "key-missing" | "no-online-route";

export interface CardsAiEligibility {
    /** 是否可以发起本次请求（含本地免 Key / 共享路由存在已配置通道） */
    configured: boolean;
    reason: CardsAiEligibilityReason;
    /** 一行真实去向（等同 describeCardsAiRoute().label） */
    label: string;
    /** 该配置是否要求 API Key（本机端点=false） */
    requiresKey: boolean;
    /** 纯本地：端点在本机，不出设备 */
    local: boolean;
}

/** 用户是否显式保存过 AI 路由配置（未保存=仍用默认值，不能把默认 Ollama 当成已配置） */
export function hasSavedAiRouterConfig(): boolean {
    try {
        if (typeof localStorage === "undefined") return false;
        return Boolean(localStorage.getItem(LV_AI_ROUTER_STORAGE_KEY));
    } catch {
        return false;
    }
}

/**
 * 资格判定单一事实源（AI 死锁修复）：
 * - custom：有端点即可，**本机端点免 Key**（Ollama/LM Studio/vLLM 本机实例），远端端点才要求 Key；
 * - siyuan：不再只看思源 `config.ai.openAI.apiKey`（3.9 多 Provider 架构下恒 false 会锁死向导），
 *   而是按 `describeAiRoute()` 的真实尝试链判定：链路上存在「确实配置过」的通道即视为可用。
 *   默认值里的 Ollama 不算（用户没保存过路由配置时不做乐观承诺），避免开箱即错判「已配置」。
 *
 * 纯函数（路由计划可由调用方注入），node 可单测；不发请求、不写配置。
 */
export function resolveCardsAiEligibility(
    settings: { aiMode?: string; aiEndpoint?: string; aiKey?: string; aiKeyConfigured?: boolean },
    facts: { hasKey?: boolean; hasSiyuanKey?: boolean; plan?: AiRoutePlan; routerConfigSaved?: boolean } = {},
): CardsAiEligibility {
    if (settings.aiMode === "custom") {
        const endpoint = String(settings.aiEndpoint ?? "").trim();
        const local = isLocalAiEndpoint(endpoint);
        // 只认真实传入的 Key（明文或已解析的槽位值）。`aiKeyConfigured` 是持久化声明而非实时状态，
        // 不能作为放行依据（topic#108）；调用方需要声明兜底时通过 facts.hasKey 显式传入。
        const hasKey = facts.hasKey ?? Boolean(String(settings.aiKey ?? "").trim());
        const label = endpoint
            ? `${resolveLvAiDestinationLabel({ channel: "custom", endpoint }).label}（本次直连该端点，不经统一路由）`
            : "未填写自定义端点（不会发起请求）";
        if (!endpoint) {
            return { configured: false, reason: "endpoint-missing", label, requiresKey: false, local: false };
        }
        if (!local && !hasKey) {
            return { configured: false, reason: "key-missing", label, requiresKey: true, local: false };
        }
        return { configured: true, reason: "ok", label, requiresKey: !local, local };
    }

    const plan = facts.plan ?? describeAiRoute(loadAiRouterConfig(), {});
    const routerConfigSaved = facts.routerConfigSaved ?? hasSavedAiRouterConfig();
    const attemptable = plan.hops.filter(hop => hop.provider !== "rule_fallback");
    // 正向信号：只有「确实配置过」的通道才算可用（siyuan=本体内 AI 可用；user_custom=有 Key；public_free=显式启用；ollama=用户保存过路由配置）
    const configuredHops = attemptable.filter(hop => {
        switch (hop.provider) {
            case "siyuan":
                return facts.hasSiyuanKey === true || hop.configured === true;
            case "user_custom":
            case "public_free":
                return hop.configured === true;
            case "ollama":
                return routerConfigSaved;
            default:
                return hop.configured === true;
        }
    });
    const label = plan.summary;
    if (configuredHops.length > 0) {
        return {
            configured: true,
            reason: "ok",
            label,
            requiresKey: configuredHops.some(hop => hop.requiresKey),
            local: configuredHops.every(hop => hop.egress === "local"),
        };
    }
    return { configured: false, reason: "no-online-route", label, requiresKey: false, local: false };
}

/**
 * 按闪卡设置给出真实去向：custom 为单跳直连（不经统一路由），siyuan 为共享路由瀑布链。
 * 路由层可能因「仅思源模式 / 公用池关闭 / 缺 Key」把某些通道放进 blocked，这里不把它们算作会尝试。
 *
 * custom 的「是否离开设备」必须与 `resolveCardsAiEligibility` 共用 `isLocalAiEndpoint`：
 * 本机 Ollama / LM Studio / vLLM 实例（localhost 族）直连不出设备，若这里恒 `leavesDevice:true`，
 * consent 面板会对本机通道误报「可能离开本机」。同时把模型名纳入标签（空则标「未指定模型」），
 * 让用户在看板/同意面板都能确认这次到底发给哪个模型。
 */
export function describeCardsAiRoute(settings: { aiMode?: string; aiEndpoint?: string; aiModel?: string }): CardsAiRouteLabel {
    const endpoint = String(settings.aiEndpoint ?? "").trim();
    if (settings.aiMode === "custom") {
        if (!endpoint) {
            return { label: "未填写自定义端点（不会发起请求）", first: "未配置端点", rest: "", leavesDevice: false };
        }
        const dest = resolveLvAiDestinationLabel({ channel: "custom", endpoint });
        const local = isLocalAiEndpoint(endpoint);
        const model = String(settings.aiModel ?? "").trim() || "未指定模型";
        const egress = local ? "本机直连 · 不离开设备" : "外部通道 · 内容会离开本机";
        return {
            label: `${dest.label}（本次直连该端点，不经统一路由） · 模型 ${model} · ${egress}`,
            first: dest.label,
            rest: "",
            leavesDevice: !local,
        };
    }
    try {
        return labelFromRoutePlan(describeAiRoute(loadAiRouterConfig(), {}));
    } catch {
        return { label: "去向暂不可用（读取路由配置失败）", first: "不可用", rest: "", leavesDevice: false };
    }
}
