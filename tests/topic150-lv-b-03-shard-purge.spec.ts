/**
 * topic#150 LV-B-03：分片存储读/删失败必须显式失败，purge 回读核验不报假成功。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPluginRevlogShardStorage } from "../src/api/revlog-shard-storage";
import { MemoryRevlogShardStorage, purgeRevlogShards } from "../src/core/revlog-shards";

function jsonRes(status: number, body: any): any {
    return { ok: status >= 200 && status < 300, status, json: async () => body, text: async () => JSON.stringify(body) };
}

describe("topic#150 LV-B-03 · 分片读/删失败显式化与 purge 回读核验", () => {
    afterEach(() => {
        vi.restoreAllMocks();
        delete (window as any).siyuan;
    });

    it("readDir 网络失败/HTTP 500 时 listKeys 抛错，不伪装成空目录", async () => {
        (window as any).siyuan = {};
        const netFail = vi.fn(async () => { throw new Error("network down"); });
        const s1 = createPluginRevlogShardStorage({ name: "siyuan-lv-cards" }, netFail as any);
        await expect(s1.listKeys("revlog-shards/")).rejects.toThrow(/readDir failed/);

        const httpFail = vi.fn(async () => jsonRes(500, { code: 500, msg: "internal error" }));
        const s2 = createPluginRevlogShardStorage({ name: "siyuan-lv-cards" }, httpFail as any);
        await expect(s2.listKeys("revlog-shards/")).rejects.toThrow(/readDir failed/);
    });

    it("目录不存在（404/404 码）仍按空目录处理；正常目录返回条目", async () => {
        (window as any).siyuan = {};
        const missing = vi.fn(async () => jsonRes(404, { code: 404, msg: "no such file or directory" }));
        const s1 = createPluginRevlogShardStorage({ name: "siyuan-lv-cards" }, missing as any);
        await expect(s1.listKeys("revlog-shards/")).resolves.toEqual([]);

        const ok = vi.fn(async (url: string, init?: any) => {
            const body = JSON.parse(init.body);
            if (String(body.path).endsWith("/revlog-shards")) {
                return jsonRes(200, { code: 0, data: [{ name: "dev-a-2026-12.json", isDir: false }] });
            }
            return jsonRes(200, { code: 0, data: [] });
        });
        const s2 = createPluginRevlogShardStorage({ name: "siyuan-lv-cards" }, ok as any);
        await expect(s2.listKeys("revlog-shards/")).resolves.toEqual(["revlog-shards/dev-a-2026-12.json"]);
    });

    it("removeFile 失败（HTTP 500 / code!=0 / 网络抛错）时 removeKey 抛出，不静默吞掉", async () => {
        (window as any).siyuan = {};
        const fail500 = vi.fn(async () => jsonRes(500, { code: 500, msg: "fail" }));
        const s1 = createPluginRevlogShardStorage({ name: "siyuan-lv-cards" }, fail500 as any);
        await expect(s1.removeKey("revlog-shards/dev-a-2026-12.json")).rejects.toThrow(/removeFile failed/);

        const netErr = vi.fn(async () => { throw new Error("socket hang up"); });
        const s2 = createPluginRevlogShardStorage({ name: "siyuan-lv-cards" }, netErr as any);
        await expect(s2.removeKey("revlog-shards/dev-a-2026-12.json")).rejects.toThrow(/removeFile failed/);
    });

    it("purge：listKeys 失败 → failedKeys 非空；removeKey 失败 → 对应键进 failedKeys 且不进 removedKeys", async () => {
        const listFail = { listKeys: async () => { throw new Error("dir read fail"); }, readJson: async () => null, writeJson: async () => {}, removeKey: async () => {} };
        const r1 = await purgeRevlogShards(listFail as any);
        expect(r1.failedKeys.length).toBeGreaterThan(0);
        expect(r1.removedKeys).toEqual([]);

        let keys = ["revlog-shards/dev-a-2026-12.json", "revlog-shards/dev-b-2026-12.json"];
        const removeFail = {
            listKeys: async () => [...keys],
            readJson: async () => null,
            writeJson: async () => {},
            removeKey: async (k: string) => {
                if (k.includes("dev-b")) throw new Error("denied");
                keys = keys.filter((x) => x !== k);
            },
        };
        const r2 = await purgeRevlogShards(removeFail as any);
        expect(r2.failedKeys).toContain("revlog-shards/dev-b-2026-12.json");
        expect(r2.removedKeys).toEqual(["revlog-shards/dev-a-2026-12.json"]);
    });

    it("purge 删除后回读仍有残留 → 记为失败并移出成功列表；全部删净时 removedKeys 准确", async () => {
        let deleted = false;
        let stillThere = true;
        const residual = {
            listKeys: async () => (stillThere ? ["revlog-shards/dev-a-2026-12.json"] : []),
            readJson: async () => null,
            writeJson: async () => {},
            removeKey: async () => { deleted = true; /* 模拟内核未真正删除，回读仍存在 */ },
        };
        const r = await purgeRevlogShards(residual as any);
        expect(deleted).toBe(true);
        expect(r.failedKeys).toContain("revlog-shards/dev-a-2026-12.json");
        expect(r.removedKeys).toEqual([]);

        const mem = new MemoryRevlogShardStorage();
        mem.files.set("revlog-shards/dev-a-2026-12.json", { v: 1 });
        mem.files.set("revlog-shards/dev-other-2026-11.json", { v: 1 });
        mem.files.set("revlog.json", { v: 1 });
        const ok = await purgeRevlogShards(mem);
        expect(ok.failedKeys).toEqual([]);
        expect(ok.removedKeys.sort()).toEqual(["revlog-shards/dev-a-2026-12.json", "revlog-shards/dev-other-2026-11.json"]);
        expect(mem.files.has("revlog.json")).toBe(true);
    });
});
