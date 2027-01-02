import {
    queryBridgeCards,
    generateBridgeDailyTask,
    getBridgeTodaySummary,
    recordBridgeSessionStart,
    recordBridgeSessionRating,
    endBridgeSession,
    getBridgeSessionResult,
    dispatchCardReviewedEvent,
    dispatchCardsChangedEvent,
    dispatchSessionEndedEvent,
    setupBridgeRead as setupBaseBridgeRead,
} from "@/core/bridge-read-service";
import { setupNativeReviewEvents } from "@/core/native-review-events";

function setupBridgeRead(plugin: any): () => void {
    const disposeBase = setupBaseBridgeRead(plugin);
    const disposeNative = setupNativeReviewEvents(plugin);
    return () => {
        disposeBase();
        disposeNative();
    };
}

const module = {
    queryBridgeCards,
    generateBridgeDailyTask,
    getBridgeTodaySummary,
    recordBridgeSessionStart,
    recordBridgeSessionRating,
    endBridgeSession,
    getBridgeSessionResult,
    dispatchCardReviewedEvent,
    dispatchCardsChangedEvent,
    dispatchSessionEndedEvent,
    setupBridgeRead,
    setupNativeReviewEvents,
};

const w = window as unknown as { __lvChunks?: Record<string, unknown> };
(w.__lvChunks ??= {})["siyuan-lv-cards:bridge-read"] = module;
