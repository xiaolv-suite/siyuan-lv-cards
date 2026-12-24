import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
    blocks: new Map<string, { markdown: string; attrs: Record<string, string> }>(),
    sourceBlocks: new Map<string, { markdown: string; attrs: Record<string, string> }>(),
    disk: new Map<string, unknown>(),
    attrRows: [] as Array<Record<string, string>>,
    blockRows: [] as Array<Record<string, string>>,
    attrWrites: [] as Array<{ id: string; patch: Record<string, string | null> }>,
    updateCalls: [] as Array<{ id: string; markdown: string }>,
    failAttrsOnce: false,
    failManualBackupWriteOnce: false,
}));

vi.mock("@/api/siyuan", () => ({
    getBlockAttrs: vi.fn(async (id: string) => ({ ...(state.blocks.get(id)?.attrs ?? state.sourceBlocks.get(id)?.attrs ?? {}) })),
    getBlockMarkdown: vi.fn(async (id: string) => state.blocks.get(id)?.markdown ?? state.sourceBlocks.get(id)?.markdown ?? ""),
    updateBlock: vi.fn(async (_type: string, markdown: string, id: string) => {
        const block = state.blocks.get(id);
        if (!block) return false;
        state.updateCalls.push({ id, markdown });
        block.markdown = markdown;
        // 真实思源 updateBlock("markdown") 会重置块 IAL、丢弃既有 custom-* 属性。
        const idValue = block.attrs.id;
        const updatedValue = block.attrs.updated;
        block.attrs = {};
        if (idValue !== undefined) block.attrs.id = idValue;
        if (updatedValue !== undefined) block.attrs.updated = updatedValue;
        return true;
    }),
    setBlockAttrs: vi.fn(async (id: string, patch: Record<string, string | null>) => {
        state.attrWrites.push({ id, patch: { ...patch } });
        if (state.failAttrsOnce) {
            state.failAttrsOnce = false;
            throw new Error("setAttrs failed once");
        }
        const block = state.blocks.get(id);
        if (!block) return;
        for (const [key, value] of Object.entries(patch)) {
            if (value === null) delete block.attrs[key];
            else block.attrs[key] = value;
        }
    }),
    sqlQuery: vi.fn(async (stmt: string) => {
        if (stmt.includes("FROM attributes")) return state.attrRows;
        if (stmt.includes("SELECT id, markdown FROM blocks")) {
            return [...state.sourceBlocks.entries()].map(([id, block]) => ({ id, markdown: block.markdown }));
        }
        if (stmt.includes("FROM blocks")) return state.blockRows;
        return [];
    }),
}));

import { readPluginJsonFile } from "@/api/plugin-json-file";
import {
    LEGACY_EXAM_REPAIR_BACKUP_KEY,
} from "@/bootstrap/legacy-exam-repair-host";
import {
    LEGACY_EXAM_MANUAL_BACKUP_KEY,
    LEGACY_EXAM_UNMATCHED_KEEP_KEY,
    applyLegacyExamManualRepair,
    previewLegacyExamManualRepair,
    rollbackLegacyExamManualRepair,
    scanLegacyExamManualPortal,
    searchLegacyExamManualSources,
    setLegacyUnmatchedKept,
} from "@/bootstrap/legacy-exam-manual-host";
import {
    buildLegacyManualExamPlan,
    extractLegacyManualOptions,
    isValidLegacyManualExpectedBefore,
    matchesLegacyManualBefore,
    validateLegacyManualSourceFields,
    type LegacyManualExpectedBefore,
    type LegacyManualRepairInput,
    type LegacyManualRepairRequest,
} from "@/core/legacy-exam-manual";
import type { ExamQuestionSource } from "@/core/legacy-exam-repair";

const PLUGIN = "siyuan-lv-cards";
const PATH_PREFIX = `/data/storage/petal/${PLUGIN}/`;

const sourceBlockId = "20261225000100-srcsingle";
const singleSource: ExamQuestionSource = {
    qid: "q-manual-single",
    blockId: sourceBlockId,
    examType: "single",
    stem: "【单选示例】根据基期与本期数值计算增长率，分母应取下列哪一项？",
    options: ["基期数值", "本期数值", "差值", "平均值"],
    answer: "A",
    analysis: "增长率分母为基期值。",
};

function resetState(): void {
    state.blocks.clear();
    state.sourceBlocks.clear();
    state.disk.clear();
    state.attrRows = [];
    state.blockRows = [];
    state.attrWrites = [];
    state.updateCalls = [];
    state.failAttrsOnce = false;
    state.failManualBackupWriteOnce = false;
}

function stubPluginJsonFetch(): void {
    const fetcher = vi.fn(async (route: string, options: any) => {
        if (route.endsWith("getFile")) {
            const path = JSON.parse(options.body).path as string;
            if (!state.disk.has(path)) return new Response('{"code":404,"data":null}', { status: 202 });
            return new Response(JSON.stringify(state.disk.get(path)));
        }
        if (route.endsWith("putFile")) {
            const path = options.body.get("path") as string;
            if (state.failManualBackupWriteOnce && path.endsWith(LEGACY_EXAM_MANUAL_BACKUP_KEY)) {
                state.failManualBackupWriteOnce = false;
                return new Response('{"code":1,"msg":"simulated cleanup write failure"}', { status: 200 });
            }
            state.disk.set(path, JSON.parse(await options.body.get("file").text()));
            return new Response('{"code":0,"data":null}');
        }
        throw new Error(`unexpected route ${route}`);
    });
    vi.stubGlobal("fetch", fetcher);
}

function addSource(blockId: string, attrs: Record<string, string>, markdown: string): void {
    state.sourceBlocks.set(blockId, { markdown, attrs: { ...attrs } });
    for (const [name, value] of Object.entries(attrs)) state.attrRows.push({ block_id: blockId, name, value });
}

function addSingleSource(): void {
    addSource(sourceBlockId, {
        "custom-exam-id": singleSource.qid,
        "custom-exam-type": "single",
        "custom-exam-answer": "A",
        "custom-exam-analysis": singleSource.analysis!,
    }, [
        singleSource.stem,
        "- A. 基期数值",
        "- B. 本期数值",
        "- C. 差值",
        "- D. 平均值",
    ].join("\n"));
}

function addUnmatchedCard(blockId: string, qid = "q-deleted-old") {
    const markdown = "【判断示例】考试题库中已经删除的一道旧题。 ==见题目解析==";
    const attrs: Record<string, string> = {
        id: blockId,
        updated: "20261224000000",
        memo: "原备注：按基期作分母",
        "custom-riff-decks": "deck-keep",
        "custom-lv-error-reason": "memory-blank",
        "custom-exam-card-qid": qid,
    };
    state.blocks.set(blockId, { markdown, attrs: { ...attrs } });
    state.blockRows.push({ id: blockId, markdown, ial: "" });
    return { markdown, attrs };
}

function manualRequest(blockId: string, fields: Record<string, unknown>): LegacyManualRepairRequest {
    return { blockId, mode: "manual", manual: fields as any };
}

function manualInput(
    blockId: string,
    fields: Record<string, unknown>,
    expected: LegacyManualExpectedBefore,
): LegacyManualRepairInput {
    return { ...manualRequest(blockId, fields), expectedBefore: expected };
}

beforeEach(() => {
    resetState();
    stubPluginJsonFetch();
});

afterEach(() => {
    vi.unstubAllGlobals();
});

describe("12.41 未匹配旧卡人工入口：答案/题源严格校验（复用 exam-answer 统一口径）", () => {
    it("single 仅 1 个选项键、multiple 排序去重、judge 仅对/错、fill 非空、options 合法", () => {
        expect(validateLegacyManualSourceFields({
            examType: "single", stem: "单选题干", options: "A. 甲\nB. 乙\nC. 丙", answer: "B",
        })).toMatchObject({ ok: true, source: { examType: "single", options: ["甲", "乙", "丙"], answer: "B" } });

        expect(validateLegacyManualSourceFields({ examType: "single", stem: "题", options: "甲\n乙\n丙", answer: "AB" }))
            .toEqual({ ok: false, error: "single-choice-needs-one-key" });
        expect(validateLegacyManualSourceFields({ examType: "single", stem: "题", options: "甲\n乙", answer: "AA" }))
            .toEqual({ ok: false, error: "invalid-choice-answer" });
        expect(validateLegacyManualSourceFields({ examType: "single", stem: "题", options: "甲\n乙", answer: "C" }))
            .toEqual({ ok: false, error: "answer-key-out-of-range" });

        expect(validateLegacyManualSourceFields({ examType: "multiple", stem: "多选", options: "甲\n乙\n丙", answer: "C, A, A" }))
            .toMatchObject({ ok: true, source: { answer: "AC" } });
        expect(validateLegacyManualSourceFields({ examType: "multiple", stem: "多选", options: "甲\n乙", answer: "C" }))
            .toEqual({ ok: false, error: "answer-key-out-of-range" });

        expect(validateLegacyManualSourceFields({ examType: "judge", stem: "判断", answer: "对" }))
            .toMatchObject({ ok: true, source: { examType: "judge", answer: "对", options: [] } });
        expect(validateLegacyManualSourceFields({ examType: "judge", stem: "判断", answer: "错" }))
            .toMatchObject({ ok: true, source: { answer: "错" } });
        expect(validateLegacyManualSourceFields({ examType: "judge", stem: "判断", answer: "不确定" }))
            .toEqual({ ok: false, error: "invalid-judge-answer" });

        expect(validateLegacyManualSourceFields({ examType: "fill", stem: "填空", answer: " 80;;100 " }))
            .toMatchObject({ ok: true, source: { examType: "fill", answer: "80;;100", options: [] } });
        expect(validateLegacyManualSourceFields({ examType: "fill", stem: "填空", answer: "   " }))
            .toEqual({ ok: false, error: "missing-answer" });

        expect(validateLegacyManualSourceFields({ examType: "single", stem: "题", options: "仅一个", answer: "A" }))
            .toEqual({ ok: false, error: "choice-options-required" });
        expect(validateLegacyManualSourceFields({
            examType: "single", stem: "题", options: "1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n11", answer: "A",
        })).toEqual({ ok: false, error: "choice-options-too-many" });
        expect(validateLegacyManualSourceFields({ examType: "single", stem: "  ", options: "甲\n乙", answer: "A" }))
            .toEqual({ ok: false, error: "missing-stem" });
        expect(validateLegacyManualSourceFields({ examType: "essay", stem: "题", answer: "A" }))
            .toEqual({ ok: false, error: "invalid-exam-type" });
    });

    it("手工计划保留完整原属性与题干/选项，旧卡预填选项可从正文提取", () => {
        const legacyMarkdown = "【单选示例】旧题干。 A. 甲 B. 乙 C. 丙 D. 丁 ==见题目解析==";
        expect(extractLegacyManualOptions(legacyMarkdown)).toEqual(["甲", "乙", "丙", "丁"]);
        const attrs = {
            memo: "原备注",
            "custom-riff-decks": "deck-1",
            "custom-lv-error-reason": "memory-blank",
            "custom-exam-card-qid": "q-old-qid",
        };
        const built = buildLegacyManualExamPlan({
            candidate: { blockId: "blk-manual-core", markdown: legacyMarkdown, attrs },
            source: {
                qid: "", blockId: "manual-entry", examType: "multiple",
                stem: "新题干", options: ["A", "B", "C"], answer: "C,A", analysis: "解析",
            },
        });
        expect(built.ok).toBe(true);
        if (!built.ok) return;
        expect(built.item.status).toBe("repairable");
        expect(built.item.afterMarkdown).toBe("新题干\nA. A\nB. B\nC. C");
        expect(built.item.afterAttrs).toMatchObject({
            memo: "原备注",
            "custom-riff-decks": "deck-1",
            "custom-lv-error-reason": "memory-blank",
            "custom-exam-card-qid": "q-old-qid",
            "custom-exam-type": "multiple",
            "custom-exam-answer": "AC",
            "custom-exam-analysis": "解析",
            "custom-exam-legacy-repaired": "1",
        });
        expect(matchesLegacyManualBefore(
            { markdown: legacyMarkdown, attrs: { ...attrs, id: "x", updated: "1" } },
            { markdown: legacyMarkdown.replace(/\n/g, "\r\n"), attrs },
        )).toBe(true);
        expect(matchesLegacyManualBefore(
            { markdown: legacyMarkdown, attrs: { ...attrs, memo: "改了" } },
            { markdown: legacyMarkdown, attrs },
        )).toBe(false);
    });

    it("预检快照结构校验：缺失/非字符串 markdown/非法 attrs 均拒绝，完整字符串快照通过", () => {
        const valid = { markdown: "旧题干 ==见题目解析==", attrs: { id: "blk-1", memo: "原备注", "custom-riff-decks": "deck-1" } };
        expect(isValidLegacyManualExpectedBefore(valid)).toBe(true);
        expect(isValidLegacyManualExpectedBefore({ markdown: "", attrs: {} })).toBe(true);
        for (const bad of [
            null, undefined, {}, [], "text",
            { markdown: 123, attrs: {} },
            { markdown: "x", attrs: null },
            { markdown: "x", attrs: [] },
            { markdown: "x", attrs: "bad" },
            { markdown: "x", attrs: { memo: 5 } },
            { markdown: "x", attrs: { memo: undefined } },
            { markdown: "x", attrs: { "": "v" } },
        ]) {
            expect(isValidLegacyManualExpectedBefore(bad), JSON.stringify(bad)).toBe(false);
        }
    });
});

describe("12.41 未匹配旧卡人工入口：扫描/保留标记/题源搜索（默认不写库）", () => {
    it("列表仅列 unmatched 旧卡（blockId/摘要/旧类型线索/原因）；保留标记仅写私有 JSON 且可撤销", async () => {
        const unmatched = addUnmatchedCard("blk-unmatched-1");
        addSource(sourceBlockId, {
            "custom-exam-id": singleSource.qid,
            "custom-exam-type": "single",
            "custom-exam-answer": "A",
            "custom-exam-analysis": singleSource.analysis!,
        }, [singleSource.stem, "- A. 基期数值", "- B. 本期数值", "- C. 差值", "- D. 平均值"].join("\n"));
        // 可自动修复的卡不进入人工列表
        const repairableMarkdown = "【单选示例】根据基期与本期数值计算增长率，分母应取下列哪一项？ A. 基期数值 B. 本期数值 C. 差值 D. 平均值 ==见题目解析==";
        state.blocks.set("blk-repairable", { markdown: repairableMarkdown, attrs: { id: "blk-repairable", "custom-exam-card-qid": "q-manual-single" } });
        state.blockRows.push({ id: "blk-repairable", markdown: repairableMarkdown, ial: "" });

        const plugin = { name: PLUGIN };
        const snapshot = await scanLegacyExamManualPortal(plugin);
        expect(snapshot.summary).toEqual({ repairable: 1, unmatched: 1, alreadyOk: 0 });
        expect(snapshot.items).toHaveLength(1);
        expect(snapshot.items[0]).toMatchObject({
            blockId: "blk-unmatched-1",
            qid: "q-deleted-old",
            oldTypeHint: "判断线索",
            kept: false,
        });
        expect(snapshot.items[0].stem).toContain("考试题库中已经删除");
        expect(snapshot.items[0].reason).toContain("未在考试题库中找到");
        expect(snapshot.keptCount).toBe(0);
        expect(state.attrWrites).toEqual([]);
        expect(state.updateCalls).toEqual([]);
        expect(state.disk.size).toBe(0);

        const marked = await setLegacyUnmatchedKept(plugin, "blk-unmatched-1", true);
        expect(marked).toEqual({ ok: true, kept: true, keptCount: 1 });
        expect(state.attrWrites).toEqual([]);
        expect(state.updateCalls).toEqual([]);
        const persisted = await readPluginJsonFile(PLUGIN, LEGACY_EXAM_UNMATCHED_KEEP_KEY) as any;
        expect(persisted).toMatchObject({ schema: 1 });
        expect(persisted.items).toHaveLength(1);
        expect(persisted.items[0].blockId).toBe("blk-unmatched-1");
        expect(typeof persisted.items[0].keptAt).toBe("number");

        const afterMark = await scanLegacyExamManualPortal(plugin);
        expect(afterMark.items[0].kept).toBe(true);
        expect(afterMark.keptCount).toBe(1);

        const cleared = await setLegacyUnmatchedKept(plugin, "blk-unmatched-1", false);
        expect(cleared).toEqual({ ok: true, kept: false, keptCount: 0 });
        const afterClear = await scanLegacyExamManualPortal(plugin);
        expect(afterClear.items[0].kept).toBe(false);
        expect((await readPluginJsonFile(PLUGIN, LEGACY_EXAM_UNMATCHED_KEEP_KEY) as any).items).toEqual([]);
        expect(state.blocks.get("blk-unmatched-1")!.markdown).toBe(unmatched.markdown);
    });

    it("题源搜索按 qid / 题干只读筛选，不修改原题源与卡片", async () => {
        addSingleSource();
        const judgeBlock = "20261225000100-srcjudge";
        addSource(judgeBlock, {
            "custom-exam-id": "q-manual-judge",
            "custom-exam-type": "judge",
            "custom-exam-answer": "对",
        }, "【判断示例】增长率分母基期值判断题。");

        const plugin = { name: PLUGIN };
        const byQid = await searchLegacyExamManualSources(plugin, "MANUAL-single");
        expect(byQid.ok).toBe(true);
        expect(byQid.total).toBe(1);
        expect(byQid.sources[0]).toMatchObject({
            blockId: sourceBlockId,
            qid: "q-manual-single",
            examType: "single",
            answer: "A",
            options: ["基期数值", "本期数值", "差值", "平均值"],
        });
        const byStem = await searchLegacyExamManualSources(plugin, "分母基期值判断题");
        expect(byStem.sources.map((item) => item.qid)).toEqual(["q-manual-judge"]);
        const all = await searchLegacyExamManualSources(plugin, "");
        expect(all.total).toBe(2);
        expect(all.truncated).toBe(false);
        const none = await searchLegacyExamManualSources(plugin, "不存在的关键词");
        expect(none).toMatchObject({ ok: true, total: 0, sources: [] });
        expect(state.attrWrites).toEqual([]);
        expect(state.updateCalls).toEqual([]);
        expect(state.disk.size).toBe(0);
    });
});

describe("12.41 未匹配旧卡人工入口：预检/单卡应用/独立备份/回滚/冲突保护", () => {
    it("预检只读；确认后写入保留完整原属性、独立备份不覆盖旧批量备份、清除保留标记、可回滚", async () => {
        const { markdown: beforeMarkdown, attrs: beforeAttrs } = addUnmatchedCard("blk-apply");
        addSingleSource();
        const plugin = { name: PLUGIN };
        await setLegacyUnmatchedKept(plugin, "blk-apply", true);

        const preview = await previewLegacyExamManualRepair(plugin, {
            blockId: "blk-apply", mode: "source", sourceBlockId,
        });
        expect(preview.ok).toBe(true);
        expect(preview.item).toMatchObject({
            blockId: "blk-apply",
            status: "repairable",
            matchBy: "qid",
            qid: "q-manual-single",
            beforeMarkdown,
        });
        expect(preview.item!.afterAttrs).toMatchObject({
            memo: beforeAttrs.memo,
            "custom-riff-decks": beforeAttrs["custom-riff-decks"],
            "custom-lv-error-reason": beforeAttrs["custom-lv-error-reason"],
            "custom-exam-type": "single",
            "custom-exam-answer": "A",
            "custom-exam-analysis": "增长率分母为基期值。",
            "custom-exam-qid": "q-manual-single",
            "custom-exam-card-qid": "q-manual-single",
            "custom-exam-legacy-repaired": "1",
        });
        expect(preview.item!.afterMarkdown).toContain("A. 基期数值");
        // 预检不写卡、不写备份
        expect(state.updateCalls).toEqual([]);
        expect(state.attrWrites).toEqual([]);
        expect(state.disk.has(`${PATH_PREFIX}${LEGACY_EXAM_MANUAL_BACKUP_KEY}`)).toBe(false);

        const applied = await applyLegacyExamManualRepair(plugin, {
            blockId: "blk-apply", mode: "source", sourceBlockId,
            expectedBefore: { markdown: preview.item!.beforeMarkdown, attrs: { ...preview.item!.beforeAttrs } },
        });
        expect(applied.ok).toBe(true);
        expect(applied.applied).toBe(true);
        expect(applied.backupId).toMatch(/^manual-/);
        const after = state.blocks.get("blk-apply")!;
        expect(after.markdown).toBe(preview.item!.afterMarkdown);
        expect(after.attrs).toMatchObject({
            id: "blk-apply",
            updated: "20261224000000",
            memo: beforeAttrs.memo,
            "custom-riff-decks": beforeAttrs["custom-riff-decks"],
            "custom-lv-error-reason": beforeAttrs["custom-lv-error-reason"],
            "custom-exam-type": "single",
            "custom-exam-answer": "A",
            "custom-exam-analysis": "增长率分母为基期值。",
            "custom-exam-qid": "q-manual-single",
            "custom-exam-card-qid": "q-manual-single",
            "custom-exam-legacy-repaired": "1",
        });
        const attrApplyWrite = state.attrWrites.at(-1)!;
        expect(attrApplyWrite.patch).toMatchObject({
            memo: beforeAttrs.memo,
            "custom-riff-decks": beforeAttrs["custom-riff-decks"],
            "custom-lv-error-reason": beforeAttrs["custom-lv-error-reason"],
            "custom-exam-type": "single",
            "custom-exam-answer": "A",
        });
        expect(attrApplyWrite.patch).not.toHaveProperty("id");
        expect(attrApplyWrite.patch).not.toHaveProperty("updated");

        // 独立手动备份落盘且含完整 beforeAttrs/afterAttrs，旧批量备份文件完全没被创建/覆盖。
        const manualFile = await readPluginJsonFile(PLUGIN, LEGACY_EXAM_MANUAL_BACKUP_KEY) as any;
        expect(manualFile.schema).toBe(1);
        expect(manualFile.items).toHaveLength(1);
        expect(manualFile.items[0].blockIds).toEqual(["blk-apply"]);
        expect(manualFile.items[0].backup.entries[0].beforeAttrs).toMatchObject({
            memo: beforeAttrs.memo,
            "custom-riff-decks": beforeAttrs["custom-riff-decks"],
            "custom-lv-error-reason": beforeAttrs["custom-lv-error-reason"],
            "custom-exam-card-qid": "q-deleted-old",
        });
        expect(state.disk.has(`${PATH_PREFIX}${LEGACY_EXAM_REPAIR_BACKUP_KEY}`)).toBe(false);
        expect((await readPluginJsonFile(PLUGIN, LEGACY_EXAM_UNMATCHED_KEEP_KEY) as any).items).toEqual([]);

        // 已修卡再预检/应用不重复写（应用提交当前完整快照，仍被 not-legacy 拦截）
        const beforeRetryWrites = state.attrWrites.length;
        const beforeRetryUpdates = state.updateCalls.length;
        const retryPreview = await previewLegacyExamManualRepair(plugin, manualRequest("blk-apply", {
            examType: "fill", stem: "不应覆盖", answer: "x",
        }));
        expect(retryPreview).toEqual({ ok: false, error: "not-legacy-exam-card" });
        const retryApply = await applyLegacyExamManualRepair(plugin, manualInput("blk-apply", {
            examType: "fill", stem: "不应覆盖", answer: "x",
        }, { markdown: after.markdown, attrs: { ...after.attrs } }));
        expect(retryApply).toMatchObject({ ok: false, applied: false, error: "not-legacy-exam-card" });
        expect(state.attrWrites.length).toBe(beforeRetryWrites);
        expect(state.updateCalls.length).toBe(beforeRetryUpdates);

        // 修复后又加了一个非受管属性：回滚应保留它，同时恢复完整 before 正文/属性。
        state.blocks.get("blk-apply")!.attrs["custom-user-added"] = "keep-me";
        const rolled = await rollbackLegacyExamManualRepair(plugin);
        expect(rolled.ok).toBe(true);
        expect(rolled.removed).toBe(true);
        expect(rolled.remaining).toBe(0);
        expect(rolled.result?.failed).toEqual([]);
        expect(rolled.result?.conflicts).toEqual([]);
        expect(rolled.result?.restoredBlockIds).toEqual(["blk-apply"]);
        const restored = state.blocks.get("blk-apply")!;
        expect(restored.markdown).toBe(beforeMarkdown);
        expect(restored.attrs).toMatchObject({
            id: "blk-apply",
            updated: "20261224000000",
            memo: beforeAttrs.memo,
            "custom-riff-decks": beforeAttrs["custom-riff-decks"],
            "custom-lv-error-reason": beforeAttrs["custom-lv-error-reason"],
            "custom-exam-card-qid": "q-deleted-old",
            "custom-user-added": "keep-me",
        });
        for (const key of [
            "custom-exam-type", "custom-exam-answer", "custom-exam-analysis",
            "custom-exam-qid", "custom-exam-legacy-repaired",
        ]) {
            expect(restored.attrs).not.toHaveProperty(key);
        }
        expect((await readPluginJsonFile(PLUGIN, LEGACY_EXAM_MANUAL_BACKUP_KEY) as any).items).toEqual([]);
        expect(state.disk.has(`${PATH_PREFIX}${LEGACY_EXAM_REPAIR_BACKUP_KEY}`)).toBe(false);
    });

    it("未确认/预检后卡片被改：写前快照校验阻断，不覆盖新编辑且不产生备份", async () => {
        const { markdown: beforeMarkdown } = addUnmatchedCard("blk-conflict");
        const plugin = { name: PLUGIN };
        const preview = await previewLegacyExamManualRepair(plugin, manualRequest("blk-conflict", {
            examType: "judge", stem: "人工修正的题干", answer: "对", analysis: "人工解析",
        }));
        expect(preview.ok).toBe(true);

        // 预检后用户在别处编辑了卡片（未确认 apply 前不改写）
        state.blocks.get("blk-conflict")!.markdown = `${beforeMarkdown}\n用户新增备注`;
        expect(state.updateCalls).toEqual([]);
        expect(state.attrWrites).toEqual([]);

        const blocked = await applyLegacyExamManualRepair(plugin, manualInput("blk-conflict", {
            examType: "judge", stem: "人工修正的题干", answer: "对", analysis: "人工解析",
        }, { markdown: preview.item!.beforeMarkdown, attrs: { ...preview.item!.beforeAttrs } }));
        expect(blocked.ok).toBe(false);
        expect(blocked.applied).toBe(false);
        expect(blocked.error).toBe("conflict");
        expect(blocked.conflicts?.[0]?.blockId).toBe("blk-conflict");
        expect(state.updateCalls).toEqual([]);
        expect(state.attrWrites).toEqual([]);
        expect(state.disk.has(`${PATH_PREFIX}${LEGACY_EXAM_MANUAL_BACKUP_KEY}`)).toBe(false);
        expect(state.blocks.get("blk-conflict")!.markdown).toContain("用户新增备注");
        // 属性变化同样会阻断
        const preview2 = await previewLegacyExamManualRepair(plugin, manualRequest("blk-conflict", {
            examType: "judge", stem: "人工修正的题干", answer: "对",
        }));
        expect(preview2.ok).toBe(true);
        state.blocks.get("blk-conflict")!.attrs.memo = "预检后改的属性";
        const blockedByAttrs = await applyLegacyExamManualRepair(plugin, manualInput("blk-conflict", {
            examType: "judge", stem: "人工修正的题干", answer: "对",
        }, { markdown: preview2.item!.beforeMarkdown, attrs: { ...preview2.item!.beforeAttrs } }));
        expect(blockedByAttrs).toMatchObject({ ok: false, applied: false, error: "conflict" });
        expect(state.updateCalls).toEqual([]);
        expect(state.attrWrites).toEqual([]);
        expect(state.blocks.get("blk-conflict")!.attrs.memo).toBe("预检后改的属性");
    });

    it("缺少或伪造预检快照：拒写且零属性/正文/备份写入", async () => {
        const { markdown, attrs } = addUnmatchedCard("blk-snapshot-guard");
        const plugin = { name: PLUGIN };
        const fields = { examType: "judge", stem: "待人工确认的题干", answer: "对" };

        // 1) 省略 expectedBefore（直接经 hub/API 调用可绕过 UI）：snapshot-required
        const omitted = await applyLegacyExamManualRepair(plugin, manualRequest("blk-snapshot-guard", fields) as any);
        expect(omitted).toMatchObject({ ok: false, applied: false, error: "snapshot-required" });

        // 2) 结构非法快照（缺失 markdown/attrs、数组、非字符串属性值）全部拒写
        for (const expectedBefore of [
            null, undefined, {}, { markdown: 123, attrs: {} }, { markdown: "x", attrs: null },
            { markdown: "x", attrs: [] }, { markdown: "x", attrs: { memo: 5 } }, { markdown: "x", attrs: { memo: null } },
        ]) {
            const result = await applyLegacyExamManualRepair(plugin, {
                ...manualRequest("blk-snapshot-guard", fields),
                expectedBefore,
            } as any);
            expect(result).toMatchObject({ ok: false, applied: false, error: "snapshot-required" });
        }

        // 3) 结构合法但伪造/过期的快照：与当前卡不匹配 → conflict 拒写
        const forgedMarkdown = await applyLegacyExamManualRepair(plugin, manualInput("blk-snapshot-guard", fields, {
            markdown: `${markdown}\n伪造正文`, attrs: { ...attrs },
        }));
        expect(forgedMarkdown).toMatchObject({ ok: false, applied: false, error: "conflict" });
        const forgedAttrs = await applyLegacyExamManualRepair(plugin, manualInput("blk-snapshot-guard", fields, {
            markdown, attrs: { ...attrs, memo: "伪造原备注" },
        }));
        expect(forgedAttrs).toMatchObject({ ok: false, applied: false, error: "conflict" });

        expect(state.updateCalls).toEqual([]);
        expect(state.attrWrites).toEqual([]);
        expect(state.disk.size).toBe(0);
        expect(state.blocks.get("blk-snapshot-guard")).toMatchObject({ markdown, attrs });
    });

    it("半写入失败自动恢复完整 before 正文与属性；手动备份独立保留，不触碰旧批量备份", async () => {
        const { markdown: beforeMarkdown, attrs: beforeAttrs } = addUnmatchedCard("blk-half-fail");
        const plugin = { name: PLUGIN };
        state.failAttrsOnce = true;
        const result = await applyLegacyExamManualRepair(plugin, manualInput("blk-half-fail", {
            examType: "multiple", stem: "人工多选", options: "选项甲\n选项乙\n选项丙", answer: "C,A", analysis: "解析",
        }, { markdown: beforeMarkdown, attrs: { ...beforeAttrs } }));
        expect(result.ok).toBe(false);
        expect(result.applied).toBe(false);
        expect(result.error).toBe("apply-failed");
        expect(result.failed?.[0]?.message).toContain("setAttrs failed once");
        const restored = state.blocks.get("blk-half-fail")!;
        expect(restored.markdown).toBe(beforeMarkdown);
        expect(restored.attrs).toMatchObject({
            id: "blk-half-fail",
            updated: "20261224000000",
            memo: beforeAttrs.memo,
            "custom-riff-decks": beforeAttrs["custom-riff-decks"],
            "custom-lv-error-reason": beforeAttrs["custom-lv-error-reason"],
            "custom-exam-card-qid": "q-deleted-old",
        });
        for (const key of ["custom-exam-type", "custom-exam-answer", "custom-exam-analysis", "custom-exam-qid", "custom-exam-legacy-repaired"]) {
            expect(restored.attrs).not.toHaveProperty(key);
        }
        // 半失败已自动恢复，但手动备份记录仍独立存在（可手动回滚清理，不改旧批量备份）
        const manualFile = await readPluginJsonFile(PLUGIN, LEGACY_EXAM_MANUAL_BACKUP_KEY) as any;
        expect(manualFile.items).toHaveLength(1);
        expect(manualFile.items[0].backup.entries[0].beforeMarkdown).toBe(beforeMarkdown);
        expect(state.disk.has(`${PATH_PREFIX}${LEGACY_EXAM_REPAIR_BACKUP_KEY}`)).toBe(false);
    });

    it("回滚遇修复后后续编辑：保护新内容并保留手动备份记录；旧批量备份计数可独立展示", async () => {
        const beforeRollbackConflict = addUnmatchedCard("blk-rollback-conflict");
        addUnmatchedCard("blk-kept-list");
        const plugin = { name: PLUGIN };
        const applied = await applyLegacyExamManualRepair(plugin, manualInput("blk-rollback-conflict", {
            examType: "judge", stem: "人工判断题干", answer: "错", analysis: "解析",
        }, { markdown: beforeRollbackConflict.markdown, attrs: { ...beforeRollbackConflict.attrs } }));
        expect(applied.applied).toBe(true);
        // 修复后再编辑卡片
        state.blocks.get("blk-rollback-conflict")!.markdown += "\n修复后用户补充的新内容";
        const rolled = await rollbackLegacyExamManualRepair(plugin);
        expect(rolled.ok).toBe(false);
        expect(rolled.removed).toBe(false);
        expect(rolled.error).toBe("rollback-conflict");
        expect(rolled.result?.conflicts?.[0]?.blockId).toBe("blk-rollback-conflict");
        expect(state.blocks.get("blk-rollback-conflict")!.markdown).toContain("修复后用户补充的新内容");
        expect((await readPluginJsonFile(PLUGIN, LEGACY_EXAM_MANUAL_BACKUP_KEY) as any).items).toHaveLength(1);

        // 扫描会列出剩余未匹配卡并统计备份数（默认不改任何卡）
        const snapshot = await scanLegacyExamManualPortal(plugin);
        expect(snapshot.items.map((item) => item.blockId)).toContain("blk-kept-list");
        expect(snapshot.manualBackupCount).toBe(1);
        expect(snapshot.batchBackupCount).toBe(0);
        expect(snapshot.lastManualBackup?.blockIds).toEqual(["blk-rollback-conflict"]);
        expect(state.disk.has(`${PATH_PREFIX}${LEGACY_EXAM_MANUAL_BACKUP_KEY}`)).toBe(true);
        expect(state.disk.has(`${PATH_PREFIX}${LEGACY_EXAM_REPAIR_BACKUP_KEY}`)).toBe(false);
    });

    it("回滚后备份记录清理失败不吞：返回明确错误且 removed=false，重试可清理", async () => {
        const before = addUnmatchedCard("blk-cleanup-fail");
        const plugin = { name: PLUGIN };
        const applied = await applyLegacyExamManualRepair(plugin, manualInput("blk-cleanup-fail", {
            examType: "judge", stem: "人工判断题干", answer: "对", analysis: "解析",
        }, { markdown: before.markdown, attrs: { ...before.attrs } }));
        expect(applied).toMatchObject({ ok: true, applied: true });

        state.failManualBackupWriteOnce = true;
        const failed = await rollbackLegacyExamManualRepair(plugin);
        expect(failed).toMatchObject({
            ok: false,
            removed: false,
            remaining: 1,
            error: "rollback-backup-cleanup-failed",
        });
        expect(failed.result?.restoredBlockIds).toEqual(["blk-cleanup-fail"]);
        expect(failed.result?.failed).toEqual([]);
        expect(failed.result?.conflicts).toEqual([]);
        expect(state.blocks.get("blk-cleanup-fail")!.markdown).toBe(before.markdown);
        expect((await readPluginJsonFile(PLUGIN, LEGACY_EXAM_MANUAL_BACKUP_KEY) as any).items).toHaveLength(1);

        // 清理失败后明确冒泡错误；再次回滚同一备份幂等恢复并成功清理
        const retried = await rollbackLegacyExamManualRepair(plugin);
        expect(retried).toMatchObject({ ok: true, removed: true, remaining: 0 });
        expect((await readPluginJsonFile(PLUGIN, LEGACY_EXAM_MANUAL_BACKUP_KEY) as any).items).toEqual([]);
        expect(state.blocks.get("blk-cleanup-fail")!.markdown).toBe(before.markdown);
    });
});
