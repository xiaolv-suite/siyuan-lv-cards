import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { beforeEach } from "vitest";

const CHUNK_NAMES = ["lv-kit-compass", "lv-kit-compass-daily", "lv-kit-ba-store", "lv-kit-ai-hub", "lv-kit-vault"] as const;
const loadedEntries: Record<string, any> = {};

// T-W4-01：微核金丝雀 onload 会按需注入 /plugins/<id>/lv-kit-runtime.js；单测无真实宿主资源，
// 让 happy-dom 将禁用的脚本/CSS 外链加载视为成功并跳过网络请求与错误噪声（与既有 chunk-loader 测试同口径）。
const happySettings = typeof window !== "undefined" ? (window as any).happyDOM?.settings : undefined;
if (happySettings) {
    happySettings.disableJavaScriptFileLoading = true;
    happySettings.disableCSSFileLoading = true;
    happySettings.handleDisabledFileLoadingAsSuccess = true;
}

function wrapEntryBridgeForVitest(entry: any): any {
    if (!entry || typeof entry.init !== "function") return entry;
    const origInit = entry.init;
    return {
        ...entry,
        init(bridge: Record<string, any>) {
            const dynamicBridge = {
                ...bridge,
                get Date() { return (globalThis as any).Date; },
                fetch: (...args: any[]) => (globalThis as any).fetch(...args),
                setTimeout: (...args: any[]) => ((typeof window !== "undefined" ? window : globalThis) as any).setTimeout(...args),
                clearTimeout: (...args: any[]) => ((typeof window !== "undefined" ? window : globalThis) as any).clearTimeout(...args),
                setInterval: (...args: any[]) => ((typeof window !== "undefined" ? window : globalThis) as any).setInterval(...args),
                clearInterval: (...args: any[]) => ((typeof window !== "undefined" ? window : globalThis) as any).clearInterval(...args),
            };
            return origInit.call(this, dynamicBridge);
        },
    };
}

for (const name of CHUNK_NAMES) {
    const filePath = resolve(import.meta.dirname, `../public/${name}.js`);
    const code = readFileSync(filePath, "utf8");
    const modObj: { exports: any } = { exports: {} };
    const compiled = vm.compileFunction(code, ["exports", "module"]);
    compiled(modObj.exports, modObj);
    if (modObj.exports && (typeof modObj.exports.init === "function" || typeof modObj.exports.protocol === "number")) {
        loadedEntries[name] = wrapEntryBridgeForVitest(modObj.exports);
    }
}

function createOfflineVitestFetch(): typeof fetch {
    return (async (input: RequestInfo | URL) => {
        const rawUrl = typeof input === "string"
            ? input
            : input instanceof URL
                ? input.toString()
                : typeof (input as Request)?.url === "string"
                    ? (input as Request).url
                    : "";
        let pathname = rawUrl;
        if (/^https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?\//i.test(rawUrl)) {
            pathname = new URL(rawUrl).pathname;
        }
        if (pathname.startsWith("/api/")) {
            const isArrayEndpoint =
                pathname.includes("/api/riff/getRiffDecks")
                || pathname.includes("/api/query/sql");
            return new Response(
                JSON.stringify({ code: 0, data: isArrayEndpoint ? [] : {} }),
                { status: 200, headers: { "Content-Type": "application/json" } },
            );
        }
        throw new TypeError(`[Vitest Offline Guard] Unmocked network fetch blocked: ${rawUrl}`);
    }) as typeof fetch;
}

const offlineVitestFetch = createOfflineVitestFetch();
(globalThis as Record<string, any>).fetch = offlineVitestFetch;
if (typeof window !== "undefined") {
    try {
        (window as unknown as Record<string, any>).fetch = offlineVitestFetch;
    } catch { /* ignore */ }
}

function populateChunkRegistry(): void {
    const g = globalThis as Record<string, any>;
    g.__LV_KIT_CHUNKS__ = { ...(g.__LV_KIT_CHUNKS__ || {}), ...loadedEntries };
    if (typeof window !== "undefined") {
        const w = window as unknown as Record<string, any>;
        w.__LV_KIT_CHUNKS__ = { ...(w.__LV_KIT_CHUNKS__ || {}), ...loadedEntries };
    }
}

populateChunkRegistry();
beforeEach(() => {
    populateChunkRegistry();
});
