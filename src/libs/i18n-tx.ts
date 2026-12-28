/**
 * 通用 i18n 取词助手：以 (i18n, key, fallback, params?) 读取扁平词条；
 * 与 review.svelte 本地 tx 同语义，供本轮 i18n 迁移组件复用（不改变任何业务逻辑）。
 */
export function tx(i18n: any, key: string, fallback: string, params?: Record<string, string | number>): string {
    let cur: any = i18n;
    for (const part of String(key || "").split(".")) cur = cur && typeof cur === "object" ? cur[part] : undefined;
    let value = typeof cur === "string" && cur ? cur : fallback;
    if (params) for (const [name, val] of Object.entries(params)) value = value.replace(new RegExp(`\\$\\{${name}\\}|\\{${name}\\}`, "g"), String(val));
    return value;
}
