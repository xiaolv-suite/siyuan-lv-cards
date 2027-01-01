import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
    ANKI_ASSET_FETCH_TIMEOUT_MS,
    readAssetsAsBytes,
} from "@/api/anki-export-host";
import {
    CARDS_SECRET_FETCH_TIMEOUT_MS,
    CARDS_SECRET_SLOTS,
    bindCardsSecretSlots,
} from "@/core/secrets";
import {
    createLvCardsHandler,
} from "@/kernel/lv-cards-capability";
import {
    LEGACY_EXAM_REPAIR_BACKUP_KEY,
    LEGACY_EXAM_REPAIR_FETCH_TIMEOUT_MS,
    LEGACY_EXAM_REPAIR_HISTORY_KEY,
    saveRepairBackupWithHistory,
} from "@/bootstrap/legacy-exam-repair-host";
import { readPluginJsonFile } from "@/api/plugin-json-file";
import { formatDailyReviewSummaryCardMarkdown } from "@/core/daily-review-card";
import { hasConsecutiveIalLines, parseIalLine } from "@/libs/core/lv-ial";

function hangingFetchFactory(capture: { aborted: boolean; signal: AbortSignal | null }) {
    return ((_url: RequestInfo | URL, init?: RequestInit) => {
        capture.signal = init?.signal ?? null;
        return new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
                capture.aborted = true;
                reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
            });
        });
    }) as typeof fetch;
}

afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe("T-W2-16 第二批：闪卡 fetch 超时 abort", () => {
    it("Anki 导出读取媒体有默认超时，超时 abort 底层 fetch 并跳过缺失资源", async () => {
        expect(ANKI_ASSET_FETCH_TIMEOUT_MS).toBeGreaterThan(0);
        const capture = { aborted: false, signal: null as AbortSignal | null };
        vi.stubGlobal("fetch", hangingFetchFactory(capture));
        const started = Date.now();
        const map = await readAssetsAsBytes(["assets/demo.png"], 2, { timeoutMs: 20 });
        expect(map.size).toBe(0);
        expect(capture.aborted).toBe(true);
        expect(capture.signal).toBeInstanceOf(AbortSignal);
        expect(Date.now() - started).toBeLessThan(1000);
    });

    it("setSecrets 写入挂起时超时 abort 并返回失败结果", async () => {
        expect(CARDS_SECRET_FETCH_TIMEOUT_MS).toBeGreaterThan(0);
        const capture = { aborted: false, signal: null as AbortSignal | null };
        const host = { siyuan: { config: { secrets: { items: [] } } } };
        const started = Date.now();
        const res = await bindCardsSecretSlots({
            updates: { [CARDS_SECRET_SLOTS.aiKey]: "sk-timeout-test" },
            host,
            fetchFn: hangingFetchFactory(capture),
            plugin: { getSecret: () => "" },
            timeoutMs: 20,
        });
        expect(res.ok).toBe(false);
        expect(res.readOnlyFallback).toBe(true);
        expect(res.reason).toBe("request_timeout");
        expect(capture.aborted).toBe(true);
        expect(capture.signal).toBeInstanceOf(AbortSignal);
        expect(Date.now() - started).toBeLessThan(1000);
    });

    it("旧版考试修复历史回退读取有超时保护（abort signal + clearTimeout）", async () => {
        vi.useFakeTimers();
        const files = new Map<string, string>();
        let historyReads = 0;
        let aborted = false;
        let capturedSignal: AbortSignal | null = null;
        let resolveAbort: (() => void) | null = null;
        const abortSeen = new Promise<void>((resolve) => { resolveAbort = resolve; });
        const fetchMock = vi.fn(async (url: string, init?: any) => {
            if (url === "/api/file/putFile") {
                const form = init?.body as FormData;
                const file = form.get("file") as File;
                files.set(String(form.get("path")), await file.text());
                return { ok: true, status: 200, json: async () => ({ code: 0, data: null }) };
            }
            if (url === "/api/file/getFile") {
                const { path: target } = JSON.parse(String(init?.body ?? "{}"));
                if (String(target).endsWith(LEGACY_EXAM_REPAIR_HISTORY_KEY)) {
                    historyReads += 1;
                    if (historyReads === 1) {
                        return { ok: true, status: 200, text: async () => "null" };
                    }
                    capturedSignal = init?.signal ?? null;
                    return new Promise((_resolve, reject) => {
                        init?.signal?.addEventListener("abort", () => {
                            aborted = true;
                            resolveAbort?.();
                            reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
                        });
                    });
                }
                const content = files.get(String(target));
                return { ok: true, status: 200, text: async () => content ?? "null" };
            }
            throw new Error(`unexpected fetch ${url}`);
        });
        vi.stubGlobal("fetch", fetchMock);
        const pending = saveRepairBackupWithHistory(
            { name: "siyuan-lv-cards" },
            { schema: 1, createdAt: 1, items: [] } as any,
        );
        for (let i = 0; i < 30 && historyReads < 2; i += 1) {
            await Promise.resolve();
            await Promise.resolve();
        }
        expect(historyReads).toBe(2);
        expect(capturedSignal).toBeInstanceOf(AbortSignal);
        await vi.advanceTimersByTimeAsync(LEGACY_EXAM_REPAIR_FETCH_TIMEOUT_MS + 10);
        await pending;
        expect(aborted).toBe(true);
        expect([...files.keys()].some((key) => key.endsWith(LEGACY_EXAM_REPAIR_BACKUP_KEY))).toBe(true);
    });

    it("内核 capability 不自设超时（goja 无 setTimeout/AbortController）：只转发 client.fetch，由宿主调用方超时兜底", async () => {
        vi.useFakeTimers();
        let capturedPath = "";
        let capturedInit: Record<string, unknown> | undefined;
        let resolveFetch: ((value: any) => void) | null = null;
        const api = {
            plugin: { name: "siyuan-lv-cards" },
            storage: {
                get: async () => { throw new Error("ENOENT settings.json"); },
                put: async () => {},
            },
            client: {
                fetch: (path: string, init?: Record<string, unknown>) => {
                    capturedPath = path;
                    capturedInit = init;
                    return new Promise((resolve) => { resolveFetch = resolve; });
                },
            },
        };
        const handler = createLvCardsHandler(api as any);
        const pending = handler({ action: "stats" });
        for (let i = 0; i < 6; i += 1) await Promise.resolve();

        expect(capturedPath).toBe("/api/flashcard/getStatistics");
        // 不自带 signal（AbortController 是宿主 API，goja 不一定有），也不传入自定义超时字段
        expect(capturedInit).toMatchObject({ method: "POST", headers: { "Content-Type": "application/json" } });
        expect(capturedInit && "signal" in capturedInit).toBe(false);

        // 假时钟推进到原 15s 超时点之后：kernel 侧没有 timer，既不会 reject 出 kernel_timeout，也不提前结束
        let settled = false;
        void pending.then(() => { settled = true; }, () => { settled = true; });
        await vi.advanceTimersByTimeAsync(60_000);
        for (let i = 0; i < 6; i += 1) await Promise.resolve();
        expect(settled).toBe(false);

        // 由宿主调用方（client.fetch 自身）决定何时返回/超时；返回后 kernel 正常走完信封
        resolveFetch?.({ status: 200, text: async () => JSON.stringify({ code: 0, data: {} }) });
        const res = await pending;
        expect(res).toMatchObject({ ok: true, action: "stats" });
    });

    it("legacy-exam-repair-host 改用 lv-http 共享超时原语并 cleanup", () => {
        const source = fs.readFileSync(
            path.resolve(__dirname, "../src/bootstrap/legacy-exam-repair-host.ts"),
            "utf8",
        );
        expect(source).toContain("LEGACY_EXAM_REPAIR_FETCH_TIMEOUT_MS");
        expect(source).toContain("createLinkedTimeoutSignal(null, LEGACY_EXAM_REPAIR_FETCH_TIMEOUT_MS)");
        expect(source).toMatch(/signal: linked\.signal/);
        expect(source).toMatch(/finally\s*\{\s*linked\.cleanup\(\);/);
    });

    it("plugin-json-file 读取挂起时按 lv-http 10s 超时 abort 并拒绝", async () => {
        vi.useFakeTimers();
        let aborted = false;
        let capturedSignal: AbortSignal | null = null;
        const fetcher = vi.fn((_url: RequestInfo | URL, init?: RequestInit) => {
            capturedSignal = init?.signal ?? null;
            return new Promise<Response>((_resolve, reject) => {
                init?.signal?.addEventListener("abort", () => {
                    aborted = true;
                    reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
                });
            });
        }) as unknown as typeof fetch;
        const pending = readPluginJsonFile("siyuan-lv-cards", "timeout-probe.json", fetcher);
        const assertion = expect(pending).rejects.toThrow();
        await vi.advanceTimersByTimeAsync(10010);
        await assertion;
        expect(aborted).toBe(true);
        expect(capturedSignal).toBeInstanceOf(AbortSignal);
    });

    it("daily-review-card 经 formatIalLine 输出规范 IAL 且无连续 IAL", () => {
        const md = formatDailyReviewSummaryCardMarkdown({
            date: "2026-11-08",
            totalReviewed: 35,
            masteryCount: 28,
            reviewAgainCount: 2,
        });
        expect(hasConsecutiveIalLines(md)).toBe(false);
        const ial = md.split("\n").find((line) => line.startsWith("{: "));
        expect(ial).toBeTruthy();
        expect(parseIalLine(ial!)).toMatchObject({
            "custom-type": "flashcard-review-summary",
            "custom-cards-reviewed": "35",
            "custom-retention": "80",
        });
    });
});
