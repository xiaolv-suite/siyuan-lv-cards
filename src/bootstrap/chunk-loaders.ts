import { sanitizeLvUserError } from "@/libs/lv-notice-kit";
/**
 * AT-17 / v0.185.1: 独立 IIFE Chunks 动态装配器（Chunk Loaders）
 * 统管 hub / review / dialogs 三大 chunk 的动态 script 注入、组件加载与失败兜底。
 */

import { loadChunk, invalidateChunk, type ChunkMount, type EditorQaChunkModule, type DialogExtrasChunkModule, type AnkiZstdChunkModule } from "@/libs/chunk-loader";
import { setDialogMounter } from "@/libs/dialog";
import type { HubServices } from "@/core/hub-services";
import * as siyuanNamespace from "siyuan";

if (typeof window !== "undefined") {
    (window as any).__lvSiyuan = siyuanNamespace;
    (globalThis as any).__lvSiyuan = siyuanNamespace;
}

const mountComp = process.env.DEV_MODE
    ? (loader: () => Promise<{ default: any }>) => async (): Promise<ChunkMount["mount"]> => {
        const { mount, unmount } = await import("svelte");
        const Comp = (await loader()).default;
        return (target: HTMLElement, props: Record<string, unknown>) => {
            const app = mount(Comp, { target, props });
            return { destroy: () => { void unmount(app); } };
        };
    }
    : (_loader: () => Promise<{ default: any }>) => async (): Promise<ChunkMount["mount"]> => {
        throw new Error("Svelte dev mount is unavailable in production");
    };

export const loadHubMount: () => Promise<ChunkMount["mount"]> = process.env.DEV_MODE
    ? mountComp(() => import("@/ui/hub.svelte"))
    : () => loadChunk("hub").then(m => m.mount);

export const loadHubServices: () => Promise<HubServices> = (process.env.DEV_MODE || process.env.NODE_ENV === "test")
    ? () => import("@/core/hub-services").then(m => m.hubServices)
    : async () => {
        const { services } = await loadChunk("hub");
        if (!services || !["previewBatchRepair", "confirmBatchRepair", "applyBatchRepair", "createMaintenanceRepairStorage",
            "findApproximateDuplicateCandidates", "helpMarkdown", "renderExamReportMarkdown", "buildDiagnosticsText"]
            .every(key => typeof services[key] === "function")) {
            invalidateChunk("hub");
            throw new Error("lv hub chunk missing services");
        }
        return services;
    };

export const loadReviewMount: () => Promise<ChunkMount["mount"]> = process.env.DEV_MODE
    ? mountComp(() => import("@/ui/review.svelte"))
    : () => loadChunk("review").then(m => m.mount);

let dialogsChunkReady: Promise<void> | null = null;

export async function loadDialogsModule(): Promise<Record<string, any>> {
    dialogsChunkReady ??= loadChunk("dialogs")
        .then(m => {
            setDialogMounter(m.mountDialogComponent);
            // dialogs chunk 内的 kit 外置到 __lvLibs（与主包内联副本不同实例）：
            // 把同一挂载器也装到 libs 的 dialog 模块，chunk 内导出动作才能用同一 svelteDialog。
            const libsDialog = typeof window !== "undefined"
                ? (window as unknown as { __lvLibs?: { dialog?: { setDialogMounter?: (mounter: unknown) => void } } }).__lvLibs?.dialog
                : undefined;
            if (typeof libsDialog?.setDialogMounter === "function") libsDialog.setDialogMounter(m.mountDialogComponent);
        })
        .catch(e => {
            dialogsChunkReady = null;
            throw e;
        });
    await dialogsChunkReady;
    return loadChunk("dialogs");
}

export function loadDialogsComp(compName: string): () => Promise<any> {
    return async () => {
        const m = await loadDialogsModule();
        let Comp = m.components?.[compName];
        if (!Comp) {
            invalidateChunk("dialogs");
            dialogsChunkReady = null;
            const reloaded = await loadDialogsModule();
            Comp = reloaded.components?.[compName];
        }
        if (!Comp) throw new Error(`lv dialogs chunk missing component: ${compName}`);
        return Comp;
    };
}

export function loadDialogsEmbeddedView(compName: string): () => Promise<{ Component: any; mount: any }> {
    return async () => {
        const m = await loadDialogsModule();
        const Component = m.components?.[compName];
        if (!Component || typeof m.mountDialogComponent !== "function") {
            throw new Error(`lv dialogs chunk missing embedded component: ${compName}`);
        }
        return { Component, mount: m.mountDialogComponent };
    };
}

export const loadAIWizard = loadDialogsComp("AIWizard");
export const loadOcclusionEditor = loadDialogsComp("OcclusionEditor");
export const loadOnboarding = loadDialogsComp("Onboarding");
export const loadChallengeMode = loadDialogsComp("ChallengeMode");
export const loadMarkerCards = loadDialogsComp("MarkerCards");
export const loadPairingGame = loadDialogsComp("PairingGame");
export const loadSettingsPanel = loadDialogsComp("SettingsPanel");
export const loadDeckPicker = loadDialogsComp("DeckPicker");
export const loadQuickCard = loadDialogsComp("QuickCard");
export const loadRepairDrill = loadDialogsComp("Drill");
export const loadQuestionAttrDialog = loadDialogsComp("QuestionAttrDialog");
export const loadSuperblockCardDialog = loadDialogsComp("SuperblockCardDialog");
export const loadClozeMarkDialog = loadDialogsComp("ClozeMarkDialog");

export const loadPaletteView: () => Promise<typeof import("@/ui/palette-view").createPaletteView> = async () => {
    const module = await loadDialogsModule();
    if (typeof module.createPaletteView !== "function") {
        dialogsChunkReady = null;
        invalidateChunk("dialogs");
        throw new Error("lv dialogs chunk missing palette view");
    }
    return module.createPaletteView;
};

export const loadAiChat: () => Promise<typeof import("@/api/ai").aiChat> = (process.env.DEV_MODE || process.env.NODE_ENV === "test")
    ? () => import("@/api/ai").then(m => m.aiChat)
    : async () => {
        let module = await loadDialogsModule();
        if (typeof module.aiChat !== "function") {
            dialogsChunkReady = null;
            invalidateChunk("dialogs");
            module = await loadDialogsModule();
        }
        if (typeof module.aiChat !== "function") {
            throw new Error("lv dialogs chunk missing aiChat");
        }
        return module.aiChat;
    };

export const loadAIWizardEmbedded = loadDialogsEmbeddedView("AIWizard");
export const loadQuickCardEmbedded = loadDialogsEmbeddedView("QuickCard");

/** T-W1-03：编辑器问答/闪卡动作懒 chunk；dev/test 走同源模块，生产注入 chunks/editor-qa.js。 */
export function loadEditorQaModule(): Promise<EditorQaChunkModule> {
    return (process.env.DEV_MODE || process.env.NODE_ENV === "test")
        ? import("@/bootstrap/editor-qa-init")
        : loadChunk("editor-qa");
}

/** T-W1-03：低频对话框动作懒 chunk；dev/test 走同源模块，生产注入 chunks/dialog-extras.js。 */
export function loadDialogExtrasModule(): Promise<DialogExtrasChunkModule> {
    return (process.env.DEV_MODE || process.env.NODE_ENV === "test")
        ? import("@/bootstrap/dialog-actions")
        : loadChunk("dialog-extras");
}

/** T-W2-06：Anki zstd 解压懒 chunk；dev/test 走同源模块，生产注入 chunks/anki-zstd.js。 */
export function loadAnkiZstdModule(): Promise<AnkiZstdChunkModule> {
    return (process.env.DEV_MODE || process.env.NODE_ENV === "test")
        ? import("@/chunks/anki-zstd").then(m => m.ankiZstd)
        : loadChunk("anki-zstd");
}

export function mountChunkFallback(el: HTMLElement, i18n: Record<string, any>, err: unknown): void {
    el.textContent = "";
    const box = document.createElement("div");
    box.style.cssText = "height:100%;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px;padding:24px;text-align:center;color:var(--lv-color-text, currentColor);";
    const title = document.createElement("div");
    title.textContent = `⚠️ ${i18n.chunkLoadFailedTitle}`;
    const detail = document.createElement("div");
    detail.style.cssText = "font-size:12px;opacity:.65;word-break:break-all;white-space:pre-line;";
    detail.textContent = `${i18n.chunkLoadFailedDetail}\n${sanitizeLvUserError(err)}`;
    box.append(title, detail);
    el.appendChild(box);
}
