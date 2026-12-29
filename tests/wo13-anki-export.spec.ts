import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
    ANKI_EXPORT_FIELD_MAX_BYTES,
    ANKI_EXPORT_MAX_TAGS,
    ANKI_EXPORT_SCHEMA_VERSION,
    buildAnkiCollectionRows,
    buildAnkiCollectionSql,
    buildAnkiPackageBytes,
    crc32,
    mediaToAnkiFields,
    stableAnkiGuid,
    writeStoredZip,
    type AnkiCollectionRows,
    type AnkiExportInput,
} from "../src/core/anki-export";
import { parseAnkiPackageAsync, parseMediaManifest, readZipEntries, readZipEntriesAsync } from "../src/core/anki-package";
import { crc32 as fixtureCrc32, nodeSqliteAdapter } from "./helpers/anki-fixture";

/**
 * WO-13 轨 A1：legacy schema 11 .apkg 导出。
 * 写库走生产同一份 `buildAnkiCollectionSql`（node:sqlite），回读走既有 `parseAnkiPackage`，
 * 因此这些断言同时验证「导出契约」与「解析器契约」两侧。
 */

const bytesOf = (text: string) => new TextEncoder().encode(text);
const NOW = 1_760_000_000_000;

/** 生产端同样形态的 writeCollection：node:sqlite 建库 → 读回字节。 */
function writeAnkiCollection(rows: AnkiCollectionRows): Uint8Array {
    const dir = mkdtempSync(join(tmpdir(), "lv-anki-export-"));
    const dbPath = join(dir, "collection.anki2");
    const db = new DatabaseSync(dbPath);
    try {
        for (const statement of buildAnkiCollectionSql(rows)) {
            if (statement.params.length === 0) {
                db.exec(statement.sql);
            } else {
                db.prepare(statement.sql).run(...(statement.params as never[]));
            }
        }
    } finally {
        db.close();
    }
    const bytes = new Uint8Array(readFileSync(dbPath));
    rmSync(dir, { recursive: true, force: true });
    return bytes;
}

function counterIdGen(start = 1_700_000_000_000): () => number {
    let next = start;
    return () => {
        next += 1;
        return next;
    };
}

const BASE_INPUT: AnkiExportInput = {
    deckName: "日语::N2",
    now: NOW,
    cards: [
        { id: "blk-1", front: "こんにちは ![](assets/a.png)", back: "hello", tags: ["日语", "N2"] },
        { id: "blk-2", front: "瓜", back: "melon", deck: "水果::夏季" },
    ],
    media: [{ name: "assets/a.png", bytes: new Uint8Array([137, 80, 78, 71, 1, 2, 3]) }],
};

describe("anki-export 往返（buildAnkiPackageBytes → parseAnkiPackage）", () => {
    it("notes 数、fields、tags、decks、媒体清单都无损", async () => {
        const result = await buildAnkiPackageBytes(BASE_INPUT, writeAnkiCollection);
        const pkg = await parseAnkiPackageAsync(result.bytes, nodeSqliteAdapter);

        expect(pkg.kind).toBe("apkg");
        expect(pkg.notes).toHaveLength(2);
        expect(pkg.cards).toHaveLength(2);
        expect(pkg.issues).toEqual([]);

        // 字段精确 [front, back]，且媒体引用已改写成裸文件名
        expect(pkg.notes[0].fields).toEqual(["こんにちは ![](a.png)", "hello"]);
        expect(pkg.notes[1].fields).toEqual(["瓜", "melon"]);
        // tags 集合相等
        expect(new Set(pkg.notes[0].tags)).toEqual(new Set(["日语", "N2"]));
        expect(pkg.notes[1].tags).toEqual([]);
        // decks 名（含 "::" 层级）与输入一致
        const deckNames = (pkg.decks ?? []).map((deck) => deck.name);
        expect(deckNames).toContain("日语::N2");
        expect(deckNames).toContain("水果::夏季");
        expect(deckNames).toContain("Default");
        // 媒体清单与导出侧 mediaNames 一致
        expect(pkg.media).toEqual(result.mediaNames);
        expect(result.mediaNames).toEqual(["a.png"]);
        expect(result.mediaManifest).toEqual({ "0": "a.png" });
        expect(result.stats).toEqual({ notes: 2, cards: 2, media: 1, skipped: 0 });
        expect(result.issues).toEqual([]);
    });

    it("包内媒体条目名与 media 清单一一对应，且字节原样", async () => {
        const result = await buildAnkiPackageBytes(BASE_INPUT, writeAnkiCollection);
        const { entries } = await readZipEntriesAsync(result.bytes);
        const names = entries.map((entry) => entry.name).sort();
        expect(names).toEqual(["0", "collection.anki2", "media"]);
        expect(entries.find((entry) => entry.name === "0")!.data).toEqual(new Uint8Array([137, 80, 78, 71, 1, 2, 3]));
        expect(parseMediaManifest(entries).media).toEqual(["a.png"]);
    });

    it("无媒体时仍写出空清单，parseAnkiPackage 不报 issue", async () => {
        const result = await buildAnkiPackageBytes(
            { deckName: "默认", now: NOW, idGen: counterIdGen(), cards: [{ id: "a", front: "问", back: "答" }] },
            writeAnkiCollection,
        );
        const pkg = await parseAnkiPackageAsync(result.bytes, nodeSqliteAdapter);
        expect(result.mediaManifest).toEqual({});
        expect(pkg.media).toEqual([]);
        expect(pkg.issues).toEqual([]);
    });

    it("同 input + 同 now + 同 idGen → 字节完全一致（可回归）", async () => {
        const first = await buildAnkiPackageBytes(BASE_INPUT, writeAnkiCollection);
        const second = await buildAnkiPackageBytes(BASE_INPUT, writeAnkiCollection);
        expect(Buffer.compare(Buffer.from(first.bytes), Buffer.from(second.bytes))).toBe(0);
    }, 15_000);

    it("idGen 非法时抛错而不是写出坏 id", async () => {
        await expect(buildAnkiPackageBytes(
            { deckName: "d", now: NOW, idGen: () => 0, cards: [{ id: "a", front: "问", back: "答" }] },
            writeAnkiCollection,
        )).rejects.toThrow(/idGen/);
    });

    it("writeCollection 返回值不合法 → 明确报错", async () => {
        await expect(buildAnkiPackageBytes(BASE_INPUT, () => new Uint8Array(0))).rejects.toThrow(/writeCollection/);
    });
});

describe("anki-export 跳过与诚实记账", () => {
    it("空 front / 空 back / 空白字段：跳过并计入 skipped + issues，绝不导出半张卡", async () => {
        const result = await buildAnkiPackageBytes(
            {
                deckName: "d",
                now: NOW,
                idGen: counterIdGen(),
                cards: [
                    { id: "ok", front: "问", back: "答" },
                    { id: "no-front", front: "   ", back: "答" },
                    { id: "no-back", front: "问", back: "" },
                ],
            },
            writeAnkiCollection,
        );
        const pkg = await parseAnkiPackageAsync(result.bytes, nodeSqliteAdapter);
        expect(pkg.notes).toHaveLength(1);
        expect(result.stats.skipped).toBe(2);
        expect(result.stats.notes).toBe(1);
        expect(result.issues.some((issue) => issue.includes("no-front") && issue.includes("正面"))).toBe(true);
        expect(result.issues.some((issue) => issue.includes("no-back") && issue.includes("背面"))).toBe(true);
    });

    it("重复卡片 id：两张都导出但 guid 不同，并记 issue", async () => {
        const result = await buildAnkiPackageBytes(
            {
                deckName: "d",
                now: NOW,
                idGen: counterIdGen(),
                cards: [
                    { id: "dup", front: "问一", back: "答一" },
                    { id: "dup", front: "问二", back: "答二" },
                ],
            },
            writeAnkiCollection,
        );
        const pkg = await parseAnkiPackageAsync(result.bytes, nodeSqliteAdapter);
        expect(pkg.notes).toHaveLength(2);
        expect(pkg.notes[0].guid).not.toBe(pkg.notes[1].guid);
        expect(result.issues.some((issue) => issue.includes("重复"))).toBe(true);
    });

    it("单字段 > 1 MiB：截断到 1 MiB 并记 issue", async () => {
        const huge = "a".repeat(ANKI_EXPORT_FIELD_MAX_BYTES + 4096);
        const result = await buildAnkiPackageBytes(
            { deckName: "d", now: NOW, idGen: counterIdGen(), cards: [{ id: "big", front: huge, back: "答" }] },
            writeAnkiCollection,
        );
        const pkg = await parseAnkiPackageAsync(result.bytes, nodeSqliteAdapter);
        const front = pkg.notes[0].fields[0];
        expect(bytesOf(front).length).toBe(ANKI_EXPORT_FIELD_MAX_BYTES);
        expect(result.issues.some((issue) => issue.includes("超长"))).toBe(true);
    });

    it("标签超过 64：截断并记 issue；含空白的标签被改写", async () => {
        const tags = Array.from({ length: ANKI_EXPORT_MAX_TAGS + 6 }, (_, index) => `tag-${index}`);
        tags.push("含 空格");
        const result = await buildAnkiPackageBytes(
            { deckName: "d", now: NOW, idGen: counterIdGen(), cards: [{ id: "t", front: "问", back: "答", tags }] },
            writeAnkiCollection,
        );
        const pkg = await parseAnkiPackageAsync(result.bytes, nodeSqliteAdapter);
        expect(pkg.notes[0].tags).toHaveLength(ANKI_EXPORT_MAX_TAGS);
        expect(result.issues.some((issue) => issue.includes("标签数"))).toBe(true);
        expect(result.issues.some((issue) => issue.includes("含 空格"))).toBe(true);
    });

    it("字段里的 \\x1f 被移除（否则会串字段）并记 issue", async () => {
        const result = await buildAnkiPackageBytes(
            { deckName: "d", now: NOW, idGen: counterIdGen(), cards: [{ id: "x", front: "问\x1f半", back: "答" }] },
            writeAnkiCollection,
        );
        const pkg = await parseAnkiPackageAsync(result.bytes, nodeSqliteAdapter);
        expect(pkg.notes[0].fields).toEqual(["问半", "答"]);
        expect(result.issues.some((issue) => issue.includes("x1f"))).toBe(true);
    });
});

describe("anki-export 媒体", () => {
    it("三种引用语法都改写成裸文件名", () => {
        const rewritten = mediaToAnkiFields(
            '![](assets/a.png) <img src="assets/b.jpg" width="20"> [sound:assets/c.mp3]',
            "<img src='assets/b.jpg'>",
            [
                { name: "assets/a.png", ankiName: "a.png" },
                { name: "assets/b.jpg", ankiName: "b.jpg" },
                { name: "assets/c.mp3", ankiName: "c.mp3" },
            ],
        );
        expect(rewritten.front).toBe('![](a.png) <img src="b.jpg" width="20"> [sound:c.mp3]');
        expect(rewritten.back).toBe('<img src="b.jpg">');
        expect(rewritten.issues).toEqual([]);
    });

    it("引用未提供字节：保留原文并记 issue（不静默、不制造坏链接）", () => {
        const rewritten = mediaToAnkiFields("![](assets/missing.png)", "", []);
        expect(rewritten.front).toBe("![](assets/missing.png)");
        expect(rewritten.issues.some((issue) => issue.includes("missing.png"))).toBe(true);
    });

    it("也可直接传原始媒体条目（无落点名时按基名改写）", () => {
        const rewritten = mediaToAnkiFields("![](assets/a.png)", "", [{ name: "assets/a.png", bytes: new Uint8Array([1]) }]);
        expect(rewritten.front).toBe("![](a.png)");
        expect(rewritten.issues).toEqual([]);
    });

    it("外链媒体不改写并记 issue", () => {
        const rewritten = mediaToAnkiFields("![](https://example.com/x.png)", "", []);
        expect(rewritten.front).toBe("![](https://example.com/x.png)");
        expect(rewritten.issues.some((issue) => issue.includes("外链"))).toBe(true);
    });

    it("同名同字节复用同一条；同名不同字节重命名并记 issue", async () => {
        const sameBytes = new Uint8Array([1, 2, 3]);
        const reuse = await buildAnkiPackageBytes(
            {
                deckName: "d",
                now: NOW,
                idGen: counterIdGen(),
                cards: [{ id: "a", front: "![](a.png)", back: "答" }],
                media: [{ name: "assets/a.png", bytes: sameBytes }, { name: "other/a.png", bytes: sameBytes }],
            },
            writeAnkiCollection,
        );
        expect(reuse.mediaNames).toEqual(["a.png"]);
        expect(reuse.stats.media).toBe(1);

        const conflict = await buildAnkiPackageBytes(
            {
                deckName: "d",
                now: NOW,
                idGen: counterIdGen(),
                cards: [{ id: "a", front: "![](a.png)", back: "答" }],
                media: [{ name: "a.png", bytes: new Uint8Array([1]) }, { name: "a.png", bytes: new Uint8Array([2]) }],
            },
            writeAnkiCollection,
        );
        expect(conflict.mediaNames).toEqual(["a.png", "a-2.png"]);
        expect(conflict.mediaManifest).toEqual({ "0": "a.png", "1": "a-2.png" });
        expect(conflict.issues.some((issue) => issue.includes("a-2.png"))).toBe(true);
        const pkg = await parseAnkiPackageAsync(conflict.bytes, nodeSqliteAdapter);
        expect(pkg.media).toEqual(["a.png", "a-2.png"]);
        // 引用命中最先出现的那一份
        expect(pkg.notes[0].fields[0]).toBe("![](a.png)");
    });

    it("缺失文件名的媒体条目被跳过并记 issue", async () => {
        const result = await buildAnkiPackageBytes(
            {
                deckName: "d",
                now: NOW,
                idGen: counterIdGen(),
                cards: [{ id: "a", front: "问", back: "答" }],
                media: [{ name: "   ", bytes: new Uint8Array([9]) }],
            },
            writeAnkiCollection,
        );
        expect(result.stats.media).toBe(0);
        expect(result.issues.some((issue) => issue.includes("缺少文件名"))).toBe(true);
    });
});

describe("anki-export 行契约与工具函数", () => {
    it("buildAnkiCollectionRows：模型字段、flds 分隔符、cards 调度字段、col 版本", () => {
        const rows = buildAnkiCollectionRows({
            deckName: "日语::N2",
            now: NOW,
            idGen: counterIdGen(),
            cards: [{ id: "c1", front: "问", back: "答", tags: ["t1"] }],
        });
        expect(rows.schemaVersion).toBe(ANKI_EXPORT_SCHEMA_VERSION);
        expect(rows.crt).toBe(Math.floor(NOW / 1000));
        expect(rows.scm).toBe(NOW);
        expect(rows.notes).toHaveLength(1);
        expect(rows.notes[0].flds).toBe("问\x1f答");
        expect(rows.notes[0].tags).toBe("t1");
        expect(rows.notes[0].sfld).toBe("问");
        expect(rows.cards[0]).toMatchObject({ ord: 0, type: 0, queue: 0, due: 1, ivl: 0, factor: 0, reps: 0, lapses: 0 });
        expect(rows.revlog).toEqual([]);
        expect(rows.graves).toEqual([]);

        const models = JSON.parse(rows.modelsJson) as Record<string, any>;
        const model = Object.values(models)[0];
        expect(model.name).toBe("小驴闪卡 · 基础");
        expect(model.flds.map((field: any) => field.name)).toEqual(["正面", "背面"]);
        expect(model.tmpls.map((tmpl: any) => tmpl.name)).toEqual(["卡 1"]);

        const decks = JSON.parse(rows.decksJson) as Record<string, any>;
        expect(Object.values(decks).map((deck: any) => deck.name)).toContain("日语::N2");
    });

    it("buildAnkiCollectionSql：先建表再逐行 INSERT（参数化）", () => {
        const rows = buildAnkiCollectionRows({
            deckName: "d",
            now: NOW,
            idGen: counterIdGen(),
            cards: [{ id: "c1", front: "问", back: "答" }],
        });
        const statements = buildAnkiCollectionSql(rows);
        expect(statements.slice(0, 5).every((statement) => statement.sql.startsWith("CREATE TABLE"))).toBe(true);
        const inserts = statements.filter((statement) => statement.sql.startsWith("INSERT"));
        expect(inserts).toHaveLength(3); // col + note + card
        expect(inserts[0].params[0]).toBe(1);
        expect(inserts[1].params).toContain("问\x1f答");
        expect(() => buildAnkiCollectionSql({ ...rows, notes: null as never })).toThrow(/notes/);
    });

    it("stableAnkiGuid：同 id 同 guid、不同 id 不同、定长且非空", () => {
        const a = stableAnkiGuid({ id: "blk-1", front: "", back: "" });
        const b = stableAnkiGuid({ id: "blk-1", front: "another", back: "x" });
        const c = stableAnkiGuid({ id: "blk-2", front: "", back: "" });
        expect(a).toBe(b);
        expect(a).not.toBe(c);
        expect(a).toMatch(/^lv[a-z0-9]{14}$/);
    });

    it("crc32 与既有夹具实现一致", () => {
        const sample = bytesOf("小驴闪卡 anki export 0123456789");
        expect(crc32(sample)).toBe(fixtureCrc32(sample));
        expect(crc32(new Uint8Array(0))).toBe(0);
    });

    it("writeStoredZip：可被 readZipEntries 读回；重复条目名报错", () => {
        const zip = writeStoredZip([
            { name: "a.txt", data: bytesOf("hello") },
            { name: "b/c.txt", data: new Uint8Array([0, 1, 2]) },
        ]);
        const { entries, unsupported } = readZipEntries(zip);
        expect(unsupported).toEqual([]);
        expect(entries.map((entry) => entry.name)).toEqual(["a.txt", "b/c.txt"]);
        expect(new TextDecoder().decode(entries[0].data)).toBe("hello");
        expect(() => writeStoredZip([
            { name: "x", data: new Uint8Array([1]) },
            { name: "x", data: new Uint8Array([2]) },
        ])).toThrow(/重复/);
    });

    it("input 形状非法时抛错（不静默产出空包）", async () => {
        await expect(buildAnkiPackageBytes({ deckName: "  ", cards: [] }, writeAnkiCollection)).rejects.toThrow(/deckName/);
        await expect(buildAnkiPackageBytes({ deckName: "d", cards: null as never }, writeAnkiCollection)).rejects.toThrow(/cards/);
    });
});
