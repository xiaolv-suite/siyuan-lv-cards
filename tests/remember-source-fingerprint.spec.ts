import { describe, expect, it, vi } from "vitest";
import { emptyContentVersions, versionsOf } from "../src/core/content-versions";
import { emptySourceHealth } from "../src/core/source-health-store";

const mocks = vi.hoisted(() => ({
    updateBlock: vi.fn(),
    sqlQuery: vi.fn(),
    getBlockAttrs: vi.fn(),
    setBlockAttrs: vi.fn(),
    probeAssetRefs: vi.fn(),
}));

vi.mock("../src/api/siyuan", () => ({
    updateBlock: mocks.updateBlock,
    sqlQuery: mocks.sqlQuery,
    getBlockAttrs: mocks.getBlockAttrs,
    setBlockAttrs: mocks.setBlockAttrs,
    probeAssetRefs: mocks.probeAssetRefs,
}));

vi.mock("../src/api/riff", () => ({
    getRiffCardsByBlockIDs: vi.fn(),
}));

import { rememberPluginSourceFingerprint } from "../src/bootstrap/maintenance-fallback";

describe("rememberPluginSourceFingerprint 属性保护回归", () => {
    it("只记录版本与来源指纹，绝不调用 updateBlock 覆写块（防抹除 custom-* 属性）", async () => {
        mocks.updateBlock.mockReset();
        const save = vi.fn().mockResolvedValue(undefined);
        const contentVersions = emptyContentVersions();
        let sourceHealth = emptySourceHealth();
        const plugin = {
            contentVersions,
            sourceHealth,
            storageCoordinator: { save },
            sourceHealthMutations: async (mutator: (next: any) => void) => {
                mutator(sourceHealth);
            },
        };

        await rememberPluginSourceFingerprint(plugin, "blk-attr-qa", "doc-1", "直接问答正文题干");

        expect(mocks.updateBlock).not.toHaveBeenCalled();
        expect(versionsOf(plugin.contentVersions, "blk-attr-qa")).toHaveLength(1);
        expect(versionsOf(plugin.contentVersions, "blk-attr-qa")[0]?.md).toBe("直接问答正文题干");
        expect(save).toHaveBeenCalledTimes(1);
        expect(sourceHealth.entries.some((e) => e.fingerprint.blockID === "blk-attr-qa")).toBe(true);
    });
});
