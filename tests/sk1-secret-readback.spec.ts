/**
 * SK1 · 闪卡 AI 配置：区分「已清空」与「暂时读不到」
 *
 * 覆盖 doc#168 v5 SK1 验收：
 * 1) 保存 → 清空 → 重启 → 模拟读取失败四态：启动状态、落盘与显示派生；
 * 2) 清空只改 Key 状态，旧自定义端点/模型原样保留；
 * 3) setSecrets 只认服务端回显 data.items；无回显 fail-closed，不拿待写值自证；
 * 4) 缺必填 Key 时零请求；内置默认仍可用；
 * 5) 日志与错误原因不含敏感值。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyTier1PluginStores } from "../src/bootstrap/storage-loader";
import { SETTINGS_DATA } from "../src/bootstrap/storage-keys";
import { defaultSettings } from "../src/core/settings";
import {
    CARDS_SECRET_SLOTS,
    bindCardsSecretSlots,
    readCardsSecretSlotState,
    resolveSecretPresence,
} from "../src/core/secrets";
import { resolveCardsAiEligibility } from "../src/core/ai/governance/route";
import { lvLogClear, lvLogDump } from "../src/libs/log";
import { createAICardService } from "../src/core/ai-card-service";
import { emptyKillSwitch } from "../src/core/ai-kill-switch";
import { emptyCostLedger } from "../src/core/ai-cost-ledger";
import { emptyDenyList } from "../src/core/ai-source-deny";
import { emptyAIJobs } from "../src/core/ai-jobs";

const SECRET = "sk-sk1-secret-readback-do-not-log";
const CUSTOM_ENDPOINT = "https://api.example.com/v1";
const CUSTOM_MODEL = "glm-4-flash";

const aiChatSpy = vi.hoisted(() => vi.fn(async () => "[]"));
vi.mock("../src/api/ai", async (importOriginal) => {
    const actual = await importOriginal<Record<string, unknown>>();
    return { ...actual, aiChat: aiChatSpy };
});

function setWindowSecrets(items: Array<{ name: string; value: string; allowedHosts?: null }> | null) {
    Object.defineProperty(window, "siyuan", {
        configurable: true,
        value: items === null
            ? {}
            : { config: { secrets: { items } } },
    });
}

function makeLoaderPlugin(
    save: ReturnType<typeof vi.fn>,
    getSecret: (name: string) => string,
) {
    return {
        getSecret,
        storageCoordinator: {
            isSlotReadOnly: () => false,
            save,
        },
    } as any;
}

function makeHost(items: Array<{ name: string; value: string; allowedHosts?: null }> = []) {
    const host = { siyuan: { config: { secrets: { items } } } } as any;
    Object.defineProperty(window, "siyuan", { configurable: true, value: host.siyuan });
    return host;
}

function makeService(settings: ReturnType<typeof defaultSettings>) {
    return createAICardService({
        getSettings: () => settings,
        getI18n: () => ({
            aiElig: {
                "not-configured": "AI not configured",
                "custom-key-missing": "custom AI key missing",
                alt: {
                    "not-configured": "configure it",
                    "custom-key-missing": "switch to builtin",
                },
            },
            aiTooLong: "too long",
            aiSystemPrompt: "system",
            aiUserPrompt: "{{source}}",
        }),
        getKillSwitch: () => emptyKillSwitch(),
        setKillSwitch: () => {},
        getCostLedger: () => emptyCostLedger(),
        setCostLedger: () => {},
        getAIDenyList: () => emptyDenyList(),
        setAIDenyList: () => {},
        getAIBatches: () => ({ version: 1, batches: [] }),
        setAIBatches: () => {},
        getAIJobs: () => emptyAIJobs(),
        setAIJobs: () => {},
        saveSlot: async () => {},
        saveSlotOnce: async () => {},
        showNotice: () => {},
        withDocLock: async (_docId, action) => await action(),
        targetNotebook: async () => ({ id: "nb-1", name: "Notebook 1" }),
        rememberSourceFingerprint: async () => {},
    });
}

beforeEach(() => {
    setWindowSecrets([]);
    aiChatSpy.mockClear();
    lvLogClear();
});

afterEach(() => {
    vi.restoreAllMocks();
});

describe("SK1 · 保存 → 清空 → 重启 → 读失败四态", () => {
    it("四态闭环：清空只改 Key 状态，旧自定义配置保留；读失败不清旧状态", async () => {
        const storedCustom = {
            ...defaultSettings(),
            aiMode: "custom" as const,
            aiEndpoint: CUSTOM_ENDPOINT,
            aiModel: CUSTOM_MODEL,
            aiKeyConfigured: true,
        };

        // 1) 保存：槽位有值，启动以槽位为准；不写盘
        setWindowSecrets([{ name: CARDS_SECRET_SLOTS.aiKey, value: SECRET }]);
        const saveSaved = vi.fn(async () => {});
        const saved = makeLoaderPlugin(saveSaved, (name) => (name === CARDS_SECRET_SLOTS.aiKey ? SECRET : ""));
        await applyTier1PluginStores(saved, { [SETTINGS_DATA]: storedCustom });

        expect(saved.settings).toMatchObject({
            aiMode: "custom",
            aiEndpoint: CUSTOM_ENDPOINT,
            aiModel: CUSTOM_MODEL,
            aiKeyConfigured: true,
        });
        expect(saveSaved).not.toHaveBeenCalled();
        expect(resolveSecretPresence(saved, "aiKey", saved.settings.aiKey, saved.settings.aiKeyConfigured))
            .toMatchObject({ hasKey: true, via: "slot", value: SECRET });

        // 2) 清空：槽位确认空 + 无明文 + 旧 flag true → 清 false 并落盘一次
        setWindowSecrets([]);
        const saveCleared = vi.fn(async () => {});
        const cleared = makeLoaderPlugin(saveCleared, () => "");
        await applyTier1PluginStores(cleared, { [SETTINGS_DATA]: storedCustom });

        expect(cleared.settings).toMatchObject({
            aiMode: "custom",
            aiEndpoint: CUSTOM_ENDPOINT,
            aiModel: CUSTOM_MODEL,
            aiKeyConfigured: false,
        });
        expect(saveCleared).toHaveBeenCalledTimes(1);
        const persisted = saveCleared.mock.calls[0][1] as any;
        expect(persisted).toMatchObject({
            aiMode: "custom",
            aiEndpoint: CUSTOM_ENDPOINT,
            aiModel: CUSTOM_MODEL,
            aiKey: "",
            aiKeyConfigured: false,
        });
        expect(resolveSecretPresence(cleared, "aiKey", cleared.settings.aiKey, cleared.settings.aiKeyConfigured))
            .toMatchObject({ hasKey: false, via: "none", slotKnown: true });

        // 3) 重启：以清空后的 settings 启动，不再重复写盘，显示仍为未配置
        const saveRestarted = vi.fn(async () => {});
        const restarted = makeLoaderPlugin(saveRestarted, () => "");
        await applyTier1PluginStores(restarted, { [SETTINGS_DATA]: persisted });
        expect(saveRestarted).not.toHaveBeenCalled();
        expect(restarted.settings.aiKeyConfigured).toBe(false);
        expect(restarted.settings).toMatchObject({
            aiMode: "custom",
            aiEndpoint: CUSTOM_ENDPOINT,
            aiModel: CUSTOM_MODEL,
        });

        // 4) 模拟读取失败：密钥表不可读时不能把旧状态误清，保留自定义配置
        setWindowSecrets(null);
        const saveUnreadable = vi.fn(async () => {});
        const unreadable = makeLoaderPlugin(saveUnreadable, () => {
            throw new Error("secret table unavailable");
        });
        await applyTier1PluginStores(unreadable, {
            [SETTINGS_DATA]: { ...persisted, aiKeyConfigured: true },
        });
        expect(saveUnreadable).not.toHaveBeenCalled();
        expect(unreadable.settings).toMatchObject({
            aiMode: "custom",
            aiEndpoint: CUSTOM_ENDPOINT,
            aiModel: CUSTOM_MODEL,
            aiKeyConfigured: true,
        });
        expect(resolveSecretPresence(unreadable, "aiKey", unreadable.settings.aiKey, unreadable.settings.aiKeyConfigured))
            .toMatchObject({ hasKey: true, via: "flag", slotKnown: false });
        expect(readCardsSecretSlotState(unreadable, CARDS_SECRET_SLOTS.aiKey))
            .toEqual({ value: "", available: false });
    });

    it("读失败 + 另一字段旧明文迁移落盘：未读到的旧 flag 不被顺带清掉", async () => {
        setWindowSecrets(null);
        const save = vi.fn(async () => {});
        const plugin: any = {
            getSecret: () => {
                throw new Error("secret table unavailable");
            },
            secretFetchFn: vi.fn(async () => ({
                ok: true,
                status: 200,
                clone() { return this; },
                json: async () => ({
                    code: 0,
                    data: { items: [{ name: CARDS_SECRET_SLOTS.ankiClientKey, value: "anki-legacy", allowedHosts: null }] },
                }),
            })),
            storageCoordinator: { isSlotReadOnly: () => false, save },
        };

        await applyTier1PluginStores(plugin, {
            [SETTINGS_DATA]: {
                ...defaultSettings(),
                aiKeyConfigured: true,
                ankiClientKey: "anki-legacy",
            },
        });

        expect(save).toHaveBeenCalledTimes(1);
        const persisted = save.mock.calls[0][1] as any;
        expect(persisted.ankiClientKeyConfigured).toBe(true);
        expect(persisted.aiKeyConfigured).toBe(true);
    });
});

describe("SK1 · setSecrets 真实回读", () => {
    function makeResponse(body: unknown) {
        return {
            ok: true,
            status: 200,
            clone() { return this; },
            json: async () => body,
        };
    }

    it("保存：服务端回显 items 才成功，显示跟随回显", async () => {
        const host = makeHost([]);
        const fetchFn = vi.fn(async (url: string) => url === "/api/system/getConf"
            ? makeResponse({ code: 0, data: { conf: { secrets: { items: [] } } } })
            : makeResponse({
                code: 0,
                data: { items: [{ name: CARDS_SECRET_SLOTS.aiKey, value: SECRET, allowedHosts: null }] },
            }));
        const res = await bindCardsSecretSlots({
            updates: { [CARDS_SECRET_SLOTS.aiKey]: SECRET },
            host,
            fetchFn: fetchFn as any,
            plugin: { getSecret: () => "" },
        });

        expect(res).toMatchObject({ ok: true, reason: "ok" });
        expect(host.siyuan.config.secrets.items).toEqual([
            { name: CARDS_SECRET_SLOTS.aiKey, value: SECRET, allowedHosts: null },
        ]);
        expect(readCardsSecretSlotState({ getSecret: () => "" }, CARDS_SECRET_SLOTS.aiKey))
            .toEqual({ value: SECRET, available: true });
    });

    it("清空：回显已无目标槽才成功，显示转为未配置", async () => {
        const initial = [
            { name: "other", value: "keep", allowedHosts: null },
            { name: CARDS_SECRET_SLOTS.aiKey, value: SECRET, allowedHosts: null },
        ];
        const host = makeHost(initial);
        const fetchFn = vi.fn(async (url: string) => url === "/api/system/getConf"
            ? makeResponse({ code: 0, data: { conf: { secrets: { items: initial } } } })
            : makeResponse({
                code: 0,
                data: { items: [{ name: "other", value: "keep", allowedHosts: null }] },
            }));
        const res = await bindCardsSecretSlots({
            updates: { [CARDS_SECRET_SLOTS.aiKey]: "" },
            host,
            fetchFn: fetchFn as any,
            plugin: { getSecret: () => SECRET },
        });

        expect(res).toMatchObject({ ok: true, reason: "ok" });
        expect(host.siyuan.config.secrets.items).toEqual([
            { name: "other", value: "keep", allowedHosts: null },
        ]);
        expect(resolveSecretPresence({ getSecret: () => "" }, "aiKey", "", false))
            .toMatchObject({ hasKey: false, via: "none", slotKnown: true });
    });

    it("清空未落库：回显仍含目标槽 → 失败，不当作已清空", async () => {
        const initial = [{ name: CARDS_SECRET_SLOTS.aiKey, value: SECRET, allowedHosts: null }];
        const host = makeHost(initial);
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
            plugin: { getSecret: () => SECRET },
        });

        expect(res).toMatchObject({ ok: false, reason: "secret_readback_mismatch" });
        expect(readCardsSecretSlotState({ getSecret: () => SECRET }, CARDS_SECRET_SLOTS.aiKey).value).toBe(SECRET);
    });

    it("无回显：fail-closed，不把待写值写进缓存自证", async () => {
        const host = makeHost([]);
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
            updates: { [CARDS_SECRET_SLOTS.aiKey]: SECRET },
            host,
            fetchFn: fetchFn as any,
            plugin: { getSecret: () => "" },
        });

        expect(res).toMatchObject({ ok: false, reason: "secret_unverified" });
        expect(host.siyuan.config.secrets.items).toEqual([]);
        expect(readCardsSecretSlotState({ getSecret: () => "" }, CARDS_SECRET_SLOTS.aiKey))
            .toEqual({ value: "", available: true });
    });
});

describe("SK1 · 缺必填配置零请求；内置默认仍可用", () => {
    it("custom 远端缺 Key：generate 前置拦截，零 AI 请求", async () => {
        setWindowSecrets([]);
        const service = makeService({
            ...defaultSettings(),
            aiMode: "custom",
            aiEndpoint: CUSTOM_ENDPOINT,
            aiKey: "",
            aiKeyConfigured: true,
        });

        await expect(service.generate("material text", { count: 1, language: "zh", type: "qa" }))
            .rejects.toThrow(/custom AI key missing/);
        expect(aiChatSpy).not.toHaveBeenCalled();
    });

    it("内置默认：新装 siyuan 模式，有内置 Key 即可用", async () => {
        Object.defineProperty(window, "siyuan", {
            configurable: true,
            value: { config: { secrets: { items: [] }, ai: { openAI: { apiKey: "sk-siyuan-builtin" } } } },
        });
        expect(defaultSettings().aiMode).toBe("siyuan");
        expect(resolveCardsAiEligibility({ aiMode: "siyuan" }, { hasSiyuanKey: true }).configured).toBe(true);

        const service = makeService({ ...defaultSettings(), aiMode: "siyuan" });
        await service.generate("material text", { count: 1, language: "zh", type: "qa" }).catch(() => {});
        expect(aiChatSpy).toHaveBeenCalledTimes(1);
    });

    it("验证请求通道确实可被观测（正向对照）", async () => {
        setWindowSecrets([]);
        const service = makeService({
            ...defaultSettings(),
            aiMode: "custom",
            aiEndpoint: CUSTOM_ENDPOINT,
            aiKey: SECRET,
        });
        await service.generate("material text", { count: 1, language: "zh", type: "qa" }).catch(() => {});
        expect(aiChatSpy).toHaveBeenCalledTimes(1);
    });
});

describe("SK1 · 日志与错误原因不含敏感值", () => {
    it("保存、清空、无回显失败全流程不把 Key 写进日志", async () => {
        const consoleSpies = [
            vi.spyOn(console, "log").mockImplementation(() => {}),
            vi.spyOn(console, "warn").mockImplementation(() => {}),
            vi.spyOn(console, "error").mockImplementation(() => {}),
        ];
        const host = makeHost([]);

        const saveOk = vi.fn(async (url: string) => ({
            ok: true,
            status: 200,
            clone() { return this; },
            json: async () => url === "/api/system/getConf"
                ? { code: 0, data: { conf: { secrets: { items: [] } } } }
                : { code: 0, data: { items: [{ name: CARDS_SECRET_SLOTS.aiKey, value: SECRET, allowedHosts: null }] } },
        }));
        await bindCardsSecretSlots({
            updates: { [CARDS_SECRET_SLOTS.aiKey]: SECRET },
            host,
            fetchFn: saveOk as any,
            plugin: { getSecret: () => "" },
        });

        let confReads = 0;
        const noEcho = vi.fn(async (url: string) => ({
            ok: true,
            status: 200,
            clone() { return this; },
            json: async () => {
                if (url === "/api/system/getConf") {
                    confReads += 1;
                    return confReads === 1
                        ? { code: 0, data: { conf: { secrets: { items: [] } } } }
                        : { code: 0 };
                }
                return { code: 0 };
            },
        }));
        const failed = await bindCardsSecretSlots({
            updates: { [CARDS_SECRET_SLOTS.aiKey]: SECRET },
            host,
            fetchFn: noEcho as any,
            plugin: { getSecret: () => "" },
        });
        expect(failed.reason).toBe("secret_unverified");

        const logged = [
            ...consoleSpies.flatMap(spy => spy.mock.calls.flat().map(value => String(value))),
            lvLogDump(),
        ].join("\n");
        expect(logged).not.toContain(SECRET);
    });
});
