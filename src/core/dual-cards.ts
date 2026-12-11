/**
 * WO-12 ① 原生双向双卡：`:::` / `??` 一次制卡生成正反两张（纯逻辑 + 注入 IO）。
 *
 * 为什么不是「一个卡源 direction:"bidirectional"」：思源原生双向只在同一条块内容上生成
 * 正/反两张卡，正反看到的是**同一份文字**；而 `A ::: B` 要求正向「A→B」、反向「B→A」，
 * 两份卡面内容互为镜像、互不串答案，只能各落一个派生块 + 各建一个原生 cloze 卡源：
 *
 *   forward: `<A>` \n `==<B>==`   （正面只有 A，背面 B 揭晓）
 *   reverse: `<B>` \n `==<A>==`   （正面只有 B，背面 A 揭晓）
 *
 * 两张卡各自有独立 `sourceID` / `cardID`，因此 3.9 内核按卡独立排期（互不牵连、不会
 * 「背了正向就顺带把反向也算会了」）。派生块只写进插件自有文档，绝不改用户原文。
 *
 * 硬约束（单测逐条覆盖）：
 *  - 解析严格：`:::` 只认单行且仅一处；`??` 只认独占一行的分隔行；代码块/行内代码里的
 *    `a ? b : c`、`std::vector`、`??` 一律不当双向卡；
 *  - 互不串答案：正向卡正面不得出现 B、反向卡正面不得出现 A（`verifyDualCardIsolation` 硬门禁）；
 *  - 排期独立：两张卡的卡源 ID 由「派生块 ID + 方向」确定性派生，重跑不漂移；
 *  - 取消/失败 0 残留：先删卡源再删块，退回调用方错误。
 */

const DUAL_FORMAT_KEYS = ["lv-dual:forward", "lv-dual:reverse"] as const;

export type DualCardDirection = "forward" | "reverse";

export interface ParsedDualCard {
    format: "triple-colon" | "double-question";
    /** 分隔符左侧（正向卡正面） */
    front: string;
    /** 分隔符右侧（正向卡背面） */
    back: string;
}

export interface DualCardSpec {
    direction: DualCardDirection;
    variantKey: typeof DUAL_FORMAT_KEYS[number];
    /** 本条卡正面内容（未遮蔽） */
    front: string;
    /** 本条卡背面答案明文（用于防泄题自检） */
    answer: string;
    /** 派生块 Markdown：正面 + `==答案==`（原生 cloze 卡源据此遮蔽/揭晓） */
    questionMarkdown: string;
}

export interface DualCardPlan {
    format: ParsedDualCard["format"];
    parsed: ParsedDualCard;
    cards: [DualCardSpec, DualCardSpec];
    warnings: string[];
}

export class DualCardError extends Error {
    public readonly issues: string[];

    constructor(message: string, issues: string[] = []) {
        super(issues.length > 0 ? `${message}: ${issues.join("；")}` : message);
        this.name = "DualCardError";
        this.issues = issues;
    }
}

/** 抹掉围栏/行内代码（等长空格），避免把代码里的 `:::`、`??`、三元运算符当分隔符 */
function blankCode(markdown: string): string {
    let out = String(markdown ?? "");
    out = out.replace(/```[\s\S]*?(?:```|$)/g, (m) => m.replace(/[^\n]/g, " "));
    out = out.replace(/~~~[\s\S]*?(?:~~~|$)/g, (m) => m.replace(/[^\n]/g, " "));
    out = out.replace(/`[^`\n]*`/g, (m) => " ".repeat(m.length));
    return out;
}

/**
 * 解析 `:::` / `??` 双向语法。`::` 单向、`?` 单向都不在这里处理（各走既有路径）。
 * 不匹配、歧义、任一侧为空 → null。
 */
export function parseDualCardMarkdown(markdown: string): ParsedDualCard | null {
    const raw = String(markdown ?? "").trim();
    if (!raw) return null;
    const scan = blankCode(raw);
    if (scan.trim() !== raw.trim()) {
        // 代码块里的内容不参与双向解析（仅当代码外还有正文时继续）
        if (!scan.trim()) return null;
    }
    const lines = scan.split(/\r?\n/);

    // 1. 单行 `A ::: B`：整段只有一处 `:::`，且两侧都有内容
    const triple = lines.filter((line) => line.includes(":::"));
    if (triple.length === 1 && lines.length === 1) {
        const line = scan.trim();
        const idx = line.indexOf(":::");
        if (idx > 0 && line.indexOf(":::", idx + 3) < 0) {
            const front = line.slice(0, idx).trim();
            const back = line.slice(idx + 3).trim();
            if (front && back) return { format: "triple-colon", front, back };
        }
        return null;
    }

    // 2. 多行：独占一行的 `??`（允许前后空行），两侧各自成段
    const sepIndexes = lines.map((line, i) => (line.trim() === "??" ? i : -1)).filter((i) => i >= 0);
    if (sepIndexes.length === 1) {
        const sep = sepIndexes[0];
        const frontRaw = lines.slice(0, sep).join("\n").trim();
        const backRaw = lines.slice(sep + 1).join("\n").trim();
        if (frontRaw && backRaw) return { format: "double-question", front: frontRaw, back: backRaw };
    }
    return null;
}

/** 多行内容 → 逐行包 `==`；单行则整段包一次（`==` 是行内标记，不能横跨换行） */
function maskLines(text: string): string {
    return text
        .split(/\r?\n/)
        .map((line) => (line.trim() ? `==${line}==` : line))
        .join("\n");
}

function buildQuestionMarkdown(front: string, back: string): string {
    const multi = /[\r\n]/.test(front) || /[\r\n]/.test(back);
    if (!multi) return `${front} ==${back}==`;
    return `${front.trim()}\n${maskLines(back.trim())}`;
}

const BLOCK_MARKER_RE = /^\s*(?:[-*+]\s|\d+[.)]\s|#{1,6}\s|>\s|\|\s*:?-{3,}|```|~~~|\$\$)/m;

/** 双向卡只处理行内内容：列表/标题/引述/表格/代码/块级公式会破坏「一块一卡」的卡面对位 */
export function validateDualSides(front: string, back: string): string[] {
    const issues: string[] = [];
    if (/^\s*$/.test(front)) issues.push("正向正面为空");
    if (/^\s*$/.test(back)) issues.push("正向背面为空");
    if (BLOCK_MARKER_RE.test(front)) issues.push("正面含列表/标题/引述/表格/代码块标记：双向卡暂只支持行内内容");
    if (BLOCK_MARKER_RE.test(back)) issues.push("背面含列表/标题/引述/表格/代码块标记：双向卡暂只支持行内内容");
    if (/\$\$/.test(front) || /\$\$/.test(back)) issues.push("双向卡暂不支持块级公式 `$$...$$`（请改用公式挖空）");
    if (front.includes(":::") || back.includes(":::")) issues.push("内容里还有 `:::` 分隔符：请先拆成两条卡");
    return issues;
}

/**
 * 生成「正反两张卡」的计划。正反内容互为镜像，各自独立成块、独立建源。
 */
export function planDualCards(markdown: string): DualCardPlan {
    const parsed = parseDualCardMarkdown(markdown);
    if (!parsed) {
        throw new DualCardError("不是双向卡语法", [
            "支持单行 `正面 ::: 背面`，或 `正面` 独占一行的 `??` `背面` 三行写法",
        ]);
    }
    return planDualCardsFromSides(parsed.front, parsed.back, parsed.format);
}

/**
 * 已分离好的正反面 → 双向卡计划（标记符制卡扫描已把 `:::`/`??` 拆成 front/back，无需再解析）。
 * 校验/镜像口径与 `planDualCards` 完全一致。
 */
export function planDualCardsFromSides(
    frontRaw: string,
    backRaw: string,
    format: ParsedDualCard["format"] = "triple-colon",
): DualCardPlan {
    const frontText = String(frontRaw ?? "");
    const backText = String(backRaw ?? "");
    const issues = validateDualSides(frontText, backText);
    if (issues.length > 0) throw new DualCardError("双向卡内容不合规", issues);
    if (!frontText.trim() || !backText.trim()) {
        throw new DualCardError("双向卡正反面不能为空", ["正面与背面都必须是行内内容"]);
    }
    if (frontText.trim() === backText.trim()) {
        throw new DualCardError("正反面内容相同", ["正反面完全相同会让两张卡互为泄题，请补充区分性内容"]);
    }
    const warnings: string[] = [];
    if (/\n\s*\n/.test(frontText) || /\n\s*\n/.test(backText)) {
        warnings.push("空行已压成单换行，保证一张卡一个块");
    }
    const compact = (text: string) => text.replace(/\n{2,}/g, "\n").trim();
    const front = compact(frontText);
    const back = compact(backText);
    return {
        format,
        parsed: { format, front, back },
        cards: [
            {
                direction: "forward",
                variantKey: DUAL_FORMAT_KEYS[0],
                front,
                answer: back,
                questionMarkdown: buildQuestionMarkdown(front, back),
            },
            {
                direction: "reverse",
                variantKey: DUAL_FORMAT_KEYS[1],
                front: back,
                answer: front,
                questionMarkdown: buildQuestionMarkdown(back, front),
            },
        ],
        warnings,
    };
}

/**
 * 标记符扫描命中 `:::` / `??` 时用：返回「正、反两个派生块 Markdown」。
 * 内容不合规/不适用（列表、标题、块级公式、正反相同）返回 null，调用方退回单卡路径，
 * 绝不因为一条双向块让整次扫描失败。
 */
export function buildDualMarkerBlocks(
    front: string,
    back: string,
    format: ParsedDualCard["format"] = "triple-colon",
): { blocks: string[]; variantKeys: string[]; directions: DualCardDirection[] } | null {
    try {
        const plan = planDualCardsFromSides(front, back, format);
        const verdict = verifyDualCardIsolation(plan);
        if (!verdict.ok) return null;
        // 内部不变式：合法计划一定产出两块非空 Markdown；空了说明上游把某一侧弄丢了，
        // 宁可抛错让调用方回滚，也绝不往文档里写空块（6807 真机出现过「反向块变空段落」）。
        if (plan.cards.some((card) => !String(card.questionMarkdown ?? "").trim())) {
            throw new DualCardError("双向卡派生块为空", ["内部错误：正/反卡面 Markdown 为空，已中止，不会写空块"]);
        }
        return {
            blocks: plan.cards.map((card) => card.questionMarkdown),
            variantKeys: plan.cards.map((card) => card.variantKey),
            directions: plan.cards.map((card) => card.direction),
        };
    } catch {
        return null;
    }
}

function normalize(text: string): string {
    return String(text ?? "")
        .replace(/`+/g, "")
        .replace(/\s+/g, "")
        .toLowerCase();
}

/** 揭晓前的可读文本：抹掉 `==...==` */
function stripMasked(markdown: string): string {
    return String(markdown ?? "").replace(/(?<!=)==((?:[^=]|=(?!=))+?)==(?!=)/g, "［空］");
}

/**
 * 互不串答案硬门禁：正向卡正面不得出现 B、反向卡正面不得出现 A；
 * 两张卡的正面/答案必须互为镜像且彼此不同。
 */
export function verifyDualCardIsolation(plan: DualCardPlan): { ok: boolean; issues: string[] } {
    const issues: string[] = [];
    const [forward, reverse] = plan?.cards ?? [];
    if (!forward || !reverse) {
        return { ok: false, issues: ["双向卡计划缺少正向或反向卡"] };
    }
    if (forward.variantKey === reverse.variantKey) issues.push("正反两张卡用了同一个变体键（会被当成同一张卡）");
    for (const card of [forward, reverse]) {
        const label = card.direction === "forward" ? "正向" : "反向";
        const front = normalize(stripMasked(card.questionMarkdown));
        const answer = normalize(card.answer);
        if (!answer) issues.push(`${label}卡答案为空`);
        if (answer && front.includes(answer)) issues.push(`${label}卡正面出现答案明文（会串答案）`);
        // 答案必须真的落在派生块里（抹掉遮蔽标记后能找回），否则背面会是空的
        const unmasked = normalize(String(card.questionMarkdown ?? "").replace(/==/g, ""));
        if (answer && !unmasked.includes(answer)) {
            issues.push(`${label}卡派生块没有带上答案，背面会是空的`);
        }
    }
    if (normalize(forward.answer) === normalize(reverse.answer)) issues.push("正反两张卡答案相同，未形成镜像");
    if (normalize(forward.front) === normalize(reverse.front)) issues.push("正反两张卡正面相同，未形成镜像");
    if (normalize(forward.questionMarkdown) === normalize(reverse.questionMarkdown)) {
        issues.push("正反派生块内容相同（同一块会被两源共用，排期不独立）");
    }
    return { ok: issues.length === 0, issues };
}

export function assertDualCardIsolation(plan: DualCardPlan): DualCardPlan {
    const verdict = verifyDualCardIsolation(plan);
    if (!verdict.ok) throw new DualCardError("双向双卡会串答案，已中止", verdict.issues);
    return plan;
}

/** 稳定卡源 ID：同一派生块 + 同一方向重复制卡不产生第二个源 */
export function dualCardSourceID(blockID: string, direction: DualCardDirection): string {
    const clean = String(blockID ?? "").replace(/[^A-Za-z0-9._-]/g, "");
    return clean ? `lv-dual-${direction === "forward" ? "f" : "r"}-${clean}` : "";
}

/** UI 一行摘要 */
export function describeDualCardPlan(plan: DualCardPlan): string {
    const kind = plan.format === "triple-colon" ? "`:::` 双向卡" : "`??` 双向卡";
    return `${kind} · 正反 2 张独立排期 · ${plan.cards[0].front}↔${plan.cards[0].answer}`;
}

// ---------------------------------------------------------------------------
// 落库编排（两张独立卡源；取消/失败 0 残留）
// ---------------------------------------------------------------------------

export interface DualCardSourceInput {
    blockID: string;
    direction: DualCardDirection;
    variantKey: string;
    sourceID: string;
    reviewSetIDs: string[];
}

export interface DualCardCommitIO {
    appendBlock: (markdown: string, parentID: string) => Promise<string>;
    /** 建原生 cloze 卡源（一条 static 模板 → 一张卡） */
    createSource: (input: DualCardSourceInput) => Promise<{ sourceID: string; cardIDs: string[] }>;
    setBlockAttrs?: (blockID: string, attrs: Record<string, string>) => Promise<void>;
    removeBlock?: (blockID: string) => Promise<void>;
    removeSource?: (sourceID: string) => Promise<void>;
    enrollCards?: (cardIDs: string[], deckID: string) => Promise<void>;
}

export interface DualCardCommitOptions {
    parentID: string;
    deckID?: string;
    signal?: { aborted: boolean };
}

export interface DualCardCommitResult {
    created: boolean;
    cards: Array<{ direction: DualCardDirection; sourceID: string; cardIDs: string[]; blockID: string }>;
    blockIDs: string[];
    rolledBack: boolean;
    error?: string;
}

export async function commitDualCards(
    io: DualCardCommitIO,
    plan: DualCardPlan,
    options: DualCardCommitOptions,
): Promise<DualCardCommitResult> {
    const blockIDs: string[] = [];
    const sources: string[] = [];
    const cards: DualCardCommitResult["cards"] = [];
    let appended = 0;
    const rollback = async () => {
        for (const sourceID of sources.slice().reverse()) {
            if (io.removeSource) await io.removeSource(sourceID).catch(() => {});
        }
        for (const blockID of blockIDs.slice().reverse()) {
            if (io.removeBlock) await io.removeBlock(blockID).catch(() => {});
        }
    };
    if (options?.signal?.aborted) return { created: false, cards: [], blockIDs: [], rolledBack: false };
    assertDualCardIsolation(plan);
    try {
        const parentID = String(options?.parentID ?? "").trim();
        if (!parentID) throw new DualCardError("缺少落块文档 ID", ["parentID 不能为空"]);
        for (const card of plan.cards) {
            if (options?.signal?.aborted) {
                await rollback();
                return { created: false, cards: [], blockIDs, rolledBack: appended > 0, error: "已取消" };
            }
            const blockID = await io.appendBlock(card.questionMarkdown, parentID);
            if (!blockID) throw new DualCardError("落块失败：内核没有返回块 ID");
            blockIDs.push(blockID);
            appended += 1;
            if (io.setBlockAttrs) {
                await io.setBlockAttrs(blockID, {
                    "custom-lv-dual-card": "true",
                    "custom-lv-dual-direction": card.direction,
                    "custom-lv-dual-variant": card.variantKey,
                }).catch(() => {});
            }
            const sourceID = dualCardSourceID(blockID, card.direction);
            const created = await io.createSource({
                blockID,
                direction: card.direction,
                variantKey: card.variantKey,
                sourceID,
                reviewSetIDs: options?.deckID ? [options.deckID] : [],
            });
            const finalSourceID = String(created?.sourceID ?? sourceID);
            sources.push(finalSourceID);
            const cardIDs = (created?.cardIDs ?? []).map((id) => String(id ?? "")).filter(Boolean);
            if (cardIDs.length === 0) {
                throw new DualCardError(`${card.direction} 卡源没有生成卡片`, ["reconcile 结果为空"]);
            }
            cards.push({ direction: card.direction, sourceID: finalSourceID, cardIDs, blockID });
            if (options?.deckID && io.enrollCards) await io.enrollCards(cardIDs, options.deckID);
        }
        if (options?.signal?.aborted) {
            await rollback();
            return { created: false, cards: [], blockIDs, rolledBack: true, error: "已取消" };
        }
        return { created: true, cards, blockIDs, rolledBack: false };
    } catch (err) {
        await rollback();
        return {
            created: false,
            cards: [],
            blockIDs,
            rolledBack: appended > 0 || sources.length > 0,
            error: err instanceof Error ? err.message : String(err ?? "unknown"),
        };
    }
}
