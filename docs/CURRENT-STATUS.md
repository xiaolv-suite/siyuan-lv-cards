# 小驴闪卡当前状态

更新：2026-12-18（当前代码基线 v2026.12.28，发布候选准备）。本文件是当前状态入口；旧STATUS/HANDOFF与路线文档保留历史，不作为当前测试或发布结论。

- 源码版本：v2026.12.28（`package.json`、`plugin.json`、`src/core/lvcards-package.ts` 的 `PLUGIN_VERSION` 与 README/CHANGELOG 一致）。文档基线同步到 `v2026.12.28`，历史版本号与审计数字保留为当时快照。
- 本版范围：自定义 AI 模式缺 Key 或未填端点且思源内置 AI 可用时自动回退内置 AI（不改写已保存 custom 设置，topic#136）；同步共享 lv-kit K-01 通知套件零行为瘦身与 K-02 罗盘 `lv-kit-capture.js` 懒分包（备份/恢复族并入 `lv-kit-vault.js`）；不改卡片 schema 与复习排期。阶段 1 项按 cut line 顺延。详见 `CHANGELOG.md`。
- 发布/安装：当前为本地发布候选，尚未 tag/Release/同步；发布与集市状态以 GitHub Release 为准。LP5（罗盘低频工作台/块助手）按 ruling 记为 blocked，不随本版发布。
- v2026.12.28 本地构建与验证数字（dist/index.js 尺寸/gzip、package.zip 尺寸/SHA-256）见根仓发版记录与 `package.zip.sha256`（本地 Windows 构建字节与 Linux CI 不同，Release 后以 Release 实际资产回填）。
- 验证边界：自动化单测、类型/Svelte/版本/文档事实检查与生产构建是发版门禁；本地测试不等同于真机、物理磁盘或真实 provider 的完整验收，真机与设备验收范围见 `docs/34-真机验收清单.md`。
- 历史：v2026.12.22 Release 实际构建（Linux CI，2026-12-17）：`dist/index.js` 940784 B（gzip 297472 B）、`dist/index.css` 139780 B、`package.zip` 2328943 B / SHA-256 `85ce47f179297f14f8dd4f028fe867240d682101d8757df0977dd4090f5bee1b`。A-C-02、A-C-06、A-E-02/04/05/06 未在 12.22 范围。

## 开放待办与历史归档（G0-3，2026-12-17）

- 当前开放待办只在本文件维护；历史 TODO/ROADMAP/backlog 池已移至 [docs/archive/README.md](archive/README.md)，原路径（除特殊说明外）保留短指针。
- 归档注记：已落地旧项：阶段 2「撤销复习恢复选择题计数」等已完成，不再重复排期；`docs/17-待办清单.md`、`docs/30-待办治理与执行顺序.md`、`docs/43-当前状态审计与开发交接.md` 受 `check-governance`/`check-docs-facts` 契约及 docs/31 索引约束保留原路径未移动；开放待办只在 docs/CURRENT-STATUS.md 维护。
