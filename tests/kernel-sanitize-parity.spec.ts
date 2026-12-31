import { describe, expect, it } from "vitest";
import {
    isLvSyncLockError as localIsSyncLock,
    sanitizeLvUserError as localSanitize,
} from "../src/kernel/notice-kit-fallback";
import {
    isLvSyncLockError as kitIsSyncLock,
    sanitizeLvUserError as kitSanitize,
} from "../src/libs/lv-notice-kit";

const CORPUS: unknown[] = [
    "",
    null,
    undefined,
    "普通错误",
    "Error: something went wrong",
    "Failed to fetch",
    "TypeError: x is not a function",
    "HTTP 500 upstream failed",
    "AbortError: The operation was aborted",
    "network timeout while fetching",
    "token=sk-secret1234567890 failed",
    "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig",
    "api_key: sk-abcdef1234567890",
    "https://user@example.com called /api/ai/chat?x=1",
    "kernel error code: -42 msg: boom (fatal)",
    "13800138000 身份证 310101199001011234",
    "正在应用同步改动，请稍后",
    "database is locked",
    "Resource locked by another process",
    "同步过程中被中止",
    "x".repeat(120),
    { msg: "token=abc failed at /api/file/putFile", code: 500 },
    { message: "database is locked" },
    { data: "同步中止" },
    new Error("Failed to load /api/block/getBlockKramdown token=secret"),
    new Error("正在同步"),
];

describe("W5-B2 路径 C 二轮：cards kernel 轻量 notice-kit 替身与 kit 等价", () => {
    it("isLvSyncLockError 与 lv-notice-kit 同逻辑", () => {
        for (const item of CORPUS) {
            expect(localIsSyncLock(item)).toBe(kitIsSyncLock(item));
        }
    });

    it("sanitizeLvUserError 对同语料输出与 lv-notice-kit 完全一致（含 fallback 参数）", () => {
        for (const item of CORPUS) {
            expect(localSanitize(item)).toBe(kitSanitize(item));
            expect(localSanitize(item, "自定义回退")).toBe(kitSanitize(item, "自定义回退"));
        }
    });
});
