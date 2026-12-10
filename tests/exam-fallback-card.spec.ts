import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { buildWrongQuestionFallbackCardMarkdown } from "../src/bootstrap/ecosystem-setup";

describe("考试错题自动联动：独立卡面与默认开关", () => {
  it("题干+选项+答案生成完整卡面，不再出现“见题目解析”废卡", () => {
    const markdown = buildWrongQuestionFallbackCardMarkdown({
      question: "一段路程",
      options: ["10km", "20km"],
      answer: "20km",
    });
    expect(markdown).toBe("一段路程 A. 10km B. 20km ==20km==");
    expect(markdown).not.toContain("见题目解析");
  });

  it("答案缺失时用解析兜底；两者都没有则拒绝生成", () => {
    expect(buildWrongQuestionFallbackCardMarkdown({ question: "题干", analysis: "解析内容" }))
      .toBe("题干 ==解析内容==");
    expect(buildWrongQuestionFallbackCardMarkdown({ question: "题干" })).toBeNull();
    expect(buildWrongQuestionFallbackCardMarkdown({ answer: "A" })).toBeNull();
  });

  it("exam-to-cards 规则默认关闭，避免用户未开启就自动生成卡片", () => {
    const source = readFileSync(
      path.resolve(__dirname, "../src/bootstrap/ecosystem-setup.ts"),
      "utf8",
    );
    expect(source).toMatch(/id: "rule-exam-to-cards"[\s\S]{0,400}?enabled: false/);
  });
});
