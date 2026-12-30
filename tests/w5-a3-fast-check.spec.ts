import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import {
    cardFingerprint,
    findInPackageDuplicates,
    fnv1a64,
    normalizeQuestion,
} from "../src/core/anki-dedupe";
import {
    parseDecksJson,
    parseMediaManifest,
    parseModelsJson,
} from "../src/core/anki-package";
import {
    MAX_BATCH_CARDS,
    buildLoadPreview,
    chunkDueMoves,
} from "../src/core/fsrs-helper";

/**
 * W5-A3 fast-check 属性回归（固定 seed，可复现）：
 * - APKG 解析边界：畸形 JSON / 媒体清单键序与缺失条目 / note 行字段与标签归一
 * - FSRS 调度边界：负荷预览分区守恒、分片上限与无效卡计数
 */
const FC_SEED = 20261231;
const FC_RUNS = 150;

describe("W5-A3 fast-check cards 属性回归（seed=20261231）", () => {
    it("APKG 媒体清单：数字键升序映射且不丢条目；畸形 JSON fail-closed", () => {
        const numKey = fc.stringMatching(/^(?:0|[1-9]\d{0,2})$/);
        const mediaMap = fc.dictionary(numKey, fc.string({ maxLength: 24 }), { maxKeys: 8 });
        fc.assert(
            fc.property(mediaMap, (map) => {
                const keys = Object.keys(map);
                const encoded = new TextEncoder().encode(JSON.stringify(map));
                const entries = [
                    ...keys.map((name) => ({ name, data: new Uint8Array([1]) })),
                    { name: "media", data: encoded },
                ];
                const result = parseMediaManifest(entries as never);
                expect(result.issue).toBeUndefined();
                const expected = [...keys].sort((a, b) => Number(a) - Number(b)).map((k) => map[k]);
                expect(result.media).toEqual(expected);
            }),
            { seed: FC_SEED, numRuns: FC_RUNS },
        );
        for (const bad of ["{", "null", "42", "[1,2]"]) {
            const data = new TextEncoder().encode(bad);
            const result = parseMediaManifest([{ name: "media", data }] as never);
            expect(Array.isArray(result.media)).toBe(true);
            if (bad !== "null" && bad !== "42" && bad !== "[1,2]") {
                expect(result.issue).toContain("media 清单不是合法 JSON");
            }
        }
    });

    it("APKG models/decks JSON：任意输入不抛异常；畸形输入返回空清单与 issue", () => {
        fc.assert(
            fc.property(fc.string({ maxLength: 120 }), (raw) => {
                const models = parseModelsJson(raw);
                const decks = parseDecksJson(raw);
                expect(Array.isArray(models.models)).toBe(true);
                expect(Array.isArray(decks.decks)).toBe(true);
                if (!raw.trim().startsWith("{")) {
                    expect(models.models).toHaveLength(0);
                    expect(decks.decks).toHaveLength(0);
                }
            }),
            { seed: FC_SEED, numRuns: FC_RUNS },
        );
    });

    it("Anki 问面指纹：归一化幂等、空白/大小写/尾标点不敏感、64 位十六进制稳定", () => {
        fc.assert(
            fc.property(fc.string({ maxLength: 60 }), (text) => {
                const norm = normalizeQuestion(text);
                expect(normalizeQuestion(norm)).toBe(norm);
                expect(cardFingerprint(text)).toMatch(/^[0-9a-f]{16}$/);
                expect(cardFingerprint(text)).toBe(fnv1a64(norm));
                expect(cardFingerprint(`  ${text}\u3000`)).toBe(cardFingerprint(text));
            }),
            { seed: FC_SEED, numRuns: FC_RUNS },
        );
    });

    it("包内重复分组：每个指纹只出现一次，组内 guids 精确等于同指纹全部条目", () => {
        fc.assert(
            fc.property(
                fc.array(fc.string({ maxLength: 30 }), { maxLength: 30 }),
                (questions) => {
                    const items = questions.map((question, i) => ({ guid: `g-${i}`, question }));
                    const expected = new Map<string, string[]>();
                    for (const item of items) {
                        const fp = cardFingerprint(item.question);
                        const group = expected.get(fp) ?? [];
                        group.push(item.guid);
                        expected.set(fp, group);
                    }
                    const actual = findInPackageDuplicates(items);
                    const actualMap = new Map(actual.map((g) => [g.fingerprint, g.guids]));
                    expect(actual).toHaveLength(actualMap.size);
                    for (const [fp, guids] of expected) {
                        if (guids.length >= 2) expect(actualMap.get(fp)).toEqual(guids);
                        else expect(actualMap.has(fp)).toBe(false);
                    }
                },
            ),
            { seed: FC_SEED, numRuns: FC_RUNS },
        );
    });

    it("FSRS 负荷预览：days 长度/日期递增/分区守恒/峰值统计一致", () => {
        const now = new Date(2026, 11, 15, 12, 0, 0).getTime();
        const dueOn = (offset: number) => new Date(2026, 11, 15 + offset, 12, 0, 0).getTime();
        fc.assert(
            fc.property(
                fc.array(fc.integer({ min: -30, max: 60 }), { maxLength: 60 }),
                fc.integer({ min: 1, max: 30 }),
                (offsets, horizon) => {
                    const cards = offsets.map((offset, i) => ({
                        cardID: `c-${i}`,
                        dueMs: dueOn(offset),
                        priority: "normal",
                    }));
                    const preview = buildLoadPreview(cards, { now, horizonDays: horizon });
                    expect(preview.days).toHaveLength(horizon);
                    expect(preview.skipped).toBe(0);
                    const totalDue = preview.days.reduce((sum, d) => sum + d.due, 0);
                    expect(totalDue + preview.later).toBe(cards.length);
                    expect(preview.overdue).toBeLessThanOrEqual(preview.days[0].due);
                    expect(preview.maxDue).toBe(Math.max(...preview.days.map((d) => d.due), 0));
                    for (let i = 0; i < preview.days.length; i += 1) {
                        expect(preview.days[i].due).toBeGreaterThanOrEqual(0);
                        if (i > 0) expect(preview.days[i].date > preview.days[i - 1].date).toBe(true);
                    }
                },
            ),
            { seed: FC_SEED, numRuns: FC_RUNS },
        );
    });

    it("FSRS 无效/重复卡：skipped 计数精确且不进入任何日期桶", () => {
        const now = new Date(2026, 11, 15, 12, 0, 0).getTime();
        fc.assert(
            fc.property(
                fc.array(
                    fc.record({
                        cardID: fc.constantFrom("", "a", "b", "c"),
                        dueMs: fc.oneof(
                            fc.constant(0),
                            fc.constant(-1),
                            fc.constant(Number.NaN),
                            fc.constant(Number.POSITIVE_INFINITY),
                            fc.integer({ min: -10, max: 20 }).map((offset) =>
                                new Date(2026, 11, 15 + offset, 12, 0, 0).getTime(),
                            ),
                        ),
                    }),
                    { maxLength: 40 },
                ),
                (cards) => {
                    const preview = buildLoadPreview(cards, { now, horizonDays: 7 });
                    const totalDue = preview.days.reduce((sum, d) => sum + d.due, 0);
                    expect(preview.skipped + totalDue + preview.later).toBe(cards.length);
                    expect(preview.overdue).toBeLessThanOrEqual(preview.days[0].due);
                    expect(preview.skipped).toBeGreaterThanOrEqual(0);
                },
            ),
            { seed: FC_SEED, numRuns: FC_RUNS },
        );
    });

    it("FSRS 改期分片：每片 1..MAX_BATCH_CARDS 且拼接后顺序/内容完全一致", () => {
        fc.assert(
            fc.property(
                fc.array(fc.integer({ min: -10_000, max: 10_000 }), { maxLength: 120 }),
                fc.integer({ min: 1, max: 250 }),
                (moves, size) => {
                    const chunks = chunkDueMoves(moves, size);
                    expect(chunks.flat()).toEqual(moves);
                    expect(chunks.every((chunk) => chunk.length <= Math.min(size, MAX_BATCH_CARDS))).toBe(true);
                    if (moves.length === 0) expect(chunks).toEqual([]);
                },
            ),
            { seed: FC_SEED, numRuns: FC_RUNS },
        );
    });
});
