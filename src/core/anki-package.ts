import { sanitizeLvUserError } from "@/libs/lv-notice-kit";
/**
 * Anki .apkg/.colpkg 解析器（M1 纯模块，docs/39 §3 立项批准）。
 *
 * 零 npm 依赖：ZIP 中央目录自研解析（stored + deflate，node:zlib inflateRaw）；
 * SQLite 读取经注入适配器（Node 侧用 node:sqlite，Electron 渲染端的接入方式由 M3 决策），
 * 本模块只负责：包结构校验、media 清单解析、行→域对象映射与宽容清洗。
 *
 * 原则（docs/38 P2-1）：解析损失如实记入 issues（损失报告素材），绝不静默丢弃；
 * 调度历史（revlog）只读取计数，导入的历史展示不冒充本插件调度记录（ADR-3）。
 */
/**
 * Anki 导入只在可提供 Node 能力的思源桌面宿主中启用。
 * 这里不能静态 import node:zlib：Vite 会把 Node 内置模块替换为空对象，
 * 导致浏览器构建虽然能加载，但遇到常见的 deflate ZIP 条目时才在运行期崩溃。
 * 通过宿主注入的 require 延迟获取 zlib，浏览器包仍可安全加载，桌面端保持同步解析。
 */
export function inflateRaw(bytes: Uint8Array): Uint8Array {
    const req = (globalThis as Record<string, unknown>).require;
    if (typeof req !== "function") {
        throw new Error("apkg: 当前环境不支持 deflate 解压（需要思源桌面版）");
    }
    const zlib = (req as (name: string) => unknown)("node:zlib") as {
        inflateRawSync?: (input: Uint8Array) => Uint8Array;
    };
    if (typeof zlib?.inflateRawSync !== "function") {
        throw new Error("apkg: 宿主缺少 node:zlib.inflateRawSync");
    }
    return new Uint8Array(zlib.inflateRawSync(bytes));
}

function resolveNodeZlibInflateRawSync(): ((input: Uint8Array) => Uint8Array) | null {
    const req = (globalThis as Record<string, unknown>).require;
    if (typeof req === "function") {
        try {
            const zlib = (req as (name: string) => unknown)("node:zlib") as {
                inflateRawSync?: (input: Uint8Array) => Uint8Array;
            };
            if (typeof zlib?.inflateRawSync === "function") {
                return zlib.inflateRawSync;
            }
        } catch {
            // 继续尝试 process.getBuiltinModule
        }
    }
    const proc = (globalThis as unknown as { process?: { getBuiltinModule?: (id: string) => any } }).process;
    const getBuiltin = proc?.getBuiltinModule;
    if (typeof getBuiltin === "function") {
        try {
            const zlib = getBuiltin("node:zlib") as { inflateRawSync?: (input: Uint8Array) => Uint8Array } | null;
            if (typeof zlib?.inflateRawSync === "function") {
                return zlib.inflateRawSync;
            }
        } catch {
            return null;
        }
    }
    return null;
}

/**
 * 跨端异步解压：优先保留桌面 node:zlib 同步能力；无 require 或 zlib 不可用时退化到
 * Web 标准 DecompressionStream("deflate-raw")（移动端/浏览器渲染端可用）。
 */
export async function inflateRawAsync(bytes: Uint8Array): Promise<Uint8Array> {
    const syncInflate = resolveNodeZlibInflateRawSync();
    if (syncInflate) {
        return new Uint8Array(syncInflate(bytes));
    }
    const DecompressionStreamCtor = (globalThis as unknown as {
        DecompressionStream?: new (format: string) => {
            readable: { getReader(): { read(): Promise<{ done: boolean; value?: Uint8Array | ArrayBuffer }> } };
            writable: { getWriter(): { write(chunk: Uint8Array): Promise<void>; close(): Promise<void> } };
        };
    }).DecompressionStream;
    if (typeof DecompressionStreamCtor === "function") {
        try {
            const stream = new DecompressionStreamCtor("deflate-raw");
            const reader = stream.readable.getReader();
            const chunks: Uint8Array[] = [];
            let total = 0;
            const readAll = (async () => {
                for (;;) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    const chunk = value instanceof Uint8Array ? value : new Uint8Array(value ?? new ArrayBuffer(0));
                    chunks.push(chunk);
                    total += chunk.length;
                }
            })();
            const writer = stream.writable.getWriter();
            await writer.write(bytes);
            await writer.close();
            await readAll;
            const out = new Uint8Array(total);
            let offset = 0;
            for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.length; }
            return out;
        } catch (err) {
            throw new Error(`apkg: DecompressionStream(deflate-raw) 解压失败：${sanitizeLvUserError(err)}`);
        }
    }
    throw new Error("apkg: 当前环境不支持 deflate 解压（需要 node:zlib 或 DecompressionStream('deflate-raw')）");
}

// T-W2-06：Anki 2.1.50+ anki21b 与新版 media 使用 zstd 压缩。同步路径优先复用已加载的
// anki-zstd 懒 chunk 或宿主 node:zlib；异步路径默认按需加载 anki-zstd 懒 chunk（fzstd 纯 JS，
// 浏览器可用），保证 fzstd 永不进入主包。
export type AnkiZstdDecoder = (data: Uint8Array) => Uint8Array | Promise<Uint8Array>;

function zstdDecompressSync(data: Uint8Array): Uint8Array {
    const pre = typeof window !== "undefined"
        ? (window as unknown as { __lvChunks?: { "siyuan-lv-cards:anki-zstd"?: { decompress?: (b: Uint8Array) => Uint8Array } } }).__lvChunks?.["siyuan-lv-cards:anki-zstd"]
        : undefined;
    if (typeof pre?.decompress === "function") {
        try {
            return new Uint8Array(pre.decompress(data));
        } catch {
            throw new Error("apkg: zstd 解压失败（collection.anki21b/media 数据损坏）");
        }
    }
    const req = (globalThis as Record<string, unknown>).require;
    if (typeof req === "function") {
        let zlib: { zstdDecompressSync?: (input: Uint8Array) => Uint8Array } | null = null;
        try {
            zlib = (req as (name: string) => unknown)("node:zlib") as { zstdDecompressSync?: (input: Uint8Array) => Uint8Array };
        } catch {
            zlib = null;
        }
        if (typeof zlib?.zstdDecompressSync === "function") {
            try {
                return new Uint8Array(zlib.zstdDecompressSync(data));
            } catch {
                throw new Error("apkg: zstd 解压失败（collection.anki21b/media 数据损坏）");
            }
        }
    }
    const proc = (globalThis as unknown as { process?: { getBuiltinModule?: (id: string) => any } }).process;
    const getBuiltin = proc?.getBuiltinModule;
    let builtin: { zstdDecompressSync?: (input: Uint8Array) => Uint8Array } | null = null;
    if (typeof getBuiltin === "function") {
        try { builtin = getBuiltin("node:zlib"); } catch { builtin = null; }
    }
    if (typeof builtin?.zstdDecompressSync === "function") {
        try {
            return new Uint8Array(builtin.zstdDecompressSync(data));
        } catch {
            throw new Error("apkg: zstd 解压失败（collection.anki21b/media 数据损坏）");
        }
    }
    throw new Error("apkg: 当前环境不支持 zstd 解压（Anki 2.1.50+ collection.anki21b），请使用跨端异步导入");
}

async function zstdDecompressAsync(data: Uint8Array, decoder?: AnkiZstdDecoder): Promise<Uint8Array> {
    try {
        if (decoder) return await decoder(data);
        const loaders = await import("@/bootstrap/chunk-loaders");
        const mod = await loaders.loadAnkiZstdModule();
        return mod.decompress(data);
    } catch (err) {
        if (err instanceof Error && /zstd 解压失败|不支持 zstd/.test(err.message)) throw err;
        throw new Error("apkg: zstd 解压失败（collection.anki21b/media 数据损坏或懒分包不可用）");
    }
}

function needsZstdDecode(entry: ZipEntry): boolean {
    return (entry.name === "collection.anki21b" || entry.name === "media") && isZstdFramed(entry.data);
}

function validateZstdDecoded(entry: ZipEntry, data: Uint8Array): ZipEntry {
    const sqliteHeader = "SQLite format 3\0";
    const isSqlite = data.length >= sqliteHeader.length
        && Array.from(sqliteHeader).every((ch, i) => data[i] === ch.charCodeAt(0));
    if (data.length === 0 || (entry.name === "collection.anki21b" && !isSqlite)) {
        throw new Error(`apkg: zstd 解压失败（${entry.name} 数据损坏或为空）`);
    }
    return { name: entry.name, data };
}

function hydrateZstdEntriesSync(entries: ZipEntry[]): ZipEntry[] {
    return entries.map(entry => needsZstdDecode(entry) ? validateZstdDecoded(entry, zstdDecompressSync(entry.data)) : entry);
}

async function hydrateZstdEntriesAsync(entries: ZipEntry[], decoder?: AnkiZstdDecoder): Promise<ZipEntry[]> {
    const out: ZipEntry[] = [];
    for (const entry of entries) {
        out.push(needsZstdDecode(entry)
            ? validateZstdDecoded(entry, await zstdDecompressAsync(entry.data, decoder))
            : entry);
    }
    return out;
}

// ---------- ZIP 读取 ----------

export interface ZipEntry {
    name: string;
    data: Uint8Array;
}

/** 解包 ZIP（读 EOCD + 中央目录；支持 stored/deflate，其余方法记入不支持） */
export function readZipEntries(bytes: Uint8Array): { entries: ZipEntry[]; unsupported: string[] } {
    const u16 = (o: number) => bytes[o]! | (bytes[o + 1]! << 8);
    const u32 = (o: number) => (bytes[o]! | (bytes[o + 1]! << 8) | (bytes[o + 2]! << 16) | (bytes[o + 3]! << 24)) >>> 0;
    let eocd = -1;
    const minEocd = Math.max(0, bytes.length - 22 - 65535);
    for (let i = bytes.length - 22; i >= minEocd; i--) {
        if (u32(i) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error("apkg: ZIP 结束记录未找到（不是有效的 .apkg/.colpkg 文件）");
    const count = u16(eocd + 10);
    let off = u32(eocd + 16);
    const entries: ZipEntry[] = [];
    const unsupported: string[] = [];
    const decoder = new TextDecoder();
    for (let i = 0; i < count; i++) {
        if (off + 46 > bytes.length || u32(off) !== 0x02014b50) throw new Error("apkg: 中央目录损坏");
        const method = u16(off + 10);
        const compSize = u32(off + 20);
        const nameLen = u16(off + 28);
        const extraLen = u16(off + 30);
        const commentLen = u16(off + 32);
        const lho = u32(off + 42);
        const name = decoder.decode(bytes.subarray(off + 46, off + 46 + nameLen));
        // 本地头的名字/extra 长度可能与中央目录不同，数据偏移以本地头为准
        const lNameLen = u16(lho + 26);
        const lExtraLen = u16(lho + 28);
        const dataStart = lho + 30 + lNameLen + lExtraLen;
        if (method === 0) {
            entries.push({ name, data: bytes.slice(dataStart, dataStart + compSize) });
        } else if (method === 8) {
            entries.push({ name, data: inflateRaw(bytes.subarray(dataStart, dataStart + compSize)) });
        } else {
            unsupported.push(name);
        }
        off += 46 + nameLen + extraLen + commentLen;
    }
    return { entries, unsupported };
}

/** 跨端异步版 ZIP 解包：deflate 经 inflateRawAsync（桌面 node:zlib → Web DecompressionStream）。 */
export async function readZipEntriesAsync(bytes: Uint8Array): Promise<{ entries: ZipEntry[]; unsupported: string[] }> {
    const u16 = (o: number) => bytes[o]! | (bytes[o + 1]! << 8);
    const u32 = (o: number) => (bytes[o]! | (bytes[o + 1]! << 8) | (bytes[o + 2]! << 16) | (bytes[o + 3]! << 24)) >>> 0;
    let eocd = -1;
    const minEocd = Math.max(0, bytes.length - 22 - 65535);
    for (let i = bytes.length - 22; i >= minEocd; i--) {
        if (u32(i) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error("apkg: ZIP 结束记录未找到（不是有效的 .apkg/.colpkg 文件）");
    const count = u16(eocd + 10);
    let off = u32(eocd + 16);
    const entries: ZipEntry[] = [];
    const unsupported: string[] = [];
    const decoder = new TextDecoder();
    for (let i = 0; i < count; i++) {
        if (off + 46 > bytes.length || u32(off) !== 0x02014b50) throw new Error("apkg: 中央目录损坏");
        const method = u16(off + 10);
        const compSize = u32(off + 20);
        const nameLen = u16(off + 28);
        const extraLen = u16(off + 30);
        const commentLen = u16(off + 32);
        const lho = u32(off + 42);
        const name = decoder.decode(bytes.subarray(off + 46, off + 46 + nameLen));
        const lNameLen = u16(lho + 26);
        const lExtraLen = u16(lho + 28);
        const dataStart = lho + 30 + lNameLen + lExtraLen;
        if (method === 0) {
            entries.push({ name, data: bytes.slice(dataStart, dataStart + compSize) });
        } else if (method === 8) {
            entries.push({ name, data: await inflateRawAsync(bytes.subarray(dataStart, dataStart + compSize)) });
        } else {
            unsupported.push(name);
        }
        off += 46 + nameLen + extraLen + commentLen;
    }
    return { entries, unsupported };
}

/** media 清单（apkg 内 "media" 文件）：{"0":"图片.png", ...} → 有序文件名列表 */
export function parseMediaManifest(entries: ZipEntry[]): { media: string[]; issue?: string } {
    const manifest = entries.find(e => e.name === "media");
    if (!manifest) return { media: [], issue: "media 清单缺失（包可能不含媒体或为旧版 colpkg）" };
    try {
        const parsed = JSON.parse(new TextDecoder().decode(manifest.data)) as Record<string, string>;
        const keys = Object.keys(parsed).sort((a, b) => Number(a) - Number(b));
        const missing = keys.filter(k => !entries.some(e => e.name === k));
        return {
            media: keys.map(k => String(parsed[k])),
            ...(missing.length
                ? { issue: `media 清单引用的条目缺失：${missing.map(k => `${k}(${String(parsed[k])})`).join("、")}` }
                : {}),
        };
    } catch {
        return { media: [], issue: "media 清单不是合法 JSON（包损坏）" };
    }
}

// ---------- SQLite 注入适配器与行映射 ----------

/** SQLite 读取适配器：调用方提供打开方式（Node=node:sqlite；Electron 接入 M3 决策） */
export interface SqliteAdapter {
    all(sql: string, params?: unknown[]): unknown[];
}

export interface AnkiModel {
    id: string;
    name: string;
    fieldNames: string[];
    templateNames: string[];
}

export interface AnkiDeck {
    id: string;
    name: string;
}

export interface AnkiNote {
    guid: string;
    modelId: string;
    tags: string[];
    /** \x1f 拆分后的字段值（顺序=模型字段顺序） */
    fields: string[];
    sortField: string;
    mod: number;
}

export interface AnkiCard {
    id: string;
    noteGuid: string;
    deckId: string;
    ord: number;
    /** Anki 卡片类型：0=new 1=learning 2=review 3=relearning */
    type: number;
    queue: number;
    due: number;
    ivl: number;
    factor: number;
    reps: number;
    lapses: number;
}

export interface AnkiPackage {
    /** collection.anki2=apkg（旧导出）；collection.anki21=新版格式 */
    kind: "apkg" | "colpkg";
    models: AnkiModel[];
    decks?: AnkiDeck[];
    notes: AnkiNote[];
    cards: AnkiCard[];
    revlogCount: number;
    media: string[];
    /** 结构问题清单（损失报告素材）：缺表/字段缺失/JSON 损坏/未知模型等 */
    issues: string[];
}

const str = (v: unknown) => (typeof v === "string" ? v : v == null ? "" : String(v));
const num = (v: unknown) => (typeof v === "number" ? v : Number(v) || 0);

function safeJsonParse(text: string): { value: unknown; issue?: string } {
    try {
        return { value: JSON.parse(text) };
    } catch {
        return { value: null, issue: "JSON 解析失败" };
    }
}

/** col.models JSON（id → {name, flds:[{name}], tmpls:[{name}]}）→ 模型清单 */
export function parseModelsJson(raw: unknown): { models: AnkiModel[]; issue?: string } {
    if (raw == null) return { models: [], issue: "col.models 缺失（无法映射字段名）" };
    const { value, issue } = safeJsonParse(typeof raw === "string" ? raw : String(raw));
    if (value == null) return { models: [], issue: `col.models ${issue ?? ""}` };
    const models: AnkiModel[] = [];
    for (const [id, m] of Object.entries(value as Record<string, any>)) {
        models.push({
            id,
            name: str(m?.name) || `模型 ${id}`,
            fieldNames: Array.isArray(m?.flds) ? m.flds.map((f: any) => str(f?.name)) : [],
            templateNames: Array.isArray(m?.tmpls) ? m.tmpls.map((t: any) => str(t?.name)) : [],
        });
    }
    return { models };
}

/** col.decks JSON（id → {name}）→ 卡组清单（保留 `::` 层级路径） */
export function parseDecksJson(raw: unknown): { decks: AnkiDeck[]; issue?: string } {
    if (raw == null) return { decks: [] };
    const { value, issue } = safeJsonParse(typeof raw === "string" ? raw : String(raw));
    if (value == null) return { decks: [], issue: `col.decks ${issue ?? ""}` };
    const decks: AnkiDeck[] = [];
    for (const [id, d] of Object.entries(value as Record<string, any>)) {
        const name = str(d?.name).trim();
        if (name) {
            decks.push({ id, name });
        }
    }
    return { decks };
}

/** notes 行 → 域对象（flds 按 \x1f 拆分；tags 空格分隔去重） */
export function mapNoteRow(row: Record<string, unknown>, knownModelIds: Set<string>): { note: AnkiNote; issue?: string } {
    const fields = str(row.flds).split("\x1f");
    const modelId = str(row.mid);
    const tags = [...new Set(str(row.tags).split(/\s+/).filter(Boolean))];
    const note: AnkiNote = {
        guid: str(row.guid),
        modelId,
        tags,
        fields,
        sortField: fields[0] ?? "",
        mod: num(row.mod),
    };
    let issue: string | undefined;
    if (!note.guid) issue = `note(id=${row.id}) 缺 guid`;
    else if (!knownModelIds.has(modelId)) issue = `note(guid=${note.guid}) 引用未知模型 ${modelId}`;
    return { note, issue };
}

/** cards 行 → 域对象（type/queue 宽容：越界值原样保留，损失报告里如实呈现） */
export function mapCardRow(row: Record<string, unknown>, guidByNoteId: Map<string, string>): { card: AnkiCard; issue?: string } {
    const noteId = str(row.nid);
    const card: AnkiCard = {
        id: str(row.id),
        noteGuid: guidByNoteId.get(noteId) ?? "",
        deckId: str(row.did),
        ord: num(row.ord),
        type: num(row.type),
        queue: num(row.queue),
        due: num(row.due),
        ivl: num(row.ivl),
        factor: num(row.factor),
        reps: num(row.reps),
        lapses: num(row.lapses),
    };
    let issue: string | undefined;
    if (!card.noteGuid) issue = `card(id=${card.id}) 的 note(id=${noteId}) 不存在（孤儿卡）`;
    return { card, issue };
}

const ZSTD_MAGIC = [0x28, 0xb5, 0x2f, 0xfd] as const;

function isZstdFramed(data: Uint8Array | undefined): boolean {
    return Boolean(data && data.length >= ZSTD_MAGIC.length && ZSTD_MAGIC.every((b, i) => data[i] === b));
}

function parseAnkiEntries(entries: ZipEntry[], unsupported: string[], openSqlite: (dbBytes: Uint8Array) => SqliteAdapter): AnkiPackage {
    // 仍有未解压的 zstd 数据（未走同步解码器/异步懒包）时 fail-closed，绝不落到占位库或误报坏 JSON。
    const hasZstdFormat = unsupported.includes("collection.anki21b")
        || entries.some(e => (e.name === "collection.anki21b" || e.name === "media") && isZstdFramed(e.data));
    if (hasZstdFormat) throw new Error("apkg: collection.anki21b/media 仍为未解压的 zstd 数据，请使用异步导入或加载 anki-zstd 懒分包");

    const issues: string[] = unsupported.map(n => `条目 ${n} 使用了不支持的压缩方法，已跳过`);
    // 现代 .apkg 会同时带 collection.anki2（旧版占位）与 collection.anki21/anki21b（真库）：优先新版。
    const collection = entries.find(e => e.name === "collection.anki21b")
        ?? entries.find(e => e.name === "collection.anki21")
        ?? entries.find(e => e.name === "collection.anki2");
    if (!collection) throw new Error("apkg: 未找到 collection.anki2/anki21（不是 Anki 导出包）");
    // 有旧版占位 anki2 的现代 .apkg 不能因选了 anki21 就被判成 colpkg；仅 anki21（无占位）沿用旧识别。
    const kind: "apkg" | "colpkg" = entries.some(e => e.name === "collection.anki2") ? "apkg" : "colpkg";

    const { media, issue: mediaIssue } = parseMediaManifest(entries);
    if (mediaIssue) issues.push(mediaIssue);

    const db = openSqlite(collection.data);
    const issuesIn = (r: { issue?: string }) => { if (r.issue) issues.push(r.issue); };

    // 模型（col 表首行的 models JSON）
    let models: AnkiModel[] = [];
    try {
        const colRow = db.all("SELECT models FROM col LIMIT 1")[0] as Record<string, unknown> | undefined;
        const parsed = parseModelsJson(colRow ? colRow.models : null);
        models = parsed.models;
        issuesIn(parsed);
    } catch (e) {
        issues.push(`col 表读取失败：${sanitizeLvUserError(e)}`);
    }
    let decks: AnkiDeck[] = [];
    try {
        const deckRow = db.all("SELECT decks FROM col LIMIT 1")[0] as Record<string, unknown> | undefined;
        const parsedDecks = parseDecksJson(deckRow ? deckRow.decks : null);
        decks = parsedDecks.decks;
        issuesIn(parsedDecks);
    } catch {
        // 兼容未包含 decks 列的极简桩库
    }
    const knownModelIds = new Set(models.map(m => m.id));

    // notes
    const notes: AnkiNote[] = [];
    const guidByNoteId = new Map<string, string>();
    try {
        for (const row of db.all("SELECT id, guid, mid, mod, tags, flds FROM notes") as Record<string, unknown>[]) {
            const r = mapNoteRow(row, knownModelIds);
            if (r.note) notes.push(r.note);
            if (row.id !== undefined && row.guid !== undefined) {
                guidByNoteId.set(str(row.id), str(row.guid));
            }
            issuesIn(r);
        }
    } catch (e) {
        issues.push(`notes 表读取失败：${sanitizeLvUserError(e)}`);
    }

    // cards
    const cards: AnkiCard[] = [];
    try {
        for (const row of db.all("SELECT id, nid, did, ord, type, queue, due, ivl, factor, reps, lapses FROM cards") as Record<string, unknown>[]) {
            const r = mapCardRow(row, guidByNoteId);
            if (r.card) cards.push(r.card);
            issuesIn(r);
        }
    } catch (e) {
        issues.push(`cards 表读取失败：${sanitizeLvUserError(e)}`);
    }

    // revlog：M1 只取计数（历史展示不冒充本插件调度，ADR-3）
    let revlogCount = 0;
    try {
        const row = db.all("SELECT COUNT(*) AS n FROM revlog")[0] as Record<string, unknown> | undefined;
        revlogCount = num(row?.n);
    } catch {
        issues.push("revlog 表不可读（复习历史不计入）");
    }

    return { kind, models, decks, notes, cards, revlogCount, media, issues };
}

/** 解析 .apkg/.colpkg（同步：桌面 node:zlib/zstd 路径）：支持旧版与 anki21b zstd */ 
export function parseAnkiPackage(pkgBytes: Uint8Array, openSqlite: (dbBytes: Uint8Array) => SqliteAdapter): AnkiPackage {
    const { entries, unsupported } = readZipEntries(pkgBytes);
    return parseAnkiEntries(hydrateZstdEntriesSync(entries), unsupported, openSqlite);
}

/** 解析 .apkg/.colpkg（跨端异步：deflate 走 node:zlib → DecompressionStream；anki21b/media 走 anki-zstd 懒包） */
export async function parseAnkiPackageAsync(
    pkgBytes: Uint8Array,
    openSqlite: (dbBytes: Uint8Array) => SqliteAdapter,
    decodeZstd?: AnkiZstdDecoder,
): Promise<AnkiPackage> {
    const { entries, unsupported } = await readZipEntriesAsync(pkgBytes);
    return parseAnkiEntries(await hydrateZstdEntriesAsync(entries, decodeZstd), unsupported, openSqlite);
}
