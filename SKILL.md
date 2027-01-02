---
name: lv-cards
description: 小驴闪卡（siyuan-lv-cards）MCP Skill：lv_cards 读取今日复习统计/到期/牌组/卡片摘要/会话结果；受控写 create_card 默认关闭，需预览→确认令牌→回滚令牌。
---

# 小驴闪卡 · lv_cards MCP Skill

## 何时使用
- 用户询问今日/今日到期复习、牌组、卡片搜索、文档微复习待办或会话结果时，使用只读 actions。
- 仅当用户明确要求新建闪卡且已在设置开启 `mcpWritesEnabled` 时，按受控写流程调用 `create_card`。

## MCP 能力
- 内核插件入口：`kernel.js`（`src/kernel.ts`、`src/kernel/lv-cards-capability.ts`）
- Capability：`lv_cards`
- 工具名：`plugin__siyuan_lv_cards__lv_cards__<hash>`
- 统一信封：成功 `{"ok":true,"action":"...","data":{...}}`；失败 `{"ok":false,"action":"...","error":{"code":"...","message":"..."}}`

### 只读 actions（`[read]`）
| action | 用途 | 主要参数 |
|---|---|---|
| `stats` | 今日复习/新卡/遗忘统计、连续天数与到期总数 | 无 |
| `due_summary` | 今日到期摘要：待复习、新卡、旧卡、今日已复习与总卡数 | 无 |
| `list_decks` | 列出原生复习卡组（id/名称/卡片数/到期数） | 无 |
| `search_cards` | 按 query/tag/deck 搜索卡片摘要（分页只读） | `query`、`tag`、`deckId`/`deckName`、`page`、`pageSize` |
| `daily_task_markdown` | 生成今日复习待办 Markdown 复选框行 | `customPrefix` |
| `query_cards` | 按文档/标签/状态查询卡片最小摘要（对齐前端桥 queryCards） | `docId`、`tag`、`status`、`page`、`pageSize` |
| `session_result` | 按 `sessionId` 读取最近会话结果（复习张数与四档计数） | `sessionId` |

### 受控写 actions（`[write]`，默认关闭）
- `create_card`：先 `dryRun:true` 预览并获取 `confirmToken`，再 `dryRun:false + confirmToken` 确认执行；支持 `sourceBlockId` 或 `content` 二选一，模板 `auto/qa/cloze/choice/superblock/formula/sequence/attr-qa/dual` 或结构化题型 `single/multiple/judge/fill`；写前校验答案门禁/重复/近似重复，写前备份、写后回读，成功返回 `rollbackToken`。
- `rollback_create_card`：使用返回的 `rollbackToken` 回滚本次创建。
- 用户未开启 `settings.json#mcpWritesEnabled=true` 时一律拒绝，不得绕过。

### 示例
```json
{"action":"due_summary"}
{"action":"search_cards","query":"光合作用","deckName":"生物","page":1,"pageSize":20}
{"action":"create_card","sourceBlockId":"20260102030405-abcdefg","dryRun":true}
```

## 安全与数据边界
- 不执行任意 SQL、文件读写或脚本操作；不修改既有原文 Markdown 内容。
- 写路径必须显式开启、默认关闭、dryRun 预览、一次性 confirmToken、备份、读回与可回滚；`content` 路径需显式 `notebookId` 或设置的 `targetNotebookId`，冲突拒绝。
- 只读响应仅返回有界摘要与元数据，不返回内部对照答案/原始 IAL。

## 参考
- 内核定义：`src/kernel/lv-cards-capability.ts`
- 共享 MCP 封装：`src/libs/lv-kernel-mcp.ts`
- 桥接契约：`docs/BRIDGE.md`（若存在）
