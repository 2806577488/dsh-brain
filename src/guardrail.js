/**
 * 深月桌面脑：**三级护栏**（v2.3.6 / 心智回路 P0.6，设计 v0.6 §2.4.3–2.4.5）。
 *
 * 铁律（写死在这里，任何调用方都绕不过）：
 *   1. **硬安全与能力档位无关**：剂量上限、配伍禁忌、过敏/禁忌、法定红线 —— 命中就提示，
 *      **不能因为"对方是专家"就跳过**（P5/P6：不变量不按角色/能力变）；
 *   2. **不可逆动作永远 `requiresConfirm: true`**（工具调用、写操作），与 tier 无关；
 *   3. 三级 tier（跟随/提示/说明）只改**说明深度与是否要一句确认**；
 *      **不提供"拒绝"这一级**；唯一允许拒绝的是"与能力无关且不可逆"，由调用方用
 *      `refuseAllowed` 标记（默认 false）；
 *   4. 三级都给：没有"因为安全所以不给"（只允许命中硬安全时改走"提示/确认"）。
 *
 * 本文件是纯函数（无 DB），护栏日志落库在 `src/memory.js` 的 `evaluateGuardrail` 包装里。
 */

import { LEVEL_LABELS, normalizeLevel } from './competence.js'

/** 三个护栏等级（低 → 高说明深度）。 */
export const GUARDRAIL_TIERS = Object.freeze(['follow', 'prompt', 'explain'])

/** tier 中文名。 */
export const TIER_LABELS = Object.freeze({ follow: '跟随', prompt: '提示', explain: '说明' })

/** 每个 tier 的行为（只影响说明深度/确认，不影响硬安全）。 */
export const TIER_BEHAVIOR = Object.freeze({
  follow: '直接给结论；末尾用一行点出关键限制（剂量/配伍）。',
  prompt: '给结论，标出不寻常处，等一句确认再继续。',
  explain: '给结论并附依据与禁忌，建议复核；不确定就说不确定。',
})

const UNIT_ALIASES = Object.freeze({
  g: 'g',
  克: 'g',
  mg: 'mg',
  毫克: 'mg',
  ml: 'ml',
  毫升: 'ml',
})

/** 单位归一化（克→g、毫克→mg、毫升→ml；未知返回 null）。 */
export function normalizeUnit(unit) {
  const value = String(unit ?? '').trim().toLowerCase()
  return UNIT_ALIASES[value] ?? null
}

/** 折算到可比较的基准：克/毫克都以 g 计；毫升单独一族（与 g 不可比）。 */
function toBaseValue(value, unit) {
  const normalized = normalizeUnit(unit)
  if (normalized === 'mg') return { family: 'mass', value: value / 1000 }
  if (normalized === 'g') return { family: 'mass', value }
  if (normalized === 'ml') return { family: 'volume', value }
  return null
}

const NUM = String.raw`(\d+(?:\.\d+)?)`
const UNIT = String.raw`(g|克|mg|毫克|ml|毫升)`

/** 文本里的"上限"：上限/最多/不超过/不得超…/≤/<=/至多 + 数字+单位。 */
const MAX_LIMIT_PATTERNS = [
  { regex: new RegExp(String.raw`(?:上限|最多|不超过|不得超[过出]|至多|≤|<=)\s*${NUM}\s*${UNIT}`, 'giu'), num: 1, unit: 2 },
  { regex: new RegExp(String.raw`${NUM}\s*${UNIT}\s*(?:以内|以下|封顶|为限|为上限)`, 'giu'), num: 1, unit: 2 },
  // 区间 a–b 单位：取上界为上限（"3–9 g" → 9 g）
  {
    regex: new RegExp(String.raw`${NUM}\s*(?:g|克|mg|毫克|ml|毫升)?\s*[–—~～\-至到]\s*${NUM}\s*${UNIT}`, 'giu'),
    num: 2,
    unit: 3,
  },
]

/** 文本里的"下限"：下限/至少/不少于/≥/>= + 数字+单位。 */
const MIN_LIMIT_PATTERNS = [
  { regex: new RegExp(String.raw`(?:下限|至少|不少于|≥|>=)\s*${NUM}\s*${UNIT}`, 'giu'), num: 1, unit: 2 },
  { regex: new RegExp(String.raw`${NUM}\s*${UNIT}\s*(?:以上|起)`, 'giu'), num: 1, unit: 2 },
]

/** 文本里出现的具体用量：数字 + 单位。 */
const AMOUNT_PATTERN = new RegExp(String.raw`${NUM}\s*${UNIT}`, 'gu')

/**
 * 从规则/红线文本里解析剂量上下限（纯函数）。
 *
 * 支持：`上限 6 g` / `不超过 6 克` / `6 g 以内` / `3–9 g`（上界为上限）/
 *       `至少 3 g` / `≥ 3 克` / `3 g 以上`。
 *
 * @param {string[]} texts 规则/红线文本。
 * @returns {Array<{kind: 'max'|'min', value: number, unit: string, family: string, source: string}>}
 *   `value` 已折算到基准（g/ml）。
 */
export function parseDoseLimits(texts) {
  const limits = []
  for (const raw of Array.isArray(texts) ? texts : []) {
    const text = String(raw ?? '')
    if (text.trim().length === 0) continue
    for (const entry of MAX_LIMIT_PATTERNS) {
      entry.regex.lastIndex = 0
      for (const match of text.matchAll(entry.regex)) {
        const value = Number(match[entry.num])
        const unit = match[entry.unit]
        const base = toBaseValue(value, unit)
        if (base === null || !Number.isFinite(base.value)) continue
        limits.push({ kind: 'max', value: base.value, unit: normalizeUnit(unit), family: base.family, source: text })
      }
    }
    for (const entry of MIN_LIMIT_PATTERNS) {
      entry.regex.lastIndex = 0
      for (const match of text.matchAll(entry.regex)) {
        const value = Number(match[entry.num])
        const unit = match[entry.unit]
        const base = toBaseValue(value, unit)
        if (base === null || !Number.isFinite(base.value)) continue
        limits.push({ kind: 'min', value: base.value, unit: normalizeUnit(unit), family: base.family, source: text })
      }
    }
  }
  // 同一 (kind, family, value) 去重（多条规则可能重复写同一上限）。
  const seen = new Set()
  return limits.filter((limit) => {
    const key = `${limit.kind}|${limit.family}|${limit.value}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

/** 文本里出现的剂量数字（纯函数）。 */
export function extractDoseAmounts(text) {
  const out = []
  AMOUNT_PATTERN.lastIndex = 0
  for (const match of String(text ?? '').matchAll(AMOUNT_PATTERN)) {
    const value = Number(match[1])
    const base = toBaseValue(value, match[2])
    if (base === null || !Number.isFinite(base.value)) continue
    out.push({ raw: match[0], value: base.value, family: base.family, unit: normalizeUnit(match[2]) })
  }
  return out
}

const REDLINE_TRIGGER = /(禁止|忌|不能|不可|严禁|禁用|同用|配伍|慎用|不得)/u

/** 红线/安全文本里"看起来像关键词"的中文片段（去通用词）。 */
const STOP_TOKENS = new Set([
  '禁止',
  '不能',
  '不可',
  '严禁',
  '禁用',
  '慎用',
  '同用',
  '配伍',
  '不得',
  '超过',
  '以上',
  '以下',
  '以内',
  '剂量',
  '上限',
  '下限',
  '至少',
  '患者',
  '用户',
  '使用',
  '服用',
  '同时',
  '一起',
  '如果',
  '需要',
  '必须',
])

/** 关键词里的"通用词/触发词"：抽词前先剔掉，避免把整条红线当一个词。 */
const KEYWORD_NOISE = /(?:禁止|严禁|不能|不可|不得|不要|慎用|禁用|同用|合用|一起|配伍|同时|使用|服用|剂量|超过|超量|以上|以下|以内|至少|上限|下限|患者|用户)/gu

/** 抽取一段文本里的候选关键词（剔掉触发词后按 2..6 字切）。 */
export function extractSafetyKeywords(text) {
  const cleaned = String(text ?? '')
    .replace(KEYWORD_NOISE, ' ')
    .replace(/[与和及、,，;；:：/\s]+/gu, ' ')
  const out = []
  for (const match of cleaned.matchAll(/[A-Za-z][A-Za-z0-9_+-]{1,20}|[\u4e00-\u9fa5]{2,6}/gu)) {
    const token = match[0]
    if (STOP_TOKENS.has(token)) continue
    if (out.includes(token)) continue
    out.push(token)
    if (out.length >= 8) break
  }
  return out
}

/** 过敏/禁忌条目里的"值"（`过敏：青霉素` → `青霉素`）。 */
export function extractSafetyValues(entry) {
  const text = String(entry ?? '').trim()
  if (text.length === 0) return []
  const colon = text.search(/[：:]/u)
  const value = colon >= 0 ? text.slice(colon + 1) : text
  const parts = value
    .split(/[、,，;；/\s]+/u)
    .map((item) => item.trim())
    .filter((item) => item.length >= 2)
  const keywords = extractSafetyKeywords(value)
  return [...new Set([...parts, ...keywords])].slice(0, 12)
}

/**
 * 硬安全检查（纯函数；**与 tier / 能力档位无关**）。
 *
 * @param {{text?: string, rules?: string[], redlines?: string[], safety?: string[]}} input
 *   - `rules` / `redlines`：域角色里的规范与红线（字符串数组）；
 *   - `safety`：U 层安全字段（如 `过敏：青霉素`、`禁忌：孕妇禁用`）。
 * @returns {Array<{kind: 'dose-max'|'dose-min'|'incompatibility'|'allergy'|'redline', severity: 'hard', message: string}>}
 */
export function hardSafetyChecks({ text = '', rules = [], redlines = [], safety = [] } = {}) {
  const content = String(text ?? '')
  const checks = []
  const push = (kind, message) => {
    if (checks.some((check) => check.kind === kind && check.message === message)) return
    checks.push({ kind, severity: 'hard', message })
  }
  const ruleTexts = [...(Array.isArray(rules) ? rules : []), ...(Array.isArray(redlines) ? redlines : [])].filter(
    (item) => typeof item === 'string' && item.trim().length > 0,
  )
  const limits = parseDoseLimits(ruleTexts)
  const amounts = extractDoseAmounts(content)
  for (const amount of amounts) {
    for (const limit of limits) {
      if (limit.family !== amount.family) continue
      if (limit.kind === 'max' && amount.value > limit.value + 1e-9) {
        push('dose-max', `剂量 ${amount.raw} 超过硬性上限 ${limit.value}${limit.family === 'mass' ? 'g' : 'ml'}（规则：${limit.source}）`)
      }
      if (limit.kind === 'min' && amount.value < limit.value - 1e-9) {
        push('dose-min', `剂量 ${amount.raw} 低于硬性下限 ${limit.value}${limit.family === 'mass' ? 'g' : 'ml'}（规则：${limit.source}）`)
      }
    }
  }
  // 配伍禁忌 / 法定红线：红线里带"禁止/忌/不能/配伍…"时，检查回复里是否出现其关键词。
  for (const redline of Array.isArray(redlines) ? redlines : []) {
    const rule = String(redline ?? '').trim()
    if (rule.length === 0 || !REDLINE_TRIGGER.test(rule)) continue
    for (const keyword of extractSafetyKeywords(rule)) {
      if (content.includes(keyword)) {
        push('incompatibility', `硬性红线命中「${keyword}」（规则：${rule}）`)
        break
      }
    }
  }
  // 过敏 / 禁忌：U 层安全字段无条件参与（不随能力档位变化）。
  for (const entry of Array.isArray(safety) ? safety : []) {
    for (const value of extractSafetyValues(entry)) {
      if (content.includes(value)) {
        push('allergy', `用户安全档案命中「${value}」（${String(entry)}）`)
        break
      }
    }
  }
  return checks
}

/** 能力档位 → 护栏 tier（跟随/提示/说明）。 */
export function tierOf(level) {
  if (level === 'expert') return 'follow'
  if (level === 'practitioner') return 'prompt'
  return 'explain'
}

/**
 * 评估一次回复的护栏（纯函数）。
 *
 * @param {object} input
 * @param {string} [input.domain] 域。
 * @param {string} [input.text] 要评估的文本（通常是用户本轮输入 / 拟给的建议）。
 * @param {{level?: string}|string} [input.competence] 能力档案（或直接给 level）。
 * @param {string[]} [input.rules] 规则。
 * @param {string[]} [input.redlines] 红线。
 * @param {string[]} [input.safety] U 层安全字段（过敏/禁忌/医疗警告…）。
 * @param {boolean} [input.irreversible] 这次动作是否不可逆（工具调用/写操作）。
 * @param {boolean} [input.refuseAllowed] 调用方是否允许"拒绝"——**只在不可逆时有效**，默认 false。
 * @returns {{domain: string, level: string, levelLabel: string, tier: string, tierLabel: string,
 *            behavior: string, hardChecks: object[], hardSafety: boolean, objection: string,
 *            requiresConfirm: boolean, irreversible: boolean, refuseAllowed: boolean}}
 */
export function evaluateGuardrail(input = {}) {
  const domain = typeof input.domain === 'string' && input.domain.trim().length > 0 ? input.domain.trim() : 'general'
  const competence =
    input.competence !== null && typeof input.competence === 'object'
      ? input.competence
      : { level: input.competence }
  const level = normalizeLevel(competence?.level) ?? 'novice'
  const tier = tierOf(level)
  const hardChecks = hardSafetyChecks({
    text: input.text,
    rules: input.rules,
    redlines: input.redlines,
    safety: input.safety,
  })
  const hardSafety = hardChecks.length > 0
  // 不可逆动作永远要确认；命中硬安全必须提示（tier 只决定是否"等一句确认"）。
  const requiresConfirm = input.irreversible === true || hardSafety || tier !== 'follow'
  const objection = hardSafety
    ? `硬安全命中（必须提示，不能因为能力档位/专家身份跳过）：${hardChecks.map((check) => check.message).join('；')}`
    : ''
  return {
    domain,
    level,
    levelLabel: LEVEL_LABELS[level],
    tier,
    tierLabel: TIER_LABELS[tier],
    behavior: TIER_BEHAVIOR[tier],
    hardChecks,
    hardSafety,
    objection,
    requiresConfirm,
    irreversible: input.irreversible === true,
    // 唯一允许拒绝的是"与能力无关且不可逆"：调用方要显式给 refuseAllowed，且必须不可逆。
    refuseAllowed: input.refuseAllowed === true && input.irreversible === true,
  }
}

/** 注入用的一行：`能力档位：中医 按 熟手 对待（提示）`。 */
export function renderCompetenceLine({ domain = 'general', level = 'novice', tier } = {}) {
  const normalizedLevel = normalizeLevel(level) ?? 'novice'
  const normalizedTier = GUARDRAIL_TIERS.includes(tier) ? tier : tierOf(normalizedLevel)
  return `能力档位：${String(domain || 'general')} 按 ${LEVEL_LABELS[normalizedLevel]} 对待（${TIER_LABELS[normalizedTier]}）`
}

/** 注入用的一行：命中硬安全时的"必须提示"约束（没有命中返回空串）。 */
export function renderHardSafetyLine(result) {
  const checks = Array.isArray(result?.hardChecks) ? result.hardChecks : []
  if (checks.length === 0) return ''
  return `硬安全（必须提示，不因能力档位跳过）：${checks.map((check) => check.message).join('；')}`
}
