import { describe, expect, it, vi } from "vitest";
import { MCP_CARDS_CHANGED_EVENT } from "../src/core/mcp-card-sync";
import {
    LV_CARDS_BACKUP_FILE,
    LV_CARDS_CAPABILITY_NAME,
    LV_CARDS_SETTINGS_FILE,
    createLvCardsCapabilityDefinition,
    createLvCardsHandler,
    registerLvCardsCapability,
    type LvCardsKernelApi,
} from "../src/kernel/lv-cards-capability";
import { defaultSettings, normalizeSettings } from "../src/core/settings";

function localDateKey(ts: number): string {
    const d = new Date(ts);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

interface MockOptions {
    settings?: Record<string, any> | null;
    revlog?: Record<string, any> | null;
    stats?: Record<string, any>;
    notebooks?: Array<Record<string, any>>;
    blocks?: Record<string, { kramdown: string; attrs?: Record<string, any> }>;
    blockNotebooks?: Record<string, string>;
    decks?: Array<{ id: string; name: string; dynamic?: boolean }>;
    cards?: Array<Record<string, any>>;
}

function createMockKernel(options: MockOptions = {}) {
    const files = new Map<string, string>();
    if (options.settings !== null) {
        files.set(LV_CARDS_SETTINGS_FILE, JSON.stringify(options.settings ?? { mcpWritesEnabled: false }));
    }
    if (options.revlog !== null) {
        files.set("revlog.json", JSON.stringify(options.revlog ?? { version: 1, entries: [], days: {} }));
    }

    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    let stats = options.stats ?? {
        overview: { currentCards: 0, reviewStates: { new: 0, learning: 0, review: 0, relearning: 0 } },
        dashboard: { pastDue: 0 },
        futureDue: [
            { start: todayStart.getTime(), cards: 0 },
            { start: todayStart.getTime() + 86_400_000, cards: 0 },
        ],
    };
    const notebooks = (options.notebooks ?? [{ id: "nb-1", name: "测试本", closed: false, encrypted: false }]).map((nb) => ({ ...nb }));
    const blocks = new Map<string, { kramdown: string; attrs: Record<string, any> }>();
    for (const [id, value] of Object.entries(options.blocks ?? {})) {
        blocks.set(id, { kramdown: value.kramdown, attrs: { id, updated: "1", ...(value.attrs ?? {}) } });
    }
    const blockNotebooks: Record<string, string> = { ...(options.blockNotebooks ?? {}) };
    const decks = (options.decks ?? [{ id: "deck-1", name: "默认卡组" }]).map((d) => ({ ...d }));
    const cards = new Map<string, Record<string, any>>();
    for (const card of options.cards ?? []) {
        cards.set(String(card.card?.id ?? card.id), card);
    }
    const memberships = new Map<string, Set<string>>();
    const docs = new Map<string, string[]>();
    const broadcastCalls: Array<{ event: string; notice: any }> = [];
    const calls: Array<{ path: string; payload: any }> = [];
    let seq = 0;
    let blockSeq = 0;
    let cardSeq = 0;

    const okResponse = (data: any) => ({
        status: 200,
        ok: true,
        text: async () => JSON.stringify({ code: 0, msg: "", data }),
    });
    const errResponse = (msg: string, code = -1) => ({
        status: 200,
        ok: true,
        text: async () => JSON.stringify({ code, msg, data: null }),
    });

    const api: LvCardsKernelApi = {
        plugin: { name: "siyuan-lv-cards" },
        rpc: {
            broadcast: async (event: string, notice: any) => {
                broadcastCalls.push({ event, notice });
            },
        },
        storage: {
            get: async (path: string) => {
                if (!files.has(path)) throw new Error(`ENOENT ${path}`);
                const text = files.get(path)!;
                return { text: async () => text, json: async () => JSON.parse(text) };
            },
            put: async (path: string, content: string) => {
                files.set(path, content);
            },
        },
        client: {
            fetch: async (path: string, init?: Record<string, unknown>) => {
                const payload = init?.body ? JSON.parse(String(init.body)) : {};
                calls.push({ path, payload });
                switch (path) {
                    case "/api/flashcard/getStatistics":
                        return okResponse(stats);
                    case "/api/flashcard/listEntities": {
                        if (payload.entityType === "reviewSet") {
                            const entities = decks.map((deck) => ({
                                entityType: "reviewSet",
                                entityID: deck.id,
                                deleted: false,
                                updatedAt: 1,
                                payload: { id: deck.id, name: deck.name, ...(deck.dynamic ? { queryAST: { version: 1 } } : {}) },
                            }));
                            return okResponse({ entities, total: entities.length });
                        }
                        return okResponse({ entities: [], total: 0 });
                    }
                    case "/api/flashcard/summarizeReviewSets": {
                        const summaries: Record<string, any> = {};
                        const ids: string[] = Array.isArray(payload.reviewSetIDs) ? payload.reviewSetIDs : [];
                        for (const id of ids) {
                            const set = memberships.get(id) ?? new Set<string>();
                            let count = 0;
                            for (const cardID of set) if (cards.has(cardID)) count += 1;
                            summaries[id] = { reviewSetID: id, cards: count, due: count, included: count, excluded: 0 };
                        }
                        return okResponse({ summaries });
                    }
                    case "/api/flashcard/queryCards": {
                        const predicate = payload.query?.root;
                        let values = [...cards.values()];
                        const matchPredicate = (item: any, pred: any): boolean => {
                            if (!pred || pred.operator !== "predicate") return true;
                            const value = pred.value;
                            if (pred.field === "blockID" && pred.comparator === "equal") {
                                return item.sourceBlockID === value || item.card?.id === value;
                            }
                            if (pred.field === "tagID") {
                                return Array.isArray(item.effectiveTagIDs) && item.effectiveTagIDs.includes(value);
                            }
                            if (pred.field === "rootID" && pred.comparator === "equal") {
                                return item.sourceRootID === value;
                            }
                            if (pred.field === "reviewState" && pred.comparator === "equal") {
                                return String(item.reviewState?.state ?? "") === String(value);
                            }
                            if (pred.field === "suspended" && pred.comparator === "equal") {
                                return Boolean(item.reviewState?.suspended) === Boolean(value);
                            }
                            return true;
                        };
                        if (predicate?.operator === "and" && Array.isArray(predicate.children)) {
                            values = values.filter((item) => predicate.children.every((child: any) => matchPredicate(item, child)));
                        } else if (predicate?.operator === "predicate") {
                            values = values.filter((item) => matchPredicate(item, predicate));
                        }
                        const offset = Number(payload.options?.offset ?? 0);
                        const limit = Number(payload.options?.limit ?? 20);
                        return okResponse({ cards: values.slice(offset, offset + limit), total: values.length });
                    }
                    case "/api/flashcard/previewReviewSet": {
                        const id = String(payload.reviewSetID ?? "");
                        const set = memberships.get(id) ?? new Set<string>();
                        const values = [...cards.values()].filter((item) => set.has(item.card?.id));
                        const offset = Number(payload.options?.offset ?? 0);
                        const limit = Number(payload.options?.limit ?? 200);
                        return okResponse({ cards: values.slice(offset, offset + limit), total: values.length });
                    }
                    case "/api/block/getBlockKramdown": {
                        const block = blocks.get(String(payload.id ?? ""));
                        if (!block) return errResponse("block not found");
                        return okResponse({ id: payload.id, kramdown: block.kramdown });
                    }
                    case "/api/block/getBlockInfo": {
                        const block = blocks.get(String(payload.id ?? ""));
                        if (!block) return errResponse("block not found");
                        return okResponse({ id: payload.id, box: blockNotebooks[String(payload.id ?? "")] ?? "nb-1", rootID: payload.id });
                    }
                    case "/api/attr/getBlockAttrs": {
                        const block = blocks.get(String(payload.id ?? ""));
                        if (!block) return errResponse("block not found");
                        return okResponse({ ...block.attrs });
                    }
                    case "/api/attr/setBlockAttrs": {
                        const block = blocks.get(String(payload.id ?? ""));
                        if (!block) return errResponse("block not found");
                        for (const [key, value] of Object.entries(payload.attrs ?? {})) {
                            if (value === null) delete block.attrs[key];
                            else block.attrs[key] = value;
                        }
                        return okResponse(null);
                    }
                    case "/api/notebook/lsNotebooks":
                        return okResponse({ notebooks });
                    case "/api/flashcard/createQuickSources": {
                        const sourceIDs: string[] = [];
                        const cardIDs: string[] = [];
                        for (const blockID of payload.blockIDs ?? []) {
                            cardSeq += 1;
                            const sourceID = `src-${cardSeq}`;
                            const cardID = `card-${cardSeq}`;
                            const block = blocks.get(String(blockID));
                            if (block) block.attrs["custom-riff-affordance"] = "created";
                            cards.set(cardID, {
                                card: { id: cardID, sourceID, createdAt: cardSeq, updatedAt: cardSeq },
                                reviewState: { state: "new", due: payload.createdAt ?? cardSeq, reps: 0, lapses: 0, suspended: false },
                                sourceType: "block",
                                sourceBlockID: blockID,
                                sourceTitle: block ? block.kramdown.split("::")[0].trim() : blockID,
                                effectiveTagIDs: [],
                            });
                            sourceIDs.push(sourceID);
                            cardIDs.push(cardID);
                        }
                        return okResponse({ sourceIDs, cardIDs, action: "created", markedBlockIDs: payload.blockIDs ?? [] });
                    }
                    case "/api/flashcard/setReviewSetMemberships": {
                        const id = String(payload.reviewSetID ?? "");
                        if (!memberships.has(id)) memberships.set(id, new Set());
                        for (const cardID of payload.cardIDs ?? []) memberships.get(id)!.add(String(cardID));
                        return okResponse({ ok: true });
                    }
                    case "/api/flashcard/getEntity": {
                        const id = String(payload.entityID ?? "");
                        const found = cards.has(id);
                        return okResponse({
                            found,
                            ...(found
                                ? { revision: { entityType: "card", entityID: id, deleted: false, payload: cards.get(id)?.card } }
                                : {}),
                        });
                    }
                    case "/api/flashcard/manageSourceLifecycle": {
                        const sourceID = String(payload.sourceID ?? "");
                        for (const [cardID, item] of [...cards.entries()]) {
                            if (item.card?.sourceID === sourceID) {
                                cards.delete(cardID);
                                for (const set of memberships.values()) set.delete(cardID);
                            }
                        }
                        return okResponse({ ok: true });
                    }
                    case "/api/flashcard/manageCards": {
                        for (const cardID of payload.cardIDs ?? []) {
                            cards.delete(String(cardID));
                            for (const set of memberships.values()) set.delete(String(cardID));
                        }
                        return okResponse({ ok: true });
                    }
                    case "/api/filetree/createDocWithMd": {
                        seq += 1;
                        const docID = `doc-${seq}`;
                        const chunks = String(payload.markdown ?? "").split(/\r?\n\s*\r?\n+/).map((part) => part.trim()).filter(Boolean);
                        const children: string[] = [];
                        for (const chunk of chunks.length > 0 ? chunks : [""]) {
                            blockSeq += 1;
                            const blockID = `blk-${blockSeq}`;
                            blocks.set(blockID, { kramdown: chunk, attrs: { id: blockID, updated: "1" } });
                            children.push(blockID);
                        }
                        docs.set(docID, children);
                        blocks.set(docID, { kramdown: "", attrs: { id: docID } });
                        return okResponse(docID);
                    }
                    case "/api/block/getChildBlocks": {
                        const id = String(payload.id ?? "");
                        if (!blocks.has(id)) return okResponse([]);
                        const children = docs.get(id) ?? [];
                        return okResponse(children.filter((child) => blocks.has(child)).map((child) => ({ id: child, type: "p" })));
                    }
                    case "/api/filetree/removeDocByID": {
                        const id = String(payload.id ?? "");
                        if (!blocks.has(id)) return errResponse("doc not found");
                        blocks.delete(id);
                        for (const child of docs.get(id) ?? []) blocks.delete(child);
                        docs.delete(id);
                        return okResponse(null);
                    }
                    case "/api/block/deleteBlock": {
                        blocks.delete(String(payload.id ?? ""));
                        return okResponse(null);
                    }
                    default:
                        return errResponse(`unexpected endpoint ${path}`, 404);
                }
            },
        },
    };

    return {
        api,
        files,
        blocks,
        docs,
        cards,
        memberships,
        broadcastCalls,
        calls,
        setStats(next: Record<string, any>) {
            stats = next;
        },
        mutationCalls() {
            const readOnlyPaths = new Set([
                "/api/flashcard/getStatistics",
                "/api/flashcard/listEntities",
                "/api/flashcard/summarizeReviewSets",
                "/api/flashcard/queryCards",
                "/api/flashcard/previewReviewSet",
                "/api/block/getBlockKramdown",
                "/api/block/getBlockInfo",
                "/api/attr/getBlockAttrs",
                "/api/notebook/lsNotebooks",
                "/api/flashcard/getEntity",
                "/api/block/getChildBlocks",
            ]);
            return calls.filter((call) => !readOnlyPaths.has(call.path));
        },
    };
}

function statsWithDue(due: number, totalCards = due) {
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    return {
        overview: {
            currentCards: totalCards,
            reviewStates: { new: due, learning: 0, review: 0, relearning: 0 },
        },
        dashboard: { pastDue: 0 },
        futureDue: [
            { start: todayStart.getTime(), cards: due },
            { start: todayStart.getTime() + 86_400_000, cards: 0 },
        ],
    };
}

describe("kernel MCP capability lv_cards", () => {
    it("registers exactly one action-routed capability with safe schema and effects", async () => {
        const registered: Array<{ name: string; config: Record<string, any>; handler: (...args: any[]) => any }> = [];
        const unregistered: string[] = [];
        const mock = createMockKernel();
        mock.api.agent = {
            registerCapability: async (name, config, handler) => {
                registered.push({ name, config, handler });
                return { name: "plugin__siyuan_lv_cards__lv_cards__0123456789ab" };
            },
            unregisterCapability: async (name) => {
                unregistered.push(name);
            },
        };
        await registerLvCardsCapability(mock.api);
        expect(registered).toHaveLength(1);
        expect(registered[0].name).toBe(LV_CARDS_CAPABILITY_NAME);
        const schema = registered[0].config.inputSchema as any;
        expect(schema.additionalProperties).toBe(false);
        expect(schema.required).toEqual(["action"]);
        expect(schema.properties.action.enum).toEqual([
            "stats",
            "due_summary",
            "list_decks",
            "search_cards",
            "daily_task_markdown",
            "query_cards",
            "session_result",
            "create_card",
            "rollback_create_card",
        ]);
        expect(registered[0].config.effects).toEqual({ localRead: true, localWrite: true });
        expect(registered[0].config.actionEffects.stats).toEqual({ localRead: true });
        expect(registered[0].config.actionEffects.create_card).toEqual({ localRead: true, localWrite: true });
        expect(schema.properties.template.enum).toEqual([
            "auto", "qa", "cloze", "choice", "superblock", "formula", "sequence", "attr-qa", "dual",
        ]);
        expect(schema.properties.notebookId.type).toBe("string");
        expect(schema.properties.examType.enum).toEqual(["single", "multiple", "judge", "fill"]);
        expect(schema.properties.judgeAnswer.type).toEqual(["boolean", "string"]);
        expect(schema.properties.attrSubtype.enum).toEqual(["direct", "recite", "dual"]);
        expect(schema.properties.options.items.type).toBe("string");
        expect(registered[0].config.description).toContain("[read]");
        expect(registered[0].config.description).toContain("[write]");
        expect(registered[0].config.description).toContain("dryRun:true");
        expect(registered[0].config.description).toContain("targetNotebookId");
        expect(registered[0].config.description).toContain("validateCardEntry");
        expect(registered[0].config.description).toContain("广播前端刷新");
        expect(registered[0].config.description).toContain("不执行任意 SQL");
        await mock.api.agent.unregisterCapability?.(LV_CARDS_CAPABILITY_NAME);
        expect(unregistered).toEqual([LV_CARDS_CAPABILITY_NAME]);
    });

    it("stats and due_summary combine revlog stats with read-only native overview", async () => {
        const now = Date.now();
        const today = localDateKey(now);
        const yesterday = localDateKey(now - 86_400_000);
        const mock = createMockKernel({
            settings: { mcpWritesEnabled: false },
            revlog: { version: 1, entries: [], days: { [today]: { new: 2, review: 3, forget: 1 }, [yesterday]: { new: 1, review: 0, forget: 0 } } },
            stats: statsWithDue(1, 5),
        });
        const handler = createLvCardsHandler(mock.api);
        const stats = await handler({ action: "stats" });
        expect(stats.ok).toBe(true);
        expect(stats.data).toMatchObject({
            todayReviews: 3,
            todayNew: 2,
            todayForget: 1,
            dueCount: 1,
            totalCards: 5,
            historyDays: 2,
        });
        expect(stats.data.streak).toBe(2);
        const due = await handler({ action: "due_summary" });
        expect(due.ok).toBe(true);
        expect(due.data).toMatchObject({
            unreviewedCount: 1,
            overdueCount: 0,
            todayDueCount: 1,
            unreviewedNewCardCount: 1,
            unreviewedOldCardCount: 0,
            todayReviewedCount: 5,
            totalCards: 5,
        });
        expect(typeof due.data.updatedAt).toBe("string");
        expect(mock.mutationCalls()).toEqual([]);
        expect(mock.calls.every((call) => call.path === "/api/flashcard/getStatistics")).toBe(true);
    });

    it("list_decks maps reviewSet entities and summaries", async () => {
        const mock = createMockKernel({
            decks: [
                { id: "deck-a", name: "考研英语" },
                { id: "deck-b", name: "动态卡组", dynamic: true },
            ],
        });
        mock.memberships.set("deck-b", new Set(["card-b1"]));
        mock.cards.set("card-b1", { card: { id: "card-b1", sourceID: "src-b1" } });
        const handler = createLvCardsHandler(mock.api);
        const res = await handler({ action: "list_decks" });
        expect(res.ok).toBe(true);
        expect(res.data.total).toBe(2);
        expect(res.data.decks).toEqual([
            { id: "deck-a", name: "考研英语", cards: 0, due: 0 },
            { id: "deck-b", name: "动态卡组", cards: 1, due: 1, isDynamic: true },
        ]);
        expect(res.data.totalCards).toBe(1);
        expect(res.data.totalDue).toBe(1);
    });

    it("search_cards supports query, deckId, tag, page and enriches block text read-only", async () => {
        const mock = createMockKernel({
            decks: [{ id: "deck-1", name: "默认卡组" }],
            blocks: { "block-1": { kramdown: "弗洛伊德是什么？:: 精神分析学派创始人" }, "block-2": { kramdown: "牛顿第一定律:: 惯性" } },
            cards: [
                {
                    card: { id: "card-1", sourceID: "src-1" },
                    sourceType: "block",
                    sourceBlockID: "block-1",
                    sourceTitle: "弗洛伊德是什么？",
                    effectiveTagIDs: ["tag-psy"],
                    reviewState: { state: "new", due: 1, reps: 0, lapses: 0, suspended: false },
                },
                {
                    card: { id: "card-2", sourceID: "src-2" },
                    sourceType: "block",
                    sourceBlockID: "block-2",
                    sourceTitle: "牛顿第一定律",
                    effectiveTagIDs: ["tag-physics"],
                    reviewState: { state: "review", due: 2, reps: 3, lapses: 1, suspended: false },
                },
            ],
        });
        mock.memberships.set("deck-1", new Set(["card-1"]));
        const handler = createLvCardsHandler(mock.api);
        const byQuery = await handler({ action: "search_cards", query: "弗洛伊德", page: 1, pageSize: 10 });
        expect(byQuery.ok).toBe(true);
        expect(byQuery.data.total).toBe(1);
        expect(byQuery.data.cards[0]).toMatchObject({ cardID: "card-1", blockID: "block-1" });
        expect(byQuery.data.cards[0].title).toContain("弗洛伊德");
        const byDeck = await handler({ action: "search_cards", deckId: "deck-1" });
        expect(byDeck.ok).toBe(true);
        expect(byDeck.data.cards.map((c: any) => c.cardID)).toEqual(["card-1"]);
        const byTag = await handler({ action: "search_cards", tag: "tag-physics" });
        expect(byTag.ok).toBe(true);
        expect(byTag.data.cards.map((c: any) => c.cardID)).toEqual(["card-2"]);
        const paged = await handler({ action: "search_cards", page: 2, pageSize: 1 });
        expect(paged.data.page).toBe(2);
        expect(paged.data.cards).toHaveLength(1);
        expect(paged.data.hasMore).toBe(false);
        expect(mock.mutationCalls()).toEqual([]);
    });

    it("query_cards filters by docId/tag/status with minimal fields and session_result reads cached results", async () => {
        const mock = createMockKernel({
            cards: [
                {
                    card: { id: "card-1", sourceID: "src-1", variantData: { front: "**弗洛伊德**" } },
                    sourceRootID: "doc-1",
                    effectiveTagIDs: ["tag-psy"],
                    reviewState: { state: "review", due: 100, reps: 2, lapses: 0, suspended: false },
                },
                {
                    card: { id: "card-2", sourceID: "src-2", variantData: { front: "牛顿" } },
                    sourceRootID: "doc-1",
                    effectiveTagIDs: ["tag-psy"],
                    reviewState: { state: "new", due: 200, reps: 0, lapses: 0, suspended: false },
                },
                {
                    card: { id: "card-3", sourceID: "src-3", variantData: { front: "量子" } },
                    sourceRootID: "doc-2",
                    effectiveTagIDs: ["tag-physics"],
                    reviewState: { state: "learning", due: 300, reps: 1, lapses: 0, suspended: false },
                },
                {
                    card: { id: "card-4", sourceID: "src-4", variantData: { front: "暂停卡" } },
                    sourceRootID: "doc-1",
                    effectiveTagIDs: ["tag-psy"],
                    reviewState: { state: "review", due: 400, reps: 2, lapses: 0, suspended: true },
                },
            ],
        });
        await mock.api.storage?.put("session-results.json", JSON.stringify({
            version: 1,
            sessions: [{ sessionID: "sess-1", reviewed: 4, again: 1, hard: 1, good: 1, easy: 1, durationMs: 12000 }],
        }));
        const handler = createLvCardsHandler(mock.api);

        const byDoc = await handler({ action: "query_cards", docId: "doc-1" });
        expect(byDoc.ok).toBe(true);
        expect(byDoc.data.total).toBe(3);
        expect(byDoc.data.items.map((c: any) => c.id)).toEqual(["card-1", "card-2", "card-4"]);
        for (const item of byDoc.data.items) {
            expect(Object.keys(item).sort()).toEqual(["due", "front", "id", "state"]);
        }
        expect(byDoc.data.items[0]).toEqual({ id: "card-1", front: "弗洛伊德", state: "review", due: 100 });
        expect(byDoc.data.items[2].state).toBe("suspended");

        const byTagAndStatus = await handler({ action: "query_cards", docId: "doc-1", tag: "tag-psy", status: "new" });
        expect(byTagAndStatus.data.items.map((c: any) => c.id)).toEqual(["card-2"]);
        const suspended = await handler({ action: "query_cards", status: "suspended" });
        expect(suspended.data.items.map((c: any) => c.id)).toEqual(["card-4"]);
        const paged = await handler({ action: "query_cards", page: 2, pageSize: 1 });
        expect(paged.data).toMatchObject({ page: 2, pageSize: 1, total: 4, hasMore: true });
        expect(paged.data.items).toHaveLength(1);
        const badStatus = await handler({ action: "query_cards", status: "due" });
        expect(badStatus).toMatchObject({ ok: false, error: { code: "INVALID_ARGUMENT" } });

        const session = await handler({ action: "session_result", sessionId: "sess-1" });
        expect(session.ok).toBe(true);
        expect(session.data).toEqual({
            sessionID: "sess-1",
            reviewed: 4,
            again: 1,
            hard: 1,
            good: 1,
            easy: 1,
            durationMs: 12000,
        });
        const missingId = await handler({ action: "session_result" });
        expect(missingId).toMatchObject({ ok: false, error: { code: "invalid_arguments" } });
        const notFound = await handler({ action: "session_result", sessionId: "sess-missing" });
        expect(notFound).toMatchObject({ ok: false, error: { code: "session_not_found" } });
        expect(mock.mutationCalls()).toEqual([]);
    });

    it("daily_task_markdown formats pending/complete checkboxes with custom prefix", async () => {
        const mock = createMockKernel({ stats: statsWithDue(3, 3) });
        const handler = createLvCardsHandler(mock.api);
        const pending = await handler({ action: "daily_task_markdown", customPrefix: "今日复习" });
        expect(pending.ok).toBe(true);
        expect(pending.data).toEqual({ markdown: "- [ ] 今日复习：今日待复习 3 张闪卡", dueCount: 3 });
        mock.setStats(statsWithDue(0, 0));
        const done = await handler({ action: "daily_task_markdown" });
        expect(done.data).toEqual({ markdown: "- [x] 记忆复习：今日已无待复习闪卡", dueCount: 0 });
        expect(mock.mutationCalls()).toEqual([]);
    });

    it("rejects unknown actions and extra arguments without side effects", async () => {
        const mock = createMockKernel();
        const handler = createLvCardsHandler(mock.api);
        const badAction = await handler({ action: "delete_everything" });
        expect(badAction).toMatchObject({ ok: false, error: { code: "UNKNOWN_ACTION" } });
        const extra = await handler({ action: "stats", rawSql: "SELECT 1" });
        expect(extra).toMatchObject({ ok: false, error: { code: "INVALID_ARGUMENT" } });
        expect(mock.calls).toEqual([]);
        expect(mock.mutationCalls()).toEqual([]);
    });

    it("create_card is rejected by default until user explicitly enables mcpWritesEnabled", async () => {
        const mock = createMockKernel({
            settings: { mcpWritesEnabled: false },
            blocks: { "block-1": { kramdown: "问题一:: 答案一" } },
        });
        const handler = createLvCardsHandler(mock.api);
        for (const dryRun of [true, false, undefined]) {
            const res = await handler({ action: "create_card", sourceBlockId: "block-1", ...(dryRun === undefined ? {} : { dryRun }) });
            expect(res.ok).toBe(false);
            expect(res.error.code).toBe("MCP_WRITES_DISABLED");
            expect(res.error.message).toContain("mcpWritesEnabled=true");
        }
        expect(mock.calls).toEqual([]);
        expect(mock.files.has(LV_CARDS_BACKUP_FILE)).toBe(false);
    });

    it("create_card from block requires dryRun preview -> confirmToken -> readback -> backup -> rollback", async () => {
        const mock = createMockKernel({
            settings: { mcpWritesEnabled: true },
            blocks: { "block-1": { kramdown: "问题一:: 答案一", attrs: { "custom-existing": "keep" } } },
            decks: [{ id: "deck-1", name: "默认卡组" }],
        });
        const handler = createLvCardsHandler(mock.api);
        const preview = await handler({ action: "create_card", sourceBlockId: "block-1", deckId: "deck-1" });
        expect(preview.ok).toBe(true);
        expect(preview.data.dryRun).toBe(true);
        expect(preview.data.preview.plan).toMatchObject({
            sourceType: "block",
            sourceBlockId: "block-1",
            preview: "问题一:: 答案一",
            deck: { id: "deck-1", name: "默认卡组" },
        });
        expect(preview.data.confirmToken).toMatch(/^cfm_/);
        expect(mock.mutationCalls()).toEqual([]);
        expect(mock.files.has(LV_CARDS_BACKUP_FILE)).toBe(false);

        const missingToken = await handler({ action: "create_card", sourceBlockId: "block-1", deckId: "deck-1", dryRun: false });
        expect(missingToken).toMatchObject({ ok: false, error: { code: "CONFIRM_REQUIRED" } });
        expect(mock.mutationCalls()).toEqual([]);

        const wrongArgs = await handler({
            action: "create_card",
            sourceBlockId: "block-1",
            deckName: "默认卡组",
            dryRun: false,
            confirmToken: preview.data.confirmToken,
        });
        expect(wrongArgs).toMatchObject({ ok: false, error: { code: "CONFIRM_TOKEN_INVALID" } });
        expect(mock.mutationCalls()).toEqual([]);

        const preview2 = await handler({ action: "create_card", sourceBlockId: "block-1", deckId: "deck-1" });
        const confirm = await handler({
            action: "create_card",
            sourceBlockId: "block-1",
            deckId: "deck-1",
            dryRun: false,
            confirmToken: preview2.data.confirmToken,
        });
        expect(confirm.ok).toBe(true);
        expect(confirm.data.result.writesEnabled).toBe(true);
        expect(confirm.data.result.created.cardIDs).toEqual(["card-1"]);
        expect(confirm.data.result.deck).toEqual({ id: "deck-1", name: "默认卡组" });
        expect(confirm.data.readback.cards).toEqual([{ cardID: "card-1", found: true }]);
        expect(confirm.data.rollbackToken).toMatch(/^rb_/);
        expect(mock.cards.has("card-1")).toBe(true);
        expect(mock.memberships.get("deck-1")?.has("card-1")).toBe(true);
        const journal = JSON.parse(mock.files.get(LV_CARDS_BACKUP_FILE)!);
        expect(journal.entries).toHaveLength(1);
        expect(journal.entries[0]).toMatchObject({ status: "done", deckID: "deck-1", cardIDs: ["card-1"] });
        expect(journal.entries[0].beforeAttrs).toEqual({ "custom-existing": "keep" });

        const replay = await handler({
            action: "create_card",
            sourceBlockId: "block-1",
            deckId: "deck-1",
            dryRun: false,
            confirmToken: preview2.data.confirmToken,
        });
        expect(replay).toMatchObject({ ok: false, error: { code: "CONFIRM_TOKEN_INVALID" } });

        const rollback = await handler({ action: "rollback_create_card", rollbackToken: confirm.data.rollbackToken });
        expect(rollback.ok).toBe(true);
        expect(rollback.data.result).toMatchObject({ rolledBack: true, removedCardIDs: ["card-1"], removedSourceIDs: ["src-1"], attrsRestored: true });
        expect(rollback.data.result.readback.cardsGone).toBe(true);
        expect(mock.cards.has("card-1")).toBe(false);
        expect(mock.memberships.get("deck-1")?.has("card-1")).toBe(false);
        expect(mock.blocks.get("block-1")?.attrs["custom-riff-affordance"]).toBeUndefined();
        expect(mock.blocks.get("block-1")?.attrs["custom-existing"]).toBe("keep");
        const afterRollback = JSON.parse(mock.files.get(LV_CARDS_BACKUP_FILE)!);
        expect(afterRollback.entries[0].status).toBe("rolledBack");
        const idempotent = await handler({ action: "rollback_create_card", rollbackToken: confirm.data.rollbackToken });
        expect(idempotent.ok).toBe(false);
        expect(idempotent.error.code).toBe("ROLLBACK_TOKEN_INVALID");
    });

    it("create_card from content creates a dedicated card document and rollback deletes it", async () => {
        const mock = createMockKernel({
            settings: { mcpWritesEnabled: true, targetNotebookId: "nb-1" },
            decks: [{ id: "deck-1", name: "默认卡组" }],
            notebooks: [{ id: "nb-1", name: "测试本", closed: false, encrypted: false }],
        });
        const handler = createLvCardsHandler(mock.api);
        const preview = await handler({ action: "create_card", content: "问题二:: 答案二" });
        expect(preview.ok).toBe(true);
        expect(preview.data.preview.plan).toMatchObject({ sourceType: "content", notebookId: "nb-1", deck: { id: "deck-1" } });
        const confirm = await handler({
            action: "create_card",
            content: "问题二:: 答案二",
            dryRun: false,
            confirmToken: preview.data.confirmToken,
        });
        expect(confirm.ok).toBe(true);
        expect(confirm.data.result.created.docID).toBe("doc-1");
        expect(confirm.data.result.created.blockID).toBe("blk-1");
        expect(mock.blocks.get("blk-1")?.kramdown).toBe("问题二:: 答案二");
        expect(mock.memberships.get("deck-1")?.has("card-1")).toBe(true);
        expect(mock.calls.some((call) => call.path === "/api/filetree/createDocWithMd" && call.payload.notebook === "nb-1")).toBe(true);
        const rollback = await handler({ action: "rollback_create_card", rollbackToken: confirm.data.rollbackToken });
        expect(rollback.ok).toBe(true);
        expect(rollback.data.result.deletedDocID).toBe("doc-1");
        expect(mock.blocks.has("doc-1")).toBe(false);
        expect(mock.cards.has("card-1")).toBe(false);
    });

    it("write-backups 走 lv-bounded-log：只按条数保留最新 50 条，不带 TTL 误删活跃/陈旧记录", async () => {
        const mock = createMockKernel({
            settings: { mcpWritesEnabled: true, targetNotebookId: "nb-1" },
            decks: [{ id: "deck-1", name: "默认卡组" }],
            notebooks: [{ id: "nb-1", name: "测试本", closed: false, encrypted: false }],
        });
        // 60 条历史备份（createdAt 升序）中混入一条很旧且缺 createdAt 的 pending 活跃记录
        const seeded = Array.from({ length: 60 }, (_, i) => ({
            id: `old-${i}`,
            action: "create_card",
            createdAt: 1_000 + i,
            status: "done",
        }));
        seeded.push({ id: "pending-ancient", action: "create_card", createdAt: 1, status: "pending" } as any);
        seeded.push({ id: "pending-no-ts", action: "create_card", status: "pending" } as any);
        mock.files.set(LV_CARDS_BACKUP_FILE, JSON.stringify({ version: 1, entries: seeded }));

        const handler = createLvCardsHandler(mock.api);
        const preview = await handler({ action: "create_card", content: "问题三:: 答案三" });
        const confirm = await handler({
            action: "create_card",
            content: "问题三:: 答案三",
            dryRun: false,
            confirmToken: preview.data.confirmToken,
        });
        expect(confirm.ok).toBe(true);

        const saved = JSON.parse(mock.files.get(LV_CARDS_BACKUP_FILE)!) as { version: number; entries: any[] };
        expect(saved.entries).toHaveLength(50);
        // 新的这次写前备份一定在（verify 需要回读命中）
        const newest = saved.entries.find((e) => typeof e.createdAt === "number" && e.createdAt > 1_700_000_000_000);
        expect(newest).toBeTruthy();
        expect(newest.status).toBe("done");
        // 缺 createdAt 的活跃记录按「最新」保留，不因排在最前被裁掉
        expect(saved.entries.some((e) => e.id === "pending-no-ts")).toBe(true);
        // 按 createdAt 保留最新：最老的 old-0 被裁，old-59 保留（没有 TTL，陈旧但较新的记录仍在）
        expect(saved.entries.some((e) => e.id === "old-0")).toBe(false);
        expect(saved.entries.some((e) => e.id === "old-59")).toBe(true);
    });

    it("write-backups 不按时间淘汰：仅有陈旧记录时全部保留（不传 TTL）", async () => {
        const mock = createMockKernel({
            settings: { mcpWritesEnabled: true, targetNotebookId: "nb-1" },
            decks: [{ id: "deck-1", name: "默认卡组" }],
            notebooks: [{ id: "nb-1", name: "测试本", closed: false, encrypted: false }],
        });
        const ancient = [
            { id: "ancient-pending", action: "create_card", createdAt: 1, status: "pending" },
            { id: "ancient-rollback", action: "create_card", createdAt: 2, status: "pending" },
        ];
        mock.files.set(LV_CARDS_BACKUP_FILE, JSON.stringify({ version: 1, entries: ancient }));
        const handler = createLvCardsHandler(mock.api);
        const preview = await handler({ action: "create_card", content: "问题四:: 答案四" });
        const confirm = await handler({
            action: "create_card",
            content: "问题四:: 答案四",
            dryRun: false,
            confirmToken: preview.data.confirmToken,
        });
        expect(confirm.ok).toBe(true);
        const saved = JSON.parse(mock.files.get(LV_CARDS_BACKUP_FILE)!) as { entries: any[] };
        expect(saved.entries.length).toBe(3);
        expect(saved.entries.some((e) => e.id === "ancient-pending")).toBe(true);
        expect(saved.entries.some((e) => e.id === "ancient-rollback")).toBe(true);
    });

    it("rechecks write switch at confirm time and rejects unknown rollback tokens", async () => {
        const mock = createMockKernel({
            settings: { mcpWritesEnabled: true },
            blocks: { "block-1": { kramdown: "问题三:: 答案三" } },
        });
        const handler = createLvCardsHandler(mock.api);
        const preview = await handler({ action: "create_card", sourceBlockId: "block-1" });
        expect(preview.ok).toBe(true);
        mock.files.set(LV_CARDS_SETTINGS_FILE, JSON.stringify({ mcpWritesEnabled: false }));
        const confirm = await handler({
            action: "create_card",
            sourceBlockId: "block-1",
            dryRun: false,
            confirmToken: preview.data.confirmToken,
        });
        expect(confirm).toMatchObject({ ok: false, error: { code: "MCP_WRITES_DISABLED" } });
        expect(mock.mutationCalls()).toEqual([]);
        mock.files.set(LV_CARDS_SETTINGS_FILE, JSON.stringify({ mcpWritesEnabled: true }));
        const missingRollback = await handler({ action: "rollback_create_card", rollbackToken: "lvrb_unknown" });
        expect(missingRollback).toMatchObject({ ok: false, error: { code: "ROLLBACK_TOKEN_INVALID" } });
        const missingToken = await handler({ action: "rollback_create_card", rollbackToken: "" });
        expect(missingToken).toMatchObject({ ok: false, error: { code: "INVALID_ARGUMENT" } });
    });

    it("user setting mcpWritesEnabled defaults false and accepts explicit true", () => {
        expect(defaultSettings().mcpWritesEnabled).toBe(false);
        expect(normalizeSettings({}).mcpWritesEnabled).toBe(false);
        expect(normalizeSettings({ mcpWritesEnabled: true }).mcpWritesEnabled).toBe(true);
        expect(normalizeSettings({ mcpWritesEnabled: "not-a-boolean" }).mcpWritesEnabled).toBe(false);
    });

    it("rejects create_card when both/neither sourceBlockId and content are provided", async () => {
        const mock = createMockKernel({ settings: { mcpWritesEnabled: true }, blocks: { "block-1": { kramdown: "x" } } });
        const handler = createLvCardsHandler(mock.api);
        expect(await handler({ action: "create_card", dryRun: true })).toMatchObject({ ok: false, error: { code: "invalid_arguments" } });
        expect(await handler({ action: "create_card", sourceBlockId: "block-1", content: "y", dryRun: true })).toMatchObject({ ok: false, error: { code: "invalid_arguments" } });
        expect(mock.calls).toEqual([]);
    });

    it("rejects create_card when source block already has a card or deck is missing", async () => {
        const mock = createMockKernel({
            settings: { mcpWritesEnabled: true },
            blocks: { "block-1": { kramdown: "已有卡" }, "block-2": { kramdown: "新块" } },
            decks: [{ id: "deck-1", name: "默认卡组" }],
            cards: [{ card: { id: "card-existing", sourceID: "src-existing" }, sourceBlockID: "block-1", sourceType: "block" }],
        });
        const handler = createLvCardsHandler(mock.api);
        const dup = await handler({ action: "create_card", sourceBlockId: "block-1" });
        expect(dup).toMatchObject({ ok: false, error: { code: "already_has_card" } });
        const noDeck = await handler({ action: "create_card", sourceBlockId: "block-2", deckName: "不存在的卡组" });
        expect(noDeck).toMatchObject({ ok: false, error: { code: "deck_not_found" } });
        expect(mock.mutationCalls()).toEqual([]);
    });

    it("enforces strict target notebook policy for content creation (no implicit first notebook)", async () => {
        const mock = createMockKernel({
            settings: { mcpWritesEnabled: true },
            notebooks: [
                { id: "nb-1", name: "目标本", closed: false, encrypted: false },
                { id: "nb-2", name: "另一本", closed: false, encrypted: false },
                { id: "nb-closed", name: "已关闭", closed: true, encrypted: false },
                { id: "nb-encrypted", name: "加密本", closed: false, encrypted: true },
            ],
        });
        const handler = createLvCardsHandler(mock.api);
        const missing = await handler({ action: "create_card", content: "题目甲:: 答案甲" });
        expect(missing).toMatchObject({ ok: false, error: { code: "notebook_required" } });

        const explicit = await handler({ action: "create_card", content: "题目甲:: 答案甲", notebookId: "nb-2" });
        expect(explicit.ok).toBe(true);
        expect(explicit.data.preview.plan).toMatchObject({
            sourceType: "content",
            notebookId: "nb-2",
            notebookName: "另一本",
            notebookSource: "explicit",
        });

        const badExplicit = await handler({ action: "create_card", content: "题目甲:: 答案甲", notebookId: "nb-closed" });
        expect(badExplicit).toMatchObject({ ok: false, error: { code: "notebook_not_allowed" } });

        mock.files.set(LV_CARDS_SETTINGS_FILE, JSON.stringify({ mcpWritesEnabled: true, targetNotebookId: "nb-1" }));
        const configured = await handler({ action: "create_card", content: "题目甲:: 答案甲" });
        expect(configured.ok).toBe(true);
        expect(configured.data.preview.plan).toMatchObject({ notebookId: "nb-1", notebookSource: "configured-target" });

        const mismatched = await handler({ action: "create_card", content: "题目甲:: 答案甲", notebookId: "nb-2" });
        expect(mismatched).toMatchObject({ ok: false, error: { code: "notebook_not_allowed" } });
        const sameExplicit = await handler({ action: "create_card", content: "题目甲:: 答案甲", notebookId: "nb-1" });
        expect(sameExplicit.ok).toBe(true);
        expect(sameExplicit.data.preview.plan.notebookSource).toBe("configured-target");

        mock.files.set(LV_CARDS_SETTINGS_FILE, JSON.stringify({ mcpWritesEnabled: true, targetNotebookId: "nb-encrypted" }));
        const unavailable = await handler({ action: "create_card", content: "题目甲:: 答案甲" });
        expect(unavailable).toMatchObject({ ok: false, error: { code: "target_notebook_unavailable" } });
        expect(mock.mutationCalls()).toEqual([]);
        expect(mock.broadcastCalls).toEqual([]);
    });

    it("validates source blocks through the flashcard entry gate before preview", async () => {
        const mock = createMockKernel({
            settings: { mcpWritesEnabled: true },
            blocks: {
                "block-plain": { kramdown: "只有问题没有答案" },
                "block-excluded": { kramdown: "问题甲:: 答案甲", attrs: { "data-flashcard-source": "false" } },
                "block-exam-ok": {
                    kramdown: "单选题目？\nA. 甲\nB. 乙",
                    attrs: { "custom-exam-type": "single", "custom-exam-answer": "B" },
                },
                "block-exam-bad": {
                    kramdown: "单选题目？\nA. 甲\nB. 乙",
                    attrs: { "custom-exam-type": "single" },
                },
            },
        });
        const handler = createLvCardsHandler(mock.api);
        const plain = await handler({ action: "create_card", sourceBlockId: "block-plain" });
        expect(plain).toMatchObject({ ok: false, error: { code: "invalid_card" } });
        const excluded = await handler({ action: "create_card", sourceBlockId: "block-excluded" });
        expect(excluded).toMatchObject({ ok: false, error: { code: "invalid_card" } });
        const examBad = await handler({ action: "create_card", sourceBlockId: "block-exam-bad" });
        expect(examBad).toMatchObject({ ok: false, error: { code: "invalid_card" } });
        const examOk = await handler({ action: "create_card", sourceBlockId: "block-exam-ok" });
        expect(examOk.ok).toBe(true);
        expect(examOk.data.preview.plan).toMatchObject({ sourceType: "block", template: "source_block", sourceBlockId: "block-exam-ok" });
        expect(examOk.data.preview.plan.validation.entryGate).toBe("passed");
        const templateWithBlock = await handler({ action: "create_card", sourceBlockId: "block-exam-ok", template: "qa" });
        expect(templateWithBlock).toMatchObject({ ok: false, error: { code: "invalid_arguments" } });
        expect(mock.mutationCalls()).toEqual([]);
    });

    it("rejects exact/near-duplicate candidates before preview (content and block paths)", async () => {
        const question = "弗洛伊德提出的精神分析学派核心观点是什么？";
        const mock = createMockKernel({
            settings: { mcpWritesEnabled: true, targetNotebookId: "nb-1" },
            blocks: {
                "block-dup": { kramdown: `${question}:: 潜意识、人格结构理论` },
                "block-near": { kramdown: `${question}:: 潜意识与人格结构学说` },
                "block-unique": { kramdown: "牛顿第一定律的内容是什么？:: 惯性定律" },
            },
            cards: [{
                card: { id: "card-existing", sourceID: "src-existing" },
                sourceType: "block",
                sourceBlockID: "block-existing",
                sourceTitle: `${question}:: 潜意识、人格结构理论`,
                reviewState: { state: "new", due: 1, reps: 0, lapses: 0, suspended: false },
            }],
        });
        const handler = createLvCardsHandler(mock.api);
        const exact = await handler({ action: "create_card", content: `${question} :: 潜意识、人格结构理论！` });
        expect(exact).toMatchObject({ ok: false, error: { code: "duplicate_card" } });
        const near = await handler({ action: "create_card", content: `${question}:: 潜意识与人格结构学说` });
        expect(near).toMatchObject({ ok: false, error: { code: "near_duplicate" } });
        const unique = await handler({ action: "create_card", content: "牛顿第一定律的内容是什么？:: 惯性定律" });
        expect(unique.ok).toBe(true);
        expect(unique.data.preview.plan.validation.duplicateCheck).toMatchObject({ scanned: 1, exactDuplicates: 0, nearDuplicates: 0, truncated: false });

        const blockExact = await handler({ action: "create_card", sourceBlockId: "block-dup" });
        expect(blockExact).toMatchObject({ ok: false, error: { code: "duplicate_card" } });
        const blockNear = await handler({ action: "create_card", sourceBlockId: "block-near" });
        expect(blockNear).toMatchObject({ ok: false, error: { code: "near_duplicate" } });
        const blockUnique = await handler({ action: "create_card", sourceBlockId: "block-unique" });
        expect(blockUnique.ok).toBe(true);
        expect(mock.mutationCalls()).toEqual([]);
        expect(mock.broadcastCalls).toEqual([]);
    });

    it("structured choice create_card normalizes answer, writes attrs before source, broadcasts create/rollback and deletes doc", async () => {
        const mock = createMockKernel({
            settings: { mcpWritesEnabled: true, targetNotebookId: "nb-1" },
            decks: [{ id: "deck-1", name: "默认卡组" }],
        });
        const handler = createLvCardsHandler(mock.api);
        const args = {
            action: "create_card",
            template: "choice",
            examType: "single",
            content: "地球绕太阳公转一周大约需要多长时间？",
            options: ["A. 1 天", "B. 365 天", "C. 10 年"],
            answerKeys: "答案：b",
            analysis: "公转周期约一年",
            dryRun: true,
        };
        const preview = await handler(args);
        expect(preview.ok).toBe(true);
        expect(preview.data.preview.plan).toMatchObject({
            sourceType: "content",
            template: "choice",
            examType: "single",
            cardKind: "single",
            cardCount: 1,
            notebookId: "nb-1",
            deck: { id: "deck-1", name: "默认卡组" },
            normalized: { examType: "single", options: ["1 天", "365 天", "10 年"], answer: "B", analysis: "公转周期约一年" },
            validation: { entryGate: "passed", duplicateCheck: { scanned: 0, exactDuplicates: 0, nearDuplicates: 0 } },
        });
        expect(preview.data.preview.plan.blocks[0].attrs).toEqual({
            "custom-exam-type": "single",
            "custom-exam-answer": "B",
            "custom-exam-analysis": "公转周期约一年",
        });
        expect(mock.mutationCalls()).toEqual([]);
        expect(mock.broadcastCalls).toEqual([]);

        const { dryRun: _dryRun, ...confirmArgs } = args;
        const confirm = await handler({ ...confirmArgs, dryRun: false, confirmToken: preview.data.confirmToken });
        expect(confirm.ok).toBe(true);
        expect(confirm.data.result.created).toMatchObject({ docID: "doc-1", blockID: "blk-1", cardIDs: ["card-1"], sourceIDs: ["src-1"] });
        expect(confirm.data.readback.blocks).toEqual([{
            blockID: "blk-1",
            attrs: { "custom-exam-type": "single", "custom-exam-answer": "B", "custom-exam-analysis": "公转周期约一年" },
        }]);
        expect(mock.blocks.get("blk-1")?.attrs).toMatchObject({ "custom-exam-type": "single", "custom-exam-answer": "B" });
        expect(mock.memberships.get("deck-1")?.has("card-1")).toBe(true);
        const callPaths = mock.calls.map((call) => call.path);
        const setAttrsAt = callPaths.indexOf("/api/attr/setBlockAttrs");
        const quickSourceAt = callPaths.indexOf("/api/flashcard/createQuickSources");
        expect(setAttrsAt).toBeGreaterThan(-1);
        expect(quickSourceAt).toBeGreaterThan(setAttrsAt);
        expect(confirm.data.result.broadcast).toEqual({ event: MCP_CARDS_CHANGED_EVENT, sent: true });
        expect(mock.broadcastCalls).toHaveLength(1);
        expect(mock.broadcastCalls[0]).toMatchObject({
            event: MCP_CARDS_CHANGED_EVENT,
            notice: { schema: 1, source: "mcp", action: "create_card", cardIDs: ["card-1"], sourceIDs: ["src-1"], deckID: "deck-1", blockIDs: ["blk-1"], docID: "doc-1" },
        });

        const rollback = await handler({ action: "rollback_create_card", rollbackToken: confirm.data.rollbackToken });
        expect(rollback.ok).toBe(true);
        expect(rollback.data.result).toMatchObject({ rolledBack: true, deletedDocID: "doc-1", removedCardIDs: ["card-1"], removedSourceIDs: ["src-1"] });
        expect(rollback.data.result.broadcast).toEqual({ event: MCP_CARDS_CHANGED_EVENT, sent: true });
        expect(mock.broadcastCalls).toHaveLength(2);
        expect(mock.broadcastCalls[1].notice).toMatchObject({ action: "rollback_create_card", cardIDs: ["card-1"], deckID: "deck-1", docID: "doc-1" });
        expect(mock.blocks.has("doc-1")).toBe(false);
        expect(mock.blocks.has("blk-1")).toBe(false);
    });

    it("rejects invalid structured card args with precise codes before any write or broadcast", async () => {
        const mock = createMockKernel({
            settings: { mcpWritesEnabled: true, targetNotebookId: "nb-1" },
        });
        const handler = createLvCardsHandler(mock.api);
        const cases: Array<[Record<string, any>, string]> = [
            [{ examType: "single", content: "题干", options: ["仅一个"], answerKeys: "A" }, "choice_options_required"],
            [{ examType: "single", content: "题干", options: Array.from({ length: 11 }, (_, i) => `选项${i}`), answerKeys: "A" }, "choice_options_too_many"],
            [{ examType: "single", content: "题干", options: ["甲", "乙"], answerKeys: "AB" }, "single_choice_needs_one_key"],
            [{ examType: "single", content: "题干", options: ["甲", "乙"], answerKeys: "C" }, "answer_key_out_of_range"],
            [{ examType: "multiple", content: "题干", options: ["甲", "乙", "丙"], answerKeys: "A" }, "multiple_choice_needs_two_keys"],
            [{ examType: "judge", content: "判断题", judgeAnswer: "不确定" }, "invalid_judge_answer"],
            [{ examType: "judge", content: "判断题", judgeAnswer: true, options: ["甲"] }, "options_not_allowed"],
            [{ examType: "fill", content: "填空题", answerKeys: "   " }, "missing_answer"],
            [{ examType: "essay", content: "题干", answerKeys: "A" }, "INVALID_ARGUMENT"],
            [{ template: "choice", content: "题干" }, "exam_type_required"],
            [{ template: "qa", content: "题干", back: "答案", examType: "single" }, "exam_type_template_mismatch"],
        ];
        for (const [extra, code] of cases) {
            const res = await handler({ action: "create_card", ...extra });
            expect(res, JSON.stringify(extra)).toMatchObject({ ok: false, error: { code } });
        }
        expect(mock.mutationCalls()).toEqual([]);
        expect(mock.broadcastCalls).toEqual([]);
    });

    it("template qa/cloze previews mirror frontend serializers and set attrs on confirm", async () => {
        const mock = createMockKernel({
            settings: { mcpWritesEnabled: true, targetNotebookId: "nb-1" },
        });
        const handler = createLvCardsHandler(mock.api);
        const qaPreview = await handler({ action: "create_card", template: "qa", content: "什么是哈希表？", back: "通过散列函数把键映射到值的数据结构。" });
        expect(qaPreview.ok).toBe(true);
        expect(qaPreview.data.preview.plan).toMatchObject({
            template: "qa",
            blocks: [{
                index: 0,
                attrs: { "custom-riff-title": "什么是哈希表？", "custom-lv-card-type": "qa" },
            }],
        });
        const qaConfirm = await handler({
            action: "create_card",
            template: "qa",
            content: "什么是哈希表？",
            back: "通过散列函数把键映射到值的数据结构。",
            dryRun: false,
            confirmToken: qaPreview.data.confirmToken,
        });
        expect(qaConfirm.ok).toBe(true);
        expect(mock.blocks.get("blk-1")?.kramdown).toBe("通过散列函数把键映射到值的数据结构。");
        expect(mock.blocks.get("blk-1")?.attrs).toMatchObject({ "custom-riff-title": "什么是哈希表？", "custom-lv-card-type": "qa" });

        const clozePreview = await handler({ action: "create_card", template: "cloze", content: "细胞有氧呼吸的主要场所是____。", back: "线粒体" });
        expect(clozePreview.ok).toBe(true);
        expect(clozePreview.data.preview.plan.blocks[0].preview).toBe("细胞有氧呼吸的主要场所是==线粒体==。");
        const clozeConfirm = await handler({
            action: "create_card",
            template: "cloze",
            content: "细胞有氧呼吸的主要场所是____。",
            back: "线粒体",
            dryRun: false,
            confirmToken: clozePreview.data.confirmToken,
        });
        expect(clozeConfirm.ok).toBe(true);
        expect(mock.blocks.get("blk-2")?.kramdown).toBe("细胞有氧呼吸的主要场所是==线粒体==。");
        expect(mock.broadcastCalls).toHaveLength(2);
        expect(mock.broadcastCalls.every((item) => item.notice.action === "create_card")).toBe(true);

        const seqPreview = await handler({ action: "create_card", template: "sequence", content: "敏捷价值观", back: "个体和互动\n工作的软件\n响应变化" });
        expect(seqPreview.ok).toBe(true);
        expect(seqPreview.data.preview.plan.blocks[0].attrs).toEqual({ "custom-lv-card-type": "sequence", "custom-riff-title": "敏捷价值观" });
    });

    it("template dual creates two cards in one document, broadcasts both IDs, and rollback removes document/cards", async () => {
        const mock = createMockKernel({
            settings: { mcpWritesEnabled: true, targetNotebookId: "nb-1" },
            decks: [{ id: "deck-1", name: "默认卡组" }],
        });
        const handler = createLvCardsHandler(mock.api);
        const preview = await handler({ action: "create_card", template: "dual", content: "HTTP ::: 超文本传输协议" });
        expect(preview.ok).toBe(true);
        expect(preview.data.preview.plan).toMatchObject({ template: "dual", cardKind: "dual", cardCount: 2, sourceType: "content" });
        expect(preview.data.preview.plan.blocks).toHaveLength(2);
        expect(preview.data.preview.plan.blocks[0].attrs).toMatchObject({ "custom-lv-dual-direction": "forward", "custom-lv-dual-variant": "lv-dual:forward" });
        expect(preview.data.preview.plan.blocks[1].attrs).toMatchObject({ "custom-lv-dual-direction": "reverse", "custom-lv-dual-variant": "lv-dual:reverse" });
        expect(mock.mutationCalls()).toEqual([]);

        const confirm = await handler({
            action: "create_card",
            template: "dual",
            content: "HTTP ::: 超文本传输协议",
            dryRun: false,
            confirmToken: preview.data.confirmToken,
        });
        expect(confirm.ok).toBe(true);
        expect(confirm.data.result.created).toMatchObject({
            docID: "doc-1",
            blockID: "blk-1",
            blockIDs: ["blk-1", "blk-2"],
            cardIDs: ["card-1", "card-2"],
            sourceIDs: ["src-1", "src-2"],
        });
        expect(confirm.data.readback.cards).toEqual([
            { cardID: "card-1", found: true },
            { cardID: "card-2", found: true },
        ]);
        expect(mock.blocks.get("blk-1")?.attrs).toMatchObject({ "custom-lv-dual-card": "true", "custom-lv-dual-direction": "forward" });
        expect(mock.blocks.get("blk-2")?.attrs).toMatchObject({ "custom-lv-dual-card": "true", "custom-lv-dual-direction": "reverse" });
        expect([...(mock.memberships.get("deck-1") ?? [])].sort()).toEqual(["card-1", "card-2"]);
        const quickSourceCall = mock.calls.find((call) => call.path === "/api/flashcard/createQuickSources");
        expect(quickSourceCall?.payload.blockIDs).toEqual(["blk-1", "blk-2"]);
        expect(mock.broadcastCalls).toHaveLength(1);
        expect(mock.broadcastCalls[0].notice).toMatchObject({ action: "create_card", cardIDs: ["card-1", "card-2"], blockIDs: ["blk-1", "blk-2"], deckID: "deck-1" });

        const rollback = await handler({ action: "rollback_create_card", rollbackToken: confirm.data.rollbackToken });
        expect(rollback.ok).toBe(true);
        expect(rollback.data.result).toMatchObject({ rolledBack: true, deletedDocID: "doc-1", removedCardIDs: ["card-1", "card-2"], removedSourceIDs: ["src-1", "src-2"] });
        expect(mock.cards.size).toBe(0);
        expect(mock.blocks.has("blk-2")).toBe(false);
        expect(mock.broadcastCalls).toHaveLength(2);
        expect(mock.broadcastCalls[1].notice).toMatchObject({ action: "rollback_create_card", cardIDs: ["card-1", "card-2"] });
    });

    it("sourceBlockId path fail-closes on encrypted, closed, or missing notebook", async () => {
        const mock = createMockKernel({
            settings: { mcpWritesEnabled: true },
            notebooks: [
                { id: "nb-open", name: "普通本", closed: false, encrypted: false },
                { id: "nb-enc", name: "加密本", closed: false, encrypted: true },
                { id: "nb-closed", name: "关闭本", closed: true, encrypted: false },
            ],
            blocks: {
                "block-open": { kramdown: "允许来源:: 答案" },
                "block-enc": { kramdown: "加密来源:: 答案" },
                "block-closed": { kramdown: "关闭来源:: 答案" },
                "block-missing": { kramdown: "缺失来源:: 答案" },
            },
            blockNotebooks: {
                "block-open": "nb-open",
                "block-enc": "nb-enc",
                "block-closed": "nb-closed",
                "block-missing": "nb-not-exist",
            },
        });
        const handler = createLvCardsHandler(mock.api);
        for (const id of ["block-enc", "block-closed", "block-missing"]) {
            const res = await handler({ action: "create_card", sourceBlockId: id, dryRun: true });
            expect(res, id).toMatchObject({ ok: false, error: { code: "source_notebook_blocked" } });
        }
        const allowed = await handler({ action: "create_card", sourceBlockId: "block-open", dryRun: true });
        expect(allowed.ok).toBe(true);
        expect(allowed.data.preview.plan).toMatchObject({ sourceType: "block", sourceBlockId: "block-open" });
        expect(mock.mutationCalls()).toEqual([]);
    });

    it("never persists plaintext rollbackToken in backup journal/response and fails closed when backup record is missing", async () => {
        const mock = createMockKernel({
            settings: { mcpWritesEnabled: true },
            blocks: { "block-1": { kramdown: "问题甲:: 答案甲" } },
        });
        const handler = createLvCardsHandler(mock.api);
        const preview = await handler({ action: "create_card", sourceBlockId: "block-1", dryRun: true });
        const confirm = await handler({ action: "create_card", sourceBlockId: "block-1", dryRun: false, confirmToken: preview.data.confirmToken });
        expect(confirm.ok).toBe(true);
        const journal = JSON.parse(mock.files.get(LV_CARDS_BACKUP_FILE)!);
        expect(journal.entries[0]).not.toHaveProperty("rollbackToken");
        expect(confirm.data.backup).not.toHaveProperty("rollbackToken");
        expect(confirm.data.result).not.toHaveProperty("rollbackToken");
        const def = createLvCardsCapabilityDefinition(mock.api);
        const rollbackFn = def.actions.create_card.rollback;
        expect(typeof rollbackFn).toBe("function");
        await expect(rollbackFn!({}, {} as any, {
            action: "create_card",
            rollbackToken: "rb_missing_backup",
            result: null,
            createdAt: 0,
            used: false,
            rolledBack: false,
        })).rejects.toMatchObject({ code: "rollback_token_not_found" });
    });

    it("write succeeds with broadcast.sent=false when rpc.broadcast throws, and confirm token expires after TTL", async () => {
        const mock = createMockKernel({
            settings: { mcpWritesEnabled: true },
            blocks: { "block-1": { kramdown: "问题一:: 答案一" } },
        });
        mock.api.rpc = {
            broadcast: async () => { throw new Error("broadcast unavailable"); },
        };
        const handler = createLvCardsHandler(mock.api);
        const preview = await handler({ action: "create_card", sourceBlockId: "block-1" });
        expect(preview.ok).toBe(true);
        const confirm = await handler({
            action: "create_card",
            sourceBlockId: "block-1",
            dryRun: false,
            confirmToken: preview.data.confirmToken,
        });
        expect(confirm.ok).toBe(true);
        expect(confirm.data.result.broadcast).toEqual({ event: MCP_CARDS_CHANGED_EVENT, sent: false });
        expect(mock.cards.size).toBe(1);
        const rollback = await handler({ action: "rollback_create_card", rollbackToken: confirm.data.rollbackToken });
        expect(rollback.ok).toBe(true);
        expect(rollback.data.result.broadcast).toEqual({ event: MCP_CARDS_CHANGED_EVENT, sent: false });
        expect(mock.cards.size).toBe(0);

        const mock2 = createMockKernel({
            settings: { mcpWritesEnabled: true },
            blocks: { "block-1": { kramdown: "问题二:: 答案二" } },
        });
        const handler2 = createLvCardsHandler(mock2.api);
        const nowSpy = vi.spyOn(Date, "now");
        try {
            nowSpy.mockReturnValue(1_800_000_000_000);
            const preview2 = await handler2({ action: "create_card", sourceBlockId: "block-1" });
            expect(preview2.ok).toBe(true);
            expect(preview2.data.expiresAt - 1_800_000_000_000).toBe(5 * 60 * 1000);
            nowSpy.mockReturnValue(1_800_000_000_000 + 5 * 60 * 1000 + 1);
            const expired = await handler2({
                action: "create_card",
                sourceBlockId: "block-1",
                dryRun: false,
                confirmToken: preview2.data.confirmToken,
            });
            expect(expired).toMatchObject({ ok: false, error: { code: "CONFIRM_TOKEN_INVALID" } });
            expect(mock2.cards.size).toBe(0);
            expect(mock2.broadcastCalls).toEqual([]);
        } finally {
            nowSpy.mockRestore();
        }
    });
});
