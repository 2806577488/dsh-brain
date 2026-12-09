/**
 * v2.3.5 回归：心智回路 P0.5（角色隔离 + U 层 + narrative 标记，schema 10）。
 *
 *   node test/isolation.test.mjs
 *
 * 要证明的事：
 *   1. schema 10：四张表补 `character_id`（turns/facts/episodes/entities）+ narrative，两张新表
 *      （`session_character` / `user_profile`），旧库幂等迁移；
 *   2. 默认会话角色 = `self`、叙事态 = `work`：单角色行为与 v2.3.4 一致；
 *   3. 角色隔离：A 会话写的轮次/事实/情节/实体，B 角色读不到；A 自己读得到；
 *   4. 切换角色 = 换一个人：同一会话切到新角色后，旧角色数据不可见；
 *   5. 实体（含匿名病例）按角色隔离；焦点不会被别的角色继承；
 *   6. U 层：白名单字段、安全字段强制 pinned/shareable、非共享字段不注入、非法字段被拒；
 *   7. narrative：simulation 写入的轮次/事实在 work 读不到，`includeNarrative:true` 能读到；
 *   8. 迁移：旧 schema 9 的 global 事实 → character/self；`profile.user_name` → U 层 name；
 *   9. 命令：`/brain character|narrative|user` 的形状。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { DatabaseSync } from 'node:sqlite'

import { buildContextText, renderCharacterLine, renderUserProfileSection } from '../src/context.js'
import { closeAllDatabases } from '../src/db.js'
import * as memoryPlugin from '../src/plugins/memory.js'
import * as contextPlugin from '../src/plugins/context.js'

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

/** 极简假 Cordis ctx。 */
function createFakeCtx() {
  const services = new Map()
  const disposers = []
  const handlers = new Map()
  const sections = []
  const commands = []
  services.set('systemPrompt', {
    section(definition) {
      sections.push(definition)
      return () => {
        const index = sections.indexOf(definition)
        if (index >= 0) sections.splice(index, 1)
      }
    },
  })
  services.set('commands', {
    register(definition) {
      commands.push(definition)
      return () => {
        const index = commands.indexOf(definition)
        if (index >= 0) commands.splice(index, 1)
      }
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

function boot({ dir, memory = {}, context = {}, disableContext = false }) {
  const ctx = createFakeCtx()
  memoryPlugin.apply(ctx, { dataDir: dir, ...memory })
  if (!disableContext) contextPlugin.apply(ctx, { dataDir: dir, ...context })
  return ctx
}

function commandHandler(ctx) {
  const definition = ctx.commandDefinitions.find((item) => item.name === 'brain')
  return (rawInput, sessionId) => definition.handler({ rawInput, agent: { id: sessionId } })
}

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-brain-isolation-'))
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

try {
  // -------------------------------------------------------------------------
  // 1. schema 10：四列 + 两张新表
  // -------------------------------------------------------------------------
  const liveCtx = boot({ dir: path.join(ROOT, 'live') })
  const memory = liveCtx.get('brainMemory')
  const handle = memory.handle()
  check('schema 10+：版本号 + 四张表补列 + 两张新表 + 索引', () => {
    assert.equal(handle.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()?.value, '11')
    assert.equal(handle.prepare('PRAGMA user_version').get()?.user_version, 11)
    for (const [table, columns] of [
      ['memory_turns', ['character_id', 'narrative']],
      ['memory_facts', ['character_id', 'narrative']],
      ['memory_episodes', ['character_id', 'narrative']],
      ['entities', ['character_id']],
    ]) {
      const names = handle.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name)
      for (const column of columns) assert.ok(names.includes(column), `${table} 缺列 ${column}`)
    }
    const tables = handle.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name)
    assert.ok(tables.includes('session_character'))
    assert.ok(tables.includes('user_profile'))
    const indexes = handle.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all().map((row) => row.name)
    for (const index of [
      'idx_memory_turns_character',
      'idx_memory_facts_character',
      'idx_memory_episodes_character',
      'idx_entities_character',
    ]) {
      assert.ok(indexes.includes(index), `缺索引 ${index}`)
    }
  })

  // -------------------------------------------------------------------------
  // 2. 默认角色 = self、叙事态 = work
  // -------------------------------------------------------------------------
  check('默认会话角色 self / 叙事态 work', () => {
    assert.equal(memory.characterOf('sess-unknown'), 'self')
    assert.equal(memory.narrativeOf('sess-unknown'), 'work')
  })

  // -------------------------------------------------------------------------
  // 3. 角色隔离：A 写的事实/轮次/情节，B 读不到
  // -------------------------------------------------------------------------
  memory.setCharacter('sess-A', 'c-A')
  memory.setCharacter('sess-B', 'c-B')
  memory.applyFacts(
    [
      { user: '我叫小林', assistant: '你好', sessionId: 'sess-A' },
      { user: '我明天要面试', assistant: '加油', sessionId: 'sess-A' },
    ],
    undefined,
  )
  memory.rememberTurn({ user: '我最近在写小说', assistant: '好', sessionId: 'sess-A', seq: 1 })
  memory.rememberEpisode({ sessionId: 'sess-A', summary: '聊到写小说和面试', turnIds: [] })
  check('事实按角色隔离：A 写、B 读不到', () => {
    const inA = memory.factsForPrompt('user', '我叫什么', 10, { sessionId: 'sess-A' }).map((fact) => fact.text)
    const inB = memory.factsForPrompt('user', '我叫什么', 10, { sessionId: 'sess-B' }).map((fact) => fact.text)
    assert.ok(inA.some((text) => text.includes('小林')), inA.join('|'))
    assert.equal(inB.some((text) => text.includes('小林')), false, `B 读到了 A 的事实：${inB.join('|')}`)
    const rows = memory.facts('user', { characterId: 'c-A' })
    assert.ok(rows.every((fact) => fact.characterId === 'c-A'))
  })
  check('轮次按角色隔离：A 写、B 读不到', () => {
    const inA = memory.recallOriginals('写小说', { limit: 5, characterId: 'c-A' }).map((turn) => turn.user)
    const inB = memory.recallOriginals('写小说', { limit: 5, characterId: 'c-B' })
    assert.ok(inA.some((text) => text.includes('写小说')), inA.join('|'))
    assert.equal(inB.length, 0, `B 读到了 A 的轮次：${inB.map((turn) => turn.user).join('|')}`)
  })
  check('情节按角色隔离', () => {
    const inA = memory.recallEpisodes('写小说', { limit: 5, characterId: 'c-A' })
    const inB = memory.recallEpisodes('写小说', { limit: 5, characterId: 'c-B' })
    assert.equal(inA.length, 1)
    assert.equal(inB.length, 0)
    assert.equal(inA[0].characterId, 'c-A')
  })

  // -------------------------------------------------------------------------
  // 4. 切换角色 = 换一个人（旧角色数据不可见）
  // -------------------------------------------------------------------------
  memory.setCharacter('sess-A', 'c-A2')
  check('切换角色后同一会话读新角色（旧角色数据不可见）', () => {
    const inNew = memory.factsForPrompt('user', '我叫什么', 10, { sessionId: 'sess-A' }).map((fact) => fact.text)
    assert.equal(inNew.some((text) => text.includes('小林')), false, `切到新角色还能读到旧角色事实：${inNew.join('|')}`)
    assert.equal(memory.characterOf('sess-A'), 'c-A2')
    memory.setCharacter('sess-A', 'c-A')
    const back = memory.factsForPrompt('user', '我叫什么', 10, { sessionId: 'sess-A' }).map((fact) => fact.text)
    assert.ok(back.some((text) => text.includes('小林')), '切回旧角色应能再读到自己的记忆')
  })

  // -------------------------------------------------------------------------
  // 5. 实体（含匿名病例）按角色隔离；焦点不跨角色
  // -------------------------------------------------------------------------
  memory.entityIngest([
    { id: 'turn-A1', at: new Date().toISOString(), user: '患者张三今天咳嗽', assistant: '好', sessionId: 'sess-A' },
  ])
  memory.entityIngest([
    { id: 'turn-A2', at: new Date().toISOString(), user: '这个病人头晕三天', assistant: '好', sessionId: 'sess-A' },
  ])
  check('实体按角色隔离：A 的「张三」在 B 不可见', () => {
    const inA = memory.entityList(20, { sessionId: 'sess-A' }).map((entity) => entity.name)
    const inB = memory.entityList(20, { sessionId: 'sess-B' }).map((entity) => entity.name)
    assert.ok(inA.includes('张三'), inA.join('|'))
    assert.equal(inB.includes('张三'), false, `B 看到了 A 的对象：${inB.join('|')}`)
    assert.equal(memory.entityProfile('张三', { sessionId: 'sess-B' }), null)
  })
  check('匿名病例按角色隔离，焦点不被别的角色继承', () => {
    const caseA = memory.entityResolveForTurn({ sessionId: 'sess-A', text: '他今天怎么样？' })
    assert.ok(caseA.profiles.length >= 1, 'A 应该能接回自己的病例')
    const caseB = memory.entityResolveForTurn({ sessionId: 'sess-B', text: '他今天怎么样？' })
    assert.equal(caseB.profiles.length, 0, 'B 不该继承 A 的病例/焦点')
    assert.equal(caseB.viaFocus, false)
  })

  // -------------------------------------------------------------------------
  // 6. U 层：白名单 / 安全字段 / 非法字段
  // -------------------------------------------------------------------------
  check('U 层写入：白名单 + 非法字段拒绝', () => {
    const named = memory.upsertUserProfile({ field: 'name', value: '小林' })
    assert.equal(named.ok, true)
    assert.equal(named.profile.shareable, 1, 'name 默认共享')
    assert.equal(named.profile.source, 'user_declared')
    assert.equal(named.profile.confirmed, 1)
    const allergy = memory.upsertUserProfile({ field: 'allergy', value: '青霉素' })
    assert.equal(allergy.ok, true)
    assert.equal(allergy.profile.safety, 1, '过敏是安全字段')
    assert.equal(allergy.profile.pinned, 1, '安全字段必须 pinned')
    assert.equal(allergy.profile.shareable, 1, '安全字段强制共享')
    const privateLang = memory.upsertUserProfile({ field: 'language', value: '中文', shareable: 0 })
    assert.equal(privateLang.profile.shareable, 0)
    const bad = memory.upsertUserProfile({ field: 'password', value: 'x' })
    assert.equal(bad.ok, false)
    assert.equal(bad.reason, 'unknown-field')
  })
  check('U 层注入：shareable/pinned 字段才注入；非共享不注入', () => {
    const rowsForPrompt = memory.userProfileForPrompt()
    const fields = rowsForPrompt.map((row) => row.field)
    assert.ok(fields.includes('name'), fields.join('|'))
    assert.ok(fields.includes('allergy'), fields.join('|'))
    assert.equal(fields.includes('language'), false, 'shareable=0 的语言字段不该注入')
    const section = renderUserProfileSection(rowsForPrompt)
    assert.ok(section.includes('过敏：青霉素'), section)
    assert.ok(section.includes('称呼：小林'), section)
    assert.equal(section.includes('语言：'), false)
  })
  check('U 层是所有角色共享的（设备级）', () => {
    const textA = liveCtx.get('brainContext').sectionText('sess-A')
    const textB = liveCtx.get('brainContext').sectionText('sess-B')
    assert.ok(textA.includes('过敏：青霉素'), `A 注入缺安全字段：${textA}`)
    assert.ok(textB.includes('过敏：青霉素'), `B 注入缺安全字段：${textB}`)
    assert.ok(textA.includes('当前角色：c-A'), `A 缺当前角色行：${textA}`)
    assert.ok(textB.includes('当前角色：c-B'), `B 缺当前角色行：${textB}`)
  })
  check('U 层安全字段不被预算挤掉（预留预算）', () => {
    const text = buildContextText({
      config: { maxChars: 200, factLimit: 6 },
      memory: {
        factsForPrompt: () => [
          { id: 'f-long', text: '用户最近在做很多很多事情'.repeat(20), kind: 'project', weight: 0.9, conf: 0.9, sourceKind: 'user_said' },
        ],
        summaries: () => ({ user: { text: '', chars: 0 }, self: { text: '', chars: 0 } }),
        profile: () => ({ userName: null }),
      },
      userText: '',
      characterId: 'c-A',
      narrativeLevel: 'work',
      userProfile: memory.userProfileForPrompt(),
    }).text
    assert.ok(text.includes('过敏：青霉素'), text)
    assert.ok(text.length >= 0)
  })

  // -------------------------------------------------------------------------
  // 7. narrative：simulation 写入在工作态读不到，includeNarrative 能读到
  // -------------------------------------------------------------------------
  memory.setCharacter('sess-N', 'c-N')
  memory.setNarrative('sess-N', 'simulation')
  const simTurn = memory.rememberTurn({ user: '（演）我是江湖郎中，专治咳嗽', assistant: '演得好', sessionId: 'sess-N', seq: 1 })
  memory.applyFacts([{ user: '我喜欢演江湖郎中的角色', assistant: '好', sessionId: 'sess-N' }], undefined)
  check('narrative：simulation 写入的轮次在 work 读不到，includeNarrative 能读到', () => {
    assert.equal(simTurn.inserted, 1)
    const row = handle.prepare('SELECT narrative, character_id FROM memory_turns WHERE id = ?').get(simTurn.entry.id)
    assert.equal(row.narrative, 1)
    assert.equal(row.character_id, 'c-N')
    const work = memory.recallOriginals('江湖郎中', { limit: 5, characterId: 'c-N', narrativeLevel: 'work' })
    assert.equal(work.length, 0, `工作态读到了叙事轮次：${work.map((turn) => turn.user).join('|')}`)
    const withNarrative = memory.recallOriginals('江湖郎中', {
      limit: 5,
      characterId: 'c-N',
      includeNarrative: true,
    })
    assert.ok(withNarrative.length >= 1)
    assert.equal(withNarrative[0].narrative, 1)
  })
  check('narrative：simulation 写入的事实默认不注入', () => {
    const work = memory.factsForPrompt('user', '郎中', 10, { sessionId: 'sess-N' }).map((fact) => fact.text)
    assert.equal(work.some((text) => text.includes('江湖郎中')), false, work.join('|'))
    const sim = memory.factsForPrompt('user', '郎中', 10, { sessionId: 'sess-N' }).length
    assert.equal(sim, 0)
  })
  memory.setNarrative('sess-N', 'work')
  check('narrative 切回 work 后写入的轮次恢复可读', () => {
    memory.rememberTurn({ user: '回到工作：写小说', assistant: '好', sessionId: 'sess-N', seq: 2 })
    const rows = memory.recallOriginals('写小说', { limit: 5, characterId: 'c-N', narrativeLevel: 'work' })
    assert.ok(rows.some((turn) => String(turn.user).includes('写小说')))
  })

  // -------------------------------------------------------------------------
  // 8. 迁移：schema 9 → 10（global 事实 → character/self；用户名 → U 层）
  // -------------------------------------------------------------------------
  const legacyDir = path.join(ROOT, 'legacy')
  fs.mkdirSync(legacyDir, { recursive: true })
  {
    const legacy = new DatabaseSync(path.join(legacyDir, 'brain.db'))
    legacy.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)')
    legacy.exec("INSERT INTO meta(key, value) VALUES('schema_version', '9')")
    legacy.exec("INSERT INTO meta(key, value) VALUES('profile.user_name', '老林')")
    legacy.exec(`CREATE TABLE memory_facts (
      id TEXT PRIMARY KEY, side TEXT NOT NULL CHECK(side IN ('user','self')), text TEXT NOT NULL,
      norm TEXT NOT NULL, kind TEXT NOT NULL, weight REAL NOT NULL DEFAULT 0.5,
      hits INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, last_seen_at TEXT NOT NULL,
      scope_kind TEXT NOT NULL DEFAULT 'global', scope_id TEXT NOT NULL DEFAULT '', source_session TEXT,
      source_kind TEXT NOT NULL DEFAULT 'consolidated', n_plus INTEGER NOT NULL DEFAULT 0, n_minus INTEGER NOT NULL DEFAULT 0,
      UNIQUE(side, scope_kind, scope_id, norm))`)
    legacy
      .prepare(
        `INSERT INTO memory_facts(id, side, text, norm, kind, weight, hits, created_at, last_seen_at, scope_kind, scope_id)
         VALUES('fact-g', 'user', '用户喜欢喝茶', '用户喜欢喝茶', 'preference', 0.7, 1,
                '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z', 'global', '')`,
      )
      .run()
    legacy.exec('PRAGMA user_version = 9')
    legacy.close()
  }
  const legacyCtx = boot({ dir: legacyDir, disableContext: true })
  const legacyMemory = legacyCtx.get('brainMemory')
  check('迁移 9→10：global 事实归默认角色，用户名进 U 层', () => {
    const fact = legacyMemory.facts('user')[0]
    assert.equal(fact.scopeKind, 'character')
    assert.equal(fact.scopeId, 'self')
    assert.equal(fact.characterId, 'self')
    const profile = legacyMemory.listUserProfile()
    const name = profile.find((row) => row.field === 'name')
    assert.ok(name !== undefined, '用户名没迁进 U 层')
    assert.equal(name.value, '老林')
    assert.equal(name.shareable, 1)
    assert.equal(name.source, 'inferred')
    assert.equal(
      legacyMemory.handle().prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()?.value,
      '11',
    )
  })
  legacyCtx.disposeAll()

  // -------------------------------------------------------------------------
  // 9. 命令：/brain character / narrative / user
  // -------------------------------------------------------------------------
  const run = commandHandler(liveCtx)
  await checkAsync('/brain character：显示当前角色与叙事态', async () => {
    const value = await run('character', 'sess-A')
    assert.equal(value.kind, 'success')
    assert.ok(value.text.includes('当前角色：c-A'), value.text)
    assert.ok(value.text.includes('叙事态'), value.text)
  })
  await checkAsync('/brain character set <id>：显式切换', async () => {
    const result = await run('character set c-C', 'sess-A')
    assert.equal(result.kind, 'success')
    assert.equal(memory.characterOf('sess-A'), 'c-C')
    memory.setCharacter('sess-A', 'c-A')
  })
  await checkAsync('/brain narrative on/off：显式切叙事态', async () => {
    const on = await run('narrative on', 'sess-A')
    assert.equal(on.kind, 'success')
    assert.equal(memory.narrativeOf('sess-A'), 'simulation')
    assert.ok(on.text.includes('叙事态：是'), on.text)
    const off = await run('narrative off', 'sess-A')
    assert.equal(off.kind, 'success')
    assert.equal(memory.narrativeOf('sess-A'), 'work')
    const bad = await run('narrative maybe', 'sess-A')
    assert.equal(bad.kind, 'error')
  })
  await checkAsync('/brain user：列表 + set + 非法字段报错', async () => {
    const listed = await run('user', 'sess-A')
    assert.equal(listed.kind, 'success')
    assert.ok(listed.text.includes('过敏：青霉素'), listed.text)
    const set = await run('user set language 中文', 'sess-A')
    assert.equal(set.kind, 'success')
    const bad = await run('user set password x', 'sess-A')
    assert.equal(bad.kind, 'error')
    assert.ok(bad.text.includes('不认识的字段'), bad.text)
  })

  // -------------------------------------------------------------------------
  // 10. 默认单角色行为不变（无角色信息时的事实读取兜底）
  // -------------------------------------------------------------------------
  const plainDir = path.join(ROOT, 'plain')
  const plainCtx = boot({ dir: plainDir, disableContext: true })
  const plainMemory = plainCtx.get('brainMemory')
  plainMemory.upsertFact({ side: 'user', text: '用户叫小周', kind: 'profile' })
  check('单角色默认行为不变：无 scope 也能读到、默认 self', () => {
    assert.equal(plainMemory.characterOf('any-session'), 'self')
    const viaScope = plainMemory.factsForPrompt('user', '小周', 6, { sessionId: 'any-session' }).map((fact) => fact.text)
    assert.ok(viaScope.some((text) => text.includes('小周')), viaScope.join('|'))
    const all = plainMemory.facts('user')
    assert.ok(all.every((fact) => fact.characterId === 'self'))
    assert.equal(renderCharacterLine('', 'work'), '')
  })
  plainCtx.disposeAll()

  liveCtx.disposeAll()
} finally {
  closeAllDatabases()
  await wait(80)
  fs.rmSync(ROOT, { recursive: true, force: true })
}

console.log(`\n全部通过：${passed} 项`)
