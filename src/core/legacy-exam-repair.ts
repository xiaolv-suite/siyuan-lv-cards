/**
 * 旧版考试联动卡修复（纯逻辑，无 DOM / 无 IO 依赖，便于夹具测试）。
 *
 * 背景：2026-11 旧版「考试 → 闪卡」联动只生成 `==见题目解析==` 普通问答卡，
 * 没有 custom-exam-type / custom-exam-answer / custom-exam-analysis 属性，
 * 导致判断/单选/多选退化成自由回忆。本模块提供：
 *   扫描候选 → 生成可预览计划（预览前不写任何数据） → 备份 → 确认应用 → 幂等/可回滚。
 * 真正的写入由宿主（src/bootstrap/legacy-exam-repair-host.ts）注入 deps 后执行。
 */

export type LegacyExamType = "single" | "multiple" | "judge" | "fill";

export interface ExamQuestionSource {
    qid: string;
    blockId?: string;
    examType: LegacyExamType;
    stem: string;
    options: string[];
    answer: string;
    analysis?: string;
}

export interface FlashcardCandidate {
    blockId: string;
    markdown: string;
    attrs: Record<string, string>;
}

export type LegacyRepairStatus = "repairable" | "unmatched" | "already-ok";

export interface LegacyRepairPlanItem {
    blockId: string;
    status: LegacyRepairStatus;
    matchBy: "qid" | "stem" | null;
    qid?: string;
    beforeMarkdown: string;
    beforeAttrs: Record<string, string>;
    afterMarkdown?: string;
    afterAttrs?: Record<string, string>;
    reason?: string;
}

export interface LegacyRepairSummary {
    repairable: number;
    unmatched: number;
    alreadyOk: number;
}

export interface LegacyRepairPlan {
    schema: 1;
    generatedAt: number;
    items: LegacyRepairPlanItem[];
    summary: LegacyRepairSummary;
}

export interface LegacyRepairBackupEntry {
    blockId: string;
    beforeMarkdown: string;
    beforeAttrs: Record<string, string>;
    afterMarkdown?: string;
    afterAttrs?: Record<string, string>;
}

export interface LegacyRepairBackup {
    schema: 1;
    createdAt: number;
    entries: LegacyRepairBackupEntry[];
}

/** 错题自动联动的独立卡面：题干+选项 / 答案（缺失时用解析），都没有则拒绝生成废卡。 */
export function buildWrongQuestionFallbackCardMarkdown(payload: any): string | null {
    const question = String(payload?.question || payload?.title || payload?.stem || "").trim();
    if (!question) return null;
    const options = Array.isArray(payload?.options)
        ? payload.options.map((option: any) => String(option ?? "").trim()).filter(Boolean)
        : [];
    const optionsText = options.length
        ? "\n" + options.map((option: string, index: number) => `${String.fromCharCode(65 + index)}. ${option}`).join("\n")
        : "";
    const answer = String(payload?.answer || payload?.standardAnswer || "").trim();
    const analysis = String(payload?.analysis || payload?.explanation || payload?.memo || "").trim();
    const back = answer || analysis;
    if (!back) return null;
    const structured = /^(single|multiple|judge|fill)$/.test(String(payload?.examType || payload?.type || "").trim().toLowerCase());
    // 保留选项换行（单行选项列表仍是同一段块），避免 A/B/C/D 与题干粘连导致解析漏项。
    const cleanQ = (question + optionsText).replace(/==/g, "").replace(/[ \t]*\r?\n[ \t]*/g, "\n").replace(/\n{2,}/g, "\n").trim();
    const cleanA = back.replace(/==/g, "").replace(/\s*\n+\s*/g, " ").trim();
    if (!cleanQ || !cleanA) return null;
    // 结构化考试卡由 custom-exam-* 属性判分；题干/选项里保留 ==答案== 会在翻面前泄题或污染解析。
    return structured ? cleanQ : `${cleanQ} ==${cleanA}==`;
}

export const LEGACY_REPAIR_ATTR_KEYS = [
    "custom-exam-type",
    "custom-exam-answer",
    "custom-exam-analysis",
    "custom-exam-qid",
    "custom-exam-card-qid",
    "custom-exam-legacy-repaired",
] as const;

export interface LegacyRepairDeps {
    getBlock(blockId: string): Promise<{ markdown: string; attrs: Record<string, string> } | null>;
    updateMarkdown(blockId: string, markdown: string): Promise<void>;
    setAttrs(blockId: string, attrs: Record<string, string | null>): Promise<void>;
    saveBackup(backup: LegacyRepairBackup): Promise<void>;
}

function decodeEntities(text: string): string {
    return text
        .replace(/&nbsp;/gi, " ")
        .replace(/&amp;/gi, "&")
        .replace(/&lt;/gi, "<")
        .replace(/&gt;/gi, ">")
        .replace(/&quot;/gi, "\"")
        .replace(/&#39;/gi, "'");
}

function htmlToPlain(text: string): string {
    return decodeEntities(
        String(text ?? "")
            .replace(/<br\s*\/?>/gi, "\n")
            .replace(/<\/(?:p|div|li|h[1-6])>/gi, "\n")
            .replace(/<[^>]+>/g, " "),
    );
}

function normalizeMarkdown(markdown: string): string {
    return String(markdown ?? "").replace(/\r\n?/g, "\n").replace(/[ \t]+$/gm, "").trim();
}

/** 把题面/选项文本归一成用于题干匹配的指纹（去标记、去选项、去空白与标点）。 */
export function normalizeStemKey(raw: string): string {
    let plain = htmlToPlain(String(raw ?? ""))
        .replace(/==[^=\r\n]{0,200}?==/g, " ");
    // 旧卡单行压平后题干与 A. 选项同行：在第一个 A 选项标记处截断
    const optionA = plain.match(/(?:^|[\s,，;；：:。？！?!])[\(（\[【]?\s*A\s*[\)）\]】]?[\.\、\:\：\)）]\s*/);
    if (optionA && typeof optionA.index === "number") {
        plain = plain.slice(0, optionA.index);
    }
    const lines = plain
        .replace(/\r\n?/g, "\n")
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean);
    const kept: string[] = [];
    for (const line of lines) {
        if (/^(?:[-*+•·●]\s*)?[\(（\[【]?[A-Za-z][\)）\]】]?[\.\、\:\：\)）]\s+\S/.test(line) && kept.length > 0) {
            break;
        }
        kept.push(line);
    }
    return kept.join(" ")
        .toLowerCase()
        .replace(/[\s\u3000,，。．.、;；:：!！?？"'“”‘’（）()\[\]【】《》<>—\-_/\\|`~*#>]/g, "");
}

/** 旧版考试联动卡判定：无结构化题型属性，且带旧占位答案或带考试题号但已退化为普通问答。 */
export function isLegacyExamCard(attrs: Record<string, string> | null | undefined, text: string): boolean {
    const type = String(attrs?.["custom-exam-type"] || attrs?.["exam-type"] || "").trim();
    if (type) return false;
    const qid = String(attrs?.["custom-exam-card-qid"] || attrs?.["custom-exam-qid"] || attrs?.["custom-exam-id"] || "").trim();
    const content = htmlToPlain(String(text ?? ""));
    if (/见题目解析/.test(content)) return true;
    if (!qid) return false;
    return /(?:^|[\s,，;；：:。？！?!])[\(（\[【]?[A-D][\)）\]】]?[\.\、\:\：\)）]\s+\S/.test(content)
        || /【(?:判断|单选|多选|填空)/.test(content);
}

/** 从考试题块（markdown + custom-exam-* 属性）解析结构化题目。 */
export function parseExamQuestionBlock(input: {
    blockId?: string;
    markdown: string;
    attrs: Record<string, string>;
}): ExamQuestionSource | null {
    const attrs = input?.attrs ?? {};
    const qid = String(attrs["custom-exam-id"] || attrs["exam-id"] || "").trim();
    const examType = String(attrs["custom-exam-type"] || attrs["exam-type"] || "").trim().toLowerCase();
    if (!qid || !["single", "multiple", "judge", "fill"].includes(examType)) return null;

    const lines = String(input?.markdown ?? "").replace(/\r\n?/g, "\n").split("\n");
    const stemLines: string[] = [];
    const options: string[] = [];
    const parsedAnalysis: string[] = [];
    let inAnalysis = false;
    let inOptions = false;
    for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) continue;
        if (/^\{\{\{/.test(line) || /^\}\}\}\s*$/.test(line) || /^\{:.*\}\s*$/.test(line)) continue;
        if (line.startsWith(">")) {
            inAnalysis = true;
            parsedAnalysis.push(line.replace(/^>\s?/, ""));
            continue;
        }
        const optMatch = line.match(/^(?:[-*+•]\s*)?([A-Ja-j])[\.\、\:\：\)）]\s+(.+)$/);
        if (optMatch && !inAnalysis) {
            inOptions = true;
            options.push(optMatch[2].trim());
            continue;
        }
        if (inAnalysis) {
            parsedAnalysis.push(line);
            continue;
        }
        if (!inOptions) stemLines.push(line);
    }

    const answer = String(attrs["custom-exam-answer"] || attrs["exam-answer"] || "").trim();
    const analysis = String(attrs["custom-exam-analysis"] || attrs["exam-analysis"] || parsedAnalysis.join(" ")).trim();
    const stem = stemLines.join(" ").replace(/\s+/g, " ").trim();
    if (!stem) return null;
    return {
        qid,
        blockId: input.blockId,
        examType: examType as LegacyExamType,
        stem,
        options,
        answer,
        analysis,
    };
}

function normalizeJudgeAnswerText(raw: string): string {
    const low = String(raw ?? "").trim().toLowerCase();
    if (["对", "正确", "t", "true", "√", "是", "y", "yes", "1"].includes(low)) return "对";
    if (["错", "错误", "f", "false", "×", "x", "否", "n", "no", "0"].includes(low)) return "错";
    return String(raw ?? "").trim();
}

function normalizeChoiceAnswer(raw: string): string {
    const text = String(raw ?? "").trim();
    return text.toUpperCase().replace(/[^A-J]/g, "") || text;
}

/** 修复后的卡片正文：选择题为「题干 + 换行选项列表」；判断/填空只保留题干（答案放属性）。 */
export function buildRepairedCardMarkdown(source: ExamQuestionSource): string {
    const stem = String(source.stem ?? "").replace(/==/g, "").trim();
    if (source.examType === "single" || source.examType === "multiple") {
        const optionLines = source.options
            .map((option, index) => `${String.fromCharCode(65 + index)}. ${String(option ?? "").trim()}`)
            .filter((line) => line.length > 3)
            .join("\n");
        return optionLines ? `${stem}\n${optionLines}` : stem;
    }
    return stem;
}

/** 修复后的完整属性集合（保留原有属性，覆盖 custom-exam-* 并打上修复标记）。 */
export function buildRepairedCardAttrs(
    source: ExamQuestionSource,
    existing: Record<string, string>,
    qidHint?: string,
): Record<string, string> {
    const answer = source.examType === "judge"
        ? normalizeJudgeAnswerText(source.answer)
        : source.examType === "fill"
            ? String(source.answer ?? "").trim()
            : normalizeChoiceAnswer(source.answer);
    const attrs: Record<string, string> = { ...(existing ?? {}) };
    attrs["custom-exam-type"] = source.examType;
    attrs["custom-exam-answer"] = answer;
    attrs["custom-exam-analysis"] = String(source.analysis ?? "").trim();
    const qid = String(qidHint || source.qid || "").trim();
    if (qid) {
        attrs["custom-exam-qid"] = qid;
        attrs["custom-exam-card-qid"] = qid;
    }
    attrs["custom-exam-legacy-repaired"] = "1";
    return attrs;
}

function sameRepairAttrs(a: Record<string, string>, b: Record<string, string>): boolean {
    return LEGACY_REPAIR_ATTR_KEYS.every((key) => String(a?.[key] ?? "") === String(b?.[key] ?? ""));
}

function isAlreadyRepairedState(
    markdown: string,
    attrs: Record<string, string>,
    afterMarkdown: string,
    afterAttrs: Record<string, string>,
): boolean {
    return normalizeMarkdown(markdown) === normalizeMarkdown(afterMarkdown)
        && sameRepairAttrs(attrs, afterAttrs);
}

/** 根据卡片候选与考试题源生成修复计划；纯只读，不修改任何数据。 */
export function buildLegacyExamRepairPlan(
    candidates: readonly FlashcardCandidate[],
    sources: readonly ExamQuestionSource[],
    now = Date.now(),
): LegacyRepairPlan {
    const byQid = new Map<string, ExamQuestionSource>();
    const byStem = new Map<string, ExamQuestionSource>();
    for (const source of sources) {
        if (source.qid) byQid.set(source.qid, source);
        const key = normalizeStemKey(source.stem);
        if (key && !byStem.has(key)) byStem.set(key, source);
    }
    const items: LegacyRepairPlanItem[] = [];
    const seenBlocks = new Set<string>();
    for (const candidate of candidates) {
        if (!candidate?.blockId || seenBlocks.has(candidate.blockId)) continue;
        seenBlocks.add(candidate.blockId);
        const attrs = { ...(candidate.attrs ?? {}) };
        const markdown = String(candidate.markdown ?? "");
        if (!isLegacyExamCard(attrs, markdown)) continue;
        const qid = String(attrs["custom-exam-card-qid"] || attrs["custom-exam-qid"] || "").trim();
        let source: ExamQuestionSource | undefined = qid ? byQid.get(qid) : undefined;
        let matchBy: "qid" | "stem" | null = source ? "qid" : null;
        if (!source) {
            const key = normalizeStemKey(markdown);
            source = key ? byStem.get(key) : undefined;
            if (source) matchBy = "stem";
        }
        if (!source) {
            items.push({
                blockId: candidate.blockId,
                status: "unmatched",
                matchBy: null,
                qid: qid || undefined,
                beforeMarkdown: markdown,
                beforeAttrs: attrs,
                reason: "未在考试题库中找到同题号或同题干的题目，保留为旧版降级卡",
            });
            continue;
        }
        const afterMarkdown = buildRepairedCardMarkdown(source);
        const afterAttrs = buildRepairedCardAttrs(source, attrs, qid);
        if (!afterMarkdown || !afterAttrs["custom-exam-answer"]) {
            items.push({
                blockId: candidate.blockId,
                status: "unmatched",
                matchBy,
                qid: source.qid,
                beforeMarkdown: markdown,
                beforeAttrs: attrs,
                reason: "考试题源缺少可用的题干或答案，未生成修复方案",
            });
            continue;
        }
        const already = isAlreadyRepairedState(markdown, attrs, afterMarkdown, afterAttrs);
        items.push({
            blockId: candidate.blockId,
            status: already ? "already-ok" : "repairable",
            matchBy,
            qid: source.qid,
            beforeMarkdown: markdown,
            beforeAttrs: attrs,
            afterMarkdown,
            afterAttrs,
            reason: already ? "已是修复后状态" : undefined,
        });
    }
    return {
        schema: 1,
        generatedAt: now,
        items,
        summary: {
            repairable: items.filter((item) => item.status === "repairable").length,
            unmatched: items.filter((item) => item.status === "unmatched").length,
            alreadyOk: items.filter((item) => item.status === "already-ok").length,
        },
    };
}

export interface LegacyRepairApplyResult {
    appliedBlockIds: string[];
    skippedBlockIds: string[];
    conflicts: { blockId: string; reason: string }[];
    failed: { blockId: string; message: string }[];
    backup: LegacyRepairBackup | null;
}

function buildAttrsPatch(current: Record<string, string>, desired: Record<string, string>): Record<string, string> {
    const patch: Record<string, string> = {};
    for (const key of LEGACY_REPAIR_ATTR_KEYS) {
        const nextValue = desired[key];
        if (typeof nextValue !== "string") continue;
        if (String(current?.[key] ?? "") !== nextValue) patch[key] = nextValue;
    }
    return patch;
}

/** 显式确认应用计划：先保存备份，再逐卡校验「仍等于预览前快照」后写入；单卡失败不中断其它卡。 */
export async function applyLegacyExamRepair(
    plan: LegacyRepairPlan,
    deps: LegacyRepairDeps,
    now = Date.now(),
): Promise<LegacyRepairApplyResult> {
    const targets = (plan?.items ?? []).filter(
        (item) => item.status === "repairable" && typeof item.afterMarkdown === "string" && item.afterAttrs,
    );
    const result: LegacyRepairApplyResult = {
        appliedBlockIds: [],
        skippedBlockIds: [],
        conflicts: [],
        failed: [],
        backup: null,
    };
    if (targets.length === 0) return result;

    // 先逐卡校验当前状态：已修复→幂等跳过；预览后被改→阻断；只有真正要写的卡才进备份。
    const ready: { item: LegacyRepairPlanItem; current: { markdown: string; attrs: Record<string, string> } }[] = [];
    for (const item of targets) {
        try {
            const current = await deps.getBlock(item.blockId);
            if (!current) {
                result.skippedBlockIds.push(item.blockId);
                continue;
            }
            if (isAlreadyRepairedState(current.markdown, current.attrs, item.afterMarkdown!, item.afterAttrs!)) {
                result.skippedBlockIds.push(item.blockId);
                continue;
            }
            const stillBefore = normalizeMarkdown(current.markdown) === normalizeMarkdown(item.beforeMarkdown)
                && sameRepairAttrs(current.attrs, item.beforeAttrs);
            if (!stillBefore) {
                result.conflicts.push({ blockId: item.blockId, reason: "卡片在预览后已被修改，未覆盖" });
                continue;
            }
            ready.push({ item, current });
        } catch (error) {
            result.failed.push({
                blockId: item.blockId,
                message: error instanceof Error ? error.message : String(error),
            });
        }
    }
    if (ready.length === 0) return result;

    const backup: LegacyRepairBackup = {
        schema: 1,
        createdAt: now,
        entries: ready.map(({ item }) => ({
            blockId: item.blockId,
            beforeMarkdown: item.beforeMarkdown,
            beforeAttrs: { ...item.beforeAttrs },
            afterMarkdown: item.afterMarkdown,
            afterAttrs: { ...item.afterAttrs },
        })),
    };
    // 先落备份；备份失败直接抛出，绝不开始写入
    await deps.saveBackup(backup);
    result.backup = backup;

    for (const { item, current } of ready) {
        try {
            if (normalizeMarkdown(current.markdown) !== normalizeMarkdown(item.afterMarkdown!)) {
                await deps.updateMarkdown(item.blockId, item.afterMarkdown!);
            }
            const patch = buildAttrsPatch(current.attrs, item.afterAttrs!);
            if (Object.keys(patch).length > 0) {
                await deps.setAttrs(item.blockId, patch);
            }
            result.appliedBlockIds.push(item.blockId);
        } catch (error) {
            result.failed.push({
                blockId: item.blockId,
                message: error instanceof Error ? error.message : String(error),
            });
        }
    }
    return result;
}

export interface LegacyRepairRollbackResult {
    restoredBlockIds: string[];
    skippedBlockIds: string[];
    conflicts: { blockId: string; reason: string }[];
    failed: { blockId: string; message: string }[];
}

/** 按备份回滚上次修复；若卡片在修复后又被编辑则跳过并标记冲突。 */
export async function rollbackLegacyExamRepair(
    backup: LegacyRepairBackup | null | undefined,
    deps: LegacyRepairDeps,
): Promise<LegacyRepairRollbackResult> {
    const result: LegacyRepairRollbackResult = {
        restoredBlockIds: [],
        skippedBlockIds: [],
        conflicts: [],
        failed: [],
    };
    const entries = Array.isArray(backup?.entries) ? backup!.entries : [];
    for (const entry of entries) {
        try {
            const current = await deps.getBlock(entry.blockId);
            if (!current) {
                result.skippedBlockIds.push(entry.blockId);
                continue;
            }
            if (entry.afterMarkdown && entry.afterAttrs) {
                if (!isAlreadyRepairedState(current.markdown, current.attrs, entry.afterMarkdown, entry.afterAttrs)) {
                    result.conflicts.push({ blockId: entry.blockId, reason: "卡片在修复后发生后续编辑，未回滚以保护新内容" });
                    continue;
                }
            }
            if (normalizeMarkdown(current.markdown) !== normalizeMarkdown(entry.beforeMarkdown)) {
                await deps.updateMarkdown(entry.blockId, entry.beforeMarkdown);
            }
            const restore: Record<string, string | null> = {};
            for (const key of LEGACY_REPAIR_ATTR_KEYS) {
                const had = Object.prototype.hasOwnProperty.call(entry.beforeAttrs ?? {}, key);
                const currentValue = String(current.attrs?.[key] ?? "");
                const beforeValue = had ? String(entry.beforeAttrs[key] ?? "") : "";
                if (currentValue === beforeValue) continue;
                restore[key] = had ? beforeValue : null;
            }
            if (Object.keys(restore).length > 0) {
                await deps.setAttrs(entry.blockId, restore);
            }
            result.restoredBlockIds.push(entry.blockId);
        } catch (error) {
            result.failed.push({
                blockId: entry.blockId,
                message: error instanceof Error ? error.message : String(error),
            });
        }
    }
    return result;
}

/** 把 blocks.ial 里的属性解析出来（host 读取 blocks.ial 时用）。 */
export function parseBlockIalAttrs(ial: string): Record<string, string> {
    const attrs: Record<string, string> = {};
    const re = /([A-Za-z0-9_-]+)="([^"]*)"/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(String(ial ?? ""))) !== null) {
        attrs[m[1]] = decodeEntities(m[2].replace(/\\n/g, "\n").replace(/\\"/g, "\""));
    }
    return attrs;
}
