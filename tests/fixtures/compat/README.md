# 兼容读历史真快照 fixtures（lv-cards）

本目录保存 lv-cards 主持久化 schema 的历史版本真快照，用于 `tests/compat-read-gate.spec.ts` 的兼容读门禁。
所有快照均取自本仓 git 历史中实际存在的版本/字段形状，未凭空构造不存在的 schema 版本。

## 版本盘点（2027-01-02，基于本仓 git 历史）

| 持久化边界 | 当前 schema 版本 | 仓内历史版本 | 覆盖说明 |
| --- | --- | --- | --- |
| `settings.json` | `version: 1`（`src/core/settings.ts` `SETTINGS_VERSION`） | 仅 `1`（自首个公开版本起始终为 1；字段只增不删） | 仓内不存在 v0/N-2，全部历史版本 = v1；另存最近两个历史发布字段形状快照以验证旧字段读数 |
| `revlog.json` | `version: 2`（`sharded: true` 元数据，`src/bootstrap/session-lifecycle.ts` / `src/core/revlog-shards.ts`） | `1`（分片前单文件整包 revlog）→ `2`（2026.12.2 分片元数据，`aaa5b40a` 引入） | 覆盖全部历史版本 v1/v2；v1→v2 走 `lv-boundary-schema` `compatVersions` + 串行 `migrate` |

> 其余边界说明：`ANKI_EXPORT_SCHEMA_VERSION = 11` 是导出给 Anki 的 legacy `col.ver` 外部格式常量（`src/core/anki-export.ts`，只写不读宿主持久化），不是宿主持久化 schema；`.lvcards` 分享包自首个版本（`6b08c06e`）起只有 `format: "lvcards.v1"` / `version: 1`，无历史 schema 版本；DR bundle 仅支持 `schemaVersion: 2`（v1 从未存在）。

## 快照来源

- `settings-v1-v2026.12.0.json`：字段集与默认值取自 tag `v2026.12.0`（commit `76fdecde710291db1e100ccb105495e52a3cd701`）的 `src/core/settings.ts` `defaultSettings()` 与 `src/core/modules.ts` `MODULE_DEFS`（旧 12 模块默认开关、含 `xpEnabled`/`starredCards`，无 `reviewEngine`/`smartDecks`/`deckParentMap`/`deckOrderMap`/`mcpWritesEnabled` 等后续字段）。
- `settings-v1-v2026.12.75.json`：取自 tag `v2026.12.75`（commit `ac081163d0192424edf58ec50ec2f35d0cca3528`）的 `defaultSettings()` 实际输出（81 字段，与当前 v2027.1.0 设置 schema 完全一致）。
- `revlog-v1-legacy.json`：分片前 v1 单文件 revlog 形状（`src/core/revlog.ts` 在 tag `v2026.12.0` / commit `76fdecde` 的 `{version:1, entries[], days{}, knownCards?}`；样例条目与仓内既有 legacy 迁移回归 `tests/v42-wave1b-cards-regression.spec.ts` 的 v1 形状一致）。
- `revlog-v2-sharded-meta.json`：分片后 v2 元数据形状（`src/bootstrap/session-lifecycle.ts` 的 `metaPayload` / `ShardedRevlogMeta`：`{version:2, sharded:true, entries:[], days, knownCards, shardKeys, preShardDays, lastMigrationReport?}`，自 tag `v2026.12.2` 起写入）。
