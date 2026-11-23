import { describe, it, expect, vi } from "vitest";
import { createAICardService, AICardService } from "../src/core/ai-card-service";
import { defaultSettings } from "../src/core/settings";
import { emptyKillSwitch } from "../src/core/ai-kill-switch";
import { emptyCostLedger } from "../src/core/ai-cost-ledger";
import { emptyDenyList } from "../src/core/ai-source-deny";
import { emptyAIJobs, createJob, transitionJob } from "../src/core/ai-jobs";

describe("S4: AI 服务与任务管线解耦 (AICardService)", () => {
    it("正确识别与登记来源禁止外发名单 (isSourceDenied & onDenySource)", async () => {
        let denyList = emptyDenyList();
        let savedKey = "";
        let savedData: any = null;
        let noticeMsg = "";

        const service = createAICardService({
            getSettings: () => defaultSettings(),
            getI18n: () => ({ storageWriteFail: "fail", aiWizard: { deniedToast: "已加入禁止外发" } }),
            getKillSwitch: () => emptyKillSwitch(),
            setKillSwitch: () => {},
            getCostLedger: () => emptyCostLedger(),
            setCostLedger: () => {},
            getAIDenyList: () => denyList,
            setAIDenyList: (val) => { denyList = val; },
            getAIBatches: () => ({ version: 1, batches: [] }),
            setAIBatches: () => {},
            getAIJobs: () => emptyAIJobs(),
            setAIJobs: () => {},
            saveSlot: async (key, data) => {
                savedKey = key;
                savedData = data;
            },
            saveSlotOnce: async () => {},
            showNotice: (msg) => { noticeMsg = msg; },
            withDocLock: async (_docId, action) => await action(),
            targetNotebook: async () => ({ id: "nb-1", name: "Notebook 1" }),
            rememberSourceFingerprint: async () => {},
        });

        expect(service.isSourceDenied("doc", "doc-123")).toBe(false);

        await service.onDenySource("doc", "doc-123");
        expect(service.isSourceDenied("doc", "doc-123")).toBe(true);
        expect(savedKey).toBe("ai-deny-list.json");
        expect(savedData.rules.some((r: any) => r.target === "doc-123")).toBe(true);
        expect(noticeMsg).toBe("已加入禁止外发");
    });

    it("cancelPendingAiJobs 将活动态任务标记为 canceled 并持久化", async () => {
        let jobsData = emptyAIJobs();
        const rawJob = createJob("job-active", { type: "custom", label: "测试任务", excerpt: "段落" }, { count: 5, language: "zh", type: "qa" });
        const activeJob = transitionJob(rawJob, { type: "GENERATE_START" }).job;
        jobsData.jobs.push(activeJob);

        let savedData: any = null;
        const service = createAICardService({
            getSettings: () => defaultSettings(),
            getI18n: () => ({}),
            getKillSwitch: () => emptyKillSwitch(),
            setKillSwitch: () => {},
            getCostLedger: () => emptyCostLedger(),
            setCostLedger: () => {},
            getAIDenyList: () => emptyDenyList(),
            setAIDenyList: () => {},
            getAIBatches: () => ({ version: 1, batches: [] }),
            setAIBatches: () => {},
            getAIJobs: () => jobsData,
            setAIJobs: (val) => { jobsData = val; },
            saveSlot: async (_key, data) => { savedData = data; },
            saveSlotOnce: async () => {},
            showNotice: () => {},
            withDocLock: async (_docId, action) => await action(),
            targetNotebook: async () => ({ id: "nb-1", name: "Notebook 1" }),
            rememberSourceFingerprint: async () => {},
        });

        const canceledCount = await service.cancelPendingAiJobs();
        expect(canceledCount).toBe(1);
        expect(savedData.jobs[0].status).toBe("canceled");
    });

    it("mutateKillSwitch 原子更新开关并在异常时回滚", async () => {
        let currentKill = emptyKillSwitch();
        let failOnSave = false;

        const service = createAICardService({
            getSettings: () => defaultSettings(),
            getI18n: () => ({}),
            getKillSwitch: () => currentKill,
            setKillSwitch: (val) => { currentKill = val; },
            getCostLedger: () => emptyCostLedger(),
            setCostLedger: () => {},
            getAIDenyList: () => emptyDenyList(),
            setAIDenyList: () => {},
            getAIBatches: () => ({ version: 1, batches: [] }),
            setAIBatches: () => {},
            getAIJobs: () => emptyAIJobs(),
            setAIJobs: () => {},
            saveSlot: async () => {
                if (failOnSave) throw new Error("磁盘写入失败");
            },
            saveSlotOnce: async () => {},
            showNotice: () => {},
            withDocLock: async (_docId, action) => await action(),
            targetNotebook: async () => null,
            rememberSourceFingerprint: async () => {},
        });

        // 成功分支
        await service.mutateKillSwitch(next => {
            next.consentRevoked = true;
        });
        expect(currentKill.consentRevoked).toBe(true);

        // 失败回滚分支
        failOnSave = true;
        await expect(service.mutateKillSwitch(next => {
            next.consentRevoked = false;
        })).rejects.toThrow("磁盘写入失败");
        expect(currentKill.consentRevoked).toBe(true);
    });

    it("clearCostLedger 重置用量账本并保存", async () => {
        let ledger = { version: 1, entries: [{ at: 100, task: "cards-generate", mode: "siyuan", modelId: "test", tokens: 50, est: true, costUsd: null, algorithm: "chars/4", priceVersion: 1 }] };
        let savedKey = "";

        const service = createAICardService({
            getSettings: () => defaultSettings(),
            getI18n: () => ({ settingsSaved: "已保存" }),
            getKillSwitch: () => emptyKillSwitch(),
            setKillSwitch: () => {},
            getCostLedger: () => ledger as any,
            setCostLedger: (val) => { ledger = val as any; },
            getAIDenyList: () => emptyDenyList(),
            setAIDenyList: () => {},
            getAIBatches: () => ({ version: 1, batches: [] }),
            setAIBatches: () => {},
            getAIJobs: () => emptyAIJobs(),
            setAIJobs: () => {},
            saveSlot: async (key) => { savedKey = key; },
            saveSlotOnce: async () => {},
            showNotice: () => {},
            withDocLock: async (_docId, action) => await action(),
            targetNotebook: async () => null,
            rememberSourceFingerprint: async () => {},
        });

        await service.clearCostLedger();
        expect(savedKey).toBe("ai-cost-ledger.json");
        expect(ledger.entries).toEqual([]);
    });
});
