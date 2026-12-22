import { afterEach, describe, expect, it, vi } from "vitest";
import { lvBlockAssistant } from "@/libs/notice";
import { setupEcosystemIntegrations } from "@/bootstrap/ecosystem-setup";
import { createDisposerRegistry } from "@/core/disposer-registry";
import { defaultSettings } from "@/core/settings";
import { emptyRevlog } from "@/core/revlog";

const FALLBACK = "加密笔记本暂不支持闪卡制卡、入组、文档温故与复习。请改用普通笔记本。";
const ACTION_IDS = [
    "edit-card-qa",
    "make-cloze",
    "make-occlusion",
    "make-superblock-card",
    "add-to-deck",
    "remove-from-deck",
    "add-to-inbox",
];
const WRITER_BY_ACTION: Record<string, string> = {
    "edit-card-qa": "openCardQuestionDialog",
    "make-cloze": "makeClozeCard",
    "make-occlusion": "openDeckPicker",
    "make-superblock-card": "makeSuperblockCard",
    "add-to-deck": "openDeckPicker",
    "remove-from-deck": "removeCardsFromDeck",
    "add-to-inbox": "addInboxItems",
};

const plugins: any[] = [];
let captured: Map<string, any>;

function setup() {
    const plugin: any = {
        disposerRegistry: createDisposerRegistry(),
        v2SourceIndex: { hasBlock: vi.fn(() => false) },
        revlog: emptyRevlog(),
        settings: defaultSettings(),
        eventBus: { on: vi.fn(), off: vi.fn(), emit: vi.fn() },
        dumpData: vi.fn(async () => ({})),
        restoreData: vi.fn(async () => true),
        openTabOf: vi.fn(),
        refreshDueBadge: vi.fn(),
        getDueCount: vi.fn(() => 0),
        ensureTopBarElement: vi.fn(() => null),
        showNotice: vi.fn(),
        openCardQuestionDialog: vi.fn(async () => {}),
        makeClozeCard: vi.fn(async () => {}),
        openDeckPicker: vi.fn(async () => {}),
        openOcclusionEditor: vi.fn(async () => {}),
        makeSuperblockCard: vi.fn(async () => {}),
        removeCardsFromDeck: vi.fn(async () => {}),
        addInboxItems: vi.fn(async () => {}),
        checkEncryptedBlocks: vi.fn(async () => ({ ok: true, notebookIDs: [], names: [], blockedBlockIDs: [] })),
        encryptedNotebookBlockedText: vi.fn(() => "本地化加密拦截"),
    };
    setupEcosystemIntegrations(plugin);
    plugins.push(plugin);
    return { plugin, actions: captured };
}

function expectErrorNotice(plugin: any, text: string) {
    const calls = plugin.showNotice.mock.calls;
    expect(calls.some((c: any[]) => c[0] === text && c[1] === 3400 && c[2] === "error")).toBe(true);
}

afterEach(() => {
    for (const plugin of plugins.splice(0)) {
        try { plugin.disposerRegistry.dispose(); } catch {}
    }
    localStorage.clear();
    vi.restoreAllMocks();
});

describe("topic#165 H-03 · 块助手 7/7 handler 加密本 fail-closed 守卫", () => {
    it("注册 7 个 handler 且每次 execute 只过一遍共享加密守卫", () => {
        captured = new Map();
        vi.spyOn(lvBlockAssistant, "ensureLeader").mockReturnValue(() => {});
        vi.spyOn(lvBlockAssistant, "registerBadgeProvider").mockReturnValue(() => {});
        vi.spyOn(lvBlockAssistant, "refreshCapsule").mockImplementation(() => {});
        const spy = vi.spyOn(lvBlockAssistant, "registerAction").mockImplementation((action: any) => {
            captured.set(action.id, action);
            return () => {};
        });

        setup();
        expect([...captured.keys()].sort()).toEqual([...ACTION_IDS].sort());
        expect(spy).toHaveBeenCalledTimes(ACTION_IDS.length);
        for (const id of ACTION_IDS) {
            const action = captured.get(id);
            expect(action.execute).toBeTypeOf("function");
            expect(action.isAvailable).toBeTypeOf("function");
        }
    });

    for (const id of ACTION_IDS) {
        it(`${id}：API 缺失/抛错/非 ok 一律阻断并提示，ok 才放行`, async () => {
            captured = new Map();
            vi.spyOn(lvBlockAssistant, "ensureLeader").mockReturnValue(() => {});
            vi.spyOn(lvBlockAssistant, "registerBadgeProvider").mockReturnValue(() => {});
            vi.spyOn(lvBlockAssistant, "refreshCapsule").mockImplementation(() => {});
            vi.spyOn(lvBlockAssistant, "registerAction").mockImplementation((action: any) => {
                captured.set(action.id, action);
                return () => {};
            });
            const { plugin } = setup();
            const action = captured.get(id);
            const writer = plugin[WRITER_BY_ACTION[id]];
            const originalCheck = plugin.checkEncryptedBlocks;

            plugin.checkEncryptedBlocks = undefined;
            await expect(action.execute("blk-1", {}, undefined)).resolves.toBeUndefined();
            expect(writer).not.toHaveBeenCalled();
            expectErrorNotice(plugin, FALLBACK);

            plugin.showNotice.mockClear();
            writer.mockClear();
            plugin.checkEncryptedBlocks = vi.fn(async () => { throw new Error("boom"); });
            await expect(action.execute("blk-1", {}, undefined)).resolves.toBeUndefined();
            expect(writer).not.toHaveBeenCalled();
            expect(plugin.showNotice.mock.calls.some((c: any[]) => c[0] === FALLBACK && c[2] === "error")).toBe(true);

            plugin.showNotice.mockClear();
            writer.mockClear();
            plugin.checkEncryptedBlocks = vi.fn(async () => ({
                ok: false,
                notebookIDs: ["nb-secret"],
                names: ["私密笔记本"],
                blockedBlockIDs: ["blk-1"],
            }));
            await expect(action.execute("blk-1", {}, undefined)).resolves.toBeUndefined();
            expect(writer).not.toHaveBeenCalled();
            expectErrorNotice(plugin, "本地化加密拦截");
            expect(plugin.checkEncryptedBlocks).toHaveBeenCalledWith(["blk-1"]);
            expect(plugin.encryptedNotebookBlockedText).toHaveBeenCalled();

            for (const truthyOk of [1, "yes"]) {
                plugin.showNotice.mockClear();
                writer.mockClear();
                plugin.checkEncryptedBlocks = vi.fn(async () => ({
                    ok: truthyOk,
                    notebookIDs: ["nb-secret"],
                    names: ["私密笔记本"],
                    blockedBlockIDs: ["blk-1"],
                }));
                await expect(action.execute("blk-1", {}, undefined)).resolves.toBeUndefined();
                expect(writer, `ok=${JSON.stringify(truthyOk)} 非 boolean true 必须按阻断处理`).not.toHaveBeenCalled();
                expectErrorNotice(plugin, "本地化加密拦截");
            }

            plugin.showNotice.mockClear();
            writer.mockClear();
            plugin.encryptedNotebookBlockedText = undefined;
            await expect(action.execute("blk-1", {}, undefined)).resolves.toBeUndefined();
            expect(writer).not.toHaveBeenCalled();
            expectErrorNotice(plugin, FALLBACK);

            plugin.showNotice.mockClear();
            writer.mockClear();
            plugin.checkEncryptedBlocks = originalCheck;
            plugin.encryptedNotebookBlockedText = vi.fn(() => "本地化加密拦截");
            await expect(action.execute("blk-1", {}, undefined)).resolves.toBeUndefined();
            expect(writer).toHaveBeenCalled();
            expect(plugin.showNotice.mock.calls.some((c: any[]) => c[2] === "error")).toBe(false);
        });
    }

    it("消息文案格式化器抛错时仍 fallback 提示并阻断写入", async () => {
        captured = new Map();
        vi.spyOn(lvBlockAssistant, "ensureLeader").mockReturnValue(() => {});
        vi.spyOn(lvBlockAssistant, "registerBadgeProvider").mockReturnValue(() => {});
        vi.spyOn(lvBlockAssistant, "registerAction").mockImplementation((action: any) => {
            captured.set(action.id, action);
            return () => {};
        });
        const { plugin } = setup();
        plugin.checkEncryptedBlocks = vi.fn(async () => ({
            ok: false,
            notebookIDs: ["nb-secret"],
            names: ["私密笔记本"],
            blockedBlockIDs: ["blk-1"],
        }));
        plugin.encryptedNotebookBlockedText = vi.fn(() => { throw new Error("format failed"); });
        await expect(captured.get("add-to-inbox").execute("blk-1", {}, undefined)).resolves.toBeUndefined();
        expect(plugin.addInboxItems).not.toHaveBeenCalled();
        expectErrorNotice(plugin, FALLBACK);
    });

    it("批量 handler 守卫覆盖 batchIDs，singleOnly 只守卫主块", async () => {
        captured = new Map();
        vi.spyOn(lvBlockAssistant, "ensureLeader").mockReturnValue(() => {});
        vi.spyOn(lvBlockAssistant, "registerBadgeProvider").mockReturnValue(() => {});
        vi.spyOn(lvBlockAssistant, "refreshCapsule").mockImplementation(() => {});
        vi.spyOn(lvBlockAssistant, "registerAction").mockImplementation((action: any) => {
            captured.set(action.id, action);
            return () => {};
        });
        const { plugin } = setup();
        const batch = ["blk-1", "blk-2"];

        for (const id of ["edit-card-qa", "make-occlusion"]) {
            plugin.checkEncryptedBlocks.mockClear();
            await captured.get(id).execute("blk-1", {}, batch);
            expect(plugin.checkEncryptedBlocks).toHaveBeenCalledWith(["blk-1"]);
        }
        for (const id of ["make-cloze", "make-superblock-card", "add-to-deck", "remove-from-deck", "add-to-inbox"]) {
            plugin.checkEncryptedBlocks.mockClear();
            plugin[WRITER_BY_ACTION[id]].mockClear();
            await captured.get(id).execute("blk-1", {}, batch);
            expect(plugin.checkEncryptedBlocks).toHaveBeenCalledWith(batch);
        }
        expect(plugin.makeClozeCard).toHaveBeenCalledWith("blk-1", undefined, undefined, batch);
        expect(plugin.makeSuperblockCard).toHaveBeenCalledWith("blk-1", batch);
        expect(plugin.openDeckPicker).toHaveBeenCalledWith(batch);
        expect(plugin.removeCardsFromDeck).toHaveBeenCalledWith(batch);
        expect(plugin.addInboxItems).toHaveBeenCalledWith(batch);
        expect(plugin.showNotice).toHaveBeenCalledWith("已将 2 个内容块收入闪卡材料收件箱", 2200, "info");

        // singleOnly 包装：即使调用方传入多 ID，也只守卫主块且第三参必须传 undefined（不泄漏 batchIDs）
        const clozeAction = captured.get("make-cloze");
        const originalSingleOnly = clozeAction.singleOnly;
        clozeAction.singleOnly = true;
        try {
            plugin.checkEncryptedBlocks.mockClear();
            plugin.makeClozeCard.mockClear();
            await clozeAction.execute("blk-1", {}, batch);
            expect(plugin.checkEncryptedBlocks).toHaveBeenCalledWith(["blk-1"]);
            expect(plugin.makeClozeCard).toHaveBeenCalledWith("blk-1", undefined, undefined, undefined);
        } finally {
            if (originalSingleOnly === undefined) delete clozeAction.singleOnly;
            else clozeAction.singleOnly = originalSingleOnly;
        }
    });

    it("7/7 isAvailable 均拒绝只读与文档块，合法快照仍可用", () => {
        captured = new Map();
        vi.spyOn(lvBlockAssistant, "ensureLeader").mockReturnValue(() => {});
        vi.spyOn(lvBlockAssistant, "registerBadgeProvider").mockReturnValue(() => {});
        vi.spyOn(lvBlockAssistant, "registerAction").mockImplementation((action: any) => {
            captured.set(action.id, action);
            return () => {};
        });
        setup();
        const baseByAction: Record<string, any> = {
            "edit-card-qa": {},
            "make-cloze": { blockKind: "paragraph" },
            "make-occlusion": { hasImage: true },
            "make-superblock-card": {},
            "add-to-deck": { isCard: true },
            "remove-from-deck": { isCard: true },
            "add-to-inbox": { hasText: true },
        };
        for (const id of ACTION_IDS) {
            const action = captured.get(id);
            const base = { isDocument: false, isReadOnly: false, ...baseByAction[id] };
            expect(action.isAvailable(base), `${id} 合法快照`).toBe(true);
            expect(action.isAvailable({ ...base, isReadOnly: true }), `${id} 只读`).toBe(false);
            expect(action.isAvailable({ ...base, isDocument: true }), `${id} 文档`).toBe(false);
        }
    });
});
