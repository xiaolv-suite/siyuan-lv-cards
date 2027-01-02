/**
 * 维护中心原生接口解析（T-P2-01 / T-NC-03）：
 * inspectInvalidSources -> { sources: [{ sourceID, revisionID, blockIDs, cardCount, reason }] }
 * listConflicts -> EntityConflictGroup[]（实体冲突组，按实体分组）
 * 对内核未冻结字段宽容解析，未知结构不崩溃也不伪造坏数据。
 */
export type NativeInvalidSourceReason = "missing" | "closed" | "unknown";

export interface NativeInvalidSource {
    sourceID: string;
    revisionID: string;
    blockIDs: string[];
    cardCount: number;
    reason: NativeInvalidSourceReason;
}

export interface NativeInvalidSourcesReport {
    sources: NativeInvalidSource[];
}

export interface NativeConflictRevision {
    revisionID: string;
    updatedAt: number;
    deleted: boolean;
}

export interface NativeConflictGroup {
    entityType: string;
    entityID: string;
    selectedRevisionID: string;
    detectedAt: number;
    revisions: NativeConflictRevision[];
}

function asRecord(value: unknown): Record<string, any> {
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, any> : {};
}

function pickText(obj: Record<string, any>, keys: readonly string[]): string {
    for (const key of keys) {
        const value = obj[key];
        if (typeof value === "string" && value.trim()) return value.trim();
    }
    return "";
}

function pickArray(raw: unknown): unknown[] {
    if (Array.isArray(raw)) return raw;
    const record = asRecord(raw);
    for (const key of ["sources", "items", "invalidSources", "conflicts", "groups", "data"]) {
        if (Array.isArray(record[key])) return record[key];
    }
    return [];
}

function normalizeReason(raw: unknown): NativeInvalidSourceReason {
    const value = typeof raw === "string" ? raw.trim().toLowerCase() : "";
    if (value === "missing" || value === "closed" || value === "unknown") return value;
    return "unknown";
}

export function normalizeInvalidSourcesReport(raw: unknown): NativeInvalidSourcesReport {
    const sources: NativeInvalidSource[] = [];
    const seen = new Set<string>();
    for (const item of pickArray(raw)) {
        const obj = asRecord(item);
        const sourceID = pickText(obj, ["sourceID", "sourceId", "id"]);
        if (!sourceID || seen.has(sourceID)) continue;
        seen.add(sourceID);
        const blockIDs = Array.isArray(obj.blockIDs)
            ? [...new Set(obj.blockIDs.map((id: unknown) => typeof id === "string" ? id.trim() : "").filter(Boolean))]
            : [];
        const cardCount = Number(obj.cardCount ?? obj.count ?? 0);
        sources.push({
            sourceID,
            revisionID: pickText(obj, ["revisionID", "revisionId"]),
            blockIDs,
            cardCount: Number.isFinite(cardCount) && cardCount > 0 ? Math.floor(cardCount) : 0,
            reason: normalizeReason(obj.reason),
        });
    }
    return { sources };
}

export function summarizeNativeInvalidSources(report: NativeInvalidSourcesReport | null | undefined, sampleLimit = 50) {
    const sources = report?.sources ?? [];
    const blocks: string[] = [];
    const seenBlocks = new Set<string>();
    let cardCount = 0;
    let missing = 0;
    let closed = 0;
    let unknown = 0;
    for (const source of sources) {
        cardCount += source.cardCount;
        if (source.reason === "missing") missing += 1;
        else if (source.reason === "closed") closed += 1;
        else unknown += 1;
        for (const blockID of source.blockIDs) {
            if (!seenBlocks.has(blockID)) {
                seenBlocks.add(blockID);
                blocks.push(blockID);
            }
        }
    }
    const limit = Math.max(0, Math.trunc(sampleLimit));
    const blockSamples = blocks.slice(0, limit);
    return {
        sourceCount: sources.length,
        cardCount,
        blockCount: blocks.length,
        blockSamples,
        hasMoreBlocks: blocks.length > blockSamples.length,
        missing,
        closed,
        unknown,
    };
}

export function normalizeConflictGroups(raw: unknown): NativeConflictGroup[] {
    const groups: NativeConflictGroup[] = [];
    const seen = new Set<string>();
    for (const item of pickArray(raw)) {
        const obj = asRecord(item);
        const entityType = pickText(obj, ["entityType"]);
        const entityID = pickText(obj, ["entityID", "entityId", "id"]);
        if (!entityID) continue;
        const key = `${entityType}:${entityID}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const revisionsRaw = Array.isArray(obj.revisions) ? obj.revisions : [];
        const revisions: NativeConflictRevision[] = revisionsRaw.map((rev: unknown) => {
            const r = asRecord(rev);
            const updatedAt = Number(r.updatedAt ?? 0);
            return {
                revisionID: pickText(r, ["revisionID", "revisionId", "id"]),
                updatedAt: Number.isFinite(updatedAt) && updatedAt > 0 ? updatedAt : 0,
                deleted: r.deleted === true,
            };
        }).filter((rev) => Boolean(rev.revisionID));
        const detectedAt = Number(obj.detectedAt ?? 0);
        groups.push({
            entityType,
            entityID,
            selectedRevisionID: pickText(obj, ["selectedRevisionID", "selectedRevisionId"]),
            detectedAt: Number.isFinite(detectedAt) && detectedAt > 0 ? detectedAt : 0,
            revisions,
        });
    }
    return groups;
}

export function isNativeInvalidSourceReportShape(raw: unknown): boolean {
    if (Array.isArray(raw)) return true;
    const record = asRecord(raw);
    return Array.isArray(record.sources) || Array.isArray(record.items) || Array.isArray(record.invalidSources);
}
