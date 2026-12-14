import { beforeEach, describe, expect, it, vi } from "vitest";
import * as siyuanMod from "siyuan";
import { StorageCoordinator } from "../src/core/storage-coordinator";
import { defaultSettings, stripSecretsForStorage } from "../src/core/settings";
import { SETTINGS_DATA } from "../src/bootstrap/storage-keys";
import { createCardFromWrongQuestion } from "../src/bootstrap/ecosystem-setup";
import { createDocWithMd } from "../src/api/siyuan";
import { parseLvCardsPackage, sanitizeLvCardsDeckName, sanitizeLvCardsDocTitle } from "../src/core/lvcards-package";

describe("v4.1 小驴闪卡 P1 安全与幂等回归", () => {
    beforeEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
        vi.stubGlobal("navigator", {
            locks: {
                request: (_name: string, optsOrTask: any, maybeTask?: any) =>
                    typeof maybeTask === "function" ? maybeTask() : optsOrTask(),
            },
        });
    });

    it("Item 1: dumpDataLocked 导出 settings.json 前无论 boundFields 状态一律无条件脱敏明文密钥", async () => {
        // 模拟绑定 setSecrets 失败时磁盘上暂存了明文密钥
        const onDiskSettings = stripSecretsForStorage(
            {
                ...defaultSettings(),
                aiKey: "sk-live-secret-123456",
                aiFallbackKey: "sk-fallback-secret-654321",
                ankiClientKey: "anki-secret-token",
            },
            { boundFields: { aiKey: false, aiFallbackKey: false, ankiClientKey: false } },
        );
        expect(onDiskSettings.aiKey).toBe("sk-live-secret-123456");

        const storeMap = new Map<string, unknown>([
            [SETTINGS_DATA, onDiskSettings],
        ]);
        const coordinator = new StorageCoordinator({
            pluginName: "siyuan-lv-cards",
            loadData: async (k) => storeMap.get(k),
            saveData: async (k, v) => { storeMap.set(k, v); },
            getIsUnloading: () => false,
        });
        coordinator.setTier2Ready(true);

        const dumped = await coordinator.dumpData();
        const exportedSettings = (dumped.stores as Record<string, any>)[SETTINGS_DATA];
        expect(exportedSettings.aiKey).toBe("");
        expect(exportedSettings.aiFallbackKey).toBe("");
        expect(exportedSettings.ankiClientKey).toBe("");
        // topic#110：导出时没有槽位证据（dumpData 不知道 setSecrets 结果）→ 不再把旧 *Configured
        // 声明当成「已绑定」带出；这里三个槽位写入均失败，导出必须是未配置，换机导入才不会假报有 Key。
        expect(exportedSettings.aiKeyConfigured).toBe(false);
        expect(exportedSettings.aiFallbackKeyConfigured).toBe(false);
        expect(exportedSettings.ankiClientKeyConfigured).toBe(false);
        expect(JSON.stringify(dumped)).not.toContain("sk-live-secret-123456");
        expect(JSON.stringify(dumped)).not.toContain("sk-fallback-secret-654321");
        expect(JSON.stringify(dumped)).not.toContain("anki-secret-token");
    });

    it("Item 2: createCardFromWrongQuestion 写链超时不盲重试重复制卡，SQL 查重失败 fail-closed", async () => {
        let appendCalls = 0;
        let sqlFails = true;

        vi.spyOn(siyuanMod, "fetchSyncPost").mockImplementation(async (url: string) => {
            if (url === "/api/riff/getRiffDecks") {
                return { code: 0, data: [{ id: "deck-exam", name: "小驴考试错题回炉" }] } as any;
            }
            if (url === "/api/query/sql") {
                if (sqlFails) return { code: -1, msg: "sql offline" } as any;
                return { code: 0, data: [] } as any;
            }
            if (url === "/api/notebook/lsNotebooks") {
                return { code: 0, data: { notebooks: [{ id: "nb-1", name: "小驴闪卡", closed: false }] } } as any;
            }
            if (url === "/api/filetree/getIDsByHPath") {
                return { code: 0, data: ["20261201120000-quick01"] } as any;
            }
            if (url === "/api/block/appendBlock") {
                appendCalls += 1;
                throw new Error("timeout");
            }
            return { code: 0, data: {} } as any;
        });

        const plugin: any = {
            flashcardV2: null,
            settings: { ...defaultSettings(), targetNotebookId: "nb-1" },
        };

        // 1. SQL 查重失败必须 fail-closed 中止（0 次 appendBlock）
        const failClosedRes = await createCardFromWrongQuestion(plugin, {
            qid: "qid-fail-closed",
            question: "错题一",
            answer: "答案一",
        });
        expect(failClosedRes).toBe(false);
        expect(appendCalls).toBe(0);

        // 2. 写链超时只执行一次 appendBlock，绝不经 retryTransientKernel 重试 3 次
        sqlFails = false;
        const timeoutRes = await createCardFromWrongQuestion(plugin, {
            qid: "qid-no-retry",
            question: "错题二",
            answer: "答案二",
        });
        expect(timeoutRes).toBe(false);
        expect(appendCalls).toBe(1);
    });

    it("Item 3: createDocWithMd 单飞锁并发合并、块 ID 形状校验与 not-ready 重试前查重", async () => {
        let createCalls = 0;
        const containerId = "20261201120100-cont001";
        const parentId = "20261201120100-pare001";

        vi.spyOn(siyuanMod, "fetchSyncPost").mockImplementation(async (url: string, payload: any) => {
            if (url === "/api/filetree/getIDsByHPath") {
                if (payload?.path === "/目录") return { code: 0, data: [parentId] } as any;
                return { code: 0, data: [] } as any;
            }
            if (url === "/api/filetree/createDocWithMd") {
                createCalls += 1;
                await new Promise((r) => setTimeout(r, 20));
                return { code: 0, data: containerId } as any;
            }
            return { code: 0, data: {} } as any;
        });

        // 1. 并发创建同路径容器文档走 single-flight 合并为 1 次创建
        const [d1, d2] = await Promise.all([
            createDocWithMd("nb-sf", "目录/快速制卡", ""),
            createDocWithMd("nb-sf", "目录/快速制卡", ""),
        ]);
        expect(d1).toBe(containerId);
        expect(d2).toBe(containerId);
        expect(createCalls).toBe(1);

        // 2. 返回非法块 ID 必须严格拒绝
        vi.spyOn(siyuanMod, "fetchSyncPost").mockImplementation(async (url: string) => {
            if (url === "/api/filetree/getIDsByHPath") return { code: 0, data: [] } as any;
            if (url === "/api/filetree/createDocWithMd") return { code: 0, data: "not-a-valid-id" } as any;
            return { code: 0, data: {} } as any;
        });
        await expect(createDocWithMd("nb-sf", "单篇报告", "# 正文")).rejects.toThrow(/无效块 ID/);

        // 3. not-ready 重试前先查重，发现已落盘文档直接复用而不发第二次 createDocWithMd
        let retryCreateCalls = 0;
        const alreadyCreatedId = "20261201120200-alrd001";
        let pathIds: string[] = [];
        vi.spyOn(siyuanMod, "fetchSyncPost").mockImplementation(async (url: string, payload: any) => {
            if (url === "/api/filetree/getIDsByHPath") {
                if (payload?.path === "/重试目录") return { code: 0, data: [parentId] } as any;
                return { code: 0, data: pathIds } as any;
            }
            if (url === "/api/filetree/createDocWithMd") {
                retryCreateCalls += 1;
                pathIds = [alreadyCreatedId];
                return { code: -1, msg: "document metadata is not ready" } as any;
            }
            return { code: 0, data: {} } as any;
        });
        const recovered = await createDocWithMd("nb-sf", "重试目录/报告", "# 报告");
        expect(recovered).toBe(alreadyCreatedId);
        expect(retryCreateCalls).toBe(1);
    });

    it("Item 4: .lvcards 分享包标题消毒清洗 /、%、控制字符、换行与空值兜底", () => {
        expect(sanitizeLvCardsDeckName("../恶意/卡组%20\r\n\u0007")).toBe("恶意 卡组 20");
        expect(sanitizeLvCardsDeckName("..")).toBe("分享卡组");
        expect(sanitizeLvCardsDeckName("///%%%\r\n")).toBe("分享卡组");
        expect(sanitizeLvCardsDocTitle("A/B:C<D>%E\n")).toBe("A B C D E");

        const parsed = parseLvCardsPackage(JSON.stringify({
            format: "lvcards.v1",
            version: 1,
            deck: { id: "d1", name: "../越级/卡组%名\r\n\u0001" },
            cards: [{ id: "c1", markdown: "Q ==A==", kind: "qa" }],
        }));
        expect(parsed.ok).toBe(true);
        if (parsed.ok) {
            expect(parsed.package.deck.name).toBe("越级 卡组 名");
        }
    });
});
