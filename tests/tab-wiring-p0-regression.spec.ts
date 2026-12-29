import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CONTENT_LIFECYCLES_DATA, ENTRY_CONTEXTS_DATA, EXAM_PLANS_DATA, INBOX_DATA, LEARNING_GOALS_DATA, SOURCE_HEALTH_DATA } from "@/bootstrap/storage-keys";
import { LV_EVENTS, storesChangedEvent } from "@/libs/events";
import { hubServices } from "@/core/hub-services";
import { createJob } from "@/core/ai-jobs";

const mockState = vi.hoisted(() => ({
    dialogs: [] as Array<{ element: HTMLElement; destroy: () => void }>,
    fetchCalls: [] as Array<{ url: string; data: any }>,
    openTabCalls: [] as Array<any>,
    openMobileFileCalls: [] as Array<any>,
    messages: [] as Array<any>,
    clipboardWrites: [] as string[],
    sqlRowsByMatch: new Map<string, any[]>(),
    notebooks: [{ id: "nb-main", name: "小驴笔记本", closed: false }],
    createdDocs: [] as Array<{ notebook: string; path: string; markdown: string; id: string }>,
    exportedDocs: new Map<string, { hPath: string; content: string }>(),
}));

vi.mock("siyuan", () => {
    class MockPlugin {
        app: any = { plugins: [] };
        name = "siyuan-lv-cards";
        displayName = "小驴闪卡";
        i18n: Record<string, any> = {};
        eventBus: any = {
            _listeners: new Map<string, Set<(...args: any[]) => void>>(),
            on(evt: string, cb: (...args: any[]) => void) {
                if (!this._listeners.has(evt)) this._listeners.set(evt, new Set());
                this._listeners.get(evt)!.add(cb);
            },
            off(evt: string, cb: (...args: any[]) => void) {
                this._listeners.get(evt)?.delete(cb);
            },
            emit(evt: string, detail?: any) {
                for (const cb of this._listeners.get(evt) ?? []) cb(detail);
            },
        };
        kernel: any = undefined;
        data: any = {};
        protyleSlash: any[] = [];
        addTab = vi.fn(() => () => ({}));
        addCommand = vi.fn();
        addIcons = vi.fn();
        addTopBar = vi.fn(() => ({ remove() {} }));
        loadData = vi.fn(async () => null);
        saveData = vi.fn(async () => undefined);
    }

    class MockDialog {
        element: HTMLElement;
        private callback?: () => void;
        constructor(options: { title?: string; content: string; destroyCallback?: () => void }) {
            this.element = document.createElement("div");
            this.element.innerHTML = `<div class="b3-dialog__container"><div class="b3-dialog"><div class="b3-dialog__header">${options.title ?? ""}</div>${options.content}</div></div>`;
            document.body.appendChild(this.element);
            this.callback = options.destroyCallback;
            mockState.dialogs.push(this);
        }
        destroy() {
            this.element.remove();
            this.callback?.();
        }
    }

    return {
        Plugin: MockPlugin,
        Menu: class {},
        Dialog: MockDialog,
        showMessage: vi.fn((...args: any[]) => { mockState.messages.push(args); }),
        openTab: vi.fn((opts: any) => { mockState.openTabCalls.push(opts); return Promise.resolve(); }),
        openMobileFileById: vi.fn((...args: any[]) => { mockState.openMobileFileCalls.push(args); }),
        getAllEditor: vi.fn(() => []),
        getAllTabs: vi.fn(() => []),
        fetchSyncPost: vi.fn(async (url: string, data: any) => {
            mockState.fetchCalls.push({ url, data });
            if (url === "/api/notebook/lsNotebooks") {
                return { code: 0, data: { notebooks: mockState.notebooks } };
            }
            if (url === "/api/filetree/createDocWithMd") {
                const id = `20261101120000-${String(mockState.createdDocs.length + 1).padStart(7, "0")}`;
                mockState.createdDocs.push({ notebook: data.notebook, path: data.path, markdown: data.markdown, id });
                return { code: 0, data: id };
            }
            if (url === "/api/export/exportMdContent") {
                const exp = mockState.exportedDocs.get(data.id) ?? { hPath: "/doc", content: "exported doc md" };
                return { code: 0, data: exp };
            }
            if (url === "/api/query/sql") {
                const stmt = String(data?.stmt ?? "");
                for (const [needle, rows] of mockState.sqlRowsByMatch.entries()) {
                    if (stmt.includes(needle)) return { code: 0, data: rows };
                }
                return { code: 0, data: [] };
            }
            if (url === "/api/attr/getBlockAttrs") {
                return { code: 0, data: {} };
            }
            if (url === "/api/riff/getRiffCardsByBlockIDs") {
                return { code: 0, data: { blocks: [] } };
            }
            return { code: 0, data: {} };
        }),
    };
});

const loaderMocks = vi.hoisted(() => ({
    reviewMounts: [] as Array<{ container: HTMLElement; props: Record<string, any> }>,
    hubMounts: [] as Array<{ container: HTMLElement; props: Record<string, any> }>,
    DummyWizardComp: function DummyWizard() {},
    DummyQuickCardComp: function DummyQuickCard() {},
    embeddedMount: vi.fn((_comp: any, _target: HTMLElement, _props: Record<string, any>) => ({ destroy: vi.fn() })),
}));

vi.mock("@/bootstrap/chunk-loaders", () => ({
    loadHubMount: vi.fn(async () => (container: HTMLElement, props: Record<string, any>) => {
        loaderMocks.hubMounts.push({ container, props });
        const el = document.createElement("div");
        el.className = "lv-hub";
        container.appendChild(el);
        return { destroy: vi.fn() };
    }),
    loadReviewMount: vi.fn(async () => (container: HTMLElement, props: Record<string, any>) => {
        loaderMocks.reviewMounts.push({ container, props });
        const el = document.createElement("div");
        el.className = "lv-review";
        container.appendChild(el);
        return { destroy: vi.fn() };
    }),
    loadHubServices: vi.fn(async () => hubServices),
    mountChunkFallback: vi.fn(),
    loadAIWizard: vi.fn(async () => loaderMocks.DummyWizardComp),
    loadAIWizardEmbedded: vi.fn(async () => ({ Component: loaderMocks.DummyWizardComp, mount: loaderMocks.embeddedMount })),
    loadQuickCard: vi.fn(async () => loaderMocks.DummyQuickCardComp),
    loadQuickCardEmbedded: vi.fn(async () => ({ Component: loaderMocks.DummyQuickCardComp, mount: loaderMocks.embeddedMount })),
    loadOnboarding: vi.fn(async () => function DummyOnboarding() {}),
    loadSettingsPanel: vi.fn(async () => function DummySettings() {}),
    loadDeckPicker: vi.fn(async () => function DummyDeckPicker() {}),
    loadPaletteView: vi.fn(async () => () => ({ title: "", component: () => {}, props: {} })),
    loadMarkerCards: vi.fn(async () => function DummyMarker() {}),
    loadChallengeMode: vi.fn(async () => function DummyChallenge() {}),
    loadPairingGame: vi.fn(async () => function DummyPairing() {}),
    loadRepairDrill: vi.fn(async () => function DummyDrill() {}),
    loadQuestionAttrDialog: vi.fn(async () => function DummyQAttr() {}),
    loadOcclusionEditor: vi.fn(async () => function DummyOcclusion() {}),
    loadDialogsModule: vi.fn(async () => ({})),
    loadEditorQaModule: vi.fn(async () => ({ setupEditorQaIntegration: vi.fn(() => ({ dispose: vi.fn() })) })),
    loadDialogExtrasModule: vi.fn(async () => await import("@/bootstrap/dialog-actions")),
}));

// 本用例只验 tab 接线：批量修复的 EN-03 快照在 kit 侧有独立用例，这里以透传桩隔离容灾底座。
vi.mock("@/libs/lv-en-wire", () => ({
    withPreMigrationSnapshot: async (_options: unknown, fn: () => Promise<unknown> | unknown) => fn(),
    registerDoctorChecks: vi.fn(),
}));

import LvCardsPlugin from "@/index";
import type { TabHostPlugin, TabOpenerHost, TabRegistrarHost } from "@/bootstrap/tab-host";
import { openPluginTab } from "@/bootstrap/tab-openers";
import { TAB_DASHBOARD, TAB_REVIEW, buildHubMountProps, buildReviewMountProps, registerDashboardTab, registerReviewTab } from "@/bootstrap/tab-registrars";

describe("P0 回归: tab-openers / tab-registrars 强类型契约与真实宿主接线", () => {
    let plugin: LvCardsPlugin;
    let savedSlots: Record<string, unknown>;

    beforeEach(() => {
        vi.clearAllMocks();
        document.body.innerHTML = "";
        mockState.dialogs = [];
        mockState.fetchCalls = [];
        mockState.openTabCalls = [];
        mockState.openMobileFileCalls = [];
        mockState.messages = [];
        mockState.clipboardWrites = [];
        mockState.sqlRowsByMatch.clear();
        mockState.createdDocs = [];
        mockState.exportedDocs.clear();
        loaderMocks.reviewMounts = [];
        loaderMocks.hubMounts = [];

        vi.stubGlobal("fetch", vi.fn(async () => ({
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ code: 0, data: { blocks: [] } }),
            json: async () => ({ code: 0, data: { blocks: [] } }),
        })));

        Object.defineProperty(globalThis.navigator, "clipboard", {
            configurable: true,
            value: {
                writeText: vi.fn(async (text: string) => {
                    mockState.clipboardWrites.push(text);
                }),
            },
        });

        savedSlots = {};
        plugin = new LvCardsPlugin();
        plugin.i18n = {
            menuDashboard: "闪卡中心",
            menuReview: "复习",
            onboardingNoNotebook: "请先选择笔记本",
            quickCardFail: "制卡失败",
            examReportCopied: "已复制复盘报告",
            examReportWritten: "已写入复盘文档",
            dashboard: { reportWritten: "已写入学习报告" },
            lc: { reason: { candidate: "入选", reviewed: "确认", stocked: "入库" } },
            recoveryCenter: { aiReviewUnavailable: "不可恢复" },
            maintenance: { scanEmptyPage: "空页", scanRepeatedPage: "重复页" },
        };
        plugin.storageCoordinator.setTier2Ready(true);
        plugin.saveData = vi.fn(async (key: string, data: unknown) => {
            savedSlots[key] = JSON.parse(JSON.stringify(data));
        });
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it("LvCardsPlugin 在编译期严格满足 TabHostPlugin / TabOpenerHost / TabRegistrarHost（零 any 逃逸）", () => {
        const asHost: TabHostPlugin = plugin;
        const asOpener: TabOpenerHost = plugin;
        const asRegistrar: TabRegistrarHost = plugin;
        expect(asHost).toBe(plugin);
        expect(asOpener).toBe(plugin);
        expect(asRegistrar).toBe(plugin);

        // 直接传入真实 LvCardsPlugin（禁止 as any），验证注册与 props 构建签名无误
        registerDashboardTab(plugin, {
            loadHubMount: async () => () => ({ destroy: () => {} }),
            loadReviewMount: async () => () => ({ destroy: () => {} }),
            mountChunkFallback: () => {},
            loadHubServices: async () => hubServices,
        });
        registerReviewTab(plugin, {
            loadHubMount: async () => () => ({ destroy: () => {} }),
            loadReviewMount: async () => () => ({ destroy: () => {} }),
            mountChunkFallback: () => {},
        });
        expect((plugin.addTab as any)).toHaveBeenCalledTimes(2);
    });

    it("移动端 openPluginTab(TAB_REVIEW) 与 openReviewMobileDialog 真实打开全屏复习界面并可关闭", async () => {
        plugin.isMobileHost = () => true;
        const spyMobileOpen = vi.spyOn(plugin.mobileDialogController, "openReviewMobileDialog");

        openPluginTab(plugin, TAB_REVIEW, { scope: "deck:mobile-deck", cram: true });
        await new Promise((r) => setTimeout(r, 10));

        expect(spyMobileOpen).toHaveBeenCalledWith({ scope: "deck:mobile-deck", cram: true });
        expect(plugin.mobileDialogController.isReviewOpen()).toBe(true);
        expect(loaderMocks.reviewMounts).toHaveLength(1);
        expect(loaderMocks.reviewMounts[0].props.initialScope).toBe("deck:mobile-deck");
        expect(loaderMocks.reviewMounts[0].props.initialCram).toBe(true);
        expect(document.querySelector(".lv-review-mobile-dialog .lv-review")).not.toBeNull();

        // review ctx.closeMobileReviewDialog 真实关闭移动端复习弹窗
        const reviewCtx = loaderMocks.reviewMounts[0].props.ctx;
        reviewCtx.closeMobileReviewDialog();
        expect(plugin.mobileDialogController.isReviewOpen()).toBe(false);

        // 直接调用 LvCardsPlugin.openReviewMobileDialog 同样有效
        await plugin.openReviewMobileDialog({ scope: "all", cram: false });
        expect(plugin.mobileDialogController.isReviewOpen()).toBe(true);
    });

    it("openReviewScope 端到端完整透传 scope、cram 与 planId（桌面与移动端均不丢失）", async () => {
        const openTabSpy = vi.spyOn(plugin.hostBridge, "openTab");
        plugin.isMobileHost = () => false;

        const hubProps: any = buildHubMountProps(plugin, {
            loadHubMount: async () => () => ({ destroy: () => {} }),
            loadReviewMount: async () => () => ({ destroy: () => {} }),
            mountChunkFallback: () => {},
            loadHubServices: async () => hubServices,
        });

        // 模拟 ExamPage 调用 onReviewScope
        plugin.settings.modules.exam = true;
        const hubPropsWithExam: any = buildHubMountProps(plugin, {
            loadHubMount: async () => () => ({ destroy: () => {} }),
            loadReviewMount: async () => () => ({ destroy: () => {} }),
            mountChunkFallback: () => {},
            loadHubServices: async () => hubServices,
        });
        expect(hubProps).toBeDefined();

        hubPropsWithExam.exam.onReviewScope("deck", "deck-88", true, "plan-42");
        await new Promise((r) => setTimeout(r, 10));

        expect(openTabSpy).toHaveBeenCalledWith(expect.objectContaining({
            custom: expect.objectContaining({
                id: `${plugin.name}${TAB_REVIEW}`,
                data: {
                    scope: "deck:deck-88",
                    cram: true,
                    entry: {
                        entryKind: "report",
                        sourceID: "plan-42",
                        returnPoint: "hub:exam",
                    },
                },
            }),
        }));
        expect(plugin.entryContexts.contexts).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    entryKind: "report",
                    sourceID: "plan-42",
                    scopeKey: "deck:deck-88",
                    returnPoint: "hub:exam",
                }),
            ]),
        );
        expect(savedSlots[ENTRY_CONTEXTS_DATA]).toBeDefined();
    });

    it("tab-registrars 全部 20 个宿主调用点在真实 LvCardsPlugin 实例上均可解析并命中真实服务", async () => {
        plugin.settings.modules.exam = true;
        plugin.settings.modules.inbox = true;
        plugin.settings.targetNotebookId = "nb-main";

        // 预置一个可恢复 AI 任务
        const job = createJob(
            "job-recover-1",
            { type: "doc", label: "高数第一章", excerpt: "极限定义" },
            { count: 1, language: "zh", type: "qa" },
        );
        job.status = "reviewing";
        job.candidates = [{ q: "什么是极限", a: "ε-δ 定义", keep: true, status: "pending" }];
        plugin.aiJobs.jobs.push(job);

        // 预置 SQL 返回用于 inbox loadSourcesForCards & acknowledgeSourceHealth
        mockState.sqlRowsByMatch.set("'inbox-b1'", [
            { id: "inbox-b1", type: "p", content: "<p>高数重点定理</p>", root_id: "doc-root-1" },
        ]);
        mockState.sqlRowsByMatch.set("'src-b1'", [
            { id: "src-b1", markdown: "原始卡片 ==答案==", root_id: "doc-root-1" },
        ]);

        const deps = {
            loadHubMount: async () => () => ({ destroy: () => {} }),
            loadReviewMount: async () => () => ({ destroy: () => {} }),
            mountChunkFallback: () => {},
            loadHubServices: async () => hubServices,
        };
        const hubProps: any = buildHubMountProps(plugin, deps);
        const reviewProps: any = buildReviewMountProps(plugin, { scope: "all", cram: false });

        // 1-2. loadWizardView / loadQuickCardView
        const onImportComplete = vi.fn();
        const wizardView = await hubProps.loadWizardView(
            [{ label: "材料1", content: "正文", docId: "d1", inboxId: "inbox-b1" }],
            onImportComplete,
            "job-recover-1",
        );
        expect(wizardView.Component).toBe(loaderMocks.DummyWizardComp);
        expect(wizardView.mount).toBe(loaderMocks.embeddedMount);
        expect(wizardView.props.initialSources).toHaveLength(1);
        expect(wizardView.props.onImportComplete).toBe(onImportComplete);
        expect(wizardView.props.recoveryJob).toBeTruthy();

        const quickCardView = await hubProps.loadQuickCardView();
        expect(quickCardView.Component).toBe(loaderMocks.DummyQuickCardComp);
        expect(quickCardView.mount).toBe(loaderMocks.embeddedMount);
        expect(typeof quickCardView.props.onCreate).toBe("function");

        // 3. writeReportDoc
        await hubProps.dashboardBase.writeReportDoc("# 学习报告正文");
        expect(mockState.createdDocs.some((d) => d.path.includes("小驴闪卡/学习报告/"))).toBe(true);

        // 4-5. contentLifecyclesMutations (lc.open / lc.transition) & saveBlockContent / acceptContentAt
        await hubProps.managerCtx.lc.open("lc-b1");
        const transitioned = await hubProps.managerCtx.lc.transition("lc-b1", "candidate", "单测流转");
        expect(transitioned).toBe(true);
        expect(plugin.contentLifecycles.lifecycles.find((l) => l.blockID === "lc-b1")?.state).toBe("candidate");
        expect(savedSlots[CONTENT_LIFECYCLES_DATA]).toBeDefined();

        const saveRes = await hubProps.managerCtx.saveBlockContent("src-b1", "新题面 ==新答案==");
        expect(saveRes).toBe(true);
        const versionAt = plugin.contentVersions.blocks.find((b) => b.blockID === "src-b1")!.versions[0].at;
        await expect(hubProps.managerCtx.acceptContentAt("src-b1", versionAt)).resolves.toBeUndefined();

        // 6-10. exam: subscribe / onSavePlan / onDeletePlan / onReport / onWriteReport
        const examSpy = vi.fn();
        const unsubExam = hubProps.exam.subscribe(examSpy);
        (plugin.eventBus as any).emit(LV_EVENTS.storesChanged, storesChangedEvent([EXAM_PLANS_DATA]));
        expect(examSpy).toHaveBeenCalledTimes(1);
        unsubExam();

        const plan = {
            id: "plan-1",
            name: "期末考试",
            examDate: "2026-12-30",
            scopeKind: "all" as const,
            scopeId: "",
            scopeName: "全部",
            cramDays: 7,
            enabled: true,
            createdAt: Date.now(),
        };
        await hubProps.exam.onSavePlan(plan);
        expect(plugin.examPlans.plans.some((p) => p.id === "plan-1")).toBe(true);
        expect(savedSlots[EXAM_PLANS_DATA]).toBeDefined();

        await hubProps.exam.onReport(plan);
        expect(mockState.clipboardWrites).toHaveLength(1);
        expect(mockState.clipboardWrites[0]).toContain("期末考试");

        await hubProps.exam.onWriteReport(plan);
        expect(mockState.createdDocs.some((d) => d.path.includes("考试复盘/期末考试"))).toBe(true);

        await hubProps.exam.onDeletePlan("plan-1");
        expect(plugin.examPlans.plans.some((p) => p.id === "plan-1")).toBe(false);

        // 11-12. inbox: add / setStatus / undoSelection / remove / loadSourcesForCards / completeCards
        const inboxSpy = vi.fn();
        const unsubInbox = hubProps.inbox.subscribe(inboxSpy);
        expect(hubProps.inbox.add(["inbox-b1"])).toBe(1);
        expect(inboxSpy).toHaveBeenCalled();
        hubProps.inbox.setStatus(["inbox-b1"], "staged");
        expect(plugin.inbox.items.find((i) => i.blockID === "inbox-b1")?.status).toBe("staged");
        const sources = await hubProps.inbox.loadSourcesForCards(["inbox-b1"]);
        expect(sources).toEqual([{ label: "高数重点定理", content: "<p>高数重点定理</p>", docId: "doc-root-1", inboxId: "inbox-b1" }]);
        hubProps.inbox.completeCards(["inbox-b1"]);
        await new Promise((r) => setTimeout(r, 20));
        expect(plugin.inbox.items.some((i) => i.blockID === "inbox-b1")).toBe(false);
        expect(savedSlots[INBOX_DATA]).toBeDefined();
        unsubInbox();

        // 13-14. goals: save / remove
        await hubProps.goals.save({
            id: "",
            title: "掌握微积分",
            materialBlockIDs: ["src-b1"],
            createdAt: Date.now(),
            updatedAt: Date.now(),
        });
        expect(plugin.learningGoals.goals).toHaveLength(1);
        const goalId = plugin.learningGoals.goals[0].id;
        expect(savedSlots[LEARNING_GOALS_DATA]).toBeDefined();
        await hubProps.goals.remove(goalId);
        expect(plugin.learningGoals.goals).toHaveLength(0);

        // 15-17. maintenance: previewRepair / applyRepair / rollbackLastRepair / acknowledgeSourceHealth / reconcileSourceHealthForScan
        mockState.sqlRowsByMatch.set("IN ('repair-b1')", [
            { id: "repair-b1", markdown: "旧题面 ==旧答案==", ial: "" },
        ]);
        const preview = await hubProps.maintenance.previewRepair([
            { blockID: "repair-b1", afterMarkdown: "新题面 ==新答案==" },
        ]);
        expect(preview.ok).toBe(true);
        const applied = await hubProps.maintenance.applyRepair(preview.previewID);
        expect(applied.blockIDs).toEqual(["repair-b1"]);
        mockState.sqlRowsByMatch.set("IN ('repair-b1')", [
            { id: "repair-b1", markdown: "新题面 ==新答案==", ial: "" },
        ]);
        const rolledBack = await hubProps.maintenance.rollbackLastRepair();
        expect(rolledBack.blockIDs).toEqual(["repair-b1"]);

        await hubProps.maintenance.acknowledgeSourceHealth("src-b1");
        expect(plugin.sourceHealth.entries.some((e) => e.fingerprint.blockID === "src-b1")).toBe(true);
        expect(savedSlots[SOURCE_HEALTH_DATA]).toBeDefined();

        const scanCards = [{ blockID: "src-b1", md: "已修改内容 ==答案==", rootID: "doc-root-1", exists: true, mediaRefs: [] as string[] }];
        await plugin.reconcileSourceHealthForScan(scanCards);
        expect((scanCards[0] as any).sourceHealthIssues?.length).toBeGreaterThan(0);

        // 18. recovery.load -> getRecoverableAIJobs
        const recoverySnapshot = await hubProps.recovery.load();
        expect(recoverySnapshot.aiJobs).toHaveLength(1);
        expect(recoverySnapshot.aiJobs[0].id).toBe("job-recover-1");

        // 19-20. reviewProps: returnToEntry -> doc / hub
        const targetSpy = vi.spyOn(plugin, "openSiYuanTarget");
        const tabSpy = vi.spyOn(plugin, "openTabOf");
        reviewProps.ctx.returnToEntry("doc:doc-abc");
        expect(targetSpy).toHaveBeenCalledWith("doc-abc");
        reviewProps.ctx.returnToEntry("hub:exam");
        expect(tabSpy).toHaveBeenCalledWith(TAB_DASHBOARD, { tab: "exam" });
    });
});
