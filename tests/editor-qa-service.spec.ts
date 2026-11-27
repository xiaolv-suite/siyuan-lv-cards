import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
    decorateEditorBlock,
    unmountFloatingPill,
    suppressCapsuleAfterBlockDelete,
    startEditorQaService,
    setActiveSelectedBlock,
    getActiveSelectedBlock,
    FLOATING_PILL_ID,
} from "../src/core/editor-qa-service";
import { buildBlockActionMenu, resolveBlockActions } from "../src/core/block-actions";
import { openBlockActionMenu, closeBlockActionMenu } from "../src/ui/block-action-menu";

function mockVisibleRect(el: HTMLElement, overrides: Partial<DOMRect> = {}): void {
    const rect: DOMRect = {
        top: 120,
        left: 60,
        right: 660,
        bottom: 160,
        width: 600,
        height: 40,
        x: 60,
        y: 120,
        toJSON: () => ({}),
        ...overrides,
    };
    el.getBoundingClientRect = () => rect;
}

function createWysiwygBlock(id: string, opts: { isCard?: boolean; title?: string; text?: string; type?: string; withAttr?: boolean } = {}) {
    const wysiwyg = document.createElement("div");
    wysiwyg.className = "protyle-wysiwyg";
    document.body.appendChild(wysiwyg);

    const block = document.createElement("div");
    block.setAttribute("data-node-id", id);
    block.setAttribute("data-type", opts.type ?? "NodeParagraph");
    if (opts.isCard) block.setAttribute("custom-riff-decks", "deck-1");
    if (opts.title) block.setAttribute("custom-riff-title", opts.title);

    const content = document.createElement("div");
    content.contentEditable = "true";
    content.textContent = opts.text ?? "测试正文段落内容。";
    block.appendChild(content);

    const attr = document.createElement("div");
    attr.className = "protyle-attr";
    if (opts.withAttr !== false) {
        block.appendChild(attr);
    }

    mockVisibleRect(block);
    wysiwyg.appendChild(block);
    return { wysiwyg, block, content, attr };
}

describe("editor-qa-service 零侵入脱离式浮动胶囊编辑器服务", () => {
    beforeEach(() => {
        vi.useFakeTimers();
        closeBlockActionMenu();
        document.body.innerHTML = "";
        setActiveSelectedBlock(null);
        vi.clearAllMocks();
    });

    afterEach(() => {
        closeBlockActionMenu();
        vi.useRealTimers();
    });

    it("为包含 custom-riff-title 的闪卡块挂载脱离式浮动胶囊，且对 .protyle-wysiwyg 保持绝对 0 DOM 写入", () => {
        const { wysiwyg, block, content, attr } = createWysiwygBlock("b-101", {
            isCard: true,
            title: "什么是二分查找？",
            text: "在有序数组中折半查找目标值的算法。",
        });

        const onEdit = vi.fn();
        expect(decorateEditorBlock(block, onEdit)).toBe(true);

        // 绝对零侵入：绝不写入 data-custom-title、data-lv-*、lv-attr-has-* 或往 .protyle-attr 塞子元素
        expect(content.hasAttribute("data-custom-title")).toBe(false);
        expect(block.hasAttribute("data-custom-title")).toBe(false);
        expect(block.hasAttribute("data-lv-decorated")).toBe(false);
        expect(block.hasAttribute("data-lv-selected")).toBe(false);
        expect(attr.className).toBe("protyle-attr");
        expect(attr.childElementCount).toBe(0);

        // 胶囊严格挂载在 document.body，位于 .protyle-wysiwyg 之外
        const pill = document.getElementById(FLOATING_PILL_ID) as HTMLButtonElement;
        expect(pill).toBeTruthy();
        expect(pill.parentElement).toBe(document.body);
        expect(wysiwyg.contains(pill)).toBe(false);
        expect(pill.classList.contains("lv-card-badge-pill")).toBe(true);
        expect(pill.classList.contains("lv-card-badge-pill--card")).toBe(true);
        expect(pill.classList.contains("lv-cards-attr-edit-btn")).toBe(false);
        expect(pill.getAttribute("data-block-id")).toBe("b-101");
        expect(pill.getAttribute("data-lv-card-attr-btn")).toBe("1");
        expect(pill.querySelector("svg")).toBeTruthy();
        expect(pill.textContent).toContain("闪卡 #1");
        expect(pill.style.transform).toMatch(/^translate3d\(\d+px,\s*\d+px,\s*0\)$/);

        // 点击胶囊触发编辑回调
        pill.click();
        vi.advanceTimersByTime(60);
        expect(onEdit).toHaveBeenCalledWith("b-101");
    });

    it("普通块（无闪卡属性）在 document.body 挂载脱离式普通块胶囊，且 .protyle-attr 保持纯净", () => {
        const { wysiwyg, block, attr } = createWysiwygBlock("b-plain");

        const onEdit = vi.fn();
        expect(decorateEditorBlock(block, onEdit)).toBe(true);

        expect(attr.className).toBe("protyle-attr");
        expect(attr.childElementCount).toBe(0);

        const pill = document.getElementById(FLOATING_PILL_ID) as HTMLButtonElement;
        expect(pill).toBeTruthy();
        expect(pill.parentElement).toBe(document.body);
        expect(wysiwyg.contains(pill)).toBe(false);
        expect(pill.classList.contains("lv-card-badge-pill--ordinary")).toBe(true);
        expect(pill.classList.contains("lv-cards-attr-edit-btn")).toBe(false);
        expect(pill.textContent).toContain("块助手");

        pill.click();
        vi.advanceTimersByTime(60);
        expect(onEdit).toHaveBeenCalledWith("b-plain");
    });

    it("代码块（NodeCodeBlock）脱离式胶囊自适应展示「代码助手」", () => {
        const { block, content, attr } = createWysiwygBlock("b-code", {
            type: "NodeCodeBlock",
            text: "const x = 42;",
        });
        content.className = "code-block";

        expect(decorateEditorBlock(block, vi.fn())).toBe(true);
        expect(attr.childElementCount).toBe(0);

        const pill = document.getElementById(FLOATING_PILL_ID) as HTMLButtonElement;
        expect(pill).toBeTruthy();
        expect(pill.textContent).toContain("代码助手");
        expect(pill.getAttribute("data-block-kind")).toBe("code");
    });

    it("Zero-Touch 负门禁全生命周期：启动初始化 + 悬浮挂载 + 卸载 + 禁用清理 + dispose() 对编辑器树保持 100% 逐字不变，仅清理 document.body 脱离式门户", () => {
        const snapshotDomState = (el: HTMLElement) => ({
            className: el.className,
            attrs: Array.from(el.attributes)
                .map((a) => `${a.name}=${a.value}`)
                .sort(),
            innerHTML: el.innerHTML,
        });

        const { wysiwyg, block, content, attr } = createWysiwygBlock("b-zerotouch-life", {
            isCard: true,
            title: "零侵入门禁问题",
            text: "用户笔记正文绝不能被改写",
        });

        // 在编辑器各层节点上故意预置任意类名、属性与子节点，严禁插件清理或修改它们
        content.classList.add("user-content-cls", "lv-custom-user-mark");
        content.setAttribute("data-custom-title", "旧问题");
        content.setAttribute("data-arbitrary-keep", "keep-1");
        const contentChild = document.createElement("span");
        contentChild.className = "lv-card-badge-pill";
        contentChild.textContent = "正文内同名节点禁止误删";
        content.appendChild(contentChild);

        block.setAttribute("data-lv-decorated", "true");
        block.setAttribute("data-lv-selected", "true");
        block.setAttribute("data-lv-bam-active", "true");
        block.setAttribute("data-arbitrary-block", "keep-2");
        block.classList.add("lv-block-bam-open", "user-block-cls");

        attr.classList.add("lv-attr-has-pill", "lv-attr-has-ordinary-pill", "user-attr-cls");
        attr.setAttribute("data-arbitrary-attr", "keep-3");
        const nestedAttrPill = document.createElement("button");
        nestedAttrPill.className = "lv-card-badge-pill";
        nestedAttrPill.textContent = "属性栏内遗留节点禁止误删";
        attr.appendChild(nestedAttrPill);

        const initialWysiwyg = snapshotDomState(wysiwyg);
        const initialBlock = snapshotDomState(block);
        const initialContent = snapshotDomState(content);
        const initialAttr = snapshotDomState(attr);

        const assertEditorUnchanged = () => {
            expect(snapshotDomState(block)).toEqual(initialBlock);
            expect(snapshotDomState(content)).toEqual(initialContent);
            expect(snapshotDomState(attr)).toEqual(initialAttr);
            expect(snapshotDomState(wysiwyg)).toEqual(initialWysiwyg);
        };

        // 预置挂载在 document.body 上的脱离式插件门户残留，验证启动时仅清理它们
        const orphanBodyPill = document.createElement("button");
        orphanBodyPill.id = FLOATING_PILL_ID;
        orphanBodyPill.className = "lv-card-badge-pill";
        document.body.appendChild(orphanBodyPill);

        const orphanBam = document.createElement("div");
        orphanBam.className = "lv-bam";
        document.body.appendChild(orphanBam);

        const orphanMask = document.createElement("div");
        orphanMask.className = "lv-bam-mobile-mask";
        document.body.appendChild(orphanMask);

        let enabled = true;
        const onDisableCleanup = vi.fn();

        // 1. 启动初始化
        const svc = startEditorQaService({
            onEditQuestion: vi.fn(),
            onOpenBlockActions: vi.fn(),
            isEnabled: () => enabled,
            onDisableCleanup,
        });
        expect(orphanBodyPill.isConnected).toBe(false);
        expect(orphanBam.isConnected).toBe(false);
        expect(orphanMask.isConnected).toBe(false);
        assertEditorUnchanged();

        // 2. 悬浮挂载 + 卸载
        block.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
        const livePill = document.getElementById(FLOATING_PILL_ID);
        expect(livePill).toBeTruthy();
        expect(livePill?.parentElement).toBe(document.body);
        expect(wysiwyg.contains(livePill)).toBe(false);
        assertEditorUnchanged();

        unmountFloatingPill(true);
        expect(document.getElementById(FLOATING_PILL_ID)).toBeNull();
        assertEditorUnchanged();

        // 3. 禁用清理
        block.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
        expect(document.getElementById(FLOATING_PILL_ID)).toBeTruthy();
        const extraDetachedPill = document.createElement("div");
        extraDetachedPill.className = "lv-card-badge-pill";
        document.body.appendChild(extraDetachedPill);
        const extraBam = document.createElement("div");
        extraBam.className = "lv-bam";
        document.body.appendChild(extraBam);
        const extraMask = document.createElement("div");
        extraMask.className = "lv-bam__mobile-mask";
        document.body.appendChild(extraMask);

        enabled = false;
        window.dispatchEvent(new Event("lv-block-assistant-enabled-changed"));
        expect(onDisableCleanup).toHaveBeenCalledTimes(1);
        expect(document.getElementById(FLOATING_PILL_ID)).toBeNull();
        expect(extraDetachedPill.isConnected).toBe(false);
        expect(extraBam.isConnected).toBe(false);
        expect(extraMask.isConnected).toBe(false);
        assertEditorUnchanged();

        // 4. 恢复启用挂载后执行 dispose()
        enabled = true;
        window.dispatchEvent(new Event("lv-block-assistant-enabled-changed"));
        block.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
        expect(document.getElementById(FLOATING_PILL_ID)).toBeTruthy();
        const disposeDetachedBam = document.createElement("div");
        disposeDetachedBam.className = "lv-bam";
        document.body.appendChild(disposeDetachedBam);

        svc.dispose();
        expect(document.getElementById(FLOATING_PILL_ID)).toBeNull();
        expect(disposeDetachedBam.isConnected).toBe(false);
        assertEditorUnchanged();
    });

    it("不可见/隐藏/零尺寸/视口外/断连块严格拒绝挂载，动作执行前复验失效即刻卸载", () => {
        const { block } = createWysiwygBlock("b-vis", { withAttr: false });
        const onMore = vi.fn();

        // 1. 零尺寸块（width: 0, height: 0）拒绝挂载
        mockVisibleRect(block, { width: 0, height: 0 });
        expect(decorateEditorBlock(block, vi.fn(), onMore)).toBe(false);
        expect(document.getElementById(FLOATING_PILL_ID)).toBeNull();

        // 2. .fn__none 隐藏容器内拒绝挂载
        mockVisibleRect(block, { width: 500, height: 36 });
        block.parentElement!.classList.add("fn__none");
        expect(decorateEditorBlock(block, vi.fn(), onMore)).toBe(false);
        expect(document.getElementById(FLOATING_PILL_ID)).toBeNull();
        block.parentElement!.classList.remove("fn__none");

        // 3. 视口外块拒绝挂载
        mockVisibleRect(block, { top: -120, bottom: -80, width: 500, height: 40 });
        expect(decorateEditorBlock(block, vi.fn(), onMore)).toBe(false);
        expect(document.getElementById(FLOATING_PILL_ID)).toBeNull();

        // 4. 恢复可见后（即使没有 .protyle-attr 也能独立挂载），随后块变为隐藏则点击动作被拦截且胶囊自卸
        mockVisibleRect(block, { top: 120, bottom: 160, width: 500, height: 40 });
        expect(decorateEditorBlock(block, vi.fn(), onMore)).toBe(true);
        const pill = document.getElementById(FLOATING_PILL_ID)!;
        expect(pill).toBeTruthy();

        block.classList.add("fn__none");
        pill.click();
        expect(onMore).not.toHaveBeenCalled();
        expect(document.getElementById(FLOATING_PILL_ID)).toBeNull();
    });

    it("startEditorQaService 响应 flashcard-title-edit 事件并干净销毁", () => {
        const onEdit = vi.fn();
        const service = startEditorQaService({ onEditQuestion: onEdit });

        document.dispatchEvent(new CustomEvent("flashcard-title-edit", {
            detail: { blockId: "block-999" },
        }));
        expect(onEdit).toHaveBeenCalledWith("block-999");

        service.dispose();
        document.dispatchEvent(new CustomEvent("flashcard-title-edit", {
            detail: { blockId: "block-888" },
        }));
        expect(onEdit).not.toHaveBeenCalledWith("block-888");
    });

    it("触屏路径（移动端无 hover 语义）：touchstart 不闪现，轻触 touchend 在 document.body 挂载脱离式胶囊，滑动 touchmove > 8px 抑制挂载", () => {
        (window as any).ontouchstart = null;
        const service = startEditorQaService({ onEditQuestion: vi.fn(), onOpenBlockActions: vi.fn() });

        const { wysiwyg, block, content, attr } = createWysiwygBlock("b-touch");
        // touchstart 滑屏不闪现挂载
        content.dispatchEvent(new TouchEvent("touchstart", { bubbles: true, touches: [{ clientX: 10, clientY: 10 } as any] }));
        expect(document.getElementById(FLOATING_PILL_ID)).toBeNull();

        // 无位移轻触结束 touchend 才挂载脱离式胶囊
        content.dispatchEvent(new TouchEvent("touchend", { bubbles: true }));

        const pill = document.getElementById(FLOATING_PILL_ID) as HTMLButtonElement;
        expect(pill).toBeTruthy();
        expect(pill.parentElement).toBe(document.body);
        expect(wysiwyg.contains(pill)).toBe(false);
        expect(pill.textContent).toContain("块助手");
        expect(block.hasAttribute("data-lv-decorated")).toBe(false);
        expect(block.hasAttribute("data-lv-selected")).toBe(false);
        expect(attr.childElementCount).toBe(0);

        // 移动端滑动手势 touchmove 立即卸载脱离式胶囊，且随后的 touchend 不再误挂载
        document.dispatchEvent(new TouchEvent("touchmove", { bubbles: true, touches: [{ clientX: 10, clientY: 40 } as any] }));
        expect(document.getElementById(FLOATING_PILL_ID)).toBeNull();
        content.dispatchEvent(new TouchEvent("touchend", { bubbles: true }));
        expect(document.getElementById(FLOATING_PILL_ID)).toBeNull();

        // 再次轻触挂载，销毁后一并清理
        content.dispatchEvent(new TouchEvent("touchstart", { bubbles: true, touches: [{ clientX: 10, clientY: 10 } as any] }));
        content.dispatchEvent(new TouchEvent("touchend", { bubbles: true }));
        expect(document.getElementById(FLOATING_PILL_ID)).toBeTruthy();
        service.dispose();
        expect(document.getElementById(FLOATING_PILL_ID)).toBeNull();
        delete (window as any).ontouchstart;
    });

    it("传入 onOpenBlockActions 时胶囊整体单击直接展开下拉菜单，双击默认快捷转换块类型", () => {
        const { block } = createWysiwygBlock("b-more");

        const onEdit = vi.fn();
        const onMore = vi.fn();
        const onRun = vi.fn();
        decorateEditorBlock(block, onEdit, onMore, undefined, onRun);

        const pill = document.getElementById(FLOATING_PILL_ID) as HTMLElement;
        const more = pill.querySelector(".lv-card-badge-pill__more") as HTMLElement;
        expect(more).toBeTruthy();
        expect(more.textContent).toBe("▾");

        pill.click();
        vi.advanceTimersByTime(80);
        expect(onMore).toHaveBeenCalledWith("b-more", pill);
        expect(onEdit).not.toHaveBeenCalled();

        onMore.mockClear();
        pill.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
        expect(onRun).toHaveBeenCalledWith("morph-block-type", "b-more", pill);
    });

    it("未传入 onOpenBlockActions 时保持纯编辑按钮形态（向后兼容）", () => {
        const { block } = createWysiwygBlock("b-nomore");

        decorateEditorBlock(block, vi.fn());
        const pill = document.getElementById(FLOATING_PILL_ID) as HTMLElement;
        expect(pill).toBeTruthy();
        expect(pill.querySelector(".lv-card-badge-pill__more")).toBeNull();
        expect(pill.querySelector(".lv-card-badge-pill__divider")).toBeNull();
    });

    it("回调在后续调用中补上时，复用已有脱离胶囊也能补渲染 ▾ 并生效", () => {
        const { block } = createWysiwygBlock("b-upgrade");

        decorateEditorBlock(block, vi.fn());
        const pill = document.getElementById(FLOATING_PILL_ID) as HTMLElement;
        expect(pill.querySelector(".lv-card-badge-pill__more")).toBeNull();

        const onMore = vi.fn();
        decorateEditorBlock(block, vi.fn(), onMore);
        const more = pill.querySelector(".lv-card-badge-pill__more") as HTMLElement;
        expect(more).toBeTruthy();

        more.click();
        expect(onMore).toHaveBeenCalledWith("b-upgrade", pill);
    });

    it("移动端选中块激活逻辑：setActiveSelectedBlock 仅在内存中跟踪活跃块，绝不写入 data-lv-selected", () => {
        const blockA = document.createElement("div");
        blockA.setAttribute("data-node-id", "b-a");
        document.body.appendChild(blockA);

        const blockB = document.createElement("div");
        blockB.setAttribute("data-node-id", "b-b");
        document.body.appendChild(blockB);

        setActiveSelectedBlock(blockA);
        expect(getActiveSelectedBlock()).toBe(blockA);
        expect(blockA.hasAttribute("data-lv-selected")).toBe(false);

        setActiveSelectedBlock(blockB);
        expect(getActiveSelectedBlock()).toBe(blockB);
        expect(blockA.hasAttribute("data-lv-selected")).toBe(false);
        expect(blockB.hasAttribute("data-lv-selected")).toBe(false);

        setActiveSelectedBlock(null);
        expect(getActiveSelectedBlock()).toBeNull();
    });

    it("触屏与焦点联动：轻触块更新内存选中态且不写 DOM 属性，点击空白时清除", () => {
        (window as any).ontouchstart = null;
        const service = startEditorQaService({ onEditQuestion: vi.fn() });

        const { block, content } = createWysiwygBlock("b-focus-test");
        content.dispatchEvent(new Event("touchstart", { bubbles: true }));
        content.dispatchEvent(new Event("touchend", { bubbles: true }));
        expect(getActiveSelectedBlock()).toBe(block);
        expect(block.hasAttribute("data-lv-selected")).toBe(false);
        expect(document.getElementById(FLOATING_PILL_ID)).toBeTruthy();

        const blank = document.createElement("div");
        document.body.appendChild(blank);
        blank.dispatchEvent(new Event("touchstart", { bubbles: true }));
        expect(getActiveSelectedBlock()).toBeNull();
        expect(document.getElementById(FLOATING_PILL_ID)).toBeNull();

        service.dispose();
        delete (window as any).ontouchstart;
    });

    it("Zero-Touch 铁律：普通块与闪卡块悬停后 .protyle-attr 保持 0 注入 0 改类，胶囊挂载于 document.body", () => {
        const wysiwyg = document.createElement("div");
        wysiwyg.className = "protyle-wysiwyg";
        document.body.appendChild(wysiwyg);

        const cardBlock = document.createElement("div");
        cardBlock.setAttribute("data-node-id", "b-cls-card");
        cardBlock.setAttribute("data-type", "NodeParagraph");
        cardBlock.setAttribute("custom-riff-decks", "deck-1");
        cardBlock.setAttribute("custom-riff-title", "提问标题");
        const cardContent = document.createElement("div");
        cardContent.contentEditable = "true";
        cardContent.textContent = "闪卡正文";
        const cardAttr = document.createElement("div");
        cardAttr.className = "protyle-attr";
        cardBlock.append(cardContent, cardAttr);
        mockVisibleRect(cardBlock, { top: 80, bottom: 120 });
        wysiwyg.appendChild(cardBlock);

        const ordBlock = document.createElement("div");
        ordBlock.setAttribute("data-node-id", "b-cls-ord");
        ordBlock.setAttribute("data-type", "NodeParagraph");
        const ordContent = document.createElement("div");
        ordContent.contentEditable = "true";
        ordContent.textContent = "普通正文";
        const ordAttr = document.createElement("div");
        ordAttr.className = "protyle-attr";
        ordBlock.append(ordContent, ordAttr);
        mockVisibleRect(ordBlock, { top: 140, bottom: 180 });
        wysiwyg.appendChild(ordBlock);

        const service = startEditorQaService({ onEditQuestion: vi.fn(), onOpenBlockActions: vi.fn() });

        // 1. 悬浮闪卡块
        cardBlock.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
        let pill = document.getElementById(FLOATING_PILL_ID)!;
        expect(pill).toBeTruthy();
        expect(pill.parentElement).toBe(document.body);
        expect(wysiwyg.contains(pill)).toBe(false);
        expect(pill.classList.contains("lv-card-badge-pill--card")).toBe(true);
        expect(cardAttr.className).toBe("protyle-attr");
        expect(cardAttr.childElementCount).toBe(0);
        expect(cardContent.hasAttribute("data-custom-title")).toBe(false);
        expect(cardBlock.hasAttribute("data-lv-decorated")).toBe(false);

        // 2. 切换到普通块：同一浮动胶囊复用更新，且两个块均 0 污染
        ordBlock.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
        pill = document.getElementById(FLOATING_PILL_ID)!;
        expect(pill.classList.contains("lv-card-badge-pill--ordinary")).toBe(true);
        expect(pill.getAttribute("data-block-id")).toBe("b-cls-ord");
        expect(ordAttr.className).toBe("protyle-attr");
        expect(ordAttr.childElementCount).toBe(0);
        expect(ordBlock.hasAttribute("data-lv-decorated")).toBe(false);
        expect(wysiwyg.querySelectorAll(".lv-card-badge-pill")).toHaveLength(0);

        // 3. 离开编辑器区域：浮动胶囊立即卸载归零
        document.body.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
        expect(document.getElementById(FLOATING_PILL_ID)).toBeNull();

        service.dispose();
    });

    it("删块 / 编辑 / 输入法 / 剪切粘贴 / 滚屏 / 缩放瞬时隐藏浮动胶囊，菜单内滚动不误伤，mousedown 保选区", () => {
        const { block, content } = createWysiwygBlock("b-hide-events");
        const onRun = vi.fn();
        const service = startEditorQaService({
            onEditQuestion: vi.fn(),
            onOpenBlockActions: vi.fn(),
            getPinnedActions: () => [{ id: "copy-block-ref", glyph: "🔗", label: "复制引用" }],
            onRunAction: onRun,
        });

        const ensureMounted = () => {
            vi.advanceTimersByTime(600);
            block.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
            expect(document.getElementById(FLOATING_PILL_ID)).toBeTruthy();
        };

        // Backspace / Delete / Enter / Escape / beforeinput / compositionstart / cut / paste
        for (const fire of [
            () => content.dispatchEvent(new KeyboardEvent("keydown", { key: "Backspace", bubbles: true })),
            () => content.dispatchEvent(new KeyboardEvent("keydown", { key: "Delete", bubbles: true })),
            () => content.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })),
            () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })),
            () => content.dispatchEvent(new Event("beforeinput", { bubbles: true })),
            () => content.dispatchEvent(new Event("compositionstart", { bubbles: true })),
            () => content.dispatchEvent(new Event("cut", { bubbles: true })),
            () => content.dispatchEvent(new Event("paste", { bubbles: true })),
        ]) {
            ensureMounted();
            fire();
            expect(document.getElementById(FLOATING_PILL_ID)).toBeNull();
        }

        // 外部 scroll / resize 立即隐藏
        ensureMounted();
        window.dispatchEvent(new Event("scroll"));
        expect(document.getElementById(FLOATING_PILL_ID)).toBeNull();

        ensureMounted();
        window.dispatchEvent(new Event("resize"));
        expect(document.getElementById(FLOATING_PILL_ID)).toBeNull();

        // .lv-bam 菜单内部滚动不误隐藏胶囊
        ensureMounted();
        const bam = document.createElement("div");
        bam.className = "lv-bam";
        const bamInner = document.createElement("div");
        bam.appendChild(bamInner);
        document.body.appendChild(bam);
        bamInner.dispatchEvent(new Event("scroll", { bubbles: false }));
        expect(document.getElementById(FLOATING_PILL_ID)).toBeTruthy();
        bam.remove();

        // mousedown 必须 preventDefault 保护选区
        const pill = document.getElementById(FLOATING_PILL_ID)!;
        const mdEvt = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
        pill.dispatchEvent(mdEvt);
        expect(mdEvt.defaultPrevented).toBe(true);

        const qBtn = pill.querySelector(".lv-card-badge-pill__quick-btn")!;
        const qMdEvt = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
        qBtn.dispatchEvent(qMdEvt);
        expect(qMdEvt.defaultPrevented).toBe(true);

        service.dispose();
    });

    it("selectionchange 具备 120ms 防抖与同块短路，且打字 500ms 静默窗延后 MO 与选区扫描", async () => {
        const wysiwyg = document.createElement("div");
        wysiwyg.className = "protyle-wysiwyg";
        document.body.appendChild(wysiwyg);

        const makeOrdBlock = (id: string, text: string, top: number) => {
            const b = document.createElement("div");
            b.setAttribute("data-node-id", id);
            b.setAttribute("data-type", "NodeParagraph");
            const p = document.createElement("div");
            p.contentEditable = "true";
            p.textContent = text;
            b.appendChild(p);
            const attr = document.createElement("div");
            attr.className = "protyle-attr";
            b.appendChild(attr);
            mockVisibleRect(b, { top, bottom: top + 36 });
            wysiwyg.appendChild(b);
            return { b, p, attr };
        };

        const b1 = makeOrdBlock("b-sel-1", "第一段文字", 80);
        const b2 = makeOrdBlock("b-sel-2", "第二段文字", 140);

        const service = startEditorQaService({ onEditQuestion: vi.fn() });
        vi.advanceTimersByTime(100);

        const range = document.createRange();
        range.setStart(b1.p.firstChild!, 1);
        range.collapse(true);
        const sel = document.getSelection()!;
        sel.removeAllRanges();
        sel.addRange(range);

        // 连续触发 selectionchange：120ms 窗口内不得提前挂载胶囊
        document.dispatchEvent(new Event("selectionchange"));
        vi.advanceTimersByTime(60);
        document.dispatchEvent(new Event("selectionchange"));
        vi.advanceTimersByTime(60);
        expect(document.getElementById(FLOATING_PILL_ID)).toBeNull();

        // 到达完整 120ms 后挂载到 document.body 并指向 b1
        vi.advanceTimersByTime(60);
        const firstPill = document.getElementById(FLOATING_PILL_ID);
        expect(firstPill).toBeTruthy();
        expect(firstPill?.getAttribute("data-block-id")).toBe("b-sel-1");

        // 同块内继续触发 selectionchange：短路跳过
        const appendSpy = vi.spyOn(document.body, "appendChild");
        document.dispatchEvent(new Event("selectionchange"));
        vi.advanceTimersByTime(130);
        expect(appendSpy).not.toHaveBeenCalled();
        appendSpy.mockRestore();

        // 编辑器内连续打字（keydown + input 激活 500ms 静默窗）：立即隐身
        b1.p.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true }));
        b1.p.dispatchEvent(new Event("input", { bubbles: true }));
        expect(document.getElementById(FLOATING_PILL_ID)).toBeNull();

        const range2 = document.createRange();
        range2.setStart(b2.p.firstChild!, 1);
        range2.collapse(true);
        sel.removeAllRanges();
        sel.addRange(range2);
        document.dispatchEvent(new Event("selectionchange"));

        vi.advanceTimersByTime(300);
        expect(document.getElementById(FLOATING_PILL_ID)).toBeNull();

        // 500ms 打字静默窗结束后自动合并执行并指向 b2
        vi.advanceTimersByTime(250);
        const secondPill = document.getElementById(FLOATING_PILL_ID);
        expect(secondPill).toBeTruthy();
        expect(secondPill?.getAttribute("data-block-id")).toBe("b-sel-2");

        // 打字期间向正文注入纯文本与 <wbr> 碎片，MO 快速剪枝不触发扫描队列
        const queryAllSpy = vi.spyOn(document, "querySelectorAll");
        b2.p.appendChild(document.createTextNode("新输入字符"));
        const wbr = document.createElement("wbr");
        b2.p.appendChild(wbr);
        await Promise.resolve();
        vi.advanceTimersByTime(550);
        expect(queryAllSpy).not.toHaveBeenCalled();
        queryAllSpy.mockRestore();

        service.dispose();
    });

    it("胶囊双击尊重共享 LvBlockAssistant.getDoubleClickActionId()（自定义动作 / none 关闭 / 只读守卫）", () => {
        const { block } = createWysiwygBlock("b-dbl-custom");

        const onRun = vi.fn();
        decorateEditorBlock(block, vi.fn(), vi.fn(), undefined, onRun);
        const pill = document.getElementById(FLOATING_PILL_ID) as HTMLElement;

        let mockDblId = "copy-block-ref";
        const prevGlobal = (window as any).LvBlockAssistant;
        (window as any).LvBlockAssistant = {
            getDoubleClickActionId: () => mockDblId,
        };
        try {
            pill.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
            expect(onRun).toHaveBeenCalledTimes(1);
            expect(onRun).toHaveBeenLastCalledWith("copy-block-ref", "b-dbl-custom", pill);

            block.setAttribute("custom-siyuan-readonly", "true");
            onRun.mockClear();
            pill.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
            expect(onRun).toHaveBeenCalledTimes(1);
            expect(onRun).toHaveBeenLastCalledWith("copy-block-ref", "b-dbl-custom", pill);

            mockDblId = "morph-block-type";
            onRun.mockClear();
            pill.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
            expect(onRun).not.toHaveBeenCalled();

            block.removeAttribute("custom-siyuan-readonly");
            mockDblId = "none";
            onRun.mockClear();
            pill.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
            expect(onRun).not.toHaveBeenCalled();
        } finally {
            if (prevGlobal === undefined) delete (window as any).LvBlockAssistant;
            else (window as any).LvBlockAssistant = prevGlobal;
        }
    });

    it("静态负门禁：闪卡生产源码零向 .protyle-attr / [data-node-id] / [contenteditable] 写入或清理禁用类或属性", () => {
        const root = resolve(import.meta.dirname, "..");
        const prodFiles = [
            "src/core/editor-qa-service.ts",
            "src/ui/block-action-menu.ts",
            "src/bootstrap/editor-qa-init.ts",
            "src/bootstrap/editor-menu-listeners.ts",
            "src/bootstrap/ecosystem-setup.ts",
        ];
        for (const rel of prodFiles) {
            const code = readFileSync(resolve(root, rel), "utf8");
            expect(code, `${rel} 不得写入旧污染类名`).not.toMatch(/classList\.add\([^)]*(?:lv-attr-has-pill|lv-attr-has-ordinary-pill|lv-block-bam-open)/);
            expect(code, `${rel} 不得写入旧污染属性`).not.toMatch(/setAttribute\([^)]*(?:data-lv-decorated|data-lv-selected|data-lv-bam-active|data-custom-title)/);
            expect(code, `${rel} 不得查询旧 .protyle-attr 内嵌胶囊`).not.toContain(":scope > .protyle-attr .lv-card-badge-pill");
        }

        const qaServiceCode = readFileSync(resolve(root, "src/core/editor-qa-service.ts"), "utf8");
        expect(qaServiceCode, "editor-qa-service 不得保留 stripLegacyProtylePollution").not.toContain("stripLegacyProtylePollution");
        expect(qaServiceCode, "editor-qa-service 不得移除/清理编辑器旧类名").not.toMatch(/classList\.(?:add|remove|toggle)\([^)]*(?:lv-attr-has-pill|lv-attr-has-ordinary-pill|lv-block-bam-open)/);
        expect(qaServiceCode, "editor-qa-service 不得写入/移除编辑器旧属性").not.toMatch(/(?:setAttribute|removeAttribute)\([^)]*(?:data-lv-decorated|data-lv-selected|data-lv-bam-active|data-custom-title)/);
        expect(qaServiceCode, "editor-qa-service 的清理必须绑定脱离式 body portal 守卫").toContain("isDetachedBodyPortalNode");
    });

    it("兼容 lv-kit 新增 7 项思源原生块操作：菜单渲染保留、delete-block 标红 danger、只读文档精准拦截 6 项写操作", () => {
        const externalNative = [
            { id: "copy-block-content", group: "clipboard" as const, labelKey: "copy-block-content", fallbackLabel: "复制内容", glyph: "📄", readOnlySafe: true },
            { id: "cut-block", group: "native" as const, labelKey: "cut-block", fallbackLabel: "剪切块", glyph: "✂️", mutatesBlock: true, readOnlySafe: false },
            { id: "duplicate-block", group: "native" as const, labelKey: "duplicate-block", fallbackLabel: "制作副本", glyph: "📑", mutatesBlock: true, readOnlySafe: false },
            { id: "insert-block-above", group: "native" as const, labelKey: "insert-block-above", fallbackLabel: "上方插入块", glyph: "⬆️", mutatesBlock: true, readOnlySafe: false },
            { id: "insert-block-below", group: "native" as const, labelKey: "insert-block-below", fallbackLabel: "下方插入块", glyph: "⬇️", mutatesBlock: true, readOnlySafe: false },
            { id: "toggle-block-fold", group: "native" as const, labelKey: "toggle-block-fold", fallbackLabel: "折叠 / 展开", glyph: "📂", mutatesBlock: true, readOnlySafe: false },
            { id: "delete-block", group: "native" as const, labelKey: "delete-block", fallbackLabel: "删除块", glyph: "🗑️", destructive: true, mutatesBlock: true, readOnlySafe: false },
        ];

        // 1. 可编辑块：全部 7 项正常出现在菜单中，且 delete-block 标 .lv-bam__item--danger
        const { block } = createWysiwygBlock("b-native-menu");
        decorateEditorBlock(block, vi.fn(), vi.fn());
        const pill = document.getElementById(FLOATING_PILL_ID)!;

        const sections = buildBlockActionMenu(
            { blockID: "b-native-menu", blockKind: "paragraph", hasText: true, isReadOnly: false },
            {},
            undefined,
            externalNative,
        );
        const renderedIds = sections.flatMap((s) => s.actions.map((a) => a.id));
        for (const ext of externalNative) {
            expect(renderedIds).toContain(ext.id);
        }

        openBlockActionMenu({
            snapshot: { blockID: "b-native-menu", blockKind: "paragraph", hasText: true, isReadOnly: false },
            presence: {},
            externalActions: externalNative,
            onAction: vi.fn(),
            anchor: pill,
        });
        const deleteBtn = document.querySelector('.lv-bam__item[data-action-id="delete-block"]');
        expect(deleteBtn).toBeTruthy();
        expect(deleteBtn?.classList.contains("lv-bam__item--danger")).toBe(true);
        // 菜单打开不得往 block 写入污染标记
        expect(block.hasAttribute("data-lv-bam-active")).toBe(false);
        expect(block.classList.contains("lv-block-bam-open")).toBe(false);

        // 2. 只读文档：copy-block-content 放行，其余 6 项写操作全部拦截
        const readonlyIds = resolveBlockActions(
            { blockID: "b-ro", blockKind: "paragraph", hasText: true, isReadOnly: true },
            {},
            undefined,
            undefined,
            externalNative,
        ).map((a) => a.id);
        expect(readonlyIds).toContain("copy-block-content");
        expect(readonlyIds).not.toContain("cut-block");
        expect(readonlyIds).not.toContain("duplicate-block");
        expect(readonlyIds).not.toContain("insert-block-above");
        expect(readonlyIds).not.toContain("insert-block-below");
        expect(readonlyIds).not.toContain("toggle-block-fold");
        expect(readonlyIds).not.toContain("delete-block");
    });

    it("捕获阶段监听 keydown：即便 Protyle 子节点对 Backspace / Ctrl+Z 调用 stopPropagation()，浮动胶囊仍立即卸载", () => {
        const { block, content } = createWysiwygBlock("b-stop-prop");
        const svc = startEditorQaService({
            onEditQuestion: vi.fn(),
            onOpenBlockActions: vi.fn(),
        });

        // 子节点拦截冒泡（模拟思源 Protyle Backspace 合并块 / 快捷键撤销）
        content.addEventListener("keydown", (e) => {
            e.stopPropagation();
        });

        block.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
        expect(document.getElementById(FLOATING_PILL_ID)).toBeTruthy();

        content.dispatchEvent(new KeyboardEvent("keydown", { key: "Backspace", bubbles: true }));
        expect(document.getElementById(FLOATING_PILL_ID)).toBeNull();

        // 等待静默期后再次挂载，验证 Ctrl+Z 同样在捕获阶段立即卸载
        vi.useFakeTimers();
        try {
            vi.advanceTimersByTime(600);
            block.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
            expect(document.getElementById(FLOATING_PILL_ID)).toBeTruthy();

            content.dispatchEvent(new KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true }));
            expect(document.getElementById(FLOATING_PILL_ID)).toBeNull();
        } finally {
            vi.useRealTimers();
            svc.dispose();
        }
    });

    it("suppressCapsuleAfterBlockDelete 立即卸载胶囊并在静默窗口内阻断 focusin/selectionchange 误复现", () => {
        const { block, content } = createWysiwygBlock("b-del-quiet");
        const { block: nextBlock, content: nextContent } = createWysiwygBlock("b-del-next");
        const svc = startEditorQaService({
            onEditQuestion: vi.fn(),
            onOpenBlockActions: vi.fn(),
        });
        try {
            block.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
            expect(document.getElementById(FLOATING_PILL_ID)).toBeTruthy();

            suppressCapsuleAfterBlockDelete(900);
            expect(document.getElementById(FLOATING_PILL_ID)).toBeNull();

            // 删块后宿主立即把焦点移到下一块，静默期内绝不回弹胶囊
            nextContent.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
            expect(document.getElementById(FLOATING_PILL_ID)).toBeNull();
        } finally {
            svc.dispose();
        }
    });
});
