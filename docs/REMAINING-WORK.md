# 未完成项与风险报告（v3.9.16）

**版本：** v3.9.16
**测试基线：** 40 个入口全过（原 38 + 2 个任务书回归文件，`docs/evidence/full-suite-v3160.txt`）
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

**仍开放**：`handle()/entities()/characters()/boundaryFor()` 等低层直通、`events()/archives()/snapshot()`
的全角色观测、Host 调用者身份（插件内无法认证）——见 `docs/REMAINING-WORK.md`。

## 3. 仍未完成 / 未达标（下一轮）

### P0-03 可信 Boundary（剩余）
- `handle()` / `entities()` / `characters()` 仍返回可变底层对象（任意插件可直读直写全库）。
- `boundaryFor(sessionId)` 可被任意 Host 调用者取得；`createAccessContext` 信任调用方自填角色。
- `events()` 已按角色过滤（v3.9.5）；`archives()` 已按角色过滤、`recordArchive` 从轮次推导 owner（v3.9.6）；
  `snapshot()` 已按角色过滤（v3.9.10）；`setCharacter` 无 owner 校验。
- **系统级限制**：Cordis 同进程 Host 插件共享 ctx，插件内无法认证调用者；真正的系统级隔离需 Host
  签发不可伪造的请求主体/能力。当前 P0-03 不能宣称完全达标。

### P1-02 原始证据追溯（部分推进）
- v3.9.1：`memory_facts` 增加 `source_turn_id` / `source_algorithm`（旧库补列；规则事实记 turn id+rule，
  LLM 补 llm；旧数据 NULL 不伪造）。v3.9.16 起新增 `memory_fact_evidence`（同一事实多条来源证据，
  含 turn/session/source_kind/algorithm）。**仍缺**：模型/算法版本、LLM 事实精确轮次。
- v3.9.3 起摘要不可变版本保存在 `memory_summary_versions`；v3.9.15 起版本带 `source_turn_ids`（仍无模型/算法版本）；`cognitive_profile_events` 只有 reason；
  `mood_history` 已有规则码 + 来源会话/事件序号（v3.9.11）；`persona_changes` 自动/基线变化 refs 缺失或无历史。
- `entity_facts` 的 LLM 结构化字段 `turn_id/session_id` 常为空。
- `memory_episodes.turn_ids` 已校验存在性+同角色（v3.9.12）；仍无数据库外键约束。

### P1-03 长期记忆无损（剩余）
- `appendSummary` 已不截断（v3.9.2）；摘要版本历史已入 `memory_summary_versions`（v3.9.3）。
- `mood_history` 已不删除（v3.9.2）；`persona_baseline` 覆盖已记入 `persona_changes`（v3.9.13），
  `persona_traits` 覆盖仍有历史（writeTraits）但自动/基线 evidence refs 为空；
  `continuity_extension_data` 更新/迁移均已保留旧快照到 `continuity_extension_history`（v3.9.8/v3.9.9）。
- `removeFact` 已有隔离区审计副本（v3.9.4）；S9 旧库合并前已保存旧重复行副本（v3.9.4），
  但冲突评估取舍仍会删除较旧评估；共享快照重交付/撤销前已保留不可变历史（v3.9.7），
  但仍保留旧评估（内容变更后不自动重新评估）。
- 采集 `pending` 原文未入库前的内存 Pending 不持久（仅内存 Map）；进程崩溃窗口仍存在。

### 部署 / 设计占位
- 必须配置审批密钥（`approvalKey` / `DSH_BRAIN_APPROVAL_KEY` / `DSH_BRAIN_APPROVAL_KEY_FILE`），
  否则跨角色授权与公共知识写入 fail-closed。
- access 打分的 goal/mood 分量仍恒为 0；公共知识关键词检索仍 `LIKE` 线性扫描（FTS5 未实现）。

## 4. 验证与证据

- 全量：`docs/evidence/full-suite-v3160.txt`（40 个入口全过）
- 任务书回归：`test/v390-ownership.test.mjs`（12 项：Pending 归属、未认领、重启恢复、wm 焦点隔离、P0-03 裸 ID 拒绝、Pending 合并完整、reset 备份失败中止、摘要不截断、摘要版本历史）、
  `test/v390-consolidate.test.mjs`（3 项：混合角色拆批、处理中切换绑定仍归原角色、失败整批回滚重试）
- 独立审计：`docs/reports/taskbook-v390-audit.md`

## 5. 结论

P0-01 / P0-02 / P1-01 已完成第一阶段（主链路与关键回归通过）；P1-03 关闭了最危险的原文轮次/事实删除与覆盖、
Pending 合并截断、reset 备份失败继续删，但仍剩摘要/人格/领域扩展覆盖历史等；**P0-03 与 P1-02 未达标**，
不能宣称 Phase 1–4 全部完成。下一步按任务书继续：先补 P0-03 低层直通与观测面过滤（或明确 Host TCB 边界），
再补 P1-02 证据链、P1-03 历史快照/防截断。
