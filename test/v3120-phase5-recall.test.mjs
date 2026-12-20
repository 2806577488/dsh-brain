/**
 * v3.12.0 任务书 Phase 5（D1/D2）回归：原始记忆统一检索入口、可重建索引、原文定位、
 * 精确原文、上下文窗口、分页、角色隔离与不修改长期记忆。
 *
 *   node test/v3120-phase5-recall.test.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { closeAllDatabases } from '../src/db.js'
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

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-brain-v3120-recall-'))
try {
  const ctx = createCtx()
  memoryPlugin.apply(ctx, { dataDir: path.join(ROOT, 'live'), maxTextChars: 2000 })
  const memory = ctx.get('brainMemory')
  seedCharacters(memory, ['self', 'c-A', 'c-B'])
  assert.ok(memory.setCharacter('s-A', 'c-A') !== null)
  assert.ok(memory.setCharacter('s-B', 'c-B') !== null)

  const targetText =
    '很久以前我们讨论过设计，我明确说过为什么不采用第二种设计：因为第二种方案的维护成本太高。'
  const targetReply = '我记得你当时说第二种设计的维护成本太高、后续很难维护。'
  memory.rememberTurn({
    user: targetText,
    assistant: targetReply,
    sessionId: 's-A',
    seq: 1,
    characterId: 'c-A',
  })
  for (let seq = 2; seq <= 8; seq += 1) {
    memory.rememberTurn({
      user: `编号 ${seq}：设计讨论的记录，包含一些一般性的设计说明。`,
      assistant: `已记录第 ${seq} 条设计说明。`,
      sessionId: 's-A',
      seq,
      characterId: 'c-A',
    })
  }
  memory.rememberTurn({
    user: '第二种设计方案在 B 这里是另一个项目的预算问题，不是同一个事件。',
    assistant: 'B 的第二种设计是预算事件。',
    sessionId: 's-B',
    seq: 1,
    characterId: 'c-B',
  })
  const turnA = memory.turns({ sessionId: 's-A' }).find((item) => item.seq === 1)
  assert.ok(turnA)

  check('recallSearch：从索引命中 A 的原文轮次，证据带角色/来源/原文标记', () => {
    const result = memory.recallSearch({ sessionId: 's-A', query: '第二种设计', limit: 10 })
    assert.equal(result.ok, true, JSON.stringify(result))
    const hit = result.evidence.find((item) => item.id === turnA.id)
    assert.ok(hit, '未检索到目标原话')
    assert.equal(hit.kind, 'turn')
    assert.equal(hit.characterId, 'c-A')
    assert.equal(hit.derived, false)
    assert.equal(hit.trust, 'verified-original')
    assert.equal(hit.sourceTurnId, turnA.id)
    assert.equal(hit.originalText.user, targetText)
    assert.equal(hit.originalText.assistant, targetReply)
    assert.ok(result.evidence.every((item) => item.characterId === 'c-A'))
  })

  check('recallOriginal：只返回完整 user/assistant 原文，不以摘要/事实替代', () => {
    const result = memory.recallOriginal('第二种设计', { sessionId: 's-A', limit: 5 })
    assert.equal(result.ok, true)
    const hit = result.turns.find((item) => item.id === turnA.id)
    assert.ok(hit)
    assert.equal(hit.user, targetText)
    assert.equal(hit.assistant, targetReply)
    assert.ok(!result.turns.some((item) => item.summary !== undefined || item.derived === true))
  })

  check('原文定位 recallTurn：同角色成功；切到 B 明确 character-mismatch', () => {
    const own = memory.recallTurn(turnA.id, { sessionId: 's-A' })
    assert.equal(own.ok, true)
    assert.equal(own.turn.originalText.user, targetText)
    const foreign = memory.recallTurn(turnA.id, { sessionId: 's-B' })
    assert.equal(foreign.ok, false)
    assert.equal(foreign.reason, 'character-mismatch')
  })

  check('recallTurnContext：围绕锚点返回同角色同会话相邻原文窗口', () => {
    const result = memory.recallTurnContext(turnA.id, { sessionId: 's-A', before: 1, after: 2 })
    assert.equal(result.ok, true)
    assert.equal(result.turns.length, 3)
    assert.deepEqual(result.turns.map((item) => item.seq), [1, 2, 3])
    assert.ok(result.turns.every((item) => item.characterId === 'c-A'))
    assert.equal(result.turns[0].id, turnA.id)
  })

  check('分页 cursor：limit 2 首次只给部分，继续召回能找到其余结果（无全局截断）', () => {
    const first = memory.recallSearch({ sessionId: 's-A', query: '设计', limit: 2 })
    assert.equal(first.ok, true)
    assert.equal(first.evidence.length, 2)
    assert.equal(first.hasMore, true)
    assert.ok(typeof first.nextCursor === 'string')
    const firstIds = new Set(first.evidence.map((item) => item.id))
    const seen = new Set(firstIds)
    let cursor = first.nextCursor
    let guard = 0
    while (cursor !== null && guard < 10) {
      const page = memory.recallSearch({ sessionId: 's-A', query: '设计', limit: 2, cursor })
      for (const item of page.evidence) seen.add(item.id)
      cursor = page.nextCursor
      guard += 1
    }
    assert.equal(seen.size, first.total, '继续召回未覆盖首次未返回的原文')
    assert.ok(seen.size > 2)
  })

  check('角色隔离：B 的相似主题查询不会返回 A 的原文', () => {
    const result = memory.recallSearch({ sessionId: 's-B', query: '第二种设计', limit: 10 })
    assert.equal(result.ok, true)
    assert.ok(result.evidence.every((item) => item.characterId === 'c-B'))
    assert.ok(!result.evidence.some((item) => item.id === turnA.id))
    const noScope = memory.recallSearch({ query: '第二种设计' })
    assert.equal(noScope.ok, false)
    assert.equal(noScope.reason, 'character-required')
  })

  check('索引可重建：删除 A 的索引后仍可从原文重建/补齐，原文表完全不变', () => {
    const before = memory.handle().db
      .prepare("SELECT id, user_text, assistant_text, character_id FROM memory_turns WHERE character_id = 'c-A' ORDER BY seq")
      .all()
      .map((row) => ({ ...row }))
    const db = memory.handle().db
    db.prepare("DELETE FROM memory_search_terms WHERE character_id = 'c-A'").run()
    const rebuilt = memory.recallRebuildIndex('c-A')
    assert.ok(rebuilt >= 8)
    const stats = memory.recallIndexStats('c-A')
    assert.ok(stats.terms > 0 && stats.indexedTurns === 8)
    const after = db
      .prepare("SELECT id, user_text, assistant_text, character_id FROM memory_turns WHERE character_id = 'c-A' ORDER BY seq")
      .all()
      .map((row) => ({ ...row }))
    assert.deepEqual(after, before, '重建索引改动了原始轮次')
    const again = memory.recallSearch({ sessionId: 's-A', query: '第二种设计', limit: 10 })
    assert.ok(again.evidence.some((item) => item.id === turnA.id))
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
