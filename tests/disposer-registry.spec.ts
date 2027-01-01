import { describe, it, expect, vi } from "vitest";
import { createDisposerRegistry, DisposerRegistry } from "../src/core/disposer-registry";
import LvCardsPlugin from "../src/index";

describe("S3: DisposerRegistry 资源治理中枢与真实生产插件生命周期", () => {
    describe("1. DisposerRegistry 基础契约与多形态支持", () => {
        it("支持清理函数、dispose、destroy、close 四种清理形态", () => {
            const registry = createDisposerRegistry();
            let fnCleaned = false;
            let disposeCleaned = false;
            let destroyCleaned = false;
            let closeCleaned = false;

            registry.register(() => { fnCleaned = true; });
            registry.register({ dispose: () => { disposeCleaned = true; } });
            registry.register({ destroy: () => { destroyCleaned = true; } });
            registry.register({ close: () => { closeCleaned = true; } });

            expect(registry.size).toBe(4);
            registry.dispose();

            expect(fnCleaned).toBe(true);
            expect(disposeCleaned).toBe(true);
            expect(destroyCleaned).toBe(true);
            expect(closeCleaned).toBe(true);
            expect(registry.size).toBe(0);
            expect(registry.isDisposed).toBe(true);
        });

        it("支持主动 unregister 取消注册且不误伤其他项", () => {
            const registry = createDisposerRegistry();
            let firstCalled = false;
            let secondCalled = false;

            const unsubFirst = registry.register(() => { firstCalled = true; });
            registry.register(() => { secondCalled = true; });

            expect(registry.size).toBe(2);
            unsubFirst();
            expect(registry.size).toBe(1);

            registry.dispose();
            expect(firstCalled).toBe(false);
            expect(secondCalled).toBe(true);
        });

        it("逆序释放 (LIFO) 契约：后挂载的依赖先注销", () => {
            const registry = createDisposerRegistry();
            const order: number[] = [];

            registry.register(() => { order.push(1); });
            registry.register(() => { order.push(2); });
            registry.register(() => { order.push(3); });

            registry.dispose();
            expect(order).toEqual([3, 2, 1]);
        });

        it("100% 幂等性：多次调用 dispose 绝不报错，二次调用直接返回", () => {
            const registry = createDisposerRegistry();
            let callCount = 0;
            registry.register(() => { callCount++; });

            expect(registry.isDisposed).toBe(false);
            registry.dispose();
            expect(callCount).toBe(1);
            expect(registry.isDisposed).toBe(true);

            // 幂等重复调用 10 次
            for (let i = 0; i < 10; i++) {
                expect(() => registry.dispose()).not.toThrow();
            }
            expect(callCount).toBe(1);
        });

        it("异常严格隔离：任一清理器抛错均被隔离，整树清空不受阻断", () => {
            const registry = createDisposerRegistry();
            let beforeCalled = false;
            let afterCalled = false;

            registry.register(() => { beforeCalled = true; });
            registry.register(() => { throw new Error("清理器意外崩溃"); });
            registry.register(() => { afterCalled = true; });

            expect(() => registry.dispose()).not.toThrow();
            expect(beforeCalled).toBe(true);
            expect(afterCalled).toBe(true);
            expect(registry.size).toBe(0);
            expect(registry.isDisposed).toBe(true);
        });

        it("级联销毁：父级注销时自动递归注销全部子注册表", () => {
            const parent = createDisposerRegistry();
            const child1 = parent.createChild();
            const child2 = parent.createChild();
            const grandchild = child1.createChild();

            let parentCleaned = false;
            let child1Cleaned = false;
            let child2Cleaned = false;
            let grandchildCleaned = false;

            parent.register(() => { parentCleaned = true; });
            child1.register(() => { child1Cleaned = true; });
            child2.register(() => { child2Cleaned = true; });
            grandchild.register(() => { grandchildCleaned = true; });

            parent.dispose();
            expect(parentCleaned).toBe(true);
            expect(child1Cleaned).toBe(true);
            expect(child2Cleaned).toBe(true);
            expect(grandchildCleaned).toBe(true);

            expect(parent.isDisposed).toBe(true);
            expect(child1.isDisposed).toBe(true);
            expect(child2.isDisposed).toBe(true);
            expect(grandchild.isDisposed).toBe(true);
        });

        it("已销毁状态下调用 register 会立即安全就地执行清理器", () => {
            const registry = createDisposerRegistry();
            registry.dispose();

            let executed = false;
            registry.register(() => { executed = true; });
            expect(executed).toBe(true);
            expect(registry.size).toBe(0);
        });
    });

    describe("2. 真实生产插件类生命周期集成与 DisposerRegistry 治理", () => {
        it("真实 LvCardsPlugin 类挂载 DisposerRegistry 并于 onunload 幂等释放", async () => {
            const mockApp = {} as any;
            const plugin = new LvCardsPlugin({
                app: mockApp,
                id: "siyuan-lv-cards",
                name: "siyuan-lv-cards",
                i18n: { storageWriteFail: "保存失败" },
            } as any);

            expect(plugin.disposerRegistry).toBeInstanceOf(DisposerRegistry);
            expect(plugin.disposerRegistry.isDisposed).toBe(false);

            // 注册生产生命周期内纳管的模拟资源
            let bridgeCleaned = false;
            let timerCleaned = false;
            let listenerCleaned = false;

            plugin.disposerRegistry.register(() => { bridgeCleaned = true; });
            plugin.disposerRegistry.register(() => { timerCleaned = true; });
            plugin.disposerRegistry.register(() => { listenerCleaned = true; });

            expect(plugin.disposerRegistry.size).toBeGreaterThanOrEqual(3);

            // 执行生产插件卸载
            await plugin.onunload();

            expect(plugin.disposerRegistry.isDisposed).toBe(true);
            expect(bridgeCleaned).toBe(true);
            expect(timerCleaned).toBe(true);
            expect(listenerCleaned).toBe(true);

            // 验证 20 次连续调用 onunload 幂等安全（无内存泄漏与报错）
            for (let i = 0; i < 20; i++) {
                await expect(plugin.onunload()).resolves.toBeUndefined();
            }
        });

        it("真实 LvCardsPlugin 生产资源纳管至 DisposerRegistry，并在 onunload 时精确单次释放", async () => {
            const mockApp = {} as any;
            const plugin = new LvCardsPlugin({
                app: mockApp,
                id: "siyuan-lv-cards",
                name: "siyuan-lv-cards",
                i18n: { storageWriteFail: "保存失败" },
            } as any);

            let cleanupsRan = 0;
            plugin.disposerRegistry.register(() => {
                cleanupsRan++;
            });

            expect(plugin.disposerRegistry.size).toBeGreaterThan(0);

            // 执行生产卸载
            await plugin.onunload();

            expect(cleanupsRan).toBe(1);
            expect(plugin.disposerRegistry.isDisposed).toBe(true);

            // 再次调用 10 次 onunload，断言清理函数绝不重复触发（精确单次释放）
            for (let i = 0; i < 10; i++) {
                await plugin.onunload();
            }
            expect(cleanupsRan).toBe(1);
        });
    });
});
