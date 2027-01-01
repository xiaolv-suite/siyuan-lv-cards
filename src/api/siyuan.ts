/**
 * 通用思源 API（非 riff/V2 域）。
 */
import { fetchSyncPost } from "siyuan";
import * as siyuanNs from "siyuan";
import { dataStr } from "@/libs/kernel-response";
import { requestKernelData } from "@/libs/kernel-request";
import type { KernelRequestOptions } from "@/libs/kernel-request";
import { withTimeout } from "@/libs/timeout";
import { mapChunksOrdered } from "@/core/query-chunks";
import { cleanTitleText } from "@/core/review-breadcrumbs";
import { parseHeadingLevel, type HeadingNode } from "@/core/heading-hierarchy";

/** 通用内核请求上限：避免文档/DOM/SQL 请求永久挂起。 */
export const SIYUAN_API_TIMEOUT_MS = 15000;

/** SQL IN 查询分块与并发上限：单块 ≤64 且查询带显式 LIMIT，避免内核默认 64 行截断；并发上限降低大批量刷新等待。 */
export const SQL_QUERY_CHUNK_SIZE = 50;
export const SQL_QUERY_CONCURRENCY = 3;

async function kernelPost<T>(
    endpoint: string,
    payload: Record<string, unknown>,
    options: KernelRequestOptions = {},
): Promise<T> {
    return requestKernelData<T>(fetchSyncPost, endpoint, payload, SIYUAN_API_TIMEOUT_MS, options);
}

/** Read-only kernel call with single-flight coalescing and bounded retries. */
function kernelRead<T>(endpoint: string, payload: Record<string, unknown> = {}, options: KernelRequestOptions = {}): Promise<T> {
    return kernelPost<T>(endpoint, payload, {
        readOnly: true,
        retries: 1,
        dedupeKey: `${endpoint}:${JSON.stringify(payload)}`,
        ...options,
    });
}

export interface Notebook {
    id: string;
    name: string;
    /** 3.9：加密笔记本。闪卡全程不支持（制卡/入组/文档温故/复习）。 */
    encrypted?: boolean;
    /** 加密本是否已在本端解锁；仅作提示，不改变“加密本不纳入闪卡”的判定。 */
    unlocked?: boolean;
    /** 内核状态：Locked / Unlocking / Unlocked / Locking / Error（旧内核可缺省）。 */
    state?: string;
}

interface RawNotebook {
    id: string;
    name: string;
    closed?: boolean;
    encrypted?: unknown;
    unlocked?: unknown;
    state?: unknown;
    [key: string]: unknown;
}

function toNotebook(b: RawNotebook): Notebook {
    const out: Notebook = { id: b.id, name: b.name };
    if (b.encrypted === true) out.encrypted = true;
    if (b.unlocked === true) out.unlocked = true;
    if (typeof b.state === "string" && b.state.trim()) out.state = b.state.trim();
    return out;
}

interface CreateNotebookResult {
    notebook?: { id?: string } | string;
    id?: string;
    [key: string]: unknown;
}

/** 已打开的笔记本列表（供复习范围选择；加密本由调用方用 encrypted 标记统一拦截） */
export const getNotebooks = async (): Promise<Notebook[]> => {
    const data = await kernelRead<{ notebooks?: RawNotebook[] }>("/api/notebook/lsNotebooks", {});
    const boxes: RawNotebook[] = data?.notebooks ?? [];
    return boxes.filter(b => !b.closed).map(toNotebook);
};

/** 列出全部笔记本（含 closed 笔记本，供文档温故等场景按需解锁重查） */
export const listAllNotebooks = async (): Promise<Array<{ id: string; name: string; closed: boolean; encrypted?: boolean; unlocked?: boolean; state?: string }>> => {
    const data = await kernelRead<{ notebooks?: RawNotebook[] }>("/api/notebook/lsNotebooks", {});
    const boxes: RawNotebook[] = data?.notebooks ?? [];
    return boxes.map(b => ({ ...toNotebook(b), closed: Boolean(b.closed) }));
};

/** 打开已关闭的笔记本以恢复 SQL 块索引 */
export const openNotebook = async (notebook: string): Promise<void> => {
    await kernelPost<unknown>("/api/notebook/openNotebook", { notebook });
};

/** 创建笔记本（Anki 导入落点；同名已存在时内核报错由调用方处理） */
export const createNotebook = async (name: string): Promise<string | null> => {
    const d = await kernelPost<CreateNotebookResult>("/api/notebook/createNotebook", { name });
    if (!d) return null;
    if (typeof d.notebook === "object" && d.notebook?.id) return d.notebook.id;
    if (typeof d.notebook === "string") return d.notebook;
    if (typeof d.id === "string") return d.id;
    return null;
};

/** 判定是否为思源内核暂态元数据未就绪异常 */
export function isMetadataNotReadyError(error: unknown): boolean {
    const msg = error instanceof Error ? error.message : String(error ?? "");
    return (
        msg.includes("metadata is not ready") ||
        msg.includes("metadata not ready") ||
        msg.includes("not ready") ||
        msg.includes("block not found")
    );
}

const SIYUAN_BLOCK_ID_RE = /^\d{14}-[0-9a-z]{7}$/;

export function isValidSiyuanBlockId(value: unknown): value is string {
    return typeof value === "string" && SIYUAN_BLOCK_ID_RE.test(value.trim());
}

async function getDocIDsByHPath(notebook: string, hpath: string): Promise<string[]> {
    const ids = await kernelPost<string[] | null>("/api/filetree/getIDsByHPath", { notebook, path: hpath });
    if (!Array.isArray(ids)) return [];
    return ids.map((id) => (typeof id === "string" ? id.trim() : "")).filter((id) => isValidSiyuanBlockId(id));
}

/**
 * 按人类可读路径查找文档；同名文档有多个时取最早创建的一个（ID 以创建时间开头），保证每次落到同一处。
 * getIDsByHPath 读文档树而非 SQL 索引，刚建好的文档也能立即查到。
 */
export async function findDocIDByHPath(notebook: string, hpath: string): Promise<string | null> {
    const ids = await getDocIDsByHPath(notebook, hpath);
    if (ids.length === 0) return null;
    return [...ids].sort()[0];
}

const containerDocFlights = new Map<string, Promise<string | null>>();
const parentDocFlights = new Map<string, Promise<string | null>>();
const contentDocMutexes = new Map<string, Promise<unknown>>();

async function withDocPathMutex<T>(key: string, task: () => Promise<T>): Promise<T> {
    const prev = contentDocMutexes.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
        release = resolve;
    });
    const chained = prev.catch(() => undefined).then(() => gate);
    contentDocMutexes.set(key, chained);
    await prev.catch(() => undefined);
    try {
        return await task();
    } finally {
        release();
        if (contentDocMutexes.get(key) === chained) {
            contentDocMutexes.delete(key);
        }
    }
}

/** 在指定父文档下（或笔记本根部）新建文档；带 parentID 时内核不再按路径解析父级，同名父文档不会造成歧义。 */
async function createDocUnder(
    notebook: string,
    hpath: string,
    markdown: string,
    parentID?: string,
): Promise<string | null> {
    const preExistingIds = markdown
        ? new Set(await getDocIDsByHPath(notebook, hpath).catch(() => [] as string[]))
        : new Set<string>();
    // 内核冷启动时可能返回 metadata not ready，按退避重试（每次重试前先查重，防止上轮其实已建文）
    let lastError: unknown;
    for (let attempt = 0; attempt < 5; attempt++) {
        if (attempt > 0) {
            const currentIds = await getDocIDsByHPath(notebook, hpath).catch(() => [] as string[]);
            if (!markdown && currentIds.length > 0) {
                return [...currentIds].sort()[0];
            }
            if (markdown) {
                const newlyCreated = currentIds.filter((id) => !preExistingIds.has(id));
                if (newlyCreated.length > 0) {
                    const sorted = [...newlyCreated].sort();
                    return sorted[sorted.length - 1] ?? newlyCreated[0];
                }
            }
            await new Promise(r => setTimeout(r, 200 * Math.pow(1.5, attempt - 1)));
        }
        try {
            const rawDocID = await kernelPost<unknown>("/api/filetree/createDocWithMd", {
                notebook,
                path: hpath,
                markdown,
                ...(parentID ? { parentID } : {}),
            });
            const docID = typeof rawDocID === "string" ? rawDocID.trim() : "";
            if (!isValidSiyuanBlockId(docID)) {
                throw new Error(`createDocWithMd 返回无效块 ID: ${String(rawDocID ?? "")}`);
            }
            return docID;
        } catch (e: any) {
            lastError = e;
            if (!isMetadataNotReadyError(e)) {
                throw e;
            }
        }
    }
    if (lastError) throw lastError;
    return null;
}

async function ensureParentPathID(notebook: string, currentPath: string, parentID?: string): Promise<string | null> {
    const flightKey = `${notebook}::${currentPath}`;
    const existingFlight = parentDocFlights.get(flightKey);
    if (existingFlight) return existingFlight;
    const promise = (async () => {
        const found = await findDocIDByHPath(notebook, currentPath);
        if (found) return found;
        return await createDocUnder(notebook, currentPath, "", parentID);
    })();
    parentDocFlights.set(flightKey, promise);
    try {
        return await promise;
    } finally {
        if (parentDocFlights.get(flightKey) === promise) {
            parentDocFlights.delete(flightKey);
        }
    }
}

/**
 * Markdown 创建文档，返回文档块 ID（快速制卡/示例卡/报告落点）。
 * 父级逐级“先查后建”：已存在就复用，不存在才新建，避免重复的同名父文档让后续按路径建文档失败。
 * markdown 为空时视为容器文档（快速制卡、标记制卡、示例卡等），同路径并发走 single-flight 且已存在直接复用；
 * 带内容的文档（报告、导入）按 (notebook, fullPath) 串行护栏防竞争后新建。
 */
export const createDocWithMd = async (notebook: string, path: string, markdown: string): Promise<string | null> => {
    const parts = path.split("/").filter(Boolean);
    if (parts.length === 0) return null;
    if (parts[0] === "小驴闪卡") {
        const legacyRoot = await findDocIDByHPath(notebook, "/小驴闪卡");
        if (!legacyRoot) {
            for (const hubAlias of ["05-小驴闪卡", "05-小驴闪卡 · 记忆与复习", "06-小驴闪卡 (siyuan-lv-cards)"]) {
                const hubRoot = await findDocIDByHPath(notebook, `/${hubAlias}`);
                if (hubRoot) {
                    parts[0] = hubAlias;
                    break;
                }
            }
        }
    }
    const fullPath = `/${parts.join("/")}`;
    const flightKey = `${notebook}::${fullPath}`;

    const runCreate = async (): Promise<string | null> => {
        let parentID: string | undefined;
        let currentPath = "";
        for (const part of parts.slice(0, -1)) {
            currentPath += `/${part}`;
            parentID = (await ensureParentPathID(notebook, currentPath, parentID)) ?? undefined;
            if (!parentID) return null;
        }
        if (!markdown) {
            const existing = await findDocIDByHPath(notebook, fullPath);
            if (existing) return existing;
        }
        return createDocUnder(notebook, fullPath, markdown, parentID);
    };

    if (!markdown) {
        const active = containerDocFlights.get(flightKey);
        if (active) return active;
        const promise = runCreate();
        containerDocFlights.set(flightKey, promise);
        try {
            return await promise;
        } finally {
            if (containerDocFlights.get(flightKey) === promise) {
                containerDocFlights.delete(flightKey);
            }
        }
    }

    return withDocPathMutex(flightKey, runCreate);
};

/** 让内核立即提交待写入的 SQL 索引（刚写入的块否则要等内核下一次批量提交才查得到） */
export const flushTransaction = async (): Promise<void> => {
    await kernelPost<unknown>("/api/sqlite/flushTransaction", {});
};

/** 读块的原始 kramdown（未剥离 IAL） */
export const getBlockKramdown = async (id: string): Promise<string> => {
    const data = await kernelPost<{ kramdown?: string } | null>("/api/block/getBlockKramdown", { id });
    return String(data?.kramdown ?? "");
};

/**
 * 剥离块外部的独立 IAL 属性行（`{: ...}`），严格跳过围栏代码块（``` / ~~~）与多行公式块（$$），
 * 防止代码块或公式内部的字面量 `{: ...}` 行被误删。
 */
export function stripOuterIalLinesFenceAware(rawKramdown: string): string {
    const lines = String(rawKramdown ?? "").replace(/\r\n/g, "\n").split("\n");
    const out: string[] = [];
    let fenceChar: "`" | "~" | "$" | null = null;
    let fenceLen = 0;

    for (const line of lines) {
        const trimmed = line.trim();
        if (fenceChar === "$") {
            out.push(line);
            if (/^\$\$+\s*$/.test(trimmed)) {
                fenceChar = null;
                fenceLen = 0;
            }
            continue;
        }
        if (fenceChar === "`" || fenceChar === "~") {
            out.push(line);
            const closeMatch = trimmed.match(new RegExp(`^${fenceChar}{${fenceLen},}\\s*$`));
            if (closeMatch) {
                fenceChar = null;
                fenceLen = 0;
            }
            continue;
        }

        const openCode = line.match(/^\s{0,3}(`{3,}|~{3,})(.*)$/);
        if (openCode) {
            const ch = openCode[1][0] as "`" | "~";
            const len = openCode[1].length;
            const rest = openCode[2] ?? "";
            // 仅当后续同一行没有闭合反引号（如单行 ```inline```）时进入围栏代码块
            if (ch === "~" || !rest.includes(openCode[1])) {
                fenceChar = ch;
                fenceLen = len;
                out.push(line);
                continue;
            }
        }
        if (/^\$\$/.test(trimmed)) {
            out.push(line);
            // 单行 $$...$$ 自行闭合，仅多行 $$ 开启块级公式围栏
            if (!/^\$\$[\s\S]+\$\$$/.test(trimmed)) {
                fenceChar = "$";
                fenceLen = 2;
            }
            continue;
        }

        if (/^\{:\s*[^}]*\}$/.test(trimmed)) {
            continue;
        }
        out.push(line);
    }

    return out.join("\n").trim();
}

/** 读块的 kramdown 并去掉外层 IAL 属性行（保护围栏代码块与 $$ 公式内部内容），作为 SQL 索引不可用时的 markdown 兜底 */
export const getBlockMarkdown = async (id: string): Promise<string> => {
    const raw = await getBlockKramdown(id);
    return stripOuterIalLinesFenceAware(raw);
};

/** 在指定父块下追加块（快速制卡问答对） */
export const appendBlock = async (dataType: "markdown", data: string, parentID: string): Promise<string[]> => {
    // Both supported transaction response shapes are decoded, but writes are never replayed.
    // A transport failure can follow a committed append; switching endpoints would duplicate it.
            const body: any = await kernelPost("/api/block/appendBlock", { dataType, data, parentID });
            const ids: string[] = [];
            let sawOps = false;
            const collect = (ops: unknown) => {
                if (!Array.isArray(ops)) throw new Error("Invalid appendBlock transaction response");
                sawOps = true;
                for (const op of ops as Array<{ id?: unknown; action?: unknown }>) {
                    const id = typeof op?.id === "string" ? op.id.trim() : "";
                    const action = String(op?.action ?? "").toLowerCase();
                    // 只收集新增 insert 操作；事务里可能混有父块 update/updateAttrs，不能把目标块 ID 当新块
                    if (id && action.includes("insert")) ids.push(id);
                }
            };
            if (Array.isArray(body)) {
                for (const tx of body) {
                    if (tx?.doOperations !== undefined) collect(tx.doOperations);
                }
            } else if (body && typeof body === "object") {
                if (body.operations !== undefined) collect(body.operations);
                if (body.doOperations !== undefined) collect(body.doOperations);
                if (!sawOps && typeof body.id === "string" && body.id.trim()) ids.push(body.id.trim());
            } else {
                throw new Error("Invalid appendBlock response");
            }
            return [...new Set(ids)];
};

/** 读块自定义属性（遮挡数据存于 lv-occlusion 属性） */
export const getBlockAttrs = async (id: string): Promise<Record<string, string>> => {
    return await kernelRead<Record<string, string>>("/api/attr/getBlockAttrs", { id }) ?? {};
};

/** 批量读块属性（V2 卡片列表补题干用；3.9 内核自带 batchGetBlockAttrs）。 */
export const batchGetBlockAttrs = async (ids: string[]): Promise<Record<string, Record<string, string>>> => {
    const unique = [...new Set((ids ?? []).map(id => String(id ?? "").trim()).filter(Boolean))];
    if (unique.length === 0) return {};
    return await kernelRead<Record<string, Record<string, string>>>("/api/attr/batchGetBlockAttrs", { ids: unique }) ?? {};
};

/** Exact direct-child lookup; avoids relying on SQL index visibility after document creation. */
export const getChildBlocks = (id: string): Promise<Array<{ id: string; type: string }>> =>
    kernelRead<Array<{ id: string; type: string }>>("/api/block/getChildBlocks", { id });

/** BX-2 W2（v0.162.0）：更新块内容（markdown）。非 0 抛错，成功返回 true */
export const updateBlock = async (dataType: "markdown", data: string, id: string): Promise<boolean> => {
    await kernelPost<unknown>("/api/block/updateBlock", { dataType, data, id });
    return true;
};

/** 读块 DOM（AQ-20 统一入口）：非 0/字段缺失抛错，调用方 catch 后保留旧卡面 */
export const getBlockDOM = async (id: string): Promise<string> => {
    return dataStr(await kernelRead<Record<string, unknown>>("/api/block/getBlockDOM", { id }), "dom");
};

/** 读文档/标题上下文 HTML（v3.8.12 NodeHeading 闪卡拉取后续答案块用） */
export const getDoc = async (id: string, mode = 0, size = 100): Promise<{ content?: string; rootID?: string; id?: string } | null> => {
    return await kernelRead<{ content?: string; rootID?: string; id?: string } | null>("/api/filetree/getDoc", {
        id,
        mode,
        size,
        index: 0,
        query: "",
    });
};

/** 展开或折叠块（v3.8.12 折叠标题卡按需展开用）；内核没有 setFold，按值分派两个端点。 */
export const setBlockFold = async (id: string, fold: 0 | 1): Promise<void> => {
    await kernelPost<unknown>(fold === 1 ? "/api/block/foldBlock" : "/api/block/unfoldBlock", { id });
};

/** 写块自定义属性（支持传入 null 彻底移除指定自定义属性键） */
export const setBlockAttrs = async (id: string, attrs: Record<string, string | null>): Promise<void> => {
    await kernelPost<unknown>("/api/attr/setBlockAttrs", { id, attrs });
};

/** 物理删除笔记块（高危操作）：非 0 抛错，成功返回 true */
export const deleteBlock = async (id: string): Promise<boolean> => {
    await kernelPost<unknown>("/api/block/deleteBlock", { id });
    return true;
};

/** 导出文档为 Markdown（AI 向导「当前文档」源） */
export const exportMdContent = async (id: string): Promise<{ hPath: string; content: string }> => {
    const d = (await kernelRead<Record<string, unknown>>("/api/export/exportMdContent", { id })) ?? {};
    return { hPath: String(d.hPath ?? ""), content: String(d.content ?? "") };
};

/** SQL 查询（只读；AI 向导笔记本范围源用） */
export const sqlQuery = async (stmt: string): Promise<Record<string, unknown>[]> => {
    return (await kernelRead<Record<string, unknown>[]>("/api/query/sql", { stmt })) ?? [];
};

export interface DocSearchHit {
    /** 文档块 ID */
    id: string;
    /** 文档标题（标题为空时回退到路径末段，再回退到 ID） */
    title: string;
    /** 人类可读路径，如 /学习/细胞生物学 */
    hPath: string;
    /** 所属笔记本；内核文档检索接口不返回时为空 */
    notebookID?: string;
}

export const DOC_SEARCH_DEFAULT_LIMIT = 20;
const DOC_SEARCH_MAX_LIMIT = 50;

function normalizeDocSearchLimit(limit: unknown): number {
    const n = Number(limit);
    if (!Number.isFinite(n)) return DOC_SEARCH_DEFAULT_LIMIT;
    return Math.min(DOC_SEARCH_MAX_LIMIT, Math.max(1, Math.trunc(n)));
}

function docTitleFromPath(hPath: string, fallbackID: string): string {
    const leaf = String(hPath ?? "").split("/").filter(Boolean).pop() ?? "";
    return leaf.replace(/\.sy$/i, "").trim() || fallbackID;
}

function mapDocHitsFromRows(rows: Record<string, unknown>[], limit: number): DocSearchHit[] {
    const out: DocSearchHit[] = [];
    const seen = new Set<string>();
    for (const row of rows) {
        const id = String(row.id ?? "").trim();
        if (!isValidSiyuanBlockId(id) || seen.has(id)) continue;
        const hPath = String(row.hpath ?? row.hPath ?? "").trim();
        const title = String(row.content ?? "").split("\n")[0].trim() || docTitleFromPath(hPath, id);
        const notebookID = String(row.box ?? "").trim();
        out.push(notebookID ? { id, title, hPath, notebookID } : { id, title, hPath });
        seen.add(id);
        if (out.length >= limit) break;
    }
    return out;
}

/**
 * 检索文档（快速制卡「来源笔记」选择器）。
 * 有关键词时优先走内核文档检索，结果为空或接口不可用时回退 SQL（同时匹配标题与路径/正文）；
 * 关键词为空时直接按最近更新返回文档，避免把整库文档树拉进弹窗。
 */
export const searchDocs = async (keyword: string, limit?: number): Promise<DocSearchHit[]> => {
    const max = normalizeDocSearchLimit(limit);
    const raw = String(keyword ?? "").trim();
    if (raw) {
        try {
            const items = await kernelRead<Array<{ path?: string; hPath?: string }> | null>(
                "/api/filetree/searchDocs",
                { k: raw },
            );
            const hits: DocSearchHit[] = [];
            const seen = new Set<string>();
            for (const item of items ?? []) {
                const path = String(item?.path ?? "").trim();
                const id = path.split("/").filter(Boolean).pop()?.replace(/\.sy$/i, "") ?? "";
                if (!isValidSiyuanBlockId(id) || seen.has(id)) continue;
                const hPath = String(item?.hPath ?? "").trim();
                hits.push({ id, title: docTitleFromPath(hPath, id), hPath });
                seen.add(id);
                if (hits.length >= max) break;
            }
            if (hits.length > 0) return hits;
        } catch (error) {
            console.warn("[siyuan-lv-cards] 文档检索接口不可用，回退 SQL", error);
        }
    }

    // LIKE 通配符与外层引号统一处理：用户输入按字面量匹配，避免 %/_ 扩大范围或 SQL 语法错误。
    const safe = raw.replace(/'/g, "''").replace(/[%_\\]/g, "").replace(/[\u0000-\u001f]/g, " ");
    const where = safe
        ? `WHERE type = 'd' AND (content LIKE '%${safe}%' OR hpath LIKE '%${safe}%')`
        : "WHERE type = 'd'";
    try {
        const rows = await sqlQuery(
            `SELECT id, content, hpath, box FROM blocks ${where} ORDER BY updated DESC LIMIT ${max}`,
        );
        return mapDocHitsFromRows(rows, max);
    } catch (error) {
        console.warn("[siyuan-lv-cards] 文档检索 SQL 回退失败", error);
        return [];
    }
};

export interface AssetProbeResult {
    /** 明确由宿主确认存在的本地资源。 */
    present: string[];
    /** 明确由 statAsset 返回 code=1 判定缺失的本地资源。 */
    missing: string[];
    /** 超时、权限、未知响应等无法判定的资源；调用方不得把它们当成损坏。 */
    unknown: string[];
}

/**
 * 只读检查一批本地媒体引用。
 *
 * statAsset 对不存在资源使用 code=1（而普通 kernelRead 会把非 0 直接抛错），
 * 因此这里保留响应码并把权限/网络/宿主差异降级为 unknown，避免维护扫描误报。
 */
export const probeAssetRefs = async (refs: string[], concurrency = 4): Promise<AssetProbeResult> => {
    const unique = [...new Set(refs.map(ref => String(ref ?? "").trim()).filter(Boolean))];
    const out: AssetProbeResult = { present: [], missing: [], unknown: [] };
    let cursor = 0;
    const worker = async () => {
        while (cursor < unique.length) {
            const index = cursor++;
            const rawPath = unique[index];
            const path = rawPath.replace(/^\/+(?=assets\/)/i, "");
            // statAsset only accepts workspace asset paths (or file URLs). The
            // parser deliberately keeps other relative references for display,
            // but they are not safe to label missing without document context.
            if (!/^assets\//i.test(path)) {
                out.unknown.push(rawPath);
                continue;
            }
            try {
                const response = await withTimeout(fetchSyncPost("/api/asset/statAsset", { path }), SIYUAN_API_TIMEOUT_MS, "/api/asset/statAsset");
                const code = Number((response as { code?: unknown } | null)?.code);
                if (code === 0) out.present.push(rawPath);
                else if (code === 1) out.missing.push(rawPath);
                else out.unknown.push(rawPath);
            } catch {
                out.unknown.push(rawPath);
            }
        }
    };
    const workers = Array.from({ length: Math.min(Math.max(1, concurrency), unique.length || 1) }, () => worker());
    await Promise.all(workers);
    out.present.sort();
    out.missing.sort();
    out.unknown.sort();
    return out;
};

export interface BlockDocInfo {
    rootID: string;
    notebookID: string;
}

/** 块 → 文档归属映射（AQ-12 文档维度）：分块 IN 查询，查不到的块不在 Map 中（缺失口径） */
export const getBlockDocMap = async (blockIDs: string[]): Promise<Map<string, BlockDocInfo>> => {
    const out = new Map<string, BlockDocInfo>();
    const chunks = Array.from({ length: Math.ceil(blockIDs.length / SQL_QUERY_CHUNK_SIZE) }, (_, index) =>
        blockIDs.slice(index * SQL_QUERY_CHUNK_SIZE, (index + 1) * SQL_QUERY_CHUNK_SIZE),
    );
    const rowsByChunk = await mapChunksOrdered(chunks, chunkIDs => {
        const chunk = chunkIDs.map(id => `'${id.replace(/'/g, "''")}'`).join(",");
        return sqlQuery(`SELECT id, root_id, box FROM blocks WHERE id IN (${chunk}) LIMIT ${chunkIDs.length}`);
    }, SQL_QUERY_CONCURRENCY);
    for (const rows of rowsByChunk) {
        for (const r of rows) {
            out.set(String(r.id), { rootID: String(r.root_id ?? ""), notebookID: String(r.box ?? "") });
        }
    }
    return out;
};

/** 文档 ID → 标题（根块 content 首行；空标题由调用方回退展示文档 ID） */
export const getDocTitles = async (docIDs: string[]): Promise<Map<string, string>> => {
    const out = new Map<string, string>();
    const chunks = Array.from({ length: Math.ceil(docIDs.length / SQL_QUERY_CHUNK_SIZE) }, (_, index) =>
        docIDs.slice(index * SQL_QUERY_CHUNK_SIZE, (index + 1) * SQL_QUERY_CHUNK_SIZE),
    );
    const rowsByChunk = await mapChunksOrdered(chunks, chunkIDs => {
        const chunk = chunkIDs.map(id => `'${id.replace(/'/g, "''")}'`).join(",");
        return sqlQuery(`SELECT id, content FROM blocks WHERE id IN (${chunk}) LIMIT ${chunkIDs.length}`);
    }, SQL_QUERY_CONCURRENCY);
    for (const rows of rowsByChunk) {
        for (const r of rows) {
            out.set(String(r.id), String(r.content ?? "").split("\n")[0].trim());
        }
    }
    return out;
};

/** 思源内核版本号（自诊断用） */
export const kernelVersion = async (): Promise<string> => {
    return String(await kernelRead<unknown>("/api/system/version", {}) ?? "?");
};

/** 读取小驴考试插件配置（若已安装），用于考期感知联动 */
export const getExamPluginConfig = async (): Promise<{ examDate?: string } | null> => {
    try {
        const res = await kernelRead<any>("/api/file/getFile", { path: "/data/storage/petal/siyuan-exam/config.json" });
        if (res && typeof res === "object") {
            return res;
        }
        if (typeof res === "string") {
            return JSON.parse(res);
        }
    } catch (error) {
        // 跨插件私有配置读取失败属预期降级（未安装/未首次保存/格式变化），
        // 返回值保持 null；仅记录可诊断日志，避免静默吞错。
        console.warn("[siyuan-lv-cards] 读取小驴考试配置失败，考期联动按未配置处理", error);
    }
    return null;
};

/** 移动端按 docId 打开原笔记（AX-8：经 src/api 收口，兼容 3.8.4–3.8.10+） */
export function canOpenMobileFile(): boolean {
    return typeof (siyuanNs as Record<string, unknown>).openMobileFileById === "function";
}

export function openMobileFile(app: unknown, id: string): void {
    const fn = (siyuanNs as Record<string, unknown>).openMobileFileById;
    if (typeof fn === "function") {
        (fn as (a: unknown, docId: string) => void)(app, id);
    }
}

/** 创建只读/嵌入 Protyle 实例（AX-8：经 src/api 收口，避免 UI 层直接从 "siyuan" 导入 Protyle） */
export function createSiYuanProtyle(app: unknown, container: HTMLElement, options: Record<string, unknown>): any {
    const ProtyleClass = (siyuanNs as Record<string, unknown>)?.Protyle
        || (window as any).__lvSiyuan?.Protyle
        || (window as any).siyuan?.Protyle
        || (window as any).Protyle;
    if (!app || typeof ProtyleClass !== "function") {
        return null;
    }
    return new (ProtyleClass as new (app: unknown, element: HTMLElement, options: Record<string, unknown>) => any)(app, container, options);
}

/** 读取当前打开的编辑器列表（AX-8：经 src/api 收口，UI 层不直接导入 "siyuan" 的 getAllEditor） */
export function getAllEditors(): any[] {
    const fn = (siyuanNs as Record<string, unknown>).getAllEditor;
    if (typeof fn !== "function") {
        return [];
    }
    try {
        return ((fn as () => any[])() ?? []) as any[];
    } catch {
        return [];
    }
}

/**
 * 直接调用思源内核原生 /api/block/getBlockBreadcrumb 获取块的大纲面包屑路径（0ms 极速且自带自顶向下树）
 */
export async function fetchKernelBlockBreadcrumbs(blockId: string): Promise<HeadingNode[]> {
    if (!blockId) return [];
    try {
        const resp = await kernelRead<Array<{ id: string; name: string; type: string; subType: string }>>(
            "/api/block/getBlockBreadcrumb",
            { id: blockId }
        );
        if (!Array.isArray(resp)) return [];
        return resp
            .filter(node => node && (node.type === "h" || node.type === "d"))
            .map(node => ({
                id: node.id,
                level: parseHeadingLevel(node.subType),
                title: cleanTitleText(node.name),
                sort: 0,
            }));
    } catch (e) {
        console.warn("[siyuan-lv-cards] fetchKernelBlockBreadcrumbs 失败，退回兜底", e);
        return [];
    }
}

