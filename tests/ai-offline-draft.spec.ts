// topic#98 P0：闪卡私有 AI 配置不得写穿生态共享 Key；第 5 级规则草稿需带来源标记返回。
import { afterEach, describe, expect, it, vi } from "vitest";
import { aiChat } from "../src/api/ai";
import { parseOfflineDraftCards } from "../src/api/ai-parse";
import { lvAi } from "../src/libs/lv-notice-kit";
import * as aiRouterMod from "../src/libs/lv-ai-router";

const DRAFT = "[问] 什么是「思源闪卡」？其核心定义与特征是什么？\n[答] 思源闪卡是指基于间隔重复的复习卡片。";

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    lvAi.setConfig(null as never);
});

describe("闪卡私有 AI 配置不写穿生态共享 Key", () => {
    it("custom 模式自带 Key 时 chatCompletions 不调用 lvAi.setConfig", async () => {
        const setConfig = vi.spyOn(lvAi, "setConfig");
        vi.stubGlobal("fetch", vi.fn(async (url: string) => {
            if (String(url).includes("/api/setting/setSecrets")) {
                return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 });
            }
            return new Response(JSON.stringify({ choices: [{ message: { content: "answer" } }] }), { status: 200 });
        }));

        await expect(aiChat(
            { mode: "custom", endpoint: "https://private.example/v1", apiKey: "sk-cards-private", model: "m" },
            "system",
            "user",
        )).resolves.toBe("answer");
        expect(setConfig).not.toHaveBeenCalled();
    });
});

describe("第 5 级离线草稿可见（闪卡）", () => {
    it("siyuan 模式允许草稿时返回 [问]/[答] 文本并回调来源，而不是抛「未配置」", async () => {
        vi.spyOn(aiRouterMod, "getSharedAiRouter").mockReturnValue({
            chat: vi.fn(async () => ({
                ok: false,
                isFallback: true,
                content: DRAFT,
                provider: "rule_fallback",
                model: "local-heuristic-engine",
                latencyMs: 1,
            })),
        } as unknown as ReturnType<typeof aiRouterMod.getSharedAiRouter>);
        // 内核请求失败（业务错误码）→ 才轮到草稿兜底
        vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ code: 500, msg: "boom" }), { status: 200 })));

        const onOfflineDraft = vi.fn();
        const text = await aiChat(
            { mode: "siyuan", endpoint: "", apiKey: "", model: "" },
            "system",
            "user",
            { allowOfflineDraft: true, onOfflineDraft },
        );
        expect(text).toBe(DRAFT);
        expect(onOfflineDraft).toHaveBeenCalledWith({ provider: "rule_fallback" });
    });

    it("默认仍拒绝把规则草稿当成功（保持「未配置」失败语义）", async () => {
        vi.spyOn(aiRouterMod, "getSharedAiRouter").mockReturnValue({
            chat: vi.fn(async () => ({
                ok: false,
                isFallback: true,
                content: DRAFT,
                provider: "rule_fallback",
                model: "local-heuristic-engine",
                latencyMs: 1,
            })),
        } as unknown as ReturnType<typeof aiRouterMod.getSharedAiRouter>);
        vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ code: 500, msg: "boom" }), { status: 200 })));

        const onOfflineDraft = vi.fn();
        await expect(aiChat(
            { mode: "siyuan", endpoint: "", apiKey: "", model: "" },
            "system",
            "user",
            { onOfflineDraft },
        )).rejects.toThrow();
        expect(onOfflineDraft).not.toHaveBeenCalled();
    });

    it("离线草稿可被解析成待审候选卡（问题与答案分离）", () => {
        expect(parseOfflineDraftCards(DRAFT)).toEqual([
            { q: "什么是「思源闪卡」？其核心定义与特征是什么？", a: "思源闪卡是指基于间隔重复的复习卡片。" },
        ]);
        expect(parseOfflineDraftCards("没有草稿格式")).toEqual([]);
    });
});
