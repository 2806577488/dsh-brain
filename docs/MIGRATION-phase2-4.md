# 迁移：Phase 2.4（v2.9.0，schema 14 增量）

本次只新增三张表与索引，不修改既有列、不变更 schema 版本号。设计见
[DESIGN-phase2-case.md](DESIGN-phase2-case.md)。

## 自动迁移

打开 `brain.db` 时：

1. `CREATE TABLE IF NOT EXISTS cases`；
2. `CREATE TABLE IF NOT EXISTS encounters`；
3. `CREATE TABLE IF NOT EXISTS case_notes`；
4. 建病例/就诊/要点的检索索引。

无旧数据导入：既有 `entities(kind='case')` 匿名病例继续按原逻辑工作，
不会被转成 `cases`；`memory_episodes` 与 Phase 2.2 的 `episodes` 也不变。

## 幂等

- 就诊：`UNIQUE(character_id, source_turn_id)`，重复写入返回既有记录；
- 病例：每次显式创建独立 id；同一患者多段病例允许；
- 要点：同一文本不自动去重（临床要点允许重复记录，由调用方控制）；
- 关联校验：患者/病例/就诊必须属于当前角色。

## 回滚

旧版本打开 schema 14 库会忽略新表；实体、Episode、记忆功能保持可用。
但旧版本不具备病例时间线与冲突保护，回滚后不应继续写入病例数据。
数据保留、不回删。
