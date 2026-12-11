/**
 * 维护中心 · V2（SiYuan 3.9 原生闪卡）失效源检测与双轨读取原语。
 *
 * 背景：路线图里的 `inspectInvalidSources` / `listConflicts` 在 3.9 内核**并不存在**
 * （`src/api/v2-client.ts` 无对应端点），所以「V2 失效源」必须用已有能力自建：
 * 先拿到 V2 卡片可解析的 blockID 列表，再用 `queryCards(blockID/primaryBlockID)`
 * 批量反查「这些块当前是否仍被 V2 卡引用」，差集即「卡还在、源块已删」的失效源。
 *
 * 设计约束：
 * - 本模块**零依赖、纯函数优先**：所有内核调用由调用方注入（`probe`），便于单测、
 *   便于在无内核环境复用，也避免把 api 层拖进不该进的包。
 * - 失败策略统一 fail-open：探测失败/无结果时按「未失效」处理，绝不把读不到的
 *   数据当成坏卡去误报、更不驱动任何写入。
 * - 顺序稳定：输出顺序 = 首次出现的输入顺序（去重后），方便 UI 列表与快照比对。
 */

/** `collectV2InvalidSources` 的输出：仍被 V2 卡引用的块与已失效的块，均为去重后的输入顺序。 */
export interface InvalidSourceCollection {
    /** 源块仍存在（V2 仍引用）的 blockID。 */
    valid: string[];
    /** 卡还在、源块已失效的 blockID。 */
    invalid: string[];
    /** 探测抛错 / 无结果时为 true：此时 `invalid` 恒为空（fail-open）。 */
    degraded: boolean;
}

/** 失效源汇总（供 UI 文案与列表渲染，纯数据）。 */
export interface InvalidSourceSummary {
    /** 参与检测的块总数（去重后）。 */
    total: number;
    /** 失效源数量。 */
    invalid: number;
    /** 仍有效的源数量。 */
    valid: number;
    /** 本次检测是否降级（探测失败）。 */
    degraded: boolean;
    /** 首批失效源样例（顺序稳定，默认最多 20 条）。 */
    samples: string[];
    /** 是否还有未列出的失效源。 */
    hasMore: boolean;
}

/**
 * 归一化卡片 blockID 列表：去空白、丢空值、按大小写不敏感去重（保留首次出现的原始写法）。
 * 思源 blockID 规范是小写，但外部包/剪贴板常带大小写与空格，这里统一收口。
 */
export function normalizeCardBlockIDs(input: readonly unknown[] | null | undefined): string[] {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const raw of input ?? []) {
        const value = typeof raw === "string" ? raw.trim() : "";
        if (!value) continue;
        const key = value.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(value);
    }
    return out;
}

function normalizeProbeResult(raw: Set<string> | Iterable<string> | null | undefined): Set<string> | null {
    if (raw === null || raw === undefined) return null;
    const out = new Set<string>();
    try {
        for (const item of raw as Iterable<string>) {
            const value = typeof item === "string" ? item.trim().toLowerCase() : "";
            if (value) out.add(value);
        }
    } catch {
        return null;
    }
    return out;
}

/**
 * 计算 V2 失效源清单。
 *
 * @param input.cardBlockIDs V2 卡片可解析到的源块 ID（允许重复/空串/大小写混写）
 * @param input.probe 批量探测「这些块当前是否仍被 V2 卡引用」，返回仍存在的 blockID 集合
 */
export async function collectV2InvalidSources(input: {
    cardBlockIDs: readonly unknown[] | null | undefined;
    probe: ((blockIDs: string[]) => Promise<Set<string> | Iterable<string> | null | undefined>) | null | undefined;
}): Promise<InvalidSourceCollection> {
    const ids = normalizeCardBlockIDs(input?.cardBlockIDs);
    if (ids.length === 0) return { valid: [], invalid: [], degraded: false };
    if (typeof input?.probe !== "function") return { valid: [...ids], invalid: [], degraded: true };

    let present: Set<string> | null = null;
    try {
        present = normalizeProbeResult(await input.probe(ids));
    } catch {
        present = null;
    }
    if (!present) return { valid: [...ids], invalid: [], degraded: true };

    const valid: string[] = [];
    const invalid: string[] = [];
    for (const id of ids) {
        if (present.has(id.toLowerCase())) valid.push(id);
        else invalid.push(id);
    }
    return { valid, invalid, degraded: false };
}

/** 汇总失效源（数量 + 首批样例），供维护中心文案与列表直接渲染。 */
export function summarizeInvalidSources(
    collection: InvalidSourceCollection | null | undefined,
    options: { sampleLimit?: number } = {},
): InvalidSourceSummary {
    const valid = collection?.valid ?? [];
    const invalid = collection?.invalid ?? [];
    const limit = Math.max(0, Math.trunc(Number(options.sampleLimit ?? 20)));
    const samples = invalid.slice(0, limit);
    return {
        total: valid.length + invalid.length,
        invalid: invalid.length,
        valid: valid.length,
        degraded: Boolean(collection?.degraded),
        samples,
        hasMore: invalid.length > samples.length,
    };
}

/**
 * 双轨读取原语：V2 轨道命中时走 V2，其余（未 Active / 无 transport / V2 抛错）一律走 V1。
 *
 * 关键点：V2 读取失败必须**无感降级**——页面既不能因此报错，也不能拿到空列表，
 * 因此这里吞掉 V2 异常后重放 V1；V1 也失败时把 V1 的错误原样抛给调用方（保持原错误语义）。
 */
export async function runDualTrackSource<T>(input: {
    v2Active: boolean;
    v2: () => Promise<T>;
    v1: () => Promise<T>;
    /** 可选：V2 读取异常时的观测钩子（便于定位内核/传输问题，不改变降级结果）。 */
    onFallback?: (error: unknown) => void;
}): Promise<T> {
    if (!input.v2Active) return input.v1();
    try {
        return await input.v2();
    } catch (error) {
        try {
            input.onFallback?.(error);
        } catch {
            // 观测钩子自身失败不得影响降级
        }
        return input.v1();
    }
}
