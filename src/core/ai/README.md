# AI 域服务（WO-03 ⑥ · 20+ 个碎片文件的四域聚合）

原来 `src/core/ai-*.ts` + `src/api/ai*.ts` 共 25 个扁平文件，边界含糊、互相 importing 时只能靠文件名猜。
现按「职责」收拢为 4 个域，目录内文件保持单一职责；**原路径全部保留为薄 re-export 桶**，
既有 `@/core/ai-jobs`、`@/api/ai` 等导入与 371 个单测无需改动（聚合只动内部实现位置）。

| 域 | 目录 | 职责 | 成员 |
|---|---|---|---|
| 治理域 | `governance/` | 能不能发、发到哪、花了多少、谁被禁 | `eligibility`（前置资格）、`route`（真实去向/本地免 Key 判定）、`kill-switch`（熔断）、`source-deny`（禁止外发名单）、`cost-ledger`（预算账本）、`sensitive`（PII 脱敏）、`model-registry`（模型登记/单价）、`egress-guard`（加密本 + 名单统一外发门禁） |
| 生成域 | `generation/` | 发什么提示词、怎么解析、怎么判质量 | `prompt-templates`（模板注册表 + `cards-generate` 兼容过滤）、`pipeline`（任务注册表/围栏/预算）、`lint`（离线 lint）、`quality-scorecard`（质量评分卡）、`card-gate`（入库质量门禁）、`refusal`（拒答分类）、`review-strategy`（复习抽检策略）、`degradation`（失败阶梯分类） |
| 作业域 | `workflow/` | 一次 AI 制卡的完整生命周期 | `jobs`（状态机）、`job-recovery`（断点续传）、`batches`（批次日/回填）、`provenance`（来源指纹）、`card-service`（编排服务 = `AICardService`）、`wizard-service`（向导视图拼装） |
| 传输域 | `transport/` | 真正把字节发出去 | `chat`（思源/自定义 provider + fallback）、`errors`（错误分类）、`parse`（卡片解析/token 估算） |

依赖方向：`transport` → `generation` → `governance`；`workflow` 只依赖三者，不被反向依赖。
新增 AI 能力时先归域再落文件，禁止再往 `src/core/` 平铺 `ai-*.ts`（原路径仅作桶）。
