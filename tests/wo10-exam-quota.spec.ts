import { describe, expect, it } from "vitest";
import { daysLeftAt, examTargetDateMs, planExamQuota } from "@/core/exam";
import { nativePolicyScopeForPlan, resolveNativePolicyScope } from "@/core/exam-plan-sync";
import { createPolicyWriteGuard, studyPolicySyncDecision } from "@/core/fsrs-helper";

const NOW = new Date(2026, 11, 11, 9, 0, 0).getTime();

describe("WO-10 备考倒排：剩余天数与目标日", () => {
    it("daysLeftAt 用注入时钟，考试日当天为 0", () => {
        expect(daysLeftAt("2026-12-20", NOW)).toBe(9);
        expect(daysLeftAt("2026-12-11", NOW)).toBe(0);
        expect(daysLeftAt("2026-12-10", NOW)).toBe(-1);
        expect(daysLeftAt("2026-02-30", NOW)).toBeNull(); // 非法日期不猜
        expect(daysLeftAt("", NOW)).toBeNull();
    });

    it("examTargetDateMs = 考试日当地 00:00（= 考前最后一刻）", () => {
        expect(examTargetDateMs("2026-12-20")).toBe(new Date(2026, 11, 20).getTime());
        expect(examTargetDateMs("nope")).toBeNull();
    });
});

describe("WO-10 备考倒排：每日新卡/复习配额反推", () => {
    it("典型场景：剩余 90 张 / 9 天 / 复习上限 6 → 每日复习 6 + 新卡 4", () => {
        const plan = planExamQuota({ examDate: "2026-12-20", now: NOW, remaining: 90, dailyReviewCap: 6 });
        expect(plan.daysLeft).toBe(9);
        expect(plan.studyDays).toBe(9);
        expect(plan.requiredPerDay).toBe(10);
        expect(plan.reviewPerDay).toBe(6);
        expect(plan.newPerDay).toBe(4);
        expect(plan.feasible).toBe(true);
        expect(plan.reason).toBe("ok");
        expect(plan.daysNeeded).toBeNull();
    });

    it("边界：考试当天（剩 0 天）仍算 1 个学习日", () => {
        const plan = planExamQuota({ examDate: "2026-12-11", now: NOW, remaining: 5, dailyReviewCap: 10 });
        expect(plan.studyDays).toBe(1);
        expect(plan.requiredPerDay).toBe(5);
        expect(plan.reviewPerDay).toBe(5);
        expect(plan.newPerDay).toBe(0);
        expect(plan.feasible).toBe(true);
    });

    it("边界：考试已过 → expired，不编造配额", () => {
        const plan = planExamQuota({ examDate: "2026-12-10", now: NOW, remaining: 50, dailyReviewCap: 10 });
        expect(plan.reason).toBe("expired");
        expect(plan.feasible).toBe(false);
        expect(plan.reviewPerDay).toBe(0);
        expect(plan.newPerDay).toBe(0);
        expect(plan.daysNeeded).toBeNull();
    });

    it("边界：剩余 0 → done，配额全 0", () => {
        const plan = planExamQuota({ examDate: "2026-12-20", now: NOW, remaining: 0, dailyReviewCap: 10 });
        expect(plan.reason).toBe("done");
        expect(plan.feasible).toBe(true);
        expect(plan.requiredPerDay).toBe(0);
        expect(plan.reviewPerDay).toBe(0);
        expect(plan.newPerDay).toBe(0);
    });

    it("边界：双上限都为 0 → no-capacity；学不完 → over-capacity 且给出所需天数", () => {
        const noCap = planExamQuota({ examDate: "2026-12-20", now: NOW, remaining: 30, dailyReviewCap: 0, dailyNewCap: 0 });
        expect(noCap.reason).toBe("no-capacity");
        expect(noCap.feasible).toBe(false);

        const over = planExamQuota({ examDate: "2026-12-20", now: NOW, remaining: 900, dailyReviewCap: 5, dailyNewCap: 5 });
        expect(over.reason).toBe("over-capacity");
        expect(over.feasible).toBe(false);
        expect(over.reviewPerDay).toBe(5);
        expect(over.newPerDay).toBe(5);
        expect(over.daysNeeded).toBe(90); // ceil(900 / 10)
    });

    it("新卡也受 dailyNewCap 约束：复习上限吃不下时不被无限放宽", () => {
        const plan = planExamQuota({ examDate: "2026-12-15", now: NOW, remaining: 40, dailyReviewCap: 5, dailyNewCap: 2 });
        expect(plan.studyDays).toBe(4);
        expect(plan.requiredPerDay).toBe(10);
        expect(plan.reviewPerDay).toBe(5);
        expect(plan.newPerDay).toBe(2); // 不是 5：新卡上限 2
        expect(plan.reason).toBe("over-capacity");
        expect(plan.daysNeeded).toBe(6); // ceil(40 / 7)
    });

    it("每天配额只会被需求压小，不会被抬到需求之上", () => {
        const plan = planExamQuota({ examDate: "2026-12-20", now: NOW, remaining: 3, dailyReviewCap: 20, dailyNewCap: 20 });
        expect(plan.requiredPerDay).toBe(1);
        expect(plan.reviewPerDay).toBe(1);
        expect(plan.newPerDay).toBe(0);
        expect(plan.feasible).toBe(true);
    });
});

describe("WO-10 计划 → 原生作用域映射（不许偷偷改别的笔记本）", () => {
    it("notebook 计划映射到 notebook 作用域；deck/all 如实返回 null", () => {
        expect(nativePolicyScopeForPlan({ scopeKind: "notebook", scopeId: "nb-1" })).toEqual({ scopeType: "notebook", scopeID: "nb-1" });
        expect(nativePolicyScopeForPlan({ scopeKind: "deck", scopeId: "deck-1" })).toBeNull();
        expect(nativePolicyScopeForPlan({ scopeKind: "all", scopeId: "" })).toBeNull();
        expect(nativePolicyScopeForPlan({ scopeKind: "notebook", scopeId: "  " })).toBeNull();
        expect(nativePolicyScopeForPlan(null)).toBeNull();
    });
});

describe("WO-10 原生学习策略作用域选择器（卡包/全部也能写到文档或笔记本）", () => {
    const deckPlan = { scopeKind: "deck", scopeId: "deck-1" };
    const notebookPlan = { scopeKind: "notebook", scopeId: "nb-plan" };

    it("跟随计划范围：只有 notebook 计划能解析，卡包/全部返回 null（不猜）", () => {
        expect(resolveNativePolicyScope({ plan: notebookPlan, choice: "plan" })).toEqual({ scopeType: "notebook", scopeID: "nb-plan" });
        expect(resolveNativePolicyScope({ plan: deckPlan, choice: "plan" })).toBeNull();
        expect(resolveNativePolicyScope({ plan: { scopeKind: "all", scopeId: "" }, choice: "plan" })).toBeNull();
    });

    it("当前文档：有文档 ID 才写；没有就返回 null（按钮禁用并说明原因）", () => {
        expect(resolveNativePolicyScope({ plan: deckPlan, choice: "document", documentID: " 20261211004501-uxx9t6n " }))
            .toEqual({ scopeType: "document", scopeID: "20261211004501-uxx9t6n" });
        expect(resolveNativePolicyScope({ plan: deckPlan, choice: "document", documentID: "" })).toBeNull();
        expect(resolveNativePolicyScope({ plan: deckPlan, choice: "document" })).toBeNull();
    });

    it("指定笔记本：用用户选中的笔记本，不被计划范围覆盖", () => {
        expect(resolveNativePolicyScope({ plan: deckPlan, choice: "notebook", notebookID: "nb-chosen" }))
            .toEqual({ scopeType: "notebook", scopeID: "nb-chosen" });
        // 计划是 notebook 但用户显式选了别的笔记本：以用户选择为准
        expect(resolveNativePolicyScope({ plan: notebookPlan, choice: "notebook", notebookID: "nb-other" }))
            .toEqual({ scopeType: "notebook", scopeID: "nb-other" });
        expect(resolveNativePolicyScope({ plan: deckPlan, choice: "notebook", notebookID: "" })).toBeNull();
    });

    it("非法选择/空输入一律 null，绝不回退到「看起来差不多」的作用域", () => {
        expect(resolveNativePolicyScope({ plan: deckPlan, choice: "bogus" as any })).toBeNull();
        expect(resolveNativePolicyScope(null as any)).toBeNull();
    });
});

describe("WO-10 原生策略同步：幂等 + 防循环写（模拟内核回执）", () => {
    it("同一计划连续同步只写一次内核；目标日变化才再写一次", () => {
        const guard = createPolicyWriteGuard();
        const scopeKey = "notebook:nb-1";
        let writes = 0;
        let stored = { priority: "", targetDate: 0, revisionID: "" };

        const sync = (targetDate: number) => {
            const desired = { priority: "exam", targetDate };
            const signature = `${desired.priority}|${targetDate}`;
            if (!guard.shouldWrite(scopeKey, signature)) return "skipped-guard";
            const decision = studyPolicySyncDecision(
                stored.revisionID ? { priority: stored.priority, targetDate: stored.targetDate, revisionID: stored.revisionID } : null,
                desired,
            );
            if (decision.action === "skip") {
                guard.commit(scopeKey, signature);
                return "skipped-unchanged";
            }
            writes += 1;
            stored = { priority: desired.priority, targetDate, revisionID: `rev-${writes}` };
            guard.commit(scopeKey, signature);
            return "written";
        };

        expect(sync(100)).toBe("written");
        expect(sync(100)).toBe("skipped-guard"); // 事件回环不再写
        expect(sync(200)).toBe("written");
        expect(sync(200)).toBe("skipped-guard");
        expect(writes).toBe(2);
        expect(stored.revisionID).toBe("rev-2");
    });

    it("写入失败（未 commit）允许重试，成功后才闭锁", () => {
        const guard = createPolicyWriteGuard();
        const key = "notebook:nb-2";
        const signature = "exam|300";
        let success = false;
        const attempt = () => {
            if (!guard.shouldWrite(key, signature)) return "skipped";
            if (!success) return "failed";
            guard.commit(key, signature);
            return "written";
        };
        expect(attempt()).toBe("failed");
        expect(attempt()).toBe("failed");
        success = true;
        expect(attempt()).toBe("written");
        expect(attempt()).toBe("skipped");
    });
});
