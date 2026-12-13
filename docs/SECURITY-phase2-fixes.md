# Phase 2 审查修复（v3.3.3）

**来源：** `_review/phase2-review.md`
**范围：** S1/S2、M1/M2/M4/M5/M6/M7/M8、L2；低危 L1/L3/L4/L5/L6/L7/L8 记录为后续。

---

## S1：未绑定会话实体写入/读取回退 `self`

`memory` 的实体 API 统一改走严格 `entityCharacterOf()`：

- `entityList` / `entityProfile` / `entityResolve` / `entityIngest` /
  `entityResolveForTurn` / `entityProfilesForPrompt`；
- 未绑定/多角色 → 写入返回 0，读取返回 `[]`/`null`；
- 不再通过 `characterIdOf()` 回退 `self`。

遗留：`entityIngest` 仍用批次中第一个 `sessionId` 决定角色；混合多会话批次
未拆分，已在报告中标注“待确认”。

---

## S2：`findByName` 命中 archived/merged

- `findByName` 只返回 active；merged 沿 `merged_into` 解析到 active 目标；
  archived 不可用；
- `upsert` 命中 archived 时新建 active 实体；命中 merged 时写入目标。

## M8：归档实体写入

`addAlias` / `noteKnowledge` 要求实体 `status==='active'`。

---

## M1：resolver 歧义被焦点/提及升级

`rankEntityResolution()` 在 `exact.status==='ambiguous'` 时锁定 `ambiguous`，
焦点/提及不再把它升级为 `resolved`。

## M2：焦点门控过宽

指代正则要求句首或标点/空白边界，并移除不可靠的单字「该/其」；
「其他患者…」「其中…」不再触发焦点。

## M4：Episode 与调用方事务冲突

`episodes.create` / `setStatus` 检测 “within a transaction”；在调用方事务内
不再开新事务，异常时只回滚自己拥有的那层。

## M5：迁移别名置信度

旧 `aliases` 导入结构化别名时 confidence 0.5 → 0.85，迁移后按别名可 matched；
设计文档同步。

## M6：归档/合并患者建病例

`patientById` 要求 `kind='patient'` 且 `status='active'`。

## M7：encounter 跨病例幂等

同一 `source_turn_id` 已属于其他病例时返回 null，不再静默复用。

## L2：addAlias 归一化冲突

`INSERT OR IGNORE` 后按归一化文本回查，返回既有别名而不是 null。

---

## 测试

新增 `test/phase2-5.test.mjs`（10 项）；全量 28 个入口通过。

## 仍未修复（低危，后续）

- L1：Episode/Case 创建时允许任意初始状态；
- L3：`resolveTurnAndRecord` 无 id/seq 时不幂等；
- L4：`upgradeCaseToEntity` 多表写无事务；
- L5：Case 状态无 DB 审计表/CAS；
- L6：`episode_events` 同毫秒排序；
- L7：`memory.entities()` 直接暴露 store（受信任内部 API）；
- L8：Phase 2 证据文档入口数量滞后（本轮已更新为 28）。

Phase 2 的边界与数据一致性主问题已修复；低危项建议随后续小版本处理。

---

## v3.3.4：复核跟进

| 复核项 | 修复 |
|---|---|
| B1 `entityApplyExtraction` 越权 | 改用严格 `entityCharacterOf`；未绑定/显式 characterId 返回 0 |
| B2 `entityIngest` 混合批次 | 按 turn 的 sessionId 拆批；每个会话独立解析角色 |
| E2 consolidator 多角色失效 | `entityList`/`entityResolve`/`entityApplyExtraction` 传 `sessionId` |
| B4 「该/其」回归 | 指代正则恢复「该/其」，用 `其(?!他|中|它|余)`、`他(?!人)` 排除普通词 |
| B5 存量迁移不回填 | 每次打开补 `UPDATE entity_aliases ... confidence=0.85 WHERE source='migration'` |
| B6 merged 患者建病例 | `patientById` 沿 `merged_into` 落 active 目标；病例绑定目标 |
| B8 `setPrivateSummary` 漏校验 | 要求实体 active |
| C1 `matchAliases` 无边界 | 归一化 + 英文/数字词边界；Tom 不再命中 Tomcat |
| B3 kind 过滤边界 | `exact=ambiguous` 即使过滤后单候选也保持 ambiguous |
| N6 entities 为空放行 | 观察引用校验要求 store 存在 |

新增测试：`test/review-followup.test.mjs`（11 项）；全量 29 个入口通过。

仍未修复（低危/架构）：
- L1/L3/L4/L5/L6/L7；
- `findByName` 多别名仍静默取第一个（C1 剩余）；
- H1 同类旧入口 `characterIdOf`、boundary 工厂可伪造；
- 文档若干处（D1–D13）需要随版本同步。

---

## v3.3.5：最终复核新缺陷修复

| 复核项 | 修复 |
|---|---|
| N1「其实/其次/该怎么做」误触发 | 该只匹配「该患者/项目/人…」白名单；其排除「实/次」；「该患者」仍可 |
| N2 回填覆盖人工降权 | 回填条件从 `<0.85` 改为仅迁移默认值 `0.5` |
| N3 1.0 命中 10 | 含小数点的别名不在去标点文本里模糊命中 |
| N4 merged 患者读取侧 | `caseList`/`caseForPatient` 也沿 `merged_into` 解析到 active 目标 |

`review-followup` 增至 17 项；全量 29 个入口通过。
