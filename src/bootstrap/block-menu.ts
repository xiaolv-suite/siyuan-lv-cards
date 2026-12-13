/**
 * 块图标与选区制卡菜单构建引擎（BlockMenu）
 * 统筹思源笔记编辑器点击块图标时弹出的菜单项构建（添加到卡组/收件箱/选区挖空/图片遮挡/从卡组移除），
 * 采用逻辑计算与原生 Menu 分离，便于离线测试。
 */

export interface BlockElementLike {
    getAttribute?(attr: string): string | null;
    dataset?: Record<string, string | undefined>;
}

/**
 * 从 DOM 元素数组中安全提取有效块 ID
 */
export function extractBlockIDs(elements?: BlockElementLike[]): string[] {
    if (!Array.isArray(elements) || elements.length === 0) {
        return [];
    }
    return elements
        .map(el => el.getAttribute?.("data-node-id") || el.dataset?.nodeId || "")
        .filter(Boolean);
}

export interface BlockMenuItemDescriptor {
    id: "open-block-action-center" | "add-to-deck" | "add-to-inbox" | "make-cloze" | "make-occlusion" | "make-superblock-card" | "merge-attr-qa-card" | "remove-from-deck" | "make-from-selection" | "set-card-question" | "add-doc-review" | "remove-doc-review" | "morph-block-type";
    icon: string;
    label: string;
    click: () => void | Promise<void>;
    /** 宿主原生快捷键提示（如「⌥Q」），原样透传 */
    accelerator?: string;
}

export const BLOCK_MENU_ICON_CLASS = "lv-cards-menu-icon";
export const PLUGIN_MENU_ICON_CLASS = BLOCK_MENU_ICON_CLASS;

/** 混在闪卡菜单里的「小驴块助手」动作：块菜单三级化后单独成一个子菜单 */
export const BLOCK_ASSISTANT_MENU_ITEM_IDS: ReadonlyArray<BlockMenuItemDescriptor["id"]> = [
    "open-block-action-center",
    "morph-block-type",
];

export interface BlockMenuSubmenuLabels {
    /** 宿主「插件」二级下的一级插件子菜单名，如「小驴闪卡」 */
    flashcards?: string;
    /** 「小驴块助手」子菜单名 */
    blockAssistant?: string;
}

export interface BlockMenuSubmenuGroup {
    id: "lv-cards" | "lv-block-assistant";
    icon: string;
    label: string;
    items: BlockMenuItemDescriptor[];
}

/**
 * 去掉动作文案里的插件名前缀：父级子菜单已显示「小驴闪卡 / 小驴块助手」，三级条目不再重复。
 * 只处理前缀，动作本身的措辞不改。
 */
export function stripPluginMenuPrefix(label: string): string {
    const stripped = label
        .replace(/^\s*(?:🏠|⚡|✦|🔒)\s*/u, "")
        .replace(/^\s*(?:小驴(?:闪卡|块助手|考试|管家)|XiaoLv\s+(?:Flashcards?|Block\s+Assistant|Exam|Home))\s*[：:]\s*/iu, "")
        .trim();
    return stripped || label;
}

/**
 * 把平铺描述符按插件归并成子菜单分组（默认顺序：小驴闪卡 → 小驴块助手）。
 * 空分组不产出，保证宿主菜单里不会出现空子菜单。
 */
export function groupBlockMenuItems(
    items: BlockMenuItemDescriptor[],
    labels?: BlockMenuSubmenuLabels,
): BlockMenuSubmenuGroup[] {
    const cards: BlockMenuItemDescriptor[] = [];
    const assistant: BlockMenuItemDescriptor[] = [];
    for (const item of items) {
        (BLOCK_ASSISTANT_MENU_ITEM_IDS.includes(item.id) ? assistant : cards).push(item);
    }
    const groups: BlockMenuSubmenuGroup[] = [];
    if (cards.length > 0) {
        groups.push({ id: "lv-cards", icon: "iconLvCards", label: labels?.flashcards ?? "小驴闪卡", items: cards });
    }
    if (assistant.length > 0) {
        groups.push({ id: "lv-block-assistant", icon: "iconSparkles", label: labels?.blockAssistant ?? "小驴块助手", items: assistant });
    }
    return groups;
}

export interface BlockMenuSubmenuEntry {
    icon?: string;
    iconClass?: string;
    label?: string;
    accelerator?: string;
    disabled?: boolean;
    click?: () => void | Promise<void>;
}

export interface BlockMenuHostItem extends BlockMenuSubmenuEntry {
    type?: "submenu";
    submenu?: BlockMenuSubmenuEntry[];
}

export interface BlockMenuHost {
    addItem(item: BlockMenuHostItem): void;
}

/**
 * 块菜单三级化：宿主「插件」二级 → 小驴插件名（本插件的 entry）→ 具体动作。
 * 只展开一层（动作本身不再带 submenu），图标/click/快捷键原样保留，
 * 只有局部尺寸类挂在我们的图标上，不改动宿主行布局与键盘行为。
 */
export function addBlockMenuItems(
    menu: BlockMenuHost,
    items: BlockMenuItemDescriptor[],
    labels?: BlockMenuSubmenuLabels,
): void {
    for (const group of groupBlockMenuItems(items, labels)) {
        menu.addItem({
            type: "submenu",
            icon: group.icon,
            iconClass: BLOCK_MENU_ICON_CLASS,
            label: group.label,
            submenu: group.items.map(item => ({
                icon: item.icon,
                iconClass: BLOCK_MENU_ICON_CLASS,
                label: stripPluginMenuPrefix(item.label),
                ...(item.accelerator ? { accelerator: item.accelerator } : {}),
                click: item.click,
            })),
        });
    }
}

export interface BlockMenuConfig {
    blockIDs: string[];
    modules: {
        inbox?: boolean;
    };
    i18n: Record<string, any>;
    actions: {
        addToDeck: (blockIDs: string[]) => void;
        addToInbox?: (blockIDs: string[]) => void;
        makeCloze?: (blockID: string, batchIDs?: string[]) => void;
        makeOcclusion?: (blockID: string) => void;
        /** 一键超级块制卡（支持多块合并/已有超级块直入/单块弹窗合成） */
        makeSuperblockCard?: (blockID: string, batchIDs?: string[]) => void;
        /** 多块合并为垂直超级块属性问答闪卡（先弹窗确认问题，再合并为垂直超级块+设置属性问答） */
        mergeAttrQaCard?: (blockID: string, batchIDs?: string[]) => void;
        removeFromDeck: (blockIDs: string[]) => void;
        /** R59 用编辑器选中文本打开快速制卡（题面预填），便于原位无缝制卡 */
        makeFromSelection?: (blockID: string, selectionText: string) => void;
        /** 设置或编辑免侵入闪卡问题（属性问答卡，零侵入笔记正文） */
        setCardQuestion?: (blockID: string) => void;
        /** 加入整篇文档间隔温故排期（Obsidian SR 风格） */
        addDocReview?: (docId: string) => void;
        /** 移出整篇文档间隔温故排期 */
        removeDocReview?: (docId: string) => void;
        /** 展开块操作中心 */
        openBlockActionCenter?: (blockIDs: string[]) => void;
        /** 快捷转换块类型（唤起全生态类型选择器，支持标题/列表/待办/引述/代码/公式等） */
        morphBlockType?: (blockID: string) => void;
    };
    /** R59 编辑器当前选区文本（菜单弹出会抢焦点，须在构建期捕获） */
    selectionText?: string;
    /** 当前目标是否已加入文档温故排期 */
    isAlreadyDocReview?: boolean;
    /** 当前块是否已入卡包或具有闪卡问答属性 */
    isAlreadyCard?: boolean;
}

/**
 * 计算块图标菜单项列表（纯逻辑）
 */
export function computeBlockMenuItems(config: BlockMenuConfig): BlockMenuItemDescriptor[] {
    const { blockIDs, modules, i18n, actions, selectionText, isAlreadyDocReview, isAlreadyCard } = config;
    if (blockIDs.length === 0) {
        return [];
    }

    const items: BlockMenuItemDescriptor[] = [];

    // 多块框选（>= 2 块）：彻底去掉冗余且易出错的 ×N 批量菜单项，精简聚焦为直观合并动作
    if (blockIDs.length >= 2) {
        if (actions.makeSuperblockCard) {
            items.push({
                id: "make-superblock-card",
                icon: "iconLvCards",
                label: i18n.menuMakeSuperblockBatch ?? "小驴闪卡：合并为超级块闪卡",
                click: () => actions.makeSuperblockCard?.(blockIDs[0], blockIDs),
            });
        }
        if (actions.mergeAttrQaCard) {
            items.push({
                id: "merge-attr-qa-card",
                icon: "iconEdit",
                label: i18n.menuMergeAttrQaCard ?? "小驴闪卡：合并为属性问答闪卡",
                click: () => actions.mergeAttrQaCard?.(blockIDs[0], blockIDs),
            });
        }
        if (actions.makeCloze) {
            items.push({
                id: "make-cloze",
                icon: "iconLvCards",
                label: i18n.menuMakeClozeBatch ?? "小驴闪卡：合并为挖空闪卡",
                click: () => actions.makeCloze?.(blockIDs[0], blockIDs),
            });
        }
        return items;
    }

    if (actions.openBlockActionCenter) {
        items.push({
            id: "open-block-action-center",
            icon: "iconSparkles",
            label: i18n.menuBlockActionCenter ?? "小驴块助手：展开块操作中心",
            click: () => actions.openBlockActionCenter!(blockIDs),
        });
    }

    if (actions.morphBlockType) {
        items.push({
            id: "morph-block-type",
            icon: "iconRefresh",
            label: "小驴块助手：快捷转换块类型 (标题/列表/待办/引述...)",
            click: () => actions.morphBlockType?.(blockIDs[0]),
        });
    }

    items.push({
        id: "add-to-deck",
        icon: "iconLvCards",
        label: i18n.menuAddToDeck ?? "小驴闪卡：添加到卡组",
        click: () => actions.addToDeck(blockIDs),
    });

    // 文档温故入口（单块且提供回调时）
    if (isAlreadyDocReview && actions.removeDocReview) {
        items.push({
            id: "remove-doc-review",
            icon: "iconLvCards",
            label: i18n.menuRemoveDocReview ?? "小驴闪卡：移出文档温故排期",
            click: () => actions.removeDocReview?.(blockIDs[0]),
        });
    } else if (!isAlreadyDocReview && actions.addDocReview) {
        items.push({
            id: "add-doc-review",
            icon: "iconLvCards",
            label: i18n.menuAddDocReview ?? "小驴闪卡：加入文档温故排期",
            click: () => actions.addDocReview?.(blockIDs[0]),
        });
    }

    // R59 选中文本一键带起草稿：选区非空且单块时，用选中文本预填快速制卡题面
    if (actions.makeFromSelection && selectionText && selectionText.length >= 2) {
        items.push({
            id: "make-from-selection",
            icon: "iconLvCards",
            label: i18n.menuMakeFromSelection ?? "小驴闪卡：用选中文本制卡",
            click: () => actions.makeFromSelection?.(blockIDs[0], selectionText),
        });
    }

    if (modules.inbox && actions.addToInbox) {
        items.push({
            id: "add-to-inbox",
            icon: "iconLvCards",
            label: i18n.menuAddToInbox ?? "小驴闪卡：加入材料收件箱",
            click: () => actions.addToInbox?.(blockIDs),
        });
    }

    if (actions.makeCloze) {
        items.push({
            id: "make-cloze",
            icon: "iconLvCards",
            label: i18n.menuMakeCloze ?? "小驴闪卡：挖空并制卡",
            click: () => actions.makeCloze?.(blockIDs[0]),
        });
    }
    if (actions.makeOcclusion) {
        items.push({
            id: "make-occlusion",
            icon: "iconLvCards",
            label: i18n.menuMakeOcclusion ?? "小驴闪卡：制作遮挡卡",
            click: () => actions.makeOcclusion?.(blockIDs[0]),
        });
    }

    if (actions.makeSuperblockCard) {
        items.push({
            id: "make-superblock-card",
            icon: "iconLvCards",
            label: i18n.menuMakeSuperblock ?? "小驴闪卡：超级块制卡",
            click: () => actions.makeSuperblockCard?.(blockIDs[0], blockIDs),
        });
    }

    // 问答制卡与挖空/遮挡/超级块并列，避免被温故/收件箱等入口隔开（用户找不到）。
    if (actions.setCardQuestion) {
        items.push({
            id: "set-card-question",
            icon: "iconEdit",
            label: isAlreadyCard ? (i18n.menuEditCardQuestion ?? "小驴闪卡：问答制卡") : (i18n.menuSetCardQuestion ?? "小驴闪卡：问答制卡"),
            click: () => actions.setCardQuestion?.(blockIDs[0]),
        });
    }

    if (isAlreadyCard !== false) {
        items.push({
            id: "remove-from-deck",
            icon: "iconLvCards",
            label: i18n.menuRemoveFromDeck ?? "小驴闪卡：从卡组移除",
            click: () => actions.removeFromDeck(blockIDs),
        });
    }

    return items;
}

/**
 * 包装文本为思源挖空 Markdown 语法
 */
export function formatClozeText(text: string): string {
    const trimmed = text.trim();
    return trimmed ? `==${trimmed}==` : "";
}
