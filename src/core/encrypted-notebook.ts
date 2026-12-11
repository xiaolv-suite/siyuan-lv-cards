/**
 * 加密笔记本准入（3.9 适配）。
 *
 * 背景：加密笔记本在未解锁或跨接口读写时会让内核返回不完整数据/直接报错；闪卡会同时读
 * SQL 块索引、块属性、资源引用，并写 custom-riff-decks 等属性，不能只让某一个入口“碰运气”。
 *
 * 本模块只做三件事：
 * 1) 归一化 Notebook 访问标记（encrypted/unlocked）；
 * 2) 一个可缓存的 gate：块 → 笔记本 → 是否加密（IO 由调用方注入，便于单测）；
 * 3) 统一提示文案，避免每个入口各写一套。
 *
 * 失败策略：取不到笔记本列表或块归属时放行（保持旧行为），只拦“已确认属于加密本”的目标；
 * 已有内核侧的最终校验兜底，避免因一次读失败让用户完全无法制卡。
 */

export interface NotebookAccessLike {
    id: string;
    name?: string;
    encrypted?: boolean;
    unlocked?: boolean;
    closed?: boolean;
}

export interface EncryptedCheckResult {
    ok: boolean;
    /** 命中的加密笔记本 ID（去重、按发现顺序）。 */
    notebookIDs: string[];
    /** 命中的加密笔记本名称（与 notebookIDs 等长，缺失名称时回退 ID）。 */
    names: string[];
    /** 加密笔记本内的块 ID（checkBlocks 才有）。 */
    blockedBlockIDs: string[];
}

export interface EncryptedNotebookGateDeps {
    listNotebooks: () => Promise<NotebookAccessLike[]>;
    /** 块 ID → 所属笔记本 ID；查不到的块不出现在 Map 中。 */
    blockNotebooks: (blockIDs: string[]) => Promise<Map<string, string>>;
}

export interface EncryptedNotebookGate {
    /** 丢弃笔记本缓存；笔记本增删/同步后调用。 */
    invalidate(): void;
    /** 直接用一份最新笔记本列表刷新缓存（UI 已拉到列表时顺手同步）。 */
    prime(notebooks: readonly NotebookAccessLike[]): void;
    encryptedNotebookIDs(): string[];
    isEncryptedNotebookID(notebookID: string): boolean;
    /** 已缓存的加密本名称（供 DOM 兜底提示；未知返回空串）。 */
    encryptedNotebookName(notebookID: string): string;
    /** 单个笔记本准入（制卡落点、重新排期等）。 */
    checkNotebook(notebookID: string): Promise<EncryptedCheckResult>;
    /** 批量块准入（入组、文档温故、批量操作）。 */
    checkBlocks(blockIDs: readonly string[]): Promise<EncryptedCheckResult>;
}

/** 加密本判定：内核 lsNotebooks 会给 encrypted（3.9 起也带 unlocked/state）。 */
export function isEncryptedNotebook(notebook: NotebookAccessLike | null | undefined): boolean {
    if (!notebook) return false;
    if (notebook.encrypted === true) return true;
    const state = String((notebook as { state?: unknown }).state ?? "");
    return state === "Locked" || state === "Unlocked" || state === "Unlocking" || state === "Locking";
}

/** 加密本即使已解锁也不纳入闪卡流程：跨接口读写与资源 `?box=` 语义不稳定，统一拒绝。 */
export function isEncryptedNotebookBlocked(notebook: NotebookAccessLike | null | undefined): boolean {
    return isEncryptedNotebook(notebook);
}

function emptyResult(): EncryptedCheckResult {
    return { ok: true, notebookIDs: [], names: [], blockedBlockIDs: [] };
}

function collect(notebookMap: Map<string, string>, ids: Iterable<string>, blockedBlocks: string[] = []): EncryptedCheckResult {
    const notebookIDs: string[] = [];
    const names: string[] = [];
    for (const id of ids) {
        if (!id || !notebookMap.has(id) || notebookIDs.includes(id)) continue;
        notebookIDs.push(id);
        names.push(notebookMap.get(id) || id);
    }
    return {
        ok: notebookIDs.length === 0,
        notebookIDs,
        names,
        blockedBlockIDs: blockedBlocks,
    };
}

/**
 * 缓存笔记本“是否加密”的 gate。笔记本列表的读取按需发生，失败时放行且不写坏缓存。
 */
export function createEncryptedNotebookGate(deps: EncryptedNotebookGateDeps): EncryptedNotebookGate {
    let encrypted: Map<string, string> | null = null;
    let pending: Promise<Map<string, string>> | null = null;

    const buildMap = (list: readonly NotebookAccessLike[]): Map<string, string> => {
        const map = new Map<string, string>();
        for (const notebook of list ?? []) {
            const id = String(notebook?.id ?? "").trim();
            if (!id || !isEncryptedNotebookBlocked(notebook)) continue;
            map.set(id, String(notebook?.name ?? "").trim() || id);
        }
        return map;
    };

    const load = async (): Promise<Map<string, string>> => {
        if (encrypted) return encrypted;
        if (pending) return pending;
        pending = deps.listNotebooks()
            .then(list => {
                encrypted = buildMap(list);
                return encrypted;
            })
            .catch(() => {
                // 读失败不缓存空结果，下一次入口仍会重试；本次放行交给内核兜底。
                return new Map<string, string>();
            })
            .finally(() => {
                pending = null;
            });
        return pending;
    };

    const invalidate = () => {
        encrypted = null;
        pending = null;
    };

    return {
        invalidate,
        prime(notebooks) {
            encrypted = buildMap(notebooks ?? []);
        },
        encryptedNotebookIDs() {
            return encrypted ? [...encrypted.keys()] : [];
        },
        isEncryptedNotebookID(notebookID) {
            const id = String(notebookID ?? "").trim();
            return Boolean(id && encrypted?.has(id));
        },
        encryptedNotebookName(notebookID) {
            const id = String(notebookID ?? "").trim();
            return (id && encrypted?.get(id)) || "";
        },
        async checkNotebook(notebookID) {
            const id = String(notebookID ?? "").trim();
            if (!id) return emptyResult();
            const map = await load();
            return collect(map, [id]);
        },
        async checkBlocks(blockIDs) {
            const ids = [...new Set((blockIDs ?? []).map(id => String(id ?? "").trim()).filter(Boolean))];
            if (ids.length === 0) return emptyResult();
            const map = await load();
            if (map.size === 0) return emptyResult();
            let blockMap: Map<string, string>;
            try {
                blockMap = await deps.blockNotebooks(ids);
            } catch {
                return emptyResult();
            }
            const blockedBlockIDs: string[] = [];
            const hitNotebooks: string[] = [];
            for (const blockID of ids) {
                const notebookID = String(blockMap?.get(blockID) ?? "").trim();
                if (!notebookID || !map.has(notebookID)) continue;
                blockedBlockIDs.push(blockID);
                if (!hitNotebooks.includes(notebookID)) hitNotebooks.push(notebookID);
            }
            return collect(map, hitNotebooks, blockedBlockIDs);
        },
    };
}

function pickTemplate(i18n: Record<string, any> | null | undefined, keys: string[], fallback: string): string {
    for (const key of keys) {
        const value = i18n?.[key];
        if (typeof value === "string" && value.trim()) return value;
    }
    return fallback;
}

/** 单个/少量笔记本被拒时的用户提示（含名称，便于用户定位）。 */
export function encryptedNotebookBlockedMessage(
    i18n: Record<string, any> | null | undefined,
    result: EncryptedCheckResult,
): string {
    if (result.ok) return "";
    const name = String(result.names[0] ?? "").trim();
    if (!name) {
        return pickTemplate(i18n, ["encryptedNotebookBlockedUnknown"], "内容位于加密笔记本，暂不支持闪卡制卡、入组、文档温故与复习。请改用普通笔记本。");
    }
    const template = pickTemplate(i18n, ["encryptedNotebookBlocked"], "「${name}」是加密笔记本，暂不支持闪卡制卡、入组、文档温故与复习。请改用普通笔记本。");
    return template.replace("${name}", name);
}

/** 批量操作部分被跳过时的提示（不抛出，尽量完成其余块）。 */
export function encryptedNotebookSkippedMessage(
    i18n: Record<string, any> | null | undefined,
    skipped: number,
): string {
    const template = pickTemplate(i18n, ["encryptedNotebookSkipped"], "已跳过 ${n} 个加密笔记本中的块：加密笔记本暂不支持闪卡制卡、入组、文档温故与复习。");
    return template.replace("${n}", String(Math.max(0, skipped)));
}
