/**
 * SK4 回归：新页面首次 AI 生成时，CK_AI 分包（lv-kit-ai-hub）可能晚于 busy 就绪。
 * 旧实现：busy effect 在 chunk 未初始化时调用 mountLvAiThinkingCard 得到 no-op，chunk 就绪后不重跑，
 * 首次 busy 看不到思考卡与「取消生成」；第二次生成才正常。
 * 这里用真实 lv-notice-kit 分包加载管线模拟：CK_AI 未初始化 → 加载在途（pending promise）→ 首次生成 busy 中完成加载 →
 * 必须补挂思考卡与「取消生成」；点击取消必须真实中止 signal、不再发第二次请求、不写卡。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import AIWizard from "../src/ui/ai-wizard.svelte";
import { loadLvKitChunk } from "@/libs/lv-notice-kit";
import zh from "../public/i18n/zh-CN.json";

vi.mock("svelte/transition", () => ({ fade: () => ({ duration: 0, css: () => "" }) }));

const kitSpy = vi.hoisted(() => ({ ensureCalls: 0 }));
vi.mock("@/libs/lv-notice-kit", async importOriginal => {
    const actual = await importOriginal<typeof import("../src/libs/lv-notice-kit")>();
    return {
        ...actual,
        ensureLvAiThinkingReady: (...args: Parameters<typeof actual.ensureLvAiThinkingReady>) => {
            kitSpy.ensureCalls += 1;
            return actual.ensureLvAiThinkingReady(...args);
        },
    };
});

const { getRiffDecks } = vi.hoisted(() => ({ getRiffDecks: vi.fn() }));
vi.mock("@/api/riff", () => ({ getRiffDecks, createRiffDeck: vi.fn() }));
vi.mock("siyuan", () => ({ showMessage: vi.fn() }));
vi.mock("@/api/ai", () => ({
    classifyAiFailure: () => ({ cls: "network", detail: "network" }),
    failureActionFor: () => "retry",
    isAICanceled: (err: unknown) => Boolean((err as any)?.name === "AbortError" || /abort|cancel/i.test(String((err as any)?.message ?? ""))),
}));

const AI_CHUNK = "lv-kit-ai-hub";

function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

function clearAiChunkState(): void {
    const roots = [window as any, globalThis as any];
    for (const root of roots) {
        if (root.__LV_KIT_CHUNKS__) delete root.__LV_KIT_CHUNKS__[AI_CHUNK];
        if (root.__LV_KIT_CHUNK_INSTANCES__?.delete) root.__LV_KIT_CHUNK_INSTANCES__.delete(AI_CHUNK);
        if (root.__LV_KIT_CHUNK_PROMISES__) delete root.__LV_KIT_CHUNK_PROMISES__[AI_CHUNK];
    }
}

async function sendFromStep1() {
    await fireEvent.click(await screen.findByRole("button", { name: new RegExp(zh.aiWizard.generate) }));
    await fireEvent.click(screen.getByRole("checkbox", { name: zh.aiWizard.preflightConsent }));
    await fireEvent.click(screen.getByRole("button", { name: zh.aiWizard.preflightConfirm }));
}

describe("SK4 AI 向导首次生成思考卡/取消生成（CK_AI 分包晚就绪）", () => {
    let aiHubEntry: any;

    beforeEach(() => {
        const w = window as any;
        aiHubEntry = w.__LV_KIT_CHUNKS__?.[AI_CHUNK];
        expect(aiHubEntry).toBeTruthy();
        // 模拟新页面：CK_AI 尚未初始化
        clearAiChunkState();
        kitSpy.ensureCalls = 0;
        getRiffDecks.mockResolvedValue([{ id: "deck-a", name: "Default" }]);
        Object.defineProperty(window, "siyuan", {
            configurable: true,
            value: { languages: { confirm: "Confirm", cancel: "Cancel" } },
        });
    });

    afterEach(() => {
        cleanup();
        clearAiChunkState();
        const roots = [window as any, globalThis as any];
        for (const root of roots) {
            if (!root.__LV_KIT_CHUNKS__) root.__LV_KIT_CHUNKS__ = {};
            root.__LV_KIT_CHUNKS__[AI_CHUNK] = aiHubEntry;
        }
    });

    it("首次打开即预载 CK_AI；busy 中分包就绪后显示思考卡与「取消生成」，取消真实中止且无后续请求/落卡", async () => {
        let requestCount = 0;
        let aborted = false;
        let signal: AbortSignal | undefined;
        const generate = vi.fn((_source: string, _cfg: any, opts?: { signal?: AbortSignal }) => {
            requestCount += 1;
            signal = opts?.signal;
            // 与真实链路一致：executeChatRequest 在生成请求发起时才加载 CK_AI（同一 pending promise）
            void loadLvKitChunk(AI_CHUNK).catch(() => {});
            return new Promise<never>((_resolve, reject) => {
                const onAbort = () => {
                    aborted = true;
                    reject(new DOMException("The operation was aborted", "AbortError"));
                };
                if (signal?.aborted) onAbort();
                else signal?.addEventListener("abort", onAbort, { once: true });
            });
        });
        const onCreate = vi.fn();

        // 模拟浏览器里 CK_AI 脚本请求在途：loadLvKitChunk 会 await 这个 pending promise
        const chunkLoad = deferred<any>();
        const w = window as any;
        w.__LV_KIT_CHUNK_PROMISES__ = { ...(w.__LV_KIT_CHUNK_PROMISES__ || {}), [AI_CHUNK]: chunkLoad.promise };

        const view = render(AIWizard, {
            i18n: zh,
            generate,
            onCreate,
            onClose: vi.fn(),
            initialSource: "光反应发生在类囊体薄膜上，把光能转成 ATP 中的活跃化学能。",
        });

        await sendFromStep1();
        await waitFor(() => expect(generate).toHaveBeenCalledTimes(1));
        expect(requestCount).toBe(1);
        expect(signal).toBeTruthy();
        expect(signal?.aborted).toBe(false);
        // 分包尚未就绪：此时 busy 已为 true，旧实现 effect 已拿到 no-op handle 且不会重跑
        expect(view.container.querySelector(".lv-ai-thinking")).toBeNull();

        // 分包加载完成（与真实链路 executeChatRequest await loadLvKitChunk(CK_AI) 同一入口）
        chunkLoad.resolve(aiHubEntry);

        // 关键回归：首次 busy 在分包晚就绪后必须补挂思考卡与「取消生成」
        await waitFor(() => {
            expect(view.container.querySelector(".lv-ai-thinking")).toBeTruthy();
        }, { timeout: 3000 });
        const cancelBtn = view.container.querySelector(".lv-ai-thinking__cancel") as HTMLButtonElement | null;
        expect(cancelBtn).toBeTruthy();
        expect(cancelBtn?.textContent || "").toContain("取消生成");
        expect(generate).toHaveBeenCalledTimes(1);
        // 首次打开 AI 向导即主动预载 CK_AI 分包（旧实现只在生成请求内部惰性加载）
        expect(kitSpy.ensureCalls).toBe(1);

        await fireEvent.click(cancelBtn!);

        // 取消必须真实中止请求；之后不新增请求、不落卡、不弹错误/重试
        expect(aborted).toBe(true);
        expect(signal?.aborted).toBe(true);
        expect(view.container.querySelector(".lv-ai-thinking")).toBeNull();
        expect(requestCount).toBe(1);
        await new Promise(resolve => setTimeout(resolve, 60));
        expect(requestCount).toBe(1);
        expect(generate).toHaveBeenCalledTimes(1);
        expect(onCreate).not.toHaveBeenCalled();
        expect(screen.queryByRole("button", { name: zh.aiError.retry })).toBeNull();
        expect((view.container.querySelector("textarea.lv-wb-textarea") as HTMLTextAreaElement | null)?.value || "")
            .toContain("光反应发生在类囊体薄膜上");
    });
});
