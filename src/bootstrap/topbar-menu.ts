/**
 * 顶栏右键功能菜单构建模块（TopbarMenu）
 * 集中管理各模块开关条件过滤、V2 迁移状态呈现与点击动作分发，
 * 采用数据描述符与 Menu 实例分离模式，便于单元测试脱机验证。
 */

import { Menu } from "siyuan";
import { PLUGIN_MENU_ICON_CLASS } from "./block-menu";

export interface TopbarMenuItemDescriptor {
    id: string;
    icon?: string;
    label?: string;
    type?: "readonly" | "separator";
    click?: () => void;
}

export interface TopbarMenuConfig {
    v2State?: string | null;
    modules: {
        stats?: boolean;
        review?: boolean;
        manager?: boolean;
        create?: boolean;
    };
    presentationPrivacy?: {
        enabled: boolean;
        profile?: string;
    };
    sandboxActive?: boolean;
    i18n: Record<string, any>;
    actions: {
        openDashboard: () => void;
        openReview: () => void;
        openManager: () => void;
        openQuickCard: () => void;
        openOnboarding: () => void;
        openAIWizard: () => void;
        openSettingsDialog: () => void;
        togglePresentationPrivacy?: () => void;
        enterSandbox?: () => void | Promise<void>;
        clearSandbox?: () => void | Promise<void>;
    };
}

/**
 * 计算顶栏菜单应包含的菜单项列表（纯逻辑计算）
 * 首层收敛为高频 5 项（闪卡中心 / 开始复习 / 快速制卡 / AI 制卡 / 设置），
 * 技术状态、上手指南与演示私密模式归入中心或设置。
 */
export function computeTopbarMenuItems(config: TopbarMenuConfig): TopbarMenuItemDescriptor[] {
    const items: TopbarMenuItemDescriptor[] = [];

    if (config.modules.stats) {
        items.push({
            id: "stats",
            icon: "iconLvCards",
            label: config.i18n.menuDashboard,
            click: config.actions.openDashboard,
        });
    }

    if (config.modules.review) {
        items.push({
            id: "review",
            icon: "iconLvCards",
            label: config.i18n.menuReview,
            click: config.actions.openReview,
        });
    }

    if (items.length > 0) {
        items.push({ id: "sep-1", type: "separator" });
    }

    items.push({
        id: "quick-card",
        icon: "iconLvCards",
        label: config.i18n.menuQuickCard,
        click: config.actions.openQuickCard,
    });

    if (config.modules.create) {
        items.push({
            id: "ai-card",
            icon: "iconLvCards",
            label: config.i18n.menuAICard,
            click: config.actions.openAIWizard,
        });
    }

    items.push({
        id: "settings",
        icon: "iconSettings",
        label: config.i18n.menuSettings,
        click: config.actions.openSettingsDialog,
    });

    if (config.sandboxActive) {
        items.push({ id: "sep-sandbox", type: "separator" });
        items.push({
            id: "sandbox-clear",
            icon: "iconLvCards",
            label: config.i18n.sandboxMenuClear ?? "清空体验沙盒",
            click: () => { void config.actions.clearSandbox?.(); },
        });
    } else if (config.actions.enterSandbox) {
        items.push({ id: "sep-sandbox", type: "separator" });
        items.push({
            id: "sandbox-enter",
            icon: "iconLvCards",
            label: config.i18n.sandboxMenuEnter ?? "进入 30 秒体验沙盒",
            click: () => { void config.actions.enterSandbox?.(); },
        });
    }

    return items;
}

/**
 * 组装顶栏菜单条目并追加到官方传入的 subMenu（addTopBar contextMenu 通道），
 * 不再自建 Menu + preventDefault 拦截思源原生顶栏条目菜单（3.8.x 固定/隐藏管理保留）
 */
export function appendPluginTopbarMenuItems(
    config: TopbarMenuConfig,
    menu: { addItem: (item: unknown) => void; addSeparator: () => void },
): void {
    const items = computeTopbarMenuItems(config);

    for (const item of items) {
        if (item.type === "separator") {
            menu.addSeparator();
        } else if (item.type === "readonly") {
            menu.addItem({
                icon: item.icon ?? "iconLvCards",
                iconClass: PLUGIN_MENU_ICON_CLASS,
                label: item.label ?? "",
                type: "readonly",
            });
        } else {
            menu.addItem({
                icon: item.icon ?? "iconLvCards",
                iconClass: PLUGIN_MENU_ICON_CLASS,
                label: item.label ?? "",
                click: item.click,
            });
        }
    }
}

/**
 * 组装并独立打开顶栏菜单（Evt 定位路径；顶栏右键已迁移至官方 contextMenu 通道，
 * 此函数保留供独立弹出的调用方与单测使用）
 */
export function showPluginTopbarMenu(
    config: TopbarMenuConfig,
    evt: { clientX?: number; clientY?: number },
): Menu {
    const menu = new Menu("lvCardsMenu");
    appendPluginTopbarMenuItems(config, menu);

    const x = evt.clientX || (typeof window !== "undefined" ? window.innerWidth - 60 : 100);
    const y = evt.clientY || 48;
    menu.open({ x, y });
    return menu;
}
