import { describe, expect, it } from "vitest";
import { MODULE_DEFS, SWITCHABLE_MODULE_IDS } from "@/core/modules";

/**
 * 2026-12-10 走查 P1-1：功能模块开关必须和运行时行为一致。
 * - 有开关点的模块留在可切换列表里；
 * - 没有运行时开关点的能力标成 locked + 默认开启，设置页显示为常开基础能力，
 *   不再出现「关掉也没用」的假开关。
 */
describe("modules 功能模块开关契约（走查 P1-1）", () => {
    it("locked 模块必须默认开启（常开能力不能留成关不掉的假开关）", () => {
        for (const m of MODULE_DEFS) {
            if (m.locked) {
                expect(m.defaultOn, `${m.id} 标了 locked 却默认关闭`).toBe(true);
            }
        }
    });

    it("没有运行时开关点的模块不在可切换列表里", () => {
        for (const id of ["cardTypes", "gamify", "ankiBridge", "ecosystem"]) {
            expect(SWITCHABLE_MODULE_IDS, `${id} 仍可切换但没有生效点`).not.toContain(id);
        }
    });

    it("已接线的模块仍可切换", () => {
        for (const id of ["review", "stats", "manager", "create", "inbox", "exam", "dataHealth"]) {
            expect(SWITCHABLE_MODULE_IDS, `${id} 应保持可切换`).toContain(id);
        }
    });

    it("gateway 作为基础设施模块保持锁定", () => {
        const gateway = MODULE_DEFS.find(m => m.id === "gateway");
        expect(gateway?.locked).toBe(true);
    });
});
