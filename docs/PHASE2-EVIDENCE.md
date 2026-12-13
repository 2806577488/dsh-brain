# Phase 2 交付证据

**当前阶段：** 2.1（实体模型、别名、角色认知）
**代码版本：** v2.6.0（schema 14 增量）
**设计：** [DESIGN-phase2-entity.md](DESIGN-phase2-entity.md)
**迁移：** [MIGRATION-phase2-1.md](MIGRATION-phase2-1.md)

---

## 1. 2.1 交付内容

| 要求 | 实现 | 位置 |
|---|---|---|
| 实体模型扩展 | `entities` 补 `status` / `merged_into`；沿用既有实体表 | `src/db.js` |
| Alias 管理 | `entity_aliases` + `addAlias / aliases / findByAlias`；同别名可对应多实体 | `src/entities.js` |
| Character Entity Knowledge | `character_entity_knowledge` + `knowledgeOf / noteKnowledge / setPrivateSummary` | `src/entities.js` |
| Entity Resolver 初版 | `resolveEntity()` → matched / candidate / ambiguous / new / unresolved / denied | `src/entities.js` |
| 实体检索权限 | `entityCharacterOf()`：boundary 权威；未绑定拒绝；所有查询带 `character_id` | `src/memory.js` |
| 迁移 | 旧 `aliases` 文本 → 结构化别名；实体 → known 认知；幂等标记 | `src/db.js` |

**边界：** 2.1 不引入跨角色共享实体索引；`entity_aliases` / `character_entity_knowledge`
均按 `character_id` 隔离，B 不能读取 A 的别名或私有认知。

---

## 2. 测试结果

### 全量（18 个入口，串行）

```text
PASS test\access-auto.test.mjs
...
PASS test\phase1.test.mjs
PASS test\phase2-1.test.mjs
PASS test\role.test.mjs
PASS test\scope.test.mjs
PASS test\smoke.mjs
PASS test\e2e.mjs
TOTAL=18 FAIL=0
```

完整列表：[evidence/full-suite-phase2-1.txt](evidence/full-suite-phase2-1.txt)。

### Phase 2.1（10 项）

```text
ok 1  - 跨会话：同一角色在另一个会话仍能识别同一实体
ok 2  - 别名：结构化别名可匹配同一实体，并记录来源/置信度
ok 3  - 歧义：同一别名对应两个实体时返回 ambiguous，不自动选择
ok 4  - 新实体：无匹配返回 new，且不自动建实体
ok 5  - 候选实体：status=candidate 时解析结果为 candidate 而非 matched
ok 6  - A/B 隔离：B 看不到 A 的实体、别名与私有认知
ok 7  - 未绑定会话：实体解析返回 denied（fail-closed）
ok 8  - 已合并/归档实体不参与常规解析
ok 9  - 迁移：旧 aliases 文本导入结构化别名与角色认知
ok 10 - 迁移幂等：重复打开不会重复导入别名
全部通过：10 项
```

完整输出：[evidence/phase2-1.txt](evidence/phase2-1.txt)。

---

## 3. 迁移实测（旧 v14 库）

构造一个 v14 库：只有 `entities` 表，`aliases='老李头,李师傅'`，无别名/认知表。
用当前代码打开两次：

```text
first_aliases=2
alias_texts=["李师傅","老李头"]
knowledge_status=known
knowledge_confidence=0.6
entity_status=active
reopen_aliases=2
reopen_knowledge=true
migrated_flag=1
```

完整输出：[evidence/entity-migration.txt](evidence/entity-migration.txt)。

---

## 4. 失败与降级策略（2.1）

| 场景 | 行为 |
|---|---|
| 无角色绑定 | `entityResolveEntity` 返回 `denied`；别名/认知查询返回空 |
| 同一别名多实体 | `ambiguous` + 全部候选；不自动合并 |
| 实体被合并/归档 | 不参与常规提及；`merged_into` 保留审计 |
| 迁移失败 | 事务回滚、不写标记，下次打开重试 |
| 数据库写入失败 | 现有 Phase 1 采集/事实路径不回退；实体关联失败只记日志 |

---

## 5. 下一步

- 2.2：结构化 Episode（独立表、生命周期、参与者、来源、幂等）；
- 2.3：自动实体解析与指代（候选排序、上下文消歧）；
- 2.4：Patient / Case / Encounter 分离与病例时间线。
