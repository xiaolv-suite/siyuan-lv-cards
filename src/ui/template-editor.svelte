<script module lang="ts">
    import { sanitizeLvUserError } from "@/libs/lv-notice-kit";
    /**
     * 可视化 CardSchema / CardTemplate 设计器（WO-13 轨 B）。
     *
     * 存储契约（只读写 V2 实体，绝不动用户块与块属性）：
     * - cardSchema `{ id, name, fields[] }`；cardTemplate `{ id, schemaID, name, frontSpec, backSpec, generationRule? }`。
     * - frontSpec/backSpec 沿用 3.9 原生 `{ side, type: "block" }`，本编辑器在其上追加 `fields[]`（字段映射）
     *   与 `prefix/suffix`（静态文案）；未知键原样保留，避免编辑器把宿主写入的其它配置吞掉。
     *
     * 本组件是纯 UI + 纯逻辑：不 import `siyuan`、不发请求、不落盘；写入由调用方 `onSave(payload)` 负责。
     * `payload.changes` 来自 `diffDraft(已保存快照, 当前草稿)`，可直接用于操作日志。
     *
     * 只编辑模板（props.schema 缺省）：草稿里的 `schema` 是空壳（id/name/fields 全空），
     * `validateTemplateDraft` 见到空壳就跳过字段/映射规则，调用方应据此跳过 cardSchema 写入。
     */

    /** 组件实例标题 id 自增（同页多个设计器时 aria-labelledby 仍唯一）。 */
    let templateEditorUID = 0;

    export const TEMPLATE_FIELD_TYPES = ["text", "block", "image", "audio", "code"] as const;
    export type TemplateFieldType = (typeof TEMPLATE_FIELD_TYPES)[number];

    /** 3.9 原生 `generationRule.mode` 合法取值；未设置表示沿用宿主默认。 */
    export const TEMPLATE_GENERATION_MODES = ["static", "auto", "dynamic"] as const;

    /** 与 docs 视觉规范的窄屏断点一致：≤780px 预览改为上下堆叠。 */
    export const TEMPLATE_EDITOR_STACK_BREAKPOINT = 780;

    export const TTS_RATE_MIN = 0.5;
    export const TTS_RATE_MAX = 2;
    export const TTS_PITCH_MIN = 0;
    export const TTS_PITCH_MAX = 2;

    export const TTS_LANGUAGES = ["auto", "zh-CN", "zh-TW", "en-US", "ja-JP", "ko-KR"] as const;

    /** 预览最小净化白名单：只保留排版语义标签，脚本/表单/嵌入类一律丢弃。 */
    export const TEMPLATE_PREVIEW_ALLOWED_TAGS = [
        "b", "i", "u", "code", "pre", "br", "p", "div", "span", "img", "details", "summary",
        "ol", "ul", "li", "sub", "sup", "kbd", "mark", "table", "thead", "tbody", "tr", "td", "th",
    ] as const;

    export const TEMPLATE_PREVIEW_ALLOWED_ATTRS = ["class", "style", "src", "href", "alt", "title"] as const;

    export type TemplatePreviewSide = "front" | "back";
    export type TemplatePreviewScope = "both" | TemplatePreviewSide;

    export interface TemplateEditorTts {
        language: string;
        rate: number;
        pitch: number;
    }

    export interface TemplateEditorField {
        id: string;
        name: string;
        type: string;
        required?: boolean;
        tts?: { language?: string; rate?: number; pitch?: number };
    }

    export interface TemplateEditorSchema {
        id: string;
        name: string;
        fields: TemplateEditorField[];
    }

    export interface TemplateEditorTemplate {
        id: string;
        schemaID: string;
        name: string;
        frontSpec: Record<string, unknown>;
        backSpec: Record<string, unknown>;
        generationRule?: Record<string, unknown>;
        enabled?: boolean;
    }

    export interface TemplateEditorDraft {
        schema: TemplateEditorSchema;
        template: TemplateEditorTemplate;
        ttsByField: Record<string, TemplateEditorTts>;
    }

    export interface TemplateEditorSavePayload extends TemplateEditorDraft {
        /** 相对最后一次已保存快照的变更描述（空数组 = 无变更）。 */
        changes: string[];
    }

    export interface TemplateEditorSample {
        frontHtml?: string;
        backHtml?: string;
        note?: string;
    }

    export interface TemplateEditorProps {
        i18n?: Record<string, any>;
        labels?: Record<string, string | undefined>;
        /** 缺省 undefined = 只编辑模板，不编辑字段结构。 */
        schema?: TemplateEditorSchema;
        templates: TemplateEditorTemplate[];
        sample?: TemplateEditorSample;
        busy?: boolean;
        onSave: (payload: TemplateEditorSavePayload) => Promise<void> | void;
        onClose?: () => void;
        /** 注入后才显示「朗读预览」：只在点击时调用，绝不自动播报。
         *  第三个参数是该字段「当前草稿」里的分面 TTS 参数（语言/语速/音高），
         *  宿主据此创建 TTS 会话；未配置时为 undefined（按默认参数朗读）。 */
        onSpeak?: (fieldID: string, text: string, tts?: Partial<TemplateEditorTts>) => void;
    }

    export interface TemplateEditorDraftInput {
        schema?: TemplateEditorSchema | null;
        template?: TemplateEditorTemplate | null;
        ttsByField?: Record<string, Partial<TemplateEditorTts> | null | undefined> | null;
    }

    export type TemplateDraftIssueScope = "template" | "schema" | "field" | "mapping" | "generation" | "tts";

    export interface TemplateDraftIssue {
        scope: TemplateDraftIssueScope;
        message: string;
        fieldID?: string;
        side?: TemplatePreviewSide;
    }

    const PREVIEW_ALLOWED_TAG_SET = new Set<string>(TEMPLATE_PREVIEW_ALLOWED_TAGS);
    const PREVIEW_ALLOWED_ATTR_SET = new Set<string>(TEMPLATE_PREVIEW_ALLOWED_ATTRS);
    /** 危险元素整棵删除（连内容一起），不留在预览里冒充文字。 */
    const PREVIEW_DROP_TAGS = new Set<string>([
        "script", "style", "iframe", "object", "embed", "link", "meta", "base", "form", "input",
        "textarea", "select", "option", "button", "svg", "math", "template", "noscript", "frame", "frameset",
    ]);

    // ---- 通用小工具 ----

    function asRecord(value: unknown): Record<string, unknown> {
        return value && typeof value === "object" && !Array.isArray(value)
            ? { ...(value as Record<string, unknown>) }
            : {};
    }

    function asString(value: unknown, fallback = ""): string {
        if (typeof value === "string") return value;
        if (typeof value === "number" && Number.isFinite(value)) return String(value);
        return fallback;
    }

    /** 空白骨架：非有限数/空串回落 fallback，再做区间 clamp（TTS 输入的最小纠偏）。 */
    function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
        if (value === null || value === undefined || value === "") return fallback;
        const num = typeof value === "number" ? value : Number(value);
        if (!Number.isFinite(num)) return fallback;
        return Math.min(max, Math.max(min, num));
    }

    function normalizeFieldType(value: unknown): TemplateFieldType {
        const raw = asString(value, "").trim().toLowerCase();
        return (TEMPLATE_FIELD_TYPES as readonly string[]).includes(raw) ? (raw as TemplateFieldType) : "text";
    }

    /** 读取 spec 上的字段映射（兼容字符串数组与 `{id}` 对象数组两种既有写法）。 */
    function readSpecFieldIDs(spec: unknown): string[] {
        const record = asRecord(spec);
        const raw = Array.isArray(record.fields) ? record.fields : [];
        const ids: string[] = [];
        for (const entry of raw) {
            const id = typeof entry === "string" ? entry.trim() : asString(asRecord(entry).id, "").trim();
            if (id && !ids.includes(id)) ids.push(id);
        }
        return ids;
    }

    function escapeHtml(text: string): string {
        return String(text ?? "")
            .replace(/&/g, "&amp;")
            .replace(/</g, "&lt;")
            .replace(/>/g, "&gt;")
            .replace(/"/g, "&quot;")
            .replace(/'/g, "&#39;");
    }

    /** 键序稳定的序列化：用于比较未知 spec 片段，避免键序差异被误判成变更。 */
    function stableKey(value: unknown): string {
        if (value === undefined) return "undefined";
        if (!value || typeof value !== "object") return JSON.stringify(value) ?? "null";
        if (Array.isArray(value)) return `[${value.map(stableKey).join(",")}]`;
        const record = value as Record<string, unknown>;
        return `{${Object.keys(record).sort().map(key => `${JSON.stringify(key)}:${stableKey(record[key])}`).join(",")}}`;
    }

    function deepClone<T>(value: T): T {
        if (value === undefined || value === null) return value;
        // 草稿只含 JSON 可表达的字面量（数字/字符串/布尔/数组/对象），JSON 往返足够且确定。
        return JSON.parse(JSON.stringify(value)) as T;
    }

    function describeValue(value: unknown): string {
        const text = asString(value, "").trim();
        return text || "（空）";
    }

    function describeNumber(value: unknown): string {
        const num = typeof value === "number" ? value : Number(value);
        return Number.isFinite(num) ? String(num) : "（空）";
    }

    function fieldLabelFor(field: Record<string, unknown>, index: number): string {
        const name = asString(field.name, "").trim();
        return name || asString(field.id, "").trim() || `第 ${index + 1} 个字段`;
    }

    // ---- 归一化 ----

    function normalizeTts(raw: unknown, fallback?: unknown): TemplateEditorTts {
        const record = asRecord(raw);
        const base = asRecord(fallback);
        const language = asString(record.language, "").trim() || asString(base.language, "").trim() || "auto";
        return {
            language,
            rate: clampNumber(
                record.rate === undefined ? base.rate : record.rate,
                TTS_RATE_MIN, TTS_RATE_MAX,
                clampNumber(base.rate, TTS_RATE_MIN, TTS_RATE_MAX, 1),
            ),
            pitch: clampNumber(
                record.pitch === undefined ? base.pitch : record.pitch,
                TTS_PITCH_MIN, TTS_PITCH_MAX,
                clampNumber(base.pitch, TTS_PITCH_MIN, TTS_PITCH_MAX, 1),
            ),
        };
    }

    function normalizeSpec(raw: unknown, side: TemplatePreviewSide): Record<string, unknown> {
        const record = asRecord(raw);
        return {
            ...record,
            side: asString(record.side, "").trim() || side,
            type: asString(record.type, "").trim() || "block",
            fields: readSpecFieldIDs(record),
            prefix: asString(record.prefix, ""),
            suffix: asString(record.suffix, ""),
        };
    }

    function normalizeSchema(raw: unknown): TemplateEditorSchema {
        const record = asRecord(raw);
        const rawFields = Array.isArray(record.fields) ? record.fields : [];
        const seen = new Set<string>();
        const fields: TemplateEditorField[] = [];
        rawFields.forEach((entry, index) => {
            const field = asRecord(entry);
            let id = asString(field.id, "").trim() || `field-${index + 1}`;
            while (seen.has(id)) id = `${id}-${index + 1}`;
            seen.add(id);
            const normalized: TemplateEditorField = {
                id,
                name: asString(field.name, ""),
                type: normalizeFieldType(field.type),
                required: Boolean(field.required),
            };
            if (field.tts && typeof field.tts === "object") normalized.tts = { ...(field.tts as TemplateEditorField["tts"]) };
            fields.push(normalized);
        });
        return { id: asString(record.id, "").trim(), name: asString(record.name, ""), fields };
    }

    function normalizeTemplate(raw: unknown): TemplateEditorTemplate {
        const record = asRecord(raw);
        const generationRule = asRecord(record.generationRule);
        const template: TemplateEditorTemplate = {
            id: asString(record.id, "").trim(),
            schemaID: asString(record.schemaID, "").trim(),
            name: asString(record.name, ""),
            frontSpec: normalizeSpec(record.frontSpec, "front"),
            backSpec: normalizeSpec(record.backSpec, "back"),
            enabled: record.enabled === undefined ? true : Boolean(record.enabled),
        };
        if (Object.keys(generationRule).length > 0) template.generationRule = generationRule;
        return template;
    }

    /**
     * 把宿主传入的实体形状整理成可编辑草稿。
     * TTS 从「字段自带 tts」或「input.ttsByField」取值；越界数字在这里 clamp 到合法区间（用户手输的越界值仍会被校验拦下）。
     */
    export function normalizeDraft(input: TemplateEditorDraftInput): TemplateEditorDraft {
        const template = normalizeTemplate(input?.template ?? null);
        const schema = normalizeSchema(input?.schema ?? null);
        const ttsByField: Record<string, TemplateEditorTts> = {};
        for (const field of schema.fields) {
            ttsByField[field.id] = normalizeTts(input?.ttsByField?.[field.id] ?? null, field.tts ?? null);
        }
        return { schema, template, ttsByField };
    }

    /** 深拷贝草稿；`resetDraft` 与「保存成功后的新快照」都走这里，保证与当前对象的引用彻底断开。 */
    export function cloneDraft(base: TemplateEditorDraft | null | undefined): TemplateEditorDraft {
        if (!base) return normalizeDraft({ template: null });
        return {
            schema: deepClone(base.schema),
            template: deepClone(base.template),
            ttsByField: deepClone(base.ttsByField ?? {}),
        };
    }

    /** 还原到最后一次已保存快照（纯深拷贝，不做归一化 ⇒ 与快照逐键相等，diff 必为空）。 */
    export function resetDraft(base: TemplateEditorDraft | null | undefined): TemplateEditorDraft {
        return cloneDraft(base);
    }

    // ---- 校验 ----

    /**
     * 结构化校验：UI 用它把错误落到具体控件（aria-invalid），`validateTemplateDraft` 只取文案。
     *
     * 「只编辑模板」判定：schema 的 id/name 与 fields 全空 ⇒ 空壳，跳过字段数量、字段名、映射引用与 schemaID 比对。
     */
    export function collectDraftIssues(draft: TemplateEditorDraft | null | undefined): TemplateDraftIssue[] {
        const issues: TemplateDraftIssue[] = [];
        const templateRecord = asRecord(draft?.template);
        if (Object.keys(templateRecord).length === 0) {
            return [{ scope: "template", message: "模板数据缺失，无法保存" }];
        }
        const schemaRecord = asRecord(draft?.schema);
        const rawFields = Array.isArray(schemaRecord.fields) ? schemaRecord.fields : [];
        const fields = rawFields.map(entry => asRecord(entry));
        const schemaID = asString(schemaRecord.id, "").trim();
        const schemaName = asString(schemaRecord.name, "").trim();
        const schemaManaged = fields.length > 0 || Boolean(schemaID) || Boolean(schemaName);

        if (!asString(templateRecord.name, "").trim()) {
            issues.push({ scope: "template", message: "模板名称不能为空" });
        }
        const templateSchemaID = asString(templateRecord.schemaID, "").trim();
        if (schemaID && templateSchemaID && schemaID !== templateSchemaID) {
            issues.push({ scope: "schema", message: "模板所属字段结构（schemaID）与当前字段结构不一致" });
        }

        if (schemaManaged) {
            if (!schemaName) issues.push({ scope: "schema", message: "字段结构名称不能为空" });
            if (fields.length === 0) issues.push({ scope: "schema", message: "至少需要 1 个字段" });

            const seenIds = new Set<string>();
            const seenNames = new Set<string>();
            fields.forEach((field, index) => {
                const id = asString(field.id, "").trim();
                const name = asString(field.name, "").trim();
                const label = fieldLabelFor(field, index);
                if (!id) {
                    issues.push({ scope: "field", message: `字段「${label}」缺少 ID`, fieldID: "" });
                } else if (seenIds.has(id)) {
                    issues.push({ scope: "field", message: `字段 ID「${id}」重复`, fieldID: id });
                }
                seenIds.add(id);
                if (!name) {
                    issues.push({ scope: "field", message: `字段「${label}」名称不能为空`, fieldID: id });
                } else if (seenNames.has(name)) {
                    issues.push({ scope: "field", message: `字段名称「${name}」重复`, fieldID: id });
                }
                if (name) seenNames.add(name);
                const type = asString(field.type, "").trim();
                if (!(TEMPLATE_FIELD_TYPES as readonly string[]).includes(type)) {
                    issues.push({
                        scope: "field",
                        message: `字段「${label}」的类型「${type || "（空）"}」不在支持范围（${TEMPLATE_FIELD_TYPES.join(" / ")}）`,
                        fieldID: id,
                    });
                }
            });

            const known = new Set(fields.map(field => asString(field.id, "").trim()).filter(Boolean));
            for (const side of ["front", "back"] as const) {
                const spec = side === "front" ? templateRecord.frontSpec : templateRecord.backSpec;
                for (const ref of readSpecFieldIDs(spec)) {
                    if (known.has(ref)) continue;
                    issues.push({
                        scope: "mapping",
                        message: `${side === "front" ? "正面" : "背面"}映射引用了不存在的字段「${ref}」`,
                        side,
                    });
                }
            }
        }

        const generationRule = asRecord(templateRecord.generationRule);
        if (Object.prototype.hasOwnProperty.call(generationRule, "mode")) {
            const mode = asString(generationRule.mode, "").trim();
            if (!(TEMPLATE_GENERATION_MODES as readonly string[]).includes(mode)) {
                issues.push({
                    scope: "generation",
                    message: `generationRule.mode 只能是 ${TEMPLATE_GENERATION_MODES.join(" / ")}（当前：${mode || "（空）"}）`,
                });
            }
        }

        const ttsByField = asRecord(draft?.ttsByField);
        fields.forEach((field, index) => {
            const id = asString(field.id, "").trim();
            const entry = asRecord(ttsByField[id]);
            if (Object.keys(entry).length === 0) return;
            const label = fieldLabelFor(field, index);
            const rate = typeof entry.rate === "number" ? entry.rate : Number(entry.rate);
            if (!Number.isFinite(rate) || rate < TTS_RATE_MIN || rate > TTS_RATE_MAX) {
                issues.push({ scope: "tts", message: `字段「${label}」的语速必须在 ${TTS_RATE_MIN}–${TTS_RATE_MAX} 之间`, fieldID: id });
            }
            const pitch = typeof entry.pitch === "number" ? entry.pitch : Number(entry.pitch);
            if (!Number.isFinite(pitch) || pitch < TTS_PITCH_MIN || pitch > TTS_PITCH_MAX) {
                issues.push({ scope: "tts", message: `字段「${label}」的音高必须在 ${TTS_PITCH_MIN}–${TTS_PITCH_MAX} 之间`, fieldID: id });
            }
        });

        return issues;
    }

    /** 保存前校验：返回全部可读错误；非空即必须阻断 onSave 并逐条显示。 */
    export function validateTemplateDraft(draft: TemplateEditorDraft): string[] {
        return collectDraftIssues(draft).map(issue => issue.message);
    }

    // ---- 变更比较 ----

    /**
     * 比较「最后一次已保存快照」与当前草稿，产出人能读懂的变更条目。
     * 空数组表示无未保存变更（重置后必须为空）。
     */
    export function diffDraft(base: TemplateEditorDraft | null | undefined, draft: TemplateEditorDraft | null | undefined): string[] {
        if (!base || !draft) return [];
        const out: string[] = [];
        const baseSchema = asRecord(base.schema);
        const nextSchema = asRecord(draft.schema);
        const baseTemplate = asRecord(base.template);
        const nextTemplate = asRecord(draft.template);

        if (describeValue(baseSchema.name) !== describeValue(nextSchema.name)) {
            out.push(`字段结构名称：${describeValue(baseSchema.name)} → ${describeValue(nextSchema.name)}`);
        }
        if (asString(baseSchema.id, "").trim() !== asString(nextSchema.id, "").trim()) {
            out.push(`字段结构 ID：${describeValue(baseSchema.id)} → ${describeValue(nextSchema.id)}`);
        }

        const baseFields = (Array.isArray(baseSchema.fields) ? baseSchema.fields : []).map(entry => asRecord(entry));
        const nextFields = (Array.isArray(nextSchema.fields) ? nextSchema.fields : []).map(entry => asRecord(entry));
        const baseByID = new Map(baseFields.map(field => [asString(field.id, "").trim(), field]));
        const nextByID = new Map(nextFields.map(field => [asString(field.id, "").trim(), field]));

        baseFields.forEach((field, index) => {
            const id = asString(field.id, "").trim();
            if (!nextByID.has(id)) out.push(`删除字段「${fieldLabelFor(field, index)}」`);
        });
        nextFields.forEach((field, index) => {
            const id = asString(field.id, "").trim();
            const before = baseByID.get(id);
            if (!before) {
                out.push(`新增字段「${fieldLabelFor(field, index)}」`);
                return;
            }
            const label = fieldLabelFor(field, index);
            if (describeValue(before.name) !== describeValue(field.name)) {
                out.push(`字段「${fieldLabelFor(before, index)}」改名为「${describeValue(field.name)}」`);
            }
            if (asString(before.type, "") !== asString(field.type, "")) {
                out.push(`字段「${label}」类型：${describeValue(before.type)} → ${describeValue(field.type)}`);
            }
            if (Boolean(before.required) !== Boolean(field.required)) {
                out.push(`字段「${label}」必填：${Boolean(field.required) ? "是" : "否"}`);
            }
        });

        if (describeValue(baseTemplate.name) !== describeValue(nextTemplate.name)) {
            out.push(`模板名称：${describeValue(baseTemplate.name)} → ${describeValue(nextTemplate.name)}`);
        }
        if (Boolean(baseTemplate.enabled) !== Boolean(nextTemplate.enabled)) {
            out.push(`模板启用状态：${Boolean(nextTemplate.enabled) ? "启用" : "停用"}`);
        }
        const baseMode = asString(asRecord(baseTemplate.generationRule).mode, "").trim();
        const nextMode = asString(asRecord(nextTemplate.generationRule).mode, "").trim();
        if (baseMode !== nextMode) {
            out.push(`生成规则：${baseMode || "（未设置）"} → ${nextMode || "（未设置）"}`);
        }
        if (stableKey(specRest(baseTemplate.generationRule)) !== stableKey(specRest(nextTemplate.generationRule))) {
            out.push("生成规则的其他参数已修改");
        }

        for (const side of ["front", "back"] as const) {
            const faceName = side === "front" ? "正面" : "背面";
            const baseSpec = side === "front" ? baseTemplate.frontSpec : baseTemplate.backSpec;
            const nextSpec = side === "front" ? nextTemplate.frontSpec : nextTemplate.backSpec;
            const baseIDs = readSpecFieldIDs(baseSpec);
            const nextIDs = readSpecFieldIDs(nextSpec);
            if (baseIDs.join("|") !== nextIDs.join("|")) {
                out.push(`${faceName}映射：${baseIDs.length ? baseIDs.join("、") : "（无）"} → ${nextIDs.length ? nextIDs.join("、") : "（无）"}`);
            }
            if (asString(asRecord(baseSpec).prefix, "") !== asString(asRecord(nextSpec).prefix, "")) {
                out.push(`${faceName}前缀文案已修改`);
            }
            if (asString(asRecord(baseSpec).suffix, "") !== asString(asRecord(nextSpec).suffix, "")) {
                out.push(`${faceName}后缀文案已修改`);
            }
            if (stableKey(specRest(baseSpec)) !== stableKey(specRest(nextSpec))) {
                out.push(`${faceName}模板的其他配置已修改`);
            }
        }

        const baseTts = asRecord(base.ttsByField);
        const nextTts = asRecord(draft.ttsByField);
        nextFields.forEach((field, index) => {
            const id = asString(field.id, "").trim();
            const before = asRecord(baseTts[id]);
            const after = asRecord(nextTts[id]);
            const label = fieldLabelFor(field, index);
            if (Object.keys(before).length === 0 && Object.keys(after).length === 0) return;
            if (Object.keys(before).length === 0 || Object.keys(after).length === 0) {
                out.push(`字段「${label}」的朗读参数已${Object.keys(after).length ? "新增" : "移除"}`);
                return;
            }
            if (describeValue(before.language) !== describeValue(after.language)) {
                out.push(`字段「${label}」朗读语言：${describeValue(before.language)} → ${describeValue(after.language)}`);
            }
            if (describeNumber(before.rate) !== describeNumber(after.rate)) {
                out.push(`字段「${label}」语速：${describeNumber(before.rate)} → ${describeNumber(after.rate)}`);
            }
            if (describeNumber(before.pitch) !== describeNumber(after.pitch)) {
                out.push(`字段「${label}」音高：${describeNumber(before.pitch)} → ${describeNumber(after.pitch)}`);
            }
        });

        return out;
    }

    /** 去掉映射与静态文案后的 spec 残余（含 side/type 与未知扩展键），用于比较「其他配置」。 */
    function specRest(spec: unknown): Record<string, unknown> {
        const record = asRecord(spec);
        delete record.fields;
        delete record.prefix;
        delete record.suffix;
        return record;
    }

    // ---- 预览 ----

    function isSafePreviewUrl(value: string): boolean {
        const url = String(value ?? "").replace(/[\u0000-\u0020]+/g, "").toLowerCase();
        if (!url) return false;
        if (url.startsWith("javascript:") || url.startsWith("vbscript:") || url.startsWith("file:")) return false;
        // data: 只放行位图，SVG data URL 可内嵌脚本
        if (url.startsWith("data:")) return /^data:image\/(png|jpe?g|gif|webp|avif);/.test(url);
        return true;
    }

    function filterPreviewAttributes(element: Element): void {
        for (const attr of Array.from(element.attributes)) {
            const name = attr.name.toLowerCase();
            if (name.startsWith("on") || !PREVIEW_ALLOWED_ATTR_SET.has(name)) {
                element.removeAttribute(attr.name);
                continue;
            }
            if (name === "style" && /(javascript:|expression\s*\(|@import|behavior\s*:)/i.test(attr.value)) {
                element.removeAttribute(attr.name);
                continue;
            }
            if ((name === "src" || name === "href") && !isSafePreviewUrl(attr.value)) element.removeAttribute(attr.name);
        }
    }

    function sanitizePreviewChildren(parent: Element): void {
        for (const child of Array.from(parent.children)) {
            const tag = child.tagName.toLowerCase();
            if (PREVIEW_DROP_TAGS.has(tag)) {
                child.remove();
                continue;
            }
            sanitizePreviewChildren(child);
            filterPreviewAttributes(child);
            if (!PREVIEW_ALLOWED_TAG_SET.has(tag)) {
                // 未知但非危险标签：拆掉标签保留可读文字，不整段吞掉用户内容
                while (child.firstChild) parent.insertBefore(child.firstChild, child);
                child.remove();
            }
        }
    }

    function filterPreviewAttributeText(attrText: string): string {
        const kept: string[] = [];
        const re = /([a-zA-Z_:][\w:.-]*)\s*(?:=\s*("([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
        let match: RegExpExecArray | null;
        while ((match = re.exec(attrText)) !== null) {
            const name = match[1].toLowerCase();
            if (name.startsWith("on") || !PREVIEW_ALLOWED_ATTR_SET.has(name)) continue;
            const value = match[3] ?? match[4] ?? match[5] ?? "";
            if (name === "style" && /(javascript:|expression\s*\(|@import|behavior\s*:)/i.test(value)) continue;
            if ((name === "src" || name === "href") && !isSafePreviewUrl(value)) continue;
            kept.push(`${name}="${escapeHtml(value)}"`);
        }
        return kept.join(" ");
    }

    /** 无 DOM 环境（极少数工具链）的保守回退：先删危险整块，再按白名单重建标签。 */
    function sanitizePreviewHtmlWithoutDom(raw: string): string {
        let out = raw.replace(
            /<\s*(script|style|iframe|object|embed|link|meta|base|svg|math|template)\b[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi,
            "",
        );
        out = out.replace(/<\s*(script|style|iframe|object|embed|link|meta|base|svg|math|template)\b[^>]*\/?\s*>/gi, "");
        return out.replace(
            /<\s*\/?\s*([a-zA-Z][\w:-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/g,
            (match: string, tagName: string, attrText: string) => {
                const tag = String(tagName).toLowerCase();
                if (!PREVIEW_ALLOWED_TAG_SET.has(tag)) return "";
                if (/^<\s*\//.test(match)) return `</${tag}>`;
                const attrs = filterPreviewAttributeText(attrText);
                return attrs ? `<${tag} ${attrs}>` : `<${tag}>`;
            },
        );
    }

    /**
     * 预览最小净化：只允许排版白名单标签与 class/style/src/href/alt/title，
     * 删除 script/style/iframe 等危险元素与全部 on* 处理器、javascript: 伪协议。
     */
    export function sanitizeTemplatePreviewHtml(html: string): string {
        const raw = typeof html === "string" ? html : String(html ?? "");
        if (!raw.trim()) return "";
        if (typeof DOMParser === "undefined") return sanitizePreviewHtmlWithoutDom(raw);
        let doc: Document;
        try {
            doc = new DOMParser().parseFromString(`<body>${raw}</body>`, "text/html");
        } catch {
            return sanitizePreviewHtmlWithoutDom(raw);
        }
        sanitizePreviewChildren(doc.body);
        return doc.body.innerHTML;
    }

    /** 没有 sample 时的占位预览：按正/背面的字段映射渲染成可读骨架（不伪造真实卡面内容）。 */
    export function buildSpecPlaceholderHtml(
        spec: Record<string, unknown> | null | undefined,
        fields: TemplateEditorField[],
    ): string {
        const record = asRecord(spec);
        const source = Array.isArray(fields) ? fields : [];
        const names = readSpecFieldIDs(record).map(id => {
            const hit = source.find(field => asString(field?.id, "").trim() === id);
            return asString(hit?.name, "").trim() || id;
        });
        const prefix = escapeHtml(asString(record.prefix, ""));
        const suffix = escapeHtml(asString(record.suffix, ""));
        const body = names.length > 0
            ? names.map(name => `<i>［${escapeHtml(name)}］</i>`).join(" ")
            : "<i>（未映射字段）</i>";
        return `<p>${prefix ? `${prefix} ` : ""}${body}${suffix ? ` ${suffix}` : ""}</p>`;
    }

    /** 宽度 → 布局：≤780px 用堆叠（单列），否则左右分栏。0/未知宽度按分栏处理。 */
    export function resolveTemplateEditorLayout(width: number): "split" | "stack" {
        const value = Number.isFinite(width) ? Number(width) : 0;
        return value > 0 && value <= TEMPLATE_EDITOR_STACK_BREAKPOINT ? "stack" : "split";
    }
</script>

<script lang="ts">
    import { onMount, untrack } from "svelte";
    import LvIcon from "./kit/LvIcon.svelte";

    let {
        i18n,
        labels: labelOverrides,
        schema,
        templates = [],
        sample,
        busy = false,
        onSave,
        onClose,
        onSpeak,
    }: TemplateEditorProps = $props();

    /** 默认中文文案；调用方可用 `labels`（扁平键）或 `i18n.templateEditor.*`（同名键）覆盖。 */
    const DEFAULT_LABELS: Record<string, string> = {
        title: "卡型模板设计器",
        sub: "编辑字段结构、正反面字段映射与逐字段朗读参数；只写入 V2 实体，不改动块与块属性。",
        templateSelect: "正在编辑的模板",
        templateName: "模板名称",
        schemaName: "字段结构名称",
        baseSection: "基本信息",
        fieldSection: "字段结构",
        mappingSection: "正反面模板",
        previewSection: "实时预览",
        mode: "生成规则",
        modeUnset: "未设置（沿用宿主）",
        addField: "新增字段",
        removeField: "删除字段",
        fieldName: "字段名称",
        fieldType: "字段类型",
        fieldRequired: "必填",
        ttsGroup: "朗读",
        ttsLanguage: "语言",
        ttsRate: "语速",
        ttsPitch: "音高",
        ttsAuto: "自动识别",
        speak: "朗读预览",
        speakTitle: "点击朗读该字段的示例文本（不会自动播报）",
        fieldsEmpty: "还没有字段：先新增一个字段，才能配置正反面映射。",
        templateOnly: "本次仅编辑模板：调用方未传入字段结构（schema），字段与映射规则不参与校验。",
        front: "正面",
        back: "背面",
        both: "双面",
        prefix: "前缀文案",
        suffix: "后缀文案",
        mapHint: "勾选该面要展示的字段：",
        noFieldsForMapping: "先新增字段再配置映射。",
        previewEmpty: "（暂无预览内容）",
        dirty: "有未保存的变更",
        cleanHint: "当前草稿与已保存快照一致。",
        dirtyHint: "改动尚未保存；重置会丢弃这些改动。",
        reset: "重置",
        resetTitle: "还原到最后一次已保存的快照",
        save: "保存",
        saving: "保存中…",
        close: "关闭",
        saved: "已保存",
        saveBlocked: "校验未通过，保存已阻断",
        saveFailed: "保存失败",
        errorsTitle: "需要先修正这些项：",
        switchLocked: "有未保存的变更，重置后才能切换模板",
        busyHint: "操作进行中…",
    };

    const titleId = `lv-tpl-title-${++templateEditorUID}`;
    const EMPTY_TTS: TemplateEditorTts = { language: "auto", rate: 1, pitch: 1 };

    function pickLabel(key: string): string {
        const override = labelOverrides?.[key];
        if (typeof override === "string" && override.trim()) return override;
        // 可选链访问：避免被 scripts/check-i18n.mjs 当成字面量 key 引用去校验键树
        const fromI18n = i18n?.templateEditor?.[key];
        if (typeof fromI18n === "string" && fromI18n.trim()) return fromI18n;
        return DEFAULT_LABELS[key] ?? key;
    }

    const L = $derived.by(() => {
        const out: Record<string, string> = {};
        for (const key of Object.keys(DEFAULT_LABELS)) out[key] = pickLabel(key);
        return out;
    });

    const safeTemplates = $derived(
        (Array.isArray(templates) ? templates : []).filter(
            (item): item is TemplateEditorTemplate => Boolean(item && typeof item === "object"),
        ),
    );
    const schemaManaged = $derived(Boolean(schema));

    let activeIndex = $state(0);
    let rootEl = $state<HTMLElement | null>(null);
    let layout = $state<"split" | "stack">("split");
    let previewScope = $state<TemplatePreviewScope>("both");
    let saving = $state(false);
    let announce = $state("");
    let lastIssues = $state<TemplateDraftIssue[]>([]);

    function draftFromProps(): TemplateEditorDraft {
        const list = Array.isArray(templates) ? templates.filter(Boolean) : [];
        const index = Math.min(Math.max(activeIndex, 0), Math.max(list.length - 1, 0));
        return normalizeDraft({ schema: schema ?? null, template: list[index] ?? null, ttsByField: null });
    }

    // 初始草稿一次性从 props 读取（props 后续变化由下面的 $effect 同步）
    // svelte-ignore state_referenced_locally
    let draft = $state<TemplateEditorDraft>(draftFromProps());
    // svelte-ignore state_referenced_locally
    let snapshot = $state<TemplateEditorDraft>(resetDraft(draft));

    const isBusy = $derived(Boolean(busy) || saving);
    const dirty = $derived(diffDraft(snapshot, draft).length > 0);

    /** 保存失败/校验失败的提示落到具体控件：aria-invalid 由这里的标记驱动。 */
    const flags = $derived.by(() => {
        const out = {
            templateName: false,
            schemaName: false,
            generation: false,
            front: false,
            back: false,
            fieldNames: new Set<string>(),
            tts: new Set<string>(),
        };
        for (const issue of lastIssues) {
            if (issue.scope === "template") out.templateName = true;
            else if (issue.scope === "schema") out.schemaName = true;
            else if (issue.scope === "generation") out.generation = true;
            else if (issue.scope === "mapping") {
                if (issue.side === "back") out.back = true;
                else out.front = true;
            } else if (issue.scope === "field" && issue.fieldID) out.fieldNames.add(issue.fieldID);
            else if (issue.scope === "tts" && issue.fieldID) out.tts.add(issue.fieldID);
        }
        return out;
    });

    const generationMode = $derived(asString(draft.template.generationRule?.mode, "").trim());

    const previewSides = $derived([
        { id: "both" as TemplatePreviewScope, label: L.both },
        { id: "front" as TemplatePreviewScope, label: L.front },
        { id: "back" as TemplatePreviewScope, label: L.back },
    ]);

    function buildPreview(side: TemplatePreviewSide): string {
        const provided = side === "front" ? sample?.frontHtml : sample?.backHtml;
        if (typeof provided === "string" && provided.trim()) return sanitizeTemplatePreviewHtml(provided);
        const spec = side === "front" ? draft.template.frontSpec : draft.template.backSpec;
        return sanitizeTemplatePreviewHtml(buildSpecPlaceholderHtml(spec, draft.schema.fields));
    }

    const previewHtml = $derived({ front: buildPreview("front"), back: buildPreview("back") });

    function specOf(side: TemplatePreviewSide): Record<string, unknown> {
        return side === "front" ? draft.template.frontSpec : draft.template.backSpec;
    }

    function specText(side: TemplatePreviewSide, key: "prefix" | "suffix"): string {
        return asString(specOf(side)[key], "");
    }

    function setSpecText(side: TemplatePreviewSide, key: "prefix" | "suffix", value: string): void {
        specOf(side)[key] = value;
    }

    function ttsEntry(fieldID: string): TemplateEditorTts {
        // 渲染期只读：缺条目时用只读兜底，真正写入走 ensureTts（避免渲染中改状态）
        return draft.ttsByField[fieldID] ?? EMPTY_TTS;
    }

    function ensureTts(fieldID: string): TemplateEditorTts {
        const current = draft.ttsByField[fieldID];
        if (current) return current;
        draft.ttsByField[fieldID] = { ...EMPTY_TTS };
        return draft.ttsByField[fieldID];
    }

    function setTtsNumber(fieldID: string, key: "rate" | "pitch", raw: string): void {
        const text = String(raw ?? "").trim();
        // 空串/非法输入保留 NaN，交给校验报「必须在…之间」，不静默改成合法值
        ensureTts(fieldID)[key] = text === "" ? Number.NaN : Number(text);
    }

    function addField(): void {
        if (isBusy) return;
        const used = new Set(draft.schema.fields.map(field => field.id));
        let serial = draft.schema.fields.length + 1;
        while (used.has(`field-${serial}`)) serial += 1;
        const id = `field-${serial}`;
        draft.schema.fields.push({ id, name: `新字段 ${serial}`, type: "text", required: false });
        draft.ttsByField[id] = { ...EMPTY_TTS };
        lastIssues = [];
    }

    function removeField(fieldID: string): void {
        if (isBusy) return;
        draft.schema.fields = draft.schema.fields.filter(field => field.id !== fieldID);
        delete draft.ttsByField[fieldID];
        // 同步摘掉正反面映射里的悬空引用：删字段的用户意图是「不再展示」，不是留一条校验错误
        for (const side of ["front", "back"] as const) {
            const spec = specOf(side);
            const ids = readSpecFieldIDs(spec);
            if (ids.includes(fieldID)) spec.fields = ids.filter(id => id !== fieldID);
        }
        lastIssues = [];
    }

    function isMapped(side: TemplatePreviewSide, fieldID: string): boolean {
        return readSpecFieldIDs(specOf(side)).includes(fieldID);
    }

    function toggleMapping(side: TemplatePreviewSide, fieldID: string): void {
        if (isBusy) return;
        const spec = specOf(side);
        const ids = readSpecFieldIDs(spec);
        spec.fields = ids.includes(fieldID) ? ids.filter(id => id !== fieldID) : [...ids, fieldID];
    }

    function setGenerationMode(mode: string): void {
        const current = draft.template.generationRule;
        const next = { ...(current ?? {}) };
        if (mode) {
            next.mode = mode;
            draft.template.generationRule = next;
            return;
        }
        delete next.mode;
        draft.template.generationRule = Object.keys(next).length > 0 ? next : undefined;
    }

    function speakField(field: TemplateEditorField): void {
        if (!onSpeak) return;
        // 只在点击时调用；示例文本优先 sample.note，其次字段名。
        // 把「当前草稿」的该字段 TTS 参数一并传出：保存前也能按用户正在调的语速/音高试听。
        const text = asString(sample?.note, "").trim() || field.name;
        const tts = draft.ttsByField?.[field.id];
        // 未配置分面参数时保持两参调用（老宿主与既有测试的调用形态不变）
        if (tts) {
            onSpeak(field.id, text, { language: tts.language, rate: tts.rate, pitch: tts.pitch });
        } else {
            onSpeak(field.id, text);
        }
    }

    function switchTemplate(index: number): void {
        if (isBusy || index === activeIndex) return;
        if (dirty) return;
        activeIndex = index;
        draft = draftFromProps();
        snapshot = resetDraft(draft);
        lastIssues = [];
        announce = "";
    }

    async function handleSave(): Promise<void> {
        if (isBusy) return;
        const issues = collectDraftIssues(draft);
        lastIssues = issues;
        if (issues.length > 0) {
            announce = `${L.saveBlocked}（${issues.length} 项）`;
            return;
        }
        saving = true;
        announce = "";
        try {
            // payload 必须是深拷贝：提交后用户继续编辑草稿不能反向改到已交给宿主的对象
            const payload: TemplateEditorSavePayload = {
                schema: deepClone(draft.schema),
                template: deepClone(draft.template),
                ttsByField: deepClone(draft.ttsByField),
                changes: diffDraft(snapshot, draft),
            };
            await onSave?.(payload);
            snapshot = resetDraft(draft);
            lastIssues = [];
            announce = payload.changes.length > 0 ? `${L.saved}（${payload.changes.length} 项变更）` : L.saved;
        } catch (error) {
            const message = sanitizeLvUserError(error);
            // 失败保留草稿现场：错误同时进 role=alert 列表，调用方不需要另开提示
            lastIssues = [{ scope: "template", message: `${L.saveFailed}：${message}` }];
            announce = `${L.saveFailed}：${message}`;
        } finally {
            saving = false;
        }
    }

    function handleReset(): void {
        if (isBusy) return;
        draft = resetDraft(snapshot);
        lastIssues = [];
        announce = "";
    }

    function measureLayout(): void {
        const root = rootEl;
        const width = root && root.clientWidth > 0
            ? root.clientWidth
            : (typeof window !== "undefined" ? window.innerWidth || 0 : 0);
        layout = resolveTemplateEditorLayout(width);
        return;
    }

    /** Esc 只在焦点确实落在本组件内时处理，避免抢走上层弹层的关闭键。 */
    function handleRootKeydown(event: KeyboardEvent): void {
        const root = rootEl;
        if (!root) return;
        const fromInside = event.target instanceof Node && root.contains(event.target);
        const focusInside = typeof document !== "undefined"
            && document.activeElement instanceof Node
            && (document.activeElement === root || root.contains(document.activeElement));
        if (event.key === "Escape") {
            if (!fromInside && !focusInside) return;
            event.preventDefault();
            event.stopPropagation();
            if (!saving) onClose?.();
            return;
        }
        if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
            if (!fromInside) return;
            event.preventDefault();
            void handleSave();
        }
    }

    onMount(() => {
        const root = rootEl;
        root?.focus();
        measureLayout();
        root?.addEventListener("keydown", handleRootKeydown);
        if (typeof window !== "undefined") window.addEventListener("resize", measureLayout);
        let observer: ResizeObserver | null = null;
        if (typeof ResizeObserver !== "undefined" && root) {
            observer = new ResizeObserver(() => measureLayout());
            observer.observe(root);
        }
        return () => {
            root?.removeEventListener("keydown", handleRootKeydown);
            if (typeof window !== "undefined") window.removeEventListener("resize", measureLayout);
            observer?.disconnect();
            observer = null;
        };
    });

    // 宿主异步加载 schema/templates 时同步一次；有未保存改动则不覆盖用户现场
    let lastPropsSignature = "";
    $effect(() => {
        const signature = `${schema?.id ?? ""}::${safeTemplates.map(item => item?.id ?? "").join("|")}`;
        if (signature === lastPropsSignature) return;
        lastPropsSignature = signature;
        if (untrack(() => dirty)) return;
        draft = draftFromProps();
        snapshot = resetDraft(draft);
        lastIssues = [];
    });
</script>

<div
    class="lv-tpl b3-typography"
    class:lv-tpl--stack={layout === "stack"}
    data-testid="lv-template-editor"
    data-layout={layout}
    data-schema-mode={schemaManaged ? "schema" : "template"}
    aria-busy={isBusy}
    aria-labelledby={titleId}
    bind:this={rootEl}
    role="dialog"
    aria-modal="false"
    tabindex="-1"
>
    <header class="lv-tpl-head">
        <div class="lv-tpl-head-main">
            <h2 class="lv-tpl-title" id={titleId}>{L.title}</h2>
            <p class="lv-tpl-sub">{L.sub}</p>
        </div>
        {#if dirty}
            <span class="lv-tpl-badge" data-testid="lv-tpl-dirty" role="status">{L.dirty}</span>
        {/if}
    </header>

    {#if safeTemplates.length > 1}
        <div class="lv-tpl-row">
            <label class="lv-tpl-label" for="lv-tpl-template-select">{L.templateSelect}</label>
            <select
                id="lv-tpl-template-select"
                data-testid="lv-tpl-template-select"
                class="b3-select lv-tpl-input"
                value={activeIndex}
                disabled={dirty || isBusy}
                title={dirty ? L.switchLocked : ""}
                onchange={(event) => switchTemplate(Number(event.currentTarget.value))}
            >
                {#each safeTemplates as item, index (item.id || index)}
                    <option value={index}>{item?.name || `#${index + 1}`}</option>
                {/each}
            </select>
        </div>
    {/if}

    <div class="lv-tpl-body">
        <section class="lv-tpl-section">
            <h3 class="lv-tpl-section-title">{L.baseSection}</h3>
            <div class="lv-tpl-row">
                <label class="lv-tpl-label" for="lv-tpl-template-name">{L.templateName}</label>
                <input
                    id="lv-tpl-template-name"
                    data-testid="lv-tpl-template-name"
                    class="b3-text-field lv-tpl-input"
                    type="text"
                    bind:value={draft.template.name}
                    aria-invalid={flags.templateName}
                    disabled={isBusy}
                />
            </div>
            {#if schemaManaged}
                <div class="lv-tpl-row">
                    <label class="lv-tpl-label" for="lv-tpl-schema-name">{L.schemaName}</label>
                    <input
                        id="lv-tpl-schema-name"
                        data-testid="lv-tpl-schema-name"
                        class="b3-text-field lv-tpl-input"
                        type="text"
                        bind:value={draft.schema.name}
                        aria-invalid={flags.schemaName}
                        disabled={isBusy}
                    />
                </div>
            {/if}
            <div class="lv-tpl-row">
                <label class="lv-tpl-label" for="lv-tpl-mode">{L.mode}</label>
                <select
                    id="lv-tpl-mode"
                    data-testid="lv-tpl-mode"
                    class="b3-select lv-tpl-input"
                    value={generationMode}
                    aria-invalid={flags.generation}
                    disabled={isBusy}
                    onchange={(event) => setGenerationMode(event.currentTarget.value)}
                >
                    <option value="">{L.modeUnset}</option>
                    {#each TEMPLATE_GENERATION_MODES as mode (mode)}
                        <option value={mode}>{mode}</option>
                    {/each}
                </select>
            </div>
        </section>

        {#if schemaManaged}
            <section class="lv-tpl-section">
                <div class="lv-tpl-section-head">
                    <h3 class="lv-tpl-section-title">{L.fieldSection}</h3>
                    <button
                        type="button"
                        class="b3-button b3-button--outline lv-tpl-small-btn"
                        data-testid="lv-tpl-add-field"
                        onclick={addField}
                        disabled={isBusy}
                    >
                        <LvIcon name="plus" size={12} /><span>{L.addField}</span>
                    </button>
                </div>
                {#if draft.schema.fields.length === 0}
                    <p class="lv-tpl-hint">{L.fieldsEmpty}</p>
                {/if}
                {#each draft.schema.fields as field, index (field.id)}
                    {@const tts = ttsEntry(field.id)}
                    <div class="lv-tpl-field" data-testid={`lv-tpl-field-${index}`}>
                        <div class="lv-tpl-field-grid">
                            <div class="lv-tpl-cell">
                                <label class="lv-tpl-cell-label" for={`lv-tpl-field-name-${index}`}>{L.fieldName}</label>
                                <input
                                    id={`lv-tpl-field-name-${index}`}
                                    data-testid={`lv-tpl-field-name-${index}`}
                                    class="b3-text-field lv-tpl-input"
                                    type="text"
                                    bind:value={field.name}
                                    aria-invalid={flags.fieldNames.has(field.id)}
                                    disabled={isBusy}
                                />
                            </div>
                            <div class="lv-tpl-cell">
                                <label class="lv-tpl-cell-label" for={`lv-tpl-field-type-${index}`}>{L.fieldType}</label>
                                <select
                                    id={`lv-tpl-field-type-${index}`}
                                    data-testid={`lv-tpl-field-type-${index}`}
                                    class="b3-select lv-tpl-input"
                                    value={field.type}
                                    disabled={isBusy}
                                    onchange={(event) => (field.type = event.currentTarget.value)}
                                >
                                    {#each TEMPLATE_FIELD_TYPES as fieldType (fieldType)}
                                        <option value={fieldType}>{fieldType}</option>
                                    {/each}
                                </select>
                            </div>
                            <div class="lv-tpl-cell">
                                <label class="lv-tpl-check" for={`lv-tpl-field-required-${index}`}>
                                    <input
                                        id={`lv-tpl-field-required-${index}`}
                                        data-testid={`lv-tpl-field-required-${index}`}
                                        type="checkbox"
                                        checked={Boolean(field.required)}
                                        disabled={isBusy}
                                        onchange={(event) => (field.required = event.currentTarget.checked)}
                                    />
                                    <span>{L.fieldRequired}</span>
                                </label>
                            </div>
                        </div>
                        <div class="lv-tpl-tts">
                            <span class="lv-tpl-cell-label">{L.ttsGroup}</span>
                            <div class="lv-tpl-tts-cell">
                                <label class="lv-tpl-cell-label" for={`lv-tpl-tts-lang-${index}`}>{L.ttsLanguage}</label>
                                <select
                                    id={`lv-tpl-tts-lang-${index}`}
                                    data-testid={`lv-tpl-tts-lang-${index}`}
                                    class="b3-select lv-tpl-input"
                                    value={tts.language}
                                    disabled={isBusy}
                                    onchange={(event) => (ensureTts(field.id).language = event.currentTarget.value)}
                                >
                                    {#each TTS_LANGUAGES as language (language)}
                                        <option value={language}>{language === "auto" ? L.ttsAuto : language}</option>
                                    {/each}
                                </select>
                            </div>
                            <div class="lv-tpl-tts-cell">
                                <label class="lv-tpl-cell-label" for={`lv-tpl-tts-rate-${index}`}>{L.ttsRate}</label>
                                <input
                                    id={`lv-tpl-tts-rate-${index}`}
                                    data-testid={`lv-tpl-tts-rate-${index}`}
                                    class="b3-text-field lv-tpl-input lv-tpl-num"
                                    type="number"
                                    min={TTS_RATE_MIN}
                                    max={TTS_RATE_MAX}
                                    step="0.1"
                                    value={tts.rate}
                                    aria-invalid={flags.tts.has(field.id)}
                                    disabled={isBusy}
                                    oninput={(event) => setTtsNumber(field.id, "rate", event.currentTarget.value)}
                                />
                            </div>
                            <div class="lv-tpl-tts-cell">
                                <label class="lv-tpl-cell-label" for={`lv-tpl-tts-pitch-${index}`}>{L.ttsPitch}</label>
                                <input
                                    id={`lv-tpl-tts-pitch-${index}`}
                                    data-testid={`lv-tpl-tts-pitch-${index}`}
                                    class="b3-text-field lv-tpl-input lv-tpl-num"
                                    type="number"
                                    min={TTS_PITCH_MIN}
                                    max={TTS_PITCH_MAX}
                                    step="0.1"
                                    value={tts.pitch}
                                    aria-invalid={flags.tts.has(field.id)}
                                    disabled={isBusy}
                                    oninput={(event) => setTtsNumber(field.id, "pitch", event.currentTarget.value)}
                                />
                            </div>
                            {#if onSpeak}
                                <button
                                    type="button"
                                    class="b3-button b3-button--outline lv-tpl-small-btn"
                                    data-testid={`lv-tpl-tts-speak-${index}`}
                                    title={L.speakTitle}
                                    onclick={() => speakField(field)}
                                    disabled={isBusy}
                                >
                                    <LvIcon name="play" size={12} /><span>{L.speak}</span>
                                </button>
                            {/if}
                        </div>
                        <button
                            type="button"
                            class="b3-button b3-button--cancel lv-tpl-remove"
                            data-testid={`lv-tpl-field-remove-${index}`}
                            title={L.removeField}
                            aria-label={`${L.removeField}：${field.name || field.id}`}
                            onclick={() => removeField(field.id)}
                            disabled={isBusy}
                        >
                            <LvIcon name="trash" size={12} />
                        </button>
                    </div>
                {/each}
            </section>
        {:else}
            <p class="lv-tpl-hint" data-testid="lv-tpl-template-only">{L.templateOnly}</p>
        {/if}

        <section class="lv-tpl-section">
            <h3 class="lv-tpl-section-title">{L.mappingSection}</h3>
            <div class="lv-tpl-sides">
                {#each (["front", "back"] as const) as side (side)}
                    <div class="lv-tpl-side" data-side={side}>
                        <div class="lv-tpl-side-head">
                            <span class="lv-tpl-side-name">{side === "front" ? L.front : L.back}</span>
                            <span class="lv-tpl-side-meta">spec.side = {side}</span>
                        </div>
                        <div class="lv-tpl-row">
                            <label class="lv-tpl-label" for={`lv-tpl-prefix-${side}`}>{L.prefix}</label>
                            <input
                                id={`lv-tpl-prefix-${side}`}
                                data-testid={`lv-tpl-prefix-${side}`}
                                class="b3-text-field lv-tpl-input"
                                type="text"
                                value={specText(side, "prefix")}
                                disabled={isBusy}
                                oninput={(event) => setSpecText(side, "prefix", event.currentTarget.value)}
                            />
                        </div>
                        <div class="lv-tpl-row">
                            <label class="lv-tpl-label" for={`lv-tpl-suffix-${side}`}>{L.suffix}</label>
                            <input
                                id={`lv-tpl-suffix-${side}`}
                                data-testid={`lv-tpl-suffix-${side}`}
                                class="b3-text-field lv-tpl-input"
                                type="text"
                                value={specText(side, "suffix")}
                                disabled={isBusy}
                                oninput={(event) => setSpecText(side, "suffix", event.currentTarget.value)}
                            />
                        </div>
                        <fieldset class="lv-tpl-map">
                            <legend class="lv-tpl-cell-label">{L.mapHint}</legend>
                            {#if draft.schema.fields.length === 0}
                                <span class="lv-tpl-hint">{L.noFieldsForMapping}</span>
                            {:else}
                                <div class="lv-tpl-chips" data-invalid={side === "front" ? flags.front : flags.back}>
                                    {#each draft.schema.fields as field (field.id)}
                                        <label
                                            class="lv-tpl-chip"
                                            class:is-on={isMapped(side, field.id)}
                                            data-testid={`lv-tpl-map-${side}-${field.id}`}
                                        >
                                            <input
                                                type="checkbox"
                                                checked={isMapped(side, field.id)}
                                                aria-invalid={side === "front" ? flags.front : flags.back}
                                                disabled={isBusy}
                                                onchange={() => toggleMapping(side, field.id)}
                                            />
                                            <span>{field.name || field.id}</span>
                                        </label>
                                    {/each}
                                </div>
                            {/if}
                        </fieldset>
                    </div>
                {/each}
            </div>
        </section>

        <section class="lv-tpl-section">
            <div class="lv-tpl-preview-head">
                <h3 class="lv-tpl-section-title">{L.previewSection}</h3>
                <div class="lv-tpl-seg" role="group" aria-label={L.previewSection}>
                    {#each previewSides as option (option.id)}
                        <button
                            type="button"
                            class="lv-tpl-seg-btn"
                            class:is-on={previewScope === option.id}
                            data-testid={`lv-tpl-preview-${option.id}`}
                            aria-pressed={previewScope === option.id}
                            onclick={() => (previewScope = option.id)}
                        >
                            {option.label}
                        </button>
                    {/each}
                </div>
            </div>
            <p class="lv-tpl-live" aria-live="polite">{announce}</p>
            <div class="lv-tpl-preview-grid">
                {#if previewScope !== "back"}
                    <div class="lv-tpl-preview-pane" data-testid="lv-tpl-preview-pane-front" data-side="front">
                        <span class="lv-tpl-cell-label">{L.front}</span>
                        <div class="lv-tpl-preview-face">
                            {#if previewHtml.front}
                                {@html previewHtml.front}
                            {:else}
                                <span class="lv-tpl-hint">{L.previewEmpty}</span>
                            {/if}
                        </div>
                    </div>
                {/if}
                {#if previewScope !== "front"}
                    <div class="lv-tpl-preview-pane" data-testid="lv-tpl-preview-pane-back" data-side="back">
                        <span class="lv-tpl-cell-label">{L.back}</span>
                        <div class="lv-tpl-preview-face">
                            {#if previewHtml.back}
                                {@html previewHtml.back}
                            {:else}
                                <span class="lv-tpl-hint">{L.previewEmpty}</span>
                            {/if}
                        </div>
                    </div>
                {/if}
            </div>
        </section>
    </div>

    {#if lastIssues.length > 0}
        <div class="lv-tpl-errors" role="alert" data-testid="lv-tpl-errors" aria-live="assertive">
            <p class="lv-tpl-errors-title">{L.errorsTitle}</p>
            <ul>
                {#each lastIssues as issue, index (index)}
                    <li>{issue.message}</li>
                {/each}
            </ul>
        </div>
    {/if}

    <footer class="lv-tpl-actions">
        <span class="lv-tpl-actions-hint">{isBusy ? L.busyHint : dirty ? L.dirtyHint : L.cleanHint}</span>
        <button
            type="button"
            class="b3-button b3-button--outline"
            data-testid="lv-tpl-reset"
            title={L.resetTitle}
            onclick={handleReset}
            disabled={!dirty || isBusy}
        >
            <LvIcon name="refresh" size={12} /><span>{L.reset}</span>
        </button>
        <button
            type="button"
            class="b3-button b3-button--cancel"
            data-testid="lv-tpl-close"
            onclick={() => onClose?.()}
            disabled={saving}
        >
            <LvIcon name="close" size={12} /><span>{L.close}</span>
        </button>
        <button
            type="button"
            class="b3-button b3-button--text lv-tpl-save"
            data-testid="lv-tpl-save"
            aria-busy={saving}
            aria-keyshortcuts="Control+Enter Meta+Enter"
            title={`${saving ? L.saving : L.save}（Ctrl/⌘ + ↵）`}
            onclick={() => void handleSave()}
            disabled={isBusy}
        >
            {saving ? L.saving : L.save}
        </button>
    </footer>
</div>

<style>
    .lv-tpl {
        display: flex;
        flex-direction: column;
        gap: var(--lv-sp-3);
        width: 100%;
        min-width: 0;
        box-sizing: border-box;
        padding: var(--lv-sp-1) 0;
        color: var(--lv-color-text);
        outline: none;
    }
    .lv-tpl:focus-visible {
        outline: none;
        box-shadow: var(--lv-focus-ring);
        border-radius: var(--lv-r-m);
    }
    .lv-tpl-head {
        display: flex;
        align-items: flex-start;
        justify-content: space-between;
        gap: var(--lv-sp-2);
        flex-wrap: wrap;
    }
    .lv-tpl-head-main {
        min-width: 0;
        flex: 1 1 12em;
    }
    .lv-tpl-title {
        margin: 0;
        font-size: var(--lv-type-title-size);
        font-weight: var(--lv-fw-semibold);
        line-height: var(--lv-lh-title);
        text-wrap: pretty;
    }
    .lv-tpl-sub {
        margin: var(--lv-space-1) 0 0;
        font-size: var(--lv-type-control-size);
        line-height: var(--lv-lh-meta);
        color: var(--lv-color-text-muted);
        text-wrap: pretty;
    }
    .lv-tpl-badge {
        flex: none;
        padding: var(--lv-space-1) var(--lv-sp-2);
        border-radius: var(--lv-r-pill);
        background: var(--lv-warn-soft);
        color: var(--lv-color-on-warning-soft);
        border: 1px solid var(--lv-color-warning);
        font-size: var(--lv-type-meta-size);
        line-height: var(--lv-lh-meta);
        white-space: nowrap;
    }
    .lv-tpl-body {
        display: flex;
        flex-direction: column;
        gap: var(--lv-sp-3);
        min-width: 0;
        max-height: min(62dvh, 560px);
        overflow: auto;
        overscroll-behavior: contain;
    }
    .lv-tpl-section {
        display: flex;
        flex-direction: column;
        gap: var(--lv-sp-2);
        min-width: 0;
        padding: var(--lv-sp-2) var(--lv-sp-3);
        border: 1px solid var(--lv-border);
        border-radius: var(--lv-r-m);
        background: var(--lv-color-surface);
    }
    .lv-tpl-section-head,
    .lv-tpl-preview-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: var(--lv-sp-2);
        flex-wrap: wrap;
    }
    .lv-tpl-section-title {
        margin: 0;
        font-size: var(--lv-type-label-size);
        font-weight: var(--lv-fw-semibold);
        line-height: var(--lv-lh-title);
    }
    .lv-tpl-row {
        display: flex;
        align-items: center;
        gap: var(--lv-sp-2);
        min-width: 0;
        flex-wrap: wrap;
    }
    .lv-tpl-label {
        flex: none;
        min-width: 5.5em;
        font-size: var(--lv-type-control-size);
        color: var(--lv-color-text-muted);
    }
    .lv-tpl-input {
        flex: 1 1 8em;
        min-width: 0;
        min-height: var(--lv-control-height);
        box-sizing: border-box;
    }
    .lv-tpl-num {
        text-align: right;
        font-variant-numeric: tabular-nums;
    }
    .lv-tpl-hint {
        margin: 0;
        font-size: var(--lv-type-control-size);
        line-height: var(--lv-lh-reading);
        color: var(--lv-color-text-muted);
        text-wrap: pretty;
    }
    .lv-tpl-small-btn {
        display: inline-flex;
        align-items: center;
        gap: var(--lv-space-1);
        min-height: var(--lv-control-height-compact);
    }
    .lv-tpl-field {
        display: flex;
        align-items: flex-start;
        gap: var(--lv-sp-2);
        min-width: 0;
        padding: var(--lv-sp-2);
        border: 1px dashed var(--lv-border);
        border-radius: var(--lv-r-s);
        flex-wrap: wrap;
    }
    .lv-tpl-field-grid {
        display: grid;
        grid-template-columns: repeat(auto-fit, minmax(140px, 1fr));
        gap: var(--lv-sp-2);
        flex: 1 1 18em;
        min-width: 0;
    }
    .lv-tpl-cell {
        display: flex;
        flex-direction: column;
        gap: var(--lv-space-1);
        min-width: 0;
    }
    .lv-tpl-cell-label {
        font-size: var(--lv-type-meta-size);
        line-height: var(--lv-lh-meta);
        color: var(--lv-color-text-muted);
    }
    .lv-tpl-check {
        display: inline-flex;
        align-items: center;
        gap: var(--lv-space-1);
        min-height: var(--lv-control-height-compact);
        font-size: var(--lv-type-control-size);
        cursor: pointer;
        touch-action: manipulation;
    }
    .lv-tpl-tts {
        display: flex;
        align-items: flex-end;
        gap: var(--lv-sp-2);
        flex: 1 1 100%;
        flex-wrap: wrap;
        min-width: 0;
    }
    .lv-tpl-tts-cell {
        display: flex;
        flex-direction: column;
        gap: var(--lv-space-1);
        flex: 1 1 7em;
        min-width: 0;
    }
    .lv-tpl-remove {
        flex: none;
        min-height: var(--lv-control-height-compact);
    }
    .lv-tpl-sides {
        display: grid;
        grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
        gap: var(--lv-sp-2);
        min-width: 0;
    }
    .lv-tpl-side {
        display: flex;
        flex-direction: column;
        gap: var(--lv-sp-2);
        min-width: 0;
        padding: var(--lv-sp-2);
        border: 1px solid var(--lv-border);
        border-radius: var(--lv-r-s);
        background: var(--lv-color-surface-subtle);
    }
    .lv-tpl-side-head {
        display: flex;
        align-items: baseline;
        justify-content: space-between;
        gap: var(--lv-sp-1);
    }
    .lv-tpl-side-name {
        font-size: var(--lv-type-control-size);
        font-weight: var(--lv-fw-semibold);
    }
    .lv-tpl-side-meta {
        font-size: var(--lv-type-meta-size);
        color: var(--lv-color-text-muted);
        font-variant-numeric: tabular-nums;
    }
    .lv-tpl-map {
        display: flex;
        flex-direction: column;
        gap: var(--lv-space-1);
        margin: 0;
        padding: var(--lv-space-1) 0 0;
        border: none;
        min-width: 0;
    }
    .lv-tpl-map legend {
        padding: 0;
    }
    .lv-tpl-chips[data-invalid="true"] {
        border-radius: var(--lv-r-s);
        box-shadow: var(--lv-focus-ring);
    }
    .lv-tpl-chips {
        display: flex;
        flex-wrap: wrap;
        gap: var(--lv-space-1) var(--lv-sp-2);
    }
    .lv-tpl-chip {
        display: inline-flex;
        align-items: center;
        gap: var(--lv-space-1);
        min-height: var(--lv-control-height-compact);
        padding: 0 var(--lv-sp-2);
        border: 1px solid var(--lv-border);
        border-radius: var(--lv-r-pill);
        background: var(--lv-color-surface);
        font-size: var(--lv-type-control-size);
        cursor: pointer;
        touch-action: manipulation;
        user-select: none;
        -webkit-user-select: none;
    }
    .lv-tpl-chip.is-on {
        border-color: var(--lv-primary-border);
        background: var(--lv-primary-soft);
        color: var(--lv-color-brand-strong);
    }
    .lv-tpl-chip:focus-within {
        outline: none;
        box-shadow: var(--lv-focus-ring);
    }
    .lv-tpl-seg {
        display: inline-flex;
        border: 1px solid var(--lv-border);
        border-radius: var(--lv-r-pill);
        overflow: hidden;
    }
    .lv-tpl-seg-btn {
        min-height: var(--lv-control-height-compact);
        padding: 0 var(--lv-sp-2);
        border: none;
        background: transparent;
        color: var(--lv-color-text-muted);
        font-size: var(--lv-type-control-size);
        cursor: pointer;
        touch-action: manipulation;
    }
    .lv-tpl-seg-btn.is-on {
        background: var(--lv-primary-soft);
        color: var(--lv-color-brand-strong);
    }
    .lv-tpl-live {
        margin: 0;
        min-height: var(--lv-space-3);
        font-size: var(--lv-type-meta-size);
        line-height: var(--lv-lh-meta);
        color: var(--lv-color-text-muted);
    }
    .lv-tpl-preview-grid {
        display: grid;
        grid-template-columns: repeat(2, minmax(0, 1fr));
        gap: var(--lv-sp-2);
        min-width: 0;
    }
    .lv-tpl-preview-pane {
        display: flex;
        flex-direction: column;
        gap: var(--lv-space-1);
        min-width: 0;
    }
    .lv-tpl-preview-face {
        min-width: 0;
        min-height: 72px;
        padding: var(--lv-sp-2);
        border: 1px solid var(--lv-border);
        border-radius: var(--lv-r-s);
        background: var(--lv-color-surface-subtle);
        font-size: var(--lv-type-body-size);
        line-height: var(--lv-lh-reading);
        overflow-wrap: anywhere;
    }
    .lv-tpl-preview-face :global(p) {
        margin: 0 0 var(--lv-space-1);
    }
    .lv-tpl-preview-face :global(img) {
        max-width: 100%;
        height: auto;
    }
    .lv-tpl-preview-face :global(pre) {
        overflow-x: auto;
    }
    .lv-tpl-preview-face :global(table) {
        border-collapse: collapse;
        max-width: 100%;
    }
    .lv-tpl-preview-face :global(td),
    .lv-tpl-preview-face :global(th) {
        padding: var(--lv-space-1) var(--lv-sp-2);
        border: 1px solid var(--lv-border);
    }
    .lv-tpl-errors {
        padding: var(--lv-sp-2) var(--lv-sp-3);
        border: 1px solid var(--lv-danger-border);
        border-radius: var(--lv-r-s);
        background: var(--lv-danger-soft);
        color: var(--lv-color-on-danger-soft);
        font-size: var(--lv-type-control-size);
        line-height: var(--lv-lh-reading);
    }
    .lv-tpl-errors-title {
        margin: 0;
        font-weight: var(--lv-fw-semibold);
    }
    .lv-tpl-errors ul {
        margin: var(--lv-space-1) 0 0;
        padding-left: var(--lv-sp-4);
    }
    .lv-tpl-actions {
        display: flex;
        align-items: center;
        gap: var(--lv-sp-2);
        flex-wrap: wrap;
        padding-top: var(--lv-sp-2);
        border-top: 1px solid var(--lv-border);
    }
    .lv-tpl-actions-hint {
        flex: 1 1 10em;
        min-width: 0;
        font-size: var(--lv-type-meta-size);
        line-height: var(--lv-lh-meta);
        color: var(--lv-color-text-muted);
    }
    .lv-tpl button {
        touch-action: manipulation;
    }
    .lv-tpl button:focus-visible,
    .lv-tpl select:focus-visible,
    .lv-tpl input:focus-visible {
        outline: none;
        box-shadow: var(--lv-focus-ring);
    }
    .lv-tpl-save {
        font-weight: var(--lv-fw-semibold);
    }

    /* ≤780px（以及由实测宽度判定的 stack）：预览与表单控件改为单列、加大触达区域 */
    .lv-tpl[data-layout="stack"] .lv-tpl-preview-grid {
        grid-template-columns: minmax(0, 1fr);
    }
    .lv-tpl[data-layout="stack"] .lv-tpl-body {
        max-height: none;
    }
    .lv-tpl[data-layout="stack"] .lv-tpl-row {
        flex-direction: column;
        align-items: stretch;
    }
    .lv-tpl[data-layout="stack"] .lv-tpl-label {
        min-width: 0;
    }
    .lv-tpl[data-layout="stack"] .lv-tpl-input,
    .lv-tpl[data-layout="stack"] .lv-tpl-chip,
    .lv-tpl[data-layout="stack"] .lv-tpl-seg-btn,
    .lv-tpl[data-layout="stack"] .lv-tpl-check {
        min-height: 44px;
    }
    .lv-tpl[data-layout="stack"] .lv-tpl-field-grid {
        grid-template-columns: minmax(0, 1fr);
    }
    .lv-tpl[data-layout="stack"] .lv-tpl-actions button {
        flex: 1 1 auto;
        min-width: 0;
        min-height: 44px;
    }

    @media (max-width: 780px) {
        .lv-tpl-preview-grid {
            grid-template-columns: minmax(0, 1fr);
        }
        .lv-tpl-body {
            max-height: none;
        }
    }

    @media (prefers-reduced-motion: reduce) {
        .lv-tpl * {
            transition: none !important;
            animation: none !important;
        }
    }
</style>
