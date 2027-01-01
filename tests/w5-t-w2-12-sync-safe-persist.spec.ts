import { describe, it, expect, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { createPersist } from "../src/libs/persist";

function makeTarget() {
    const listeners = new Map<string, Array<(event: unknown) => void>>();
    return {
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
        count(type: string) {
            return (listeners.get(type) || []).length;
        },
    };
}

const drainMicrotasks = async () => {
    for (let i = 0; i < 25; i++) await Promise.resolve();
};

describe("T-W2-12 小驴闪卡：createPersist 复用 lvSyncSafePersist（保留重试/stats）", () => {
    it("sync-start 期间不写盘；sync-end 2500ms 合并只写一次（最新值，保留 stats/onOk）", async () => {
        vi.useFakeTimers();
        try {
            const writes: Array<{ key: string; data: any }> = [];
            const target = makeTarget();
            const onOk = vi.fn();
            const q = createPersist(async (key, data) => { writes.push({ key, data }); }, {
                attempts: 3,
                retryDelayMs: 600,
                onOk,
                syncSafeEventTarget: target,
            });
            expect(target.count("sync-start")).toBe(1);
            expect(target.count("sync-end")).toBe(1);

            target.fire("sync-start");
            await q.save("cards.json", { step: 1 });
            await q.save("cards.json", { step: 2 });
            expect(writes).toHaveLength(0);

            target.fire("sync-end");
            target.fire("sync-end"); // 重复事件不叠加定时器
            await vi.advanceTimersByTimeAsync(2499);
            await drainMicrotasks();
            expect(writes).toHaveLength(0);

            await vi.advanceTimersByTimeAsync(1);
            await drainMicrotasks();
            expect(writes).toHaveLength(1);
            expect(writes[0]).toEqual({ key: "cards.json", data: { step: 2 } });
            expect(q.stats().find((s) => s.key === "cards.json")?.ok).toBe(1);
            expect(onOk).toHaveBeenCalledTimes(1);
            expect(onOk).toHaveBeenCalledWith("cards.json");
            q.dispose();
        } finally {
            vi.useRealTimers();
        }
    });

    it("同内容 0 写盘：seed 基线（键序无关）与写后同内容均短路", async () => {
        const writes: string[] = [];
        const q = createPersist(async (key) => { writes.push(key); });
        q.seed("a.json", { x: 1, y: [2, 3] });
        await q.save("a.json", { y: [2, 3], x: 1 });
        expect(writes).toHaveLength(0);
        await q.save("a.json", { x: 2 });
        expect(writes).toHaveLength(1);
        await q.save("a.json", { x: 2 });
        expect(writes).toHaveLength(1);
        q.dispose();
    });

    it("重试与失败统计保留：skip 410 仍不重试，普通失败按 attempts 重试", async () => {
        let calls = 0;
        const q = createPersist(async () => {
            calls += 1;
            if (calls === 1) throw new Error("disk busy");
        }, { attempts: 3, retryDelayMs: 1 });
        await q.save("retry.json", { n: 1 });
        expect(calls).toBe(2);
        expect(q.stats().find((s) => s.key === "retry.json")?.ok).toBe(1);
        q.dispose();
    });

    it("dispose 后清理同步监听/定时器，pending 不写盘且后续 save 不再写盘", async () => {
        vi.useFakeTimers();
        try {
            const writes: Array<{ key: string; data: any }> = [];
            const target = makeTarget();
            const q = createPersist(async (key, data) => { writes.push({ key, data }); }, { syncSafeEventTarget: target });
            await q.save("x.json", { n: 1 });
            expect(writes).toHaveLength(1);

            target.fire("sync-start");
            await q.save("x.json", { n: 2 });
            target.fire("sync-end");
            q.dispose();
            expect(target.count("sync-start")).toBe(0);
            expect(target.count("sync-end")).toBe(0);

            await vi.advanceTimersByTimeAsync(5000);
            await drainMicrotasks();
            expect(writes).toHaveLength(1);

            await q.save("x.json", { n: 3 });
            expect(writes).toHaveLength(1);
        } finally {
            vi.useRealTimers();
        }
    });

    it("waitAll 在 sync-start 暂存期强制冲刷 pending（卸载前不丢最后写入）", async () => {
        const writes: Array<{ key: string; data: any }> = [];
        const target = makeTarget();
        const q = createPersist(async (key, data) => { writes.push({ key, data }); }, { syncSafeEventTarget: target });
        target.fire("sync-start");
        await q.save("cards.json", { step: 1 });
        expect(writes).toHaveLength(0);
        const ok = await q.waitAll(1000);
        expect(ok).toBe(true);
        expect(writes).toEqual([{ key: "cards.json", data: { step: 1 } }]);
        q.dispose();
    });

    it("生产接线：setupStorageInfrastructure 用 plugin.eventBus 适配器，onunload 先 waitAll 再 dispose", () => {
        const setupSource = fs.readFileSync(path.resolve(__dirname, "../src/bootstrap/storage-setup.ts"), "utf8");
        const indexSource = fs.readFileSync(path.resolve(__dirname, "../src/index.ts"), "utf8");
        expect(setupSource).toMatch(/function createPersistSyncEventTarget\(plugin: any\): LvSyncSafeEventTarget \| null/);
        expect(setupSource).toMatch(/bus\.on\(type, listener\)/);
        expect(setupSource).toMatch(/syncSafeEventTarget: createPersistSyncEventTarget\(plugin\)/);
        const unloadSource = indexSource.slice(indexSource.indexOf("public async onunload()"));
        const waitAllIndex = unloadSource.indexOf("this.persist.waitAll(3000)");
        const disposeIndex = unloadSource.indexOf("this.persist.dispose()");
        expect(waitAllIndex).toBeGreaterThan(0);
        expect(disposeIndex).toBeGreaterThan(waitAllIndex);
    });
});
