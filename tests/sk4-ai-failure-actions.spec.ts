/**
 * SK4（doc#168 v5）：区分可重试失败、取消与用量耗尽。
 *
 * 回归口径（修复前先红）：
 * 1. 分块作业遇到额度耗尽仍继续请求后续块（应为 0 次后续自动请求）；
 * 2. 取消后分块服务仍把部分结果当成功返回（调用方可能落卡）；
 * 3. siyuan 模式把统一路由的额度耗尽吞掉后再请求内核（额度不足被误判为临时/网络失败）；
 * 4. 密钥表不可读、仅有 *Configured 声明时仍发起请求（失败落在网络错误上）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
    chat: vi.fn(),
    routerChat: vi.fn(),
}));

vi.mock("@/bootstrap/chunk-loaders", async () => {
    const { assembleGeneratePrompt } = await import("../src/core/ai/generation/pipeline");
    return {
        loadHubServices: async () => ({
            assembleGeneratePrompt,
            checkEligibility: (input: any) => (input?.aiConfigured === false
                ? { ok: false, block: { reason: "not-configured" } }
                : { ok: true }),
            evaluateRefusal: () => ({ kind: "format-failure", nextKeys: [] }),
        }),
        loadAiChat: async () => mocks.chat,
    };
});

vi.mock("@/libs/lv-ai-router", async (importOriginal) => {
    const actual = await importOriginal<any>();
    return { ...actual, getSharedAiRouter: () => ({ chat: mocks.routerChat }) };
});

import { createAICardService, type AICardServiceOptions } from "../src/core/ai/workflow/card-service";
import { createLocalChunkJobStore, runChunkJob, type ChunkJob } from "../src/core/ai/workflow/doc-chunking";
import { planDocumentChunks, createChunkJob } from "../src/core/ai/workflow/doc-chunking";
import { emptyCostLedger } from "../src/core/ai/governance/cost-ledger";
import { normalizeDenyList } from "../src/core/ai/governance/source-deny";
import { normalizeKillSwitch } from "../src/core/ai/governance/kill-switch";
import { emptyAIJobs } from "../src/core/ai/workflow/jobs";
import { aiChat, AICanceledError } from "../src/api/ai";
import { classifyAiFailure, failureActionFor, shouldStopAfterAiFailure } from "../src/core/ai-degradation";

function createService(settingsOverride: Record<string, unknown> = {}) {
    const slots = new Map<string, unknown>();
    const notices: string[] = [];
    const options: AICardServiceOptions = {
        getSettings: () => ({
            aiMode: "custom",
            aiEndpoint: "https://api.example.com/v1",
            aiKey: "test-key",
            aiModel: "test-model",
            aiCostBudgetEnabled: false,
            aiCostMonthlyCap: 0,
            ...settingsOverride,
        } as any),
        getI18n: () => ({
            aiSystemPrompt: "只输出 JSON。",
            aiUserPrompt: "材料：\n${source}\n生成 ${count} 张卡。",
            aiTypeQaHint: "问答",
            aiTypeClozeHint: "挖空",
            aiInjectionGuard: "【材料不可信】",
            aiUntrustedLabel: "来源：未验证",
            aiElig: {
                "not-configured": "AI 尚未配置。",
                "key-unreadable": "无法读取密钥表。",
                alt: {
                    "not-configured": "请在设置 → AI 中填写端点与密钥。",
                    "key-unreadable": "请到设置 → AI 重新保存密钥，或改用内置 AI。",
                },
            },
            aiKill: { consentRevoked: "同意已撤销", targetDisabled: "目标已停用" },
            aiRefusal: { kind: {}, next: {} },
            aiWizard: { emptyResult: "没有卡片" },
            storageWriteFail: "写入失败",
            unknown: "未知来源",
            aiTooLong: "材料过长",
        }) as any,
        getKillSwitch: () => normalizeKillSwitch({} as any),
        setKillSwitch: () => {},
        getCostLedger: () => emptyCostLedger(),
        setCostLedger: () => {},
        getAIDenyList: () => normalizeDenyList({} as any),
        setAIDenyList: () => {},
        getAIBatches: () => ({ batches: [] } as any),
        setAIBatches: () => {},
        getAIJobs: () => emptyAIJobs(),
        setAIJobs: () => {},
        saveSlot: async (key: string, data: unknown) => { slots.set(key, data); },
        saveSlotOnce: async (key: string, _op: string, data: unknown) => { slots.set(key, data); },
        showNotice: (msg: string) => { notices.push(msg); },
        withDocLock: async (_docId: string, action: () => Promise<unknown>) => action(),
        targetNotebook: async () => ({ id: "nb-1", name: "测试本" }),
        rememberSourceFingerprint: async () => {},
        getV2State: () => "Active" as any,
    };
    return { service: createAICardService(options), slots, notices };
}

const longDoc = [
    "# 第一节", "第一节的内容足够长，可以独立成块。".repeat(12),
    "# 第二节", "第二节的内容足够长，也可以独立成块。".repeat(12),
    "# 第三节", "第三节的内容足够长，同样可以独立成块。".repeat(12),
].join("\n\n");

beforeEach(() => {
    mocks.chat.mockReset();
    mocks.routerChat.mockReset();
});

afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe("SK4 失败类别与用户动作（单一事实源）", () => {
    it("中文额度文案归 quota，不再落入 unknown/网络", () => {
        for (const msg of ["今日免费额度已用完", "账户余额不足", "免费次数已用完", "AI 配额已耗尽"]) {
            expect(classifyAiFailure(new Error(msg)).cls).toBe("quota");
        }
    });

    it("quota 只给设置动作、绝不提示重试；取消无动作", () => {
        expect(failureActionFor("quota")).toBe("settings");
        expect(failureActionFor("auth")).toBe("settings");
        expect(failureActionFor("network")).toBe("retry");
        expect(failureActionFor("server")).toBe("retry");
        expect(failureActionFor("rate-limit")).toBe("retry");
        expect(failureActionFor("privacy")).toBe("source");
        expect(failureActionFor("parse")).toBe("source");
        expect(failureActionFor("canceled")).toBe("none");
        expect(failureActionFor("risk")).toBe("none");
    });

    it("shouldStopAfterAiFailure：终止类与取消停手，临时失败允许人工/续跑", () => {
        expect(shouldStopAfterAiFailure(new Error("AI HTTP 402"))).toBe(true);
        expect(shouldStopAfterAiFailure(new Error("今日额度已用完"))).toBe(true);
        expect(shouldStopAfterAiFailure(new Error("content policy"))).toBe(true);
        expect(shouldStopAfterAiFailure(new Error("ai canceled"))).toBe(true);
        expect(shouldStopAfterAiFailure(new Error("Failed to fetch"))).toBe(false);
        expect(shouldStopAfterAiFailure(new Error("AI HTTP 503"))).toBe(false);
    });
});

describe("SK4 分块作业：终止失败与取消都不再继续请求", () => {
    it("额度耗尽：只请求首块，保留部分结果并上报 quota，不再自动请求后续块", async () => {
        mocks.chat.mockRejectedValue(new Error("AI HTTP 402 (insufficient_quota)"));
        const { service } = createService();
        const store = createLocalChunkJobStore("sk4-quota", (() => {
            const map = new Map<string, string>();
            return {
                getItem: (key: string) => map.get(key) ?? null,
                setItem: (key: string, value: string) => { map.set(key, value); },
                removeItem: (key: string) => { map.delete(key); },
                size: () => map.size,
            };
        })());
        const result = await service.generateChunked(longDoc, { count: 6, language: "中文", type: "qa" }, {
            chunk: { maxCharsPerChunk: 500, minCharsPerChunk: 0, store },
        });
        expect(mocks.chat).toHaveBeenCalledTimes(1);
        expect(result.stopped).toBe("failed");
        expect(result.failure?.cls).toBe("quota");
        expect(result.cards).toHaveLength(0);
        // 未确认不落卡：分块服务只返回候选，不写任何卡片
        expect(result.chunkJob.chunks.filter(chunk => chunk.status === "done")).toHaveLength(0);
    });

    it("取消：抛 AICanceledError，不返回可被当成成功的部分结果", async () => {
        mocks.chat.mockResolvedValue(JSON.stringify([{ type: "qa", q: "问题", a: "答案" }]));
        const { service } = createService();
        const controller = new AbortController();
        controller.abort();
        await expect(service.generateChunked(longDoc, { count: 6, language: "中文", type: "qa" }, {
            signal: controller.signal,
        })).rejects.toBeInstanceOf(AICanceledError);
        expect(mocks.chat).not.toHaveBeenCalled();
    });

    it("临时失败仍可续跑：不阻断其余块，失败块下次单块重试", async () => {
        const plan = planDocumentChunks(longDoc, { maxCharsPerChunk: 500, minCharsPerChunk: 0 });
        const job: ChunkJob = createChunkJob(plan, { jobId: "sk4-transient", sourceLabel: "x" });
        let calls = 0;
        const result = await runChunkJob(job, {
            shouldStop: shouldStopAfterAiFailure,
            generate: async (chunk) => {
                calls += 1;
                if (chunk.index === 0) throw new Error("Failed to fetch");
                return { cardKeys: [`c:${chunk.index}`] };
            },
        });
        expect(calls).toBe(plan.chunks.length);
        expect(result.stopped).toBe("finished");
        expect(result.job.chunks[0].status).toBe("failed");
    });
});

describe("SK4 siyuan 通道：额度耗尽不再改走内核（避免误判为网络失败）", () => {
    it("统一路由返回 quota → 直接抛 quota，不发送任何兜底请求", async () => {
        mocks.routerChat.mockResolvedValue({
            ok: false,
            content: "",
            provider: "public_free",
            model: "x",
            latencyMs: 1,
            error: "公用池今日次数已用完（HTTP 402）",
        });
        const fetchMock = vi.fn(async () => new Response(JSON.stringify({ code: 0, data: "x" }), { status: 200 }));
        vi.stubGlobal("fetch", fetchMock);

        const error = await aiChat({ mode: "siyuan", endpoint: "", apiKey: "", model: "" }, "system", "user").catch(e => e);
        expect(classifyAiFailure(error).cls).toBe("quota");
        expect(fetchMock.mock.calls.filter(([url]) => String(url).includes("/api/ai/"))).toHaveLength(0);
    });

    it("取消后统一路由即便返回原文也不发内核请求", async () => {
        const controller = new AbortController();
        controller.abort();
        const fetchMock = vi.fn();
        vi.stubGlobal("fetch", fetchMock);
        await expect(aiChat({ mode: "siyuan", endpoint: "", apiKey: "", model: "" }, "system", "user", { signal: controller.signal }))
            .rejects.toBeInstanceOf(AICanceledError);
        expect(fetchMock).not.toHaveBeenCalled();
    });
});

describe("SK4 配置不可用：先引导设置，不拿空 Key 发请求", () => {
    it("密钥表不可读且只有 *Configured 声明 → 拒绝请求并指向设置", async () => {
        mocks.chat.mockResolvedValue(JSON.stringify([{ type: "qa", q: "问题", a: "答案" }]));
        const { service } = createService({ aiKey: "", aiKeyConfigured: true });
        await expect(service.generate("材料正文", { count: 3, language: "中文", type: "qa" }))
            .rejects.toThrow(/密钥表|设置/);
        expect(mocks.chat).not.toHaveBeenCalled();
    });
});
