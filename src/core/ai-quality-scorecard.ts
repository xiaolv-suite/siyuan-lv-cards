/**
 * 薄 re-export 桶（WO-03 ⑥ AI 文件聚合）：
 * 实现已迁到 src/core/ai/generation/quality-scorecard——生成域（模板/提示流水线/解析/质量/lint/拒答/降级/复习策略）。
 * 保留本文件路径，保证既有 @/core/ai-quality-scorecard 等导入与单测无需改动。
 */
export * from "./ai/generation/quality-scorecard";