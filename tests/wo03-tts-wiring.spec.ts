/**
 * WO-03：复习页分面 TTS 接线（源码级契约）。
 * 只钉接线点：听写自动朗读必须显式 trigger:"auto"、切卡 onCardChange、销毁 dispose，
 * 并且旧的单次 utterance 直连已全部退出复习页。
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import zh from "../public/i18n/zh-CN.json";
import en from "../public/i18n/en.json";

const reviewSrc = readFileSync(resolve(import.meta.dirname, "../src/ui/review.svelte"), "utf8");
const settingsSrc = readFileSync(resolve(import.meta.dirname, "../src/ui/settings.svelte"), "utf8");

describe("WO-03 复习页分面 TTS", () => {
    it("由 createTtsSession 统一管理，并保留听写自动朗读（positive）", () => {
        expect(reviewSrc).toContain("createTtsSession");
        expect(reviewSrc).toContain("allowAutomatic: true");
        expect(reviewSrc).toMatch(/speakText\(expectedText,\s*\{\s*trigger:\s*"auto"\s*\}\)/);
        expect(reviewSrc).toContain('trigger: "auto"');
    });

    it("切卡与销毁走 onCardChange / dispose，旧单次 utterance 直连已移除（negative）", () => {
        expect(reviewSrc).toContain("onCardChange(");
        expect(reviewSrc).toContain(".dispose()");
        expect(reviewSrc).not.toContain("activeUtterance");
        expect(reviewSrc).not.toContain("speakReviewText");
        expect(reviewSrc).not.toContain("speakAnswerText");
        expect(reviewSrc).not.toContain("speechSynthesis.cancel");
    });
});

describe("WO-03 顶栏直达复习设置开关", () => {
    it("设置页有开关行并复用 settings.ts 的 topbarDirectReview（positive）", () => {
        expect(settingsSrc).toContain("draft.topbarDirectReview");
        expect(settingsSrc).toContain("t.settings.topbarDirectReviewLabel");
        expect(settingsSrc).toContain("t.settings.topbarDirectReviewHint");
        // 搜索关键词：模块与外观两组都能搜到「顶栏 / 直达复习」
        expect(settingsSrc).toMatch(/modules:\s*\[[^\]]*topbarDirectReviewLabel/);
        expect(settingsSrc).toMatch(/appearance:\s*\[[^\]]*topbarDirectReviewLabel/);
    });

    it("中英 i18n 键成对存在（negative：缺一即报错）", () => {
        expect(zh.settings).toHaveProperty("topbarDirectReviewLabel");
        expect(zh.settings).toHaveProperty("topbarDirectReviewHint");
        expect(en.settings).toHaveProperty("topbarDirectReviewLabel");
        expect(en.settings).toHaveProperty("topbarDirectReviewHint");
    });
});
