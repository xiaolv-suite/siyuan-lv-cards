import {
    queryBridgeCards,
    generateBridgeDailyTask,
    getBridgeTodaySummary,
    recordBridgeSessionStart,
    recordBridgeSessionRating,
    endBridgeSession,
    getBridgeSessionResult,
    dispatchCardsChangedEvent,
    dispatchSessionEndedEvent,
    setupBridgeRead,
} from "@/core/bridge-read-service";

const module = {
    queryBridgeCards,
    generateBridgeDailyTask,
    getBridgeTodaySummary,
    recordBridgeSessionStart,
    recordBridgeSessionRating,
    endBridgeSession,
    getBridgeSessionResult,
    dispatchCardsChangedEvent,
    dispatchSessionEndedEvent,
    setupBridgeRead,
};

const w = window as unknown as { __lvChunks?: Record<string, unknown> };
(w.__lvChunks ??= {})["siyuan-lv-cards:bridge-read"] = module;
