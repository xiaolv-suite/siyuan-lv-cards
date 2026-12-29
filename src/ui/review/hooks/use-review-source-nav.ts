/**
 * 复习页面包屑极速加载与来源定位 Hook（从 review.svelte 拆出，T-W3-05）
 *
 * - 封装面包屑双轨查询与内存缓存（内核 API 优先，SQL 祖先链兜底）；
 * - 外部来源元信息查询接入共享 `LvRequestScope`，切卡/关闭预览后旧响应绝不回写；
 * - 严格遵守 AX-8：仅从 `siyuan` 导入 `openTab`。
 */

import { openTab } from "siyuan";
import * as siyuanApi from "@/api/siyuan";
import { fetchKernelBlockBreadcrumbs, sqlQuery } from "@/api/siyuan";
import { showMessage } from "@/libs/notice";
import {
    buildHPathQuerySql,
    buildRecursiveAncestorSql,
    resolveBreadcrumbsFromHeadingNodes,
    resolveCardBreadcrumbsFromRows,
    type ReviewBreadcrumbChain,
} from "@/core/review-breadcrumbs";
import { presentationFilterSourcePath, presentationFilterTargetName } from "@/core/presentation-privacy";
import { isSiyuanBlockId } from "@/core/v2-face-renderer";
import { resolveEditorNavigationBlockId, resolveSourceBesideBlockId } from "@/core/card-interactions";
import { openExternalSourceInGlean, type ExternalSourceTarget } from "@/core/external-source";
import type { LvRequestScope } from "@/libs/core/lv-async-scope";

export interface BreadcrumbCacheLike {
    has(key: string): boolean;
    get(key: string): { currentHPath: string; currentBreadcrumbs: ReviewBreadcrumbChain | null } | undefined;
    set(key: string, value: { currentHPath: string; currentBreadcrumbs: ReviewBreadcrumbChain | null }): void;
}

export async function resolveCardBreadcrumbsFast(
    blockID: string,
    breadcrumbCache: BreadcrumbCacheLike,
): Promise<{ currentHPath: string; currentBreadcrumbs: ReviewBreadcrumbChain | null }> {
    if (breadcrumbCache.has(blockID)) {
        return breadcrumbCache.get(blockID)!;
    }
    try {
        const nodes = await fetchKernelBlockBreadcrumbs(blockID);
        if (Array.isArray(nodes) && nodes.length > 0) {
            const pathRes = resolveBreadcrumbsFromHeadingNodes(blockID, nodes);
            if (pathRes.currentBreadcrumbs) {
                breadcrumbCache.set(blockID, pathRes);
                return pathRes;
            }
        }
    } catch {
        // 内核面包屑 API 不可用时继续尝试 SQL 路径回退
    }

    if (siyuanApi.sqlQuery) {
        let rows: any[] | null = null;
        try {
            rows = await siyuanApi.sqlQuery(buildRecursiveAncestorSql(blockID));
        } catch {
            try {
                rows = await siyuanApi.sqlQuery(buildHPathQuerySql(blockID));
            } catch {
                rows = null;
            }
        }
        if (Array.isArray(rows) && rows.length > 0) {
            const pathRes = resolveCardBreadcrumbsFromRows(blockID, rows);
            breadcrumbCache.set(blockID, pathRes);
            return pathRes;
        }
    }
    return { currentHPath: "", currentBreadcrumbs: null };
}

export function formatSourcePreviewDocTitle(
    currentBreadcrumbs: ReviewBreadcrumbChain | null,
    currentHPath: string,
): string {
    const docNode = currentBreadcrumbs?.nodes.find((node) => node.type === "doc");
    const raw = docNode?.fullTitle
        ? docNode.fullTitle
        : (currentHPath.replace(/^\//, "").split("/").filter(Boolean).pop() ?? "");
    return presentationFilterTargetName(raw);
}

export function capturePreviewTrigger(trigger?: HTMLElement | null): HTMLElement | null {
    return trigger
        ?? (typeof document !== "undefined" && document.activeElement instanceof HTMLElement
            ? document.activeElement
            : null);
}

export interface ReviewSourceNavDeps {
    externalSourceScope: LvRequestScope;
    getApp: () => any;
    getIsMobile: () => boolean;
    getCurrentBlockId: () => string | undefined;
    getCurrentBreadcrumbs: () => ReviewBreadcrumbChain | null;
    getCurrentHPath: () => string;
    getExternalSourceTarget: () => ExternalSourceTarget | null;
    getPreviewOpen: () => boolean;
    getPreviewBlockId: () => string;
    setPreviewState: (patch: {
        blockId?: string;
        title?: string;
        hPath?: string;
        triggerEl?: HTMLElement | null;
        open?: boolean;
    }) => void;
    tx: (key: string, fallback: string) => string;
}

export function createReviewSourceNavController(deps: ReviewSourceNavDeps) {
    const loadExternalSourceMeta = (target: ExternalSourceTarget): void => {
        void deps.externalSourceScope.run(async () =>
            sqlQuery(`SELECT content, hpath FROM blocks WHERE id = '${target.docId}' AND type = 'd' LIMIT 1`),
        ).then((outcome) => {
            if (!outcome.ok) return;
            if (!deps.getPreviewOpen() || deps.getPreviewBlockId() !== target.blockId) return;
            const row = outcome.value?.[0] as Record<string, unknown> | undefined;
            const title = String(row?.content ?? "").trim();
            const hpath = String(row?.hpath ?? "").trim();
            const patch: { title?: string; hPath?: string } = {};
            if (title) patch.title = title;
            if (hpath) patch.hPath = hpath;
            if (patch.title || patch.hPath) deps.setPreviewState(patch);
        });
    };

    const openExternalSourcePreview = (target: ExternalSourceTarget, trigger?: HTMLElement | null): void => {
        deps.setPreviewState({
            blockId: target.blockId,
            title: "",
            hPath: "",
            triggerEl: capturePreviewTrigger(trigger),
            open: true,
        });
        loadExternalSourceMeta(target);
    };

    const openSourcePreview = (targetId: string, trigger?: HTMLElement | null): void => {
        const external = deps.getExternalSourceTarget();
        if (external) {
            openExternalSourcePreview(external, trigger);
            return;
        }
        const resolved = resolveEditorNavigationBlockId(targetId, deps.getCurrentBlockId());
        const id = resolved && isSiyuanBlockId(resolved) ? resolved : deps.getCurrentBlockId();
        if (!id) {
            showMessage(deps.tx("c1254_cards_0116", "原笔记块不存在或已被删除"), 2500, "info");
            return;
        }
        deps.setPreviewState({
            blockId: id,
            title: formatSourcePreviewDocTitle(deps.getCurrentBreadcrumbs(), deps.getCurrentHPath()),
            hPath: presentationFilterSourcePath(deps.getCurrentHPath()),
            triggerEl: capturePreviewTrigger(trigger),
            open: true,
        });
    };

    const openExternalSourceBeside = async (target: ExternalSourceTarget, trigger?: HTMLElement | null): Promise<boolean> => {
        if (deps.getIsMobile()) {
            openExternalSourcePreview(target, trigger);
            return true;
        }
        if (await openExternalSourceInGlean(target)) return true;
        try {
            await openTab({
                app: deps.getApp(),
                doc: { id: target.blockId, action: ["cb-get-hl"] },
                position: "right",
                keepCursor: false,
            });
            return true;
        } catch {
            return false;
        }
    };

    const openSourceBeside = async (targetId?: string, trigger?: HTMLElement | null): Promise<void> => {
        const external = deps.getExternalSourceTarget();
        if (external && await openExternalSourceBeside(external, trigger)) return;
        const docNodeId = deps.getCurrentBreadcrumbs()?.nodes.find((node) => node.type === "doc")?.targetId ?? "";
        const id = resolveSourceBesideBlockId(targetId, docNodeId, deps.getCurrentBlockId());
        if (!id) {
            showMessage(deps.tx("c1254_cards_0116", "原笔记块不存在或已被删除"), 2500, "info");
            return;
        }
        if (deps.getIsMobile()) {
            openSourcePreview(id, trigger);
            return;
        }
        try {
            await openTab({
                app: deps.getApp(),
                doc: { id, action: ["cb-get-hl"] },
                position: "right",
                keepCursor: false,
            });
        } catch {
            openSourcePreview(id, trigger);
        }
    };

    return {
        openSourcePreview,
        openExternalSourcePreview,
        openExternalSourceBeside,
        openSourceBeside,
        loadExternalSourceMeta,
    };
}
