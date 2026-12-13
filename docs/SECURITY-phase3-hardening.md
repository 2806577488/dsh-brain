# Phase 3 安全修复：H1 Boundary 伪造 / H2 撤销后读取

**版本：** v3.3.1
**来源：** 独立审查报告（`_review/phase3-review.md`）的 H1、H2
**范围：** 只修这两个高危项；M1–M7 与 Phase 2 的 S1/S2 另行处理。

---

## H1：Boundary 可伪造

### 问题

`entityCharacterOf()` 在无 `sessionId` 时直接信任 `options.characterId`；
任意手工构造的 `boundary = { mode:'bound', characterId:'c-A', ... }` 也能通过
`boundaryResult()`。Phase 3 的全部 service 都走这个解析器，因此可读写任意角色，
并以任意角色 owner 创建授权。

### 修复

1. `src/boundary.js`：新增模块内 `WeakSet<object> trustedContexts`；
   `createAccessContext()` 的所有返回对象（bound/denied/degraded）都登记；
   导出 `isTrustedBoundary(context)`。
2. `src/memory.js`：`entityCharacterOf()` 校验 `isTrustedBoundary(options.boundary)`；
   **删除**显式 `characterId` 回退。
3. 身份来源只剩：
   - 由 `createAccessContext()` 生成、经 `boundaryFor()` 暴露的 boundary；
   - 会话绑定（`sessionId`）；
   - 单角色部署的 `self` 回退（多角色部署拒绝）。

### 兼容性

- 正常 `{ sessionId }` 路径不变；
- `memory.boundaryFor(sessionId)` 生成的对象仍可用；
- 任何依赖显式 `{ characterId }` 调用 Phase 2/3 memory API 的调用方会失效（仓库内无此类调用）。

---

## H2：撤销后 `sharedKnowledgeGet` 仍返回内容

### 问题

`sharedKnowledgeGet()` 只校验接收者，不校验 `shared.status` 与 grant；
撤销/过期后仍能读到完整 `content`，违反“已接收内容不可继续引用”的承诺。

### 修复

`sharedKnowledgeGet()` 现在要求：

1. `shared.recipientCharacterId === 当前角色`；
2. `shared.status === 'active'`（撤销/懒过期返回 null）；
3. `validateGrant()` 通过（grant active、接收者/资源匹配、未过期）。

`composeCognitiveContext()` 的 shared 循环也增加 `shared.status !== 'active'` 过滤。
审计用途仍可用 `sharedKnowledgeList()` 查看 revoked/expired 记录。

---

## 测试

新增 `test/phase3-5.test.mjs`（9 项）：

1. 显式 `characterId` 被拒绝（认知/观察/观点/授权/人格）；
2. 手工 boundary 对象被拒绝（读/写/Composer/授权）；
3. `boundaryFor()` 生成的可信上下文仍可用；
4. 正常 `sessionId` 路径不受影响；
5. active shared 可读；
6. 撤销 grant 后 get 返回 null，审计列表仍可见，Composer 不注入；
7. 接收角色撤销 shared 后 get 返回 null；
8. shared 过期后 get 返回 null；
9. 未绑定会话、跨角色仍拒绝。

全量 26 个入口串行通过。

---

## 仍未修复（明确记录）

- Phase 3 M1（重复撤销重复 challenge）、M2（Composer 懒过期）、M3（事务覆盖）、
  M4（证据覆盖）、M5（来源伪造）、M6（非法 expiresAt）、M7（reset 漏表）；
- Phase 2 S1/S2、M1/M4 等。

这些不在本次 H1/H2 范围内，按审查报告优先级另行处理。

---

## v3.3.2：Phase 3 M1–M7 / 低危项修复

| 编号 | 问题 | 修复 |
|---|---|---|
| M1 | 重复撤销重复 challenge | `reevaluateSharedBeliefs` 跳过已 challenged 且 refs 含 shared 的观点；memory 仅在 shared 由非 revoked 变为 revoked 时触发 |
| M2 | Composer 懒过期 / expired 列表查不到 | `listSharedKnowledge` 按 `rowToShared` 的动态状态过滤；Composer 跳过非 active |
| M3 | belief/relationship 主状态与历史不同事务 | memory 层用 `runTransaction` 包裹 belief 创建/更新/挑战/替代、关系 upsert |
| M4 | 重新评估覆盖 evidence_refs | `applyBeliefChange` 合并去重旧证据 |
| M5 | 共享来源可伪造 / observation 可标 shared | `beliefCreate` 校验 shared 属于当前接收者、active、grant 有效；`OBSERVATION_SOURCES` 删除 shared_knowledge |
| M6 | 非法 expiresAt 永不过期 / 过期 pending 可激活 | `createGrant` 校验可解析时间；`activateGrant` 过期即标 expired 并拒绝 |
| M7 | reset 漏删 assessments | reset 事务补 `DELETE FROM shared_knowledge_assessments` |
| L1 | 评估部分更新清空旧值 | 未传 confidence/note 时保留旧值 |
| L3 | 已撤销 shared 再交付返回非 null | 既有记录非 active 时返回 null |
| L4 | 非法初始 status 归一 active | 只接受 pending/active |
| L6 | observation 可挂不存在的实体/Episode | 写入前校验归属 |
| L7 | update 可直接进入/复活 superseded | superseded 只能经 `supersedeBelief`；不可复活 |

新增测试：`test/phase3-6.test.mjs`（14 项）；全量 27 个入口通过。
仍未修复：Phase 2 S1/S2/M1/M4 等（见 `_review/phase2-review.md`）。

---

## v3.3.4：复核跟进（M3/M5/M2/C24 等）

| 复核项 | 修复 |
|---|---|
| M3 reevaluate 半写 | `reevaluateSharedBeliefs` 每条 challenge 用 `inTransaction`；失败只回滚该条并记录，撤销/显式 re-evaluate 可重试补历史 |
| M3 重试不补 | 撤销路径不再因 `before.status==='revoked'` 跳过；reevaluate 自身幂等（已 challenged 且 refs 含 shared 则跳过） |
| M5 observation 改写 | 未知来源（含 `shared_knowledge`）直接拒绝，不再回退为 `user_said` |
| M5 来源不一致 | `sourceType='shared_knowledge'` 必须带 sharedKnowledgeId；反之带 id 必须标 shared |
| M5 交换路径 grant | `sharedKnowledgeAssess` / `knowledgeExchangeToBelief` 交付前校验 grant |
| M2 列表截断 | `listSharedKnowledge` 取全部候选再按动态状态过滤 |
| C24 过去 expiresAt | 创建即标 `expired`，不再短暂 active |
| C1 旧入口越权 | `entityApplyExtraction` 改用严格 `entityCharacterOf`；consolidator 传 sessionId |

新增测试：`test/review-followup.test.mjs`（11 项）；全量 29 个入口通过。

仍未修复（记录）：
- H1 同类旧入口的 `scopeFromOptions`/`characterIdOf`（Phase 1 事实路径）；
- `boundaryFor`/`createAccessContext` 同进程工厂可伪造（威胁模型待确认）；
- recipient 列表脱敏、唯一约束、ensureColumn 静默失败、entity_facts 角色过滤、
  reset 人格边界、审计列表 content、curated 幂等、统一时钟、测试缺口。

---

## v3.3.5：最终复核新缺陷修复

| 复核项 | 修复 |
|---|---|
| U13 `beliefUpdate` 只改 refs 被早退 | 早退条件纳入 refs 变化；新 refs 合并落库 |
| U14 `confidence:null` 被 clamp 0 | null 视为“未提供”，保留旧置信度 |
| U12 审计列表返回 content | 非 active 的 shared 在 `rowToShared` 中 content 置空 |
| N7 `LIMIT -1` 无界 | 候选上限 10000；极端数据需分页 |

仍未关闭：U1 旧读取入口（`scopeFromOptions`/`characterIdOf`/`recentTurns`）、
U2 boundary 工厂暴露、U8 唯一约束、U9 迁移极端失败、U10 entity_facts、
U11 reset 人格边界、U15 recipient 存在性、U3 统一时钟等。
