import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
    ZIP_METHOD_DEFLATE,
    ZIP_METHOD_STORED,
    buildAnkiCollectionSql,
    buildAnkiPackageBytes,
    deflateRawAsync,
    writeDeflateZip,
    writeDeflateZipAsync,
    writeStoredZip,
    type AnkiCollectionRows,
    type AnkiExportInput,
} from "@/core/anki-export";
import { parseAnkiPackageAsync, readZipEntriesAsync } from "@/core/anki-package";
import { nodeSqliteAdapter } from "./helpers/anki-fixture";

const NOW = 1_760_000_000_000;

function writeAnkiCollection(rows: AnkiCollectionRows): Uint8Array {
    const dir = mkdtempSync(join(tmpdir(), "lv-anki-deflate-"));
    const dbPath = join(dir, "collection.anki2");
    const db = new DatabaseSync(dbPath);
    try {
        for (const statement of buildAnkiCollectionSql(rows)) {
            if (statement.params.length === 0) db.exec(statement.sql);
            else db.prepare(statement.sql).run(...(statement.params as never[]));
        }
    } finally {
        db.close();
    }
    const bytes = new Uint8Array(readFileSync(dbPath));
    rmSync(dir, { recursive: true, force: true });
    return bytes;
}

/** 从 ZIP Local File Header 直接解析每个条目的压缩方式（method: 0=STORED, 8=DEFLATE） */
function inspectZipLocalMethods(zip: Uint8Array): Map<string, { method: number; compressedSize: number; uncompressedSize: number }> {
    const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
    const decoder = new TextDecoder();
    const out = new Map<string, { method: number; compressedSize: number; uncompressedSize: number }>();
    let offset = 0;
    while (offset + 30 <= zip.byteLength && view.getUint32(offset, true) === 0x04034b50) {
        const method = view.getUint16(offset + 8, true);
        const compressedSize = view.getUint32(offset + 18, true);
        const uncompressedSize = view.getUint32(offset + 22, true);
        const nameLen = view.getUint16(offset + 26, true);
        const extraLen = view.getUint16(offset + 28, true);
        const name = decoder.decode(zip.subarray(offset + 30, offset + 30 + nameLen));
        out.set(name, { method, compressedSize, uncompressedSize });
        offset += 30 + nameLen + extraLen + compressedSize;
    }
    return out;
}

describe("T-W3-05 · anki-export DEFLATE 压缩与往返一致性", () => {
    it("buildAnkiPackageBytes 对 collection.anki2 使用 DEFLATE(method=8)，体积显著小于 STORED 且往返 100% 一致", async () => {
        const cards = Array.from({ length: 16 }, (_, i) => ({
            id: `card-${i + 1}`,
            front: `第 ${i + 1} 题：请解释 FSRS 遗忘曲线中稳定性与可提取性的关系 ![](assets/fig.svg)`,
            back: `第 ${i + 1} 答案：R(t,S) = (1 + 19/81 * t / S)^(-0.5)，重复文本用于检验压缩率`.repeat(4),
            tags: ["FSRS", "压缩验证", `batch-${i % 4}`],
            deck: i % 2 === 0 ? "认知科学::记忆" : "认知科学::间隔重复",
        }));
        const svgMedia = new TextEncoder().encode(`<svg xmlns="http://www.w3.org/2000/svg">${"<rect width='10' height='10'/>".repeat(80)}</svg>`);
        const tinyPng = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

        let rawDbBytes = new Uint8Array(0);
        const input: AnkiExportInput = {
            deckName: "认知科学",
            now: NOW,
            cards,
            media: [
                { name: "assets/fig.svg", bytes: svgMedia },
                { name: "assets/tiny.png", bytes: tinyPng },
            ],
        };

        const exported = await buildAnkiPackageBytes(input, (rows) => {
            rawDbBytes = writeAnkiCollection(rows);
            return rawDbBytes;
        });

        // 1) 与旧 STORED 打包体积对比：DEFLATE 显著缩小
        const storedEquivalent = writeStoredZip([
            { name: "collection.anki2", data: rawDbBytes },
            { name: "media", data: new TextEncoder().encode(JSON.stringify(exported.mediaManifest)) },
            { name: "0", data: svgMedia },
            { name: "1", data: tinyPng },
        ]);
        expect(exported.bytes.length).toBeLessThan(storedEquivalent.length * 0.6);

        // 2) 检查 ZIP 头压缩方法：SQLite 库与可压缩 SVG 均为 method=8 (DEFLATE)
        const methods = inspectZipLocalMethods(exported.bytes);
        const dbHeader = methods.get("collection.anki2")!;
        expect(dbHeader.method).toBe(ZIP_METHOD_DEFLATE);
        expect(dbHeader.compressedSize).toBeLessThan(dbHeader.uncompressedSize);
        expect(methods.get("0")!.method).toBe(ZIP_METHOD_DEFLATE);
        // 极小 8 字节 PNG 不可压缩，自动保底 STORED(0) 不负优化体积
        expect(methods.get("1")!.method).toBe(ZIP_METHOD_STORED);

        // 3) 完整往返解析（parseAnkiPackageAsync + readZipEntriesAsync）：所有卡、标签、卡组、媒体字节逐字节一致
        const parsed = await parseAnkiPackageAsync(exported.bytes, nodeSqliteAdapter);
        expect(parsed.issues).toEqual([]);
        expect(parsed.notes).toHaveLength(16);
        expect(parsed.cards).toHaveLength(16);
        expect(parsed.notes[0].fields[0]).toContain("![](fig.svg)");
        expect(parsed.notes[0].fields[1]).toBe(cards[0].back);

        const { entries, unsupported } = await readZipEntriesAsync(exported.bytes);
        expect(unsupported).toEqual([]);
        expect(Buffer.compare(Buffer.from(entries.find((e) => e.name === "collection.anki2")!.data), Buffer.from(rawDbBytes))).toBe(0);
        expect(Buffer.compare(Buffer.from(entries.find((e) => e.name === "0")!.data), Buffer.from(svgMedia))).toBe(0);
        expect(Buffer.compare(Buffer.from(entries.find((e) => e.name === "1")!.data), Buffer.from(tinyPng))).toBe(0);

        // 4) 确定性：同输入再次构建逐字节完全一致（复用 rawDbBytes 避免重复写临时 SQLite）
        const exportedAgain = await buildAnkiPackageBytes(input, () => rawDbBytes);
        expect(Buffer.compare(Buffer.from(exported.bytes), Buffer.from(exportedAgain.bytes))).toBe(0);
    }, 15_000);

    it("writeDeflateZip 同步与 writeDeflateZipAsync 异步往返一致，且支持 Web CompressionStream 回退", async () => {
        const textData = new TextEncoder().encode("小驴闪卡 DEFLATE 确定性压缩测试\n".repeat(200));
        const syncZip = writeDeflateZip([{ name: "doc.txt", data: textData }]);
        const asyncZip = await writeDeflateZipAsync([{ name: "doc.txt", data: textData }]);
        expect(Buffer.compare(Buffer.from(syncZip), Buffer.from(asyncZip))).toBe(0);

        const decoded = await readZipEntriesAsync(syncZip);
        expect(decoded.unsupported).toEqual([]);
        expect(Buffer.compare(Buffer.from(decoded.entries[0].data), Buffer.from(textData))).toBe(0);

        // 模拟浏览器环境（无 node:zlib require/getBuiltinModule），验证 CompressionStream("deflate-raw") 异步路径
        const g = globalThis as Record<string, unknown>;
        const origReq = g.require;
        const origGetBuiltin = (process as unknown as { getBuiltinModule?: unknown }).getBuiltinModule;
        try {
            g.require = undefined;
            (process as unknown as { getBuiltinModule?: unknown }).getBuiltinModule = undefined;
            const streamDeflated = await deflateRawAsync(textData);
            if (typeof g.CompressionStream === "function") {
                expect(streamDeflated).not.toBeNull();
                expect(streamDeflated!.length).toBeLessThan(textData.length);
            }
            const browserZip = await writeDeflateZipAsync([{ name: "doc.txt", data: textData }]);
            const browserDecoded = await readZipEntriesAsync(browserZip);
            expect(browserDecoded.unsupported).toEqual([]);
            expect(Buffer.compare(Buffer.from(browserDecoded.entries[0].data), Buffer.from(textData))).toBe(0);
        } finally {
            g.require = origReq;
            (process as unknown as { getBuiltinModule?: unknown }).getBuiltinModule = origGetBuiltin;
        }
    });
});
