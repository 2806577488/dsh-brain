# Phase 4.1–4.4 独立复核报告（v3）

- **仓库**：`dsh-brain-push`（`@shenyue/dsh-brain`）
- **版本/提交**：`v3.8.0` / `5a91e2f`（`git status` 干净；`dsh-brain-main` 工作副本 `src/` 与其逐字节一致）
- **Node**：v24.22.3（`DSH NEXT/resources/runtime/.../node.exe`）
- **复核日期**：2026-12-14
- **基准**：`docs/PHASE4-continuity.md`（含 §10–§14）、`docs/ARCHITECTURE-unified.md` §6、`_review/phase4-conformance.md`
- **复核方式**：通读 `src/continuity.js`(2184) / `continuity-resolver.js`(420) / `domain-registry.js`(1242) / `memory.js` continuity 段 / `context.js` 接线段；实跑 5 个 phase4 测试与全量 39 个入口；自写 `_review/verify-phase4-v3.mjs` 直接查 DB（58 项断言，**58/58 通过**，明细见 `_review/verify-phase4-v3-result.json`）。
- **源码未改动**（本报告只新增 `_review/` 下的复核脚本与报告）。

## 0. 结论摘要

| 维度 | 结论 |
|---|---|
| 4.1 Record 契约 | **基本通过**，1 处契约缺口（初始 completed 无 `completed_at`）+ 1 处过滤语义不一致 |
| 4.2 知识/决策/行动/产物 | **通过**（类型、状态机、supersedes、幂等、审计、隔离全部验证）；2 条文档语义不可达、2 条低危边界 |
| 4.3 Domain Registry / extension | **主链路通过**；5 处残余缺陷（status 可伪装、领域错配、版本回退、附加状态不可落地、无自定义域注册入口） |
| 4.4 Resolver / 接线 | **Resolver 通过**（7 状态、无证据不猜、只读、隔离）；**Composer 接线不完整**（Episode/relations/Artifact 未注入、顺序与 §7 不一致） |
| 越权 | **未发现越权**：`options.characterId` 覆盖、continuity link、reset 清表、跨角色 record 全部 fail-closed |
| 未实现项 | 3 项确认：**Domain Extension 未进 Composer**、**shared continuity 未实现**（grant 资源类型不支持）、**无 schema 迁移器** |

测试：`phase4-1` 14/14、`phase4-2` 13/13、`phase4-3` 18/18、`phase4-context` 10/10、`phase4-resolver` 12/12；全量 39 个入口 `TOTAL_FAIL=0`（含 smoke 149/149、e2e 14/14）。

**缺陷总数 18（无阻断级；中/中低危 6、低危 12），未实现项 5（含 2 项与中危缺陷同源）。**

> 基准缺失说明：`_review/phase4-conformance.md` **不存在**（`_review/` 只有 phase2/phase3 的 conformance 文件）。本报告以 `PHASE4-continuity.md` §10–§14 与 `ARCHITECTURE-unified.md` §6 为准。

---

## 1. 4.1 契约检查

| # | 检查点 | 结果 | 证据 |
|---|---|---|---|
| 1.1 | 9 张核心表建表、`character_id` 全带、`extension_data` 懒建 | PASS | `verify S1.1/S1.2`；`continuity.js:129-287`、`:296-314` |
| 1.2 | `record_id` 稳定（显式 id 重复创建返回既有、不覆盖） | PASS | `verify S1.6`；`continuity.js:971-975` |
| 1.3 | `sourceTurnId` 幂等（同轮同标题不覆盖、同轮不同标题并存） | PASS | `verify S1.7`；`continuity.js:965-969` |
| 1.4 | `completed_at`：completed 写、archived 保留、re-open 清空 | PASS | `verify S1.8`；`continuity.js:1069` |
| 1.5 | 非法迁移拒绝、同状态 no-op、version 递增 | PASS | `verify S1.8/S1.36`；`continuity.js:42-48`、`:1052-1093` |
| 1.6 | `actor` / `sourceTurnId` 落审计（状态/关联/摘要/知识/决策/行动/产物） | PASS | `verify S1.8/S1.9/S1.20`；`continuity.js:1070-1083`、`:1327-1373` |
| 1.7 | `updateSummary`：只改派生字段、版本+1、`version-conflict`、审计、no-op | PASS | `verify S1.9`；`continuity.js:1320-1373` |
| 1.8 | `recordType` 透传 + `listRecords` 过滤 | PASS | `verify S1.10`；`continuity.js:922-925` |
| 1.9 | 未知 domain 降级 `general_event` + `raw_domain_key` 保留 | PASS | `verify S1.11`；`continuity.js:981-995` |
| 1.10 | relations：同类型幂等、禁自关联、方向 outgoing/incoming、类型过滤、旧关系不删 | PASS | `verify S1.12`；`continuity.js:1204-1279` |
| 1.11 | 关联表只存 id、不复制正文 | PASS | `verify S1.3`；`continuity.js:154-198` |
| 1.12 | **初始 `status='completed'` 时 `completed_at` 为空** | **缺陷 P4V-01** | `verify S1.37` → `{status:'completed', completedAt:null}`；根因 `continuity.js:446-451` 的 `completed_at` 为字面 `NULL` |
| 1.13 | **`listRecords` 过滤只认白名单**（自定义域/附加状态被静默忽略） | **缺陷 P4V-03** | `verify S1.38` → `filtered=29=total`；`verify S1.39` → `blocked` 过滤返回全量；`continuity.js:914-925` |

## 2. 4.2 检查（Knowledge / Decision / Action / Artifact）

| # | 检查点 | 结果 | 证据 |
|---|---|---|---|
| 2.1 | 知识 9 类型 + 类型/状态过滤 | PASS | `verify S1.13`；`continuity.js:50-61` |
| 2.2 | 知识幂等（同轮同类型同内容）与「同类不同内容并存」 | PASS | `verify S1.14`；索引 `continuity.js:280` |
| 2.3 | 假设不升级事实（无类型转换 API） | PASS | `verify S1.15` |
| 2.4 | 决策独立表、`supersedes_decision_id`、旧决策保留并标 `superseded` | PASS | `verify S1.16`；`continuity.js:1502-1588` |
| 2.5 | 决策状态机（终态 `superseded` 不可复活） | PASS | `verify S1.17`；`continuity.js:79-86` |
| 2.6 | Action 状态机 + `completed_at` 写/清语义 | PASS | `verify S1.18`；`continuity.js:1753-1754` |
| 2.7 | Artifact 只存引用（无 content/body 列）+ 同类型同引用幂等 | PASS | `verify S1.3/S1.19`；`continuity.js:251-263` |
| 2.8 | 审计事件只带引用、拒绝路径不留痕 | PASS | `verify S1.20`；`continuity.js:1446-1456` 等 |
| 2.9 | 跨角色/缺角色/缺记录 fail-closed | PASS | `verify S1.21`、`S2.4` |
| 2.10 | Action 文档语义「cancelled/blocked 保留完成时间」**不可达** | 缺陷 P4V-04 | `verify S1.18` → `completedToCancelled:false, invalid-transition`；`ACTION_TRANSITIONS.completed` 只允许 `in_progress/pending`（`continuity.js:102`） |
| 2.11 | 决策文档语义「回 proposed 清空 `decided_at`」**不可达** | 缺陷 P4V-05 | `DECISION_TRANSITIONS`（`continuity.js:79-86`）中无任何状态 → `proposed` |
| 2.12 | 同轮**同名**决策/行动被幂等吞掉（同名不同理由只留第一条） | 缺陷 P4V-06（低） | `continuity.js:1525-1528`、`:1690-1693`（键 = 记录+轮次+标题） |
| 2.13 | 知识初始 `status` 无创建态约束（可直接写 `superseded`/`retracted`） | 缺陷 P4V-07（低） | `continuity.js:1415-1418`、`:67` |

## 3. 4.3 检查（Domain Registry / extension）

| # | 检查点 | 结果 | 证据 |
|---|---|---|---|
| 3.1 | 内置 5 域、`medical` 默认未注册、`registerMedical` 幂等、`includeMedical` | PASS | `verify S1.22`；`domain-registry.js:942-1004` |
| 3.2 | `validateExtension`：合法/非法聚合/版本不匹配/非法版本 | PASS | `verify S1.23`；`domain-registry.js:1032-1109` |
| 3.3 | 未知域降级 `general_event` + `unknown:true` + `warnings` | PASS | `verify S1.24`；`domain-registry.js:1047-1053` |
| 3.4 | 生命周期隔离：附加状态只属声明域、核心状态全域、核心迁移委托 | PASS | `verify S1.25`；`domain-registry.js:1134-1206` |
| 3.5 | `extension_data` 懒建表、落库、同版本键序无关幂等、就地更新、升级、低版本拒绝 | PASS | `verify S1.26`；`continuity.js:601-626`、`:1935-2111` |
| 3.6 | extension 跨角色/缺角色/缺记录 fail-closed 且不落库 | PASS | `verify S1.27` |
| 3.7 | `createRecord` 领域标签与注册表联动（自定义域保留、未知降级+raw） | PASS | `verify S1.28`；`continuity.js:977-995` |
| 3.8 | validator 缺失 → `unvalidated`（显式 `valid` 不能伪装） | PASS | `verify S1.30`；`continuity.js:2019` |
| 3.9 | 5 表 DDL 与文档一致（唯一索引/部分索引） | PASS | `verify S1.1–S1.4`、`S1.26` |
| 3.10 | **未知域扩展可被显式 `status:'valid'` 伪装**（`status=valid` 且 `unknown=1`） | **缺陷 P4V-08（中）** | `verify S1.40` → `{status:'valid', unknown:true}`；根因 `continuity.js:2019` 的 `requestedStatus ?? validationStatus` |
| 3.11 | **extension 的 `domainKey` 与 `record.domainKey` 不强制一致** | 缺陷 P4V-09（低） | `verify S1.35` → `recordDomain:'general_event', extensionDomain:'software_project'`；`continuity.js:1941` |
| 3.12 | **`registry.replace` 允许 `schemaVersion` 回退** | 缺陷 P4V-10（低） | `verify S1.41` → `currentSchemaVersion:1`；`domain-registry.js:956-981` 无版本单调检查 |
| 3.13 | **领域附加状态整链不可落地**：`validateStatus` 认 `blocked`，`updateStatus` 只认核心 5 态 → 无法写入 Record | **缺陷 P4V-12（中）** | `verify S2.12` → `{ok:false, reason:'invalid-status'}`；`continuity.js:28-34`、`:1057-1058` |
| 3.14 | **`supportedRecordTypes` 白名单未被 `createRecord` 消费** | 缺陷 P4V-02（低） | `verify S1.29` → 非法类型原样入库；`continuity.js:999` 无 `supportsRecordType` 调用 |
| 3.15 | **`medical` 默认未注册，但 `createRecord` 仍保留 `medical` 标签**（`DOMAIN_KEYS` 内置 medical），扩展校验走 fallback | 缺陷 P4V-13（低） | `verify S3.3`；`continuity.js:18-25`、`domain-registry.js:986-988` |
| 3.16 | **memory 服务无自定义域注册入口**（只有 `list/get/validate/registerMedical`） | 缺陷 P4V-11（低，同 U5） | `verify S2.11`；`memory.js:4967-4978` |

## 4. 4.4 检查（Resolver / memory / context / 预算）

| # | 检查点 | 结果 | 证据 |
|---|---|---|---|
| 4.1 | 7 个输出状态全可达（matched/new_record/candidate/ambiguous/multi_related/unrelated/unresolved） | PASS | `verify S1.31`（7/7） |
| 4.2 | 无证据不猜最近：空输入 `unresolved`、闲聊 `unrelated`、新事项 `new_record`，`matches` 必空 | PASS | `verify S1.31`；`continuity-resolver.js:279-283`、`:375-393` |
| 4.3 | 排序只按置信度、同分按 `record_id` 字典序，不参考 `updated_at` | PASS | `continuity-resolver.js:209-213` |
| 4.4 | 单一实体/Episode 只到 candidate；共享证据 ambiguous；独立证据 multi_related | PASS | `verify S1.31` |
| 4.5 | 生命周期过滤：completed/archived 不被自动匹配，只能显式命中 | PASS | `verify S1.32` |
| 4.6 | 角色隔离 + 确定性 + 只读（行数不变） | PASS | `verify S1.33`；`continuity-resolver.js:250-257` |
| 4.7 | memory 服务 `continuityResolve` fail-closed（缺角色/unavailable） | PASS | `memory.js:4915-4938` |
| 4.8 | context 显式 recordId 接线；auto-resolve 只接 `matched` 唯一命中；无关不接 | PASS | `verify S2.8`；`context.js:958-979` |
| 4.9 | 预算：continuity 行走行级装箱、不超预算、优先级高于 PUBLIC/SHARED | PASS | `verify S2.8`、`phase4-context #7`；`context.js:268-279`、`:341-371` |
| 4.10 | **显式 record_id 不存在但文本命中其它记录时返回 `matched`**（文档 §11.4 要求 `new_record`） | **缺陷 P4V-14（中）** | `verify S1.34` → `{status:'matched', reason:'strong-evidence', matches:['r-alpha']}`；`continuity-resolver.js:351-364` |
| 4.11 | **Composer 不加载事项关联 Episode**（§7「匹配 Record → 最近 Episode」缺口） | **缺陷 P4V-16（中）** | `verify S2.9` → `keys: sourceTag,recordId,record,knowledge,decisions,actions,artifacts,counts`（无 episodes）；`memory.js:1121-1152` 未调 `listEpisodes` |
| 4.12 | **Composer 不加载事项关系 relations** | 缺陷 P4V-16（同） | 同上 keys 无 relations |
| 4.13 | **渲染不输出 Artifact，也不输出事项关系**；顺序与 §7 不一致 | **缺陷 P4V-17（中）** | `verify S2.10` → `containsArtifactRef:false`；`context.js:341-371` 只渲染 record/summary/knowledge/actions/decisions；§7 顺序为 Record→摘要→Episode→知识→Decision/Action→Artifact→关系→Shared |
| 4.14 | **`config.continuityAutoResolve` 不可配置**（不在 `DEFAULT_CONTEXT_CONFIG`，用户配置被忽略 → 恒开）；`config.cognitiveMaxChars` 同样不可达 | 缺陷 P4V-18（低） | `context.js:964`、`:981`；`config.js:151+`、`grep` 全仓仅 1 处引用 |
| 4.15 | Resolver 扫描集受 `listRecords(updated_at DESC, limit 200)` 限制（超 200 条旧事项不参与识别） | 缺陷 P4V-15（低，文档未声明） | `continuity-resolver.js:59-63`、`:259-264`；`continuity.js:926-932` |

## 5. 越权检查（全部通过）

| # | 场景 | 结果 | 证据 |
|---|---|---|---|
| 5.1 | `continuityCreate({characterId:'c-B'}, {sessionId:'s1'})` 不覆盖身份 | PASS | `verify S2.1`（落库 `character_id='c-A'`） |
| 5.2 | `continuityLinkEntity/LinkEpisode` 伪造 `characterId` 不生效 | PASS | `verify S2.2` |
| 5.3 | `continuityKnowledgeAdd` 的 `input.characterId` 不覆盖 | PASS | `verify S2.3` |
| 5.4 | `composeCognitiveContext` 身份不可覆盖 | PASS | `verify S2.7` |
| 5.5 | 跨角色 record：B 读不到/写不进（含扩展、时间线、列表） | PASS | `verify S2.4` |
| 5.6 | `reset` 清空 continuity 全部表（含懒建 `extension_data`） | PASS | `verify S2.13`（before 全有值 → after 全 0） |
| 5.7 | 身份只来自可信 boundary / 会话绑定（不信任调用方 `characterId`） | PASS | `memory.js:1001-1020`（`entityCharacterOf`） |

## 6. 未实现项（文档口径与代码事实）

| # | 项 | 状态 | 证据 |
|---|---|---|---|
| U1 | **Domain Extension 在 Composer** | 未实现 | `verify S2.9`：`composeCognitiveContext` 返回无 extension 字段；`renderCognitiveContext` 不输出领域字段。`PHASE4-continuity.md` §14.7 已承认。 |
| U2 | **shared continuity**（共享事项仍需 Access Grant） | 未实现 | `verify S2.14`：`accessGrantCreate({resourceType:'continuity_record'})` → `null`；`sharing.js:23` `GRANT_RESOURCE_TYPES` 只含 `memory_fact/episode/observation/entity/curated`；`verify S3.2`：sharing 与 continuity 零交叉。 |
| U3 | **schema 迁移器** | 未实现 | `verify S3.1`：`continuity.js` 仅有 `continuity-migrate-failed` 日志 + `ALTER TABLE ... ADD COLUMN raw_domain_key`（`:429-440`）；`upsertExtension` 无 `data_json` 搬迁路径（`continuity.js:1963-1975` 只做回退拒绝）。 |
| U4 | **领域附加状态落地** | 未实现（= P4V-12） | `verify S2.12`：`updateStatus` 拒绝 `blocked`；`canTransition` 的 `delegated:true` 没有承接方。 |
| U5 | **自定义域注册服务入口** | 未实现（= P4V-11） | `verify S2.11`：memory 无 `domainRegistryRegister/supportsRecordType/getLifecycle/validateStatus`；只能直接构造 `createDomainRegistry()`。生产路径仅内置 5 域 + medical。 |

## 7. 完整缺陷清单

> 严重度：**中** = 契约不一致/数据可信度受损/接线缺口；**低** = 边界语义、文档不可达、可配置性、限制未声明。无阻断级。

### 中危 / 中低危（6）

**P4V-08（中）未知域扩展可被显式 `status:'valid'` 伪装**
- 位置：`src/continuity.js:2014-2019`
- 复现：`upsertExtension(recordId, { domainKey:'not_registered_zone', schemaVersion:1, data:{when:'明天'}, status:'valid' })` → `{ok:true, status:'valid', unknown:true}`
- 影响：`continuity_extension_data.status` 与 `unknown` 自相矛盾；审计/下游若信任 `status='valid'` 会把 fallback 域数据当合法领域数据。
- 建议：`unknown === true` 时强制 `finalStatus='unknown-domain'`（或拒绝显式 `status`），只在 `validation.known` 时允许 `requestedStatus` 覆盖。

**P4V-12（中）领域附加状态整链不可落地**
- 位置：`src/continuity.js:28-34`、`:1052-1058`；`src/domain-registry.js:1171-1206`
- 复现：`registry.validateStatus('software_project','blocked')` → `ok:true`；`continuityUpdateStatus(recordId,'blocked')` → `{ok:false, reason:'invalid-status'}`
- 影响：5 个领域的 `blocked/in_review/released/triaged/...` 全部是死配置；§13.7「附加状态」在主路径不可用。
- 建议：`updateStatus` 接受附加状态（经注入注册表 `validateStatus`），或明确文档声明「附加状态仅注册表元数据、不落 Record」。

**P4V-14（中）显式 `record_id` 不存在但文本命中其它记录时返回 `matched`**
- 位置：`src/continuity-resolver.js:351-364`、`:375-379`
- 复现：`resolve({characterId:'c-A', explicitRecordId:'r-does-not-exist', text:'Alpha 发布计划'})` → `{status:'matched', reason:'strong-evidence', matches:['r-alpha']}`；文档 §11.4 要求 `new_record / explicit-record-id-missing`。
- 影响：调用方点名的事项不存在时，结果被静默接到另一条事项；与「显式 id 最高置信、不存在即新建」的契约冲突。
- 建议：显式 id 存在性单独判定——不存在时直接返回 `new_record`（或 `unresolved`），不再做普通识别。

**P4V-16（中）Composer 不加载 Record 的 Episode 与 relations**
- 位置：`src/memory.js:1121-1152`（`composeContinuity`）、`src/context.js:341-371`
- 证据：`verify S2.9` keys 无 `episodes`/`relations`；`composeContinuity` 未调用 `listEpisodes`/`listRelations`。
- 影响：§7 顺序中的「最近 Episode」「事项关系」两项完全缺失；Record 关联的 Episodes 只能靠全局 `episodeId`（与本事项无关）。
- 建议：`composeContinuity` 增加 `episodes: store.listEpisodes(...).slice(-N)` 与 `relations: store.listRelations(...)`，渲染层按 §7 插入。

**P4V-17（中）渲染不输出 Artifact/关系，且顺序与 §7 不一致**
- 位置：`src/context.js:341-371`、`src/memory.js:1105-1151`
- 证据：`verify S2.10` → `containsArtifactRef:false`（compose 已收集 artifacts，渲染丢弃）。
- 顺序差异：实现为 `Record→摘要→知识→Action→Decision`，§7 为 `Record→摘要→最近 Episode→关键 Knowledge→未完成 Decision/Action→Artifact→事项关系→Shared`（Episode 被排到 continuity 之后；Decision/Action 次序相反；Artifact/关系缺失）。
- 建议：渲染层补 Artifact 行与关系行；按 §7 调整组内顺序（Episode 在知识之前）。

**P4V-01（中低）初始 `status='completed'` 的 Record 没有 `completed_at`**
- 位置：`src/continuity.js:446-451`（INSERT 中 `completed_at` 为字面 `NULL`）
- 复现：`createRecord({characterId:'c-A', title:'创建即完成', status:'completed'})` → `{status:'completed', completedAt:null}`
- 影响：§3 把 `completed_at` 列为最小字段；创建即完成是合法入口（`normalizeStatus` 接受 5 态），造成「completed 无完成时间」的不一致。
- 建议：`status==='completed'` 时 INSERT `at`；或限制初始状态只允许 `candidate/active`。

### 低危（12）

**P4V-02（低）`supportedRecordTypes` 白名单未被 `createRecord` 消费**
- `src/continuity.js:999` 只做 `oneLine(recordType,40)`；`registry.supportsRecordType` 无调用方。`verify S1.29`：`strict_domain`（白名单 `only_type`）仍可写入 `other_type`。
- 影响：5 个内置域声明的 recordType 白名单全部是死配置；`createRecord` 默认 `recordType:'topic'` 也不在任何白名单内（若将来接线会默认失败）。
- 建议：`createRecord` 注入注册表时调用 `supportsRecordType`（不通过 → 受控降级/拒绝，按 §13.3 语义）。

**P4V-03（低）`listRecords` 过滤仍是「白名单才生效」**
- `src/continuity.js:914-925`：`status` 只认核心 5 态、`domainKey` 只认 `DOMAIN_KEYS`。`verify S1.38/S1.39`：自定义域 `travel_plan` 过滤返回全量；`blocked` 过滤返回全量。
- 与 §12.4「过滤条件非空即生效，不静默忽略未知过滤值」不一致（4.1 旧实现未随 4.2 统一）。
- 建议：过滤值非空即拼 WHERE；或将自定义域并入白名单来源。

**P4V-04（低）Action「cancelled/blocked 保留完成时间」不可达**
- `ACTION_TRANSITIONS.completed` 只允许 `in_progress/pending`（`continuity.js:102`），无法 `completed→cancelled`；`verify S1.18` 实证 `invalid-transition`。§12.3 的这条语义是死代码。
- 建议：删除文档表述或放开 `completed→cancelled`（保留 `completed_at`）。

**P4V-05（低）决策「回 proposed 清空 `decided_at`」不可达**
- `DECISION_TRANSITIONS` 无任何状态 → `proposed`（`continuity.js:79-86`），`:1609` 的 `target === 'proposed' ? null` 永不执行。
- 建议：删除文档表述或在 `updateDecisionStatus` 中拒绝 `proposed` 并显式注释不可达。

**P4V-06（低）同轮同名决策/行动被幂等吞掉**
- 键 = `(character_id, record_id, source_turn_id, title)`（`continuity.js:282`、`:284`）；同一轮两个同名但理由/详情不同的决策/行动只保留第一条。
- 建议：幂等键加入内容指纹（决策 rationale / 行动 detail），或文档声明「同轮同名即视为同一对象」。

**P4V-07（低）知识初始状态无约束**
- `normalizeKnowledgeStatus` 接受 `superseded/retracted`（`continuity.js:67`、`:1415`），`addKnowledge({status:'superseded'})` 可创建「出生即替代」的知识。
- 建议：新建时只允许 `active/disputed`（或 `active`）。

**P4V-09（低）extension 领域与 Record 领域可错配**
- `upsertExtension` 的 `domainKey` 缺省跟随记录领域，但显式传入时不校验一致性（`continuity.js:1941`）。`verify S1.35`：`general_event` 记录写入 `software_project` 扩展成功。
- 建议：显式 `domainKey` 与 `record.domainKey`/`record.rawDomainKey` 不一致时拒绝或标记。

**P4V-10（低）`registry.replace` 允许 `schemaVersion` 回退**
- `domain-registry.js:956-981` 无版本单调检查；`verify S1.41`：v2 → replace 回 v1 成功。
- 影响：已存 `extension_data`（v2）会与注册表当前 v1 定义不匹配，后续读取/校验失败。
- 建议：`replace` 时要求 `schemaVersion` 不低于当前（或允许但记录 warning/拒绝已存数据的读取）。

**P4V-11（低，= U5）memory 服务无自定义域注册入口**
- `memory.js:4967-4978` 只有 `domainRegistryList/Get/Validate/RegisterMedical`；`verify S2.11` 其余四个方法为 `undefined`。
- 影响：插件使用方无法注册自定义领域，`createRecord` 的注册表联动在生产路径只对内置 5 域 + medical 生效。
- 建议：补 `domainRegistryRegister`（转发 `register`），或明确「自定义域需直接构造 store」。

**P4V-13（低）medical 标签与 registered 状态不一致**
- `DOMAIN_KEYS` 内置 `medical`（`continuity.js:18-25`），`createRecord({domainKey:'medical'})` 保留标签，即使注册表未注册（默认）；扩展校验则走 `general_event` fallback（`unknown:true`）。
- 影响：「medical 可选、默认未注册」的语义只在扩展校验层成立，标签层仍可用；可能让调用方误以为医疗域已启用。
- 建议：`createRecord` 的领域有效性改为「注册表 `has` 优先、`DOMAIN_KEYS` 仅向后兼容（并记 warning）」。

**P4V-15（低）Resolver 扫描集受 `updated_at` 限制**
- `SCAN_LIMIT=200` + `listRecords` 的 `ORDER BY updated_at DESC`（`continuity-resolver.js:59-63`、`:259-264`；`continuity.js:926-932`）：超过 200 条事项时，长期未更新的事项不参与识别。
- 影响：与「绝不参考最近活动」的精神有张力（输出排序不看时间，但候选集受时间影响）；文档 §11 未声明该限制。
- 建议：文档补充「单角色最多扫描最近更新 200 条」；或改为按状态全量扫描（分页）。

**P4V-18（低）auto-resolve 与认知预算不可配置**
- `context.js:964` 读 `config.continuityAutoResolve`，`config.js` 的 `DEFAULT_CONTEXT_CONFIG`/`normalizeContextConfig` 均无该键 → 用户配置被 warning 忽略，auto-resolve 恒开。
- `context.js:981` 读 `config.cognitiveMaxChars`，同样不在 config 白名单 → 认知预算恒 `COGNITIVE_BUDGET=1000`。
- 建议：把两键加入 `DEFAULT_CONTEXT_CONFIG` 与 normalize（`cognitiveMaxChars` 属 Phase 3 遗留，但 4.4 预算依赖它）。

## 8. 文档/基准偏差

1. **`_review/phase4-conformance.md` 缺失**：lead 指定的第三份基准不存在；本报告以 `PHASE4-continuity.md` + `ARCHITECTURE-unified.md` §6 为准。
2. `test/README.md:39` 仍写「phase4-1: 10 项」，实际 14 项（`v3-phase4-1.log` 尾部 `14 passed`）；`phase4-2: 13`、`phase4-3: 18`、`phase4-context: 10`、`phase4-resolver: 12` 一致。
3. `PHASE4-continuity.md` §10.8 末尾注「`reset` 的清理列表尚未包含 4.2 四张新表」—— 代码已包含（`memory.js:3612-3631`，`verify S2.13` 证实），注已过期。
4. `PHASE4-continuity.md` §10.7「memory.js 尚未暴露 `continuity*`」与 §13.9「memory.js 未暴露 `domainRegistry*`」部分过期（continuity 已暴露全套；domainRegistry 已暴露 list/get/validate/registerMedical）。
5. `PHASE4-continuity.md` §12.3 的「cancelled 保留完成时间」「回 proposed 清空」两条语义不可达（P4V-04/P4V-05）。
6. `PHASE4-continuity.md` §11.4「显式 record_id 不存在 → new_record」与实现不一致（P4V-14）。
7. `PHASE4-continuity.md` §10.7「全量测试 32 个入口」过期：当前 39 个入口全过。

## 9. 测试覆盖缺口（建议补的回归）

| 缺口 | 对应缺陷 |
|---|---|
| `createRecord({status:'completed'})` 的 `completed_at` | P4V-01 |
| 自定义域 / 附加状态的 `listRecords` 过滤 | P4V-03/P4V-12 |
| `upsertExtension` 显式 `status` 与 unknown 域的组合 | P4V-08 |
| `registry.register(..., {replace:true})` 降版本 | P4V-10 |
| 显式 id 不存在 + 文本命中其它记录 | P4V-14 |
| Composer 的 Artifact/Episode/relations 注入与 §7 顺序 | P4V-16/P4V-17 |
| `config.continuityAutoResolve=false` 的行为 | P4V-18 |
| shared continuity（grant ← continuity record） | U2 |
| Action `completed→cancelled` 的文档语义 | P4V-04 |

## 10. 附录：复核产物与命令

- 复核脚本：`_review/verify-phase4-v3.mjs`（58 项，`58/58 passed`）
- 结果 JSON：`_review/verify-phase4-v3-result.json`
- phase4 测试日志：`_review/v3-phase4-1.log`、`v3-phase4-2.log`、`v3-phase4-3.log`、`v3-phase4-context.log`、`v3-phase4-resolver.log`
- 全量日志：`_review/v3all-*.log`（39 个入口，`TOTAL_FAIL=0`；`v3all-smoke.log` = `149/149`，`v3all-e2e.log` = `14/14`）
- 运行命令：
  - `node test/phase4-1.test.mjs`（等 5 个）
  - `_review/run-phase4-v3.bat`、`_review/run-all-v3.bat`
  - `node _review/verify-phase4-v3.mjs`

## 11. 建议修复顺序

1. **P4V-08**（数据可信度）→ **P4V-14**（契约不一致）→ **P4V-01**（字段契约）——均为小改动、无迁移。
2. **P4V-12 + P4V-02**（领域状态/类型落地）需要一次接口决策（接注册表还是声明「仅元数据」）。
3. **P4V-16/P4V-17**（Composer 补 Episode/relations/Artifact + 顺序）与 **U1**（extension 进 Composer）可合并为一次「§7 接线补全」。
4. **U2**（shared continuity）需要扩展 `GRANT_RESOURCE_TYPES`/`SCOPE_RESOURCE` 并在读取侧校验 grant，属独立阶段。
5. **P4V-18/P4V-09/P4V-10/P4V-11/P4V-13** 为低危，可随文档修订一起收口。
