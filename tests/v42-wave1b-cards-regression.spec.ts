import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import {
    MemoryRevlogShardStorage,
    RevlogShardBatchWriter,
    compactOwnRevlogShards,
    getRevlogWriteShardMonth,
    loadAndMergeRevlogWithShards,
    restoreRevlogFromBackupSnapshot,
    revlogShardKey,
    sanitizeDeviceId,
} from "../src/core/revlog-shards";
import { buildStarredAttrs, ATTR_LV_STARRED } from "../src/core/block-attributes";
import { defaultSettings, extractLegacyStarredCards, normalizeSettings, stripSecretsForStorage } from "../src/core/settings";
import { createExternalCardIntake } from "../src/core/external-card-intake";
import { resolveReviewKeyAction } from "../src/core/review-shortcuts";
import { buildCreationMaskPreview } from "../src/core/card-face";
import LvCardsPlugin from "../src/index";
import * as siyuanApi from "../src/api/siyuan";
import ReviewRatingBar from "../src/ui/review/ReviewRatingBar.svelte";
import ReviewToolbar from "../src/ui/review/ReviewToolbar.svelte";
import QuestionAttrDialog from "../src/ui/question-attr-dialog.svelte";
import QuickCard from "../src/ui/quick-card.svelte";

const ROOT = path.resolve(import.meta.dirname, "..");

describe("v4.2 Wave 1B · 小驴闪卡分片、数据净化、零拷贝与体验回归", () => {
    afterEach(() => {
        cleanup();
        vi.useRealTimers();
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    it("1. revlog 写月分片：2s/10条合并 flush + 关键操作即时 flush + 严格按写入月分片", async () => {
        vi.useFakeTimers();
        const storage = new MemoryRevlogShardStorage();
        const writer = new RevlogShardBatchWriter(storage, "dev-mac", {
            flushDelayMs: 2000,
            flushLimit: 10,
            now: () => Date.UTC(2026, 11, 2, 10, 0, 0),
        });

        for (let i = 1; i <= 9; i++) {
            writer.enqueueAppend({
                ts: Date.UTC(2026, 10, 15, 8, 0, i),
                cardID: `c-${i}`,
                deckID: "d-1",
                blockID: `b-${i}`,
                rating: 3,
                source: "plugin",
            }, { recordedAtMs: Date.UTC(2026, 11, 2, 10, 0, i) });
        }
        expect(writer.getPendingCount()).toBe(9);
        expect(await storage.listKeys("revlog-shards/")).toEqual([]);

        writer.enqueueAppend({
            ts: Date.UTC(2026, 10, 15, 8, 0, 10),
            cardID: "c-10",
            deckID: "d-1",
            blockID: "b-10",
            rating: 4,
            source: "plugin",
        }, { recordedAtMs: Date.UTC(2026, 11, 2, 10, 0, 10) });
        await vi.advanceTimersByTimeAsync(10);

        expect(writer.getPendingCount()).toBe(0);
        const expectedKey = revlogShardKey("dev-mac", getRevlogWriteShardMonth(Date.UTC(2026, 11, 2, 10, 0, 10)));
        expect(expectedKey).toBe("revlog-shards/dev-mac-2026-12.json");
        const shard = (await storage.readJson(expectedKey)) as { records: unknown[] };
        expect(shard.records).toHaveLength(10);

        writer.enqueueAppend({
            ts: Date.UTC(2026, 11, 2, 11, 0, 0),
            cardID: "c-11",
            deckID: "d-1",
            blockID: "b-11",
            rating: 2,
            source: "plugin",
        }, { recordedAtMs: Date.UTC(2026, 11, 2, 11, 0, 0) });
        expect(writer.getPendingCount()).toBe(1);
        await vi.advanceTimersByTimeAsync(2050);
        const shardAfter2s = (await storage.readJson(expectedKey)) as { records: unknown[] };
        expect(shardAfter2s.records).toHaveLength(11);

        writer.enqueueAppend({
            ts: Date.UTC(2026, 11, 2, 12, 0, 0),
            cardID: "c-12",
            deckID: "d-1",
            blockID: "b-12",
            rating: 3,
            source: "plugin",
        }, { recordedAtMs: Date.UTC(2026, 11, 2, 12, 0, 0) });
        await writer.flushNow();
        const shardAfterCritical = (await storage.readJson(expectedKey)) as { records: unknown[] };
        expect(shardAfterCritical.records).toHaveLength(12);
    });

    it("2. 存量迁移 + 30天.bak(SHA-256) + 双读去重 + 冲突副本自愈 + 只压缩本设备分片 + 对账单", async () => {
        const storage = new MemoryRevlogShardStorage();
        const now = Date.UTC(2026, 11, 2, 10, 0, 0);

        await storage.writeJson("revlog.pre-shard.20261001-000000.bak.json", {
            schema: "revlog-bak-v1",
            createdAt: now - 35 * 86_400_000,
            expiresAt: now - 5 * 86_400_000,
            sha256: "old",
            data: { version: 1, entries: [], days: {} },
        });

        const legacyRevlog = {
            version: 1 as const,
            entries: [
                { ts: Date.UTC(2026, 10, 1, 9, 0, 0), cardID: "c-old-1", deckID: "d1", blockID: "b1", rating: 3, source: "plugin" as const },
                { ts: Date.UTC(2026, 10, 2, 9, 0, 0), cardID: "c-old-2", deckID: "d1", blockID: "b2", rating: 1, source: "native" as const },
            ],
            days: {},
            knownCards: ["c-old-1", "c-old-2"],
        };
        await storage.writeJson("revlog.json", legacyRevlog);

        await storage.writeJson("revlog-shards/dev-win-2026-12.json", {
            v: 1,
            deviceId: "dev-win",
            month: "2026-12",
            records: [
                {
                    v: 1,
                    eventId: "win-e1",
                    deviceId: "dev-win",
                    seq: 1,
                    op: "append",
                    recordedAt: "2026-12-01T08:00:00.000Z",
                    entry: { ts: Date.UTC(2026, 11, 1, 8, 0, 0), cardID: "c-win-1", deckID: "d1", blockID: "b3", rating: 4, source: "plugin" },
                },
            ],
        });
        await storage.writeJson("revlog-shards/dev-win-2026-12 (sync-conflict-20261202).json", {
            v: 1,
            deviceId: "dev-win",
            month: "2026-12",
            records: [
                {
                    v: 1,
                    eventId: "win-conflict-1",
                    deviceId: "dev-win",
                    seq: 2,
                    op: "append",
                    recordedAt: "2026-12-02T08:00:00.000Z",
                    entry: { ts: Date.UTC(2026, 11, 2, 8, 0, 0), cardID: "c-conflict-1", deckID: "d1", blockID: "b4", rating: 3, source: "plugin" },
                },
            ],
        });

        const merged = await loadAndMergeRevlogWithShards({
            storage,
            deviceId: "dev-mac",
            now,
            migrateLegacy: true,
        });

        expect(merged.report.originalCount).toBe(2);
        expect(merged.report.migratedCount).toBe(2);
        expect(merged.report.conflictCount).toBe(1);
        expect(merged.report.shardTotalCount).toBe(4);
        expect(merged.report.reconciled).toBe(true);
        expect(merged.report.rollbackAnchor).not.toBeNull();
        expect(merged.report.rollbackAnchor!.sha256).toHaveLength(64);
        expect(merged.revlog.entries.map((e) => e.cardID)).toEqual(["c-old-1", "c-old-2", "c-win-1", "c-conflict-1"]);

        expect(await storage.readJson("revlog.pre-shard.20261001-000000.bak.json")).toBeNull();
        const restored = await restoreRevlogFromBackupSnapshot(storage, merged.report.rollbackAnchor!.bakKey);
        expect(restored.entries).toHaveLength(2);
        expect(await storage.readJson("revlog-shards/dev-win-2026-12 (sync-conflict-20261202).json")).toBeNull();

        const writer = new RevlogShardBatchWriter(storage, "dev-mac", { now: () => now });
        const eid = writer.enqueueAppend({ ts: now, cardID: "c-undo", deckID: "d1", blockID: "b5", rating: 3, source: "plugin" });
        writer.enqueueRollback("c-undo", { targetEventId: eid });
        await writer.flushNow();

        const winBefore = await storage.readJson("revlog-shards/dev-win-2026-12.json");
        const compactRes = await compactOwnRevlogShards(storage, "dev-mac");
        expect(compactRes.removedRecords).toBe(2);
        expect(compactRes.compactedKeys.every((k) => k.startsWith("revlog-shards/dev-mac-"))).toBe(true);
        expect(await storage.readJson("revlog-shards/dev-win-2026-12.json")).toEqual(winBefore);
    });

    it("2b. [负向回归] 冲突副本先写后删：目标分片写失败或损坏 JSON 时严格 Fail-Closed 保留冲突副本", async () => {
        const storage = new MemoryRevlogShardStorage();
        const now = Date.UTC(2026, 11, 2, 10, 0, 0);
        const validConflictKey = "revlog-shards/dev-win-2026-12 (sync-conflict-valid).json";
        const emptyConflictKey = "revlog-shards/dev-win-2026-12 (sync-conflict-empty).json";
        const corruptConflictKey = "revlog-shards/dev-win-2026-12 (sync-conflict-corrupt).json";

        await storage.writeJson(validConflictKey, {
            v: 1,
            deviceId: "dev-win",
            month: "2026-12",
            records: [
                {
                    v: 1,
                    eventId: "cf-valid-1",
                    deviceId: "dev-win",
                    seq: 1,
                    op: "append",
                    recordedAt: "2026-12-02T08:00:00.000Z",
                    entry: { ts: now, cardID: "c-cf", deckID: "d1", blockID: "b1", rating: 3, source: "plugin" },
                },
            ],
        });
        await storage.writeJson(emptyConflictKey, { v: 1, records: [] });
        await storage.writeJson(corruptConflictKey, "NOT_VALID_SHARD");

        const origRead = storage.readJson.bind(storage);
        const origWrite = storage.writeJson.bind(storage);
        const failingStorage = {
            listKeys: (p?: string) => storage.listKeys(p),
            readJson: async (k: string) => {
                if (k === corruptConflictKey) throw new SyntaxError("Unexpected token");
                return origRead(k);
            },
            writeJson: async (k: string, v: unknown) => {
                if (k.startsWith("revlog-shards/dev-mac-")) {
                    throw new Error("disk write failed before delete");
                }
                return origWrite(k, v);
            },
            removeKey: (k: string) => storage.removeKey(k),
        };

        // 1) 目标分片写失败时整体抛错，合法冲突副本与损坏副本均完好保留不被删除
        await expect(loadAndMergeRevlogWithShards({
            storage: failingStorage,
            deviceId: "dev-mac",
            now,
        })).rejects.toThrow("disk write failed before delete");
        expect(await storage.readJson(validConflictKey)).not.toBeNull();
        expect(await storage.readJson(emptyConflictKey)).not.toBeNull();
        expect(await storage.readJson(corruptConflictKey)).not.toBeNull();

        // 2) 恢复写能力后：合法冲突副本写盘核验后删除；损坏 JSON 与空副本依然 Fail-Closed 保留
        const recoveringStorage = {
            listKeys: (p?: string) => storage.listKeys(p),
            readJson: async (k: string) => {
                if (k === corruptConflictKey) throw new SyntaxError("Unexpected token");
                return origRead(k);
            },
            writeJson: origWrite,
            removeKey: (k: string) => storage.removeKey(k),
        };
        const res = await loadAndMergeRevlogWithShards({
            storage: recoveringStorage,
            deviceId: "dev-mac",
            now,
        });
        expect(res.report.conflictCount).toBe(1);
        expect(await storage.readJson(validConflictKey)).toBeNull();
        expect(await storage.readJson(emptyConflictKey)).not.toBeNull();
        expect(await storage.readJson(corruptConflictKey)).not.toBeNull();

        // 3) 严格不前置 trim 的单射 enc__h__ / enc__s__ deviceId 编码校验
        const enc = sanitizeDeviceId("a/b");
        expect(enc).toBe("enc__h__612f62");
        expect(sanitizeDeviceId(enc)).not.toBe(enc);
        expect(sanitizeDeviceId("a")).not.toBe(sanitizeDeviceId(" a "));
        expect(sanitizeDeviceId("")).toBe("enc__empty");
        expect(sanitizeDeviceId("")).not.toBe(sanitizeDeviceId("unknown"));
        expect(sanitizeDeviceId(" ")).not.toBe(sanitizeDeviceId(""));
        expect(new Set([
            enc,
            sanitizeDeviceId("a:b"),
            sanitizeDeviceId("a_b"),
            sanitizeDeviceId(enc),
        ]).size).toBe(4);
        expect(sanitizeDeviceId("enc__forged")).not.toBe("enc__forged");
        expect(sanitizeDeviceId("enc__empty")).not.toBe("enc__empty");
        expect(sanitizeDeviceId("x".repeat(65))).toMatch(/^enc__s__[0-9a-f]{64}$/);
        expect(sanitizeDeviceId("../evil")).not.toContain("..");
    });

    it("2c. [负向回归] flush 失败重排有限退避重试且卸载失败保留待写队列", async () => {
        vi.useFakeTimers();
        const storage = new MemoryRevlogShardStorage();
        let failWrite = true;
        const flakyStorage = {
            listKeys: (p?: string) => storage.listKeys(p),
            readJson: (k: string) => storage.readJson(k),
            writeJson: async (k: string, v: unknown) => {
                if (failWrite) throw new Error("transient io error");
                return storage.writeJson(k, v);
            },
            removeKey: (k: string) => storage.removeKey(k),
        };
        const now = Date.UTC(2026, 11, 2, 10, 0, 0);
        const writer = new RevlogShardBatchWriter(flakyStorage, "dev-mac", {
            flushDelayMs: 2000,
            flushLimit: 10,
            now: () => now,
        });
        writer.enqueueAppend({ ts: now, cardID: "c-retry", deckID: "d1", blockID: "b1", rating: 3, source: "plugin" });

        // 首次 flush 失败：放回队列并自动重排退避定时器
        await expect(writer.flushNow()).rejects.toThrow("transient io error");
        expect(writer.getPendingCount()).toBe(1);
        expect(writer.getRetryAttempts()).toBe(1);
        expect(writer.hasPending()).toBe(true);

        // 磁盘恢复后，重排定时器触发并成功落盘清空队列
        failWrite = false;
        await vi.advanceTimersByTimeAsync(2100);
        expect(writer.getPendingCount()).toBe(0);
        expect(writer.getRetryAttempts()).toBe(0);
        const shard = (await storage.readJson("revlog-shards/dev-mac-2026-12.json")) as { records: unknown[] };
        expect(shard.records).toHaveLength(1);

        // 卸载路径写失败不得静默吞错或丢队列
        failWrite = true;
        const plugin = new (LvCardsPlugin as any)({ app: {}, name: "siyuan-lv-cards", displayName: "小驴闪卡", i18n: {} });
        plugin.loadData = vi.fn().mockResolvedValue(null);
        plugin.saveData = vi.fn().mockRejectedValue(new Error("unload write blocked"));
        plugin.topbarController = { refreshDueBadge: vi.fn(), destroy: vi.fn(), getLastDue: () => 0, getElement: () => null };
        plugin.appendRevlog({ cardID: "c-unload", deckID: "d1", blockID: "b1", rating: 3, source: "plugin" });
        await expect(plugin.onunload()).rejects.toThrow("unload write blocked");
        expect(plugin.sessionService.isRevlogDirty()).toBe(true);
        expect(plugin.sessionService.hasPendingRevlogWrites()).toBe(true);
    });

    it("3. 数据净化 + 旧 starredCards 迁移失败保留未迁项 + refreshStarredCardIDsFromAttrs 全量重建", async () => {
        expect(buildStarredAttrs(true)).toEqual({ [ATTR_LV_STARRED]: "true" });
        expect(buildStarredAttrs(false)).toEqual({ [ATTR_LV_STARRED]: null });

        const def = defaultSettings();
        expect("starredCards" in def).toBe(false);

        const legacyRaw = { ...def, starredCards: ["blk-1", "blk-2"] };
        expect(extractLegacyStarredCards(legacyRaw)).toEqual(["blk-1", "blk-2"]);
        const normalized = normalizeSettings(legacyRaw);
        expect("starredCards" in normalized).toBe(false);
        const stripped = stripSecretsForStorage(legacyRaw as any);
        expect("starredCards" in stripped).toBe(false);

        // 模拟迁移部分失败：blk-1 成功、blk-2 写块属性失败 -> settings.json 必须保留 blk-2 绝不丢失
        const savedSettingsPayloads: any[] = [];
        const setAttrSpy = vi.spyOn(siyuanApi, "setBlockAttrs").mockImplementation(async (id: string) => {
            if (id === "blk-2") throw new Error("block offline");
        });
        const sqlSpy = vi.spyOn(siyuanApi, "sqlQuery").mockResolvedValue([{ id: "blk-1" }]);

        const plugin = new (LvCardsPlugin as any)({ app: {}, name: "siyuan-lv-cards", displayName: "小驴闪卡", i18n: {} });
        plugin.settings = defaultSettings();
        vi.spyOn(plugin.storageCoordinator, "save").mockImplementation(async (k: string, val: any) => {
            if (k === "settings.json") savedSettingsPayloads.push(val);
        });

        const migRes = await plugin.migrateLegacyStarredCards(["blk-1", "blk-2"]);
        expect(migRes.migrated).toEqual(["blk-1"]);
        expect(migRes.failed).toEqual(["blk-2"]);
        expect(savedSettingsPayloads[0].starredCards).toEqual(["blk-2"]);
        expect(plugin.getStarredCardIDs()).toEqual(["blk-1", "blk-2"]);

        // 外部取消 blk-1 星标后，refreshStarredCardIDsFromAttrs 按最新查询全量重建（仅保留仍待迁的 blk-2）
        sqlSpy.mockResolvedValueOnce([]);
        const refreshed = await plugin.refreshStarredCardIDsFromAttrs();
        expect(refreshed).toEqual(["blk-2"]);

        setAttrSpy.mockRestore();
        sqlSpy.mockRestore();
    });

    it("4. 跨插件零拷贝：考试推送 sourceBlockId + qid 直接原块入组挂属性，绝不复制第二份题目文档", async () => {
        let lockTail: Promise<unknown> = Promise.resolve();
        vi.stubGlobal("navigator", {
            locks: {
                request: (...args: any[]) => {
                    const task = typeof args[1] === "function" ? args[1] : args[2];
                    const next = lockTail.catch(() => undefined).then(task);
                    lockTail = next;
                    return next;
                },
            },
        });
        let createDocCount = 0;
        const attrsWritten: Array<{ id: string; attrs: Record<string, string> }> = [];
        const enrolled: Array<{ deckID: string; blockID: string }> = [];

        const intake = createExternalCardIntake({
            load: async () => null,
            save: async () => {},
            targetNotebook: async () => "nb-1",
            find: async () => null,
            create: async () => { createDocCount++; return "doc-copy"; },
            attrs: async (id, attrs) => { attrsWritten.push({ id, attrs }); },
            firstBlock: async () => "blk-copy",
            ensureDeck: async () => "deck-exam",
            enroll: async (deckID, blockID) => { enrolled.push({ deckID, blockID }); },
            inbox: async () => {},
            verifySourceBlock: async (id) => id === "20261202100000-qorigin",
        });

        const res = await intake({
            content: "原题题干",
            sourceBlockId: "20261202100000-qorigin",
            sourceDocId: "20261202100000-docorig",
            deckName: "小驴考试错题回炉",
            qid: "exam-q-88",
        }, "atomic");

        expect(res.ok).toBe(true);
        expect(res.data?.blockID).toBe("20261202100000-qorigin");
        expect(res.data?.zeroCopy).toBe(true);
        expect(createDocCount).toBe(0);
        expect(enrolled).toEqual([{ deckID: "deck-exam", blockID: "20261202100000-qorigin" }]);
        expect(attrsWritten[0].attrs["custom-exam-qid"]).toBe("exam-q-88");
        expect(attrsWritten[0].attrs["custom-exam-card-qid"]).toBe("exam-q-88");
    });

    it("5. 体验① [真实组件挂载]：复习态原地快捷修卡 (Shift+E) 快捷键与 ReviewToolbar 入口", async () => {
        const action = resolveReviewKeyAction(
            { key: "E", shiftKey: true },
            { peekOpen: false, helpOpen: false, showAnswer: false, faceReady: true, hasCurrent: true, hasLastAnswered: false },
        );
        expect(action).toBe("open-inline-editor");

        const onOpenInlineEditor = vi.fn();
        render(ReviewToolbar, {
            current: { cardID: "c1", blockID: "b1" },
            t: { review: { tbMore: "更多" } },
            onAdjustFontScale: () => {},
            onToggleStar: () => {},
            onToggleMarkIssue: () => {},
            onPause: () => {},
            onUndo: () => {},
            onSkip: () => {},
            onToggleContext: () => {},
            onTogglePrefs: () => {},
            onTogglePeek: () => {},
            onOpenInEditor: () => {},
            onOpenInlineEditor,
            onRefreshCard: () => {},
            onOpenMemoEditor: () => {},
            onOpenRetireModal: () => {},
            onOpenHelp: () => {},
        });

        const moreBtn = screen.getByRole("button", { name: /更多/ });
        await fireEvent.click(moreBtn);
        const inlineBtn = await screen.findByTestId("review-inline-edit-btn");
        await fireEvent.click(inlineBtn);
        expect(onOpenInlineEditor).toHaveBeenCalledTimes(1);

        const reviewSrc = fs.readFileSync(path.join(ROOT, "src/ui/review.svelte"), "utf8");
        expect(reviewSrc).toContain("review-inline-edit-drawer");
        expect(reviewSrc).toContain("saveInlineCardEdit");
        expect(reviewSrc).toContain("await loadBlockDOM(blockID)");
    });

    it("6. 体验② [真实组件挂载]：QuickCard 与 QuestionAttrDialog 一键问题态遮罩预览不泄题", async () => {
        const clozePrev = buildCreationMaskPreview({
            template: "cloze",
            q: "TCP 三次握手用于建立____连接。",
            a: "可靠传输",
        });
        expect(clozePrev.leaksAnswer).toBe(false);
        expect(clozePrev.questionHtml).toContain("lv-masked");
        expect(clozePrev.questionHtml).not.toContain("可靠传输");

        const calloutPrev = buildCreationMaskPreview({
            template: "qa",
            q: "> [!info] 记忆口诀\n> 奇变偶不变，符号看象限",
            a: "",
        });
        expect(calloutPrev.nativeKind).toBe("callout");
        expect(calloutPrev.leaksAnswer).toBe(false);
        expect(calloutPrev.questionHtml).toContain("lv-callout-slot");

        // 挂载真实 QuickCard 组件并点击一键问题态遮罩预览
        render(QuickCard, {
            i18n: {
                quickCardQ: "问题",
                quickCardA: "答案",
                quickCardCreate: "制卡",
                quickCardNeedDeck: "请选择卡组",
                quickCardTemplateLabel: "卡面表达",
                quickCardTemplateQA: "问答表达",
                quickCardTemplateCloze: "挖空表达",
                quickCardTemplateSuperBlock: "超级块表达",
                quickCardTemplateSuperBlockDesc: "超级块",
                quickCardClozeHint: "用 ____ 挖空",
                quickCardPreviewTitle: "卡面预览",
                quickCardPreviewNote: "保存后渲染",
                quickCardPreviewFront: "回忆面",
                quickCardPreviewBack: "核对面",
                quickCardEditorLabel: "编辑卡片",
                quickCardOneFactHint: "一卡一问",
                quickCardShowAnswer: "查看答案",
                quickCardHideAnswer: "返回题面",
                quickCardHiddenAnswer: "答案（复习时隐藏）",
                quickCardPreviewEmpty: "请填写内容",
                deckPickerTitle: "选择卡组",
                deckNewName: "新建卡组",
            },
            initialQ: "TCP 三次握手用于建立____连接。",
            onCreate: async () => {},
            onClose: () => {},
        });

        await fireEvent.click(screen.getByRole("button", { name: /挖空表达/ }));
        await fireEvent.input(screen.getByRole("textbox", { name: "答案" }), { target: { value: "可靠传输" } });
        await fireEvent.click(screen.getByTestId("qc-mask-preview-toggle"));
        const qcMaskBody = await screen.findByTestId("qc-mask-preview-body");
        expect(qcMaskBody.textContent).not.toContain("可靠传输");
        expect(qcMaskBody.innerHTML).toContain("lv-masked");
        expect(screen.getByTestId("qc-mask-leak-badge").textContent).toContain("不泄题");

        cleanup();

        // 挂载真实 QuestionAttrDialog 组件并点击问题态遮罩开关
        render(QuestionAttrDialog, {
            blockID: "b-mask-1",
            initialQuestion: "什么是幂等性？",
            initialAnswer: "多次执行同一操作结果一致",
            previewText: "多次执行同一操作结果一致",
            t: {},
            aiSettings: {},
            onSave: async () => {},
            onClear: async () => {},
            onClose: () => {},
        });

        await fireEvent.click(screen.getByTestId("qa-mask-preview-toggle"));
        const qaMaskBox = await screen.findByTestId("qa-mask-preview");
        expect(qaMaskBox.textContent).toContain("什么是幂等性？");
        expect(qaMaskBox.textContent).not.toContain("多次执行同一操作结果一致");
        expect(qaMaskBox.textContent).toContain("确认不泄题");
    });

    it("7. 体验③ [真实组件挂载]：悬浮底部评分手势带左右滑手势触控响应 + 窄栏/手机避让样式", async () => {
        const onSwipeSkip = vi.fn();
        const onSwipeUndo = vi.fn();
        const onRate = vi.fn();
        render(ReviewRatingBar, {
            showAnswer: true,
            faceReady: true,
            canUndo: true,
            t: { review: {} },
            onRevealAnswer: () => {},
            onRate,
            onSwipeSkip,
            onSwipeUndo,
        });

        const band = screen.getByTestId("review-gesture-rating-band");
        // 左滑超过阈值 56px -> 跳过
        await fireEvent.touchStart(band, { touches: [{ clientX: 260, clientY: 100 }] });
        await fireEvent.touchEnd(band, { changedTouches: [{ clientX: 160, clientY: 105 }] });
        expect(onSwipeSkip).toHaveBeenCalledTimes(1);

        // 右滑超过阈值 56px -> 撤销
        await fireEvent.touchStart(band, { touches: [{ clientX: 120, clientY: 100 }] });
        await fireEvent.touchEnd(band, { changedTouches: [{ clientX: 230, clientY: 104 }] });
        expect(onSwipeUndo).toHaveBeenCalledTimes(1);

        const reviewSrc = fs.readFileSync(path.join(ROOT, "src/ui/review.svelte"), "utf8");
        expect(reviewSrc).toContain("@container (max-width: 440px)");
        expect(reviewSrc).toContain("--lv-keyboard-inset");
    });

    it("8. doc#59 通知清理：TopbarController 不重复弹里程碑，checkDailyReminder 遵守免打扰时段与静音，HostBridge 走统一出口", async () => {
        const { TopbarController } = await import("../src/bootstrap/topbar-controller");
        const { BadgeReminderService } = await import("../src/bootstrap/badge-reminder-service");
        const { createHostBridge } = await import("../src/api/host-bridge");
        const { lvNotify } = await import("../src/libs/notice");

        // 1) TopbarController.renderBadge 不再越权弹里程碑通知
        const topbarShowMsg = vi.fn();
        const topbarEl = document.createElement("div");
        const topbar = new TopbarController({
            i18n: { topbarTitle: "小驴闪卡" },
            settings: { topbarDirectReview: false, modules: { review: true }, dailyReviewTarget: 20 },
            revlog: { days: {} },
            examPlans: { plans: [{ id: "p1", name: "考研", examDate: "2099-01-01", enabled: true }] },
            addIcons: vi.fn(),
            addTopBar: () => topbarEl,
            removeTopBar: vi.fn(),
            openTabOf: vi.fn(),
            showTopbarMenu: vi.fn(),
            showMessage: topbarShowMsg,
        }, "");
        topbar.renderBadge({ visible: true, text: "7", title: "考研 · 7 天", isDone: false, isExam: true, milestoneDays: 7 }, { id: "p1", name: "考研", examDate: "2099-01-01", enabled: true }, topbarEl);
        expect(topbarShowMsg).not.toHaveBeenCalled();

        // 2) BadgeReminderService.checkDailyReminder 严格遵守 quietHours（全天 00:00~23:59 拦截）与 category 静音
        const badgeSvc = new BadgeReminderService({
            settings: { reminderEnabled: true, reminderTime: "00:00", quietStart: "00:00", quietEnd: "23:59", modules: { exam: false } },
            examPlans: { plans: [] },
            i18n: { topbarTitle: "小驴闪卡", badgeDue: "待复习 ${n}" },
            openTabOf: vi.fn(),
            showNotice: vi.fn(),
        });
        badgeSvc.checkDailyReminder();
        expect(badgeSvc.reminderShownFor).toBe("");

        // 3) HostBridge.showNotice 经由 @/libs/notice 统一出口（不再直调 siyuan.showMessage）
        const capSpy = vi.spyOn(lvNotify, "capsule");
        const bridge = createHostBridge({ pluginName: "siyuan-lv-cards" });
        bridge.showNotice("统一通道提示", 2000, "info");
        expect(capSpy).toHaveBeenCalled();
        capSpy.mockRestore();
    });
});
