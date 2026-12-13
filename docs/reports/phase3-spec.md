# DSH Brain Phase 3：角色认知主体、人格连续性与受控信息共享

**文档类型：** 技术团队开发执行规范
**阶段：** Phase 3
**前置阶段：** Phase 1 — Character Ownership & Memory Boundary；Phase 2 — Entity & Episode Continuity
**核心目标：** 让每个角色形成独立、连续、可演化的认知主体，并建立安全、可撤销、可审计的跨角色信息共享机制。
**实施原则：** 渐进式升级，不推倒重写现有记忆系统。

---

# 一、Phase 3 的核心定位

DSH Brain 的目标不是让多个角色使用不同的聊天人设，而是让每个角色成为一个拥有独立认知连续性的主体。

每个角色应该拥有自己的：

1. 人格基础与人格演化。
2. 观察记录。
3. 认识和判断。
4. 个人经历。
5. 长期记忆。
6. 情绪状态。
7. 与用户及其他实体的关系状态。
8. 对世界的理解和认知模型。
9. 自己形成的观点、偏好和经验。
10. 对其他角色的认知与合作关系。

Phase 3 要解决两个核心问题：

**问题一：角色如何形成独立的认知主体？**

角色不能只是读取历史聊天记录并生成回复。它需要能够基于自己的观察、经历、判断和反馈，逐步形成稳定的认知连续性。

**问题二：不同角色如何在保持独立性的同时进行信息共享？**

角色 A 可以在授权后向角色 B 提供某些信息，但不能因此把 A 的全部记忆、人格、经历和认知直接交给 B。

核心原则：

> 角色可以共享信息，但不能共享身份；可以交流经验，但不能继承经历；可以接受其他角色的观点，但必须保留自己的判断。

---

# 二、Phase 3 的前置条件

## 2.1 Phase 1 前置条件

- 所有记忆记录具有明确的角色归属。
- Boundary Engine 是统一权限入口。
- 无角色绑定时，不会默认读取其他角色记忆。
- 角色维度的数据淘汰和检索隔离有效。
- 人格、情绪及相关状态具有角色归属。
- 并发会话不会发生角色上下文串扰。
- Pending 消息写入和重放具有幂等性。

## 2.2 Phase 2 前置条件

- 实体具有稳定身份。
- 角色对实体的认知独立保存。
- Episode 与普通对话摘要明确区分。
- Episode 具有来源、时间和参与者。
- 不同事件可以独立管理。
- 实体歧义不会被强制合并。
- Patient、Case、Encounter 等领域对象能够正确区分（如果病例功能属于当前部署范围）。
- 实体和 Episode 查询受到角色边界约束。

## 2.3 前置阶段不完整时的处理

- 不得直接启用跨角色共享。
- 不得建立基于全局记忆表的角色认知。
- 不得将现有数据批量复制到所有角色。
- 可以先开发不涉及跨角色数据访问的独立人格和认知模块。
- 共享功能必须保持关闭，直到权限测试通过。

**Phase 3 不得绕过前两个阶段的安全边界。**

---

# 三、总体架构

1. Cognitive Profile：角色认知档案。
2. Persona Evolution：人格演化管理。
3. Belief Engine：观点与判断管理。
4. Observation Engine：观察记录管理。
5. Relationship Engine：关系状态管理。
6. Experience Integrator：经历整合。
7. Memory Access Grant：跨角色共享授权。
8. Knowledge Exchange：角色间信息交换。
9. Cognitive Context Composer：认知上下文组装。

模块职责必须分离。

## 3.1 Cognitive Profile

- 当前人格状态。
- 长期认知倾向。
- 稳定偏好。
- 重要观点。
- 已形成的判断。
- 重要经历摘要。
- 当前认知状态。
- 认知变化历史。

Cognitive Profile 是角色自己的认知结果，不是所有记忆的简单汇总。

## 3.2 Persona Evolution

区分：

- Persona Baseline
- Persona Traits
- Persona Observations
- Persona Changes

不能因为用户一次表达不满就永久改变人格。人格变化必须有依据、置信度和变化历史。

## 3.3 Belief Engine

区分：

- 用户明确表达的事实。
- 角色观察到的现象。
- 角色推断出的结论。
- 角色当前持有的观点。
- 已经被新证据修正的观点。

## 3.4 Observation Engine

观察来源：用户直接表达、对话行为、任务执行结果、外部数据、角色推断。
观察必须保留来源和时间；不能把模型推断伪装成用户确认。

## 3.5 Relationship Engine

角色与用户、其他角色、实体、项目的关系；必须属于具体角色，A 的信任不能复制给 B。

## 3.6 Experience Integrator

原始观察 → 经历记录 → 证据评估 → 认知更新 → 人格或关系状态更新。
不是每条消息都更新人格；不是每个 Episode 都形成长期观点；按重要性、重复程度、可靠性和时间衰减决定。

## 3.7 Memory Access Grant

必须与普通检索权限分离；不能默认允许互相读取。

## 3.8 Knowledge Exchange

共享不是直接读取源角色数据库；接收角色获得带来源标记的独立知识，而不是继承私人记忆。

---

# 四、角色认知主体模型

| 概念 | 定义 | 是否跨角色自动共享 |
|---|---|---|
| Memory | 角色保存的记忆 | 否 |
| Observation | 角色观察到的事实或现象 | 否 |
| Experience | 角色亲历的事件 | 否 |
| Belief | 角色形成的观点和判断 | 否 |
| Persona | 角色的人格特征 | 否 |
| Mood | 角色的情绪状态 | 否 |
| Relationship | 角色与对象的关系状态 | 否 |
| Shared Knowledge | 经授权接收的信息 | 仅按授权范围 |
| Public Knowledge | 系统允许公开访问的知识 | 按系统规则 |

**Experience 和 Shared Knowledge 是两种不同的数据。**

B 可以知道“A 曾处理过类似问题并总结出经验”，但不能记录为“我曾处理过”。正确表达：来源角色 A、接收角色 B、信息类型共享经验、是否亲历否、是否形成自己的判断待 B 独立评估。

---

# 五、数据模型

## 5.1 Cognitive Profile

字段：profile_id、character_id、profile_version、cognitive_summary、updated_at。
UNIQUE(character_id)。不能全局 Profile 动态切换显示。

## 5.2 Persona Baseline

character_id、baseline_traits、identity_description、core_values、created_at、updated_at。
普通经历不能直接覆盖 Baseline；核心人格调整需配置/受控人工操作。

## 5.3 Persona Traits

trait_id、character_id、trait_key、trait_value、confidence、evidence_count、last_evidence_at、updated_at。
特征变化必须保留历史。

## 5.4 Persona Changes

change_id、character_id、trait_key、old_value、new_value、reason、evidence_refs、confidence、created_at。
用于审计人格变化原因。

## 5.5 Observations

observation_id、character_id、entity_id、episode_id、observation_type、content、source_type、source_id、confidence、observed_at、created_at。
必须保留来源。

## 5.6 Beliefs

belief_id、character_id、subject_type、subject_id、proposition、confidence、status（active/challenged/revised/superseded）、evidence_refs、created_at、updated_at。
同一角色同一对象可有多个维度观点，不压成一个结论。

## 5.7 Relationships

relationship_id、character_id、target_type、target_id、relationship_type、state、confidence、updated_at。
UNIQUE(character_id, target_type, target_id, relationship_type)。

## 5.8 Relationship History

history_id、relationship_id、character_id、old_state、new_state、reason、evidence_refs、created_at。
不能只覆盖当前状态。

## 5.9 Memory Access Grants

grant_id、owner_character_id、recipient_character_id、resource_type、resource_id、scope、permission（read/receive/reference）、status（active/revoked/expired）、granted_by、created_at、expires_at、revoked_at。

必须支持：单条记忆授权、Episode 授权、实体指定信息授权、指定类型摘要授权、有期限授权、主动撤销。

默认不允许：全角色共享、所有历史记忆共享、自动继承未来新增记忆、一次授权扩大到其他资源。

## 5.10 Shared Knowledge

shared_knowledge_id、recipient_character_id、source_character_id、source_resource_type、source_resource_id、grant_id、content、provenance、received_at、status（active/revoked/expired）、confidence。
接收角色可基于它形成自己的 Belief，但不能自动转化为自己的 Experience。

---

# 六、跨角色信息共享机制（最高优先级安全模块）

## 6.1 授权原则

1. 明确信息所有者。
2. 明确接收者。
3. 明确共享资源。
4. 明确共享范围。
5. 明确权限类型。
6. 可追踪授权来源。
7. 可撤销授权状态。

默认拒绝。无授权时 Knowledge Exchange 不得返回源角色私人数据。

## 6.2 授权范围

single_resource、episode_summary、entity_facts、selected_observations、curated_summary。

初期不开放：all_memory、all_episodes、full_cognitive_profile、all_relationships、unrestricted_future_memory。

## 6.3 授权生命周期

Pending → Active → Revoked / Expired。未生效授权不能参与检索；撤销后立即拒绝。

## 6.4 授权撤销

- 原始源角色记忆不受影响。
- 接收角色不再能读取源资源。
- 相关缓存必须失效。
- 尚未完成的共享任务重新检查授权。
- 共享知识标记 revoked 或不可继续引用。
- 保留必要审计。
- 区分访问授权撤销、已接收共享知识撤销、已形成观点是否重新评估。
- 撤销不应自动删除接收角色其他经历/观点。

## 6.5 共享内容处理

源资源 → 授权检查 → 内容筛选 → 脱敏/范围限制 → Shared Knowledge → 接收角色独立评估。

必须保留：来源角色、原始资源、发生时间、共享时间、原始置信度、授权范围、是否为原始观察/推断/观点。

---

# 七、角色独立认知形成机制

建议流程：

1. 接收消息。
2. 确定当前角色身份。
3. 获取访问边界。
4. 提取 Observation。
5. 关联 Entity/Episode。
6. 判断是否形成 Belief。
7. 判断是否更新 Relationship。
8. 判断是否达到人格特征更新条件。
9. 写入认知变化历史。
10. 更新 Cognitive Profile。
11. 重新组装上下文。

## 7.1 观察与观点必须分离

用户说“最近工作压力大” = 用户明确表达；角色推断“可能需要更谨慎安排任务” = 观点，不是用户确认。必须保留来源类型。

## 7.2 观点更新

冲突时不删除旧观点；记录新证据、调整置信度、必要时 challenged、形成新观点保留版本和来源。不能仅因模型随机输出改变长期认知。

## 7.3 人格演化

考虑：证据数量、可靠性、时间跨度、重复模式、反向证据、是否稳定人格、是否来自角色自己的经历。

分类：稳定特征（价值观/核心身份/基本性格，严格更新）、可演化特征（沟通偏好/合作方式/风险倾向/表达习惯，可逐渐调整）、临时状态（疲劳/兴奋/焦虑/短期情绪，不得转化稳定人格）。

---

# 八、情绪和关系连续性

## 8.1 情绪状态

区分：当前情绪、变化历史、触发原因、持续时间、影响程度、恢复过程。情绪属于角色，不是全局会话状态。不能因用户对 A 不满就让 B 继承。

## 8.2 关系状态

熟悉、信任、合作稳定性、对对象理解程度；必须区分对用户和对其他角色。

## 8.3 情绪和人格边界

一次情绪变化不能改写人格；一次冲突不能永久降低信任；关系更新按事件重要性和长期证据。

---

# 九、Context Composer 升级

组装顺序：

1. 当前角色身份。
2. 角色核心人格。
3. 当前情绪。
4. 与用户关系状态。
5. 当前消息相关实体。
6. 角色对这些实体的认知。
7. 当前 Episode。
8. 相关 Observation。
9. 相关 Belief。
10. 被授权接收的 Shared Knowledge。
11. 当前任务所需的其他记忆。

每条信息必须保留来源标签：

- SELF_MEMORY
- SELF_OBSERVATION
- SELF_EXPERIENCE
- SELF_BELIEF
- SHARED_KNOWLEDGE
- PUBLIC_KNOWLEDGE
- MODEL_INFERENCE

禁止全部合并为普通自然语言摘要导致来源/权限不可区分。

## 9.1 共享知识上下文约束

读取 Shared Knowledge 时必须：验证 grant 状态、资源范围、接收角色、过期/撤销、保留来源角色、不得伪装成亲历。

## 9.2 上下文预算

不能全部注入；按相关性、重要性、时间、可信度选择。
优先级：当前任务 > 当前实体/Episode > 当前角色相关经历 > 相关观点 > 相关共享知识 > 其他长期认知。

---

# 十、与现有代码的兼容要求

重点检查：src/boundary.js、db.js、memory.js、context.js、persona.js、mood.js、consolidator.js、collect.js、Entity Resolver、Episode Manager。

特别要求：

1. 不重复建已有功能表。
2. 不绕过 Boundary Engine。
3. 不把 access.js 的检索打分当权限判断。
4. 不使用模块级全局变量保存角色认知状态。
5. 不使用 session_id 单独作为多角色状态唯一键。
6. 不允许缺少 character_id 的新认知数据写入。
7. 不允许通过全局搜索接口绕过角色权限。
8. 不允许模型提示词成为唯一权限控制。
9. 不允许角色人格数据被其他角色直接读取。
10. 所有跨角色数据必须经过授权模块。

所有角色身份的数据键和缓存键必须考虑 character_id。并发请求使用 request-scoped context，不能用模块级可变状态保存当前角色。

---

# 十一、数据库与一致性要求

## 11.1 数据所有权

私人认知数据必须有 character_id；共享数据必须有 source_character_id、recipient_character_id、grant_id，不能只记录 recipient 丢失来源。

## 11.2 幂等性

同一 source_turn_id 重复处理不能：重复创建 Observation、Belief、重复更新关系、重复改变人格、重复产生共享记录。建议稳定来源唯一标识和幂等机制。

## 11.3 事务与恢复

创建授权、撤销授权、写入 Shared Knowledge、认知状态更新、人格变化记录、关系状态更新需要事务或可靠恢复流程。不能主状态更新而历史丢失。

## 11.4 审计

必须可追踪：谁创建授权、谁接收、共享了什么、范围、何时撤销、哪些认知由共享信息产生、哪些观点因新证据修改。

---

# 十二、API 和模块接口建议

- Cognitive Profile：get/update/rebuild。
- Observation：create/list/linkToEpisode。
- Belief：create/update/challenge/supersede。
- Persona：getBaseline/getTraits/propose/approve/apply。
- Relationship：get/update/listHistory。
- Access Grant：create/validate/revoke/list。
- Knowledge Exchange：requestShare/deliverShared/revokeShared/listShared。

所有读取接口必须使用可信访问上下文，不允许调用者随意指定其他角色 ID 获得权限。

---

# 十三、自动化测试与验收场景

## 13.1 认知主体隔离

A：A 长期交流形成观点/关系；B 不得获得 A 的观点、人格变化、情绪、关系、个人经历。
B：A/B 观察同一实体，可分别形成不同观点；一方变化不覆盖另一方。
C：同一实体在 A/B 认知空间有相同 entity_id，仍必须有独立认知记录。

## 13.2 人格演化

A：单次负面反馈不能永久改变稳定人格。
B：长期重复行为可形成可演化特征。
C：人格更新保留证据来源和变化历史。
D：人格基础配置不能被普通认知整合自动覆盖。

## 13.3 观点与事实区分

A：用户明确表达标记用户来源。
B：模型推断标记模型推断。
C：新证据与旧观点冲突不得静默覆盖。
D：角色可修正观点并保留历史。

## 13.4 跨角色授权

A：无授权 B 不得读 A 私人记忆。
B：A 授权 B 某 Episode 摘要后，B 只能读指定摘要。
C：B 不得因某 Episode 授权读 A 其他 Episode。
D：撤销后后续检索立即拒绝。
E：过期后拒绝。
F：B 不能修改请求参数 character_id 绕过。
G：授权不能自动覆盖未来新增记忆，除非明确范围/有效期。

## 13.5 共享知识与经历区分

A：B 可知道 A 经历，但不能记录为 B 亲历。
B：B 基于 A 分享形成观点，必须标记来源 Shared Knowledge。
C：撤销共享后 B 不得继续读源角色原始资源。
D：共享信息过期/纠错后，B 相关观点能进入重新评估。

## 13.6 并发与安全

A/B 同时更新认知档案；A 撤销时 B 正在读；同一共享请求重复执行；同一消息重复整合；缺角色绑定；不存在角色 ID；已撤销授权缓存；不同角色同时更新同一实体关系。所有测试必须验证实际数据库结果，而不只是函数返回值。

---

# 十四、实施计划

## 3.1 独立认知主体

交付：Cognitive Profile、Observation Engine、Belief Engine、观点与事实来源区分、角色认知上下文组装、认知更新历史。不开放跨角色共享。
验收：A/B 针对同一实体形成不同观察、观点、认知摘要。

## 3.2 人格与关系演化

交付：Persona Baseline/Traits/Changes、Relationship Engine/History、Mood 与长期人格边界、认知证据与人格变化关联。
验收：长期证据调整部分可演化特征/关系，同时保留稳定基础和变化历史。

## 3.3 受控跨角色授权

交付：Memory Access Grants、生命周期、授权范围、撤销和过期、Shared Knowledge、缓存失效、授权审计。
验收：未授权无法跨角色读；有限授权只能访问指定内容；撤销后不能继续读。

## 3.4 角色间知识交流

交付：Knowledge Exchange、来源/接收标记、共享可信度、接收角色独立评估、共享观点重新评估、Context Composer 完整升级。
验收：B 可吸收 A 知识形成自己的判断，但不会把 A 的经历、人格、关系当成自己的。

---

# 十五、性能和运行成本

不应每次请求重算全部人格、观点、关系。建议增量更新 Cognitive Profile、异步 Observation、Belief 只处理相关证据、Persona Changes 阈值生成、Relationship 增量、Shared Knowledge 独立索引、Composer 按任务召回。不引入大型知识图谱/分布式服务；优先 SQLite 和现有检索架构。

---

# 十六、明确不在 Phase 3 实现

1. 完整多智能体自主协作。
2. 角色间自动无限制共享。
3. 人格完全自主重写。
4. 无限制角色自我复制。
5. 自动把其他角色全部记忆导入当前角色。
6. 自动共享所有用户数据。
7. 以提示词代替访问控制。
8. 无限制后台认知循环。
9. 复杂外部知识图谱。
10. 不可审计的自动关系变更。

---

# 十七、交付物要求

1. 完整数据库 Schema 变更。
2. Migration 文件及旧数据兼容说明。
3. Cognitive Profile 设计说明。
4. Observation 和 Belief 模型说明。
5. Persona Evolution 处理流程。
6. Relationship Engine 设计说明。
7. Memory Access Grant 权限模型。
8. Shared Knowledge 数据流说明。
9. Boundary Engine 集成说明。
10. Context Composer 变化说明。
11. API 和模块接口说明。
12. 自动化测试报告。
13. 角色隔离测试结果。
14. 授权、撤销和过期测试结果。
15. 并发和幂等测试结果。
16. 性能及存储开销说明。
17. 数据迁移和回滚方案。

所有关键功能必须有代码和自动化测试作为证据。仅有设计文档、提示词或手工截图不能作为完整验收依据。

---

# 十八、最终验收标准

1. 每个角色都是独立认知主体（自己的观察、观点、经历、人格、关系）。
2. 人格具有连续性（不每次会话重生成，不因单次随机输出大幅改变）。
3. 角色能形成自己的判断（同一信息不同角色独立理解）。
4. 角色能修正认知（新证据可改变旧观点，但保留历史和来源）。
5. 角色之间可以受控共享信息（只有明确授权资源可被接收角色访问）。
6. 共享不等于继承（B 可学习 A 经验，但不能伪装亲身经历）。
7. 授权可以撤销（撤销后不能继续访问源资源，缓存/检索及时失效）。
8. 人格和关系保持独立（A 的人格、情绪、信任、关系不自动复制给 B）。
9. 所有认知可追溯（为什么形成观点、为什么改变人格、知识来自哪里）。
10. 权限边界始终成立（共享机制不能绕过 Phase 1 Boundary Engine）。

---

# 十九、最终产品目标

从“多个角色分别保存聊天记忆”升级为“多个具有独立人格、独立经历、独立认知和独立关系状态的认知主体，在明确权限下交流知识、分享经验、形成合作”。

最终：每个角色有自己的认知空间、经历、判断、观点变化、关系；角色间在授权范围内交流；交流不抹掉身份和认知差异。

最重要架构原则：

> 角色之间可以共享世界信息，但不能共享未经授权的私人记忆；可以学习彼此经验，但不能继承彼此经历；可以形成合作关系，但不能因此失去各自独立认知主体身份。
