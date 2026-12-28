import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import {
    buildAnkiPackageBytes,
    buildAnkiCollectionSql,
    mediaToAnkiFields,
    type AnkiCollectionRows,
} from "../src/core/anki-export";
import { parseAnkiPackage, parseMediaManifest, type AnkiPackage } from "../src/core/anki-package";
import { buildImportPreview } from "../src/core/anki-preview";
import { composeCardLine } from "../src/core/anki-import";
import { parseMediaRefs } from "../src/core/media-refs";
import { collectMediaNames, splitCardFaces } from "@/bootstrap/export-actions";
import { buildAnki2DbBytes, buildApkg, bytesOf, makeZip, nodeSqliteAdapter } from "./helpers/anki-fixture";

/** 生产端同样形态的 writeCollection：node:sqlite 建库 → 读回字节。 */
function writeAnkiCollection(rows: AnkiCollectionRows): Uint8Array {
    const dir = mkdtempSync(join(tmpdir(), "lv-anki-roundtrip-"));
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

function fakePackage(partial: Partial<AnkiPackage>): AnkiPackage {
    return {
        kind: "apkg",
        models: [],
        decks: [{ id: "1", name: "Default" }],
        notes: [],
        cards: [],
        revlogCount: 0,
        media: [],
        issues: [],
        ...partial,
    };
}

function cardFor(noteGuid: string, index: number) {
    return {
        id: `c-${noteGuid}-${index}`,
        noteGuid,
        deckId: "1",
        ord: index,
        type: 0,
        queue: 0,
        due: 0,
        ivl: 0,
        factor: 0,
        reps: 0,
        lapses: 0,
    };
}

describe("B-ANKI-01/02/06 包格式", () => {
    it("B-ANKI-01：双 collection 优先真实 collection.anki21，现代 apkg 的 kind 不为 colpkg", () => {
        const realDb = buildAnki2DbBytes([{ guid: "real-guid", flds: "真问题\x1f真答案" }], [{ nid: 1700000000000 }]);
        const pkg = parseAnkiPackage(
            makeZip([
                { name: "collection.anki2", data: bytesOf("This file requires a newer version of Anki.") },
                { name: "collection.anki21", data: realDb },
                { name: "media", data: bytesOf("{}") },
            ]),
            nodeSqliteAdapter,
        );
        expect(pkg.kind).toBe("apkg");
        expect(pkg.notes.map((n) => n.guid)).toEqual(["real-guid"]);
        expect(pkg.notes[0].fields).toEqual(["真问题", "真答案"]);
        expect(pkg.cards.map((c) => c.noteGuid)).toEqual(["real-guid"]);
    });

    it("B-ANKI-02：collection.anki21b / zstd 魔数明确 fail-closed，且不打开占位库", () => {
        const zstd = new Uint8Array([0x28, 0xb5, 0x2f, 0xfd, 0, 1, 2, 3]);
        const open = vi.fn(nodeSqliteAdapter);
        expect(() => parseAnkiPackage(
            makeZip([
                { name: "meta", data: bytesOf("zstd-package") },
                { name: "collection.anki2", data: bytesOf("This file requires a newer version of Anki.") },
                { name: "collection.anki21b", data: zstd },
                { name: "media", data: zstd },
            ]),
            open,
        )).toThrow(/暂不支持 Anki 2\.1\.50\+ zstd 新格式（collection\.anki21b）/);
        expect(open).not.toHaveBeenCalled();

        const db = buildAnki2DbBytes([{ guid: "g-media-zstd", flds: "问\x1f答" }]);
        expect(() => parseAnkiPackage(
            makeZip([
                { name: "collection.anki2", data: db },
                { name: "media", data: zstd },
            ]),
            nodeSqliteAdapter,
        )).toThrow(/暂不支持 Anki 2\.1\.50\+ zstd 新格式/);
    });

    it("B-ANKI-06：media manifest 引用的 zip 条目缺失 → 写入 issues", () => {
        const db = buildAnki2DbBytes([{ guid: "g-media-missing-entry", flds: "问\x1f答" }]);
        const pkg = parseAnkiPackage(
            buildApkg(db, { "0": "ok.png", "1": "missing.png" }, [{ name: "0", data: bytesOf("img") }]),
            nodeSqliteAdapter,
        );
        expect(pkg.media).toEqual(["ok.png", "missing.png"]);
        expect(pkg.issues.some((i) => i.includes("media 清单引用的条目缺失") && i.includes("1") && i.includes("missing.png"))).toBe(true);

        const direct = parseMediaManifest([{ name: "media", data: bytesOf(JSON.stringify({ "0": "a.png" })) }]);
        expect(direct.media).toEqual(["a.png"]);
        expect(direct.issue).toContain("0(a.png)");
    });
});

describe("B-ANKI-03/07 预览损失诚实性", () => {
    it("B-ANKI-03：3 模板/3 卡不再静默丢第 3 张，明确记录无法忠实拆分的损失", () => {
        const pkg = fakePackage({
            models: [{ id: "m3", name: "三模板", fieldNames: ["F", "B", "X"], templateNames: ["T1", "T2", "T3"] }],
            notes: [{ guid: "g-mt3", modelId: "m3", tags: [], fields: ["三面正面", "三面背面", "三面附加"], sortField: "三面正面", mod: 0 }],
            cards: [0, 1, 2].map((i) => cardFor("g-mt3", i)),
        });
        const preview = buildImportPreview(pkg);
        expect(preview.cards).toHaveLength(0);
        expect(preview.losses.some((l) => l.guid === "g-mt3" && l.reason.includes("3 张") && l.reason.includes("无法忠实拆分"))).toBe(true);
    });

    it("B-ANKI-03：恰 2 模板/2 卡仍按正向+反向拆分", () => {
        const pkg = fakePackage({
            models: [{ id: "m2", name: "双向", fieldNames: ["Front", "Back"], templateNames: ["正向", "反向"] }],
            notes: [{ guid: "g-rev2", modelId: "m2", tags: [], fields: ["苹果", "apple"], sortField: "苹果", mod: 0 }],
            cards: [0, 1].map((i) => cardFor("g-rev2", i)),
        });
        const preview = buildImportPreview(pkg);
        expect(preview.cards.map((c) => c.guid)).toEqual(["g-rev2", "g-rev2:rev"]);
        expect(preview.losses).toEqual([]);
    });

    it("B-ANKI-07：单字段非完形卡给出明确原因，不误报答面为空", () => {
        const pkg = fakePackage({
            models: [{ id: "m1", name: "单字段", fieldNames: ["内容"], templateNames: ["卡 1"] }],
            notes: [{ guid: "g-single", modelId: "m1", tags: [], fields: ["只有单字段内容"], sortField: "只有单字段内容", mod: 0 }],
            cards: [cardFor("g-single", 0)],
        });
        const preview = buildImportPreview(pkg);
        expect(preview.cards).toHaveLength(0);
        expect(preview.losses.find((l) => l.guid === "g-single")?.reason).toBe("暂不支持单字段非完形卡");
    });

    it("B-ANKI-07：单字段完形卡仍可正常导入", () => {
        const pkg = fakePackage({
            models: [{ id: "m1c", name: "单字段完形", fieldNames: ["内容"], templateNames: ["卡 1"] }],
            notes: [{ guid: "g-single-cloze", modelId: "m1c", tags: [], fields: ["{{c1::答案}}"], sortField: "{{c1::答案}}", mod: 0 }],
            cards: [cardFor("g-single-cloze", 0)],
        });
        const preview = buildImportPreview(pkg);
        expect(preview.cards.map((c) => c.guid)).toEqual(["g-single-cloze"]);
        expect(preview.cards[0].question).toBe("==答案==");
    });
});

describe("B-ANKI-04/05 导入→导出→回读", () => {
    it("B-ANKI-04：完形卡导出不再写入 == 标记，回读可重新成卡", async () => {
        const db = buildAnki2DbBytes([{ guid: "g-cloze-rt", flds: "{{c1::80}} 是 HTTP 默认端口\x1f" }], [{ nid: 1700000000000 }]);
        const pkg = parseAnkiPackage(buildApkg(db), nodeSqliteAdapter);
        const preview = buildImportPreview(pkg);
        const card = preview.cards[0]!;
        expect(card.cloze).toBe(true);

        const markdown = composeCardLine(card);
        expect(markdown).toContain("==80==");
        const faces = splitCardFaces({ id: card.guid, markdown, kind: "cloze" });
        expect(faces).not.toBeNull();
        expect(faces!.front).not.toContain("80");
        expect(faces!.back).toBe("80 是 HTTP 默认端口");
        expect(faces!.back).not.toContain("==");

        const result = await buildAnkiPackageBytes(
            { deckName: "完形往返", cards: [{ id: card.guid, front: faces!.front, back: faces!.back, tags: card.tags }] },
            writeAnkiCollection,
        );
        expect(result.stats.notes).toBe(1);
        const rtPkg = parseAnkiPackage(result.bytes, nodeSqliteAdapter);
        expect(rtPkg.notes[0].fields.some((f) => f.includes("=="))).toBe(false);
        const rtPreview = buildImportPreview(rtPkg);
        expect(rtPreview.stats.importable).toBe(1);
        expect(rtPreview.cards[0]!.question).toContain("[…]");
        expect(rtPreview.cards[0]!.answer).toContain("80");
    });

    it("B-ANKI-05：导入占位符可被 collectMediaNames 识别并改写为 Anki 引用，回读保留 mediaRefs", async () => {
        const db = buildAnki2DbBytes(
            [{ guid: "g-media-rt", flds: '<img src="中文 图片.png">看图\x1f[sound:voice 发音.mp3]听音' }],
            [{ nid: 1700000000000 }],
        );
        const pkg = parseAnkiPackage(
            buildApkg(db, { "0": "中文 图片.png", "1": "voice 发音.mp3" }, [
                { name: "0", data: bytesOf("img-bytes") },
                { name: "1", data: bytesOf("audio-bytes") },
            ]),
            nodeSqliteAdapter,
        );
        const preview = buildImportPreview(pkg);
        const card = preview.cards[0]!;
        expect(card.mediaRefs).toEqual(["中文 图片.png", "voice 发音.mp3"]);
        expect(card.question).toContain("[图片: 中文 图片.png]");
        expect(card.answer).toContain("[音频: voice 发音.mp3]");

        const faces = splitCardFaces({
            id: card.guid,
            markdown: "",
            kind: "qa",
            question: card.question,
            answer: card.answer,
        });
        expect(faces).not.toBeNull();
        expect(parseMediaRefs(faces!.front).refs).toMatchObject([{ syntax: "placeholder", normalized: "中文 图片.png" }]);
        expect(parseMediaRefs(faces!.back).refs).toMatchObject([{ syntax: "placeholder", normalized: "voice 发音.mp3" }]);
        expect(collectMediaNames([faces!.front, faces!.back])).toEqual(["中文 图片.png", "voice 发音.mp3"]);

        const direct = mediaToAnkiFields(faces!.front, faces!.back, [
            { name: "中文 图片.png", bytes: new Uint8Array([1]) },
            { name: "voice 发音.mp3", bytes: new Uint8Array([2]) },
        ]);
        expect(direct.front).toContain('<img src="中文 图片.png">');
        expect(direct.back).toContain("[sound:voice 发音.mp3]");
        expect(direct.issues).toEqual([]);

        const result = await buildAnkiPackageBytes(
            {
                deckName: "媒体往返",
                cards: [{ id: card.guid, front: faces!.front, back: faces!.back, tags: card.tags }],
                media: [
                    { name: "中文 图片.png", bytes: bytesOf("img-bytes") },
                    { name: "voice 发音.mp3", bytes: bytesOf("audio-bytes") },
                ],
            },
            writeAnkiCollection,
        );
        expect(result.issues.filter((i) => i.includes("未提供字节"))).toEqual([]);
        const rtPkg = parseAnkiPackage(result.bytes, nodeSqliteAdapter);
        const rtPreview = buildImportPreview(rtPkg);
        expect(rtPreview.stats.importable).toBe(1);
        expect(rtPreview.cards[0]!.mediaRefs).toEqual(["中文 图片.png", "voice 发音.mp3"]);
        expect(rtPreview.stats.mediaMissing).toBe(0);
    });
});
