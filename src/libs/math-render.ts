/**
 * 复习/预览卡面数学公式渲染（R57）。
 *
 * 背景：内核 getBlockDOM 对 $...$ / $$...$$ 返回空壳
 * `<span data-type="inline-math|math" data-content="…" class="render-node">`，
 * 旧宿主 `window.siyuan.initKaTeX` 在 3.8.x 网页端并不存在，卡面公式渲染为空白。
 * 思源本体自带独立 KaTeX 资产（/stage/protyle/js/katex/），此处按需加载并渲染，
 * 零插件包体成本；宿主资产缺失时静默降级（保留空壳，不影响其余卡面）。
 */

const KATEX_JS_PATH = "/stage/protyle/js/katex/katex.min.js";
const KATEX_CSS_PATH = "/stage/protyle/js/katex/katex.min.css";
const MATH_NODE_SELECTOR = `.render-node[data-type="inline-math"], .render-node[data-type="math"], span[data-type="inline-math"], div[data-type="NodeMathBlock"] .render-node`;

/** 卡面 HTML 是否携带数学节点（含内核空壳令牌与已渲染 KaTeX 产物） */
export function mathTokensPresent(html: string): boolean {
    if (!html) return false;
    return /class="katex"|class="MathJax"|language-math|data-type="inline-math"|data-type="math"|data-subtype="math"/i.test(html);
}

export interface MathTextSegment {
    type: "text" | "math";
    value: string;
    display: boolean;
}

function escapeHtml(text: string): string {
    return String(text ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}

/**
 * 把纯文本拆成「普通文本 / $...$ 行内公式 / $$...$$ 块级公式」片段。
 * 仅用于插件自己的预览面（如快速制卡公式模板），不解析完整 Markdown；
 * `\$` 视为字面美元符，避免把金额误判成公式。
 */
export function splitMathText(text: string): MathTextSegment[] {
    const src = String(text ?? "");
    if (!src) return [];
    const out: MathTextSegment[] = [];
    const re = /\\\$|\$\$([^$]+?)\$\$|\$([^$\n]+?)\$/g;
    let last = 0;
    for (const match of src.matchAll(re)) {
        const index = match.index ?? 0;
        if (index > last) out.push({ type: "text", value: src.slice(last, index), display: false });
        if (match[0] === "\\$") {
            out.push({ type: "text", value: "$", display: false });
        } else if (match[1] !== undefined) {
            out.push({ type: "math", value: match[1], display: true });
        } else {
            out.push({ type: "math", value: match[2], display: false });
        }
        last = index + match[0].length;
    }
    if (last < src.length) out.push({ type: "text", value: src.slice(last), display: false });
    return out;
}

/**
 * 把含 $...$ 的纯文本渲染为可安全注入的 HTML：
 * 文本段做 HTML 转义，公式段交给宿主 KaTeX `renderToString`；
 * KaTeX 不可用时原样返回转义文本（预览退化为 TeX 源码，不出现空白）。
 */
export function mathTextToHtml(text: string, katexOverride?: any): string {
    const katex = katexOverride ?? (typeof window !== "undefined" ? (window as any).katex : null);
    if (!katex || typeof katex.renderToString !== "function") return escapeHtml(text).replace(/\n/g, "<br>");
    return splitMathText(text).map(segment => {
        if (segment.type === "text") return escapeHtml(segment.value).replace(/\n/g, "<br>");
        const fallback = escapeHtml(segment.display ? `$$${segment.value}$$` : `$${segment.value}$`);
        try {
            return katex.renderToString(segment.value, { displayMode: segment.display, throwOnError: false, output: "html" });
        } catch {
            return fallback;
        }
    }).join("");
}

let katexPromise: Promise<boolean> | null = null;

function loadStylesheet(href: string, id: string): void {
    if (typeof document === "undefined" || !document.head) return;
    if (document.getElementById(id)) return;
    try {
        const link = document.createElement("link");
        link.id = id;
        link.rel = "stylesheet";
        link.href = href;
        document.head.appendChild(link);
    } catch {
        // 环境不支持加载外部样式表（如 HappyDOM 测试环境）时静默忽略
    }
}

function loadKatexScript(src: string): Promise<boolean> {
    if (typeof document === "undefined" || !document.head) return Promise.resolve(false);
    return new Promise((resolve) => {
        let timer: any = null;
        try {
            const script = document.createElement("script");
            script.src = src;
            timer = setTimeout(() => {
                script.remove();
                resolve(false);
            }, 10000);
            script.onload = () => {
                if (timer) clearTimeout(timer);
                resolve(true);
            };
            script.onerror = () => {
                if (timer) clearTimeout(timer);
                resolve(false);
            };
            document.head.appendChild(script);
        } catch {
            if (timer) clearTimeout(timer);
            resolve(false);
        }
    });
}

/** 幂等加载宿主 KaTeX；返回是否可用（已加载 / 加载成功 / 失败） */
export function ensureKatex(): Promise<boolean> {
    if ((window as any).katex) return Promise.resolve(true);
    // 单元测试（Vitest/HappyDOM）无真实宿主静态服务，直接根据 window.katex 返回而不向 DOM 挂载外链触发拦截
    if (typeof process !== "undefined" && (process.env?.VITEST || process.env?.NODE_ENV === "test")) {
        return Promise.resolve(false);
    }
    if (!katexPromise) {
        loadStylesheet(KATEX_CSS_PATH, "lv-katex-css");
        katexPromise = loadKatexScript(KATEX_JS_PATH).then((ok) => {
            if (!ok || !(window as any).katex) {
                katexPromise = null; // 允许下次重试
                return false;
            }
            return true;
        });
    }
    return katexPromise;
}

/**
 * 渲染容器内全部内核数学空壳节点；返回渲染节点数。
 * 已带 katex 产物的节点跳过；宿主 KaTeX 不可用时返回 0（不抛错）。
 */
export async function renderMathIn(container: HTMLElement | null | undefined): Promise<number> {
    if (!container) return 0;
    const nodes = Array.from(container.querySelectorAll<HTMLElement>(MATH_NODE_SELECTOR))
        .filter((el) => el.dataset.content && !el.querySelector(".katex"));
    if (nodes.length === 0) return 0;
    const ok = await ensureKatex();
    if (!ok) return 0;
    const katex = (window as any).katex;
    if (!katex || typeof katex.render !== "function") return 0;

    let rendered = 0;
    for (const el of nodes) {
        const source = el.dataset.content ?? "";
        const displayMode = el.dataset.type === "math";
        try {
            el.textContent = "";
            katex.render(source, el, { displayMode, throwOnError: false, output: "html" });
            rendered += 1;
        } catch {
            // 单节点失败不影响其余公式
        }
    }
    return rendered;
}
