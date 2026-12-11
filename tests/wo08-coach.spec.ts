import { describe, expect, it } from "vitest";
import {
    FEYNMAN_FORBIDDEN_FIELDS,
    buildBadCardRewritePrompt,
    buildErrorCauseProbePrompt,
    buildFeynmanPrompt,
    buildHintPrompt,
    checkHintLeak,
    closeCoachSession,
    createCoachSession,
    extractAnswerUnits,
    markStageRevealed,
    nextHintStage,
    openCoachSession,
    parseBadCardRewrite,
    parseErrorCauseProbe,
    parseFeynmanReview,
    parseHintResponse,
    sanitizeHintText,
} from "../src/core/ai/workflow/coach";

const card = {
    cardID: "card-1",
    blockID: "block-1",
    question: "光合作用的能量转换是怎样的？",
    answer: "光能转化为化学能并储存在葡萄糖中",
    aliases: ["光能→化学能"],
};

describe("WO-08 三阶提示：默认不请求、逐阶揭示、可随时关闭", () => {
    it("新会话是关闭的、0 请求、没有下一阶", () => {
        const session = createCoachSession(card);
        expect(session.closed).toBe(true);
        expect(session.revealed).toBe(0);
        expect(session.requestedStages).toEqual([]);
        // 关闭态下拿不到下一阶 = 不存在「自动展示提示」的代码路径
        expect(nextHintStage(session)).toBeNull();
    });

    it("点开后逐阶推进，最多 3 阶", () => {
        let session = openCoachSession(createCoachSession(card));
        expect(nextHintStage(session)).toBe(1);
        session = markStageRevealed(session, 1);
        expect(nextHintStage(session)).toBe(2);
        session = markStageRevealed(session, 2);
        expect(nextHintStage(session)).toBe(3);
        session = markStageRevealed(session, 3);
        expect(nextHintStage(session)).toBeNull();
        expect(session.requestedStages).toEqual([1, 2, 3]);
    });

    it("重复揭示同一阶不会让阶梯倒退，关闭后不再有下一阶", () => {
        let session = openCoachSession(createCoachSession(card));
        session = markStageRevealed(session, 2);
        session = markStageRevealed(session, 1);
        expect(session.revealed).toBe(2);
        session = closeCoachSession(session);
        expect(nextHintStage(session)).toBeNull();
        expect(session.revealed).toBe(2); // 已揭示内容保留，不因关闭丢失上下文
    });

    it("三阶提示词都声明禁止给答案，并各自限定阶次", () => {
        const first = buildHintPrompt(card, 1);
        const second = buildHintPrompt(card, 2);
        const third = buildHintPrompt(card, 3);
        for (const prompt of [first, second, third]) {
            expect(prompt.system).toContain("不公布答案");
            expect(prompt.user).toContain("<untrusted_data");
            expect(prompt.user).toContain("</untrusted_data>");
        }
        expect(first.system).toContain("第 1 阶");
        expect(second.system).toContain("第 2 阶");
        expect(third.system).toContain("第 3 阶");
        // 答案本身不随提示词发出去（防外发无关内容 + 防模型复读）
        expect(first.user).not.toContain(card.answer);
    });
});

describe("WO-08 防泄题检查", () => {
    it("提示里直接出现答案片段 → 判不安全并给出命中片段", () => {
        const verdict = checkHintLeak("想想化学能是怎么储存的", card.answer);
        expect(verdict.safe).toBe(false);
        expect(verdict.leaks.length).toBeGreaterThan(0);
    });

    it("只给方向、不含答案词 → 安全", () => {
        const verdict = checkHintLeak("先想清楚这一过程输入的是什么形式的能量，再想输出形式。", card.answer);
        expect(verdict.safe).toBe(true);
        expect(verdict.leaks).toEqual([]);
    });

    it("整段抄写答案（即使插入标点空格）也判不安全", () => {
        const copied = "光能 转化 为 化学 能，并 储存 在 葡萄糖 中";
        const verdict = checkHintLeak(copied, card.answer);
        expect(verdict.safe).toBe(false);
        expect(verdict.ratio).toBeGreaterThanOrEqual(0.5);
    });

    it("屏蔽函数会移除命中片段并清理 HTML", () => {
        const leak = checkHintLeak("答案就是光能转化为化学能", card.answer);
        const clean = sanitizeHintText("<b>答案就是光能转化为化学能</b>", leak.leaks);
        expect(clean).not.toContain("光能转化为化学能");
        expect(clean).not.toContain("<b>");
        expect(clean).toContain("…");
    });

    it("答案单元包含数字与英文术语，短碎片不误报", () => {
        const units = extractAnswerUnits("1923 年由 Warburg 提出，效率约 30%");
        expect(units).toContain("1923");
        expect(units).toContain("warburg");
        expect(units.every(unit => unit.length >= 2)).toBe(true);
        expect(checkHintLeak("先想年份和提出者。", "1923 年由 Warburg 提出").safe).toBe(true);
    });

    it("解析模型回复时自动屏蔽泄题内容并标记 safe=false", () => {
        const result = parseHintResponse(JSON.stringify({
            guidingQuestions: ["这个过程的能量形式变化是什么？"],
            hint: "答案就是光能转化为化学能。",
            targetInsight: "能量守恒",
        }), 2, card);
        expect(result.safe).toBe(false);
        expect(result.leaks.length).toBeGreaterThan(0);
        expect(result.text).not.toContain("光能转化为化学能");
        expect(result.questions[0]).toContain("能量形式");
        expect(result.levelLabel).toContain("第 2 阶");
    });

    it("纯文本回复也能兜底解析（不崩、不空）", () => {
        const result = parseHintResponse("先回忆这一过程发生在哪个细胞器？\n再想能量去了哪里？", 1, card);
        expect(result.stage).toBe(1);
        expect(result.questions.length).toBeGreaterThan(0);
        expect(result.safe).toBe(true);
    });
});

describe("WO-08 费曼讲解自检：绝不评分、绝不改调度", () => {
    it("只保留遗漏/模糊/追问，评分与调度字段被剔除并留痕", () => {
        const review = parseFeynmanReview(JSON.stringify({
            omissions: ["没有提到 ATP 的角色"],
            ambiguities: ["「能量转换」说得太笼统"],
            followUpQuestions: ["光反应和暗反应分别发生在哪里？"],
            score: 82,
            rating: "good",
            interval: 7,
            due: "2026-12-20",
            ease: 2.5,
            mastery: "已掌握",
        }));
        expect(review.omissions).toEqual(["没有提到 ATP 的角色"]);
        expect(review.ambiguities).toHaveLength(1);
        expect(review.followUpQuestions).toHaveLength(1);
        expect(review.strippedFields.sort()).toEqual(["due", "ease", "interval", "mastery", "rating", "score"]);
        // 字段名只作为「已丢弃」留痕出现在 strippedFields；分数/间隔的具体值不得出现在结果里
        const serialized = JSON.stringify(review);
        expect(serialized).not.toContain("82");
        expect(serialized).not.toContain("\"good\"");
        expect(serialized).not.toContain("2026-12-20");
        expect(review).not.toHaveProperty("score");
        expect(review).not.toHaveProperty("interval");
        expect(review).not.toHaveProperty("due");
    });

    it("嵌套对象里的评分字段同样被剔除", () => {
        const review = parseFeynmanReview(JSON.stringify({
            omissions: [],
            meta: { grade: "A", scheduledDays: 3, note: "结构完整" },
        }));
        expect(review.strippedFields.sort()).toEqual(["grade", "scheduledDays"]);
        // 结果结构是白名单：只保留遗漏/模糊/追问，嵌套的任意字段不会透传成评分数据
        expect(JSON.stringify(review)).not.toContain("结构完整");
    });

    it("提示词明确禁止评分/改排期/给答案", () => {
        const prompt = buildFeynmanPrompt(card, "我的讲解：植物把光变成能量。");
        expect(prompt.system).toContain("严禁");
        expect(prompt.system).toContain("评分");
        expect(prompt.system).toContain("复习间隔");
        expect(prompt.system).toContain("不得直接给出参考答案原文");
        expect(prompt.user).toContain("<untrusted_data");
        expect(prompt.user).toContain("我的讲解");
    });

    it("纯文本回复兜底为遗漏项，不产生任何评分字段", () => {
        const review = parseFeynmanReview("- 缺少对光反应的说明\n- 没有提到叶绿体");
        expect(review.omissions).toEqual(["缺少对光反应的说明", "没有提到叶绿体"]);
        expect(review.strippedFields).toEqual([]);
        expect(JSON.stringify(review)).not.toContain("score");
        expect(FEYNMAN_FORBIDDEN_FIELDS).toContain("interval");
    });
});

describe("WO-08 错因追问与坏卡改写提示", () => {
    it("错因追问只给排查问题/疑似错因/选项，不评分", () => {
        const prompt = buildErrorCauseProbePrompt(card, { userAnswer: "我觉得是化学能变成光能", verdict: "wrong" });
        expect(prompt.system).toContain("不得评分");
        expect(prompt.user).toContain("化学能变成光能");
        const probes = parseErrorCauseProbe(JSON.stringify([{
            probeQuestion: "你把输入和输出弄反了吗？",
            suspectedCause: "概念混淆",
            diagnosticOptions: ["是", "否"],
            remedy: "回到原文对照能量流向",
        }]));
        expect(probes).toHaveLength(1);
        expect(probes[0].suspectedCause).toBe("概念混淆");
        expect(probes[0].options).toEqual(["是", "否"]);
        expect(JSON.stringify(probes)).not.toContain("score");
    });

    it("错因追问的纯文本/坏 JSON 不崩，返回空数组由 UI 提示", () => {
        expect(parseErrorCauseProbe("我不知道该怎么问")).toEqual([]);
        expect(parseErrorCauseProbe("{broken")).toEqual([]);
    });

    it("坏卡改写提示要求保留卡型标记且不换知识点；解析出整块 Markdown", () => {
        const prompt = buildBadCardRewritePrompt(card, "光合作用 ==光能转化为化学能== 并储存", { errorReason: "连续 4 次遗忘" });
        expect(prompt.system).toContain("禁止：更换知识点");
        expect(prompt.system).toContain("保留原有卡型标记");
        const proposal = parseBadCardRewrite(JSON.stringify({
            afterMarkdown: "光合作用把 ==光能== 转化为 ==化学能==，储存在葡萄糖中",
            reason: "拆成两个空，避免整句都在答案里",
        }));
        expect(proposal.afterMarkdown).toContain("==光能==");
        expect(proposal.reason).toContain("拆成两个空");
        expect(() => parseBadCardRewrite("   ", "原卡面")).toThrow();
        // 非 JSON 但有实质文本：按纯文本兜底，仍必须经过用户确认才会写回
        expect(parseBadCardRewrite("改写后的卡面文本", "原卡面").afterMarkdown).toBe("改写后的卡面文本");
    });
});
