# 小驴闪卡 v2027.1.0 发布说明

- 版本：`2027.1.0`（三段 CalVer，高于 v2026.12.75）
- 发布日期：2027-01-01
- 适用：思源笔记 3.8.4+（原生闪卡 V2 双轨）
- 兼容性：不改变用户 Markdown、卡片 schema、ReviewSet/排期数据、预算阈值与 tracked `package.zip.sha256`（保持 v2026.12.75 Release 值）

## 本版亮点

本版为 2027.1.0 统一大版本之闪卡仓，聚焦 SQL 清零、四原语首批接入、共享底座投影同步与 kernel.js 沙箱收口：

- **O6 SQL 无 LIMIT 清零（PR #165）**：12 处查询改为分片 ≤64 / 显式 `LIMIT`，覆盖 `due-shared`、`siyuan` API、`dialog-actions`/`host-delegates`、维护修复控制器、报告写入、复习面包屑/队列质量、维护页与标签管理；新增 O6 回归。根仓 O6 门禁已切默认 strict，8 仓实跑 0 命中。
- **四原语首批接入（PR #169）**：`src/core/secrets.ts` 宿主只读判断统一为 `isHostReadOnly`（保留 `settingsWindow`/`openInWindow` 本地条件与 `readOnlyFallback` 返回结构）；AI 治理与备份/修复历史接入 `trimBoundedLogEntries`：`cost-ledger.ts`（cap 2000，保留当月完整性）、`kill-switch.ts`（events cap 50）、`mcp-write-backups`（`status=active` 不被 TTL 误删）、`legacy-exam-repair.ts`（history cap 10）、`provenance.ts` / `content-versions.ts`（仅 `maxEntries` 保护回滚版本）。
- **kit #99/#100/#102 投影同步（PR #167 / #168）**：同步四原语加固（`lv-boundary-schema`/`lv-bounded-log`/`lv-host-readonly`/`lv-window-bus`）、B8 `ecosystem-bridge-kit` unknown fail-closed 与 `lv-ai-router`/`lv-secret-host` host-readonly 收口投影；`.lv-kit.lock.json` 刷新（generated=54 不变）。
- **kernel.js setTimeout 清理（PR #170）**：`src/kernel/lv-cards-capability.ts` 移除 2 处 `setTimeout`（goja 沙箱无宿主定时器），新增 `kernel-goja-env-guard` 守卫断言 `kernel.js` 无 `setTimeout`/DOM/require。
- **红线基线（PR #166）**：`scripts/important-baseline.json` 同步 `!important` 6,697/138。
- **生态同发版（2027.1.0）**：SQL 无 LIMIT 清零 + O6 默认 strict、B8 unknown fail-closed、四原语加固与 8 仓首批接入、雷切 JS→TS 70/70、T-W4-07 PR4 共享契约 fixture 与 speed 首仓接入、`!important` 6,697/138、lv-cards kernel timeout 清理。
- **版本与文档**：`package.json` / `plugin.json` / `src/core/lvcards-package.ts` / `src/bootstrap/dialog-actions.ts` / `tests/wave2-cards-1260.spec.ts` / 双语 README / `CHANGELOG.md` / `docs/CURRENT-STATUS.md` / 本说明 / `docs/v2027.1.0-change-log.md` 同步 `2027.1.0`。

## 本地构建快照（2027-01-01，Windows TZ=UTC，非常规发布资产）

- `dist/index.js` 899,375 B（gzip 289,049 B；ratchet 314,206 B / hard 340,000 B）
- `dist/index.css` 145,547 B；`dist/kernel.js` 84,675 B；`dist/plugin.json` 3,013 B（version `2027.1.0`）
- `package.zip` 2,682,509 B / SHA-256 `9e631ef62c686ec30d558681b153ddc3d67e2875b605ef50dac02e06e3c469f9`
- 本地 Windows 快照留档；tracked `package.zip.sha256` 保持 v2026.12.75 Release 值，正式发版资产以 `v2027.1.0` tag CI Release 为准并回写

## 验证清单

- `pnpm check`（types / svelte / versions）
- `node scripts/check-i18n.mjs`、`node scripts/check-governance.mjs`、`pnpm check:docs-facts`
- 全量 `pnpm test`、`pnpm test:ecosystem:reliability`
- `pnpm build`、`pnpm check:bundle`、`node scripts/check-redlines.mjs`
- UI 回归（`CARDS_UI_REGRESSION_STRICT=1 pnpm run test:ui`）与 PR CI 全绿

## 升级说明

- 直接从 v2026.12.75 升级即可，无需手动迁移数据或重建卡片。
- 不修改用户笔记原文、卡片 schema 与复习排期；本版完成 SQL 分页/LIMIT 清零、四原语接入、kit 投影同步与 kernel.js 沙箱收口。
