/**
 * BI-13 负荷解释与减负选择（纯逻辑，node 可单测）。
 * 积压/疲劳时给出五种减负路径，每条必须说明对 due 与历史的影响（验收硬性要求）——
 * 全部为只读建议：不自动执行、不改调度、不写内核；用户可选可跳过。
 * 与 BI-10 返场检查横幅同场呈现：四查发现问题 → 减负选择给出路。
 */

export const LOAD_CHOICES = ["narrow", "highPriority", "readOnly", "rest", "rebuild"] as const;
export type LoadChoice = (typeof LOAD_CHOICES)[number];

export interface LoadReliefChoice {
    key: LoadChoice;
    /** 选择标签 i18n 键（loadRelief.<key>） */
    labelKey: string;
    /** 对 due/历史的影响说明 i18n 键（loadRelief.impact.<key>）——验收硬性要求 */
    impactKey: string;
}

const CHOICES: Record<LoadChoice, { labelKey: string; impactKey: string }> = {
    narrow: { labelKey: "narrow", impactKey: "impact.narrow" },
    highPriority: { labelKey: "highPriority", impactKey: "impact.highPriority" },
    readOnly: { labelKey: "readOnly", impactKey: "impact.readOnly" },
    rest: { labelKey: "rest", impactKey: "impact.rest" },
    rebuild: { labelKey: "rebuild", impactKey: "impact.rebuild" },
};

/** 五种减负选择（有序：阻力从小到大）；纯建议，无副作用 */
export function loadReliefChoices(): LoadReliefChoice[] {
    return LOAD_CHOICES.map(k => ({ key: k, ...CHOICES[k] }));
}

/**
 * 切换减负建议项展开状态（点击已展开项折叠，点击未展开项展开）
 */
export function toggleReliefChoice(current: LoadChoice | null, picked: LoadChoice): LoadChoice | null {
    return current === picked ? null : picked;
}

// ---- 轻松日/假期区间（WO-10：减负的执行侧输入，纯逻辑） ----

export interface LightDayRangeInput {
    /** YYYY-MM-DD */
    start: string;
    /** YYYY-MM-DD（含尾） */
    end: string;
}

function dayStartOf(key: string): number | null {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(key ?? "").trim());
    if (!m) return null;
    const y = Number(m[1]);
    const mo = Number(m[2]) - 1;
    const d = Number(m[3]);
    const dt = new Date(y, mo, d);
    if (dt.getFullYear() !== y || dt.getMonth() !== mo || dt.getDate() !== d) return null;
    return dt.getTime();
}

function dayKeyOf(ts: number): string {
    const d = new Date(ts);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function shiftDay(dayStart: number, days: number): number {
    const d = new Date(dayStart);
    return new Date(d.getFullYear(), d.getMonth(), d.getDate() + days).getTime();
}

/**
 * 归一化轻松日区间：接受单个区间 / 区间数组 / "2026-12-13~2026-12-14,2026-12-20" 字符串；
 * 升序 + 合并重叠与相邻（中间只剩一天空档的区间也合并，否则减负会把卡搬进那个空档）；
 * 非法日期丢弃（不猜）。把输出再喂回来结果一致（幂等）。
 */
export function normalizeLightDayRanges(
    input: readonly (LightDayRangeInput | string)[] | LightDayRangeInput | string | null | undefined,
): LightDayRangeInput[] {
    const raw: LightDayRangeInput[] = [];
    const push = (value: unknown) => {
        if (!value) return;
        if (typeof value === "string") {
            for (const part of value.split(",")) {
                const text = part.trim();
                if (!text) continue;
                const [start, end] = text.split("~").map(s => s.trim());
                raw.push({ start: start ?? text, end: end ?? start ?? text });
            }
            return;
        }
        const item = value as LightDayRangeInput;
        const start = String(item.start ?? "").trim();
        const end = String(item.end ?? item.start ?? "").trim();
        if (start) raw.push({ start, end: end || start });
    };
    if (Array.isArray(input)) {
        for (const item of input) push(item);
    } else {
        push(input);
    }

    const normalized: LightDayRangeInput[] = [];
    for (const range of raw) {
        const startMs = dayStartOf(range.start);
        const endMs = dayStartOf(range.end);
        if (startMs === null || endMs === null) continue;
        normalized.push({
            start: dayKeyOf(Math.min(startMs, endMs)),
            end: dayKeyOf(Math.max(startMs, endMs)),
        });
    }
    normalized.sort((a, b) => a.start.localeCompare(b.start) || a.end.localeCompare(b.end));
    const merged: LightDayRangeInput[] = [];
    for (const range of normalized) {
        const last = merged[merged.length - 1];
        if (!last) {
            merged.push({ ...range });
            continue;
        }
        const lastEnd = dayStartOf(last.end)!;
        const startMs = dayStartOf(range.start)!;
        if (startMs <= shiftDay(lastEnd, 1)) {
            if (range.end > last.end) last.end = range.end;
        } else {
            merged.push({ ...range });
        }
    }
    return merged;
}

/** 某本地日期是否落在轻松日区间内 */
export function isLightDayKey(dateKey: string, ranges: readonly LightDayRangeInput[] | null | undefined): boolean {
    const key = String(dateKey ?? "").trim();
    if (!key) return false;
    for (const range of ranges ?? []) {
        if (key >= range.start && key <= range.end) return true;
    }
    return false;
}

/** 展开成逐日键（供 UI 高亮与对账） */
export function expandLightDayKeys(ranges: readonly LightDayRangeInput[] | null | undefined): string[] {
    const keys: string[] = [];
    for (const range of normalizeLightDayRanges(ranges as LightDayRangeInput[])) {
        const start = dayStartOf(range.start);
        const end = dayStartOf(range.end);
        if (start === null || end === null) continue;
        for (let day = start; day <= end; day = shiftDay(day, 1)) {
            const key = dayKeyOf(day);
            if (!keys.includes(key)) keys.push(key);
        }
    }
    return keys;
}

/** 下一个周末（周六~周日）区间：UI「本周末轻松日」一键填入；无参数时按注入时钟算 */
export function nextWeekendRange(now = Date.now()): LightDayRangeInput {
    const today = new Date(now);
    today.setHours(0, 0, 0, 0);
    const dow = today.getDay(); // 0=周日
    const toSaturday = dow === 6 ? 0 : dow === 0 ? -1 : 6 - dow;
    const saturday = shiftDay(today.getTime(), toSaturday);
    return { start: dayKeyOf(saturday), end: dayKeyOf(shiftDay(saturday, 1)) };
}
