<div align="center">

<img src="icon.png" width="88" alt="Lv Cards Logo" />

# Lv Cards
### Full-Lifecycle Local-First Flashcard Memory Engine for SiYuan

**Current Version: v2026.12.35** ｜ [📖 Official Docs](https://docs.68298100.xyz/33-闪卡/33.1-闪卡-介绍篇) ｜ [Changelog](./CHANGELOG.md) ｜ [中文](./README.md) ｜ [English](./README.en.md)

[![Release](https://img.shields.io/badge/release-v2026.12.35-blue.svg)](https://github.com/xiaolv-suite/siyuan-lv-cards/releases)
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

## 🚀 What's New in v2026.12.35 (Bazaar SemVer Fix & Release CI Compatibility Fix)

> Single-repo replacement release following `v2026.12.34` (Lv Cards only). This release switches to the Bazaar-accepted three-segment semantic version `2026.12.35` (strictly higher than the listed `2026.12.33`), adds the pre-release SiYuan Bazaar hard gate, and includes the release CI sidecar contract-test compatibility fix; product behavior, card schema, review scheduling and user Markdown are unchanged.

- **Version fix**: release version unified to `2026.12.35` (legal three-segment CalVer; retired four-segment versions are removed from code/docs).
- **CI test compatibility**: `tests/topic158-cards-sidecar-format.spec.ts` verifies the committed `HEAD:package.zip.sha256` as `<hex>  package.zip` with two spaces + LF and matches the current-version local build record (or the written-back Release actual line); when CI builds first and rewrites the working-tree sidecar, only its two-space + LF format is checked; the no-`*package.zip` assertion remains.
- **Verification**: version unified to `2026.12.35`; `pnpm check`, `check:versions`, `check:docs-facts`, `check:tokens`, full `pnpm test`, `pnpm build`+`smoke:dist`, `check:bundle`, `bazaar-release-preflight` results per `docs/CURRENT-STATUS.md`.
- **Release**: v2026.12.35 published as GitHub Release (release id 492133316; tag CI Linux `package.zip` 2376477 B / SHA-256 `4bec5ad5504a4877d3af2bc438b5e8d393ab395808badd1336c27f3d28739bf2`; local Windows build 2369088 B / SHA-256 `04630069f06b3fd7d9281bfa75e4f117652e0d4855c263c865e263f29c2ea7bd` differs in bytes).

## 🚀 Previous Release (v2026.12.34 · Unified Release: A · Closing Release)

> Follows `v2026.12.33` (unified `2026.12.34` across all 8 plugins). This closing release for Lv Cards completes the WP2 type/touch/contrast gate fixes, root-scope reduced-motion handling, 3 bare-Chinese i18n migrations and sidecar whitespace format alignment; card schema, review scheduling, user Markdown, shared kit and budget JSON are unchanged.

- **Type & touch**: desktop `--lv-type-caption-size` / `--lv-type-meta-size` / `--lv-type-smaller-size` raised to 12px (263 references / 3 definitions; mobile 390 stays 12px); settings `.lv-settings-nav-chip` gets a 44×44 coarse/≤680 hit area (desktop 28px unchanged); new `tests/topic158-type-tokens.spec.ts` and `tests/topic158-cards-coarse-navchip.spec.ts`.
- **Contrast**: new `--lv-color-data-text` token (light `rgb(3, 105, 161)` / dark `rgb(125, 211, 252)`) replaces direct `--lv-color-data` on 9 data-text usages, keeping the base token for fills/graphics.
- **Reduced motion**: `prefers-reduced-motion: reduce` now uses a root-scope blanket (animation/transform disabled, opacity fade kept) covering card/dialog roots plus source-preview and receipt portals; new `tests/topic158-cards-reduced-motion.spec.ts`.
- **i18n & sidecar**: 3 bare-Chinese notification strings in deck-manager/review moved to bilingual keys; `package.zip.sha256` and `vite.config.ts` now use the two-space format.
- **Verification**: `pnpm check`, `check:versions`, `check:docs-facts`, `check:tokens`, full `pnpm test`, `pnpm build`+`smoke:dist`, `check:bundle` — see `docs/CURRENT-STATUS.md`.

**v2026.12.33 released baseline (Mobile Space & Density Spec v1)**

> Follows `v2026.12.32` (unified `2026.12.33` across all 8 plugins). This release ships the first batch of Mobile Space & Density Spec v1 for Lv Cards: header 97.8→52, Hero 224→202.5, stats 294→226.6, "My Decks" section header 121→73, and deck cards 114→106, bringing the first deck card into the first screen; real 44px hit areas, zero desktop 1440×900 regression, dark/320×568/130% font verified; card schema, review scheduling and user Markdown are unchanged.

- **Mobile density v1 (Today overview)**: header becomes a single row (refresh keeps a real 44px target); Hero padding/radius/spacing tightened with 34px engine segmented controls and expanded 46px hit areas; stats keep the 5-cell 2-column grid with 6×8 padding, single-line detail ellipsis and 18px numbers; the "My Decks" header stays on one row with three buttons in a horizontal scroller (real 44px targets, right-edge fade); deck cards use 6×10 padding, 4px gap, 28px icon and nowrap action row.
- **Tests and budgets**: new tests/topic151-mobile-density.spec.ts locks the new rules and existing 44px/18·16px contracts; shared kit and budget JSON unchanged; full tests and check:bundle/check:governance/check:tokens results are in docs/CURRENT-STATUS.md.
- **Release**: v2026.12.33 published as GitHub Release (release id 490178043; tag CI Linux `package.zip` 2374021 B / SHA-256 `86819fda201bc18f2e73cb1d44dc10581af841e90d72b46a0f9e34438b1329cf`; local Windows build 2366592 B / SHA-256 `fdbd996b2140229d6da9e0c648ce5ad985b7ba91aa55989046eefd418983f0d5` differs in bytes).

**v2026.12.32 released baseline (KIT P1 Batch & Shared Lifecycles)**

> Follows `v2026.12.31` (unified `2026.12.32` across all 8 plugins). This release ships the KIT P1 batch and follow-up batch: shared lv-kit KIT-01/13/06/07/08/09/10/11/04/05 and unified secret-host semantics, plus flashcard fixes LV-B-09 (no plaintext key fallback on bind failure) and LV-B-27 (four-part CalVer in the version script). Card schema, review scheduling and user Markdown are unchanged.

- **No plaintext key fallback (LV-B-09)**: when secret binding fails, plaintext stays in session memory only with an explicit alert; settings.json/exports/backups strip secrets and never claim configured; startup migration failures also persist stripped settings.
- **Four-part CalVer (LV-B-27)**: `scripts/update_version.js` parses/formats/increments `YYYY.M.N` and `YYYY.M.N.P` correctly (December rolls to January of the next year, never producing 2026.13.0).
- **Shared base (KIT P1 & KIT-09/10/11/04/05)**: exact 8-plugin topbar allowlist and recovery, bridge cycle/re-entrancy guards, AI router policy-rejection fallback and source awareness, unified secret-host single write path and default-deny gate, 12px alignment; streaming reader release, explicit install lifecycles for router/gate/ui-prefs, notice listeners tied to owner lifecycle, post-receipt snackbar delivery, and external popup collection defaulting to closed with compressed blocks only hidden.
- **Verification**: `pnpm check`, `check:versions`, `check:docs-facts`, `check:governance`, `check:bundle`, full `pnpm test`, `pnpm build`+`smoke:dist` — see `docs/CURRENT-STATUS.md`.

**v2026.12.31 released baseline (Code-Review P1 Fixes & KIT-02 Lossless Snapshot)**

> Follows `v2026.12.30` (unified `2026.12.31` across all 8 plugins). This code-review P1 fix round syncs the shared lv-kit KIT-02 lossless snapshot/DR behavior (no more lossy redaction touching ordinary text or fields) and lands 7 flashcard P1 fixes: V2 probes return null on query failure instead of treating cards as gone, deck rename/delete aborts when current state cannot be read, shard read/remove failures are explicit with purge readback verification, V2 reads no longer share a default latestKey and do not swallow StaleRequestError, kernel block DOM is parsed via inert templates, shared AI router receives AbortSignal, and unknown rating receipts lock per-card with a Refresh queue unlock. Card schema, review scheduling and user Markdown are unchanged.

- **Data correctness (LV-B-05/02/03/01)**: V2 probe/delete readback returns null as unverified and falls back to remove; deck rename/delete aborts when revision cannot be read and keeps optimistic concurrency; shard readDir/removeKey failures throw and purge verifies with a listKeys readback; V2 reads no longer share a default per-endpoint latestKey and StaleRequestError is not treated as empty.
- **Safety and entry points (LV-A-03/B-07/LV-B-10/LV-A-01)**: pairing game/inbox parse kernel block DOM via inert `<template>`; shared AI router in SiYuan mode receives `AbortSignal`; unknown rating receipts lock the rating bar and gestures per card with a Refresh queue primary action to unlock after verification.
- **Shared base (KIT-02)**: syncs lv-kit lossless snapshot/DR serialization without lossy redaction of ordinary text/fields.
- **Verification**: `pnpm check`, `check:versions`, `check:docs-facts`, `check:governance`, `pnpm test`, `pnpm build`+`smoke:dist`, `check:bundle` — see `docs/CURRENT-STATUS.md`.

**v2026.12.30 released baseline (Second UI Walkthrough: Mobile 44px Touch & 12px Type, First-Screen Polish)**

> Follows `v2026.12.29.1` (returning from a single-repo patch to the unified CalVer `2026.12.30`). This release focuses on 390 mobile / coarse-pointer 44px hit areas, a 12px mobile type floor, review/workbench/deck-manager first-screen compaction, and the shared lv-kit B "modern cards" refresh. Card schema, review scheduling, user Markdown and release budgets are unchanged.

- **Mobile touch & type**: review hints, AI coach, breadcrumbs, the 6 Hub buttons, authoring tabs, workbench and zen-island controls now meet 44px coarse-pointer targets, with visible mobile text at 12px or larger.
- **First screen & shared base**: compact review toolbars keep full deck names, banners are dismissible; deck manager shows at most two tool rows above the fold; shared kit B overlay/button styling, 44px composer/document-picker controls, 44px sheet history/recent chips and display labels for muted category IDs are synced.
- **Verification**: `pnpm check`, `check:versions`, `check:docs-facts`, `check:governance`, `pnpm test`, `pnpm build`+`smoke:dist`, `check:bundle` — see `docs/CURRENT-STATUS.md`.

**v2026.12.29.1 released baseline (SiYuan 3.9.0 Conflict-Card Zero-Count Hotfix)**

- **Conflict-card visibility**: V2 list/management queries now pass `includeConflicts:true` and the native `matchAll` query; deck sizes fall back to `included-excluded`, and the overview falls back to a read-only conflict-aware query for real total/due counts.
- **Verification**: new regression `tests/v43-siyuan39-conflict-cards.spec.ts`; gates and build results are recorded in `docs/CURRENT-STATUS.md`.

**v2026.12.29 released baseline (Q-Wave UX Fixes: Layer Tokens, 44px Touch & Stage 1 Critical Defects)**

- **Stage 1 critical (F-series)**: dynamic layer governance, clear-key `null` guards, quiz snapshot consistency, 44px hit areas.
- **Q-01 layer tokens**: dialogs/confirms/drawers/toasts converge on layer tokens, removing high hardcoded values such as the drag ghost 9999.
- **Q-02 touch**: zen-island controls get 44px coarse-pointer hit areas.
- **Shared base**: lv-kit Wave1 K-03~K-06 sync (sponsor-card lossless recompression included).
- **Build/CI**: new read-only Linux zip preflight workflow.
- **Checks**: `pnpm check`, `check:versions`, `check:docs-facts`, `pnpm test`, `pnpm build`+`smoke:dist`, `check:bundle` per `docs/CURRENT-STATUS.md`.

## 🚀 Previous Release (v2026.12.28 · Auto Fallback to Built-in AI for Custom AI, Shared Base K-02 Chunk Sync)
> Follows `v2026.12.22`. No new features: custom AI card generation is no longer blocked when custom mode lacks a key or endpoint — if SiYuan built-in AI is available, the effective mode falls back to `siyuan` automatically without rewriting saved custom settings; syncs the shared lv-kit K-01 notice-kit slimming and the K-02 Compass `lv-kit-capture.js` lazy chunk; card schema and review scheduling are unchanged.

- **Auto fallback (topic#136)**: when custom mode lacks a key/endpoint and built-in AI is available, card generation runs with built-in AI; restoring the custom config resumes direct custom calls. Eligibility, actual calls, route labels, job ledger, health checks, diagnostics, question drafting, coaching and budget preview share one contract, with settings/workbench/wizard and bilingual hints updated.
- **Shared base (K-01/K-02)**: zero-behavior slimming of `lv-notice-kit`; Compass splits out `lv-kit-capture.js` with backup/restore in `lv-kit-vault.js`; `publish.resources` updated.
- **Checks**: `pnpm check`, `check:versions`, `check:docs-facts`, `pnpm test`, `pnpm build`+`smoke:dist`, `check:bundle` per `docs/CURRENT-STATUS.md`.

## 🚀 Previous Release (v2026.12.22 · Review Banner Collapse, 44px Mobile Touch, Pairing Race, Import Safety & Cross-Plugin Rating Contract)

> Follows `v2026.12.21`. This release closes out review/dashboard polish, `.lvcards` import safety and the exam↔cards rating contract: desktop review banners collapse into count status pills, seven mobile dashboard control groups are at least 44px, switching decks during pairing reloads the latest selection, `.lvcards` import adds limits/batched creation/failure cleanup, and rating events carry stable `operationID/eventID`; card schema and review scheduling are unchanged.

- **Desktop review banner collapse (A-C-01)**: detail is hidden by default; the top status pill (with recheck/load-reduction/quality-exclusion counts) stays visible and expands on click; all data-testid/classes and mobile 44px pills stay, while 1–4/Space/Ctrl+Z handling is unchanged.
- **Mobile dashboard touch (A-C-03)**: at ≤780px or coarse pointer, refresh, available time, primary start review, tool buttons, today's deck and deck quick buttons are at least 44px.
- **Pairing race (A-C-04)**: decks can be switched while loading; each load bumps a generation to cancel stale requests so late responses never overwrite the latest choice.
- **`.lvcards` import safety (A-C-05)**: count/card/total/package limits reject oversized input before any write; imports are batched and failures can clean up documents created in this run.
- **Cross-plugin rating contract (A-E-01/A-E-03)**: `lv-cards:reviewed` carries stable `operationID/eventID` and qid, `.lvcards` preserves exam qid attributes as-is; card schema and scheduling stay unchanged.
- **Checks**: `pnpm check`, `check:versions`, `check:docs-facts`, `pnpm test`, `pnpm build`+`smoke:dist`, `check:bundle` are green; main gzip 297,472 B is within the 301,750 B ratchet.

## 🚀 Previous Record (v2026.12.19 Direct Deck Picker, Card-Face Sanitization & Revlog Shard Preservation)

> Follows `v2026.12.18`. No new user features, and card schema and review scheduling are unchanged. This release fixes the dashboard "Select deck" button to open the deck picker and jump straight into review, hardens card-face and preview sanitization, keeps revlog shards on partial restores without revlog data, and syncs the shared lv-kit Compass D4. LP5 (Compass) is recorded as blocked by ruling and is not part of this release.

- **Dashboard "Select deck" goes direct**: clicking now opens the deck picker and enters the chosen deck's review; when the host does not provide the picker it falls back to the Decks tab, and only then scrolls into view; new Chinese/English copy is added.
- **Card-face sanitization (M-09)**: inline SVG is rebuilt from a whitelist, stripping `foreignObject/iframe/style`, dangerous inline styles, remote images and `srcset`; review faces, AI-wizard/quick-create/attribute-Q&A previews and creation mask previews all pass the same sanitizer.
- **Keep revlog shards on restore (M-17)**: revlog shards are purged only when the backup itself contains `revlog.json`; older or trimmed backups restoring other slots keep existing shards.
- **Zero-copy flag honored (M-07)**: `zeroCopy:false` forces an independent atomic card so exam analysis never leaks onto the card front.
- **Shared base (Compass D4)**: syncs the Compass quick-bar rename and confirm, notification count and clear confirmation, and search-scope/truncation notes.
- **Checks**: `check` (types/svelte/versions), `check:docs-facts`, `test`, `build` + `smoke:dist` and `check:bundle` are green (main gzip 297,416 / ratchet 301,750 B).

### v2026.12.18 AI Key Readback, Mobile Review & AI Failure Classification

> Follows `v2026.12.17`. No new user features, and card schema and review scheduling are unchanged. LP5 (Compass) is recorded as blocked by ruling and is not part of this release.

- **AI Key readback (SK1)**: distinguishes a confirmed-empty slot from a temporarily unreadable one; startup self-healing only clears confirmed-empty slots; bind readback trusts the server-echoed `data.items`; a missing custom key means zero AI requests.
- **Four-fix regression lock (SK2)**: two new regression suites (19 tests) lock Q&A card naming and placement, verified deck removal, code/mermaid faces and the 8-second receipt; zero product-code changes.
- **Mobile review anti-double-rating (SK3)**: in-flight rating shares one Promise; once the kernel receipt lands the card is recorded as reviewed; back confirmation waits for it to settle, screen-off pauses the timer, and double taps or resume no longer write twice.
- **AI failure classification, usage & cancel (SK4)**: separates retryable failures, quota exhaustion, configuration-unavailable and cancellation; the wizard shows estimated usage and failure actions; cancellation returns no partial result; the first AI generation attaches the thinking card and can be cancelled.
- **3.8 compatibility notice (GH6)**: on 3.8 the first-run banner reuses the shared `degraded38` branch to show the encrypted-notebook write restriction; 3.9 stays unchanged; lv-kit is synced.
- **Checks**: `check` (types/svelte/versions), `check:docs-facts`, `check:governance`, `test`, `build` + `smoke:dist` and `check:bundle` are green.

### v2026.12.17 Ecosystem Compatibility & Stability

> Follows `2026.12.14.1`; the `2026.12.14.2` four-fix patch never had its own Release and shipped with 2026.12.17.

- **Stable four fixes (formerly .2)**: Q&A card naming and parallel placement; creation receipt auto-collapses after the 8-second undo window; deck removal re-reads to confirm (no deckID only unlinks, keeping the card source); code/mermaid card-face rendering fixed.
- **EN-wire**: Doctor Key / encrypted-notebook / monthly budget probes, a pre-batch-fix snapshot, and greyed library rows with a banner.
- **Mobile (OPT-11a)**: popovers and drawers gain `dvh` fallbacks and ≥44px primary touch targets.
- **i18n (OPT-11b)**: build aliases plus `plugin.json` language keys let SiYuan locales resolve directly.
- **Safety & bundle (OPT-05/OPT-01b)**: XSS/pagination/shared-kit/chunk-extraction closeout; 300 KiB main-package budget, with Build before Check.

### v2026.12.14.2 Stable Four-Fix Patch (shipped with 2026.12.17)

> A patch on top of `2026.12.14.1`. It only fixes four stable-version issues; no new features, schema changes or scheduling changes.

- **Q&A card naming & placement**: the block menu item is renamed to "Q&A card" and moved next to cloze/occlusion/superblock authoring; the command palette and slash menu follow the same wording.
- **Receipt auto-dismiss**: after the 8-second undo window, the receipt stays for a 4-second grace period and then closes automatically; hovering/focus pauses it, so it no longer blocks the bottom bar.
- **Verified deck removal**: removal now reads back after deleting and reports "Removal did not take effect" when the card is still present; with a deckID it detaches membership and verifies, without one it only clears deck membership and keeps the card source and block, showing "Removed from deck; the card is kept".
- **Code & mermaid faces**: code blocks keep multi-line wrapping/indentation, hide line numbers and expand folded state; mermaid is lazily rendered from the host asset with a source fallback; choice extraction excludes mermaid source so edge labels are no longer used as options.

### v2026.12.14.1 Deck Management Patch

> A patch on top of the `2026.12.14` ecosystem release. It only changes deck management and deck selection; card data and review scheduling are untouched.

- **Unified create & move**: in both the deck tree and card grid of Deck Management, every row's More menu now offers "New sub-deck" and "Move to group"; the Flashcard Manager sidebar gains "New deck", so creating, moving and re-parenting no longer require switching screens.
- **Tree deck picker**: the deck picker in the Attr-QA / Merge to Attr-QA dialog is now a searchable tree popover with indentation, expand/collapse and Esc-to-close, keeping the "already in deck" hint and no longer using `—` prefixes for hierarchy.
- **Refresh after changes**: creating, renaming, moving or deleting a deck invalidates the list; the authoring page refreshes its picker on open/focus, so a newly created deck is visible immediately on return.

### v2026.12.14 Unified Ecosystem Version

> All 8 plugins move to `2026.12.14`. This release completes the flashcards Wave 1 wiring for maintenance diagnosis, unified creation receipts and facet TTS, without changing card data or review scheduling.

- **Maintenance AI diagnosis wired**: leech split / duplicate merge / source-change triage now call real host callbacks; only local aggregate counts are sent to the model (never card text, block IDs or notebook paths), no AI configuration means zero external requests, and suggestions stay read-only until the user confirms.
- **Misconception clusters / wrong-answer camp lit up**: the maintenance page builds clusters from misconception tags plus local card titles, and renders nothing when there is no data.
- **8-second creation receipt everywhere**: Alt+Q single/multi-block, cloze multi-block and dialogs, all four superblock branches, occlusion save and AI batch creation now show the receipt; batches can be undone at once, and cards attached to existing user blocks never delete the source text on undo.
- **Facet TTS in review**: front/back/field speech is managed by `createTtsSession`; switching cards or destroying the page stops playback, and dictation auto-read explicitly uses `trigger: "auto"`.
- **Top-bar direct review switch**: a new setting exposes "top-bar click opens review", wired into settings search and bilingual i18n.
- **Shared encrypted-notebook admission**: `src/core/encrypted-notebook.ts` now delegates to the lv-kit implementation while keeping its old exports, and fixes the missed `unlocked === true` case.

### v2026.12.13.1 Patch Content

- **V2 "skip" fix**: V2 sessions now send a non-empty `skipReason` when skipping, fixing `skipped flashcard requires a reason`.
- **V2 kernel re-probe feedback**: Settings → Data → "Re-probe kernel V2" now shows in-progress, success and failure states.
- **Deck tree depth**: child decks are indented by `depth`, so hierarchy is visible in the tree.
- **Session summary**: sessions that contain forgotten cards now show a round summary on the completion page.
- **Formula template preview**: previews render through the host KaTeX; saving still writes a cloze card (`prompt + ==answer==`), with no new card type.
- **Mobile rating bar**: the rating bar clears the SiYuan status bar and bottom safe area.
- **Mobile scroll hints**: template and stats rows now hint that they can scroll horizontally.
- **Card detail title**: attribute Q&A cards prefer the prompt / `custom-riff-title` in card detail lists.
- **Fail-closed target notebook**: when the target notebook is unavailable, card creation is refused with a message instead of silently switching notebooks.
- **README corrections**: tightened claims around the unwired wrong-answer camp, forecast horizon, study-plan scope, semantic relations, touch targets, receipt coverage, `.apkg` media and streak semantics.

### v2026.12.13 Release Content

- **Unified 2026.12.13**: all 8 plugins shared that version; it fixed the five display/interaction issues reported after 2026.12.12 while keeping its features. This patch (`2026.12.13.1`) does not change the other 7 plugins' version line.
- **Display fixes**: the deck tree no longer paints full-row vertical stripes on nested rows; the portaled deck picker keeps its theme tokens and is opaque again; the quick-card action bar sticks to the hub panel; the marketplace search uses the lv-kit input style and a real icon; the mobile heatmap's today ring is no longer clipped.
- **Native card types are first-class**: attribute Q&A (dual templates = two independently scheduled cards), single/multi choice and true-false, reveal-item sequences, and dictation/handwriting/code-fill domain types all plug in through 3.9's `plugin.registerFlashcardType` contract — createable, editable, uninstallable with a non-empty fallback; standard types gain native creation entry points.
- **One package tree**: four hand-written trees become one searchable, expandable, keyboard-friendly tree, with low-frequency entries tucked into a hub and pin-able back; the occlusion entry joins that tree, and desktop popovers mount on `body` and read the real dialog level instead of mis-anchoring.
- **AI 2.0**: auto-routing for nine card types plus long-document chunking by heading; the review page gains an AI coach that sends nothing by default, offers three-tier Socratic hints (with leak checks), a Feynman self-check that never touches grades or scheduling, and diff-preview → confirm → rollback for bad cards; plugin-private AI endpoints and keys no longer write through to shared ecosystem config.
- **Incremental reading & study scheduling**: an isolated queue and checkpoints that write 0 into FSRS until you promote a card to a standard V2 card; exam plans scoped to all/decks/notebooks and counted down to a target date, with native StudyPolicy support that can target the current document; FSRS Helper overload smoothing with preview, apply and bulk undo; the wrong-answer camp and misconception clusters are not wired yet (marked "coming soon").
- **Zero-friction authoring & 3.9 hardening**: one create-receipt bar (locate block / try it now / 8-second undo) covering manual quick-card and selection clozes only — superblock, `Alt+Q` and AI authoring have no undo yet; `:::` and `??` double cards with independent sources that never leak the answer, formula clozes behind a leak gate, `.apkg` round-trip (imported media is not migrated yet; images/audio remain as placeholder text) plus RemNote/Readwise minimal import; the sample deck parses legacy riff→V2 reviewSet, today's due count is no longer crushed by overdue, "not today" uses the kernel's `buriedUntil + reason`, a `null` external-intake file is treated as empty, native ratings no longer write UUIDs into `blockID`, and unwired "AI diagnose" entries no longer render.
- **Ecosystem base (lv-kit)**: AI routing moves to protocol v2 with one shared router instance per page; the overall wait is now a real hard budget instead of open-ended waiting; a new read-only destination preflight shows each plugin's real first hop and whether data leaves the device; tier 5 is fixed to the "offline rule draft" label; tier copy drops over-promises (tier 4 documents ~45s per call and a 100/day cap).

![Live Demo](assets/demo-siyuan-lv-cards.webp)

> 📺 Full interactive guides & HD video walkthroughs: [Lv Cards Official Docs](https://docs.68298100.xyz/33-闪卡/33.1-闪卡-介绍篇) · [Ecosystem Integration Guide](https://docs.68298100.xyz/40-插件联动指南)

<details>
<summary>View Historical Release Highlights (v2026.12.3 and earlier)</summary>

### v2026.12.3
* Ecosystem 2026.12.3 hotfix — Bazaar `publish.resources` compliance (`siyuan-note/bazaar#2620`) and cross-version `lv-kit` style isolation.

### v2026.12.2
* Ecosystem Wave 1B (2026.12.2) `revlog-shards` monthly sharding, starred attribute sanitization, zero-copy intake, `doc#59` minimalist notifications, and 7 Compass fixes.

### v2026.12.1
* Ecosystem Wave 1A (2026.12.1) hardening & kit closure — SiYuan v3.8.12 alignment, `WeakMap` `callerProof` bridge verification, and `12-01` empty-diary cleanup wizard.

### v2026.12.0
* Ecosystem 2026.12.0 safety hemostasis & kit consistency release — P1 flashcard/storage hardening and `listOpenNotebooksStrict` fail-closed notebook probe.

### v2026.11.1
* Ecosystem v4.1 CalVer milestone — Image Occlusion 2.0 (Hide All, Guess One) and 6 P1 safety/consistency fixes.

### v0.233.13
* v4.0.1 Attribute Q&A enrollment verification, one-click `make-superblock-card` (N-block merge & whole-superblock answer), and disk persistence for `lv-kit` toggles.

### v0.233.12
* v4.0 shared `lv-kit` slimming, Task Horizon compatibility, Block Assistant 8px right-slot corridor, and 3 deterministic IIFE chunks closure.

### v0.233.11
* v3.1 SiYuan 3.9+ V2 dual-track closure, cross-plugin interop, `lv-kit` Plan B Block Assistant, and Android/desktop-mirror fixes.

### v0.233.10
* SiYuan v3.8.12 / v3.9+ 3-track backward compatibility, Android `Node.contains` fix, deck batch/search upgrades, and `lv-kit` v210 R3 UI/Block-Assistant polish.

### v0.233.9
* Shared `lv-kit` v200 slimming (~490 KiB main bundle), restored SiYuan `litheness` compass icon, SiYuan v3.9 dual-track compatibility, `lvSnapshotVault` disaster recovery, and `lvAiGate` privacy gate.

### v0.233.8
* Zero-Touch Block Assistant delete/hide hardening, decluttered Starline dashboard/deck manager/quick-card, review modal `lvSurfaceStack`, and dark/mobile UI polish.

### v0.233.7
* Direct Overview landing, shared Launchpad/AI Router/Block Assistant hubs, `.lv-ai-thinking` AI wait cards, zero `:has()` / zero heavy-blur 60fps polish, and tiered boot storage reduction.

### v0.233.6
* Shared ecosystem hub integration, `.lv-ai-thinking` AI waiting cards, zero `:has()` polish, and tiered boot storage reduction.

### v0.233.1
* External clipping and atomic card authoring separation (Protocol v1.7.8), mobile full-screen exit flow via `openMobileFileById`, and Launchpad topbar startup convergence.

### v0.233.0
* **Epoch 7 Full Ecosystem Infrastructure Federation (Protocol v1.6.0)**:
  - **Xiaolv Launchpad (`lvLaunchpad`)**: Topbar aggregation with 4 deep secondary actions (Start Review Session, Extract Cards from Selection, Recalculate Forgetting Curves, Manage Decks), with dynamic badge updates;
  - **Ecosystem Omnisearch (`lvOmnisearch`)**: Registered search provider for decks and flashcard block contents across `content` and `markdown` fields with 1-click navigation;
  - **Cross-Plugin IFTTT Automation (`lvAutomation`)**: Automatic flashcard generation from wrong exam questions (`rule-exam-to-cards`) via standard cloze question format;
  - **Federated Lossless Disaster Recovery (`lvBackup`)**: 1-click ecosystem-wide backup export & atomic transaction restore with reverse rollback compensation;
  - **Ecosystem Diagnostics Badge (`lvEcosystem`)**: Floating status pill in Dashboard and Settings displaying linked plugin count and daily activity statistics;
  - **Progressive De-noising Notification Center (`lvNotify`)**: Automatic batch creation folding (`×2`, `×3`), interactive review reminders with snooze/mute, and inline micro-haptics on rating;
  - **Resource Hardening & Concurrency Locks**: Unified `lvTicker.onMinute` with 60s low-power mode on blur, midnight `onDateCross` due recalculation, `withDocLock` write barriers, and top-surface Esc key arbitration;
  - **Unified AI Gateway & Daily Stream**: Centralized `lvAi.chat` with shared API keys and token-bucket concurrency limiters, plus `lvActivity.record` daily timeline export.
* **Expanded E2E Automation Suite (54/54 All Green)**:
  - Walkthrough expanded from 49 to 54 browser checks, verifying launchpad actions, omnisearch hits (29+), wrongbook automation, and ecosystem status pills.

### v0.232.0
* **Full Public Marketplace Feature Alignment (Based on Xiaolv Interoperability Spec)**:
  - **Deck Quality Metrics Dashboard**: Embeds card-type breakdown bars, FSRS difficulty ladders (Basic ★1-2, Intermediate ★3-4, Advanced ★5), and memo/expansion coverage ratios for every marketplace deck;
  - **Cross-Disciplinary Flashcard Cart (Cart & Selective Stash)**: Selective item and whole-deck stash into the floating Cart Dock; 1-click batch export to `.lvcards` bundles or direct cloning into SiYuan;
  - **Non-Destructive Delta Sync & Patch Merge**: Fine-grained remote delta comparison (added, updated, unchanged); merges new cards and revisions while **strictly preserving local FSRS parameters, review schedules, and mastery states**;
  - **Privacy Sanitizer**: Automatic scan for absolute local disk paths and internal `siyuan://blocks/...` URIs before deck sharing;
  - **Expanded E2E Automation Suite (pnpm e2e:isolated)**: 49/49 end-to-end browser walkthrough checks passing cleanly.

### v0.231.0
* **Launched "Flashcard & Knowledge Marketplace" Top-Level Workbench**:
  - **Primary Navigation Anchor**: Elevated "Market" to top-level sidebar navigation alongside Today, Library, Studio, and Learn;
  - **Immersive Marketplace Studio (`MarketplaceStudio`)**: Responsive grid showcase covering 8 major academic disciplines with zero-copyright public domain certification;
* **Aligned with siyuan-exam Public Marketplace Protocol & Decentralized Architecture**:
  - **Decentralized Lightweight Catalog**: Reuses `MarketplaceCatalog` / `MarketplaceItem` specification with client-side direct fetching and zero server dependencies;
  - **Custom 3rd-Party Network Sources (URL)**: Supports user-defined JSON direct link subscriptions (similar to Legado book sources);
  - **8 Curated Public Domain Decks**: Math formulas, Computer 408, English vocabulary, Civil Code, Physics laws, Data structures, History, and Logic;
* **Flashcard-Native Features & 1-Click FSRS Import**:
  - **Interactive Click-to-Flip Card Previews**: Previews question stem, answer, memo, and initial FSRS difficulty;
  - **1-Click Native Deck Import**: Automatically creates decks, deduplicates content, writes to SiYuan notebooks, and binds FSRS parameters;
  - **Bi-directional Portability (`.lvcards`)**: Strict `lvcards.v1` compatibility with 100% lossless sharing between Lv Cards and Exam plugin;
* **Expanded E2E Automation Suite (pnpm e2e:isolated)**: 47/47 end-to-end browser walkthrough checks passing cleanly.

### v0.230.0
* **Xiaolv Sibling Ecosystem Bidirectional Interoperability**:
  - **siyuan-exam**: Exam date countdown capsule, dedicated badges, practice launcher, and rating Good/Easy wrongbook clearance;
  - **siyuan-checkin**: Zero-config intelligent check-in auto-matcher (`findMatchingCheckinItemId`);
  - **xiaolv-common**: Common snippets import in AI Wizard, `getTodaySummaryText` dynamic macro;
  - **siyuan-speed-switch & siyuan-glean**: Apple WidgetKit Bento 3.0 support and glean origin badges;
* **AI Wizard Experience & Parameter Enrichment**: 5 distinct question focus tags, demo presets, format cleaner, and drag-and-drop block support;
* **Decks-First Architecture in Library**: Subnav reorganized to `[Deck Management] -> [Cards Detail] -> [Maintenance Debt]`; active deck console;
* **Isolated E2E Automation Expansion**: 42/42 isolated browser walkthrough checks passed.

### v0.229.0
* **Comprehensive Isolated E2E Automation Suite (pnpm e2e:isolated)**: Deeply integrates kernel authentication, static chunk contracts, Riff review lifecycle, document linkage & attribute mirroring (starred, leech, lapses, error reasons, SQL board), and real headless Chrome 14-step UI & interaction verification;
* **Authoring & Deck Management Interactive Convergence**: Precision focus targeting on mandatory guard failures, option removal answer key auto-shift, deck merge with delete source deck option, and rename Escape cancel;
* **Ecosystem Compatibility Hardening**: Serialized multi-cloze Anki extraction with DOM mask nesting protection, and attribute regex support for unquoted, single-quoted, and double-quoted values.

### v0.228.0
* **SiYuan Ecosystem Plugin Format Compatibility**: Researched and aligned native SiYuan flashcard kernel, SiYuanMemo (CDF), ZY Assistant, Flashcard Toolbox, Highlight Cloze, and Sy-Recite;
* **Anki Cloze & Custom Title Support**: In-memory parsing and masking for `{{c1::answer}}` & `{{c1::answer::hint}}`; rendered `custom-riff-title` badge for cards;
* **Multi-Deck Comma Mapping & Builtin Deck Identification**: Supported native `custom-riff-decks="d1,d2"` multi-deck comma mapping and auto-recognized SiYuan builtin default deck.

### v0.227.0
* **Mandatory Element Hard Guards & Status Checklist**: Enforced deck, question stem, and type-specific answer requirements with live validation capsules; card creation is strictly disabled and auto-focuses missing fields when requirements are unmet.
* **Smart Question Text Splitter & Math Symbol Toolbar**: Reference Exam plugin authoring workflow; 1-click intelligent text parsing for pasted questions (stem, options, answer, analysis); math, pinyin, and formatting symbol insert docks.
* **Unified Deck Management & Legacy/3rd-Party Sync**: Deep scanner for native block attributes, 3rd-party plugin attributes, and tag-based decks; 1-click sync into native Riff decks with comprehensive management dashboard (merge, rename, clean empty).

### v0.226.0
* **Isolated Web Testing Environment & Native Hollow Icons**: Dedicated isolated SiYuan desktop web instance at `<isolated-test-workspace>` (port 43930); all icons aligned to SiYuan native 24x24 outline Lucide SVG symbol sprites.
* **Authoring & Onboarding Flow Enhancements**: Fixed empty deck selection deadlock; added dedicated Single/Multi-Choice and True/False card form, in-editor selection authoring menu, shortcut template switching, and click-to-flip preview; streamlined 3-step zero-friction onboarding.
* **All-Type Sample Decks & KaTeX Formula Rendering**: 14 flashcard types covered in sample deck; dynamic host KaTeX asset injection fixing blank formulas; 100% feature coverage survey of native SiYuan flashcard APIs.

### v0.225.0
* **SiYuan Block Attributes Mirroring (D1)**: Starred status (`custom-lv-starred`), leech card quarantine (`custom-lv-leech`, `custom-lv-lapses`), and error reasons (`custom-lv-error-reason`) are now synced in real time to native SiYuan block attributes, making cards queryable via native SiYuan search, Attribute Views, and embedded SQL blocks.
* **Bi-directional Source Block Backlinks & In-Place Authoring**: Quick Card now detects the active document in SiYuan, offering 1-click source backlink attachment (`> 来源：((id "title"))`) or appending the card directly into the current note; Marker Cards and AI Wizard automatically inherit source block and document provenance so flashcards appear directly in the original note's native Backlinks panel.
* **Dynamic Dashboard & Leech Document**: 1-click generation and opening of a live SiYuan note utilizing native SQL embedded blocks (`{{SELECT * FROM blocks WHERE ...}}`) to dynamically aggregate leech cards, starred cards, error tags, and recent cards in real time, accessible via Command Palette, Maintenance, and Settings.

<details>
<summary>📜 View Historical Releases (v0.224.0 ~ v0.210.0)</summary>

* **v0.224.0**: Pre-entry learnability guard & 1-click card splitting (Quick Card/Marker Cards/AI); source-change side-by-side diff & repair loop with version history; 1-click historical version restore in Card Detail.
* **v0.223.0**: Relocated Hub sub-navigation by task, slimmed Today deep-stats, promoted deck actions to first screen, and fixed Onboarding Step 1 & topbar landing.
* **v0.222.0**: Streamlined review toolbar to 5 core buttons, unified Session Preferences and the 3-way Remove from Review modal, fixed cloze focus hijack, and kept the rating bar above the fold at 1024px and 150% zoom.
* **v0.221.0**: Fixed SuperBlock QA authoring & Maintenance false positives; archived 42 unreachable experimental core modules and aligned bilingual docs.
* **v0.220.0**: Fixed second-card "document path is ambiguous" errors, onboarding sample-card empty false positives, image-occlusion target/opacity/edit-readback bugs, review settings forwarding, scoped custom card CSS, timed-challenge answer masking, version-acceptance refresh, and `.lvcards` conflict strategy selection.
* **v0.219.0**: Undo no longer rolls back historical revlog entries for skipped/requeued/Cram cards; `Ctrl+D` dismissal can be undone; Cram sessions isolated from formal daily state; starred-card persistence, dismissed-card filtering and done-screen targeted Cram.
* **v0.218.0**: Added Leech card warning banner, H-key graded cueing, breadcrumb block locator, sibling card dispersal, 7-day workload forecast bar chart, Cram quick review, and R54 design system refinement.
* **v0.217.0**: Landed 22-slot immutable snapshot persistence queue, cross-tab deck scope propagation, incremental revlog rollback, and global command registration.
* **v0.212.4**: Added presentation privacy mode, review card source breadcrumbs, and `.lvcards` diff inspector (unwired experimental modules such as scalar numeric policy have been moved to `archive/`).
* See [CHANGELOG.md](./CHANGELOG.md) for full details.

</details>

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
