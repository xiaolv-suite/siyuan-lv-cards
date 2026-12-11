// 第二波：闪卡去向标签不再按 aiMode 猜「思源内置 AI」，改用 describeAiRoute 真实链。
import { afterEach, describe, expect, it } from "vitest";
import {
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
