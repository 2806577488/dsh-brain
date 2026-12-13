# Phase 2 交付证据

**当前阶段：** Phase 2 完成（2.1 实体 / 2.2 Episode / 2.3 解析 / 2.4 患者-病例-就诊）
**代码版本：** v2.9.0（schema 14 增量）
**设计：** [DESIGN-phase2-entity.md](DESIGN-phase2-entity.md) / [DESIGN-phase2-episode.md](DESIGN-phase2-episode.md) / [DESIGN-phase2-resolver.md](DESIGN-phase2-resolver.md) / [DESIGN-phase2-case.md](DESIGN-phase2-case.md)
**迁移：** [MIGRATION-phase2-1.md](MIGRATION-phase2-1.md) / [MIGRATION-phase2-2.md](MIGRATION-phase2-2.md)

---

## 1. Phase 2.1 交付（v2.6.0）

| 要求 | 实现 |
|---|---|
| 实体模型扩展 | `entities.status`（active/candidate/merged/archived）+ `merged_into` |
| Alias 管理 | `entity_aliases`；同一别名可对应多实体；唯一性按角色+实体+归一化别名 |
| Character Entity Knowledge | `character_entity_knowledge`（status/观察时间/confidence/private_summary） |
| Entity Resolver | `entityResolveEntity()` → matched/candidate/ambiguous/new/unresolved/denied |
| 权限 | `entityCharacterOf()` 以 boundary 为权威；未绑定拒绝；查询带 character_id |
| 迁移 | 旧 `aliases` 文本 → 结构化别名 + known 认知；幂等 |

测试：`test/phase2-1.test.mjs` 10 项；输出 [evidence/phase2-1.txt](evidence/phase2-1.txt)。
迁移实测：[evidence/entity-migration.txt](evidence/entity-migration.txt)。

---

## 2. Phase 2.2 交付（v2.7.0）

| 要求 | 实现 |
|---|---|
| 结构化 Episode | `episodes`：类型/标题/摘要/时间范围/状态/来源/confidence |
| 参与者 | `episode_entities`：多实体多角色 + 置信度；必须同角色 |
| 生命周期 | captured → candidate → validated → active → completed → archived |
| 审计 | `episode_events`：from/to、reason、source_turn_id、时间 |
| 幂等 | `UNIQUE(character_id, source_turn_id)`；写入与关联同事务 |
| 边界 | memory API 全部经 Boundary；B 不能读/关联 A 的 Episode |
| 与摘要分离 | `memory_episodes` 保持不变，不互相转换 |

测试：`test/phase2-2.test.mjs` 10 项；输出 [evidence/phase2-2.txt](evidence/phase2-2.txt)。

---

## 2.5 Phase 2.3 交付（v2.8.0，无 schema 变更）

| 要求 | 实现 |
|---|---|
| 候选排序 | 名字 0.95 > 高置信别名 > 提及 0.8 > 焦点 0.7 > Episode 参与者 0.6 |
| 指代解析 | 焦点仅在指代/回溯信号存在时参与；普通陈述句不接管 |
| 低置信隔离 | 别名 confidence <0.8 保持 candidate；ambiguous 不自动选择 |
| 自动记录 | `resolveTurnAndRecord()` 只调用 2.2 幂等入口；resolved→captured，其余→candidate |
| 边界 | 全部经 Boundary；未绑定/跨角色拒绝 |

测试：`test/phase2-3.test.mjs` 11 项；输出 [evidence/phase2-3.txt](evidence/phase2-3.txt)。

---

## 2.6 Phase 2.4 交付（v2.9.0）

| 要求 | 实现 |
|---|---|
| 患者/病例/就诊分离 | 患者仍是 `entities(kind='patient')`；新增 `cases` / `encounters` / `case_notes` |
| 病例时间线 | 就诊与要点按 `occurred_at` 排序；要点保留 user_said/inferred/verified |
| 生命周期 | candidate → open → closed → archived；非法迁移拒绝 |
| 冲突保护 | 显式换患者新建；症状/药物完全不重叠新建候选；多开放病例 ambiguous |
| 边界 | 病例/就诊/要点全部按角色隔离；越权患者/错误病例拒绝 |
| 兼容 | 旧匿名 `entities(kind='case')` 与 2.2 `episodes` 不变 |

测试：`test/phase2-4.test.mjs` 13 项；输出 [evidence/phase2-4.txt](evidence/phase2-4.txt)。

---

## 3. 全量测试

21 个入口串行执行：

```text
PASS test\access-auto.test.mjs
PASS test\access-shadow.test.mjs
PASS test\access.test.mjs
PASS test\case.test.mjs
PASS test\character.test.mjs
PASS test\competence.test.mjs
PASS test\confidence.test.mjs
PASS test\entity.test.mjs
PASS test\felt-regression.test.mjs
PASS test\felt.test.mjs
PASS test\fixes.test.mjs
PASS test\isolation.test.mjs
PASS test\phase1.test.mjs
PASS test\phase2-1.test.mjs
PASS test\phase2-2.test.mjs
PASS test\phase2-3.test.mjs
PASS test\phase2-4.test.mjs
PASS test\role.test.mjs
PASS test\scope.test.mjs
PASS test\smoke.mjs
PASS test\e2e.mjs
TOTAL=21 FAIL=0
```

完整列表：[evidence/full-suite-phase2-4.txt](evidence/full-suite-phase2-4.txt)。

---

## 4. 迁移实测

### 2.1：旧 aliases 文本 → 结构化别名/认知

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

### 2.2：旧 v2.6.0 库打开后增量建表

```text
tables=["episode_entities","episode_events","episodes"]
created=true
list=1
participants=1
reopen_list=1
reopen_status=captured
```

### 2.3：无 schema 变更

2.3 只新增 `src/resolver.js` 与 memory API，不建表、不迁移；旧库直接可用。

### 2.4：旧 v2.8.0 库打开后增量建表

```text
tables=["case_notes","cases","encounters"]
case=true
encounters=1
notes=1
reopen_cases=1
reopen_timeline_encounters=1
```

---

## 5. 失败与降级策略

| 场景 | 行为 |
|---|---|
| 无角色绑定 | 实体/Episode 创建/读取/改状态全部拒绝 |
| 同一别名多实体 | ambiguous + 候选，不自动合并 |
| Episode 非法迁移 | 拒绝并返回 invalid-transition，不改库 |
| 参与者跨角色 | 忽略该参与者，Episode 本身保留 |
| 重复 source_turn_id | 返回既有 Episode，不重复写事件 |
| 数据库写入失败 | 事务回滚；采集/事实路径不回退 |

---

## 6. 尚未承诺的范围与下一步

- Phase 3：跨角色授权共享；
- 旧版本回滚不保证实体/Episode 隔离（文档已注明）。

Phase 2 的 2.1–2.4 已全部交付；下一阶段是 Phase 3（跨角色授权/共享），
另行设计，不在本次范围内。
