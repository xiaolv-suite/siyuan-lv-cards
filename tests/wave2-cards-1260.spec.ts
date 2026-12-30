/**
 * Wave 2 T-W2-06 回归：anki-zstd 懒包 + 三份自造脱敏 .apkg 夹具 + 裸报错/i18n/元数据切片。
 */
import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { parseAnkiPackage, parseAnkiPackageAsync } from "@/core/anki-package";
import { nodeSqliteAdapter } from "./helpers/anki-fixture";

const root = path.resolve(__dirname, "..");
const read = (rel: string) => fs.readFileSync(path.join(root, rel), "utf8");
const fixture = (name: string) => new Uint8Array(fs.readFileSync(path.join(root, "tests/fixtures/anki", name)));

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (/\.(ts|svelte)$/.test(entry.name) && !entry.name.endsWith(".d.ts")) out.push(full);
  }
  return out;
}

describe("T-W2-06 cards Anki zstd、夹具与 Wave 2 切片", () => {
  it("3 份自造脱敏 .apkg 夹具：legacy / modern anki21 / zstd anki21b 全链解析", () => {
    const legacy = parseAnkiPackage(fixture("legacy-basic.apkg"), nodeSqliteAdapter);
    expect(legacy.kind).toBe("apkg");
    expect(legacy.notes.map((n) => n.guid)).toEqual(["fixture-legacy-001", "fixture-legacy-002"]);
    expect(legacy.cards).toHaveLength(2);
    expect(legacy.revlogCount).toBe(0);
    expect(legacy.media).toEqual(["sample.png", "audio-sample.mp3"]);
    expect(legacy.issues).toEqual([]);

    const modern = parseAnkiPackage(fixture("modern-anki21.apkg"), nodeSqliteAdapter);
    expect(modern.kind).toBe("apkg");
    expect(modern.notes.map((n) => n.guid)).toEqual(["fixture-modern-001", "fixture-modern-002"]);
    expect(modern.notes[0].fields).toEqual(["What does FSRS stand for?", "Free Spaced Repetition Scheduler"]);
    expect(modern.revlogCount).toBe(0);
    expect(modern.media).toEqual(["sample.png", "audio-sample.mp3"]);
    expect(modern.issues).toEqual([]);

    const zstdSync = parseAnkiPackage(fixture("zstd-anki21b.apkg"), nodeSqliteAdapter);
    expect(zstdSync.kind).toBe("apkg");
    expect(zstdSync.notes.map((n) => n.guid)).toEqual(["fixture-zstd-001", "fixture-zstd-002"]);
    expect(zstdSync.notes[1].fields).toEqual(["Define photosynthesis in one sentence.", "Plants convert light energy into chemical energy."]);
    expect(zstdSync.cards).toHaveLength(2);
    expect(zstdSync.revlogCount).toBe(0);
    expect(zstdSync.media).toEqual(["sample.png", "audio-sample.mp3"]);
    expect(zstdSync.issues).toEqual([]);
  });

  it("浏览器/无 require 路径：anki21b zstd 经 anki-zstd 懒 chunk 异步解压真导入通过", async () => {
    vi.stubGlobal("require", undefined);
    try {
      const pkg = await parseAnkiPackageAsync(fixture("zstd-anki21b.apkg"), nodeSqliteAdapter);
      expect(pkg.kind).toBe("apkg");
      expect(pkg.notes.map((n) => n.guid)).toEqual(["fixture-zstd-001", "fixture-zstd-002"]);
      expect(pkg.cards).toHaveLength(2);
      expect(pkg.media).toEqual(["sample.png", "audio-sample.mp3"]);
      expect(pkg.issues).toEqual([]);
      const reg = (window as unknown as { __lvChunks?: Record<string, any> }).__lvChunks;
      expect(typeof reg?.["siyuan-lv-cards:anki-zstd"]?.decompress).toBe("function");
      const plain = new Uint8Array([1, 2, 3, 4]);
      const zstd = new Uint8Array((await import("node:zlib")).zstdCompressSync(plain));
      expect(reg!["siyuan-lv-cards:anki-zstd"].decompress(zstd)).toEqual(plain);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("anki-zstd 是独立懒 chunk 且 fzstd 不进主包 / 构建与发布清单", async () => {
    const pkg = JSON.parse(read("package.json"));
    expect(pkg.scripts["build:app"]).toContain("build:chunk:anki-zstd");
    expect(pkg.scripts["build:chunk:anki-zstd"]).toContain("VITE_CHUNK=anki-zstd");
    expect(pkg.dependencies?.fzstd).toBeTruthy();
    const manifest = JSON.parse(read("plugin.json"));
    expect(manifest.publish.resources).toContain("chunks/anki-zstd.js");
    expect(read("vite.config.ts")).toContain('"editor-qa", "dialog-extras", "anki-zstd"');
    expect(read("src/chunks/anki-zstd.ts")).not.toContain("from \"@/core/anki-package\"");
    const shellImports = walk(path.join(root, "src/bootstrap")).concat(walk(path.join(root, "src/core")));
    for (const file of shellImports) {
      const src = fs.readFileSync(file, "utf8");
      if (path.basename(file) === "anki-zstd.ts") continue;
      expect(/from\s+["']fzstd["']|import\(\s*["']fzstd["']\s*\)/.test(src), path.relative(root, file)).toBe(false);
    }
    expect(read("src/libs/chunk-loader.ts")).toContain('"libs" | "hub" | "review" | "micro" | "dialogs" | "editor-qa" | "dialog-extras" | "anki-zstd"');
    expect(read("src/ui/settings.svelte")).toContain("parseAnkiPackageAsync");
    await import("../src/chunks/anki-zstd");
    const loader = await import("../src/libs/chunk-loader");
    expect(loader.resolveChunkCacheVersion).toBeTypeOf("function");
  });

  it("裸报错统一脱敏：用户可见路径复用 sanitizeLvUserError，源码无裸 String(e) 拼接", async () => {
    const { sanitizeLvUserError } = await import("@/libs/lv-notice-kit");
    expect(sanitizeLvUserError(new Error("题库写入失败"))).toBe("题库写入失败");
    expect(sanitizeLvUserError(new Error("HTTP 503 Service Unavailable"))).not.toContain("HTTP 503");
    const bad = /String\(\s*(?:e|err|error)\s*\)|(?:e|err|error)\s+instanceof\s+Error\s*\?\s*(?:e|err|error)\.message\s*:\s*(?:e|err|error)|(?:e|err)\?\.message\s*\?\?\s*String\(\s*(?:e|err)\s*\)/;
    const offenders: string[] = [];
    for (const file of walk(path.join(root, "src"))) {
      const rel = path.relative(path.join(root, "src"), file).replace(/\\/g, "/");
      if (rel.startsWith("libs/") || rel === "kernel.ts" || rel.startsWith("kernel/")) continue;
      if (bad.test(fs.readFileSync(file, "utf8"))) offenders.push(rel);
    }
    expect(offenders).toEqual([]);
    expect(read("src/ui/onboarding.svelte")).toContain("sanitizeLvUserError(e)");
    expect(read("src/api/due-shared.ts")).toContain("sanitizeLvUserError(error)");
  });

  it("i18n 源文案/英文残中清零 + onboarding 修正 + 文档微复习轻量提示", () => {
    const zh = JSON.parse(read("public/i18n/zh-CN.json"));
    const en = JSON.parse(read("public/i18n/en.json"));
    const flat = (obj: Record<string, any>, prefix = ""): Record<string, string> =>
      Object.entries(obj).flatMap(([k, v]) => typeof v === "object" && v !== null ? Object.entries(flat(v, `${prefix}${k}.`)) : [[`${prefix}${k}`, String(v)]] as [string, string][]).reduce((a, [k, v]) => { a[k] = v; return a; }, {} as Record<string, string>);
    const zhFlat = flat(zh);
    const enFlat = flat(en);
    expect(Object.keys(zhFlat).sort()).toEqual(Object.keys(enFlat).sort());
    const han = /[\u3400-\u4dbf\u4e00-\u9fff]/;
    expect(Object.entries(enFlat).filter(([, v]) => han.test(v))).toEqual([]);
    expect(zh.onboardingCreatingSamples).toContain("24 张全类型示例卡");
    expect(zh.onboardingCreatingSamples).not.toContain("13 类");
    expect(zh.onboardingOneClickHint).not.toContain("13 类");
    expect(en.onboardingCreatingSamples).not.toContain("13 card");
    expect(zh.onboardingDocMicroHint).toContain("默认关闭");
    expect(en.onboardingDocMicroHint).toContain("off by default");
    const onboarding = read("src/ui/onboarding.svelte");
    expect(onboarding).toContain("onboardingDocMicroHint");
    expect(read("docs/21-用户上手指南.md")).toMatch(/文档内微复习.*默认关闭/);
  });

  it("CI/元数据切片：readme.default 回中文、MCP/SRS 词、SHA 锁定、provenance 与附加资产", () => {
    const manifest = JSON.parse(read("plugin.json"));
    expect(manifest.readme.default).toBe("README.md");
    expect(manifest.readme.zh_CN).toBe("README.md");
    expect(manifest.readme["zh-CN"]).toBe("README.md");
    expect(manifest.readme.en).toBe("README.en.md");
    expect(manifest.readme.en_US).toBe("README.en.md");
    expect(manifest.readme["en-US"]).toBe("README.en.md");
    expect(manifest.disabledInPublish).toBe(true);
    expect(manifest.version).toBe("2026.12.64");
    for (const kw of ["MCP", "SRS", "Anki", "FSRS"]) expect(manifest.keywords).toContain(kw);

    const provenance = path.join(root, "scripts", "release-provenance.mjs");
    expect(fs.existsSync(provenance)).toBe(true);
    expect(crypto.createHash("sha256").update(fs.readFileSync(provenance)).digest("hex"))
      .toBe("1ccb50812ec4c68374760fa13d6fc12d56ed7f025547ce9e79cda2c75bf875e3");
    const preflight = read(".github/workflows/linux-zip-preflight.yml");
    expect(preflight).toContain("actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9");
    expect(preflight).not.toContain("actions/upload-artifact@v7");
    expect(preflight).toContain("actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0");
    expect(preflight).not.toContain("actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.0.0");
    const release = read(".github/workflows/release.yml");
    expect(release).toMatch(/run-provenance:\s*true/);
    expect(release).toMatch(/extra-release-assets:\s*dist\/index\.js,dist\/index\.css,plugin\.json/);
  });
});
