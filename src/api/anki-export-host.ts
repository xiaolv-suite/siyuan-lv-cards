import { sanitizeLvUserError } from "@/libs/lv-notice-kit";
/**
 * Anki 导出宿主适配层（WO-13）。
 *
 * 与导入侧 `src/api/anki-host.ts` 完全对称：
 * - `collection.anki2` 由 `node:sqlite` 写临时文件后读回字节（**与单测同一条建库路径**，
 *   避免「测试用的 SQLite 写法和生产用的另一套」漂移）；
 * - 全部经 `globalThis.require` 动态取用，打包器不静态分析 `node:*`；
 *   无 Node 能力（移动端 / 纯浏览器）时给出可读原因，调用方降级提示，绝不假装导出成功。
 * - 所有临时文件/目录在 finally 里清理，失败也不留垃圾。
 */

import { buildAnkiCollectionSql, type AnkiCollectionRows } from "@/core/anki-export";

export interface AnkiExportHostProbe {
    available: boolean;
    reason?: string;
}

/** 读取宿主媒体文件的默认超时，避免导出在单个缺失/挂起资源上无限等待。 */
export const ANKI_ASSET_FETCH_TIMEOUT_MS = 15_000;

/** 探测渲染端是否具备写 .apkg 所需的 Node 能力（node:sqlite + node:fs） */
export function detectAnkiExportHost(): AnkiExportHostProbe {
    try {
        const req = (globalThis as unknown as { require?: unknown }).require;
        if (typeof req !== "function") {
            return { available: false, reason: "当前环境无 Node require（非桌面端），无法生成 .apkg" };
        }
        const sqlite = (req as (m: string) => unknown)("node:sqlite") as { DatabaseSync?: unknown };
        if (typeof sqlite?.DatabaseSync !== "function") {
            return { available: false, reason: "宿主 Node 缺少 node:sqlite（需较新的思源桌面版）" };
        }
        const fsMod = (req as (m: string) => unknown)("node:fs") as { mkdtempSync?: unknown; readFileSync?: unknown };
        if (typeof fsMod?.mkdtempSync !== "function" || typeof fsMod?.readFileSync !== "function") {
            return { available: false, reason: "宿主 Node 缺少 node:fs（无法落盘临时数据库）" };
        }
        return { available: true };
    } catch (error) {
        return { available: false, reason: `Anki 导出宿主能力加载失败：${sanitizeLvUserError(error).slice(0, 120)}` };
    }
}

interface NodeModules {
    DatabaseSync: new (path: string) => {
        exec: (sql: string) => void;
        prepare: (sql: string) => { run: (...params: unknown[]) => unknown };
        close: () => void;
    };
    fs: {
        mkdtempSync: (prefix: string) => string;
        readFileSync: (path: string) => Uint8Array;
        rmSync?: (path: string, options?: { recursive?: boolean; force?: boolean }) => void;
        rmdirSync?: (path: string) => void;
        unlinkSync?: (path: string) => void;
        existsSync?: (path: string) => boolean;
    };
    os: { tmpdir: () => string };
    path: { join: (...parts: string[]) => string };
}

function loadNodeModules(): NodeModules {
    const req = (globalThis as unknown as { require?: (name: string) => unknown }).require;
    if (typeof req !== "function") {
        throw new Error("当前环境无 Node require（非桌面端），无法生成 .apkg");
    }
    const sqlite = req("node:sqlite") as { DatabaseSync?: NodeModules["DatabaseSync"] };
    if (typeof sqlite?.DatabaseSync !== "function") {
        throw new Error("宿主 Node 缺少 node:sqlite：无法生成 Anki 数据库");
    }
    return {
        DatabaseSync: sqlite.DatabaseSync,
        fs: req("node:fs") as NodeModules["fs"],
        os: req("node:os") as NodeModules["os"],
        path: req("node:path") as NodeModules["path"],
    };
}

/**
 * 行契约 → 真实 `collection.anki2` 字节（schema 11）。
 * 单测与生产共用 `buildAnkiCollectionSql(rows)`，唯一差异是临时目录路径。
 */
export async function writeNodeCollection(rows: AnkiCollectionRows): Promise<Uint8Array> {
    const modules = loadNodeModules();
    const dir = modules.fs.mkdtempSync(modules.path.join(modules.os.tmpdir(), "lv-anki-export-"));
    const file = modules.path.join(dir, "collection.anki2");
    try {
        const db = new modules.DatabaseSync(file);
        try {
            // 页面大小固定 4096：Anki 的 SQLite 期望值，也让输出字节更稳定
            db.exec("PRAGMA page_size = 4096");
            db.exec("PRAGMA journal_mode = MEMORY");
            db.exec("PRAGMA synchronous = OFF");
            for (const statement of buildAnkiCollectionSql(rows)) {
                if (statement.params.length === 0) {
                    db.exec(statement.sql);
                } else {
                    db.prepare(statement.sql).run(...statement.params);
                }
            }
        } finally {
            // close 前必须确保写入已落盘；node:sqlite 的 close 会 flush
            db.close();
        }
        const bytes = modules.fs.readFileSync(file);
        if (!(bytes instanceof Uint8Array) || bytes.length === 0) {
            throw new Error("生成的 collection.anki2 为空");
        }
        return bytes;
    } finally {
        try {
            if (typeof modules.fs.rmSync === "function") {
                // Windows 上 db 关闭后句柄/杀软扫描可能短暂占用：带重试地删，避免留下临时库
                modules.fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 } as never);
            } else {
                if (typeof modules.fs.unlinkSync === "function") modules.fs.unlinkSync(file);
                if (typeof modules.fs.rmdirSync === "function") modules.fs.rmdirSync(dir);
            }
        } catch {
            // 临时目录清理失败不影响导出结果（用户拿到的是内存里的字节）
        }
    }
}

function assetPathOf(name: string): string {
    const clean = String(name ?? "").replace(/^\/+/, "").trim();
    return `/data/${clean}`;
}

/**
 * 读取思源本地资产字节（`assets/x.png` → `/data/assets/x.png`）。
 * 内核取文件失败时返回 JSON 错误体（HTTP 200），所以必须按 content-type 判别，
 * 不能只看 `res.ok` —— 否则会把错误 JSON 当成图片塞进 .apkg。
 */
async function readOneAsset(name: string, timeoutMs: number = ANKI_ASSET_FETCH_TIMEOUT_MS): Promise<Uint8Array | null> {
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const effectiveTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : ANKI_ASSET_FETCH_TIMEOUT_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (controller) {
        timer = setTimeout(() => controller.abort(), effectiveTimeout);
    }
    try {
        const res = await fetch("/api/file/getFile", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ path: assetPathOf(name) }),
            ...(controller ? { signal: controller.signal } : {}),
        });
        if (!res.ok) return null;
        const contentType = String(res.headers.get("content-type") ?? "").toLowerCase();
        if (contentType.includes("application/json")) return null;
        const buffer = new Uint8Array(await res.arrayBuffer());
        return buffer.length > 0 ? buffer : null;
    } catch {
        return null;
    } finally {
        if (timer) clearTimeout(timer);
    }
}

/** 并发受限地读取多个资产；读不到的条目不出现在 Map 里（调用方据此报「缺少媒体」） */
export async function readAssetsAsBytes(
    names: readonly string[],
    concurrency = 4,
    options: { timeoutMs?: number } = {},
): Promise<Map<string, Uint8Array>> {
    const timeoutMs = options.timeoutMs ?? ANKI_ASSET_FETCH_TIMEOUT_MS;
    const unique = [...new Set((names ?? []).map(name => String(name ?? "").trim()).filter(Boolean))];
    const out = new Map<string, Uint8Array>();
    const limit = Math.max(1, Math.min(8, Math.floor(concurrency) || 4));
    let cursor = 0;
    const workers = Array.from({ length: Math.min(limit, unique.length) }, async () => {
        while (cursor < unique.length) {
            const index = cursor++;
            const name = unique[index]!;
            const bytes = await readOneAsset(name, timeoutMs);
            if (bytes) out.set(name, bytes);
        }
    });
    await Promise.all(workers);
    return out;
}
