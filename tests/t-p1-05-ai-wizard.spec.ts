import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import AIWizard from "../src/ui/ai-wizard.svelte";
import en from "../public/i18n/en.json";

vi.mock("svelte/transition", () => ({ fade: () => ({ duration: 0, css: () => "" }) }));
const { getRiffDecks } = vi.hoisted(() => ({ getRiffDecks: vi.fn() }));
vi.mock("@/api/riff", () => ({ getRiffDecks, createRiffDeck: vi.fn() }));
vi.mock("@/api/ai", () => ({ classifyAiFailure: () => ({ cls: "network" }), isAICanceled: () => false, failureActionFor: () => "retry" }));
vi.mock("siyuan", () => ({ showMessage: vi.fn() }));

const gen = { mode: "custom" as const, modelId: "test", templateHash: "template" };
const source = "TCP is the Transmission Control Protocol. It provides reliable delivery。";

async function generateCards(generate: ReturnType<typeof vi.fn>, cards: { q: string; a: string }[]) {
    render(AIWizard, { i18n: en, generate, onCreate: vi.fn(), onClose: vi.fn(), initialSource: source });
    await fireEvent.click(await screen.findByRole("button", { name: "Generate →" }));
    await fireEvent.click(screen.getByRole("checkbox", { name: en.aiWizard.preflightConsent }));
    await fireEvent.click(screen.getByRole("button", { name: en.aiWizard.preflightConfirm }));
    await screen.findAllByDisplayValue(cards[0].q);
}

describe("T-P1-05 AI wizard: source comparison and safe default selection (E-03/04/05)", () => {
    beforeEach(() => {
        getRiffDecks.mockReset().mockResolvedValue([{ id: "deck-a", name: "Default" }]);
        Object.defineProperty(window, "siyuan", { configurable: true, value: { languages: { cancel: "Cancel" } } });
    });
    afterEach(cleanup);

    it("does not force-select every candidate by default and exposes select-all / clear-all / high-confidence controls", async () => {
        // 第二张与第一张题干重复，会被质量门禁拦截，默认不得勾选
        const cards = [
            { q: "What is TCP?", a: "Transmission Control Protocol." },
            { q: "What is TCP?", a: "Transmission Control Protocol." },
        ];
        await generateCards(vi.fn().mockResolvedValue({ cards, jobId: "job", gen }), cards);
        const boxes = screen.getAllByRole("checkbox").filter(el => !(el as HTMLInputElement).disabled && (el as HTMLInputElement).type === "checkbox");
        const candidateBoxes = boxes.filter(box => box.closest(".lv-aiwiz-card"));
        expect(candidateBoxes).toHaveLength(2);
        expect((candidateBoxes[0] as HTMLInputElement).checked).toBe(true);
        expect((candidateBoxes[1] as HTMLInputElement).checked).toBe(false);
        expect(screen.getByRole("status").textContent).toContain("high-confidence");

        // 清晰的批量开关
        await fireEvent.click(screen.getByRole("button", { name: en.aiWizard.selectAll }));
        expect(candidateBoxes.every(box => (box as HTMLInputElement).checked)).toBe(true);
        await fireEvent.click(screen.getByRole("button", { name: en.aiWizard.clearAll }));
        expect(candidateBoxes.every(box => !(box as HTMLInputElement).checked)).toBe(true);
        await fireEvent.click(screen.getByRole("button", { name: en.aiWizard.selectHighConfidence }));
        expect((candidateBoxes[0] as HTMLInputElement).checked).toBe(true);
        expect((candidateBoxes[1] as HTMLInputElement).checked).toBe(false);
    });

    it("shows a left/side-by-side source comparison pane with the matched excerpt", async () => {
        const cards = [{ q: "What is TCP?", a: "Transmission Control Protocol." }];
        await generateCards(vi.fn().mockResolvedValue({ cards, jobId: "job", gen }), cards);

        const compare = document.querySelector('[data-lv="ai-preview-compare"]') as HTMLElement;
        const sourcePane = document.querySelector('[data-lv="ai-source-pane"]') as HTMLElement;
        expect(compare).toBeTruthy();
        expect(sourcePane).toBeTruthy();
        expect(sourcePane.textContent).toContain("TCP is the Transmission Control Protocol");
        expect(document.querySelector('[data-lv="ai-source-excerpt"]')?.textContent).toContain("Transmission Control Protocol");

        // 折叠后主区域单列，仍可重新展开
        await fireEvent.click(screen.getByRole("button", { name: en.aiWizard.sourceFold }));
        expect(document.querySelector('[data-lv="ai-source-pane"]')).toBeNull();
        expect(compare.classList.contains("lv-aiwiz-compare--single")).toBe(true);
        await fireEvent.click(screen.getByRole("button", { name: en.aiWizard.sourceFold }));
        expect(document.querySelector('[data-lv="ai-source-pane"]')).toBeTruthy();
    });

    it("also applies the high-confidence default to recovered candidates instead of selecting all", async () => {
        render(AIWizard, {
            i18n: en,
            generate: vi.fn(),
            onCreate: vi.fn(),
            onClose: vi.fn(),
            initialSource: source,
            recoveryJob: {
                id: "job",
                sourceLabel: "Notes",
                candidates: [
                    { q: "What is TCP?", a: "Transmission Control Protocol." },
                    { q: "重复题", a: "重复答案", origIndex: 1 },
                    { q: "重复题", a: "重复答案", origIndex: 2 },
                ],
            },
        });
        await screen.findByDisplayValue("What is TCP?");
        const boxes = screen.getAllByRole("checkbox").filter(box => box.closest(".lv-aiwiz-card")) as HTMLInputElement[];
        expect(boxes).toHaveLength(3);
        expect(boxes.some(box => box.checked)).toBe(true);
        expect(boxes.some(box => !box.checked)).toBe(true);
        await waitFor(() => expect(document.querySelector('[data-lv="ai-source-pane"]')).toBeTruthy());
    });
});
