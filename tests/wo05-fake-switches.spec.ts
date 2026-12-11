/**
 * WO-05 ⑥：假开关闭环。
 * 逐个钉住「设置项 → 运行时行为」的接线点，避免再次出现「UI 显示已启用、运行时 0 生效」。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyBlockActionPreferences, normalizeSettings, defaultSettings } from "../src/core/settings";
import {
    presentationPrivacy,
    presentationFilterTargetName,
    presentationFilterSourcePath,
    presentationFilterDate,
    presentationFilterBlockId,
    presentationShouldMaskThumbnail,
    presentationShouldSuppressNotification,
    subscribePresentationPrivacy,
} from "../src/core/presentation-privacy";

const STORE_KEY = "lv_block_assistant_store_v1";

beforeEach(() => {
    try {
        localStorage.clear();
    } catch {
        // node 环境无 localStorage
    }
    presentationPrivacy.exit();
});

afterEach(() => {
    vi.restoreAllMocks();
});

describe("BOOL_FIELDS 补齐：docCardBadgeEnabled / topbarDirectReview", () => {
    it("脏值不再穿过 normalize（过去两键在 BOOL_FIELDS 外）", () => {
        const normalized = normalizeSettings({
            topbarDirectReview: "true" as unknown as boolean,
            docCardBadgeEnabled: 1 as unknown as boolean,
        });
        expect(normalized.topbarDirectReview).toBe(false);
        expect(normalized.docCardBadgeEnabled).toBe(false);
    });

    it("topbarDirectReview=true 会被保留", () => {
        expect(normalizeSettings({ topbarDirectReview: true }).topbarDirectReview).toBe(true);
    });

    it("文档序号角标明确处置：字段保留但一律收敛为 false（功能未实现，不谎报已启用）", () => {
        expect(normalizeSettings({ docCardBadgeEnabled: true }).docCardBadgeEnabled).toBe(false);
        expect(defaultSettings().docCardBadgeEnabled).toBe(true); // 默认值仍是历史值，normalize 后才是 false
    });
});

describe("backlogDays 阈值（判定函数 days 与用户阈值比较）", () => {
    it("默认 3 天", () => {
        expect(defaultSettings().backlogDays).toBe(3);
    });

    it("非法阈值被钳制在 1-90", () => {
        expect(normalizeSettings({ backlogDays: 0 }).backlogDays).toBe(1);
        expect(normalizeSettings({ backlogDays: 999 }).backlogDays).toBe(90);
    });
});

describe("disabledActionIds 真接通块助手仓储", () => {
    it("仓储不存在时不凭空造配置", () => {
        expect(applyBlockActionPreferences({ disabledActionIds: ["delete-block"] })).toBe(false);
    });

    it("禁用项从 enabledActionIds 移除，并从置顶剔除", () => {
        localStorage.setItem(STORE_KEY, JSON.stringify({
            version: 1,
            enabledActionIds: ["copy-block-id", "delete-block", "make-cloze"],
            pinnedActionIds: ["copy-block-id", "delete-block"],
            doubleClickActionId: "focus-block",
        }));
        expect(applyBlockActionPreferences({ disabledActionIds: ["delete-block"], pinnedActionIds: [] })).toBe(true);
        const cfg = JSON.parse(localStorage.getItem(STORE_KEY) as string);
        expect(cfg.enabledActionIds).toEqual(["copy-block-id", "make-cloze"]);
        expect(cfg.pinnedActionIds).toEqual(["copy-block-id"]);
    });

    it("幂等：无变化时返回 false 且不重写", () => {
        localStorage.setItem(STORE_KEY, JSON.stringify({
            enabledActionIds: ["a", "b"],
            pinnedActionIds: ["a"],
        }));
        const before = localStorage.getItem(STORE_KEY);
        expect(applyBlockActionPreferences({ disabledActionIds: [] })).toBe(false);
        expect(localStorage.getItem(STORE_KEY)).toBe(before);
    });

    it("损坏的仓储不抛错", () => {
        localStorage.setItem(STORE_KEY, "{not-json");
        expect(() => applyBlockActionPreferences({ disabledActionIds: ["x"] })).not.toThrow();
    });
});

describe("presentationPrivacy 真脱敏（演示私密模式）", () => {
    it("未开启时原样返回，零副作用", () => {
        expect(presentationFilterSourcePath("工作/项目A/方案.sy")).toBe("工作/项目A/方案.sy");
        expect(presentationFilterTargetName("期末冲刺")).toBe("期末冲刺");
        expect(presentationShouldMaskThumbnail()).toBe(false);
        expect(presentationShouldSuppressNotification()).toBe(false);
    });

    it("开启投屏模式后路径/卡组名/日期/块 ID 全部脱敏", () => {
        presentationPrivacy.enter("screen-sharing");
        expect(presentationFilterSourcePath("工作/项目A/方案.sy")).toBe("••• / 方案.sy");
        expect(presentationFilterTargetName("期末冲刺")).toBe("期•••刺");
        expect(presentationFilterDate("2026-10-20 18:30")).toBe("••••-••-•• ••:••");
        expect(presentationFilterBlockId("20230512143000-abcdefg")).toBe("20230512... [ID]");
        expect(presentationShouldMaskThumbnail()).toBe(true);
        expect(presentationShouldSuppressNotification()).toBe(true);
    });

    it("退出后立即恢复明文（无痕）", () => {
        presentationPrivacy.enter("screen-sharing");
        expect(presentationFilterTargetName("期末冲刺")).toBe("期•••刺");
        presentationPrivacy.exit();
        expect(presentationFilterTargetName("期末冲刺")).toBe("期末冲刺");
    });

    it("录屏预设保留卡组名但遮蔽路径（预设语义不被吞）", () => {
        presentationPrivacy.enter("recording");
        expect(presentationFilterTargetName("期末冲刺")).toBe("期末冲刺");
        expect(presentationFilterSourcePath("工作/项目A/方案.sy")).toBe("••• / 方案.sy");
    });

    it("订阅者收到开关广播（UI 侧靠它重算展示文本）", () => {
        const seen: boolean[] = [];
        const unsub = subscribePresentationPrivacy(state => seen.push(state.enabled));
        presentationPrivacy.enter("teaching");
        presentationPrivacy.exit();
        unsub();
        presentationPrivacy.enter("teaching");
        expect(seen).toEqual([true, false]);
    });

    it("订阅回调异常不影响开关本身", () => {
        const unsub = subscribePresentationPrivacy(() => { throw new Error("boom"); });
        expect(() => presentationPrivacy.enter("teaching")).not.toThrow();
        expect(presentationPrivacy.getState().enabled).toBe(true);
        unsub();
    });
});
