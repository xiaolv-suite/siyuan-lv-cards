import { afterEach, describe, expect, it } from "vitest";
import { createAICardService, type AICardServiceOptions } from "../src/core/ai-card-service";
import { defaultSettings } from "../src/core/settings";
import { emptyKillSwitch } from "../src/core/ai-kill-switch";
import { emptyCostLedger } from "../src/core/ai-cost-ledger";
import { emptyDenyList } from "../src/core/ai-source-deny";
import { emptyAIJobs } from "../src/core/ai-jobs";
import { linkBatchToCards, emptyAIBatches } from "../src/core/ai-batches";
import type { EncryptedCheckResult } from "../src/core/encrypted-notebook";

/** 只把登记过的笔记本/块判为加密的替身门禁 */
function fakeGate(encrypted: Record<string, string>, encryptedBlocks: Record<string, string> = {}) {
    const hit = (ids: string[], blocks: string[] = []): EncryptedCheckResult => ({
        ok: ids.length === 0,
        notebookIDs: ids,
        names: ids.map(id => encrypted[id] ?? id),
        blockedBlockIDs: blocks,
    });
    return {
        async checkNotebook(notebookID: string) {
            return hit(encrypted[notebookID] ? [notebookID] : []);
        },
        async checkBlocks(blockIDs: readonly string[]) {
            const rows = blockIDs.filter(id => encryptedBlocks[id]);
            return hit([...new Set(rows.map(id => encryptedBlocks[id]))], rows);
        },
        isEncryptedNotebookID: (id: string) => Boolean(encrypted[id]),
    };
}

interface Harness {
    service: ReturnType<typeof createAICardService>;
    notices: string[];
    options: AICardServiceOptions;
}

function makeService(overrides: Partial<AICardServiceOptions> = {}): Harness {
    const notices: string[] = [];
    const options: AICardServiceOptions = {
        getSettings: () => defaultSettings(),
        getI18n: () => ({ storageWriteFail: "写入失败", onboardingNoNotebook: "请先选择目标笔记本" }),
        getKillSwitch: () => emptyKillSwitch(),
        setKillSwitch: () => {},
        getCostLedger: () => emptyCostLedger(),
        setCostLedger: () => {},
        getAIDenyList: () => emptyDenyList(),
        setAIDenyList: () => {},
        getAIBatches: () => emptyAIBatches(),
        setAIBatches: () => {},
        getAIJobs: () => emptyAIJobs(),
        setAIJobs: () => {},
        saveSlot: async () => {},
        saveSlotOnce: async () => {},
        showNotice: (msg: string) => { notices.push(msg); },
        withDocLock: async (_docId, action) => await action(),
        targetNotebook: async () => ({ id: "nb-1", name: "普通笔记本" }),
        rememberSourceFingerprint: async () => {},
        ...overrides,
    };
    return { service: createAICardService(options), notices, options };
}

afterEach(() => {
    delete (globalThis as any).__lvCardsPlugin;
});

describe("AI 入口门禁：加密本 0 外发", () => {
    it("generate：来源位于加密笔记本时在组装提示词前阻断（0 外发）", async () => {
        (globalThis as any).__lvCardsPlugin = { encryptedNotebooks: fakeGate({ "nb-secret": "私密笔记" }) };
        const { service } = makeService();
        await expect(
            service.generate("材料段落", { count: 3, language: "中文", type: "qa" }, { provenance: { notebookIds: ["nb-secret"], docIds: [] } }),
        ).rejects.toThrow("私密笔记");
    });

    it("generate：来源文档位于加密本（只给 docId）也在外发前阻断", async () => {
        (globalThis as any).__lvCardsPlugin = {
            encryptedNotebooks: fakeGate({ "nb-secret": "私密笔记" }, { "doc-in-secret": "nb-secret" }),
        };
        const { service } = makeService();
        await expect(
            service.generate("材料段落", { count: 3, language: "中文", type: "qa" }, { provenance: { notebookIds: [], docIds: ["doc-in-secret"] } }),
        ).rejects.toThrow("私密笔记");
    });

    it("createAICards：落点为加密笔记本时拒绝建卡", async () => {
        (globalThis as any).__lvCardsPlugin = { encryptedNotebooks: fakeGate({ "nb-1": "私密落点" }) };
        const { service } = makeService();
        await expect(
            service.createAICards([{ q: "什么是间隔重复？", a: "按间隔安排复习的方法" }].map((c, i) => ({ ...c, origIndex: i })), "deck-1", "卡组", "job-1"),
        ).rejects.toThrow("私密落点");
    });
});

describe("AI 批次回填（统计页 AI 质量面板数据源）", () => {
    it("linkBatchToCards：合并 deckID/blockIDs 且幂等去重", () => {
        const data = emptyAIBatches();
        data.batches.push({ id: "ai-1", date: "2026-12-10", deckID: "", blockIDs: [], tokens: 12 });
        expect(linkBatchToCards(data, "ai-1", "deck-1", ["b1", "b2"])).toBe(true);
        expect(data.batches[0].deckID).toBe("deck-1");
        expect(data.batches[0].blockIDs).toEqual(["b1", "b2"]);
        expect(linkBatchToCards(data, "ai-1", "deck-1", ["b2", "b3"])).toBe(true);
        expect(data.batches[0].blockIDs).toEqual(["b1", "b2", "b3"]);
        expect(linkBatchToCards(data, "ai-missing", "deck-1", ["b9"])).toBe(false);
    });

    it("recordExternalUsage：属性拟题等外部调用的用量入账（只记 token/模型）", async () => {
        let ledger = emptyCostLedger();
        let saved: any = null;
        const { service } = makeService({
            getCostLedger: () => ledger,
            setCostLedger: (val) => { ledger = val; },
            saveSlot: async (key, data) => { if (key === "ai-cost-ledger.json") saved = data; },
        });
        await service.recordExternalUsage({ task: "question-suggest", mode: "custom", modelId: "gpt-4o-mini", tokensIn: 100, tokensOut: 20 });
        expect(ledger.entries).toHaveLength(1);
        expect(ledger.entries[0].task).toBe("question-suggest");
        expect(ledger.entries[0].tokens).toBe(120);
        expect(saved?.entries?.[0]?.task).toBe("question-suggest");
    });

    it("recordExternalUsage：token 为 0 时不写账本", async () => {
        let ledger = emptyCostLedger();
        let saved = false;
        const { service } = makeService({
            getCostLedger: () => ledger,
            setCostLedger: (val) => { ledger = val; },
            saveSlot: async () => { saved = true; },
        });
        await service.recordExternalUsage({ task: "question-suggest", mode: "siyuan", tokensIn: 0, tokensOut: 0 });
        expect(ledger.entries).toHaveLength(0);
        expect(saved).toBe(false);
    });
});
