import { describe, expect, it } from "vitest";
import {
    RepairPolicyError,
    applyBadCardRepair,
    applyCardSourceRewrite,
    confirmBadCardRepair,
    createBlockRepairStorage,
    diffMarkdownLines,
    planBadCardRepair,
    planCardSourceRewrite,
    rollbackBadCardRepair,
    rollbackCardSourceRewrite,
    type BadCardTarget,
} from "../src/core/ai/workflow/bad-card-repair";

const aiCard = (markdown: string): BadCardTarget => ({
    blockID: "20261211000000-aicard1",
    markdown,
    attrs: { "custom-lv-ai-card": "true" },
    target: "plugin-created-block",
});

const badMarkdown = "这题问的是什么？ ==一个太长的答案，包含多个知识点：甲、乙、丙，容易泄题== 结尾";
const fixedMarkdown = "这题问的是什么？ ==甲== 结尾\n\n补充：乙与丙分别是什么？";

function memoryIO(initial: Record<string, string>, failOn?: string) {
    const store = new Map(Object.entries(initial));
    const writes: { blockID: string; markdown: string }[] = [];
    const restore: { blockID: string; markdown: string }[] = [];
    return {
        store,
        writes,
        restore,
        io: {
            readMarkdown: async (blockID: string) => store.get(blockID) ?? null,
            writeMarkdown: async (blockID: string, markdown: string) => {
                if (failOn === blockID) throw new Error("写盘失败");
                writes.push({ blockID, markdown });
                store.set(blockID, markdown);
            },
            restoreMarkdown: async (blockID: string, markdown: string) => {
                restore.push({ blockID, markdown });
                store.set(blockID, markdown);
            },
        },
    };
}

describe("WO-08 坏卡 Diff 重写：先 diff、再确认、可回滚", () => {
    it("用户笔记原文一律拒绝（数据零污染红线），并给替代路径", () => {
        const target: BadCardTarget = { blockID: "user-block", markdown: badMarkdown, target: "user-note" };
        expect(() => planBadCardRepair([target], [{ blockID: "user-block", afterMarkdown: fixedMarkdown }]))
            .toThrowError(RepairPolicyError);
        try {
            planBadCardRepair([target], [{ blockID: "user-block", afterMarkdown: fixedMarkdown }]);
        } catch (e) {
            expect((e as RepairPolicyError).code).toBe("user-markdown-forbidden");
            expect((e as Error).message).toContain("另存为新卡");
        }
    });

    it("插件自建卡：产出逐行 diff 与可写事务，未确认不得写回", async () => {
        const plan = planBadCardRepair([aiCard(badMarkdown)], [{
            blockID: "20261211000000-aicard1",
            afterMarkdown: fixedMarkdown,
            reason: "拆成两个空，答案移出题面",
            expectedMarkdown: badMarkdown,
        }]);
        expect(plan.policy).toBe("plugin-created-block");
        expect(plan.canApply).toBe(true);
        expect(plan.message).toContain("将改写 1 张卡");
        const diff = plan.diffs[0];
        expect(diff.blockID).toBe("20261211000000-aicard1");
        expect(diff.lines.some(line => line.kind === "del")).toBe(true);
        expect(diff.lines.some(line => line.kind === "add")).toBe(true);
        expect(() => confirmBadCardRepair(plan, false)).toThrowError(RepairPolicyError);
        const transaction = confirmBadCardRepair(plan, true);
        expect(transaction.diffRecord.status).toBe("confirmed");
        expect(transaction.diffs[0].afterMarkdown).toBe(fixedMarkdown);
    });

    it("写回成功后可一键撤销，卡面精确恢复原值", async () => {
        const plan = planBadCardRepair([aiCard(badMarkdown)], [{
            blockID: "20261211000000-aicard1",
            afterMarkdown: fixedMarkdown,
            expectedMarkdown: badMarkdown,
        }]);
        const transaction = confirmBadCardRepair(plan, true);
        const memory = memoryIO({ "20261211000000-aicard1": badMarkdown });
        const storage = createBlockRepairStorage(memory.io);
        const applied = await applyBadCardRepair(transaction, storage);
        expect(applied.blockIDs).toEqual(["20261211000000-aicard1"]);
        expect(memory.store.get("20261211000000-aicard1")).toBe(fixedMarkdown);
        const rolledBack = await rollbackBadCardRepair(transaction, storage);
        expect(rolledBack.blockIDs).toEqual(["20261211000000-aicard1"]);
        // 撤销走 restoreMarkdown（精确恢复通道），恢复后与原文完全一致
        expect(memory.restore.at(-1)).toEqual({ blockID: "20261211000000-aicard1", markdown: badMarkdown });
        expect(memory.store.get("20261211000000-aicard1")).toBe(badMarkdown);
    });

    it("写回中途失败：维护链逆序补偿，已写入的块被恢复（不留下半改状态）", async () => {
        const secondID = "20261211000000-aicard2";
        const plan = planBadCardRepair(
            [aiCard(badMarkdown), { ...aiCard("第二个坏卡 ==答案== 在此"), blockID: secondID }],
            [
                { blockID: "20261211000000-aicard1", afterMarkdown: fixedMarkdown, expectedMarkdown: badMarkdown },
                { blockID: secondID, afterMarkdown: "第二个坏卡 ==甲== 在此", expectedMarkdown: "第二个坏卡 ==答案== 在此" },
            ],
        );
        const transaction = confirmBadCardRepair(plan, true);
        const memory = memoryIO({
            "20261211000000-aicard1": badMarkdown,
            [secondID]: "第二个坏卡 ==答案== 在此",
        }, secondID);
        const storage = createBlockRepairStorage(memory.io);
        await expect(applyBadCardRepair(transaction, storage)).rejects.toThrow();
        // 第一张已写入 → 必须回滚为原值；第二张失败值不得留在盘上
        expect(memory.store.get("20261211000000-aicard1")).toBe(badMarkdown);
        expect(memory.store.get(secondID)).toBe("第二个坏卡 ==答案== 在此");
    });

    it("来源在预览后被改动（stale）→ 整批拒绝，不给写入事务", () => {
        const plan = planBadCardRepair([aiCard("已经被别人改过的卡 ==答案==")], [{
            blockID: "20261211000000-aicard1",
            afterMarkdown: fixedMarkdown,
            expectedMarkdown: badMarkdown,
        }]);
        expect(plan.canApply).toBe(false);
        expect(plan.preview.ok).toBe(false);
        expect(plan.message).toContain("改写预览未通过");
        expect(() => confirmBadCardRepair(plan, true)).toThrowError(RepairPolicyError);
    });

    it("改写后的卡面若不满足入组结构门禁 → 拒绝（不写坏卡）", () => {
        const plan = planBadCardRepair([aiCard(badMarkdown)], [{
            blockID: "20261211000000-aicard1",
            afterMarkdown: "",
            expectedMarkdown: badMarkdown,
        }]);
        expect(plan.canApply).toBe(false);
    });

    it("逐行 diff 能标出新增/删除/未变", () => {
        const diff = diffMarkdownLines("第一行\n第二行\n第三行", "第一行\n第二行改\n第三行");
        expect(diff.truncated).toBe(false);
        expect(diff.lines.map(line => line.kind)).toEqual(["same", "del", "add", "same"]);
    });
});

describe("WO-08 坏卡改写：插件卡源只写 pluginData", () => {
    const sourceTarget: BadCardTarget = {
        blockID: "block-attr",
        markdown: "",
        target: "plugin-card-source",
        sourceID: "source-1",
        pluginData: { question: "旧问题", answer: "旧答案", textFallback: "旧问题 → 旧答案", subtype: "direct" },
    };

    it("只允许白名单字段改动，卡型/命名空间等越权字段被忽略", () => {
        const plan = planCardSourceRewrite({
            sourceID: "source-1",
            pluginData: sourceTarget.pluginData!,
            patch: {
                question: "新问题",
                answer: "新答案",
                sourceType: "plugin:evil",
                pluginNamespace: "evil",
                textFallback: "新问题 → 新答案",
            },
        });
        expect(plan.canApply).toBe(true);
        expect(plan.fields.map(field => field.key).sort()).toEqual(["answer", "question", "textFallback"]);
        expect(plan.after.sourceType).toBeUndefined();
        expect(plan.after.pluginNamespace).toBeUndefined();
        expect(plan.diff.lines.some(line => line.kind === "add")).toBe(true);
    });

    it("textFallback 为空或数据超 1 MiB → 拒绝", () => {
        expect(() => planCardSourceRewrite({
            sourceID: "source-1",
            pluginData: sourceTarget.pluginData!,
            patch: { textFallback: "   " },
        })).toThrowError(RepairPolicyError);
        expect(() => planCardSourceRewrite({
            sourceID: "source-1",
            pluginData: sourceTarget.pluginData!,
            patch: { answer: "x".repeat(1024 * 1024 + 10) },
        })).toThrowError(RepairPolicyError);
    });

    it("卡源写回失败时抛出（由 UI 显示失败），撤销写回旧数据", async () => {
        const plan = planCardSourceRewrite({
            sourceID: "source-1",
            pluginData: sourceTarget.pluginData!,
            patch: { answer: "新答案" },
        });
        const written: Record<string, unknown>[] = [];
        let fail = true;
        const io = {
            writePluginData: async (_sourceID: string, data: Record<string, unknown>) => {
                if (fail) throw new Error("实体 revision 冲突");
                written.push(data);
            },
        };
        await expect(applyCardSourceRewrite(plan, io)).rejects.toThrow("revision");
        fail = false;
        await applyCardSourceRewrite(plan, io);
        expect(written.at(-1)!.answer).toBe("新答案");
        await rollbackCardSourceRewrite(plan, io);
        expect(written.at(-1)!.answer).toBe("旧答案");
    });

    it("没有字段变化时不可写（不产生空事务）", () => {
        const plan = planCardSourceRewrite({
            sourceID: "source-1",
            pluginData: sourceTarget.pluginData!,
            patch: { answer: "旧答案" },
        });
        expect(plan.canApply).toBe(false);
        expect(plan.message).toContain("没有可写入的字段变化");
    });
});
