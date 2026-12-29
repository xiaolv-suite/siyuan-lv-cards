/**
 * WO-13 装配层纯逻辑单测（`src/bootstrap/export-actions.ts`）。
 * 这些函数决定「导出的正/背面长什么样」「导入了哪些媒体」「导入文档的块数是否与卡数一致」，
 * 一旦错了就是把答案泄到正面或把卡对错位——所以单独锁住，不依赖真实宿主。
 */
import { describe, expect, it } from "vitest";
import { collectMediaNames, composeImportDocMarkdown, splitCardFaces } from "@/bootstrap/export-actions";
import type { LvPackageCard } from "@/core/lvcards-package";

function card(overrides: Partial<LvPackageCard>): LvPackageCard {
    return { id: "card-1", markdown: "问题", kind: "qa", ...overrides };
}

describe("splitCardFaces：导出正/背面", () => {
    it("问答卡：问题进正面、答案进背面，memo 作为背面引用块", () => {
        expect(splitCardFaces(card({ question: "TCP 三次握手？", answer: "SYN / SYN+ACK / ACK", memo: "记忆钩子" })))
            .toEqual({ front: "TCP 三次握手？", back: "SYN / SYN+ACK / ACK\n\n> 记忆钩子" });
    });

    it("只有 answer 没有 question：正文当正面，答案当背面", () => {
        expect(splitCardFaces(card({ markdown: "什么是闭包", answer: "函数与其词法环境" })))
            .toEqual({ front: "什么是闭包", back: "函数与其词法环境" });
    });

    it("挖空卡：正面遮蔽挖空文本（不泄答案），背面去掉保留定界符", () => {
        const faces = splitCardFaces(card({ kind: "cloze", markdown: "HTTP 默认端口是 ==80==" }));
        expect(faces).toEqual({ front: "HTTP 默认端口是 […]", back: "HTTP 默认端口是 80" });
        // 硬指标：正面绝不能出现答案原文；背面不得残留会被回读判非法的 == 定界符
        expect(faces!.front).not.toContain("80");
        expect(faces!.back).not.toContain("==");
    });

    it("多段正文无答案：首段当正面、其余当背面（可判定才算卡）", () => {
        expect(splitCardFaces(card({ markdown: "问题段落\n\n答案段落" })))
            .toEqual({ front: "问题段落", back: "答案段落" });
    });

    it("无答案且非挖空单段：返回 null（宁缺不假，调用方计入 skipped）", () => {
        expect(splitCardFaces(card({ markdown: "只有一段没有答案的话" }))).toBeNull();
        expect(splitCardFaces(card({ kind: "cloze", markdown: "没有挖空标记的正文" }))).toBeNull();
    });
});

describe("collectMediaNames：媒体清单", () => {
    it("图片与音频都收，按首次出现顺序去重", () => {
        const names = collectMediaNames([
            "![](assets/a.png)",
            "[sound:b.mp3]",
            "![](assets/a.png)",
            "<img src=\"assets/c.jpg\">",
        ]);
        expect(names).toEqual(["assets/a.png", "b.mp3", "assets/c.jpg"]);
    });

    it("思源 box 查询串不当作文件名；外链被忽略", () => {
        expect(collectMediaNames(["![](assets/x.png?box=20240101)", "![](https://cdn.example/a.png)"]))
            .toEqual(["assets/x.png"]);
    });

    it("空文本不产生条目", () => {
        expect(collectMediaNames(["", "  "])).toEqual([]);
    });
});

describe("composeImportDocMarkdown：一卡一段落", () => {
    it("每张卡恰好一个段落（否则块数与卡数对位会错）", () => {
        const markdown = composeImportDocMarkdown([
            { front: "苹果", back: "apple", tags: [], line: 1 },
            { front: "香蕉", back: "banana", tags: [], line: 2 },
        ]);
        expect(markdown.split("\n\n")).toEqual(["苹果 ==apple==", "香蕉 ==banana=="]);
    });

    it("正文里的 == 被降级，避免与答案定界符冲突；换行被压平", () => {
        const markdown = composeImportDocMarkdown([{ front: "a == b\n第二行", back: "c == d", tags: [], line: 1 }]);
        // 正/背面的 `==` 一律降为全角等号，只剩我们加的这一对定界符
        expect(markdown).toBe("a ＝ b 第二行 ==c ＝ d==");
        expect(markdown.split("==")).toHaveLength(3);
        expect(markdown.split("\n\n")).toHaveLength(1);
    });
});
