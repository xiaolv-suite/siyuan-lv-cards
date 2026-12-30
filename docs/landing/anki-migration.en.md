# Anki migration scenario demo · Lv Cards

> English Anki migration scenario document (paired with [中文版](./anki-migration.zh-CN.md), the [English landing page](./README.en.md) and the [animated workflow demo page](./anki-migration.en.html)).
>
> Note: this document explains behavior and workflow; it is not proof that a live Anki import was completed on this machine. A real import requires SiYuan Desktop and a valid `.apkg` / `.colpkg` file.

![Four-step Anki migration workflow illustration](./assets/anki-migration-en.png)

*The workflow illustration comes from this repository’s [English workflow demo page](./anki-migration.en.html) (CSS step highlight), uses a sample filename, and is not a screen recording of a live import.*

## When this helps

- You have existing Anki decks and want to continue reviewing them in SiYuan, with notes and cards linked back to their source blocks.
- You prefer not to hand your cards to another cloud: `.apkg` / `.colpkg` is parsed locally on SiYuan Desktop, without the Anki client online.
- You want imported cards to continue on SiYuan’s native FSRS scheduler rather than starting another scheduling store.

## Four steps

| Step | Action | What happens |
| :--- | :--- | :--- |
| **01 Choose a file** | Open **Settings → Card imports and AnkiConnect** and click “Import Anki deck (.apkg)”, or run “Import & migrate” / Anki from the command palette. | Pick a local `.apkg` or `.colpkg` file. |
| **02 Local parsing on desktop** | Run on SiYuan Desktop (a host with `node:sqlite` and `zlib`). | Reads collection, notes, cards and revlog counts locally; prefers the real `collection.anki21` database; the `anki-zstd` lazy chunk covers zstd / anki21b compatibility, and unsupported compression fails closed with a clear error instead of writing placeholder cards. |
| **03 Idempotent enrollment** | After parsing, maps decks and templates into SiYuan. | Creates the “Anki Import” notebook, matching decks and note blocks automatically; an Anki `guid` ledger makes re-importing the same `.apkg` skip cards already imported. |
| **04 Keep reviewing** | Open the Lv Cards hub or Library to see imported cards. | Cards become native SiYuan blocks scheduled by the kernel’s native FSRS; jump back to source blocks during review or press `C` for the context drawer. |

## Honest boundaries

- **Media is not migrated yet**: images / audio remain as placeholder text and are not written to SiYuan assets.
- **Host requirement**: local import requires a desktop host with `node:sqlite` and `zlib`; browser or isolated web environments state this unsupported capability instead of faking success.
- **Unsupported compression**: zstd / `anki21b` and similar unsupported entries fail closed with an explicit error (or follow the current version’s actual support status) rather than creating broken cards.
- **Not an Anki replacement**: AnkiConnect connection testing is an optional separate capability; core local import does not require the Anki client online. Anki and Obsidian are trademarks of their respective owners; this plugin is not affiliated with them.

## Real production settings component capture (evidence and boundary)

![Real SettingsPanel imports section in the browser fixture (English UI)](./assets/settings-import-en.jpg)

*Real production `SettingsPanel` `imports` section in a browser fixture (archived 2026-10-18): shows the “Import Anki deck (.apkg)” entry and the local-parse capability fallback notice. This screenshot only proves the production settings entry and fallback wording; it is not a successful desktop import and does not replace desktop-host acceptance.*

## Animation and recording note

- The landing page includes the existing real UI animation [demo-live.webp](./assets/demo-live.webp) (17-frame animated WebP, 960×540, showing Today overview and review).
- No live Anki-import GIF was recorded for this delivery: the isolated web/browser environment does not provide a desktop SQLite host, so a real local `.apkg` parse cannot run there; we do not fabricate a successful-import recording.
- Instead this PR ships **bilingual docs + an animated workflow demo page ([English](./anki-migration.en.html) / [中文](./anki-migration.zh-CN.html)) + workflow illustration screenshots ([English](./assets/anki-migration-en.png) / [中文](./assets/anki-migration-zh.png)) + a real production settings component capture**.

## Links

- [English landing page](./README.en.md) · [中文落地页](./README.zh-CN.md)
- [English workflow demo](./anki-migration.en.html) · [中文流程演示页](./anki-migration.zh-CN.html)
- [Lv Cards README](../../README.en.md) · [Changelog](../../CHANGELOG.md) · [GitHub Releases](https://github.com/xiaolv-suite/siyuan-lv-cards/releases/latest)
