/**
 * WO-04 示例库契约：24+ 卡型全覆盖、每张都能过结构门禁、原生遮挡示例可解析、重复生成幂等（0 新块）。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { allTypeSampleCards } from "../src/core/sample-cards";
import { validateCardEntry } from "../src/core/card-entry-gate";
import { parseOcclusion } from "../src/core/occlusion";

const mocks = vi.hoisted(() => ({
    getRiffDecks: vi.fn(),
    createRiffDeck: vi.fn(),
    getRiffCards: vi.fn(),
    addRiffCards: vi.fn(),
    enrollCardsDualTrack: vi.fn(),
    createDocWithMd: vi.fn(),
    sqlQuery: vi.fn(),
    appendBlock: vi.fn(),
    setBlockAttrs: vi.fn(),
}));

vi.mock("../src/api/riff", () => ({
    getRiffDecks: mocks.getRiffDecks,
    createRiffDeck: mocks.createRiffDeck,
    getRiffCards: mocks.getRiffCards,
    removeRiffDeck: vi.fn(),
}));

vi.mock("../src/api/due-shared", () => ({
    addRiffCards: mocks.addRiffCards,
    enrollCardsDualTrack: mocks.enrollCardsDualTrack,
}));

vi.mock("../src/api/siyuan", () => ({
    createDocWithMd: mocks.createDocWithMd,
    sqlQuery: mocks.sqlQuery,
    appendBlock: mocks.appendBlock,
    setBlockAttrs: mocks.setBlockAttrs,
    flushTransaction: vi.fn(async () => {}),
}));

import { createFullSampleWorkspace } from "../src/core/workspace-samples";

describe("WO-04 示例库 · 24+ 卡型全覆盖", () => {
    it("至少 24 张、kind 唯一，且每张都能通过结构门禁（含原生遮挡非 invalid-occlusion）", () => {
        const samples = allTypeSampleCards();
        expect(samples.length).toBeGreaterThanOrEqual(24);
        const kinds = samples.map(s => s.kind);
        expect(new Set(kinds).size).toBe(kinds.length);

        for (const sample of samples) {
            const decision = validateCardEntry({
                blockID: `sample-${sample.kind}`,
                markdown: sample.md,
                attrs: sample.attrs ?? {},
                exists: true,
            });
            expect(decision.ok, `示例 ${sample.kind} 未通过门禁：${decision.issue}`).toBe(true);
            expect(decision.issue).not.toBe("invalid-occlusion");
        }
    });

    it("覆盖免侵入属性问答 3 子型、阶梯列表、备注问答与 SVG 遮挡", () => {
        const samples = allTypeSampleCards();
        const byKind = (kind: string) => samples.find(s => s.kind === kind);

        for (const kind of ["attr-direct", "attr-recite", "attr-dual"]) {
            const sample = byKind(kind);
            expect(sample, kind).toBeTruthy();
            expect(sample!.attrs?.["custom-lv-attr-subtype"]).toBe(kind.replace("attr-", ""));
            // 零改原文：正文里绝不出现 == 挖空标记
            expect(sample!.md.includes("==")).toBe(false);
        }

        expect(byKind("sequence")?.attrs?.["custom-lv-card-type"]).toBe("sequence");
        expect(Boolean(byKind("memo")?.attrs?.memo || byKind("memo")?.attrs?.["custom-memo"])).toBe(true);

        const occlusion = byKind("occlusion-svg");
        expect(occlusion).toBeTruthy();
        expect(occlusion!.md).toContain("<svg");
        const parsed = parseOcclusion(occlusion!.attrs ?? {});
        expect(parsed).toBeTruthy();
        expect(parsed!.rects.length).toBeGreaterThanOrEqual(2);
        expect(new Set(parsed!.rects.map(r => r.group ?? 1)).size).toBeGreaterThanOrEqual(2);
        expect(parsed!.rects.every(r => Boolean(r.label))).toBe(true);
        // 图上不写答案：遮挡组的 label 不 × 出现在 SVG 文本里（防问题态泄题）
        for (const rect of parsed!.rects) {
            expect(occlusion!.md).not.toContain(`>${rect.label}<`);
        }
    });
});

describe("WO-04 示例工作区 · 24 卡二次生成幂等", () => {
    /** 用内存表模拟内核：appendBlock 落块，sqlQuery 按 custom-lv-sample 回查 */
    function installFakeKernel() {
        const store = new Map<string, { id: string; ial: string; markdown: string }>();
        let seq = 0;
        mocks.getRiffDecks.mockResolvedValue([{ id: "deck-sample", name: "示例卡组" }]);
        mocks.createDocWithMd.mockResolvedValue("doc-sample");
        mocks.getRiffCards.mockResolvedValue({ blocks: [] });
        mocks.addRiffCards.mockResolvedValue({});
        mocks.enrollCardsDualTrack.mockResolvedValue({ cardIDs: [] });
        // WO-07：幂等标记改由 setBlockAttrs 写入（markdown 里不再拼 IAL），假内核据此登记块
        const pendingMarkdown = new Map<string, string>();
        mocks.appendBlock.mockImplementation(async (_type: string, md: string) => {
            const id = `blk-${seq}`;
            pendingMarkdown.set(id, md);
            seq += 1;
            return [id];
        });
        mocks.setBlockAttrs.mockImplementation(async (id: string, attrs: Record<string, string>) => {
            const kind = String(attrs?.["custom-lv-sample"] ?? `unknown-${id}`);
            store.set(kind, { id, ial: `custom-lv-sample="${kind}"`, markdown: pendingMarkdown.get(id) ?? "" });
        });
        mocks.sqlQuery.mockImplementation(async (sql: string) => {
            const rows = [...store.values()];
            if (sql.includes("custom-lv-sample") || sql.includes("content LIKE")) {
                return rows.map(row => ({ id: row.id, ial: row.ial, markdown: row.markdown }));
            }
            return rows.map(row => ({ id: row.id }));
        });
        return store;
    }

    beforeEach(() => {
        for (const fn of [mocks.getRiffDecks, mocks.createRiffDeck, mocks.getRiffCards, mocks.addRiffCards,
            mocks.enrollCardsDualTrack, mocks.createDocWithMd, mocks.sqlQuery, mocks.appendBlock, mocks.setBlockAttrs]) {
            fn.mockReset();
        }
    });

    it("首次建满全部示例，第二次只补缺失（0 新块、alreadyExisted=true）", async () => {
        const store = installFakeKernel();
        const total = allTypeSampleCards().length;

        const first = await createFullSampleWorkspace("nb-1", { quickCardFail: "建卡失败" });
        expect(first.createdCount).toBe(total);
        expect(mocks.appendBlock).toHaveBeenCalledTimes(total);
        expect(store.size).toBe(total);

        mocks.appendBlock.mockClear();
        const second = await createFullSampleWorkspace("nb-1", { quickCardFail: "建卡失败" });
        expect(mocks.appendBlock).not.toHaveBeenCalled();
        expect(second.createdCount).toBe(0);
        expect(second.alreadyExisted).toBe(true);
        expect(store.size).toBe(total);
    });
});
