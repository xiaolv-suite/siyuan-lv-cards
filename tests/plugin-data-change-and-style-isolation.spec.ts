import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { compileString } from "sass";
import { Plugin } from "siyuan";
import LvCardsPlugin from "../src/index";
import { registerCardsLaunchpad } from "../src/bootstrap/ecosystem-setup";
import { lvLaunchpad } from "../src/libs/notice";

describe("LvCardsPlugin onDataChanged, unload revlog guard, launchpad idempotency & CSS isolation", () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    afterEach(() => {
        vi.useRealTimers();
        document.head.innerHTML = "";
        document.body.innerHTML = "";
    });

    it("overrides Plugin.prototype.onDataChanged so SiYuan never tears down and reloads the plugin on sync", () => {
        expect(typeof LvCardsPlugin.prototype.onDataChanged).toBe("function");
        expect(LvCardsPlugin.prototype.onDataChanged).not.toBe(Plugin.prototype.onDataChanged);

        const plugin = new LvCardsPlugin({ app: {}, name: "siyuan-lv-cards", displayName: "小驴闪卡", i18n: {} } as any);
        const reloadSpy = vi.spyOn(plugin.sessionService, "scheduleReloadLocalStores").mockImplementation(() => {});

        // 1. Unrelated file or other plugin file -> ignored
        plugin.onDataChanged(["/data/notes/math.sy"]);
        plugin.onDataChanged(["/data/storage/petal/siyuan-exam/config.json"]);
        expect(reloadSpy).not.toHaveBeenCalled();

        // 2. Echo suppression within 3000ms of local write -> ignored
        plugin.storageLastWrite["revlog.json"] = Date.now() - 500;
        plugin.onDataChanged(["/data/storage/petal/siyuan-lv-cards/revlog.json"]);
        expect(reloadSpy).not.toHaveBeenCalled();

        // 3. External change outside echo window -> schedules bounded in-memory reload
        plugin.storageLastWrite["revlog.json"] = Date.now() - 5000;
        plugin.onDataChanged(["/data/storage/petal/siyuan-lv-cards/revlog.json"]);
        expect(reloadSpy).toHaveBeenCalledTimes(1);

        // 4. Explicit "sync" / "overwrite" -> schedules bounded in-memory reload
        plugin.onDataChanged("sync");
        plugin.onDataChanged("overwrite");
        expect(reloadSpy).toHaveBeenCalledTimes(3);

        // 5. While unloading -> strictly ignored
        plugin.isUnloading = true;
        plugin.onDataChanged("sync");
        expect(reloadSpy).toHaveBeenCalledTimes(3);
    });

    it("does not spuriously write revlog.json during onunload when no revlog save timer is pending", async () => {
        const savedKeys: string[] = [];
        const plugin = new LvCardsPlugin({ app: {}, name: "siyuan-lv-cards", displayName: "小驴闪卡", i18n: {} } as any);
        plugin.loadData = vi.fn().mockResolvedValue(null);
        plugin.saveData = vi.fn(async (key: string) => {
            savedKeys.push(key);
        });

        await plugin.onunload();
        expect(savedKeys).not.toContain("revlog.json");
    });

    it("flushes pending revlog.json during onunload when saveRevlogTimer is active", async () => {
        const savedKeys: string[] = [];
        const plugin = new LvCardsPlugin({ app: {}, name: "siyuan-lv-cards", displayName: "小驴闪卡", i18n: {} } as any);
        plugin.loadData = vi.fn().mockResolvedValue(null);
        plugin.saveData = vi.fn(async (key: string) => {
            savedKeys.push(key);
        });
        plugin.topbarController = {
            refreshDueBadge: vi.fn(),
            destroy: vi.fn(),
            getLastDue: () => 0,
            getElement: () => null,
        } as any;

        plugin.appendRevlog({
            cardID: "c-1",
            deckID: "d-1",
            blockID: "b-1",
            rating: 3,
            source: "plugin",
        });
        expect(plugin.saveRevlogTimer).not.toBeNull();

        await plugin.onunload();
        expect(savedKeys).toContain("revlog.json");
        expect(plugin.saveRevlogTimer).toBeNull();
    });

    it("updates Launchpad badge via updateItem instead of stacking duplicate register calls on due changes", () => {
        const plugin = new LvCardsPlugin({ app: {}, name: "siyuan-lv-cards", displayName: "小驴闪卡", i18n: {} } as any);
        const regSpy = vi.spyOn(lvLaunchpad, "register").mockReturnValue(() => {});
        const updateSpy = vi.spyOn(lvLaunchpad, "updateItem").mockImplementation(() => {});

        plugin.lastDue = 5;
        registerCardsLaunchpad(plugin);
        expect(regSpy).toHaveBeenCalledTimes(1);
        expect(updateSpy).not.toHaveBeenCalled();

        plugin.lastDue = 4;
        registerCardsLaunchpad(plugin);
        expect(regSpy).toHaveBeenCalledTimes(1);
        expect(updateSpy).toHaveBeenCalledTimes(1);
        expect(updateSpy).toHaveBeenCalledWith("siyuan-lv-cards", expect.objectContaining({ badge: "4 待复习" }));

        regSpy.mockRestore();
        updateSpy.mockRestore();
    });

    it("scopes all --lv-* design tokens in index.scss off global :root so sibling plugins like siyuan-exam are never mutated", () => {
        const scss = readFileSync(resolve(import.meta.dirname, "../src/index.scss"), "utf8");
        const compiled = compileString(scss).css;

        // Global :root must never declare --lv-* custom properties
        expect(compiled).not.toMatch(/(?:^|[},])\s*:root(?:\[[^\]]*\])?\s*\{[^}]*--lv-/);
        // Tokens must be scoped to LvCards containers (never leaking to sibling plugins)
        expect(compiled).toMatch(/:is\([^)]*\.lv-cards-root[^)]*\.lv-review[^)]*\.lv-cards-dialog[^)]*\)\{[^}]*--lv-brand:rgb\(94,89,203\)|:is\([^)]*\.lv-cards-root[^)]*\.lv-review[^)]*\.lv-cards-dialog[^)]*\)\s*\{[^}]*--lv-brand:\s*rgb\(94,\s*89,\s*203\)/);

        const examStyle = document.createElement("style");
        examStyle.id = "pluginsStylesiyuan-exam";
        examStyle.textContent = ":root { --lv-space-4: 16px; --lv-brand: #0284c7; }";
        document.head.appendChild(examStyle);

        const cardsStyle = document.createElement("style");
        cardsStyle.id = "pluginsStylesiyuan-lv-cards";
        cardsStyle.textContent = compiled;
        document.head.appendChild(cardsStyle);

        document.body.innerHTML = `
            <div class="lv-exam-tab" id="exam-root"></div>
            <div class="lv-cards-root"><div class="lv-review" id="cards-review"></div></div>
        `;

        const rootEl = document.documentElement;
        const examEl = document.getElementById("exam-root")!;

        // Global :root keeps sibling plugin tokens intact even with cardsStyle mounted
        expect(getComputedStyle(rootEl).getPropertyValue("--lv-space-4").trim()).toBe("16px");
        expect(getComputedStyle(rootEl).getPropertyValue("--lv-brand").trim()).toBe("#0284c7");
        expect(getComputedStyle(examEl).getPropertyValue("--lv-space-4").trim()).not.toBe("calc(var(--lv-space-unit) * 4)");

        // Removing cardsStyle must not alter global :root tokens at all
        cardsStyle.remove();
        expect(getComputedStyle(rootEl).getPropertyValue("--lv-space-4").trim()).toBe("16px");
        expect(getComputedStyle(rootEl).getPropertyValue("--lv-brand").trim()).toBe("#0284c7");
    });

    it("scopes every shared .lv-* rule in src/index.scss and dist/index.css so sibling plugins like siyuan-exam are never affected", () => {
        const scss = readFileSync(resolve(import.meta.dirname, "../src/index.scss"), "utf8");
        const compiledCss = compileString(scss, { style: "compressed" }).css;
        const distCssPath = resolve(import.meta.dirname, "../dist/index.css");
        const cssSamples = [
            { name: "compiled src/index.scss", css: compiledCss },
            ...(existsSync(distCssPath) ? [{ name: "dist/index.css", css: readFileSync(distCssPath, "utf8") }] : []),
        ];

        const scanLeakedRules = (cssText: string): string[] => {
            const clean = cssText.replace(/\/\*[\s\S]*?\*\//g, "");
            const walk = (chunk: string): string[] => {
                const leaked: string[] = [];
                let i = 0;
                let start = 0;
                while (i < chunk.length) {
                    if (chunk[i] === "{") {
                        const sel = chunk.slice(start, i).trim();
                        let depth = 1;
                        let j = i + 1;
                        while (j < chunk.length && depth > 0) {
                            if (chunk[j] === "{") depth++;
                            else if (chunk[j] === "}") depth--;
                            j++;
                        }
                        const body = chunk.slice(i + 1, j - 1);
                        if (sel.startsWith("@media") || sel.startsWith("@container") || sel.startsWith("@supports")) {
                            leaked.push(...walk(body));
                        } else if (!sel.startsWith("@keyframes")) {
                            const parts: string[] = [];
                            let pDepth = 0;
                            let pStart = 0;
                            for (let k = 0; k < sel.length; k++) {
                                if (sel[k] === "(" || sel[k] === "[") pDepth++;
                                else if (sel[k] === ")" || sel[k] === "]") pDepth--;
                                else if (sel[k] === "," && pDepth === 0) {
                                    parts.push(sel.slice(pStart, k).trim());
                                    pStart = k + 1;
                                }
                            }
                            parts.push(sel.slice(pStart).trim());
                            for (const p of parts) {
                                if (/^:root(?:\[|$|\s)/.test(p)) {
                                    leaked.push(p);
                                } else if (p.includes(".lv-")) {
                                    const isCardsExclusive = /(?:^|[\s>+~])(?:[a-zA-Z0-9_-]+)?(?:\[[^\]]+\])*(?:\.[a-zA-Z0-9_-]+)*(?::is\([^)]*\.lv-cards-root[^)]*\)|\.lv-cards-root|\.lv-cards-dialog|\.lv-cards-dialog-content|\.lv-bam|\.lv-card-badge-pill|\.lv-cards-menu-icon|\.lv-doc-micro-root|\.lv-doc-card-badge-on|\.lv-cards-tooltip|\.lv-cards-attr-edit-btn|\.lv-attr-has-pill|\.lv-attr-has-ordinary-pill|\.lv-block-bam-open)/.test(p);
                                    if (!isCardsExclusive) {
                                        leaked.push(p);
                                    }
                                }
                            }
                        }
                        i = j;
                        start = j;
                    } else {
                        i++;
                    }
                }
                return leaked;
            };
            return walk(clean);
        };

        for (const sample of cssSamples) {
            expect(scanLeakedRules(sample.css), `${sample.name} 存在未收敛的全局 :root 或 .lv-* 选择器`).toEqual([]);
        }
    });

    it("contains zero :has() selectors in compiled src/index.scss, dist/index.css, and dist/chunks/*.css", () => {
        const scss = readFileSync(resolve(import.meta.dirname, "../src/index.scss"), "utf8");
        const compiledCss = compileString(scss, { style: "compressed" }).css;
        expect(compiledCss.match(/:has\(/g) ?? []).toHaveLength(0);

        const cssTargets = [
            resolve(import.meta.dirname, "../dist/index.css"),
            resolve(import.meta.dirname, "../dist/chunks/hub.css"),
            resolve(import.meta.dirname, "../dist/chunks/review.css"),
            resolve(import.meta.dirname, "../dist/chunks/dialogs.css"),
        ];
        for (const cssPath of cssTargets) {
            if (existsSync(cssPath)) {
                const css = readFileSync(cssPath, "utf8");
                expect(css.match(/:has\(/g) ?? [], `${cssPath} 不得包含任何 :has() 选择器`).toHaveLength(0);
            }
        }
    });
});
