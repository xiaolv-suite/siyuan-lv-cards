import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { executeBlockAction, buildBlockSnapshot, type BlockActionHost } from "../src/core/block-action-executor";
import { BLOCK_ACTIONS, readActionUsage, resetActionUsage } from "../src/core/block-actions";
import { setupEditorQaIntegration, openPluginBlockActionCenter } from "../src/bootstrap/editor-qa-init";
import { FLOATING_PILL_ID } from "../src/core/editor-qa-service";
import { closeBlockActionMenu } from "../src/ui/block-action-menu";

const mockSetBlockAttrs = vi.fn();
const mockUpdateBlock = vi.fn();
const mockSqlQuery = vi.fn().mockResolvedValue([]);

vi.mock("../src/api/siyuan", () => ({
    getBlockAttrs: vi.fn().mockResolvedValue({}),
    getBlockMarkdown: vi.fn().mockImplementation((id: string) => Promise.resolve(id === "b-morph-t" ? "* [ ] 待办事项内容" : (id === "b-morph-qa" ? "水和二氧化碳在光能催化下合成有机物" : "测试段落文本"))),
    setBlockAttrs: (...args: any[]) => mockSetBlockAttrs(...args),
    updateBlock: (...args: any[]) => mockUpdateBlock(...args),
    sqlQuery: (...args: any[]) => mockSqlQuery(...args),
}));

const mockShowMessage = vi.fn();
vi.mock("../src/libs/notice", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../src/libs/notice")>();
    return {
        ...actual,
        showMessage: (...args: any[]) => mockShowMessage(...args),
    };
});

function mountRealisticProtyleTree(blockID: string, opts: { type?: string; subtype?: string; dataFold?: string; fold?: string; text?: string; withDecoyOverlay?: boolean } = {}) {
    const center = document.createElement("div");
    center.className = "layout__center";
    const wnd = document.createElement("div");
    wnd.className = "layout__wnd--active";
    const protyle = document.createElement("div");
    protyle.className = "protyle";
    const content = document.createElement("div");
    content.className = "protyle-content";
    const wysiwyg = document.createElement("div");
    wysiwyg.className = "protyle-wysiwyg";
    wysiwyg.setAttribute("data-doc-id", "doc-zerotouch-1");

    const block = document.createElement("div");
    block.setAttribute("data-node-id", blockID);
    block.setAttribute("data-type", opts.type ?? "NodeHeading");
    if (opts.subtype) block.setAttribute("data-subtype", opts.subtype);
    if (opts.dataFold !== undefined) block.setAttribute("data-fold", opts.dataFold);
    if (opts.fold !== undefined) block.setAttribute("fold", opts.fold);

    const editable = document.createElement("div");
    editable.setAttribute("contenteditable", "true");
    editable.textContent = opts.text ?? "测试真实 Protyle 块正文";
    if (opts.withDecoyOverlay) {
        const decoy = document.createElement("span");
        decoy.id = "lv-block-focus-highlight-overlay";
        decoy.textContent = "编辑器内同ID节点严禁误删";
        editable.appendChild(decoy);
    }

    const attr = document.createElement("div");
    attr.className = "protyle-attr";

    block.appendChild(editable);
    block.appendChild(attr);
    wysiwyg.appendChild(block);
    content.appendChild(wysiwyg);
    protyle.appendChild(content);
    wnd.appendChild(protyle);
    center.appendChild(wnd);
    document.body.appendChild(center);

    const rect = {
        top: 120,
        bottom: 156,
        left: 48,
        right: 368,
        width: 320,
        height: 36,
        x: 48,
        y: 120,
        toJSON: () => {},
    } as DOMRect;
    block.getBoundingClientRect = () => rect;
    const scrollIntoViewMock = vi.fn();
    (block as any).scrollIntoView = scrollIntoViewMock;

    return { center, protyle, wysiwyg, block, editable, attr, scrollIntoViewMock };
}

describe("思源本体高频功能专项单测（聚焦/嵌入/折叠/转换）", () => {
    let host: BlockActionHost;

    beforeEach(() => {
        closeBlockActionMenu();
        document.body.innerHTML = "";
        vi.clearAllMocks();
        host = {
            i18n: {},
            openCardQuestionDialog: vi.fn(),
            openDeckPicker: vi.fn(),
            makeClozeCard: vi.fn(),
            openOcclusionFlow: vi.fn(),
            addInboxItems: vi.fn(),
            removeCardsFromDeck: vi.fn(),
            addDocToReview: vi.fn(),
            removeDocFromReview: vi.fn(),
        };
    });

    afterEach(() => {
        vi.useRealTimers();
        closeBlockActionMenu();
    });

    it("focus-block 动作调用思源 openFileById 聚焦当前块，并用脱离式 body 浮层高亮且严格 Zero-Touch", async () => {
        vi.useFakeTimers();
        const sendSpy = vi.fn();
        (window as any).siyuan = { ws: { send: sendSpy } };

        const { wysiwyg, block, scrollIntoViewMock } = mountRealisticProtyleTree("b-focus-1", {
            type: "NodeParagraph",
            text: "聚焦不改 DOM 正文",
            withDecoyOverlay: true,
        });
        const initialOuterHtml = wysiwyg.outerHTML;

        const action = BLOCK_ACTIONS.find((a) => a.id === "focus-block")!;
        expect(action).toBeTruthy();

        await executeBlockAction(action, "b-focus-1", host);

        expect(sendSpy).toHaveBeenCalledWith("openFileById", { id: "b-focus-1", mode: 0 });
        expect(scrollIntoViewMock).toHaveBeenCalledWith({ behavior: "smooth", block: "center" });
        expect(mockShowMessage).toHaveBeenCalledWith(expect.stringContaining("聚焦沉浸模式"), expect.any(Number), "info");

        // 严禁写入 protyle-wysiwyg--select，编辑器树逐字零变更
        expect(block.classList.contains("protyle-wysiwyg--select")).toBe(false);
        expect(wysiwyg.outerHTML).toBe(initialOuterHtml);

        // 脱离式 body 高亮框必须挂在 document.body 且 pointer-events: none
        const overlays = Array.from(document.body.children).filter(
            (n) => n.getAttribute("data-lv-block-focus-overlay") === "true",
        ) as HTMLElement[];
        expect(overlays).toHaveLength(1);
        const overlay = overlays[0];
        expect(overlay.parentElement).toBe(document.body);
        expect(wysiwyg.contains(overlay)).toBe(false);
        expect(overlay.style.pointerEvents).toBe("none");
        expect(overlay.style.top).toBe("118px");
        expect(overlay.style.left).toBe("44px");
        expect(overlay.style.width).toBe("328px");
        expect(overlay.style.height).toBe("40px");

        // 1200ms 延时回调后，仅清理 body 直系浮层，编辑器树（含内部同 ID 节点）依然逐字零变更
        await vi.advanceTimersByTimeAsync(1250);
        expect(overlay.isConnected).toBe(false);
        expect(wysiwyg.outerHTML).toBe(initialOuterHtml);

        // 再次触发后，scroll 事件也应提前安全移除 body 浮层
        await executeBlockAction(action, "b-focus-1", host);
        const overlayOnScroll = Array.from(document.body.children).find(
            (n) => n.getAttribute("data-lv-block-focus-overlay") === "true",
        ) as HTMLElement;
        expect(overlayOnScroll).toBeTruthy();
        window.dispatchEvent(new Event("scroll"));
        expect(overlayOnScroll.isConnected).toBe(false);
        expect(wysiwyg.outerHTML).toBe(initialOuterHtml);
    });

    it("copy-embed-ref 单块生成 {{id}} 动态嵌入语法，多选模式输出多行嵌入", async () => {
        const writeSpy = vi.fn().mockResolvedValue(undefined);
        try {
            Object.defineProperty(navigator, "clipboard", {
                value: { writeText: writeSpy },
                configurable: true,
            });
        } catch {
            (navigator as any).clipboard.writeText = writeSpy;
        }

        const action = BLOCK_ACTIONS.find((a) => a.id === "copy-embed-ref")!;
        expect(action).toBeTruthy();

        // 1. 单块模式
        await executeBlockAction(action, "b-single-embed", host);
        expect(writeSpy).toHaveBeenCalledWith("{{b-single-embed}}");
        expect(mockShowMessage).toHaveBeenCalledWith(expect.stringContaining("已复制嵌入块语法"), expect.any(Number), "info");

        // 2. 批量多选模式
        writeSpy.mockClear();
        await executeBlockAction(action, "b-single-embed", host, ["b-emb-1", "b-emb-2"]);
        expect(writeSpy).toHaveBeenCalledWith("{{b-emb-1}}\n{{b-emb-2}}");
        expect(mockShowMessage).toHaveBeenCalledWith(expect.stringContaining("已批量复制 2 个嵌入块引用"), expect.any(Number), "info");
    });

    it("toggle-fold-block 仅调用内核 /api/attr/setBlockAttrs 切换 fold，严格禁止改写块 DOM 属性或类名", async () => {
        mockSetBlockAttrs.mockResolvedValue({});
        const action = BLOCK_ACTIONS.find((a) => a.id === "toggle-fold-block")!;
        expect(action).toBeTruthy();

        // 1. 展开态 (data-fold="0") -> 内核写入 { fold: "1" }，DOM 逐字不变
        const tree1 = mountRealisticProtyleTree("b-fold-test-1", {
            type: "NodeHeading",
            subtype: "h2",
            dataFold: "0",
            text: "待折叠标题",
        });
        const snap1 = tree1.wysiwyg.outerHTML;
        await executeBlockAction(action, "b-fold-test-1", host);
        expect(mockSetBlockAttrs).toHaveBeenCalledWith("b-fold-test-1", { fold: "1" });
        expect(mockShowMessage).toHaveBeenCalledWith("已收起当前分支", expect.any(Number), "info");
        expect(tree1.block.getAttribute("data-fold")).toBe("0");
        expect(tree1.block.hasAttribute("fold")).toBe(false);
        expect(tree1.block.classList.contains("protyle-wysiwyg--fold")).toBe(false);
        expect(tree1.wysiwyg.outerHTML).toBe(snap1);

        // 2. 折叠态 (data-fold="1") -> 内核写入 { fold: "0" }，DOM 逐字不变
        mockSetBlockAttrs.mockClear();
        mockShowMessage.mockClear();
        document.body.innerHTML = "";
        const tree2 = mountRealisticProtyleTree("b-fold-test-2", {
            type: "NodeHeading",
            subtype: "h2",
            dataFold: "1",
            text: "已折叠标题",
        });
        const snap2 = tree2.wysiwyg.outerHTML;
        await executeBlockAction(action, "b-fold-test-2", host);
        expect(mockSetBlockAttrs).toHaveBeenCalledWith("b-fold-test-2", { fold: "0" });
        expect(mockShowMessage).toHaveBeenCalledWith("已展开当前分支", expect.any(Number), "info");
        expect(tree2.block.getAttribute("data-fold")).toBe("1");
        expect(tree2.wysiwyg.outerHTML).toBe(snap2);
    });

    it("Zero-Touch 集成门禁：置顶快速路径与块操作中心菜单触发聚焦、折叠（含 1200ms 回调）后 .protyle-wysiwyg outerHTML 零变更", async () => {
        vi.useFakeTimers();
        const { lvBlockAssistant } = await import("../src/libs/notice");
        lvBlockAssistant.setEnabled(true);
        mockSetBlockAttrs.mockResolvedValue({});

        const { center, wysiwyg, block, scrollIntoViewMock } = mountRealisticProtyleTree("b-e2e-zt", {
            type: "NodeHeading",
            subtype: "h2",
            dataFold: "0",
            text: "真实编辑器置顶与菜单零触碰验证",
        });
        const initialOuterHtml = wysiwyg.outerHTML;

        const openSiYuanTarget = vi.fn();
        const plugin: any = {
            i18n: {},
            isUnloaded: false,
            isUnloading: false,
            settings: {
                blockActionPreferences: {
                    disabledActionIds: [],
                    pinnedActionIds: ["focus-block", "toggle-fold-block"],
                },
            },
            showNotice: vi.fn(),
            openSiYuanTarget,
        };

        // 强制走本地回退置顶路径（即便无外部 toggle-block-fold 也能完整验证本地执行器零触碰）
        vi.spyOn(lvBlockAssistant, "getActions").mockReturnValue([
            { id: "focus-block", group: "native", label: "聚焦当前块", glyph: "🔍", installed: true, execute: vi.fn() },
            { id: "toggle-fold-block", group: "native", label: "折叠 / 展开子分支", glyph: "📂", installed: true, execute: vi.fn() },
        ] as any);

        const qa = setupEditorQaIntegration(plugin);
        try {
            // 1. 悬停块挂载脱离式胶囊
            block.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
            const pill = document.getElementById(FLOATING_PILL_ID) as HTMLButtonElement;
            expect(pill).toBeTruthy();
            expect(pill.parentElement).toBe(document.body);
            expect(wysiwyg.outerHTML).toBe(initialOuterHtml);

            // 2. 置顶快速路径：点击胶囊内「focus-block」快捷按钮
            const pinnedFocusBtn = pill.querySelector<HTMLButtonElement>('[data-action-id="focus-block"]');
            expect(pinnedFocusBtn).toBeTruthy();
            pinnedFocusBtn!.click();
            await vi.advanceTimersByTimeAsync(20);
            expect(openSiYuanTarget).toHaveBeenCalledWith("b-e2e-zt", true);
            expect(scrollIntoViewMock).toHaveBeenCalled();
            expect(wysiwyg.outerHTML).toBe(initialOuterHtml);

            const bodyOverlay = Array.from(document.body.children).find(
                (n) => n.getAttribute("data-lv-block-focus-overlay") === "true",
            ) as HTMLElement;
            expect(bodyOverlay).toBeTruthy();
            expect(wysiwyg.contains(bodyOverlay)).toBe(false);

            // 延时 1200ms 回调清理脱离式浮层，编辑器树仍逐字不变
            await vi.advanceTimersByTimeAsync(1250);
            expect(bodyOverlay.isConnected).toBe(false);
            expect(wysiwyg.outerHTML).toBe(initialOuterHtml);

            // 3. 置顶快速路径：点击胶囊内「toggle-fold-block」快捷按钮
            const pinnedFoldBtn = pill.querySelector<HTMLButtonElement>('[data-action-id="toggle-fold-block"]');
            expect(pinnedFoldBtn).toBeTruthy();
            pinnedFoldBtn!.click();
            await vi.advanceTimersByTimeAsync(20);
            expect(mockSetBlockAttrs).toHaveBeenCalledWith("b-e2e-zt", { fold: "1" });
            expect(wysiwyg.outerHTML).toBe(initialOuterHtml);

            // 4. 菜单回调路径：打开块操作中心并点击菜单内「focus-block」
            openSiYuanTarget.mockClear();
            await openPluginBlockActionCenter(plugin, "b-e2e-zt", pill);
            const menuFocusBtn = document.querySelector<HTMLButtonElement>('.lv-bam__item[data-action-id="focus-block"]');
            expect(menuFocusBtn).toBeTruthy();
            menuFocusBtn!.click();
            await vi.advanceTimersByTimeAsync(20);
            expect(openSiYuanTarget).toHaveBeenCalledWith("b-e2e-zt", true);
            expect(wysiwyg.outerHTML).toBe(initialOuterHtml);

            await vi.advanceTimersByTimeAsync(1250);
            expect(wysiwyg.outerHTML).toBe(initialOuterHtml);
        } finally {
            qa.dispose();
            center.remove();
        }
    });

    it("morph-block-type 弹出全能块类型选择器并支持无损转换为多种块类型", async () => {
        const pBlock = document.createElement("div");
        pBlock.setAttribute("data-node-id", "b-morph-p");
        pBlock.setAttribute("data-type", "NodeParagraph");
        pBlock.textContent = "测试段落文本";
        document.body.appendChild(pBlock);

        mockUpdateBlock.mockResolvedValue({});

        const action = BLOCK_ACTIONS.find((a) => a.id === "morph-block-type")!;
        expect(action).toBeTruthy();

        // 1. 交互触发：弹出块类型选择器浮层
        await executeBlockAction(action, "b-morph-p", host);
        const picker = document.querySelector(".lv-block-type-picker");
        expect(picker).toBeTruthy();
        expect(picker?.textContent).toContain("转换块类型");

        // 验证弹层中展示了丰富的块类型（标题、待办、列表、引述、代码等）
        const taskOption = document.querySelector<HTMLElement>('[data-morph-type="task"]');
        const h2Option = document.querySelector<HTMLElement>('[data-morph-type="h2"]');
        const quoteOption = document.querySelector<HTMLElement>('[data-morph-type="quote"]');
        expect(taskOption).toBeTruthy();
        expect(h2Option).toBeTruthy();
        expect(quoteOption).toBeTruthy();

        // 2. 点击选择「待办任务」
        taskOption?.click();
        // 等待微任务
        await new Promise((resolve) => setTimeout(resolve, 10));
        expect(mockUpdateBlock).toHaveBeenCalledWith("markdown", "* [ ] 测试段落文本", "b-morph-p");
        expect(mockShowMessage).toHaveBeenCalledWith("已将块转换为【待办任务】", expect.any(Number), "info");

        // 3. 显式目标类型转换：转为二级标题
        mockUpdateBlock.mockClear();
        mockShowMessage.mockClear();
        await executeBlockAction(action, "b-morph-p", host, undefined, undefined, { targetType: "h2" });
        expect(mockUpdateBlock).toHaveBeenCalledWith("markdown", "## 测试段落文本", "b-morph-p");
        expect(mockShowMessage).toHaveBeenCalledWith("已将块转换为【二级标题】", expect.any(Number), "info");

        // 4. 显式目标类型转换：转为引述块
        mockUpdateBlock.mockClear();
        mockShowMessage.mockClear();
        await executeBlockAction(action, "b-morph-p", host, undefined, undefined, { targetType: "quote" });
        expect(mockUpdateBlock).toHaveBeenCalledWith("markdown", "> 测试段落文本", "b-morph-p");
        expect(mockShowMessage).toHaveBeenCalledWith("已将块转换为【引述高亮】", expect.any(Number), "info");

        // 4.5 显式目标类型转换：转为提示块 (Callout)
        mockUpdateBlock.mockClear();
        mockShowMessage.mockClear();
        await executeBlockAction(action, "b-morph-p", host, undefined, undefined, { targetType: "callout" });
        expect(mockUpdateBlock).toHaveBeenCalledWith("markdown", "> [!NOTE]\n> 测试段落文本", "b-morph-p");
        expect(mockShowMessage).toHaveBeenCalledWith("已将块转换为【提示块】", expect.any(Number), "info");

        // 5. 待办转回普通段落
        mockUpdateBlock.mockClear();
        mockShowMessage.mockClear();
        const tBlock = document.createElement("div");
        tBlock.setAttribute("data-node-id", "b-morph-t");
        tBlock.setAttribute("data-type", "NodeListItem");
        tBlock.setAttribute("data-subtype", "t");
        tBlock.textContent = "* [ ] 待办事项内容";
        document.body.appendChild(tBlock);

        await executeBlockAction(action, "b-morph-t", host, undefined, undefined, { targetType: "paragraph" });
        expect(mockUpdateBlock).toHaveBeenCalledWith("markdown", "待办事项内容", "b-morph-t");
        expect(mockShowMessage).toHaveBeenCalledWith("已将块转换为【普通正文】", expect.any(Number), "info");

        // 6. 属性问答闪卡核心保活：带有 custom-riff-title 时转换后完整恢复属性
        mockUpdateBlock.mockClear();
        mockSetBlockAttrs.mockClear();
        const qaBlock = document.createElement("div");
        qaBlock.setAttribute("data-node-id", "b-morph-qa");
        qaBlock.setAttribute("data-type", "NodeParagraph");
        qaBlock.setAttribute("custom-riff-title", "光合作用的核心反应物？");
        qaBlock.setAttribute("custom-riff-answer", "水和二氧化碳");
        qaBlock.textContent = "水和二氧化碳在光能催化下合成有机物";
        document.body.appendChild(qaBlock);

        await executeBlockAction(action, "b-morph-qa", host, undefined, undefined, { targetType: "h1" });
        expect(mockUpdateBlock).toHaveBeenCalledWith("markdown", "# 水和二氧化碳在光能催化下合成有机物", "b-morph-qa");
        expect(mockSetBlockAttrs).toHaveBeenCalledWith("b-morph-qa", expect.objectContaining({
            "custom-riff-title": "光合作用的核心反应物？",
            "custom-riff-answer": "水和二氧化碳"
        }));
    });

    it("buildBlockSnapshot 门禁快照：hasImage 检测块内图片，选区必须归属当前块", async () => {
        // 1. 含图块
        const imgBlock = document.createElement("div");
        imgBlock.setAttribute("data-node-id", "b-img");
        imgBlock.innerHTML = `<img alt="示意图">配图说明文字`;
        document.body.appendChild(imgBlock);
        const snapImg = await buildBlockSnapshot("b-img");
        expect(snapImg.hasImage).toBe(true);
        expect(snapImg.hasText).toBe(true);

        // 2. 纯文本块
        const txtBlock = document.createElement("div");
        txtBlock.setAttribute("data-node-id", "b-txt");
        txtBlock.textContent = "纯文本内容";
        document.body.appendChild(txtBlock);
        const snapTxt = await buildBlockSnapshot("b-txt");
        expect(snapTxt.hasImage).toBe(false);

        // 3. 选区锚定在其它块 → hasSelection 必须为 false（跨块误判防护）
        const otherBlock = document.createElement("div");
        otherBlock.setAttribute("data-node-id", "b-other");
        otherBlock.textContent = "别的块的文字";
        document.body.appendChild(otherBlock);
        const selSpy = vi.spyOn(document, "getSelection");
        selSpy.mockReturnValue({
            rangeCount: 1,
            toString: () => "别的块的文字",
            anchorNode: otherBlock.firstChild,
        } as unknown as Selection);
        const snapCross = await buildBlockSnapshot("b-txt");
        expect(snapCross.hasSelection).toBe(false);

        // 4. 选区锚定在当前块 → hasSelection 为 true
        selSpy.mockReturnValue({
            rangeCount: 1,
            toString: () => "纯文本内容",
            anchorNode: txtBlock.firstChild,
        } as unknown as Selection);
        const snapIn = await buildBlockSnapshot("b-txt");
        expect(snapIn.hasSelection).toBe(true);

        selSpy.mockRestore();
    });

    it("习惯学习挂钩：executeBlockAction 执行动作后本地频次计数递增", async () => {
        resetActionUsage();
        const sendSpy = vi.fn();
        (window as any).siyuan = { ws: { send: sendSpy } };
        const action = BLOCK_ACTIONS.find((a) => a.id === "focus-block")!;
        expect(action).toBeTruthy();

        expect(readActionUsage()["focus-block"] ?? 0).toBe(0);
        await executeBlockAction(action, "b-usage-1", host);
        await executeBlockAction(action, "b-usage-2", host);
        expect(readActionUsage()["focus-block"]).toBe(2);
        resetActionUsage();
    });
});
