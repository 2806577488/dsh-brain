/**
 * Phase 3 回归：公开知识存储（`src/public-knowledge.js`）。
 *
 *   node test/phase3-public.test.mjs
 *
 * 覆盖：写入/读取、域隔离、停用不可读、provenance 保留、空白/超长内容拒绝、幂等 upsert、
 * query 过滤、系统视图、以及"公共知识不冒充角色记忆（不写 observations/beliefs）"。
 * 末尾跑一次小基准（1000 条），耗时写进 `docs/PHASE3-performance.md`。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'

import { acquireDatabase, closeAllDatabases } from '../src/db.js'
import {
  PUBLIC_KNOWLEDGE_LIMITS,
  createPublicKnowledgeStore,
  normalizePublicDomainKey,
} from '../src/public-knowledge.js'

let passed = 0
function check(name, fn) {
  fn()
  passed += 1
  console.log(`ok ${passed} - ${name}`)
}

/** 可控时钟：每次 now() 前进 1 秒，用来断言 created_at / updated_at 的变化。 */
function createClock(startMs = Date.UTC(2026, 0, 1, 0, 0, 0)) {
  let tick = 0
  return () => new Date(startMs + tick++ * 1000).toISOString()
}

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-brain-phase3-public-'))
const logs = []
const log = (name, payload) => logs.push({ name, payload })
const handle = acquireDatabase({ dbFile: path.join(ROOT, 'brain.db'), dataDir: ROOT, log })
const now = createClock()
const store = createPublicKnowledgeStore({ db: handle, log, now })

/** 直接查库行数（绕过读取侧的 active 过滤，用来验证"软删除但仍保留"）。 */
const countRows = (domain) => {
  const row = handle.db.prepare('SELECT COUNT(*) AS c FROM public_knowledge WHERE domain_key = ?').get(domain)
  return Number(row?.c) || 0
}

try {
  check('写入后可读，字段完整且 active', () => {
    const saved = store.upsert({
      domainKey: 'medical.guideline',
      title: '成人基础生命支持要点',
      content: '按压深度 5-6 cm，频率 100-120 次/分，每 2 分钟换人。',
      provenance: { source: 'AHA-2020', curator: 'kb-import' },
    })
    assert.ok(saved && typeof saved.id === 'string' && saved.id.startsWith('pk-'))
    assert.equal(saved.domainKey, 'medical.guideline')
    assert.equal(saved.status, 'active')
    assert.equal(saved.active, true)
    assert.match(saved.createdAt, /^\d{4}-\d{2}-\d{2}T/u)

    const read = store.get(saved.id, { domainKey: 'medical.guideline' })
    assert.deepEqual(read, saved)
    // 域键归一化：大小写/首尾空白不影响读取。
    assert.deepEqual(store.get(saved.id, { domainKey: '  MEDICAL.Guideline ' }), saved)
  })

  check('域过滤：同标题跨域各自独立，跨域读取/列出不可见', () => {
    const a = store.upsert({ domainKey: 'domain.a', title: '共同的标题', content: 'A 域内容' })
    const b = store.upsert({ domainKey: 'domain.b', title: '共同的标题', content: 'B 域内容' })
    assert.ok(a && b)
    assert.notEqual(a.id, b.id)
    assert.equal(store.get(a.id, { domainKey: 'domain.b' }), null)
    assert.deepEqual(
      store.list({ domainKey: 'domain.a' }).map((item) => item.content),
      ['A 域内容'],
    )
    assert.deepEqual(
      store.list({ domainKey: 'domain.b' }).map((item) => item.content),
      ['B 域内容'],
    )
    // 不存在的域返回空数组，不报错也不回退到其它域。
    assert.deepEqual(store.list({ domainKey: 'domain.missing' }), [])
  })

  check('读取必须显式带域（fail-closed）：缺域/非法域一律不返回', () => {
    const saved = store.upsert({ domainKey: 'domain.c', title: '需要显式域', content: '内容' })
    assert.ok(saved)
    assert.equal(store.get(saved.id), null)
    assert.equal(store.get(saved.id, {}), null)
    assert.equal(store.get(saved.id, { domainKey: '   ' }), null)
    assert.equal(store.get(saved.id, { domainKey: 'bad domain!' }), null)
    assert.deepEqual(store.list({}), [])
    assert.deepEqual(store.list(), [])
    assert.deepEqual(store.list({ domainKey: 'bad/domain' }), [])
    // 非法域键在写入侧就拒绝。
    assert.equal(store.upsert({ domainKey: 'bad domain!', title: 't', content: 'c' }), null)
    assert.equal(normalizePublicDomainKey(' Medical.Guideline '), 'medical.guideline')
    assert.equal(normalizePublicDomainKey('中文域'), '')
  })

  check('停用后不可读，行保留用于审计，重复停用幂等', () => {
    const saved = store.upsert({ domainKey: 'domain.d', title: '将被停用', content: '原始内容' })
    assert.ok(saved)
    const deactivated = store.deactivate(saved.id, { domainKey: 'domain.d', reason: '过期指南' })
    assert.ok(deactivated)
    assert.equal(deactivated.id, saved.id)
    assert.equal(deactivated.status, 'deactivated')
    assert.equal(deactivated.active, false)
    // 读取侧彻底不可见（get / list / query 都不返回）。
    assert.equal(store.get(saved.id, { domainKey: 'domain.d' }), null)
    assert.deepEqual(store.list({ domainKey: 'domain.d' }), [])
    assert.deepEqual(store.list({ domainKey: 'domain.d', query: '旧' }), [])
    // 软删除：行仍在库里，内容未被清空。
    assert.equal(countRows('domain.d'), 1)
    // 再次停用无副作用（返回 null，行仍为 deactivated）。
    assert.equal(store.deactivate(saved.id, { domainKey: 'domain.d' }), null)
    assert.equal(countRows('domain.d'), 1)
    // 停用必须带正确的域，跨域停用被拒绝。
    const other = store.upsert({ domainKey: 'domain.d2', title: '另一个域', content: '内容' })
    assert.equal(store.deactivate(other.id, { domainKey: 'domain.d' }), null)
    assert.deepEqual(store.get(other.id, { domainKey: 'domain.d2' }), other)
  })

  check('provenance 保留：对象原样回读，JSON 字符串被解析，重复写入更新来源', () => {
    const saved = store.upsert({
      domainKey: 'domain.prov',
      title: '带来源的条目',
      content: '内容一',
      provenance: { source: 'WHO-2024', ref: '§3.2', importedAt: '2026-01-01' },
    })
    assert.deepEqual(saved.provenance, { source: 'WHO-2024', ref: '§3.2', importedAt: '2026-01-01' })
    assert.deepEqual(store.get(saved.id, { domainKey: 'domain.prov' }).provenance, saved.provenance)

    const viaJson = store.upsert({
      domainKey: 'domain.prov',
      title: 'JSON 来源条目',
      content: '内容二',
      provenance: '{"source":"manual","editor":"u1"}',
    })
    assert.deepEqual(viaJson.provenance, { source: 'manual', editor: 'u1' })

    const updated = store.upsert({
      domainKey: 'domain.prov',
      title: '带来源的条目',
      content: '内容一（修订）',
      provenance: { source: 'WHO-2025', ref: '§4.1' },
    })
    assert.equal(updated.id, saved.id)
    assert.deepEqual(updated.provenance, { source: 'WHO-2025', ref: '§4.1' })
    assert.deepEqual(store.get(saved.id, { domainKey: 'domain.prov' }).provenance, { source: 'WHO-2025', ref: '§4.1' })
  })

  check('空白/超长内容拒绝，且不落库', () => {
    const before = countRows('domain.reject')
    const cases = [
      { domainKey: '', title: 't', content: 'c' },
      { domainKey: 'domain.reject', title: '   ', content: 'c' },
      { domainKey: 'domain.reject', title: 't', content: '  \n\t ' },
      { domainKey: 'domain.reject', title: 'x'.repeat(PUBLIC_KNOWLEDGE_LIMITS.title + 1), content: 'c' },
      { domainKey: 'domain.reject', title: 't', content: 'x'.repeat(PUBLIC_KNOWLEDGE_LIMITS.content + 1) },
      { domainKey: 'domain.reject', title: 't', content: 'c', provenance: ['array', 'not', 'object'] },
      { domainKey: 'domain.reject', title: 't', content: 'c', provenance: '{not-json' },
      { domainKey: 'domain.reject', title: 't', content: 'c', provenance: { blob: 'x'.repeat(PUBLIC_KNOWLEDGE_LIMITS.provenance) } },
    ]
    for (const input of cases) {
      assert.equal(store.upsert(input), null, `应拒绝：${JSON.stringify({ ...input, content: '...(略)' })}`)
    }
    assert.equal(countRows('domain.reject'), before)
    // 拒绝事件有日志（不含正文，便于审计）。
    assert.ok(logs.some((entry) => entry.name === 'public-knowledge-rejected'))
    // 边界值本身可写入（上限是允许的）。
    const atLimit = store.upsert({
      domainKey: 'domain.reject',
      title: 'y'.repeat(PUBLIC_KNOWLEDGE_LIMITS.title),
      content: 'z'.repeat(PUBLIC_KNOWLEDGE_LIMITS.content),
    })
    assert.ok(atLimit)
    assert.equal(countRows('domain.reject'), before + 1)
  })

  check('幂等 upsert：同域同标题只一行，id/created_at 不变，updated_at 前进', () => {
    const first = store.upsert({
      domainKey: 'domain.idem',
      title: '幂等条目',
      content: '第一版',
      provenance: { revision: 1 },
    })
    const second = store.upsert({
      domainKey: 'domain.idem',
      title: ' 幂等条目 ', // 首尾空白与标题归一化后是同一键
      content: '第二版',
      provenance: { revision: 2 },
    })
    assert.equal(second.id, first.id)
    assert.equal(second.content, '第二版')
    assert.equal(second.createdAt, first.createdAt)
    assert.ok(Date.parse(second.updatedAt) > Date.parse(first.updatedAt))
    assert.equal(countRows('domain.idem'), 1)
    assert.deepEqual(
      store.list({ domainKey: 'domain.idem' }).map((item) => item.id),
      [first.id],
    )
  })

  check('query 过滤：命中标题与正文，通配符按字面处理', () => {
    store.upsert({ domainKey: 'domain.q', title: 'Cardiac Arrest Protocol', content: '按压频率 100-120 次/分' })
    store.upsert({ domainKey: 'domain.q', title: '儿科发热', content: '体温 38.5 以上需观察' })
    store.upsert({ domainKey: 'domain.q', title: '含百分号 100%', content: '百分号字面' })

    assert.deepEqual(
      store.list({ domainKey: 'domain.q', query: 'cpr' }).map((item) => item.title),
      [],
    )
    assert.deepEqual(
      store.list({ domainKey: 'domain.q', query: 'cardiac' }).map((item) => item.title),
      ['Cardiac Arrest Protocol'],
    )
    assert.deepEqual(
      store.list({ domainKey: 'domain.q', query: '38.5' }).map((item) => item.title),
      ['儿科发热'],
    )
    assert.deepEqual(store.list({ domainKey: 'domain.q', query: '不存在的关键词' }), [])
    // `%` 必须转义成字面量：否则会匹配全部条目。
    assert.deepEqual(
      store.list({ domainKey: 'domain.q', query: '%' }).map((item) => item.title),
      ['含百分号 100%'],
    )
    // limit：非法/超限值夹回合法区间，结果不重复。
    const all = store.list({ domainKey: 'domain.q', limit: 2 })
    assert.equal(all.length, 2)
    assert.equal(store.list({ domainKey: 'domain.q', limit: -5 }).length, 3)
    assert.equal(store.list({ domainKey: 'domain.q', limit: 999999 }).length, 3)
  })

  check('系统视图只给域名与计数，不返回内容；公共知识不隶属角色、不复制观察/观点', () => {
    const domains = store.listDomains()
    assert.ok(domains.length >= 1)
    assert.ok(domains.every((item) => typeof item.domainKey === 'string' && Number.isInteger(item.count)))
    assert.ok(domains.every((item) => !('content' in item) && !('title' in item)))
    const domainQ = domains.find((item) => item.domainKey === 'domain.q')
    assert.equal(domainQ?.count, 3)
    // 停用的域不出现在系统视图里。
    assert.equal(domains.some((item) => item.domainKey === 'domain.d'), false)

    // 表结构：没有 character_id，公共知识不属于任何角色。
    const columns = handle.db
      .prepare('PRAGMA table_info(public_knowledge)')
      .all()
      .map((row) => row.name)
    for (const required of [
      'id',
      'domain_key',
      'title',
      'content',
      'provenance',
      'status',
      'active',
      'created_at',
      'updated_at',
    ]) {
      assert.ok(columns.includes(required), `缺少列 ${required}`)
    }
    assert.equal(columns.includes('character_id'), false)
    // 写公共知识不产生 Observation / Belief（不复制角色私有认知）。
    const observations = handle.db.prepare('SELECT COUNT(*) AS c FROM observations').get()
    const beliefs = handle.db.prepare('SELECT COUNT(*) AS c FROM beliefs').get()
    assert.equal(Number(observations.c), 0)
    assert.equal(Number(beliefs.c), 0)

    // 入参兼容：仓库惯例传原生 DatabaseSync（memory.js 的 `createXxxStore({ db: handle.db })`），
    // 传连接句柄也一样能读到同一份数据。
    const viaNative = createPublicKnowledgeStore({ db: handle.db, log })
    assert.equal(viaNative.list({ domainKey: 'domain.q' }).length, 3)
    const viaHandle = createPublicKnowledgeStore({ db: handle, log })
    assert.equal(viaHandle.list({ domainKey: 'domain.q' }).length, 3)
  })

  check('停用后重新 upsert 恢复为 active（幂等键不变，不新增行）', () => {
    const first = store.upsert({
      domainKey: 'domain.revive',
      title: '会复活的条目',
      content: '第一版',
      provenance: { rev: 1 },
    })
    assert.ok(first)
    assert.ok(store.deactivate(first.id, { domainKey: 'domain.revive' }))
    assert.equal(store.get(first.id, { domainKey: 'domain.revive' }), null)

    const revived = store.upsert({
      domainKey: 'domain.revive',
      title: '会复活的条目',
      content: '第二版',
      provenance: { rev: 2 },
    })
    assert.equal(revived.id, first.id)
    assert.equal(revived.status, 'active')
    assert.equal(revived.active, true)
    assert.equal(revived.content, '第二版')
    assert.equal(store.get(first.id, { domainKey: 'domain.revive' }).content, '第二版')
    assert.equal(countRows('domain.revive'), 1)
  })

  // ── 小基准（结果写进 docs/PHASE3-performance.md） ─────────────────────────────
  const N = 1000
  const benchStore = createPublicKnowledgeStore({ db: handle, log })
  const benchDomain = `bench.knowledge`
  const benchmark = (label, fn, times) => {
    const started = performance.now()
    const value = fn()
    return { label, times, ms: Number((performance.now() - started).toFixed(2)), value }
  }

  const upserted = []
  const write = benchmark('upsert x1000（逐条自动提交）', () => {
    for (let index = 0; index < N; index += 1) {
      const record = benchStore.upsert({
        domainKey: benchDomain,
        title: `公开知识条目 ${index}`,
        content: `这是第 ${index} 条公开知识，主题分组 ${index % 10}，检索关键词 keyword${index % 10}。`.repeat(2),
        provenance: { source: 'bench', index },
      })
      if (record) upserted.push(record.id)
    }
    return upserted.length
  }, N)

  const reads = benchmark('get x1000（按域 + id）', () => {
    let hit = 0
    for (const id of upserted) {
      if (benchStore.get(id, { domainKey: benchDomain })) hit += 1
    }
    return hit
  }, N)

  const listFull = benchmark('list x20（域内全量，默认 limit 50）', () => {
    let total = 0
    for (let index = 0; index < 20; index += 1) total += benchStore.list({ domainKey: benchDomain }).length
    return total
  }, 20)

  const listQuery = benchmark('list x100（query 关键词命中）', () => {
    let total = 0
    for (let index = 0; index < 100; index += 1) {
      total += benchStore.list({ domainKey: benchDomain, query: `keyword${index % 10}` }).length
    }
    return total
  }, 100)

  assert.equal(write.value, N)
  assert.equal(reads.value, N)
  assert.ok(listFull.value > 0 && listQuery.value > 0)

  const benchRows = [write, reads, listFull, listQuery].map((item) => ({
    label: item.label,
    times: item.times,
    ms: item.ms,
    perOpMs: Number((item.ms / item.times).toFixed(4)),
    total: item.value,
  }))
  console.log(`\nbench ${JSON.stringify({ node: process.version, rows: N, domain: benchDomain, cases: benchRows })}`)

  console.log(`\n${passed} passed (public knowledge)`)
} finally {
  closeAllDatabases()
  fs.rmSync(ROOT, { recursive: true, force: true })
}
