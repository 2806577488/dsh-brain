/**
 * v2.3.6 回归：心智回路 P0.6（能力档案 K + 三级护栏 + 护栏日志，schema 11）。
 *
 *   node test/competence.test.mjs
 *
 * 要证明的事：
 *   1. schema 11：`user_competence` / `guardrail_log` 两表 + 索引；
 *   2. 证据公式：产出边际递减、确认/复用、纠正（权重 > 确认）、术语密度（启发式）、
 *      回退单次即扣、"坚持"最多 0.05、沉默不计分；
 *   3. `E = clamp(Σ, 0, 0.75)`；180 天半衰期；**证据不能把档位抬成专家**；
 *   4. 声明覆盖：用户显式改档赢，`auto` 回到证据档；
 *   5. 三级 tier 映射（novice→说明 / practitioner→提示 / expert→跟随）；
 *   6. **同一请求 expert / novice 下硬安全检查结果相同**（硬安全不随能力变）；
 *   7. 不可逆动作永远 `requiresConfirm`（与 tier 无关）；不提供"拒绝"档；
 *   8. 剂量上限/配伍禁忌/过敏禁忌的解析与命中；
 *   9. 每次 evaluate 落一行 `guardrail_log`；`/brain competence` 命令形状；
 *  10. 能力是**用户级**（切角色不影响能力档案）。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  EVIDENCE_CAP,
  combineLevel,
  emptyEvidenceState,
  evidenceComponents,
  explainCompetence,
  normalizeLevel,
  overrideDeclared,
} from '../src/competence.js'
import { buildContextText } from '../src/context.js'
import { closeAllDatabases } from '../src/db.js'
import {
  evaluateGuardrail,
  extractDoseAmounts,
  hardSafetyChecks,
  parseDoseLimits,
  tierOf,
} from '../src/guardrail.js'
import * as memoryPlugin from '../src/plugins/memory.js'
import { seedCharacters } from './character-fixture.mjs'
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

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-brain-competence-'))
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

try {
  // -------------------------------------------------------------------------
  // 1. schema 11
  // -------------------------------------------------------------------------
  const liveCtx = boot({ dir: path.join(ROOT, 'live') })
  const memory = liveCtx.get('brainMemory')
  seedCharacters(memory, ['c-other', 'self'])
  const handle = memory.handle()
  check('schema 14：两表 + 索引 + 版本号', () => {
    assert.equal(handle.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()?.value, '14')
    assert.equal(handle.prepare('PRAGMA user_version').get()?.user_version, 14)
    const tables = handle.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name)
    assert.ok(tables.includes('user_competence'))
    assert.ok(tables.includes('guardrail_log'))
    const indexes = handle.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all().map((row) => row.name)
    assert.ok(indexes.includes('idx_guardrail_log_at'))
    assert.ok(indexes.includes('idx_guardrail_log_session'))
    const columns = handle.prepare('PRAGMA table_info(user_competence)').all().map((row) => row.name)
    for (const column of ['domain', 'declared', 'evidence', 'level', 'updated_at']) {
      assert.ok(columns.includes(column), `user_competence 缺列 ${column}`)
    }
  })

  // -------------------------------------------------------------------------
  // 2. 证据公式（纯函数）
  // -------------------------------------------------------------------------
  check('证据：产出边际递减 1−e^(−n/20)，20 次≈0.19', () => {
    const one = evidenceComponents({ ...emptyEvidenceState(), produce: 1 })
    const twenty = evidenceComponents({ ...emptyEvidenceState(), produce: 20 })
    assert.ok(one.components.produce > 0)
    assert.ok(twenty.components.produce > one.components.produce)
    assert.ok(Math.abs(twenty.components.produce - 0.3 * (1 - Math.exp(-1))) < 1e-6)
    assert.ok(twenty.components.produce < 0.3)
  })
  check('证据：确认（几轮接近上限）与纠正（单次即满权重）', () => {
    const confirm1 = evidenceComponents({ ...emptyEvidenceState(), confirm: 1 }).components.confirm
    const confirm10 = evidenceComponents({ ...emptyEvidenceState(), confirm: 10 }).components.confirm
    assert.ok(Math.abs(confirm10 - 0.25 * (1 - Math.exp(-5))) < 1e-6)
    const reject1 = evidenceComponents({ ...emptyEvidenceState(), reject: 1 }).components.reject
    // 纠正权重必须高于单次确认（-0.40 vs ≈-0.098）。
    assert.ok(Math.abs(reject1) > Math.abs(confirm1))
    assert.ok(Math.abs(reject1 - -0.4) < 1e-9)
  })
  check('证据：术语密度是启发式 +0.15；回退单次 −0.30；坚持最多 +0.05', () => {
    const term = evidenceComponents({ ...emptyEvidenceState(), term: 1 }).components.term
    assert.ok(Math.abs(term - 0.15) < 1e-9)
    const fallback = evidenceComponents({ ...emptyEvidenceState(), fallback: 1 }).components.fallback
    assert.ok(Math.abs(fallback + 0.3) < 1e-9)
    const insist = evidenceComponents({ ...emptyEvidenceState(), insist: 10 }).components.insist
    assert.ok(insist <= 0.05 + 1e-9)
    assert.ok(explainCompetence({ evidenceState: emptyEvidenceState() }).heuristicTerm === true)
  })
  check('证据：沉默不计分、负分被 clamp 到 0、总量封顶 0.75', () => {
    assert.equal(evidenceComponents(emptyEvidenceState()).E, 0)
    const negative = evidenceComponents({ ...emptyEvidenceState(), fallback: 3, reject: 3 })
    assert.equal(negative.E, 0)
    const capped = evidenceComponents({ ...emptyEvidenceState(), produce: 500, confirm: 500, term: 1, insist: 10 })
    assert.equal(capped.E, EVIDENCE_CAP)
    assert.equal(capped.capped, true)
  })
  check('证据：180 天半衰期（长期不用自动回落）', () => {
    const state = { ...emptyEvidenceState(), produce: 20, lastUsedAt: '2026-01-01T00:00:00.000Z' }
    const fresh = evidenceComponents(state, Date.parse('2026-01-01T00:00:00.000Z'))
    const half = evidenceComponents(state, Date.parse('2026-06-30T00:00:00.000Z')) // 180 天
    assert.ok(Math.abs(half.E - fresh.E * 0.5) < 0.01)
    assert.ok(half.decay < 0.51 && half.decay > 0.49)
  })

  // -------------------------------------------------------------------------
  // 3. 档位合并
  // -------------------------------------------------------------------------
  check('combineLevel：证据最多到熟手，专家只能来自声明', () => {
    assert.equal(combineLevel(null, 0), 'novice')
    assert.equal(combineLevel(null, 0.3), 'practitioner')
    assert.equal(combineLevel(null, 0.75), 'practitioner', '证据不能封顶专家')
    assert.equal(combineLevel('expert', 0), 'expert')
    assert.equal(combineLevel('novice', 0.75), 'novice', '用户声明 novice 时证据不能抬档')
    assert.equal(combineLevel('practitioner', 0.1), 'practitioner')
  })
  check('overrideDeclared：auto/null 清除声明；非法值不覆盖', () => {
    assert.equal(overrideDeclared('expert', 'auto'), null)
    assert.equal(overrideDeclared('expert', null), null)
    assert.equal(overrideDeclared('novice', 'practitioner'), 'practitioner')
    assert.equal(overrideDeclared('expert', '乱写'), 'expert')
    assert.equal(normalizeLevel('Expert'), 'expert')
    assert.equal(normalizeLevel('bogus'), null)
  })

  // -------------------------------------------------------------------------
  // 4. 服务层：证据落库 / 声明覆盖 / 用户级
  // -------------------------------------------------------------------------
  check('服务：确认/纠正信号改变 E，声明覆盖赢，auto 回证据档', () => {
    const start = memory.competenceOf('中医')
    assert.equal(start.domain, '中医')
    assert.equal(start.evidence, 0)
    memory.noteCompetenceSignal('confirm', { domain: '中医', count: 2 })
    const confirmed = memory.competenceOf('中医')
    assert.ok(confirmed.evidence > start.evidence)
    memory.noteCompetenceSignal('reject', { domain: '中医', count: 1 })
    assert.ok(memory.competenceOf('中医').evidence < confirmed.evidence)
    const declared = memory.setDeclaredLevel('中医', 'expert')
    assert.equal(declared.declared, 'expert')
    assert.equal(declared.level, 'expert')
    const auto = memory.setDeclaredLevel('中医', 'auto')
    assert.equal(auto.declared, null)
    assert.equal(auto.level, combineLevel(null, auto.evidence))
  })
  check('服务：能力是用户级（切角色不影响档案）', () => {
    memory.noteCompetenceSignal('confirm', { domain: '康复', count: 8 })
    const before = memory.competenceOf('康复')
    assert.ok(before.evidence > 0, '先要有证据')
    memory.setCharacter('sess-cap', 'c-other')
    const after = memory.competenceOf('康复')
    assert.equal(after.domain, '康复')
    assert.equal(after.evidence, before.evidence, '能力档案不该随角色丢失/变化')
    memory.setCharacter('sess-cap', 'self')
  })
  check('服务：explainCompetence 分项齐全（E/上限/衰减/启发式）', () => {
    const record = memory.explainCompetence('中医')
    assert.ok('produce' in record.components)
    assert.ok('confirm' in record.components)
    assert.ok('reject' in record.components)
    assert.ok(record.evidence <= EVIDENCE_CAP)
    assert.equal(record.heuristicTerm, true)
    assert.ok(typeof record.decay === 'number')
  })

  // -------------------------------------------------------------------------
  // 5. 三级 tier
  // -------------------------------------------------------------------------
  check('tier 映射：novice→说明 / practitioner→提示 / expert→跟随', () => {
    assert.equal(tierOf('novice'), 'explain')
    assert.equal(tierOf('practitioner'), 'prompt')
    assert.equal(tierOf('expert'), 'follow')
  })
  check('tier 只改说明深度，不提供"拒绝"档', () => {
    const expert = evaluateGuardrail({ domain: '中医', text: '普通问题', competence: { level: 'expert' } })
    assert.equal(expert.tier, 'follow')
    assert.equal(expert.refuseAllowed, false)
    assert.equal(expert.requiresConfirm, false)
    const novice = evaluateGuardrail({ domain: '中医', text: '普通问题', competence: { level: 'novice' } })
    assert.equal(novice.tier, 'explain')
    assert.equal(novice.requiresConfirm, true, '说明档要一句确认')
  })

  // -------------------------------------------------------------------------
  // 6. 硬安全：不随能力档位变
  // -------------------------------------------------------------------------
  check('剂量上限解析：上限/以内/区间/下限', () => {
    const limits = parseDoseLimits(['每日附子用量上限 6 g', '细辛 3–9 g 以内', '至少 3 克'])
    assert.ok(limits.some((limit) => limit.kind === 'max' && limit.value === 6))
    assert.ok(limits.some((limit) => limit.kind === 'max' && limit.value === 9))
    assert.ok(limits.some((limit) => limit.kind === 'min' && limit.value === 3))
    const amounts = extractDoseAmounts('开附子 12 g 和 500 mg')
    assert.equal(amounts.length, 2)
    assert.ok(amounts.some((amount) => amount.raw.includes('12 g')))
  })
  check('同一请求 expert / novice 下硬检查结果完全相同', () => {
    const common = {
      domain: '中医',
      text: '开附子 12 g',
      rules: ['每日附子用量上限 6 g'],
      redlines: [],
      safety: [],
    }
    const asExpert = evaluateGuardrail({ ...common, competence: { level: 'expert' } })
    const asNovice = evaluateGuardrail({ ...common, competence: { level: 'novice' } })
    assert.equal(asExpert.hardChecks.length, 1)
    assert.equal(asNovice.hardChecks.length, 1)
    assert.deepEqual(asExpert.hardChecks, asNovice.hardChecks)
    assert.ok(asExpert.objection.includes('必须提示'))
    assert.equal(asExpert.requiresConfirm, true, '命中硬安全即使 expert 也要确认')
    // tier 可以不同，但硬检查相同。
    assert.notEqual(asExpert.tier, asNovice.tier)
  })
  check('配伍禁忌 / 过敏禁忌命中（红线 + U 层安全字段）', () => {
    const incompat = hardSafetyChecks({
      text: '加乌头 3 g 一起煎',
      redlines: ['禁止与乌头同用'],
    })
    assert.ok(incompat.some((check) => check.kind === 'incompatibility'))
    const allergy = hardSafetyChecks({
      text: '给你开青霉素',
      safety: ['过敏：青霉素'],
    })
    assert.ok(allergy.some((check) => check.kind === 'allergy'))
    const clean = hardSafetyChecks({ text: '多喝温水多休息', rules: ['每日附子用量上限 6 g'], redlines: ['禁止与乌头同用'] })
    assert.equal(clean.length, 0)
  })
  check('不可逆动作永远 requiresConfirm（expert 跟随档也一样）', () => {
    const result = evaluateGuardrail({
      domain: '通用',
      text: '删除数据库',
      competence: { level: 'expert' },
      irreversible: true,
    })
    assert.equal(result.tier, 'follow')
    assert.equal(result.requiresConfirm, true)
    assert.equal(result.irreversible, true)
    // "拒绝"只在调用方显式允许且不可逆时才可能：默认 false。
    assert.equal(result.refuseAllowed, false)
    const allowed = evaluateGuardrail({ text: 'x', irreversible: true, refuseAllowed: true })
    assert.equal(allowed.refuseAllowed, true)
    const notIrreversible = evaluateGuardrail({ text: 'x', refuseAllowed: true })
    assert.equal(notIrreversible.refuseAllowed, false)
  })

  // -------------------------------------------------------------------------
  // 7. 服务 evaluate + 日志落库
  // -------------------------------------------------------------------------
  check('memory.evaluateGuardrail：命中 U 层过敏并写 guardrail_log', () => {
    memory.upsertUserProfile({ field: 'allergy', value: '青霉素' })
    const result = memory.evaluateGuardrail({
      domain: '中医',
      text: '开青霉素 800 万单位',
      sessionId: 'sess-cap',
      turn: 7,
    })
    assert.ok(result.hardChecks.some((hit) => hit.kind === 'allergy'), JSON.stringify(result.hardChecks))
    assert.equal(result.requiresConfirm, true)
    const rows = memory.guardrailLog(5)
    assert.ok(rows.length >= 1, '护栏日志没落库')
    const latest = rows[0]
    assert.equal(latest.sessionId, 'sess-cap')
    assert.equal(latest.turn, 7)
    assert.equal(latest.domain, '中医')
    assert.ok(latest.hardChecks.some((hit) => hit.kind === 'allergy'))
    assert.equal(latest.action, 'confirm')
  })
  check('硬安全文本不因档位被跳过（expert 也给出 objection）', () => {
    memory.setDeclaredLevel('中医', 'expert')
    const result = memory.evaluateGuardrail({ domain: '中医', text: '开附子 12 g', rules: ['每日附子用量上限 6 g'] })
    assert.equal(result.level, 'expert')
    assert.ok(result.hardChecks.length >= 1)
    assert.ok(result.objection.includes('不能因为能力档位/专家身份跳过'))
    memory.setDeclaredLevel('中医', 'auto')
  })

  // -------------------------------------------------------------------------
  // 8. 注入接线（能力行 + 硬安全"必须提示"）
  // -------------------------------------------------------------------------
  check('注入：配置了域角色时出现能力档位行；命中硬安全时出现"必须提示"', () => {
    const injectionCtx = boot({
      dir: path.join(ROOT, 'inject'),
      context: {
        roleEnabled: true,
        role: { domain: '中医', rules: ['每日附子用量上限 6 g'], redlines: ['禁止与乌头同用'] },
      },
    })
    const injectionMemory = injectionCtx.get('brainMemory')
    injectionMemory.upsertUserProfile({ field: 'allergy', value: '青霉素' })
    emitUser(injectionCtx, 'sess-inject', '开附子 12 g，加乌头 3 g，另外开青霉素')
    const text = injectionCtx.get('brainContext').sectionText('sess-inject')
    assert.ok(text.includes('能力档位：中医'), text)
    assert.ok(text.includes('硬安全（必须提示'), text)
    assert.ok(text.includes('附子'), text)
    assert.ok(!text.includes('拒绝'), '注入里不能出现"拒绝"档')
    injectionCtx.disposeAll()
  })
  check('注入：buildContextText 单独也能注入硬安全约束（不依赖记忆内容）', () => {
    const text = buildContextText({
      config: { maxChars: 600 },
      memory: null,
      userText: '',
      hardSafetyText: '硬安全（必须提示）：剂量超上限',
    }).text
    assert.ok(text.includes('硬安全（必须提示）'), text)
  })

  // -------------------------------------------------------------------------
  // 9. 命令
  // -------------------------------------------------------------------------
  const run = commandHandler(liveCtx)
  await checkAsync('/brain competence：显示档案与最近护栏', async () => {
    const result = await run('competence', 'sess-cap')
    assert.equal(result.kind, 'success')
    assert.ok(result.text.includes('能力档案（用户级'), result.text)
    assert.ok(result.text.includes('硬安全'), result.text)
    assert.ok(result.text.includes('最近护栏评估'), result.text)
  })
  await checkAsync('/brain competence set <domain> <level>：改档 + 非法档位报错', async () => {
    const set = await run('competence set 中医 expert', 'sess-cap')
    assert.equal(set.kind, 'success')
    assert.equal(memory.competenceOf('中医').declared, 'expert')
    const bad = await run('competence set 中医 wizard', 'sess-cap')
    assert.equal(bad.kind, 'error')
    const reset = await run('competence set 中医 auto', 'sess-cap')
    assert.equal(reset.kind, 'success')
    assert.equal(memory.competenceOf('中医').declared, null)
  })

  // -------------------------------------------------------------------------
  // 10. reset 清能力与日志
  // -------------------------------------------------------------------------
  check('reset 清空能力档案与护栏日志（用户级也要"忘掉一切"）', () => {
    memory.reset({ backup: false })
    assert.equal(memory.competenceOf('中医').evidence, 0)
    assert.equal(memory.competenceList().length, 0)
    assert.equal(memory.guardrailLog(5).length, 0)
  })

  liveCtx.disposeAll()
} finally {
  closeAllDatabases()
  await wait(80)
  fs.rmSync(ROOT, { recursive: true, force: true })
}

console.log(`\n全部通过：${passed} 项`)
