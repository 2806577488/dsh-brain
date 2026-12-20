/**
 * v3.9.0 任务书回归：P0-02 Consolidator 按角色拆批、固定批次角色、LLM/绑定切换不串写、
 * 失败重试同一事务不重复。
 *
 *   node test/v390-consolidate.test.mjs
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
function check(name, fn) {
  fn()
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
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    emit(event, ...args) {
      for (const handler of [...(handlers.get(event) ?? [])]) handler(...args)
    },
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

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-brain-v390-cons-'))
const userEvent = (seq, text) => ({
  type: 'user/message',
  seq,
  time: Date.now(),
  data: { id: `u-${seq}`, content: [{ type: 'text', text }], source: { kind: 'user' } },
})
const assistantEvent = (seq, text) => ({
  type: 'assistant/message',
  seq,
  time: Date.now(),
  data: {
    message: {
      id: `a-${seq}`,
      content: [{ type: 'text', text }],
      source: { kind: 'model', provider: 'x', model: 'y' },
    },
    stream: [],
  },
})
const emit = (ctx, sessionId, event) => ctx.emit('session/event', { id: sessionId, header: { id: sessionId } }, event)
function say(ctx, sessionId, userSeq, text, reply) {
  emit(ctx, sessionId, userEvent(userSeq, text))
  emit(ctx, sessionId, assistantEvent(userSeq + 1, reply))
}

try {
  const ctx = createCtx()
  memoryPlugin.apply(ctx, { dataDir: path.join(ROOT, 'live') })
  const memory = ctx.get('brainMemory')
  seedCharacters(memory, ['c-A', 'c-B'])
  const consolidator = createConsolidator({
    ctx,
    config: {
      consolidateEnabled: true,
      consolidateMode: 'rule',
      consolidateEveryTurns: 99,
      idleConsolidateMs: 0,
      entityEnabled: true,
      entityExtractMode: 'rule',
      characterEnabled: false,
    },
    log: () => {},
  })
  const db = memory.handle().db

  // ── 1. 同一 session 先 A 后 B：必须拆成两个单角色批次，各归各 ──────────────
  assert.ok(memory.setCharacter('s-mix', 'c-A') !== null)
  say(ctx, 's-mix', 1, '我是 A，我想去北极看极光。', 'A 的计划记下了。')
  memory.setCharacter('s-mix', 'c-B')
  say(ctx, 's-mix', 3, '我是 B，我想去南极看企鹅。', 'B 的计划记下了。')

  const mixedResult = await consolidator.consolidateNow('s-mix', { reason: 'manual' })
  check('P0-02：混合角色未巩固轮次分角色处理（不串写）', () => {
    assert.equal(mixedResult.ok, true, JSON.stringify(mixedResult))
    const turns = db.prepare("SELECT character_id, consolidated FROM memory_turns WHERE session_id = 's-mix'").all()
    assert.equal(turns.length, 2)
    assert.deepEqual(turns.map((row) => row.character_id).sort(), ['c-A', 'c-B'])
    assert.ok(turns.every((row) => Number(row.consolidated) === 1), '两个角色批次都应被标记')
    const episodes = db
      .prepare("SELECT character_id, summary FROM memory_episodes WHERE session_id = 's-mix'")
      .all()
    assert.equal(episodes.length, 2, JSON.stringify(episodes))
    const epA = episodes.find((row) => row.character_id === 'c-A')
    const epB = episodes.find((row) => row.character_id === 'c-B')
    assert.ok(epA && epA.summary.includes('北极') && !epA.summary.includes('南极'), JSON.stringify(epA))
    assert.ok(epB && epB.summary.includes('南极') && !epB.summary.includes('北极'), JSON.stringify(epB))
    const summaries = db.prepare('SELECT character_id, side, summary FROM memory_summaries').all()
    const sA = summaries.find((row) => row.character_id === 'c-A' && row.side === 'user')
    const sB = summaries.find((row) => row.character_id === 'c-B' && row.side === 'user')
    assert.ok(sA && sA.summary.includes('北极') && !sA.summary.includes('南极'), JSON.stringify(sA))
    assert.ok(sB && sB.summary.includes('南极') && !sB.summary.includes('北极'), JSON.stringify(sB))
    const summaryVersions = db
      .prepare('SELECT character_id, source_turn_ids, source_algorithm FROM memory_summary_versions')
      .all()
    assert.ok(summaryVersions.length >= 2, '摘要版本缺失')
    for (const version of summaryVersions) {
      assert.equal(version.source_algorithm, 'rule', '摘要版本未记录生成算法')
      assert.ok(JSON.parse(version.source_turn_ids).length > 0, '摘要版本缺少来源轮次')
    }
    const obs = db.prepare("SELECT character_id, content FROM observations WHERE source_turn_id LIKE 'turn-s-mix-%'").all()
    for (const item of obs) {
      if (item.character_id === 'c-A') assert.ok(!item.content.includes('南极'), JSON.stringify(item))
      if (item.character_id === 'c-B') assert.ok(!item.content.includes('北极'), JSON.stringify(item))
    }
    const crossFacts = db
      .prepare("SELECT character_id, text FROM memory_facts WHERE text LIKE '%北极%' AND character_id = 'c-B' OR text LIKE '%南极%' AND character_id = 'c-A'")
      .all()
    assert.deepEqual(crossFacts, [], 'facts 跨角色写入')
    // P1-02（第一阶段）：规则事实带来源轮次与生成算法；旧数据为空但不伪造。
    const sourced = db
      .prepare("SELECT character_id, source_turn_id, source_algorithm FROM memory_facts WHERE source_session = 's-mix'")
      .all()
    for (const fact of sourced) {
      assert.ok(fact.source_turn_id && fact.source_turn_id.startsWith('turn-s-mix-'), JSON.stringify(fact))
      assert.equal(fact.source_algorithm, 'rule')
    }
    const evidence = db
      .prepare("SELECT fact_id, turn_id, algorithm FROM memory_fact_evidence WHERE turn_id LIKE 'turn-s-mix-%'")
      .all()
    assert.ok(evidence.length >= sourced.length, '事实没有追加多来源证据')
    assert.ok(evidence.every((item) => item.algorithm === 'rule'))
  })

  // ── 2. 下游写入期间发生角色切换：仍归批次固定角色 ─────────────────────────
  assert.ok(memory.setCharacter('s-switch', 'c-A') !== null)
  say(ctx, 's-switch', 10, '我是 A，正在处理只属于 A 的项目。', 'A 项目继续。')
  const originalApplyFacts = memory.applyFacts
  let switched = false
  memory.applyFacts = function patchedApplyFacts(...args) {
    if (!switched) {
      switched = true
      memory.setCharacter('s-switch', 'c-B')
    }
    return originalApplyFacts.apply(this, args)
  }
  let switchedRun
  try {
    switchedRun = await consolidator.consolidateNow('s-switch', { reason: 'manual' })
  } finally {
    memory.applyFacts = originalApplyFacts
  }
  check('P0-02：处理期间角色切换不影响批次归属（固定 owner 贯穿下游）', () => {
    assert.equal(switchedRun.ok, true, JSON.stringify(switchedRun))
    assert.equal(switched, true)
    const ep = db.prepare("SELECT character_id, summary FROM memory_episodes WHERE session_id = 's-switch'").all()
    assert.equal(ep.length, 1, JSON.stringify(ep))
    assert.equal(ep[0].character_id, 'c-A')
    assert.ok(ep[0].summary.includes('只属于 A'))
    assert.equal(
      db.prepare("SELECT COUNT(*) AS c FROM memory_episodes WHERE character_id = 'c-B' AND session_id = 's-switch'").get().c,
      0,
      '下游写到了切换后的 B',
    )
    const sA = db.prepare("SELECT summary FROM memory_summaries WHERE character_id = 'c-A' AND side = 'user'").get()
    assert.ok(sA && sA.summary.includes('只属于 A'))
    assert.equal(
      db.prepare("SELECT COUNT(*) AS c FROM memory_summaries WHERE character_id = 'c-B' AND summary LIKE '%只属于 A%'").get().c,
      0,
    )
    assert.equal(memory.characterOf('s-switch'), 'c-B', '夹具应把绑定切到 B')
  })

  // ── 3. 失败重试安全：markConsolidated 抛错 → facts/episode/summary 一起回滚 ─
  assert.ok(memory.setCharacter('s-retry', 'c-A') !== null)
  say(ctx, 's-retry', 20, '我是 A，我计划下周三完成报价方案。', '好的，下周三对齐。')
  const originalMark = memory.markConsolidated
  let markCalls = 0
  memory.markConsolidated = function patchedMark(...args) {
    markCalls += 1
    if (markCalls === 1) throw new Error('forced-mark-failure')
    return originalMark.apply(this, args)
  }
  let failed
  try {
    failed = await consolidator.consolidateNow('s-retry', { reason: 'manual' })
  } finally {
    // 保留 patched 到第二次调用后再恢复
  }
  const afterFailure = {
    turns: db.prepare("SELECT COUNT(*) AS c FROM memory_turns WHERE session_id = 's-retry' AND consolidated = 1").get().c,
    episodes: db.prepare("SELECT COUNT(*) AS c FROM memory_episodes WHERE session_id = 's-retry'").get().c,
    facts: db.prepare("SELECT COUNT(*) AS c FROM memory_facts WHERE source_session = 's-retry'").get().c,
    summary: db.prepare("SELECT COALESCE(MAX(summary), '') AS s FROM memory_summaries WHERE character_id = 'c-A' AND side = 'user'").get().s,
  }
  const retried = await consolidator.consolidateNow('s-retry', { reason: 'manual' })
  memory.markConsolidated = originalMark
  check('P0-02：失败批次整批回滚，重试成功且不重复', () => {
    assert.equal(failed.ok, false, JSON.stringify(failed))
    assert.equal(Number(afterFailure.turns), 0, '失败后轮次被标记')
    assert.equal(Number(afterFailure.episodes), 0, '失败后 episode 残留')
    assert.equal(Number(afterFailure.facts), 0, '失败后 facts 残留（应在同一事务回滚）')
    assert.equal(afterFailure.summary.includes('报价方案'), false, '失败后摘要残留')
    assert.equal(retried.ok, true, JSON.stringify(retried))
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM memory_turns WHERE session_id = 's-retry' AND consolidated = 1").get().c, 1)
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM memory_episodes WHERE session_id = 's-retry'").get().c, 1)
  })

  consolidator.dispose()
  ctx.disposeAll()
  console.log(`\n全部通过：${passed} 项`)
} finally {
  closeAllDatabases()
  fs.rmSync(ROOT, { recursive: true, force: true })
}
