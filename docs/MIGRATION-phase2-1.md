# 迁移：Phase 2.1（v2.6.0，schema 14 增量）

本次只**增量**建表/补列，不修改任何既有列、不改变 schema 版本号（仍为 14）。
设计见 [DESIGN-phase2-entity.md](DESIGN-phase2-entity.md)。

## 自动迁移

打开 `brain.db` 时执行，无需手工步骤：

1. 建 `entity_aliases`、`character_entity_knowledge`（`CREATE TABLE IF NOT EXISTS`）；
2. 为 `entities` 补 `status`（默认 `active`）与 `merged_into`（默认 NULL）；
3. `migrateEntityPhase2()`：
   - 把 `entities.aliases` 的逗号文本拆成结构化别名
     （`alias_type='reference'`、`source='migration'`、`confidence=0.5`）；
   - 为每个既有实体写角色认知 `knowledge_status='known'`，
     首次/最近观察取实体的 `created_at` / `updated_at`；
4. 写 `meta.entity_phase2_migrated = 1`。

## 幂等与失败处理

- 所有导入都是 `INSERT OR IGNORE`（唯一键：`character_id + entity_id + alias_norm`，
  或 `character_id + entity_id`）；
- 迁移在事务内执行；失败回滚且**不写标记**，下次打开重试；
- 成功标记后不再重复扫描；后续新增实体由运行时写入别名/认知（不依赖迁移）。

## 旧数据归属

- 别名与认知继承实体已有的 `character_id`，不会把数据复制给其他角色；
- 空 `character_id` 的实体不导入（保持隔离区/不可见语义）；
- 不改变任何实体的名称、轮次关联或事实。

## 回滚

旧版本（v2.5.1 及更早）打开 schema 14 库时会忽略新表/新列（`CREATE TABLE IF NOT EXISTS`
与按列名查询），实体/记忆功能保持可用；但**旧版本不具备别名/角色认知隔离**，
多角色环境回滚时不能承诺实体认知不泄漏，必要时停用实体注入。
