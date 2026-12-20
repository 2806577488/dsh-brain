/**
 * 深月桌面脑：记忆层（dsh-memory）。
 *
 * **双向建模**：
 *   - `side: 'user'` = 关于用户（对助手而言是「你」）：身份画像、偏好、在做的项目、
 *     约定、事件、沟通风格；
 *   - `side: 'self'` = 关于助手自己（对插件而言是「我」）：记下的承诺、关系进展、
 *     表达习惯。
 *
 * 存储：SQLite（`brain.db`，见 `src/db.js`）。原文轮次、双向结构化事实、双向摘要、
 * 采集序号全部落库；事实按归一化文本相似度去重（≥0.8 视为同一条，DB 里另有
 * `UNIQUE(side, norm)` 兜底），每侧条数受 `maxFactsPerSide` 约束，按权重 × 新近度淘汰。
 *
 * 本层不暴露原始文本给外部（除服务 API 与本地文件）；采集由 `src/collect.js` 驱动，
 * 低频摘要/LLM 事实补充异步执行、失败静默，不影响 DSH 主链路。
 */

import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'

import {
  acquireDatabase,
  FACT_SCOPE_KINDS,
  getMetaValue,
  normalizeForDb,
  runTransaction,
  SCHEMA_VERSION,
  seedRecallFeatures,
  setMeta,
  tableExists,
} from './db.js'
import {
  createAccessContext,
  boundaryResult,
  describeBoundary,
  isDenied,
  isTrustedBoundary,
  resolveIdentityPolicy,
  spaceIdOf,
} from './boundary.js'
import {
  DEFAULT_COMPETENCE_DOMAIN,
  createCompetenceStore,
  explainCompetence as explainCompetencePure,
  normalizeDomain,
  normalizeLevel,
} from './competence.js'
import { evaluateGuardrail as evaluateGuardrailPure, renderCompetenceLine, renderHardSafetyLine } from './guardrail.js'
import { createCharacterStore } from './character.js'
import { createEntityStore } from './entities.js'
import { createEpisodeStore } from './episodes.js'
import { createCognitionStore } from './cognition.js'
import { createEvolutionStore } from './evolution.js'
import {
  approvalKeyStatus,
  configureApprovalKey,
  createSharingStore,
  verifyPublicKnowledgeTicket,
} from './sharing.js'
import { createContinuityStore } from './continuity.js'
import { createContinuityResolver } from './continuity-resolver.js'
import { createPublicKnowledgeStore } from './public-knowledge.js'
import { createDomainRegistry } from './domain-registry.js'
import { rankEntityResolution } from './resolver.js'
import { createLearningStore } from './learning.js'
import { createRecall5Store } from './recall5.js'
import { completeText, resolveRoute } from './llm.js'
import { FACT_SYSTEM_PROMPT, SUMMARY_SYSTEM_PROMPT } from './prompts.js'
import { clamp01, oneLine, shortId } from './store.js'

/**
 * v3.5.1（Phase 2 解耦）：可选领域扩展的**惰性加载器**。
 *
 * 核心模块不再静态 `import './cases.js'`；只有显式启用 `domains.medical` 时，
 * 才在运行时同步 `require('./extensions/medical/cases.js')` 加载医疗扩展
 * （v3.7.2 起扩展实现在 `src/extensions/medical/`，`src/cases.js` 只剩 re-export；
 * Node 22.12+ 默认支持同步 require 无顶层 await 的 ESM；本包 type=module、零依赖）。
 * 未启用时核心文件里没有任何指向医疗模块的静态依赖。
 */
const requireFromHere = createRequire(import.meta.url)

/**
 * v3.7.2（Phase 2 目录级迁移）：医疗扩展的运行时加载路径。
 * 只指向 `src/extensions/medical/`；`src/cases.js` 是兼容 shim，核心不再使用它。
 */
const MEDICAL_CASES_MODULE = './extensions/medical/cases.js'

/**
 * v3.3.6（U1 架构修复）：内部特权作用域。
 *
 * 这两个 Symbol 只在 memory 模块内部使用，不导出、不可序列化；
 * 公共 service API 不再接受调用方直接传 `characterId`，只接受
 * 可信 boundary 或 sessionId。后台/聚合读取用 internalScopeAll()，
 * 已由可信路径解析出的角色用 internalScope(characterId)。
 */
const INTERNAL_SCOPES = new WeakMap()

/** 仅供 memory 模块内部使用；Proxy/外部对象不在 WeakMap 中。 */
function internalScopeAll() {
  const options = {}
  INTERNAL_SCOPES.set(options, undefined)
  return options
}

function internalScope(characterId) {
  const options = {}
  INTERNAL_SCOPES.set(options, String(characterId))
  return options
}

/**
 * v3.9.0（任务书 P0-02）：供 internal 模块（consolidator 等）把**已由数据行固定的角色**
 * 传给下游写路径。返回的对象在模块私有 WeakMap 中登记，外部 Payload 不能伪造。
 * `extra` 合并进 options（如 {sessionId, at, maxChars}），但身份只认 WeakMap 里的角色。
 */
export function internalOwnerScope(characterId, extra = {}) {
  const options = { ...(extra !== null && typeof extra === 'object' ? extra : {}) }
  INTERNAL_SCOPES.set(options, String(characterId))
  return options
}

/** v3.3.9（复核 L3）：无 id/seq 的轮次用内容指纹做幂等键。 */
function fingerprintOf(value) {
  const text = String(value ?? '')
  let hash = 5381
  for (let index = 0; index < text.length; index += 1) {
    hash = ((hash << 5) + hash + text.charCodeAt(index)) | 0
  }
  return (hash >>> 0).toString(36)
}

/** v3.4.0（规范 7.1/3.3）：从用户话语提取可形成观点的候选，保留“推断”来源。 */
function beliefCandidatesOf(text) {
  const value = String(text ?? '')
  const out = []
  const preference = value.match(/(?:我|本人)(?:比较|更|很|挺)?(?:喜欢|偏好|习惯|通常|总是|经常)[^。！？!?；;\n]{2,40}/u)
  if (preference) out.push(`用户可能${preference[0].replace(/^(?:我|本人)/u, '')}`)
  if (/压力|焦虑|担心|疲惫|累/u.test(value)) out.push('用户近期可能需要更从容的任务安排')
  return [...new Set(out)]
}

/** 事实的两侧。 */
export const FACT_SIDES = Object.freeze(['user', 'self'])

/** user 侧（关于用户）允许的事实类型。 */
export const USER_FACT_KINDS = Object.freeze(['profile', 'preference', 'project', 'promise', 'event', 'style', 'other'])

/** self 侧（关于助手自己）允许的事实类型。 */
export const SELF_FACT_KINDS = Object.freeze(['memory', 'promise', 'relation', 'habit', 'other'])

/**
 * v2.3.2：**长期画像**类事实——跨会话都该带着（名字、偏好、习惯、承诺、在做的事、关系、记忆）。
 *
 * 其余类型（`event` / `other`）默认只属于**当场会话**：它们是"这场对话里发生的事"，
 * 没有理由在别的会话里被当成已知前提注入（医疗场景尤其要 fail-closed）。
 */
export const GLOBAL_FACT_KINDS = Object.freeze([
  'profile',
  'preference',
  'style',
  'promise',
  'project',
  'relation',
  'habit',
  'memory',
])

/** 作用域键：同一侧里只有 `scope_kind + scope_id` 相同的事实才参与相似度合并。 */
function scopeKeyOf(scopeKind, scopeId) {
  return `${scopeKind ?? 'global'}|${scopeId ?? ''}`
}

/** v2.3.5（心智回路 P0.5）：默认单角色。基线（桌面端单用户）始终用 `'self'`；App 传真实角色卡 id。 */
export const DEFAULT_CHARACTER_ID = 'self'

/**
 * v2.3.5：U 层（设备级用户档案）白名单字段。
 * **只收身份 + 安全**，不收偏好/习惯/关系（那些属于角色级 R 层）。
 */
export const USER_PROFILE_FIELDS = Object.freeze([
  'name',
  'language',
  'timezone',
  'allergy',
  'contraindication',
  'medical_warning',
  'emergency_contact',
])

/** 安全字段：写入时强制 `safety=1`、`pinned=1`、`shareable=1`（强制共享、不提供关闭开关）。 */
export const USER_PROFILE_SAFETY_FIELDS = Object.freeze([
  'allergy',
  'contraindication',
  'medical_warning',
  'emergency_contact',
])

/** U 字段的中文标签（注入/命令用）。 */
export const USER_PROFILE_LABELS = Object.freeze({
  name: '称呼',
  language: '语言',
  timezone: '时区',
  allergy: '过敏',
  contraindication: '禁忌',
  medical_warning: '医疗警告',
  emergency_contact: '紧急联系人',
})

/**
 * v2.3.4（心智回路 P0a）：事实的**来源种类**。
 *
 * - `user_said`：对话里明确说过的（规则抽取、手工补写）——最可信；
 * - `inferred`：模型低频补充/推断出来的（`factExtractMode: 'llm'`）——注入时标「（推测）」；
 * - `tool_result`：工具/检索结果确认（预留，P0a 不产生）；
 * - `consolidated`：旧数据 / 兜底（迁移前的事实，来源不可考）。
 */
export const FACT_SOURCE_KINDS = Object.freeze(['user_said', 'inferred', 'tool_result', 'consolidated'])

/** 归一化来源种类：未知值一律当 `consolidated`（来源不可考，不假装可信）。 */
export function normalizeFactSource(kind) {
  return FACT_SOURCE_KINDS.includes(kind) ? kind : 'consolidated'
}

/**
 * v2.3.4：置信度由**用户确认/否定计数**派生（初值 0.5 = 未知）。
 *
 * `conf = (n_plus + 1) / (n_plus + n_minus + 2)`，保留 3 位小数。
 * 注意：`used/ignored`（召回被用上/被忽略）只进召回学习与可及性，**不进 conf**。
 *
 * @param {number} nPlus 用户确认次数。
 * @param {number} nMinus 用户否定/纠正次数。
 * @returns {number} 0..1。
 */
export function factConfidence(nPlus, nMinus) {
  const up = Number.isFinite(Number(nPlus)) ? Math.max(0, Math.round(Number(nPlus))) : 0
  const down = Number.isFinite(Number(nMinus)) ? Math.max(0, Math.round(Number(nMinus))) : 0
  return Math.round(((up + 1) / (up + down + 2)) * 1000) / 1000
}

/** 确认词（句首；后面必须紧跟标点或结束，避免「对不起」这类误伤）。 */
const FACT_CONFIRM_PATTERN = /^(?:对|对的呢|对的|是的|没错|就是这样)(?:[，,。.!！?？~～、\s]|$)/u

/** 否定/纠正词（句首；否定先判，避免「不对」被当成「对」）。 */
const FACT_DENY_PATTERN = /^(?:不对|不是这样|不是|错了|你记错了)(?:[，,。.!！？~～、\s]|$)/u

/**
 * 从**下一轮**用户文本里识别「对上一轮记忆的确认/否定」（v2.3.4 P0a，纯函数便于单测）。
 *
 * 只认句首的短确认/否定语，且后面必须紧跟标点或结束：
 *   - `对` / `是的` / `没错` / `就是这样` / `对的` / `对的呢` → `'confirm'`；
 *   - `不对` / `不是` / `不是这样` / `错了` / `你记错了` → `'deny'`。
 * 其它文本（包括「对不起，我问别的」「对不对？」）返回 `null`，不误伤。
 *
 * @param {string} text 用户输入。
 * @returns {'confirm'|'deny'|null}
 */
export function detectFactFeedback(text) {
  const value = String(text ?? '').trim()
  if (value.length === 0) return null
  if (FACT_DENY_PATTERN.test(value)) return 'deny'
  if (FACT_CONFIRM_PATTERN.test(value)) return 'confirm'
  return null
}

/** 归一化作用域：非法 kind 一律当 global（宁可全局可见，也不静默丢事实）。 */
export function normalizeFactScope(scopeKind, scopeId) {
  const kind = typeof scopeKind === 'string' && scopeKind.length > 0 ? scopeKind : 'global'
  if (kind === 'global') return { scopeKind: 'global', scopeId: '' }
  return { scopeKind: kind, scopeId: typeof scopeId === 'string' ? scopeId : String(scopeId ?? '') }
}

/**
 * 一条事实在给定上下文里是否可见（读取侧 fail-closed）。
 *
 * - global：**只有拿不到角色信息时**才按旧行为可见（新语义 global 只留给 U 层白名单；
 *   历史事实在 schema 10 迁移里已改成 `character/self`）；
 * - session：只有 `scope.sessionId` 相同才可见；
 * - character：只有 `scope.characterId` 相同才可见（v2.3.5 起基线也用 `'self'`）；
 * - entity：只有该实体在**本轮焦点**里才可见；
 * - 有角色信息时，任何作用域的事实还必须属于同一角色（`fact.characterId`）；
 * - 未知 kind、或缺当前会话/角色/焦点：**不可见**（宁缺毋滥，绝不跨对象硬塞）。
 *
 * @param {{scopeKind?: string, scopeId?: string, characterId?: string}} fact 事实。
 * @param {{sessionId?: string, characterId?: string, entityIds?: string[]}} [scope] 当前上下文。
 * @returns {boolean}
 */
export function factVisibleInScope(fact, scope) {
  const kind = typeof fact?.scopeKind === 'string' && fact.scopeKind.length > 0 ? fact.scopeKind : 'global'
  const currentCharacter =
    typeof scope?.characterId === 'string' && scope.characterId.length > 0 ? scope.characterId : ''
  if (kind === 'global') {
    // v2.3.5：有角色信息时 global 不再兜底注入（旧事实已被迁移成 character/self）。
    return currentCharacter.length === 0
  }
  const id = typeof fact?.scopeId === 'string' ? fact.scopeId : ''
  if (scope === undefined || scope === null) return false
  const factCharacter = typeof fact?.characterId === 'string' && fact.characterId.length > 0 ? fact.characterId : ''
  if (currentCharacter.length > 0 && factCharacter.length > 0 && factCharacter !== currentCharacter) return false
  if (kind === 'session') {
    return typeof scope.sessionId === 'string' && scope.sessionId.length > 0 && id === scope.sessionId
  }
  if (kind === 'character') {
    return currentCharacter.length > 0 && id === currentCharacter
  }
  if (kind === 'entity') {
    return Array.isArray(scope.entityIds) && scope.entityIds.includes(id)
  }
  return false
}

/** 每侧各类型的初始权重。 */
const KIND_WEIGHT = Object.freeze({
  profile: 0.9,
  promise: 0.85,
  project: 0.8,
  preference: 0.72,
  style: 0.7,
  event: 0.6,
  memory: 0.7,
  relation: 0.65,
  habit: 0.6,
  other: 0.5,
})

/** 每侧各类型在提示词里的优先级。 */
const KIND_PRIORITY = Object.freeze({
  profile: 1,
  promise: 0.85,
  project: 0.8,
  preference: 0.76,
  style: 0.72,
  memory: 0.7,
  relation: 0.68,
  habit: 0.6,
  event: 0.5,
  other: 0.3,
})

const FILLER_PREFIX =
  /^(?:其实|其实呢|而且|然后|不过|但是|可是|所以|对了|那个|就是|还有|另外|反正|总之|好吧|话说|嗯+|哦+|唉)[，,、\s]*/u
const TAIL_PARTICLES = /[了啊呀呢吧哦哈啦嘛诶]+$/u

/** 把一段文本拆成分句。 */
function splitClauses(text) {
  const result = []
  for (const sentence of String(text ?? '').split(/[。！？!?\n\r]+/u)) {
    for (const piece of sentence.split(/[；;，,]/u)) {
      const clause = piece.trim()
      if (clause.length > 0) result.push(clause)
    }
  }
  return result
}

/** 问句 / 反问句不能抽成事实。 */
function looksLikeQuestion(clause) {
  if (/[?？]\s*$/u.test(clause)) return true
  if (/(?:吗|么|呢|嘛)\s*$/u.test(clause)) return true
  if (/^(?:你|您)/u.test(clause)) return true
  return false
}

/** user 侧：把第一人称改写成「用户」视角。 */
function toUserVoice(clause) {
  let value = clause.replace(FILLER_PREFIX, '').trim()
  value = value.replace(/^我(?!们)/u, '用户').replace(/^俺/u, '用户')
  if (!/^用户/u.test(value)) value = `用户${value}`
  value = value.replace(TAIL_PARTICLES, '').trim()
  return value.replace(/[「」“”"']/gu, '').replace(/\s+/gu, ' ').trim()
}

/** self 侧：保持助手第一人称（「我答应…」），去掉语气词。 */
function toSelfVoice(clause) {
  let value = clause.replace(FILLER_PREFIX, '').trim()
  value = value.replace(TAIL_PARTICLES, '').trim()
  return value.replace(/[「」“”"']/gu, '').replace(/\s+/gu, ' ').trim()
}

/**
 * 从用户文本里抽 user 侧事实（纯规则）。
 * @param {string} text 用户消息。
 * @returns {{text: string, kind: string, weight: number}[]}
 */
export function extractUserFacts(text) {
  const facts = []
  const seen = new Set()
  for (const clause of splitClauses(text)) {
    const raw = clause.trim()
    if (raw.length < 4 || raw.length > 80 || looksLikeQuestion(raw)) continue
    let fact

    // profile：名字 / 身份
    const nameMatch =
      /(?:^我(?:的名字)?(?:叫|是叫)|^叫我|^我名字(?:叫|是))\s*[「“"']?([\u4e00-\u9fa5A-Za-z0-9_·]{1,12})/u.exec(raw)
    if (nameMatch) {
      fact = { text: `用户叫${nameMatch[1].replace(/[」”"']/gu, '')}`, kind: 'profile', weight: 0.92 }
    }
    if (!fact) {
      const occupation = /(?:主播|程序员|学生|设计师|老师|工程师|上班族|自由职业|写代码的|up主|UP主|博主)/u.exec(raw)
      if (occupation && /^我是/u.test(raw)) fact = { text: `用户是${occupation[0]}`, kind: 'profile', weight: 0.88 }
    }
    // style：沟通习惯
    if (!fact && /(?:直接说|简单点|简短点|别废话|说重点|详细点|展开说说|不要太长)/u.test(raw)) {
      const style = /(?:直接说|简单点|简短点|别废话|说重点)/u.test(raw) ? '直接、简短' : '希望回答更详细'
      fact = { text: `用户偏好${style}的回答`, kind: 'style', weight: 0.72 }
    }
    // preference：喜欢 / 讨厌（排除对助手表白式的「喜欢你」）
    if (
      !fact &&
      /(?:喜欢|讨厌|偏爱|受不了|爱吃|爱喝|不爱|最喜欢|不太喜欢|不喜欢)/u.test(raw) &&
      /^我/u.test(raw) &&
      !/(?:喜欢|爱)(?:你|您)/u.test(raw)
    ) {
      fact = { text: toUserVoice(raw), kind: 'preference', weight: 0.74 }
    }
    // project：正在做的事
    if (
      !fact &&
      (/(?:^|，)?我(?:最近|这几天|这阵子|目前|一直|这两天)?在(?:做|忙|准备|写|搞|弄|开发|学|练|赶)/u.test(raw) ||
        /^我(?:最近|这几天|这阵子|目前|这两天)/u.test(raw))
    ) {
      fact = { text: toUserVoice(raw), kind: 'project', weight: 0.82 }
    }
    // promise：答应 / 约好
    if (!fact && /^我/u.test(raw) && /(?:答应|约好|说好|保证|承诺|发誓)/u.test(raw)) {
      fact = { text: toUserVoice(raw), kind: 'promise', weight: 0.86 }
    }
    // event：带时间的具体事件
    if (
      !fact &&
      /(?:今天|昨天|明天|后天|周末|今晚|下周|下个月|待会儿|一会|月底|年底)/u.test(raw) &&
      /(?:面试|考试|开会|会议|直播|生日|搬家|出差|旅行|发布|上线|体检|答辩|汇报|加班|聚餐)/u.test(raw)
    ) {
      fact = { text: toUserVoice(raw), kind: 'event', weight: 0.62 }
    }
    if (!fact) continue
    const key = normalizeFactText(fact.text)
    if (key.length === 0 || seen.has(key)) continue
    seen.add(key)
    facts.push(fact)
  }
  return facts
}

/**
 * 从助手文本里抽 self 侧事实（纯规则）。
 * @param {string} text 助手回复。
 * @returns {{text: string, kind: string, weight: number}[]}
 */
export function extractSelfFacts(text) {
  const facts = []
  for (const clause of splitClauses(text)) {
    const raw = clause.trim()
    if (raw.length < 4 || raw.length > 80) continue
    if (/(?:我)(?:答应|保证|承诺|会记住|记下了|记着|记住)/u.test(raw)) {
      facts.push({ text: toSelfVoice(raw), kind: 'promise', weight: 0.8 })
      continue
    }
    if (/(?:我记得你|记得你说过|你上次说过)/u.test(raw)) {
      facts.push({ text: toSelfVoice(raw), kind: 'memory', weight: 0.72 })
      continue
    }
    if (/(?:我们|咱俩)(?:已经|又|一起)/u.test(raw) && /(?:聊|做|弄|完成|开始)/u.test(raw)) {
      facts.push({ text: toSelfVoice(raw), kind: 'relation', weight: 0.6 })
    }
  }
  return facts.slice(0, 3)
}

/** 从文本里抽用户名字。 */
export function extractUserName(text) {
  const match = /我(?:的名字)?叫\s*[「“"']?([\u4e00-\u9fa5A-Za-z0-9_·]{1,12})/u.exec(String(text ?? ''))
  if (!match) return undefined
  const name = match[1].replace(/[」”"']/gu, '')
  return name.length > 0 ? name : undefined
}

/** 归一化事实文本，只用于相似度比较。 */
export function normalizeFactText(text) {
  return normalizeForDb(text)
}

/** 取字符二元组集合。 */
function bigrams(text) {
  const grams = new Set()
  for (let index = 0; index + 1 < text.length; index += 1) grams.add(text.slice(index, index + 2))
  return grams
}

/** 两条事实的相似度（Dice 系数，0..1）。 */
export function factSimilarity(left, right) {
  const a = normalizeFactText(left)
  const b = normalizeFactText(right)
  if (a.length === 0 || b.length === 0) return 0
  if (a === b) return 1
  if (a.length >= 4 && b.length >= 4 && (a.includes(b) || b.includes(a))) return 0.85
  const leftGrams = bigrams(a)
  const rightGrams = bigrams(b)
  if (leftGrams.size === 0 || rightGrams.size === 0) return 0
  let overlap = 0
  for (const gram of leftGrams) if (rightGrams.has(gram)) overlap += 1
  return (2 * overlap) / (leftGrams.size + rightGrams.size)
}

/** 截断并压平一条事实文本。 */
export function trimFactText(text, maxChars) {
  const flat = String(text ?? '').replace(/\s+/gu, ' ').trim()
  if (flat.length === 0) return ''
  return flat.length <= maxChars ? flat : `${flat.slice(0, Math.max(1, maxChars - 1))}…`
}

/** 事实保留分数：权重 × 新近度 + 类型微调。 */
function factKeepScore(fact, now) {
  const lastSeen = Date.parse(fact.lastSeenAt ?? fact.createdAt ?? '')
  const ageDays = Number.isFinite(lastSeen) ? Math.max(0, (now - lastSeen) / 86400000) : 30
  const recency = 1 / (1 + ageDays / 14)
  return clamp01(fact.weight, 0.5) * recency + (KIND_PRIORITY[fact.kind] ?? 0.3) * 0.05
}

/**
 * 纯函数版事实合并（保留给单测 / 离线工具；服务层走 DB 的 mergeIntoDb）。
 * 相似即合并（lastSeenAt 更新、weight 微增、hits+1），超出上限按保留分数淘汰。
 */
export function mergeFacts(existing, incoming, options) {
  const now = options.now ?? Date.now()
  const side = options.side ?? 'user'
  const allowed = side === 'self' ? SELF_FACT_KINDS : USER_FACT_KINDS
  const maxFacts = Math.max(1, options.maxFacts)
  const maxFactChars = options.maxFactChars ?? 60
  const facts = existing.map((fact) => ({ ...fact }))
  let added = 0
  let merged = 0

  for (const item of incoming) {
    const text = trimFactText(item.text, maxFactChars)
    if (text.length === 0) continue
    const kind = allowed.includes(item.kind) ? item.kind : 'other'
    const weight = clamp01(item.weight ?? KIND_WEIGHT[kind], KIND_WEIGHT[kind])
    const index = facts.findIndex((fact) => factSimilarity(fact.text, text) >= 0.8)
    if (index >= 0) {
      const target = facts[index]
      target.lastSeenAt = new Date(now).toISOString()
      target.hits = (Number(target.hits) || 1) + 1
      target.weight = Math.min(1, (Number(target.weight) || 0.5) + 0.04)
      if (text.length > String(target.text).length && factSimilarity(target.text, text) >= 0.8) target.text = text
      merged += 1
      continue
    }
    facts.push({
      id: shortId('fact'),
      side,
      text,
      kind,
      weight,
      createdAt: new Date(now).toISOString(),
      lastSeenAt: new Date(now).toISOString(),
      hits: 1,
    })
    added += 1
  }

  const evicted = []
  while (facts.length > maxFacts) {
    let worst = 0
    let worstScore = Number.POSITIVE_INFINITY
    facts.forEach((fact, index) => {
      const score = factKeepScore(fact, now)
      if (score < worstScore) {
        worstScore = score
        worst = index
      }
    })
    evicted.push(facts.splice(worst, 1)[0])
  }
  return { facts, added, merged, evicted }
}

/**
 * 即使与当前输入零重叠也允许注入的「长期画像」类事实。
 * v2.3.1：其余类型必须有至少一个 bigram 重叠才注入（宁缺毋滥，避免"谁的事都往里塞"）。
 */
const ALWAYS_KEEP_FACT_KINDS = new Set(['profile', 'preference', 'style', 'promise'])

/**
 * 按相关度 + 权重挑出要注入的事实。
 * @param {readonly object[]} facts 一侧的事实（DB 行，字段兼容 camelCase）。
 * @param {string} query 当前用户输入（用于相关度）。
 * @param {number} limit 最多几条。
 * @param {number} [now] 当前时间戳。
 */
export function selectFacts(facts, query, limit, now = Date.now()) {
  if (!Array.isArray(facts) || facts.length === 0 || limit <= 0) return []
  const queryGrams = bigrams(normalizeFactText(query))
  const scored = []
  for (const fact of facts) {
    const factGrams = bigrams(normalizeFactText(fact.text))
    let overlap = 0
    for (const gram of queryGrams) if (factGrams.has(gram)) overlap += 1
    // v2.3.1 相关性下限：query 非空时，零重叠且不是长期画像类的事实直接不注入。
    if (queryGrams.size > 0 && overlap === 0 && !ALWAYS_KEEP_FACT_KINDS.has(fact.kind)) continue
    const relevance = queryGrams.size > 0 && factGrams.size > 0 ? overlap / Math.min(queryGrams.size, factGrams.size) : 0
    const lastSeen = Date.parse(fact.lastSeenAt ?? fact.createdAt ?? '')
    const ageDays = Number.isFinite(lastSeen) ? Math.max(0, (now - lastSeen) / 86400000) : 30
    const recency = 1 / (1 + ageDays / 14)
    const score =
      clamp01(fact.weight, 0.5) * 0.45 + relevance * 0.35 + (KIND_PRIORITY[fact.kind] ?? 0.3) * 0.15 + recency * 0.05
    scored.push({ fact, score })
  }
  scored.sort((left, right) => right.score - left.score)
  return scored.slice(0, limit).map((item) => item.fact)
}

/** DB 行 → 服务层事实对象（camelCase）。 */
function rowToFact(row) {
  if (row === undefined || row === null) return undefined
  // v2.3.4：来源种类 + 确认/否定计数 + 派生置信度（旧库缺列时按 consolidated / 0 / 0 兜底）。
  const sourceKind = typeof row.source_kind === 'string' && row.source_kind.length > 0 ? row.source_kind : 'consolidated'
  const nPlus = Number(row.n_plus) || 0
  const nMinus = Number(row.n_minus) || 0
  return {
    id: row.id,
    side: row.side,
    text: row.text,
    kind: row.kind,
    weight: Number(row.weight),
    createdAt: row.created_at,
    lastSeenAt: row.last_seen_at,
    hits: Number(row.hits),
    // v2.3.2：事实作用域（旧库缺列时按 global 兜底）。
    scopeKind: typeof row.scope_kind === 'string' && row.scope_kind.length > 0 ? row.scope_kind : 'global',
    scopeId: typeof row.scope_id === 'string' ? row.scope_id : '',
    sourceSession: typeof row.source_session === 'string' && row.source_session.length > 0 ? row.source_session : null,
    // v3.9.1（P1-02）：事实的证据轮次与生成算法（旧库缺列时 null，不伪造）。
    sourceTurnId: typeof row.source_turn_id === 'string' && row.source_turn_id.length > 0 ? row.source_turn_id : null,
    sourceAlgorithm: typeof row.source_algorithm === 'string' && row.source_algorithm.length > 0 ? row.source_algorithm : null,
    sourceModel: typeof row.source_model === 'string' && row.source_model.length > 0 ? row.source_model : null,
    // v2.3.4：来源与置信（`conf` 由两个计数派生，不落库）。
    sourceKind,
    nPlus,
    nMinus,
    conf: factConfidence(nPlus, nMinus),
    // v2.3.5（P0.5）：角色隔离。
    characterId: typeof row.character_id === 'string' && row.character_id.length > 0 ? row.character_id : DEFAULT_CHARACTER_ID,
  }
}

/** DB 行 → 轮次对象（camelCase）。 */
function rowToTurn(row) {
  return {
    id: row.id,
    at: row.at,
    sessionId: row.session_id,
    user: row.user_text,
    assistant: row.assistant_text,
    mood: row.mood,
    provider: row.provider,
    model: row.model,
    seq: row.seq,
    // 旧库没有该列时按 0 处理（后台消化会把它补进整理队列）。
    consolidated: Number(row.consolidated) || 0,
    turn: Number.isFinite(Number(row.turn)) && row.turn !== null ? Number(row.turn) : null,
    archived: Number(row.archived) || 0,
    archiveId: typeof row.archive_id === 'string' ? row.archive_id : null,
    // v2.1.0：user | assistant | system | unknown（旧库未清洗时按 user 兜底）。
    origin: typeof row.origin === 'string' && row.origin.length > 0 ? row.origin : 'user',
    // v2.3.5（P0.5）：角色（旧库缺列时按 self 兜底）。
    characterId: typeof row.character_id === 'string' && row.character_id.length > 0 ? row.character_id : DEFAULT_CHARACTER_ID,
  }
}

/** DB 行 → 情节记忆对象（camelCase；turn_ids / mood 是 JSON 字符串）。 */
function rowToEpisode(row) {
  let turnIds = []
  try {
    const parsed = JSON.parse(row.turn_ids ?? '[]')
    if (Array.isArray(parsed)) turnIds = parsed.filter((item) => typeof item === 'string')
  } catch {
    turnIds = []
  }
  let mood
  try {
    mood = row.mood ? JSON.parse(row.mood) : null
  } catch {
    mood = null
  }
  // v2.3.7（P2）：felt 快照（旧库缺列时按 null）。
  let felt = null
  try {
    felt = row.felt ? JSON.parse(row.felt) : null
  } catch {
    felt = null
  }
  return {
    id: row.id,
    sessionId: row.session_id,
    at: row.at,
    summary: row.summary,
    turnIds,
    mood,
    felt,
    salience: Number(row.salience) || 0.5,
    terms: typeof row.terms === 'string' ? row.terms : '',
    createdAt: row.created_at,
    // v2.3.5（P0.5）：角色（旧库缺列时按 self 兜底）。
    characterId: typeof row.character_id === 'string' && row.character_id.length > 0 ? row.character_id : DEFAULT_CHARACTER_ID,
  }
}

/**
 * 情节记忆检索打分（纯函数，便于单测）。
 *
 * 三个来源按权重相加：
 *   - 相关度 0.55：query 的字符二元组命中 episode.terms 或摘要文本的比例；
 *   - 重要度 0.30：消化时按「个人信息 / 情绪 / 承诺 / 反复提及」打的 salience；
 *   - 新近度 0.15：14 天半衰期，避免老情节永远压住新情节。
 * 相关度为 0 直接丢弃（宁可不召回，也不要塞无关记忆）。
 */
export function scoreEpisode(episode, query, now = Date.now()) {
  const queryGrams = bigrams(normalizeFactText(query))
  if (queryGrams.size === 0) return 0
  const terms = String(episode?.terms ?? '')
    .split(/\s+/u)
    .filter((term) => term.length > 0)
  const summaryNorm = normalizeFactText(episode?.summary)
  let overlap = 0
  for (const gram of queryGrams) if (terms.includes(gram) || summaryNorm.includes(gram)) overlap += 1
  const relevance = Math.min(1, overlap / Math.max(1, Math.min(queryGrams.size, 12)))
  if (relevance <= 0) return 0
  const last = Date.parse(episode?.at ?? episode?.createdAt ?? '')
  const ageDays = Number.isFinite(last) ? Math.max(0, (now - last) / 86400000) : 14
  const recency = 1 / (1 + ageDays / 14)
  return relevance * 0.55 + clamp01(episode?.salience, 0.5) * 0.3 + recency * 0.15
}

/** 安全解析模型返回的双侧 JSON；失败返回空对象。 */
export function parseDualFactList(text) {
  const match = /\{[\s\S]*\}/u.exec(String(text ?? ''))
  if (match === null) return { user: [], self: [] }
  try {
    const value = JSON.parse(match[0])
    const pick = (list) =>
      Array.isArray(list)
        ? list
            .filter((item) => item !== null && typeof item === 'object' && typeof item.text === 'string')
            .slice(0, 3)
            .map((item) => ({
              text: String(item.text).trim(),
              kind: typeof item.kind === 'string' ? item.kind : undefined,
              weight: Number.isFinite(Number(item.weight)) ? Number(item.weight) : undefined,
              sourceTurnId:
                typeof item.sourceTurnId === 'string' && item.sourceTurnId.trim().length > 0
                  ? item.sourceTurnId.trim()
                  : undefined,
            }))
        : []
    return { user: pick(value.user), self: pick(value.self) }
  } catch {
    return { user: [], self: [] }
  }
}

/** 安全解析模型返回的摘要 JSON。 */
export function parseDualSummary(text) {
  const match = /\{[\s\S]*\}/u.exec(String(text ?? ''))
  if (match === null) return undefined
  try {
    const value = JSON.parse(match[0])
    return {
      user: typeof value.user === 'string' ? value.user.trim() : '',
      self: typeof value.self === 'string' ? value.self.trim() : '',
    }
  } catch {
    return undefined
  }
}

/** 模板化噪声（不是用户记忆）：召回时直接跳过，避免把系统时间戳/代理消息当回忆。 */
const NOISE_TURN = /^(?:Time sampled while|You are an AI agent|You are a coding agent|Agent [^\n]{0,80} sent a message|Current runtime context|<system-reminder>|<[a-z-]+>)/u

/** 摘要/情节里的噪声句子（历史摘要清洗用）。 */
const NOISE_SUMMARY = /(?:Time sampled while|You are an AI agent|You are a coding agent|Agent [^\n]{0,80} sent a message|Browser time zone for this request|Elapsed since the preceding|Current runtime context|^\s*step \d+[:：]|Asia\/[A-Za-z_]+)/u

/** 一条原文轮次是否是模板化噪声。 */
export function isNoiseTurn(turn) {
  return NOISE_TURN.test(String(turn?.user ?? '').trim())
}

/** 一段文本是否含模板化噪声（摘要/情节清洗用）。 */
export function isNoiseText(text) {
  return NOISE_SUMMARY.test(String(text ?? ''))
}

/** 去掉文本里含噪声的分句（摘要/事实入库前强制清洗）。 */
export function stripNoisePieces(text) {
  return String(text ?? '')
    .split(/[；。]/u)
    .map((piece) => piece.trim())
    .filter((piece) => piece.length > 0 && !NOISE_SUMMARY.test(piece))
    .join('；')
}

/**
 * 创建记忆层服务（`brainMemory`）。
 * @param {object} options 依赖。
 * @param {import('@deepseek-ai/cordis').Context} [options.ctx] Host 上下文（LLM 用）。
 * @param {Readonly<import('./config.js').DEFAULT_MEMORY_CONFIG>} options.config 归一化配置。
 * @param {(event: string, data?: Record<string, unknown>) => void} options.log 日志。
 * @param {string} options.dir 数据目录。
 */
export function createMemoryService({ ctx, config, log, dir }) {
  // v3.8.1（R-A2）：审批票据密钥的生产注入入口。
  // 优先级：`config.approvalKey` > `DSH_BRAIN_APPROVAL_KEY` > `DSH_BRAIN_APPROVAL_KEY_FILE`。
  // 只在宿主显式给了 config 时才覆盖，避免空值把环境变量注入清掉。
  if (typeof config?.approvalKey === 'string' && config.approvalKey.trim().length > 0) {
    configureApprovalKey(config.approvalKey)
  }
  // v3.5.1（Phase 2 解耦）：领域扩展开关。默认 false（config.js 已归一化）；
  // 只有显式 `domains: { medical: true }` 才加载医疗扩展、建医疗表、启用医疗分支。
  const domains = Object.freeze({ medical: config?.domains?.medical === true })
  const medicalEnabled = domains.medical
  const dbFile = typeof config.dbFile === 'string' && config.dbFile.trim().length > 0
    ? config.dbFile.trim()
    : path.join(dir, 'brain.db')
  const markdownFile = path.join(dir, 'brain.md')
  let handle
  let learning
  let recall5 = null
  let characters
  let entities
  let episodeRegistry
  let caseRegistry
  /** 医疗扩展模块（仅 `domains.medical` 启用时惰性 require）。 */
  let casesModule
  let cognitionRegistry
  let evolutionRegistry
  let sharingRegistry
  let continuityRegistry
  let publicKnowledgeRegistry
  let domainRegistry
  let closed = false
  let loaded = false
  let extracting = false
  let summarizing = false
  let collectorStatsProvider = null
  /** v2.5.0（Phase 1）：初始化/迁移失败的降级原因（health 可见）。 */
  let degradedReason = null
  /** 标记本层降级（插件入口在 init 失败时调用）。 */
  function markDegraded(reason) {
    degradedReason = String(reason ?? 'degraded')
  }
  /** 健康状态（fail-closed 观测面；/brain health 与测试用）。 */
  function health() {
    const reasons = []
    let status = 'ok'
    if (handle === undefined) {
      return {
        layer: 'memory',
        status: 'unavailable',
        schemaVersion: null,
        expectedSchema: SCHEMA_VERSION,
        identityPolicy: 'deny',
        quarantine: 0,
        reasons: ['db-unavailable', ...(degradedReason === null ? [] : [degradedReason])],
        dbFile,
      }
    }
    if (!loaded) reasons.push('not-loaded')
    try {
      const schemaVersion = String(getMetaValue(handle, 'schema_version') ?? '')
      if (String(getMetaValue(handle, 'schema_migration_failed') ?? '') === String(SCHEMA_VERSION)) {
        reasons.push('migration-pending')
      } else if (schemaVersion !== String(SCHEMA_VERSION)) {
        reasons.push('schema-outdated')
      }
    } catch {
      reasons.push('schema-unreadable')
    }
    if (degradedReason !== null) reasons.push(degradedReason)
    if (reasons.length > 0) status = 'degraded'
    return {
      layer: 'memory',
      status,
      schemaVersion: Number(getMetaValue(handle, 'schema_version')) || null,
      expectedSchema: SCHEMA_VERSION,
      identityPolicy: identityPolicyNow(),
      quarantine: quarantineCount(),
      reasons,
      dbFile,
    }
  }
  /**
   * v2.5.1（P1-3）：上一轮注入的事实 id，按 `sessionId + characterId` 隔离。
   * 键 = `${sessionId}\u0000${characterId}`；并发 A/B 会话不会互相覆盖或误确认。
   */
  const lastInjectedBySession = new Map()
  /** v2.3.6（P0.6）：能力档案仓库（用户级；懒创建同 DB 连接）。 */
  let competence
  /** 当前默认域（context 层按 role.domain 设置；证据信号按它记账）。 */
  let competenceDomain = DEFAULT_COMPETENCE_DOMAIN

  /** 取 meta 数字。 */
  function metaNumber(key) {
    const value = Number(getMetaValue(handle, key))
    return Number.isFinite(value) ? value : 0
  }

  /** 当前最大 turn rowid（抽取/摘要水位线）。 */
  function maxTurnRowid() {
    const row = handle.prepare('SELECT COALESCE(MAX(rowid), 0) AS value FROM memory_turns').get()
    return Number(row?.value) || 0
  }

  /** 自水位线之后新增的轮数。 */
  function turnsSince(key) {
    const row = handle
      .prepare('SELECT COUNT(*) AS count FROM memory_turns WHERE rowid > ?')
      .get(metaNumber(key))
    return Number(row?.count) || 0
  }

  // -------------------------------------------------------------------------
  // v2.3.5（P0.5）：会话 → 角色绑定
  // -------------------------------------------------------------------------

  /** 会话绑定行（没有返回 undefined）。 */
  function sessionCharacterRow(sessionId) {
    const key = String(sessionId ?? '').trim()
    if (key.length === 0) return undefined
    return handle.prepare('SELECT * FROM session_character WHERE session_id = ?').get(key)
  }

  /**
   * v3.8.1（R-R1）：角色是否真实存在。
   *
   * `characters` 表为空时（还没有任何角色卡）返回 true，保留单角色初始部署的兼容性；
   * 一旦有角色卡，任何未注册 id 都拒绝，避免认知数据落到「幽灵角色」。
   */
  function characterExists(characterId) {
    if (handle === undefined) return false
    const id = String(characterId ?? '').trim()
    if (id.length === 0) return false
    // v3.8.2（S4）：默认角色始终允许（单角色部署/初始状态），不因角色卡缺失而误拒。
    if (id === DEFAULT_CHARACTER_ID) return true
    try {
      const total = Number(handle.prepare('SELECT COUNT(*) AS c FROM characters').get()?.c) || 0
      if (total === 0) return true
      return handle.prepare('SELECT 1 AS ok FROM characters WHERE id = ?').get(id) !== undefined
    } catch {
      return false
    }
  }

  /** 单角色 self-fallback 日志去重（每个 session 只记一次降级）。 */
  const selfFallbackLogged = new Set()

  /**
   * 这个会话在和哪个角色说话。
   * v3.11.2（任务书 P1）：只有**单角色 self-fallback 策略**才允许无绑定回落 self；
   * 多角色未绑定 → null（调用方安全拒绝）。绝不按“最近活动角色”推断。
   */
  function characterOf(sessionId) {
    const row = sessionCharacterRow(sessionId)
    if (typeof row?.character_id === 'string' && row.character_id.length > 0) return row.character_id
    if (identityPolicyNow() === 'self-fallback') {
      const key = String(sessionId ?? '')
      if (!selfFallbackLogged.has(key)) {
        selfFallbackLogged.add(key)
        log('session-character-self-fallback', { sessionId: key })
      }
      return DEFAULT_CHARACTER_ID
    }
    return null
  }

  /**
   * 显式切换会话绑定的角色（切角色 = 换一个人，必须由用户触发）。
   * 不动任何旧角色的记忆：旧数据留在旧 character_id 下，新角色读不到。
   *
   * @param {string} sessionId 会话 id。
   * @param {string} characterId 角色 id（空串回落 `'self'`）。
   * @param {{ownerId?: string}} [options]
   * @returns {{ok: boolean, reason?: string, sessionId?: string, characterId?: string, ownerId?: string|null}}
   */
  function setCharacterChecked(sessionId, characterId, options = {}) {
    const key = String(sessionId ?? '').trim()
    if (key.length === 0) return { ok: false, reason: 'invalid-session' }
    const existing = sessionCharacterRow(key)
    let next = typeof characterId === 'string' && characterId.trim().length > 0 ? characterId.trim() : ''
    if (next.length === 0) {
      // P1：只有单角色 self-fallback 策略才允许空角色回落 self；多角色必须显式指定。
      if (identityPolicyNow() === 'self-fallback') {
        next = DEFAULT_CHARACTER_ID
        log('session-character-self-fallback', { sessionId: key })
      } else {
        return { ok: false, reason: 'character-required' }
      }
    }
    // v3.8.1（R-R1）：不存在于 `characters` 表的角色 id 一律拒绝（fail-closed）。
    if (!characterExists(next)) {
      return { ok: false, reason: 'unknown-character' }
    }
    // v3.11.2（P1）：绑定所有权。若既有绑定已登记 ownerId，只有同一 owner 才能改绑/解绑；
    // 仅凭 sessionId 或别的 ownerId 一律拒绝。
    const existingOwner =
      typeof existing?.owner_id === 'string' && existing.owner_id.length > 0 ? existing.owner_id : null
    const callerOwner =
      typeof options?.ownerId === 'string' && options.ownerId.trim().length > 0 ? options.ownerId.trim() : null
    if (existingOwner !== null && callerOwner !== existingOwner) {
      return { ok: false, reason: 'owner-mismatch' }
    }
    const ownerId = callerOwner ?? existingOwner ?? null
    if (existingOwner === null && callerOwner !== null) {
      log('session-character-owner-bound', { sessionId: key, ownerId: callerOwner })
    }
    const at = new Date().toISOString()
    handle
      .prepare(
        `INSERT INTO session_character(session_id, character_id, owner_id, updated_at) VALUES(?, ?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET character_id = excluded.character_id, owner_id = excluded.owner_id,
           updated_at = excluded.updated_at`,
      )
      .run(key, next, ownerId, at)
    log('session-character', { sessionId: key, characterId: next })
    return { ok: true, sessionId: key, characterId: next, ownerId }
  }

  /** 兼容旧 API：成功返回 {sessionId, characterId, ownerId}，失败返回 null（详情见 setCharacterChecked / 日志）。 */
  function setCharacter(sessionId, characterId, options = {}) {
    const result = setCharacterChecked(sessionId, characterId, options)
    if (!result.ok) {
      log('session-character-rejected', {
        sessionId: String(sessionId ?? '').trim(),
        characterId: typeof characterId === 'string' ? characterId : null,
        reason: result.reason,
      })
      return null
    }
    return { sessionId: result.sessionId, characterId: result.characterId, ownerId: result.ownerId }
  }

  // -------------------------------------------------------------------------
  // v2.5.0（Phase 1）：访问边界（与 access.js 的检索打分严格分离）
  // -------------------------------------------------------------------------

  /**
   * 当前部署实际生效的身份策略。
   * `auto`：只有"确实只有一个角色"时才允许无绑定会话回退 `self`；否则 deny。
   */
  function identityPolicyNow() {
    if (handle === undefined) return 'deny'
    let characterCount = 0
    let foreignBindings = 0
    try {
      characterCount = Number(handle.prepare('SELECT COUNT(*) AS c FROM characters').get()?.c) || 0
    } catch {
      characterCount = 0
    }
    try {
      foreignBindings =
        Number(
          handle
            .prepare(
              "SELECT COUNT(*) AS c FROM session_character WHERE character_id IS NOT NULL AND character_id <> '' AND character_id <> 'self'",
            )
            .get()?.c,
        ) || 0
    } catch {
      foreignBindings = 0
    }
    return resolveIdentityPolicy({
      configured: config?.identityPolicy,
      // 还没有角色卡时默认角色仍然存在，按单角色处理。
      characterCount: Math.max(1, characterCount),
      foreignBindings,
    })
  }

  /**
   * 解析一次请求的访问上下文（唯一入口）。
   * 绝不用"最近活动会话"或其他会话的绑定回退；会话缺失/多角色未绑定 → denied。
   */
  function boundaryFor(sessionId) {
    if (handle === undefined) {
      return createAccessContext({ sessionId, policy: 'deny', reason: 'memory-unavailable' })
    }
    const row = sessionCharacterRow(sessionId)
    const bound = typeof row?.character_id === 'string' && row.character_id.length > 0 ? row.character_id : null
    return createAccessContext({ sessionId, boundCharacterId: bound, policy: identityPolicyNow() })
  }

  /** 采集/写路径用：可写角色 id；denied 返回 null（调用方必须放弃写入）。 */
  function characterForSession(sessionId) {
    const result = boundaryResult(boundaryFor(sessionId))
    return result.allowed ? result.characterId : null
  }

  /**
   * Phase 2.1：实体查询的角色来源。
   * 优先显式 boundary（唯一权威），其次会话绑定，再次显式 characterId；
   * 单角色部署才允许回退默认角色，多角色无法确定时返回 null（拒绝）。
   */
  function entityCharacterOf(options = {}) {
    // v3.9.0（P0-02）：internal 模块用 WeakMap 登记的固定角色（不信任裸 characterId）。
    if (options !== null && typeof options === 'object' && INTERNAL_SCOPES.has(options)) {
      const scoped = INTERNAL_SCOPES.get(options)
      return typeof scoped === 'string' && scoped.length > 0 ? scoped : null
    }
    if (options.boundary !== undefined && options.boundary !== null) {
      // v3.3.1（H1）：只接受由 createAccessContext() 生成、不可伪造的上下文。
      // 手工构造 { mode:'bound', characterId:'...' } 不能成为身份来源。
      if (!isTrustedBoundary(options.boundary)) return null
      const result = boundaryResult(options.boundary)
      return result.allowed ? result.characterId : null
    }
    if (typeof options.sessionId === 'string' && options.sessionId.length > 0) {
      return characterForSession(options.sessionId)
    }
    // v3.3.1（H1）：不再信任调用方直接传入的 characterId。
    // 需要显式角色时只能通过可信 boundary 或会话绑定；单角色部署仍允许 self 回退。
    return identityPolicyNow() === 'self-fallback' ? DEFAULT_CHARACTER_ID : null
  }

  /**
   * v3.8.1（Phase 2 去硬编码）：医疗扩展声明的记忆表清单。
   *
   * 核心 `reset()` 不再点名 `cases` / `encounters` / `case_notes`；表清单由扩展模块
   * 自己声明（`MEDICAL_MEMORY_TABLES`）。模块不可用/加载失败时返回空数组，不影响核心清理。
   */
  function medicalMemoryTables() {
    try {
      const module = requireFromHere(MEDICAL_CASES_MODULE)
      const tables = module?.MEDICAL_MEMORY_TABLES
      return Array.isArray(tables)
        ? tables.filter((name) => typeof name === 'string' && /^[a-z_]+$/u.test(name))
        : []
    } catch (error) {
      log('medical-tables-unavailable', { message: error?.message ?? String(error) })
      return []
    }
  }

  /** v3.3.2（审查 M3）：主状态 + 历史写入使用同一事务（嵌套安全）。 */
  function inTransaction(fn) {
    return handle === undefined ? fn() : runTransaction(handle, fn)
  }

  /** Phase 2.2：结构化 Episode 仓库（懒创建，共用同一连接）。 */
  function episodeStore() {
    if (handle === undefined) return null
    if (episodeRegistry === null || episodeRegistry === undefined) {
      // v3.5.1（Phase 2 解耦）：医疗类型/角色只在启用域时注册；核心默认集合不含它们。
      episodeRegistry = createEpisodeStore({
        db: handle.db,
        log,
        domainTypes: medicalEnabled ? ['case'] : [],
        domainRoles: medicalEnabled ? ['patient', 'doctor'] : [],
      })
    }
    return episodeRegistry
  }

  /**
   * v3.5.1（Phase 2 解耦）：病例/就诊仓库（**可选医疗扩展**，懒创建、共用同一连接）。
   *
   * - 未启用 `domains.medical` → 返回 null。11 个 `case*` / `encounter*` API 已有
   *   `null` / `[]` / `{ok:false}` 的降级分支，调用方拿到降级值而**不会抛错**；
   * - 启用时才惰性 `require('./extensions/medical/cases.js')`（v3.7.2 目录级迁移；
   *   核心文件里没有指向它的静态 import），
   *   并由 store 初始化时的 `ensureMedicalSchema` 自建医疗表（旧库已有表不受影响）。
   */
  function caseStore() {
    if (handle === undefined || !medicalEnabled) return null
    if (caseRegistry === null || caseRegistry === undefined) {
      if (casesModule === null || casesModule === undefined) {
        try {
          casesModule = requireFromHere(MEDICAL_CASES_MODULE)
          log('medical-module-loaded', { module: MEDICAL_CASES_MODULE })
        } catch (error) {
          casesModule = null
          log('medical-module-load-failed', { message: error?.message ?? String(error) })
          return null
        }
      }
      if (typeof casesModule?.createCaseStore !== 'function') {
        log('medical-module-invalid', { module: MEDICAL_CASES_MODULE })
        return null
      }
      caseRegistry = casesModule.createCaseStore({ db: handle.db, log })
      log('medical-schema-ensured', { tables: ['cases', 'encounters', 'case_notes'] })
    }
    return caseRegistry
  }

  /** Phase 3.1：认知档案/观察/观点仓库（懒创建，共用同一连接）。 */
  function cognitionStore() {
    if (handle === undefined) return null
    if (cognitionRegistry === null || cognitionRegistry === undefined) {
      cognitionRegistry = createCognitionStore({ db: handle.db, log })
    }
    return cognitionRegistry
  }

  /** Phase 3.2：人格演化/关系仓库（懒创建，共用同一连接）。 */
  function evolutionStore() {
    if (handle === undefined) return null
    if (evolutionRegistry === null || evolutionRegistry === undefined) {
      evolutionRegistry = createEvolutionStore({ db: handle.db, log })
    }
    return evolutionRegistry
  }

  /** Phase 3.3：跨角色授权/共享知识仓库（懒创建，共用同一连接）。 */
  function sharingStore() {
    if (handle === undefined) return null
    if (sharingRegistry === null || sharingRegistry === undefined) {
      sharingRegistry = createSharingStore({ db: handle.db, log })
    }
    return sharingRegistry
  }

  /** Phase 4.1：持续事项仓库（懒创建，共用同一连接）。 */
  function continuityStore() {
    if (handle === undefined) return null
    if (continuityRegistry === null || continuityRegistry === undefined) {
      continuityRegistry = createContinuityStore({ db: handle.db, log, domainRegistry: domainRegistryStore() })
    }
    return continuityRegistry
  }

  /** Phase 4.4：Composer 里每个事项最多带几条（渲染层还会再按预算压缩）。 */
  const CONTINUITY_KNOWLEDGE_LIMIT = 5
  const CONTINUITY_DECISION_LIMIT = 3
  const CONTINUITY_ACTION_LIMIT = 5
  const CONTINUITY_ARTIFACT_LIMIT = 3
  /** Phase 4.4：算「未完成 Action」用的状态集合（与 continuity.js 的状态机对齐）。 */
  const CONTINUITY_OPEN_ACTION_STATUSES = Object.freeze(['pending', 'in_progress', 'blocked', 'deferred'])

  /**
   * Phase 4.4（§7）：组装一个事项在上下文里需要的全部内容（只读、带角色边界）。
   *
   * 只在调用方**显式**给出 recordId 时使用；拿不到属于该角色的记录就返回 null，
   * 绝不按「最近活动事项」猜一个顶上（§1）。知识/决策/行动/产物只取引用与短文本，
   * 不复制 Phase 2/3 的正文；顺序按写入顺序（只有「最近决策」才反转成最新在前），
   * 不按 `updated_at` 推断重要性。
   */
  function composeContinuity(characterId, recordId) {
    const store = continuityStore()
    if (store === null) return null
    try {
      const record = store.getRecord(recordId, { characterId })
      // 跨角色 / 不存在：getRecord 已 fail-closed；这里再兜一次，不注入别人的事项。
      if (record === null || record.characterId !== characterId) return null
      const knowledgeAll = store.listKnowledge(recordId, { characterId })
      const decisionsAll = store.listDecisions(recordId, { characterId })
      const actionsAll = store.listActions(recordId, { characterId })
      const artifactsAll = store.listArtifacts(recordId, { characterId })
      const episodeLinks = store.listEpisodes(recordId, { characterId })
      const relationsAll = store.listRelations(recordId, { characterId })
      // v3.8.1（U1）：Domain Extension 进 Composer——只带已校验的领域字段，不复制正文。
      let extension = null
      try {
        extension = store.getExtension(recordId, { characterId })
      } catch (error) {
        log('continuity-extension-load-failed', {
          recordId,
          message: error?.message ?? String(error),
        })
      }
      const episodeRegistry = episodeStore()
      const episodes = episodeLinks
        .map((link) => episodeRegistry?.get?.(link.episodeId, { characterId }))
        .filter((item) => item !== null && item !== undefined)
        .slice(-3)
      const openActions = actionsAll.filter((item) => CONTINUITY_OPEN_ACTION_STATUSES.includes(item.status))
      const tag = 'SELF_EXPERIENCE'
      return {
        sourceTag: tag,
        recordId: record.recordId,
        record: { ...record, sourceTag: tag },
        knowledge: knowledgeAll.slice(-CONTINUITY_KNOWLEDGE_LIMIT).map((item) => ({ ...item, sourceTag: tag })),
        // 「最近决策」= 最后写入的几条（最新在前）；旧决策不删除，仍可被追溯。
        decisions: decisionsAll
          .slice(-CONTINUITY_DECISION_LIMIT)
          .reverse()
          .map((item) => ({ ...item, sourceTag: tag })),
        actions: openActions.slice(0, CONTINUITY_ACTION_LIMIT).map((item) => ({ ...item, sourceTag: tag })),
        artifacts: artifactsAll.slice(-CONTINUITY_ARTIFACT_LIMIT).map((item) => ({ ...item, sourceTag: tag })),
        episodes: episodes.map((item) => ({ ...item, sourceTag: tag })),
        relations: relationsAll.map((item) => ({ ...item, sourceTag: tag })),
        extension: extension === null ? null : { ...extension, sourceTag: tag },
        counts: {
          knowledge: knowledgeAll.length,
          decisions: decisionsAll.length,
          openActions: openActions.length,
          artifacts: artifactsAll.length,
        },
      }
    } catch (error) {
      // 受控降级：事项上下文拼装失败不影响基础记忆（§4/§6 的降级要求）。
      log('continuity-compose-failed', { message: error?.message ?? String(error) })
      return null
    }
  }

  /** Phase 3 公共知识（系统规则可读；不属于角色）。 */
  function publicKnowledgeStore() {
    if (handle === undefined) return null
    if (publicKnowledgeRegistry === null || publicKnowledgeRegistry === undefined) {
      publicKnowledgeRegistry = createPublicKnowledgeStore({ db: handle.db, log })
    }
    return publicKnowledgeRegistry
  }

  /** Phase 4.3：领域注册表（纯内存，不落库）。 */
  function domainRegistryStore() {
    if (domainRegistry === null || domainRegistry === undefined) {
      domainRegistry = createDomainRegistry({ log, includeMedical: config?.domains?.medical === true })
    }
    return domainRegistry
  }

  /**
   * Phase 3.3：把授权范围内的一条资源转成可交付文本。
   * 只读源角色（owner）自己的记录；不递归读取其他资源。
   */
  function shareableContent(grant) {
    if (handle === undefined || grant === null) return null
    const owner = grant.ownerCharacterId
    if (grant.resourceType === 'memory_fact') {
      const row = handle.db
        .prepare('SELECT text, kind, side, created_at FROM memory_facts WHERE id = ? AND character_id = ?')
        .get(grant.resourceId, owner)
      if (!row) return null
      return {
        text: `[事实/${row.side}] ${row.text}`,
        confidence: 0.5,
        originalType: 'memory_fact',
        occurredAt: row.created_at ?? null,
      }
    }
    if (grant.resourceType === 'episode') {
      const row = handle.db
        .prepare(
          'SELECT title, summary, episode_type, started_at, ended_at, confidence FROM episodes WHERE id = ? AND character_id = ?',
        )
        .get(grant.resourceId, owner)
      if (!row) return null
      return {
        text: `[经历] ${row.title}：${row.summary}（${row.started_at ?? ''} ~ ${row.ended_at ?? ''}）`,
        confidence: Number(row.confidence) || 0.5,
        originalType: 'episode',
        occurredAt: row.started_at ?? row.ended_at ?? null,
      }
    }
    if (grant.resourceType === 'observation') {
      const row = handle.db
        .prepare(
          'SELECT content, observation_type, source_type, confidence, observed_at FROM observations WHERE id = ? AND character_id = ?',
        )
        .get(grant.resourceId, owner)
      if (!row) return null
      return {
        text: `[观察] ${row.content}（类型 ${row.observation_type}，来源 ${row.source_type}）`,
        confidence: Number(row.confidence) || 0.5,
        originalType: 'observation',
        occurredAt: row.observed_at ?? null,
      }
    }
    if (grant.resourceType === 'entity') {
      const row = handle.db
        .prepare('SELECT name, kind FROM entities WHERE id = ? AND character_id = ?')
        .get(grant.resourceId, owner)
      if (!row) return null
      const facts = handle.db
        .prepare('SELECT text FROM entity_facts WHERE entity_id = ? ORDER BY COALESCE(at, created_at) DESC LIMIT 5')
        .all(grant.resourceId)
        .map((item) => item.text)
      return {
        text: `[实体] ${row.name}（${row.kind}）${facts.length > 0 ? `；要点：${facts.join('；')}` : ''}`,
        confidence: 0.5,
      }
    }
    // v3.8.1（U2）：持续事项也走同一套授权交付（只交付引用与短文本，不复制扩展正文）。
    if (grant.resourceType === 'continuity_record') {
      const store = continuityStore()
      if (store === null) return null
      const record = store.getRecord(String(grant.resourceId ?? ''), { characterId: owner })
      if (record === null) return null
      const parts = [`[事项] ${record.title}（${record.status}）`]
      if (typeof record.summary === 'string' && record.summary.length > 0) parts.push(`摘要：${record.summary}`)
      for (const item of store.listKnowledge(record.recordId, { characterId: owner }).slice(-3)) {
        parts.push(`${item.knowledgeType}：${item.content}`)
      }
      return {
        text: parts.join('；'),
        confidence: 0.5,
        originalType: 'continuity_record',
        occurredAt: null,
      }
    }
    // v3.4.0（规范 6.2/5.9）：curated_summary 使用授权时固化下来的有限摘要。
    if (grant.scope === 'curated_summary') {
      const content = grant.metadata?.content
      if (typeof content !== 'string' || content.trim().length === 0) return null
      return {
        text: `[整理摘要] ${content.trim()}`,
        confidence: Number(grant.metadata?.confidence ?? 0.5),
        originalType: 'curated_summary',
        occurredAt: null,
      }
    }
    return null
  }

  /**
   * Phase 3.4：共享知识失效（授权撤销/共享撤销/过期）时，
   * 把接收角色基于它形成的观点标记为 challenged（保留历史，不删除）。
   */
  function reevaluateSharedBeliefs(shared, reason) {
    const cognition = cognitionStore()
    if (cognition === null || shared === null) return []
    const beliefs = cognition.beliefsBySharedKnowledge(shared.recipientCharacterId, shared.id)
    const changed = []
    for (const belief of beliefs) {
      if (belief.status === 'superseded') continue
      // v3.3.2（审查 M1）：重复撤销/重试不应重复 challenge。
      if (belief.status === 'challenged' && belief.evidenceRefs.includes(shared.id)) continue
      try {
        // v3.3.4（复核 N4）：challenge 与 belief_changes 同事务；失败只回滚该条，
        // 调用方（再次撤销/显式 re-evaluate）可以重试补历史。
        const updated = inTransaction(() =>
          cognition.challengeBelief(belief.id, {
            characterId: shared.recipientCharacterId,
            evidenceRefs: [shared.id],
            reason,
            sourceTurnId: null,
          }),
        )
        if (updated !== null) changed.push(updated)
      } catch (error) {
        log('shared-reevaluate-failed', {
          sharedKnowledgeId: shared.id,
          beliefId: belief.id,
          message: error?.message ?? String(error),
        })
      }
    }
    return changed
  }

  /** 把无法归属的数据放进隔离区（绝不抛；失败只记日志）。 */
  function quarantineRow(sourceTable, sourceId, payload, reason) {
    if (handle === undefined) return false
    try {
      handle
        .prepare(
          `INSERT INTO memory_quarantine(id, source_table, source_id, payload, reason, schema_from, created_at)
           VALUES(?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          shortId('q'),
          String(sourceTable ?? 'unknown'),
          sourceId === undefined || sourceId === null ? null : String(sourceId),
          JSON.stringify(payload ?? null),
          String(reason ?? 'unknown'),
          SCHEMA_VERSION,
          new Date().toISOString(),
        )
      return true
    } catch (error) {
      log('quarantine-failed', { table: sourceTable, reason, message: error?.message ?? String(error) })
      return false
    }
  }

  /** 隔离区计数（`/brain health` 与测试用）。 */
  function quarantineCount() {
    if (handle === undefined) return 0
    try {
      return Number(handle.prepare('SELECT COUNT(*) AS c FROM memory_quarantine').get()?.c) || 0
    } catch {
      return 0
    }
  }

  /**
   * 查询选项 → 角色过滤（v2.5.0 验收修订）。
   *
   * 优先级：`boundary`（唯一权威） > 显式 `characterId` > `undefined`（仅内部/管理面）。
   * 返回 `null` 表示拒绝：调用方必须返回空结果，不得执行不过滤的查询。
   */
  function scopeFromOptions(options = {}) {
    // v3.3.7（复核 D1）：内部作用域用 WeakMap 登记，Proxy 无法伪造。
    if (options !== null && typeof options === 'object' && INTERNAL_SCOPES.has(options)) {
      return INTERNAL_SCOPES.get(options)
    }
    if (options.boundary !== undefined && options.boundary !== null) {
      if (!isTrustedBoundary(options.boundary)) return null
      const result = boundaryResult(options.boundary)
      return result.allowed ? result.characterId : null
    }
    if (typeof options.sessionId === 'string' && options.sessionId.length > 0) {
      const characterId = characterForSession(options.sessionId)
      if (characterId === null) return null
      // 同时给 characterId 时只作为一致性校验，不作为身份来源。
      if (
        typeof options.characterId === 'string' &&
        options.characterId.length > 0 &&
        options.characterId !== characterId
      ) {
        return null
      }
      return characterId
    }
    // v3.3.7（复核 D9）：裸 characterId 在任何部署都拒绝，不能当身份来源。
    if (typeof options.characterId === 'string' && options.characterId.length > 0) return null
    // 单角色部署允许无作用域的 self 回退（旧行为）。
    return identityPolicyNow() === 'self-fallback' ? DEFAULT_CHARACTER_ID : null
  }

  // -------------------------------------------------------------------------
  // v2.3.5（P0.5）：U 层（设备级用户档案；只收显式声明与安全字段）
  // -------------------------------------------------------------------------

  /** DB 行 → U 字段对象（camelCase）。 */
  function rowToUserProfile(row) {
    if (row === undefined || row === null) return undefined
    return {
      field: row.field,
      value: row.value,
      shareable: Number(row.shareable) || 0,
      safety: Number(row.safety) || 0,
      pinned: Number(row.pinned) || 0,
      confirmed: Number(row.confirmed) || 0,
      source: typeof row.source === 'string' && row.source.length > 0 ? row.source : 'user_declared',
      updatedAt: row.updated_at,
    }
  }

  /** U 层全部字段（按白名单顺序）。 */
  function listUserProfile() {
    const rows = handle.prepare('SELECT * FROM user_profile').all().map(rowToUserProfile)
    const order = new Map(USER_PROFILE_FIELDS.map((field, index) => [field, index]))
    return rows.sort((left, right) => (order.get(left.field) ?? 99) - (order.get(right.field) ?? 99))
  }

  /**
   * 写一个 U 字段（**只有显式写入路径**会调用这里；自动抽取永远不写 U）。
   *
   * - 白名单外的字段直接拒绝（`{ok:false, reason:'unknown-field'}`）；
   * - 安全字段（过敏/禁忌/医疗警告/紧急联系人）强制 `safety=1`、`pinned=1`、`shareable=1`；
   * - 用户显式声明默认 `source='user_declared'`、`confirmed=1`（迁移来的旧名字是 `inferred/0`）。
   *
   * @param {{field: string, value: string, shareable?: boolean|number, safety?: boolean|number,
   *          pinned?: boolean|number, confirmed?: boolean|number, source?: string}} input
   * @returns {{ok: boolean, field?: string, reason?: string, profile?: object}}
   */
  function upsertUserProfile(input = {}) {
    const field = String(input?.field ?? '').trim()
    if (!USER_PROFILE_FIELDS.includes(field)) {
      return { ok: false, reason: 'unknown-field', field }
    }
    const value = String(input?.value ?? '').trim()
    if (value.length === 0) return { ok: false, reason: 'empty-value', field }
    const safetyField = USER_PROFILE_SAFETY_FIELDS.includes(field)
    const safety = input?.safety === undefined ? (safetyField ? 1 : 0) : input.safety ? 1 : 0
    const pinned = input?.pinned === undefined ? (safety ? 1 : 0) : input.pinned ? 1 : 0
    const shareable = input?.shareable === undefined ? (safety ? 1 : 1) : input.shareable ? 1 : 0
    const source =
      typeof input?.source === 'string' && input.source.length > 0
        ? input.source
        : field === 'name' && input?.confirmed === 0
          ? 'inferred'
          : 'user_declared'
    const confirmed =
      input?.confirmed === undefined ? (source === 'user_declared' ? 1 : 0) : input.confirmed ? 1 : 0
    const at = new Date().toISOString()
    handle
      .prepare(
        `INSERT INTO user_profile(field, value, shareable, safety, pinned, confirmed, source, updated_at)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(field) DO UPDATE SET value = excluded.value, shareable = excluded.shareable,
           safety = excluded.safety, pinned = excluded.pinned, confirmed = excluded.confirmed,
           source = excluded.source, updated_at = excluded.updated_at`,
      )
      .run(field, value, shareable, safety, pinned, confirmed, source, at)
    log('user-profile-set', { field, safety, pinned, shareable, confirmed, source })
    return { ok: true, field, profile: rowToUserProfile(handle.prepare('SELECT * FROM user_profile WHERE field = ?').get(field)) }
  }

  /** U 层里**可以注入给角色**的字段：shareable=1，或 safety/pinned（安全字段无条件包含）。 */
  function userProfileForPrompt() {
    return listUserProfile().filter((row) => row.shareable === 1 || row.safety === 1 || row.pinned === 1)
  }

  // -------------------------------------------------------------------------
  // v2.3.6（P0.6）：能力档案 K（用户级）+ 三级护栏 + 护栏日志
  // -------------------------------------------------------------------------

  /** 能力仓库（懒创建；共用同一个 DB 句柄）。 */
  function competenceStore() {
    if (handle === undefined) return null
    if (competence === undefined || competence === null) {
      competence = createCompetenceStore({ handle, log })
      competence.setDefaultDomain(competenceDomain)
    }
    return competence
  }

  /** 设置默认能力域（context 层按 `role.domain` 调用；返回生效值）。 */
  function setCompetenceDomain(domain) {
    competenceDomain = normalizeDomain(domain)
    if (competence !== undefined && competence !== null) competence.setDefaultDomain(competenceDomain)
    return competenceDomain
  }

  /** 当前默认域。 */
  function competenceDomainOf() {
    return competenceDomain
  }

  /** 读一条能力档案（含 E 分项/衰减；`domain` 缺省用默认域）。 */
  function competenceOf(domain) {
    const store = competenceStore()
    if (!store) return null
    return store.get(domain === undefined ? competenceDomain : domain)
  }

  /** 列出所有域的能力档案（`/brain competence` 用）。 */
  function competenceList() {
    const store = competenceStore()
    return store ? store.list() : []
  }

  /** 用户显式改档（`'auto'`/null = 回到证据档）。 */
  function setDeclaredLevel(domain, level) {
    const store = competenceStore()
    if (!store) return null
    return store.setDeclaredLevel(domain === undefined ? competenceDomain : domain, level)
  }

  /** 能力档案的可解释视图（纯函数风格；缺省读库）。 */
  function explainCompetence(domain, options = {}) {
    const store = competenceStore()
    const key = domain === undefined ? competenceDomain : normalizeDomain(domain)
    if (options && (options.declared !== undefined || options.evidenceState !== undefined)) {
      return explainCompetencePure({
        domain: key,
        declared: options.declared,
        evidenceState: options.evidenceState,
        evidence: options.evidence,
      })
    }
    if (!store) return explainCompetencePure({ domain: key })
    return store.get(key)
  }

  /** U 层里带 safety/pinned 的字段 → 硬安全文本（护栏 allergies/禁忌用）。 */
  function safetyTextsFromProfile() {
    try {
      return listUserProfile()
        .filter((row) => row.safety === 1 || row.pinned === 1)
        .map((row) => `${USER_PROFILE_LABELS[row.field] ?? row.field}：${row.value}`)
    } catch {
      return []
    }
  }

  /**
   * 评估一次护栏并把结果落 `guardrail_log`（每次 evaluate 一行）。
   *
   * **硬安全检查始终执行**（与能力档位无关）；不可逆动作永远 `requiresConfirm`。
   *
   * @param {{domain?: string, text?: string, sessionId?: string, turn?: number,
   *          rules?: string[], redlines?: string[], safety?: string[],
   *          irreversible?: boolean, refuseAllowed?: boolean}} [input]
   * @returns {object} guardrail.evaluateGuardrail 的结果（含 tier/hardChecks/objection/requiresConfirm）。
   */
  function evaluateGuardrail(input = {}) {
    const domain = setCompetenceDomain(input.domain ?? competenceDomain)
    const record = competenceOf(domain)
    const safety =
      Array.isArray(input.safety) && input.safety.length > 0 ? input.safety : safetyTextsFromProfile()
    const result = evaluateGuardrailPure({
      domain,
      text: input.text ?? '',
      competence: record,
      rules: Array.isArray(input.rules) ? input.rules : [],
      redlines: Array.isArray(input.redlines) ? input.redlines : [],
      safety,
      irreversible: input.irreversible === true,
      refuseAllowed: input.refuseAllowed === true,
    })
    logGuardrail({
      sessionId: input.sessionId,
      turn: input.turn,
      domain,
      tier: result.tier,
      level: result.level,
      hardChecks: result.hardChecks,
      action: result.requiresConfirm ? 'confirm' : 'answer',
    })
    return result
  }

  /** 写一条护栏日志（`evaluateGuardrail` 内自动调用；也可手动补记）。 */
  function logGuardrail(input = {}) {
    if (handle === undefined) return null
    const entry = {
      id: shortId('gr'),
      sessionId: typeof input.sessionId === 'string' && input.sessionId.length > 0 ? input.sessionId : null,
      turn: Number.isFinite(Number(input.turn)) ? Math.round(Number(input.turn)) : null,
      domain: normalizeDomain(input.domain ?? competenceDomain),
      tier: typeof input.tier === 'string' ? input.tier : null,
      level: normalizeLevel(input.level),
      hardChecks: Array.isArray(input.hardChecks) ? input.hardChecks : [],
      action: typeof input.action === 'string' && input.action.length > 0 ? input.action : 'answer',
      at: typeof input.at === 'string' && Number.isFinite(Date.parse(input.at)) ? input.at : new Date().toISOString(),
    }
    try {
      handle
        .prepare(
          `INSERT OR IGNORE INTO guardrail_log(id, session_id, turn, domain, tier, level, hard_checks, action, at)
           VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          entry.id,
          entry.sessionId,
          entry.turn,
          entry.domain,
          entry.tier,
          entry.level,
          JSON.stringify(entry.hardChecks),
          entry.action,
          entry.at,
        )
    } catch (error) {
      log('guardrail-log-failed', { message: error?.message ?? String(error) })
      return null
    }
    return entry
  }

  /** 最近护栏日志（`/brain competence` 观测用）。 */
  function guardrailLog(limit = 20) {
    if (handle === undefined || limit <= 0) return []
    try {
      return handle
        .prepare('SELECT * FROM guardrail_log ORDER BY at DESC, rowid DESC LIMIT ?')
        .all(Math.min(200, Math.max(1, Number(limit) || 20)))
        .map((row) => ({
          id: row.id,
          sessionId: row.session_id,
          turn: row.turn,
          domain: row.domain,
          tier: row.tier,
          level: row.level,
          hardChecks: (() => {
            try {
              return JSON.parse(row.hard_checks ?? '[]')
            } catch {
              return []
            }
          })(),
          action: row.action,
          at: row.at,
        }))
    } catch {
      return []
    }
  }

  /** 证据信号（只接已有信号；调用方给 domain 缺省用默认域）。 */
  function noteCompetenceSignal(signal, options = {}) {
    const store = competenceStore()
    if (!store) return null
    return store.noteSignal(options.domain ?? competenceDomain, signal, options)
  }

  /** 本轮注入用的两行：能力档位 + 命中硬安全时的"必须提示"。 */
  function competencePromptLines(input = {}) {
    const domain = setCompetenceDomain(input.domain ?? competenceDomain)
    const record = competenceOf(domain)
    const safety =
      Array.isArray(input.safety) && input.safety.length > 0 ? input.safety : safetyTextsFromProfile()
    const result = evaluateGuardrailPure({
      domain,
      text: input.text ?? '',
      competence: record,
      rules: Array.isArray(input.rules) ? input.rules : [],
      redlines: Array.isArray(input.redlines) ? input.redlines : [],
      safety,
      irreversible: input.irreversible === true,
      refuseAllowed: false,
    })
    // 每次评估都留一行（含"这一轮按什么档位、命中哪些硬检查、是直接给还是等确认"）。
    logGuardrail({
      sessionId: input.sessionId,
      turn: input.turn,
      domain,
      tier: result.tier,
      level: result.level,
      hardChecks: result.hardChecks,
      action: result.requiresConfirm ? 'confirm' : 'answer',
    })
    return {
      line: renderCompetenceLine({ domain, level: result.level, tier: result.tier }),
      hardSafetyLine: renderHardSafetyLine(result),
      result,
    }
  }

  /**
   * v2.3.7：只读曝光数据（`recall_item_stats.injected`），供 context 的 access shadow 使用。
   *
   * @param {string[]} ids 记忆 id（fact id / episode id / turn id 都可能）。
   * @returns {{available: boolean, exposure: Record<string, number>}}
   *   `available:false` 表示拿不到学习层/表（access 按 exposure=0 计算，日志会标出来）。
   */
  function recallExposure(ids) {
    const list = [...new Set((Array.isArray(ids) ? ids : []).filter((id) => typeof id === 'string' && id.length > 0))].slice(0, 200)
    if (handle === undefined || list.length === 0) return { available: false, exposure: {} }
    try {
      const placeholders = list.map(() => '?').join(',')
      const rows = handle
        .prepare(`SELECT memory_id, injected FROM recall_item_stats WHERE memory_id IN (${placeholders})`)
        .all(...list)
      const exposure = {}
      for (const row of rows) exposure[row.memory_id] = Number(row.injected) || 0
      return { available: true, exposure }
    } catch {
      return { available: false, exposure: {} }
    }
  }

  /**
   * v2.3.7（P2 即时体验 X）：记录一轮的 felt 标签（最多 2 个；同会话同 turn 幂等）。
   *
   * @param {{sessionId?: string, turn?: number, labels?: Array<{label: string, intensity?: number}>, at?: string}} input
   * @returns {{inserted: number, ids: string[], characterId?: string}}
   */
  function recordExperience(input = {}) {
    if (handle === undefined) return { inserted: 0, ids: [] }
    const sessionId = typeof input.sessionId === 'string' && input.sessionId.length > 0 ? input.sessionId : null
    const turn = Number.isFinite(Number(input.turn)) ? Math.round(Number(input.turn)) : null
    const labels = Array.isArray(input.labels)
      ? input.labels.filter((item) => item && typeof item.label === 'string' && item.label.length > 0).slice(0, 2)
      : []
    if (labels.length === 0) return { inserted: 0, ids: [] }
    // 幂等：同一会话同一 turn 只记一次（sectionText 一轮可能被调用多次）。
    if (turn !== null && sessionId !== null) {
      const exists = handle
        .prepare('SELECT 1 AS ok FROM experience WHERE session_id = ? AND turn = ? LIMIT 1')
        .get(sessionId, turn)
      if (exists !== undefined) return { inserted: 0, ids: [] }
    }
    const characterId =
      sessionId !== null
        ? characterForSession(sessionId)
        : identityPolicyNow() === 'self-fallback'
          ? DEFAULT_CHARACTER_ID
          : null
    if (characterId === null) {
      log('experience-write-denied', { sessionId })
      return { inserted: 0, ids: [], characterId: null }
    }
    if (sessionId === null) log('experience-legacy-self-fallback', { characterId })
    const at = typeof input.at === 'string' && Number.isFinite(Date.parse(input.at)) ? input.at : new Date().toISOString()
    const ids = []
    for (const item of labels) {
      const id = shortId('xp')
      handle
        .prepare(
          'INSERT OR IGNORE INTO experience(id, character_id, session_id, turn, label, intensity, at) VALUES(?, ?, ?, ?, ?, ?, ?)',
        )
        .run(id, characterId, sessionId, turn, item.label, clamp01(item.intensity, 0.3), at)
      ids.push(id)
    }
    return { inserted: ids.length, ids, characterId, at }
  }

  /** 最近的即时体验标签（新→旧；`{characterId}` 只看某角色）。 */
  function recentExperience(limit = 10, options = {}) {
    if (handle === undefined || limit <= 0) return []
    const characterId = scopeFromOptions(options)
    if (characterId === null) return []
    const where = []
    const params = []
    if (typeof options?.sessionId === 'string' && options.sessionId.length > 0) {
      where.push('session_id = ?')
      params.push(options.sessionId)
    }
    if (typeof characterId === 'string' && characterId.length > 0) {
      where.push('character_id = ?')
      params.push(characterId)
    }
    return handle
      .prepare(
        `SELECT * FROM experience ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY at DESC, rowid DESC LIMIT ?`,
      )
      .all(...params, Math.min(100, Math.max(1, Number(limit) || 10)))
      .map((row) => ({
        id: row.id,
        characterId: row.character_id,
        sessionId: row.session_id,
        turn: row.turn,
        label: row.label,
        intensity: Number(row.intensity) || 0.3,
        at: row.at,
      }))
  }

  function init() {
    handle = acquireDatabase({ dbFile, dataDir: dir, log })
    // v2.1.0：召回自学习仓库（共用同一连接；enabled=false 时所有写入都是 no-op）。
    learning = createLearningStore({ handle, config, log })
    // v2.2.0：角色层（"我是谁"）。懒创建是为了让测试能在 init 前拿到 service。
    characters = null
    // v2.3.0：实体层（患者/客户/项目…）。
    entities = null
    loaded = true
    // v3.8.1（R-A2）：没有审批密钥时共享授权永久 pending；启动日志必须显式告警，不能静默。
    const approval = approvalKeyStatus()
    if (approval.configured) {
      log('approval-key-ready', { source: approval.source })
    } else {
      log('approval-key-missing', {
        hint: '未配置审批密钥（config.approvalKey / DSH_BRAIN_APPROVAL_KEY / DSH_BRAIN_APPROVAL_KEY_FILE）；跨角色共享授权将永久 pending（fail-closed）',
      })
    }
    // 一次性清洗历史摘要/情节里混入的模板化噪声（幂等）。
    scrubSummaryNoise()
    scrubEpisodeNoise()
    writeMarkdown()
    const counts = service.counts()
    log('memory-loaded', { dir, dbFile, turns: counts.turns, userFacts: counts.facts.user, selfFacts: counts.facts.self, userName: service.profile().userName, events: counts.events, systemTurns: counts.systemTurns, learning: config.recallLearningEnabled !== false })
    return service
  }

  /** 计数汇总。 */
  function counts() {
    const turns = Number(handle.prepare('SELECT COUNT(*) AS c FROM memory_turns').get()?.c) || 0
    const systemTurns = Number(handle.prepare("SELECT COUNT(*) AS c FROM memory_turns WHERE origin = 'system'").get()?.c) || 0
    const events = Number(handle.prepare('SELECT COUNT(*) AS c FROM memory_events').get()?.c) || 0
    const facts = {
      user: Number(handle.prepare("SELECT COUNT(*) AS c FROM memory_facts WHERE side = 'user'").get()?.c) || 0,
      self: Number(handle.prepare("SELECT COUNT(*) AS c FROM memory_facts WHERE side = 'self'").get()?.c) || 0,
    }
    // v2.3.2：按作用域分布（global / session / entity / character），/brain memory 会展示。
    const factsByScope = { global: 0, session: 0, entity: 0, character: 0 }
    for (const row of handle.prepare('SELECT scope_kind AS kind, COUNT(*) AS c FROM memory_facts GROUP BY scope_kind').all()) {
      const key = FACT_SCOPE_KINDS.includes(row.kind) ? row.kind : 'global'
      factsByScope[key] += Number(row.c) || 0
    }
    const summaryChars = {
      user: 0,
      self: 0,
    }
    for (const row of handle.prepare('SELECT side, chars FROM memory_summaries').all()) {
      summaryChars[row.side] = Number(row.chars) || 0
    }
    const lastTurnAt = handle.prepare('SELECT at FROM memory_turns ORDER BY rowid DESC LIMIT 1').get()?.at ?? null
    const episodes = Number(handle.prepare('SELECT COUNT(*) AS c FROM memory_episodes').get()?.c) || 0
    const unconsolidated = Number(handle.prepare('SELECT COUNT(*) AS c FROM memory_turns WHERE consolidated = 0').get()?.c) || 0
    const consolidated = Number(handle.prepare('SELECT COUNT(*) AS c FROM memory_turns WHERE consolidated <> 0').get()?.c) || 0
    const archived = Number(handle.prepare('SELECT COUNT(*) AS c FROM memory_turns WHERE archived <> 0').get()?.c) || 0
    const archives = Number(handle.prepare('SELECT COUNT(*) AS c FROM memory_archives').get()?.c) || 0
    // v2.3.1：对象档案计数（reset 后应为 0；/brain patient 也据此判断是否为空）。
    const entities = Number(handle.prepare('SELECT COUNT(*) AS c FROM entities').get()?.c) || 0
    return {
      turns,
      systemTurns,
      events,
      facts,
      factsByScope,
      summaryChars,
      collected: turns,
      lastTurnAt,
      episodes,
      unconsolidated,
      consolidated,
      archived,
      archives,
      entities,
      lastConsolidateAt: getMetaValue(handle, 'memory.last_consolidate_at') ?? null,
    }
  }

  /** brain.md 写盘节流：默认 2s 内最多一次（`force` 可绕过，见 writeMarkdown）。 */
  const MARKDOWN_THROTTLE_MS = 2000
  let markdownLastWriteAt = 0
  let markdownDirty = false
  let markdownTimer = null

  /** 写入 brain.md 镜像（从 DB 读取；默认节流，`force` 时立即写）。 */
  function writeMarkdown(force = false) {
    if (!config.writeMarkdown || handle === undefined) return
    const nowMs = Date.now()
    if (!force && nowMs - markdownLastWriteAt < MARKDOWN_THROTTLE_MS) {
      // 节流窗口内：只记脏标记，到点再补写一次（避免每轮同步全量重写阻塞采集回调）。
      markdownDirty = true
      if (markdownTimer === null) {
        markdownTimer = setTimeout(() => {
          markdownTimer = null
          if (!markdownDirty) return
          markdownDirty = false
          writeMarkdown(true)
        }, Math.max(0, MARKDOWN_THROTTLE_MS - (Date.now() - markdownLastWriteAt)))
        markdownTimer.unref?.()
      }
      return
    }
    markdownLastWriteAt = nowMs
    markdownDirty = false
    try {
      const kindLabel = {
        profile: '身份',
        preference: '偏好',
        project: '在做的事',
        promise: '约定',
        event: '事件',
        style: '沟通风格',
        memory: '记忆',
        relation: '关系',
        habit: '习惯',
        other: '其它',
      }
      // v2.5.0：brain.md 是单角色镜像；多角色部署只镜像默认角色，避免把别的角色写到磁盘。
      const mirrorCharacter = (() => {
        try {
          if (identityPolicyNow() !== 'self-fallback') return DEFAULT_CHARACTER_ID
          const row = handle
            .prepare(
              'SELECT character_id, COUNT(*) AS c FROM memory_turns GROUP BY character_id ORDER BY c DESC LIMIT 1',
            )
            .get()
          return typeof row?.character_id === 'string' && row.character_id.length > 0
            ? row.character_id
            : DEFAULT_CHARACTER_ID
        } catch {
          return DEFAULT_CHARACTER_ID
        }
      })()
      const lines = [
        '# DSH 助手大脑 · 双向记忆',
        '',
        `> 由 DSH 插件 @shenyue/dsh-brain（SQLite 存储）自动生成，最近更新：${new Date().toISOString()}`,
        `> 数据库：${dbFile}`,
        '> 情绪与人格请查 `/brain mood`、`/brain persona`。',
        '',
        '## 关于用户（user 侧）',
        '',
      ]
      const userFacts = handle
        .prepare("SELECT * FROM memory_facts WHERE side = 'user' AND character_id = ? ORDER BY weight DESC, last_seen_at DESC")
        .all(mirrorCharacter)
        .map(rowToFact)
      if (userFacts.length === 0) lines.push('（还没有抽取到关于用户的事实）')
      for (const fact of userFacts) {
        lines.push(`- [${kindLabel[fact.kind] ?? '其它'}] ${oneLine(fact.text, 120)}（权重 ${fact.weight.toFixed(2)}，见过 ${fact.hits} 次）`)
      }
      lines.push('', '## 关于我自己（self 侧）', '')
      const selfFacts = handle
        .prepare("SELECT * FROM memory_facts WHERE side = 'self' AND character_id = ? ORDER BY weight DESC, last_seen_at DESC")
        .all(mirrorCharacter)
        .map(rowToFact)
      if (selfFacts.length === 0) lines.push('（还没有抽取到关于助手自己的事实）')
      for (const fact of selfFacts) {
        lines.push(`- [${kindLabel[fact.kind] ?? '其它'}] ${oneLine(fact.text, 120)}（权重 ${fact.weight.toFixed(2)}，见过 ${fact.hits} 次）`)
      }
      const summaries = summariesForCharacter(mirrorCharacter)
      lines.push('', '## 长期记忆摘要（user 侧）', '', summaries.user.text.length > 0 ? summaries.user.text : '（还没有生成）')
      lines.push('', '## 长期记忆摘要（self 侧）', '', summaries.self.text.length > 0 ? summaries.self.text : '（还没有生成）')
      // 情节记忆：后台消化产出的「小摘要 + 原文指针」，供工作记忆检索。
      const episodes = service.episodes(12, { characterId: mirrorCharacter })
      lines.push('', '## 情节记忆（最近）', '')
      if (episodes.length === 0) lines.push('（还没有生成情节记忆；后台消化会在攒够几轮后静默进行）')
      for (const episode of episodes) {
        lines.push(
          `- [${episode.at}] ${oneLine(episode.summary, 160)}（重要度 ${episode.salience.toFixed(2)}，涉及 ${episode.turnIds.length} 轮）`,
        )
      }
      const countsNow = service.counts()
      lines.push('', `> 上次整理：${countsNow.lastConsolidateAt ?? '（还没有）'}；未整理轮次 ${countsNow.unconsolidated} 轮。`)
      lines.push('', '## 最近对话', '')
      const turns = handle
        .prepare('SELECT * FROM memory_turns WHERE character_id = ? ORDER BY rowid DESC LIMIT 20')
        .all(mirrorCharacter)
        .map(rowToTurn)
        .filter((turn) => turn.origin !== 'system')
        .reverse()
      if (turns.length === 0) lines.push('（还没有采集到对话）')
      for (const turn of turns) {
        lines.push(`- [${turn.at}] 用户：${oneLine(turn.user, 400)}`)
        lines.push(`  - 助手：${oneLine(turn.assistant, 400)}`)
      }
      lines.push('')
      // v2.3.1：原子写——先写同目录 .tmp 再 rename，崩溃/断电不会留下半截 brain.md。
      fs.mkdirSync(path.dirname(markdownFile), { recursive: true })
      const tmpFile = `${markdownFile}.tmp`
      fs.writeFileSync(tmpFile, lines.join('\n'), 'utf8')
      fs.renameSync(tmpFile, markdownFile)
    } catch (error) {
      log('markdown-failed', { message: error?.message ?? String(error) })
    }
  }

  /** 记录一轮（采集器回调；事务内写轮次 + relation 事实 + 裁剪 + 采集序号）。 */
  function rememberTurn(turn) {
    if (handle === undefined || !loaded) {
      log('memory-write-unavailable', { sessionId: turn?.sessionId ?? null })
      return { ok: false, entry: undefined, evicted: 0, turns: 0, inserted: 0, unavailable: true }
    }
    const sessionId = typeof turn.sessionId === 'string' && turn.sessionId.length > 0 ? turn.sessionId : null
    const seq = Number.isFinite(turn.seq) ? turn.seq : null
    // v2.5.0（验收修订）：可重放的稳定 turn id。
    // 同一 (sessionId, seq) 永远得到同一个 id，配合 INSERT OR IGNORE 与 UNIQUE(session_id, seq)
    // 保证 pending 重放/崩溃恢复不会重复写入。
    const stableId =
      sessionId !== null && seq !== null
        ? `turn-${sessionId.replace(/[^A-Za-z0-9_.-]/gu, '_')}-${seq}`
        : shortId('turn')
    const entry = {
      id: typeof turn.id === 'string' && turn.id.length > 0 ? turn.id : stableId,
      at: typeof turn.at === 'string' ? turn.at : new Date().toISOString(),
      sessionId,
      user: String(turn.user ?? ''),
      assistant: String(turn.assistant ?? ''),
      mood: typeof turn.mood === 'string' ? turn.mood : null,
      seq,
      turn: Number.isFinite(turn.turn) ? Math.round(turn.turn) : null,
      origin: turn.origin === 'system' ? 'system' : turn.origin === 'assistant' ? 'assistant' : 'user',
    }
    // v3.9.0（任务书 P0-01）：采集器已把首次接收时固定的角色放进 turn.characterId。
    // 有固定归属时不得被写入那一刻的会话绑定改判；没有固定归属才走当前 Boundary。
    // 无法确认归属的写入进隔离区，绝不回退到别的角色。
    const fixedOwner =
      typeof turn.characterId === 'string' && turn.characterId.trim().length > 0 ? turn.characterId.trim() : null
    let characterId = null
    let denialReason = null
    if (fixedOwner !== null) {
      if (characterExists(fixedOwner)) characterId = fixedOwner
      else denialReason = 'unknown-character'
    } else {
      const boundary = boundaryFor(entry.sessionId)
      const writeScope = boundaryResult(boundary)
      if (writeScope.allowed) characterId = writeScope.characterId
      else denialReason = boundary.reason
    }
    if (characterId === null) {
      quarantineRow('memory_turns', entry.id, entry, denialReason ?? 'denied')
      log('memory-write-denied', {
        table: 'memory_turns',
        sessionId: entry.sessionId,
        reason: denialReason,
        characterId: fixedOwner,
      })
      return { ok: false, entry: undefined, evicted: 0, turns: counts().turns, inserted: 0, quarantined: true }
    }
    let inserted = 0
    let evicted = 0
    handle.transaction(() => {
      if (entry.seq === null) {
        // 无 seq 的轮次（手工写入）不做 UNIQUE 幂等，直接插入。
        const result = handle
          .prepare(
            `INSERT INTO memory_turns(id, session_id, seq, turn, at, user_text, assistant_text, mood, provider, model, origin, character_id)
             VALUES(?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            entry.id,
            entry.sessionId,
            entry.turn,
            entry.at,
            entry.user,
            entry.assistant,
            entry.mood,
            null,
            null,
            entry.origin,
            characterId,
          )
        inserted = Number(result.changes) || 0
      } else {
        const result = handle
          .prepare(
            `INSERT OR IGNORE INTO memory_turns(id, session_id, seq, turn, at, user_text, assistant_text, mood, provider, model, origin, character_id)
             VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            entry.id,
            entry.sessionId,
            entry.seq,
            entry.turn,
            entry.at,
            entry.user,
            entry.assistant,
            entry.mood,
            null,
            null,
            entry.origin,
            characterId,
          )
        inserted = Number(result.changes) || 0
      }
      if (inserted === 0) return

      // 关系进展：self 侧按角色维护一条 relation 事实，随轮数缓慢加权。
      const relation = handle
        .prepare("SELECT * FROM memory_facts WHERE side = 'self' AND kind = 'relation' AND character_id = ? LIMIT 1")
        .get(characterId)
      // v2.5.1：关系成长只按**本角色**的轮数计，不用全库轮次（否则别的角色聊得多会把关系推高）。
      const totalTurns =
        Number(handle.prepare('SELECT COUNT(*) AS c FROM memory_turns WHERE character_id = ?').get(characterId)?.c) || 1
      if (relation === undefined) {
        insertFactRow({
          id: shortId('fact'),
          side: 'self',
          text: '和用户的关系在慢慢变熟',
          kind: 'relation',
          weight: 0.35,
          createdAt: entry.at,
          lastSeenAt: entry.at,
          hits: 1,
          scopeKind: 'character',
          scopeId: characterId,
          characterId,
        })
      } else {
        handle
          .prepare('UPDATE memory_facts SET hits = hits + 1, weight = ?, last_seen_at = ? WHERE id = ?')
          .run(Math.min(0.95, 0.3 + totalTurns * 0.01), entry.at, relation.id)
      }

      // v3.9.0（任务书 P1-03 / 长期记忆绝对无损）：**不再因 maxTurns 删除任何原文轮次**。
      // 旧实现按会话 DELETE「未归档且未消化」的最早轮次（且不带 character_id 条件）；
      // 容量只能约束当前上下文/索引，不能删除长期记忆。原文保留，consolidated 才是
      // 是否已整理的唯一标记；maxTurns 不再产生删除。
      evicted = 0
      // v3.12.0（Phase 5 D1）：新原文入库后增量维护可重建倒排索引（只索引派生表，不动原文）。
      try {
        recall5Store()?.indexTurn({
          id: entry.id,
          characterId,
          user: entry.user,
          assistant: entry.assistant,
        })
      } catch (error) {
        log('recall5-index-hook-failed', { message: error?.message ?? String(error) })
      }
    })
    // v3.9.0（P0-01）：同一 (session, seq) 已有别的角色的轮次 → 不能把重放当成功吞掉。
    if (inserted === 0 && entry.seq !== null && entry.sessionId !== null) {
      const existingOwner = handle
        .prepare('SELECT character_id FROM memory_turns WHERE session_id = ? AND seq = ?')
        .get(entry.sessionId, entry.seq)
      if (existingOwner !== undefined && existingOwner.character_id !== characterId) {
        log('memory-turn-owner-conflict', {
          sessionId: entry.sessionId,
          seq: entry.seq,
          owner: characterId,
          existingOwner: existingOwner.character_id,
        })
        return {
          ok: false,
          entry: undefined,
          evicted,
          turns: counts().turns,
          inserted: 0,
          conflict: true,
        }
      }
    }
    if (inserted > 0) {
      writeMarkdown()
      log('memory-turn', {
        turnId: entry.id,
        sessionId: entry.sessionId,
        seq: entry.seq,
        evicted,
        characterId,
      })
    }
    return { ok: true, entry: inserted > 0 ? entry : undefined, evicted, turns: counts().turns, inserted }
  }

  /**
   * 记录一条系统/工具事件（v2.1.0 隔离区；永不进 user 侧、也不参与召回）。
   * @param {{id?: string, sessionId?: string, seq?: number, at?: string, kind?: string, text: string, meta?: object}} event
   */
  function rememberEvent(event) {
    const text = String(event?.text ?? '').trim()
    if (text.length === 0) return { inserted: 0 }
    const id =
      typeof event?.id === 'string' && event.id.length > 0
        ? event.id
        : shortId(`evt-${typeof event?.kind === 'string' ? event.kind : 'system'}`)
    try {
      const result = handle
        .prepare(
          `INSERT OR IGNORE INTO memory_events(id, session_id, seq, at, kind, text, meta, character_id)
           VALUES(?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          typeof event?.sessionId === 'string' ? event.sessionId : null,
          Number.isFinite(Number(event?.seq)) ? Number(event.seq) : null,
          typeof event?.at === 'string' ? event.at : new Date().toISOString(),
          typeof event?.kind === 'string' && event.kind.length > 0 ? event.kind : 'system',
          text,
          event?.meta === undefined ? null : JSON.stringify(event.meta),
          typeof event?.characterId === 'string' && event.characterId.length > 0 ? event.characterId : null,
        )
      const inserted = Number(result.changes) || 0
      if (inserted > 0) log('memory-event', { kind: event?.kind ?? 'system', sessionId: event?.sessionId ?? null, seq: event?.seq ?? null })
      return { inserted, id }
    } catch (error) {
      log('memory-event-failed', { message: error?.message ?? String(error) })
      return { inserted: 0, id }
    }
  }

  /** 最近的系统/工具事件（新→旧；v3.9.5 只返回当前作用域角色的事件）。 */
  function events(limit = 10, options = {}) {
    if (limit <= 0) return []
    const characterId = scopeFromOptions(options)
    if (characterId === null) return []
    return handle
      .prepare(
        `SELECT * FROM memory_events ${characterId === undefined ? '' : 'WHERE character_id = ?'} ORDER BY at DESC, rowid DESC LIMIT ?`,
      )
      .all(...(characterId === undefined ? [limit] : [characterId, limit]))
      .map((row) => ({
        id: row.id,
        sessionId: row.session_id,
        seq: row.seq,
        at: row.at,
        kind: row.kind,
        text: row.text,
        meta: (() => {
          try {
            return row.meta ? JSON.parse(row.meta) : null
          } catch {
            return null
          }
        })(),
      }))
  }

  /** 插入一条事实（不做相似度合并，调用方负责判断）；返回是否真的插入（UNIQUE 忽略时 false）。 */
  function insertFactRow(fact) {
    const norm = normalizeFactText(fact.text)
    const scope = normalizeFactScope(fact.scopeKind, fact.scopeId)
    const sourceKind = normalizeFactSource(fact.sourceKind)
    // v2.5.0（验收修订）：运行时写入**必须显式给出角色**，不再用数据库/代码默认值兜底。
    const characterId =
      typeof fact.characterId === 'string' && fact.characterId.trim().length > 0 ? fact.characterId.trim() : ''
    if (characterId.length === 0) {
      log('fact-missing-character', { factId: fact.id ?? null, side: fact.side ?? null })
      return false
    }
    const result = handle
      .prepare(
        `INSERT OR IGNORE INTO memory_facts(id, side, text, norm, kind, weight, hits, created_at, last_seen_at, scope_kind, scope_id, source_session, source_kind, n_plus, n_minus, character_id, source_turn_id, source_algorithm, source_model)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        fact.id,
        fact.side,
        fact.text,
        norm,
        fact.kind,
        fact.weight,
        fact.hits,
        fact.createdAt,
        fact.lastSeenAt,
        scope.scopeKind,
        scope.scopeId,
        typeof fact.sourceSession === 'string' && fact.sourceSession.length > 0 ? fact.sourceSession : null,
        sourceKind,
        Number.isFinite(Number(fact.nPlus)) ? Math.max(0, Math.round(Number(fact.nPlus))) : 0,
        Number.isFinite(Number(fact.nMinus)) ? Math.max(0, Math.round(Number(fact.nMinus))) : 0,
        characterId,
        typeof fact.sourceTurnId === 'string' && fact.sourceTurnId.length > 0 ? fact.sourceTurnId : null,
        typeof fact.sourceAlgorithm === 'string' && fact.sourceAlgorithm.length > 0 ? fact.sourceAlgorithm : null,
        typeof fact.sourceModel === 'string' && fact.sourceModel.length > 0 ? fact.sourceModel : null,
      )
    return (Number(result.changes) || 0) > 0
  }

  /**
   * 一侧事实（默认全部；可给 `{scopeKind, scopeId}` 只看某个作用域，`{characterId}` 只看某角色）。
   * @param {'user'|'self'} [side]
   * @param {{scopeKind?: string, scopeId?: string, characterId?: string}} [options]
   */
  function facts(side, options = {}) {
    if (handle === undefined) return side === undefined ? { user: [], self: [] } : []
    if (side === undefined) return { user: facts('user', options), self: facts('self', options) }
    if (!FACT_SIDES.includes(side)) return []
    const scopeKind = typeof options?.scopeKind === 'string' && options.scopeKind.length > 0 ? options.scopeKind : ''
    // v3.3.6（U1）：只接受可信 boundary / sessionId / 内部已解析角色。
    const characterId = scopeFromOptions(options)
    if (characterId === null) return []
    const where = ['side = ?']
    const params = [side]
    if (scopeKind.length > 0) {
      where.push('scope_kind = ?', 'scope_id = ?')
      params.push(scopeKind, String(options.scopeId ?? ''))
    }
    if (typeof characterId === 'string' && characterId.length > 0) {
      where.push('character_id = ?')
      params.push(characterId)
    }
    const rows = handle
      .prepare(`SELECT * FROM memory_facts WHERE ${where.join(' AND ')} ORDER BY weight DESC, last_seen_at DESC`)
      .all(...params)
    return rows.map(rowToFact)
  }

  /**
   * 一侧给提示词挑选的事实（v2.3.2 按作用域过滤，v2.3.5 起按角色过滤；都在打分之前）。
   *
   * @param {'user'|'self'} side 侧。
   * @param {string} query 本轮输入（相关度）。
   * @param {number} limit 最多几条。
   * @param {{sessionId?: string, characterId?: string, entityIds?: string[], filterEnabled?: boolean}} [scope]
   *   当前上下文的作用域；`characterId` 缺省时按默认角色 `'self'`（单角色行为不变）；
   *   `filterEnabled: false` 退回 v2.3.1 的"全池"行为（排障/滚动升级用）。
   */
  function factsForPrompt(side, query, limit, scope) {
    if (handle === undefined) return []
    if (!FACT_SIDES.includes(side)) return []
    // v2.5.0（Phase 1）：拒绝上下文不读任何角色事实（fail-closed）。
    if (scope?.boundary !== undefined && scope.boundary !== null && isDenied(scope.boundary)) return []
    const hasScope = scope !== undefined && scope !== null
    // v3.3.6（U1）：只从可信 boundary 或 sessionId 解析；没有作用域不读。
    const currentCharacter = hasScope ? scopeFromOptions(scope) : null
    if (currentCharacter === null) return []
    const pool = facts(side, internalScope(currentCharacter))
    if (scope?.filterEnabled === false) return selectFacts(pool, query, limit)
    const effectiveScope = hasScope ? { ...scope, characterId: currentCharacter } : undefined
    const visible = pool.filter((fact) => factVisibleInScope(fact, effectiveScope))
    return selectFacts(visible, query, limit)
  }

  /**
   * 把事实并入一侧：**同一作用域内**相似度 ≥0.8 合并，否则插入；每侧超出上限时淘汰最弱的一条。
   *
   * v2.3.2：`incoming` 的每一项可带自己的 `scopeKind/scopeId`（按来源轮次的会话归因）；
   * 没带时用 `options` 的默认作用域。合并只在同一作用域内发生——同一句话不会在两个对象之间
   * 被合并成一条（那是"把 A 病人的要点合并进 B 病人档案"的另一种形态）。
   *
   * @param {'user'|'self'} side 侧。
   * @param {object[]} incoming 事实。
   * @param {{scopeKind?: string, scopeId?: string, sourceSession?: string}} [options] 默认作用域。
   * @returns {{added: number, merged: number, evicted: number}}
   */
  function mergeIntoDb(side, incoming, options = {}) {
    const allowed = side === 'self' ? SELF_FACT_KINDS : USER_FACT_KINDS
    let added = 0
    let merged = 0
    let evicted = 0
    // v3.9.16（P1-02）：每次事实被某轮/某算法支持时追加证据行（不覆盖旧证据）。
    let evidenceStmt = null
    try {
      evidenceStmt = handle.prepare(
        `INSERT OR IGNORE INTO memory_fact_evidence(fact_id, character_id, turn_id, session_id, source_kind, algorithm, model, created_at)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?)`,
      )
    } catch {
      evidenceStmt = null
    }
    const recordEvidence = (factId, characterId, item, at) => {
      if (evidenceStmt === null) return
      const turnId = typeof item?.sourceTurnId === 'string' && item.sourceTurnId.length > 0 ? item.sourceTurnId : null
      if (turnId === null) return
      try {
        evidenceStmt.run(
          factId,
          characterId,
          turnId,
          typeof item?.sourceSession === 'string' ? item.sourceSession : null,
          normalizeFactSource(item?.sourceKind),
          typeof item?.sourceAlgorithm === 'string' ? item.sourceAlgorithm : null,
          typeof item?.sourceModel === 'string' ? item.sourceModel : null,
          at,
        )
      } catch (error) {
        log('fact-evidence-failed', { factId, message: error?.message ?? String(error) })
      }
    }
    // v2.5.0（Phase 1）：**按角色**加载事实池；淘汰也只能发生在当前角色的池子里。
    // 旧实现 `facts(side)` 是"所有角色一个池"，A 写满会把 B 的事实淘汰掉（P1-1）。
    const rowsByCharacter = new Map()
    const touched = new Set()
    const rowsFor = (characterId) => {
      if (!rowsByCharacter.has(characterId)) {
        rowsByCharacter.set(characterId, facts(side, internalScope(characterId)))
      }
      return rowsByCharacter.get(characterId)
    }
    const now = new Date().toISOString()
    for (const item of incoming) {
      // v2.3.1：相似度用**未截断原文**比较，先判断是不是同一条，再决定入库写截断文本；
      // 否则两条前缀很长、结论不同的长事实会被截成同一段而被误合并。
      const raw = String(item?.text ?? '').replace(/\s+/gu, ' ').trim()
      if (raw.length === 0 || normalizeFactText(raw).length === 0) continue
      const kind = allowed.includes(item.kind) ? item.kind : 'other'
      const weight = clamp01(item.weight ?? KIND_WEIGHT[kind], KIND_WEIGHT[kind])
      const text = trimFactText(raw, config.maxFactChars)
      if (text.length === 0) continue
      const scope = normalizeFactScope(item?.scopeKind ?? options.scopeKind, item?.scopeId ?? options.scopeId)
      const sourceSession =
        typeof item?.sourceSession === 'string' && item.sourceSession.length > 0
          ? item.sourceSession
          : typeof options.sourceSession === 'string' && options.sourceSession.length > 0
            ? options.sourceSession
            : null
      // v2.3.4：来源种类。默认 `consolidated`（旧数据/兜底），写入方显式给 user_said / inferred。
      // 合并到已有事实时**保留原有来源与计数**（不从 user_said 降级成 inferred，也不重置用户的确认）。
      const sourceKind = normalizeFactSource(item?.sourceKind ?? options.sourceKind)
      // v2.5.0（验收修订）：**必须显式归属角色**；缺角色不写入、不猜默认值。
      const characterId =
        (typeof item?.characterId === 'string' && item.characterId.trim().length > 0
          ? item.characterId.trim()
          : typeof options.characterId === 'string' && options.characterId.trim().length > 0
            ? options.characterId.trim()
            : '')
      if (characterId.length === 0) {
        log('fact-missing-character', { side, scopeKind: scope.scopeKind, scopeId: scope.scopeId })
        continue
      }
      const rows = rowsFor(characterId)
      touched.add(characterId)
      const key = scopeKeyOf(scope.scopeKind, scope.scopeId)
      const match = rows.find(
        (row) =>
          scopeKeyOf(row.scopeKind, row.scopeId) === key &&
          factSimilarity(row.text, raw) >= 0.8,
      )
      if (match !== undefined) {
        const nextWeight = Math.min(1, (Number(match.weight) || 0.5) + 0.04)
        const nextHits = (Number(match.hits) || 1) + 1
        // v3.9.0（P1-03）：合并只更新频次/权重/最近时间，不覆盖已有事实正文（原文快照不可变）。
        const sourceTurnId = typeof item?.sourceTurnId === 'string' && item.sourceTurnId.length > 0 ? item.sourceTurnId : null
        const sourceAlgorithm =
          typeof item?.sourceAlgorithm === 'string' && item.sourceAlgorithm.length > 0 ? item.sourceAlgorithm : null
        const sourceModel = typeof item?.sourceModel === 'string' && item.sourceModel.length > 0 ? item.sourceModel : null
        handle
          .prepare(
            `UPDATE memory_facts SET weight = ?, hits = ?, last_seen_at = ?,
               source_turn_id = COALESCE(source_turn_id, ?), source_algorithm = COALESCE(source_algorithm, ?),
               source_model = COALESCE(source_model, ?)
             WHERE id = ?`,
          )
          .run(nextWeight, nextHits, now, sourceTurnId, sourceAlgorithm, sourceModel, match.id)
        Object.assign(match, { weight: nextWeight, hits: nextHits })
        recordEvidence(match.id, characterId, item, now)
        merged += 1
        continue
      }
      // v2.5.0（Phase 1 / D2）：全局硬上限只压缩/拒绝**当前角色**的新写入，
      // 绝不跨角色淘汰（那会把别的角色的记忆"挤掉"）。
      if (config.maxFactsTotal > 0) {
        const total = Number(handle.prepare('SELECT COUNT(*) AS c FROM memory_facts WHERE side = ?').get(side)?.c) || 0
        if (total >= config.maxFactsTotal) {
          log('fact-cap-refused', { side, total, cap: config.maxFactsTotal, characterId })
          continue
        }
      }
      const fact = {
        id: shortId('fact'),
        side,
        text,
        kind,
        weight,
        createdAt: now,
        lastSeenAt: now,
        hits: 1,
        scopeKind: scope.scopeKind,
        scopeId: scope.scopeId,
        sourceSession,
        sourceKind,
        nPlus: 0,
        nMinus: 0,
        characterId,
        sourceTurnId: typeof item?.sourceTurnId === 'string' && item.sourceTurnId.length > 0 ? item.sourceTurnId : null,
        sourceAlgorithm:
          typeof item?.sourceAlgorithm === 'string' && item.sourceAlgorithm.length > 0 ? item.sourceAlgorithm : null,
        sourceModel: typeof item?.sourceModel === 'string' && item.sourceModel.length > 0 ? item.sourceModel : null,
      }
      if (!insertFactRow(fact)) {
        // UNIQUE(side, scope_kind, scope_id, norm) 忽略：同一作用域里已有归一化相同的一条，
        // 按「合并」计（不动文本、hits + 1），不计入 added —— 避免日志和实际库不一致。
        const existing = handle
          .prepare(
            'SELECT * FROM memory_facts WHERE side = ? AND scope_kind = ? AND scope_id = ? AND norm = ? AND character_id = ?',
          )
          .get(side, scope.scopeKind, scope.scopeId, normalizeFactText(text), characterId)
        if (existing !== undefined) {
          handle
            .prepare('UPDATE memory_facts SET hits = hits + 1, weight = ?, last_seen_at = ? WHERE id = ?')
            .run(Math.min(1, (Number(existing.weight) || 0.5) + 0.04), now, existing.id)
          merged += 1
          recordEvidence(existing.id, characterId, item, now)
        }
        continue
      }
      rows.push(fact)
      recordEvidence(fact.id, characterId, item, now)
      added += 1
    }
    // v3.9.0（任务书 P1-03）：不再因 maxFactsPerSide 删除事实。上限只影响注入/召回配额，
    // 不是长期记忆的删除依据（旧实现按保留分数 DELETE 最早事实）。
    let overCap = 0
    for (const characterId of touched) {
      const rows = rowsFor(characterId)
      if (rows.length > config.maxFactsPerSide) overCap += rows.length - config.maxFactsPerSide
    }
    if (overCap > 0) log('fact-cap-retained', { side, overCap, cap: config.maxFactsPerSide })
    return { added, merged, evicted }
  }

  /**
   * 手动新增 / 合并一条事实（可指定作用域；手机端多角色场景传 `scopeKind: 'character'`）。
   *
   * v2.3.4：默认 `sourceKind: 'user_said'`（人工补写=对话里明确的事实），可显式传
   * `inferred` / `tool_result` / `consolidated`。
   */
  function upsertFact(input) {
    const side = FACT_SIDES.includes(input?.side) ? input.side : 'user'
    const text = trimFactText(input?.text, config.maxFactChars)
    if (text.length === 0) throw new Error('事实文本不能为空')
    // v3.3.8（复核 D2）：写入身份只能来自可信 boundary / sessionId / 单角色 self。
    const characterId = scopeFromOptions(input)
    if (characterId === null) {
      throw new Error('事实写入缺少可信角色上下文（boundary/sessionId；多角色裸 characterId 拒绝）')
    }
    const before = new Set(facts(side, internalScope(characterId)).map((fact) => fact.id))
    const result = mergeIntoDb(side, [{ ...input, text }], {
      scopeKind: input?.scopeKind ?? 'character',
      scopeId: input?.scopeId ?? characterId,
      sourceSession: input?.sourceSession,
      sourceKind: normalizeFactSource(input?.sourceKind ?? 'user_said'),
      characterId,
    })
    const userName = extractUserName(text)
    if (side === 'user' && userName) setMeta(handle, 'profile.user_name', userName)
    // 手工改事实：镜像立即落盘（不受 2s 节流影响）。
    writeMarkdown(true)
    log('fact-upsert', {
      side,
      characterId,
      added: result.added,
      merged: result.merged,
      total: facts(side, internalScope(characterId)).length,
    })
    const after = facts(side, internalScope(characterId))
    const addedFact = after.find((fact) => !before.has(fact.id))
    const bestMatch = [...after].sort((left, right) => factSimilarity(right.text, text) - factSimilarity(left.text, text))[0]
    return { fact: addedFact ?? bestMatch ?? null, added: result.added, merged: result.merged, evicted: result.evicted }
  }

  /**
   * v2.3.4（心智回路 P0a）：读取一条事实的置信度与来源。
   *
   * @param {string} id 事实 id。
   * @returns {{id: string, conf: number, sourceKind: string, nPlus: number, nMinus: number, weight: number}|null}
   */
  function confidenceOf(id, options = {}) {
    if (typeof id !== 'string' || id.length === 0) return null
    const characterId = scopeFromOptions(options)
    if (characterId === null) return null
    const row =
      characterId === undefined
        ? handle.prepare('SELECT * FROM memory_facts WHERE id = ?').get(id)
        : handle.prepare('SELECT * FROM memory_facts WHERE id = ? AND character_id = ?').get(id, characterId)
    if (row === undefined) return null
    const fact = rowToFact(row)
    return {
      id: fact.id,
      conf: fact.conf,
      sourceKind: fact.sourceKind,
      nPlus: fact.nPlus,
      nMinus: fact.nMinus,
      weight: fact.weight,
    }
  }

  /**
   * v2.3.4（心智回路 P0a）：用户确认 / 否定一条事实。
   *
   * - `delta > 0`（默认 +1）：`n_plus += 1`；
   * - `delta < 0`（-1）：`n_minus += 1`，并把 `weight` 降 0.05（下限 0.05）。
   * `used/ignored`（召回被用上）不在此处动——那条线只进召回学习/可及性。
   *
   * @param {string} id 事实 id。
   * @param {{delta?: number}} [options]
   * @returns {object|null} `confidenceOf(id)` 的结果；找不到返回 null。
   */
  function confirmFact(id, options = {}) {
    if (typeof id !== 'string' || id.length === 0) return null
    // v3.9.0（P0-03）：身份只从 boundary / sessionId（或模块内部固定作用域）来；
    // 旧实现信任调用方裸传的 options.characterId，任意 Host 可跨角色确认事实。
    const expectedCharacter = scopeFromOptions(options)
    if (expectedCharacter === null) return null
    const row =
      typeof expectedCharacter === 'string' && expectedCharacter.length > 0
        ? handle.prepare('SELECT id, weight FROM memory_facts WHERE id = ? AND character_id = ?').get(id, expectedCharacter)
        : handle.prepare('SELECT id, weight FROM memory_facts WHERE id = ?').get(id)
    if (row === undefined) return null
    const delta = Number.isFinite(Number(options?.delta)) ? Number(options.delta) : 1
    if (delta < 0) {
      // 否定/纠正：计数 -1，同时把权重压一点点（clamp 下限 0.05）。
      const nextWeight = Math.max(0.05, (Number(row.weight) || 0.5) - 0.05)
      handle
        .prepare('UPDATE memory_facts SET n_minus = n_minus + 1, weight = ?, last_seen_at = ? WHERE id = ?')
        .run(nextWeight, new Date().toISOString(), id)
    } else if (delta > 0) {
      handle
        .prepare('UPDATE memory_facts SET n_plus = n_plus + 1, last_seen_at = ? WHERE id = ?')
        .run(new Date().toISOString(), id)
    } else {
      return confidenceOf(id, typeof expectedCharacter === 'string' ? internalScope(expectedCharacter) : {})
    }
    const info = confidenceOf(id, typeof expectedCharacter === 'string' ? internalScope(expectedCharacter) : {})
    // v2.3.6（P0.6）：用户确认/否定也是能力档案的既有证据信号（只接已有信号）。
    try {
      noteCompetenceSignal(delta < 0 ? 'reject' : 'confirm')
    } catch {
      /* 能力证据失败不影响事实计数 */
    }
    writeMarkdown()
    log('fact-confidence', { id, delta: delta < 0 ? -1 : 1, conf: info?.conf ?? null, sourceKind: info?.sourceKind ?? null })
    return info
  }

  /** v2.5.1：注入反馈键（会话+角色）；缺任一项返回 null（不记录、不误确认）。 */
  function lastInjectedKey(sessionId, characterId) {
    const sid = typeof sessionId === 'string' ? sessionId : ''
    const cid = typeof characterId === 'string' ? characterId : ''
    if (sid.length > 0 && cid.length > 0) return `${sid}\u0000${cid}`
    // 单角色部署的代码适配层：旧调用（无会话/角色）落在专用键，仍只影响默认角色；
    // 多角色部署缺身份 = 不记录，绝不跨角色确认。
    return identityPolicyNow() === 'self-fallback' ? '\u0000__legacy_self__' : null
  }

  /**
   * v2.3.4：记住本轮真正注入过的事实 id（下一轮用户文本用它做确认/否定计数）。
   *
   * v2.5.1（P1-3）：按 `sessionId + characterId` 隔离；并发 A/B 会话不会互相覆盖。
   * 缺会话或角色时不记录（宁可不计数，也不误确认别的角色）。
   *
   * @param {string[]} ids 本轮注入的事实 id。
   * @param {{sessionId?: string, characterId?: string}} [options]
   * @returns {number} 实际记录的条数。
   */
  function markFactsInjected(ids, options = {}) {
    const unique = Array.isArray(ids)
      ? [...new Set(ids.filter((id) => typeof id === 'string' && id.length > 0))].slice(0, 50)
      : []
    const key = lastInjectedKey(options.sessionId, options.characterId)
    if (key === null) return 0
    lastInjectedBySession.set(key, unique)
    while (lastInjectedBySession.size > 128) {
      const oldest = lastInjectedBySession.keys().next().value
      if (oldest === undefined) break
      lastInjectedBySession.delete(oldest)
    }
    return unique.length
  }

  /**
   * v2.3.4（P0a 最简反馈）：下一轮用户文本命中确认/否定词 → 给上一轮注入的事实计数。
   *
   * v2.5.1（P1-3）：只取**当前会话+角色**的待反馈列表；确认时再次校验 `character_id`。
   *
   * @param {string} userText 下一轮用户输入。
   * @param {{sessionId?: string, characterId?: string}} [options]
   * @returns {{signal: 'confirm'|'deny'|null, applied: number, ids: string[]}}
   */
  function observeFactFeedback(userText, options = {}) {
    const key = lastInjectedKey(options.sessionId, options.characterId)
    const ids = key === null ? [] : lastInjectedBySession.get(key) ?? []
    if (key !== null) lastInjectedBySession.delete(key)
    const signal = detectFactFeedback(userText)
    if (signal === null || ids.length === 0) return { signal, applied: 0, ids: [] }
    const delta = signal === 'confirm' ? 1 : -1
    const characterId = scopeFromOptions(options)
    if (characterId === null) return { signal, applied: 0, ids: [] }
    const confirmOptions = typeof characterId === 'string' ? internalOwnerScope(characterId, { delta }) : { delta }
    let applied = 0
    for (const id of ids) {
      try {
        if (confirmFact(id, confirmOptions) !== null) applied += 1
      } catch (error) {
        log('fact-feedback-failed', { id, message: error?.message ?? String(error) })
      }
    }
    return { signal, applied, ids }
  }

  /** 删除一条事实（两侧都找）。 */
  function removeFact(id, options = {}) {
    const characterId = scopeFromOptions(options)
    if (characterId === null) return false
    for (const side of FACT_SIDES) {
      const row =
        characterId === undefined
          ? handle.prepare('SELECT * FROM memory_facts WHERE id = ? AND side = ?').get(id, side)
          : handle.prepare('SELECT * FROM memory_facts WHERE id = ? AND side = ? AND character_id = ?').get(id, side, characterId)
      if (row === undefined) continue
      // v3.9.4（P1-03）：删除前先写不可变审计副本到隔离区；审计失败则不删（fail-closed）。
      if (!quarantineRow('memory_facts', row.id, row, 'fact-removed')) {
        log('fact-remove-audit-failed', { id, side })
        return false
      }
      const result = handle.prepare('DELETE FROM memory_facts WHERE id = ? AND side = ?').run(id, side)
      if ((Number(result.changes) || 0) > 0) {
        writeMarkdown(true)
        log('fact-remove', { side, id })
        return true
      }
    }
    return false
  }

  /**
   * 上一轮文本（给上下文层算相关度）。
   * @param {number} limit 条数。
   * @param {{sessionId?: string, characterId?: string}} [options]
   *   v2.3.5：按角色过滤（不传 = 旧行为，全角色）。
   */
  function recentTurns(limit, options = {}) {
    if (handle === undefined) return []
    if (limit <= 0) return []
    const characterId = scopeFromOptions(options)
    if (characterId === null) return []
    const where = []
    const params = []
    // v2.5.0（Phase 1）：按会话过滤，避免"最近轮次"跨会话。
    if (typeof options?.sessionId === 'string' && options.sessionId.length > 0) {
      where.push('session_id = ?')
      params.push(options.sessionId)
    }
    if (characterId !== undefined) {
      where.push('character_id = ?')
      params.push(characterId)
    }
    const sql = `SELECT * FROM memory_turns ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY rowid DESC LIMIT ?`
    return handle
      .prepare(sql)
      .all(...params, limit)
      .map(rowToTurn)
      .reverse()
  }

  /** 轮次列表（按插入顺序；v3.9.0 只返回当前作用域角色的轮次，internal all 除外）。 */
  function turns(options = {}) {
    if (handle === undefined) return []
    const characterId = scopeFromOptions(options)
    if (characterId === null) return []
    const where = []
    const params = []
    if (characterId !== undefined) {
      where.push('character_id = ?')
      params.push(characterId)
    }
    if (typeof options.sessionId === 'string' && options.sessionId.length > 0) {
      where.push('session_id = ?')
      params.push(options.sessionId)
    }
    return handle
      .prepare(`SELECT * FROM memory_turns ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY rowid ASC`)
      .all(...params)
      .map(rowToTurn)
  }

  /**
   * 按 id 取回一轮原文（含 user/assistant 全文、sessionId、seq、时间、mood）。
   * 「原文永不丢」的对外入口：episode 只存 turn_ids 指针，需要时用这里取回。
   * @param {string} id 轮次 id。
   * @returns {object|undefined}
   */
  function fetchTurn(id, options = {}) {
    if (typeof id !== 'string' || id.length === 0) return undefined
    const characterId = scopeFromOptions(options)
    if (characterId === null) return undefined
    const row =
      characterId === undefined
        ? handle.prepare('SELECT * FROM memory_turns WHERE id = ?').get(id)
        : handle.prepare('SELECT * FROM memory_turns WHERE id = ? AND character_id = ?').get(id, characterId)
    return row === undefined ? undefined : rowToTurn(row)
  }

  /**
   * 按会话 + seq 区间取回原文（两端都包含；seq 为空的行不参与）。
   * @param {string} sessionId 会话 id。
   * @param {number} fromSeq 起始 seq。
   * @param {number} toSeq 结束 seq。
   * @returns {object[]}
   */
  function fetchRange(sessionId, fromSeq, toSeq, options = {}) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return []
    const from = Number(fromSeq)
    const to = Number(toSeq)
    if (!Number.isFinite(from) || !Number.isFinite(to)) return []
    const low = Math.min(from, to)
    const high = Math.max(from, to)
    // 身份来源：调用方给了 boundary / 自己的 sessionId（或内部固定作用域）就用它；
    // 否则用位置参数 sessionId。不能把查询用的 sessionId 覆盖掉身份用的 sessionId。
    const scopeOptions =
      options !== null &&
      typeof options === 'object' &&
      (INTERNAL_SCOPES.has(options) || options.boundary !== undefined || typeof options.sessionId === 'string')
        ? options
        : { sessionId }
    const characterId = scopeFromOptions(scopeOptions)
    if (characterId === null) return []
    return handle
      .prepare(
        `SELECT * FROM memory_turns WHERE session_id = ? AND seq IS NOT NULL AND seq BETWEEN ? AND ?
           ${characterId === undefined ? '' : 'AND character_id = ?'} ORDER BY seq ASC, rowid ASC`,
      )
      .all(...(characterId === undefined ? [sessionId, low, high] : [sessionId, low, high, characterId]))
      .map(rowToTurn)
  }

  /**
   * 原文关键词检索（给 `/brain memory <关键词>` 与工作记忆兜底召回用）。
   * 打分 = 二元组重叠比例 + 新近度微调；只返回命中的原文轮次。
   *
   * @param {string} query 关键词/句子。
   * @param {{limit?: number, sessionId?: string, since?: string, until?: string,
   *          characterId?: string}} [options] 选项。
   * @returns {Array<object & {score: number}>}
   */
  function searchTurns(query, options = {}) {
    if (handle === undefined) return []
    const limit = options.limit ?? 5
    if (limit <= 0) return []
    const characterId = scopeFromOptions(options)
    if (characterId === null) return []
    const queryGrams = bigrams(normalizeFactText(query))
    if (queryGrams.size === 0) return []
    const where = []
    const params = []
    if (typeof options.sessionId === 'string' && options.sessionId.length > 0) {
      where.push('session_id = ?')
      params.push(options.sessionId)
    }
    if (typeof options.since === 'string' && options.since.length > 0) {
      where.push('at >= ?')
      params.push(options.since)
    }
    if (typeof options.until === 'string' && options.until.length > 0) {
      where.push('at <= ?')
      params.push(options.until)
    }
    // v2.5.0：角色过滤（boundary 是权威来源；在打分之前）。
    if (characterId !== undefined) {
      where.push('character_id = ?')
      params.push(characterId)
    }
    const sql = `SELECT * FROM memory_turns ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY rowid DESC LIMIT 1000`
    const rows = handle.prepare(sql).all(...params).map(rowToTurn).reverse().filter((turn) => turn.origin !== 'system')
    const scored = []
    rows.forEach((turn, index) => {
      const grams = bigrams(normalizeFactText(`${turn.user} ${turn.assistant}`))
      let overlap = 0
      for (const gram of queryGrams) if (grams.has(gram)) overlap += 1
      if (overlap === 0) return
      const relevance = Math.min(1, overlap / Math.max(1, Math.min(queryGrams.size, 12)))
      const recency = index / Math.max(1, rows.length - 1)
      scored.push({ ...turn, score: Math.round((relevance * 0.85 + recency * 0.15) * 1000) / 1000 })
    })
    scored.sort((left, right) => right.score - left.score)
    return scored.slice(0, limit)
  }

  /** 按会话 + seq 找一轮（归档器幂等校验用）。 */
  function findTurnBySeq(sessionId, seq, options = {}) {
    if (typeof sessionId !== 'string' || !Number.isFinite(Number(seq))) return undefined
    const scopeOptions =
      options !== null &&
      typeof options === 'object' &&
      (INTERNAL_SCOPES.has(options) || options.boundary !== undefined || typeof options.sessionId === 'string')
        ? options
        : { sessionId }
    const characterId = scopeFromOptions(scopeOptions)
    if (characterId === null) return undefined
    const row =
      characterId === undefined
        ? handle.prepare('SELECT * FROM memory_turns WHERE session_id = ? AND seq = ?').get(sessionId, Number(seq))
        : handle
            .prepare('SELECT * FROM memory_turns WHERE session_id = ? AND seq = ? AND character_id = ?')
            .get(sessionId, Number(seq), characterId)
    return row === undefined ? undefined : rowToTurn(row)
  }

  /** 最近 N 轮原文（人工核查 / 调试用；不截断）。 */
  function recentOriginal(limit = 10, options = {}) {
    return recentTurns(limit, options)
  }

  /**
   * 归档记录（原文仍在 memory_turns，这里记录「哪段被换成了标记」）。
   * @returns {{inserted: number, archiveId: string}}
   */
  function recordArchive(input) {
    const entry = {
      id: typeof input?.id === 'string' && input.id.length > 0 ? input.id : shortId('arc'),
      sessionId: String(input?.sessionId ?? ''),
      at: typeof input?.at === 'string' ? input.at : new Date().toISOString(),
      startSeq: Number(input?.startSeq) || 0,
      endSeq: Number(input?.endSeq) || 0,
      turnCount: Number(input?.turnCount) || 0,
      tokensBefore: Number.isFinite(input?.tokensBefore) ? Math.round(input.tokensBefore) : null,
      tokensAfter: Number.isFinite(input?.tokensAfter) ? Math.round(input.tokensAfter) : null,
      markerSeq: Number.isFinite(input?.markerSeq) ? Math.round(input.markerSeq) : null,
      markerMessageId: typeof input?.markerMessageId === 'string' ? input.markerMessageId : null,
      turnIds: Array.isArray(input?.turnIds) ? input.turnIds.filter((id) => typeof id === 'string') : [],
      status: typeof input?.status === 'string' ? input.status : 'done',
    }
    // v3.9.6（P0-03）：归档记录归属由被归档轮次的 character_id 推导（不凭调用方裸传）；
    // 没有轮次时才退回 session 边界；无法确定则 character_id=NULL，不被任何角色读到。
    let archiveOwner = null
    if (entry.turnIds.length > 0) {
      const placeholders = entry.turnIds.map(() => '?').join(',')
      try {
        const owners = handle
          .prepare(`SELECT DISTINCT character_id FROM memory_turns WHERE id IN (${placeholders})`)
          .all(...entry.turnIds)
          .map((row) => row.character_id)
          .filter((id) => typeof id === 'string' && id.length > 0)
        if (owners.length === 1) archiveOwner = owners[0]
      } catch {
        archiveOwner = null
      }
    }
    if (archiveOwner === null) {
      try {
        const scoped = scopeFromOptions({ sessionId: entry.sessionId })
        if (typeof scoped === 'string' && scoped.length > 0) archiveOwner = scoped
      } catch {
        /* 无边界→保持 NULL */
      }
    }
    const result = handle
      .prepare(
        `INSERT OR IGNORE INTO memory_archives(id, session_id, at, start_seq, end_seq, turn_count, tokens_before, tokens_after, marker_seq, marker_message_id, turn_ids, status, created_at, character_id)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        entry.id,
        entry.sessionId,
        entry.at,
        entry.startSeq,
        entry.endSeq,
        entry.turnCount,
        entry.tokensBefore,
        entry.tokensAfter,
        entry.markerSeq,
        entry.markerMessageId,
        JSON.stringify(entry.turnIds),
        entry.status,
        new Date().toISOString(),
        archiveOwner,
      )
    if ((Number(result.changes) || 0) > 0) writeMarkdown()
    return { inserted: Number(result.changes) || 0, archiveId: entry.id }
  }

  /** 把一批轮次标记为「已归档到记忆库（当前会话里已换成标记）」。 */
  function markArchived(ids, archiveId, options = {}) {
    const unique = [...new Set((Array.isArray(ids) ? ids : []).filter((id) => typeof id === 'string' && id.length > 0))]
    if (unique.length === 0) return 0
    const characterId = scopeFromOptions(options)
    if (characterId === null) return 0
    const placeholders = unique.map(() => '?').join(',')
    const result = handle
      .prepare(
        `UPDATE memory_turns SET archived = 1, archive_id = ? WHERE id IN (${placeholders})
           ${characterId === undefined ? '' : 'AND character_id = ?'}`,
      )
      .run(
        typeof archiveId === 'string' ? archiveId : null,
        ...unique,
        ...(characterId === undefined ? [] : [characterId]),
      )
    return Number(result.changes) || 0
  }

  /** 最近的归档记录（新→旧）。 */
  function archives(limit = 20, options = {}) {
    if (limit <= 0) return []
    const characterId = scopeFromOptions(options)
    if (characterId === null) return []
    return handle
      .prepare(
        `SELECT * FROM memory_archives ${characterId === undefined ? '' : 'WHERE character_id = ?'} ORDER BY at DESC, rowid DESC LIMIT ?`,
      )
      .all(...(characterId === undefined ? [limit] : [characterId, limit]))
      .map((row) => ({
        id: row.id,
        characterId: typeof row.character_id === 'string' ? row.character_id : null,
        sessionId: row.session_id,
        at: row.at,
        startSeq: row.start_seq,
        endSeq: row.end_seq,
        turnCount: row.turn_count,
        tokensBefore: row.tokens_before,
        tokensAfter: row.tokens_after,
        markerSeq: row.marker_seq,
        markerMessageId: row.marker_message_id,
        turnIds: (() => {
          try {
            const parsed = JSON.parse(row.turn_ids ?? '[]')
            return Array.isArray(parsed) ? parsed : []
          } catch {
            return []
          }
        })(),
        status: row.status,
        createdAt: row.created_at,
      }))
  }

  /**
   * 通用续接词（不构成「话题」）：只靠它们命中的归档段不注入。
   */
  const GENERIC_BIGRAMS = new Set(['继续', '然后', '还有', '好的', '嗯嗯', '这个', '那个', '怎么', '什么', '可以', '现在', '开始', '一下', '我们', '你们'])

  /**
   * 原文召回（v2.0.0 重点）：按字符 bigram + IDF 打分，返回**原文片段**而不是摘要。
   *
   * 打分 = 相关度(0.55, IDF 加权) + 话题连续性(0.20) + 时间衰减(0.15) + 归档加成(0.12)。
   * 「话题连续性」用最近几轮用户输入的词分布判断：与当前话题完全无关的归档段不召回
   * （`topicShiftEnabled` 可关）；用户点名的关键词命中会因 IDF 高而强加权。
   *
   * @param {string} query 本轮用户输入。
   * @param {{limit?: number, recentTexts?: string, topicShiftEnabled?: boolean, now?: number, snippetChars?: number,
   *          characterId?: string}} [options]
   * @returns {Array<object & {score: number, relevance: number, topicOverlap: number, snippet: string}>}
   */
  function recallOriginals(query, options = {}) {
    if (handle === undefined) return []
    const limit = options.limit ?? 4
    if (limit <= 0) return []
    const characterId = scopeFromOptions(options)
    if (characterId === null) return []
    const queryGrams = bigrams(normalizeFactText(query))
    if (queryGrams.size === 0) return []
    // 拉丁词/数字（如 8720）不参与中文 bigram，但作为独立 term 也应有学习权重。
    const queryTokens = String(query ?? '')
      .toLowerCase()
      .match(/[a-z0-9][a-z0-9_+.-]{1,23}/gu) ?? []
    const topicGrams =
      options.topicShiftEnabled === false ? new Set() : bigrams(normalizeFactText(options.recentTexts ?? ''))
    // v2.3.5：角色过滤（在打分之前，避免别的角色混进候选）。
    const turnWhere = []
    const turnParams = []
    if (characterId !== undefined) {
      turnWhere.push('character_id = ?')
      turnParams.push(characterId)
    }
    const rows = handle
      .prepare(
        `SELECT * FROM memory_turns ${turnWhere.length > 0 ? `WHERE ${turnWhere.join(' AND ')}` : ''} ORDER BY rowid DESC LIMIT 2000`,
      )
      .all(...turnParams)
      .map(rowToTurn)
    if (rows.length === 0) return []
    // 每行一条「文档」算 IDF：越少见的词越值钱，避免「用户/助手」这类高频词主导。
    const gramsByTurn = new Map()
    const df = new Map()
    for (const turn of rows) {
      const grams = bigrams(normalizeFactText(`${turn.user} ${turn.assistant}`))
      gramsByTurn.set(turn.id, grams)
      for (const gram of grams) df.set(gram, (df.get(gram) ?? 0) + 1)
    }
    const total = rows.length
    const idfOf = (gram) => Math.log(1 + total / Math.max(1, df.get(gram) ?? 1))
    const now = options.now ?? Date.now()
    const snippetChars = options.snippetChars ?? 120
    // v2.1.0：召回打分乘上学习到的 term / 特征权重（没有学习数据时全为 1）。
    const featureWeights =
      learning !== undefined
        ? learning.featureWeights(characterId ?? '')
        : { relevance: 1, salience: 1, recency: 1, topic: 1, affection: 1 }
    const scored = []
    for (const turn of rows) {
      if (isNoiseTurn(turn)) continue
      // 系统/工具文本永不进 user 侧召回。
      if (turn.origin === 'system') continue
      const grams = gramsByTurn.get(turn.id)
      if (grams === undefined) continue
      let idfScore = 0
      let hits = 0
      for (const gram of queryGrams) {
        if (!grams.has(gram)) continue
        hits += 1
        idfScore += idfOf(gram)
      }
      if (hits === 0) continue
      const relevance = Math.min(1, idfScore / Math.max(1, queryGrams.size))
      let topicOverlap = 0
      if (topicGrams.size > 0) {
        let overlap = 0
        for (const gram of topicGrams) if (grams.has(gram)) overlap += 1
        topicOverlap = overlap / Math.max(1, Math.min(topicGrams.size, 20))
      }
      // 话题连续性：与当前话题零重叠、且只靠「继续/然后」这类通用词命中的旧/归档段不注入；
      // 用户点名了具体主题（非通用词命中）时照常召回。
      const isOld = turn.archived === 1
      if (options.topicShiftEnabled !== false && topicGrams.size > 0 && isOld && topicOverlap === 0) {
        const specificHit = [...queryGrams].some((gram) => !GENERIC_BIGRAMS.has(gram) && grams.has(gram))
        if (!specificHit) continue
      }
      const last = Date.parse(turn.at ?? '')
      const ageDays = Number.isFinite(last) ? Math.max(0, (now - last) / 86400000) : 30
      const recency = 1 / (1 + ageDays / 14)
      // 先放拉丁词/数字（更具体），再放中文 bigram；都限制在 10 个以内。
      const matchedTerms = []
      if (queryTokens.length > 0) {
        const haystack = normalizeFactText(`${turn.user} ${turn.assistant}`)
        for (const token of queryTokens) if (haystack.includes(token)) matchedTerms.push(token)
      }
      for (const gram of queryGrams) if (grams.has(gram)) matchedTerms.push(gram)
      const uniqueMatchedTerms = [...new Set(matchedTerms)].slice(0, 10)
      const learnedTerm = learning !== undefined ? learning.termFactor(uniqueMatchedTerms, characterId ?? '') : 1
      const baseScore =
        featureWeights.relevance * relevance * 0.55 +
        featureWeights.topic * topicOverlap * 0.2 +
        featureWeights.recency * recency * 0.15 +
        (isOld ? 0.12 : 0)
      const score = baseScore * learnedTerm
      // 原文片段：优先取命中关键词的那一段，其次用户原文。
      const userClauses = String(turn.user ?? '').split(/[。！？!?\n\r]+/u)
      const hitClause = userClauses.find((clause) =>
        [...queryGrams].some((gram) => normalizeFactText(clause).includes(gram)),
      )
      const snippet = oneLine((hitClause ?? turn.user ?? '').trim(), snippetChars)
      scored.push({
        ...turn,
        score: Math.round(score * 1000) / 1000,
        relevance: Math.round(relevance * 1000) / 1000,
        topicOverlap: Math.round(topicOverlap * 1000) / 1000,
        recency: Math.round(recency * 1000) / 1000,
        learnedTerm: Math.round(learnedTerm * 1000) / 1000,
        terms: uniqueMatchedTerms.join(' '),
        components: {
          relevance: Math.round(featureWeights.relevance * relevance * 0.55 * 1000) / 1000,
          topic: Math.round(featureWeights.topic * topicOverlap * 0.2 * 1000) / 1000,
          recency: Math.round(featureWeights.recency * recency * 0.15 * 1000) / 1000,
          learnedTerm: Math.round(learnedTerm * 1000) / 1000,
          featureWeights,
        },
        snippet,
      })
    }
    scored.sort((left, right) => right.score - left.score)
    return scored.slice(0, limit)
  }

  /**
   * 某个会话里还没被后台消化过的轮次（按写入顺序取最早的 N 轮）。
   * 消化只读这些原文，然后把它们标记为 consolidated；原文永不删除。
   *
   * v3.9.0（P0-02）：必须给出角色（可信 boundary/session 或 internal 固定作用域），
   * 只返回该角色自己的轮次——绝不把一个会话的 A/B 混合数据交给同一批处理。
   */
  function unconsolidatedTurns(sessionId, limit = 12, options = {}) {
    if (typeof sessionId !== 'string' || sessionId.length === 0 || limit <= 0) return []
    const scopeOptions =
      options !== null &&
      typeof options === 'object' &&
      (INTERNAL_SCOPES.has(options) || options.boundary !== undefined || typeof options.sessionId === 'string')
        ? options
        : { sessionId }
    const characterId =
      options !== null && typeof options === 'object' && INTERNAL_SCOPES.has(options)
        ? INTERNAL_SCOPES.get(options)
        : scopeFromOptions(scopeOptions)
    if (characterId === null || characterId === undefined) return []
    if (typeof characterId !== 'string' || characterId.length === 0) return []
    return handle
      .prepare(
        'SELECT * FROM memory_turns WHERE session_id = ? AND character_id = ? AND consolidated = 0 ORDER BY rowid ASC LIMIT ?',
      )
      .all(sessionId, characterId, limit)
      .map(rowToTurn)
  }

  /**
   * v3.9.0（P0-02）：某会话还有哪些角色存在未巩固轮次（只返回角色 id 列表）。
   * 只供后台 consolidator 拆分角色批次；不返回任何原文。
   */
  function unconsolidatedOwners(sessionId) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return []
    try {
      return handle
        .prepare(
          'SELECT character_id, COUNT(*) AS count FROM memory_turns WHERE session_id = ? AND consolidated = 0 GROUP BY character_id ORDER BY MIN(rowid) ASC',
        )
        .all(sessionId)
        .map((row) => ({
          characterId: typeof row.character_id === 'string' && row.character_id.length > 0 ? row.character_id : DEFAULT_CHARACTER_ID,
          count: Number(row.count) || 0,
        }))
        .filter((row) => row.characterId.length > 0)
    } catch {
      return []
    }
  }

  /** 把一批轮次标记为「已后台消化」。返回实际更新行数。 */
  function markConsolidated(ids, options = {}) {
    const unique = [...new Set((Array.isArray(ids) ? ids : []).filter((id) => typeof id === 'string' && id.length > 0))]
    if (unique.length === 0) return 0
    // v3.9.0（P0-02）：只标记属于固定角色的轮次（不能只凭 id 标记、更不能标到别的角色）。
    const characterId = scopeFromOptions(options)
    if (typeof characterId !== 'string' || characterId.length === 0) return 0
    const placeholders = unique.map(() => '?').join(',')
    const result = handle
      .prepare(`UPDATE memory_turns SET consolidated = 1 WHERE id IN (${placeholders}) AND character_id = ?`)
      .run(...unique, characterId)
    const changed = Number(result.changes) || 0
    const at = typeof options.at === 'string' ? options.at : new Date().toISOString()
    setMeta(handle, 'memory.last_consolidate_at', at)
    setMeta(handle, 'memory.last_consolidate_count', String(changed))
    return changed
  }

  /** 写入一条情节记忆（幂等：同 id 忽略）。 */
  function rememberEpisode(input) {
    const at = typeof input?.at === 'string' ? input.at : new Date().toISOString()
    const summary = String(input?.summary ?? '').trim()
    if (summary.length === 0) return { inserted: 0, episodeId: null }
    // v2.3.5（P0.5）：情节挂角色（调用方没给就按会话绑定推）。
    const sessionId = typeof input?.sessionId === 'string' ? input.sessionId : null
    // v3.3.8（复核 D2）：不再优先使用裸 characterId。
    const characterId = scopeFromOptions(input)
    if (characterId === null) {
      quarantineRow('memory_episodes', input?.id ?? null, { summary, sessionId }, 'denied-session-episode')
      return { inserted: 0, episodeId: null, quarantined: true }
    }
    if (sessionId === null) {
      log('episode-legacy-self-fallback', { characterId })
    }
    const entry = {
      id: typeof input?.id === 'string' && input.id.length > 0 ? input.id : shortId('ep'),
      sessionId,
      at,
      summary: summary.length <= 400 ? summary : `${summary.slice(0, 399)}…`,
      turnIds: Array.isArray(input?.turnIds) ? input.turnIds.filter((id) => typeof id === 'string') : [],
      mood: input?.mood ?? null,
      // v2.3.7（P2）：felt 快照（调用方给数组或快照对象都行；没给就 null）。
      felt: input?.felt ?? null,
      salience: clamp01(input?.salience, 0.5),
      terms: String(input?.terms ?? '').trim(),
      createdAt: typeof input?.createdAt === 'string' ? input.createdAt : new Date().toISOString(),
      characterId,
    }
    // v3.9.12（任务书 P1-02）：Episode 只允许引用真实存在且同角色的轮次；
    // 不存在/跨角色的 turnIds 过滤掉并记日志，绝不落悬空或伪造引用。
    if (entry.turnIds.length > 0) {
      try {
        const placeholders = entry.turnIds.map(() => '?').join(',')
        const valid = new Set(
          handle
            .prepare(`SELECT id FROM memory_turns WHERE character_id = ? AND id IN (${placeholders})`)
            .all(characterId, ...entry.turnIds)
            .map((row) => row.id),
        )
        const filtered = entry.turnIds.filter((turnId) => valid.has(turnId))
        if (filtered.length !== entry.turnIds.length) {
          log('episode-turnids-filtered', {
            episodeId: entry.id,
            characterId,
            dropped: entry.turnIds.length - filtered.length,
          })
        }
        entry.turnIds = filtered
      } catch (error) {
        log('episode-turnids-validate-failed', { episodeId: entry.id, message: error?.message ?? String(error) })
        entry.turnIds = []
      }
    }
    const feltJson =
      entry.felt === null || entry.felt === undefined
        ? null
        : JSON.stringify(
            Array.isArray(entry.felt)
              ? { labels: entry.felt.slice(0, 2).map((item) => ({ label: item?.label ?? String(item), intensity: Number(item?.intensity) || 0.3 })), heuristic: true, at }
              : entry.felt,
          )
    const result = handle
      .prepare(
        `INSERT OR IGNORE INTO memory_episodes(id, session_id, at, summary, turn_ids, mood, salience, terms, created_at, character_id, felt)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        entry.id,
        entry.sessionId,
        entry.at,
        entry.summary,
        JSON.stringify(entry.turnIds),
        entry.mood === null ? null : JSON.stringify(entry.mood),
        entry.salience,
        entry.terms,
        entry.createdAt,
        entry.characterId,
        feltJson,
      )
    if ((Number(result.changes) || 0) > 0) writeMarkdown()
    return { inserted: Number(result.changes) || 0, episodeId: entry.id }
  }

  /** 最近的情节记忆（新→旧）。 */
  function episodes(limit = 20, options = {}) {
    if (handle === undefined || limit <= 0) return []
    const characterId = scopeFromOptions(options)
    if (characterId === null) return []
    const where = characterId === undefined ? '' : 'WHERE character_id = ?'
    const params = characterId === undefined ? [] : [characterId]
    return handle
      .prepare(`SELECT * FROM memory_episodes ${where} ORDER BY at DESC, rowid DESC LIMIT ?`)
      .all(...params, limit)
      .map(rowToEpisode)
  }

  /**
   * 按相关度检索情节记忆（工作记忆召回用）。
   * @param {string} query 本轮输入。
   * @param {{limit?: number, now?: number, characterId?: string}} [options]
   *   v2.3.5：按角色过滤（在打分之前）。
   * @returns {Array<object & {score: number}>} 按分数从高到低；相关度为 0 的不返回。
   */
  function recallEpisodes(query, options = {}) {
    if (handle === undefined) return []
    const limit = options.limit ?? 4
    if (limit <= 0) return []
    const characterId = scopeFromOptions(options)
    if (characterId === null) return []
    const now = options.now ?? Date.now()
    const queryGrams = bigrams(normalizeFactText(query))
    if (queryGrams.size === 0) return []
    const featureWeights =
      learning !== undefined
        ? learning.featureWeights(characterId ?? '')
        : { relevance: 1, salience: 1, recency: 1, topic: 1, affection: 1 }
    const episodeWhere = []
    const episodeParams = []
    if (characterId !== undefined) {
      episodeWhere.push('character_id = ?')
      episodeParams.push(characterId)
    }
    const rows = handle
      .prepare(
        `SELECT * FROM memory_episodes ${episodeWhere.length > 0 ? `WHERE ${episodeWhere.join(' AND ')}` : ''} ORDER BY at DESC, rowid DESC LIMIT 400`,
      )
      .all(...episodeParams)
      .map(rowToEpisode)
    const scored = []
    for (const episode of rows) {
      const terms = String(episode.terms ?? '')
        .split(/\s+/u)
        .filter((term) => term.length > 0)
      const summaryNorm = normalizeFactText(episode.summary)
      let overlap = 0
      for (const gram of queryGrams) if (terms.includes(gram) || summaryNorm.includes(gram)) overlap += 1
      const relevance = Math.min(1, overlap / Math.max(1, Math.min(queryGrams.size, 12)))
      if (relevance <= 0) continue
      const last = Date.parse(episode.at ?? episode.createdAt ?? '')
      const ageDays = Number.isFinite(last) ? Math.max(0, (now - last) / 86400000) : 14
      const recency = 1 / (1 + ageDays / 14)
      const salience = clamp01(episode.salience, 0.5)
      const matchedTerms = terms.filter((term) => queryGrams.has(term) || normalizeFactText(query).includes(term)).slice(0, 8)
      const learnedTerm = learning !== undefined ? learning.termFactor(matchedTerms, characterId ?? '') : 1
      const baseScore =
        featureWeights.relevance * relevance * 0.55 + featureWeights.salience * salience * 0.3 + featureWeights.recency * recency * 0.15
      const score = baseScore * learnedTerm
      scored.push({
        ...episode,
        score: Math.round(score * 1000) / 1000,
        relevance: Math.round(relevance * 1000) / 1000,
        recency: Math.round(recency * 1000) / 1000,
        learnedTerm: Math.round(learnedTerm * 1000) / 1000,
        terms: terms.join(' '),
        components: {
          relevance: Math.round(featureWeights.relevance * relevance * 0.55 * 1000) / 1000,
          salience: Math.round(featureWeights.salience * salience * 0.3 * 1000) / 1000,
          recency: Math.round(featureWeights.recency * recency * 0.15 * 1000) / 1000,
          learnedTerm: Math.round(learnedTerm * 1000) / 1000,
          featureWeights,
        },
      })
    }
    scored.sort((left, right) => right.score - left.score)
    return scored.slice(0, limit)
  }

  /**
   * 把一段新内容追加进某一侧的滚动摘要（后台消化用；不做 LLM 调用）。
   * - 已包含同一段内容时直接跳过，避免重复膨胀；
   * - 超出 `maxChars` 时保留尾部（最新的记忆更重要），并在开头加省略号。
   */
  function appendSummary(side, text, options = {}) {
    const target = FACT_SIDES.includes(side) ? side : 'user'
    // v2.5.0（验收修订）：摘要同样是私人记忆，必须显式归属角色。
    const characterId = scopeFromOptions(options)
    if (characterId === null) {
      log('summary-write-denied', { side, reason: 'no-character' })
      return ''
    }
    const limit = Math.max(60, options.maxChars ?? 600)
    const value = String(text ?? '')
      .replace(/\s+/gu, ' ')
      .trim()
    if (value.length === 0) return summariesForCharacter(characterId)[target].text
    const previous = summariesForCharacter(characterId)[target].text
    if (previous.includes(value)) return previous
    // v3.9.2（P1-03）：滚动摘要只追加，不因 limit 截掉早期摘要内容；
    // 注入侧预算裁剪属于上下文构建，不应反向丢失摘要历史。
    const next = previous.length > 0 ? `${previous}；${value}` : value
    setSummaryForCharacter(
      target,
      next,
      characterId,
      options.sourceTurnIds,
      options.sourceAlgorithm,
      options.sourceModel,
    )
    return next
  }

  /** 按关键词召回（side 可指定 user / self / both）。 */
  function recall(query, options = {}) {
    if (handle === undefined) return []
    const side = options.side ?? 'user'
    const limit = options.limit ?? 4
    if (limit <= 0) return []
    const characterId = scopeFromOptions(options)
    if (characterId === null) return []
    const queryGrams = bigrams(normalizeFactText(query))
    if (queryGrams.size === 0) return []
    const rows = handle
      .prepare(
        `SELECT * FROM memory_turns ${characterId === undefined ? '' : 'WHERE character_id = ?'} ORDER BY rowid DESC LIMIT 500`,
      )
      .all(...(characterId === undefined ? [] : [characterId]))
      .map(rowToTurn)
      .reverse()
    const scored = []
    rows.forEach((turn, index) => {
      if (turn.origin === 'system') return
      const text = side === 'self' ? turn.assistant : side === 'user' ? turn.user : `${turn.user} ${turn.assistant}`
      const grams = bigrams(normalizeFactText(text))
      let overlap = 0
      for (const gram of queryGrams) if (grams.has(gram)) overlap += 1
      if (overlap === 0) return
      const recency = index / Math.max(1, rows.length - 1)
      scored.push({ turn, score: overlap + recency * 0.5 })
    })
    scored.sort((left, right) => right.score - left.score)
    return scored.slice(0, limit).map((item) => item.turn)
  }

  /** 内部：某角色的双向摘要（不对外暴露 characterId 身份）。 */
  function summariesForCharacter(characterId = DEFAULT_CHARACTER_ID) {
    const result = {
      user: { text: '', updatedAt: null },
      self: { text: '', updatedAt: null },
    }
    if (handle === undefined) return result
    for (const row of handle
      .prepare('SELECT * FROM memory_summaries WHERE character_id = ?')
      .all(String(characterId ?? DEFAULT_CHARACTER_ID))) {
      if (result[row.side] !== undefined) result[row.side] = { text: row.summary, updatedAt: row.updated_at }
    }
    return result
  }

  /** 公共读取：只接受可信 boundary / sessionId / 单角色 self 回退。 */
  function summaries(options = {}) {
    const characterId = scopeFromOptions(options)
    if (characterId === null) {
      return { user: { text: '', updatedAt: null }, self: { text: '', updatedAt: null } }
    }
    return summariesForCharacter(characterId)
  }

  /** 清洗历史摘要里混入的模板化噪声（一次性、幂等；返回是否改动）。 */
  function scrubSummaryNoise() {
    try {
      const characters = handle.prepare('SELECT DISTINCT character_id FROM memory_summaries').all()
      let changed = false
      for (const row of characters) {
        const characterId = typeof row.character_id === 'string' && row.character_id.length > 0 ? row.character_id : DEFAULT_CHARACTER_ID
        const current = summariesForCharacter(characterId)
        for (const side of FACT_SIDES) {
          const text = current[side].text
          if (text.length === 0) continue
          const kept = text
            .split(/[；。]/u)
            .map((piece) => piece.trim())
            .filter((piece) => piece.length > 0 && !NOISE_SUMMARY.test(piece))
          const next = kept.join('；').slice(0, 600)
          if (next !== text) {
            setSummaryForCharacter(side, next, characterId)
            changed = true
          }
        }
      }
      if (changed) log('summary-noise-scrubbed', { characters: characters.length })
      return changed
    } catch {
      return false
    }
  }

  /** 清洗情节记忆里含模板化噪声的条目（只删索引，不动原文）。 */
  function scrubEpisodeNoise() {
    try {
      const rows = handle.prepare('SELECT id, summary FROM memory_episodes').all()
      let deleted = 0
      for (const row of rows) {
        if (!NOISE_SUMMARY.test(String(row.summary ?? ''))) continue
        handle.prepare('DELETE FROM memory_episodes WHERE id = ?').run(row.id)
        deleted += 1
      }
      if (deleted > 0) log('episode-noise-scrubbed', { deleted })
      return deleted
    } catch {
      return 0
    }
  }

  /** 内部：覆盖指定角色摘要（入库前强制去除噪声分句）。 */
  function setSummaryForCharacter(
    side,
    text,
    characterId = DEFAULT_CHARACTER_ID,
    sourceTurnIds = [],
    sourceAlgorithm = null,
    sourceModel = null,
  ) {
    const target = FACT_SIDES.includes(side) ? side : 'user'
    const scope = String(characterId ?? DEFAULT_CHARACTER_ID)
    const value = stripNoisePieces(String(text ?? '')).trim()
    const updatedAt = new Date().toISOString()
    handle
      .prepare(
        `INSERT INTO memory_summaries(character_id, side, summary, chars, updated_at) VALUES(?, ?, ?, ?, ?)
         ON CONFLICT(character_id, side) DO UPDATE SET summary = excluded.summary, chars = excluded.chars,
           updated_at = excluded.updated_at`,
      )
      .run(scope, target, value, value.length, updatedAt)
    // v3.9.3（P1-02）：每次摘要更新写一条不可变历史，不覆盖旧版本（当前值仍在 memory_summaries）。
    try {
      handle
        .prepare(
          'INSERT INTO memory_summary_versions(character_id, side, summary, chars, created_at, source_turn_ids, source_algorithm, source_model) VALUES(?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .run(
          scope,
          target,
          value,
          value.length,
          updatedAt,
          JSON.stringify(Array.isArray(sourceTurnIds) ? sourceTurnIds.filter((id) => typeof id === 'string').slice(0, 500) : []),
          typeof sourceAlgorithm === 'string' && sourceAlgorithm.length > 0 ? sourceAlgorithm : null,
          typeof sourceModel === 'string' && sourceModel.length > 0 ? sourceModel : null,
        )
    } catch (error) {
      log('summary-version-failed', { characterId: scope, side: target, message: error?.message ?? String(error) })
    }
    writeMarkdown()
    return summariesForCharacter(scope)
  }

  /** 公共覆盖摘要：只接受可信 boundary / sessionId / 单角色 self。 */
  function setSummary(side, text, options = {}) {
    const characterId = scopeFromOptions(options)
    if (characterId === null) {
      return { user: { text: '', updatedAt: null }, self: { text: '', updatedAt: null } }
    }
    return setSummaryForCharacter(side, text, characterId)
  }

  /** 是否该做一次事实抽取。 */
  function dueForFacts() {
    return config.factExtractMode !== 'off' && turnsSince('memory.last_extract_rowid') >= config.factExtractInterval
  }

  /** 是否该做一次滚动摘要。 */
  function dueForSummary() {
    return (
      config.summaryEnabled &&
      turnsSince('memory.last_summary_rowid') >= config.summaryThreshold &&
      Number(handle.prepare('SELECT COUNT(*) AS c FROM memory_turns').get()?.c) >= Math.min(config.summaryThreshold, 2)
    )
  }

  /**
   * 规则抽取 + 可选 LLM 补充并写入 DB（v2.3.2：按来源轮次的作用域写）。
   *
   * 作用域规则：长期画像类（`GLOBAL_FACT_KINDS`）→ global；其余（event/other）→
   * 该轮所属会话（`scope_kind='session'`，`scope_id=sessionId`）。
   * LLM 补充的事实看不到具体来源：整批来自同一会话就归该会话，否则按 global。
   *
   * @param {Array<{user: string, assistant: string, sessionId?: string}>} turns 来源轮次（必须带 sessionId 才能做会话隔离）。
   * @param {{user?: object[], self?: object[]}|undefined} llmFacts LLM 补充事实。
   * @param {{watermark?: number}} [options]
   */
  function applyFacts(turns, llmFacts, options = {}) {
    // v2.3.2 兼容旧签名 applyFacts(userTexts, selfTexts, llmFacts, options)：
    // 没有会话信息时一律按 global 写（旧调用方不丢事实，但也不假装能按会话隔离）。
    if (Array.isArray(turns) && turns.length > 0 && turns.every((item) => typeof item === 'string')) {
      const userTexts = turns
      const selfTexts = Array.isArray(llmFacts) ? llmFacts : []
      const oldLlmFacts = options !== null && typeof options === 'object' ? options : undefined
      const oldOptions = arguments[3] !== null && typeof arguments[3] === 'object' ? arguments[3] : {}
      const total = Math.max(userTexts.length, selfTexts.length)
      turns = Array.from({ length: total }, (_, index) => ({
        user: userTexts[index] ?? '',
        assistant: selfTexts[index] ?? '',
        sessionId: '',
      }))
      llmFacts = oldLlmFacts
      options = oldOptions
    }
    const list = Array.isArray(turns) ? turns : []
    // v3.9.0（P0-02）：consolidator 传入的 WeakMap 固定作用域——本批全部写入归这个角色，
    // 不再在 await 之后用当前 session 绑定重猜（角色切换不影响正在处理的批次）。
    const fixedCharacterId =
      options !== null && typeof options === 'object' && INTERNAL_SCOPES.has(options)
        ? INTERNAL_SCOPES.get(options)
        : undefined
    let userResult = { added: 0, merged: 0, evicted: 0 }
    let selfResult = { added: 0, merged: 0, evicted: 0 }
    handle.transaction(() => {
      const userIncoming = []
      const selfIncoming = []
      const sessions = new Set()
      const characters = new Set()
      /**
       * v2.3.5（P0.5）：作用域归位。
       *
       * - user 侧长期画像类（`GLOBAL_FACT_KINDS`）→ `character`（本角色，跨会话可见）；
       * - user 侧 event/other → `session`（本场对话）；拿不到会话 id 时退 `character`（绝不写 global）；
       * - self 侧 → `character`（角色自身的记忆）；
       * - `global` 从此只留给 U 层白名单，不再由抽取写入。
       */
      const scopeForFact = (fact, sessionId, characterId, side) => {
        if (side !== 'self' && !GLOBAL_FACT_KINDS.includes(fact.kind) && sessionId.length > 0) {
          return { scopeKind: 'session', scopeId: sessionId }
        }
        return { scopeKind: 'character', scopeId: characterId }
      }
      for (const turn of list) {
        const sessionId = typeof turn?.sessionId === 'string' && turn.sessionId.length > 0 ? turn.sessionId : ''
        if (sessionId.length > 0) sessions.add(sessionId)
        // v2.5.0（Phase 1）：写路径同样走边界；多角色部署下未绑定会话的事实进隔离区。
        const rowOwner =
          typeof turn?.characterId === 'string' && turn.characterId.length > 0 ? turn.characterId : null
        let characterId = null
        if (typeof fixedCharacterId === 'string' && fixedCharacterId.length > 0) {
          // 数据行/批次已固定的角色优先；行内角色与批角色不一致 → 隔离，绝不串写。
          if (rowOwner !== null && rowOwner !== fixedCharacterId) {
            quarantineRow('memory_facts', null, { sessionId, rowOwner, fixedCharacterId, user: turn?.user }, 'owner-mismatch')
            continue
          }
          characterId = fixedCharacterId
        } else {
          characterId =
            sessionId.length > 0
              ? characterForSession(sessionId)
              : identityPolicyNow() === 'self-fallback'
                ? DEFAULT_CHARACTER_ID
                : null
        }
        if (characterId === null) {
          quarantineRow(
            'memory_facts',
            null,
            { sessionId, user: turn?.user, assistant: turn?.assistant },
            'denied-session-facts',
          )
          continue
        }
        if (sessionId.length === 0) log('fact-legacy-self-fallback', { characterId })
        characters.add(characterId)
        // v2.3.4（P0a）：规则抽取 = 对话里明确说过的 → `user_said`。
        for (const fact of extractUserFacts(turn?.user ?? '')) {
          userIncoming.push({
            ...fact,
            ...scopeForFact(fact, sessionId, characterId, 'user'),
            sourceSession: sessionId || null,
            sourceKind: 'user_said',
            sourceTurnId: typeof turn?.id === 'string' && turn.id.length > 0 ? turn.id : null,
            sourceAlgorithm: 'rule',
            characterId,
          })
        }
        for (const fact of extractSelfFacts(turn?.assistant ?? '')) {
          selfIncoming.push({
            ...fact,
            ...scopeForFact(fact, sessionId, characterId, 'self'),
            sourceSession: sessionId || null,
            sourceKind: 'user_said',
            sourceTurnId: typeof turn?.id === 'string' && turn.id.length > 0 ? turn.id : null,
            sourceAlgorithm: 'rule',
            characterId,
          })
        }
      }
      const llmCharacter =
        typeof fixedCharacterId === 'string' && fixedCharacterId.length > 0
          ? fixedCharacterId
          : characters.size === 1
            ? [...characters][0]
            : sessions.size === 0 && identityPolicyNow() === 'self-fallback'
              ? DEFAULT_CHARACTER_ID
              : null
      const llmSession = sessions.size === 1 ? [...sessions][0] : ''
      const llmScope = (fact, side) =>
        side !== 'self' && !GLOBAL_FACT_KINDS.includes(fact.kind) && llmSession.length > 0
          ? { scopeKind: 'session', scopeId: llmSession }
          : { scopeKind: 'character', scopeId: llmCharacter }
      const llmSourceSession = llmSession.length > 0 ? llmSession : null
      // v3.9.22（P1-02）：本批只有一个来源轮次时，LLM 事实可以精确指向该轮；
      // 多轮批次仍保持 NULL（不把“整批”错误归因到某一轮）。
      const llmSourceTurnId =
        Array.isArray(list) && list.length === 1 && typeof list[0]?.id === 'string' && list[0].id.length > 0
          ? list[0].id
          : null
      const llmBatchTurnIds = new Set(
        (Array.isArray(list) ? list : []).map((turn) => turn?.id).filter((id) => typeof id === 'string' && id.length > 0),
      )
      const llmFactTurnId = (fact) => {
        const claimed = typeof fact?.sourceTurnId === 'string' && llmBatchTurnIds.has(fact.sourceTurnId) ? fact.sourceTurnId : null
        return claimed ?? llmSourceTurnId
      }
      // v2.3.4（P0a）：LLM 低频补充 = 模型推出来的 → `inferred`（注入时标「（推测）」）。
      for (const fact of llmCharacter === null ? [] : llmFacts?.user ?? []) {
        userIncoming.push({
          ...fact,
          ...llmScope(fact, 'user'),
          sourceSession: llmSourceSession,
          sourceKind: 'inferred',
          sourceTurnId: llmFactTurnId(fact),
          sourceAlgorithm: 'llm',
          sourceModel: typeof options.sourceModel === 'string' && options.sourceModel.length > 0 ? options.sourceModel : null,
          characterId: llmCharacter,
        })
      }
      for (const fact of llmCharacter === null ? [] : llmFacts?.self ?? []) {
        selfIncoming.push({
          ...fact,
          ...llmScope(fact, 'self'),
          sourceSession: llmSourceSession,
          sourceKind: 'inferred',
          sourceTurnId: llmFactTurnId(fact),
          sourceAlgorithm: 'llm',
          sourceModel: typeof options.sourceModel === 'string' && options.sourceModel.length > 0 ? options.sourceModel : null,
          characterId: llmCharacter,
        })
      }
      if (llmCharacter === null && ((llmFacts?.user ?? []).length > 0 || (llmFacts?.self ?? []).length > 0)) {
        quarantineRow('memory_facts', null, { llmFacts }, 'denied-llm-facts')
      }
      userResult = mergeIntoDb('user', userIncoming)
      selfResult = mergeIntoDb('self', selfIncoming)
      for (const turn of list) {
        const userName = extractUserName(turn?.user ?? '')
        if (userName) setMeta(handle, 'profile.user_name', userName)
      }
      // 水位：优先用调用方在 await 之前记下的值（见 runFactExtraction），
      // 否则 LLM 期间新到的轮次会被一并标成"已抽取"，永远抽不到。
      const watermark = Number.isFinite(options.watermark) ? options.watermark : maxTurnRowid()
      setMeta(handle, 'memory.last_extract_rowid', watermark)
    })
    // v2.3.6（P0.6）：抽取到新的 user 侧事实 = 该域的一次"产出"（既有信号，不新造事件）。
    try {
      if (userResult.added > 0) noteCompetenceSignal('produce', { count: Math.min(5, userResult.added) })
    } catch {
      /* 能力证据失败不影响记忆写入 */
    }
    writeMarkdown()
    log('fact-extract', {
      mode: config.factExtractMode,
      sessions: [...new Set(list.map((turn) => turn?.sessionId).filter(Boolean))].length,
      characters: [
        ...new Set(
          list.map((turn) => turn?.characterId ?? fixedCharacterId ?? characterOf(turn?.sessionId)),
        ),
      ].length,
      user: { added: userResult.added, merged: userResult.merged, total: facts('user', internalScopeAll()).length },
      self: { added: selfResult.added, merged: selfResult.merged, total: facts('self', internalScopeAll()).length },
    })
    return { user: userResult, self: selfResult }
  }

  /** 跑一次事实抽取：规则同步生效；`llm` 模式追加一次异步 LLM 补充（失败静默）。 */
  async function runFactExtraction() {
    if (extracting || closed) return
    extracting = true
    try {
      const count = Math.min(config.factExtractInterval, Number(handle.prepare('SELECT COUNT(*) AS c FROM memory_turns').get()?.c) || 0)
      if (count <= 0) return
      const recent = recentTurns(count, internalScopeAll()).filter((turn) => !isNoiseTurn(turn) && turn.origin !== 'system')
      if (recent.length === 0) return
      // v2.3.1：水位在 await 之前取——LLM 调用期间新到的轮次留到下一轮处理。
      const watermark = maxTurnRowid()
      // v3.9.0（P0-02）：按轮次行内的 character_id 分组，逐角色抽取；LLM 只看到本角色
      // 的轮次，写入用固定角色作用域——不再全角色读、写死 self。
      const owners = [...new Set(recent.map((turn) => turn.characterId).filter((id) => typeof id === 'string' && id.length > 0))]
      for (const owner of owners) {
        const ownerTurns = recent.filter((turn) => turn.characterId === owner)
        if (ownerTurns.length === 0) continue
        let llmFacts
        let sourceModel = null
        if (config.factExtractMode === 'llm' && ctx !== undefined) {
          try {
            const route = resolveRoute(ctx, {})
            sourceModel = typeof route?.model === 'string' && route.model.length > 0 ? route.model : null
            const output = await completeText(ctx, {
              route,
              system: FACT_SYSTEM_PROMPT,
              messages: [
                {
                  role: 'user',
                  content: [
                    {
                      type: 'text',
                      text: ownerTurns.map((turn) => `[turn:${turn.id}]\n用户：${turn.user}\n助手：${turn.assistant}`).join('\n\n'),
                    },
                  ],
                },
              ],
              temperature: 0.2,
              maxTokens: 400,
              signal: AbortSignal.timeout(30000),
            })
            llmFacts = parseDualFactList(output)
          } catch (error) {
            log('fact-llm-failed', { characterId: owner, message: error?.message ?? String(error) })
          }
        }
        applyFacts(ownerTurns, llmFacts, internalOwnerScope(owner, { watermark, sourceModel }))
      }
    } finally {
      extracting = false
    }
  }

  /** 跑一次滚动摘要：一次 LLM 调用同时产出 user / self 两份摘要（失败静默）。 */
  async function runSummary() {
    if (summarizing || closed) return
    summarizing = true
    try {
      if (!ctx) return
      const turns = recentTurns(Math.min(config.summaryThreshold, 60), internalScopeAll()).filter(
        (turn) => !isNoiseTurn(turn) && turn.origin !== 'system',
      )
      if (turns.length === 0) return
      // v2.3.1：水位在 await 之前取（原因同 runFactExtraction）。
      const watermark = maxTurnRowid()
      // v3.9.0（P0-02）：每个角色独立摘要，不再把所有角色轮次混在一起写死给 self。
      const owners = [...new Set(turns.map((turn) => turn.characterId).filter((id) => typeof id === 'string' && id.length > 0))]
      for (const owner of owners) {
        const ownerTurns = turns.filter((turn) => turn.characterId === owner)
        if (ownerTurns.length === 0) continue
        const previous = summariesForCharacter(owner)
        const route = resolveRoute(ctx, {})
        const output = await completeText(ctx, {
          route,
          system: SUMMARY_SYSTEM_PROMPT,
          messages: [
            {
              role: 'user',
              content: [
                {
                  type: 'text',
                  text: [
                    `已有 user 侧摘要：${previous.user.text.length > 0 ? previous.user.text : '（还没有）'}`,
                    `已有 self 侧摘要：${previous.self.text.length > 0 ? previous.self.text : '（还没有）'}`,
                    '',
                    '需要并入摘要的最近对话：',
                    ownerTurns.map((turn) => `用户：${turn.user}\n助手：${turn.assistant}`).join('\n\n'),
                    '',
                    '请输出合并后的双侧摘要 JSON。',
                  ].join('\n'),
                },
              ],
            },
          ],
          temperature: 0.2,
          maxTokens: 600,
          signal: AbortSignal.timeout(30000),
        })
        const parsed = parseDualSummary(output)
        if (!parsed) continue
        const summaryTurnIds = ownerTurns.map((item) => item.id)
        const summaryModel = typeof route?.model === 'string' && route.model.length > 0 ? route.model : null
        if (parsed.user.length > 0) setSummaryForCharacter('user', parsed.user, owner, summaryTurnIds, 'llm', summaryModel)
        if (parsed.self.length > 0) setSummaryForCharacter('self', parsed.self, owner, summaryTurnIds, 'llm', summaryModel)
        log('summary-updated', { characterId: owner, user: parsed.user.length, self: parsed.self.length })
      }
      setMeta(handle, 'memory.last_summary_rowid', watermark)
    } catch (error) {
      log('summary-failed', { message: error?.message ?? String(error) })
    } finally {
      summarizing = false
    }
  }

  /** 采集器序号持久化读。 */
  function getLastSeq(sessionId) {
    const row = handle
      .prepare("SELECT last_seq FROM collector_state WHERE session_id = ? AND layer = 'memory'")
      .get(sessionId)
    return row === undefined ? undefined : Number(row.last_seq)
  }


  /** 读取该角色待配对的用户消息（重载后可继续配对；v3.9.0 按首次接收角色分槽）。 */
  function getPending(sessionId, characterId = DEFAULT_CHARACTER_ID) {
    const row = handle
      .prepare("SELECT user_text, seq FROM collector_pending WHERE session_id = ? AND layer = 'memory' AND character_id = ?")
      .get(sessionId, String(characterId ?? DEFAULT_CHARACTER_ID))
    return row === undefined ? undefined : { text: row.user_text, seq: Number(row.seq) }
  }

  /** 持久化待配对的用户消息。 */
  function setPending(sessionId, pending) {
    const owner =
      typeof pending?.characterId === 'string' && pending.characterId.length < 200 ? pending.characterId : DEFAULT_CHARACTER_ID
    handle
      .prepare(
        "INSERT INTO collector_pending(session_id, layer, character_id, user_text, seq, at) VALUES(?, 'memory', ?, ?, ?, ?) " +
          "ON CONFLICT(session_id, layer, character_id) DO UPDATE SET user_text = excluded.user_text, seq = excluded.seq, at = excluded.at",
      )
      .run(sessionId, owner, pending.text, pending.seq, pending.at ?? new Date().toISOString())
  }

  /** 清除待配对的用户消息。 */
  function clearPending(sessionId, characterId = DEFAULT_CHARACTER_ID) {
    handle
      .prepare("DELETE FROM collector_pending WHERE session_id = ? AND layer = 'memory' AND character_id = ?")
      .run(sessionId, String(characterId ?? DEFAULT_CHARACTER_ID))
  }

  /** 采集器序号持久化写。 */
  function setLastSeq(sessionId, seq) {
    handle
      .prepare(
        `INSERT INTO collector_state(session_id, layer, last_seq, updated_at) VALUES(?, 'memory', ?, ?)
         ON CONFLICT(session_id, layer) DO UPDATE SET last_seq = MAX(last_seq, excluded.last_seq), updated_at = excluded.updated_at`,
      )
      .run(sessionId, seq, new Date().toISOString())
  }

  /** 快照（命令 / 测试 / 其它插件用）。 */
  function snapshot(options = {}) {
    const characterId = scopeFromOptions(options)
    if (characterId === null) {
      return {
        summaries: { user: { text: '', updatedAt: null }, self: { text: '', updatedAt: null } },
        facts: { user: [], self: [] },
        profile: null,
        episodes: [],
        recentTurns: [],
        events: [],
        learning: null,
        counts: { ...counts(), collector: service.collectorStats() },
      }
    }
    const scope = characterId === undefined ? internalScopeAll() : internalScope(characterId)
    const summary = summariesForCharacter(characterId ?? DEFAULT_CHARACTER_ID)
    return {
      summaries: summary,
      facts: { user: facts('user', scope), self: facts('self', scope) },
      profile: service.profile(),
      episodes: episodes(20, scope),
      recentTurns: recentTurns(20, scope),
      events: events(10, scope),
      learning: learning !== undefined ? learning.stats() : null,
      counts: { ...counts(), collector: service.collectorStats() },
    }
  }

  /** 重置（默认先 VACUUM INTO 备份；删除全部记忆域表：原文/事实/摘要/情节/事件/实体/归档/角色/召回学习/采集状态）。 */
  function reset(options = {}) {
    const backups = []
    if (options.backup !== false) {
      try {
        const backupFile = `${dbFile}.bak-${Date.now()}`
        handle.db.exec(`VACUUM INTO '${backupFile.replaceAll("'", "''")}'`)
        backups.push(backupFile)
      } catch (error) {
        log('db-backup-failed', { message: error?.message ?? String(error) })
        // v3.9.1（P1-03）：要求备份却备份失败 → 中止 reset，不能继续删除长期记忆。
        return { ok: false, reason: 'backup-failed', error: error?.message ?? String(error), backups: [] }
      }
    }
    handle.transaction(() => {
      handle.db.exec('DELETE FROM memory_turns')
      handle.db.exec('DELETE FROM memory_derived_jobs')
      handle.db.exec('DELETE FROM memory_search_terms')
      handle.db.exec('DELETE FROM recall_anchors')
      handle.db.exec('DELETE FROM memory_facts')
      handle.db.exec('DELETE FROM memory_fact_evidence')
      handle.db.exec('DELETE FROM memory_summaries')
      handle.db.exec('DELETE FROM memory_summary_versions')
      handle.db.exec('DELETE FROM memory_episodes')
      handle.db.exec('DELETE FROM memory_events')
      // v2.3.1：实体档案 / 归档记录 / 表意识槽位 / 角色定义也是"记忆"，reset 必须一起忘掉。
      handle.db.exec('DELETE FROM entities')
      handle.db.exec('DELETE FROM entity_facts')
      handle.db.exec('DELETE FROM entity_turns')
      // v2.6.0 / v2.7.0：别名、角色认知与结构化 Episode 也属于记忆域。
      handle.db.exec('DELETE FROM entity_aliases')
      handle.db.exec('DELETE FROM character_entity_knowledge')
      handle.db.exec('DELETE FROM episodes')
      handle.db.exec('DELETE FROM episode_entities')
      handle.db.exec('DELETE FROM episode_events')
      // v2.9.0：病例 / 就诊 / 病例要点同属记忆域（只在医疗扩展启用或旧库残留时存在）。
      // v3.8.1（Phase 2 去硬编码）：核心不再点名医疗表，表清单由扩展模块自己声明。
      for (const table of medicalMemoryTables()) {
        if (tableExists(handle.db, table)) handle.db.exec(`DELETE FROM ${table}`)
      }
      // v3.0.0（Phase 3.1）：认知档案/观察/观点/变化历史同属记忆域。
      handle.db.exec('DELETE FROM cognitive_profiles')
      handle.db.exec('DELETE FROM observations')
      handle.db.exec('DELETE FROM beliefs')
      handle.db.exec('DELETE FROM belief_changes')
      handle.db.exec('DELETE FROM cognitive_profile_events')
      // v3.1.0（Phase 3.2）：人格变化提议与关系历史同属记忆域。
      handle.db.exec('DELETE FROM persona_changes')
      handle.db.exec('DELETE FROM relationships')
      handle.db.exec('DELETE FROM relationship_history')
      // v3.3.9（复核 C17）：人格基线与特征一并清空，避免只删 meta 留下不一致状态。
      handle.db.exec('DELETE FROM persona_traits')
      handle.db.exec('DELETE FROM persona_baseline')
      handle.db.exec('DELETE FROM persona_baseline_meta')
      // v3.2.0（Phase 3.3）：跨角色授权与共享知识也属于记忆域。
      handle.db.exec('DELETE FROM memory_access_grants')
      handle.db.exec('DELETE FROM shared_knowledge')
      handle.db.exec('DELETE FROM shared_knowledge_assessments')
      handle.db.exec('DELETE FROM shared_knowledge_history')
      // v3.5.1（P4-02）：Phase 4 持续事项与公共知识也属于记忆域；表可能未建，逐个守卫。
      for (const table of [
        'continuity_artifacts',
        'continuity_extension_data',
        'continuity_extension_history',
        'continuity_actions',
        'continuity_decisions',
        'continuity_knowledge',
        'continuity_timeline',
        'continuity_relations',
        'continuity_record_episodes',
        'continuity_record_entities',
        'continuity_records',
        'public_knowledge',
      ]) {
        try {
          handle.db.exec(`DELETE FROM ${table}`)
        } catch {
          /* 可选表不存在 */
        }
      }
      handle.db.exec('DELETE FROM characters')
      handle.db.exec('DELETE FROM character_versions')
      handle.db.exec('DELETE FROM memory_archives')
      handle.db.exec('DELETE FROM wm_state')
      // v2.3.5（P0.5）：角色绑定与 U 层（"忘掉一切"必须连"我在和谁说话 / 设备级用户档案"一起忘）。
      handle.db.exec('DELETE FROM session_character')
      handle.db.exec('DELETE FROM user_profile')
      // v2.3.6（P0.6）：能力档案（用户级）与护栏日志也是"关于这个人的数据"，一起清。
      handle.db.exec('DELETE FROM user_competence')
      handle.db.exec('DELETE FROM guardrail_log')
      handle.prepare("DELETE FROM meta WHERE key LIKE 'competence.%'").run()
      // v2.3.7（P2）：即时体验标签同样属于记忆域。
      handle.db.exec('DELETE FROM experience')
      // v2.3.1：召回自学习数据同样清空（learning.reset 会重建特征权重初始行）。
      handle.db.exec('DELETE FROM recall_item_stats')
      handle.db.exec('DELETE FROM recall_term_weights')
      handle.db.exec('DELETE FROM recall_misses')
      handle.db.exec('DELETE FROM recall_feature_weights')
      handle.prepare('DELETE FROM collector_state WHERE layer = ?').run('memory')
      handle.prepare('DELETE FROM collector_pending WHERE layer = ?').run('memory')
      handle.prepare("DELETE FROM meta WHERE key LIKE 'memory.%' OR key = 'profile.user_name'").run()
    })
    learning?.reset()
    // 特征权重行删掉后立刻补回初始值，避免读取侧长期走兜底。
    seedRecallFeatures(handle.db)
    // 实体/角色服务是懒创建的：清表后丢掉缓存实例，下次读会重新建。
    entities = null
    episodeRegistry = null
    caseRegistry = null
    cognitionRegistry = null
    evolutionRegistry = null
    sharingRegistry = null
    continuityRegistry = null
    publicKnowledgeRegistry = null
    characters = null
    // v2.3.4：置信度计数随事实一起删了；待反馈的注入列表也一并清空。
    lastInjectedBySession.clear()
    // v2.3.6：能力仓库是懒创建的；清表后丢掉缓存实例（计数在 meta 里已清）。
    competence = undefined
    writeMarkdown(true)
    log('memory-reset', { backups: backups.length })
    return { ok: true, backups }
  }

  /**
   * v3.8.1（R-E1）：本轮文本唯一命中的实体 id（用于把观察自动挂到实体上）。
   *
   * 只在唯一强命中时返回（宁缺毋滥）；实体层不可用/解析失败返回 null，不影响整理主链路。
   */
  function firstEntityIdForText(text, characterId) {
    const store = service.entities()
    if (store === null || store === undefined) return null
    try {
      const matches = store.resolveMentions(String(text ?? ''), 1, { characterId })
      const first = Array.isArray(matches) ? matches[0] : null
      return typeof first?.id === 'string' && first.id.length > 0 ? first.id : null
    } catch (error) {
      log('cognitive-entity-link-failed', { message: error?.message ?? String(error) })
      return null
    }
  }

  /**
   * v3.8.2（S1）：只接受属于该角色的**结构化** Episode id（`episodes` 表）。
   *
   * consolidator 传入的是 `memory_episodes`（对话摘要）的 id，与结构化 Episode 是两套
   * id 空间；混用会让归属校验失败，观察被整批丢弃。这里显式过滤，宁可少挂一条关联，
   * 也不能丢观察。
   */
  function structuredEpisodeId(value, characterId) {
    if (typeof value !== 'string' || value.trim().length === 0) return undefined
    const id = value.trim()
    try {
      if (!tableExists(handle.db, 'episodes')) return undefined
      const row = handle.db.prepare('SELECT id FROM episodes WHERE id = ? AND character_id = ?').get(id, characterId)
      if (row === undefined) {
        log('cognitive-episode-id-skipped', { episodeId: id, characterId, reason: 'not-a-structured-episode' })
        return undefined
      }
      return id
    } catch (error) {
      log('cognitive-episode-lookup-failed', { message: error?.message ?? String(error) })
      return undefined
    }
  }

  /**
   * v3.10.0（P0）：角色档案接口的作用域解析。显式 characterId 优先；
   * 未给时仅在**单角色 self-fallback 策略**下回落 self；多角色部署返回 null（安全拒绝）。
   */
  function characterScopeOrNull(characterId) {
    if (typeof characterId === 'string' && characterId.trim().length > 0) return characterId.trim()
    return identityPolicyNow() === 'self-fallback' ? DEFAULT_CHARACTER_ID : null
  }

  /** v3.12.0（Phase 5）：原始记忆检索/索引存储（派生索引可重建）。 */
  function recall5Store() {
    if (handle === undefined) return null
    if (recall5 === null) recall5 = createRecall5Store({ handle, log })
    return recall5
  }

  const service = {
    name: 'dsh-memory',
    config,
    dir,
    dbFile,
    /**
     * v3.7.2（Phase 2 目录级迁移）：领域扩展开关的**只读快照**。
     * 命令面（如 `/brain patient`）据此判断医疗扩展是否启用；未启用时不得读医疗语义。
     */
    domains,
    init,
    close() {
      closed = true
      // 节流里可能还有一次没写的 brain.md：先落盘再关库。
      if (markdownTimer !== null) {
        clearTimeout(markdownTimer)
        markdownTimer = null
      }
      characters = null
      entities = null
      episodeRegistry = null
      caseRegistry = null
      cognitionRegistry = null
      evolutionRegistry = null
      sharingRegistry = null
      if (handle !== undefined) {
        try {
          if (markdownDirty) writeMarkdown(true)
        } catch {
          /* 卸载时写盘失败忽略 */
        }
        handle.release()
      }
      handle = undefined
    },
    rememberTurn,
    rememberEvent,
    events,
    // v3.12.0（Phase 5 D1/D2）：原始记忆统一检索入口、原文精确定位、可重建索引。
    recallSearch(options = {}) {
      const characterId = scopeFromOptions(options)
      if (typeof characterId !== 'string') {
        return { ok: false, reason: 'character-required', evidence: [], total: 0, nextCursor: null, hasMore: false }
      }
      const store = recall5Store()
      if (!store) return { ok: false, reason: 'memory-unavailable', evidence: [], total: 0 }
      return store.searchTurns({
        characterId,
        query: options.query ?? options.text,
        limit: options.limit,
        cursor: options.cursor,
        exactOnly: options.exactOnly === true,
      })
    },
    /**
     * v3.12.4（Phase 5 多方式统一入口）：按输入选择一个召回方式：
     * search（关键词/精确原文）、original（只原文）、turn/entity/episode/belief/time（继续追溯）。
     * 所有方式都经过同一角色作用域与证据格式。
     */
    recallLookup(input = {}) {
      const characterId = scopeFromOptions(input)
      if (typeof characterId !== 'string') return { ok: false, reason: 'character-required', evidence: [] }
      const store = recall5Store()
      if (!store) return { ok: false, reason: 'memory-unavailable', evidence: [] }
      const mode = String(
        input.mode ??
          (input.entityId !== undefined
            ? 'entity'
            : input.episodeId !== undefined
              ? 'episode'
              : input.beliefId !== undefined
                ? 'belief'
                : input.turnId !== undefined
                  ? 'turn'
                  : input.from !== undefined || input.to !== undefined
                    ? 'time'
                    : 'search'),
      ).toLowerCase()
      try {
        if (mode === 'search') {
          return { ...store.searchTurns({ characterId, query: input.query ?? input.text, limit: input.limit, cursor: input.cursor }), mode }
        }
        if (mode === 'original') {
          return { ...store.recallOriginal({ characterId, query: input.query ?? input.text, limit: input.limit, cursor: input.cursor }), mode }
        }
        if (mode === 'turn') {
          if (input.turnId === undefined && input.id === undefined) return { ok: false, reason: 'id-required', evidence: [] }
          return {
            ...store.expand({ characterId, kind: 'turn', id: input.turnId ?? input.id, before: input.before, after: input.after, limit: input.limit }),
            mode,
          }
        }
        if (mode === 'entity' || mode === 'episode' || mode === 'belief') {
          const idField = mode === 'entity' ? 'entityId' : mode === 'episode' ? 'episodeId' : 'beliefId'
          const id = input[idField] ?? input.id
          if (typeof id !== 'string' || id.length === 0) return { ok: false, reason: 'id-required', evidence: [] }
          return { ...store.expand({ characterId, kind: mode, id, limit: input.limit, cursor: input.cursor }), mode }
        }
        if (mode === 'time') {
          return { ...store.expand({ characterId, kind: 'time', from: input.from, to: input.to, limit: input.limit, cursor: input.cursor }), mode }
        }
        return { ok: false, reason: 'unsupported-lookup-mode', mode }
      } catch (error) {
        return { ok: false, reason: 'lookup-failed', error: error?.message ?? String(error), mode }
      }
    },
    /** 只返回完整原文轮次（user + assistant），不以摘要/事实/推断替代。 */
    recallOriginal(query, options = {}) {
      const characterId = scopeFromOptions(options)
      if (typeof characterId !== 'string') return { ok: false, reason: 'character-required', turns: [], evidence: [], total: 0 }
      const store = recall5Store()
      if (!store) return { ok: false, reason: 'memory-unavailable', turns: [], evidence: [], total: 0 }
      return store.recallOriginal({ characterId, query, limit: options.limit, cursor: options.cursor })
    },
    recallTurn(turnId, options = {}) {
      const characterId = scopeFromOptions(options)
      if (typeof characterId !== 'string') return { ok: false, reason: 'character-required' }
      return recall5Store()?.recallTurn({ characterId, turnId }) ?? { ok: false, reason: 'memory-unavailable' }
    },
    recallTurnContext(turnId, options = {}) {
      const characterId = scopeFromOptions(options)
      if (typeof characterId !== 'string') return { ok: false, reason: 'character-required' }
      return (
        recall5Store()?.recallTurnContext({
          characterId,
          turnId,
          before: options.before,
          after: options.after,
        }) ?? { ok: false, reason: 'memory-unavailable' }
      )
    },
    /** 只重建索引表（不修改/不删除 memory_turns）；characterId 字符串可指定角色，不传则重建全部。 */
    recallRebuildIndex(characterIdOrOptions) {
      const store = recall5Store()
      if (!store) return -1
      let characterId
      if (typeof characterIdOrOptions === 'string') characterId = characterIdOrOptions
      else if (characterIdOrOptions === undefined) characterId = null
      else characterId = scopeFromOptions(characterIdOrOptions)
      if (characterId === null && characterIdOrOptions !== undefined) return -1
      return store.rebuildIndex(characterId)
    },
    recallIndexStats(characterIdOrOptions) {
      const store = recall5Store()
      if (!store) return { terms: 0, indexedTurns: 0 }
      let characterId
      if (typeof characterIdOrOptions === 'string') characterId = characterIdOrOptions
      else if (characterIdOrOptions === undefined) characterId = null
      else characterId = scopeFromOptions(characterIdOrOptions)
      if (characterId === null && characterIdOrOptions !== undefined) return { terms: 0, indexedTurns: 0 }
      return store.indexStats(characterId)
    },
    /** v3.12.2（Phase 5 D4）：从原轮次/实体/Episode/观点/时间线索继续追溯；结果带来源与 derived 标识。 */
    recallExpand(input = {}) {
      const characterId = scopeFromOptions(input)
      if (typeof characterId !== 'string') return { ok: false, reason: 'character-required', evidence: [] }
      const store = recall5Store()
      if (!store) return { ok: false, reason: 'memory-unavailable', evidence: [] }
      return store.expand({ ...input, characterId })
    },
    // v3.12.1（Phase 5 D3）：工作记忆锚点（可清空/可重建；只操作 recall_anchors）。
    recallAnchors(options = {}) {
      const characterId = scopeFromOptions(options)
      if (typeof characterId !== 'string') return []
      return recall5Store()?.anchors({ characterId, sessionId: options.sessionId ?? null }) ?? []
    },
    recallAnchorSet(kind, key, value, options = {}) {
      const characterId = scopeFromOptions(options)
      if (typeof characterId !== 'string') return { ok: false, reason: 'character-required' }
      const sessionId = typeof options.sessionId === 'string' ? options.sessionId : ''
      if (sessionId.length === 0) return { ok: false, reason: 'session-required' }
      return (
        recall5Store()?.setAnchor({
          characterId,
          sessionId,
          kind,
          key,
          value,
          sourceTurnId: options.sourceTurnId,
          sourceEpisodeId: options.sourceEpisodeId,
          expiresAt: options.expiresAt,
        }) ?? { ok: false, reason: 'memory-unavailable' }
      )
    },
    recallAnchorClear(options = {}) {
      const characterId = scopeFromOptions(options)
      if (typeof characterId !== 'string') return 0
      return recall5Store()?.clearAnchors({ characterId, sessionId: options.sessionId ?? null }) ?? 0
    },
    recallAnchorRebuild(options = {}) {
      const characterId = scopeFromOptions(options)
      if (typeof characterId !== 'string') return { ok: false, reason: 'character-required', anchors: [] }
      const sessionId = typeof options.sessionId === 'string' ? options.sessionId : ''
      if (sessionId.length === 0) return { ok: false, reason: 'session-required', anchors: [] }
      return (
        recall5Store()?.rebuildAnchors({
          characterId,
          sessionId,
          task: options.task,
          text: options.text,
          entities: options.entities,
          episodes: options.episodes,
          questions: options.questions,
          recalledRefs: options.recalledRefs,
          inferences: options.inferences,
          clues: options.clues,
        }) ?? { ok: false, reason: 'memory-unavailable', anchors: [] }
      )
    },
    // v2.1.0：召回自学习（context 层调用；enabled=false 时全是 no-op）。
    recallLearning() {
      return { enabled: learning?.enabled === true, mode: learning?.mode ?? 'rule' }
    },
    recallFeatureWeights(characterId = '') {
      return learning?.featureWeights(characterId) ?? { relevance: 1, salience: 1, recency: 1, topic: 1, affection: 1 }
    },
    recallTermFactor(terms, characterId = '') {
      return learning?.termFactor(terms, characterId) ?? 1
    },
    recordRecallInjection(items, characterId = '') {
      return learning?.recordInjection(items, characterId) ?? 0
    },
    applyRecallAttribution(input, characterId = '') {
      const result = learning?.applyAttribution({ ...(input ?? {}), characterId }) ?? { ok: false, reason: 'disabled' }
      // v2.3.6（P0.6）：学习层的 used 信号 = 用户"用上了这条"的既有确认信号（不新造事件）。
      try {
        const used = Array.isArray(input?.attribution?.usedIds) ? input.attribution.usedIds.length : 0
        if (result?.ok === true && used > 0) noteCompetenceSignal('confirm', { count: Math.min(3, used) })
      } catch {
        /* 能力证据失败不影响学习归因 */
      }
      return result
    },
    recordRecallMiss(input) {
      const result = learning?.recordMiss(input) ?? { ok: false, reason: 'disabled' }
      // v2.3.6（P0.6）：用户说「你忘了/不记得」= 回退信号（既有信号，扣分用）。
      try {
        if (result?.ok === true) noteCompetenceSignal('fallback')
      } catch {
        /* 能力证据失败不影响 miss 记录 */
      }
      return result
    },
    learningStats(characterId = '') {
      return learning?.stats(characterId) ?? { enabled: false }
    },
    resetRecallLearning() {
      return learning?.reset() ?? false
    },
    recentTurns,
    turns,
    fetchTurn,
    fetchRange,
    findTurnBySeq,
    searchTurns,
    recentOriginal,
    recallOriginals,
    recordArchive,
    markArchived,
    archives,
    unconsolidatedTurns,
    unconsolidatedOwners,
    markConsolidated,
    rememberEpisode,
    episodes,
    recallEpisodes,
    appendSummary,
    recall,
    facts,
    factsForPrompt,
    upsertFact,
    removeFact,
    // v2.3.4（心智回路 P0a）：置信度 / 来源 / 用户确认-否定 / 元认知与 explain 用。
    confidenceOf,
    confirmFact,
    markFactsInjected,
    observeFactFeedback,
    summaries,
    setSummary,
    profile() {
      const value = getMetaValue(handle, 'profile.user_name')
      return { userName: typeof value === 'string' && value.length > 0 ? value : null }
    },
    snapshot,
    reset,
    /** 采集器统计注入（插件在创建 collector 后调用）。 */
    setCollectorStats(fn) {
      collectorStatsProvider = fn
    },
    collectorStats() {
      return typeof collectorStatsProvider === 'function' ? collectorStatsProvider() : undefined
    },
    // 采集 / 低频任务内部接口（插件与测试使用）
    dueForFacts,
    dueForSummary,
    runFactExtraction,
    runSummary,
    applyFacts,
    // v2.2.0：角色层（"我是谁"）。定义由模型按对话写出，存在 DB 里并保留版本历史。
    characters() {
      if (!handle) return null
      if (characters === null || characters === undefined) {
        characters = createCharacterStore({ db: handle.db, log })
        characters.ensure({ name: '' })
      }
      return characters
    },
    character(characterId) {
      const store = service.characters()
      const scope = characterScopeOrNull(characterId)
      return store && scope !== null ? store.get(scope) : null
    },
    characterVersions(characterIdOrLimit = 10, maybeLimit = 10) {
      let requested
      let limit = 10
      if (typeof characterIdOrLimit === 'string') {
        requested = characterIdOrLimit
        limit = Number(maybeLimit) || 10
      } else {
        limit = Number(characterIdOrLimit) || 10
        if (typeof maybeLimit === 'string') requested = maybeLimit
      }
      const scope = characterScopeOrNull(requested)
      const store = service.characters()
      return store && scope !== null ? store.versions(limit, scope) : []
    },
    saveCharacter(inputOrCharacterId, maybeInput) {
      let requested
      let input
      if (typeof inputOrCharacterId === 'string') {
        requested = inputOrCharacterId
        input = maybeInput !== null && typeof maybeInput === 'object' ? maybeInput : {}
      } else {
        input = inputOrCharacterId !== null && typeof inputOrCharacterId === 'object' ? inputOrCharacterId : {}
        if (typeof maybeInput === 'string') requested = maybeInput
      }
      const scope = characterScopeOrNull(requested)
      const store = service.characters()
      if (!store) return { ok: false, reason: 'no-store' }
      if (scope === null) return { ok: false, reason: 'character-required' }
      return store.save(input, scope)
    },
    renameCharacter(input = {}, characterId) {
      const scope = characterScopeOrNull(characterId)
      const store = service.characters()
      if (!store) return null
      if (scope === null) return null
      return store.setMeta(input, scope)
    },
    characterNeedsRevision(evidenceTurnsOrCharacterId, everyTurns = 6, maybeCharacterId) {
      let characterId
      let evidenceTurns
      let every = 6
      if (typeof evidenceTurnsOrCharacterId === 'string') {
        characterId = evidenceTurnsOrCharacterId
        evidenceTurns = everyTurns
        every = Number.isFinite(Number(maybeCharacterId)) ? Number(maybeCharacterId) : 6
      } else {
        evidenceTurns = evidenceTurnsOrCharacterId
        every = Number.isFinite(Number(everyTurns)) ? Number(everyTurns) : 6
        if (typeof maybeCharacterId === 'string') characterId = maybeCharacterId
      }
      const scope = characterScopeOrNull(characterId)
      const store = service.characters()
      if (!store) return { needed: false, reason: 'no-store' }
      if (scope === null) return { needed: false, reason: 'character-required' }
      return store.needsRevision({ evidenceTurns, everyTurns: every }, scope)
    },
    /** P0：按角色统计原始轮数（人格自动演化不得使用全库 counts()）。 */
    characterTurnCount(characterId) {
      const scope = characterScopeOrNull(characterId)
      if (!handle || scope === null) return null
      try {
        return Number(handle.prepare('SELECT COUNT(*) AS c FROM memory_turns WHERE character_id = ?').get(scope)?.c) || 0
      } catch {
        return null
      }
    },
    /** 角色定义（给 context 层渲染注入段用）。 */
    characterRow(characterId) {
      return service.character(characterId)
    },
    // v2.3.5（P0.5）：会话 → 角色绑定。
    characterOf,
    setCharacter,
    setCharacterChecked,
    // v2.5.0（Phase 1）：访问边界（唯一入口；与 access.js 的检索打分分离）。
    boundaryFor,
    characterForSession,
    identityPolicyNow,
    spaceOf: spaceIdOf,
    quarantineCount,
    health,
    markDegraded,
    // v2.3.7：access shadow 的只读曝光查询（recall_item_stats.injected）。
    recallExposure,
    // v2.3.7（P2 即时体验 X）：每轮稀疏标签 + 回看。
    recordExperience,
    recentExperience,
    // v2.3.5（P0.5）：U 层（设备级用户档案，只收白名单字段；自动抽取永远不写）。
    listUserProfile,
    upsertUserProfile,
    userProfileForPrompt,
    // v2.3.6（P0.6）：能力档案 K（用户级）+ 三级护栏 + 护栏日志。
    competenceOf,
    competenceList,
    setDeclaredLevel,
    explainCompetence,
    setCompetenceDomain,
    competenceDomainOf,
    competencePromptLines,
    noteCompetenceSignal,
    evaluateGuardrail,
    logGuardrail,
    guardrailLog,
    safetyTextsFromProfile,
    // v2.3.0：实体层（患者 / 客户 / 项目…）。规则抽取，宁缺毋滥。
    entities() {
      if (!handle) return null
      if (entities === null || entities === undefined) {
        // v3.5.1（Phase 2 解耦）：医疗字段白名单 / 匿名病例分支按域开关门禁。
        entities = createEntityStore({ db: handle.db, log, domains })
      }
      return entities
    },
    entityList(limit = 50, options = {}) {
      const store = service.entities()
      const characterId = entityCharacterOf(options)
      return store && characterId !== null ? store.list(limit, { characterId }) : []
    },
    /** 按名字或 id 取档案（`/brain patient <名字>`）。 */
    entityProfile(nameOrId, options = {}) {
      const store = service.entities()
      if (!store) return null
      const key = String(nameOrId ?? '').trim()
      if (key.length === 0) return null
      const characterId = entityCharacterOf(options)
      if (characterId === null) return null
      const byId = store.get(key, { characterId })
      const entity = byId ?? store.findByName(key, { characterId })
      return entity ? store.profile(entity.id, { ...options, characterId }) : null
    },
    /** 从一批轮次里抽实体并建关联（后台整理时调用；同步、纯 DB）。 */
    entityIngest(turns, options = {}) {
      const store = service.entities()
      if (!store) return { entities: 0, links: 0 }
      try {
        // v3.3.4（复核 B2）：按 turn 的 sessionId 拆批，避免混合批次把
        // 其它会话/角色的实体全部写到第一个会话的角色下。
        const list = Array.isArray(turns) ? turns : []
        const groups = new Map()
        for (const turn of list) {
          const sessionId =
            typeof turn?.sessionId === 'string' && turn.sessionId.length > 0
              ? turn.sessionId
              : typeof options.sessionId === 'string'
                ? options.sessionId
                : ''
          if (!groups.has(sessionId)) groups.set(sessionId, [])
          groups.get(sessionId).push(turn)
        }
        let entities = 0
        let links = 0
        const fixedOwner = entityCharacterOf(options)
        for (const [sessionId, batch] of groups) {
          const characterId = typeof fixedOwner === 'string' && fixedOwner.length > 0 ? fixedOwner : entityCharacterOf({ sessionId })
          if (characterId === null) continue
          // v3.9.0（P0-02）：批次若带行级角色，必须与固定 owner 一致（不一致的整行不写）。
          const eligible = batch.filter(
            (turn) => typeof turn?.characterId !== 'string' || turn.characterId.length === 0 || turn.characterId === characterId,
          )
          if (eligible.length === 0) continue
          const result = store.ingestTurns(eligible, { characterId })
          entities += Number(result?.entities) || 0
          links += Number(result?.links) || 0
        }
        return { entities, links }
      } catch (error) {
        log('entity-ingest-failed', { message: error?.message ?? String(error) })
        return { entities: 0, links: 0 }
      }
    },
    /** 本轮文本里提到的已知实体（注入"当前对象"用）。 */
    entityResolve(text, limit = 2, options = {}) {
      const store = service.entities()
      const characterId = entityCharacterOf(options)
      return store && characterId !== null ? store.resolveMentions(text, limit, { characterId }) : []
    },
    /**
     * v2.6.0（Phase 2.1）：实体解析建议。
     *
     * 返回 `matched` / `new` / `candidate` / `ambiguous` / `unresolved` / `denied`；
     * 只给建议，不自动建实体、不自动合并。`boundary` 是权威角色来源。
     */
    entityResolveEntity(text, options = {}) {
      const store = service.entities()
      if (!store) return { status: 'unavailable', reason: 'no-store', candidates: [], confidence: 0 }
      const characterId = entityCharacterOf(options)
      if (characterId === null) {
        return { status: 'denied', reason: 'boundary-denied', candidates: [], confidence: 0 }
      }
      return store.resolveEntity(text, { ...options, characterId })
    },
    /** v2.6.0：给实体加结构化别名（幂等；限本角色）。 */
    entityAddAlias(entityId, options = {}) {
      const store = service.entities()
      if (!store) return null
      const characterId = entityCharacterOf(options)
      if (characterId === null) return null
      return store.addAlias(entityId, { ...options, characterId })
    },
    entityAliases(entityId, options = {}) {
      const store = service.entities()
      if (!store) return []
      const characterId = entityCharacterOf(options)
      return characterId === null ? [] : store.aliases(entityId, { characterId })
    },
    entityFindByAlias(aliasText, options = {}) {
      const store = service.entities()
      if (!store) return []
      const characterId = entityCharacterOf(options)
      return characterId === null ? [] : store.findByAlias(aliasText, { characterId })
    },
    entityKnowledge(entityId, options = {}) {
      const store = service.entities()
      if (!store) return null
      const characterId = entityCharacterOf(options)
      return characterId === null ? null : store.knowledgeOf(entityId, { characterId })
    },
    entityNoteKnowledge(entityId, options = {}) {
      const store = service.entities()
      if (!store) return null
      const characterId = entityCharacterOf(options)
      return characterId === null ? null : store.noteKnowledge(entityId, { ...options, characterId })
    },
    entitySetPrivateSummary(entityId, text, options = {}) {
      const store = service.entities()
      if (!store) return null
      const characterId = entityCharacterOf(options)
      return characterId === null ? null : store.setPrivateSummary(entityId, text, { characterId })
    },
    /**
     * v2.7.0（Phase 2.2）：结构化 Episode。
     * 所有方法先经 Boundary 解析角色；拒绝时返回 null / [] / {ok:false}。
     */
    episodeCreate(input = {}, options = {}) {
      const store = episodeStore()
      if (!store) return null
      const characterId = entityCharacterOf(options)
      if (characterId === null) return null
      try {
        return store.create({ ...input, characterId })
      } catch (error) {
        log('episode-create-failed', { message: error?.message ?? String(error) })
        if (handle !== undefined && handle.inTransaction) throw error
        return null
      }
    },
    episodeGet(id, options = {}) {
      const store = episodeStore()
      if (!store) return null
      const characterId = entityCharacterOf(options)
      return characterId === null ? null : store.get(id, { characterId })
    },
    episodeList(options = {}) {
      const store = episodeStore()
      if (!store) return []
      const characterId = entityCharacterOf(options)
      return characterId === null ? [] : store.list({ ...options, characterId })
    },
    episodeLinkEntity(episodeId, entityId, options = {}) {
      const store = episodeStore()
      if (!store) return null
      const characterId = entityCharacterOf(options)
      return characterId === null ? null : store.linkEntity(episodeId, entityId, { ...options, characterId })
    },
    episodeParticipants(id, options = {}) {
      const store = episodeStore()
      if (!store) return []
      const characterId = entityCharacterOf(options)
      return characterId === null ? [] : store.participants(id, { characterId })
    },
    episodeForEntity(entityId, options = {}) {
      const store = episodeStore()
      if (!store) return []
      const characterId = entityCharacterOf(options)
      return characterId === null ? [] : store.forEntity(entityId, { ...options, characterId })
    },
    episodeEvents(id, options = {}) {
      const store = episodeStore()
      if (!store) return []
      const characterId = entityCharacterOf(options)
      return characterId === null ? [] : store.events(id, { characterId })
    },
    episodeSetStatus(id, status, options = {}) {
      const store = episodeStore()
      if (!store) return { ok: false, reason: 'unavailable' }
      const characterId = entityCharacterOf(options)
      if (characterId === null) return { ok: false, reason: 'denied' }
      return store.setStatus(id, status, { ...options, characterId })
    },
    /**
     * v2.8.0（Phase 2.3）：一轮文本的实体解析与候选排序。
     *
     * 只读、不写库；返回 resolved / candidate / ambiguous / unresolved / denied。
     * 候选来源：名字/别名精确匹配、提及、会话焦点、最近 Episode 参与者。
     */
    resolveTurnEntities(text, options = {}) {
      const store = service.entities()
      const query = String(text ?? '')
      const empty = { status: 'unresolved', matches: [], focusUsed: false, query, reasons: [] }
      if (!store) return { ...empty, status: 'unavailable', reasons: ['no-store'] }
      const characterId = entityCharacterOf(options)
      if (characterId === null) return { ...empty, status: 'denied', reasons: ['boundary-denied'] }
      const sessionId = typeof options.sessionId === 'string' ? options.sessionId : ''
      const kind = typeof options.kind === 'string' ? options.kind : ''
      const exact = store.resolveEntity(query, { characterId, kind })
      const mentioned = store.resolveMentions(query, 5, { characterId })
      const aliasHits =
        typeof store.matchAliases === 'function' ? store.matchAliases(query, { characterId }) : []
      // 焦点只在出现指代/回溯信号时参与；普通陈述句不应被"最近聊过谁"强行接管。
      // v3.3.2（审查 Phase 2 M2）：指代词必须在句首或标点/空白之后，
      // 避免「其他」「其中」这类普通词打开焦点门控。
      const hasAnaphora =
        /(?:^|[，。！？；：、\s])(?:他(?!人)|她|它|他们|她们|它们|这个|那个|这位|那位|该(?=患者|项目|人|客户|对象|事|药|病|方案|角色|实体|病例|同事|朋友)|其(?!他|中|它|余|实|次)|上面|刚才|之前|上次|后来)/u.test(
          query,
        )
      const focused =
        sessionId.length > 0 && hasAnaphora
          ? store.focusEntities(sessionId, { characterId, ttlMs: options.focusTtlMs })
          : []
      const episodeParticipants = []
      const registry = episodeStore()
      if (registry !== null && focused.length > 0) {
        const seen = new Set(focused.map((entity) => entity.id))
        for (const entity of focused.slice(0, 2)) {
          for (const episode of registry.forEntity(entity.id, { characterId, limit: 3 })) {
            for (const participant of registry.participants(episode.id, { characterId })) {
              if (seen.has(participant.entityId)) continue
              const found = store.get(participant.entityId, { characterId })
              if (found !== null) {
                seen.add(participant.entityId)
                episodeParticipants.push(found)
              }
            }
          }
        }
      }
      return rankEntityResolution({
        query,
        kind,
        exact,
        aliasHits,
        mentioned,
        focused,
        episodeParticipants,
        limit: options.limit,
      })
    },
    /**
     * v2.8.0（Phase 2.3）：解析一轮并记录 Episode。
     *
     * 高置信 resolved → 建 captured Episode，参与者取置信度 ≥0.8 的候选；
     * candidate / ambiguous → 建 candidate Episode，不写参与者；
     * unresolved / denied → 不建 Episode（返回 episode:null）。
     * 写入只走 2.2 的幂等入口（同一 source_turn_id 不会重复建）。
     */
    resolveTurnAndRecord(turn, options = {}) {
      const source = turn !== null && typeof turn === 'object' ? turn : {}
      const sessionId =
        typeof options.sessionId === 'string' && options.sessionId.length > 0
          ? options.sessionId
          : typeof source.sessionId === 'string'
            ? source.sessionId
            : ''
      const resolution = service.resolveTurnEntities(source.user ?? '', { ...options, sessionId })
      if (!['resolved', 'candidate', 'ambiguous'].includes(resolution.status)) {
        return { resolution, episode: null }
      }
      const registry = episodeStore()
      if (registry === null) return { resolution, episode: null }
      const characterId = entityCharacterOf({ ...options, sessionId })
      if (characterId === null) return { resolution, episode: null }
      const participants =
        resolution.status === 'resolved'
          ? resolution.matches
              .filter((match) => match.confidence >= 0.8)
              .slice(0, 3)
              .map((match) => ({
                entityId: match.entity.id,
                role: 'other',
                confidence: match.confidence,
                source: 'resolver',
              }))
          : []
      const sourceTurnId =
        typeof source.id === 'string' && source.id.length > 0
          ? source.id
          : typeof source.seq === 'number' && Number.isFinite(source.seq) && sessionId.length > 0
            ? `turn-${sessionId}-${source.seq}`
            : sessionId.length > 0
              ? `turn-${sessionId}-${fingerprintOf(`${source.at ?? ''}|${source.user ?? ''}`)}`
              : undefined
      const episode = registry.create({
        characterId,
        type: 'conversation',
        title: oneLine(source.user ?? '', 60) || '对话事件',
        summary: oneLine(source.user ?? '', 200),
        startedAt: typeof source.at === 'string' ? source.at : undefined,
        status: resolution.status === 'resolved' ? 'captured' : 'candidate',
        sourceSessionId: sessionId,
        sourceTurnId,
        confidence: resolution.matches[0]?.confidence ?? 0.5,
        participants,
      })
      return { resolution, episode }
    },
    /**
     * v2.9.0（Phase 2.4）：Patient / Case / Encounter 分离。
     * 全部方法先经 Boundary 解析角色；拒绝时返回 null / [] / {ok:false}。
     */
    caseCreate(input = {}, options = {}) {
      const store = caseStore()
      if (!store) return null
      const characterId = entityCharacterOf(options)
      return characterId === null ? null : store.create({ ...input, characterId })
    },
    caseGet(id, options = {}) {
      const store = caseStore()
      if (!store) return null
      const characterId = entityCharacterOf(options)
      return characterId === null ? null : store.get(id, { characterId })
    },
    caseList(options = {}) {
      const store = caseStore()
      if (!store) return []
      const characterId = entityCharacterOf(options)
      return characterId === null ? [] : store.list({ ...options, characterId })
    },
    caseForPatient(patientEntityId, options = {}) {
      const store = caseStore()
      if (!store) return []
      const characterId = entityCharacterOf(options)
      return characterId === null ? [] : store.patientCases(patientEntityId, { ...options, characterId })
    },
    caseSetStatus(id, status, options = {}) {
      const store = caseStore()
      if (!store) return { ok: false, reason: 'unavailable' }
      const characterId = entityCharacterOf(options)
      if (characterId === null) return { ok: false, reason: 'denied' }
      return store.setStatus(id, status, { ...options, characterId })
    },
    caseResolve(input = {}, options = {}) {
      const store = caseStore()
      if (!store) return { status: 'unavailable', reason: 'no-store' }
      const characterId = entityCharacterOf(options)
      if (characterId === null) return { status: 'denied', reason: 'boundary-denied' }
      return store.resolveForPatient({ ...input, characterId })
    },
    encounterCreate(input = {}, options = {}) {
      const store = caseStore()
      if (!store) return null
      const characterId = entityCharacterOf(options)
      return characterId === null ? null : store.createEncounter({ ...input, characterId })
    },
    encounterList(caseId, options = {}) {
      const store = caseStore()
      if (!store) return []
      const characterId = entityCharacterOf(options)
      return characterId === null ? [] : store.encounters(caseId, { ...options, characterId })
    },
    caseAddNote(input = {}, options = {}) {
      const store = caseStore()
      if (!store) return null
      const characterId = entityCharacterOf(options)
      return characterId === null ? null : store.addNote({ ...input, characterId })
    },
    caseNotes(caseId, options = {}) {
      const store = caseStore()
      if (!store) return []
      const characterId = entityCharacterOf(options)
      return characterId === null ? [] : store.notes(caseId, { ...options, characterId })
    },
    caseTimeline(caseId, options = {}) {
      const store = caseStore()
      if (!store) return null
      const characterId = entityCharacterOf(options)
      return characterId === null ? null : store.timeline(caseId, { characterId })
    },
    /**
     * v3.0.0（Phase 3.1）：独立认知主体。
     * 认知档案/观察/观点全部按当前 Boundary 角色读写；拒绝时返回 null / []。
     */
    cognitiveProfile(options = {}) {
      const store = cognitionStore()
      if (!store) return null
      const characterId = entityCharacterOf(options)
      return characterId === null ? null : store.getProfile(characterId)
    },
    cognitiveProfileUpdate(summary, options = {}) {
      const store = cognitionStore()
      if (!store) return null
      const characterId = entityCharacterOf(options)
      return characterId === null
        ? null
        : store.updateProfile({
            characterId,
            summary,
            reason: options.reason,
            sourceEpisodeId: options.sourceEpisodeId,
            sourceTurnIds: options.sourceTurnIds,
          })
    },
    cognitiveProfileRebuild(options = {}) {
      const store = cognitionStore()
      if (!store) return null
      const characterId = entityCharacterOf(options)
      if (characterId === null) return null
      const observations = store.listObservations(characterId, { limit: 20 })
      const beliefs = store.listBeliefs(characterId, { limit: 20 })
      const summary = [
        ...observations.slice(0, 8).map((item) => `观察：${oneLine(item.content, 80)}`),
        ...beliefs.slice(0, 4).map((item) => `观点：${oneLine(item.proposition, 80)}`),
      ].join('；')
      if (summary.length === 0) return store.getProfile(characterId)
      return store.updateProfile({
        characterId,
        summary,
        reason: options.reason ?? 'rebuild',
        sourceEpisodeId: options.sourceEpisodeId,
        sourceTurnIds: options.sourceTurnIds,
      })
    },
    cognitiveProfileHistory(options = {}) {
      const store = cognitionStore()
      if (!store) return []
      const characterId = entityCharacterOf(options)
      return characterId === null ? [] : store.profileHistory(characterId, { limit: options.limit })
    },
    observationCreate(input = {}, options = {}) {
      const store = cognitionStore()
      if (!store) return null
      const characterId = entityCharacterOf(options)
      if (characterId === null) return null
      // v3.3.2（审查 L6）：引用必须属于当前角色，避免挂到不存在的实体/Episode。
      if (typeof input.entityId === 'string' && input.entityId.length > 0) {
        const entityStore = service.entities()
        if (!entityStore || entityStore.get(input.entityId, { characterId }) === null) return null
      }
      if (typeof input.episodeId === 'string' && input.episodeId.length > 0) {
        const episodeRegistry = episodeStore()
        if (!episodeRegistry || episodeRegistry.get(input.episodeId, { characterId }) === null) return null
      }
      return store.createObservation({ ...input, characterId })
    },
    observationList(options = {}) {
      const store = cognitionStore()
      if (!store) return []
      const characterId = entityCharacterOf(options)
      return characterId === null ? [] : store.listObservations(characterId, options)
    },
    observationBySource(sourceTurnId, options = {}) {
      const store = cognitionStore()
      if (!store) return null
      const characterId = entityCharacterOf(options)
      return characterId === null
        ? null
        : store.findObservationBySource(characterId, String(sourceTurnId ?? ''))
    },
    observationLink(observationId, input = {}, options = {}) {
      const store = cognitionStore()
      if (!store) return null
      const characterId = entityCharacterOf(options)
      return characterId === null
        ? null
        : store.linkObservation(String(observationId), {
            entityId: input.entityId,
            episodeId: input.episodeId,
            characterId,
          })
    },
    observationLinkEpisode(observationId, episodeId, options = {}) {
      const store = cognitionStore()
      if (!store) return null
      const characterId = entityCharacterOf(options)
      return characterId === null
        ? null
        : store.linkObservationToEpisode(observationId, episodeId, { characterId })
    },
    beliefCreate(input = {}, options = {}) {
      const store = cognitionStore()
      if (!store) return null
      const characterId = entityCharacterOf(options)
      if (characterId === null) return null
      // v3.3.2（审查 M5）：共享来源必须指向当前接收者自己的 active shared，
      // 且 grant 仍有效；不能伪造他人 shared id 或来源标签。
      const sharedId =
        typeof input.sharedKnowledgeId === 'string' && input.sharedKnowledgeId.length > 0
          ? input.sharedKnowledgeId
          : null
      // v3.3.4（复核 C6）：来源与 id 必须一致，不能 self_inference + 他人 shared。
      if (sharedId !== null && input.sourceType !== 'shared_knowledge') return null
      if (input.sourceType === 'shared_knowledge' && sharedId === null) return null
      if (input.sourceType === 'shared_knowledge' || sharedId !== null) {
        const sharing = sharingStore()
        if (sharing === null || sharedId === null) return null
        const shared = sharing.getSharedKnowledge(sharedId)
        if (shared === null || shared.recipientCharacterId !== characterId || shared.status !== 'active') {
          return null
        }
        const check = sharing.validateGrant({
          grantId: shared.grantId,
          recipientCharacterId: characterId,
          resourceType: shared.sourceResourceType,
          resourceId: shared.sourceResourceId ?? undefined,
        })
        if (!check.active) return null
      }
      return inTransaction(() => store.createBelief({ ...input, characterId }))
    },
    beliefList(options = {}) {
      const store = cognitionStore()
      if (!store) return []
      const characterId = entityCharacterOf(options)
      return characterId === null ? [] : store.listBeliefs(characterId, options)
    },
    beliefUpdate(beliefId, patch = {}, options = {}) {
      const store = cognitionStore()
      if (!store) return null
      const characterId = entityCharacterOf(options)
      return characterId === null
        ? null
        : inTransaction(() => store.updateBelief(beliefId, { ...patch, characterId }))
    },
    beliefChallenge(beliefId, options = {}) {
      const store = cognitionStore()
      if (!store) return null
      const characterId = entityCharacterOf(options)
      return characterId === null
        ? null
        : inTransaction(() => store.challengeBelief(beliefId, { ...options, characterId }))
    },
    beliefSupersede(oldId, newId, options = {}) {
      const store = cognitionStore()
      if (!store) return null
      const characterId = entityCharacterOf(options)
      return characterId === null
        ? null
        : inTransaction(() => store.supersedeBelief(oldId, newId, { ...options, characterId }))
    },
    beliefHistory(beliefId, options = {}) {
      const store = cognitionStore()
      if (!store) return []
      const characterId = entityCharacterOf(options)
      return characterId === null ? [] : store.beliefHistory(beliefId, { ...options, characterId })
    },
    cognitiveContext(options = {}) {
      const store = cognitionStore()
      if (!store) return null
      const characterId = entityCharacterOf(options)
      return characterId === null ? null : store.buildCognitiveContext({ ...options, characterId })
    },
    /**
     * v3.1.0（Phase 3.2）：人格与关系演化。
     * 人格变化采用 提议 → 批准 → 应用；关系变化写历史。全部经 Boundary。
     */
    personaBaseline(options = {}) {
      const store = evolutionStore()
      if (!store) return null
      const characterId = entityCharacterOf(options)
      return characterId === null ? null : store.getBaseline({ characterId, side: options.side })
    },
    personaBaselineMetaUpdate(input = {}, options = {}) {
      const store = evolutionStore()
      if (!store) return null
      const characterId = entityCharacterOf(options)
      return characterId === null ? null : store.setBaselineMeta({ ...input, characterId })
    },
    personaTraits(options = {}) {
      const store = evolutionStore()
      if (!store) return null
      const characterId = entityCharacterOf(options)
      return characterId === null ? null : store.getTraits({ characterId, side: options.side })
    },
    personaProposeChange(input = {}, options = {}) {
      const store = evolutionStore()
      if (!store) return null
      const characterId = entityCharacterOf(options)
      return characterId === null ? null : store.proposeChange({ ...input, characterId })
    },
    personaApproveChange(changeId, options = {}) {
      const store = evolutionStore()
      if (!store) return null
      const characterId = entityCharacterOf(options)
      return characterId === null ? null : store.approveChange(changeId, { characterId })
    },
    personaApplyChange(changeId, options = {}) {
      const store = evolutionStore()
      if (!store) return null
      const characterId = entityCharacterOf(options)
      return characterId === null ? null : store.applyChange(changeId, { characterId })
    },
    personaRejectChange(changeId, options = {}) {
      const store = evolutionStore()
      if (!store) return null
      const characterId = entityCharacterOf(options)
      return characterId === null ? null : store.rejectChange(changeId, { ...options, characterId })
    },
    personaChanges(options = {}) {
      const store = evolutionStore()
      if (!store) return []
      const characterId = entityCharacterOf(options)
      return characterId === null ? [] : store.listChanges({ ...options, characterId })
    },
    relationshipUpsert(input = {}, options = {}) {
      const store = evolutionStore()
      if (!store) return null
      const characterId = entityCharacterOf(options)
      return characterId === null
        ? null
        : inTransaction(() => store.upsertRelationship({ ...input, characterId }))
    },
    relationshipGet(options = {}) {
      const store = evolutionStore()
      if (!store) return null
      const characterId = entityCharacterOf(options)
      return characterId === null
        ? null
        : store.getRelationship({
            characterId,
            targetType: options.targetType,
            targetId: options.targetId,
            relationshipType: options.relationshipType,
          })
    },
    relationshipList(options = {}) {
      const store = evolutionStore()
      if (!store) return []
      const characterId = entityCharacterOf(options)
      return characterId === null ? [] : store.listRelationships({ ...options, characterId })
    },
    relationshipHistory(relationshipId, options = {}) {
      const store = evolutionStore()
      if (!store) return []
      const characterId = entityCharacterOf(options)
      return characterId === null ? [] : store.relationshipHistory(relationshipId, { ...options, characterId })
    },
    /**
     * v3.2.0（Phase 3.3）：跨角色授权与 Shared Knowledge。
     * owner 固定为当前 Boundary 角色；接收者由显式参数指定。
     */
    accessGrantCreate(input = {}, options = {}) {
      const store = sharingStore()
      if (!store) return null
      const owner = entityCharacterOf(options)
      if (owner === null) return null
      const resourceType = String(input.resourceType ?? '').trim()
      const resourceId =
        typeof input.resourceId === 'string' && input.resourceId.trim().length > 0 ? input.resourceId.trim() : null
      if (resourceType !== 'curated') {
        if (resourceId === null) return null
        // v3.8.2（U2）：持续事项也可以作为授权资源；`continuity_records` 的主键是 record_id。
        const lookup = {
          memory_fact: ['memory_facts', 'id'],
          episode: ['episodes', 'id'],
          observation: ['observations', 'id'],
          entity: ['entities', 'id'],
          continuity_record: ['continuity_records', 'record_id'],
        }[resourceType]
        if (lookup === undefined) return null
        const [table, keyColumn] = lookup
        if (!tableExists(handle.db, table)) return null
        const row = handle.db
          .prepare(`SELECT ${keyColumn} AS id FROM ${table} WHERE ${keyColumn} = ? AND character_id = ?`)
          .get(resourceId, owner)
        if (row === undefined) return null
      }
      return store.createGrant({ ...input, ownerCharacterId: owner, grantedBy: owner, resourceId })
    },
    accessGrantList(options = {}) {
      const store = sharingStore()
      if (!store) return []
      const characterId = entityCharacterOf(options)
      if (characterId === null) return []
      // v3.3.9（复核 C13）：接收者列表不暴露 owner 的 metadata。
      return store.listForCharacter(characterId, { limit: options.limit }).map((grant) =>
        grant.ownerCharacterId === characterId ? grant : { ...grant, metadata: {} },
      )
    },
    accessGrantActivate(grantId, options = {}) {
      const store = sharingStore()
      if (!store) return null
      const characterId = entityCharacterOf(options)
      if (characterId === null) return null
      return store.approveGrant(grantId, {
        ticket: options.ticket ?? options.approvalTicket,
        reason: options.reason,
      })
    },
    accessGrantApprove(grantId, options = {}) {
      const store = sharingStore()
      if (!store) return null
      const characterId = entityCharacterOf(options)
      if (characterId === null) return null
      return store.approveGrant(grantId, {
        ticket: options.ticket ?? options.approvalTicket,
        reason: options.reason,
      })
    },
    accessGrantRequest(input = {}, options = {}) {
      return service.accessGrantCreate(input, options)
    },
    accessGrantValidate(grantId, options = {}) {
      const store = sharingStore()
      if (!store) return null
      const characterId = entityCharacterOf(options)
      if (characterId === null) return null
      return store.validateGrant({
        grantId,
        recipientCharacterId: characterId,
        resourceType: options.resourceType,
        resourceId: options.resourceId,
      })
    },
    accessGrantRevoke(grantId, options = {}) {
      const store = sharingStore()
      if (!store) return null
      const characterId = entityCharacterOf(options)
      if (characterId === null) return null
      const revoked = store.revokeGrant(grantId, { actorCharacterId: characterId, reason: options.reason })
      if (revoked !== null) {
        for (const shared of store.sharedByGrant(revoked.id)) {
          if (shared.status === 'revoked') reevaluateSharedBeliefs(shared, 'grant-revoked')
        }
      }
      return revoked
    },
    sharedKnowledgeDeliver(grantId, options = {}) {
      const store = sharingStore()
      if (!store) return null
      const recipient = entityCharacterOf(options)
      if (recipient === null) return null
      const grant = store.getGrant(grantId)
      if (grant === null) return null
      const check = store.validateGrant({
        grantId,
        recipientCharacterId: recipient,
        resourceType: grant.resourceType,
        resourceId: grant.resourceId ?? undefined,
      })
      if (!check.active) return null
      const content = shareableContent(grant)
      if (content === null) return null
      return store.createSharedKnowledge({
        grantId,
        recipientCharacterId: recipient,
        content: content.text,
        confidence: content.confidence,
        provenance: {
          scope: grant.scope,
          originalType: content.originalType ?? grant.resourceType,
          sourceResourceId: grant.resourceId ?? null,
          occurredAt: content.occurredAt ?? null,
          confidence: content.confidence ?? 0.5,
        },
      })
    },
    sharedKnowledgeList(options = {}) {
      const store = sharingStore()
      if (!store) return []
      const recipient = entityCharacterOf(options)
      return recipient === null
        ? []
        : store.listSharedKnowledge(recipient, { status: options.status, limit: options.limit })
    },
    sharedKnowledgeGet(sharedKnowledgeId, options = {}) {
      const store = sharingStore()
      if (!store) return null
      const recipient = entityCharacterOf(options)
      if (recipient === null) return null
      const shared = store.getSharedKnowledge(sharedKnowledgeId)
      if (shared === null || shared.recipientCharacterId !== recipient) return null
      // v3.3.1（H2）：撤销/过期后不得再返回内容；审计请用 sharedKnowledgeList。
      if (shared.status !== 'active') return null
      const check = store.validateGrant({
        grantId: shared.grantId,
        recipientCharacterId: recipient,
        resourceType: shared.sourceResourceType,
        resourceId: shared.sourceResourceId ?? undefined,
      })
      return check.active ? shared : null
    },
    sharedKnowledgeRevoke(sharedKnowledgeId, options = {}) {
      const store = sharingStore()
      if (!store) return null
      const recipient = entityCharacterOf(options)
      if (recipient === null) return null
      const revoked = store.revokeSharedKnowledge(sharedKnowledgeId, {
        actorCharacterId: recipient,
        reason: options.reason,
      })
      if (revoked !== null) {
        reevaluateSharedBeliefs(revoked, 'shared-revoked')
      }
      return revoked
    },
    /**
     * v3.3.0（Phase 3.4）：Knowledge Exchange。
     * 接收角色评估共享知识，并可基于它形成自己的 belief（来源标记 shared_knowledge）。
     * 共享内容不能写成接收角色的 observation/experience。
     */
    sharedKnowledgeAssess(sharedKnowledgeId, input = {}, options = {}) {
      const store = sharingStore()
      if (!store) return null
      const recipient = entityCharacterOf(options)
      if (recipient === null) return null
      const shared = store.getSharedKnowledge(sharedKnowledgeId)
      if (shared === null || shared.recipientCharacterId !== recipient || shared.status !== 'active') return null
      const check = store.validateGrant({
        grantId: shared.grantId,
        recipientCharacterId: recipient,
        resourceType: shared.sourceResourceType,
        resourceId: shared.sourceResourceId ?? undefined,
      })
      if (!check.active) return null
      return store.assessSharedKnowledge({
        sharedKnowledgeId,
        recipientCharacterId: recipient,
        assessment: input.assessment,
        confidence: input.confidence,
        note: input.note,
      })
    },
    knowledgeExchangeToBelief(sharedKnowledgeId, input = {}, options = {}) {
      const store = sharingStore()
      const cognition = cognitionStore()
      if (!store || !cognition) return null
      const recipient = entityCharacterOf(options)
      if (recipient === null) return null
      const shared = store.getSharedKnowledge(sharedKnowledgeId)
      if (shared === null || shared.recipientCharacterId !== recipient || shared.status !== 'active') return null
      const check = store.validateGrant({
        grantId: shared.grantId,
        recipientCharacterId: recipient,
        resourceType: shared.sourceResourceType,
        resourceId: shared.sourceResourceId ?? undefined,
      })
      if (!check.active) return null
      return inTransaction(() =>
        cognition.createBelief({
          characterId: recipient,
          subjectType: input.subjectType ?? 'shared_knowledge',
          subjectId: input.subjectId ?? shared.id,
          proposition:
            input.proposition ??
            `来自 ${shared.sourceCharacterId} 的共享知识：${shared.content}`,
          confidence: input.confidence ?? shared.confidence,
          evidenceRefs: [shared.id],
          sourceType: 'shared_knowledge',
          sharedKnowledgeId: shared.id,
        }),
      )
    },
    sharedKnowledgeReevaluate(sharedKnowledgeId, options = {}) {
      const store = sharingStore()
      if (!store) return null
      const recipient = entityCharacterOf(options)
      if (recipient === null) return null
      const shared = store.getSharedKnowledge(sharedKnowledgeId)
      if (shared === null || shared.recipientCharacterId !== recipient) return null
      const beliefs = reevaluateSharedBeliefs(shared, options.reason ?? 'manual-reevaluation')
      return { shared, beliefs }
    },
    /**
     * Phase 4.1：持续事项（Continuity Record）。只引用 Entity/Episode，不复制。
     */
    continuityCreate(input = {}, options = {}) {
      const store = continuityStore()
      if (!store) return null
      const characterId = entityCharacterOf(options)
      if (characterId === null) return null
      return store.createRecord({ ...input, characterId })
    },
    continuityGet(recordId, options = {}) {
      const store = continuityStore()
      if (!store) return null
      const characterId = entityCharacterOf(options)
      return characterId === null ? null : store.getRecord(String(recordId), { characterId })
    },
    continuityList(options = {}) {
      const store = continuityStore()
      if (!store) return []
      const characterId = entityCharacterOf(options)
      return characterId === null
        ? []
        : store.listRecords({
            characterId,
            status: options.status,
            domainKey: options.domainKey,
            recordType: options.recordType,
            limit: options.limit,
          })
    },
    continuityUpdateStatus(recordId, status, options = {}) {
      const store = continuityStore()
      if (!store) return null
      const characterId = entityCharacterOf(options)
      return characterId === null
        ? null
        : store.updateStatus(String(recordId), status, {
            characterId,
            reason: options.reason,
            actor: options.actor,
            sourceTurnId: options.sourceTurnId,
          })
    },
    continuityLinkEntity(recordId, entityId, options = {}) {
      const store = continuityStore()
      if (!store) return null
      const characterId = entityCharacterOf(options)
      return characterId === null
        ? null
        : store.linkEntity(String(recordId), String(entityId), {
            role: options.role,
            confidence: options.confidence,
            source: options.source,
            characterId,
          })
    },
    continuityLinkEpisode(recordId, episodeId, options = {}) {
      const store = continuityStore()
      if (!store) return null
      const characterId = entityCharacterOf(options)
      return characterId === null
        ? null
        : store.linkEpisode(String(recordId), String(episodeId), {
            linkType: options.linkType,
            characterId,
          })
    },
    continuityTimeline(recordId, options = {}) {
      const store = continuityStore()
      if (!store) return []
      const characterId = entityCharacterOf(options)
      return characterId === null ? [] : store.listTimeline(String(recordId), { characterId, limit: options.limit })
    },
    continuitySummary(recordId, summary, options = {}) {
      const store = continuityStore()
      if (!store) return null
      const characterId = entityCharacterOf(options)
      return characterId === null
        ? null
        : store.updateSummary(String(recordId), summary, {
            characterId,
            expectedVersion: options.expectedVersion,
            reason: options.reason,
            actor: options.actor,
            sourceTurnId: options.sourceTurnId,
          })
    },
    continuityKnowledgeAdd(input = {}, options = {}) {
      const store = continuityStore()
      if (!store) return null
      const characterId = entityCharacterOf(options)
      return characterId === null ? null : store.addKnowledge({ ...input, characterId })
    },
    continuityKnowledgeList(recordId, options = {}) {
      const store = continuityStore()
      if (!store) return []
      const characterId = entityCharacterOf(options)
      return characterId === null
        ? []
        : store.listKnowledge(String(recordId), {
            characterId,
            knowledgeType: options.knowledgeType,
            status: options.status,
            limit: options.limit,
          })
    },
    continuityDecisionCreate(input = {}, options = {}) {
      const store = continuityStore()
      if (!store) return null
      const characterId = entityCharacterOf(options)
      return characterId === null ? null : store.createDecision({ ...input, characterId })
    },
    continuityDecisionList(recordId, options = {}) {
      const store = continuityStore()
      if (!store) return []
      const characterId = entityCharacterOf(options)
      return characterId === null
        ? []
        : store.listDecisions(String(recordId), { characterId, status: options.status, limit: options.limit })
    },
    continuityDecisionStatus(decisionId, status, options = {}) {
      const store = continuityStore()
      if (!store) return null
      const characterId = entityCharacterOf(options)
      return characterId === null
        ? null
        : store.updateDecisionStatus(String(decisionId), status, {
            characterId,
            reason: options.reason,
            actor: options.actor,
            sourceTurnId: options.sourceTurnId,
          })
    },
    continuityActionCreate(input = {}, options = {}) {
      const store = continuityStore()
      if (!store) return null
      const characterId = entityCharacterOf(options)
      return characterId === null ? null : store.createAction({ ...input, characterId })
    },
    continuityActionList(recordId, options = {}) {
      const store = continuityStore()
      if (!store) return []
      const characterId = entityCharacterOf(options)
      return characterId === null
        ? []
        : store.listActions(String(recordId), { characterId, status: options.status, limit: options.limit })
    },
    continuityActionStatus(actionId, status, options = {}) {
      const store = continuityStore()
      if (!store) return null
      const characterId = entityCharacterOf(options)
      return characterId === null
        ? null
        : store.updateActionStatus(String(actionId), status, {
            characterId,
            reason: options.reason,
            actor: options.actor,
            sourceTurnId: options.sourceTurnId,
          })
    },
    continuityArtifactAdd(input = {}, options = {}) {
      const store = continuityStore()
      if (!store) return null
      const characterId = entityCharacterOf(options)
      return characterId === null ? null : store.addArtifact({ ...input, characterId })
    },
    continuityArtifactList(recordId, options = {}) {
      const store = continuityStore()
      if (!store) return []
      const characterId = entityCharacterOf(options)
      return characterId === null
        ? []
        : store.listArtifacts(String(recordId), {
            characterId,
            artifactType: options.artifactType,
            limit: options.limit,
          })
    },
    continuityExtensionUpsert(recordId, input = {}, options = {}) {
      const store = continuityStore()
      if (!store) return null
      const characterId = entityCharacterOf(options)
      return characterId === null
        ? null
        : store.upsertExtension(String(recordId), input, { characterId })
    },
    continuityExtensionGet(recordId, options = {}) {
      const store = continuityStore()
      if (!store) return null
      const characterId = entityCharacterOf(options)
      return characterId === null ? null : store.getExtension(String(recordId), { characterId })
    },
    /**
     * v3.8.1（U3）：领域扩展 schema 迁移器（旧版本存量数据升级到目标版本）。
     * 角色边界与其它 continuity 方法一致；缺角色时 fail-closed。
     */
    continuityExtensionMigrate(input = {}, options = {}) {
      const store = continuityStore()
      if (!store) {
        return { ok: false, scanned: 0, migrated: 0, skipped: 0, reason: 'storage-unavailable', errors: [] }
      }
      const characterId = entityCharacterOf(options)
      if (characterId === null) {
        return { ok: false, scanned: 0, migrated: 0, skipped: 0, reason: 'missing-character', errors: [] }
      }
      return store.migrateExtensions({
        characterId,
        domainKey: input.domainKey,
        toVersion: input.toVersion,
        migrate: input.migrate,
        actor: input.actor,
        sourceTurnId: input.sourceTurnId,
      })
    },
    continuityExtensionList(options = {}) {
      const store = continuityStore()
      if (!store) return []
      const characterId = entityCharacterOf(options)
      return characterId === null
        ? []
        : store.listExtensions({
            characterId,
            recordId: options.recordId,
            domainKey: options.domainKey,
            status: options.status,
            unknown: options.unknown,
            limit: options.limit,
          })
    },
    /**
     * Phase 4.4（§5/§7）：事项识别。
     *
     * 角色只能来自可信 boundary / 会话绑定（与其它 continuity 方法同一套解析）；
     * 缺角色或 store 不可用时一律 `unresolved`（fail-closed），不回退单角色猜测。
     * 返回 `{ status, matches, reason }`，状态集合见 `RESOLVER_STATUSES`。
     */
    continuityResolve(input = {}, options = {}) {
      const store = continuityStore()
      if (!store) return { status: 'unresolved', matches: [], reason: 'resolver-unavailable' }
      const characterId = entityCharacterOf(options)
      if (characterId === null) return { status: 'unresolved', matches: [], reason: 'missing-character' }
      try {
        const resolver = createContinuityResolver({
          continuity: store,
          thresholds: options.thresholds,
          includeInactive: options.includeInactive === true,
        })
        return resolver.resolve({
          characterId,
          text: input?.text,
          entityIds: input?.entityIds,
          episodeIds: input?.episodeIds,
          explicitRecordId: input?.explicitRecordId,
          limit: input?.limit,
        })
      } catch (error) {
        log('continuity-resolve-failed', { message: error?.message ?? String(error) })
        return { status: 'unresolved', matches: [], reason: 'resolve-failed' }
      }
    },
    /**
     * Phase 3：公共知识（系统规则；不隶属角色，不复制观察/观点）。
     */
    publicKnowledgePut(input = {}, options = {}) {
      const store = publicKnowledgeStore()
      if (store === null) return null
      // v3.8.1（R-P1）：公共知识对所有角色可见，写入必须有宿主签发的审批票据；
      // 模型只能提出请求（无票据时 fail-closed 拒绝，不再静默注入全局知识）。
      const approved = verifyPublicKnowledgeTicket(options?.approval, {
        domainKey: input?.domainKey,
        title: input?.title,
        content: input?.content,
      })
      if (!approved) {
        log('public-knowledge-write-rejected', {
          domainKey: input?.domainKey ?? null,
          reason: 'missing-or-invalid-approval',
        })
        return null
      }
      return store.upsert(input)
    },
    publicKnowledgeGet(id, options = {}) {
      const store = publicKnowledgeStore()
      return store === null ? null : store.get(String(id), { domainKey: options.domainKey })
    },
    publicKnowledgeList(options = {}) {
      const store = publicKnowledgeStore()
      return store === null ? [] : store.list({ domainKey: options.domainKey, query: options.query, limit: options.limit })
    },
    publicKnowledgeDeactivate(id, options = {}) {
      const store = publicKnowledgeStore()
      return store === null
        ? null
        : store.deactivate(String(id), { domainKey: options.domainKey, reason: options.reason })
    },
    publicKnowledgeDomains() {
      const store = publicKnowledgeStore()
      return store === null ? [] : store.listDomains()
    },
    /**
     * Phase 4.3：领域注册与扩展数据校验（纯内存，不落库）。
     */
    domainRegistryList() {
      return domainRegistryStore().list()
    },
    domainRegistryGet(domainKey) {
      return domainRegistryStore().get(domainKey)
    },
    domainRegistryValidate(domainKey, schemaVersion, data) {
      return domainRegistryStore().validateExtension(domainKey, schemaVersion, data)
    },
    /**
     * v3.8.1（P4V-11）：自定义领域注册入口。
     * 使用方无需直接构造 store；注册后的领域参与 createRecord 标签、扩展校验与生命周期。
     */
    domainRegistryRegister(definition, options = {}) {
      return domainRegistryStore().register(definition, { replace: options?.replace === true })
    },
    domainRegistrySupportsRecordType(domainKey, recordType) {
      return domainRegistryStore().supportsRecordType(domainKey, recordType)
    },
    domainRegistryValidateStatus(domainKey, status) {
      return domainRegistryStore().validateStatus(domainKey, status)
    },
    domainRegistryGetLifecycle(domainKey) {
      return domainRegistryStore().getLifecycle(domainKey)
    },
    domainRegistryRegisterMedical() {
      if (config?.domains?.medical !== true) return null
      return domainRegistryStore().registerMedical()
    },
    /**
     * v3.4.0（规范第三节 3.6 / 第七节）：Experience Integrator。
     * 由 consolidator 在轮次整理后调用；幂等（sourceTurnId），不把推断写成用户事实。
     */
    cognitiveIngest(input = {}, options = {}) {
      const characterId = entityCharacterOf(options)
      if (characterId === null) return { observations: 0, beliefs: 0, relationships: 0 }
      const cognition = cognitionStore()
      if (cognition === null) return { observations: 0, beliefs: 0, relationships: 0 }
      const evolution = evolutionStore()
      const turns = Array.isArray(input.turns) ? input.turns : []
      // v3.8.3（S1 残余）：consolidator 的 summary episode 与结构化 episodes 是两套 id。
      // 本批有轮次但没有结构化 episode 时，按首轮来源幂等创建一个，观察才能真实挂接。
      let batchEpisodeId = structuredEpisodeId(input.episodeId, characterId)
      if (!batchEpisodeId && turns.length > 0) {
        const first = turns[0]
        const last = turns[turns.length - 1]
        const sourceTurnId =
          typeof first?.id === 'string' && first.id.length > 0
            ? first.id
            : typeof first?.seq === 'number' && Number.isFinite(first.seq) && (options.sessionId ?? '').length > 0
              ? `turn-${options.sessionId}-${first.seq}`
              : fingerprintOf(`${options.sessionId ?? ''}|${first?.at ?? ''}|${first?.user ?? ''}`)
        const registry = episodeStore()
        const episode = registry?.create?.({
          characterId,
          type: 'conversation',
          title: oneLine(first?.user ?? '', 60) || '对话事件',
          summary: oneLine(first?.user ?? '', 200),
          sourceSessionId: typeof options.sessionId === 'string' ? options.sessionId : undefined,
          sourceTurnId,
          startedAt: typeof first?.at === 'string' ? first.at : undefined,
          endedAt: typeof last?.at === 'string' ? last.at : undefined,
        })
        batchEpisodeId = episode?.id ?? null
      }
      let observations = 0
      let beliefs = 0
      let relationships = 0
      for (const turn of turns) {
        if (!turn || turn.origin === 'system') continue
        const text = String(turn.user ?? '').trim()
        if (text.length === 0) continue
        const sourceTurnId =
          typeof turn.id === 'string' && turn.id.length > 0
            ? turn.id
            : fingerprintOf(`${turn.sessionId ?? options.sessionId ?? ''}|${turn.at ?? ''}|${text}`)
        const beforeObservations = cognition.listObservations(characterId, { limit: 200 })
        const observationExists = beforeObservations.some(
          (item) => item.sourceTurnId === sourceTurnId && item.content === oneLine(text, 400),
        )
        const observation = cognition.createObservation({
          characterId,
          content: text,
          type: 'fact',
          sourceType: 'user_said',
          sourceTurnId,
          // v3.8.1（R-E1）：第 5 步「关联 Entity/Episode」在生产链路真正接线。
          // Episode 由 consolidator 传入（同一整理批次）；实体只取唯一强命中。
          entityId: firstEntityIdForText(text, characterId) ?? undefined,
          // v3.8.2（S1）：只接受结构化 Episode id，`memory_episodes` 的 id 直接忽略。
          episodeId: batchEpisodeId ?? undefined,
          observedAt: typeof turn.at === 'string' ? turn.at : undefined,
          confidence: 0.6,
        })
        if (observation !== null && !observationExists) observations += 1
        if (observation !== null) {
          for (const proposition of beliefCandidatesOf(text)) {
            const before = cognition.listBeliefs(characterId, { limit: 200 })
            const belief = cognition.createBelief({
              characterId,
              subjectType: 'user',
              subjectId: 'user',
              proposition,
              confidence: 0.45,
              evidenceRefs: [observation.id],
              sourceType: 'self_inference',
              sourceTurnId,
            })
            if (belief !== null && !before.some((item) => item.id === belief.id)) beliefs += 1
          }
          if (evolution !== null && !observationExists) {
            const current = evolution.getRelationship({
              characterId,
              targetType: 'user',
              targetId: 'user',
              relationshipType: 'familiarity',
            })
            const familiarity = Math.min(1, Number(current?.state?.familiarity ?? 0.2) + 0.01)
            const updated = evolution.upsertRelationship({
              characterId,
              targetType: 'user',
              targetId: 'user',
              relationshipType: 'familiarity',
              state: { familiarity },
              confidence: 0.5,
              reason: 'observation',
              evidenceRefs: [observation.id],
              sourceTurnId,
            })
            if (updated !== null) relationships += 1
          }
        }
      }
      if (observations > 0 || beliefs > 0) {
        const profile = cognition.getProfile(characterId)
        const latest = cognition.listObservations(characterId, { limit: 3 })
        const summary = latest
          .map((item) => oneLine(item.content, 60))
          .filter((item) => item.length > 0)
          .join('；')
        if (summary.length > 0) {
          cognition.updateProfile({
            characterId,
            summary,
            reason: 'experience-integration',
            sourceEpisodeId: batchEpisodeId,
            sourceTurnIds: turns.map((turn) => turn?.id).filter((id) => typeof id === 'string' && id.length > 0),
          })
        }
      }
      return { observations, beliefs, relationships }
    },
    /**
     * v3.3.0（Phase 3.4）：Context Composer。
     * 返回带来源标签的结构化认知上下文；共享知识再次校验 grant，不拼接自然语言。
     */
    composeCognitiveContext(options = {}) {
      const characterId = entityCharacterOf(options)
      if (characterId === null) return null
      const cognition = cognitionStore()
      if (cognition === null) return null
      const evolution = evolutionStore()
      const sharing = sharingStore()
      const limit = Math.max(1, Number(options.limit) || 8)
      const profile = cognition.getProfile(characterId)
      const persona = evolution
        ? {
            traits: evolution.getTraits({ characterId, side: 'self' }),
            baseline: evolution.getBaseline({ characterId }),
          }
        : null
      const moodRow = handle.db
        .prepare("SELECT valence, energy, affection, status FROM mood_state WHERE character_id = ? AND side = 'self'")
        .get(characterId)
      const mood = moodRow
        ? { valence: Number(moodRow.valence), energy: Number(moodRow.energy), affection: Number(moodRow.affection), status: moodRow.status }
        : null
      const relationships = evolution ? evolution.listRelationships({ characterId, limit }) : []
      let entity = null
      if (typeof options.entityId === 'string' && options.entityId.length > 0) {
        // v3.5.1（R01）：包含角色对该实体的私有认知（knowledge），而不只是实体行。
        entity = service.entities()?.profile(options.entityId, { characterId, domains: config?.domains }) ?? null
      }
      let episode = null
      if (typeof options.episodeId === 'string' && options.episodeId.length > 0) {
        episode = episodeStore()?.get(options.episodeId, { characterId }) ?? null
      }
      // Phase 4.4（§7）：只有显式 recordId 才加载该事项；没给就不加载，也不猜最近事项。
      const continuityRecordId = typeof options.recordId === 'string' ? options.recordId.trim() : ''
      const continuity = continuityRecordId.length > 0 ? composeContinuity(characterId, continuityRecordId) : null
      const observations = cognition.listObservations(characterId, {
        entityId: options.entityId,
        episodeId: options.episodeId,
        limit,
      })
      const beliefs = cognition.listBeliefs(characterId, {
        subjectType: typeof options.entityId === 'string' ? 'entity' : undefined,
        subjectId: options.entityId,
        limit,
      })
      const sharedKnowledge = []
      if (sharing !== null) {
        for (const shared of sharing.listSharedKnowledge(characterId, { status: 'active', limit })) {
          if (shared.status !== 'active') continue
          const check = sharing.validateGrant({
            grantId: shared.grantId,
            recipientCharacterId: characterId,
            resourceType: shared.sourceResourceType,
            resourceId: shared.sourceResourceId ?? undefined,
          })
          if (!check.active) continue
          sharedKnowledge.push({
            ...shared,
            assessment: sharing.getAssessment(shared.id, { recipientCharacterId: characterId }),
            sourceTag: 'SHARED_KNOWLEDGE',
          })
        }
      }
      const publicKnowledge = []
      const publicStore = publicKnowledgeStore()
      const publicDomain =
        typeof options.publicDomainKey === 'string' && options.publicDomainKey.length > 0
          ? options.publicDomainKey
          : 'general'
      if (publicStore !== null) {
        for (const item of publicStore.list({ domainKey: publicDomain, limit })) {
          publicKnowledge.push({ ...item, sourceTag: 'PUBLIC_KNOWLEDGE' })
        }
      }
      return {
        characterId,
        // v3.4.0（规范第九节）：统一为规范定义的来源标签。
        profile: profile === null ? null : { ...profile, sourceTag: 'SELF_MEMORY' },
        persona: persona === null ? null : { ...persona, sourceTag: 'SELF_MEMORY' },
        mood: mood === null ? null : { ...mood, sourceTag: 'SELF_MEMORY' },
        relationships: relationships.map((item) => ({ ...item, sourceTag: 'SELF_MEMORY' })),
        entity: entity === null ? null : { ...entity, sourceTag: 'SELF_MEMORY' },
        episode: episode === null ? null : { ...episode, sourceTag: 'SELF_EXPERIENCE' },
        continuity,
        observations: observations.map((item) => ({ ...item, sourceTag: 'SELF_OBSERVATION' })),
        beliefs: beliefs.map((item) => ({
          ...item,
          sourceTag:
            item.sourceType === 'shared_knowledge'
              ? 'SHARED_KNOWLEDGE'
              : item.sourceType === 'self_inference'
                ? 'MODEL_INFERENCE'
                : 'SELF_BELIEF',
        })),
        sharedKnowledge,
        publicKnowledge,
      }
    },
    /**
     * v2.3.0 表意识槽位 + 激活扩散：本轮在说谁。
     *
     * 点名优先；没点名就用本会话焦点（「他今天怎么样」能接上）；顺带给出相关对象。
     * v2.3.5：整个解析都在当前会话绑定的角色内做（跨角色不可见）。
     */
    entityResolveForTurn({ sessionId, text, limit = 2, factLimit = 6, turnLimit = 3, ttlMs, spread = true } = {}) {
      const store = service.entities()
      if (!store) return { profiles: [], viaFocus: false, related: [] }
      try {
        const characterId = entityCharacterOf({ sessionId })
        if (characterId === null) return { profiles: [], viaFocus: false, related: [] }
        return store.resolveForTurn({
          sessionId,
          text,
          limit,
          factLimit,
          turnLimit,
          ttlMs,
          spread,
          characterId,
        })
      } catch (error) {
        log('entity-resolve-failed', { message: error?.message ?? String(error) })
        return { profiles: [], viaFocus: false, related: [] }
      }
    },
    /** 直接给 context 层用的档案列表（已带最近轮次与要点）。 */
    entityProfilesForPrompt(text, { limit = 2, factLimit = 6, turnLimit = 3, sessionId, characterId } = {}) {
      const store = service.entities()
      if (!store) return []
      const scoped = entityCharacterOf({ sessionId, characterId })
      if (scoped === null) return []
      return store
        .resolveMentions(text, limit, { characterId: scoped })
        .map((entity) => store.profile(entity.id, { factLimit, turnLimit, characterId: scoped }))
        .filter(Boolean)
    },
    /**
     * v2.3.0 睡眠期结构化巩固：把模型抽出的字段（主诉 / 辨证 / 处方 / 复诊…）
     * 写进对象档案。只接受已知对象，同文本去重。
     */
    entityApplyExtraction(name, items, options = {}) {
      const store = service.entities()
      const characterId = entityCharacterOf(options)
      return store && characterId !== null
        ? store.applyExtraction(name, items, {
            characterId,
            sessionId: typeof options.sessionId === 'string' && options.sessionId.length > 0 ? options.sessionId : null,
            turnId: typeof options.turnId === 'string' && options.turnId.length > 0 ? options.turnId : null,
          })
        : 0
    },
    getLastSeq,
    setLastSeq,
    getPending,
    setPending,
    clearPending,
    counts,
    /**
     * v2.3.8：通用 meta 读写（给 access shadow 统计等层内小状态用；schema 不变）。
     * 读：不存在/不可用时返回 undefined；写：失败返回 false（调用方按尽力而为处理）。
     */
    metaGet(key) {
      if (handle === undefined) return undefined
      try {
        const value = getMetaValue(handle, String(key ?? ''))
        return typeof value === 'string' ? value : undefined
      } catch {
        return undefined
      }
    },
    metaSet(key, value) {
      if (handle === undefined) return false
      try {
        setMeta(handle, String(key ?? ''), String(value ?? ''))
        return true
      } catch {
        return false
      }
    },
    /** 底层句柄（工具/测试只读）。 */
    handle() {
      return handle
    },
  }
  return service
}
