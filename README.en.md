<div align="center">

<img src="icon.png" width="88" alt="Lv Cards Logo" />

# Lv Cards
### Full-Lifecycle Local-First Flashcard Memory Engine for SiYuan

**Current Version**: [latest GitHub Release](https://github.com/xiaolv-suite/siyuan-lv-cards/releases) ｜ [📖 Official Docs](https://docs.68298100.xyz/33-闪卡/33.1-闪卡-介绍篇) ｜ [Changelog](./CHANGELOG.md) ｜ [中文](./README.md) ｜ [English](./README.en.md)

**MCP Integration**: [Xiaolv SiYuan Suite — Unified 7-Plugin MCP Spec & Integration Guide](https://github.com/xiaolv-suite/xiaolv-ecosystem-workspace/blob/master/docs/MCP-GUIDE.md)

[![Release](https://img.shields.io/github/v/release/xiaolv-suite/siyuan-lv-cards?label=release)](https://github.com/xiaolv-suite/siyuan-lv-cards/releases)
[![SiYuan](https://img.shields.io/badge/SiYuan-%3E%3D%203.8.4-brightgreen.svg)](https://b3log.org/siyuan)
[![Docs](https://img.shields.io/badge/Docs-docs.68298100.xyz-5e59cb)](https://docs.68298100.xyz/33-闪卡/33.1-闪卡-介绍篇)
[![License: MIT](https://img.shields.io/github/license/xiaolv-suite/siyuan-lv-cards)](./LICENSE)

**Turn your notes into long-term knowledge you can actually remember, apply, trace, revise, afford, and own.**

Built on SiYuan's native FSRS algorithm · SiYuan 3.9 Flashcard V2 & 3.8.x Dual-Track · Block-level bi-directional context tracing · Auditable, governed AI assistance

<br/>

<img src="preview.png" alt="Lv Cards Preview" width="880" />

</div>

---

## 🎯 What Problem Does This Solve?

Knowledge workers and students often struggle with three universal learning pains: **"notes are forgotten once written, cards are made but abandoned, and backlog reviews accumulate like an insurmountable debt."**

Lv Cards (`siyuan-lv-cards`) solves this by treating **SiYuan's native FSRS (Free Spaced Repetition Scheduler)** as the single source of truth. It establishes a complete, closed-loop learning journey: from ambient reading material capture and atomic authoring, to multi-sensory active recall testing, leech card quarantine, and loss-free cross-platform export.

### ✨ Three Things Native SiYuan Flashcards Do Not Have

1. **Pre-Entry Learnability Guard & 1-Click Atomic Splitting**: Across Quick Card, Marker Cards, and AI Candidate Review, the plugin flags overlong prompts/answers, multi-question prompts, ambiguous pronouns, answer leaks, and ungrounded AI answers—offering **1-click splitting into independent atomic cards** before bad cards pollute your deck.
2. **Source-Change Detection & Versioned Card Repair Loop**: Enrolling a card records its source fingerprint and baseline Markdown. When the original note block is edited, moved, or deleted, Maintenance displays a side-by-side diff (`Baseline vs. Current`) with in-place repair, automatic version snapshots, and 1-click rollback to any historical version.
3. **Block-Level Context Tracing & Open Data Portability**: Review cards carry interactive source breadcrumbs and a slide-out surrounding-block context drawer (`C`), 4-level progressive hints (`H`), leech quarantine, and round-trip interoperability with Anki (`.apkg`; media is not migrated yet), Obsidian SR, and `.lvcards` share bundles.

---

## 🚀 What's New in v2027.1.1 (2027.1.1 closeout: kernel contract + compat read gate + kit #109 projection + budget/CSS closeout)

> This 2027.1.1 closeout release for Lv Cards adds the T-W4-07 shared kernel endpoint contract (PR #173: 39 endpoints / 4 nonKernel, 3.9 zero diff + 4.0 field-level diff); lands the four-primitives batch-2 compatibility read gate (PR #174: real historical settings/revlog snapshots with lv-boundary-schema serial migration, unknown/future versions fail-closed and quarantined); syncs root kit #109 T-W3-13 PR2 projections (PR #176: host-readonly + bounded-log rings, generated=54 unchanged); trims 9 B of equivalent CSS and tightens the bundle ratchet baseline to the v2027.1.0 measured 289,049 B (PR #175); and merges Dependabot npm-minor-patch (PR #121). User Markdown, card schema/scheduling, pins/tags and tracked `package.zip.sha256` (kept at the v2027.1.0 Release value until Linux Release writeback) stay unchanged.

- **T-W4-07 PR4 shared kernel endpoint contract (PR #173)**: adds `scripts/kernel-contract-probe.cjs`, `tests/fixtures/siyuan-api-contract.json` and `tests/kernel-endpoint-contract.spec.ts`, locking 39 endpoints / 4 nonKernel and the subsetSha256 seal with zero 3.9 diff, seven categories of 4.0 field-level diff and no upstreamOnly false positives.
- **Four primitives batch 2 compatibility read gate (PR #174)**: adds `src/core/compat-read-gate.ts` wired to `lv-boundary-schema` (`parseLvBoundaryJson`), covering historical settings (v1 real snapshots v2026.12.0/v2026.12.75 → current v2 serial migration) and revlog (v1 legacy / v2 sharded meta real snapshots); unknown/future/invalid versions fail closed with a quarantine copy; `src/bootstrap/storage-loader.ts` integrates the load gate.
- **Kit #109 projection sync (PR #176)**: syncs root #109 T-W3-13 PR2: two host read-only checks in `src/libs/lv-notice-kit.ts` use `isHostReadOnly`; `lv-secret-host.ts` diagnostics ring (`at`), `lv-kernel-mcp.ts` auditLog (`ts`) and `ecosystem-bridge-kit.ts` bridge diagnostics ring (`at`) use `trimBoundedLogEntries` with in-place splice preserving shared array references; `tests/ecosystem-reliability/_helpers.cjs` allows `bounded-log`; `.lv-kit.lock.json` refreshed (`generated=54` unchanged).
- **CSS trim and budget tighten (PR #175)**: `src/index.scss` drops three default percentages with zero visual change (-9 B); `bundle-budget.json` ratchet baseline tightens to the v2027.1.0 measured 289,049 B (hard 340,000 / warn 310,000 unchanged); current gzip 292,250 B ≤ ratchet 294,829 B (2,579 B headroom).
- **Dependency maintenance (PR #121)**: Dependabot npm-minor-patch group upgrade.
- **Local build (2027-01-02, Windows TZ=UTC, v2027.1.1 release prep)**: `dist/index.js` 908,337 B (gzip 292,250 B; ratchet 294,829 B / hard 340,000 B), `dist/index.css` 145,538 B, `dist/kernel.js` 84,706 B, `dist/plugin.json` 3,013 B (version 2027.1.1), `package.zip` 2,685,661 B / SHA-256 `53f954879820519b46bbb04474f146a02c39d367ad199ca36b901aff40c6fe26` (local Windows snapshot; tracked `package.zip.sha256` keeps the v2027.1.0 Release value until Linux Release writeback); `pnpm build` passes (smoke-dist contracts).
- **Verification**: `pnpm check`, `check-i18n`, `check-governance`, `check:docs-facts`, full `pnpm test`, `pnpm test:ecosystem:reliability`, `pnpm build`, `pnpm check:bundle`, `CARDS_UI_REGRESSION_STRICT=1 pnpm run test:ui` and `node scripts/check-redlines.mjs` are verified by PR CI; artifact sizes/digests follow the actual `v2027.1.1` tag CI Release.

<details>
<summary>📜 Historical Release Notes Summary (click to expand / collapse)</summary>

- **v2027.1.0**: 2027.1.0 unified release — O6 SQL-without-LIMIT cleanup in 12 queries, four primitives batch 1, kit #99/#100/#102 projection sync, kernel.js setTimeout cleanup (2 calls) and `!important` 6,697/138 (PR #165–#170).
- **v2026.12.75**: B6/B4/B1 fixes — tag catalog pagination, hosted secret writes via `lv-secret-host`, unload persistence flush and kit #94 sync (PR #162).
- **v2026.12.74**: WP2 shared-kit closeout — lv-ui light muted contrast `#26262ea3 → #26262eb0`, seven notice-kit sub-12px sizes unified to 12px and Stage B sync-kit (PR #159).
- **v2026.12.72**: T-W2-16/lv-http/lv-ial, T-W2-12 sync-safe, T-W2-17 kernel-readonly thin adapters, T-W2-13 keyed-each cleanup, T-W3-11 12px and 12.72 sync-kit (PR #149–#156).
- **v2026.12.71**: W5-B3 P3-2a–2g sharedSlots migration (55 keys) and 12.71 Stage B sync-kit (PR #146).
- **v2026.12.70**: Path C rounds 2/3 dedupe (kernel.js notice-kit stand-in + libs shared slots), compass-daily chunk and Stage B sync-kit (PR #141/#142/#143).
- **v2026.12.69**: W5-B3 sharedSlots migration (P1 canonical registry + P2 three waves) and Stage B sync-kit (PR #138).
- **v2026.12.67**: microkernel version injection & runtime dedupe, settings a11y and W5-A3 property regression (PR #130/#131).
- **v2026.12.66**: microkernel shim, axe-core accessibility gate and Stage B Doctor feedback loop (PR #125/#126/#127).
- **v2026.12.65**: Playwright UI Regression (`playwright@1.66.0` + `test:ui` strict guard), README MCP interlinks and Stage B compass dock order fix (PR #119/#120/#122).
- **v2026.12.64**: mobile 44px compact pills, `siyuan-lv-cards:*` chunk registry / `siyuan-lv-cards-chunk-*` DOM id namespace with 12-key `__lvLibs` validation, and Stage B lv-kit 44px sync (PR #114/#115/#116).
- **v2026.12.62**: Wave 4 — deterministic CalVer zip mtime/build fingerprint, `siyuan` 1.2.9→1.3.0, Stage A0/B 42-entry lv-kit sync and 8-chunk build; user Markdown, schema, scheduling and budget unchanged.
- **v2026.12.61**: Wave 3 architecture hardening — per-device LWW sharded storage for five petal JSON slots (0 whole-blob overwrites), `DEFLATE` Anki `.apkg` export, FSRS optimizer Web Worker with `<16ms` sliced fallback, five `review.svelte` hooks wired to shared `requestScope`/`timerScope`, and Wave 3 Stage B lv-kit 42 lock entries.
- **v2026.12.60**: Wave 2 unified release — independent `anki-zstd` lazy chunk (pure-JS `fzstd`) for Anki 2.1.50+ `collection.anki21b` and zstd `media` (zero main-gzip growth), 3 synthetic sanitized `.apkg` fixtures, `sanitizeLvUserError` readable errors, onboarding 24-card copy fix with zero English CJK, lightweight document micro-review hint, Wave 2 Stage B shared base (36 lock entries), and CI provenance hardening.

- **v2026.12.57**: sync-write throttling (stable-key-order content-hash short-circuit + load baselines, zero writes after 60s idle), `editor-qa`/`dialog-extras` lazy chunks with a single budget source, cross-platform async `DecompressionStream("deflate-raw")` Anki inflate, and Wave 1b shared lv-kit/`check-redlines.mjs`/CI alignment.
- **v2026.12.56**: Unified release for Lv Cards — seven Anki import/export round-trip fixes (dual-collection real DB preference, zstd/anki21b fail-closed, multi-template/media placeholder/media manifest/single-field loss reporting, cloze round-trip) plus F7 strict numeric undo-batch guards for `isDueBatch`; MEM-CARDS-01 traced to Svelte 5 template clone-source caches and deferred to the 12.57 architecture line.
- **v2026.12.55**: In-document micro review overlay R57 P0 — off by default, persistent read-only due badge on the active document (500ms debounce, capped at 200/`200+`), desktop 360px non-modal drawer / mobile 390×844 ~72dvh bottom sheet, question → answer → four-grade rating → next card, main/micro mutual exclusion, unknown-receipt card lock, no writes to Markdown/IAL/ReviewSet/Membership/`sessionState`, independent `micro` lazy chunk and 4178 aligned i18n keys.
- **v2026.12.54**: Seven-plugin unified release: R56 smart dynamic filtered decks (read-only rules + temporary virtual sets + normal rating writeback/undo compensation revision) + Dependabot #50 adaptation + bare-Chinese 193→0.
- **v2026.12.53**: Three-plugin hotfix: consistent conflict-blocked due state + SiYuan 3.9.1 `conflictBlocked` authoritative signal alignment + "Manage flashcards → Conflicts" guidance.
- **v2026.12.52**: Maintenance & debt-reduction: 231 more bare-Chinese strings cleared in 12 UI files (424→193) + Dependabot Actions upgrades (npm dev-dependency group deferred).
- **v2026.12.51**: Unified 8-plugin release: mobile walkthrough fixes + C1 i18n cleanup + shared `lv-kernel-mcp` / `lv-ui` hardening (390×844 desktop/mobile light/dark walkthrough with 0 anomalies).
- **v2026.12.49**: Track 1: kernel MCP moved onto the shared `lv-kernel-mcp` runtime + Today's Decision Panel (F-07) and 7-Day Load Forecast (F-08) + 109 more bare-Chinese strings cleared + 3 HIGH / 6 MINOR audit fixes; keeps the create/rollback write-safety loop and 99/99 isolated SiYuan 3.9.1 E2E.
- **v2026.12.48**: Track 0 stabilization batch: shared base slimming / live getDoc / kernel MCP wrapper + flashcard UI modernization and mobile fixes.
- **v2026.12.43**: Wave 1 core-flow polish (Lv Cards): undo waits for the kernel receipt and handles `undoBlocked` honestly, in-review deck change, `repeatDue` waiting countdown and `learnAhead` early answering; syncs lv-kit 2026.12.43 shared base.
- **v2026.12.42**: unified 8-repo maintenance patch: maintenance version sync, no functional changes; post-release CI compatibility/document gate fixes.
- **v2026.12.41**: budget slimming (low-frequency export/import moved into the dialogs lazy chunk, main gzip 314,191→297,318), unified V2 read probe (V2-first + 3.8.x fallback), source history/restore data layer and panel UI, legacy riff migration (sample decks/maintenance scan), Phase 0 legacy-card repair with full attribute preservation/rollback/byQid preference, unmatched legacy-card manual confirmation/re-sync entry.
- **v2026.12.40**: UI detail polish release: legacy exam-card repair (preview → backup → confirm → rollback) and structured bridge anti-regeneration, strict answer normalizer and fail-closed entry gate, interactive quiz roving focus/aria-live/44px hit areas, stats heatmap and data tables, mobile reschedule/settings touch targets, and 84 bilingual i18n keys.
- **v2026.12.39**: experience batch 2: the four AI coach `AbortController` signals now reach the AI service (switching/unmounting aborts stale requests, old responses never write back); Enter/Space native activation, recovery `r` shortcut guard, document review key-repeat guard + 8-second undo; quick-card dirty-draft close triage; deck tree More menu portaled to body with 44px coarse-pointer targets.
- **v2026.12.38**: experience first batch: per-request sequence and `AbortController` isolation for the four AI coach requests, target-card validation on repair confirm/undo; corrected hidden-archive recovery hint, V2 resume clears dismissed, and one-click restore for "Postponed today" in the recovery center.
- **v2026.12.37**: unified eight-plugin release: four AI security fixes (P2-4–P2-7), full WP-11 legacy chunk clear-out, the B-01 capture security fix and the shared focus-trap `parentNode` dedupe fix, and the release CI switch to the org reusable template; card schema, review scheduling, user Markdown, budget JSON and root artifact baselines unchanged.
- **v2026.12.36**: unified eight-plugin release: Batch 0 shared-base security hotfix and notice fixes; fail-closed 3.9 encrypted-notebook/read-only guards for all 7 Lv Cards block-assistant handlers plus AI privacy boundary hardening (ghostreader blocks AI on encrypted notebooks); card schema, review scheduling and user Markdown unchanged.
- **v2026.12.35**: single-repo replacement release: adopts the Bazaar-accepted three-segment version `2026.12.35`, adds the pre-release Bazaar hard gate and the release CI sidecar contract-test compatibility fix (test contract only; product behavior unchanged).
- **v2026.12.34**: 12.34 closing release: desktop 12px type floor and mobile 44×44 hit areas; new `--lv-color-data-text` data-text contrast token; root-scope `prefers-reduced-motion` blanket keeping opacity fades; three bare-Chinese notification strings migrated to bilingual keys and sidecar two-space format alignment.
- **v2026.12.33**: mobile space & density spec v1 batch 1 (header 97.8→52, Hero 224→202.5, stats 294→226.6, deck cards 114→106 so the first deck card enters the first screen; real 44px hit areas; ≤640px only).
- **v2026.12.32**: shared KIT P1 batch and unified secret-host semantics; flashcard fixes LV-B-09 (no plaintext fallback when secret binding fails) and LV-B-27 (version script handles four-part CalVer).
- **v2026.12.31**: KIT-02 lossless snapshot/DR; seven flashcard P1 fixes (V2 probe/delete readback, deck rename/delete abort when current state cannot be read, explicit shard failures with purge readback, V2 reads no default shared latestKey and no swallowed StaleRequestError, inert `<template>` kernel-block DOM parsing, `AbortSignal` passed through in SiYuan mode, unknown rating receipts locked per card).
- **v2026.12.30**: second UI walkthrough: 44px coarse-pointer targets and ≥12px mobile type, review/workbench/deck-manager first-screen compaction, shared lv-kit B "modern cards".
- **v2026.12.29.1**: SiYuan 3.9.0 conflict-card zero-count hotfix (V2 queries carry `includeConflicts:true`, deck sizes fall back to `included-excluded`, overview falls back to a read-only query).
- **v2026.12.29**: Q-wave UX fixes: dialogs/confirms/drawers/toasts converge on layer tokens, zen-island 44px hit areas, Stage 1 critical fixes; Wave1 K-03~K-06 sync and read-only Linux zip preflight.
- **v2026.12.28**: custom AI automatically falls back to built-in AI when custom mode lacks a key/endpoint (saved custom settings are not rewritten); K-01 notice-kit slimming and K-02 Compass `lv-kit-capture.js` lazy chunk.
- **v2026.12.22**: desktop review banners collapse into count status pills; seven mobile dashboard control groups ≥44px; switching decks during pairing reloads the latest selection; `.lvcards` import limits and batched creation with failure cleanup; rating events carry stable `operationID/eventID`.
- **v2026.12.19**: overview "choose a deck" jumps straight into review; card-face inline SVG allowlist sanitization (`foreignObject/iframe/style` stripped); keep existing revlog shards when a backup has no `revlog.json`; `zeroCopy:false` always creates standalone atomic cards; Compass D4 sync.
- **v2026.12.18**: AI key readback distinguishes confirmed-empty from temporarily unreadable; mobile review duplicate-rating guard (in-flight rating reuses one Promise); AI failure classification, usage estimate and cancellation without partial results; `degraded38` encrypted-notebook notice on 3.8 hosts.
- **v2026.12.17**: ecosystem compatibility and stability close-out (includes the 12.14.2 four fixes: Q&A authoring naming/parallel placement, 8-second undo receipt auto-collapse, readback after deck removal, code/mermaid card-face rendering); EN-wire probes; mobile `dvh` fallbacks and ≥44px targets; build-time i18n aliases and `plugin.json` language keys; 300 KiB main-bundle budget.
- **v2026.12.14.1**: deck-management patch: every deck tree/card-grid row "More" offers New sub-deck / Move to group; searchable tree deck picker; lists invalidate after create/rename/move/delete.
- **v2026.12.14**: unified ecosystem release: maintenance-page AI diagnostics wired; misconception clusters and mistake camp lit; 8-second authoring receipts everywhere (batch undo); review TTS unified in `createTtsSession`; "top bar click jumps to review" setting; shared encrypted-notebook admission.
- **v2026.12.13.1**: V2 "skip" writes a non-empty `skipReason` (fixes error); feedback for "re-probe kernel V2"; deck-tree depth indentation; review summary on the finish page; formula template preview; mobile rating bar clear of the safe area and scroll hints; fail-closed target notebook; README copy corrections.
- **v2026.12.13**: unified 2026.12.13 version; native card types via `registerFlashcardType` (attribute Q&A, single/multi/true-false, reveal sequence, dictation/handwriting/code-cloze); unified deck tree; AI 2.0 auto-routing across 9 card types, long-document chunked authoring and AI coaching; incremental reading and study plans; zero-friction authoring receipts and 3.9 adaptation; shared AI routing protocol v2 with read-only destination precheck.
- **v2026.12.3**: ecosystem hotfix: Bazaar `publish.resources` compliance fix and cross-version `lv-kit` style isolation.
- **v2026.12.2**: ecosystem Wave 1B: `revlog-shards` monthly sharding, starred attribute sanitization, zero-copy intake and minimalist notifications.
- **v2026.12.1**: ecosystem Wave 1A hardening and kit closure: SiYuan v3.8.12 alignment, non-forgeable bridge proof and empty-diary cleanup wizard.
- **v2026.12.0**: safety hemostasis and kit consistency: P1 flashcard/storage/bridge hardening and fail-closed notebook probe.
- **v2026.11.1**: v4.1 CalVer milestone: Image Occlusion 2.0 (Hide All, Guess One) and P1 safety/consistency fixes.
- **v0.233.13 ~ v0.233.10**: v4.0.1 attribute Q&A enrollment verification, Block Assistant superblock card maker, disk persistence for kit toggles; v4.0 kit slimming and Task Horizon compatibility; 3.9+ V2 dual-track closure and Block Assistant Plan B; 3.8.12/3.9+ three-track compatibility and Android `Node.contains` protection.
- **v0.233.9 ~ v0.233.6**: kit v200 slimming and native Compass icon, cross-machine snapshot vault and AI privacy gate; Block Assistant zero-DOM intrusion and `lvSurfaceStack` dialog stack; reconstruction milestone (Today overview, three shared hubs, `.lv-ai-thinking` waiting cards, `:has()` 60fps optimization).
- **v0.233.3 ~ v0.233.1**: Compass anti-debounce and LifeLog photo stream / atomic multi-block undo; mobile gesture yielding, IME composition guards and safe area; external excerpt and atomic card paths, mobile full-screen exit flow.

> 📌 Full history: [CHANGELOG.md](./CHANGELOG.md).

</details>

![Live Demo](assets/demo-siyuan-lv-cards.webp)

> 📺 Full interactive guides & HD video walkthroughs: [Lv Cards Official Docs](https://docs.68298100.xyz/33-闪卡/33.1-闪卡-介绍篇) · [Ecosystem Integration Guide](https://docs.68298100.xyz/40-插件联动指南)

---

## ⚡ Core Feature List

### 1. In-Depth Note Authoring & Bi-Directional Tracing
* **Native Block-Level Tracing**: Cards are strongly tied to SiYuan's underlying `block_id`. The card header displays an interactive breadcrumb trail, allowing one-click navigation back to the original source note.
* **Context Slide-Out Drawer**: Encountering doubt during review? Press a shortcut or click to slide out a drawer revealing the 2 preceding and 2 succeeding blocks of the source note—clarifying context without leaving the review flow.
* **Highlight Cloze & Heading Tree Masking**: Highlight key text with `==` to instantly generate cloze cards. Supports multi-level heading tree clozes and sequential cloze reveals.
* **SuperBlock Structured QA & Streamlined Multi-Block Merge**: Selecting multiple blocks in the editor and opening the block-icon plugin menu presents two focused actions—① **"Merge into Superblock Card"** (merges blocks top-to-bottom into a vertical `col` superblock where the first sub-block is the question and subsequent sub-blocks are masked answers), and ② **"Merge into Attribute Q&A Card"** (opens a confirmable question dialog first with zero side effects on cancel, then merges blocks into a vertical superblock with the attribute as question and the whole superblock as answer), fully compatible with both SiYuan `3.8.x` and `3.9` Flashcard V2.
* **Bi-Directional Memo Synchronization**: Jot down personal mnemonic cues or insights during review; memos automatically sync back to the original block attribute.

### 2. Scientific Retention Review & Multi-Modal Recall
* **Native FSRS Algorithm**: Built directly upon SiYuan's native FSRS-5 algorithm. Replaces crude SM-2 multipliers by accurately fitting memory retention curves.
* **4-Level Hint Ladder**: Staggered assistance when stuck (press `h`): Recall Target $\to$ Core Keywords $\to$ Context Clues $\to$ Full Answer. Eliminates binary pass/fail frustration.
* **Same-Session Requeue**: Cards rated as *Again* are seamlessly reintroduced minutes later within the same session for immediate reinforcement.
* **LCS Dynamic-Programming Typing Verification**: Type answers on keyboard with character-level diff highlighting via Longest Common Subsequence (LCS) algorithm.
* **Real-Deck Distractor Choice Practice**: Dynamically extracts genuine candidate answers from other cards in the same deck to form multiple-choice drills, gracefully falling back to free recall when distractors are sparse.
* **Image Occlusion & Excalidraw Canvas Integration**: Mask regions on diagrams and schematics. Direct 1-click jump into SiYuan's native Excalidraw whiteboard editor.
* **Local Web Speech TTS**: 100% offline speech synthesis for hands-free audio listening and pronunciation drills.

### 3. Asset Governance, Pace Control & Interoperability
* **Leech Card Quarantine & Remediation**: Automatically tags and warns cards failing past the lapse threshold (default 8 lapses), guiding users to break down complex cards.
* **7 Cognitive Error Reason Tags**: Categorize lapses on the fly (concept confusion, misread question, unfamiliar material, defective card) for targeted remediation.
* **Session Budget & Pomodoro Timer**: Choose 5/10/15/20/25/30/45/60 minute study budgets (15 minutes by default). Gentle completion alerts prevent cognitive exhaustion.
* **Exam Sprint (Cram Mode)**: Review cards ahead of schedule for upcoming exams without corrupting your daily FSRS schedule.
* **Future 14-Day Load Forecast Calendar**: Visualizes predicted review peaks over the next 7 to 14 days (fixed at 14 in code).
* **Open Ecosystem**: Local parsing and import of Anki (`.apkg`) packages (media is not migrated yet; images/audio remain as placeholder text), bi-directional sync with Obsidian Spaced Repetition (SR) Markdown, and `.lvcards` structured bundle sharing.

### 4. R54 Modern Design System & Dual-Tone Order
* **Two-Layer Floating Architecture**: Subtle tinted canvas (`#F7F7FA`) anchoring pure white floating cards (`#FFFFFF`) with a 2.5% lightness delta and multi-layer downward soft diffuse shadows (Elevation 1/2/3).
* **Two-Color Semantic Separation**: Periwinkle Purple (`#5E59CB`) governs interactive actions and navigation; Cyan Sky Blue (`#0284C7`) exclusively governs positive performance metrics, streaks, review counts, and retention rates.
* **Dark Contrast Accent Card**: The streak card adopts a deep periwinkle-tinted near-black tone (`#171723`, lightness 12%) with high-contrast text to introduce rhythm.
* **4× Extreme Typography Contrast Ratio**: Key numbers scale to 44px (`--lv-type-display-hero`) in tabular numerals, creating a 4.0× visual contrast against 11px auxiliary captions.
* **Touch Target & Line Width Protection**: primary actions expand to $\ge 44\text{px} \times 44\text{px}$ on coarse pointer devices; some secondary controls remain 32–38px (Wave 4 optimization). A 48em maximum line width protects CJK reading comfort.

---

## 📥 Installation

### Method 1: SiYuan Official Bazaar (Recommended)
1. In SiYuan, navigate to: **Settings → Bazaar → Plugins**;
2. Search for `小驴闪卡` or `siyuan-lv-cards`;
3. Click "Install" and enable the plugin.

### Method 2: Manual Package Import
1. Download the latest `package.zip` from [GitHub Releases](https://github.com/xiaolv-suite/siyuan-lv-cards/releases/latest);
2. In SiYuan, open: **Settings → Bazaar → Downloaded → Import Package**;
3. Select the downloaded `package.zip` and enable the plugin.

---

## 🚀 Quick Start (3 Steps)

```text
[ Select Note Text ] ──(== Cloze / Multi-Block Merge)──> [ Press Alt+K for Command Palette ] ──(Start Review / Space / 1-4 Rating)──> [ Native FSRS Scheduling ]
```

1. **Step 1: Notes as Cards**
   * Highlight key terms in any SiYuan document and type `==` to make a cloze card (e.g., `Paris is the capital of ==France==`);
   * Click a single block's left icon to **"Add to Deck"** or **"Set Q&A"**; or select **multiple blocks** and pick **"Merge into Superblock Card"** or **"Merge into Attribute Q&A Card"**.
2. **Step 2: Open Command Palette & Start Review**
   * Press **`Alt+K`** to open the Command Palette (jump to Start Review, Library, Studio, or any panel, or click the topbar icon).
   * Launch an immersive review session directly when cards are due.
3. **Step 3: Active Recall & Rating**
   * Recall the hidden answer, then press **Space** to reveal;
   * Rate your recall using number keys:
     * **`1` (Again)**: Complete lapse; requeues card for same-session practice;
     * **`2` (Hard)**: Recalled with effort;
     * **`3` (Good)**: Normal, correct recall;
     * **`4` (Easy)**: Instant, effortless recall;
   * Native FSRS calculates the optimal next review interval automatically.

---

## 🧭 Main Workspace Panels

| Workspace Panel | Purpose & Capabilities |
| :--- | :--- |
| **Today · Overview (Today)** | Default home landing page: Displays cards due today, goal ring, local revlog active-day streak (not the check-in plugin), weekly activity grid, deck quick review/sprint access, and dormant uncarded knowledge block discovery. The sidebar "More" group is a collapsed entry, not a top-level tab. |
| **Card Library (Library)** | Deck management, full-library search, status filters (New/Review/Due), card-type filters, starred flags, batch add/move/delete, maintenance debt repair, and CSV/Obsidian export. |
| **Marketplace (Market)** | Decentralized public-domain deck showcase across 8 subjects, third-party URL subscriptions, interactive card previews, and 1-click `.lvcards` import. |
| **Card Detail Drawer** | Slides out from any card: Content preview & real-time markdown editing, source block jump with diff comparison, review history log, version snapshots, knowledge object (KO) inspection, and semantic relation lists (no graph view yet). |
| **Authoring Studio (Studio)** | **Manual Authoring**: QA/Cloze/SuperBlock templates with live card face rendering;<br>**AI Wizard**: Material import, preflight consent modal, academic prompt templates, per-candidate vetting, and flashcard quality gates;<br>**Repair Drill**: Interactive tutorial teaching how to repair ambiguous cards. |
| **Learning & Calendar** | **Recap**: 7-day trend charts and recent logs;<br>**Goals**: Exam target dates and daily quotas (plans support all/decks/notebooks);<br>**Calendar**: Monthly heatmaps, future 14-day forecast load calendar, and date-level drilldowns;<br>**Exam sprint**: separate exam plans and high-pressure cram mode (the Exam module is off by default). |
| **Recovery Center** | Consolidates interrupted review sessions, pending inbox items, unfinished AI jobs, and suspended cards with 1-click restore. |

---

## ⚙️ Settings Reference (Defaults & Impact)

> Note: FSRS scheduling parameters such as `desiredRetention` and `maximumInterval` are managed natively by SiYuan's kernel FSRS settings rather than duplicated in plugin settings.

| Category | Option | Label | Default | Description & Impact |
| :--- | :--- | :--- | :---: | :--- |
| **Modules** | Core Module Toggles | `Stats` / `Review` / `Library` / `Inbox` / `Goals` / `Exam` / `Maintenance` / `XP` | All except Exam | Controls navigation visibility without deleting data. **Exam is off by default**; enable it in settings when you need exam sprints. The sidebar "More" group is a collapsed entry, not a top-level tab. Deep links display friendly enable cards. |
| **Rhythm** | Daily New Target | `Daily New Target` | **10** | Quota of new cards introduced per day. Set to `0` for unlimited. |
| **Rhythm** | Daily Review Target | `Daily Review Target` | **20** | Goal used to calculate the completion ring. Set to `0` for unlimited. |
| **Rhythm** | Direct Review on Topbar Click | `Direct Review on Click` | **Enabled** | When cards are due, left-clicking the topbar icon opens review directly; otherwise opens Hub. |
| **Rhythm** | Random Review Order | `Random Order` | **Disabled** | Shuffles the review queue. When disabled, cards appear in logical document sequence. |
| **Rhythm** | Sibling Card Dispersal | `Bury Siblings` | **Enabled** | Delays brother/sister cards from the same block to prevent consecutive spoilers. |
| **Grading** | Rating Mode | `Rating Style` | **Four-Button** | Choose between `Four-Button` (Again/Hard/Good/Easy) or `Three-Button` (Again/Hard/Good). |
| **Grading** | Timeout Action | `Timeout Mode` | **Off** | Options: `Off`, `Auto Reveal`, `Auto Again`. Ideal for timed mock exams. |
| **Grading** | Timeout Seconds | `Answer Time Limit` | **60s** | Per-card active recall countdown timer (range 5s ~ 3600s). |
| **Grading** | Leech Threshold | `Leech Threshold` | **8** | Flags cards as leeches when total lapses reach this number. |
| **Speech** | Text-to-Speech (TTS) | `TTS Speech` | **Disabled** | Automatically speaks the answer on flip using local system voices. |
| **Appearance** | Card Font Scale | `Card Font Scale` | **1.0×** | Scaler (0.85× ~ 1.25×) with live in-situ card preview in settings. |
| **Appearance** | Custom Card CSS | `Custom Card CSS` | Empty | User-defined CSS injected directly into the card reading viewport. |
| **Appearance** | Rating Density | `Rating Density` | **Cozy** | Toggles between cozy and compact rating button heights. |
| **Appearance** | Heatmap Span | `Heatmap Span` | **26 Weeks** | Span of weeks displayed in dashboard heatmap (17 / 26 / 52 weeks). |
| **AI Provider** | Provider Mode | `AI Mode` | **SiYuan Native** | Choose between `SiYuan Native AI`, `Custom Endpoint`, or `Disabled`. |
| **AI Provider** | API Endpoint | `API Endpoint` | Empty | Custom OpenAI-compatible endpoint URL (e.g. DeepSeek, Ollama). |
| **AI Provider** | Connectivity Test | `Test AI Connection` | — | Sends test ping and displays status code and response diagnostics. |
| **AI Provider** | Prompt Template | `System Prompt` | **Academic QA** | Select built-in academic distillation templates or enter custom prompt. |
| **AI Provider** | Emergency Killswitch | `Emergency Killswitch` | **Active** | 1-click pause and revoke for pending AI requests; local cards unaffected. |
| **AI Provider** | Monthly Token Budget | `Monthly Token Cap` | **Disabled** | Sets hard token ceiling; halts outbound generation when exceeded. |

---

## ⌨️ Shortcut Reference

All shortcuts can be customized in SiYuan under **Settings → Shortcuts**:

### 1. Global & Navigation Shortcuts
* **`Alt+K`**: **Open Command Palette** (search actions, jump to pages, start review, quick operations; `Ctrl+K` can be bound in SiYuan Shortcuts if desired)
* **`Alt+Q`**: **Set Attribute Q&A Card** on the current editor block (zero-pollution)
* **`Alt+B`**: **Open Block Assistant Action Center** on the current block
* **`Space`**: Start review or continue active session (on Today dashboard)
* **`==`**: Wrap highlighted selection into cloze card (in editor)

### 2. Review Workbench Shortcuts
* **`Space`**: **Reveal answer** / Reveal next cloze segment
* **`Shift+Space`**: Reveal all cloze segments at once
* **`1`**: Rate **Again** (lapse)
* **`2`**: Rate **Hard**
* **`3`**: Rate **Good**
* **`4`**: Rate **Easy** (in 4-button mode)
* **`c` / `C`**: **Toggle Context Preview drawer** (shows 2 preceding & 2 succeeding source blocks)
* **`z` / `Z`**: **Toggle Zen Focus Mode** (hides surrounding clutter)
* **`Ctrl+Z` / `p` / `q`**: **Undo last action** (rolls back queue, counters, dismissal state, and returns to previous card)
* **`*`**: **Star / unstar current card** (syncs with Card Library starred filter)
* **`x` / `0`**: **Skip current card** (excluded from current session without rating)
* **`s`**: **Suspend for today** (postpones until tomorrow)
* **`e` / `E`**: **Jump to source** (opens original note block in SiYuan editor)
* **`m`**: Edit mnemonic memo for current card (syncs back to source block)
* **`f`**: Open quick reschedule modal (postpone due date)
* **`Ctrl+D` / `⌘+D`**: Dismiss / archive current card immediately (undoable via `p`/`q`)
* **`h` / `H`**: Advance Hint Ladder (Target $\to$ Keyword $\to$ Context $\to$ Answer)
* **`[`**: Peek at the previously answered card

### 3. Library & List Shortcuts
* **`↑` / `↓`**: Navigate and highlight card rows
* **`Enter`**: Open detail drawer for highlighted card
* **`Delete`**: Prompt to delete highlighted card
* **`Esc`**: Close card detail drawer or cancel batch selection

---

## ❓ Frequently Asked Questions (FAQ)

### Q1: I misrated or dismissed a card by accident. How do I undo?
* **Answer**: Press **`p` or `q`** or click the "Undo" button on the top toolbar. The previous card is immediately restored to your screen, dismissal state and counter statistics roll back, and your session resumes seamlessly. Note that because SiYuan's native kernel API does not provide a rating cancellation endpoint, re-rating will apply your corrected score.

### Q2: If I switch computers or reinstall SiYuan, will my cards and logs survive?
* **Answer**: Yes, completely. Lv Cards is **local-first**:
  1. Card scheduling data is stored directly in SiYuan's native `riff` database and synchronizes alongside your notebooks;
  2. Plugin settings, review logs, and goals live in `data/storage/petal/siyuan-lv-cards/` within your workspace;
  3. When moving devices, syncing your workspace directory automatically restores all data. You can also export a full JSON backup under **Settings → Data & Backup**.

### Q3: Why does "Pairing Game" say "Not enough cards"?
* **Answer**: The pairing game requires at least 4 cloze pairs. The engine first looks for cards due today; if you have finished all due cards, it gracefully falls back to pulling random cloze cards from your entire library. If your library contains zero cloze cards (`==cloze==`), author a few cloze cards first to play.

---

## 🔒 Data Storage & Privacy

> **Zero Telemetry · Zero Tracking · No Private Cloud · Absolute Data Ownership**

Lv Cards contains zero third-party analytics or telemetry SDKs. Aside from explicit outbound AI generation requests you actively confirm, **all functionality runs completely offline in your local environment**.

### Local Data Files (stored in `data/storage/petal/siyuan-lv-cards/`):
* `settings.json`: User preferences, module toggles, and algorithm options.
* `revlog.json` & `revlog-shards/`: Monthly sharded local review history logs (timestamps, card IDs, ratings, duration).
* `exam-plans.json`: Sprint goals, target scopes, and review quotas.
* `learning-goals.json`: Personal learning goals and progress records.
* `inbox.json`: Unprocessed material blocks in the inbox queue.
* `source-health.json`: Block validity checks and source fingerprint history.
* `ai-deny-list.json`: Outbound AI blacklists and whitelists.
* `ai-killswitch.json`: Emergency killswitch state and safety event audit logs.
* **Cross-Device Snapshot Vault & AI Gate**: `lvSnapshotVault` writes per-device isolated shards under `/data/storage/petal/xiaolv-suite/vault/devices/<deviceId>/` (`manifest.json` + `siyuan-lv-cards.lvsnap.gz`), automatically stripping secrets and preventing empty-store overwrites; `lvAiGate` enforces "SiYuan Built-in AI Only" (`aiSiyuanOnly`) when enabled in Lv Compass.

---

## 🐴 XiaoLv Plugin Ecosystem

| Plugin | Core Purpose | Repository |
| :--- | :--- | :--- |
| **Lv Check-in** | Local-first habit tracking, countdowns, and yearly heatmaps | [`siyuan-checkin`](https://github.com/xiaolv-suite/siyuan-checkin) |
| **Lv Home** | 1-to-1 `.sy` household archive, expiry alerts, and LifeLog sync | [`siyuan-home`](https://github.com/xiaolv-suite/siyuan-home) |
| **Lv Contacts** | One-person-one-doc PRM, offline China map, and pre-meeting briefs | [`siyuan-contacts`](https://github.com/xiaolv-suite/siyuan-contacts) |
| **Lv Glean** | Deep reading library, grounded library Q&A, and 4 academic citations | [`siyuan-glean`](https://github.com/xiaolv-suite/siyuan-glean) |
| **Lv Cards** | Native FSRS flashcards, SiYuan 3.9 V2 compatibility, and authoring studio | [`siyuan-lv-cards`](https://github.com/xiaolv-suite/siyuan-lv-cards) |
| **Lv Exam** | Timed mock exams, targeted wrongbook drills, and A4 dual-column printing | [`siyuan-exam`](https://github.com/xiaolv-suite/siyuan-exam) |
| **Lv Common** | Native block snippets, dynamic variable forms, and safe clipboard history | [`xiaolv-common`](https://github.com/xiaolv-suite/xiaolv-common) |
| **Lv Speed Switch** | Instant tab switcher, sequential snippet stack, snippet lab, and FAB | [`siyuan-speed-switch`](https://github.com/xiaolv-suite/siyuan-speed-switch) |

---

## 💻 Compatibility & Environment

* **Minimum SiYuan Version**: **$\ge 3.8.4$**
* **Supported Platforms**: Windows, macOS (Intel & Apple Silicon), Linux, iOS, iPadOS, Android, HarmonyOS, Docker Web
* **Responsive Layouts**: Designed for 1280px+ desktop workstations, tablet splits, and 320px~390px mobile screens; primary actions expand to ≥44px on touch, while some secondary controls remain 32–38px (Wave 4 optimization).

---

## 📄 License

This project is licensed under the [MIT License](./LICENSE). Open source and community-driven.
