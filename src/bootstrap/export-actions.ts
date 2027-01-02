import { sanitizeLvUserError } from "@/libs/lv-notice-kit";
import { resolvePortalRoot } from "@/libs/core/lv-window-bus";
/**
 * WO-13 装配层：Anki `.apkg` 导出 / Markdown 打印复习卷 / CardSchema-Template 设计器 /
 * RemNote·Readwise 导入。
 *
 * 边界（本单硬约束）：
 * - **只读导出**：卡片正文一律走 `lvcards-export` 的「完整分页 + 原始 Markdown」链路，
 *   绝不写回块内容/块属性；导出失败只报错，不修改任何用户数据。
 * - **导入只新增**：外部导入新建「导入文档 + 新块」，不改既有笔记；新块按卡组入组后才是真卡。
 * - **模板设计器只写 V2 实体**：`cardSchema` / `cardTemplate` 走 `mutateEntities` + 乐观锁
 *   `expectedRevisionID`，绝不触碰用户 Markdown，也不伪造「已保存」。
 * - UI 一律 `simpleDialog` / `svelteDialog`：自动获得 Esc / 焦点归还 / 移动端底部形态；
 *   本模块不直接 new Dialog，避免绕开弹层栈（AS-1 教训）。
 */

import { createDocWithMd, listAllNotebooks, sqlQuery } from "@/api/siyuan";
import { hasV2TransportAvailable, listDecksDualTrack, queryCardsDualTrack } from "@/api/v2-adapter";
import { addRiffCards, enrollCardsDualTrack } from "@/api/due-shared";
import { getFlashcardEntity, listFlashcardEntities, mutateFlashcardEntities } from "@/api/v2-client";
import { downloadFile } from "@/core/data-transfer";
import { encryptedNotebookBlockedMessage, isEncryptedNotebook } from "@/core/encrypted-notebook";
import type { LvPackageCard } from "@/core/lvcards-package";
import {
    deckCardRowsFromRiffBlocks,
    LvCardsExportError,
    readCardsForExportRows,
    readDeckCardsForExport,
} from "@/core/lvcards-export";
import { parseMediaRefs } from "@/core/media-refs";
import { localDate } from "@/core/revlog";
import { createTtsSession, type TtsSession } from "@/core/review-audio";
import { simpleDialog, svelteDialog } from "@/libs/dialog";
import { lvLog } from "@/libs/log";
import { tx } from "@/libs/i18n-tx";
import { pickDeckWithTree } from "@/ui/deck-tree-picker-launcher";

// WO-13 能力模块（均为纯逻辑 + 依赖注入；此处只做真实数据装配）
import { buildAnkiPackageBytes, type AnkiExportCard, type AnkiExportMedia } from "@/core/anki-export";
import { readAssetsAsBytes, writeNodeCollection } from "@/api/anki-export-host";
import { buildPrintSheet } from "@/core/print-sheet-export";
import { detectExternalFormat, parseExternalExport, type ExternalImportCard } from "@/core/remnote-readwise-import";

const ALL_DECKS = "__all__";
const IMPORT_MAX_CHARS = 8 * 1024 * 1024;
const EXPORT_DIALOG_STYLE_ID = "lv-wo13-dialog-styles";

/**
 * 导出/导入弹窗的**作用域内**移动端触达规则（不碰全局基础类）：
 * 390×844 下按钮/下拉/输入框至少 44px，桌面沿用思源自身密度。
 * 颜色一律走主题令牌，深浅主题自适应；不写死任何 hex。
 */
function ensureExportDialogStyles(doc: Document = document): void {
    if (doc.getElementById(EXPORT_DIALOG_STYLE_ID)) return;
    const style = doc.createElement("style");
    style.id = EXPORT_DIALOG_STYLE_ID;
    style.textContent = `
.lv-wo13-export, .lv-wo13-print, .lv-wo13-import { gap: var(--lv-space-2, 10px); }
@media (max-width: 780px) {
    .lv-wo13-export .b3-button, .lv-wo13-print .b3-button, .lv-wo13-import .b3-button,
    .lv-wo13-export .b3-select, .lv-wo13-print .b3-select, .lv-wo13-import .b3-select,
    .lv-wo13-export .b3-text-field, .lv-wo13-print .b3-text-field, .lv-wo13-import .b3-text-field {
        min-height: 44px;
    }
    .lv-wo13-export .lv-wo13-actions, .lv-wo13-print .lv-wo13-actions, .lv-wo13-import .lv-wo13-actions {
        flex-wrap: wrap;
    }
}
`;
    doc.head.append(style);
}

function newOperationID(): string {
    try {
        if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
    } catch {
        // 受限环境兜底
    }
    return `lv-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
}

/** 二进制下载：`downloadFile` 只吃字符串，`.apkg` 必须走 Blob（否则 UTF-8 编码会毁掉 SQLite/ZIP 字节） */
function downloadBytes(filename: string, bytes: Uint8Array, mimeType: string, anchorEl?: HTMLElement | null): void {
    const portalRoot = resolvePortalRoot(anchorEl);
    const ownerDoc = portalRoot.ownerDocument ?? document;
    const blob = new Blob([bytes as unknown as BlobPart], { type: mimeType });
    const url = URL.createObjectURL(blob);
    try {
        const anchor = ownerDoc.createElement("a");
        anchor.href = url;
        anchor.download = filename;
        anchor.rel = "noopener";
        portalRoot.appendChild(anchor);
        anchor.click();
        anchor.remove();
    } finally {
        // 有的宿主在 click 后立即回收会导致下载为空，延迟释放
        setTimeout(() => { try { URL.revokeObjectURL(url); } catch { /* 旁路 */ } }, 10_000);
    }
}

interface DeckChoice { id: string; name: string; }

async function listDeckChoices(plugin: any): Promise<DeckChoice[]> {
    const decks = await listDecksDualTrack(plugin?.flashcardV2?.state ?? null);
    return (decks ?? [])
        .map(deck => ({ id: String(deck?.id ?? ""), name: String(deck?.name ?? "") }))
        .filter(deck => deck.id && deck.name);
}

interface ScopedCard { card: LvPackageCard; deckName: string; }

/**
 * 读取导出范围内的卡片（原始 Markdown，不经 HTML 净化）。
 * 单卡组失败不连坐全量：全量导出时失败的卡组记入 issues，由调用方提示「哪些卡组没导成」。
 */
async function readScopedCards(
    plugin: any,
    deckID: string,
    deckName: string,
): Promise<{ items: ScopedCard[]; skipped: number }> {
    const v2State = plugin?.flashcardV2?.state ?? null;
    const readPage = async (id: string, page: number, pageSize: number) => {
        const isV2 = v2State === "Active" && hasV2TransportAvailable();
        const pageData = await queryCardsDualTrack({
            v2State,
            deckID: id,
            page,
            pageSize,
            ...(isV2 ? { groupBySource: false } : {}),
        });
        if (!isV2) return pageData;
        // V2 同源多卡按 cardID 平铺；行身份取 cardID、源块取 sourceID（与 deck-manager 分享包同口径）
        return {
            rows: deckCardRowsFromRiffBlocks(pageData.blocks ?? []),
            total: pageData.total,
            pageCount: pageData.pageCount,
        };
    };
    const rows = await readDeckCardsForExport(deckID, readPage, 500);
    const { cards, skipped } = await readCardsForExportRows(rows, sqlQuery);
    return { items: cards.map(card => ({ card, deckName })), skipped };
}

/** `==挖空==` → `[…]`：正面只留提示，答案面保留原文 */
function maskCloze(markdown: string): string {
    return String(markdown ?? "").replace(/==([\s\S]+?)==/g, "[…]");
}

function firstParagraph(markdown: string): string {
    const text = String(markdown ?? "").trim();
    if (!text) return "";
    const split = text.split(/\n\s*\n/);
    return split[0] ?? text;
}

/**
 * 卡片 → Anki 正/背面。
 * 没有可判定答案的卡（只有正文、无 answer 且非挖空）不导出：宁缺不假（panel 里如实计入 skipped）。
 */
export function splitCardFaces(card: LvPackageCard): { front: string; back: string } | null {
    const markdown = String(card.markdown ?? "").trim();
    const answer = String(card.answer ?? "").trim();
    const question = String(card.question ?? "").trim();
    if (question && answer) {
        return { front: question, back: card.memo ? `${answer}\n\n> ${card.memo}` : answer };
    }
    if (answer) return { front: markdown || firstParagraph(markdown), back: answer };
    if (card.kind === "cloze") {
        const masked = maskCloze(markdown);
        // 导出到 Anki 时不能把思源保留标记 ==…== 写进 Q/A 背面（回读会判非法标记丢卡）：
        // 正面用 […] 遮答案，背面去掉定界符、保留答案文本。
        return masked === markdown ? null : { front: masked, back: markdown.replace(/==([\s\S]+?)==/g, "$1") };
    }
    const paragraphs = markdown.split(/\n\s*\n/).filter(part => part.trim());
    if (paragraphs.length >= 2) {
        return { front: paragraphs[0]!.trim(), back: paragraphs.slice(1).join("\n\n").trim() };
    }
    return null;
}

export function collectMediaNames(texts: readonly string[]): string[] {
    const names = new Set<string>();
    for (const text of texts) {
        const { refs } = parseMediaRefs(text);
        for (const ref of refs) {
            // `assets/x.png?box=...`：查询串是思源的资源归属标记，不是文件名
            const normalized = String(ref.normalized ?? "").split("?")[0]!.trim();
            if (normalized) names.add(normalized);
        }
    }
    return [...names];
}

function readableExportError(error: unknown): string {
    if (error instanceof LvCardsExportError) {
        if (error.code === "empty-deck") return "该卡组没有可导出的卡片（源块正文为空）";
        if (error.code === "incomplete-deck") return "分页数据自相矛盾，已中止导出（避免导出残缺卡片）";
        return "读取卡片失败";
    }
    return sanitizeLvUserError(error);
}

// ---------------------------------------------------------------------------
// Anki .apkg 导出
// ---------------------------------------------------------------------------

export async function openPluginAnkiExport(plugin: any): Promise<void> {
    ensureExportDialogStyles();
    let decks: DeckChoice[] = [];
    try {
        decks = await listDeckChoices(plugin);
    } catch (error) {
        plugin?.showNotice?.(tx(plugin?.i18n, "c1254_cards_0281", "读取卡组失败：${error}", { error: readableExportError(error) }), 3600, "error");
        return;
    }

    const host = document.createElement("div");
    host.className = "b3-typography lv-wo13-export";
    host.style.display = "flex";
    host.style.flexDirection = "column";
    host.style.gap = "10px";
    host.style.minWidth = "0";

    const intro = el("div", "ft__on-surface", "导出为 Anki 卡包（.apkg）：正文、标签与本地图片/音频一起打包，可被 Anki 重新导入。导出只读，不改动笔记。");
    intro.style.fontSize = "12px";
    host.append(intro);

    const deckLabel = el("label", "b3-label");
    deckLabel.append(el("div", "b3-label__text", "导出范围"));
    const deckSelect = el("select", "b3-select");
    const allOption = el("option", "", "全部卡组（按卡组名分层）");
    allOption.value = ALL_DECKS;
    deckSelect.append(allOption);
    for (const deck of decks) {
        const option = el("option", "", deck.name);
        option.value = deck.id;
        deckSelect.append(option);
    }
    deckLabel.append(deckSelect);
    host.append(deckLabel);

    const mediaLabel = el("label", "b3-label");
    const mediaRow = el("div", "fn__flex");
    mediaRow.style.alignItems = "center";
    mediaRow.style.gap = "6px";
    const mediaToggle = el("input") as HTMLInputElement;
    mediaToggle.type = "checkbox";
    mediaToggle.checked = true;
    mediaRow.append(mediaToggle, el("span", "b3-label__text", "包含图片/音频媒体（读取失败会在结果里逐条列出）"));
    mediaLabel.append(mediaRow);
    host.append(mediaLabel);

    const status = el("div", "ft__on-surface");
    status.style.fontSize = "12px";
    status.style.whiteSpace = "pre-wrap";
    status.setAttribute("role", "status");
    host.append(status);

    const footer = el("div", "fn__flex lv-wo13-actions");
    footer.style.justifyContent = "flex-end";
    footer.style.gap = "8px";
    const cancel = el("button", "b3-button b3-button--cancel", "取消") as HTMLButtonElement;
    const run = el("button", "b3-button b3-button--text", "开始导出") as HTMLButtonElement;
    footer.append(cancel, run);
    host.append(footer);

    const dialog = simpleDialog({ title: "导出 Anki 卡包（.apkg）", ele: host, width: "min(560px, 94vw)" });
    cancel.addEventListener("click", () => dialog.close());

    let busy = false;
    run.addEventListener("click", () => {
        void (async () => {
            if (busy) return;
            busy = true;
            run.disabled = true;
            cancel.disabled = true;
            const setStatus = (text: string) => { status.textContent = text; };
            try {
                const scope = deckSelect.value === ALL_DECKS
                    ? decks
                    : decks.filter(deck => deck.id === deckSelect.value);
                if (scope.length === 0) throw new Error("没有可导出的卡组");
                const items: ScopedCard[] = [];
                const issues: string[] = [];
                let skipped = 0;
                for (const deck of scope) {
                    setStatus(`正在读取「${deck.name}」…`);
                    try {
                        const { items: read, skipped: deckSkipped } = await readScopedCards(plugin, deck.id, deck.name);
                        items.push(...read);
                        skipped += deckSkipped;
                        if (read.length === 0) issues.push(`卡组「${deck.name}」没有可导出卡片`);
                    } catch (error) {
                        issues.push(`卡组「${deck.name}」读取失败：${readableExportError(error)}`);
                    }
                }
                if (items.length === 0) throw new Error(`没有可导出的卡片${issues.length ? `（${issues[0]}）` : ""}`);

                const cards: AnkiExportCard[] = [];
                for (const item of items) {
                    const faces = splitCardFaces(item.card);
                    if (!faces || !faces.front.trim() || !faces.back.trim()) {
                        skipped++;
                        issues.push(`卡片 ${item.card.id} 缺少可判定答案，未导出`);
                        continue;
                    }
                    cards.push({
                        id: item.card.id,
                        front: faces.front,
                        back: faces.back,
                        tags: Array.isArray(item.card.tags) ? item.card.tags : [],
                        deck: item.deckName,
                    });
                }
                if (cards.length === 0) throw new Error("没有卡片同时具备正/背面，已中止（避免导出空包）");

                let media: AnkiExportMedia[] = [];
                if (mediaToggle.checked) {
                    const names = collectMediaNames(cards.flatMap(card => [card.front, card.back]));
                    if (names.length > 0) {
                        setStatus(`正在读取 ${names.length} 个媒体文件…`);
                        const bytesByName = await readAssetsAsBytes(names);
                        media = [...bytesByName.entries()].map(([name, bytes]) => ({ name, bytes }));
                        const missing = names.filter(name => !bytesByName.has(name));
                        if (missing.length > 0) issues.push(`缺少媒体文件：${missing.slice(0, 5).join("、")}${missing.length > 5 ? ` 等 ${missing.length} 个` : ""}`);
                    }
                }

                setStatus("正在打包（.apkg）…");
                const deckName = scope.length === 1 ? scope[0]!.name : "小驴闪卡导出";
                const result = await buildAnkiPackageBytes(
                    { deckName, cards, media, now: Date.now() },
                    writeNodeCollection,
                );
                const filename = `${deckName}-${localDate(Date.now())}.apkg`;
                downloadBytes(filename, result.bytes, "application/octet-stream");
                const summary = [
                    `已导出 ${result.stats.notes} 张卡片 → ${filename}`,
                    result.stats.media > 0 ? `媒体 ${result.stats.media} 个` : "",
                    skipped > 0 ? `跳过 ${skipped} 张（无答案/空源）` : "",
                    ...issues.slice(0, 6),
                    ...result.issues.slice(0, 6),
                ].filter(Boolean).join("\n");
                setStatus(summary);
                plugin?.showNotice?.(tx(plugin?.i18n, "c1254_cards_0282", "Anki 卡包已导出：${count} 张", { count: result.stats.notes }), 3200, "info");
            } catch (error) {
                const message = readableExportError(error);
                setStatus(`导出失败：${message}`);
                lvLog("error", `[wo13] anki export failed: ${message}`);
                plugin?.showNotice?.(tx(plugin?.i18n, "c1254_cards_0283", "导出失败：${message}", { message }), 4200, "error");
            } finally {
                busy = false;
                run.disabled = false;
                cancel.disabled = false;
            }
        })();
    });
}

// ---------------------------------------------------------------------------
// Markdown / HTML 打印复习卷
// ---------------------------------------------------------------------------

export async function openPluginPrintSheet(plugin: any): Promise<void> {
    ensureExportDialogStyles();
    let decks: DeckChoice[] = [];
    try {
        decks = await listDeckChoices(plugin);
    } catch (error) {
        plugin?.showNotice?.(tx(plugin?.i18n, "c1254_cards_0281", "读取卡组失败：${error}", { error: readableExportError(error) }), 3600, "error");
        return;
    }

    const host = document.createElement("div");
    host.className = "b3-typography lv-wo13-print";
    host.style.display = "flex";
    host.style.flexDirection = "column";
    host.style.gap = "10px";

    const intro = el("div", "ft__on-surface", "生成只读复习卷：题号连续、答案与题号一一对应；关闭「含答案」时输出纯净试卷。不改动笔记。");
    intro.style.fontSize = "12px";
    host.append(intro);

    const titleRow = el("label", "b3-label");
    titleRow.append(el("div", "b3-label__text", "试卷标题"));
    const titleInput = el("input", "b3-text-field") as HTMLInputElement;
    titleInput.placeholder = "留空使用卡组名 + 日期";
    titleRow.append(titleInput);
    host.append(titleRow);

    const deckLabel = el("label", "b3-label");
    deckLabel.append(el("div", "b3-label__text", "导出范围"));
    const deckSelect = el("select", "b3-select");
    const allOption = el("option", "", "全部卡组");
    allOption.value = ALL_DECKS;
    deckSelect.append(allOption);
    for (const deck of decks) {
        const option = el("option", "", deck.name);
        option.value = deck.id;
        deckSelect.append(option);
    }
    deckLabel.append(deckSelect);
    host.append(deckLabel);

    const answerLabel = el("label", "b3-label");
    const answerRow = el("div", "fn__flex");
    answerRow.style.alignItems = "center";
    answerRow.style.gap = "6px";
    const answerToggle = el("input") as HTMLInputElement;
    answerToggle.type = "checkbox";
    answerToggle.checked = true;
    answerRow.append(answerToggle, el("span", "b3-label__text", "含答案与解析（关闭后只出试卷）"));
    answerLabel.append(answerRow);
    host.append(answerLabel);

    const status = el("div", "ft__on-surface");
    status.style.fontSize = "12px";
    status.style.whiteSpace = "pre-wrap";
    status.setAttribute("role", "status");
    host.append(status);

    const footer = el("div", "fn__flex lv-wo13-actions");
    footer.style.justifyContent = "flex-end";
    footer.style.gap = "8px";
    const cancel = el("button", "b3-button b3-button--cancel", "取消") as HTMLButtonElement;
    const runMd = el("button", "b3-button b3-button--text", "导出 Markdown") as HTMLButtonElement;
    const runHtml = el("button", "b3-button b3-button--outline", "导出可打印 HTML") as HTMLButtonElement;
    footer.append(cancel, runHtml, runMd);
    host.append(footer);

    const dialog = simpleDialog({ title: "导出打印复习卷", ele: host, width: "min(560px, 94vw)" });
    cancel.addEventListener("click", () => dialog.close());

    let busy = false;
    const execute = (asHtml: boolean) => {
        void (async () => {
            if (busy) return;
            busy = true;
            runMd.disabled = true;
            runHtml.disabled = true;
            cancel.disabled = true;
            const setStatus = (text: string) => { status.textContent = text; };
            try {
                const scope = deckSelect.value === ALL_DECKS ? decks : decks.filter(deck => deck.id === deckSelect.value);
                if (scope.length === 0) throw new Error("没有可导出的卡组");
                const cards: Array<{ id: string; question: string; answer: string; tags?: string[] }> = [];
                const issues: string[] = [];
                let skipped = 0;
                for (const deck of scope) {
                    setStatus(`正在读取「${deck.name}」…`);
                    try {
                        const { items } = await readScopedCards(plugin, deck.id, deck.name);
                        for (const { card } of items) {
                            const faces = splitCardFaces(card);
                            if (!faces || !faces.front.trim() || !faces.back.trim()) { skipped++; continue; }
                            cards.push({
                                id: card.id,
                                question: faces.front,
                                answer: faces.back,
                                tags: Array.isArray(card.tags) ? card.tags : [],
                            });
                        }
                    } catch (error) {
                        issues.push(`卡组「${deck.name}」读取失败：${readableExportError(error)}`);
                    }
                }
                if (cards.length === 0) throw new Error("没有可导出的卡片");
                const deckName = scope.length === 1 ? scope[0]!.name : "全部卡组";
                const title = titleInput.value.trim() || `${deckName} 复习卷`;
                const sheet = buildPrintSheet(cards, {
                    title,
                    deckName,
                    includeAnswers: answerToggle.checked,
                    answerAppendix: answerToggle.checked,
                    pageBreakBetweenCards: true,
                    date: localDate(Date.now()),
                });
                const base = `${title.replace(/[\\/:*?"<>|]/g, "_")}-${localDate(Date.now())}`;
                if (asHtml) {
                    downloadFile(`${base}.html`, sheet.html, "text/html;charset=utf-8");
                } else {
                    downloadFile(`${base}.md`, sheet.markdown, "text/markdown;charset=utf-8");
                }
                setStatus([
                    `已导出 ${sheet.questionCount} 题 → ${base}.${asHtml ? "html" : "md"}`,
                    skipped > 0 ? `跳过 ${skipped} 张（无答案/空源）` : "",
                    ...issues.slice(0, 6),
                    ...sheet.issues.slice(0, 6),
                ].filter(Boolean).join("\n"));
            } catch (error) {
                const message = readableExportError(error);
                setStatus(`导出失败：${message}`);
                plugin?.showNotice?.(tx(plugin?.i18n, "c1254_cards_0283", "导出失败：${message}", { message }), 4200, "error");
            } finally {
                busy = false;
                runMd.disabled = false;
                runHtml.disabled = false;
                cancel.disabled = false;
            }
        })();
    };
    runMd.addEventListener("click", () => execute(false));
    runHtml.addEventListener("click", () => execute(true));
}

// ---------------------------------------------------------------------------
// CardSchema / Template 设计器
// ---------------------------------------------------------------------------

interface TemplateRevision {
    entityType: string;
    entityID: string;
    revisionID?: string;
    payload: Record<string, any>;
}

interface LoadedTemplatePool {
    schemas: Array<Record<string, any>>;
    templates: Array<Record<string, any>>;
    revisions: Map<string, TemplateRevision>;
}

/**
 * 设计器读实体用的独立 latestKey。
 * 真机 P1（msg#12856）：`listEntities` 默认 latestKey 是 `v2:listEntities`，两个不同
 * entityType 的并发读会互相 supersede，设计器直接打不开（`request superseded by a newer
 * request: v2:listEntities`）。按实体类型分键后，两次读互不顶掉，也不会被工作台/统计页的
 * 列表请求顶掉。导出给单测锁死键值不再退化成共享键。
 */
export const TEMPLATE_EDITOR_LIST_KEYS = {
    schema: "v2:listEntities:template-editor:cardSchema",
    template: "v2:listEntities:template-editor:cardTemplate",
} as const;

async function loadTemplatePool(): Promise<LoadedTemplatePool> {
    let schemaRes: Awaited<ReturnType<typeof listFlashcardEntities>>;
    let templateRes: Awaited<ReturnType<typeof listFlashcardEntities>>;
    try {
        [schemaRes, templateRes] = await Promise.all([
            listFlashcardEntities(
                { entityType: "cardSchema", options: { limit: 200, offset: 0 } },
                { latestKey: TEMPLATE_EDITOR_LIST_KEYS.schema, retries: 1 },
            ),
            listFlashcardEntities(
                { entityType: "cardTemplate", options: { limit: 500, offset: 0 } },
                { latestKey: TEMPLATE_EDITOR_LIST_KEYS.template, retries: 1 },
            ),
        ]);
    } catch (error) {
        // 不吞：把真正原因（超时 / 内核错误 / 仍被顶掉）原样带出去
        const detail = sanitizeLvUserError(error);
        throw new Error(`读取 V2 卡模板实体失败：${detail}`);
    }
    const revisions: LoadedTemplatePool["revisions"] = new Map();
    const pick = (entities: Array<{ entityID: string; entityType: string; deleted?: boolean; revisionID?: string; payload?: Record<string, unknown> }> | undefined) =>
        (entities ?? []).filter(entity => entity && !entity.deleted && entity.payload && typeof entity.payload === "object");
    const schemas = pick(schemaRes?.entities).map(entity => {
        revisions.set(entity.entityID, { entityType: "cardSchema", entityID: entity.entityID, revisionID: entity.revisionID, payload: entity.payload ?? {} });
        return entity.payload as Record<string, any>;
    });
    const templates = pick(templateRes?.entities).map(entity => {
        revisions.set(entity.entityID, { entityType: "cardTemplate", entityID: entity.entityID, revisionID: entity.revisionID, payload: entity.payload ?? {} });
        return entity.payload as Record<string, any>;
    });
    return { schemas, templates, revisions };
}

/** 乐观锁 revision：列表接口偶尔不带 revisionID，这里回查一次；仍拿不到就拒绝写入（不裸写覆盖别人的并发修改） */
async function requireRevision(pool: LoadedTemplatePool, entityID: string): Promise<{ base: TemplateRevision; revisionID: string }> {
    const base = pool.revisions.get(entityID);
    if (!base) throw new Error("实体不在当前设计器快照里：请重新打开设计器刷新实体列表");
    if (base.revisionID) return { base, revisionID: base.revisionID };
    const entity = await getFlashcardEntity({ entityType: base.entityType, entityID });
    const revisionID = entity?.revision?.revisionID;
    if (!revisionID) throw new Error(`无法获取实体版本（${entityID}），已中止保存以避免覆盖并发修改`);
    base.revisionID = revisionID;
    return { base, revisionID };
}

async function saveTemplatePool(
    pool: LoadedTemplatePool,
    payload: { schema?: Record<string, any>; template?: Record<string, any>; ttsByField?: Record<string, { language?: string; rate?: number; pitch?: number }>; changes?: string[] },
): Promise<void> {
    const now = Date.now();
    const mutations: Array<Record<string, unknown>> = [];
    // 组件在「只编辑模板」时会给空壳 schema（id 为空）：绝不能拿空 fields 覆盖真实结构
    const schemaID = String(payload.schema?.id ?? "").trim();
    if (schemaID) {
        const { base, revisionID } = await requireRevision(pool, schemaID);
        const fields = Array.isArray(payload.schema!.fields) ? payload.schema!.fields.map((field: any) => {
            const tts = payload.ttsByField?.[String(field.id)] ?? field?.tts;
            const next: Record<string, unknown> = { ...field };
            if (tts && typeof tts === "object") {
                next.tts = {
                    language: String(tts.language ?? "auto"),
                    rate: Number(tts.rate ?? 1),
                    pitch: Number(tts.pitch ?? 1),
                };
            } else {
                delete next.tts;
            }
            return next;
        }) : [];
        mutations.push({
            entityType: "cardSchema",
            entityID: schemaID,
            expectedRevisionID: revisionID,
            updatedAt: now,
            payload: {
                ...base.payload,
                id: schemaID,
                name: String(payload.schema!.name ?? base.payload.name ?? ""),
                fields,
                updatedAt: now,
            },
        });
    }
    const templateID = String(payload.template?.id ?? "").trim();
    if (templateID) {
        const { base, revisionID } = await requireRevision(pool, templateID);
        const nextGenerationRule = payload.template!.generationRule === undefined
            ? base.payload.generationRule
            : payload.template!.generationRule;
        mutations.push({
            entityType: "cardTemplate",
            entityID: templateID,
            expectedRevisionID: revisionID,
            updatedAt: now,
            payload: {
                ...base.payload,
                id: templateID,
                schemaID: String(payload.template!.schemaID ?? base.payload.schemaID ?? ""),
                name: String(payload.template!.name ?? base.payload.name ?? ""),
                frontSpec: payload.template!.frontSpec ?? base.payload.frontSpec ?? { side: "front", type: "block" },
                backSpec: payload.template!.backSpec ?? base.payload.backSpec ?? { side: "back", type: "block" },
                // generationRule 为空表示「未设置」，此时不发送该键，避免写成 null 被内核判非法
                ...(nextGenerationRule === undefined ? {} : { generationRule: nextGenerationRule }),
                enabled: payload.template!.enabled !== false,
                updatedAt: now,
            },
        });
    }
    if (mutations.length === 0) throw new Error("没有需要保存的改动");
    await mutateFlashcardEntities({ operationID: newOperationID(), mutations: mutations as any });
    // 保存成功后刷新乐观锁 revision，避免第二次保存带旧 revision 被内核拒绝
    const refreshed = await loadTemplatePool();
    pool.revisions = refreshed.revisions;
    pool.schemas = refreshed.schemas;
    pool.templates = refreshed.templates;
}

interface TemplateTarget {
    schema?: Record<string, any>;
    templates: Array<Record<string, any>>;
}

/** 选一个 schema/template 组合交给设计器（多 schema 时才弹选择，少一步点击） */
async function pickTemplateTarget(pool: LoadedTemplatePool): Promise<TemplateTarget | null> {
    ensureExportDialogStyles();
    const templatesOf = (schemaID: string) =>
        pool.templates.filter(template => !schemaID || String(template.schemaID ?? "") === schemaID);
    if (pool.schemas.length <= 1) {
        const schema = pool.schemas[0];
        return { schema, templates: templatesOf(String(schema?.id ?? "")) };
    }
    const host = document.createElement("div");
    host.style.display = "flex";
    host.style.flexDirection = "column";
    host.style.gap = "10px";
    const schemaLabel = el("label", "b3-label");
    schemaLabel.append(el("div", "b3-label__text", "选择 CardSchema"));
    const schemaSelect = el("select", "b3-select");
    for (const schema of pool.schemas) {
        const option = el("option", "", String(schema.name ?? schema.id ?? ""));
        option.value = String(schema.id ?? "");
        schemaSelect.append(option);
    }
    schemaLabel.append(schemaSelect);
    const templateLabel = el("label", "b3-label");
    templateLabel.append(el("div", "b3-label__text", "选择 CardTemplate"));
    const templateSelect = el("select", "b3-select");
    const refillTemplates = () => {
        templateSelect.replaceChildren();
        for (const template of templatesOf(schemaSelect.value)) {
            const option = el("option", "", String(template.name ?? template.id ?? ""));
            option.value = String(template.id ?? "");
            templateSelect.append(option);
        }
        confirm.disabled = templateSelect.options.length === 0;
    };
    templateLabel.append(templateSelect);
    host.append(schemaLabel, templateLabel);
    const footer = el("div", "fn__flex lv-wo13-actions");
    footer.style.justifyContent = "flex-end";
    footer.style.gap = "8px";
    const cancel = el("button", "b3-button b3-button--cancel", "取消") as HTMLButtonElement;
    const confirm = el("button", "b3-button b3-button--text", "打开设计器") as HTMLButtonElement;
    footer.append(cancel, confirm);
    host.append(footer);
    schemaSelect.addEventListener("change", refillTemplates);
    refillTemplates();

    return await new Promise<TemplateTarget | null>(resolve => {
        let settled = false;
        const finish = (value: TemplateTarget | null) => {
            if (settled) return;
            settled = true;
            resolve(value);
        };
        const dialog = simpleDialog({ title: "选择要编辑的卡模板", ele: host, width: "min(520px, 94vw)", callback: () => finish(null) });
        cancel.addEventListener("click", () => dialog.close());
        confirm.addEventListener("click", () => {
            const schema = pool.schemas.find(item => String(item.id ?? "") === schemaSelect.value);
            const template = pool.templates.find(item => String(item.id ?? "") === templateSelect.value);
            // 先决出结果再销毁：destroyCallback 里的 finish(null) 会被 settled 挡掉
            finish({ schema, templates: template ? [template] : [] });
            dialog.close();
        });
    });
}

export async function openPluginTemplateEditor(plugin: any, component?: any): Promise<void> {
    try {
        const pool = await loadTemplatePool();
        if (pool.schemas.length === 0 && pool.templates.length === 0) {
            plugin?.showNotice?.(tx(plugin?.i18n, "c1254_cards_0284", "当前知识库还没有 V2 卡模板实体（3.9 原生卡才支持）"), 3600, "info");
            return;
        }
        const target = await pickTemplateTarget(pool);
        if (!target) return;
        // 12.41 P2：本函数随 dialogs chunk 分发时必须使用 chunk 注入的组件（dialogs.ts 静态已持有 TemplateEditor）；
        // 绝不再经 chunk-loaders 回调加载自身——否则 dialogs chunk 在运行期会因 buildFingerprint 不一致再次加载自身，
        // 触发整包二次下载/双 Svelte runtime/替换 window.__lvChunks["siyuan-lv-cards:dialogs"]。非 chunk 调用仅回退已注册的组件表。
        const Component = component
            ?? (typeof window !== "undefined" ? (window as any).__lvChunks?.["siyuan-lv-cards:dialogs"]?.components?.TemplateEditor : undefined);
        if (!Component) throw new Error("模板设计器组件不可用：请从闪卡对话框入口重新打开");
        // 分面 TTS 试听：每次点击用「该字段当前草稿参数」新建一次会话（手势触发，绝不自动播报）；
        // 弹窗关闭/卸载时 dispose，保证不残留朗读（切卡语义在会话内部由 onCardChange 处理）。
        let tts: TtsSession | null = null;
        const stopTts = () => {
            tts?.dispose();
            tts = null;
        };
        const speakPreview = (fieldID: string, text: string, facet?: { language?: string; rate?: number; pitch?: number }) => {
            stopTts();
            tts = createTtsSession({
                profile: facet ? { fields: { [fieldID]: facet } } : undefined,
                onDegrade: info => {
                    // 设计内静默（auto-blocked/disposed/empty-text/no-voice）不打扰；只把「真失败」告知用户
                    if (info.code === "no-synthesis" || info.code === "speak-failed") {
                        plugin?.showNotice?.(info.message, 3000, "error");
                    }
                },
            });
            tts.speak({ text, fieldKey: fieldID, side: "front", trigger: "user" });
        };
        svelteDialog({
            title: "卡模板设计器（CardSchema / Template）",
            component: Component,
            width: "min(960px, 96vw)",
            props: {
                i18n: plugin?.i18n,
                schema: target.schema,
                templates: target.templates,
                // 保存前校验由组件负责；这里只落库（V2 实体 + 乐观锁），绝不碰用户 Markdown
                onSave: (payload: any) => saveTemplatePool(pool, payload),
                onSpeak: speakPreview,
                onClose: () => { /* svelteDialog 自带关闭；重复调用无副作用 */ },
            },
            callback: stopTts,
        });
    } catch (error) {
        const message = sanitizeLvUserError(error);
        lvLog("error", `[wo13] template editor failed: ${message}`);
        plugin?.showNotice?.(tx(plugin?.i18n, "c1254_cards_0285", "打开模板设计器失败：${message}", { message }), 4200, "error");
    }
}

// ---------------------------------------------------------------------------
// RemNote / Readwise 导入（逐条报错，不吞）
// ---------------------------------------------------------------------------

/**
 * 单卡一段落：`问题 ==答案==`（挖空式），落块后才可被现有制卡门禁识别并入组。
 * 注意与 `remnote-readwise-import.composeExternalImportMarkdown` 的区别：那个是「分享/回写」
 * 形态（问题 + 空行 + ==答案==，两段），本函数必须**一卡一个段落**，否则
 * 「SQL 落块数 === 卡数」的对位会错位。
 */
export function composeImportDocMarkdown(cards: readonly ExternalImportCard[]): string {
    return cards.map(card => {
        // 正/背面里的 `==` 一律降为全角等号：正面残留定界符会被判成第二个挖空，答案就不再藏于卡背
        const front = String(card.front ?? "").replace(/\s+/g, " ").replace(/==/g, "＝").trim();
        const back = String(card.back ?? "").replace(/\s+/g, " ").replace(/==/g, "＝").trim();
        return `${front} ==${back}==`;
    }).join("\n\n");
}

async function readBlockIDsOfDoc(docID: string, expected: number): Promise<string[]> {
    const stmt = `SELECT id, markdown FROM blocks WHERE root_id='${docID.replace(/'/g, "''")}' AND type IN ('p','h','u','o') ORDER BY sort LIMIT ${Math.max(200, expected * 2)}`;
    let rows = (await sqlQuery(stmt)) ?? [];
    // 真实内核建文档后 SQLite 索引有异步延迟：首查不足时短退避重试（与 Obsidian 导入同策略）
    if (rows.length < expected && Boolean((globalThis as any).window?.siyuan?.ws)) {
        for (let retry = 0; retry < 5 && rows.length < expected; retry++) {
            await new Promise(resolve => setTimeout(resolve, 250));
            rows = (await sqlQuery(stmt)) ?? [];
        }
    }
    return rows.map(row => String(row.id ?? "")).filter(Boolean);
}

export async function openPluginExternalImport(plugin: any): Promise<void> {
    ensureExportDialogStyles();
    const host = document.createElement("div");
    host.className = "b3-typography lv-wo13-import";
    host.style.display = "flex";
    host.style.flexDirection = "column";
    host.style.gap = "10px";

    const intro = el("div", "ft__on-surface", "支持 RemNote Markdown 大纲（`- 问题 :: 答案`）与 Readwise 导出（Markdown 高亮 / CSV）。解析失败会逐条列出原因，绝不静默跳过。");
    intro.style.fontSize = "12px";
    host.append(intro);

    const fileLabel = el("label", "b3-label");
    fileLabel.append(el("div", "b3-label__text", "选择导出文件"));
    const fileInput = el("input", "b3-select") as HTMLInputElement;
    fileInput.type = "file";
    fileInput.accept = ".md,.markdown,.txt,.csv,text/plain,text/markdown,text/csv";
    fileLabel.append(fileInput);
    host.append(fileLabel);

    const pasteLabel = el("label", "b3-label");
    pasteLabel.append(el("div", "b3-label__text", "或直接粘贴内容"));
    const paste = el("textarea", "b3-text-field") as HTMLTextAreaElement;
    paste.rows = 6;
    paste.placeholder = "把 RemNote / Readwise 导出的 Markdown 或 CSV 粘到这里…";
    pasteLabel.append(paste);
    host.append(pasteLabel);

    const status = el("div", "ft__on-surface");
    status.style.fontSize = "12px";
    status.style.whiteSpace = "pre-wrap";
    status.setAttribute("role", "status");
    host.append(status);

    const footer = el("div", "fn__flex lv-wo13-actions");
    footer.style.justifyContent = "flex-end";
    footer.style.gap = "8px";
    const cancel = el("button", "b3-button b3-button--cancel", "取消") as HTMLButtonElement;
    const parseBtn = el("button", "b3-button b3-button--text", "解析并预览") as HTMLButtonElement;
    const importBtn = el("button", "b3-button b3-button--outline", "选择卡组并导入") as HTMLButtonElement;
    importBtn.disabled = true;
    footer.append(cancel, importBtn, parseBtn);
    host.append(footer);

    const dialog = simpleDialog({ title: "导入 RemNote / Readwise", ele: host, width: "min(620px, 94vw)" });
    cancel.addEventListener("click", () => dialog.close());

    let parsed: { cards: ExternalImportCard[]; format: string } | null = null;
    let busy = false;

    const readSourceText = async (): Promise<string> => {
        const file = fileInput.files?.[0];
        if (file) {
            if (file.size > IMPORT_MAX_CHARS) throw new Error(`文件过大（${Math.round(file.size / 1024 / 1024)} MiB），上限 8 MiB`);
            return await file.text();
        }
        return paste.value;
    };

    const setStatus = (text: string, tone: "info" | "error" = "info") => {
        status.textContent = text;
        status.style.color = tone === "error" ? "var(--b3-theme-error)" : "";
    };

    parseBtn.addEventListener("click", () => {
        void (async () => {
            if (busy) return;
            busy = true;
            parseBtn.disabled = true;
            importBtn.disabled = true;
            parsed = null;
            try {
                const text = await readSourceText();
                if (!text.trim()) throw new Error("没有可解析的内容（请选择文件或粘贴文本）");
                if (text.length > IMPORT_MAX_CHARS) throw new Error("内容超过 8 MiB 上限");
                const format = detectExternalFormat(text);
                if (format === "unknown") {
                    throw new Error("无法识别格式：Readwise 需要 Markdown 高亮/CSV，RemNote 需要 `- 问题 :: 答案` 大纲");
                }
                const result = parseExternalExport(text, format);
                if (result.cards.length === 0) {
                    setStatus(`解析完成但没有可用卡片：失败 ${result.stats.failed} 条\n${result.errors.slice(0, 6).map(error => `第 ${error.line} 行：${error.reason}`).join("\n")}`, "error");
                    return;
                }
                parsed = { cards: result.cards, format: result.format };
                importBtn.disabled = false;
                const errorLines = result.errors.slice(0, 8).map(error => `第 ${error.line} 行：${error.reason}`);
                setStatus([
                    `识别为 ${result.format === "remnote" ? "RemNote" : "Readwise"}：可导入 ${result.cards.length} 张，失败 ${result.stats.failed} 条`,
                    ...errorLines,
                    result.errors.length > 8 ? `…另有 ${result.errors.length - 8} 条错误（导入后可在导入文档里核对）` : "",
                ].filter(Boolean).join("\n"));
            } catch (error) {
                const message = sanitizeLvUserError(error);
                setStatus(`解析失败：${message}`, "error");
            } finally {
                busy = false;
                parseBtn.disabled = false;
            }
        })();
    });

    importBtn.addEventListener("click", () => {
        void (async () => {
            if (busy || !parsed || parsed.cards.length === 0) return;
            busy = true;
            importBtn.disabled = true;
            parseBtn.disabled = true;
            try {
                const picked = await pickDeckWithTree({
                    getV2State: () => plugin?.flashcardV2?.state ?? null,
                    deckParentMap: plugin?.settings?.deckParentMap,
                    deckOrderMap: plugin?.settings?.deckOrderMap,
                    i18n: plugin?.i18n,
                });
                if (!picked) {
                    setStatus("已取消：没有选择目标卡组，未写入任何内容");
                    return;
                }
                const notebook = await plugin?.targetNotebook?.();
                if (!notebook?.id) throw new Error("没有可用的目标笔记本");
                let notebooks: Array<{ id: string; name?: string; encrypted?: boolean; state?: string }> = [];
                try { notebooks = await listAllNotebooks(); } catch { notebooks = []; }
                const target = notebooks.find(item => item.id === notebook.id) ?? null;
                if (target && isEncryptedNotebook(target)) {
                    setStatus(`写入被拒绝：${encryptedNotebookBlockedMessage(plugin?.i18n, {
                        ok: false, notebookIDs: [target.id], names: [String(target.name ?? target.id)], blockedBlockIDs: [],
                    })}`, "error");
                    return;
                }
                setStatus("正在写入导入文档…");
                const label = parsed.format === "remnote" ? "RemNote" : "Readwise";
                const markdown = composeImportDocMarkdown(parsed.cards);
                const docID = await createDocWithMd(notebook.id, `外部导入/${label} ${localDate(Date.now())}`, markdown);
                if (!docID) throw new Error("创建导入文档失败（内核返回空 ID）");
                const blockIDs = await readBlockIDsOfDoc(docID, parsed.cards.length);
                if (blockIDs.length !== parsed.cards.length) {
                    throw new Error(`落块数 ${blockIDs.length} 与卡数 ${parsed.cards.length} 不一致，已中止入组（文档 ${docID} 已保留，可手动检查）`);
                }
                setStatus("正在入组…");
                await enrollCardsDualTrack({
                    v2State: plugin?.flashcardV2?.state ?? null,
                    deckID: picked.deckID,
                    blockIDs,
                    allowLegacyFormat: true,
                    legacyAddFn: (deckID: string, ids: string[]) => addRiffCards(deckID, ids, { allowLegacyFormat: true }),
                });
                setStatus(`已导入 ${blockIDs.length} 张 → 「${picked.deckName}」\n导入文档：${docID}`);
                importBtn.disabled = true;
                parseBtn.disabled = false;
                plugin?.showNotice?.(tx(plugin?.i18n, "c1254_cards_0286", "已导入 ${count} 张到「${deck}」", { count: blockIDs.length, deck: picked.deckName }), 3200, "info");
            } catch (error) {
                const message = sanitizeLvUserError(error);
                setStatus(`导入失败：${message}`, "error");
                lvLog("error", `[wo13] external import failed: ${message}`);
            } finally {
                busy = false;
                parseBtn.disabled = false;
                if (parsed) importBtn.disabled = false;
            }
        })();
    });
}
