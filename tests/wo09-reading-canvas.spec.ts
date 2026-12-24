import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import ReviewDocumentCanvas from "../src/ui/review/ReviewDocumentCanvas.svelte";
import { buildDocReadingResume } from "@/core/document-review";
import { emptyReadingPositions, saveReadingPosition } from "@/core/incremental-learning";

afterEach(() => {
    cleanup();
    document.body.innerHTML = "";
});

const docItem = {
    docId: "20261211000000-doc0001",
    title: "操作系统导论",
    hpath: "/笔记/操作系统导论",
    lastReviewDate: "20261210",
    intervalDays: 3,
    reps: 1,
    ease: 2.5,
    isDue: true,
    dueDiffDays: 0,
    deckId: "default",
};

const t = {
    docReviewBadge: "文档温故",
    docReviewSnooze: "延期 7 天",
    menuRemoveDocReview: "移出温故",
};

function renderCanvas(overrides: Record<string, unknown> = {}) {
    return render(ReviewDocumentCanvas, {
        props: {
            docItem,
            t,
            onRate: vi.fn(),
            onSnooze: vi.fn(),
            onRemove: vi.fn(),
            ...overrides,
        },
    });
}

/** 造一段带 data-node-id 的可选中正文（真实阅读时可选中区域） */
function selectParagraph(text: string, blockId: string) {
    const paragraph = document.createElement("p");
    paragraph.setAttribute("data-node-id", blockId);
    paragraph.textContent = text;
    document.body.appendChild(paragraph);
    const range = document.createRange();
    range.selectNodeContents(paragraph);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    return paragraph;
}

describe("WO-09 文档温故画布：断点续读", () => {
    it("有滚动断点时显示续读比例，不显示内部存储信息", async () => {
        const data = emptyReadingPositions();
        saveReadingPosition(data, { docId: docItem.docId, scrollRatio: 0.42 }, 1_800_000_000_000);
        const resume = buildDocReadingResume(docItem, data.positions[docItem.docId]);

        renderCanvas({ resume });
        await waitFor(() => expect(screen.getByTitle("上次阅读断点")).toBeTruthy());
        expect(screen.getByTitle("上次阅读断点").textContent).toContain("续读 42%");
        const serialized = screen.getByTitle("上次阅读断点").textContent ?? "";
        expect(serialized).not.toMatch(/incremental-reading|scrollRatio|json/i);
    });

    it("断点损坏时明确提示已回到开头（不静默丢位置）", async () => {
        renderCanvas({ resume: buildDocReadingResume(docItem, { docId: docItem.docId, kind: "scroll", scrollRatio: 9 }) });
        await waitFor(() => expect(screen.getByTitle("上次阅读断点").textContent).toContain("已回到开头"));
    });

    it("没有断点时不显示续读徽标，从开头阅读", () => {
        renderCanvas({ resume: buildDocReadingResume(docItem, null) });
        expect(screen.queryByTitle("上次阅读断点")).toBeNull();
    });

    it("没滚动也没断点时离开文档不会凭空写入 0", async () => {
        const onReadingProgress = vi.fn();
        const { unmount } = renderCanvas({ onReadingProgress });
        await Promise.resolve();
        unmount();
        expect(onReadingProgress).not.toHaveBeenCalled();
    });

    it("已有断点时离开文档回传同一位置，供宿主持久化", async () => {
        const onReadingProgress = vi.fn();
        const resume = buildDocReadingResume(docItem, { docId: docItem.docId, kind: "scroll", scrollRatio: 0.3 });
        const { unmount } = renderCanvas({ resume, onReadingProgress });
        await waitFor(() => expect(screen.getByTitle("上次阅读断点")).toBeTruthy());
        unmount();
        expect(onReadingProgress).toHaveBeenCalledWith({ docId: docItem.docId, kind: "scroll", scrollRatio: 0.3 });
    });
});

describe("WO-09 边读边摘录：选区 → 渐进阅读队列", () => {
    it("没有选中文字时给出可读提示，不产生摘录", async () => {
        const onExtract = vi.fn();
        renderCanvas({ onExtract });
        window.getSelection()?.removeAllRanges();

        await fireEvent.click(screen.getByRole("button", { name: /摘录选中/ }));
        expect(onExtract).not.toHaveBeenCalled();
        expect(screen.getByRole("status").textContent).toContain("先在正文里选中要摘录的文字");
    });

    it("选中正文后回调携带原文、来源块与来源文档", async () => {
        const onExtract = vi.fn();
        renderCanvas({ onExtract });
        selectParagraph("粗摘录：进程是资源分配单位。", "20261211000000-abc1234");

        await fireEvent.click(screen.getByRole("button", { name: /摘录选中/ }));

        expect(onExtract).toHaveBeenCalledTimes(1);
        expect(onExtract.mock.calls[0][0]).toMatchObject({
            text: "粗摘录：进程是资源分配单位。",
            sourceBlockId: "20261211000000-abc1234",
            sourceDocId: docItem.docId,
            sourceTitle: docItem.title,
        });
        expect(screen.getByRole("status").textContent).toContain("不占到期");
    });

    it("未注入回调时走既有生态事件桥（extract 通道，不直接入 FSRS）", async () => {
        renderCanvas();
        const received: any[] = [];
        const listener = (event: Event) => received.push((event as CustomEvent).detail);
        window.addEventListener("lv-cards:incremental-extract", listener);
        try {
            selectParagraph("通过事件桥摘录的一段话。", "20261211000000-abc9999");
            await fireEvent.click(screen.getByRole("button", { name: /摘录选中/ }));
        } finally {
            window.removeEventListener("lv-cards:incremental-extract", listener);
        }

        expect(received).toHaveLength(1);
        expect(received[0]).toMatchObject({
            text: "通过事件桥摘录的一段话。",
            sourceBlockId: "20261211000000-abc9999",
            sourceDocId: docItem.docId,
        });
        expect(JSON.stringify(received[0])).not.toMatch(/custom-riff-|stability|difficulty/i);
    });
});

describe("LV-UX-10 文档温故画布：键盘评分防误触", () => {
    it("忽略长按 repeat 与修饰键，不连写评分", async () => {
        const onRate = vi.fn();
        renderCanvas({ onRate });

        await fireEvent.keyDown(window, { key: "1", repeat: true });
        await fireEvent.keyDown(window, { key: "2", repeat: true });
        await fireEvent.keyDown(window, { key: "3", ctrlKey: true });
        await fireEvent.keyDown(window, { key: "4", metaKey: true });
        await fireEvent.keyDown(window, { key: "1", altKey: true });
        expect(onRate).not.toHaveBeenCalled();

        await fireEvent.keyDown(window, { key: "3" });
        expect(onRate).toHaveBeenCalledTimes(1);
        expect(onRate).toHaveBeenCalledWith(3);
    });

    it("按钮获得焦点时 Enter/Space 放行原生激活，不触发画布滚动或重复处理", async () => {
        const onRate = vi.fn();
        renderCanvas({ onRate });
        const rateBtn = screen.getByRole("button", { name: /顺畅/ });
        rateBtn.focus();
        const spaceEv = new KeyboardEvent("keydown", { key: " ", code: "Space", bubbles: true, cancelable: true });
        rateBtn.dispatchEvent(spaceEv);
        expect(spaceEv.defaultPrevented).toBe(false);
    });
});
