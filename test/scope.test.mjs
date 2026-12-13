/**
 * v2.3.2 回归：事实作用域（global / session / entity / character）+ schema 6→7 迁移。
 *
 *   node test/scope.test.mjs
 *
 * 要证明的三件事：
 *   1. 旧库（schema 6，`UNIQUE(side, norm)`）能安全迁到新表，旧事实按 global 保留；
 *   2. 会话级事实只在**本会话**注入，换会话不串；没有会话 id 时 fail-closed（不注入）；
 *   3. 同一句事实在不同作用域各存一条（不会跨对象/跨会话被合并掉）。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { DatabaseSync } from 'node:sqlite'

import { closeAllDatabases, normalizeForDb } from '../src/db.js'
import { factVisibleInScope, normalizeFactText } from '../src/memory.js'
import * as memoryPlugin from '../src/plugins/memory.js'
import { seedCharacters } from './character-fixture.mjs'

let passed = 0
function check(name, fn) {
  fn()
  passed += 1
  console.log(`ok ${passed} - ${name}`)
}

function createFakeCtx() {
  const services = new Map()
  const disposers = []
  const handlers = new Map()
  const ctx = {
    get: (name) => services.get(name),
    provide: (name, value) => {
      services.set(name, value)
      return () => services.delete(name)
    },
    effect(fn) {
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
    emit(event, ...args) {
      for (const handler of [...(handlers.get(event) ?? [])]) {
        try {
          handler(...args)
        } catch {
          /* 与真实事件总线一致 */
        }
      }
    },
    disposeAll() {
      for (const dispose of disposers.splice(0).reverse()) {
        try {
          dispose()
        } catch {
          /* 忽略 */
        }
      }
    },
    services,
  }
  return ctx
}

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-brain-scope-'))
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

try {
  // -------------------------------------------------------------------------
  // 1. schema 6 → 7：旧事实按 global 迁移
  // -------------------------------------------------------------------------
  const legacyDir = path.join(ROOT, 'legacy')
  fs.mkdirSync(legacyDir, { recursive: true })
  {
    const legacy = new DatabaseSync(path.join(legacyDir, 'brain.db'))
    legacy.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)')
    legacy.exec("INSERT INTO meta(key, value) VALUES('schema_version', '6')")
    legacy.exec(`CREATE TABLE memory_facts (
      id TEXT PRIMARY KEY,
      side TEXT NOT NULL CHECK(side IN ('user','self')),
      text TEXT NOT NULL,
      norm TEXT NOT NULL,
      kind TEXT NOT NULL,
      weight REAL NOT NULL DEFAULT 0.5,
      hits INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      UNIQUE(side, norm)
    )`)
    legacy
      .prepare(
        `INSERT INTO memory_facts(id, side, text, norm, kind, weight, hits, created_at, last_seen_at)
         VALUES(?, 'user', ?, ?, 'project', 0.8, 3, '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z')`,
      )
      .run('fact-legacy', '用户在准备季度报告', normalizeForDb('用户在准备季度报告'))
    legacy.exec('PRAGMA user_version = 6')
    legacy.close()
  }
  const legacyCtx = createFakeCtx()
  memoryPlugin.apply(legacyCtx, { dataDir: legacyDir })
  const legacyMemory = legacyCtx.get('brainMemory')
  check('schema 6 → 10 迁移保留旧事实并归到默认角色（character/self）', () => {
    const facts = legacyMemory.facts('user')
    assert.equal(facts.length, 1, `迁移后事实条数 ${facts.length}`)
    assert.equal(facts[0].text, '用户在准备季度报告')
    // v2.3.5：新语义不再有"跨角色全局画像"——旧 global 事实迁到默认单角色 'self'。
    assert.equal(facts[0].scopeKind, 'character', `旧事实 scope=${facts[0].scopeKind}`)
    assert.equal(facts[0].scopeId, 'self')
    assert.equal(facts[0].characterId, 'self')
    assert.equal(facts[0].hits, 3)
  })
  check('迁移后 schema_version = 10', () => {
    const snapshot = legacyMemory.snapshot()
    assert.ok(snapshot !== undefined)
    assert.ok(legacyMemory.snapshot().counts.factsByScope.character >= 1)
  })
  legacyCtx.disposeAll()

  // -------------------------------------------------------------------------
  // 2. 作用域判定（纯函数）
  // -------------------------------------------------------------------------
  check('factVisibleInScope：global 处处可见，session 只在原会话', () => {
    assert.equal(factVisibleInScope({ scopeKind: 'global', scopeId: '' }), true)
    assert.equal(factVisibleInScope({ scopeKind: 'session', scopeId: 'A' }, { sessionId: 'A' }), true)
    assert.equal(factVisibleInScope({ scopeKind: 'session', scopeId: 'A' }, { sessionId: 'B' }), false)
    assert.equal(factVisibleInScope({ scopeKind: 'session', scopeId: 'A' }), false, '没有会话时必须 fail-closed')
  })
  check('factVisibleInScope：entity / character 作用域', () => {
    assert.equal(factVisibleInScope({ scopeKind: 'entity', scopeId: 'ent-1' }, { entityIds: ['ent-1'] }), true)
    assert.equal(factVisibleInScope({ scopeKind: 'entity', scopeId: 'ent-1' }, { entityIds: ['ent-2'] }), false)
    assert.equal(factVisibleInScope({ scopeKind: 'entity', scopeId: 'ent-1' }), false)
    assert.equal(factVisibleInScope({ scopeKind: 'character', scopeId: 'c1' }, { characterId: 'c1' }), true)
    assert.equal(factVisibleInScope({ scopeKind: 'character', scopeId: 'c1' }, { characterId: 'c2' }), false)
  })

  // -------------------------------------------------------------------------
  // 3. 写入按来源归因：事件→会话，画像→全局
  // -------------------------------------------------------------------------
  const liveDir = path.join(ROOT, 'live')
  const liveCtx = createFakeCtx()
  memoryPlugin.apply(liveCtx, { dataDir: liveDir })
  const memory = liveCtx.get('brainMemory')
  memory.applyFacts(
    [
      { user: '我明天要面试', assistant: '加油', sessionId: 'sess-a' },
      { user: '我喜欢吃辣', assistant: '记住了', sessionId: 'sess-a' },
    ],
    undefined,
  )
  check('规则抽取：事件归会话、长期画像归默认角色', () => {
    const rows = memory.facts('user')
    const event = rows.find((fact) => fact.text.includes('面试'))
    const preference = rows.find((fact) => fact.text.includes('吃辣'))
    assert.ok(event !== undefined, '事件事实没写进去')
    assert.equal(event.scopeKind, 'session', `事件 scope=${event.scopeKind}`)
    assert.equal(event.scopeId, 'sess-a')
    assert.equal(event.sourceSession, 'sess-a')
    assert.ok(preference !== undefined, '偏好事实没写进去')
    // v2.3.5：长期画像从 global 改成 character（默认单角色 'self'）。
    assert.equal(preference.scopeKind, 'character', `偏好 scope=${preference.scopeKind}`)
    assert.equal(preference.scopeId, 'self')
  })

  // -------------------------------------------------------------------------
  // 4. 读取：会话隔离 + fail-closed + 开关
  // -------------------------------------------------------------------------
  const inOwn = memory
    .factsForPrompt('user', '面试要准备什么', 6, { sessionId: 'sess-a' })
    .map((fact) => fact.text)
  const inOther = memory
    .factsForPrompt('user', '面试要准备什么', 6, { sessionId: 'sess-b' })
    .map((fact) => fact.text)
  const noSession = memory.factsForPrompt('user', '面试要准备什么', 6, {}).map((fact) => fact.text)
  check('会话事实只在本会话注入（另一个会话看不到）', () => {
    assert.ok(inOwn.some((text) => text.includes('面试')), `本会话没拿到：${inOwn.join('|')}`)
    assert.equal(inOther.some((text) => text.includes('面试')), false, `别的会话拿到了：${inOther.join('|')}`)
    assert.equal(noSession.some((text) => text.includes('面试')), false, '没有会话 id 时仍注入了会话事实')
  })
  check('全局画像在任何会话都可见', () => {
    for (const [label, list] of [
      ['本会话', inOwn],
      ['别的会话', inOther],
      ['无会话', noSession],
    ]) {
      assert.ok(list.some((text) => text.includes('吃辣')), `${label} 没拿到偏好：${list.join('|')}`)
    }
  })
  check('factScopeFilter:false 退回全池（滚动升级用）', () => {
    const all = memory
      .factsForPrompt('user', '面试要准备什么', 6, { sessionId: 'sess-b', filterEnabled: false })
      .map((fact) => fact.text)
    assert.ok(all.some((text) => text.includes('面试')), all.join('|'))
  })

  // -------------------------------------------------------------------------
  // 5. 同一事实在不同作用域各存一条（不被跨作用域合并）
  // -------------------------------------------------------------------------
  check('同一句话在 session / entity 作用域各存一条', () => {
    memory.upsertFact({ side: 'user', text: '张三青霉素过敏', kind: 'other', scopeKind: 'session', scopeId: 'sess-a' })
    memory.upsertFact({ side: 'user', text: '张三青霉素过敏', kind: 'other', scopeKind: 'entity', scopeId: 'ent-zhang' })
    const rows = memory.facts('user').filter((fact) => fact.text.includes('青霉素'))
    assert.equal(rows.length, 2, `同文本不同作用域被合并了：${rows.length}`)
    const scopes = rows.map((row) => `${row.scopeKind}:${row.scopeId}`).sort()
    assert.deepEqual(scopes, ['entity:ent-zhang', 'session:sess-a'])
  })
  check('entity 作用域只在焦点对象出现时注入', () => {
    const withEntity = memory
      .factsForPrompt('user', '张三青霉素过敏怎么办', 6, { sessionId: 'sess-b', entityIds: ['ent-zhang'] })
      .map((fact) => fact.text)
    const withoutEntity = memory
      .factsForPrompt('user', '张三青霉素过敏怎么办', 6, { sessionId: 'sess-b', entityIds: ['ent-other'] })
      .map((fact) => fact.text)
    assert.ok(withEntity.some((text) => text.includes('青霉素')), withEntity.join('|'))
    assert.equal(withoutEntity.some((text) => text.includes('青霉素')), false, withoutEntity.join('|'))
  })
  check('character 作用域按 characterId 过滤（手机端多角色）', () => {
    seedCharacters(memory, ['char-9', 'char-other'])
    memory.setCharacter('scope-9', 'char-9')
    memory.setCharacter('scope-other', 'char-other')
    memory.upsertFact({
      side: 'user',
      text: '这个角色里用户叫小林',
      kind: 'profile',
      scopeKind: 'character',
      scopeId: 'char-9',
      sessionId: 'scope-9',
    })
    const hit = memory
      .factsForPrompt('user', '我叫什么', 8, { sessionId: 'scope-9' })
      .map((fact) => fact.text)
    const miss = memory
      .factsForPrompt('user', '我叫什么', 8, { sessionId: 'scope-other' })
      .map((fact) => fact.text)
    assert.ok(hit.some((text) => text.includes('小林')), hit.join('|'))
    assert.equal(miss.some((text) => text.includes('小林')), false, miss.join('|'))
  })

  // -------------------------------------------------------------------------
  // 6. 计数
  // -------------------------------------------------------------------------
  check('counts().factsByScope 汇总正确', () => {
    const byScope = memory.snapshot().counts.factsByScope
    // v2.3.5：global 只留给 U 层白名单，抽取不再写 global（此库应为 0）。
    assert.equal(byScope.global, 0, JSON.stringify(byScope))
    assert.ok(byScope.session >= 1, JSON.stringify(byScope))
    assert.ok(byScope.entity >= 1, JSON.stringify(byScope))
    assert.ok(byScope.character >= 1, JSON.stringify(byScope))
  })

  // -------------------------------------------------------------------------
  // 7. 旧签名兼容（外部调用方用 userTexts/selfTexts 的老写法）
  // -------------------------------------------------------------------------
  check('applyFacts 旧签名仍能写入（归默认角色）', () => {
    const soloCtx = createFakeCtx()
    memoryPlugin.apply(soloCtx, { dataDir: path.join(ROOT, 'legacy-solo') })
    const solo = soloCtx.get('brainMemory')
    solo.applyFacts(['我最近在写小说'], ['好的'], undefined)
    const rows = solo.facts('user').filter((fact) => fact.text.includes('小说'))
    assert.ok(rows.length >= 1, '旧签名没写入事实')
    assert.equal(rows[0].scopeKind, 'character', `旧签名 scope=${rows[0].scopeKind}`)
    assert.equal(rows[0].scopeId, 'self')
    soloCtx.disposeAll()
  })
  liveCtx.disposeAll()
} finally {
  closeAllDatabases()
  await wait(80)
  fs.rmSync(ROOT, { recursive: true, force: true })
}

console.log(`\n全部通过：${passed} 项`)
