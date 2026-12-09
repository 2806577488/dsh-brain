/**
 * v2.3.4 回归：心智回路 P0a（置信度 + 来源 + 元认知 + 可解释日志）。
 *
 *   node test/confidence.test.mjs
 *
 * 要证明的事：
 *   1. schema 8 → 9：`memory_facts` 补三列（source_kind / n_plus / n_minus），旧行默认
 *      `consolidated / 0 / 0`，conf = 0.5（未知，不假装有数字）；
 *   2. `conf = (n_plus+1)/(n_plus+n_minus+2)`，`used/ignored` 不进 conf；
 *   3. 规则抽取 → `user_said`；LLM 补充 → `inferred`；手工 upsert 默认 `user_said`；
 *   4. 注入措辞：`conf < 0.4` →「（没把握）」、`inferred` →「（推测）」、两者只加一个；
 *   5. 元认知：有低置信/推测事实被注入时，尾部（收尾提示之前）加一句"没把握/是猜的"；
 *   6. 确认/否定：句首短确认词 `n_plus+1`，否定词 `n_minus+1` 且 weight −0.05（下限 0.05）；
 *   7. explain：`debugSection:true` 时 `sectionText` 写 `recall-explain`，每条含
 *      id / kind / score(或分项) / conf / sourceKind。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { DatabaseSync } from 'node:sqlite'

import { buildContextText, factWording } from '../src/context.js'
import { closeAllDatabases } from '../src/db.js'
import { detectFactFeedback, factConfidence } from '../src/memory.js'
import * as memoryPlugin from '../src/plugins/memory.js'
import * as contextPlugin from '../src/plugins/context.js'

let passed = 0
function check(name, fn) {
  fn()
  passed += 1
  console.log(`ok ${passed} - ${name}`)
}

/** 极简假 Cordis ctx（与其它回归测试同构）。 */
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
          /* 与真实事件总线一致：监听器抛错被包含 */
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

/** 发一条用户消息（只走会话事件，不写任何会话数据）。 */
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

/** 读 brain.log 里的所有 JSONL 事件。 */
function readLog(dir) {
  const file = path.join(dir, 'brain.log')
  if (!fs.existsSync(file)) return []
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => {
      try {
        return JSON.parse(line)
      } catch {
        return null
      }
    })
    .filter((entry) => entry !== null)
}

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-brain-confidence-'))
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

try {
  // -------------------------------------------------------------------------
  // 1. schema 9：三列 + 版本号
  // -------------------------------------------------------------------------
  const liveDir = path.join(ROOT, 'live')
  const liveCtx = boot({ dir: liveDir })
  const memory = liveCtx.get('brainMemory')
  const handle = memory.handle()
  check('schema 13：meta / user_version / 三列都在', () => {
    const version = handle.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()?.value
    assert.equal(version, '13', `meta.schema_version=${version}`)
    assert.equal(handle.prepare('PRAGMA user_version').get()?.user_version, 13)
    const columns = handle.prepare('PRAGMA table_info(memory_facts)').all().map((row) => row.name)
    for (const column of ['source_kind', 'n_plus', 'n_minus']) {
      assert.ok(columns.includes(column), `memory_facts 缺列 ${column}`)
    }
  })

  // -------------------------------------------------------------------------
  // 2. 旧库（schema 8，v2.3.2 形状）迁移：默认 consolidated / 0 / 0 → conf 0.5
  // -------------------------------------------------------------------------
  const legacyDir = path.join(ROOT, 'legacy')
  fs.mkdirSync(legacyDir, { recursive: true })
  {
    const legacy = new DatabaseSync(path.join(legacyDir, 'brain.db'))
    legacy.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)')
    legacy.exec("INSERT INTO meta(key, value) VALUES('schema_version', '8')")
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
      scope_kind TEXT NOT NULL DEFAULT 'global',
      scope_id TEXT NOT NULL DEFAULT '',
      source_session TEXT,
      UNIQUE(side, scope_kind, scope_id, norm)
    )`)
    legacy
      .prepare(
        `INSERT INTO memory_facts(id, side, text, norm, kind, weight, hits, created_at, last_seen_at, scope_kind, scope_id, source_session)
         VALUES('fact-legacy', 'user', '用户在准备季度报告', '用户在准备季度报告', 'project', 0.8, 3,
                '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z', 'global', '', NULL)`,
      )
      .run()
    legacy.exec('PRAGMA user_version = 8')
    legacy.close()
  }
  const legacyCtx = boot({ dir: legacyDir, disableContext: true })
  const legacyMemory = legacyCtx.get('brainMemory')
  check('schema 8 → 10 迁移：旧事实默认 consolidated / 0 / 0 / conf 0.5', () => {
    const rows = legacyMemory.facts('user')
    assert.equal(rows.length, 1)
    assert.equal(rows[0].sourceKind, 'consolidated', `sourceKind=${rows[0].sourceKind}`)
    assert.equal(rows[0].nPlus, 0)
    assert.equal(rows[0].nMinus, 0)
    assert.equal(rows[0].conf, 0.5, `conf=${rows[0].conf}`)
    assert.equal(
      legacyMemory.handle().prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()?.value,
      '13',
    )
  })
  legacyCtx.disposeAll()

  // -------------------------------------------------------------------------
  // 3. conf 公式
  // -------------------------------------------------------------------------
  check('conf = (n_plus+1)/(n_plus+n_minus+2)，保留 3 位', () => {
    assert.equal(factConfidence(0, 0), 0.5)
    assert.equal(factConfidence(1, 0), 0.667)
    assert.equal(factConfidence(2, 1), 0.6)
    assert.equal(factConfidence(0, 1), 0.333)
    assert.equal(factConfidence(9, 0), 0.909)
  })

  // -------------------------------------------------------------------------
  // 4. 写入来源：规则 → user_said；LLM 补充 → inferred；upsert 默认 user_said
  // -------------------------------------------------------------------------
  memory.applyFacts([{ user: '我叫小林', assistant: '你好', sessionId: 'sess-a' }], undefined)
  check('规则抽取的事实 → sourceKind user_said', () => {
    const fact = memory.facts('user').find((row) => row.text.includes('小林'))
    assert.ok(fact !== undefined, '规则事实没写入')
    assert.equal(fact.sourceKind, 'user_said')
  })
  memory.applyFacts(
    [{ user: '我在准备季度报告', assistant: '好的', sessionId: 'sess-a' }],
    { user: [{ text: '用户季度考核压力大', kind: 'profile' }] },
  )
  check('LLM 补充的事实 → sourceKind inferred', () => {
    const fact = memory.facts('user').find((row) => row.text.includes('季度考核'))
    assert.ok(fact !== undefined, 'LLM 事实没写入')
    assert.equal(fact.sourceKind, 'inferred')
    assert.equal(fact.conf, 0.5)
  })
  check('upsertFact 默认 user_said，可显式传 inferred', () => {
    const manual = memory.upsertFact({ side: 'user', text: '用户对青霉素过敏', kind: 'other' })
    assert.equal(manual.fact.sourceKind, 'user_said', `默认来源=${manual.fact.sourceKind}`)
    const hinted = memory.upsertFact({
      side: 'user',
      text: '用户可能对花粉过敏',
      kind: 'other',
      sourceKind: 'inferred',
    })
    assert.equal(hinted.fact.sourceKind, 'inferred')
    const legacy = memory.upsertFact({ side: 'user', text: '用户以前住城东', kind: 'other', sourceKind: 'consolidated' })
    assert.equal(legacy.fact.sourceKind, 'consolidated')
  })

  // -------------------------------------------------------------------------
  // 5. confirmFact / confidenceOf：±1、否定降权、下限 0.05
  // -------------------------------------------------------------------------
  const allergyId = memory.facts('user').find((row) => row.text.includes('青霉素')).id
  check('confirmFact(+1)：n_plus +1、conf 上升', () => {
    const before = memory.confidenceOf(allergyId)
    assert.equal(before.conf, 0.5)
    const after = memory.confirmFact(allergyId, { delta: 1 })
    assert.equal(after.nPlus, 1)
    assert.equal(after.nMinus, 0)
    assert.equal(after.conf, 0.667)
  })
  check('confirmFact(-1)：n_minus +1、conf 下降、weight −0.05', () => {
    const before = memory.confidenceOf(allergyId)
    const after = memory.confirmFact(allergyId, { delta: -1 })
    assert.equal(after.nMinus, 1)
    assert.equal(after.conf, 0.5)
    assert.ok(Math.abs(after.weight - (before.weight - 0.05)) < 1e-9, `weight ${before.weight} → ${after.weight}`)
  })
  check('confirmFact(-1) 的 weight 下限 0.05', () => {
    const id = memory.upsertFact({ side: 'user', text: '用户喜欢喝淡茶', kind: 'preference', weight: 0.07 }).fact.id
    memory.confirmFact(id, { delta: -1 })
    const info = memory.confidenceOf(id)
    assert.ok(info.weight >= 0.05 - 1e-9, `weight=${info.weight}`)
    assert.equal(info.nMinus, 1)
  })
  check('confidenceOf 返回 conf / sourceKind / nPlus / nMinus', () => {
    const info = memory.confidenceOf(allergyId)
    assert.deepEqual(
      { conf: info.conf, sourceKind: info.sourceKind, nPlus: info.nPlus, nMinus: info.nMinus },
      { conf: 0.5, sourceKind: 'user_said', nPlus: 1, nMinus: 1 },
    )
    assert.equal(memory.confidenceOf('fact-not-exist'), null)
  })

  // -------------------------------------------------------------------------
  // 6. 确认/否定词检测（纯函数；句首 + 标点边界，不误伤）
  // -------------------------------------------------------------------------
  check('detectFactFeedback：确认词 / 否定词 / 不误伤', () => {
    for (const text of ['对', '对，就是这样', '对的', '对的呢', '是的。', '没错']) {
      assert.equal(detectFactFeedback(text), 'confirm', `「${text}」应为 confirm`)
    }
    for (const text of ['不对', '不是', '不是这样', '错了', '你记错了！']) {
      assert.equal(detectFactFeedback(text), 'deny', `「${text}」应为 deny`)
    }
    for (const text of ['对不起，我想问别的', '对不对？', '今天天气不错', '对你说的那个事', '']) {
      assert.equal(detectFactFeedback(text), null, `「${text}」不该被当成反馈`)
    }
  })

  // -------------------------------------------------------------------------
  // 7. 注入措辞（纯函数 + buildContextText）
  // -------------------------------------------------------------------------
  check('factWording：低置信 / 推测 / 两者只加一个 / 高置信不加', () => {
    assert.equal(factWording({ conf: 0.2, sourceKind: 'user_said' }), '（没把握）')
    assert.equal(factWording({ conf: 0.5, sourceKind: 'inferred' }), '（推测）')
    assert.equal(factWording({ conf: 0.2, sourceKind: 'inferred' }), '（没把握，推测）')
    assert.equal(factWording({ conf: 0.9, sourceKind: 'user_said' }), '')
    assert.equal(factWording({ conf: 0.5, sourceKind: 'consolidated' }), '')
  })

  const stubMemory = (facts) => ({
    factsForPrompt: () => facts,
    summaries: () => ({ user: { text: '', chars: 0 }, self: { text: '', chars: 0 } }),
    profile: () => ({ userName: null }),
  })
  const baseConfig = { maxChars: 1800, factLimit: 6, includeUser: true, includeSelf: true }
  check('注入：conf<0.4 →（没把握），inferred →（推测）', () => {
    const lowText = buildContextText({
      config: baseConfig,
      memory: stubMemory([{ id: 'f-low', text: '用户对青霉素过敏', kind: 'profile', weight: 0.5, conf: 0.2, sourceKind: 'user_said' }]),
      userText: '',
    }).text
    assert.ok(lowText.includes('（没把握）用户对青霉素过敏'), lowText)
    const inferredText = buildContextText({
      config: baseConfig,
      memory: stubMemory([{ id: 'f-inf', text: '用户可能对花粉过敏', kind: 'profile', weight: 0.5, conf: 0.5, sourceKind: 'inferred' }]),
      userText: '',
    }).text
    assert.ok(inferredText.includes('（推测）用户可能对花粉过敏'), inferredText)
    assert.equal(inferredText.includes('（没把握）'), false)
  })
  check('注入：两者都命中只加一个（没把握，推测）', () => {
    const text = buildContextText({
      config: baseConfig,
      memory: stubMemory([{ id: 'f-both', text: '用户可能住城东', kind: 'profile', weight: 0.5, conf: 0.2, sourceKind: 'inferred' }]),
      userText: '',
    }).text
    assert.ok(text.includes('（没把握，推测）用户可能住城东'), text)
    assert.equal(text.includes('（没把握）（推测）'), false)
  })
  check('注入：高置信 user_said 事实不加前缀（旧格式不变）', () => {
    const text = buildContextText({
      config: baseConfig,
      memory: stubMemory([{ id: 'f-high', text: '用户叫小林', kind: 'profile', weight: 0.9, conf: 0.95, sourceKind: 'user_said' }]),
      userText: '',
    }).text
    assert.ok(text.includes('- 用户叫小林'), text)
    assert.equal(text.includes('（没把握）'), false)
    assert.equal(text.includes('（推测）'), false)
  })

  // -------------------------------------------------------------------------
  // 8. 元认知短约束（只在注入段里有低置信/推测事实时出现，且在收尾提示之前）
  // -------------------------------------------------------------------------
  check('元认知：有低置信事实时尾部加「没把握/是猜的」，没有就不加', () => {
    const withLow = buildContextText({
      config: baseConfig,
      memory: stubMemory([{ id: 'f-low2', text: '用户对青霉素过敏', kind: 'profile', weight: 0.5, conf: 0.2, sourceKind: 'user_said' }]),
      userText: '',
    }).text
    assert.ok(withLow.includes('不确定的记忆要明说没把握/是猜的'), withLow)
    assert.ok(
      withLow.indexOf('不确定的记忆要明说没把握/是猜的') < withLow.indexOf('以上只是背景'),
      '元认知提示应在收尾提示之前',
    )
    const allHigh = buildContextText({
      config: baseConfig,
      memory: stubMemory([{ id: 'f-high2', text: '用户叫小林', kind: 'profile', weight: 0.9, conf: 0.95, sourceKind: 'user_said' }]),
      userText: '',
    }).text
    assert.equal(allHigh.includes('不确定的记忆要明说没把握/是猜的'), false)
  })
  check('元认知：只有推测事实（conf 0.5）也加提示', () => {
    const text = buildContextText({
      config: baseConfig,
      memory: stubMemory([{ id: 'f-inf2', text: '用户可能住城东', kind: 'profile', weight: 0.5, conf: 0.5, sourceKind: 'inferred' }]),
      userText: '',
    }).text
    assert.ok(text.includes('不确定的记忆要明说没把握/是猜的'), text)
  })

  // -------------------------------------------------------------------------
  // 9. 反馈接线：markFactsInjected → observeFactFeedback（confirm / deny / 清空）
  // -------------------------------------------------------------------------
  check('observeFactFeedback：确认词给上一轮注入的事实 +1，应用后清空', () => {
    const id = memory.upsertFact({ side: 'user', text: '用户养了一只猫叫团子', kind: 'other' }).fact.id
    memory.markFactsInjected([id])
    const confirmed = memory.observeFactFeedback('对，就是这样')
    assert.equal(confirmed.signal, 'confirm')
    assert.equal(confirmed.applied, 1)
    assert.equal(memory.confidenceOf(id).nPlus, 1)
    // 已经清空：再说一次「对」不会继续加（同一条事实不会被连点）。
    const again = memory.observeFactFeedback('对')
    assert.equal(again.applied, 0)
    assert.equal(memory.confidenceOf(id).nPlus, 1)
  })
  check('observeFactFeedback：否定词 n_minus+1 且 weight 下降', () => {
    const id = memory.upsertFact({ side: 'user', text: '用户在城东上班', kind: 'other', weight: 0.6 }).fact.id
    const before = memory.confidenceOf(id)
    memory.markFactsInjected([id])
    const denied = memory.observeFactFeedback('不对')
    assert.equal(denied.signal, 'deny')
    assert.equal(denied.applied, 1)
    const after = memory.confidenceOf(id)
    assert.equal(after.nMinus, 1)
    assert.ok(after.weight < before.weight, `weight ${before.weight} → ${after.weight}`)
  })

  // -------------------------------------------------------------------------
  // 10. 上下文服务：真实注入后记住 fact id，下一轮「对」→ n_plus +1
  // -------------------------------------------------------------------------
  check('上下文接线：sectionText 注入 → 下一轮用户「对」→ conf 计数', () => {
    const wired = boot({ dir: path.join(ROOT, 'wired') })
    const wiredMemory = wired.get('brainMemory')
    const wiredContext = wired.get('brainContext')
    const fact = wiredMemory.upsertFact({ side: 'user', text: '用户叫小林', kind: 'profile' }).fact
    const text = wiredContext.sectionText('sess-wired')
    assert.ok(text.includes('用户叫小林'), `注入文本没有事实：${text}`)
    emitUser(wired, 'sess-wired', '对', 10)
    assert.equal(wiredMemory.confidenceOf(fact.id).nPlus, 1)
    wired.disposeAll()
  })

  // -------------------------------------------------------------------------
  // 11. explain 日志：debugSection 时写 recall-explain，字段齐全
  // -------------------------------------------------------------------------
  const recallStub = () => {
    const now = new Date().toISOString()
    return {
      factsForPrompt: () => [],
      summaries: () => ({ user: { text: '', chars: 0 }, self: { text: '', chars: 0 } }),
      profile: () => ({ userName: null }),
      recallFeatureWeights: () => ({ relevance: 1, salience: 1, recency: 1, topic: 1, affection: 1 }),
      recallEpisodes: () => [
        {
          id: 'ep-1',
          at: now,
          summary: '你们之前聊到旁路插件与记忆层',
          terms: '旁路 插件',
          salience: 0.7,
          score: 0.71,
          relevance: 0.6,
          components: { relevance: 0.33, salience: 0.21, recency: 0.15 },
        },
      ],
      recallOriginals: () => [
        {
          id: 'turn-1',
          at: now,
          snippet: '我们说过旁路插件监听 8720 端口',
          terms: '旁路 插件',
          score: 0.62,
          relevance: 0.5,
          topicOverlap: 0.2,
          components: { relevance: 0.28, topic: 0.04, recency: 0.15 },
        },
      ],
    }
  }
  const recallConfig = { maxChars: 1800, factLimit: 0, recallLimit: 3, turnRecallLimit: 2 }
  check('explain：召回原文（episode/turn）也进 explain，带 score/components', () => {
    const result = buildContextText({ config: recallConfig, memory: recallStub(), userText: '旁路插件' })
    assert.ok(result.text.includes('旁路插件'), result.text)
    const episodeItem = result.stats.explain.find((item) => item.kind === 'episode')
    const turnItem = result.stats.explain.find((item) => item.kind === 'turn')
    assert.ok(episodeItem !== undefined, `explain 缺 episode：${JSON.stringify(result.stats.explain)}`)
    assert.ok(turnItem !== undefined, `explain 缺 turn：${JSON.stringify(result.stats.explain)}`)
    assert.equal(episodeItem.score, 0.71)
    assert.deepEqual(episodeItem.components, { relevance: 0.33, salience: 0.21, recency: 0.15 })
    assert.equal(turnItem.score, 0.62)
    assert.equal(turnItem.conf, null)
    assert.equal(turnItem.sourceKind, null)
  })
  check('explain：debugSection 时写 recall-explain（id/kind/score/conf/sourceKind）', () => {
    const explainDir = path.join(ROOT, 'explain')
    const explainCtx = boot({ dir: explainDir, context: { debugSection: true } })
    const explainMemory = explainCtx.get('brainMemory')
    const explainContext = explainCtx.get('brainContext')
    const fact = explainMemory.upsertFact({ side: 'user', text: '用户叫小林', kind: 'profile' }).fact
    explainContext.sectionText('sess-explain')
    const entries = readLog(explainDir).filter((entry) => entry.event === 'recall-explain')
    assert.ok(entries.length >= 1, '没有 recall-explain 日志')
    const items = entries[entries.length - 1].items ?? []
    const factItem = items.find((item) => item.id === fact.id)
    assert.ok(factItem !== undefined, `explain 里没有这条事实：${JSON.stringify(items)}`)
    assert.equal(factItem.kind, 'fact')
    assert.equal(factItem.conf, 0.5)
    assert.equal(factItem.sourceKind, 'user_said')
    assert.ok('score' in factItem, 'explain 条目缺 score 字段（可为 null）')
    assert.ok(items.every((item) => 'id' in item && 'kind' in item && 'score' in item && 'conf' in item && 'sourceKind' in item))
    explainCtx.disposeAll()
  })

  liveCtx.disposeAll()
} finally {
  closeAllDatabases()
  await wait(80)
  fs.rmSync(ROOT, { recursive: true, force: true })
}

console.log(`\n全部通过：${passed} 项`)
