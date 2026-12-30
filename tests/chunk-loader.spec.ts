import { describe, expect, it, vi, beforeEach } from "vitest";
import { resolveChunkCacheVersion } from "../src/libs/chunk-loader";
import {
    CARDS_LIB_REQUIRED_KEYS,
    cardsChunkDomId,
    cardsChunkRegistryKey,
} from "../src/libs/chunk-registry";

// AT-17：chunk 加载器（script 标签 + window.__lvChunks 注册表）。
// happy-dom 会真实尝试加载 script src 并同步触发 onerror（"JavaScript file loading
// is disabled"）——onerror 分支用这个真实行为测；onload 分支用「预插同 id 元素」短路
// （加载器对已存在 id 幂等直通），聚焦注册表读取/css 注入/缓存语义。
const flush = () => new Promise(r => setTimeout(r, 0));
const fullMockLibs = () => Object.fromEntries(CARDS_LIB_REQUIRED_KEYS.map((key) => [key, {}]));

const freshLoader = async () =>
    (await import("../src/libs/chunk-loader")).loadChunk as (n: "hub" | "review") => Promise<any>;

/** 预插 script 占位（无 src 不触发加载）→ 加载器视为已注入，直通 resolve */
function preinject(name: string): void {
    const s = document.createElement("script");
    s.id = cardsChunkDomId("js", name);
    document.head.appendChild(s);
}

describe("chunk-loader（AT-17）", () => {
    beforeEach(() => {
        vi.resetModules();
        document.head.innerHTML = "";
        (window as any).__lvChunks = undefined;
        // UI chunk 的 kit 已外置到 libs：单元测试预置共享登记表，避免加载真实 libs 脚本。
        (window as any).__lvLibs = fullMockLibs();
        // CSS link 注入只验证节点/地址/幂等性；让 happy-dom 将禁用的外部加载视为成功，
        // 避免单测为不存在的 localhost:3000 资源创建网络请求和错误噪声。
        const settings = (window as any).happyDOM?.settings;
        if (settings) {
            settings.disableCSSFileLoading = true;
            settings.handleDisabledFileLoadingAsSuccess = true;
        }
    });

    it("onerror（失败事件）→ 拒绝、移除节点；重试路径可恢复", async () => {
        const loadChunk = await freshLoader();
        // 失败分支只需验证 loader 的 onerror/清理/重试语义；不让 happy-dom
        // 为这个故意失败的 script 真的触发外部资源加载。
        const appendChild = Node.prototype.appendChild;
        const appendSpy = vi.spyOn(document.head, "appendChild").mockImplementation(function (node) {
            if (node instanceof HTMLScriptElement && node.getAttribute("src")) {
                queueMicrotask(() => node.dispatchEvent(new Event("error")));
                return node;
            }
            return appendChild.call(this, node);
        });
        let err: Error;
        try {
            const promise = loadChunk("hub").catch(e => e);
            err = await promise as Error;
        } finally {
            appendSpy.mockRestore();
        }
        expect(err.message).toContain("chunk load failed");
        expect(document.getElementById(cardsChunkDomId("js", "hub"))).toBeNull();
        // 重试：预插占位 + 注册表就位 → 成功
        (window as any).__lvChunks = { [cardsChunkRegistryKey("hub")]: { mount: () => ({ destroy() { /* noop */ } }) } };
        preinject("hub");
        const mod = await loadChunk("hub");
        expect(typeof mod.mount).toBe("function");
    });

    it("onload 路径：返回注册表条目并注入带版本号的 css link", async () => {
        const loadChunk = await freshLoader();
        // 桌面端回归（v0.185.0 真机空白）：页面不在根路径（/stage/build/app/）时，
        // 相对 BASE 会解析成 stage 下的 404——BASE 必须根绝对，这里复现桌面端页面路径
        (window as any).happyDOM?.setURL?.("http://localhost:3000/stage/build/app/index.html");
        (window as any).__lvChunks = { [cardsChunkRegistryKey("review")]: { mount: () => ({ destroy() { /* noop */ } }) } };
        preinject("review");
        const mod = await loadChunk("review");
        expect(typeof mod.mount).toBe("function");
        const css = document.getElementById(cardsChunkDomId("css", "review")) as HTMLLinkElement;
        expect(css).toBeTruthy();
        expect(css.href).toContain("/plugins/siyuan-lv-cards/chunks/review.css?v=");
        // 单测环境未定义 __LV_BUILD_ID__ 时回退 __LV_VERSION__（vitest define=0.0.0-test）。
        expect(css.href).toContain("?v=0.0.0-test");
        expect(css.href).toMatch(/\/plugins\//); // 根绝对：不得落在页面路径（/stage/…）下
        expect(css.href).not.toContain("/stage/build/app/plugins/");
        expect(css.rel).toBe("stylesheet");
    });

    it("注册表缺模块导出 → 明确报错（部署不完整可诊断）", async () => {
        const loadChunk = await freshLoader();
        (window as any).__lvChunks = {};
        preinject("review");
        const err = await loadChunk("review").catch(e => e);
        await flush();
        expect(err.message).toContain("missing export");
        // 缺注册表时清理旧 script，后续部署修复后可真正重新加载。
        expect(document.getElementById(cardsChunkDomId("js", "review"))).toBeNull();
        (window as any).__lvChunks = { [cardsChunkRegistryKey("review")]: { mount: () => ({ destroy() { /* noop */ } }) } };
        preinject("review");
        expect(typeof (await loadChunk("review")).mount).toBe("function");
    });

    it("dialogs 形态（components 子表+挂载器）与 index.ts 消费一致", async () => {
        const loadChunk = await freshLoader();
        // v0.185.1 契约：dialogs chunk 注册 __lvChunks.dialogs = { components, mountDialogComponent }，
        // shell 按 m.components[compName] 取组件、m.mountDialogComponent 安装挂载器——三方必须同形
        (window as any).__lvChunks = {
            [cardsChunkRegistryKey("dialogs")]: {
                components: { AIWizard: {}, SettingsPanel: {} },
                mountDialogComponent: () => ({ destroy() { /* noop */ } }),
            },
        };
        preinject("dialogs");
        const m = await loadChunk("dialogs");
        expect(typeof m.mountDialogComponent).toBe("function");
        expect(m.components?.AIWizard).toBeTruthy();
    });

    it("注册表整体缺失 → 同样可诊断报错", async () => {
        const loadChunk = await freshLoader();
        preinject("hub");
        const err = await loadChunk("hub").catch(e => e);
        expect(err.message).toContain("missing export");
    });

    it("共享 kit 缺失时先加载 libs，再加载 UI chunk", async () => {
        const loadChunk = await freshLoader();
        (window as any).__lvLibs = undefined;
        preinject("libs");
        preinject("hub");
        // libs 预插占位 + 预置注册表：真实脚本不执行，只验证依赖顺序与状态
        (window as any).__lvChunks = {
            [cardsChunkRegistryKey("libs")]: { shared: [...CARDS_LIB_REQUIRED_KEYS] },
            [cardsChunkRegistryKey("hub")]: { mount: () => ({ destroy() { /* noop */ } }) },
        };
        (window as any).__lvLibs = undefined;
        const mod = await loadChunk("hub");
        expect(typeof mod.mount).toBe("function");
        expect(document.getElementById(cardsChunkDomId("js", "libs"))).toBeTruthy();
        expect(document.getElementById(cardsChunkDomId("css", "libs"))).toBeNull();
    });

    it("同 chunk 二次调用幂等：不重复注入 css（pending 缓存命中）", async () => {
        const loadChunk = await freshLoader();
        (window as any).__lvChunks = { [cardsChunkRegistryKey("hub")]: { mount: () => ({ destroy() { /* noop */ } }) } };
        preinject("hub");
        await loadChunk("hub");
        await loadChunk("hub");
        expect(document.querySelectorAll(`#${cardsChunkDomId("css", "hub")}`)).toHaveLength(1);
        expect(document.querySelectorAll(`#${cardsChunkDomId("js", "hub")}`)).toHaveLength(1);
    });

    it("接口不兼容时清理已成功缓存的模块，修复部署后能重载且不清除其它模块", async () => {
        const { loadChunk, invalidateChunk } = await import("../src/libs/chunk-loader");
        const stale = { mount: () => ({ destroy() {} }) };
        const review = { mount: () => ({ destroy() {} }) };
        (window as any).__lvChunks = { [cardsChunkRegistryKey("hub")]: stale, [cardsChunkRegistryKey("review")]: review };
        preinject("hub");
        expect(await loadChunk("hub")).toBe(stale);

        invalidateChunk("hub");
        expect(document.getElementById(cardsChunkDomId("js", "hub"))).toBeNull();
        expect(document.getElementById(cardsChunkDomId("css", "hub"))).toBeNull();
        expect((window as any).__lvChunks[cardsChunkRegistryKey("hub")]).toBeUndefined();
        expect((window as any).__lvChunks[cardsChunkRegistryKey("review")]).toBe(review);

        const repaired = { ...stale, services: { previewBatchRepair() {} } };
        (window as any).__lvChunks[cardsChunkRegistryKey("hub")] = repaired;
        preinject("hub");
        expect(await loadChunk("hub")).toBe(repaired);
        expect(document.querySelectorAll(`#${cardsChunkDomId("css", "hub")}`)).toHaveLength(1);
    });

    it("构建指纹优先于版本号，缺失时回退版本或 1.0.0", () => {
        expect(resolveChunkCacheVersion("2026.12.7-build123", "2026.12.7")).toBe("2026.12.7-build123");
        expect(resolveChunkCacheVersion("", "2026.12.7")).toBe("2026.12.7");
        expect(resolveChunkCacheVersion(undefined, "0.0.0-test")).toBe("0.0.0-test");
        expect(resolveChunkCacheVersion(null, null)).toBe("1.0.0");
    });
});
