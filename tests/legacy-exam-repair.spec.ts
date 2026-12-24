import { describe, expect, it, vi } from "vitest";

const jsonStore = vi.hoisted(() => new Map<string, unknown>());
vi.mock("@/api/plugin-json-file", () => ({
    readPluginJsonFile: vi.fn(async (_plugin: string, key: string) => jsonStore.get(key) ?? null),
    writePluginJsonFile: vi.fn(async (_plugin: string, key: string, value: unknown) => {
        jsonStore.set(key, value);
    }),
}));

import {
    appendBackupHistory,
    applyLegacyExamRepair,
    buildLegacyExamRepairPlan,
    buildRepairedCardAttrs,
    buildRepairedCardMarkdown,
    filterOwnedLegacyCandidates,
    hasFlashcardOwnershipAttrs,
    isLegacyExamCard,
    parseBlockIalAttrs,
    parseExamQuestionBlock,
    rollbackLegacyExamRepair,
    type ExamQuestionSource,
    type FlashcardCandidate,
    type LegacyRepairBackup,
    type LegacyRepairDeps,
} from "@/core/legacy-exam-repair";
import {
    LEGACY_EXAM_REPAIR_BACKUP_KEY,
    LEGACY_EXAM_REPAIR_HISTORY_KEY,
    buildWrongQuestionFallbackCard,
    normalizeStructuredExamAnswer,
    saveRepairBackupWithHistory,
} from "@/bootstrap/legacy-exam-repair-host";

const sources: ExamQuestionSource[] = [
    {
        qid: "q-multi",
        examType: "multiple",
        stem: "【多选示例】答错一道题后，哪些做法有助于复盘？",
        options: ["记录具体错因", "重做一道相似题", "只抄答案，不思考原因", "过一段时间再次尝试独立作答"],
        answer: "ABD",
        analysis: "记录错因、练习变式和间隔后重测。",
    },
    {
        qid: "q-judge",
        examType: "judge",
        stem: "【判断示例】计算增长率时，应以基期数值作为分母。",
        options: [],
        answer: "对",
        analysis: "增长率＝(本期值－基期值)÷基期值。",
    },
    {
        qid: "q-single",
        examType: "single",
        stem: "【单选示例】将 3.14159 四舍五入，保留两位小数，结果是？",
        options: ["3.14", "3.15", "3.10", "3.20"],
        answer: "A",
        analysis: "第三位是 1，不进位。",
    },
];

const legacyMulti: FlashcardCandidate = {
    blockId: "blk-multi",
    markdown: "【多选示例】答错一道题后，哪些做法有助于复盘？ A. 记录具体错因 B. 重做一道相似题 C. 只抄答案，不思考原因 D. 过一段时间再次尝试独立作答 ==见题目解析==",
    attrs: { "custom-exam-card-qid": "q-multi" },
};

const legacyJudge: FlashcardCandidate = {
    blockId: "blk-judge",
    markdown: "【判断示例】计算增长率时，应以基期数值作为分母。 ==见题目解析==",
    attrs: {},
};

const legacySingle: FlashcardCandidate = {
    blockId: "blk-single",
    markdown: "【单选示例】将 3.14159 四舍五入，保留两位小数，结果是？ A. 3.14 B. 3.15 C. 3.10 D. 3.20 ==见题目解析==",
    attrs: {},
};

const legacyUnmatched: FlashcardCandidate = {
    blockId: "blk-unknown",
    markdown: "【判断示例】一道题库里已经删除的旧题。 ==见题目解析==",
    attrs: {},
};

describe("旧版考试联动卡修复（预览→备份→确认→幂等/回滚）", () => {
    it("识别旧版占位卡，结构化卡不误判", () => {
        expect(isLegacyExamCard({}, "题干 ==见题目解析==")).toBe(true);
        expect(isLegacyExamCard({ "custom-exam-card-qid": "q-1" }, "题干 A. x B. y")).toBe(true);
        expect(isLegacyExamCard({ "custom-exam-type": "single" }, "题干 ==见题目解析==")).toBe(false);
        expect(isLegacyExamCard({}, "普通挖空卡 ==答案==")).toBe(false);
    });

    it("解析考试题块 markdown + custom-exam-* 属性", () => {
        const markdown = [
            "{{{row",
            "【多选示例】答错一道题后，哪些做法有助于复盘？",
            "- A. 记录具体错因",
            "- B. 重做一道相似题",
            "- C. 只抄答案，不思考原因",
            "- D. 过一段时间再次尝试独立作答",
            "{{{row",
            "> 记录错因、练习变式和间隔后重测。",
            "}}}",
            "}}}",
        ].join("\n");
        const parsed = parseExamQuestionBlock({
            blockId: "exam-q-1",
            markdown,
            attrs: {
                "custom-exam-id": "q-multi",
                "custom-exam-type": "multiple",
                "custom-exam-answer": "ABD",
            },
        });
        expect(parsed).toMatchObject({
            qid: "q-multi",
            examType: "multiple",
            stem: "【多选示例】答错一道题后，哪些做法有助于复盘？",
            options: ["记录具体错因", "重做一道相似题", "只抄答案，不思考原因", "过一段时间再次尝试独立作答"],
            answer: "ABD",
        });
        expect(parsed?.analysis).toContain("记录错因");
    });

    it("生成预览计划：题号匹配/题干匹配/无法匹配分别标记，且预览不改数据", () => {
        const plan = buildLegacyExamRepairPlan([legacyMulti, legacyJudge, legacySingle, legacyUnmatched], sources, 1000);
        expect(plan.summary).toEqual({ repairable: 3, unmatched: 1, alreadyOk: 0 });
        const multi = plan.items.find((i) => i.blockId === "blk-multi")!;
        expect(multi.status).toBe("repairable");
        expect(multi.matchBy).toBe("qid");
        expect(multi.afterMarkdown).toBe(
            "【多选示例】答错一道题后，哪些做法有助于复盘？\nA. 记录具体错因\nB. 重做一道相似题\nC. 只抄答案，不思考原因\nD. 过一段时间再次尝试独立作答",
        );
        expect(multi.afterAttrs).toMatchObject({
            "custom-exam-type": "multiple",
            "custom-exam-answer": "ABD",
            "custom-exam-analysis": "记录错因、练习变式和间隔后重测。",
            "custom-exam-legacy-repaired": "1",
        });
        const judge = plan.items.find((i) => i.blockId === "blk-judge")!;
        expect(judge.matchBy).toBe("stem");
        expect(judge.afterMarkdown).toBe("【判断示例】计算增长率时，应以基期数值作为分母。");
        expect(judge.afterAttrs).toMatchObject({ "custom-exam-type": "judge", "custom-exam-answer": "对" });
        const single = plan.items.find((i) => i.blockId === "blk-single")!;
        expect(single.matchBy).toBe("stem");
        expect(single.afterAttrs).toMatchObject({ "custom-exam-type": "single", "custom-exam-answer": "A" });
        const unknown = plan.items.find((i) => i.blockId === "blk-unknown")!;
        expect(unknown.status).toBe("unmatched");
        expect(unknown.afterMarkdown).toBeUndefined();
    });

    it("确认应用：先备份、逐卡写入；重复应用幂等跳过；预览后被改动的卡阻断", async () => {
        const store = new Map<string, { markdown: string; attrs: Record<string, string> }>([
            [legacyMulti.blockId, { markdown: legacyMulti.markdown, attrs: { ...legacyMulti.attrs } }],
            [legacyJudge.blockId, { markdown: legacyJudge.markdown, attrs: { ...legacyJudge.attrs } }],
        ]);
        const backups: LegacyRepairBackup[] = [];
        const deps: LegacyRepairDeps = {
            getBlock: async (id) => {
                const cur = store.get(id);
                return cur ? { markdown: cur.markdown, attrs: { ...cur.attrs } } : null;
            },
            updateMarkdown: async (id, markdown) => {
                const cur = store.get(id)!;
                cur.markdown = markdown;
            },
            setAttrs: async (id, attrs) => {
                const cur = store.get(id)!;
                for (const [k, v] of Object.entries(attrs)) {
                    if (v === null) delete cur.attrs[k];
                    else cur.attrs[k] = v;
                }
            },
            saveBackup: async (backup) => { backups.push(backup); },
        };
        const plan = buildLegacyExamRepairPlan([legacyMulti, legacyJudge], sources, 2000);
        const first = await applyLegacyExamRepair(plan, deps, 3000);
        expect(backups).toHaveLength(1);
        expect(backups[0].entries).toHaveLength(2);
        expect(first.appliedBlockIds.sort()).toEqual(["blk-judge", "blk-multi"]);
        expect(store.get("blk-multi")!.markdown).toContain("\nA. 记录具体错因\nB. 重做一道相似题");
        expect(store.get("blk-multi")!.attrs["custom-exam-type"]).toBe("multiple");
        expect(store.get("blk-multi")!.attrs["custom-exam-answer"]).toBe("ABD");
        expect(store.get("blk-judge")!.attrs["custom-exam-type"]).toBe("judge");

        // 幂等：同一计划再跑一次全部跳过，不再写备份
        const second = await applyLegacyExamRepair(plan, deps, 4000);
        expect(second.appliedBlockIds).toEqual([]);
        expect(second.skippedBlockIds.sort()).toEqual(["blk-judge", "blk-multi"]);
        expect(backups).toHaveLength(1);

        // 预览后用户改了卡：阻断不覆盖
        const conflictPlan = buildLegacyExamRepairPlan([legacyJudge], sources, 5000);
        store.get("blk-judge")!.markdown = "用户刚改过的新题干 ==见题目解析==";
        const conflict = await applyLegacyExamRepair(conflictPlan, deps, 6000);
        expect(conflict.appliedBlockIds).toEqual([]);
        expect(conflict.conflicts.map((c) => c.blockId)).toEqual(["blk-judge"]);
        expect(store.get("blk-judge")!.markdown).toBe("用户刚改过的新题干 ==见题目解析==");
    });

    it("回滚：恢复修复前正文与属性；修复后又被编辑的卡跳过保护", async () => {
        const store = new Map<string, { markdown: string; attrs: Record<string, string> }>([
            [legacyMulti.blockId, { markdown: legacyMulti.markdown, attrs: { ...legacyMulti.attrs } }],
            [legacyJudge.blockId, { markdown: legacyJudge.markdown, attrs: { ...legacyJudge.attrs } }],
        ]);
        const backups: LegacyRepairBackup[] = [];
        const deps: LegacyRepairDeps = {
            getBlock: async (id) => {
                const cur = store.get(id);
                return cur ? { markdown: cur.markdown, attrs: { ...cur.attrs } } : null;
            },
            updateMarkdown: async (id, markdown) => { store.get(id)!.markdown = markdown; },
            setAttrs: async (id, attrs) => {
                const cur = store.get(id)!;
                for (const [k, v] of Object.entries(attrs)) {
                    if (v === null) delete cur.attrs[k];
                    else cur.attrs[k] = v;
                }
            },
            saveBackup: async (backup) => { backups.push(backup); },
        };
        const plan = buildLegacyExamRepairPlan([legacyMulti, legacyJudge], sources, 7000);
        const applied = await applyLegacyExamRepair(plan, deps, 8000);
        expect(applied.appliedBlockIds).toHaveLength(2);

        // 修复后用户又编辑了 judge 卡 → 回滚应跳过它
        store.get("blk-judge")!.markdown = "修复后用户又改过的内容";

        const rolled = await rollbackLegacyExamRepair(backups[0], deps);
        expect(rolled.restoredBlockIds).toEqual(["blk-multi"]);
        expect(rolled.conflicts.map((c) => c.blockId)).toEqual(["blk-judge"]);
        expect(store.get("blk-multi")!.markdown).toBe(legacyMulti.markdown);
        expect(store.get("blk-multi")!.attrs["custom-exam-type"]).toBeUndefined();
        expect(store.get("blk-multi")!.attrs["custom-exam-card-qid"]).toBe("q-multi");
        expect(store.get("blk-judge")!.markdown).toBe("修复后用户又改过的内容");
    });

    it("备份写入失败时绝不开始写入任何卡片", async () => {
        const updateMarkdown = vi.fn();
        const setAttrs = vi.fn();
        const deps: LegacyRepairDeps = {
            getBlock: async () => ({ markdown: legacyMulti.markdown, attrs: { ...legacyMulti.attrs } }),
            updateMarkdown,
            setAttrs,
            saveBackup: async () => { throw new Error("disk full"); },
        };
        const plan = buildLegacyExamRepairPlan([legacyMulti], sources, 9000);
        await expect(applyLegacyExamRepair(plan, deps, 9100)).rejects.toThrow("disk full");
        expect(updateMarkdown).not.toHaveBeenCalled();
        expect(setAttrs).not.toHaveBeenCalled();
    });

    it("half-failure：正文已写、属性写入抛出时 best-effort 恢复原正文与属性", async () => {
        const store = new Map<string, { markdown: string; attrs: Record<string, string> }>([
            [legacyMulti.blockId, { markdown: legacyMulti.markdown, attrs: { ...legacyMulti.attrs } }],
        ]);
        let attrsCalls = 0;
        const deps: LegacyRepairDeps = {
            getBlock: async (id) => {
                const cur = store.get(id);
                return cur ? { markdown: cur.markdown, attrs: { ...cur.attrs } } : null;
            },
            updateMarkdown: async (id, markdown) => { store.get(id)!.markdown = markdown; },
            setAttrs: async (id, attrs) => {
                attrsCalls++;
                if (attrsCalls === 1) throw new Error("setAttrs failed");
                const cur = store.get(id)!;
                for (const [k, v] of Object.entries(attrs)) {
                    if (v === null) delete cur.attrs[k];
                    else cur.attrs[k] = v;
                }
            },
            saveBackup: async () => {},
        };
        const plan = buildLegacyExamRepairPlan([legacyMulti], sources, 9200);
        const res = await applyLegacyExamRepair(plan, deps, 9300);
        expect(res.appliedBlockIds).toEqual([]);
        expect(res.failed.map((f) => f.blockId)).toEqual(["blk-multi"]);
        expect(store.get("blk-multi")!.markdown).toBe(legacyMulti.markdown);
        expect(store.get("blk-multi")!.attrs).toEqual({ "custom-exam-card-qid": "q-multi" });
    });

    it("half-failure 无法自动恢复（新正文+旧属性）：rollback 仍识别半应用态并恢复原状", async () => {
        const store = new Map<string, { markdown: string; attrs: Record<string, string> }>([
            [legacyMulti.blockId, { markdown: legacyMulti.markdown, attrs: { ...legacyMulti.attrs } }],
        ]);
        let backup: LegacyRepairBackup | null = null;
        const brokenDeps: LegacyRepairDeps = {
            getBlock: async (id) => {
                const cur = store.get(id);
                return cur ? { markdown: cur.markdown, attrs: { ...cur.attrs } } : null;
            },
            updateMarkdown: vi.fn()
                .mockImplementationOnce(async (id: string, markdown: string) => { store.get(id)!.markdown = markdown; })
                .mockRejectedValueOnce(new Error("restore markdown failed")),
            setAttrs: async () => { throw new Error("setAttrs always failed"); },
            saveBackup: async (b) => { backup = b; },
        };
        const plan = buildLegacyExamRepairPlan([legacyMulti], sources, 9400);
        const res = await applyLegacyExamRepair(plan, brokenDeps, 9500);
        expect(res.failed).toHaveLength(1);
        expect(res.failed[0].message).toContain("自动回滚未完成");
        // 留在半应用态：正文已更新为 after，属性仍是 before
        expect(store.get("blk-multi")!.markdown).not.toBe(legacyMulti.markdown);
        expect(store.get("blk-multi")!.attrs).toEqual({ "custom-exam-card-qid": "q-multi" });
        expect(backup).not.toBeNull();

        const healthyDeps: LegacyRepairDeps = {
            getBlock: async (id) => {
                const cur = store.get(id);
                return cur ? { markdown: cur.markdown, attrs: { ...cur.attrs } } : null;
            },
            updateMarkdown: async (id, markdown) => { store.get(id)!.markdown = markdown; },
            setAttrs: async (id, attrs) => {
                const cur = store.get(id)!;
                for (const [k, v] of Object.entries(attrs)) {
                    if (v === null) delete cur.attrs[k];
                    else cur.attrs[k] = v;
                }
            },
            saveBackup: async () => {},
        };
        const rolled = await rollbackLegacyExamRepair(backup, healthyDeps);
        expect(rolled.restoredBlockIds).toEqual(["blk-multi"]);
        expect(rolled.conflicts).toEqual([]);
        expect(store.get("blk-multi")!.markdown).toBe(legacyMulti.markdown);
        expect(store.get("blk-multi")!.attrs).toEqual({ "custom-exam-card-qid": "q-multi" });
    });

    it("已修复标记卡参与 already-ok 统计，不被当作可修复项重复写入", () => {
        const type = "multiple" as const;
        const source = sources[0];
        const repairedMarkdown = buildRepairedCardMarkdown({ ...source, examType: type });
        const repairedAttrs = buildRepairedCardAttrs({ ...source, examType: type }, { "custom-exam-card-qid": source.qid }, source.qid);
        const repairedCandidate: FlashcardCandidate = {
            blockId: "blk-repaired",
            markdown: repairedMarkdown,
            attrs: repairedAttrs,
        };
        const plan = buildLegacyExamRepairPlan([repairedCandidate, legacyJudge], sources, 9600);
        expect(plan.summary).toEqual({ repairable: 1, unmatched: 0, alreadyOk: 1 });
        const repaired = plan.items.find((i) => i.blockId === "blk-repaired")!;
        expect(repaired.status).toBe("already-ok");
        expect(repaired.reason).toBe("已是修复后状态");
    });

    it("备份历史：连续两批备份保留旧备份（对象信封、最新在前、上限截断、createdAt 去重），不单槽覆盖", async () => {
        expect(appendBackupHistory([], null)).toEqual([]);
        const b1: LegacyRepairBackup = { schema: 1, createdAt: 1, entries: [{ blockId: "b1", beforeMarkdown: "m1", beforeAttrs: {} }] };
        const b2: LegacyRepairBackup = { schema: 1, createdAt: 2, entries: [{ blockId: "b2", beforeMarkdown: "m2", beforeAttrs: {} }] };
        const b3: LegacyRepairBackup = { schema: 1, createdAt: 3, entries: [{ blockId: "b3", beforeMarkdown: "m3", beforeAttrs: {} }] };
        const hist = appendBackupHistory([b3, b2], b1, 2);
        expect(hist.map((b) => b.createdAt)).toEqual([1, 3]);
        // 对象信封与历史数组同样可读；重试时 previous 已在历史中按 createdAt 去重，不再重复压入
        expect(appendBackupHistory({ schema: 1, items: [b3, b2] }, b1, 2).map((b) => b.createdAt)).toEqual([1, 3]);
        expect(appendBackupHistory({ schema: 1, items: [b1] }, b1, 10).map((b) => b.createdAt)).toEqual([1]);

        jsonStore.clear();
        const plugin = { name: "siyuan-lv-cards" };
        await saveRepairBackupWithHistory(plugin, b1);
        await saveRepairBackupWithHistory(plugin, b2);
        expect((jsonStore.get(LEGACY_EXAM_REPAIR_BACKUP_KEY) as LegacyRepairBackup).createdAt).toBe(2);
        const history2 = jsonStore.get(LEGACY_EXAM_REPAIR_HISTORY_KEY) as { schema: number; items: LegacyRepairBackup[] };
        expect(Array.isArray(history2)).toBe(false);
        expect(history2.schema).toBe(1);
        expect(history2.items.map((b) => b.createdAt)).toEqual([1]);
        await saveRepairBackupWithHistory(plugin, b3);
        expect((jsonStore.get(LEGACY_EXAM_REPAIR_BACKUP_KEY) as LegacyRepairBackup).createdAt).toBe(3);
        const history3 = jsonStore.get(LEGACY_EXAM_REPAIR_HISTORY_KEY) as { schema: number; items: LegacyRepairBackup[] };
        expect(history3.items.map((b) => b.createdAt)).toEqual([2, 1]);
    });

    it("回滚：当前已是完整 before 态（自动恢复成功/重复回滚）不误报冲突", async () => {
        const beforeAttrs = { "custom-exam-card-qid": "q-multi" };
        const entry = {
            blockId: "blk-before",
            beforeMarkdown: "原始旧题干 ==见题目解析==",
            beforeAttrs,
            afterMarkdown: "修复后题干",
            afterAttrs: { ...beforeAttrs, "custom-exam-type": "multiple", "custom-exam-answer": "ABD" },
        };
        const backup: LegacyRepairBackup = { schema: 1, createdAt: 100, entries: [entry] };
        const updateMarkdown = vi.fn();
        const setAttrs = vi.fn();
        const deps: LegacyRepairDeps = {
            getBlock: async () => ({ markdown: entry.beforeMarkdown, attrs: { ...beforeAttrs } }),
            updateMarkdown,
            setAttrs,
            saveBackup: async () => {},
        };
        const rolled = await rollbackLegacyExamRepair(backup, deps);
        expect(rolled.restoredBlockIds).toEqual(["blk-before"]);
        expect(rolled.conflicts).toEqual([]);
        expect(updateMarkdown).not.toHaveBeenCalled();
        expect(setAttrs).not.toHaveBeenCalled();
    });

    it("核心修复计划严格归一化题源答案：脏选择/判断/空答案标 unmatched 不生成 afterAttrs，合法小写包装与多选去重可修", () => {
        const dirtyCases: { source: ExamQuestionSource; error: RegExp }[] = [
            { source: { qid: "q-dirty-single", examType: "single", stem: "脏单选", options: ["a", "b", "c", "d", "e"], answer: "not sure" }, error: /invalid-choice-answer/ },
            { source: { qid: "q-dirty-multi", examType: "multiple", stem: "脏多选", options: ["a", "b", "c", "d"], answer: "bad" }, error: /invalid-choice-answer/ },
            { source: { qid: "q-dirty-ace", examType: "multiple", stem: "脏多选2", options: ["a", "b", "c", "d"], answer: "ace" }, error: /invalid-choice-answer/ },
            { source: { qid: "q-dirty-judge", examType: "judge", stem: "脏判断", options: [], answer: "maybe" }, error: /invalid-judge-answer/ },
            { source: { qid: "q-out-range", examType: "single", stem: "越界单选", options: ["a", "b"], answer: "C" }, error: /answer-key-out-of-range/ },
            { source: { qid: "q-dirty-fill", examType: "fill", stem: "空填空", options: [], answer: "   " }, error: /missing-answer/ },
        ];
        for (const { source, error } of dirtyCases) {
            const candidate: FlashcardCandidate = {
                blockId: `cand-${source.qid}`,
                markdown: `${source.stem} ==见题目解析==`,
                attrs: { "custom-exam-card-qid": source.qid },
            };
            const plan = buildLegacyExamRepairPlan([candidate], [source], 1000);
            const item = plan.items.find((entry) => entry.blockId === candidate.blockId)!;
            expect(item.status, source.qid).toBe("unmatched");
            expect(item.afterAttrs, source.qid).toBeUndefined();
            expect(item.afterMarkdown, source.qid).toBeUndefined();
            expect(item.reason, source.qid).toMatch(error);
        }
        const validCases: { source: ExamQuestionSource; expected: string }[] = [
            { source: { qid: "q-ok-single", examType: "single", stem: "小写单选", options: ["a", "b"], answer: "b" }, expected: "B" },
            { source: { qid: "q-ok-wrap", examType: "single", stem: "包装单选", options: ["a", "b"], answer: "选B" }, expected: "B" },
            { source: { qid: "q-ok-multi", examType: "multiple", stem: "小写多选", options: ["a", "b", "c"], answer: "A, c" }, expected: "AC" },
            { source: { qid: "q-ok-dup", examType: "multiple", stem: "重复多选", options: ["a", "b"], answer: "B, A, A" }, expected: "AB" },
            { source: { qid: "q-ok-judge-t", examType: "judge", stem: "判断T", options: [], answer: "T" }, expected: "对" },
            { source: { qid: "q-ok-judge-f", examType: "judge", stem: "判断F", options: [], answer: "F" }, expected: "错" },
            { source: { qid: "q-ok-fill-sort", examType: "fill", stem: "自由填空", options: [], answer: "选择排序" }, expected: "选择排序" },
            { source: { qid: "q-ok-fill-key", examType: "fill", stem: "自由填空Key", options: [], answer: "Key" }, expected: "Key" },
        ];
        for (const { source, expected } of validCases) {
            const candidate: FlashcardCandidate = {
                blockId: `cand-${source.qid}`,
                markdown: `${source.stem} ==见题目解析==`,
                attrs: { "custom-exam-card-qid": source.qid },
            };
            const plan = buildLegacyExamRepairPlan([candidate], [source], 2000);
            const item = plan.items.find((entry) => entry.blockId === candidate.blockId)!;
            expect(item.status, source.qid).toBe("repairable");
            expect(item.afterAttrs?.["custom-exam-answer"], source.qid).toBe(expected);
        }
    });

    it("parseBlockIalAttrs 支持转义引号、反斜杠与换行", () => {
        const attrs = parseBlockIalAttrs('custom-exam-analysis="解法：\\"先乘除\\"\\n后加减" custom-exam-id="q\\"1" custom-path="a\\\\b"');
        expect(attrs["custom-exam-analysis"]).toBe('解法："先乘除"\n后加减');
        expect(attrs["custom-exam-id"]).toBe('q"1');
        expect(attrs["custom-path"]).toBe("a\\b");
    });

    it("normalizeStructuredExamAnswer：Answer: B 归一为 B，越界/多选单键/脏判断/缺答案均拒绝", () => {
        expect(normalizeStructuredExamAnswer("single", "Answer: B", undefined, ["x", "y"])).toEqual({ answer: "B" });
        expect(normalizeStructuredExamAnswer("single", "答案：B", undefined, ["x", "y"])).toEqual({ answer: "B" });
        expect(normalizeStructuredExamAnswer("multiple", "B, A, D", undefined, ["a", "b", "c", "d"])).toEqual({ answer: "ABD" });
        expect(normalizeStructuredExamAnswer("single", "not sure", undefined, ["a", "b", "c", "d", "e"]).error).toBe("invalid-choice-answer");
        expect(normalizeStructuredExamAnswer("multiple", "bad", undefined, ["a", "b", "c", "d"]).error).toBe("invalid-choice-answer");
        expect(normalizeStructuredExamAnswer("multiple", "ace", undefined, ["a", "b", "c", "d"]).error).toBe("invalid-choice-answer");
        expect(normalizeStructuredExamAnswer("single", "\"A\"", undefined, ["a", "b"]).answer).toBe("A");
        expect(normalizeStructuredExamAnswer("single", "b", undefined, ["a", "b"]).answer).toBe("B");
        expect(normalizeStructuredExamAnswer("single", "（B）", undefined, ["a", "b"]).answer).toBe("B");
        expect(normalizeStructuredExamAnswer("single", "选B", undefined, ["a", "b"]).answer).toBe("B");
        expect(normalizeStructuredExamAnswer("multiple", "A, c", undefined, ["a", "b", "c"]).answer).toBe("AC");
        expect(normalizeStructuredExamAnswer("single", "C", undefined, ["x", "y"]).error).toBe("answer-key-out-of-range");
        expect(normalizeStructuredExamAnswer("single", "AB", undefined, ["x", "y"]).error).toBe("single-choice-needs-one-key");
        expect(normalizeStructuredExamAnswer("multiple", "AA", undefined, ["x", "y"])).toEqual({ answer: "A" });
        expect(normalizeStructuredExamAnswer("single", "B", undefined, []).error).toBe("choice-options-required");
        expect(normalizeStructuredExamAnswer("judge", "true").answer).toBe("对");
        expect(normalizeStructuredExamAnswer("judge", "maybe").error).toBe("invalid-judge-answer");
        expect(normalizeStructuredExamAnswer("fill", "SQLite").answer).toBe("SQLite");
        expect(normalizeStructuredExamAnswer("fill", "选择排序").answer).toBe("选择排序");
        expect(normalizeStructuredExamAnswer("fill", "答案唯一").answer).toBe("答案唯一");
        expect(normalizeStructuredExamAnswer("fill", "Answer: 42").answer).toBe("Answer: 42");
        expect(normalizeStructuredExamAnswer("fill", "Key").answer).toBe("Key");
        expect(normalizeStructuredExamAnswer("fill", "   ").error).toBe("missing-answer");
    });

    it("错题联动卡：结构化缺答案/脏答案失败返回 null；有效 Answer: B 归一后写 custom-exam-answer=B", () => {
        expect(buildWrongQuestionFallbackCard({
            question: "【单选】题干",
            options: ["x", "y"],
            analysis: "只有解析没有答案",
            examType: "single",
        })).toBeNull();
        expect(buildWrongQuestionFallbackCard({
            question: "【判断】题干",
            answer: "maybe",
            examType: "judge",
        })).toBeNull();
        const built = buildWrongQuestionFallbackCard({
            question: "【单选】题干",
            options: ["x", "y"],
            answer: "Answer: B",
            analysis: "解析",
            examType: "single",
        });
        expect(built).not.toBeNull();
        expect(built!.markdown).toContain("A. x\nB. y");
        expect(built!.markdown).not.toContain("==");
        expect(built!.examAttrs).toMatchObject({ "custom-exam-type": "single", "custom-exam-answer": "B", "custom-exam-analysis": "解析" });
    });

    it("批量修复候选归属过滤：普通同名笔记被排除，已入组旧卡与带闪卡属性块保留", () => {
        const ordinary: FlashcardCandidate = { blockId: "note-1", markdown: "普通笔记 ==见题目解析==", attrs: {} };
        const enrolledOld: FlashcardCandidate = { blockId: "old-1", markdown: "题干 ==见题目解析==", attrs: {} };
        const attrCard: FlashcardCandidate = { blockId: "card-1", markdown: "题干", attrs: { "custom-exam-card-qid": "q-1" } };
        const cardedOnly: FlashcardCandidate = { blockId: "carded-1", markdown: "普通笔记 ==见题目解析==", attrs: { "custom-lv-carded": "1" } };
        expect(hasFlashcardOwnershipAttrs(ordinary.attrs)).toBe(false);
        expect(hasFlashcardOwnershipAttrs(attrCard.attrs)).toBe(true);
        expect(hasFlashcardOwnershipAttrs(cardedOnly.attrs)).toBe(false);
        const kept = filterOwnedLegacyCandidates([ordinary, enrolledOld, attrCard, cardedOnly], new Set(["old-1"]));
        expect(kept.map((item) => item.blockId)).toEqual(["old-1", "card-1"]);
    });

    it("批量修复歧义/泛化题干不自动匹配：重复题干与过短题干标记为 unmatched", () => {
        const dupSources: ExamQuestionSource[] = [
            { ...sources[0], qid: "q-a", stem: "【多选示例】请选出所有正确表述" },
            { ...sources[0], qid: "q-b", stem: "【多选示例】请选出所有正确表述" },
        ];
        const dupCandidate: FlashcardCandidate = {
            blockId: "blk-dup",
            markdown: "【多选示例】请选出所有正确表述 A. x B. y ==见题目解析==",
            attrs: {},
        };
        const genericCandidate: FlashcardCandidate = {
            blockId: "blk-generic",
            markdown: "题干 ==见题目解析==",
            attrs: {},
        };
        const plan = buildLegacyExamRepairPlan([dupCandidate, genericCandidate], dupSources, 9700);
        expect(plan.summary.repairable).toBe(0);
        expect(plan.summary.unmatched).toBe(2);
        expect(plan.items.find((i) => i.blockId === "blk-dup")!.reason).toContain("歧义");
        expect(plan.items.find((i) => i.blockId === "blk-generic")!.reason).toContain("过短或过于泛化");
    });
});
