/**
 * WO-13 Anki 导出宿主适配层（`src/api/anki-export-host.ts`）的真库验证。
 *
 * 这一层是「.apkg 导出」唯一没有 `buildAnkiCollectionSql` 单测覆盖的生产路径：
 * 它负责 node:sqlite 建库 → 读回字节 → 清理临时目录。这里用 `require` 桩把真实的
 * node:sqlite / node:fs 注入进去，再走既有 `parseAnkiPackage` 做全链往返断言。
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as zlib from "node:zlib";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { buildAnkiPackageBytes } from "@/core/anki-export";
import { parseAnkiPackage } from "@/core/anki-package";
import { detectAnkiExportHost, readAssetsAsBytes, writeNodeCollection } from "@/api/anki-export-host";
import { nodeSqliteAdapter } from "./helpers/anki-fixture";

function installRequire(): void {
    vi.stubGlobal("require", (name: string) => {
        if (name === "node:sqlite") return { DatabaseSync };
        if (name === "node:fs") return fs;
        if (name === "node:os") return os;
        if (name === "node:path") return path;
        if (name === "node:zlib") return zlib;
        throw new Error(`unexpected require(${name})`);
    });
}

describe("anki-export-host", () => {
    it("无 Node require 时明确不可用（不假装能导出）", async () => {
        vi.stubGlobal("require", undefined);
        try {
            const probe = detectAnkiExportHost();
            expect(probe.available).toBe(false);
            expect(probe.reason ?? "").toContain("require");
            // async 函数：必须 await rejects，否则 rejected promise 会变成 unhandled
            await expect(writeNodeCollection({} as never)).rejects.toThrow(/require/);
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it("有 node:sqlite 时探测通过", () => {
        installRequire();
        try {
            expect(detectAnkiExportHost()).toEqual({ available: true });
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it("writeNodeCollection 生成可被 parseAnkiPackage 无损读回的真实 SQLite 库", async () => {
        installRequire();
        try {
            const built = await buildAnkiPackageBytes(
                {
                    deckName: "日语::N2",
                    now: 1_700_000_000_000,
                    cards: [
                        { id: "card-1", front: "こんにちは", back: "hello", tags: ["日语", "问候"], deck: "日语::N2" },
                        { id: "card-2", front: "瓜", back: "melon", tags: ["水果"] },
                    ],
                },
                writeNodeCollection,
            );
            expect(built.bytes.length).toBeGreaterThan(0);

            const pkg = parseAnkiPackage(built.bytes, nodeSqliteAdapter);
            expect(pkg.issues).toEqual([]);
            expect(pkg.notes).toHaveLength(2);
            expect(pkg.notes.map(note => note.fields)).toEqual([
                ["こんにちは", "hello"],
                ["瓜", "melon"],
            ]);
            expect(pkg.notes[0]!.tags.sort()).toEqual(["日语", "问候"].sort());
            expect(pkg.decks?.map(deck => deck.name)).toContain("日语::N2");
            expect(pkg.media).toEqual([]);
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it("临时目录在建库后清理干净（不残留 collection.anki2）", async () => {
        installRequire();
        const before = new Set(fs.readdirSync(os.tmpdir()).filter(name => name.startsWith("lv-anki-export-")));
        try {
            const built = await buildAnkiPackageBytes(
                { deckName: "T", now: 1_700_000_000_000, cards: [{ id: "c1", front: "f", back: "b" }] },
                writeNodeCollection,
            );
            expect(built.stats.notes).toBe(1);
        } finally {
            vi.unstubAllGlobals();
        }
        const leftovers = () => fs.readdirSync(os.tmpdir()).filter(name => name.startsWith("lv-anki-export-") && !before.has(name));
        // Windows 删目录可能被短暂占用：给清理一点重试窗口再断言，避免把「慢」误判成「泄漏」
        for (let attempt = 0; attempt < 10 && leftovers().length > 0; attempt++) {
            await new Promise(resolve => setTimeout(resolve, 20));
        }
        expect(leftovers()).toEqual([]);
    });

    it("媒体读取失败不抛错、不出现在结果 Map 里（由调用方报缺失）", async () => {
        // 宿主没有 fetch 目标时 readOneAsset 走 catch 分支：整体仍应返回空 Map
        const originalFetch = globalThis.fetch;
        vi.stubGlobal("fetch", () => Promise.reject(new Error("offline")));
        try {
            const map = await readAssetsAsBytes(["assets/missing.png"]);
            expect(map.size).toBe(0);
        } finally {
            vi.stubGlobal("fetch", originalFetch);
        }
    });
});
