/**
 * WO-06 设置页收尾交接测试（node + happy-dom，不依赖真实内核）。
 *
 * 覆盖：
 * 1) WO-03 模板注册表契约：可制卡模板 3 个 / 不可制卡 15 个，二者互斥且和为全量；
 * 2) 设置页模板下拉只渲染 cardsGenerateTemplates()，历史不兼容值给出显式「当前值不适用」提示；
 * 3) WO-01 Esc 仲裁：设置页接入 lvSurfaceStack（surfaceId=lv-settings-panel），Esc 由栈顶派发；
 * 4) 3.9 加密本：落盘笔记本下拉过滤加密本 + 原值被取消时显式提示；.lvcards 导入跳过加密导入本；
 * 5) 密钥清空：清空只发 __clearSecrets（删槽位语义），不落空串/明文；清空后重新输入不会被吞。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/svelte";
import zh from "../public/i18n/zh-CN.json";
import en from "../public/i18n/en.json";
import { defaultSettings } from "../src/core/settings";
import { PROMPT_TEMPLATES, cardsGenerateTemplates, incompatibleCardsTemplateIDs } from "../src/core/prompt-templates";
import { lvSurfaceStack } from "../src/libs/lv-notice-kit";
import Settings from "../src/ui/settings.svelte";

const fakes = vi.hoisted(() => ({
    detectSqlite: vi.fn(),
    confirm: vi.fn(),
    getNotebooks: vi.fn(),
    createNotebook: vi.fn(),
    createDoc: vi.fn(),
    sqlQuery: vi.fn(),
    getDecks: vi.fn(),
    getCards: vi.fn(),
    createDeck: vi.fn(),
    addCards: vi.fn(),
    setBlockAttrs: vi.fn(),
}));

vi.mock("siyuan", () => ({ showMessage: vi.fn() }));
vi.mock("../src/api/anki-host", () => ({ detectSqlite: fakes.detectSqlite, openSqliteFile: vi.fn() }));
vi.mock("../src/libs/dialog", () => ({ confirmDialog: vi.fn(), confirmDialogBool: fakes.confirm }));
vi.mock("../src/api/siyuan", () => ({
    getNotebooks: fakes.getNotebooks,
    createNotebook: fakes.createNotebook,
    createDocWithMd: fakes.createDoc,
    sqlQuery: fakes.sqlQuery,
    setBlockAttrs: fakes.setBlockAttrs,
}));
vi.mock("../src/api/riff", () => ({
    createRiffDeck: fakes.createDeck,
    getRiffDecks: fakes.getDecks,
    getRiffCards: fakes.getCards,
}));
vi.mock("../src/api/due-shared", () => ({
    addRiffCards: fakes.addCards,
    formatRiffCardEntryError: (_e: unknown, _t: unknown, message: string) => message,
}));

const DOC_ID = "20261018000001-abcdefg";
const DECK_ID = "20261018000003-abcdefg";
const PLAIN_NB = "20261018000002-plain01";
const ENCRYPTED_NB = "20261018000002-crypt01";

function makeCtx(i18n: typeof zh | typeof en = zh, overrides: Record<string, unknown> = {}) {
    return {
        i18n,
        settings: defaultSettings(),
        save: vi.fn(async () => {}),
        close: vi.fn(),
        exportRevlog: vi.fn(),
        clearRevlog: vi.fn(),
        backup: { export: vi.fn(), restore: vi.fn(async () => {}) },
        redetectV2: vi.fn(async () => ""),
        getV2Status: vi.fn(() => ""),
        getSuspendedCount: vi.fn(() => 0),
        restoreAllSuspended: vi.fn(),
        testAnkiClient: vi.fn(async () => ""),
        storageStats: vi.fn(() => []),
        exportSettings: vi.fn(),
        getNotebooks: vi.fn(async () => [] as { id: string; name: string }[]),
        exportRevlogCsv: vi.fn(),
        importRevlogCsv: vi.fn(async () => ({ added: 0, skipped: 0 })),
        importRevlogMerge: vi.fn(async () => ({ added: 0, skipped: 0, forks: 0 })),
        ...overrides,
    };
}

function templateSelect(container: HTMLElement): HTMLSelectElement {
    const select = [...container.querySelectorAll<HTMLSelectElement>("select")]
        .find(el => el.getAttribute("aria-label") === zh.settings.aiPromptTemplate);
    if (!select) throw new Error("AI prompt template select not found");
    return select;
}

function aiSectionSelect(container: HTMLElement): HTMLSelectElement {
    const select = container.querySelector<HTMLSelectElement>("#sec-aiSection select");
    if (!select) throw new Error("AI section select not found");
    return select;
}

function notices(container: HTMLElement): string {
    return Array.from(container.querySelectorAll(".lv-notice"), node => node.textContent ?? "").join(" ");
}

beforeEach(() => {
    vi.clearAllMocks();
    Object.defineProperty(window, "siyuan", {
        configurable: true,
        value: { languages: { cancel: "Cancel", confirm: "Save" } },
    });
    fakes.detectSqlite.mockReturnValue({ available: false });
    fakes.confirm.mockResolvedValue(true);
    fakes.getNotebooks.mockResolvedValue([]);
    fakes.getDecks.mockResolvedValue([]);
    fakes.getCards.mockResolvedValue({ blocks: [], total: 0, pageCount: 0 });
    fakes.createNotebook.mockResolvedValue("20261018000002-created");
    fakes.createDoc.mockResolvedValue(DOC_ID);
    fakes.createDeck.mockResolvedValue({ id: DECK_ID, name: "Demo" });
    fakes.addCards.mockResolvedValue(null);
    fakes.sqlQuery.mockResolvedValue([]);
});

afterEach(() => {
    cleanup();
});

describe("WO-03 模板注册表：制卡可用 / 不可用分布", () => {
    it("可制卡 3 个、不可制卡 15 个，互斥且覆盖全量注册表", () => {
        const usable = cardsGenerateTemplates();
        const blocked = incompatibleCardsTemplateIDs();
        expect(usable.map(tpl => tpl.id)).toEqual(["generic", "exam", "language"]);
        expect(blocked).toHaveLength(15);
        expect(usable).toHaveLength(3);
        expect(usable.length + blocked.length).toBe(PROMPT_TEMPLATES.length);
        expect(PROMPT_TEMPLATES).toHaveLength(18);
        for (const tpl of usable) expect(blocked).not.toContain(tpl.id);
        // 每个可制卡模板都必须真正带 q/a 字段与材料类输入
        for (const tpl of usable) {
            expect(tpl.tasks).toContain("cards-generate");
            expect(tpl.output).toBe("cards-json");
            expect(tpl.systemPrompt).toMatch(/"q"\s*:/);
            expect(tpl.systemPrompt).toMatch(/"a"\s*:/);
        }
    });
});

describe("设置页模板下拉（WO-06）", () => {
    /** 模板/密钥控件只在自定义端点模式渲染（思源内置 AI 无这些项） */
    const customMode = () => makeCtx(zh, { settings: { ...defaultSettings(), aiMode: "custom" } });

    it("只渲染 cardsGenerateTemplates()，不含任何不可兼容模板 id", async () => {
        const view = render(Settings, { ctx: customMode() });
        const select = await waitFor(() => templateSelect(view.container));
        const values = [...select.options].map(option => option.value);
        expect(values).toEqual(["", ...cardsGenerateTemplates().map(tpl => tpl.id)]);
        for (const id of incompatibleCardsTemplateIDs()) expect(values).not.toContain(id);
        // 口径对用户可见：说明只列可制卡模板
        expect(view.container.textContent).toContain(zh.settings.aiPromptTemplateCardsOnly.split("${shown}")[0].trim());
    });

    it("选中模板后写入该模板 systemPrompt，清空选项则回到内置默认", async () => {
        const view = render(Settings, { ctx: customMode() });
        const select = await waitFor(() => templateSelect(view.container));
        const textarea = view.container.querySelector<HTMLTextAreaElement>("#sec-aiSection textarea");
        expect(textarea).toBeTruthy();

        await fireEvent.change(select, { target: { value: "exam" } });
        const exam = PROMPT_TEMPLATES.find(tpl => tpl.id === "exam")!;
        await waitFor(() => expect(textarea!.value).toBe(exam.systemPrompt));

        await fireEvent.change(select, { target: { value: "" } });
        await waitFor(() => expect(textarea!.value).toBe(""));
    });

    it("历史配置落在不兼容模板上：显式提示「当前值不适用」而不是静默", async () => {
        const legacy = PROMPT_TEMPLATES.find(tpl => tpl.id === "material-scan")!;
        const ctx = customMode();
        ctx.settings = { ...defaultSettings(), aiMode: "custom", aiPromptTemplate: legacy.systemPrompt };
        const view = render(Settings, { ctx });

        await waitFor(() => expect(notices(view.container)).toContain("当前值不适用"));
        const expected = zh.settings.aiPromptTemplateIncompatible
            .replace("${name}", String((zh as unknown as Record<string, string>)[legacy.nameKey]));
        expect(notices(view.container)).toContain(expected);
        // 下拉本身不展示该不可兼容模板
        const select = templateSelect(view.container);
        expect([...select.options].map(option => option.value)).not.toContain(legacy.id);
        // 文案中英文都真实存在（不是中文兜底）
        expect(en.settings.aiPromptTemplateIncompatible).not.toBe(zh.settings.aiPromptTemplateIncompatible);
        expect(en.settings.aiPromptTemplateCardsOnly).not.toBe(zh.settings.aiPromptTemplateCardsOnly);
    });
});

describe("Esc 仲裁：设置页接入 lvSurfaceStack（WO-01 交接）", () => {
    it("挂载后注册 lv-settings-panel 浮层，Esc 走栈顶派发关闭", async () => {
        const ctx = makeCtx();
        const view = render(Settings, { ctx });
        await waitFor(() => expect(lvSurfaceStack.top()?.id).toBe("lv-settings-panel"));

        // Esc 在浮层栈仲裁下派发到设置页 requestClose（draft 未改动 → 直接关闭）
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        await waitFor(() => expect(ctx.close).toHaveBeenCalledOnce());
        expect(view.container.querySelector(".lv-settings")).toBeTruthy();
    });

    it("卸载后从浮层栈移除，不残留全局 Esc 仲裁项", async () => {
        const ctx = makeCtx();
        const view = render(Settings, { ctx });
        await waitFor(() => expect(lvSurfaceStack.top()?.id).toBe("lv-settings-panel"));
        view.unmount();
        await waitFor(() => {
            expect(lvSurfaceStack.top()?.id).not.toBe("lv-settings-panel");
        });
    });
});

describe("3.9 加密笔记本准入（WO-06）", () => {
    it("落盘笔记本下拉过滤加密本，并说明隐藏数量", async () => {
        const ctx = makeCtx(zh, {
            getNotebooks: vi.fn(async () => [
                { id: PLAIN_NB, name: "普通笔记本" },
                { id: ENCRYPTED_NB, name: "加密笔记本", encrypted: true },
            ]),
        });
        const view = render(Settings, { ctx });
        const select = await waitFor(() => aiSectionSelect(view.container));
        await waitFor(() => expect([...select.options].map(o => o.value)).toContain(PLAIN_NB));
        const values = [...select.options].map(o => o.value);
        expect(values).not.toContain(ENCRYPTED_NB);
        expect(view.container.textContent).toContain(
            zh.settings.targetNotebookEncryptedHidden.replace("${n}", "1"),
        );
    });

    it("原落盘值是加密本：取消选择并显式提示原因，不静默保留不可用值", async () => {
        const ctx = makeCtx(zh, {
            getNotebooks: vi.fn(async () => [
                { id: PLAIN_NB, name: "普通笔记本" },
                { id: ENCRYPTED_NB, name: "加密笔记本", state: "Unlocked" },
            ]),
            settings: { ...defaultSettings(), targetNotebookId: ENCRYPTED_NB },
        });
        const view = render(Settings, { ctx });
        await waitFor(() => expect(view.container.textContent).toContain(
            zh.settings.targetNotebookEncryptedCurrent.replace("${name}", "加密笔记本"),
        ));
        const select = await waitFor(() => aiSectionSelect(view.container));
        expect(select.value).toBe("");
    });

    it(".lvcards 导入跳过加密导入本，改为新建普通导入本再落文档", async () => {
        fakes.getNotebooks.mockResolvedValue([
            { id: ENCRYPTED_NB, name: "小驴闪卡导入", encrypted: true },
        ]);
        const view = render(Settings, { ctx: makeCtx(), initialSection: "imports" });
        const input = view.container.querySelector<HTMLInputElement>(
            "input[type=file][accept='.lvcards,.json,application/json']",
        )!;
        const raw = JSON.stringify({
            format: "lvcards.v1",
            version: 1,
            createdAt: Date.now(),
            generator: "wo06-test",
            deck: { id: "pkg-deck", name: "Demo" },
            cards: [{ id: "pkg-1", kind: "qa", markdown: "Question 1 ==Answer 1==" }],
        });
        Object.defineProperty(input, "files", { configurable: true, value: [new File([raw], "cards.lvcards")] });
        await fireEvent.change(input);

        await waitFor(() => expect(fakes.createDoc).toHaveBeenCalledOnce());
        expect(fakes.createNotebook).toHaveBeenCalledWith("小驴闪卡导入");
        expect(fakes.createDoc.mock.calls[0][0]).toBe("20261018000002-created");
        expect(fakes.createDoc.mock.calls[0][0]).not.toBe(ENCRYPTED_NB);
    });
});

describe("密钥清空槽语义（WO-06）", () => {
    function keyInput(container: HTMLElement): HTMLInputElement {
        const input = container.querySelector<HTMLInputElement>("#sec-aiSection input[type=password]");
        if (!input) throw new Error("AI key input not found");
        return input;
    }

    function clearKeyButton(container: HTMLElement): HTMLButtonElement {
        const button = [...container.querySelectorAll<HTMLButtonElement>("#sec-aiSection button")]
            .find(el => (el.textContent ?? "").includes("清除密钥"));
        if (!button) throw new Error("clear key button not found");
        return button;
    }

    function saveButton(container: HTMLElement): HTMLButtonElement {
        const button = [...container.querySelectorAll<HTMLButtonElement>(".lv-settings-sticky-footer button")]
            .find(el => (el.textContent ?? "").includes("Save"));
        if (!button) throw new Error("save button not found");
        return button;
    }

    it("清空只发 __clearSecrets，载荷里密钥为空串（删槽位由宿主完成，不落明文）", async () => {
        const ctx = makeCtx(zh, {
            settings: { ...defaultSettings(), aiMode: "custom", aiKeyConfigured: true },
        });
        const view = render(Settings, { ctx });
        await waitFor(() => expect(clearKeyButton(view.container)).toBeTruthy());

        await fireEvent.click(clearKeyButton(view.container));
        await fireEvent.click(saveButton(view.container));

        await waitFor(() => expect(ctx.save).toHaveBeenCalledOnce());
        const payload = ctx.save.mock.calls[0][0] as unknown as { aiKey: string; aiKeyConfigured: boolean; __clearSecrets: { aiKey?: boolean } };
        expect(payload.__clearSecrets.aiKey).toBe(true);
        expect(payload.aiKey).toBe("");
        expect(payload.aiKeyConfigured).toBe(false);
    });

    it("清空后重新输入新密钥：撤销清空标记，新密钥不被吞", async () => {
        const ctx = makeCtx(zh, {
            settings: { ...defaultSettings(), aiMode: "custom", aiKeyConfigured: true },
        });
        const view = render(Settings, { ctx });
        await waitFor(() => expect(clearKeyButton(view.container)).toBeTruthy());

        await fireEvent.click(clearKeyButton(view.container));
        await fireEvent.input(keyInput(view.container), { target: { value: "sk-wo06-new" } });
        await fireEvent.click(saveButton(view.container));

        await waitFor(() => expect(ctx.save).toHaveBeenCalledOnce());
        const payload = ctx.save.mock.calls[0][0] as unknown as { aiKey: string; __clearSecrets?: { aiKey?: boolean } };
        expect(payload.aiKey).toBe("sk-wo06-new");
        expect(payload.__clearSecrets?.aiKey).not.toBe(true);
    });
});
