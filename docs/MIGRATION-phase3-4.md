# 迁移：Phase 3.4（v3.3.0，schema 14 增量）

`beliefs` 补两列、新增评估表与索引，不改既有列、不变更 schema 版本号。设计见
[DESIGN-phase3-exchange.md](DESIGN-phase3-exchange.md)。

## 自动迁移

打开 `brain.db` 时：

1. `ensureColumn(beliefs, source_type, DEFAULT 'self_inference')`；
2. `ensureColumn(beliefs, shared_knowledge_id)`；
3. `CREATE TABLE IF NOT EXISTS shared_knowledge_assessments`；
4. 建观点来源/评估接收者索引。

旧 belief 自动视为 `self_inference`，不改变内容与状态。

## 幂等

- 评估：`UNIQUE(recipient_character_id, shared_knowledge_id)`，重复评估更新；
- 知识转化：同对象同 proposition 幂等（沿用 3.1 规则）；
- 重新评估：`challengeBelief` 对同一条 belief 重复调用会继续写历史，
  调用方应按 shared 状态去重；`reevaluateSharedBeliefs` 只处理非 superseded 观点。

## 回滚

旧版本打开 schema 14 库会忽略新列/新表；认知/共享/记忆功能保持可用，
但旧版本不具备共享知识来源标记与 Composer。数据保留、不回删。
