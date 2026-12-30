/**
 * WO-12 P1 回归（真机 `dialogs chunk mounter is unavailable`）：
 * 制卡增强面板必须活在 dialogs chunk 里，由 shell 侧的 loadDialogsComp("FormulaDualTool") 取用；
 * 维护页(hub chunk) 只保留入口按钮，把打开动作交给宿主 `plugin.openFormulaDualTool`。
 */
import { describe, expect, it } from "vitest";

describe("WO-12 制卡增强面板：chunk 归属与入口契约", () => {
    it("dialogs chunk 注册了 FormulaDualTool（mounter 与本 chunk 的 svelte 同源）", async () => {
        await import("../src/chunks/dialogs");
        const chunks = (window as unknown as { __lvChunks?: Record<string, any> }).__lvChunks ?? {};
        expect(chunks["siyuan-lv-cards:dialogs"]).toBeTruthy();
        expect(typeof chunks["siyuan-lv-cards:dialogs"].mountDialogComponent).toBe("function");
        expect(typeof chunks["siyuan-lv-cards:dialogs"].components?.FormulaDualTool).toBe("function");
    });

    it("hub chunk 不提供 mountDialogComponent（所以 hub 侧不能自调 svelteDialog）", async () => {
        await import("../src/chunks/hub");
        const chunks = (window as unknown as { __lvChunks?: Record<string, any> }).__lvChunks ?? {};
        expect(chunks["siyuan-lv-cards:hub"]).toBeTruthy();
        expect(chunks["siyuan-lv-cards:hub"].mountDialogComponent).toBeUndefined();
    });

    it("宿主入口 openPluginFormulaDualTool 在 shell 侧（dialog-actions）导出，内部走 loadDialogsComp", async () => {
        const mod = await import("../src/bootstrap/dialog-actions");
        expect(typeof mod.openPluginFormulaDualTool).toBe("function");
        const source = mod.openPluginFormulaDualTool.toString();
        // 防回归：入口必须先取 dialogs chunk 的组件（loadDialogsComp），而不是静态 import 组件
        expect(source).toContain("loadDialogsComp");
    });
});
