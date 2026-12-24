import { beforeEach, describe, expect, it, vi } from "vitest";

const { addRiffCards, flushTransaction, getBlockAttrs, getBlockMarkdown, getRiffDueCards, getRiffDueCardsForScope, sqlQuery } = vi.hoisted(() => {
    const getRiffDueCards = vi.fn();
    return {
        addRiffCards: vi.fn(),
        flushTransaction: vi.fn(),
        getBlockAttrs: vi.fn(),
        getBlockMarkdown: vi.fn(),
        getRiffDueCards,
        getRiffDueCardsForScope: vi.fn(async (scope, rev) => getRiffDueCards(scope, rev)),
        sqlQuery: vi.fn(),
    };
});

vi.mock("../src/api/riff", () => ({
    addRiffCards,
    getRiffDueCards,
    getRiffDueCardsForScope,
}));

vi.mock("../src/api/siyuan", () => ({
    flushTransaction,
    getBlockAttrs,
    getBlockMarkdown,
    sqlQuery,
    SQL_QUERY_CHUNK_SIZE: 400,
    SQL_QUERY_CONCURRENCY: 3,
}));

import { addRiffCards as addCards, cachedDueBlockIDs, formatRiffCardEntryError, invalidateDueCache, RiffCardEntryGateError } from "../src/api/due-shared";

describe("cachedDueBlockIDs", () => {
    beforeEach(() => {
        invalidateDueCache();
        getRiffDueCards.mockReset();
        addRiffCards.mockReset();
        flushTransaction.mockReset().mockResolvedValue(undefined);
        getBlockAttrs.mockReset();
        getBlockMarkdown.mockReset().mockRejectedValue(new Error("block not found"));
        sqlQuery.mockReset();
    });

    it("保留读取错误，让依赖它的页面显示可重试错误而不是空结果", async () => {
        getRiffDueCards.mockRejectedValueOnce(new Error("kernel offline"));
        await expect(cachedDueBlockIDs()).rejects.toThrow("kernel offline");
    });

    it("返回有效块 ID，并在失败后允许缓存层重新读取", async () => {
        getRiffDueCards.mockRejectedValueOnce(new Error("kernel offline"));
        getRiffDueCards.mockResolvedValueOnce({ cards: [{ blockID: "a" }, {}, { blockID: "b" }] });

        await expect(cachedDueBlockIDs()).rejects.toThrow("kernel offline");
        await expect(cachedDueBlockIDs()).resolves.toEqual(["a", "b"]);
        expect(getRiffDueCards).toHaveBeenCalledTimes(2);
    });

    it("共享入组门禁先验证整批内容，再调用内核入口", async () => {
        sqlQuery.mockResolvedValueOnce([
            { id: "good", markdown: "Question ==Answer==" },
            { id: "bad", markdown: "==Answer==" },
        ]);

        await expect(addCards("deck", ["good", "bad"])).rejects.toBeInstanceOf(RiffCardEntryGateError);
        expect(addRiffCards).not.toHaveBeenCalled();

        sqlQuery.mockResolvedValueOnce([{ id: "good", markdown: "Question ==Answer==" }]);
        addRiffCards.mockResolvedValueOnce({ id: "deck" });
        await expect(addCards("deck", ["good"])).resolves.toEqual({ id: "deck" });
        expect(addRiffCards).toHaveBeenCalledWith("deck", ["good"]);
    });

    it("仅在图片题面具有非空合法遮挡区域时允许无挖空标记的卡", async () => {
        sqlQuery.mockResolvedValueOnce([{ id: "occlusion", markdown: "![image](img.png)" }]);
        getBlockAttrs.mockResolvedValueOnce({ "lv-occlusion": JSON.stringify({ v: 1, rects: [{ x: 0, y: 0, w: 0.5, h: 0.5 }] }) });
        addRiffCards.mockResolvedValueOnce(null);

        await expect(addCards("deck", ["occlusion"])).resolves.toBeNull();
        expect(getBlockAttrs).toHaveBeenCalledWith("occlusion");
        expect(addRiffCards).toHaveBeenCalledWith("deck", ["occlusion"]);
    });

    it("读取块内容失败时 fail closed，不调用内核写入", async () => {
        sqlQuery.mockRejectedValueOnce(new Error("kernel offline"));
        await expect(addCards("deck", ["unknown"])).rejects.toThrow("kernel offline");
        expect(addRiffCards).not.toHaveBeenCalled();
    });

    it("验证和写入都去除重复 block ID", async () => {
        sqlQuery.mockResolvedValueOnce([{ id: "good", markdown: "Question ==Answer==" }]);
        addRiffCards.mockResolvedValueOnce({ id: "deck" });
        await addCards("deck", ["good", "good"]);
        expect(addRiffCards).toHaveBeenCalledWith("deck", ["good"]);
    });

    it("门禁错误在 UI 边缘映射为本地化提示", () => {
        const error = new RiffCardEntryGateError([{ blockID: "bad", ok: false, issue: "invalid-occlusion" }]);
        expect(formatRiffCardEntryError(error, { editor: { qualityInvalidOcclusion: "遮挡区域无效" } })).toBe("遮挡区域无效");
    });

    it("跨分包抛出的门禁错误（instanceof 不成立）同样映射为本地化提示，而不是英文原文", () => {
        // 回归：引导页在 dialogs 分包里，捕获到主包抛出的错误时曾直接显示 “Flashcard entry blocked: …”
        const foreign = Object.assign(new Error("Flashcard entry blocked: x (empty-card)"), {
            name: "RiffCardEntryGateError",
            decisions: [{ blockID: "x", ok: false, issue: "empty-card" }],
        });
        expect(formatRiffCardEntryError(foreign, { qualityEmpty: "卡片内容为空" })).toBe("卡片内容为空");
    });

    it("刚写入的块 SQL 尚未索引时，先请内核提交索引再查，不误判为空卡", async () => {
        // 回归：v0.219.0 走查中引导示例卡 5 张全部被判 empty-card
        sqlQuery
            .mockResolvedValueOnce([])
            .mockResolvedValueOnce([{ id: "fresh", markdown: "Question ==Answer==" }]);
        addRiffCards.mockResolvedValueOnce({ id: "deck" });
        await expect(addCards("deck", ["fresh"])).resolves.toEqual({ id: "deck" });
        expect(flushTransaction).toHaveBeenCalledTimes(1);
        expect(getBlockMarkdown).not.toHaveBeenCalled();
    });

    it("提交索引后仍查不到时读块 kramdown 兜底；块确实不存在则判为缺失", async () => {
        sqlQuery.mockResolvedValue([]);
        getBlockMarkdown.mockImplementation(async (id: string) => {
            if (id === "fresh") return "Question ==Answer==";
            throw new Error("block not found");
        });
        addRiffCards.mockResolvedValueOnce({ id: "deck" });
        await expect(addCards("deck", ["fresh"])).resolves.toEqual({ id: "deck" });

        const rejected = await addCards("deck", ["gone"]).catch(e => e);
        expect(rejected).toBeInstanceOf(RiffCardEntryGateError);
        expect(rejected.decisions[0].issue).toBe("missing-block");
    });

    it("非图片块也补查块属性，放行问答表达/属性问答/阶梯列表/选择题并仍拦无答案废卡", async () => {
        sqlQuery.mockResolvedValueOnce([
            { id: "b-qa", markdown: "问答表达答案" },
            { id: "b-attr", markdown: "哈希表平均查找 O(1)" },
            { id: "b-seq", markdown: "* 条目1\n* 条目2" },
            { id: "b-choice", markdown: "在 JS 中 a === b 的含义？\nA. 全等\nB. 赋值\n==正确答案：A==" },
            { id: "b-cloze", markdown: "水分子化学式为 ==H2O==" },
            { id: "b-sb", markdown: "{{{col\n题干\n\n答案\n}}}" },
            { id: "b-formula", markdown: "质能方程\n==$E=mc^2$==" },
        ]);
        getBlockAttrs.mockImplementation(async (id: string) => {
            if (id === "b-qa") return { "custom-riff-title": "问答表达", "custom-lv-card-type": "qa" };
            if (id === "b-attr") return { "custom-riff-title": "哈希表优势？", "custom-lv-card-type": "qa" };
            if (id === "b-seq") return { "custom-riff-title": "列出要点", "custom-lv-card-type": "sequence" };
            if (id === "b-choice") return { "custom-exam-type": "single", "custom-exam-answer": "A" };
            return {};
        });
        addRiffCards.mockResolvedValueOnce({ id: "deck" });

        await expect(addCards("deck", ["b-qa", "b-attr", "b-seq", "b-choice", "b-cloze", "b-sb", "b-formula"])).resolves.toEqual({ id: "deck" });
        expect(addRiffCards).toHaveBeenCalledWith("deck", ["b-qa", "b-attr", "b-seq", "b-choice", "b-cloze", "b-sb", "b-formula"]);

        // 真正无属性且无答案标记的废卡仍必须拦截 missing-answer
        sqlQuery.mockResolvedValueOnce([{ id: "b-waste", markdown: "无属性也无答案的纯文本" }]);
        getBlockAttrs.mockResolvedValueOnce({});
        const rejected = await addCards("deck", ["b-waste"]).catch(e => e);
        expect(rejected).toBeInstanceOf(RiffCardEntryGateError);
        expect(rejected.decisions[0].issue).toBe("missing-answer");

        // 负例：仅带 custom-exam-type=single 但无任何答案属性、挖空标记或备注的选择题必须拦截，绝不调用内核入组
        addRiffCards.mockClear();
        sqlQuery.mockResolvedValueOnce([{ id: "audit-exam", markdown: "哪个说法正确？\nA. 选项一\nB. 选项二" }]);
        getBlockAttrs.mockResolvedValueOnce({ "custom-exam-type": "single" });
        const examRejected = await addCards("deck", ["audit-exam"]).catch(e => e);
        expect(examRejected).toBeInstanceOf(RiffCardEntryGateError);
        expect(examRejected.decisions[0]).toEqual({ blockID: "audit-exam", ok: false, issue: "missing-answer" });
        expect(addRiffCards).not.toHaveBeenCalled();

        // 负例：带 custom-exam-type=single 但答案属性缺失，即使正文含合法 ==答案== 也必须 fail-closed 拦截
        addRiffCards.mockClear();
        sqlQuery.mockResolvedValueOnce([{ id: "exam-md-ans", markdown: "哪个说法正确？\nA. 选项一\nB. 选项二\n==正确答案：A==" }]);
        getBlockAttrs.mockResolvedValueOnce({ "custom-exam-type": "single" });
        const examMdRejected = await addCards("deck", ["exam-md-ans"]).catch(e => e);
        expect(examMdRejected).toBeInstanceOf(RiffCardEntryGateError);
        expect(examMdRejected.decisions[0]).toEqual({ blockID: "exam-md-ans", ok: false, issue: "missing-answer" });
        expect(addRiffCards).not.toHaveBeenCalled();

        // 负例：多选题脏词答案 "bad"/"ace" 不得被整词大写洗成合法字母集
        sqlQuery.mockResolvedValueOnce([{ id: "exam-bad-multi", markdown: "哪个说法正确？\nA. 选项一\nB. 选项二\nC. 选项三\n==正确答案：A==" }]);
        getBlockAttrs.mockResolvedValueOnce({ "custom-exam-type": "multiple", "custom-exam-answer": "bad" });
        const badMulti = await addCards("deck", ["exam-bad-multi"]).catch(e => e);
        expect(badMulti).toBeInstanceOf(RiffCardEntryGateError);
        expect(badMulti.decisions[0]).toEqual({ blockID: "exam-bad-multi", ok: false, issue: "missing-answer" });
        expect(addRiffCards).not.toHaveBeenCalled();
    });

    it("type='s' 超级块在 SQL markdown 剥离 {{{row 时，自动读回 Kramdown 放行且绝不误报缺 ==答案== 挖空", async () => {
        sqlQuery.mockResolvedValueOnce([
            { id: "sb-no-cloze", type: "s", markdown: "什么是垂直超级块？\n答案第二块（无挖空）", ial: '{: id="sb-no-cloze"}' },
        ]);
        getBlockMarkdown.mockResolvedValueOnce("{{{row\n什么是垂直超级块？\n\n答案第二块（无挖空）\n}}}");
        addRiffCards.mockResolvedValueOnce({ id: "deck" });

        await expect(addCards("deck", ["sb-no-cloze"])).resolves.toEqual({ id: "deck" });
        expect(getBlockMarkdown).toHaveBeenCalledWith("sb-no-cloze");
        expect(addRiffCards).toHaveBeenCalledWith("deck", ["sb-no-cloze"]);
    });
});
