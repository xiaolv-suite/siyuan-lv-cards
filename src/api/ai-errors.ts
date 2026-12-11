/**
 * 薄 re-export 桶（WO-03 ⑥ AI 文件聚合）：
 * 实现已迁到 src/core/ai/transport/errors——传输域（provider 调用/错误分类/解析）。
 * 保留本文件路径，保证既有 @/api/ai-errors 等导入与单测无需改动。
 */
export * from "../core/ai/transport/errors";