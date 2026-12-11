import { describe, expect, it } from "vitest";
import { hasMarkedAnswer } from "../src/core/flashcard-quality";
import { inferPackageCardKind } from "../src/core/lvcards-export";
import {
    EXTERNAL_IMPORT_MAX_BYTES,
    composeExternalImportMarkdown,
    detectExternalFormat,
    parseExternalExport,
    parseReadwiseExport,
    parseRemnoteExport,
    type ExternalImportCard,
} from "../src/core/remnote-readwise-import";

/**
 * WO-13 轨 A3：RemNote / Readwise 最小解析器。
 * 重点：逐条错误（line/reason/raw）、不吞行、未知格式抛错、8 MiB 上限、CRLF、
 * CSV 引号内逗号/换行，以及回写 Markdown 能被既有挖空判据识别。
 */

const REMNOTE = [
    "# 日语笔记",
    "",
    "- こんにちは :: hello",
    "- 谢谢 :: ありがとう #日语",
    "#### 语法",
    "  - は :: 主题助词",
    "- 只是一个普通大纲项",
    "* std::vector :: 容器",
    "- 空答案 ::",
    "- ::: 只有答案",
].join("\n");

describe("RemNote 大纲解析", () => {
    it("识别 - / * / 缩进 / 标题层级里的概念卡，并保留行号与标签", () => {
        const result = parseRemnoteExport(REMNOTE);
        expect(result.format).toBe("remnote");
        expect(result.cards.map((card) => [card.line, card.front, card.back])).toEqual([
            [3, "こんにちは", "hello"],
            [4, "谢谢", "ありがとう #日语"],
            [6, "は", "主题助词"],
            [8, "std::vector", "容器"],
        ]);
        expect(result.cards[1].tags).toEqual(["日语"]);
        expect(result.cards[0].tags).toEqual([]);
        expect(result.stats).toEqual({ total: 6, parsed: 4, failed: 2 });
    });

    it("分隔符一侧为空的行逐条报错（含 raw 原文）", () => {
        const result = parseRemnoteExport(REMNOTE);
        expect(result.errors).toHaveLength(2);
        expect(result.errors[0]).toMatchObject({ line: 9, reason: "概念卡的答案（分隔符右侧）为空", raw: "- 空答案 ::" });
        expect(result.errors[1]).toMatchObject({ line: 10, raw: "- ::: 只有答案" });
        expect(result.errors[1].reason).toContain("问题");
    });

    it("普通大纲项不是卡也不报错；:: 紧贴词字符（std::vector）不切分", () => {
        const result = parseRemnoteExport("- 只是笔记\n- 代码 std::vector 说明\n- 概念 :: 定义");
        expect(result.cards).toHaveLength(1);
        expect(result.cards[0]).toMatchObject({ front: "概念", back: "定义" });
        expect(result.errors).toEqual([]);
    });

    it("支持 ::: 描述卡与 CRLF", () => {
        const crlf = "- 概念 ::: 描述\r\n- 问题 :: 答案\r\n";
        const result = parseRemnoteExport(crlf);
        expect(result.cards).toHaveLength(2);
        expect(result.cards[0]).toMatchObject({ front: "概念", back: "描述", line: 1 });
        expect(result.cards[1]).toMatchObject({ front: "问题", back: "答案", line: 2 });
    });

    it("空文本返回空结果（不抛错）", () => {
        expect(parseRemnoteExport("   \n\n")).toEqual({
            format: "remnote",
            cards: [],
            errors: [],
            stats: { total: 0, parsed: 0, failed: 0 },
        });
    });
});

describe("Readwise Markdown 解析", () => {
    const MARKDOWN = [
        "## 深度工作",
        "",
        "> 注意力是稀缺资源。",
        "> ",
        "> 深度工作是一种能力。",
        "",
        "— Cal Newport, Deep Work",
        "",
        "需要刻意练习",
        "",
        "## 另一章",
        "",
        "> 第二条高亮",
        "",
        "— 另一本书",
    ].join("\n");

    it("高亮=正面，备注/书名=背面，章节与书名进 source", () => {
        const result = parseReadwiseExport(MARKDOWN);
        expect(result.format).toBe("readwise");
        expect(result.cards).toHaveLength(2);
        expect(result.cards[0]).toMatchObject({
            front: "注意力是稀缺资源。 深度工作是一种能力。",
            back: "需要刻意练习",
            source: "Cal Newport, Deep Work",
            line: 3,
        });
        expect(result.cards[1]).toMatchObject({ front: "第二条高亮", back: "另一本书", line: 13 });
        expect(result.errors).toEqual([]);
    });

    it("Notes: 前缀被剥掉；缺备注与书名时背面为空并报错", () => {
        const withPrefix = parseReadwiseExport("> 高亮\n\nNotes: 我的备注\n\n— 书名");
        expect(withPrefix.cards[0].back).toBe("我的备注");

        const orphan = parseReadwiseExport("> 只有高亮，没有书名也没有备注");
        expect(orphan.cards).toEqual([]);
        expect(orphan.errors).toEqual([
            { line: 1, reason: "缺少备注（Note）与书名（— 书名），背面为空", raw: "只有高亮，没有书名也没有备注" },
        ]);
    });

    it("空高亮块报错", () => {
        const result = parseReadwiseExport("> \n\n— 书名");
        expect(result.errors).toHaveLength(1);
        expect(result.errors[0].reason).toContain("高亮");
    });
});

describe("Readwise CSV 解析", () => {
    const CSV = [
        "Highlight,Note,Title,Author,URL,Tags",
        '"含,逗号的高亮","备注一","书名一","作者一","https://x","tag1;tag2"',
        '"含引号 ""强调"" 的高亮","备注二","书名二","作者二","https://y",""',
        '"多行',
        '高亮","","书名三","作者三","https://z",""',
        '"","备注四","书名四","作者四","https://w",""',
        '"只有高亮","","","作者五","https://v",""',
    ].join("\n");

    it("引号内逗号/换行/双引号转义 + 逐行错误定位", () => {
        const result = parseReadwiseExport(CSV);
        expect(result.format).toBe("readwise");
        expect(result.cards).toHaveLength(3);
        expect(result.cards[0]).toMatchObject({ front: "含,逗号的高亮", back: "备注一", tags: ["tag1", "tag2"], line: 2 });
        expect(result.cards[1]).toMatchObject({ front: '含引号 "强调" 的高亮', back: "备注二", line: 3 });
        // 引号内换行不切成两条记录，行号仍是记录起始行
        expect(result.cards[2].front).toBe("多行\n高亮");
        expect(result.cards[2]).toMatchObject({ back: "书名三", line: 4 });
        expect(result.errors).toEqual([
            { line: 6, reason: "高亮（Highlight）为空", raw: '"","备注四","书名四","作者四","https://w",""' },
            { line: 7, reason: "缺少 Note/书名（Title），背面为空", raw: '"只有高亮","","","作者五","https://v",""' },
        ]);
        expect(result.stats).toEqual({ total: 5, parsed: 3, failed: 2 });
    });

    it("CRLF 与 LF 结果一致", () => {
        const lf = parseReadwiseExport(CSV);
        const crlf = parseReadwiseExport(CSV.replace(/\n/g, "\r\n"));
        expect(crlf.cards).toEqual(lf.cards);
        expect(crlf.errors).toEqual(lf.errors);
    });

    it("列数不匹配按行报错", () => {
        const result = parseReadwiseExport("Highlight,Note,Title\n高亮,备注\n高亮,备注,书名");
        expect(result.cards).toHaveLength(1);
        expect(result.errors).toHaveLength(1);
        expect(result.errors[0].line).toBe(2);
        expect(result.errors[0].reason).toContain("列数不匹配");
    });

    it("缺少 Highlight 表头时抛可读错误", () => {
        expect(() => parseReadwiseExport("Front,Back\n问,答")).toThrow(/Highlight/);
    });
});

describe("格式探测与统一入口", () => {
    it("detectExternalFormat 区分三种来源与未知", () => {
        expect(detectExternalFormat(REMNOTE)).toBe("remnote");
        expect(detectExternalFormat("> 高亮\n\n— 书名")).toBe("readwise");
        expect(detectExternalFormat("Highlight,Note,Title,Author,URL\n甲,乙,丙,丁,戊")).toBe("readwise");
        expect(detectExternalFormat("")).toBe("unknown");
        expect(detectExternalFormat("只是普通正文，没有任何卡片语法。")).toBe("unknown");
    });

    it("parseExternalExport 自动探测；未知格式抛错而不是空成功", () => {
        expect(parseExternalExport(REMNOTE).format).toBe("remnote");
        expect(parseExternalExport(REMNOTE.replace(/\r?\n/g, "\r\n")).cards).toHaveLength(4);
        expect(() => parseExternalExport("普通正文，没有卡。")).toThrow(/无法识别的导入格式/);
        expect(parseExternalExport("普通正文", "remnote").cards).toEqual([]);
    });

    it("超过 8 MiB 直接抛错（三个入口一致）", () => {
        const huge = "a".repeat(EXTERNAL_IMPORT_MAX_BYTES + 1);
        expect(() => parseRemnoteExport(huge)).toThrow(/上限/);
        expect(() => parseReadwiseExport(huge)).toThrow(/上限/);
        expect(() => parseExternalExport(huge)).toThrow(/上限/);
    });

    it("非文本输入抛可读错误", () => {
        expect(() => parseRemnoteExport(null as never)).toThrow(/必须是文本/);
        expect(() => parseReadwiseExport(undefined as never)).toThrow(/必须是文本/);
    });
});

describe("composeExternalImportMarkdown 回写", () => {
    it("每卡一段：问题 + 空行 + ==答案==，命中既有挖空判据", () => {
        const parsed = parseRemnoteExport("- 苹果 :: apple\n- 香蕉 :: banana");
        const composed = composeExternalImportMarkdown(parsed.cards);
        expect(hasMarkedAnswer(composed)).toBe(true);
        // lvcards 导出侧的卡型推断同样认它是挖空卡（现有链路复用点）
        expect(inferPackageCardKind(composed)).toBe("cloze");
        const blocks = composed.split("\n\n");
        expect(blocks).toEqual(["苹果", "==apple==", "香蕉", "==banana=="]);
    });

    it("Readwise 卡片同样可回写并被识别", () => {
        const parsed = parseReadwiseExport("> 高亮内容\n\n— 书名");
        const composed = composeExternalImportMarkdown(parsed.cards);
        expect(composed).toBe("高亮内容\n\n==书名==");
        expect(hasMarkedAnswer(composed)).toBe(true);
    });

    it("正文里的 == 被降为单等号（不与答案定界符冲突）", () => {
        const cards: ExternalImportCard[] = [
            { front: "a == b", back: "c == d", tags: [], line: 1 },
        ];
        const composed = composeExternalImportMarkdown(cards);
        expect(composed).toBe("a = b\n\n==c = d==");
        expect(hasMarkedAnswer(composed)).toBe(true);
    });

    it("空 front/back 不产出半张残卡；非数组抛错", () => {
        expect(composeExternalImportMarkdown([
            { front: "", back: "答案", tags: [], line: 1 },
            { front: "问题", back: "   ", tags: [], line: 2 },
            { front: "好卡", back: "好答案", tags: [], line: 3 },
        ])).toBe("好卡\n\n==好答案==");
        expect(() => composeExternalImportMarkdown(null as never)).toThrow(/数组/);
    });
});
