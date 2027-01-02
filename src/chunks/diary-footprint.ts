import { aggregateTodayDiaryFootprint } from "@/core/diary-footprint-service";
void aggregateTodayDiaryFootprint();
const module = { footprint: true };
const w = window as unknown as { __lvChunks?: Record<string, unknown> };
(w.__lvChunks ??= {})["siyuan-lv-cards:diary-footprint"] = module;
