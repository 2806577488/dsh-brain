/**
 * v3.11.2 任务书 P1 回归：setCharacter 所有权检查 + 多角色无绑定安全拒绝 +
 * 单角色 self fallback + 切换角色不改变历史轮次归属。
 *
 *   node test/v3112-set-character-ownership.test.mjs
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
    effect: (fn) => {
      const dispose = fn()
      return dispose
    },
    on: () => () => {},
    inject: () => {},
  }
}

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-brain-v3112-owner-'))
try {
  // ── 多角色部署 ────────────────────────────────────────────────────────────
  const ctx = createCtx()
  memoryPlugin.apply(ctx, { dataDir: path.join(ROOT, 'multi'), maxTextChars: 500 })
  const memory = ctx.get('brainMemory')
  seedCharacters(memory, ['self', 'c-A', 'c-B', 'c-C'])

  check('首次绑定可登记 ownerId；无绑定多角色安全拒绝', () => {
    assert.equal(memory.characterOf('s-unbound'), null)
    assert.equal(memory.characterForSession('s-unbound'), null)
    const first = memory.setCharacterChecked('s-owner', 'c-A', { ownerId: 'owner-1' })
    assert.equal(first.ok, true)
    assert.equal(first.ownerId, 'owner-1')
    assert.equal(memory.characterOf('s-owner'), 'c-A')
  })

  check('非 owner 或仅凭 sessionId 不能改绑；原绑定保留', () => {
    const wrong = memory.setCharacterChecked('s-owner', 'c-B', { ownerId: 'owner-2' })
    assert.equal(wrong.ok, false)
    assert.equal(wrong.reason, 'owner-mismatch')
    assert.equal(memory.setCharacter('s-owner', 'c-B', { ownerId: 'owner-2' }), null)
    assert.equal(memory.setCharacter('s-owner', 'c-B'), null, '仅凭 sessionId 不应可改绑')
    assert.equal(memory.characterOf('s-owner'), 'c-A')
  })

  check('正确 owner 可改绑；切换不改历史轮次归属', () => {
    memory.rememberTurn({
      user: '切角色前的历史原文',
      assistant: '历史回复',
      sessionId: 's-owner',
      seq: 1,
      characterId: 'c-A',
    })
    const turn = memory.turns({ sessionId: 's-owner' })[0]
    assert.equal(turn.characterId, 'c-A')
    const switched = memory.setCharacterChecked('s-owner', 'c-B', { ownerId: 'owner-1' })
    assert.equal(switched.ok, true)
    assert.equal(switched.characterId, 'c-B')
    assert.equal(memory.characterOf('s-owner'), 'c-B')
    const after = memory.handle().db
      .prepare('SELECT character_id, user_text FROM memory_turns WHERE id = ?')
      .get(turn.id)
    assert.equal(after.character_id, 'c-A', '切角色改变了历史轮次 character_id')
    assert.equal(after.user_text, '切角色前的历史原文')
  })

  check('多角色下空角色/未知角色/空 session 明确失败，不回退 self', () => {
    assert.equal(memory.setCharacterChecked('s-owner', undefined, { ownerId: 'owner-1' }).reason, 'character-required')
    assert.equal(memory.setCharacterChecked('s-owner', '', { ownerId: 'owner-1' }).ok, false)
    assert.equal(memory.setCharacterChecked('s-unknown', 'c-ghost').reason, 'unknown-character')
    assert.equal(memory.setCharacterChecked('', 'c-A').reason, 'invalid-session')
    assert.equal(memory.setCharacter('s-owner', undefined, { ownerId: 'owner-1' }), null)
    assert.equal(memory.characterOf('s-owner'), 'c-B', '失败不得改动已有绑定')
  })

  // ── 单角色部署：明确 self fallback，并记录降级日志 ──────────────────────────
  check('单角色部署：无绑定安全语义明确为 self fallback', () => {
    const singleCtx = createCtx()
    memoryPlugin.apply(singleCtx, { dataDir: path.join(ROOT, 'single'), maxTextChars: 500 })
    const single = singleCtx.get('brainMemory')
    // 只有默认 self，没有其他角色；identityPolicy = self-fallback。
    assert.equal(single.characterOf('s-single'), 'self')
    const bound = single.setCharacter('s-single', undefined)
    assert.ok(bound && bound.characterId === 'self')
    assert.equal(single.characterOf('s-single'), 'self')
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
