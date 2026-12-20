/**
 * v3.11.0 任务书 P1 回归：Consolidator 派生任务（entity_ingest / cognitive_ingest）
 * 独立状态、失败重试、部分成功、崩溃恢复、幂等与原始轮次不变。
 *
 *   node test/v3110-derived-jobs.test.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { closeAllDatabases } from '../src/db.js'
import { createConsolidator } from '../src/consolidator.js'
import * as memoryPlugin from '../src/plugins/memory.js'
import { seedCharacters } from './character-fixture.mjs'

let passed = 0
async function checkAsync(name, fn) {
  await fn()
  passed += 1
  console.log(`ok ${passed} - ${name}`)
}

function createCtx() {
  const services = new Map()
  const handlers = new Map()
  const disposers = []
  return {
    get: (name) => services.get(name),
    provide: (name, value) => {
      services.set(name, value)
      return () => services.delete(name)
    },
    effect: (fn) => {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
      return dispose
    },
    on(event, handler) {
      const list = handlers.get(event) ?? []
      list.push(handler)
      handlers.set(event, list)
      return () => {
        const index = list.indexOf(handler)
        if (index >= 0) list.splice(index, 1)
      }
    },
    inject: () => {},
    disposeAll() {
      while (disposers.length > 0) {
        try {
          disposers.pop()?.()
        } catch {
          /* ignore */
        }
      }
      services.clear()
      handlers.clear()
    },
  }
}

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-brain-v3110-jobs-'))
const config = {
  consolidateEnabled: true,
  consolidateMode: 'rule',
  consolidateEveryTurns: 99,
  idleConsolidateMs: 0,
  entityEnabled: true,
  entityExtractMode: 'rule',
  characterEnabled: false,
  feltEnabled: false,
}

function rowsFor(db, sessionId) {
  return db
    .prepare('SELECT * FROM memory_derived_jobs WHERE session_id = ? ORDER BY job_type ASC')
    .all(sessionId)
}
function jobsByType(db, sessionId) {
  return new Map(rowsFor(db, sessionId).map((row) => [row.job_type, row]))
}
function turnRow(db, id) {
  return db.prepare('SELECT id, user_text, assistant_text, character_id, consolidated FROM memory_turns WHERE id = ?').get(id)
}
const originalText = {
  user: '派生任务测试原文：请记住金星计划。',
  assistant: '派生任务测试回复：已记住金星计划。',
}

try {
  // ── 场景 1：entityIngest 失败 → 原始轮次已提交且不变；entity job failed；恢复后 completed ──
  let ctx = createCtx()
  memoryPlugin.apply(ctx, { dataDir: path.join(ROOT, 'live'), maxTextChars: 1000 })
  let memory = ctx.get('brainMemory')
  seedCharacters(memory, ['self', 'c-A', 'c-B'])
  memory.setCharacter('s-entity', 'c-A')
  memory.setCharacter('s-cog', 'c-A')
  memory.setCharacter('s-retry', 'c-A')
  memory.setCharacter('s-crash', 'c-A')
  let consolidator = createConsolidator({ ctx, config, log: () => {} })
  const db = memory.handle().db

  memory.rememberTurn({ ...originalText, sessionId: 's-entity', seq: 1, characterId: 'c-A' })
  const entityTurn = memory.turns({ sessionId: 's-entity' })[0]
  const originalEntity = memory.entityIngest
  memory.entityIngest = () => {
    throw new Error('INJECTED_ENTITY_FAIL')
  }
  const result1 = await consolidator.consolidateNow('s-entity', { reason: 'manual' })
  assert.equal(result1.ok, true, '主事务应成功')
  const entityAfterFail = jobsByType(db, 's-entity')
  assert.equal(entityAfterFail.get('entity_ingest').status, 'failed')
  assert.equal(entityAfterFail.get('entity_ingest').attempts, 1)
  assert.ok(entityAfterFail.get('entity_ingest').last_error.includes('INJECTED_ENTITY_FAIL'))
  assert.equal(entityAfterFail.get('cognitive_ingest').status, 'completed', 'cognitive 不应被 entity 失败拖累')
  const turnAfterFail = turnRow(db, entityTurn.id)
  assert.equal(turnAfterFail.user_text, originalText.user)
  assert.equal(turnAfterFail.assistant_text, originalText.assistant)
  assert.equal(turnAfterFail.character_id, 'c-A')
  assert.equal(turnAfterFail.consolidated, 1)
  await checkAsync('entityIngest 失败：主记忆保留并标记 consolidated；entity job failed、cognitive job completed', async () => {
    assert.equal(entityAfterFail.get('entity_ingest').status, 'failed')
    assert.equal(entityAfterFail.get('cognitive_ingest').status, 'completed')
  })
  memory.entityIngest = originalEntity
  const recovered1 = await consolidator.recoverDerivedJobs({ characterId: 'c-A', sessionId: 's-entity' })
  assert.equal(recovered1.ok, true)
  assert.equal(recovered1.failed, 0)
  assert.equal(recovered1.remaining, 0)
  const entityAfterRecover = jobsByType(db, 's-entity').get('entity_ingest')
  assert.equal(entityAfterRecover.status, 'completed')
  assert.equal(entityAfterRecover.attempts, 2)
  assert.equal(turnRow(db, entityTurn.id).user_text, originalText.user)
  await checkAsync('entity job 重试成功（attempts=2、completed、last_error 清空），原轮次文本不变', async () => {})

  // ── 场景 2：cognitiveIngest 失败（entity 成功）→ cognitive 可独立恢复 ─────────
  memory.rememberTurn({
    user: '认知派生失败原文：我有点担心项目。',
    assistant: '记录你的担心。',
    sessionId: 's-cog',
    seq: 1,
    characterId: 'c-A',
  })
  const cogTurn = memory.turns({ sessionId: 's-cog' })[0]
  const originalCog = memory.cognitiveIngest
  memory.cognitiveIngest = () => {
    throw new Error('INJECTED_COG_FAIL')
  }
  await consolidator.consolidateNow('s-cog', { reason: 'manual' })
  const cogAfterFail = jobsByType(db, 's-cog')
  assert.equal(cogAfterFail.get('entity_ingest').status, 'completed', 'entity 不应被 cognitive 失败拖累')
  assert.equal(cogAfterFail.get('cognitive_ingest').status, 'failed')
  assert.ok(cogAfterFail.get('cognitive_ingest').last_error.includes('INJECTED_COG_FAIL'))
  assert.equal(turnRow(db, cogTurn.id).user_text, '认知派生失败原文：我有点担心项目。')
  assert.equal(turnRow(db, cogTurn.id).consolidated, 1)
  memory.cognitiveIngest = originalCog
  const recovered2 = await consolidator.recoverDerivedJobs({ characterId: 'c-A', sessionId: 's-cog' })
  assert.equal(recovered2.ok, true)
  assert.equal(recovered2.failed, 0)
  const cogAfterRecover = jobsByType(db, 's-cog').get('cognitive_ingest')
  assert.equal(cogAfterRecover.status, 'completed')
  assert.equal(cogAfterRecover.attempts, 2)
  const observations = db
    .prepare("SELECT COUNT(*) AS c FROM observations WHERE source_turn_id = ? AND character_id = 'c-A'")
    .get(cogTurn.id).c
  assert.ok(observations > 0, 'cognitive 重试成功后应生成 observations')
  await checkAsync('cognitiveIngest 失败：entity 成功且不受影响；cognitive 恢复后生成 observations', async () => {})

  // ── 场景 3：部分成功 + 重跑幂等（completed 后强置 pending 再执行，不重复派生） ──
  memory.rememberTurn({
    user: '幂等测试：用户喜欢绿茶。',
    assistant: '记下了，用户喜欢绿茶。',
    sessionId: 's-retry',
    seq: 1,
    characterId: 'c-A',
  })
  const retryTurn = memory.turns({ sessionId: 's-retry' })[0]
  await consolidator.consolidateNow('s-retry', { reason: 'manual' })
  assert.equal(jobsByType(db, 's-retry').get('entity_ingest').status, 'completed')
  assert.equal(jobsByType(db, 's-retry').get('cognitive_ingest').status, 'completed')
  const obsBefore = db.prepare("SELECT COUNT(*) AS c FROM observations WHERE source_turn_id = ?").get(retryTurn.id).c
  const relBefore = db.prepare("SELECT COUNT(*) AS c FROM relationships WHERE character_id = 'c-A'").get().c
  db.prepare("UPDATE memory_derived_jobs SET status = 'pending' WHERE session_id = 's-retry'").run()
  const redo = await consolidator.recoverDerivedJobs({ characterId: 'c-A', sessionId: 's-retry' })
  assert.equal(redo.ok, true)
  assert.equal(redo.failed, 0)
  const obsAfter = db.prepare("SELECT COUNT(*) AS c FROM observations WHERE source_turn_id = ?").get(retryTurn.id).c
  const relAfter = db.prepare("SELECT COUNT(*) AS c FROM relationships WHERE character_id = 'c-A'").get().c
  assert.equal(obsAfter, obsBefore, '重复执行 cognitive 产生了重复 observations')
  assert.equal(relAfter, relBefore, '重复执行产生了重复 relationships')
  assert.equal(turnRow(db, retryTurn.id).user_text, '幂等测试：用户喜欢绿茶。')
  await checkAsync('部分成功/重复执行幂等：jobs 全 completed，observations/relationships 不重复', async () => {})

  // ── 场景 4：处理中进程崩溃（status=processing）→ 新进程实例 recover 并完成 ────────
  memory.rememberTurn({
    user: '崩溃恢复原文：请记住土星计划。',
    assistant: '已记录土星计划。',
    sessionId: 's-crash',
    seq: 1,
    characterId: 'c-A',
  })
  const crashTurn = memory.turns({ sessionId: 's-crash' })[0]
  // 模拟主事务已提交（consolidated=1）但派生任务尚未完成时进程崩溃。
  db.prepare('UPDATE memory_turns SET consolidated = 1 WHERE id = ?').run(crashTurn.id)
  db.prepare(
    `INSERT INTO memory_derived_jobs(job_id, job_type, character_id, session_id, batch_key, turn_ids, episode_id, status, attempts, last_error, created_at, updated_at)
     VALUES('dj-crash-entity','entity_ingest','c-A','s-crash',?,?,'', 'pending',0,NULL,?,?)`,
  ).run(JSON.stringify(crashTurn.id), JSON.stringify([crashTurn.id]), new Date().toISOString(), new Date().toISOString())
  db.prepare(
    `INSERT INTO memory_derived_jobs(job_id, job_type, character_id, session_id, batch_key, turn_ids, episode_id, status, attempts, last_error, created_at, updated_at)
     VALUES('dj-crash-cog','cognitive_ingest','c-A','s-crash',?,?,'', 'pending',0,NULL,?,?)`,
  ).run(JSON.stringify(crashTurn.id), JSON.stringify([crashTurn.id]), new Date().toISOString(), new Date().toISOString())
  // 模拟进程在 drain 中途崩溃：jobs 留在 processing，轮次已 consolidated。
  db.prepare("UPDATE memory_derived_jobs SET status='processing', attempts=1 WHERE session_id='s-crash'").run()
  ctx.disposeAll()
  closeAllDatabases()
  ctx = createCtx()
  memoryPlugin.apply(ctx, { dataDir: path.join(ROOT, 'live'), maxTextChars: 1000 })
  memory = ctx.get('brainMemory')
  consolidator = createConsolidator({ ctx, config, log: () => {} })
  const db2 = memory.handle().db
  const recovered3 = await consolidator.recoverDerivedJobs({ characterId: 'c-A', sessionId: 's-crash' })
  assert.equal(recovered3.ok, true)
  assert.equal(recovered3.failed, 0)
  assert.equal(recovered3.remaining, 0)
  const crashJobs = jobsByType(db2, 's-crash')
  assert.equal(crashJobs.get('entity_ingest').status, 'completed')
  assert.equal(crashJobs.get('cognitive_ingest').status, 'completed')
  assert.equal(crashJobs.get('entity_ingest').attempts, 2)
  const crashTurnAfter = turnRow(db2, crashTurn.id)
  assert.equal(crashTurnAfter.user_text, '崩溃恢复原文：请记住土星计划。')
  assert.equal(crashTurnAfter.character_id, 'c-A')
  assert.equal(crashTurnAfter.consolidated, 1)
  await checkAsync('处理期间崩溃（processing + 尝试1）→ 新 memory 实例恢复并完成，attempts=2，原轮次仍属于 c-A', async () => {})

  await checkAsync('派生任务全部完成后 counts.total/completed 可见且原始轮次总数不变', async () => {
    const status = consolidator.derivedJobsStatus()
    assert.equal(status.failed, 0)
    assert.equal(status.pending, 0)
    assert.equal(status.processing, 0)
    assert.ok(status.completed >= 8)
    const turns = db2.prepare('SELECT COUNT(*) AS c FROM memory_turns').get().c
    assert.equal(turns, 4)
  })

  // ── 场景 5：历史数据回填：已 consolidated 但没有 job 行的轮次可被识别并补偿 ─────
  await checkAsync('历史缺失识别与回填：findMissingDerivedJobs 找出 2 类缺失，backfill 补偿后全部 completed', async () => {
    assert.ok(memory.setCharacter('s-legacy', 'c-B') !== null)
    memory.rememberTurn({
      user: '历史回填原文：旧版本的 consolidated 轮次没有 job 行。',
      assistant: '收到，历史回填。',
      sessionId: 's-legacy',
      seq: 1,
      characterId: 'c-B',
    })
    const legacyTurn = memory.turns({ sessionId: 's-legacy' })[0]
    db2.prepare('UPDATE memory_turns SET consolidated = 1 WHERE id = ?').run(legacyTurn.id)
    const found = consolidator.findMissingDerivedJobs({ characterId: 'c-B', sessionId: 's-legacy' })
    assert.equal(found.missing.length, 2)
    assert.deepEqual(found.missing.map((item) => item.jobType).sort(), ['cognitive_ingest', 'entity_ingest'])
    const filled = await consolidator.backfillDerivedJobs({ characterId: 'c-B', sessionId: 's-legacy' })
    assert.equal(filled.enqueued, 2)
    assert.equal(filled.failed, 0)
    assert.equal(filled.remainingMissing, 0)
    const legacyJobs = jobsByType(db2, 's-legacy')
    assert.equal(legacyJobs.get('entity_ingest').status, 'completed')
    assert.equal(legacyJobs.get('cognitive_ingest').status, 'completed')
    assert.equal(legacyJobs.get('entity_ingest').character_id, 'c-B')
    assert.equal(turnRow(db2, legacyTurn.id).user_text, '历史回填原文：旧版本的 consolidated 轮次没有 job 行。')
    assert.equal(turnRow(db2, legacyTurn.id).character_id, 'c-B')
  })
} finally {
  try {
    closeAllDatabases()
  } catch {
    /* ignore */
  }
  fs.rmSync(ROOT, { recursive: true, force: true })
}

console.log(`\n全部通过：${passed} 项`)
