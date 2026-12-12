/**
 * 6807 边界走查 P1-3：外部 createCard 目标本不可用时必须 fail-closed。
 *
 * 钉住：
 * 1. 显式 targetNotebookId 不可用（删除/关闭/加密锁定）→ 返回 `no-target` + 中文原因，绝不用默认本兜底；
 * 2. 普通目标本正常建卡；
 * 3. 未指定目标本时保留原回退行为（宿主严格解析器给出的可用本）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
    read: vi.fn(async () => null),
    write: vi.fn(async () => {}),
}));

vi.mock("@/api/plugin-json-file", async importOriginal => ({
    ...await importOriginal<typeof import("@/api/plugin-json-file")>(),
    readPluginJsonFile: mocks.read,
    writePluginJsonFile: mocks.write,
}));

import { createCardsExternalAtomicCard, resolveExternalIntakeTargetNotebook } from "@/bootstrap/ecosystem-setup";
import { createExternalCardIntake, type IntakeDependencies } from "@/core/external-card-intake";

function makePlugin(overrides: Record<string, unknown> = {}) {
    return {
        name: "siyuan-lv-cards",
        settings: { targetNotebookId: "20261210174506-1qdmodo" },
        externalIntake: null,
        targetNotebook: vi.fn(async () => null),
        showNotice: vi.fn(),
        ...overrides,
    } as any;
}

function makeIntakeDeps(overrides: Partial<IntakeDependencies> = {}): IntakeDependencies & {
    load: ReturnType<typeof vi.fn>;
    save: ReturnType<typeof vi.fn>;
    targetNotebook: ReturnType<typeof vi.fn>;
    create: ReturnType<typeof vi.fn>;
    enroll: ReturnType<typeof vi.fn>;
} {
    return {
        load: vi.fn(async () => null),
        save: vi.fn(async () => undefined),
        targetNotebook: vi.fn(async () => "nb-normal"),
        find: vi.fn(async () => null),
        create: vi.fn(async () => "doc-1"),
        attrs: vi.fn(async () => undefined),
        firstBlock: vi.fn(async () => "block-1"),
        ensureDeck: vi.fn(async () => "deck-1"),
        enroll: vi.fn(async () => undefined),
        inbox: vi.fn(async () => undefined),
        ...overrides,
    } as any;
}

beforeEach(() => {
    mocks.read.mockReset().mockResolvedValue(null);
    mocks.write.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
    vi.restoreAllMocks();
});

describe("外部收卡落点解析：显式目标本 fail-closed", () => {
    it("目标本不可用（严格解析返回 null）：返回空 ID + 与 UI 一致的中文原因，不回退默认本", async () => {
        const plugin = makePlugin();
        await expect(resolveExternalIntakeTargetNotebook(plugin)).resolves.toEqual({
            id: "",
            message: "目标笔记本不可用，请重新选择",
        });
        expect(plugin.targetNotebook).toHaveBeenCalledTimes(1);
    });

    it("普通目标本正常返回 ID（positive）", async () => {
        const plugin = makePlugin({
            targetNotebook: vi.fn(async () => ({ id: "nb-normal", name: "普通笔记本" })),
        });
        await expect(resolveExternalIntakeTargetNotebook(plugin)).resolves.toEqual({ id: "nb-normal" });
    });

    it("未指定目标本时保留原回退（宿主严格解析器给出的可用本）", async () => {
        const plugin = makePlugin({
            settings: { targetNotebookId: "" },
            targetNotebook: vi.fn(async () => ({ id: "nb-fallback", name: "小驴空间" })),
        });
        await expect(resolveExternalIntakeTargetNotebook(plugin)).resolves.toEqual({ id: "nb-fallback" });
    });
});

describe("外部 createCard 链路：不可用目标 0 写、不返回 ok:true", () => {
    it("external createCard 目标本不可用：ok:false + 中文原因，且不写 intake 日志/文档", async () => {
        const plugin = makePlugin();
        const result = await createCardsExternalAtomicCard(plugin, {
            content: "边界走查 锁态目标 ==答案==",
            requestId: "wb-target-locked",
        });

        expect(result).toEqual({
            ok: false,
            code: "no-target",
            message: "目标笔记本不可用，请重新选择",
        });
        expect(mocks.write).not.toHaveBeenCalled();
        expect(plugin.targetNotebook).toHaveBeenCalledTimes(1);
    });

    it("intake 直接收到不可用目标：不保存 journal、不建文档、不返回 ok:true（negative）", async () => {
        const deps = makeIntakeDeps({
            targetNotebook: vi.fn(async () => ({ id: "", message: "目标笔记本不可用，请重新选择" })),
        });
        const result = await createExternalCardIntake(deps)(
            { content: "问题 ==答案==", requestId: "wb-target-direct" },
            "atomic",
        );

        expect(result).toMatchObject({ ok: false, code: "no-target", message: "目标笔记本不可用，请重新选择" });
        expect(deps.save).not.toHaveBeenCalled();
        expect(deps.create).not.toHaveBeenCalled();
        expect(deps.enroll).not.toHaveBeenCalled();
    });
});

describe("外部 createCard 链路：正常目标与未指定目标保持原行为", () => {
    it("普通目标本正常建卡并入库（positive）", async () => {
        const deps = makeIntakeDeps();
        const result = await createExternalCardIntake(deps)(
            { content: "问题 ==答案==", requestId: "wb-target-normal" },
            "atomic",
        );

        expect(result.ok).toBe(true);
        expect(deps.create).toHaveBeenCalledTimes(1);
        expect((deps.create as any).mock.calls[0][0]).toBe("nb-normal");
        expect(deps.enroll).toHaveBeenCalledWith("deck-1", "block-1");
    });

    it("未指定目标本时沿用 provider 返回的回退本（行为不变）", async () => {
        const deps = makeIntakeDeps({
            targetNotebook: vi.fn(async () => "nb-fallback"),
        });
        const result = await createExternalCardIntake(deps)(
            { content: "问题 ==答案==", requestId: "wb-target-fallback" },
            "atomic",
        );

        expect(result.ok).toBe(true);
        expect((deps.create as any).mock.calls[0][0]).toBe("nb-fallback");
    });
});
