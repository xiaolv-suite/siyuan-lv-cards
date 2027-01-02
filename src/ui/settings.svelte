<script lang="ts">
  import { isImeComposing } from "@/libs/core/lv-ime";
  import { safeCopyText } from "@/libs/core/lv-window-bus";
    import { sanitizeLvUserError } from "@/libs/lv-notice-kit";
    import { onDestroy, onMount } from "svelte";
    import { showMessage, lvEcosystem, lvBlockAssistant, lvSnapshotVault } from "@/libs/notice";
    import { describeCardsAiRoute, isLocalAiEndpoint, resolveCardsAiEligibility } from "@/core/ai-route";
    import { hasSiyuanAiApiKey } from "@/core/settings";
    import { createLvAiProgressTracker, safeNodeContains, type LvAiProgressTracker } from "@/libs/lv-notice-kit";
    import { MODULE_DEFS } from "@/core/modules";
    import { scopeCustomCardCss } from "@/core/card-face";
    import { PERSONA_PRESETS, type PersonaPreset } from "@/core/personas";
    import { confirmDialog, confirmDialogBool } from "@/libs/dialog";
    import { trapFocus, restoreFocusAfterClose, type FocusTrap } from "@/libs/focus-trap";
    import { defaultSettings, normalizeReviewEngine, type LvCardsSettings } from "@/core/settings";
    import LvSection from "./kit/LvSection.svelte";
    import LvRow from "./kit/LvRow.svelte";
    import LvChip from "./kit/LvChip.svelte";
    import LvSegmented from "./kit/LvSegmented.svelte";
    import LvSlider from "./kit/LvSlider.svelte";
    import LvSwitch from "./kit/LvSwitch.svelte";
    import LvSelect from "./kit/LvSelect.svelte";
    import LvInput from "./kit/LvInput.svelte";
    import LvIcon from "./kit/LvIcon.svelte";
    // WO-06：模板下拉只渲染「可生成制卡」集合（WO-03 注册表契约），不再全量铺 18 个模板
    import { PROMPT_TEMPLATES, cardsGenerateTemplates, incompatibleCardsTemplateIDs } from "@/core/prompt-templates";
    // WO-06：3.9 加密本准入——落点/导入目标笔记本一律跳过加密本（跨接口读写语义不稳定）
    import { isEncryptedNotebookBlocked, type NotebookAccessLike } from "@/core/encrypted-notebook";
    import { checkAiEgressAllowed } from "@/core/ai/governance/egress-guard";
    // BU-18 模型能力注册表：快选列表 + 登记状态提示 + 端点预设
    import { lookupModel, selectableModelOptions, formatModelContext, ENDPOINT_PRESETS } from "@/core/ai-model-registry";
    // Anki M3：本地 .apkg 导入（docs/39 §3）——宿主适配 + 解析/预览/编排
    import { detectSqlite, openSqliteFile } from "@/api/anki-host";
    import { getNotebooks, createNotebook, createDocWithMd, sqlQuery, setBlockAttrs } from "@/api/siyuan";
    import { getRiffCards } from "@/api/riff";
    import { createReviewSetOrRiffDeck, listDecksDualTrack, queryCardsDualTrack } from "@/api/v2-adapter";
    import type { FlashcardV2State } from "@/api/v2-contract";
    import * as dueSharedApi from "@/api/due-shared";
    import { addRiffCards, formatRiffCardEntryError } from "@/api/due-shared";
    import { parseAnkiPackageAsync } from "@/core/anki-package";
    import { buildImportPreview } from "@/core/anki-preview";
    import { composeImportMarkdown, pairImportedBlocks, partitionNew, normalizeLedger, mergeLedger } from "@/core/anki-import";
    import { validateFlashcardMarkdown } from "@/core/flashcard-quality";
    import { validateCardEntry } from "@/core/card-entry-gate";
    import { parseLvCardsPackage, previewLvCardsImport, normalizeImportedLvCard, sanitizeLvCardsDocTitle, planLvCardImportBatches, type LvPackageCard } from "@/core/lvcards-package";
    import { LvCardsImportError, collapseLvCardsBySource, pairLvCardsRowsByCardMeta, readLvCardsDeckIDs, readLvCardsExisting, sqlString, applyPackageCardMetadata } from "@/core/lvcards-import";
    import { inspectLvCardsImportDiff, buildImportExecutionPlan, type ImportResolveAction } from "@/core/lvcards-diff-inspector";
    // Obsidian SR 导入（v0.202.0）：块级解析 → 计划（去重/剥 tag）→ 一卡一段落落库 → 按序对位
    import { planObsidianImport, composeObsidianImportMarkdown, deckNameFor, groupByDeckHint, partitionByLedger, normalizeObLedger, mergeObLedger, type ObLedgerEntry } from "@/core/obsidian-import";
    import { getBridgeSafely, type CheckinBridgeApi, type CheckinItem } from "@/libs/ecosystem-bridge-kit";
    import { localDate } from "@/core/revlog";
    import { aiChat, isAICanceled } from "@/api/ai";

    export interface SettingsCtx {
        i18n: any;
        settings: LvCardsSettings;
        save: (s: LvCardsSettings) => void | Promise<void>;
        close: () => void;
        registerBeforeClose?: (fn: (() => boolean | "keep") | null) => void;
        exportRevlog: () => void;
        clearRevlog: () => void;
        /** WO-11：复习引擎切换的即时落盘钩子（不牵动其它未保存改动；旧宿主不传则保存时落盘） */
        onReviewEngineChange?: (mode: "plugin" | "native") => void;
        /** 备份与恢复中心（可选——旧宿主不传则不显示） */
        backup?: {
            export: () => void;
            restore: (text: string) => Promise<void>;
        };
        /** BU-24/25：AI 用量账本（可选——旧宿主不传则不显示相关行） */
        costLedger?: {
            export: () => void;
            clear: () => void;
            monthUsed: () => number;
        };
        /** Anki M3：guid 导入台账（幂等重导）；可选——旧宿主不传则不持久化 */
        ankiLedger?: {
            load: () => Promise<unknown>;
            save: (entries: unknown) => Promise<void>;
        };
        /** Obsidian SR 导入弱台账（指纹幂等重导）；可选——旧宿主不传则不持久化 */
        obLedger?: {
            load: () => Promise<unknown>;
            save: (entries: unknown) => Promise<void>;
        };
        /** 来源健康基线：导入成功后登记来源指纹。 */
        rememberSourceFingerprint?: (blockID: string, rootID?: string, markdown?: string) => Promise<void>;
        /** BU-31：紧急停用/撤销同意（可选——旧宿主不传则不显示该行） */
        killswitch?: {
            snapshot: () => any;
            stopCurrent: () => any | Promise<any>;
            resumeAll: () => any | Promise<any>;
            revoke: () => any | Promise<any>;
            grant: () => any | Promise<any>;
        };
        /** 安全密钥槽读取（避免明文写入 DOM / settings.json） */
        resolveSecret?: (field: "aiKey" | "aiFallbackKey" | "ankiClientKey") => string;
        /**
         * topic#108：密钥存在性派生（槽位/明文优先，flag 仅在密钥表不可读时兜底）。
         * 宿主不传时退回旧的 flag||明文 口径，保证旧调用方行为不变。
         */
        resolveSecretPresence?: (field: "aiKey" | "aiFallbackKey" | "ankiClientKey") => {
            hasKey: boolean;
            slotKnown: boolean;
            via: "slot" | "plaintext" | "flag" | "none";
        };
        redetectV2: () => Promise<string>;
        getV2Status: () => string;
        getSuspendedCount: () => number;
        restoreAllSuspended: () => void | Promise<void>;
        testAnkiClient: (url?: string, key?: string) => Promise<string>;
        storageStats: () => { file: string; size: string; lastWrite: number }[];
        exportSettings: () => void;
        /** 笔记本清单（605 落盘笔记本选择） */
        getNotebooks: () => Promise<{ id: string; name: string }[]>;
        exportRevlogCsv: () => void;
        openDynamicBoardDoc?: () => void | Promise<void>;
        openOnboarding?: () => void;
        presentationPrivacy?: { isEnabled: () => boolean; toggle: () => void };
        importRevlogCsv: (fileText: string) => Promise<{ added: number; skipped: number }>;
        importRevlogMerge: (fileText: string, onFork?: "skip" | "preferImport") => Promise<{ added: number; skipped: number; forks: number }>;
    }

    let { ctx, initialSection }: { ctx: SettingsCtx; initialSection?: "imports" } = $props();

    function resolveSettingsV2State(): FlashcardV2State | null {
        const raw = ctx.getV2Status?.();
        if (raw === "Active" || raw === "Preparing" || raw === "LegacyDiverged") {
            return raw;
        }
        if (Object.prototype.hasOwnProperty.call(dueSharedApi, "resolveDueV2State")) {
            return (dueSharedApi as any).resolveDueV2State();
        }
        return ((globalThis as any).__lvCardsPlugin?.flashcardV2?.state ?? null) as FlashcardV2State | null;
    }

    async function enrollImportedBlocks(v2State: FlashcardV2State | null, deckID: string, blockIDs: string[]) {
        const enrollFn = Object.prototype.hasOwnProperty.call(dueSharedApi, "enrollCardsDualTrack")
            ? (dueSharedApi as any).enrollCardsDualTrack
            : undefined;
        if (typeof enrollFn === "function" && (v2State === "Active" || v2State === "Preparing" || v2State === "LegacyDiverged")) {
            return enrollFn({ v2State, deckID, blockIDs, legacyAddFn: addRiffCards });
        }
        return addRiffCards(deckID, blockIDs);
    }

    async function resolveImportNotebookAndPath(
        preferredNames: readonly string[],
        fallbackNbName: string,
        subCategory: string,
        docTitle: string,
        options: { excludeEncrypted?: boolean } = {},
    ): Promise<{ nbId: string; hpath: string }> {
        const boxes = await getNotebooks();
        // WO-06：加密本既不能命中既有导入本，也不能被当成大本营；跳过它才会走「新建普通导入本」。
        const eligible = options.excludeEncrypted
            ? boxes.filter((b) => !isEncryptedNotebookBlocked(b as NotebookAccessLike))
            : boxes;
        for (const name of preferredNames) {
            const matched = eligible.find((b) => b.name === name);
            if (matched?.id) {
                return { nbId: matched.id, hpath: `外部导入/${subCategory}/${docTitle}` };
            }
        }
        const hubNb = eligible.find((b) => /^(🐴\s*)?小驴(生态|空间|笔记本)/.test(b.name?.trim() || ""));
        if (hubNb?.id) {
            return { nbId: hubNb.id, hpath: `/05-小驴闪卡/外部导入/${subCategory}/${docTitle}` };
        }
        const createdId = (await createNotebook(fallbackNbName)) ?? "";
        return { nbId: createdId, hpath: `外部导入/${subCategory}/${docTitle}` };
    }

    let inputFocused = $state(false);
    function isSettingsMobileViewport(): boolean {
        try {
            if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
            return Boolean(window.matchMedia("(pointer: coarse)").matches || window.matchMedia("(max-width: 680px)").matches);
        } catch { return false; }
    }
    function syncSettingsInputFocus(e: FocusEvent) {
        const root = e.currentTarget as HTMLElement | null;
        if (e.type === "focusin") {
            const target = e.target as HTMLElement | null;
            if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
                inputFocused = true;
            }
            return;
        }
        const next = e.relatedTarget as HTMLElement | null;
        if (next && safeNodeContains(root, next) && (next instanceof HTMLInputElement || next instanceof HTMLTextAreaElement)) {
            inputFocused = true;
            return;
        }
        const active = typeof document !== "undefined" ? document.activeElement : null;
        inputFocused = Boolean(
            active
            && safeNodeContains(root, active)
            && (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement),
        );
    }
    const t = $derived(ctx.i18n);
    let searchInput: HTMLInputElement;
    let personaFile = $state<HTMLInputElement>();
    let ankiFile = $state<HTMLInputElement>();
    let lvcardsFile = $state<HTMLInputElement>();
    let obFile = $state<HTMLInputElement>();
    let mergeFile = $state<HTMLInputElement>();
    let csvFile = $state<HTMLInputElement>();
    let backupFile = $state<HTMLInputElement>();

    // BU-31：紧急停用/撤销同意（设置页本地镜像，操作后回读快照）
    // svelte-ignore state_referenced_locally -- 初值快照刻意的：操作经 applyKill 回读替换
    let ks = $state<any>(ctx.killswitch?.snapshot?.() ?? null);
    let ksBusy = $state(false);
    // svelte-ignore state_referenced_locally -- 初值读取一次，点击同步切换
    let privacyEnabled = $state(ctx.presentationPrivacy?.isEnabled?.() ?? false);
    async function applyKill(action: "stopCurrent" | "resumeAll" | "revoke" | "grant") {
        if (!ctx.killswitch || ksBusy) return;
        ksBusy = true;
        try {
            ks = await ctx.killswitch[action]();
            showMessage(t.settings.aiKillApplied, 2000, "info");
        } catch (e: any) {
            showMessage(e?.message || t.storageWriteFail || t.settings.actionFailed, 3500, "error");
        } finally {
            ksBusy = false;
        }
    }
    const providerDisabled = $derived(ks?.disabledTargets?.some((x: string) => x.startsWith("provider:")) ?? false);
    function lastEventText(): string {
        const ev = ks?.events?.[ks.events.length - 1];
        if (!ev) return t.settings.aiKillNone;
        return `${ev.kind} · ${new Date(ev.at).toLocaleString()}`;
    }

    // 初值语义：draft 是打开设置时的快照，保存前不随源变化；密钥仅展示状态标记，不将明文写入 DOM value
    // topic#108：*Configured 只作为「密钥表读不到」时的兜底，真实状态以槽位/明文为准，
    // 避免「槽位已空 + 旧 flag true」继续显示「已绑定安全槽位」。
    // svelte-ignore state_referenced_locally
    const initialSecretConfigured = (
        field: "aiKey" | "aiFallbackKey" | "ankiClientKey",
        configuredField: "aiKeyConfigured" | "aiFallbackKeyConfigured" | "ankiClientKeyConfigured",
    ): boolean => {
        const presence = ctx.resolveSecretPresence?.(field);
        if (presence) return presence.hasKey;
        return Boolean(ctx.settings[configuredField] || ctx.settings[field] || ctx.resolveSecret?.(field));
    };
    // svelte-ignore state_referenced_locally
    const initialDraftSnapshot: LvCardsSettings = {
        ...JSON.parse(JSON.stringify(ctx.settings)),
        aiKey: "",
        aiFallbackKey: "",
        ankiClientKey: "",
        aiKeyConfigured: initialSecretConfigured("aiKey", "aiKeyConfigured"),
        aiFallbackKeyConfigured: initialSecretConfigured("aiFallbackKey", "aiFallbackKeyConfigured"),
        ankiClientKeyConfigured: initialSecretConfigured("ankiClientKey", "ankiClientKeyConfigured"),
    };
    let draft: LvCardsSettings = $state(JSON.parse(JSON.stringify(initialDraftSnapshot)));
    let clearSecrets = $state<{ aiKey?: boolean; aiFallbackKey?: boolean; ankiClientKey?: boolean }>({});
    /**
     * WO-06：清空密钥 = 让宿主删除 setSecrets 槽位（__clearSecrets → bindCardsSecretSlots 删项），
     * 绝不把空串当密钥写入；清空后用户重新输入则撤销标记，避免新密钥被清空标记吞掉。
     */
    function markSecretCleared(field: "aiKey" | "aiFallbackKey" | "ankiClientKey") {
        if (field === "aiKey") {
            draft.aiKey = "";
            draft.aiKeyConfigured = false;
        } else if (field === "aiFallbackKey") {
            draft.aiFallbackKey = "";
            draft.aiFallbackKeyConfigured = false;
        } else {
            draft.ankiClientKey = "";
            draft.ankiClientKeyConfigured = false;
        }
        clearSecrets = { ...clearSecrets, [field]: true };
    }
    function markSecretTyped(field: "aiKey" | "aiFallbackKey" | "ankiClientKey", value: string) {
        if (!value.trim() || !clearSecrets[field]) return;
        clearSecrets = { ...clearSecrets, [field]: false };
    }
    /** 外观预览里的自定义卡面 CSS：真实 <style>.textContent 注入，不拼 {@html}（避免 `</sty<style>le>` 闭合）。 */
    let settingsPreviewEl = $state<HTMLDivElement | null>(null);
    $effect(() => {
        const host = settingsPreviewEl;
        const scoped = scopeCustomCardCss(draft.customCardCss, ".lv-settings-card-preview");
        if (!host) return;
        let styleEl = host.querySelector<HTMLStyleElement>("style[data-lv-settings-preview-css]");
        if (!scoped) {
            styleEl?.remove();
            return;
        }
        if (!styleEl) {
            styleEl = document.createElement("style");
            styleEl.setAttribute("data-lv-settings-preview-css", "true");
            host.prepend(styleEl);
        }
        styleEl.textContent = scoped;
    });

    /** T-P1-05（BX-4）：关键外观/复习设置的即时轻量预览——评分键位随 ratingStyle/ratingKeyScheme 实时变化。 */
    function previewRatingKeys(style: unknown, scheme: unknown): string[] {
        const three = String(style ?? "four") === "three";
        const nums = three ? ["1", "2", "3"] : ["1", "2", "3", "4"];
        const jkl = three ? ["J", "K", "L"] : ["J", "K", "L", ";"];
        if (scheme === "number") return nums;
        if (scheme === "jkl") return jkl;
        return nums.map((n, i) => `${n}/${jkl[i]}`);
    }
    const answerPreviewKeys = $derived(previewRatingKeys(draft.ratingStyle, draft.ratingKeyScheme));
    const appearancePreviewWidth = $derived(Math.min(340, Math.max(220, Math.round((Number(draft.cardMaxWidth) || 880) / 3))));

    /**
     * WO-06：AI 制卡提示词模板下拉只列「可生成制卡」集合（WO-03 cardsGenerateTemplates 唯一事实源）。
     * 注册表其余模板属分析/路由/教练任务，暂无执行器与解析器，选中必然返回 0 张卡；
     * 历史配置若仍指向这些模板，下拉不展示但明确提示「当前值不适用」，不静默丢值。
     */
    const cardsPromptTemplates = cardsGenerateTemplates();
    const incompatiblePromptTemplateCount = incompatibleCardsTemplateIDs().length;
    const promptTemplateState = $derived.by(() => {
        const value = String(draft.aiPromptTemplate ?? "").trim();
        if (!value) return { kind: "empty" as const, id: "", name: "" };
        const usable = cardsPromptTemplates.find(tpl => tpl.systemPrompt.trim() === value);
        if (usable) {
            return { kind: "usable" as const, id: usable.id, name: String((t as any)[usable.nameKey] ?? usable.nameKey) };
        }
        const legacy = PROMPT_TEMPLATES.find(tpl => tpl.systemPrompt.trim() === value);
        return {
            kind: "incompatible" as const,
            id: "",
            name: legacy ? String((t as any)[legacy.nameKey] ?? legacy.nameKey) : "",
        };
    });

    // Anki M3：本地 .apkg 导入（docs/39 §3）——解析/预览/建文档/配对/制卡/台账，幂等重导
    let ankiBusy = $state(false);
    let ankiTestBusy = $state(false);
    let revlogImportBusy = $state(false);
    let revlogImportStatus = $state("");
    let restoreSuspendedBusy = $state(false);
    let restoreSuspendedError = $state("");
    const ankiHost = detectSqlite();
    let ankiStatus = $state<{ kind: "info" | "warn" | "error"; text: string } | null>(null);
    // Anki M3：损失明细（导入完成时可一键复制）
    let ankiLosses = $state<string[]>([]);
    let checkinItems = $state<CheckinItem[]>([]);
    let checkinInstalled = $state(false);
    function escapeDialogHtml(value: string): string {
        return value.replace(/[&<>"']/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);
    }
    /** Obsidian SR 导入（W2）：台账幂等分区 → 确认 → 建文档（一卡一段落）→ 按序对位 → deckHint 分卡组入组。
     * 数量不符即中止（防错位）；双向卡按正向导入（诚实计数）。 */
    let obBusy = $state(false);
    let obStatus = $state<{ kind: "info" | "warn"; text: string } | null>(null);
    async function importObsidian(e: Event) {
        const input = e.target as HTMLInputElement;
        const file = input.files?.[0];
        input.value = "";
        if (!file || obBusy) { return; }
        obBusy = true;
        obStatus = null;
        try {
            const plan = planObsidianImport(await file.text());
            if (plan.cards.length === 0) {
                obStatus = { kind: "info", text: t.settings.obImportNone };
                return;
            }
            const rawLedger = ctx.obLedger ? await ctx.obLedger.load() : [];
            const ledger = normalizeObLedger(rawLedger);
            const { fresh, already } = partitionByLedger(plan.cards, ledger);
            if (fresh.length === 0) {
                obStatus = { kind: "info", text: (t.settings.obImportDone || "已导入 ${ok} 张（文件内去重 ${dup}）").replace("${ok}", "0").replace("${dup}", String(plan.duplicates)).replace("${skip}", String(already.length)) };
                return;
            }
            const base = file.name.replace(/\.(md|markdown)$/i, "");
            const summary = (t.settings.obImportConfirm || "")
                .replace("${n}", String(plan.cards.length))
                .replace("${qa}", String(fresh.filter(c => c.kind === "qa").length))
                .replace("${cloze}", String(fresh.filter(c => c.kind === "cloze").length))
                .replace("${rev}", String(plan.reversed))
                .replace("${dup}", String(plan.duplicates + already.length))
                .replace("${skip}", String(already.length))
                .replace("${deck}", deckNameFor(base, ""));
            const okGo = await confirmDialogBool({
                title: t.settings.obImportLabel,
                content: `<div class="b3-typography">${escapeDialogHtml(summary)}</div>`,
            });
            if (!okGo) { return; }
            // 落点笔记本：优先兼容既有旧本，否则入驻统一大本营 /05-小驴闪卡/外部导入/Obsidian 或新建中文导入本
            const preferredObNb = t.settings.obImportNbName && t.settings.obImportNbName !== "Obsidian SR Import"
                ? [t.settings.obImportNbName, "Obsidian 导入", "Obsidian SR Import"]
                : ["Obsidian 导入", "Obsidian SR Import"];
            const { nbId, hpath: obHPath } = await resolveImportNotebookAndPath(
                preferredObNb,
                t.settings.obImportNbName && t.settings.obImportNbName !== "Obsidian SR Import" ? t.settings.obImportNbName : "Obsidian 导入",
                "Obsidian",
                `${base} ${localDate(Date.now())}`,
            );
            const docID = await createDocWithMd(nbId, obHPath, composeObsidianImportMarkdown(fresh));
            if (!docID) { throw new Error("createDocWithMd 返回空"); }
            // 一卡一段落对位：真实内核下 createDocWithMd 后 SQLite 索引存在异步延迟，若首查未齐则短退避重试
            const obStmt = `SELECT id, markdown FROM blocks WHERE root_id=${sqlString(docID)} AND type IN ('p','h','u','o') ORDER BY sort LIMIT ${Math.max(200, fresh.length * 2)}`;
            let blockRows = (await sqlQuery(obStmt)) ?? [];
            if (blockRows.length < fresh.length && Boolean((globalThis as any).window?.siyuan?.ws)) {
                for (let retry = 0; retry < 5 && blockRows.length < fresh.length; retry++) {
                    await new Promise(r => setTimeout(r, 250));
                    blockRows = (await sqlQuery(obStmt)) ?? [];
                }
            }
            if (blockRows.length !== fresh.length) {
                throw new Error((t.settings.obImportMismatch || "落块数 ${a} 与卡数 ${b} 不一致，已中止")
                    .replace("${a}", String(blockRows.length)).replace("${b}", String(fresh.length)));
            }
            const invalidMarkdown = blockRows.find(row => validateFlashcardMarkdown(String(row.markdown ?? "")) !== null);
            if (invalidMarkdown) throw new Error(t.settings.obImportInvalidCard ?? "导入内容未生成有效答案标记，已停止入组");
            const blockIDs = blockRows.map((r) => String(r.id));
            // deckHint 分卡组：同名牌组复用，缺失创建；blockID 按全局序归组
            const obV2State = resolveSettingsV2State();
            const existingDecks = await listDecksDualTrack(obV2State);
            const deckIdByName = new Map<string, string>();
            for (const d of existingDecks) {
                deckIdByName.set(d.name, d.id);
            }
            const now = Date.now();
            let ledgerState = normalizeObLedger(rawLedger);
            let added = 0;
            for (const group of groupByDeckHint(fresh)) {
                const name = deckNameFor(base, group.hint);
                let deckID = deckIdByName.get(name) ?? "";
                if (!deckID) {
                    const deck = await createReviewSetOrRiffDeck(obV2State, name) as any;
                    deckID = deck?.id ?? deck?.deck?.id ?? "";
                    deckIdByName.set(name, deckID);
                }
                // blockIDs follow fresh's document order. Use each card's original
                // index so interleaved hints (A, B, A) keep their correct blocks.
                const groupBlocks = group.indices.map(index => blockIDs[index] ?? "");
                if (groupBlocks.length !== group.cards.length || groupBlocks.some(id => !id)) {
                    throw new Error(t.settings.obImportMismatch ?? "落块数与卡数不一致，已中止");
                }
                await enrollImportedBlocks(obV2State, deckID, groupBlocks);
                await Promise.all(groupBlocks.map(id => ctx.rememberSourceFingerprint?.(id, docID)));
                added += groupBlocks.length;
                const groupLedgerAdditions: ObLedgerEntry[] = group.cards.map((c, i) => ({
                    fingerprint: c.fingerprint,
                    deckID,
                    blockID: groupBlocks[i]!,
                    importedAt: now,
                }));
                // Persist after every successful group. If a later group fails,
                // completed groups remain in the ledger and reruns stay idempotent.
                if (ctx.obLedger) {
                    ledgerState = mergeObLedger(ledgerState, groupLedgerAdditions);
                    await ctx.obLedger.save(ledgerState);
                }
            }
            obStatus = { kind: "info", text: (t.settings.obImportDone || "已导入 ${ok} 张（文件内去重 ${dup}）").replace("${ok}", String(added)).replace("${dup}", String(plan.duplicates)).replace("${skip}", String(already.length)) };
        } catch (e: any) {
            const detail = formatRiffCardEntryError(e, t, sanitizeLvUserError(e));
            obStatus = { kind: "warn", text: (t.settings.obImportFail || "导入失败：${m}").replace("${m}", detail) };
        } finally {
            obBusy = false;
        }
    }

    let lvcardsBusy = $state(false);
    let lvcardsStatus = $state<{ kind: "info" | "warn"; text: string; cleanup?: { docIDs: string[]; busy: boolean } } | null>(null);
    async function cleanupCreatedLvDocs() {
        const cleanup = lvcardsStatus?.cleanup;
        if (!cleanup || cleanup.busy || cleanup.docIDs.length === 0) return;
        const docIDs = [...cleanup.docIDs];
        lvcardsStatus = { ...lvcardsStatus!, cleanup: { docIDs, busy: true } };
        let deleted = 0;
        const failed: string[] = [];
        try {
            const mod = await import("@/api/siyuan");
            const del = (mod as { deleteBlock?: (id: string) => Promise<boolean> }).deleteBlock;
            for (const id of docIDs) {
                try {
                    if (typeof del !== "function") { failed.push(id); continue; }
                    const ok = await del(id);
                    if (ok === false) { failed.push(id); continue; }
                    deleted += 1;
                } catch {
                    failed.push(id);
                }
            }
        } catch {
            failed.push(...docIDs);
        }
        const base = lvcardsStatus?.text ?? "";
        const notice = failed.length === 0
            ? `已清理本次创建的 ${deleted} 篇文档。`
            : `已清理 ${deleted} 篇文档，仍有 ${failed.length} 篇未能清理，请手动删除。`;
        lvcardsStatus = failed.length === 0
            ? { kind: "info", text: `${base} ${notice}`.trim() }
            : { kind: "warn", text: `${base} ${notice}`.trim(), cleanup: { docIDs: failed, busy: false } };
    }
    async function importLvCards(e: Event) {
        const input = e.target as HTMLInputElement;
        const file = input.files?.[0];
        input.value = "";
        if (!file || lvcardsBusy) return;
        lvcardsBusy = true;
        lvcardsStatus = null;
        let retainedDocID = "";
        const createdDocIDs: string[] = [];
        let docRequested = false;
        let addRequested = false;
        try {
            const rawText = await file.text();
            const parsedRes = parseLvCardsPackage(rawText);
            if (!parsedRes.ok) {
                lvcardsStatus = { kind: "warn", text: t.settings.lvcardsImportFail.replace("${m}", (parsedRes as { ok: false; error: string }).error) };
                return;
            }
            const rawPkg = parsedRes.package;
            const pkg = {
                ...rawPkg,
                cards: rawPkg.cards.map(c => normalizeImportedLvCard(c).card),
            };
            if (pkg.cards.length === 0) {
                lvcardsStatus = { kind: "info", text: t.settings.lvcardsImportEmpty };
                return;
            }
            // 查询已有卡组与卡片以进行自动去重（Track A + V2 双轨）
            const v2State = resolveSettingsV2State();
            const readDualTrackPage = v2State === "Active"
                ? (id: string, page: number, pageSize: number) => queryCardsDualTrack({ v2State, deckID: id, page, pageSize })
                : getRiffCards;
            const decks = await listDecksDualTrack(v2State);
            let deckID = decks.find(d => d.name === pkg.deck.name)?.id ?? "";
            let existingCards: { id: string; markdown: string }[] = [];
            if (deckID) {
                try { existingCards = await readLvCardsExisting(deckID, readDualTrackPage, sqlQuery); }
                catch { throw new LvCardsImportError("incomplete-deck"); }
            }
            const preview = previewLvCardsImport(pkg, existingCards);
            let toImportCards = preview.newCards;
            let toUpdateMeta: { blockId: string; markdown: string; memo?: string; tags?: string[] }[] = [];
            let retainedLocalMemo = 0;

            // BX-12 / docs/53 TODO-08：冲突卡片差异摘要与可选解决策略（默认保留本地，可选另存新卡或合并便签）
            if (preview.updatedCards.length > 0) {
                const diffSummary = inspectLvCardsImportDiff({
                    deckName: pkg.deck.name,
                    packageCards: pkg.cards,
                    existingCards,
                });

                const conflictSamples = diffSummary.reports
                    .filter(r => r.status === "modified-content" || r.status === "modified-metadata")
                    .slice(0, 5)
                    .map(r => escapeDialogHtml(r.packageCard.markdown.replace(/\s+/g, " ").trim().slice(0, 48)));

                const dialogBody = document.createElement("div");
                dialogBody.className = "b3-typography";
                dialogBody.innerHTML = `
                    <p>分享包中有 <strong>${diffSummary.modifiedContentCount + diffSummary.modifiedMetadataCount}</strong> 张卡片在本地已存在修改（另有 ${diffSummary.newCount} 张全新卡片）。</p>
                    ${conflictSamples.length > 0 ? `<ul style="margin: var(--lv-sp-2) 0; padding-left: 1.25em; font-size: var(--lv-type-caption-size); color: var(--lv-color-text-muted);">${conflictSamples.map(s => `<li>${s}</li>`).join("")}</ul>` : ""}
                    <label style="display: block; margin-top: var(--lv-sp-2); font-size: var(--lv-type-caption-size);">
                        <span>冲突处理方式：</span>
                        <select class="b3-select" data-testid="lvcards-conflict-strategy" style="margin-top: var(--lv-sp-1); width: 100%;">
                            <option value="keep-local">保留本地修改，仅导入全新卡片（推荐）</option>
                            <option value="fork-new">保留本地原卡，冲突卡片另存为新卡</option>
                            <option value="merge-memo">保留本地正文，合并双方便签与标签</option>
                        </select>
                    </label>
                `;

                const confirmDiff = await confirmDialogBool({
                    title: t.settings.lvcardsConflictTitle ?? "发现卡片内容冲突",
                    content: dialogBody,
                });

                if (!confirmDiff) {
                    lvcardsStatus = { kind: "warn", text: t.settings.lvcardsImportConflict.replace("${n}", String(preview.updatedCards.length)) };
                    return;
                }

                const picked = dialogBody.querySelector<HTMLSelectElement>("select")?.value;
                const chosenStrategy: ImportResolveAction =
                    picked === "fork-new" || picked === "merge-memo" ? picked : "keep-local";

                const plan = buildImportExecutionPlan({
                    reports: diffSummary.reports,
                    defaultAction: chosenStrategy,
                });
                toImportCards = plan.toCreate;
                toUpdateMeta = plan.toUpdate;
                retainedLocalMemo = plan.retainedLocalMemoCount;
            }

            // 同源多卡（1 源块 → N 卡）在导入侧无法零丢失重建：只有「同源且同正文」的重复表达才降级为代表卡，
            // 同源不同正文各自落盘；落盘块数必须与配对结果相等（下一段的行数校验依赖这点）。
            // 合并数由 pairLvCardsRowsByCardMeta 回传，mergedCount > 0 时在成功文案里如实披露。
            const collapsedImport = collapseLvCardsBySource(toImportCards);
            const docCards = collapsedImport.cards;

            if (toImportCards.length === 0 && toUpdateMeta.length === 0) {
                lvcardsStatus = {
                    kind: "info",
                    text: (t.settings.lvcardsImportDuplicate ?? "全部 ${n} 张卡片在「${deck}」中均已存在。")
                        .replace("${n}", String(preview.total)).replace("${deck}", pkg.deck.name)
                        + (retainedLocalMemo > 0 ? ` 已保护 ${retainedLocalMemo} 条本地私有便签。` : ""),
                };
                return;
            }
            if (toImportCards.length === 0 && toUpdateMeta.length > 0) {
                const mergedCount = await applyPackageCardMetadata(
                    toUpdateMeta.map(u => ({ id: u.blockId, markdown: u.markdown, kind: "qa" as const, memo: u.memo, tags: u.tags })),
                    toUpdateMeta.map(u => u.blockId),
                    setBlockAttrs,
                );
                lvcardsStatus = {
                    kind: "info",
                    text: `已为 ${mergedCount} 张本地卡片合并分享包便签与标签（正文保持本地不变）。`,
                };
                return;
            }
            if (toImportCards.some(card => !validateCardEntry({ blockID: card.id, markdown: card.markdown, attrs: card.extraAttrs }).ok)) {
                lvcardsStatus = { kind: "warn", text: t.settings.lvcardsImportInvalid };
                return;
            }
            const values = { deck: pkg.deck.name, total: preview.total, n: docCards.length, dup: preview.duplicateCards.length };
            const summary = t.settings.lvcardsImportConfirm.replace(/\$\{(deck|total|n|dup)\}/g, (_match: string, key: keyof typeof values) => String(values[key]));
            const confirmed = await confirmDialogBool({
                title: t.settings.lvcardsImportLabel ?? "导入小驴闪卡分享包",
                content: `<div class="b3-typography">${escapeDialogHtml(summary).replace(/\n/g, "<br>")}</div>`,
            });
            if (!confirmed) return;

            // 目标笔记本：兼容既有旧本（含历史斜杠名），新建时落入统一目录或纯中文名（不含斜杠）
            // WO-06：加密本一律跳过——3.9 加密本跨接口读写（建文档/写块属性/入组）语义不稳定。
            const safeDeckTitle = sanitizeLvCardsDocTitle(pkg.deck.name, "分享卡组");
            const { nbId, hpath: lvHPath } = await resolveImportNotebookAndPath(
                ["小驴闪卡导入", "分享卡组导入", "小驴闪卡/分享导入"],
                "小驴闪卡导入",
                "分享包",
                `${safeDeckTitle} ${localDate(Date.now())}`,
                { excludeEncrypted: true },
            );
            if (!nbId?.trim()) throw new Error(t.settings.lvcardsImportNoTarget);
            // 兜底校验：老版本可能已经把导入本指向加密本，写文档前再判一次（门禁不可用=放行）。
            const lvTargetGate = await checkAiEgressAllowed({ notebookIDs: [nbId], label: "分享包导入" }, { i18n: t });
            if (!lvTargetGate.ok && lvTargetGate.reason === "encrypted") {
                throw new Error(t.settings.lvcardsImportEncryptedBlocked);
            }

            // 生成 Markdown 文档（标题再次消毒防路径注入/畸形符号）；A-C-05：按批建档，失败可清理本次已建文档
            const batches = planLvCardImportBatches(docCards);
            const allBlockIDs: string[] = [];
            const allLandedCards: LvPackageCard[] = [];
            for (let batchIndex = 0; batchIndex < batches.length; batchIndex++) {
                const batchCards = batches[batchIndex];
                const batchHPath = batches.length > 1 ? `${lvHPath}（${batchIndex + 1}/${batches.length}）` : lvHPath;
                const docMarkdown = batchCards.map(c => c.markdown).join("\n\n");
                docRequested = true;
                const docID = await createDocWithMd(nbId, batchHPath, docMarkdown);
                if (!docID?.trim()) throw new Error(t.settings.lvcardsImportNoTarget);
                createdDocIDs.push(docID);
                retainedDocID = docID;

                // One extra row detects a multi-block card instead of silently admitting only a prefix.
                const lvStmt = `SELECT id, markdown, root_id, parent_id, type FROM blocks WHERE root_id=${sqlString(docID)} AND parent_id=${sqlString(docID)} AND type != 'd' ORDER BY sort LIMIT ${batchCards.length + 1}`;
                let blockRows = await sqlQuery(lvStmt);
                if (blockRows.length < batchCards.length && Boolean((globalThis as any).window?.siyuan?.ws)) {
                    for (let retry = 0; retry < 5 && blockRows.length < batchCards.length; retry++) {
                        await new Promise(r => setTimeout(r, 250));
                        blockRows = await sqlQuery(lvStmt);
                    }
                }
                const pairedBatch = pairLvCardsRowsByCardMeta(batchCards, blockRows, docID);
                allBlockIDs.push(...pairedBatch.blockIDs);
                allLandedCards.push(...pairedBatch.cards);
            }
            const blockIDs = allBlockIDs;
            // 落盘卡必须与配对结果一一对应（同源多卡只会保留代表卡，错位会写脏属性）。
            const landedCards = allLandedCards;

            if (!deckID) {
                const newDeck = await createReviewSetOrRiffDeck(v2State, pkg.deck.name) as any;
                deckID = newDeck?.id ?? newDeck?.deck?.id ?? "";
            }
            if (!deckID?.trim()) throw new Error(t.settings.lvcardsImportNoTarget);
            addRequested = true;
            const hasExtraQaAttrs = toImportCards.some(c => c.extraAttrs && Object.keys(c.extraAttrs).length > 0);
            if (hasExtraQaAttrs) {
                await applyPackageCardMetadata(landedCards, blockIDs, setBlockAttrs);
            }
            const enrollFn = Object.prototype.hasOwnProperty.call(dueSharedApi, "enrollCardsDualTrack")
                ? (dueSharedApi as any).enrollCardsDualTrack
                : undefined;
            if (v2State && typeof enrollFn === "function") {
                await enrollFn({ v2State, deckID, blockIDs, legacyAddFn: addRiffCards });
            } else {
                await addRiffCards(deckID, blockIDs);
            }
            const enrolledIDs = new Set(await readLvCardsDeckIDs(deckID, readDualTrackPage));
            if (blockIDs.some(id => !enrolledIDs.has(id))) throw new LvCardsImportError("enrollment-mismatch");
            if (!hasExtraQaAttrs) {
                // 恢复可选元数据（助记便签 memo、标签 tags）至新块属性，必须与实际落盘的 landedCards 对齐（TODO-08）
                await applyPackageCardMetadata(landedCards, blockIDs, setBlockAttrs);
            }
            if (toUpdateMeta.length > 0) {
                await applyPackageCardMetadata(
                    toUpdateMeta.map(u => ({ id: u.blockId, markdown: u.markdown, kind: "qa" as const, memo: u.memo, tags: u.tags })),
                    toUpdateMeta.map(u => u.blockId),
                    setBlockAttrs,
                );
            }
            // 同源同正文的重复表达必须对用户可见：文案里如实报告被合并的卡片数，避免「导入成功但少了几张」的错觉。
            const mergedNotice = collapsedImport.mergedCount > 0
                ? (t.settings.lvcardsImportMerged ?? "其中 ${n} 张同源多卡已合并为 1 张")
                    .replace("${n}", String(collapsedImport.mergedCount))
                : "";
            lvcardsStatus = {
                kind: "info",
                text: (t.settings.lvcardsImportDone ?? "已成功导入 ${n} 张新卡片（自动跳过 ${dup} 张重复项）")
                    .replace("${n}", String(blockIDs.length))
                    .replace("${dup}", String(preview.duplicateCards.length))
                    + (mergedNotice ? ` ${mergedNotice}` : ""),
            };
        } catch (err: any) {
            const message = err instanceof LvCardsImportError
                ? (err.code === "incomplete-deck" ? t.settings.lvcardsImportIncomplete
                    : err.code === "enrollment-mismatch" ? t.settings.lvcardsImportEnrollmentMismatch : t.settings.lvcardsImportMismatch)
                : formatRiffCardEntryError(err, t, sanitizeLvUserError(err));
            lvcardsStatus = {
                kind: "warn",
                text: t.settings.lvcardsImportFail.replace("${m}", message)
                    + (retainedDocID ? ` ${t.settings.lvcardsImportRetained.replace("${id}", retainedDocID)}`
                        : docRequested ? ` ${t.settings.lvcardsImportDocUncertain}` : "")
                    + (addRequested ? ` ${t.settings.lvcardsImportUncertain}` : ""),
                ...(createdDocIDs.length > 0 ? { cleanup: { docIDs: [...createdDocIDs], busy: false } } : {}),
            };
        } finally {
            lvcardsBusy = false;
        }
    }

    async function importAnki(e: Event) {        const input = e.target as HTMLInputElement;
        const file = input.files?.[0];
        input.value = "";
        if (!file || ankiBusy) return;
        const probe = detectSqlite();
        if (!probe.available) {
            ankiStatus = { kind: "error", text: (t.settings.ankiImportNoSqlite ?? "当前宿主不支持本地解析").replace("${r}", probe.reason ?? "") };
            return;
        }
        ankiBusy = true;
        ankiLosses = [];
        ankiStatus = { kind: "info", text: t.settings.ankiImportParsing };
        try {
            const bytes = new Uint8Array(await file.arrayBuffer());
            // M1 解析器契约：传入"打开器"（由解析器自行打开字节），关闭句柄在此收口
            let closeDb: (() => void) | null = null;
            let pkg;
            try {
                pkg = await parseAnkiPackageAsync(bytes, (dbBytes) => {
                    const h = openSqliteFile(dbBytes);
                    closeDb = h.close;
                    return h.adapter;
                });
            } finally {
                closeDb?.();
            }
            const preview = buildImportPreview(pkg, { splitMultiCloze: true, splitReversed: true });
            const rawLedger = ctx.ankiLedger ? await ctx.ankiLedger.load() : [];
            const ledger = normalizeLedger(rawLedger);
            const { fresh, already } = partitionNew(preview.cards, ledger);
            if (fresh.length === 0) {
                ankiStatus = { kind: "info", text: t.settings.ankiImportDone.replace("${ok}", "0").replace("${skip}", String(already.length)).replace("${loss}", String(preview.losses.length)) };
                return;
            }
            const details = preview.losses.slice(0, 8).map(l => escapeDialogHtml(`[${l.guid}] ${l.reason}`)).join("<br>");
            const remaining = preview.losses.length > 8 ? `<br>… ${preview.losses.length - 8}` : "";
            const proceed = await confirmDialogBool({
                title: t.settings.ankiImportPreviewTitle,
                content: `<div class="b3-typography">${t.settings.ankiImportPreviewBody.replace("${n}", String(fresh.length)).replace("${skip}", String(already.length)).replace("${loss}", String(preview.losses.length))}<br>${details}${remaining}</div>`,
            });
            if (!proceed) return;
            // 落点笔记本：兼容既有旧本，否则入驻 /05-小驴闪卡/外部导入/Anki 或中文导入本
            const base = file.name.replace(/\.(apkg|colpkg)$/i, "");
            const preferredAnkiNb = t.settings.ankiNbName && t.settings.ankiNbName !== "Anki Import"
                ? [t.settings.ankiNbName, "Anki 导入", "Anki Import"]
                : ["Anki 导入", "Anki Import"];
            const { nbId, hpath: ankiHPath } = await resolveImportNotebookAndPath(
                preferredAnkiNb,
                t.settings.ankiNbName && t.settings.ankiNbName !== "Anki Import" ? t.settings.ankiNbName : "Anki 导入",
                "Anki",
                `${base} ${localDate(Date.now())}`,
            );
            const docID = await createDocWithMd(nbId, ankiHPath, composeImportMarkdown(fresh));
            if (!docID) throw new Error("createDocWithMd 返回空");
            const ankiStmt = `SELECT id, content, markdown FROM blocks WHERE root_id=${sqlString(docID)} AND type='p' ORDER BY sort LIMIT ${Math.max(200, fresh.length * 2)}`;
            let blockRows = (await sqlQuery(ankiStmt)) ?? [];
            if (blockRows.length < fresh.length && Boolean((globalThis as any).window?.siyuan?.ws)) {
                for (let retry = 0; retry < 5 && blockRows.length < fresh.length; retry++) {
                    await new Promise(r => setTimeout(r, 250));
                    blockRows = (await sqlQuery(ankiStmt)) ?? [];
                }
            }
            const { byGuid } = pairImportedBlocks(
                blockRows.map((r) => ({ id: String(r.id), content: String(r.content ?? "") })),
                fresh,
                { orderFallback: true },
            );
            if (byGuid.size !== fresh.length) throw new Error(`卡片与落块未能完整配对（${byGuid.size}/${fresh.length}），已停止入组`);
            const blockIDs = fresh.map((c) => byGuid.get(c.guid)).filter((x): x is string => Boolean(x));
            const markdownByID = new Map(blockRows.map(row => [String(row.id), String(row.markdown ?? "")]));
            if (blockIDs.some(id => validateFlashcardMarkdown(markdownByID.get(id) ?? "") !== null)) {
                throw new Error(t.settings.ankiImportInvalidCard ?? "导入内容未生成有效答案标记，已停止入组");
            }
            // 2026-11-21 走查修复：同名卡包先查复用；保留 Anki `::` 层级卡组结构
            const ankiV2State = resolveSettingsV2State();
            const existingDecks = await listDecksDualTrack(ankiV2State).catch(() => []);
            const deckIdByName = new Map<string, string>();
            for (const d of existingDecks ?? []) {
                if (d?.name && d?.id) deckIdByName.set(d.name, d.id);
            }
            const deckGroups = new Map<string, typeof fresh>();
            for (const c of fresh) {
                const rawDeckName = String(c.deckName || "").trim();
                const wantedDeckName = rawDeckName && rawDeckName !== "Default" && rawDeckName !== "默认"
                    ? `Anki: ${rawDeckName}`
                    : `Anki: ${base}`;
                const arr = deckGroups.get(wantedDeckName) ?? [];
                arr.push(c);
                deckGroups.set(wantedDeckName, arr);
            }
            const enrolledBlockIDs: string[] = [];
            const now = Date.now();
            let ledgerState = normalizeLedger(rawLedger);
            for (const [wantedDeckName, groupCards] of deckGroups) {
                let deckID = deckIdByName.get(wantedDeckName) ?? "";
                if (!deckID) {
                    const created = await createReviewSetOrRiffDeck(ankiV2State, wantedDeckName) as any;
                    deckID = created?.id ?? created?.deck?.id ?? "";
                    if (deckID) deckIdByName.set(wantedDeckName, deckID);
                }
                const groupBlockIDs = groupCards.map((c) => byGuid.get(c.guid)).filter((x): x is string => Boolean(x));
                if (groupBlockIDs.length === 0) continue;
                await enrollImportedBlocks(ankiV2State, deckID, groupBlockIDs);
                await Promise.all(groupBlockIDs.map(id => ctx.rememberSourceFingerprint?.(id, docID, markdownByID.get(id))));
                enrolledBlockIDs.push(...groupBlockIDs);
                if (ctx.ankiLedger) {
                    ledgerState = mergeLedger(ledgerState, groupCards.map((c) => ({ guid: c.guid, deckID, blockID: byGuid.get(c.guid) ?? "", importedAt: now })));
                    await ctx.ankiLedger.save(ledgerState);
                }
            }
            ankiStatus = {
                kind: "warn",
                text: t.settings.ankiImportDone.replace("${ok}", String(enrolledBlockIDs.length)).replace("${skip}", String(already.length)).replace("${loss}", String(preview.losses.length)),
            };
            if (preview.losses.length > 0) {
                ankiLosses = preview.losses.map((l) => `[${l.guid}] ${l.reason}`);
            }
        } catch (e) {
            const detail = formatRiffCardEntryError(e, t, sanitizeLvUserError(e));
            ankiStatus = { kind: "error", text: (t.settings.ankiImportFail || "导入失败").replace("${m}", detail) };
        } finally {
            ankiBusy = false;
        }
    }

    // T09 三件套（docs/40）：搜索定位——按分组标题+代表字段标签匹配（i18n 值，中英皆可搜）
    let searchQuery = $state("");
    // 任务入口只控制本次视图；切回全部不改设置草稿或持久化配置。
    // svelte-ignore state_referenced_locally
    let sectionScope = $state(initialSection);
    function showAllSettings() {
        sectionScope = undefined;
        searchQuery = "";
        if (searchInput) {
            searchInput.value = "";
            searchInput.focus();
        }
    }
    const SECTION_KEYWORDS: Record<string, string[]> = {
        persona: ["personaSection", "personaManage", "personaActive", "personaImport", "极客", "应试", "轻量", "极简", "画像"],
        modules: ["modules", "gateway", "review", "stats", "topbarDirectReviewLabel", "topbarDirectReviewHint", "功能模块", "开关", "制卡", "消字", "挖空", "听写", "打字", "顶栏", "直达复习"],
        studyRhythm: ["studyRhythm", "dailyNewTarget", "dailyReviewTarget", "checkinIntegration", "backlogDays", "exam", "examEnabled", "examDate", "reviewEngine", "docMicroReviewLabel", "docMicroReviewHint", "节奏", "目标", "打卡", "积压", "考试", "复习引擎", "原生复习", "微复习"],
        studyAnswer: ["studyAnswer", "ratingStyle", "ratingKeyScheme", "timeoutMode", "timeoutForget", "timeoutSeconds", "randomOrder", "burySiblings", "typingEnabled", "typingStrict", "dictationEnabled", "choiceEnabled", "mixedRotation", "requeueAgain", "answerTimeCapSec", "评分", "快捷键", "键盘", "人体工学", "超时", "防剧透", "兄弟卡", "打字", "听写", "选择题", "轮换", "封顶", "jkl"],
        studyVoice: ["studyVoice", "ttsEnabled", "ttsRate", "ttsVoice", "sfxEnabled", "sfxStyle", "语音", "朗读", "语速", "音效", "木鱼", "清音", "铃声"],
        studyNotify: ["studyNotify", "notifyDue", "dailyTipEnabled", "quietStart", "quietEnd", "reminderEnabled", "reminderTime", "提醒", "免打扰", "每日一语", "小贴士", "通知"],
        aiSection: ["aiSection", "aiEndpoint", "aiModel", "aiPromptTemplate", "aiKillTitle", "aiFallbackEndpoint", "aiSensitiveTerms", "aiCostBudgetEnabled", "aiCostMonthlyCap", "端点", "模型", "预算", "敏感词", "脱敏", "提示词", "token"],
        ankiSection: ["ankiSection", "ankiSectionHint", "ankiImport", "ankiImportHint", "ankiImportPick", "lvcardsImportLabel", "lvcardsImportHint", "obImportLabel", "obImportHint", "obImportPick", "导入", "导出", "anki", "obsidian", "闪卡包"],
        appearance: ["appearance", "cardFontScale", "uiMode", "topbarDirectReviewLabel", "topbarDirectReviewHint", "cardMaxWidth", "customCardCss", "ratingDensity", "hideMetaUntilAnswer", "heatmapWeeks", "外观", "字号", "缩放", "宽度", "css", "紧凑", "热力图", "样式", "顶栏", "直达复习"],
        dataSection: ["dataSection", "importMerge", "importMergeHint", "importCsv", "backupExport", "backupHint", "exportRevlog", "exportSettings", "数据", "日志", "清空", "备份", "导出", "重置"],
    };
    function sectionMatches(id: string): boolean {
        if (sectionScope === "imports" && id !== "ankiSection" && id !== "dataSection") return false;
        const q = searchQuery.trim().toLowerCase();
        if (!q) return true;
        const dict = t.settings as Record<string, unknown>;
        const list = SECTION_KEYWORDS[id] ?? [];
        const hay = list.map((k) => String(dict[k] ?? k)).join(" ").toLowerCase();
        return hay.includes(q);
    }

    const matchedSectionCount = $derived.by(() => {
        if (!searchQuery.trim()) return 0;
        return Object.keys(SECTION_KEYWORDS).filter(sectionMatches).length;
    });

    /**
     * CF-13: 按单分组一键重置默认值
     */
    function resetSectionDefaults(sectionId: string) {
        const defaults = defaultSettings();
        if (sectionId === "studyRhythm") {
            draft.dailyNewTarget = defaults.dailyNewTarget;
            draft.dailyReviewTarget = defaults.dailyReviewTarget;
            draft.checkinItemId = defaults.checkinItemId;
            draft.backlogDays = defaults.backlogDays;
            draft.examEnabled = defaults.examEnabled;
            draft.examDate = defaults.examDate;
            draft.docMicroReviewEnabled = defaults.docMicroReviewEnabled;
            showMessage(t.settings.resetStudyRhythmDone, 1500, "info");
        } else if (sectionId === "studyAnswer") {
            draft.ratingStyle = defaults.ratingStyle;
            draft.ratingKeyScheme = defaults.ratingKeyScheme;
            draft.timeoutMode = defaults.timeoutMode;
            draft.timeoutSeconds = defaults.timeoutSeconds;
            draft.randomOrder = defaults.randomOrder;
            draft.burySiblings = defaults.burySiblings;
            draft.typingEnabled = defaults.typingEnabled;
            draft.typingStrict = defaults.typingStrict;
            draft.dictationEnabled = defaults.dictationEnabled;
            draft.choiceEnabled = defaults.choiceEnabled;
            draft.mixedRotation = defaults.mixedRotation;
            draft.requeueAgain = defaults.requeueAgain;
            draft.answerTimeCapSec = defaults.answerTimeCapSec;
            draft.docMicroReviewEnabled = defaults.docMicroReviewEnabled;
            showMessage(t.settings.resetStudyAnswerDone, 1500, "info");
        } else if (sectionId === "studyVoice") {
            draft.ttsEnabled = defaults.ttsEnabled;
            draft.ttsRate = defaults.ttsRate;
            draft.ttsVoice = defaults.ttsVoice;
            draft.sfxEnabled = defaults.sfxEnabled;
            draft.sfxStyle = defaults.sfxStyle;
            showMessage(t.settings.resetStudyVoiceDone, 1500, "info");
        } else if (sectionId === "studyNotify") {
            draft.quietStart = defaults.quietStart;
            draft.quietEnd = defaults.quietEnd;
            draft.reminderEnabled = defaults.reminderEnabled;
            draft.reminderTime = defaults.reminderTime;
            draft.dailyTipEnabled = defaults.dailyTipEnabled;
            showMessage(t.settings.resetStudyNotifyDone, 1500, "info");
        } else if (sectionId === "appearance") {
            draft.cardFontScale = defaults.cardFontScale;
            draft.customCardCss = defaults.customCardCss;
            draft.cardMaxWidth = defaults.cardMaxWidth;
            draft.ratingDensity = defaults.ratingDensity;
            draft.hideMetaUntilAnswer = defaults.hideMetaUntilAnswer;
            draft.heatmapWeeks = defaults.heatmapWeeks;
            draft.uiMode = defaults.uiMode;
            showMessage(t.settings.resetAppearanceDone, 1500, "info");
        } else if (sectionId === "aiSection") {
            draft.aiMode = defaults.aiMode;
            draft.aiEndpoint = defaults.aiEndpoint;
            // WO-06：恢复默认同样走「删槽位」语义，不把空串当密钥落库
            markSecretCleared("aiKey");
            draft.aiModel = defaults.aiModel;
            draft.aiFallbackEndpoint = defaults.aiFallbackEndpoint;
            markSecretCleared("aiFallbackKey");
            draft.aiFallbackModel = defaults.aiFallbackModel;
            draft.aiSensitiveTerms = defaults.aiSensitiveTerms;
            draft.aiCostBudgetEnabled = defaults.aiCostBudgetEnabled;
            draft.aiCostMonthlyCap = defaults.aiCostMonthlyCap;
            draft.aiPromptTemplate = defaults.aiPromptTemplate;
            showMessage(t.settings.resetAiDone, 1500, "info");
        }
    }

    function scrollToSection(id: string) {
        const el = document.getElementById(id);
        if (el) {
            el.scrollIntoView({ behavior: (typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches) ? "auto" : "smooth", block: "start" });
        }
    }

    /** BU-18：模型登记状态提示（登记→窗口规模；失效→建议更换；未登记→保守默认口径） */
    function modelRegistryHint(): string {
        const id = (draft.aiModel ?? "").trim();
        if (!id) { return ""; }
        const m = lookupModel(id);
        const dict = t.settings as Record<string, string>;
        if (!m) { return dict.aiModelUnknown ?? ""; }
        if (m.status !== "active") { return dict.aiModelStale ?? ""; }
        return (dict.aiModelCtx ?? "").replace("{n}", formatModelContext(m.contextWindow));
    }
    // svelte-ignore state_referenced_locally
    let v2Label = $state(ctx.getV2Status());
    // 重新探测是异步读操作：锁定重复点击并把进行中/成功/失败都留在页面上，避免"点了没反应"。
    let v2Busy = $state(false);
    let v2Status = $state("");
    let v2StatusKind = $state<"info" | "success" | "error">("info");
    let voices = $state<{ name: string }[]>([]);
    /** 笔记本清单（605） */
    let notebooks = $state<{ id: string; name: string; encrypted?: boolean; unlocked?: boolean; state?: string }[]>([]);
    let notebookLoading = $state(true);
    let notebookHasSnapshot = $state(false);
    let notebookError = $state("");
    let notebookRequestSeq = 0;
    /** WO-06：原落盘本若是加密本，载入时显式取消并提示（不静默保留不可用值） */
    let notebookEncryptedReset = $state("");
    /** WO-06：加密本不参与闪卡落盘/导入（3.9 跨接口语义不稳定），下拉只列普通本 */
    const selectableNotebooks = $derived(notebooks.filter(n => !isEncryptedNotebookBlocked(n as NotebookAccessLike)));
    const hiddenEncryptedNotebookCount = $derived(notebooks.length - selectableNotebooks.length);

    async function loadNotebooks() {
        const seq = ++notebookRequestSeq;
        notebookLoading = true;
        try {
            const result = await ctx.getNotebooks();
            if (seq !== notebookRequestSeq) return;
            notebooks = Array.isArray(result)
                ? result.filter(n => n && typeof n.id === "string" && n.id.length > 0 && typeof n.name === "string")
                : [];
            const current = String(draft.targetNotebookId ?? "");
            const encryptedCurrent = current
                ? notebooks.find(n => n.id === current && isEncryptedNotebookBlocked(n as NotebookAccessLike))
                : undefined;
            if (encryptedCurrent) {
                notebookEncryptedReset = encryptedCurrent.name;
                draft.targetNotebookId = "";
                // 这是「不可用值被清掉」而不是用户改动：同步基线，避免打开设置就弹未保存确认。
                initialDraftSnapshot.targetNotebookId = "";
            }
            notebookHasSnapshot = true;
            notebookError = "";
        } catch (e) {
            if (seq === notebookRequestSeq) {
                const reason = sanitizeLvUserError(e);
                notebookError = `${t.settings.targetNotebookLoadFail ?? "读取笔记本失败"}: ${reason}`;
            }
        } finally {
            if (seq === notebookRequestSeq) notebookLoading = false;
        }
    }

    let voiceSynthesis: SpeechSynthesis | null = null;
    let onVoicesChanged: (() => void) | null = null;
    let onBlockStoreUpdated: ((ev: Event) => void) | null = null;

    onMount(() => {
        if (typeof queueMicrotask === "function") {
            queueMicrotask(() => {
                if (isSettingsMobileViewport()) {
                    if (settingsRoot && safeNodeContains(document, settingsRoot)) {
                        const active = document.activeElement;
                        if (!active || active === document.body || !safeNodeContains(settingsRoot, active)) {
                            try { settingsRoot.focus({ preventScroll: true }); } catch {}
                        }
                    }
                    return;
                }
                if (searchInput && safeNodeContains(document, searchInput)) {
                    const active = document.activeElement;
                    if (!active || active === document.body || !safeNodeContains(searchInput.closest?.(".lv-settings"), active)) {
                        try { searchInput.focus({ preventScroll: true }); } catch {}
                    }
                }
            });
        }
        try {
            if ("speechSynthesis" in window) {
                voiceSynthesis = window.speechSynthesis;
                onVoicesChanged = () => (voices = voiceSynthesis?.getVoices().map(v => ({ name: v.name })) ?? []);
                onVoicesChanged();
                voiceSynthesis.addEventListener("voiceschanged", onVoicesChanged);
            }
        } catch { /* 旁路 */ }
        try {
            const checkinBridge = getBridgeSafely<CheckinBridgeApi>("checkin");
            if (checkinBridge && typeof checkinBridge.queryItems === "function") {
                checkinItems = checkinBridge.queryItems();
                checkinInstalled = true;
            }
        } catch { /* 旁路 */ }
        onBlockStoreUpdated = (ev: Event) => {
            const detail = (ev as CustomEvent)?.detail;
            if (detail && Array.isArray(detail.pinnedActionIds)) {
                draft.blockActionPreferences = {
                    ...(draft.blockActionPreferences || { disabledActionIds: [], pinnedActionIds: [] }),
                    pinnedActionIds: [...detail.pinnedActionIds],
                };
            }
        };
        window.addEventListener("lv-block-action-store-updated", onBlockStoreUpdated);
        void loadNotebooks();
    });

    onDestroy(() => {
        if (voiceSynthesis && onVoicesChanged) {
            voiceSynthesis.removeEventListener("voiceschanged", onVoicesChanged);
        }
        voiceSynthesis = null;
        onVoicesChanged = null;
        if (onBlockStoreUpdated) {
            window.removeEventListener("lv-block-action-store-updated", onBlockStoreUpdated);
            onBlockStoreUpdated = null;
        }
        aiTestSeq += 1;
        aiTestCtrl?.abort();
        aiTestCtrl = null;
        aiTestTracker?.dispose();
        aiTestTracker = null;
    });
    let ankiLabel = $state("");

    async function testAnki() {
        if (ankiTestBusy) return;
        ankiTestBusy = true;
        ankiLabel = "";
        try {
            const effectiveKey = draft.ankiClientKey || (clearSecrets.ankiClientKey ? "" : (ctx.resolveSecret?.("ankiClientKey") ?? ""));
            ankiLabel = await ctx.testAnkiClient(draft.ankiClientUrl, effectiveKey);
        } catch (e: any) {
            ankiLabel = `${t.settings.ankiTestFail ?? "Connection failed"}: ${sanitizeLvUserError(e)}`;
        } finally {
            ankiTestBusy = false;
        }
    }

    let aiTestingBusy = $state(false);
    let aiTestResult = $state<{ ok: boolean; msg: string } | null>(null);
    let aiTestSeq = 0;
    let aiTestCtrl: AbortController | null = null;
    let aiTestTracker: LvAiProgressTracker | null = null;
    let aiTestProgress = $state<{ elapsedSec: number; stageText: string; stageIcon: string }>({
        elapsedSec: 0,
        stageText: "🔍 正在建立连接并探测模型可用性…",
        stageIcon: "🔍",
    });

    function cancelCustomAiTest() {
        aiTestSeq += 1;
        aiTestCtrl?.abort();
        aiTestCtrl = null;
        aiTestTracker?.dispose();
        aiTestTracker = null;
        aiTestingBusy = false;
    }

    async function testCustomAi() {
        if (aiTestingBusy || !draft.aiEndpoint) return;
        const seq = ++aiTestSeq;
        const ctrl = new AbortController();
        aiTestCtrl = ctrl;
        aiTestTracker?.dispose();
        aiTestTracker = createLvAiProgressTracker({
            stages: [
                { afterSec: 0, text: "🔍 正在建立连接并校验自定义端点…", icon: "🔍" },
                { afterSec: 3, text: "📡 正在等待模型响应（ping 探测中）…", icon: "📡" },
                { afterSec: 8, text: "⏳ 响应较慢，仍在探测连通性（可随时取消）…", icon: "⏳" },
            ],
            onUpdate: (st) => {
                if (seq === aiTestSeq) {
                    aiTestProgress = {
                        elapsedSec: st.elapsedSec,
                        stageText: st.stageText,
                        stageIcon: st.stageIcon,
                    };
                }
            },
        });
        const initProgress = aiTestTracker.getState();
        aiTestProgress = {
            elapsedSec: initProgress.elapsedSec,
            stageText: initProgress.stageText,
            stageIcon: initProgress.stageIcon,
        };
        aiTestingBusy = true;
        aiTestResult = null;
        try {
            const effectiveKey = draft.aiKey || (clearSecrets.aiKey ? "" : (ctx.resolveSecret?.("aiKey") ?? ""));
            await aiChat(
                {
                    mode: "custom",
                    endpoint: draft.aiEndpoint,
                    apiKey: effectiveKey,
                    model: draft.aiModel || "gpt-4o-mini",
                },
                "You are an AI connection tester.",
                "ping",
                { timeoutMs: 10000, signal: ctrl.signal }
            );
            if (seq !== aiTestSeq) return;
            aiTestResult = { ok: true, msg: "连接成功：服务商响应正常" };
        } catch (e: any) {
            if (seq !== aiTestSeq || ctrl.signal.aborted || isAICanceled(e)) {
                return;
            }
            aiTestResult = { ok: false, msg: `连接失败: ${sanitizeLvUserError(e)}` };
        } finally {
            if (seq === aiTestSeq) {
                aiTestCtrl = null;
                aiTestTracker?.dispose();
                aiTestTracker = null;
                aiTestingBusy = false;
            }
        }
    }

    let saveBusy = $state(false);
    let saveError = $state("");

    function toggleModule(id: string, ev: boolean | Event) {
        draft.modules[id] = typeof ev === "boolean" ? ev : (ev.target as HTMLInputElement).checked;
        draft.persona = "custom";
    }

    let baEnabled = $state(lvBlockAssistant.isEnabled());
    let vaultBusy = $state(false);
    let vaultStatus = $state("");
    // topic#136：当前草稿 + 本机思源 AI 配置推导「有效模式」；与生成/健康检查同一口径。
    // 自动回退只影响运行时有效模式，不静默改写草稿里的 aiMode（仍由用户显式切换/保存）。
    let siyuanBuiltinAvailable = $derived.by(() => {
        void draft.aiMode;
        try {
            return hasSiyuanAiApiKey();
        } catch {
            return false;
        }
    });
    const aiKeyPresent = $derived(Boolean(draft.aiKey || draft.aiKeyConfigured));
    const aiEligibilityPreview = $derived(resolveCardsAiEligibility(
        {
            aiMode: draft.aiMode,
            aiEndpoint: draft.aiEndpoint,
            aiKey: aiKeyPresent ? "bound" : "",
        },
        { hasKey: aiKeyPresent, hasSiyuanKey: siyuanBuiltinAvailable },
    ));
    const aiRouteInfo = $derived(
        describeCardsAiRoute(
            { aiMode: draft.aiMode, aiEndpoint: draft.aiEndpoint, aiModel: draft.aiModel },
            { effectiveMode: aiEligibilityPreview.effectiveMode, hasKey: aiKeyPresent, hasSiyuanKey: siyuanBuiltinAvailable },
        ),
    );
    const aiAutoFallbackActive = $derived(aiEligibilityPreview.autoFallback === true);
    // topic#108：custom 远端端点但没有 Key 时明确提示，并给「切到内置 AI」动作；
    // 本机端点（Ollama/LM Studio）免 Key，不算缺 Key。
    const customMissingKey = $derived(
        draft.aiMode === "custom"
        && String(draft.aiEndpoint ?? "").trim().length > 0
        && !draft.aiKeyConfigured
        && !draft.aiKey
        && !isLocalAiEndpoint(draft.aiEndpoint),
    );
    function switchToSiyuanAi() {
        // 只改当前草稿；用户点保存才落盘，绝不静默改选择
        draft.aiMode = "siyuan";
    }

    async function runVaultBackupNow() {
        if (vaultBusy) return;
        vaultBusy = true;
        vaultStatus = "正在生成加密脱敏快照并写入容灾中心…";
        try {
            const res: any = await lvSnapshotVault.runBackupNow("siyuan-lv-cards", { force: false });
            if (res && res.ok) {
                vaultStatus = `已完成快照备份（共 ${res.recordCount ?? 0} 条记录）`;
                showMessage(vaultStatus, 2600, "info");
            } else {
                const reason = res?.reason === "empty_local_blocked"
                    ? "检测到本机闪卡业务库为空，已触发防覆盖护栏跳过写入"
                    : (res?.reason === "plaintext_secret_detected" ? "检测到潜在明文密钥，已熔断拦截" : (res?.reason || "未完成写入"));
                vaultStatus = reason;
                showMessage(reason, 3000, "info");
            }
        } catch (e: any) {
            vaultStatus = e?.message || "备份失败";
            showMessage(vaultStatus, 3200, "error");
        } finally {
            vaultBusy = false;
        }
    }

    /** 画像应用 diff 预览（61·P0）：确认框逐项列出将改动的模块开关与参数 */
    const PERSONA_PARAM_LABELS: Record<string, string> = {
        ratingStyle: "ratingStyle",
        timeoutMode: "timeoutMode",
        timeoutSeconds: "timeoutSeconds",
        dailyNewTarget: "dailyNewTarget",
        dailyReviewTarget: "dailyReviewTarget",
    };

    function applyPersona(preset: PersonaPreset) {
        const moduleMap = new Map(MODULE_DEFS.map(m => [m.id, m.nameKey]));
        const modLines: string[] = [];
        for (const [id, v] of Object.entries(preset.modules)) {
            if (id in draft.modules && draft.modules[id] !== v) {
                const label = moduleMap.get(id) ? (t.modules as any)[moduleMap.get(id)!] ?? id : id;
                modLines.push(`<div>• ${label}：${draft.modules[id] ? "✓" : "✕"} → ${v ? "✓" : "✕"}</div>`);
            }
        }
        const paramLines: string[] = [];
        for (const [k, v] of Object.entries(preset.params)) {
            const cur = (draft as any)[k];
            if (cur !== undefined && cur !== v) {
                const label = (t.settings as any)[PERSONA_PARAM_LABELS[k] ?? k] ?? k;
                paramLines.push(`<div>• ${label}：${cur} → ${v}</div>`);
            }
        }
        const diffHtml = [...modLines, ...paramLines].join("");
        const diffBlock = diffHtml
            ? `<hr style="margin: calc(var(--lv-space-unit) * 4) 0"><div style="max-height:180px;overflow:auto;font-size: var(--lv-type-control-size)">${diffHtml}</div>`
            : `<hr style="margin: calc(var(--lv-space-unit) * 4) 0"><div style="font-size: var(--lv-type-control-size)">${t.settings.personaNoChange}</div>`;
        confirmDialog({
            title: t.personaApplyTitle,
            content: `<div class="b3-typography">${t[preset.nameKey]}：${t[preset.descKey]}<br><small>${t.personaApplyHint}</small></div>${diffBlock}`,
            confirm: () => {
                draft.persona = preset.id;
                draft.modules = { ...draft.modules, ...preset.modules };
                Object.assign(draft, preset.params);
            },
        });
    }

    /** 画像分享（M12·FR6）：导出/导入当前 模块开关+推荐参数 组合 */
    const PERSONA_PARAM_KEYS = ["ratingStyle", "timeoutMode", "timeoutSeconds", "dailyNewTarget", "dailyReviewTarget"] as const;

    function exportPersona() {
        const params: Record<string, unknown> = {};
        for (const k of PERSONA_PARAM_KEYS) {
            params[k] = (draft as any)[k];
        }
        const payload = { app: "lv-cards", type: "persona", v: 1, persona: draft.persona, modules: { ...draft.modules }, params };
        const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = "lv-cards-persona.json";
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    }

    async function importPersona(ev: Event) {
        const input = ev.target as HTMLInputElement;
        const file = input.files?.[0];
        if (!file) {
            return;
        }
        if (file.size > 256 * 1024) {
            showMessage(t.settings.importTooLarge, 3000, "error");
            input.value = "";
            return;
        }
        try {
            const obj = JSON.parse(await file.text());
            if (obj?.app !== "lv-cards" || obj?.type !== "persona") {
                throw new Error("not a persona file");
            }
            if (obj.modules && typeof obj.modules === "object") {
                for (const [k, v] of Object.entries(obj.modules)) {
                    if (typeof v === "boolean" && k in draft.modules) {
                        draft.modules[k] = v as boolean;
                    }
                }
            }
            if (obj.params && typeof obj.params === "object") {
                for (const k of PERSONA_PARAM_KEYS) {
                    if (obj.params[k] !== undefined) {
                        (draft as any)[k] = obj.params[k];
                    }
                }
            }
            draft.persona = "custom";
            showMessage(t.settings.personaImported, 2500, "info");
        } catch {
            showMessage(t.settings.personaImportBad, 3000, "error");
        } finally {
            input.value = "";
        }
    }

    async function redetectV2() {
        if (v2Busy) return;
        const previous = v2Label;
        v2Busy = true;
        v2StatusKind = "info";
        v2Status = t.settings.redetectBusy ?? "正在重新探测内核 V2…";
        try {
            const next = await ctx.redetectV2();
            v2Label = next;
            const unchanged = next === previous ? (t.settings.redetectUnchanged ?? "（状态未变化）") : "";
            v2StatusKind = "success";
            v2Status = `${t.settings.redetectOk ?? "探测完成"}：${next}${unchanged}`;
            showMessage(v2Status, 2600, "info");
        } catch (e: any) {
            const reason = sanitizeLvUserError(e);
            v2Status = `${t.settings.redetectFail ?? "探测失败，请重试"}${reason ? `：${reason}` : ""}`;
            v2StatusKind = "error";
            showMessage(v2Status, 4000, "error");
        } finally {
            v2Busy = false;
        }
    }

    async function restoreAllSuspended() {
        if (restoreSuspendedBusy || ctx.getSuspendedCount() === 0) return;
        restoreSuspendedBusy = true;
        restoreSuspendedError = "";
        try {
            await ctx.restoreAllSuspended();
            showMessage(t.settings.suspendedRestored, 2000, "info");
        } catch (e: any) {
            restoreSuspendedError = `${t.settings.suspendedRestoreFail ?? "恢复失败，请重试"}${e?.message ? `：${e.message}` : ""}`;
            showMessage(restoreSuspendedError, 3000, "error");
        } finally {
            restoreSuspendedBusy = false;
        }
    }

    async function importCsv(ev: Event) {
        const input = ev.target as HTMLInputElement;
        const file = input.files?.[0];
        if (!file || revlogImportBusy) {
            return;
        }
        if (file.size > 5 * 1024 * 1024) {
            showMessage(t.settings.importTooLarge, 3000, "error");
            input.value = "";
            return;
        }
        revlogImportBusy = true;
        revlogImportStatus = t.settings.importing ?? "正在导入…";
        try {
            const r = await ctx.importRevlogCsv(await file.text());
            revlogImportStatus = t.settings.importResult.replace("${a}", String(r.added)).replace("${s}", String(r.skipped));
            showMessage(revlogImportStatus, 3000, "info");
        } catch (e: any) {
            revlogImportStatus = e?.message || t.settings.importInvalid;
            showMessage(revlogImportStatus, 3000, "error");
        } finally {
            input.value = "";
            revlogImportBusy = false;
        }
    }

    /** 备份与恢复中心：从 bundle 文件恢复（宿主内预览→确认→应用；失败 toast 可读原因） */
    let backupBusy = $state(false);
    async function restoreBackup(ev: Event) {
        const input = ev.target as HTMLInputElement;
        const file = input.files?.[0];
        input.value = "";
        if (!file || !ctx.backup || backupBusy) {
            return;
        }
        if (file.size > 20 * 1024 * 1024) {
            showMessage(t.settings.importTooLarge, 3000, "error");
            return;
        }
        backupBusy = true;
        try {
            const text = await file.text();
            await ctx.backup.restore(text);
        } catch (e: any) {
            showMessage(sanitizeLvUserError(e), 4000, "error");
        } finally {
            backupBusy = false;
        }
    }

    async function importMerge(ev: Event) {
        const input = ev.target as HTMLInputElement;
        const file = input.files?.[0];
        if (!file || revlogImportBusy) {
            return;
        }
        if (file.size > 5 * 1024 * 1024) {
            showMessage(t.settings.importTooLarge, 3000, "error");
            input.value = "";
            return;
        }
        revlogImportBusy = true;
        revlogImportStatus = t.settings.importing ?? "正在导入…";
        try {
            const text = await file.text();
            const result = await ctx.importRevlogMerge(text);
            let finalResult = result;
            if (result.forks > 0) {
                // 等待分叉确认及第二次合并完成后再解锁，避免重复导入覆盖正在确认的操作。
                const preferImport = await confirmDialogBool({
                    title: t.settings.forkTitle,
                    content: `<div class="b3-typography">${t.settings.forkConfirm.replace("${n}", String(result.forks))}</div>`,
                });
                if (preferImport) finalResult = await ctx.importRevlogMerge(text, "preferImport");
            }
            revlogImportStatus = t.settings.importResult.replace("${a}", String(finalResult.added)).replace("${s}", String(finalResult.skipped));
            showMessage(revlogImportStatus, 3000, "info");
        } catch (e: any) {
            revlogImportStatus = e?.message || t.settings.importInvalid;
            showMessage(revlogImportStatus, 3000, "error");
        } finally {
            input.value = "";
            revlogImportBusy = false;
        }
    }

    const isDirty = $derived(
        JSON.stringify(draft) !== JSON.stringify(initialDraftSnapshot)
        || Boolean(clearSecrets.aiKey || clearSecrets.aiFallbackKey || clearSecrets.ankiClientKey)
    );

    let unsavedConfirmOpen = false;

    function requestClose(): boolean | "keep" {
        if (saveBusy) return "keep";
        if (searchInput && typeof document !== "undefined" && document.activeElement === searchInput && searchQuery) {
            searchQuery = "";
            return "keep";
        }
        if (!isDirty) {
            ctx.close();
            return true;
        }
        if (unsavedConfirmOpen) return "keep";
        unsavedConfirmOpen = true;
        confirmDialog({
            title: t.settings.unsavedTitle,
            content: `<div class="b3-typography">${t.settings.unsavedDesc}</div>`,
            confirm: () => {
                unsavedConfirmOpen = false;
                ctx.close();
            },
            cancel: () => {
                unsavedConfirmOpen = false;
            },
        });
        return "keep";
    }

    $effect(() => {
        ctx.registerBeforeClose?.(requestClose);
        return () => ctx.registerBeforeClose?.(null);
    });

    /**
     * WO-01 交接：全仓最后一条未接浮层栈的「Esc 捕获劫持」。
     * 传入 surfaceId 后焦点陷阱不再在捕获阶段吞 Esc，改由 lvSurfaceStack 栈顶仲裁
     * （设置页里再弹出抽屉/弹窗时子层先关，设置页不被一起关掉）；释放后下一轮任务把焦点还给触发按钮。
     */
    let settingsRoot = $state<HTMLElement | null>(null);
    $effect(() => {
        const el = settingsRoot;
        if (!el) return;
        const prevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        const passiveOpen = isSettingsMobileViewport();
        const trap: FocusTrap = trapFocus(el, {
            onEscape: requestClose,
            restoreOnRelease: false,
            surfaceId: "lv-settings-panel",
            surfaceType: "dialog",
            initialFocus: passiveOpen ? el : undefined,
        });
        return () => {
            trap.release();
            restoreFocusAfterClose(prevFocus, el);
        };
    });

    /**
     * WO-11：复习引擎切换即时生效。
     * 只把这一字段写进宿主（其它未保存改动不跟着落盘），并同步初始快照，
     * 避免「切了引擎就变成有未保存修改」的假 dirty。
     */
    function switchReviewEngine(raw: string) {
        const next = normalizeReviewEngine(raw);
        if (next === draft.reviewEngine) return;
        initialDraftSnapshot.reviewEngine = next;
        draft.reviewEngine = next;
        try {
            ctx.onReviewEngineChange?.(next);
        } catch {
            // 旧宿主没有钩子时，随下方保存一起落盘
        }
    }

    async function save() {
        if (saveBusy) return;
        draft.dailyNewTarget = Math.max(0, Number(draft.dailyNewTarget) || 0);
        draft.dailyReviewTarget = Math.max(0, Number(draft.dailyReviewTarget) || 0);
        draft.timeoutSeconds = Math.min(3600, Math.max(5, Number(draft.timeoutSeconds) || 60));
        draft.answerTimeCapSec = Math.min(3600, Math.max(5, Number(draft.answerTimeCapSec) || 60));
        draft.leechThreshold = Math.max(1, Number(draft.leechThreshold) || 8);
        saveBusy = true;
        saveError = "";
        try {
            const payload = (clearSecrets.aiKey || clearSecrets.aiFallbackKey || clearSecrets.ankiClientKey)
                ? { ...draft, __clearSecrets: { ...clearSecrets } }
                : draft;
            await ctx.save(payload as LvCardsSettings);
            ctx.close();
        } catch (e: any) {
            saveError = e?.message || t.settings.saveFail || t.storageWriteFail || "Save failed, try again";
        } finally {
            saveBusy = false;
        }
    }

    function onWindowKeydown(e: KeyboardEvent) {
        if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && !saveBusy) {
            e.preventDefault();
            void save();
        }
    }
</script>

<svelte:window onkeydown={onWindowKeydown} />

<div
    class="lv-settings lv-cards-settings b3-typography"
    class:lv-settings--input-focused={inputFocused}
    tabindex="-1"
    onfocusin={syncSettingsInputFocus}
    onfocusout={syncSettingsInputFocus}
    bind:this={settingsRoot}
>

    <!-- T09 三件套（docs/40）：搜索定位 + 分类胶囊页签独立分行，零重叠裁切 -->
    <div class="lv-settings-head">
        <div class="lv-searchbar">
            <span class="lv-searchbar-icon"><LvIcon name="search" size={14} /></span>
            <input
                bind:this={searchInput}
                class="b3-text-field fn__flex-1"
                placeholder={t.settings.searchPlaceholder ?? "搜索配置项 (如: 快捷键 / 音效 / 目标 / AI / 导出)..."}
                aria-label={t.settings.searchPlaceholder ?? "搜索配置项"}
                spellcheck="false"
                autocomplete="off"
                bind:value={searchQuery}
                onkeydown={(e) => { if (isImeComposing(e)) return; if (e.key === "Escape" && searchQuery) { e.stopPropagation(); searchQuery = ""; } }}
            />
            {#if searchQuery.trim()}
                <button
                    type="button"
                    class="b3-button b3-button--small b3-button--text lv-searchbar-clear"
                    title="清空搜索"
                    onclick={() => { searchQuery = ""; searchInput?.focus(); }}
                >
                    <LvIcon name="close" size={13} />
                </button>
            {/if}
        </div>
        {#if searchQuery.trim() && matchedSectionCount > 0}
            <div class="lv-search-summary">
                <span class="ft__smaller ft__on-surface">{t.settings.searchMatched.replace("${n}", String(matchedSectionCount))}</span>
            </div>
        {/if}
        {#if !searchQuery.trim() && sectionScope !== "imports"}
            <nav class="lv-settings-nav-rail" aria-label="设置快速导航">
                <button type="button" class="lv-settings-nav-chip" onclick={() => scrollToSection("sec-persona")}>
                    <LvIcon name="target" size={13} /> <span>{t.settings.personaSection ?? "学习画像"}</span>
                </button>
                <button type="button" class="lv-settings-nav-chip" onclick={() => scrollToSection("sec-modules")}>
                    <LvIcon name="cards" size={13} /> <span>{t.settings.modules ?? "功能模块"}</span>
                </button>
                <button type="button" class="lv-settings-nav-chip" onclick={() => scrollToSection("sec-studyRhythm")}>
                    <LvIcon name="timer" size={13} /> <span>{t.settings.studyRhythm ?? "学习节奏"}</span>
                </button>
                <button type="button" class="lv-settings-nav-chip" onclick={() => scrollToSection("sec-studyAnswer")}>
                    <LvIcon name="zap" size={13} /> <span>{t.settings.studyAnswer ?? "作答偏好"}</span>
                </button>
                <button type="button" class="lv-settings-nav-chip" onclick={() => scrollToSection("sec-studyVoice")}>
                    <LvIcon name="bell" size={13} /> <span>{t.settings.studyVoice ?? "语音朗读"}</span>
                </button>
                <button type="button" class="lv-settings-nav-chip" onclick={() => scrollToSection("sec-appearance")}>
                    <LvIcon name="image" size={13} /> <span>{t.settings.appearance ?? "外观卡面"}</span>
                </button>
                <button type="button" class="lv-settings-nav-chip" onclick={() => scrollToSection("sec-aiSection")}>
                    <LvIcon name="cards" size={13} /> <span>{t.settings.aiSection ?? "AI服务商"}</span>
                </button>
                <button type="button" class="lv-settings-nav-chip" onclick={() => scrollToSection("sec-ankiSection")}>
                    <LvIcon name="book" size={13} /> <span>{t.settings.ankiSection ?? "导入导出"}</span>
                </button>
                <button type="button" class="lv-settings-nav-chip" onclick={() => scrollToSection("sec-dataSection")}>
                    <LvIcon name="moon" size={13} /> <span>{t.settings.dataSection ?? "数据备份"}</span>
                </button>
            </nav>
        {/if}
    </div>
    <div class="lv-settings-body">
    {#if sectionScope === "imports"}
        <div class="lv-notice lv-import-scope">
            <strong>{t.settings.importsTitle}</strong>
            <span>{t.settings.importsHint}</span>
            <button type="button" class="b3-button b3-button--outline" onclick={showAllSettings}>{t.settings.showAllSettings}</button>
        </div>
    {/if}
    {#if searchQuery.trim() && !Object.keys(SECTION_KEYWORDS).some(sectionMatches)}
        <div class="lv-notice" role="status">{t.settings.searchEmpty}</div>
    {/if}
    {#if sectionMatches("persona")}
    <LvSection id="sec-persona" title={t.settings.personaSection}>
        <div class="fn__flex fn__flex-wrap lv-personas">
            {#each PERSONA_PRESETS as p (p.id)}
                <button
                    class="lv-persona"
                    class:lv-persona-active={draft.persona === p.id}
                    onclick={() => applyPersona(p)}
                >
                    <div class="lv-persona-name">{t[p.nameKey]}</div>
                    <div class="ft__smaller ft__on-surface">{t[p.descKey]}</div>
                </button>
            {/each}
            <div class="lv-persona lv-persona--custom" class:lv-persona-active={draft.persona === "custom"}>
                <div class="lv-persona-name">{t.personaCustom}</div>
                <div class="ft__smaller ft__on-surface">{t.personaCustom_desc}</div>
            </div>
        </div>
        <div class="fn__flex fn__flex-wrap" style="gap: var(--lv-sp-2); margin-top: var(--lv-sp-2)">
            <button class="b3-button b3-button--outline b3-button--small lv-btn-tool" onclick={exportPersona}>
                <LvIcon name="book" size={12} />
                <span>{t.settings.personaExport}</span>
            </button>
            <button type="button" class="b3-button b3-button--outline b3-button--small lv-btn-tool" aria-label={t.settings.personaImport} onclick={() => personaFile?.click()}>
                <LvIcon name="inbox" size={12} />
                <span>{t.settings.personaImport}</span>
            </button>
            <input bind:this={personaFile} type="file" accept="application/json,.json" aria-label={t.settings.personaImport} hidden onchange={importPersona} />
        </div>
    </LvSection>
    {/if}

    {#if sectionMatches("modules")}
    <LvSection id="sec-modules" title={t.settings.modules}>
        <!-- BI-14：界面模式（simple=隐藏考试/维护等高级入口；纯显示控制，不删配置） -->
        <LvRow label={t.settings.uiModeLabel} hint={t.settings.uiModeHint}>
            {#snippet children()}
                <LvSelect
                    bind:value={draft.uiMode}
                    options={[
                        { value: "simple", label: t.settings.uiModeSimple },
                        { value: "advanced", label: t.settings.uiModeAdvanced },
                    ]}
                />
            {/snippet}
        </LvRow>
        <LvRow label={t.settings.topbarDirectReviewLabel ?? "顶栏点击直达复习"} hint={t.settings.topbarDirectReviewHint ?? ""}>
            {#snippet children()}
                <LvSwitch bind:checked={draft.topbarDirectReview} ariaLabel={t.settings.topbarDirectReviewLabel ?? "顶栏点击直达复习"} />
            {/snippet}
        </LvRow>
        {#each MODULE_DEFS as m (m.id)}
            <LvRow label={t.modules[m.nameKey]} hint={m.locked ? t.settings.lockedModule : t.modules[m.descKey]}>
                {#snippet children()}
                    <LvSwitch
                        checked={m.locked ? true : Boolean(draft.modules[m.id])}
                        disabled={m.locked}
                        ariaLabel={t.modules[m.nameKey]}
                        onchange={(val) => toggleModule(m.id, val)}
                    />
                {/snippet}
            </LvRow>
        {/each}
    </LvSection>
    {/if}

    <!-- 学习偏好四区（13-W10）：节奏与目标 / 评分与作答 / 朗读与音效 / 提醒与免打扰 -->
    {#if sectionMatches("studyRhythm")}
    <LvSection id="sec-studyRhythm" title={t.settings.studyRhythm}>
        {#snippet actions()}
            <button
                type="button"
                class="b3-button b3-button--small b3-button--text lv-btn-tool"
                title="恢复学习节奏默认设置"
                onclick={() => resetSectionDefaults("studyRhythm")}
            >
                <LvIcon name="refresh" size={12} />
                <span>{t.settings.resetSectionCta}</span>
            </button>
        {/snippet}
        <LvRow
            label="复习引擎"
            hint="小驴沉浸工作台＝插件内复习（默认）；思源原生＝用 3.9 原生复习面板，评分仍回流统计与打卡（伴侣模式，不重复记账）。切换即时生效，首页同一开关。思源原生仅桌面端生效：移动端没有原生复习面板，会自动用小驴工作台并明确提示。"
        >
            <LvSegmented
                ariaLabel="复习引擎"
                options={[
                    { value: "plugin", label: "小驴工作台", title: "在小驴闪卡复习页复习（全平台可用）" },
                    { value: "native", label: "思源原生", title: "用思源 3.9 原生复习面板复习，评分事件回流插件统计与打卡；仅桌面端生效，移动端自动回退小驴工作台" },
                ]}
                value={draft.reviewEngine}
                onchange={switchReviewEngine}
            />
        </LvRow>
        <LvRow label={t.settings.dailyNewTarget} hint="推荐默认 10 张，设为 0 则不设每日目标">
            <input class="b3-text-field fn__size-60" type="number" inputmode="numeric" min="0" aria-label={t.settings.dailyNewTarget} bind:value={draft.dailyNewTarget} />
        </LvRow>
        <LvRow label={t.settings.dailyReviewTarget} hint="推荐默认 20 张，设为 0 则不设每日目标">
            <input class="b3-text-field fn__size-60" type="number" inputmode="numeric" min="0" aria-label={t.settings.dailyReviewTarget} bind:value={draft.dailyReviewTarget} />
        </LvRow>
        <LvRow label={t.settings.batchLimit} hint={t.settings.batchLimitHint}>
            <input class="b3-text-field fn__size-60" type="number" inputmode="numeric" min="0" aria-label={t.settings.batchLimit} bind:value={draft.batchLimit} />
        </LvRow>
        <LvRow label={t.settings.randomOrder}>
            <LvSwitch bind:checked={draft.randomOrder} />
        </LvRow>
        <LvRow label={t.settings.burySiblings ?? "同源兄弟卡防剧透推迟"} hint={t.settings.burySiblingsHint}>
            <LvSwitch bind:checked={draft.burySiblings} />
        </LvRow>
        <LvRow label={t.settings.checkinIntegration ?? "小驴打卡生态联动"} hint={t.settings.checkinIntegrationHint ?? "完成复习时自动记录打卡计数；留空将自动匹配包含「闪卡」或「复习」的项目"}>
            {#if checkinInstalled && checkinItems.length > 0}
                <select class="b3-select fn__flex-1" bind:value={draft.checkinItemId} aria-label="小驴打卡联动条目">
                    <option value="">{t.settings.checkinNone ?? "智能自动匹配（默认）"}</option>
                    {#each checkinItems as item (item.id)}
                        {@const isRec = item.name.includes("闪卡") || item.name.includes("复习") || item.name.toLowerCase().includes("cards")}
                        <option value={item.id}>{item.name} ({item.kind || "计数"}){isRec ? " ★推荐" : ""}</option>
                    {/each}
                </select>
            {:else}
                <input class="b3-text-field fn__size-200" type="text" placeholder={t.settings.checkinPlaceholder ?? "输入小驴打卡项目 ID（如 chk-xxx）"} bind:value={draft.checkinItemId} />
            {/if}
        </LvRow>
        <LvRow label={t.settings.reverseOrder} hint={t.settings.reverseOrderHint}>
            <LvSwitch bind:checked={draft.reverseOrder} />
        </LvRow>
        <LvRow label={t.settings.hideMetaUntilAnswer} hint={t.settings.hideMetaHint}>
            <LvSwitch bind:checked={draft.hideMetaUntilAnswer} />
        </LvRow>
        <LvRow label={t.settings.docMicroReviewLabel ?? "文档内微复习浮窗"} hint={t.settings.docMicroReviewHint}>
            <LvSwitch bind:checked={draft.docMicroReviewEnabled} />
        </LvRow>
        <LvRow label={t.settings.requeueAgain} hint={t.settings.requeueAgainHint}>
            <LvSwitch bind:checked={draft.requeueAgain} />
        </LvRow>
        <LvRow label={t.settings.dailyTipEnabled} hint={t.settings.dailyTipHint}>
            <LvSwitch bind:checked={draft.dailyTipEnabled} />
        </LvRow>
        <LvRow label={t.settings.leechThreshold} hint="默认 8 次，达到该遗忘次数时标记为易混淆卡">
            <input class="b3-text-field fn__size-60" type="number" inputmode="numeric" min="1" aria-label={t.settings.leechThreshold} bind:value={draft.leechThreshold} />
        </LvRow>
    </LvSection>
    {/if}

    {#if sectionMatches("studyAnswer")}
    <LvSection id="sec-studyAnswer" title={t.settings.studyAnswer}>
        {#snippet actions()}
            <button
                type="button"
                class="b3-button b3-button--small b3-button--text lv-btn-tool"
                title="恢复作答偏好默认设置"
                onclick={() => resetSectionDefaults("studyAnswer")}
            >
                <LvIcon name="refresh" size={12} />
                <span>{t.settings.resetSectionCta}</span>
            </button>
        {/snippet}
        <!-- T-P1-05（BX-4）：作答偏好即时预览——评分按钮/快捷键/超时/打字与选择模式随 draft 实时更新 -->
        <div class="lv-card2 lv-settings-answer-preview" data-lv="settings-answer-preview" data-rating-style={draft.ratingStyle} data-rating-scheme={draft.ratingKeyScheme || "both"} data-timeout-mode={draft.timeoutMode}>
            <div class="lv-eyebrow">{t.settings.answerPreviewTitle ?? "作答预览"}</div>
            <div class="ft__smaller ft__on-surface" style="margin: calc(var(--lv-space-unit) * 1) 0 var(--lv-sp-2)">{t.settings.answerPreviewSub ?? "改动立即反映在这里，仅作轻量示意。"}</div>
            <div class="lv-settings-answer-sample">
                <div class="ft__smaller" style="font-weight: var(--lv-fw-semibold)">{t.settings.previewQ}</div>
                <div class="ft__smaller ft__on-surface" style="margin-top: var(--lv-space-unit)">{t.settings.previewA}</div>
            </div>
            <div class="lv-settings-preview-rating" data-lv="settings-answer-ratings" style="margin-top: var(--lv-sp-2); display: flex; gap: var(--lv-sp-1); flex-wrap: wrap;">
                {#if draft.ratingStyle === "three"}
                    <span class="lv-chip2 lv-chip2--warn">{t.review?.unknown ?? "不认识"} <span class="lv-settings-preview-key" data-lv="settings-preview-key">{answerPreviewKeys[0]}</span></span>
                    <span class="lv-chip2 lv-chip2--default">{t.review?.vague ?? "模糊"} <span class="lv-settings-preview-key">{answerPreviewKeys[1]}</span></span>
                    <span class="lv-chip2 lv-chip2--primary">{t.review?.know ?? "认识"} <span class="lv-settings-preview-key">{answerPreviewKeys[2]}</span></span>
                {:else}
                    <span class="lv-chip2 lv-chip2--warn">{t.review?.againBtn ?? "遗忘"} <span class="lv-settings-preview-key">{answerPreviewKeys[0]}</span></span>
                    <span class="lv-chip2 lv-chip2--default">{t.review?.hard ?? "困难"} <span class="lv-settings-preview-key">{answerPreviewKeys[1]}</span></span>
                    <span class="lv-chip2 lv-chip2--primary">{t.review?.good ?? "良好"} <span class="lv-settings-preview-key">{answerPreviewKeys[2]}</span></span>
                    <span class="lv-chip2 lv-chip2--primary">{t.review?.easy ?? "简单"} <span class="lv-settings-preview-key">{answerPreviewKeys[3]}</span></span>
                {/if}
            </div>
            <div class="fn__flex ft__smaller ft__on-surface" style="gap: var(--lv-sp-2); flex-wrap: wrap; margin-top: var(--lv-sp-2)">
                <span class="lv-chip2 lv-chip2--default" data-lv="settings-preview-timeout">
                    {#if draft.timeoutMode === "off" || !draft.timeoutMode}
                        {t.settings.previewTimeoutOff ?? "不超时"}
                    {:else}
                        ⏱ {draft.timeoutSeconds}s · {draft.timeoutMode === "forget" ? (t.settings.timeoutForget ?? "超时按遗忘") : (t.settings.previewTimeoutReveal ?? "超时自动翻面")}
                    {/if}
                </span>
                {#if draft.typingEnabled}
                    <span class="lv-chip2 lv-chip2--primary" data-lv="settings-preview-typing">{t.settings.previewTypingOn ?? "打字作答已开启"}{draft.typingStrict ? ` · ${t.settings.typingStrict}` : ""}</span>
                {/if}
                {#if draft.choiceEnabled}
                    <span class="lv-chip2 lv-chip2--primary" data-lv="settings-preview-choice">{t.settings.previewChoiceOn ?? "选择题作答已开启"}</span>
                {/if}
            </div>
        </div>
        <LvRow label={t.settings.ratingStyle}>
            <LvSegmented
                options={[
                    { value: "four", label: t.settings.ratingFour },
                    { value: "three", label: t.settings.ratingThree },
                ]}
                value={draft.ratingStyle}
                onchange={(v) => (draft.ratingStyle = v as "four" | "three")}
            />
        </LvRow>

        <LvRow label={t.settings.ratingKeyScheme ?? "评分快捷键方案"}>
            <LvSegmented
                options={[
                    { value: "number", label: t.settings.ratingKeySchemeNumber ?? "数字键 (1-4)" },
                    { value: "jkl", label: t.settings.ratingKeySchemeJkl ?? "人体工学 (J/K/L/;)" },
                    { value: "both", label: t.settings.ratingKeySchemeBoth ?? "双键位并存" },
                ]}
                value={draft.ratingKeyScheme || "both"}
                onchange={(v) => (draft.ratingKeyScheme = v as "number" | "jkl" | "both")}
            />
        </LvRow>

        <!-- T09：生效来源显示（docs/40）——全局默认 + 本场覆盖口径 -->
        <div class="lv-notice">{t.settings.effectiveSource.replace("${v}", draft.ratingStyle === "four" ? t.settings.ratingFour : t.settings.ratingThree)}</div>
        <LvRow label={t.settings.timeoutMode}>
        <LvSelect
            bind:value={draft.timeoutMode}
            options={[
                { value: "off", label: t.settings.timeoutOff },
                { value: "reveal", label: t.settings.timeoutReveal },
                { value: "forget", label: t.settings.timeoutForget },
            ]}
        />
        </LvRow>
        {#if draft.timeoutMode !== "off"}
            <LvRow label={t.settings.timeoutSeconds}>
                <LvSlider value={draft.timeoutSeconds} min={5} max={600} step={5} suffix="s" onchange={(v) => (draft.timeoutSeconds = v)} />
            </LvRow>
        {/if}
        <!-- AQ-13：单卡作答耗时封顶（只影响本地统计，不改评分与到期） -->
        <LvRow label={t.settings.answerTimeCap} hint={t.settings.answerTimeCapHint}>
            <LvSlider value={draft.answerTimeCapSec} min={5} max={600} step={5} suffix="s" onchange={(v) => (draft.answerTimeCapSec = v)} />
        </LvRow>
        <LvRow label={t.settings.typingEnabled}>
            <LvSwitch bind:checked={draft.typingEnabled} />
        </LvRow>
        {#if draft.typingEnabled}
            <LvRow label={t.settings.typingStrict}>
                <LvSwitch bind:checked={draft.typingStrict} />
            </LvRow>
            <LvRow label={t.settings.dictationEnabled}>
                <LvSwitch bind:checked={draft.dictationEnabled} />
            </LvRow>
        {/if}
        <LvRow label={t.settings.choiceEnabled}>
            <LvSwitch bind:checked={draft.choiceEnabled} />
        </LvRow>
        <LvRow label="选择题选项乱序" hint="复习单选/多选题闪卡时随机打乱 A/B/C/D 顺序，打破位置记忆">
            <LvSwitch bind:checked={draft.shuffleChoiceOptions} />
        </LvRow>
        <LvRow label={t.settings.mixedRotationLabel} hint={t.settings.mixedRotationHint}>
            <LvSwitch bind:checked={draft.mixedRotation} />
        </LvRow>
    </LvSection>
    {/if}

    {#if sectionMatches("studyVoice")}
    <LvSection id="sec-studyVoice" title={t.settings.studyVoice}>
        {#snippet actions()}
            <button
                type="button"
                class="b3-button b3-button--small b3-button--text lv-btn-tool"
                title="恢复语音与音效默认设置"
                onclick={() => resetSectionDefaults("studyVoice")}
            >
                <LvIcon name="refresh" size={12} />
                <span>{t.settings.resetSectionCta}</span>
            </button>
        {/snippet}
        <LvRow label={t.settings.ttsEnabled}>
            <LvSwitch bind:checked={draft.ttsEnabled} />
        </LvRow>
        {#if draft.ttsEnabled}
            <LvRow label={t.settings.ttsRate}>
                <input class="b3-text-field fn__size-60" type="number" inputmode="numeric" min="0.5" max="2" step="0.1" aria-label={t.settings.ttsRate} bind:value={draft.ttsRate} />
            </LvRow>
            <LvRow label={t.settings.ttsVoice} hint={t.settings.ttsVoiceHint}>
                {#snippet children()}
                    <select class="b3-select fn__size-200" bind:value={draft.ttsVoice}>
                        <option value="">{t.settings.ttsVoiceDefault}</option>
                        {#each voices as v (v.name)}<option value={v.name}>{v.name}</option>{/each}
                    </select>
                {/snippet}
            </LvRow>
        {/if}
        <LvRow label={t.settings.sfxEnabled} hint={t.settings.sfxHint}>
            <LvSwitch bind:checked={draft.sfxEnabled} />
        </LvRow>
        {#if draft.sfxEnabled}
            <LvRow label={t.settings.sfxStyle}>
                <LvSegmented
                    options={[
                        { value: "chime", label: t.settings.sfxChime },
                        { value: "wood", label: t.settings.sfxWood },
                        { value: "bell", label: t.settings.sfxBell },
                    ]}
                    value={draft.sfxStyle}
                    onchange={(v) => (draft.sfxStyle = v as "chime" | "wood" | "bell")}
                />
            </LvRow>
        {/if}
    </LvSection>
    {/if}

    {#if sectionMatches("studyNotify")}
    <LvSection id="sec-studyNotify" title={t.settings.studyNotify}>
        {#snippet actions()}
            <button
                type="button"
                class="b3-button b3-button--small b3-button--text lv-btn-tool"
                title="恢复提醒与免打扰默认设置"
                onclick={() => resetSectionDefaults("studyNotify")}
            >
                <LvIcon name="refresh" size={12} />
                <span>{t.settings.resetSectionCta}</span>
            </button>
        {/snippet}
        <LvRow label={t.settings.quietStart} hint={t.settings.quietHint}>
            <input class="b3-text-field fn__size-60" type="time" bind:value={draft.quietStart} />
        </LvRow>
        <LvRow label={t.settings.quietEnd}>
            <input class="b3-text-field fn__size-60" type="time" bind:value={draft.quietEnd} />
        </LvRow>
        <LvRow label={t.settings.reminderEnabled}>
            <LvSwitch bind:checked={draft.reminderEnabled} />
        </LvRow>
        {#if draft.weeklyReportEnabled}
            <p class="hint" style="margin: 0 0 calc(var(--lv-space-unit) * 4)">{t.settings.weeklyReportHint}</p>
        {/if}
        <LvRow label={t.settings.weeklyReportEnabled}>
            <LvSwitch bind:checked={draft.weeklyReportEnabled} />
        </LvRow>
        {#if draft.reminderEnabled}
            <LvRow label={t.settings.reminderTime}>
                <input class="b3-text-field fn__size-60" type="time" bind:value={draft.reminderTime} />
            </LvRow>
            <LvRow label={t.settings.backlogDays}>
                <input class="b3-text-field fn__size-60" type="number" inputmode="numeric" min="1" aria-label={t.settings.backlogDays} bind:value={draft.backlogDays} />
            </LvRow>
        {/if}
    </LvSection>
    {/if}

    {#if sectionMatches("aiSection")}
    <LvSection id="sec-aiSection" title={t.settings.aiSection} sub={t.settings.aiSectionHint}>
        {#snippet actions()}
            <button
                type="button"
                class="b3-button b3-button--small b3-button--text lv-btn-tool"
                title="恢复 AI 配置默认设置"
                onclick={() => resetSectionDefaults("aiSection")}
            >
                <LvIcon name="refresh" size={12} />
                <span>{t.settings.resetSectionCta}</span>
            </button>
        {/snippet}
        <LvRow label={t.settings.targetNotebook} hint={t.settings.targetNotebookHint}>
            <div style="display:flex;flex-direction:column;align-items:flex-start;gap:var(--lv-sp-1);max-width:320px">
                <LvSelect
                    bind:value={draft.targetNotebookId}
                    disabled={notebookLoading && !notebookHasSnapshot || selectableNotebooks.length === 0}
                    options={[{ value: "", label: t.settings.targetNotebookFirst }, ...selectableNotebooks.map(n => ({ value: n.id, label: n.name }))]}
                    onchange={() => { notebookEncryptedReset = ""; }}
                />
                {#if notebookLoading}<span class="ft__smaller ft__on-surface" role="status" aria-busy="true">{t.settings.targetNotebookLoading}</span>{/if}
                {#if notebookError}
                    <div role="alert" aria-live="assertive" style="display:flex;flex-wrap:wrap;align-items:center;gap:var(--lv-sp-2);color: var(--lv-color-danger);overflow-wrap:anywhere;max-width:48em;text-wrap:pretty;line-height:var(--lv-lh-reading, 1.65);">
                        <span>{notebookError}</span>
                        <button class="b3-button b3-button--small" disabled={notebookLoading} onclick={loadNotebooks}>{t.settings.targetNotebookRetry}</button>
                    </div>
                {:else if notebookHasSnapshot && notebooks.length === 0}
                    <span class="ft__smaller ft__on-surface" role="status">{t.settings.targetNotebookEmpty}</span>
                {/if}
                <!-- WO-06：加密本不进下拉，且原值被取消时明确说明，不静默换成“第一个笔记本” -->
                {#if notebookEncryptedReset}
                    <span class="ft__smaller" role="status" style="color: var(--lv-color-warning)">
                        {t.settings.targetNotebookEncryptedCurrent.replace("${name}", notebookEncryptedReset)}
                    </span>
                {/if}
                {#if hiddenEncryptedNotebookCount > 0}
                    <span class="ft__smaller ft__on-surface" role="status">
                        {t.settings.targetNotebookEncryptedHidden.replace("${n}", String(hiddenEncryptedNotebookCount))}
                    </span>
                {/if}
            </div>
        </LvRow>
        <LvRow label={t.settings.markerEnabled} hint={t.settings.markerEnabledHint}>
            <LvSwitch bind:checked={draft.markerEnabled} />
        </LvRow>
        <LvRow label={t.settings.aiMode} hint={`当前去向：${aiRouteInfo.label}${aiRouteInfo.blockedReason ? `；${aiRouteInfo.blockedReason}` : ""}；受小驴生态隐私开关（仅思源内置 AI / 共享密钥授权）统一闸门约束，不静默绕过外发`}>
            {#snippet children()}
                <LvSelect
                    bind:value={draft.aiMode}
                    options={[
                        { value: "siyuan", label: t.settings.aiModeSiyuan },
                        { value: "custom", label: t.settings.aiModeCustom },
                    ]}
                />
                <LvChip tone={aiRouteInfo.first.includes("思源") ? "primary" : "default"}>{aiRouteInfo.first}</LvChip>
            {/snippet}
        </LvRow>
            {#if draft.aiMode === "custom"}
                {#if customMissingKey}
                    <!-- topic#108：独立警示条（不放进 LvRow 的 label，避免按钮可访问名被整行文案吞掉） -->
                    <div
                        class="fn__flex"
                        style="gap: var(--lv-sp-2); align-items: flex-start; justify-content: space-between; flex-wrap: wrap; padding: var(--lv-sp-2) var(--lv-sp-3); border: 1px solid var(--lv-border); border-radius: var(--lv-r-card, 12px); background: color-mix(in srgb, var(--lv-color-warning) 8%, transparent);"
                    >
                        <div class="fn__flex" style="gap: var(--lv-sp-2); align-items: flex-start; min-width: 0; flex: 1 1 260px;">
                            <LvIcon name="warning" size={14} />
                            <div>
                                <div style="font-weight: var(--lv-fw-semibold)">{t.settings.aiCustomKeyMissing ?? "custom 未配置 Key"}</div>
                                <div class="ft__smaller ft__on-surface" role="status">
                                    {#if aiAutoFallbackActive}
                                        {t.settings.aiCustomKeyAutoFallbackHint ?? "当前自动使用思源内置 AI（原自定义端点缺 Key）；自定义端点与模型已保留，补填 Key 后恢复自定义直连，或点右侧按钮显式切到内置 AI。"}
                                    {:else}
                                        {t.settings.aiCustomKeyMissingHint ?? "当前为自定义 AI，但安全槽位中没有 Key。若思源「设置 → AI」已启用内置 AI，AI 制卡会自动改用内置 AI；补填 Key 后恢复自定义直连。不会静默外发。"}
                                    {/if}
                                </div>
                            </div>
                        </div>
                        <button
                            type="button"
                            class="b3-button b3-button--small b3-button--outline"
                            onclick={switchToSiyuanAi}
                        >
                            <LvIcon name="zap" size={13} />
                            <span>{t.settings.aiSwitchToSiyuan ?? "切到内置 AI"}</span>
                        </button>
                    </div>
                {/if}
                <LvRow label={t.settings.aiEndpointPreset ?? "服务商快速预设"}>
                    {#snippet children()}
                        <select
                            class="b3-select b3-button--small"
                            style="padding-right: 26px; max-width: 100%;"
                            aria-label={t.settings.aiEndpointPreset ?? "服务商快速预设"}
                            onchange={(e: Event) => {
                                const val = (e.target as HTMLSelectElement).value;
                                const p = ENDPOINT_PRESETS.find(x => x.id === val);
                                if (p) {
                                    draft.aiEndpoint = p.apiBase;
                                    draft.aiModel = p.defaultModel;
                                    if (p.isLocal && !draft.aiKey && !draft.aiKeyConfigured) {
                                        draft.aiKey = "ollama";
                                    }
                                }
                                (e.target as HTMLSelectElement).value = "";
                            }}
                        >
                            <option value="">{t.settings.aiEndpointPresetSelect ?? "选择预设 (OpenAI / DeepSeek / Ollama...)"}</option>
                            {#each ENDPOINT_PRESETS as p (p.id)}
                                <option value={p.id}>{p.label}</option>
                            {/each}
                        </select>
                    {/snippet}
                </LvRow>
                <LvRow label={t.settings.aiEndpoint}>
                <LvInput bind:value={draft.aiEndpoint} placeholder="https://api.example.com/v1" width="200px" />
                </LvRow>
            <LvRow label={t.settings.aiModel} hint={modelRegistryHint()}>
                {#snippet children()}
                    <div class="fn__flex" style="gap: calc(var(--lv-space-unit) * 3); align-items: center; flex-wrap: wrap">
                        <LvInput bind:value={draft.aiModel} placeholder="gpt-4o-mini" width="160px" />
                        <!-- BU-18 模型能力注册表：快选只列 active 在册模型（失效模型不出现） -->
                        <select
                            class="b3-select b3-button--small"
                            style="padding-right: 26px;"
                            aria-label={t.settings.aiModelPreset}
                            onchange={(e: Event) => {
                                const id = (e.target as HTMLSelectElement).value;
                                if (id) { draft.aiModel = id; }
                                (e.target as HTMLSelectElement).value = "";
                            }}
                        >
                            <option value="">{t.settings.aiModelPreset}</option>
                            {#each selectableModelOptions() as o (o.value)}
                                <option value={o.value}>{o.label}</option>
                            {/each}
                        </select>
                    </div>
                {/snippet}
            </LvRow>
            <LvRow label={t.settings.aiKey} hint={t.settings.aiKeyHint}>
                {#snippet children()}
                    <div class="fn__flex" style="gap: var(--lv-sp-2); align-items: center; flex-wrap: wrap">
                        <LvInput
                            bind:value={draft.aiKey}
                            type="password"
                            width="200px"
                            placeholder={draft.aiKeyConfigured && !clearSecrets.aiKey ? "已绑定安全密钥（留空不变）" : "sk-..."}
                            oninput={(v) => markSecretTyped("aiKey", v)}
                        />
                        {#if draft.aiKeyConfigured && !clearSecrets.aiKey && !draft.aiKey}
                            <LvChip tone="primary">{t.settings.secretBoundChip}</LvChip>
                            <button
                                type="button"
                                class="b3-button b3-button--small b3-button--outline"
                                onclick={() => markSecretCleared("aiKey")}
                            >{t.settings.clearSecret}</button>
                        {/if}
                    </div>
                {/snippet}
            </LvRow>
            <LvRow label="连通性测试" hint="向当前配置的自定义服务商端点发送测试消息以验证可用性">
                {#snippet children()}
                    <div style="display: flex; flex-direction: column; gap: var(--lv-sp-2); width: 100%;">
                        <div class="fn__flex" style="gap: var(--lv-sp-2); align-items: center; flex-wrap: wrap">
                            <button
                                type="button"
                                class="b3-button b3-button--outline lv-btn-tool"
                                disabled={aiTestingBusy || !draft.aiEndpoint}
                                onclick={testCustomAi}
                            >
                                <LvIcon name="zap" size={13} />
                                <span>{aiTestingBusy ? "测试中…" : "测试 AI 连接"}</span>
                            </button>
                            {#if aiTestResult}
                                <span class="ft__smaller" style={aiTestResult.ok ? "color: var(--lv-color-success)" : "color: var(--lv-color-danger)"}>
                                    {aiTestResult.msg}
                                </span>
                            {/if}
                        </div>
                        {#if aiTestingBusy}
                            <div class="lv-ai-thinking lv-ai-thinking--compact" role="status" aria-live="polite" style="background: color-mix(in srgb, var(--b3-theme-surface) 95%, transparent); border: 1px solid var(--lv-border); border-radius: var(--lv-r-card, 12px);">
                                <div class="lv-ai-thinking__glow">
                                    <span class="lv-ai-thinking__icon">{aiTestProgress.stageIcon}</span>
                                </div>
                                <div class="lv-ai-thinking__stage">{aiTestProgress.stageText}</div>
                                <div class="lv-ai-thinking__timer">{t.settings.aiTestThinkingPrefix}<b>{aiTestProgress.elapsedSec}</b>{t.settings.aiTestThinkingSuffix}</div>
                                <div class="lv-ai-thinking__progress"><div class="lv-ai-thinking__bar"></div></div>
                                <button type="button" class="b3-button b3-button--cancel lv-ai-thinking__cancel" onclick={cancelCustomAiTest}>
                                    {t.settings.aiTestCancel}
                                </button>
                            </div>
                        {/if}
                    </div>
                {/snippet}
            </LvRow>
            <LvRow label={t.settings.aiFallbackEndpoint} hint={t.settings.aiFallbackHint}>
                <LvInput bind:value={draft.aiFallbackEndpoint} placeholder="https://backup.example.com/v1" width="200px" />
            </LvRow>
            {#if draft.aiFallbackEndpoint}
                <LvRow label={t.settings.aiFallbackModel}>
                    <LvInput bind:value={draft.aiFallbackModel} placeholder="gpt-4o-mini" width="200px" />
                </LvRow>
                <LvRow label={t.settings.aiFallbackKey}>
                    {#snippet children()}
                        <div class="fn__flex" style="gap: var(--lv-sp-2); align-items: center; flex-wrap: wrap">
                            <LvInput
                                bind:value={draft.aiFallbackKey}
                                type="password"
                                width="200px"
                                placeholder={draft.aiFallbackKeyConfigured && !clearSecrets.aiFallbackKey ? "已绑定安全密钥（留空不变）" : "sk-..."}
                                oninput={(v) => markSecretTyped("aiFallbackKey", v)}
                            />
                            {#if draft.aiFallbackKeyConfigured && !clearSecrets.aiFallbackKey && !draft.aiFallbackKey}
                                <LvChip tone="primary">{t.settings.secretBoundChip}</LvChip>
                                <button
                                    type="button"
                                    class="b3-button b3-button--small b3-button--outline"
                                    onclick={() => markSecretCleared("aiFallbackKey")}
                                >{t.settings.clearSecret}</button>
                            {/if}
                        </div>
                    {/snippet}
                </LvRow>
            {/if}
            <LvRow label={t.settings.aiPromptTemplate} hint={t.settings.aiPromptTemplateHint}>
                {#snippet children()}
                    <!-- BU-5 收口（v0.163.0）：预置模板单一事实源=注册表；WO-06 起只列可生成制卡的子集 -->
                    <div class="fn__flex fn__flex-wrap" style="gap: calc(var(--lv-space-unit) * 3); margin-bottom: 6px">
                        <select
                            class="b3-select b3-button--small"
                            aria-label={t.settings.aiPromptTemplate}
                            value={promptTemplateState.id}
                            onchange={(e: Event) => {
                                const id = (e.target as HTMLSelectElement).value;
                                const tpl = cardsPromptTemplates.find(x => x.id === id);
                                draft.aiPromptTemplate = tpl ? tpl.systemPrompt : "";
                            }}
                        >
                            <option value="">{t.settings.aiPromptPick}</option>
                            {#each cardsPromptTemplates as tpl (tpl.id)}
                                <option value={tpl.id}>{(t as any)[tpl.nameKey] ?? tpl.nameKey}</option>
                            {/each}
                        </select>
                        <button class="b3-button b3-button--small" onclick={() => (draft.aiPromptTemplate = "")}>{t.settings.aiPromptReset}</button>
                    </div>
                    <!-- 过滤口径对用户可见：为什么只有这几项、历史值为何不适用 -->
                    <div class="ft__smaller ft__on-surface" style="margin-bottom: 6px">
                        {t.settings.aiPromptTemplateCardsOnly
                            .replace("${shown}", String(cardsPromptTemplates.length))
                            .replace("${total}", String(cardsPromptTemplates.length + incompatiblePromptTemplateCount))}
                    </div>
                    {#if promptTemplateState.kind === "incompatible"}
                        <div class="lv-notice lv-notice--warn" role="status">
                            <span>{t.settings.aiPromptTemplateIncompatible.replace("${name}", promptTemplateState.name)}</span>
                        </div>
                    {/if}
                    <textarea class="b3-text-field fn__size-200" rows="4" style="width: 100%; resize: vertical" bind:value={draft.aiPromptTemplate}></textarea>
                {/snippet}
            </LvRow>
            {/if}
            {#if ctx.killswitch}
                <!-- BU-31：紧急停用/撤销同意（停用即清理待发队列；卡片与正式复习不受影响）。
                     安全阀对思源内置 AI 同样有意义，不能随 custom 模式条件块隐藏（审计 F-2 修复） -->
                <LvRow label={t.settings.aiKillTitle} hint={t.settings.aiKillHint}>
                    {#snippet children()}
                        <div class="fn__flex fn__flex-wrap" style="gap: calc(var(--lv-space-unit) * 3); align-items: center">
                            {#if ks.revoked}
                                <button class="b3-button b3-button--small" disabled={ksBusy} onclick={() => applyKill("grant")}>{t.settings.aiKillGrant}</button>
                                <LvChip tone="error">{t.settings.aiKillRevokedChip}</LvChip>
                            {:else}
                                <button class="b3-button b3-button--small" disabled={ksBusy} onclick={() => applyKill("revoke")}>{t.settings.aiKillRevoke}</button>
                            {/if}
                            {#if providerDisabled}
                                <button class="b3-button b3-button--small" disabled={ksBusy} onclick={() => applyKill("resumeAll")}>{t.settings.aiKillResume}</button>
                                <LvChip tone="warn">{t.settings.aiKillStoppedChip}</LvChip>
                            {:else}
                                <button class="b3-button b3-button--small" disabled={ksBusy} onclick={() => applyKill("stopCurrent")}>{t.settings.aiKillStop}</button>
                            {/if}
                        </div>
                        <div class="ft__smaller ft__on-surface" style="margin-top: calc(var(--lv-space-unit) * 2)">
                            {t.settings.aiKillLast}{lastEventText()}
                        </div>
                    {/snippet}
                </LvRow>
            {/if}
            <!-- BU-8：自定义敏感词（发送前扫描提示脱敏，仅本地；思源内置 AI 与自定义端点都生效） -->
            <LvRow label={t.settings.aiSensitiveTerms} hint={t.settings.aiSensitiveTermsHint}>
                <LvInput bind:value={draft.aiSensitiveTerms} placeholder="projectblue, 项目代号" width="200px" />
            </LvRow>
            {#if ctx.costLedger}
                <!-- BU-24：月度 token 预算（超限阻断出卡；手工路径不受限；账本只记 token/模型，不含内容） -->
                <LvRow label={t.settings.aiCostBudget} hint={t.settings.aiCostBudgetHint}>
                    {#snippet children()}
                        <div class="fn__flex" style="gap: calc(var(--lv-space-unit) * 4); align-items: center; flex-wrap: wrap">
                            <LvSwitch bind:checked={draft.aiCostBudgetEnabled} />
                            <span class="ft__smaller ft__on-surface">{t.settings.aiCostMonthlyCap}</span>
                            <input class="b3-text-field fn__size-60" type="number" inputmode="numeric" min="0" aria-label={t.settings.aiCostMonthlyCap} bind:value={draft.aiCostMonthlyCap} />
                            <span class="ft__smaller ft__on-surface">{t.settings.aiCostUsed.replace("${n}", String(ctx.costLedger.monthUsed()))}</span>
                        </div>
                    {/snippet}
                </LvRow>
            {/if}
    </LvSection>
    {/if}

    {#if sectionMatches("ankiSection")}
    <LvSection id="sec-ankiSection" title={t.settings.ankiSection} sub={t.settings.ankiSectionHint}>
        <LvRow label={t.settings.ankiUrl}>
            <input class="b3-text-field fn__size-200" aria-label={t.settings.ankiUrl} bind:value={draft.ankiClientUrl} />
        </LvRow>
        <LvRow label={t.settings.ankiKey}>
            {#snippet children()}
                <div class="fn__flex" style="gap: var(--lv-sp-2); align-items: center; flex-wrap: wrap">
                    <input
                        class="b3-text-field fn__size-200"
                        type="password"
                        aria-label={t.settings.ankiKey}
                        placeholder={draft.ankiClientKeyConfigured && !clearSecrets.ankiClientKey ? "已绑定安全密钥（留空不变）" : ""}
                        bind:value={draft.ankiClientKey}
                        oninput={(e) => markSecretTyped("ankiClientKey", (e.target as HTMLInputElement).value)}
                    />
                    {#if draft.ankiClientKeyConfigured && !clearSecrets.ankiClientKey && !draft.ankiClientKey}
                        <LvChip tone="primary">{t.settings.secretBoundChip}</LvChip>
                        <button
                            type="button"
                            class="b3-button b3-button--small b3-button--outline"
                            onclick={() => markSecretCleared("ankiClientKey")}
                        >{t.settings.clearSecret}</button>
                    {/if}
                </div>
            {/snippet}
        </LvRow>
        <LvRow label={t.settings.ankiTest}>
            {#snippet children()}
                {#if ankiLabel}<span class="ft__smaller ft__on-surface">{ankiLabel}</span>{/if}
                <button class="b3-button b3-button--outline lv-btn-tool" aria-label={t.settings.ankiTest} disabled={ankiTestBusy} onclick={testAnki}>
                    <LvIcon name="zap" size={13} />
                    <span>{ankiTestBusy ? "…" : t.settings.ankiTest}</span>
                </button>
            {/snippet}
        </LvRow>
        <!-- Anki M3：本地 .apkg 导入（docs/39 §3）——解析/预览/建文档/制卡/台账，幂等重导 -->
        <LvRow label={t.settings.ankiImport} hint={t.settings.ankiImportHint}>
            {#snippet children()}
                {#if ankiBusy}<span class="ft__smaller ft__on-surface">{t.settings.ankiImportParsing}</span>{/if}
                {#if ankiHost.available}
                    <button type="button" class="b3-button b3-button--outline lv-btn-tool" aria-label={t.settings.ankiImportPick} disabled={ankiBusy} aria-busy={ankiBusy} onclick={() => ankiFile?.click()}>
                        <LvIcon name="book" size={13} />
                        <span>{t.settings.ankiImportPick}</span>
                    </button>
                    <input bind:this={ankiFile} type="file" accept=".apkg,.colpkg" aria-label={t.settings.ankiImportPick} hidden disabled={ankiBusy} onchange={importAnki} />
                {:else}
                    <span class="lv-notice lv-notice--warn" role="status">
                        {(t.settings.ankiImportNoSqlite ?? "当前宿主不支持本地解析：${r}").replace("${r}", ankiHost.reason ?? "")}
                    </span>
                {/if}
            {/snippet}
        </LvRow>
        {#if ankiStatus}
            <div class="lv-notice {ankiStatus.kind === 'info' ? '' : 'lv-notice--warn'}" style="max-height: 180px; overflow: auto">
                <div style="display: flex; align-items: center; gap: calc(var(--lv-space-unit) * 4); flex-wrap: wrap">
                    <span style="flex: 1; min-width: 200px">{ankiStatus.text}</span>
                    {#if ankiStatus.kind === "warn" && ankiLosses.length > 0}
                        <!-- Anki M3：损失明细一键复制（诊断对账用） -->
                        <button
                            class="b3-button b3-button--small lv-btn-tool"
                            onclick={(e: Event) => {
                                const ownerDoc = e.currentTarget instanceof HTMLElement ? e.currentTarget.ownerDocument : undefined;
                                void safeCopyText(ankiLosses.join("\n"), ownerDoc).then((ok) => {
                                    if (ok) showMessage(t.settings.ankiLossCopied, 1500, "info");
                                });
                            }}
                        >
                            <LvIcon name="check" size={12} />
                            <span>{t.settings.ankiLossCopy}</span>
                        </button>
                    {/if}
                </div>
            </div>
        {/if}
        <!-- 原生小驴闪卡分享包导入（.lvcards，P1 生态互通）：格式校验 + 自动去重 + 对齐卡组 -->
        <LvRow label={t.settings.lvcardsImportLabel ?? "小驴闪卡分享包导入（.lvcards）"} hint={t.settings.lvcardsImportHint ?? "支持小驴闪卡原生 .lvcards 单文件分享包，自动校验格式，按卡组归组并去重入库"}>
            {#snippet children()}
                {#if lvcardsBusy}<span class="ft__smaller ft__on-surface">{t.settings.ankiImportParsing}</span>{/if}
                <button type="button" class="b3-button b3-button--outline lv-btn-tool" aria-label={t.settings.lvcardsImportPick ?? "选择 .lvcards 文件"} disabled={lvcardsBusy} aria-busy={lvcardsBusy} onclick={() => lvcardsFile?.click()}>
                    <LvIcon name="cards" size={13} />
                    <span>{t.settings.lvcardsImportPick ?? "选择 .lvcards 文件"}</span>
                </button>
                <input bind:this={lvcardsFile} type="file" accept=".lvcards,.json,application/json" aria-label={t.settings.lvcardsImportPick ?? "选择 .lvcards 文件"} hidden disabled={lvcardsBusy} onchange={importLvCards} />
            {/snippet}
        </LvRow>
        {#if lvcardsStatus}
            <div class="lv-notice {lvcardsStatus.kind === 'info' ? '' : 'lv-notice--warn'}">
                <span>{lvcardsStatus.text}</span>
                {#if lvcardsStatus.cleanup && lvcardsStatus.cleanup.docIDs.length > 0}
                    <button
                        type="button"
                        class="b3-button b3-button--small b3-button--outline lv-btn-tool"
                        data-testid="lvcards-cleanup-docs-btn"
                        disabled={lvcardsStatus.cleanup.busy}
                        aria-busy={lvcardsStatus.cleanup.busy}
                        onclick={cleanupCreatedLvDocs}
                    >
                        <span>{lvcardsStatus.cleanup.busy
                            ? "清理中…"
                            : `${t.settings.lvcardsCleanupDocs ?? "清理本次已建文档"}（${lvcardsStatus.cleanup.docIDs.length} 篇）`}</span>
                    </button>
                {/if}
            </div>
        {/if}
        <!-- Obsidian SR 导入（v0.202.0）：#flashcards/::/:::/==挖空== md → 一卡一段落落库 → 按序对位入新卡组 -->
        <LvRow label={t.settings.obImportLabel} hint={t.settings.obImportHint}>
            {#snippet children()}
                {#if obBusy}<span class="ft__smaller ft__on-surface">{t.settings.ankiImportParsing}</span>{/if}
                <button type="button" class="b3-button b3-button--outline lv-btn-tool" aria-label={t.settings.obImportPick} disabled={obBusy} aria-busy={obBusy} onclick={() => obFile?.click()}>
                    <LvIcon name="edit" size={13} />
                    <span>{t.settings.obImportPick}</span>
                </button>
                <input bind:this={obFile} type="file" accept=".md,.markdown,text/markdown" aria-label={t.settings.obImportPick} hidden disabled={obBusy} onchange={importObsidian} />
            {/snippet}
        </LvRow>
        {#if obStatus}
            <div class="lv-notice {obStatus.kind === 'info' ? '' : 'lv-notice--warn'}">
                <span>{obStatus.text}</span>
            </div>
        {/if}
    </LvSection>
    {/if}

    {#if sectionMatches("appearance")}
    <LvSection id="sec-appearance" title={t.settings.appearance}>
        {#snippet actions()}
            <button
                type="button"
                class="b3-button b3-button--small b3-button--text lv-btn-tool"
                title="恢复外观与卡面默认设置"
                onclick={() => resetSectionDefaults("appearance")}
            >
                <LvIcon name="refresh" size={12} />
                <span>{t.settings.resetSectionCta}</span>
            </button>
        {/snippet}
        <div class="lv-notice" style="display: flex; gap: var(--lv-sp-4); align-items: center; flex-wrap: wrap; margin-bottom: var(--lv-sp-3)">
            <div style="flex: 1; min-width: 220px">
                <div class="lv-eyebrow">{t.settings.previewTitle}</div>
                <div class="ft__smaller ft__on-surface" style="margin-top: calc(var(--lv-space-unit) * 2)">{t.settings.previewSub}</div>
            </div>
            <div class="lv-card2 lv-settings-card-preview" class:lv-settings-preview--compact={draft.ratingDensity === "compact"} bind:this={settingsPreviewEl} data-lv="settings-appearance-preview" data-density={draft.ratingDensity || "cozy"} data-hide-meta={draft.hideMetaUntilAnswer ? "true" : "false"} style={`max-width: ${appearancePreviewWidth}px; font-size: ${draft.cardFontScale || 1}em; flex: 1; padding: ${draft.ratingDensity === "compact" ? "calc(var(--lv-space-unit) * 4) calc(var(--lv-space-unit) * 6)" : "calc(var(--lv-space-unit) * 6) calc(var(--lv-space-unit) * 8)"};`}>
                {#if !draft.hideMetaUntilAnswer}
                    <div class="ft__smaller ft__on-surface lv-settings-preview-meta" data-lv="settings-preview-meta" style="margin-bottom: calc(var(--lv-space-unit) * 2)">{t.settings.previewMeta ?? "新卡 · 示例卡组"}</div>
                {/if}
                <div class="lv-card-content">
                    <strong>{t.settings.previewQ}</strong>
                    <div class="ft__smaller ft__on-surface" style="margin-top: calc(var(--lv-space-unit) * 2)">{t.settings.previewA}</div>
                </div>
                <div class="lv-settings-preview-rating" data-lv="settings-appearance-ratings" style={`margin-top: ${draft.ratingDensity === "compact" ? "var(--lv-sp-2)" : "var(--lv-sp-3)"}; display: flex; gap: ${draft.ratingDensity === "compact" ? "2px" : "var(--lv-sp-1)"}; flex-wrap: wrap;`}>
                    {#if draft.ratingStyle === "three"}
                        <span class="lv-chip2 lv-chip2--warn">{t.review?.unknown ?? "不认识"}</span>
                        <span class="lv-chip2 lv-chip2--default">{t.review?.vague ?? "模糊"}</span>
                        <span class="lv-chip2 lv-chip2--primary">{t.review?.know ?? "认识"}</span>
                    {:else}
                        <span class="lv-chip2 lv-chip2--warn">{t.review?.againBtn ?? "遗忘"}</span>
                        <span class="lv-chip2 lv-chip2--default">{t.review?.hard ?? "困难"}</span>
                        <span class="lv-chip2 lv-chip2--primary">{t.review?.good ?? "良好"}</span>
                        <span class="lv-chip2 lv-chip2--primary">{t.review?.easy ?? "简单"}</span>
                    {/if}
                </div>
            </div>
        </div>
        <LvRow label={t.settings.cardFontScale}>
            <LvSlider value={draft.cardFontScale} min={0.85} max={1.25} step={0.05} suffix="×" onchange={(v) => (draft.cardFontScale = v)} />
        </LvRow>
        <LvRow label={t.settings.customCardCss ?? "自定义卡面样式（CSS）"} hint={t.settings.customCardCssHint ?? "注入自定义 CSS 规则，仅作用于卡面内容（如字体、颜色、字间距等）"}>
            {#snippet children()}
                <textarea
                    class="b3-text-field fn__block"
                    rows="3"
                    placeholder={t.settings.customCardCssPlaceholder ?? ".lv-card-content { font-family: sans-serif; }"}
                    bind:value={draft.customCardCss}
                ></textarea>
            {/snippet}
        </LvRow>
        <LvRow label={t.settings.ratingDensity}>
            <LvSegmented
                options={[
                    { value: "cozy", label: t.settings.densityCozy },
                    { value: "compact", label: t.settings.densityCompact },
                ]}
                value={draft.ratingDensity}
                onchange={(v) => (draft.ratingDensity = v as "cozy" | "compact")}
            />
        </LvRow>
        <LvRow label={t.settings.heatmapWeeks}>
            <select class="b3-select fn__size-200" bind:value={draft.heatmapWeeks}>
                <option value={17}>17 {t.settings.weeks}</option>
                <option value={26}>26 {t.settings.weeks}</option>
                <option value={52}>52 {t.settings.weeks}</option>
            </select>
        </LvRow>
        <LvRow label={t.settings.badgeRefreshSec} hint={t.settings.badgeRefreshSecHint}>
            <select class="b3-select fn__size-200" bind:value={draft.badgeRefreshSec}>
                <option value={0}>{t.settings.badgeOff}</option>
                <option value={30}>30s</option>
                <option value={60}>60s</option>
            </select>
        </LvRow>
        {#if ctx.presentationPrivacy}
            <LvRow label={t.menuPresentationPrivacy ?? "演示私密模式"} hint="录屏或投屏时对敏感路径、卡组名称和块标识自动脱敏">
                {#snippet children()}
                    <button
                        type="button"
                        class="b3-button b3-button--outline lv-btn-tool"
                        aria-pressed={privacyEnabled}
                        onclick={() => {
                            ctx.presentationPrivacy?.toggle();
                            privacyEnabled = ctx.presentationPrivacy?.isEnabled?.() ?? !privacyEnabled;
                        }}
                    >
                        <LvIcon name="eye" size={12} />
                        <span>{privacyEnabled ? (t.menuPresentationPrivacyActive ?? "演示私密模式（已开启）") : (t.menuPresentationPrivacy ?? "演示私密模式")}</span>
                    </button>
                {/snippet}
            </LvRow>
        {/if}
        {#if ctx.openOnboarding}
            <LvRow label={t.menuOnboarding ?? "上手指南"} hint={t.dashboard?.onboardingHint ?? "五分钟上手：三步创建你的第一组复习卡"}>
                {#snippet children()}
                    <button type="button" class="b3-button b3-button--outline lv-btn-tool" onclick={() => ctx.openOnboarding?.()}>
                        <LvIcon name="lightbulb" size={12} />
                        <span>{t.menuOnboarding ?? "上手指南"}</span>
                    </button>
                {/snippet}
            </LvRow>
        {/if}
        <LvRow label="启用全生态唯一块助手" hint="由小驴生态统一块助手底座接管（默认关闭，支持 Alt+B 唤醒与点选防闪烁）；闪卡问答/挖空/遮挡/移出卡包等专属动作已自动挂载">
            <LvSwitch
                checked={baEnabled}
                onchange={(next: boolean) => {
                    baEnabled = next;
                    lvBlockAssistant.setEnabled(next);
                }}
            />
        </LvRow>
        <LvRow label="块助手功能库" hint="在全生态统一面板中配置动作开关、置顶快捷项与双击默认动作">
            {#snippet children()}
                <button
                    type="button"
                    class="b3-button b3-button--outline lv-btn-tool"
                    aria-label="打开块助手功能库"
                    onclick={() => lvBlockAssistant.openStoreDialog()}
                >
                    <LvIcon name="settings" size={12} />
                    <span>{t.settings.openBlockAssistantStore}</span>
                </button>
            {/snippet}
        </LvRow>
    </LvSection>
    {/if}

    {#if sectionMatches("dataSection")}
    <LvSection id="sec-dataSection" title={t.settings.dataSection}>
        <LvRow label={t.settings.v2StatusLabel ?? "官方统计接口"} hint={t.dashboard.v2Active}>
            {#snippet children()}
                <LvChip tone={v2Label.startsWith("Active") ? "primary" : v2Label === "N/A (<3.9.0)" ? "default" : "warn"}>{v2Label}</LvChip>
                <button class="b3-button b3-button--outline lv-btn-tool" aria-label={t.settings.redetectV2} disabled={v2Busy} aria-busy={v2Busy} onclick={redetectV2} data-testid="settings-redetect-v2">
                    <LvIcon name="refresh" size={12} />
                    <span>{v2Busy ? (t.settings.redetectBusy ?? "正在重新探测…") : t.settings.redetectV2}</span>
                </button>
            {/snippet}
        </LvRow>
        {#if v2Status}
            <div
                class="lv-notice"
                class:lv-notice--warn={v2StatusKind === "error"}
                role={v2StatusKind === "error" ? "alert" : "status"}
                aria-live={v2StatusKind === "error" ? "assertive" : "polite"}
                data-testid="settings-v2-redetect-status"
            >{v2Status}</div>
        {/if}
        <LvRow label={t.settings.mcpWritesLabel} hint={t.settings.mcpWritesHint}>
            {#snippet children()}
                <LvSwitch bind:checked={draft.mcpWritesEnabled} ariaLabel={t.settings.mcpWritesLabel} />
            {/snippet}
        </LvRow>
        <LvRow label={t.settings.suspendedManage} hint={t.settings.suspendedHint.replace("${n}", String(ctx.getSuspendedCount()))}>
            {#snippet children()}
                <button class="b3-button b3-button--outline lv-btn-tool" aria-label={t.settings.suspendedRestore} disabled={restoreSuspendedBusy || ctx.getSuspendedCount() === 0} aria-busy={restoreSuspendedBusy} onclick={restoreAllSuspended}>
                    <LvIcon name="refresh" size={12} />
                    <span>{restoreSuspendedBusy ? (t.settings.suspendedRestoring ?? "恢复中…") : t.settings.suspendedRestore}</span>
                </button>
            {/snippet}
        </LvRow>
        {#if restoreSuspendedError}<div class="lv-notice lv-notice--warn" role="alert" aria-live="assertive">{restoreSuspendedError} <button class="b3-button b3-button--text" disabled={restoreSuspendedBusy} onclick={restoreAllSuspended}>{t.settings.retry ?? "重试"}</button></div>{/if}
        {#if ctx.openDynamicBoardDoc}
            <LvRow label={t.settings.dynamicBoardDoc} hint={t.settings.dynamicBoardDocHint}>
                {#snippet children()}
                    <button type="button" class="b3-button b3-button--outline lv-btn-tool" onclick={() => {
                        try {
                            const res = ctx.openDynamicBoardDoc?.();
                            if (res && typeof (res as any).catch === "function") {
                                (res as any).catch(() => {});
                            }
                        } catch { /* 旁路 */ }
                    }}>
                        <LvIcon name="book" size={12} />
                        <span>{t.settings.openDynamicBoardBtn}</span>
                    </button>
                {/snippet}
            </LvRow>
        {/if}
        <LvRow label={t.settings.exportRevlog} hint={t.settings.storageNote}>
            {#snippet children()}
                <button class="b3-button b3-button--outline lv-btn-tool" aria-label={`${t.settings.exportRevlog} · JSON`} onclick={ctx.exportRevlog}>
                    <LvIcon name="book" size={12} />
                    <span>JSON</span>
                </button>
                <button class="b3-button b3-button--outline lv-btn-tool" aria-label={`${t.settings.exportRevlog} · CSV`} onclick={ctx.exportRevlogCsv}>
                    <LvIcon name="book" size={12} />
                    <span>CSV</span>
                </button>
            {/snippet}
        </LvRow>
        <LvRow label={t.settings.exportSettings}>
            {#snippet children()}
                <button class="b3-button b3-button--outline lv-btn-tool" aria-label={t.settings.exportSettings} onclick={ctx.exportSettings}>
                    <LvIcon name="settings" size={12} />
                    <span>{t.settings.exportSettings}</span>
                </button>
            {/snippet}
        </LvRow>
        <LvRow label={t.settings.importMerge} hint={t.settings.importMergeHint}>
            {#snippet children()}
                <button type="button" class="b3-button b3-button--outline lv-btn-tool" disabled={revlogImportBusy} onclick={() => mergeFile?.click()}>
                    <LvIcon name="inbox" size={12} /><span>{t.settings.importMerge}</span>
                </button>
                <input bind:this={mergeFile} type="file" accept=".json,application/json" aria-label={t.settings.importMerge} hidden disabled={revlogImportBusy} onchange={importMerge} />
                <button type="button" class="b3-button b3-button--outline lv-btn-tool" disabled={revlogImportBusy} onclick={() => csvFile?.click()}>
                    <LvIcon name="inbox" size={12} /><span>{t.settings.importCsv}</span>
                </button>
                <input bind:this={csvFile} type="file" accept=".csv,text/csv" aria-label={t.settings.importCsv} hidden disabled={revlogImportBusy} onchange={importCsv} />
                {#if revlogImportStatus}<span class="ft__smaller ft__on-surface" role={revlogImportBusy ? "status" : "alert"} aria-live={revlogImportBusy ? "polite" : "assertive"} aria-busy={revlogImportBusy}>{revlogImportStatus}</span>{/if}
            {/snippet}
        </LvRow>
        {#if ctx.backup}
            <!-- 备份与恢复中心（docs/38 P2）：导出 bundle 快照 / 从文件恢复（预览→确认→应用） -->
            <LvRow label={t.settings.backupExport} hint={t.settings.backupHint}>
                {#snippet children()}
                    <button class="b3-button b3-button--outline lv-btn-tool" aria-label={`${t.settings.backupExport} · JSON`} onclick={ctx.backup.export}>
                        <LvIcon name="inbox" size={12} />
                        <span>JSON</span>
                    </button>
                    <button type="button" class="b3-button b3-button--outline lv-btn-tool" disabled={backupBusy} onclick={() => backupFile?.click()}>
                        <LvIcon name="refresh" size={12} /><span>{t.settings.backupRestore}</span>
                    </button>
                    <input bind:this={backupFile} type="file" accept=".json,application/json" aria-label={t.settings.backupRestore} hidden disabled={backupBusy} onchange={restoreBackup} />
                    <span class="ft__smaller ft__on-surface">{backupBusy ? "…" : ""}</span>
                {/snippet}
            </LvRow>
        {/if}
        <LvRow label="跨机容灾快照中心" hint="自动压缩脱敏并随思源资源同步（不含明文 API Key / Token；空库不覆盖云端非空快照）">
            {#snippet children()}
                <div style="display: flex; align-items: center; gap: 8px; flex-wrap: wrap;">
                    <button
                        type="button"
                        class="b3-button b3-button--outline lv-btn-tool"
                        disabled={vaultBusy}
                        onclick={runVaultBackupNow}
                    >
                        <LvIcon name="inbox" size={12} />
                        <span>{vaultBusy ? "备份中…" : "立即备份到容灾中心"}</span>
                    </button>
                    <button
                        type="button"
                        class="b3-button b3-button--outline lv-btn-tool"
                        onclick={() => void lvSnapshotVault.openRestoreWizardDialog()}
                    >
                        <LvIcon name="refresh" size={12} />
                        <span>{t.settings.restoreWizardCta}</span>
                    </button>
                    {#if vaultStatus}
                        <span class="ft__smaller ft__on-surface">{vaultStatus}</span>
                    {/if}
                </div>
            {/snippet}
        </LvRow>
        <div class="lv-storage">
            <div class="fn__flex lv-st-head ft__smaller ft__on-surface">
                <span>{t.settings.storageFileCol ?? "数据文件"}</span><div class="fn__flex-1"></div><span>{t.settings.storageLastWrite}</span>
            </div>
            {#each ctx.storageStats() as row (row.file)}
                <div class="fn__flex lv-st-row">
                    <span>{row.file}</span>
                    <div class="fn__flex-1"></div>
                    <span class="ft__smaller ft__on-surface">{row.size}</span>
                    <span class="ft__smaller ft__on-surface lv-lw">{row.lastWrite ? new Date(row.lastWrite).toLocaleString() : "—"}</span>
                </div>
            {/each}
        </div>
        <LvRow label={t.settings.clearRevlog}>
            {#snippet children()}
                <button
                    class="b3-button b3-button--outline lv-btn-tool lv-menu-danger"
                    aria-label={t.settings.clearRevlog}
                    onclick={() => confirmDialog({
                        title: t.settings.clearRevlog,
                        content: `<div class="b3-typography">${t.settings.clearRevlogConfirm}</div>`,
                        confirm: () => {
                            ctx.exportRevlog(); // 清空前自动备份（AK）
                            ctx.clearRevlog();
                        },
                    })}
                >
                    <LvIcon name="trash" size={12} />
                    <span>{t.settings.clearRevlog}</span>
                </button>
            {/snippet}
        </LvRow>
        {#if ctx.costLedger}
            <!-- BU-25：账本可导出（聚合+明细）与删除 -->
            <LvRow label={t.settings.exportCostLedger}>
                {#snippet children()}
                    <button class="b3-button b3-button--outline" onclick={ctx.costLedger.export}>JSON</button>
                    <button
                        class="b3-button b3-button--outline lv-btn-tool lv-menu-danger"
                        onclick={() => confirmDialog({
                            title: t.settings.clearCostLedger,
                            content: `<div class="b3-typography">${t.settings.clearCostLedgerConfirm}</div>`,
                            confirm: () => ctx.costLedger!.clear(),
                        })}
                    >
                        <LvIcon name="trash" size={12} />
                        <span>{t.settings.clearCostLedger}</span>
                    </button>
                {/snippet}
            </LvRow>
        {/if}
        <LvRow label="小驴全家桶协同状态" hint="当前思源工作区中小驴系列插件自协商与生态健康状态">
            {#snippet children()}
                <span class="ft__smaller" style="color: var(--lv-color-text-muted); padding: 4px 10px; border-radius: 999px; background: color-mix(in srgb, var(--lv-color-surface) 80%, transparent); border: 1px solid var(--lv-border);">
                    {lvEcosystem.getStatusBadgeText()}
                </span>
            {/snippet}
        </LvRow>
    </LvSection>
    {/if}

    </div>

    {#if saveError}
        <div class="lv-notice lv-notice--warn" role="alert" aria-live="assertive" style="margin: var(--lv-sp-2) var(--lv-sp-4) 0">{saveError}</div>
    {/if}
    <div class="b3-dialog__action lv-settings-sticky-footer">
        {#if isDirty}
            <span class="lv-settings-dirty-hint ft__smaller ft__on-surface">
                <span class="lv-dot-warn"></span>
                <span>{t.settings.unsavedTitle ?? "有未保存的更改"}</span>
            </span>
        {/if}
        <button
            class="b3-button b3-button--cancel"
            disabled={saveBusy}
            title={`${window.siyuan?.languages?.cancel ?? "取消"} (Esc)`}
            aria-keyshortcuts="Escape"
            onclick={requestClose}
        >{window.siyuan?.languages?.cancel ?? "取消"}</button>
        <div class="fn__space"></div>
        <button
            class="b3-button lv-btn-primary"
            disabled={saveBusy}
            title={`${window.siyuan?.languages?.confirm ?? "确认"} (Ctrl+Enter)`}
            aria-keyshortcuts="Control+Enter Meta+Enter"
            onclick={save}
        >{saveBusy ? "…" : window.siyuan?.languages?.confirm ?? "确认"}</button>
    </div>
</div>

<style lang="scss">
    .lv-settings.lv-cards-settings {
        &:focus,
        &:focus-visible {
            outline: none;
        }

        display: flex;
        flex-direction: column;
        padding: 0;
        flex: 1 1 auto;
        min-width: 0;
        min-height: 0;
        width: 100%;
        height: 100%;
        overflow: hidden;
        box-sizing: border-box;
        max-width: 720px;
        margin: 0 auto;

        .lv-settings-head {
            flex: 0 0 auto;
            display: flex;
            flex-direction: column;
            gap: var(--lv-sp-2);
            min-width: 0;
            max-width: 100%;
            box-sizing: border-box;
            padding: var(--lv-sp-3) var(--lv-sp-4) var(--lv-sp-2);
            background: var(--lv-color-surface);
            border-bottom: 1px solid color-mix(in srgb, var(--lv-color-text) 8%, transparent);
            z-index: var(--lv-z-elevated, 2);
        }

        .lv-settings-body {
            flex: 1 1 0;
            min-width: 0;
            min-height: 0;
            overflow-y: auto;
            overflow-x: hidden;
            overscroll-behavior: contain;
            scroll-padding-top: var(--lv-sp-3);
            padding: var(--lv-sp-3) var(--lv-sp-4);
            box-sizing: border-box;
        }

        .lv-settings-sticky-footer {
            flex: 0 0 auto;
            position: static;
            width: 100%;
            box-sizing: border-box;
            z-index: var(--lv-z-sticky, 100);
            background: var(--lv-color-surface);
            box-shadow: 0 -2px 10px color-mix(in srgb, var(--lv-color-text) 6%, transparent);
            margin: 0;
            padding: var(--lv-sp-3) var(--lv-sp-4);
            /* iOS 底部安全区：与键盘弹起时的 static 分支保持同等避让 */
            padding-bottom: max(var(--lv-sp-3), env(safe-area-inset-bottom, 0px));
            border-top: 1px solid color-mix(in srgb, var(--lv-color-text) 8%, transparent);
            display: flex;
            align-items: center;
            justify-content: flex-end;
            gap: var(--lv-sp-2);
            background: var(--lv-color-surface);
        }
        .lv-settings-dirty-hint {
            display: inline-flex;
            align-items: center;
            gap: calc(var(--lv-space-unit) * 1 + var(--lv-space-hairline));
            margin-right: auto;
            color: var(--lv-color-warning);
        }
        .lv-dot-warn {
            width: 6px;
            height: 6px;
            border-radius: 50%;
            background: var(--lv-color-warning);
            display: inline-block;
        }

        .b3-dialog__action { justify-content: flex-end; }
        .lv-settings-nav-rail {
            position: static;
            background: transparent;
            display: flex;
            gap: 6px;
            flex-wrap: wrap;
            min-width: 0;
            max-width: 100%;
            box-sizing: border-box;
            overflow-x: auto;
            overflow-y: hidden;
            scrollbar-width: none;
            margin: 0;
            padding: 2px 0;
            border-bottom: none;
            &::-webkit-scrollbar {
                display: none;
            }
        }
        .lv-settings-nav-chip {
            display: inline-flex;
            align-items: center;
            gap: calc(var(--lv-space-unit) * 2);
            height: 28px;
            flex: 0 0 auto;
            white-space: nowrap;
            padding: 0 calc(var(--lv-space-unit) * 5);
            border-radius: var(--lv-r-pill);
            background: color-mix(in srgb, var(--lv-color-text) 5%, transparent);
            border: 1px solid var(--lv-border);
            color: var(--lv-color-text-muted);
            font-size: var(--lv-type-meta-size);
            font-weight: var(--lv-fw-medium);
            cursor: pointer;
            user-select: none;
            -webkit-user-select: none;
            touch-action: manipulation;
            transition: transform var(--lv-dur-1) var(--lv-ease), background var(--lv-dur-1) var(--lv-ease), border-color var(--lv-dur-1) var(--lv-ease), box-shadow var(--lv-dur-1) var(--lv-ease), color var(--lv-dur-1) var(--lv-ease), opacity var(--lv-dur-1) var(--lv-ease);

            /* topic#203（孙堃 msg#23143）：分组跳转胶囊粗指针下视觉收为 30px，借透明 ::after 保留 44px 纵向热区 */
            @media (pointer: coarse) {
                position: relative;
                height: 30px;
                min-height: 30px;
                min-width: 36px;
                padding: 0 12px;
                font-size: 12.5px;

                &::after {
                    content: "";
                    position: absolute;
                    top: 50%;
                    left: 0;
                    right: 0;
                    height: 44px;
                    transform: translateY(-50%);
                }
            }

            &:hover {
                color: var(--lv-color-brand);
                border-color: var(--lv-primary-border);
                background: var(--lv-primary-soft);
                transform: translateY(-1px);
            }
            &:focus-visible {
                outline: none;
                box-shadow: var(--lv-focus-ring);
            }
        }
        .b3-button {
            touch-action: manipulation;
            user-select: none;
            -webkit-user-select: none;

            &:focus-visible {
                outline: none;
                box-shadow: var(--lv-focus-ring);
            }
        }
        .lv-searchbar {
            position: relative;
            display: flex;
            align-items: center;
            width: 100%;
            margin: 0;
            .lv-searchbar-icon {
                position: absolute;
                left: 14px;
                color: var(--lv-color-text-muted);
                pointer-events: none;
                display: flex;
                align-items: center;
            }
            .b3-text-field {
                width: 100%;
                min-height: 36px;
                height: auto;
                line-height: 1.4;
                border-radius: var(--lv-r-pill);
                padding: calc(var(--lv-space-unit) * 3) calc(var(--lv-space-unit) * 10) calc(var(--lv-space-unit) * 3) 36px;
                box-shadow: var(--lv-shadow-1);
                transition: border-color var(--lv-dur-1) var(--lv-ease), box-shadow var(--lv-dur-2) var(--lv-ease);
                &:focus {
                    border-color: var(--lv-color-brand);
                    box-shadow: var(--lv-focus-ring);
                }
            }
            .lv-searchbar-clear {
                position: absolute;
                right: 8px;
                width: 28px;
                height: 28px;
                display: inline-flex;
                align-items: center;
                justify-content: center;
                padding: 0;
                border-radius: var(--lv-r-pill);
                color: var(--lv-color-text-muted);

                &:active {
                    transform: scale(0.92);
                }
            }
        }
        .lv-search-summary {
            margin: 0 0 0 8px;
        }
        .lv-import-scope { display: flex; flex-wrap: wrap; align-items: center; gap: var(--lv-sp-2); }
        .lv-import-scope > span { flex: 1 1 220px; }
        :global(.lv-row2-control) { min-width: 0; flex-wrap: wrap; }
        :global(input) { max-width: 100%; min-width: 0; box-sizing: border-box; }

        .lv-storage {
            border: 1px solid var(--lv-border);
            border-radius: var(--lv-r-m);
            background: var(--lv-color-surface);
            box-shadow: var(--lv-shadow-1), var(--lv-inset-shine);
            padding: var(--lv-sp-3);
            .lv-st-head, .lv-st-row { gap: var(--lv-sp-3); align-items: center; padding: calc(var(--lv-space-unit) * 1) 0; }
            .lv-st-head { border-bottom: 1px solid color-mix(in srgb, var(--lv-color-text) 8%, transparent); padding-bottom: var(--lv-sp-1); font-weight: var(--lv-fw-semibold); }
            .lv-lw { margin-left: var(--lv-sp-3); font-variant-numeric: tabular-nums; }
        }

        .lv-personas { gap: var(--lv-sp-2); }
        .lv-persona {
            flex: 1 1 130px;
            padding: var(--lv-sp-3);
            cursor: pointer;
            touch-action: manipulation;
            user-select: none;
            -webkit-user-select: none;
            border: 1px solid var(--lv-border);
            background: var(--lv-color-surface);
            text-align: left;
            border-radius: var(--lv-r-m);
            box-shadow: var(--lv-shadow-1), var(--lv-inset-shine);
            transition: border-color var(--lv-dur-2) var(--lv-ease),
                transform var(--lv-dur-2) var(--lv-ease),
                box-shadow var(--lv-dur-2) var(--lv-ease);

            &:hover {
                transform: translateY(-2px);
                box-shadow: var(--lv-shadow-2), var(--lv-inset-shine);
                border-color: var(--lv-border-strong);
            }

            &:focus-visible {
                outline: none;
                box-shadow: var(--lv-focus-ring);
            }

            &.lv-persona--custom {
                cursor: default;
                &:hover {
                    transform: none;
                    box-shadow: var(--lv-shadow-1), var(--lv-inset-shine);
                    border-color: var(--lv-border);
                }
            }
        }
        .lv-persona-active {
            border-color: var(--lv-color-brand);
            background: var(--lv-primary-soft);
            box-shadow: 0 0 0 1px var(--lv-color-brand), var(--lv-shadow-card);
        }
        .lv-persona-name { font-weight: var(--lv-fw-semibold); margin-bottom: 2px; text-wrap: balance; }

        @media (max-width: 680px) {
            padding: 0;
            max-width: 100%;

            .lv-settings-head {
                padding: var(--lv-sp-2) calc(var(--lv-sp-3) + env(safe-area-inset-right, 0px)) var(--lv-sp-2) calc(var(--lv-sp-3) + env(safe-area-inset-left, 0px));
            }
            .lv-settings-body {
                padding: var(--lv-sp-3);
            }
            .lv-settings-nav-rail {
                flex-wrap: wrap;
                gap: 10px 6px;
                min-width: 0;
                max-width: 100%;
                overflow-x: auto;
                scrollbar-width: none;
                margin: 0;
                padding: 7px 0;
                &::-webkit-scrollbar {
                    display: none;
                }
            }
            /* topic#203（孙堃 msg#23143）：窄屏设置导航胶囊视觉 30px + 44px 纵向透明热区，行距 10px 防叠 */
            .lv-settings-nav-chip {
                position: relative;
                flex: 0 0 auto;
                white-space: nowrap;
                min-height: 30px;
                min-width: 36px;
                height: 30px;
                padding: 0 12px;
                font-size: var(--lv-type-meta-size);

                &::after {
                    content: "";
                    position: absolute;
                    top: 50%;
                    left: 0;
                    right: 0;
                    height: 44px;
                    transform: translateY(-50%);
                }

                &:active {
                    transform: scale(0.96);
                }
            }
            .lv-settings-sticky-footer {
                margin: 0;
                padding: var(--lv-sp-2) var(--lv-sp-3) max(var(--lv-sp-2), env(safe-area-inset-bottom, 0px));
                flex-wrap: wrap;
            }
            .lv-searchbar {
                .b3-text-field {
                    min-height: 44px;
                    font-size: 16px;
                    padding-right: 52px;
                }
                .lv-searchbar-clear {
                    width: 44px;
                    height: 44px;
                    right: 0;
                }
            }
        }
    }
    .lv-settings-answer-preview {
        margin: 0 0 var(--lv-sp-3);
        padding: var(--lv-sp-3);
    }
    .lv-settings-answer-sample {
        padding: var(--lv-sp-2) var(--lv-sp-3);
        border-radius: var(--lv-r-s);
        background: var(--lv-color-canvas-subtle);
        border: 1px solid var(--lv-border);
    }
    .lv-settings-preview-key {
        display: inline-block;
        margin-left: 2px;
        padding: 0 4px;
        border-radius: 3px;
        border: 1px solid currentColor;
        font-size: 0.85em;
        font-variant-numeric: tabular-nums;
        opacity: 0.85;
    }
    .lv-settings-preview--compact .lv-settings-preview-rating {
        gap: 2px;
    }
    .lv-settings-preview--compact .lv-chip2 {
        padding-top: 0;
        padding-bottom: 0;
    }
</style>
