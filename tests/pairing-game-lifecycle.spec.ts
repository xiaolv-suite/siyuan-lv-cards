import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import PairingGame from "../src/ui/pairing-game.svelte";
vi.mock("../src/ui/kit/lvConfirm", () => ({
    lvConfirm: (args: { content: string }) => Promise.resolve(window.confirm?.(args.content) ?? true),
}));

const { dueGet, getBlockDOM, getRiffDecks, getRiffCards } = vi.hoisted(() => ({
    dueGet: vi.fn(),
    getBlockDOM: vi.fn(),
    getRiffDecks: vi.fn().mockResolvedValue([]),
    getRiffCards: vi.fn().mockResolvedValue({ blocks: [] }),
}));

vi.mock("../src/api/due-shared", () => ({ dueCache: { get: dueGet } }));
vi.mock("../src/api/siyuan", () => ({ getBlockDOM }));
vi.mock("../src/api/riff", () => ({ getRiffDecks, getRiffCards }));

const deferred = <T,>() => {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
};

const cards = Array.from({ length: 4 }, (_, i) => ({ cardID: `card-${i}`, blockID: `block-${i}` }));
const i18n = { dashboard: { loading: "Loading", refresh: "Retry" }, pairing: {
    title: "Pairing", desc: "Match ${n}", start: "Start", notEnough: "Not enough pairs",
    loadFailed: "Could not load pairs", pairs: "Pairs", mistakes: "Mistakes", exit: "Exit",
    doneTitle: "Complete", doneTime: "Time ${s}s", again: "Again",
} };

function mountGame() {
    Object.defineProperty(window, "siyuan", { configurable: true, value: { languages: { cancel: "Cancel" } } });
    return render(PairingGame, { i18n, onExit: vi.fn() });
}

describe("pairing game async lifecycle", () => {
    beforeEach(() => {
        dueGet.mockReset();
        getBlockDOM.mockReset();
    });

    afterEach(() => {
        cleanup();
        vi.restoreAllMocks();
    });

    it("does not fetch faces when the due request resolves after unmount", async () => {
        const due = deferred<{ cards: typeof cards }>();
        dueGet.mockReturnValueOnce(due.promise);
        mountGame();
        await waitFor(() => expect(dueGet).toHaveBeenCalledOnce());
        cleanup();

        due.resolve({ cards });
        await Promise.resolve();
        await Promise.resolve();

        expect(getBlockDOM).not.toHaveBeenCalled();
    });

    it("does not start the timer when a face request resolves after unmount", async () => {
        const face = deferred<string>();
        dueGet.mockResolvedValueOnce({ cards });
        getBlockDOM.mockReturnValueOnce(face.promise);
        mountGame();
        await waitFor(() => expect(getBlockDOM).toHaveBeenCalledOnce());
        const interval = vi.spyOn(globalThis, "setInterval");
        cleanup();

        face.resolve("<p>Question <mark>answer</mark></p>");
        await Promise.resolve();
        await Promise.resolve();

        expect(interval).not.toHaveBeenCalled();
        expect(getBlockDOM).toHaveBeenCalledOnce();
    });

    it("clears the running game timer when unmounted", async () => {
        dueGet.mockResolvedValueOnce({ cards });
        getBlockDOM.mockResolvedValue("<p>Question <mark>answer</mark> details</p>");
        const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
        const clearIntervalSpy = vi.spyOn(globalThis, "clearInterval");
        const view = mountGame();

        await screen.findByText("Pairs: 0 / 4");
        const timer = setIntervalSpy.mock.results.find(result => result.type === "return")?.value;
        expect(timer).toBeDefined();
        view.unmount();

        expect(clearIntervalSpy).toHaveBeenCalledWith(timer);
    });

    it("invalidates an older load when a newer retry starts", async () => {
        const first = deferred<{ cards: typeof cards }>();
        dueGet.mockReturnValueOnce(first.promise).mockResolvedValueOnce({ cards });
        getBlockDOM.mockResolvedValue("<p>Question <mark>answer</mark> details</p>");
        mountGame();
        await waitFor(() => expect(dueGet).toHaveBeenCalledOnce());

        first.reject(new Error("offline"));
        await screen.findByText("offline");
        await fireEvent.click(screen.getByRole("button", { name: "Retry" }));
        await screen.findByText("Pairs: 0 / 4");
        expect(getBlockDOM).toHaveBeenCalledTimes(4);
    });

    it("exits the pairing game when Escape key is pressed", async () => {
        const onExit = vi.fn();
        Object.defineProperty(window, "siyuan", { configurable: true, value: { languages: { cancel: "Cancel" } } });
        Object.defineProperty(window, "confirm", { configurable: true, value: vi.fn(() => true) });
        dueGet.mockResolvedValueOnce({ cards });
        getBlockDOM.mockResolvedValue("<p>Question <mark>answer</mark> details</p>");

        render(PairingGame, { i18n, onExit });
        await screen.findByText("Pairs: 0 / 4");

        await fireEvent.keyDown(window, { key: "Escape" });
        expect(onExit).toHaveBeenCalledOnce();
    });

    it("CF-08: 配对消除游戏支持切换指定卡包范围挑战", async () => {
        getRiffDecks.mockResolvedValueOnce([
            { id: "deck-math", name: "高等数学", size: 5 },
            { id: "deck-eng", name: "大学英语", size: 8 },
        ]);
        dueGet.mockResolvedValueOnce({ cards });
        getBlockDOM.mockResolvedValue("<p>Question <mark>answer</mark> details</p>");
        mountGame();
        await screen.findByText("Pairs: 0 / 4");

        // 验证卡包选择器存在
        const select = screen.getByRole("combobox", { name: "切换卡组范围" }) as HTMLSelectElement;
        expect(select).toBeTruthy();
        expect(select.options.length).toBe(3); // 全库 + 2个卡包

        // 切换到「高等数学」卡包
        getRiffCards.mockResolvedValueOnce({
            blocks: [
                { id: "m1", riffCard: { id: "c-m1" } },
                { id: "m2", riffCard: { id: "c-m2" } },
                { id: "m3", riffCard: { id: "c-m3" } },
                { id: "m4", riffCard: { id: "c-m4" } },
            ],
            total: 4,
        });
        await fireEvent.change(select, { target: { value: "deck-math" } });

        await waitFor(() => {
            expect(getRiffCards).toHaveBeenCalledWith("deck-math", 1, 24);
        });
    });

    it("A-C-04: 加载中切换卡组会取消旧请求并按最新选择重载", async () => {
        getRiffDecks.mockResolvedValue([
            { id: "deck-a", name: "卡组A", size: 5 },
            { id: "deck-b", name: "卡组B", size: 5 },
        ]);
        dueGet.mockResolvedValueOnce({ cards });
        const oldDeck = deferred<{ blocks: Array<{ id: string; riffCard: { id: string } }>; total: number }>();
        const blocksFor = (prefix: string) => Array.from({ length: 4 }, (_, i) => ({
            id: `${prefix}-block-${i}`,
            riffCard: { id: `${prefix}-card-${i}` },
        }));
        getRiffCards
            .mockReturnValueOnce(oldDeck.promise)
            .mockResolvedValueOnce({ blocks: blocksFor("new"), total: 4 });
        getBlockDOM.mockImplementation(async (blockID: string) =>
            blockID.startsWith("new-")
                ? `<p>NewDeckPrompt${blockID.slice(-1)} <mark>answer</mark> details</p>`
                : `<p>OldDeckPrompt${blockID.slice(-1)} <mark>answer</mark> details</p>`,
        );

        mountGame();
        await screen.findByText("Pairs: 0 / 4");
        const select = screen.getByRole("combobox", { name: "切换卡组范围" }) as HTMLSelectElement;

        // 第一次切到 deck-a 时其请求一直未返回；加载中下拉仍可用，立刻改选 deck-b
        await fireEvent.change(select, { target: { value: "deck-a" } });
        await waitFor(() => expect(getRiffCards).toHaveBeenCalledWith("deck-a", 1, 24));
        const loadingSelect = screen.getByRole("combobox", { name: "切换卡组范围" }) as HTMLSelectElement;
        await fireEvent.change(loadingSelect, { target: { value: "deck-b" } });

        await screen.findByText("NewDeckPrompt0 ____ details");
        expect(getRiffCards).toHaveBeenCalledWith("deck-b", 1, 24);

        // 旧 deck-a 请求迟到也不能覆盖最新选择
        oldDeck.resolve({ blocks: blocksFor("old"), total: 4 });
        await Promise.resolve();
        await Promise.resolve();
        expect(screen.queryByText("OldDeckPrompt0 ____ details")).toBeNull();
        expect(screen.getByText("NewDeckPrompt0 ____ details")).toBeTruthy();
    });
});
