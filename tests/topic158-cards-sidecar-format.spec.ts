import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(__dirname, "..");
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");

describe("topic#158 WP4 · package.zip.sha256 空格格式统一", () => {
    it("仓内 sidecar 为 <hex>  package.zip 两空格 + LF，与 Release 实际资产或当前版本本地构建记录散列一致", () => {
        const raw = read("package.zip.sha256");
        const sidecar = raw.match(/^([0-9a-f]{64})  package\.zip\n$/);
        expect(sidecar).not.toBeNull();
        expect(raw).not.toContain("*package.zip");
        const status = read("docs/CURRENT-STATUS.md");
        const release = status.match(/^- Release 实际构建[^\n]*?`package\.zip`[^\n]*?SHA-256 `([0-9a-f]{64})`/m);
        expect(release).not.toBeNull();
        const version = String(JSON.parse(read("package.json")).version).replace(/\./g, "\\.");
        const local = status.match(new RegExp("^- 本地构建[^\\n]*?v" + version + "[^\\n]*?`package\\.zip`[^\\n]*?SHA-256 `([0-9a-f]{64})`", "m"));
        const allowed = [release![1], local?.[1]].filter(Boolean);
        expect(allowed).toContain(sidecar![1]);
    });

    it("本地确定性打包生成器与 CI Release 同用两空格格式", () => {
        const vite = read("vite.config.ts");
        expect(vite).toContain('`${digest}  ${options.outFileName}\\n`');
        expect(vite).not.toContain('`${digest} *${options.outFileName}\\n`');
        const workflow = read(".github/workflows/release.yml");
        expect(workflow).toContain("sha256sum package.zip > package.zip.sha256");
    });

    it("当前状态文档记录 sidecar 格式口径，历史本地格式仍标注为旧输出", () => {
        const status = read("docs/CURRENT-STATUS.md");
        expect(status).toContain("`package.zip.sha256` 与 `vite.config.ts` 本地生成统一为 `<hex>  package.zip`");
        expect(status).toContain("下列历史本地构建行中的 `<hex> *package.zip` 为旧脚本当时输出");
    });
});
