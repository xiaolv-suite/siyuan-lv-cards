import { describe, it, expect, vi } from "vitest";
import { createMaintenanceService, MaintenanceService } from "../src/core/maintenance-service";
import { emptyContentVersions } from "../src/core/content-versions";
import { emptySourceHealth } from "../src/core/source-health-store";

describe("S5: 维护债务与修复领域服务解耦 (MaintenanceService)", () => {
    it("正确管理控制器懒加载与单例缓存", async () => {
        let controllerCreated = 0;
        const mockController = {
            preview: vi.fn(async () => ({ previewID: "prev-1", diffs: [] })),
            apply: vi.fn(async () => ({ blockIDs: ["b-1"] })),
            rollback: vi.fn(async () => ({ blockIDs: ["b-1"], previewID: "prev-1" })),
        };

        const service = createMaintenanceService({
            getRepairJournal: () => ({ schema: 1, entries: [] }),
            setRepairJournal: () => {},
            saveJournal: async () => {},
            getContentVersions: () => emptyContentVersions(),
            setContentVersions: () => {},
            saveContentVersions: async () => {},
            getSourceHealth: () => emptySourceHealth(),
            hasValidOcclusionCard: async () => false,
            loadHubServices: async () => {
                controllerCreated++;
                return {
                    createMaintenanceRepairController: () => mockController as any,
                };
            },
            getI18n: () => ({ editor: {} }),
        });

        const c1 = await service.getController();
        const c2 = await service.getController();
        expect(c1).toBe(c2);
        expect(controllerCreated).toBe(1);

        const previewRes = await service.preview([]);
        expect(previewRes.previewID).toBe("prev-1");
        expect(mockController.preview).toHaveBeenCalledTimes(1);

        const applyRes = await service.apply("prev-1");
        expect(applyRes.blockIDs).toEqual(["b-1"]);
        expect(mockController.apply).toHaveBeenCalledWith("prev-1");

        const rollbackRes = await service.rollback();
        expect(rollbackRes.previewID).toBe("prev-1");
        expect(mockController.rollback).toHaveBeenCalledTimes(1);
    });

    it("acceptContentVersion 推进块内容版本快照", async () => {
        let versions = emptyContentVersions();
        let saved = false;

        const service = createMaintenanceService({
            getRepairJournal: () => ({ schema: 1, entries: [] }),
            setRepairJournal: () => {},
            saveJournal: async () => {},
            getContentVersions: () => versions,
            setContentVersions: (val) => { versions = val; },
            saveContentVersions: async () => { saved = true; },
            getSourceHealth: () => emptySourceHealth(),
            hasValidOcclusionCard: async () => false,
            loadHubServices: async () => ({ createMaintenanceRepairController: () => ({}) as any }),
            getI18n: () => ({ editor: {} }),
        });

        await service.acceptContentVersion("block-1", 123456);
        expect(saved).toBe(true);
    });
});
