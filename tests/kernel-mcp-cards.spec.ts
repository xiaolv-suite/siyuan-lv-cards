import { describe, expect, it } from "vitest";
import {
    LV_CARDS_BACKUP_FILE,
    LV_CARDS_CAPABILITY_CONFIG,
    LV_CARDS_CAPABILITY_NAME,
    LV_CARDS_SETTINGS_FILE,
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
    const decks = (options.decks ?? [{ id: "deck-1", name: "默认卡组" }]).map((d) => ({ ...d }));
    const cards = new Map<string, Record<string, any>>();
    for (const card of options.cards ?? []) {
        cards.set(String(card.card?.id ?? card.id), card);
    }
    const memberships = new Map<string, Set<string>>();
    const calls: Array<{ path: string; payload: any }> = [];
    let seq = 0;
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
                        if (predicate?.operator === "predicate" && predicate.field === "blockID" && predicate.comparator === "equal") {
                            values = values.filter((item) => item.sourceBlockID === predicate.value || item.card?.id === predicate.value);
                        } else if (predicate?.operator === "predicate" && predicate.field === "tagID") {
                            values = values.filter((item) => Array.isArray(item.effectiveTagIDs) && item.effectiveTagIDs.includes(predicate.value));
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
                        const blockID = `blk-${seq}`;
                        blocks.set(blockID, { kramdown: String(payload.markdown ?? ""), attrs: { id: blockID, updated: "1" } });
                        blocks.set(docID, { kramdown: "", attrs: { id: docID }, ...({} as any) });
                        return okResponse(docID);
                    }
                    case "/api/block/getChildBlocks": {
                        const id = String(payload.id ?? "");
                        if (!blocks.has(id)) return okResponse([]);
                        const child = [...blocks.keys()].find((key) => key.startsWith("blk-") && blocks.get(key)?.attrs?.id === key && id === `doc-${key.slice(4)}`);
                        return okResponse(child ? [{ id: child, type: "p" }] : []);
                    }
                    case "/api/filetree/removeDocByID": {
                        const id = String(payload.id ?? "");
                        if (!blocks.has(id)) return errResponse("doc not found");
                        blocks.delete(id);
                        for (const key of [...blocks.keys()]) {
                            if (key.startsWith("blk-") && id === `doc-${key.slice(4)}`) blocks.delete(key);
                        }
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
        cards,
        memberships,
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
        const registered: Array<{ name: string; config: Record<string, any>; handler: Function }> = [];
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
        expect(registered[0].config).toMatchObject(LV_CARDS_CAPABILITY_CONFIG);
        const schema = registered[0].config.inputSchema as any;
        expect(schema.additionalProperties).toBe(false);
        expect(schema.required).toEqual(["action"]);
        expect(schema.properties.action.enum).toEqual([
            "stats",
            "due_summary",
            "list_decks",
            "search_cards",
            "daily_task_markdown",
            "create_card",
            "rollback_create_card",
        ]);
        expect(registered[0].config.effects).toEqual({ localRead: true, localWrite: true });
        expect(registered[0].config.actionEffects.stats).toEqual({ localRead: true });
        expect(registered[0].config.actionEffects.create_card).toEqual({ localRead: true, localWrite: true });
        expect(registered[0].config.description).toContain("[read]");
        expect(registered[0].config.description).toContain("[write]");
        expect(registered[0].config.description).toContain("dryRun:true");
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
        expect(badAction).toMatchObject({ ok: false, code: "invalid_action" });
        const extra = await handler({ action: "stats", rawSql: "SELECT 1" });
        expect(extra).toMatchObject({ ok: false, code: "invalid_arguments" });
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
            expect(res.code).toBe("mcp_writes_disabled");
            expect(res.error).toContain("mcpWritesEnabled=true");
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
        expect(preview.dryRun).toBe(true);
        expect(preview.data.plan).toMatchObject({
            sourceType: "block",
            sourceBlockId: "block-1",
            preview: "问题一:: 答案一",
            deck: { id: "deck-1", name: "默认卡组" },
        });
        expect(preview.data.confirmToken).toMatch(/^lvconf_/);
        expect(mock.mutationCalls()).toEqual([]);
        expect(mock.files.has(LV_CARDS_BACKUP_FILE)).toBe(false);

        const missingToken = await handler({ action: "create_card", sourceBlockId: "block-1", deckId: "deck-1", dryRun: false });
        expect(missingToken).toMatchObject({ ok: false, code: "confirm_required" });
        expect(mock.mutationCalls()).toEqual([]);

        const wrongArgs = await handler({
            action: "create_card",
            sourceBlockId: "block-1",
            deckName: "默认卡组",
            dryRun: false,
            confirmToken: preview.data.confirmToken,
        });
        expect(wrongArgs).toMatchObject({ ok: false, code: "confirm_token_mismatch" });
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
        expect(confirm.dryRun).toBe(false);
        expect(confirm.data.created.cardIDs).toEqual(["card-1"]);
        expect(confirm.data.deck).toEqual({ id: "deck-1", name: "默认卡组" });
        expect(confirm.data.readback.cards).toEqual([{ cardID: "card-1", found: true }]);
        expect(confirm.data.rollbackToken).toMatch(/^lvrb_/);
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
        expect(replay).toMatchObject({ ok: false, code: "confirm_token_invalid" });

        const rollback = await handler({ action: "rollback_create_card", rollbackToken: confirm.data.rollbackToken });
        expect(rollback.ok).toBe(true);
        expect(rollback.data).toMatchObject({ rolledBack: true, removedCardIDs: ["card-1"], removedSourceIDs: ["src-1"], attrsRestored: true });
        expect(rollback.data.readback.cardsGone).toBe(true);
        expect(mock.cards.has("card-1")).toBe(false);
        expect(mock.memberships.get("deck-1")?.has("card-1")).toBe(false);
        expect(mock.blocks.get("block-1")?.attrs["custom-riff-affordance"]).toBeUndefined();
        expect(mock.blocks.get("block-1")?.attrs["custom-existing"]).toBe("keep");
        const afterRollback = JSON.parse(mock.files.get(LV_CARDS_BACKUP_FILE)!);
        expect(afterRollback.entries[0].status).toBe("rolledBack");
        const idempotent = await handler({ action: "rollback_create_card", rollbackToken: confirm.data.rollbackToken });
        expect(idempotent.ok).toBe(true);
        expect(idempotent.data.alreadyRolledBack).toBe(true);
    });

    it("create_card from content creates a dedicated card document and rollback deletes it", async () => {
        const mock = createMockKernel({
            settings: { mcpWritesEnabled: true },
            decks: [{ id: "deck-1", name: "默认卡组" }],
            notebooks: [{ id: "nb-1", name: "测试本", closed: false, encrypted: false }],
        });
        const handler = createLvCardsHandler(mock.api);
        const preview = await handler({ action: "create_card", content: "问题二:: 答案二" });
        expect(preview.ok).toBe(true);
        expect(preview.data.plan).toMatchObject({ sourceType: "content", notebookId: "nb-1", deck: { id: "deck-1" } });
        const confirm = await handler({
            action: "create_card",
            content: "问题二:: 答案二",
            dryRun: false,
            confirmToken: preview.data.confirmToken,
        });
        expect(confirm.ok).toBe(true);
        expect(confirm.data.created.docID).toBe("doc-1");
        expect(confirm.data.created.blockID).toBe("blk-1");
        expect(mock.blocks.get("blk-1")?.kramdown).toBe("问题二:: 答案二");
        expect(mock.memberships.get("deck-1")?.has("card-1")).toBe(true);
        expect(mock.calls.some((call) => call.path === "/api/filetree/createDocWithMd" && call.payload.notebook === "nb-1")).toBe(true);
        const rollback = await handler({ action: "rollback_create_card", rollbackToken: confirm.data.rollbackToken });
        expect(rollback.ok).toBe(true);
        expect(rollback.data.deletedDocID).toBe("doc-1");
        expect(mock.blocks.has("doc-1")).toBe(false);
        expect(mock.cards.has("card-1")).toBe(false);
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
        expect(confirm).toMatchObject({ ok: false, code: "mcp_writes_disabled" });
        expect(mock.mutationCalls()).toEqual([]);
        mock.files.set(LV_CARDS_SETTINGS_FILE, JSON.stringify({ mcpWritesEnabled: true }));
        const missingRollback = await handler({ action: "rollback_create_card", rollbackToken: "lvrb_unknown" });
        expect(missingRollback).toMatchObject({ ok: false, code: "rollback_token_not_found" });
        const missingToken = await handler({ action: "rollback_create_card", rollbackToken: "" });
        expect(missingToken).toMatchObject({ ok: false, code: "invalid_arguments" });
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
        expect(await handler({ action: "create_card", dryRun: true })).toMatchObject({ ok: false, code: "invalid_arguments" });
        expect(await handler({ action: "create_card", sourceBlockId: "block-1", content: "y", dryRun: true })).toMatchObject({ ok: false, code: "invalid_arguments" });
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
        expect(dup).toMatchObject({ ok: false, code: "already_has_card" });
        const noDeck = await handler({ action: "create_card", sourceBlockId: "block-2", deckName: "不存在的卡组" });
        expect(noDeck).toMatchObject({ ok: false, code: "deck_not_found" });
        expect(mock.mutationCalls()).toEqual([]);
    });
});
