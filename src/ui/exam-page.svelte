<script lang="ts">
    import { onMount } from "svelte";
    import { getRiffDecks, type RiffDeck } from "@/api/riff";
    import { hasV2TransportAvailable, isV2Active, listDecksDualTrack, readV2StudyPolicySafe, writeV2StudyPolicySafe } from "@/api/v2-adapter";
    import type { FlashcardV2State } from "@/api/v2-contract";
    import { runDualTrackSource } from "@/core/maintenance-v2-sources";
    import { getAllEditors, getNotebooks, type Notebook } from "@/api/siyuan";
    import { friendlyError } from "@/api/errors";
    import {
        dailyTarget, daysLeft, dynamicPlanAdvice, examReportStats, examTargetDateMs, isCramActive, planExamQuota,
        type ExamPlan, type ExamPlansData, type ExamScopeKind, type DynamicPlanAdvice,
    } from "@/core/exam";
    import { createExamPlansChangedNotice, resolveNativePolicyScope, type NativePolicyScope, type PolicyScopeChoice } from "@/core/exam-plan-sync";
    import { createPolicyWriteGuard, studyPolicySignature, studyPolicySyncDecision } from "@/core/fsrs-helper";
    import { validateExamPlanInput } from "@/core/exam-plan-validation";
    import { evaluateExamSprintPrompt, type ExamSprintPlan } from "@/core/exam-sprint";
    import { applyExamSprintMoves, previewExamSprint, type ExamSprintPreviewResult } from "./exam-sprint-runner";
    import type { RevlogData } from "@/core/revlog";
    import { trapFocus, restoreFocusAfterClose } from "@/libs/focus-trap";
    import LvChip from "./kit/LvChip.svelte";
    import LvEmpty from "./kit/LvEmpty.svelte";
    import LvError from "./kit/LvError.svelte";
    import LvRow from "./kit/LvRow.svelte";
    import LvIcon from "./kit/LvIcon.svelte";
    import { lvConfirm } from "./kit/lvConfirm";
    import { shouldHandleWindowShortcut } from "@/core/review-shortcuts";

    let pageRootEl = $state<HTMLElement | null>(null);

    let { i18n, plans, onSavePlan, onDeletePlan, onReviewScope, onReport, onWriteReport, onError, getRevlog, getDailyCap, getV2State }: {
        i18n: any;
        plans: ExamPlansData;
        onSavePlan: (plan: ExamPlan) => Promise<ExamPlansData>;
        onDeletePlan: (id: string) => Promise<ExamPlansData>;
        /** 带范围/cram 打开复习 */
        onReviewScope: (scopeKind: ExamScopeKind, scopeId: string, cram: boolean, planId?: string) => void;
        /** 生成考后复盘报告（复制到剪贴板） */
        onReport: (plan: ExamPlan) => void;
        /** 写入复盘文档（AR-5：busy 防重复 + 失败 toast） */
        onWriteReport: (plan: ExamPlan) => Promise<void>;
        onError: (message: string) => void;
        /** 本地复习日志（AQ-8 动态建议用，只读） */
        getRevlog: () => RevlogData;
        /** 每日复习上限设置（不可行判定用） */
        getDailyCap: () => number;
        /** 闪卡轨道状态（V2 Active 时范围下拉改读原生卡组）；缺省时回退宿主全局状态。 */
        getV2State?: () => FlashcardV2State | null;
    } = $props();
    const t = $derived(i18n);
    const isChinese = $derived(t.exam.needName === "请填写计划名称");

    function resolveV2(): FlashcardV2State | null {
        if (getV2State) return getV2State();
        try {
            return ((globalThis as any).__lvCardsPlugin?.flashcardV2?.state ?? null) as FlashcardV2State | null;
        } catch {
            return null;
        }
    }

    /** 范围下拉的卡组来源（双轨）：V2 Active 读原生卡组，其余保持原 Riff 行为。 */
    function loadDecks(): Promise<RiffDeck[]> {
        const v2State = resolveV2();
        return runDualTrackSource({
            v2Active: isV2Active(v2State) && hasV2TransportAvailable(),
            v2: () => listDecksDualTrack(v2State),
            v1: () => getRiffDecks(),
        });
    }

    let decks: RiffDeck[] = $state([]);
    let notebooks: Notebook[] = $state([]);
    let editing = $state<ExamPlan | null>(null);
    let editorEl = $state<HTMLDivElement | null>(null);
    let savingPlan = $state(false);
    let actionBusy = $state(false);
    let actionError = $state("");
    let retryAction = $state<(() => Promise<ExamPlansData>) | null>(null);
    /** AR-8：范围下拉数据源加载失败可重试（两路全败才算失败；单路失败降级为可用子集） */
    let loadError = $state(false);
    let loadBusy = $state(false);
    let loadSeq = 0;
    let notebookRetryTimer: ReturnType<typeof setTimeout> | null = null;

    function closeEditor() {
        if (!savingPlan) editing = null;
    }

    $effect(() => {
        if (!editing || !editorEl) return;
        const prevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        // Esc 由 lvSurfaceStack 栈顶仲裁（嵌套子层先关），关闭后延时回焦“新建/编辑”按钮。
        const trap = trapFocus(editorEl, {
            onEscape: closeEditor,
            restoreOnRelease: false,
            surfaceId: "lv-exam-plan-editor",
            surfaceType: "dialog",
        });
        return () => {
            trap.release();
            restoreFocusAfterClose(prevFocus, editorEl);
        };
    });

    async function load() {
        if (loadBusy) return;
        const seq = ++loadSeq;
        loadBusy = true;
        loadError = false;
        // 两路并行，且只接受最后一轮结果，避免重试时迟到响应覆盖当前范围。
        try {
            const [deckResult, notebookResult] = await Promise.allSettled([
                Promise.resolve().then(loadDecks),
                Promise.resolve().then(getNotebooks),
            ]);
            if (seq !== loadSeq) return;
            let ok = 0;
            if (deckResult.status === "fulfilled") {
                decks = deckResult.value;
                ok++;
            }
            if (notebookResult.status === "fulfilled") {
                notebooks = notebookResult.value;
                ok++;
            }
            loadError = ok === 0;
            // 笔记本列表是「原生学习策略」作用域的下拉来源：首次挂载时内核元数据常未就绪，
            // 失败会让下拉悄悄只剩「全部/卡包」（真机 P2 就是这个表现），这里补一次重试。
            if (notebookResult.status === "rejected" && !notebookRetryTimer) {
                notebookRetryTimer = setTimeout(() => {
                    notebookRetryTimer = null;
                    if (notebooks.length === 0) void load();
                }, 1500);
            }
        } finally {
            if (seq === loadSeq) loadBusy = false;
        }
    }

    onMount(() => {
        void load();
        return () => {
            if (notebookRetryTimer) {
                clearTimeout(notebookRetryTimer);
                notebookRetryTimer = null;
            }
        };
    });

    /** AR-5：复盘文档写入闭环——busy 防重复、失败 toast 原因 */
    let reportBusyId = $state("");
    async function writeDoc(plan: ExamPlan) {
        if (reportBusyId) {
            return;
        }
        reportBusyId = plan.id;
        try {
            await onWriteReport(plan);
        } catch (e: any) {
            onError(friendlyError(e, i18n));
        } finally {
            reportBusyId = "";
        }
    }

    function newPlan(): ExamPlan {
        return {
            id: `plan-${Date.now().toString(36)}`,
            name: "",
            examDate: "",
            scopeKind: "all",
            scopeId: "",
            scopeName: t.exam.scopeAll,
            cramDays: 7,
            enabled: true,
            createdAt: Date.now(),
        };
    }

    function scopeName(plan: ExamPlan): string {
        if (plan.scopeKind === "deck") {
            return decks.find(d => d.id === plan.scopeId)?.name ?? plan.scopeName;
        }
        if (plan.scopeKind === "notebook") {
            return notebooks.find(n => n.id === plan.scopeId)?.name ?? plan.scopeName;
        }
        return t.exam.scopeAll;
    }

    function targetFor(plan: ExamPlan): number | null {
        const size = plan.scopeKind === "deck" ? decks.find(d => d.id === plan.scopeId)?.size : undefined;
        return dailyTarget(plan, size);
    }

    /** 时程进度（诚实口径）：createdAt → 考试日的已流逝天数占比；缺 createdAt 或已过期返回 null 不画条 */
    function paceFor(plan: ExamPlan): number | null {
        if (!plan.createdAt || !plan.examDate) {
            return null;
        }
        const start = plan.createdAt;
        const end = new Date(`${plan.examDate}T23:59:59`).getTime();
        if (!Number.isFinite(end) || end <= start) {
            return null;
        }
        const pct = Math.round(((Date.now() - start) / (end - start)) * 100);
        return Math.min(100, Math.max(0, pct));
    }

    /** AQ-8 动态建议：deck 范围容量取实时规模；all 用手填总量；notebook 归属需查内核，回退简单日均 */
    function adviceFor(plan: ExamPlan): { advice: DynamicPlanAdvice; capacity: number | undefined } | null {
        if (!plan.enabled || plan.archived) {
            return null;
        }
        const revlog = getRevlog();
        const observed = examReportStats(plan, revlog.entries).reviews;
        if (plan.scopeKind === "deck") {
            const capacity = decks.find(d => d.id === plan.scopeId)?.size;
            return { advice: dynamicPlanAdvice(plan, { capacity, observed, dailyCap: getDailyCap() }), capacity };
        }
        if (plan.scopeKind === "all") {
            return { advice: dynamicPlanAdvice(plan, { capacity: plan.totalCards, observed, dailyCap: getDailyCap() }), capacity: plan.totalCards };
        }
        return null; // notebook：范围归属需内核查询，保持简单日均展示
    }

    // ---- 备考倒排器（WO-10）：剩余量 / 剩余天数 / 每日上限 → 每日新卡+复习配额；写入 3.9 原生 StudyPolicy ----

    /** 倒排配额：容量口径与 AQ-8 一致（deck 实时规模 / all 手填总量），notebook 无容量则如实返回 null。 */
    function quotaFor(plan: ExamPlan): ReturnType<typeof planExamQuota> | null {
        if (!plan.enabled || plan.archived) {
            return null;
        }
        const capacity = plan.scopeKind === "deck"
            ? decks.find(d => d.id === plan.scopeId)?.size
            : plan.scopeKind === "all"
                ? plan.totalCards
                : undefined;
        if (!capacity || capacity <= 0) {
            return null;
        }
        const observed = examReportStats(plan, getRevlog().entries).reviews;
        return planExamQuota({
            examDate: plan.examDate,
            remaining: Math.max(0, capacity - observed),
            dailyReviewCap: getDailyCap(),
        });
    }

    type PolicyNote = { text: string; tone: "ok" | "warn" | "muted" };
    /** 会话级防循环写守卫：同 scope + 同签名（priority|targetDate）只成功写一次 */
    const policyWriteGuard = createPolicyWriteGuard();
    let policyBusyId = $state("");
    let policyNotes = $state<Record<string, PolicyNote>>({});
    /** 每个计划选择的「原生学习策略作用域」口径（plan / document / notebook） */
    let policyScopeChoices = $state<Record<string, PolicyScopeChoice>>({});
    /** choice=notebook 时用户选中的笔记本 */
    let policyNotebookIDs = $state<Record<string, string>>({});

    function setPolicyNote(planID: string, text: string, tone: PolicyNote["tone"]) {
        policyNotes = { ...policyNotes, [planID]: { text, tone } };
    }

    /**
     * 当前编辑器里的文档 ID（「当前文档」作用域用）。
     * 走思源自己的编辑器列表（API 层 getAllEditors 收口）而不是扫 DOM：只读 Protyle 预览（复习来源预览、文档画布）
     * 不在编辑器列表里，所以不会被误当成「当前文档」把策略写到隔壁文档。
     * 口径与 dialog-actions 的「当前文档」一致：优先聚焦编辑器，其次最后一个编辑器；取不到就返回空串。
     */
    function currentDocumentID(): string {
        try {
            const editors: any[] = getAllEditors();
            const active = editors.find((item: any) => item?.protyle?.element?.classList?.contains("protyle--focus"))
                ?? editors[editors.length - 1];
            return String(active?.protyle?.block?.rootID ?? "").trim();
        } catch {
            return "";
        }
    }

    /** 默认口径：笔记本计划跟随计划范围；其余优先「当前文档」，没有打开文档时退到「指定笔记本」 */
    function policyChoiceFor(plan: ExamPlan): PolicyScopeChoice {
        const chosen = policyScopeChoices[plan.id];
        if (chosen) return chosen;
        if (plan.scopeKind === "notebook") return "plan";
        return currentDocumentID() ? "document" : "notebook";
    }

    function policyNotebookFor(plan: ExamPlan): string {
        const chosen = policyNotebookIDs[plan.id];
        if (chosen) return chosen;
        return plan.scopeKind === "notebook" ? plan.scopeId : "";
    }

    /** 计划 + 用户选择 → 最终作用域（口径在 exam-plan-sync 的纯函数里，单测覆盖） */
    function resolvePolicyScope(plan: ExamPlan): NativePolicyScope | null {
        return resolveNativePolicyScope({
            plan,
            choice: policyChoiceFor(plan),
            documentID: currentDocumentID(),
            notebookID: policyNotebookFor(plan),
        });
    }

    /** 按钮禁用原因：如实说明当前选择为什么不可写，而不是笼统「不支持」 */
    function policyDisabledReason(plan: ExamPlan): string {
        if (!isV2Active(resolveV2()) || !hasV2TransportAvailable()) return t.exam.policyUnsupported;
        const choice = policyChoiceFor(plan);
        if (choice === "plan") return t.exam.policyUnsupported;
        if (choice === "document") return t.exam.policyNoDocument;
        return t.exam.policyPickNotebook;
    }

    function choosePolicyScope(planID: string, choice: PolicyScopeChoice) {
        policyScopeChoices = { ...policyScopeChoices, [planID]: choice };
    }

    function choosePolicyNotebook(planID: string, notebookID: string) {
        policyNotebookIDs = { ...policyNotebookIDs, [planID]: notebookID };
    }

    /** 复用现有回执通道广播「计划相关数据已变」；best-effort，失败不影响已落定的内核写入。 */
    function notifyPlansChanged() {
        try {
            const plugin: any = (globalThis as any).__lvCardsPlugin;
            const rpc: any = plugin?.kernel?.rpc;
            if (!rpc?.call) return;
            const sourceID = String(plugin?.examPlansSourceID ?? "lv-cards-exam-plan");
            const sequence = Number(plugin?.examPlansSequence ?? 0) + 1;
            const notice = createExamPlansChangedNotice(sourceID, sequence);
            void Promise.resolve(rpc.call["siyuan-lv-cards.publish-exam-plans-changed"](notice)).catch(() => undefined);
        } catch {
            /* 通知失败不回滚已写入的原生策略 */
        }
    }

    async function syncPlanPolicy(plan: ExamPlan) {
        if (policyBusyId) return;
        const scope = resolvePolicyScope(plan);
        if (!scope) {
            setPolicyNote(plan.id, t.exam.policyUnsupported, "warn");
            return;
        }
        const v2State = resolveV2();
        if (!isV2Active(v2State) || !hasV2TransportAvailable()) {
            setPolicyNote(plan.id, t.exam.policyUnsupported, "warn");
            return;
        }
        const targetDate = examTargetDateMs(plan.examDate);
        if (targetDate === null) {
            setPolicyNote(plan.id, t.exam.policyUnsupported, "warn");
            return;
        }
        policyBusyId = plan.id;
        setPolicyNote(plan.id, t.exam.policyReading, "muted");
        try {
            const desired = { priority: "exam", targetDate };
            const signature = studyPolicySignature(desired);
            const guardKey = `${scope.scopeType}:${scope.scopeID}`;
            if (!policyWriteGuard.shouldWrite(guardKey, signature)) {
                setPolicyNote(plan.id, t.exam.policySkipped, "muted");
                return;
            }
            const snapshot = await readV2StudyPolicySafe(v2State, scope.scopeType, scope.scopeID);
            if (!snapshot) {
                setPolicyNote(plan.id, t.exam.policyUnsupported, "warn");
                return;
            }
            const decision = studyPolicySyncDecision(
                snapshot.found
                    ? { priority: snapshot.priority, targetDate: snapshot.targetDate ?? 0, revisionID: snapshot.revisionID }
                    : null,
                desired,
            );
            if (decision.action === "skip") {
                policyWriteGuard.commit(guardKey, signature);
                setPolicyNote(plan.id, t.exam.policySkipped, "muted");
                return;
            }
            const result = await writeV2StudyPolicySafe({
                v2State,
                scopeType: scope.scopeType,
                scopeID: scope.scopeID,
                priority: desired.priority,
                targetDate,
            });
            if (result.outcome === "written") {
                policyWriteGuard.commit(guardKey, signature);
                setPolicyNote(plan.id, t.exam.policySynced, "ok");
                notifyPlansChanged();
            } else if (result.outcome === "skipped") {
                policyWriteGuard.commit(guardKey, signature);
                setPolicyNote(plan.id, t.exam.policySkipped, "muted");
            } else if (result.outcome === "conflict") {
                setPolicyNote(plan.id, t.exam.policyConflict, "warn");
            } else if (result.outcome === "unsupported") {
                setPolicyNote(plan.id, t.exam.policyUnsupported, "warn");
            } else {
                setPolicyNote(plan.id, `${t.exam.policyFailed}${result.detail ?? ""}`, "warn");
            }
        } catch (error: unknown) {
            setPolicyNote(plan.id, `${t.exam.policyFailed}${friendlyError(error, i18n)}`, "warn");
        } finally {
            policyBusyId = "";
        }
    }

    // ---- T-P2-11 考前冲刺压缩排期：绑定考试日且剩余 ≤30 天自动提示；用户确认后才改到期日 ----
    type SprintNote = { text: string; tone: "ok" | "warn" | "muted" };
    let sprintBusyId = $state("");
    let sprintNotes = $state<Record<string, SprintNote>>({});
    let sprintDismissed = $state<Record<string, boolean>>({});

    function sprintT(key: string, fallback: string): string {
        const value = (t.exam as Record<string, unknown> | undefined)?.[key];
        return typeof value === "string" && value ? value : fallback;
    }

    function sprintFill(template: string, params: Record<string, string | number>): string {
        let out = template;
        for (const [key, value] of Object.entries(params)) {
            out = out.split(`\${${key}}`).join(String(value));
        }
        return out;
    }

    function setSprintNote(planID: string, text: string, tone: SprintNote["tone"]) {
        sprintNotes = { ...sprintNotes, [planID]: { text, tone } };
    }

    function sprintPromptFor(plan: ExamPlan) {
        return evaluateExamSprintPrompt(plan, Date.now());
    }

    function buildSprintConfirmText(preview: ExamSprintPreviewResult, sp: ExamSprintPlan): string {
        const lines: string[] = [];
        lines.push(sprintFill(
            sprintT(
                "sprintConfirmBody",
                "将把 ${overflow} 张到期日在考试日之后的卡片压回考前：首轮分布在 ${days} 个学习日，第 2 轮安排在后续学习日（模型计划共 ${rounds} 轮）。只改这些卡片的内核到期时间，不改卡片原文。",
            ),
            { overflow: sp.moves.length, days: sp.dayLoad.length, rounds: sp.roundsPlanned },
        ));
        if (sp.dayLoad.length > 0) {
            const dates = sp.dayLoad.map((d) => formatSprintDay(d.dueMs)).join(isChinese ? "、" : ", ");
            lines.push(sprintFill(sprintT("sprintConfirmDates", "首轮日期：${dates}"), { dates }));
        }
        if (sp.skippedSuspended > 0) {
            lines.push(sprintFill(
                sprintT("sprintConfirmSuspended", "另有 ${n} 张暂停/埋藏卡保持原样，不会改期。"),
                { n: sp.skippedSuspended },
            ));
        }
        if (preview.truncated) {
            lines.push(sprintT("sprintTruncated", "范围卡片超过单次读取上限，本次只处理已读取的卡片。"));
        }
        return lines.join("\n");
    }

    function formatSprintDay(ms: number): string {
        const d = new Date(ms);
        const pad = (n: number) => String(n).padStart(2, "0");
        return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    }

    async function startExamSprint(plan: ExamPlan) {
        if (sprintBusyId) return;
        sprintBusyId = plan.id;
        setSprintNote(plan.id, sprintT("sprintScanning", "正在读取范围内卡片并计算压缩排期…"), "muted");
        try {
            const preview = await previewExamSprint({
                plan,
                v2State: resolveV2(),
                dailyCap: getDailyCap(),
            });
            const sp = preview.plan;
            if (sp.reason === "no-overflow") {
                setSprintNote(plan.id, sprintT("sprintNoOverflow", "范围内没有到期日落在考试日之后的卡片，无需压缩。"), "ok");
                return;
            }
            if (sp.reason === "not-enough-days") {
                setSprintNote(plan.id, sprintT("sprintNotEnoughDays", "距考试不足 2 个学习日，无法保证「首轮 + 后续学习日第 2 轮」，未做任何修改。"), "warn");
                return;
            }
            if (sp.reason !== "ok" || sp.moves.length === 0) {
                setSprintNote(plan.id, sprintT("sprintIneligible", "当前计划不在可压缩范围（已停用、已归档或考试日期无效），未做任何修改。"), "warn");
                return;
            }
            const confirmed = await lvConfirm({
                title: sprintT("sprintConfirmTitle", "开启考前冲刺压缩排期"),
                content: buildSprintConfirmText(preview, sp),
            });
            if (!confirmed) {
                setSprintNote(plan.id, sprintT("sprintCancelled", "已取消，未修改任何到期日。"), "muted");
                return;
            }
            const result = await applyExamSprintMoves({ v2State: resolveV2(), moves: sp.moves });
            const days = sp.dayLoad.length;
            let text: string;
            let tone: SprintNote["tone"];
            if (result.failed === 0 || result.applied > 0) {
                const base = result.failed === 0
                    ? sprintFill(
                        sprintT("sprintApplied", "已把 ${n} 张超考期卡片压回考前：首轮分布在 ${days} 个学习日，第 2 轮排在后续学习日（模型共 2 轮）。"),
                        { n: result.applied, days },
                    )
                    : sprintFill(
                        sprintT("sprintPartial", "已改期 ${applied} 张，失败 ${failed} 张（失败卡片保持原到期日）。首轮分布在 ${days} 个学习日，第 2 轮排在后续学习日（模型共 2 轮）。"),
                        { applied: result.applied, failed: result.failed, days },
                    );
                text = preview.truncated
                    ? `${base} ${sprintT("sprintTruncated", "范围卡片超过单次读取上限，本次只处理已读取的卡片。")}`
                    : base;
                tone = result.failed === 0 ? "ok" : "warn";
            } else {
                text = `${sprintT("sprintFailed", "压缩排期失败：")}${sprintFill(sprintT("sprintAllFailed", "${n} 张卡片均未能改期，请稍后重试。"), { n: result.failed })}`;
                tone = "warn";
            }
            setSprintNote(plan.id, text, tone);
        } catch (error: unknown) {
            const reason = friendlyError(error, i18n);
            const text = `${sprintT("sprintFailed", "压缩排期失败：")}${reason}`;
            setSprintNote(plan.id, text, "warn");
            onError(text);
        } finally {
            sprintBusyId = "";
        }
    }

    let formError = $state("");
    let fieldErrors = $state<Record<string, string>>({});
    let saveFailed = $state(false);

    function validatePlan(plan: ExamPlan): { name: string; examDate: string; totalCards?: number; cramDays: number } | null {
        const result = validateExamPlanInput(plan, {
            needName: t.exam.needName,
            needDate: t.exam.needDate,
            longName: isChinese ? "计划名称不能超过 120 个字符" : "Plan names must be 120 characters or fewer",
            invalidDate: isChinese ? "请输入有效的考试日期" : "Enter a valid exam date",
            invalidTotalCards: isChinese ? "总卡量须为 1 到 1,000,000 之间的整数，或留空" : "Total cards must be a whole number from 1 to 1,000,000, or blank",
            invalidCramDays: isChinese ? "考前天数须为 0 到 365 之间的整数" : "Sprint days must be a whole number from 0 to 365",
        });
        fieldErrors = result.errors;
        const firstError = Object.keys(result.errors)[0];
        if (firstError) {
            formError = result.errors[firstError];
            document.querySelector<HTMLInputElement>(`[data-exam-field="${firstError}"]`)?.focus();
            return null;
        }
        formError = "";
        return result.value;
    }

    async function save() {
        if (!editing) {
            return;
        }
        if (savingPlan) return;
        const valid = validatePlan(editing);
        if (!valid) return;
        savingPlan = true;
        saveFailed = false;
        try {
            await onSavePlan({ ...editing, ...valid });
            editing = null;
            fieldErrors = {};
        } catch (error) {
            saveFailed = true;
            const reason = friendlyError(error, i18n);
            formError = isChinese ? `保存考试计划失败：${reason}。请重试。` : `Could not save the exam plan: ${reason}. Please retry.`;
        } finally {
            savingPlan = false;
        }
    }

    async function runPlanAction(action: () => Promise<ExamPlansData>) {
        if (actionBusy) return;
        actionBusy = true;
        actionError = "";
        try {
            await action();
            retryAction = null;
        } catch (error) {
            retryAction = action;
            const reason = friendlyError(error, i18n);
            actionError = isChinese ? `保存考试计划失败：${reason}。可重试。` : `Could not save the exam plan: ${reason}. Retry is available.`;
        } finally {
            actionBusy = false;
        }
    }

    function retryPlanAction() {
        if (retryAction) void runPlanAction(retryAction);
    }

    async function deletePlan(plan: ExamPlan) {
        const title = plan.name || t.exam.untitled;
        const consequence = isChinese ? "删除后无法恢复。" : "This cannot be undone.";
        if (!await lvConfirm({
            title: t.exam.delete,
            content: `${t.exam.delete} “${title}”？${consequence}`,
        })) return;
        void runPlanAction(() => onDeletePlan(plan.id));
    }

    function onWindowKeydown(e: KeyboardEvent) {
        if (editing) return;
        if (!shouldHandleWindowShortcut(e, pageRootEl)) return;
        if ((e.key === "+" || e.key === "n" || e.key === "N") && !e.ctrlKey && !e.metaKey && !e.altKey) {
            if (!actionBusy && !savingPlan) {
                e.preventDefault();
                editing = newPlan();
                formError = "";
                fieldErrors = {};
            }
        } else if (e.key === "r" && !e.ctrlKey && !e.metaKey && !e.altKey) {
            if (!loadBusy) {
                e.preventDefault();
                void load();
            }
        }
    }
</script>

<svelte:window onkeydown={onWindowKeydown} />

<div class="lv-page lv-exam" bind:this={pageRootEl}>
    {#if loadError}
        <!-- AR-8：数据源全败时错误+重试优先，不用空计划列表误导 -->
        <LvError message={t.exam.loadFailed} onretry={load} retryLabel={t.dashboard.refresh} />
    {/if}
    {#if actionError}
        <LvError message={actionError} onretry={retryPlanAction} retryLabel={t.dashboard.refresh} />
    {/if}
    <div class="lv-pagehead lv-pagehead--with-actions">
        <div class="lv-pagehead-main">
            <div class="lv-eyebrow">EXAM / CRAM</div>
            <div class="lv-pagehead-title">{t.exam.title}</div>
            <p class="lv-pagehead-sub">{t.exam.pageSub}</p>
        </div>
        <div class="lv-pagehead-actions">
            {#if loadBusy}<span class="ft__smaller ft__on-surface" role="status" aria-busy="true">{isChinese ? "加载中…" : "Loading…"}</span>{/if}
            <button
                class="b3-button b3-button--outline lv-btn-new-plan"
                aria-label={`+ ${t.exam.newPlan}`}
                aria-keyshortcuts="+ n"
                title={`${t.exam.newPlan} (+ / n)`}
                disabled={actionBusy || savingPlan}
                onclick={() => { editing = newPlan(); formError = ""; fieldErrors = {}; }}
            >
                <LvIcon name="plus" size={13} />
                <span>{t.exam.newPlan}</span>
            </button>
        </div>
    </div>

    {#if plans.plans.length === 0}
        <LvEmpty text={t.exam.emptyHint} />
    {:else}
        {@const sorted = [...plans.plans].sort((a, b) => {
            const ar = a.enabled && !a.archived ? 0 : 1;
            const br = b.enabled && !b.archived ? 0 : 1;
            if (ar !== br) return ar - br;
            return (daysLeft(a.examDate) ?? 9999) - (daysLeft(b.examDate) ?? 9999);
        })}
        {#each sorted as plan (plan.id)}
            {@const left = daysLeft(plan.examDate)}
            {@const cram = plan.enabled && isCramActive(plan)}
            {@const target = plan.enabled ? targetFor(plan) : null}
            {@const quota = quotaFor(plan)}
            {@const sprintPrompt = sprintPromptFor(plan)}
            {@const sprintNote = sprintNotes[plan.id]}
            {@const policyNote = policyNotes[plan.id]}
            {@const policyScopeResolved = resolvePolicyScope(plan)}
            <div class="lv-card2 lv-plan" class:lv-plan-cram={cram}>
                <div class="fn__flex lv-plan-head">
                    <span class="lv-plan-name">{plan.name || t.exam.untitled}</span>
                    {#if cram}
                        <LvChip tone="error">{t.exam.cramOn}</LvChip>
                    {:else if left !== null && left <= 30}
                        <LvChip tone="warn">{t.exam.daysLeft.replace("${n}", String(left))}</LvChip>
                    {/if}
                    <div class="fn__flex-1"></div>
                    {#if plan.enabled}
                        <button class="b3-button lv-btn-primary" onclick={() => onReviewScope(plan.scopeKind, plan.scopeId, cram, plan.id)}>
                            <LvIcon name="cards" size={13} />
                            <span>{t.exam.startToday}</span>
                        </button>
                    {:else}
                        <button class="b3-button b3-button--outline lv-btn-tool" disabled={actionBusy || savingPlan} onclick={() => void runPlanAction(() => onSavePlan({ ...plan, enabled: true }))}>
                            <LvIcon name="refresh" size={12} />
                            <span>{t.exam.resume}</span>
                        </button>
                    {/if}
                </div>
                <div class="lv-plan-meta ft__smaller ft__on-surface">
                    {plan.examDate}
                    {#if left !== null}
                        · {left >= 0 ? t.exam.daysLeft.replace("${n}", String(left)) : t.exam.passed}
                    {/if}
                    · {scopeName(plan)}
                </div>
                {#if target !== null}
                    <div class="lv-plan-pacing">
                        <span>{t.exam.dailyTarget}: <b>{target}</b> {t.exam.cardsUnit}</span>
                        {#if paceFor(plan) !== null}
                            <!-- 时程进度（真实口径：建档→考试日的已流逝占比），替换无意义的假宽度条 -->
                            <span class="lv-plan-pace-label ft__smaller ft__on-surface">{t.exam.pace}</span>
                            <div class="lv-mini-track" style="flex:1">
                                <div class="lv-mini-fill" style={`width:${paceFor(plan)}%`}></div>
                            </div>
                            <span class="ft__smaller ft__on-surface" style="font-variant-numeric: tabular-nums">{paceFor(plan)}%</span>
                        {/if}
                    </div>
                {/if}
                {#if plan.enabled ? adviceFor(plan) : null}
                    {@const adv = adviceFor(plan)!}
                    <div class="lv-plan-advice ft__smaller ft__on-surface">
                        {#if adv.advice.infeasible === "expired"}
                            <span>{t.exam.adviceExpired}</span>
                        {:else if adv.advice.capacityUnknown}
                            <span>{t.exam.adviceCapacityUnknown.replace("${observed}", String(adv.advice.observed))}</span>
                        {:else if adv.advice.todayTarget !== null}
                            <span>{t.exam.adviceToday.replace("${n}", String(adv.advice.todayTarget))}</span>
                            {#if adv.advice.behind > 0}
                                <span> · {t.exam.adviceBehind.replace("${n}", String(adv.advice.behind))}</span>
                            {/if}
                            {#if adv.advice.infeasible === "over-capacity" && adv.advice.daysNeededAtCap !== null}
                                <span class="lv-plan-advice-warn"> · {t.exam.adviceOverCap.replace("${n}", String(adv.advice.daysNeededAtCap))}</span>
                            {/if}
                            <span style="opacity:.65">{t.exam.advicePreview}</span>
                        {/if}
                    </div>
                {/if}
                {#if quota}
                    <div class="lv-plan-quota ft__smaller" data-testid="exam-plan-quota">
                        <span>{t.exam.quotaLine
                            .replace("${review}", String(quota.reviewPerDay))
                            .replace("${new}", String(quota.newPerDay))
                            .replace("${left}", String(quota.studyDays))}</span>
                        {#if quota.reason === "over-capacity" && quota.daysNeeded !== null}
                            <span class="lv-plan-quota-warn"> · {t.exam.quotaInfeasible.replace("${days}", String(quota.daysNeeded))}</span>
                        {:else if quota.reason === "done"}
                            <span class="lv-plan-quota-ok"> · {t.exam.quotaDone}</span>
                        {/if}
                    </div>
                {/if}
                <!-- T-P2-11：绑定考试日且剩余 ≤30 天自动提示压缩排期（提醒-确认-写入，未确认不写内核） -->
                {#if sprintPrompt.eligible && !sprintDismissed[plan.id]}
                    <div class="lv-plan-sprint" data-testid="exam-sprint-prompt">
                        <div class="lv-plan-sprint-copy ft__smaller">
                            <LvIcon name="timer" size={14} />
                            <span>
                                <b>{sprintPrompt.daysLeft === 0
                                    ? sprintT("sprintToday", "今天是考试日")
                                    : sprintFill(sprintT("sprintPromptTitle", "距考试还剩 ${days} 天：开启考前冲刺压缩排期？"), { days: sprintPrompt.daysLeft ?? 0 })}</b>
                                <span class="ft__on-surface"> · {sprintT("sprintPromptDesc", "把超考期的卡片压回考前，至少复习 2 轮")}</span>
                            </span>
                        </div>
                        <div class="lv-plan-sprint-actions">
                            <button
                                class="b3-button b3-button--small lv-btn-primary"
                                type="button"
                                disabled={sprintBusyId === plan.id}
                                data-testid="exam-sprint-start"
                                onclick={() => void startExamSprint(plan)}
                            >
                                <LvIcon name="zap" size={12} />
                                <span>{sprintBusyId === plan.id ? "…" : sprintT("sprintAction", "开启压缩排期")}</span>
                            </button>
                            <button
                                class="b3-button b3-button--small b3-button--outline"
                                type="button"
                                disabled={sprintBusyId === plan.id}
                                data-testid="exam-sprint-dismiss"
                                onclick={() => { sprintDismissed = { ...sprintDismissed, [plan.id]: true }; }}
                            >
                                <span>{sprintT("sprintDismiss", "暂不")}</span>
                            </button>
                        </div>
                    </div>
                {/if}
                {#if sprintNote}
                    <div
                        class="lv-plan-sprintnote ft__smaller"
                        class:is-ok={sprintNote.tone === "ok"}
                        class:is-warn={sprintNote.tone === "warn"}
                        role="status"
                        data-testid="exam-sprint-note"
                    >
                        {sprintNote.text}
                    </div>
                {/if}
                <!-- WO-10 补：原生学习策略作用域选择器——卡包/全部计划也能把目标日写进文档或笔记本 -->
                <div class="lv-plan-policyrow" data-testid="exam-plan-policy-scope">
                    <label class="lv-plan-policyfield">
                        <span class="ft__smaller ft__on-surface">{t.exam.policyScopeLabel}</span>
                        <select
                            class="b3-select lv-plan-policyselect"
                            aria-label={t.exam.policyScopeLabel}
                            value={policyChoiceFor(plan)}
                            onchange={(e) => choosePolicyScope(plan.id, (e.currentTarget as HTMLSelectElement).value as PolicyScopeChoice)}
                        >
                            {#if plan.scopeKind === "notebook"}
                                <option value="plan">{t.exam.policyScopePlan}</option>
                            {/if}
                            <option value="document">{t.exam.policyScopeDocument}</option>
                            <option value="notebook">{t.exam.policyScopeNotebook}</option>
                        </select>
                    </label>
                    {#if policyChoiceFor(plan) === "document"}
                        <span class="lv-plan-policytarget ft__smaller ft__on-surface">
                            {currentDocumentID() ? t.exam.policyScopeDocumentReady : t.exam.policyNoDocument}
                        </span>
                    {:else if policyChoiceFor(plan) === "notebook"}
                        <select
                            class="b3-select lv-plan-policyselect"
                            aria-label={t.exam.policyScopeNotebook}
                            value={policyNotebookFor(plan)}
                            onchange={(e) => choosePolicyNotebook(plan.id, (e.currentTarget as HTMLSelectElement).value)}
                        >
                            <option value="">{t.exam.policyPickNotebook}</option>
                            {#each notebooks as nb (nb.id)}
                                <option value={nb.id}>{nb.name}</option>
                            {/each}
                        </select>
                    {/if}
                    <button
                        class="b3-button b3-button--small b3-button--outline lv-btn-plan-action"
                        disabled={actionBusy || savingPlan || policyBusyId === plan.id || !policyScopeResolved}
                        title={policyScopeResolved ? t.exam.syncPolicy : policyDisabledReason(plan)}
                        data-testid="exam-plan-sync-policy"
                        onclick={() => void syncPlanPolicy(plan)}
                    >
                        <LvIcon name="check" size={12} />
                        <span>{policyBusyId === plan.id ? "…" : t.exam.syncPolicy}</span>
                    </button>
                    {#if !policyScopeResolved}
                        <span class="lv-plan-policywhy ft__smaller ft__on-surface">{policyDisabledReason(plan)}</span>
                    {/if}
                </div>
                <div class="fn__flex lv-plan-actions">
                    <button class="b3-button b3-button--small b3-button--outline lv-btn-plan-action" disabled={actionBusy || savingPlan} onclick={() => { editing = { ...plan }; formError = ""; fieldErrors = {}; }}>
                        <LvIcon name="edit" size={12} />
                        <span>{t.exam.edit}</span>
                    </button>
                    <button class="b3-button b3-button--small b3-button--outline lv-btn-plan-action" onclick={() => onReport(plan)}>
                        <LvIcon name="book" size={12} />
                        <span>{t.exam.report}</span>
                    </button>
                    <!-- AR-5：写入中禁点，失败 toast 给原因（文档写入失败可重试） -->
                    <button class="b3-button b3-button--small b3-button--outline lv-btn-plan-action" disabled={reportBusyId === plan.id} onclick={() => writeDoc(plan)}>
                        <LvIcon name="edit" size={12} />
                        <span>{reportBusyId === plan.id ? "…" : t.exam.writeDoc}</span>
                    </button>
                    <button class="b3-button b3-button--small b3-button--outline lv-btn-plan-action" disabled={actionBusy || savingPlan} onclick={() => void runPlanAction(() => onSavePlan({ ...plan, archived: true, enabled: false }))}>
                        <LvIcon name="inbox" size={12} />
                        <span>{t.exam.archive}</span>
                    </button>
                    <!-- WO-10：写原生学习策略已移到上方「原生学习策略作用域」行（卡包/全部计划也能写文档或笔记本） -->
                    <button class="b3-button b3-button--small b3-button--outline lv-btn-plan-action" disabled={actionBusy || savingPlan} onclick={() => void runPlanAction(() => onSavePlan({ ...plan, enabled: !plan.enabled, archived: false }))}>
                        <LvIcon name="moon" size={12} />
                        <span>{plan.enabled ? t.exam.pause : t.exam.enable}</span>
                    </button>
                    <button class="b3-button b3-button--small b3-button--outline lv-btn-plan-action lv-menu-danger" disabled={actionBusy || savingPlan} onclick={() => deletePlan(plan)}>
                        <LvIcon name="trash" size={12} />
                        <span>{t.exam.delete}</span>
                    </button>
                </div>
                {#if policyNote}
                    <div class="lv-plan-policy ft__smaller" class:is-warn={policyNote.tone === "warn"} class:is-ok={policyNote.tone === "ok"} role="status">
                        {policyNote.text}
                    </div>
                {/if}
            </div>
        {/each}
    {/if}
</div>

<!-- 编辑器：轻量内联表单（单计划），走 LvSection -->
{#if editing}
<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
<div
    class="lv-editmask"
    role="presentation"
    onclick={closeEditor}
>
        <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
        <div
            class="lv-card2 lv-editcard"
            role="dialog"
            aria-modal="true"
            aria-label={editing.id && plans.plans.some(p => p.id === editing.id) ? t.exam.editPlan : t.exam.newPlan}
            tabindex="-1"
            bind:this={editorEl}
            onclick={(e) => e.stopPropagation()}
            onkeydown={(e) => {
                if (e.key === "Escape") {
                    e.preventDefault();
                    e.stopPropagation();
                }
            }}
        >
            <div class="lv-secthead">{editing.id && plans.plans.some(p => p.id === editing.id) ? t.exam.editPlan : t.exam.newPlan}</div>
            {#if formError}
                <div class="lv-form-error" role="alert" aria-live="assertive">{formError}</div>
            {/if}
            <form onsubmit={(event) => { event.preventDefault(); void save(); }}>
            <LvRow label={t.exam.planName}>
                <input
                    class="b3-text-field fn__size-200"
                    aria-label={t.exam.planName}
                    aria-invalid={Boolean(fieldErrors.name)}
                    aria-describedby={fieldErrors.name ? "exam-name-error" : undefined}
                    data-exam-field="name"
                    bind:value={editing.name}
                    placeholder={t.exam.untitled}
                    spellcheck="false"
                    autocomplete="off"
                />
            </LvRow>
            {#if fieldErrors.name}<div class="lv-field-error" id="exam-name-error" role="alert" aria-live="assertive">{fieldErrors.name}</div>{/if}
            <LvRow label={t.exam.examDateLabel}>
                <input class="b3-text-field fn__size-200" aria-label={t.exam.examDateLabel} aria-invalid={Boolean(fieldErrors.examDate)} aria-describedby={fieldErrors.examDate ? "exam-date-error" : undefined} data-exam-field="examDate" type="date" bind:value={editing.examDate} />
            </LvRow>
            {#if fieldErrors.examDate}<div class="lv-field-error" id="exam-date-error" role="alert" aria-live="assertive">{fieldErrors.examDate}</div>{/if}
            <LvRow label={t.exam.scopeLabel}>
                {#snippet children()}
                    <select
                        class="b3-select fn__size-200"
                        bind:value={editing.scopeId}
                        onchange={(e) => {
                            const v = (e.target as HTMLSelectElement).value;
                            if (v === "all") { editing!.scopeKind = "all"; editing!.scopeId = ""; editing!.scopeName = t.exam.scopeAll; }
                            else if (v.startsWith("deck:")) { editing!.scopeKind = "deck"; editing!.scopeId = v.slice(5); editing!.scopeName = decks.find(d => d.id === editing!.scopeId)?.name ?? ""; }
                            else if (v.startsWith("notebook:")) { editing!.scopeKind = "notebook"; editing!.scopeId = v.slice(9); editing!.scopeName = notebooks.find(n => n.id === editing!.scopeId)?.name ?? ""; }
                        }}
                    >
                        <option value="all" selected={editing.scopeKind === "all"}>{t.exam.scopeAll}</option>
                        <optgroup label={t.dashboard.decks}>
                            {#each decks as d (d.id)}
                                <option value={`deck:${d.id}`} selected={editing.scopeKind === "deck" && editing.scopeId === d.id}>{d.name}</option>
                            {/each}
                        </optgroup>
                        <optgroup label={t.review.scopeNotebooks}>
                            {#each notebooks as n (n.id)}
                                <option value={`notebook:${n.id}`} selected={editing.scopeKind === "notebook" && editing.scopeId === n.id}>{n.name}</option>
                            {/each}
                        </optgroup>
                    </select>
                {/snippet}
            </LvRow>
            <LvRow label={t.exam.totalCardsLabel} hint={t.exam.totalCardsHint}>
                <input
                    class="b3-text-field fn__size-60"
                    aria-label={t.exam.totalCardsLabel}
                    aria-invalid={Boolean(fieldErrors.totalCards)}
                    aria-describedby={fieldErrors.totalCards ? "exam-total-error" : undefined}
                    data-exam-field="totalCards"
                    type="number"
                    inputMode="numeric"
                    min="1"
                    max="1000000"
                    step="1"
                    spellcheck="false"
                    autocomplete="off"
                    bind:value={editing.totalCards}
                />
            </LvRow>
            {#if fieldErrors.totalCards}<div class="lv-field-error" id="exam-total-error" role="alert" aria-live="assertive">{fieldErrors.totalCards}</div>{/if}
            <LvRow label={t.exam.cramDaysLabel}>
                <input
                    class="b3-text-field fn__size-60"
                    aria-label={t.exam.cramDaysLabel}
                    aria-invalid={Boolean(fieldErrors.cramDays)}
                    aria-describedby={fieldErrors.cramDays ? "exam-cram-error" : undefined}
                    data-exam-field="cramDays"
                    type="number"
                    inputMode="numeric"
                    min="0"
                    max="365"
                    step="1"
                    spellcheck="false"
                    autocomplete="off"
                    bind:value={editing.cramDays}
                />
            </LvRow>
            {#if fieldErrors.cramDays}<div class="lv-field-error" id="exam-cram-error" role="alert" aria-live="assertive">{fieldErrors.cramDays}</div>{/if}
            <div class="b3-dialog__action">
                <button
                    class="b3-button b3-button--cancel"
                    type="button"
                    disabled={savingPlan}
                    aria-keyshortcuts="Escape"
                    title={`${window.siyuan?.languages?.cancel ?? "取消"} (Esc)`}
                    onclick={() => (editing = null)}
                >
                    {window.siyuan?.languages?.cancel ?? "取消"}
                </button>
                <div class="fn__space"></div>
                <button class="b3-button lv-btn-primary" type="submit" disabled={savingPlan}>{savingPlan ? (isChinese ? "保存中…" : "Saving…") : saveFailed ? (isChinese ? "重试保存" : "Retry save") : window.siyuan?.languages?.confirm ?? "确认"}</button>
            </div>
            </form>
        </div>
    </div>
{/if}

<style>
    .lv-exam {
        display: flex;
        flex-direction: column;
        gap: var(--lv-sp-3);

        .b3-button {
            touch-action: manipulation;
            user-select: none;
            -webkit-user-select: none;

            &:focus-visible {
                outline: none;
                box-shadow: var(--lv-focus-ring);
            }
        }
    }
    .lv-pagehead-sub {
        max-width: 48em;
        text-wrap: pretty;
        line-height: var(--lv-lh-reading, 1.65);
    }
    .lv-plan {
        position: relative;
        padding: calc(var(--lv-space-unit) * 9) calc(var(--lv-space-unit) * 10);
        margin-bottom: var(--lv-sp-3);
        border-radius: var(--lv-r-l);
        background: var(--lv-color-surface);
        border: 1px solid var(--lv-border);
        box-shadow: var(--lv-shadow-1), var(--lv-inset-shine);
        content-visibility: auto;
        contain-intrinsic-size: 0 120px;
        transition: transform var(--lv-dur-2) var(--lv-ease),
            border-color var(--lv-dur-1) var(--lv-ease),
            box-shadow var(--lv-dur-2) var(--lv-ease);

        &:hover {
            transform: translateY(-2px);
            border-color: var(--lv-border-strong);
            box-shadow: var(--lv-shadow-2), var(--lv-inset-shine);
        }
    }
    .lv-plan-cram {
        border-color: var(--lv-danger-border);
        background: var(--lv-danger-soft);
        box-shadow: var(--lv-shadow-1);
    }
    .lv-plan-head { align-items: center; gap: var(--lv-sp-2); margin-bottom: calc(var(--lv-space-unit) * 3); }
    .lv-plan-name { font-weight: var(--lv-fw-bold); font-size: var(--lv-type-label-size); letter-spacing: -0.01em; text-wrap: balance; }
    .lv-plan-meta {
        margin: var(--lv-sp-1) 0;
        font-variant-numeric: tabular-nums;
        max-width: 48em;
        text-wrap: pretty;
        line-height: var(--lv-lh-reading, 1.65);
    }
    .lv-plan-pacing {
        display: flex; align-items: center; gap: var(--lv-sp-3);
        font-size: var(--lv-type-control-size); color: var(--lv-color-text-muted);
        margin: var(--lv-sp-2) 0;
        b { color: var(--lv-color-data-text); font-variant-numeric: tabular-nums; }
        .lv-mini-track .lv-mini-fill { background: var(--lv-color-data); }
    }
    .lv-plan-advice {
        display: flex; flex-wrap: wrap; gap: calc(var(--lv-space-unit) * 2); align-items: baseline;
        margin: var(--lv-sp-1) 0 0;
        max-width: 48em;
        text-wrap: pretty;
        line-height: var(--lv-lh-reading, 1.65);
    }
    .lv-plan-actions {
        gap: var(--lv-sp-1);
        flex-wrap: wrap;
        border-top: 1px solid color-mix(in srgb, var(--lv-color-text) 8%, transparent);
        padding-top: var(--lv-sp-2);
        margin-top: var(--lv-sp-3);
    }
    .lv-plan-advice-warn { color: var(--lv-color-warning); }
    /* WO-10 备考倒排配额 + 原生策略回执 */
    .lv-plan-quota {
        margin: var(--lv-sp-2) 0 0;
        display: flex;
        flex-wrap: wrap;
        gap: var(--lv-sp-1);
        align-items: baseline;
        color: var(--lv-color-text-muted);
        font-variant-numeric: tabular-nums;
        text-wrap: pretty;
    }
    .lv-plan-quota-warn { color: var(--lv-color-warning); }
    .lv-plan-quota-ok { color: var(--lv-color-success); }
    /* T-P2-11 考前冲刺压缩排期提示条（桌面 + 390 自适应，主操作 ≥44px 热区） */
    .lv-plan-sprint {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: var(--lv-sp-1) var(--lv-sp-2);
        margin: var(--lv-sp-2) 0 0;
        padding: calc(var(--lv-space-unit) * 4) calc(var(--lv-space-unit) * 5);
        border-radius: var(--lv-r-m, 10px);
        border: 1px solid color-mix(in srgb, var(--lv-color-brand) 26%, var(--lv-border));
        background: color-mix(in srgb, var(--lv-color-brand) 7%, var(--lv-color-surface));
        min-width: 0;
    }
    .lv-plan-sprint-copy {
        display: flex;
        align-items: flex-start;
        gap: var(--lv-sp-1);
        flex: 1 1 260px;
        min-width: 0;
        text-wrap: pretty;
        line-height: var(--lv-lh-reading, 1.65);
    }
    .lv-plan-sprint-copy > span { min-width: 0; overflow-wrap: anywhere; }
    .lv-plan-sprint-copy svg { flex: none; margin-top: 0.2em; color: var(--lv-color-brand); }
    .lv-plan-sprint-actions {
        display: flex;
        flex-wrap: wrap;
        gap: var(--lv-sp-1);
        align-items: center;
        min-width: 0;
    }
    .lv-plan-sprintnote {
        margin: var(--lv-sp-1) 0 0;
        color: var(--lv-color-text-muted);
        text-wrap: pretty;
        overflow-wrap: anywhere;
        line-height: var(--lv-lh-reading, 1.65);
    }
    .lv-plan-sprintnote.is-ok { color: var(--lv-color-success); }
    .lv-plan-sprintnote.is-warn { color: var(--lv-color-warning); }
    @media (max-width: 430px) {
        .lv-plan-sprint { flex-direction: column; align-items: stretch; }
        .lv-plan-sprint-actions .b3-button { flex: 1 1 auto; min-height: 44px; }
    }
    .lv-plan-policy {
        margin: var(--lv-sp-2) 0 0;
        color: var(--lv-color-text-muted);
        text-wrap: pretty;
    }
    .lv-plan-policy.is-ok { color: var(--lv-color-success); }
    .lv-plan-policy.is-warn { color: var(--lv-color-warning); }
    /* WO-10 原生学习策略作用域选择器（桌面 + 390，热区 ≥44px 在移动断点） */
    .lv-plan-policyrow {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: var(--lv-sp-2);
        margin: var(--lv-sp-2) 0 0;
    }
    .lv-plan-policyfield {
        display: inline-flex;
        align-items: center;
        gap: var(--lv-sp-1);
        min-width: 0;
    }
    .lv-plan-policyselect {
        max-width: min(46vw, 220px);
        min-height: 30px;
        padding: 2px 6px;
        border-radius: var(--lv-input-radius);
        border: 1px solid var(--lv-border);
        background: var(--lv-color-surface-subtle);
        color: var(--lv-color-text);
    }
    .lv-plan-policytarget,
    .lv-plan-policywhy {
        min-width: 0;
        overflow-wrap: anywhere;
    }
    @media (max-width: 430px) {
        .lv-plan-policyrow {
            gap: var(--lv-sp-1);
        }
        .lv-plan-policyselect {
            max-width: 100%;
            min-height: 44px;
        }
        .lv-plan-policyrow .b3-button {
            min-height: 44px;
        }
    }
    .lv-editmask {
        position: fixed; inset: 0; z-index: var(--lv-z-host-overlay);
        background: color-mix(in srgb, black 38%, transparent);
        display: flex; align-items: flex-start; justify-content: center;
        padding: var(--lv-sp-5);
        padding-bottom: max(var(--lv-sp-5), env(safe-area-inset-bottom, 0px));
        overflow-y: auto;
        -webkit-overflow-scrolling: touch;
        touch-action: pan-y;

        @supports (backdrop-filter: blur(8px)) or (-webkit-backdrop-filter: blur(8px)) {
            backdrop-filter: blur(8px);
            -webkit-backdrop-filter: blur(8px);
        }
    }
    .lv-editcard {
        width: 520px;
        max-width: 94vw;
        max-height: calc(var(--lv-vv-h, 100dvh) - 24px);
        overflow-y: auto;
        margin-top: 6vh;
        border-radius: var(--lv-r-dialog);
        box-shadow: var(--lv-shadow-3), var(--lv-inset-shine);
        background: var(--lv-color-surface);
        border: 1px solid var(--lv-border);
        animation: lv-modal-pop var(--lv-dur-2) var(--lv-ease);

        .b3-button {
            touch-action: manipulation;
            user-select: none;
            -webkit-user-select: none;

            &:focus-visible {
                outline: none;
                box-shadow: var(--lv-focus-ring);
            }
        }

        .b3-text-field,
        .b3-select {
            touch-action: manipulation;
            transition: border-color var(--lv-dur-1) var(--lv-ease), box-shadow var(--lv-dur-1) var(--lv-ease);

            &:focus-visible {
                outline: none;
                box-shadow: var(--lv-focus-ring);
                border-color: var(--lv-color-brand);
            }
        }
    }
    .lv-form-error {
        color: var(--lv-color-danger);
        font-size: var(--lv-type-control-size);
        margin-bottom: var(--lv-sp-2);
        max-width: 48em;
        text-wrap: pretty;
        line-height: var(--lv-lh-reading, 1.65);
    }
    .lv-field-error {
        color: var(--lv-color-danger);
        font-size: var(--lv-type-control-size);
        margin: 0 0 var(--lv-sp-1);
        max-width: 48em;
        text-wrap: pretty;
    }

    @media (max-width: 740px) {
        .lv-plan-head {
            align-items: flex-start;
            flex-wrap: wrap;
            .lv-plan-name { flex: 1 1 180px; min-width: 0; overflow-wrap: anywhere; }
            .fn__flex-1 { display: none; }
            > .b3-button { flex: 1 1 100%; }
        }
        .lv-plan-pacing { flex-wrap: wrap; }
        .lv-plan-actions { justify-content: flex-start; }
    }
</style>
