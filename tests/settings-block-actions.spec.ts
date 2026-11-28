import { afterEach, describe, expect, it } from "vitest";
import { lvBlockAssistant } from "../src/libs/notice";

describe("设置面板唯一块助手动作配置与 Store 契约测试", () => {
    afterEach(() => {
        lvBlockAssistant.resetStoreConfig();
    });

    it("唯一底座提供完整动作表并支持 Store 启用/置顶配置持久化", () => {
        const allIds = lvBlockAssistant.getActions(true).map(a => a.id);
        expect(allIds).toContain("edit-card-qa");
        expect(allIds).toContain("focus-block");
        expect(allIds).toContain("copy-block-ref");
        expect(allIds).toContain("morph-block-type");

        lvBlockAssistant.saveStoreConfig({
            version: 1,
            enabledActionIds: ["edit-card-qa", "focus-block", "copy-block-ref"],
            pinnedActionIds: ["edit-card-qa"],
            doubleClickActionId: "edit-card-qa",
        });

        const cfg = lvBlockAssistant.getStoreConfig();
        expect(cfg.enabledActionIds).toEqual(["edit-card-qa", "focus-block", "copy-block-ref"]);
        expect(cfg.pinnedActionIds).toEqual(["edit-card-qa"]);
    });
});
