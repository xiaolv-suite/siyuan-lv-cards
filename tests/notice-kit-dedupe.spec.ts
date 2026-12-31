import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CARDS_LIB_REQUIRED_KEYS } from "../src/libs/chunk-registry";
import { peekSharedSlot } from "../src/libs/core/lv-shared-slots";
import { CARDS_NOTICE_KIT_SHARED_SLOT } from "../src/libs/notice-kit-shared-slot";
import "../src/libs/notice-kit-shell-share";

const ROOT = join(import.meta.dirname, "..");
const NOTICE_KIT_MARKER = "lv-topbar-display-none";

describe("W5-B2 路径 C 二轮：cards notice-kit 去重", () => {
    it("共享槽名一致且主包 index.ts 启动时同步发布 canonical sharedSlots（无字符串全局键）", () => {
        const config = readFileSync(join(ROOT, "vite.config.ts"), "utf8");
        const indexSrc = readFileSync(join(ROOT, "src/index.ts"), "utf8");
        const shareSrc = readFileSync(join(ROOT, "src/libs/notice-kit-shell-share.ts"), "utf8");
        expect(CARDS_NOTICE_KIT_SHARED_SLOT).toBe("plugin.siyuan-lv-cards.notice-kit");
        expect(config).toContain(`CARDS_NOTICE_KIT_SHARED_SLOT = "${CARDS_NOTICE_KIT_SHARED_SLOT}"`);
        expect(shareSrc).toContain("CARDS_NOTICE_KIT_SHARED_SLOT");
        expect(shareSrc).toContain("writeSharedSlot");
        expect(shareSrc).not.toMatch(/__LV_[A-Z0-9_]+__/);
        expect(indexSrc).toContain('import "@/libs/notice-kit-shell-share"');
        // 侧效应导入属于 ESM 静态求值，先于插件 onload 与一切懒分包注入；不新增 window/字符串全局键。
        expect(indexSrc.indexOf('import "@/libs/notice-kit-shell-share"')).toBeLessThan(
            indexSrc.search(/\bclass\s+\w+\s+extends\s+Plugin\b/)
        );
        expect(shareSrc).not.toMatch(/window\[["']__lv/);
    });

    it("主包发布后 canonical sharedSlots 槽位可读到完整 kit 接口（非空壳）", () => {
        const slot = peekSharedSlot<Record<string, unknown>>(globalThis as any, CARDS_NOTICE_KIT_SHARED_SLOT);
        expect(slot).toBeTruthy();
        for (const name of [
            "lvNotify",
            "lvLaunchpad",
            "lvSurfaceStack",
            "lvAi",
            "lvSnapshotVault",
            "sanitizeLvUserError",
            "withDocLock",
            "safeDocTitleFromHPath",
            "showDocTreeNativeMenu",
        ]) {
            expect(typeof (slot as any)[name], name).not.toBe("undefined");
        }
        expect(typeof (slot as any).lvNotify).toBe("object");
    });

    it("__lvLibs 12 键契约保持不变，libs 构建接入共享槽代理与 kernel 轻量替身插件", () => {
        expect(CARDS_LIB_REQUIRED_KEYS).toHaveLength(12);
        const config = readFileSync(join(ROOT, "vite.config.ts"), "utf8");
        expect(config).toContain("cardsShellNoticeKitForLibs");
        expect(config).toContain('chunkTarget === "libs" ? [svelte(), cardsShellNoticeKitForLibs()] : [svelte()]');
        expect(config).toContain("kernelNoticeKitFallback");
        expect(config).toContain("src/kernel/notice-kit-fallback.ts");
        // libs 代理通过 peekSharedSlot 读取 canonical 槽位，而不是内联第二份 kit。
        expect(config).toContain("peekSharedSlot");
        const libsSrc = readFileSync(join(ROOT, "src/chunks/libs.ts"), "utf8");
        expect(libsSrc).toContain('w.__lvLibs = merged');
    });

    it("构建产物：libs.js 与 kernel.js 不再内联整份 notice-kit，index.js 保留主包唯一份", () => {
        const dist = join(ROOT, "dist");
        if (!existsSync(join(dist, "chunks/libs.js"))) return;
        const indexJs = readFileSync(join(dist, "index.js"), "utf8");
        const libsJs = readFileSync(join(dist, "chunks/libs.js"), "utf8");
        const kernelJs = readFileSync(join(dist, "kernel.js"), "utf8");
        expect(indexJs).toContain(NOTICE_KIT_MARKER);
        expect(indexJs).toContain(CARDS_NOTICE_KIT_SHARED_SLOT);
        expect(libsJs).not.toContain(NOTICE_KIT_MARKER);
        expect(libsJs).not.toContain("lv-topbar-pinned-absent");
        expect(libsJs).toContain(CARDS_NOTICE_KIT_SHARED_SLOT);
        expect(kernelJs).not.toContain(NOTICE_KIT_MARKER);
        expect(kernelJs).not.toContain("lv-topbar-pinned-absent");
        expect(kernelJs).not.toContain("lv-notice-kit");
    });
});
