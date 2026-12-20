/**
 * 真机 P1 回归（msg#12856）：模板设计器打不开
 * `打开模板设计器失败：request superseded by a newer request: v2:listEntities`
 *
 * 根因：`v2-client` 的读请求曾默认用 `latestKey = v2:<endpoint>` 做「最新者胜」，
 * 设计器同时读 cardSchema + cardTemplate，两次 `listEntities` 共用一个逻辑键，
 * 后一个把前一个 abort 掉 → 设计器读取必然失败（topic#150 LV-B-01 已改为默认不共享）。
 *
 * 本文件锁三件事：
 * 1) 显式共享 latestKey 时并发读仍会互相顶掉（requestWithPolicy 语义不变）；
 * 2) 默认不传 latestKey 时两个不同实体的并发读都成功（LV-B-01）；
 * 3) 设计器专用的两个独立 latestKey 并发读都成功（修复点保留）。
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
    it("不传 options（topic#150 起默认不共享 latestKey）时，两个不同实体的并发读都成功", async () => {
        // LV-B-01：默认不再按 v2:listEntities 最新者胜互相取消，两路并发读各自返回
        const results = await Promise.allSettled([
            listFlashcardEntities({ entityType: "cardSchema", options: { limit: 1, offset: 0 }, probe: "default-key-a" }),
            listFlashcardEntities({ entityType: "cardTemplate", options: { limit: 1, offset: 0 }, probe: "default-key-b" }),
        ]);
        expect(results.map(result => result.status)).toEqual(["fulfilled", "fulfilled"]);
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
