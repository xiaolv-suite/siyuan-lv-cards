# 小驴闪卡 v2027.1.1 发布说明

- 版本：`2027.1.1`（三段 CalVer，高于 v2027.1.0）
- 发布日期：2027-01-02
- 适用：思源笔记 3.8.4+（原生闪卡 V2 双轨）
- 兼容性：不改变用户 Markdown、卡片 schema、ReviewSet/排期数据、pins/tag 与 lv-kit 托管内容；tracked `package.zip.sha256` 保持 v2027.1.0 Release 实际资产值，待 v2027.1.1 Linux Release 后回写

## 本版亮点

本版为 2027.1.1 收尾版之闪卡仓，聚焦内核端点契约、兼容读门禁、kit #109 投影与预算/CSS 收口：

- **T-W4-07 PR4 共享内核端点契约（PR #173）**：新增 `scripts/kernel-contract-probe.cjs`、`tests/fixtures/siyuan-api-contract.json` 与 `tests/kernel-endpoint-contract.spec.ts`，锁定 39 个内核端点 / 4 个 nonKernel 与 subsetSha256 封条；3.9 全量零 diff、4.0 七类字段级 diff、upstreamOnly 不误报。
- **四原语第二批兼容读门禁（PR #174）**：新增 `src/core/compat-read-gate.ts`，接入 kit `lv-boundary-schema` 的 `parseLvBoundaryJson` 与串行 `migrate`；settings 历史 v1 真快照（v2026.12.0 / v2026.12.75）迁移至当前 v2，revlog 兼容 v1 legacy 与 v2 sharded meta 真快照；未知 / 未来 / 非法版本 fail-closed 并透传隔离副本。`src/bootstrap/storage-loader.ts` 接入加载门禁；`tests/fixtures/compat/` 新增 README（标明 git 来源）与 4 份真实历史快照及 `tests/compat-read-gate.spec.ts`。
- **kit #109 T-W3-13 PR2 投影同步（PR #176）**：`src/libs/lv-notice-kit.ts` 2 处宿主只读判断改用 `isHostReadOnly`；`src/libs/lv-secret-host.ts` diagnostics ring（按 `at`）、`src/libs/lv-kernel-mcp.ts` auditLog（按 `ts`）、`src/libs/ecosystem-bridge-kit.ts` bridge diagnostics ring（按 `at`）改用 `trimBoundedLogEntries` 并原地 `splice` 保持共享数组引用；`tests/ecosystem-reliability/_helpers.cjs` 补 bounded-log 白名单；`.lv-kit.lock.json` 刷新（generated=54 不变）。
- **CSS 瘦身与预算收紧（PR #175）**：`src/index.scss` 等价去除 3 处默认百分比（-9 B）；`bundle-budget.json` ratchet 基线按 v2027.1.0 实测收紧至 289,049 B（hard 340,000 / warn 310,000 不变）；当前 gzip 292,250 B ≤ 棘轮 294,829 B（余 2,579 B）。
- **依赖维护（PR #121）**：Dependabot npm-minor-patch 依赖组升级。

## 本地构建快照（2027-01-02，Windows TZ=UTC）

- `dist/index.js` 908,337 B（gzip 292,250 B；ratchet 294,829 B / hard 340,000 B）
- `dist/index.css` 145,538 B；`dist/kernel.js` 84,706 B；`dist/plugin.json` 3,013 B（version `2027.1.1`）
- `package.zip` 2,685,661 B / SHA-256 `53f954879820519b46bbb04474f146a02c39d367ad199ca36b901aff40c6fe26`
- 本地 Windows 快照留档；正式发版资产以 v2027.1.1 tag CI Linux Release 为准，tracked `package.zip.sha256` 发版后由回写 PR 对齐

## 发布回执

待 v2027.1.1 tag CI Release 产出后由回写 PR 补充实际 release id / 资产大小与 SHA-256。

## 验证清单

- `pnpm check`（types / svelte / versions）
- `node scripts/check-i18n.mjs`、`node scripts/check-governance.mjs`、`pnpm check:docs-facts`
- 全量 `pnpm test`、`pnpm test:ecosystem:reliability`
- `pnpm build`、`pnpm check:bundle`、`node scripts/check-redlines.mjs`
- UI 回归（`CARDS_UI_REGRESSION_STRICT=1 pnpm run test:ui`）与 PR CI 全绿

## 升级说明

- 直接从 v2027.1.0 升级即可，无需手动迁移数据或重建卡片。
- 不修改用户笔记原文、卡片 schema 与复习排期；本版完成 T-W4-07 PR4 契约接入、兼容读门禁、kit #109 投影同步与预算/CSS 收口。
