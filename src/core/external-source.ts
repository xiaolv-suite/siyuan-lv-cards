/**
 * 外部来源回流（拾遗 ↔ 闪卡）
 *
 * 拾遗制卡时会把来源写进卡片属性：
 * - `custom-lv-source-doc`：拾遗收录的原文文档 ID；
 * - `custom-lv-source-block`：原文中被制卡的划线/高亮块 ID（零拷贝卡可能没有，块就是来源块本身）。
 *
 * 闪卡复习页的「来源」导航必须先消费这两个属性，回到拾遗原文并定位，而不是打开
 * 闪卡自己生成的 `外部原子卡/<identity>` 哈希文档。
 *
 * 契约：拾遗桥 `window.siyuanGlean`（别名 xiaolvGlean/lvGlean）可选提供
 * `openReader(docId, focusBlockId?)`，只做只读导航；老版本拾遗没有这个方法时，
 * 调用方回退到思源原生文档定位。
 */

import { getBridgeSafely } from "@/libs/ecosystem-bridge-kit";
import { ATTR_LV_SOURCE_BLOCK, ATTR_LV_SOURCE_DOC } from "./incremental-learning";

/** 思源块/文档 ID：14 位时间戳 + 7 位小写字母数字。 */
const SIYUAN_BLOCK_ID = /^\d{14}-[0-9a-z]{7}$/;

export interface ExternalSourceTarget {
    /** 来源原文文档 ID（拾遗收录的剪藏文档）。 */
    docId: string;
    /** 来源定位块 ID（划线块；缺省时回退到卡片块或文档根）。 */
    blockId: string;
}

export interface GleanReaderBridge {
    readonly capabilities?: readonly string[];
    getClip?(id: string): Promise<unknown>;
    /** 拾遗侧新增的来源回流导航能力；老版本不存在。 */
    openReader?(docId: string, focusBlockId?: string): unknown;
}

export function isSiyuanObjectId(value: unknown): value is string {
    return typeof value === "string" && SIYUAN_BLOCK_ID.test(value.trim());
}

/**
 * 从卡片属性解析外部来源目标。
 * @param attrs 卡片块属性（getBlockAttrs 结果）
 * @param fallbackBlockId 当前卡片块 ID；零拷贝卡的来源块就是卡片块本身
 */
export function resolveExternalSourceTarget(
    attrs: Record<string, string | undefined> | null | undefined,
    fallbackBlockId?: string,
): ExternalSourceTarget | null {
    if (!attrs) return null;
    const rawDocId = attrs[ATTR_LV_SOURCE_DOC];
    if (!isSiyuanObjectId(rawDocId)) return null;
    const docId = rawDocId.trim();
    const rawBlockId = attrs[ATTR_LV_SOURCE_BLOCK];
    const blockId = isSiyuanObjectId(rawBlockId)
        ? rawBlockId.trim()
        : isSiyuanObjectId(fallbackBlockId)
            ? fallbackBlockId.trim()
            : docId;
    return { docId, blockId };
}

/** 取拾遗桥，且必须支持 openReader；否则返回 null，交由调用方回退原生导航。 */
export function resolveGleanReaderBridge(
    bridge: GleanReaderBridge | null | undefined = getBridgeSafely<GleanReaderBridge>("glean"),
): GleanReaderBridge | null {
    return bridge && typeof bridge.openReader === "function" ? bridge : null;
}

/**
 * 尝试通过拾遗桥回到原文并定位。
 * - 先用 getClip 确认 docId 是拾遗已收录文章，避免把普通笔记误开成阅读页；
 * - 再调用 openReader(docId, blockId)。
 * 返回 false 表示不可用/失败，调用方应回退原生文档定位。
 */
export async function openExternalSourceInGlean(
    target: ExternalSourceTarget,
    bridge: GleanReaderBridge | null | undefined = resolveGleanReaderBridge(),
): Promise<boolean> {
    const reader = resolveGleanReaderBridge(bridge);
    if (!reader || !reader.openReader) return false;
    try {
        if (typeof reader.getClip === "function") {
            const clip = await reader.getClip(target.docId);
            if (!clip) return false;
        }
        await reader.openReader(target.docId, target.blockId);
        return true;
    } catch {
        return false;
    }
}
