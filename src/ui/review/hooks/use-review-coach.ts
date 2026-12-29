/**
 * 复习页 AI 陪练与坏卡改写桥 Hook（从 review.svelte 拆出，T-W3-05）
 *
 * 负责：
 * - 宿主 AI 资格探测（真槽位 + 内置 AI 回退）；
 * - 3.9 插件卡型（`plugin:*`）文本字段改写提示词构建与严格白名单 JSON 解析；
 * - 插件卡源 / 插件自建块 / 用户原文三态改写桥（严守用户笔记原文零污染红线）。
 */

import { sanitizeLvUserError } from "@/libs/lv-notice-kit";
import { fetchV2RenderModelSafe } from "@/api/v2-adapter";
import { getFlashcardEntity, mutateFlashcardEntities, reconcileFlashcardSource } from "@/api/v2-client";
import { PLUGIN_DATA_VERSION } from "@/api/v2-plugin-types";
import { getBlockAttrs, getBlockMarkdown, updateBlock } from "@/api/siyuan";
import { buildBadCardRewritePrompt, parseBadCardRewrite } from "@/core/ai/workflow/coach";
import { resolveCardsAiEligibility } from "@/core/ai-route";
import { resolveSecretPresence } from "@/core/secrets";
import { hasSiyuanAiApiKey } from "@/core/settings";
import { lvLog } from "@/libs/log";
import type { FlashcardV2State } from "@/api/v2-contract";

export const PLUGIN_REPAIR_EDITABLE_KEYS = ["question", "answer", "hint", "stem", "analysis", "title"] as const;

export type CoachTaskKind = "hint" | "feynman" | "error-cause" | "card-repair";

export interface CoachCardSnapshot {
    cardID: string;
    blockID: string;
    question: string;
    answer: string;
}

export interface ReviewCoachBridgeDeps {
    getCurrentCard: () => Record<string, unknown> | null;
    getCoachCard: () => CoachCardSnapshot;
    getV2State: () => FlashcardV2State | null;
    getAiNotConfiguredText: () => string;
}

export function coachHost(): any {
    try {
        return (globalThis as any)?.__lvCardsPlugin ?? null;
    } catch {
        return null;
    }
}

export function resolveCoachConfigured(plugin: any = coachHost()): boolean {
    if (!plugin?.aiCardService?.coachChat) return false;
    try {
        const aiPresence = resolveSecretPresence(
            plugin as any,
            "aiKey",
            plugin.settings?.aiKey,
            plugin.settings?.aiKeyConfigured,
        );
        return resolveCardsAiEligibility(
            {
                aiMode: plugin.settings?.aiMode,
                aiEndpoint: plugin.settings?.aiEndpoint,
                aiKey: aiPresence.value,
            },
            { hasKey: aiPresence.hasKey, hasSiyuanKey: hasSiyuanAiApiKey() },
        ).configured;
    } catch {
        return false;
    }
}

export function pluginRepairEditableKeys(pluginData: Record<string, unknown>): string[] {
    return PLUGIN_REPAIR_EDITABLE_KEYS.filter((key) => {
        const value = pluginData[key];
        return typeof value === "string" && value.trim().length > 0;
    });
}

export function buildPluginSourceRepairPrompt(
    card: { question: string; answer: string },
    sourceType: string,
    pluginData: Record<string, unknown>,
    editableKeys: string[],
): { system: string; user: string } {
    const editable: Record<string, string> = {};
    for (const key of editableKeys) editable[key] = String(pluginData[key] ?? "").trim();
    const material = [
        `【卡型】${sourceType}`,
        `【用户看到的问题】${String(card.question ?? "").slice(0, 1200)}`,
        `【参考答案】${String(card.answer ?? "").slice(0, 1200)}`,
        `【当前字段（JSON）】${JSON.stringify(editable, null, 2).slice(0, 4000)}`,
    ].filter(Boolean).join("\n");
    return {
        system: [
            "任务：改写这张插件卡的文字字段，让它更容易记住、不再泄题。",
            "只允许：拆分多知识点、补足条件、把答案移出题面、改写题面表述。",
            "禁止：更换知识点/数值/专业结论，新增材料中没有的事实；禁止新增字段或改动卡型、模板、选项、答案键。",
            `只返回 JSON 对象，键必须是这些之一：${editableKeys.join("、")}；另外可带一个 "reason" 说明改动点。`,
        ].join("\n"),
        user: `${material}\n\n请给出改写后的字段 JSON。`,
    };
}

export function parsePluginSourceRepair(raw: string, editableKeys: string[]): Record<string, unknown> {
    const text = String(raw ?? "").trim();
    const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/);
    const body = fence ? fence[1] : text;
    const start = body.indexOf("{");
    const end = body.lastIndexOf("}");
    if (start < 0 || end <= start) throw new Error("模型没有返回可用的字段改写（需要 JSON）");
    let parsed: Record<string, unknown>;
    try {
        parsed = JSON.parse(body.slice(start, end + 1)) as Record<string, unknown>;
    } catch {
        throw new Error("模型返回的改写不是合法 JSON，没有写入任何内容");
    }
    const allowed = new Set(editableKeys);
    const patch: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(parsed && typeof parsed === "object" ? parsed : {})) {
        if (!allowed.has(key)) continue;
        if (typeof value !== "string" || !value.trim()) continue;
        patch[key] = value.trim();
    }
    if (Object.keys(patch).length === 0) throw new Error("模型没有给出任何可写入的字段变化");
    return patch;
}

function newRepairOperationID(): string {
    return `lv-repair-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export function createReviewCoachController(deps: ReviewCoachBridgeDeps) {
    let repairPluginSourceType = "";

    const coachRequest = async (
        task: CoachTaskKind,
        payload: { system: string; user: string },
        opts?: { signal?: AbortSignal },
    ): Promise<string> => {
        const service = coachHost()?.aiCardService;
        if (!service?.coachChat) throw new Error(deps.getAiNotConfiguredText());
        const blockID = String(deps.getCurrentCard()?.blockID ?? "");
        const result = await service.coachChat({
            task,
            system: payload.system,
            user: payload.user,
            provenance: blockID ? { blockIDs: [blockID] } : {},
            ...(opts?.signal ? { signal: opts.signal } : {}),
        });
        return result?.text ?? "";
    };

    const resolvePluginCardSource = async (): Promise<{ sourceID: string; sourceType: string } | null> => {
        const card = deps.getCurrentCard() as any;
        const cardID = String(card?.cardID ?? "").trim();
        let renderModel: any = null;
        if (!String(card?.v2SourceType ?? "").startsWith("plugin:") && cardID && (card?.isV2Card || deps.getV2State() === "Active")) {
            renderModel = await fetchV2RenderModelSafe(cardID).catch(() => null);
        }
        const sourceType = String(card?.v2SourceType ?? renderModel?.source?.sourceType ?? "").trim();
        if (!sourceType.startsWith("plugin:")) return null;
        const sourceID = String(card?.v2SourceID ?? renderModel?.source?.id ?? "").trim();
        if (!sourceID) return null;
        return { sourceID, sourceType };
    };

    const readPluginCardSource = async (sourceID: string): Promise<{ pluginData: Record<string, unknown>; revisionID?: string }> => {
        const res = await getFlashcardEntity({ entityType: "cardSource", entityID: sourceID });
        const payload = (res?.revision?.payload ?? {}) as Record<string, unknown>;
        const raw = payload.pluginData;
        const pluginData = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
        return { pluginData, revisionID: res?.revision?.revisionID };
    };

    const coachRepairBridge = {
        loadTarget: async () => {
            const pluginSource = await resolvePluginCardSource();
            if (pluginSource) {
                const { pluginData } = await readPluginCardSource(pluginSource.sourceID);
                repairPluginSourceType = pluginSource.sourceType;
                const editableKeys = pluginRepairEditableKeys(pluginData);
                if (editableKeys.length === 0) throw new Error("这张插件卡没有可改写的文字字段（选项/答案键不交给 AI），请用卡片编辑器修改");
                const question = String(pluginData.question ?? pluginData.stem ?? pluginData.title ?? pluginData.textFallback ?? "").trim();
                const answer = String(pluginData.answer ?? pluginData.analysis ?? "").trim();
                return {
                    blockID: String(deps.getCurrentCard()?.blockID ?? ""),
                    markdown: [question, answer].filter(Boolean).join("\n\n"),
                    attrs: {},
                    target: "plugin-card-source" as const,
                    sourceID: pluginSource.sourceID,
                    pluginData,
                };
            }
            const blockID = String(deps.getCurrentCard()?.blockID ?? "");
            if (!blockID) throw new Error("当前卡缺少块 ID，无法定位坏卡");
            const [attrs, markdown] = await Promise.all([getBlockAttrs(blockID), getBlockMarkdown(blockID)]);
            return {
                blockID,
                markdown,
                attrs,
                target: attrs?.["custom-lv-ai-card"] === "true" ? ("plugin-created-block" as const) : ("user-note" as const),
            };
        },
        suggest: async (
            target: { blockID: string; markdown: string; target: string; sourceID?: string; pluginData?: Record<string, unknown> },
            opts?: { signal?: AbortSignal },
        ) => {
            const coachCard = deps.getCoachCard();
            if (target.target === "plugin-card-source") {
                const pluginData = target.pluginData ?? {};
                const editableKeys = pluginRepairEditableKeys(pluginData);
                if (editableKeys.length === 0) throw new Error("这张插件卡没有可改写的文字字段");
                const sourceType = repairPluginSourceType || String((deps.getCurrentCard() as any)?.v2SourceType ?? "plugin:*");
                const raw = await coachRequest("card-repair", buildPluginSourceRepairPrompt(coachCard, sourceType, pluginData, editableKeys), opts);
                return { afterMarkdown: "", pluginData: parsePluginSourceRepair(raw, editableKeys) };
            }
            const raw = await coachRequest("card-repair", buildBadCardRewritePrompt(coachCard, target.markdown), opts);
            const proposal = parseBadCardRewrite(raw, target.markdown);
            return { afterMarkdown: proposal.afterMarkdown, reason: proposal.reason };
        },
        readMarkdown: (blockID: string) => getBlockMarkdown(blockID),
        writeMarkdown: async (blockID: string, markdown: string) => {
            await updateBlock("markdown", markdown, blockID);
        },
        writePluginData: async (sourceID: string, pluginData: Record<string, unknown>) => {
            const res = await getFlashcardEntity({ entityType: "cardSource", entityID: sourceID });
            const payload = (res?.revision?.payload ?? {}) as Record<string, unknown>;
            const revisionID = res?.revision?.revisionID;
            await mutateFlashcardEntities({
                operationID: newRepairOperationID(),
                mutations: [{
                    entityType: "cardSource",
                    entityID: sourceID,
                    ...(revisionID ? { expectedRevisionID: revisionID } : {}),
                    updatedAt: Date.now(),
                    deleted: false,
                    payload: {
                        ...payload,
                        pluginNamespace: payload.pluginNamespace,
                        pluginDataVersion: Number(payload.pluginDataVersion ?? PLUGIN_DATA_VERSION) || PLUGIN_DATA_VERSION,
                        pluginData,
                    },
                }],
            });
            await reconcileFlashcardSource({
                operationID: newRepairOperationID(),
                sourceID,
                updatedAt: Date.now(),
            }).catch((err) => {
                lvLog("warn", `[coach-repair] 卡源已写入但 reconcile 失败（下次打开该卡时会自愈）：${sanitizeLvUserError(err)}`);
            });
        },
    };

    return {
        coachRequest,
        coachRepairBridge,
    };
}
