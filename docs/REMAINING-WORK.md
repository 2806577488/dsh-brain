# 未完成项与风险报告（v3.9.30）

**版本：** v3.9.30
**代码提交：** `41d89f2`（tag `v3.9.30`）
**Schema 版本：** `SCHEMA_VERSION = 14`（全部变更为幂等 additive migration，未整体升级）
**测试基线：** 43 个入口全过（原 38 + 5 个任务书回归文件，`docs/evidence/full-suite-v3930.txt`）
**依据：** 用户《dsh-brain：Phase 1–4 跨阶段完整性修复与长期记忆架构升级任务书》及
`docs/reports/taskbook-v390-audit.md`（独立审计摘要）。

---

## 1. 已关闭（v3.8.2–v3.8.8）

- S5 公共知识票据绑定正文 SHA-256；S9 同一接收者+来源角色+资源只保留一条共享快照
  （旧库合并、撤销代际、grant 回落）；S10 未知域不接受附加状态；P2-12 通用测试去医疗示例。
- 审批密钥三路注入（config / env / 文件）；`setCharacter` 存在性校验；人格证据门槛；
  `cognitiveIngest` summary episode 映射；领域扩展迁移/校验；实体层默认 `domains.medical=false`。

## 2. v3.9.0 本轮已做（任务书第一阶段）

| 任务 | 状态 | 说明 |
|---|---|---|
| P0-01 Pending 首次接收确定角色 | **基本关闭** | `collector_pending` 主键含 `character_id`；内存 Pending 按 (session, character) 分槽；助手回复只与当前角色 Pending 配对；旧库旧行保留在未认领槽 `character_id=''`，不自动归属；角色切换/重启不改变原 Pending 所有权；`onTurn` 明确失败/清理失败不推进水位；同 `(session,seq)` 异主写入进隔离区。v3.9.1 起连发消息合并不再头截断。 |
| P0-02 Consolidator 按角色隔离批次 | **基本关闭** | `unconsolidatedOwners` / 带固定 owner 的 `unconsolidatedTurns`；批次 owner 用模块私有 WeakMap 作用域贯穿 `applyFacts/rememberEpisode/appendSummary/markConsolidated/entityIngest/cognitiveIngest`；LLM 返回后二次校验批次仍属于该 owner；`runFactExtraction`/`runSummary` 也按角色分组；facts+episode+summary+mark 同一事务，失败整批回滚。**剩余**：commit 后的 entity/cognitive 步骤失败不会自动补偿；`characterNeedsRevision` 仍按全库轮数。

**仍开放**：原始公开 service 上的 `handle()/entities()/characters()/boundaryFor()`（外部插件/测试兼容面，
不在用户限定的五插件认证范围）；`setCharacter` owner 校验。五插件内部认证见 v3.9.17，
`events()/archives()/snapshot()` 已按角色过滤。

## 3. 残余风险 / 已接受限制（按用户限定的验收范围不阻断验收）

### P0-03 可信 Boundary（按用户确认的五插件范围已完成验收）
- **用户确认的验收范围（v3.9.17）**：只要求本仓库一次性安装的五个插件之间不能互相乱拿乱改、需要认证；
  其他插件不关心。已实现应用层 bundle-auth（每 ctx 唯一身份令牌、服务拥有者注册、按权限表返回受限门面）：
  - context → memory/context 完整（它承担整理与命令），mood/persona 仅 current/history/health 与 traits/render/health/baseline；
  - mood/persona → 只能取 memory 的 `characterForSession`；
  - UI → 只能取快照/整理/重置所需方法，拿不到 `handle`/`rememberTurn`/`boundaryFor` 等。
- **仍保留（且用户明确不在范围）**：`handle()`/`entities()`/`characters()`/`boundaryFor()` 等仍在原始公开 service 上，
  外部插件仍可 `ctx.get('brain*')`；同进程 JS 无法防蓄意代码绕过认证代理或直接读内存。
  如需防“五个插件之一被恶意篡改”，仍需 Host 进程级隔离/签名能力。
- 与角色边界相关的已做项：`events()` 按角色过滤（v3.9.5）；`archives()` 按角色过滤、`recordArchive`
  从轮次推导 owner（v3.9.6）；`snapshot()` 按角色过滤（v3.9.10）。`setCharacter` 无 owner 校验仍在。

### P1-02 原始证据追溯（主项已完成；残余为可选增强）
- v3.9.1：`memory_facts` 增加 `source_turn_id` / `source_algorithm`（旧库补列；规则事实记 turn id+rule，
  LLM 补 llm；旧数据 NULL 不伪造）；v3.9.25 起 LLM 事实另记 `source_model`。
  v3.9.16 起新增 `memory_fact_evidence`（同一事实多条来源证据，
  含 turn/session/source_kind/algorithm/model）；v3.9.22 起单轮批次 LLM 事实精确指向该轮；
  v3.9.23 起提示要求模型输出 `sourceTurnId` 且只接受本批真实 id（模型不给/跨多轮时仍 NULL）。
  **仍缺**：独立模型版本号/算法版本号（仅记录路由模型名、rule/llm 字样）。
- v3.9.3 起摘要不可变版本保存在 `memory_summary_versions`；v3.9.15 起版本带 `source_turn_ids`，v3.9.19 起带 `source_algorithm`，v3.9.25 起带 `source_model`（路由模型名，仍无独立模型版本号）；`cognitive_profile_events` 已带 reason + `source_episode_id/source_turn_ids`（v3.9.30）；
  `mood_history` 已有规则码 + 来源会话/事件序号（v3.9.11）；`persona_changes` 自动变化已带来源会话/事件序号（v3.9.20），
  基线/人工变化仍无来源 refs。
- `entity_facts` 的 LLM 结构化字段：单轮批次现在带 `turn_id/session_id`（v3.9.28），多轮仍为 NULL。
- `memory_episodes.turn_ids` 已校验存在性+同角色（v3.9.12）；仍无数据库外键约束。
- 角色版本 `character_versions.evidence_turn_ids/source_algorithm/source_model` 已记录来源轮次、生成算法与
  路由模型名（v3.9.21/v3.9.27）；仍无独立模型版本号。

### P1-03 长期记忆无损（主项已完成；残余为已记录限制）
- `appendSummary` 已不截断（v3.9.2）；摘要版本历史已入 `memory_summary_versions`（v3.9.3）。
- `mood_history` 已不删除（v3.9.2）；`persona_baseline` 覆盖已记入 `persona_changes`（v3.9.13），
  `persona_traits` 覆盖仍有历史（writeTraits），自动变化带来源会话/事件序号（v3.9.20），基线/人工仍无来源；
  `continuity_extension_data` 更新/迁移均已保留旧快照到 `continuity_extension_history`（v3.9.8/v3.9.9）。
- `removeFact` 已有隔离区审计副本（v3.9.4）；S9 旧库合并前已保存旧重复行副本（v3.9.4），
  被淘汰的旧评估也已留隔离区审计副本（v3.9.18）；共享快照重交付/撤销前已保留不可变历史（v3.9.7），
  共享评估带正文哈希，内容变更后旧评估保留但 `stale=true`（v3.9.26）；仍不自动重新评估（需显式重新评估）。
- 采集 `pending` 改为先写 DB 成功再更新内存 Map（v3.9.29），写库失败不置内存、不推进水位；
  仍无法覆盖 SQLite COMMIT 与 DSH 事件重放之间极短的 Host 窗口（需 Host 支持）；已补真实进程崩溃注入测试
  （v3.9.24，事务中途 exit(9) 后回滚验证）。

### 部署 / 设计占位
- 必须配置审批密钥（`approvalKey` / `DSH_BRAIN_APPROVAL_KEY` / `DSH_BRAIN_APPROVAL_KEY_FILE`），
  否则跨角色授权与公共知识写入 fail-closed。
- access 打分的 goal/mood 分量仍恒为 0；公共知识关键词检索仍 `LIKE` 线性扫描（FTS5 未实现）。

## 4. 验证与证据

- 全量：`docs/evidence/full-suite-v3930.txt`（43 个入口全过）
- 任务书回归：`test/v390-ownership.test.mjs`（12 项：Pending 归属、未认领、重启恢复、wm 焦点隔离、P0-03 裸 ID 拒绝、Pending 合并完整、reset 备份失败中止、摘要不截断、摘要版本历史）、
  `test/v390-consolidate.test.mjs`（3 项：混合角色拆批、处理中切换绑定仍归原角色、失败整批回滚重试）、
  `test/v3917-bundle-auth.test.mjs`（8 项：五插件身份/门面/隔离/真实插件与 UI）、
  `test/v3924-crash-recovery.test.mjs`（2 项：进程 exit(9) 后事务回滚/恢复）、
  `test/v3926-assessment-staleness.test.mjs`（3 项：共享评估哈希/stale/重评恢复）
- 独立审计：`docs/reports/taskbook-v390-audit.md`

## 5. 结论

P0-01 / P0-02 / P1-01 已完成第一阶段（主链路与关键回归通过）；P0-03 按用户 v3.9.17 限定的
“仓库内五插件互认证”范围已实现应用层认证；P1-03 已关闭原文轮次/事实删除与覆盖、Pending 合并截断、
reset 备份失败继续删、摘要/情绪/人格/基线/领域扩展覆盖历史、removeFact/S9 旧评估审计副本、共享不可变历史、
扩展更新/迁移历史、共享评估 stale 检测与真实崩溃注入测试。P1-02 已补事实/摘要/人格/角色来源字段、
多来源证据表、单轮 LLM 来源轮次与模型名。**仍有残余**：独立模型版本号、多轮 LLM 归因在模型未给
sourceTurnId 时为 NULL、多轮 entity_facts 来源为空、采集 Pending 进程崩溃窗口（仅在内存 Map 与 DB 同步之间）。
这些残余及用户明确排除的外部插件/系统级 Host 边界不在当前五插件范围验收内。
**按用户限定的“五插件内部认证”验收范围，本任务书各项整改已达标并完成证据绑定
（最终基线：代码 `41d89f2`、tag `v3.9.30`、package 3.9.30、Schema 14、43 入口全过）。**
上列残余作为已接受限制记录，不再作为未达标项；若未来需要，可继续做独立模型版本号、
自动重评与 Host 进程级隔离增强。
