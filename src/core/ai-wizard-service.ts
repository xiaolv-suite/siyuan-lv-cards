/**
 * 薄 re-export 桶（WO-03 ⑥ AI 文件聚合）：
 * 实现已迁到 src/core/ai/workflow/wizard-service——作业域（状态机/续传/批次/指纹/服务编排）。
 * 保留本文件路径，保证既有 @/core/ai-wizard-service 等导入与单测无需改动。
 */
export * from "./ai/workflow/wizard-service";