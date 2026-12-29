/**
 * 稳定序列化（内容哈希短路专用）：对象键排序、忽略 undefined/function/symbol，循环引用保守标记。
 * 相同内容不同键顺序得到同一字符串，供持久化队列/协调器在无变更时跳过同步写盘。
 */
export function stableSerialize(value: unknown): string {
    const seen = new WeakSet<object>();
    const walk = (input: unknown): string => {
        if (input === null || typeof input !== "object") {
            if (typeof input === "number" && !Number.isFinite(input)) return "null";
            if (typeof input === "undefined" || typeof input === "function" || typeof input === "symbol") return "undefined";
            return JSON.stringify(input) ?? "undefined";
        }
        const maybeToJSON = input as { toJSON?: unknown };
        if (typeof maybeToJSON.toJSON === "function") {
            try { return walk((maybeToJSON.toJSON as () => unknown).call(input)); } catch { /* fall through */ }
        }
        if (seen.has(input as object)) return "\"[Circular]\"";
        seen.add(input as object);
        try {
            if (Array.isArray(input)) return `[${input.map((item) => walk(item)).join(",")}]`;
            const obj = input as Record<string, unknown>;
            const pairs: string[] = [];
            for (const key of Object.keys(obj).sort()) {
                const item = obj[key];
                if (item === undefined || typeof item === "function" || typeof item === "symbol") continue;
                pairs.push(`${JSON.stringify(key)}:${walk(item)}`);
            }
            return `{${pairs.join(",")}}`;
        } finally {
            seen.delete(input as object);
        }
    };
    return walk(value);
}
