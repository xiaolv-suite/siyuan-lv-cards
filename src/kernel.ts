import type * as kernel from "siyuan/kernel";
import {
    EXAM_PLANS_CHANGED_EVENT,
    EXAM_PLANS_PUBLISH_RPC,
    isExamPlansChangedNotice,
} from "./core/exam-plan-sync";
import {
    registerLvCardsCapability,
    unregisterLvCardsCapability,
    type LvCardsKernelApi,
} from "./kernel/lv-cards-capability";

// 内核插件骨架（3.8.x goja 运行时）。考试计划通知只转发客户端已持久化的变更失效信号，
// 广播是同一 Kernel 下连接前端间的临时消息；计划本体仍以客户端插件持久化数据为准。
// MCP POC：`lv_cards` capability 注册进官方 /mcp 与内置 Agent（写能力默认关闭，见设置 mcpWritesEnabled）。
const api: kernel.ISiyuan = siyuan;

api.plugin.lifecycle.onload = async () => {
    await api.logger.info(`[${api.plugin.name}] kernel plugin loading`);
    await api.rpc.bind("echo", async (...args) => {
        return {
            plugin: api.plugin.name,
            platform: api.plugin.platform,
            args,
        };
    }, "Echo the received arguments with plugin metadata.");

    await api.rpc.bind(EXAM_PLANS_PUBLISH_RPC, async (notice: unknown) => {
        if (!isExamPlansChangedNotice(notice)) {
            throw new Error("Invalid exam plans change notice");
        }
        await api.rpc.broadcast(EXAM_PLANS_CHANGED_EVENT, notice);
        return { accepted: true };
    }, "Broadcasts an already-persisted exam plans change notice to connected frontends.");

    try {
        const registered = await registerLvCardsCapability(api as unknown as LvCardsKernelApi);
        const toolName = typeof registered?.name === "string" ? registered.name : "lv_cards";
        await api.logger.info(`[${api.plugin.name}] MCP capability registered: ${toolName}`);
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        await (api.logger.warn ?? api.logger.info)?.(`[${api.plugin.name}] MCP capability registration failed: ${message}`);
    }
};

api.plugin.lifecycle.onunload = async () => {
    await unregisterLvCardsCapability(api as unknown as LvCardsKernelApi);
    await api.rpc.unbind("echo");
    await api.rpc.unbind(EXAM_PLANS_PUBLISH_RPC);
};
