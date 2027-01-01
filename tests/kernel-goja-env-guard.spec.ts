import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(__dirname, "..");
const KERNEL_ENTRY = path.join(ROOT, "src/kernel/lv-cards-capability.ts");
const KERNEL_DIST = path.join(ROOT, "dist/kernel.js");

// 思源 3.9+ 内核插件跑在 goja 沙箱里：没有 setTimeout/clearTimeout/AbortController 等宿主定时器/Web API，
// 没有 DOM（document/window/localStorage…），也没有 Node 的 require/process。
// lv-cards 的 kernel.js 必须零依赖这些宿主能力：请求超时由宿主调用方（MCP/agent 调用超时）兜底，
// app 侧的 fetch 超时（lv-http / CARDS_SECRET_FETCH_TIMEOUT_MS 等）不受影响。
function stripComments(code: string): string {
    return code.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:\\])\/\/[^\n]*/g, "$1");
}

const FORBIDDEN_SOURCE: Array<[string, RegExp]> = [
    ["setTimeout", /\bsetTimeout\b/],
    ["clearTimeout", /\bclearTimeout\b/],
    ["setInterval", /\bsetInterval\b/],
    ["AbortController", /\bAbortController\b/],
];

const FORBIDDEN_DIST: Array<[string, RegExp]> = [
    ["setTimeout", /\bsetTimeout\b/],
    ["clearTimeout", /\bclearTimeout\b/],
    ["setInterval", /\bsetInterval\b/],
    ["setImmediate", /\bsetImmediate\b/],
    ["requestAnimationFrame", /\brequestAnimationFrame\b/],
    ["AbortController", /\bAbortController\b/],
    ["AbortSignal", /\bAbortSignal\b/],
    ["DOM document.*", /(?<![\w$.])document\s*[.[(]/],
    ["DOM window.*", /(?<![\w$.])window\s*[.[(]/],
    ["localStorage", /\blocalStorage\b/],
    ["navigator", /\bnavigator\b/],
    ["global fetch()", /(?<![.\w$])fetch\s*\(/],
    ["require()", /\brequire\s*\(/],
    ["process.*", /\bprocess\s*\./],
];

describe("kernel goja 环境守卫：零 setTimeout / 零 AbortController / 零 DOM / 零 require", () => {
    it("lv-cards-capability 源码不自设 kernel 超时（无 setTimeout/clearTimeout/setInterval/AbortController）", () => {
        const source = stripComments(fs.readFileSync(KERNEL_ENTRY, "utf8"));
        for (const [name, re] of FORBIDDEN_SOURCE) {
            expect(re.test(source), `${KERNEL_ENTRY} 不应出现 ${name}（goja 无宿主定时器）`).toBe(false);
        }
    });

    it("构建产物 dist/kernel.js 不含 setTimeout/DOM/require（CI 先 build 再 test）", () => {
        if (!fs.existsSync(KERNEL_DIST)) return;
        const bundle = stripComments(fs.readFileSync(KERNEL_DIST, "utf8"));
        for (const [name, re] of FORBIDDEN_DIST) {
            const hit = bundle.match(re);
            expect(hit, `dist/kernel.js 不应出现 ${name}：${hit?.[0] ?? ""}`).toBeNull();
        }
    });
});
