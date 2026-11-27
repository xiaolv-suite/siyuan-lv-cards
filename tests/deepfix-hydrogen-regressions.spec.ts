import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";

vi.mock("siyuan", () => ({
    showMessage: vi.fn(),
    openTab: vi.fn(),
    fetchSyncPost: vi.fn(),
    Dialog: class {
        element: HTMLElement;
        destroyCalls = 0;
        private destroying = false;
        private callback?: () => void;

        constructor(options: { title?: string; content: string; destroyCallback?: () => void }) {
            this.element = document.createElement("div");
            this.element.innerHTML = `<div class="b3-dialog__header">${options.title ?? ""}</div>${options.content}`;
            document.body.appendChild(this.element);
            this.callback = options.destroyCallback;
        }

        destroy() {
            this.destroyCalls += 1;
            if (this.destroying) return;
            this.destroying = true;
            this.element.remove();
            this.callback?.();
        }
    },
}));

import { lvSurfaceStack } from "@/libs/lv-notice-kit";
import { confirmDialog, simpleDialog, svelteDialog } from "@/libs/dialog";
import { lvConfirm } from "@/ui/kit/lvConfirm";
import { isBlockElementReadOnly } from "@/core/block-actions";
import { executeBlockAction } from "@/core/block-action-executor";
import { openBlockActionMenu, closeBlockActionMenu, isBlockActionMenuOpen } from "@/ui/block-action-menu";
import { isAnyReviewModalOpen } from "@/core/review-shortcuts";
import { formatRatingDueText } from "@/core/due-format";
import { bindCardsSecretSlots, CARDS_SECRET_SLOTS } from "@/core/secrets";
import { defaultSettings } from "@/core/settings";
import { exportAllBackupBundle } from "@/features/data-export-manager";
import {
    decorateEditorBlock,
    FLOATING_PILL_ID,
    refreshFloatingPill,
    startEditorQaService,
    unmountFloatingPill,
} from "@/core/editor-qa-service";
import QuestionAttrDialog from "@/ui/question-attr-dialog.svelte";
import ReviewToolbar from "@/ui/review/ReviewToolbar.svelte";
import zh from "../public/i18n/zh-CN.json";

describe("Hydrogen-3/4 全生态实机复现缺陷回归套件 (P0 / P1 / P2)", () => {
    beforeEach(() => {
        document.body.innerHTML = "";
        while (lvSurfaceStack.top()) {
            lvSurfaceStack.pop(lvSurfaceStack.top()!.id);
        }
        vi.restoreAllMocks();
    });

    afterEach(() => {
        cleanup();
        closeBlockActionMenu();
        unmountFloatingPill(true);
        while (lvSurfaceStack.top()) {
            lvSurfaceStack.pop(lvSurfaceStack.top()!.id);
        }
    });

    describe("1. [P0] Esc 栈仲裁与未保存确认防绕过", () => {
        it("lvConfirm / confirmDialog 接入 lvSurfaceStack：顶层确认框吃掉 Esc，绝不穿透关闭底层 simpleDialog", async () => {
            let underClosed = false;
            const inner = document.createElement("div");
            const parent = simpleDialog({
                title: "设置",
                ele: inner,
                callback: () => {
                    underClosed = true;
                },
            });

            let resolved: boolean | null = null;
            const confirmPromise = lvConfirm({
                title: "未保存确认",
                content: "确定放弃更改吗？",
            }).then((v) => {
                resolved = v;
                return v;
            });

            expect((window as any).__LV_SURFACE_STACK__.length).toBeGreaterThanOrEqual(2);

            // 按 Esc：必须仅关闭 lvConfirm，底层设置弹窗保持开启
            window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
            await confirmPromise;
            expect(resolved).toBe(false);
            expect(underClosed).toBe(false);

            parent.close();
            expect(underClosed).toBe(true);
        });

        it("simpleDialog onBeforeDismiss 返回 keep 时阻止关窗并保留栈项，确认后方可通过 close() 关闭", () => {
            let dirty = true;
            let promptCount = 0;
            let destroyed = false;
            const inner = document.createElement("div");
            const dlg = simpleDialog({
                title: "设置",
                ele: inner,
                onBeforeDismiss: () => {
                    if (dirty) {
                        promptCount += 1;
                        return "keep";
                    }
                    return true;
                },
                callback: () => {
                    destroyed = true;
                },
            });

            window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
            expect(promptCount).toBe(1);
            expect(destroyed).toBe(false);
            expect(lvSurfaceStack.top()?.type).toBe("dialog");

            // 模拟点击确认放弃修改
            dirty = false;
            dlg.close();
            expect(destroyed).toBe(true);
        });
    });

    describe("2. [P0] Alt+Q 工作台校验/写库失败保留草稿 + Zero-Touch + 胶囊回调保全", () => {
        it("QuestionAttrDialog onSave 返回 false 或抛错时不调用 onClose 保护草稿", async () => {
            const onSave = vi.fn().mockResolvedValueOnce(false).mockRejectedValueOnce(new Error("写库失败"));
            const onClose = vi.fn();
            render(QuestionAttrDialog, {
                blockID: "blk-qa-1",
                initialSubtype: "direct",
                initialAnswer: "",
                isAlreadyCard: true,
                previewText: "正文素材",
                t: zh,
                aiSettings: {},
                onSave,
                onClear: vi.fn(),
                onClose,
            });

            const saveBtn = screen.getByRole("button", { name: /保存闪卡问题/ }) as HTMLButtonElement;
            await fireEvent.click(saveBtn);
            await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
            await waitFor(() => expect(saveBtn.disabled).toBe(false));
            expect(onClose).not.toHaveBeenCalled();

            await fireEvent.click(saveBtn);
            await waitFor(() => expect(onSave).toHaveBeenCalledTimes(2));
            await waitFor(() => expect(saveBtn.disabled).toBe(false));
            expect(onClose).not.toHaveBeenCalled();
        });

        it("QuestionAttrDialog 键盘监听在中文 IME 合成期（isComposing / keyCode 229）不误触关闭或保存", async () => {
            const onSave = vi.fn();
            const onClose = vi.fn();
            const { container } = render(QuestionAttrDialog, {
                blockID: "blk-qa-ime",
                initialSubtype: "recite",
                initialQuestion: "中文提问",
                initialAnswer: "中文答案",
                isAlreadyCard: true,
                previewText: "正文素材",
                t: zh,
                aiSettings: {},
                onSave,
                onClear: vi.fn(),
                onClose,
            });

            const dialog = container.querySelector('[role="dialog"]') as HTMLElement;
            const input = container.querySelector("input, textarea") as HTMLElement;
            expect(dialog).toBeTruthy();
            expect(input).toBeTruthy();

            await fireEvent.keyDown(input, { key: "Escape", isComposing: true });
            await fireEvent.keyDown(input, { key: "Escape", keyCode: 229 });
            await fireEvent.keyDown(input, { key: "Enter", ctrlKey: true, isComposing: true });
            await fireEvent.keyDown(dialog, { key: "Escape", isComposing: true });
            await fireEvent.keyDown(dialog, { key: "Escape", keyCode: 229 });
            await fireEvent.keyDown(dialog, { key: "Enter", ctrlKey: true, keyCode: 229 });
            expect(onClose).not.toHaveBeenCalled();
            expect(onSave).not.toHaveBeenCalled();

            await fireEvent.keyDown(dialog, { key: "Escape" });
            expect(onClose).toHaveBeenCalledOnce();
        });

        it("refreshFloatingPill 仅刷新胶囊视觉，绝不覆写原有 __lvOpenBlockActions 与 __lvEditQuestion 闭包", () => {
            const wysiwyg = document.createElement("div");
            wysiwyg.className = "protyle-wysiwyg";
            const block = document.createElement("div");
            block.setAttribute("data-node-id", "blk-pill-keep");
            block.getBoundingClientRect = () => ({ top: 40, left: 40, right: 400, bottom: 80, width: 360, height: 40, x: 40, y: 40, toJSON: () => ({}) } as DOMRect);
            wysiwyg.appendChild(block);
            document.body.appendChild(wysiwyg);

            const onEdit = vi.fn();
            const onOpenBam = vi.fn();
            decorateEditorBlock(block, onEdit, onOpenBam);

            expect(refreshFloatingPill("blk-pill-keep")).toBe(true);
            const pill = document.getElementById(FLOATING_PILL_ID) as any;
            expect(pill.__lvEditQuestion).toBe(onEdit);
            expect(pill.__lvOpenBlockActions).toBe(onOpenBam);

            pill.click();
            expect(onOpenBam).toHaveBeenCalledWith("blk-pill-keep", pill);
        });

        it("源码静态门禁：editor-qa-init 与 card-detail 严禁直接向 [data-node-id] 裸写/移除 custom- 属性", () => {
            const root = path.resolve(import.meta.dirname, "..");
            const qaInitSrc = fs.readFileSync(path.join(root, "src/bootstrap/editor-qa-init.ts"), "utf8");
            const cardDetailSrc = fs.readFileSync(path.join(root, "src/ui/card-detail.svelte"), "utf8");
            expect(qaInitSrc).not.toMatch(/blockEl\.(?:setAttribute|removeAttribute)\(/);
            expect(cardDetailSrc).not.toMatch(/blockEl\.(?:setAttribute|removeAttribute)\(/);
            expect(cardDetailSrc).not.toContain("decorateEditorBlock(blockEl");
        });
    });

    describe("3. [P0] 复习底栏隔离防穿透 + 切页即时卸载浮动块胶囊", () => {
        it("review.svelte .lv-review 设 isolation: isolate; z-index: 1 且 .lv-review-stage-bottom z-index <= 2", () => {
            const root = path.resolve(import.meta.dirname, "..");
            const reviewSrc = fs.readFileSync(path.join(root, "src/ui/review.svelte"), "utf8");
            expect(reviewSrc).toMatch(/\.lv-review\s*\{[\s\S]*?isolation:\s*isolate;\s*z-index:\s*1;/);
            expect(reviewSrc).toMatch(/\.lv-review-stage-bottom\s*\{[\s\S]*?z-index:\s*2;/);
        });

        it("switch-protyle / destroy-protyle 与焦点切出编辑器时立即卸载浮动胶囊", () => {
            const handlers = new Map<string, Set<() => void>>();
            const eventBus = {
                on: (evt: string, cb: () => void) => {
                    if (!handlers.has(evt)) handlers.set(evt, new Set());
                    handlers.get(evt)!.add(cb);
                },
                off: (evt: string, cb: () => void) => {
                    handlers.get(evt)?.delete(cb);
                },
            };
            const service = startEditorQaService({
                onEditQuestion: vi.fn(),
                onOpenBlockActions: vi.fn(),
                eventBus,
            });

            const wysiwyg = document.createElement("div");
            wysiwyg.className = "protyle-wysiwyg";
            const block = document.createElement("div");
            block.setAttribute("data-node-id", "blk-switch-1");
            block.getBoundingClientRect = () => ({ top: 40, left: 40, right: 400, bottom: 80, width: 360, height: 40, x: 40, y: 40, toJSON: () => ({}) } as DOMRect);
            wysiwyg.appendChild(block);
            document.body.appendChild(wysiwyg);

            block.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
            expect(document.getElementById(FLOATING_PILL_ID)).toBeTruthy();

            // 触发 switch-protyle 切页事件 → 立即卸载胶囊
            handlers.get("switch-protyle")?.forEach((cb) => cb());
            expect(document.getElementById(FLOATING_PILL_ID)).toBeNull();

            // 再次挂载后把焦点切入统计页按钮 → 立即卸载胶囊
            block.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
            expect(document.getElementById(FLOATING_PILL_ID)).toBeTruthy();
            const hubBtn = document.createElement("button");
            document.body.appendChild(hubBtn);
            hubBtn.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
            expect(document.getElementById(FLOATING_PILL_ID)).toBeNull();

            service.dispose();
        });
    });

    describe("4 & 5. [P1] 统计报告真实到期数 + 复习台 Cram 守卫/工具栏入栈/暗黑悬停对比度", () => {
        it("isAnyReviewModalOpen 纳入 showCramModal 且 ReviewToolbar 更多菜单接入 lvSurfaceStack", async () => {
            expect(isAnyReviewModalOpen({
                showPauseModal: false,
                showSessionOptionsModal: false,
                showMemoEditor: false,
                showRetireModal: false,
                showCramModal: true,
            })).toBe(true);

            const { getByLabelText, queryByRole } = render(ReviewToolbar, {
                t: zh,
                onAdjustFontScale: vi.fn(),
                onToggleStar: vi.fn(),
                onToggleMarkIssue: vi.fn(),
                onPause: vi.fn(),
                onUndo: vi.fn(),
                onSkip: vi.fn(),
                onToggleContext: vi.fn(),
                onTogglePrefs: vi.fn(),
                onTogglePeek: vi.fn(),
                onOpenInEditor: vi.fn(),
                onRefreshCard: vi.fn(),
                onOpenMemoEditor: vi.fn(),
                onOpenRetireModal: vi.fn(),
                onOpenHelp: vi.fn(),
            });

            const moreBtn = getByLabelText(zh.review?.tbMoreDesc ?? "更多动作");
            await fireEvent.click(moreBtn);
            expect(document.querySelector(".lv-toolbar-more-menu")).toBeTruthy();
            expect(lvSurfaceStack.top()?.id).toBe("lv-review-toolbar-more");

            window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
            await waitFor(() => expect(lvSurfaceStack.top()?.id).not.toBe("lv-review-toolbar-more"));
        });

        it("stats-page 不再硬编码 dueCount: 0，dashboard 统计入口悬停使用 var(--lv-color-on-brand)", () => {
            const root = path.resolve(import.meta.dirname, "..");
            const statsSrc = fs.readFileSync(path.join(root, "src/ui/stats-page.svelte"), "utf8");
            const dashSrc = fs.readFileSync(path.join(root, "src/ui/dashboard.svelte"), "utf8");
            const reviewSrc = fs.readFileSync(path.join(root, "src/ui/review.svelte"), "utf8");
            expect(statsSrc).not.toMatch(/dueCount:\s*0,\s*newCount:\s*0,\s*oldCount:\s*0/);
            expect(dashSrc).toMatch(/\.lv-btn-stats-entry[\s\S]*?&:hover[\s\S]*?color:\s*var\(--lv-color-on-brand\)/);
            // review.svelte 透视 H 位于 modalAct 守卫之后
            const modalIdx = reviewSrc.indexOf("const modalAct = resolveModalKeydownAction");
            const peekIdx = reviewSrc.indexOf("isPeekingAnswer = true", modalIdx);
            expect(modalIdx).toBeGreaterThan(-1);
            expect(peekIdx).toBeGreaterThan(modalIdx);
        });
    });

    describe("6. [P0] 全量备份导出密钥脱敏 + 密钥绑定写后回读核验", () => {
        it("exportAllBackupBundle 强制剥离 settings.json 明文密钥并保留 *Configured", () => {
            let capturedJson = "";
            const origCreate = document.createElement.bind(document);
            const createUrlSpy = vi.spyOn(URL, "createObjectURL").mockImplementation((blob: any) => {
                return "blob:mock";
            });
            vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
            const origBlob = globalThis.Blob;
            vi.stubGlobal("Blob", class MockBlob {
                constructor(parts: any[]) {
                    capturedJson = String(parts[0] ?? "");
                }
            } as any);
            const anchor = origCreate("a");
            anchor.click = vi.fn();
            vi.spyOn(document, "createElement").mockImplementation((tag: string) =>
                tag === "a" ? anchor : origCreate(tag),
            );

            try {
                exportAllBackupBundle({
                    "settings.json": {
                        ...defaultSettings(),
                        aiKey: "sk-leak-primary",
                        aiFallbackKey: "sk-leak-fallback",
                        ankiClientKey: "anki-leak-secret",
                    },
                    "revlog.json": { version: 1, entries: [], days: {} },
                }, "2026-11-27");

                expect(capturedJson).not.toContain("sk-leak-primary");
                expect(capturedJson).not.toContain("sk-leak-fallback");
                expect(capturedJson).not.toContain("anki-leak-secret");
                const parsed = JSON.parse(capturedJson);
                expect(parsed.files["settings.json"].aiKey).toBe("");
                expect(parsed.files["settings.json"].aiKeyConfigured).toBe(true);
                expect(parsed.files["settings.json"].aiFallbackKeyConfigured).toBe(true);
                expect(parsed.files["settings.json"].ankiClientKeyConfigured).toBe(true);
            } finally {
                vi.stubGlobal("Blob", origBlob);
                createUrlSpy.mockRestore();
            }
        });

        it("bindCardsSecretSlots 写后回读核验不一致时拒绝返回 ok", async () => {
            const host: any = { siyuan: { config: { secrets: { items: [] } } } };
            const fetchFn = vi.fn().mockResolvedValue({
                ok: true,
                status: 200,
                clone() { return this; },
                json: async () => ({
                    code: 0,
                    data: { items: [] }, // 模拟服务端未实际落库
                }),
            });

            const res = await bindCardsSecretSlots({
                updates: { [CARDS_SECRET_SLOTS.aiKey]: "sk-must-verify" },
                host,
                fetchFn: fetchFn as any,
                plugin: { getSecret: () => "" },
            });
            expect(res.ok).toBe(false);
            expect(res.reason).toBe("secret_readback_mismatch");
        });
    });

    describe("7. [P1] .lv-bam 入栈仲裁 + 只读 data-readonly + readOnlySafe 驼峰拦截", () => {
        it(".lv-bam 接入 lvSurfaceStack：后台存在通知卡时按 Esc 优先关闭 .lv-bam", () => {
            const bgDismiss = vi.fn(() => true);
            const popBg = lvSurfaceStack.push({ id: "bg-notice-card", type: "card", dismiss: bgDismiss });

            const anchor = document.createElement("button");
            anchor.getBoundingClientRect = () => ({ top: 100, bottom: 120, left: 100, right: 160, width: 60, height: 20, x: 100, y: 100, toJSON: () => ({}) } as DOMRect);
            document.body.appendChild(anchor);

            openBlockActionMenu({
                snapshot: { blockID: "blk-bam-esc", blockKind: "paragraph", hasText: true },
                presence: {},
                onAction: vi.fn(),
                anchor,
            });
            expect(isBlockActionMenuOpen()).toBe(true);

            window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
            expect(isBlockActionMenuOpen()).toBe(false);
            expect(bgDismiss).not.toHaveBeenCalled();

            popBg();
        });

        it("isBlockElementReadOnly 识别 data-readonly 且 executeBlockAction 拦截 readOnlySafe === false", async () => {
            const wysiwyg = document.createElement("div");
            wysiwyg.className = "protyle-wysiwyg";
            wysiwyg.setAttribute("data-readonly", "true");
            const block = document.createElement("div");
            block.setAttribute("data-node-id", "blk-ro-1");
            wysiwyg.appendChild(block);
            document.body.appendChild(wysiwyg);

            expect(isBlockElementReadOnly(block)).toBe(true);

            const handler = vi.fn();
            await executeBlockAction(
                {
                    id: "custom-ext-write",
                    group: "native",
                    labelKey: "custom",
                    fallbackLabel: "外部写操作",
                    glyph: "✏️",
                    readOnlySafe: false,
                    handler,
                } as any,
                "blk-ro-1",
                {
                    i18n: zh,
                    openCardQuestionDialog: vi.fn(),
                    makeClozeCard: vi.fn(),
                    openOcclusionFlow: vi.fn(),
                    openDeckPicker: vi.fn(),
                    copyBlockCardToClipboard: vi.fn(),
                    openQuickCardFromSelection: vi.fn(),
                    showNotice: vi.fn(),
                },
                undefined,
                { blockID: "blk-ro-1", isReadOnly: true },
                { anchor: block },
            );
            expect(handler).not.toHaveBeenCalled();
        });
    });

    describe("8. [P2] 到期去零、QADialog 取消重入与生态挂载静态校验", () => {
        it("formatRatingDueText 同时去除月和日的前导零", () => {
            expect(formatRatingDueText("2026-05-01 09:00:15")).toBe("5-1 09:00");
            expect(formatRatingDueText("2026-11-08 21:05:00")).toBe("11-8 21:05");
        });

        it("marketplace-studio / ai-wizard / ecosystem-setup / index.scss 符合 P2 静态约束", () => {
            const root = path.resolve(import.meta.dirname, "..");
            const marketSrc = fs.readFileSync(path.join(root, "src/ui/marketplace-studio.svelte"), "utf8");
            const wizardSrc = fs.readFileSync(path.join(root, "src/ui/ai-wizard.svelte"), "utf8");
            const ecoSrc = fs.readFileSync(path.join(root, "src/bootstrap/ecosystem-setup.ts"), "utf8");
            const scssSrc = fs.readFileSync(path.join(root, "src/index.scss"), "utf8");

            expect(marketSrc).toContain("onMount(() => {");
            expect(marketSrc).toContain("e.preventDefault(); previewFlipped[flipKey]");
            expect(wizardSrc).toContain("mountLvAiThinkingCard(thinkingMountEl");
            expect(ecoSrc).toContain("lvLaunchpad.registerHostApi");
            expect(scssSrc).toMatch(/\.lv-card-badge-pill__quick-slot\s*\{\s*gap:\s*8px;/);
            expect(scssSrc).toMatch(/\.lv-card-badge-pill__quick-btn[\s\S]*?inset:\s*-8px\s+-3px;/);
        });
    });
});
