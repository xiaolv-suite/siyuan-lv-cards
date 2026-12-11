// Wave 1 真机验收 AI P1/P2 修复（topic#101）：
// 1) 本机端点免 Key 必须在「真实请求层」成立（网关要求非空 key）→ 本次请求占位 key，不写穿配置；
// 2) consent 去向不再对本机端点误报「离开设备」，并显示模型名；
// 3) 属性拟题 fallback 参数透传（与 card-service 同口径）。
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { aiChat } from "../src/api/ai";
import { LOCAL_KEYLESS_PLACEHOLDER_KEY } from "../src/core/ai/transport/chat";
import { describeCardsAiRoute, isLocalAiEndpoint } from "../src/core/ai-route";
import { lvAi } from "../src/libs/lv-notice-kit";

const LOCAL_ENDPOINT = "http://127.0.0.1:11434/v1";
const REMOTE_ENDPOINT = "https://api.example.com/v1";

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    try { localStorage.clear(); } catch { /* node 环境无 storage */ }
});

describe("consent 去向标签：本机端点不误报离开设备", () => {
    it("本机端点 → leavesDevice=false，标签含模型名与本机直连结论", () => {
        expect(isLocalAiEndpoint(LOCAL_ENDPOINT)).toBe(true);
        const info = describeCardsAiRoute({ aiMode: "custom", aiEndpoint: LOCAL_ENDPOINT, aiModel: "qwen2.5:7b" });
        expect(info.leavesDevice).toBe(false);
        expect(info.label).toContain("本机直连 · 不离开设备");
        expect(info.label).toContain("qwen2.5:7b");
        expect(info.label).not.toContain("内容会离开本机");
        // 既有口径保留：仍是「本次直连该端点，不经统一路由」
        expect(info.label).toContain("直连");
        expect(info.first).not.toContain("不离开设备");
    });

    it("外部端点 → leavesDevice=true，标签含外发结论；未填模型显示「未指定模型」", () => {
        const info = describeCardsAiRoute({ aiMode: "custom", aiEndpoint: REMOTE_ENDPOINT, aiModel: "" });
        expect(info.leavesDevice).toBe(true);
        expect(info.label).toContain("外部通道 · 内容会离开本机");
        expect(info.label).toContain("未指定模型");
        expect(info.label).not.toContain("不离开设备");
    });

    it("端点为空时保持「不会发起请求」，不声明任何去向", () => {
        const info = describeCardsAiRoute({ aiMode: "custom", aiEndpoint: "   ", aiModel: "m" });
        expect(info.leavesDevice).toBe(false);
        expect(info.label).toContain("不会发起请求");
    });
});

describe("真实请求层：本机端点免 Key 旁路", () => {
    it("本机端点 + 空 Key → 本次请求带占位 key，不写共享配置", async () => {
        const chat = vi.spyOn(lvAi, "chat").mockResolvedValue({ content: "什么是主动回忆？" } as never);
        const setConfig = vi.spyOn(lvAi, "setConfig");

        const text = await aiChat(
            { mode: "custom", endpoint: LOCAL_ENDPOINT, apiKey: "", model: "qwen2.5:7b" },
            "system",
            "user",
        );

        expect(text).toBe("什么是主动回忆？");
        expect(chat).toHaveBeenCalledTimes(1);
        const arg = chat.mock.calls[0][0] as unknown as { apiKey?: string; endpoint?: string; model?: string };
        expect(arg.apiKey).toBe(LOCAL_KEYLESS_PLACEHOLDER_KEY);
        expect(String(arg.apiKey).trim()).not.toBe("");
        expect(arg.endpoint).toBe(LOCAL_ENDPOINT);
        expect(arg.model).toBe("qwen2.5:7b");
        // 占位 key 只在本次调用栈：绝不写穿生态共享配置
        expect(setConfig).not.toHaveBeenCalled();
    });

    it("非本机端点 + 空 Key → 不注入占位 key，仍走网关「未配置共享 API Key」原错误路径", async () => {
        const chat = vi.spyOn(lvAi, "chat").mockImplementation((async (opts: { apiKey?: string }) => {
            if (!String(opts?.apiKey ?? "").trim()) {
                throw new Error("[LvAiGateway] 未配置共享 API Key（请在任意小驴插件设置中配置）");
            }
            return { content: "ok" };
        }) as never);

        await expect(aiChat(
            { mode: "custom", endpoint: REMOTE_ENDPOINT, apiKey: "", model: "m" },
            "system",
            "user",
        )).rejects.toThrow(/未配置共享 API Key/);

        expect(chat).toHaveBeenCalledTimes(1);
        const arg = chat.mock.calls[0][0] as unknown as { apiKey?: string };
        expect(arg.apiKey).toBe("");
        expect(arg.apiKey).not.toBe(LOCAL_KEYLESS_PLACEHOLDER_KEY);
    });

    it("远端端点已自带 Key 时原样透传（不覆盖为用户配置）", async () => {
        const chat = vi.spyOn(lvAi, "chat").mockResolvedValue({ content: "ok" } as never);
        await expect(aiChat(
            { mode: "custom", endpoint: REMOTE_ENDPOINT, apiKey: "sk-user", model: "gpt-4o-mini" },
            "system",
            "user",
        )).resolves.toBe("ok");
        const arg = chat.mock.calls[0][0] as unknown as { apiKey?: string };
        expect(arg.apiKey).toBe("sk-user");
    });
});

describe("属性拟题 fallback 参数透传", () => {
    it("主端点可恢复失败 → 用 fallback 端点/Key/模型重试并回调 onProvider('fallback')", async () => {
        const calls: { endpoint?: string; apiKey?: string; model?: string }[] = [];
        vi.spyOn(lvAi, "chat").mockImplementation((async (opts: { endpoint?: string; apiKey?: string; model?: string }) => {
            calls.push({ endpoint: opts?.endpoint, apiKey: opts?.apiKey, model: opts?.model });
            if (calls.length === 1) throw new Error("HTTP 503: upstream down");
            return { content: "备用回答" };
        }) as never);

        const onProvider = vi.fn();
        const text = await aiChat(
            {
                mode: "custom",
                endpoint: "https://primary.example/v1",
                apiKey: "primary-key",
                model: "primary-model",
                fallbackEndpoint: "https://backup.example/v1",
                fallbackApiKey: "fb-key",
                fallbackModel: "fb-model",
            },
            "system",
            "user",
            { onProvider },
        );

        expect(text).toBe("备用回答");
        expect(calls).toHaveLength(2);
        expect(calls[0].endpoint).toBe("https://primary.example/v1");
        expect(calls[1]).toMatchObject({
            endpoint: "https://backup.example/v1",
            apiKey: "fb-key",
            model: "fb-model",
        });
        expect(onProvider).toHaveBeenCalledWith("fallback");
    });

    it("未配置 fallback 时不声明可降级（no fallback → 不切换）", async () => {
        const calls: { endpoint?: string }[] = [];
        vi.spyOn(lvAi, "chat").mockImplementation((async (opts: { endpoint?: string }) => {
            calls.push({ endpoint: opts?.endpoint });
            throw new Error("HTTP 503: upstream down");
        }) as never);

        const onProvider = vi.fn();
        await expect(aiChat(
            { mode: "custom", endpoint: "https://primary.example/v1", apiKey: "k", model: "m" },
            "system",
            "user",
            { onProvider },
        )).rejects.toThrow(/AI HTTP 503/);

        expect(calls).toHaveLength(1);
        expect(onProvider).not.toHaveBeenCalledWith("fallback");
    });
});

describe("consent 面板文案/接线（源码级守卫）", () => {
    const dialogSrc = readFileSync(resolve(process.cwd(), "src/ui/question-attr-dialog.svelte"), "utf8");

    it("面板披露 <untrusted_data> 围栏与注入防护（不夸大）", () => {
        expect(dialogSrc).toContain("&lt;untrusted_data&gt;");
        expect(dialogSrc).toContain("不可信数据围栏");
        expect(dialogSrc).toContain("提示词注入");
    });

    it("本机场景确认按钮改为「确认本机生成」，外部保留「确认外发生成」", () => {
        expect(dialogSrc).toContain("确认本机生成");
        expect(dialogSrc).toContain("确认外发生成");
    });

    it("描述去向时传 aiModel，aiChat 传 fallback 三件套", () => {
        expect(dialogSrc).toContain("aiEndpoint: aiSettings.aiEndpoint, aiModel: aiSettings.aiModel");
        expect(dialogSrc).toContain("fallbackEndpoint: aiSettings.aiFallbackEndpoint || undefined");
        expect(dialogSrc).toContain("fallbackApiKey: aiSettings.aiFallbackKey || undefined");
        expect(dialogSrc).toContain("fallbackModel: aiSettings.aiFallbackModel || undefined");
    });
});
