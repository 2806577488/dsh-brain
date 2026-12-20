/**
 * v3.12.3 任务书 Phase 5 D6/D7 回归：
 *   - 相似经历不混淆（同角色两个项目事件，各自 entity/episode/turn 不串）；
 *   - 角色隔离（B 不能检索/展开 A 的实体、Episode、原文）；
 *   - 索引重建/补建、索引查询计划、性能数字、失败显式返回、长期原文不被改动。
 *
 *   node test/v3123-phase5-isolation-perf.test.mjs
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
function ms(start) {
  return Number(process.hrtime.bigint() - start) / 1e6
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

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-brain-v3123-isolation-perf-'))
try {
  const ctx = createCtx()
  memoryPlugin.apply(ctx, { dataDir: path.join(ROOT, 'live'), maxTextChars: 2000 })
  const memory = ctx.get('brainMemory')
  seedCharacters(memory, ['self', 'c-A', 'c-B'])
  for (const [sid, cid] of [
    ['s-A1', 'c-A'],
    ['s-A2', 'c-A'],
    ['s-B1', 'c-B'],
    ['s-Bperf', 'c-B'],
  ]) {
    assert.ok(memory.setCharacter(sid, cid) !== null)
  }

  // ── 同角色两个相似经历（同主题词，不同项目/不同结论）──────────────────────
  memory.rememberTurn({
    user: '项目甲评审：最终决定采用方案一，因为成本低。',
    assistant: '甲项目采用方案一。',
    sessionId: 's-A1',
    seq: 1,
    characterId: 'c-A',
  })
  memory.rememberTurn({
    user: '项目乙评审：最终决定采用方案二，因为性能更好。',
    assistant: '乙项目采用方案二。',
    sessionId: 's-A2',
    seq: 1,
    characterId: 'c-A',
  })
  memory.rememberTurn({
    user: '项目甲评审：B 角色的甲项目决定完全不同。',
    assistant: 'B 的甲项目是另一个决定。',
    sessionId: 's-B1',
    seq: 1,
    characterId: 'c-B',
  })
  const tA1 = memory.turns({ sessionId: 's-A1' })[0]
  const tA2 = memory.turns({ sessionId: 's-A2' })[0]
  const tB1 = memory.turns({ sessionId: 's-B1' })[0]
  const now = new Date().toISOString()
  const db = memory.handle().db
  db.prepare("INSERT INTO entities(id,kind,name,character_id,session_id,created_at) VALUES('ent-e1','project','项目甲','c-A','s-A1',?)").run(now)
  db.prepare("INSERT INTO entities(id,kind,name,character_id,session_id,created_at) VALUES('ent-e2','project','项目乙','c-A','s-A2',?)").run(now)
  db.prepare("INSERT INTO entity_facts(id,entity_id,kind,text,at,turn_id,session_id,created_at) VALUES('ef-e1','ent-e1','decision','甲项目决定采用方案一',?,?,'s-A1',?)").run(now, tA1.id, now)
  db.prepare("INSERT INTO entity_facts(id,entity_id,kind,text,at,turn_id,session_id,created_at) VALUES('ef-e2','ent-e2','decision','乙项目决定采用方案二',?,?,'s-A2',?)").run(now, tA2.id, now)
  for (const [entityId, turnId, sid] of [
    ['ent-e1', tA1.id, 's-A1'],
    ['ent-e2', tA2.id, 's-A2'],
  ]) {
    db.prepare('INSERT INTO entity_turns(entity_id,turn_id,at,session_id) VALUES(?,?,?,?)').run(entityId, turnId, now, sid)
  }
  for (const [episodeId, sid, turnId, summary] of [
    ['ep-e1', 's-A1', tA1.id, '项目甲评审采用方案一'],
    ['ep-e2', 's-A2', tA2.id, '项目乙评审采用方案二'],
  ]) {
    db.prepare(
      "INSERT INTO memory_episodes(id,session_id,at,summary,turn_ids,salience,terms,created_at,character_id) VALUES(?,?,?,?,?,0.8,'项目 评审 方案',?,'c-A')",
    ).run(episodeId, sid, now, summary, JSON.stringify([turnId]), now)
  }

  check('相似经历（同角色两个项目）：搜索都能找到原文，但各自身份/来源正确', () => {
    const result = memory.recallSearch({ sessionId: 's-A1', query: '评审 最终决定', limit: 10 })
    assert.equal(result.ok, true)
    assert.ok(result.evidence.some((item) => item.id === tA1.id))
    assert.ok(result.evidence.some((item) => item.id === tA2.id))
    assert.equal(result.evidence.find((item) => item.id === tA1.id).originalText.user.includes('项目甲'), true)
    assert.equal(result.evidence.find((item) => item.id === tA2.id).originalText.user.includes('项目乙'), true)
  })

  check('相似经历不混淆：按项目甲实体/Episode 展开只返回甲的来源，不混入乙', () => {
    const entity = memory.recallExpand({ sessionId: 's-A1', kind: 'entity', id: 'ent-e1', limit: 20 })
    assert.equal(entity.ok, true)
    assert.ok(entity.evidence.some((item) => item.id === 'ef-e1'))
    assert.ok(!entity.evidence.some((item) => item.id === 'ef-e2'))
    assert.ok(entity.evidence.some((item) => item.kind === 'turn' && item.id === tA1.id))
    assert.ok(!entity.evidence.some((item) => item.kind === 'turn' && item.id === tA2.id))
    const episode = memory.recallExpand({ sessionId: 's-A2', kind: 'episode', id: 'ep-e2', limit: 20 })
    assert.equal(episode.ok, true)
    const ep = episode.evidence.find((item) => item.kind === 'episode')
    assert.deepEqual(ep.sourceTurnIds, [tA2.id])
    assert.ok(!episode.evidence.some((item) => item.kind === 'turn' && item.id === tA1.id))
  })

  check('角色隔离：B 查询不到 A 的相似原文，B 展开 A 的实体/Episode 返回 character-mismatch', () => {
    const searchB = memory.recallSearch({ sessionId: 's-B1', query: '评审 最终决定', limit: 10 })
    assert.equal(searchB.ok, true)
    assert.ok(searchB.evidence.every((item) => item.characterId === 'c-B'))
    assert.ok(!searchB.evidence.some((item) => item.id === tA1.id || item.id === tA2.id))
    for (const kind of ['entity', 'episode']) {
      const result = memory.recallExpand({ sessionId: 's-B1', kind, id: kind === 'entity' ? 'ent-e1' : 'ep-e1' })
      assert.equal(result.ok, false)
      assert.equal(result.reason, 'character-mismatch')
    }
    assert.equal(memory.recallTurn(tA1.id, { sessionId: 's-B1' }).reason, 'character-mismatch')
  })

  // ── 角色 c-B：写入大历史原文，重建索引 + 查询性能/查询计划 ────────────────
  const LARGE = 2000
  const insert = db.prepare(
    'INSERT INTO memory_turns(id, session_id, seq, at, user_text, assistant_text, character_id) VALUES(?, ?, ?, ?, ?, ?, ?)',
  )
  memory.handle().transaction(() => {
    for (let i = 0; i < LARGE; i += 1) {
      insert.run(
        `turn-perf-${i}`,
        's-Bperf',
        1000 + i,
        new Date(Date.UTC(2026, 0, 1, 0, 0, i % 60)).toISOString(),
        `性能测试主题 第 ${i} 条 perf${i} 的原文内容`,
        `用于性能验证的回复 ${i}`,
        'c-B',
      )
    }
  })

  check('大历史索引：只重建索引后所有轮次可查；原文表无变化；索引使用索引查询计划', () => {
    const dbBefore = db
      .prepare("SELECT COUNT(*) AS c, COALESCE(SUM(LENGTH(user_text)),0) AS len FROM memory_turns WHERE character_id = 'c-B'")
      .get()
    let start = process.hrtime.bigint()
    const rebuilt = memory.recallRebuildIndex('c-B')
    const rebuildMs = ms(start)
    assert.ok(rebuilt >= LARGE)
    const stats = memory.recallIndexStats('c-B')
    assert.ok(stats.indexedTurns >= LARGE)
    const dbAfter = db
      .prepare("SELECT COUNT(*) AS c, COALESCE(SUM(LENGTH(user_text)),0) AS len FROM memory_turns WHERE character_id = 'c-B'")
      .get()
    assert.deepEqual(dbAfter, dbBefore)
    const plan = db
      .prepare(
        `EXPLAIN QUERY PLAN SELECT source_id, COUNT(DISTINCT term) AS hits
           FROM memory_search_terms
          WHERE character_id = ? AND source_type = 'turn' AND term IN (?, ?)
          GROUP BY source_id`,
      )
      .all('c-B', '性能', '测试')
      .map((row) => row.detail)
      .join(' | ')
    console.log(`[benchmark] rebuild=${LARGE}+ turns in ${rebuildMs.toFixed(2)} ms; plan=${plan}`)
    assert.ok(/USING (COVERING )?INDEX/.test(plan), `查询未走索引：${plan}`)
  })

  check('大历史搜索：索引词项查询在合理时间内完成且可继续翻页；原文精确 token 可定位', () => {
    let start = process.hrtime.bigint()
    const result = memory.recallSearch({ sessionId: 's-Bperf', query: '性能测试主题', limit: 5 })
    const searchMs = ms(start)
    assert.equal(result.ok, true)
    assert.equal(result.evidence.length, 5)
    assert.ok(result.total >= LARGE)
    assert.equal(result.hasMore, true)
    assert.ok(typeof result.nextCursor === 'string')
    const page2 = memory.recallSearch({ sessionId: 's-Bperf', query: '性能测试主题', limit: 5, cursor: result.nextCursor })
    assert.equal(page2.evidence.length, 5)
    assert.equal(new Set([...result.evidence, ...page2.evidence].map((item) => item.id)).size, 10)
    let start2 = process.hrtime.bigint()
    const exact = memory.recallSearch({ sessionId: 's-Bperf', query: 'perf1999', limit: 5 })
    const exactMs = ms(start2)
    assert.equal(exact.ok, true)
    assert.equal(exact.evidence.filter((item) => item.id === 'turn-perf-1999').length, 1)
    assert.equal(exact.evidence.find((item) => item.id === 'turn-perf-1999').originalText.user.includes('perf1999'), true)
    console.log(`[benchmark] search=${searchMs.toFixed(2)} ms (limit 5, total ${result.total}); exact=${exactMs.toFixed(2)} ms`)
    assert.ok(searchMs < 1500, `搜索耗时过高：${searchMs} ms`)
  })

  check('索引缺失行可自动补建/重建，原文仍完整；无证据与缺失明确失败', () => {
    db.prepare("DELETE FROM memory_search_terms WHERE source_id = 'turn-perf-1999'").run()
    const find = memory.recallSearch({ sessionId: 's-Bperf', query: 'perf1999', limit: 5 })
    assert.equal(find.ok, true)
    assert.equal(find.evidence.some((item) => item.id === 'turn-perf-1999'), true)
    const originalCount = db.prepare("SELECT COUNT(*) AS c FROM memory_turns WHERE character_id = 'c-B'").get().c
    const again = memory.recallRebuildIndex('c-B')
    assert.ok(again >= LARGE)
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM memory_turns WHERE character_id = 'c-B'").get().c, originalCount)
    const none = memory.recallSearch({ sessionId: 's-Bperf', query: 'qzxwv-not-found-98765', limit: 5 })
    assert.equal(none.ok, false)
    assert.equal(none.reason, 'no-evidence')
    const missing = memory.recallTurn('turn-does-not-exist', { sessionId: 's-Bperf' })
    assert.equal(missing.ok, false)
    assert.equal(missing.reason, 'source-missing')
    const bad = memory.recallExpand({ sessionId: 's-Bperf', kind: 'unsupported', id: 'x' })
    assert.equal(bad.ok, false)
    assert.equal(bad.reason, 'unsupported-expand-kind')
  })

  check('召回缓存按角色复用且返回副本：调用方修改结果不污染缓存，另一角色不复用', () => {
    const before = memory.recallIndexStats('c-B').cacheHits
    const first = memory.recallSearch({ sessionId: 's-Bperf', query: '性能测试主题', limit: 5 })
    const second = memory.recallSearch({ sessionId: 's-Bperf', query: '性能测试主题', limit: 5 })
    const after = memory.recallIndexStats('c-B').cacheHits
    assert.equal(first.ok, true)
    assert.equal(second.ok, true)
    assert.ok(after > before, '第二次同角色同查询应命中角色作用域缓存')
    second.evidence[0].user = 'CALLER-MUTATED'
    const third = memory.recallSearch({ sessionId: 's-Bperf', query: '性能测试主题', limit: 5 })
    assert.notEqual(third.evidence[0].user, 'CALLER-MUTATED')
    // 另一角色即使同 query 也不能命中 c-B 的缓存（A 数据无该主题）。
    const otherRole = memory.recallSearch({ sessionId: 's-A1', query: '性能测试主题', limit: 5 })
    if (otherRole.ok) {
      assert.ok(otherRole.evidence.every((item) => item.characterId === 'c-A'))
      assert.ok(!otherRole.evidence.some((item) => item.id.startsWith('turn-perf-')))
    } else {
      assert.equal(otherRole.reason, 'no-evidence')
    }
  })

  check('索引整表损坏：搜索明确报错，recallRebuildIndex 仅重建索引后原文不变且恢复可查', () => {
    const before = db
      .prepare("SELECT COUNT(*) AS c, COALESCE(SUM(LENGTH(user_text)),0) AS len FROM memory_turns WHERE character_id = 'c-B'")
      .get()
    db.exec('DROP TABLE memory_search_terms')
    const broken = memory.recallSearch({ sessionId: 's-Bperf', query: 'perf1998', limit: 5 })
    assert.equal(broken.ok, false)
    assert.equal(broken.reason, 'index-or-query-failed')
    const rebuilt = memory.recallRebuildIndex('c-B')
    assert.ok(rebuilt >= LARGE)
    const after = db
      .prepare("SELECT COUNT(*) AS c, COALESCE(SUM(LENGTH(user_text)),0) AS len FROM memory_turns WHERE character_id = 'c-B'")
      .get()
    assert.deepEqual(after, before)
    const restored = memory.recallSearch({ sessionId: 's-Bperf', query: 'perf1998', limit: 5 })
    assert.equal(restored.ok, true)
    assert.equal(restored.evidence.some((item) => item.id === 'turn-perf-1998'), true)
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
