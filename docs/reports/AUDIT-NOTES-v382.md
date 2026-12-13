# v3.8.2 审查备注：旧脚本断言的语义反转

**日期：** 2026-12-14
**对象：** `dsh-brain-main` v3.8.2（`CHANGELOG.md` 有对应条目）
**用途：** 给下一次独立复核者——本轮修复后，`_review/` 里 v3 脚本中若干「缺口探测」断言会因行为改变而反转，
不要直接按旧脚本的 FAIL/PASS 结论判定。

## 1. 旧脚本入口

| 脚本 | 状态 |
|---|---|
| `_review/verify-phase3-v3.mjs` | **已更新**：以宿主身份自动补签公共知识票据；`PK-04` 改为断言「无票据被拒绝」。可直接运行。 |
| `_review/verify-phase4-v3.mjs` | **未更新**：其中 `S1.29 / S1.35 / S1.40 / S1.41 / S2.12 / S1.37` 等是「缺陷探测」断言，修复后结果会反向；请按第 2 节解读，或另写脚本复核。 |
| `test/followup-v382.test.mjs` | **新增**：14 项回归，直接锁定本轮修复（见 `test/README.md`）。 |

## 2. 旧断言 → 新行为对照

| 旧断言（脚本 ID） | 修复前 | v3.8.2 行为 |
|---|---|---|
| `S1.40` 未知域扩展可显式 `status:'valid'` | `{status:'valid', unknown:true}` | `status` 强制 `unknown-domain`（`continuity.js` 的 `finalStatus`），并写 `continuity-extension-status-coerced` 日志 |
| `S1.41` `registry.replace` 回退 schemaVersion | 成功 | 拒绝，`errors[0].code='schema-version-regression'`（`domain-registry.js` `registerDefinition`） |
| `S2.12` `updateStatus('blocked')` | `invalid-status` | 经注入注册表 `validateStatus`/`canTransition` 接受领域附加状态（`continuity.js` `updateStatus`） |
| `S1.29` 白名单外的 `recordType` 原样入库 | 入库 | 显式非法 `recordType` → `createRecord` 返回 `null`；未显式给时退到白名单首项 |
| `S1.35` extension 域 ≠ record 域 | 静默接受 | 仍允许（Record 是通用容器），但返回值带 `domainMismatch:true`、审计摘要标 `(domain-mismatch)`、写日志 |
| `S1.37` 创建即 `completed` 无 `completed_at` | `completedAt:null` | v3.8.1 已修：初始 `completed` 写 `completed_at` |
| `ROLE-01b` 不存在角色仍可写认知档案 | 可写 | `setCharacter` 校验 `characters` 表，返回 `null`；`ROLE-01b` 现为 PASS |
| `CON-04` `shared_knowledge` 无唯一约束 | 无 | 存在 `idx_shared_knowledge_grant_resource`（部分唯一索引，旧库先去重） |
| `PK-04` 无审批主体写公共知识 | 可写 | 无票据返回 `null`（`issuePublicKnowledgeTicket`） |

## 3. 本轮修复清单（对应旧报告 ID）

- **R-A2**：审批密钥注入 `config.approvalKey` > `DSH_BRAIN_APPROVAL_KEY` > `DSH_BRAIN_APPROVAL_KEY_FILE`；
  未配置时启动日志 `approval-key-missing`（fail-closed），配置后 `approval-key-ready`。
- **R-R1**：`setCharacter` 角色存在性校验（空表保留单角色兼容）。
- **R-E1**：`cognitiveIngest` 关联唯一命中的实体 + 同批 Episode；store 层 `createObservation` 补归属校验（R-C1）。
- **R-E2**：`persona.collect` 接入 `shouldUpdatePersona`（首次快照放行，之后 ≥2 条证据且跨度 ≥1 天）。
- **R-S1**：`shared_knowledge(grant_id, resource_type, resource_id)` 部分唯一索引；并发冲突读回既有行。
- **R-P1**：`publicKnowledgePut` 要求宿主票据。
- **P4V-08/P4V-09/P4V-10/P4V-12/P4V-02/P4V-11**：见第 2 节；`memory` 新增
  `domainRegistryRegister/SupportsRecordType/ValidateStatus/GetLifecycle`。
- **U1**：`composeContinuity` 带 `extension`，渲染「领域扩展：<domain>@v<n> …」。
- **U2**：`continuity_record` 纳入 `GRANT_RESOURCE_TYPES` / `SCOPE_RESOURCE` / `shareableContent`。
- **U3**：`migrateExtensions` / `memory.continuityExtensionMigrate`。
- **Phase 2**：`memory.reset` 不再硬编码医疗表名（`MEDICAL_MEMORY_TABLES`）；`db.js`/`config.js` 注释改指
  `src/extensions/medical/cases.js`；Episode 注册表改为实例级（`registerEpisodeTypes` 返回描述符，
  `episodeTypes()` 只含核心默认）。

## 4. 测试基线

- 全量 41 个入口 `TOTAL_FAIL=0`（`_review/run-full-v3.bat`，日志 `_review/v3-full-*.log`）。
- 本轮新增：`test/character-fixture.mjs`（角色预置辅助）、`test/followup-v382.test.mjs`（14 项）。
