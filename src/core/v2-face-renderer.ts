/**
 * SiYuan v3.9 Flashcard V2 多类型卡面渲染与解析辅助（纯逻辑，仅在 review chunk 中使用）
 * 覆盖：quick / basic / cloze / ordered / image-occlusion / multi-line / typed-answer / choice / plugin。
 * 绝不把当前考核组之外的答案遮蔽、也不在正面泄题；严格脱离 .protyle-wysiwyg 运行。
 */

import { sanitizeReviewCardDomHtml } from "./card-face";

export interface V2FacePlan {
    sourceType: string;
    frontRefIDs: string[];
    backRefIDs: string[];
    activeGroupID?: string;
    activeOcclusionIDs: string[];
    activeStepID?: string;
    choiceOptionOrder?: string[];
    choiceMode?: "single" | "multiple";
    revealMode?: "all" | "steps";
    frontMode?: "hideAllAnswerOne" | "hideCurrent";
    isMultiBlock: boolean;
}

const SIYUAN_BLOCK_ID_RE = /^\d{14}-[0-9a-z]{7}$/;

export function isSiyuanBlockId(value: unknown): value is string {
    return typeof value === "string" && SIYUAN_BLOCK_ID_RE.test(value.trim());
}

/**
 * 从 V2 接口返回的条目（getSessionQueue / queryCards / getRenderModel）中提取真实思源块 ID；
 * 若条目为无块独立 V2 卡或仅携带 V2 Source UUID，则返回空串 ""（严禁把 sourceID UUID 误当块 ID）。
 */
export function resolveV2BlockID(item: any): string {
    if (!item || typeof item !== "object") return "";
    const candidates: unknown[] = [
        item.sourceBlockID,
        item.primaryRefID,
        item.source?.primaryRefID,
        item.blockID,
        item.card?.blockID,
    ];
    for (const c of candidates) {
        if (typeof c === "string" && c.trim()) return c.trim();
    }
    if (Array.isArray(item.references)) {
        for (const ref of item.references) {
            if (ref && typeof ref.entityID === "string" && ref.entityID.trim() && (!ref.entityType || ref.entityType === "block")) {
                return ref.entityID.trim();
            }
        }
    }
    return "";
}

function escapeV2Html(raw: string): string {
    return raw
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}

function pickV2FieldText(val: unknown): string {
    if (typeof val === "string") return val.trim();
    if (val && typeof val === "object") {
        const obj = val as Record<string, unknown>;
        for (const k of ["text", "content", "markdown", "prompt", "question", "answer", "title", "label", "value"]) {
            if (typeof obj[k] === "string" && String(obj[k]).trim()) {
                return String(obj[k]).trim();
            }
        }
    }
    return "";
}

function textToSafeParagraphHtml(text: string): string {
    const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    if (lines.length === 0) return "";
    return `<div class="p">${lines.map(l => `<p>${escapeV2Html(l)}</p>`).join("")}</div>`;
}

/**
 * 为无块独立 V2 卡片（Anki / 插件卡 / 仅存于 V2 表的卡）构造安全正反面 HTML。
 */
export function buildV2FallbackFaceHtml(modelOrCard: any): { frontHtml: string; backHtml: string; hasBack: boolean } | null {
    if (!modelOrCard || typeof modelOrCard !== "object") return null;
    const card = (modelOrCard.card && typeof modelOrCard.card === "object") ? modelOrCard.card : modelOrCard;
    const vd = (card?.variantData && typeof card.variantData === "object")
        ? card.variantData
        : ((modelOrCard.v2VariantData && typeof modelOrCard.v2VariantData === "object") ? modelOrCard.v2VariantData : {});
    const pluginData = (modelOrCard.source?.pluginData && typeof modelOrCard.source.pluginData === "object")
        ? modelOrCard.source.pluginData
        : {};
    const frontSpec = modelOrCard.template?.frontSpec;
    const backSpec = modelOrCard.template?.backSpec;

    const frontText =
        pickV2FieldText(modelOrCard.v2Front) ||
        pickV2FieldText(modelOrCard.front) ||
        pickV2FieldText(card?.front) ||
        pickV2FieldText(vd?.front) ||
        pickV2FieldText(vd?.question) ||
        pickV2FieldText(vd?.prompt) ||
        pickV2FieldText(pluginData?.front) ||
        pickV2FieldText(pluginData?.question) ||
        pickV2FieldText(frontSpec) ||
        pickV2FieldText(modelOrCard.v2SourceTitle) ||
        pickV2FieldText(modelOrCard.sourceTitle) ||
        pickV2FieldText(vd?.text);

    const backText =
        pickV2FieldText(modelOrCard.v2Back) ||
        pickV2FieldText(modelOrCard.back) ||
        pickV2FieldText(card?.back) ||
        pickV2FieldText(vd?.back) ||
        pickV2FieldText(vd?.answer) ||
        pickV2FieldText(pluginData?.back) ||
        pickV2FieldText(pluginData?.answer) ||
        pickV2FieldText(backSpec);

    if (!frontText && !backText) return null;
    const frontHtml = textToSafeParagraphHtml(frontText || backText);
    const backHtml = backText ? textToSafeParagraphHtml(backText) : "";
    return {
        frontHtml,
        backHtml,
        hasBack: Boolean(backHtml),
    };
}

export function buildV2FacePlan(model: any, sessionCard?: any): V2FacePlan {
    const sourceType = String(model?.source?.sourceType ?? "quick").trim() || "quick";
    const refs: Array<{ entityID?: string; role?: string; sort?: number; fieldID?: string }> =
        Array.isArray(model?.references) ? model.references : [];
    const sortedRefs = [...refs].sort((a, b) => Number(a?.sort ?? 0) - Number(b?.sort ?? 0));
    const gen = (model?.source?.generationConfig && typeof model.source.generationConfig === "object")
        ? model.source.generationConfig
        : {};
    const variantData = (model?.card?.variantData && typeof model.card.variantData === "object")
        ? model.card.variantData
        : {};
    const variantKey = String(model?.card?.variantKey ?? "");

    const frontRefIDs: string[] = [];
    const backRefIDs: string[] = [];

    if (sourceType === "qa" || sourceType === "basic") {
        const reversed = variantKey === "reverse" || variantData.direction === "backward";
        for (const r of sortedRefs) {
            const id = String(r?.entityID ?? "").trim();
            if (!id) continue;
            const role = String(r?.role ?? "").toLowerCase();
            const isBack = role === "answer" || role === "back";
            if (reversed ? isBack : !isBack) frontRefIDs.push(id);
            else backRefIDs.push(id);
        }
        if (frontRefIDs.length === 0 && sortedRefs[0]?.entityID) {
            frontRefIDs.push(String(sortedRefs[0].entityID));
        }
    } else if (sourceType === "choice" || sourceType === "choiceSingle" || sourceType === "choiceMultiple") {
        for (const r of sortedRefs) {
            const id = String(r?.entityID ?? "").trim();
            if (!id) continue;
            const role = String(r?.role ?? "").toLowerCase();
            if (role === "option" || role === "distractor") backRefIDs.push(id);
            else frontRefIDs.push(id);
        }
    } else if (sourceType === "multi-line" || sourceType === "multiLineAll" || sourceType === "multiLineSteps") {
        for (const r of sortedRefs) {
            const id = String(r?.entityID ?? "").trim();
            if (!id) continue;
            const role = String(r?.role ?? "").toLowerCase();
            if (role === "answer" || role === "line" || role === "back") backRefIDs.push(id);
            else frontRefIDs.push(id);
        }
    } else {
        for (const r of sortedRefs) {
            const id = String(r?.entityID ?? "").trim();
            if (id) frontRefIDs.push(id);
        }
    }

    const activeGroupID = typeof variantData.groupID === "string" ? variantData.groupID : undefined;
    const activeStepID = typeof variantData.stepID === "string" ? variantData.stepID : undefined;
    const activeOcclusionIDs: string[] = [];

    if (Array.isArray(gen.occlusions) && activeGroupID) {
        for (const occ of gen.occlusions) {
            if (occ?.id && Array.isArray(occ.groupIDs) && occ.groupIDs.includes(activeGroupID)) {
                activeOcclusionIDs.push(String(occ.id));
            }
        }
    }
    if (Array.isArray(gen.steps) && activeStepID) {
        for (const step of gen.steps) {
            if (step?.id === activeStepID && Array.isArray(step.occlusionIDs)) {
                for (const oid of step.occlusionIDs) activeOcclusionIDs.push(String(oid));
            }
        }
    }
    if (typeof variantData.occlusionID === "string" && !activeOcclusionIDs.includes(variantData.occlusionID)) {
        activeOcclusionIDs.push(variantData.occlusionID);
    }

    const choiceOptionOrder = Array.isArray(sessionCard?.optionOrder)
        ? sessionCard.optionOrder.map(String)
        : undefined;

    return {
        sourceType,
        frontRefIDs,
        backRefIDs,
        activeGroupID,
        activeOcclusionIDs,
        activeStepID,
        choiceOptionOrder,
        choiceMode: gen.mode === "multiple" || sourceType === "choiceMultiple" ? "multiple" : (sourceType.startsWith("choice") ? "single" : undefined),
        revealMode: gen.revealMode === "steps" || sourceType === "multiLineSteps" ? "steps" : (sourceType.startsWith("multi") ? "all" : undefined),
        frontMode: gen.frontMode === "hideCurrent" ? "hideCurrent" : (sourceType.includes("occlusion") ? "hideAllAnswerOne" : undefined),
        isMultiBlock: sortedRefs.length > 1 || backRefIDs.length > 0,
    };
}

/**
 * 分组挖空卡 DOM 字符串脱敏：仅遮蔽 `activeOcclusionIDs` 命中的 `data-occlusion-id` 元素，
 * 保留其他分组的明文作为复习上下文。
 */
export function applyV2ClozeMaskToHtml(html: string, activeOcclusionIDs: string[], reveal = false): string {
    const raw = String(html ?? "");
    if (!raw || activeOcclusionIDs.length === 0) return raw;
    const activeSet = new Set(activeOcclusionIDs);
    return raw.replace(
        /(<[^>]*data-occlusion-id=["']([^"']+)["'][^>]*>)([\s\S]*?)(<\/[a-z0-9-]+>)/gi,
        (full, openTag, occId, inner, closeTag) => {
            if (!activeSet.has(occId)) {
                return full; // 其他分组明文透出作上下文
            }
            if (reveal) {
                return `${openTag}<span class="lv-v2-cloze-revealed">${inner}</span>${closeTag}`;
            }
            return `${openTag}<span class="lv-v2-cloze-blank" aria-label="挖空遮蔽">[…]</span>${closeTag}`;
        },
    );
}

/** Preserve paragraph layout; a stale V2 group falls back to native cloze marks. */
export function buildV2SuperblockClozeFaces(html: string, activeOcclusionIDs: string[]) {
    if (!activeOcclusionIDs.length || typeof document === "undefined") return null;
    const template = document.createElement("template");
    template.innerHTML = html;
    const root = template.content.querySelector("[data-type='NodeSuperBlock'], .sb");
    if (!root) return null;
    const active = new Set(activeOcclusionIDs);
    const selector = "[data-occlusion-id]";
    const decorations = ".protyle-attr, .protyle-action, .protyle-gutters, .lv-card-badge-pill";
    const targets = Array.from(root.querySelectorAll(selector)).filter(el =>
        !el.closest(decorations) && active.has(el.getAttribute("data-occlusion-id") ?? ""));
    if (!targets.length) return null;
    targets.forEach(el => el.classList.add("lv-v2-cloze-revealed"));
    const answerHtml = template.innerHTML;
    targets.forEach((el, index) => {
        if (!root.contains(el)) return; // An enclosing occlusion already hid this target.
        const slot = document.createElement("span");
        slot.setAttribute("data-type", "mark");
        slot.setAttribute("data-cloze-idx", String(index + 1));
        const isMedia = el.matches("img, svg, canvas, audio, video, [data-type='inline-math'], [data-type='math'], .katex");
        const isBlock = el.hasAttribute("data-node-id") && !isMedia;
        const richHtml = isBlock || el.matches("mark, span[data-type='mark']") ? el.innerHTML : el.outerHTML;
        const answer = (el.textContent ?? "").trim() || el.getAttribute("data-content")?.trim() || el.getAttribute("alt")?.trim() || "";
        slot.setAttribute("data-real-answer", answer);
        if (richHtml.includes("<")) {
            const safeHtml = sanitizeReviewCardDomHtml(richHtml);
            if (safeHtml) slot.setAttribute("data-real-html", safeHtml);
        }
        slot.setAttribute("aria-hidden", "true");
        slot.className = "lv-v2-cloze-blank";
        slot.textContent = "[…]";
        el.classList.remove("lv-v2-cloze-revealed");
        // Preserve actual block nodes, but remove inline targets themselves (e.g. an image with src).
        if (isBlock) el.replaceChildren(slot);
        else el.replaceWith(slot);
    });
    return { frontHtml: template.innerHTML, answerHtml };
}
