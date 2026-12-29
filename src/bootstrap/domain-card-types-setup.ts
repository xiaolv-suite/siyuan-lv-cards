import { sanitizeLvUserError } from "@/libs/lv-notice-kit";
/**
 * WO-13 轨 D 装配层：把 {@link createDomainCardTypeRegistrations} 的三类域卡型
 * （听写 / 手写 / 代码填空）真正接到 3.9 宿主上，并提供唯一编辑入口。
 *
 * 职责边界：
 * - 只有本文件允许 import `siyuan` 与 `@/api/v2-client`（core 侧保持零宿主依赖）；
 * - `derivePayload`：原生「高级卡」对话框只传 `{blockIDs, reviewSetIDs}`，插件私有载荷必须
 *   从块属性 / 正文推导；推导不出就抛错，绝不落一张空卡；
 * - `edit`：3.9 对 `plugin:*` 卡型关闭原生双击行内编辑，这里是唯一编辑入口；只写 V2
 *   `cardSource` 实体的 `pluginData`（`getFlashcardEntity` 取 revision +
 *   `mutateFlashcardEntities` 乐观锁），绝不改用户 Markdown / 块属性。
 *
 * 与 `src/bootstrap/plugin-types-setup.ts` 的分工：那份负责 attr-qa / exam-quiz / sequence，
 * 本文件只负责域卡型，两者可独立装配。
 */

import { Dialog, showMessage } from "siyuan";
import {
    getFlashcardEntity,
    mutateFlashcardEntities,
    reconcileFlashcardSource,
    setFlashcardReviewSetMemberships,
} from "@/api/v2-client";
import {
    PLUGIN_DATA_MAX_BYTES,
    PLUGIN_DATA_VERSION,
    PluginTypeContractError,
    pluginDataByteSize,
    type FlashcardPluginEditContext,
    type FlashcardPluginTransport,
    type FlashcardTypeHost,
} from "@/api/v2-plugin-types";
import { getBlockAttrs, getBlockMarkdown } from "@/api/siyuan";
import { lvLog } from "@/libs/log";
import { tx } from "@/libs/i18n-tx";
import {
    extractAttrQaHint,
    extractCardAnswerAttr,
    extractCardQuestionAttr,
} from "@/core/block-attributes";
import { parseDelimitedQa } from "@/core/delimited-qa";
import {
    DOMAIN_CARD_TYPE_NAMES,
    normalizeCodeFillData,
    normalizeDictationData,
    normalizeHandwritingData,
    registerDomainCardTypes,
    removeDomainCardStyles,
    type CodeBlank,
    type DomainCardTypeName,
} from "@/core/domain-card-types";

let setupHostI18n: any;
const hostI18n = (): any => setupHostI18n ?? (globalThis as any)?.__lvCardsPlugin?.i18n;

/** 生产传输层：全部走 3.9 V2 接口（不新增自造字段、不做缓存） */
export function createDomainTransport(): FlashcardPluginTransport {
    return {
        mutateEntities: payload => mutateFlashcardEntities(payload as any) as any,
        reconcileSource: payload => reconcileFlashcardSource(payload) as any,
        setReviewSetMemberships: payload => setFlashcardReviewSetMemberships(payload as any) as any,
    };
}

function newOperationID(): string {
    try {
        if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
    } catch {
        // 受限环境兜底
    }
    return `lv-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function errorMessage(err: unknown): string {
    return sanitizeLvUserError(err);
}

// ---------------------------------------------------------------------------
// derivePayload：从块属性 / 正文推导三类载荷（推导不出就抛，不造空卡）
// ---------------------------------------------------------------------------

/** 围栏代码块：```lang\n...\n``` （lang 可空；body 保留原缩进） */
const FENCED_CODE_RE = /(?:^|\n)[ \t]*```([^\n`]*)\n([\s\S]*?)\n?[ \t]*```/;
const BLANK_TOKEN_RE = /\{\{([A-Za-z0-9_-]{1,64})\}\}/g;
const CODE_BLANKS_ATTR = "custom-lv-code-blanks";

function firstBlockID(blockIDs: readonly unknown[] | undefined): string {
    const ids = (blockIDs ?? []).map(id => String(id ?? "").trim()).filter(Boolean);
    if (ids.length === 0) {
        throw new PluginTypeContractError("缺少块引用，无法推导卡片数据");
    }
    return ids[0];
}

/**
 * 读代码填空的答案来源：
 * - `custom-lv-code-blanks`（专用属性，JSON：`{"b1":"答案"}` / `[{"id":"b1","answer":"x"}]` / `["x"]`）；
 * - `custom-lv-answer`（通用答案属性，JSON 数组 / 换行 / `|` 分隔，按空出现顺序匹配）；
 * - 都没有时：`{{答案}}` 里的内容本身即答案（最常见的写法）。
 * 专用属性存在但解析失败 → 抛错（配置错了要让人看见，不是静默用别的来源）。
 */
function readCodeBlankAnswers(attrs: Record<string, string>): { byID: Map<string, string>; byOrder: string[] } {
    const byID = new Map<string, string>();
    const byOrder: string[] = [];
    const rawBlanks = String(attrs[CODE_BLANKS_ATTR] ?? "").trim();
    if (rawBlanks) {
        let parsed: unknown;
        try {
            parsed = JSON.parse(rawBlanks);
        } catch {
            throw new PluginTypeContractError(`${CODE_BLANKS_ATTR} 不是合法 JSON`, [
                `收到：${rawBlanks.slice(0, 200)}`,
                "示例：{\"b1\":\"value\"} 或 [{\"id\":\"b1\",\"answer\":\"value\"}]",
            ]);
        }
        if (Array.isArray(parsed)) {
            for (const item of parsed) {
                if (item && typeof item === "object" && !Array.isArray(item)) {
                    const rec = item as Record<string, unknown>;
                    const id = String(rec.id ?? "").trim();
                    const answer = String(rec.answer ?? "");
                    if (id) byID.set(id, answer);
                    else byOrder.push(answer);
                } else {
                    byOrder.push(String(item ?? ""));
                }
            }
        } else if (parsed && typeof parsed === "object") {
            for (const [id, answer] of Object.entries(parsed as Record<string, unknown>)) {
                byID.set(id, String(answer ?? ""));
            }
        } else {
            throw new PluginTypeContractError(`${CODE_BLANKS_ATTR} 结构不支持`, ["需要 JSON 对象或数组"]);
        }
    }
    const rawAnswer = String(attrs["custom-lv-answer"] ?? "").trim();
    if (rawAnswer && byID.size === 0 && byOrder.length === 0) {
        const jsonArray = (() => {
            try {
                const parsed = JSON.parse(rawAnswer);
                return Array.isArray(parsed) ? parsed.map(item => String(item ?? "")) : null;
            } catch {
                return null;
            }
        })();
        const answers = jsonArray ?? rawAnswer.split(/\r?\n|\|/).map(line => line.trim()).filter(Boolean);
        byOrder.push(...answers);
    }
    return { byID, byOrder };
}

async function deriveDictationPayload(
    blockID: string,
    attrs: Record<string, string>,
): Promise<Record<string, unknown>> {
    const prompt = extractCardQuestionAttr(attrs);
    const answer = extractCardAnswerAttr(attrs);
    const hint = extractAttrQaHint(attrs) || undefined;
    if (prompt && answer) return { prompt, answer, hint };
    const markdown = await getBlockMarkdown(blockID);
    const parsed = parseDelimitedQa(markdown);
    if (parsed?.question && parsed.answer) {
        return { prompt: parsed.question, answer: parsed.answer, hint };
    }
    throw new PluginTypeContractError("该块没有可听写的问答内容", [
        "听写卡需要 custom-lv-question / custom-lv-answer 属性，或正文里的一行「问题 :: 答案」",
    ]);
}

async function deriveHandwritingPayload(
    blockID: string,
    attrs: Record<string, string>,
): Promise<Record<string, unknown>> {
    const prompt = extractCardQuestionAttr(attrs);
    const reference = extractCardAnswerAttr(attrs);
    if (prompt) return { prompt, reference: reference || undefined, judgement: "self" };
    const markdown = await getBlockMarkdown(blockID);
    const parsed = parseDelimitedQa(markdown);
    if (parsed?.question) {
        return { prompt: parsed.question, reference: parsed.answer || undefined, judgement: "self" };
    }
    const text = markdown.trim();
    if (text) return { prompt: text, judgement: "self" };
    throw new PluginTypeContractError("该块没有可手写的题干", [
        "手写卡需要块正文或 custom-lv-question 作为题干；可选用 custom-lv-answer 作为参考",
    ]);
}

async function deriveCodeFillPayload(
    blockID: string,
    attrs: Record<string, string>,
): Promise<Record<string, unknown>> {
    // 统一换行：kramdown 一般是 \n，但用户粘贴的 CRLF 也要能识别围栏
    const markdown = (await getBlockMarkdown(blockID)).replace(/\r\n/g, "\n");
    const match = FENCED_CODE_RE.exec(markdown);
    if (!match) {
        throw new PluginTypeContractError("该块没有围栏代码块", [
            "代码填空卡需要正文里的 ``` 代码围栏，并用 {{空ID}} 或 {{答案}} 挖空",
        ]);
    }
    const language = String(match[1] ?? "").trim().split(/\s+/).filter(Boolean)[0] ?? "";
    const body = String(match[2] ?? "");
    const answers = readCodeBlankAnswers(attrs);
    const blanks: CodeBlank[] = [];
    let index = 0;
    const code = body.replace(new RegExp(BLANK_TOKEN_RE.source, "g"), (_whole, token: string) => {
        const answer = (answers.byID.get(token) ?? answers.byOrder[index] ?? token).trim();
        index += 1;
        if (!answer) {
            throw new PluginTypeContractError(`空 {{${token}}} 没有答案`, [
                "占位内容就是答案；或用 custom-lv-code-blanks / custom-lv-answer 逐空给出答案",
            ]);
        }
        const id = `b${index}`;
        blanks.push({
            id,
            answer,
            // 代码填空默认区分大小写与空白（标识符大小写错误应判错）
            caseSensitive: true,
            ignoreWhitespace: false,
        });
        return `{{${id}}}`;
    });
    if (blanks.length === 0) {
        throw new PluginTypeContractError("代码块里没有 {{...}} 占位", [
            "用 {{答案}} 标记要填的空，例如 `const x = {{1}};`",
        ]);
    }
    return {
        title: extractCardQuestionAttr(attrs) || undefined,
        language: language || undefined,
        code,
        blanks,
    };
}

/**
 * 从块属性/正文推导域卡型 pluginData（原生高级卡对话框的 create() 入口用）。
 * 推导不出 → `PluginTypeContractError`，绝不返回空载荷。
 */
export async function deriveDomainPayload(
    typeName: DomainCardTypeName,
    blockIDs: string[],
): Promise<Record<string, unknown>> {
    if (!(DOMAIN_CARD_TYPE_NAMES as readonly string[]).includes(typeName)) {
        throw new PluginTypeContractError(`未知域卡型：${String(typeName)}`);
    }
    const primary = firstBlockID(blockIDs);
    const attrs = await getBlockAttrs(primary);
    if (typeName === "dictation") return deriveDictationPayload(primary, attrs);
    if (typeName === "code-fill") return deriveCodeFillPayload(primary, attrs);
    return deriveHandwritingPayload(primary, attrs);
}

// ---------------------------------------------------------------------------
// edit：唯一编辑入口（只写 cardSource.pluginData，乐观锁）
// ---------------------------------------------------------------------------

interface EditorField {
    key: string;
    label: string;
    value: string;
    multiline?: boolean;
    rows?: number;
    placeholder?: string;
    kind?: "text" | "select";
    options?: Array<{ value: string; label: string }>;
}

function editorFieldEl(field: EditorField): HTMLElement {
    const wrap = document.createElement("label");
    wrap.className = "b3-label";
    const title = document.createElement("div");
    title.className = "b3-label__text";
    title.textContent = field.label;
    wrap.append(title);
    if (field.kind === "select") {
        const select = document.createElement("select");
        select.className = "b3-select fn__block";
        for (const option of field.options ?? []) {
            const node = document.createElement("option");
            node.value = option.value;
            node.textContent = option.label;
            select.append(node);
        }
        select.value = field.value;
        select.setAttribute("data-lv-editor-field", field.key);
        wrap.append(select);
        return wrap;
    }
    const input = field.multiline ? document.createElement("textarea") : document.createElement("input");
    input.className = "b3-text-field fn__block";
    input.value = field.value;
    if (field.multiline) {
        (input as HTMLTextAreaElement).rows = field.rows ?? 4;
        (input as HTMLTextAreaElement).style.resize = "vertical";
    }
    if (field.placeholder) input.setAttribute("placeholder", field.placeholder);
    input.setAttribute("data-lv-editor-field", field.key);
    wrap.append(input);
    return wrap;
}

/** 把 pluginData 映射成可编辑字段（只编辑插件卡数据，不碰笔记正文） */
function buildEditorFields(typeName: DomainCardTypeName, data: Record<string, unknown>): EditorField[] {
    if (typeName === "dictation") {
        return [
            { key: "prompt", label: "提示（要听写的内容）", value: String(data.prompt ?? ""), multiline: true, rows: 2 },
            { key: "answer", label: "答案", value: String(data.answer ?? ""), multiline: true, rows: 2 },
            { key: "hint", label: "提示语（可选，点击才显示）", value: String(data.hint ?? "") },
            { key: "language", label: "朗读语言（可选，如 en-US / ja-JP）", value: String(data.language ?? "") },
            { key: "rate", label: "语速 0.5–2（可选）", value: data.rate === undefined ? "" : String(data.rate) },
        ];
    }
    if (typeName === "handwriting") {
        const judgement = data.judgement === "strokeCount" ? "strokeCount" : "self";
        return [
            { key: "prompt", label: "题干", value: String(data.prompt ?? ""), multiline: true, rows: 2 },
            { key: "reference", label: "参考（可选）", value: String(data.reference ?? ""), multiline: true, rows: 2 },
            {
                key: "judgement",
                label: "判定方式",
                value: judgement,
                kind: "select",
                options: [
                    { value: "self", label: "自评（对 / 错）" },
                    { value: "strokeCount", label: "按笔画数" },
                ],
            },
            {
                key: "strokeCount",
                label: "期望笔画数（判定方式为按笔画数时必填）",
                value: data.strokeCount === undefined ? "" : String(data.strokeCount),
            },
            { key: "guide", label: "笔顺图地址（可选，assets/ 或 http 图片）", value: String(data.guide ?? "") },
        ];
    }
    const blanks = Array.isArray(data.blanks)
        ? (data.blanks as Array<Record<string, unknown>>)
            .map(blank => `${String(blank.id ?? "")}=${String(blank.answer ?? "")}`)
            .join("\n")
        : "";
    return [
        { key: "title", label: "标题（可选）", value: String(data.title ?? "") },
        { key: "language", label: "代码语言（可选，如 ts）", value: String(data.language ?? "") },
        {
            key: "code",
            label: "代码（用 {{空ID}} 挖空）",
            value: String(data.code ?? ""),
            multiline: true,
            rows: 8,
        },
        {
            key: "blanks",
            label: "每空答案（每行一个 `空ID=答案`）",
            value: blanks,
            multiline: true,
            rows: 4,
            placeholder: "b1=value",
        },
    ];
}

function collectEditorData(typeName: DomainCardTypeName, root: HTMLElement): Record<string, unknown> {
    const read = (key: string): string => {
        const node = root.querySelector<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(
            `[data-lv-editor-field="${key}"]`,
        );
        return String(node?.value ?? "").trim();
    };
    if (typeName === "dictation") {
        return {
            prompt: read("prompt"),
            answer: read("answer"),
            hint: read("hint"),
            language: read("language"),
            rate: read("rate"),
            // textFallback 置空：由 normalize 按新内容重新派生，避免旧兜底文本和新内容不一致
            textFallback: "",
        };
    }
    if (typeName === "handwriting") {
        return {
            prompt: read("prompt"),
            reference: read("reference"),
            judgement: read("judgement") || "self",
            strokeCount: read("strokeCount"),
            guide: read("guide"),
            textFallback: "",
        };
    }
    const blanks = read("blanks")
        .split(/\r?\n/)
        .map(line => line.trim())
        .filter(Boolean)
        .map(line => {
            const sep = line.indexOf("=");
            if (sep <= 0) return { id: line, answer: "" };
            return { id: line.slice(0, sep).trim(), answer: line.slice(sep + 1) };
        });
    return {
        title: read("title"),
        language: read("language"),
        code: read("code"),
        blanks,
        textFallback: "",
    };
}

function normalizeDomainData(
    typeName: DomainCardTypeName,
    raw: Record<string, unknown>,
): Record<string, unknown> {
    if (typeName === "dictation") return normalizeDictationData(raw) as unknown as Record<string, unknown>;
    if (typeName === "handwriting") return normalizeHandwritingData(raw) as unknown as Record<string, unknown>;
    return normalizeCodeFillData(raw) as unknown as Record<string, unknown>;
}

/**
 * 打开域卡型编辑弹窗并落库（只写 cardSource.pluginData）。
 * 保存失败时保留弹窗并提示，绝不静默丢弃用户输入。
 */
export async function openDomainCardTypeEditor(
    ctx: FlashcardPluginEditContext & { typeName: DomainCardTypeName },
): Promise<void> {
    const sourceID = String(ctx.model?.source?.id ?? "").trim();
    if (!sourceID) {
        showMessage(tx(hostI18n(), "c1254_cards_0287", "未取到卡源 ID，无法编辑该卡（可能是原生草稿预览）"), 5000, "error");
        return;
    }

    const entity = await getFlashcardEntity({ entityType: "cardSource", entityID: sourceID });
    const revision = entity?.revision;
    if (!entity?.found || !revision || revision.deleted) {
        showMessage(tx(hostI18n(), "c1254_cards_0288", "卡源不存在或已删除，无法编辑"), 5000, "error");
        return;
    }
    const payload = (revision.payload ?? {}) as Record<string, unknown>;
    const data = (payload.pluginData ?? {}) as Record<string, unknown>;
    const revisionID = String(revision.revisionID ?? "").trim();
    if (!revisionID) {
        // 没有 revisionID 就无法乐观锁：宁可拒绝保存，也不盲写覆盖别人的修改
        showMessage(tx(hostI18n(), "c1254_cards_0289", "卡源缺少 revision，无法安全保存（请刷新后重试）"), 5000, "error");
        return;
    }

    const dialog = new Dialog({
        title: "编辑卡片（仅修改插件卡数据，不改笔记原文）",
        width: "560px",
        content: "<div class='b3-dialog__content'></div>",
    });
    const content = dialog.element.querySelector<HTMLElement>(".b3-dialog__content") ?? dialog.element;
    content.replaceChildren();
    const tip = document.createElement("div");
    tip.className = "ft__on-surface b3-label__text";
    tip.textContent = `卡型：${ctx.typeName} · 数据版本 v${PLUGIN_DATA_VERSION} · 上限 ${Math.round(PLUGIN_DATA_MAX_BYTES / 1024)} KiB`;
    content.append(tip);
    for (const field of buildEditorFields(ctx.typeName, data)) content.append(editorFieldEl(field));

    const footer = document.createElement("div");
    footer.className = "fn__flex";
    footer.style.justifyContent = "flex-end";
    footer.style.gap = "8px";
    footer.style.marginTop = "12px";
    const cancel = document.createElement("button");
    cancel.className = "b3-button b3-button--cancel";
    cancel.textContent = "取消";
    cancel.addEventListener("click", () => dialog.destroy());
    const save = document.createElement("button");
    save.className = "b3-button b3-button--text";
    save.textContent = "保存";
    footer.append(cancel, save);
    content.append(footer);

    save.addEventListener("click", () => {
        void (async () => {
            save.disabled = true;
            try {
                const nextData = normalizeDomainData(ctx.typeName, collectEditorData(ctx.typeName, content));
                const size = pluginDataByteSize(nextData);
                if (size > PLUGIN_DATA_MAX_BYTES) {
                    throw new PluginTypeContractError("卡片数据超过上限", [
                        `当前 ${size} 字节，上限 ${PLUGIN_DATA_MAX_BYTES} 字节（原生约束①）`,
                    ]);
                }
                await mutateFlashcardEntities({
                    operationID: newOperationID(),
                    mutations: [{
                        entityType: "cardSource",
                        entityID: sourceID,
                        // 乐观锁：别人先改了同一卡源时这里会失败，而不是盲写覆盖
                        expectedRevisionID: revisionID,
                        updatedAt: Date.now(),
                        deleted: false,
                        payload: {
                            ...payload,
                            // 只覆盖插件数据；sourceType / 命名空间 / 版本 / 引用一律原样保留
                            pluginNamespace: payload.pluginNamespace,
                            pluginDataVersion: payload.pluginDataVersion ?? PLUGIN_DATA_VERSION,
                            pluginData: nextData,
                        },
                    }],
                });
                // 模板未变时 reconcile 等于 no-op；失败只记日志，不影响已保存的 pluginData
                await reconcileFlashcardSource({
                    operationID: newOperationID(),
                    sourceID,
                    updatedAt: Date.now(),
                }).catch(err => {
                    lvLog("warn", `[domain-card-types] reconcile after edit skipped: ${errorMessage(err)}`);
                });
                dialog.destroy();
                showMessage(tx(hostI18n(), "c1254_cards_0290", "已保存，下次显示该卡时生效"), 3000);
            } catch (err) {
                save.disabled = false;
                showMessage(tx(hostI18n(), "c1254_cards_0291", "保存失败：${message}", { message: errorMessage(err) }), 6000, "error");
            }
        })();
    });
}

// ---------------------------------------------------------------------------
// 宿主装配
// ---------------------------------------------------------------------------

export interface DomainTypesSetupHost {
    name?: string;
    i18n?: any;
    disposerRegistry?: { register: (fn: () => void) => void };
    registerFlashcardType?: (registration: unknown) => unknown;
}

/**
 * 注册三类域卡型（幂等：disposer 交宿主 disposerRegistry 统一回收）。
 * 返回是否真正注册成功；<3.9 宿主静默跳过（返回 false），注册异常可见提示 + 日志，绝不吞。
 */
export function setupDomainFlashcardTypes(plugin: DomainTypesSetupHost | null | undefined): boolean {
    if (!plugin || typeof plugin.registerFlashcardType !== "function") {
        return false;
    }
    setupHostI18n = plugin.i18n ?? setupHostI18n;
    try {
        const { dispose, registered } = registerDomainCardTypes(plugin as FlashcardTypeHost, {
            transport: createDomainTransport(),
            openEditor: ctx => openDomainCardTypeEditor(ctx),
            derivePayload: (typeName, blockIDs) => deriveDomainPayload(typeName, blockIDs),
        });
        plugin.disposerRegistry?.register(() => {
            try {
                dispose();
            } finally {
                // 卸载必清域卡型 <style>：只清插件自己注入的节点，不碰用户/宿主样式。
                removeDomainCardStyles();
            }
        });
        lvLog("info", `[domain-card-types] registered ${registered.length} types: ${registered.join(", ")}`);
        return registered.length > 0;
    } catch (err) {
        const message = errorMessage(err);
        lvLog("error", `[domain-card-types] registration failed: ${message}`);
        showMessage(tx(plugin?.i18n ?? setupHostI18n, "c1254_cards_0292", "小驴域卡型注册失败：${message}", { message }), 8000, "error");
        return false;
    }
}
