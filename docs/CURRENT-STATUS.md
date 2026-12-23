# 小驴闪卡当前状态

更新：2026-12-22（已发布 `v2026.12.28`、`v2026.12.29`、`v2026.12.29.1`、`v2026.12.30`、`v2026.12.31`、`v2026.12.32`；`v2026.12.33` 八仓统一发版已发布 GitHub Release（release id 490178043），CI 实测资产与 sidecar 已回写；`v2026.12.35` 单仓补发已发布 GitHub Release（release id 492133316），CI 实测资产与 sidecar 已回写；`v2026.12.36` 八仓统一发版已发布 GitHub Release（release id 493088275），CI 实测资产与 sidecar 已回写；本地候选已升版 `v2026.12.37` 并完成本地构建与门禁、待推送：未 push、未打 tag）。本文件是当前状态入口；旧STATUS/HANDOFF与路线文档保留历史，不作为当前测试或发布结论。
- Release 实际构建（2026-12-22，v2026.12.36 tag CI Linux，release id 493088275）：`package.zip` 2362495 B / SHA-256 `d45450fc5d86330d13381063fea502fc2a70f1cfe42612daddc2b51b0a01da08`；`package.zip.sha256` 已按 Release 实际资产回写，发行校验以 GitHub Release 实际资产为准（本地 Windows 快照 2355010 B / SHA-256 `b4a6ea1b70040279bddcab69b793af4cfb717975b59499255451dbe27fe19f82` 字节不同，内容等价）。
- Release 实际构建（2026-12-22，v2026.12.35 tag CI Linux，release id 492133316）：`package.zip` 2376477 B / SHA-256 `4bec5ad5504a4877d3af2bc438b5e8d393ab395808badd1336c27f3d28739bf2`；`package.zip.sha256` 已按 Release 实际资产回写，发行校验以 GitHub Release 实际资产为准（本地 Windows 快照 2369088 B / SHA-256 `04630069f06b3fd7d9281bfa75e4f117652e0d4855c263c865e263f29c2ea7bd` 字节不同，内容等价）。
- Release 实际构建（2026-12-21，v2026.12.33 tag CI Linux，release id 490178043）：`package.zip` 2374021 B / SHA-256 `86819fda201bc18f2e73cb1d44dc10581af841e90d72b46a0f9e34438b1329cf`；`package.zip.sha256` 已按 Release 实际资产回写，发行校验以 GitHub Release 实际资产为准（本地 Windows 快照 2366592 B / SHA-256 `fdbd996b2140229d6da9e0c648ce5ad985b7ba91aa55989046eefd418983f0d5` 字节不同，内容等价）。
- sidecar 格式统一（2026-12-21，topic#158）：`package.zip.sha256` 与 `vite.config.ts` 本地生成统一为 `<hex>  package.zip`（两空格 + 末尾换行），与 `.github/workflows/release.yml` 的 `sha256sum package.zip` 及 GitHub Release 附件逐字节一致；下列历史本地构建行中的 `<hex> *package.zip` 为旧脚本当时输出，不再作为现行格式。
- Release 实际构建（2026-12-20，v2026.12.32 tag CI Linux）：`package.zip` 2372307 B / SHA-256 `193045b4e6bbd405652dfc60b77e8bbcc8355298df44fc2c4931b55d716a8e0b`；`package.zip.sha256` 已按 Release 实际资产回写，发行校验以 GitHub Release 实际资产为准（本地 Windows 快照 2364880 B 字节不同，内容等价）。本文件是当前状态入口；旧STATUS/HANDOFF与路线文档保留历史，不作为当前测试或发布结论。
- Release 实际构建（2026-12-20，v2026.12.31 tag CI Linux）：`package.zip` 2346296 B / SHA-256 `2f1fabc05651b8d3050b36d2ed82e4bc5eace6704237ef809d84c026530d6c5a`；`package.zip.sha256` 已按 Release 实际资产回写，发行校验以 GitHub Release 实际资产为准（本地 Windows 快照 2339011 B 字节不同，内容等价）。
- Release 实际构建（2026-12-20，v2026.12.30 tag CI Linux）：`package.zip` 2343436 B / SHA-256 `eab619caf467f7323d0a54b9c3a0165b9479a34cc5091db7014f416f4c8dcb1c`；`package.zip.sha256` 已按 Release 实际资产回写，发行校验以 GitHub Release 实际资产为准（本地 Windows 快照 2336093 B 字节不同，内容等价）。
- Release 实际构建（2026-12-20，v2026.12.29.1 tag CI Linux）：`package.zip` 2337817 B / SHA-256 `a1f6510234ffa4a065fb026df3442838853027cc95efd27b7e652803a3da2af1`；`package.zip.sha256` 已按 Release 实际资产回写，发行校验以 GitHub Release 实际资产为准（本地 Windows 快照字节不同，内容等价）。
- Release 实际构建（2026-12-19，v2026.12.29 tag CI Linux）：`package.zip` 2334745 B / SHA-256 `d55c8ea96ebd4483f928acd0d46d32d71c46c9a2311fe31eea25c024a9837e88`；`package.zip.sha256` 已按 Release 实际资产回写，发行校验以 GitHub Release 实际资产为准（本地 Windows 快照字节不同，内容等价）。
- 本地构建（2026-12-20，Windows，v2026.12.30 发版准备）：`package.zip` 2336093 B / SHA-256 `11094156af235c4ffefb3da646bc9163ed569bcf6c13f45137629a6500b28f49`（`package.zip.sha256` 已回填本地真值，格式 `<hex> *package.zip`）；`dist/index.js` 942482 B（gzip 299523 B）、`dist/index.css` 139884 B、`dist/plugin.json` 2717 B；`check:bundle` PASS（299523 ≤ 301750）。最终发行资产以 `v2026.12.30` tag CI Release 为准并另行回写。
- 本地构建（2026-12-20，Windows，v2026.12.31 发版准备）：`package.zip` 2339011 B / SHA-256 `add580c61100bc38733473714bbcb554a8c383b60e8434edf8acfee18120df22`（`package.zip.sha256` 已回填本地真值，格式 `<hex> *package.zip`）；`dist/index.js` 943555 B（gzip 299749 B）、`dist/index.css` 139884 B、`dist/plugin.json` 2717 B（version 2026.12.31）；`check:bundle` PASS（299749 ≤ 301750）。最终发行资产以 `v2026.12.31` tag CI Release 为准并另行回写。
- 本地构建（2026-12-20，Windows，v2026.12.32 发版准备）：`package.zip` 2364880 B / SHA-256 `1f7429965cde9eaa0eb315ada29aa4a56601a1c55f7416fc315420cf2497ccd8`（`package.zip.sha256` 已回填本地真值，格式 `<hex> *package.zip`）；`dist/index.js` 989856 B（gzip 314173 B）、`dist/index.css` 139664 B、`dist/plugin.json` 2717 B（version 2026.12.32）；`check:bundle` PASS（314173 ≤ 314206）。最终发行资产以 `v2026.12.32` tag CI Release 为准并另行回写。
- 本地构建（2026-12-20，Windows，v2026.12.33 发版准备）：`package.zip` 2366592 B / SHA-256 `fdbd996b2140229d6da9e0c648ce5ad985b7ba91aa55989046eefd418983f0d5`（`package.zip.sha256` 已回填本地真值，格式 `<hex> *package.zip`）；`dist/index.js` 989856 B（gzip 314175 B）、`dist/index.css` 143800 B、`dist/plugin.json` 2717 B（version 2026.12.33）；`check:bundle` PASS（314175 ≤ 314206）。最终发行资产以 `v2026.12.33` tag CI Release 为准并另行回写。
- 本地构建（2026-12-21，Windows，v2026.12.34 发版准备）：`package.zip` 2368353 B / SHA-256 `0dd38e263421189abde2ef9f23b84b6958e1361157899fa801c489560a8ff5d9`（`package.zip.sha256` 已回填本地真值，格式 `<hex>  package.zip`）；`dist/index.js` 989856 B（gzip 314174 B）、`dist/index.css` 144127 B、`dist/plugin.json` 2717 B（version 2026.12.34）；`check:bundle` PASS（314174 ≤ 314206）。最终发行资产以 `v2026.12.34` tag CI Release 为准并另行回写。
- 本地构建（2026-12-22，Windows，v2026.12.35 补发准备）：`package.zip` 2369088 B / SHA-256 `04630069f06b3fd7d9281bfa75e4f117652e0d4855c263c865e263f29c2ea7bd`（`package.zip.sha256` 已回填本地真值，格式 `<hex>  package.zip`）；`dist/index.js` 989856 B（gzip 314174 B）、`dist/index.css` 144127 B、`dist/plugin.json` 2717 B（version 2026.12.35）；`check:bundle` PASS（314174 ≤ 314206）。最终发行资产以 `v2026.12.35` tag CI Release 为准并另行回写。
- 本地构建（2026-12-22，Windows，v2026.12.36 发版准备）：`package.zip` 2355010 B / SHA-256 `b4a6ea1b70040279bddcab69b793af4cfb717975b59499255451dbe27fe19f82`（`package.zip.sha256` 已回填本地真值，格式 `<hex>  package.zip`）；`dist/index.js` 986597 B（gzip 314195 B）、`dist/index.css` 144127 B、`dist/plugin.json` 2717 B（version 2026.12.36）；`check:bundle` PASS（314195 ≤ 314206）。最终发行资产以 `v2026.12.36` tag CI Release 为准并另行回写。
- 本地构建（2026-12-23，Windows，v2026.12.37 发版准备）：`package.zip` 2354701 B / SHA-256 `76397e544a6fa0a39237d0c76a1d39551b1be5f72ccebd084ad54249f586cb13`（`package.zip.sha256` 已回填本地真值，格式 `<hex>  package.zip`）；`dist/index.js` 985229 B（gzip 314060 B）、`dist/index.css` 144127 B、`dist/plugin.json` 2717 B（version 2026.12.37）；`check:bundle` PASS（314060 ≤ 314206，高于 310000 告警线按既有告警记录）。最终发行资产以 `v2026.12.37` tag CI Release 为准并另行回写。

> **发布状态口径（2026-12-22）**：已发布的是 `v2026.12.28`、`v2026.12.29`、`v2026.12.29.1`、`v2026.12.30`、`v2026.12.31`、`v2026.12.32` 与 `v2026.12.33`（八仓统一，GitHub Release，v2026.12.33 CI Release 已出实际资产，release id 490178043），以及 `v2026.12.35`（单仓补发，GitHub Release，release id 492133316）与 `v2026.12.36`（八仓统一，GitHub Release，release id 493088275）；`v2026.12.33`、`v2026.12.35` 与 `v2026.12.36` Release 实际资产与 `package.zip.sha256` 已回写本文件顶部，本地 Windows 快照与 Release 字节不同、以 Release 实际资产为准。当前本地 HEAD 已在 `v2026.12.36` 基础上纳入 12.37 变更并升版 `v2026.12.37` 进入八仓统一发版准备（本地构建与门禁完成，待推送；未 push、未打 tag）。下文历史 Release 条目保留为当时快照，本版状态与构建回填见文首与文末。

- 源码版本：v2026.12.37（八仓统一发版准备完成本地构建与门禁；`package.json`、`plugin.json`、`src/core/lvcards-package.ts` 的 `PLUGIN_VERSION` 与 README/CHANGELOG 一致）。文档基线同步到 `v2026.12.37`，历史版本号与审计数字保留为当时快照。
- v2026.12.37 本版范围：八仓统一发版（闪卡）——AI 安全 4 条（P2-4 所有显式/共享 API Key 必须通过已授权 source 白名单、P2-5 错误脱敏无模型原文、P2-6 等待浮层唯一 id/只清自身、P2-7 焦点陷阱与恢复）、WP-11 legacy 全清零（ai-hub 重建、compass-settings/dock 等价重建、compass 主包 B-02 对齐 + C-08 51 处修复、8 chunk legacyPatches 空）、B-01 capture 安全修复、focus-trap parentNode 判重与 release.yml 切 reusable 模板；不改卡片 schema、复习排期、用户 Markdown、预算 JSON 与根 artifact 基线。详见 `CHANGELOG.md`。
- v2026.12.36 本版范围：八仓统一发版（闪卡）——批次 0 共享底座安全热修（vault 跨年联合备份兼容与分片读错 fail-closed/quarantine、reconcile 空壳清理 ≤250 分批核验与删除前逐篇严格复验、AI 官方 ID 白名单/缓存源隔离/secret 写入 fail-closed/Tier2 allowedHosts 绑定/URL 与路径穿越校验、ai-hub 外链仅 http(s) 与公共池 expectedOrigin 绑定、罗盘确认/输入框 z-index fallback 1350 与 Enter 仅输入/确认提交）、通知修复（保留思源原生 snackbar 并静默归档、error/升级未读、第三方弹窗仅回执可见时收拢），以及闪卡块助手 7 个 handler 的 3.9 加密本/只读 fail-closed 守卫（`result?.ok === true` 严格判定与 `singleOnly` 第三参硬化）和 ghostreader 加密本禁 AI；不改卡片 schema、复习排期、用户 Markdown、预算 JSON 与根 artifact 基线。详见 `CHANGELOG.md`。
- v2026.12.35 本版范围：单仓补发（仅小驴闪卡）——改用思源集市认可的合法三段语义化版本号 `2026.12.35`，纳入发布前思源集市规则硬门禁，并包含发版 CI sidecar 契约测试兼容修复（以已提交 HEAD 侧车校验两空格+LF 与当前版本本地构建行/已回写 Release 行散列；工作区侧车仅校验格式）；不改产品行为、卡片 schema、复习排期、用户 Markdown、预算 JSON 与共享 kit。详见 `CHANGELOG.md`。
- v2026.12.34 本版范围：八仓统一 A·收口版（闪卡）——WP2 字号/触控/对比度收口（桌面 3 个字号 token 抬 12px、设置导航 chip 44px 热区、新增 `--lv-color-data-text` 9 处数据文本切换）、reduced-motion 根作用域统一、3 处通知裸中文 i18n 迁移与 sidecar 两空格格式统一；不改卡片 schema、复习排期、用户 Markdown、共享 kit 与预算 JSON。详见 `CHANGELOG.md`。
- v2026.12.33 本版范围：移动端空间与密度规范 v1 第一批（闪卡）——页头 97.8→52、Hero 224→202.5、统计 294→226.6、区块头 121→73、卡组卡 114→106，首屏露出首张卡组卡；44px 真实热区、桌面零回归、深色/320/130% 回归；不改卡片 schema、复习排期、用户 Markdown 与发布预算。详见 `CHANGELOG.md`。
- v2026.12.32 本版范围：KIT P1 批次与补充小批（KIT-09/10/11/04/05）；闪卡侧 LV-B-09 密钥绑定失败明文不落盘并告警、LV-B-27 版本脚本四段 CalVer 修复；不改卡片 schema、复习排期、用户 Markdown 与发布预算。详见 `CHANGELOG.md`。
- v2026.12.30 本版范围：八仓统一 CalVer；闪卡侧收口移动 390/粗指针 44px 触控与移动字号 ≥12px、复习/工作台/卡组管理首屏（topic#147/#149）；同步共享 lv-kit B「现代卡片」、返工版快记 44px 与 sheet 历史/最近 chip 44px/设置静音分类展示名。不改卡片 schema、复习排期、用户 Markdown 与发布预算。
- v2026.12.29.1 补丁范围：思源 3.9.0 迁移后卡片带 `hasUnresolvedConflict` 时，V2 列表/管理查询补 `includeConflicts:true` 与 `matchAll`，卡组张数用 `included-excluded` 兜底、总览用只读冲突感知查询兜底真实总卡数/到期数；新增 `tests/v43-siyuan39-conflict-cards.spec.ts`。其它 7 仓保持 `2026.12.29`。
- 本版范围：自定义 AI 模式缺 Key 或未填端点且思源内置 AI 可用时自动回退内置 AI（不改写已保存 custom 设置，topic#136）；同步共享 lv-kit K-01 通知套件零行为瘦身与 K-02 罗盘 `lv-kit-capture.js` 懒分包（备份/恢复族并入 `lv-kit-vault.js`）；不改卡片 schema 与复习排期。阶段 1 项按 cut line 顺延。详见 `CHANGELOG.md`。
- 发布/安装：v2026.12.28 已发布 GitHub Release（`package.zip` 2337126 B / SHA-256 `ba2e14dac6529892a1c0e58747d74b53feeaff9b1b8b06ba1b6080c7bb3eeb74`）；本机 live 同步由后续发布流程执行；发布与集市状态以 GitHub Release 为准。LP5（罗盘低频工作台/块助手）按 ruling 记为 blocked，不随本版发布。
- v2026.12.28 Release 实际构建（Linux CI，2026-12-18）：`dist/index.js` 937526 B（gzip 297870 B）、`dist/index.css` 139780 B、`package.zip` 2337126 B / SHA-256 `ba2e14dac6529892a1c0e58747d74b53feeaff9b1b8b06ba1b6080c7bb3eeb74`（`package.zip.sha256` 已按 Release 回填；本地 Windows 构建 2329986 B 与 Release 字节不同）。
- 验证边界：自动化单测、类型/Svelte/版本/文档事实检查与生产构建是发版门禁；本地测试不等同于真机、物理磁盘或真实 provider 的完整验收，真机与设备验收范围见 `docs/34-真机验收清单.md`。
- 历史：v2026.12.22 Release 实际构建（Linux CI，2026-12-17）：`dist/index.js` 940784 B（gzip 297472 B）、`dist/index.css` 139780 B、`package.zip` 2328943 B / SHA-256 `85ce47f179297f14f8dd4f028fe867240d682101d8757df0977dd4090f5bee1b`。A-C-02、A-C-06、A-E-02/04/05/06 未在 12.22 范围。

## 开放待办与历史归档（G0-3，2026-12-17）

- 当前开放待办只在本文件维护；历史 TODO/ROADMAP/backlog 池已移至 [docs/archive/README.md](archive/README.md)，原路径（除特殊说明外）保留短指针。
- 归档注记：已落地旧项：阶段 2「撤销复习恢复选择题计数」等已完成，不再重复排期；`docs/17-待办清单.md`、`docs/30-待办治理与执行顺序.md`、`docs/43-当前状态审计与开发交接.md` 受 `check-governance`/`check-docs-facts` 契约及 docs/31 索引约束保留原路径未移动；开放待办只在 docs/CURRENT-STATUS.md 维护。

## 下一版本本地候选（未发布，版本号仍 2026.12.28）

- tag `v2026.12.28` 之后的本地提交：Release sidecar 回写与 Linux zip preflight CI；Wave1 kit 同步（共享 K-03~K-06 与 sponsor-card 无损重压）；阶段 1 F-01/F-02/F-03/F-13（回执条与 `lvPrompt` 接动态层级、撤销屏蔽/取消隐藏/清答案改 `null`、会话快照补 quiz 计数、移动「我的卡组」按钮 ≥44px）；Q-01 对话框/确认框/抽屉/toast 层级令牌收敛并移除拖拽 ghost `9999`。
- 以上仅为本地提交与本地验证记录，不代表已发布或已同步 live；发版仍需门禁、构建与验收复核。

## 遗留编号速查（本仓相关）

- 已发布 `v2026.12.28`：`K-01` 通知套件零行为瘦身、`K-02` 罗盘拆 `lv-kit-capture.js` 懒分包（备份/恢复归 `lv-kit-vault.js`）；自定义 AI 模式缺 Key 或未填端点且内置 AI 可用时自动回退内置 AI（topic#136）。
- 本地候选（未发布）：`F-01` 回执条 `2147483000`/`lvPrompt` 3000 接动态层级（`lvSurfaceStack`/`siyuan.zIndex`）；`F-02` 撤销屏蔽/取消隐藏/清答案改 `null`；`F-03` 会话快照补 quiz 计数（中插重载/撤销恢复一致）；`F-13` 移动「我的卡组」按钮 ≥44px；`Q-01` 层级令牌统一。
- 后移/属其他仓：`F-07` 今日决策面板、`F-08` 负荷预测本仓后移项；`P-08`（人脉）、`X-04`（常用）、`E-06`（考试）为其他仓后移项；`A-C-02`、`A-C-06`、`A-E-02/04/05/06` 未在 12.22 范围；完整清单见根仓方案 §六《12.22 遗留与验证债（逐项验收清单）》。

## 12.22 NOT_TESTED 与已知验证边界

以下均为验证债，**不得写成 PASS**：
- 12.22 走查 NOT_TESTED：闪卡移动复习空态（无到期卡夹具）；桌面「导入冲突确认框动态态」动态子项。
- 真机/Android 模拟器：软键盘、返回键、旋转/安全区、`(hover:none)`、真实触摸惯性未验收（AVD `coolapk` 可用，Chrome 访问评审内核待试）。
- 真实服务与多端：真实 AI provider/额度、真实高德 Key（按既有裁定暂缓）、跨设备同步冲突、双物理设备验证未验收；真机与设备验收范围见 `docs/34-真机验收清单.md`；不得用自动化结果替代。
