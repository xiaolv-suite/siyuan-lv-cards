# 小驴闪卡 v2026.12.74 发布说明

- 版本：`2026.12.74`（三段 CalVer，高于 v2026.12.73 / 本仓上一版 v2026.12.72）
- 发布日期：2027-01-01
- 适用：思源笔记 3.8.4+（原生闪卡 V2 双轨）
- 兼容性：不改变用户 Markdown、卡片 schema、ReviewSet/排期数据、业务代码、预算阈值与 tracked `package.zip.sha256`

## 本版亮点

本版为 2026.12.74 统一发版之闪卡仓，聚焦 WP2 共享 kit 的对比度与小字号收尾：

- **WP2 共享 kit（根仓 PR #90 / 本仓 PR #159）**：`lv-ui` 浅色 `--lvx-text-muted` `#26262ea3 → #26262eb0`（canvas 4.48→5.23、surface 4.63→5.44、sunken 4.30→4.99；暗色 `#ececf3a8` 不变）；`lv-notice-kit` 7 处 <12px 字号统一 12px（`.lv-notice-more`、`.lv-notice-source-badge`、`.lv-notice-repeat`、`.lv-notice-btn`、`.lv-notice-btn--mute`、capsule-action、`.lv-entry-moon`）。
- **Stage B sync-kit**：同步根仓 kit 投影（`src/libs/ui/lv-ui.css`、`src/libs/ui/lv-ui.ts`、`src/libs/lv-notice-kit.ts`）并刷新 `.lv-kit.lock.json` 3 个哈希（generated=54）；不新增 public 文件名、不改 `plugin.json` `publish.resources`。
- **WP2 白名单收口**：根仓 `scripts/gates/wp2-whitelist.json` 清掉 4 条已修复的打卡 B 类项（8→4），保留 4 条已批准例外（本仓 `cards-topic203-budget-pill` / `cards-topic203-budget-select` 命中）。
- **版本与文档**：`package.json` / `plugin.json` / `src/core/lvcards-package.ts` / `src/bootstrap/dialog-actions.ts` / `tests/wave2-cards-1260.spec.ts` / 双语 README / `CHANGELOG.md` / `docs/CURRENT-STATUS.md` / 本说明 / `docs/v2026.12.74-change-log.md` 同步 `2026.12.74`。

## 本地构建快照（2027-01-01，Windows，非常规发布资产）

- `dist/index.js` 895,924 B（gzip 287,872 B；ratchet 314,206 B / hard 340,000 B）
- `dist/index.css` 145,547 B；`dist/kernel.js` 83,529 B；`dist/plugin.json` 3,015 B（version `2026.12.74`）
- `package.zip` 2,668,958 B / SHA-256 `8a23b58654b2a1b21551f8816a67222f5eafd21a99e9d166e0a3c38da12bacb8`
- 本地 Windows 快照留档；tracked `package.zip.sha256` 保持 v2026.12.72 Release 值，正式发版资产以 `v2026.12.74` tag CI Release 为准并回写

## 验证清单

- `pnpm check`（types / svelte / versions）
- `node scripts/check-i18n.mjs`、`node scripts/check-governance.mjs`、`pnpm check:docs-facts`
- 全量 `pnpm test`、`pnpm test:ecosystem:reliability`
- `pnpm build`、`pnpm check:bundle`、`node scripts/check-redlines.mjs`
- UI 回归（`CARDS_UI_REGRESSION_STRICT=1 pnpm run test:ui`）与 PR CI 全绿

## 升级说明

- 直接从 v2026.12.72 升级即可，无需手动迁移数据或重建卡片。
- 不修改用户笔记原文与卡片排期；本版仅同步共享样式的对比度与字号修复。
