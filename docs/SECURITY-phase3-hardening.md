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
