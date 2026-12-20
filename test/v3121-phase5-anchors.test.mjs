/**
 * v3.12.1 任务书 Phase 5 D3 回归：工作记忆锚点按角色/会话隔离、可清空/重建；
 * 清空工作记忆不丢失长期原文，仍能按任务重建后重新召回。
 *
 *   node test/v3121-phase5-anchors.test.mjs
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

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-brain-v3121-anchors-'))
try {
  const ctx = createCtx()
  memoryPlugin.apply(ctx, { dataDir: path.join(ROOT, 'live'), maxTextChars: 2000 })
  const memory = ctx.get('brainMemory')
  seedCharacters(memory, ['self', 'c-A', 'c-B'])
  assert.ok(memory.setCharacter('s-A', 'c-A') !== null)
  assert.ok(memory.setCharacter('s-B', 'c-B') !== null)
  const targetText = '很久以前讨论过 第二种设计：维护成本太高，所以没有采用。'
  const targetReply = '你当时说第二种设计维护成本太高。'
  memory.rememberTurn({ user: targetText, assistant: targetReply, sessionId: 's-A', seq: 1, characterId: 'c-A' })
  const turn = memory.turns({ sessionId: 's-A' })[0]

  check('锚点按角色/会话写入并隔离；重复写入更新同一锚点', () => {
    assert.equal(memory.recallAnchorSet('task', 'current', '找回旧设计决策', { sessionId: 's-A' }).ok, true)
    assert.equal(memory.recallAnchorSet('topic', '第二种设计', { term: '第二种设计' }, { sessionId: 's-A' }).ok, true)
    assert.equal(
      memory.recallAnchorSet('entity', 'project-1', { id: 'project-1', name: '设计项目' }, { sessionId: 's-A' }).ok,
      true,
    )
    assert.equal(memory.recallAnchorSet('task', 'current', '更新后的任务', { sessionId: 's-A' }).ok, true)
    const anchorsA = memory.recallAnchors({ sessionId: 's-A' })
    const anchorsB = memory.recallAnchors({ sessionId: 's-B' })
    assert.equal(anchorsA.length, 3)
    assert.equal(anchorsA.find((item) => item.kind === 'task').value, '更新后的任务')
    assert.equal(anchorsB.length, 0)
    assert.ok(anchorsA.every((item) => item.characterId === 'c-A'))
  })

  check('锚点写入非法 kind/缺作用域安全拒绝', () => {
    assert.equal(memory.recallAnchorSet('not-a-kind', 'x', 1, { sessionId: 's-A' }).ok, false)
    assert.equal(memory.recallAnchorSet('task', 'x', 1, {}).ok, false)
    assert.equal(memory.recallAnchorClear({}).length ?? memory.recallAnchorClear({}), 0)
  })

  check('清空 A 的锚点不触碰 B 锚点，也不删除任何长期原文', () => {
    memory.recallAnchorSet('task', 'current', 'B 的任务', { sessionId: 's-B' })
    const beforeTurns = memory.handle().db.prepare('SELECT COUNT(*) AS c FROM memory_turns').get().c
    const removed = memory.recallAnchorClear({ sessionId: 's-A' })
    assert.ok(removed >= 3)
    assert.equal(memory.recallAnchors({ sessionId: 's-A' }).length, 0)
    assert.equal(memory.recallAnchors({ sessionId: 's-B' }).length, 1)
    assert.equal(memory.handle().db.prepare('SELECT COUNT(*) AS c FROM memory_turns').get().c, beforeTurns)
    const original = memory.recallOriginal('第二种设计', { sessionId: 's-A' })
    assert.equal(original.ok, true)
    assert.equal(original.turns.find((item) => item.id === turn.id)?.user, targetText)
  })

  check('anchorRebuild：从任务文本重建 topic/task 锚点，清空后仍可重新召回原文', () => {
    const rebuilt = memory.recallAnchorRebuild({
      sessionId: 's-A',
      task: '找回很久以前的 第二种设计 决策理由',
      questions: ['为什么没有采用第二种设计'],
      recalledRefs: [{ kind: 'turn', id: turn.id, sourceTurnId: turn.id }],
    })
    assert.equal(rebuilt.ok, true)
    const anchors = memory.recallAnchors({ sessionId: 's-A' })
    assert.ok(anchors.some((item) => item.kind === 'task'))
    assert.ok(anchors.some((item) => item.kind === 'topic' && item.key === '第二'))
    assert.ok(anchors.some((item) => item.kind === 'topic' && item.key.includes('设计')))
    assert.ok(anchors.some((item) => item.kind === 'recalled_ref' && item.sourceTurnId === turn.id))
    // 清空锚点后，仅凭任务线索重新搜索也能找到同一原文。
    memory.recallAnchorClear({ sessionId: 's-A' })
    const found = memory.recallSearch({ sessionId: 's-A', query: '第二种设计 决策理由', limit: 5 })
    assert.equal(found.ok, true)
    assert.ok(found.evidence.some((item) => item.id === turn.id && item.origin === undefined))
    assert.equal(found.evidence.find((item) => item.id === turn.id).originalText.user, targetText)
  })

  check('锚点不替代长期记忆：重建/清空后 memory_turns、memory_facts、episodes 行数不变', () => {
    const db = memory.handle().db
    const countsBefore = ['memory_turns', 'memory_facts', 'memory_episodes'].map(
      (table) => db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get().c,
    )
    memory.recallAnchorRebuild({ sessionId: 's-A', task: '新的任务' })
    memory.recallAnchorClear({ sessionId: 's-A' })
    const countsAfter = ['memory_turns', 'memory_facts', 'memory_episodes'].map(
      (table) => db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get().c,
    )
    assert.deepEqual(countsAfter, countsBefore)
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
