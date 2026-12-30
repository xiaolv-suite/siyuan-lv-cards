import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");

import { CARDS_LIB_REQUIRED_KEYS, cardsChunkDomId, cardsChunkRegistryKey } from "../src/libs/chunk-registry";

describe("R57 micro lazy chunk + manifest + wiring contracts", () => {
    afterEach(() => {
        document.body.innerHTML = "";
        document.head.innerHTML = "";
        delete (window as any).__lvChunks;
        delete (window as any).__lvLibs;
        vi.restoreAllMocks();
    });

    it("plugin.json publishes chunks/micro.js/css and package.json builds chunk micro inside build:app", () => {
        const manifest = JSON.parse(readFileSync(resolve(root, "plugin.json"), "utf8"));
        expect(manifest.publish.resources).toContain("chunks/micro.js");
        expect(manifest.publish.resources).toContain("chunks/micro.css");
        const pkg = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"));
        expect(pkg.scripts["build:chunk:micro"]).toContain("VITE_CHUNK=micro");
        expect(pkg.scripts["build:app"]).toContain("build:chunk:micro");
        const vite = readFileSync(resolve(root, "vite.config.ts"), "utf8");
        expect(vite).toContain('"libs", "hub", "review", "micro", "dialogs"');
        const smoke = readFileSync(resolve(root, "scripts/smoke-dist.mjs"), "utf8");
        expect(smoke).toContain('"libs", "hub", "review", "micro", "dialogs"');
        expect(smoke).toContain("micro: (reg) =>");
    });

    it("loadChunk('micro') injects /plugins/siyuan-lv-cards/chunks/micro.js and micro.css and resolves registered mount", async () => {
        (window as any).__lvLibs = Object.fromEntries(CARDS_LIB_REQUIRED_KEYS.map((key) => [key, {}]));
        const settings = (window as any).happyDOM?.settings;
        if (settings) {
            settings.disableCSSFileLoading = true;
            settings.handleDisabledFileLoadingAsSuccess = true;
        }
        const captured: string[] = [];
        const appendChild = Node.prototype.appendChild;
        const appendSpy = vi.spyOn(document.head, "appendChild").mockImplementation(function (this: Node, node: any) {
            if (node instanceof HTMLScriptElement && node.getAttribute("src")) {
                captured.push(String(node.getAttribute("src")));
                (window as any).__lvChunks = { ...(window as any).__lvChunks, [cardsChunkRegistryKey("micro")]: { mount: () => ({ destroy() {} }) } };
                queueMicrotask(() => node.dispatchEvent(new Event("load")));
                return node;
            }
            return appendChild.call(this, node);
        });
        try {
            const { loadChunk, invalidateChunk } = await import("../src/libs/chunk-loader");
            invalidateChunk("micro");
            const mod = await loadChunk("micro");
            expect(typeof mod.mount).toBe("function");
        } finally {
            appendSpy.mockRestore();
        }
        expect(captured.some((src) => src.includes("/plugins/siyuan-lv-cards/chunks/micro.js?v="))).toBe(true);
        const css = document.getElementById(cardsChunkDomId("css", "micro")) as HTMLLinkElement | null;
        expect(css?.getAttribute("href")).toContain("/plugins/siyuan-lv-cards/chunks/micro.css?v=");
    });

    it("host setup registers micro host controller; review/settings/commands wire docMicroReviewEnabled + coordinator safely", () => {
        const indexSrc = readFileSync(resolve(root, "src/index.ts"), "utf8");
        expect(indexSrc).toContain("setupDocMicroReview(this)");
        expect(indexSrc).toContain("openDocMicroReview");
        const commands = readFileSync(resolve(root, "src/bootstrap/commands.ts"), "utf8");
        expect(commands).toContain('"microReviewCurrentDoc"');
        expect(commands).toContain("openDocMicroReview");
        const eco = readFileSync(resolve(root, "src/bootstrap/ecosystem-setup.ts"), "utf8");
        expect(eco).toContain("openDocMicroReview: () => plugin.openDocMicroReview()");
        const settings = readFileSync(resolve(root, "src/ui/settings.svelte"), "utf8");
        expect(settings).toContain("draft.docMicroReviewEnabled");
        expect(settings).toContain("t.settings.docMicroReviewLabel");
        const review = readFileSync(resolve(root, "src/ui/review.svelte"), "utf8");
        expect(review).toContain('getOtherActiveReviewSession("main")');
        expect(review).toContain('otherSession?.owner === "doc-micro"');
        expect(review).toContain("docMicro.mainReviewBlocked");
        expect(review).toContain('registerReviewSession("main"');
        // The mutex check must appear inside loadQueue before the startSession call site.
        const mutexIdx = review.indexOf('getOtherActiveReviewSession("main")');
        const startIdx = review.indexOf("loadDueQueueDualTrack(dueRequest)");
        expect(mutexIdx).toBeGreaterThan(0);
        expect(startIdx).toBeGreaterThan(mutexIdx);
    });

    it("docMicroReviewEnabled defaults false and normalizes stored boolean", async () => {
        const { defaultSettings, normalizeSettings } = await import("../src/core/settings");
        expect(defaultSettings().docMicroReviewEnabled).toBe(false);
        expect(normalizeSettings({} as any).docMicroReviewEnabled).toBe(false);
        expect(normalizeSettings({ docMicroReviewEnabled: true } as any).docMicroReviewEnabled).toBe(true);
        expect(normalizeSettings({ docMicroReviewEnabled: false } as any).docMicroReviewEnabled).toBe(false);
        const zh = JSON.parse(readFileSync(resolve(root, "public/i18n/zh-CN.json"), "utf8"));
        const en = JSON.parse(readFileSync(resolve(root, "public/i18n/en.json"), "utf8"));
        expect(Object.keys(zh.docMicro).sort()).toEqual(Object.keys(en.docMicro).sort());
        expect(zh.settings.docMicroReviewLabel).toBeTruthy();
        expect(en.settings.docMicroReviewLabel).toBeTruthy();
        expect(zh.cmdDocMicroReview).toBeTruthy();
        expect(en.cmdDocMicroReview).toBeTruthy();
    });
});
