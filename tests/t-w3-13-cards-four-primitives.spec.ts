import { afterEach, describe, expect, it, vi } from "vitest";
import { bindCardsSecretSlots, CARDS_SECRET_SLOTS, readCardsSecretSlotState } from "../src/core/secrets";
import { emptyCostLedger, normalizeCostLedger, recordEntry, type CostEntry } from "../src/core/ai/governance/cost-ledger";
import {
    disableTarget,
    emptyKillSwitch,
    KILL_EVENT_CAP,
    normalizeKillSwitch,
    type SafetyEvent,
} from "../src/core/ai/governance/kill-switch";
import { appendBackupHistory, type LegacyRepairBackup } from "../src/core/legacy-exam-repair";
import {
    appendVersion as appendProvenanceVersion,
    normalizeProvenance,
    type CardProvenance,
    type ProvenanceVersion,
} from "../src/core/ai/workflow/provenance";
import {
    appendVersion as appendContentVersion,
    emptyContentVersions,
    normalizeContentVersions,
    VERSIONS_PER_BLOCK,
} from "../src/core/content-versions";

// T-W3-13 四原语首批接入（cards）：isHostReadOnly 收口 + lv-bounded-log 统一裁剪。
// 重点验证「统一走原语后原有契约不变」：只按条数裁剪、不传 TTL，排序口径与返回结构保持原样。

const ORIGINAL_WINDOW_SIYUAN = Object.getOwnPropertyDescriptor(window, "siyuan");

afterEach(() => {
    if (ORIGINAL_WINDOW_SIYUAN) Object.defineProperty(window, "siyuan", ORIGINAL_WINDOW_SIYUAN);
    else delete (window as any).siyuan;
});

function setWindowSiyuan(value: any) {
    Object.defineProperty(window, "siyuan", { configurable: true, value });
}

describe("cards 四原语接入 · isHostReadOnly 收口（secrets）", () => {
    const slot = CARDS_SECRET_SLOTS.aiKey;

    it("bindCardsSecretSlots：宿主只读信号（isReadOnly / isPublish / isAdmin=false / siyuan.config.*）统一走 isHostReadOnly", async () => {
        const fetchFn = vi.fn();
        const cases: any[] = [
            { isReadOnly: true },
            { isPublish: true },
            { isAdmin: false },
            { siyuan: { isReadOnly: true } },
            { siyuan: { isPublish: true } },
            { siyuan: { config: { readonly: true } } },
            { siyuan: { config: { isAdmin: false } } },
        ];
        for (const host of cases) {
            const result = await bindCardsSecretSlots({ updates: { [slot]: "k" }, host, fetchFn: fetchFn as any });
            expect(result).toEqual({ ok: false, readOnlyFallback: true, reason: "readonly_or_non_admin" });
        }
        expect(fetchFn).not.toHaveBeenCalled();
    });

    it("bindCardsSecretSlots：保留 settingsWindow / openInWindow 本地条件", async () => {
        const fetchFn = vi.fn();
        for (const host of [{ settingsWindow: true }, { openInWindow: true }]) {
            const result = await bindCardsSecretSlots({ updates: { [slot]: "k" }, host, fetchFn: fetchFn as any });
            expect(result).toEqual({ ok: false, readOnlyFallback: true, reason: "readonly_or_non_admin" });
        }
        expect(fetchFn).not.toHaveBeenCalled();
    });

    it("readCardsSecretSlotState：只读 / 发布 / 非管理员宿主下「空」判定为不可知（available:false），不误判未配置", () => {
        const plugin = { getSecret: () => "" };
        for (const siyuan of [
            { isPublish: true, config: { secrets: { items: [{ name: slot, value: "x" }] } } },
            { config: { readonly: true, secrets: { items: [{ name: slot, value: "x" }] } } },
            { config: { isAdmin: false, secrets: { items: [{ name: slot, value: "x" }] } } },
        ]) {
            setWindowSiyuan(siyuan);
            expect(readCardsSecretSlotState(plugin, slot)).toEqual({ value: "", available: false });
        }
    });

    it("readCardsSecretSlotState：普通宿主仍按密钥表判定可读", () => {
        setWindowSiyuan({ config: { secrets: { items: [{ name: slot, value: "sk-live" }] } } });
        expect(readCardsSecretSlotState({ getSecret: () => "" }, slot)).toEqual({ value: "sk-live", available: true });
        setWindowSiyuan({ config: { isAdmin: true, secrets: { items: [] } } });
        expect(readCardsSecretSlotState({ getSecret: () => "" }, slot)).toEqual({ value: "", available: true });
    });
});

describe("cards 四原语接入 · lv-bounded-log（成本账本 / 冷却事件 / 备份历史 / 版本链）", () => {
    const costEntry = (at: number, tokens = 1): CostEntry => ({
        at,
        task: "cards-generate",
        mode: "custom",
        modelId: "gpt-4o-mini",
        tokens,
        est: true,
        costUsd: 0.01,
        algorithm: "chars/4",
        priceVersion: "2026-10",
    });

    it("cost-ledger：按数值 at 升序排序、保留最新 cap 条；不带 TTL，旧账（含当月早期）不被误裁", () => {
        const shuffled = [50, 10, 40, 20, 30].map((at) => costEntry(at));
        expect(normalizeCostLedger({ entries: shuffled }, 3).entries.map((e) => e.at)).toEqual([30, 40, 50]);
        const timed = normalizeCostLedger({ entries: [costEntry(5000), costEntry(1000), costEntry(3000)] });
        expect(timed.entries.map((e) => e.at)).toEqual([1000, 3000, 5000]);

        // recordEntry 同样不带 TTL：很久以前的一笔仍在账本里（当月完整性依赖此点）
        const ancient = costEntry(1_600_000_000_000, 7);
        let ledger = emptyCostLedger();
        ledger = recordEntry(ledger, ancient);
        ledger = recordEntry(ledger, costEntry(1_700_000_000_000, 9));
        expect(ledger.entries.map((e) => e.at)).toEqual([1_600_000_000_000, 1_700_000_000_000]);
        expect(ledger.entries[0].tokens).toBe(7);
    });

    it("kill-switch：事件保留最新 50 条；乱序 at 按时间升序落盘；坏条目不再占名额", () => {
        const bad = [{ at: "x" }, null, { at: 5 }, { at: 6, scope: 123 }] as any[];
        const valid: SafetyEvent[] = Array.from({ length: 60 }, (_, i) => ({
            at: 10_000 + i,
            kind: "disable",
            scope: `provider:x:${i}`,
        }));
        const shuffled = [...valid].reverse();
        const d = normalizeKillSwitch({ events: [...bad, ...shuffled] });
        expect(d.events).toHaveLength(KILL_EVENT_CAP);
        expect(d.events.map((e) => e.at)).toEqual(Array.from({ length: 50 }, (_, i) => 10_010 + i));
        expect(d.events[0].scope).toBe("provider:x:10");
        expect(d.events[49].scope).toBe("provider:x:59");
    });

    it("kill-switch：pushEvent 不带 TTL——很早以前的安全事件在 50 条内仍保留", () => {
        const d = emptyKillSwitch();
        disableTarget(d, "provider:x:ancient", 1000);
        disableTarget(d, "provider:x:now", 1_700_000_000_000);
        expect(d.events.map((e) => e.at)).toEqual([1000, 1_700_000_000_000]);
    });

    it("legacy 修复备份历史：保持「操作先后」顺序与 10 条上限；旧 createdAt 不因时间久被 TTL 剔除", () => {
        const backup = (createdAt: number): LegacyRepairBackup => ({
            schema: 1,
            createdAt,
            entries: [{ blockId: `b${createdAt}`, beforeMarkdown: "m", beforeAttrs: {} }],
        });
        // 现有历史 12 条（新在前），再归档一条 previous：结果只保留前 10 条，顺序仍是操作先后
        const existing = Array.from({ length: 12 }, (_, i) => backup(1000 - i));
        const previous = backup(500);
        const next = appendBackupHistory({ schema: 1, items: existing }, previous, 10);
        expect(next.map((b) => b.createdAt)).toEqual([500, 1000, 999, 998, 997, 996, 995, 994, 993, 992]);
        // 很久以前的历史（createdAt=1）只要在 10 条内就保留（不传 TTL）
        expect(appendBackupHistory({ schema: 1, items: [backup(1)] }, backup(2), 10).map((b) => b.createdAt)).toEqual([2, 1]);
    });

    it("provenance：版本链按 at 保留最新 20 条，不再裸 slice", () => {
        let card: CardProvenance = { index: 0, versions: [] };
        for (let i = 1; i <= 25; i++) {
            const v: ProvenanceVersion = { at: i, via: "user", q: `q${i}`, a: `a${i}` };
            card = appendProvenanceVersion(card, v);
        }
        expect(card.versions).toHaveLength(20);
        expect(card.versions[0].at).toBe(6);
        expect(card.versions[19].at).toBe(25);
        const normalized = normalizeProvenance([
            { index: 1, versions: Array.from({ length: 22 }, (_, i) => ({ at: 100 - i, via: "user", q: "q", a: "a" })) },
        ]);
        expect(normalized[0].versions).toHaveLength(20);
        expect(normalized[0].versions[0].at).toBe(81);
        expect(normalized[0].versions[19].at).toBe(100);
    });

    it("content-versions：每块版本链按 at 保留最新 10 版，不带 TTL；块级上限保持原逻辑", () => {
        let data = emptyContentVersions();
        for (let i = 1; i <= 15; i++) {
            data = appendContentVersion(data, "blk-1", `md-${i}`, i, "editor");
        }
        const block = data.blocks.find((b) => b.blockID === "blk-1")!;
        expect(block.versions).toHaveLength(VERSIONS_PER_BLOCK);
        expect(block.versions.map((v) => v.at)).toEqual([6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
        const normalized = normalizeContentVersions({
            version: 1,
            blocks: [{ blockID: "b", versions: Array.from({ length: 14 }, (_, i) => ({ md: `m${i}`, at: 100 - i, via: "editor" })) }],
        });
        expect(normalized.blocks[0].versions.map((v) => v.at)).toEqual([91, 92, 93, 94, 95, 96, 97, 98, 99, 100]);
        // 很久以前的版本不因 TTL 被清
        const ancient = normalizeContentVersions({ version: 1, blocks: [{ blockID: "b", versions: [{ md: "old", at: 1, via: "editor" }] }] });
        expect(ancient.blocks[0].versions.map((v) => v.md)).toEqual(["old"]);
    });
});
