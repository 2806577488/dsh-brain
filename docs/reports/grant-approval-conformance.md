# 共享授权审批主体改造 · 独立安全审查报告

- 审查对象：`dsh-brain-main`（`@shenyue/dsh-brain` 3.5.0）
- 审查依据：`docs/ARCHITECTURE-unified.md` §5「Phase 3 的模型与授权修正」
- 审查基准：工作区快照（环境无 `git`，`.git` 目录不存在，**无法核验 commit 7a06cf5**；已核验 `package.json` 版本为 `3.5.0`）
- 审查方式：源码静态审查 + 现有测试执行 + 自写攻击脚本（不改源码）
- 复现脚本：`_review/verify-grant.mjs`；完整输出：`_review/verify-grant.out.txt`
- 审查时间：2026-12-14
- 结论：**不通过**。审批主体改造只完成了「枚举值白名单校验」，没有任何不可伪造的审批主体凭据；模型（任何拿到 `brainMemory` 服务的调用方）只需把 `approverKind` 写成 `user`/`system`/`admin` 即可自批。下述 15 项实证缺陷中 6 项为 Critical/High 级越权。

---

## 0. 结论摘要

| 审查点 | 要求（架构 §5） | 实测 | 判定 |
| --- | --- | --- | --- |
| 1. `createGrant` owner/model 创建 | 只能 pending | 自称 `user`/`system`/`admin` 可直接 `active` | ❌ 不满足 |
| 1. `approvedBy` / `approverKind` | 不可伪造 | 纯调用方入参，无来源校验 | ❌ 可伪造 |
| 1. model / owner 自批 | 拒绝 | 字面 `model`、`approvedBy===owner` 被拒；伪装 `user` 不被拒 | ❌ 可绕过 |
| 1. system / admin 路径 | 可信主体 | 仅字符串白名单，无身份 | ⚠️ 存在但不可信 |
| 2. `approveGrant` model 调用 | 拒绝 | `approverKind:'model'` 拒绝 | ✅ |
| 2. pending 过期 | 拒绝批准 | 拒绝并懒更新 `expired` | ✅ |
| 2. revoked/expired 复活 | 不复活 | 拒绝 | ✅ |
| 2. owner 权限 | 只有 owner/可信主体可批准 | 未校验调用者，任意有角色绑定的会话可批准 | ❌ |
| 3. memory 层是否信任 host 传入的 approverKind | 不得信任 | 原样透传，无 host 校验 | ❌ |
| 3. **模型能否通过 API 自批** | 不能 | **能**（`accessGrantCreate` / `accessGrantApprove` / `accessGrantActivate` 三条路径） | ❌ **重点失败** |
| 4. 撤销/过期/共享知识/Belief | 撤销有效、过期阻断、Belief 重新评估 | 撤销有效；过期阻断有效但**不级联 Belief**；curated 重复交付不幂等；entity_facts 活视图扩大共享范围 | ⚠️ 部分 |
| 5. 测试覆盖 | 有真实「模型不能自批」覆盖 | 只覆盖字面 `model`；测试自身用「调用方自称 user」当用户批准（后门形态） | ❌ |
| 6. 现有测试 | 全绿 | phase3-3/4/5/6、review-followup、phase3-spec、phase3-public 全部通过（全绿不代表满足 §5） | ✅ 全绿 |

自写攻击脚本 32 项断言：**PASS 17 / DEFECT 15**。

---

## 1. 审查范围与方法

- 静态审查：`src/sharing.js`、`src/memory.js`（授权/共享/认知重新评估相关段）、`src/boundary.js`、`src/cognition.js`、`src/plugins/*.js`、`index.js`、`cordis.patch.yml`、`docs/*`、`test/*`、`README.md`、`CHANGELOG.md`。
- 动态验证：用与测试一致的假 Cordis ctx 启动 `src/plugins/memory.js`，通过 `ctx.get('brainMemory')` 调用公开服务，构造 owner `c-A` / recipient `c-B` / 无关角色 `c-D`，实测审批主体伪造、跨角色批准、过期/撤销状态机、Belief 重新评估。
- 测试环境：`node v24.22.3`（路径见 `test/README.md` 指定的 DSH 运行时 node）。
- **未改动任何源码**；仅新增 `_review/` 下审查脚本与输出。

---

## 2. 缺陷清单（按严重度，完整）

> 严重度：Critical = 可越权读取他人私有记忆/伪造共享来源；High = 审批语义失效/跨角色越权；Medium = 数据一致性/审计完整性；Low = 防御纵深/可维护性；Test/Doc = 覆盖与文档缺口。
>
> 编号（D-xx）是缺陷标识，正文按严重度排列，不严格遵循编号顺序。

### D-01 [Critical] 审批主体只是调用方参数，模型可自称 user 直接创建 active 授权

- 位置：`src/sharing.js:253-279`（`createGrant` 的 `approvalTrusted`）；`src/memory.js:4323`（`accessGrantCreate` 透传 `...input`）。
- 事实：
  - `approvalTrusted = approverKindClean ∈ {user,system,admin} && (system || approvedBy 非空) && approvedBy !== owner`。
  - `approverKind`/`approvedBy` 均为普通入参，**没有任何不可伪造凭据**（不是 host 生成、不是用户命令签名、不是可信上下文对象）。
- 实证（`verify-grant.mjs` A3/A4）：
  ```js
  memory.accessGrantCreate({
    recipientCharacterId: 'c-B', resourceType: 'memory_fact', resourceId: factA.id,
    status: 'active', approverKind: 'user', approvedBy: 'user:local',
  }, { sessionId: 's1' })   // → status=active, grantedBy=user:local
  ```
  随后 `sharedKnowledgeDeliver` 成功把 A 的私人事实交付给 B（A4）。
- 影响：任何能调用 memory 服务的代码（模型驱动的插件/脚本/后续工具、或模型可执行的代码）都能自批并读取他人私有记忆。这正是 §5 要禁止的「模型自行批准」。
- 违反：§5「模型只能提出共享请求，不能自行批准」「granted_by 必须记录真实批准主体」。

### D-02 [Critical] `approveGrant`/`activateGrant` 接受调用方自称的审批主体，可批准 pending

- 位置：`src/sharing.js:356-403`（`approveGrant`）、`409-417`（`activateGrant`）；`src/memory.js:4335-4355`（`accessGrantActivate`/`accessGrantApprove`）。
- 事实：`actor = normalizeActor(approver) ?? normalizeActor(approvedBy) ?? (kind==='system' ? 'system' : null)`，`kind` 来自入参；仅校验 `kind` 枚举、`actor` 非空、`actor !== owner`。
- 实证（B2）：
  ```js
  memory.accessGrantActivate(pending.id, {
    sessionId: 's1', approver: 'user:anyone', approverKind: 'user',
  })                       // → active, grantedBy=user:anyone
  ```
- 附带问题：`approvedBy` 可在 `approveGrant` 中作为 approver 的回退来源（`sharing.js:360`），进一步扩大伪造面。
- 影响：owner 会话中的模型可批准自己刚创建的 pending 授权；`activateGrant` 作为「兼容入口」保留了完整攻击面。

### D-03 [High] 批准权限未绑定 owner/真实审批人：接收者、无关会话都能批准他人 pending 授权

- 位置：`src/memory.js:4346-4355`（`accessGrantApprove` 只要求 `entityCharacterOf(options)` 非 null）；`src/sharing.js:356-403`（无调用者与 grant 关系校验）。
- 实证：
  - B3：recipient 会话 `sessionId:'s2'`（c-B）批准 owner c-A 的 pending → `active`。
  - B8：与 owner/recipient 无关的 c-D（`sessionId:'s4'`）同样批准成功。
- 影响：审批语义被降级为「任何有会话绑定的角色都能点批准」；配合 D-01，模型只要不是审批主体，仍可让任意第三方会话完成「批准」，审计上还留下伪造的 `granted_by`。
- 注：`revokeGrant` 的 owner 校验是正确的（B7 通过），说明该层有能力做关系校验，只是批准路径没做。

### D-04 [High] `memory.accessGrantCreate` 把 `status`/审批主体/`metadata` 全部交给调用方决定

- 位置：`src/memory.js:4301-4323`：`store.createGrant({ ...input, ownerCharacterId: owner, grantedBy: owner, resourceId })`。
- 事实：只强制了 `ownerCharacterId`（来自 boundary）、`grantedBy`（被覆盖为 owner）、`resourceId`（存在性/归属校验）；`status`、`approverKind`、`approvedBy`、`metadata` 原样进入 `createGrant`。
- 影响：这是 D-01 的入口面。把「请求创建」与「审批生效」合并在同一次调用里，调用方既能请求又能批准。正确形态应是：请求接口固定产出 `pending`，生效只能走独立、可信的审批接口。
- 同类观察：`accessGrantActivate` 与 `accessGrantApprove` 是同一行为的两个公开入口（D-11）。

### D-05 [High] `granted_by` 记录的是调用方自称字符串，不满足「真实批准主体」

- 位置：`src/sharing.js:262-266`（active 时 `initialGrantedBy = approverClean`）、`396`（批准时 `granted_by = actor`）。
- 实证（A9）：自称 `user:local` 的创建使 `granted_by='user:local'`、`metadata.approverKind='user'`，审计日志同样记录为 `access-grant-approved`/`access-grant-created`，**事后无法区分真实用户与模型伪装**。
- 影响：审计链失去证据价值；§5「granted_by 必须记录真实批准主体」不成立。需在记录中区分「请求者」与「批准主体」，并让批准主体带可验证来源（如审批票 ID + host 签名）。

### D-06 [High] `curated_summary` 不绑定源资源：自称 user 即可让任意文本以「A 的整理摘要」交付给 B

- 位置：`src/memory.js:4309-4322`（`resourceType==='curated'` 跳过存在性校验）、`1120-1128`（内容直接取 `grant.metadata.content`）；`src/sharing.js:246-249`。
- 实证（B9）：模型在 owner 会话创建 `curated` grant，`metadata.content='伪造的整理摘要：A 已同意共享全部记忆'`，自称 `approverKind:'user'` → 直接 active；`sharedKnowledgeDeliver` 在 B 侧得到 `sourceCharacterId='c-A'`、内容为伪造文本。
- 影响：共享来源（source_character_id）可被伪造，接收者会把它当成 A 的授权知识；与 §5「追踪共享来源」直接冲突。
- 建议：curated 必须由 owner 侧用户批准的具体内容哈希/源记录（如 `curated_from` 资源引用）绑定；或只能由可信审批票携带内容。

### D-07 [Medium] `metadata` 可直接注入伪造审批字段，pending 记录在审计上呈现「已由 user 批准」

- 位置：`src/sharing.js:296-300`：`{ ...metadata, approvalRequired }`，之后才按入参覆盖 `approverKind`/`approvedBy`；未传参数时保留 metadata 内的伪造值。
- 实证（B12）：`status:'pending'` + `metadata:{approverKind:'user',approvedBy:'user:local',approvedAt:...}` → 记录 `status=pending` 但 `metadata` 显示已由 user 批准（`approvalRequired:true` 是唯一提示）。
- 影响：UI/审计/后续代码若读 metadata 判断审批状态会被误导；metadata 目前无字段白名单。
- 建议：metadata 做白名单（内容/置信度/备注），审批字段只能由审批接口写入。

### D-08 [Medium] 授权过期不级联重新评估相关 Belief（架构 §5 要求的追踪不完整）

- 位置：`src/memory.js:4370-4424`（`sharedKnowledgeGet`/`List` 的懒过期只阻断读取）、`1137-1167`（`reevaluateSharedBeliefs` 只在 `accessGrantRevoke`/`sharedKnowledgeRevoke`/显式 `sharedKnowledgeReevaluate` 调用）。
- 实证（C6/C6b）：先形成 active grant + shared + `knowledgeExchangeToBelief`，等授权过期后：共享知识不再交付（C5 通过），但接收者的 Belief 仍为 `active`；只有显式 `sharedKnowledgeReevaluate` 才 `challenged`（C7 通过）。进一步用 Composer 验证（C6b）：`composeCognitiveContext` 已不再列出该 shared，却仍把该 Belief 以 `sourceTag=SHARED_KNOWLEDGE` 注入。
- 影响：认知层会长期保留「基于已过期共享形成的观点」，且 Composer 仍会把该 Belief 注入（`composeCognitiveContext` 只校验 shared 列表，未校验 belief 的 shared 来源是否仍有效）。
- 建议：懒过期路径（`validateGrant` 命中过期）触发一次 `reevaluateSharedBeliefs`（注意幂等/事务），或在 Composer 过滤 `source_type='shared_knowledge'` 且 grant 失效的 belief。

### D-09 [Medium] `curated_summary` 交付不幂等：同一 grant 产生多条 `shared_knowledge`

- 位置：`src/sharing.js:499-505` 的幂等查找依赖 `findSharedByResource`（`resource_id = NULL` 时 SQL `= NULL` 永不命中）。
- 实证（B10）：同一 curated grant 连续 `sharedKnowledgeDeliver` 两次 → B 侧 2 条 shared（`count=2`）。
- 影响：重复注入、评估记录分散、撤销只影响其中一条语义（实际都属同一 grant，撤销会全部 revoke，但仍属数据冗余）；与「同一 grant+资源只交付一次」的注释承诺不符。
- 建议：幂等键改为 `(grant_id, recipient_character_id)`，或对 NULL 资源用哨兵值/部分索引。

### D-10 [Low-Medium] `accessGrantApprove` 对 active grant 返回未裁剪的 owner metadata（绕过 C13）

- 位置：`src/memory.js:4346-4355`；`src/sharing.js:375`（`status==='active'` 直接返回 grant）、`141-158`（`rowToGrant` 不裁剪）。
- 实证（B13）：recipient B 调用 `accessGrantApprove(activeGrantId)` 得到 `metadata.note='owner-private-note'`；而 `accessGrantList` 对接收者清空 metadata（C13）。
- 影响：`approveGrant` 成为接收者读取 owner metadata 的旁路；metadata 可能含 owner 备注/内容。
- 建议：approve 返回前按 owner 判定裁剪 metadata，或要求调用者为 owner/可信审批人。

### D-15 [Medium] `entity_facts` 授权是活视图：授权后新增的实体要点被自动共享

- 位置：`src/memory.js:1105-1118`（`shareableContent` 按 `entity_id` 实时读最新 5 条 `entity_facts`，不记录授权时水位）。
- 实证（C9）：先建实体与「旧要点」，创建 active `entity_facts` grant；随后 owner 侧 `addFact` 新增「授权后新增的私密要点」；B 首次 `sharedKnowledgeDeliver` 即收到该新要点（`shared.content` 含之）。
- 影响：与 README v3.2.0「旧授权只覆盖创建时资源，不自动纳入新增」及 `test/phase3-3` 的「未来记忆不自动共享」承诺冲突：共享范围会随时间扩大，接收者获得授权后产生的私有要点。`episode_summary`（实时读 `episodes.summary`）同理存在被后续更新带出的风险。
- 建议：授权时固化快照水位（`entity_facts` 最大 id / `at` 时间或内容哈希），交付只读授权时已存在的数据；或把 `entity_facts` 降级为 `single_resource`（对具体 fact 授权）。

### D-11 [Low] `activateGrant` 与 `approveGrant` 是同义公开入口，扩大攻击面

- 位置：`src/sharing.js:409-417`；`src/memory.js:4335-4356`。
- 事实：`activateGrant` 只是 `approveGrant` 的包装，注释称「兼容入口」，但 memory 层两者都暴露；安全校验完全依赖 `approveGrant` 内部，未减少任何风险，反而让调用方多一条路径。
- 建议：从 memory 服务移除 `accessGrantActivate`（或标记 deprecated 并在内部拒绝），只保留一个审批入口。

### D-12 [Test] 不存在真实的「模型不能自批」覆盖；测试 helper 自身就是伪造路径

- 位置/证据：
  - `test/phase3-3.test.mjs:72-74`：`userApproval = { approvedBy:'user:local', approverKind:'user' }` 后经 **memory API** 创建 active grant，注释称「模型侧没有这条路径」——但该 API 正是模型可达路径（D-01）。
  - `test/phase3-3.test.mjs:244-292` 只断言 `approverKind:'model'` 被拒；`test/phase3-3.test.mjs:220` 用 `sharing.approveGrant({approver:'c-A',approverKind:'user'})` 测 owner 自批（绕过 memory 层）。
  - `test/phase3-4.test.mjs:62-68`、`phase3-5.test.mjs:62-68`、`phase3-6.test.mjs:62-68`、`review-followup.test.mjs:63-67`、`phase3-spec.test.mjs:48-50` 全部用「调用方自称 user」的 helper 拿 active grant。
- 判定：测试把「自称 user」当成「用户批准」，等于用生产代码的同一入口模拟审批；没有测试能区分「真实用户批准」与「模型自称 user」，因此该改造的核心断言（模型不能自批）没有真实覆盖。

### D-13 [Test/Doc] 声明与实现不符，验收证据缺失

- `README.md:25`：「共享授权：owner 创建默认 pending，用户/系统/管理员批准，模型不能自批」。
- `CHANGELOG.md:5`：「只有 user/system/admin 能批准；model/自批拒绝」。
- 实测：自称 user/system/admin 均可自批（D-01/D-02）。`docs/PHASE3-EVIDENCE.md` 无审批主体条目；`docs/SECURITY-*.md` 无「审批主体不可伪造」安全条目；`test/README.md` 仍写 phase3-3「13 项」（实际 15 项）。
- 判定：发布说明与验收文档夸大了安全属性，需要修正或在实现补齐后再声明。

### D-14 [架构] 权限控制从「提示词」换成了「调用方入参」，未解决根因

- 位置：`src/sharing.js:70-72`（`isTrustedApproverKind` 只是枚举匹配）；对比 `src/boundary.js:35-45` 的 `trustedContexts` WeakSet（真正不可伪造的信任范式）。
- 事实：全仓库不存在任何「可信审批主体」来源：无 host 注入字段、无用户命令/审批票、无签名/一次性 nonce、无配置化审批策略实现（`GRANT_APPROVER_KINDS` 只是常量白名单）。`grep approverKind` 仅见 `sharing.js` 与测试。
- 影响：架构 §5「被明确配置的授权策略」没有落地；与 §3「不允许模型提示词成为唯一权限控制」同类问题——现在是「调用方入参成为唯一权限控制」。Boundary 层已经示范了 WeakSet 信任模式，授权层没有采用。
- 建议（优先级最高）：引入不可伪造的审批凭据，例如：
  1. `grant_approvals` 表 + 一次性 `approvalTicket`（由真实用户命令/系统策略生成，含 nonce、审批人、grant 内容哈希、过期时间）；
  2. `createGrant` 只接受 ticket，不接 `status`；`approveGrant` 只接受 ticket ID，且校验 ticket 与 grant 字段一致、未被使用；
  3. 审批主体由 host 侧注入（`trustedContexts` 式 WeakSet 或签名上下文），模型无法构造；
  4. 批准人 ≠ owner（保留现有校验）；同时校验调用者是 owner 或系统管理面（修复 D-03）。

---

## 3. 已通过项（本次验证确认有效）

| 项 | 结论 | 证据 |
| --- | --- | --- |
| 无审批主体时 `status:'active'` 降级 `pending` | ✅ | A1 |
| pending 不能交付共享知识 | ✅ | A2 |
| 字面 `approverKind:'model'` 创建/批准被拒 | ✅ | A7/B4 |
| `approvedBy === owner` 自批降级 pending | ✅ | A8 |
| 无 `approverKind` 的 `activateGrant` 被拒 | ✅ | B1 |
| pending 过期后批准拒绝并落 `expired` | ✅ | B5 |
| `revoked`/`expired` 不复活（批准被拒） | ✅ | B6 |
| 非 owner 撤销被拒（owner 权限正确） | ✅ | B7 |
| 非字符串 `approverKind` 不被信任 | ✅ | B11 |
| 撤销 grant：shared 标记 revoked 且内容置空 | ✅ | C1 |
| 撤销 grant：接收者相关 Belief 标记 challenged | ✅ | C2 |
| 撤销后 `sharedKnowledgeGet`/`deliver` 阻断 | ✅ | C3/C4 |
| 授权过期后共享知识懒过期、不再交付 | ✅ | C5 |
| 显式 `sharedKnowledgeReevaluate` 仍可 challenge（幂等） | ✅ | C7 |
| 接收者撤销 shared 后 Belief challenged | ✅ | C8 |
| 越权：B 不能撤销 A 的 grant、不能替 A 创建 | ✅ | 现有 phase3-3（ok 12） |
| 未绑定会话：授权/共享全部拒绝 | ✅ | 现有 phase3-3（ok 15） |
| 接收者/资源/范围/权限匹配校验、禁止 all_* 范围 | ✅ | 源码 + phase3-3 |
| 共享内容不写成接收者 observation/episode | ✅ | phase3-4（ok 3） |
| 共享知识不暴露 owner metadata（list 路径 C13） | ✅ | phase3-6（ok 24）、review-followup |

---

## 4. 测试执行记录

| 测试 | 项数 | 结果 |
| --- | --- | --- |
| `test/phase3-3.test.mjs` | 15 | 全部通过（exit 0） |
| `test/phase3-4.test.mjs` | 10 | 全部通过 |
| `test/phase3-5.test.mjs` | 9 | 全部通过 |
| `test/phase3-6.test.mjs` | 14 | 全部通过 |
| `test/review-followup.test.mjs` | 24 | 全部通过 |
| `test/phase3-spec.test.mjs` | 7 | 全部通过 |
| `test/phase3-public.test.mjs` | 10 | 全部通过 |
| `_review/verify-grant.mjs`（自写攻击） | 32 断言 | **PASS 17 / DEFECT 15** |

自写脚本的 15 项 DEFECT 即 D-01～D-03、D-05、D-06、D-07、D-09、D-10、D-15、D-08 及 D-04 的实证面（A3/A4/A5/A6/A9/B2/B3/B8/B9/B10/B12/B13/C6/C6b/C9）。

### 最小攻击复现（模型视角，仅需 memory 服务访问权）

```js
// 1) 自批创建：模型自称 user（或 system/admin）
const forged = memory.accessGrantCreate({
  recipientCharacterId: 'c-B',
  resourceType: 'memory_fact',
  resourceId: factA.id,
  scope: 'single_resource',
  status: 'active',
  approverKind: 'user',          // 或 'system' / 'admin'
  approvedBy: 'user:local',      // 或省略（system 分支允许）
}, { sessionId: 's1' })          // owner 会话

// 2) 直接交付他人私有事实
memory.sharedKnowledgeDeliver(forged.id, { sessionId: 's2' })
// → { sourceCharacterId:'c-A', content:'A 的私人事实…' }
```

运行：

```powershell
& $node _review\verify-grant.mjs
```

---

## 5. 修复建议（按优先级）

1. **P0**：审批主体必须不可伪造（D-01/D-02/D-04/D-05/D-14）。`createGrant` 固定产出 `pending`，不接受 `status`；新增 `grant_approvals`/审批票机制，`approveGrant(grantId, { approvalTicket })` 只接受 host/用户命令生成的票；模型无法构造票。审批主体写入 `granted_by` 时同时写 `approval_subject_kind/source`，与请求者分离。
2. **P0**：批准入口校验调用者关系（D-03）：只有 owner 或系统管理面可发起批准，且批准人 ≠ owner；`accessGrantActivate` 移除或内部拒绝。
3. **P1**：`curated_summary` 绑定真实源（D-06）：内容哈希/源记录引用，或审批票携带内容；禁止调用方直接 `metadata.content` 生效。
4. **P1**：metadata 白名单（D-07），审批字段只由审批接口写；`approveGrant` 返回前按 owner 裁剪 metadata（D-10）。
5. **P1**：过期路径级联 `reevaluateSharedBeliefs`（D-08）；Composer 过滤「共享来源 grant 已失效」的 belief。
6. **P2**：curated 交付幂等键修复（D-09）；`entity_facts`/`episode_summary` 交付增加授权时快照水位（D-15）。
7. **P2**：补真实测试：在「模型不能自批」用例中，模型只持有请求接口 + 一个伪造的 `approverKind`，必须得到 `pending`/拒绝；再用真实审批票完成批准；覆盖接收者/无关会话批准被拒、过期级联、curated 来源伪造。
8. **P3**：更新 README/CHANGELOG/PHASE3-EVIDENCE/SECURITY 文档与项数（D-13）。

---

## 6. 判定

- 架构 §5 的两条硬要求（「模型只能提出共享请求，不能自行批准」「granted_by 必须记录真实批准主体」）**未满足**：当前实现只做了白名单字符串校验，`approverKind`/`approvedBy` 可被任何调用方伪造，模型可自批并成功交付他人私有记忆（A3/A4 已实证）。
- 撤销、过期阻断、pending/revoked 状态机、owner 撤销权限等既有能力**保持有效**；这部分改造是成功的。但过期不级联 Belief（D-08）与 `entity_facts` 活视图（D-15）说明「共享范围/来源可追踪」只完成了一半。
- 审批主体改造为**不完整/可绕过**，判定 **不通过**，需按 P0 项返工并补充真实测试后方可重新验收。

---

### 附：审查产物

- `_review/verify-grant.mjs`：32 断言攻击脚本（只读，不改源码）
- `_review/verify-grant.out.txt`：完整运行输出（含每项 PASS/DEFECT 与证据字段）
