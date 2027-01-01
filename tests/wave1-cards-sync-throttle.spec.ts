import { afterEach, describe, expect, it, vi } from "vitest";
import { createPersist } from "@/libs/persist";
import { createStorageCoordinator } from "@/core/storage-coordinator";
import { createProgressiveReadingStore, type ReadingPositionData } from "@/core/incremental-learning";
import LvCardsPlugin from "@/index";

describe("T-W1-12 cards: 序列化内容哈希短路 / 启动静置零无变更写盘 / 断点去重", () => {
    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllGlobals();
    });

    it("PersistQueue：seed 基线 + 序列化内容哈希短路（键序无关），变化才写", async () => {
        const writes: Array<{ key: string; data: unknown }> = [];
        const q = createPersist(async (key, data) => { writes.push({ key, data }); });
        q.seed("settings.json", { a: 1, b: { y: 2, x: 3 } });
        await q.save("settings.json", { b: { x: 3, y: 2 }, a: 1 });
        expect(writes).toHaveLength(0);

        await q.save("settings.json", { a: 2, b: { x: 3, y: 2 } });
        expect(writes).toHaveLength(1);
        await q.save("settings.json", { b: { y: 2, x: 3 }, a: 2 });
        expect(writes).toHaveLength(1);

        // 无 seed 时，连续两次相同内容也只写第一次
        await q.save("other.json", { n: 1 });
        await q.save("other.json", { n: 1 });
        expect(writes.filter((w) => w.key === "other.json")).toHaveLength(1);
    });

    it("StorageCoordinator：rememberPersisted 短路无变更 save/saveOnce，变更后仅写一次", async () => {
        const calls: Array<{ key: string; data: unknown; once?: string }> = [];
        const coordinator = createStorageCoordinator({
            loadData: async () => null,
            saveData: async (key, data) => { calls.push({ key, data }); },
            saveOnce: async (key, id, data) => { calls.push({ key, data, once: id }); },
            getIsUnloading: () => false,
        });
        coordinator.rememberPersisted("settings.json", { a: 1, b: 2 });
        await coordinator.save("settings.json", { b: 2, a: 1 });
        await coordinator.saveOnce("settings.json", "op-1", { a: 1, b: 2 });
        expect(calls).toHaveLength(0);
        await Promise.resolve();
        expect(coordinator.hasPendingWrites()).toBe(false);

        await coordinator.save("settings.json", { a: 9, b: 2 });
        await coordinator.save("settings.json", { b: 2, a: 9 });
        expect(calls).toHaveLength(1);
        await coordinator.flush();
    });

    it("B1：syncing=true 时 save 后立即卸载，onunload 冲刷持久化队列并调用 saveData writer", async () => {
        const listeners = new Map<string, Array<(event: unknown) => void>>();
        const syncTarget = {
            addEventListener(type: string, fn: (event: unknown) => void) {
                if (!listeners.has(type)) listeners.set(type, []);
                listeners.get(type)!.push(fn);
            },
            removeEventListener(type: string, fn: (event: unknown) => void) {
                const list = listeners.get(type) || [];
                const i = list.indexOf(fn);
                if (i >= 0) list.splice(i, 1);
            },
            fire(type: string) {
                for (const fn of (listeners.get(type) || []).slice()) fn({ type });
            },
        };
        const plugin = new LvCardsPlugin({ app: {}, name: "siyuan-lv-cards" } as any);
        plugin.i18n = {} as any;
        plugin.loadData = vi.fn(async () => null);
        const saveSpy = vi.fn(async () => undefined);
        plugin.saveData = saveSpy;

        const q = createPersist((key, data) => plugin.saveData(key, data), { syncSafeEventTarget: syncTarget });
        (plugin as any).persist = q;
        const disposeSpy = vi.spyOn(q, "dispose");

        syncTarget.fire("sync-start");
        await q.save("unload-flush.json", { n: 1 });
        expect(saveSpy).not.toHaveBeenCalled();

        await plugin.onunload();

        expect(saveSpy).toHaveBeenCalledWith("unload-flush.json", { n: 1 });
        expect(disposeSpy).toHaveBeenCalledTimes(1);
    });

    it("Tier 1 装载后未变更的 settings 保存被短路，变更后正常落盘", async () => {
        const plugin = new LvCardsPlugin({ app: {}, name: "siyuan-lv-cards" } as any);
        plugin.i18n = {} as any;
        plugin.loadData = vi.fn(async () => null);
        const saveSpy = vi.fn(async () => undefined);
        plugin.saveData = saveSpy;
        plugin.addIcons = vi.fn();
        plugin.addTopBar = vi.fn(() => document.createElement("div"));
        plugin.addCommand = vi.fn();
        plugin.addTab = vi.fn();
        plugin.eventBus = { on: vi.fn(), off: vi.fn(), emit: vi.fn() } as any;

        await plugin.onload();
        try {
            await plugin.saveSettingsNow();
            expect(saveSpy).not.toHaveBeenCalled();
            plugin.settings.dailyNewTarget += 1;
            await plugin.saveSettingsNow();
            expect(saveSpy).toHaveBeenCalledTimes(1);
        } finally {
            await plugin.onunload();
        }
    });

    it("启动 + onLayoutReady 静置 60s 零无变更同步写盘", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
        const plugin = new LvCardsPlugin({ app: {}, name: "siyuan-lv-cards" } as any);
        plugin.i18n = {} as any;
        plugin.loadData = vi.fn(async () => null);
        const saveSpy = vi.fn(async () => undefined);
        plugin.saveData = saveSpy;
        plugin.addIcons = vi.fn();
        plugin.addTopBar = vi.fn(() => document.createElement("div"));
        plugin.addCommand = vi.fn();
        plugin.addTab = vi.fn();
        plugin.eventBus = { on: vi.fn(), off: vi.fn(), emit: vi.fn() } as any;

        await plugin.onload();
        try {
            plugin.onLayoutReady();
            await vi.advanceTimersByTimeAsync(60_000);
            expect(saveSpy).not.toHaveBeenCalled();
        } finally {
            await plugin.onunload();
            vi.useRealTimers();
        }
    });

    it("阅读断点重复内容不重复落盘（相同比例二次保存短路）", async () => {
        const saves: ReadingPositionData[] = [];
        const store = createProgressiveReadingStore({
            loadQueue: async () => null,
            loadPositions: async () => null,
            saveQueue: async () => {},
            savePositions: async (data) => { saves.push(data); },
        });
        await store.ensureLoaded();
        store.savePosition({ docId: "doc-1", scrollRatio: 0.4 });
        await store.flushPositions();
        expect(saves).toHaveLength(1);
        store.savePosition({ docId: "doc-1", scrollRatio: 0.4 });
        await store.flushPositions();
        expect(saves).toHaveLength(1);
        store.savePosition({ docId: "doc-1", scrollRatio: 0.45 });
        await store.flushPositions();
        expect(saves).toHaveLength(2);
        expect(saves[1].positions["doc-1"].scrollRatio).toBe(0.45);
    });
});
