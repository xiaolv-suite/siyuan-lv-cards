import { beforeEach, describe, expect, it, vi } from "vitest";

const host = vi.hoisted(() => ({ post: vi.fn() }));
vi.mock("siyuan", () => ({ fetchSyncPost: host.post }));

import { appendBlock } from "@/api/siyuan";
import { validateCardEntry } from "@/core/card-entry-gate";
import { createExternalCardIntake } from "@/core/external-card-intake";

describe("12.40 数据安全回归：结构化答案门禁与零拷贝写前校验", () => {
    it("validateCardEntry：选择题答案只接受 A-J 合法字母集合，拒绝脏键/重复键/空答案", () => {
        const base = { blockID: "b1", markdown: "题干\nA. x\nB. y" };
        expect(validateCardEntry({ ...base, attrs: { "custom-exam-type": "single", "custom-exam-answer": "B" } }).ok).toBe(true);
        expect(validateCardEntry({ ...base, attrs: { "custom-exam-type": "single", "custom-exam-answer": "答案：B" } }).ok).toBe(true);
        expect(validateCardEntry({ ...base, attrs: { "custom-exam-type": "single", "custom-exam-answer": "AEB" } }).ok).toBe(false);
        expect(validateCardEntry({ ...base, attrs: { "custom-exam-type": "single", "custom-exam-answer": "" } }).ok).toBe(false);
        // 声明 custom-exam-type 后答案空/脏，即使正文带 ==正确答案：B== 也不得回退 Markdown 放行
        const withMarkdownAnswer = { blockID: "b-md-answer", markdown: "题干\nA. x\nB. y\n==正确答案：B==" };
        expect(validateCardEntry({ ...withMarkdownAnswer, attrs: { "custom-exam-type": "single" } })).toMatchObject({ ok: false, issue: "missing-answer" });
        expect(validateCardEntry({ ...withMarkdownAnswer, attrs: { "custom-exam-type": "single", "custom-exam-answer": "not sure" } })).toMatchObject({ ok: false, issue: "missing-answer" });
        const multiFull = { blockID: "b-multi-full", markdown: "题干\nA. w\nB. x\nC. y\nD. z" };
        const multiBase = { blockID: "b-multi", markdown: "题干\nA. x\nB. y\nC. z" };
        expect(validateCardEntry({ ...multiFull, attrs: { "custom-exam-type": "multiple", "custom-exam-answer": "ABD" } }).ok).toBe(true);
        expect(validateCardEntry({ ...base, attrs: { "custom-exam-type": "multiple", "custom-exam-answer": "ABD" } }).ok).toBe(false);
        expect(validateCardEntry({ ...base, attrs: { "custom-exam-type": "multiple", "custom-exam-answer": "AA" } }).ok).toBe(false);
        expect(validateCardEntry({ ...base, attrs: { "custom-exam-type": "multiple", "custom-exam-answer": "bad" } }).ok).toBe(false);
        expect(validateCardEntry({ ...base, attrs: { "custom-exam-type": "multiple", "custom-exam-answer": "ace" } }).ok).toBe(false);
        expect(validateCardEntry({ ...multiBase, attrs: { "custom-exam-type": "multiple", "custom-exam-answer": "A, c" } }).ok).toBe(true);
        expect(validateCardEntry({ ...base, attrs: { "custom-exam-type": "single", "custom-exam-answer": "b" } }).ok).toBe(true);
        expect(validateCardEntry({ ...base, attrs: { "custom-exam-type": "single", "custom-exam-answer": "（B）" } }).ok).toBe(true);
        expect(validateCardEntry({ ...base, attrs: { "custom-exam-type": "single", "custom-exam-answer": "选B" } }).ok).toBe(true);
        expect(validateCardEntry({ ...base, attrs: { "custom-exam-type": "single", "custom-exam-answer": "C" } }).ok).toBe(false);
        expect(validateCardEntry({ ...base, attrs: { "custom-exam-type": "judge", "custom-exam-answer": "对" } }).ok).toBe(true);
        expect(validateCardEntry({ ...base, attrs: { "custom-exam-type": "judge", "custom-exam-answer": "true" } }).ok).toBe(true);
        expect(validateCardEntry({ ...base, attrs: { "custom-exam-type": "judge", "custom-exam-answer": "maybe" } }).ok).toBe(false);
        expect(validateCardEntry({ ...base, attrs: { "custom-exam-type": "fill", "custom-exam-answer": "SQLite" } }).ok).toBe(true);
        expect(validateCardEntry({ ...base, attrs: { "custom-exam-type": "fill", "custom-exam-answer": "选择排序" } }).ok).toBe(true);
        expect(validateCardEntry({ ...base, attrs: { "custom-exam-type": "fill", "custom-exam-answer": "Key" } }).ok).toBe(true);
        expect(validateCardEntry({ ...base, attrs: { "custom-exam-type": "fill", "custom-exam-answer": "" } }).ok).toBe(false);
        // exam-type 必须在属性问答/direct 分支之前直接返回，不得被旧属性分支绕过
        const directBypass = {
            blockID: "b-exam-direct",
            markdown: "题干\nA. x\nB. y",
            attrs: {
                "custom-exam-type": "single",
                "custom-exam-answer": "not sure",
                "custom-lv-attr-subtype": "direct",
                "custom-riff-title": "题干",
                "custom-lv-answer": "B",
            },
        };
        expect(validateCardEntry(directBypass)).toMatchObject({ ok: false, issue: "missing-answer" });
    });

    it("零拷贝收卡写前同样走门禁：缺/脏答案不写属性、不入组", async () => {
        const attrs = vi.fn(async () => {});
        const enroll = vi.fn(async () => {});
        const deps = {
            load: async () => null,
            save: async () => {},
            targetNotebook: async () => "nb-1",
            find: async () => null,
            create: async () => "doc-1",
            attrs,
            firstBlock: async () => "blk-1",
            ensureDeck: async () => "deck-1",
            enroll,
            inbox: async () => {},
            verifySourceBlock: async () => true,
        };
        const intake = createExternalCardIntake(deps as any);

        const bad = await intake({
            content: "题干\nA. x\nB. y",
            sourceBlockId: "src-1",
            qid: "q-1",
            cardAttrs: { "custom-exam-type": "single", "custom-exam-answer": "" },
        }, "atomic");
        expect(bad.ok).toBe(false);
        if (!bad.ok) expect(bad.code).toBe("invalid-card");
        expect(attrs).not.toHaveBeenCalled();
        expect(enroll).not.toHaveBeenCalled();

        // zero-copy：声明 custom-exam-type 但答案脏/空，即使正文带 ==正确答案== 也不得写属性或入组
        const badFallback = await intake({
            content: "题干\nA. x\nB. y\n==正确答案：B==",
            sourceBlockId: "src-dirty",
            qid: "q-dirty",
            cardAttrs: { "custom-exam-type": "single", "custom-exam-answer": "not sure" },
        }, "atomic");
        expect(badFallback.ok).toBe(false);
        if (!badFallback.ok) expect(badFallback.code).toBe("invalid-card");
        expect(attrs).not.toHaveBeenCalled();
        expect(enroll).not.toHaveBeenCalled();

        const good = await intake({
            content: "题干\nA. x\nB. y",
            sourceBlockId: "src-2",
            qid: "q-2",
            cardAttrs: { "custom-exam-type": "single", "custom-exam-answer": "B" },
        }, "atomic");
        expect(good.ok).toBe(true);
        expect(attrs).toHaveBeenCalledWith("src-2", expect.objectContaining({
            "custom-exam-type": "single",
            "custom-exam-answer": "B",
            "custom-exam-qid": "q-2",
        }));
        expect(enroll).toHaveBeenCalledWith("deck-1", "src-2");
    });

    it("appendBlock 只收集 insert 操作的新块 ID，忽略父块 update/updateAttrs；非法响应形态抛错", async () => {
        host.post.mockResolvedValueOnce({
            code: 0,
            data: {
                operations: [
                    { action: "updateAttrs", id: "parent-doc" },
                    { action: "update", id: "parent-block" },
                    { action: "insert", id: "child-1" },
                    { action: "appendInsert", id: "child-2" },
                    { action: "delete", id: "old-block" },
                ],
            },
        });
        const ids = await appendBlock("markdown", "Q\nA. 1\nB. 2", "parent-doc");
        expect(ids).toEqual(["child-1", "child-2"]);

        host.post.mockResolvedValueOnce({ code: 0, data: { operations: "not-an-array" } });
        await expect(appendBlock("markdown", "Q", "doc")).rejects.toThrow("Invalid appendBlock");
    });
});
