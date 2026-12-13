# 迁移：Phase 3.3（v3.2.0，schema 14 增量）

只新增两张表与索引，不修改既有列、不变更 schema 版本号。设计见
[DESIGN-phase3-sharing.md](DESIGN-phase3-sharing.md)。

## 自动迁移

打开 `brain.db` 时：

1. `CREATE TABLE IF NOT EXISTS memory_access_grants`；
2. `CREATE TABLE IF NOT EXISTS shared_knowledge`；
3. 建所有者/接收者/授权索引。

无旧数据导入；既有记忆/实体/Episode/认知/人格/关系数据保持不变。

## 幂等

- 同一 grant + 同一 `source_resource_id` 只交付一次；
- 撤销 grant 幂等（已 revoked 直接返回）；
- 过期校验懒更新状态，重复校验不会重复写审计；
- 授权创建不自动覆盖未来新增资源。

## 回滚

旧版本打开 schema 14 库会忽略新表；记忆/实体/认知/人格功能保持可用。
但旧版本不具备跨角色授权控制，回滚后不得启用共享功能。数据保留、不回删。
