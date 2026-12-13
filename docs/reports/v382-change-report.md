# dsh-brain v3.8.2 改动报告

**日期：** 2026-12-14
**仓库：** `dsh-brain-main`（`@shenyue/dsh-brain`）
**版本：** 3.8.1 → **3.8.2**
**范围：** 上一轮独立审查（`_review/phase3-audit-v3.md`、`_review/phase4-audit-v3.md`）列出的 Phase 2/3/4 残余
**测试基线：** 全量 41 个入口 `TOTAL_FAIL=0`；独立复核 `verify-phase3-v3.mjs` `PASS=53 FAIL=0`；新增 `followup-v382.test.mjs` 15 项全过

> 本报告只描述**改了什么、怎么验证、结果如何**；独立审查代理的结论见 `_review/phase3-phase4-audit-v4.md`。

---

## 1. 改动总览

| 文件 | 行为变化 |
|---|---|
| `src/sharing.js` | 审批密钥三路注入（config > env > 密钥文件）；新增公共知识票据签发/校验；`continuity_record` 纳入授权资源；并发交付冲突读回既有行 |
| `src/memory.js` | `setCharacter` 角色存在性校验；启动密钥状态告警；公共知识写入要求票据；`continuity_record` 交付内容；新暴露 5 个领域注册/校验方法 + 扩展迁移器；`cognitiveIngest` 关联实体/Episode；Composer 带扩展；`reset` 去医疗硬编码 |
| `src/cognition.js` | `createObservation` 在 store 层校验实体/Episode 归属 |
| `src/continuity.js` | `updateStatus` 接受领域附加状态；未知域强制 `unknown-domain`；扩展域错配标记；`createRecord` 消费 recordType 白名单；新增 `migrateExtensions` |
| `src/domain-registry.js` | `replace` 拒绝 `schemaVersion` 回退 |
| `src/persona.js` | `shouldUpdatePersona` 接入自动演化（证据条数 + 时间跨度门槛） |
| `src/context.js` | 渲染「领域扩展」摘要行 |
| `src/episodes.js` | 类型/角色注册表改实例级（删除进程级 Set） |
| `src/extensions/medical/cases.js` | 导出 `MEDICAL_MEMORY_TABLES` |
| `src/config.js` | 记忆层新增 `approvalKey` 配置项并参与归一化；注释改指扩展目录 |
| `src/db.js` | `shared_knowledge` 部分唯一索引（旧库先去重）；注释修正 |
| `src/consolidator.js` | 认知整合时传入本批 Episode id |
| `test/*` | 新增 2 个辅助/回归文件；16 个测试文件预置角色卡；通用测试去医疗示例；公共知识写入补票据 |
| `docs/*` | PHASE4-continuity.md、DESIGN-phase3-sharing.md、test/README.md、CHANGELOG.md 同步 |

---

## 2. Phase 3（6 项）

### 2.1 审批密钥生产注入机制（R-A2）
**问题：** 密钥只从 `process.env.DSH_BRAIN_APPROVAL_KEY` 读，生产无注入手段，未配置时所有授权永久 pending。

**改动：**
- `sharing.js` 新增 `configureApprovalKey(secret)`（进程内注入）、`approvalKeyStatus()`（只报来源，不返回密钥）、`DSH_BRAIN_APPROVAL_KEY_FILE` 文件注入。
- 解析顺序：`config.approvalKey` → `DSH_BRAIN_APPROVAL_KEY` → `DSH_BRAIN_APPROVAL_KEY_FILE`。
- `config.js` 新增记忆层 `approvalKey` 配置项（此前会被归一化丢弃，属于本轮发现的配套缺陷）。
- `memory.js` 创建服务时转发 config 密钥；`init()` 打印 `approval-key-ready`（含来源）或 `approval-key-missing`（附配置提示）。

**验证：** `followup-v382` 第 1 项（无密钥 fail-closed、注入后可用）与第 2 项（config 路径生效、不依赖 env）。

### 2.2 setCharacter 角色存在性（R-R1）
**改动：** `memory.js` 新增 `characterExists()`；`setCharacter` 在 `characters` 表非空时拒绝未注册角色（返回 `null` + `session-character-rejected` 日志）；表为空（还没有角色卡）时保留单角色初始部署兼容。

**验证：** `followup-v382` 第 3 项；测试侧新增 `test/character-fixture.mjs`，16 个测试文件在绑定角色前先建角色卡。

### 2.3 观察关联 Entity/Episode 接线（R-E1）
**改动：**
- `consolidator.js` 调 `cognitiveIngest({ turns, episodeId })`。
- `memory.js` 的 `cognitiveIngest` 为每条观察计算「唯一命中的实体」并传入 `entityId`；
  `episodeId` 先经 `structuredEpisodeId()` 过滤，只接受 `episodes` 表里属于该角色的 id。
- `cognition.js` 的 `createObservation` 在 store 层校验实体/Episode 归属（R-C1），
  直接使用 store 的调用方也不能越权挂接；校验失败只丢该关联，**不丢观察**（S2 修复）。

**验证：** `followup-v382` 第 4 项（他人实体只丢关联）与新增 S1 项（传 `memory_episodes` id 时观察仍落库）。

### 2.4 人格阈值接入自动链路（R-E2）
**改动：** `persona.js` 新增证据累计（meta `persona.evidence.<characterId>`）与 `personaEvidenceGate`：首次演化放行（按该角色是否已有 `auto-collect` 历史判定，S3 修正）；之后需 `shouldUpdatePersona({evidenceCount, spanDays})` 通过（≥2 条证据且跨度 ≥1 天）才写人格，未通过只累计、不改写，并写 `persona-collect-gated` 日志。

**验证：** `followup-v382` 第 5 项（首次写历史、第二次被挡）。

### 2.5 shared_knowledge 唯一约束（R-S1）
**改动：** `db.js` 新增 `(grant_id, source_resource_type, source_resource_id)` 部分唯一索引（`source_resource_id IS NOT NULL`）；旧库打开时先去重再建索引；`createSharedKnowledge` 遇到唯一冲突时读回既有行保持幂等。

**验证：** `followup-v382` 第 6 项；`verify-phase3-v3.mjs` CON-04 由 FAIL 转 PASS。

### 2.6 公共知识写入审批（R-P1）
**改动：** `sharing.js` 新增 `issuePublicKnowledgeTicket` / `verifyPublicKnowledgeTicket`（域 + 标题绑定、5 分钟 TTL、HMAC，复用同一密钥）；`memory.publicKnowledgePut(input, { approval })` 无票据返回 `null` 并写 `public-knowledge-write-rejected`。

**验证：** `followup-v382` 第 7 项（无票据拒绝、票据通过、票据不能换标题复用）。

---

## 3. Phase 4（5 项）

### 3.1 领域附加状态（P4V-12）
**改动：** `continuity.js` 的 store 注入 `validateStatus` / `canTransition`；`updateStatus` 对非核心状态先经注册表校验，再按领域声明的迁移判断；核心 5 态仍由本模块状态机裁决。

**验证：** `followup-v382` 第 8 项（blocked → released 成功、未声明状态拒绝）。

### 3.2 扩展校验三处（P4V-08/09/10）
- **P4V-08**：未知域（`unknown === true`）强制 `status='unknown-domain'`，显式 `valid` 被覆盖并写 `continuity-extension-status-coerced`。
- **P4V-09**：显式 `domainKey` 与记录领域不一致时仍允许（记录是通用容器），但返回值带 `domainMismatch: true`、审计摘要标 `(domain-mismatch)`、写日志。
- **P4V-10**：`domain-registry.js` 的 `replace` 拒绝 `schemaVersion` 回退（`schema-version-regression`）。

**验证：** `followup-v382` 第 9、10、11 项。

### 3.3 自定义域注册入口 + recordType 白名单（P4V-11/02）
- `memory.js` 暴露 `domainRegistryRegister / SupportsRecordType / ValidateStatus / GetLifecycle`。
- `createRecord` 消费 `supportsRecordType`：显式非法 `recordType` 返回 `null`；未显式给时退到白名单首项。

**验证：** `followup-v382` 第 12 项。

### 3.4 Composer 加载 Domain Extension（U1）
**改动：** `composeContinuity` 增加 `extension` 字段（只读、带角色边界）；`context.js` 渲染 `领域扩展：<domain>@v<n> <key=value…>` 短摘要，参与同一行级预算，无扩展不输出。

**验证：** `followup-v382` 第 13 项（compose 带 extension、渲染文本含域名）。

### 3.5 shared continuity（U2）
**改动：** `GRANT_RESOURCE_TYPES` / `SCOPE_RESOURCE` 增加 `continuity_record`；`accessGrantCreate` 支持该资源（按 `record_id` 校验归属）；`shareableContent` 交付标题 + 摘要 + 最近 3 条知识（不复制扩展正文）。

**验证：** `followup-v382` 第 14 项（创建 pending → 票据批准 → B 交付到内容，且不写 B 的 observation）。

### 3.6 schema 迁移器（U3）
**改动：** `continuity.js` 新增 `migrateExtensions`：按角色/可选领域扫描 `schema_version < toVersion` 的行，逐行调用 `migrate(data, fromVersion)`，迁移结果必须通过当前领域校验才写回，并写 `extension_migrated` 审计；失败行不落库、返回 `errors`。`memory.continuityExtensionMigrate` 暴露同一能力（角色边界一致）。

**验证：** `followup-v382` 第 15 项（v1→v2 迁移成功；迁移函数抛错时不落库、版本不变）。

---

## 4. Phase 2（4 项）

1. **reset 去医疗硬编码**：`memory.reset()` 不再点名 `cases/encounters/case_notes`，改为读取 `MEDICAL_MEMORY_TABLES`（扩展模块声明）。
2. **旧注释**：`db.js` / `config.js` 里 `src/cases.js` 改为 `src/extensions/medical/cases.js`。
3. **Episode 注册表**：删除进程级 `Set`；`registerEpisodeTypes/registerParticipantRoles` 改为返回实例级描述符，`episodeTypes()/participantRoles()` 只返回核心默认值，关域实例不再被污染。
4. **测试 patient 示例**：`e2e / fixes / isolation / phase3-1` 的通用示例改为客户/项目语境；医疗域测试（`case / entity / phase2-4 / phase2-5 / review-followup`）保留。

---

## 5. 测试与证据

| 产物 | 说明 |
|---|---|
| `_review/v3-full-*.log` | 41 个入口全量日志，`TOTAL_FAIL=0`（S1–S4 修复后重跑） |
| `_review/v382-verify-phase3.log` | `verify-phase3-v3.mjs` 复核：`PASS=53 FAIL=0` |
| `test/followup-v382.test.mjs` | 16 项回归（密钥/角色/观察归属/人格门槛/唯一约束/公共知识票据/领域状态/白名单/迁移器/Composer/shared continuity/Episode 注册表/S1 回归） |
| `test/character-fixture.mjs` | 测试角色预置辅助（`setCharacter` 现在要求角色存在） |
| `_review/phase3-phase4-audit-v4.md` | 独立审查代理的完整复核报告 |
| `_review/audit-v4b/` | 审查代理的 3 个自写探针与 JSON 结果 |
| `_review/AUDIT-NOTES-v382.md` | 旧 v3 脚本断言反转说明（给复核者） |

---

## 6. 独立审查结论

审查代理（`audit-v4b`）只读复核，未修改 `src/ test/ docs/`；基线为自写 3 个探针 + 41 入口全量重跑（`TOTAL_FAIL=0`）。
原始 12 项判定：

| # | 项 | 审查判定 |
|---|---|---|
| 1 | 审批密钥注入 / 无密钥 fail-closed | **closed** |
| 2 | setCharacter 角色存在性 | **closed** |
| 3 | 观察关联 Entity/Episode + 人格阈值进生产链路 | **partial**（Entity / persona ✅，Episode 因 id 空间错配 ❌） |
| 4 | shared_knowledge 唯一约束 + 公共知识审批 | **closed** |
| 5 | updateStatus 接受领域附加状态 | **closed** |
| 6 | 未知域不伪装 / 域错配标记 / replace 不回退 | **closed** |
| 7 | memory 域注册入口 + recordType 白名单 | **closed** |
| 8 | Composer 扩展 / shared continuity / 迁移器 | **closed** |
| 9 | reset 去硬编码医疗表 | **closed** |
| 10 | db/config 注释 | **closed** |
| 11 | Episode 注册表实例级 | **closed** |
| 12 | 通用测试 patient 示例清理 | **partial**（`entity.test`、`isolation` 匿名病例残留） |

### 6.1 审查发现的新问题与处置

| ID | 严重度 | 问题 | 处置 |
|---|---|---|---|
| S1 | **高** | 生产链路 id 空间错配：consolidator 传 `memory_episodes` 的 `ep-…` id，`cognition.createObservation` 却查 `episodes` 表 → 校验失败 → 观察/观点/关系**整批静默丢失** | **已修**：`memory.js` 新增 `structuredEpisodeId()`，只接受结构化 Episode id，summary id 显式跳过并写 `cognitive-episode-id-skipped` 日志；观察照常落库 |
| S2 | 中 | 归属校验失败丢整条观察，放大 S1 | **已修**：`createObservation` 改为「只丢关联、保留观察」+ `observation-link-rejected` 日志 |
| S3 | 中低 | `persona` 的「首次快照放行」分支不可达（init 已预置 traits 行） | **已修**：改用 `auto-collect` 历史条数判定首次演化 |
| S4 | 低 | characters 非空但无 `self` 行时，默认绑定被误拒 | **已修**：默认角色 `self` 恒允许 |
| S5 | 低 | 公共知识票据不绑定内容，有效期内可覆盖同 `(domain,title)` 正文 | 未修（票据语义为「授权写该标题条目」），已在文档标注 |
| S6 | 低 | `entities.js` 缺省默认医疗开启（fail-open），导致通用测试继续用 patient 示例 | 未修（需改实体层默认 + 多个测试，独立变更） |
| S7 | 低 | 旧库去重注释写「保留最早一行」，实际按 `MIN(id)` | 未修（注释口径问题） |
| S8 | 低 | 未注入 registry 的 store 迁移器不校验就写库 | 未修（memory 层总注入 → 生产 fail-closed） |
| S9 | 低 | 同一事项多次授权给同一接收者会产生多条 shared_knowledge | 未修（唯一键含 grant_id，符合现语义） |
| S10 | 低 | 未知域记录的附加状态按 fallback 域判定 | 未修（边界语义，文档未禁止） |

### 6.2 修复后复验

- **全量**：41 个入口 `TOTAL_FAIL=0`（修复后重跑，`_review/v3-full-*.log`）。
- **自写复核**：`verify-phase3-v3.mjs` `PASS=53 FAIL=0`。
- **审查代理探针重跑**：
  - `probe-constraints`：`PASS=7 FAIL=0`（越权/票据/迁移器约束未被破坏）。
  - `probe-phase4-phase2`：`PASS=33 FAIL=1`（唯一 FAIL 是第 12 项 patient 示例，未修）。
  - `probe-phase3`：`PASS=20 FAIL=4`；4 个 FAIL 均为**旧断言与新语义不符**，不是回归：
    - `P3-3b` 期望「观察挂到 consolidator 的 summary episode」→ 新语义显式跳过（两套 id 空间不通）；
    - `P3-3d` 期望「越权关联整条拒绝且不落库」→ 新语义保留观察、只丢关联（S2）；
    - `P3-3p1/p2` 期望「首次 collect 被门槛挡住」→ 新语义首次放行（S3 修复目标）。

### 6.3 最终判定

- Phase 4 全部、Phase 3 的 1/2/4/5/6 项、Phase 2 的 9/10/11 项：**可关闭**。
- Phase 3 第 3 项：从「静默丢数据」修到「不丢数据、Entity/人格已接」，但 **Episode 关联在生产 consolidator 路径仍不生效**——根本原因是 consolidator 不产出结构化 Episode；判 **partial**。
- Phase 2 第 12 项：判 **partial**（S6 未修）。

---

## 7. 风险与未做项

- **Episode 关联的遗留缺口**：要让 consolidator 的观察真正挂到 Episode，需要整理流程创建/映射一个结构化 Episode（或让 `cognitiveIngest` 接收结构化 id）。当前修法是「不丢数据 + 显式跳过」，没有伪造关联。
- **S6（实体层缺省医疗开启）**：`entities.js` 的 `domainsOf()` 缺省仍为开启，通用测试因此保留 patient 示例；关闭它需要同步改 `entity.test` 等多个测试，属独立变更。
- **S5/S9/S10**：低危语义边界，已在审查报告记录，未改代码。
- **`config.approvalKey`**：新增配置项打通注入路径；要求只记录来源、不打印密钥（已实现）。旧 profile 若把密钥写进记忆层配置，需自行评估日志暴露风险。
- **`domainMismatch`**：标记而非拒绝——现有契约允许 `general_event` 记录承载领域切片，收紧需同步改契约与测试。
- **`dsh-brain-push`**：本机无 git 命令，未同步镜像仓库。
