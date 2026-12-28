/**
 * 3.9 原生插件卡型（`plugin.registerFlashcardType`）装配层。
 *
 * 职责边界：
 * - 只做「把 `src/api/v2-plugin-types.ts` 的注册对象接到 3.9 宿主上」+ 提供 edit() 弹窗；
 * - 不改用户 Markdown：edit() 只写卡源 pluginData（V2 实体），不碰块内容与块属性；
 * - 全链路可逆：onload 注册、disposerRegistry 在 onunload/uninstall 时反注册，绝不残留。
 *
 * 为什么 edit() 必须自己实现：3.9 对 `plugin:*` 卡型关闭了原生双击行内编辑与原生草稿预览
 * （bundle 里 `xr=fr.value.startsWith("plugin:")` 直接禁用「预览」按钮），registration.edit
 * 是唯一编辑入口；不提供就等于这三类卡只能新建不能改。
 */

import { Dialog, showMessage } from "siyuan";
import {
    getFlashcardEntity,
    mutateFlashcardEntities,
    reconcileFlashcardSource,
    setFlashcardReviewSetMemberships,
} from "@/api/v2-client";
import {
    LV_PLUGIN_TYPE_NAMES,
    PLUGIN_DATA_VERSION,
    PluginTypeContractError,
    isLvPluginSourceType,
    normalizeAttrQaData,
    normalizeExamQuizData,
    normalizeSequenceData,
    pluginDataByteSize,
    PLUGIN_DATA_MAX_BYTES,
    registerLvFlashcardTypes,
    type FlashcardPluginEditContext,
    type FlashcardPluginTransport,
    type LvPluginTypeName,
} from "@/api/v2-plugin-types";
import { lvLog } from "@/libs/log";
import { tx } from "@/libs/i18n-tx";
import { setupDomainFlashcardTypes } from "@/bootstrap/domain-card-types-setup";
import { getBlockAttrs, getBlockMarkdown } from "@/api/siyuan";
import {
    extractAttrQaBidi,
    extractAttrQaHint,
    extractAttrQaSubtype,
    extractCardAnswerAttr,
    extractCardQuestionAttr,
} from "@/core/block-attributes";
import { parseSequenceCard } from "@/core/sequence-card";
import { parseInteractiveQuiz } from "@/core/quiz-interactive";

let setupHostI18n: any;
const hostI18n = (): any => setupHostI18n ?? (globalThis as any)?.__lvCardsPlugin?.i18n;

/** 生产传输层：全部走 3.9 V2 接口（不新增自造字段） */
function createTransport(): FlashcardPluginTransport {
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

interface EditorField {
    key: string;
    label: string;
    value: string;
    multiline?: boolean;
    placeholder?: string;
}

function fieldEl(field: EditorField): HTMLElement {
    const wrap = document.createElement("label");
    wrap.className = "b3-label";
    const title = document.createElement("div");
    title.className = "b3-label__text";
    title.textContent = field.label;
    wrap.append(title);
    const input = field.multiline ? document.createElement("textarea") : document.createElement("input");
    input.className = "b3-text-field fn__block";
    input.value = field.value;
    if (field.multiline) {
        (input as HTMLTextAreaElement).rows = 3;
        (input as HTMLTextAreaElement).style.resize = "vertical";
    }
    if (field.placeholder) input.setAttribute("placeholder", field.placeholder);
    input.setAttribute("data-lv-editor-field", field.key);
    wrap.append(input);
    return wrap;
}

/** 按卡型把 pluginData 映射成可编辑字段（只编辑插件卡数据，不碰笔记正文） */
function buildFields(typeName: LvPluginTypeName, data: Record<string, unknown>): EditorField[] {
    if (typeName === "attr-qa") {
        return [
            { key: "question", label: "问题", value: String(data.question ?? ""), multiline: true },
            { key: "answer", label: "答案", value: String(data.answer ?? ""), multiline: true },
            { key: "hint", label: "提示（可选）", value: String(data.hint ?? ""), placeholder: "复习时显示在问题下方" },
        ];
    }
    if (typeName === "exam-quiz") {
        const answerKeys = Array.isArray(data.answerKeys) ? (data.answerKeys as string[]).join("、") : "";
        return [
            { key: "stem", label: "题干", value: String(data.stem ?? ""), multiline: true },
            { key: "answerKeys", label: "正确答案", value: answerKeys, placeholder: "选择题填选项号，如 A、C；判断题填 true 或 false" },
            { key: "analysis", label: "解析（可选）", value: String(data.analysis ?? ""), multiline: true },
        ];
    }
    const items = Array.isArray(data.items)
        ? (data.items as Array<Record<string, unknown>>).map(item => String(item.text ?? "")).join("\n")
        : "";
    return [
        { key: "title", label: "标题（可选）", value: String(data.title ?? "") },
        { key: "items", label: "要点（每行一条，顺序即阶梯顺序）", value: items, multiline: true },
    ];
}

function collectFields(
    typeName: LvPluginTypeName,
    root: HTMLElement,
    base: Record<string, unknown>,
): Record<string, unknown> {
    const read = (key: string): string => {
        const el = root.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[data-lv-editor-field="${key}"]`);
        return (el?.value ?? "").trim();
    };
    if (typeName === "attr-qa") {
        return { ...base, question: read("question"), answer: read("answer"), hint: read("hint"), textFallback: "" };
    }
    if (typeName === "exam-quiz") {
        const keys = read("answerKeys").split(/[、,，\s]+/).map(key => key.trim()).filter(Boolean);
        const payload: Record<string, unknown> = {
            ...base,
            stem: read("stem"),
            answerKeys: keys,
            analysis: read("analysis"),
            textFallback: "",
        };
        if (base.kind === "judge") {
            payload.judgeAnswer = keys[0] === "true" ? true : keys[0] === "false" ? false : undefined;
        }
        return payload;
    }
    const items = read("items").split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    return {
        ...base,
        title: read("title"),
        items: items.map((text, index) => ({ id: `item-${index}`, text })),
        textFallback: "",
    };
}

function normalizeForType(typeName: LvPluginTypeName, raw: Record<string, unknown>): Record<string, unknown> {
    if (typeName === "attr-qa") return normalizeAttrQaData(raw) as unknown as Record<string, unknown>;
    if (typeName === "exam-quiz") return normalizeExamQuizData(raw) as unknown as Record<string, unknown>;
    return normalizeSequenceData(raw) as unknown as Record<string, unknown>;
}

/**
 * 打开插件卡型编辑弹窗并落库（只写 cardSource.pluginData）。
 * 失败时保留弹窗并提示，绝不静默丢弃用户输入。
 */
export async function openPluginTypeEditor(ctx: FlashcardPluginEditContext & { typeName: LvPluginTypeName }): Promise<void> {
    const sourceID = String(ctx.model?.source?.id ?? "").trim();
    if (!sourceID) {
        showMessage(tx(hostI18n(), "c1254_cards_0287", "未取到卡源 ID，无法编辑该卡（可能是原生草稿预览）"), 5000, "error");
        return;
    }
    if (!isLvPluginSourceType(ctx.sourceType)) {
        showMessage(tx(hostI18n(), "c1254_cards_0293", "不是小驴插件卡型：${sourceType}", { sourceType: ctx.sourceType }), 5000, "error");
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
    for (const field of buildFields(ctx.typeName, data)) content.append(fieldEl(field));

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
                const raw = collectFields(ctx.typeName, content, data);
                const nextData = normalizeForType(ctx.typeName, raw);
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
                        expectedRevisionID: revision.revisionID,
                        updatedAt: Date.now(),
                        deleted: false,
                        payload: {
                            ...payload,
                            // 只覆盖插件数据，sourceType/插件命名空间/引用一律原样保留
                            pluginNamespace: payload.pluginNamespace,
                            pluginDataVersion: payload.pluginDataVersion ?? PLUGIN_DATA_VERSION,
                            pluginData: nextData,
                        },
                    }],
                });
                // 数据变更后按 static 模板回收/补齐卡片（模板未变时等于 no-op）
                await reconcileFlashcardSource({
                    operationID: newOperationID(),
                    sourceID,
                    updatedAt: Date.now(),
                }).catch(err => {
                    lvLog("warn", `[plugin-types] reconcile after edit skipped: ${err instanceof Error ? err.message : String(err)}`);
                });
                dialog.destroy();
                showMessage(tx(hostI18n(), "c1254_cards_0290", "已保存，下次显示该卡时生效"), 3000);
            } catch (err) {
                save.disabled = false;
                const message = err instanceof Error ? err.message : String(err);
                showMessage(tx(hostI18n(), "c1254_cards_0291", "保存失败：${message}", { message }), 6000, "error");
            }
        })();
    });
}

export interface PluginTypesSetupHost {
    i18n?: any;
    disposerRegistry?: { register: (fn: () => void) => void };
    name?: string;
    registerFlashcardType?: (registration: any) => unknown;
}

/**
 * 从块内容/块属性推导 pluginData：原生「高级卡」对话框只给 blockIDs，
 * 没有这一步就等于「选了小驴卡型却建不出卡」。
 *
 * 复用既有纯解析核心（不新增解析分支、不读用户 Markdown 之外的隐藏状态）：
 * - attr-qa：读块属性 custom-lv-question / custom-lv-answer（Alt+Q 的落盘位置）；
 * - exam-quiz：parseInteractiveQuiz 解析选择题/判断题（题干、选项、解析）；
 * - sequence：parseSequenceCard 切分列表/超级块要点。
 * 推导不出结构化数据时直接报错并给出下一步动作，绝不落一张空卡。
 */
async function derivePluginPayload(typeName: LvPluginTypeName, blockIDs: string[]): Promise<Record<string, unknown>> {
    const primary = blockIDs[0];
    if (!primary) {
        throw new PluginTypeContractError("缺少块引用，无法推导卡片数据");
    }
    const attrs = await getBlockAttrs(primary);
    const title = extractCardQuestionAttr(attrs);

    if (typeName === "attr-qa") {
        const question = title;
        const answer = extractCardAnswerAttr(attrs);
        if (!question || !answer) {
            throw new PluginTypeContractError("该块没有问答属性", [
                "请先用 Alt+Q 为块添加问答（custom-lv-question / custom-lv-answer）后再选此卡型",
            ]);
        }
        return {
            question,
            answer,
            hint: extractAttrQaHint(attrs) || undefined,
            subtype: extractAttrQaSubtype(attrs) ?? undefined,
            bidi: extractAttrQaBidi(attrs),
        };
    }

    const markdown = await getBlockMarkdown(primary);

    if (typeName === "sequence") {
        const parsed = parseSequenceCard(markdown, title, primary);
        if (parsed.items.length < 2) {
            throw new PluginTypeContractError("该块没有可切分的列表阶梯", [
                "列表阶梯卡需要列表或超级块中的至少 2 个要点",
            ]);
        }
        return {
            title: parsed.questionTitle || undefined,
            items: parsed.items.map((item, index) => ({
                id: item.id || `item-${index}`,
                text: item.cleanText,
                blockID: primary,
            })),
        };
    }

    const quiz = parseInteractiveQuiz({ markdown, attrs });
    if (quiz.kind === "choice" && quiz.options.length >= 2) {
        return {
            kind: quiz.isMultiple ? "multiple" : "single",
            stem: quiz.stem || title,
            options: quiz.options.map(option => ({ key: option.key, text: option.text, correct: option.isAnswer })),
            analysis: quiz.analysis || undefined,
            examRef: { blockID: primary },
        };
    }
    if (quiz.kind === "judge" && quiz.judgeAnswer !== null) {
        return {
            kind: "judge",
            stem: quiz.stem || title,
            judgeAnswer: quiz.judgeAnswer,
            analysis: quiz.analysis || undefined,
            examRef: { blockID: primary },
        };
    }
    throw new PluginTypeContractError("该块不是可识别的真题", [
        "考试真题卡需要能从块内容解析出选择题选项或判断题答案；也可在考试页/题库创建后再复习",
    ]);
}

/**
 * 注册三类一等公民卡型（幂等：重复调用先反注册旧的）。
 * 返回是否真正注册成功，便于启动日志与验收断言。
 */
export function setupPluginFlashcardTypes(plugin: PluginTypesSetupHost | null | undefined): boolean {
    if (!plugin || typeof plugin.registerFlashcardType !== "function") {
        // <3.9 或测试宿主：静默跳过，绝不假装注册成功
        return false;
    }
    setupHostI18n = plugin.i18n ?? setupHostI18n;
    try {
        const dispose = registerLvFlashcardTypes(plugin, {
            transport: createTransport(),
            openEditor: ctx => openPluginTypeEditor(ctx),
            derivePayload: (typeName, blockIDs) => derivePluginPayload(typeName, blockIDs),
        });
        plugin.disposerRegistry?.register(dispose);
        // WO-13：领域卡型（听写 / 手写 / 代码填空）单独注册，互不牵连——核心三型失败不会
        // 连坐域卡型，域卡型失败也不会回滚已完成的核心注册（各自内部自带回滚）。
        let domainOK = false;
        try {
            domainOK = setupDomainFlashcardTypes(plugin);
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            lvLog("error", `[plugin-types] domain card types registration failed: ${message}`);
        }
        lvLog("info", `[plugin-types] registered ${LV_PLUGIN_TYPE_NAMES.length} core + ${domainOK ? "3" : "0"} domain flashcard types`);
        return true;
    } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        lvLog("error", `[plugin-types] registration failed: ${message}`);
        showMessage(tx(plugin?.i18n ?? setupHostI18n, "c1254_cards_0294", "小驴卡型注册失败：${message}", { message }), 8000, "error");
        return false;
    }
}
