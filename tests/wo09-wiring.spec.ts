import { afterEach, describe, expect, it, vi } from "vitest";
import {
    ALL_STORE_KEYS,
    PROGRESSIVE_QUEUE_DATA,
    READING_POSITIONS_DATA,
} from "@/bootstrap/storage-keys";
import {
    createProgressiveReadingStore,
    findProgressiveExtract,
    hasReadingPositionBridge,
    installReadingPositionBridge,
    rankProgressiveQueue,
    readReadingPosition,
    setProgressivePinned,
    writeReadingPosition,
    type ProgressiveQueueData,
    type ReadingPositionData,
} from "@/core/incremental-learning";
import { createProgressiveChannel, hydrateProgressiveReading } from "@/bootstrap/host-delegates";
import { ingestProgressiveExtract, dismissProgressiveExtract } from "@/core/incremental-learning";

const T0 = 1_800_000_000_000;

/** 模拟插件存储：两个独立 JSON 槽位，读写都做深拷贝，等价于真实落盘 */
function createFakeHostStorage() {
    const disk: Record<string, unknown> = {};
    return {
        disk,
        load: async (key: string) => (key in disk ? JSON.parse(JSON.stringify(disk[key])) : null),
        save: async (key: string, value: unknown) => {
            disk[key] = JSON.parse(JSON.stringify(value));
        },
    };
}

function makeStore(storage: ReturnType<typeof createFakeHostStorage>, overrides: Record<string, any> = {}) {
    return createProgressiveReadingStore({
        loadQueue: () => storage.load(PROGRESSIVE_QUEUE_DATA),
        loadPositions: () => storage.load(READING_POSITIONS_DATA),
        saveQueue: (data) => storage.save(PROGRESSIVE_QUEUE_DATA, data),
        savePositions: (data) => storage.save(READING_POSITIONS_DATA, data),
        now: () => T0,
        ...overrides,
    });
}

function seedQueue(queue: ProgressiveQueueData) {
    ingestProgressiveExtract(queue, {
        content: "粗摘录：渐进阅读要分两遍读，先粗后精。",
        source: "glean",
        sourceBlockId: "20261211000000-aaa1111",
        sourceTitle: "渐进阅读法",
        requestId: "glean-e2e-1",
    }, T0);
    ingestProgressiveExtract(queue, {
        content: "第二条：答案用 ==两遍读法== 标出后才能转卡。",
        source: "inbox",
        sourceBlockId: "20261211000000-bbb2222",
        requestId: "inbox-e2e-2",
    }, T0 + 1);
}

afterEach(() => {
    installReadingPositionBridge({ get: () => null, save: () => {} })();
});

describe("WO-09 接线：独立存储槽 + 乐观回滚 + 重载恢复", () => {
    it("两个渐进阅读槽位已登记进插件存储键清单（与 FSRS 槽位无关）", () => {
        expect(ALL_STORE_KEYS).toContain(PROGRESSIVE_QUEUE_DATA);
        expect(ALL_STORE_KEYS).toContain(READING_POSITIONS_DATA);
        expect(PROGRESSIVE_QUEUE_DATA).not.toBe("revlog.json");
        expect(READING_POSITIONS_DATA).not.toBe(PROGRESSIVE_QUEUE_DATA);
    });

    it("宿主注入 → 队列增删 → 重新加载后队列与断点都恢复", async () => {
        const storage = createFakeHostStorage();

        // ① 宿主启动：注入（空队列）
        const first = makeStore(storage);
        await first.ensureLoaded();
        expect(first.ready()).toBe(true);

        // ② 队列增删：入队两条、置顶一条、移出一条
        first.mutateQueueSync((queue) => {
            seedQueue(queue);
            return true;
        });
        const secondId = first.queue().extracts[1].id;
        first.mutateQueueSync((queue) => setProgressivePinned(queue, first.queue().extracts[0].id, true));
        first.mutateQueueSync((queue) => dismissProgressiveExtract(queue, secondId));
        await first.flushPositions();

        // ③ 阅读断点
        first.savePosition({ docId: "20261211000000-doc0001", scrollRatio: 0.625 });
        await first.flushPositions();

        // ④ 模拟重启：新 store 从同一份存储重载
        const reloaded = makeStore(storage);
        await reloaded.ensureLoaded();

        const queue = reloaded.queue();
        expect(queue.extracts).toHaveLength(2);
        expect(rankProgressiveQueue(queue.extracts, T0).map(entry => entry.extract.id)).toEqual([
            queue.extracts[0].id,
        ]);
        expect(findProgressiveExtract(queue, secondId)!.status).toBe("dismissed");
        expect(findProgressiveExtract(queue, queue.extracts[0].id)!.pinned).toBe(true);

        const position = reloaded.readPosition("20261211000000-doc0001");
        expect(position).toMatchObject({ kind: "scroll", scrollRatio: 0.625 });
        // 未写过的文档保持空断点（不因重载凭空产生）
        expect(reloaded.readPosition("20261211000000-doc0002")).toBeNull();
    });

    it("落盘失败时队列回滚到变更前，且不会污染重载结果", async () => {
        const storage = createFakeHostStorage();
        let failNext = false;
        const store = makeStore(storage, {
            saveQueue: async (data: ProgressiveQueueData) => {
                if (failNext) throw new Error("模拟写盘失败");
                await storage.save(PROGRESSIVE_QUEUE_DATA, data);
            },
        });
        await store.ensureLoaded();
        store.mutateQueueSync((queue) => {
            seedQueue(queue);
            return true;
        });
        await store.flushPositions();
        const before = store.queue().extracts.length;
        expect(before).toBe(2);

        failNext = true;
        store.mutateQueueSync((queue) => {
            ingestProgressiveExtract(queue, { content: "第三条（写盘会失败）", requestId: "will-fail" }, T0 + 5);
            return true;
        });
        await store.flushQueue();
        // 写盘失败：内存回滚到变更前，队列长度保持不变
        expect(store.queue().extracts).toHaveLength(2);

        failNext = false;
        const reloaded = makeStore(storage);
        await reloaded.ensureLoaded();
        expect(reloaded.queue().extracts).toHaveLength(2);
    });

    it("断点写失败只回滚该文档，不牵连其它文档与队列", async () => {
        const storage = createFakeHostStorage();
        let failNext = false;
        const store = makeStore(storage, {
            savePositions: async (data: ReadingPositionData) => {
                if (failNext) throw new Error("模拟断点写盘失败");
                await storage.save(READING_POSITIONS_DATA, data);
            },
        });
        await store.ensureLoaded();
        store.savePosition({ docId: "doc-ok", scrollRatio: 0.4 });
        await store.flushPositions();
        expect(store.readPosition("doc-ok")!.scrollRatio).toBe(0.4);

        failNext = true;
        store.savePosition({ docId: "doc-fail", scrollRatio: 0.9 });
        await store.flushPositions();
        expect(store.readPosition("doc-fail")).toBeNull();
        expect(store.readPosition("doc-ok")!.scrollRatio).toBe(0.4);
    });

    it("跨分片断点桥：未安装时空读空写，安装后复习页读写同一份数据", async () => {
        expect(hasReadingPositionBridge()).toBe(false);
        expect(readReadingPosition("doc-bridge")).toBeNull();
        expect(() => writeReadingPosition({ docId: "doc-bridge", scrollRatio: 0.5 })).not.toThrow();

        const storage = createFakeHostStorage();
        const store = makeStore(storage);
        await store.ensureLoaded();
        installReadingPositionBridge({
            get: (docId) => store.readPosition(docId),
            save: (input) => store.savePosition(input),
        });

        expect(hasReadingPositionBridge()).toBe(true);
        writeReadingPosition({ docId: "doc-bridge", kind: "pdf", page: 6, totalPages: 20, scrollRatio: 0 });
        expect(readReadingPosition("doc-bridge")).toMatchObject({ kind: "pdf", page: 6, totalPages: 20 });
        await store.flushPositions();
    });

    it("hydrateProgressiveReading 用已加载槽位灌入 store 并安装桥；通道读得到、改得动", async () => {
        const storage = createFakeHostStorage();
        const diskQueue = { version: 1, extracts: [] } as ProgressiveQueueData;
        seedQueue(diskQueue);
        await storage.save(PROGRESSIVE_QUEUE_DATA, diskQueue);
        await storage.save(READING_POSITIONS_DATA, {
            version: 1,
            positions: {
                "20261211000000-doc0001": { docId: "20261211000000-doc0001", kind: "scroll", scrollRatio: 0.3, updatedAt: T0 },
            },
        });

        const saved: Record<string, unknown> = {};
        const fakePlugin = {
            name: "siyuan-lv-cards",
            tier2Ready: true,
            storageCoordinator: {
                save: async (key: string, value: unknown) => {
                    saved[key] = JSON.parse(JSON.stringify(value));
                },
            },
        } as any;

        hydrateProgressiveReading(fakePlugin, {
            [PROGRESSIVE_QUEUE_DATA]: await storage.load(PROGRESSIVE_QUEUE_DATA),
            [READING_POSITIONS_DATA]: await storage.load(READING_POSITIONS_DATA),
        });

        // 桥已安装：复习页无需知道 plugin 就能续读
        expect(hasReadingPositionBridge()).toBe(true);
        expect(readReadingPosition("20261211000000-doc0001")).toMatchObject({ scrollRatio: 0.3 });

        const channel = createProgressiveChannel(fakePlugin);
        expect(channel.get().extracts).toHaveLength(2);
        const targetId = channel.get().extracts[0].id;
        const afterPin = channel.setPinned(targetId, true);
        expect(findProgressiveExtract(afterPin, targetId)!.pinned).toBe(true);
        // 适配器是同步返回、后台落盘（与收件箱 mutateInbox 一致）
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(saved[PROGRESSIVE_QUEUE_DATA]).toBeTruthy();

        // 未确认的条目禁止转入
        await expect(channel.promote(targetId)).resolves.toMatchObject({ ok: false });
    });

    it("生态既有事件桥喂队列：画布「摘录选中」与拾遗高亮都能入队，且 requestId 幂等", async () => {
        const storage = createFakeHostStorage();
        const fakePlugin = {
            name: "siyuan-lv-cards",
            tier2Ready: true,
            storageCoordinator: { save: async () => {} },
        } as any;

        hydrateProgressiveReading(fakePlugin, {
            [PROGRESSIVE_QUEUE_DATA]: null,
            [READING_POSITIONS_DATA]: null,
        });
        const channel = createProgressiveChannel(fakePlugin);
        expect(channel.get().extracts).toHaveLength(0);

        // ① 文档温故画布的「摘录选中」：requestId 以 read: 前缀标记，来源记为文档温故
        window.dispatchEvent(new CustomEvent("lv-cards:incremental-extract", {
            detail: {
                text: "画布摘录：渐进阅读先粗后精。",
                sourceBlockId: "20261211000000-ccc3333",
                sourceDocId: "20261211000000-doc0001",
                sourceTitle: "操作系统导论",
                requestId: "read:20261211000000-doc0001:15:1",
            },
        }));
        expect(channel.get().extracts).toHaveLength(1);
        expect(channel.get().extracts[0]).toMatchObject({
            source: "document-review",
            sourceBlockId: "20261211000000-ccc3333",
            sourceDocId: "20261211000000-doc0001",
        });

        // ② 同一 requestId 重复投递：幂等，不产生第二条
        window.dispatchEvent(new CustomEvent("lv-cards:incremental-extract", {
            detail: {
                text: "画布摘录：渐进阅读先粗后精。",
                sourceBlockId: "20261211000000-ccc3333",
                sourceDocId: "20261211000000-doc0001",
                requestId: "read:20261211000000-doc0001:15:1",
            },
        }));
        expect(channel.get().extracts).toHaveLength(1);

        // ③ 拾遗高亮（无 requestId）：按内容指纹合并，来源记为 glean
        window.dispatchEvent(new CustomEvent("lv-cards:incremental-extract", {
            detail: { text: "拾遗高亮：费曼学习法四步。", sourceBlockId: "20261211000000-ddd4444" },
        }));
        window.dispatchEvent(new CustomEvent("lv-cards:incremental-extract", {
            detail: { text: "拾遗高亮：费曼学习法四步。", sourceBlockId: "20261211000000-ddd4444" },
        }));
        const extracts = channel.get().extracts;
        expect(extracts).toHaveLength(2);
        expect(extracts.find(item => item.source === "glean")).toBeTruthy();
        // 入队不动 FSRS：队列里没有任何排期字段
        expect(JSON.stringify(channel.get())).not.toMatch(/custom-riff-|stability|difficulty/);
    });
});
