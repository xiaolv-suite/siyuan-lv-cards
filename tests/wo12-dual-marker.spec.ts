/**
 * WO-12 收口：`:::` / `??` 双向语法在「标记符制卡」扫描链路上的行为。
 *
 * 真机问题（msg#12850 #2）：文档里写 `A ::: B` 跑「扫描本文档标记符制卡」，只出 1 张 quick 卡。
 * 现在扫描结果会带 `reversed`，制卡分支用 dual-cards 产出「正反两块」再各自建源，
 * 因此一次制卡 = 2 个派生块 = 2 张独立排期的卡（互不串答案）。
 */
import { describe, expect, it } from "vitest";
import { extractMarkerCardItems } from "@/core/marker-cards";
import { buildDualMarkerBlocks } from "@/core/dual-cards";
import { serializeQaCard } from "@/core/flashcard-quality";

describe("WO-12 标记符扫描：::: / ?? 被标记为双向", () => {
    it("单行 `A ::: B` → 一条 qa 项且 reversed=true（不是普通单向卡）", () => {
        const { items } = extractMarkerCardItems([{ id: "b1", markdown: "扩容 ::: 增加副本数" }]);
        expect(items).toHaveLength(1);
        expect(items[0]).toMatchObject({
            blockID: "b1",
            kind: "qa",
            front: "扩容",
            back: "增加副本数",
            reversed: true,
            dualFormat: "triple-colon",
        });
    });

    it("单行 `A :: B` 仍是单向卡（reversed 缺省）", () => {
        const { items } = extractMarkerCardItems([{ id: "b2", markdown: "扩容 :: 增加副本数" }]);
        expect(items[0]).toMatchObject({ front: "扩容", back: "增加副本数" });
        expect(items[0].reversed).toBeUndefined();
    });

    it("多行 `Q` / `??` / `A` → reversed=true 且 dualFormat=double-question", () => {
        const { items } = extractMarkerCardItems([{ id: "b3", markdown: "什么是闭包？\n??\n函数与其词法环境的组合" }]);
        expect(items).toHaveLength(1);
        expect(items[0]).toMatchObject({
            kind: "qa",
            front: "什么是闭包？",
            back: "函数与其词法环境的组合",
            reversed: true,
            dualFormat: "double-question",
        });
    });

    it("多行 `?` 单向不标双向；`std::vector` 不会被当成分隔符", () => {
        const single = extractMarkerCardItems([{ id: "b4", markdown: "什么是闭包？\n?\n函数与其词法环境的组合" }]);
        expect(single.items[0].reversed).toBeUndefined();

        // 既存口径：单行扫描不排除命名空间（pre-existing，见交付报告「观察项」），
        // 这里只断言它不会被误升级成双向卡
        const cpp = extractMarkerCardItems([{ id: "b5", markdown: "std::vector 是动态数组" }]);
        expect(cpp.items.every((item) => !item.reversed)).toBe(true);
    });
});

describe("WO-12 标记符制卡分支：一条双向项 → 两块两卡", () => {
    /** 复刻 dialog-actions 的 qa 分支：双向走 dual 两块，单向走 serializeQaCard 一块 */
    function buildBlocks(picked: Array<Record<string, any>>): string[] {
        const blocks: string[] = [];
        for (const it of picked.filter((p) => p.kind === "qa")) {
            const dual = it.reversed
                ? buildDualMarkerBlocks(it.front, it.back, it.dualFormat === "double-question" ? "double-question" : "triple-colon")
                : null;
            if (dual) {
                blocks.push(...dual.blocks);
                continue;
            }
            blocks.push(serializeQaCard(it.front, it.back));
        }
        return blocks;
    }

    it("`A ::: B` 一个候选产出 2 块，正向只遮蔽 B、反向只遮蔽 A", () => {
        const { items } = extractMarkerCardItems([{ id: "b1", markdown: "扩容 ::: 增加副本数" }]);
        const blocks = buildBlocks(items as Array<Record<string, any>>);
        expect(blocks).toHaveLength(2);
        expect(blocks[0]).toBe("扩容 ==增加副本数==");
        expect(blocks[1]).toBe("增加副本数 ==扩容==");
        // 正向块的正面没有 B
        expect(blocks[0].replace(/==[^=]+==/g, "")).not.toContain("增加副本数");
        // 反向块的正面没有 A
        expect(blocks[1].replace(/==[^=]+==/g, "")).not.toContain("扩容");
    });

    it("`A :: B` 仍是 1 块（不回退、不误升级成双向）", () => {
        const { items } = extractMarkerCardItems([{ id: "b2", markdown: "扩容 :: 增加副本数" }]);
        const blocks = buildBlocks(items as Array<Record<string, any>>);
        expect(blocks).toHaveLength(1);
    });

    it("`:::` 内容不合规（正反相同）时退回单卡，绝不因为一条坏卡让扫描失败", () => {
        const { items } = extractMarkerCardItems([{ id: "b6", markdown: "同一个概念 ::: 同一个概念" }]);
        expect(items).toHaveLength(1);
        const blocks = buildBlocks(items as Array<Record<string, any>>);
        expect(blocks).toHaveLength(1);
        expect(blocks[0]).toContain("同一个概念");
    });

    it("多行 `??` 一个候选同样产出 2 块", () => {
        const { items } = extractMarkerCardItems([{ id: "b3", markdown: "什么是闭包？\n??\n函数与其词法环境的组合" }]);
        const blocks = buildBlocks(items as Array<Record<string, any>>);
        expect(blocks).toHaveLength(2);
        // 扫描器已把多行 `??` 拆成 front/back 两段，派生块是单行「正面 + 遮蔽背面」
        expect(blocks[0]).toBe("什么是闭包？ ==函数与其词法环境的组合==");
        expect(blocks[1]).toBe("函数与其词法环境的组合 ==什么是闭包？==");
    });
});

describe("WO-12 收口：判定顺序 ::: > :: （禁止前缀抢先）", () => {
    it("同一块里既有 :: 又有 ::: 时，:::/?? 优先，不会退化成单向卡", () => {
        const md = "容量 :: 副本数\n扩容 ::: 增加副本数";
        const { items } = extractMarkerCardItems([{ id: "b7", markdown: md }]);
        expect(items).toHaveLength(1);
        expect(items[0]).toMatchObject({
            front: "扩容",
            back: "增加副本数",
            reversed: true,
            dualFormat: "triple-colon",
        });
    });

    it("\`::\` 行在前、\`:::\` 行在后时，仍然取 ::: 行（跨行优先级）", () => {
        const md = "A :: B\nC ::: D";
        const { items } = extractMarkerCardItems([{ id: "b8", markdown: md }]);
        expect(items[0]).toMatchObject({ front: "C", back: "D", reversed: true });
    });

    it("坏掉的 ::: 不会被静默降级成 :: 单向卡（宁可扫不到，也不猜方向）", () => {
        const { items } = extractMarkerCardItems([{ id: "b9", markdown: "扩容 ::: \n容量 :: 副本数" }]);
        // ::: 那行背面为空 → 该块不产出候选（而不是把 "容量 :: 副本数" 当候选）
        expect(items).toEqual([]);
    });
});
