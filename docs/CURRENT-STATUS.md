# 小驴闪卡当前状态

更新：2026-12-16（当前代码基线 v2026.12.19，准备发版）。本文件是当前状态入口；旧STATUS/HANDOFF与路线文档保留历史，不作为当前测试或发布结论。

- 源码版本：v2026.12.19（`package.json`、`plugin.json`、`src/core/lvcards-package.ts` 的 `PLUGIN_VERSION` 与 README/CHANGELOG 一致）。文档基线同步到 `v2026.12.19`，历史版本号与审计数字保留为当时快照。
- 本版范围：总览「选择卡组」改为打开卡组选择器并直达该卡组复习（回退卡组页签/滚动）；M-09 卡面与预览净化加固（内联 SVG 白名单、剥离危险标签/样式/远程资源，复习/向导/预览统一出口）；M-17 仅在备份自带 `revlog.json` 时清理 revlog 分片；M-07 `zeroCopy:false` 强制独立原子卡；共享 lv-kit 罗盘 D4 同步。不改卡片 schema 与复习排期，详见 `CHANGELOG.md`。
- 发布/安装：发布与集市状态以 GitHub Release 为准；本分支尚未 tag/Release。LP5（罗盘低频工作台/块助手）按 ruling 记为 blocked，不随本版发布。
- 验证边界：自动化单测、类型/Svelte/版本/文档事实/治理检查与生产构建是发版门禁；本地测试不等同于真机、物理磁盘或真实 provider 的完整验收，真机与设备验收范围见 `docs/34-真机验收清单.md`。
