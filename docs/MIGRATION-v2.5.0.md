# 迁移：v2.4.0（schema 13）→ v2.5.0（schema 14）

本次迁移服务于 Phase 1「认知隔离」。设计见 [DESIGN-phase1-boundary.md](DESIGN-phase1-boundary.md)。

## 自动迁移

打开 `brain.db` 时自动执行，幂等，无需手工步骤：

1. 新建 `cognitive_spaces`、`memory_quarantine`；
2. 为 `characters` 与 `session_character` 中出现的每个角色建 `space:<character_id>`；
3. 重建 `mood_state / persona_traits / persona_baseline`（加 `character_id`），
   `mood_history` 补列；
4. 处理无法确认归属的数据（见下表）；
5. `schema_version` 13 → 14。

## 旧数据归属规则

| 数据 | 单角色部署 | 多角色部署 |
|---|---|---|
| 旧情绪 / 人格（无 `character_id`） | 归默认角色 `self`，行为连续 | 进 `memory_quarantine`，任何角色都不继承 |
| 残留 `global` 事实 | 进隔离区（v2.3.5 起本就不再注入） | 进隔离区 |
| 空 `character_id` 的轮次/事实/情节/实体 | 进隔离区 | 进隔离区 |

**多角色判定：** `characters` 行数 > 1，或存在非 `self` 的 `session_character` 绑定。
判定为单角色时迁移不复制数据到多个角色；判定为多角色时刻意放弃旧情绪/人格的连续性，
以隔离优先。

## 隔离区

```sql
SELECT source_table, reason, COUNT(*) FROM memory_quarantine GROUP BY source_table, reason;
```

- `reason`：`unowned-multi-role` / `unowned-global` / `missing-character`；
- `payload` 是原始行的 JSON 快照，可用于人工核对或后续手工归属；
- 隔离区数据不参与任何检索、注入或统计；确认归属后由维护者手工迁移（Phase 2 提供工具前不自动处理）。

## 失败处理

- 迁移在事务内执行；失败即回滚，`schema_version` 停在 13；
- 写入 `meta.schema_migration_failed = '14'`，下次打开重试；
- 本次运行 `brainMemory.health().status` 为 `degraded`，模型面记忆读取按 fail-closed 处理；
- 可通过 `/brain health` 查看状态。

## 行为变化

| 场景 | v2.4.0 | v2.5.0 |
|---|---|---|
| 多角色部署中未绑定角色的会话 | 回退 `self` | `denied`：不注入、不检索、不写入 |
| 单角色部署中未绑定角色的会话 | 回退 `self` | 回退 `self` 并标记 `degraded` |
| 事实上限 | 所有角色共享一个池 | 每角色独立；`maxFactsTotal` 为可选的全局硬上限 |
| 采集落库失败 | 删 pending + 推水位（丢消息） | 保留 pending + 不推水位（可重放） |
| 初始化失败 | 静默半初始化 | `health()=unavailable`、不订阅采集、fail-closed |

单角色部署默认行为保持不变；升级后无需改配置。

## 回滚

数据库格式向前兼容：v2.4.0 代码打开 schema 14 库时会忽略新表/新列（`CREATE TABLE IF NOT EXISTS`
与按列名查询）。若要回滚插件版本，直接换回 v2.4.0 即可；隔离区数据会保留但不会被旧代码读取。
