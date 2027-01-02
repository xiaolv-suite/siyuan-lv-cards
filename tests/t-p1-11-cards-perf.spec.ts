import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { ftsSearchDocs } from "../src/api/doc-fts.ts";
import { computeVirtualRange, createVirtualListState } from "../src/libs/core/lv-virtual-list.ts";
import { createSearchDebouncer } from "../src/libs/core/search-debounce.ts";

const read = (...parts: string[]) => readFileSync(resolve(__dirname, "..", ...parts), "utf8");

describe("T-P1-11 Cards B: 原生 FTS / 精确属性 / 虚拟列表", () => {
    it("2000 条卡片虚拟窗口 O(log n) 且仅渲染可见切片", () => {
        const range = computeVirtualRange({ itemCount: 2000, viewportHeight: 600, rowHeight: 64, scrollTop: 64 * 800, overscan: 6 });
        expect(range.totalHeight).toBe(128000);
        expect(range.visibleStart).toBe(800);
        expect(range.end - range.start).toBeLessThanOrEqual(24);
        const state = createVirtualListState({ itemCount: 2000, viewportHeight: 600, rowHeight: 64 });
        expect(state.ensureVisible(1200)).toBe(1201 * 64 - 600);
        const start = performance.now();
        for (let i = 0; i < 500; i += 1) state.setScrollTop(i * 137);
        expect(performance.now() - start).toBeLessThan(250);
        expect(read("src", "libs", "core", "lv-virtual-list.ts")).toContain("export function computeVirtualRange");
    });

    it("searchDocs 原生 FTS 快路径 + Abort", async () => {
        const calls: any[] = [];
        const fetchImpl: any = async (url: string, init: any) => {
            calls.push({ url, body: JSON.parse(init.body) });
            return { json: async () => ({ code: 0, data: { blocks: [{ id: "20260101100000-doc0001", hPath: "/笔记/AI", box: "box1", content: "AI 卡片" }] } }) };
        };
        const hits = await ftsSearchDocs("AI", 12, { fetchImpl });
        expect(calls[0].url).toBe("/api/search/fullTextSearchBlock");
        expect(calls[0].body.method).toBe(0);
        expect(hits[0]?.id).toBe("20260101100000-doc0001");
        const ac = new AbortController();
        ac.abort();
        await expect(ftsSearchDocs("AI", 12, { signal: ac.signal, fetchImpl })).rejects.toThrow();
    });

    it("搜索防抖取消旧请求", async () => {
        const timers: any[] = [];
        const started: string[] = [];
        const debouncer = createSearchDebouncer<string>(async (term) => { started.push(term); return term; }, {
            delayMs: 40,
            setTimeoutFn: (fn, ms) => { const t = { fn, ms }; timers.push(t); return t; },
            clearTimeoutFn: (h: any) => { h.cancelled = true; },
        });
        const p1 = debouncer.schedule("a");
        const p2 = debouncer.schedule("ab");
        expect(timers[0].cancelled).toBe(true);
        await expect(p1).rejects.toMatchObject({ name: "AbortError" });
        timers[1].fn();
        expect(await p2).toBe("ab");
        expect(started).toEqual(["ab"]);
        debouncer.dispose();
    });

    it("精确属性 JOIN 替代全表 IAL LIKE，不改版本/预算阈值", () => {
        const fts = read("src", "api", "doc-fts.ts");
        expect(fts).toContain("/api/search/fullTextSearchBlock");
        expect(read("src", "libs", "core", "lv-virtual-list.ts")).not.toContain("document");
        const manager = read("src", "ui", "manager.svelte");
        expect(manager).toContain("computeVirtualRange({");
        expect(manager).toContain("managerVirtualRange.offsetTop");
        expect(manager).toContain("managerVirtualRange.paddingBottom");
        expect(manager).toContain("createVirtualListState({");
        const setup = read("src", "bootstrap", "ecosystem-setup.ts");
        expect(setup).toContain("JOIN attributes a ON a.block_id=b.id");
        expect(setup).not.toContain('ial LIKE \'%custom-exam-card-qid="');
        const budget = JSON.parse(read("bundle-budget.json"));
        expect(budget.ratchetBaselineBytes).toBe(289049);
        expect(JSON.parse(read("plugin.json")).version).toBe("2027.1.1");
    });
});
