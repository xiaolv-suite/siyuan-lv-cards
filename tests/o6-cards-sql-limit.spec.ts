/**
 * 2027.1.0 O6：闪卡仓剩余 SQL 无 LIMIT 清零回归（静态契约 + 分片上限）。
 * 覆盖无法在纯单测中直接触发的 bootstrap / Svelte 查询点，防止后续回潮。
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(__dirname, "..");
const read = (rel: string) => readFileSync(join(ROOT, rel), "utf8");

describe("O6 cards SQL LIMIT 清零静态契约", () => {
    it("manager.svelte 标签补全按 ≤64 分片并带显式 LIMIT", () => {
        const src = read("src/ui/manager.svelte");
        const m = src.match(/function enrichBlocksWithSqlTags[\s\S]*?for \(let i = 0; i < ids\.length; i \+= (\d+)\)[\s\S]*?LIMIT \$\{chunk\.length\}/);
        expect(m).toBeTruthy();
        expect(Number(m![1])).toBeLessThanOrEqual(64);
    });

    it("maintenance-page.svelte 知识图谱双向 refs 查询带显式 LIMIT", () => {
        const src = read("src/ui/maintenance-page.svelte");
        expect(src).toMatch(/SELECT DISTINCT def_block_id AS id FROM refs WHERE block_id = '\$\{escaped\}' ORDER BY def_block_id LIMIT 200/);
        expect(src).toMatch(/SELECT DISTINCT block_id AS id FROM refs WHERE def_block_id = '\$\{escaped\}' ORDER BY block_id LIMIT 200/);
    });

    it("dialog-actions.ts / host-delegates.ts 按 ≤64 分片且带显式 LIMIT", () => {
        const dialog = read("src/bootstrap/dialog-actions.ts");
        expect(dialog).toContain("SQL_QUERY_CHUNK_SIZE");
        expect(dialog).toContain("LIMIT ${chunk.length}");
        expect(dialog).toContain("for (let offset = 0; offset < uniqueIDs.length; offset += SQL_QUERY_CHUNK_SIZE)");

        const host = read("src/bootstrap/host-delegates.ts");
        expect(host).toContain("for (let offset = 0; offset < uniqueIDs.length; offset += SQL_QUERY_CHUNK_SIZE)");
        expect(host).toContain("LIMIT ${chunk.length}");
        const chunkSizeSource = read("src/api/siyuan.ts");
        const constMatch = chunkSizeSource.match(/export const SQL_QUERY_CHUNK_SIZE = (\d+);/);
        expect(constMatch).toBeTruthy();
        expect(Number(constMatch![1])).toBeLessThanOrEqual(64);
    });

    it("due-shared.ts / report-writer.ts / review-queue-quality.ts / siyuan.ts 的 id IN 查询均有显式 LIMIT", () => {
        expect(read("src/api/due-shared.ts")).toMatch(/SELECT id, type, markdown, ial FROM blocks WHERE id IN \(\$\{safeIDs\}\) LIMIT \$\{ids\.length\}/);
        expect(read("src/core/report-writer.ts")).toMatch(/SELECT id FROM blocks WHERE box='\$\{safe\}' AND id IN \(\$\{chunk\}\) LIMIT \$\{slice\.length\}/);
        expect(read("src/core/review-queue-quality.ts")).toMatch(/SELECT id, ial, markdown FROM blocks WHERE id IN \(\$\{safeIDs\}\) LIMIT \$\{ids\.length\}/);
        const siyuan = read("src/api/siyuan.ts");
        expect(siyuan).toMatch(/SELECT id, root_id, box FROM blocks WHERE id IN \(\$\{chunk\}\) LIMIT \$\{chunkIDs\.length\}/);
        expect(siyuan).toMatch(/SELECT id, content FROM blocks WHERE id IN \(\$\{chunk\}\) LIMIT \$\{chunkIDs\.length\}/);
    });

    it("review-breadcrumbs.ts 递归祖先 CTE 深度受限且有显式 LIMIT", () => {
        const sql = read("src/core/review-breadcrumbs.ts");
        expect(sql).toContain("a.depth < 10");
        expect(sql).toContain("ORDER BY depth DESC LIMIT 12");
    });
});
