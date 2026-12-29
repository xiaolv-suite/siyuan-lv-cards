import { sanitizeLvUserError } from "@/libs/lv-notice-kit";
/**
 * 小驴闪卡 · Revlog 分片存储内核适配器
 * 优先走 SiYuan /api/file/{readDir,getFile,putFile,removeFile} 直读直写 `/data/storage/petal/<plugin>/`；
 * 在无网络/纯单元测试环境自动降级为 plugin.loadData / plugin.saveData。
 */
import type { RevlogShardStorage } from "@/core/revlog-shards";

const PLUGIN_STORAGE_ROOT = "/data/storage/petal";

function sanitizePluginName(name: string): string {
    return String(name || "siyuan-lv-cards").replace(/[^a-zA-Z0-9_-]/g, "") || "siyuan-lv-cards";
}

function sanitizeRelKey(key: string): string {
    const clean = String(key || "").replace(/\\/g, "/").replace(/^\/+/, "");
    if (!clean || clean.includes("..")) {
        throw new Error(`Invalid revlog shard key: "${key}"`);
    }
    return clean;
}

export function createPluginRevlogShardStorage(plugin: {
    name?: string;
    loadData?: (key: string) => Promise<unknown>;
    saveData?: (key: string, value: unknown) => Promise<void>;
    storageLastWrite?: Record<string, number>;
}, fetcher: typeof fetch | undefined = typeof fetch === "function" ? fetch : undefined): RevlogShardStorage {
    const pluginName = sanitizePluginName(plugin?.name || "siyuan-lv-cards");
    const baseDir = `${PLUGIN_STORAGE_ROOT}/${pluginName}`;
    const knownKeys = new Set<string>();

    const useKernelFileApi = () => {
        if (typeof fetcher !== "function") return false;
        // 若单测未提供 window.siyuan 且显式传入自定义 loadData/saveData，仅在真实环境或 fetch mock 可用时走 file API
        if (typeof window !== "undefined" && (window as any).__lvRevlogUsePluginDataOnly) return false;
        return typeof window !== "undefined" && Boolean((window as any).siyuan || (window as any).__lvForceKernelFileApi);
    };

    const isDirMissing = (body: any): boolean => {
        if (!body || typeof body !== "object") return false;
        const code = body.code;
        const msg = String(body.msg ?? body.message ?? "");
        if (code === 404 || code === "404") return true;
        return /no such file|not exist|not found|enoent|不存在/i.test(msg);
    };

    // topic#150 LV-B-03：区分「目录为空/缺失」与「读取失败」；失败必须抛出，不能伪装成空目录。
    const readDirOnce = async (dirPath: string): Promise<Array<{ name: string; isDir?: boolean }>> => {
        if (typeof fetcher !== "function") return [];
        let res: Response;
        try {
            res = await fetcher("/api/file/readDir", {
                method: "POST",
                credentials: "same-origin",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ path: dirPath }),
            });
        } catch (error) {
            throw new Error(`Shard readDir failed (${dirPath}): ${sanitizeLvUserError(error)}`);
        }
        if (res.status === 404) return [];
        let body: any = null;
        try {
            body = await res.json();
        } catch {
            /* parse below */
        }
        if (!res.ok) {
            if (isDirMissing(body)) return [];
            throw new Error(`Shard readDir failed (${dirPath}): http ${res.status}, code=${String(body?.code)}`);
        }
        if (body?.code !== 0 || !Array.isArray(body.data)) {
            if (isDirMissing(body)) return [];
            throw new Error(`Shard readDir failed (${dirPath}): code=${String(body?.code)}, msg=${String(body?.msg ?? "")}`);
        }
        return body.data as Array<{ name: string; isDir?: boolean }>;
    };

    return {
        async listKeys(prefix = ""): Promise<string[]> {
            const cleanPrefix = prefix.replace(/^\/+/, "");
            if (useKernelFileApi()) {
                const found = new Set<string>(knownKeys);
                if (cleanPrefix.startsWith("petal-shards")) {
                    const petalEntries = await readDirOnce(`${baseDir}/petal-shards`);
                    for (const item of petalEntries) {
                        if (!item?.name || item.isDir) continue;
                        found.add(`petal-shards/${item.name}`);
                    }
                    return [...found]
                        .filter((k) => k.startsWith(cleanPrefix))
                        .sort();
                }
                const rootEntries = await readDirOnce(baseDir);
                for (const item of rootEntries) {
                    if (!item?.name || item.isDir) continue;
                    found.add(item.name);
                }
                const shardEntries = await readDirOnce(`${baseDir}/revlog-shards`);
                for (const item of shardEntries) {
                    if (!item?.name || item.isDir) continue;
                    found.add(`revlog-shards/${item.name}`);
                }
                return [...found]
                    .filter((k) => (!cleanPrefix ? true : k.startsWith(cleanPrefix)))
                    .sort();
            }
            return [...knownKeys]
                .filter((k) => (!cleanPrefix ? true : k.startsWith(cleanPrefix)))
                .sort();
        },

        async readJson(key: string): Promise<unknown | null> {
            const rel = sanitizeRelKey(key);
            if (useKernelFileApi() && typeof fetcher === "function") {
                const res = await fetcher("/api/file/getFile", {
                    method: "POST",
                    credentials: "same-origin",
                    cache: "no-store",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ path: `${baseDir}/${rel}` }),
                });
                if (res.status === 404) return null;
                const txt = await res.text();
                if (!txt.trim()) return null;
                let parsed: any;
                try {
                    parsed = JSON.parse(txt);
                } catch {
                    // 坏 JSON/截断分片按「不可读」处理，由调用方保留原件并走隔离/修复路径，
                    // 绝不让 SyntaxError 穿透到启动链路。
                    return null;
                }
                if (res.status === 202 && parsed?.code === 404) return null;
                if (typeof parsed?.code === "number" && parsed.code !== 0 && "data" in parsed) return null;
                knownKeys.add(rel);
                return parsed;
            }
            if (typeof plugin?.loadData === "function") {
                const val = await plugin.loadData(rel);
                if (val !== undefined && val !== null) knownKeys.add(rel);
                return val ?? null;
            }
            return null;
        },

        async writeJson(key: string, value: unknown): Promise<void> {
            const rel = sanitizeRelKey(key);
            knownKeys.add(rel);
            if (plugin?.storageLastWrite) {
                plugin.storageLastWrite[rel.split("/").pop() || rel] = Date.now();
                plugin.storageLastWrite[rel] = Date.now();
            }
            if (useKernelFileApi() && typeof fetcher === "function") {
                const serialized = JSON.stringify(value);
                const body = new FormData();
                body.append("path", `${baseDir}/${rel}`);
                body.append("isDir", "false");
                body.append("modTime", String(Date.now()));
                body.append("file", new Blob([serialized], { type: "application/json" }), rel.split("/").pop() || "shard.json");
                const res = await fetcher("/api/file/putFile", {
                    method: "POST",
                    credentials: "same-origin",
                    body,
                });
                const receipt = await res.json().catch(() => null);
                if (!res.ok || (receipt && typeof receipt.code === "number" && receipt.code !== 0)) {
                    throw new Error(`Shard putFile failed (${res.status}, code=${String(receipt?.code)})`);
                }
                return;
            }
            if (typeof plugin?.saveData === "function") {
                await plugin.saveData(rel, value);
            }
        },

        async removeKey(key: string): Promise<void> {
            const rel = sanitizeRelKey(key);
            knownKeys.delete(rel);
            if (useKernelFileApi() && typeof fetcher === "function") {
                let res: Response;
                try {
                    res = await fetcher("/api/file/removeFile", {
                        method: "POST",
                        credentials: "same-origin",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ path: `${baseDir}/${rel}` }),
                    });
                } catch (error) {
                    throw new Error(`Shard removeFile failed (${rel}): ${sanitizeLvUserError(error)}`);
                }
                if (res.status === 404) return;
                let receipt: any = null;
                try {
                    receipt = await res.json();
                } catch {
                    /* parse below */
                }
                if (receipt?.code === 404) return;
                if (!res.ok || (receipt && typeof receipt.code === "number" && receipt.code !== 0)) {
                    throw new Error(`Shard removeFile failed (${rel}): http ${res.status}, code=${String(receipt?.code)}`);
                }
                return;
            }
            if (typeof plugin?.saveData === "function") {
                await plugin.saveData(rel, null);
                return;
            }
            throw new Error(`Shard storage cannot remove ${rel} (no removeFile/saveData)`);
        },
    };
}
