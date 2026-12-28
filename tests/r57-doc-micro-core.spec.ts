import { afterEach, describe, expect, it, vi } from "vitest";
import {
    DOC_MICRO_COUNT_CAP,
    compileDocDueQuery,
    filterDocMicroQueue,
    normalizeDocMicroCount,
    resolveDocMicroEntryState,
    transitionDocMicroPhase,
} from "@/core/doc-micro-review";
import {
    getActiveReviewSession,
    getOtherActiveReviewSession,
    registerReviewSession,
    resetReviewSessionCoordinatorForTests,
    subscribeReviewSessionChange,
} from "@/api/review-session-coordinator";

describe("R57 doc micro review core", () => {
    it("normalizeDocMicroCount caps badge at 200 with 200+ label while keeping real eligible/conflict counts", () => {
        expect(DOC_MICRO_COUNT_CAP).toBe(200);
        const capped = normalizeDocMicroCount(250, 3);
        expect(capped).toMatchObject({
            eligibleCount: 250,
            conflictCount: 3,
            capped: true,
            badgeCount: 200,
            countLabel: "200+",
        });
        const exact = normalizeDocMicroCount(200, 0);
        expect(exact).toMatchObject({ capped: false, badgeCount: 200, countLabel: "200" });
        const small = normalizeDocMicroCount(5, 2);
        expect(small).toMatchObject({ eligibleCount: 5, conflictCount: 2, countLabel: "5" });
        const dirty = normalizeDocMicroCount(-3, Number.NaN);
        expect(dirty).toMatchObject({ eligibleCount: 0, conflictCount: 0, badgeCount: 0, countLabel: "0" });
        expect(normalizeDocMicroCount(10, 0, 5).countLabel).toBe("5+");
    });

    it("compileDocDueQuery builds rootID-scoped base-admission due query (no reviewSet / no writes)", () => {
        const query: any = compileDocDueQuery("doc-root-1", 1_800_000_000_000);
        expect(query.version).toBe(1);
        expect(query.root.operator).toBe("and");
        const children = query.root.children as any[];
        expect(children).toContainEqual({ operator: "predicate", field: "rootID", comparator: "equal", value: "doc-root-1" });
        expect(children).toContainEqual({ operator: "predicate", field: "due", comparator: "lessOrEqual", value: 1_800_000_000_000 });
        expect(children).toContainEqual({ operator: "predicate", field: "editLater", comparator: "equal", value: false });
        expect(children).toContainEqual({ operator: "predicate", field: "suspended", comparator: "equal", value: false });
        expect(children).toContainEqual({ operator: "predicate", field: "buried", comparator: "equal", value: false });
        expect(children).toContainEqual({ operator: "predicate", field: "priority", comparator: "notEqual", value: "paused" });
        expect(JSON.stringify(query)).not.toMatch(/reviewSet|startSession|membership/i);
    });

    it("filterDocMicroQueue omits rated and locally skipped cards while keeping kernel order", () => {
        const cards = [{ cardID: "a" }, { cardID: "b" }, { cardID: "c" }];
        expect(filterDocMicroQueue(cards, ["a"], ["c"]).map((c) => c.cardID)).toEqual(["b"]);
        expect(filterDocMicroQueue(cards, [], ["b"]).map((c) => c.cardID)).toEqual(["a", "c"]);
    });

    it("resolveDocMicroEntryState hides entry when disabled / non-V2 / no doc / encrypted / read-only, keeps visible but blocks when main active", () => {
        const base = { enabled: true, v2Active: true, hasActiveDoc: true, encrypted: false, readOnly: false, mainSessionActive: false };
        expect(resolveDocMicroEntryState({ ...base, enabled: false })).toEqual({ showBadge: false, canOpen: false, reason: "disabled" });
        expect(resolveDocMicroEntryState({ ...base, v2Active: false })).toEqual({ showBadge: false, canOpen: false, reason: "v2-inactive" });
        expect(resolveDocMicroEntryState({ ...base, hasActiveDoc: false }).showBadge).toBe(false);
        expect(resolveDocMicroEntryState({ ...base, encrypted: true })).toEqual({ showBadge: false, canOpen: false, reason: "encrypted" });
        expect(resolveDocMicroEntryState({ ...base, readOnly: true })).toEqual({ showBadge: false, canOpen: false, reason: "readonly" });
        expect(resolveDocMicroEntryState({ ...base, mainSessionActive: true })).toEqual({
            showBadge: true,
            canOpen: false,
            reason: "main-active",
        });
        expect(resolveDocMicroEntryState(base)).toEqual({ showBadge: true, canOpen: true, reason: "ok" });
    });

    it("transitionDocMicroPhase covers reveal/rate/next/done/conflict/close and ignores invalid transitions", () => {
        expect(transitionDocMicroPhase("loading", "loaded")).toBe("question");
        expect(transitionDocMicroPhase("question", "reveal")).toBe("revealed");
        expect(transitionDocMicroPhase("revealed", "rate")).toBe("submitting");
        expect(transitionDocMicroPhase("submitting", "rated")).toBe("question");
        expect(transitionDocMicroPhase("submitting", "done")).toBe("done");
        expect(transitionDocMicroPhase("loading", "conflict")).toBe("conflict");
        expect(transitionDocMicroPhase("question", "empty")).toBe("empty");
        expect(transitionDocMicroPhase("done", "close")).toBe("closed");
        expect(transitionDocMicroPhase("question", "rate")).toBe("question");
    });
});

describe("R57 review session coordinator", () => {
    afterEach(() => resetReviewSessionCoordinatorForTests());

    it("enforces single active normal session between main and doc-micro and notifies subscribers", () => {
        const seen: Array<string | null> = [];
        const unsub = subscribeReviewSessionChange(() => {
            seen.push(getActiveReviewSession("doc-micro")?.scopeKey ?? getActiveReviewSession("main")?.scopeKey ?? null);
        });
        registerReviewSession("main", { scopeKey: "all", reviewedIDs: ["c1"], skippedIDs: [] });
        expect(getOtherActiveReviewSession("doc-micro")?.owner).toBe("main");
        expect(getOtherActiveReviewSession("main")).toBeNull();
        registerReviewSession("doc-micro", { scopeKey: "doc:d1", reviewedIDs: [], skippedIDs: ["c2"], remainingCards: ["c3"] });
        expect(getOtherActiveReviewSession("main")?.owner).toBe("doc-micro");
        expect(getActiveReviewSession("doc-micro")).toMatchObject({ scopeKey: "doc:d1", skippedIDs: ["c2"] });
        registerReviewSession("doc-micro", null);
        expect(getOtherActiveReviewSession("main")).toBeNull();
        expect(seen).toEqual(["all", "doc:d1", "all"]);
        unsub();
        registerReviewSession("main", null);
        expect(seen).toEqual(["all", "doc:d1", "all"]);
    });

    it("snapshots are copied defensively on register", () => {
        const reviewed = ["c1"];
        registerReviewSession("doc-micro", { scopeKey: "doc:d", reviewedIDs: reviewed, skippedIDs: [] });
        reviewed.push("c2");
        expect(getActiveReviewSession("doc-micro")?.reviewedIDs).toEqual(["c1"]);
    });
});
