import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

const { confirmDialog } = vi.hoisted(() => ({ confirmDialog: vi.fn() }));
vi.mock("@/libs/dialog", () => ({ confirmDialog }));

import { lvConfirm } from "../src/ui/kit/lvConfirm";
import { lvPrompt } from "../src/ui/kit/lvPrompt";

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const collectUiSources = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return collectUiSources(path);
    return /\.(?:svelte|tsx?|jsx?)$/.test(entry.name) ? [path] : [];
});

const uiFiles = collectUiSources(join(import.meta.dirname, "../src/ui"));

describe("Lv cards dialogs", () => {
    it("renders prompt content as text and returns trimmed input on confirm", async () => {
        const pending = lvPrompt("Rename <deck>", "New <name>", "  Original  ");
        const dialog = document.querySelector<HTMLElement>(".lvx-prompt-dialog");
        const title = dialog?.querySelector(".b3-dialog__title");
        const message = dialog?.querySelector(".lvx-prompt-message");
        const input = dialog?.querySelector<HTMLInputElement>("input");

        expect(dialog?.querySelector('[role="dialog"][aria-modal="true"]')).not.toBeNull();
        expect(title?.textContent).toBe("Rename <deck>");
        expect(title?.querySelector("deck")).toBeNull();
        expect(message?.textContent).toBe("New <name>");
        expect(input?.value).toBe("  Original  ");

        input!.value = "  Updated deck  ";
        dialog!.querySelector<HTMLButtonElement>(".b3-button--text")!.click();
        await expect(pending).resolves.toBe("Updated deck");
        expect(document.querySelector(".lvx-prompt-dialog")).toBeNull();
    });

    it("guards IME Enter and supports Enter/Escape/Cancel", async () => {
        const pending = lvPrompt("Rename", "Enter a name", "Deck");
        const input = document.querySelector<HTMLInputElement>(".lvx-prompt-dialog input")!;
        input.value = "新名称";

        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, isComposing: true }));
        await tick();
        expect(document.querySelector(".lvx-prompt-dialog")).not.toBeNull();

        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
        await expect(pending).resolves.toBe("新名称");

        const cancelled = lvPrompt("Rename", "Enter a name", "Deck");
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
        await expect(cancelled).resolves.toBeNull();

        const cancelledByButton = lvPrompt("Rename", "Enter a name", "Deck");
        document.querySelector<HTMLButtonElement>(".lvx-prompt-dialog .b3-button--cancel")!.click();
        await expect(cancelledByButton).resolves.toBeNull();
    });

    it("renders confirm content via textContent so labels cannot inject markup", async () => {
        confirmDialog.mockImplementation((args) => {
            expect(args.content).toBeInstanceOf(HTMLElement);
            expect(args.content.textContent).toBe("Delete <img src=x onerror=alert(1)>?");
            expect(args.content.querySelector("img")).toBeNull();
            args.confirm();
        });

        await expect(lvConfirm({ title: "Delete", content: "Delete <img src=x onerror=alert(1)>?" })).resolves.toBe(true);
        expect(confirmDialog).toHaveBeenCalledOnce();
    });

    it("contains no native prompt/confirm calls in plugin UI source", () => {
        const remaining = uiFiles.flatMap((file) => {
            const source = readFileSync(file, "utf8");
            return /window\.(?:prompt|confirm)\s*\(/.test(source) ? [file] : [];
        });
        expect(remaining).toEqual([]);
    });
});
