import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/svelte";
import zh from "../public/i18n/zh-CN.json";
import { defaultSettings } from "../src/core/settings";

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
    enrollCardsDualTrack: vi.fn(),
    formatRiffCardEntryError: (_e: unknown, _t: unknown, message: string) => message,
}));

import Settings from "../src/ui/settings.svelte";

const DOC_ID = "20261129000001-abcdefg";
const NB_ID = "20261129000002-abcdefg";
const DECK_ID = "20261129000003-abcdefg";
const BLOCK_ID = "20261129000004-abcdefg";

describe("V3 Wave 1 · settings.svelte Android focusout 防呆 & 小驴考试 .lvcards 导入", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        fakes.detectSqlite.mockReturnValue({ available: true });
        fakes.confirm.mockResolvedValue(true);
        fakes.getNotebooks.mockResolvedValue([{ id: NB_ID, name: "小驴闪卡/分享导入" }]);
        fakes.createDoc.mockResolvedValue(DOC_ID);
        fakes.getDecks.mockResolvedValue([{ id: DECK_ID, name: "高数错题", size: 0 }]);
        let enrolled: string[] = [];
        fakes.getCards.mockImplementation(async () => ({
            blocks: enrolled.map(id => ({ id, content: "card" })),
            total: enrolled.length,
            pageCount: enrolled.length ? 1 : 0,
        }));
        fakes.addCards.mockImplementation(async (_d: string, ids: string[]) => { enrolled = [...ids]; return null; });
        fakes.sqlQuery.mockResolvedValue([
            {
                id: BLOCK_ID,
                markdown: "极限 sin(x)/x 在 x->0 时的值为？ / A. 0 / B. 1",
                root_id: DOC_ID,
                parent_id: DOC_ID,
                type: "p",
            },
        ]);
        fakes.setBlockAttrs.mockResolvedValue(undefined);
        Object.defineProperty(window, "siyuan", { configurable: true, value: { languages: { cancel: "取消", confirm: "确定" } } });
    });

    afterEach(() => cleanup());

    it("安卓 WebView focusout 携带非 Node 的 relatedTarget（如 window）时绝不抛 Node.contains TypeError", async () => {
        const ctx: any = {
            i18n: zh,
            settings: defaultSettings(),
            save: vi.fn(),
            close: vi.fn(),
            exportRevlog: vi.fn(),
            clearRevlog: vi.fn(),
            redetectV2: vi.fn(async () => ""),
            getV2Status: vi.fn(() => ""),
            getSuspendedCount: vi.fn(() => 0),
            restoreAllSuspended: vi.fn(),
            testAnkiClient: vi.fn(async () => ""),
            storageStats: vi.fn(() => []),
            exportSettings: vi.fn(),
            getNotebooks: vi.fn(async () => []),
            exportRevlogCsv: vi.fn(),
            importRevlogCsv: vi.fn(async () => ({ added: 0, skipped: 0 })),
            importRevlogMerge: vi.fn(async () => ({ added: 0, skipped: 0, forks: 0 })),
        };
        const view = render(Settings, { ctx });
        const root = view.container.querySelector(".lv-settings") as HTMLElement;
        expect(root).toBeTruthy();

        const ev = new FocusEvent("focusout", { bubbles: true });
        Object.defineProperty(ev, "relatedTarget", { value: window });
        expect(() => root.dispatchEvent(ev)).not.toThrow();
    });

    it("成功导入小驴考试导出的多块结构 .lvcards 分享包并完整写入答案属性与题号", async () => {
        const ctx: any = {
            i18n: zh,
            settings: defaultSettings(),
            save: vi.fn(),
            close: vi.fn(),
            exportRevlog: vi.fn(),
            clearRevlog: vi.fn(),
            redetectV2: vi.fn(async () => ""),
            getV2Status: vi.fn(() => ""),
            getSuspendedCount: vi.fn(() => 0),
            restoreAllSuspended: vi.fn(),
            testAnkiClient: vi.fn(async () => ""),
            storageStats: vi.fn(() => []),
            exportSettings: vi.fn(),
            getNotebooks: vi.fn(async () => []),
            exportRevlogCsv: vi.fn(),
            importRevlogCsv: vi.fn(async () => ({ added: 0, skipped: 0 })),
            importRevlogMerge: vi.fn(async () => ({ added: 0, skipped: 0, forks: 0 })),
        };
        const view = render(Settings, { ctx, initialSection: "imports" });
        const input = view.container.querySelector<HTMLInputElement>("input[type=file][accept='.lvcards,.json,application/json']")!;
        const examJson = JSON.stringify({
            format: "lvcards.v1",
            version: 1,
            createdAt: Date.now(),
            generator: "siyuan-exam/v0.15.9",
            deck: { id: "b-math", name: "高数错题" },
            cards: [
                {
                    id: "exam-q-1",
                    kind: "qa",
                    question: "极限 sin(x)/x 在 x->0 时的值为？\n\nA. 0\nB. 1",
                    answer: "**正确答案**：B",
                    markdown: "## 题目\n极限 sin(x)/x 在 x->0 时的值为？\n\nA. 0\nB. 1\n\n---\n\n## 答案\n**正确答案**：B",
                    memo: "洛必达法则",
                    tags: ["高数"],
                },
            ],
        });
        Object.defineProperty(input, "files", { configurable: true, value: [new File([examJson], "exam.lvcards")] });
        await fireEvent.change(input);

        await waitFor(() => expect(fakes.addCards).toHaveBeenCalledWith(DECK_ID, [BLOCK_ID]));
        expect(fakes.setBlockAttrs).toHaveBeenCalledWith(BLOCK_ID, expect.objectContaining({
            "custom-lv-attr-subtype": "direct",
            "custom-lv-answer": "**正确答案**：B",
            "custom-exam-card-qid": "exam-q-1",
            memo: "洛必达法则",
            tags: "高数",
        }));
    });
});
