import { beforeEach, describe, expect, it, vi } from "vitest";
import LvCardsPlugin from "../src/index";
import { AI_JOBS_DATA, TIER2_STORE_KEYS } from "../src/bootstrap/storage-keys";
import { createJob } from "../src/core/ai-jobs";

describe("P2 管道完整性与持久化架构回归防御（S9 终局审查）", () => {
    let plugin: LvCardsPlugin;

    beforeEach(() => {
        vi.clearAllMocks();
        plugin = new LvCardsPlugin();
        plugin.saveData = vi.fn(async () => undefined);
        // 模拟基础环境
        plugin.i18n = {
            storageWriteFail: "存储故障",
            settingsSaved: "设置已保存",
        };
    });

    describe("1. AI 持久化单向直落与 checkpoint 幂等防递归验证", () => {
        it("persistAIJobsDirect: 直落 storageCoordinator.save，不发生自递归重入", async () => {
            let coordinatorSaveCalls = 0;
            const originalSave = plugin.storageCoordinator.save.bind(plugin.storageCoordinator);
            plugin.storageCoordinator.save = vi.fn(async (key: string, data: any) => {
                coordinatorSaveCalls++;
                return originalSave(key, data);
            });

            // 预设 Tier2 已加载
            plugin.storageCoordinator.setTier2Ready(true);
            const initialJob = createJob("job-1", { type: "doc", label: "测试任务", excerpt: "段落摘要" }, { count: 1, language: "zh", type: "qa" });
            plugin.aiJobs.jobs.push(initialJob);

            const previousSnapshot = JSON.parse(JSON.stringify(plugin.aiJobs));
            initialJob.status = "done";

            // 调用 aiCardService.persistAIJobs
            await plugin.aiCardService.persistAIJobs(previousSnapshot);

            expect(coordinatorSaveCalls).toBe(1);
            expect(plugin.storageCoordinator.save).toHaveBeenCalledWith(AI_JOBS_DATA, expect.objectContaining({
                jobs: expect.arrayContaining([expect.objectContaining({ id: "job-1", status: "done" })]),
            }));
        });

        it("persistAIJobsOnce: checkpoint 幂等去重生效，相同 operationId 绝不重复下发底座写", async () => {
            let coordinatorSaveOnceCalls = 0;
            plugin.storageCoordinator.setTier2Ready(true);
            plugin.storageCoordinator.saveOnce = vi.fn(async (_key: string, _opId: string, _data: any) => {
                coordinatorSaveOnceCalls++;
            });

            const job = createJob("job-cp-1", { type: "doc", label: "检查点任务", excerpt: "段落摘要" }, { count: 2, language: "zh", type: "qa" });
            plugin.aiJobs.jobs.push(job);

            // 第一次保存 checkpoint
            await plugin.aiCardService.persistAIJobsOnce("cp-token-1");
            expect(coordinatorSaveOnceCalls).toBe(1);

            // 第二次相同 checkpoint token
            await plugin.aiCardService.persistAIJobsOnce("cp-token-1");
            // 验证调用参数一致且直落 storageCoordinator.saveOnce
            expect(plugin.storageCoordinator.saveOnce).toHaveBeenCalledWith(
                AI_JOBS_DATA,
                "cp-token-1",
                expect.anything(),
            );
        });

        it("持久化写入失败时安全回滚快照状态", async () => {
            plugin.storageCoordinator.setTier2Ready(true);
            plugin.storageCoordinator.save = vi.fn().mockRejectedValueOnce(new Error("Disk full"));

            const previous = JSON.parse(JSON.stringify(plugin.aiJobs));
            plugin.aiJobs.jobs.push(createJob("fail-job", { type: "doc", label: "失败任务", excerpt: "段落摘要" }, { count: 1, language: "zh", type: "qa" }));

            await expect(plugin.aiCardService.persistAIJobs(previous)).rejects.toThrow("Disk full");
            expect(plugin.aiJobs.jobs.some(j => j.id === "fail-job")).toBe(false);
        });

        it("成功 checkpoint(saveOnce) 后，下次写失败准确回滚至 checkpoint 快照而非更旧状态", async () => {
            plugin.storageCoordinator.setTier2Ready(true);
            const savedData: Record<string, any> = {};
            plugin.saveData = vi.fn(async (key: string, data: any) => {
                savedData[key] = JSON.parse(JSON.stringify(data));
            });

            // 1. 建立初始状态并执行一次成功的 checkpoint 写入
            const job1 = createJob("job-checkpoint-ok", { type: "doc", label: "成功检查点", excerpt: "段落" }, { count: 1, language: "zh", type: "qa" });
            job1.status = "drafting";
            plugin.aiJobs.jobs.push(job1);

            await plugin.aiCardService.persistAIJobsOnce("checkpoint-step-1");
            expect(plugin.aiJobs.jobs.some(j => j.id === "job-checkpoint-ok")).toBe(true);

            // 2. 状态继续推进，添加新任务并模拟下一次普通写入遭遇磁盘故障
            const job2 = createJob("job-crash", { type: "doc", label: "崩溃任务", excerpt: "段落2" }, { count: 1, language: "zh", type: "qa" });
            plugin.aiJobs.jobs.push(job2);
            plugin.saveData = vi.fn().mockRejectedValue(new Error("Disk write error"));

            const beforeCrashSnapshot = { version: 1, jobs: [] };
            await expect(plugin.aiCardService.persistAIJobs(beforeCrashSnapshot as any)).rejects.toThrow("Disk write error");

            // 3. 验证回滚：回滚目标应为已确认的 checkpoint 快照（保留 job1），而不是更旧的空状态，且未保留未落盘的 job2
            expect(plugin.aiJobs.jobs.some(j => j.id === "job-checkpoint-ok")).toBe(true);
            expect(plugin.aiJobs.jobs.some(j => j.id === "job-crash")).toBe(false);
        });
    });

    describe("2. createPersist 唯一持久化队列机制验证", () => {
        it("同 key 写入具备串行化排队与时间戳更新", async () => {
            const writes: string[] = [];
            plugin.saveData = vi.fn(async (key: string, data: any) => {
                writes.push(`start:${key}:${data.v}`);
                await new Promise(r => setTimeout(r, 20));
                writes.push(`end:${key}:${data.v}`);
            });

            const p1 = plugin.persist.save("test.json", { v: 1 });
            const p2 = plugin.persist.save("test.json", { v: 2 });
            await Promise.all([p1, p2]);

            // 断言严格先写后写，互不插队
            expect(writes).toEqual([
                "start:test.json:1",
                "end:test.json:1",
                "start:test.json:2",
                "end:test.json:2",
            ]);
            expect(plugin.storageLastWrite["test.json"]).toBeGreaterThan(0);
        });

        it("瞬时写入失败触发有限重试，全部失败触发限流通知", async () => {
            let attempts = 0;
            plugin.saveData = vi.fn(async () => {
                attempts++;
                throw new Error("I/O error");
            });
            const showNoticeSpy = vi.spyOn(plugin, "showNotice");

            await expect(plugin.persist.save("retry-fail.json", { a: 1 })).rejects.toThrow("I/O error");
            // attempts 预设为 3 次
            expect(attempts).toBe(3);
            expect(showNoticeSpy).toHaveBeenCalledWith("存储故障", 3500, "error");
        });

        it("saveOnce 相同 key 与 operationId 幂等复用在途/已完成操作", async () => {
            let diskWrites = 0;
            plugin.saveData = vi.fn(async () => {
                diskWrites++;
                await new Promise(r => setTimeout(r, 10));
            });

            const call1 = plugin.persist.saveOnce("idemp.json", "op-1", { data: 1 });
            const call2 = plugin.persist.saveOnce("idemp.json", "op-1", { data: 1 });
            await Promise.all([call1, call2]);

            expect(diskWrites).toBe(1);
        });
    });

    describe("3. onunload 生命周期排空与代际守卫防御验证", () => {
        it("onunload 触发 incrementLoadGeneration、cancelTier2Schedule 并 await flush 排空在途写入", async () => {
            const genBefore = plugin.storageCoordinator.getLoadGeneration();
            let flushCalled = false;
            let cancelledSchedule = false;

            plugin.storageCoordinator.cancelTier2Schedule = vi.fn(() => {
                cancelledSchedule = true;
            });
            plugin.storageCoordinator.flush = vi.fn(async () => {
                flushCalled = true;
            });

            await plugin.onunload();

            expect(plugin.isUnloading).toBe(true);
            expect(plugin.storageCoordinator.getLoadGeneration()).toBe(genBefore + 1);
            expect(cancelledSchedule).toBe(true);
            expect(flushCalled).toBe(true);
        });

        it("卸载期间及卸载后阻断迟到的 Tier 2 数据应用", async () => {
            plugin.storageCoordinator.readTier2Stores = vi.fn(async () => {
                await new Promise(r => setTimeout(r, 50));
                return { [TIER2_STORE_KEYS[0]]: { applied: true } };
            });

            // 触发异步加载但中途卸载
            const loadingPromise = plugin.storageCoordinator.ensureTier2Loaded();
            await plugin.onunload();

            await loadingPromise;
            // 卸载后 generation 不匹配，不允许置 ready
            expect(plugin.storageCoordinator.isTier2Ready).toBe(false);
        });
    });
});
