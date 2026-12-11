/**
 * WO-11 ③：废弃 execCommand 的划词挖空（Selection/Range 原生实现）。
 *
 * 验收要点：
 *  · 只把选中的文字包成 ==文本==，正文其它内容一个字符都不动；
 *  · 全程不调用 document.execCommand（旧 API 已废弃且行为不可控）；
 *  · 取消/校验失败/写入失败一律 0 残留：DOM 与 Markdown 保持原样，不产生空卡；
 *  · 回滚按原结构还原（行内标记不丢），并派发 input 让内核把回滚也落盘。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
    applyClozeWrap,
    planClozeWrap,
    revertClozeWrap,
} from "@/bootstrap/editor-qa-init";

const BLOCK_A = "20260101120000-aaaaaaa";
const BLOCK_B = "20260101120001-bbbbbbb";

function mountEditor(inner: string): { root: HTMLElement; block: HTMLElement } {
    document.body.innerHTML = `
        <div class="protyle-wysiwyg" contenteditable="true">
            <div data-node-id="${BLOCK_A}" data-type="p">${inner}</div>
            <div data-node-id="${BLOCK_B}" data-type="p">第二块文本</div>
        </div>`;
    const root = document.querySelector(".protyle-wysiwyg") as HTMLElement;
    const block = document.querySelector(`[data-node-id="${BLOCK_A}"]`) as HTMLElement;
    return { root, block };
}

/** 在 block 的第一个文本节点里选中 [start, end) */
function selectIn(block: HTMLElement, start: number, end: number, nodeIndex = 0): Range {
    const textNode = [...block.childNodes].filter(n => n.nodeType === Node.TEXT_NODE)[nodeIndex] as Text;
    const range = document.createRange();
    range.setStart(textNode, start);
    range.setEnd(textNode, end);
    return range;
}

function textOf(el: Element): string {
    return (el.textContent ?? "").replace(/\s+/g, " ").trim();
}

describe("WO-11 划词挖空：planClozeWrap 纯校验（0 副作用）", () => {
    beforeEach(() => {
        document.body.innerHTML = "";
    });

    it("单块内的普通选区可包裹，且不修改 DOM", () => {
        const { block } = mountEditor("hello world");
        const before = block.innerHTML;
        const range = selectIn(block, 6, 11);
        const plan = planClozeWrap(range);
        expect(plan.ok).toBe(true);
        if (plan.ok) {
            expect(plan.text).toBe("world");
            expect(plan.blockID).toBe(BLOCK_A);
            expect(plan.alreadyWrapped).toBe(false);
        }
        expect(block.innerHTML).toBe(before);
    });

    it("折叠光标、纯空白选区都拒绝（不产生空挖空/空卡）", () => {
        const { block } = mountEditor("hello world");
        const collapsed = document.createRange();
        collapsed.setStart(block.firstChild as Text, 3);
        collapsed.collapse(true);
        const collapsedPlan = planClozeWrap(collapsed);
        expect(collapsedPlan.ok).toBe(false);
        if (!collapsedPlan.ok) expect(collapsedPlan.reason).toBe("collapsed");

        const blank = selectIn(block, 5, 6); // " "
        const blankPlan = planClozeWrap(blank);
        expect(blankPlan.ok).toBe(false);
        if (!blankPlan.ok) expect(blankPlan.reason).toBe("empty-selection");
        expect(textOf(block)).toBe("hello world");
    });

    it("跨块选区拒绝（绝不把一个块的内容搬到另一个块）", () => {
        const { block } = mountEditor("hello world");
        const other = document.querySelector(`[data-node-id="${BLOCK_B}"]`) as HTMLElement;
        const range = document.createRange();
        range.setStart(block.firstChild as Text, 6);
        range.setEnd(other.firstChild as Text, 2);
        const plan = planClozeWrap(range);
        expect(plan.ok).toBe(false);
        if (!plan.ok) expect(plan.reason).toBe("cross-block");
        expect(textOf(block)).toBe("hello world");
        expect(textOf(other)).toBe("第二块文本");
    });

    it("选区里已含挖空标记时拒绝，避免 ==== 脏标记", () => {
        const { block } = mountEditor("a ==b== c");
        const range = selectIn(block, 0, 9);
        const plan = planClozeWrap(range);
        expect(plan.ok).toBe(false);
        if (!plan.ok) expect(plan.reason).toBe("contains-cloze-mark");
    });

    it("整段选区本身就是 ==…== 时标记为已包裹（不再叠一层）", () => {
        const { block } = mountEditor("==world==");
        const plan = planClozeWrap(selectIn(block, 0, 9));
        expect(plan.ok).toBe(true);
        if (plan.ok) expect(plan.alreadyWrapped).toBe(true);
    });

    it("脱离文档的节点（切换页签后旧 Range）判 detached", () => {
        const detached = document.createElement("div");
        detached.textContent = "hello world";
        const range = document.createRange();
        range.setStart(detached.firstChild as Text, 0);
        range.setEnd(detached.firstChild as Text, 5);
        const plan = planClozeWrap(range);
        expect(plan.ok).toBe(false);
        if (!plan.ok) expect(plan.reason).toBe("detached");
    });

    it("编辑器外的选区判 outside-editor", () => {
        document.body.innerHTML = `<div id="plain">hello world</div>`;
        const plain = document.getElementById("plain") as HTMLElement;
        const plan = planClozeWrap(selectIn(plain, 0, 5));
        expect(plan.ok).toBe(false);
        if (!plan.ok) expect(plan.reason).toBe("outside-editor");
    });
});

describe("WO-11 划词挖空：applyClozeWrap / revertClozeWrap", () => {
    beforeEach(() => {
        document.body.innerHTML = "";
    });

    it("用 Range 原生 API 包 == ==，不调用 execCommand，并派发 input 交给 Protyle 落盘", () => {
        const { root, block } = mountEditor("hello world");
        const execSpy = vi.fn(() => true);
        (document as any).execCommand = execSpy;
        const inputs: Event[] = [];
        root.addEventListener("input", (e) => inputs.push(e));

        const handle = applyClozeWrap(selectIn(block, 6, 11));
        expect(handle).not.toBeNull();
        expect(textOf(block)).toBe("hello ==world==");
        expect(execSpy).not.toHaveBeenCalled();
        expect(inputs.length).toBe(1);
        expect((inputs[0] as InputEvent).inputType ?? "insertText").toBe("insertText");
        delete (document as any).execCommand;
    });

    it("回滚把原文原样放回：0 残留，且再次派发 input 落盘", () => {
        const { root, block } = mountEditor("hello world");
        const inputs: Event[] = [];
        root.addEventListener("input", (e) => inputs.push(e));
        const handle = applyClozeWrap(selectIn(block, 0, 5));
        expect(textOf(block)).toBe("==hello== world");

        expect(revertClozeWrap(handle)).toBe(true);
        expect(textOf(block)).toBe("hello world");
        expect(block.innerHTML).not.toContain("==");
        expect(inputs.length).toBe(2);
    });

    it("回滚保留行内标记结构（粗体不被拍平成纯文本）", () => {
        const { block } = mountEditor("请记住 <strong>ATP 是能量货币</strong> 这条");
        const strong = block.querySelector("strong") as HTMLElement;
        const range = document.createRange();
        range.selectNodeContents(strong);
        const handle = applyClozeWrap(range);
        expect(handle).not.toBeNull();
        expect(textOf(block)).toContain("==ATP 是能量货币==");

        expect(revertClozeWrap(handle)).toBe(true);
        expect(block.querySelector("strong")?.textContent).toBe("ATP 是能量货币");
        expect(block.innerHTML).not.toContain("==");
    });

    it("校验不通过时 applyClozeWrap 返回 null 且 DOM 0 改动（取消即无残留）", () => {
        const { block } = mountEditor("hello world");
        const before = block.innerHTML;
        const collapsed = document.createRange();
        collapsed.setStart(block.firstChild as Text, 3);
        collapsed.collapse(true);
        expect(applyClozeWrap(collapsed)).toBeNull();
        // 已含标记的选区同样不写
        const { block: block2 } = mountEditor("a ==b== c");
        const before2 = block2.innerHTML;
        expect(applyClozeWrap(selectIn(block2, 0, 9))).toBeNull();
        expect(block.innerHTML).toBe(before);
        expect(block2.innerHTML).toBe(before2);
    });

    it("已包裹选区不会叠加第二层 ==", () => {
        const { block } = mountEditor("==world==");
        const before = block.innerHTML;
        expect(applyClozeWrap(selectIn(block, 0, 9))).toBeNull();
        expect(block.innerHTML).toBe(before);
    });

    it("回滚两次是安全空操作（幂等，不重复插入）", () => {
        const { block } = mountEditor("hello world");
        const handle = applyClozeWrap(selectIn(block, 6, 11));
        expect(revertClozeWrap(handle)).toBe(true);
        expect(revertClozeWrap(handle)).toBe(false);
        expect(textOf(block)).toBe("hello world");
    });

    it("整块正文除被包片段外一个字符都不变（数据零污染）", () => {
        const { block } = mountEditor("原句：细胞呼吸产生 ATP，其余部分保持原样");
        const before = textOf(block);
        const start = before.indexOf("ATP");
        const handle = applyClozeWrap(selectIn(block, start, start + 3));
        const after = textOf(block);
        expect(after).toBe(before.replace("ATP", "==ATP=="));
        revertClozeWrap(handle);
        expect(textOf(block)).toBe(before);
    });
});
