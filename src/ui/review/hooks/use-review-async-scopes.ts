/**
 * 复习面板异步请求作用域与定时器作用域集中管理器（T-W3-05）
 *
 * 接入共享 `src/libs/core/lv-async-scope.ts` 的 `requestScope` 与 `timerScope`，
 * 统一替代 `review.svelte` 中分散的手工序号（loadSeq/queueSeq/choiceRequestSeq/contextRequestSeq/docReviewSeq）
 * 及零散 `setTimeout`/`setInterval` 句柄，保证切卡/切范围/卸载时旧异步响应被精确丢弃且零悬挂定时器。
 */

import {
    requestScope,
    timerScope,
    type LvRequestScope,
    type LvTimerScope,
} from "@/libs/core/lv-async-scope";

export interface ReviewAsyncScopes {
    /** 当前卡面 DOM / 属性 / 面包屑 / V2 RenderModel 加载作用域 */
    readonly cardDom: LvRequestScope;
    /** 队列拉取 / 质量筛查 / 冲突摘要作用域 */
    readonly queue: LvRequestScope;
    /** 选择题干扰项采样作用域 */
    readonly choice: LvRequestScope;
    /** 源上下文抽屉加载作用域 */
    readonly context: LvRequestScope;
    /** 文档温故队列加载作用域 */
    readonly docReview: LvRequestScope;
    /** 外部来源预览元信息加载作用域 */
    readonly externalSource: LvRequestScope;
    /** 长期返场检查 / 启动辅助数据作用域 */
    readonly bootstrap: LvRequestScope;
    /** 面板内所有非组件级一次性/周期定时器作用域 */
    readonly timers: LvTimerScope;
    readonly disposed: boolean;
    /** 切卡或撤销时一次性作废卡片级所有在途异步请求 */
    cancelCardRequests(): void;
    /** 切换范围或重载队列前作废上一卡选择题采样 */
    cancelChoiceRequests(): void;
    /** 面板卸载时释放全部异步请求作用域与定时器 */
    dispose(): void;
}

export function createReviewAsyncScopes(): ReviewAsyncScopes {
    const cardDom = requestScope();
    const queue = requestScope();
    const choice = requestScope();
    const context = requestScope();
    const docReview = requestScope();
    const externalSource = requestScope();
    const bootstrap = requestScope();
    const timers = timerScope();

    let disposed = false;

    const allScopes: readonly LvRequestScope[] = [
        cardDom,
        queue,
        choice,
        context,
        docReview,
        externalSource,
        bootstrap,
    ];

    return {
        cardDom,
        queue,
        choice,
        context,
        docReview,
        externalSource,
        bootstrap,
        timers,
        get disposed() {
            return disposed;
        },
        cancelCardRequests(): void {
            if (disposed) return;
            cardDom.begin();
            choice.begin();
            context.begin();
            externalSource.begin();
        },
        cancelChoiceRequests(): void {
            if (disposed) return;
            choice.begin();
        },
        dispose(): void {
            if (disposed) return;
            disposed = true;
            for (const scope of allScopes) {
                scope.dispose();
            }
            timers.dispose();
        },
    };
}
