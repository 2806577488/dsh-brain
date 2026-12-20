/**
 * v3.12.2 任务书 Phase 5 D4/D5 回归：实体/Episode/观点/时间深层追溯；原文与派生信息区分；
 * context 层将召回证据组织为上下文文本且不修改长期记忆。
 *
 *   node test/v3122-phase5-expand.test.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { closeAllDatabases } from '../src/db.js'
import { createContextService } from '../src/context.js'
import { DEFAULT_CONTEXT_CONFIG, normalizeContextConfig } from '../src/config.js'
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
  return {
    get: (name) => services.get(name),
    provide: (name, value) => {
      services.set(name, value)
      return () => services.delete(name)
    },
    effect: (fn) => fn(),
    on: () => () => {},
    inject: () => {},
  }
}

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-brain-v3122-expand-'))
try {
  const ctx = createCtx()
  memoryPlugin.apply(ctx, { dataDir: path.join(ROOT, 'live'), maxTextChars: 2000 })
  const memory = ctx.get('brainMemory')
  seedCharacters(memory, ['self', 'c-A', 'c-B'])
  assert.ok(memory.setCharacter('s-A', 'c-A') !== null)
  assert.ok(memory.setCharacter('s-B', 'c-B') !== null)
  const user1 = '我决定不采用第二种设计，因为维护成本太高。'
  const reply1 = '你当时说第二种设计的维护成本太高。'
  memory.rememberTurn({ user: user1, assistant: reply1, sessionId: 's-A', seq: 1, characterId: 'c-A' })
  memory.rememberTurn({ user: '后来我们又聊了设计和实施的折中。', assistant: '好，我记下折中。', sessionId: 's-A', seq: 2, characterId: 'c-A' })
  memory.rememberTurn({ user: 'B 的第二种设计是另一次预算事件。', assistant: 'B 的预算事件。', sessionId: 's-B', seq: 1, characterId: 'c-B' })
  const t1 = memory.turns({ sessionId: 's-A' }).find((item) => item.seq === 1)
  assert.ok(t1)
  const now = new Date().toISOString()
  const db = memory.handle().db
  db.prepare("INSERT INTO entities(id,kind,name,character_id,created_at) VALUES('ent-1','project','设计项目','c-A',?)").run(now)
  db.prepare("INSERT INTO entity_facts(id,entity_id,kind,text,at,turn_id,session_id,created_at) VALUES('ef-1','ent-1','note','设计项目采用折中方案', ?, ?, 's-A', ?)").run(now, t1.id, now)
  db.prepare("INSERT INTO entity_turns(entity_id,turn_id,at,session_id) VALUES('ent-1',?,?,'s-A')").run(t1.id, now)
  db.prepare(
    "INSERT INTO memory_episodes(id,session_id,at,summary,turn_ids,salience,terms,created_at,character_id) VALUES('ep-1','s-A',?,'关于设计和第二种设计取舍的对话',?,0.8,'设计 第二种设计 折中',?,'c-A')",
  ).run(now, JSON.stringify([t1.id, 'turn-s-A-2']), now)
  db.prepare(
    "INSERT INTO observations(id,character_id,episode_id,observation_type,content,source_type,source_turn_id,confidence,observed_at,created_at) VALUES('obs-1','c-A','ep-1','fact','用户说第二种设计维护成本高','user_said',?,0.8,?,?)",
  ).run(t1.id, now, now)
  db.prepare(
    "INSERT INTO beliefs(id,character_id,proposition,confidence,status,evidence_refs,source_type,source_turn_id,created_at,updated_at) VALUES('b-1','c-A','用户认为第二种设计维护成本太高',0.7,'active',?,'user_said',?,?,?)",
  ).run(JSON.stringify([t1.id]), t1.id, now, now)
  db.prepare(
    "INSERT INTO belief_changes(id,belief_id,character_id,change_type,old_confidence,new_confidence,old_status,new_status,reason,evidence_refs,source_turn_id,at) VALUES('bc-1','b-1','c-A','challenged',0.7,0.6,'active','challenged','新证据讨论折中',?, 'turn-s-A-2', ?)",
  ).run(JSON.stringify(['turn-s-A-2']), now)

  check('recallExpand(entity)：返回 entity_fact（派生）和来源原文 turn（verified-original）', () => {
    const result = memory.recallExpand({ sessionId: 's-A', kind: 'entity', id: 'ent-1', limit: 20 })
    assert.equal(result.ok, true, JSON.stringify(result))
    const fact = result.evidence.find((item) => item.kind === 'entity_fact')
    const turn = result.evidence.find((item) => item.kind === 'turn' && item.id === t1.id)
    assert.ok(fact && fact.derived === true && fact.sourceTurnId === t1.id)
    assert.equal(fact.trust, 'derived-with-source')
    assert.ok(turn && turn.trust === 'verified-original' && turn.originalText.user === user1)
  })

  check('recallExpand(episode)：返回 episode、来源 turnIds 与 observations；turn 仍是完整原文', () => {
    const result = memory.recallExpand({ sessionId: 's-A', kind: 'episode', id: 'ep-1', limit: 20 })
    assert.equal(result.ok, true)
    const ep = result.evidence.find((item) => item.kind === 'episode')
    assert.equal(ep.id, 'ep-1')
    assert.equal(ep.derived, true)
    assert.equal(ep.sourceEpisodeId, 'ep-1')
    assert.deepEqual(ep.sourceTurnIds, [t1.id, 'turn-s-A-2'])
    assert.ok(result.evidence.some((item) => item.kind === 'observation' && item.episode_id === undefined && item.sourceTurnId === t1.id))
    assert.ok(result.evidence.filter((item) => item.kind === 'turn').every((item) => item.characterId === 'c-A'))
  })

  check('recallExpand(belief)：返回 belief + changes + 引用原文；观点不会被伪装成原文', () => {
    const result = memory.recallExpand({ sessionId: 's-A', kind: 'belief', id: 'b-1', limit: 20 })
    assert.equal(result.ok, true)
    const belief = result.evidence.find((item) => item.kind === 'belief')
    assert.ok(belief && belief.derived === true && belief.trust === 'derived-with-source')
    assert.ok(belief.text.includes('维护成本太高'))
    assert.ok(result.evidence.some((item) => item.kind === 'belief_change' && item.id === 'bc-1'))
    const turns = result.evidence.filter((item) => item.kind === 'turn')
    assert.ok(turns.some((item) => item.id === t1.id && item.trust === 'verified-original'))
  })

  check('recallExpand(time)：按角色与时间范围取原文 turn', () => {
    const lower = new Date(Date.now() - 86400000).toISOString()
    const upper = new Date(Date.now() + 86400000).toISOString()
    const result = memory.recallExpand({ sessionId: 's-A', kind: 'time', from: lower, to: upper, limit: 50 })
    assert.equal(result.ok, true)
    assert.ok(result.evidence.length >= 2)
    assert.ok(result.evidence.every((item) => item.kind === 'turn' && item.characterId === 'c-A'))
    assert.ok(result.evidence.some((item) => item.id === t1.id))
  })

  check('recallExpand 分页 cursor：limit 2 首次只返回部分，nextCursor 可取下一页且不丢结果', () => {
    const first = memory.recallExpand({ sessionId: 's-A', kind: 'episode', id: 'ep-1', limit: 2 })
    assert.equal(first.ok, true)
    assert.equal(first.evidence.length, 2)
    assert.equal(first.hasMore, true)
    assert.ok(typeof first.nextCursor === 'string')
    const seen = new Set(first.evidence.map((item) => `${item.kind}:${item.id}`))
    let cursor = first.nextCursor
    let guard = 0
    while (cursor !== null && guard < 10) {
      const page = memory.recallExpand({ sessionId: 's-A', kind: 'episode', id: 'ep-1', limit: 2, cursor })
      for (const item of page.evidence) seen.add(`${item.kind}:${item.id}`)
      cursor = page.nextCursor
      guard += 1
    }
    assert.equal(seen.size, first.total)
    assert.ok(seen.has(`turn:${t1.id}`))
    assert.ok(seen.has('episode:ep-1'))
  })

  check('recallExpand 跨角色拒绝：B 不能展开 A 的实体/Episode/观点', () => {
    for (const input of [
      { kind: 'entity', id: 'ent-1' },
      { kind: 'episode', id: 'ep-1' },
      { kind: 'belief', id: 'b-1' },
    ]) {
      const result = memory.recallExpand({ sessionId: 's-B', ...input })
      assert.equal(result.ok, false, JSON.stringify(result))
      assert.equal(result.reason, 'character-mismatch')
    }
  })

  check('context.recallEvidence：原文模式用 [原文][turn:…] 展示完整原话，不改长期记忆', () => {
    const config = normalizeContextConfig({ ...DEFAULT_CONTEXT_CONFIG, commandEnabled: false }).config
    const context = createContextService({
      ctx: { get: (name) => (name === 'brainMemory' ? memory : undefined) },
      config,
      log: () => {},
    })
    const db = memory.handle().db
    const before = ['memory_turns', 'memory_episodes', 'entities', 'beliefs'].map(
      (table) => db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get().c,
    )
    const result = context.recallEvidence({ sessionId: 's-A', query: '第二种设计', mode: 'search', limit: 5 })
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.ok(result.text.includes('[原文]'))
    assert.ok(result.text.includes(`[turn:${t1.id}]`))
    assert.ok(result.text.includes(user1))
    assert.ok(result.text.includes(reply1))
    assert.ok(!result.text.includes('B 的第二种设计'))
    const after = ['memory_turns', 'memory_episodes', 'entities', 'beliefs'].map(
      (table) => db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get().c,
    )
    assert.deepEqual(after, before)
  })

  check('context.recallEvidence：派生证据有 [派生:…] 标签，引用原文 [turn:…] 与原文块分开', () => {
    const config = normalizeContextConfig({ ...DEFAULT_CONTEXT_CONFIG, commandEnabled: false }).config
    const context = createContextService({
      ctx: { get: (name) => (name === 'brainMemory' ? memory : undefined) },
      config,
      log: () => {},
    })
    const expanded = memory.recallExpand({ sessionId: 's-A', kind: 'episode', id: 'ep-1', limit: 20 })
    const result = context.recallEvidence({ sessionId: 's-A', evidence: expanded.evidence })
    assert.equal(result.ok, true)
    assert.ok(result.text.includes('[episode:ep-1]'))
    assert.ok(result.text.includes('[派生:derived-with-source]'))
    assert.ok(result.text.includes(`[turn:${t1.id}]`))
    assert.ok(result.text.includes('[原文]'))
    assert.ok(result.text.includes(user1))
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
