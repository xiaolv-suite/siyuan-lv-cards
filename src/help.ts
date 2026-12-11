/**
 * 内置帮助文档（M·485 / WO-04 扩充）：`帮助` 命令在用户笔记本创建/复用「小驴闪卡/使用帮助」文档并打开。
 * 双语按内核语言选择；内容与 docs/ 上手指南同源，按「卡型图鉴 → 交互模式 → 制卡链路 → 标记符 →
 * 加密本限制 → V2 双轨 → 快捷键 → 统计口径」组织，可当说明书直接读。
 */

const HELP_ZH = `# 小驴闪卡 · 使用帮助

> 本文档由插件生成，可搜索、可编辑；更新插件后可在命令面板重新打开最新版。

## 一、12 大类卡型图鉴

| 卡型 | 适用场景 | 防坑注意 | 最小示例 |
|---|---|---|---|
| 经典问答（单 / 双向） | 概念、定义、事实的单点回忆 | 题干与答案必须在同一块；答案一律用 \`==挖空==\` 包住，别让问题态露出裸答案 | \`FSRS 的 R 指什么？\` + \`==可提取性==\` |
| 挖空卡 | 句子、段落里的关键点 | 至少保留题面语境；整块只有挖空会被门禁拒绝 | \`HTTP ==404== 表示资源不存在。\` |
| 分组挖空 | 多段落、多步骤，按组逐组考核 | 每组至少一处挖空；组与组用超级块分段，别把答案写进题面 | \`{{{row\` 第 1 组 ==三次握手== / 第 2 组 ==四次挥手== \`}}}\` |
| 免侵入属性问答（direct / recite / dual） | 不想涂黄正文，答案放块属性 | direct 正文必须是题干、答案写 custom-lv-answer；recite / dual 必须有 custom-riff-title；空属性会被判无答案 | \`{: custom-lv-attr-subtype="direct" custom-lv-answer="…"}\` |
| 选择题（单选 / 多选） | 辨析、排除法训练 | 必须同时写 custom-exam-type 与 custom-exam-answer，否则退化成普通问答；选项与题干同块 | \`A. … B. …\` + \`{: custom-exam-type="single" custom-exam-answer="B"}\` |
| 判断题 | 真伪判断、常见误区 | 答案用「对 / 错」，类型写 custom-exam-type="judge" | \`FSRS 参数可按个人数据优化。\` + \`custom-exam-answer="对"\` |
| 填空题 | 术语、数字、拼写 | 题干留 \`____\`，标准答案写 custom-exam-answer；不要既挖空又填空 | \`本地数据库是 ____。\` + \`custom-exam-answer="SQLite"\` |
| 超级块问答 | 一段材料拆成多个问答 | 第 1 个子块是题干，第 2 个子块起都是答案；\`{{{row\` 竖排、\`{{{col\` 横排 | \`{{{row\` 题干 / 空行 / 答案 \`}}}\` |
| 分隔符问答（\`::\` / \`:::\`） | 存量笔记零改造迁移 | \`::\` 是概念卡，\`:::\` 是描述卡（按正向制卡）；C++ \`std::\` 不会被误判 | \`TCP :: 传输控制协议\` |
| 阶梯列表卡 | 有序步骤、并列要点逐条回忆 | 入组块必须是列表块本身；题干放 custom-riff-title，正文每行 1 条 | \`* 建立连接\` / \`* 发送请求\` / \`* 关闭连接\`（共一个列表块） |
| 代码 / 公式 / 表格 | 代码输出、推导、结构化事实 | 代码用行内反引号、公式用 \`$…$\`、表格保持单一表格块，都与题干同块 | \`console.log(typeof null)\` + \`=="object"==\` |
| 图片遮挡卡 | 图解、解剖图、地图、架构图 | 必须在图片 / SVG 块上画框并保存 custom-lv-occlusion；纯文字块不能当遮挡卡 | 图片 + 2 个带 label 的遮挡框（group 1 / 2） |

> 另有两类存量兼容卡：**备注问答**（memo / custom-memo 作答案）与**自由回忆卡**（整块正文作答案，仅在允许存量格式的入口放行）。示例工作区共生成 24 张卡，覆盖上表全部卡型。

## 二、9 种交互模式

| 模式 | 怎么用 | 适合 |
|---|---|---|
| 翻面 | 空格 / Enter 显示答案，再按 1-4 评分 | 所有问答、公式、代码卡 |
| 评分 | 1-4 = 遗忘 / 困难 / 良好 / 简单；三档模式为 1-3 | 把主观回忆强度交给内核 FSRS |
| 挖空逐空 | 点击挖空逐个揭晓，或按揭晓键逐空推进 | 多空句子、分段挖空 |
| 阶梯逐条 | 按空格逐条展开，可给单条打「掌握 / 遗漏」 | 步骤、清单、有序要点 |
| 选择题选项 | 直接点选项作答，答错展示解析 | 单选、多选、判断题 |
| 遮挡框 | 点击遮挡框逐个揭晓，可打字自检后核对 label | 图片、SVG、图表 |
| 自由回忆 | 先整段复述，再翻面自评 | 长段落、主观题、文档温故 |
| 双向 | R 键翻转正反，或直接建正反两张卡 | 术语 ↔ 释义、外语 ↔ 母语 |
| 文档温故 | 按整篇文档独立排期温故，不占卡片队列 | 长文通读、章节复盘 |

## 三、8 条制卡流

### 1. 快速制卡（7 模板）
- **怎么做**：命令面板「快速制卡」→ 选问答 / 属性问答 / 挖空 / 阶梯 / 超级块 / 选择题 / 公式 → 填题干答案 → 选卡组。
- **注意什么**：问答与属性问答可勾选「双向」生成正反两张；快速制卡会先过可学性检查，一题多问会被提醒拆分。

### 2. Alt+Q 属性问答（3 子型）
- **怎么做**：光标停在块内按 Alt+Q（或命令面板「设为免侵入属性问答卡」）→ 选 direct / recite / dual → 填题干与答案 → 保存。
- **注意什么**：答案只进块属性，正文保持纯净；direct 的正文就是题干，别在正文里重复答案；recite / dual 的题干必须写进 custom-riff-title，否则读不到题面。

### 3. 超级块与多块合并
- **怎么做**：把多个块框选合并成超级块（或直接写 \`{{{row … }}}\`），第 1 子块放题干，其余子块放答案 → 块菜单「添加到卡组」。
- **注意什么**：超级块必须保持结构闭合；合并后别再手工拆块，否则卡片和答案分家；答案子块里的 ==挖空== 会被当作挖空卡处理。

### 4. 挖空制卡
- **怎么做**：编辑器选中要隐藏的文字 → 块菜单「挖空并制卡」；或先 \`Ctrl+H\` 高亮，再整块加入卡组。
- **注意什么**：一个挖空必须成对写作 \`==内容==\`；不要挖整段（没有题面语境）；代码里的 \`===\` 严格相等不会被误判。

### 5. 图片遮挡
- **怎么做**：在图片 / SVG 块上打开「制作遮挡卡」→ 在图上拉框、填 label、必要时分组 → 保存并入组。
- **注意什么**：至少 1 个合法框；「全遮猜一」按组逐组考核；框要贴在实际绘制区域上，长图裁切时用 visibleRegion 限定可见区。

### 6. 标记符扫描
- **怎么做**：在笔记里按第四节语法写标记 → 命令面板「扫描本文档标记符制卡」→ 预览勾选 → 确认制卡。
- **注意什么**：\`::\` / \`:::\` 只在单行内生效；多行问答必须单独一行写 \`?\` 或 \`??\`；\`#flashcards/卡组\` 只是提示，实际卡组仍由弹窗决定。

### 7. 收件箱
- **怎么做**：块菜单「收集到收件箱」→ 闪卡中心 → 收件箱筛选、批量补题、批量入组。
- **注意什么**：收件箱只是暂存区，不入组不参与复习；批量入组前先处理缺答案 / 无效标记的项。

### 8. AI 批量
- **怎么做**：设置里配置 AI → 闪卡中心 → AI 向导 → 选当前文档 / 笔记本 / 选区 / 粘贴 → 预览接受或编辑后入组。
- **注意什么**：只在你配置的服务上调用；加密笔记本不参与外发；AI 草稿必须过结构门禁，冲突答案由你裁决而不是自动合并。

## 四、标记符语法小表

| 写法 | 含义 | 注意 |
|---|---|---|
| \`概念 :: 释义\` | 概念卡（正向单卡） | 同一行只写一组；\`std::vector\` 这类命名空间不会被误判 |
| \`描述 ::: 详情\` | 描述卡（按正向制卡） | 双向信息不会自动建反向卡，需要就再写一条 |
| 问题行… + 单独一行 \`?\` + 答案行… | 多行单向问答 | 分隔符必须独占一行；最后一行只有 \`?\` 时不算问号结尾 |
| 问题行… + 单独一行 \`??\` + 答案行… | 多行双向问答 | 仍按正向建卡（内核一块一卡），反向请再建一张 |
| 段落以半角 \`?\` 或全角 \`？\` 结尾 | 整块卡（问题态 = 整块正文） | 两种问号都识别；答案交给翻面 / 自由回忆语义 |
| \`==关键词==\` | 挖空卡 | 必须成对；空挖空会被判无效标记 |
| \`#flashcards/子卡组\` | Obsidian 卡组提示 | 只作提示，不直接建卡组；卡组仍在弹窗里选 |

## 五、加密笔记本限制

- 加密笔记本**不支持**闪卡制卡、入组、文档温故与复习：相关入口会前置拦截并提示，而不是半途失败留下半成品。
- 原因：加密本在未解锁或跨接口读写时会让内核返回不完整数据甚至报错，闪卡写入无法保证原子性。
- 需要给加密本里的内容做卡时，请先把内容复制到普通笔记本，再制卡；AI 外发同样不会包含加密本内容。

## 六、3.9 V2 双轨与写入保护

| V2 状态 | 插件行为 | 你该做什么 |
|---|---|---|
| Active | 原生 reviewSet / 原生卡为唯一事实源，插件只读汇总（到期、统计、卡组列表）；制卡走原生 createQuickSources 并写入 reviewSet 成员关系 | 正常使用；卡组与卡片以原生闪卡面板为准 |
| Preparing | 迁移准备中，写入保护：制卡 / 入组 / 评分被拦截，避免制造跨端分歧 | 等原生迁移完成后再操作 |
| LegacyDiverged | 检测到旧版同步写入分歧，写入保护：需先在原生闪卡完成迁移 | 打开原生闪卡面板完成增量迁移 |
| Legacy / 低于 3.9 | 经典 Riff 单轨：插件直接调用内核卡组接口 | 照旧使用，升级 3.9 后按提示迁移 |

> 双轨的意义：V2 Active 下插件绝不偷偷写 Legacy Riff，否则会直接制造 LegacyDiverged；V2 未就绪时也不假装写入成功。

## 七、常用快捷键（复习面板内）

| 键 | 作用 |
|---|---|
| 空格 / Enter | 显示答案 / 评良好 |
| 1-4 | 评分（遗忘/困难/良好/简单） |
| x 或 0 | 跳过本张 |
| p / q | 撤销上一评 |
| f | 快速改期（N 天后到期） |
| s | 今天不学此卡 |
| [ | 回看上一张 |
| ? | 快捷键速查浮层 |

## 八、数据与隐私

- 复习日志、考试计划等全部存储在本地工作区（设置→数据 可导出/导入/清空）
- 评分永远调用思源内核 FSRS 调度，插件只做增值层；卸载插件不影响已有卡片
- AI 制卡仅在配置后调用你指定的服务，键值保存在本工作区 settings.json

### 复习日志统计口径

- **时间**：全部按设备本地时区记录，「学习日」为本地零点分界
- **明细上限**：本地明细保留最近 2 万条评分；更早日子的每日聚合（热力图/连击）作为快照保留，不因截断回退
- **作答耗时**：仅插件复习面板记录（题面呈现到评分），超过「单卡作答计时上限」按上限计；原生复习界面的评分没有耗时字段，统计留空而不是补 0
- **覆盖率**：总览的「卡片覆盖」= 本地有评分记录的卡 ÷ 内核卡组规模合计；覆盖率≠掌握率
- **CSV 导出**：「duration」列为作答耗时秒（空=缺失）；「review_state」列本地恒为空（内核复习状态未开放给插件，不猜测）

## 遇到问题

- 设置 → 数据 → 「复制诊断」生成版本与环境信息
- 更多文档见 GitHub 仓库 docs/ 目录
`;

const HELP_EN = `# Lv Cards · Help

> Generated by the plugin. Reopen from the command palette to refresh after updates.

## 1. The 12 card families

| Card type | Use it for | Pitfalls | Minimal example |
|---|---|---|---|
| Classic Q&A (one-way / two-way) | Single-fact recall: terms, definitions | Question and answer must live in one block; wrap the answer in ==cloze== so the question face never leaks it | \`What does R mean in FSRS?\` + \`==Retrievability==\` |
| Cloze | Key points inside a sentence or paragraph | Keep enough surrounding context; a block of nothing but clozes is rejected | \`HTTP ==404== means the resource is missing.\` |
| Grouped cloze | Multi-paragraph or step-by-step material, graded group by group | At least one cloze per group; split groups with a superblock, never put answers in the question face | \`{{{row\` group 1 ==three-way handshake== / group 2 ==four-way teardown== \`}}}\` |
| Attribute Q&A (direct / recite / dual) | Keep the body untouched and store answers in block attributes | direct: body is the question and custom-lv-answer holds the answer; recite / dual need custom-riff-title; empty attributes count as no answer | \`{: custom-lv-attr-subtype="direct" custom-lv-answer="…"}\` |
| Multiple choice (single / multi) | Discrimination and elimination practice | Require both custom-exam-type and custom-exam-answer, otherwise it degrades to plain Q&A; keep options in the same block | \`A. … B. …\` + \`{: custom-exam-type="single" custom-exam-answer="B"}\` |
| True / false | Facts and common misconceptions | Answer with "true / false" and set custom-exam-type="judge" | \`FSRS parameters can be optimized per learner.\` + \`custom-exam-answer="true"\` |
| Fill in the blank | Terms, numbers, spelling | Leave \`____\` in the prompt and put the expected answer in custom-exam-answer; do not mix cloze and fill | \`The local database is ____.\` + \`custom-exam-answer="SQLite"\` |
| Superblock Q&A | Split one passage into several Q&A faces | Child block 1 is the question, every following child is an answer; \`{{{row\` is vertical, \`{{{col\` horizontal | \`{{{row\` question / blank line / answer \`}}}\` |
| Delimited Q&A (\`::\` / \`:::\`) | Migrate existing notes with no rewrite | \`::\` is a concept card, \`:::\` a description card (created forward only); C++ \`std::\` is not misread | \`TCP :: Transmission Control Protocol\` |
| Sequence list | Ordered steps and bullet points recalled one by one | The enrolled block must be the list block itself; the prompt lives in custom-riff-title, one item per line | \`* Open the connection\` / \`* Send the request\` / \`* Close it\` (one list block) |
| Code / formula / table | Code output, derivations, structured facts | Code in inline backticks, math in \`$…$\`, tables as a single table block — all in the question block | \`console.log(typeof null)\` + \`=="object"==\` |
| Image occlusion | Diagrams, anatomy, maps, architecture | Draw boxes on an image / SVG block and save custom-lv-occlusion; text blocks cannot be occlusion cards | An image + 2 labelled boxes (group 1 / 2) |

> Two legacy-compatible families are not listed above: **memo Q&A** (memo / custom-memo holds the answer) and **free recall** (the whole block is the answer, only allowed on legacy-tolerant entry points). The sample workspace creates 24 cards covering every family above.

## 2. The 9 interaction modes

| Mode | How it works | Best for |
|---|---|---|
| Flip | Space / Enter reveals the answer, then 1-4 rates it | Every Q&A, formula and code card |
| Rating | 1-4 = Again / Hard / Good / Easy; three-grade mode uses 1-3 | Delegating recall strength to the kernel FSRS |
| Cloze stepping | Click a cloze or use the reveal key to open blanks one by one | Multi-blank sentences and grouped clozes |
| Sequence stepping | Space reveals items one at a time; mark each item known / missed | Steps, checklists, ordered points |
| Choice options | Click an option to answer; the analysis appears when wrong | Single / multiple choice, true-false |
| Occlusion boxes | Click boxes one by one, optionally type a guess before checking the label | Images, SVG, charts |
| Free recall | Recite the whole block first, then flip and self-grade | Long passages, open questions, document review |
| Two-way | Press R to flip front/back, or create two mirrored cards | Term ↔ definition, L2 ↔ L1 |
| Document review | Whole documents get their own schedule, outside the card queue | Reading long notes, chapter recaps |

## 3. The 8 card-making flows

### 1. Quick card (7 templates)
- **How**: command palette "Quick card" → pick Q&A / attribute Q&A / cloze / sequence / superblock / choice / formula → fill in → choose a deck.
- **Watch out**: Q&A and attribute Q&A can generate a mirrored pair; the learnability check warns when one card asks several questions.

### 2. Alt+Q attribute Q&A (3 subtypes)
- **How**: put the cursor in a block, press Alt+Q (or run "Mark as non-invasive attribute Q&A") → choose direct / recite / dual → fill prompt and answer → save.
- **Watch out**: the answer stays in block attributes and the body stays clean; for direct the body is the prompt, so do not repeat the answer there; recite / dual must store the prompt in custom-riff-title or the face has no question.

### 3. Superblocks and multi-block merging
- **How**: merge blocks into a superblock (or write \`{{{row … }}}\` directly), child block 1 = prompt, the rest = answers → block menu "Add to deck".
- **Watch out**: keep the superblock structurally closed; do not split it by hand afterwards or the card and its answers separate; clozes inside answer children turn it into a cloze card.

### 4. Cloze cards
- **How**: select text in the editor → block menu "Cloze & make card"; or highlight with \`Ctrl+H\` first and add the block to a deck.
- **Watch out**: every cloze must be a \`==pair==\`; do not blank out a whole paragraph (no context left); the \`===\` identity operator in code is not treated as a cloze.

### 5. Image occlusion
- **How**: open "Create occlusion" on an image / SVG block → drag boxes, add labels, group them if needed → save and enroll.
- **Watch out**: at least one valid box; "hide all, guess one" grades group by group; keep boxes on the actually painted image area and use visibleRegion when the image is cropped.

### 6. Marker scan
- **How**: write markers from section 4 in a note → command palette "Scan this document for marker cards" → review and select → confirm.
- **Watch out**: \`::\` / \`:::\` only work inside one line; multi-line Q&A needs a line with \`?\` or \`??\`; \`#flashcards/deck\` is a hint only — the deck is still chosen in the dialog.

### 7. Inbox
- **How**: block menu "Collect to inbox" → hub → inbox → filter, complete prompts, enroll in batches.
- **Watch out**: the inbox is a staging area, nothing is reviewed until enrolled; fix missing answers and invalid markup before batch enrollment.

### 8. AI batch
- **How**: configure AI in settings → hub → AI wizard → current doc / notebook / selection / paste → accept or edit the preview, then enroll.
- **Watch out**: only your configured endpoint is called; encrypted notebooks are never sent; AI drafts must pass the structural gate, and conflicting answers are yours to decide, not merged automatically.

## 4. Marker syntax cheat sheet

| Syntax | Meaning | Notes |
|---|---|---|
| \`term :: definition\` | Concept card (forward) | One pair per line; namespaces such as \`std::vector\` are not misread |
| \`topic ::: details\` | Description card (created forward) | No reverse card is generated automatically; write another line if you need it |
| Question lines… + a line with \`?\` + answer lines… | Multi-line one-way Q&A | The separator must be on its own line; a trailing \`?\` line does not count as a question-mark block |
| Question lines… + a line with \`??\` + answer lines… | Multi-line two-way Q&A | Still created forward (one block, one card); create the mirror card yourself |
| A paragraph ending with \`?\` or \`？\` | Whole-block card (question face = the block) | Both question marks are recognized; the answer is revealed by flipping / free recall |
| \`==keyword==\` | Cloze card | Must be paired; empty clozes are invalid markup |
| \`#flashcards/subdeck\` | Obsidian deck hint | Hint only; no deck is created from it, the dialog still decides |

## 5. Encrypted notebook limits

- Encrypted notebooks do **not** support card creation, enrollment, document review or review sessions: every entry point blocks up front with a reason instead of failing halfway and leaving debris.
- Why: while locked or accessed across APIs an encrypted notebook makes the kernel return partial data or errors, so flashcard writes cannot be atomic.
- To make cards from encrypted content, copy it into a normal notebook first; AI egress never includes encrypted notebooks either.

## 6. SiYuan 3.9 V2 dual track and write protection

| V2 state | Plugin behaviour | What you should do |
|---|---|---|
| Active | Native reviewSet / native cards are the single source of truth; the plugin reads and aggregates only (due, stats, deck lists); enrollment goes through native createQuickSources plus reviewSet membership | Keep using it; the native flashcard panel is authoritative for decks and cards |
| Preparing | Migration in progress; writes are protected: card creation, enrollment and ratings are blocked to avoid cross-device divergence | Wait for the native migration to finish |
| LegacyDiverged | Legacy sync divergence detected; writes are protected until the native migration runs | Open the native flashcard panel and finish the incremental migration |
| Legacy / below 3.9 | Classic Riff single track: the plugin calls kernel deck APIs directly | Keep using it; after upgrading to 3.9 follow the migration prompt |

> Why two tracks: under V2 Active the plugin must never silently write Legacy Riff (that is what creates LegacyDiverged), and before V2 is ready it must not pretend a write succeeded.

## 7. Shortcuts (inside review)

| Key | Action |
|---|---|
| Space / Enter | Show answer / rate Good |
| 1-4 | Rate (Again/Hard/Good/Easy) |
| x or 0 | Skip |
| p / q | Undo last rating |
| f | Quick reschedule (N days) |
| s | Skip this card today |
| [ | Peek previous card |
| ? | Shortcut cheat sheet |

## 8. Data & privacy

- Review log, exam plans etc. live in your workspace (Settings -> Data to export/import/clear)
- Scheduling always goes through the SiYuan kernel FSRS; the plugin is an add-on layer only
- AI card generation calls only the endpoint you configure; keys are stored in this workspace

### Review log statistics conventions

- **Time**: recorded in the device's local timezone; a "study day" ends at local midnight
- **Detail cap**: the last 20,000 ratings are kept as details; older daily aggregates (heatmap/streak) are preserved as snapshots and never regress
- **Answer time**: only recorded by the plugin review panel (card shown -> rating), capped by the "per-card time cap"; native UI ratings have no duration field and stay empty instead of 0
- **Coverage**: overview "card coverage" = cards with local ratings ÷ total kernel deck sizes; coverage ≠ mastery
- **CSV export**: the "duration" column is answer seconds (empty = missing); "review_state" is always empty locally (kernel review state is not exposed; never guessed)

## Troubleshooting

- Settings -> Data -> "Copy diagnostics" for version/environment info
- See the docs/ folder in the GitHub repository
`;

export function helpMarkdown(lang: string): string {
    return lang && !lang.startsWith("zh") ? HELP_EN : HELP_ZH;
}

export { sampleCards } from "./core/workspace-samples";
