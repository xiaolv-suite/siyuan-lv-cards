import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

function read(rel: string): string {
    return readFileSync(resolve(import.meta.dirname, "..", rel), "utf8");
}

describe("SiYuan 3.9 V2 SQL 收口（§4.2）", () => {
    it("全库搜索不再用永远为空的 ial LIKE data-flashcard-source='true' 过滤", () => {
        const src = read("src/bootstrap/ecosystem-setup.ts");
        expect(src).not.toContain('ial LIKE \'%data-flashcard-source="true"%\'');
        expect(src).toContain("custom-riff-decks");
    });

    it("沉睡知识 SQL 不再依赖 IAL 中不存在的 data-flashcard-source='false' 过滤", () => {
        const src = read("src/ui/dashboard.svelte");
        expect(src).not.toContain('ial NOT LIKE \'%data-flashcard-source="false"%\'');
    });

    it("管理页原生管理接线到 manageCards / saveStudyPolicy / saveTag / setTagAssignments", () => {
        const src = read("src/ui/manager.svelte");
        const adapter = read("src/api/v2-adapter.ts");
        expect(src).toContain("setV2CardFlag");
        expect(src).toContain("setV2CardPreset");
        expect(src).toContain("saveV2NotebookStudyPolicy");
        expect(src).toContain("saveV2CardTag");
        expect(src).toContain("assignV2CardTags");
        expect(adapter).toContain('manageFlashcards({');
        expect(adapter).toContain("saveFlashcardStudyPolicy");
        expect(adapter).toContain("saveFlashcardTag");
        expect(adapter).toContain("setFlashcardTagAssignments");
    });
});
