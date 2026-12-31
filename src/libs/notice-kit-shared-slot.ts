/**
 * W5-B2 路径 C 二/三轮（cards 共享 kit 库去重）：
 * 主包与 chunks/libs.js 共享同一份共享 kit 库的 canonical sharedSlots 槽名。
 *
 * 槽挂在既有 canonical 状态树 Symbol.for("xiaolv.runtime.v2") 的 sharedSlots Map 上
 * （由 src/libs/core/lv-shared-slots.ts 管理），不新增任何 window 字符串全局键 / __LV_*__ 全局。
 * 槽命名：plugin.<repo>.<lib>。
 * 写入方：src/libs/notice-kit-shell-share.ts（主包 index.js 启动时同步写入）；
 * 读取方：chunks/libs.js 构建期由 vite.config.ts 的 cardsShellSharedLibForLibs() 生成的代理模块。
 */
export const CARDS_NOTICE_KIT_SHARED_SLOT = "plugin.siyuan-lv-cards.notice-kit";
export const CARDS_AI_ROUTER_SHARED_SLOT = "plugin.siyuan-lv-cards.lv-ai-router";
export const CARDS_BRIDGE_SHARED_SLOT = "plugin.siyuan-lv-cards.ecosystem-bridge-kit";
