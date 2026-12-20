/**
 * v2.5.0（Phase 1）回归：认知隔离。
 *
 *   node test/phase1.test.mjs
 *
 * 要证明的事：
 *   1. 边界判定：单角色 auto → self+degraded；多角色 auto → denied；缺会话 → denied；
 *   2. 事实淘汰按角色隔离（A 写满不会淘汰 B）；
 *   3. 全局硬上限只拒绝当前角色的新写入，不跨角色淘汰；
 *   4. 两个绑定会话的注入互不可见；多角色下未绑定会话 fail-closed（不读事实/原文/心情/人格）；
 *   5. 情绪 / 人格按 character_id 隔离；
 *   6. schema 13 → 14 迁移：单角色旧情绪/人格归 self，多角色进隔离区且不被继承；
 *   7. `cognitive_spaces` 覆盖 characters + 会话绑定角色。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { DatabaseSync } from 'node:sqlite'

import {
  boundaryResult,
  createAccessContext,
  isDenied,
  resolveIdentityPolicy,
  spaceIdOf,
} from '../src/boundary.js'
import { createCollector } from '../src/collect.js'
import { closeAllDatabases } from '../src/db.js'
import * as memoryPlugin from '../src/plugins/memory.js'
import * as moodPlugin from '../src/plugins/mood.js'
import * as personaPlugin from '../src/plugins/persona.js'
import * as contextPlugin from '../src/plugins/context.js'
import { seedCharacters } from './character-fixture.mjs'

let passed = 0
function check(name, fn) {
  fn()
  passed += 1
  console.log(`ok ${passed} - ${name}`)
}
async function checkAsync(name, fn) {
  await fn()
  passed += 1
  console.log(`ok ${passed} - ${name}`)
}

/** 极简假 Cordis ctx（与其它测试同一形状）。 */
function createFakeCtx() {
  const services = new Map()
  const disposers = []
  const handlers = new Map()
  const sections = []
  const commands = []
  services.set('systemPrompt', {
    section(definition) {
      sections.push(definition)
      return () => sections.splice(sections.indexOf(definition), 1)
    },
  })
  services.set('commands', {
    register(definition) {
      commands.push(definition)
      return () => commands.splice(commands.indexOf(definition), 1)
    },
  })
  services.set('agentDefaultModel', {
    currentSelection: () => ({ provider: 'deepseek-account', model: 'deepseek-flash' }),
  })
  const ctx = {
    get(name) {
      return services.get(name)
    },
    provide(name, value) {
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
    inject(deps, callback) {
      const names = Array.isArray(deps) ? deps : Object.keys(deps)
      if (names.every((name) => ctx.get(name) !== undefined)) {
        const dispose = callback(ctx)
        if (typeof dispose === 'function') disposers.push(dispose)
      }
    },
    services,
    sections,
    commandDefinitions: commands,
    disposeAll() {
      while (disposers.length > 0) {
        const dispose = disposers.pop()
        try {
          if (typeof dispose === 'function') dispose()
        } catch {
          /* 清理失败忽略 */
        }
      }
      handlers.clear()
      services.clear()
      sections.length = 0
      commands.length = 0
    },
  }
  return ctx
}

function boot({ dir, memory = {}, withContext = true }) {
  const ctx = createFakeCtx()
  memoryPlugin.apply(ctx, { dataDir: dir, ...memory })
  moodPlugin.apply(ctx, { dataDir: dir })
  personaPlugin.apply(ctx, { dataDir: dir })
  if (withContext) contextPlugin.apply(ctx, { dataDir: dir })
  return ctx
}

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-brain-phase1-'))

/** 生成一个 v13 旧库（旧情绪/人格没有 character_id）。 */
function makeLegacyV13(dir, { multiRole = false } = {}) {
  fs.mkdirSync(dir, { recursive: true })
  const db = new DatabaseSync(path.join(dir, 'brain.db'))
  db.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)')
  db.exec("INSERT INTO meta(key, value) VALUES('schema_version', '13')")
  db.exec("CREATE TABLE characters (id TEXT PRIMARY KEY, name TEXT NOT NULL DEFAULT '')")
  db.exec("INSERT INTO characters(id, name) VALUES('self', '')")
  db.exec('CREATE TABLE session_character (session_id TEXT PRIMARY KEY, character_id TEXT NOT NULL DEFAULT \'self\', owner_id TEXT, updated_at TEXT NOT NULL)')
  if (multiRole) {
    db.exec(
      "INSERT INTO session_character(session_id, character_id, updated_at) VALUES('s-old', 'c-old', '2026-01-01T00:00:00.000Z')",
    )
  }
  db.exec(`CREATE TABLE mood_state (
    side TEXT PRIMARY KEY CHECK(side IN ('user','self')),
    name TEXT, status TEXT, valence REAL NOT NULL, affection REAL, energy REAL NOT NULL, updated_at TEXT)`)
  db.exec(`CREATE TABLE mood_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT, side TEXT NOT NULL, at TEXT NOT NULL, name TEXT,
    valence REAL NOT NULL, affection REAL, energy REAL NOT NULL, reason TEXT)`)
  db.exec(`CREATE TABLE persona_traits (
    side TEXT NOT NULL, trait TEXT NOT NULL, value REAL NOT NULL, updated_at TEXT, PRIMARY KEY(side, trait))`)
  db.exec(`CREATE TABLE persona_baseline (
    side TEXT NOT NULL, trait TEXT NOT NULL, value REAL NOT NULL, PRIMARY KEY(side, trait))`)
  db.exec(
    "INSERT INTO mood_state(side, name, status, valence, affection, energy, updated_at) VALUES('user', NULL, NULL, 0.8, NULL, 0.7, '2026-01-01T00:00:00.000Z')",
  )
  db.exec(
    "INSERT INTO mood_history(side, at, name, valence, affection, energy, reason) VALUES('user', '2026-01-01T00:00:00.000Z', NULL, 0.8, NULL, 0.7, 'legacy')",
  )
  db.exec("INSERT INTO persona_traits(side, trait, value, updated_at) VALUES('user', 'directness', 0.9, '2026-01-01T00:00:00.000Z')")
  db.exec("INSERT INTO persona_baseline(side, trait, value) VALUES('user', 'directness', 0.5)")
  db.exec('PRAGMA user_version = 13')
  db.close()
}

try {
  // -------------------------------------------------------------------------
  // 1. 边界纯函数
  // -------------------------------------------------------------------------
  check('boundary：建 context / space / 拒绝语义', () => {
    const bound = createAccessContext({ sessionId: 's1', boundCharacterId: 'c-A', policy: 'deny' })
    assert.equal(bound.mode, 'bound')
    assert.equal(boundaryResult(bound).allowed, true)
    assert.equal(boundaryResult(bound).characterId, 'c-A')
    assert.equal(bound.spaceId, 'space:c-A')
    assert.equal(isDenied(bound), false)

    const denied = createAccessContext({ sessionId: 's2', boundCharacterId: null, policy: 'deny' })
    assert.equal(denied.mode, 'denied')
    assert.equal(boundaryResult(denied).allowed, false)
    assert.equal(isDenied(denied), true)

    const missing = createAccessContext({ sessionId: '', boundCharacterId: null, policy: 'self-fallback' })
    assert.equal(missing.mode, 'denied')

    const degraded = createAccessContext({ sessionId: 's3', boundCharacterId: null, policy: 'self-fallback' })
    assert.equal(degraded.mode, 'degraded')
    assert.equal(degraded.characterId, 'self')
    assert.equal(degraded.degraded, true)
    assert.equal(spaceIdOf('x'), 'space:x')
  })

  check('boundary：auto 策略只在单角色时 self-fallback', () => {
    assert.equal(resolveIdentityPolicy({ configured: 'auto', characterCount: 1, foreignBindings: 0 }), 'self-fallback')
    assert.equal(resolveIdentityPolicy({ configured: 'auto', characterCount: 2, foreignBindings: 0 }), 'deny')
    assert.equal(resolveIdentityPolicy({ configured: 'auto', characterCount: 1, foreignBindings: 1 }), 'deny')
    assert.equal(resolveIdentityPolicy({ configured: 'deny', characterCount: 1, foreignBindings: 0 }), 'deny')
  })

  // -------------------------------------------------------------------------
  // 2. 事实淘汰 / 全局上限按角色隔离
  // -------------------------------------------------------------------------
  const evictDir = path.join(ROOT, 'evict')
  const evictCtx = boot({ dir: evictDir, withContext: false, memory: { maxFactsPerSide: 10, maxFactsTotal: 0 } })
  const evictMemory = evictCtx.get('brainMemory')
  seedCharacters(evictMemory, ['c-A', 'c-B'])
  evictMemory.setCharacter('evict-A', 'c-A')
  evictMemory.setCharacter('evict-B', 'c-B')
  check('事实淘汰：A 写满只淘汰 A，B 的事实原样保留', () => {
    evictMemory.upsertFact({ side: 'user', text: 'B 的私有事实', kind: 'other', scopeKind: 'character', scopeId: 'c-B', sessionId: 'evict-B' })
    for (let i = 0; i < 14; i += 1) {
      evictMemory.upsertFact({
        side: 'user',
        text: `A 的事实 ${i}`,
        kind: 'other',
        scopeKind: 'character',
        scopeId: 'c-A',
        sessionId: 'evict-A',
      })
    }
    const a = evictMemory.facts('user', { sessionId: 'evict-A' })
    const b = evictMemory.facts('user', { sessionId: 'evict-B' })
    assert.equal(b.some((fact) => fact.text.includes('B 的私有事实')), true, 'A 写满把 B 淘汰了')
    assert.ok(a.length <= 10, `A 超过上限：${a.length}`)
  })
  evictCtx.disposeAll()
  closeAllDatabases()

  const capDir = path.join(ROOT, 'cap')
  const capCtx = boot({ dir: capDir, withContext: false, memory: { maxFactsPerSide: 100, maxFactsTotal: 5 } })
  const capMemory = capCtx.get('brainMemory')
  seedCharacters(capMemory, ['c-A', 'c-B'])
  capMemory.setCharacter('cap-A', 'c-A')
  capMemory.setCharacter('cap-B', 'c-B')
  check('全局硬上限：只拒绝当前角色写入，不跨角色淘汰', () => {
    for (let i = 0; i < 5; i += 1) {
      capMemory.upsertFact({ side: 'user', text: `A 满 ${i}`, kind: 'other', scopeKind: 'character', scopeId: 'c-A', sessionId: 'cap-A' })
    }
    capMemory.upsertFact({ side: 'user', text: 'B 想写入', kind: 'other', scopeKind: 'character', scopeId: 'c-B', sessionId: 'cap-B' })
    assert.equal(capMemory.facts('user', { sessionId: 'cap-A' }).length, 5)
    assert.equal(capMemory.facts('user', { sessionId: 'cap-B' }).length, 0)
  })
  capCtx.disposeAll()
  closeAllDatabases()

  // -------------------------------------------------------------------------
  // 3. 两个绑定会话：注入互不可见；未绑定会话 fail-closed
  // -------------------------------------------------------------------------
  const ctxDir = path.join(ROOT, 'context')
  const ctxCtx = boot({ dir: ctxDir })
  const memory = ctxCtx.get('brainMemory')
  seedCharacters(memory, ['c-A', 'c-B'])
  const brainContext = ctxCtx.get('brainContext')
  memory.setCharacter('sess-A', 'c-A')
  memory.setCharacter('sess-B', 'c-B')
  memory.applyFacts([{ user: '我最近在做白鲸项目', assistant: '记住了', sessionId: 'sess-A' }], undefined)
  memory.rememberTurn({ user: '白鲸项目进展如何', assistant: '在推进', sessionId: 'sess-A', seq: 1 })
  const aText = brainContext.assemble({ sessionId: 'sess-A', userText: '白鲸项目' }).text
  const bText = brainContext.assemble({ sessionId: 'sess-B', userText: '白鲸项目' }).text
  const uText = brainContext.assemble({ sessionId: 'sess-U', userText: '白鲸项目' }).text
  check('会话 A 的事实只注入 A；B 看不到', () => {
    assert.ok(aText.includes('白鲸'), 'A 没拿到自己的事实')
    assert.equal(bText.includes('白鲸'), false, 'B 拿到了 A 的事实')
  })
  check('多角色下未绑定会话 fail-closed（不注入角色记忆）', () => {
    assert.equal(uText.includes('白鲸'), false)
    assert.equal(memory.boundaryFor('sess-U').mode, 'denied')
  })
  check('原文检索带边界：拒绝时返回空', () => {
    assert.equal(memory.searchTurns('白鲸', { limit: 5, boundary: memory.boundaryFor('sess-U') }).length, 0)
    assert.ok(memory.searchTurns('白鲸', { limit: 5, boundary: memory.boundaryFor('sess-A') }).length >= 1)
  })
  // 用一条此前没注入过的内容验证冷却隔离（避免复用已被注入的 turn）。
  memory.rememberTurn({ user: '虎鲸迁徙路线', assistant: '记下', sessionId: 'sess-A', seq: 2 })
  memory.rememberTurn({ user: '虎鲸迁徙路线', assistant: '记下', sessionId: 'sess-B', seq: 2 })
  check('并发会话：注入冷却状态按会话隔离', () => {
    const a1 = brainContext.assemble({ sessionId: 'sess-A', userText: '虎鲸迁徙路线' }).stats.workingMemory
    const a2 = brainContext.assemble({ sessionId: 'sess-A', userText: '虎鲸迁徙路线' }).stats.workingMemory
    const b1 = brainContext.assemble({ sessionId: 'sess-B', userText: '虎鲸迁徙路线' }).stats.workingMemory
    assert.ok(a1.ids.length >= 1, 'A 第一次没有注入')
    assert.equal(a2.ids.length, 0, `A 第二次没有冷却：${a2.ids.join(',')}`)
    assert.ok(b1.ids.length >= 1, 'B 被 A 的冷却压制了')
  })

  // -------------------------------------------------------------------------
  // 4. 情绪 / 人格按角色隔离
  // -------------------------------------------------------------------------
  const mood = ctxCtx.get('brainMood')
  const persona = ctxCtx.get('brainPersona')
  mood.update({ userText: '我今天特别开心，谢谢你', assistantText: '不客气', characterId: 'c-A' })
  const moodA = mood.current('c-A')
  const moodB = mood.current('c-B')
  check('情绪：c-A 更新不影响 c-B（c-B 仍是基线）', () => {
    assert.ok(Math.abs(moodA.user.valence - 0.55) > 1e-9 || Math.abs(moodA.self.valence - 0.62) > 1e-9)
    assert.equal(moodB.user.valence, 0.55)
    assert.equal(moodB.self.valence, 0.62)
  })
  persona.collect({ userText: '短', assistantText: '好', characterId: 'c-A' })
  const traitsA = persona.traits('user', 'c-A')
  const traitsB = persona.traits('user', 'c-B')
  const rowsA = persona.handle().prepare("SELECT COUNT(*) AS c FROM persona_traits WHERE character_id = 'c-A'").get()?.c
  const rowsB = persona.handle().prepare("SELECT COUNT(*) AS c FROM persona_traits WHERE character_id = 'c-B'").get()?.c
  check('人格：c-A 的倾向写入不落到 c-B', () => {
    assert.ok(Number(rowsA) > 0, 'c-A 没有写入人格')
    assert.equal(Number(rowsB), 0, 'c-B 被写入了 c-A 的人格')
    assert.notDeepEqual(traitsA, traitsB)
  })
  ctxCtx.disposeAll()
  closeAllDatabases()

  // -------------------------------------------------------------------------
  // 5. schema 13 → 14 迁移
  // -------------------------------------------------------------------------
  const legacyDir = path.join(ROOT, 'legacy-single')
  makeLegacyV13(legacyDir)
  const legacyCtx = boot({ dir: legacyDir, withContext: false })
  const legacyMemory = legacyCtx.get('brainMemory')
  const legacyMood = legacyCtx.get('brainMood')
  const legacyPersona = legacyCtx.get('brainPersona')
  check('迁移 13→14：单角色旧情绪/人格归 self（连续）', () => {
    const handle = legacyMemory.handle()
    assert.equal(handle.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()?.value, '14')
    assert.equal(legacyMood.current('self').user.valence, 0.8)
    assert.equal(legacyPersona.traits('user', 'self').directness, 0.9)
    assert.equal(legacyMemory.quarantineCount(), 0, '单角色不该有隔离数据')
    const spaces = handle.prepare('SELECT owner_character_id FROM cognitive_spaces ORDER BY owner_character_id').all()
    assert.ok(spaces.some((row) => row.owner_character_id === 'self'))
  })
  legacyCtx.disposeAll()
  closeAllDatabases()

  const multiDir = path.join(ROOT, 'legacy-multi')
  makeLegacyV13(multiDir, { multiRole: true })
  const multiCtx = boot({ dir: multiDir, withContext: false })
  const multiMemory = multiCtx.get('brainMemory')
  const multiMood = multiCtx.get('brainMood')
  const multiPersona = multiCtx.get('brainPersona')
  check('迁移 13→14：多角色旧情绪/人格进隔离区，不被任何角色继承', () => {
    const handle = multiMemory.handle()
    assert.ok(multiMemory.quarantineCount() >= 3, `隔离区条数 ${multiMemory.quarantineCount()}`)
    assert.equal(multiMood.current('self').user.valence, 0.55, '旧用户情绪被 self 继承了')
    assert.equal(multiPersona.traits('user', 'self').directness, 0.5, '旧人格被 self 继承了')
    const spaces = handle.prepare('SELECT owner_character_id FROM cognitive_spaces ORDER BY owner_character_id').all()
    assert.ok(spaces.some((row) => row.owner_character_id === 'self'))
    assert.ok(spaces.some((row) => row.owner_character_id === 'c-old'), '绑定角色缺空间')
  })
  multiCtx.disposeAll()

  // -------------------------------------------------------------------------
  // 6. 初始化失败：fail-soft + health，且记忆 fail-closed
  // -------------------------------------------------------------------------
  const brokenDir = path.join(ROOT, 'broken')
  fs.mkdirSync(brokenDir, { recursive: true })
  const brokenCtx = boot({ dir: brokenDir, memory: { dbFile: brokenDir } })
  const brokenMemory = brokenCtx.get('brainMemory')
  const brokenText = brokenCtx.get('brainContext').sectionText('sess-X')
  await checkAsync('init 失败：health=unavailable、不注入角色记忆、/brain health 可见', async () => {
    assert.equal(brokenMemory.health().status, 'unavailable')
    assert.equal(brokenText.includes('白鲸'), false)
    const definition = brokenCtx.commandDefinitions.find((item) => item.name === 'brain')
    const output = await definition.handler({ rawInput: 'health', agent: { id: 'sess-X' } })
    assert.equal(output.kind, 'success')
    assert.ok(output.text.includes('unavailable') || output.text.includes('degraded'), output.text)
  })
  brokenCtx.disposeAll()
  closeAllDatabases()

  // -------------------------------------------------------------------------
  // 7. 采集持久化顺序（P1-2）
  // -------------------------------------------------------------------------
  check('采集：落库失败保留 pending、不推进助手水位；成功后清理', () => {
    const ctx = createFakeCtx()
    const store = new Map()
    let lastSeq = 0
    let fail = true
    const collector = createCollector({
      ctx,
      config: {
        collectSubagents: false,
        includeSessions: [],
        excludeSessionIdPattern: '',
        minTextChars: 2,
        maxTextChars: 20000,
        includeSystemEvents: false,
      },
      log: () => {},
      getLastSeq: () => lastSeq,
      setLastSeq: (_sessionId, seq) => {
        lastSeq = seq
      },
      getPending: (sessionId) => store.get(sessionId),
      setPending: (sessionId, pending) => store.set(sessionId, pending),
      clearPending: (sessionId) => store.delete(sessionId),
      onTurn: () => {
        if (fail) throw new Error('db down')
      },
    })
    collector.subscribe()
    const session = { id: 'sess-c', header: { id: 'sess-c' } }
    const userEvent = {
      type: 'user/message',
      seq: 10,
      time: Date.now(),
      data: { role: 'user', content: [{ type: 'text', text: '用户原话不能丢' }], source: { kind: 'user' } },
    }
    const assistantEvent = {
      type: 'assistant/message',
      seq: 11,
      time: Date.now(),
      data: {
        turn: 1,
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: '收到' }],
          source: { kind: 'model' },
        },
      },
    }
    ctx.emit('session/event', session, userEvent)
    ctx.emit('session/event', session, assistantEvent)
    assert.ok(store.get('sess-c') !== undefined, '落库失败后 pending 被删了')
    assert.equal(lastSeq, 10, `助手水位被推进到 ${lastSeq}`)
    // 恢复后重放同一条助手事件：应当配对成功并清掉 pending。
    fail = false
    ctx.emit('session/event', session, assistantEvent)
    assert.equal(store.get('sess-c'), undefined, '成功后 pending 没清')
    assert.equal(lastSeq, 11)
  })

  // -------------------------------------------------------------------------
  // 8. 验收补强：命令面 / 情节 / 未绑定 / 缺绑定写入 / 同会话切角色 / 幂等
  // -------------------------------------------------------------------------
  const strictDir = path.join(ROOT, 'strict')
  const strictCtx = boot({ dir: strictDir })
  const strictMemory = strictCtx.get('brainMemory')
  seedCharacters(strictMemory, ['c-A', 'c-B'])
  const strictContext = strictCtx.get('brainContext')
  strictMemory.setCharacter('sess-A', 'c-A')
  strictMemory.setCharacter('sess-B', 'c-B')
  strictMemory.rememberTurn({ user: '白鲸项目的里程碑是今天', assistant: '记下', sessionId: 'sess-A', seq: 1 })
  strictMemory.rememberEpisode({
    sessionId: 'sess-A',
    summary: '白鲸项目里程碑复盘',
    turnIds: [],
    at: new Date().toISOString(),
  })
  strictMemory.appendSummary('user', 'A 的私有摘要：白鲸项目', { sessionId: 'sess-A' })
  const brain = strictCtx.commandDefinitions.find((item) => item.name === 'brain')
  const runBrain = (rawInput, sessionId) => brain.handler({ rawInput, agent: { id: sessionId } })

  await checkAsync('/brain memory <关键词>：A 能搜到、B 搜不到、未绑定拒绝', async () => {
    const inA = await runBrain('memory 白鲸', 'sess-A')
    const inB = await runBrain('memory 白鲸', 'sess-B')
    const inU = await runBrain('memory 白鲸', 'sess-U')
    assert.ok(inA.text.includes('里程碑'), inA.text)
    assert.equal(inB.text.includes('里程碑'), false, inB.text)
    assert.ok(inU.text.includes('没有可确认的角色') || inU.text.includes('拒绝'), inU.text)
  })

  check('情节检索与摘要按角色隔离', () => {
    const aEpisodes = strictMemory.recallEpisodes('白鲸项目', {
      limit: 5,
      boundary: strictMemory.boundaryFor('sess-A'),
    })
    const bEpisodes = strictMemory.recallEpisodes('白鲸项目', {
      limit: 5,
      boundary: strictMemory.boundaryFor('sess-B'),
    })
    assert.ok(aEpisodes.length >= 1, 'A 没拿到自己的情节')
    assert.equal(bEpisodes.length, 0, 'B 拿到了 A 的情节')
    assert.equal(strictMemory.summaries({ sessionId: 'sess-B' }).user.text, '', 'c-B 继承了 A 的摘要')
    assert.ok(strictMemory.summaries({ sessionId: 'sess-A' }).user.text.includes('白鲸'))
    const aText = strictContext.assemble({ sessionId: 'sess-A', userText: '白鲸项目' }).text
    const bText = strictContext.assemble({ sessionId: 'sess-B', userText: '白鲸项目' }).text
    assert.ok(aText.includes('A 的私有摘要'), aText)
    assert.equal(bText.includes('A 的私有摘要'), false, bText)
  })

  check('未绑定会话：原文检索被拒绝，不返回全库', () => {
    const denied = strictMemory.searchTurns('白鲸', {
      limit: 5,
      boundary: strictMemory.boundaryFor('sess-U'),
    })
    assert.equal(denied.length, 0)
  })

  await checkAsync('多角色缺绑定写入：进隔离区，不被 DEFAULT self 接管', async () => {
    const before = strictMemory.counts().turns
    const quarantineBefore = strictMemory.quarantineCount()
    const result = strictMemory.rememberTurn({
      user: '未绑定会话的私密内容',
      assistant: '不该落库',
      sessionId: 'sess-U',
      seq: 9,
    })
    assert.equal(result.inserted, 0)
    assert.equal(result.quarantined, true)
    assert.equal(strictMemory.counts().turns, before, '未绑定写入落进了某角色')
    assert.ok(strictMemory.quarantineCount() > quarantineBefore)
  })

  await checkAsync('同一会话切角色：不继承旧角色的上下文与冷却', async () => {
    // sess-A 当前是 c-A，先注入一次让旧角色进入冷却。
    strictContext.assemble({ sessionId: 'sess-A', userText: '白鲸项目' })
    strictMemory.setCharacter('sess-A', 'c-B')
    // 切角色后用同一会话 id 写入 c-B 的轮次：用 sess-A 自身。
    strictMemory.rememberTurn({ user: '虎鲸计划启动', assistant: '好', sessionId: 'sess-A', seq: 2 })
    const afterSwitch = strictContext.assemble({ sessionId: 'sess-A', userText: '虎鲸计划' })
    assert.equal(afterSwitch.stats.character, 'c-B')
    assert.equal(afterSwitch.text.includes('白鲸'), false, '切角色后仍看到旧角色内容')
    assert.ok(afterSwitch.text.includes('虎鲸'), afterSwitch.text)
  })

  check('同 (session,seq) 重放幂等：稳定 id、只写一条', () => {
    const replayDir = path.join(ROOT, 'replay')
    const replayCtx = boot({ dir: replayDir, withContext: false })
    const replayMemory = replayCtx.get('brainMemory')
    seedCharacters(replayMemory, ['c-R'])
    replayMemory.setCharacter('sess-R', 'c-R')
    const first = replayMemory.rememberTurn({ user: '重放内容', assistant: '好', sessionId: 'sess-R', seq: 7 })
    const second = replayMemory.rememberTurn({ user: '重放内容', assistant: '好', sessionId: 'sess-R', seq: 7 })
    assert.equal(first.inserted, 1)
    assert.equal(second.inserted, 0)
    assert.equal(replayMemory.turns({ sessionId: 'sess-R' }).filter((turn) => turn.sessionId === 'sess-R').length, 1)
    replayCtx.disposeAll()
  })

  // -------------------------------------------------------------------------
  // 9. P1 修复验收（v2.5.1）
  // -------------------------------------------------------------------------
  const acceptDir = path.join(ROOT, 'acceptance')
  const acceptCtx = boot({ dir: acceptDir })
  const acceptMemory = acceptCtx.get('brainMemory')
  seedCharacters(acceptMemory, ['c-P', 'c-Q', 'c-M'])
  const acceptContext = acceptCtx.get('brainContext')
  const acceptBrain = acceptCtx.commandDefinitions.find((item) => item.name === 'brain')
  acceptMemory.setCharacter('sess-p', 'c-P')
  acceptMemory.setCharacter('sess-q', 'c-Q')

  check('P1-1：A/B 写相同作用域同一事实，各自保留独立记录', () => {
    acceptMemory.upsertFact({
      side: 'user',
      text: '同一句事实',
      kind: 'other',
      scopeKind: 'session',
      scopeId: 'sess-shared',
      sessionId: 'sess-p',
    })
    acceptMemory.upsertFact({
      side: 'user',
      text: '同一句事实',
      kind: 'other',
      scopeKind: 'session',
      scopeId: 'sess-shared',
      sessionId: 'sess-q',
    })
    assert.equal(acceptMemory.facts('user', { sessionId: 'sess-p' }).length, 1)
    assert.equal(acceptMemory.facts('user', { sessionId: 'sess-q' }).length, 1)
    const count = acceptMemory
      .handle()
      .prepare('SELECT COUNT(*) AS c FROM memory_facts WHERE norm = ?')
      .get('同一句事实')?.c
    assert.equal(Number(count), 2, '唯一键仍然跨角色吞事实')
  })

  await checkAsync('P1-2：搜索/召回缺 sessionId（undefined/null/空串）一律拒绝', async () => {
    const originalSearch = acceptMemory.searchTurns
    const originalRecall = acceptMemory.recallOriginals
    let calls = 0
    acceptMemory.searchTurns = (...args) => {
      calls += 1
      return originalSearch.apply(acceptMemory, args)
    }
    acceptMemory.recallOriginals = (...args) => {
      calls += 1
      return originalRecall.apply(acceptMemory, args)
    }
    try {
      for (const id of [undefined, null, '']) {
        const search = await acceptBrain.handler({ rawInput: 'memory 同一句事实', agent: { id } })
        assert.ok(search.text.includes('拒绝'), `memory ${String(id)}: ${search.text}`)
        const recall = await acceptBrain.handler({ rawInput: 'recall 同一句事实', agent: { id } })
        assert.ok(recall.text.includes('拒绝'), `recall ${String(id)}: ${recall.text}`)
      }
      assert.equal(calls, 0, `缺 sessionId 仍执行了 ${calls} 次查询`)
    } finally {
      acceptMemory.searchTurns = originalSearch
      acceptMemory.recallOriginals = originalRecall
    }
  })

  check('P1-3：反馈按会话+角色隔离，A 的确认不影响 B', () => {
    const factA = acceptMemory.upsertFact({ side: 'user', text: 'A 私有事实', kind: 'other', sessionId: 'sess-p' }).fact
    const factB = acceptMemory.upsertFact({ side: 'user', text: 'B 私有事实', kind: 'other', sessionId: 'sess-q' }).fact
    acceptMemory.markFactsInjected([factA.id, factB.id], { sessionId: 'sess-p', characterId: 'c-P' })
    acceptMemory.markFactsInjected([factB.id], { sessionId: 'sess-q', characterId: 'c-Q' })
    acceptMemory.observeFactFeedback('对', { sessionId: 'sess-p', characterId: 'c-P' })
    assert.equal(acceptMemory.confidenceOf(factA.id, { sessionId: 'sess-p' }).nPlus, 1)
    assert.equal(acceptMemory.confidenceOf(factB.id, { sessionId: 'sess-q' }).nPlus, 0, 'A 的确认改到了 B 的事实')
    // 即使把 B 的事实 id 塞进 A 的待反馈列表，确认时也必须按 character_id 拒绝。
    acceptMemory.markFactsInjected([factB.id], { sessionId: 'sess-p', characterId: 'c-P' })
    acceptMemory.observeFactFeedback('对', { sessionId: 'sess-p', characterId: 'c-P' })
    assert.equal(acceptMemory.confidenceOf(factB.id, { sessionId: 'sess-q' }).nPlus, 0, '跨角色确认没有被拒绝')
  })

  check('P1/P2-4：同一会话切角色不继承临时用户文本', () => {
    const session = { id: 'sess-p', header: { id: 'sess-p' } }
    acceptCtx.emit('session/event', session, {
      type: 'user/message',
      seq: 1,
      time: Date.now(),
      data: {
        role: 'user',
        content: [{ type: 'text', text: 'A 的临时话题' }],
        source: { kind: 'user' },
      },
    })
    const before = acceptContext.assemble({ sessionId: 'sess-p' })
    assert.ok(before.stats.workingMemory.queryChars > 0, 'A 的临时文本没有被记录')
    acceptMemory.setCharacter('sess-p', 'c-Q')
    const after = acceptContext.assemble({ sessionId: 'sess-p' })
    assert.equal(after.stats.workingMemory.queryChars, 0, '切角色后仍继承了旧角色的临时文本')
  })

  check('关系成长权重按角色轮数统计，而不是全库轮次', () => {
    const relDir = path.join(ROOT, 'relation')
    const relCtx = boot({ dir: relDir, withContext: false })
    const relMemory = relCtx.get('brainMemory')
    seedCharacters(relMemory, ['c-R1', 'c-R2'])
    relMemory.setCharacter('sess-r1', 'c-R1')
    relMemory.setCharacter('sess-r2', 'c-R2')
    for (let i = 1; i <= 2; i += 1) {
      relMemory.rememberTurn({ user: `R1 第 ${i} 轮`, assistant: '好', sessionId: 'sess-r1', seq: i })
    }
    for (let i = 1; i <= 10; i += 1) {
      relMemory.rememberTurn({ user: `R2 第 ${i} 轮`, assistant: '好', sessionId: 'sess-r2', seq: i })
    }
    const relationOf = (sessionId) =>
      relMemory.facts('self', { sessionId }).find((fact) => fact.kind === 'relation')
    const r1 = relationOf('sess-r1')
    const r2 = relationOf('sess-r2')
    assert.ok(r1 !== undefined && r2 !== undefined)
    assert.ok(r1.weight < 0.35, `R1 关系权重被全库轮次推高了：${r1.weight}`)
    assert.ok(r2.weight > r1.weight, `R2 关系权重没有随自己的轮数增长：${r2.weight} vs ${r1.weight}`)
    relCtx.disposeAll()
  })

  await checkAsync('/brain mood|persona 读取当前会话绑定角色', async () => {
    acceptMemory.setCharacter('sess-m', 'c-M')
    const mood = acceptCtx.get('brainMood')
    const persona = acceptCtx.get('brainPersona')
    mood.update({ userText: '我今天特别开心，谢谢你', assistantText: '不客气', characterId: 'c-M' })
    persona.collect({ userText: '短', assistantText: '好', characterId: 'c-M' })
    const moodText = (await acceptBrain.handler({ rawInput: 'mood', agent: { id: 'sess-m' } })).text
    const personaText = (await acceptBrain.handler({ rawInput: 'persona', agent: { id: 'sess-m' } })).text
    assert.ok(moodText.includes('角色：c-M'), moodText)
    assert.ok(personaText.includes('角色：c-M'), personaText)
    assert.ok(personaText.includes(persona.render('c-M').text), '人格文本不是 c-M 的')
    const deniedMood = await acceptBrain.handler({ rawInput: 'mood', agent: { id: 'sess-none' } })
    const deniedPersona = await acceptBrain.handler({ rawInput: 'persona', agent: { id: 'sess-none' } })
    assert.ok(deniedMood.text.includes('拒绝'), deniedMood.text)
    assert.ok(deniedPersona.text.includes('拒绝'), deniedPersona.text)
  })

  console.log(`\n全部通过：${passed} 项`)
} finally {
  closeAllDatabases()
  fs.rmSync(ROOT, { recursive: true, force: true })
}
