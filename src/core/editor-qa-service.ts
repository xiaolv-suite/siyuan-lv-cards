/**
 * 小驴闪卡 · 免侵入属性问答卡 Protyle 编辑器服务（Editor QA Service）
 *
 * 核心设计原则：
 * 1. 零正文侵入：问题写入思源块属性（custom-riff-title），正文原样保持笔记纯净；
 * 2. 编辑器无感渲染：通过 CSS ::after 呈现 @@「问题内容」，聚焦编辑时自动隐退；
 * 3. 原生属性栏快捷入口：在闪卡块的 .protyle-attr 注入轻量 ✍️ 按钮，一键调起修改；
 * 4. 极致性能与防抖守卫：利用 dataset 状态缓存与 MutationObserver 自致突变过滤，规避重复渲染与布局抖动；
 * 5. 100% 互通：兼容闪卡工具箱（sy-flashcard-toolbox-plugin）的 custom-riff-title 属性与 flashcard-title-edit 事件。
 */

import { inferBlockKindFromElement, isBlockElementReadOnly, BLOCK_KIND_LABELS, WRITE_BLOCK_ACTION_IDS, type SiYuanBlockKind } from "./block-actions";
import { openBlockTypeMorphPicker, morphBlockTypeTo, lvBlockAssistant, isReadOnlySafeBlockAction, isBlockOrProtyleReadOnly } from "../libs/lv-notice-kit";

function resolveDoubleClickActionId(): string {
    try {
        const g = typeof window !== "undefined" ? (window as any).LvBlockAssistant : null;
        if (g && typeof g.getDoubleClickActionId === "function") {
            const val = String(g.getDoubleClickActionId() || "").trim();
            if (val) return val;
        }
    } catch { /* ignore */ }
    try {
        if (typeof lvBlockAssistant?.getDoubleClickActionId === "function") {
            const val = String(lvBlockAssistant.getDoubleClickActionId() || "").trim();
            if (val) return val;
        }
    } catch { /* ignore */ }
    return "morph-block-type";
}

const PLUGIN_REVIEW_OR_PREVIEW_SELECTOR = ".lv-review, .lv-cards-root, .lv-card-content, .lv-peek-body, .lv-detail-preview, .lv-cards-dialog, .lv-bam";

export function isInsidePluginReviewOrPreview(el: Element | null | undefined): boolean {
    if (!el || typeof el.closest !== "function") return false;
    return Boolean(el.closest(PLUGIN_REVIEW_OR_PREVIEW_SELECTOR));
}

export function isValidEditorBlock(el: Element | null | undefined): el is HTMLElement {
    if (!(el instanceof HTMLElement)) return false;
    if (!el.closest(".protyle-wysiwyg")) return false;
    if (el.classList.contains("protyle-wysiwyg") || el.classList.contains("protyle-title") || el.getAttribute("data-type") === "NodeDocument") {
        return false;
    }
    return !isInsidePluginReviewOrPreview(el);
}

export interface PinnedQuickActionItem {
    id: string;
    glyph: string;
    label: string;
    badgeText?: string;
}

export interface EditorQaServiceOptions {
    onEditQuestion: (blockID: string) => void;
    /**
     * 块操作中心展开回调（可选）。
     * 传入则胶囊尾部渲染 ▾ 展开区；未传入时保持纯编辑按钮形态（向后兼容）。
     */
    onOpenBlockActions?: (blockID: string, anchor: HTMLElement) => void;
    /**
     * 资源智能预热回调（可选）。
     * 鼠标首次掠过编辑器块时在浏览器 idle 空闲时刻执行预热，达成后续点击 0ms 秒开。
     */
    onPrefetch?: () => void;
    /** 读取当前置顶常驻快捷动作 (最多 3 个展示在胶囊内) */
    getPinnedActions?: () => PinnedQuickActionItem[];
    /** 执行置顶快捷动作回调 */
    onRunAction?: (actionId: string, blockID: string, anchor?: HTMLElement) => void | Promise<void>;
    /**
     * 针对编辑器中心容器的监听挂载点（可选）。
     * 轨道 A 启动优化：将 MutationObserver 范围限定到编辑器中心容器（.layout__center），
     * 避免全全局 document.body 监听引发的 CPU 抖动；并在 onunload / dispose 时彻底断开。
     */
    targetContainer?: HTMLElement | null;
    /** 块助手总开关判定（关闭态绝不注入胶囊或呼出菜单） */
    isEnabled?: () => boolean;
    /** 停用时同步收起已打开菜单的回调 */
    onDisableCleanup?: () => void;
}

export interface EditorQaServiceInstance {
    scan: (root?: HTMLElement | Document) => void;
    dispose: () => void;
}

let activeSelectedBlock: HTMLElement | null = null;

/**
 * 移动端当前选中的活跃块（单例跟踪，确保屏幕仅留唯一的块助手）
 */
export function setActiveSelectedBlock(block: HTMLElement | null): void {
    if (activeSelectedBlock === block) return;
    if (activeSelectedBlock && activeSelectedBlock.isConnected) {
        activeSelectedBlock.removeAttribute("data-lv-selected");
    }
    activeSelectedBlock = block;
    if (activeSelectedBlock && activeSelectedBlock.isConnected) {
        activeSelectedBlock.setAttribute("data-lv-selected", "true");
    }
}

export function getActiveSelectedBlock(): HTMLElement | null {
    return activeSelectedBlock;
}

/**
 * 快速检查块是否已被有效装饰（O(1) 末子节点直接探查，避免慢速深度 querySelector）
 */
export function isCardEditorBlock(blockEl: HTMLElement): boolean {
    const title = (blockEl.getAttribute("custom-riff-title") || blockEl.getAttribute("custom-lv-question") || "").trim();
    return blockEl.hasAttribute("custom-riff-decks")
        || Boolean(title)
        || blockEl.hasAttribute("custom-lv-answer")
        || blockEl.hasAttribute("custom-card-answer")
        || blockEl.hasAttribute("custom-riff-answer")
        || blockEl.hasAttribute("custom-lv-attr-subtype");
}

/**
 * 快速检查块是否已被有效装饰（O(1) 末子节点直接探查，避免慢速深度 querySelector）
 */
export function isBlockDecorated(blockEl: HTMLElement): boolean {
    const lastChild = blockEl.lastElementChild;
    if (lastChild && lastChild.classList.contains("protyle-attr")) {
        const pill = (lastChild as any).__lvPill;
        if (pill && pill.isConnected) return true;
        return Boolean(lastChild.querySelector(".lv-card-badge-pill"));
    }
    return Boolean(blockEl.querySelector(":scope > .protyle-attr .lv-card-badge-pill"));
}

/**
 * 在块元素上装饰属性问答标题及快捷修改按钮
 * 内置缓存防抖：若题面与绑定状态未变，则直接跳过，零额外 DOM 操作
 * @returns true 表示已完成装饰（可打已装饰标记）；false 表示块尚未渲染出 .protyle-attr，需后续重试
 */
export function decorateEditorBlock(
    blockEl: HTMLElement,
    onEditQuestion: (blockID: string) => void,
    onOpenBlockActions?: (blockID: string, anchor: HTMLElement) => void,
    getPinnedActions?: () => PinnedQuickActionItem[],
    onRunAction?: (actionId: string, blockID: string, anchor?: HTMLElement) => void | Promise<void>,
): boolean {
    if (isInsidePluginReviewOrPreview(blockEl)) return false;
    const blockID = blockEl.getAttribute("data-node-id");
    if (!blockID) return false;

    // 1. 处理自定义问题标题展示（data-custom-title）
    const title = (blockEl.getAttribute("custom-riff-title") || blockEl.getAttribute("custom-lv-question") || "").trim();
    // 性能优化：优先检查首个子元素，99% 的思源块首子节点即为 contenteditable
    const firstChild = blockEl.firstElementChild as HTMLElement | null;
    const contentEl = (firstChild && firstChild.getAttribute("contenteditable") === "true")
        ? firstChild
        : (blockEl.querySelector('div[contenteditable="true"]') as HTMLElement | null) || blockEl;

    if (title) {
        if (contentEl.getAttribute("data-custom-title") !== title) {
            contentEl.setAttribute("data-custom-title", title);
        }
    } else {
        if (contentEl.hasAttribute("data-custom-title")) {
            contentEl.removeAttribute("data-custom-title");
        }
        // 清理可能遗留在块容器上的旧属性
        if (blockEl !== contentEl && blockEl.hasAttribute("data-custom-title")) {
            blockEl.removeAttribute("data-custom-title");
        }
    }

    // 2. 在 .protyle-attr 注入一体化交互胶囊按钮
    // 闪卡块：显示【✦ 闪卡 #N ✏️】，彻底合并旧的静态 ::before 序号与独立编辑按钮，杜绝与原生日期等信息的重叠冲突；
    // 普通块：hover 时显示精致微光【✦ 设为问答卡】，一键直接调起属性问答设置，彻底解决普通块找不到入口的问题！
    const isCard = blockEl.hasAttribute("custom-riff-decks")
        || Boolean(title)
        || blockEl.hasAttribute("custom-lv-answer")
        || blockEl.hasAttribute("custom-card-answer")
        || blockEl.hasAttribute("custom-riff-answer")
        || blockEl.hasAttribute("custom-lv-attr-subtype");

    const blockKind = inferBlockKindFromElement(blockEl);
    const kindMeta = BLOCK_KIND_LABELS[blockKind] || BLOCK_KIND_LABELS.paragraph;

    // 性能优化：思源中 .protyle-attr 恒为块容器的末尾子节点，O(1) 提取消除全局属性扫描
    const lastChild = blockEl.lastElementChild as HTMLElement | null;
    const lastAttr = (lastChild && lastChild.classList.contains("protyle-attr"))
        ? lastChild
        : (blockEl.querySelector(":scope > .protyle-attr") as HTMLElement | null);
    // 属性栏尚未渲染时返回 false：调用方据此不打「已装饰」标记，下次悬浮/扫描可重试，
    // 否则普通块会在懒加载首次悬浮时被永久标记为已装饰而永不出现入口（2026-11-16 实机回归根因）。
    if (!lastAttr) return false;

    // 仅在存在多个子元素时清理历史遗留独立类名按钮，消除每次无谓遍历
    if (lastAttr.childElementCount > 1) {
        const oldBtn = lastAttr.querySelector(".lv-cards-attr-edit-btn:not(.lv-card-badge-pill)") as HTMLElement | null;
        if (oldBtn) oldBtn.remove();
    }

    const cachedPill = (lastAttr as any).__lvPill as HTMLButtonElement | null;
    const existingPill = (cachedPill && cachedPill.isConnected && cachedPill.parentElement === lastAttr)
        ? cachedPill
        : (lastAttr.querySelector(".lv-card-badge-pill") as HTMLButtonElement | null);
    if (existingPill) {
        (lastAttr as any).__lvPill = existingPill;
        lastAttr.querySelectorAll(".lv-card-badge-pill").forEach((pill) => {
            if (pill !== existingPill) pill.remove();
        });
    }

    const tooltipText = isCard
        ? (title ? `✦ 闪卡「${title.slice(0, 16)}${title.length > 16 ? '…' : ''}」· 块助手：单击展开操作中心 (双击快捷转换块类型 · Alt+Q 编辑问答)` : "✦ 闪卡 · 块助手：单击展开操作中心 (双击快捷转换块类型 · Alt+Q 编辑问答)")
        : `✦ ${kindMeta.actionLead} · 块助手：单击展开操作中心 (双击快捷转换块类型 · Alt+Q 问答工作台)`;

    if (!existingPill) {
        const btn = document.createElement("button");
        btn.type = "button";
        // 注意：严禁复用旧类名 lv-cards-attr-edit-btn——index.scss 为隐藏历史独立按钮写了
        // `display:none !important`，复用会让胶囊连同序号一起被永久隐藏（2026-11-16 实机回归根因）。
        // 纯净采用思源原生 b3-tooltips 配合 aria-label，严禁挂载原生 title 属性避免双重 Tooltip 闪烁遮挡。
        btn.className = `b3-tooltips b3-tooltips__w lv-card-badge-pill ${isCard ? 'lv-card-badge-pill--card' : 'lv-card-badge-pill--ordinary'}`;
        btn.setAttribute("aria-label", tooltipText);
        btn.setAttribute("data-block-id", blockID);
        btn.setAttribute("data-block-kind", blockKind);
        // 供旧样式/外部工具箱识别（不参与隐藏规则命中）
        btn.setAttribute("data-lv-card-attr-btn", "1");

        const wantsMore = Boolean(onOpenBlockActions);
        const pinnedActions = getPinnedActions ? getPinnedActions() : [];
        renderPillContent(btn, isCard, wantsMore, blockKind, pinnedActions, onRunAction, blockID);
        (btn as any).__lvHasMore = wantsMore;
        (btn as any).__lvPinnedCount = pinnedActions.length;
        // 展开区在 click 时读取该引用（而非闭包捕获），保证回调更新后立即生效
        (btn as any).__lvOpenBlockActions = onOpenBlockActions;
        (btn as any).__lvRunAction = onRunAction;
        (lastAttr as any).__lvPill = btn;

        let lastTriggerTime = 0;
        let touchTriggered = false;
        const triggerAction = (e: Event) => {
            e.preventDefault();
            e.stopPropagation();
            const now = Date.now();
            if (now - lastTriggerTime < 320) return;
            lastTriggerTime = now;
            try {
                if (typeof navigator !== "undefined" && typeof navigator.vibrate === "function") {
                    navigator.vibrate(10);
                }
            } catch { /* ignore */ }

            const currentBlockID = btn.getAttribute("data-block-id") || blockID;
            const handler = (btn as any).__lvOpenBlockActions as ((id: string, anchor: HTMLElement) => void) | undefined;
            if (handler) {
                // 用户现代直觉：点击块助手直接展开下拉菜单
                handler(currentBlockID, btn);
            } else {
                // 降级回退：无菜单回调时直接打开问答弹窗
                setTimeout(() => {
                    const editHandler = (btn as any).__lvEditQuestion as ((id: string) => void) | undefined;
                    (editHandler || onEditQuestion)(currentBlockID);
                }, 60);
            }
        };

        (btn as any).__lvEditQuestion = onEditQuestion;

        btn.addEventListener("click", (e) => {
            if (touchTriggered) {
                e.preventDefault();
                e.stopPropagation();
                return;
            }
            triggerAction(e);
        });
        btn.addEventListener("mousedown", (e) => {
            e.stopPropagation();
            // 真实鼠标按下的默认行为会清除文档文本选区，导致「挖空并制卡」在
            // click 装配快照时永远读不到选区（2026-11-17 实机走查根因）。
            // 仅在存在有效选区时阻止默认，保持选区存活到菜单打开。
            const sel = document.getSelection();
            if (sel && sel.rangeCount > 0 && sel.toString().trim().length > 0) {
                e.preventDefault();
            }
        });
        btn.addEventListener("touchend", (e) => {
            touchTriggered = true;
            setTimeout(() => { touchTriggered = false; }, 450);
            triggerAction(e);
        }, { passive: false });

        // 双击胶囊：尊重共享 LvBlockAssistant.getDoubleClickActionId()（默认 morph-block-type，支持 "none" 关闭，只读态过只读守卫）
        btn.addEventListener("dblclick", (e) => {
            e.preventDefault();
            e.stopPropagation();
            const dblActionId = resolveDoubleClickActionId();
            if (!dblActionId || dblActionId === "none") return;
            const currentBlockID = btn.getAttribute("data-block-id") || blockID;
            const isReadOnly = isBlockElementReadOnly(blockEl) || isBlockOrProtyleReadOnly(currentBlockID, blockEl);
            if (isReadOnly && (!isReadOnlySafeBlockAction(dblActionId) || WRITE_BLOCK_ACTION_IDS.has(dblActionId))) {
                return;
            }
            const runner = (btn as any).__lvRunAction || onRunAction;
            if (runner) {
                void runner(dblActionId, currentBlockID, btn);
            } else if (dblActionId === "morph-block-type") {
                openBlockTypeMorphPicker(currentBlockID, btn, async (targetType) => {
                    await morphBlockTypeTo(currentBlockID, targetType);
                });
            } else if (dblActionId === "edit-card-qa") {
                const editHandler = (btn as any).__lvEditQuestion as ((id: string) => void) | undefined;
                (editHandler || onEditQuestion)(currentBlockID);
            } else {
                void lvBlockAssistant.executeDoubleClickAction(currentBlockID, null);
            }
        });

        // 右键胶囊 = 展开块操作中心
        btn.addEventListener("contextmenu", (e) => {
            const handler = (btn as any).__lvOpenBlockActions as ((id: string, anchor: HTMLElement) => void) | undefined;
            if (!handler) return;
            e.preventDefault();
            e.stopPropagation();
            handler(btn.getAttribute("data-block-id") || blockID, btn);
        });

        lastAttr.appendChild(btn);
        lastAttr.classList.add("lv-attr-has-pill");
        lastAttr.classList.toggle("lv-attr-has-ordinary-pill", !isCard);
    } else {
        existingPill.setAttribute("data-block-id", blockID);
        existingPill.setAttribute("aria-label", tooltipText);
        existingPill.removeAttribute("title");
        const wasCard = existingPill.classList.contains("lv-card-badge-pill--card");
        const prevKind = existingPill.getAttribute("data-block-kind");
        // ▾ 展开区是否存在需与回调可用性保持一致（首次渲染时回调可能尚未就绪）
        const wantsMore = Boolean(onOpenBlockActions);
        const hasMore = Boolean((existingPill as any).__lvHasMore ?? existingPill.querySelector(".lv-card-badge-pill__more"));
        const pinnedActions = getPinnedActions ? getPinnedActions() : [];
        const pinnedKey = pinnedActions.map(a => a.id).join(",");
        const prevPinnedKey = (existingPill as any).__lvPinnedKey;
        if (wasCard !== isCard || wantsMore !== hasMore || prevKind !== blockKind || prevPinnedKey !== pinnedKey) {
            // 同样不得复用旧类名 lv-cards-attr-edit-btn（会被 display:none !important 隐藏）
            existingPill.className = `b3-tooltips b3-tooltips__w lv-card-badge-pill ${isCard ? 'lv-card-badge-pill--card' : 'lv-card-badge-pill--ordinary'}`;
            existingPill.setAttribute("data-lv-card-attr-btn", "1");
            existingPill.setAttribute("data-block-kind", blockKind);
            renderPillContent(existingPill, isCard, wantsMore, blockKind, pinnedActions, onRunAction, blockID);
            (existingPill as any).__lvHasMore = wantsMore;
            (existingPill as any).__lvPinnedCount = pinnedActions.length;
            (existingPill as any).__lvPinnedKey = pinnedKey;
        }
        lastAttr.classList.add("lv-attr-has-pill");
        lastAttr.classList.toggle("lv-attr-has-ordinary-pill", !isCard);
        (existingPill as any).__lvEditQuestion = onEditQuestion;
        (existingPill as any).__lvOpenBlockActions = onOpenBlockActions;
        (existingPill as any).__lvRunAction = onRunAction;
    }
    return true;
}

/**
 * 渲染胶囊内部结构。
 *
 * 现代一体化 Capsule 设计：整颗胶囊整体可点，直接呼出下拉菜单。
 * 形态 A（无 ▾）：纯编辑按钮，向后兼容。
 * 形态 B（有 ▾）：主体（图标 + 自适应块文案/卡片序号）+ 快捷槽 + ▾ 指示标，
 *   整颗胶囊单击 = 展开块操作中心下拉菜单；双击 / Alt+Q = 直达问答工作台；快捷微图标 = 0ms 零菜单直达。
 */
function renderPillContent(
    pill: HTMLElement,
    isCard: boolean,
    withMore: boolean,
    blockKind: SiYuanBlockKind = "paragraph",
    pinnedActions?: PinnedQuickActionItem[],
    onRunAction?: (actionId: string, blockID: string, anchor?: HTMLElement) => void | Promise<void>,
    blockID?: string,
): void {
    pill.innerHTML = "";
    const kindMeta = BLOCK_KIND_LABELS[blockKind] || BLOCK_KIND_LABELS.paragraph;

    // 用 DOM API 构建：语义字形（如代码块的 </>）含 HTML 敏感字符，
    // innerHTML 注入会被解析器当作结束标签丢弃（2026-11-17 走查实机根因）。
    const icon = document.createElement("span");
    icon.className = "lv-card-badge-pill__icon";
    icon.setAttribute("aria-hidden", "true");
    icon.textContent = isCard ? "✦" : kindMeta.glyph;
    pill.appendChild(icon);

    if (isCard) {
        const seq = document.createElement("span");
        seq.className = "lv-card-badge-pill__seq";
        pill.appendChild(seq);
        const action = document.createElement("span");
        action.className = "lv-card-badge-pill__action";
        action.innerHTML = `<svg class="lv-icon" viewBox="0 0 24 24"><use xlink:href="#iconEdit"></use></svg>`;
        pill.appendChild(action);
    } else {
        const text = document.createElement("span");
        text.className = "lv-card-badge-pill__text";
        text.textContent = kindMeta.actionLead;
        pill.appendChild(text);
    }

    // 常驻快捷动作槽 (Pinned Quick Slots)：桌面端自适应呈现多达 5 个，移动端容纳 3 个
    if (pinnedActions && pinnedActions.length > 0 && onRunAction && blockID) {
        const quickSlot = document.createElement("span");
        quickSlot.className = "lv-card-badge-pill__quick-slot";
        const isMobileScreen = typeof window !== "undefined" && window.innerWidth <= 640;
        const maxSlots = isMobileScreen ? 3 : 5;
        pinnedActions.slice(0, maxSlots).forEach((act) => {
            const qBtn = document.createElement("span");
            qBtn.className = "b3-tooltips b3-tooltips__s lv-card-badge-pill__quick-btn";
            qBtn.setAttribute("role", "button");
            qBtn.setAttribute("tabindex", "0");
            qBtn.setAttribute("data-action-id", act.id);
            const tip = `${act.label}${act.badgeText ? ` (${act.badgeText})` : ""}`;
            qBtn.setAttribute("aria-label", tip);
            qBtn.textContent = act.glyph;
            const runWithVisualFeedback = async () => {
                try {
                    if (typeof navigator !== "undefined" && typeof navigator.vibrate === "function") {
                        navigator.vibrate(12);
                    }
                } catch { /* ignore */ }
                const currentBlockID = pill.getAttribute("data-block-id") || blockID;
                const runner = (pill as any).__lvRunAction || onRunAction;
                const originalGlyph = qBtn.textContent;
                try {
                    await runner(act.id, currentBlockID, qBtn);
                    if (act.id.startsWith("copy-") || act.id.includes("copy")) {
                        qBtn.textContent = "✓";
                        qBtn.style.color = "#10b981";
                        setTimeout(() => {
                            if (qBtn.isConnected) {
                                qBtn.textContent = originalGlyph;
                                qBtn.style.color = "";
                            }
                        }, 500);
                    }
                } catch { /* ignore */ }
            };

            qBtn.addEventListener("click", (e) => {
                e.preventDefault();
                e.stopPropagation();
                void runWithVisualFeedback();
            });
            qBtn.addEventListener("touchend", (e) => {
                e.preventDefault();
                e.stopPropagation();
                void runWithVisualFeedback();
            }, { passive: false });
            qBtn.addEventListener("mousedown", (e) => {
                e.stopPropagation();
            });
            qBtn.addEventListener("dblclick", (e) => {
                e.preventDefault();
                e.stopPropagation();
            });
            qBtn.addEventListener("contextmenu", (e) => {
                e.preventDefault();
                e.stopPropagation();
            });
            quickSlot.appendChild(qBtn);
        });
        pill.appendChild(quickSlot);
    }

    if (!withMore) return;

    // 现代一体化胶囊：整颗胶囊一体化可点，末端附带精致的 ▾ 展开标记
    const divider = document.createElement("span");
    divider.className = "lv-card-badge-pill__divider";
    divider.setAttribute("aria-hidden", "true");
    const more = document.createElement("span");
    more.className = "b3-tooltips b3-tooltips__s lv-card-badge-pill__more";
    more.setAttribute("role", "button");
    more.setAttribute("tabindex", "0");
    more.setAttribute("aria-label", "展开块操作中心");
    more.textContent = "▾";
    pill.appendChild(divider);
    pill.appendChild(more);
}

const SELECTION_DEBOUNCE_MS = 120;
const TYPING_QUIET_MS = 300;
const INLINE_TYPING_TAGS = new Set([
    "WBR", "BR", "SPAN", "B", "I", "STRONG", "EM", "U", "S",
    "CODE", "MARK", "A", "SUB", "SUP", "FONT", "SMALL",
]);

function hasCardOrBlockMarker(el: Element): boolean {
    return el.hasAttribute("data-node-id")
        || el.hasAttribute("custom-riff-decks")
        || el.hasAttribute("custom-riff-title")
        || el.hasAttribute("custom-lv-question")
        || el.hasAttribute("custom-lv-answer")
        || el.hasAttribute("custom-card-answer")
        || el.hasAttribute("custom-riff-answer")
        || el.hasAttribute("custom-lv-attr-subtype");
}

/**
 * 启动编辑器属性问答卡实时监听与装饰服务
 */
export function startEditorQaService(options: EditorQaServiceOptions): EditorQaServiceInstance {
    let disposed = false;
    let scanTimer: any = null;
    let scanTimerType: "raf" | "timeout" | null = null;
    let selectionDebounceTimer: ReturnType<typeof setTimeout> | null = null;
    let lastSelectionBlock: HTMLElement | null = null;
    let typingUntil = 0;
    let cachedPinnedActions: PinnedQuickActionItem[] | null = null;
    let activeOrdinaryBlock: HTMLElement | null = null;
    let activeOrdinaryPill: HTMLButtonElement | null = null;
    const pendingRoots = new Set<HTMLElement>();
    const pendingBlocks = new Set<HTMLElement>();
    let fullScanQueued = false;

    const cancelScanTimer = () => {
        if (!scanTimer) return;
        if (scanTimerType === "raf" && typeof window !== "undefined" && typeof window.cancelAnimationFrame === "function") {
            window.cancelAnimationFrame(scanTimer);
        } else {
            clearTimeout(scanTimer);
        }
        scanTimer = null;
        scanTimerType = null;
    };

    const clearSelectionDebounce = () => {
        if (selectionDebounceTimer) {
            clearTimeout(selectionDebounceTimer);
            selectionDebounceTimer = null;
        }
    };

    const markTypingActivity = (target: EventTarget | null) => {
        const el = target instanceof Element ? target : null;
        if (el?.closest?.(".protyle-wysiwyg")) {
            typingUntil = Date.now() + TYPING_QUIET_MS;
        }
    };

    const checkEnabled = (): boolean => {
        if (disposed) return false;
        if (options.isEnabled) {
            try {
                return Boolean(options.isEnabled());
            } catch {
                return true;
            }
        }
        return true;
    };

    const getCachedPinnedActions = (): PinnedQuickActionItem[] => {
        if (cachedPinnedActions !== null) return cachedPinnedActions;
        cachedPinnedActions = options.getPinnedActions ? options.getPinnedActions() : [];
        return cachedPinnedActions;
    };

    const unmountOrdinaryPill = (force = false) => {
        if (!activeOrdinaryBlock && !activeOrdinaryPill) return;
        if (!force && activeOrdinaryBlock?.hasAttribute("data-lv-bam-active")) {
            return;
        }
        if (activeOrdinaryPill) {
            const parentAttr = activeOrdinaryPill.parentElement;
            if (parentAttr && (parentAttr as any).__lvPill === activeOrdinaryPill) {
                (parentAttr as any).__lvPill = null;
            }
            activeOrdinaryPill.remove();
            if (parentAttr) {
                parentAttr.classList.remove("lv-attr-has-ordinary-pill");
                if (!parentAttr.querySelector(".lv-card-badge-pill")) {
                    parentAttr.classList.remove("lv-attr-has-pill");
                }
            }
        }
        if (activeOrdinaryBlock && !isCardEditorBlock(activeOrdinaryBlock)) {
            activeOrdinaryBlock.removeAttribute("data-lv-decorated");
        }
        activeOrdinaryBlock = null;
    };

    const decorateOrMountBlock = (blockEl: HTMLElement): boolean => {
        if (!checkEnabled() || !isValidEditorBlock(blockEl)) return false;
        if (isCardEditorBlock(blockEl)) {
            if (activeOrdinaryBlock === blockEl) {
                activeOrdinaryBlock = null;
                activeOrdinaryPill = null;
            }
            if (decorateEditorBlock(blockEl, options.onEditQuestion, options.onOpenBlockActions, getCachedPinnedActions, options.onRunAction)) {
                blockEl.setAttribute("data-lv-decorated", "true");
                return true;
            }
            return false;
        }

        // 普通块：单例复用胶囊，离开即卸载，避免 500 块文档永久堆积 DOM 节点与监听器
        if (activeOrdinaryBlock === blockEl && activeOrdinaryPill?.isConnected && !activeOrdinaryPill.classList.contains("lv-card-badge-pill--card")) {
            return true;
        }
        unmountOrdinaryPill(true);

        const lastChild = blockEl.lastElementChild as HTMLElement | null;
        const lastAttr = (lastChild && lastChild.classList.contains("protyle-attr"))
            ? lastChild
            : (blockEl.querySelector(":scope > .protyle-attr") as HTMLElement | null);
        if (!lastAttr) return false;

        // 卡块退化为普通块时，先移除残留的旧 .lv-card-badge-pill--card，杜绝双胶囊僵尸
        lastAttr.querySelectorAll(".lv-card-badge-pill").forEach((stale) => {
            if (stale !== activeOrdinaryPill || stale.classList.contains("lv-card-badge-pill--card")) {
                if ((lastAttr as any).__lvPill === stale) {
                    (lastAttr as any).__lvPill = null;
                }
                stale.remove();
            }
        });

        if (activeOrdinaryPill) {
            lastAttr.appendChild(activeOrdinaryPill);
            (lastAttr as any).__lvPill = activeOrdinaryPill;
        }
        const ok = decorateEditorBlock(blockEl, options.onEditQuestion, options.onOpenBlockActions, getCachedPinnedActions, options.onRunAction);
        if (!ok) {
            if (activeOrdinaryPill && activeOrdinaryPill.parentElement === lastAttr) {
                activeOrdinaryPill.remove();
                (lastAttr as any).__lvPill = null;
            }
            lastAttr.classList.remove("lv-attr-has-ordinary-pill");
            if (!lastAttr.querySelector(".lv-card-badge-pill")) {
                lastAttr.classList.remove("lv-attr-has-pill");
            }
            return false;
        }
        const mounted = (lastAttr as any).__lvPill as HTMLButtonElement | null
            ?? (lastAttr.querySelector(".lv-card-badge-pill") as HTMLButtonElement | null);
        if (mounted) {
            activeOrdinaryPill = mounted;
            activeOrdinaryBlock = blockEl;
            blockEl.setAttribute("data-lv-decorated", "true");
        }
        return true;
    };

    const cleanupBlockAssistantDom = () => {
        cancelScanTimer();
        clearSelectionDebounce();
        lastSelectionBlock = null;
        typingUntil = 0;
        pendingRoots.clear();
        pendingBlocks.clear();
        fullScanQueued = false;
        lastHoveredBlock = null;
        touchTargetBlock = null;
        unmountOrdinaryPill(true);
        activeOrdinaryPill = null;
        setActiveSelectedBlock(null);
        options.onDisableCleanup?.();
        if (typeof document !== "undefined") {
            document.querySelectorAll(".lv-card-badge-pill, .lv-cards-attr-edit-btn").forEach((el) => el.remove());
            document.querySelectorAll(".lv-attr-has-pill, .lv-attr-has-ordinary-pill, .lv-block-bam-open").forEach((el) => {
                el.classList.remove("lv-attr-has-pill", "lv-attr-has-ordinary-pill", "lv-block-bam-open");
            });
            document.querySelectorAll("[data-lv-decorated]").forEach((el) => el.removeAttribute("data-lv-decorated"));
            document.querySelectorAll("[data-lv-selected]").forEach((el) => el.removeAttribute("data-lv-selected"));
            document.querySelectorAll("[data-lv-bam-active]").forEach((el) => el.removeAttribute("data-lv-bam-active"));
        }
    };

    const selector = [
        ".protyle-wysiwyg [custom-riff-decks]",
        ".protyle-wysiwyg [custom-riff-title]",
        ".protyle-wysiwyg [custom-lv-question]",
        ".protyle-wysiwyg [custom-lv-answer]",
        ".protyle-wysiwyg [custom-card-answer]",
        ".protyle-wysiwyg [custom-riff-answer]",
        ".protyle-wysiwyg [custom-lv-attr-subtype]",
    ].join(", ");

    const scan = (root: HTMLElement | Document = document) => {
        if (disposed) return;
        if (!checkEnabled()) {
            cleanupBlockAssistantDom();
            return;
        }
        if (root instanceof HTMLElement && isInsidePluginReviewOrPreview(root)) {
            return;
        }
        if (root instanceof HTMLElement && isCardEditorBlock(root) && isValidEditorBlock(root) && root.hasAttribute("data-node-id")) {
            decorateOrMountBlock(root);
        }
        const blocks = root.querySelectorAll?.(selector) ?? [];
        blocks.forEach((el) => {
            if (el instanceof HTMLElement && isValidEditorBlock(el)) {
                decorateOrMountBlock(el);
            }
        });
    };

    const flushIncrementalScan = () => {
        scanTimer = null;
        scanTimerType = null;
        if (disposed) return;
        if (!checkEnabled()) {
            cleanupBlockAssistantDom();
            return;
        }
        if (fullScanQueued) {
            fullScanQueued = false;
            pendingRoots.clear();
            pendingBlocks.clear();
            scan(document);
            return;
        }
        const blocks = Array.from(pendingBlocks);
        const roots = Array.from(pendingRoots);
        pendingBlocks.clear();
        pendingRoots.clear();
        for (const el of blocks) {
            if (el.isConnected) decorateOrMountBlock(el);
        }
        for (const root of roots) {
            if (root.isConnected) scan(root);
        }
    };

    const scheduleScan = (full = false) => {
        if (disposed || !checkEnabled()) return;
        if (full) fullScanQueued = true;
        if (scanTimer) return;
        // 打字静默窗（300ms）：增量 MO 扫描在连续按键期间合并延后，避免每打一个字触发重排与扫描
        const remainingQuiet = full ? 0 : Math.max(0, typingUntil - Date.now());
        if (remainingQuiet > 0) {
            scanTimerType = "timeout";
            scanTimer = setTimeout(() => {
                scanTimer = null;
                scanTimerType = null;
                if (disposed || !checkEnabled()) return;
                const stillQuiet = Math.max(0, typingUntil - Date.now());
                if (stillQuiet > 0 && !fullScanQueued) {
                    scheduleScan(false);
                    return;
                }
                flushIncrementalScan();
            }, remainingQuiet);
            return;
        }
        // 采用 requestAnimationFrame 或轻微延时合并宏任务，避免快速打字期间阻塞渲染
        if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
            scanTimerType = "raf";
            scanTimer = window.requestAnimationFrame(flushIncrementalScan);
        } else {
            scanTimerType = "timeout";
            scanTimer = setTimeout(flushIncrementalScan, 80);
        }
    };

    // 1. 监听 DOM 树变化与闪卡属性变更（严格排除自身装饰引发的连锁触发，仅增量扫描 addedNodes）
    let observer: MutationObserver | null = null;
    if (typeof MutationObserver !== "undefined" && typeof document !== "undefined") {
        observer = new MutationObserver((mutations) => {
            if (!checkEnabled()) return;
            let hasPending = false;
            for (const m of mutations) {
                if (m.type === "childList") {
                    if (m.addedNodes.length === 0) continue;
                    // O(1) 极速剪枝：纯文本节点、WBR/BR/SPAN 等行内输入碎片直接零开销跳过，避免调用 closest()/querySelector()
                    let anyStructuralCandidate = false;
                    for (let i = 0; i < m.addedNodes.length; i++) {
                        const n = m.addedNodes[i];
                        if (n.nodeType !== 1) continue;
                        const el = n as Element;
                        if (
                            el.classList.contains("lv-card-badge-pill")
                            || el.hasAttribute("data-lv-card-attr-btn")
                            || el.classList.contains("ft-editor-edit-btn")
                        ) {
                            continue;
                        }
                        if (hasCardOrBlockMarker(el) || !INLINE_TYPING_TAGS.has(el.tagName)) {
                            anyStructuralCandidate = true;
                            break;
                        }
                    }
                    if (!anyStructuralCandidate) continue;
                }

                if (m.target instanceof Element && isInsidePluginReviewOrPreview(m.target)) {
                    continue;
                }
                if (m.type === "childList") {
                    const isEditable = m.target instanceof Element && (m.target.getAttribute("contenteditable") === "true" || Boolean(m.target.closest('[contenteditable="true"]')));
                    if (isEditable) {
                        let hasCardCandidate = false;
                        for (let i = 0; i < m.addedNodes.length; i++) {
                            const n = m.addedNodes[i];
                            if (n instanceof Element && hasCardOrBlockMarker(n)) {
                                hasCardCandidate = true;
                                break;
                            }
                        }
                        if (!hasCardCandidate) continue;
                    }
                }

                // 忽略自身按钮注入或属性栏内部操作
                if (m.target instanceof Element) {
                    if (m.target.classList.contains("lv-card-badge-pill") || m.target.closest(".lv-card-badge-pill, [data-lv-card-attr-btn], .ft-editor-edit-btn")) {
                        continue;
                    }
                }
                if (m.type === "childList") {
                    for (let i = 0; i < m.addedNodes.length; i++) {
                        const node = m.addedNodes[i];
                        if (node instanceof HTMLElement) {
                            if (
                                node.classList.contains("lv-card-badge-pill")
                                || node.hasAttribute("data-lv-card-attr-btn")
                                || node.classList.contains("ft-editor-edit-btn")
                                || isInsidePluginReviewOrPreview(node)
                            ) {
                                continue;
                            }
                            const inEditorTree = Boolean(node.closest(".protyle-wysiwyg") || node.querySelector(".protyle-wysiwyg"));
                            if (!inEditorTree) continue;
                            // 仅将包含卡片的新增节点纳入增量扫描，不再全局扫描全文档
                            if (
                                isCardEditorBlock(node)
                                || Boolean(node.querySelector("[custom-riff-decks], [custom-riff-title], [custom-lv-question], [custom-lv-answer], [custom-card-answer], [custom-riff-answer], [custom-lv-attr-subtype]"))
                            ) {
                                pendingRoots.add(node);
                                hasPending = true;
                            }
                        }
                    }
                } else if (m.type === "attributes" && m.target instanceof HTMLElement) {
                    const attr = m.attributeName;
                    if (
                        (attr === "custom-riff-decks" || attr === "custom-riff-title" || attr === "custom-lv-question" || attr === "custom-lv-answer" || attr === "custom-card-answer" || attr === "custom-riff-answer" || attr === "custom-lv-attr-subtype")
                        && isValidEditorBlock(m.target)
                    ) {
                        pendingBlocks.add(m.target);
                        hasPending = true;
                    }
                }
            }
            if (hasPending) {
                scheduleScan(false);
            }
        });

        const center = options.targetContainer
            || (typeof document !== "undefined"
                ? (document.querySelector(".layout__center") || document.querySelector(".protyle-content") || document.querySelector("#layouts") || document.body || document.documentElement)
                : null);

        if (center) {
            try {
                observer.observe(center, {
                    childList: true,
                    subtree: true,
                    attributes: true,
                    attributeFilter: ["custom-riff-decks", "custom-riff-title", "custom-lv-question", "custom-lv-answer", "custom-card-answer", "custom-riff-answer", "custom-lv-attr-subtype"],
                });
            } catch {
                /* ignore */
            }
        }
    }

    // 2. 外部闪卡工具箱事件兼容监听 (flashcard-title-edit) 与 资产库快捷槽配置热更事件
    const onTitleEditEvent = (e: Event) => {
        if (disposed || !checkEnabled()) return;
        const detail = (e as CustomEvent)?.detail;
        const blockId = detail?.blockId || detail?.id;
        if (blockId && typeof blockId === "string") {
            options.onEditQuestion(blockId);
        }
    };
    const onActionConfigChange = () => {
        if (disposed) return;
        cachedPinnedActions = null;
        if (!checkEnabled()) {
            cleanupBlockAssistantDom();
            return;
        }
        if (typeof document !== "undefined") {
            document.querySelectorAll(".lv-card-badge-pill").forEach(pill => {
                (pill as any).__lvPinnedKey = undefined;
                const blockEl = pill.closest?.("[data-node-id]") as HTMLElement | null;
                if (blockEl) {
                    decorateEditorBlock(blockEl, options.onEditQuestion, options.onOpenBlockActions, getCachedPinnedActions, options.onRunAction);
                }
            });
        }
        scheduleScan(true);
    };
    const onEnabledChanged = () => {
        if (disposed) return;
        if (!checkEnabled()) {
            cleanupBlockAssistantDom();
        } else {
            scheduleScan(true);
        }
    };
    const onStorageChanged = (e: StorageEvent) => {
        if (e.key === "lv_block_assistant_enabled_v1") {
            onEnabledChanged();
        }
    };
    if (typeof document !== "undefined") {
        document.addEventListener("flashcard-title-edit", onTitleEditEvent);
    }
    if (typeof window !== "undefined") {
        window.addEventListener("lv-block-action-config-changed", onActionConfigChange);
        window.addEventListener("lv-block-action-store-updated", onActionConfigChange);
        window.addEventListener("lv-block-assistant-enabled-changed", onEnabledChanged);
        window.addEventListener("storage", onStorageChanged);
    }

    // 3. 鼠标悬浮普通块时单例复用胶囊，离开块区域即卸载（零主线程开销与零 DOM 残留）
    let lastHoveredBlock: HTMLElement | null = null;
    let hasPrefetched = false;

    const onWysiwygMouseOver = (e: MouseEvent) => {
        if (disposed) return;
        if (!checkEnabled()) {
            cleanupBlockAssistantDom();
            return;
        }
        const eventTarget = e.target as HTMLElement | null;
        if (eventTarget?.closest?.(".lv-bam") || isInsidePluginReviewOrPreview(eventTarget)) {
            return;
        }
        const rawTarget = eventTarget?.closest?.(".protyle-wysiwyg [data-node-id]") as HTMLElement | null;
        const target = isValidEditorBlock(rawTarget) ? rawTarget : null;
        // 移出块区域：立即卸载普通块单例胶囊
        if (!target) {
            if (lastHoveredBlock !== null) {
                lastHoveredBlock = null;
                unmountOrdinaryPill(false);
            }
            return;
        }
        // 性能护栏：同块内细小鼠标移动 0 耗时即刻跳过，绝不重复遍历 DOM
        if (target === lastHoveredBlock && (isCardEditorBlock(target) ? isBlockDecorated(target) : activeOrdinaryBlock === target && activeOrdinaryPill?.isConnected)) {
            return;
        }
        lastHoveredBlock = target;

        // 排除文档标题（.protyle-title，无 .protyle-attr）
        if (target.classList.contains("protyle-title") || target.querySelector(":scope > .protyle-title__input")) {
            unmountOrdinaryPill(false);
            return;
        }

        // 智能预热：首次掠过编辑器块时，在浏览器 requestIdleCallback 空闲时间静默预热资源
        if (!hasPrefetched && options.onPrefetch) {
            hasPrefetched = true;
            if (typeof window !== "undefined" && "requestIdleCallback" in window) {
                (window as any).requestIdleCallback(() => options.onPrefetch?.(), { timeout: 2000 });
            } else {
                setTimeout(() => options.onPrefetch?.(), 100);
            }
        }

        decorateOrMountBlock(target);
    };
    const onDocumentMouseLeave = () => {
        if (disposed) return;
        lastHoveredBlock = null;
        unmountOrdinaryPill(false);
    };
    const onGlobalKeydown = (e: KeyboardEvent) => {
        if (disposed) return;
        if (e.key === "Escape") {
            lastSelectionBlock = null;
            setActiveSelectedBlock(null);
            unmountOrdinaryPill(false);
            return;
        }
        if (!e.ctrlKey && !e.metaKey && !e.altKey) {
            markTypingActivity(e.target);
        }
    };
    const onEditorInput = (e: Event) => {
        if (disposed) return;
        markTypingActivity(e.target);
    };
    const onGlobalPointerDown = (e: MouseEvent | PointerEvent) => {
        if (disposed) return;
        const el = e.target as HTMLElement | null;
        if (!el?.closest?.(".protyle-wysiwyg [data-node-id], .lv-bam, .b3-dialog, .b3-menu")) {
            lastSelectionBlock = null;
            setActiveSelectedBlock(null);
        }
    };
    if (typeof document !== "undefined") {
        document.addEventListener("mouseover", onWysiwygMouseOver, { passive: true });
        document.addEventListener("mouseleave", onDocumentMouseLeave, { passive: true });
        document.addEventListener("keydown", onGlobalKeydown, { passive: true });
        document.addEventListener("input", onEditorInput, { passive: true });
        document.addEventListener("pointerdown", onGlobalPointerDown, { passive: true });
    }

    // 4. 触屏交互与移动端精准显隐：
    //    手机端要在轻触选中块时才显现胶囊；精细区分轻触 (Tap) 与划屏滚动 (Scroll)，
    //    翻阅长文档时手势滑动绝不产生胶囊闪烁干扰，停下轻触点击时 0ms 精准显现。
    let touchStartX = 0;
    let touchStartY = 0;
    let touchTargetBlock: HTMLElement | null = null;
    let isTouchScrolling = false;

    const onWysiwygTouchStart = (e: TouchEvent) => {
        if (disposed) return;
        if (!checkEnabled()) return;
        const touch = e.touches?.[0] || (e as any).changedTouches?.[0];
        if (touch) {
            touchStartX = touch.clientX;
            touchStartY = touch.clientY;
        } else {
            touchStartX = 0;
            touchStartY = 0;
        }
        isTouchScrolling = false;
        const rawTouchTarget = (e.target as HTMLElement)?.closest?.(".protyle-wysiwyg [data-node-id]") as HTMLElement | null;
        const target = isValidEditorBlock(rawTouchTarget) ? rawTouchTarget : null;
        touchTargetBlock = target;
        if (!target) {
            const insideMenu = (e.target as HTMLElement)?.closest?.(".lv-bam, .b3-dialog, .b3-menu");
            if (!insideMenu) {
                setActiveSelectedBlock(null);
                unmountOrdinaryPill(false);
            }
            return;
        }

        decorateOrMountBlock(target);
        setActiveSelectedBlock(target);
    };

    const onWysiwygTouchMove = (e: TouchEvent) => {
        if (disposed || isTouchScrolling) return;
        const touch = e.touches?.[0];
        if (!touch) return;
        const dx = Math.abs(touch.clientX - touchStartX);
        const dy = Math.abs(touch.clientY - touchStartY);
        if (dx > 8 || dy > 8) {
            isTouchScrolling = true;
        }
    };

    const onWysiwygTouchEnd = (e: TouchEvent) => {
        if (disposed) return;
        if (!checkEnabled()) return;
        // 若为滑屏滚动浏览，不激活块助手胶囊，保持翻阅纯净
        if (isTouchScrolling) {
            return;
        }
        const target = touchTargetBlock;
        if (!target || !isValidEditorBlock(target)) {
            const insideMenu = (e.target as HTMLElement)?.closest?.(".lv-bam, .b3-dialog, .b3-menu");
            if (!insideMenu) {
                setActiveSelectedBlock(null);
                unmountOrdinaryPill(false);
            }
            return;
        }

        decorateOrMountBlock(target);
        setActiveSelectedBlock(target);
    };

    const onWysiwygFocusIn = (e: FocusEvent) => {
        if (disposed) return;
        if (!checkEnabled()) return;
        const block = (e.target as HTMLElement)?.closest?.(".protyle-wysiwyg [data-node-id]") as HTMLElement | null;
        if (isValidEditorBlock(block)) {
            lastSelectionBlock = block;
            decorateOrMountBlock(block);
            setActiveSelectedBlock(block);
        }
    };

    const flushSelectionChange = () => {
        if (disposed || !checkEnabled()) return;
        const sel = document.getSelection();
        if (!sel || sel.rangeCount === 0) return;
        const anchor = sel.anchorNode;
        const anchorEl = anchor instanceof HTMLElement ? anchor : anchor?.parentElement;
        const rawBlock = anchorEl?.closest?.(".protyle-wysiwyg [data-node-id]") as HTMLElement | null;
        const block = isValidEditorBlock(rawBlock) ? rawBlock : null;
        if (block && block === lastSelectionBlock && getActiveSelectedBlock() === block) {
            const alreadyMounted = isCardEditorBlock(block)
                ? isBlockDecorated(block)
                : (activeOrdinaryBlock === block && Boolean(activeOrdinaryPill?.isConnected));
            if (alreadyMounted) return;
        }
        if (!block && lastSelectionBlock === null) return;
        lastSelectionBlock = block;
        if (block) {
            decorateOrMountBlock(block);
            setActiveSelectedBlock(block);
        }
    };

    const onSelectionChange = () => {
        if (disposed || !checkEnabled()) return;
        clearSelectionDebounce();
        const quietRemaining = Math.max(0, typingUntil - Date.now());
        const delay = Math.max(SELECTION_DEBOUNCE_MS, quietRemaining);
        selectionDebounceTimer = setTimeout(() => {
            selectionDebounceTimer = null;
            if (disposed || !checkEnabled()) return;
            const remaining = Math.max(0, typingUntil - Date.now());
            if (remaining > 0) {
                selectionDebounceTimer = setTimeout(() => {
                    selectionDebounceTimer = null;
                    flushSelectionChange();
                }, remaining);
                return;
            }
            flushSelectionChange();
        }, delay);
    };

    if (typeof document !== "undefined") {
        if ("ontouchstart" in window) {
            document.addEventListener("touchstart", onWysiwygTouchStart, { passive: true });
            document.addEventListener("touchmove", onWysiwygTouchMove, { passive: true });
            document.addEventListener("touchend", onWysiwygTouchEnd, { passive: true });
        }
        document.addEventListener("focusin", onWysiwygFocusIn, { passive: true });
        document.addEventListener("selectionchange", onSelectionChange, { passive: true });
    }

    // 初次扫描（仅当总开关开启时执行）
    if (checkEnabled()) {
        scheduleScan(true);
    }

    return {
        scan,
        dispose: () => {
            disposed = true;
            cancelScanTimer();
            clearSelectionDebounce();
            lastSelectionBlock = null;
            typingUntil = 0;
            if (observer) {
                observer.disconnect();
                observer = null;
            }
            if (typeof window !== "undefined") {
                window.removeEventListener("lv-block-action-config-changed", onActionConfigChange);
                window.removeEventListener("lv-block-action-store-updated", onActionConfigChange);
                window.removeEventListener("lv-block-assistant-enabled-changed", onEnabledChanged);
                window.removeEventListener("storage", onStorageChanged);
            }
            if (typeof document !== "undefined") {
                document.removeEventListener("flashcard-title-edit", onTitleEditEvent);
                document.removeEventListener("mouseover", onWysiwygMouseOver);
                document.removeEventListener("mouseleave", onDocumentMouseLeave);
                document.removeEventListener("keydown", onGlobalKeydown);
                document.removeEventListener("input", onEditorInput);
                document.removeEventListener("pointerdown", onGlobalPointerDown);
                if ("ontouchstart" in window) {
                    document.removeEventListener("touchstart", onWysiwygTouchStart);
                    document.removeEventListener("touchmove", onWysiwygTouchMove);
                    document.removeEventListener("touchend", onWysiwygTouchEnd);
                }
                document.removeEventListener("focusin", onWysiwygFocusIn);
                document.removeEventListener("selectionchange", onSelectionChange);
                lastHoveredBlock = null;
                touchTargetBlock = null;
                unmountOrdinaryPill(true);
                activeOrdinaryPill = null;
                setActiveSelectedBlock(null);
                // 干净清理所有注入的按钮与数据属性
                document.querySelectorAll(".lv-card-badge-pill, .lv-cards-attr-edit-btn").forEach((el) => el.remove());
                document.querySelectorAll(".lv-attr-has-pill, .lv-attr-has-ordinary-pill, .lv-block-bam-open").forEach((el) => {
                    el.classList.remove("lv-attr-has-pill", "lv-attr-has-ordinary-pill", "lv-block-bam-open");
                });
                document.querySelectorAll("[data-custom-title]").forEach((el) => el.removeAttribute("data-custom-title"));
                document.querySelectorAll("[data-lv-decorated]").forEach((el) => el.removeAttribute("data-lv-decorated"));
                document.querySelectorAll("[data-lv-selected]").forEach((el) => el.removeAttribute("data-lv-selected"));
                document.querySelectorAll("[data-lv-bam-active]").forEach((el) => el.removeAttribute("data-lv-bam-active"));
            }
        },
    };
}
