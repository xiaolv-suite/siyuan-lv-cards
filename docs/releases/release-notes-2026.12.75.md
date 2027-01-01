# 小驴闪卡 v2026.12.75 发布说明

- 版本：`2026.12.75`（三段 CalVer，高于 v2026.12.74）
- 发布日期：2027-01-01
- 适用：思源笔记 3.8.4+（原生闪卡 V2 双轨）
- 兼容性：不改变用户 Markdown、卡片 schema、ReviewSet/排期数据、预算阈值与 tracked `package.zip.sha256`（保持 v2026.12.74 Release 值）

## 本版亮点

本版为 2026.12.75 统一发版之闪卡仓，聚焦 3 项缺陷修复（B6/B4/B1）与共享底座 kit #94 投影同步：

- **B6 标签目录分页（PR #162）**：`src/ui/manager.svelte` `SELECT DISTINCT tag ...` 加显式 `ORDER BY tag LIMIT 500 OFFSET ...` 分批（最多 200 批、重复签名早停），避免 >64 个标签时被内核 `/api/query/sql` 默认 64 行截断；新增 64+ 标签目录回归夹具。
- **B4 密钥写入迁移 lv-secret-host（PR #162）**：`src/core/secrets.ts` 写入统一委托共享 `lv-secret-host` 单写入口（Web Locks/同窗队列、锁内 `/api/system/getConf` 回读、槽位合并、`allowedHosts` 保留、空值删槽、写后核验），保留 readOnly 回退、超时与测试注入语义，补并发回归。
- **B1 卸载前持久化冲刷（PR #162）**：`onunload` 入口最先 `await this.persist.waitAll(3000)` 冲刷持久化队列（`sync-start` 暂存期强制 flush 落盘），再释放 disposer 与 lifecycle，避免卸载丢最后写入。
- **Stage B kit #94 同步**：`src/libs/core/lv-batch-write.ts`、`src/libs/core/lv-http.ts`、`src/libs/core/lv-sync-safe-persist.ts` 与 `.lv-kit.lock.json` 同步根仓 kit #94 投影（sync-safe dispose/flush、lv-http clone 超时竞争、batch-write 加固；generated=54 不变）。
- **O6 SQL 无 LIMIT 静态门禁**：根仓 PR #95 纳入 `sql-select-without-limit`（默认 warn + strict 开关；本仓 B6 命中随本版修复，存量批量 >64 命中留待后续清理/白名单）。
- **版本与文档**：`package.json` / `plugin.json` / `src/core/lvcards-package.ts` / `src/bootstrap/dialog-actions.ts` / `tests/wave2-cards-1260.spec.ts` / 双语 README / `CHANGELOG.md` / `docs/CURRENT-STATUS.md` / 本说明 / `docs/v2026.12.75-change-log.md` 同步 `2026.12.75`。

## 本地构建快照（2027-01-01，Windows TZ=UTC，非常规发布资产）

- `dist/index.js` 897,113 B（gzip 288,349 B；ratchet 314,206 B / hard 340,000 B）
- `dist/index.css` 145,547 B；`dist/kernel.js` 83,529 B；`dist/plugin.json` 3,015 B（version `2026.12.75`）
- `package.zip` 2,677,865 B / SHA-256 `6b0cb61a212c297c3df19c261507708a9be2ff7787f80007e48172712a846bcb`
- 本地 Windows 快照留档；tracked `package.zip.sha256` 保持 v2026.12.74 Release 值，正式发版资产以 `v2026.12.75` tag CI Release 为准并回写

## 验证清单

- `pnpm check`（types / svelte / versions）
- `node scripts/check-i18n.mjs`、`node scripts/check-governance.mjs`、`pnpm check:docs-facts`
- 全量 `pnpm test`、`pnpm test:ecosystem:reliability`
- `pnpm build`、`pnpm check:bundle`、`node scripts/check-redlines.mjs`
- UI 回归（`CARDS_UI_REGRESSION_STRICT=1 pnpm run test:ui`）与 PR CI 全绿

## 升级说明

- 直接从 v2026.12.74 升级即可，无需手动迁移数据或重建卡片。
- 不修改用户笔记原文与卡片排期；仅修复标签目录截断、密钥并发写入与卸载冲刷，并同步共享底座投影。
