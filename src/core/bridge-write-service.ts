/**
 * 对外桥写入路径（T-P2-01 主包瘦身：原样从 external-bridge 迁入 hub 懒分包，
 * 保持既有 receiveExtract / createCard 回执校验与错误语义不变）。
 */
import { sanitizeLvUserError } from "@/libs/lv-notice-kit";
import { prepareExternalCardPayload } from "@/bootstrap/legacy-exam-repair-host";

function fail(code: string, message: string, details?: unknown) {
    return {
        ok: false as const,
        protocol: 1,
        code,
        message,
        ...(details !== undefined ? { details } : {}),
        error: { code, message },
    };
}

export async function receiveBridgeExtract(host: any, envelope: any) {
    if (!host?.receiveExtract) return fail("not-supported", "receiveExtract is not supported");
    try {
        const receipt = await host.receiveExtract(envelope);
        if (!receipt?.ok) return receipt?.ok === false ? receipt : fail("extract-failed", "Extract was not accepted");
        if (!receipt.data.createdBlockID || receipt.data.kind !== "extract" || receipt.data.enrolled !== false) {
            return fail("write-unknown", "Extract receipt is not verifiable", receipt.data);
        }
        return receipt;
    } catch (error) {
        return fail("write-unknown", sanitizeLvUserError(error));
    }
}

export async function createBridgeCard(host: any, options: any) {
    if (!host?.createCard) return fail("not-supported", "Atomic card creation is not supported");
    try {
        const prepared = prepareExternalCardPayload?.(options);
        if (!prepared) return fail("write-unknown", "Card payload preparation is unavailable");
        if (prepared.error) return fail("invalid-structured-card", prepared.error);
        const extraAttrs = prepared.extraAttrs ?? {};
        const receipt = await host.createCard({
            content: prepared.content,
            sourceDocId: options.sourceDocId,
            sourceBlockId: options.sourceBlockId,
            sourceTitle: options.deckName,
            deckName: options.deckName,
            tags: options.tags,
            requestId: options.requestId,
            ...(Object.keys(extraAttrs).length > 0 ? { cardAttrs: extraAttrs } : {}),
        });
        if (!receipt?.ok) return receipt?.ok === false ? receipt : fail("create-card-failed", "Atomic card was not created");
        if (!receipt.data.createdBlockID || receipt.data.kind !== "atomic" || !receipt.data.enrolled) {
            return fail("write-unknown", "Atomic card receipt is not verifiable", receipt.data);
        }
        return receipt;
    } catch (error) {
        return fail("write-unknown", sanitizeLvUserError(error));
    }
}
