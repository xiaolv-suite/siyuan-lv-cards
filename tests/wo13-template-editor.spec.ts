import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import TemplateEditor, {
    buildSpecPlaceholderHtml,
    collectDraftIssues,
    diffDraft,
    normalizeDraft,
    resetDraft,
    resolveTemplateEditorLayout,
    sanitizeTemplatePreviewHtml,
    validateTemplateDraft,
    TEMPLATE_EDITOR_STACK_BREAKPOINT,
    TEMPLATE_FIELD_TYPES,
    type TemplateEditorDraft,
    type TemplateEditorSavePayload,
    type TemplateEditorSchema,
    type TemplateEditorTemplate,
} from "../src/ui/template-editor.svelte";

/**
 * WO-13 轨 B：可视化 CardSchema / CardTemplate 设计器。
 * 覆盖：校验拦截、重置回基线、保存 payload 深拷贝、预览净化、窄屏堆叠、朗读只在点击时触发。
 */

function makeSchema(overrides: Partial<TemplateEditorSchema> = {}): TemplateEditorSchema {
    return {
        id: "schema-1",
        name: "基础字段",
        fields: [
            { id: "f-question", name: "问题", type: "text", required: true, tts: { language: "auto", rate: 1, pitch: 1 } },
            { id: "f-answer", name: "答案", type: "block", tts: { language: "zh-CN", rate: 1, pitch: 1 } },
        ],
        ...overrides,
    };
}

function makeTemplate(overrides: Partial<TemplateEditorTemplate> = {}): TemplateEditorTemplate {
    return {
        id: "tpl-1",
        schemaID: "schema-1",
        name: "问答模板",
        frontSpec: { side: "front", type: "block", fields: ["f-question"], prefix: "", suffix: "" },
        backSpec: { side: "back", type: "block", fields: ["f-answer"], prefix: "", suffix: "" },
        generationRule: { mode: "static", variantKey: "qa:main" },
        enabled: true,
        ...overrides,
    };
}

function makeDraft(): TemplateEditorDraft {
    return normalizeDraft({ schema: makeSchema(), template: makeTemplate(), ttsByField: null });
}

function baseProps(extra: Record<string, unknown> = {}) {
    return {
        i18n: {},
        schema: makeSchema(),
        templates: [makeTemplate()],
        sample: { frontHtml: "<p>问题：TCP 是什么？</p>", backHtml: "<p>传输控制协议</p>", note: "TCP" },
        onSave: vi.fn(async () => undefined),
        onClose: vi.fn(),
        ...extra,
    };
}

function setInputValue(element: HTMLElement, value: string): void {
    (element as HTMLInputElement).value = value;
}

const savedPayloadOf = (spy: any, callIndex = 0): TemplateEditorSavePayload =>
    spy.mock.calls[callIndex][0] as TemplateEditorSavePayload;

beforeEach(() => {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1024 });
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 800 });
});

afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
});

describe("WO-13 轨 B · 模板编辑器纯逻辑", () => {
    it("校验拦下空名称 / 重复字段名 / 映射指向不存在字段", () => {
        const draft = makeDraft();
        draft.template.name = "   ";
        draft.schema.fields[1].name = "问题";
        draft.template.frontSpec.fields = ["f-question", "f-missing"];

        const messages = validateTemplateDraft(draft);
        expect(messages.some(m => m.includes("模板名称不能为空"))).toBe(true);
        expect(messages.some(m => m.includes("重复"))).toBe(true);
        expect(messages.some(m => m.includes("正面映射引用了不存在的字段「f-missing」"))).toBe(true);

        // 结构化校验带 scope/fieldID，供 UI 定位 aria-invalid
        const issues = collectDraftIssues(draft);
        expect(issues.some(issue => issue.scope === "mapping" && issue.side === "front")).toBe(true);
        expect(issues.some(issue => issue.scope === "template")).toBe(true);
    });

    it("校验 TTS 越界与非法 generationRule.mode 都报错", () => {
        const rate = makeDraft();
        rate.ttsByField["f-question"].rate = 3;
        expect(validateTemplateDraft(rate).some(m => m.includes("语速"))).toBe(true);

        const pitch = makeDraft();
        pitch.ttsByField["f-question"].pitch = -1;
        expect(validateTemplateDraft(pitch).some(m => m.includes("音高"))).toBe(true);

        const mode = makeDraft();
        mode.template.generationRule = { mode: "weird" };
        expect(validateTemplateDraft(mode).some(m => m.includes("generationRule.mode"))).toBe(true);

        // 合法三态 + 未设置都放行
        for (const legal of ["static", "auto", "dynamic", ""]) {
            const draft = makeDraft();
            draft.template.generationRule = legal ? { mode: legal } : {};
            expect(validateTemplateDraft(draft)).toEqual([]);
        }
    });

    it("normalizeDraft 归一化字段/映射/TTS，resetDraft 深拷贝后 diff 为空", () => {
        const draft = normalizeDraft({
            schema: {
                id: "  schema-9  ",
                name: "X",
                fields: [
                    { id: "a", name: "A", type: "weird" },
                    { id: "b", name: "B", type: "text", tts: { rate: 9, pitch: -3 } },
                ],
            },
            template: {
                id: "tpl-9",
                schemaID: "schema-9",
                name: "T",
                frontSpec: { fields: ["a", "a", " ", "b"] },
                backSpec: {},
            },
            ttsByField: { a: { language: "", rate: 5, pitch: -1 } },
        });

        expect(draft.schema.id).toBe("schema-9");
        expect(draft.schema.fields[0].type).toBe("text");
        expect(draft.template.frontSpec.fields).toEqual(["a", "b"]);
        expect(draft.template.frontSpec.side).toBe("front");
        expect(draft.template.frontSpec.type).toBe("block");
        expect(draft.template.backSpec.side).toBe("back");
        expect(draft.ttsByField.a).toEqual({ language: "auto", rate: 2, pitch: 0 });
        expect(draft.ttsByField.b).toEqual({ language: "auto", rate: 2, pitch: 0 });

        const clone = resetDraft(draft);
        expect(clone).not.toBe(draft);
        expect(clone.schema).not.toBe(draft.schema);
        expect(diffDraft(draft, clone)).toEqual([]);

        // 深拷贝：改克隆体不影响原草稿
        clone.schema.fields[0].name = "改过";
        expect(draft.schema.fields[0].name).toBe("A");
    });

    it("diffDraft 逐条描述字段/映射/语音变更", () => {
        const base = makeDraft();
        const next = resetDraft(base);
        next.schema.fields[0].name = "题干";
        next.template.frontSpec.fields = ["f-question", "f-answer"];
        next.ttsByField["f-question"].rate = 1.4;
        next.template.name = "问答模板 V2";

        const changes = diffDraft(base, next);
        expect(changes.some(item => item.includes("改名为「题干」"))).toBe(true);
        expect(changes.some(item => item.includes("正面映射"))).toBe(true);
        expect(changes.some(item => item.includes("语速：1 → 1.4"))).toBe(true);
        expect(changes.some(item => item.includes("模板名称"))).toBe(true);
    });

    it("宽度断点：≤780 堆叠，>780 分栏", () => {
        expect(resolveTemplateEditorLayout(390)).toBe("stack");
        expect(resolveTemplateEditorLayout(TEMPLATE_EDITOR_STACK_BREAKPOINT)).toBe("stack");
        expect(resolveTemplateEditorLayout(TEMPLATE_EDITOR_STACK_BREAKPOINT + 1)).toBe("split");
        expect(resolveTemplateEditorLayout(0)).toBe("split");
        expect(resolveTemplateEditorLayout(Number.NaN)).toBe("split");
    });

    it("预览净化只留白名单标签/属性，脚本与 on* 一律丢弃", () => {
        const html = [
            '<p class="p">正文</p>',
            '<script>window.__pwned = 1;</script>',
            '<img src="assets/a.png" onerror="window.__pwned = 2" alt="图">',
            '<a href="javascript:alert(1)">坏链</a>',
            '<table><thead><tr><th>标题</th></tr></thead><tbody><tr><td>1</td></tr></tbody></table>',
            '<custom-tag>保留文字</custom-tag>',
        ].join("");
        const clean = sanitizeTemplatePreviewHtml(html);
        expect(clean).toContain("正文");
        expect(clean).not.toContain("script");
        expect(clean).not.toContain("__pwned");
        expect(clean).not.toContain("onerror");
        expect(clean).not.toContain("javascript:");
        expect(clean).toContain('src="assets/a.png"');
        expect(clean).toContain("<table>");
        expect(clean).toContain("<td>1</td>");
        expect(clean).toContain("保留文字");
        expect(clean).not.toContain("custom-tag");
        // style 属性保留，但含 expression/import 的样式被剔除
        expect(sanitizeTemplatePreviewHtml('<span style="color:red">字</span>')).toContain("color:red");
        expect(sanitizeTemplatePreviewHtml('<span style="behavior:url(x)">字</span>')).not.toContain("behavior");
    });

    it("占位预览按字段映射生成并转义前缀文案", () => {
        const fields = makeSchema().fields;
        const html = buildSpecPlaceholderHtml({ side: "front", fields: ["f-question"], prefix: "<b>题干</b>" }, fields);
        expect(html).toContain("&lt;b&gt;题干&lt;/b&gt;");
        expect(html).toContain("［问题］");
        expect(buildSpecPlaceholderHtml({ fields: [] }, fields)).toContain("未映射字段");
    });
});

describe("WO-13 轨 B · 模板编辑器组件", () => {
    it("校验失败阻断 onSave，并在 role=alert 里逐条显示 + aria-invalid", async () => {
        const props = baseProps();
        render(TemplateEditor, props);

        const nameInput = screen.getByTestId("lv-tpl-template-name");
        setInputValue(nameInput, "   ");
        await fireEvent.input(nameInput);
        await fireEvent.click(screen.getByTestId("lv-tpl-save"));

        expect(props.onSave).not.toHaveBeenCalled();
        await waitFor(() => expect(screen.getByRole("alert")).toBeTruthy());
        const alert = screen.getByRole("alert");
        expect(alert.textContent).toContain("模板名称不能为空");
        expect(nameInput.getAttribute("aria-invalid")).toBe("true");
    });

    it("合法草稿保存：onSave 只调用一次，payload 含 schema/template/ttsByField 且为深拷贝", async () => {
        const onSave = vi.fn(async () => undefined);
        render(TemplateEditor, baseProps({ onSave }));

        const nameInput = screen.getByTestId("lv-tpl-template-name");
        setInputValue(nameInput, "问答模板 V2");
        await fireEvent.input(nameInput);
        await fireEvent.click(screen.getByTestId("lv-tpl-save"));

        await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
        const payload = savedPayloadOf(onSave);
        expect(payload.template.name).toBe("问答模板 V2");
        expect(payload.schema.id).toBe("schema-1");
        expect(payload.schema.fields).toHaveLength(2);
        expect(payload.ttsByField["f-question"]).toEqual({ language: "auto", rate: 1, pitch: 1 });
        expect(payload.changes.some(item => item.includes("模板名称"))).toBe(true);

        // 保存成功 ⇒ 快照更新、未保存角标消失
        await waitFor(() => expect(screen.queryByTestId("lv-tpl-dirty")).toBeNull());

        // 提交后继续编辑草稿，不得反向改动已交给宿主的 payload
        setInputValue(nameInput, "提交后又改");
        await fireEvent.input(nameInput);
        expect(payload.template.name).toBe("问答模板 V2");
        expect(payload.schema.fields[0].name).toBe("问题");
        expect(screen.getByTestId("lv-tpl-dirty")).toBeTruthy();
    });

    it("重置：有变更时可用，点击后回到基线且角标消失", async () => {
        render(TemplateEditor, baseProps());

        const nameInput = screen.getByTestId("lv-tpl-template-name");
        const resetBtn = screen.getByTestId("lv-tpl-reset") as HTMLButtonElement;
        expect(resetBtn.disabled).toBe(true);
        expect(screen.queryByTestId("lv-tpl-dirty")).toBeNull();

        setInputValue(nameInput, "改过的名字");
        await fireEvent.input(nameInput);
        await waitFor(() => expect(screen.getByTestId("lv-tpl-dirty")).toBeTruthy());
        expect(resetBtn.disabled).toBe(false);

        await fireEvent.click(resetBtn);
        expect((nameInput as HTMLInputElement).value).toBe("问答模板");
        expect(screen.queryByTestId("lv-tpl-dirty")).toBeNull();
        expect(resetBtn.disabled).toBe(true);
    });

    it("预览：默认双面、可切正面/背面，恶意 HTML 被净化", async () => {
        const sample = {
            frontHtml: '<p>问题</p><script>window.__pwned = 1;</script><img src="x.png" onerror="window.__pwned = 2">',
            backHtml: '<p>答案</p><a href="javascript:alert(1)">坏链路</a><b onclick="window.__pwned = 3">粗体</b>',
        };
        render(TemplateEditor, baseProps({ sample }));

        const frontPane = screen.getByTestId("lv-tpl-preview-pane-front");
        expect(frontPane.textContent).toContain("问题");
        expect(frontPane.querySelector("script")).toBeNull();
        expect(frontPane.innerHTML).not.toContain("onerror");
        expect(frontPane.querySelector("img")?.getAttribute("src")).toBe("x.png");
        expect(screen.getByTestId("lv-tpl-preview-pane-back")).toBeTruthy();

        await fireEvent.click(screen.getByTestId("lv-tpl-preview-front"));
        expect(screen.getByTestId("lv-tpl-preview-pane-front")).toBeTruthy();
        expect(screen.queryByTestId("lv-tpl-preview-pane-back")).toBeNull();

        await fireEvent.click(screen.getByTestId("lv-tpl-preview-back"));
        const backPane = screen.getByTestId("lv-tpl-preview-pane-back");
        expect(backPane.textContent).toContain("答案");
        // 白名单之外的 <a> 被拆标签（保留文字），伪协议链接不残留
        expect(backPane.querySelector("a")).toBeNull();
        expect(backPane.textContent).toContain("坏链路");
        expect(backPane.innerHTML).not.toContain("javascript:");
        expect(backPane.innerHTML).not.toContain("onclick");
        expect(backPane.textContent).toContain("粗体");
    });

    it("预览：无 sample 时按字段映射生成占位内容", async () => {
        render(TemplateEditor, baseProps({ sample: undefined }));
        expect(screen.getByTestId("lv-tpl-preview-pane-front").textContent).toContain("［问题］");
        expect(screen.getByTestId("lv-tpl-preview-pane-back").textContent).toContain("［答案］");
    });

    it("390×844 窄屏为堆叠，恢复宽视口后回到分栏", async () => {
        Object.defineProperty(window, "innerWidth", { configurable: true, value: 390 });
        Object.defineProperty(window, "innerHeight", { configurable: true, value: 844 });
        render(TemplateEditor, baseProps());

        const root = screen.getByTestId("lv-template-editor");
        expect(root.getAttribute("data-layout")).toBe("stack");
        expect(root.getAttribute("aria-busy")).toBe("false");

        Object.defineProperty(window, "innerWidth", { configurable: true, value: 1280 });
        await fireEvent(window, new Event("resize"));
        expect(root.getAttribute("data-layout")).toBe("split");
    });

    it("朗读预览只在点击时触发，未注入 onSpeak 时不渲染按钮", async () => {
        const onSpeak = vi.fn();
        const props = baseProps({ onSpeak });
        render(TemplateEditor, props);
        expect(onSpeak).not.toHaveBeenCalled();

        await fireEvent.click(screen.getByTestId("lv-tpl-tts-speak-0"));
        expect(onSpeak).toHaveBeenCalledTimes(1);
        // 第三个参数是该字段草稿里的分面 TTS 参数（默认 auto/1/1），宿主据此建会话
        expect(onSpeak).toHaveBeenCalledWith("f-question", "TCP", expect.objectContaining({
            language: expect.any(String),
            rate: expect.any(Number),
            pitch: expect.any(Number),
        }));

        cleanup();
        render(TemplateEditor, baseProps());
        expect(screen.queryByTestId("lv-tpl-tts-speak-0")).toBeNull();
    });

    it("字段编辑：改名有未保存角标，删字段同步摘掉正反面映射", async () => {
        render(TemplateEditor, baseProps());

        const fieldName = screen.getByTestId("lv-tpl-field-name-0");
        setInputValue(fieldName, "题干");
        await fireEvent.input(fieldName);
        expect((fieldName as HTMLInputElement).value).toBe("题干");
        expect(screen.getByTestId("lv-tpl-dirty")).toBeTruthy();

        expect(screen.getByTestId("lv-tpl-map-back-f-answer")).toBeTruthy();
        await fireEvent.click(screen.getByTestId("lv-tpl-field-remove-1"));
        expect(screen.queryByTestId("lv-tpl-field-name-1")).toBeNull();
        expect(screen.queryByTestId("lv-tpl-map-back-f-answer")).toBeNull();

        await fireEvent.click(screen.getByTestId("lv-tpl-add-field"));
        // 删掉一个字段后再新增：id 递增（field-2），落在当前末尾
        expect(screen.getByTestId("lv-tpl-field-1")).toBeTruthy();
        expect((screen.getByTestId("lv-tpl-field-name-1") as HTMLInputElement).value).toBe("新字段 2");
    });

    it("勾选正反面映射会改动草稿并体现在保存 payload", async () => {
        const onSave = vi.fn(async () => undefined);
        render(TemplateEditor, baseProps({ onSave }));

        const chip = screen.getByTestId("lv-tpl-map-front-f-answer");
        const checkbox = chip.querySelector("input") as HTMLInputElement;
        checkbox.checked = true;
        await fireEvent.change(checkbox);
        expect(chip.classList.contains("is-on")).toBe(true);
        expect(screen.getByTestId("lv-tpl-dirty")).toBeTruthy();

        await fireEvent.click(screen.getByTestId("lv-tpl-save"));
        await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
        const payload = savedPayloadOf(onSave);
        expect(payload.template.frontSpec.fields).toEqual(["f-question", "f-answer"]);
        expect(payload.changes.some(item => item.includes("正面映射"))).toBe(true);

        // 再点一次取消勾选
        checkbox.checked = false;
        await fireEvent.change(checkbox);
        await fireEvent.click(screen.getByTestId("lv-tpl-save"));
        await waitFor(() => expect(onSave).toHaveBeenCalledTimes(2));
        expect(savedPayloadOf(onSave, 1).template.frontSpec.fields).toEqual(["f-question"]);
    });

    it("Esc 只在焦点位于组件内时关闭（不抢上层弹层的 Esc）", async () => {
        const onClose = vi.fn();
        render(TemplateEditor, baseProps({ onClose }));

        const root = screen.getByTestId("lv-template-editor");
        root.focus();
        await fireEvent.keyDown(root, { key: "Escape" });
        expect(onClose).toHaveBeenCalledTimes(1);

        onClose.mockClear();
        (document.activeElement as HTMLElement | null)?.blur?.();
        await fireEvent.keyDown(document.body, { key: "Escape" });
        expect(onClose).not.toHaveBeenCalled();
    });

    it("只编辑模板（无 schema）：跳过字段校验，payload.schema 为空壳", async () => {
        const onSave = vi.fn(async () => undefined);
        render(TemplateEditor, { templates: [makeTemplate()], onSave });

        expect(screen.queryByTestId("lv-tpl-schema-name")).toBeNull();
        expect(screen.getByTestId("lv-tpl-template-only")).toBeTruthy();
        expect(screen.queryByTestId("lv-tpl-add-field")).toBeNull();

        await fireEvent.click(screen.getByTestId("lv-tpl-save"));
        await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
        const payload = savedPayloadOf(onSave);
        expect(payload.template.id).toBe("tpl-1");
        // 空壳 ⇒ 调用方应跳过 cardSchema 写入，绝不覆盖真实字段结构
        expect(payload.schema).toEqual({ id: "", name: "", fields: [] });
        expect(payload.changes.some(item => item.includes("模板名称"))).toBe(false);
    });

    it("业务失败不吞异常：onSave 抛错则保留草稿并显示可读原因", async () => {
        const onSave = vi.fn(async () => {
            throw new Error("revision conflict");
        });
        render(TemplateEditor, baseProps({ onSave }));

        await fireEvent.click(screen.getByTestId("lv-tpl-save"));
        await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
        await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("revision conflict"));
        // 失败保留现场：草稿可继续编辑与重试
        expect(screen.getByTestId("lv-tpl-save")).toBeTruthy();
        expect((screen.getByTestId("lv-tpl-save") as HTMLButtonElement).disabled).toBe(false);
    });

    it("样式只引用 CSS 变量，不写死颜色；自有类名统一 lv-tpl- 前缀", () => {
        const source = readFileSync(resolve(import.meta.dirname, "../src/ui/template-editor.svelte"), "utf8");
        const styleBlock = source.slice(source.indexOf("<style>"), source.lastIndexOf("</style>"));
        expect(styleBlock.includes("--lv-") || styleBlock.includes("--b3-")).toBe(true);
        expect(styleBlock).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
        expect(styleBlock).not.toMatch(/\brgba?\(/);
        expect(styleBlock).not.toMatch(/\bhsla?\(/);
        expect(TEMPLATE_FIELD_TYPES).toEqual(["text", "block", "image", "audio", "code"]);

        render(TemplateEditor, baseProps());
        const root = screen.getByTestId("lv-template-editor");
        const own = Array.from(root.classList).filter(name => !name.startsWith("b3-") && !name.startsWith("svelte-"));
        expect(own.length).toBeGreaterThan(0);
        expect(own.every(name => name.startsWith("lv-tpl"))).toBe(true);
    });
});
