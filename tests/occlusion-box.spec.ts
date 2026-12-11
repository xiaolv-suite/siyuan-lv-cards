import { afterEach, describe, expect, it, vi } from "vitest";
import { calculateOcclusionBox, computePaintedImageRect } from "@/core/occlusion";

function domRect(left: number, top: number, width: number, height: number): DOMRect {
    return {
        left, top, width, height,
        right: left + width,
        bottom: top + height,
        x: left,
        y: top,
        toJSON: () => ({}),
    } as DOMRect;
}

const fitMock = (fit: string) =>
    vi.spyOn(window, "getComputedStyle").mockReturnValue({ objectFit: fit } as unknown as CSSStyleDeclaration);

afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = "";
});

describe("computePaintedImageRect（object-fit 感知）", () => {
    it("元素盒与图片同比例时等于整盒", () => {
        expect(computePaintedImageRect({ width: 400, height: 200 }, { width: 800, height: 400 }, "contain"))
            .toEqual({ left: 0, top: 0, width: 400, height: 200 });
    });

    it("contain 在纵向留 letterbox（长图被 max-height 截断的典型场景）", () => {
        // 元素盒 400x300，图片 400x600 → contain 后为 200x300，居中，左右各 100。
        expect(computePaintedImageRect({ width: 400, height: 300 }, { width: 400, height: 600 }, "contain"))
            .toEqual({ left: 100, top: 0, width: 200, height: 300 });
    });

    it("contain 在横向留 letterbox", () => {
        // 元素盒 300x400，图片 600x300 → contain 后 300x150，上下各 125。
        expect(computePaintedImageRect({ width: 300, height: 400 }, { width: 600, height: 300 }, "contain"))
            .toEqual({ left: 0, top: 125, width: 300, height: 150 });
    });

    it("cover 取放大后的绘制矩形（允许越界）", () => {
        expect(computePaintedImageRect({ width: 300, height: 300 }, { width: 600, height: 300 }, "cover"))
            .toEqual({ left: -150, top: 0, width: 600, height: 300 });
    });

    it("fill / 未知模式回退整盒；无自然尺寸时回退整盒", () => {
        expect(computePaintedImageRect({ width: 320, height: 180 }, { width: 800, height: 600 }, "fill"))
            .toEqual({ left: 0, top: 0, width: 320, height: 180 });
        expect(computePaintedImageRect({ width: 320, height: 180 }, null, "contain"))
            .toEqual({ left: 0, top: 0, width: 320, height: 180 });
        expect(computePaintedImageRect(null, { width: 1, height: 1 }, "contain"))
            .toEqual({ left: 0, top: 0, width: 0, height: 0 });
    });
});

describe("calculateOcclusionBox", () => {
    function makeCard() {
        const card = document.createElement("div");
        card.className = "lv-card";
        const content = document.createElement("div");
        content.className = "lv-card-content";
        const img = document.createElement("img");
        content.appendChild(img);
        card.appendChild(content);
        document.body.appendChild(card);
        return { card, img };
    }

    it("用实际绘制矩形而不是元素盒（长图 letterbox 不再让遮罩下移/放大）", () => {
        const { card, img } = makeCard();
        vi.spyOn(card, "getBoundingClientRect").mockReturnValue(domRect(0, 0, 500, 400));
        vi.spyOn(img, "getBoundingClientRect").mockReturnValue(domRect(20, 30, 200, 100));
        Object.defineProperty(img, "naturalWidth", { value: 400, configurable: true });
        Object.defineProperty(img, "naturalHeight", { value: 400, configurable: true });
        fitMock("contain");

        // 元素盒 200x100，自然 400x400 → contain 后 100x100，left 50，top 0。
        expect(calculateOcclusionBox(card, true)).toEqual({ l: 70, t: 30, w: 100, h: 100 });
    });

    it("补偿容器自身滚动与边框（遮罩滚动后仍贴合图片）", () => {
        const { card, img } = makeCard();
        vi.spyOn(card, "getBoundingClientRect").mockReturnValue(domRect(0, 0, 500, 400));
        Object.defineProperty(card, "clientLeft", { value: 1, configurable: true });
        Object.defineProperty(card, "clientTop", { value: 1, configurable: true });
        Object.defineProperty(card, "scrollTop", { value: 40, configurable: true });
        Object.defineProperty(card, "scrollLeft", { value: 0, configurable: true });
        vi.spyOn(img, "getBoundingClientRect").mockReturnValue(domRect(20, -10, 200, 100));
        Object.defineProperty(img, "naturalWidth", { value: 0, configurable: true });
        Object.defineProperty(img, "naturalHeight", { value: 0, configurable: true });
        fitMock("contain");

        expect(calculateOcclusionBox(card, true)).toEqual({ l: 19, t: 29, w: 200, h: 100 });
    });

    it("无遮挡数据或找不到图片时返回 null", () => {
        const { card } = makeCard();
        expect(calculateOcclusionBox(card, false)).toBeNull();
        expect(calculateOcclusionBox(null, true)).toBeNull();
    });
});
