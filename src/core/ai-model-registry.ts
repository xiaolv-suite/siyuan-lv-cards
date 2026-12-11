/**
 * 薄 re-export 桶（WO-03 ⑥ AI 文件聚合）：
 * 实现已迁到 src/core/ai/governance/model-registry——治理域（资格/去向/熔断/禁止外发/预算/敏感词/模型登记/外发门禁）。
 * 保留本文件路径，保证既有 @/core/ai-model-registry 等导入与单测无需改动。
 */
export * from "./ai/governance/model-registry";