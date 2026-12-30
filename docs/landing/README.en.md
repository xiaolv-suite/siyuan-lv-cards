# Lv Cards for SiYuan — Turn notes into long-term memory

> Standalone English landing page (paired with the [中文落地页](./README.zh-CN.md) and [standalone HTML version](./index.en.html)). Screenshots and animation use existing real UI assets in this repository; the Anki migration image comes from the bilingual workflow demo page and is labeled as a workflow illustration.

![Lv Cards real UI preview](./assets/hero-preview.png)

**Native SiYuan FSRS · Local-first · Block-level source tracing · Anki / Obsidian bridge**

Lv Cards turns your SiYuan notes into durable memory you can review, trace back, and repair—scheduling stays with the kernel’s native FSRS, and cards stay in your notebook.

[Install in SiYuan](#three-steps-to-your-first-remembered-card) · [Anki migration demo](./anki-migration.en.md) · [GitHub Releases](https://github.com/xiaolv-suite/siyuan-lv-cards/releases/latest) · [中文](./README.zh-CN.md)

## Not just turning notes into a quiz bank—making knowledge stay

| Pain | How Lv Cards answers it |
| :--- | :--- |
| Forgotten right after writing | Every card is bound to its SiYuan block (`block_id`) with persistent breadcrumbs; press `C` to open the two surrounding blocks without leaving review. |
| Bad cards and review debt pile up | Pre-entry learnability guard and one-click atomic splitting; 4-level hint ladder (`h`), same-session requeue, and leech quarantine with remediation guidance. |
| Notes change, cards rot | Source fingerprints detect changed blocks; maintenance shows a baseline-vs-current diff with in-place repair, version snapshots and rollback. |

## From one note to long-term memory

1. **Capture & author**: highlight text with `==` for cloze, use block menus for Q&A, merge blocks into a superblock, or review AI candidates before enrolling—local rules guard quality first.
2. **Active recall**: flip with Space and rate 1–4; supports cloze masking, typing verification, multiple choice, image occlusion and Excalidraw canvas cards.
3. **Long-term scheduling**: official scheduling is handled by SiYuan’s native FSRS; see the next interval under each rating and forecast the next 14 days of load.
4. **Maintenance & bridge**: source-change diffs, leech thresholds and snapshot rollback; open exchange with Anki `.apkg`, Obsidian SR and `.lvcards` bundles.

## Real UI, straight from the app

![Existing live UI animation (17-frame animated WebP)](./assets/demo-live.webp)

*Existing live UI animation (17-frame animated WebP, 960×540): Today overview and review cards in the real app.*

| Real SiYuan walkthrough screenshot (archived 2026-10-31) | Real SiYuan walkthrough screenshot (archived 2026-10-31) |
| :---: | :---: |
| ![Today overview](./assets/today-real.png) | ![Review workspace](./assets/review-real.png) |
| Today overview, streak, goal ring and due workload | Review workspace, hint ladder and next-interval labels |

## Anki migration scenario demo

Parse `.apkg` / `.colpkg` locally on SiYuan Desktop—no Anki client online. Imported cards live as native SiYuan blocks and continue on the kernel’s native FSRS scheduler.

![Anki migration workflow illustration](./assets/anki-migration-en.png)

*Anki migration workflow illustration (from the [English workflow demo page](./anki-migration.en.html); not a screen recording of a live import).*

1. **Choose .apkg / .colpkg**: open Settings → Card imports and AnkiConnect, or run “Import & migrate” / Anki from the command palette.
2. **Local parsing on desktop**: the desktop host reads collection, notes and cards with `node:sqlite` and `zlib`; prefers the real `collection.anki21` database and fails closed on unsupported zstd / anki21b instead of writing placeholder cards.
3. **Idempotent enrollment**: creates the “Anki Import” notebook, matching decks and note blocks, tracked by an Anki guid ledger; re-importing skips cards already imported.
4. **Continue native FSRS review**: imported cards enter the Lv Cards hub directly and can jump back to their source blocks; press `C` for the context drawer during review.

> **Honest boundaries:** media is not migrated yet—images and audio remain as placeholder text and are not written to SiYuan assets; local import requires a desktop host with SQLite and zlib. The animation above is a real UI demo; no real Anki-import GIF was recorded for this delivery (the isolated browser host has no desktop SQLite). The Anki scenario is delivered as bilingual docs and the [workflow demo page](./anki-migration.en.html) plus this workflow illustration screenshot.

## Capabilities

- **Block-level source tracing**: card breadcrumbs and a context drawer bring you back to surrounding note blocks during review.
- **Learnability guard**: overlong, leaky or ambiguous cards are flagged before enrollment, with one-click atomic splitting.
- **Native FSRS scheduling**: official scheduling is delegated to SiYuan’s native FSRS, dual-track compatible with 3.8.x and 3.9 Flashcard V2.
- **Leech remediation**: leech quarantine, 7 error-reason tags, a 4-level hint ladder, same-session requeue and session budgets.
- **Open exchange**: local Anki `.apkg` / `.colpkg` import and `.apkg` export, Obsidian SR round-trip and `.lvcards` share bundles.
- **Local-first privacy**: no telemetry or tracking; cards stay in SiYuan’s riff database, and AI sends only chosen material after confirmation.

## Three steps to your first remembered card

Supports SiYuan 3.8.4+ (desktop and mobile). Install from the official bazaar, or use the offline package.

1. Open SiYuan: **Settings → Bazaar → Plugins**;
2. Search for `小驴闪卡` or `siyuan-lv-cards`;
3. Click Install and enable the plugin.

Or download `package.zip` from [GitHub Releases](https://github.com/xiaolv-suite/siyuan-lv-cards/releases/latest) and import it via **Settings → Bazaar → Downloaded → Import Package**.

## Your data stays in your notebook

- Card bodies live in SiYuan’s core riff database; the plugin reads and writes only through kernel APIs and never copies or locks them.
- Settings, review logs and Anki ledgers are stored in `data/storage/petal/siyuan-lv-cards/` inside your workspace, synced only through your own sync channel.
- No telemetry or tracking; AI authoring sends only the material you confirm to your configured provider, while core review and export work fully offline.

---

Related: [README 中文](../../README.md) · [README English](../../README.en.md) · [Changelog](../../CHANGELOG.md) · [Official docs](https://docs.68298100.xyz/33-闪卡/33.1-闪卡-介绍篇) · [Anki workflow demo page](./anki-migration.en.html) · [中文落地页](./README.zh-CN.md)
