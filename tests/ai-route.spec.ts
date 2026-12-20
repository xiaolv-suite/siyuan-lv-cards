// 第二波：闪卡去向标签不再按 aiMode 猜「思源内置 AI」，改用 describeAiRoute 真实链。
import { afterEach, describe, expect, it } from "vitest";
import {
    cardsAiCallConfig,
    describeCardsAiRoute,
    isLocalAiEndpoint,
    labelFromRoutePlan,
    resolveCardsAiEligibility,
} from "../src/core/ai-route";
import type { AiRoutePlan } from "../src/libs/lv-ai-router";

afterEach(() => {
    try { localStorage.clear(); } catch { /* node 环境无 storage */ }
});

describe("闪卡 AI 去向标签", () => {
    it("labelFromRoutePlan：首跳/后续/出机标记与阻断原因", () => {
        const plan = {
            hops: [
                { tierName: "思源内核智能体" },
                { tierName: "本地 Ollama" },
                { tierName: "离线规则兜底" },
            ],
            leavesDevice: true,
            summary: "思源内核智能体 → 本地 Ollama → 离线规则兜底",
        } as unknown as AiRoutePlan;
        const info = labelFromRoutePlan(plan);
        expect(info.first).toBe("思源内核智能体");
        expect(info.rest).toBe("本地 Ollama → 离线规则兜底");
        expect(info.label).toContain("→");
        expect(info.label).toContain("含外发");
        expect(info.blockedReason).toBeUndefined();

        const blocked = {
            hops: [],
            blocked: [{ blockedReason: "已开启「仅允许思源本体 AI」：外部通道被拦截" }],
            leavesDevice: false,
            summary: "无可用通道",
        } as unknown as AiRoutePlan;
        expect(labelFromRoutePlan(blocked).blockedReason).toContain("仅允许思源本体 AI");
    });

    it("siyuan 模式给出真实瀑布链，而不是写死「思源内置 AI」", () => {
        const info = describeCardsAiRoute({ aiMode: "siyuan", aiEndpoint: "" });
        expect(info.first).toBe("思源内核智能体");
        expect(info.label).toContain("→");
        expect(info.label).not.toBe("思源内置 AI");
    });

    it("custom 模式标明单跳直连（不经统一路由）", () => {
        const info = describeCardsAiRoute({ aiMode: "custom", aiEndpoint: "https://api.example.com/v1" });
        expect(info.label).toContain("直连");
        expect(info.leavesDevice).toBe(true);
        expect(info.first).not.toBe("思源内核智能体");
    });
});

describe("AI 资格判定（按真实去向，不再只看思源 openAI.apiKey）", () => {
    /** 构造只读路由计划：hops/blocked 的最小形状 */
    function planOf(hops: { provider: string; configured?: boolean | null; requiresKey?: boolean; egress?: string }[]): AiRoutePlan {
        return {
            hops: hops.map(h => ({
                provider: h.provider,
                requiresKey: h.requiresKey ?? false,
                configured: h.configured ?? null,
                egress: h.egress ?? "third_party",
                leavesDevice: (h.egress ?? "third_party") !== "local",
                tierName: h.provider,
            })),
            blocked: [],
            leavesDevice: true,
            summary: hops.map(h => h.provider).join(" → "),
        } as unknown as AiRoutePlan;
    }

    it("本机端点判定：只认回环/本机名，局域网 IP 仍算外部", () => {
        for (const ep of ["http://localhost:11434", "http://127.0.0.1:1234/v1", "https://foo.localhost", "0.0.0.0:8080"]) {
            expect(isLocalAiEndpoint(ep), ep).toBe(true);
        }
        for (const ep of ["https://api.openai.com/v1", "http://192.168.1.20:6806", "", "not a url"]) {
            expect(isLocalAiEndpoint(ep), ep).toBe(false);
        }
    });

    it("custom + 本机端点：**免 Key** 也判可用（AI 死锁修复）", () => {
        const local = resolveCardsAiEligibility({ aiMode: "custom", aiEndpoint: "http://127.0.0.1:11434/v1", aiKey: "" });
        expect(local.configured).toBe(true);
        expect(local.requiresKey).toBe(false);
        expect(local.local).toBe(true);
    });

    it("custom + 远端端点缺 Key：判未配置（key-missing）", () => {
        const remote = resolveCardsAiEligibility({ aiMode: "custom", aiEndpoint: "https://api.example.com/v1", aiKey: "" });
        expect(remote.configured).toBe(false);
        expect(remote.reason).toBe("key-missing");
        expect(remote.requiresKey).toBe(true);
    });

    it("custom + 远端端点有 Key（或已绑定安全槽）：判可用", () => {
        const withKey = resolveCardsAiEligibility({ aiMode: "custom", aiEndpoint: "https://api.example.com/v1", aiKey: "sk-x" });
        expect(withKey.configured).toBe(true);
        const bound = resolveCardsAiEligibility(
            { aiMode: "custom", aiEndpoint: "https://api.example.com/v1", aiKeyConfigured: true },
            { hasKey: true },
        );
        expect(bound.configured).toBe(true);
    });

    it("custom 未填端点：endpoint-missing，不发起请求", () => {
        const res = resolveCardsAiEligibility({ aiMode: "custom", aiEndpoint: "  " });
        expect(res.configured).toBe(false);
        expect(res.reason).toBe("endpoint-missing");
    });

    it("siyuan：3.9 多 Provider 可用即判已配置（旧口径只看 openAI.apiKey 会锁死）", () => {
        const res = resolveCardsAiEligibility(
            { aiMode: "siyuan" },
            { hasSiyuanKey: true, plan: planOf([{ provider: "siyuan" }]) },
        );
        expect(res.configured).toBe(true);
        expect(res.label).toContain("siyuan");
    });

    it("siyuan：共享路由里有已配置的外部通道（用户 Key/公用池）也判可用", () => {
        const res = resolveCardsAiEligibility(
            { aiMode: "siyuan" },
            { hasSiyuanKey: false, plan: planOf([{ provider: "siyuan" }, { provider: "user_custom", configured: true, requiresKey: true }]) },
        );
        expect(res.configured).toBe(true);
        expect(res.requiresKey).toBe(true);
    });

    it("siyuan：默认值里的 Ollama 不算已配置（用户没保存过路由配置）", () => {
        const res = resolveCardsAiEligibility(
            { aiMode: "siyuan" },
            { hasSiyuanKey: false, routerConfigSaved: false, plan: planOf([{ provider: "siyuan" }, { provider: "ollama", egress: "local" }]) },
        );
        expect(res.configured).toBe(false);
        expect(res.reason).toBe("no-online-route");
    });

    it("siyuan：仅宿主共享槽有 Key（无显式 key、无注入 plan）→ 带 source 识别 user_custom 已配置", () => {
        const prev = (window as any).__LV_SECRET_PLUGIN__;
        try {
            (window as any).__LV_SECRET_PLUGIN__ = {
                getSecret: (slot: string) => slot === "lv_ai_secret_tier2_apikey" ? "sk-shared-host-key" : "",
            };
            localStorage.setItem("lv_ai_router_config_v1", JSON.stringify({
                enableSiyuan: true,
                enableRuleFallback: true,
                publicFree: { enabled: false },
                ollama: { enabled: false },
                userCustom: { baseUrl: "https://api.example.com/v1", model: "deepseek-chat" },
            }));
            const elig = resolveCardsAiEligibility({ aiMode: "siyuan" }, {});
            expect(elig.configured).toBe(true);
            expect(elig.reason).toBe("ok");
            expect(elig.requiresKey).toBe(true);
            const route = describeCardsAiRoute({ aiMode: "siyuan" });
            expect(route.label).toContain("自配商用 Key");
        } finally {
            if (prev === undefined) delete (window as any).__LV_SECRET_PLUGIN__;
            else (window as any).__LV_SECRET_PLUGIN__ = prev;
        }
    });

    it("siyuan：用户显式保存过路由配置且启用本机 Ollama → 纯本地可用、免 Key", () => {
        const res = resolveCardsAiEligibility(
            { aiMode: "siyuan" },
            { hasSiyuanKey: false, routerConfigSaved: true, plan: planOf([{ provider: "ollama", egress: "local" }]) },
        );
        expect(res.configured).toBe(true);
        expect(res.local).toBe(true);
        expect(res.requiresKey).toBe(false);
    });
});

describe("topic#136：custom 缺配置时自动回退思源内置 AI（单一事实源）", () => {
    const REMOTE = "https://open.bigmodel.cn/api/paas/v4/chat/completions";
    const LOCAL = "http://127.0.0.1:11434/v1";
    function planOf(hops: { provider: string; configured?: boolean | null; requiresKey?: boolean; egress?: string }[]): AiRoutePlan {
        return {
            hops: hops.map(h => ({
                provider: h.provider,
                requiresKey: h.requiresKey ?? false,
                configured: h.configured ?? null,
                egress: h.egress ?? "third_party",
                leavesDevice: (h.egress ?? "third_party") !== "local",
                tierName: h.provider,
            })),
            blocked: [],
            leavesDevice: true,
            summary: hops.map(h => h.provider).join(" → "),
        } as unknown as AiRoutePlan;
    }

    it("custom 远端缺 Key + 思源内置可用 → 自动回退 siyuan，configured/reason ok 并标出回退事实", () => {
        const res = resolveCardsAiEligibility(
            { aiMode: "custom", aiEndpoint: REMOTE, aiKey: "", aiModel: "glm-4-flash" },
            { hasKey: false, hasSiyuanKey: true },
        );
        expect(res.configured).toBe(true);
        expect(res.reason).toBe("ok");
        expect(res.effectiveMode).toBe("siyuan");
        expect(res.autoFallback).toBe(true);
        expect(res.fallbackReason).toBe("key-missing");
        expect(res.requiresKey).toBe(false);
        expect(res.local).toBe(false);
        expect(res.label).toContain("自动使用思源内置 AI");
        expect(res.label).toContain("缺 Key");
    });

    it("custom 未填端点 + 思源内置可用 → 同样自动回退，原因是 endpoint-missing", () => {
        const res = resolveCardsAiEligibility(
            { aiMode: "custom", aiEndpoint: "   ", aiKey: "" },
            { hasSiyuanKey: true },
        );
        expect(res.configured).toBe(true);
        expect(res.reason).toBe("ok");
        expect(res.effectiveMode).toBe("siyuan");
        expect(res.autoFallback).toBe(true);
        expect(res.fallbackReason).toBe("endpoint-missing");
        expect(res.label).toContain("自动使用思源内置 AI");
        expect(res.label).toContain("未填写");
    });

    it("custom 不可用且思源内置也不可用 → 保持原 reason 与未配置，不虚报可用", () => {
        const noKey = resolveCardsAiEligibility(
            { aiMode: "custom", aiEndpoint: REMOTE, aiKey: "" },
            { hasKey: false, hasSiyuanKey: false },
        );
        expect(noKey.configured).toBe(false);
        expect(noKey.reason).toBe("key-missing");
        expect(noKey.effectiveMode).toBe("custom");
        expect(noKey.autoFallback).toBeFalsy();

        const noEndpoint = resolveCardsAiEligibility(
            { aiMode: "custom", aiEndpoint: "" },
            { hasSiyuanKey: false },
        );
        expect(noEndpoint.configured).toBe(false);
        expect(noEndpoint.reason).toBe("endpoint-missing");
        expect(noEndpoint.effectiveMode).toBe("custom");
        expect(noEndpoint.autoFallback).toBeFalsy();
    });

    it("custom 本机端点免 Key / custom 有 Key：即使内置可用也仍走 custom 直连", () => {
        const local = resolveCardsAiEligibility(
            { aiMode: "custom", aiEndpoint: LOCAL, aiKey: "" },
            { hasSiyuanKey: true },
        );
        expect(local.configured).toBe(true);
        expect(local.effectiveMode).toBe("custom");
        expect(local.autoFallback).toBeFalsy();
        expect(local.local).toBe(true);

        const withKey = resolveCardsAiEligibility(
            { aiMode: "custom", aiEndpoint: REMOTE, aiKey: "sk-x" },
            { hasKey: true, hasSiyuanKey: true },
        );
        expect(withKey.configured).toBe(true);
        expect(withKey.effectiveMode).toBe("custom");
        expect(withKey.autoFallback).toBeFalsy();
    });

    it("显式 siyuan 模式原逻辑不变（不会标成 autoFallback）", () => {
        const ok = resolveCardsAiEligibility(
            { aiMode: "siyuan" },
            { hasSiyuanKey: true, plan: planOf([{ provider: "siyuan" }]) },
        );
        expect(ok.configured).toBe(true);
        expect(ok.effectiveMode).toBe("siyuan");
        expect(ok.autoFallback).toBeFalsy();

        const none = resolveCardsAiEligibility(
            { aiMode: "siyuan" },
            { hasSiyuanKey: false, routerConfigSaved: false, plan: planOf([{ provider: "siyuan" }, { provider: "ollama", egress: "local" }]) },
        );
        expect(none.configured).toBe(false);
        expect(none.reason).toBe("no-online-route");
        expect(none.autoFallback).toBeFalsy();
    });

    it("describeCardsAiRoute：自动回退返回思源真实路由链 + 回退说明，不再谎报直连 custom 端点", () => {
        const info = describeCardsAiRoute(
            { aiMode: "custom", aiEndpoint: REMOTE, aiModel: "glm-4-flash" },
            { hasSiyuanKey: true },
        );
        expect(info.effectiveMode).toBe("siyuan");
        expect(info.autoFallback).toBe(true);
        expect(info.fallbackReason).toBe("key-missing");
        expect(info.first).toBe("思源内核智能体");
        expect(info.label).toContain("自动使用思源内置 AI");
        expect(info.label).toContain("缺 Key");
        expect(info.label).not.toContain("直连该端点");

        const endpointMissing = describeCardsAiRoute(
            { aiMode: "custom", aiEndpoint: "  ", aiModel: "glm-4-flash" },
            { hasSiyuanKey: true },
        );
        expect(endpointMissing.autoFallback).toBe(true);
        expect(endpointMissing.fallbackReason).toBe("endpoint-missing");
        expect(endpointMissing.label).toContain("自动使用思源内置 AI");

        // 调用方直接传有效模式（宿主已算过资格）也走同一口径
        const byMode = describeCardsAiRoute(
            { aiMode: "custom", aiEndpoint: REMOTE, aiModel: "glm-4-flash" },
            { effectiveMode: "siyuan" },
        );
        expect(byMode.autoFallback).toBe(true);
        expect(byMode.label).not.toContain("直连该端点");

        // custom 可用时仍如实写直连
        const direct = describeCardsAiRoute(
            { aiMode: "custom", aiEndpoint: REMOTE, aiModel: "glm-4-flash" },
            { hasKey: true, hasSiyuanKey: true },
        );
        expect(direct.effectiveMode).toBe("custom");
        expect(direct.autoFallback).toBeFalsy();
        expect(direct.label).toContain("直连该端点");
    });

    it("cardsAiCallConfig：回退时只传 mode=siyuan，不带 custom 端点/Key/模型/备用端点", () => {
        const fallbackEligibility = resolveCardsAiEligibility(
            { aiMode: "custom", aiEndpoint: REMOTE, aiKey: "" },
            { hasSiyuanKey: true },
        );
        const fallbackCfg = cardsAiCallConfig(
            { aiEndpoint: REMOTE, aiModel: "glm-4-flash" },
            fallbackEligibility,
            { apiKey: "sk-secret", fallbackEndpoint: "https://fb.example/v1", fallbackApiKey: "fb-key", fallbackModel: "fb-model" },
        );
        expect(fallbackCfg).toEqual({ mode: "siyuan", endpoint: "", apiKey: "", model: "" });
        expect(fallbackCfg).not.toHaveProperty("fallbackEndpoint");

        const customEligibility = resolveCardsAiEligibility(
            { aiMode: "custom", aiEndpoint: REMOTE, aiKey: "sk-live" },
            { hasKey: true, hasSiyuanKey: true },
        );
        const customCfg = cardsAiCallConfig(
            { aiEndpoint: REMOTE, aiModel: "glm-4-flash" },
            customEligibility,
            { apiKey: "sk-live", fallbackEndpoint: "https://fb.example/v1" },
        );
        expect(customCfg).toMatchObject({
            mode: "custom",
            endpoint: REMOTE,
            apiKey: "sk-live",
            model: "glm-4-flash",
            fallbackEndpoint: "https://fb.example/v1",
        });
    });
});
