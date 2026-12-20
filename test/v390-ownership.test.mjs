/**
 * v3.9.0 任务书回归：P0-01 Pending 角色归属 + P1-01 工作记忆（焦点）按角色隔离。
 *
 *   node test/v390-ownership.test.mjs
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
  const handlers = new Map()
  const disposers = []
  const ctx = {
    get: (name) => services.get(name),
    provide: (name, value) => {
      services.set(name, value)
      return () => services.delete(name)
    },
    effect: (fn) => {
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
    inject: () => {},
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    emit(event, ...args) {
      for (const handler of [...(handlers.get(event) ?? [])]) handler(...args)
    },
    disposeAll() {
      while (disposers.length > 0) {
        try {
          disposers.pop()?.()
        } catch {
          /* ignore */
        }
      }
      handlers.clear()
      services.clear()
    },
  }
  return ctx
}

function boot(dir, extra = {}) {
  const ctx = createCtx()
  memoryPlugin.apply(ctx, { dataDir: dir, ...extra })
  return ctx
}

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-brain-v390-own-'))
const userEvent = (seq, text) => ({
  type: 'user/message',
  seq,
  time: Date.now(),
  data: { id: `u-${seq}`, content: [{ type: 'text', text }], source: { kind: 'user' } },
})
const assistantEvent = (seq, text) => ({
  type: 'assistant/message',
  seq,
  time: Date.now(),
  data: {
    message: {
      id: `a-${seq}`,
      content: [{ type: 'text', text }],
      source: { kind: 'model', provider: 'x', model: 'y' },
    },
    stream: [],
  },
})
const emit = (ctx, sessionId, event) => ctx.emit('session/event', { id: sessionId, header: { id: sessionId } }, event)

try {
  // ── 1. P0-01：A 发消息 → 切 B → B 回复不会消费 A 的 Pending ───────────────
  const dir = path.join(ROOT, 'live')
  const ctx = boot(dir)
  const memory = ctx.get('brainMemory')
  seedCharacters(memory, ['c-A', 'c-B'])
  assert.ok(memory.setCharacter('s-shared', 'c-A') !== null)

  emit(ctx, 's-shared', userEvent(1, 'A 的私人问题：只属于角色 A'))
  const pendingBefore = memory.getPending('s-shared', 'c-A')
  assert.ok(pendingBefore !== undefined && pendingBefore.text.includes('只属于角色 A'), 'Pending 未按首次接收角色保存')
  assert.equal(pendingBefore.seq, 1)

  memory.setCharacter('s-shared', 'c-B')
  emit(ctx, 's-shared', assistantEvent(2, 'B 收到的回复（不应与 A 的消息配对）'))
  const rowsAfterB = memory.handle().db
    .prepare("SELECT * FROM memory_turns WHERE session_id = 's-shared'")
    .all()
  check('P0-01：切换角色后 B 的助手回复不会把 A 的 Pending 写入 B', () => {
    assert.equal(rowsAfterB.some((row) => row.character_id === 'c-B'), false, 'A 的用户消息被写进 B 的轮次')
    assert.equal(rowsAfterB.length, 0, '不应产生任何轮次')
    const pending = memory.getPending('s-shared', 'c-A')
    assert.ok(pending !== undefined && pending.text.includes('只属于角色 A'), 'A 的 Pending 被 B 消费了')
  })

  memory.setCharacter('s-shared', 'c-A')
  emit(ctx, 's-shared', assistantEvent(3, 'A 收到的回复'))
  check('P0-01：切回 A 后原 Pending 能正常配对并归 A', () => {
    const rows = memory.handle().db
      .prepare("SELECT * FROM memory_turns WHERE session_id = 's-shared' ORDER BY seq ASC")
      .all()
    assert.equal(rows.length, 1, JSON.stringify(rows.map((row) => ({ seq: row.seq, char: row.character_id }))))
    assert.equal(rows[0].character_id, 'c-A')
    assert.equal(rows[0].seq, 3)
    assert.ok(rows[0].user_text.includes('只属于角色 A'))
    assert.ok(rows[0].assistant_text.includes('A 收到的回复'))
    assert.equal(memory.getPending('s-shared', 'c-A'), undefined, '配对成功后 Pending 未清除')
  })

  // ── 2. P0-01：无法确认归属的 Pending 不得自动归入后来绑定的角色 ──────────
  emit(ctx, 's-unbound', userEvent(10, '没有角色绑定时收到的消息'))
  check('P0-01：无法确认归属的消息进入未认领槽位，不落任何角色', () => {
    const rows = memory.handle().db.prepare("SELECT * FROM memory_turns WHERE session_id = 's-unbound'").all()
    assert.equal(rows.length, 0)
    const unowned = memory.getPending('s-unbound', '')
    assert.ok(unowned !== undefined && unowned.text.includes('没有角色绑定时收到的消息'), '原文未保留在未认领槽位')
  })
  memory.setCharacter('s-unbound', 'c-B')
  emit(ctx, 's-unbound', assistantEvent(11, '绑定 B 后的回复'))
  check('P0-01：之后绑定 B 也不会认领未归属的 Pending', () => {
    const rows = memory.handle().db.prepare("SELECT * FROM memory_turns WHERE session_id = 's-unbound'").all()
    assert.equal(rows.length, 0)
    assert.ok(memory.getPending('s-unbound', '')?.text.includes('没有角色绑定时收到的消息'))
  })

  // ── 3. P1-01：wm_state 焦点按角色隔离（A→B→A 可恢复） ────────────────────
  check('P1-01：同一会话的焦点按角色独立保存，B 不会覆盖 A', () => {
    const store = memory.entities()
    const entityA = store.upsert({ kind: 'person', name: 'A 的焦点对象', characterId: 'c-A' })
    const entityB = store.upsert({ kind: 'person', name: 'B 的焦点对象', characterId: 'c-B' })
    assert.ok(entityA !== null && entityB !== null)
    store.rememberFocus('s-focus', [entityA.id], 'c-A')
    store.rememberFocus('s-focus', [entityB.id], 'c-B')
    assert.deepEqual(store.focusEntities('s-focus', { characterId: 'c-A' }).map((item) => item.id), [entityA.id])
    assert.deepEqual(store.focusEntities('s-focus', { characterId: 'c-B' }).map((item) => item.id), [entityB.id])
    // 再写 B 一次后 A 仍然能取回自己的焦点（旧实现会覆盖同一行）。
    store.rememberFocus('s-focus', [entityB.id], 'c-B')
    assert.deepEqual(store.focusEntities('s-focus', { characterId: 'c-A' }).map((item) => item.id), [entityA.id])
  })

  // ── 4. P0-01：重启后 Pending 保留原角色并仍能配对 ──────────────────────────
  assert.ok(memory.setCharacter('s-restart', 'c-A') !== null)
  emit(ctx, 's-restart', userEvent(20, '重启前 A 的消息'))
  ctx.disposeAll()

  const ctx2 = boot(dir)
  const memory2 = ctx2.get('brainMemory')
  // seedCharacters 在首个 ctx 已写库；重开后仍在。
  check('P0-01：重启后按原角色读取 Pending 成功', () => {
    const pending = memory2.getPending('s-restart', 'c-A')
    assert.ok(pending !== undefined && pending.text.includes('重启前 A 的消息'))
    assert.equal(pending.seq, 20)
  })
  memory2.setCharacter('s-restart', 'c-B')
  emit(ctx2, 's-restart', assistantEvent(21, 'B 的回复'))
  check('P0-01：重启后切 B 的回复仍不能认领 A 的 Pending', () => {
    const rows = memory2.handle().db.prepare("SELECT * FROM memory_turns WHERE session_id = 's-restart'").all()
    assert.equal(rows.length, 0)
    assert.ok(memory2.getPending('s-restart', 'c-A')?.text.includes('重启前 A 的消息'))
  })
  memory2.setCharacter('s-restart', 'c-A')
  emit(ctx2, 's-restart', assistantEvent(22, '切换回 A 后的回复'))
  check('P0-01：重启后切回 A 仍能配对并归 A', () => {
    const rows = memory2.handle().db
      .prepare("SELECT * FROM memory_turns WHERE session_id = 's-restart'")
      .all()
    assert.equal(rows.length, 1)
    assert.equal(rows[0].character_id, 'c-A')
    assert.ok(rows[0].assistant_text.includes('切换回 A 后的回复'))
  })

  // ── 5. P0-03：只有 ID 不能读写别人的记忆（多角色部署） ─────────────────────
  check('P0-03：多角色下裸 ID / 缺上下文读写被拒，按本角色 session 可读', () => {
    assert.ok(memory2.setCharacter('s-ownerA', 'c-A') !== null)
    assert.ok(memory2.setCharacter('s-ownerB', 'c-B') !== null)
    const factA = memory2.upsertFact({
      side: 'user',
      text: 'A 的私密事实：只允许 A 的角色读取',
      kind: 'other',
      sessionId: 's-ownerA',
    }).fact
    assert.ok(factA !== null)
    emit(ctx2, 's-ownerA', userEvent(30, 'A 的私密原文'))
    emit(ctx2, 's-ownerA', assistantEvent(31, 'A 的回复'))
    emit(ctx2, 's-ownerB', userEvent(40, 'B 的私密原文'))
    emit(ctx2, 's-ownerB', assistantEvent(41, 'B 的回复'))
    const turnsA = memory2.turns({ sessionId: 's-ownerA' })
    const turnsB = memory2.turns({ sessionId: 's-ownerB' })
    assert.equal(turnsA.length, 1)
    assert.equal(turnsB.length, 1)
    const turnA = turnsA[0]
    const turnB = turnsB[0]
    // 缺上下文：多角色部署不允许默认 self 兜底 → 看不到任何角色轮次。
    assert.deepEqual(memory2.turns(), [])
    assert.equal(memory2.fetchTurn(turnA.id), undefined)
    assert.equal(memory2.fetchTurn(turnA.id, { sessionId: 's-ownerB' }), undefined)
    assert.equal(memory2.fetchTurn(turnA.id, { sessionId: 's-ownerA' }).user, 'A 的私密原文')
    assert.deepEqual(memory2.fetchRange('s-ownerA', 30, 31, { sessionId: 's-ownerB' }), [])
    assert.equal(memory2.fetchRange('s-ownerA', 30, 31, { sessionId: 's-ownerA' }).length, 1)
    assert.deepEqual(memory2.turns({ sessionId: 's-ownerB' }).map((turn) => turn.id), [turnB.id])
    // 只有 ID 的事实读写：无上下文/别人的上下文都不生效。
    assert.equal(memory2.confidenceOf(factA.id), null)
    assert.equal(memory2.confidenceOf(factA.id, { characterId: 'c-A' }), null, '裸 characterId 不能作为身份')
    assert.ok(memory2.confidenceOf(factA.id, { sessionId: 's-ownerA' }) !== null)
    assert.equal(memory2.confirmFact(factA.id, { delta: 1 }), null)
    assert.equal(memory2.confirmFact(factA.id, { delta: 1, characterId: 'c-A' }), null, '裸 characterId 确认被接受')
    assert.equal(memory2.confirmFact(factA.id, { delta: 1, sessionId: 's-ownerB' }), null)
    assert.equal(memory2.confirmFact(factA.id, { delta: 1, sessionId: 's-ownerA' }).nPlus, 1)
    // v3.9.10（P0-03）：snapshot 也只返回当前角色内容；无上下文多角色返回空。
    const snapA = memory2.snapshot({ sessionId: 's-ownerA' })
    assert.ok(snapA.facts.user.some((item) => item.id === factA.id))
    assert.equal(snapA.facts.user.every((item) => item.characterId === 'c-A'), true)
    assert.equal(memory2.snapshot({ sessionId: 's-ownerB' }).facts.user.some((item) => item.id === factA.id), false)
    assert.deepEqual(memory2.snapshot().facts.user, [])
    assert.equal(memory2.removeFact(factA.id), false)
    assert.equal(memory2.removeFact(factA.id, { sessionId: 's-ownerB' }), false)
    assert.ok(memory2.confidenceOf(factA.id, { sessionId: 's-ownerA' }) !== null, '事实被跨角色删除了')
    assert.equal(memory2.removeFact(factA.id, { sessionId: 's-ownerA' }), true)
    const removedAudit = memory2
      .handle()
      .db.prepare("SELECT payload FROM memory_quarantine WHERE source_table = 'memory_facts' AND source_id = ? AND reason = 'fact-removed'")
      .get(factA.id)
    assert.ok(removedAudit !== undefined, 'removeFact 没有留审计副本')
    assert.ok(JSON.parse(removedAudit.payload).text.includes('私密事实'))
    // 归档标记也只作用到自己的轮次。
    assert.equal(memory2.markArchived([turnA.id], 'arc-forged', { sessionId: 's-ownerB' }), 0)
    assert.equal(
      memory2.handle().db.prepare('SELECT archived FROM memory_turns WHERE id = ?').get(turnA.id).archived,
      0,
    )
    assert.equal(
      memory2.unconsolidatedTurns('s-ownerA', 10, { sessionId: 's-ownerB' }).length,
      0,
      'B 的上下文能取到 A 的未巩固轮次',
    )
    // v3.9.5（P0-03）：系统/工具事件同样按角色过滤，无上下文不再全角色返回。
    memory2.rememberEvent({
      id: 'evt-ownerA',
      sessionId: 's-ownerA',
      seq: 999,
      at: new Date().toISOString(),
      kind: 'tool',
      text: 'A 的工具事件',
      characterId: 'c-A',
    })
    assert.equal(memory2.events(10).some((item) => item.id === 'evt-ownerA'), false)
    assert.equal(memory2.events(10, { sessionId: 's-ownerB' }).some((item) => item.id === 'evt-ownerA'), false)
    assert.ok(memory2.events(10, { sessionId: 's-ownerA' }).some((item) => item.id === 'evt-ownerA'))
    // v3.9.6（P0-03）：归档记录按被归档轮次归属角色，archives() 只返回本角色记录。
    memory2.recordArchive({
      id: 'arc-ownerA',
      sessionId: 's-ownerA',
      turnIds: [turnA.id],
      turnCount: 1,
      startSeq: 30,
      endSeq: 31,
    })
    assert.equal(memory2.archives(10).some((item) => item.id === 'arc-ownerA'), false)
    assert.equal(memory2.archives(10, { sessionId: 's-ownerB' }).some((item) => item.id === 'arc-ownerA'), false)
    assert.ok(memory2.archives(10, { sessionId: 's-ownerA' }).some((item) => item.id === 'arc-ownerA'))
    // v3.9.12（P1-02）：Episode 的 turnIds 必须真实存在且属于同一角色，悬空引用被过滤。
    const ep = memory2.rememberEpisode({
      summary: '引用校验',
      sessionId: 's-ownerA',
      turnIds: ['turn-ghost-not-exist', turnA.id],
    })
    assert.ok(ep.episodeId !== null)
    const epRow = memory2.handle().db.prepare('SELECT turn_ids FROM memory_episodes WHERE id = ?').get(ep.episodeId)
    assert.deepEqual(JSON.parse(epRow.turn_ids), [turnA.id])
  })

  // ── 6. P1-03：连发用户消息合并不得头截断；reset 备份失败必须中止 ───────────
  check('P1-03：连发用户消息超 maxTextChars 仍保留全部 Pending 原文', () => {
    const longCtx = boot(path.join(ROOT, 'long-pending'), { maxTextChars: 50, factExtractMode: 'off' })
    const longMemory = longCtx.get('brainMemory')
    seedCharacters(longMemory, ['c-L'])
    assert.ok(longMemory.setCharacter('s-long', 'c-L') !== null)
    emit(longCtx, 's-long', userEvent(1, '第一条用户消息内容共四十个字左右用来测试合并是否保留全部原文内容'))
    emit(longCtx, 's-long', userEvent(2, '第二条用户消息内容共四十个字左右用来测试合并是否保留全部原文内容'))
    const pending = longMemory.getPending('s-long', 'c-L')
    assert.ok(pending !== undefined)
    assert.ok(pending.text.includes('第一条'), '旧前缀被 maxTextChars 截掉了')
    assert.ok(pending.text.includes('第二条'))
    longCtx.disposeAll()
  })
  check('P1-03：reset 备份失败时中止，不删除长期记忆', () => {
    const before = memory2.turns({ sessionId: 's-shared' }).length
    const db = memory2.handle().db
    const originalExec = db.exec.bind(db)
    let failed = false
    db.exec = (sql) => {
      if (String(sql).trimStart().toUpperCase().startsWith('VACUUM INTO')) {
        failed = true
        throw new Error('forced-backup-failure')
      }
      return originalExec(sql)
    }
    let result
    try {
      result = memory2.reset({ backup: true })
    } finally {
      db.exec = originalExec
    }
    assert.equal(failed, true)
    assert.equal(result?.ok, false)
    assert.equal(result?.reason, 'backup-failed')
    assert.equal(memory2.turns({ sessionId: 's-shared' }).length, before, '备份失败后仍删除了长期记忆')
  })
  check('P1-03：appendSummary 超过 maxChars 只追加、不截掉早期摘要', () => {
    const long = `早期摘要开头-${'摘'.repeat(800)}-结尾`
    const result = memory2.appendSummary('user', long, { sessionId: 's-ownerA', maxChars: 200 })
    assert.ok(result.includes(long), 'appendSummary 把长摘要截断了')
    const again = memory2.appendSummary('user', '后来的摘要', { sessionId: 's-ownerA', maxChars: 200 })
    assert.ok(again.includes('早期摘要开头') && again.includes('后来的摘要'))
    // P1-02：每次摘要更新保留不可变版本历史。
    const versions = memory2
      .handle()
      .db.prepare("SELECT summary FROM memory_summary_versions WHERE character_id = 'c-A' AND side = 'user' ORDER BY id ASC")
      .all()
    assert.ok(versions.length >= 2, '摘要没有版本历史')
    assert.ok(versions[0].summary.includes('早期摘要开头'))
    assert.ok(versions.some((row) => row.summary.includes('后来的摘要')))
  })

  ctx2.disposeAll()
  console.log(`\n全部通过：${passed} 项`)
} finally {
  closeAllDatabases()
  fs.rmSync(ROOT, { recursive: true, force: true })
}
