# 小驴闪卡 v2026.12.72 发布说明

- 版本：`2026.12.72`（三段 CalVer，高于 v2026.12.71）
- 发布日期：2027-01-01
- 适用：思源笔记 3.8.4+（原生闪卡 V2 双轨）
- 兼容性：不改变用户 Markdown、卡片 schema、ReviewSet/排期数据、预算阈值与 lv-kit 托管文件

## 本版亮点

本版为 12.72 统一发版之闪卡仓，聚焦共享底座收敛、同步安全写盘、请求超时与无障碍尾巴清理：

- **T-W2-12 同步安全写盘**：`createPersist` 复用共享 `lvSyncSafePersist`，保留重试/stats 语义；`sync-start` 期间暂存不写盘，`sync-end` 后默认 2500ms 合并写一次，同内容稳定摘要短路 0 写盘；新增 `dispose()` 清理监听与定时器。
- **T-W2-16 fetch 超时与共享原语**：导出宿主 / 旧考试修复宿主 / secrets / capability 请求补默认 `AbortController` 超时；keydown IME 守卫统一复用共享 `isImeComposing`；Phase 2 接入共享 `lv-ial` 与 `lv-http` 投影。
- **T-W2-17 wave2 薄适配**：本地 `kernel-readonly` transport 与 `isKernel38Host` / `kernel38WriteBanner` 收敛为共享 lv-kit 投影上的薄适配器，保留既有导出名、传输形态与错误文案。
- **T-W2-13 无障碍**：13 处未带 key 的 `{#each}` 全部补齐稳定键，新增静态守门测试防止回归。
- **T-W3-11 / WP2**：micro token 统一提升至 12px，移除 `flashcards-type-micro` 白名单条目。
- **T-W4-02 共享测试分片**：`ecosystem-reliability` 拆分为 5 个分片 + `_helpers` + 薄 shim，`.lv-kit.lock.json` 同步 generated=54（sourceCommit `2397956b`）。
- **T-W3-03 确定性打包**：沿用既有确定性 CalVer zip 与构建指纹；本版不改打包脚本、预算阈值与 tracked sidecar。
- **T-W4-07 根仓协同**：API 契约静态基线加严、`--live` 3.9→4.0 只读兼容报告、`--compare-schema` 离线 diff 与纯离线 0 外网 guard/allowlist 运行时约束（根仓 PR #85/#86/#87）纳入 12.72 生态基线。

## 本地构建快照（2027-01-01，Windows，非常规发布资产）

- `dist/index.js` 895,928 B（gzip 287,878 B；ratchet 314,206 B / hard 340,000 B）
- `dist/index.css` 145,547 B；`dist/kernel.js` 83,529 B；`dist/plugin.json` 3,015 B（version `2026.12.72`）
- `package.zip` 2,668,728 B / SHA-256 `4534e584c2878a2a8a7354078c6991649d5ef45a0bc14ea0432b7884b3e46a6f`
- dist JS+CSS 合计 6,250,130 B raw / 1,839,111 B gzip（gzip level 6）
- 本地 Windows 快照留档；正式发版资产见下方「发布回执」，tracked `package.zip.sha256` 已按 Release 实际资产回写

## 发布回执（已发布）

- v2026.12.72 已发布 GitHub Release（release id `505957836`，published 2027-01-01T00:06:43Z）。
- Release 实际资产（tag CI Linux）：`index.js` 895,928 B / SHA-256 `6e69ee8a3990d0ddacd2dc8f256f638e7cfb7cedebf9361bb84619f0d904f77e`；`index.css` 145,547 B / SHA-256 `92a1ee55bc5a0ce37151648980ab02e6577fee883249dec1ea7c0d869613c1a9`；`package.zip` 2,668,966 B / SHA-256 `4c2dc917bed34c4851db2b9122911dee36cc2bcd48b602bd6668481d72cd139c`；`package.zip.sha256` 78 B / asset digest `a89a5e9bd5fc2f9d031195b0a588077ab52ae4f36f58291034b83f8d071d3408`；`plugin.json` 3,015 B / SHA-256 `c926a8348775b6c15315f5ceb41fd0b21d28705146a6721ec91dbe88ddafa538`；`release-provenance.json` 10,691 B / SHA-256 `4495f2645aaf46cf83e8e793c5af77edc9f3e5b3d5321b316a7f3b10294d31e5`。
- tracked `package.zip.sha256` 与 `docs/CURRENT-STATUS.md` 已按上述 Release 实际资产回写；回写 PR 为 STOP-BEFORE-MERGE，不改业务代码、版本号、预算阈值、共享 kit 或 tag。

## 验证清单

- `pnpm check`（types / svelte / versions）
- `node scripts/check-i18n.mjs`、`node scripts/check-governance.mjs`、`pnpm check:docs-facts`
- 全量 `pnpm test`、`pnpm test:ecosystem:reliability`
- `pnpm build`、`pnpm check:bundle`、`node scripts/check-redlines.mjs`
- UI 回归（`CARDS_UI_REGRESSION_STRICT=1 pnpm run test:ui`）与 PR CI 全绿

## 升级说明

- 直接从 v2026.12.71 升级即可，无需手动迁移数据或重建卡片。
- 不修改用户笔记原文与卡片排期；如遇同步进行中的写盘，会在同步结束后合并落盘。
