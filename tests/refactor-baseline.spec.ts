import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import ts from "typescript";
import {
    TIER1_STORE_KEYS,
    TIER2_STORE_KEYS,
    ALL_STORE_KEYS,
    SETTINGS_DATA,
    REVLOG_DATA,
    SUSPEND_TODAY_DATA,
    EXAM_PLANS_DATA,
    EXTERNAL_CARD_INTAKE_DATA,
    PROGRESSIVE_QUEUE_DATA,
    READING_POSITIONS_DATA,
} from "../src/bootstrap/storage-keys";

const root = path.resolve(__dirname, "..");

describe("S0 基准固化与自动化防腐门禁 (Baseline Invariants & Guards)", () => {
    describe("1. 25 槽持久化 Schema 与键名事实源断言", () => {
        it("Tier 1 必须严格包含 4 个核心启动槽位", () => {
            expect(TIER1_STORE_KEYS.length).toBe(4);
            expect(TIER1_STORE_KEYS).toContain(SETTINGS_DATA);
            expect(TIER1_STORE_KEYS).toContain(REVLOG_DATA);
            expect(TIER1_STORE_KEYS).toContain(SUSPEND_TODAY_DATA);
            expect(TIER1_STORE_KEYS).toContain(EXAM_PLANS_DATA);
        });

        it("Tier 2 必须严格包含 21 个边缘/AI/诊断/渐进阅读槽位", () => {
            expect(TIER2_STORE_KEYS.length).toBe(21);
            expect(TIER2_STORE_KEYS).toContain("ai-batches.json");
            expect(TIER2_STORE_KEYS).toContain("session-state.json");
            expect(TIER2_STORE_KEYS).toContain("ai-jobs.json");
            expect(TIER2_STORE_KEYS).toContain("knowledge-objects.json");
            expect(TIER2_STORE_KEYS).toContain("relations.json");
            expect(TIER2_STORE_KEYS).toContain("error-tags.json");
            expect(TIER2_STORE_KEYS).toContain("inbox.json");
            expect(TIER2_STORE_KEYS).toContain("learning-goals.json");
            expect(TIER2_STORE_KEYS).toContain("entry-contexts.json");
            expect(TIER2_STORE_KEYS).toContain("content-lifecycles.json");
            expect(TIER2_STORE_KEYS).toContain("source-health.json");
            expect(TIER2_STORE_KEYS).toContain("ai-killswitch.json");
            expect(TIER2_STORE_KEYS).toContain("anki-ledger.json");
            expect(TIER2_STORE_KEYS).toContain("content-versions.json");
            expect(TIER2_STORE_KEYS).toContain("ai-deny-list.json");
            expect(TIER2_STORE_KEYS).toContain("ai-cost-ledger.json");
            expect(TIER2_STORE_KEYS).toContain("ob-import-ledger.json");
            expect(TIER2_STORE_KEYS).toContain("maintenance-repair-journal.json");
            expect(TIER2_STORE_KEYS).toContain(EXTERNAL_CARD_INTAKE_DATA);
            // WO-09：渐进阅读队列与阅读断点各自独立槽位，绝不与 FSRS 槽位合并
            expect(TIER2_STORE_KEYS).toContain(PROGRESSIVE_QUEUE_DATA);
            expect(TIER2_STORE_KEYS).toContain(READING_POSITIONS_DATA);
        });

        it("ALL_STORE_KEYS 必须为 Tier 1 与 Tier 2 的完全并集 (总计 25 槽)", () => {
            expect(ALL_STORE_KEYS.length).toBe(25);
            const set = new Set(ALL_STORE_KEYS);
            expect(set.size).toBe(25);
            for (const k of TIER1_STORE_KEYS) {
                expect(set.has(k)).toBe(true);
            }
            for (const k of TIER2_STORE_KEYS) {
                expect(set.has(k)).toBe(true);
            }
        });
    });

    describe("2. 架构防腐门禁 · 跨平台 JSON 方式 madge 循环依赖核对", () => {
        it("严格控制循环依赖：环数 <= 2 且绝无任何新增循环", () => {
            const cmd = process.platform === "win32" ? "cmd.exe" : "npx";
            const args = process.platform === "win32"
                ? ["/c", "npx", "madge", "--circular", "--extensions", "ts,js,svelte", "--json", "src/"]
                : ["madge", "--circular", "--extensions", "ts,js,svelte", "--json", "src/"];

            const res = spawnSync(cmd, args, {
                cwd: root,
                encoding: "utf8",
                maxBuffer: 10 * 1024 * 1024,
            });

            let rawOutput = (res.stdout || "").trim();
            // 在某些平台或版本下 stdout 可能混入警告文本，提取有效 JSON 数组
            const jsonStart = rawOutput.indexOf("[");
            const jsonEnd = rawOutput.lastIndexOf("]");
            let cycles: string[][] = [];
            if (jsonStart >= 0 && jsonEnd > jsonStart) {
                try {
                    cycles = JSON.parse(rawOutput.slice(jsonStart, jsonEnd + 1));
                } catch (e) {
                    throw new Error(`Failed to parse madge json output: ${(e as Error).message}\nRaw output: ${rawOutput}`);
                }
            } else if (rawOutput === "" || rawOutput === "[]") {
                cycles = [];
            }

            // 已知基线环签名集合（仅保留纯 import type 类型引用环，运行时值环必须为 0）
            const knownPairs = [
                ["core/heading-hierarchy.ts", "core/review-breadcrumbs.ts"].sort().join(" <-> "),
            ];

            const unknownCycles: string[] = [];
            for (const cycle of cycles) {
                const normalized = cycle.map(f => f.replace(/\\/g, "/"));
                const pairKey = normalized.slice().sort().join(" <-> ");
                if (!knownPairs.includes(pairKey)) {
                    unknownCycles.push(cycle.join(" -> "));
                }
            }

            expect(cycles.length).toBeLessThanOrEqual(1);
            expect(unknownCycles, `检测到非预期的全新循环依赖！\n${unknownCycles.join("\n")}`).toEqual([]);
        }, 180000);

        it("严格零运行时值级循环依赖（0 Runtime Value Cycles）", () => {
            const srcRoot = path.join(root, "src");
            const files: string[] = [];
            const walk = (dir: string) => {
                for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
                    const full = path.join(dir, entry.name);
                    if (entry.isDirectory()) walk(full);
                    else if (/\.(ts|js|svelte)$/.test(entry.name)) files.push(full);
                }
            };
            walk(srcRoot);

            const fileSet = new Set(files.map(f => path.resolve(f)));
            const resolveImport = (fromFile: string, spec: string): string | null => {
                let basePath: string;
                if (spec.startsWith("@/")) {
                    basePath = path.join(srcRoot, spec.slice(2));
                } else if (spec.startsWith(".")) {
                    basePath = path.resolve(path.dirname(fromFile), spec);
                } else {
                    return null;
                }
                const candidates = [
                    basePath,
                    `${basePath}.ts`,
                    `${basePath}.js`,
                    `${basePath}.svelte`,
                    path.join(basePath, "index.ts"),
                    path.join(basePath, "index.js"),
                ];
                for (const c of candidates) {
                    const resolved = path.resolve(c);
                    if (fileSet.has(resolved)) return resolved;
                }
                return null;
            };

            const extractValueDeps = (filePath: string): string[] => {
                const raw = fs.readFileSync(filePath, "utf8");
                let code = raw;
                if (filePath.endsWith(".svelte")) {
                    const scripts: string[] = [];
                    const re = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;
                    let m: RegExpExecArray | null;
                    while ((m = re.exec(raw)) !== null) scripts.push(m[1]);
                    code = scripts.join("\n");
                }
                const sf = ts.createSourceFile(filePath, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
                const deps = new Set<string>();
                for (const stmt of sf.statements) {
                    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
                        const clause = stmt.importClause;
                        if (clause) {
                            if (clause.isTypeOnly) continue;
                            const hasDefault = Boolean(clause.name);
                            const named = clause.namedBindings;
                            const hasRuntimeNamed = named
                                ? ts.isNamespaceImport(named) ||
                                  (ts.isNamedImports(named) && named.elements.some(el => !el.isTypeOnly))
                                : false;
                            if (!hasDefault && !hasRuntimeNamed) continue;
                        }
                        const target = resolveImport(filePath, stmt.moduleSpecifier.text);
                        if (target) deps.add(target);
                    } else if (ts.isExportDeclaration(stmt) && stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
                        if (stmt.isTypeOnly) continue;
                        if (stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
                            if (!stmt.exportClause.elements.some(el => !el.isTypeOnly)) continue;
                        }
                        const target = resolveImport(filePath, stmt.moduleSpecifier.text);
                        if (target) deps.add(target);
                    }
                }
                return Array.from(deps);
            };

            const adj = new Map<string, string[]>();
            for (const f of files) {
                adj.set(path.resolve(f), extractValueDeps(path.resolve(f)));
            }

            // Tarjan SCC 检测所有运行时值级环
            let index = 0;
            const indices = new Map<string, number>();
            const lowlink = new Map<string, number>();
            const onStack = new Set<string>();
            const stack: string[] = [];
            const runtimeCycles: string[][] = [];

            const strongConnect = (v: string) => {
                indices.set(v, index);
                lowlink.set(v, index);
                index++;
                stack.push(v);
                onStack.add(v);

                for (const w of adj.get(v) ?? []) {
                    if (!indices.has(w)) {
                        strongConnect(w);
                        lowlink.set(v, Math.min(lowlink.get(v)!, lowlink.get(w)!));
                    } else if (onStack.has(w)) {
                        lowlink.set(v, Math.min(lowlink.get(v)!, indices.get(w)!));
                    }
                }

                if (lowlink.get(v) === indices.get(v)) {
                    const scc: string[] = [];
                    while (true) {
                        const w = stack.pop()!;
                        onStack.delete(w);
                        scc.push(path.relative(srcRoot, w).replace(/\\/g, "/"));
                        if (w === v) break;
                    }
                    if (scc.length > 1) {
                        runtimeCycles.push(scc.sort());
                    }
                }
            };

            for (const f of adj.keys()) {
                if (!indices.has(f)) strongConnect(f);
            }

            expect(runtimeCycles, `检测到运行时值级循环依赖：\n${runtimeCycles.map(c => c.join(" <-> ")).join("\n")}`).toEqual([]);
        });
    });

    describe("3. 产物体积与发布包预算门禁 (Volume Budget)", () => {
        it("dist/index.js 主包体积上限守卫 (<= 1,300 KB)", () => {
            const file = path.join(root, "dist", "index.js");
            if (fs.existsSync(file)) {
                const stat = fs.statSync(file);
                const sizeKb = stat.size / 1024;
                expect(sizeKb).toBeLessThanOrEqual(1300);
            }
        });

        it("dist/index.css 样式体积上限守卫 (<= 160 KB)", () => {
            const file = path.join(root, "dist", "index.css");
            if (fs.existsSync(file)) {
                const stat = fs.statSync(file);
                const sizeKb = stat.size / 1024;
                expect(sizeKb).toBeLessThanOrEqual(160);
            }
        });

        it("package.zip 发布包体积上限守卫 (<= 2.8 MB)", () => {
            const file = path.join(root, "package.zip");
            if (fs.existsSync(file)) {
                const stat = fs.statSync(file);
                const sizeMb = stat.size / (1024 * 1024);
                expect(sizeMb).toBeLessThanOrEqual(2.8);
            }
        });
    });

    describe("4. 模块与生态防腐基线断言", () => {
        it("入口微内核契约 · src/index.ts 导出默认插件类，并声明完整生命周期", () => {
            const indexPath = path.join(root, "src", "index.ts");
            expect(fs.existsSync(indexPath)).toBe(true);
            const content = fs.readFileSync(indexPath, "utf8");
            expect(content).toMatch(/export\s+default\s+class\s+LvCardsPlugin\s+extends\s+Plugin/);
            expect(content).toMatch(/onload\s*\(\s*\)/);
            expect(content).toMatch(/onunload\s*\(\s*\)/);
        });

        it("生态基建守护 · lv-kit 投射文件必须完整存在且非空", () => {
            const noticeKit = path.join(root, "src", "libs", "lv-notice-kit.ts");
            const uiKit = path.join(root, "src", "libs", "ui", "lv-ui.ts");
            expect(fs.existsSync(noticeKit)).toBe(true);
            expect(fs.existsSync(uiKit)).toBe(true);
            expect(fs.statSync(noticeKit).size).toBeGreaterThan(1000);
            expect(fs.statSync(uiKit).size).toBeGreaterThan(1000);
        });

        it("全量交互盘点数据必须存在且记录项 >= 800", () => {
            const inventoryPath = path.join(root, "docs", "inventory-data.json");
            expect(fs.existsSync(inventoryPath)).toBe(true);
            const data = JSON.parse(fs.readFileSync(inventoryPath, "utf8"));
            expect(data.total).toBeGreaterThanOrEqual(800);
            expect(data.allItems?.length).toBeGreaterThanOrEqual(800);
        });
    });
});
