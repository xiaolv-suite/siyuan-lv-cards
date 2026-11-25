import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const flushMicrotasks = () => new Promise((resolve) => setTimeout(resolve, 0));

function createConnectedAnchor(): HTMLElement {
    const btn = document.createElement("button");
    btn.type = "button";
    document.body.appendChild(btn);
    return btn;
}

function createPluginStub() {
    return {
        settings: {},
        i18n: {},
        isUnloaded: false,
        isUnloading: false,
        disposerRegistry: { isDisposed: false },
        showNotice: vi.fn(),
        openDeckPicker: vi.fn(),
        addInboxItems: vi.fn(),
        addDocToReview: vi.fn(),
        removeDocFromReview: vi.fn(),
        openSiYuanTarget: vi.fn(),
        rememberSourceFingerprint: vi.fn(),
    };
}

describe("块助手分包生产路径加载边界回归（cold-load & lifecycle guards）", () => {
    beforeEach(() => {
        vi.resetModules();
        vi.restoreAllMocks();
        vi.stubEnv("NODE_ENV", "production");
        document.head.innerHTML = "";
        document.body.innerHTML = "";
        delete (window as any).__lvChunks;
        delete (window as any).__LV_BLOCK_ASSISTANT_HUB__;
        delete (window as any).LvBlockAssistant;
        try {
            localStorage.removeItem("lv_block_assistant_enabled_v1");
        } catch { /* ignore */ }
        const settings = (window as any).happyDOM?.settings;
        if (settings) {
            settings.disableCSSFileLoading = true;
            settings.handleDisabledFileLoadingAsSuccess = true;
        }
    });

    afterEach(() => {
        vi.unstubAllEnvs();
        vi.restoreAllMocks();
        delete (window as any).__lvChunks;
        delete (window as any).__LV_BLOCK_ASSISTANT_HUB__;
        delete (window as any).LvBlockAssistant;
        try {
            localStorage.removeItem("lv_block_assistant_enabled_v1");
        } catch { /* ignore */ }
    });

    it("生产路径冷加载 dialogs chunk 失败时：不抛未捕获拒绝、记录 error 日志并给出友好提示，且恢复后可重试打开", async () => {
        const logSpy = vi.fn();
        vi.doMock("@/libs/log", () => ({ lvLog: logSpy }));

        let failNextScript = true;
        const appendChild = Node.prototype.appendChild;
        const appendSpy = vi.spyOn(document.head, "appendChild").mockImplementation(function (node) {
            if (node instanceof HTMLScriptElement && node.id === "lv-chunk-js-dialogs" && node.getAttribute("src")) {
                queueMicrotask(() => {
                    if (failNextScript) {
                        node.dispatchEvent(new Event("error"));
                    } else {
                        node.dispatchEvent(new Event("load"));
                    }
                });
                return node;
            }
            return appendChild.call(this, node);
        });

        try {
            const { openPluginBlockActionCenter } = await import("@/bootstrap/editor-qa-init");
            const { lvBlockAssistant } = await import("@/libs/notice");
            lvBlockAssistant.setEnabled(true);

            const plugin = createPluginStub();
            const anchor = createConnectedAnchor();

            const rejected = await openPluginBlockActionCenter(plugin, "blk-cold-fail", anchor).then(
                () => null,
                (err) => err,
            );
            expect(rejected).toBeNull();
            expect(plugin.showNotice).toHaveBeenCalledTimes(1);
            expect(plugin.showNotice).toHaveBeenCalledWith("打开块操作中心失败，请稍后重试", 2600, "info");
            expect(logSpy).toHaveBeenCalledWith(
                "error",
                expect.stringContaining("[block-action] open center failed:"),
            );
            expect(document.getElementById("lv-chunk-js-dialogs")).toBeNull();

            // 恢复部署后再次打开：生产 chunk 正常注册并成功开菜单
            failNextScript = false;
            const openBlockActionMenu = vi.fn();
            const closeBlockActionMenu = vi.fn();
            const buildBlockSnapshot = vi.fn(async () => ({ blockID: "blk-cold-fail" }));
            const probeEcosystemPresence = vi.fn(() => ({}));
            (window as any).__lvChunks = {
                dialogs: {
                    mountDialogComponent: vi.fn(),
                    blockActionRuntime: {
                        openBlockActionMenu,
                        closeBlockActionMenu,
                        buildBlockSnapshot,
                        probeEcosystemPresence,
                        executeBlockAction: vi.fn(),
                    },
                },
            };

            await openPluginBlockActionCenter(plugin, "blk-cold-fail", anchor);
            expect(openBlockActionMenu).toHaveBeenCalledTimes(1);
        } finally {
            appendSpy.mockRestore();
        }
    });

    it("runPluginBlockAction 与外部动作 onRunAction 冷加载失败时同样友好提示且不抛未捕获拒绝", async () => {
        const logSpy = vi.fn();
        vi.doMock("@/libs/log", () => ({ lvLog: logSpy }));

        const appendChild = Node.prototype.appendChild;
        const appendSpy = vi.spyOn(document.head, "appendChild").mockImplementation(function (node) {
            if (node instanceof HTMLScriptElement && node.id === "lv-chunk-js-dialogs" && node.getAttribute("src")) {
                queueMicrotask(() => node.dispatchEvent(new Event("error")));
                return node;
            }
            return appendChild.call(this, node);
        });

        let capturedOnRunAction: ((actionId: string, blockID: string, anchor?: HTMLElement) => Promise<void>) | undefined;
        vi.doMock("@/core/editor-qa-service", async () => {
            const actual = await vi.importActual<typeof import("@/core/editor-qa-service")>("@/core/editor-qa-service");
            return {
                ...actual,
                startEditorQaService: (opts: any) => {
                    capturedOnRunAction = opts.onRunAction;
                    return { scan: vi.fn(), dispose: vi.fn() };
                },
            };
        });

        try {
            const { runPluginBlockAction, setupEditorQaIntegration } = await import("@/bootstrap/editor-qa-init");
            const { lvBlockAssistant } = await import("@/libs/notice");
            lvBlockAssistant.setEnabled(true);

            const plugin = createPluginStub();
            const anchor = createConnectedAnchor();

            const runErr = await runPluginBlockAction(plugin, { id: "focus-block" }, "blk-1", undefined, undefined, anchor).then(
                () => null,
                (err) => err,
            );
            expect(runErr).toBeNull();
            expect(plugin.showNotice).toHaveBeenCalledWith("执行块操作失败，请稍后重试", 2600, "info");
            expect(logSpy).toHaveBeenCalledWith("error", expect.stringContaining("[block-action] run action failed:"));

            plugin.showNotice.mockClear();
            logSpy.mockClear();

            const unregister = lvBlockAssistant.registerAction({
                id: "ext-test-action",
                group: "community",
                label: "外部动作",
                glyph: "⚡",
                execute: vi.fn(),
            });
            const qa = setupEditorQaIntegration(plugin);
            expect(capturedOnRunAction).toBeTypeOf("function");

            const extErr = await capturedOnRunAction!("ext-test-action", "blk-1", anchor).then(
                () => null,
                (err) => err,
            );
            expect(extErr).toBeNull();
            expect(plugin.showNotice).toHaveBeenCalledWith("执行块操作失败，请稍后重试", 2600, "info");
            expect(logSpy).toHaveBeenCalledWith(
                "error",
                expect.stringContaining("[block-action] run external action failed:"),
            );

            qa.dispose();
            unregister();
        } finally {
            appendSpy.mockRestore();
        }
    });

    it.each([
        "disable-assistant",
        "unload-plugin",
        "unloading-plugin",
        "detach-anchor",
    ] as const)("等待生产分包冷加载期间触发 [%s] 时：返回后 0 次开菜单且不弹错", async (invalidation) => {
        const openBlockActionMenu = vi.fn();
        const closeBlockActionMenu = vi.fn();
        const buildBlockSnapshot = vi.fn(async () => ({ blockID: "blk-race" }));
        const probeEcosystemPresence = vi.fn(() => ({}));

        let triggerChunkReady!: () => void;
        const appendChild = Node.prototype.appendChild;
        const appendSpy = vi.spyOn(document.head, "appendChild").mockImplementation(function (node) {
            if (node instanceof HTMLScriptElement && node.id === "lv-chunk-js-dialogs" && node.getAttribute("src")) {
                triggerChunkReady = () => {
                    (window as any).__lvChunks = {
                        dialogs: {
                            mountDialogComponent: vi.fn(),
                            blockActionRuntime: {
                                openBlockActionMenu,
                                closeBlockActionMenu,
                                buildBlockSnapshot,
                                probeEcosystemPresence,
                                executeBlockAction: vi.fn(),
                            },
                        },
                    };
                    node.dispatchEvent(new Event("load"));
                };
                return node;
            }
            return appendChild.call(this, node);
        });

        try {
            const { openPluginBlockActionCenter } = await import("@/bootstrap/editor-qa-init");
            const { lvBlockAssistant } = await import("@/libs/notice");
            lvBlockAssistant.setEnabled(true);

            const plugin = createPluginStub();
            const anchor = createConnectedAnchor();

            const pending = openPluginBlockActionCenter(plugin, "blk-race", anchor);
            await flushMicrotasks();
            expect(triggerChunkReady).toBeTypeOf("function");

            if (invalidation === "disable-assistant") {
                lvBlockAssistant.setEnabled(false);
            } else if (invalidation === "unload-plugin") {
                plugin.isUnloaded = true;
            } else if (invalidation === "unloading-plugin") {
                plugin.isUnloading = true;
            } else if (invalidation === "detach-anchor") {
                anchor.remove();
            }

            triggerChunkReady();
            await pending;

            expect(openBlockActionMenu).not.toHaveBeenCalled();
            expect(buildBlockSnapshot).not.toHaveBeenCalled();
            expect(plugin.showNotice).not.toHaveBeenCalled();
        } finally {
            appendSpy.mockRestore();
        }
    });

    it("等待 buildBlockSnapshot（含降级分支）期间禁用/卸载/锚点脱离时：返回后 0 次开菜单", async () => {
        const openBlockActionMenu = vi.fn();
        const closeBlockActionMenu = vi.fn();
        let resolvePrimarySnap!: (v: any) => void;
        let rejectPrimaryForFallback!: (e: Error) => void;
        let resolveFallbackSnap!: (v: any) => void;
        let callIdx = 0;

        const buildBlockSnapshot = vi.fn(() => {
            callIdx += 1;
            if (callIdx === 1) {
                return new Promise((res) => { resolvePrimarySnap = res; });
            }
            if (callIdx === 2) {
                return new Promise((_res, rej) => { rejectPrimaryForFallback = rej; });
            }
            return new Promise((res) => { resolveFallbackSnap = res; });
        });

        vi.doMock("@/bootstrap/chunk-loaders", async () => {
            const actual = await vi.importActual<typeof import("@/bootstrap/chunk-loaders")>("@/bootstrap/chunk-loaders");
            return {
                ...actual,
                loadBlockActionRuntime: vi.fn(async () => ({
                    openBlockActionMenu,
                    closeBlockActionMenu,
                    buildBlockSnapshot,
                    probeEcosystemPresence: () => ({}),
                    executeBlockAction: vi.fn(),
                })),
            };
        });

        const { openPluginBlockActionCenter } = await import("@/bootstrap/editor-qa-init");
        const { lvBlockAssistant } = await import("@/libs/notice");
        lvBlockAssistant.setEnabled(true);

        // 1) 主快照等待期间卸载插件 -> 0 次开菜单
        const plugin1 = createPluginStub();
        const anchor1 = createConnectedAnchor();
        const p1 = openPluginBlockActionCenter(plugin1, "blk-snap-1", anchor1);
        await flushMicrotasks();
        plugin1.isUnloaded = true;
        resolvePrimarySnap({ blockID: "blk-snap-1" });
        await p1;
        expect(openBlockActionMenu).not.toHaveBeenCalled();
        expect(plugin1.showNotice).not.toHaveBeenCalled();

        // 2) 主快照失败、降级快照等待期间移除锚点 -> 0 次开菜单
        const plugin2 = createPluginStub();
        const anchor2 = createConnectedAnchor();
        const p2 = openPluginBlockActionCenter(plugin2, "blk-snap-2", anchor2);
        await flushMicrotasks();
        rejectPrimaryForFallback(new Error("primary snapshot failed"));
        await flushMicrotasks();
        anchor2.remove();
        resolveFallbackSnap({ blockID: "blk-snap-2" });
        await p2;
        expect(openBlockActionMenu).not.toHaveBeenCalled();
        expect(plugin2.showNotice).not.toHaveBeenCalled();
    });

    it("等待分包期间禁用块助手或卸载插件时，runPluginBlockAction 不执行动作", async () => {
        const executeBlockAction = vi.fn();
        let resolveRuntime!: (rt: any) => void;

        vi.doMock("@/bootstrap/chunk-loaders", async () => {
            const actual = await vi.importActual<typeof import("@/bootstrap/chunk-loaders")>("@/bootstrap/chunk-loaders");
            return {
                ...actual,
                loadBlockActionRuntime: vi.fn(
                    () => new Promise((res) => { resolveRuntime = res; }),
                ),
            };
        });

        const { runPluginBlockAction } = await import("@/bootstrap/editor-qa-init");
        const { lvBlockAssistant } = await import("@/libs/notice");
        lvBlockAssistant.setEnabled(true);

        const plugin = createPluginStub();
        const anchor = createConnectedAnchor();

        const pending = runPluginBlockAction(plugin, { id: "focus-block" }, "blk-act", undefined, undefined, anchor);
        await flushMicrotasks();
        plugin.isUnloaded = true;
        resolveRuntime({
            openBlockActionMenu: vi.fn(),
            closeBlockActionMenu: vi.fn(),
            buildBlockSnapshot: vi.fn(),
            probeEcosystemPresence: vi.fn(),
            executeBlockAction,
        });
        await pending;

        expect(executeBlockAction).not.toHaveBeenCalled();
        expect(plugin.showNotice).not.toHaveBeenCalled();
    });
});
