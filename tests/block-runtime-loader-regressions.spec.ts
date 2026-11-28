import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { lvBlockAssistant } from "@/libs/notice";
import { openPluginBlockActionCenter, setupEditorQaIntegration } from "@/bootstrap/editor-qa-init";

describe("块助手统一入口生命周期守卫回归（unloaded / disabled / refreshCapsule）", () => {
    beforeEach(() => {
        document.body.innerHTML = "";
        lvBlockAssistant.setEnabled(true);
    });

    afterEach(() => {
        lvBlockAssistant.setEnabled(false);
        document.querySelectorAll(".lv-bam, #lv-shared-block-capsule").forEach(el => el.remove());
        vi.restoreAllMocks();
    });

    it("总开关关闭或插件已卸载/卸载中时，openPluginBlockActionCenter 不调用 lvBlockAssistant.openMenu", async () => {
        const openSpy = vi.spyOn(lvBlockAssistant, "openMenu");
        const anchor = document.createElement("button");
        document.body.appendChild(anchor);

        lvBlockAssistant.setEnabled(false);
        await openPluginBlockActionCenter({ isUnloaded: false, isUnloading: false }, "blk-1", anchor);
        expect(openSpy).not.toHaveBeenCalled();

        lvBlockAssistant.setEnabled(true);
        await openPluginBlockActionCenter({ isUnloaded: true, isUnloading: false }, "blk-1", anchor);
        await openPluginBlockActionCenter({ isUnloaded: false, isUnloading: true }, "blk-1", anchor);
        expect(openSpy).not.toHaveBeenCalled();
    });

    it("setupEditorQaIntegration 在 flashcard-title-saved 时刷新共享胶囊，dispose 后停止响应", () => {
        const refreshSpy = vi.spyOn(lvBlockAssistant, "refreshCapsule").mockImplementation(() => {});
        const qa = setupEditorQaIntegration({ eventBus: { on: vi.fn(), off: vi.fn() } });

        document.dispatchEvent(new CustomEvent("flashcard-title-saved", { detail: { blockId: "blk-ref-1" } }));
        expect(refreshSpy).toHaveBeenCalledWith("blk-ref-1");

        qa.dispose();
        refreshSpy.mockClear();
        document.dispatchEvent(new CustomEvent("flashcard-title-saved", { detail: { blockId: "blk-ref-2" } }));
        expect(refreshSpy).not.toHaveBeenCalled();
    });
});
