/**
 * 维护修复与来源健康降级兜底器（Maintenance Fallback）
 */

import { getBlockAttrs, updateBlock, sqlQuery, setBlockAttrs } from "@/api/siyuan";
import { getRiffCardsByBlockIDs } from "@/api/riff";
import { validateCardEntry } from "@/core/card-entry-gate";
import { appendVersion, versionsOf } from "@/core/content-versions";
import { CONTENT_VERSIONS_DATA, ERROR_TAGS_DATA } from "@/bootstrap/storage-keys";
import { tagError, normalizeErrorTags, type ErrorReason } from "@/core/error-reasons";
import { buildErrorReasonAttrs } from "@/core/block-attributes";
import { localDate } from "@/core/revlog";

function cloneStore<T>(v: T): T { return JSON.parse(JSON.stringify(v)); }

export async function doFallbackSaveBlockContentVersion(host: any, blockID: string, md: string, recovery?: any): Promise<boolean | string> {
    const queue = host.contentVersionQueue ?? Promise.resolve();
    const operation = queue.then(async () => {
        const restoring = recovery?.blockID === blockID && recovery.markdown === md;
        const riff = restoring ? null : await getRiffCardsByBlockIDs([blockID]);
        if (!restoring && (!riff?.blocks || riff.blocks.length === 0 || riff.blocks.some((b: any) => b.id === blockID))) {
            const attrs = await getBlockAttrs(blockID).catch(() => ({}));
            const decision = validateCardEntry({ blockID, markdown: md, attrs, exists: true, occlusionValid: await host.hasValidOcclusionCard?.(blockID, md) });
            if (!decision.ok) {
                const errorKey = decision.issue === "empty-card" ? "qualityEmpty" : decision.issue === "missing-answer" ? "qualityMissingAnswer" : decision.issue === "missing-question" ? "qualityMissingQuestion" : decision.issue === "invalid-occlusion" ? "qualityInvalidOcclusion" : decision.issue === "missing-block" ? "qualityMissingBlock" : "qualityInvalidMarkup";
                return (host.i18n?.editor?.[errorKey] ?? host.i18n?.editor?.qualityInvalidMarkup ?? decision.issue) as string;
            }
        }
        let baseVersions = host.contentVersions;
        if (!restoring && host.sourceHealth && versionsOf(baseVersions, blockID).length === 0) {
            const initialMd = host.sourceHealth?.entries?.[blockID]?.baselineMarkdown;
            if (initialMd && initialMd !== md) baseVersions = appendVersion(baseVersions, blockID, initialMd, Date.now() - 1, "editor");
        }
        await updateBlock("markdown", md, blockID);
        const nextVersions = appendVersion(host.contentVersions, blockID, md, Date.now(), "editor");
        const persistSave = host.storageCoordinator ? (k: string, d: any) => host.storageCoordinator.save(k, d) : (k: string, d: any) => host.persist.save(k, d);
        await persistSave(CONTENT_VERSIONS_DATA, nextVersions);
        host.contentVersions = nextVersions;
        return true;
    });
    host.contentVersionQueue = operation.then(() => undefined, () => undefined);
    return operation;
}

export async function rememberPluginSourceFingerprint(plugin: any, blockID: string, rootID?: string, markdown?: string): Promise<void> {
    let md = markdown; let root = rootID;
    if (md === undefined || root === undefined) {
        try {
            const rows = await sqlQuery(`SELECT markdown, root_id FROM blocks WHERE id='${blockID.replace(/'/g, "''")}' LIMIT 1`);
            if (md === undefined) md = typeof rows[0]?.markdown === "string" ? rows[0].markdown : "";
            if (root === undefined) root = String(rows[0]?.root_id ?? "");
        } catch { return; }
    }
    try {
        if (String(md ?? "").trim() && plugin.contentVersions && !plugin.contentVersions[blockID]?.length) {
            plugin.fallbackSaveBlockContentVersion(blockID, String(md ?? ""));
        }
    } catch {}
}

export function tagPluginErrorReason(plugin: any, cardID: string, reason: ErrorReason, blockID?: string): void {
    const previous = cloneStore(plugin.persistedErrorTagsSnapshot ?? normalizeErrorTags(cloneStore(plugin.errorTags)));
    if (tagError(plugin.errorTags, cardID, reason, localDate(Date.now()))) {
        const version = ++plugin.errorTagMutationVersion;
        const next = cloneStore(plugin.errorTags);
        void plugin.ensureTier2Loaded().then(() => plugin.storageCoordinator.save(ERROR_TAGS_DATA, next)).then(() => {
            plugin.persistedErrorTagsSnapshot = cloneStore(next);
        }).catch(() => {
            if (version === plugin.errorTagMutationVersion) plugin.errorTags = cloneStore(plugin.persistedErrorTagsSnapshot ?? previous);
            plugin.showStorageFail();
        });
        const targetBlockID = blockID || (plugin.revlog.entries.slice().reverse().find((e: any) => e.cardID === cardID)?.blockID);
        if (targetBlockID) void setBlockAttrs(targetBlockID, buildErrorReasonAttrs(reason)).catch(() => {});
    }
}

export function getPluginRevlogBlockIndex(plugin: any): { reviewedSet: Set<string>; lapsesMap: Record<string, number> } {
    if (plugin.cachedRevlogVersion === plugin.revlogMutationVersion && plugin.cachedReviewedBlockIDs && plugin.cachedLapsesMap) {
        return { reviewedSet: plugin.cachedReviewedBlockIDs, lapsesMap: plugin.cachedLapsesMap };
    }
    const reviewedSet = new Set<string>(); const lapsesMap: Record<string, number> = {};
    for (const e of plugin.revlog.entries) {
        if (e.blockID) {
            reviewedSet.add(e.blockID);
            if (e.rating === 1) lapsesMap[e.blockID] = (lapsesMap[e.blockID] ?? 0) + 1;
        }
    }
    plugin.cachedRevlogVersion = plugin.revlogMutationVersion; plugin.cachedReviewedBlockIDs = reviewedSet; plugin.cachedLapsesMap = lapsesMap;
    return { reviewedSet, lapsesMap };
}
