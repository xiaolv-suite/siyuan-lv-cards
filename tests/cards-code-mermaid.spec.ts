import { afterEach, describe, expect, it, vi } from "vitest";
import { sanitizeReviewCardDomHtml } from "../src/core/card-face";
import { extractAnswerFromDomHtml } from "../src/core/choice-options";
import { renderMermaidIn } from "../src/libs/mermaid-render";

describe("卡面代码块：保留换行/缩进并去掉折叠态", () => {
    it("NodeCodeBlock 经卡面消毒后保留代码子树 spellcheck、移除 fold 与行高限制", () => {
        const html = [
            '<div data-type="NodeCodeBlock" class="code-block" fold="1" style="max-height: 1.7em">',
            '  <div class="protyle-action"><span class="protyle-action__language">YAML</span></div>',
            '  <div class="hljs"><div></div><div contenteditable="true" spellcheck="false">task:\n  id: "fix-auth-bypass"</div></div>',
            '  <div class="protyle-attr">\u200b</div>',
            "</div>",
        ].join("");

        const out = sanitizeReviewCardDomHtml(html);

        expect(out).toContain('data-subtype="yaml"');
        expect(out).not.toContain("fold=");
        expect(out).not.toContain("max-height");
        expect(out).not.toContain("contenteditable");
        expect(out).toContain('spellcheck="false"');
        // 换行与两格缩进必须原样保留，不能再被压成一行
        expect(out).toContain("task:\n  id:");
    });

    it("非代码节点的 spellcheck 仍被剥离（负向：不把编辑器属性带进卡面）", () => {
        const out = sanitizeReviewCardDomHtml('<p contenteditable="true" spellcheck="true">正文</p>');
        expect(out).not.toContain("spellcheck");
        expect(out).not.toContain("contenteditable");
    });
});

describe("卡面 mermaid：懒渲染与源码兜底", () => {
    afterEach(() => {
        delete (window as any).mermaid;
        document.body.innerHTML = "";
    });

    it("宿主 mermaid 可用时渲染 svg，并隐藏源码", async () => {
        const render = vi.fn(async () => ({ svg: '<svg data-lv-test="mermaid"></svg>' }));
        (window as any).mermaid = { initialize: vi.fn(), render };
        const host = document.createElement("div");
        host.innerHTML = '<div data-type="NodeCodeBlock" data-subtype="mermaid"><div class="hljs"><div></div><div>graph TD\n  A--&gt;B</div></div></div>';
        document.body.appendChild(host);

        await expect(renderMermaidIn(host)).resolves.toBe(1);

        const block = host.querySelector('[data-subtype="mermaid"]')!;
        expect(block.classList.contains("lv-mermaid-ready")).toBe(true);
        expect(block.querySelector(".lv-mermaid-rendered svg")).toBeTruthy();
        expect(render).toHaveBeenCalledWith(expect.stringContaining("lv-mermaid-"), "graph TD\n  A-->B");
    });

    it("渲染失败时回退 pre 源码并提示，不抛错", async () => {
        (window as any).mermaid = {
            initialize: vi.fn(),
            render: vi.fn(async () => { throw new Error("parse error"); }),
        };
        const host = document.createElement("div");
        host.innerHTML = '<div data-type="NodeCodeBlock" data-subtype="mermaid"><div class="hljs"><div></div><div>graph TD\n  X--&gt;Y</div></div></div>';
        document.body.appendChild(host);

        await expect(renderMermaidIn(host)).resolves.toBe(0);

        const fallback = host.querySelector(".lv-mermaid-fallback") as HTMLElement;
        expect(fallback).toBeTruthy();
        expect(fallback.textContent).toContain("graph TD");
        expect(host.querySelector('[data-subtype="mermaid"]')!.classList.contains("lv-mermaid-failed")).toBe(true);
        expect(host.querySelector(".lv-mermaid-fallback-hint")?.textContent).toContain("定位原块");
    });
});

describe("抽题不把 mermaid 边标签当答案/选项", () => {
    it("纯文本答案保留，mermaid 源码整棵剔除", () => {
        const html = [
            '<div class="p">财务共享中心的职责边界</div>',
            '<div data-type="NodeCodeBlock" class="code-block">',
            '  <div class="protyle-action"><span class="protyle-action__language">mermaid</span></div>',
            '  <div class="hljs"><div></div>',
            "  <div>flowchart TD\n  A--&gt;|Reference&lt;br&gt;财务手册.md| B\n  C--&gt;|匹配| E</div>",
            "  </div></div>",
        ].join("");
        const answer = extractAnswerFromDomHtml(html);
        expect(answer).toBe("财务共享中心的职责边界");
        expect(answer).not.toContain("Reference");
        expect(answer).not.toContain("匹配");
    });
});
