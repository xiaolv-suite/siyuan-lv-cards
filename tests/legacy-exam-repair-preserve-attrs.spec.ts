import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
    blocks: new Map<string, { markdown: string; attrs: Record<string, string> }>(),
    disk: new Map<string, unknown>(),
    attrRows: [] as Array<Record<string, string>>,
    blockRows: [] as Array<Record<string, string>>,
    attrWrites: [] as Array<{ id: string; patch: Record<string, string | null> }>,
    failAttrsOnce: false,
}));

vi.mock("@/api/siyuan", () => ({
    getBlockAttrs: vi.fn(async (id: string) => ({ ...(state.blocks.get(id)?.attrs ?? {}) })),
    getBlockMarkdown: vi.fn(async (id: string) => state.blocks.get(id)?.markdown ?? ""),
    updateBlock: vi.fn(async (_type: string, markdown: string, id: string) => {
        const block = state.blocks.get(id);
        if (!block) return false;
        block.markdown = markdown;
        // 真实思源 3.9 updateBlock("markdown") 会重置块 IAL、丢弃既有 custom-* 属性（实测 12.40 线上事故根因）；
        // 只保留 id/updated 内部键。不能用“updateBlock 保留旧属性 + setBlockAttrs 合并”的假设掩盖丢键。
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
        if (stmt.includes("FROM blocks")) return state.blockRows;
        return [];
    }),
}));

import { readPluginJsonFile } from "@/api/plugin-json-file";
import {
    LEGACY_EXAM_REPAIR_BACKUP_KEY,
    applyLegacyExamCardRepair,
    collectLegacyExamRepairSources,
    rollbackLegacyExamCardRepair,
} from "@/bootstrap/legacy-exam-repair-host";
import {
    buildLegacyExamRepairPlan,
    dedupeExamQuestionSources,
    parseExamQuestionBlock,
    type ExamQuestionSource,
    type FlashcardCandidate,
    type LegacyRepairBackup,
} from "@/core/legacy-exam-repair";

const PLUGIN = "siyuan-lv-cards";
const PATH_PREFIX = `/data/storage/petal/${PLUGIN}/`;

const goodFillSource: ExamQuestionSource = {
    qid: "q-18b995db",
    blockId: "20261015065838-yheh497",
    examType: "fill",
    stem: "【多空填空示例】从 80 件增长到 100 件，基期值为____件，本期值为____件。",
    options: [],
    answer: "80;;100",
    analysis: "按空格的顺序，第一空填 80，第二空填 100。逐空判分按位置对应，颠倒顺序不算正确。",
};
const badFillSource: ExamQuestionSource = {
    qid: "q-18b995db",
    blockId: "20261127001528-3fsft4f",
    examType: "fill",
    stem: "</details>",
    options: [],
    answer: "",
    analysis: "",
};
const goodSingleSource: ExamQuestionSource = {
    qid: "q-444ab0ab",
    blockId: "20261015065838-w57upih",
    examType: "single",
    stem: "【单选示例】将 3.14159 四舍五入，保留两位小数，结果是？",
    options: ["3.14", "3.15", "3.10", "3.20"],
    answer: "A",
    analysis: "保留两位小数时看第三位小数。第三位是 1，小于 5，因此第二位不进位，结果为 3.14。",
};
const badSingleSource: ExamQuestionSource = {
    qid: "q-444ab0ab",
    blockId: "20261127001528-tziffrk",
    examType: "single",
    stem: "</details>",
    options: [],
    answer: "",
    analysis: "",
};
const badExtraSource: ExamQuestionSource = {
    qid: "q-50b835d7",
    blockId: "20261127001528-tmus6lo",
    examType: "multiple",
    stem: "</details>",
    options: [],
    answer: "",
    analysis: "",
};

function resetState(): void {
    state.blocks.clear();
    state.disk.clear();
    state.attrRows = [];
    state.blockRows = [];
    state.attrWrites = [];
    state.failAttrsOnce = false;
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
            state.disk.set(path, JSON.parse(await options.body.get("file").text()));
            return new Response('{"code":0,"data":null}');
        }
        throw new Error(`unexpected route ${route}`);
    });
    vi.stubGlobal("fetch", fetcher);
}

beforeEach(() => {
    resetState();
    stubPluginJsonFetch();
});

afterEach(() => {
    vi.unstubAllGlobals();
});

describe("12.41 Phase 0：旧版考试卡修复保留完整 IAL 与同 qid 择优", () => {
    it("纯 HTML 壳 `</details>` 与无 stem 题源解析为 null，不会被当作可修题源", () => {
        const bad = parseExamQuestionBlock({
            blockId: badFillSource.blockId,
            markdown: "</details>",
            attrs: { "custom-exam-id": "q-18b995db", "custom-exam-type": "fill", "custom-exam-answer": "" },
        });
        expect(bad).toBeNull();
        expect(parseExamQuestionBlock({
            blockId: "bad-single",
            markdown: "<details>\n</details>",
            attrs: { "custom-exam-id": "q-444ab0ab", "custom-exam-type": "single", "custom-exam-answer": "A" },
        })).toBeNull();
        // 额外候选 q-50b835d7 的“好源”把讲解放在题干之前：当前解析规则仍无可用题干，保持不被误选。
        expect(parseExamQuestionBlock({
            blockId: "20261015065838-3q03msq",
            markdown: "{{{row\n> 先给 AI 讲解。\n}}}\n【多选示例】后续才是题干",
            attrs: { "custom-exam-id": "q-50b835d7", "custom-exam-type": "multiple", "custom-exam-answer": "" },
        })).toBeNull();
    });

    it("同 qid 多源：真实例子 q-18b995db / q-444ab0ab 选有效题源，空壳坏源不覆盖；q-50b835d7 不被误选", () => {
        const candidates: FlashcardCandidate[] = [
            {
                blockId: "fill-card",
                markdown: "【多空填空示例】从 80 件增长到 100 件，基期值为____件，本期值为____件。 ==见题目解析==",
                attrs: { "custom-exam-card-qid": "q-18b995db" },
            },
            {
                blockId: "single-card",
                markdown: "【单选示例】将 3.14159 四舍五入，保留两位小数，结果是？ A. 3.14 B. 3.15 C. 3.10 D. 3.20 ==见题目解析==",
                attrs: { "custom-exam-card-qid": "q-444ab0ab" },
            },
            {
                blockId: "extra-card",
                markdown: "【多选示例】额外候选的旧版题干 ==见题目解析==",
                attrs: { "custom-exam-card-qid": "q-50b835d7" },
            },
        ];
        // 好源在前、空壳源在后：旧实现 byQid.set 会被后者覆盖。
        const plan = buildLegacyExamRepairPlan(
            candidates,
            [goodFillSource, badFillSource, goodSingleSource, badSingleSource, badExtraSource],
            1000,
        );
        const fill = plan.items.find((item) => item.blockId === "fill-card")!;
        expect(fill.status).toBe("repairable");
        expect(fill.matchBy).toBe("qid");
        expect(fill.qid).toBe("q-18b995db");
        expect(fill.afterAttrs?.["custom-exam-type"]).toBe("fill");
        expect(fill.afterAttrs?.["custom-exam-answer"]).toBe("80;;100");
        expect(fill.afterMarkdown).toContain("基期值为____件，本期值为____件。");

        const single = plan.items.find((item) => item.blockId === "single-card")!;
        expect(single.status).toBe("repairable");
        expect(single.qid).toBe("q-444ab0ab");
        expect(single.afterAttrs?.["custom-exam-type"]).toBe("single");
        expect(single.afterAttrs?.["custom-exam-answer"]).toBe("A");
        expect(single.afterMarkdown).toBe("【单选示例】将 3.14159 四舍五入，保留两位小数，结果是？\nA. 3.14\nB. 3.15\nC. 3.10\nD. 3.20");

        const extra = plan.items.find((item) => item.blockId === "extra-card")!;
        expect(extra.status).toBe("unmatched");
        expect(extra.afterMarkdown).toBeUndefined();
        expect(extra.afterAttrs).toBeUndefined();

        // 解析阶段过滤空壳 + 同 qid 择优：有效题源保留，bad details 丢弃。
        const deduped = dedupeExamQuestionSources([goodFillSource, badFillSource, goodSingleSource, badSingleSource, badExtraSource]);
        expect(deduped.map((source) => source.blockId)).toEqual(["20261015065838-yheh497", "20261015065838-w57upih"]);
        const directBad = buildLegacyExamRepairPlan(
            [{ blockId: "extra-card", markdown: "【多选示例】额外候选的旧版题干 ==见题目解析==", attrs: { "custom-exam-card-qid": "q-50b835d7" } }],
            [badExtraSource],
            1100,
        );
        expect(directBad.items[0].status).toBe("unmatched");
    });

    it("真实插件备份 + 真实内核 IAL 语义往返：apply 保留 memo/custom-riff-decks/error-reason 与 exam；rollback 完整还原并保护非受管键", async () => {
        const blockId = "blk-preserve";
        const beforeMarkdown = "【多空填空示例】从 80 件增长到 100 件，基期值为____件，本期值为____件。 ==见题目解析==";
        state.blocks.set(blockId, {
            markdown: beforeMarkdown,
            attrs: {
                id: blockId,
                updated: "20261224000000",
                memo: "按基期作分母，注意空顺序。",
                "custom-riff-decks": "deck-1",
                "custom-lv-error-reason": "memory-blank",
                "custom-exam-card-qid": "q-18b995db",
            },
        });
        const candidate: FlashcardCandidate = {
            blockId,
            markdown: beforeMarkdown,
            attrs: { ...state.blocks.get(blockId)!.attrs },
        };
        const plan = buildLegacyExamRepairPlan([candidate], [goodFillSource], 2000);
        const plugin = { name: PLUGIN };
        const applied = await applyLegacyExamCardRepair(plugin, plan);
        expect(applied.appliedBlockIds).toEqual([blockId]);
        expect(applied.failed).toEqual([]);
        expect(applied.conflicts).toEqual([]);

        const afterApply = state.blocks.get(blockId)!;
        expect(afterApply.markdown).toContain("基期值为____件，本期值为____件。");
        expect(afterApply.attrs).toMatchObject({
            id: blockId,
            updated: "20261224000000",
            memo: "按基期作分母，注意空顺序。",
            "custom-riff-decks": "deck-1",
            "custom-lv-error-reason": "memory-blank",
            "custom-exam-type": "fill",
            "custom-exam-answer": "80;;100",
            "custom-exam-qid": "q-18b995db",
            "custom-exam-card-qid": "q-18b995db",
            "custom-exam-legacy-repaired": "1",
        });
        // setBlockAttrs 写的是完整 merged attrs，且不携带 id/updated 内部键。
        const applyWrite = state.attrWrites.find((write) => write.id === blockId)!;
        expect(applyWrite.patch).toMatchObject({
            memo: "按基期作分母，注意空顺序。",
            "custom-riff-decks": "deck-1",
            "custom-lv-error-reason": "memory-blank",
            "custom-exam-type": "fill",
            "custom-exam-answer": "80;;100",
        });
        expect(applyWrite.patch).not.toHaveProperty("id");
        expect(applyWrite.patch).not.toHaveProperty("updated");

        // 真实插件备份由 plugin-json-file 落盘（真实 fetch FormData 契约），beforeAttrs 完整保留原属性。
        const savedBackup = await readPluginJsonFile(PLUGIN, LEGACY_EXAM_REPAIR_BACKUP_KEY) as LegacyRepairBackup;
        expect(state.disk.has(`${PATH_PREFIX}${LEGACY_EXAM_REPAIR_BACKUP_KEY}`)).toBe(true);
        expect(savedBackup.entries).toHaveLength(1);
        expect(savedBackup.entries[0].beforeAttrs).toMatchObject({
            memo: "按基期作分母，注意空顺序。",
            "custom-riff-decks": "deck-1",
            "custom-lv-error-reason": "memory-blank",
            "custom-exam-card-qid": "q-18b995db",
        });
        expect(savedBackup.entries[0].afterAttrs).toMatchObject({
            memo: "按基期作分母，注意空顺序。",
            "custom-riff-decks": "deck-1",
            "custom-exam-type": "fill",
            "custom-exam-answer": "80;;100",
        });

        // 修复后用户又加了一个非受管属性：回滚应保留它，同时完整恢复 before 属性并清掉 exam 键。
        state.blocks.get(blockId)!.attrs["custom-user-added"] = "keep-me";
        const rolled = await rollbackLegacyExamCardRepair(plugin);
        expect(rolled?.failed).toEqual([]);
        expect(rolled?.conflicts).toEqual([]);
        expect(rolled?.restoredBlockIds).toEqual([blockId]);
        const afterRollback = state.blocks.get(blockId)!;
        expect(afterRollback.markdown).toBe(beforeMarkdown);
        expect(afterRollback.attrs).toMatchObject({
            id: blockId,
            updated: "20261224000000",
            memo: "按基期作分母，注意空顺序。",
            "custom-riff-decks": "deck-1",
            "custom-lv-error-reason": "memory-blank",
            "custom-exam-card-qid": "q-18b995db",
            "custom-user-added": "keep-me",
        });
        for (const key of ["custom-exam-type", "custom-exam-answer", "custom-exam-analysis", "custom-exam-qid", "custom-exam-legacy-repaired"]) {
            expect(afterRollback.attrs).not.toHaveProperty(key);
        }
        const rollbackWrites = state.attrWrites.filter((write) => write.id === blockId).slice(1);
        expect(rollbackWrites.length).toBeGreaterThan(0);
        for (const write of rollbackWrites) {
            expect(write.patch).not.toHaveProperty("id");
            expect(write.patch).not.toHaveProperty("updated");
        }
    });

    it("真实内核 IAL 语义的一半失败：setBlockAttrs 失败后自动恢复完整 before 属性与正文", async () => {
        const blockId = "blk-half-fail";
        const beforeMarkdown = "【判断示例】计算增长率时，应以基期数值作为分母。 ==见题目解析==";
        state.blocks.set(blockId, {
            markdown: beforeMarkdown,
            attrs: {
                id: blockId,
                updated: "20261224000000",
                memo: "原备注",
                "custom-riff-decks": "deck-half",
                "custom-lv-error-reason": "memory-blank",
                "custom-exam-card-qid": "q-judge-local",
            },
        });
        const judgeSource: ExamQuestionSource = {
            qid: "q-judge-local",
            blockId: "src-judge",
            examType: "judge",
            stem: "【判断示例】计算增长率时，应以基期数值作为分母。",
            options: [],
            answer: "对",
            analysis: "增长率分母是基期值。",
        };
        const plan = buildLegacyExamRepairPlan([{
            blockId,
            markdown: beforeMarkdown,
            attrs: { ...state.blocks.get(blockId)!.attrs },
        }], [judgeSource], 3000);
        state.failAttrsOnce = true;
        const result = await applyLegacyExamCardRepair({ name: PLUGIN }, plan);
        expect(result.appliedBlockIds).toEqual([]);
        expect(result.failed).toHaveLength(1);
        expect(result.failed[0].message).toContain("setAttrs failed once");
        expect(result.failed[0].message).not.toContain("自动回滚未完成");
        const restored = state.blocks.get(blockId)!;
        expect(restored.markdown).toBe(beforeMarkdown);
        expect(restored.attrs).toMatchObject({
            id: blockId,
            updated: "20261224000000",
            memo: "原备注",
            "custom-riff-decks": "deck-half",
            "custom-lv-error-reason": "memory-blank",
            "custom-exam-card-qid": "q-judge-local",
        });
        for (const key of ["custom-exam-type", "custom-exam-answer", "custom-exam-analysis", "custom-exam-qid", "custom-exam-legacy-repaired"]) {
            expect(restored.attrs).not.toHaveProperty(key);
        }
    });

    it("真实内核语义残留态：正文已切到 after 但 IAL 为空或仅剩 exam 时，rollback 仍能完整恢复 before", async () => {
        for (const mode of ["empty", "exam-only"] as const) {
            resetState();
            stubPluginJsonFetch();
            const blockId = `blk-${mode}`;
            const beforeMarkdown = "【判断示例】计算增长率时，应以基期数值作为分母。 ==见题目解析==";
            state.blocks.set(blockId, {
                markdown: beforeMarkdown,
                attrs: {
                    id: blockId,
                    updated: "20261224000000",
                    memo: "原备注",
                    "custom-riff-decks": "deck-residual",
                    "custom-lv-error-reason": "memory-blank",
                    "custom-exam-card-qid": "q-judge-residual",
                },
            });
            const source: ExamQuestionSource = {
                qid: "q-judge-residual",
                blockId: "src-judge-residual",
                examType: "judge",
                stem: "【判断示例】计算增长率时，应以基期数值作为分母。",
                options: [],
                answer: "对",
                analysis: "增长率分母是基期值。",
            };
            const plan = buildLegacyExamRepairPlan([{
                blockId,
                markdown: beforeMarkdown,
                attrs: { ...state.blocks.get(blockId)!.attrs },
            }], [source], 3500);
            const plugin = { name: PLUGIN };
            const applied = await applyLegacyExamCardRepair(plugin, plan);
            expect(applied.appliedBlockIds).toEqual([blockId]);
            const afterState = state.blocks.get(blockId)!;
            if (mode === "empty") {
                // 模拟真实内核：updateBlock 重置 IAL 后 setAttrs 失败/未执行。
                afterState.attrs = { id: blockId, updated: "20261224000000" };
            } else {
                // 模拟旧版 12.40 事故残留：exam 键写入但 memo/decks/error-reason 丢失。
                afterState.attrs = {
                    id: blockId,
                    updated: "20261224000000",
                    "custom-exam-type": afterState.attrs["custom-exam-type"],
                    "custom-exam-answer": afterState.attrs["custom-exam-answer"],
                    "custom-exam-analysis": afterState.attrs["custom-exam-analysis"],
                    "custom-exam-qid": afterState.attrs["custom-exam-qid"],
                    "custom-exam-card-qid": afterState.attrs["custom-exam-card-qid"],
                    "custom-exam-legacy-repaired": "1",
                };
            }
            const rolled = await rollbackLegacyExamCardRepair(plugin);
            expect(rolled?.failed, mode).toEqual([]);
            expect(rolled?.conflicts, mode).toEqual([]);
            expect(rolled?.restoredBlockIds, mode).toEqual([blockId]);
            const restored = state.blocks.get(blockId)!;
            expect(restored.markdown, mode).toBe(beforeMarkdown);
            expect(restored.attrs, mode).toMatchObject({
                memo: "原备注",
                "custom-riff-decks": "deck-residual",
                "custom-lv-error-reason": "memory-blank",
                "custom-exam-card-qid": "q-judge-residual",
            });
            expect(restored.attrs, mode).not.toHaveProperty("custom-exam-type");
            expect(restored.attrs, mode).not.toHaveProperty("custom-exam-answer");
        }
    });

    it("host collectLegacyExamRepairSources：过滤 `</details>` 空源并按 qid 去重择优（真实例子块 ID）", async () => {
        state.attrRows = [
            { block_id: "20261015065838-yheh497", name: "custom-exam-id", value: "q-18b995db" },
            { block_id: "20261015065838-yheh497", name: "custom-exam-type", value: "fill" },
            { block_id: "20261015065838-yheh497", name: "custom-exam-answer", value: "80;;100" },
            { block_id: "20261015065838-yheh497", name: "custom-exam-analysis", value: "第一空 80，第二空 100。" },
            { block_id: "20261127001528-3fsft4f", name: "custom-exam-id", value: "q-18b995db" },
            { block_id: "20261127001528-3fsft4f", name: "custom-exam-type", value: "fill" },
            { block_id: "20261015065838-w57upih", name: "custom-exam-id", value: "q-444ab0ab" },
            { block_id: "20261015065838-w57upih", name: "custom-exam-type", value: "single" },
            { block_id: "20261015065838-w57upih", name: "custom-exam-answer", value: "A" },
            { block_id: "20261015065838-w57upih", name: "custom-exam-analysis", value: "第三位是 1，不进位。" },
            { block_id: "20261127001528-tziffrk", name: "custom-exam-id", value: "q-444ab0ab" },
            { block_id: "20261127001528-tziffrk", name: "custom-exam-type", value: "single" },
            { block_id: "20261127001528-tmus6lo", name: "custom-exam-id", value: "q-50b835d7" },
            { block_id: "20261127001528-tmus6lo", name: "custom-exam-type", value: "multiple" },
        ];
        state.blockRows = [
            { id: "20261015065838-yheh497", markdown: "【多空填空示例】从 80 件增长到 100 件，基期值为____件，本期值为____件。\n{{{row\n> 第一空 80，第二空 100。\n}}}\n" },
            { id: "20261127001528-3fsft4f", markdown: "</details>" },
            { id: "20261015065838-w57upih", markdown: "【单选示例】将 3.14159 四舍五入，保留两位小数，结果是？\n- A. 3.14\n- B. 3.15\n- C. 3.10\n- D. 3.20\n{{{row\n> 第三位是 1，不进位。\n}}}\n" },
            { id: "20261127001528-tziffrk", markdown: "</details>" },
            { id: "20261127001528-tmus6lo", markdown: "</details>" },
        ];
        const result = await collectLegacyExamRepairSources();
        expect(result.truncated).toBe(false);
        expect(result.sources.map((source) => source.blockId)).toEqual([
            "20261015065838-yheh497",
            "20261015065838-w57upih",
        ]);
        const fill = result.sources.find((source) => source.qid === "q-18b995db")!;
        expect(fill).toMatchObject({
            blockId: "20261015065838-yheh497",
            examType: "fill",
            answer: "80;;100",
        });
        const single = result.sources.find((source) => source.qid === "q-444ab0ab")!;
        expect(single).toMatchObject({
            blockId: "20261015065838-w57upih",
            examType: "single",
            answer: "A",
        });
        expect(single.options).toEqual(["3.14", "3.15", "3.10", "3.20"]);
        expect(result.sources.some((source) => source.qid === "q-50b835d7")).toBe(false);
        expect(result.sources.some((source) => source.stem.includes("</details>"))).toBe(false);
    });
});
