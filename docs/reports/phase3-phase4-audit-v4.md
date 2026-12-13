# v3.8.2 Phase 3 / Phase 4 独立复核报告（v4）

- **复核对象**：`dsh-brain-main` v3.8.2（`package.json` version=3.8.2，schema 14）
- **复核者**：`audit-v4b`（独立只读复核；未修改 `src/`、`test/`、`docs/`，脚本与产物全部在 `_review/`）
- **复核日期**：2026-12-14
- **复核方式**：自写 3 个探测脚本，以宿主身份挂载真实插件（`src/plugins/memory.js|persona.js|context.js`），拿到 service 与底层 SQLite 句柄后直接调服务 + 查表；**未复用** `test/followup-v382.test.mjs` 或 `_review/verify-*.mjs` 的断言。
- **基线**：全量 41 个入口重跑 `TOTAL_FAIL=0`（`_review/audit-v4b/full-suite-rerun.log`，41 行 `PASS`）。

---

## 一、结论摘要表（12 项）

| # | 复核项 | 判定 | 关键证据 |
|---|---|---|---|
| P3-1 | 审批密钥生产注入机制；无密钥 fail-closed | **closed** | `P3-1a`~`P3-1i`（9/9 PASS） |
| P3-2 | `setCharacter` 校验 `characters` 表 | **closed** | `P3-2a`~`P3-2f`（6/6 PASS，含误拒探测 `P3-2d` 边界） |
| P3-3 | 观察关联 Entity/Episode、人格阈值进入生产链路 | **partial** | Entity ✅ `P3-3a`；**Episode 生产断链 ❌ `P3-3b`**（反证 `P3-3c`）；persona 门槛 ✅ `P3-3p1`~`P3-3p4` |
| P3-4 | `shared_knowledge` 唯一约束；公共知识写入审批 | **closed** | `C-01`~`C-05b`、`SEC-PK1`、`P3-1d/f/g` |
| P4-5 | `updateStatus` 接受领域附加状态 | **closed** | `P4-5a`~`P4-5e` |
| P4-6 | 未知域不被 `status:'valid'` 伪装；域错配被标记；`replace` 不回退 `schemaVersion` | **closed** | `P4-6a`~`P4-6e` |
| P4-7 | `memory` 有自定义域注册入口；`supportedRecordTypes` 被消费 | **closed** | `P4-7a`~`P4-7g` |
| P4-8 | Composer 加载 Domain Extension；shared continuity；schema 迁移器 | **closed** | `P4-8a`~`P4-8j`、`C-06`、`C-08` |
| P2-9 | `reset` 不再硬编码医疗表名 | **closed** | `P2-9a`~`P2-9c` |
| P2-10 | `db`/`config` 注释不再指向 `src/cases.js` | **closed** | `P2-10` |
| P2-11 | Episode 注册表实例级、不污染关域实例 | **closed** | `P2-11a`~`P2-11c` |
| P2-12 | 通用测试的 patient 示例清理（医疗域测试保留） | **partial** | `P2-12a`（仍有残留）、`P2-12b`（根因：实体层默认医疗开启） |

**计**：closed 10、partial 2、open 0。partial 两项各自带一个可定位的新缺陷（`S1`、`S6`，见第三节）。

---

## 二、逐项证据

### P3-1 审批密钥生产注入机制 + 无密钥 fail-closed → **closed**

源码：
- `src/sharing.js:63-66` `configureApprovalKey`（进程内注入，优先级最高）、`:68-78` `readApprovalKeyFile`、`:81-88` `approvalKeyStatus`（不返回密钥本体）、`:90-95` `approvalSecret`（config > env > file）。
- `src/config.js:57`（`approvalKey` 默认 ''）、`:323`（归一化）；`src/memory.js:791-797`（只在 config 有值时注入）、`:1852-1859`（启动日志 `approval-key-ready|missing`）。

实测（每次用独立 dataDir 新建服务，读 `<dataDir>/brain.log` 校验事件）：

| ID | 场景 | 结果 |
|---|---|---|
| `P3-1a` | 三处都没配置 | `approvalKeyStatus()={configured:false,source:'none'}`；`issueApprovalTicket`/`issuePublicKnowledgeTicket` 均 `null` |
| `P3-1b` | 启动日志 | 有 `approval-key-missing`，无 `approval-key-ready` |
| `P3-1c` | 用「外部正确密钥」手工签的合法票据 | `accessGrantApprove → null`，DB 仍 `pending`（无密钥时票据不可验证 → 授权永久 pending） |
| `P3-1d` | 公共知识写入（无票据 / 伪造签名） | 均 `null`，`public_knowledge` 0 行 |
| `P3-1e` | env 注入 | `source:'env'`、日志 `approval-key-ready`、宿主票据使 grant → `active` |
| `P3-1f` | 公共知识 | 有票据成功（`pk-…`）、无票据拒绝 |
| `P3-1g` | `config.approvalKey` 与 env 同时存在 | `source:'config'`；env 密钥签的票据被拒（`invalid-or-expired-ticket`），config 密钥签的通过 |
| `P3-1h` | 仅 `DSH_BRAIN_APPROVAL_KEY_FILE` | `source:'file'`，文件内容作为密钥可完成批准 |
| `P3-1i` | 密钥文件不可读 | `configured:false`，不抛错、不降级为可用 |

结论：注入链路真实生效（4 条来源 + 优先级正确），缺密钥时全链路 fail-closed 且有显式告警。**残余**：`memory.js:791-797` 只在 config 非空时注入，无法用 config 显式清空 env 注入的密钥（低风险，非缺陷）。

### P3-2 `setCharacter` 校验 `characters` 表 → **closed**

源码：`src/memory.js:918-929`（`characterExists`：表空→`true` 兼容单角色；非空→必须存在该 id）、`:946-973`（拒绝时直接 `return null`，不写 `session_character`，写 `session-character-rejected`）。

实测：

| ID | 场景 | 结果 |
|---|---|---|
| `P3-2a` | `characters` 空表绑定 `self` | 成功（单角色兼容保留） |
| `P3-2b` | 有角色卡时绑定未注册 `c-ghost` | `null`；`session_character` 无该行；日志 `session-character-rejected{reason:'unknown-character'}` |
| `P3-2c` | 已注册角色 `c-A` | 成功，DB `character_id='c-A'` |
| `P3-2e` | `self` 卡存在时默认绑定 | 成功（无误拒） |
| `P3-2f` | 已绑定 `c-A` 时尝试切到 `c-ghost` | 拒绝，既有绑定保持 `c-A`（无半更新） |
| `P3-2d` | **误拒探测**：`characters` 有卡但没有 `self` 行时绑定默认角色 | 被拒（`characterExists` 只看表是否为空，不把 `DEFAULT_CHARACTER_ID` 视为隐式存在） |

`P3-2d` 记为低风险边界（见 `S4`）：生产 `CharacterStore.ensure()` 会建 `self` 卡，正常路径不受影响。

### P3-3 观察关联 Entity/Episode、人格阈值进入生产链路 → **partial**

**Entity 关联（通过）**：`src/memory.js:5189` 用 `firstEntityIdForText`（`:3782-3793`，`resolveMentions(..., {characterId})` 只在本角色内解析）。
`P3-3a`：`cognitiveIngest({turns})` 后 `observations=1`，`entity_id` = 唯一命中的 `ent-…`（断言与 DB 双向核对）。

**store 层归属校验（通过）**：`src/cognition.js:282-287`（创建时校验 entity/episode 属主）、`:361-381`（`linkObservation` 同规则）。
`P3-3d`：`createObservation({characterId:'c-A', entityId:<c-B 的实体>}) → null`，DB 0 行；不存在的 `episodeId` 同样 `null`。
`P3-3e`：`linkObservation` 跨角色实体 → `null`，DB `entity_id` 仍 `NULL`。

**Episode 关联（生产链路断链 ❌）**：
- `src/consolidator.js:539` 生成 `episodeKey = 'ep-<turn>-<turn>'`，`:569-580` `memory.rememberEpisode({id: episodeKey})` 返回 `{episodeId}`（写的是 **`memory_episodes`** 表，`src/memory.js:3046-3103`）；`:644` 把该 `episodeId` 传给 `memory.cognitiveIngest({turns, episodeId})`。
- `src/memory.js:5190-5193` 原样透传为 `cognition.createObservation({episodeId})`；`src/cognition.js:143` 的校验语句是 `SELECT id FROM episodes WHERE id = ? AND character_id = ?` —— 查的是 **结构化 `episodes`** 表；`:287` 校验不过直接 `return null`（整条观察丢弃）。
- `P3-3b`：`memory.rememberEpisode(...)` 得到真实 `episodeId='ep-turn-p3-2-turn-p3-2'`，`memory_episodes` 存在、`episodes` 不存在 → `cognitiveIngest` 返回 `{observations:0, beliefs:0, relationships:0}`，`observations` 表 0 行。
- `P3-3c`（反证）：把 `episodeId` 换成结构化 `episodes` 表真实 id → `observations=1` 且 `episode_id` 正确落库。证明根因是 **id 空间不一致**，不是权限或数据问题。

影响：只要整理批次产出了摘要（`episodeId !== null`，规则模式常态），该批 **观察 / 观点 / 关系全部静默丢失**（无 quarantine、无错误日志、`cognitive-ingest-failed` 不触发）。R-E1「观察关联 Entity/Episode 进生产」的 Episode 半边实际不可用，并顺带让认知层停止累积。→ 新缺陷 `S1`（高）。

**persona 证据门槛（生效，但有次生问题）**：`src/persona.js:18`（import）、`:405-435`（`personaEvidenceGate`）、`:455-483`（`collect` 接入，未达标只记 `persona-collect-gated` 不改写）。
- `P3-3p1`：`persona.init` 已预置 8 行默认 `persona_traits`，因此 `existing===0` 的「首次快照放行」分支**不可达** —— 部署后第一次 `collect` 就被门槛拦住（`reasons` 含 `insufficient-evidence`）。→ 新缺陷 `S3`（中低）。
- `P3-3p2`：连续第二次 `collect` 仍被拦（traits 值不变，证据计数累计到 2）。
- `P3-3p3`：把 `persona.evidence.self` 置为 `{count:1, firstAt:now-2d}` 后放行，人格真实更新（`directness 0.5 → 0.55`），计数重置为 0。
- `P3-3p4`：放行后紧接的变化重新被拦（约「每天最多演化一次」）。

### P3-4 `shared_knowledge` 唯一约束 + 公共知识写入审批 → **closed**

源码：`src/db.js:718-743` `ensureSharedKnowledgeUnique`（先 `DELETE … NOT IN (SELECT MIN(id) … GROUP BY grant_id, type, resource_id)` 去重，再建部分唯一索引 `WHERE source_resource_id IS NOT NULL`），调用点 `:865-866`；`src/sharing.js:665-674`（唯一冲突时读回既有行，保持幂等）；`src/memory.js:5087-5104`（`publicKnowledgePut` 必须带宿主票据）；`src/sharing.js:130-176`（票据签发/校验，HMAC + 域 + 标题 + 主体 + TTL 5 分钟）。

实测：

| ID | 场景 | 结果 |
|---|---|---|
| `C-01` | 新库索引 | 存在 `idx_shared_knowledge_grant_resource`，`CREATE UNIQUE INDEX … WHERE source_resource_id IS NOT NULL` |
| `C-02` | 同一 grant 重复交付 | 两次返回同一 id，DB 1 行 |
| `C-03` | 绕过 store 直插同键行 | `UNIQUE constraint failed: shared_knowledge.grant_id, source_resource_type, source_resource_id`（跨进程并发防线真实生效） |
| `C-04` | `source_resource_id IS NULL`（curated） | 可多行（部分索引语义正确） |
| `C-05` | 旧库：DROP INDEX + 插 3 条重复 → 重新打开 | 3 → 1 行，索引自动重建 |
| `C-05b` | 保留哪一条 | 保留 `MIN(shared_knowledge_id)` 字符串最小者（不是「最早一行」，见 `S7`） |
| `SEC-PK1` | 公共知识票据换 title / 换 domain / 过期 | 全部拒绝且不落库 |
| `P3-1d/f/g` | 无票据 / 伪造签名 / 无密钥 | 全部拒绝 |

### P4-5 `updateStatus` 接受领域附加状态 → **closed**

源码：`src/continuity.js:1093-1173`（核心 5 态仍走 `STATUS_TRANSITIONS`；非核心态只在注入注册表且 `validateStatus` 通过时接受；跨域/未声明一律 `invalid-status`），配合 `src/domain-registry.js:1150-1179`、`1187-1222`。

实测：
- `P4-5a`：`software_project` 记录 `updateStatus('blocked') → ok:true`，DB `status='blocked'`。
- `P4-5b`：`blocked → released` 允许（领域 `transitions` 声明），timeline 写 `status_changed`。
- `P4-5c`：把 `general_task` 的 `waiting` 用到 `software_project` 记录上 → `invalid-status`（`unknown-status`）。
- `P4-5d`：未声明 `flying` → `invalid-status`。
- `P4-5e`（边界）：未知域记录（`domain_key` 归一为 `general_event`）可落 `planned` —— 附加状态按 fallback 域判定（见 `S10`）。

### P4-6 未知域不伪装 / 域错配标记 / `schemaVersion` 不回退 → **closed**

源码：`src/continuity.js:2109-2125`（`finalStatus = unknown ? 'unknown-domain' : …`，显式 `valid` 被强制并写 `continuity-extension-status-coerced`）、`:2025-2036`（`domainMismatch` 标记 + 日志）、`:2189-2204`（timeline 摘要带 `(domain-mismatch)`）；`src/domain-registry.js:972-987`（`replace` 时 `definition.schemaVersion < current.schemaVersion` → `schema-version-regression`）。

实测：
- `P4-6a`：未知域 `audit_ghost` + `status:'valid'` → 返回值与 DB 都是 `unknown-domain`、`unknown=1`，coercion 日志 1 条。
- `P4-6b`：`general_event` 记录 + `software_project` 扩展 → `ok:true` 且 `domainMismatch:true`、DB `domain_key='software_project'`、timeline `software_project@v1 (domain-mismatch)`、日志 1 条。
- `P4-6c`：同一错配路径提交 `risk_level:'high'` 缺 `mitigation` → `invalid-extension-data`，DB 保持原数据（**域错配不绕过声明域 schema**）。
- `P4-6d`：先注册 v2，再 `replace` v1 → `errors[0].code='schema-version-regression'`，注册表仍 v2。
- `P4-6e`：同版本 replace 与升级到 v3 都允许。

`domainMismatch` 只标记是否合理：**合理**。Record 是通用容器（`general_event` 记录后补 `software_project` 切片是文档化用法），数据仍按声明域 schema 校验、三处可见（返回值 / timeline / 日志）；但建议后续提供 `strictDomain: true` 的 fail-closed 开关，因为 Composer 会把 `software_project@v1` 渲染到一条 `general_event` 记录下，跨域语义可能让读者误判记录归属。

### P4-7 自定义域注册入口 + `supportedRecordTypes` 被消费 → **closed**

源码：`src/memory.js:5139-5150`（`domainRegistryRegister/SupportsRecordType/ValidateStatus/GetLifecycle`）、`:1243-1249`（注册表单例，`includeMedical` 随 `config.domains.medical`）；`src/continuity.js:1006-1039`（显式非法 `recordType` → `null`；未显式给 → 退到白名单首项）；`src/domain-registry.js:1224-1243`。

实测：
- `P4-7a`：`domainRegistryRegister({domainKey:'audit_custom', supportedRecordTypes:['audit_item','audit_check'], optionalLifecycle:['opened','closed']}) → ok:true`。
- `P4-7b`：`createRecord` 的 `domainKey/rawDomainKey` 保留 `audit_custom`（不降级）、`recordType='audit_item'`。
- `P4-7c`：显式 `recordType:'not_allowed'` → `null`，DB 0 行。
- `P4-7d`：不传 `recordType` → 落 `audit_item`（白名单首项，不是 `topic`）。
- `P4-7e`：`GetLifecycle.optional=['opened','closed']`；`ValidateStatus('opened')→ok`、`('nope')→error`。
- `P4-7f`：内置域同样消费白名单（`general_task` 拒绝 `project`）。
- `P4-7g`：未注册域 → `general_event` + `rawDomainKey` 原值保留。
- `C-09`：注册表默认 5 个内置域、不含 `medical`（需显式 `includeMedical`/`registerMedical`）。

### P4-8 Composer 扩展 / shared continuity / schema 迁移器 → **closed**

源码：`src/memory.js:1175-1232`（`composeContinuity`，`:1188-1219` 带 `extension`）、`:1312-1329`（`shareableContent` 的 `continuity_record` 分支：只交付引用 + 至多 3 条知识短文本）、`:5020-5037`（`continuityExtensionMigrate`）；`src/context.js:385-404`（渲染 `[SELF_EXPERIENCE] 领域扩展：<domain>@v<n> …`）；`src/continuity.js:2244-2369`（迁移器）；`src/sharing.js:24-32`/`:197-203`（`continuity_record` 在 `GRANT_RESOURCE_TYPES` 与 `single_resource` 范围内）。

实测：
- `P4-8a`：`compose.continuity.extension` = `{domainKey:'software_project', status:'valid'}`；`context.assemble(...)` 文本含 `[SELF_EXPERIENCE] 领域扩展：software_project@v1 repo_path="C:/repo/x"，risk_level="medium"`（同一 Host ctx 挂 memory+persona+context，`context` 才能拿到 `brainMemory`）。
- `P4-8b`：`continuity_record` 授权交付成功，`shared_knowledge.source_resource_type='continuity_record'`，内容 `[事项] 上下文用项目（candidate）；摘要：…`；接收角色 `continuity_records` **0 行**（共享≠继承）。
- `P4-8d`：`episode_summary`/`curated_summary` + `continuity_record` → `createGrant` 返回 `null`。
- `P4-8j`：`c-A` 想授权 `c-B` 的事项给 `c-C` → `createGrant` 直接 `null`（`src/memory.js:4610-4627` 按 `owner` 查 `continuity_records` 归属）。
- `P4-8e`：3 条 v1 扩展 → 注册 v2（`replace`）→ 迁移：`migrated=1`，合法行 `schema_version=2 / status='valid' / data.stage='done'`，timeline `extension_migrated`；两条失败行仍 v1。
- `P4-8f`：迁移结果不合 v2 schema → `migration-validation-failed`；`migrate()` 抛错 → `migrator-threw`；**均不落库**。
- `P4-8g`：再跑一次 `migrated=0`，已升级行不再扫描（`scanned` 只剩 2 条失败行）。
- `P4-8h`：`toVersion:99`（越过注册表 schemaVersion）→ 按 v2 定义校验失败，`migrated=0`，行保持 v1。
- `P4-8i`：缺 `migrate` → `missing-migrator`；缺角色 → `missing-character`。
- `C-06`：未注入注册表时 `upsertExtension` 的 `status` 固定 `unvalidated`（不伪装 `valid`）。
- `C-08`：`memory` 层（注入注册表）迁移非法结果被拒、行保持 v1。

### P2-9 `reset` 不再硬编码医疗表名 → **closed**

源码：`src/memory.js:1052-1069`（`medicalMemoryTables()` 从扩展模块读 `MEDICAL_MEMORY_TABLES` 并按 `/^[a-z_]+$/` 白名单过滤，加载失败返回 `[]`）、`:3690-3694`（`reset` 遍历该清单，`tableExists` 守卫）；`src/extensions/medical/cases.js:40`（`MEDICAL_MEMORY_TABLES = ['cases','encounters','case_notes']`）；`src/cases.js`（14 行 shim，只有 `export * from './extensions/medical/cases.js'`）。

实测：
- `P2-9a`：`reset()` 正文无 `FROM cases|encounters|case_notes` 字面量，含 `medicalMemoryTables()`。
- `P2-9b`：**未启用**医疗域但旧库残留 `cases`/`encounters` 各 1 行 → `reset({backup:false})` 后都为 0（扩展声明清单不依赖域开关）。
- `P2-9c`：启用 `domains.medical` → `cases/encounters/case_notes` 由扩展自建（需先触发一次 `caseList`，表是懒建），插入一行后 `reset` → 0。

### P2-10 `db`/`config` 注释不再指向 `src/cases.js` → **closed**

`P2-10`：两文件里 4 处提到 `cases.js` 全部指向 `src/extensions/medical/cases.js`（`db.js:412`、`db.js:682`、`config.js:40`、`config.js:63`），无 `src/cases.js` / `require('./cases.js')` 陈旧引用；`src/cases.js` 本身只剩 re-export shim。

### P2-11 Episode 注册表实例级 → **closed**

源码：`src/episodes.js:58-103`（`registerEpisodeTypes`/`registerParticipantRoles` 只返回描述符，`episodeTypes()` 只含核心默认）、`:122-139`（`allowedTypes/allowedRoles` 由实例参数构造）；`src/memory.js:1081-1086`（只有 `domains.medical` 才传 `domainTypes:['case']`）。

实测：
- `P2-11a`：`registerEpisodeTypes(['case'])` 后 `episodeTypes()` 仍是 `['conversation','task','event','other']`（无进程级副作用）。
- `P2-11b`：同进程并存「开医疗域实例」与「关域实例」：开域 `episode_type='case'`，关域 `'event'`；即便再调用一次 `registerEpisodeTypes(['case'])` 后新建裸 store（`createEpisodeStore({db})`），关域库仍写 `'event'` —— 旧全局 Set 污染已消除。
- `P2-11c`：参与者角色同样实例隔离（开域 `patient`，关域降级 `other`）。

### P2-12 通用测试的 patient 示例清理 → **partial**

`P2-12a`（FAIL）：扫描 `test/*.mjs` 的 `patient|患者|病例|doctor|医生` 命中，排除医疗扩展自测（`case/phase2-4/phase2-5`）、关域反向用例（`phase2-generic`）、含医疗用例说明的混合套件（`review-followup`）与领域注册表测试（`phase4-3`）后，仍有：

| 文件 | 命中 | 性质 |
|---|---|---|
| `test/entity.test.mjs` | 25 | **实质残留**：`kind:'patient'`×6、`'患者张三'` 等示例（通用实体层测试） |
| `test/isolation.test.mjs` | 5 | **实质残留**：匿名病例跨角色用例 |
| `test/fixes.test.mjs` | 2 | 措辞残留（断言消息里的「病例」） |
| `test/phase3-1.test.mjs` | 17 | 变量名 `patient`（实际 `kind:'person'`，仅命名残留） |
| `test/e2e.mjs` / `test/role.test.mjs` | 2 / 1 | 注释与配置文案残留 |
| `test/phase2-1.test.mjs` / `phase2-2.test.mjs` | 2 / 2 | 已清理（命中都在「不再借用 patient」的说明注释里） |

`P2-12b`（PASS，根因）：`src/entities.js:57-67` 的 `domainsOf()` 对**未传 `domains`** 的调用返回 `{medical:true}`（`:595-599` 注释说明是为兼容低层旧调用），因此 `createEntityStore({db})` / `entityKindsOf()` 默认仍产出 `patient`；`memory.js` 作为生产入口始终显式传 `{medical: config.domains.medical}`。这就是 `entity.test.mjs` 能长期沿用 `patient` 示例的原因 —— 通用测试未强制走「关域」路径（见 `S6`）。

---

## 三、新发现问题（按严重度）

### S1【高】生产链路把 `memory_episodes` 的 id 当作结构化 `episodes` 的 id 传给归属校验，导致认知整批静默丢失

- **位置**：`src/consolidator.js:539`、`:569-580`、`:644`；`src/memory.js:5189-5193`；`src/cognition.js:143`、`:286-287`。
- **机制**：整理器用 `ep-<首轮>-<末轮>` 写 `memory_episodes` 并回传 `episodeId` → `cognitiveIngest` 透传给 `createObservation` → store 层用 `episodes` 表校验 → 查不到 → `return null` → 观察不落库（连带观点/关系也不产生）。
- **证据**：`P3-3b`（`observations:0`，`memory_episodes` 有该行、`episodes` 无该行）；`P3-3c` 反证（换成结构化 id 后 `observations:1` 且正确关联）。
- **影响面**：只要整理批次产出摘要（常态），该批认知数据全丢；且无 quarantine、无 error 级日志，属静默数据丢失。同时使 R-E1 的「Episode 关联」在真实链路完全不可用。
- **测试为何没发现**：只有 `test/phase3-spec.test.mjs:77/93` 调用 `cognitiveIngest`，且**不传 `episodeId`**；`test/followup-v382.test.mjs` 完全没有 `cognitiveIngest` 用例。
- **建议修法**：`memory.cognitiveIngest` 只在该 id 确实属于 `episodes` 表时才附加（先映射/校验），关联失败降级为「不关联但写入」；或在 `rememberEpisode` 侧同时产出结构化 Episode 并传其 id。修完应补一条「经 consolidator 路径整理后 observations > 0」的回归用例。

### S2【中】`createObservation` 归属校验失败会丢弃整条观察（而非只丢弃关联）

- **位置**：`src/cognition.js:286-287`（`if (entityKey !== null && selectEntityOwner…===undefined) return null`）。
- **影响**：任何调用方（含未来的整理器）传了不存在/跨角色的 `entityId`/`episodeId`，观察正文一起丢失；这正是 S1 从「少个关联」放大成「整批丢失」的原因。
- **建议**：归属校验失败时降级为「忽略该关联、照常写观察」，或返回结构化错误让调用方决定；至少在 `log` 里区分 `observation-rejected-foreign-entity` 与 `observation-created`。

### S3【中低】persona 证据门槛的「首次快照放行」分支不可达，部署首日人格不会演化

- **位置**：`src/persona.js:416-435`（`existing = COUNT(persona_traits WHERE character_id=?)`，`:425` `if (existing === 0) return allowed`），而 `persona.init` 已预置 8 行默认 traits。
- **证据**：`P3-3p1` — `traitsRowsBeforeCollect=8`，第一次 `collect` 就返回 `insufficient-evidence`。
- **实际语义**：门槛从「首日建立初始人格」变成「任何演化都要 2 条证据 + 跨 1 天」，即约「每天最多演化一次」（`P3-3p2/p3/p4` 证实）。
- **建议**：把「首次快照」判定改为「没有任何用户证据行/从未演化过（可查 `meta persona.updated_at.*` 或新加 `meta persona.evolved_once`）」，或修正注释把「首日不演化」写成预期行为。

### S4【低】`characters` 非空但没有 `self` 行时，默认角色绑定被拒

- **位置**：`src/memory.js:918-929`。
- **证据**：`P3-2d`（`characters` 只有 `c-only`，`setCharacter('s','')` → `null`，日志 `unknown-character`）。
- **影响**：只有「角色卡被删除/只建了非默认角色」的库会踩到；`identityPolicy=auto` 下未绑定会话仍可回退 `self`，实际影响有限。
- **建议**：把 `DEFAULT_CHARACTER_ID` 视为隐式存在（`id === 'self'` 时放行），或让 `CharacterStore.ensure()` 在打开时保证 `self` 行。

### S5【低】公共知识票据不绑定内容，有效期内可覆盖同 `(domain,title)` 正文

- **位置**：`src/sharing.js:154-157`（签名域只含 `domain|title|approverKind|approver|expiresAt`）。
- **证据**：`SEC-PK2`（同一票据第二次写入同标题，`content` 被改写为「被改写的内容」）。
- **判断**：票据语义是「授权写该条目」，覆盖仍在授权范围内；但宿主无法约束写入内容。若需要内容审批，应把内容摘要（hash）纳入票据。

### S6【低】实体层「不传 `domains`」默认医疗开启（低层 fail-open 默认）

- **位置**：`src/entities.js:57-67`（`domainsOf()` 缺省 `medical:true`）、`:595-599`。
- **证据**：`P2-12b`（`entityKindsOf()` 含 `patient`，`entityKindsOf({medical:false})` 不含）。
- **影响**：生产经 `memory.js` 显式关闭，无实际泄漏；但与 Phase 2「核心不依赖医疗语义」的目标不一致，并使通用测试继续沿用 `patient` 示例（`P2-12a`）。
- **建议**：默认改为关（需要旧行为的调用方显式传），或至少给 `domains` 参数缺失加一次性告警；同时把 `entity.test.mjs` 的示例改成 `person`/`client`。

### S7【低】旧库去重保留的是 `MIN(shared_knowledge_id)`，注释写「保留最早一行」

- **位置**：`src/db.js:727-743`（`NOT IN (SELECT MIN(shared_knowledge_id) …)`），注释 `:721`。
- **证据**：`C-05b`（先插 `shared-zzz-first`、后插 `shared-aaa-last`，去重后保留的是后者）。
- **影响**：`shortId` 带毫秒时间戳，通常与插入顺序一致；但同一毫秒内的重复行保留哪条不确定。建议改为按 `rowid` 或 `received_at` 保留最早，或修正注释口径。

### S8【低/设计边界】未注入 `domainRegistry` 的 continuity store，迁移器不校验就写库

- **位置**：`src/continuity.js:2306-2328`（`extensionValidator === null` 时跳过校验直接写回）、`:2074-2077`（`upsertExtension` 侧同源分支）。
- **证据**：`C-07`（直接 `createContinuityStore({db})` 迁移，非法结构 `{任意非法结构:[1,2,3]}` 被写成 v2/`unvalidated`）；对照 `C-08`（`memory` 层 fail-closed）。
- **判断**：`memory.js:1154` 总是注入注册表，生产链路安全；此边界只对绕过 memory 层直接构造 store 的代码成立。建议迁移器在 `extensionValidator === null` 时直接 `ok:false`（与「迁移必须先校验」的注释一致）。

### S9【低】同一事项多次授权给同一接收者会产生多条 `shared_knowledge`

- **位置**：唯一索引键是 `(grant_id, resource_type, resource_id)`（`src/db.js:738`），不同 grant 不冲突。
- **证据**：`P4-8c`（同一 `recordId` 第二次授权后交付成功，`sharedRowsForResource=2`）。
- **判断**：可解释为「每次分享是一次独立事件」，但接收方 Composer 会出现重复知识。若不需要，可在交付前按 `(recipient, resource_type, resource_id)` 去重。

### S10【低/边界】未知域记录的附加状态按 fallback 域（`general_event`）判定

- **位置**：`src/continuity.js:1107`（用归一后的 `record.domainKey` 调 `validateStatus`）。
- **证据**：`P4-5e`（`rawDomainKey='audit_ghost'` 的记录可落 `planned`）。
- **判断**：与「未知域受控降级到 `general_event`」一致的副作用，不构成越权（只是生命周期被 fallback 域约束）；建议在文档里写明。

---

## 四、回归/越权专项结论

| 检查 | 结论 | 证据 |
|---|---|---|
| `setCharacter` 是否误拒正常绑定 | 正常路径无误拒；仅 `S4` 一种边界（无 `self` 行）会被拒 | `P3-2a/c/e` |
| 票据绕过（公共知识） | 换 title / 换域 / 过期 / 伪造签名 / 无密钥全部拒绝且不落库 | `SEC-PK1`、`P3-1d/g` |
| 票据绕过（授权审批） | 无密钥时合法签名也验不过；env 密钥签的票据在 config 优先场景被拒 | `P3-1c`、`P3-1g` |
| `migrateExtensions` 是否把非法数据写库 | **memory 层不会**（结果不合 schema / 迁移抛错 / 越过 schemaVersion 都拒写）；仅绕过 memory 直接构造 store 时 fail-open（`S8`） | `P4-8e/f/h`、`C-08`、`C-07` |
| `domainMismatch` 只标记是否合理 | 合理（按声明域校验 + 返回值/timeline/日志三处可见 + 非法数据仍拒）；建议增加可选 fail-closed | `P4-6b/c` |
| `continuity_record` 共享是否越权 | 授权创建按 owner 查归属，跨角色直接 `null`；接收方无副本（共享≠继承） | `P4-8b/j` |
| Episode 注册表跨实例污染 | 已消除（关域实例/裸 store 均降级） | `P2-11b` |
| reset 是否会漏清或误清 | 医疗表由扩展声明清单驱动，启用/未启用两种库都清；核心表清理由原逻辑保证 | `P2-9a/b/c` |

---

## 五、最终判定

- **Phase 3**：`closed` 3 / `partial` 1。密钥注入、`setCharacter`、唯一约束与公共知识审批可以关闭；**第 3 项不能关闭**——Entity 关联与 persona 门槛已进生产链路，但 **Episode 关联因 id 空间错配在生产链路上完全不可用，并导致整理批次认知静默丢失（S1，高）**。S1 + S2 修复并把「经 consolidator 路径」的回归用例补上后，可关闭为 `closed`。
- **Phase 4**：4/4 `closed`。附加状态、未知域/域错配/版本回退、域注册与 recordType 白名单、Composer 扩展/shared continuity/迁移器均有实测支撑；残余仅为 `S8`（绕过 memory 的边界）与 `S9/S10`（边界语义，建议文档化）。
- **Phase 2**：3/4 `closed`，第 12 项 `partial`。`reset` 去硬编码、注释指向、Episode 实例化都可关闭；**「通用测试 patient 示例清理」不能关闭**——`entity.test.mjs`（6 处 `kind:'patient'`）与 `isolation.test.mjs`（匿名病例用例）仍在用医疗示例，根因是实体层缺省默认医疗开启（`S6`）。
- **总体**：**可以放行本轮 Phase 3/Phase 4/Phase 2 的主体修复，但必须先修 S1**（生产数据静默丢失，优先级高于其余全部问题）；S2/S3 建议同批修；S4~S10 可与后续迭代合并处理。

---

## 六、运行命令与产物

全部命令在工作区根 `C:\Users\Administrator\Documents\deepseek-harness\default-workspace` 执行，Node 为
`C:\Users\Administrator\AppData\Local\Programs\DSH NEXT\resources\runtime\x64\primary-runtime\dependencies\node\bin\node.exe`。

```bat
:: 全量测试基线（41 入口，TOTAL_FAIL=0）
call _review\run-full-v3.bat > _review\audit-v4b\full-suite-rerun.log 2>&1

:: 独立探测（自写，不依赖仓库测试断言）
node _review\audit-v4b\probe-phase3.mjs            > _review\audit-v4b\probe-phase3.log 2>&1
node _review\audit-v4b\probe-phase4-phase2.mjs     > _review\audit-v4b\probe-p4p2.log 2>&1
node _review\audit-v4b\probe-constraints.mjs       > _review\audit-v4b\probe-constraints.log 2>&1
```

产物（均位于 `_review/` 下）：

| 文件 | 内容 | 结果 |
|---|---|---|
| `_review/audit-v4b/probe-phase3.json` / `.log` | Phase 3 四项 + 密钥矩阵 + 越权探测 | PASS 23 / FAIL 1（`P3-3b`）/ INFO 2 |
| `_review/audit-v4b/probe-phase4-phase2.json` / `probe-p4p2.log` | Phase 4 四项 + Phase 2 四项 | PASS 33 / FAIL 1（`P2-12a`）/ INFO 2 |
| `_review/audit-v4b/probe-constraints.json` / `.log` | 唯一约束、旧库去重、迁移器边界 | PASS 7 / FAIL 0 / INFO 3 |
| `_review/audit-v4b/full-suite-rerun.log` | 全量 41 入口 | 41×PASS，`TOTAL_FAIL=0` |
| `_review/audit-v4b/harness.mjs` | 探测底座（最小 Host ctx + 多插件同 ctx 挂载 + 临时库） | — |
| `_review/audit-v4b/debug-assemble.mjs` | Composer 扩展渲染调试（定位「context 必须与 memory 同 ctx」） | — |

脚本只写 `os.tmpdir()` 下的临时 dataDir，不触碰仓库源码、仓库测试与用户数据目录。
