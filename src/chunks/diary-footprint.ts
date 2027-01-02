import { aggregateTodayDiaryFootprint } from "@/core/diary-footprint-service";
import { mountCalmGateBridge } from "@/libs/calm-gate-bridge";
void aggregateTodayDiaryFootprint();
mountCalmGateBridge({ source: "siyuan-lv-cards", rootSelectors: [".lv-cards-root", ".lv-cards-app", ".b3-dock"] });
const module = { footprint: true };
const w = window as unknown as { __lvChunks?: Record<string, unknown> };
(w.__lvChunks ??= {})["siyuan-lv-cards:diary-footprint"] = module;
