import { sanitizeLvUserError } from "@/libs/lv-notice-kit";
import { resolvePortalRoot } from "@/libs/core/lv-window-bus";
/**
 * 统一卡组树浮层启动器（WO-07 收口）。
 *
 * 背景：遮挡制卡等入口过去走 `deck-picker.svelte` 居中模态（桌面非锚定、390 非 sheet，
 * 与其它入口的锚定树选择器体验不一致）。这里把统一 `DeckTreePicker` 以「浮层」方式挂到
 * 锚点元素下方：
 * - 桌面：锚定在块元素下方的弹层（trigger 隐藏，弹层 portal 到 body，不受祖先 transform 影响）；
 * - ≤780px：`DeckTreePicker` 自身的底部 sheet（遮罩 + 安全区），与本插件其它选择器一致；
 * - 只做「选卡组」，不写任何卡组/卡片数据（skipAdd 语义由调用方保证）。
 *
 * 组件来自 dialogs chunk（自带 svelte 实例），经 `mountDialogComponent` 挂载，避免 shell
 * 与 chunk 双份 svelte 内部状态；chunk 未就绪时明确报错，不静默退回旧模态。
 */

import { loadDialogsModule } from "@/bootstrap/chunk-loaders";
import { listDecksDualTrack } from "@/api/v2-adapter";
import type { FlashcardV2State } from "@/api/v2-contract";
import type { RiffDeck } from "@/api/riff";
import type { DeckOrderMap, DeckParentMap } from "@/core/deck-tree";
import { findActiveProtyleBlockElement } from "@/core/block-dom-utils";
import { tx } from "@/libs/i18n-tx";

/** 块图标/右键落点大小：遮挡入口用它代替整块 rect，避免高块把弹层顶出视口 */
const COMPACT_ANCHOR_SIZE = 26;

function compactAnchorRect(el: HTMLElement | null): { left: number; top: number; right: number; bottom: number; width: number; height: number } | null {
    if (!el || typeof window === "undefined") return null;
    const viewportWidth = window.innerWidth || document.documentElement.clientWidth || 0;
    const viewportHeight = window.innerHeight || document.documentElement.clientHeight || 0;
    if (viewportWidth <= 0 || viewportHeight <= 0) return null;
    const rect = el.getBoundingClientRect();
    const gutter = 8;
    const top = Math.min(Math.max(rect.top, gutter), Math.max(gutter, viewportHeight - gutter - COMPACT_ANCHOR_SIZE));
    const left = Math.min(Math.max(rect.left, gutter), Math.max(gutter, viewportWidth - gutter - COMPACT_ANCHOR_SIZE));
    return {
        left,
        top,
        right: left + COMPACT_ANCHOR_SIZE,
        bottom: top + COMPACT_ANCHOR_SIZE,
        width: COMPACT_ANCHOR_SIZE,
        height: COMPACT_ANCHOR_SIZE,
    };
}

export interface DeckPickResult {
    deckID: string;
    deckName: string;
}

export interface PickDeckWithTreeOptions {
    /** 锚点元素（通常是触发菜单的块元素）；缺省时按 blockID 反查 */
    anchorEl?: HTMLElement | null;
    blockID?: string;
    /** 调用方已持有卡组列表时直传，省一次请求 */
    decks?: RiffDeck[] | null;
    deckParentMap?: DeckParentMap;
    deckOrderMap?: DeckOrderMap;
    getV2State?: () => FlashcardV2State | null;
    i18n?: unknown;
    value?: string;
}

interface DeckPickerChunk {
    components?: Record<string, any>;
    mountDialogComponent?: (comp: any, target: HTMLElement, props: Record<string, unknown>) => { destroy: () => void };
}

/**
 * 打开统一卡组树浮层并等待用户选择。
 * 返回选中的卡组（取消/点外部/Esc 返回 null）；chunk 缺组件时抛错由调用方提示。
 */
export async function pickDeckWithTree(options: PickDeckWithTreeOptions = {}): Promise<DeckPickResult | null> {
    const module = (await loadDialogsModule()) as DeckPickerChunk;
    const Component = module?.components?.DeckTreePicker;
    const mountComponent = module?.mountDialogComponent;
    if (!Component || typeof mountComponent !== "function") {
        throw new Error("卡组树选择器未就绪（dialogs chunk 缺少 DeckTreePicker）");
    }

    // 显式传入（含空数组）即视为调用方权威数据；只有未传时才去请求
    const decks = Array.isArray(options.decks)
        ? options.decks
        : await listDecksDualTrack(options.getV2State?.() ?? null);
    if (!Array.isArray(decks) || decks.length === 0) return null;

    const anchorEl = options.anchorEl
        ?? (options.blockID ? findActiveProtyleBlockElement(options.blockID) : null);
    // 遮挡入口的锚点是整张图片块（可能 600px+ 高）：直接拿整块 rect 会让弹层翻上后出屏（实测 y=−232）。
    // 这里收敛成块左上角「块图标附近」的 26px 小锚点，等同右键/图标点击的落点。
    const anchorRect = compactAnchorRect(anchorEl);

    return await new Promise<DeckPickResult | null>((resolve, reject) => {
        const portalRoot = resolvePortalRoot(anchorEl);
        const ownerDoc = portalRoot.ownerDocument ?? document;
        const host = ownerDoc.createElement("div");
        host.className = "lv-dtp-mount-host";
        host.setAttribute("data-lv-deck-tree-popover", "1");
        // 宿主本身不占位：弹层由组件 portal 到 resolvePortalRoot，这里只作为 svelte 挂载容器
        host.style.cssText = "position:fixed;left:0;top:0;width:0;height:0;overflow:visible;";
        portalRoot.append(host);

        let handle: { destroy: () => void } | null = null;
        let settled = false;
        let picked: DeckPickResult | null = null;

        const finish = (value: DeckPickResult | null): void => {
            if (settled) return;
            settled = true;
            try { handle?.destroy(); } catch { /* 卸载失败不阻塞调用方 */ }
            host.remove();
            resolve(value);
        };

        try {
            handle = mountComponent(Component, host, {
                decks,
                value: options.value ?? "",
                deckParentMap: options.deckParentMap,
                deckOrderMap: options.deckOrderMap,
                i18n: options.i18n,
                anchorEl,
                anchorRect,
                panelOnly: true,
                initialOpen: true,
                // 选中后组件会紧接着触发 onClose；先记结果，由 onClose 统一收尾，避免销毁后重入
                onSelect: (deckID: string, deckName: string) => { picked = { deckID, deckName }; },
                onClose: () => finish(picked),
            });
        } catch (err) {
            // 挂载失败：回收宿主后以 reject 上报，绝不用「已 resolve 的 null」掩盖异常
            if (!settled) {
                settled = true;
                host.remove();
                reject(err);
            }
            return;
        }
    });
}

/**
 * 遮挡制卡入口：先选卡组（skipAdd 语义：只选不建），再交由遮挡编辑器在保存时入组。
 * 不用旧 `deck-picker` 模态，统一走新树选择器；遮挡编辑器本体不动。
 */
export async function openOcclusionDeckFlow(plugin: any, blockID: string): Promise<void> {
    const id = String(blockID ?? "").trim();
    if (!id) return;
    let picked: DeckPickResult | null = null;
    try {
        picked = await pickDeckWithTree({
            blockID: id,
            getV2State: () => plugin?.flashcardV2?.state ?? null,
            deckParentMap: plugin?.settings?.deckParentMap,
            deckOrderMap: plugin?.settings?.deckOrderMap,
            i18n: plugin?.i18n,
        });
    } catch (err) {
        const message = sanitizeLvUserError(err);
        plugin?.showNotice?.(tx(plugin?.i18n, "c1254_cards_0249", "卡组选择器打开失败：${message}", { message }), 4000, "error");
        return;
    }
    if (!picked) return;
    await plugin?.openOcclusionEditor?.(id, picked.deckID);
}
