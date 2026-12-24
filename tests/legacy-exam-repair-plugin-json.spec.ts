import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const blocks = vi.hoisted(() => new Map<string, { markdown: string; attrs: Record<string, string> }>());
vi.mock("@/api/siyuan", () => ({
    getBlockAttrs: vi.fn(async (id: string) => ({ ...(blocks.get(id)?.attrs ?? {}) })),
    getBlockMarkdown: vi.fn(async (id: string) => blocks.get(id)?.markdown ?? ""),
    updateBlock: vi.fn(async (_type: string, markdown: string, id: string) => {
        const block = blocks.get(id);
        if (block) block.markdown = markdown;
    }),
    setBlockAttrs: vi.fn(async (id: string, patch: Record<string, string | null>) => {
        const block = blocks.get(id);
        if (!block) return;
        for (const [key, value] of Object.entries(patch)) {
            if (value === null) delete block.attrs[key];
            else block.attrs[key] = value;
        }
    }),
    sqlQuery: vi.fn(async () => []),
}));

import { readPluginJsonFile, writePluginJsonFile } from "@/api/plugin-json-file";
import {
    LEGACY_EXAM_REPAIR_BACKUP_KEY,
    LEGACY_EXAM_REPAIR_HISTORY_KEY,
    rollbackLegacyExamCardRepair,
    saveRepairBackupWithHistory,
} from "@/bootstrap/legacy-exam-repair-host";
import {
    applyLegacyExamRepair,
    type LegacyRepairBackup,
    type LegacyRepairDeps,
    type LegacyRepairPlan,
} from "@/core/legacy-exam-repair";

const PLUGIN = "siyuan-lv-cards";
const PATH_PREFIX = `/data/storage/petal/${PLUGIN}/`;

function backup(createdAt: number, blockId: string): LegacyRepairBackup {
    return {
        schema: 1,
        createdAt,
        entries: [{
            blockId,
            beforeMarkdown: `before-${blockId}`,
            beforeAttrs: { "custom-exam-card-qid": `q-${blockId}` },
            afterMarkdown: `after-${blockId}`,
            afterAttrs: { "custom-exam-card-qid": `q-${blockId}`, "custom-exam-type": "single", "custom-exam-answer": "A" },
        }],
    };
}

function planFor(blockId: string, createdAt: number): LegacyRepairPlan {
    const entry = backup(createdAt, blockId).entries[0];
    return {
        schema: 1,
        generatedAt: createdAt,
        summary: { repairable: 1, unmatched: 0, alreadyOk: 0 },
        items: [{
            blockId,
            status: "repairable",
            matchBy: "stem",
            beforeMarkdown: entry.beforeMarkdown,
            beforeAttrs: { ...entry.beforeAttrs },
            afterMarkdown: entry.afterMarkdown,
            afterAttrs: { ...entry.afterAttrs! },
        }],
    };
}

function makeDeps(): LegacyRepairDeps {
    return {
        getBlock: async (id) => {
            const block = blocks.get(id);
            return block ? { markdown: block.markdown, attrs: { ...block.attrs } } : null;
        },
        updateMarkdown: async (id, markdown) => { blocks.get(id)!.markdown = markdown; },
        setAttrs: async (id, patch) => {
            const block = blocks.get(id)!;
            for (const [key, value] of Object.entries(patch)) {
                if (value === null) delete block.attrs[key];
                else block.attrs[key] = value;
            }
        },
        saveBackup: (next) => saveRepairBackupWithHistory({ name: PLUGIN }, next),
    };
}

describe("旧版考试卡修复备份历史：真实 plugin-json-file 契约（不 mock 文件层）", () => {
    let disk: Map<string, unknown>;
    let failNextPutFor: string | null;

    beforeEach(() => {
        blocks.clear();
        disk = new Map();
        failNextPutFor = null;
        const fetcher = vi.fn(async (route: string, options: any) => {
            if (route.endsWith("getFile")) {
                const path = JSON.parse(options.body).path as string;
                if (!disk.has(path)) return new Response('{"code":404,"data":null}', { status: 202 });
                return new Response(JSON.stringify(disk.get(path)));
            }
            if (route.endsWith("putFile")) {
                const path = options.body.get("path") as string;
                if (failNextPutFor && path.endsWith(failNextPutFor)) {
                    failNextPutFor = null;
                    return new Response('{"code":500,"msg":"disk full"}', { status: 500 });
                }
                disk.set(path, JSON.parse(await options.body.get("file").text()));
                return new Response('{"code":0,"data":null}');
            }
            throw new Error(`unexpected route ${route}`);
        });
        vi.stubGlobal("fetch", fetcher);
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it("历史落盘为对象信封（非数组）并可回读，连续两次修复成功且历史保留", async () => {
        blocks.set("blk-1", { markdown: "before-blk-1", attrs: { "custom-exam-card-qid": "q-blk-1" } });
        blocks.set("blk-2", { markdown: "before-blk-2", attrs: { "custom-exam-card-qid": "q-blk-2" } });
        const deps = makeDeps();

        const first = await applyLegacyExamRepair(planFor("blk-1", 101), deps, 101);
        expect(first.appliedBlockIds).toEqual(["blk-1"]);
        expect(await readPluginJsonFile(PLUGIN, LEGACY_EXAM_REPAIR_BACKUP_KEY)).toMatchObject({ schema: 1, createdAt: 101 });

        // 第二次修复：previous 非空，需真实写入历史对象并回读校验；若写数组必在此抛 PluginFileError。
        const second = await applyLegacyExamRepair(planFor("blk-2", 202), deps, 202);
        expect(second.appliedBlockIds).toEqual(["blk-2"]);
        const rawHistory = disk.get(`${PATH_PREFIX}${LEGACY_EXAM_REPAIR_HISTORY_KEY}`) as any;
        expect(Array.isArray(rawHistory)).toBe(false);
        expect(rawHistory).toMatchObject({ schema: 1 });
        const readHistory = await readPluginJsonFile(PLUGIN, LEGACY_EXAM_REPAIR_HISTORY_KEY) as any;
        expect(readHistory.schema).toBe(1);
        expect(readHistory.items.map((item: any) => item.createdAt)).toEqual([101]);
        expect(await readPluginJsonFile(PLUGIN, LEGACY_EXAM_REPAIR_BACKUP_KEY)).toMatchObject({ createdAt: 202 });
    });

    it("备份写失败重试时按 createdAt 去重历史，不重复压入同一 previous", async () => {
        await saveRepairBackupWithHistory({ name: PLUGIN }, backup(1, "blk-1"));
        await saveRepairBackupWithHistory({ name: PLUGIN }, backup(2, "blk-2"));
        // 写当前备份失败：历史已包含 previous createdAt=2，当前备份仍停留在 2 → 重试同一 createdAt=3 备份。
        failNextPutFor = LEGACY_EXAM_REPAIR_BACKUP_KEY;
        await expect(saveRepairBackupWithHistory({ name: PLUGIN }, backup(3, "blk-3"))).rejects.toThrow();
        const historyAfterFailure = await readPluginJsonFile(PLUGIN, LEGACY_EXAM_REPAIR_HISTORY_KEY) as any;
        expect(historyAfterFailure.items.map((item: any) => item.createdAt)).toEqual([2, 1]);

        failNextPutFor = null;
        await saveRepairBackupWithHistory({ name: PLUGIN }, backup(3, "blk-3"));
        const historyAfterRetry = await readPluginJsonFile(PLUGIN, LEGACY_EXAM_REPAIR_HISTORY_KEY) as any;
        expect(historyAfterRetry.items.map((item: any) => item.createdAt)).toEqual([2, 1]);
        expect(await readPluginJsonFile(PLUGIN, LEGACY_EXAM_REPAIR_BACKUP_KEY)).toMatchObject({ createdAt: 3 });
    });

    it("回滚成功后轮转/清理当前备份键：有历史提升上一份，无历史清理为可再次进入空态", async () => {
        blocks.set("blk-1", { markdown: "after-blk-1", attrs: { "custom-exam-card-qid": "q-blk-1", "custom-exam-type": "single", "custom-exam-answer": "A" } });
        blocks.set("blk-2", { markdown: "after-blk-2", attrs: { "custom-exam-card-qid": "q-blk-2", "custom-exam-type": "single", "custom-exam-answer": "A" } });
        await writePluginJsonFile(PLUGIN, LEGACY_EXAM_REPAIR_HISTORY_KEY, { schema: 1, items: [backup(1, "blk-1")] });
        await writePluginJsonFile(PLUGIN, LEGACY_EXAM_REPAIR_BACKUP_KEY, backup(2, "blk-2"));

        const rolled = await rollbackLegacyExamCardRepair({ name: PLUGIN });
        expect(rolled?.restoredBlockIds).toEqual(["blk-2"]);
        expect(rolled?.failed).toEqual([]);
        expect(await readPluginJsonFile(PLUGIN, LEGACY_EXAM_REPAIR_BACKUP_KEY)).toMatchObject({ createdAt: 1 });
        const historyAfter = await readPluginJsonFile(PLUGIN, LEGACY_EXAM_REPAIR_HISTORY_KEY) as any;
        expect(historyAfter.items).toEqual([]);

        // 无历史可轮转时，回滚当前备份后清理键；再次调用无备份可回滚
        blocks.get("blk-1")!.markdown = "after-blk-1";
        blocks.get("blk-1")!.attrs = { "custom-exam-card-qid": "q-blk-1", "custom-exam-type": "single", "custom-exam-answer": "A" };
        const rolledLast = await rollbackLegacyExamCardRepair({ name: PLUGIN });
        expect(rolledLast?.restoredBlockIds).toEqual(["blk-1"]);
        expect(await readPluginJsonFile(PLUGIN, LEGACY_EXAM_REPAIR_BACKUP_KEY)).toBeNull();
        expect(await rollbackLegacyExamCardRepair({ name: PLUGIN })).toBeNull();
    });
});
