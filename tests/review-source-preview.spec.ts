import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import ReviewSourcePreview from "../src/ui/review/ReviewSourcePreview.svelte";
import zhCN from "../public/i18n/zh-CN.json";
import en from "../public/i18n/en.json";

const mocks = vi.hoisted(() => ({
    createSiYuanProtyle: vi.fn(),
    sqlQuery: vi.fn(),
    instances: [] as Array<{ destroy: ReturnType<typeof vi.fn> }>,
}));

vi.mock("@/api/siyuan", async () => {
    const actual = await vi.importActual<typeof import("@/api/siyuan")>("@/api/siyuan");
    return {
        ...actual,
        createSiYuanProtyle: mocks.createSiYuanProtyle,
        sqlQuery: mocks.sqlQuery,
    };
});

const BASE_PROPS = {
    open: true,
    blockId: "20240101000000-source1",
    title: "第三章 细胞呼吸",
    hPath: "/学习/生物化学/第三章",
    app: { name: "siyuan-test" },
    t: null,
    isMobile: false,
    onClose: vi.fn(),
    onOpenInSource: vi.fn(),
    onIsolationChange: vi.fn(),
};

function props(overrides: Record<string, unknown> = {}) {
    return {
        ...BASE_PROPS,
        onClose: vi.fn(),
        onOpenInSource: vi.fn(),
        onIsolationChange: vi.fn(),
        ...overrides,
    };
}

describe("ReviewSourcePreview 复习页来源文档临时预览", () => {
    beforeEach(() => {
        mocks.createSiYuanProtyle.mockReset();
        mocks.sqlQuery.mockReset();
        mocks.sqlQuery.mockResolvedValue([]);
        mocks.instances.length = 0;
        mocks.createSiYuanProtyle.mockImplementation((_app: unknown, host: HTMLElement) => {
            host.innerHTML = `
                <article class="protyle-preview">
                    <p id="preview-copy">细胞呼吸分为三个阶段。</p>
                    <a id="preview-link" href="https://example.com/doc">相关笔记</a>
                    <span id="preview-ref" data-type="a" data-id="20240101000000-ref0001">块引用</span>
                </article>
            `;
            const instance = { destroy: vi.fn() };
            mocks.instances.push(instance);
            return instance;
        });
        document.body.innerHTML = "";
    });

    afterEach(() => {
        cleanup();
        document.body.innerHTML = "";
    });

    it("关闭状态不渲染任何预览层", () => {
        render(ReviewSourcePreview, props({ open: false }));
        expect(screen.queryByTestId("review-source-preview-layer")).toBeNull();
        expect(mocks.createSiYuanProtyle).not.toHaveBeenCalled();
    });

    it("打开时用只读 Protyle 渲染目标块，并给出隔离状态", async () => {
        const p = props();
        render(ReviewSourcePreview, p);

        expect(await screen.findByTestId("review-source-preview-panel")).toBeTruthy();
        expect(screen.getByText("来源文档")).toBeTruthy();
        expect(screen.getByText("学习 / 生物化学 / 第三章")).toBeTruthy();
        expect(screen.getByText("学习 / 生物化学 / 第三章").getAttribute("data-hpath")).toBe("/学习/生物化学/第三章");
        expect(screen.getByText("只读预览 · 不会修改文档")).toBeTruthy();

        await waitFor(() => expect(mocks.createSiYuanProtyle).toHaveBeenCalledWith(
            p.app,
            expect.any(HTMLElement),
            expect.objectContaining({
                blockId: p.blockId,
                mode: "preview",
                lite: true,
                action: ["cb-get-hl"],
                render: expect.objectContaining({ scroll: true, title: true, gutter: false }),
            }),
        ));
        expect(p.onIsolationChange).toHaveBeenCalledWith(true);
        // 初始焦点落在关闭按钮，键盘用户 Tab 前即可看到焦点环。
        await waitFor(() => expect(document.activeElement?.getAttribute("data-testid")).toBe("review-source-preview-close"));
    });

    it("整篇预览：解析 root_id 后用文档根渲染，并定位/高亮目标块", async () => {
        mocks.sqlQuery.mockResolvedValue([{ root_id: "20240101000000-docroot", type: "p" }]);
        mocks.createSiYuanProtyle.mockImplementationOnce((_app: unknown, host: HTMLElement, options: any) => {
            host.innerHTML = `
                <article class="protyle-preview">
                    <h1 data-node-id="20240101000000-docroot">整篇文档</h1>
                    <p data-node-id="20240101000000-source1">目标段</p>
                </article>
            `;
            const instance = { destroy: vi.fn() };
            mocks.instances.push(instance);
            expect(options.blockId).toBe("20240101000000-docroot");
            return instance;
        });

        render(ReviewSourcePreview, props());
        await screen.findByTestId("review-source-preview-panel");

        await waitFor(() => expect(mocks.createSiYuanProtyle).toHaveBeenCalledWith(
            expect.anything(),
            expect.any(HTMLElement),
            expect.objectContaining({
                blockId: "20240101000000-docroot",
                mode: "preview",
                action: [],
                render: expect.objectContaining({ scroll: true, title: true, gutter: true, breadcrumb: true }),
            }),
        ));
        await waitFor(() => {
            const target = document.querySelector<HTMLElement>('[data-node-id="20240101000000-source1"]');
            expect(target?.classList.contains("lv-source-preview-target")).toBe(true);
        });
    });

    it("关闭按钮、遮罩与 Esc 都只调用 onClose，不向复习页冒泡；Esc 由焦点陷阱接管", async () => {
        const p = props();
        const docKeydown = vi.fn();
        const docClick = vi.fn();
        const docTouchStart = vi.fn();
        const docTouchEnd = vi.fn();
        document.addEventListener("keydown", docKeydown);
        document.addEventListener("click", docClick);
        document.addEventListener("touchstart", docTouchStart);
        document.addEventListener("touchend", docTouchEnd);
        render(ReviewSourcePreview, p);

        const panel = await screen.findByTestId("review-source-preview-panel");
        await fireEvent.click(screen.getByTestId("review-source-preview-close"));
        expect(p.onClose).toHaveBeenCalledTimes(1);
        expect(docClick).not.toHaveBeenCalled();

        await fireEvent.click(screen.getByTestId("review-source-preview-mask"));
        expect(p.onClose).toHaveBeenCalledTimes(2);
        expect(docClick).not.toHaveBeenCalled();

        await fireEvent.keyDown(panel, { key: "Escape" });
        expect(p.onClose).toHaveBeenCalledTimes(3);
        expect(docKeydown).not.toHaveBeenCalled();

        await fireEvent.keyDown(panel, { key: "3" });
        expect(docKeydown).not.toHaveBeenCalled();

        await fireEvent.touchStart(panel, { touches: [{ clientX: 10, clientY: 10 }] });
        await fireEvent.touchEnd(panel, { changedTouches: [{ clientX: 10, clientY: 10 }] });
        expect(docTouchStart).not.toHaveBeenCalled();
        expect(docTouchEnd).not.toHaveBeenCalled();

        document.removeEventListener("keydown", docKeydown);
        document.removeEventListener("click", docClick);
        document.removeEventListener("touchstart", docTouchStart);
        document.removeEventListener("touchend", docTouchEnd);
    });

    it("预览内链接与块引用被拦截，不导航；只有显式「在思源中打开」才回调", async () => {
        const p = props();
        render(ReviewSourcePreview, p);
        await screen.findByTestId("review-source-preview-panel");
        await waitFor(() => expect(document.getElementById("preview-link")).toBeTruthy());

        const link = document.getElementById("preview-link") as HTMLAnchorElement;
        const linkEvent = new MouseEvent("click", { bubbles: true, cancelable: true });
        link.dispatchEvent(linkEvent);
        expect(linkEvent.defaultPrevented).toBe(true);

        const ref = document.getElementById("preview-ref") as HTMLElement;
        const refEvent = new MouseEvent("click", { bubbles: true, cancelable: true });
        ref.dispatchEvent(refEvent);
        expect(refEvent.defaultPrevented).toBe(true);

        await fireEvent.click(screen.getByTestId("review-source-preview-open"));
        expect(p.onOpenInSource).toHaveBeenCalledWith(p.blockId);
    });

    it("关闭后优先回焦显式 returnFocus 元素，并销毁 Protyle 实例", async () => {
        const previousFocus = document.createElement("button");
        previousFocus.textContent = "打开前焦点";
        const trigger = document.createElement("button");
        trigger.textContent = "来源链接";
        document.body.append(previousFocus, trigger);
        previousFocus.focus();

        const p = props({ returnFocus: trigger });
        const view = render(ReviewSourcePreview, p);
        await screen.findByTestId("review-source-preview-panel");
        await waitFor(() => expect(mocks.instances[0]).toBeTruthy());
        const instance = mocks.instances[0];
        expect(instance).toBeTruthy();

        await view.rerender({ ...p, open: false });

        await waitFor(() => expect(document.activeElement).toBe(trigger));
        expect(instance.destroy).toHaveBeenCalledTimes(1);
        expect(p.onIsolationChange).toHaveBeenLastCalledWith(false);
        expect(screen.queryByTestId("review-source-preview-layer")).toBeNull();
    });

    it("returnFocus 支持函数形式，并在无显式目标时回退 focus-trap 的打开前焦点", async () => {
        const trigger = document.createElement("button");
        trigger.textContent = "动态来源链接";
        const previousFocus = document.createElement("button");
        previousFocus.textContent = "打开前焦点";
        document.body.append(trigger, previousFocus);
        previousFocus.focus();

        const p = props({ trigger: () => trigger });
        const view = render(ReviewSourcePreview, p);
        await screen.findByTestId("review-source-preview-panel");
        await view.rerender({ ...p, open: false });
        await waitFor(() => expect(document.activeElement).toBe(trigger));

        // 不传 returnFocus/trigger 时，trapFocus 归还打开前焦点。
        previousFocus.focus();
        const p2 = props();
        const view2 = render(ReviewSourcePreview, p2);
        await screen.findByTestId("review-source-preview-panel");
        await view2.rerender({ ...p2, open: false });
        await waitFor(() => expect(document.activeElement).toBe(previousFocus));
    });

    it("中英文 i18n 均包含 sourcePreview 键，且键集合一致", () => {
        const keys = [
            "sourcePreviewTitle",
            "sourcePreviewOpenInSiYuan",
            "sourcePreviewClose",
            "sourcePreviewReadonly",
            "sourcePreviewEsc",
            "sourcePreviewTapMask",
            "sourcePreviewLoading",
            "sourcePreviewUnavailable",
            "sourcePreviewNoPath",
        ];
        for (const key of keys) {
            expect(zhCN.review[key as keyof typeof zhCN.review]).toBeTruthy();
            expect(en.review[key as keyof typeof en.review]).toBeTruthy();
        }
        expect(Object.keys(zhCN.review).sort()).toEqual(Object.keys(en.review).sort());
    });

    it("移动端使用底部 sheet 语义：72dvh 面板、44px 关闭与遮罩提示", async () => {
        Object.defineProperty(window, "innerWidth", { configurable: true, value: 390 });
        render(ReviewSourcePreview, props({ isMobile: true }));
        const layer = await screen.findByTestId("review-source-preview-layer");
        expect(layer.classList.contains("is-mobile")).toBe(true);
        expect(screen.getByText("点遮罩或关闭")).toBeTruthy();
        expect(screen.getByTestId("review-source-preview-close")).toBeTruthy();
        Object.defineProperty(window, "innerWidth", { configurable: true, value: 1024 });
    });

    it("Protyle 不可用时显示可读兜底，不抛错", async () => {
        mocks.createSiYuanProtyle.mockReturnValue(null);
        render(ReviewSourcePreview, props());
        expect(await screen.findByText("当前环境无法加载文档预览")).toBeTruthy();
        expect(screen.getByText("第三章 细胞呼吸")).toBeTruthy();
    });

    it("切换目标块会销毁旧实例并重建", async () => {
        const p = props();
        const view = render(ReviewSourcePreview, p);
        await screen.findByTestId("review-source-preview-panel");
        await waitFor(() => expect(mocks.instances.length).toBe(1));
        const first = mocks.instances[0];

        await view.rerender({ ...p, blockId: "20240101000000-source2" });
        await waitFor(() => expect(mocks.createSiYuanProtyle).toHaveBeenCalledTimes(2));
        expect(first.destroy).toHaveBeenCalledTimes(1);
        expect(mocks.createSiYuanProtyle).toHaveBeenLastCalledWith(
            p.app,
            expect.any(HTMLElement),
            expect.objectContaining({ blockId: "20240101000000-source2" }),
        );
    });
});
