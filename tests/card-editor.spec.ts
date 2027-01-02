import { describe, expect, it, vi, afterEach } from "vitest";
import { render, fireEvent, cleanup, waitFor } from "@testing-library/svelte";
import fs from "node:fs";
import path from "node:path";
import CardEditor from "../src/ui/card-editor.svelte";

// BX-2 W2：卡片编辑 + 写前差异预览（取消/拒绝保留原卡；无改动不可保存）
const t = {
    editor: {
        edit: "编辑", title: "编辑内容", inputLabel: "卡片内容（markdown）", diffLabel: "差异预览",
        noChange: "（无改动）", save: "保存", saving: "保存中…", cancel: "取消",
        hint: "保存前先看差异；取消即保留原卡", saveFail: "保存失败，请重试", loadFail: "内容加载失败",
    },
};

const flushDebounce = () => new Promise(r => setTimeout(r, 250));

describe("card-editor（BX-2 W2）", () => {
    afterEach(cleanup);

    it("初值=原文；无改动时差异区显示占位且保存禁用", () => {
        const { getByLabelText, getByText } = render(CardEditor, {
            t, original: "线粒体是==能量工厂==", onsave: vi.fn(async () => true), oncancel: vi.fn(),
        });
        const box = getByLabelText("卡片内容（markdown）") as HTMLTextAreaElement;
        expect(box.value).toBe("线粒体是==能量工厂==");
        expect(getByText("（无改动）")).toBeTruthy();
        expect((getByText("保存") as HTMLButtonElement).disabled).toBe(true);
    });

    it("编辑后差异预览出现 add/del 片段；保存回调携带新文本", async () => {
        const onsave = vi.fn(async () => true);
        const { getByLabelText, getByText, container } = render(CardEditor, {
            t, original: "线粒体是能量工厂", onsave, oncancel: vi.fn(),
        });
        const box = getByLabelText("卡片内容（markdown）") as HTMLTextAreaElement;
        await fireEvent.input(box, { target: { value: "线粒体是细胞的能量工厂" } });
        await flushDebounce();
        expect(container.querySelector(".lv-editor-add")?.textContent).toContain("细胞的");
        expect(container.querySelector(".lv-editor-del")).toBeNull(); // 纯插入无删除
        const save = getByText("保存") as HTMLButtonElement;
        expect(save.disabled).toBe(false);
        await fireEvent.click(save);
        await waitFor(() => expect(onsave).toHaveBeenCalledWith("线粒体是细胞的能量工厂"));
    });

    it("删除文本出现 del 片段；保存失败显示错误且面板保持", async () => {
        const onsave = vi.fn(async () => false);
        const { getByLabelText, getByText, container } = render(CardEditor, {
            t, original: "线粒体是能量工厂", onsave, oncancel: vi.fn(),
        });
        const box = getByLabelText("卡片内容（markdown）") as HTMLTextAreaElement;
        await fireEvent.input(box, { target: { value: "线粒体" } });
        await flushDebounce();
        expect(container.querySelector(".lv-editor-del")?.textContent).toContain("是能量工厂");
        await fireEvent.click(getByText("保存"));
        await waitFor(() => expect(getByText("保存失败，请重试")).toBeTruthy());
    });

    it("写入回调抛出异常时也显示可读错误并保留面板", async () => {
        const onsave = vi.fn(async () => { throw new Error("内核不可用"); });
        const { getByLabelText, getByText } = render(CardEditor, {
            t, original: "A", onsave, oncancel: vi.fn(),
        });
        const box = getByLabelText("卡片内容（markdown）") as HTMLTextAreaElement;
        await fireEvent.input(box, { target: { value: "B" } });
        await flushDebounce();
        await fireEvent.click(getByText("保存"));
        await waitFor(() => expect(getByText("保存失败，请重试：内核不可用")).toBeTruthy());
        expect((box as HTMLTextAreaElement).value).toBe("B");
    });

    it("取消回调不触发保存；保存中按钮禁用", async () => {
        const oncancel = vi.fn();
        let resolveSave: (v: boolean) => void = () => { };
        const onsave = vi.fn(() => new Promise<boolean>(r => { resolveSave = r; }));
        const { getByText, getByLabelText } = render(CardEditor, { t, original: "A", onsave, oncancel });
        const box = getByLabelText("卡片内容（markdown）") as HTMLTextAreaElement;
        await fireEvent.input(box, { target: { value: "B" } });
        await flushDebounce();
        const save = getByText("保存") as HTMLButtonElement;
        await fireEvent.click(save);
        expect((getByText("保存中…") as HTMLButtonElement).disabled).toBe(true);
        resolveSave(true);
    });

    it("取消按钮回调 oncancel", async () => {
        const oncancel = vi.fn();
        const { getByText } = render(CardEditor, {
            t, original: "A", onsave: vi.fn(async () => true), oncancel,
        });
        await fireEvent.click(getByText("取消"));
        expect(oncancel).toHaveBeenCalledOnce();
    });

    it("支持 Ctrl+Enter 快捷提交与 Escape 退出", async () => {
        const onsave = vi.fn(async () => true);
        const oncancel = vi.fn();
        const { getByLabelText } = render(CardEditor, {
            t, original: "A", onsave, oncancel,
        });
        const box = getByLabelText("卡片内容（markdown）") as HTMLTextAreaElement;

        // 无改动时 Ctrl+Enter 不触发保存
        await fireEvent.keyDown(box, { key: "Enter", ctrlKey: true });
        expect(onsave).not.toHaveBeenCalled();

        // 改动后 Ctrl+Enter 触发保存
        await fireEvent.input(box, { target: { value: "A with modification" } });
        await flushDebounce();
        await fireEvent.keyDown(box, { key: "Enter", ctrlKey: true });
        expect(onsave).toHaveBeenCalledWith("A with modification");

        // Escape 键触发 oncancel
        await fireEvent.keyDown(box, { key: "Escape" });
        expect(oncancel).toHaveBeenCalledOnce();
    });

    it("T-P1-05：390×844 移动端操作栏吸底、安全区与 visualViewport 软键盘避让", async () => {
        const originalVV = Object.getOwnPropertyDescriptor(window, "visualViewport");
        const originalInner = Object.getOwnPropertyDescriptor(window, "innerHeight");
        const vv = new EventTarget() as EventTarget & { height: number; offsetTop: number };
        vv.height = 400;
        vv.offsetTop = 0;
        Object.defineProperty(window, "innerHeight", { configurable: true, value: 768 });
        Object.defineProperty(window, "visualViewport", { configurable: true, value: vv });
        try {
            const { container } = render(CardEditor, {
                t, original: "A", onsave: vi.fn(async () => true), oncancel: vi.fn(),
            });
            const actions = container.querySelector('[data-lv="card-editor-actions"]') as HTMLElement;
            expect(actions).toBeTruthy();
            expect(actions.querySelector("button")?.textContent).toBeTruthy();
            await waitFor(() => expect(actions.textContent).toContain("保存"));
            expect(actions.textContent).toContain("取消");
            await waitFor(() => expect(actions.getAttribute("style")).toContain("368px"));
            expect(actions.classList.contains("lv-editor-actions--raised")).toBe(true);

            vv.height = 520;
            vv.dispatchEvent(new Event("resize"));
            await waitFor(() => expect(actions.getAttribute("style")).toContain("248px"));
            expect(actions.getAttribute("style")).toContain("env(safe-area-inset-bottom, 0px)");
        } finally {
            if (originalVV) Object.defineProperty(window, "visualViewport", originalVV);
            else delete (window as any).visualViewport;
            if (originalInner) Object.defineProperty(window, "innerHeight", originalInner);
        }

        // 小屏样式：吸底、安全区、滚动余量与输入不遮挡
        const source = fs.readFileSync(path.resolve(__dirname, "../src/ui/card-editor.svelte"), "utf8");
        expect(source).toContain("position: sticky");
        expect(source).toContain("bottom: 0;");
        expect(source).toContain("env(safe-area-inset-bottom, 0px)");
        expect(source).toContain("scroll-margin-bottom: 104px");
        expect(source).toContain("window.visualViewport");
        expect(source).toContain("@media (max-width: 640px)");
    });
});
