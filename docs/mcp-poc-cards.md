# 小驴闪卡 MCP POC（`lv_cards` capability · 写安全 v2）

> 分支：`feat/mcp-poc-cards`（基于 12.43 最终 main `19244c8f`，未合入 main / 未推 tag / 未触碰真实库与 live）
> 运行环境：思源 3.9+ 内核 `kernel.js`（goja 沙箱，无 DOM / localStorage / Node）
> 定位：验证「官方内置 `/mcp` + 内核插件 `siyuan.agent.registerCapability`」的读写闭环；写能力默认关闭，仅作实验能力。

## 1. 工具与注册

- capability：`lv_cards`（capabilityId `plugin/backend/siyuan-lv-cards/lv_cards`）
- 实测工具名：`plugin__siyuan_lv_cards__lv_cards__66d776febb91`（`registerCapability` 自动追加 hash 后缀；`siyuan-lv-cards` 中的 `-` 被上游 `SanitizeName` 洗为 `_`）
- 一个 action 路由工具，`inputSchema.required=["action"]`、`additionalProperties:false`。
- `effects:{localRead:true,localWrite:true}`；`actionEffects` 按 action 区分：
  - 只读：`stats`、`due_summary`、`list_decks`、`search_cards`、`daily_task_markdown` → `{localRead:true}`
  - 写：`create_card`、`rollback_create_card` → `{localRead:true,localWrite:true}`
- 统一返回信封：
  - 成功：`{ok:true, action, data, dryRun?}`
  - 失败：`{ok:false, action, code, error, details?}`
- `kernel.js` 在仓库根 `dist/` 产出并打入 `package.zip` 根目录；**不在 `plugin.json` 的 `publish.resources` 中**；`plugin.json` 保留 `kernels` 声明（7 平台）。不暴露任意 SQL / 文件读写 / 脚本执行；只调用固定白名单内核 API。

## 2. `create_card` 输入字段

| 字段 | 类型 | 说明 |
|---|---|---|
| `action` | enum | `create_card` |
| `dryRun` | boolean | 默认 `true`：只校验/预览并返回一次性 `confirmToken`，不写入；`false` 且带 `confirmToken` 才执行写入 |
| `confirmToken` | string | 上一次 `dryRun:true` 返回的令牌 |
| `sourceBlockId` | string | 已有块路径；与 `content` 二选一 |
| `content` | string | 内容路径；`template=auto` 时为 Markdown，其它模板为题干/正面（dual 可直接放 `A ::: B`） |
| `back` | string | 模板答案/背面（qa/cloze/formula/superblock/sequence/attr-qa/dual） |
| `template` | enum | `auto`（默认）/ `qa` / `cloze` / `choice` / `superblock` / `formula` / `sequence` / `attr-qa` / `dual` |
| `notebookId` | string | content 路径目标笔记本；不传时必须已配置 `settings.json` 的 `targetNotebookId` |
| `examType` | enum | `single` / `multiple` / `judge` / `fill`；传入即按 `template=choice` 处理 |
| `options` | string[] | single/multiple 选项文本（2–10 个非空；自动剥离 `A.` / `B、` 前缀）；judge/fill 不允许非空选项 |
| `answerKeys` | string | single/multiple 答案字母（归一化为排序去重 A–J）；judge 兜底；fill 答案文本 |
| `judgeAnswer` | boolean \| string | judge 答案（`true/false/对/错/√/×/T/F/yes/no` → `对/错`） |
| `analysis` | string | 解析，写入 `custom-exam-analysis` |
| `attrSubtype` | enum | `attr-qa` 子型：`direct` / `recite`（默认）/ `dual` |
| `hint` | string | `attr-qa` recite 提示，写入 `custom-lv-hint` |
| `deckId` / `deckName` | string | 目标卡组；都不传时取第一个卡组（与 v1 一致） |

`create_card` 的 `dryRun` 预览 `plan` 包含：`sourceType`（`block` / `content`）、`template`、`notebookId/notebookName/notebookSource`、`deck`、`cardKind`（`single` / `dual`）、`cardCount`、`preview`、`blocks[]`（preview + 将写入的块属性）、结构化题的 `examType`/`normalized`、`validation.entryGate="passed"`、`validation.duplicateCheck`、`backupFile`、`writeRequired`，以及 `confirmToken` 与 `expiresAt`。

## 3. 前端同款校验（复用 / 抽取的纯 core 规则）

| 校验 | 前端来源（共享 / 抽取） | MCP `create_card` 行为 |
|---|---|---|
| 入组答案门禁 | `src/core/card-entry-gate.ts` `validateCardEntry`（`validateCardEntries` 同口径） | 所有写入前都过门禁：`auto`/模板草稿、`sourceBlockId`（读 `getBlockKramdown` + `getBlockAttrs` 真实属性，支持属性问答 / 结构化考试 / 序列卡 / 挖空 / 分隔符问答 / 超级块）；失败返回 `invalid_card` + `details.issue`；**不**启用 `allowLegacyFormat` 自由回忆放行 |
| 问答草稿 | `src/core/flashcard-quality.ts` `validateQaDraft` | `template=qa` 拦截空题/空答/保留 `==` 标记 |
| 单选/多选/判断/填空 + 选项 2–10 | **新抽取** `src/core/structured-exam-card.ts` `prepareStructuredExamCard`（前端外部桥 `legacy-exam-repair-host.ts` 改为 re-export 同一实现） | `template=choice` / `examType`：单选恰好 1 个正确键、重复键拒绝；多选排序去重且**至少 2 个不同正确键**；选项 2–10（A–J），越界拒绝；判断归一为 `对/错`；填空去空白保留文本（填空答案不强制 2–10 选项）；`custom-exam-type/answer/analysis` 由共享实现生成 |
| 模板序列化 | 与 `src/ui/quick-card.svelte` 快速制卡规则一致（纯逻辑版在 `src/core/card-template.ts`） | `qa`（标题进 `custom-riff-title`，正文=答案）、`cloze`（`____` → `==答案==`，已有 `==` 时保留并附提示）、`superblock`（`{{{col ...}}}`，拒绝注入 `{{{`/`}}}`）、`formula`（`==$...$==`，`$$...$$` 规范为 `$...$`）、`sequence`（`* item` + `custom-lv-card-type=sequence` + `custom-riff-title`）、`attr-qa`（direct/recite/dual 属性与正文规则同快速制卡） |
| 双向多卡 | `src/core/dual-cards.ts` `planDualCards*` + `verifyDualCardIsolation` | `template=dual` 支持 `A ::: B`、`A\n??\nB` 或 `content`+`back`；校验正反隔离（不串答案、正反面不同、行内内容），生成 2 块/2 卡，属性 `custom-lv-dual-card/direction/variant`；一次写入、一次广播、一次回滚 |
| 重复 / 近似重复 | `src/core/maintenance-queue.ts` 归一化与 `findApproximateDuplicateCandidates`（阈值 0.72 / containment）；**新抽取** `src/core/card-duplicate-check.ts` | 写前对活跃原生卡扫描：归一化全文相同 → `duplicate_card`；题面近似（含 `题干::答案` 先遮蔽答案再比题面）→ `near_duplicate`；`details.duplicates` 返回 cardID/blockID/similarity/method；扫描上限 500 张，超出时 `truncated:true` |
| 已有卡块 | 既有 `queryBlockCards` | 块已有活跃卡 → `already_has_card` |
| 目标笔记本 | `src/core/settings.ts` `targetNotebookId` + 设置页「目标笔记本」 | **严格 fail-closed**：必须指定 `notebookId` 或已配置 `targetNotebookId`；两者都有时必须一致（否则 `notebook_not_allowed`）；目标必须存在、未关闭、未加密；未配置且未传不猜测第一个笔记本（`notebook_required`） |
| 写开关 | `mcpWritesEnabled`（默认 false，设置页「小驴闪卡 → 数据 → 允许外部 MCP 写入（实验）」） | `create_card` 与 `rollback_create_card` 每次调用热读 `settings.json`；关闭时 `mcp_writes_disabled`，不写不广播 |

### 前端仍有差异 / 未搬到内核的部分

- **DOM / UI 专属能力不在 MCP**：快速制卡的图片上传压缩、智能拆单弹窗、符号工具条、选区取词、即时预览、双击/点击交互等留前端。
- **模板校验**：快速制卡弹窗的 `choice` 选项上限为 A–F（6 个）；MCP 按共享 `exam-answer` / 人工入口口径支持 A–J（2–10 个），因此「11 个选项」在弹窗不可输入，但 MCP 仍会以 `choice_options_too_many` 明确拒绝。
- **长卡拆分 / 学习性检查**：快速制卡会调用 `inspectCardLearnability` 提示拆分（`proposeCardSplits`），MCP 写入不自动拆成多张（多卡仅 `template=dual` 显式支持）；`auto` 对 `:::` 仍按分隔符问答单卡解析，双向多卡必须显式 `template=dual`。
- **问答模板正文形态**：`template=qa` 与前端快速制卡一致（答案进正文、问题进 `custom-riff-title`）；`auto` 则直接按 Markdown 入组（如 `题干:: 答案`）。两者不要混用参数。
- **重复检查为写前保护而非全库审计**：只扫描前 500 张活跃卡的摘要/属性文本（缺文本时最多补读 80 次块 Kramdown），不是维护中心的全库近似扫描；超限时在预览 `validation.duplicateCheck.truncated` 标记，后续若要支持大库需改为完整分页或显式确认。
- **样式/题干前选项规范化**：选题选项若已全部以 `A.`/`B.` 等出现在 `content` 中，`prepareStructuredExamCard` 会识别并避免重复追加；未做 HTML/富文本重排。

## 4. 写安全闭环

1. `dryRun` 默认 `true`：验证参数、答案门禁、重复检查、笔记本/卡组；对 `template=choice` 归一化答案；返回预览与 `confirmToken`（内存 pending，5 分钟 TTL，绑定**全部写参数**的 hash，一次性；不写任何数据、不广播）。
2. 未带 `confirmToken` 的 `dryRun:false` 返回 `confirm_required`；错误/过期/参数变更/重放分别返回 `confirm_token_invalid`、`confirm_token_expired`、`confirm_token_mismatch`。
3. 确认时再次完整校验写开关、门禁、重复、目标笔记本（防止 dryRun 与 confirm 之间状态变化）。
4. 写前严格落盘 `mcp-write-backups.json`（保留最近 50 条）并回读校验；记录 `beforeAttrs`、模板、notebook、deck 等。
5. content 路径：在严格目标笔记本下建文档 `/小驴闪卡/MCP卡片/<opId>` → 取首块（多卡时取前 2 块）→ 写块属性 → 再调用原生 `createQuickSources` + `setReviewSetMemberships`（属性先于建源，避免属性问答/题型卡入组被误判）；dual 将两个派生块写入同一文档并一次建源/入组。
6. 写后回读：逐卡 `getEntity`（识别 3.9 `generationStatus="deleted"` 墓碑）、结构化/模板属性 `getBlockAttrs` 比对、卡组 summary。
7. 成功后广播前端刷新（见下）；写入结果返回 `backupId`、`rollbackToken`、`readback`、`broadcast`。
8. `rollback_create_card`：按 `rollbackToken` 找回备份（内存或 journal）；删源/删卡并回读确认、恢复源块 custom attrs、content 路径 `removeDocByID` 删新建文档；幂等（重复调用 `alreadyRolledBack:true` 且不重复广播）；同样受 `mcpWritesEnabled` 开关限制。

## 5. 写后前端广播刷新

- 事件名：`siyuan-lv-cards.mcp-cards-changed`（共享契约 `src/core/mcp-card-sync.ts`）。
- 内核写/回滚成功后调用 `siyuan.rpc.broadcast(event, notice)`；`notice` 为：
  ```json
  {
    "schema": 1,
    "source": "mcp",
    "action": "create_card | rollback_create_card",
    "cardIDs": ["..."],
    "sourceIDs": ["..."],
    "deckID": "...",
    "blockIDs": ["..."],
    "docID": "...",
    "changedAt": 1798173435048
  }
  ```
  不包含 token、rollbackToken 或访问码。广播失败不影响已完成的写入（返回 `broadcast.sent=false`）。
- 前端在 `src/index.ts` onload 通过 `mcpCardSyncService.bind()` 调 `kernel.rpc.bind(EVENT, handler)`；收到合法 notice 后：
  1. `invalidateDueCache()`（到期/队列缓存失效）
  2. `refreshDueBadge()`（顶栏计数）
  3. `refreshV2SourceIndexSoon()`（V2 来源索引）
  4. `eventBus.emit(LV_EVENTS.storesChanged, storesChangedEvent())` → 总览 / 管理器 / 学习页 / 统计页刷新卡组/队列/计数。
- 测试：
  - `tests/mcp-card-sync.spec.ts`：notice 校验、bind/unbind 单次绑定、收到通知触发缓存/角标/索引/页面重载回调、非法 notice 忽略、依赖抛错隔离。
  - 隔离 E2E：用与前端相同的插件 RPC WebSocket 路径 `/ws/plugin/rpc?name=siyuan-lv-cards&appId=...` 连接，断言写/回滚后实时收到 `create_card`/`rollback_create_card` 通知（cardIDs/deckID/blockIDs/docID 正确），并断言不刷新页面直接调 `list_decks` 得到更新后的数量；dryRun/拒绝/幂等回滚均不产生多余广播。
- 限制：家机无浏览器/桌面自动化（computer_use 不可用），E2E 验证的是真实内核广播 + 同路径 RPC WebSocket 收包 + 读接口即时状态，未驱动真实浏览器 DOM 截图；前端处理函数用 vitest 单测与页面既有的 `onStoresChanged` 监听链路覆盖。正在进行的复习会话不会被强制打断（到期缓存已失效，下一次取队列/刷新时生效）。

## 6. 协议验证：2026-07-28 现代协议 + 2025-03-26 兼容

实测内核：本机只有思源 **3.9.0**（`D:\Programs\SiYuan\resources\kernel\SiYuan-Kernel.exe`），未找到 3.9.1 内核二进制；上游 3.9.1 `kernel/mcp/server.go` 含同一 `protocolVersion20260728` 分支与 `isModernRequest` 逻辑，建议公司机 3.9.1 再跑同一 E2E 脚本复核。

### 2026-07-28（MCP 新无状态协议 / SEP-2575）

- 请求头：`MCP-Protocol-Version: 2026-07-28`、`Mcp-Method: <method>`；`tools/call` 另带 `Mcp-Name: <tool name>`。
- `params._meta` 必须包含：
  - `io.modelcontextprotocol/protocolVersion: "2026-07-28"`
  - `io.modelcontextprotocol/clientCapabilities: {}`
- 无状态：不返回/不需要 `Mcp-Session-Id`。
- 握手方法为 **`server/discover`**（返回 `supportedVersions` 含 `"2026-07-28"`、`capabilities`、`_meta["io.modelcontextprotocol/serverInfo"]`、`resultType:"complete"`、`cacheScope:"private"`），**没有 legacy `initialize`**：带现代协议头调用 `initialize` 返回 HTTP 404 + JSON-RPC `-32601 method not found`（上游 go-sdk v1.8.0 实现；已写入 E2E 断言并在结果中记录）。
- 全流程已通过：`server/discover` → `tools/list` → `tools/call`（5 读 + create/rollback + 模板/结构化/dual + 各类拒绝）→ exposurePolicy deny/allow → readonly/401 → disable 后隐藏。

### 2025-03-26（兼容协议）

- `initialize` 200 协商 `2025-03-26` 并返回 `Mcp-Session-Id` → `notifications/initialized`（202）→ `tools/list`（出现插件工具）→ `tools/call`（`stats` / `list_decks` / `create_card` dryRun 预览）全部通过；请求头 `MCP-Protocol-Version: 2025-03-26` + `Mcp-Session-Id`。

## 7. 开启写开关 / exposurePolicy

1. 思源设置 → 小驴闪卡 → 数据 → 打开「允许外部 MCP 写入（实验）」并保存；或编辑 `data/storage/petal/siyuan-lv-cards/settings.json`：
   ```json
   { "version": 1, "mcpWritesEnabled": true, "targetNotebookId": "<目标笔记本 ID>" }
   ```
   内核每次写/回滚前热读，无需重启。content 路径请一并配置 `targetNotebookId`（或每次调用显式传 `notebookId` 且与配置一致）。
2. 建议按裁定配置 exposurePolicy（`conf.json` 的 `ai.mcp.exposurePolicy`）：
   ```json
   {
     "default": "deny",
     "overrides": { "plugin/backend/siyuan-lv-cards/lv_cards": "allow" }
   }
   ```
   注意 `default:"deny"` 会把原生工具也全部隐藏，需要原生工具时逐项加入 overrides；默认 `allow` 时插件启用即暴露给 `/mcp`，写安全依赖 handler 的写开关 + dryRun/confirm。
3. `sourceBlockId` 路径不创建新文档，不需要 notebookId；`sourceBlockId` 与模板/题型字段互斥（防歧义）。

## 8. 隔离真机 E2E 运行方式与证据

```bash
pnpm build                # 产出 dist/kernel.js 与 package.zip
SIYUAN_KERNEL=/path/to/SiYuan-Kernel E2E_OUT_DIR=/tmp/lv-e2e pnpm mcp:poc:e2e
```

Windows 默认内核路径为 `D:\Programs\SiYuan\resources\kernel\SiYuan-Kernel.exe`，可用 `SIYUAN_KERNEL` 覆盖；脚本会在系统临时目录创建独立 `workspace` / `home` / `tmp`，重定向 HOME/USERPROFILE/APPDATA 并使用随机空闲端口，不触碰真实工作区；阶段之间 `taskkill /T /F` 强杀内核并在结束时删除临时目录。输出 `mcp-e2e-cards-results.json`、`mcp-e2e-cards-kernel.log` 到 `E2E_OUT_DIR`（报告与日志不含 API token / 访问码 / 原始 confirmToken / rollbackToken；备份日志含 rollbackToken，仅留在临时工作区随清理删除）。

最近一次隔离 3.9.0 真机结果：**99/99 checks PASS**，包括：
- 现代协议 `server/discover`/`tools/list`/`tools/call`；legacy `initialize`/notifications/tools/list/tools/call；
- 精确工具名 `plugin__siyuan_lv_cards__lv_cards__66d776febb91`；v2 schema 字段齐全；
- 5 个只读 action 返回精确；写开关关闭拒绝且零写入/零广播；目标笔记本严格拒绝（`notebook_not_allowed` / `notebook_required`）；
- 源块无答案拒绝（`invalid_card`）、已有卡拒绝（`already_has_card`）、重复/近似重复拒绝（`duplicate_card`/`near_duplicate`）；
- 源块 dryRun→confirm→回读→广播→回滚→幂等回滚；结构化单选归一化（`答案：b`→`B`）、属性写入/回读、广播、回滚；`template=qa` 属性问答创建/回滚；`template=cloze`/`sequence` 预览；`template=dual` 2 卡/2 块创建、广播、回滚；
- 前端 RPC WebSocket 收到 create/rollback 通知；写后/回滚后直接读 `list_decks` 数量即时正确；
- exposurePolicy `default=deny` 隐藏（modern tools/list 0 个）、allowlist override 仅插件工具；隔离访问码下无 token（legacy+modern）与错 token 均 401；`--readonly true` 拦截 POST `/mcp`（HTTP 200 `code:-1`）且卡数不变；禁用插件重启后插件工具消失（31 个原生工具）；日志/备份/报告无 token/访问码字面量。

本地门禁（同轮）：`pnpm lint` PASS（ESLint 10，POC 改动文件）；`pnpm check` PASS（types + svelte-check 0/0 + versions 2026.12.43）；全量 `pnpm test` **516 passed | 1 skipped files / 4497 passed | 1 skipped tests**；`pnpm build` PASS（`dist/kernel.js` 67.54 kB / gzip 22.16 kB，确定性 `package.zip`，smoke-dist 通过）；`check:bundle` PASS（298,201 B ≤ 314,206 B）；`check-i18n` PASS（3300 keys）；`check-docs-facts` PASS。

## 9. 风险 / 未决

1. **上游 exposurePolicy 默认 allow**：插件启用即可能进外部 `/mcp`；部署层需配 `deny` + 白名单，安全兜底靠 handler 写默认关 + dryRun/confirm/备份/回读/回滚。
2. **无 MCP ReadOnlyHint**：外部客户端将插件工具视为可能写；描述用 `[read]/[write]` 与 actionEffects 区分，预算/审批由客户端处理。
3. **goja 正则兼容（本次真机发现并修复）**：思源 3.9.0 goja 对 `\p{L}`/`\p{N}`/`\p{P}` 等 Unicode 属性转义行为异常，导致共享 core 里 `hasMeaningfulPrompt` 把中文题面误判为空题、`exam-answer` 单选答案归一化失败、查重归一化不清标点。已把内核路径涉及的 `src/core/exam-answer.ts`、`src/core/flashcard-quality.ts`、`src/core/maintenance-queue.ts` 改为纯码点判断（前端与内核共享，原有测试保持通过）；后续把其它 core 模块引入 kernel 前需先排查 `\p{...}` 与 DOM 依赖。
4. **3.9.1 未在本机实测**：本机仅 3.9.0；上游 3.9.1 源码同现代协议实现，公司机可复跑脚本。
5. **重复检查截断**：扫描上限 500 张时 `truncated:true` 只是记录，不会阻止写入；大库若要保证全库无重复，需改完整分页或 truncated 时 fail-closed。
6. **前端 DOM 未真实驱动**：家机无浏览器自动化；广播监听/重载逻辑有单测 + RPC WebSocket 收包 E2E，真实 UI 的视觉刷新建议在公司机/真机走查一次（打开总览/管理器时写卡看自动刷新）。
7. **active review session**：写后缓存失效，但正在进行的复习界面不强制打断；若要求即时热更新队列需额外接 `onStoresChanged` 到复习页。
8. **POC 范围**：`create_card` 当前仅单卡与双向 2 卡；不做长卡自动拆分、图片/OCR、模板设计器、批量导入；`delete_card`/更新等其它写 action 未开放。
9. **lint 范围**：仓库原先没有 `pnpm lint`；本次新增 ESLint flat config 与 `pnpm lint` 脚本，当前只接入 POC 改动文件（`src/index.ts`、`src/bootstrap/legacy-exam-repair-host.ts` 等），未一次性清理历史文件。

## 10. 主要改动文件

- `src/kernel/lv-cards-capability.ts`：capability 实现与 v2 写安全闭环、严格笔记本、门禁/查重、广播。
- `src/kernel.ts`：注册/注销 `lv_cards`（保留 echo / 考试计划广播 RPC）。
- `src/core/mcp-card-sync.ts`：写后广播契约 + 前端监听服务。
- `src/core/structured-exam-card.ts`：从 `legacy-exam-repair-host.ts` 抽取的结构化题型校验/构造核心。
- `src/core/card-template.ts`：create_card 模板草稿与前端同款序列化/门禁。
- `src/core/card-duplicate-check.ts`：重复/近似重复候选检查。
- `src/core/exam-answer.ts` / `src/core/flashcard-quality.ts` / `src/core/maintenance-queue.ts`：goja 正则兼容修复（共享 core）。
- `src/core/settings.ts` / `src/ui/settings.svelte` / `public/i18n/{zh-CN,en}.json`：`mcpWritesEnabled` 设置项与文案（v1 已加）。
- `src/index.ts`：前端绑定/解绑写后刷新监听。
- `scripts/mcp-poc-cards-e2e.mjs`：隔离真机 E2E 脚本（现代 + legacy 协议、广播、全流程）。
- `tests/kernel-mcp-cards.spec.ts` / `tests/card-template.spec.ts` / `tests/mcp-card-sync.spec.ts` / `tests/kernel.spec.ts`：单测/fixture。
- `eslint.config.js` / `package.json`：`pnpm lint`、`mcp:poc:e2e` 脚本。
