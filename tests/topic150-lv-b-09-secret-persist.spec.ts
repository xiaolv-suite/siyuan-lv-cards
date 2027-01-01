/**
 * topic#150 LV-B-09：密钥绑定失败时明文只留会话内存并显式告警，settings.json/导出/本地存储一律无明文。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import LvCardsPlugin from "../src/index";
import { defaultSettings, stripSecretsForStorage } from "../src/core/settings";
import { CARDS_SECRET_SLOTS } from "../src/core/secrets";
import { SETTINGS_DATA } from "../src/bootstrap/storage-keys";

describe("topic#150 LV-B-09 · 绑定失败明文不落盘", () => {
    const SECRET = "sk-lv-b-09-session-only-secret";

    beforeEach(() => {
        localStorage.clear();
        Object.defineProperty(window, "siyuan", {
            configurable: true,
            value: { config: { secrets: { items: [] } }, isReadOnly: false },
        });
    });
    afterEach(() => {
        vi.restoreAllMocks();
        localStorage.clear();
    });

    it("stripSecretsForStorage：boundFields=false/未知 一律剥离明文且不盖章；true 才保留 configured=true", () => {
        const raw = { ...defaultSettings(), aiKey: SECRET, aiFallbackKey: "sk-fb", ankiClientKey: "anki-key" };
        for (const opts of [undefined, { boundFields: { aiKey: false, aiFallbackKey: false, ankiClientKey: false } }]) {
            const stripped = stripSecretsForStorage(raw, opts as any);
            expect(stripped.aiKey).toBe("");
            expect(stripped.aiFallbackKey).toBe("");
            expect(stripped.ankiClientKey).toBe("");
            expect(stripped.aiKeyConfigured).toBe(false);
            expect(stripped.aiFallbackKeyConfigured).toBe(false);
            expect(stripped.ankiClientKeyConfigured).toBe(false);
            expect(JSON.stringify(stripped)).not.toContain(SECRET);
        }
        const bound = stripSecretsForStorage(raw, { boundFields: { aiKey: true, aiFallbackKey: true, ankiClientKey: true } });
        expect(bound.aiKey).toBe("");
        expect(bound.aiKeyConfigured).toBe(true);
        expect(bound.aiFallbackKeyConfigured).toBe(true);
        expect(bound.ankiClientKeyConfigured).toBe(true);
    });

    it("saveSettingsNow 绑定失败：saveData 无明文、会话内存保留明文、显式 error 告警、无 localStorage 明文", async () => {
        const saved: Array<{ key: string; data: any }> = [];
        const fetchFail = vi.fn(async (url: string) => url === "/api/system/getConf"
            ? { ok: true, status: 200, clone() { return this; }, json: async () => ({ code: 0, data: { conf: { secrets: { items: [] } } } }) }
            : { ok: false, status: 500, json: async () => ({}) });
        const plugin: any = {
            settings: { ...defaultSettings(), aiKey: SECRET, aiKeyConfigured: false },
            persistedSettingsSnapshot: null,
            settingsMutationVersion: 0,
            secretSlotBound: {},
            pendingLegacyStarredCards: new Set<string>(),
            i18n: { secretBindFailedMemoryOnly: "KEY_SESSION_ONLY_WARNING" },
            setupBadgeTimer: vi.fn(),
            syncBlockActionPreferences: vi.fn(),
            scheduleVaultAutoBackup: vi.fn(),
            showNotice: vi.fn(),
            getSecret: () => "",
            secretFetchFn: fetchFail,
            storageCoordinator: {
                isSlotReadOnly: () => false,
                save: vi.fn(async (key: string, data: any) => { saved.push({ key, data }); }),
            },
        };
        await (LvCardsPlugin.prototype as any).saveSettingsNow.call(plugin);

        expect(fetchFail).toHaveBeenCalledWith("/api/setting/setSecrets", expect.any(Object));
        expect(saved).toHaveLength(1);
        expect(saved[0].key).toBe(SETTINGS_DATA);
        expect(saved[0].data.aiKey).toBe("");
        expect(saved[0].data.aiKeyConfigured).toBe(false);
        expect(JSON.stringify(saved[0].data)).not.toContain(SECRET);
        // 会话内仍可使用本次输入的明文（只留内存，不落盘）
        expect(plugin.settings.aiKey).toBe(SECRET);
        expect(plugin.secretSlotBound.aiKey).toBe(false);
        expect(plugin.showNotice).toHaveBeenCalledWith("KEY_SESSION_ONLY_WARNING", 4500, "error");
        expect(JSON.stringify(localStorage)).not.toContain(SECRET);
        expect(JSON.stringify(window.siyuan?.config ?? {})).not.toContain(SECRET);
    });

    it("saveSettingsNow 绑定成功：落盘无明文但 configured=true，且不弹失败告警", async () => {
        const saved: any[] = [];
        const fetchOk = vi.fn(async () => ({
            ok: true,
            status: 200,
            clone() { return this; },
            json: async () => ({ code: 0, data: { items: [{ name: CARDS_SECRET_SLOTS.aiKey, value: SECRET, allowedHosts: null }] } }),
        }));
        const plugin: any = {
            settings: { ...defaultSettings(), aiKey: SECRET },
            persistedSettingsSnapshot: null,
            settingsMutationVersion: 0,
            secretSlotBound: {},
            pendingLegacyStarredCards: new Set<string>(),
            i18n: { secretBindFailedMemoryOnly: "KEY_SESSION_ONLY_WARNING" },
            setupBadgeTimer: vi.fn(),
            syncBlockActionPreferences: vi.fn(),
            scheduleVaultAutoBackup: vi.fn(),
            showNotice: vi.fn(),
            getSecret: () => "",
            secretFetchFn: fetchOk,
            storageCoordinator: {
                isSlotReadOnly: () => false,
                save: vi.fn(async (_key: string, data: any) => { saved.push(data); }),
            },
        };
        await (LvCardsPlugin.prototype as any).saveSettingsNow.call(plugin);
        expect(saved).toHaveLength(1);
        expect(saved[0].aiKey).toBe("");
        expect(saved[0].aiKeyConfigured).toBe(true);
        expect(JSON.stringify(saved[0])).not.toContain(SECRET);
        expect(plugin.showNotice).not.toHaveBeenCalled();
    });
});
