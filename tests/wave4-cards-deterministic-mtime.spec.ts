import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

const ROOT = path.resolve(__dirname, "..");
const viteSource = fs.readFileSync(path.join(ROOT, "vite.config.ts"), "utf8");

function loadResolver() {
    const match = viteSource.match(/function resolveReleaseZipMtime\(\): Date \{[\s\S]*?\n\}/);
    if (!match) throw new Error("resolveReleaseZipMtime not found");
    const js = match[0].replace(/\): Date \{/, ") {").replace(/: Date(\s|;)/g, "$1");
    const context: any = {
        Date,
        process: { env: {} as Record<string, string | undefined> },
        pluginManifest: { version: "2026.12.61" },
    };
    vm.createContext(context);
    const resolver = vm.runInContext(`${js}\nresolveReleaseZipMtime`, context);
    return { resolver, context };
}

describe("Wave 4 cards deterministic zip mtime & build fingerprint", () => {
    it("locks CalVer monotonic formula for 31/32/60/61/100+ and short months", () => {
        const { resolver, context } = loadResolver();
        const at = (version: string) => {
            context.pluginManifest.version = version;
            context.process.env.SOURCE_DATE_EPOCH = undefined;
            return resolver().toISOString();
        };
        expect(at("2026.12.31")).toBe("2026-12-31T12:00:00.000Z");
        expect(at("2026.12.32")).toBe("2026-12-31T12:00:02.000Z");
        expect(at("2026.12.60")).toBe("2026-12-31T12:00:58.000Z");
        expect(at("2026.12.61")).toBe("2026-12-31T12:01:00.000Z");
        expect(at("2026.12.100")).toBe("2026-12-31T12:02:18.000Z");
        expect(at("2026.11.61")).toBe("2026-11-30T12:01:02.000Z");
        expect(at("2026.2.100")).toBe("2026-02-28T12:02:24.000Z");
        expect(at("2027.1.1")).toBe("2027-01-01T12:00:00.000Z");
        context.pluginManifest.version = "2026.12.61";
        context.process.env.SOURCE_DATE_EPOCH = "1700000000";
        expect(resolver().toISOString()).toBe("2023-11-14T22:13:20.000Z");
    });

    it("removes wall-clock Date.now and static 2026-01-01 from zip/fingerprint path", () => {
        expect(viteSource).not.toContain("${Date.now()}");
        expect(viteSource).not.toMatch(/new Date\("2026-01-01T00:00:00\.000Z"\)/);
        expect(viteSource).toContain("const RELEASE_ZIP_MTIME = resolveReleaseZipMtime();");
        expect(viteSource).toContain("const FIXED_DATE = RELEASE_ZIP_MTIME;");
        expect(viteSource).toContain("const buildFingerprint = `${pluginManifest.version}-${Math.floor(RELEASE_ZIP_MTIME.getTime() / 1000).toString(36)}`;");
        expect(viteSource).toContain("const extraSeconds = (patch - lastDay) * 2;");
        expect(viteSource).toMatch(/\\d\{1,3\}/);
    });

    it("produces identical fingerprint across repeated/independent deterministic builds", () => {
        const { resolver, context } = loadResolver();
        context.pluginManifest.version = "2026.12.61";
        const a = resolver();
        const b = resolver();
        expect(a.getTime()).toBe(b.getTime());
        const fingerprint = (date: Date) => `2026.12.61-${Math.floor(date.getTime() / 1000).toString(36)}`;
        expect(fingerprint(a)).toBe(fingerprint(b));
        expect(fingerprint(a)).toMatch(/^2026\.12\.61-[0-9a-z]+$/);
    });

    it("preserves topic#158 two-space sidecar output format", () => {
        expect(viteSource).toContain('`${digest}  ${options.outFileName}\\n`');
        expect(viteSource).not.toContain('`${digest} *${options.outFileName}\\n`');
    });
});
