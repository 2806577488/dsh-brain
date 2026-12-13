# Phase 3 独立审查报告（v3）

**审查对象：** DSH Brain 3.8.0（`dsh-brain-main`；声明基线 commit 5a91e2f，本机无 git，无法校验 commit，版本以 `package.json` 3.8.0 + `CHANGELOG.md` v3.8.0 为准）
**审查基准：** `_review/phase3-spec.md`（Phase 3 执行规范）、`docs/ARCHITECTURE-unified.md`（统一架构基线）
**审查方式：** 源码逐条对照 + 全量测试实跑 + 自写独立验证脚本直接查 DB（不复用仓库断言）
**Node：** v24.22.3（`DSH NEXT\resources\runtime\x64\primary-runtime\dependencies\node\bin\node.exe`）

**产物：**
- 全量测试日志：`_review/v3-full-*.log`（40 个入口，TOTAL_FAIL=0）
- 独立验证脚本：`_review/verify-phase3-v3.mjs`（56 项，50 PASS / 3 缺口 / 3 信息）
- 独立验证结果：`_review/phase3-verify-v3.json`
- 脚本原始输出：`_review/v3-verify.out.log`

---

## 0. 结论摘要

| # | 审查重点 | 判定 | 一句话 |
|---|---|---|---|
| 1 | Composer 标签/预算/PUBLIC_KNOWLEDGE/实体认知/continuity；无 record 不注入 | **满足** | 全部接入运行时 prompt；标签、行级预算、域隔离、无 record 不注入均有实测 |
| 2 | Experience Integrator 第 5/8 步、观察 Entity/Episode 关联、人格阈值 | **部分满足** | 观察/观点/关系/档案有自动链路，但第 5 步（关联 Entity/Episode）与第 8 步（人格阈值）只有 API/纯函数，**生产链路未调用** |
| 3 | 授权：HMAC 票据不可伪造、create pending、票据绑定 grant/过期、模型绕过 | **部分满足** | 机制正确且实测有效；但密钥置于 `process.env` 且签发函数对外导出，**同进程/有 shell 的模型可自签**；生产未配置密钥时授权永久 pending |
| 4 | 不存在角色 ID 是否仍可写；API rebuild/validate/requestShare | **不满足（角色校验）** / **满足（API）** | `setCharacter` 不校验 `characters` 表，不存在角色 ID **仍可写认知数据**（实测）；规范第十二节 API 齐全 |
| 5 | Public Knowledge 域策略/性能证据/并发测试 | **部分满足** | 域策略与性能证据充分（实测一致）；**无跨进程并发测试**，`shared_knowledge` 缺唯一约束，公共知识写入无审批主体 |

**总判定：** Phase 3 的主体实现（认知主体、人格/关系、授权/共享、Composer）与规范高度一致，测试覆盖充分；残余集中在
「自动链路未接线（第 5/8 步）」「角色 ID 存在性校验缺失」「票据密钥的信任根」「并发/跨进程」「公共知识写入权限」五处。
未发现“提示词当权限”“跨角色直接读源库”“共享内容伪装亲历”等规范明令禁止的实现。

---

## 1. 实跑证据

### 1.1 全量测试

```
PASS access-auto / access-shadow / access / case / character / competence / confidence / e2e
PASS entity / felt-regression / felt / fixes / grant-ticket / isolation / mood-fix-check
PASS phase1 / phase2-1..2-5 / phase2-generic
PASS phase3-1 / phase3-2 / phase3-3 / phase3-4 / phase3-5 / phase3-6 / phase3-public / phase3-spec
PASS phase4-1 / phase4-2 / phase4-3 / phase4-context / phase4-resolver
PASS review-followup / role / scope / smoke
TOTAL_FAIL=0   （40 个入口）
```

Phase 3 专项断言数（实跑日志）：

| 测试 | 实跑 ok 数 | 文档记载 | 差异 |
|---|---:|---:|---|
| phase3-1 | 11 | 11 | — |
| phase3-2 | 11 | 11 | — |
| phase3-3 | **15** | 13 | 文档未更新（新增审批主体 2 项） |
| phase3-4 | 10 | 10 | — |
| phase3-5 | 9 | 9 | — |
| phase3-6 | 14 | 14 | — |
| phase3-public | 10 | 10 | — |
| phase3-spec | **18** | 7/11/17（多版残留） | 文档未更新 |

### 1.2 独立验证（`_review/verify-phase3-v3.mjs`，直接查 DB）

56 项：**50 PASS，3 FAIL（均为缺口探测），3 INFO**。FAIL 项：

| ID | 断言 | 实际结果 |
|---|---|---|
| ISO-06 | `cognition.createObservation` 直接带他人 `entityId` 是否落库 | **落库**（`observations.entity_id` = 他人实体 id）→ store 层无归属校验 |
| ROLE-01b | 不存在角色 ID 不能写认知档案 | **可写**（`cognitive_profiles.character_id='c-ghost'`，`characters` 表无此角色） |
| CON-04 | `shared_knowledge` 有 `(grant_id, resource)` 唯一约束 | **无**（只有普通索引） |

> 说明：3 项 INFO 中有 2 项是同 ID 测试的占位记录（AUTH-08、CON-03 各自紧跟一条正式断言），
> 另 1 项 ROLE-01 是“不存在角色 ID”的行为记录（其判定由 ROLE-01b 承担）。占位项不计入通过/失败。

---

## 2. 重点 1：Composer 标签 / 预算 / PUBLIC_KNOWLEDGE / 实体认知 / continuity

### 2.1 判定：满足（1 项行为说明）

| 子项 | 规范要求 | 实现 | 实测 |
|---|---|---|---|
| 来源标签 | §9：SELF_MEMORY / SELF_OBSERVATION / SELF_EXPERIENCE / SELF_BELIEF / SHARED_KNOWLEDGE / PUBLIC_KNOWLEDGE / MODEL_INFERENCE | `src/context.js:314-402` 逐行渲染；`src/memory.js:5144-5162` 组装时打标 | CMP-01/04/07 PASS；`[SELF_OBSERVATION] [SELF_MEMORY] [MODEL_INFERENCE] [SHARED_KNOWLEDGE] [PUBLIC_KNOWLEDGE]` 均出现 |
| 共享知识不得伪装亲历 | §4、§9.1 | shared 只进 `beliefs(source_type=shared_knowledge)`；`observations` 白名单移除 shared 来源（`src/cognition.js:16-23`） | EXC-02/03 PASS；B 的 observations=0 |
| 预算 | §9.2 不能全注入 | `COGNITIVE_BUDGET=1000` / `COGNITIVE_MAX_LINES=16`（`src/context.js:255-258`）；8 档软上限（`:268-279`）；**行级装箱**两遍（`:405-430`），不切半句 | CMP-06 PASS（300 字符预算下每行都带标签、无半句） |
| 优先级 | 当前任务 > 实体/Episode > 角色经历 > 观点 > 共享 > 长期 | 渲染顺序与 `COGNITIVE_GROUPS` 一致；预算不足先整档丢 PUBLIC/SHARED/长期 | CMP-06 中 PUBLIC_KNOWLEDGE 被整档丢弃；观察/档案保留 |
| PUBLIC_KNOWLEDGE | §9 第 10 项 | `memory.js:5130-5140` 显式域读取（默认 `general`）→ `context.js:400-402` | CMP-07 PASS；非默认域不注入（CMP-10 PASS） |
| 实体认知 | §9 第 6 项“角色对这些实体的认知” | `memory.js:5091-5094` 用 `entities().profile(entityId,{characterId})` | CMP-08 PASS；传他人 entityId 不返回（CMP-09 PASS） |
| continuity | §7（Phase 4 顺序）不猜最近事项 | 仅显式 `recordId` 或 resolver“matched 且唯一”（`src/context.js:958-979`）；`memory.js:5099-5101` 无 recordId 不加载 | CMP-02/05 PASS |

### 2.2 行为说明（非缺陷，需产品确认）

- **continuity 自动解析默认开启**：`src/context.js:964` 判断 `config.continuityAutoResolve !== false`，而该键**未在 `src/config.js` 或任何配置默认值中定义**（全仓仅此一处引用）。效果：不传 `recordId` 时，只要 resolver 返回 `status='matched'` 且唯一命中，就会隐式加载该事项。这符合“不猜最近事项”（不按最近活动补），但**没有配置开关可关闭**，与“无 record 不注入”的最严格读法存在差异。建议在 config 暴露该键并写默认值。

---

## 3. 重点 2：Experience Integrator 第 5/8 步、观察关联、人格阈值

### 3.1 判定：部分满足（核心缺口：第 5 步、第 8 步未接线）

规范 §7 的 11 步流程，实际接线情况：

| 步骤 | 状态 | 证据 |
|---|---|---|
| 1 接收消息 | ✅ | `src/consolidator.js:642-644` 轮次整理后调 `memory.cognitiveIngest` |
| 2 确定角色身份 | ✅ | `memory.js:5069` `entityCharacterOf(options)`（Boundary） |
| 3 获取访问边界 | ✅ | 同上；未绑定/拒绝时返回 0 值 |
| 4 提取 Observation | ✅ | `memory.js:5005-5013`（`sourceType='user_said'`，幂等 `sourceTurnId`） |
| **5 关联 Entity/Episode** | ❌ **未接线** | `cognitiveIngest` 不传 `entityId/episodeId`；`memory.observationLink`（`memory.js:4301-4312`）与 `cognition.linkObservation`（`cognition.js:355-375`）**只有定义、只有测试调用**（全仓 grep 无生产调用） |
| 6 判断是否形成 Belief | ⚠️ 规则化 | `memory.js:5016-5029` 固定 `confidence=0.45`，规则 `beliefCandidatesOf` |
| 7 判断是否更新 Relationship | ⚠️ 规则化 | `memory.js:5030-5050` 每次熟悉度 +0.01（带 `sourceTurnId` 幂等） |
| **8 判断是否达到人格特征更新条件** | ❌ **未接入** | `shouldUpdatePersona`（`cognition.js:52-86`）**只被测试调用**；生产自动路径 `persona.collect`（`persona.js:384-438`）直接 `writeTraits` 并写 `status='applied', reason='auto-collect'`（`persona.js:314-344`），无证据条数/时间跨度/反向证据门槛 |
| 9 写入认知变化历史 | ✅ | `belief_changes`（`cognition.js:134-139`）、`persona_changes`（`persona.js:315-318`） |
| 10 更新 Cognitive Profile | ✅ | `memory.js:5053-5061` |
| 11 重新组装上下文 | ✅ | `context.js:986-1001` |

### 3.2 观察 Entity/Episode 关联

- API 层**归属校验正确**：`cognition.linkObservation` 校验 observation/entity/episode 三者都属于当前角色（`cognition.js:355-375`），实测 ISO-05 PASS（挂接他人实体返回 null）。
- **但 store 层创建缺口**：`cognition.createObservation`（`cognition.js:252-300`）**不校验 `entityId/episodeId` 归属**，实测 ISO-06 FAIL——直接调用 store 可把观察挂到他人实体。memory 层有校验（`memory.js:4277-4284`），因此经 service 的路径安全；一旦将来 consolidator 在 store 层接线（正是第 5 步要做的），必须补校验。
- 结论：关联能力“可用但未用”，且 store 层留了一个将来的越权入口。

### 3.3 人格阈值

- 纯函数 `shouldUpdatePersona` 逻辑正确（单次证据/短跨度/稳定特征/反向证据 → false），测试 8 项断言（phase3-spec #P3-09）全过。
- **但生产没有任何地方调用它**；`persona.collect` 的自动演化没有“证据数量 ≥2 且时间跨度 ≥1 天”的门槛，只有“小幅步长（0.02–0.05）+ 每日回归基线 + 写历史”作为事实上的保护。规范 §7.3 明确要求“考虑证据数量、可靠性、时间跨度、重复模式”后再更新人格。→ **判定：部分满足**，属需要补接线的残余。

---

## 4. 重点 3：授权（HMAC 票据 / pending / 绑定 / 过期 / 绕过）

### 4.1 判定：部分满足（机制正确；信任根有明确残余）

#### 4.1.1 已实测通过的部分

| 断言 | 结果 | 证据 |
|---|---|---|
| create 一律 pending（传 `status:'active'` 也 pending） | PASS | AUTH-01；`sharing.js:307-329` |
| store 层直调传 `approverKind/approvedBy` 不能自批 | PASS | AUTH-02 |
| 无票据 approve 拒绝，DB 仍 pending | PASS | AUTH-03 |
| 错 key / 随机签名 / 缺签名票据拒绝 | PASS | AUTH-04（`sharing.js:67-84` timingSafeEqual） |
| `approverKind='model'` 拒绝 | PASS | AUTH-05；`sharing.js:398` |
| owner 自批拒绝 | PASS | AUTH-06；`sharing.js:401` |
| 票据绑定具体 grant（跨 grant 无效） | PASS | AUTH-07 |
| 过期票据拒绝；TTL 夹在 5 分钟 | PASS | AUTH-08；`sharing.js:57,73` |
| 正确票据 → active 且 `granted_by`=真实审批主体 | PASS | AUTH-09 |
| revoke 后 approve/validate/deliver 全拒绝 | PASS | AUTH-10；`sharing.js:448-470` |
| 过期 pending 不能批准；过期 active 不能交付 | PASS | AUTH-11；`sharing.js:406-414,494-498` |
| B 不能为 A 建授权 / 无票据批准 / 撤销 A 的授权 | PASS | AUTH-12 |
| A 不能把不存在/他人资源授权给 C | PASS | AUTH-13；`memory.js:4491-4504` |
| 禁止 `all_*` / `unrestricted_future_memory` | PASS | AUTH-14；`sharing.js:25-31,292-296` |
| 模型不能仅靠 API 参数绕过（无第二写 active 路径） | PASS | 全仓 `status='active'` 写入只经 `updateGrantApproval`（`sharing.js:140-142`） |

#### 4.1.2 残余（按严重度）

**R-A1（高）票据密钥的信任根在同进程 env，签发函数对外导出。**
`src/sharing.js:37-42` 从 `process.env.DSH_BRAIN_APPROVAL_KEY` 读密钥；`issueApprovalTicket` 是模块导出（`sharing.js:49`）。任何能在同一 Node 进程执行代码、或能读取宿主环境变量的主体（模型通过 shell / 任意插件）都可以：读 env → `issueApprovalTicket({grantId, approverKind:'user', approver:'user:xxx'})` → `accessGrantApprove` 自批。
AUTH-04 证明的只是“**不知道密钥时**不能伪造”，不证明“模型不能自签”。
**影响：** 规范 §10 第 8 条“不允许模型提示词成为唯一权限控制”在本机威胁模型下**不成立**——模型若有代码执行能力，可绕过“模型只能提出请求”。需在部署文档明确：模型进程不得与宿主同 env；或把密钥移出进程（宿主 IPC/签名服务），票据由宿主进程签发。

**R-A2（高，功能性）生产代码从未设置审批密钥。**
全仓 grep `DSH_BRAIN_APPROVAL_KEY` 只有 `test/grant-ticket.mjs:4`、`test/phase3-3.test.mjs:15` 与 `src/sharing.js:37`。AUTH-16 实测：删除 env 后票据签不出、验不过 → **所有授权永久 pending，跨角色共享在生产部署下不可用**（fail-closed，安全但功能缺失）。`docs/DESIGN-phase3-sharing.md`、`README`、`docs/PHASE3-EVIDENCE.md` 均未写“宿主必须注入该 env”的部署要求。

**R-A3（中）审批调用者身份不参与判定。**
`memory.accessGrantApprove` 只要求一个通过 Boundary 的会话 + 有效票据；实测 AUTH-15：B 会话持有效票据可批准 A 的授权。设计上可接受（批准人由票据主体决定），但意味着“谁触发审批”不受限，审计里只有票据里的 `approver` 字符串，无法证明该字符串真是用户/管理员。

**R-A4（低）ticket 未绑定 recipient/scope/resource。**
`signTicket`（`sharing.js:44-46`）只签 `grantId|approverKind|approver|expiresAt`。因为 grant 本身不可变，实际风险低；但若未来支持“修改 pending grant 的接收者/范围”，同一票据会继续有效。

**R-A5（低）`accessGrantCreate` 不校验接收角色是否存在。**
可向任意字符串 recipient 授权（`memory.js:4483-4505` 只校验 owner 与资源）。接收者不存在时无人可读，影响低，但会留下无效授权行。

---

## 5. 重点 4：不存在角色 ID；API rebuild / validate / requestShare

### 5.1 不存在角色 ID：仍可写（不满足）

- `memory.setCharacter`（`memory.js:916-938`）只写 `session_character`，**不校验 `characters` 表**；
- `boundaryFor`（`memory.js:981-988`）只信会话绑定字符串；
- 实测 ROLE-01b：`setCharacter('s-ghost','c-ghost')` → `cognitiveProfileUpdate` 成功，DB 出现 `cognitive_profiles.character_id='c-ghost'`，而 `characters` 表无该角色；ROLE-02 该档案可正常读回。
- 规范 §13.6 明确要求验收“缺角色绑定；不存在角色 ID”。
- **影响：** 认知数据可落在“幽灵角色”下，绕过角色卡生命周期（删除/归档角色后数据仍可被新会话认领）；不构成跨角色读泄露（键仍是字符隔离），但违反“所有认知数据必须有真实角色归属”。
- **判定：不满足。**

### 5.2 API 面（满足）

规范 §12 逐项映射，API-01 全通过（`missing: []`）：

| 规范接口 | 实现 |
|---|---|
| Cognitive Profile get/update/rebuild | `cognitiveProfile` / `cognitiveProfileUpdate` / **`cognitiveProfileRebuild`**（`memory.js:4251-4264`） |
| Observation create/list/linkToEpisode | `observationCreate` / `observationList` / `observationLink`（+`observationLinkEpisode`、`observationBySource`） |
| Belief create/update/challenge/supersede | `beliefCreate` / `beliefUpdate` / `beliefChallenge` / `beliefSupersede` |
| Persona getBaseline/getTraits/propose/approve/apply | 五件套齐全（`memory.js:4398-4445`） |
| Relationship get/update/listHistory | `relationshipGet` / `relationshipUpsert` / `relationshipHistory` |
| Access Grant create/validate/revoke/list | `accessGrantCreate` / **`accessGrantValidate`**（`memory.js:4540-4551`）/ `accessGrantRevoke` / `accessGrantList` |
| Knowledge Exchange requestShare/deliverShared/revokeShared/listShared | **`accessGrantRequest`**（`memory.js:4537-4539`，语义=requestShare）/ `sharedKnowledgeDeliver` / `sharedKnowledgeRevoke` / `sharedKnowledgeList` |
| 附：rebuild 语义 | 由观察+观点派生摘要（`memory.js:4256-4263`），版本递增，写 profile events |

命名与规范不完全一致（`requestShare` 未直名），但语义与文档（CHANGELOG v3.7.1“Phase 3 API 补齐”）一致，判定满足。

---

## 6. 重点 5：Public Knowledge 域策略 / 性能证据 / 并发测试

### 6.1 域策略：满足

| 要求 | 实现 | 实测 |
|---|---|---|
| 不隶属角色 | 表无 `character_id`（`public-knowledge.js:44-59`；PRAGMA 实测 9 列无该列） | PK-02 PASS |
| 不复制 Observation/Belief | 模块不读写 `observations/beliefs`（文件头注释与代码均无） | PK-02 PASS（写前后计数不变） |
| 读取必须显式带域，fail-closed | `get/list` 先 `normalizePublicDomainKey`，空/非法返回 null/[]（`:188-214`） | PK-01 PASS（错域/无域/非法域全部拒绝） |
| 域内唯一标题幂等 | `UNIQUE(domain_key,title)` + upsert（`:44-56,142-151`） | phase3-public 幂等项 PASS |
| 停用软删除 | `status='deactivated', active=0`，行保留（`:163-166,269-288`） | PK-03 PASS |
| 长度/来源校验 | `PUBLIC_KNOWLEDGE_LIMITS` + provenance 归一化（`:29-36,103-126,223-263`） | PK-05 PASS |

### 6.2 残余（中）：公共知识写入无授权主体

`memory.publicKnowledgePut`（`memory.js:4942-4945`）**不要求任何角色/审批主体**，任何能调用 `brainMemory` 的会话（含模型）都能写一条对所有角色可见的公共知识。实测 PK-04：B 会话写入的全局条目被 A 的 Composer 读到。
规范 §4 把 Public Knowledge 定义为“系统允许公开访问的知识，按系统规则”，但代码没有“系统规则”的审批/来源校验（`provenance` 只是自由 JSON）。**若模型能调用该 API，等于给模型一个跨角色注入上下文的通道**，与 §10 第 8/9 条精神冲突。

### 6.3 性能证据：满足（实测与文档同量级）

`docs/PHASE3-performance.md` 的结论（1000 条/域、读 µs–亚毫秒、写 ≈0.54–0.65 ms/条）与本次实跑一致：

- 本次 `verify-phase3-v3.mjs`（最终运行）：1000 条写入 **1244.1 ms（1.244 ms/条）**、200 次关键词检索 21.4 ms（**0.107 ms/次**）、500 次域视图 21.0 ms（数值见 `_review/phase3-verify-v3.json` 的 `PERF-01`）；
- 仓库 `phase3-public` 基准实跑：`upsert×1000=589.4ms`、`get×1000=6.14ms`、`list×20=3.16ms`、`query×100=32.5ms`（详见 `_review/v3-full-phase3-public.test.log`）。
- 差异来自测试机负载（我的脚本同时开 3 个插件 + 额外断言），量级结论不变。文档已主动声明“未测并发/多进程/冷启动”，未见夸大。

### 6.4 并发测试：不充分（部分满足）

- **仓库内没有任何并发/多进程测试**：`test/phase3-*.mjs` 无 `Promise.all`/`worker_threads`/并发断言（grep 0 命中）。
- 我自测（同进程、同步 SQLite API）：
  - CON-01：并发 10 次档案更新，`profile_version` 1→11，无丢失；
  - CON-02：同一 grant 连续交付两次，DB 只有 1 条 shared；
  - CON-03：A/B 交错写观察，各自键下互不串扰。
- **CON-04（FAIL）**：`shared_knowledge` 只有普通索引（`db.js:696-697`），**无 `UNIQUE(grant_id, source_resource_type, source_resource_id)`**。同进程同步 API 靠“先查后插”保证幂等，但两个进程/两个连接并发交付同一 grant 会各插一条，产生重复共享知识（审计重复、Composer 可能重复注入）。这是规范 §13.6“同一共享请求重复执行”的未覆盖点。
- 性能文档 §5 已声明“未测多进程/并发锁等待”，属于如实披露，但**验收要求 §13.6 要求并发测试**，因此这一项判定为“证据不足”。

---

## 7. 其它已核对的规范条目（摘）

| 规范条目 | 判定 | 证据 |
|---|---|---|
| 无授权默认拒绝，B 不得读 A 私人记忆 | 满足 | EXC-01 前置、phase3-3 #1；`sharing.validateGrant` 全链 |
| 共享≠继承，B 不把 A 经历写成亲历 | 满足 | EXC-02/03；`observations` 白名单移除 shared 来源；B 的 observations=0 |
| 撤销后缓存/检索失效、观点重新评估 | 满足 | EXC-04/05/06；`reevaluateSharedBeliefs`（`memory.js:1256-1286`）幂等 |
| 人格基线不被自动覆盖 | 满足 | `persona.js:314-344` 只写 traits+历史；phase3-2 #1/#3 |
| 单次负面反馈不改稳定人格 | 部分满足 | 提议/批准/应用路径有拒绝测试（phase3-2 #4）；**自动 collect 无阈值**（见 §3.3） |
| 观察/观点来源区分 | 满足 | `source_type=user_said/model_inference/task_result/external/system`；phase3-1 #2/#3、spec #2 |
| 观点冲突不静默覆盖、保留历史 | 满足 | `belief_changes` + `challengeBelief`/`supersedeBelief`；phase3-1 #6-8、phase3-6 #13 |
| 事务：主状态+历史 | 满足 | `memory.js:1017-1020 inTransaction`；phase3-6 #5/#6（注入失败回滚） |
| 幂等：同 sourceTurnId 不重复 | 满足 | spec #2、phase3-spec #7；`createObservation`/`relationshipUpsert` |
| 审计可追踪 | 部分满足 | grant/shared/approval 均有日志与 `metadata`；但**审批主体只有字符串**，无签发凭证留存（见 R-A1/A3） |
| 不使用模块级全局变量保存角色 | 满足 | 角色全部经 `entityCharacterOf`/Boundary；`WeakSet` 可信上下文（`boundary.js:35-45`） |
| 单角色 self 回退 / 多角色 fail-closed | 满足 | `boundary.js:62-78`；phase3-5 #4、ROLE-03 |

---

## 8. 完整残余清单（按严重度）

| ID | 严重度 | 残余 | 位置 | 影响 | 建议 |
|---|---|---|---|---|---|
| R-A1 | **高** | 审批密钥在 `process.env`，`issueApprovalTicket` 对外导出；同进程/有 shell 的模型可自签票据 | `src/sharing.js:37-65` | “模型只能提出请求”的保证依赖模型不能执行代码/读 env；本机威胁模型下可绕过 | 密钥移出进程（宿主 IPC/签名服务）；或签发仅在宿主进程内、且不随 shell 继承（启动参数/密钥环）；文档写明威胁模型 |
| R-A2 | **高** | 生产无任何代码设置 `DSH_BRAIN_APPROVAL_KEY` → 授权永久 pending | 全仓仅测试设置（`test/grant-ticket.mjs:4`、`phase3-3:15`） | 跨角色共享在生产不可用；部署者不知道要配 | 在 README/MIGRATION 写部署要求；未配置时启动日志显式告警 |
| R-E1 | **中** | Experience Integrator 第 5 步（关联 Entity/Episode）未接线 | `memory.js:4983-5062`；`linkObservation` 无生产调用 | 观察无法自动挂到实体/Episode，Composer 的“相关观察”退化为“最近观察” | 在 `cognitiveIngest` 内按 `entityIngest`/`episodeId` 结果调用 `linkObservation`（并补 store 层校验） |
| R-E2 | **中** | 第 8 步人格阈值未接入自动路径 | `cognition.js:52-86` 仅测试调用；`persona.js:384-438` 直接写 | 自动演化缺证据数/跨度门槛，仅靠小步长+回归兜底 | `persona.collect` 前调用 `shouldUpdatePersona`（累计 evidence_count/时间跨度） |
| R-R1 | **中** | 不存在角色 ID 仍可写认知数据 | `memory.js:916-938, 981-1015` | 幽灵角色数据、角色卡删除后数据可被认领 | `setCharacter` 校验 `characters.id`（或至少校验非空/已注册），否则拒绝 |
| R-S1 | **中** | `shared_knowledge` 无 `(grant_id, resource)` 唯一约束 | `db.js:696-697` | 跨进程并发交付重复插入 | 加 `UNIQUE(grant_id, source_resource_type, source_resource_id)` 迁移 |
| R-P1 | **中** | 公共知识写入无授权主体/系统规则 | `memory.js:4942-4945`；`public-knowledge.js:223-263` | 模型可向所有角色注入全局知识 | 写入要求宿主/管理员票据或独立 `curated_by`；模型只读 |
| R-C1 | **低** | store 层 `createObservation` 不校验 entity/episode 归属 | `cognition.js:252-300` | 直接使用 store 的调用方可越权挂接（memory 层已校验） | 在 store 层补归属校验（与 `linkObservation` 一致） |
| R-C2 | **低** | continuity 自动解析无配置键，默认开启 | `src/context.js:964`；`src/config.js` 无该键 | 无法按部署关闭隐式事项加载 | 暴露 `continuityAutoResolve` 默认值并写入配置 |
| R-C3 | **低** | 审批主体是字符串，无签发凭证留存 | `sharing.js:416-423` | 审计无法证明“user:audit”真是用户 | 审计落 ticket 指纹/签发方 id（不含密钥） |
| R-C4 | **低** | 接收者列表 `LIMIT 10000` 硬编码后静默截断 | `sharing.js:581` | 超量时列表不完整且无分页游标 | 加游标/计数返回 |
| R-C5 | **低** | 授权不校验 recipient 是否存在 | `memory.js:4483-4505` | 无效授权行 | 校验 `characters.id` |
| R-D1 | **低** | 文档过时：`DESIGN-phase3-sharing.md:52` 仍写“创建默认 active”，:37 写“curated_summary 交付暂不支持”，:91 API 列表缺 approve/validate/request；`PHASE3-EVIDENCE.md` 版本 3.3.2、phase3-3 记 13 项（实跑 15）、spec 记 7/11/17（实跑 18） | `docs/DESIGN-phase3-sharing.md`、`docs/PHASE3-EVIDENCE.md` | 设计与实现矛盾，误导部署与后续阶段 | 同步更新（尤其“默认 active”这条会直接误导安全配置） |
| R-D2 | **低** | 性能证据未覆盖并发/多进程（文档已声明） | `docs/PHASE3-performance.md:110-117` | 并发场景无数据 | 补并发基准（与 R-S1 一并做） |

---

## 9. 与既有证据/既有审查的关系

- `docs/ARCHITECTURE-unified.md` §5 的三条修正（批准主体、owner 自批改 pending、撤销后追踪 shared 形成的 belief）**均已落地**（`sharing.js:307-443`、`memory.js:4552-4563`），本次实测确认。
- `docs/SECURITY-phase3-hardening.md` 记录的 M1–M7 修复**未见回归**（phase3-6 14 项全过；我另测重复撤销、伪造来源、懒过期、同事务均 PASS）。
- `docs/PHASE3-EVIDENCE.md` 的交付声明与实现基本一致，但版本/断言数停留在 3.3.2，需更新到 3.8.0（见 R-D1）。
- 前序审查（`_review/phase3-review.md`、`phase3-spec-conformance-v2.md`）的 H1/H2 结论未回归：显式 `characterId`、手工 boundary 均被拒（ISO-04、phase3-5 #1/#2）。

---

## 10. 最终判定

1. **独立认知主体**：成立。A/B 的档案、观察、观点、关系、情绪在 DB 与 API 两层都按 `character_id` 隔离，未绑定会话 fail-closed，实测 56 项中所有隔离项 PASS。
2. **人格连续性**：基本成立。基线不可被自动覆盖、变化写历史、有日回归；但“证据数量/时间跨度”门槛函数未接入自动路径（R-E2）。
3. **独立判断/认知修正**：成立。来源标签完整、冲突写 `challenged` 并保留历史、`superseded` 不可复活。
4. **受控共享**：机制成立且实测有效（pending/票据/绑定/过期/撤销/重新评估全链 PASS），但信任根（R-A1）与生产可用性（R-A2）是必须先解决的部署问题。
5. **共享不等于继承**：成立。共享只进 `belief(shared_knowledge)`，不写 observation/episode。
6. **可追溯**：基本成立。grant/shared/belief/persona 均有审计行；审批凭证本身不可回溯到真实主体（R-C3）。
7. **权限边界**：成立。Boundary 不可伪造（WeakSet）、显式 `characterId` 失效、Composer/交付均二次校验。
8. **Phase 3 可交付性**：主体可交付；上述 2 个高严重度项（票据信任根、生产密钥未配置）与 4 个中严重度项应在对外声明“受控跨角色共享已启用”之前关闭。

---

*本报告只读审查，未修改任何源码；所有数字来自本机实跑（2026-12-14），日志与 JSON 见 `_review/` 同名产物。*
