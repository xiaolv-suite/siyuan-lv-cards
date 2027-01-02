/**
 * T-P2-11：静态接线与双语文案契约——
 * ① 复习态连错 ≥4 次水蛭急救条（AI 拆 2 张短卡 / 原地改写 / 先暂停）；
 * ② 考试计划剩余 ≤30 天自动提示「开启考前冲刺压缩排期」；
 * ③ 两份 i18n 新增键齐全且占位符一致；数据零污染（无持久化写入）。
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const read = (rel: string) => readFileSync(resolve(root, rel), "utf8").replace(/\r\n/g, "\n");

function extractRule(src: string, selector: string, fromIndex = 0): string {
    const start = src.indexOf(selector, fromIndex);
    if (start < 0) throw new Error(`missing rule: ${selector}`);
    const open = src.indexOf("{", start);
    let depth = 0;
    for (let i = open; i < src.length; i += 1) {
        if (src[i] === "{") depth += 1;
        else if (src[i] === "}") {
            depth -= 1;
            if (depth === 0) return src.slice(open + 1, i);
        }
    }
    throw new Error(`unclosed rule: ${selector}`);
}

describe("T-P2-11 水蛭急救条（review.svelte 接线）", () => {
    const src = read("src/ui/review.svelte");

    it("纯内存计数：Cram 与普通评分两条路径都按评分记录连错/清零", () => {
        expect(src).toContain('from "@/core/leech-rescue"');
        expect(src).toMatch(/let wrongStreaks = \$state<WrongStreakMap>\(\{\}\);/);
        const recordCalls = src.match(/recordRescueRating\(card\.cardID, rating\);/g) ?? [];
        expect(recordCalls.length, "分别在 Cram 与普通轨道记录评分").toBe(2);
        // Cram 分支内（settleRateOp 后立即记录）
        expect(src).toMatch(/settleRateOp\(ratingOpStream, rateOpId, "applied"\);\s*writeSucceeded = true;\s*recordRescueRating\(card\.cardID, rating\);/);
        // 普通分支内（内核回执成功后）
        expect(src).toMatch(/settleRateOp\(ratingOpStream, rateOpId, "applied", \{ v2EventID \}\);\s*writeSucceeded = true;\s*recordRescueRating\(card\.cardID, rating\);/);
    });

    it("急救条位于卡面顶部（水蛭预警条之前）并提供三个出口", () => {
        const barIdx = src.indexOf('data-testid="leech-rescue-bar"');
        const bannerIdx = src.indexOf('data-testid="review-leech-warning"');
        expect(barIdx).toBeGreaterThan(0);
        expect(bannerIdx).toBeGreaterThan(barIdx);
        expect(src).toContain('data-testid="leech-rescue-ai-split"');
        expect(src).toContain('data-testid="leech-rescue-rewrite"');
        expect(src).toContain('data-testid="leech-rescue-pause"');
        expect(src).toContain("rescueSplitWithAI()");
        expect(src).toContain("openInlineEditor()");
        expect(src).toContain("suspendToday()");
        expect(src).toContain("shouldOfferLeechRescue(wrongStreaks");
    });

    it("AI 拆卡：出网门禁 → 读原卡 Markdown（sqlQuery 兜底）→ openAIWizard(拆分素材) → 清连错", () => {
        const start = src.indexOf("async function rescueSplitWithAI()");
        expect(start).toBeGreaterThan(0);
        const end = src.indexOf("async function next(", start);
        const fn = src.slice(start, end > start ? end : start + 4000);
        expect(fn).toContain("checkAiEgressAllowed");
        expect(fn).toContain("if (!egress.ok)");
        expect(fn).toContain("getBlockMarkdown(blockID)");
        expect(fn).toContain("SELECT content, markdown FROM blocks WHERE id =");
        expect(fn).toContain("buildLeechSplitMaterial(md, { lang: rescueLang() })");
        expect(fn).toContain("openWizard(");
        expect(fn).toContain("clearRescueFor(card.cardID)");
        expect(fn).toContain("leechRescueNoPlugin");
    });

    it("原地改写保存成功与先暂停后清除连错", () => {
        const saveStart = src.indexOf("async function saveInlineCardEdit");
        const saveFn = src.slice(saveStart, saveStart + 900);
        expect(saveFn).toContain("clearRescueFor(current?.cardID)");
        const suspendStart = src.indexOf("async function suspendToday");
        const suspendFn = src.slice(suspendStart, suspendStart + 900);
        expect(suspendFn).toContain("persisted = true;");
        expect(suspendFn).toContain("clearRescueFor(cardID)");
    });

    it("急救条含窄屏 680 断点（换行 + 44px 触控热区）并使用语义化 token（深浅主题自适应）", () => {
        const css = src.slice(src.indexOf("<style"));
        const rule = extractRule(css, ".lv-rescue-bar {");
        expect(rule).toContain("flex-wrap: wrap");
        const mediaIdx = css.indexOf("@media (max-width: 680px)", css.indexOf(".lv-rescue-bar {"));
        const media = css.slice(mediaIdx, mediaIdx + 600);
        expect(media).toContain(".lv-rescue-bar");
        expect(media).toContain("min-height: 44px");
        expect(rule).toContain("var(--lv-color-brand)");
        expect(rule).toContain("var(--lv-color-surface)");
    });
});

describe("T-P2-11 考前冲刺压缩排期（exam-page.svelte 接线）", () => {
    const src = read("src/ui/exam-page.svelte");

    it("≤30 天自动提示；扫描只读 → 用户 lvConfirm 确认 → 才写入内核", () => {
        expect(src).toContain("evaluateExamSprintPrompt(plan, Date.now())");
        expect(src).toContain('data-testid="exam-sprint-prompt"');
        expect(src).toContain('data-testid="exam-sprint-start"');
        expect(src).toContain('data-testid="exam-sprint-dismiss"');
        expect(src).toContain('data-testid="exam-sprint-note"');
        const start = src.indexOf("async function startExamSprint(");
        const fn = src.slice(start, start + 5000);
        const previewIdx = fn.indexOf("await previewExamSprint(");
        const confirmIdx = fn.indexOf("await lvConfirm(");
        const applyIdx = fn.indexOf("await applyExamSprintMoves(");
        expect(previewIdx).toBeGreaterThan(0);
        expect(confirmIdx).toBeGreaterThan(previewIdx);
        expect(applyIdx).toBeGreaterThan(confirmIdx);
        // 无超期 / 不足 2 天 / 不可压缩 在确认前直接返回，不写
        expect(fn).toContain('sp.reason === "no-overflow"');
        expect(fn).toContain('sp.reason === "not-enough-days"');
        expect(fn).toContain("if (!confirmed)");
        expect(fn).toContain("sprintCancelled");
        // 结果如实报告 applied/failed
        expect(fn).toContain("result.failed === 0");
        expect(fn).toContain("sprintPartial");
    });

    it("提示条含 430 断点（竖排 + 44px 触控热区）与语义化 token", () => {
        const css = src.slice(src.indexOf("<style"));
        const rule = extractRule(css, ".lv-plan-sprint {");
        expect(rule).toContain("flex-wrap: wrap");
        expect(rule).toContain("var(--lv-color-brand)");
        expect(rule).toContain("var(--lv-color-surface)");
        const mediaIdx = css.indexOf("@media (max-width: 430px)", css.indexOf(".lv-plan-sprint {"));
        expect(mediaIdx).toBeGreaterThan(0);
        expect(css.slice(mediaIdx, mediaIdx + 400)).toContain("min-height: 44px");
    });
});

describe("T-P2-11 双语 i18n 与数据零污染", () => {
    const zh = JSON.parse(read("public/i18n/zh-CN.json"));
    const en = JSON.parse(read("public/i18n/en.json"));
    const placeholders = (s: string) => [...String(s).matchAll(/\$\{[a-zA-Z0-9_]+\}/g)].map((m) => m[0]).sort();

    it("新增 review.leechRescue* 键中英齐全、非空且占位符一致", () => {
        const keys = [
            "leechRescueHint", "leechRescueSplit", "leechRescueRewrite", "leechRescuePause",
            "leechRescueSplitting", "leechRescueSplitOpened", "leechRescueNoPlugin",
            "leechRescueNoContent", "leechRescuePaused",
        ];
        for (const key of keys) {
            expect(typeof zh.review[key], `zh review.${key}`).toBe("string");
            expect(typeof en.review[key], `en review.${key}`).toBe("string");
            expect(zh.review[key].length).toBeGreaterThan(0);
            expect(en.review[key].length).toBeGreaterThan(0);
            expect(placeholders(zh.review[key])).toEqual(placeholders(en.review[key]));
        }
        expect(zh.review.leechRescueSplit).toContain("AI 拆成 2 张短卡");
        expect(zh.review.leechRescueRewrite).toContain("原地改写");
        expect(zh.review.leechRescuePause).toContain("先暂停");
        expect(zh.review.leechRescueHint).toContain("这张卡总忘");
    });

    it("新增 exam.sprint* 键中英齐全、非空且占位符一致", () => {
        const keys = [
            "sprintPromptTitle", "sprintPromptDesc", "sprintToday", "sprintAction", "sprintDismiss",
            "sprintScanning", "sprintNoOverflow", "sprintNotEnoughDays", "sprintIneligible",
            "sprintConfirmTitle", "sprintConfirmBody", "sprintConfirmDates", "sprintConfirmSuspended",
            "sprintCancelled", "sprintApplied", "sprintPartial", "sprintFailed", "sprintAllFailed", "sprintTruncated",
        ];
        for (const key of keys) {
            expect(typeof zh.exam[key], `zh exam.${key}`).toBe("string");
            expect(typeof en.exam[key], `en exam.${key}`).toBe("string");
            expect(zh.exam[key].length).toBeGreaterThan(0);
            expect(en.exam[key].length).toBeGreaterThan(0);
            expect(placeholders(zh.exam[key]), `placeholders exam.${key}`).toEqual(placeholders(en.exam[key]));
        }
        expect(zh.exam.sprintPromptTitle).toContain("距考试还剩 ${days} 天");
        expect(zh.exam.sprintPromptDesc).toContain("至少复习 2 轮");
        expect(zh.exam.sprintConfirmBody).toContain("${rounds}");
        expect(en.exam.sprintPromptTitle).toContain("${days}");
    });

    it("数据零污染：水蛭连错计数只在内存，排期只改内核到期日且只在确认后调用写入", () => {
        const leech = read("src/core/leech-rescue.ts");
        // leech-rescue 纯函数：不触碰存储/内核/revlog
        expect(leech).not.toMatch(/localStorage|sessionStorage|appendRevlog|setBlockAttrs|updateBlock|fetch\(|siyuan/i);
        const coreSprint = read("src/core/exam-sprint.ts");
        expect(coreSprint).not.toMatch(/fetch\(|setV2CardsDue|batchSetRiffCards|updateBlock|localStorage/i);
        const runner = read("src/ui/exam-sprint-runner.ts");
        // 写入仅 2 条既有通道
        expect(runner).toContain("setV2CardsDueSafe");
        expect(runner).toContain("batchSetRiffCardsDueTime");
        expect(runner).not.toMatch(/updateBlock|appendRevlog|setBlockAttrs|material/i);
        // review 的状态声明为内存 $state，不写回 revlog
        const review = read("src/ui/review.svelte");
        expect(review).toContain("let wrongStreaks = $state<WrongStreakMap>({});");
        expect(review).not.toContain("custom-lv-wrong-streak");
    });
});
