/**
 * MCP `create_card` 模板草稿构建与前端同款结构校验（纯逻辑，无 DOM / 无 IO）。
 *
 * 规则来源（均与前端已有路径对齐）：
 * - 入组答案门禁：`card-entry-gate.validateCardEntry`；
 * - 问答题：`flashcard-quality.validateQaDraft`；
 * - 结构化题型：`structured-exam-card.prepareStructuredExamCard`（single/multiple/judge/fill、选项 2–10）；
 * - 双向多卡：`dual-cards.planDualCards*` + `verifyDualCardIsolation`；
 * - 模板序列化：与 `ui/quick-card.svelte` 的 qa / cloze / superblock / formula / sequence / attr-qa 规则一致。
 */

import { validateCardEntry } from "./card-entry-gate";
import { validateQaDraft } from "./flashcard-quality";
import { planDualCards, planDualCardsFromSides, verifyDualCardIsolation } from "./dual-cards";
import {
    isStructuredExamType,
    prepareStructuredExamCard,
    type StructuredExamCardNormalized,
    type StructuredExamType,
} from "./structured-exam-card";

export const CARD_TEMPLATES = [
    "auto",
    "qa",
    "cloze",
    "choice",
    "superblock",
    "formula",
    "sequence",
    "attr-qa",
    "dual",
] as const;
export type CardTemplate = typeof CARD_TEMPLATES[number];

export const ATTR_QA_SUBTYPES = ["direct", "recite", "dual"] as const;
export type AttrQaTemplateSubtype = typeof ATTR_QA_SUBTYPES[number];

export interface CardTemplateInput {
    template?: string;
    content?: string;
    back?: string;
    examType?: string;
    options?: string[];
    answerKeys?: string;
    judgeAnswer?: string | boolean;
    analysis?: string;
    attrSubtype?: string;
    hint?: string;
}

export interface CardDraftBlock {
    markdown: string;
    attrs: Record<string, string>;
    preview: string;
    front?: string;
    back?: string;
}

export interface CardTemplateDraft {
    template: Exclude<CardTemplate, "auto"> | "auto";
    kind: "single" | "dual";
    blocks: CardDraftBlock[];
    preview: string;
    examType?: StructuredExamType;
    normalized?: StructuredExamCardNormalized;
    warnings?: string[];
}

export interface CardTemplateBuildResult {
    ok: boolean;
    draft?: CardTemplateDraft;
    code?: string;
    message?: string;
    details?: Record<string, unknown>;
}

function cleanText(value: unknown): string {
    return typeof value === "string" ? value.trim() : "";
}

function flattenAttr(value: unknown): string {
    return String(value ?? "").replace(/[\r\n]+/g, " ").trim();
}

function compactPreview(value: string, maxLength = 160): string {
    const flat = String(value ?? "").replace(/\s+/g, " ").trim();
    return flat.length > maxLength ? `${flat.slice(0, Math.max(1, maxLength - 1))}…` : flat;
}

export function cleanFormulaCloze(answer: string): string {
    let clean = String(answer ?? "").trim();
    if (clean.startsWith("$$") && clean.endsWith("$$") && clean.length > 4) {
        clean = "$" + clean.slice(2, -2).trim() + "$";
    } else if (!clean.startsWith("$")) {
        clean = `$${clean}$`;
    }
    return clean.replace(/\n\s*\n+/g, "\n");
}

function mapStructuredError(error: string): { code: string; message: string } {
    switch (error) {
        case "missing-stem":
            return { code: "missing_stem", message: "Structured exam card requires non-empty content (question stem)" };
        case "choice-options-required":
            return { code: "choice_options_required", message: "single/multiple choice requires 2–10 non-empty options" };
        case "choice-options-too-many":
            return { code: "choice_options_too_many", message: "single/multiple choice supports at most 10 options (A–J)" };
        case "missing-answer":
            return { code: "missing_answer", message: "Structured exam card requires a non-empty answer" };
        case "invalid-judge-answer":
            return { code: "invalid_judge_answer", message: "judge answer must normalize to 对/错 (true/false, 对/错, √/×)" };
        case "invalid-choice-answer":
            return { code: "invalid_choice_answer", message: "choice answer must be option letters A–J" };
        case "single-choice-needs-one-key":
            return { code: "single_choice_needs_one_key", message: "single choice requires exactly one correct option key" };
        case "multiple-choice-needs-two-keys":
            return { code: "multiple_choice_needs_two_keys", message: "multiple choice requires at least two distinct correct option keys" };
        case "answer-key-out-of-range":
            return { code: "answer_key_out_of_range", message: "choice answer key is outside the supplied options" };
        default:
            return { code: error.replace(/-/g, "_") || "invalid_structured_card", message: `Structured exam card rejected: ${error}` };
    }
}

interface GateResult {
    ok: boolean;
    kind?: string;
    code?: string;
    message?: string;
    details?: Record<string, unknown>;
}

function gateBlock(markdown: string, attrs: Record<string, string>, template: string): GateResult {
    const decision = validateCardEntry({ blockID: "mcp-draft", markdown, attrs, exists: true });
    if (!decision.ok) {
        return {
            ok: false,
            code: "invalid_card",
            message: `Card failed the flashcard entry gate (${decision.issue || "invalid"})`,
            details: { issue: decision.issue || "invalid", template },
        };
    }
    return { ok: true, kind: decision.kind };
}

function fail(code: string, message: string, details?: Record<string, unknown>): CardTemplateBuildResult {
    return { ok: false, code, message, ...(details ? { details } : {}) };
}

/**
 * 根据 MCP 参数构建单卡/多卡草稿。`auto` 保留旧行为：`content` 直接作为 Markdown，
 * 经入组门禁校验；其余模板按前端快速制卡同款规则序列化并产出块属性。
 */
export function buildCardTemplateDraft(input: CardTemplateInput): CardTemplateBuildResult {
    const rawTemplate = cleanText(input?.template).toLowerCase();
    const examTypeRaw = cleanText(input?.examType).toLowerCase();
    if (rawTemplate && !(CARD_TEMPLATES as readonly string[]).includes(rawTemplate)) {
        return fail("invalid_arguments", `Unsupported template: ${rawTemplate}. Allowed: ${CARD_TEMPLATES.join(", ")}`);
    }
    if (examTypeRaw && !isStructuredExamType(examTypeRaw)) {
        return fail("invalid_arguments", `Unsupported examType: ${examTypeRaw}. Allowed: single, multiple, judge, fill`);
    }
    if (rawTemplate && rawTemplate !== "choice" && examTypeRaw) {
        return fail("exam_type_template_mismatch", "examType is only valid with template=choice (or omitted template)");
    }
    const template: CardTemplate = examTypeRaw ? "choice" : ((rawTemplate || "auto") as CardTemplate);
    if (template === "choice" && !examTypeRaw) {
        return fail("exam_type_required", "template=choice requires examType (single, multiple, judge, fill)");
    }

    const content = cleanText(input?.content);
    const back = cleanText(input?.back);
    const hint = cleanText(input?.hint);
    const analysis = cleanText(input?.analysis);
    const attrSubtypeRaw = cleanText(input?.attrSubtype).toLowerCase();
    if (!content) return fail("missing_content", "create_card requires non-empty content");

    if (template === "auto") {
        if (back) return fail("invalid_arguments", "back is only supported with an explicit template");
        if (input?.options !== undefined || input?.answerKeys !== undefined || input?.judgeAnswer !== undefined || analysis) {
            return fail("exam_type_required", "examType is required when options/answerKeys/judgeAnswer/analysis are provided");
        }
        const gated = gateBlock(content, {}, "auto");
        if (!gated.ok) return fail(gated.code || "invalid_card", gated.message || "Card failed the flashcard entry gate", gated.details);
        const block: CardDraftBlock = { markdown: content, attrs: {}, preview: compactPreview(content) };
        return { ok: true, draft: { template: "auto", kind: "single", blocks: [block], preview: block.preview } };
    }

    if (template === "qa") {
        if (!back) return fail("missing_answer", "template=qa requires back (answer)");
        const issues = validateQaDraft(content, back);
        if (issues.length > 0) {
            const issue = issues[0];
            const code = issue === "empty-question" ? "empty_question" : issue === "empty-answer" ? "empty_answer" : issue === "reserved-markup" ? "reserved_markup" : "invalid_card";
            return fail(code, `QA draft rejected: ${issue}`, { issue });
        }
        const attrs: Record<string, string> = {
            "custom-riff-title": flattenAttr(content),
            "custom-lv-card-type": "qa",
        };
        const markdown = back;
        const gated = gateBlock(markdown, attrs, "qa");
        if (!gated.ok) return fail(gated.code || "invalid_card", gated.message || "Card failed the flashcard entry gate", gated.details);
        const preview = compactPreview(`${content} → ${back}`);
        return { ok: true, draft: { template: "qa", kind: "single", blocks: [{ markdown, attrs, preview, front: content, back }], preview } };
    }

    if (template === "cloze") {
        const q = content.replace(/\r\n?/g, "\n").replace(/\n\s*\n+/g, "\n");
        const a = back.replace(/\r\n?/g, "\n").replace(/\n\s*\n+/g, "\n");
        let markdown: string;
        if (q.includes("____")) {
            if (!a) return fail("missing_answer", "template=cloze with ____ blanks requires back (answer text)");
            markdown = q.split("____").join(`==${a}==`);
        } else if (q.includes("==")) {
            if (!/(?<!=)==(?!=)/.test(q)) return fail("invalid_card", "Cloze draft has invalid == markup", { issue: "invalid-markup", template: "cloze" });
            markdown = a && !q.includes(a) ? `${q}\n> 💡 ${a}` : q;
        } else {
            return fail("missing_cloze_marker", "template=cloze requires ____ or ==answer== markup in content");
        }
        const gated = gateBlock(markdown, {}, "cloze");
        if (!gated.ok) return fail(gated.code || "invalid_card", gated.message || "Card failed the flashcard entry gate", gated.details);
        const block: CardDraftBlock = { markdown, attrs: {}, preview: compactPreview(markdown), front: content, back };
        return { ok: true, draft: { template: "cloze", kind: "single", blocks: [block], preview: block.preview } };
    }

    if (template === "formula") {
        if (!back) return fail("missing_answer", "template=formula requires back (formula answer)");
        const markdown = `${content.replace(/\n\s*\n+/g, "\n")}\n==${cleanFormulaCloze(back)}==`;
        const gated = gateBlock(markdown, {}, "formula");
        if (!gated.ok) return fail(gated.code || "invalid_card", gated.message || "Card failed the flashcard entry gate", gated.details);
        const block: CardDraftBlock = { markdown, attrs: {}, preview: compactPreview(markdown), front: content, back };
        return { ok: true, draft: { template: "formula", kind: "single", blocks: [block], preview: block.preview } };
    }

    if (template === "superblock") {
        if (!back) return fail("missing_answer", "template=superblock requires back (answer block content)");
        if (/\{\{\{|\}\}\}/.test(content) || /\{\{\{|\}\}\}/.test(back)) {
            return fail("invalid_card", "Superblock template content must not contain {{{ or }}}", { issue: "invalid-superblock", template: "superblock" });
        }
        const shallowQ = content.replace(/\r\n?/g, "\n").replace(/\n\s*\n+/g, "\n").trim();
        const markdown = `{{{col\n${shallowQ}\n\n${back.replace(/\r\n?/g, "\n")}\n}}}`;
        const gated = gateBlock(markdown, {}, "superblock");
        if (!gated.ok) return fail(gated.code || "invalid_card", gated.message || "Card failed the flashcard entry gate", gated.details);
        const block: CardDraftBlock = { markdown, attrs: {}, preview: compactPreview(`${content} → ${back}`), front: content, back };
        return { ok: true, draft: { template: "superblock", kind: "single", blocks: [block], preview: block.preview } };
    }

    if (template === "sequence") {
        if (!back) return fail("missing_answer", "template=sequence requires back (one item per line)");
        const items = back
            .split(/\r?\n/)
            .map((line) => line.trim().replace(/^[-*+]\s+/, "").trim())
            .filter(Boolean);
        if (items.length === 0) return fail("missing_answer", "template=sequence requires at least one non-empty item");
        const markdown = items.map((item) => `* ${item}`).join("\n");
        const attrs: Record<string, string> = {
            "custom-lv-card-type": "sequence",
            "custom-riff-title": flattenAttr(content),
        };
        const gated = gateBlock(markdown, attrs, "sequence");
        if (!gated.ok) return fail(gated.code || "invalid_card", gated.message || "Card failed the flashcard entry gate", gated.details);
        const preview = compactPreview(`${content} → ${items.join(" / ")}`);
        const block: CardDraftBlock = { markdown, attrs, preview, front: content, back: items.join("\n") };
        return { ok: true, draft: { template: "sequence", kind: "single", blocks: [block], preview } };
    }

    if (template === "attr-qa") {
        if (!back) return fail("missing_answer", "template=attr-qa requires back (answer text)");
        const subtypeRaw = attrSubtypeRaw || "recite";
        if (!(ATTR_QA_SUBTYPES as readonly string[]).includes(subtypeRaw)) {
            return fail("invalid_arguments", `Unsupported attrSubtype: ${subtypeRaw}. Allowed: ${ATTR_QA_SUBTYPES.join(", ")}`);
        }
        const subtype = subtypeRaw as AttrQaTemplateSubtype;
        let markdown: string;
        let attrs: Record<string, string>;
        if (subtype === "direct") {
            markdown = content;
            attrs = {
                "custom-lv-answer": flattenAttr(back),
                "custom-lv-card-type": "qa",
                "custom-lv-attr-subtype": "direct",
            };
        } else if (subtype === "dual") {
            markdown = back;
            attrs = {
                "custom-riff-title": flattenAttr(content),
                "custom-lv-answer": flattenAttr(back),
                "custom-lv-card-type": "qa",
                "custom-lv-attr-subtype": "dual",
                "custom-lv-bidi": "true",
            };
        } else {
            markdown = back;
            attrs = {
                "custom-riff-title": flattenAttr(content),
                "custom-lv-card-type": "qa",
                "custom-lv-attr-subtype": "recite",
                ...(hint ? { "custom-lv-hint": flattenAttr(hint) } : {}),
            };
        }
        const gated = gateBlock(markdown, attrs, "attr-qa");
        if (!gated.ok) return fail(gated.code || "invalid_card", gated.message || "Card failed the flashcard entry gate", gated.details);
        const preview = compactPreview(`${content} → ${back}`);
        const block: CardDraftBlock = { markdown, attrs, preview, front: content, back };
        return { ok: true, draft: { template: "attr-qa", kind: "single", blocks: [block], preview } };
    }

    if (template === "choice") {
        if ((examTypeRaw === "judge" || examTypeRaw === "fill") && Array.isArray(input?.options) && input.options.length > 0) {
            return fail("options_not_allowed", "options are only allowed for single/multiple choice exam cards");
        }
        const prepared = prepareStructuredExamCard({
            front: content,
            examType: examTypeRaw,
            options: input?.options,
            answerKeys: input?.answerKeys,
            judgeAnswer: input?.judgeAnswer,
            analysis,
        });
        if (!prepared.structured || !prepared.normalized) {
            const mapped = mapStructuredError(prepared.error || "invalid-structured-card");
            return fail(mapped.code, mapped.message, { examType: examTypeRaw, upstreamError: prepared.error || "invalid-structured-card" });
        }
        const gated = gateBlock(prepared.content, prepared.extraAttrs, "choice");
        if (!gated.ok) return fail(gated.code || "invalid_card", gated.message || "Card failed the flashcard entry gate", gated.details);
        const exType = prepared.normalized.examType;
        const preview = compactPreview(exType === "single" || exType === "multiple"
            ? `${content} [${prepared.normalized.options.map((o, i) => `${String.fromCharCode(65 + i)}.${o}`).join(" / ")}] → ${prepared.normalized.answer}`
            : `${content} → ${prepared.normalized.answer}`);
        const block: CardDraftBlock = {
            markdown: prepared.content,
            attrs: prepared.extraAttrs,
            preview,
            front: content,
            back: prepared.normalized.answer,
        };
        return {
            ok: true,
            draft: {
                template: "choice",
                kind: "single",
                blocks: [block],
                preview,
                examType: exType,
                normalized: prepared.normalized,
            },
        };
    }

    // dual：双向多卡（`A ::: B` / `A\n??\nB`，或 content+back 显式给正反面）
    try {
        const plan = back
            ? planDualCardsFromSides(content, back, "triple-colon")
            : planDualCards(content);
        const isolation = verifyDualCardIsolation(plan);
        if (!isolation.ok) {
            return fail("dual_card_isolation_failed", `Dual card failed isolation check: ${isolation.issues.join("; ")}`, { issues: isolation.issues });
        }
        const blocks: CardDraftBlock[] = plan.cards.map((card, index) => {
            const attrs: Record<string, string> = {
                "custom-lv-dual-card": "true",
                "custom-lv-dual-direction": card.direction,
                "custom-lv-dual-variant": card.variantKey,
            };
            const gated = gateBlock(card.questionMarkdown, attrs, "dual");
            if (!gated.ok) {
                const message = gated.message || "Card failed the flashcard entry gate";
                throw Object.assign(new Error(message), {
                    mcpFailure: {
                        code: gated.code || "invalid_card",
                        message,
                        details: { ...(gated.details || {}), blockIndex: index },
                    },
                });
            }
            return {
                markdown: card.questionMarkdown,
                attrs,
                preview: compactPreview(`${card.front} → ${card.answer}`, 120),
                front: card.front,
                back: card.answer,
            };
        });
        const preview = compactPreview(blocks.map((block) => block.preview).join(" | "));
        return {
            ok: true,
            draft: {
                template: "dual",
                kind: "dual",
                blocks,
                preview,
                ...(plan.warnings.length > 0 ? { warnings: plan.warnings } : {}),
            },
        };
    } catch (error: any) {
        if (error?.mcpFailure) {
            return fail(error.mcpFailure.code, error.mcpFailure.message, error.mcpFailure.details);
        }
        const issues = Array.isArray(error?.issues) ? error.issues : [];
        const message = String(error?.message || "Invalid dual card").replace(/\s+/g, " ").trim().slice(0, 240);
        return fail("invalid_dual_card", `Dual card rejected: ${message}`, issues.length > 0 ? { issues } : undefined);
    }
}
