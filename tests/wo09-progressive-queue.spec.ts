import { describe, expect, it } from "vitest";
import {
    ATTR_LV_CARD_TYPE,
    ATTR_LV_DISMISSED,
    ATTR_LV_PROGRESSIVE_STATE,
    ATTR_LV_SOURCE_BLOCK,
    ATTR_LV_SOURCE_DOC,
    ATTR_LV_SOURCE_REF,
    PROGRESSIVE_POSITION_STORAGE_KEY,
    PROGRESSIVE_QUEUE_STORAGE_KEY,
    PROGRESSIVE_SOURCE_WEIGHT,
    computeProgressiveWeight,
    confirmProgressiveExtract,
    dismissProgressiveExtract,
    emptyProgressiveQueue,
    findProgressiveExtract,
    ingestProgressiveExtract,
    markProgressivePromoted,
    normalizeProgressiveQueue,
    progressiveFsrsLeaks,
    progressiveQueueStats,
    promoteProgressiveExtract,
    rankProgressiveQueue,
    restoreProgressiveExtract,
    setProgressiveDemoted,
    setProgressivePinned,
    setProgressivePriority,
    shouldBypassFsrs,
} from "@/core/incremental-learning";
import {
    addInboxItem,
    collectInboxProgressiveSeeds,
    emptyInbox,
    inboxItemToProgressiveSeed,
    setInboxStatus,
} from "@/core/inbox";

const T0 = 1_800_000_000_000; // 固定基准时间，避免测试受真实时钟影响
const DAY = 86_400_000;

function seed(overrides: Partial<Parameters<typeof ingestProgressiveExtract>[1]> & { content: string }) {
    return { source: "manual" as const, ...overrides };
}

describe("WO-09 渐进阅读队列：与 3.9 FSRS 物理隔离", () => {
    it("粗摘录入队只落独立数据键，0 排期字段、0 V2 source、0 到期数", () => {
        const queue = emptyProgressiveQueue();
        const result = ingestProgressiveExtract(queue, seed({
            content: "粗摘录：量子纠缠是几个粒子相互作用后形成整体性质。",
            source: "glean",
            sourceBlockId: "20261027101500-abcdef1",
            sourceDocId: "20261027100000-root123",
            sourceTitle: "量子物理学导论",
            requestId: "glean-req-1",
        }), T0);

        expect(result.accepted).toBe(true);
        expect(result.receipt).toMatchObject({ ok: true, kind: "extract", enrolled: false, fsrsWrites: 0, duplicate: false });
        expect(queue.extracts).toHaveLength(1);

        // 队列文件与断点文件是和 FSRS 无关的独立键
        expect(PROGRESSIVE_QUEUE_STORAGE_KEY).not.toBe("inbox.json");
        expect(PROGRESSIVE_POSITION_STORAGE_KEY).not.toBe(PROGRESSIVE_QUEUE_STORAGE_KEY);
        for (const key of [PROGRESSIVE_QUEUE_STORAGE_KEY, PROGRESSIVE_POSITION_STORAGE_KEY]) {
            expect(key).not.toMatch(/revlog|intake|review-log|flashcard-v2/i);
        }

        // 队列数据里不允许出现任何 FSRS/V2 排期语义的字段
        const serialized = JSON.stringify(queue);
        for (const forbidden of ["custom-riff-", "custom-v2-", "stability", "difficulty", "lapses", "reviewLog"]) {
            expect(serialized).not.toContain(forbidden);
        }
        expect(progressiveFsrsLeaks(queue.extracts[0] as unknown as Record<string, string>)).toEqual([]);

        // 队列里的摘录按既有规约仍然绕过 FSRS，且不产生到期
        expect(shouldBypassFsrs({ [ATTR_LV_CARD_TYPE]: "extract" })).toBe(true);
        expect(progressiveQueueStats(queue, T0)).toEqual({ rough: 1, confirmed: 0, dueNow: 1, pinned: 0 });
    });

    it("空内容不入队并给出可读回执", () => {
        const queue = emptyProgressiveQueue();
        const result = ingestProgressiveExtract(queue, seed({ content: "   " }), T0);
        expect(result.accepted).toBe(false);
        expect(result.receipt.ok).toBe(false);
        expect(result.receipt.code).toBe("empty");
        expect(queue.extracts).toHaveLength(0);
    });
});

describe("WO-09 优先级权重：到期 + 手动优先级 + 来源权重，排序可复现", () => {
    it("同一输入多次排序结果完全一致（含并列权重）", () => {
        const queue = emptyProgressiveQueue();
        ingestProgressiveExtract(queue, seed({ content: "A", source: "inbox", sourceBlockId: "b1", dueAt: T0 - 3 * DAY }), T0);
        ingestProgressiveExtract(queue, seed({ content: "B", source: "inbox", sourceBlockId: "b2", dueAt: T0 }), T0);
        ingestProgressiveExtract(queue, seed({ content: "C", source: "inbox", sourceBlockId: "b3", dueAt: T0 }), T0);
        ingestProgressiveExtract(queue, seed({ content: "D", source: "document-review", sourceBlockId: "b4", dueAt: T0 }), T0);

        const first = rankProgressiveQueue(queue.extracts, T0).map(entry => entry.extract.content);
        const second = rankProgressiveQueue([...queue.extracts].reverse(), T0).map(entry => entry.extract.content);
        const third = rankProgressiveQueue(queue.extracts, T0).map(entry => entry.extract.content);

        // 过期 3 天的 A 最优先；同权重按 createdAt 升序、再按 id 升序，与输入顺序无关
        expect(first).toEqual(third);
        expect(first).toEqual(second);
        expect(first[0]).toBe("A");
        // 文档温故来源权重更高，排在并列的收件箱来源之前
        expect(first[1]).toBe("D");
        const ranked = rankProgressiveQueue(queue.extracts, T0);
        const byId = new Map(ranked.map(entry => [entry.extract.content, entry.extract.id]));
        const tail = first.slice(2).map(content => String(byId.get(content)));
        expect(tail).toEqual([...tail].sort((left, right) => (left < right ? -1 : 1)));
    });

    it("权重对三个因子单调，且置顶/降权压过其余因子", () => {
        const queue = emptyProgressiveQueue();
        const plain = ingestProgressiveExtract(queue, seed({ content: "普通", source: "inbox", dueAt: T0 }), T0).extract!;
        const old = ingestProgressiveExtract(queue, seed({ content: "很久以前", source: "inbox", dueAt: T0 - 5 * DAY }), T0).extract!;
        const important = ingestProgressiveExtract(queue, seed({ content: "重要", source: "inbox", dueAt: T0, manualPriority: 3 }), T0).extract!;
        const heavierSource = ingestProgressiveExtract(queue, seed({ content: "拾遗来源", source: "glean", dueAt: T0 }), T0).extract!;

        expect(computeProgressiveWeight(old, T0)).toBeGreaterThan(computeProgressiveWeight(plain, T0));
        expect(computeProgressiveWeight(important, T0)).toBeGreaterThan(computeProgressiveWeight(plain, T0));
        expect(computeProgressiveWeight(heavierSource, T0)).toBeGreaterThan(computeProgressiveWeight(plain, T0));
        expect(computeProgressiveWeight(plain, T0)).toBeCloseTo(
            PROGRESSIVE_SOURCE_WEIGHT.inbox * 5, 5,
        );

        expect(setProgressivePinned(queue, plain.id, true, T0)).toBe(true);
        expect(computeProgressiveWeight(findProgressiveExtract(queue, plain.id)!, T0)).toBeGreaterThan(
            computeProgressiveWeight(important, T0),
        );

        expect(setProgressiveDemoted(queue, plain.id, true, T0)).toBe(true);
        const demoted = findProgressiveExtract(queue, plain.id)!;
        expect(demoted.pinned).toBe(false); // 降权与置顶互斥，不会叠加成 0
        expect(computeProgressiveWeight(demoted, T0)).toBeLessThan(computeProgressiveWeight(important, T0));
    });

    it("手动优先级被夹在 -5 ~ 5，非法值不破坏排序", () => {
        const queue = emptyProgressiveQueue();
        const item = ingestProgressiveExtract(queue, seed({ content: "越界优先级", manualPriority: 99 }), T0).extract!;
        expect(item.manualPriority).toBe(5);
        expect(setProgressivePriority(queue, item.id, -99, T0)).toBe(true);
        expect(findProgressiveExtract(queue, item.id)!.manualPriority).toBe(-5);
    });

    it("置顶与降权可从队列侧复现：置顶永远排最前，降权排最后", () => {
        const queue = emptyProgressiveQueue();
        const a = ingestProgressiveExtract(queue, seed({ content: "置顶项", dueAt: T0 - 30 * DAY }), T0).extract!;
        const b = ingestProgressiveExtract(queue, seed({ content: "降权项", dueAt: T0 - 30 * DAY }), T0).extract!;
        const c = ingestProgressiveExtract(queue, seed({ content: "普通项", dueAt: T0 - 2 * DAY }), T0).extract!;

        setProgressiveDemoted(queue, a.id, true, T0);
        setProgressivePinned(queue, b.id, true, T0);

        const order = rankProgressiveQueue(queue.extracts, T0).map(entry => entry.extract.content);
        expect(order[0]).toBe("降权项");
        expect(order[order.length - 1]).toBe("置顶项");
        expect(order).toContain("普通项");
        expect(c.id).toBeTruthy();
    });
});

describe("WO-09 拾遗回执与幂等", () => {
    it("同一 requestId 重复投递只入队一次，回执标记 duplicate", () => {
        const queue = emptyProgressiveQueue();
        const payload = seed({
            content: "拾遗高亮：费曼学习法的四步。",
            source: "glean",
            requestId: "glean-42",
            sourceBlockId: "block-42",
        });

        const first = ingestProgressiveExtract(queue, payload, T0);
        const second = ingestProgressiveExtract(queue, payload, T0 + 5000);

        expect(first.accepted).toBe(true);
        expect(first.receipt.duplicate).toBe(false);
        expect(second.accepted).toBe(false);
        expect(second.receipt).toMatchObject({ ok: true, duplicate: true, fsrsWrites: 0, queueId: first.extract!.id });
        expect(queue.extracts).toHaveLength(1);
    });

    it("同一 requestId 携带不同内容时拒绝覆盖（request-conflict）", () => {
        const queue = emptyProgressiveQueue();
        ingestProgressiveExtract(queue, seed({ content: "原文", requestId: "req-conflict" }), T0);
        const conflicting = ingestProgressiveExtract(queue, seed({ content: "被改写的内容", requestId: "req-conflict" }), T0 + 1000);

        expect(conflicting.accepted).toBe(false);
        expect(conflicting.receipt.ok).toBe(false);
        expect(conflicting.receipt.code).toBe("request-conflict");
        expect(queue.extracts).toHaveLength(1);
        expect(queue.extracts[0].content).toBe("原文");
    });

    it("无 requestId 时按「来源 + 块 + 内容」指纹合并重复摘录", () => {
        const queue = emptyProgressiveQueue();
        const payload = seed({ content: "同一段选区", source: "document-review", sourceBlockId: "block-7" });
        const first = ingestProgressiveExtract(queue, payload, T0);
        const again = ingestProgressiveExtract(queue, payload, T0 + 10);

        expect(first.accepted).toBe(true);
        expect(again.accepted).toBe(false);
        expect(again.receipt.duplicate).toBe(true);
        expect(queue.extracts).toHaveLength(1);
    });
});

describe("WO-09 人工闸门：确认/精炼后才允许转入 3.9 FSRS", () => {
    it("未确认时拒绝转入，确认后仍不会自动转卡", () => {
        const queue = emptyProgressiveQueue();
        const extract = ingestProgressiveExtract(queue, seed({
            content: "粗糙摘录",
            source: "document-review",
            sourceBlockId: "block-9",
            sourceTitle: "操作系统导论",
        }), T0).extract!;

        const denied = promoteProgressiveExtract(extract, { confirmedByUser: false });
        expect(denied.ok).toBe(false);
        if (!denied.ok) expect(denied.code).toBe("not-confirmed");

        expect(confirmProgressiveExtract(queue, extract.id, T0 + 1)).toBe(true);
        expect(findProgressiveExtract(queue, extract.id)!.status).toBe("confirmed");
        expect(queue.extracts[0].promotedCardId).toBeUndefined();
        expect(queue.extracts[0].status).not.toBe("promoted");
    });

    it("确认 + AI 精炼后生成标准原子卡契约并保留来源引用", () => {
        const queue = emptyProgressiveQueue();
        const extract = ingestProgressiveExtract(queue, seed({
            content: "粗糙摘录：进程与线程的区别。",
            source: "inbox",
            sourceBlockId: "20261211000000-abc1234",
            sourceDocId: "20261211000000-doc0001",
            sourceTitle: "操作系统 \u0022第 3 章\u0022",
        }), T0).extract!;
        confirmProgressiveExtract(queue, extract.id, T0 + 1);

        const promoted = promoteProgressiveExtract(findProgressiveExtract(queue, extract.id), {
            confirmedByUser: true,
            refinedContent: "进程是资源分配单位，线程是调度单位。",
        });
        expect(promoted.ok).toBe(true);
        if (!promoted.ok) return;

        const { plan } = promoted;
        expect(plan.markdown).toContain("进程是资源分配单位，线程是调度单位。");
        expect(plan.markdown).toContain("> 来源：(( 20261211000000-abc1234 ");
        expect(plan.sourceRef).toMatch(/^\(\( 20261211000000-abc1234 ".*" \)\)$/);
        // 卡型不硬编码：由正文结构（挖空/问答）与 V2 管线决定，这里只带血缘标记
        expect(plan.attrs[ATTR_LV_CARD_TYPE]).toBeUndefined();
        expect(plan.attrs[ATTR_LV_DISMISSED]).toBe("false");
        expect(plan.attrs[ATTR_LV_PROGRESSIVE_STATE]).toBe("promoted");
        expect(plan.attrs[ATTR_LV_SOURCE_BLOCK]).toBe("20261211000000-abc1234");
        expect(plan.attrs[ATTR_LV_SOURCE_DOC]).toBe("20261211000000-doc0001");
        expect(plan.attrs[ATTR_LV_SOURCE_REF]).toContain("20261211000000-abc1234");

        // 生成的卡只有入组契约，排期交给内核；不能让队列顺手写 FSRS 字段
        expect(progressiveFsrsLeaks(plan.attrs)).toEqual([]);
        expect(JSON.stringify(plan.attrs)).not.toMatch(/due|stability|difficulty|reps|lapses/i);

        // 回写转卡后退出轮转，重复转入被拒绝
        expect(markProgressivePromoted(queue, extract.id, "20261211000000-newcard", T0 + 2)).toBe(true);
        expect(rankProgressiveQueue(queue.extracts, T0 + 3)).toEqual([]);
        const again = promoteProgressiveExtract(findProgressiveExtract(queue, extract.id), { confirmedByUser: true });
        expect(again.ok).toBe(false);
        if (!again.ok) expect(again.code).toBe("already-promoted");
    });

    it("移出/恢复不影响已转卡条目", () => {
        const queue = emptyProgressiveQueue();
        const extract = ingestProgressiveExtract(queue, seed({ content: "临时条" }), T0).extract!;
        expect(dismissProgressiveExtract(queue, extract.id, T0 + 1)).toBe(true);
        expect(rankProgressiveQueue(queue.extracts, T0 + 2)).toEqual([]);
        expect(restoreProgressiveExtract(queue, extract.id, T0 + 3)).toBe(true);
        expect(rankProgressiveQueue(queue.extracts, T0 + 4)).toHaveLength(1);

        markProgressivePromoted(queue, extract.id, "card-1", T0 + 5);
        expect(dismissProgressiveExtract(queue, extract.id, T0 + 6)).toBe(false);
    });
});

describe("WO-09 队列数据自愈与收件箱联动", () => {
    it("normalizeProgressiveQueue 丢弃损坏条目、去重、夹紧越界值", () => {
        const normalized = normalizeProgressiveQueue({
            version: 1,
            extracts: [
                { id: "keep", content: "保留", status: "rough", manualPriority: 42, source: "glean", sourceWeight: 9, createdAt: 1 },
                { id: "keep", content: "重复 id", status: "rough", createdAt: 2 },
                { id: "empty", content: "   " },
                { id: "bad-status", content: "坏状态回退 rough", status: "weird", createdAt: 3 },
                null,
                "字符串条目",
            ],
        });

        expect(normalized.extracts.map(item => item.id)).toEqual(["keep", "bad-status"]);
        expect(normalized.extracts[0].manualPriority).toBe(5);
        expect(normalized.extracts[0].sourceWeight).toBe(3);
        expect(normalized.extracts[1].status).toBe("rough");
        expect(normalized.extracts[1].source).toBe("manual");
    });

    it("收件箱材料转队列种子：幂等键稳定、状态不变、0 排期", () => {
        const inbox = emptyInbox();
        addInboxItem(inbox, "block-a", T0);
        addInboxItem(inbox, "block-b", T0);
        setInboxStatus(inbox, "block-b", "staged", T0);
        setInboxStatus(inbox, "block-a", "dismissed", T0);

        const seedA = inboxItemToProgressiveSeed(inbox.items[0], { content: "材料 A 正文" });
        const seedB = inboxItemToProgressiveSeed(inbox.items[1], { content: "材料 B 正文", title: "B", docId: "doc-b" });
        expect(seedA.requestId).toBe("inbox:block-a");
        expect(seedB.sourceBlockId).toBe("block-b");
        expect(seedB.sourceDocId).toBe("doc-b");
        expect(seedB.source).toBe("inbox");

        // 已淘汰材料永不入队；没有正文的材料宁可不入队
        const seeds = collectInboxProgressiveSeeds(inbox, {
            "block-a": { content: "材料 A 正文" },
            "block-b": { content: "材料 B 正文" },
            nonexistent: { content: "幽灵材料" },
        });
        expect(seeds.map(item => item.sourceBlockId)).toEqual(["block-b"]);

        const queue = emptyProgressiveQueue();
        const first = ingestProgressiveExtract(queue, seedB, T0);
        const again = ingestProgressiveExtract(queue, seedB, T0 + 1);
        expect(first.accepted).toBe(true);
        expect(again.receipt.duplicate).toBe(true);
        // 入队不改变收件箱状态，也不产生排期
        expect(inbox.items.find(item => item.blockID === "block-b")!.status).toBe("staged");
        expect(progressiveFsrsLeaks(queue.extracts[0] as unknown as Record<string, string>)).toEqual([]);
    });
});
