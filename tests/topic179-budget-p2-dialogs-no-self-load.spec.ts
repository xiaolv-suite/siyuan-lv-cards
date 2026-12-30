/**
 * 12.41 闪卡预算瘦身 P2 回归：dialogs chunk 内的 export-actions 不得自加载 dialogs 自身。
 * 复现要点：dialogs 脚本节点已存在时调用 openTemplateEditor，不得移除/重插 #siyuan-lv-cards-chunk-js-dialogs、
 * 不得替换 window.__lvChunks["siyuan-lv-cards:dialogs"]，并应直接使用 dialogs chunk 静态注入的 TemplateEditor 组件。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { cardsChunkDomId, cardsChunkRegistryKey } from "../src/libs/chunk-registry";

const mocks = vi.hoisted(() => ({
    svelteDialog: vi.fn(() => ({ close: vi.fn() })),
    simpleDialog: vi.fn(() => ({ close: vi.fn() })),
    listFlashcardEntities: vi.fn(),
    getFlashcardEntity: vi.fn(),
    mutateFlashcardEntities: vi.fn(),
}));

vi.mock("@/api/v2-client", async (importOriginal) => {
    const actual = await importOriginal<any>();
    return {
        ...actual,
        listFlashcardEntities: mocks.listFlashcardEntities,
        getFlashcardEntity: mocks.getFlashcardEntity,
        mutateFlashcardEntities: mocks.mutateFlashcardEntities,
    };
});

vi.mock("@/libs/dialog", async (importOriginal) => {
    const actual = await importOriginal<any>();
    return {
        ...actual,
        svelteDialog: mocks.svelteDialog,
        simpleDialog: mocks.simpleDialog,
    };
});

const ROOT = join(import.meta.dirname, "..");

describe("12.41 预算瘦身 P2 · TemplateEditor 组件注入，不自加载 dialogs chunk", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        document.head.innerHTML = "";
        document.body.innerHTML = "";
        (window as any).__lvChunks = {};
        mocks.listFlashcardEntities.mockImplementation(async (payload: any) => {
            if (payload?.entityType === "cardSchema") {
                return {
                    entities: [{
                        entityID: "schema-1",
                        entityType: "cardSchema",
                        revisionID: "rev-schema-1",
                        payload: { id: "schema-1", name: "基础问答", fields: [{ id: "q", name: "题目" }] },
                    }],
                    total: 1,
                };
            }
            if (payload?.entityType === "cardTemplate") {
                return {
                    entities: [{
                        entityID: "tpl-1",
                        entityType: "cardTemplate",
                        revisionID: "rev-tpl-1",
                        payload: { id: "tpl-1", schemaID: "schema-1", name: "默认模板", frontSpec: { side: "front", type: "block" }, backSpec: { side: "back", type: "block" } },
                    }],
                    total: 1,
                };
            }
            return { entities: [], total: 0 };
        });
    });

    it("export-actions 源码不再 import/调用 loadDialogsComp（防止 chunk 内自加载）", () => {
        const src = readFileSync(join(ROOT, "src/bootstrap/export-actions.ts"), "utf8");
        expect(src).not.toMatch(/loadDialogsComp/);
        expect(src).not.toMatch(/from "@\/bootstrap\/chunk-loaders"/);
        expect(src).toMatch(/__lvChunks\?\.\["siyuan-lv-cards:dialogs"\]\?\.components\?\.TemplateEditor/);
        const dialogsSrc = readFileSync(join(ROOT, "src/chunks/dialogs.ts"), "utf8");
        expect(dialogsSrc).toMatch(/openPluginTemplateEditor\(plugin, TemplateEditor\)/);
    });

    it("已注册 dialogs chunk 后调 openTemplateEditor：脚本节点/注册表不被替换，走注入的 TemplateEditor 与已装 mounter", async () => {
        const existingScript = document.createElement("script");
        existingScript.id = cardsChunkDomId("js", "dialogs");
        existingScript.src = "/plugins/siyuan-lv-cards/chunks/dialogs.js?v=main-shell";
        document.head.appendChild(existingScript);
        const scriptsBefore = document.head.querySelectorAll("script").length;

        await import("../src/chunks/dialogs");
        const registered = (window as any).__lvChunks?.[cardsChunkRegistryKey("dialogs")];
        expect(registered).toBeTruthy();
        const injectedTemplateEditor = registered.components?.TemplateEditor;
        expect(injectedTemplateEditor).toBeTruthy();
        expect(typeof registered.openTemplateEditor).toBe("function");

        const plugin = { i18n: {}, showNotice: vi.fn() };
        await registered.openTemplateEditor(plugin);

        // 不得删除/重插 dialogs 脚本、不得替换注册表
        expect(document.getElementById(cardsChunkDomId("js", "dialogs"))).toBe(existingScript);
        expect(existingScript.isConnected).toBe(true);
        expect(document.head.querySelectorAll("script").length).toBe(scriptsBefore);
        expect((window as any).__lvChunks[cardsChunkRegistryKey("dialogs")]).toBe(registered);

        // 设计器应直接使用 dialogs chunk 的 TemplateEditor 组件，且经 svelteDialog（已装 mounter 通道）打开
        expect(mocks.svelteDialog).toHaveBeenCalledTimes(1);
        const call = mocks.svelteDialog.mock.calls[0][0] as any;
        expect(call.component).toBe(injectedTemplateEditor);
        expect(call.props?.schema?.id).toBe("schema-1");
        expect(call.props?.templates?.[0]?.id).toBe("tpl-1");
        expect(plugin.showNotice).not.toHaveBeenCalledWith(expect.stringContaining("失败"), expect.anything(), expect.anything());
    });

    it("未注入组件且无已注册 dialogs 组件时显式提示失败，不静默假装打开", async () => {
        await import("../src/chunks/dialogs");
        const { openPluginTemplateEditor } = await import("../src/bootstrap/export-actions");
        const plugin = { i18n: {}, showNotice: vi.fn() };
        await openPluginTemplateEditor(plugin);
        expect(mocks.svelteDialog).not.toHaveBeenCalled();
        expect(plugin.showNotice).toHaveBeenCalledWith(expect.stringContaining("打开模板设计器失败"), 4200, "error");
    });
});
