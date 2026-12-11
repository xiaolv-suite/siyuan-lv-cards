export const EXAM_PLANS_CHANGED_EVENT = "siyuan-lv-cards.exam-plans.changed";
export const EXAM_PLANS_PUBLISH_RPC = "siyuan-lv-cards.publish-exam-plans-changed";

export interface ExamPlansChangedNotice {
    schema: 1;
    sourceID: string;
    sequence: number;
    changedAt: number;
}

export function createExamPlansChangedNotice(
    sourceID: string,
    sequence: number,
    changedAt = Date.now(),
): ExamPlansChangedNotice {
    return { schema: 1, sourceID, sequence, changedAt };
}

export function isExamPlansChangedNotice(value: unknown): value is ExamPlansChangedNotice {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const notice = value as Partial<ExamPlansChangedNotice>;
    return notice.schema === 1
        && typeof notice.sourceID === "string"
        && notice.sourceID.length > 0
        && notice.sourceID.length <= 128
        && Number.isSafeInteger(notice.sequence)
        && (notice.sequence ?? 0) > 0
        && Number.isSafeInteger(notice.changedAt)
        && (notice.changedAt ?? 0) > 0;
}

export function shouldReloadExamPlans(value: unknown, ownSourceID: string): value is ExamPlansChangedNotice {
    return isExamPlansChangedNotice(value) && value.sourceID !== ownSourceID;
}

export function isKernelPluginRunning(stateCode: number): boolean {
    return stateCode === 2;
}

/** The persisted operation is authoritative; notification delivery is a non-blocking side effect. */
export function persistThenNotify<T>(
    persist: () => Promise<T>,
    notify: () => Promise<unknown>,
    onNotifyError: (error: unknown) => void,
): Promise<T> {
    return Promise.resolve().then(persist).then(result => {
        void Promise.resolve().then(notify).catch(error => {
            try {
                onNotifyError(error);
            } catch {
                // Diagnostics must not change the persisted operation result.
            }
        });
        return result;
    });
}

// ---- 备考倒排 ↔ 原生 StudyPolicy 作用域（WO-10） ----

export type NativePolicyScopeType = "document" | "notebook";

export interface NativePolicyScope {
    scopeType: NativePolicyScopeType;
    scopeID: string;
}

/**
 * 考试计划 → 3.9 原生 StudyPolicy 作用域。
 * 3.9 的 get/saveStudyPolicy 只接受 document / notebook（global 会被内核判为非法作用域），
 * 而考试计划只有 all / deck / notebook 三种范围：只有 notebook 能一一对上。
 * deck / all 返回 null —— 调用方必须如实告诉用户「该范围没有对应的原生作用域」，不得偷偷写到别的笔记本。
 */
export function nativePolicyScopeForPlan(
    plan: { scopeKind?: string; scopeId?: string } | null | undefined,
): NativePolicyScope | null {
    if (!plan || plan.scopeKind !== "notebook") return null;
    const scopeID = String(plan.scopeId ?? "").trim();
    return scopeID ? { scopeType: "notebook", scopeID } : null;
}

/** 用户为某个计划选择的「原生学习策略作用域」口径（UI 选择器 ↔ 纯逻辑共用） */
export type PolicyScopeChoice = "plan" | "document" | "notebook";

export interface NativePolicyScopeResolution {
    plan: { scopeKind?: string; scopeId?: string } | null | undefined;
    /** plan = 跟随计划范围（只有 notebook 计划能对上）；document = 当前文档；notebook = 指定笔记本 */
    choice: PolicyScopeChoice;
    /** choice=document 时传入当前编辑器文档 ID（取不到就传空串） */
    documentID?: string;
    /** choice=notebook 时传入用户选中的笔记本 ID */
    notebookID?: string;
}

/**
 * 解析「原生学习策略」最终作用域（纯函数，UI 与单测共用一套口径）：
 * - plan：只有 notebook 计划能映射，deck/all 返回 null（不偷写别的本子）；
 * - document：需要当前编辑器文档 ID，缺了返回 null（UI 必须禁用按钮并说明原因）；
 * - notebook：需要用户选中的笔记本 ID，缺了返回 null。
 * 任何情况下都不猜：解析不出就禁用写按钮，而不是写到一个「看起来差不多」的作用域。
 */
export function resolveNativePolicyScope(input: NativePolicyScopeResolution): NativePolicyScope | null {
    if (!input) return null;
    if (input.choice === "plan") {
        return nativePolicyScopeForPlan(input.plan);
    }
    if (input.choice === "document") {
        const documentID = String(input.documentID ?? "").trim();
        return documentID ? { scopeType: "document", scopeID: documentID } : null;
    }
    if (input.choice === "notebook") {
        const notebookID = String(input.notebookID ?? "").trim();
        return notebookID ? { scopeType: "notebook", scopeID: notebookID } : null;
    }
    return null;
}
