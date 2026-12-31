import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { peekSharedSlot } from "../src/libs/core/lv-shared-slots";
import {
    CARDS_AI_ROUTER_SHARED_SLOT,
    CARDS_BRIDGE_SHARED_SLOT,
    CARDS_NOTICE_KIT_SHARED_SLOT,
} from "../src/libs/notice-kit-shared-slot";
import "../src/libs/notice-kit-shell-share";

const ROOT = join(import.meta.dirname, "..");

describe("W5-B2 路径 C 三轮：cards 主包↔libs 共享 lv-ai-router / ecosystem-bridge-kit / lv-secret-host", () => {
    it("槽名遵循 plugin.<repo>.<lib> 命名空间并写入 canonical sharedSlots（无 window 字符串全局键）", () => {
        expect(CARDS_NOTICE_KIT_SHARED_SLOT).toBe("plugin.siyuan-lv-cards.notice-kit");
        expect(CARDS_AI_ROUTER_SHARED_SLOT).toBe("plugin.siyuan-lv-cards.lv-ai-router");
        expect(CARDS_BRIDGE_SHARED_SLOT).toBe("plugin.siyuan-lv-cards.ecosystem-bridge-kit");
        const config = readFileSync(join(ROOT, "vite.config.ts"), "utf8");
        const shareSrc = readFileSync(join(ROOT, "src/libs/notice-kit-shell-share.ts"), "utf8");
        for (const slot of [CARDS_AI_ROUTER_SHARED_SLOT, CARDS_BRIDGE_SHARED_SLOT]) {
            expect(config).toContain(`slot: "${slot}"`);
        }
        expect(shareSrc).toContain("CARDS_AI_ROUTER_SHARED_SLOT");
        expect(shareSrc).toContain("CARDS_BRIDGE_SHARED_SLOT");
        const slotFile = readFileSync(join(ROOT, "src/libs/notice-kit-shared-slot.ts"), "utf8");
        for (const slot of [CARDS_AI_ROUTER_SHARED_SLOT, CARDS_BRIDGE_SHARED_SLOT, CARDS_NOTICE_KIT_SHARED_SLOT]) {
            expect(slotFile).toContain(`"${slot}"`);
        }
        expect(config).toContain("cardsShellSharedLibsForLibs");
        expect(shareSrc).not.toMatch(/__LV_[A-Z0-9_]+__/);
        expect(shareSrc).not.toMatch(/window\[["']__lv/);
    });

    it("主包写入后 router/bridge 槽位可读到完整接口（非空壳）", () => {
        const router = peekSharedSlot<Record<string, unknown>>(globalThis as any, CARDS_AI_ROUTER_SHARED_SLOT);
        expect(router).toBeTruthy();
        for (const name of ["LV_AI_ROUTER_STORAGE_KEY", "describeAiRoute", "getSharedAiRouter", "loadAiRouterConfig", "resolveSiyuanAiConfig"]) {
            expect((router as any)[name], name).not.toBeUndefined();
        }
        const bridge = peekSharedSlot<Record<string, unknown>>(globalThis as any, CARDS_BRIDGE_SHARED_SLOT);
        expect(bridge).toBeTruthy();
        for (const name of [
            "createBridgeCallerProofSession",
            "findMatchingCheckinItemId",
            "getBridgeSafely",
            "getCommonSnippetsSafely",
            "logCheckinEventOutcome",
            "openExamModuleSafely",
        ]) {
            expect((bridge as any)[name], name).not.toBeUndefined();
        }
    });

    it("构建产物：libs.js 不再内联 router/bridge/secret-host，主包 index.js 保留唯一份，libs 含三槽代理名", () => {
        const dist = join(ROOT, "dist");
        if (!existsSync(join(dist, "chunks/libs.js"))) return;
        const indexJs = readFileSync(join(dist, "index.js"), "utf8");
        const libsJs = readFileSync(join(dist, "chunks/libs.js"), "utf8");
        for (const slot of [CARDS_NOTICE_KIT_SHARED_SLOT, CARDS_AI_ROUTER_SHARED_SLOT, CARDS_BRIDGE_SHARED_SLOT]) {
            expect(indexJs).toContain(slot);
            expect(libsJs).toContain(slot);
        }
        for (const marker of ["lv-ai-router/protocol-v2", "lv_ecosystem_bridge_policy_v1", "lv-secret-host/v1"]) {
            expect(indexJs, `index.js should keep ${marker}`).toContain(marker);
            expect(libsJs, `libs.js must not inline ${marker}`).not.toContain(marker);
        }
    });
});
