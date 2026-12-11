// WO-03 回归护栏：模板治理、lint 文案映射、AI 入口接线（源码级断言，防止行为被静默改回）
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
    PROMPT_TEMPLATES,
    cardsGenerateTemplates,
    incompatibleCardsTemplateIDs,
    isCardsGenerateTemplate,
    renderTemplate,
    templatesForTask,
} from "../src/core/prompt-templates";

const read = (p: string) => readFileSync(resolve(import.meta.dirname, p), "utf8");

describe("模板治理：制卡下拉不再放出 15 个不兼容模板", () => {
    it("制卡链路只剩 generic/exam/language 三个可用模板", () => {
        expect(cardsGenerateTemplates().map(t => t.id)).toEqual(["generic", "exam", "language"]);
    });

    it("15 个不兼容模板被登记（分析/改写/报告/教练任务，制卡链路无解析器）", () => {
        const incompatible = incompatibleCardsTemplateIDs();
        expect(incompatible).toHaveLength(15);
        for (const id of ["material-scan", "goal-clarify", "leech-rewrite", "stats-report-explain", "socratic-coach", "source-update-impact"]) {
            expect(incompatible, id).toContain(id);
        }
        expect(PROMPT_TEMPLATES).toHaveLength(18);
    });

    it("每个模板都声明了任务归属；任务筛选与制卡筛选自洽", () => {
        for (const tpl of PROMPT_TEMPLATES) {
            expect(Array.isArray(tpl.tasks) && tpl.tasks.length > 0, tpl.id).toBe(true);
        }
        const byTask = templatesForTask("cards-generate").map(t => t.id);
        expect(byTask).toEqual(["generic", "exam", "language"]);
        for (const tpl of cardsGenerateTemplates()) {
            expect(isCardsGenerateTemplate(tpl)).toBe(true);
            expect(tpl.output).toBe("cards-json");
            expect(tpl.inputs.every(key => ["material", "count", "language", "type"].includes(key))).toBe(true);
            // 制卡链路只会吐 [{q,a}]：模板必须能渲染且不残留占位符
            const rendered = renderTemplate(tpl, { count: 5, language: "中文", type: "问答" });
            expect(rendered).not.toMatch(/\$\{\w+\}/);
            expect(rendered).toContain('"q"');
            expect(rendered).toContain('"a"');
        }
    });
});

describe("⑥ 四域聚合：原路径薄桶、实现只在域目录", () => {
    it("25 个原路径都只剩一行 re-export（不再含实现）", async () => {
        const fs = await import("node:fs");
        const barrels = [
            ["../src/core/ai-eligibility.ts", "./ai/governance/eligibility"],
            ["../src/core/ai-route.ts", "./ai/governance/route"],
            ["../src/core/ai-kill-switch.ts", "./ai/governance/kill-switch"],
            ["../src/core/ai-source-deny.ts", "./ai/governance/source-deny"],
            ["../src/core/ai-cost-ledger.ts", "./ai/governance/cost-ledger"],
            ["../src/core/ai-sensitive.ts", "./ai/governance/sensitive"],
            ["../src/core/ai-model-registry.ts", "./ai/governance/model-registry"],
            ["../src/core/ai-egress-guard.ts", "./ai/governance/egress-guard"],
            ["../src/core/prompt-templates.ts", "./ai/generation/prompt-templates"],
            ["../src/core/ai-pipeline.ts", "./ai/generation/pipeline"],
            ["../src/core/ai-lint.ts", "./ai/generation/lint"],
            ["../src/core/ai-quality-scorecard.ts", "./ai/generation/quality-scorecard"],
            ["../src/core/ai-card-gate.ts", "./ai/generation/card-gate"],
            ["../src/core/ai-refusal.ts", "./ai/generation/refusal"],
            ["../src/core/ai-review-strategy.ts", "./ai/generation/review-strategy"],
            ["../src/core/ai-degradation.ts", "./ai/generation/degradation"],
            ["../src/core/ai-jobs.ts", "./ai/workflow/jobs"],
            ["../src/core/ai-job-recovery.ts", "./ai/workflow/job-recovery"],
            ["../src/core/ai-batches.ts", "./ai/workflow/batches"],
            ["../src/core/ai-provenance.ts", "./ai/workflow/provenance"],
            ["../src/core/ai-card-service.ts", "./ai/workflow/card-service"],
            ["../src/core/ai-wizard-service.ts", "./ai/workflow/wizard-service"],
        ];
        for (const [path, target] of barrels) {
            const src = fs.readFileSync(resolve(import.meta.dirname, path), "utf8");
            expect(src, path).toContain(`export * from "${target}"`);
            const code = src.split("\n").map(line => line.trim()).filter(line => line && !line.startsWith("*") && !line.startsWith("/*") && !line.startsWith("/"));
            expect(code, path).toEqual([`export * from "${target}";`]);
        }
        for (const [path, target] of [
            ["../src/api/ai.ts", "../core/ai/transport/chat"],
            ["../src/api/ai-errors.ts", "../core/ai/transport/errors"],
            ["../src/api/ai-parse.ts", "../core/ai/transport/parse"],
        ]) {
            const src = fs.readFileSync(resolve(import.meta.dirname, path), "utf8");
            expect(src, path).toContain(`export * from "${target}"`);
        }
    });
});

describe("AI 入口接线（源码级防回归）", () => {
    it("向导：lint 文案覆盖 short-q / tooshort 两种 id，不再裸露原始 id", () => {
        const src = read("../src/ui/ai-wizard.svelte");
        expect(src).toContain('"short-q": "lintShort"');
        expect(src).toContain("tooshort: \"lintShort\"");
        expect(src).toContain("lintLabel(warn)");
    });

    it("向导：读文档/读本/选本三处都过加密本门禁", () => {
        const src = read("../src/ui/ai-wizard.svelte");
        expect(src).toContain("checkAiEgressAllowed");
        // 读本（笔记本级）
        expect(src).toMatch(/loadNotebookContent[\s\S]*?checkAiEgressAllowed\(\{ notebookIDs: \[requestNbId\]/);
        // 读文档（文档根块）
        expect(src).toMatch(/loadActiveDoc[\s\S]*?checkAiEgressAllowed\(\{ blockIDs: \[doc\.docId\]/);
        // 选本（下拉过滤加密本）
        expect(src).toMatch(/loadNotebookOptions[\s\S]*?isEncryptedNotebookID/);
    });

    it("属性拟题弹窗：真实路由披露 + 门禁 + 费用账本 + fallback + <untrusted_data>", () => {
        const src = read("../src/ui/question-attr-dialog.svelte");
        expect(src).toContain("describeCardsAiRoute");
        expect(src).toContain("resolveCardsAiEligibility");
        expect(src).toContain("checkAiEgressAllowed");
        expect(src).toContain("recordExternalUsage");
        expect(src).toContain("onProvider");
        expect(src).toContain("wrapUntrusted");
        expect(src).toContain("INJECTION_GUARD_DEFAULT");
        // 不再按 aiMode 猜「思源内置 AI」
        expect(src).not.toContain('"思源内置 AI"');
    });

    it("服务层：资格判定走 describeAiRoute，批次落盘后回填", () => {
        const src = read("../src/core/ai/workflow/card-service.ts");
        expect(src).toContain("resolveCardsAiEligibility");
        expect(src).toContain("linkBatchToCards");
        expect(src).toContain("recordExternalUsage");
        // 旧死锁口径（只看思源 openAI.apiKey / 自定义端点必须带 Key）已下线
        expect(src).not.toContain("Boolean(settings.aiEndpoint && (resolvedAiKey || settings.aiKeyConfigured))");
        // ⑥ 聚合后原路径只留薄桶，不能再长出实现
        const barrel = read("../src/core/ai-card-service.ts");
        expect(barrel).toContain('export * from "./ai/workflow/card-service"');
        expect(barrel.split("\n").filter(line => line.trim() && !line.trim().startsWith("*") && !line.trim().startsWith("/*") && !line.trim().startsWith("/")).length).toBeLessThanOrEqual(2);
    });

    it("设置层：思源 AI 可用性按 3.9 多 Provider 配置判定", () => {
        const src = read("../src/core/settings.ts");
        expect(src).toContain("resolveSiyuanAiConfig");
        expect(src).toMatch(/export function hasSiyuanAiApiKey\(\)[\s\S]*?resolveSiyuanAiConfig/);
    });
});
