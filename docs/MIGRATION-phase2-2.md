# 迁移：Phase 2.2（v2.7.0，schema 14 增量）

本次只新增三张表与索引，不修改既有列、不变更 schema 版本号。设计见
[DESIGN-phase2-episode.md](DESIGN-phase2-episode.md)。

## 自动迁移

打开 `brain.db` 时执行：

1. `CREATE TABLE IF NOT EXISTS episodes`；
2. `CREATE TABLE IF NOT EXISTS episode_entities`；
3. `CREATE TABLE IF NOT EXISTS episode_events`；
4. 建对应的检索索引。

无旧数据导入：既有 `memory_episodes`（对话摘要）保持原样，不会被转成结构化 Episode。

## 幂等

- `createEpisode` 以 `(character_id, source_turn_id)` 唯一；
- Episode + 初始事件 + 参与者在一个事务内写入；
- 重复调用返回既有记录，不重复写事件；
- 参与者关联使用 `INSERT OR IGNORE`。

## 回滚

旧版本打开 schema 14 库会忽略新表（`CREATE TABLE IF NOT EXISTS` 与按列名查询），
记忆/实体功能保持可用；但旧版本不具备 Episode 生命周期与参与者隔离，
多角色环境回滚时不应使用 Episode 注入。数据保留，不回删。
