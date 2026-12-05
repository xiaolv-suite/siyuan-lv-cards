import { describe, expect, it, vi } from "vitest";
import { DeckTreeEpochCache } from "../src/ui/deck-tree-cache";

function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>(res => { resolve = res; });
    return { promise, resolve };
}

describe("DeckTreeEpochCache", () => {
    it("同一 key 的并发读取只发一次请求，完成后命中缓存", async () => {
        const cache = new DeckTreeEpochCache<string, string>();
        const gate = deferred<string>();
        const loader = vi.fn(() => gate.promise);
        const first = cache.get("a", loader);
        const second = cache.get("a", loader);
        expect(second).toBe(first);
        expect(loader).toHaveBeenCalledTimes(1);

        gate.resolve("value");
        await expect(first).resolves.toBe("value");
        await expect(cache.get("a", async () => "other")).resolves.toBe("value");
        expect(cache.size()).toEqual({ cached: 1, inflight: 0 });
    });

    it("invalidate 后旧请求不写回缓存，也不删除新请求的 flight", async () => {
        const cache = new DeckTreeEpochCache<string, string>();
        const oldGate = deferred<string>();
        const oldRequest = cache.get("a", () => oldGate.promise);

        cache.invalidate();
        const newGate = deferred<string>();
        const newRequest = cache.get("a", () => newGate.promise);
        expect(cache.size()).toEqual({ cached: 0, inflight: 1 });

        // 旧请求先完成：不能回写缓存，也不能删掉新请求的 in-flight。
        oldGate.resolve("stale");
        await expect(oldRequest).resolves.toBe("stale");
        expect(cache.size()).toEqual({ cached: 0, inflight: 1 });

        // 新请求完成并写入；旧请求此后即使再回写也不能覆盖。
        newGate.resolve("fresh");
        await expect(newRequest).resolves.toBe("fresh");
        expect(cache.size()).toEqual({ cached: 1, inflight: 0 });
        await expect(cache.get("a", async () => "unexpected")).resolves.toBe("fresh");
    });

    it("旧请求在新请求之后完成，也不能覆盖新值", async () => {
        const cache = new DeckTreeEpochCache<string, string>();
        const oldGate = deferred<string>();
        const oldRequest = cache.get("a", () => oldGate.promise);
        cache.invalidate();

        const newGate = deferred<string>();
        const newRequest = cache.get("a", () => newGate.promise);
        newGate.resolve("fresh");
        await expect(newRequest).resolves.toBe("fresh");

        oldGate.resolve("stale");
        await expect(oldRequest).resolves.toBe("stale");
        await expect(cache.get("a", async () => "unexpected")).resolves.toBe("fresh");
        expect(cache.size()).toEqual({ cached: 1, inflight: 0 });
    });
});
