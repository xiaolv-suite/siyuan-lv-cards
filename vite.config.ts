import { existsSync, readFileSync, writeFileSync, readdirSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { dirname, resolve } from "path";
import ts from "typescript";
import { defineConfig, type Plugin } from "vite";
import { viteStaticCopy } from "vite-plugin-static-copy";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import fg from "fast-glob";

import vitePluginYamlI18n from "./yaml-plugin.js";
import { useLiveReload } from "./scripts/siyuan_live_reload.js";

const env = process.env;
const isSrcmap = env.VITE_SOURCEMAP === "inline";
const isDev = env.NODE_ENV === "development";
const buildTarget = env.VITE_BUILD_TARGET === "kernel" ? "kernel" : "app";
// AT-17（v0.158.0）：UI chunk 构建模式——VITE_CHUNK=libs|hub|review|dialogs 时产出独立 IIFE
// （window.__lvChunks 注册表 + siyuan 走 __lvSiyuan 全局），主包经 script 标签加载
// （思源移动端加载器同款机制，无 eval/CSP 依赖）；未设置时为主包构建。
const chunkTarget = ["libs", "hub", "review", "micro", "dialogs", "editor-qa", "dialog-extras", "anki-zstd", "diary-footprint", "bridge-read"].includes(env.VITE_CHUNK ?? "") ? env.VITE_CHUNK : "";

// OPT-05/13：hub/review/dialogs 三个 UI chunk 都会内联同一套 lv-kit 底座。
// 构建时把 kit 外置为 window.__lvLibs（由 chunks/libs.js 单份提供），
// zip 体积直降；libs chunk 自身不适用此表（否则会把自己外置掉）。
const SHARED_KIT_GLOBALS: Record<string, string> = {
    "lv-notice-kit": "__lvLibs.lvNoticeKit",
    "lv-ai-router": "__lvLibs.lvAiRouter",
    "lv-ai-gate": "__lvLibs.lvAiGate",
    "lv-encrypted-notebook": "__lvLibs.lvEncryptedNotebook",
    "lv-focus-trap": "__lvLibs.lvFocusTrap",
    "lv-theme": "__lvLibs.lvTheme",
    "lv-ui-prefs": "__lvLibs.lvUiPrefs",
    "ecosystem-bridge-kit": "__lvLibs.ecosystemBridgeKit",
    notice: "__lvLibs.notice",
    dialog: "__lvLibs.dialog",
    "focus-trap": "__lvLibs.focusTrap",
    "card-face": "__lvLibs.cardFace",
};
function resolveSharedKitGlobal(id: string): string | undefined {
    const normalized = String(id).replace(/\\/g, "/").replace(/\.ts$/, "");
    if (!/(?:^|\/)(?:libs|core)\//.test(normalized)) return undefined;
    const base = normalized.split("/").pop() ?? "";
    return SHARED_KIT_GLOBALS[base];
}

// W5-B2 路径 C 二/三轮：cards 共享 kit 库去重。槽名与 src/libs/notice-kit-shared-slot.ts 保持一致，
// 挂在 canonical Symbol.for("xiaolv.runtime.v2").sharedSlots，不新增 window 字符串全局键。
const CARDS_SHARED_LIBS_FOR_LIBS = [
    { name: "notice-kit", target: "src/libs/lv-notice-kit.ts", slot: "plugin.siyuan-lv-cards.notice-kit" },
    { name: "lv-ai-router", target: "src/libs/lv-ai-router.ts", slot: "plugin.siyuan-lv-cards.lv-ai-router" },
    { name: "ecosystem-bridge-kit", target: "src/libs/ecosystem-bridge-kit.ts", slot: "plugin.siyuan-lv-cards.ecosystem-bridge-kit" },
];

/** kernel 构建：把 kernel 依赖图对 notice-kit 的静态导入重定向到轻量本地替身（goja 独立上下文）。 */
function kernelNoticeKitFallback(): Plugin {
    const targetAbs = resolve(import.meta.dirname, "src/libs/lv-notice-kit.ts").replace(/\\/g, "/");
    const fallback = resolve(import.meta.dirname, "src/kernel/notice-kit-fallback.ts").replace(/\\/g, "/");
    const isNoticeKit = (source: string, importer?: string): boolean => {
        if (source === "@/libs/lv-notice-kit" || source === "@/libs/lv-notice-kit.ts") return true;
        if (!importer) return false;
        if (!source.endsWith("lv-notice-kit") && !source.endsWith("lv-notice-kit.ts")) return false;
        const resolved = resolve(dirname(importer), source).replace(/\\/g, "/");
        return resolved === targetAbs || `${resolved}.ts` === targetAbs;
    };
    return {
        name: "cards-kernel-notice-kit-fallback",
        enforce: "pre",
        resolveId(source, importer) {
            return isNoticeKit(source, importer) ? fallback : null;
        },
    };
}

/**
 * libs 构建：把 chunks/libs.js 对共享 kit 库（notice-kit / lv-ai-router / ecosystem-bridge-kit）
 * 的导入重定向到虚拟代理模块，运行时从 canonical sharedSlots 槽位（主包 index.js 启动时写入）
 * 读取同一份接口，避免 libs 再内联第二份完整实现。
 */
function cardsShellSharedLibsForLibs(): Plugin[] {
    return CARDS_SHARED_LIBS_FOR_LIBS.map(({ name, target, slot }) => {
        const targetAbs = resolve(import.meta.dirname, target).replace(/\\/g, "/");
        const basename = target.split("/").pop()!.replace(/\.ts$/, "");
        const VIRTUAL_ID = `\0virtual:cards-shell-${name}`;
        const collectValueExports = (): string[] => {
            const src = readFileSync(targetAbs, "utf8");
            const sf = ts.createSourceFile(targetAbs, src, ts.ScriptTarget.Latest, true);
            const names = new Set<string>();
            for (const st of sf.statements) {
                const mods = ts.canHaveModifiers(st) ? (ts.getModifiers(st) ?? []) : [];
                const isExported = mods.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
                if (!isExported) {
                    if (ts.isExportDeclaration(st) && !st.isTypeOnly && st.exportClause && ts.isNamedExports(st.exportClause)) {
                        for (const el of st.exportClause.elements) {
                            if (!el.isTypeOnly) names.add(el.name.text);
                        }
                    }
                    continue;
                }
                if (ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st) || ts.isEnumDeclaration(st)) {
                    if (st.name) names.add(st.name.text);
                } else if (ts.isVariableStatement(st)) {
                    for (const decl of st.declarationList.declarations) {
                        if (ts.isIdentifier(decl.name)) names.add(decl.name.text);
                    }
                }
            }
            return [...names];
        };
        const isTargetImport = (source: string, importer?: string): boolean => {
            // Vite 8 的 alias 插件可能先把 "@/libs/..." 解析为绝对路径再进入本 hook，两种形态都要命中。
            const normalizedSource = String(source).replace(/\\/g, "/");
            if (normalizedSource === targetAbs || normalizedSource === targetAbs.replace(/\.ts$/, "")) return true;
            if (source.endsWith(`/${basename}`) || source.endsWith(`/${basename}.ts`)) {
                if (source.startsWith("@/")) return true;
                if (importer && (source.startsWith("./") || source.startsWith("../"))) {
                    const resolved = resolve(dirname(importer), source).replace(/\\/g, "/");
                    return resolved === targetAbs || `${resolved}.ts` === targetAbs;
                }
            }
            return false;
        };
        return {
            name: `cards-shell-${name}-for-libs`,
            enforce: "pre",
            resolveId(source, importer) {
                return isTargetImport(source, importer) ? VIRTUAL_ID : null;
            },
            load(id) {
                if (id !== VIRTUAL_ID) return null;
                this.addWatchFile(targetAbs);
                const exports = collectValueExports();
                const lines = [
                    `import { peekSharedSlot } from "@/libs/core/lv-shared-slots";`,
                    `const __kit = (peekSharedSlot(typeof globalThis !== "undefined" ? globalThis : window, ${JSON.stringify(slot)}) || {});`,
                    ...exports.map((exp) => `export const ${exp} = __kit.${exp};`),
                ];
                return lines.join("\n");
            },
        } as Plugin;
    });
}

function resolveReleaseZipMtime(): Date {
    const envEpoch = Number.parseInt(process.env.SOURCE_DATE_EPOCH || "", 10);
    if (Number.isFinite(envEpoch) && envEpoch > 0) return new Date(envEpoch * 1000);
    const calver = /^(\d{4})\.(\d{1,2})\.(\d{1,3})(?:$|[.-])/.exec(String(pluginManifest.version || ""));
    if (calver) {
        // CalVer 第三段是发版序号而非日期：锚定发版月最后一日 12:00 UTC，
        // 超月天数按 DOS 2 秒精度单调递增，绝不跨月溢出（2026.12.61 -> 2026-12-31T12:01:00Z）。
        const year = Number(calver[1]);
        const month = Number(calver[2]);
        const patch = Number(calver[3]);
        if (year >= 2000 && month >= 1 && month <= 12 && patch >= 0) {
            const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
            if (patch <= lastDay) {
                return new Date(Date.UTC(year, month - 1, Math.max(1, patch), 12, 0, 0));
            }
            const extraSeconds = (patch - lastDay) * 2;
            return new Date(Date.UTC(year, month - 1, lastDay, 12, 0, 0) + extraSeconds * 1000);
        }
    }
    return new Date(Date.UTC(2026, 0, 1, 12, 0, 0));
}

const outputDir = isDev ? "dev" : "dist";
const pluginManifest = JSON.parse(readFileSync(resolve(import.meta.dirname, "plugin.json"), "utf8"));
const RELEASE_ZIP_MTIME = resolveReleaseZipMtime();
// Wave 4：构建指纹改用确定性 release mtime（不再用 Date.now），
// 同版本连续构建/跨 OS 产出相同 __LV_BUILD_ID__，package.zip 才能逐字节可复现。
const buildFingerprint = `${pluginManifest.version}-${Math.floor(RELEASE_ZIP_MTIME.getTime() / 1000).toString(36)}`;
const packageImageTargets = [
    ["icon", "icon.png"],
    ["preview", "preview.png"],
].flatMap(([field, legacyName]) => {
    const fileName = pluginManifest[field] || (existsSync(legacyName) ? legacyName : "");
    return fileName ? [{ src: `./${fileName}`, dest: "./" }] : [];
});
console.log("isDev=>", isDev);
console.log("isSrcmap=>", isSrcmap);
console.log("outputDir=>", outputDir);
console.log("buildTarget=>", buildTarget);

function deterministicZipPack(options: { inDir: string; outDir: string; outFileName: string; shaFile?: string }): Plugin {
    return {
        name: "deterministic-zip-pack",
        apply: "build",
        enforce: "post",
        closeBundle: {
            sequential: true,
            async handler() {
                const req = createRequire(import.meta.url);
                const jszipPath = req.resolve("jszip", {
                    paths: [req.resolve("vite-plugin-zip-pack")],
                });
                const JSZip = req(jszipPath);
                const zip = new JSZip();
                const FIXED_DATE = RELEASE_ZIP_MTIME;

                function addDir(dir: string, zipFolder: any) {
                    const entries = readdirSync(dir).sort();
                    for (const entry of entries) {
                        const fullPath = resolve(dir, entry);
                        const stat = statSync(fullPath);
                        if (stat.isDirectory()) {
                            zipFolder.file(entry, null, { dir: true, date: FIXED_DATE });
                            const nextFolder = zipFolder.folder(entry);
                            addDir(fullPath, nextFolder);
                        } else {
                            const data = readFileSync(fullPath);
                            zipFolder.file(entry, data, { date: FIXED_DATE });
                        }
                    }
                }

                addDir(resolve(options.inDir), zip);
                const buffer = await zip.generateAsync({
                    type: "nodebuffer",
                    compression: "DEFLATE",
                    compressionOptions: { level: 9 },
                });

                const targetZip = resolve(options.outDir, options.outFileName);
                writeFileSync(targetZip, buffer);

                const digest = createHash("sha256").update(buffer).digest("hex");
                if (options.shaFile) {
                    const targetSha = resolve(options.outDir, options.shaFile);
                    // 与 Linux CI `sha256sum package.zip` 及 Release 附件保持同一两空格文本格式（topic#158）。
                    writeFileSync(targetSha, `${digest}  ${options.outFileName}\n`, "utf8");
                }
                console.log(`\x1b[32m  - Deterministic package.zip generated (${buffer.length} bytes, SHA-256: ${digest})\x1b[0m`);
            },
        },
    };
}

export default defineConfig(buildTarget === "kernel" ? {
    build: {
        outDir: outputDir,
        emptyOutDir: false,
        minify: true,
        sourcemap: isSrcmap ? "inline" : false,

        lib: {
            entry: resolve(import.meta.dirname, "src/kernel.ts"),
            name: "KernelPluginSample",
            fileName: () => "kernel.js",
            formats: ["iife"],
        },
        rollupOptions: {
            plugins: [
                kernelNoticeKitFallback(),
                ...(isDev ? [
                    watchExternalFiles(["src/kernel.ts"])
                ] : [
                    cleanupDistFiles({
                        patterns: ["i18n/*.yaml", "i18n/*.md"],
                        distDir: outputDir
                    }),
                    syncZhCnAlias({
                        distDir: outputDir
                    }),
                    deterministicZipPack({
                        inDir: "./dist",
                        outDir: "./",
                        outFileName: "package.zip",
                        shaFile: "package.zip.sha256"
                    })
                ]),
            ],

            external: [],

            output: {
                entryFileNames: "kernel.js",
            },
        },
    }
} : chunkTarget ? {
    // AT-17：UI chunk 构建——独立 IIFE 自带 svelte（避免与主包 svelte 实例双份内部状态
    // 造成 split-brain），siyuan 走 shell 注入的 __lvSiyuan 全局；CSS 平铺到 chunks/
    resolve: {
        alias: {
            "@": resolve(import.meta.dirname, "src"),
        }
    },
    plugins: chunkTarget === "libs" ? [svelte(), ...cardsShellSharedLibsForLibs()] : [svelte()],
    define: {
        "process.env.DEV_MODE": JSON.stringify(isDev),
        "process.env.NODE_ENV": JSON.stringify(env.NODE_ENV),
        "__LV_VERSION__": JSON.stringify(pluginManifest.version),
        "__LV_BUILD_ID__": JSON.stringify(buildFingerprint),
    },
    build: {
        outDir: outputDir,
        emptyOutDir: false,
        minify: true,
        sourcemap: isSrcmap ? "inline" : false,
        lib: {
            entry: resolve(import.meta.dirname, `src/chunks/${chunkTarget}.ts`),
            name: `lvChunk_${chunkTarget.replace(/[^A-Za-z0-9_$]/g, "_")}`,
            fileName: () => `chunks/${chunkTarget}.js`,
            formats: ["iife"],
            cssFileName: chunkTarget,
        },
        rollupOptions: {
            external: (id: string) => id === "siyuan" || id === "process"
                || (chunkTarget !== "libs" && Boolean(resolveSharedKitGlobal(id))),
            output: {
                entryFileNames: `chunks/${chunkTarget}.js`,
                assetFileNames: (assetInfo) => assetInfo.name?.endsWith(".css") ? `chunks/${chunkTarget}[extname]` : (assetInfo.name ?? "asset"),
                globals: (id: string) => id === "siyuan"
                    ? "__lvSiyuan"
                    : id === "process"
                        ? "process"
                        : (resolveSharedKitGlobal(id) ?? "__lvExternal"),
            },
        },
    },
} : {
    resolve: {
        alias: {
            "@": resolve(import.meta.dirname, "src"),
        }
    },

    plugins: [
        svelte(),

        vitePluginYamlI18n({
            inDir: "public/i18n",
            outDir: `${outputDir}/i18n`
        }),

        viteStaticCopy({
            targets: [
                ...packageImageTargets,
                { src: "./README*.md", dest: "./" },
                // A-06 决策（v0.103）：发布包仅随用户向文档（FAQ/上手指南/术语表/许可证/隐私），
                // 内部调研与治理文档经 GitHub 仓库获取；新增用户向文档时在此追加
                // 注意：显式文件目标（非通配）才会平铺到 dest；通配形式会产生 docs/docs 嵌套
                { src: "./docs/20-*.md", dest: "./docs", rename: { stripBase: true } },
                { src: "./docs/21-*.md", dest: "./docs", rename: { stripBase: true } },
                { src: "./docs/22-*.md", dest: "./docs", rename: { stripBase: true } },
                { src: "./docs/23-*.md", dest: "./docs", rename: { stripBase: true } },
                { src: "./docs/P*.md", dest: "./docs", rename: { stripBase: true } },
                // 发布包只携带运行时需要的文件；asset/ 下的截图和靶场素材不得进入 package.zip。
                { src: "./plugin.json", dest: "./" },
            ],
        }),
    ],

    define: {
        "process.env.DEV_MODE": JSON.stringify(isDev),
        "process.env.NODE_ENV": JSON.stringify(env.NODE_ENV),
        "__LV_VERSION__": JSON.stringify(pluginManifest.version),
        "__LV_BUILD_ID__": JSON.stringify(buildFingerprint),
    },

    build: {
        outDir: outputDir,
        emptyOutDir: false,
        minify: true,
        sourcemap: isSrcmap ? "inline" : false,

        lib: {
            entry: resolve(import.meta.dirname, "src/index.ts"),
            fileName: () => "index.js",
            cssFileName: "index",
            formats: ["cjs"],
        },
        rollupOptions: {
            plugins: isDev ? [
                useLiveReload({ outputDir }),
                watchExternalFiles([
                    "public/i18n/**",
                    "./README*.md",
                    "./docs/*.md",
                    "./plugin.json"
                ])
            ] : [],

            external: ["siyuan", "process"],

            output: {
                // AT-12（v0.125.0）：单文件内联——3.8.6 插件 require shim 将相对 chunk require
                // 原样透传 Electron Node require（以应用包为基准解析），多分包构建必然加载失败
                // （本插件/官方 install-package/siyuan-home/siyuan-exam 多插件实证，docs/34 E2E-1 发现 1）。
                // 代价：主包体积上升（懒加载失效），以可靠性优先；体积预算与回降手段见 AT-14。
                // Vite 8 / Rolldown：等价于 inlineDynamicImports: true，但使用当前配置名。
                codeSplitting: false,
                entryFileNames: "[name].js",
                assetFileNames: (assetInfo) => assetInfo.name ?? "asset",
            },
        },
    }
});

function watchExternalFiles(patterns: string[]): Plugin {
    return {
        name: "watch-external",
        async buildStart() {
            const files = await fg(patterns);
            for (const file of files) {
                this.addWatchFile(file);
            }
        }
    };
}

function syncZhCnAlias(options: { distDir: string }): Plugin {
    return {
        name: "sync-zh-cn-alias",
        enforce: "post",
        writeBundle: {
            sequential: true,
            order: "post" as "post",
            async handler() {
                const fs = await import("fs");
                const path = await import("path");
                const srcPath = path.resolve(options.distDir, "i18n/zh-CN.json");
                const destPath = path.resolve(options.distDir, "i18n/zh_CN.json");
                if (fs.existsSync(srcPath)) {
                    fs.copyFileSync(srcPath, destPath);
                    console.log(`Synced: ${destPath}`);
                }
                // 生产构建时压缩 dist/i18n JSON，严守 package.zip <= 750 KiB 门禁红线
                if (process.env.NODE_ENV === "production") {
                    const i18nDir = path.resolve(options.distDir, "i18n");
                    if (fs.existsSync(i18nDir)) {
                        for (const file of fs.readdirSync(i18nDir)) {
                            if (file.endsWith(".json")) {
                                const filePath = path.join(i18nDir, file);
                                try {
                                    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
                                    fs.writeFileSync(filePath, JSON.stringify(parsed));
                                } catch { /* 保持原样 */ }
                            }
                        }
                    }
                }
            }
        }
    };
}

/**
 * Clean up some dist files after compiled
 * @author frostime
 * @param options:
 * @returns
 */
function cleanupDistFiles(options: { patterns: string[], distDir: string }): Plugin {
    const {
        patterns,
        distDir
    } = options;

    return {
        name: "rollup-plugin-cleanup",
        enforce: "post",
        writeBundle: {
            sequential: true,
            order: "post" as "post",
            async handler() {
                const fg = await import("fast-glob");
                const fs = await import("fs");
                // const path = await import('path');

                // Use glob syntax so nested translation files are included.
                const distPatterns = patterns.map(pat => `${distDir}/${pat}`);
                console.debug("Cleanup searching patterns:", distPatterns);

                const files = await fg.default(distPatterns, {
                    dot: true,
                    absolute: true,
                    onlyFiles: false
                });

                // console.info('Files to be cleaned up:', files);

                for (const file of files) {
                    try {
                        if (fs.default.existsSync(file)) {
                            const stat = fs.default.statSync(file);
                            if (stat.isDirectory()) {
                                fs.default.rmSync(file, { recursive: true });
                            } else {
                                fs.default.unlinkSync(file);
                            }
                            console.log(`Cleaned up: ${file}`);
                        }
                    } catch (error) {
                        console.error(`Failed to clean up ${file}:`, error);
                    }
                }
            }
        }
    };
}
