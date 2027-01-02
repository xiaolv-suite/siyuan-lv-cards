/** 原生 FTS 文档检索快路径（T-P1-11 B，独立于既有 LIKE 回退）。 */
export interface FtsDocHit { id: string; title: string; hPath: string; notebookID?: string; }
export async function ftsSearchDocs(raw: string, max: number, options: { signal?: AbortSignal; fetchImpl?: typeof fetch } = {}): Promise<FtsDocHit[] | null> {
    if (options.signal?.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
    const fetchImpl = options.fetchImpl ?? (typeof fetch === "function" ? fetch : undefined);
    if (!fetchImpl) return null;
    try {
        const res = await fetchImpl("/api/search/fullTextSearchBlock", {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ query: raw, method: 0, chTypes: ["d", "h"], page: 1, pageSize: Math.min(300, Math.max(40, max * 3)), orderBy: "score", groupBy: "none" }),
            ...(options.signal ? { signal: options.signal } : {}),
        });
        if (!res || typeof res.json !== "function") return null;
        const env = await res.json().catch(() => null) as { code?: number; data?: { blocks?: Array<Record<string, unknown>> } } | null;
        if (!env || env.code !== 0) return null;
        const out: FtsDocHit[] = [];
        const seen = new Set<string>();
        for (const b of Array.isArray(env.data?.blocks) ? env.data!.blocks! : []) {
            const id = String(b?.id ?? "").trim();
            if (!/^\d{14}-[a-z0-9]{7}$/.test(id) || seen.has(id)) continue;
            seen.add(id);
            const hPath = String(b.hPath ?? b.hpath ?? "").trim();
            const notebookID = String(b.box ?? "").trim();
            out.push({ id, title: String(b.content ?? "").split("\n")[0].trim() || hPath, hPath, ...(notebookID ? { notebookID } : {}) });
            if (out.length >= max) break;
        }
        return out.length ? out : null;
    } catch (error) {
        if (options.signal?.aborted) throw error;
        return null;
    }
}
