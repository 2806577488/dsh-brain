# 迁移：Phase 3.2（v3.1.0，schema 14 增量）

只新增四张表与索引，复用既有 `persona_traits / persona_baseline / mood_*`，
不修改既有列、不变更 schema 版本号。设计见
[DESIGN-phase3-evolution.md](DESIGN-phase3-evolution.md)。

## 自动迁移

打开 `brain.db` 时：

1. `CREATE TABLE IF NOT EXISTS persona_changes`；
2. `CREATE TABLE IF NOT EXISTS persona_baseline_meta`；
3. `CREATE TABLE IF NOT EXISTS relationships`；
4. `CREATE TABLE IF NOT EXISTS relationship_history`；
5. 建角色/状态/目标索引。

无旧数据导入；既有 trait/baseline/mood 数据原样保留。

## 幂等

- 人格变化：同角色/side/trait 已有相同 newValue 的 proposed 时返回既有；
- 应用：已 applied 的 change 重复 apply 返回当前 traits，不重复写；
- 关系：`UNIQUE(character_id, target_type, target_id, relationship_type)`；
  每次更新写 history。

## 回滚

旧版本打开 schema 14 库会忽略新表；人格/情绪/记忆功能保持可用。
但旧版本不具备人格变化审批与关系历史，回滚后不应写入演化数据。数据保留、不回删。
