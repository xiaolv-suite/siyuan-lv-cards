import {
    bindTrustedBridgeCaller,
    unbindTrustedBridgeCaller,
    type BridgeCallerProof,
} from "@/libs/ecosystem-bridge-kit";

let cardsCallerProof: BridgeCallerProof | undefined;

export function initCardsBridgeCallerProof(plugin: unknown): BridgeCallerProof | undefined {
    try {
        cardsCallerProof = bindTrustedBridgeCaller(plugin);
    } catch {
        cardsCallerProof = undefined;
    }
    return cardsCallerProof;
}

export function clearCardsBridgeCallerProof(plugin: unknown): void {
    unbindTrustedBridgeCaller(plugin);
    cardsCallerProof = undefined;
}

export function getCardsBridgeCallerProof(): BridgeCallerProof | undefined {
    return cardsCallerProof;
}
