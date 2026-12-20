/**
 * v3.12.4 任务书 Phase 5：多方式统一召回入口 + 上下文组织后自动写入 recalled_ref 锚点。
 *
 *   node test/v3124-phase5-lookup-anchors.test.mjs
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

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-brain-v3124-lookup-'))
try {
  const ctx = createCtx()
  memoryPlugin.apply(ctx, { dataDir: path.join(ROOT, 'live'), maxTextChars: 2000 })
  const memory = ctx.get('brainMemory')
  seedCharacters(memory, ['self', 'c-A', 'c-B'])
  memory.setCharacter('s-A', 'c-A')
  memory.setCharacter('s-B', 'c-B')
  const userText = '统一召回入口测试：我明确说过第二种设计不采用，因为维护成本高。'
  memory.rememberTurn({ user: userText, assistant: '已记录统一召回入口测试。', sessionId: 's-A', seq: 1, characterId: 'c-A' })
  const turn = memory.turns({ sessionId: 's-A' })[0]
  const now = new Date().toISOString()
  const db = memory.handle().db
  db.prepare("INSERT INTO entities(id,kind,name,character_id,session_id,created_at) VALUES('ent-lookup','project','统一召回项目','c-A','s-A',?)").run(now)
  db.prepare("INSERT INTO entity_facts(id,entity_id,kind,text,at,turn_id,session_id,created_at) VALUES('ef-lookup','ent-lookup','decision','采用统一召回',?,?,'s-A',?)").run(now, turn.id, now)
  db.prepare("INSERT INTO entity_turns(entity_id,turn_id,at,session_id) VALUES('ent-lookup',?,?,'s-A')").run(turn.id, now)
  db.prepare("INSERT INTO memory_episodes(id,session_id,at,summary,turn_ids,salience,terms,created_at,character_id) VALUES('ep-lookup','s-A',?,'统一召回入口测试情节',?,0.8,'统一 召回',?,'c-A')").run(now, JSON.stringify([turn.id]), now)

  check('recallLookup search/original：统一入口返回 mode 与证据', () => {
    const searched = memory.recallLookup({ sessionId: 's-A', mode: 'search', query: '第二种设计', limit: 5 })
    assert.equal(searched.mode, 'search')
    assert.equal(searched.ok, true)
    assert.ok(searched.evidence.some((item) => item.id === turn.id && item.trust === 'verified-original'))
    const original = memory.recallLookup({ sessionId: 's-A', mode: 'original', query: '第二种设计', limit: 5 })
    assert.equal(original.mode, 'original')
    assert.equal(original.ok, true)
    assert.equal(original.turns.find((item) => item.id === turn.id).user, userText)
  })

  check('recallLookup 自动按实体/Episode/时间进入对应追溯模式', () => {
    const entity = memory.recallLookup({ sessionId: 's-A', entityId: 'ent-lookup' })
    assert.equal(entity.mode, 'entity')
    assert.equal(entity.ok, true)
    assert.ok(entity.evidence.some((item) => item.id === 'ef-lookup' && item.derived === true))
    const episode = memory.recallLookup({ sessionId: 's-A', episodeId: 'ep-lookup' })
    assert.equal(episode.mode, 'episode')
    assert.equal(episode.ok, true)
    assert.equal(episode.evidence.find((item) => item.kind === 'episode').id, 'ep-lookup')
    const lower = new Date(Date.now() - 86400000).toISOString()
    const upper = new Date(Date.now() + 86400000).toISOString()
    const time = memory.recallLookup({ sessionId: 's-A', from: lower, to: upper })
    assert.equal(time.mode, 'time')
    assert.equal(time.ok, true)
    assert.ok(time.evidence.some((item) => item.id === turn.id))
    const bad = memory.recallLookup({ sessionId: 's-A', mode: 'not-a-mode' })
    assert.equal(bad.ok, false)
    assert.equal(bad.reason, 'unsupported-lookup-mode')
    const foreign = memory.recallLookup({ sessionId: 's-B', entityId: 'ent-lookup' })
    assert.equal(foreign.ok, false)
    assert.equal(foreign.reason, 'character-mismatch')
  })

  check('context.recallEvidence 自动把已召回引用写入 recalled_ref 锚点，不写长期记忆', () => {
    const context = createContextService({
      ctx: { get: (name) => (name === 'brainMemory' ? memory : undefined) },
      config: normalizeContextConfig({ ...DEFAULT_CONTEXT_CONFIG, commandEnabled: false }).config,
      log: () => {},
    })
    const tables = ['memory_turns', 'memory_episodes', 'entities', 'beliefs']
    const before = tables.map((table) => db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get().c)
    const result = context.recallEvidence({ sessionId: 's-A', query: '第二种设计', mode: 'search', limit: 5 })
    assert.equal(result.ok, true)
    const anchors = memory.recallAnchors({ sessionId: 's-A' })
    const ref = anchors.find((item) => item.kind === 'recalled_ref' && item.key === `turn:${turn.id}`)
    assert.ok(ref, '召回后没有记录 recalled_ref 锚点')
    assert.equal(ref.value.trust, 'verified-original')
    assert.equal(ref.sourceTurnId, turn.id)
    const after = tables.map((table) => db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get().c)
    assert.deepEqual(after, before)
  })

  check('任务变化时 context.recallEvidence 可从重建锚点（task/topic）生成检索线索并追加召回', () => {
    const context = createContextService({
      ctx: { get: (name) => (name === 'brainMemory' ? memory : undefined) },
      config: normalizeContextConfig({ ...DEFAULT_CONTEXT_CONFIG, commandEnabled: false }).config,
      log: () => {},
    })
    memory.recallAnchorRebuild({ sessionId: 's-A', task: '找回第二种设计不采用的理由' })
    const tables = ['memory_turns', 'memory_episodes', 'entities', 'beliefs']
    const before = tables.map((table) => db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get().c)
    const result = context.recallEvidence({ sessionId: 's-A', limit: 5 })
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.ok(typeof result.query === 'string' && result.query.length > 0)
    assert.ok(result.query.includes('第二种设计'))
    assert.ok(result.evidence.some((item) => item.id === turn.id && item.trust === 'verified-original'))
    const after = tables.map((table) => db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get().c)
    assert.deepEqual(after, before)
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
