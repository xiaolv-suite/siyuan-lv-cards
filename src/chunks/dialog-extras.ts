// T-W1-03：低频对话框动作独立懒 chunk（主包不再静态内联 dialog-actions）
import * as dialogActions from "@/bootstrap/dialog-actions";
import type { DialogExtrasChunkModule } from "@/libs/chunk-loader";

const dialogExtrasModule: DialogExtrasChunkModule = dialogActions;

const w = window as unknown as { __lvChunks?: Record<string, unknown> };
(w.__lvChunks ??= {})["siyuan-lv-cards:dialog-extras"] = dialogExtrasModule;
