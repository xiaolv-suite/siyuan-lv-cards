import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { CARDS_LIB_REQUIRED_KEYS, cardsChunkDomId, cardsChunkRegistryKey } from "../src/libs/chunk-registry";

const api = vi.hoisted(() => ({
    updateBlock: vi.fn(),
    setBlockAttrs: vi.fn(),
}));

vi.mock("@/api/siyuan", async (importOriginal) => {
    const actual = await importOriginal<typeof import("@/api/siyuan")>();
    return { ...actual, updateBlock: api.updateBlock, setBlockAttrs: api.setBlockAttrs };
});

import { RollbackError, rollbackMergedBlock } from "@/bootstrap/editor-qa-init";

const root = resolve(import.meta.dirname, "..");
const read = (rel: string) => readFileSync(resolve(root, rel), "utf8");

describe("T-W1-03 v2026.12.57 Wave 1 cards", () => {
    beforeEach(() => {
        api.updateBlock.mockReset();
        api.setBlockAttrs.mockReset();
    });

    it("合并回滚失败抛出显式 RollbackError（带原错误与回滚错误），不再空 catch 吞错", async () => {
        const original = new Error("write failed");
        const rollback = new Error("rollback failed");
        api.updateBlock.mockRejectedValueOnce(rollback);
        let caught: unknown;
        try {
            await rollbackMergedBlock("blk-1", "orig", { "custom-lv-card-type": null }, original, "写入");
        } catch (err) {
            caught = err;
        }
        expect(caught).toBeInstanceOf(RollbackError);
        const err = caught as RollbackError;
        expect(err.name).toBe("RollbackError");
        expect(err.originalCause).toBe(original);
        expect(err.rollbackCause).toBe(rollback);
        expect(err.message).toContain("write failed");
        expect(err.message).toContain("rollback failed");
        const src = read("src/bootstrap/editor-qa-init.ts");
        expect((src.match(/await rollbackMergedBlock\(/g) || []).length).toBe(4);
        expect(src).not.toMatch(/catch \{\}\s*\n\s*const msg = (?:writeErr|enrollErr)/);
    });

    it("回滚成功时恢复原 Markdown 与属性且不抛错", async () => {
        api.updateBlock.mockResolvedValue(undefined);
        api.setBlockAttrs.mockResolvedValue(undefined);
        await rollbackMergedBlock("blk-2", null, { k: "v" }, new Error("orig"), "入组");
        expect(api.updateBlock).not.toHaveBeenCalled();
        expect(api.setBlockAttrs).toHaveBeenCalledWith("blk-2", { k: "v" });
    });

    it("editor-qa / dialog-extras 为独立懒 chunk 且主包仅经 chunk-loader 加载", async () => {
        const indexSrc = read("src/index.ts");
        expect(indexSrc).not.toMatch(/from "@\/bootstrap\/editor-qa-init"/);
        expect(indexSrc).not.toMatch(/from "@\/bootstrap\/dialog-actions"/);
        expect(indexSrc).toContain("loadEditorQaModule");
        expect(indexSrc).toContain("loadDialogExtrasModule");
        const pkg = JSON.parse(read("package.json"));
        expect(pkg.scripts["build:app"]).toContain("build:chunk:editor-qa");
        expect(pkg.scripts["build:app"]).toContain("build:chunk:dialog-extras");
        expect(pkg.scripts["build:chunk:editor-qa"]).toContain("VITE_CHUNK=editor-qa");
        const manifest = JSON.parse(read("plugin.json"));
        expect(manifest.publish.resources).toContain("chunks/editor-qa.js");
        expect(manifest.publish.resources).toContain("chunks/dialog-extras.js");
        expect(read("vite.config.ts")).toContain('"editor-qa", "dialog-extras"');
        await import("../src/chunks/editor-qa");
        await import("../src/chunks/dialog-extras");
        const reg = (window as unknown as { __lvChunks?: Record<string, any> }).__lvChunks;
        expect(typeof reg?.[cardsChunkRegistryKey("editor-qa")]?.setupEditorQaIntegration).toBe("function");
        expect(typeof reg?.[cardsChunkRegistryKey("editor-qa")]?.openPluginCardQuestionDialog).toBe("function");
        expect(typeof reg?.[cardsChunkRegistryKey("dialog-extras")]?.openPluginSettingsDialog).toBe("function");
        expect(typeof reg?.[cardsChunkRegistryKey("dialog-extras")]?.copyDiagnostics).toBe("function");
    });

    it("纯 JS 懒 chunk 不注入不存在的 css link；dev/test loader 返回真实模块", async () => {
        vi.resetModules();
        document.head.innerHTML = "";
        (window as any).__lvLibs = Object.fromEntries(CARDS_LIB_REQUIRED_KEYS.map((key) => [key, {}]));
        (window as any).__lvChunks = {
            [cardsChunkRegistryKey("editor-qa")]: { setupEditorQaIntegration: () => ({ dispose() {} }) },
            [cardsChunkRegistryKey("dialog-extras")]: { openPluginSettingsDialog: () => {} },
        };
        for (const name of ["editor-qa", "dialog-extras"]) {
            const script = document.createElement("script");
            script.id = cardsChunkDomId("js", name);
            document.head.appendChild(script);
        }
        const loader = await import("../src/libs/chunk-loader");
        await loader.loadChunk("editor-qa");
        await loader.loadChunk("dialog-extras");
        expect(document.getElementById(cardsChunkDomId("css", "editor-qa"))).toBeNull();
        expect(document.getElementById(cardsChunkDomId("css", "dialog-extras"))).toBeNull();
        vi.resetModules();
        const loaders = await import("../src/bootstrap/chunk-loaders");
        const e = await loaders.loadEditorQaModule();
        const d = await loaders.loadDialogExtrasModule();
        expect(typeof e.setupEditorQaIntegration).toBe("function");
        expect(typeof d.openPluginSettingsDialog).toBe("function");
    });

    it("预算门禁单一事实源读 bundle-budget.json，8 份 md 解耦版本号硬锁", () => {
        const governance = read("scripts/check-governance.mjs");
        expect(governance).not.toContain("308 * 1024");
        expect(governance).toContain("bundle-budget.json");
        expect(governance).not.toContain("当前基线：v${pkg.version}");
        const docsFacts = read("scripts/check-docs-facts.mjs");
        const facts = docsFacts.match(/const requiredFacts = \[([\s\S]*?)\];/)?.[1] ?? "";
        expect(facts).not.toMatch(/\bversion\b/);
        expect(read("scripts/check-versions.mjs")).not.toContain("README.md 未包含当前版本");
        const readme = read("README.md");
        expect(readme).not.toContain("**当前版本：v2026.12.56**");
        expect(read("README.en.md")).not.toContain("**Current Version: v2026.12.56**");
    });
});
