/**
 * topic#150 LV-A-03：内核块 DOM 统一走惰性 <template>，不再用游离 div.innerHTML 解析。
 */
import { afterEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { extractPlainTextFromHtml, parseInertHtmlFragment } from "../src/core/inert-html";

const read = (rel: string) => readFileSync(resolve(import.meta.dirname, "..", rel), "utf8").replace(/\r\n/g, "\n");

describe("topic#150 LV-A-03 · 惰性 template 解析内核块 DOM", () => {
    afterEach(() => {
        delete (globalThis as any).__lvXssProbe;
    });

    it("解析含 img onerror / script 的块 HTML 不执行任何脚本或事件处理器，文本提取忽略 script/style", () => {
        const html = `<div class="p"><img src="x" onerror="globalThis.__lvXssProbe='img'"><script>globalThis.__lvXssProbe='script'</script><b>标题</b><p>正文</p><style>.x{color:red}</style></div>`;
        const frag = parseInertHtmlFragment(html);
        expect(frag).toBeInstanceOf(DocumentFragment);
        expect((globalThis as any).__lvXssProbe).toBeUndefined();
        expect(frag.querySelector("b")?.textContent).toBe("标题");
        // 惰性解析不会触发图片加载/错误回调
        expect((globalThis as any).__lvXssProbe).toBeUndefined();
        expect(extractPlainTextFromHtml(html)).toBe("标题正文");
    });

    it("pairing-game 与 inbox-page 均改用统一惰性替身，无游离 div.innerHTML 接收 getBlockDOM 原始 html", () => {
        const pairing = read("src/ui/pairing-game.svelte");
        expect(pairing).not.toMatch(/holder\.innerHTML\s*=\s*html/);
        expect(pairing).not.toMatch(/document\.createElement\("div"\)/);
        expect(pairing.match(/parseInertHtmlFragment\(html\)/g)?.length).toBe(2);
        expect(pairing).toContain('from "@/core/inert-html"');

        const inbox = read("src/ui/inbox-page.svelte");
        expect(inbox).not.toMatch(/div\.innerHTML\s*=\s*html/);
        expect(inbox).toContain("extractPlainTextFromHtml(html");
        expect(inbox).toContain('from "@/core/inert-html"');
    });
});
