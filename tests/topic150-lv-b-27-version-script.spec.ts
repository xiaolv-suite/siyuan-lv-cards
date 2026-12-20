/**
 * topic#150 LV-B-27：版本脚本按家族日期式 CalVer 处理三段/四段版本并保证递增合法。
 */
import { describe, expect, it } from "vitest";
// @ts-expect-error JS script without type declarations
import { formatVersion, incrementVersion, isValidVersion, parseVersion } from "../scripts/update_version.js";

describe("topic#150 LV-B-27 · 日期式 CalVer 版本脚本", () => {
    it("正确解析三段与四段版本，不截断第四段", () => {
        expect(parseVersion("2026.12.29")).toEqual({ year: 2026, month: 12, patch: 29, revision: undefined });
        expect(parseVersion("2026.12.29.1")).toEqual({ year: 2026, month: 12, patch: 29, revision: 1 });
        expect(formatVersion(parseVersion("2026.12.29.1"))).toBe("2026.12.29.1");
        expect(formatVersion(parseVersion("2026.12.29"))).toBe("2026.12.29");
    });

    it("patch：三段递增第三段，四段递增第四段（2026.12.29.1 → 2026.12.29.2）", () => {
        expect(incrementVersion("2026.12.29", "patch")).toBe("2026.12.30");
        expect(incrementVersion("2026.12.29.1", "patch")).toBe("2026.12.29.2");
        expect(incrementVersion("2026.12.31", "patch")).toBe("2026.12.32");
    });

    it("minor/major：12 月滚动到下一年 1 月，绝不产出 2026.13.0", () => {
        expect(incrementVersion("2026.12.29", "minor")).toBe("2027.1.0");
        expect(incrementVersion("2026.11.5", "minor")).toBe("2026.12.0");
        expect(incrementVersion("2026.12.29.1", "minor")).toBe("2027.1.0");
        expect(incrementVersion("2026.12.29", "major")).toBe("2027.1.0");
        expect(incrementVersion("2026.12.29.1", "major")).toBe("2027.1.0");
    });

    it("非法版本（月份 13/0、前导零月份、缺段、非数字）解析抛错且手动校验拒绝", () => {
        for (const bad of ["2026.13.0", "2026.0.1", "2026.01.1", "2026.12", "1.2.3", "2026.12.29.x", "2026.12.29.1.2", ""]) {
            expect(() => parseVersion(bad)).toThrow();
            expect(isValidVersion(bad)).toBe(false);
        }
        for (const ok of ["2026.12.29", "2026.12.29.1", "2027.1.0", "2026.11.1"]) {
            expect(isValidVersion(ok)).toBe(true);
        }
    });
});
