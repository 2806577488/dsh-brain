/**
 * v2.3.5 回归（schema 12 后更新）：心智回路 P0.5（角色隔离 + U 层，schema 12）。
 *
 *   node test/isolation.test.mjs
 *
 * 要证明的事：
 *   1. schema 12：四张表有 `character_id`（turns/facts/episodes/entities），两张新表
 *      （`session_character` / `user_profile`）；**v2.3.5 的 narrative 标记列已删除**（v2.3.7）；
 *   2. 默认会话角色 = `self`；单角色行为与 v2.3.4 一致；
 *   3. 角色隔离：A 会话写的轮次/事实/情节/实体，B 角色读不到；A 自己读得到；
 *   4. 切换角色 = 换一个人：同一会话切到新角色后，旧角色数据不可见；
 *   5. 实体（含匿名病例）按角色隔离；焦点不会被别的角色继承；
 *   6. U 层：白名单字段、安全字段强制 pinned/shareable、非共享字段不注入、非法字段被拒；
 *   7. 迁移：旧 schema 9 的 global 事实 → character/self；`profile.user_name` → U 层 name；
 *   8. 命令：`/brain character` 的形状。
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
  // 1. schema 12：四列 + 两张新表；v2.3.5 的 narrative 列已删除
  // -------------------------------------------------------------------------
  const liveCtx = boot({ dir: path.join(ROOT, 'live') })
  const memory = liveCtx.get('brainMemory')
  seedCharacters(memory, ['c-A', 'c-B', 'c-A2', 'c-C', 'c-N'])
  const handle = memory.handle()
  check('schema 14：版本号 + 四张表补列 + 两张新表 + 索引；narrative 已删', () => {
    assert.equal(handle.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()?.value, '14')
    assert.equal(handle.prepare('PRAGMA user_version').get()?.user_version, 14)
    for (const [table, columns] of [
      ['memory_turns', ['character_id']],
      ['memory_facts', ['character_id']],
      ['memory_episodes', ['character_id']],
      ['entities', ['character_id']],
    ]) {
      const names = handle.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name)
      for (const column of columns) assert.ok(names.includes(column), `${table} 缺列 ${column}`)
      assert.equal(names.includes('narrative'), false, `${table} 仍残留 narrative 列`)
    }
    const sessionColumns = handle.prepare('PRAGMA table_info(session_character)').all().map((row) => row.name)
    assert.equal(sessionColumns.includes('narrative_level'), false, 'session_character 仍残留 narrative_level 列')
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
  // 2. 默认角色 = self
  // -------------------------------------------------------------------------
  check('默认会话角色 self', () => {
    assert.equal(memory.characterOf('sess-unknown'), 'self')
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
    const rows = memory.facts('user', { sessionId: 'sess-A' })
    assert.ok(rows.every((fact) => fact.characterId === 'c-A'))
  })
  check('轮次按角色隔离：A 写、B 读不到', () => {
    const inA = memory.recallOriginals('写小说', { limit: 5, sessionId: 'sess-A' }).map((turn) => turn.user)
    const inB = memory.recallOriginals('写小说', { limit: 5, sessionId: 'sess-B' })
    assert.ok(inA.some((text) => text.includes('写小说')), inA.join('|'))
    assert.equal(inB.length, 0, `B 读到了 A 的轮次：${inB.map((turn) => turn.user).join('|')}`)
  })
  check('情节按角色隔离', () => {
    const inA = memory.recallEpisodes('写小说', { limit: 5, sessionId: 'sess-A' })
    const inB = memory.recallEpisodes('写小说', { limit: 5, sessionId: 'sess-B' })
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
    { id: 'turn-A1', at: new Date().toISOString(), user: '客户张三今天反馈进度', assistant: '好', sessionId: 'sess-A' },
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
      userProfile: memory.userProfileForPrompt(),
    }).text
    assert.ok(text.includes('过敏：青霉素'), text)
    assert.ok(text.length >= 0)
  })

  // -------------------------------------------------------------------------
  // 7. v2.3.7：narrative 标记已删除（列不存在、服务方法不存在、参数被忽略）
  // -------------------------------------------------------------------------
  memory.setCharacter('sess-N', 'c-N')
  const plainTurn = memory.rememberTurn({ user: '记一条普通轮次', assistant: '好', sessionId: 'sess-N', seq: 1 })
  check('narrative：列已不存在 / 服务方法已移除 / 旧参数被忽略（不再过滤）', () => {
    assert.equal(plainTurn.inserted, 1)
    assert.equal(
      handle.prepare("SELECT 1 AS ok FROM pragma_table_info('memory_turns') WHERE name = 'narrative'").get(),
      undefined,
    )
    assert.equal(typeof memory.narrativeOf, 'undefined')
    assert.equal(typeof memory.setNarrative, 'undefined')
    // 旧参数不报错、也不改变结果（列已删，等于是普通检索）。
    const withOldOption = memory.recallOriginals('普通轮次', {
      limit: 5,
      sessionId: 'sess-N',
      narrativeLevel: 'work',
      includeNarrative: true,
    })
    assert.ok(withOldOption.some((turn) => String(turn.user).includes('普通轮次')))
  })

  // -------------------------------------------------------------------------
  // 8b. schema 11 → 12 删列迁移：带 narrative 列的旧库打开后数据保留、列消失
  // -------------------------------------------------------------------------
  const v11Dir = path.join(ROOT, 'v11')
  fs.mkdirSync(v11Dir, { recursive: true })
  {
    const legacy = new DatabaseSync(path.join(v11Dir, 'brain.db'))
    legacy.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)')
    legacy.exec("INSERT INTO meta(key, value) VALUES('schema_version', '11')")
    legacy.exec(`CREATE TABLE memory_turns (
      id TEXT PRIMARY KEY, session_id TEXT, seq INTEGER, at TEXT NOT NULL,
      user_text TEXT NOT NULL, assistant_text TEXT NOT NULL, mood TEXT, provider TEXT, model TEXT,
      origin TEXT, character_id TEXT NOT NULL DEFAULT 'self', narrative INTEGER NOT NULL DEFAULT 0,
      UNIQUE(session_id, seq))`)
    legacy.exec(`CREATE TABLE memory_facts (
      id TEXT PRIMARY KEY, side TEXT NOT NULL CHECK(side IN ('user','self')), text TEXT NOT NULL,
      norm TEXT NOT NULL, kind TEXT NOT NULL, weight REAL NOT NULL DEFAULT 0.5,
      hits INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, last_seen_at TEXT NOT NULL,
      scope_kind TEXT NOT NULL DEFAULT 'character', scope_id TEXT NOT NULL DEFAULT 'self', source_session TEXT,
      source_kind TEXT NOT NULL DEFAULT 'consolidated', n_plus INTEGER NOT NULL DEFAULT 0, n_minus INTEGER NOT NULL DEFAULT 0,
      character_id TEXT NOT NULL DEFAULT 'self', narrative INTEGER NOT NULL DEFAULT 0,
      UNIQUE(side, scope_kind, scope_id, norm))`)
    legacy.exec(`CREATE TABLE memory_episodes (
      id TEXT PRIMARY KEY, session_id TEXT, at TEXT NOT NULL, summary TEXT NOT NULL,
      turn_ids TEXT NOT NULL DEFAULT '[]', mood TEXT, salience REAL NOT NULL DEFAULT 0.5,
      terms TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL,
      character_id TEXT NOT NULL DEFAULT 'self', narrative INTEGER NOT NULL DEFAULT 0)`)
    legacy.exec(`CREATE TABLE session_character (
      session_id TEXT PRIMARY KEY, character_id TEXT NOT NULL DEFAULT 'self', owner_id TEXT,
      narrative_level TEXT NOT NULL DEFAULT 'work', updated_at TEXT NOT NULL)`)
    legacy
      .prepare(
        `INSERT INTO memory_turns(id, session_id, seq, at, user_text, assistant_text, character_id, narrative)
         VALUES('t-old', 's-old', 1, '2026-01-01T00:00:00.000Z', '旧轮次原文', '旧回复', 'c-old', 1)`,
      )
      .run()
    legacy
      .prepare(
        `INSERT INTO memory_facts(id, side, text, norm, kind, weight, hits, created_at, last_seen_at, character_id, narrative)
         VALUES('f-old', 'user', '旧事实文本', '旧事实文本', 'preference', 0.6, 1,
                '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z', 'c-old', 1)`,
      )
      .run()
    legacy
      .prepare(
        `INSERT INTO memory_episodes(id, session_id, at, summary, turn_ids, mood, salience, terms, created_at, character_id, narrative)
         VALUES('e-old', 's-old', '2026-01-02T00:00:00.000Z', '旧情节摘要', '["t-old"]', NULL, 0.7, '', '2026-01-02T00:00:00.000Z', 'c-old', 1)`,
      )
      .run()
    legacy
      .prepare(
        `INSERT INTO session_character(session_id, character_id, owner_id, narrative_level, updated_at)
         VALUES('s-old', 'c-old', NULL, 'simulation', '2026-01-02T00:00:00.000Z')`,
      )
      .run()
    legacy.exec('PRAGMA user_version = 11')
    legacy.close()
  }
  const v11Ctx = boot({ dir: v11Dir, disableContext: true })
  const v11Memory = v11Ctx.get('brainMemory')
  check('迁移 11→12：narrative 列被删且旧数据/角色绑定完整保留', () => {
    const v11Handle = v11Memory.handle()
    const columns = (table) => v11Handle.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name)
    for (const table of ['memory_turns', 'memory_facts', 'memory_episodes']) {
      assert.equal(columns(table).includes('narrative'), false, `${table}.narrative 没删掉`)
    }
    assert.equal(columns('session_character').includes('narrative_level'), false)
    const turn = v11Memory.fetchTurn('t-old')
    assert.equal(turn.user, '旧轮次原文')
    assert.equal(turn.characterId, 'c-old')
    const fact = v11Memory.facts('user', { sessionId: 's-old' })[0]
    assert.equal(fact.text, '旧事实文本')
    assert.equal(fact.characterId, 'c-old')
    assert.equal(v11Memory.recallEpisodes('旧情节', { sessionId: 's-old' }).length, 1)
    assert.equal(v11Memory.characterOf('s-old'), 'c-old')
  })
  v11Ctx.disposeAll()

  // -------------------------------------------------------------------------
  // 8. 迁移：schema 9 → 12（global 事实 → character/self；用户名 → U 层）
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
  check('迁移 9→12：global 事实归默认角色，用户名进 U 层，narrative 列被删', () => {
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
    const legacyHandle = legacyMemory.handle()
    assert.equal(legacyHandle.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()?.value, '14')
    assert.equal(
      legacyHandle.prepare("SELECT 1 AS ok FROM pragma_table_info('memory_turns') WHERE name = 'narrative'").get(),
      undefined,
      '旧库打开后 memory_turns.narrative 仍存在',
    )
    assert.equal(
      legacyHandle.prepare("SELECT 1 AS ok FROM pragma_table_info('session_character') WHERE name = 'narrative_level'").get(),
      undefined,
      '旧库打开后 session_character.narrative_level 仍存在',
    )
  })
  legacyCtx.disposeAll()

  // -------------------------------------------------------------------------
  // 9. 命令：/brain character / user
  // -------------------------------------------------------------------------
  const run = commandHandler(liveCtx)
  await checkAsync('/brain character：显示当前角色（不再显示叙事态）', async () => {
    const value = await run('character', 'sess-A')
    assert.equal(value.kind, 'success')
    assert.ok(value.text.includes('当前角色：c-A'), value.text)
    assert.equal(value.text.includes('叙事态'), false, value.text)
  })
  await checkAsync('/brain character set <id>：显式切换', async () => {
    const result = await run('character set c-C', 'sess-A')
    assert.equal(result.kind, 'success')
    assert.equal(memory.characterOf('sess-A'), 'c-C')
    memory.setCharacter('sess-A', 'c-A')
  })
  await checkAsync('/brain narrative：命令已移除', async () => {
    const removed = await run('narrative on', 'sess-A')
    assert.equal(removed.kind, 'error')
    assert.ok(removed.text.includes('用法：/brain'), removed.text)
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
    assert.equal(renderCharacterLine(''), '')
  })
  plainCtx.disposeAll()

  liveCtx.disposeAll()
} finally {
  closeAllDatabases()
  await wait(80)
  fs.rmSync(ROOT, { recursive: true, force: true })
}

console.log(`\n全部通过：${passed} 项`)
