import { sanitizeLvUserError } from "@/libs/lv-notice-kit";
/**
 * SiYuan 3.9 原生插件卡型（`plugin.registerFlashcardType`）契约 + 小驴三类一等公民卡源。
 *
 * 字段来源（逐条反推 + 6807 隔离实例实测，勿凭 v4 文档假设改字段名）：
 *
 * ① 注入口：3.9 桌面 bundle `main.<hash>.js` 的 Plugin 类
 *    `registerFlashcardType(Ne){return (0,ge.Rb)(this.name,Ne)}`（模块 74717 导出 `Rb`）。
 *    注册表键 `plugin:${namespace}:${registration.typeName}`；namespace 与 typeName 只允许
 *    `[A-Za-z0-9._-]`，重复注册同一键会 throw。
 *
 * ② registration 上真正被内核读取的字段只有五个：`typeName` / `displayName` /
 *    `render` / `create` / `edit`。
 *    - `displayName || typeName`：原生卡型下拉与卡型筛选的展示名；
 *    - `render({sourceType,model,doms,frontElement,backElement})` 返回
 *      `{hasAnswer?, revealController?, answerController?}`。render 抛错或缺失时，原生复习窗
 *      正面回退 `source.pluginData.textFallback`、背面显示「插件卡型不可用 + sourceType」；
 *    - `create({blockIDs,reviewSetIDs})`：原生「高级卡」对话框在模式下拉里选到 `plugin:*`
 *      卡型后直接调用它，卡源与卡片由插件自己落库（内核不再代劳）；
 *    - `edit({sourceType,model,doms})`：插件卡型**唯一**的编辑入口（原生双击行内编辑对插件
 *      卡型不开放，原生草稿预览按钮对插件卡型强制禁用）。
 *    注意：registration 上**没有** templates / dual / static 之类字段。「多条 static 模板」
 *    是 V2 实体 `cardTemplate.generationRule = {mode:"static", variantKey}`；「dual 双模板独立
 *    双排期」= 同一卡源挂两条 static 模板，由 `reconcileSource` 各生成一张卡。
 *
 * ③ 卡源字段（3.9.0 实测）：
 *      cardSource = {
 *        id, schemaID, sourceType: "plugin:<ns>:<type>", primaryRefID,
 *        generationConfig: {...},            // 必填且非空，否则 "card source generation config must be non-null JSON"
 *        pluginNamespace: "<ns>",            // 必须与 sourceType 中段一致
 *        pluginDataVersion: number > 0,
 *        pluginData: { textFallback: "<非空>", ...任意 JSON },
 *        status: "active",
 *      }
 *    内核校验原文：缺 namespace/version/payload →
 *      "card source plugin data requires a namespace, positive version and payload"；
 *      textFallback 缺失或空串 → "plugin card source data requires a text fallback"；
 *      namespace 与 sourceType 不一致 → "plugin card source type does not match its namespace"。
 *
 * ④ 卡片不能走 `mutateEntities`（内核："flashcard entity type [card] must use its dedicated
 *    API"）。建完 schema / 模板 / 卡源 / 引用后必须调 `/api/flashcard/reconcileSource`，内核按
 *    启用的 static 模板各生成一张卡（实测 2 模板 → 2 卡，同源不同排期）。
 *
 * ⑤ `answerController.check()` 必须严格同步：内核用 `(0,B.vm)(()=>check(), onError)` 包裹，
 *    返回 thenable 直接判失败并弹「答案校验失败」。check 内不得 await、不得返回 Promise。
 *    返回值由内核原样塞进 `/api/flashcard/reviewCard` 的 `answerResult`（JSON 可序列化即可）。
 *
 * ⑥ `revealController` 内核只读三样：`revealNext()`、`concealedContent.{texts,blockIDs}`、
 *    `destroy()`。`render()` 返回对象里的 `edit` 内核不读（编辑走 registration.edit）。
 *
 * 本模块保持「纯逻辑可单测」：所有网络动作都经 `FlashcardPluginTransport` 注入，
 * 单测用假 transport 即可覆盖创建路径，不需要真实内核。
 */

/** 小驴插件命名空间（与 plugin.json 的 name 一致，注册表键前缀之一） */
export const LV_PLUGIN_NAMESPACE = "siyuan-lv-cards";
/** 原生插件卡源固定前缀 */
export const PLUGIN_SOURCE_PREFIX = "plugin:";
/** 原生约束①：单张卡源 pluginData ≤ 1 MiB */
export const PLUGIN_DATA_MAX_BYTES = 1024 * 1024;
/** 小驴 pluginData 结构版本（内核只要求 >0，这里固定 1 便于将来迁移） */
export const PLUGIN_DATA_VERSION = 1;
/** 三类小驴独有卡型（顺序即原生下拉展示顺序） */
export const LV_PLUGIN_TYPE_NAMES = ["attr-qa", "exam-quiz", "sequence"] as const;

export type LvPluginTypeName = typeof LV_PLUGIN_TYPE_NAMES[number];

/** 注册对象类型名校验（内核同一正则，见 bundle 74717 `Rb`） */
const PLUGIN_TYPE_NAME_RE = /^[A-Za-z0-9._-]+$/;

// ---------------------------------------------------------------------------
// 原生契约类型（字段名照 bundle 与实测，不做「更合理」的重命名）
// ---------------------------------------------------------------------------

/** 原生复习窗传入的渲染上下文 */
export interface FlashcardPluginRenderContext {
    sourceType: string;
    /** 原生 render model（card/source/template/schema/references），字段随内核演进，仅按下标读取需要项 */
    model: FlashcardPluginRenderModel;
    /** 内核内部 doms（草稿预览时为 null，正式复习时为内部结构）；插件不得依赖其形状 */
    doms?: unknown;
    frontElement: HTMLElement;
    backElement: HTMLElement;
}

export interface FlashcardPluginRenderModel {
    card?: {
        id?: string;
        sourceID?: string;
        templateID?: string;
        variantKey?: string;
        variantData?: Record<string, unknown>;
        generationStatus?: string;
        [key: string]: unknown;
    };
    source?: {
        id?: string;
        sourceType?: string;
        primaryRefID?: string;
        pluginNamespace?: string;
        pluginDataVersion?: number;
        pluginData?: Record<string, unknown>;
        generationConfig?: Record<string, unknown>;
        [key: string]: unknown;
    };
    template?: {
        id?: string;
        name?: string;
        generationRule?: { mode?: string; variantKey?: string };
        [key: string]: unknown;
    };
    [key: string]: unknown;
}

/** `answerController.check()` 的返回：任意 JSON 可序列化对象；`correct` 为小驴约定的判定结果 */
export interface FlashcardPluginAnswerCheckResult {
    correct?: boolean | null;
    [key: string]: unknown;
}

export interface FlashcardPluginAnswerController {
    /** 必须严格同步返回（内核用 thenable 检测判失败） */
    check: () => FlashcardPluginAnswerCheckResult | void;
}

export interface FlashcardPluginRevealController {
    /** 揭晓下一项；返回 false 表示无可揭晓项（内核据此决定是否继续） */
    revealNext: () => boolean | void;
    /** 未揭晓内容的纯文本与涉及块，内核用于「解锁卡源路径」判定；用 getter 保证取到实时值 */
    concealedContent?: { texts: string[]; blockIDs?: string[] };
    checkedAnswers?: unknown;
    destroy?: () => void;
}

export interface FlashcardPluginRenderResult {
    /** false 时内核不显示「显示答案」；缺省为 true */
    hasAnswer?: boolean;
    revealController?: FlashcardPluginRevealController;
    answerController?: FlashcardPluginAnswerController;
}

/** `registration.edit` 的上下文（内核只传这三个） */
export interface FlashcardPluginEditContext {
    sourceType: string;
    model: FlashcardPluginRenderModel;
    doms?: unknown;
}

/** `registration.create` 的上下文（原生高级卡对话框传入） */
export interface FlashcardPluginCreateContext {
    blockIDs: string[];
    reviewSetIDs?: string[];
}

/** 原生注册对象：字段集合以 bundle 实际读取为准，多写的字段内核一律忽略 */
export interface FlashcardPluginTypeRegistration {
    typeName: string;
    displayName?: string;
    render?: (ctx: FlashcardPluginRenderContext) => FlashcardPluginRenderResult | void;
    create?: (ctx: FlashcardPluginCreateContext) => Promise<void> | void;
    edit?: (ctx: FlashcardPluginEditContext) => Promise<void> | void;
}

// ---------------------------------------------------------------------------
// 错误与基础工具
// ---------------------------------------------------------------------------

export class PluginTypeContractError extends Error {
    public readonly issues: string[];

    constructor(message: string, issues: string[] = []) {
        super(issues.length > 0 ? `${message}: ${issues.join("; ")}` : message);
        this.name = "PluginTypeContractError";
        this.issues = issues;
    }
}

function defaultNewID(): string {
    try {
        if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
            return crypto.randomUUID();
        }
    } catch {
        // 老内核/受限环境：退化为时间 + 随机
    }
    return `lv-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function pluginSourceTypeOf(typeName: string): string {
    if (!PLUGIN_TYPE_NAME_RE.test(typeName)) {
        throw new PluginTypeContractError(`插件卡型名不合法：${typeName}`, [
            "typeName 只允许字母、数字、点、下划线、连字符（内核同一正则）",
        ]);
    }
    return `${PLUGIN_SOURCE_PREFIX}${LV_PLUGIN_NAMESPACE}:${typeName}`;
}

/** `plugin:<ns>:<type>` 反解；非插件卡源返回 null */
export function parsePluginSourceType(sourceType: string): { namespace: string; typeName: string } | null {
    const raw = String(sourceType ?? "");
    if (!raw.startsWith(PLUGIN_SOURCE_PREFIX)) return null;
    const rest = raw.slice(PLUGIN_SOURCE_PREFIX.length);
    const sep = rest.indexOf(":");
    if (sep <= 0 || sep === rest.length - 1) return null;
    return { namespace: rest.slice(0, sep), typeName: rest.slice(sep + 1) };
}

/** 判断某 sourceType 是否属于小驴命名空间的插件卡型 */
export function isLvPluginSourceType(sourceType: string): boolean {
    const parsed = parsePluginSourceType(sourceType);
    return parsed?.namespace === LV_PLUGIN_NAMESPACE && (LV_PLUGIN_TYPE_NAMES as readonly string[]).includes(parsed.typeName);
}

/** UTF-8 字节数（原生约束①按字节算，不能按字符数） */
export function pluginDataByteSize(value: unknown): number {
    const json = JSON.stringify(value ?? null);
    if (typeof TextEncoder !== "undefined") {
        return new TextEncoder().encode(json).length;
    }
    // 极端环境兜底：按 UTF-8 手工计长
    let bytes = 0;
    for (const ch of json) {
        const code = ch.codePointAt(0) ?? 0;
        bytes += code <= 0x7f ? 1 : code <= 0x7ff ? 2 : code <= 0xffff ? 3 : 4;
    }
    return bytes;
}

/** pluginData 校验：非空 textFallback + 体积上限；返回问题列表（空数组 = 通过） */
export function validatePluginData(pluginData: unknown, maxBytes: number = PLUGIN_DATA_MAX_BYTES): string[] {
    const issues: string[] = [];
    if (!pluginData || typeof pluginData !== "object" || Array.isArray(pluginData)) {
        issues.push("pluginData 必须是对象");
        return issues;
    }
    const fallback = (pluginData as Record<string, unknown>).textFallback;
    if (typeof fallback !== "string" || fallback.trim() === "") {
        issues.push("pluginData.textFallback 必须是非空字符串（原生约束①，内核会直接拒绝该卡源）");
    }
    const size = pluginDataByteSize(pluginData);
    if (size > maxBytes) {
        issues.push(`pluginData 体积 ${size} 字节超过 ${maxBytes} 字节上限（原生约束①）`);
    }
    return issues;
}

export interface PluginSourcePayloadInput {
    typeName: string;
    schemaID: string;
    primaryRefID: string;
    pluginData: Record<string, unknown>;
    generationConfig?: Record<string, unknown>;
    status?: string;
    /** 结构版本，缺省 PLUGIN_DATA_VERSION */
    pluginDataVersion?: number;
}

/**
 * 构造实测可用的 cardSource payload。
 * 这里把「内核校验 + 原生约束①」全部前移到插件侧：宁可在插件里抛错，也不制造半残卡源。
 */
export function buildPluginSourcePayload(input: PluginSourcePayloadInput): Record<string, unknown> {
    const issues: string[] = [];
    const typeName = String(input.typeName ?? "").trim();
    if (!PLUGIN_TYPE_NAME_RE.test(typeName)) {
        issues.push(`typeName 不合法：${typeName}`);
    }
    const schemaID = String(input.schemaID ?? "").trim();
    if (!schemaID) issues.push("schemaID 不能为空");
    const primaryRefID = String(input.primaryRefID ?? "").trim();
    if (!primaryRefID) issues.push("primaryRefID 不能为空（原生约束①：≥1 条 CardSourceRef）");
    const version = input.pluginDataVersion ?? PLUGIN_DATA_VERSION;
    if (!Number.isInteger(version) || version <= 0) {
        issues.push("pluginDataVersion 必须是正整数");
    }
    issues.push(...validatePluginData(input.pluginData));
    const generationConfig = input.generationConfig ?? { mode: "auto" };
    if (!generationConfig || typeof generationConfig !== "object" || Object.keys(generationConfig).length === 0) {
        issues.push("generationConfig 必须是非空对象（内核校验：card source generation config must be non-null JSON）");
    }
    if (issues.length > 0) {
        throw new PluginTypeContractError("插件卡源载荷不合法", issues);
    }
    return {
        id: undefined, // 由调用方补 id（保持 payload 与 mutation 的 entityID 一致）
        schemaID,
        sourceType: pluginSourceTypeOf(typeName),
        primaryRefID,
        generationConfig,
        pluginNamespace: LV_PLUGIN_NAMESPACE,
        pluginDataVersion: version,
        pluginData: input.pluginData,
        status: input.status ?? "active",
    };
}

/**
 * 同步答案校验守卫：完全复刻内核 `(0,B.vm)` 的语义——返回 thenable 视为契约违约。
 * 供 registration 内部与单测共用，避免把异步函数误装成 check()。
 */
export function runSyncAnswerCheck(
    check: (() => unknown) | undefined,
    onError?: (err: unknown) => void,
): FlashcardPluginAnswerCheckResult | void {
    if (typeof check !== "function") return undefined;
    try {
        const result = check();
        if (result !== null && (typeof result === "object" || typeof result === "function") && "then" in (result as any)) {
            Promise.resolve(result as any).catch(err => onError?.(err));
            onError?.(new PluginTypeContractError("answerController.check() 必须是同步函数", [
                "内核用 thenable 检测判定校验失败并弹「答案校验失败」",
            ]));
            return undefined;
        }
        return result as FlashcardPluginAnswerCheckResult | void;
    } catch (err) {
        onError?.(err);
        return undefined;
    }
}

// ---------------------------------------------------------------------------
// pluginData 结构（三类卡型各自的 JSON 载荷）
// ---------------------------------------------------------------------------

export interface AttrQaPluginData {
    textFallback: string;
    question: string;
    answer: string;
    hint?: string;
    /** 与块属性 custom-lv-attr-subtype 对齐的子类型 */
    subtype?: string;
    /** 双向（bidi）：正反两个模板各生成一张卡 */
    bidi?: boolean;
    forwardLabel?: string;
    reverseLabel?: string;
}

export interface ExamQuizOptionData {
    key: string;
    text: string;
    correct?: boolean;
}

export interface ExamQuizPluginData {
    textFallback: string;
    kind: "single" | "multiple" | "judge";
    stem: string;
    options?: ExamQuizOptionData[];
    /** single/multiple：正确选项 key；judge：["true"] / ["false"] */
    answerKeys?: string[];
    judgeAnswer?: boolean;
    analysis?: string;
    /** 考试零拷贝：只存引用，绝不复制题库原文 */
    examRef?: { planID?: string; deckID?: string; blockID?: string; questionID?: string };
}

export interface SequencePluginItemData {
    id: string;
    text: string;
    blockID?: string;
}

export interface SequencePluginData {
    textFallback: string;
    title?: string;
    items: SequencePluginItemData[];
    revealMode?: "oneByOne" | "all";
}

/** 取原生 render model 里的小驴 pluginData（并做一次命名空间/类型核对） */
export function readPluginData<T extends { textFallback?: string }>(
    model: FlashcardPluginRenderModel | undefined,
    expectedType: LvPluginTypeName,
): T {
    const sourceType = String(model?.source?.sourceType ?? "");
    const parsed = parsePluginSourceType(sourceType);
    if (!parsed || parsed.namespace !== LV_PLUGIN_NAMESPACE || parsed.typeName !== expectedType) {
        throw new PluginTypeContractError(`卡源类型与渲染器不匹配：${sourceType || "(空)"}`, [
            `期望 ${pluginSourceTypeOf(expectedType)}`,
        ]);
    }
    const data = model?.source?.pluginData;
    const issues = validatePluginData(data);
    if (issues.length > 0) {
        throw new PluginTypeContractError("pluginData 不合法", issues);
    }
    return data as unknown as T;
}

function nonEmptyString(value: unknown): string {
    return typeof value === "string" ? value.trim() : "";
}

/** attr-qa 载荷规范化：题干/答案任一为空即视为数据不完整（交给原生 textFallback 兜底） */
export function normalizeAttrQaData(raw: Record<string, unknown>): AttrQaPluginData {
    const question = nonEmptyString(raw.question);
    const answer = nonEmptyString(raw.answer);
    const issues: string[] = [];
    if (!question) issues.push("question 为空");
    if (!answer) issues.push("answer 为空");
    if (issues.length > 0) throw new PluginTypeContractError("attr-qa 载荷不完整", issues);
    return {
        textFallback: nonEmptyString(raw.textFallback) || `Q：${question}\nA：${answer}`,
        question,
        answer,
        hint: nonEmptyString(raw.hint) || undefined,
        subtype: nonEmptyString(raw.subtype) || undefined,
        bidi: raw.bidi === true,
        forwardLabel: nonEmptyString(raw.forwardLabel) || undefined,
        reverseLabel: nonEmptyString(raw.reverseLabel) || undefined,
    };
}

/** exam-quiz 载荷规范化：单选/多选校验选项与正确项，判断题校验 judgeAnswer */
export function normalizeExamQuizData(raw: Record<string, unknown>): ExamQuizPluginData {
    const stem = nonEmptyString(raw.stem);
    const kindRaw = nonEmptyString(raw.kind);
    const kind: ExamQuizPluginData["kind"] = kindRaw === "multiple" ? "multiple" : kindRaw === "judge" ? "judge" : "single";
    const issues: string[] = [];
    if (!stem) issues.push("stem 为空");
    const rawOptions = Array.isArray(raw.options) ? raw.options : [];
    const options: ExamQuizOptionData[] = rawOptions
        .map((opt, index) => {
            const item = (opt ?? {}) as Record<string, unknown>;
            const key = nonEmptyString(item.key) || String.fromCharCode(65 + index);
            const text = nonEmptyString(item.text);
            if (!text) return null;
            return { key, text, correct: item.correct === true } as ExamQuizOptionData;
        })
        .filter((opt): opt is ExamQuizOptionData => opt !== null);
    let answerKeys = (Array.isArray(raw.answerKeys) ? raw.answerKeys : [])
        .map(key => nonEmptyString(key))
        .filter(Boolean);
    const judgeAnswer = typeof raw.judgeAnswer === "boolean" ? raw.judgeAnswer : undefined;
    if (kind === "judge") {
        if (judgeAnswer === undefined && answerKeys.length === 0) {
            issues.push("判断题缺少 judgeAnswer / answerKeys");
        }
        if (answerKeys.length === 0 && judgeAnswer !== undefined) {
            answerKeys = [judgeAnswer ? "true" : "false"];
        }
    } else {
        if (options.length < 2) issues.push("选择题至少需要 2 个非空选项");
        const correctFromOptions = options.filter(opt => opt.correct).map(opt => opt.key);
        if (answerKeys.length === 0 && correctFromOptions.length > 0) answerKeys = correctFromOptions;
        if (answerKeys.length === 0) issues.push("缺少 answerKeys（正确选项）");
        if (kind === "single" && answerKeys.length > 1) {
            issues.push("单选题只能有 1 个正确选项");
        }
        const known = new Set(options.map(opt => opt.key));
        for (const key of answerKeys) {
            if (!known.has(key)) issues.push(`answerKeys 中的 ${key} 不在选项列表内`);
        }
    }
    if (issues.length > 0) throw new PluginTypeContractError("exam-quiz 载荷不完整", issues);
    const fallback = nonEmptyString(raw.textFallback)
        || `${stem}${options.length > 0 ? `（${options.map(opt => `${opt.key}. ${opt.text}`).join(" / ")}）` : ""}`
        + `\n答案：${answerKeys.join("、")}${nonEmptyString(raw.analysis) ? `\n解析：${nonEmptyString(raw.analysis)}` : ""}`;
    return {
        textFallback: fallback,
        kind,
        stem,
        options: kind === "judge" ? undefined : options,
        answerKeys,
        judgeAnswer,
        analysis: nonEmptyString(raw.analysis) || undefined,
        examRef: (raw.examRef && typeof raw.examRef === "object" ? raw.examRef : undefined) as ExamQuizPluginData["examRef"],
    };
}

/** sequence 载荷规范化：至少 2 个要点 */
export function normalizeSequenceData(raw: Record<string, unknown>): SequencePluginData {
    const rawItems = Array.isArray(raw.items) ? raw.items : [];
    const items: SequencePluginItemData[] = rawItems
        .map((item, index) => {
            if (typeof item === "string") {
                const text = item.trim();
                return text ? { id: `item-${index}`, text } : null;
            }
            const rec = (item ?? {}) as Record<string, unknown>;
            const text = nonEmptyString(rec.text);
            if (!text) return null;
            return {
                id: nonEmptyString(rec.id) || `item-${index}`,
                text,
                blockID: nonEmptyString(rec.blockID) || undefined,
            } as SequencePluginItemData;
        })
        .filter((item): item is SequencePluginItemData => item !== null);
    const issues: string[] = [];
    if (items.length < 2) issues.push("sequence 至少需要 2 个非空要点");
    if (issues.length > 0) throw new PluginTypeContractError("sequence 载荷不完整", issues);
    const title = nonEmptyString(raw.title);
    return {
        textFallback: nonEmptyString(raw.textFallback)
            || `${title ? `${title}\n` : ""}${items.map((item, index) => `${index + 1}. ${item.text}`).join("\n")}`,
        title: title || undefined,
        items,
        revealMode: raw.revealMode === "all" ? "all" : "oneByOne",
    };
}

// ---------------------------------------------------------------------------
// DOM 渲染辅助（只用 textContent，绝不 innerHTML，避免把用户文本当 HTML 解析）
// ---------------------------------------------------------------------------

function createEl<K extends keyof HTMLElementTagNameMap>(
    tag: K,
    className?: string,
    text?: string,
): HTMLElementTagNameMap[K] {
    if (typeof document === "undefined") {
        throw new PluginTypeContractError("当前环境没有 DOM，无法渲染插件卡型");
    }
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined) el.textContent = text;
    return el;
}

function buildCardShell(typeName: LvPluginTypeName, modifier?: string): HTMLElement {
    const shell = createEl("div", `lv-plugin-card lv-plugin-card--${typeName}${modifier ? ` ${modifier}` : ""}`);
    shell.setAttribute("data-lv-plugin-type", typeName);
    return shell;
}

function buildLabeledBlock(label: string, body: string, className: string): HTMLElement {
    const wrap = createEl("div", className);
    wrap.append(createEl("div", "lv-plugin-card__label", label), createEl("div", "lv-plugin-card__body", body));
    return wrap;
}

/** 卡面是否为 attr-qa 的反向（答案→问题）模板 */
export function isReverseVariant(model: FlashcardPluginRenderModel | undefined): boolean {
    const variantKey = nonEmptyString(model?.card?.variantKey) || nonEmptyString(model?.template?.generationRule?.variantKey);
    return /(?:^|[:_-])reverse$/i.test(variantKey) || /attr-qa:reverse/i.test(variantKey);
}

// ---------------------------------------------------------------------------
// 卡面样式：只注入 .lv-plugin-card* 命名空间内的规则，全部走 lv-kit 令牌，
// 不新增/覆盖任何全局基础类；深浅主题由令牌本身自适应。
// ---------------------------------------------------------------------------

export const PLUGIN_CARD_STYLE_ID = "lv-plugin-card-styles";

const PLUGIN_CARD_CSS = `
.lv-plugin-card{display:flex;flex-direction:column;gap:var(--lv-space-unit,8px);font:inherit;color:var(--lv-color-text,inherit);}
.lv-plugin-card__section{display:flex;flex-direction:column;gap:var(--lv-space-hairline,2px);}
.lv-plugin-card__label{font-size:12px;line-height:1.4;color:var(--lv-color-text-muted,#8a8a8a);letter-spacing:.02em;}
.lv-plugin-card__body{font-size:15px;line-height:1.65;white-space:pre-wrap;word-break:break-word;}
.lv-plugin-card__title{font-size:13px;font-weight:600;color:var(--lv-color-text-muted,#8a8a8a);}
.lv-plugin-card__hint{font-size:12px;line-height:1.5;color:var(--lv-color-text-muted,#8a8a8a);}
.lv-plugin-card__counter{font-size:12px;color:var(--lv-color-text-muted,#8a8a8a);}
.lv-plugin-card__options{display:flex;flex-direction:column;gap:var(--lv-space-unit,8px);}
.lv-plugin-card__option{min-height:44px;padding:var(--lv-space-unit,8px) 12px;text-align:left;font:inherit;line-height:1.5;color:var(--lv-color-text,inherit);background:var(--lv-color-surface,var(--b3-theme-background,#fff));border:1px solid var(--lv-border,var(--b3-border-color,#dcdcdc));border-radius:var(--lv-control-radius,6px);cursor:pointer;transition:background-color .15s ease,border-color .15s ease;}
.lv-plugin-card__option:hover{background:var(--lv-surface-hover,var(--b3-list-hover,rgba(0,0,0,.04)));}
.lv-plugin-card__option--selected{border-color:var(--lv-color-brand,var(--b3-theme-primary,#3575f0));background:var(--lv-brand-soft,var(--b3-theme-primary-light,rgba(53,117,240,.12)));}
.lv-plugin-card__verdict{font-size:15px;font-weight:600;color:var(--lv-color-text,inherit);}
.lv-plugin-card__verdict[data-lv-quiz-verdict="correct"]{color:var(--lv-color-success,#2e9e5b);}
.lv-plugin-card__verdict[data-lv-quiz-verdict="wrong"]{color:var(--lv-color-danger,#d64545);}
.lv-plugin-card__steps{display:flex;flex-direction:column;gap:var(--lv-space-unit,8px);margin:0;padding:0;list-style:none;}
.lv-plugin-card__step{padding:6px 10px;border-radius:var(--lv-control-radius,6px);border:1px solid transparent;line-height:1.6;}
.lv-plugin-card__step--hidden{opacity:0;user-select:none;pointer-events:none;background:var(--lv-color-surface-subtle,var(--b3-theme-surface-light,#f5f5f5));}
.lv-plugin-card__step--revealed{border-color:var(--lv-border,var(--b3-border-color,#dcdcdc));}
`;

/** 幂等注入卡面样式（每个文档只注入一次；卸载插件时由宿主清空 head 即可） */
export function ensurePluginCardStyles(doc?: Document): void {
    const target = doc ?? (typeof document !== "undefined" ? document : undefined);
    if (!target?.head) return;
    if (target.getElementById(PLUGIN_CARD_STYLE_ID)) return;
    const style = target.createElement("style");
    style.id = PLUGIN_CARD_STYLE_ID;
    style.textContent = PLUGIN_CARD_CSS;

    target.head.append(style);
}

// ---------------------------------------------------------------------------
// 渲染器：attr-qa（双模板，无需交互）/ exam-quiz（同步 check）/ sequence（逐项揭晓）
// ---------------------------------------------------------------------------

export function renderAttrQa(ctx: FlashcardPluginRenderContext): FlashcardPluginRenderResult {
    ensurePluginCardStyles();
    const data = normalizeAttrQaData(readPluginData<AttrQaPluginData>(ctx.model, "attr-qa") as unknown as Record<string, unknown>);
    const reverse = isReverseVariant(ctx.model);
    const questionLabel = data.forwardLabel || "问题";
    const answerLabel = data.reverseLabel || "答案";
    const frontText = reverse ? data.answer : data.question;
    const backText = reverse ? data.question : data.answer;

    const front = buildCardShell("attr-qa", reverse ? "lv-plugin-card--reverse" : undefined);
    front.append(buildLabeledBlock(reverse ? answerLabel : questionLabel, frontText, "lv-plugin-card__section"));
    if (!reverse && data.hint) {
        front.append(createEl("div", "lv-plugin-card__hint", data.hint));
    }
    if (reverse) {
        front.append(createEl("div", "lv-plugin-card__hint", `反向卡：由${answerLabel}回忆${questionLabel}`));
    }
    ctx.frontElement.replaceChildren(front);

    const back = buildCardShell("attr-qa", reverse ? "lv-plugin-card--reverse" : undefined);
    back.append(buildLabeledBlock(reverse ? questionLabel : answerLabel, backText, "lv-plugin-card__section"));
    ctx.backElement.replaceChildren(back);

    // 双模板各自独立排期由两条 static 模板承担，渲染侧不需要 revealController
    return { hasAnswer: true };
}

interface ExamQuizRenderState {
    selected: Set<string>;
    answerKeys: Set<string>;
    kind: ExamQuizPluginData["kind"];
    verdictEl: HTMLElement | null;
}

function setOptionPressed(button: HTMLButtonElement, pressed: boolean): void {
    button.setAttribute("aria-pressed", pressed ? "true" : "false");
    button.classList.toggle("lv-plugin-card__option--selected", pressed);
}

export function renderExamQuiz(ctx: FlashcardPluginRenderContext): FlashcardPluginRenderResult {
    ensurePluginCardStyles();
    const data = normalizeExamQuizData(readPluginData<ExamQuizPluginData>(ctx.model, "exam-quiz") as unknown as Record<string, unknown>);
    const state: ExamQuizRenderState = {
        selected: new Set<string>(),
        answerKeys: new Set(data.answerKeys ?? []),
        kind: data.kind,
        verdictEl: null,
    };

    const front = buildCardShell("exam-quiz");
    front.setAttribute("data-lv-quiz-kind", data.kind);
    front.append(buildLabeledBlock("题目", data.stem, "lv-plugin-card__section"));
    const optionsWrap = createEl("div", "lv-plugin-card__options");
    optionsWrap.setAttribute("role", "group");
    optionsWrap.setAttribute("aria-label", data.kind === "judge" ? "判断" : "选项");

    const toggle = (key: string, button: HTMLButtonElement) => {
        if (state.kind === "single" || state.kind === "judge") {
            state.selected.clear();
            optionsWrap.querySelectorAll<HTMLButtonElement>("button[data-lv-quiz-option]").forEach(node => {
                setOptionPressed(node, node.dataset.lvQuizOption === key);
            });
            state.selected.add(key);
        } else if (state.selected.has(key)) {
            state.selected.delete(key);
            setOptionPressed(button, false);
        } else {
            state.selected.add(key);
            setOptionPressed(button, true);
        }
    };

    const appendOption = (key: string, text: string) => {
        const button = createEl("button", "lv-plugin-card__option", text);
        button.type = "button";
        button.dataset.lvQuizOption = key;
        button.setAttribute("aria-pressed", "false");
        button.addEventListener("click", () => toggle(key, button));
        optionsWrap.append(button);
    };

    if (data.kind === "judge") {
        appendOption("true", "✓ 对");
        appendOption("false", "✗ 错");
    } else {
        for (const opt of data.options ?? []) appendOption(opt.key, `${opt.key}. ${opt.text}`);
    }
    front.append(optionsWrap);
    if (data.kind === "multiple") {
        front.append(createEl("div", "lv-plugin-card__hint", "多选题：可选多项，揭晓时同步判定"));
    }
    ctx.frontElement.replaceChildren(front);

    const back = buildCardShell("exam-quiz");
    const verdict = createEl("div", "lv-plugin-card__verdict", "—");
    verdict.setAttribute("data-lv-quiz-verdict", "pending");
    const detail = data.kind === "judge"
        ? `正确答案：${data.judgeAnswer === true ? "✓ 对" : data.judgeAnswer === false ? "✗ 错" : (data.answerKeys ?? []).join("、")}`
        : `正确答案：${(data.answerKeys ?? []).join("、")}`;
    back.append(
        verdict,
        buildLabeledBlock("答案", detail, "lv-plugin-card__section"),
        buildLabeledBlock("你的选择", "揭晓后同步显示", "lv-plugin-card__section lv-plugin-card__section--selection"),
    );
    if (data.analysis) back.append(buildLabeledBlock("解析", data.analysis, "lv-plugin-card__section"));
    ctx.backElement.replaceChildren(back);
    state.verdictEl = verdict;
    const selectionEl = back.querySelector<HTMLElement>(".lv-plugin-card__section--selection .lv-plugin-card__body");

    const answerController: FlashcardPluginAnswerController = {
        check: () => {
            // 严格同步：只读闭包状态 + 已渲染 DOM，不做任何 await / 网络请求
            const selectedKeys = [...state.selected];
            let correct: boolean | null = null;
            if (selectedKeys.length > 0) {
                const expected = [...state.answerKeys];
                correct = selectedKeys.length === expected.length
                    && selectedKeys.every(key => state.answerKeys.has(key));
            }
            if (selectionEl) {
                selectionEl.textContent = selectedKeys.length > 0 ? selectedKeys.join("、") : "（未作答）";
            }
            if (state.verdictEl) {
                const text = correct === true ? "✓ 对" : correct === false ? "✗ 错" : "未作答";
                state.verdictEl.textContent = text;
                state.verdictEl.setAttribute("data-lv-quiz-verdict", correct === true ? "correct" : correct === false ? "wrong" : "unanswered");
            }
            return {
                correct,
                kind: state.kind,
                selectedKeys,
                answerKeys: [...state.answerKeys],
            } satisfies FlashcardPluginAnswerCheckResult;
        },
    };

    return { hasAnswer: true, answerController };
}

export function renderSequence(ctx: FlashcardPluginRenderContext): FlashcardPluginRenderResult {
    ensurePluginCardStyles();
    const data = normalizeSequenceData(readPluginData<SequencePluginData>(ctx.model, "sequence") as unknown as Record<string, unknown>);
    const listEl = createEl("ol", "lv-plugin-card__steps");
    const items = data.items.map((item, index) => {
        const li = createEl("li", "lv-plugin-card__step", item.text);
        li.dataset.lvStepIndex = String(index);
        li.setAttribute("data-lv-step-state", index === 0 ? "revealed" : "hidden");
        if (index > 0) li.classList.add("lv-plugin-card__step--hidden");
        listEl.append(li);
        return li;
    });

    const front = buildCardShell("sequence");
    if (data.title) front.append(createEl("div", "lv-plugin-card__title", data.title));
    front.append(listEl, createEl("div", "lv-plugin-card__counter", `0 / ${items.length}`));
    ctx.frontElement.replaceChildren(front);

    const back = buildCardShell("sequence");
    if (data.title) back.append(createEl("div", "lv-plugin-card__title", data.title));
    const backList = createEl("ol", "lv-plugin-card__steps");
    for (const item of data.items) backList.append(createEl("li", "lv-plugin-card__step lv-plugin-card__step--revealed", item.text));
    back.append(backList);
    ctx.backElement.replaceChildren(back);

    let revealed = 1;
    const counterEl = front.querySelector<HTMLElement>(".lv-plugin-card__counter");
    const syncCounter = () => {
        if (counterEl) counterEl.textContent = `${revealed} / ${items.length}`;
    };
    syncCounter();

    const revealOne = (): boolean => {
        if (revealed >= items.length) return false;
        const next = items[revealed];
        revealed += 1;
        next.classList.remove("lv-plugin-card__step--hidden");
        next.setAttribute("data-lv-step-state", "revealed");
        syncCounter();
        return true;
    };

    // 「一次性全揭晓」只在用户首次点「显示答案」时整段铺开（返回 true 让内核显示背面），
    // 绝不在渲染期就全揭开——否则首次 reveal 返回 false，背包永远出不来。
    let revealAllDone = false;
    const revealNext = (): boolean => {
        if (data.revealMode === "all") {
            if (revealAllDone) return false;
            while (revealOne()) {
                // 逐项铺开后仍然返回 true，由内核继续展示背面
            }
            revealAllDone = true;
            return true;
        }
        return revealOne();
    };

    const revealController: FlashcardPluginRevealController = {
        revealNext,
        get concealedContent() {
            const hidden = items.slice(revealed);
            return {
                texts: hidden.map(item => item.textContent ?? "").filter(Boolean),
                blockIDs: data.items.slice(revealed).map(item => item.blockID).filter((id): id is string => !!id),
            };
        },
        destroy: () => {
            // 渲染层只挂了 li 级事件，无全局监听；这里清空引用避免闭包持有旧卡
            items.length = 0;
        },
    };

    return { hasAnswer: true, revealController };
}

// ---------------------------------------------------------------------------
// 原生创建：schema + 多条 static 模板 + 卡源 + 引用，再 reconcileSource 落卡
// ---------------------------------------------------------------------------

export interface FlashcardPluginTransport {
    mutateEntities(payload: {
        operationID: string;
        mutations: Array<{
            entityType: string;
            entityID: string;
            expectedRevisionID?: string;
            requireAbsent?: boolean;
            updatedAt: number;
            deleted?: boolean;
            payload?: Record<string, unknown>;
        }>;
    }): Promise<{ revisions?: Array<{ entityType?: string; entityID?: string; revisionID?: string }> }>;
    reconcileSource(payload: {
        operationID: string;
        sourceID: string;
        expectedRevisionID?: string;
        updatedAt: number;
    }): Promise<{ batch?: { changes?: Array<{ revision?: { entityType?: string; entityID?: string } }> } }>;
    setReviewSetMemberships(payload: {
        operationID: string;
        reviewSetID: string;
        cardIDs: string[];
        mode: "include" | "exclude" | "automatic";
        changedAt: number;
    }): Promise<unknown>;
}

export interface PluginTemplateSpec {
    variantKey: string;
    name: string;
    answerMode?: string;
}

export interface CreatePluginSourceInput {
    typeName: LvPluginTypeName;
    blockIDs: string[];
    reviewSetIDs?: string[];
    pluginData: Record<string, unknown>;
    /** 覆盖默认模板；attr-qa 缺省即 dual 双模板 */
    templates?: PluginTemplateSpec[];
    schemaName?: string;
    /** 生成 id 的注入点（单测固定 id） */
    newID?: () => string;
    now?: () => number;
}

export interface CreatePluginSourceResult {
    sourceID: string;
    schemaID: string;
    templateIDs: string[];
    referenceIDs: string[];
    cardIDs: string[];
}

const DEFAULT_TEMPLATES: Record<LvPluginTypeName, PluginTemplateSpec[]> = {
    // dual 双模板：正/反两条 static 模板 → reconcileSource 生成两张独立排期卡
    "attr-qa": [
        { variantKey: "attr-qa:forward", name: "属性问答 · 正向" },
        { variantKey: "attr-qa:reverse", name: "属性问答 · 反向" },
    ],
    "exam-quiz": [{ variantKey: "exam-quiz:main", name: "考试真题" }],
    sequence: [{ variantKey: "sequence:main", name: "列表阶梯" }],
};

export const PLUGIN_SCHEMA_NAMES: Record<LvPluginTypeName, string> = {
    "attr-qa": "小驴属性问答",
    "exam-quiz": "小驴考试真题",
    sequence: "小驴列表阶梯",
};

/**
 * 建一张原生 plugin:* 卡源。
 * 顺序不可换：schema/模板/卡源/引用同一 mutateEntities 原子批 → reconcileSource 生成卡片
 * → 入组。任何一步失败都在插件侧抛出，绝不留下「有源无卡」或「有卡无组」的半成品。
 */
export async function createPluginCardSource(
    transport: FlashcardPluginTransport,
    input: CreatePluginSourceInput,
): Promise<CreatePluginSourceResult> {
    const newID = input.newID ?? defaultNewID;
    const now = input.now ?? (() => Date.now());
    const typeName = input.typeName;
    if (!(LV_PLUGIN_TYPE_NAMES as readonly string[]).includes(typeName)) {
        throw new PluginTypeContractError(`未知插件卡型：${String(typeName)}`);
    }
    const blockIDs = [...new Set((input.blockIDs ?? []).map(id => String(id ?? "").trim()).filter(Boolean))];
    if (blockIDs.length === 0) {
        throw new PluginTypeContractError("插件卡型创建至少需要 1 个块引用（原生约束①：≥1 条 CardSourceRef）");
    }
    const templates = input.templates ?? DEFAULT_TEMPLATES[typeName];
    if (templates.length === 0) {
        throw new PluginTypeContractError("插件卡型创建至少需要 1 条 static 模板");
    }
    const pluginData = input.pluginData ?? {};
    const dataIssues = validatePluginData(pluginData);
    if (dataIssues.length > 0) {
        throw new PluginTypeContractError("插件卡源 pluginData 不合规", dataIssues);
    }

    const timestamp = now();
    const operationID = newID();
    const schemaID = newID();
    const fieldID = newID();
    const sourceID = newID();
    const templateSpecs = templates.map(spec => ({ ...spec, id: newID() }));
    const refs = blockIDs.map((blockID, index) => ({
        id: newID(),
        blockID,
        sort: index,
        role: index === 0 ? "content" : "detail",
        required: index === 0,
    }));

    const mutations: Parameters<FlashcardPluginTransport["mutateEntities"]>[0]["mutations"] = [
        {
            entityType: "cardSchema",
            entityID: schemaID,
            requireAbsent: true,
            updatedAt: timestamp,
            deleted: false,
            payload: {
                id: schemaID,
                name: input.schemaName || PLUGIN_SCHEMA_NAMES[typeName],
                builtinType: "block-flashcard",
                fields: [{ id: fieldID, name: "Content", type: "block", required: true, sort: 0 }],
                templateIDs: templateSpecs.map(spec => spec.id),
                createdAt: timestamp,
                updatedAt: timestamp,
            },
        },
        ...templateSpecs.map(spec => ({
            entityType: "cardTemplate",
            entityID: spec.id,
            requireAbsent: true,
            updatedAt: timestamp,
            deleted: false,
            payload: {
                id: spec.id,
                schemaID,
                name: spec.name,
                // 多条 static 模板 = 同一卡源多张独立排期卡（原生约束⑤）
                generationRule: { mode: "static", variantKey: spec.variantKey },
                frontSpec: { side: "front", type: "block" },
                backSpec: { side: "back", type: "block" },
                answerMode: spec.answerMode ?? "auto",
                contextPolicy: { type: "block" },
                enabled: true,
            },
        })),
        {
            entityType: "cardSource",
            entityID: sourceID,
            requireAbsent: true,
            updatedAt: timestamp,
            deleted: false,
            payload: {
                ...buildPluginSourcePayload({
                    typeName,
                    schemaID,
                    primaryRefID: refs[0].id,
                    pluginData,
                }),
                id: sourceID,
            },
        },
        ...refs.map(ref => ({
            entityType: "cardSourceRef",
            entityID: ref.id,
            requireAbsent: true,
            updatedAt: timestamp,
            deleted: false,
            payload: {
                id: ref.id,
                sourceID,
                fieldID,
                entityType: "block",
                entityID: ref.blockID,
                role: ref.role,
                sort: ref.sort,
                required: ref.required,
            },
        })),
    ];

    const created = await transport.mutateEntities({ operationID, mutations });
    const sourceRevision = (created?.revisions ?? []).find(rev => rev?.entityType === "cardSource")?.revisionID;

    const reconciled = await transport.reconcileSource({
        operationID: newID(),
        sourceID,
        expectedRevisionID: sourceRevision,
        updatedAt: now(),
    });
    const cardIDs = (reconciled?.batch?.changes ?? [])
        .map(change => change?.revision)
        .filter((rev): rev is { entityType?: string; entityID?: string } => !!rev && rev.entityType === "card")
        .map(rev => String(rev.entityID ?? ""))
        .filter(Boolean);
    if (cardIDs.length === 0) {
        throw new PluginTypeContractError("reconcileSource 未生成任何卡片，插件卡源处于「有源无卡」状态", [
            `sourceID=${sourceID}`,
            "请检查模板 generationRule 是否为 static 且 enabled=true",
        ]);
    }

    const reviewSetIDs = [...new Set((input.reviewSetIDs ?? []).map(id => String(id ?? "").trim()).filter(Boolean))];
    for (const reviewSetID of reviewSetIDs) {
        await transport.setReviewSetMemberships({
            operationID: newID(),
            reviewSetID,
            cardIDs,
            mode: "include",
            changedAt: now(),
        });
    }

    return {
        sourceID,
        schemaID,
        templateIDs: templateSpecs.map(spec => spec.id),
        referenceIDs: refs.map(ref => ref.id),
        cardIDs,
    };
}

// ---------------------------------------------------------------------------
// 注册对象工厂
// ---------------------------------------------------------------------------

export interface LvPluginRegistrationDeps {
    transport: FlashcardPluginTransport;
    /** 打开编辑弹窗（原生双击行内编辑对插件卡型关闭，这是唯一编辑入口） */
    openEditor?: (ctx: FlashcardPluginEditContext & { typeName: LvPluginTypeName }) => Promise<void> | void;
    /**
     * 原生「高级卡」对话框只传 blockIDs/reviewSetIDs，不传插件私有载荷。
     * 这里给出「从块内容/块属性推导 pluginData」的钩子：缺省时 create() 直接报错，
     * 绝不写一张空卡源糊弄用户。
     */
    derivePayload?: (typeName: LvPluginTypeName, blockIDs: string[]) => Promise<Record<string, unknown>>;
    newID?: () => string;
    now?: () => number;
}

/**
 * 三类一等公民卡型的注册对象。
 * 每个 render 内部都只读 `source.pluginData`，不碰用户 Markdown；
 * create 走 `createPluginCardSource`（V2 实体 + reconcileSource）。
 */
export function createLvFlashcardTypeRegistrations(deps: LvPluginRegistrationDeps): FlashcardPluginTypeRegistration[] {
    const makeCreate = (typeName: LvPluginTypeName, normalize: (raw: Record<string, unknown>) => unknown) =>
        async (ctx: FlashcardPluginCreateContext): Promise<void> => {
            // 原生高级卡对话框只传 {blockIDs, reviewSetIDs}，插件自定义载荷可由调用方附在
            // pluginData/data 上（原生会原样透传未知字段）；两者都缺时按块内容推导。
            const blockIDs = [...new Set((ctx?.blockIDs ?? []).map(id => String(id ?? "").trim()).filter(Boolean))];
            let payload = (ctx as unknown as { pluginData?: Record<string, unknown> }).pluginData
                ?? (ctx as unknown as { data?: Record<string, unknown> }).data;
            if (!payload || Object.keys(payload).length === 0) {
                if (!deps.derivePayload) {
                    throw new PluginTypeContractError(`卡型 ${typeName} 缺少创建载荷`, [
                        "原生对话框只传 blockIDs，需提供 derivePayload 从块内容/属性推导，或由插件自有入口显式传入 pluginData",
                    ]);
                }
                payload = await deps.derivePayload(typeName, blockIDs);
            }
            const normalized = normalize(payload) as Record<string, unknown>;
            await createPluginCardSource(deps.transport, {
                typeName,
                blockIDs,
                reviewSetIDs: ctx?.reviewSetIDs ?? [],
                pluginData: normalized,
                newID: deps.newID,
                now: deps.now,
            });
        };

    const makeEdit = (typeName: LvPluginTypeName) => async (ctx: FlashcardPluginEditContext): Promise<void> => {
        if (!deps.openEditor) {
            throw new PluginTypeContractError(`卡型 ${typeName} 未注册编辑入口`, [
                "原生双击行内编辑对 plugin:* 卡型关闭，必须提供 edit() 弹窗",
            ]);
        }
        await deps.openEditor({ ...ctx, typeName });
    };

    return [
        {
            typeName: "attr-qa",
            displayName: "属性问答（小驴）",
            render: renderAttrQa,
            create: makeCreate("attr-qa", normalizeAttrQaData),
            edit: makeEdit("attr-qa"),
        },
        {
            typeName: "exam-quiz",
            displayName: "考试真题（小驴）",
            render: renderExamQuiz,
            create: makeCreate("exam-quiz", raw => normalizeExamQuizData(raw)),
            edit: makeEdit("exam-quiz"),
        },
        {
            typeName: "sequence",
            displayName: "列表阶梯（小驴）",
            render: renderSequence,
            create: makeCreate("sequence", raw => normalizeSequenceData(raw)),
            edit: makeEdit("sequence"),
        },
    ];
}

/** 供 bootstrap 断言用的最小插件接口（npm `siyuan` 1.2.9 类型里没有这个方法） */
export interface FlashcardTypeHost {
    name?: string;
    registerFlashcardType?: (registration: FlashcardPluginTypeRegistration) => unknown;
}

/**
 * 把三类卡型逐个注册进 3.9 原生注册表，返回幂等 disposer。
 * - 宿主缺 `registerFlashcardType`（<3.9）时不做任何事并返回 no-op disposer；
 * - 单个卡型注册失败不影响其余卡型，错误汇总后一次性抛出（绝不假装注册成功）。
 */
export function registerLvFlashcardTypes(
    host: FlashcardTypeHost | null | undefined,
    deps: LvPluginRegistrationDeps,
): () => void {
    const disposers: Array<() => void> = [];
    const failures: string[] = [];
    if (!host || typeof host.registerFlashcardType !== "function") {
        return () => {};
    }
    for (const registration of createLvFlashcardTypeRegistrations(deps)) {
        try {
            const handle = host.registerFlashcardType(registration);
            if (typeof handle === "function") disposers.push(handle as () => void);
        } catch (err) {
            failures.push(`${registration.typeName}: ${sanitizeLvUserError(err)}`);
        }
    }
    if (failures.length > 0) {
        // 先回收已成功的注册，避免「半注册」状态
        for (const dispose of disposers.splice(0)) {
            try { dispose(); } catch { /* 回收失败不掩盖原始错误 */ }
        }
        throw new PluginTypeContractError("插件卡型注册失败", failures);
    }
    return () => {
        for (const dispose of disposers.splice(0)) {
            try { dispose(); } catch { /* 卸载阶段忽略单个回收异常 */ }
        }
    };
}
