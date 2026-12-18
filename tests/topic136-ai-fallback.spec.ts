/**
 * topic#136：闪卡 custom 缺 Key（或未填端点）但思源内置 AI 可用时，自动按内置 AI 执行。
 *
 * 固化行为：
 * 1) 资格判定通过（不再被 custom key-missing 拦下）；
 * 2) generate / coachChat 实际传给 aiChat 的 mode 必须是 siyuan，且不携带 custom endpoint/apiKey/model/fallback；
 * 3) 作业来源、批次 pin、用量账本、返回 gen.mode/modelId 全部按有效模式记账；
 * 4) 思源内置 AI 不可用时仍按原逻辑拦截；
 * 5) custom 正常路径（有 Key / 本机端点）行为不变。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
    chat: vi.fn(),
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

import { createAICardService, type AICardServiceOptions } from "../src/core/ai/workflow/card-service";
import { emptyCostLedger } from "../src/core/ai/governance/cost-ledger";
import { normalizeDenyList } from "../src/core/ai/governance/source-deny";
import { normalizeKillSwitch } from "../src/core/ai/governance/kill-switch";
import { emptyAIJobs } from "../src/core/ai/workflow/jobs";

const REMOTE = "https://open.bigmodel.cn/api/paas/v4/chat/completions";
const MODEL = "glm-4-flash";

function setSiyuanBuiltin(available: boolean) {
    Object.defineProperty(window, "siyuan", {
        configurable: true,
        value: {
            config: {
                secrets: { items: [] },
                ...(available ? { ai: { openAI: { apiKey: "sk-siyuan-builtin" } } } : {}),
            },
        },
    });
}

function createService(settingsOverride: Record<string, unknown> = {}) {
    const state = {
        batches: { version: 1, batches: [] as any[] },
        costLedger: emptyCostLedger(),
        jobs: emptyAIJobs(),
        denyList: normalizeDenyList({} as any),
        killSwitch: normalizeKillSwitch({} as any),
    };
    const options: AICardServiceOptions = {
        getSettings: () => ({
            aiMode: "custom",
            aiEndpoint: REMOTE,
            aiKey: "",
            aiModel: MODEL,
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
                "custom-key-missing": "custom AI key missing",
                alt: {
                    "not-configured": "请在设置 → AI 中填写端点与密钥。",
                    "key-unreadable": "请到设置 → AI 重新保存密钥，或改用内置 AI。",
                    "custom-key-missing": "switch to builtin or enter key",
                },
            },
            aiKill: { consentRevoked: "同意已撤销", targetDisabled: "目标已停用" },
            aiRefusal: { kind: {}, next: {} },
            aiWizard: { emptyResult: "没有卡片" },
            storageWriteFail: "写入失败",
            unknown: "未知来源",
            aiTooLong: "材料过长",
        }) as any,
        getKillSwitch: () => state.killSwitch,
        setKillSwitch: (v) => { state.killSwitch = v; },
        getCostLedger: () => state.costLedger,
        setCostLedger: (v) => { state.costLedger = v; },
        getAIDenyList: () => state.denyList,
        setAIDenyList: (v) => { state.denyList = v; },
        getAIBatches: () => state.batches,
        setAIBatches: (v) => { state.batches = v; },
        getAIJobs: () => state.jobs,
        setAIJobs: (v) => { state.jobs = v; },
        saveSlot: async () => {},
        saveSlotOnce: async () => {},
        showNotice: () => {},
        withDocLock: async (_docId, action) => action(),
        targetNotebook: async () => ({ id: "nb-1", name: "测试本" }),
        rememberSourceFingerprint: async () => {},
        getV2State: () => "Active" as any,
    };
    return { service: createAICardService(options), state };
}

beforeEach(() => {
    mocks.chat.mockReset();
    setSiyuanBuiltin(false);
});

afterEach(() => {
    vi.restoreAllMocks();
});

describe("topic#136 · generate：custom 缺 Key 自动使用思源内置 AI", () => {
    it("远端 custom 缺 Key + 内置可用 → 实际按 mode=siyuan 调用，不再抛 custom key missing", async () => {
        setSiyuanBuiltin(true);
        mocks.chat.mockResolvedValue(JSON.stringify([{ q: "问题", a: "答案" }]));
        const { service, state } = createService();

        const result = await service.generate("材料正文", { count: 3, language: "中文", type: "qa" });

        expect(result.cards).toEqual([{ q: "问题", a: "答案" }]);
        expect(mocks.chat).toHaveBeenCalledTimes(1);
        const [cfg] = mocks.chat.mock.calls[0];
        expect(cfg.mode).toBe("siyuan");
        expect(cfg.endpoint).toBe("");
        expect(cfg.apiKey).toBe("");
        expect(cfg.model).toBe("");
        expect(cfg).not.toHaveProperty("fallbackEndpoint");
        expect(cfg).not.toHaveProperty("fallbackModel");

        // 返回、作业、批次、账本全部按有效模式 siyuan 记账，不写 custom 模型
        expect(result.gen?.mode).toBe("siyuan");
        expect(result.gen?.modelId).toBeNull();
        expect(state.jobs.jobs[0]?.source?.type).toBe("siyuan");
        expect(state.batches.batches[0]?.pin?.mode).toBe("siyuan");
        expect(state.batches.batches[0]?.pin?.modelId).toBeNull();
        const entry = state.costLedger.entries[state.costLedger.entries.length - 1];
        expect(entry?.mode).toBe("siyuan");
        expect(entry?.modelId).toBeNull();
    });

    it("custom 未填端点 + 内置可用 → 同样自动回退内置 AI", async () => {
        setSiyuanBuiltin(true);
        mocks.chat.mockResolvedValue(JSON.stringify([{ q: "问题", a: "答案" }]));
        const { service } = createService({ aiEndpoint: "" });

        const result = await service.generate("材料正文", { count: 2, language: "中文", type: "qa" });
        expect(result.gen?.mode).toBe("siyuan");
        expect(mocks.chat.mock.calls[0][0].mode).toBe("siyuan");
    });

    it("内置 AI 也不可用时仍被资格拦截，零 AI 请求", async () => {
        setSiyuanBuiltin(false);
        const { service } = createService();
        await expect(service.generate("材料正文", { count: 3, language: "中文", type: "qa" }))
            .rejects.toThrow(/custom AI key missing/);
        expect(mocks.chat).not.toHaveBeenCalled();
    });

    it("custom 正常路径（有 Key）行为不变：仍传 custom 端点/Key/模型与备用端点", async () => {
        setSiyuanBuiltin(true);
        mocks.chat.mockResolvedValue(JSON.stringify([{ q: "问题", a: "答案" }]));
        const { service, state } = createService({
            aiKey: "sk-custom-live",
            aiFallbackEndpoint: "https://fb.example/v1",
            aiFallbackKey: "fb-key",
            aiFallbackModel: "fb-model",
        });

        const result = await service.generate("材料正文", { count: 3, language: "中文", type: "qa" });
        const [cfg] = mocks.chat.mock.calls[0];
        expect(cfg).toMatchObject({
            mode: "custom",
            endpoint: REMOTE,
            apiKey: "sk-custom-live",
            model: MODEL,
            fallbackEndpoint: "https://fb.example/v1",
            fallbackApiKey: "fb-key",
            fallbackModel: "fb-model",
        });
        expect(result.gen?.mode).toBe("custom");
        expect(state.batches.batches[0]?.pin?.mode).toBe("custom");
        const entry = state.costLedger.entries[state.costLedger.entries.length - 1];
        expect(entry?.mode).toBe("custom");
    });

    it("aiProviderTargets：回退时按 provider:siyuan:siyuan，保持 custom 正常路径不变", () => {
        setSiyuanBuiltin(true);
        const fallback = createService();
        expect(fallback.service.aiProviderTargets()).toEqual(["provider:siyuan:siyuan"]);

        const custom = createService({ aiKey: "sk-custom-live" });
        expect(custom.service.aiProviderTargets()).toEqual([
            `provider:custom:${REMOTE}`,
            `model:${MODEL}`,
        ]);
    });
});

describe("topic#136 · coachChat：同一有效模式口径", () => {
    it("远端 custom 缺 Key + 内置可用 → 陪练实际按 siyuan 调用并按 siyuan 记账", async () => {
        setSiyuanBuiltin(true);
        mocks.chat.mockResolvedValue("先想想能量去了哪里。");
        const { service, state } = createService();

        const result = await service.coachChat({ task: "hint", system: "系统", user: "用户" });

        expect(result.text).toBe("先想想能量去了哪里。");
        expect(result.modelId).toBeNull();
        const [cfg, , , callOpts] = mocks.chat.mock.calls[0];
        expect(cfg).toEqual({ mode: "siyuan", endpoint: "", apiKey: "", model: "" });
        expect(callOpts.allowOfflineDraft).toBe(false);
        const entry = state.costLedger.entries[state.costLedger.entries.length - 1];
        expect(entry?.task).toBe("coach-hint");
        expect(entry?.mode).toBe("siyuan");
        expect(entry?.modelId).toBeNull();
    });

    it("内置不可用仍被资格拦截，零请求", async () => {
        setSiyuanBuiltin(false);
        const { service } = createService();
        await expect(service.coachChat({ task: "hint", system: "s", user: "u" }))
            .rejects.toThrow(/custom AI key missing/);
        expect(mocks.chat).not.toHaveBeenCalled();
    });

    it("custom 正常路径行为不变", async () => {
        setSiyuanBuiltin(true);
        mocks.chat.mockResolvedValue("回答");
        const { service, state } = createService({ aiKey: "sk-custom-live" });

        const result = await service.coachChat({ task: "hint", system: "系统", user: "用户" });
        expect(result.modelId).toBe(MODEL);
        expect(mocks.chat.mock.calls[0][0]).toMatchObject({
            mode: "custom",
            endpoint: REMOTE,
            apiKey: "sk-custom-live",
            model: MODEL,
        });
        const entry = state.costLedger.entries[state.costLedger.entries.length - 1];
        expect(entry?.mode).toBe("custom");
        expect(entry?.modelId).toBe(MODEL);
    });
});
