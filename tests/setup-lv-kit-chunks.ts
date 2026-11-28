import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { beforeEach } from "vitest";

const CHUNK_NAMES = ["lv-kit-compass", "lv-kit-ba-store", "lv-kit-ai-hub", "lv-kit-vault"] as const;
const loadedEntries: Record<string, any> = {};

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
