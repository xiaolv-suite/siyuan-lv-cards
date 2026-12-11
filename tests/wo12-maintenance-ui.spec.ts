import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import i18n from "../public/i18n/zh-CN.json";
import MaintenancePage from "../src/ui/maintenance-page.svelte";
import FormulaDualTool from "../src/ui/formula-dual-tool.svelte";

vi.mock("../src/ui/kit/lvConfirm", () => ({
    lvConfirm: () => Promise.resolve(true),
}));

// WO-12 P1（真机 mounter 缺口）：维护页在 hub chunk，不能自己 svelteDialog（会抛
// `dialogs chunk mounter is unavailable`）；入口统一交给宿主 `maintenance.openFormulaDualTool`
// （shell → dialogs chunk 打开面板）。这里断言「点击 → 宿主入口被调用且带对 mode」，
// 面板本身单独 mount 验行为。

const cards = [
    { blockID: "card-a", md: "待检查的卡片 ==A==", state: "needsRevision" },
    { blockID: "card-b", md: "待检查的卡片 ==B==", state: "needsRevision" },
];

function renderPage(overrides: Record<string, unknown> = {}) {
    return render(MaintenancePage, {
        i18n,
        maintenance: {
            scan: vi.fn(async () => ({ items: cards })),
            suspendToday: vi.fn(async () => undefined),
            unsuspendToday: vi.fn(async () => undefined),
            isSuspendedToday: () => false,
            openSource: vi.fn(async () => undefined),
            openCard: vi.fn(),
            ...overrides,
        },
    });
}

/** 点击入口 → 断言宿主入口被调用；然后单独 mount 面板验证「点了真能出东西」 */
async function openTool(mode: "formula" | "dual") {
    const testId = mode === "formula" ? "open-formula-tool" : "open-dual-tool";
    const openFormulaDualTool = vi.fn();
    renderPage({ openFormulaDualTool });
    await fireEvent.click(await screen.findByTestId(testId));
    await waitFor(() => expect(openFormulaDualTool).toHaveBeenCalledWith(mode));
    const mounted = render(FormulaDualTool, { props: { initialMode: mode } });
    await waitFor(() => expect(screen.getByTestId("formula-dual-tool")).toBeTruthy());
    return { openFormulaDualTool, mounted };
}

describe("WO-12 维护页新入口（图谱扩散 / FSRS 优化器 / 制卡增强 / AI 诊断可选入口）", () => {
    afterEach(() => {
        cleanup();
        vi.unstubAllGlobals();
    });

    it("四个新入口区块都渲染在维护页里（不是死代码）", async () => {
        renderPage();
        await waitFor(() => expect(screen.getByText("图谱扩散")).toBeTruthy());
        expect(screen.getByText("FSRS 权重优化")).toBeTruthy();
        expect(screen.getByText("制卡增强")).toBeTruthy();
        expect(screen.getByRole("button", { name: /按弱项卡扩散/ })).toBeTruthy();
        expect(screen.getByRole("button", { name: /打开优化器（可选）/ })).toBeTruthy();
        expect(screen.getByTestId("open-formula-tool")).toBeTruthy();
        expect(screen.getByTestId("open-dual-tool")).toBeTruthy();
        // A3（发版前 P1）：AI 诊断是**可选**入口——宿主没注入 aiDiagnose 时整块不渲染（见 tests/w1fix-ui-p1.spec.ts），
        // 这里只断言四个区块里真正在线的三个 + 各自入口。
        expect(screen.queryByTestId("maintenance-ai-diagnostics")).toBeNull();
    });

    it("AI 诊断未接线时整块隐藏，不自造「宿主未接线」假按钮（A3）", async () => {
        renderPage();
        await waitFor(() => expect(screen.getByText("制卡增强")).toBeTruthy());
        expect(screen.queryAllByRole("button", { name: /手动运行/ })).toHaveLength(0);
        expect(document.body.textContent).not.toContain("宿主未接线");
    });

    it("hub 上下文点击「打开公式局部挖空」→ 走宿主入口（不再自调 svelteDialog），面板能挂载", async () => {
        const { openFormulaDualTool } = await openTool("formula");
        expect(openFormulaDualTool).toHaveBeenCalledTimes(1);
        expect(openFormulaDualTool).toHaveBeenCalledWith("formula");
        expect(screen.getByTestId("formula-dual-tool").getAttribute("data-mode")).toBe("formula");
        expect(screen.getByLabelText("含 LaTeX 公式的 Markdown")).toBeTruthy();
        expect(screen.getByRole("tab", { name: "双向双卡" })).toBeTruthy();
    });

    it("宿主未接线时给可读提示而不是静默无反应", async () => {
        renderPage();
        await fireEvent.click(await screen.findByTestId("open-formula-tool"));
        await waitFor(() => expect(screen.getByText(/未接线制卡增强入口/)).toBeTruthy());
    });

    it("公式局部挖空：选中公式片段后给出正反面预览，正面不含答案明文", async () => {
        await openTool("formula");
        const textarea = screen.getByTestId("tool-draft") as HTMLTextAreaElement;
        await fireEvent.input(textarea, { target: { value: "能量方程 $E = mc^2$ 描述了质能关系" } });
        const start = textarea.value.indexOf("mc^2");
        textarea.setSelectionRange(start, start + "mc^2".length);
        await fireEvent.click(screen.getByTestId("tool-preview"));

        await waitFor(() => expect(screen.getByTestId("formula-preview")).toBeTruthy());
        expect(screen.getByText("正面（无答案）")).toBeTruthy();
        expect(screen.getByText("背面")).toBeTruthy();
        const frontLine = document.querySelector(".lv-tool-front") as HTMLElement;
        expect(frontLine.textContent ?? "").not.toContain("mc^2");
        expect(frontLine.textContent ?? "").toContain("能量方程");
        expect(screen.getByTestId("formula-preview").textContent ?? "").toContain("==$mc^2$==");
    });

    it("点击「打开双向双卡」→ 宿主收到 dual 模式，面板以 dual 模式挂载", async () => {
        const { openFormulaDualTool } = await openTool("dual");
        expect(openFormulaDualTool).toHaveBeenCalledWith("dual");
        expect(screen.getByTestId("formula-dual-tool").getAttribute("data-mode")).toBe("dual");

        const textarea = screen.getByLabelText("双向卡语法内容") as HTMLTextAreaElement;
        await fireEvent.input(textarea, { target: { value: "扩容 ::: 增加副本数" } });
        await fireEvent.click(screen.getByTestId("tool-preview"));

        await waitFor(() => expect(screen.getByTestId("dual-preview")).toBeTruthy());
        expect(screen.getByText("正向卡")).toBeTruthy();
        expect(screen.getByText("反向卡")).toBeTruthy();
        const preview = screen.getByTestId("dual-preview").textContent ?? "";
        expect(preview).toContain("扩容 ==增加副本数==");
        expect(preview).toContain("增加副本数 ==扩容==");
    });

    it("FSRS 优化器：打开后可用本机日志入口，空台账时给出人话错误而不是崩", async () => {
        renderPage();
        await fireEvent.click(await screen.findByRole("button", { name: /打开优化器（可选）/ }));
        const fitButton = await screen.findByRole("button", { name: /用本机日志拟合/ });
        await fireEvent.click(fitButton);
        await waitFor(() => expect(screen.getByRole("alert").textContent ?? "").toMatch(/复习样本|样本|至少/));
    });
});
