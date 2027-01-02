/**
 * 复习/预览卡面 mermaid 渲染。
 *
 * 背景：内核 getBlockDOM 只返回代码块 DOM（源码/空壳），不会带思源前端渲染出的
 * `.render-node[data-subtype="mermaid"] > svg`；卡面不能挂载宿主编辑器实例，因此需要
 * 按需加载宿主同款 mermaid 资产（/stage/protyle/js/mermaid/mermaid.min.js），零插件包体成本。
 * 宿主资产不可用或语法错误时回退为 `<pre>` 源码，并提示用户可「定位原块」查看。
 */

const MERMAID_JS_PATH = "/stage/protyle/js/mermaid/mermaid.min.js";
const MERMAID_SELECTOR = '[data-subtype="mermaid"], .render-node[data-subtype="mermaid"]';

/** 卡面 HTML 是否携带 mermaid 代码块/渲染壳 */
export function mermaidTokensPresent(html: string): boolean {
    if (!html) return false;
    return /data-subtype=["']?mermaid|language-mermaid|class="[^"]*render-node[^"]*"[^>]*mermaid/i.test(html);
}

/** 从 mermaid 代码块 DOM 提取源码（兼容内核 contenteditable 子节点、data-content 与 pre） */
export function extractMermaidSource(el: HTMLElement): string {
    const attr = el.getAttribute("data-content")
        || el.querySelector("[data-content]")?.getAttribute("data-content")
        || "";
    if (attr.trim()) return attr.replace(/^\n+|\n+$/g, "");
    const code = el.querySelector<HTMLElement>(".hljs > div:nth-child(2)")
        || el.querySelector<HTMLElement>(".hljs")
        || el.querySelector<HTMLElement>("pre");
    const raw = (code?.textContent ?? el.textContent ?? "").replace(/\u00a0/g, " ");
    return raw.replace(/^\n+|\n+$/g, "");
}

let mermaidPromise: Promise<boolean> | null = null;

/**
 * 解析 mermaid SVG 的自然宽度（px）：优先 viewBox 宽度，其次显式 width 属性。
 * 用于把宽图按自然宽度装进独立横滑画布（窄屏不压缩到看不清，也不撑宽整页）。
 */
export function parseMermaidNaturalWidth(svgMarkup: string): number {
    const markup = String(svgMarkup ?? "");
    if (!markup) return 0;
    const vb = /\bviewBox\s*=\s*["']([^"']+)["']/i.exec(markup);
    if (vb) {
        const parts = vb[1].trim().split(/[\s,]+/).map(Number);
        if (parts.length === 4 && Number.isFinite(parts[2]) && parts[2] > 0) {
            return Math.min(6000, Math.max(1, Math.round(parts[2])));
        }
    }
    const w = /\bwidth\s*=\s*["'](\d+(?:\.\d+)?)(?:px)?["']/i.exec(markup);
    if (w) {
        const n = Number(w[1]);
        if (Number.isFinite(n) && n > 0) return Math.min(6000, Math.max(1, Math.round(n)));
    }
    return 0;
}

function loadMermaidScript(src: string): Promise<boolean> {
    if (typeof document === "undefined" || !document.head) return Promise.resolve(false);
    return new Promise((resolve) => {
        let timer: any = null;
        try {
            const script = document.createElement("script");
            script.src = src;
            script.async = true;
            timer = setTimeout(() => {
                script.remove();
                resolve(false);
            }, 15000);
            script.onload = () => {
                if (timer) clearTimeout(timer);
                resolve(Boolean((window as any).mermaid));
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

/** 幂等加载宿主 mermaid；返回是否可用（已加载 / 加载成功 / 失败） */
export function ensureMermaid(): Promise<boolean> {
    if (typeof window === "undefined") return Promise.resolve(false);
    if ((window as any).mermaid) return Promise.resolve(true);
    // 单元测试（Vitest/HappyDOM）无真实宿主静态服务，直接根据 window.mermaid 返回
    if (typeof process !== "undefined" && (process.env?.VITEST || process.env?.NODE_ENV === "test")) {
        return Promise.resolve(false);
    }
    if (!mermaidPromise) {
        mermaidPromise = loadMermaidScript(MERMAID_JS_PATH).then((ok) => {
            if (!ok) {
                mermaidPromise = null; // 允许下次重试
                return false;
            }
            return true;
        });
    }
    return mermaidPromise;
}

let mermaidInitialized = false;
let mermaidSeq = 0;

function ensureMermaidInitialized(mermaid: any): void {
    if (mermaidInitialized) return;
    mermaidInitialized = true;
    try {
        mermaid.initialize?.({ startOnLoad: false, securityLevel: "strict" });
    } catch {
        // 宿主已初始化或版本差异时静默继续
    }
}

function renderFallback(el: HTMLElement, source: string): void {
    if (el.querySelector(".lv-mermaid-fallback")) return;
    el.classList.add("lv-mermaid-failed");
    const hint = document.createElement("p");
    hint.className = "lv-mermaid-fallback-hint";
    hint.textContent = "图形未渲染，可点「定位原块」查看原文";
    const pre = document.createElement("pre");
    pre.className = "lv-mermaid-fallback";
    pre.textContent = source || "（mermaid 源码为空）";
    el.append(hint, pre);
}

/**
 * 渲染容器内全部 mermaid 代码块；返回成功渲染数。
 * 已渲染节点跳过；库不可用/单块失败时回退 `<pre>` 源码，不抛错。
 */
export async function renderMermaidIn(
    container: HTMLElement | null | undefined,
    shouldContinue?: () => boolean,
): Promise<number> {
    if (!container || typeof document === "undefined") return 0;
    const blocks = Array.from(container.querySelectorAll<HTMLElement>(MERMAID_SELECTOR)).filter((el) => {
        if (el.getAttribute("data-lv-mermaid") === "done") return false;
        return !el.querySelector("svg");
    });
    if (blocks.length === 0) return 0;

    const ok = await ensureMermaid();
    const mermaid = (window as any).mermaid;
    if (!ok || !mermaid || typeof mermaid.render !== "function") {
        for (const el of blocks) renderFallback(el, extractMermaidSource(el));
        return 0;
    }

    ensureMermaidInitialized(mermaid);
    let rendered = 0;
    for (const el of blocks) {
        if (shouldContinue && !shouldContinue()) break;
        const source = extractMermaidSource(el);
        if (!source.trim()) continue;
        try {
            const id = `lv-mermaid-${Date.now()}-${++mermaidSeq}`;
            const result = await mermaid.render(id, source);
            if (shouldContinue && !shouldContinue()) break;
            const svg = typeof result === "string" ? result : result?.svg;
            if (!svg) throw new Error("mermaid rendered empty svg");
            el.querySelector(".lv-mermaid-fallback")?.remove();
            el.querySelector(".lv-mermaid-fallback-hint")?.remove();
            const host = document.createElement("div");
            host.className = "lv-mermaid-rendered";
            host.innerHTML = svg;
            // T-P2-11：给渲染出的 SVG 套自然宽度画布，宽图在 .lv-mermaid-rendered 内独立横滑
            const svgEl = host.querySelector("svg");
            const naturalWidth = parseMermaidNaturalWidth(svg);
            if (svgEl && naturalWidth > 0) {
                const canvas = document.createElement("div");
                canvas.className = "lv-mermaid-canvas";
                canvas.style.width = `${naturalWidth}px`;
                canvas.style.maxWidth = "none";
                canvas.appendChild(svgEl);
                host.replaceChildren(canvas);
            }
            el.appendChild(host);
            el.classList.remove("lv-mermaid-failed");
            el.classList.add("lv-mermaid-ready");
            el.setAttribute("data-lv-mermaid", "done");
            rendered += 1;
        } catch {
            renderFallback(el, source);
        }
    }
    return rendered;
}
