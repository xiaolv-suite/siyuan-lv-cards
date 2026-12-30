import { beforeEach, describe, expect, it, vi } from "vitest";
import {
    CARDS_LIB_REQUIRED_KEYS,
    cardsChunkDomId,
    cardsChunkRegistryKey,
} from "../src/libs/chunk-registry";

/**
 * 跨插件隔离回归（__lvChunks 裸键命名空间 + DOM id 前缀 + __lvLibs 必需键校验）：
 * 背景：闪卡/考试共用 window.__lvChunks.libs 与 window.__lvLibs；考试先加载 libs 时
 * 只写入 lvAiRouter 1 个键，闪卡旧逻辑只判断 `!window.__lvLibs` 会跳过自身 libs，
 * 随后 hub/review 等分包读取缺失的 lvNoticeKit/cardFace 等 11 键而运行时失败。
 * 同时 contacts/cards/exam 共用 DOM id lv-chunk-js-* / lv-chunk-css-*，会互相摘除节点。
 */
const fullMockLibs = () =>
    Object.fromEntries(
        CARDS_LIB_REQUIRED_KEYS.map((key) => [key, { key }]),
    );

function interceptScripts(onScript: (node: HTMLScriptElement, id: string) => void) {
    const appended: HTMLScriptElement[] = [];
    const original = Node.prototype.appendChild;
    const spy = vi.spyOn(document.head, "appendChild").mockImplementation(function (
        this: Node,
        node: any,
    ) {
        if (node instanceof HTMLScriptElement) {
            appended.push(node);
            original.call(this, node);
            onScript(node, node.id);
            queueMicrotask(() => node.dispatchEvent(new Event("load")));
            return node;
        }
        return original.call(this, node);
    });
    return { appendSpy: spy, appended };
}

describe("chunk 跨插件隔离（闪卡 × 考试 × 人脉）", () => {
    beforeEach(() => {
        vi.resetModules();
        document.head.innerHTML = "";
        delete (window as any).__lvChunks;
        delete (window as any).__lvLibs;
        const settings = (window as any).happyDOM?.settings;
        if (settings) {
            settings.disableCSSFileLoading = true;
            settings.handleDisabledFileLoadingAsSuccess = true;
        }
    });

    it("考试先加载 libs（仅 lvAiRouter）→ 闪卡补载自身 libs、补齐 12 键并保留考试裸键", async () => {
        (window as any).__lvLibs = { lvAiRouter: { from: "exam" } };
        (window as any).__lvChunks = { libs: { shared: ["lvAiRouter"] } };

        const { appendSpy, appended } = interceptScripts((node) => {
            if (node.id === cardsChunkDomId("js", "libs")) {
                const libs = ((window as any).__lvLibs ??= {});
                for (const key of CARDS_LIB_REQUIRED_KEYS) libs[key] = { key, from: "cards" };
                (window as any).__lvChunks[cardsChunkRegistryKey("libs")] = {
                    shared: [...CARDS_LIB_REQUIRED_KEYS],
                };
            } else if (node.id === cardsChunkDomId("js", "hub")) {
                (window as any).__lvChunks[cardsChunkRegistryKey("hub")] = {
                    mount: () => ({ destroy() {} }),
                };
            }
        });
        try {
            const { loadChunk } = await import("../src/libs/chunk-loader");
            const mod = await loadChunk("hub");
            expect(typeof mod.mount).toBe("function");
            expect(appended.map((n) => n.id)).toEqual([
                cardsChunkDomId("js", "libs"),
                cardsChunkDomId("js", "hub"),
            ]);
            const libs = (window as any).__lvLibs;
            for (const key of CARDS_LIB_REQUIRED_KEYS) {
                expect(libs[key], `__lvLibs.${key} 必须补齐`).toBeTruthy();
            }
            // 不得改写/覆盖考试写入的裸键 libs（其它插件键值保持不动）
            expect((window as any).__lvChunks.libs).toEqual({ shared: ["lvAiRouter"] });
            // 闪卡自身只写专属命名空间键
            expect(typeof (window as any).__lvChunks[cardsChunkRegistryKey("hub")]?.mount).toBe("function");
            expect((window as any).__lvChunks.hub).toBeUndefined();
        } finally {
            appendSpy.mockRestore();
        }
    });

    it("闪卡先加载（完整 __lvLibs）→ 不重复加载 libs、不写裸键；考试可复用 lvAiRouter", async () => {
        const libs = fullMockLibs();
        (window as any).__lvLibs = libs;
        (window as any).__lvChunks = {};

        const { appendSpy, appended } = interceptScripts((node) => {
            if (node.id === cardsChunkDomId("js", "hub")) {
                (window as any).__lvChunks[cardsChunkRegistryKey("hub")] = {
                    mount: () => ({ destroy() {} }),
                };
            }
        });
        try {
            const { loadChunk } = await import("../src/libs/chunk-loader");
            const mod = await loadChunk("hub");
            expect(typeof mod.mount).toBe("function");
            expect(appended.map((n) => n.id)).toEqual([cardsChunkDomId("js", "hub")]);
            expect((window as any).__lvChunks.libs).toBeUndefined();
            expect((window as any).__lvChunks[cardsChunkRegistryKey("libs")]).toBeUndefined();
            // 闪卡先加载后考试侧的 lvAiRouter 仍在共享底座里
            expect((window as any).__lvLibs.lvAiRouter).toEqual({ key: "lvAiRouter" });
        } finally {
            appendSpy.mockRestore();
        }
    });

    it("DOM id 加插件前缀：不摘除考试/人脉的 lv-chunk-js-* / lv-chunk-css-* 节点，invalidate 只清自身", async () => {
        (window as any).__lvLibs = fullMockLibs();
        (window as any).__lvChunks = {};

        const foreignScript = document.createElement("script");
        foreignScript.id = "lv-chunk-js-hub";
        foreignScript.src = "/plugins/siyuan-exam/chunks/hub.js?v=1";
        document.head.appendChild(foreignScript);
        const foreignLink = document.createElement("link");
        foreignLink.id = "lv-chunk-css-hub";
        foreignLink.rel = "stylesheet";
        foreignLink.href = "/plugins/siyuan-contacts/chunks/hub.css?v=1";
        document.head.appendChild(foreignLink);

        const { appendSpy } = interceptScripts((node) => {
            if (node.id === cardsChunkDomId("js", "hub")) {
                (window as any).__lvChunks[cardsChunkRegistryKey("hub")] = {
                    mount: () => ({ destroy() {} }),
                };
            }
        });
        try {
            const { loadChunk, invalidateChunk } = await import("../src/libs/chunk-loader");
            await loadChunk("hub");
            const ownScript = document.getElementById(cardsChunkDomId("js", "hub"));
            const ownCss = document.getElementById(cardsChunkDomId("css", "hub"));
            expect(ownScript).toBeTruthy();
            expect(ownCss).toBeTruthy();
            expect(ownScript).not.toBe(foreignScript);
            expect(ownCss).not.toBe(foreignLink);
            expect(document.getElementById("lv-chunk-js-hub")).toBe(foreignScript);
            expect(document.getElementById("lv-chunk-css-hub")).toBe(foreignLink);
            expect(foreignScript.isConnected).toBe(true);
            expect(foreignLink.isConnected).toBe(true);

            invalidateChunk("hub");
            expect(document.getElementById(cardsChunkDomId("js", "hub"))).toBeNull();
            expect(document.getElementById(cardsChunkDomId("css", "hub"))).toBeNull();
            expect(document.getElementById("lv-chunk-js-hub")).toBe(foreignScript);
            expect(document.getElementById("lv-chunk-css-hub")).toBe(foreignLink);
            expect((window as any).__lvChunks[cardsChunkRegistryKey("hub")]).toBeUndefined();
        } finally {
            appendSpy.mockRestore();
        }
    });

    it("闪卡 libs 加载后若共享 __lvLibs 被考试 invalidate 清空 → 下次加载自动重新执行闪卡 libs 补齐", async () => {
        (window as any).__lvLibs = undefined;
        (window as any).__lvChunks = {};

        let libsRuns = 0;
        const { appendSpy } = interceptScripts((node) => {
            if (node.id === cardsChunkDomId("js", "libs")) {
                libsRuns += 1;
                const libs = ((window as any).__lvLibs ??= {});
                for (const key of CARDS_LIB_REQUIRED_KEYS) libs[key] = { key };
                (window as any).__lvChunks[cardsChunkRegistryKey("libs")] = {
                    shared: [...CARDS_LIB_REQUIRED_KEYS],
                };
            } else if (node.id === cardsChunkDomId("js", "hub")) {
                (window as any).__lvChunks[cardsChunkRegistryKey("hub")] = {
                    mount: () => ({ destroy() {} }),
                };
            }
        });
        try {
            const { loadChunk } = await import("../src/libs/chunk-loader");
            const hub1 = await loadChunk("hub");
            expect(typeof hub1.mount).toBe("function");
            expect(libsRuns).toBe(1);
            expect(document.getElementById(cardsChunkDomId("js", "libs"))).toBeTruthy();

            // 模拟考试 invalidateChunk("libs")：只清共享 __lvLibs（及考试裸键），不碰闪卡命名空间键/DOM
            delete (window as any).__lvLibs;
            delete (window as any).__lvChunks.libs;

            // 下一次加载新 chunk（review）必须检测到 __lvLibs 缺失并重新执行闪卡 libs
            const review = await loadChunk("review").catch(() => null);
            // review 脚本未被模拟注册，预期 missing export；但前提是 libs 已重新执行并补齐
            expect(review).toBeNull();
            expect(libsRuns).toBe(2);
            const libs = (window as any).__lvLibs;
            for (const key of CARDS_LIB_REQUIRED_KEYS) {
                expect(libs?.[key], `重新执行后 __lvLibs.${key} 必须恢复`).toBeTruthy();
            }
        } finally {
            appendSpy.mockRestore();
        }
    });
});
