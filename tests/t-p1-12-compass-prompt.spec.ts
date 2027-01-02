/**
 * T-P1-12：顶栏图标自动提示收拢到小驴罗盘。
 * 闪卡只注册 launchpad 入口，不新增第二张自定义提示卡；
 * 共享 lv-kit（lv-notice-kit + lv-kit-compass 分包）已在活跃项 ≥3 时弹欢迎卡、
 * 顶栏活跃项 ≥2 时触发收敛引导卡，天然覆盖 ≥4 图标场景。
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const read = (rel: string) => readFileSync(resolve(root, rel), "utf8").replace(/\r\n/g, "\n");

describe("T-P1-12 罗盘自动提示契约", () => {
    it("闪卡注册 launchpad 入口，共享 lv-kit 自动弹欢迎卡与顶栏收敛引导", () => {
        const ecosystem = read("src/bootstrap/ecosystem-setup.ts");
        expect(ecosystem).toMatch(/lvLaunchpad\.register\(\{[\s\S]*?id:\s*"siyuan-lv-cards"/);

        const kit = read("src/libs/lv-notice-kit.ts");
        expect(kit).toMatch(/register\(item: LvLaunchpadItem\)[\s\S]*?maybeShowOnboardingCard\(\)[\s\S]*?scheduleTopBarConvergence\(/);
        expect(kit).toMatch(/function maybeShowOnboardingCard\(\): void \{[\s\S]*?loadLvKitChunk\(CK_CMP\)\.then\(\(c\) => c\.maybeShowOnboardingCard\?\.\(\)\)/);
        expect(kit).toMatch(/activeItems\.length >= 2[\s\S]{0,220}maybeShowDesktopConvergenceOnboarding\(activeItems\.length\)/);
    });

    it("罗盘分包导出欢迎/收敛提示入口，并按 ≥3 项阈值触发欢迎卡", () => {
        const compass = read("public/lv-kit-compass.js");
        expect(compass).toMatch(/maybeShowOnboardingCard:La/);
        expect(compass).toMatch(/maybeShowDesktopConvergenceOnboarding:Ta/);
        expect(compass).toMatch(/e\.length<3\|\|/);
    });
});
