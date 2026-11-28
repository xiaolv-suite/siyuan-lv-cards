import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { lvBlockAssistant } from "../src/libs/lv-notice-kit";

describe("小驴全能块助手开放互通与多插件单例竞选测试", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        delete (window as any).__LV_BLOCK_ASSISTANT_HUB__;
        delete (window as any).LvBlockAssistant;
        lvBlockAssistant.setEnabled(true);
    });

    afterEach(() => {
        lvBlockAssistant.setEnabled(false);
    });

    it("挂载 window.LvBlockAssistant 全局开放 API，支持第三方插件一键注册动作", () => {
        const actionsBefore = lvBlockAssistant.getActions();
        expect(actionsBefore.some(a => a.id === "focus-block")).toBe(true);

        // 模拟外部社区插件调用 window.LvBlockAssistant.registerAction
        const mockExecute = vi.fn();
        const unregister = (window as any).LvBlockAssistant.registerAction({
            id: "third-party-simpread",
            group: "community",
            label: "简悦精读高亮归档",
            subtitle: "将本块转为简悦稍后读重点笔记",
            glyph: "📑",
            execute: mockExecute,
        });

        const actionsAfter = lvBlockAssistant.getActions();
        const simpreadAction = actionsAfter.find(a => a.id === "third-party-simpread");
        expect(simpreadAction).toBeTruthy();
        expect(simpreadAction?.label).toBe("简悦精读高亮归档");

        // 执行该动作
        simpreadAction?.execute("b-simpread-1", {});
        expect(mockExecute).toHaveBeenCalledWith("b-simpread-1", {});

        // 注销动作
        unregister();
        expect(lvBlockAssistant.getActions().some(a => a.id === "third-party-simpread")).toBe(false);
    });

    it("自动探测思源社区思维导图插件并在 community 分组动态呈现", () => {
        (window as any).siyuan = {
            ws: {
                app: {
                    plugins: [{ name: "siyuan-plugin-mindmap", displayName: "思维导图" }],
                },
            },
        };

        const actions = lvBlockAssistant.getActions();
        const mindmapAction = actions.find(a => a.id === "community-mindmap");
        expect(mindmapAction).toBeTruthy();
        expect(mindmapAction?.label).toContain("思维导图");
    });

    it("多小驴插件并发运行时，闪卡以被动 Leader 注册不自杀共享胶囊，且优雅注销交接", () => {
        // 1. 闪卡被动注册 Leader（不传 custom openMenuFn），共享胶囊保持接管
        const cleanLeader = lvBlockAssistant.ensureLeader("siyuan-lv-cards");
        expect((window as any).__LV_BLOCK_ASSISTANT_HUB__.leaderPlugin).toBe("siyuan-lv-cards");
        expect(lvBlockAssistant.getSharedCapsuleStatus().cardsLeaderActive).toBe(false);

        // 2. 第二个插件（如小驴打卡）启动，不会强抢当前被动 Leader
        const backupOpenFn = vi.fn();
        const cleanBackup = lvBlockAssistant.ensureLeader("siyuan-checkin");
        expect((window as any).__LV_BLOCK_ASSISTANT_HUB__.leaderPlugin).toBe("siyuan-lv-cards");

        // 3. 第一个插件卸载，第二个插件平滑自动当选为新 Leader 接管
        cleanLeader();
        expect((window as any).__LV_BLOCK_ASSISTANT_HUB__.leaderPlugin).toBe("siyuan-checkin");
        cleanBackup();

        // 4. 若某旧插件带自定义 openMenuFn 显式注册，仍可正常触发并在卸载后清理
        const cleanCustom = lvBlockAssistant.ensureLeader("siyuan-checkin", backupOpenFn);
        const anchor = document.createElement("button");
        lvBlockAssistant.openMenu("b-backup-test", anchor);
        expect(backupOpenFn).toHaveBeenCalledWith("b-backup-test", anchor);
        cleanCustom();
    });
});
