# 小驴闪卡生态契约 v1（公开只读桥 · T-P2-01 / T-NC-01）

本契约定义小驴闪卡对外暴露的最小跨插件通道。目标是让考试、拾遗、管家、打卡在不耦合闪卡内部实现的前提下只读消费闪卡数据；契约**只加不改**，破坏性变更必须提升 `protocol` 并在过渡期保留旧字段/旧能力。

## 1. 前端窗口桥

- 协议版本：`CARDS_BRIDGE_PROTOCOL = 1`
- 协议名：`xiaolv-cards`
- 挂载别名：`window.xiaolvCards`、`window.lvCards`、`window.LvCards`、`window.siyuanCards`（首个实例独占）
- 结果信封：

```ts
type ActionResult<T> =
  | { ok: true; protocol: 1; data: T }
  | { ok: false; protocol: 1; code: string; message: string; error: { code: string; message: string }; details?: unknown };
```

### 1.1 只读能力

| 能力 | 签名 | 说明 |
|---|---|---|
| `whenReady` | `() => Promise<boolean>` | 桥已挂载即可用 |
| `hasCapability` | `(name) => boolean` | 调用方必须先探测再调用；缺少能力走旧路径 |
| `getOverview` | `() => unknown` | 桥元数据（协议/能力清单） |
| `getStats` | `() => Promise<ActionResult<FlashcardStats>>` | 今日复习/新卡/遗忘、连续天数、到期数 |
| `getDueSummary` | `() => Promise<ActionResult<FlashcardDueSummary>>` | 到期概览（旧/新/今日已复习） |
| `queryCards` | `(options?) => Promise<ActionResult<BridgeCardsQueryResult>>` | 按文档、标签、状态查卡（分页，最小字段） |
| `getSessionResult` | `(sessionID) => Promise<ActionResult<BridgeSessionResult>>` | 会话 ID → 复习张数与各评分档计数 |
| `subscribe` | `(event, listener) => () => void` | 订阅 `cards-changed` / `session-ended`，返回取消函数 |
| `daily-task-export` | `generateDailyTaskMarkdown(options?)` | 生成今日复习待办 Markdown 行 |
| `today-summary` | `getTodaySummaryText(options?)` | 今日复习摘要文案 |

### 1.2 导航与写入能力（行为不变，不是只读）

- 导航：`openHub(tab?)`、`openReview(options?)` 及若干块级入口（`openCardQuestionDialog` 等）。
- 写入：`receiveExtract(envelope)`、`createCard(options)`（原子卡）；写入路径使用各自的结果校验与 `write-unknown` 语义，不因本契约变化。
- 外部调用方不得把写入能力当作只读能力使用；只读调用前后闪卡存储文件哈希不得改变。

### 1.3 `queryCards`

入参（全部可选）：

```ts
{
  docID?: string;      // 来源文档 rootID
  tagID?: string;      // 原生标签 ID
  status?: "new" | "learning" | "review" | "relearning" | "suspended";
  page?: number;       // 1-based，默认 1
  pageSize?: number;   // 1–100，默认 20
}
```

返回只包含最小卡片摘要，不返回正文答案、标签全集或内部实体：

```ts
{
  items: Array<{
    id: string;        // 原生 cardID
    front: string;     // 正面纯文本摘要（最多 120 字）
    state: "new" | "learning" | "review" | "relearning" | "suspended";
    due: number | null;
  }>;
  total: number;
  page: number;
  pageSize: number;
  hasMore: boolean;
}
```

- 数据来自思源 3.9 原生 `/api/flashcard/queryCards`；只读、不创建会话、不修改调度。
- 非法参数返回 `invalid-argument`；非 V2 Active / 不可用环境返回空列表且 `hasMore: false`（不抛未捕获错误）。

### 1.4 `getSessionResult`

入参：`sessionID: string`（非空）。返回：

```ts
{
  sessionID: string;
  reviewed: number;   // 本场已复习总张数
  again: number;      // rating=1
  hard: number;       // rating=2
  good: number;       // rating=3
  easy: number;       // rating=4
  durationMs: number;
}
```

- 空 `sessionID` 返回 `invalid-argument`；未知会话返回 `session-not-found`。
- 会话结果按 `sessionID` 记录开始、评分与结束；容量有界、仅内存，不持久化、不参与排期。

### 1.5 `subscribe` 与窗口事件总线

`subscribe(event, listener)` 监听 `window` 上的 `lv-cards:*` 自定义事件，回调参数为 `event.detail`：

- `cards-changed` → `lv-cards:cards-changed`
  `{ plugin: "lv-cards", v: 1, ts: number, reason?: string, source?: "plugin" | "native", cardIDs?: string[], deckID?: string }`
  触发：评分、撤销、卡片创建、存储重载/同步/MCP 写后刷新。
- `session-ended` → `lv-cards:session-ended`
  `{ plugin: "lv-cards", v: 1, ts: number, sessionID, reviewed, again, hard, good, easy, durationMs, source?: "plugin" | "native" }`
  触发：一场会话结束（主复习页/文档温故/原生复习页统一出口；T-NC-02 接入原生 7 事件后一致）。

`subscribe` 对未知事件名或非函数监听返回空取消函数；取消函数幂等。另保留既有 `lv-cards:reviewed`（单次有效评分带幂等键）供考试等既有消费方使用。

### 1.6 固定错误码

- `not-supported`：当前宿主未实现该能力/方法
- `invalid-argument`：参数缺失或非法
- `session-not-found`：会话结果不存在
- `query-cards-failed` / `session-result-failed`：读取失败（消息已脱敏）
- 既有错误码保留：`stats-error`、`due-error`、`open-hub-failed`、`open-review-failed`、`extract-failed`、`invalid-structured-card`、`create-card-failed`、`write-unknown`、`daily-task-failed`、`summary-failed`

## 2. 降级要求（硬要求）

调用方必须先 `bridge?.hasCapability?.("queryCards")` / `("getSessionResult")` / `("subscribe")` 再调用；旧版闪卡桥没有这些能力时应无报错走自己的旧路径。事件订阅失败只能静默降级，绝不能阻断调用方主流程。

## 3. 内核能力 `lv_cards` 对齐

> 实现状态：前端桥 `queryCards` / `getSessionResult` / `subscribe` 与内核 `query_cards` / `session_result` 均已落地；内核 `session_result` 读取前端在会话结束/评分时写入的 `session-results.json` 最近 64 场缓存。

内核插件 `lv_cards` 使用同一张能力表与信封语义，只读 actions 为：`stats`、`due_summary`、`list_decks`、`search_cards`、`daily_task_markdown`、`query_cards`、`session_result`；写入 actions 仍为 `create_card`、`rollback_create_card`（默认关闭，需显式开启 `mcpWritesEnabled`）。

- `query_cards`：入参 `docId` / `tag` / `status` / `page` / `pageSize`，返回 `{ items: [{ id, front, state, due }], total, page, pageSize, hasMore }`，与前端桥 `queryCards` 同口径。
- `session_result`：入参 `sessionId`，返回与前端桥 `getSessionResult` 同形的 `{ sessionID, reviewed, again, hard, good, easy, durationMs }`；未知会话返回明确错误。
- 内核只读 actions 仅访问固定白名单端点与插件存储，不执行 SQL/文件/脚本，不修改排期；效果标注复用 `lv-kernel-mcp` 的 `localRead`。
