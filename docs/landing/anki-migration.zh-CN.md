# Anki 迁移场景演示 · 小驴闪卡

> 中文 Anki 迁移场景文档（配套 [English version](./anki-migration.en.md)、[中文落地页](./README.zh-CN.md) 与 [可交互动画流程演示页](./anki-migration.zh-CN.html)）。
>
> 说明：本文档是功能与流程说明，不是“本机已完成真实 Anki 导入”的验收证据；真实导入依赖桌面思源宿主与可用的 `.apkg` / `.colpkg` 文件。

![Anki 迁移四步流程示意截图](./assets/anki-migration-zh.png)

*流程示意截图来自本仓库的 [中文流程演示页](./anki-migration.zh-CN.html)（CSS 分步高亮），使用了示例文件名，不是实机成功导入录屏。*

## 适用场景

- 已经在 Anki 里积累了一批卡组，希望搬到思源笔记里继续复习，同时保留笔记与卡片的双向回源。
- 不想把卡片交给额外云端：在桌面思源本地解析 `.apkg` / `.colpkg`，无需 Anki 客户端在线。
- 希望迁移后继续使用思源内核原生 FSRS，而不是另建一套排期数据。

## 四步流程

| 步骤 | 操作 | 实际行为 |
| :--- | :--- | :--- |
| **01 选择文件** | 打开 **设置 → 卡片导入与 AnkiConnect**，点击「Import Anki deck (.apkg)」；也可在命令面板搜索「导入与迁移」/ Anki 直达。 | 选择本地 `.apkg` 或 `.colpkg` 文件。 |
| **02 桌面本地解析** | 在桌面版思源（支持 `node:sqlite` 与 `zlib` 的宿主）执行。 | 在本机读取 collection、notes、cards 与 revlog 计数；优先读取 `collection.anki21` 真库；`anki-zstd` 懒分包处理 zstd / anki21b 兼容场景，不支持的压缩方法明确报错并保持 fail-closed，不写入占位卡。 |
| **03 幂等入组** | 解析完成后按卡组与模板映射入组。 | 自动创建「Anki 导入」笔记本与对应卡组、笔记块；按 Anki `guid` 台账记录，重复导入同一 `.apkg` 时已导入卡片自动跳过。 |
| **04 继续复习** | 进入闪卡中心或卡库查看新导入的卡片。 | 卡片作为思源原生块参与复习，由内核原生 FSRS 排期；复习中可回源原笔记块，按 `C` 滑出前后语境。 |

## 迁移边界（先说清楚）

- **媒体暂不迁移**：图片 / 音频以占位文本保留，不写入思源资源。
- **宿主要求**：本地导入需要桌面端宿主的 `node:sqlite` 与 `zlib`；浏览器或隔离网页环境会如实显示不支持，而不是伪造成功。
- **不支持的压缩格式**：zstd / `anki21b` 等不支持的条目按 fail-closed 明确失败（或按当前版本的实际支持状态处理），不生成损坏卡片。
- **非 Anki 完全替代**：AnkiConnect 测试连接是可选的独立能力，核心本地导入不要求 Anki 客户端在线；Anki 与 Obsidian 为其各自权利人的商标，本插件无隶属关系。

## 生产设置组件实拍（能力证据与边界）

![生产 SettingsPanel 的 imports 任务面真实组件截图（英文界面，浏览器夹具环境）](./assets/settings-import-en.jpg)

*生产 `SettingsPanel` 的 `imports` 任务面在浏览器夹具环境中的真实组件截图（2026-10-18 留档）：可见「Import Anki deck (.apkg)」入口与本地解析能力降级提示。该截图只证明生产设置组件的入口与降级口径，不代表真实桌面导入成功，也不能替代桌面宿主验收。*

## 动图与录屏说明

- 本仓库落地页使用了既有真实界面动图 [demo-live.webp](./assets/demo-live.webp)（17 帧 animated WebP，960×540，展示今日总览与复习）。
- 本次未录制真实 Anki 导入 GIF：隔离网页/浏览器环境不提供桌面 SQLite 宿主，无法在该环境真实执行本地 `.apkg` 解析；按诚实口径不伪造成功导入录屏。
- 作为替代，本 PR 交付了**双语文档 + 可动画流程演示页（[中文](./anki-migration.zh-CN.html) / [English](./anki-migration.en.html)）+ 流程示意截图（[中文](./assets/anki-migration-zh.png) / [English](./assets/anki-migration-en.png)）+ 生产设置组件实拍**。

## 相关链接

- [中文落地页](./README.zh-CN.md) · [English landing page](./README.en.md)
- [中文流程演示页](./anki-migration.zh-CN.html) · [English workflow demo](./anki-migration.en.html)
- [小驴闪卡 README](../../README.md) · [Changelog](../../CHANGELOG.md) · [GitHub Releases](https://github.com/xiaolv-suite/siyuan-lv-cards/releases/latest)
