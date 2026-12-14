# 小驴闪卡当前状态

更新：2026-12-15（当前代码基线 v2026.12.18，准备发版）。本文件是当前状态入口；旧STATUS/HANDOFF与路线文档保留历史，不作为当前测试或发布结论。

- 源码版本：v2026.12.18（`package.json`、`plugin.json`、`src/core/lvcards-package.ts` 的 `PLUGIN_VERSION` 与 README/CHANGELOG 一致）。文档基线同步到 `v2026.12.18`，历史版本号与审计数字保留为当时快照。
- 本版范围：SK1 AI Key 读回状态区分（确认空/不可读）；SK2 已发布四修复的回归锁定（产品代码改动 0）；SK3 移动复习防重复评分与在途收口；SK4 AI 失败分类/用量/取消与首次 AI 生成思考卡；GH6 3.8 宿主 `degraded38` 加密本限制提示；共享 lv-kit 同步（含 `./lv-safe-mode` 测试 stub 与 LP3 修复）。不改卡片 schema 与复习排期，详见 `CHANGELOG.md`。
- 发布/安装：发布与集市状态以 GitHub Release 为准；本分支尚未 tag/Release。LP5（罗盘低频工作台/块助手）按 ruling 记为 blocked，不随本版发布。
- 验证边界：自动化单测、类型/Svelte/版本/文档事实/治理检查与生产构建是发版门禁；本地测试不等同于真机、物理磁盘或真实 provider 的完整验收，真机与设备验收范围见 `docs/34-真机验收清单.md`。
