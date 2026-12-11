import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const read = (file: string) => readFileSync(resolve(import.meta.dirname, "..", file), "utf8");
const manager = read("src/ui/manager.svelte");
const panel = read("src/ui/deck-tree-panel.svelte");
const engine = read("src/ui/kit/DeckTreeList.svelte");

describe("manager 拖拽入组接线（topic#89）", () => {
    it("卡片行可拖拽，dragstart 写入选中集或单张 + sourceDeckID", () => {
        expect(manager).toContain('draggable={batchBusy === null && cardDropBusy === false ? "true" : undefined}');
        expect(manager).toContain("ondragstart={(event) => onCardDragStart(event, b)}");
        // WO-06：选中集以行键（折叠=blockID / 平铺=cardID）记录，拖拽载荷仍按块 ID 折算
        expect(manager).toContain("const keys = selected.includes(rowKeyOf(b)) ? [...selected] : [rowKeyOf(b)]");
        expect(manager).toContain('buildCardDragPayload(blockIDs, deckScope?.id ?? "")');
    });

    it("普通拖拽只移除 sourceDeckID；Ctrl/Cmd 只加入", () => {
        expect(manager).toContain("planCardDrop({");
        expect(manager).toContain("addOnly: Boolean(event.ctrlKey || event.metaKey)");
        expect(manager).toContain("executeCardDrop(plan");
        expect(manager).toContain('plan.note === "no-source"');
    });

    it("卡组节点拖拽设父/回根层，禁止拖进自身子树", () => {
        expect(manager).toContain("async function handleDeckDrop");
        expect(manager).toContain("getDeckSubtreeIDs(latestTree, movedID).includes(targetDeckID)");
        expect(manager).toContain("replayDeckMoveOnLatest({");
        expect(manager).toContain("zone,");
        expect(manager).toContain("ctx.saveDeckParentMap?.(result.parentMap)");
    });

    it("成功后有撤销入口，撤销复用同一 membership IO", () => {
        expect(manager).toContain("setUndoNotice(message");
        expect(manager).toContain("executeCardDropUndo(undo");
        expect(manager).toContain("runUndo");
        expect(manager).toContain("lv-undo-toast");
    });

    it("批量移动 legacy 分支与 V2 对齐：只移除当前卡组", () => {
        expect(manager).toContain("await removeRiffCards(deckScope.id, blockIDs);");
        expect(manager).toContain('modalMode === "move" && deckScope?.id && deckScope.id !== targetDeckId');
    });

    it("桌面与移动抽屉两处卡组树都接上拖拽回调", () => {
        const occurrences = manager.match(/onCardDrop=\{\(deckID, event\) => void handleCardDrop\(deckID, event\)\}/g) ?? [];
        expect(occurrences.length).toBeGreaterThanOrEqual(2);
        expect(manager).toContain("onDeckDrop={(targetID, zone, event) => void handleDeckDrop(targetID, zone, event)}");
        expect(panel).toContain("onCardDrop?: (deckID: string, event: DragEvent) => void");
        expect(panel).toContain("onDeckDrop?: (targetDeckID: string | null, zone: DeckDropZone, event: DragEvent) => void");
        // WO-07：拖拽命中态类名随渲染迁入共享引擎，面板只做 zone 收敛与回调转发
        expect(engine).toContain("is-drag-over");
        expect(engine).toContain("is-drag-after");
        expect(panel).toContain("toDeckDropZone");
    });
});
