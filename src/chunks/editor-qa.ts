// T-W1-03：编辑器问答 / 闪卡块动作独立懒 chunk（低频编辑器交互按需加载，主包不再静态内联）
import * as editorQa from "@/bootstrap/editor-qa-init";
import type { EditorQaChunkModule } from "@/libs/chunk-loader";

const editorQaModule: EditorQaChunkModule = editorQa;

const w = window as unknown as { __lvChunks?: Record<string, unknown> };
(w.__lvChunks ??= {})["siyuan-lv-cards:editor-qa"] = editorQaModule;
