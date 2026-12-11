/**
 * WO-05 ⑥：周报调度真接通（weeklyReportEnabled 过去 0 处调用）。
 * 这里只钉住「开关关闭零副作用」与「无目标笔记本不抛」两条边界，
 * 真正写文档的路径由 weekly-report.spec.ts 覆盖服务层。
 */
import { describe, expect, it, vi } from "vitest";
import LvCardsPlugin from "../src/index";
import { defaultSettings } from "../src/core/settings";

function makePlugin(): any {
    return new LvCardsPlugin({ app: {} as any, id: "siyuan-lv-cards", name: "siyuan-lv-cards" } as any);
}

describe("weeklyReportEnabled 调度接线（WO-05 ⑥）", () => {
    it("开关关闭时不写文档、不抛错", async () => {
        const plugin = makePlugin();
        plugin.settings = { ...defaultSettings(), weeklyReportEnabled: false };
        await expect(plugin.tryWriteWeeklyReport()).resolves.toBeNull();
    });

    it("有公开入口供启动调度调用（不是仅存在于设置页的死字段）", () => {
        const plugin = makePlugin();
        expect(typeof plugin.tryWriteWeeklyReport).toBe("function");
        expect(typeof plugin.syncBlockActionPreferences).toBe("function");
    });

    it("开关打开但没有可写内容/笔记本时安静返回 null，绝不抛到启动流程", async () => {
        const plugin = makePlugin();
        plugin.settings = { ...defaultSettings(), weeklyReportEnabled: true };
        await expect(plugin.tryWriteWeeklyReport()).resolves.toBeNull();
        expect(typeof plugin.resolveWeeklyReportNotebook).toBe("function");
    });
});
