import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createStorageCoordinator, StorageCoordinator } from "../src/core/storage-coordinator";
import { ALL_STORE_KEYS, TIER1_STORE_KEYS, TIER2_STORE_KEYS } from "../src/bootstrap/storage-keys";

describe("S2: 25 槽持久化存储中枢 (StorageCoordinator)", () => {
    beforeAll(() => {
        if (typeof navigator !== "undefined") {
            try {
                Object.defineProperty(navigator, "locks", {
                    value: {
                        request: async (_name: string, optsOrCallback: any, maybeCallback?: any) => {
                            const cb = typeof optsOrCallback === "function" ? optsOrCallback : maybeCallback;
                            return await cb();
                        },
                    },
                    configurable: true,
                    writable: true,
                });
            } catch {
                // ignore
            }
        }
    });

    afterAll(() => {
        if (typeof navigator !== "undefined") {
            try {
                delete (navigator as any).locks;
            } catch {
                // ignore
            }
        }
    });

    describe("1. Tier 1 / Tier 2 分级加载契约", () => {
        it("readTier1Stores 正确加载全部 4 个启动关键槽位", async () => {
            const store: Record<string, unknown> = {
                "settings.json": { theme: "dark" },
                "revlog.json": { entries: [] },
                "suspend-today.json": { date: "2026-11-23" },
                "exam-plans.json": { plans: [] },
            };

            const coordinator = createStorageCoordinator({
                loadData: async (key) => store[key],
                saveData: async () => {},
                getIsUnloading: () => false,
            });

            const tier1 = await coordinator.readTier1Stores();
            expect(Object.keys(tier1)).toEqual(expect.arrayContaining([...TIER1_STORE_KEYS]));
            expect(tier1["settings.json"]).toEqual({ theme: "dark" });
        });

        it("readTier2Stores 正确加载全部 21 个边缘/AI/诊断/渐进阅读槽位", async () => {
            const coordinator = createStorageCoordinator({
                loadData: async (key) => ({ key, data: "mock" }),
                saveData: async () => {},
                getIsUnloading: () => false,
            });

            const tier2 = await coordinator.readTier2Stores();
            const keys = Object.keys(tier2);
            expect(keys.length).toBe(21);
            for (const k of TIER2_STORE_KEYS) {
                expect(keys).toContain(k);
            }
        });

        it("ensureTier2Loaded 按需就绪守卫与卸载中断保护", async () => {
            let isUnloading = false;
            let applyCalled = false;

            const coordinator = createStorageCoordinator({
                loadData: async (key) => ({ key }),
                saveData: async () => {},
                applyTier2Stores: async () => {
                    applyCalled = true;
                },
                getIsUnloading: () => isUnloading,
            });

            expect(coordinator.isTier2Ready).toBe(false);
            await coordinator.ensureTier2Loaded();
            expect(coordinator.isTier2Ready).toBe(true);
            expect(applyCalled).toBe(true);

            // 卸载中不重复加载
            applyCalled = false;
            coordinator.setTier2Ready(false);
            isUnloading = true;
            await coordinator.ensureTier2Loaded();
            expect(coordinator.isTier2Ready).toBe(false);
            expect(applyCalled).toBe(false);
        });
    });

    describe("2. 25 槽联合灾备签名 (dumpData / restoreData)", () => {
        it("dumpData 生成符合全生态联合灾备规范的标准包签名", async () => {
            const mockStores: Record<string, unknown> = {};
            for (const k of ALL_STORE_KEYS) {
                mockStores[k] = { slotKey: k };
            }

            const coordinator = createStorageCoordinator({
                loadData: async (key) => mockStores[key],
                saveData: async () => {},
                getIsUnloading: () => false,
            });

            const dump = await coordinator.dumpData();
            expect(dump.v).toBe(1);
            expect(dump.plugin).toBe("siyuan-lv-cards");
            expect(typeof dump.timestamp).toBe("number");
            expect(typeof dump.exportedAt).toBe("string");
            expect(dump.stores).toBeDefined();

            const exportedKeys = Object.keys(dump.stores as Record<string, unknown>);
            expect(exportedKeys.length).toBe(25);
            for (const k of ALL_STORE_KEYS) {
                expect(exportedKeys).toContain(k);
            }
        });

        it("restoreData 拦截非对象非法输入并安全返回 false", async () => {
            const coordinator = createStorageCoordinator({
                loadData: async () => ({}),
                saveData: async () => {},
                getIsUnloading: () => false,
            });

            expect(await coordinator.restoreData(null as any)).toBe(false);
            expect(await coordinator.restoreData(undefined as any)).toBe(false);
            expect(await coordinator.restoreData("invalid-string" as any)).toBe(false);
        });
    });

    describe("3. flush 排空：基于 Promise.allSettled 循环全排空与限轮显式报错", () => {
        it("flush 触发并排空 pendingTimers 与慢链", async () => {
            let revlogTimerTriggered = false;
            let settingsTimerTriggered = false;
            let slowSettled = false;
            let hasTimers = true;

            const coordinator = createStorageCoordinator({
                loadData: async () => ({}),
                saveData: async (key) => {
                    if (key === "settings.json") {
                        await new Promise((r) => setTimeout(r, 40));
                        slowSettled = true;
                    }
                },
                getIsUnloading: () => false,
                triggerRevlogSave: () => {
                    revlogTimerTriggered = true;
                    hasTimers = false;
                },
                triggerSettingsSave: async () => {
                    settingsTimerTriggered = true;
                },
                hasPendingTimers: () => hasTimers,
            });

            // 压入一个较慢的在途写入 Promise
            void coordinator.queueSave("settings.json", { theme: "light" });

            expect(coordinator.hasPendingWrites()).toBe(true);
            await coordinator.flush();

            expect(revlogTimerTriggered).toBe(true);
            expect(settingsTimerTriggered).toBe(true);
            expect(slowSettled).toBe(true);
            expect(coordinator.hasPendingWrites()).toBe(false);
        });

        it("flush 在部分链失败时不中断其余排空，并在完成后聚合抛错", async () => {
            const coordinator = createStorageCoordinator({
                loadData: async () => ({}),
                saveData: async (key) => {
                    if (key === "error-key.json") {
                        await new Promise((r) => setTimeout(r, 20));
                        throw new Error("磁盘写入 I/O 故障");
                    }
                    await new Promise((r) => setTimeout(r, 40));
                },
                getIsUnloading: () => false,
            });

            // 启动写入并捕获 queueSave 本身的异常
            const p1 = coordinator.queueSave("error-key.json", { data: 1 }).catch(() => {});
            const p2 = coordinator.queueSave("ok-key.json", { data: 2 });

            let caughtErr: any = null;
            try {
                await coordinator.flush();
            } catch (err) {
                caughtErr = err;
            }

            await Promise.all([p1, p2]);
            expect(caughtErr).not.toBeNull();
            expect(caughtErr.message).toContain("磁盘写入 I/O 故障");
            expect(Array.isArray(caughtErr.flushErrors)).toBe(true);
            expect(caughtErr.flushErrors.length).toBe(1);
        });

        it("flush 超过 50 轮失控新写时显式抛出上限错误", async () => {
            let runaways = 0;
            const coordinator = createStorageCoordinator({
                loadData: async () => ({}),
                saveData: async () => {},
                getIsUnloading: () => false,
                triggerSettingsSave: async () => {
                    runaways++;
                    // 模拟无限并发新写竞态
                    void coordinator.queueSave(`key-${runaways}.json`, {});
                },
                hasPendingTimers: () => true,
            });

            await expect(coordinator.flush()).rejects.toThrow("Flush failed to drain within 50 rounds");
        });
    });

    describe("4. 生产写入完全收拢至 StorageCoordinator 验证", () => {
        it("通过 storageCoordinator.save 统一纳管所有 25 槽位的写链", async () => {
            const savedSlots: string[] = [];
            const coordinator = createStorageCoordinator({
                loadData: async () => ({}),
                saveData: async (key) => {
                    savedSlots.push(key);
                },
                getIsUnloading: () => false,
            });

            // 验证 Tier 1 + Tier 2 全部槽位均可经 save 写入并被 flush 排空
            for (const key of ALL_STORE_KEYS) {
                void coordinator.save(key, { slot: key });
            }

            expect(coordinator.hasPendingWrites()).toBe(true);
            await coordinator.flush();
            expect(coordinator.hasPendingWrites()).toBe(false);

            expect(savedSlots.length).toBe(25);
            for (const key of ALL_STORE_KEYS) {
                expect(savedSlots).toContain(key);
            }
        });
    });
});
