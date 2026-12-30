/**
 * 小驴闪卡 chunk 注册表与 DOM 节点命名空间（跨插件隔离）：
 * - window.__lvChunks 为同窗口多插件共享注册表，闪卡必须使用专属前缀
 *   `siyuan-lv-cards:<name>`，不得读写裸键 libs / hub 等（闪卡/考试/人脉均有 libs，
 *   人脉与闪卡均有 hub）。
 * - <script>/<link> 的 DOM id 同样加插件前缀，避免与考试、人脉的
 *   `lv-chunk-js-*` / `lv-chunk-css-*` 节点互相移除。
 * - __lvLibs 为闪卡与考试共用的共享 kit 底座：闪卡 libs 提供 12 个必需键，
 *   加载非 libs 分包前必须确认这些键齐全，不能只判断 window.__lvLibs 是否存在，
 *   否则考试先加载 libs（仅 lvAiRouter 1 键）时闪卡会跳过自身 libs 而缺键。
 */
export const CARDS_CHUNK_REGISTRY_PREFIX = "siyuan-lv-cards:";
export const CARDS_CHUNK_DOM_ID_PREFIX = "siyuan-lv-cards-chunk";

/** 闪卡 libs 分包的完整必需键（与 src/chunks/libs.ts 的 registry 保持一一对应）。 */
export const CARDS_LIB_REQUIRED_KEYS = [
    "lvNoticeKit",
    "lvAiRouter",
    "lvAiGate",
    "lvEncryptedNotebook",
    "lvFocusTrap",
    "lvTheme",
    "lvUiPrefs",
    "ecosystemBridgeKit",
    "notice",
    "dialog",
    "focusTrap",
    "cardFace",
] as const;

export function cardsChunkRegistryKey(name: string): string {
    return `${CARDS_CHUNK_REGISTRY_PREFIX}${name}`;
}

export function cardsChunkDomId(kind: "js" | "css", name: string): string {
    return `${CARDS_CHUNK_DOM_ID_PREFIX}-${kind}-${name}`;
}
