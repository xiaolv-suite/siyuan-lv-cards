import { describe, expect, it, vi, afterEach } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { resolve, join } from "node:path";
import { resolvePortalRoot, safeCopyText } from "@/libs/core/lv-window-bus";

function walkFiles(dir: string, acc: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) walkFiles(full, acc);
    else if (/\.(ts|js|svelte|scss|css)$/.test(name)) acc.push(full);
  }
  return acc;
}

describe("T-P0-03b 闪卡副窗 Portal / safeCopyText / z-index 令牌 / 引导 44px", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("业务源码 0 裸 navigator.clipboard.writeText、0 裸 document.body.append*、0 硬编码 z-index: 900/901", () => {
    const srcRoot = resolve(import.meta.dirname, "../src");
    const files = walkFiles(srcRoot).filter((f) => !f.replace(/\\/g, "/").includes("/src/libs/"));
    const bareClip: string[] = [];
    const bareBodyAppend: string[] = [];
    const hardcoded900: string[] = [];

    for (const file of files) {
      const content = readFileSync(file, "utf8");
      if (/navigator\.clipboard(?:\??\.writeText|\s*\.\s*writeText)/.test(content)) bareClip.push(file);
      if (/document\.body\.append(?:Child)?\s*\(/.test(content)) bareBodyAppend.push(file);
      if (/z-index\s*:\s*90[01]\b/.test(content)) hardcoded900.push(file);
    }

    expect(bareClip).toEqual([]);
    expect(bareBodyAppend).toEqual([]);
    expect(hardcoded900).toEqual([]);
  });

  it("onboarding.svelte 跳过按钮满足 390×844 触控 >=44px", () => {
    const src = readFileSync(resolve(import.meta.dirname, "../src/ui/onboarding.svelte"), "utf8");
    expect(src).toMatch(/min-height:\s*44px;\s*min-width:\s*44px;[\s\S]{0,120}?t\.onboardingSkip/);
  });

  it("manager.svelte 树抽屉层级收敛到 --lv-z-drawer / --lv-z-drawer-content 令牌", () => {
    const src = readFileSync(resolve(import.meta.dirname, "../src/ui/manager.svelte"), "utf8");
    expect(src).toMatch(/\.lv-mgr-tree-drawer-backdrop\s*\{[\s\S]*?z-index:\s*var\(--lv-z-drawer,\s*300\)/);
    expect(src).toMatch(/\.lv-mgr-tree-drawer\s*\{[\s\S]*?z-index:\s*var\(--lv-z-drawer-content,\s*301\)/);
  });

  it("resolvePortalRoot 优先返回独立副窗 ownerDocument.body", () => {
    const secondary = document.implementation.createHTMLDocument("secondary");
    const anchor = secondary.createElement("div");
    secondary.body.appendChild(anchor);
    expect(resolvePortalRoot(anchor)).toBe(secondary.body);
    expect(resolvePortalRoot(null)).toBe(document.body);
  });

  it("非 HTTPS 无 clipboard 时 safeCopyText 降级 execCommand 复制成功", async () => {
    vi.stubGlobal("navigator", {});
    const secondary = document.implementation.createHTMLDocument("secondary");
    const execSpy = vi.fn(() => true);
    Object.defineProperty(secondary, "execCommand", { value: execSpy, configurable: true });
    const ok = await safeCopyText("局域网测试文本", secondary);
    expect(ok).toBe(true);
    expect(execSpy).toHaveBeenCalledWith("copy");
  });
});
