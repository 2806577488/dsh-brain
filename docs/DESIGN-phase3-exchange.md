# DESIGN：Phase 3.4 角色间知识交流与 Context Composer

**版本：** v3.3.0（schema 14 增量）
**前置：** 3.1 认知主体、3.2 人格/关系、3.3 授权/共享
**范围：** 独立评估、共享知识转观点、重新评估、上下文组装。
**不做：** 无限制自动共享、角色人格自主重写、跨角色经历继承。

---

## 1. 原则

> 角色可以学习彼此的**经验总结**，但不能把对方的**经历**写成自己的经历；
> 可以接受对方的观点，但必须形成自己的判断。

- 共享内容 → 接收角色 `belief(source_type='shared_knowledge')`；
- 禁止写入接收角色的 `observations`（作为亲历）、`episodes`（作为亲历事件）、
  `persona_baseline`；
- 接收角色可以评估（accepted / questioned / rejected），也可以形成多个不同观点；
- 撤销/过期/纠错后，相关 belief 进入 `challenged`，保留历史，不静默删除。

---

## 2. 数据模型（增量）

```sql
beliefs: + source_type TEXT NOT NULL DEFAULT 'self_inference'
         + shared_knowledge_id TEXT
shared_knowledge_assessments(
  assessment_id, shared_knowledge_id, recipient_character_id,
  assessment, confidence, note, created_at, updated_at,
  UNIQUE(recipient_character_id, shared_knowledge_id)
)
```

`source_type`：`self_inference / self_observation / shared_knowledge / user_stated`。

---

## 3. 知识交流流程

```text
shared_knowledge（3.3 交付）
   → assessSharedKnowledge（接收角色独立评估）
   → knowledgeExchangeToBelief（形成自己的 belief，来源标记 shared_knowledge）
   → 撤销/过期/纠错 → reevaluate → belief.status=challenged
```

- 评估与观点分离：评估只是对共享内容的判断；观点必须由接收角色自己形成；
- 同一共享知识可以形成多个不同 proposition 的观点；
- 共享知识不能成为 `observation`（亲历）或 Episode 参与者；
- 重新评估写 `belief_changes`，原因如 `grant-revoked / shared-revoked / expired /
  manual-reevaluation`。

---

## 4. 自动重新评估

- owner 撤销 grant：3.3 已级联 shared revoked；memory 层再触发接收角色相关
  belief 的 challenge；
- 接收角色主动撤销 shared：同样触发；
- 过期：`sharedKnowledgeList` 动态返回 expired；显式 `sharedKnowledgeReevaluate`
  触发；Context Composer 不注入 expired/revoked；
- 纠错（未来）：可调用 reevaluate 并附 reason，不删除旧观点。

---

## 5. Context Composer（3.4 版）

`memory.composeCognitiveContext({sessionId|boundary, entityId?, episodeId?, limit})`
返回结构化上下文，每段带来源标签：

| 段 | 来源标签 |
|---|---|
| profile | `SELF_PROFILE` |
| persona（traits + baseline） | `SELF_PERSONA` |
| mood | `SELF_MOOD` |
| relationships | `SELF_RELATIONSHIP` |
| entity | `ENTITY` |
| episode | `SELF_EPISODE` |
| observations | `SELF_OBSERVATION` |
| beliefs | `SELF_BELIEF` |
| sharedKnowledge | `SHARED_KNOWLEDGE`（附评估） |

- 共享知识再次校验 grant（active、接收者、资源、未过期），不满足则不注入；
- 不拼接自然语言、不合并来源；prompt 接入由调用方按标签选择；
- 所有数据按当前 Boundary 角色读取。

---

## 6. 测试映射（`test/phase3-4.test.mjs`，10 项）

| # | 覆盖 |
|---|---|
| 1 | 共享知识评估（幂等更新） |
| 2 | 形成接收角色 belief，来源 shared_knowledge |
| 3 | 不写成亲历观察/Episode |
| 4 | Composer 来源标签 + 共享知识评估 |
| 5 | Composer A/B 隔离 |
| 6 | 撤销 grant → belief challenged + 历史原因 |
| 7 | 接收角色撤销 shared → 重新评估 |
| 8 | 过期 → 重新评估 |
| 9 | C 不能评估/转化 B 的共享知识 |
| 10 | 未绑定会话拒绝 |

---

## 7. Phase 3 完成边界

已具备：独立认知、人格/关系演化、受控授权、共享知识、知识交流、结构化上下文。
未实现（明确排除）：多智能体自主协作、无限制自动共享、人格自主重写、
无限制后台认知循环、外部知识图谱。

后续若接入 prompt，必须按来源标签注入，且每次读取 shared 时重新校验 grant。
