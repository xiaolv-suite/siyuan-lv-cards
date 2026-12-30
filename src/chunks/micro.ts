// R57：文档内伴生微复习浮窗独立懒 chunk（仅在用户点击文档徽章/命令时加载）
import { mount, unmount } from "svelte";
import DocMicroPanel from "@/ui/doc-micro/DocMicroPanel.svelte";
import type { MicroChunkModule } from "@/libs/chunk-loader";

type Props = Record<string, unknown>;

let activeApp: { destroy(): void } | null = null;

const microModule: MicroChunkModule = {
    mount(target: HTMLElement, props: Props) {
        const app = mount(DocMicroPanel, { target, props });
        const handle = {
            destroy: () => {
                if (activeApp === handle) activeApp = null;
                void unmount(app);
            },
        };
        activeApp = handle;
        return handle;
    },
};

const w = window as unknown as { __lvChunks?: Record<string, unknown> };
(w.__lvChunks ??= {})["siyuan-lv-cards:micro"] = microModule;
