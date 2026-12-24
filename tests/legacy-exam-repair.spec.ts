import { describe, expect, it, vi } from "vitest";
import {
    applyLegacyExamRepair,
    buildLegacyExamRepairPlan,
    isLegacyExamCard,
    parseExamQuestionBlock,
    rollbackLegacyExamRepair,
    type ExamQuestionSource,
    type FlashcardCandidate,
    type LegacyRepairBackup,
    type LegacyRepairDeps,
} from "@/core/legacy-exam-repair";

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
});
