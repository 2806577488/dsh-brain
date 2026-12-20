/**
 * v2.3.1 修复回归测试：把这一版修掉的缺陷钉成断言。
 *
 *   node test/fixes.test.mjs
 *
 * 覆盖（按修复编号）：
 *   M1 原文裁剪只裁「未归档且未消化」，已归档/已消化永不因 maxTurns 被删
 *   M2 /brain reset 真的忘掉实体档案 / 归档记录 / 角色定义
 *   M4 事实注入有相关性下限（宁缺毋滥），长期画像类例外
 *   D2 采集层不把 assistant 角色的消息当用户原话；连发用户消息追加不覆盖
 *   R6 注入预算含实体段、收尾提示必留；预览不推进冷却状态
 *   P1x 插件 enabled:false 时整层不工作（不建库、不 provide、不注段）
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { closeAllDatabases } from '../src/db.js'
import { createCollector } from '../src/collect.js'
import { buildContextText } from '../src/context.js'
import { selectFacts } from '../src/memory.js'
import * as memoryPlugin from '../src/plugins/memory.js'
import * as contextPlugin from '../src/plugins/context.js'
import * as moodPlugin from '../src/plugins/mood.js'
import * as personaPlugin from '../src/plugins/persona.js'

let passed = 0
function check(name, fn) {
  fn()
  passed += 1
  console.log(`ok ${passed} - ${name}`)
}
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** 极简假 Host：只实现插件用到的 ctx 能力。 */
function createFakeCtx(extraServices = {}) {
  const services = new Map(Object.entries(extraServices))
  const disposers = []
  const handlers = new Map()
  const sections = []
  const systemPrompt = {
    section(definition) {
      sections.push(definition)
      return () => {
        const index = sections.indexOf(definition)
        if (index >= 0) sections.splice(index, 1)
      }
    },
  }
  services.set('systemPrompt', systemPrompt)
  const commands = []
  services.set('commands', {
    register(definition) {
      commands.push(definition)
      return () => {
        const index = commands.indexOf(definition)
        if (index >= 0) commands.splice(index, 1)
      }
    },
  })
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
          /* 与真实事件总线一致：监听器异常不外溢 */
        }
      }
    },
    inject(deps, callback) {
      const names = Array.isArray(deps) ? deps : Object.keys(deps)
      if (names.every((name) => ctx.get(name) !== undefined)) callback(ctx)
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
    sections,
    commands,
  }
  return ctx
}

function emitTurn(ctx, { sessionId = 's1', seq, user, assistant }) {
  const session = { id: sessionId, header: { id: sessionId } }
  ctx.emit('session/event', session, {
    type: 'user/message',
    seq,
    time: Date.now(),
    data: { id: `u-${seq}`, role: 'user', content: [{ type: 'text', text: user }], source: { kind: 'user' } },
  })
  ctx.emit('session/event', session, {
    type: 'assistant/message',
    seq: seq + 1,
    time: Date.now(),
    data: {
      turn: 1,
      step: 1,
      message: {
        id: `a-${seq}`,
        role: 'assistant',
        content: [{ type: 'text', text: assistant }],
        source: { kind: 'model' },
      },
      stream: [],
    },
  })
}

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-brain-fixes-'))

try {
  // -------------------------------------------------------------------------
  // M1 + M2：原文裁剪 / reset
  // -------------------------------------------------------------------------
  const memDir = path.join(ROOT, 'memory')
  const memCtx = createFakeCtx()
  memoryPlugin.apply(memCtx, { dataDir: memDir, maxTurns: 2 })
  const memory = memCtx.get('brainMemory')

  // 先插两条并立刻标记（归档 / 已消化），这样后续的裁剪必须跳过它们。
  const archivedTurn = memory.rememberTurn({ user: '归档轮一', assistant: '好', sessionId: 's1', seq: 1 })
  memory.markArchived([archivedTurn.entry.id], 'arc-test')
  const consolidatedTurn = memory.rememberTurn({ user: '消化轮二', assistant: '好', sessionId: 's1', seq: 2 })
  memory.markConsolidated([consolidatedTurn.entry.id])
  const archivedId = archivedTurn.entry.id
  const consolidId = consolidatedTurn.entry.id
  // 再灌 5 轮未归档未消化的：v3.9.0 起 maxTurns 只约束当前上下文，不再删除原文。
  for (let seq = 3; seq <= 7; seq += 1) {
    memory.rememberTurn({ user: `新轮${seq}`, assistant: '好', sessionId: 's1', seq })
  }
  check('M1 已归档/已消化原文不被 maxTurns 裁掉', () => {
    assert.ok(memory.fetchTurn(archivedId) !== undefined, 'archived row 丢了')
    assert.ok(memory.fetchTurn(consolidId) !== undefined, 'consolidated row 丢了')
    const kept = memory.turns().map((turn) => turn.user)
    assert.ok(kept.includes('归档轮一'), kept.join(','))
    assert.ok(kept.includes('消化轮二'), kept.join(','))
  })
  check('M1 maxTurns 不再删除未归档未消化轮次（长期记忆无损）', () => {
    const pending = memory.turns().filter((turn) => turn.user.startsWith('新轮'))
    assert.equal(pending.length, 5, `未消化轮次应全部保留，实际 ${pending.length} 条`)
    assert.equal(memory.turns().length, 7, '所有原文轮次都必须保留')
  })

  check('M2 reset 忘掉实体档案 / 归档记录 / 角色定义', () => {
    memory.entityIngest([
      { id: 't-ent-1', at: new Date().toISOString(), user: '客户张三反馈进度', assistant: '好', sessionId: 's1' },
    ])
    assert.ok(memory.entityList(10).length >= 1, '实体没建出来')
    memory.recordArchive({ sessionId: 's1', startSeq: 1, endSeq: 2, turnCount: 2, turnIds: ['x', 'y'] })
    memory.saveCharacter({ name: '助手', definition: '我是谁', source: 'bootstrap', evidenceTurns: 1 })
    const countsBefore = memory.snapshot().counts
    assert.ok(countsBefore.archives >= 1)
    memory.reset({ backup: false })
    const counts = memory.snapshot().counts
    assert.equal(memory.entityList(10).length, 0, '实体没被 reset')
    assert.equal(counts.archives, 0, '归档记录没被 reset')
    // 角色定义是懒创建的单行：reset 后应回到 version 0 / 空定义 / 无历史版本。
    const characterAfter = memory.characterRow()
    assert.equal(characterAfter?.version ?? 0, 0, '角色定义没被 reset')
    assert.equal(String(characterAfter?.definition ?? '').trim(), '', '角色定义正文没被 reset')
    assert.equal(memory.characterVersions(5).length, 0, '角色版本历史没被 reset')
    assert.equal(memory.turns().length, 0)
    assert.equal(memory.snapshot().counts.facts.user, 0, '事实没被 reset')
  })
  memCtx.disposeAll()

  // -------------------------------------------------------------------------
  // M4：事实注入相关性下限
  // -------------------------------------------------------------------------
  check('M4 零重叠的事项事实不再硬塞进别的对象', () => {
    const facts = [
      { id: 'f1', side: 'user', text: '客户张三偏好邮件沟通', kind: 'other', weight: 0.5, lastSeenAt: new Date().toISOString() },
      { id: 'f2', side: 'user', text: '用户喜欢直接、少绕弯', kind: 'preference', weight: 0.72, lastSeenAt: new Date().toISOString() },
    ]
    const picked = selectFacts(facts, '李四的报价方案怎么改', 6)
    const ids = picked.map((fact) => fact.id)
    assert.equal(ids.includes('f1'), false, '无关事项事实被注入了')
    assert.equal(ids.includes('f2'), true, '长期画像类不应该被相关性下限过滤')
    const kept = selectFacts(facts, '张三上次说的偏好呢', 6).map((fact) => fact.id)
    assert.equal(kept.includes('f1'), true, '相关时要能召回')
  })

  // -------------------------------------------------------------------------
  // D2：采集层角色与连发消息
  // -------------------------------------------------------------------------
  check('D2 assistant 角色的消息不会被当用户原话采集', () => {
    const turns = []
    const collector = createCollector({
      ctx: createFakeCtx(),
      config: {
        collectSubagents: false,
        excludeSessionIdPattern: 'pet',
        includeSessions: [],
        maxTextChars: 20000,
        minTextChars: 2,
        includeSystemEvents: false,
      },
      log: () => {},
      onTurn: (turn) => turns.push(turn),
    })
    const session = { id: 'sess-role', header: { id: 'sess-role' } }
    collector.handleEvent(session, {
      type: 'user/message',
      seq: 1,
      time: Date.now(),
      data: { role: 'assistant', content: [{ type: 'text', text: '这是助手的话，不该进用户侧' }], source: { kind: 'model' } },
    })
    collector.handleEvent(session, {
      type: 'assistant/message',
      seq: 2,
      time: Date.now(),
      data: { message: { role: 'assistant', content: [{ type: 'text', text: '回复' }] }, stream: [] },
    })
    assert.equal(turns.length, 0, 'assistant 角色的消息被当成了用户轮次')
  })

  check('D2 连发两条用户消息不丢前一条', () => {
    const turns = []
    const collector = createCollector({
      ctx: createFakeCtx(),
      config: {
        collectSubagents: false,
        excludeSessionIdPattern: 'pet',
        includeSessions: [],
        maxTextChars: 20000,
        minTextChars: 2,
        includeSystemEvents: false,
      },
      log: () => {},
      onTurn: (turn) => turns.push(turn),
    })
    const session = { id: 'sess-seq', header: { id: 'sess-seq' } }
    collector.handleEvent(session, {
      type: 'user/message',
      seq: 1,
      time: Date.now(),
      data: { role: 'user', content: [{ type: 'text', text: '第一句：客户张三反馈' }], source: { kind: 'user' } },
    })
    collector.handleEvent(session, {
      type: 'user/message',
      seq: 2,
      time: Date.now(),
      data: { role: 'user', content: [{ type: 'text', text: '第二句：再加陈皮' }], source: { kind: 'user' } },
    })
    collector.handleEvent(session, {
      type: 'assistant/message',
      seq: 3,
      time: Date.now(),
      data: { message: { role: 'assistant', content: [{ type: 'text', text: '收到' }] }, stream: [] },
    })
    assert.equal(turns.length, 1)
    assert.ok(turns[0].user.includes('第一句'), turns[0].user)
    assert.ok(turns[0].user.includes('第二句'), turns[0].user)
  })

  // -------------------------------------------------------------------------
  // R6：注入预算 + 预览不推进冷却
  // -------------------------------------------------------------------------
  const fakeMemory = {
    entityResolveForTurn: () => ({
      profiles: [
        {
          id: 'ent-1',
          name: '张三',
          kind: 'person',
          kindLabel: '客户',
          facts: [{ kind: '要点', text: '下周三前给出方案', at: new Date().toISOString() }],
          turns: [{ user: '客户张三，反馈下周三前要上线', at: new Date().toISOString() }],
        },
      ],
      related: [],
      viaFocus: false,
    }),
    factsForPrompt: () => [],
    summaries: () => ({ user: { text: '', chars: 0 }, self: { text: '', chars: 0 } }),
    profile: () => ({ userName: null }),
  }
  check('R6 注入总长不超 maxChars 且收尾提示必留', () => {
    const { text } = buildContextText({
      config: { maxChars: 300, entityMaxChars: 400, recallMaxChars: 200 },
      memory: fakeMemory,
      userText: '张三今天怎么样',
      sessionId: 's1',
    })
    assert.ok(text.length <= 300, `注入长度 ${text.length} 超过 maxChars=300`)
    assert.ok(text.includes('以上只是背景'), '收尾提示被切掉了')
  })
  check('R6 预览不推进冷却状态', () => {
    const recallState = { round: 0, seen: new Map() }
    buildContextText({
      config: { maxChars: 1800 },
      memory: fakeMemory,
      userText: '张三今天怎么样',
      sessionId: 's1',
      recallState,
      advanceState: false,
    })
    assert.equal(recallState.round, 0, '预览推进了 round')
    assert.equal(recallState.seen.size, 0, '预览写入了 seen')
  })

  // -------------------------------------------------------------------------
  // 插件层：enabled:false 整层不工作
  // -------------------------------------------------------------------------
  check('enabled:false 的层不建库、不 provide 服务', () => {
    const dir = path.join(ROOT, 'disabled')
    const ctx = createFakeCtx()
    memoryPlugin.apply(ctx, { dataDir: dir, enabled: false })
    moodPlugin.apply(ctx, { dataDir: dir, enabled: false })
    personaPlugin.apply(ctx, { dataDir: dir, enabled: false })
    contextPlugin.apply(ctx, { dataDir: dir, enabled: false })
    assert.equal(ctx.get('brainMemory'), undefined)
    assert.equal(ctx.get('brainMood'), undefined)
    assert.equal(ctx.get('brainPersona'), undefined)
    assert.equal(ctx.get('brainContext'), undefined)
    assert.equal(ctx.sections.length, 0, '禁用后仍注册了注入段')
    assert.equal(ctx.commands.length, 0, '禁用后仍注册了 /brain')
    assert.equal(fs.existsSync(path.join(dir, 'brain.db')), false, '禁用后仍建了库')
    ctx.disposeAll()
  })
} finally {
  closeAllDatabases()
  await wait(50)
  fs.rmSync(ROOT, { recursive: true, force: true })
}

console.log(`\n全部通过：${passed} 项`)
