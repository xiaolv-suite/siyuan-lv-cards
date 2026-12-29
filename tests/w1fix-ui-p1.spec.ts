/**
 * 发版前 P1 止血 · UI/帮助/体验（topic#101 · Gemini 终审 P1 的 A3/A4/A5）
 *
 * A3 维护页 AI 诊断「假按钮」：宿主没接线就整块不渲染，接了线才能点、点了真调用。
 * A4 使用帮助文档幂等：先按 hpath 查已有文档，连点两次/并发两次只建 1 篇。
 * A5 移动端原生引擎回退要明说 + 设置标注仅桌面端；复习页 AI 修卡对 `plugin:*` 卡只写卡源 pluginData。
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import i18n from "../public/i18n/zh-CN.json";
import MaintenancePage from "../src/ui/maintenance-page.svelte";
import ReviewAiCoach from "../src/ui/review/ReviewAiCoach.svelte";

vi.mock("../src/ui/kit/lvConfirm", () => ({
    lvConfirm: () => Promise.resolve(true),
}));

// A4：文档树模拟（hpath → docID）。vi.hoisted 保证 mock 工厂能在模块加载前拿到同一份状态。
const helpDocs = vi.hoisted(() => {
    const docs = new Map<string, string>();
    const state = { count: 0 };
    const findDocIDByHPath = vi.fn(async (_nb: string, path: string) => docs.get(path) ?? null);
    const createDocWithMd = vi.fn(async (_nb: string, path: string, _md: string) => {
        state.count += 1;
        const id = `doc-help-${state.count}`;
        docs.set(`/${path}`, id);
        return id;
    });
    return { docs, state, findDocIDByHPath, createDocWithMd };
});

vi.mock("../src/api/siyuan", async importOriginal => ({
    ...await importOriginal<typeof import("../src/api/siyuan")>(),
    findDocIDByHPath: helpDocs.findDocIDByHPath,
    createDocWithMd: helpDocs.createDocWithMd,
}));

const cards = [
    { blockID: "card-a", md: "待检查的卡片 ==A==", state: "needsRevision" },
];

function renderMaintenancePage(props: Record<string, unknown> = {}) {
    return render(MaintenancePage, {
        i18n,
        maintenance: {
            scan: vi.fn(async () => ({ items: cards })),
            suspendToday: vi.fn(async () => undefined),
            unsuspendToday: vi.fn(async () => undefined),
            isSuspendedToday: () => false,
            openSource: vi.fn(async () => undefined),
            openCard: vi.fn(),
        },
        ...props,
    });
}

afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
});

describe("A3 维护页 AI 诊断：宿主未接线时整块不渲染（不再有假按钮）", () => {
    it("不传 aiDiagnose：不渲染 AI 诊断区块，也没有「手动运行」按钮", async () => {
        renderMaintenancePage();
        // 页面其余入口照常出现（证明不是整页没渲染）
        await waitFor(() => expect(screen.getByText("图谱扩散")).toBeTruthy());
        expect(screen.getByTestId("open-formula-tool")).toBeTruthy();
        expect(screen.queryByTestId("maintenance-ai-diagnostics")).toBeNull();
        expect(screen.queryByText("AI 诊断（可选入口）")).toBeNull();
        expect(screen.queryAllByRole("button", { name: /手动运行/ })).toHaveLength(0);
        // 也不再出现「宿主未接线」这类开发者提示
        expect(document.body.textContent).not.toContain("宿主未接线");
    });

    it("传入 aiDiagnose：三个入口可见、可点，并把 kind 交给宿主回调", async () => {
        const aiDiagnose = vi.fn(async (kind: string) => `已生成${kind}建议`);
        renderMaintenancePage({ aiDiagnose });

        const section = await screen.findByTestId("maintenance-ai-diagnostics");
        expect(section).toBeTruthy();
        const buttons = await screen.findAllByRole("button", { name: /手动运行/ });
        expect(buttons).toHaveLength(3);

        await fireEvent.click(buttons[0]);
        await waitFor(() => expect(aiDiagnose).toHaveBeenCalledTimes(1));
        expect(aiDiagnose).toHaveBeenCalledWith("leech-split");
        await waitFor(() => expect(section.textContent ?? "").toContain("已生成leech-split建议"));
    });

    it("宿主回调抛错：如实报错，不假成功", async () => {
        const aiDiagnose = vi.fn(async () => {
            throw new Error("AI 通道未配置");
        });
        renderMaintenancePage({ aiDiagnose });
        const buttons = await screen.findAllByRole("button", { name: /手动运行/ });
        await fireEvent.click(buttons[1]);
        await waitFor(() => expect(document.body.textContent).toContain("AI 诊断失败：AI 通道未配置"));
        expect(aiDiagnose).toHaveBeenCalledWith("duplicate-merge");
    });
});

describe("A4 使用帮助文档幂等：已存在就打开，连点只建 1 篇", () => {
    const HELP_HPATH = "/小驴闪卡/使用帮助";

    function fakePlugin() {
        return {
            i18n: { onboardingNoNotebook: "请先选择笔记本", quickCardFail: "操作失败" },
            targetNotebook: vi.fn(async () => ({ id: "nb-help", name: "测试笔记本" })),
            checkEncryptedNotebook: vi.fn(async () => ({ ok: true })),
            openSiYuanTarget: vi.fn(),
            showNotice: vi.fn(),
        };
    }

    beforeEach(() => {
        helpDocs.docs.clear();
        helpDocs.state.count = 0;
        helpDocs.findDocIDByHPath.mockClear();
        helpDocs.createDocWithMd.mockClear();
    });

    it("已有《使用帮助》：直接打开，不再新建文档", async () => {
        helpDocs.docs.set(HELP_HPATH, "doc-existing-help");
        const { openPluginHelpDoc } = await import("../src/bootstrap/dialog-actions");
        const plugin = fakePlugin();

        await openPluginHelpDoc(plugin);

        expect(helpDocs.findDocIDByHPath).toHaveBeenCalledWith("nb-help", HELP_HPATH);
        expect(helpDocs.createDocWithMd).not.toHaveBeenCalled();
        expect(plugin.openSiYuanTarget).toHaveBeenCalledWith("doc-existing-help");
    });

    it("没有《使用帮助》：建 1 篇并打开；建库路径不带前导斜杠", async () => {
        const { openPluginHelpDoc } = await import("../src/bootstrap/dialog-actions");
        const plugin = fakePlugin();

        await openPluginHelpDoc(plugin);

        expect(helpDocs.createDocWithMd).toHaveBeenCalledTimes(1);
        const [nbID, path, markdown] = helpDocs.createDocWithMd.mock.calls[0] as unknown as [string, string, string];
        expect(nbID).toBe("nb-help");
        expect(path).toBe("小驴闪卡/使用帮助");
        expect(path.startsWith("/")).toBe(false);
        expect(String(markdown).length).toBeGreaterThan(0);
        expect(plugin.openSiYuanTarget).toHaveBeenCalledWith("doc-help-1");
    });

    it("连续触发 2 次：只建 1 篇，两次都打开同一篇", async () => {
        const { openPluginHelpDoc } = await import("../src/bootstrap/dialog-actions");
        const plugin = fakePlugin();

        await openPluginHelpDoc(plugin);
        await openPluginHelpDoc(plugin);

        expect(helpDocs.createDocWithMd).toHaveBeenCalledTimes(1);
        expect(plugin.openSiYuanTarget).toHaveBeenCalledTimes(2);
        expect(plugin.openSiYuanTarget.mock.calls[0][0]).toBe("doc-help-1");
        expect(plugin.openSiYuanTarget.mock.calls[1][0]).toBe("doc-help-1");
    });

    it("并发触发 2 次：只建 1 篇（重复点击不产生副本）", async () => {
        const { openPluginHelpDoc } = await import("../src/bootstrap/dialog-actions");
        const plugin = fakePlugin();

        await Promise.all([openPluginHelpDoc(plugin), openPluginHelpDoc(plugin)]);

        expect(helpDocs.createDocWithMd).toHaveBeenCalledTimes(1);
        expect(helpDocs.docs.size).toBe(1);
        expect(plugin.openSiYuanTarget).toHaveBeenCalledTimes(2);
    });
});

describe("A5-1 复习页 AI 修卡：plugin:* 卡只写卡源 pluginData", () => {
    const card = {
        cardID: "card-plugin-1",
        blockID: "block-plugin-1",
        question: "细胞呼吸的场所？",
        answer: "线粒体",
    };

    function renderCoach(overrides: Record<string, unknown> = {}) {
        const requestHint = vi.fn(async () => JSON.stringify({ guidingQuestions: ["想想细胞器"], hint: "和能量有关" }));
        const view = render(ReviewAiCoach, { props: { card, requestHint, ...overrides } });
        return { ...view, requestHint };
    }

    it("插件卡源：确认后只调 writePluginData（不写 Markdown），撤销回写原数据", async () => {
        const sourceID = "source-plugin-1";
        let pluginData: Record<string, unknown> = {
            textFallback: "Q：细胞呼吸的场所？\nA：线粒体",
            question: "细胞呼吸的场所？",
            answer: "线粒体",
        };
        const repair = {
            loadTarget: vi.fn(async () => ({
                blockID: "block-plugin-1",
                markdown: "细胞呼吸的场所？\n\n线粒体",
                attrs: {},
                target: "plugin-card-source",
                sourceID,
                pluginData,
            })),
            suggest: vi.fn(async () => ({
                afterMarkdown: "",
                reason: "题面更明确",
                pluginData: { question: "有氧呼吸的主要场所在哪里？", answer: "线粒体内膜与基质" },
            })),
            readMarkdown: vi.fn(async () => ""),
            writeMarkdown: vi.fn(async () => undefined),
            writePluginData: vi.fn(async (_sourceID: string, next: Record<string, unknown>) => {
                pluginData = next;
            }),
        };

        renderCoach({ repair });
        await fireEvent.click(screen.getByRole("button", { name: "AI 陪练" }));
        await fireEvent.click(screen.getByRole("tab", { name: "修卡" }));
        await fireEvent.click(screen.getByRole("button", { name: "生成改写建议" }));

        await waitFor(() => expect(document.body.textContent).toContain("改动预览"));
        expect(document.body.textContent).toContain("只改卡源数据");
        expect(repair.writeMarkdown).not.toHaveBeenCalled();
        expect(repair.writePluginData).not.toHaveBeenCalled();

        await fireEvent.click(screen.getByRole("button", { name: "确认写回" }));
        await waitFor(() => expect(repair.writePluginData).toHaveBeenCalledTimes(1));
        expect(repair.writePluginData.mock.calls[0][0]).toBe(sourceID);
        expect((repair.writePluginData.mock.calls[0][1] as Record<string, unknown>).question).toBe("有氧呼吸的主要场所在哪里？");
        expect(repair.writeMarkdown).not.toHaveBeenCalled();

        await waitFor(() => expect(screen.getByRole("button", { name: "撤销本次改写" })).toBeTruthy());
        await fireEvent.click(screen.getByRole("button", { name: "撤销本次改写" }));
        await waitFor(() => expect(repair.writePluginData).toHaveBeenCalledTimes(2));
        expect((repair.writePluginData.mock.calls[1][1] as Record<string, unknown>).question).toBe("细胞呼吸的场所？");
        expect(repair.writeMarkdown).not.toHaveBeenCalled();
    });

    it("review.svelte 的修卡桥已接上卡源读写端口（pluginData + reconcile，带乐观锁）", () => {
        const reviewSrc = readFileSync(resolve(import.meta.dirname, "../src/ui/review.svelte"), "utf8");
        const coachHookSrc = readFileSync(resolve(import.meta.dirname, "../src/ui/review/hooks/use-review-coach.ts"), "utf8");
        expect(coachHookSrc).toContain("writePluginData");
        expect(coachHookSrc).toContain('target: "plugin-card-source"');
        expect(coachHookSrc).toContain('entityType: "cardSource"');
        expect(coachHookSrc).toContain("entityID: sourceID");
        expect(coachHookSrc).toContain("expectedRevisionID: revisionID");
        expect(coachHookSrc).toContain("reconcileFlashcardSource(");
        expect(reviewSrc).toContain("repair={coachRepairBridge}");
        // 允许 AI 改的字段是白名单：选项/答案键不交给模型
        expect(coachHookSrc).toContain("PLUGIN_REPAIR_EDITABLE_KEYS = [\"question\", \"answer\", \"hint\", \"stem\", \"analysis\", \"title\"]");
    });
});

describe("A5-2 移动端「思源原生」引擎：明确提示回退 + 设置标注仅桌面端", () => {
    it("index.ts 对 mobile 回退给出原因提示（不再静默用工作台）", () => {
        const indexSrc = readFileSync(resolve(import.meta.dirname, "../src/index.ts"), "utf8");
        expect(indexSrc).toContain('launch.reason === "mobile"');
        expect(indexSrc).toContain("移动端没有思源原生复习面板");
        expect(indexSrc).toContain("仅桌面端生效");
    });

    it("settings.svelte 复习引擎标注「仅桌面端生效」", () => {
        const settingsSrc = readFileSync(resolve(import.meta.dirname, "../src/ui/settings.svelte"), "utf8");
        expect(settingsSrc).toContain("思源原生仅桌面端生效");
        expect(settingsSrc).toContain("移动端自动回退小驴工作台");
    });
});
