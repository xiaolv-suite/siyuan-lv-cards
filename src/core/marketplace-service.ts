/**
 * 题库与闪卡公共集市运行时服务 (Marketplace Service)
 * 适配小驴闪卡与小驴考试通用架构，实现订阅源拉取、解析与闪卡原生一键入库
 */

import {
  type MarketplaceCatalog,
  type MarketplaceItem,
  DEFAULT_MARKETPLACE_CATALOG,
  validateMarketplaceCatalog,
  marketplaceItemToLvCardsPackage,
} from "./marketplace";
import { getRiffDecks, createRiffDeck, type RiffDeck } from "@/api/riff";
import { createReviewSetOrRiffDeck, hasV2TransportAvailable, isV2Active, listDecksDualTrack } from "@/api/v2-adapter";
import { enrollCardsDualTrack, resolveDueV2State } from "@/api/due-shared";
import { isEncryptedNotebookBlocked } from "@/core/encrypted-notebook";
import { runDualTrackSource } from "@/core/maintenance-v2-sources";
import { getNotebooks, createDocWithMd, appendBlock, setBlockAttrs, findDocIDByHPath } from "@/api/siyuan";
import { lvLog } from "@/libs/log";
import { withDocLock, sanitizeLvUserError } from "@/libs/lv-notice-kit";
import { applyPackageCardMetadata } from "./lvcards-import";
import { appendIalLine } from "@/libs/core/lv-ial";
import { sanitizeImportedMarkdown } from "./import-sanitize";

export interface CustomMarketplaceSource {
  id: string;
  name: string;
  url: string;
  enabled: boolean;
  addedAt: string;
}

const STORAGE_KEY = "siyuan_lv_cards_marketplace_sources_v1";

/**
 * 读取本地保存的自定义订阅源列表
 */
export function loadMarketplaceSources(
  storageReader?: (k: string) => string | null,
): CustomMarketplaceSource[] {
  try {
    const raw = storageReader
      ? storageReader(STORAGE_KEY)
      : typeof localStorage !== "undefined"
      ? localStorage.getItem(STORAGE_KEY)
      : null;
    if (!raw) return [];
    const list = JSON.parse(raw);
    if (!Array.isArray(list)) return [];
    return list.filter((s) => s && typeof s.id === "string" && typeof s.url === "string");
  } catch {
    return [];
  }
}

/**
 * 保存自定义订阅源列表
 */
export function saveMarketplaceSources(
  sources: CustomMarketplaceSource[],
  storageWriter?: (k: string, v: string) => void,
): void {
  try {
    const json = JSON.stringify(sources);
    if (storageWriter) {
      storageWriter(STORAGE_KEY, json);
    } else if (typeof localStorage !== "undefined") {
      localStorage.setItem(STORAGE_KEY, json);
    }
  } catch {}
}

/**
 * 拉取订阅源目录（支持官方源与第三方外部直链）
 */
export async function fetchMarketplaceCatalog(
  sourceUrl: string,
  fetchFn: typeof fetch = typeof fetch !== "undefined" ? fetch : (() => Promise.reject(new Error("fetch not available"))),
): Promise<{
  catalog: MarketplaceCatalog;
  error?: string;
  fromCache?: boolean;
}> {
  if (!sourceUrl || sourceUrl === "official") {
    return { catalog: DEFAULT_MARKETPLACE_CATALOG };
  }

  try {
    const resp = await fetchFn(sourceUrl, {
      headers: { Accept: "application/json" },
      mode: "cors",
    });

    if (!resp.ok) {
      return {
        catalog: DEFAULT_MARKETPLACE_CATALOG,
        error: `订阅源网络请求失败（HTTP 状态码: ${resp.status}）`,
      };
    }

    const json = await resp.json();
    const res = validateMarketplaceCatalog(json);
    if (res.valid && res.catalog) {
      return { catalog: res.catalog };
    }
    return {
      catalog: DEFAULT_MARKETPLACE_CATALOG,
      error: `订阅源格式校验未通过：${res.errors.join("; ")}`,
    };
  } catch (e) {
    return {
      catalog: DEFAULT_MARKETPLACE_CATALOG,
      error: `拉取订阅源发生异常：${sanitizeLvUserError(e)}`,
    };
  }
}

export interface InstallResult {
  success: boolean;
  count: number;
  deckId?: string;
  deckName?: string;
  docId?: string;
  error?: string;
}

/** 可以安全写入的笔记本（加密本一律排除，见 core/encrypted-notebook）。 */
export type InstallNotebookLike = { id: string; name: string; encrypted?: boolean; unlocked?: boolean; state?: string };

export interface InstallNotebookChoice {
  /** 选中的入库落点笔记本；没有可用笔记本时为 null。 */
  notebook: InstallNotebookLike | null;
  /** 被排除的加密笔记本名称（按笔记本列表顺序，供提示定位）。 */
  encryptedNames: string[];
}

/** 优先落到小驴统一空间笔记本，其余取第一个可用（非加密）笔记本。 */
const PREFERRED_NOTEBOOK_PATTERN = /(🐴\s*)?小驴(生态|空间|笔记本|闪卡)/;

/**
 * 纯函数：从笔记本列表里挑出入库落点，并排除加密笔记本。
 * 拿不到加密标记（旧内核缺字段）时按「非加密」放行，交内核最终校验兜底。
 */
export function chooseInstallNotebook(notebooks: readonly InstallNotebookLike[] | null | undefined): InstallNotebookChoice {
  const list = (notebooks ?? []).filter((n): n is InstallNotebookLike => Boolean(n && typeof n.id === "string" && n.id));
  const encrypted = list.filter((n) => isEncryptedNotebookBlocked(n));
  const usable = list.filter((n) => !isEncryptedNotebookBlocked(n));
  const target = usable.find((n) => PREFERRED_NOTEBOOK_PATTERN.test(String(n.name ?? ""))) ?? usable[0] ?? null;
  return {
    notebook: target ? { ...target, name: String(target.name ?? target.id) || target.id } : null,
    encryptedNames: encrypted.map((n) => String(n.name ?? "").trim() || n.id),
  };
}

function encryptedOnlyMessage(encryptedNames: readonly string[]): string {
  const names = encryptedNames.filter(Boolean);
  if (names.length === 0) return "思源中未检测到已打开的可用笔记本，请先在思源中打开或新建笔记本";
  return `加密笔记本不支持闪卡入库（${names.join("、")}）。请改用普通笔记本后重试。`;
}

export interface InstallMarketplaceDeps {
  getRiffDecks?: () => Promise<RiffDeck[]>;
  createRiffDeck?: (name: string) => Promise<RiffDeck | null>;
  addRiffCards?: (deckId: string, blockIDs: string[]) => Promise<unknown>;
  getNotebooks?: () => Promise<InstallNotebookLike[]>;
  createDocWithMd?: (notebook: string, path: string, markdown: string) => Promise<string | null>;
  appendBlock?: (dataType: "markdown", data: string, parentID: string) => Promise<string[]>;
  setBlockAttrs?: (id: string, attrs: Record<string, string>) => Promise<void>;
}

/**
 * 将集市资源项直接一键获取入库至思源笔记（闪卡原生化调度）
 */
export async function installMarketplaceItemToDeck(
  item: MarketplaceItem,
  deps: InstallMarketplaceDeps = {},
): Promise<InstallResult> {
  const v2State = resolveDueV2State();
  const v2Ready = isV2Active(v2State) && hasV2TransportAvailable();
  // 校查现有卡组：V2 轨道读原生卡组，其余（含 V2 读取异常）保持原 Riff 行为，降级无感。
  const _getRiffDecks = deps.getRiffDecks ?? (() => runDualTrackSource<RiffDeck[]>({
    v2Active: v2Ready,
    v2: () => listDecksDualTrack(v2State),
    v1: () => getRiffDecks(),
    onFallback: (error) => lvLog("warn", `[marketplace] deck lookup degraded to riff: ${sanitizeLvUserError(error)}`),
  }));
  // 新建卡组不吞错：V2 Active 下建失败必须让用户看到，绝不静默改建 Riff 卡组制造分歧。
  const _createRiffDeck = deps.createRiffDeck ?? ((name: string) => (
    v2Ready ? createReviewSetOrRiffDeck(v2State, name) : createRiffDeck(name)
  ));
  // 与全部建卡入口同口径：集市一键入库默认走双轨入组网关（V1 轨道即带质量门禁的 addRiffCards，
  // 畸形片段（如未闭合 == 挖空）在入库前被拦截；V2 轨道按原生卡源建卡入组，绝不静默降级制造分歧）。
  const _addRiffCards = deps.addRiffCards ?? ((deckId: string, blockIDs: string[]) =>
    enrollCardsDualTrack({ v2State, deckID: deckId, blockIDs }));
  const _getNotebooks = deps.getNotebooks ?? (getNotebooks as unknown as () => Promise<InstallNotebookLike[]>);
  const _createDocWithMd = deps.createDocWithMd ?? createDocWithMd;
  const _appendBlock = deps.appendBlock ?? appendBlock;
  const _setBlockAttrs = deps.setBlockAttrs ?? setBlockAttrs;

  try {
    // 1. 将集市资源转为标准的 lvcards.v1 卡包数据
    const pkg = marketplaceItemToLvCardsPackage(item);
    if (!pkg.cards || pkg.cards.length === 0) {
      return { success: false, count: 0, error: "卡包中未包含任何有效卡片" };
    }

    // 2. 检查或新建对应卡包
    const targetDeckName = item.title.trim();
    let targetDeckId = "";
    try {
      const existingDecks = await _getRiffDecks();
      const matched = existingDecks.find((d) => d.name.trim() === targetDeckName);
      if (matched) {
        targetDeckId = matched.id;
      } else {
        const created = await _createRiffDeck(targetDeckName);
        if (created?.id) {
          targetDeckId = created.id;
        }
      }
    } catch (deckErr) {
      return { success: false, count: 0, error: `创建或检索卡包失败: ${String(deckErr)}` };
    }

    if (!targetDeckId) {
      return { success: false, count: 0, error: "无法初始化闪卡目标卡包" };
    }

    // 3. 定位用于存放闪卡块的笔记本（优先小驴统一空间笔记本，且排除加密笔记本）
    const notebooks = await _getNotebooks();
    if (!notebooks || notebooks.length === 0) {
      return { success: false, count: 0, error: "思源中未检测到已打开的可用笔记本，请先在思源中打开或新建笔记本" };
    }
    const notebookChoice = chooseInstallNotebook(notebooks);
    if (!notebookChoice.notebook) {
      return { success: false, count: 0, error: encryptedOnlyMessage(notebookChoice.encryptedNames) };
    }
    const targetNb = notebookChoice.notebook;

    // 4. 创建专属于该卡包的存储文档
    // 2026-11-21 走查修复：入库幂等——路径已存在时 createDocWithMd 返回 null 导致任何重试恒失败
    // （重装/重启后按钮复位再点即死锁，且遗留孤儿文档）。改为先查既有文档并复用。
    const safeDeckTitle = sanitizeImportedMarkdown(targetDeckName).replace(/\s*[\r\n]+\s*/g, " ").trim();
    const safeDocTitle = safeDeckTitle.replace(/[\\/:*?"<>|]/g, "_");
    const docPath = `/小驴闪卡/公共集市/${safeDocTitle}`;
    let docId = await findDocIDByHPath(targetNb.id, docPath);
    if (!docId) {
      const safeAuthor = sanitizeImportedMarkdown(item.author?.name || "官方公版").replace(/\s*[\r\n]+\s*/g, " ").trim();
      const safeLicense = sanitizeImportedMarkdown(String(item.license ?? "")).replace(/\s*[\r\n]+\s*/g, " ").trim();
      const safeVersion = sanitizeImportedMarkdown(String(item.version ?? "")).replace(/\s*[\r\n]+\s*/g, " ").trim();
      const safeDesc = sanitizeImportedMarkdown(String(item.description ?? "")).replace(/\s*[\r\n]+\s*/g, " ").trim();
      docId = await _createDocWithMd(
        targetNb.id,
        docPath,
        `# ${safeDeckTitle}\n\n> 来源：小驴公共集市 · ${safeAuthor}\n> 许可协议：${safeLicense} | 版本：${safeVersion}\n> 简介：${safeDesc}\n`,
      );
    }

    if (!docId) {
      return { success: false, count: 0, error: "在笔记本中创建闪卡归档文档失败" };
    }

    // 5. 逐卡或分批将卡片 Markdown 内容追加到文档中（文档写锁排队，避免并发冲突）
    const createdBlockIds: string[] = await withDocLock(docId, async () => {
      const blockIds: string[] = [];
      for (const card of pkg.cards) {
        // 组装格式良好的卡片内容（包含问答结构和卡片标记）
        const cardMd = appendIalLine(sanitizeImportedMarkdown(String(card.markdown ?? "")), { "custom-riff-decks": targetDeckId });
        const blockRes = await _appendBlock("markdown", cardMd, docId);
        if (Array.isArray(blockRes) && blockRes.length > 0) {
          const blkId = typeof blockRes[0] === "string" ? blockRes[0] : (blockRes[0] as any)?.id;
          if (blkId) {
            blockIds.push(blkId);
          }
        }
      }
      return blockIds;
    });

    if (createdBlockIds.length === 0) {
      return { success: false, count: 0, error: "卡片块写入思源文档失败" };
    }

    // 6. 将生成的块关联加入 Riff 卡包
    await _addRiffCards(targetDeckId, createdBlockIds);

    // 7. 写入 memo 与 tags 等随卡流转属性
    await applyPackageCardMetadata(pkg.cards.slice(0, createdBlockIds.length), createdBlockIds, _setBlockAttrs);

    return {
      success: true,
      count: createdBlockIds.length,
      deckId: targetDeckId,
      deckName: targetDeckName,
      docId,
    };
  } catch (err) {
    return {
      success: false,
      count: 0,
      error: sanitizeLvUserError(err),
    };
  }
}
