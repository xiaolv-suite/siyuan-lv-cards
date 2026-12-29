/**
 * Anki `.apkg` 导出纯模块（legacy schema 11）。
 *
 * 契约（WO-13 A1）：
 * - 产出 **legacy schema 11** 包：`collection.anki2` + `media`（JSON 清单）+ 媒体条目按 `"0","1",…` 命名。
 *   Anki 2.1 桌面/AnkiDroid 仍可直接导入该旧格式并在导入时自动迁移 schema；
 *   因此这里不生成 anki21b（新版 zstd/sqlite 变体）——那是另一条更难自验证的路径。
 * - `collection.anki2` 的**二进制由调用方注入的 `writeCollection(rows)` 生成**：
 *   本模块不构造 SQLite 文件（core 模块不能静态依赖 `node:sqlite`，否则 Vite 浏览器包会崩），
 *   只产出结构化行契约 `AnkiCollectionRows` 与建库 SQL `buildAnkiCollectionSql(rows)`。
 *   生产端与单测都用 `node:sqlite` 执行这些 SQL 写出真实库，所以「测试用的写库路径」= 生产路径。
 * - 往返无损硬指标：`parseAnkiPackage`（`src/core/anki-package.ts`）读回后
 *   notes 数、`fields` 精确 `[front, back]`、tags 集合、decks 名、媒体清单都一致。
 * - 确定：同 input + 同 now + 同 idGen → 字节完全一致（ZIP 时间戳固定为 1980-01-01）。
 * - 诚实：空 front/back 跳过（绝不导出半张卡）、超长字段截断、媒体缺失/重名、重复 id 全部记入 issues。
 */

const textEncoder = new TextEncoder();

/** Anki legacy schema 版本（col.ver）。 */
export const ANKI_EXPORT_SCHEMA_VERSION = 11;
/** 固定模型 id（导出包内唯一模型，稳定常量便于回归比对）。 */
export const ANKI_EXPORT_MODEL_ID = 1607392319001;
/** 模型字段顺序即 `flds` 顺序：正面 / 背面。 */
export const ANKI_EXPORT_FIELD_NAMES = ["正面", "背面"] as const;
/** 默认模型名（调用方可覆盖）。 */
export const ANKI_EXPORT_DEFAULT_MODEL_NAME = "小驴闪卡 · 基础";
/** 单字段上限 1 MiB（UTF-8 字节）；超过即截断并记 issue。 */
export const ANKI_EXPORT_FIELD_MAX_BYTES = 1024 * 1024;
/** 单 note 标签数量上限。 */
export const ANKI_EXPORT_MAX_TAGS = 64;
/** Default 卡组的固定 id（Anki 约定）。 */
export const ANKI_DEFAULT_DECK_ID = 1;
/** 非 Default 卡组 id 起点（固定派生，保证确定性与可重复性）。 */
export const ANKI_DECK_ID_BASE = 2059400110;

export interface AnkiExportCard {
    /** 卡片身份（V2 cardID 或 blockID），用于稳定 guid */
    id: string;
    /** 正面 Markdown/HTML（原样保留，不转义丢失） */
    front: string;
    /** 背面 Markdown/HTML */
    back: string;
    tags?: string[];
    /** 可选：卡组名（"::" 层级），缺省用 input.deckName */
    deck?: string;
}

/** 媒体条目：name 为思源资源名（如 "assets/a.png" 的基名亦可），bytes 为文件内容。 */
export interface AnkiExportMedia {
    name: string;
    bytes: Uint8Array;
}

export interface AnkiExportInput {
    deckName: string;
    cards: AnkiExportCard[];
    media?: AnkiExportMedia[];
    /** 缺省 "小驴闪卡 · 基础" */
    modelName?: string;
    /** 注入时钟（单测固定）；缺省 Date.now() */
    now?: number;
    /** 注入 id 生成（note/card id，需唯一递增）；缺省按 now 派生的确定序列 */
    idGen?: () => number;
}

export interface AnkiExportResult {
    bytes: Uint8Array;
    /** "0" -> Anki 媒体库文件名（与包内媒体条目名一一对应） */
    mediaManifest: Record<string, string>;
    /**
     * 媒体最终文件名（顺序 = 清单顺序），用于回读核对。
     * 同名不同字节被重命名时这里是**重命名后的最终名**，原名见 issues。
     */
    mediaNames: string[];
    stats: { notes: number; cards: number; media: number; skipped: number };
    /** 空 front/back、重复 id、超长字段、媒体缺失/重名等如实记录 */
    issues: string[];
}

// ---------- collection.anki2 行契约（由注入的 writeCollection 落成 SQLite） ----------

export interface AnkiCollectionNoteRow {
    id: number;
    /** 稳定 guid（Anki 去重键） */
    guid: string;
    /** 模型 id（= ANKI_EXPORT_MODEL_ID，或调用方模型 id） */
    mid: number;
    /** 修改时间（秒） */
    mod: number;
    usn: number;
    /** 空格分隔的标签串 */
    tags: string;
    /** 字段值以 \x1f 分隔，顺序 = 模型字段顺序（正面\x1f背面） */
    flds: string;
    /** 排序字段（正面纯文本，Anki 用于浏览器排序） */
    sfld: string;
    /** 排序字段校验和（Anki 内部用，导入不校验） */
    csum: number;
    flags: number;
    data: string;
}

export interface AnkiCollectionCardRow {
    id: number;
    nid: number;
    did: number;
    ord: number;
    mod: number;
    usn: number;
    /** 0=new：导出不携带学习进度（本模块只做内容迁移） */
    type: number;
    queue: number;
    due: number;
    ivl: number;
    factor: number;
    reps: number;
    lapses: number;
    left: number;
    odue: number;
    odid: number;
    flags: number;
    data: string;
}

/**
 * collection.anki2 的行契约：`writeCollection(rows)` 只需把这些行写进标准 schema 11 库。
 * `buildAnkiCollectionSql(rows)` 给出等价 SQL，生产/单测都复用它，避免两套建库代码漂移。
 */
export interface AnkiCollectionRows {
    schemaVersion: number;
    /** 集合创建时间（秒） */
    crt: number;
    /** 最后修改时间（秒） */
    mod: number;
    /** schema 修改时间（毫秒） */
    scm: number;
    usn: number;
    ls: number;
    confJson: string;
    modelsJson: string;
    decksJson: string;
    dconfJson: string;
    notes: AnkiCollectionNoteRow[];
    cards: AnkiCollectionCardRow[];
    /** 导出不携带复习历史（迁移语义：内容进 Anki，进度不进） */
    revlog: never[];
    /** 导出不携带删除记录 */
    graves: never[];
    deckId: number;
    deckName: string;
    modelId: number;
    modelName: string;
}

export interface AnkiSqlStatement {
    sql: string;
    params: (string | number)[];
}

// ---------- CRC32 / STORED ZIP ----------

const CRC32_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) {
            c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        }
        table[n] = c >>> 0;
    }
    return table;
})();

export function crc32(bytes: Uint8Array): number {
    if (!(bytes instanceof Uint8Array)) {
        throw new Error("crc32: 需要 Uint8Array 输入");
    }
    let c = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) {
        c = CRC32_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
}

/** ZIP 压缩方式常量：0 = STORED，8 = DEFLATE */
export const ZIP_METHOD_STORED = 0;
export const ZIP_METHOD_DEFLATE = 8;

interface PreparedZipEntry {
    name: string;
    rawData: Uint8Array;
    payload: Uint8Array;
    method: number;
}

/**
 * 同步 raw deflate 压缩（桌面/Node 优先走宿主 `node:zlib.deflateRawSync`，level=6 确定性输出）。
 * 不静态 import `node:zlib`，避免 Vite 浏览器构建把内置模块置空导致加载期崩溃。
 */
export function deflateRawSync(bytes: Uint8Array): Uint8Array | null {
    if (!(bytes instanceof Uint8Array)) {
        throw new Error("deflateRawSync: 需要 Uint8Array 输入");
    }
    const req = (globalThis as Record<string, unknown>).require;
    if (typeof req === "function") {
        try {
            const zlib = (req as (name: string) => unknown)("node:zlib") as {
                deflateRawSync?: (input: Uint8Array, opts?: { level?: number }) => Uint8Array;
            };
            if (typeof zlib?.deflateRawSync === "function") {
                return new Uint8Array(zlib.deflateRawSync(bytes, { level: 6 }));
            }
        } catch {
            // 宿主 require 不可用时继续尝试 getBuiltinModule
        }
    }
    const proc = (globalThis as unknown as { process?: { getBuiltinModule?: (id: string) => unknown } }).process;
    if (typeof proc?.getBuiltinModule === "function") {
        try {
            const zlib = proc.getBuiltinModule("node:zlib") as {
                deflateRawSync?: (input: Uint8Array, opts?: { level?: number }) => Uint8Array;
            } | undefined;
            if (typeof zlib?.deflateRawSync === "function") {
                return new Uint8Array(zlib.deflateRawSync(bytes, { level: 6 }));
            }
        } catch {
            // 浏览器或精简运行时无 node:zlib
        }
    }
    return null;
}

/**
 * 跨端异步 raw deflate 压缩：优先 `node:zlib.deflateRawSync`（确定性、零开销），
 * 浏览器/移动端无 Node 时回退 Web 标准 `CompressionStream("deflate-raw")`。
 */
export async function deflateRawAsync(bytes: Uint8Array): Promise<Uint8Array | null> {
    const syncOut = deflateRawSync(bytes);
    if (syncOut) return syncOut;
    const CompressionStreamCtor = (globalThis as unknown as {
        CompressionStream?: new (format: string) => {
            readable: { getReader(): { read(): Promise<{ done: boolean; value?: Uint8Array | ArrayBuffer }> } };
            writable: { getWriter(): { write(chunk: Uint8Array): Promise<void>; close(): Promise<void> } };
        };
    }).CompressionStream;
    if (typeof CompressionStreamCtor !== "function") return null;
    try {
        const stream = new CompressionStreamCtor("deflate-raw");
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
        for (const chunk of chunks) {
            out.set(chunk, offset);
            offset += chunk.length;
        }
        return out;
    } catch {
        return null;
    }
}

function validateZipInputEntries(entries: readonly { name: string; data: Uint8Array }[]): void {
    if (!Array.isArray(entries)) {
        throw new Error("zip: entries 必须是数组");
    }
    if (entries.length === 0) {
        throw new Error("zip: 条目不能为空");
    }
    if (entries.length > 0xffff) {
        throw new Error(`zip: 条目数 ${entries.length} 超过 65535，需要 ZIP64（本模块不支持）`);
    }
    const seen = new Set<string>();
    for (let index = 0; index < entries.length; index++) {
        const entry = entries[index];
        if (!entry || typeof entry.name !== "string" || !entry.name) {
            throw new Error(`zip: 第 ${index + 1} 个条目缺少名字`);
        }
        if (!(entry.data instanceof Uint8Array)) {
            throw new Error(`zip: 条目「${entry.name}」的 data 必须是 Uint8Array`);
        }
        if (seen.has(entry.name)) {
            throw new Error(`zip: 条目名重复（${entry.name}）`);
        }
        seen.add(entry.name);
    }
}

function assembleZipArchive(prepared: readonly PreparedZipEntry[]): Uint8Array {
    const parts: Uint8Array[] = [];
    const central: Uint8Array[] = [];
    let offset = 0;
    for (const entry of prepared) {
        const nameBytes = textEncoder.encode(entry.name);
        const checksum = crc32(entry.rawData);

        const local = new Uint8Array(30 + nameBytes.length);
        const lv = new DataView(local.buffer);
        lv.setUint32(0, 0x04034b50, true);
        lv.setUint16(4, 20, true); // version needed (2.0 支持 DEFLATE)
        lv.setUint16(6, 0x0800, true); // 文件名为 UTF-8
        lv.setUint16(8, entry.method, true); // 0 = stored, 8 = deflate
        lv.setUint16(10, 0, true); // 时间固定 00:00:00
        lv.setUint16(12, 0x0021, true); // 日期固定 1980-01-01（可重复的字节输出）
        lv.setUint32(14, checksum, true);
        lv.setUint32(18, entry.payload.length, true); // compressed size
        lv.setUint32(22, entry.rawData.length, true); // uncompressed size
        lv.setUint16(26, nameBytes.length, true);
        lv.setUint16(28, 0, true);
        local.set(nameBytes, 30);

        const cd = new Uint8Array(46 + nameBytes.length);
        const cv = new DataView(cd.buffer);
        cv.setUint32(0, 0x02014b50, true);
        cv.setUint16(4, 20, true); // version made by
        cv.setUint16(6, 20, true); // version needed
        cv.setUint16(8, 0x0800, true);
        cv.setUint16(10, entry.method, true);
        cv.setUint16(12, 0, true);
        cv.setUint16(14, 0x0021, true);
        cv.setUint32(16, checksum, true);
        cv.setUint32(20, entry.payload.length, true);
        cv.setUint32(24, entry.rawData.length, true);
        cv.setUint16(28, nameBytes.length, true);
        cv.setUint32(42, offset, true);
        cd.set(nameBytes, 46);

        parts.push(local, entry.payload);
        central.push(cd);
        offset += local.length + entry.payload.length;
    }
    const centralSize = central.reduce((n, part) => n + part.length, 0);
    const eocd = new Uint8Array(22);
    const ev = new DataView(eocd.buffer);
    ev.setUint32(0, 0x06054b50, true);
    ev.setUint16(8, prepared.length, true);
    ev.setUint16(10, prepared.length, true);
    ev.setUint32(12, centralSize, true);
    ev.setUint32(16, offset, true);

    const all = [...parts, ...central, eocd];
    const total = all.reduce((n, part) => n + part.length, 0);
    const out = new Uint8Array(total);
    let cursor = 0;
    for (const part of all) {
        out.set(part, cursor);
        cursor += part.length;
    }
    return out;
}

/**
 * 写入 STORED（method=0）ZIP 包（保留兼容；主导出入口已升级为 DEFLATE 压缩）。
 */
export function writeStoredZip(entries: readonly { name: string; data: Uint8Array }[]): Uint8Array {
    validateZipInputEntries(entries);
    return assembleZipArchive(
        entries.map((entry) => ({
            name: entry.name,
            rawData: entry.data,
            payload: entry.data,
            method: ZIP_METHOD_STORED,
        })),
    );
}

/**
 * 同步写入 DEFLATE（method=8）ZIP 包（T-W3-05）：
 * 压缩后体积严格更小的条目使用 method=8，已压缩媒体/极小条目或无压缩环境自动保留 method=0。
 */
export function writeDeflateZip(entries: readonly { name: string; data: Uint8Array }[]): Uint8Array {
    validateZipInputEntries(entries);
    const prepared: PreparedZipEntry[] = entries.map((entry) => {
        const deflated = entry.data.length > 0 ? deflateRawSync(entry.data) : null;
        if (deflated && deflated.length < entry.data.length) {
            return { name: entry.name, rawData: entry.data, payload: deflated, method: ZIP_METHOD_DEFLATE };
        }
        return { name: entry.name, rawData: entry.data, payload: entry.data, method: ZIP_METHOD_STORED };
    });
    return assembleZipArchive(prepared);
}

/**
 * 跨端异步写入 DEFLATE（method=8）ZIP 包（T-W3-05）：
 * 桌面/Node 走 `node:zlib.deflateRawSync`，浏览器/移动端走 `CompressionStream("deflate-raw")`，
 * 仅在压缩确实缩小体积时启用 method=8，保证同输入确定性输出与体积最小化。
 */
export async function writeDeflateZipAsync(entries: readonly { name: string; data: Uint8Array }[]): Promise<Uint8Array> {
    validateZipInputEntries(entries);
    const prepared: PreparedZipEntry[] = [];
    for (const entry of entries) {
        const deflated = entry.data.length > 0 ? await deflateRawAsync(entry.data) : null;
        if (deflated && deflated.length < entry.data.length) {
            prepared.push({ name: entry.name, rawData: entry.data, payload: deflated, method: ZIP_METHOD_DEFLATE });
        } else {
            prepared.push({ name: entry.name, rawData: entry.data, payload: entry.data, method: ZIP_METHOD_STORED });
        }
    }
    return assembleZipArchive(prepared);
}

// ---------- 稳定身份 ----------

/**
 * 32 位 FNV-1a（纯 JS，确定性）。
 * 不用 sha1 的原因：`node:crypto` 不能被 core 模块静态 import（浏览器包会崩），
 * WebCrypto 的 digest 是异步的且这里需要同步纯函数。
 */
function fnv1a32(text: string, basis: number): number {
    let hash = basis >>> 0;
    for (let i = 0; i < text.length; i++) {
        const code = text.charCodeAt(i);
        hash ^= code & 0xff;
        hash = Math.imul(hash, 0x01000193) >>> 0;
        hash ^= (code >>> 8) & 0xff;
        hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    return hash >>> 0;
}

/**
 * 卡片身份 → Anki guid 的稳定映射（定长 base36 + "lv" 前缀，纯函数确定）。
 * 同一 `card.id` 永远得到同一 guid，因此重复导入会被 Anki 识别为同一 note（更新而非复制）。
 */
export function stableAnkiGuid(card: AnkiExportCard): string {
    const key = String(card?.id ?? "").trim();
    const hi = fnv1a32(`lv:id:${key}`, 0x811c9dc5).toString(36).padStart(7, "0");
    const lo = fnv1a32(`lv:anki:${key}`, 0x7fffffff).toString(36).padStart(7, "0");
    return `lv${hi}${lo}`;
}

// ---------- 媒体引用改写 ----------

/** 媒体最终落点名：`name` 是正文字段里引用的源名，`ankiName` 是写进 Anki 媒体库的文件名。 */
export interface AnkiMediaTarget {
    name: string;
    ankiName: string;
}

/** `mediaToAnkiFields` 也接受原始 `AnkiExportMedia`（此时落点名 = 基名）。 */
export type AnkiMediaTargetInput = AnkiMediaTarget | AnkiExportMedia;

export interface AnkiFieldRewrite {
    front: string;
    back: string;
    issues: string[];
}

const MARKDOWN_IMAGE_RE = /!\[([^\]]*)\]\(([^)]*)\)/g;
const HTML_MEDIA_TAG_RE = /<(img|audio)\b[^>]*>/gi;
const HTML_SRC_ATTR_RE = /(\ssrc\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i;
const ANKI_SOUND_RE = /\[sound\s*:\s*([^\]]+)\]/gi;
const PLACEHOLDER_MEDIA_RE = /\[(图片|音频)\s*[:：]\s*([^\]\n]+)\]/g;

/** 取资源引用的基名：去括号/查询串/片段/反斜杠，返回最后一段。 */
function mediaBaseName(raw: string): string {
    let name = String(raw ?? "").trim();
    if (name.startsWith("<") && name.endsWith(">")) name = name.slice(1, -1).trim();
    name = name.split(/[?#]/, 1)[0] ?? "";
    name = name.replace(/\\/g, "/");
    const segments = name.split("/").filter(Boolean);
    return (segments[segments.length - 1] ?? "").trim();
}

function isExternalRef(ref: string): boolean {
    const value = String(ref ?? "").trim();
    // 协议相对与 URI scheme 都不归笔记库管理，也不会随 Anki 包分发。
    return /^\/\//.test(value) || /^[a-z][a-z0-9+.-]*:/i.test(value);
}

function buildMediaIndex(targets: readonly AnkiMediaTargetInput[] | undefined): Map<string, string> {
    const index = new Map<string, string>();
    for (const target of targets ?? []) {
        const base = mediaBaseName(target?.name) || mediaBaseName((target as AnkiMediaTarget)?.ankiName);
        // 只给了源名（AnkiExportMedia）时，落点名就是基名。
        const ankiName = String((target as AnkiMediaTarget)?.ankiName ?? "").trim() || base;
        if (!base || !ankiName) continue;
        // 重名条目里第一条（引用会被命中的那个）优先，后插入的不覆盖。
        const key = base.toLowerCase();
        if (!index.has(key)) index.set(key, ankiName);
    }
    return index;
}

interface RewriteOutcome {
    text: string;
    issues: string[];
}

function resolveMediaName(raw: string, index: Map<string, string>, issues: string[]): string | null {
    const base = mediaBaseName(raw);
    if (!base) return null;
    if (isExternalRef(raw)) {
        issues.push(`外链媒体「${String(raw).trim()}」不随包导出（Anki 只认媒体库文件名），已保留原文`);
        return null;
    }
    const hit = index.get(base.toLowerCase());
    if (!hit) {
        issues.push(`字段引用的媒体「${base}」未提供字节，Anki 中将显示媒体缺失`);
        return null;
    }
    return hit;
}

/** 把 markdown 图片 / HTML img|audio 的 src / [sound:] 改写成 Anki 可命中的裸文件名。 */
function rewriteMediaRefs(text: string, index: Map<string, string>): RewriteOutcome {
    const issues: string[] = [];
    let output = String(text ?? "");

    output = output.replace(MARKDOWN_IMAGE_RE, (whole, alt: string, inner: string) => {
        const parsed = String(inner ?? "").match(/^\s*(?:<([^>]*)>|(\S+))((?:\s+[^)]*)?)$/);
        if (!parsed) return whole;
        const rawTarget = (parsed[1] ?? parsed[2] ?? "").trim();
        const title = parsed[3] ?? "";
        const resolved = resolveMediaName(rawTarget, index, issues);
        if (!resolved) return whole;
        // 含空格的 Anki 文件名必须用尖括号包住，否则 Markdown 会把空格当标题分隔。
        const target = /\s/.test(resolved) ? `<${resolved}>` : resolved;
        return `![${alt}](${target}${title})`;
    });

    output = output.replace(HTML_MEDIA_TAG_RE, (tag) => {
        return tag.replace(HTML_SRC_ATTR_RE, (whole, prefix: string, dq?: string, sq?: string, bare?: string) => {
            const rawTarget = (dq ?? sq ?? bare ?? "").trim();
            const resolved = resolveMediaName(rawTarget, index, issues);
            if (!resolved) return whole;
            return `${prefix}"${resolved}"`;
        });
    });

    output = output.replace(ANKI_SOUND_RE, (whole, rawTarget: string) => {
        const resolved = resolveMediaName(rawTarget, index, issues);
        return resolved ? `[sound:${resolved}]` : whole;
    });

    // Anki 导入占位符 → Anki 原生引用（回读时 anki-clean 会再还原成占位符）。
    output = output.replace(PLACEHOLDER_MEDIA_RE, (whole, kind: string, rawTarget: string) => {
        const resolved = resolveMediaName(rawTarget, index, issues);
        if (!resolved) return whole;
        return kind === "音频" ? `[sound:${resolved}]` : `<img src="${resolved}">`;
    });

    return { text: output, issues };
}

/** 用已建好的媒体索引改写正/背面（批量导出时索引只建一次，避免 O(卡数 × 媒体数)）。 */
function rewriteFieldsWithIndex(
    front: string,
    back: string,
    index: Map<string, string>,
): AnkiFieldRewrite {
    const issues: string[] = [];
    const frontOut = rewriteMediaRefs(front, index);
    const backOut = rewriteMediaRefs(back, index);
    issues.push(...frontOut.issues, ...backOut.issues);
    return { front: frontOut.text, back: backOut.text, issues: Array.from(new Set(issues)) };
}

/**
 * 把正/背面里的媒体引用改写成 Anki 媒体库裸文件名，并把「引用了但没给字节」记成 issue。
 * `media` 传条目表（`name` 为源名，`ankiName` 为落点名；也可直接传 AnkiExportMedia，落点名取基名）；
 * 未命中的引用原样保留（不制造坏链接）。
 */
export function mediaToAnkiFields(
    front: string,
    back: string,
    media: readonly AnkiMediaTargetInput[] | undefined,
): AnkiFieldRewrite {
    return rewriteFieldsWithIndex(front, back, buildMediaIndex(media));
}

// ---------- 字段/标签/长度规整 ----------

function utf8Size(text: string): number {
    return textEncoder.encode(text).length;
}

/** 按 UTF-8 字节截断，且不切开代理对（否则会产出非法 UTF-16）。 */
function truncateUtf8(text: string, maxBytes: number): string {
    if (utf8Size(text) <= maxBytes) return text;
    let lo = 0;
    let hi = text.length;
    while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (utf8Size(text.slice(0, mid)) <= maxBytes) lo = mid;
        else hi = mid - 1;
    }
    if (lo > 0 && lo < text.length) {
        const code = text.charCodeAt(lo - 1);
        if (code >= 0xd800 && code <= 0xdbff) lo -= 1;
    }
    return text.slice(0, lo);
}

function plainSortField(text: string): string {
    const plain = String(text ?? "")
        .replace(/<(?:script|style)\b[\s\S]*?<\/(?:script|style)>/gi, " ")
        .replace(/<[^>]*>/g, " ")
        .replace(/&nbsp;/gi, " ")
        .replace(/&amp;/gi, "&")
        .replace(/&lt;/gi, "<")
        .replace(/&gt;/gi, ">")
        .replace(/&quot;/gi, '"')
        .replace(/&#39;/g, "'")
        .replace(/\s+/g, " ")
        .trim();
    return plain.slice(0, 255);
}

function fieldChecksum(text: string): number {
    return fnv1a32(text, 0x811c9dc5);
}

interface NormalizedTags {
    tags: string[];
    issues: string[];
}

function normalizeTags(raw: unknown, cardId: string): NormalizedTags {
    const issues: string[] = [];
    const source = Array.isArray(raw) ? raw : [];
    const tags: string[] = [];
    for (const item of source) {
        const text = String(item ?? "").trim();
        if (!text) continue;
        // Anki 的 tags 列是空格分隔串，标签内部不能有空白，否则会被拆成多个标签。
        const cleaned = text.replace(/\s+/g, "_");
        if (cleaned !== text) {
            issues.push(`卡片「${cardId}」的标签「${text}」含空白，已把空白替换为下划线`);
        }
        if (!tags.includes(cleaned)) tags.push(cleaned);
    }
    if (tags.length > ANKI_EXPORT_MAX_TAGS) {
        issues.push(`卡片「${cardId}」标签数 ${tags.length} 超过 ${ANKI_EXPORT_MAX_TAGS}，已保留前 ${ANKI_EXPORT_MAX_TAGS} 个`);
        tags.length = ANKI_EXPORT_MAX_TAGS;
    }
    return { tags, issues };
}

// ---------- 媒体表 ----------

interface ResolvedMedia {
    targets: AnkiMediaTarget[];
    entries: { name: string; data: Uint8Array }[];
    manifest: Record<string, string>;
    names: string[];
}

function splitExtension(name: string): { stem: string; ext: string } {
    const dot = name.lastIndexOf(".");
    if (dot <= 0) return { stem: name, ext: "" };
    return { stem: name.slice(0, dot), ext: name.slice(dot) };
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
    if (a === b) return true;
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
        if (a[i] !== b[i]) return false;
    }
    return true;
}

/**
 * 媒体去重与落点命名：
 * - 同名同字节 → 复用同一个 Anki 条目（不重复占空间）；
 * - 同名不同字节 → 后者重命名为 `name-2.ext`（避免 Anki 媒体库互相覆盖），记 issue；
 * - 引用始终命中最先出现的那份（重命名的那份只能靠调用方显式指定引用）。
 */
function resolveMedia(media: readonly AnkiExportMedia[] | undefined, issues: string[]): ResolvedMedia {
    const out: ResolvedMedia = { targets: [], entries: [], manifest: {}, names: [] };
    const byLower = new Map<string, { data: Uint8Array }>();
    for (const item of media ?? []) {
        if (!item || typeof item !== "object") {
            issues.push("媒体条目不是对象，已跳过");
            continue;
        }
        const base = mediaBaseName(String(item.name ?? ""));
        if (!base) {
            issues.push(`媒体条目缺少文件名（${String(item.name ?? "")}），已跳过`);
            continue;
        }
        if (!(item.bytes instanceof Uint8Array)) {
            issues.push(`媒体「${base}」缺少字节（bytes 需要 Uint8Array），已跳过`);
            continue;
        }
        const key = base.toLowerCase();
        const existing = byLower.get(key);
        if (existing) {
            if (bytesEqual(existing.data, item.bytes)) {
                continue; // 同名同字节：复用
            }
            const { stem, ext } = splitExtension(base);
            let counter = 2;
            let candidate = `${stem}-${counter}${ext}`;
            while (byLower.has(candidate.toLowerCase())) {
                counter += 1;
                candidate = `${stem}-${counter}${ext}`;
            }
            issues.push(`媒体重名「${base}」但字节不同，第二条已重命名为「${candidate}」`);
            byLower.set(candidate.toLowerCase(), { data: item.bytes });
            const entryName = String(out.entries.length);
            out.entries.push({ name: entryName, data: item.bytes });
            out.manifest[entryName] = candidate;
            out.names.push(candidate);
            out.targets.push({ name: base, ankiName: candidate });
            continue;
        }
        byLower.set(key, { data: item.bytes });
        const entryName = String(out.entries.length);
        out.entries.push({ name: entryName, data: item.bytes });
        out.manifest[entryName] = base;
        out.names.push(base);
        out.targets.push({ name: base, ankiName: base });
    }
    return out;
}

// ---------- 导出计划（纯函数，可单测） ----------

interface NotePlan {
    guid: string;
    front: string;
    back: string;
    tags: string[];
    deckName: string;
}

interface ExportPlan {
    notes: NotePlan[];
    decks: string[];
    /** 调用方指定的目标卡组名（plan.decks 里的 "Default" 只是 Anki 必备兜底） */
    deckName: string;
    media: ResolvedMedia;
    skipped: number;
    issues: string[];
}

function resolveNow(input: AnkiExportInput): number {
    const value = Number(input?.now);
    return Number.isFinite(value) ? Math.floor(value) : Date.now();
}

function resolveDeckName(raw: unknown, fallback: string): string {
    const text = String(raw ?? "").trim();
    return text || fallback;
}

function planExport(input: AnkiExportInput): ExportPlan {
    if (!input || typeof input !== "object") {
        throw new Error("anki 导出：input 必须是对象");
    }
    const deckName = String(input.deckName ?? "").trim();
    if (!deckName) {
        throw new Error("anki 导出：deckName 不能为空");
    }
    if (!Array.isArray(input.cards)) {
        throw new Error("anki 导出：cards 必须是数组");
    }
    if (input.media !== undefined && !Array.isArray(input.media)) {
        throw new Error("anki 导出：media 必须是数组");
    }
    const issues: string[] = [];
    const media = resolveMedia(input.media, issues);
    const mediaIndex = buildMediaIndex(media.targets);
    const notes: NotePlan[] = [];
    const decks: string[] = ["Default"];
    const guidUse = new Map<string, number>();
    let skipped = 0;

    for (let index = 0; index < input.cards.length; index++) {
        const card = input.cards[index];
        if (!card || typeof card !== "object") {
            skipped += 1;
            issues.push(`第 ${index + 1} 张卡不是对象，已跳过`);
            continue;
        }
        const rawId = String(card.id ?? "").trim();
        const label = rawId || `#${index + 1}`;
        const frontRaw = String(card.front ?? "");
        const backRaw = String(card.back ?? "");
        if (!frontRaw.trim() || !backRaw.trim()) {
            skipped += 1;
            issues.push(`卡片「${label}」${!frontRaw.trim() ? "正面" : "背面"}为空，已跳过（不导出半张卡）`);
            continue;
        }
        const rewritten = rewriteFieldsWithIndex(frontRaw, backRaw, mediaIndex);
        issues.push(...rewritten.issues);

        let front = rewritten.front;
        let back = rewritten.back;
        // \x1f 是 Anki 的字段分隔符，出现即会串字段，必须移除（不静默：记 issue）。
        if (front.includes("\x1f") || back.includes("\x1f")) {
            issues.push(`卡片「${label}」字段含 \\x1f（Anki 字段分隔符），已移除`);
            front = front.replace(/\x1f/g, "");
            back = back.replace(/\x1f/g, "");
        }
        if (utf8Size(front) > ANKI_EXPORT_FIELD_MAX_BYTES) {
            issues.push(`卡片「${label}」正面超长（${utf8Size(front)} 字节），已截断到 1 MiB`);
            front = truncateUtf8(front, ANKI_EXPORT_FIELD_MAX_BYTES);
        }
        if (utf8Size(back) > ANKI_EXPORT_FIELD_MAX_BYTES) {
            issues.push(`卡片「${label}」背面超长（${utf8Size(back)} 字节），已截断到 1 MiB`);
            back = truncateUtf8(back, ANKI_EXPORT_FIELD_MAX_BYTES);
        }

        const tags = normalizeTags(card.tags, label);
        issues.push(...tags.issues);

        const identity = rawId || frontRaw.trim();
        const baseGuid = stableAnkiGuid({ id: identity, front: "", back: "" });
        // guid 是 Anki 的去重键：重复 id 必须给不同 guid，否则 Anki 会把两张卡合成一张。
        const occurrence = (guidUse.get(baseGuid) ?? 0) + 1;
        guidUse.set(baseGuid, occurrence);
        let guid = baseGuid;
        if (occurrence > 1) {
            guid = `${baseGuid}-${occurrence}`;
            issues.push(`卡片 id 重复：「${label}」第 ${occurrence} 次出现，guid 已加后缀 ${occurrence} 以示区分`);
        }

        const cardDeck = resolveDeckName(card.deck, deckName);
        if (!decks.includes(cardDeck)) decks.push(cardDeck);
        notes.push({ guid, front, back, tags: tags.tags, deckName: cardDeck });
    }

    return { notes, decks, deckName, media, skipped, issues: Array.from(new Set(issues)) };
}

// ---------- 卡组/模型/conf JSON ----------

function deckPayload(id: number, name: string, nowSec: number): Record<string, unknown> {
    return {
        id,
        name,
        mod: nowSec,
        usn: 0,
        desc: "",
        dyn: 0,
        conf: 1,
        collapsed: false,
        browserCollapsed: false,
        newToday: [0, 0],
        revToday: [0, 0],
        lrnToday: [0, 0],
        timeToday: [0, 0],
        extendNew: 0,
        extendRev: 0,
    };
}

function modelPayload(deckId: number, modelName: string, nowSec: number): Record<string, unknown> {
    const field = (name: string, ord: number) => ({
        name,
        ord,
        sticky: false,
        rtl: false,
        font: "Arial",
        size: 20,
        media: [] as unknown[],
    });
    return {
        id: ANKI_EXPORT_MODEL_ID,
        name: modelName,
        type: 0,
        mod: nowSec,
        usn: 0,
        sortf: 0,
        did: deckId,
        tmpls: [
            {
                name: "卡 1",
                ord: 0,
                qfmt: "{{正面}}",
                afmt: "{{FrontSide}}<hr id=answer>{{背面}}",
                bqfmt: "",
                bafmt: "",
                did: null,
                bfont: "",
                bsize: 0,
            },
        ],
        flds: [field(ANKI_EXPORT_FIELD_NAMES[0], 0), field(ANKI_EXPORT_FIELD_NAMES[1], 1)],
        css: ".card { font-family: \"Noto Sans CJK SC\", sans-serif; font-size: 20px; text-align: left; color: var(--fg); background: var(--bg); }",
        latexPre: "\\documentclass[12pt]{article}\n\\special{papersize=3in,5in}\n\\usepackage[utf8]{inputenc}\n\\usepackage{amssymb,amsmath}\n\\pagestyle{empty}\n\\setlength{\\parindent}{0in}\n\\begin{document}\n",
        latexPost: "\\end{document}",
        latexsvg: false,
        tags: [] as unknown[],
        vers: [] as unknown[],
    };
}

function assignDeckIds(deckNames: readonly string[]): Map<string, number> {
    const map = new Map<string, number>();
    map.set("Default", ANKI_DEFAULT_DECK_ID);
    let next = 0;
    for (const name of deckNames) {
        if (map.has(name)) continue;
        map.set(name, ANKI_DECK_ID_BASE + next);
        next += 1;
    }
    return map;
}

function resolveIdGen(input: AnkiExportInput): () => number {
    if (typeof input.idGen === "function") {
        const generator = input.idGen;
        return () => {
            const value = Number(generator());
            if (!Number.isFinite(value) || value <= 0) {
                throw new Error(`anki 导出：idGen 返回了非法 id（${String(value)}）`);
            }
            return Math.floor(value);
        };
    }
    // 缺省确定序列：以 now(ms) 为起点递增，保证「同 now → 同字节」。
    let next = resolveNow(input) - 1;
    return () => {
        next += 1;
        return next;
    };
}

interface RowsFromPlan {
    rows: AnkiCollectionRows;
}

function buildRowsFromPlan(plan: ExportPlan, input: AnkiExportInput): RowsFromPlan {
    const nowMs = resolveNow(input);
    const nowSec = Math.floor(nowMs / 1000);
    const modelName = String(input.modelName ?? "").trim() || ANKI_EXPORT_DEFAULT_MODEL_NAME;
    const deckById = assignDeckIds(plan.decks);
    // 目标卡组（而不是 Anki 必备的 Default）才是 conf/模型的默认归属。
    const mainDeckId = deckById.get(plan.deckName) ?? ANKI_DEFAULT_DECK_ID;

    const decks: Record<string, unknown> = {};
    for (const [name, id] of deckById) {
        decks[String(id)] = deckPayload(id, name, nowSec);
    }
    const models: Record<string, unknown> = {
        [String(ANKI_EXPORT_MODEL_ID)]: modelPayload(mainDeckId, modelName, nowSec),
    };
    const conf = {
        activeDecks: [mainDeckId],
        curDeck: mainDeckId,
        newSpread: 0,
        collapseTime: 1200,
        timeLim: 0,
        estTimes: true,
        dueCounts: true,
        curModel: ANKI_EXPORT_MODEL_ID,
        nextPos: 1,
        sortType: "noteFld",
        sortBackwards: false,
        addToCur: true,
        newBury: false,
    };
    const dconf = {
        "1": {
            id: 1,
            name: "Default",
            mod: nowSec,
            usn: 0,
            maxTaken: 60,
            autoplay: true,
            timer: 0,
            replayq: true,
            dyn: false,
            new: { bury: false, delays: [1, 10], initialFactor: 2500, ints: [1, 4, 7], order: 1, perDay: 20 },
            rev: { bury: false, ease4: 1.3, fuzz: 0.05, ivlFct: 1, maxIvl: 36500, perDay: 200, hardFactor: 1.2 },
            lapse: { delays: [10], leechAction: 0, leechFails: 8, minInt: 1, mult: 0 },
        },
    };

    const nextId = resolveIdGen(input);
    const notes: AnkiCollectionNoteRow[] = [];
    const cards: AnkiCollectionCardRow[] = [];
    plan.notes.forEach((note, index) => {
        const noteId = nextId();
        const cardId = nextId();
        const deckId = deckById.get(note.deckName) ?? mainDeckId;
        const flds = `${note.front}\x1f${note.back}`;
        const sortField = plainSortField(note.front);
        notes.push({
            id: noteId,
            guid: note.guid,
            mid: ANKI_EXPORT_MODEL_ID,
            mod: nowSec,
            usn: 0,
            tags: note.tags.join(" "),
            flds,
            sfld: sortField,
            csum: fieldChecksum(sortField),
            flags: 0,
            data: "",
        });
        cards.push({
            id: cardId,
            nid: noteId,
            did: deckId,
            ord: 0,
            mod: nowSec,
            usn: 0,
            type: 0,
            queue: 0,
            due: index + 1,
            ivl: 0,
            factor: 0,
            reps: 0,
            lapses: 0,
            left: 0,
            odue: 0,
            odid: 0,
            flags: 0,
            data: "",
        });
    });

    return {
        rows: {
            schemaVersion: ANKI_EXPORT_SCHEMA_VERSION,
            crt: nowSec,
            mod: nowSec,
            scm: nowMs,
            usn: 0,
            ls: 0,
            confJson: JSON.stringify(conf),
            modelsJson: JSON.stringify(models),
            decksJson: JSON.stringify(decks),
            dconfJson: JSON.stringify(dconf),
            notes,
            cards,
            revlog: [],
            graves: [],
            deckId: mainDeckId,
            deckName: plan.deckName,
            modelId: ANKI_EXPORT_MODEL_ID,
            modelName,
        },
    };
}

/**
 * 纯函数：input → collection.anki2 行契约（media 引用已改写、字段已截断、guid 已去重）。
 * 单测可直接断言，也方便「先看行再生产字节」的调试路径。
 */
export function buildAnkiCollectionRows(input: AnkiExportInput): AnkiCollectionRows {
    return buildRowsFromPlan(planExport(input), input).rows;
}

// ---------- SQL（生产与单测共用的唯一建库口径） ----------

const ANKI_SCHEMA_SQL: readonly string[] = [
    `CREATE TABLE col (
        id integer primary key,
        crt integer not null,
        mod integer not null,
        scm integer not null,
        ver integer not null,
        dty integer not null,
        usn integer not null,
        ls integer not null,
        conf text not null,
        models text not null,
        decks text not null,
        dconf text not null,
        tags text not null
    )`,
    `CREATE TABLE notes (
        id integer primary key,
        guid text not null,
        mid integer not null,
        mod integer not null,
        usn integer not null,
        tags text not null,
        flds text not null,
        sfld integer not null,
        csum integer not null,
        flags integer not null,
        data text not null
    )`,
    `CREATE TABLE cards (
        id integer primary key,
        nid integer not null,
        did integer not null,
        ord integer not null,
        mod integer not null,
        usn integer not null,
        type integer not null,
        queue integer not null,
        due integer not null,
        ivl integer not null,
        factor integer not null,
        reps integer not null,
        lapses integer not null,
        left integer not null,
        odue integer not null,
        odid integer not null,
        flags integer not null,
        data text not null
    )`,
    `CREATE TABLE revlog (
        id integer primary key,
        cid integer not null,
        usn integer not null,
        ease integer not null,
        ivl integer not null,
        lastIvl integer not null,
        factor integer not null,
        time integer not null,
        type integer not null
    )`,
    `CREATE TABLE graves (
        usn integer not null,
        oid integer not null,
        type integer not null
    )`,
    "CREATE INDEX ix_notes_usn on notes (usn)",
    "CREATE INDEX ix_cards_usn on cards (usn)",
    "CREATE INDEX ix_revlog_usn on revlog (usn)",
    "CREATE INDEX ix_cards_nid on cards (nid)",
    "CREATE INDEX ix_cards_sched on cards (did, queue, due)",
];

/**
 * 行契约 → 建库 SQL（先 CREATE 再逐行 INSERT，参数化）。
 * 调用方（生产端或单测）只需 `db.exec/stmt.run` 顺序执行，就能得到 Anki 可读的 collection.anki2。
 */
export function buildAnkiCollectionSql(rows: AnkiCollectionRows): AnkiSqlStatement[] {
    if (!rows || typeof rows !== "object") {
        throw new Error("anki 导出：rows 必须是对象");
    }
    if (!Array.isArray(rows.notes) || !Array.isArray(rows.cards)) {
        throw new Error("anki 导出：rows.notes / rows.cards 必须是数组");
    }
    const out: AnkiSqlStatement[] = ANKI_SCHEMA_SQL.map((sql) => ({ sql, params: [] }));
    out.push({
        sql: "INSERT INTO col (id, crt, mod, scm, ver, dty, usn, ls, conf, models, decks, dconf, tags) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        params: [1, rows.crt, rows.mod, rows.scm, rows.schemaVersion, 0, rows.usn, rows.ls, rows.confJson, rows.modelsJson, rows.decksJson, rows.dconfJson, "{}"],
    });
    for (const note of rows.notes) {
        out.push({
            sql: "INSERT INTO notes (id, guid, mid, mod, usn, tags, flds, sfld, csum, flags, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            params: [note.id, note.guid, note.mid, note.mod, note.usn, note.tags, note.flds, note.sfld, note.csum, note.flags, note.data],
        });
    }
    for (const card of rows.cards) {
        out.push({
            sql: "INSERT INTO cards (id, nid, did, ord, mod, usn, type, queue, due, ivl, factor, reps, lapses, left, odue, odid, flags, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            params: [
                card.id, card.nid, card.did, card.ord, card.mod, card.usn, card.type, card.queue,
                card.due, card.ivl, card.factor, card.reps, card.lapses, card.left, card.odue, card.odid,
                card.flags, card.data,
            ],
        });
    }
    return out;
}

// ---------- 主入口 ----------

/**
 * 生成 `.apkg` 字节。
 * `writeCollection` 由宿主注入（生产端用 node:sqlite 打开临时文件 → 执行 `buildAnkiCollectionSql` → 读回字节）；
 * 本模块只负责行契约 + ZIP 打包，因此浏览器包不需要 SQLite。
 */
export async function buildAnkiPackageBytes(
    input: AnkiExportInput,
    writeCollection: (rows: AnkiCollectionRows) => Promise<Uint8Array> | Uint8Array,
): Promise<AnkiExportResult> {
    if (typeof writeCollection !== "function") {
        throw new Error("anki 导出：writeCollection 必须是函数（由宿主注入 node:sqlite 写库实现）");
    }
    const plan = planExport(input);
    const { rows } = buildRowsFromPlan(plan, input);
    const dbBytes = await writeCollection(rows);
    if (!(dbBytes instanceof Uint8Array) || dbBytes.length === 0) {
        throw new Error("anki 导出：writeCollection 必须返回非空 Uint8Array");
    }
    const entries: { name: string; data: Uint8Array }[] = [
        { name: "collection.anki2", data: dbBytes },
        { name: "media", data: textEncoder.encode(JSON.stringify(plan.media.manifest)) },
        ...plan.media.entries,
    ];
    const bytes = await writeDeflateZipAsync(entries);
    return {
        bytes,
        mediaManifest: plan.media.manifest,
        mediaNames: plan.media.names,
        stats: {
            notes: plan.notes.length,
            cards: plan.notes.length,
            media: plan.media.entries.length,
            skipped: plan.skipped,
        },
        issues: plan.issues,
    };
}
