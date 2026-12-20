# DESIGN：Phase 3.3 受控跨角色授权与 Shared Knowledge

**版本：** v3.2.0（schema 14 增量）
**前置：** Phase 3.1 认知主体、3.2 人格/关系
**范围：** Memory Access Grants、授权生命周期、撤销/过期、Shared Knowledge。
**不做：** Knowledge Exchange 的自动评估与 Context Composer 接入（3.4）。

---

## 1. 授权模型

```sql
memory_access_grants(
  grant_id, owner_character_id, recipient_character_id,
  resource_type, resource_id, scope, permission,
  status, granted_by, created_at, expires_at, revoked_at, metadata
)
shared_knowledge(
  shared_knowledge_id, recipient_character_id, source_character_id,
  source_resource_type, source_resource_id, grant_id,
  content, provenance, received_at, status, confidence, revoked_at, expires_at
)
```

**授权与普通检索分离**：访问授权不是记忆查询的副产物；没有 grant，B 不能读取 A 的任何私人资源。

---

## 2. 范围

| scope | 资源类型 | 说明 |
|---|---|---|
| `single_resource` | memory_fact / episode / observation / entity / continuity_record | 单条资源 |
| `episode_summary` | episode | 指定 Episode 的摘要 |
| `entity_facts` | entity | 指定实体的部分事实 |
| `selected_observations` | observation | 指定观察 |
| `curated_summary` | curated | 经整理摘要（v3.4.0 起可交付，内容在授权时固化到 `metadata.content`） |

**禁止**：`all_memory / all_episodes / full_cognitive_profile / all_relationships / unrestricted_future_memory`。

授权不是"未来自动覆盖"：只绑定创建时的 `resource_id`；之后新增的资源不会被旧 grant 纳入。

---

## 3. 生命周期

```text
pending → active → revoked
              ↘ expired（到期后校验时懒更新）
```

- 创建一律 `pending`；`active` 只能由宿主签发的短期票据经 `approveGrant` 产生
  （owner 不能自批，模型不能批准）；
- `validateGrant` 校验：存在、active、接收者匹配、资源类型/ID 匹配、未过期；
- 未生效/已撤销/已过期 → 交付立即拒绝。

---

## 4. 撤销

- 只有 owner 可以撤销；
- 事务内：grant → `revoked`，关联 `shared_knowledge` → `revoked`；
- 已接收内容不删除（审计保留），但不可再继续引用；
- 接收角色也可主动撤销自己收到的 shared_knowledge（不影响源 grant）。

---

## 5. Shared Knowledge

- 交付时复制内容快照，不返回源数据库引用；
- 保留 `source_character_id / source_resource_type / source_resource_id / grant_id / received_at / confidence`；
- `provenance` JSON 记录 scope、permission、来源；
- 同一 grant + 资源幂等，不重复写入；
- 接收角色可以基于 shared_knowledge 形成自己的 `belief`，但不能写成 `observation(experience)` 或 Episode 参与者（3.4 约束）。

内容筛选（memory 层）：

| 资源 | 交付内容 |
|---|---|
| memory_fact | `[事实/用户或自我] 文本` |
| episode | `[经历] 标题：摘要（时间范围）` |
| observation | `[观察] 内容（类型/来源）` |
| entity | `[实体] 名称（类型）；要点` |

---

## 6. 边界

memory 层包装：

```text
accessGrantCreate / List / Activate / Revoke
sharedKnowledgeDeliver / List / Get / Revoke
```

- owner 固定为当前 Boundary 角色；资源必须属于 owner；
- recipient 显式指定，但读取/交付只能用当前角色（不能伪造 recipient）；
- 未绑定/跨角色：创建/交付/读取拒绝；
- 不使用模块级可变状态保存当前角色。

---

## 7. 测试映射（`test/phase3-3.test.mjs`，13 项）

| # | 覆盖 |
|---|---|
| 1 | 无授权拒绝 |
| 2 | 单事实授权交付 + 来源标记 |
| 3 | 授权不能扩大 |
| 4 | Episode 摘要授权 |
| 5 | 观察授权 |
| 6 | 撤销后拒绝 + 已交付 revoked |
| 7 | 过期拒绝 + expired |
| 8 | Pending → Active |
| 9 | 接收者校验（B 不能用 C 的授权） |
| 10 | 越权撤销/创建 |
| 11 | 未来记忆不自动共享 |
| 12 | 接收端撤销共享知识 |
| 13 | 未绑定拒绝 |

---

## 8. 审批密钥与公共知识写入（v3.8.1）

### 8.1 密钥注入

审批票据（`issueApprovalTicket`）与公共知识写入票据（`issuePublicKnowledgeTicket`）共用同一密钥，
解析顺序（高 → 低）：

1. 插件 config `approvalKey`（宿主注入，`memory.js` 在创建服务时转发 `configureApprovalKey`）；
2. 环境变量 `DSH_BRAIN_APPROVAL_KEY`；
3. 环境变量 `DSH_BRAIN_APPROVAL_KEY_FILE` 指向的密钥文件内容。

三者都没有时：票据签不出、授权永久 `pending`（fail-closed），启动日志写
`approval-key-missing` 并给出配置提示；配置成功时写 `approval-key-ready`（只报来源，不报密钥）。
生产部署必须显式配置，否则跨角色共享不可用。

### 8.2 公共知识写入

`memory.publicKnowledgePut(input, { approval })` 要求宿主签发的公共知识票据（域 + 标题 + 正文绑定、
5 分钟 TTL、HMAC）；无票据写入被拒绝（`public-knowledge-write-rejected` 日志），
模型只能提出请求，不能直接向所有角色注入全局知识。

v3.8.8（S5）起，票据签名覆盖正文的 SHA-256（`contentHash`，与 store 相同的 trim 归一化）：
`issuePublicKnowledgeTicket` 必须带 `content`，有效期内换正文、换域或换标题都不能复用同一张票据。

### 8.3 唯一约束

`shared_knowledge` 的 `(recipient_character_id, source_character_id, source_resource_type, source_resource_id)` 部分唯一索引
（`source_resource_id IS NOT NULL`；v3.8.8 / S9 起替代旧的 `(grant_id, …)` 键）。
同一接收者 + 同一来源角色 + 同一资源只保留一条共享快照（不同 owner 的同名资源 id 不合并）：

- 同一 grant 重复交付幂等；已撤销/过期的同一 grant 交付返回 null（不复活接收者已拒绝的共享）；
- 同一事项的新授权重新交付时复用同一条快照，并绑定到当前覆盖该资源的、有效期最晚的 active grant
  （同到期时间选最新创建）；撤销当前绑定的 grant 时，若还有其它有效 grant 则换绑继续有效，
  否则 `shared_knowledge` 标记 revoked；
- 旧库打开时先合并重复行（优先保留仍有效、最新的快照），把被合并行的评估与观点引用迁到保留行，
  再建新索引；并发交付由唯一索引兜底，冲突时读回既有行保持幂等；
- `curated_summary`（`source_resource_id IS NULL`）仍按 grant 固化各自摘要，不参与该唯一性。

---

## 9. 为 3.4 预留（已完成）

- Knowledge Exchange 在 shared_knowledge 之上做独立评估：接收角色生成自己的 belief；
- 共享内容不能写成接收角色的 experience/observation；
- Context Composer 读取 shared_knowledge 时必须再次校验 grant 状态（撤销/过期）；
- 共享知识过期或被纠错 → 标记并进入重新评估流程。

---

## 10. 角色存在性与认知接线（v3.8.1）

- `setCharacter` 校验 `characters` 表：角色不存在 → 返回 `null` 并写
  `session-character-rejected` 日志；`characters` 表为空（还没有任何角色卡）时保留
  单角色初始部署的兼容性；
- `cognitiveIngest` 第 5 步接线：观察自动关联唯一命中的实体与同批整理的 Episode；
- `persona.collect` 接入 `shouldUpdatePersona` 证据门槛：首次快照直接放行，之后需
  「至少 2 条证据且时间跨度 ≥1 天」，未满足只累计证据、不改写人格；
- `cognition.createObservation` 在 store 层校验实体/Episode 归属，杜绝越权挂接。
