/**
 * 共享 kit chunk（OPT-05 / OPT-13）：把 3 个 UI chunk 重复内联的小驴底座抽成一份，
 * 由 chunk-loader 在 hub/review/dialogs 之前加载，经 window.__lvLibs 暴露给各 chunk。
 *
 * 只放「无 UI 组件、被多 chunk 复用」的底座模块；Svelte 仍由各 UI chunk 自带，
 * 避免跨 chunk 引用 svelte 内部状态造成双实例 split-brain。
 */
import * as lvNoticeKit from "@/libs/lv-notice-kit";
import * as lvAiRouter from "@/libs/lv-ai-router";
import * as lvAiGate from "@/libs/lv-ai-gate";
import * as lvEncryptedNotebook from "@/libs/lv-encrypted-notebook";
import * as lvFocusTrap from "@/libs/lv-focus-trap";
import * as lvTheme from "@/libs/lv-theme";
import * as lvUiPrefs from "@/libs/lv-ui-prefs";
import * as ecosystemBridgeKit from "@/libs/ecosystem-bridge-kit";
import * as notice from "@/libs/notice";
import * as dialog from "@/libs/dialog";
import * as focusTrap from "@/libs/focus-trap";
import * as cardFace from "@/core/card-face";

type LibsRegistry = Record<string, unknown>;
const w = (typeof window !== "undefined" ? window : globalThis) as unknown as { __lvLibs?: LibsRegistry; __lvChunks?: Record<string, unknown> };
const g = globalThis as unknown as { __lvLibs?: LibsRegistry };

const registry: LibsRegistry = {
    lvNoticeKit,
    lvAiRouter,
    lvAiGate,
    lvEncryptedNotebook,
    lvFocusTrap,
    lvTheme,
    lvUiPrefs,
    ecosystemBridgeKit,
    notice,
    dialog,
    focusTrap,
    cardFace,
};

// 按键合并，禁止整表覆盖（与 __lvChunks 同约定）。
const merged: LibsRegistry = { ...(w.__lvLibs ?? g.__lvLibs ?? {}), ...registry };
w.__lvLibs = merged;
g.__lvLibs = merged;
w.__lvChunks ??= {};
w.__lvChunks["siyuan-lv-cards:libs"] = { shared: Object.keys(registry) };
