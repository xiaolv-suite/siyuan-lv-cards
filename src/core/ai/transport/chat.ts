/**
 * AI 调用层（M2·FR7）：双 provider。
 * - siyuan：思源内置 AI 配置（/api/ai/chatGPT，端点形状 🧪 真机校验，宽容解析）
 * - custom：OpenAI 兼容 /chat/completions（用户自配 endpoint/key/model）
 * AQ-14：外部可传入 AbortSignal（向导关闭/换源即取消），请求级 15s 超时。
 * AQ-15：fallback 仅对可恢复错误（网络/5xx/429）生效；401/配额/4xx/取消/解析错误直接给原因。
 */
import { AICanceledError, AIHttpError, extractAIErrorCode, isAICanceled, isRecoverableAIError, parseRetryAfter } from "./errors";
import { classifyAiFailure, nextLadderStep, isTerminalAiClass, failureActionFor, type LadderStep } from "../generation/degradation";
import { RequestError, requestWithPolicy } from "@/libs/request";
import { lvAi, assertLvAiChannelAllowed, resolveLvAiDestinationLabel, LvAiPolicyBlockedError } from "@/libs/lv-notice-kit";
import { getSharedAiRouter } from "@/libs/lv-ai-router";
import { isLocalAiEndpoint } from "../governance/route";

/**
 * 本机端点免 Key 旁路的占位密钥（3.9 本地 Ollama / LM Studio）：
 * 统一网关 `lvAi.chat` 要求非空 key 才发请求，本机服务并不校验密钥。
 * 该值只存在于本次请求的参数里——绝不写回共享配置（不调 `lvAi.setConfig`）、绝不写入设置/存储。
 */
export const LOCAL_KEYLESS_PLACEHOLDER_KEY = "lv-local";

// 错误分类从零依赖模块再导出（单测不经 siyuan 包解析；调用方仍从 @/api/ai 引入）
export { AICanceledError, AIHttpError, extractAIErrorCode, isAICanceled, isRecoverableAIError, parseRetryAfter, LvAiPolicyBlockedError };
// BU-28 阶梯分类/决策随调用层暴露（向导/审计可呈现实际降级路径）
export { classifyAiFailure, nextLadderStep, failureActionFor, isTerminalAiClass };
export type { LadderStep, AiFailureClass, AiFailureAction } from "../generation/degradation";

export function describeAiDestination(cfg: { mode?: string; endpoint?: string }) {
    return resolveLvAiDestinationLabel({
        channel: cfg?.mode === "siyuan" ? "siyuan" : "custom",
        endpoint: cfg?.mode === "siyuan" ? "/api/ai/chat" : (cfg?.endpoint || ""),
    });
}

export interface AIConfig {
    mode: "siyuan" | "custom";
    endpoint: string;
    apiKey: string;
    model: string;
    /** 备用端点（300 回退链）：主端点失败时自动切换（仅 custom 模式） */
    fallbackEndpoint?: string;
    fallbackApiKey?: string;
    fallbackModel?: string;
}

export interface AICallOptions {
    /** 取消信号：abort 后不触发 fallback、不写回调用方 */
    signal?: AbortSignal;
    /** 实际使用的 provider 回调（界面可提示「已切换备用端点」） */
    onProvider?: (provider: "primary" | "fallback") => void;
    /** BU-28：阶梯决策回调——转备用发生时携带实际路径/费用提示（界面不静默 fallback 的验收点） */
    onDegradation?: (step: LadderStep) => void;
    /** 请求超时毫秒，默认 15000 */
    timeoutMs?: number;
    /** 允许第 5 级本地规则草稿作为结果返回（调用方必须显式标注，不能当作 AI 成功） */
    allowOfflineDraft?: boolean;
    /** 草稿来源回调：仅在返回离线草稿时触发，界面据此显示「离线草稿，非 AI 生成」 */
    onOfflineDraft?: (info: AIOfflineDraftInfo) => void;
}

/** 第 5 级离线规则草稿来源信息 */
export interface AIOfflineDraftInfo {
    provider: string;
}

export function normalizeEndpoint(url: string): string {
    let clean = (url ?? "").trim().replace(/\/+$/, "");
    if (clean.toLowerCase().endsWith("/chat/completions")) {
        clean = clean.slice(0, -"/chat/completions".length).replace(/\/+$/, "");
    }
    return clean;
}

export async function aiChat(cfg: AIConfig, system: string, user: string, opts: AICallOptions = {}): Promise<string> {
    // AbortSignal 可能在调用前已触发；必须在创建 fetch/回退链前立即短路。
    // 否则 chatCompletions 只监听未来 abort 事件，会把已取消请求发送出去。
    if (opts.signal?.aborted) {
        throw new AICanceledError();
    }
    if (cfg.mode === "custom") {
        if (!cfg.endpoint) {
            throw new Error("custom endpoint is empty");
        }
        try {
            return await chatCompletions(cfg, system, user, opts);
        } catch (e) {
            // 取消优先：主请求失败与切换备用之间的空档也必须停手，绝不把备用请求发出去。
            if (opts.signal?.aborted || isAICanceled(e)) {
                throw new AICanceledError();
            }
            // BU-28 阶梯决策（主端点不重试，maxPrimaryAttempts=1 维持既有行为）：
            // 可重试类（网络/5xx/限流）→ 已配置备用则转备用；终止类（401/配额/隐私/解析/取消）直接给原因
            const fb = cfg.fallbackEndpoint ? normalizeEndpoint(cfg.fallbackEndpoint) : "";
            const step = nextLadderStep(classifyAiFailure(e), { maxPrimaryAttempts: 1, hasFallback: Boolean(fb) && fb !== normalizeEndpoint(cfg.endpoint) }, 1);
            if (step.action === "try-fallback") {
                try {
                    const text = await chatCompletions(
                        // 备用端点未单独配 Key 时沿用主 Key（不再依赖写穿共享配置来“顺带”带上 Key）
                        { ...cfg, endpoint: fb, apiKey: cfg.fallbackApiKey || cfg.apiKey, model: cfg.fallbackModel || cfg.model },
                        system, user,
                        { ...opts, signal: opts.signal, onProvider: undefined },
                    );
                    opts.onProvider?.("fallback");
                    opts.onDegradation?.(step);
                    return text;
                } catch (e2) {
                    // 取消可能发生在主请求失败、备用请求开始或备用请求进行中；
                    // 保留取消错误，不能把它包装成可恢复的组合失败。
                    if (opts.signal?.aborted || isAICanceled(e2)) {
                        throw new AICanceledError();
                    }
                    throw new Error(
                        `AI fail: primary (${describe(e)}) | fallback (${describe(e2)})`,
                    );
                }
            }
            throw e;
        }
    }
    // siyuan 内置 AI / 全生态智能降级中枢（纯异步调度，严禁使用 fetchSyncPost 阻塞全屏）
    if (opts.signal?.aborted) {
        throw new AICanceledError();
    }

    // 1. 优先调用小驴生态智能路由（思源智能体 -> 用户Key -> 本地Ollama -> 免密公用池）；严禁 RuleFallback 冒充 AI 成功
    //    第 5 级只是本地规则草稿：默认丢弃（保持原行为），调用方 allowOfflineDraft 时作为「离线草稿」原样返回
    let ruleDraft: { content: string; provider: string } | null = null;
    try {
        const router = getSharedAiRouter();
        const outcome = await router.chat({
            source: "siyuan-lv-cards",
            messages: [
                { role: "system", content: system },
                { role: "user", content: user },
            ],
            taskType: "question_gen",
            // topic#150 LV-B-07：透传外部取消信号，向导关闭/换源/分块中止时底层路由请求随之取消
            ...(opts.signal ? { signal: opts.signal } : {}),
        });
        if (opts.signal?.aborted) {
            throw new AICanceledError();
        }
        const isRuleFallback = outcome?.provider === "rule_fallback" || (outcome as any)?.tier === 5 || outcome?.isFallback === true;
        const outcomeContent = typeof outcome?.content === "string" ? outcome.content.trim() : "";
        if (outcomeContent) {
            if (outcome?.ok && !isRuleFallback) {
                return outcomeContent;
            }
            if (isRuleFallback) {
                ruleDraft = { content: outcomeContent, provider: "rule_fallback" };
            }
        }
        // SK4：路由以 ok:false 返回的额度耗尽/认证/隐私错误不能被吞掉后改走内核——
        // 否则最终只会暴露内核的网络错误，用户把「用量耗尽」误读成「临时网络失败」并反复重试。
        const outcomeError = typeof outcome?.error === "string" ? outcome.error : "";
        if (outcomeError && isTerminalAiClass(classifyAiFailure(new Error(outcomeError)).cls)) {
            throw new Error(outcomeError);
        }
    } catch (routerErr) {
        if (opts.signal?.aborted || isAICanceled(routerErr)) {
            throw new AICanceledError();
        }
        const cls = classifyAiFailure(routerErr).cls;
        if (isTerminalAiClass(cls)) throw routerErr;
    }

    // 2. 备用直接请求思源内核官方接口（纯原生 fetch，支持 v3.8+ agent 与标准 chat）
    if (opts.signal?.aborted) {
        throw new AICanceledError();
    }
    try {
        return await requestSiyuanKernel(system, user, opts);
    } catch (e) {
        if (opts.signal?.aborted || isAICanceled(e)) {
            throw new AICanceledError();
        }
        // 内核也不可用：仅当调用方明确允许时，才把第 5 级规则草稿作为结果交还并标记来源
        if (ruleDraft && opts.allowOfflineDraft) {
            opts.onOfflineDraft?.({ provider: ruleDraft.provider });
            return ruleDraft.content;
        }
        throw e;
    }
}

/** 直接调用思源内核 AI 接口（v3.8+ agent 优先，404 回落标准 chat） */
async function requestSiyuanKernel(system: string, user: string, opts: AICallOptions): Promise<string> {
    const timeoutMs = opts.timeoutMs !== undefined ? opts.timeoutMs : 30000;
    interface SiyuanAiResp {
        code?: number;
        msg?: string;
        data?: { content?: string; text?: string } | string;
        [key: string]: unknown;
    }
    const resp = await requestWithPolicy<SiyuanAiResp>(
        async (signal) => {
            if (typeof fetch === "function") {
                const fullPrompt = system ? `${system}\n\n${user}` : user;
                let res = await fetch("/api/ai/agent/chat", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        prompt: fullPrompt,
                        messages: [
                            { role: "system", content: system },
                            { role: "user", content: user },
                        ],
                    }),
                    signal,
                }).catch(() => null);

                if (!res || res.status === 404) {
                    res = await fetch("/api/ai/chat", {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({
                            prompt: fullPrompt,
                            messages: [
                                { role: "system", content: system },
                                { role: "user", content: user },
                            ],
                        }),
                        signal,
                    }).catch(() => null);
                }

                if (!res || !res.ok) throw new Error(`HTTP ${res?.status || "error"}`);
                return res.json() as Promise<SiyuanAiResp>;
            }
            throw new Error("异步网络请求通道不可用");
        },
        { timeoutMs, signal: opts.signal, readOnly: false },
    );
    if (opts.signal?.aborted) {
        throw new AICanceledError();
    }
    if (!resp || resp.code !== 0) {
        const status = Number(resp?.code);
        if (Number.isInteger(status) && status >= 400 && status <= 599) {
            throw new AIHttpError(status, extractAIErrorCode(resp?.data ?? resp));
        }
        const msg = String(resp?.msg ?? "").trim();
        if (/正在应用同步改动|处理或取消恢复结束后可继续编辑|applying\s*sync/i.test(msg)) {
            throw new Error("思源正在应用同步改动，请稍候重试");
        }
        throw new Error(msg || `AI 服务请求失败 (code=${resp?.code ?? "unknown"})`);
    }
    const d = resp.data;
    if (typeof d === "string") return d;
    return String(d?.content ?? d?.text ?? "");
}

function describe(e: unknown): string {
    return (e instanceof Error ? e.message : String(e ?? "")).slice(0, 200);
}

async function chatCompletions(cfg: AIConfig, system: string, user: string, opts: AICallOptions): Promise<string> {
    // 回退链可能在主请求失败与切换之间观察到取消；再次检查，避免已取消的
    // fallback 请求绕过已注册的 abort 监听而实际发出网络请求。
    if (opts.signal?.aborted) {
        throw new AICanceledError();
    }
    const hasExplicitKey = Boolean(cfg.apiKey && String(cfg.apiKey).trim());
    // 3.9 本机端点免 Key 旁路：资格判定（route.ts `resolveCardsAiEligibility`）承诺
    // 「本机端点不需要 Key」，但网关 `lvAi.chat` 只认非空 key，会以「未配置共享 API Key」直接拦截。
    // 因此本机端点 + 空 Key 时给本次请求一个占位 key：它只在本次调用栈内存在，
    // 不写回共享配置、不落入 settings.json / localStorage，也不代表用户配置了任何密钥。
    const localKeylessRequest = !hasExplicitKey && isLocalAiEndpoint(cfg.endpoint);
    const sharedCfg = !hasExplicitKey && !localKeylessRequest
        ? (lvAi.getConfig() as (ReturnType<typeof lvAi.getConfig> & { hasSecret?: boolean; apiKey?: string }) | null)
        : null;
    const usesSharedKey = !hasExplicitKey && Boolean(sharedCfg && (sharedCfg.apiKey || sharedCfg.hasSecret));
    const effectiveEndpoint = cfg.endpoint || sharedCfg?.endpoint || "";
    assertLvAiChannelAllowed({
        pluginId: "siyuan-lv-cards",
        source: "闪卡",
        channel: "custom",
        endpoint: effectiveEndpoint,
        usesSharedKey,
    });
    const timeoutMs = opts.timeoutMs !== undefined ? opts.timeoutMs : 90000;
    opts.onProvider?.("primary");
    try {
        // 全面接入统一 AI 网关 lvAi.chat（自动享受并发限流与 429 指数退避）
        // 注意：插件私有端点/Key 只用于本次请求，绝不写穿生态共享配置（lvAi.setConfig）
        return await requestWithPolicy(
            signal => {
                let requestApiKey = cfg.apiKey;
                if (localKeylessRequest) {
                    // 本机直连：用占位 key 通过网关的非空校验，本机服务不校验该值
                    requestApiKey = LOCAL_KEYLESS_PLACEHOLDER_KEY;
                } else if (!cfg.apiKey) {
                    const shared = lvAi.getConfig() as (ReturnType<typeof lvAi.getConfig> & { hasSecret?: boolean; apiKey?: string }) | null;
                    if (shared && (shared.apiKey || shared.hasSecret)) {
                        cfg = {
                            ...cfg,
                            endpoint: cfg.endpoint || shared.endpoint,
                            apiKey: shared.apiKey || "",
                            model: cfg.model || shared.model,
                        };
                        requestApiKey = cfg.apiKey;
                    }
                }

                return lvAi.chat({
                    source: "闪卡",
                    messages: [
                        { role: "system", content: system },
                        { role: "user", content: user },
                    ],
                    endpoint: cfg.endpoint,
                    apiKey: requestApiKey,
                    model: cfg.model || "gpt-4o-mini",
                    signal,
                    priority: "high",
                }).then(res => res.content, (err: any) => {
                    if (err instanceof AIHttpError) throw err;
                    const httpMatch = err?.message?.match(/HTTP (\d+)(?::\s*([\s\S]*))?/i);
                    if (httpMatch) {
                        const status = parseInt(httpMatch[1], 10);
                        let code: string | undefined;
                        if (httpMatch[2]) {
                            try {
                                const parsed = JSON.parse(httpMatch[2].trim());
                                code = extractAIErrorCode(parsed);
                            } catch { /* 非 JSON 错误响应忽略 */ }
                        }
                        throw new AIHttpError(status, code);
                    }
                    throw err;
                });
            },
            { timeoutMs, signal: opts.signal, readOnly: false },
        );
    } catch (e) {
        // 区分「调用方取消」与「超时」：前者不可恢复，后者按网络故障可 fallback/重试
        if (opts.signal?.aborted || isAICanceled(e)) {
            throw new AICanceledError();
        }
        if (e instanceof RequestError && e.category === "timeout") {
            throw new Error(`AI timeout after ${timeoutMs}ms`);
        }
        if ((e instanceof DOMException && e.name === "AbortError") || (e instanceof Error && e.name === "AbortError")) {
            // Native fetch may reject with AbortError before the policy wrapper
            // can classify it; this is a cancellation when it came from the
            // caller, otherwise a request deadline.
            if (opts.signal?.aborted) throw new AICanceledError();
            throw new Error(`AI timeout after ${timeoutMs}ms`);
        }
        throw e;
    }
}

// 解析/估算纯逻辑从 ai-parse 再导出（零依赖可单测；调用方 import 路径不变）
export { estimateTokens, parseCards } from "./parse";
