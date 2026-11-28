import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { lvBlockAssistant } from "../src/libs/notice";

describe("block-actions 唯一底座动作表与闪卡过滤规则", () => {
    beforeEach(() => {
        lvBlockAssistant.setEnabled(true);
    });

    afterEach(() => {
        lvBlockAssistant.setEnabled(false);
        vi.restoreAllMocks();
    });

    it("底座动作表包含闪卡核心动作与思源原生增强动作，且 ID 唯一", () => {
        const actions = lvBlockAssistant.getActions(true);
        const ids = actions.map(a => a.id);
        expect(new Set(ids).size).toBe(ids.length);
        expect(ids).toContain("edit-card-qa");
        expect(ids).toContain("make-cloze");
        expect(ids).toContain("make-occlusion");
        expect(ids).toContain("add-to-deck");
        expect(ids).toContain("remove-from-deck");
        expect(ids).toContain("focus-block");
        expect(ids).toContain("morph-block-type");
        expect(ids).toContain("toggle-block-fold");
        expect(ids).toContain("duplicate-block");
    });

    it("按块快照条件裁剪：非图片块隐藏 make-occlusion，非卡块隐藏 remove-from-deck，代码块隐藏 morph-block-type", () => {
        const plainSnap = { blockID: "b1", blockKind: "paragraph" as const, hasText: true, hasImage: false, isCard: false };
        const plainIds = lvBlockAssistant.getAvailableActions(plainSnap).map(a => a.id);
        expect(plainIds).not.toContain("make-occlusion");
        expect(plainIds).not.toContain("remove-from-deck");
        expect(plainIds).toContain("morph-block-type");

        const cardImgSnap = { blockID: "b2", blockKind: "paragraph" as const, hasText: true, hasImage: true, isCard: true };
        const cardImgIds = lvBlockAssistant.getAvailableActions(cardImgSnap).map(a => a.id);
        expect(cardImgIds).toContain("make-occlusion");
        expect(cardImgIds).toContain("remove-from-deck");

        const codeSnap = { blockID: "b3", blockKind: "code" as const, hasText: true };
        const codeIds = lvBlockAssistant.getAvailableActions(codeSnap).map(a => a.id);
        expect(codeIds).not.toContain("morph-block-type");
    });

    it("只读文档快照过滤掉 write 类动作，保留只读安全动作", () => {
        const roSnap = { blockID: "b-ro", blockKind: "paragraph" as const, hasText: true, isReadOnly: true };
        const roIds = lvBlockAssistant.getAvailableActions(roSnap).map(a => a.id);
        expect(roIds).not.toContain("cut-block");
        expect(roIds).not.toContain("delete-block");
        expect(roIds).not.toContain("morph-block-type");
        expect(roIds).toContain("copy-block-id");
    });
});
