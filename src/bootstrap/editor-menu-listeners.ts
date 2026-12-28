/**
 * 编辑器右键菜单与块图标菜单监听集成（Editor Menu Listeners）
 * 统管 open-menu-doctree, click-blockicon, open-menu-content 菜单挂载与温故文档标记。
 */

import { setBlockAttrs, getBlockAttrs } from "@/api/siyuan";
import { buildDocInitialAttrs, buildDocRemoveAttrs } from "@/core/document-review";
import { extractBlockIDs, computeBlockMenuItems, addBlockMenuItems, BLOCK_MENU_ICON_CLASS } from "@/bootstrap/block-menu";
import { openBlockTypeMorphPicker, morphBlockTypeTo } from "@/libs/lv-notice-kit";
import { findActiveProtyleBlockElement, findFloatingPillAnchor, createVirtualBlockAnchor, resolveCompactBlockAnchor } from "@/core/block-dom-utils";
import { isBlockFlashcardExcluded } from "@/core/block-attributes";
import { resolveCardSourceSync } from "@/core/card-source";
import { isBlockElementReadOnly } from "@/core/editor-qa-service";
import { openOcclusionDeckFlow } from "@/ui/deck-tree-picker-launcher";
import { tx } from "@/libs/i18n-tx";

export function createEditorMenuListeners(plugin: any) {
    const encryptedBlockedLabel = () => plugin.i18n?.encryptedNotebookMenuLabel
        ?? "🔒 加密笔记本暂不支持闪卡（制卡 / 入组 / 复习）";
    const isEncryptedSelection = (elements: Array<Element | null | undefined>): boolean => {
        if (typeof plugin.isBlockInEncryptedNotebook !== "function") return false;
        return elements.some(el => Boolean(el && plugin.isBlockInEncryptedNotebook(el)));
    };
    const addEncryptedBlockedItem = (menu: any) => {
        try {
            menu?.addItem?.({ id: "lv-encrypted-notebook-blocked", icon: "iconLock", label: encryptedBlockedLabel(), disabled: true });
        } catch {}
    };

    const addDocToReview = async (docId: string) => {
        try {
            let encrypted: { ok: boolean } | null = null;
            try {
                encrypted = await plugin.checkEncryptedBlocks?.([docId]) ?? null;
            } catch {
                // 预检失败放行，交给内核最终校验。
            }
            if (encrypted && !encrypted.ok) {
                plugin.showNotice(plugin.encryptedNotebookBlockedText?.(encrypted)
                    || tx(plugin.i18n, "c1254_cards_0278", "加密笔记本暂不支持闪卡制卡、入组、文档温故与复习。请改用普通笔记本。"), 3400, "error");
                return;
            }
            await setBlockAttrs(docId, buildDocInitialAttrs());
            plugin.showNotice(plugin.i18n.menuAddDocReviewSuccess ?? tx(plugin.i18n, "c1254_cards_0295", "✦ 已加入整篇文档温故排期"), 2500, "info");
        } catch (e) {
            plugin.showNotice(tx(plugin.i18n, "c1254_cards_0296", "加入文档温故排期失败：${error}", { error: e instanceof Error ? e.message : String(e) }), 3000, "error");
        }
    };

    const removeDocFromReview = async (docId: string) => {
        try {
            await setBlockAttrs(docId, buildDocRemoveAttrs());
            plugin.showNotice(plugin.i18n.menuRemoveDocReviewSuccess ?? tx(plugin.i18n, "c1254_cards_0297", "已移出文档温故排期"), 2500, "info");
        } catch (e) {
            plugin.showNotice(tx(plugin.i18n, "c1254_cards_0298", "移出文档温故排期失败：${error}", { error: e instanceof Error ? e.message : String(e) }), 3000, "error");
        }
    };

    const onDocTreeMenu = async (event: CustomEvent<{ menu: any; docpath?: string; selectIds?: string[] }>) => {
        try {
            const docIDs = event.detail?.selectIds || [];
            if (!event.detail?.menu || docIDs.length === 0) return;
            const docId = docIDs[0];
            const attrs = await getBlockAttrs(docId);
            const isAlready = attrs?.["custom-lv-note-review"] === "true";
            event.detail.menu.addItem({
                icon: "iconLvCards",
                iconClass: BLOCK_MENU_ICON_CLASS,
                label: isAlready ? (plugin.i18n.menuRemoveDocReview ?? "移出文档温故排期") : (plugin.i18n.menuAddDocReview ?? "✦ 加入文档温故排期"),
                click: () => {
                    if (isAlready) void removeDocFromReview(docId);
                    else void addDocToReview(docId);
                },
            });
        } catch {}
    };

    /**
     * 块图标菜单（click-blockicon）必须**同步**注入条目：
     * 宿主用一个同步 subMenu 收集所有插件的 addItem，事件返回的同一帧就把
     * `subMenu.menus` 快照成「插件」二级子菜单的 DOM（common.js: module 83757）。
     * 一旦处理器在 addItem 之前 await，条目就落在快照之后，整组「小驴闪卡 / 小驴块助手」
     * 会从菜单里消失（图片段落、未入卡的文本段落都中招）。
     * 因此这里禁止 async / await：V2 卡的判定只用同步 DOM/IAL/索引，不再发 queryCards 探测。
     */
    const onBlockIcon = ({ detail }: any) => {
        try {
            let blockIDs = extractBlockIDs(detail?.blockElements);
            if (blockIDs.length === 0 && detail?.element) blockIDs = extractBlockIDs([detail.element]);
            if (blockIDs.length === 0 && detail?.target) {
                const closest = detail.target.closest?.("[data-node-id]");
                if (closest) blockIDs = extractBlockIDs([closest]);
            }
            if (blockIDs.length === 0) {
                const selectEl = document.querySelector(".layout__wnd--active .protyle-wysiwyg--select[data-node-id], .protyle-wysiwyg--select[data-node-id]");
                if (selectEl) blockIDs = extractBlockIDs([selectEl]);
            }
            if (blockIDs.length === 0 || !detail?.menu) return;

            const clozeRange = blockIDs.length === 1 && document.getSelection()?.rangeCount
                ? document.getSelection()!.getRangeAt(0).cloneRange()
                : null;
            const clozeText = clozeRange?.toString().trim() ?? "";

            const firstEl = (detail?.blockElements?.[0] || detail?.element || (blockIDs[0] ? findActiveProtyleBlockElement(blockIDs[0], detail?.target || detail?.element) : undefined)) as HTMLElement | undefined;
            const triggerEl = detail?.target instanceof HTMLElement ? detail.target : null;
            const rawTriggerRect = triggerEl?.getBoundingClientRect?.();
            const capturedTriggerRect = rawTriggerRect && rawTriggerRect.width > 0 && rawTriggerRect.height > 0 && rawTriggerRect.width <= 120
                ? {
                    left: rawTriggerRect.left,
                    top: rawTriggerRect.top,
                    right: rawTriggerRect.right,
                    bottom: rawTriggerRect.bottom,
                    width: rawTriggerRect.width,
                    height: rawTriggerRect.height,
                }
                : null;
            const resolveMenuAnchor = (id: string, blockEl?: HTMLElement): HTMLElement => {
                const floating = findFloatingPillAnchor(id);
                if (floating) return floating;
                if (capturedTriggerRect) {
                    return createVirtualBlockAnchor(capturedTriggerRect, blockEl || firstEl);
                }
                return resolveCompactBlockAnchor(id, blockEl || firstEl, true) || blockEl || document.body;
            };
            const isAlreadyDocReview = Boolean(firstEl?.getAttribute("custom-lv-note-review") === "true");
            const isExcludedSource = isBlockFlashcardExcluded(firstEl);
            if (isEncryptedSelection([...(detail?.blockElements ?? []), firstEl, detail?.element])) {
                addEncryptedBlockedItem(detail.menu);
                return;
            }
            const isAlreadyCard = !isExcludedSource && (
                resolveCardSourceSync({ element: firstEl }).isCard
                || Boolean(plugin.v2SourceIndex?.hasBlock?.(blockIDs[0]))
            );

            const items = computeBlockMenuItems({
                blockIDs,
                modules: plugin.settings.modules,
                i18n: plugin.i18n,
                selectionText: clozeText,
                isAlreadyDocReview,
                isAlreadyCard,
                actions: {
                    addToDeck: (ids) => plugin.openDeckPicker(ids),
                    openBlockActionCenter: (ids) => {
                        const targetId = ids[0];
                        const targetEl = (detail?.blockElements?.[0] || detail?.element || (targetId ? findActiveProtyleBlockElement(targetId, detail?.target || detail?.element) : undefined)) as HTMLElement | undefined;
                        const anchor = resolveMenuAnchor(targetId, targetEl);
                        void plugin.openBlockActionCenter(targetId, anchor);
                    },
                    morphBlockType: (id) => {
                        const targetEl = (detail?.blockElements?.[0] || detail?.element || (id ? findActiveProtyleBlockElement(id, detail?.target || detail?.element) : undefined)) as HTMLElement | undefined;
                        const anchor = resolveMenuAnchor(id, targetEl);
                        openBlockTypeMorphPicker(id, anchor, async (targetType) => {
                            await morphBlockTypeTo(id, targetType);
                        });
                    },
                    makeFromSelection: (id, text) => { void plugin.openQuickCardFromSelection(id, text); },
                    setCardQuestion: (id) => { setTimeout(() => { void plugin.openCardQuestionDialog(id); }, 60); },
                    addDocReview: (id) => void addDocToReview(id),
                    removeDocReview: (id) => void removeDocFromReview(id),
                    addToInbox: (ids) => {
                        void plugin.addInboxItems(ids);
                    },
                    makeCloze: (id, batchIDs) => { void plugin.makeClozeCard(id, clozeRange, clozeText, batchIDs); },
                    // WO-07：遮挡制卡不再走旧 modal 树，统一用锚定 DeckTreePicker（390 走底部 sheet）；
                    // skipAdd 语义由 openOcclusionDeckFlow 保证——只选卡组，卡在遮挡编辑器保存时入组。
                    makeOcclusion: (id) => { void openOcclusionDeckFlow(plugin, id); },
                    makeSuperblockCard: (id, batchIDs) => { void plugin.makeSuperblockCard(id, batchIDs); },
                    mergeAttrQaCard: (id, batchIDs) => { setTimeout(() => { void plugin.mergeAttrQaCard(id, batchIDs); }, 60); },
                    removeFromDeck: (ids) => plugin.removeCardsFromDeck(ids),
                },
            });
            addBlockMenuItems(detail.menu, items, {
                flashcards: plugin.i18n.menuSubmenuFlashcards ?? "小驴闪卡",
                blockAssistant: plugin.i18n.menuSubmenuAssistant ?? "小驴块助手",
            });
        } catch {}
    };

    const onMenuContent = ({ detail }: any) => {
        try {
            if (!detail?.menu || detail?.protyle?.disabled) return;
            let blockIDs: string[] = [];
            if (detail?.protyle?.wysiwyg?.element) {
                const selectedElements = detail.protyle.wysiwyg.element.querySelectorAll(".protyle-wysiwyg--select");
                blockIDs = extractBlockIDs(Array.from(selectedElements));
            }
            if (blockIDs.length === 0 && detail?.element) blockIDs = extractBlockIDs([detail.element]);
            if (blockIDs.length === 0) {
                const range = detail.range || (document.getSelection()?.rangeCount ? document.getSelection()!.getRangeAt(0) : null);
                const node = range?.commonAncestorContainer;
                const closestBlock = (node instanceof HTMLElement ? node : node?.parentElement)?.closest?.("[data-node-id]");
                if (closestBlock) {
                    const id = closestBlock.getAttribute("data-node-id");
                    if (id) blockIDs = [id];
                }
            }
            if (blockIDs.length === 0) return;

            const contentTargetEl = (detail?.element || findActiveProtyleBlockElement(blockIDs[0], detail?.protyle?.wysiwyg?.element)) as HTMLElement | null;
            if (isBlockElementReadOnly(contentTargetEl)) return;
            if (isEncryptedSelection([detail?.element, contentTargetEl])) {
                addEncryptedBlockedItem(detail.menu);
                return;
            }

            const submenuLabels = {
                flashcards: plugin.i18n.menuSubmenuFlashcards ?? "小驴闪卡",
                blockAssistant: plugin.i18n.menuSubmenuAssistant ?? "小驴块助手",
            };

            // 右键菜单与块图标菜单必须对称：两处都走同一份 computeBlockMenuItems，
            // 不再各自手写条目（旧实现右键只给 3 项，挖空/遮挡/超块/收件箱/温故/移出卡组全缺）。
            const selectedText = detail.range ? detail.range.toString().trim() : (document.getSelection()?.toString()?.trim() ?? "");
            const clozeRange = blockIDs.length === 1 && detail?.range
                ? detail.range
                : (blockIDs.length === 1 && document.getSelection()?.rangeCount
                    ? document.getSelection()!.getRangeAt(0).cloneRange()
                    : null);
            const isAlreadyDocReview = Boolean(contentTargetEl?.getAttribute("custom-lv-note-review") === "true");
            const isExcludedSource = isBlockFlashcardExcluded(contentTargetEl);
            const isAlreadyCard = !isExcludedSource && (
                resolveCardSourceSync({ element: contentTargetEl }).isCard
                || Boolean(plugin.v2SourceIndex?.hasBlock?.(blockIDs[0]))
            );
            const menuAnchor = (id: string): HTMLElement => {
                const floating = findFloatingPillAnchor(id);
                if (floating) return floating;
                return resolveCompactBlockAnchor(id, contentTargetEl, true) || contentTargetEl || document.body;
            };

            const items = computeBlockMenuItems({
                blockIDs,
                modules: plugin.settings?.modules ?? {},
                i18n: plugin.i18n,
                selectionText: selectedText,
                isAlreadyDocReview,
                isAlreadyCard,
                actions: {
                    addToDeck: (ids) => plugin.openDeckPicker(ids),
                    openBlockActionCenter: (ids) => {
                        const targetId = ids[0];
                        void plugin.openBlockActionCenter(targetId, menuAnchor(targetId));
                    },
                    morphBlockType: (id) => {
                        openBlockTypeMorphPicker(id, menuAnchor(id), async (targetType) => {
                            await morphBlockTypeTo(id, targetType);
                        });
                    },
                    makeFromSelection: (id, text) => { void plugin.openQuickCardFromSelection(id, text); },
                    setCardQuestion: (id) => { setTimeout(() => { void plugin.openCardQuestionDialog(id); }, 60); },
                    addDocReview: (id) => void addDocToReview(id),
                    removeDocReview: (id) => void removeDocFromReview(id),
                    addToInbox: (ids) => { void plugin.addInboxItems(ids); },
                    makeCloze: (id, batchIDs) => { void plugin.makeClozeCard(id, clozeRange, selectedText, batchIDs); },
                    // WO-07：遮挡制卡不再走旧 modal 树，统一用锚定 DeckTreePicker（390 走底部 sheet）；
                    // skipAdd 语义由 openOcclusionDeckFlow 保证——只选卡组，卡在遮挡编辑器保存时入组。
                    makeOcclusion: (id) => { void openOcclusionDeckFlow(plugin, id); },
                    makeSuperblockCard: (id, batchIDs) => { void plugin.makeSuperblockCard(id, batchIDs); },
                    mergeAttrQaCard: (id, batchIDs) => { setTimeout(() => { void plugin.mergeAttrQaCard(id, batchIDs); }, 60); },
                    removeFromDeck: (ids) => plugin.removeCardsFromDeck(ids),
                },
            });

            // 右键通道保留原生快捷键提示（块图标菜单没有这一行提示，属于右键的既有契约）
            const itemsWithAccelerator = items.map(item =>
                item.id === "set-card-question" ? { ...item, accelerator: "⌥Q" } : item,
            );

            addBlockMenuItems(detail.menu, itemsWithAccelerator, submenuLabels);
        } catch {}
    };

    /**
     * 宿主菜单实例解析：open-menu-image 的 detail 只有 {protyle, element}，
     * 3.9 图片菜单是全局单例 window.siyuan.menus.menu（宿主在 dispatch 之后同一帧 popup）。
     * 测试可注入 window.siyuan.menus.menu 假对象。
     */
    const resolveEventMenu = (detail: any): any => {
        try {
            const hostMenu = typeof window !== "undefined" ? (window as any)?.siyuan?.menus?.menu : null;
            if (hostMenu && typeof hostMenu.addItem === "function") return hostMenu;
        } catch {}
        const eventMenu = detail?.menu;
        return eventMenu && typeof eventMenu.addItem === "function" ? eventMenu : null;
    };

    /**
     * 图片专属右键菜单（open-menu-image）：3.9 里右键直接点在图片 `<img>` 上时宿主只发
     * open-menu-image（detail `{protyle, element}`，element 为图片所在块的节点元素），
     * **不会**再发 click-blockicon / open-menu-content，所以必须单独订阅并补上插件组。
     *
     * 与 onBlockIcon 同理：宿主 dispatch 完同一帧就 `menus.menu.popup()` 快照菜单，因此这里
     * 禁止 async/await，全部同步判定 + 同步 addItem；条目与 open-menu-content 分支同源
     * （computeBlockMenuItems + addBlockMenuItems），保证三条通道文案/顺序一致。
     */
    const onMenuImage = ({ detail }: any) => {
        try {
            const protyle = detail?.protyle;
            if (protyle?.disabled) return;
            const imageEl = (detail?.element as HTMLElement | undefined) || null;
            let blockIDs = imageEl ? extractBlockIDs([imageEl]) : [];
            if (blockIDs.length === 0) {
                const closest = (imageEl as any)?.closest?.("[data-node-id]");
                if (closest) blockIDs = extractBlockIDs([closest]);
            }
            if (blockIDs.length === 0) return;
            const menu = resolveEventMenu(detail);
            if (!menu) return;

            const imageTargetEl = (imageEl || findActiveProtyleBlockElement(blockIDs[0], protyle?.wysiwyg?.element)) as HTMLElement | null;
            if (isBlockElementReadOnly(imageTargetEl)) return;
            if (isEncryptedSelection([imageEl, imageTargetEl])) {
                addEncryptedBlockedItem(menu);
                return;
            }

            const isAlreadyDocReview = Boolean(imageTargetEl?.getAttribute("custom-lv-note-review") === "true");
            const isExcludedSource = isBlockFlashcardExcluded(imageTargetEl);
            const isAlreadyCard = !isExcludedSource && (
                resolveCardSourceSync({ element: imageTargetEl }).isCard
                || Boolean(plugin.v2SourceIndex?.hasBlock?.(blockIDs[0]))
            );
            const menuAnchor = (id: string): HTMLElement => {
                const floating = findFloatingPillAnchor(id);
                if (floating) return floating;
                return resolveCompactBlockAnchor(id, imageTargetEl, true) || imageTargetEl || document.body;
            };

            const items = computeBlockMenuItems({
                blockIDs,
                modules: plugin.settings?.modules ?? {},
                i18n: plugin.i18n,
                // 图片右键没有文本选区：不产出「用选中文本制卡」，也没有可挖空的 range。
                selectionText: "",
                isAlreadyDocReview,
                isAlreadyCard,
                actions: {
                    addToDeck: (ids) => plugin.openDeckPicker(ids),
                    openBlockActionCenter: (ids) => {
                        const targetId = ids[0];
                        void plugin.openBlockActionCenter(targetId, menuAnchor(targetId));
                    },
                    morphBlockType: (id) => {
                        openBlockTypeMorphPicker(id, menuAnchor(id), async (targetType) => {
                            await morphBlockTypeTo(id, targetType);
                        });
                    },
                    makeFromSelection: (id, text) => { void plugin.openQuickCardFromSelection(id, text); },
                    setCardQuestion: (id) => { setTimeout(() => { void plugin.openCardQuestionDialog(id); }, 60); },
                    addDocReview: (id) => void addDocToReview(id),
                    removeDocReview: (id) => void removeDocFromReview(id),
                    addToInbox: (ids) => { void plugin.addInboxItems(ids); },
                    makeCloze: (id, batchIDs) => { void plugin.makeClozeCard(id, undefined, "", batchIDs); },
                    // WO-07：遮挡制卡不再走旧 modal 树，统一用锚定 DeckTreePicker（390 走底部 sheet）；
                    // skipAdd 语义由 openOcclusionDeckFlow 保证——只选卡组，卡在遮挡编辑器保存时入组。
                    makeOcclusion: (id) => { void openOcclusionDeckFlow(plugin, id); },
                    makeSuperblockCard: (id, batchIDs) => { void plugin.makeSuperblockCard(id, batchIDs); },
                    mergeAttrQaCard: (id, batchIDs) => { setTimeout(() => { void plugin.mergeAttrQaCard(id, batchIDs); }, 60); },
                    removeFromDeck: (ids) => plugin.removeCardsFromDeck(ids),
                },
            });

            // 图片菜单没有宿主「插件」二级，直接挂两组合并子菜单（与右键/块图标内容一致）。
            addBlockMenuItems(menu, items, {
                flashcards: plugin.i18n.menuSubmenuFlashcards ?? "小驴闪卡",
                blockAssistant: plugin.i18n.menuSubmenuAssistant ?? "小驴块助手",
            });
        } catch {}
    };

    return {
        onDocTreeMenu,
        onBlockIcon,
        onMenuContent,
        onMenuImage,
        addDocToReview,
        removeDocFromReview,
    };
}
