import { afterEach, describe, expect, it, vi } from "vitest";
import {
    checkAiEgressAllowed,
    resolveAiEgressDeps,
    resolveAiEgressHost,
    type AiEncryptedGateLike,
} from "../src/core/ai-egress-guard";
import { addDenyRule, emptyDenyList } from "../src/core/ai-source-deny";
import type { EncryptedCheckResult } from "../src/core/encrypted-notebook";

/** 假加密本门禁：只把登记在 encrypted 表里的块/本判为加密 */
function fakeGate(encryptedNotebooks: Record<string, string>, encryptedBlocks: Record<string, string> = {}): AiEncryptedGateLike {
    const hit = (notebookIDs: string[], blockedBlocks: string[] = []): EncryptedCheckResult => ({
        ok: notebookIDs.length === 0,
        notebookIDs,
        names: notebookIDs.map(id => encryptedNotebooks[id] ?? id),
        blockedBlockIDs: blockedBlocks,
    });
    return {
        async checkNotebook(notebookID) {
            return hit(encryptedNotebooks[notebookID] ? [notebookID] : []);
        },
        async checkBlocks(blockIDs) {
            const rows = blockIDs.filter(id => encryptedBlocks[id]);
            return hit([...new Set(rows.map(id => encryptedBlocks[id]))], rows);
        },
        isEncryptedNotebookID: (id: string) => Boolean(encryptedNotebooks[id]),
    };
}

afterEach(() => {
    delete (globalThis as any).__lvCardsPlugin;
});

describe("AI 外发门禁（加密本 + 禁止外发名单）", () => {
    it("加密笔记本内的块：拒绝外发并给出笔记本名", async () => {
        const result = await checkAiEgressAllowed(
            { blockIDs: ["blk-1"], label: "属性拟题" },
            {
                gate: fakeGate({ "nb-secret": "私密笔记" }, { "blk-1": "nb-secret" }),
                denyList: null,
                blockDocMap: async () => new Map([["blk-1", { rootID: "doc-1", notebookID: "nb-secret" }]]),
            },
        );
        expect(result.ok).toBe(false);
        expect(result.reason).toBe("encrypted");
        expect(result.message).toContain("私密笔记");
        expect(result.notebookIDs).toContain("nb-secret");
    });

    it("加密笔记本作为落点：拒绝（笔记本级判定，无需解析块）", async () => {
        const result = await checkAiEgressAllowed(
            { notebookIDs: ["nb-secret"] },
            { gate: fakeGate({ "nb-secret": "私密笔记" }), denyList: null },
        );
        expect(result.ok).toBe(false);
        expect(result.reason).toBe("encrypted");
    });

    it("禁止外发名单：文档级与笔记本级都阻断", async () => {
        const denyList = addDenyRule(addDenyRule(emptyDenyList(), "doc", "doc-stop", 1), "notebook", "nb-stop", 1);
        const byDoc = await checkAiEgressAllowed({ docIDs: ["doc-stop"] }, { gate: null, denyList });
        expect(byDoc.ok).toBe(false);
        expect(byDoc.reason).toBe("denied");
        const byNotebook = await checkAiEgressAllowed({ notebookIDs: ["nb-stop"] }, { gate: null, denyList });
        expect(byNotebook.ok).toBe(false);
        expect(byNotebook.reason).toBe("denied");
    });

    it("块 → 文档/笔记本解析后命中名单同样阻断（属性拟题只给块 id 也能拦住）", async () => {
        const denyList = addDenyRule(emptyDenyList(), "doc", "doc-stop", 1);
        const result = await checkAiEgressAllowed(
            { blockIDs: ["blk-9"] },
            {
                gate: null,
                denyList,
                blockDocMap: async () => new Map([["blk-9", { rootID: "doc-stop", notebookID: "nb-ok" }]]),
            },
        );
        expect(result.ok).toBe(false);
        expect(result.reason).toBe("denied");
    });

    it("普通块/普通笔记本放行", async () => {
        const result = await checkAiEgressAllowed(
            { blockIDs: ["blk-1"], notebookIDs: ["nb-open"] },
            {
                gate: fakeGate({ "nb-secret": "私密笔记" }),
                denyList: emptyDenyList(),
                blockDocMap: async () => new Map([["blk-1", { rootID: "doc-1", notebookID: "nb-open" }]]),
            },
        );
        expect(result.ok).toBe(true);
        expect(result.message).toBe("");
        expect(result.notebookIDs).toEqual(["nb-open"]);
    });

    it("块归属解析失败：放行并标记 check-failed（不因一次读失败阻断制卡）", async () => {
        const result = await checkAiEgressAllowed(
            { blockIDs: ["blk-1"] },
            {
                gate: fakeGate({}),
                denyList: emptyDenyList(),
                blockDocMap: async () => { throw new Error("SQL 失败"); },
            },
        );
        expect(result.ok).toBe(true);
        expect(result.reason).toBe("check-failed");
    });

    it("门禁未接线（无 gate 无名单）：放行，不做无谓 IO", async () => {
        const blockDocMap = vi.fn(async () => new Map());
        const result = await checkAiEgressAllowed({ blockIDs: ["blk-1"] }, { gate: null, denyList: null, blockDocMap });
        expect(result.ok).toBe(true);
        expect(result.reason).toBeUndefined();
        expect(blockDocMap).not.toHaveBeenCalled();
    });

    it("默认依赖回落到宿主单例（window.__lvCardsPlugin）", async () => {
        (globalThis as any).__lvCardsPlugin = {
            encryptedNotebooks: fakeGate({ "nb-secret": "宿主私密本" }),
            aiDenyList: emptyDenyList(),
        };
        expect(resolveAiEgressHost()).not.toBeNull();
        const deps = resolveAiEgressDeps();
        expect(deps.gate).not.toBeNull();
        const result = await checkAiEgressAllowed({ notebookIDs: ["nb-secret"] });
        expect(result.ok).toBe(false);
        expect(result.message).toContain("宿主私密本");
    });
});
