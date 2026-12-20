/**
 * topic#150 LV-B-07：思源模式共享 AI 路由须透传 AbortSignal，取消后请求应中止且不继续回落内核。
 */
import { afterEach, describe, expect, it, vi } from "vitest";

const routerChat = vi.hoisted(() => vi.fn());
vi.mock("@/libs/lv-ai-router", () => ({
    getSharedAiRouter: () => ({ chat: routerChat }),
}));

import { aiChat, AICanceledError } from "../src/core/ai/transport/chat";

const SIYUAN_CFG = { mode: "siyuan" as const, endpoint: "", apiKey: "", model: "" };

afterEach(() => {
    routerChat.mockReset();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

describe("topic#150 LV-B-07 · 思源模式共享路由透传 AbortSignal", () => {
    it("调用 router.chat 时把 payload.signal 原样传给共享路由", async () => {
        routerChat.mockResolvedValue({ ok: true, provider: "siyuan-agent", content: "答案" });
        const ac = new AbortController();
        const text = await aiChat(SIYUAN_CFG, "sys", "usr", { signal: ac.signal });
        expect(text).toBe("答案");
        expect(routerChat).toHaveBeenCalledTimes(1);
        const payload = routerChat.mock.calls[0][0];
        expect(payload.signal).toBe(ac.signal);
    });

    it("路由进行中 abort → 传入的 signal.aborted 为 true，调用方得到 AICanceledError 且不回落内核", async () => {
        const ac = new AbortController();
        const fetchSpy = vi.fn(async () => new Response(JSON.stringify({ code: 0, data: "kernel" }), { status: 200 }));
        vi.stubGlobal("fetch", fetchSpy);
        routerChat.mockImplementation(async (payload: any) => {
            expect(payload.signal).toBe(ac.signal);
            ac.abort();
            expect(payload.signal.aborted).toBe(true);
            // 模拟路由感知 signal 后以取消错误结束
            const err = new Error("aborted");
            err.name = "AbortError";
            throw err;
        });
        await expect(aiChat(SIYUAN_CFG, "sys", "usr", { signal: ac.signal })).rejects.toBeInstanceOf(AICanceledError);
        expect(fetchSpy, "取消后不得继续走内核备用通道").not.toHaveBeenCalled();
    });

    it("无 signal 时不传多余字段；已取消 signal 在发请求前直接拒绝", async () => {
        routerChat.mockResolvedValue({ ok: true, provider: "siyuan-agent", content: "ok" });
        await aiChat(SIYUAN_CFG, "sys", "usr");
        expect("signal" in routerChat.mock.calls[0][0]).toBe(false);

        const ac = new AbortController();
        ac.abort();
        routerChat.mockClear();
        await expect(aiChat(SIYUAN_CFG, "sys", "usr", { signal: ac.signal })).rejects.toBeInstanceOf(AICanceledError);
        expect(routerChat).not.toHaveBeenCalled();
    });
});
