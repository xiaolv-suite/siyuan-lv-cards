/**
 * wave2 2026-12-16 回归（M-09 卡面净化 / M-17 恢复无 revlog 快照保留分片）
 */
import { describe, it, expect } from "vitest";
import {
    formatMarkdownToSafeHtml,
    renderUnifiedCardFace,
    buildCreationMaskPreview,
    sanitizeReviewCardDomHtml,
} from "@/core/card-face";
import {
    MemoryRevlogShardStorage,
    revlogShardKey,
} from "@/core/revlog-shards";
import { createStorageCoordinator } from "@/core/storage-coordinator";
import { createExternalCardIntake } from "@/core/external-card-intake";

function shardFile(deviceId: string, month: string, cards: string[]) {
    return {
        v: 1,
        deviceId,
        month,
        records: cards.map((cardID, idx) => ({
            v: 1,
            eventId: `${deviceId}-${month}-${cardID}-${idx}`,
            deviceId,
            seq: idx + 1,
            op: "append" as const,
            recordedAt: `${month}-01T00:00:00.000Z`,
            entry: {
                ts: Date.parse(`${month}-01T00:00:00.000Z`),
                cardID,
                deckID: "deck-1",
                blockID: `blk-${cardID}`,
                rating: 3,
                source: "native" as const,
            },
        })),
    };
}

const SVG_XSS_PAYLOAD =
    '<svg viewBox="0 0 100 100" onload="alert(1)">' +
    '<foreignObject><iframe srcdoc="&lt;script&gt;alert(1)&lt;/script&gt;"></iframe></foreignObject>' +
    '<style>@import url(https://evil.example/x.css);</style>' +
    '<script>alert(1)</script>' +
    '<image href="https://evil.example/p.png" />' +
    '<circle cx="50" cy="50" r="40" />' +
    "</svg>";

describe("wave2 M-09 卡面净化", () => {
    it("formatMarkdownToSafeHtml 对原始 SVG 执行白名单净化：禁 foreignObject/iframe/style/srcdoc/远程资源，保留合法图形", () => {
        const html = formatMarkdownToSafeHtml(`流程图：${SVG_XSS_PAYLOAD}`);
        expect(html).toContain("<svg");
        expect(html).toContain("<circle");
        expect(html).not.toMatch(/foreignObject/i);
        expect(html).not.toMatch(/<iframe/i);
        expect(html).not.toMatch(/srcdoc/i);
        expect(html).not.toMatch(/<style/i);
        expect(html).not.toContain("@import");
        expect(html).not.toContain("evil.example");
        expect(html).not.toMatch(/<script/i);
        expect(html).not.toMatch(/\sonload\s*=/i);
    });

    it("sanitizeReviewCardDomHtml 移除 iframe/style/活动样式与远程图片，保留本地图片与正文", () => {
        const html = sanitizeReviewCardDomHtml(
            '<div class="lv-card">' +
            '<iframe src="https://evil.example/frame"></iframe>' +
            '<style>@import url(https://evil.example/x.css);</style>' +
            '<p style="background:url(https://evil.example/bg.png)">正文</p>' +
            '<p style="color:#333">保留样式</p>' +
            '<img src="https://evil.example/track.png" alt="remote">' +
            '<img src="assets/ok.png" alt="local">' +
            "</div>",
        );
        expect(html).not.toMatch(/<iframe/i);
        expect(html).not.toMatch(/<style/i);
        expect(html).not.toContain("@import");
        expect(html).not.toContain("evil.example");
        expect(html).not.toContain("url(");
        expect(html).toContain('src="assets/ok.png"');
        expect(html).toContain("正文");
        expect(html).toContain("color:#333");
    });

    it("renderUnifiedCardFace 问答/挖空输出均经过净化，AI/预览 {@html} 无 XSS 与外发面", () => {
        const qa = renderUnifiedCardFace({
            question: `题干 ${SVG_XSS_PAYLOAD}`,
            answer: `答案 ![remote](https://evil.example/a.png) ${SVG_XSS_PAYLOAD}`,
            template: "qa",
        });
        expect(qa.questionHtml).not.toMatch(/foreignObject|<iframe|<style|srcdoc|evil\.example/i);
        expect(qa.answerHtml).not.toMatch(/foreignObject|<iframe|<style|srcdoc/i);

        const cloze = renderUnifiedCardFace({ markdown: `端口 ==80== ${SVG_XSS_PAYLOAD}` });
        expect(cloze.answerHtml).not.toMatch(/foreignObject|<iframe|<style|srcdoc|evil\.example/i);
    });

    it("buildCreationMaskPreview（制卡弹窗/属性问答预览）输出已净化", () => {
        const qa = buildCreationMaskPreview({
            template: "qa",
            q: `问题 ${SVG_XSS_PAYLOAD}`,
            a: `答案 ${SVG_XSS_PAYLOAD}`,
        });
        expect(qa.questionHtml).not.toMatch(/foreignObject|<iframe|<style|srcdoc|evil\.example/i);
        expect(qa.answerHtml).not.toMatch(/foreignObject|<iframe|<style|srcdoc|evil\.example/i);

        const cloze = buildCreationMaskPreview({
            template: "cloze",
            q: `端口 ____ ${SVG_XSS_PAYLOAD}`,
            a: "80",
        });
        expect(cloze.questionHtml).not.toMatch(/foreignObject|<iframe|<style|srcdoc|evil\.example/i);
        expect(cloze.answerHtml).not.toMatch(/foreignObject|<iframe|<style|srcdoc|evil\.example/i);
    });
});

describe("wave2 M-07 闪卡侧：显式 zeroCopy:false 必须尊重，走独立原子卡", () => {
    it("sourceBlockId + qid 但 zeroCopy:false 时创建独立文档而非原块入组", async () => {
        let createDocCount = 0;
        const attrsWritten: Array<{ id: string; attrs: Record<string, string> }> = [];
        const enrolled: Array<{ deckID: string; blockID: string }> = [];
        const intake = createExternalCardIntake({
            load: async () => null,
            save: async () => {},
            targetNotebook: async () => "nb-1",
            find: async () => null,
            create: async () => { createDocCount++; return "doc-copy"; },
            attrs: async (id, attrs) => { attrsWritten.push({ id, attrs }); },
            firstBlock: async () => "blk-copy",
            ensureDeck: async () => "deck-exam",
            enroll: async (deckID, blockID) => { enrolled.push({ deckID, blockID }); },
            inbox: async () => {},
            verifySourceBlock: async () => true,
        });

        const res = await intake({
            content: "错题题干",
            sourceBlockId: "20261202100000-qorigin",
            sourceDocId: "20261202100000-docorig",
            deckName: "小驴考试错题回炉",
            qid: "exam-q-89",
            cardAttrs: { "custom-exam-card-qid": "exam-q-89", "custom-exam-qid": "exam-q-89" },
            zeroCopy: false,
        } as any, "atomic");

        expect(res.ok).toBe(true);
        expect(createDocCount).toBe(1);
        expect(res.data?.zeroCopy).not.toBe(true);
        expect(res.data?.createdBlockID).toBe("blk-copy");
        expect(enrolled).toEqual([{ deckID: "deck-exam", blockID: "blk-copy" }]);
        expect(attrsWritten.some((a) => a.id === "doc-copy" && a.attrs["custom-exam-qid"] === "exam-q-89")).toBe(true);
        expect(attrsWritten.some((a) => a.id === "20261202100000-qorigin")).toBe(false);
    });
});

describe("wave2 M-17 恢复无 revlog 快照保留现有分片", () => {
    it("restoreData 仅还原 settings（不含 revlog.json）时不得 purge 当前 revlog 分片", async () => {
        const storage = new MemoryRevlogShardStorage();
        storage.files.set(
            revlogShardKey("dev-own", "2026-12"),
            shardFile("dev-own", "2026-12", ["card-own"]),
        );
        storage.files.set("revlog.json", { version: 2, sharded: true, entries: [] });
        const stores: Record<string, unknown> = {
            "settings.json": { theme: "dark" },
            "revlog.json": { version: 2, sharded: true, entries: [] },
        };
        const coordinator = createStorageCoordinator({
            loadData: async (key) => stores[key] ?? null,
            saveData: async (key, value) => { stores[key] = value; },
            getIsUnloading: () => false,
            revlogShardStorage: storage,
        });

        const ok = await coordinator.restoreData({
            stores: { "settings.json": { theme: "light" } },
        });

        expect(ok).toBe(true);
        expect(stores["settings.json"]).toEqual({ theme: "light" });
        const shardKeys = [...storage.files.keys()].filter((k) => k.startsWith("revlog-shards/"));
        expect(shardKeys).toEqual([revlogShardKey("dev-own", "2026-12")]);
    });
});
