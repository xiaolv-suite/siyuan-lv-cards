/**
 * AT-17 自研 chunk 加载器（v0.158.0）：主包经 script 标签加载 UI chunk。
 * 机制与思源自身加载器同源（移动端路径 = src script 标签，桌面端 = XHR 文本 + 内联），
 * 本插件取 src script 标签（无 eval/CSP 依赖；内核 HTTP 静态服务已实证 200）。
 * chunk 为独立 IIFE，自带 svelte（挂载与组件同实例，无双份内部状态），siyuan 走
 * shell 注入的 window.__lvSiyuan。CSS 以 <link> 注入（每 chunk 一次）。
 */

import {
    CARDS_LIB_REQUIRED_KEYS,
    cardsChunkDomId,
    cardsChunkRegistryKey,
} from "./chunk-registry";

export {
    CARDS_CHUNK_DOM_ID_PREFIX,
    CARDS_CHUNK_REGISTRY_PREFIX,
    CARDS_LIB_REQUIRED_KEYS,
    cardsChunkDomId,
    cardsChunkRegistryKey,
} from "./chunk-registry";

// 必须根绝对：桌面端页面位于 /stage/build/app/ 下，相对路径会解析成
// /stage/build/app/plugins/…（内核 404，v0.185.0 真机空白实证）；内核对 /plugins/* 全端同源服务
const BASE = `/plugins/siyuan-lv-cards`;
/** libs=共享 kit 底座；hub/review/micro=挂载器形态 {mount}；dialogs=组件注册表+挂载器安装；
 * editor-qa/dialog-extras=低频编辑器问答与对话框动作模块（纯 IIFE 函数表）。 */
export type ChunkName = "libs" | "hub" | "review" | "micro" | "dialogs" | "editor-qa" | "dialog-extras" | "anki-zstd" | "diary-footprint" | "bridge-read";

/** 无独立样式产物的纯 JS 懒 chunk：loader 不注入 <link>，避免请求不存在的 css。 */
const NON_CSS_CHUNKS = new Set<ChunkName>(["editor-qa", "dialog-extras", "anki-zstd", "diary-footprint", "bridge-read"]);

export interface ChunkMount {
    /** 挂载组件；返回句柄供 tab destroy 调用 */
    mount(target: HTMLElement, props: Record<string, unknown>): { destroy(): void };
}

export type EditorQaChunkModule = typeof import("@/bootstrap/editor-qa-init");
export type DialogExtrasChunkModule = typeof import("@/bootstrap/dialog-actions");

/** T-W2-06：Anki zstd 解压懒 chunk（仅导出纯函数，不依赖 DOM）。 */
export interface AnkiZstdChunkModule {
    decompress(bytes: Uint8Array): Uint8Array;
}

export interface HubChunkModule extends ChunkMount {
    services: any;
}

export interface ReviewChunkModule extends ChunkMount {}

/** R57 文档内微复习浮窗 chunk 形态：与挂载器一致，按需加载。 */
export interface MicroChunkModule extends ChunkMount {}

export interface DialogsChunkModule {
    components: Record<string, any>;
    mountDialogComponent(comp: any, target: HTMLElement, props: Record<string, any>): { destroy(): void };
    createPaletteView: any;
    aiChat?: (...args: any[]) => Promise<string>;
    /** WO-13 低频导出/导入动作随 dialogs chunk 懒加载（主包瘦身；行为与 shell 直调一致） */
    openAnkiExport?: (plugin: any) => Promise<void>;
    openPrintSheet?: (plugin: any) => Promise<void>;
    openTemplateEditor?: (plugin: any) => Promise<void>;
    openExternalImport?: (plugin: any) => Promise<void>;
}

export interface ChunkModuleMap {
    libs: { shared?: string[] };
    hub: HubChunkModule;
    review: ReviewChunkModule;
    micro: MicroChunkModule;
    dialogs: DialogsChunkModule;
    "editor-qa": EditorQaChunkModule;
    "dialog-extras": DialogExtrasChunkModule;
    "anki-zstd": AnkiZstdChunkModule;
  "diary-footprint": { footprint?: boolean };
  "bridge-read": {
        queryBridgeCards?: (...args: any[]) => Promise<any>;
        recordBridgeSessionStart?: (sessionID: string, ts?: number) => void;
        recordBridgeSessionRating?: (sessionID: string, rating: number, ts?: number) => void;
        endBridgeSession?: (sessionID: string, source?: string, ts?: number) => any;
        getBridgeSessionResult?: (sessionID: string) => any;
        dispatchCardsChangedEvent?: (detail?: any) => void;
        dispatchSessionEndedEvent?: (result: any) => void;
        setupBridgeRead?: (plugin: any) => () => void;
    };
}

declare global {
    interface Window {
        __lvChunks?: Record<string, unknown>;
        __lvLibs?: Record<string, unknown>;
        __lvSiyuan?: unknown;
    }
}

/** 同版本号热更也必须命中新构建：构建指纹优先，缺失时回退插件版本或 1.0.0。 */
export function resolveChunkCacheVersion(buildId?: string | null, pluginVersion?: string | null): string {
    const fingerprint = String(buildId ?? "").trim();
    if (fingerprint) return fingerprint;
    const version = String(pluginVersion ?? "").trim();
    return version || "1.0.0";
}

const pending: Partial<Record<ChunkName, Promise<any>>> = {};
let cardsLibsLoaded = false;

/**
 * 闪卡所需共享 kit 是否完整就位。
 * 不能只判断 window.__lvLibs 是否存在：考试 libs 只写入 `lvAiRouter` 一个键，
 * 若考试先加载，闪卡必须补载自己的 libs（按键合并补齐 12 个必需键）。
 */
export function hasCompleteCardsLibs(): boolean {
    const scope = (typeof window !== "undefined" ? window : globalThis) as unknown as {
        __lvLibs?: Record<string, unknown>;
    };
    const libs = scope.__lvLibs;
    return Boolean(
        libs
        && typeof libs === "object"
        && CARDS_LIB_REQUIRED_KEYS.every((key) => libs[key] !== undefined && libs[key] !== null),
    );
}

/** Drop an incompatible cached module so the next user action can fetch a repaired deployment. */
export function invalidateChunk(name: ChunkName): void {
    delete pending[name];
    if (name === "libs") cardsLibsLoaded = false;
    if (typeof document !== "undefined") {
        document.getElementById(cardsChunkDomId("js", name))?.remove();
        document.getElementById(cardsChunkDomId("css", name))?.remove();
    }
    if (typeof window !== "undefined" && window.__lvChunks) {
        delete window.__lvChunks[cardsChunkRegistryKey(name)];
    }
    if (name === "libs") {
        if (typeof window !== "undefined") delete window.__lvLibs;
        delete (globalThis as { __lvLibs?: unknown }).__lvLibs;
    }
}

/** 注入 <link>（幂等）；CSS 加载失败不阻断 JS（组件仍可用，仅裸样式） */
function injectCss(name: ChunkName, version: string): void {
    if (typeof document === "undefined") return;
    const id = cardsChunkDomId("css", name);
    const href = `${BASE}/chunks/${name}.css?v=${version}`;
    const existing = document.getElementById(id) as HTMLLinkElement | null;
    if (existing) {
        const currentHref = existing.getAttribute("href");
        // 开发测试会预插无 href 占位；生产节点带版本号时，版本变化必须替换旧 CSS。
        if (!currentHref || new URL(currentHref, document.baseURI).href === new URL(href, document.baseURI).href) {
            return;
        }
        existing.remove();
    }
    const link = document.createElement("link");
    link.id = id;
    link.rel = "stylesheet";
    link.href = href;
    document.head.appendChild(link);
}

function injectScript(name: ChunkName, version: string): Promise<void> {
    return new Promise((resolve, reject) => {
        if (typeof document === "undefined") {
            return resolve();
        }
        const id = cardsChunkDomId("js", name);
        const src = `${BASE}/chunks/${name}.js?v=${version}`;
        const existing = document.getElementById(id) as HTMLScriptElement | null;
        if (existing) {
            const currentSrc = existing.getAttribute("src");
            // 保留无 src 预插占位（测试/宿主预加载）；生产旧版本节点必须移除后再请求。
            if (!currentSrc || new URL(currentSrc, document.baseURI).href === new URL(src, document.baseURI).href) {
                return resolve();
            }
            existing.remove();
            if (typeof window !== "undefined" && window.__lvChunks) {
                delete window.__lvChunks[cardsChunkRegistryKey(name)];
            }
        }
        const s = document.createElement("script");
        s.id = id;
        s.src = src;
        s.async = false;
        const timer = setTimeout(() => {
            s.remove();
            invalidateChunk(name);
            reject(new Error(`lv chunk load timeout: ${name}`));
        }, 15000);
        s.onload = () => {
            clearTimeout(timer);
            resolve();
        };
        s.onerror = () => {
            clearTimeout(timer);
            s.remove();
            invalidateChunk(name);
            reject(new Error(`lv chunk load failed: ${name}`));
        };
        document.head.appendChild(s);
    });
}

/** 加载 chunk 并返回其注册表模块（幂等：同 chunk 只注入一次；形态由调用方按 chunk 约定解构） */
export function loadChunk<T extends ChunkName>(name: T): Promise<ChunkModuleMap[T]> {
    // 闪卡 libs 已加载过、但其它插件（如考试 invalidateChunk("libs")）清空了共享 __lvLibs 时，
    // 丢弃过期的 pending 缓存与自身脚本节点，下一次调用会真正重新执行闪卡 libs 补齐键。
    if (name === "libs" && cardsLibsLoaded && !hasCompleteCardsLibs()) {
        delete pending.libs;
        if (typeof document !== "undefined") {
            document.getElementById(cardsChunkDomId("js", "libs"))?.remove();
        }
        cardsLibsLoaded = false;
    }
    return (pending[name] ??= (async () => {
        // UI chunk 的 kit 已外置到 libs：必须先就位，否则 chunk 物化时读不到完整的 __lvLibs。
        // 注意不能只看 __lvLibs 是否存在——考试先加载 libs 只有 lvAiRouter 1 键；
        // 必须校验闪卡必需键齐全，否则补载闪卡自己的 libs（libs 本身按键合并，重复执行安全）。
        if (name !== "libs" && !hasCompleteCardsLibs()) {
            await loadChunk("libs");
        }
        const version = resolveChunkCacheVersion(
            typeof __LV_BUILD_ID__ !== "undefined" ? __LV_BUILD_ID__ : undefined,
            typeof __LV_VERSION__ !== "undefined" ? __LV_VERSION__ : undefined,
        );
        await injectScript(name, version);
        if (name !== "libs" && !NON_CSS_CHUNKS.has(name)) injectCss(name, version);
        const reg = typeof window !== "undefined"
            ? (window as unknown as { __lvChunks?: Record<string, unknown> }).__lvChunks
            : undefined;
        const mod = reg?.[cardsChunkRegistryKey(name)];
        if (!mod || typeof mod !== "object") {
            // 脚本已执行但未注册模块时，移除占位节点，确保后续重试会真正
            // 重新请求脚本；仅删除 pending 会被同 id 的旧节点短路，永远无法恢复。
            invalidateChunk(name);
            throw new Error(`lv chunk missing export: ${name}`);
        }
        if (name === "libs") cardsLibsLoaded = true;
        return mod as ChunkModuleMap[T];
    })().catch((e) => {
        delete pending[name]; // 失败可重试（下次调用重新注入）
        if (name === "libs") cardsLibsLoaded = false;
        throw e;
    }));
}

// vite define 注入（dev 模式亦有 define，无需运行时兜底）
declare const __LV_VERSION__: string;
declare const __LV_BUILD_ID__: string;
