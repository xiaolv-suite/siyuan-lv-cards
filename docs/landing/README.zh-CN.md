# 小驴闪卡 · Lv Cards — 让思源笔记真正记得住

> 独立中文落地页（配套 [English landing page](./README.en.md) 与 [独立 HTML 版](./index.zh-CN.html)）。截图与动图来自仓库既有真实界面素材，Anki 迁移演示图来自本仓库双语流程演示页并明确标注为流程示意。

![小驴闪卡实机界面预览](./assets/hero-preview.png)

**SiYuan 原生 FSRS · 本地优先 · 块级双向回源 · Anki / Obsidian 互通**

小驴闪卡把思源里的笔记变成可复习、可回源、可修复的长期记忆。调度交给内核原生 FSRS，卡片与上下文始终留在你的笔记库里。

[安装到思源](#三步开始今天就能记住第一张卡) · [看 Anki 迁移演示](./anki-migration.zh-CN.md) · [GitHub Releases](https://github.com/xiaolv-suite/siyuan-lv-cards/releases/latest) · [English](./README.en.md)

## 不是把笔记变成题库，而是让知识留下来

| 痛点 | 小驴闪卡的解法 |
| :--- | :--- |
| 记了就忘，脱离语境 | 每张卡绑定思源底层块（`block_id`），卡面常驻面包屑；按 `C` 滑出原笔记前后 2 块语境，不用切走复习页。 |
| 卡片越背越烂，积压如山 | 入组前可学性把关与一键拆卡；4 级阶梯提示（`h`）、遗忘卡同场循环、水蛭卡达阈值熔断并引导重构。 |
| 原笔记一改，卡片断链腐烂 | 来源指纹监测原块变更，维护页并排呈现「基线原文 vs 当前修改」，支持同步修复、历史版本快照与回滚。 |

## 从一条笔记，到一次长期记忆

1. **捕获与制卡**：划词打 `==` 挖空、块菜单问答制卡、多块合并超级块；AI 候选审核后入组，本地规则先做质量把关。
2. **主动回忆**：空格翻面，1–4 档自评；支持挖空、打字默写、单选多选、图片遮挡与 Excalidraw 画板卡。
3. **长期调度**：正式调度由思源内核原生 FSRS 负责；评分下方直接看到下次间隔，未来 14 天负荷预测辅助规划。
4. **维护与互通**：源块变更 diff、坏卡熔断、版本快照回滚；Anki `.apkg`、Obsidian SR、`.lvcards` 分享包开放互通。

## 真机界面，直接看

![既有实机动图（17 帧 animated WebP）](./assets/demo-live.webp)

*既有实机动图（17 帧 animated WebP，960×540）：今日总览与复习卡片实机界面。*

| 真实思源走查截图（2026-10-31 留档） | 真实思源走查截图（2026-10-31 留档） |
| :---: | :---: |
| ![今日总览](./assets/today-real.png) | ![复习工作台](./assets/review-real.png) |
| 今日总览、连续天数、学习目标环与今日待学 | 复习工作台、4 级提示与评分后的下次间隔 |

## Anki 迁移场景演示

在桌面版思源本地解析 `.apkg` / `.colpkg`，不需要 Anki 在线；导入后的卡片进入思源块体系，由内核原生 FSRS 继续排期。

![Anki 迁移流程示意截图](./assets/anki-migration-zh.png)

*Anki 迁移流程示意截图（来自 [中文流程演示页](./anki-migration.zh-CN.html)；不是实机成功导入录屏）。*

1. **选择 .apkg / .colpkg**：打开「设置 → 卡片导入与 AnkiConnect」，或在命令面板搜索「导入与迁移」/ Anki 直达。
2. **桌面本地解析**：桌面宿主用 `node:sqlite` 与 `zlib` 读取 collection、notes 与 cards；优先读取 `collection.anki21` 真库，不支持的 zstd / anki21b 明确失败、不落占位卡。
3. **幂等入组到思源**：自动创建「Anki 导入」笔记本与对应卡组、笔记块，按 Anki guid 台账记录；重复导入已导入卡自动跳过。
4. **继续原生 FSRS 复习**：卡片直接进入闪卡中心，可回源原笔记块；复习时按 `C` 拉开上下文抽屉。

> **迁移边界（如实说明）**：媒体暂不迁移——图片 / 音频以占位文本保留，不写入思源资源；本地导入需桌面宿主支持 SQLite 与 zlib。本仓库既有动图为真实界面动图；本次未录制真实 Anki 导入 GIF（隔离浏览器环境无桌面 SQLite 宿主），Anki 场景以双语文档、[流程演示页](./anki-migration.zh-CN.html)、流程示意截图呈现。

## 能力清单

- **块级双向回源**：卡面面包屑 + 上下文抽屉，复习卡壳时回到原笔记前后语境。
- **可学性入组门禁**：过长、剧透、指代不明的卡片在入组前拦截，并支持一键拆成原子卡。
- **原生 FSRS 调度**：正式排期由思源内核原生 FSRS 托管，3.8.x 与 3.9 Flashcard V2 双轨兼容。
- **疑难卡治理**：水蛭卡熔断、7 类失误根因标签、4 级提示支架、同场重学与复习预算。
- **开放互通**：Anki `.apkg` / `.colpkg` 本地导入与 `.apkg` 导出、Obsidian SR 双向、`.lvcards` 分享包。
- **本地优先与隐私**：无遥测、无埋点；卡片本体留在思源 riff 库，AI 仅在确认后外发所选材料。

## 三步开始，今天就能记住第一张卡

支持思源 3.8.4+（桌面 / 移动），推荐通过官方集市安装；也支持离线安装包。

1. 打开思源笔记：**设置 → 集市 → 插件**；
2. 搜索 `小驴闪卡` 或 `siyuan-lv-cards`；
3. 点击安装并启用插件。

或从 [GitHub Releases](https://github.com/xiaolv-suite/siyuan-lv-cards/releases/latest) 下载 `package.zip`，在 **设置 → 集市 → 下载 → 导入安装包** 中选择安装。

## 数据留在你的笔记库里

- 卡片本体保存在思源笔记内核（riff 库），插件只读写内核接口，不复制、不锁定。
- 设置、复习日志、Anki 台账等存储在思源工作空间的 `data/storage/petal/siyuan-lv-cards/`，随你自己的同步渠道走。
- 无遥测、无埋点；AI 制卡只在你确认后把所选材料发送到你配置的服务商，核心复习与导出可完全离线使用。

---

相关链接：[README 中文](../../README.md) · [README English](../../README.en.md) · [更新日志](../../CHANGELOG.md) · [官方文档](https://docs.68298100.xyz/33-闪卡/33.1-闪卡-介绍篇) · [Anki 迁移流程演示页](./anki-migration.zh-CN.html) · [English landing page](./README.en.md)
