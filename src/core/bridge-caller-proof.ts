import {
    createBridgeCallerProofSession,
    type BridgeCallerProof,
    type BridgeCallerProofSession,
} from "@/libs/ecosystem-bridge-kit";

let cardsCallerProofSession: BridgeCallerProofSession | null = null;
let cardsCallerProofPlugin: unknown;

export function initCardsBridgeCallerProof(plugin: unknown): BridgeCallerProof | undefined {
    if (!cardsCallerProofSession || cardsCallerProofPlugin !== plugin) {
        cardsCallerProofSession?.dispose();
        cardsCallerProofPlugin = plugin;
        cardsCallerProofSession = createBridgeCallerProofSession(plugin, { source: "cards" });
    }
    return cardsCallerProofSession.ensureBound();
}

export function clearCardsBridgeCallerProof(plugin: unknown): void {
    if (!cardsCallerProofSession) return;
    if (plugin === undefined || plugin === cardsCallerProofPlugin) {
        cardsCallerProofSession.dispose();
        cardsCallerProofSession = null;
        cardsCallerProofPlugin = undefined;
    }
}

export function getCardsBridgeCallerProof(): BridgeCallerProof | undefined {
    return cardsCallerProofSession?.getProof();
}
