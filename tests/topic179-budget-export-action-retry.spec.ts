/**
 * 12.41 闪卡导出动作懒加载入口（runDialogsExportAction）行为回归：
 * loadDialogsModule 首次失败 → reportDialogOpenFailure 提示且不抛；二次重试成功 → 调用对应动作；
 * 缺 action key 不静默成功。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
    loadDialogsModule: vi.fn(),
    openAnkiExport: vi.fn(async () => undefined),
}));

vi.mock("@/bootstrap/chunk-loaders", async (importOriginal) => {
    const actual = await importOriginal<any>();
    return {
        ...actual,
        loadDialogsModule: mocks.loadDialogsModule,
    };
});

import LvCardsPlugin from "../src/index";

describe("12.41 预算瘦身 · 导出/导入动作懒加载入口失败提示与重试", () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    function fakePlugin() {
        const notices: Array<{ message: string; timeout?: number; level?: string }> = [];
        return {
            notices,
            i18n: { chunkLoadFailedDetail: "分包加载失败，请重试" },
            showNotice: (message: string, timeout?: number, level?: string) => notices.push({ message, timeout, level }),
            runDialogsExportAction: (LvCardsPlugin.prototype as any).runDialogsExportAction,
        } as any;
    }

    it("首次 loadDialogsModule 失败：提示错误且不抛；重试成功执行动作", async () => {
        const proto = LvCardsPlugin.prototype as any;
        const plugin = fakePlugin();
        mocks.loadDialogsModule.mockRejectedValueOnce(new Error("chunk load failed: dialogs"));
        await expect(proto.openAnkiExport.call(plugin)).resolves.toBeUndefined();
        expect(plugin.notices.some((n: any) => n.level === "error" && n.message.includes("分包加载失败，请重试") && n.message.includes("chunk load failed: dialogs"))).toBe(true);
        expect(mocks.openAnkiExport).not.toHaveBeenCalled();

        mocks.loadDialogsModule.mockResolvedValueOnce({ openAnkiExport: mocks.openAnkiExport });
        await proto.openAnkiExport.call(plugin);
        expect(mocks.openAnkiExport).toHaveBeenCalledTimes(1);
        expect(mocks.openAnkiExport).toHaveBeenCalledWith(plugin);
    });

    it("动作表缺失 key：按打开失败提示，不静默假装成功", async () => {
        const proto = LvCardsPlugin.prototype as any;
        const plugin = fakePlugin();
        mocks.loadDialogsModule.mockResolvedValue({});
        await expect(proto.openTemplateEditor.call(plugin)).resolves.toBeUndefined();
        expect(plugin.notices.some((n: any) => n.level === "error" && n.message.includes("missing action: openTemplateEditor"))).toBe(true);
    });
});
