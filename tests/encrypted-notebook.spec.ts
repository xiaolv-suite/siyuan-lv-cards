import { describe, expect, it, vi } from "vitest";
import {
    createEncryptedNotebookGate,
    encryptedNotebookBlockedMessage,
    encryptedNotebookSkippedMessage,
    isEncryptedNotebook,
    isEncryptedNotebookBlocked,
} from "@/core/encrypted-notebook";

describe("加密笔记本判定", () => {
    it("识别 encrypted=true 以及旧内核的 state 标记", () => {
        expect(isEncryptedNotebook({ id: "nb-1", name: "加密", encrypted: true })).toBe(true);
        expect(isEncryptedNotebook({ id: "nb-2", name: "解锁中", state: "Unlocking" })).toBe(true);
        expect(isEncryptedNotebook({ id: "nb-3", name: "普通" })).toBe(false);
        expect(isEncryptedNotebook(null)).toBe(false);
    });

    it("加密本即使已解锁也统一不纳入闪卡（避免跨接口半可用）", () => {
        expect(isEncryptedNotebookBlocked({ id: "nb-1", name: "加密", encrypted: true, unlocked: true })).toBe(true);
        expect(isEncryptedNotebookBlocked({ id: "nb-2", name: "普通", encrypted: false })).toBe(false);
    });

    it("v2 契约 A：仅 unlocked===true 也必须识别为加密本（旧 :56 漏判回归）", () => {
        expect(isEncryptedNotebook({ id: "nb-3", name: "已解锁加密本", unlocked: true })).toBe(true);
        expect(isEncryptedNotebookBlocked({ id: "nb-3", name: "已解锁加密本", unlocked: true })).toBe(true);
        expect(isEncryptedNotebook({ id: "nb-4", name: "普通本", unlocked: false })).toBe(false);
    });
});

describe("EncryptedNotebookGate", () => {
    const notebooks = [
        { id: "plain", name: "普通本" },
        { id: "enc", name: "加密本", encrypted: true },
        { id: "enc2", name: "第二个加密本", encrypted: true },
    ];

    it("checkBlocks 只拦已确认落在加密本的块，并去重笔记本", async () => {
        const gate = createEncryptedNotebookGate({
            listNotebooks: async () => notebooks,
            blockNotebooks: async (ids) => new Map(ids.map(id => [id, {
                b1: "enc",
                b2: "enc",
                b3: "plain",
                b4: "enc2",
            }[id] ?? ""])),
        });

        const result = await gate.checkBlocks(["b1", "b2", "b3", "b4", "missing"]);
        expect(result.ok).toBe(false);
        expect(result.blockedBlockIDs).toEqual(["b1", "b2", "b4"]);
        expect(result.notebookIDs).toEqual(["enc", "enc2"]);
        expect(result.names).toEqual(["加密本", "第二个加密本"]);
    });

    it("全部在普通本时放行，且不重复请求块归属（空选择直接放行）", async () => {
        const blockNotebooks = vi.fn(async (ids: string[]) => new Map(ids.map(id => [id, "plain"])));
        const gate = createEncryptedNotebookGate({ listNotebooks: async () => notebooks, blockNotebooks });

        await expect(gate.checkBlocks(["b1", "b2"])).resolves.toMatchObject({ ok: true, blockedBlockIDs: [] });
        expect(blockNotebooks).toHaveBeenCalledTimes(1);
        await expect(gate.checkBlocks([])).resolves.toMatchObject({ ok: true });
        expect(blockNotebooks).toHaveBeenCalledTimes(1);
    });

    it("没有加密本时不查块归属（省掉一次 SQL）", async () => {
        const blockNotebooks = vi.fn(async () => new Map<string, string>());
        const gate = createEncryptedNotebookGate({
            listNotebooks: async () => [{ id: "plain", name: "普通本" }],
            blockNotebooks,
        });
        await expect(gate.checkBlocks(["b1"])).resolves.toMatchObject({ ok: true });
        expect(blockNotebooks).not.toHaveBeenCalled();
    });

    it("笔记本列表读取失败时放行，且不缓存空结果（下次入口会重试）", async () => {
        const listNotebooks = vi.fn()
            .mockRejectedValueOnce(new Error("kernel busy"))
            .mockResolvedValueOnce(notebooks);
        const gate = createEncryptedNotebookGate({
            listNotebooks,
            blockNotebooks: async (ids) => new Map(ids.map(id => [id, "enc"])),
        });

        await expect(gate.checkNotebook("enc")).resolves.toMatchObject({ ok: true });
        await expect(gate.checkNotebook("enc")).resolves.toMatchObject({ ok: false });
        expect(listNotebooks).toHaveBeenCalledTimes(2);
    });

    it("存在加密本且块归属查询失败时 fail-closed（unverified_block），不静默放行", async () => {
        const gate = createEncryptedNotebookGate({
            listNotebooks: async () => notebooks,
            blockNotebooks: async () => { throw new Error("sql unavailable"); },
        });
        await expect(gate.checkBlocks(["b1"])).resolves.toMatchObject({
            ok: false,
            reason: "unverified_block",
            unverifiedBlockIDs: ["b1"],
            blockedBlockIDs: [],
        });
    });

    it("prime/invalidate 控制同步判定缓存", async () => {
        const gate = createEncryptedNotebookGate({
            listNotebooks: async () => notebooks,
            blockNotebooks: async () => new Map(),
        });
        expect(gate.isEncryptedNotebookID("enc")).toBe(false);
        gate.prime(notebooks);
        expect(gate.isEncryptedNotebookID("enc")).toBe(true);
        expect(gate.encryptedNotebookName("enc")).toBe("加密本");
        expect(gate.encryptedNotebookIDs().sort()).toEqual(["enc", "enc2"]);
        gate.invalidate();
        expect(gate.isEncryptedNotebookID("enc")).toBe(false);
    });
});

describe("加密本提示文案", () => {
    it("带笔记本名称时替换模板；缺失名称时用无名称模板", () => {
        const i18n = {
            encryptedNotebookBlocked: "「${name}」是加密笔记本，暂不支持闪卡。",
            encryptedNotebookBlockedUnknown: "内容位于加密笔记本，暂不支持闪卡。",
            encryptedNotebookSkipped: "已跳过 ${n} 个加密笔记本中的块。",
        };
        expect(encryptedNotebookBlockedMessage(i18n, {
            ok: false, notebookIDs: ["enc"], names: ["加密本"], blockedBlockIDs: ["b1"],
        })).toBe("「加密本」是加密笔记本，暂不支持闪卡。");
        expect(encryptedNotebookBlockedMessage(i18n, {
            ok: false, notebookIDs: ["enc"], names: [""], blockedBlockIDs: [],
        })).toBe("内容位于加密笔记本，暂不支持闪卡。");
        expect(encryptedNotebookBlockedMessage(i18n, {
            ok: true, notebookIDs: [], names: [], blockedBlockIDs: [],
        })).toBe("");
        expect(encryptedNotebookSkippedMessage(i18n, 3)).toBe("已跳过 3 个加密笔记本中的块。");
    });

    it("缺少 i18n 键时仍有可读的中文兜底", () => {
        expect(encryptedNotebookBlockedMessage(null, {
            ok: false, notebookIDs: ["enc"], names: ["加密本"], blockedBlockIDs: [],
        })).toContain("加密本");
    });
});
