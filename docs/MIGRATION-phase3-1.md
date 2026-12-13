# 迁移：Phase 3.1（v3.0.0，schema 14 增量）

本次只新增五张认知表与索引，不修改既有列、不变更 schema 版本号。设计见
[DESIGN-phase3-cognition.md](DESIGN-phase3-cognition.md)。

## 自动迁移

打开 `brain.db` 时：

1. `CREATE TABLE IF NOT EXISTS cognitive_profiles`；
2. `CREATE TABLE IF NOT EXISTS observations`；
3. `CREATE TABLE IF NOT EXISTS beliefs`；
4. `CREATE TABLE IF NOT EXISTS belief_changes`；
5. `CREATE TABLE IF NOT EXISTS cognitive_profile_events`；
6. 建角色/实体/时间与观点对象索引。

无旧数据导入；人格/情绪表（`persona_* / mood_*`）保持不变。

## 幂等

- 观察：`(character_id, source_turn_id, observation_type, content)` 重复写入返回既有；
- 观点：同角色同对象同 proposition 未 superseded 时返回既有；
- 档案更新：每次版本 +1，写 `cognitive_profile_events`；
- 观点变化：每次写 `belief_changes`，不覆盖历史。

## 回滚

旧版本打开 schema 14 库会忽略新表；记忆/实体/Episode/病例功能保持可用。
但旧版本不具备认知隔离，多角色环境回滚后不应写入认知数据。数据保留、不回删。
