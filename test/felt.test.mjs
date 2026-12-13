/**
 * v2.3.7 回归：P2 即时体验（felt / X，schema 13）。
 *
 *   node test/felt.test.mjs
 *
 * 要证明的事：
 *   1. 7 标签固定顺序；判定顺序命中即停；每轮最多 2 个；
 *   2. 拿不准（conf<阈值）+ 可叠加好奇；被顶/被认可/好奇/疲惫/平静/说不上来各自命中条件；
 *   3. 反编造：注入行含「只说这些，不新增情绪词」；平静时说"不描写情绪"；
 *   4. 元认知只保留已有两条（低 conf / inferred），**不新增 access 版**；
 *   5. schema 13：`experience` 表 + `memory_episodes.felt` 列；
 *   6. 稀疏落库：每轮最多 2 行、按角色、同会话同 turn 幂等；episode 存 felt 快照；
 *   7. 开关：`feltEnabled` 默认 false（零注入、零写表），开启后注入约束行。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { closeAllDatabases } from '../src/db.js'
import {
  FELT_LABELS,
  FELT_MAX_LABELS,
  feltForTurn,
  feltSnapshot,
  metacognitionLines,
  projectFelt,
  renderFeltLine,
} from '../src/felt.js'
import * as memoryPlugin from '../src/plugins/memory.js'
import { seedCharacters } from './character-fixture.mjs'
import * as contextPlugin from '../src/plugins/context.js'

let passed = 0
function check(name, fn) {
  fn()
  passed += 1
  console.log(`ok ${passed} - ${name}`)
}

/** 与其它回归测试同构的极简假 ctx。 */
function createFakeCtx() {
  const services = new Map()
  const disposers = []
  const handlers = new Map()
  const sections = []
  const commands = []
  services.set('systemPrompt', {
    section(definition) {
      sections.push(definition)
      return () => {}
    },
  })
  services.set('commands', { register: () => () => {} })
  services.set('agentDefaultModel', {
    currentSelection: () => ({ provider: 'deepseek-account', model: 'deepseek-flash' }),
  })
  const ctx = {
    get: (name) => services.get(name),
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
      return () => {}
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
    disposeAll() {
      while (disposers.length > 0) {
        try {
          const dispose = disposers.pop()
          if (typeof dispose === 'function') dispose()
        } catch {
          /* 清理失败忽略 */
        }
      }
      handlers.clear()
      services.clear()
    },
  }
  return ctx
}

function boot({ dir, memory = {}, context = {} }) {
  const ctx = createFakeCtx()
  memoryPlugin.apply(ctx, { dataDir: dir, ...memory })
  contextPlugin.apply(ctx, { dataDir: dir, ...context })
  return ctx
}

function emitUser(ctx, sessionId, text, seq = 1) {
  ctx.emit(
    'session/event',
    { id: sessionId, header: { id: sessionId } },
    {
      type: 'user/message',
      seq,
      time: Date.now(),
      data: { id: `u-${seq}`, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } },
    },
  )
}

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-brain-felt-'))
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const BASE_MOOD = { valence: 0.5, energy: 0.6, affection: 0.5 }
const labelsOf = (felt) => felt.labels.map((item) => item.label)

try {
  // -------------------------------------------------------------------------
  // 1. 词表与固定顺序
  // -------------------------------------------------------------------------
  check('词表：固定 7 个标签，顺序与设计一致', () => {
    assert.deepEqual(FELT_LABELS, ['拿不准', '被顶', '被认可', '好奇', '疲惫', '平静', '说不上来'])
    assert.equal(FELT_MAX_LABELS, 2)
  })

  // -------------------------------------------------------------------------
  // 2. 判定顺序
  // -------------------------------------------------------------------------
  check('拿不准：conf < 0.5 命中，强度 = 1−conf', () => {
    const felt = projectFelt({ mood: BASE_MOOD, signals: { conf: 0.2 } })
    assert.ok(labelsOf(felt).includes('拿不准'))
    const item = felt.labels.find((entry) => entry.label === '拿不准')
    assert.ok(Math.abs(item.intensity - 0.8) < 1e-9, `intensity=${item.intensity}`)
  })
  check('拿不准 + 好奇：可叠加（newInfo 且 energy ≥ 0.5）', () => {
    const felt = projectFelt({ mood: BASE_MOOD, signals: { conf: 0.3, newInfo: true } })
    assert.deepEqual(labelsOf(felt), ['拿不准', '好奇'])
  })
  check('被顶：用户否定/打断 → 先澄清不辩解', () => {
    const felt = projectFelt({ mood: BASE_MOOD, signals: { corrected: true } })
    assert.deepEqual(labelsOf(felt), ['被顶'])
  })
  check('被认可：用户确认/致谢', () => {
    const felt = projectFelt({ mood: BASE_MOOD, signals: { confirmed: true } })
    assert.deepEqual(labelsOf(felt), ['被认可'])
  })
  check('好奇：新信息且精力够（无其它信号时）', () => {
    const felt = projectFelt({ mood: BASE_MOOD, signals: { newInfo: true } })
    assert.deepEqual(labelsOf(felt), ['好奇'])
    const tired = projectFelt({ mood: { ...BASE_MOOD, energy: 0.2 }, signals: { newInfo: true } })
    assert.equal(labelsOf(tired).includes('好奇'), false)
  })
  check('疲惫：energy < 0.3 命中', () => {
    const felt = projectFelt({ mood: { ...BASE_MOOD, energy: 0.1 }, signals: {} })
    assert.deepEqual(labelsOf(felt), ['疲惫'])
  })

  // -------------------------------------------------------------------------
  // 3. 平静 / 说不上来 / 上限
  // -------------------------------------------------------------------------
  check('平静：无信号且 |valence−0.5|<0.15 → 不描写情绪', () => {
    const felt = projectFelt({ mood: BASE_MOOD, signals: {} })
    assert.deepEqual(labelsOf(felt), ['平静'])
    assert.equal(felt.describe, false)
    assert.ok(renderFeltLine(felt).includes('不描写情绪'), renderFeltLine(felt))
  })
  check('说不上来：标签冲突（被顶 + 被认可）或全部低于阈值', () => {
    const conflict = projectFelt({ mood: BASE_MOOD, signals: { corrected: true, confirmed: true } })
    assert.deepEqual(labelsOf(conflict), ['说不上来'])
    const unclear = projectFelt({ mood: { ...BASE_MOOD, valence: 0.9, energy: 0.4 }, signals: {} })
    assert.deepEqual(labelsOf(unclear), ['说不上来'])
  })
  check('每轮最多 2 个标签', () => {
    const felt = projectFelt({ mood: BASE_MOOD, signals: { conf: 0.1, newInfo: true, corrected: true, confirmed: true } })
    assert.ok(felt.labels.length <= 2)
  })

  // -------------------------------------------------------------------------
  // 4. 注入与元认知
  // -------------------------------------------------------------------------
  check('注入格式：【即时】当前感受：标签…（只说这些，不新增情绪词）', () => {
    const line = renderFeltLine(projectFelt({ mood: BASE_MOOD, signals: { corrected: true } }))
    assert.ok(line.includes('【即时】当前感受：被顶'), line)
    assert.ok(line.includes('不新增情绪词'), line)
    assert.equal(renderFeltLine({ labels: [] }), '')
  })
  check('元认知只有已有两条（低 conf / inferred），不新增 access 版', () => {
    assert.deepEqual(metacognitionLines({ conf: 0.3, sourceKind: 'user_said' }), ['我没把握'])
    assert.deepEqual(metacognitionLines({ conf: 0.9, sourceKind: 'inferred' }), ['这是我猜的'])
    assert.deepEqual(metacognitionLines({ conf: 0.9, sourceKind: 'user_said' }), [])
    const all = metacognitionLines({ conf: 0.1, sourceKind: 'inferred' }).join('\n')
    assert.equal(all.includes('想不起来'), false, all)
  })

  // -------------------------------------------------------------------------
  // 5. schema 13 + 稀疏落库 + episode 快照
  // -------------------------------------------------------------------------
  const liveCtx = boot({ dir: path.join(ROOT, 'live') })
  const memory = liveCtx.get('brainMemory')
  seedCharacters(memory, ['c-felt'])
  const handle = memory.handle()
  check('schema 14：experience 表 + memory_episodes.felt 列 + 索引', () => {
    assert.equal(handle.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()?.value, '14')
    assert.equal(handle.prepare('PRAGMA user_version').get()?.user_version, 14)
    const tables = handle.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name)
    assert.ok(tables.includes('experience'))
    const columns = handle.prepare('PRAGMA table_info(memory_episodes)').all().map((row) => row.name)
    assert.ok(columns.includes('felt'))
    const indexes = handle.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all().map((row) => row.name)
    assert.ok(indexes.includes('idx_experience_character'))
  })
  check('稀疏落库：每轮最多 2 行、挂角色、同会话同 turn 幂等', () => {
    memory.setCharacter('sess-felt', 'c-felt')
    const first = memory.recordExperience({
      sessionId: 'sess-felt',
      turn: 3,
      labels: [{ label: '被顶', intensity: 0.6 }, { label: '好奇', intensity: 0.5 }, { label: '平静', intensity: 0.2 }],
      at: new Date().toISOString(),
    })
    assert.equal(first.inserted, 2, '每轮最多 2 条')
    assert.equal(first.characterId, 'c-felt')
    const again = memory.recordExperience({ sessionId: 'sess-felt', turn: 3, labels: [{ label: '被顶' }] })
    assert.equal(again.inserted, 0, '同会话同 turn 应幂等')
    const rows = memory.recentExperience(10, { sessionId: 'sess-felt' })
    assert.equal(rows.length, 2)
    assert.ok(rows.every((row) => row.sessionId === 'sess-felt' && row.turn === 3))
  })
  check('episode 存 felt 快照（可回读；带 heuristic 标记）', () => {
    const felt = feltSnapshot(projectFelt({ mood: BASE_MOOD, signals: { corrected: true } }))
    memory.rememberEpisode({
      id: 'ep-felt-1',
      sessionId: 'sess-felt',
      summary: '一次被顶的对话',
      turnIds: [],
      felt,
    })
    const episodes = memory.episodes(5, { sessionId: 'sess-felt' })
    const episode = episodes.find((item) => item.id === 'ep-felt-1')
    assert.ok(episode !== undefined)
    assert.equal(episode.felt.labels[0].label, '被顶')
    assert.equal(episode.felt.heuristic, true)
  })

  // -------------------------------------------------------------------------
  // 6. 开关：默认关（零注入、零写表）；开启才注入
  // -------------------------------------------------------------------------
  check('feltEnabled 默认 false：不注入、不写 experience', () => {
    const ctx = boot({ dir: path.join(ROOT, 'off') })
    const offMemory = ctx.get('brainMemory')
    offMemory.rememberTurn({ user: '我今天有点累', assistant: '注意休息', sessionId: 'sess-off', seq: 1, turn: 1 })
    emitUser(ctx, 'sess-off', '我今天有点累')
    const text = ctx.get('brainContext').sectionText('sess-off')
    assert.equal(text.includes('【即时】'), false, text)
    assert.equal(offMemory.recentExperience(10).length, 0, '关闭时不应写 experience')
    ctx.disposeAll()
  })
  check('feltEnabled:true：注入「【即时】当前感受：…（只说这些，不新增情绪词）」', () => {
    const ctx = boot({ dir: path.join(ROOT, 'on'), context: { feltEnabled: true } })
    const onMemory = ctx.get('brainMemory')
    onMemory.rememberTurn({ user: '不对，你记错了', assistant: '抱歉，我重新说', sessionId: 'sess-on', seq: 1, turn: 1 })
    emitUser(ctx, 'sess-on', '不对，你记错了')
    const text = ctx.get('brainContext').sectionText('sess-on')
    assert.ok(text.includes('【即时】当前感受：'), text)
    assert.ok(text.includes('不新增情绪词'), text)
    const rows = onMemory.recentExperience(10)
    assert.ok(rows.length >= 1, '开启时应有 experience 行')
    ctx.disposeAll()
  })

  liveCtx.disposeAll()
} finally {
  closeAllDatabases()
  await wait(80)
  fs.rmSync(ROOT, { recursive: true, force: true })
}

console.log(`\n全部通过：${passed} 项`)
