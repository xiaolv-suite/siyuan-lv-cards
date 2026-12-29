import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(__dirname, "..");
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const readCommitted = (rel: string): string | null => {
    try {
        return execFileSync("git", ["show", "HEAD:" + rel], {cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"]});
    } catch {
        return null;
    }
};
const TWOSPACE = /^([0-9a-f]{64})  package\.zip\n$/;

describe("topic#158 WP4 · package.zip.sha256 空格格式统一", () => {
    it("仓内 sidecar 为 <hex>  package.zip 两空格 + LF，与当前版本 Release 实际构建或本地构建记录散列一致", () => {
        // CI release.yml 在 Check tests 之前执行 pnpm build（重写工作区 sidecar），故以已提交的 HEAD 侧车为准校验散列一致性；
        // 工作区侧车（可能为本次构建新写入）也必须是同一两空格 + LF 格式。
        const workRaw = read("package.zip.sha256");
        expect(workRaw).not.toContain("*package.zip");
        expect(workRaw).toMatch(TWOSPACE);
        const raw = readCommitted("package.zip.sha256") ?? workRaw;
        const sidecar = raw.match(TWOSPACE);
        expect(sidecar).not.toBeNull();
        expect(raw).not.toContain("*package.zip");
        const status = read("docs/CURRENT-STATUS.md");
        const version = String(JSON.parse(read("package.json")).version).replace(/\./g, "\\.");
        const release = status.match(new RegExp("^- Release 实际构建[^\\n]*?v" + version + "[^\\n]*?`package\\.zip`[^\\n]*?SHA-256 `([0-9a-f]{64})`", "m"));
        const latestPublishedRelease = status.match(/^- Release 实际构建[^\n]*?`package\.zip`[^\n]*?SHA-256 `([0-9a-f]{64})`/m);
        const local = status.match(new RegExp("^- 本地构建[^\\n]*?v" + version + "[^\\n]*?`package\\.zip`[^\\n]*?SHA-256 `([0-9a-f]{64})`", "m"));
        // 已回写当前版本 Release 实际行时必须等于当前版本 Release 实际散列；
        // 尚未发布/回写（升版准备态）时，允许 tracked sidecar 保持上一版官方 Linux Release 散列（发版后由 Linux Release 回写）或匹配当前版本本地构建行。
        if (release) {
            expect(sidecar![1]).toBe(release[1]);
        } else {
            expect(local).not.toBeNull();
            const allowed = [latestPublishedRelease?.[1], local![1]].filter((v): v is string => Boolean(v));
            expect(allowed).toContain(sidecar![1]);
        }
    });

    it("本地确定性打包生成器与 CI Release 同用两空格格式", () => {
        const vite = read("vite.config.ts");
        expect(vite).toContain('`${digest}  ${options.outFileName}\\n`');
        expect(vite).not.toContain('`${digest} *${options.outFileName}\\n`');
        const workflow = read(".github/workflows/release.yml");
        expect(workflow).toContain("xiaolv-suite/.github/.github/workflows/reusable-plugin-release.yml@main");
        // 模板默认 checksum-mode 为 sidecar（即 sha256sum package.zip > package.zip.sha256 两空格格式）；
        // 此处显式锁定不得漂移为 bare-hex、sha256sums 或 skip，并防止 caller 重复声明顶层 concurrency 死锁。
        expect(workflow).toMatch(/^\s*checksum-mode:\s*sidecar\s*$/m);
        expect(workflow).not.toMatch(/^\s*checksum-mode:\s*(?:bare-hex|sha256sums|skip)\s*$/m);
        expect(workflow).not.toMatch(/^concurrency:/m);
    });

    it("当前状态文档记录 sidecar 格式口径，历史本地格式仍标注为旧输出", () => {
        const status = read("docs/CURRENT-STATUS.md");
        expect(status).toContain("`package.zip.sha256` 与 `vite.config.ts` 本地生成统一为 `<hex>  package.zip`");
        expect(status).toContain("下列历史本地构建行中的 `<hex> *package.zip` 为旧脚本当时输出");
    });
});
