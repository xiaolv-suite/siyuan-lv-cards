/**
 * 真机 P1 回归（msg#12856）：模板设计器打不开
 * `打开模板设计器失败：request superseded by a newer request: v2:listEntities`
 *
 * 根因：`v2-client` 的读请求默认用 `latestKey = v2:<endpoint>` 做「最新者胜」，
 * 设计器同时读 cardSchema + cardTemplate，两次 `listEntities` 共用一个逻辑键，
 * 后一个把前一个 abort 掉 → 设计器读取必然失败。
 *
 * 本文件锁三件事：
 * 1) 共享 latestKey 时并发读确实会互相顶掉（证明不是误判）；
 * 2) 设计器专用的两个独立 latestKey 并发读都成功（修复点）；
 * 3) `listFlashcardEntities` 把调用方 options 透传给请求策略（否则修复无效）。
 */
import { describe, expect, it } from "vitest";
import { StaleRequestError, requestWithPolicy } from "@/libs/request";
import { listFlashcardEntities } from "@/api/v2-client";
import { TEMPLATE_EDITOR_LIST_KEYS } from "@/bootstrap/export-actions";

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

describe("requestWithPolicy latestKey 语义（P1 背景）", () => {
    it("同一个 latestKey 的并发请求：后发者顶掉前一个", async () => {
        const slow = (value: string, ms: number) => async () => {
            await delay(ms);
            return value;
        };
        const first = requestWithPolicy(slow("first", 30), { latestKey: "v2:listEntities:test-shared", retries: 0 });
        const second = requestWithPolicy(slow("second", 5), { latestKey: "v2:listEntities:test-shared", retries: 0 });
        const [a, b] = await Promise.allSettled([first, second]);
        expect(a.status).toBe("rejected");
        expect((a as PromiseRejectedResult).reason).toBeInstanceOf(StaleRequestError);
        expect(b.status).toBe("fulfilled");
    });

    it("不同 latestKey 的并发请求：互不影响，都成功", async () => {
        const slow = (value: string, ms: number) => async () => {
            await delay(ms);
            return value;
        };
        const results = await Promise.all([
            requestWithPolicy(slow("schema", 25), { latestKey: TEMPLATE_EDITOR_LIST_KEYS.schema, retries: 0 }),
            requestWithPolicy(slow("template", 5), { latestKey: TEMPLATE_EDITOR_LIST_KEYS.template, retries: 0 }),
        ]);
        expect(results).toEqual(["schema", "template"]);
    });
});

describe("listFlashcardEntities 并发（P1 修复验证）", () => {
    it("不传 options（默认共享 v2:listEntities）时，两个不同实体的并发读会互相顶掉", async () => {
        // 这是修复前设计器遇到的真实形态：默认键相同 → 一个 fulfilled、一个 stale
        const results = await Promise.allSettled([
            listFlashcardEntities({ entityType: "cardSchema", options: { limit: 1, offset: 0 }, probe: "default-key-a" }),
            listFlashcardEntities({ entityType: "cardTemplate", options: { limit: 1, offset: 0 }, probe: "default-key-b" }),
        ]);
        const rejected = results.filter(result => result.status === "rejected") as PromiseRejectedResult[];
        expect(rejected).toHaveLength(1);
        expect(String(rejected[0]!.reason?.message ?? rejected[0]!.reason)).toContain("v2:listEntities");
    });

    it("设计器按实体类型分键后，两个并发读都成功且返回内核数据", async () => {
        const [schemaRes, templateRes] = await Promise.all([
            listFlashcardEntities(
                { entityType: "cardSchema", options: { limit: 1, offset: 0 }, probe: "designer-schema" },
                { latestKey: TEMPLATE_EDITOR_LIST_KEYS.schema, retries: 1 },
            ),
            listFlashcardEntities(
                { entityType: "cardTemplate", options: { limit: 1, offset: 0 }, probe: "designer-template" },
                { latestKey: TEMPLATE_EDITOR_LIST_KEYS.template, retries: 1 },
            ),
        ]);
        // 测试宿主 fetchSyncPost 返回 {code:0,data:{}}：能 resolve 即说明未被 supersede
        expect(schemaRes).toBeTypeOf("object");
        expect(templateRes).toBeTypeOf("object");
    });

    it("设计器键与默认键不同（避免被工作台列表请求顶掉）", () => {
        expect(TEMPLATE_EDITOR_LIST_KEYS.schema).not.toBe("v2:listEntities");
        expect(TEMPLATE_EDITOR_LIST_KEYS.template).not.toBe("v2:listEntities");
        expect(TEMPLATE_EDITOR_LIST_KEYS.schema).not.toBe(TEMPLATE_EDITOR_LIST_KEYS.template);
    });
});
