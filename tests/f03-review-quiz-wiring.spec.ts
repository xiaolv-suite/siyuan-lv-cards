/**
 * F-03 复习页 wiring 锁：quiz 计数必须随快照写入、在开场恢复/退出突击/重置现场时一致回填，
 * 撤销恢复后 persistSession() 同样落盘 undo 恢复出的 quiz 计数（否则重载回 0 失真）。
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const read = (rel: string) => readFileSync(resolve(import.meta.dirname, "..", rel), "utf8");

describe("F-03 review.svelte 会话快照 quiz 计数接线", () => {
    const src = read("src/ui/review.svelte");

    it("persistSession 把当前 quiz 计数写入会话快照", () => {
        const block = src.slice(src.indexOf("function persistSession()"), src.indexOf("function persistSession()") + 520);
        expect(block).toMatch(/createSessionSnapshot\([\s\S]*sessionQuizTotal,\s*sessionQuizCorrect\s*\)/);
    });

    it("开场恢复与退出突击恢复分支均回填 restored.quizTotal/quizCorrect", () => {
        expect((src.match(/sessionQuizTotal\s*=\s*restored\.quizTotal;/g) || []).length).toBeGreaterThanOrEqual(2);
        expect((src.match(/sessionQuizCorrect\s*=\s*restored\.quizCorrect;/g) || []).length).toBeGreaterThanOrEqual(2);
    });

    it("撤销恢复后 persistSession 在恢复 quiz 计数之后落盘", () => {
        const undoIdx = src.indexOf("if (snap.quizTotal !== undefined) sessionQuizTotal = snap.quizTotal;");
        const persistIdx = src.indexOf("persistSession(); // 撤销后的计数同样落盘", undoIdx);
        expect(undoIdx).toBeGreaterThan(0);
        expect(persistIdx).toBeGreaterThan(undoIdx);
    });

    it("重置现场同时清空 quiz 计数", () => {
        expect(src).toMatch(/sessionQuizTotal\s*=\s*resetProgress\.quizTotal;/);
        expect(src).toMatch(/sessionQuizCorrect\s*=\s*resetProgress\.quizCorrect;/);
    });
});
