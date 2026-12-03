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
}

export const BLOCK_MENU_ICON_CLASS = "lv-cards-menu-icon";
export const PLUGIN_MENU_ICON_CLASS = BLOCK_MENU_ICON_CLASS;

/** Keep host menu layout/keyboard behavior while marking only our icons for size containment. */
export function addBlockMenuItems(
    menu: { addItem(item: Omit<BlockMenuItemDescriptor, "id"> & { iconClass: string }): void },
    items: BlockMenuItemDescriptor[],
): void {
    for (const item of items) {
        menu.addItem({
            icon: item.icon,
            iconClass: BLOCK_MENU_ICON_CLASS,
            label: item.label,
            click: item.click,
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

    if (actions.setCardQuestion) {
        items.push({
            id: "set-card-question",
            icon: "iconEdit",
            label: isAlreadyCard ? (i18n.menuEditCardQuestion ?? "小驴闪卡：编辑闪卡问答 (问题·答案)") : (i18n.menuSetCardQuestion ?? "小驴闪卡：设置闪卡问答 (问题·答案)"),
            click: () => actions.setCardQuestion?.(blockIDs[0]),
        });
    }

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
