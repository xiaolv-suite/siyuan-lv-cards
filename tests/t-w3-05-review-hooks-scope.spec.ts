import { describe, expect, it, vi } from "vitest";
import { createReviewAsyncScopes } from "@/ui/review/hooks/use-review-async-scopes";
import {
    buildPluginSourceRepairPrompt,
    parsePluginSourceRepair,
    pluginRepairEditableKeys,
} from "@/ui/review/hooks/use-review-coach";
import { buildReviewSetIDsForScope } from "@/ui/review/hooks/use-review-v2-actions";
import {
    formatDocRatingUndoBarText,
    resolveDocRatingLabel,
} from "@/ui/review/hooks/use-review-doc-session";

describe("T-W3-05 · review.svelte 拆出 hooks 与共享 requestScope / timerScope 回归", () => {
    it("createReviewAsyncScopes：切卡 cancelCardRequests 自动作废旧 cardDom/choice/context/externalSource 令牌并触发 AbortSignal", async () => {
        const scopes = createReviewAsyncScopes();

        let firstAborted = false;
        const firstLoad = scopes.cardDom.run(async (ctx) => {
            ctx.signal?.addEventListener("abort", () => { firstAborted = true; });
            await new Promise((resolve) => setTimeout(resolve, 25));
            return "stale-card-a-dom";
        });

        const firstChoice = scopes.choice.run(async () => {
            await new Promise((resolve) => setTimeout(resolve, 25));
            return ["stale-option"];
        });

        // 模拟用户快速切到下一张卡
        scopes.cancelCardRequests();
        const secondLoad = scopes.cardDom.run(async () => "fresh-card-b-dom");

        const [r1, rChoice, r2] = await Promise.all([firstLoad, firstChoice, secondLoad]);
        expect(firstAborted).toBe(true);
        expect(r1).toMatchObject({ ok: false, reason: "superseded" });
        expect(rChoice).toMatchObject({ ok: false, reason: "superseded" });
        expect(r2).toMatchObject({ ok: true, value: "fresh-card-b-dom" });

        scopes.dispose();
    });

    it("createReviewAsyncScopes.dispose：卸载时取消所有在途请求作用域与定时器，绝无悬挂回调", async () => {
        const scopes = createReviewAsyncScopes();
        const fired = vi.fn();
        scopes.timers.setTimeout(fired, 15);
        scopes.timers.setInterval(fired, 15);

        const inflightQueue = scopes.queue.run(async () => {
            await new Promise((resolve) => setTimeout(resolve, 20));
            return ["stale-queue"];
        });

        scopes.dispose();
        expect(scopes.disposed).toBe(true);
        expect(scopes.cardDom.disposed).toBe(true);
        expect(scopes.queue.disposed).toBe(true);
        expect(scopes.docReview.disposed).toBe(true);
        expect(scopes.timers.pendingCount).toBe(0);

        const queueOutcome = await inflightQueue;
        expect(queueOutcome).toMatchObject({ ok: false, reason: "disposed" });

        await new Promise((resolve) => setTimeout(resolve, 35));
        expect(fired).not.toHaveBeenCalled();
    });

    it("use-review-coach：插件卡源可编辑字段筛选、提示词构建与白名单 JSON 解析", () => {
        const pluginData = {
            question: "什么是 FSRS？",
            answer: "自由间隔重复调度算法",
            options: ["A", "B"],
            answerKey: "A",
            hint: "   ",
        };
        const editable = pluginRepairEditableKeys(pluginData);
        expect(editable).toEqual(["question", "answer"]);

        const prompt = buildPluginSourceRepairPrompt(
            { question: "什么是 FSRS？", answer: "自由间隔重复调度算法" },
            "plugin:xiaolv:attr-qa",
            pluginData,
            editable,
        );
        expect(prompt.system).toContain("question、answer");
        expect(prompt.user).toContain("plugin:xiaolv:attr-qa");

        const parsed = parsePluginSourceRepair(
            '```json\n{"question":"FSRS 的核心定义是什么？","answerKey":"HACKED","reason":"避免泄题"}\n```',
            editable,
        );
        // 严格白名单：只收 editableKeys 中的非空字符串，忽略 answerKey / reason
        expect(parsed).toEqual({ question: "FSRS 的核心定义是什么？" });
        expect(() => parsePluginSourceRepair("not json", editable)).toThrow(/JSON/);
    });

    it("use-review-v2-actions：buildReviewSetIDsForScope 正确展开卡组父子树并过滤已删组", () => {
        const parentMap = {
            child1: "root",
            child2: "root",
            grandchild: "child1",
            deletedChild: "root",
        };
        const decks = [
            { id: "root", name: "根组", size: 2 },
            { id: "child1", name: "子组1", size: 3 },
            { id: "child2", name: "子组2", size: 1 },
            { id: "grandchild", name: "孙组", size: 4 },
        ];
        expect(buildReviewSetIDsForScope("deck:root", parentMap, decks)).toEqual([
            "root",
            "child1",
            "grandchild",
            "child2",
        ]);
        expect(buildReviewSetIDsForScope("all", parentMap, decks)).toEqual([]);
        expect(buildReviewSetIDsForScope("deck:child2", parentMap, decks)).toEqual([]);
    });

    it("use-review-doc-session：文档温故评分标签与短撤销文案回退正确", () => {
        expect(resolveDocRatingLabel({}, 1)).toBe("重读");
        expect(resolveDocRatingLabel({ review: { docRatingLabels: { "4": "Mastered" } } }, 4)).toBe("Mastered");
        expect(formatDocRatingUndoBarText({}, "架构文档", 3)).toBe("已将《架构文档》评为「顺畅」");
    });
});
