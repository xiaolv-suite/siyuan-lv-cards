/**
 * OPT-05 小驴闪卡 L0 收口：XSS 负向、分页边界、作用域 CSS、卸载清理等硬边界。
 * 这些断言只钉行为/源码形态，不依赖 6807 真机。
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as siyuanMod from "siyuan";
import { scopeCustomCardCss, extractV2AcceptedAnswers } from "../src/core/card-face";
import { ensureDomainCardStyles, removeDomainCardStyles, DOMAIN_CARD_STYLE_ID } from "../src/core/domain-card-types";
import { restoreRevlogFromBackupSnapshot } from "../src/core/revlog-shards";
import { listV2CardTags } from "../src/api/v2-adapter";

const read = (p: string) => readFileSync(resolve(import.meta.dirname, "..", p), "utf8");

describe("OPT-05 · 自定义卡面 CSS 注入负向", () => {
    it("`</sty<style>le>` 嵌套闭合因子被彻底剥离，不会拼回 </style>", () => {
        const out = scopeCustomCardCss("p{color:red}</sty<style>le><script>alert(1)</script>", ".s");
        expect(out).not.toMatch(/<\/style|<style|<\/?script/i);
        expect(out.startsWith(".s {")).toBe(true);
    });

    it("大小写/空白变体同样无法逃逸", () => {
        const out = scopeCustomCardCss("a{}</STYLE >< style>b{color:red}</style>", ".s");
        expect(out.toLowerCase()).not.toContain("</style");
        expect(out.toLowerCase()).not.toContain("<style");
    });

    it("ReviewCardBody 不再 {@html} 注入 <style>，改真实 style.textContent + 声明式 style:", () => {
        const src = read("src/ui/review/ReviewCardBody.svelte");
        expect(src).not.toMatch(/\{@html\s+cardCssTag\}/);
        expect(src).toMatch(/document\.createElement\("style"\)/);
        expect(src).toMatch(/styleEl\.textContent\s*=/);
        expect(src).toMatch(/style:min-height=/);
        expect(src).toMatch(/style:font-size=/);
    });

    it("遮挡编辑器宿主 DOM 与 confirmDialog 字符串内容都先消毒", () => {
        expect(read("src/ui/occlusion-editor.svelte")).toMatch(/content\.innerHTML\s*=\s*sanitizeReviewCardDomHtml\(dom\)/);
        expect(read("src/libs/dialog.ts")).toMatch(/target\.innerHTML\s*=\s*sanitizeReviewCardDomHtml\(content\)/);
    });
});

describe("OPT-05 · detached <template> 解析（惰性 DOM）", () => {
    it("extractV2AcceptedAnswers 从模板内容读取多答案，不依赖可执行 DOM", () => {
        const html = `<div data-v2-accepted-answers='["alpha","beta","alpha"]'></div>`;
        expect(extractV2AcceptedAnswers(html)).toEqual(["alpha", "beta"]);
    });

    it("五个解析点均已弃用 detached <div>（源码级防回归）", () => {
        const files = [
            "src/core/card-face.ts",
            "src/core/choice-options.ts",
            "src/ui/review.svelte",
        ];
        const combined = files.map(read).join("\n");
        expect(combined).not.toMatch(/createElement\("div"\);\s*\n\s*(?:const\s+\w+\s*=\s*)?\w+\.innerHTML\s*=\s*(?:raw|dom|cardHtml|domHtml)/);
        expect(combined).toMatch(/createElement\("template"\)/);
    });
});

describe("OPT-05 · 16px 只在小驴作用域内（不污染思源全局表单）", () => {
    it("index.scss 的 16px 规则包在 $lv-cards-scope 内", () => {
        const scss = read("src/index.scss");
        const idx = scss.indexOf("iOS 聚焦缩放防护");
        expect(idx).toBeGreaterThan(-1);
        const block = scss.slice(idx, idx + 500);
        expect(block).toMatch(/#\{\$lv-cards-scope\}/);
        expect(block).toMatch(/font-size:\s*16px\s*!important/);
    });
});

describe("OPT-05 · manager LIKE 转义", () => {
    it("卡组/标签目录 SQL 的 LIKE 均带 ESCAPE '\\'", () => {
        const src = read("src/ui/manager.svelte");
        const start = src.indexOf("const deckClause = deckIDs.length > 0");
        const block = src.slice(start, start + 400);
        expect(block).toMatch(/ESCAPE '\\\\'/);
    });
});

describe("OPT-05 · 文档温故评级防重锁", () => {
    it("handleDocRate 有在途锁与 finally 释放", () => {
        const src = read("src/ui/review/hooks/use-review-doc-session.ts");
        const start = src.indexOf("const handleDocRate = async");
        const block = src.slice(start, start + 2600);
        expect(block).toMatch(/getRateBusy\(\)\)\s*return/);
        expect(block).toMatch(/setRateBusy\(true\)/);
        expect(block).toMatch(/finally\s*\{[\s\S]*setRateBusy\(false\)/);
    });

    it("来源预览浮层 detached 到 body，并移除最后一条全局红线兜底查询", () => {
        expect(read("src/ui/review/ReviewSourcePreview.svelte")).toMatch(/use:detachLayer/);
        const domUtils = read("src/core/block-dom-utils.ts");
        const start = domUtils.indexOf("export function findActiveProtyleBlockElement");
        const block = domUtils.slice(start, start + 1200);
        expect(block).not.toMatch(/document\.querySelector\(`\[data-node-id=/);
    });
});

describe("OPT-05 · 域卡型样式卸载清理", () => {
    it("ensure 幂等、remove 只删自己注入的 <style>", () => {
        ensureDomainCardStyles(document);
        ensureDomainCardStyles(document);
        expect(document.querySelectorAll(`#${DOMAIN_CARD_STYLE_ID}`)).toHaveLength(1);
        const foreign = document.createElement("style");
        foreign.id = "foreign-style";
        document.head.appendChild(foreign);
        removeDomainCardStyles(document);
        expect(document.getElementById(DOMAIN_CARD_STYLE_ID)).toBeNull();
        expect(document.getElementById("foreign-style")).toBeTruthy();
        foreign.remove();
    });
});

describe("OPT-05 · 备份快照坏 JSON 保护", () => {
    it("readJson 抛 SyntaxError 时转成可诊断 REVLOG-BAK-INVALID，不裸抛", async () => {
        const storage = {
            listKeys: async () => [],
            readJson: async () => { throw new SyntaxError("Unexpected end of JSON input"); },
            writeJson: async () => {},
            removeKey: async () => {},
        } as any;
        await expect(restoreRevlogFromBackupSnapshot(storage, "revlog.pre-shard.x.bak.json"))
            .rejects.toThrow(/REVLOG-BAK-INVALID/);
    });
});

describe("OPT-05 · v2 listEntities 分页边界", () => {
    beforeEach(() => {
        vi.restoreAllMocks();
    });
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it("标签超过单页 200 时按 offset 翻页收全（total=250）", async () => {
        const all = Array.from({ length: 250 }, (_, i) => ({
            entityID: `tag-${i}`,
            payload: { id: `tag-${i}`, name: `标签${i}` },
        }));
        const offsets: number[] = [];
        vi.spyOn(siyuanMod, "fetchSyncPost").mockImplementation(async (url: string, payload?: any) => {
            if (url !== "/api/flashcard/listEntities") return { code: 0, data: {} } as any;
            const offset = Number(payload?.options?.offset ?? 0);
            const limit = Number(payload?.options?.limit ?? 0);
            offsets.push(offset);
            return {
                code: 0,
                data: { entities: all.slice(offset, offset + limit), total: all.length },
            } as any;
        });
        const tags = await listV2CardTags("Active");
        expect(tags).toHaveLength(250);
        expect(tags[249]).toEqual({ id: "tag-249", name: "标签249" });
        expect(offsets).toEqual([0, 200]);
    });

    it("内核不返回 total 时，以不足整页作为终止条件（不无限翻页）", async () => {
        const all = Array.from({ length: 205 }, (_, i) => ({ entityID: `t-${i}`, payload: { name: `n${i}` } }));
        const offsets: number[] = [];
        vi.spyOn(siyuanMod, "fetchSyncPost").mockImplementation(async (_url: string, payload?: any) => {
            const offset = Number(payload?.options?.offset ?? 0);
            const limit = Number(payload?.options?.limit ?? 0);
            offsets.push(offset);
            return { code: 0, data: { entities: all.slice(offset, offset + limit) } } as any;
        });
        const tags = await listV2CardTags("Active");
        expect(tags).toHaveLength(205);
        expect(offsets).toEqual([0, 200]);
    });
});
