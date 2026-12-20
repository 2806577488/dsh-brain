# Consolidator 派生任务失败恢复报告

- **代码提交：** `e44fb4c`
- **Tag：** `v3.11.0`
- **package：** `3.11.0`
- **Schema：** `SCHEMA_VERSION = 14`（新增 `memory_derived_jobs` 为幂等 `CREATE TABLE IF NOT EXISTS`，不改旧表）
- **测试证据：** `docs/evidence/full-suite-v3110.txt` — `TOTAL=45 FAIL=0`
- **新增回归：** `test/v3110-derived-jobs.test.mjs`（6 项）

## 1. 修改前的问题

`Consolidator.runOwner()` 在主事务（facts + episode + summary + markConsolidated）提交后，直接以
`try { memory.entityIngest(turns, scope) } catch { log('entity-ingest-failed') }` 与
`try { memory.cognitiveIngest(...) } catch { log('cognitive-ingest-failed') }` 执行派生步骤：

- 失败只留日志；
- 轮次已是 `consolidated=1`，普通整理不会再次选中；
- 进程崩溃在两步之间也无持久任务记录；
- 无 attempts / last_error / 恢复入口；部分成功与失败无法自动补偿。

## 2. 派生任务状态设计（src/derived-jobs.js + memory_derived_jobs）

表列：`job_id`、`job_type`、`character_id`、`session_id`、`batch_key`、`turn_ids`、
`episode_id`、`status`、`attempts`、`last_error`、`created_at`、`updated_at`、`completed_at`；
`UNIQUE(job_type, character_id, batch_key)` 为幂等键，`job_id` 由 sha256(type|character|batch_key)
确定性生成。

状态：

- `pending`：已入队未执行；
- `processing`：正在执行（进程在此崩溃可恢复）；
- `completed`：成功；
- `failed`：失败，保留 `last_error`，下一次 `recoverDerivedJobs` / 同 session 的 `run` 会重试。
- `attempts` 每次 `markProcessing` 加 1；`retry()` 可手动将非 completed 任务置回 pending。

任务类型：`entity_ingest`（仅 entity 层启用且 memory 有 entityIngest 时入队）、
`cognitive_ingest`（memory 有 cognitiveIngest 时入队）。

## 3. 写入与执行流程

```
runOwner()
  ├─ await askLlm(cleanTurns)
  ├─ handle.transaction(commit):
  │    facts / episode / summary / markConsolidated(turns)
  │    + derivedStore.enqueue({characterId, sessionId, turnIds, episodeId, jobTypes})
  │      // 入队与主提交同一事务：若 enqueue 失败，整批回滚，轮次仍未 consolidated 可重试
  └─ await drainDerivedJobs(memory, {characterId, sessionId, recoverProcessing:true})
        ├─ store.recover(...) : processing → pending
        ├─ for job in listPending(characterId, sessionId):
        │    markProcessing (attempts+1)
        │    fetchTurn(id, internalOwnerScope(job.characterId,{sessionId})) 只读读取原轮次
        │    校验 turn.characterId === job.characterId
        │    entity_ingest → memory.entityIngest(turns, scope)
        │    cognitive_ingest → memory.cognitiveIngest({turns, episodeId}, scope)
        │    success → completed；error → failed + last_error（继续其它任务）
        └─ 返回 completed/failed/remaining/jobs
```

其它触发点：

- `run(sessionId)` 一进入就对该 session 做一次 `drainDerivedJobs(..., recoverProcessing:true)`，
  即使 `unconsolidatedOwners` 为空、没有新轮次也会恢复遗留任务。
- `subscribe()` 启动时异步调用 `recoverDerivedJobs()`（恢复所有 processing 任务并按 pending/failed 重试）。
- 导出 `recoverDerivedJobs(options)`、`derivedJobsStatus()` 供诊断/测试。

## 4. 幂等与数据完整性

- 任务唯一键保证同批同类型不会重复入队；失败后重试只更新同一任务行的 attempts/last_error。
- 执行派生只读 `fetchTurn` 原始轮次，绝不 UPDATE/DELETE 原始 `memory_turns`；
  主提交后的原始轮次保持 `consolidated=1` 与原文本、原 `character_id` 不变。
- 重试成功后派生写入（entityIngest/cognitiveIngest）自身按原实现幂等；
  `v3110` 测试将 completed job 强制改回 pending 重跑，验证 observations/relationships 数量不变。
- `memory.reset` 增加 `DELETE FROM memory_derived_jobs`，与其他记忆表一同清理。

## 5. 验收测试（v3110-derived-jobs.test.mjs，6 项）

1. **entityIngest 失败**：注入 `INJECTED_ENTITY_FAIL`；主事务仍 ok，轮次 content/character/consolidated=1
   不变；entity job `failed`（attempts=1,last_error 含注入错误），cognitive job 仍 `completed`。
2. **entity 恢复**：恢复原函数后 `recoverDerivedJobs({c-A,s-entity})` → entity `completed`, attempts=2,
   remaining=0；原轮次文本不变。
3. **cognitiveIngest 失败**：注入 `INJECTED_COG_FAIL`；entity job `completed`，cognitive `failed`；
   原轮次不变；恢复后 cognitive `completed` attempts=2，并生成 observations。
4. **部分成功 + 重复执行幂等**：重跑后 observations/relationships 数量与之前相等，原文不变。
5. **处理期间崩溃**：手工构造主事务已提交（consolidated=1）、jobs 为 processing attempts=1 的状态；
   dispose 原 ctx、重新打开同一 dataDir 的新 memory 实例与新 consolidator，`recoverDerivedJobs` 完成后
   jobs completed attempts=2，原轮次文本/角色/consolidated 不变。
6. **状态汇总与原始轮次总数**：`derivedJobsStatus()` 中 pending/processing/failed=0，completed ≥ 8；
   总 memory_turns 仍为 4。

旧 44 入口全部继续通过（加本测试共 45）。

## 6. 剩余风险与后续

- **尚无历史 consolidated 轮次回填扫描**：v3.11.0 之前已经 consolidated 且当时 entity/cognitive
  失败的轮次没有任务行；需要一个明确的 backfill/缺失识别扫描来补建任务（下一轮补）。
- 目前失败重试依赖于下一次该 session 的 `run`、启动 `subscribe()` 或显式 `recoverDerivedJobs()`；
  未加入定时退避（backoff）调度器，也没有最大重试次数上限/死信隔离。
- `entity_ingest` 的 `entityExtractMode: llm` 字段抽取仍是原先异步旁路（不在本任务表内），
  其失败恢复尚未纳入 job 表。
- 本报告只覆盖派生任务恢复；`setCharacter` 所有权、自适应状态隔离与 Phase 5 召回体系仍未完成。

## 7. v3.11.1 补丁：历史缺失识别与回填

- 新增 `consolidator.findMissingDerivedJobs({characterId?, sessionId?, limit?})`：从任务存储
  `list()` 构建 `(job_type|character_id|turn_id)` 覆盖集合，扫描 `memory_turns WHERE consolidated <> 0`
  中缺少任一启用派生类型的轮次（只读诊断，不写库）。
- 新增 `consolidator.backfillDerivedJobs(options)`（也可 `recoverDerivedJobs({backfill:true, limit})`）：
  对缺失轮次逐个补建任务后执行 drain；`limit` 限制本次扫描的已 consolidated 轮次数，防止一次全库扫描。
- `v3110-derived-jobs` 新增第 7 项：手工构造无 job 行的历史 consolidated 轮次 → 找到 2 类缺失 →
  `backfillDerivedJobs({characterId:'c-B',sessionId:'s-legacy'})` → `enqueued=2, failed=0,
  remainingMissing=0`，两项任务 completed，原轮次文本与 `character_id='c-B'` 不变。
- 此补丁对应代码提交见 tag `v3.11.1`；全量 45 入口通过（`docs/evidence/full-suite-v3111.txt`）。
- 仍未解决：定时退避/最大重试次数、entityExtractMode:llm 旁路字段抽取的 job 化。

## 8. 后续版本附注（最终验收基线）

- 本报告正文绑定 v3.11.0（含 §7 v3.11.1 补丁）；派生任务状态/重试/崩溃恢复/历史缺失回填的测试一直保留在
  最终全量入口 `test/v3110-derived-jobs.test.mjs` 中（7 项）。
- 最终代码基线：Commit `ba4b9827dd823f3a6a75fa98df76679cc0b10de3` / Tag `v3.12.6` / package `3.12.6` /
  Schema `14`；最终全量证据 `docs/evidence/full-suite-v3126.txt` — `TOTAL=53 FAIL=0`。
- §7 末尾“仍未解决”的定时退避、最大重试次数、entityExtractMode:llm 旁路 job 化仍是已知残余，
  见 `FINAL-ACCEPTANCE.md` §4；本报告不把它们写成已实现。
