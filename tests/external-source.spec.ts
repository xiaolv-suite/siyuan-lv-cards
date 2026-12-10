import { describe, expect, it, vi } from "vitest";
import {
    isSiyuanObjectId,
    resolveExternalSourceTarget,
    resolveGleanReaderBridge,
    openExternalSourceInGlean,
    type GleanReaderBridge,
} from "@/core/external-source";

const DOC_ID = "20261209120000-abcdefg";
const BLOCK_ID = "20261209120100-hijklmn";

describe("external-source 拾遗↔闪卡来源回流", () => {
    describe("resolveExternalSourceTarget", () => {
        it("同时读取来源文档与来源块", () => {
            expect(resolveExternalSourceTarget({
                "custom-lv-source-doc": DOC_ID,
                "custom-lv-source-block": BLOCK_ID,
            })).toEqual({ docId: DOC_ID, blockId: BLOCK_ID });
        });

        it("零拷贝卡没有来源块属性时回退卡片块", () => {
            expect(resolveExternalSourceTarget({ "custom-lv-source-doc": DOC_ID }, BLOCK_ID))
                .toEqual({ docId: DOC_ID, blockId: BLOCK_ID });
        });

        it("没有卡片块时回退文档根块", () => {
            expect(resolveExternalSourceTarget({ "custom-lv-source-doc": DOC_ID }))
                .toEqual({ docId: DOC_ID, blockId: DOC_ID });
        });

        it("非思源文档 ID 不当作外部来源（普通笔记/随意属性）", () => {
            expect(resolveExternalSourceTarget({ "custom-lv-source-doc": "not-a-doc-id" })).toBeNull();
            expect(resolveExternalSourceTarget({ "custom-lv-source-doc": "" })).toBeNull();
            expect(resolveExternalSourceTarget(null)).toBeNull();
            expect(resolveExternalSourceTarget(undefined)).toBeNull();
        });

        it("非法来源块属性被忽略", () => {
            expect(resolveExternalSourceTarget({
                "custom-lv-source-doc": DOC_ID,
                "custom-lv-source-block": "heading-1",
            }, BLOCK_ID)).toEqual({ docId: DOC_ID, blockId: BLOCK_ID });
        });
    });

    it("isSiyuanObjectId 只接受 14+7 的块 ID", () => {
        expect(isSiyuanObjectId(DOC_ID)).toBe(true);
        expect(isSiyuanObjectId(` ${DOC_ID} `)).toBe(true);
        expect(isSiyuanObjectId("20261209120000-ABCDEFG")).toBe(false);
        expect(isSiyuanObjectId("heading-1")).toBe(false);
        expect(isSiyuanObjectId(undefined)).toBe(false);
    });

    describe("resolveGleanReaderBridge", () => {
        it("只接受支持 openReader 的桥", () => {
            const bridge: GleanReaderBridge = { openReader: () => undefined };
            expect(resolveGleanReaderBridge(bridge)).toBe(bridge);
            expect(resolveGleanReaderBridge({})).toBeNull();
            expect(resolveGleanReaderBridge(undefined)).toBeNull();
        });
    });

    describe("openExternalSourceInGlean", () => {
        it("确认是已收录文章后调用 openReader(docId, blockId)", async () => {
            const openReader = vi.fn();
            const getClip = vi.fn(async () => ({ id: DOC_ID, status: "reading" }));
            const ok = await openExternalSourceInGlean(
                { docId: DOC_ID, blockId: BLOCK_ID },
                { getClip, openReader },
            );
            expect(ok).toBe(true);
            expect(getClip).toHaveBeenCalledWith(DOC_ID);
            expect(openReader).toHaveBeenCalledWith(DOC_ID, BLOCK_ID);
        });

        it("不是拾遗收录文章时不打开阅读页", async () => {
            const openReader = vi.fn();
            const ok = await openExternalSourceInGlean(
                { docId: DOC_ID, blockId: BLOCK_ID },
                { getClip: async () => null, openReader },
            );
            expect(ok).toBe(false);
            expect(openReader).not.toHaveBeenCalled();
        });

        it("拾遗未安装或老版本没有 openReader 时回退", async () => {
            expect(await openExternalSourceInGlean({ docId: DOC_ID, blockId: BLOCK_ID }, null)).toBe(false);
            expect(await openExternalSourceInGlean({ docId: DOC_ID, blockId: BLOCK_ID }, {})).toBe(false);
        });

        it("桥调用抛错时回退而不冒泡", async () => {
            const ok = await openExternalSourceInGlean(
                { docId: DOC_ID, blockId: BLOCK_ID },
                { openReader: () => { throw new Error("bridge unloaded"); } },
            );
            expect(ok).toBe(false);
        });
    });
});
