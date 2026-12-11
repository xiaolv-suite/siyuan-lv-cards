/**
 * Obsidian SR 风格整篇文档间隔温故纯逻辑核心模块（Node 可单测，纯函数）。
 *
 * 核心设计目标：
 * 1. 零 Markdown 污染：文档排期数据保存在根文档块属性（custom-lv-note-*）；
 * 2. 独立轻量 FSRS/SM-2 排期模型：计算文档复习间隔、轮次与难度因数，截断 1~365 天；
 * 3. 调度与熔断隔离：整篇文档温故走独立温故流，不计入 8 次遗忘水蛭卡（Leech）熔断队列；
 * 4. 辅助顺延与退出：支持延期（Snooze 7天）与彻底移出温故流。
 */

import { resolveReadingResume } from "./incremental-learning";

export interface DocReviewItem {
    docId: string;
    title: string;
    hpath: string;
    lastReviewDate: string; // YYYYMMDD 或 YYYY-MM-DD
    intervalDays: number;
    reps: number;
    ease: number;
    isDue: boolean;
    dueDiffDays: number;
    deckId?: string;
}

export interface NextScheduleResult {
    nextInterval: number;
    nextReps: number;
    nextEase: number;
    nextDueDate: string;
}

/**
 * 格式化 Date 为 YYYYMMDD 字符串
 */
export function formatCompactDate(d: Date = new Date()): string {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${y}${m}${day}`;
}

/**
 * 解析 YYYYMMDD 或 YYYY-MM-DD 为 Date 对象（中午 12:00 避免跨时区抖动）；非法日期返回 null
 */
export function parseDateString(str: string): Date | null {
    const clean = String(str ?? "").replace(/-/g, "").trim();
    if (/^\d{8}$/.test(clean)) {
        const y = parseInt(clean.slice(0, 4), 10);
        const m = parseInt(clean.slice(4, 6), 10) - 1;
        const d = parseInt(clean.slice(6, 8), 10);
        const date = new Date(y, m, d, 12, 0, 0);
        if (!Number.isNaN(date.getTime()) && date.getFullYear() === y && date.getMonth() === m && date.getDate() === d) {
            return date;
        }
    }
    return null;
}

/**
 * 计算文档下一次温故间隔（基于标准轻量 FSRS/SM-2 模型）
 */
export function calculateDocNextSchedule(
    rating: 1 | 2 | 3 | 4, // 1: Again, 2: Hard, 3: Good, 4: Easy
    currentInterval: number,
    reps: number,
    ease: number,
    today: Date = new Date()
): NextScheduleResult {
    const safeInterval = Math.max(1, currentInterval || 1);
    const safeEase = Math.max(1.3, ease || 2.5);

    if (rating === 1) {
        const nextDate = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1, 12, 0, 0);
        return {
            nextInterval: 1,
            nextReps: 0,
            nextEase: Math.max(1.3, safeEase - 0.2),
            nextDueDate: formatCompactDate(nextDate),
        };
    }

    const nextReps = reps + 1;
    let nextEase = safeEase;
    if (rating === 2) nextEase = Math.max(1.3, safeEase - 0.15);
    if (rating === 4) nextEase = safeEase + 0.15;

    let nextInterval = 1;
    if (nextReps === 1) {
        nextInterval = rating === 2 ? 1 : (rating === 4 ? 4 : 2);
    } else if (nextReps === 2) {
        nextInterval = rating === 2 ? 3 : (rating === 4 ? 10 : 6);
    } else {
        const factor = rating === 2 ? 1.2 : (rating === 4 ? nextEase * 1.3 : nextEase);
        nextInterval = Math.round(safeInterval * factor);
    }

    // 边界极值截断：1 ~ 365 天
    const finalInterval = Math.min(365, Math.max(1, nextInterval));
    const nextDate = new Date(today.getFullYear(), today.getMonth(), today.getDate() + finalInterval, 12, 0, 0);
    const nextDueDate = formatCompactDate(nextDate);

    return {
        nextInterval: finalInterval,
        nextReps,
        nextEase: Math.round(nextEase * 100) / 100,
        nextDueDate,
    };
}

/**
 * 组装 SQL 查询所有已加入温故流的文档列表
 * 放宽检索上限至 2000 篇，优先调度更早加入/更早更新的待复习文档，
 * 彻底消除硬编码 LIMIT 200 导致的长期未改动文档复习饥饿
 */
export function buildDocReviewQuerySql(limit: number = 2000): string {
    const safeLimit = Math.min(5000, Math.max(50, limit));
    return `SELECT id, content, hpath, ial 
            FROM blocks 
            WHERE type = 'd' 
              AND (ial LIKE '%custom-lv-note-review="true"%' OR ial LIKE '%custom-lv-note-review=''true''%' OR ial LIKE '%custom-lv-note-review=true%') 
            ORDER BY updated ASC LIMIT ${safeLimit};`;
}

export async function queryDocReviewRowsWithClosedFallback(deps: {
    sqlQuery: (stmt: string) => Promise<any[]>;
    listAllNotebooks?: () => Promise<Array<{ id: string; closed?: boolean }>>;
    openNotebook?: (id: string) => Promise<void>;
    targetDocId?: string;
    limit?: number;
}): Promise<any[]> {
    const sql = buildDocReviewQuerySql(deps.limit);
    let rows = await deps.sqlQuery(sql);
    const list = Array.isArray(rows) ? rows : [];
    const needRetry = list.length === 0 || (deps.targetDocId ? !list.some((r) => String(r?.id ?? "") === deps.targetDocId) : false);
    if (needRetry && typeof deps.listAllNotebooks === "function" && typeof deps.openNotebook === "function") {
        try {
            const notebooks = await deps.listAllNotebooks();
            const closedNotebooks = (Array.isArray(notebooks) ? notebooks : []).filter((n) => n && n.closed && n.id);
            if (closedNotebooks.length > 0) {
                await Promise.all(closedNotebooks.map((n) => deps.openNotebook!(n.id).catch(() => undefined)));
                rows = await deps.sqlQuery(sql);
                return Array.isArray(rows) ? rows : [];
            }
        } catch {
            /* 忽略解锁失败，保留初查结果 */
        }
    }
    return list;
}

/**
 * 从思源 ial 字符串提取指定属性
 */
export function extractAttrFromIal(ial: unknown, attrName: string): string {
    if (!ial) return "";
    if (typeof ial === "object" && ial !== null) {
        const val = (ial as Record<string, unknown>)[attrName];
        if (val !== undefined && val !== null) return String(val).trim();
        try {
            const raw = JSON.stringify(ial);
            const m = raw.match(new RegExp(`"${attrName}"\\s*:\\s*"([^"]*)"`, "i"));
            if (m) return m[1];
        } catch { /* ignore */ }
    }
    const str = String(ial);
    const regex = new RegExp(`${attrName}=["']([^"']*)["']`, "i");
    const m = str.match(regex);
    return m ? m[1] : "";
}

/**
 * 将数据库查询行解析为 DocReviewItem 对象
 */
export function parseDocReviewItem(
    row: any,
    today: Date = new Date(),
    options?: { deckIdHint?: string },
): DocReviewItem {
    const ial = row?.ial;
    const lastReviewDate = extractAttrFromIal(ial, "custom-lv-note-last-review") || formatCompactDate(today);
    const intervalDays = parseInt(extractAttrFromIal(ial, "custom-lv-note-interval") || "1", 10) || 1;
    const reps = parseInt(extractAttrFromIal(ial, "custom-lv-note-reps") || "0", 10) || 0;
    const ease = parseFloat(extractAttrFromIal(ial, "custom-lv-note-ease") || "2.5") || 2.5;
    // 3.9 V2 卡不写 custom-riff-decks：调用方可注入 reviewSet 解析结果（deckIdHint），否则回退旧 IAL。
    const deckId = String(options?.deckIdHint ?? "").trim() || extractAttrFromIal(ial, "custom-riff-decks") || "default";

    // 计算到期日：全部归一化到本地零点再取整日差。
    // 旧实现拿"现在墙钟时间"直接减"正午到期时刻"再 floor——上午（00:00~12:00）打开时
    // diffMs 为负小数、floor 后恒为 -1，当天明明到期却显示"未到期"，中午后才翻正。
    // 非法或损坏日期返回 null：保守视为立即到期，避免文档永远失踪。
    const lastDate = parseDateString(lastReviewDate);
    let dueDiffDays: number;
    let isDue: boolean;
    if (!lastDate) {
        dueDiffDays = 0;
        isDue = true;
    } else {
        const dueCal = new Date(lastDate.getFullYear(), lastDate.getMonth(), lastDate.getDate() + intervalDays);
        const todayCal = new Date(today.getFullYear(), today.getMonth(), today.getDate());
        dueDiffDays = Math.round((todayCal.getTime() - dueCal.getTime()) / 86400000);
        isDue = dueDiffDays >= 0;
    }

    const rawTitle = String(row.content ?? "").split("\n")[0].trim() || (row.hpath ? String(row.hpath).split("/").pop() : "") || "未命名文档";

    return {
        docId: String(row.id),
        title: rawTitle,
        hpath: String(row.hpath ?? ""),
        lastReviewDate,
        intervalDays,
        reps,
        ease,
        isDue,
        dueDiffDays,
        deckId,
    };
}

/**
 * 构造评分后写入思源块属性字典
 */
export function buildDocReviewAttrs(
    rating: 1 | 2 | 3 | 4,
    current: DocReviewItem,
    today: Date = new Date()
): Record<string, string> {
    const next = calculateDocNextSchedule(rating, current.intervalDays, current.reps, current.ease, today);
    return {
        "custom-lv-note-review": "true",
        "custom-lv-note-last-review": formatCompactDate(today),
        "custom-lv-note-interval": String(next.nextInterval),
        "custom-lv-note-reps": String(next.nextReps),
        "custom-lv-note-ease": String(next.nextEase),
    };
}

/**
 * 构造延期 7 天块属性字典
 */
export function buildDocSnoozeAttrs(
    current: DocReviewItem,
    snoozeDays: number = 7,
    today: Date = new Date()
): Record<string, string> {
    const nextInterval = current.intervalDays + snoozeDays;
    return {
        "custom-lv-note-review": "true",
        "custom-lv-note-last-review": formatCompactDate(today),
        "custom-lv-note-interval": String(nextInterval),
    };
}

/**
 * 构造移出温故流属性字典（彻底清理温故流关联属性，避免残留脏排期）
 * 注意：思源内核 /api/attr/setBlockAttrs 传 "" 只会保留空值键（IAL 永久残留 5 个死键），
 * 只有传 null 才会真正把键从块属性与 attributes 索引表删除。
 */
export function buildDocRemoveAttrs(): Record<string, string | null> {
    return {
        "custom-lv-note-review": null,
        "custom-lv-note-last-review": null,
        "custom-lv-note-interval": null,
        "custom-lv-note-reps": null,
        "custom-lv-note-ease": null,
    };
}

/**
 * 构造初始加入温故流属性字典
 */
export function buildDocInitialAttrs(today: Date = new Date(), initialInterval: number = 1): Record<string, string> {
    return {
        "custom-lv-note-review": "true",
        "custom-lv-note-last-review": formatCompactDate(today),
        "custom-lv-note-interval": String(initialInterval),
        "custom-lv-note-reps": "0",
        "custom-lv-note-ease": "2.5",
    };
}

/* =========================================================================
 * 长文温故的阅读断点衔接（WO-09）
 *
 * 断点本体存在插件独立数据文件（PROGRESSIVE_POSITION_STORAGE_KEY），
 * 绝不写进用户 Markdown，也不占用块属性；本模块只负责把「断点 + 文档形态」
 * 解释成复习页可直接执行的恢复目标：
 *   - 普通长文 → 滚动比例（scroll）
 *   - 选中块定位 → 块锚点（block）
 *   - PDF       → 页码（page），并给出带 #page 的恢复地址
 * 断点缺失/损坏 → 安全回退到开头（degraded=true，不抛错、不白屏）。
 * ========================================================================= */

export type DocReadingKind = "scroll" | "pdf";

export interface DocReadingResume {
    docId: string;
    /** 复习页可执行动作：start 从头 / scroll 滚动比例 / block 块锚点 / pdf-page 页码 */
    kind: "start" | "scroll" | "block" | "pdf-page";
    scrollRatio: number;
    page?: number;
    blockId?: string;
    /** PDF 恢复地址（含 #page=N）；非 PDF 为空 */
    href?: string;
    degraded: boolean;
    reason?: "missing" | "corrupt";
}

/** 判断目标是否是 PDF（localPath / hpath / 资源地址均可，允许已带 #page 或 ?page 片段） */
export function isPdfReadingTarget(source?: string | null): boolean {
    const text = String(source ?? "").trim();
    if (!text) return false;
    return /\.pdf(?:[?#].*)?$/i.test(text) || /[?&]page=\d+/i.test(text) || /#page=\d+/i.test(text);
}

export function detectDocReadingKind(source?: string | null): DocReadingKind {
    return isPdfReadingTarget(source) ? "pdf" : "scroll";
}

/**
 * 生成 PDF 页码恢复地址：保留原有 query，用标准 #page=N 片段定位。
 * 已带 #page 的地址会被替换，避免出现 `#page=3#page=5`。
 */
export function buildPdfResumeHref(src: string, page: number): string {
    const base = String(src ?? "").trim();
    if (!base) return "";
    const target = Math.max(1, Math.floor(Number(page) || 1));
    const [withoutHash] = base.split("#");
    return `${withoutHash}#page=${target}`;
}

/**
 * 把文献条目 + 断点合成为恢复计划。
 * options.pdfSrc：PDF 资源地址（条目本身只存文档 hpath 时由调用方补全）。
 */
export function buildDocReadingResume(
    item: { docId?: string; hpath?: string; title?: string },
    position: unknown,
    options?: { pdfSrc?: string | null },
): DocReadingResume {
    const docId = String(item?.docId ?? "").trim();
    const pdfSrc = String(options?.pdfSrc ?? "").trim();
    const pdfTarget = isPdfReadingTarget(pdfSrc) || isPdfReadingTarget(item?.hpath);
    const plan = resolveReadingResume(position);

    if (pdfTarget) {
        const page = plan.mode === "page" && plan.page ? plan.page : 1;
        return {
            docId,
            kind: "pdf-page",
            scrollRatio: plan.scrollRatio,
            page,
            href: buildPdfResumeHref(pdfSrc || String(item?.hpath ?? ""), page),
            degraded: plan.degraded,
            ...(plan.reason ? { reason: plan.reason } : {}),
        };
    }

    if (plan.mode === "block") {
        return {
            docId,
            kind: "block",
            scrollRatio: plan.scrollRatio,
            ...(plan.blockId ? { blockId: plan.blockId } : {}),
            degraded: plan.degraded,
            ...(plan.reason ? { reason: plan.reason } : {}),
        };
    }

    return {
        docId,
        kind: plan.mode === "start" ? "start" : "scroll",
        scrollRatio: plan.scrollRatio,
        degraded: plan.degraded,
        ...(plan.reason ? { reason: plan.reason } : {}),
    };
}

/** 复习页顶部提示文案：损坏断点要明确告诉用户「已回到开头」，而不是静默丢位置 */
export function describeDocReadingResume(resume: DocReadingResume): string {
    if (resume.kind === "pdf-page") {
        return resume.degraded ? "断点不可用，已从第 1 页开始" : `从第 ${resume.page ?? 1} 页继续`;
    }
    if (resume.kind === "block") return resume.degraded ? "断点不可用，已回到开头" : "从上次标注的段落继续";
    if (resume.kind === "scroll") {
        if (resume.degraded) return "断点不可用，已回到开头";
        const percent = Math.round((resume.scrollRatio ?? 0) * 100);
        return `从上次阅读位置继续（${percent}%）`;
    }
    return resume.degraded ? "断点不可用，已回到开头" : "从头开始阅读";
}
