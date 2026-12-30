/**
 * T-W2-06：Anki 2.1.50+ zstd 解压懒 chunk。
 * 仅申请导入 anki21b/新版 media 时按需加载，fzstd 不进主包（主包 gz +0 B）。
 */
import { decompress } from "fzstd";
import type { AnkiZstdChunkModule } from "@/libs/chunk-loader";

export const ankiZstd: AnkiZstdChunkModule = {
    decompress(bytes: Uint8Array): Uint8Array {
        return new Uint8Array(decompress(bytes));
    },
};

const w = window as unknown as { __lvChunks?: Record<string, unknown> };
(w.__lvChunks ??= {})["siyuan-lv-cards:anki-zstd"] = ankiZstd;
