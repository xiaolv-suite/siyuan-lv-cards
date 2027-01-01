/**
 * topic#110 闪卡 AI Key 状态一致性（P1）
 *
 * 覆盖孙堃裁决（msg#13607）后的最小修复：
 * 1) 新装默认内置 AI，已存 custom 保留；
 * 2) 读时以安全槽位为准（旧 aiKeyConfigured 只在密钥表不可读时兜底）；
 * 3) 启动一次性自愈（槽位确认空 + 无明文 + 旧 flag true → false，幂等）；
 * 4) setSecrets 写后只认服务端回显 data.items，响应不含 items 不能当成功；
 * 5) custom 缺 Key 的可见提示 + 显式「切到内置 AI」动作（不静默改选择）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import zh from "../public/i18n/zh-CN.json";
import { defaultSettings, normalizeSettings, stripSecretsForStorage } from "../src/core/settings";
import {
    CARDS_SECRET_SLOTS,
    bindCardsSecretSlots,
    readCardsSecretSlotState,
    resolveSecretPresence,
    verifySecretBindReadback,
} from "../src/core/secrets";
import { applyTier1PluginStores } from "../src/bootstrap/storage-loader";
import { SETTINGS_DATA } from "../src/bootstrap/storage-keys";
import { resolveCardsAiEligibility } from "../src/core/ai-route";
import Settings from "../src/ui/settings.svelte";
import AIWizard from "../src/ui/ai-wizard.svelte";

const fakes = vi.hoisted(() => ({
    detectSqlite: vi.fn(),
    confirm: vi.fn(),
    getNotebooks: vi.fn(),
    createNotebook: vi.fn(),
    createDoc: vi.fn(),
    sqlQuery: vi.fn(),
    setBlockAttrs: vi.fn(),
    getDecks: vi.fn(),
    getCards: vi.fn(),
    createDeck: vi.fn(),
    addCards: vi.fn(),
    riffDecks: vi.fn(),
    createRiffDeck: vi.fn(),
}));

vi.mock("svelte/transition", () => ({ fade: () => ({ duration: 0, css: () => "" }) }));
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
    createRiffDeck: fakes.createRiffDeck,
    getRiffDecks: fakes.getDecks,
    getRiffCards: fakes.getCards,
}));
vi.mock("../src/api/due-shared", () => ({
    addRiffCards: fakes.addCards,
    formatRiffCardEntryError: (_e: unknown, _t: unknown, message: string) => message,
}));
vi.mock("../src/api/ai", () => ({ classifyAiFailure: () => ({ cls: "network" }), isAICanceled: () => false }));

function setWindowSecrets(items: Array<{ name: string; value: string; allowedHosts?: null }> | null) {
    Object.defineProperty(window, "siyuan", {
        configurable: true,
        value: items === null
            ? { languages: { cancel: "Cancel", confirm: "Save" } }
            : { config: { secrets: { items } }, languages: { cancel: "Cancel", confirm: "Save" } },
    });
}

function makeLoaderPlugin(save: ReturnType<typeof vi.fn>, slotValue = "") {
    return {
        getSecret: (name: string) => (name === CARDS_SECRET_SLOTS.aiKey ? slotValue : ""),
        storageCoordinator: {
            isSlotReadOnly: () => false,
            save,
        },
    } as any;
}

function makeSettingsCtx(overrides: Record<string, unknown> = {}) {
    return {
        i18n: zh,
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

beforeEach(() => {
    vi.clearAllMocks();
    setWindowSecrets([]);
    fakes.detectSqlite.mockReturnValue({ available: false });
    fakes.confirm.mockResolvedValue(true);
    fakes.getNotebooks.mockResolvedValue([]);
    fakes.getDecks.mockResolvedValue([]);
    fakes.getCards.mockResolvedValue({ blocks: [], total: 0, pageCount: 0 });
    fakes.riffDecks.mockResolvedValue([{ id: "deck-a", name: "Default" }]);
});

afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
});

describe("topic#110 · 1. 新装默认内置 AI，老 custom 保留", () => {
    it("defaultSettings / normalizeSettings 默认 siyuan", () => {
        expect(defaultSettings().aiMode).toBe("siyuan");
        expect(normalizeSettings({}).aiMode).toBe("siyuan");
        expect(normalizeSettings({ aiMode: "bogus" }).aiMode).toBe("siyuan");
    });

    it("已存 custom 不强制迁移", () => {
        const stored = { ...defaultSettings(), aiMode: "custom", aiEndpoint: "https://open.bigmodel.cn/api/paas/v4/chat/completions", aiModel: "glm-4-flash" };
        const normalized = normalizeSettings(stored);
        expect(normalized.aiMode).toBe("custom");
        expect(normalized.aiEndpoint).toBe(stored.aiEndpoint);
        expect(normalized.aiModel).toBe("glm-4-flash");
    });
});

describe("topic#110 · 2. 读时以槽位为准", () => {
    it("槽位确认空 + 无明文 → 未配置，即使旧 flag true", () => {
        setWindowSecrets([]);
        const presence = resolveSecretPresence({ getSecret: () => "" }, "aiKey", "", true);
        expect(presence.hasKey).toBe(false);
        expect(presence.via).toBe("none");
        expect(presence.value).toBe("");
    });

    it("槽位有值优先于旧 flag（flag false 也判已配置）", () => {
        setWindowSecrets([{ name: CARDS_SECRET_SLOTS.aiKey, value: "sk-in-slot" }]);
        const presence = resolveSecretPresence({ getSecret: () => "sk-in-slot" }, "aiKey", "", false);
        expect(presence).toMatchObject({ hasKey: true, via: "slot", value: "sk-in-slot" });
    });

    it("有明文 → 已配置，且派生不改用户选择", () => {
        setWindowSecrets([]);
        const presence = resolveSecretPresence({ getSecret: () => "" }, "aiKey", "sk-legacy-plain", false);
        expect(presence).toMatchObject({ hasKey: true, via: "plaintext", value: "sk-legacy-plain" });
    });

    it("密钥表不可读（只读窗口/无 getSecret）→ 才用旧 flag 兜底", () => {
        setWindowSecrets(null);
        const state = readCardsSecretSlotState({}, CARDS_SECRET_SLOTS.aiKey);
        expect(state.available).toBe(false);
        const presence = resolveSecretPresence({}, "aiKey", "", true);
        expect(presence).toMatchObject({ hasKey: true, via: "flag", slotKnown: false });
    });

    it("只读/发布窗口返回的空密钥表不当成未配置（防误清）", () => {
        Object.defineProperty(window, "siyuan", {
            configurable: true,
            value: { isPublish: true, config: { readonly: true, secrets: { items: [] } } },
        });
        expect(readCardsSecretSlotState({}, CARDS_SECRET_SLOTS.aiKey).available).toBe(false);
        expect(resolveSecretPresence({}, "aiKey", "", true)).toMatchObject({ hasKey: true, via: "flag" });
    });

    it("路由资格不再只信 aiKeyConfigured", () => {
        const noKey = resolveCardsAiEligibility({
            aiMode: "custom",
            aiEndpoint: "https://api.example.com/v1",
            aiKeyConfigured: true,
        });
        expect(noKey.configured).toBe(false);
        expect(noKey.reason).toBe("key-missing");

        const verified = resolveCardsAiEligibility(
            { aiMode: "custom", aiEndpoint: "https://api.example.com/v1", aiKeyConfigured: true },
            { hasKey: true },
        );
        expect(verified.configured).toBe(true);
    });

    it("stripSecretsForStorage 不再让旧 true 无条件存活", () => {
        const stripped = stripSecretsForStorage({ ...defaultSettings(), aiKeyConfigured: true });
        expect(stripped.aiKey).toBe("");
        expect(stripped.aiKeyConfigured).toBe(false);
        // 明文会被剥掉；没有槽位证据时同样不能盖章「已配置」，否则换机导入就是假状态
        const withPlaintext = stripSecretsForStorage({ ...defaultSettings(), aiKey: "sk-plain", aiKeyConfigured: true });
        expect(withPlaintext.aiKey).toBe("");
        expect(withPlaintext.aiKeyConfigured).toBe(false);
    });
});

describe("topic#110 · 3. 启动一次性自愈（幂等）", () => {
    it("槽位空 + 无明文 + 旧 flag true → 清 false 并落盘一次", async () => {
        setWindowSecrets([]);
        const save = vi.fn(async () => {});
        const plugin = makeLoaderPlugin(save);

        await applyTier1PluginStores(plugin, {
            [SETTINGS_DATA]: { ...defaultSettings(), aiKeyConfigured: true, aiFallbackKeyConfigured: true },
        });

        expect(plugin.settings.aiKeyConfigured).toBe(false);
        expect(plugin.settings.aiFallbackKeyConfigured).toBe(false);
        expect(plugin.secretSlotBound.aiKey).toBe(false);
        expect(save).toHaveBeenCalledTimes(1);
        const persisted = save.mock.calls[0][1] as any;
        expect(persisted.aiKey).toBe("");
        expect(persisted.aiKeyConfigured).toBe(false);
        expect(persisted.aiFallbackKeyConfigured).toBe(false);
    });

    it("自愈幂等：第二轮用已落盘 settings 启动不再写盘", async () => {
        setWindowSecrets([]);
        const firstSave = vi.fn(async () => {});
        const first = makeLoaderPlugin(firstSave);
        await applyTier1PluginStores(first, {
            [SETTINGS_DATA]: { ...defaultSettings(), aiKeyConfigured: true },
        });
        const persisted = firstSave.mock.calls[0][1];

        const secondSave = vi.fn(async () => {});
        const second = makeLoaderPlugin(secondSave);
        await applyTier1PluginStores(second, { [SETTINGS_DATA]: persisted });

        expect(secondSave).not.toHaveBeenCalled();
        expect(second.settings.aiKeyConfigured).toBe(false);
    });

    it("槽位有值时不动（保留 true，不写盘）", async () => {
        setWindowSecrets([{ name: CARDS_SECRET_SLOTS.aiKey, value: "sk-in-slot" }]);
        const save = vi.fn(async () => {});
        const plugin = makeLoaderPlugin(save, "sk-in-slot");

        await applyTier1PluginStores(plugin, {
            [SETTINGS_DATA]: { ...defaultSettings(), aiKeyConfigured: true },
        });

        expect(plugin.settings.aiKeyConfigured).toBe(true);
        expect(plugin.settings.aiKey).toBe("sk-in-slot");
        expect(save).not.toHaveBeenCalled();
    });

    it("密钥表不可读时不清 flag（避免只读窗口误伤）", async () => {
        setWindowSecrets(null);
        const save = vi.fn(async () => {});
        const plugin = makeLoaderPlugin(save);

        await applyTier1PluginStores(plugin, {
            [SETTINGS_DATA]: { ...defaultSettings(), aiKeyConfigured: true },
        });

        expect(plugin.settings.aiKeyConfigured).toBe(true);
        expect(save).not.toHaveBeenCalled();
    });
});

describe("topic#110 · 4. setSecrets readback 校验", () => {
    function makeHost() {
        return { siyuan: { config: { secrets: { items: [] } } } } as any;
    }
    function makeResponse(body: unknown) {
        return {
            ok: true,
            status: 200,
            clone() { return this; },
            json: async () => body,
        };
    }

    it("verifySecretBindReadback：无 data.items → secret_unverified", () => {
        expect(verifySecretBindReadback({}, { [CARDS_SECRET_SLOTS.aiKey]: "sk-x" }))
            .toEqual({ ok: false, reason: "secret_unverified", items: null });
        expect(verifySecretBindReadback({ items: [] }, { [CARDS_SECRET_SLOTS.aiKey]: "sk-x" }).reason)
            .toBe("secret_readback_mismatch");
    });

    it("响应不含 items：不当成功，且不拿请求体污染本地缓存", async () => {
        const host = makeHost();
        let confReads = 0;
        const fetchFn = vi.fn(async (url: string) => {
            if (url === "/api/system/getConf") {
                confReads += 1;
                return confReads === 1
                    ? makeResponse({ code: 0, data: { conf: { secrets: { items: [] } } } })
                    : makeResponse({ code: 0 });
            }
            return makeResponse({ code: 0 });
        });
        const res = await bindCardsSecretSlots({
            updates: { [CARDS_SECRET_SLOTS.aiKey]: "sk-new" },
            host,
            fetchFn: fetchFn as any,
            plugin: { getSecret: () => "" },
        });

        expect(res.ok).toBe(false);
        expect(res.reason).toBe("secret_unverified");
        expect(host.siyuan.config.secrets.items).toEqual([]);
    });

    it("响应 items 缺目标槽 → secret_readback_mismatch", async () => {
        const host = makeHost();
        const fetchFn = vi.fn(async (url: string) => url === "/api/system/getConf"
            ? makeResponse({ code: 0, data: { conf: { secrets: { items: [{ name: "other_secret", value: "keep", allowedHosts: null }] } } } })
            : makeResponse({
                code: 0,
                data: { items: [{ name: "other_secret", value: "keep", allowedHosts: null }] },
            }));
        const res = await bindCardsSecretSlots({
            updates: { [CARDS_SECRET_SLOTS.aiKey]: "sk-new" },
            host,
            fetchFn: fetchFn as any,
            plugin: { getSecret: () => "" },
        });

        expect(res.ok).toBe(false);
        expect(res.reason).toBe("secret_readback_mismatch");
    });

    it("响应 items 含目标槽 → 成功，并以服务端回显表更新缓存", async () => {
        const host = makeHost();
        const fetchFn = vi.fn(async (url: string) => url === "/api/system/getConf"
            ? makeResponse({ code: 0, data: { conf: { secrets: { items: [{ name: "existing_other_secret", value: "keep-me", allowedHosts: null }] } } } })
            : makeResponse({
                code: 0,
                data: {
                    items: [
                        { name: "existing_other_secret", value: "keep-me", allowedHosts: null },
                        { name: CARDS_SECRET_SLOTS.aiKey, value: "sk-new", allowedHosts: null },
                    ],
                },
            }));
        const res = await bindCardsSecretSlots({
            updates: { [CARDS_SECRET_SLOTS.aiKey]: "sk-new" },
            host,
            fetchFn: fetchFn as any,
            plugin: { getSecret: () => "" },
        });

        expect(res).toMatchObject({ ok: true, reason: "ok" });
        expect(host.siyuan.config.secrets.items).toEqual([
            { name: "existing_other_secret", value: "keep-me", allowedHosts: null },
            { name: CARDS_SECRET_SLOTS.aiKey, value: "sk-new", allowedHosts: null },
        ]);
    });

    it("清除槽位：响应仍含目标槽 → 失败（删除未落库）", async () => {
        const initial = [{ name: CARDS_SECRET_SLOTS.aiKey, value: "sk-old", allowedHosts: null }];
        setWindowSecrets(initial);
        const host = { siyuan: { config: { secrets: { items: initial } } } } as any;
        const fetchFn = vi.fn(async (url: string) => url === "/api/system/getConf"
            ? makeResponse({ code: 0, data: { conf: { secrets: { items: initial } } } })
            : makeResponse({
                code: 0,
                data: { items: initial },
            }));
        const res = await bindCardsSecretSlots({
            updates: { [CARDS_SECRET_SLOTS.aiKey]: "" },
            host,
            fetchFn: fetchFn as any,
            plugin: { getSecret: () => "sk-old" },
        });

        expect(res.ok).toBe(false);
        expect(res.reason).toBe("secret_readback_mismatch");
    });
});

describe("topic#110 · 5. UI 状态派生与 custom 缺 Key 提示", () => {
    function saveButton(): HTMLButtonElement {
        const button = [...document.querySelectorAll<HTMLButtonElement>(".lv-settings-sticky-footer button")]
            .find(el => (el.textContent ?? "").includes("Save"));
        if (!button) throw new Error("save button not found");
        return button;
    }

    it("旧 flag true 但槽位为空：不显示「已绑定安全槽位」，提示 custom 缺 Key", async () => {
        const ctx = makeSettingsCtx({
            settings: { ...defaultSettings(), aiMode: "custom", aiEndpoint: "https://api.example.com/v1", aiKeyConfigured: true },
            resolveSecret: () => "",
            resolveSecretPresence: () => ({ hasKey: false, slotKnown: true, via: "none" }),
        });
        render(Settings, { ctx });

        await waitFor(() => expect(screen.getAllByText(zh.settings.aiCustomKeyMissing).length).toBeGreaterThan(0));
        expect(screen.queryByText("已绑定安全槽位")).toBeNull();
        expect(screen.getByRole("button", { name: /切到内置 AI/ })).toBeTruthy();
    });

    it("点「切到内置 AI」只改草稿并随保存写入 siyuan，不静默改宿主 settings", async () => {
        const ctx = makeSettingsCtx({
            settings: { ...defaultSettings(), aiMode: "custom", aiEndpoint: "https://api.example.com/v1", aiKeyConfigured: true },
            resolveSecret: () => "",
            resolveSecretPresence: () => ({ hasKey: false, slotKnown: true, via: "none" }),
        });
        render(Settings, { ctx });

        const switchBtn = await screen.findByRole("button", { name: /切到内置 AI/ });
        await fireEvent.click(switchBtn);
        expect((ctx.settings as any).aiMode).toBe("custom");

        await fireEvent.click(saveButton());
        await waitFor(() => expect(ctx.save).toHaveBeenCalledOnce());
        const payload = ctx.save.mock.calls[0][0] as any;
        expect(payload.aiMode).toBe("siyuan");
        expect(payload.aiKeyConfigured).toBe(false);
    });

    it("槽位有 Key（flag false）：显示已绑定徽章且不提示缺 Key", async () => {
        const ctx = makeSettingsCtx({
            settings: { ...defaultSettings(), aiMode: "custom", aiEndpoint: "https://api.example.com/v1", aiKeyConfigured: false },
            resolveSecret: () => "sk-in-slot",
            resolveSecretPresence: () => ({ hasKey: true, slotKnown: true, via: "slot" }),
        });
        render(Settings, { ctx });

        await waitFor(() => expect(screen.getAllByText("已绑定安全槽位").length).toBeGreaterThan(0));
        expect(screen.queryByText(zh.settings.aiCustomKeyMissing)).toBeNull();
    });

    it("本机端点免 Key：不误报 custom 缺 Key", async () => {
        const ctx = makeSettingsCtx({
            settings: { ...defaultSettings(), aiMode: "custom", aiEndpoint: "http://127.0.0.1:11434/v1", aiKeyConfigured: false },
            resolveSecret: () => "",
            resolveSecretPresence: () => ({ hasKey: false, slotKnown: true, via: "none" }),
        });
        render(Settings, { ctx });

        await waitFor(() => expect(screen.getAllByText(zh.settings.aiModeCustom).length).toBeGreaterThan(0));
        expect(screen.queryByText(zh.settings.aiCustomKeyMissing)).toBeNull();
    });

    it("制卡向导：custom 缺 Key 时提供「切到内置 AI」显式动作", async () => {
        const switchToSiyuanAi = vi.fn(async () => true);
        render(AIWizard, {
            i18n: zh,
            initialSource: "",
            generate: vi.fn(),
            onCreate: vi.fn(),
            onClose: vi.fn(),
            closeLabel: "Close",
            aiConfigured: false,
            aiMode: "custom",
            aiKeyMissing: true,
            switchToSiyuanAi,
            openSettings: vi.fn(),
        });

        const switchBtn = await screen.findByRole("button", { name: /切到内置 AI/ });
        await fireEvent.click(switchBtn);
        await waitFor(() => expect(switchToSiyuanAi).toHaveBeenCalledOnce());
        // 标题与轻提示都会出现同一句，断言存在即可
        await waitFor(() => expect(screen.getAllByText(zh.aiConfiguredSwitchedToSiyuan).length).toBeGreaterThan(0));
    });

    it("topic#136：custom 缺 Key 但思源内置 AI 可用 → 警示条说明自动回退，去向标签不再谎报直连 custom", async () => {
        Object.defineProperty(window, "siyuan", {
            configurable: true,
            value: {
                config: {
                    secrets: { items: [] },
                    ai: { openAI: { apiKey: "sk-siyuan-builtin" } },
                },
            },
        });
        const ctx = makeSettingsCtx({
            settings: {
                ...defaultSettings(),
                aiMode: "custom",
                aiEndpoint: "https://api.example.com/v1",
                aiModel: "glm-4-flash",
                aiKeyConfigured: false,
            },
            resolveSecret: () => "",
            resolveSecretPresence: () => ({ hasKey: false, slotKnown: true, via: "none" }),
        });
        render(Settings, { ctx });

        await waitFor(() => expect(screen.getAllByText(zh.settings.aiCustomKeyAutoFallbackHint).length).toBeGreaterThan(0));
        // 旧矛盾文案（说不会自动改用内置 AI）不再出现，手动切换出口仍在
        expect(document.body.textContent ?? "").not.toContain("不会自动改用内置 AI");
        expect(screen.getAllByText(zh.settings.aiCustomKeyMissing).length).toBeGreaterThan(0);
        expect(screen.getByRole("button", { name: /切到内置 AI/ })).toBeTruthy();
        // 去向标签按有效模式显示自动回退说明
        expect(document.body.textContent ?? "").toContain("自动使用思源内置 AI");
    });
});
