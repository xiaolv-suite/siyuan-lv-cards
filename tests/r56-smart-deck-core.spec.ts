import { describe, expect, it } from "vitest";
import {
    SMART_DECK_MAX_CONDITIONS,
    SMART_DECK_MAX_LIMIT,
    SMART_DECK_MAX_RULES,
    buildSmartDeckPreview,
    compileSmartDeckQuery,
    compileSmartDeckUserQuery,
    createEmptySmartDeck,
    createSmartDeckTemplate,
    expandSmartDeckDeckIDs,
    normalizeSmartDeck,
    normalizeSmartDecks,
    parseSmartDeckNativeQueryText,
    shuffleSmartDeckIDs,
    smartDeckHasFilter,
    validateSmartDeckForSave,
    validateSmartDeckNativeQuery,
} from "../src/core/smart-deck";
import { defaultSettings, normalizeSettings } from "../src/core/settings";

const NOW = 1_800_000_000_000;

function baseRule(overrides: Record<string, unknown> = {}) {
    return normalizeSmartDeck({
        id: "sd-test",
        name: "错题重练",
        scope: { decks: "all" },
        match: "all",
        conditions: [{ type: "lapses", op: "gte", value: 2 }],
        order: "dueAsc",
        limit: 30,
        createdAt: 1,
        updatedAt: 2,
        ...overrides,
    })!;
}

describe("R56 smart-deck core DSL", () => {
    it("normalize settings: smartDecks defaults [] and additive field round-trips", () => {
        expect(defaultSettings().smartDecks).toEqual([]);
        const normalized = normalizeSettings({
            smartDecks: [
                { id: "sd-1", name: " 错题重练 ", conditions: [{ type: "lapses", op: "gte", value: 2 }], limit: 9999 },
                { id: "sd-2", name: "无效", conditions: [{ type: "unknown" }] },
                "bad",
            ],
        });
        expect(normalized.smartDecks).toHaveLength(2);
        expect(normalized.smartDecks[0].name).toBe("错题重练");
        expect(normalized.smartDecks[0].limit).toBe(SMART_DECK_MAX_LIMIT);
        expect(normalized.smartDecks[1].conditions).toEqual([]);
        expect(normalizeSettings({}).smartDecks).toEqual([]);
    });

    it("normalization: drops invalid/empty conditions, clamps limits, caps counts, keeps tag/state/priority enums", () => {
        const dense = Array.from({ length: 20 }, (_, i) => ({ type: "lapses", op: "gte", value: i }));
        const rule = normalizeSmartDeck({
            id: "sd-x",
            name: "N".repeat(80),
            scope: { decks: Array.from({ length: 20 }, (_, i) => `deck-${i}`), includeChildren: true },
            conditions: [
                { type: "lapses", op: "lte", value: 500 },
                { type: "overdueDays", op: "gte", value: 9000 },
                { type: "reviewState", in: ["new", "invalid", "review"] },
                { type: "tags", mode: "none", tagIDs: Array.from({ length: 20 }, (_, i) => `tag-${i}`), includeChildren: true },
                { type: "priority", in: ["exam", "bogus", "unset"] },
                { type: "leech", value: false },
                { type: "tags", mode: "any", tagIDs: [] },
                ...dense,
            ],
            limit: 0,
            order: "random",
        })!;
        expect(rule.name.length).toBe(40);
        expect(rule.scope.decks).toHaveLength(12);
        expect(rule.scope.includeChildren).toBe(true);
        expect(rule.conditions).toHaveLength(SMART_DECK_MAX_CONDITIONS);
        expect(rule.conditions[0]).toEqual({ type: "lapses", op: "lte", value: 100 });
        expect(rule.conditions[1]).toEqual({ type: "overdueDays", op: "gte", value: 3650 });
        expect(rule.conditions[2]).toEqual({ type: "reviewState", in: ["new", "review"] });
        expect(rule.conditions[3]).toMatchObject({ type: "tags", mode: "none", includeChildren: true });
        expect((rule.conditions[3] as any).tagIDs).toHaveLength(10);
        expect(rule.conditions[4]).toEqual({ type: "priority", in: ["exam", "unset"] });
        expect(rule.conditions[5]).toEqual({ type: "leech", value: false });
        expect(rule.limit).toBe(1);
        expect(rule.order).toBe("random");
        expect(normalizeSmartDecks(Array.from({ length: 30 }, (_, i) => ({ ...rule, id: `sd-${i}` })))).toHaveLength(SMART_DECK_MAX_RULES);
        expect(normalizeSmartDecks([rule, rule])).toHaveLength(1);
    });

    it("validation: name and filter requirements; templates are valid", () => {
        expect(validateSmartDeckForSave({ name: "", scope: { decks: "all" }, conditions: [] })).toEqual(["nameRequired", "ruleRequired"]);
        expect(validateSmartDeckForSave({ name: "  ", scope: { decks: "all" }, conditions: [] })).toEqual(["nameRequired", "ruleRequired"]);
        expect(validateSmartDeckForSave({ name: "卡组", scope: { decks: ["rs-1"] }, conditions: [] })).toEqual([]);
        expect(smartDeckHasFilter({ scope: { decks: "all" }, conditions: [] })).toBe(false);
        for (const kind of ["lapses", "overdue", "reviewState"] as const) {
            const template = createSmartDeckTemplate(kind, NOW);
            expect(validateSmartDeckForSave(template)).toEqual([]);
            expect(template.name.length).toBeGreaterThan(0);
            expect(template.limit).toBeGreaterThan(0);
        }
        expect(createEmptySmartDeck(NOW).scope).toEqual({ decks: "all" });
    });

    it("compileSmartDeckQuery: user conditions + base eligibility → QueryAST v1", () => {
        const rule = baseRule({
            conditions: [
                { type: "overdueDays", op: "gte", value: 7 },
                { type: "lapses", op: "gte", value: 2 },
                { type: "reviewState", in: ["review", "relearning"] },
                { type: "tags", mode: "any", tagIDs: ["t1", "t2"], includeChildren: true },
                { type: "priority", in: ["exam", "high"] },
            ],
        });
        const base = compileSmartDeckQuery(rule, NOW, { baseEligibility: true });
        expect(base.version).toBe(1);
        expect(base.root.operator).toBe("and");
        const json = JSON.stringify(base.root);
        expect(json).toContain(`"field":"due","comparator":"lessOrEqual","value":${NOW - 7 * 86_400_000}`);
        expect(json).toContain(`"field":"due","comparator":"lessOrEqual","value":${NOW}`);
        expect(json).toContain('"field":"editLater","comparator":"equal","value":false');
        expect(json).toContain('"field":"suspended","comparator":"equal","value":false');
        expect(json).toContain('"field":"buried","comparator":"equal","value":false');
        expect(json).toContain('"field":"priority","comparator":"notEqual","value":"paused"');
        expect(json).toContain('"field":"lapses","comparator":"greaterOrEqual","value":2');
        expect(json).toContain('"field":"reviewState","comparator":"in","value":["review","relearning"]');
        expect(json).toContain('"operator":"or"');
        expect(json).toContain('"field":"tagID","comparator":"descendantOf","value":"t1"');
        const userOnly = compileSmartDeckUserQuery(rule);
        expect(JSON.stringify(userOnly.root)).not.toContain('"field":"editLater"');
        expect(JSON.stringify(userOnly.root)).not.toContain('"field":"suspended"');
        expect(JSON.stringify(userOnly.root)).not.toContain('"field":"buried"');
    });

    it("compileSmartDeckQuery: tags all/none and lapses eq/lte and no user conditions → matchAll user query", () => {
        expect(JSON.stringify(compileSmartDeckQuery(baseRule({ conditions: [{ type: "tags", mode: "all", tagIDs: ["a", "b"] }] }), NOW, { baseEligibility: false }).root))
            .toContain('"operator":"and"');
        expect(JSON.stringify(compileSmartDeckQuery(baseRule({ conditions: [{ type: "tags", mode: "none", tagIDs: ["a"] }] }), NOW, { baseEligibility: false }).root))
            .toContain('"operator":"not"');
        expect(JSON.stringify(compileSmartDeckUserQuery(baseRule({ conditions: [{ type: "lapses", op: "eq", value: 3 }] })).root))
            .toContain('"comparator":"equal","value":3');
        expect(compileSmartDeckUserQuery(baseRule({ conditions: [] })).root).toEqual({ operator: "matchAll" });
    });

    it("expandSmartDeckDeckIDs expands children when requested and is bounded", () => {
        const parentMap = { child1: "root", child2: "root", grand: "child1", other: "x" };
        expect(expandSmartDeckDeckIDs({ decks: "all" }, parentMap)).toEqual([]);
        expect(expandSmartDeckDeckIDs({ decks: ["root"] }, parentMap)).toEqual(["root"]);
        expect(expandSmartDeckDeckIDs({ decks: ["root"], includeChildren: true }, parentMap)).toEqual(["root", "child1", "grand", "child2"]);
    });

    it("buildSmartDeckPreview: splits eligible/conflict/notDue and orders + limits cardIDs", () => {
        const rule = baseRule({ order: "dueAsc", limit: 2 });
        const preview = buildSmartDeckPreview({
            rule,
            now: NOW,
            matchedTotal: 7,
            baseTotal: 4,
            candidates: [
                { cardID: "c-later", due: NOW - 100, conflict: false },
                { cardID: "c-oldest", due: NOW - 900, conflict: false },
                { cardID: "c-mid", due: NOW - 500, conflict: false },
                { cardID: "c-conflict", due: NOW - 50, conflict: true },
            ],
        });
        expect(preview.eligibleCount).toBe(3);
        expect(preview.conflictCount).toBe(1);
        expect(preview.notDueCount).toBe(3);
        expect(preview.matchedTotal).toBe(7);
        expect(preview.sessionCardIDs).toEqual(["c-oldest", "c-mid"]);
        const desc = buildSmartDeckPreview({
            rule: baseRule({ order: "dueDesc", limit: 10 }),
            now: NOW,
            matchedTotal: 3,
            baseTotal: 3,
            candidates: [
                { cardID: "a", due: NOW - 10, conflict: false },
                { cardID: "b", due: NOW - 900, conflict: false },
            ],
        });
        expect(desc.sessionCardIDs).toEqual(["a", "b"]);
    });

    it("shuffleSmartDeckIDs is deterministic per seed and keeps members", () => {
        const ids = ["a", "b", "c", "d", "e", "f"];
        expect(shuffleSmartDeckIDs(ids, "seed-1")).toEqual(shuffleSmartDeckIDs(ids, "seed-1"));
        expect([...shuffleSmartDeckIDs(ids, "seed-1")].sort()).toEqual([...ids].sort());
    });

    it("T-P0-06 native query: validates SiYuan 3.9 Flashcard QueryAST contract", () => {
        const valid = validateSmartDeckNativeQuery({
            version: 1,
            root: {
                operator: "and",
                children: [
                    { operator: "predicate", field: "lapses", comparator: "greaterOrEqual", value: 2 },
                    { operator: "not", children: [{ operator: "predicate", field: "content", comparator: "contains", value: "药理" }] },
                    { operator: "predicate", field: "priority", comparator: "exists" },
                ],
            },
        });
        expect(valid.ok).toBe(true);
        if (valid.ok) {
            expect(valid.query.version).toBe(1);
            expect(JSON.stringify(valid.query.root)).toContain('"field":"lapses"');
        }

        expect(validateSmartDeckNativeQuery(null).ok).toBe(false);
        expect(validateSmartDeckNativeQuery({ version: 2, root: { operator: "matchAll" } }).ok).toBe(false);
        expect(validateSmartDeckNativeQuery({ version: 1, root: { operator: "xor", children: [] } }).ok).toBe(false);
        expect(validateSmartDeckNativeQuery({ version: 1, root: { operator: "predicate", field: "bogus", comparator: "equal", value: 1 } }).ok).toBe(false);
        expect(validateSmartDeckNativeQuery({ version: 1, root: { operator: "predicate", field: "content", comparator: "greater", value: 1 } }).ok).toBe(false);
        expect(validateSmartDeckNativeQuery({ version: 1, root: { operator: "predicate", field: "lapses", comparator: "in", value: [] } }).ok).toBe(false);
        expect(validateSmartDeckNativeQuery({ version: 1, root: { operator: "predicate", field: "lapses", comparator: "exists", value: 1 } }).ok).toBe(false);
        expect(validateSmartDeckNativeQuery({ version: 1, root: { operator: "matchAll", children: [{ operator: "matchAll" }] } }).ok).toBe(false);
        expect(validateSmartDeckNativeQuery({ version: 1, root: { operator: "and", children: [{ operator: "matchAll" }] } }).ok).toBe(false);
        expect(validateSmartDeckNativeQuery({ version: 1, root: { operator: "not", children: [] } }).ok).toBe(false);
        expect(parseSmartDeckNativeQueryText("not json").ok).toBe(false);
        expect(parseSmartDeckNativeQueryText('{"version":1,"root":{"operator":"matchAll"}}').ok).toBe(true);
    });

    it("T-P0-06 native query: round-trips in rules, counts as filter and merges into compiled base/user queries", () => {
        const nativeQuery = { version: 1 as const, root: { operator: "predicate", field: "content", comparator: "contains", value: "药理" } };
        const rule = normalizeSmartDeck({
            id: "sd-native",
            name: "原生 query 牌组",
            scope: { decks: "all" },
            conditions: [{ type: "lapses", op: "gte", value: 2 }],
            query: nativeQuery,
            order: "dueAsc",
            limit: 30,
            createdAt: 1,
            updatedAt: 2,
        })!;
        expect(rule.query).toEqual(nativeQuery);
        expect(smartDeckHasFilter({ scope: { decks: "all" }, conditions: [], query: nativeQuery })).toBe(true);
        expect(validateSmartDeckForSave({ name: "仅原生 query", scope: { decks: "all" }, conditions: [], query: nativeQuery })).toEqual([]);

        // 非法 query 在归一化时被丢弃而不是污染规则
        const normalizedInvalid = normalizeSmartDeck({
            id: "sd-bad-query",
            name: "bad",
            scope: { decks: "all" },
            conditions: [{ type: "lapses", op: "gte", value: 1 }],
            query: { version: 9, root: { operator: "matchAll" } },
        })!;
        expect(normalizedInvalid.query).toBeUndefined();

        const compiled = compileSmartDeckQuery(rule, NOW);
        expect(compiled.version).toBe(1);
        expect(compiled.root.operator).toBe("and");
        const json = JSON.stringify(compiled.root);
        expect(json).toContain('"field":"content","comparator":"contains","value":"药理"');
        expect(json).toContain('"field":"lapses","comparator":"greaterOrEqual","value":2');
        expect(json).toContain('"field":"suspended","comparator":"equal","value":false');
        const userOnly = compileSmartDeckUserQuery(rule);
        const userJson = JSON.stringify(userOnly.root);
        expect(userJson).toContain('"field":"content","comparator":"contains","value":"药理"');
        expect(userJson).not.toContain('"field":"suspended"');

        // 仅原生 query（无普通条件）也能编译进用户查询
        const onlyNative = compileSmartDeckUserQuery({ conditions: [], query: nativeQuery });
        expect(JSON.stringify(onlyNative.root)).toContain('"field":"content"');
    });
});
