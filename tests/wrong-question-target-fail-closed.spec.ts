/**
 * 错题回退落盘必须复用 `resolveExternalIntakeTargetNotebook` 的严格口径（Gemini P1 终审）：
 * 1. 显式目标本不可用（删除/关闭/加密锁定）→ fail-closed，0 写，绝不静默回退默认本；
 * 2. 旧宿主只有加密本可用 → 过滤加密本后 0 写，不把加密本当默认落点；
 * 3. 普通目标本正常落盘；
 * 4. 未指定目标本时保留严格解析器的默认回退（行为不变）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as siyuanMod from "siyuan";

const mocks = vi.hoisted(() => ({
    executeQuickCardCreation: vi.fn(),
}));

vi.mock("@/core/card-operations", async importOriginal => ({
    ...await importOriginal<typeof import("@/core/card-operations")>(),
    executeQuickCardCreation: (...args: unknown[]) => mocks.executeQuickCardCreation(...args),
}));

vi.mock("@/api/riff", async importOriginal => ({
    ...await importOriginal<typeof import("@/api/riff")>(),
    getRiffDecks: vi.fn(async () => [{ id: "deck-exam", name: "小驴考试错题回炉" }]),
}));

import { createCardFromWrongQuestion } from "@/bootstrap/ecosystem-setup";

const CREATED = { docID: "20261212120000-doc0001", blockID: "20261212120000-blk0001" };
const PAYLOAD = { question: "1 + 1 等于几？", answer: "2" };

function stubNotebooks(notebooks: unknown[]) {
    vi.spyOn(siyuanMod, "fetchSyncPost").mockImplementation(async (url: string) => {
        if (url === "/api/notebook/lsNotebooks") {
            return { code: 0, data: { notebooks } } as any;
        }
        return { code: 0, data: {} } as any;
    });
}

function makePlugin(overrides: Record<string, unknown> = {}) {
    return {
        flashcardV2: null,
        settings: { targetNotebookId: "" },
        targetNotebook: vi.fn(async () => ({ id: "nb-normal", name: "普通笔记本" })),
        showNotice: vi.fn(),
        ...overrides,
    } as any;
}

beforeEach(() => {
    mocks.executeQuickCardCreation.mockReset().mockResolvedValue({ ...CREATED });
});

afterEach(() => {
    vi.restoreAllMocks();
});

describe("错题回退落盘：严格目标本解析（fail-closed）", () => {
    it("显式目标本不可用：0 写且绝不回退第一个普通本（negative）", async () => {
        // 旧实现会从这份列表里静默挑「小驴闪卡」兜底；新实现必须直接失败。
        stubNotebooks([{ id: "nb-normal", name: "小驴闪卡", closed: false }]);
        const plugin = makePlugin({
            settings: { targetNotebookId: "nb-deleted" },
            targetNotebook: vi.fn(async () => null),
        });

        await expect(createCardFromWrongQuestion(plugin, PAYLOAD)).resolves.toBe(false);
        expect(plugin.targetNotebook).toHaveBeenCalledTimes(1);
        expect(mocks.executeQuickCardCreation).not.toHaveBeenCalled();
    });

    it("旧宿主只有加密/锁定本可用：过滤后 0 写，不落到加密本（negative）", async () => {
        stubNotebooks([
            { id: "nb-enc", name: "加密笔记本", encrypted: true, closed: false },
            { id: "nb-lock", name: "锁定笔记本", state: "Locked", closed: false },
        ]);
        const plugin = makePlugin({
            settings: { targetNotebookId: "" },
            targetNotebook: undefined,
        });

        await expect(createCardFromWrongQuestion(plugin, PAYLOAD)).resolves.toBe(false);
        expect(mocks.executeQuickCardCreation).not.toHaveBeenCalled();
    });

    it("普通目标本正常落盘（positive）", async () => {
        const plugin = makePlugin({
            settings: { targetNotebookId: "nb-normal" },
            targetNotebook: vi.fn(async () => ({ id: "nb-normal", name: "普通笔记本" })),
        });

        await expect(createCardFromWrongQuestion(plugin, PAYLOAD)).resolves.toBe(true);
        expect(mocks.executeQuickCardCreation).toHaveBeenCalledTimes(1);
        expect(mocks.executeQuickCardCreation.mock.calls[0][0]).toMatchObject({
            nbId: "nb-normal",
            v2State: null,
        });
        expect(mocks.executeQuickCardCreation.mock.calls[0][0].markdown).toContain("==2==");
    });

    it("未指定目标本时保留严格解析器的默认回退（positive）", async () => {
        const plugin = makePlugin({
            settings: { targetNotebookId: "" },
            targetNotebook: vi.fn(async () => ({ id: "nb-space", name: "小驴空间" })),
        });

        await expect(createCardFromWrongQuestion(plugin, PAYLOAD)).resolves.toBe(true);
        expect(mocks.executeQuickCardCreation).toHaveBeenCalledTimes(1);
        expect(mocks.executeQuickCardCreation.mock.calls[0][0].nbId).toBe("nb-space");
    });
});
