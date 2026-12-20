/**
 * 深月桌面脑：工作记忆层（dsh-context）—— 决定这一轮上下文里有什么。
 *
 * 把记忆 / 情绪 / 人格三层的**双向**内容整理成一段可注入 DSH system prompt 的
 * 自然语言上下文，并注册 `/brain` 观测命令：
 *
 *   【关于你（用户）】 画像要点 / 最近状态 / 沟通偏好 / 相关记忆
 *   【关于我（这个助手）】 表达倾向 / 当前状态 / 我记得的承诺
 *
 * 注入方式：`ctx.systemPrompt.section({ name, order, text })`，文本由 provider 在
 * 每次组装 prompt 时现算；**任何异常都返回空字符串**，绝不让 DSH 的 prompt 组装
 * 失败。`enabled: false` 时不注册。三层都是可选依赖（`ctx.get()` 动态取），
 * 单独停某一层时只少对应内容，不影响注入本身。
 *
 * 命令：`/brain`、`/brain memory`、`/brain mood`、`/brain persona`、
 * `/brain reset`（需要 `confirm` 参数）。命令输出中文、短。
 */

import { extractMessageText, looksSynthetic } from './collect.js'
import { RELATION_PATTERN } from './consolidator.js'
import {
  DEFAULT_QUOTA,
  FACT_KIND_PRIORITY,
  TAU_DAYS,
  exposurePenalty,
  normalizeRec,
  quotaPick,
  scoreAccess,
  shadowCompare,
  toAccess,
} from './access.js'
import {
  ACCESS_SHADOW_STATS_KEY,
  ACCESS_AUTO_CRITERIA,
  resolveAccessMode,
  recordShadowError,
  recordShadowObservation,
  shadowReady,
  shadowStatsReport,
  normalizeShadowStats,
} from './access-auto.js'
import {
  attributeUse,
  detectForgetSignal,
  forgetTopicTerms,
  judgeAttribution,
  splitTerms,
} from './learning.js'
import { buildRoleText, roleSummary, ROLE_SECTION_NAME } from './role.js'
import { renderCharacterSection, runCharacterStep } from './character.js'
import { renderEntitySection } from './entities.js'
import { detectFactFeedback, USER_PROFILE_LABELS } from './memory.js'
import { feltForTurn, feltSnapshot, renderFeltLine, normalizeFeltThresholds } from './felt.js'
import { classifyMessage } from './roles.js'
import { oneLine } from './store.js'
import { boundaryResult, isDenied } from './boundary.js'

/** 注入段的默认名字与排序位置（可用 config.sectionOrder 覆盖）。 */
export const SECTION_NAME = 'dsh-brain:context'

/** v2.2.0：角色段（"我是谁"，模型从对话里写出来的自我定义）。 */
export const CHARACTER_SECTION_NAME = 'dsh-brain:self'

/** 工作记忆段的标题（召回内容统一挂在这里）。 */
export const WORK_MEMORY_HEADER = '【工作记忆 · 相关回忆】（只在你自然用得上的时候提，不要复述）'

/** 注入文本的收尾提示（现有行为保持不变）。 */
const PROMPT_HINT = '（以上只是背景，不必主动复述，也不要报出具体数值。）'

/** v2.3.4（心智回路 P0a）：低置信/推测事实的元认知短约束（放在收尾提示之前）。 */
const UNCERTAIN_HINT = '（不确定的记忆要明说没把握/是猜的。）'

/** v2.3.4：置信度低于该值时，注入的事实加「（没把握）」。 */
const LOW_CONF_THRESHOLD = 0.4

/**
 * v2.3.4（P0a）：事实的置信/来源措辞（只加前缀，不改行格式与预算）。
 *
 * - `conf < 0.4` →「（没把握）」；
 * - `sourceKind === 'inferred'` →「（推测）」；
 * - 两者都命中只加一个：「（没把握，推测）」；
 * - 高置信的 `user_said` / `consolidated` 事实不加前缀。
 *
 * @param {{conf?: number, sourceKind?: string}} fact
 * @returns {string} 空串表示不加。
 */
export function factWording(fact) {
  const conf = Number(fact?.conf)
  const low = Number.isFinite(conf) && conf < LOW_CONF_THRESHOLD
  const inferred = fact?.sourceKind === 'inferred'
  if (low && inferred) return '（没把握，推测）'
  if (low) return '（没把握）'
  if (inferred) return '（推测）'
  return ''
}

/**
 * v2.3.5（P0.5）：U 层（设备级用户档案）注入段。
 *
 * 只渲染 `shareable=1` 或 `safety/pinned` 的字段；调用方已把它的长度从预算里预留，
 * 所以它**不参与配额/冷却，也不会被预算挤掉**（过敏/禁忌这类必须 100% 注入）。
 * 超长按整行裁（保留标题），不做字符级切半句。
 *
 * @param {Array<{field: string, value: string}>} rows `memory.userProfileForPrompt()` 的结果。
 * @param {{maxChars?: number}} [options]
 * @returns {string}
 */
export function renderUserProfileSection(rows, { maxChars = 400 } = {}) {
  if (!Array.isArray(rows) || rows.length === 0) return ''
  const lines = ['【用户档案（设备级）】']
  for (const row of rows) {
    const label = USER_PROFILE_LABELS[row?.field] ?? String(row?.field ?? '')
    const value = oneLine(String(row?.value ?? ''), 60)
    if (label.length === 0 || value.length === 0) continue
    lines.push(`- ${label}：${value}`)
  }
  if (lines.length <= 1) return ''
  const text = lines.join('\n')
  if (text.length <= maxChars) return text
  const kept = lines.slice()
  while (kept.length > 1 && kept.join('\n').length > maxChars) kept.pop()
  return kept.join('\n')
}

/**
 * v2.3.5（P0.5）：当前角色那一行（常驻可见；切角色必须显式）。
 * v2.3.7：不再带叙事态（narrative 已从 brain 删除，语义归 App 文游插件）。
 * @param {string} characterId
 * @returns {string}
 */
export function renderCharacterLine(characterId) {
  const id = typeof characterId === 'string' ? characterId.trim() : ''
  if (id.length === 0) return ''
  return `当前角色：${id}`
}

/** 取一层服务；不存在返回 undefined。 */
function layer(ctx, name) {
  try {
    const service = ctx.get(name)
    return service && typeof service === 'object' ? service : undefined
  } catch {
    return undefined
  }
}

/** 用文字描述「心情值 / 精力」的高低，不暴露数值。 */
export function describeLevel(value, labels) {
  const number = Number(value)
  if (!Number.isFinite(number)) return labels.mid
  if (number >= 0.68) return labels.high
  // low 阈值从 0.36 收到 0.30：0.31~0.36 只是「略低」，说成「有点累」证据不足。
  if (number <= 0.30) return labels.low
  return labels.mid
}

/** 把一段文本压成一行、限长。 */
function line(text, max = 60) {
  return oneLine(String(text ?? '').replace(/^[-•]\s*/u, ''), max)
}

/** 归一化文本（检索/冷却判断用：去空白与标点）。 */
function normalizeQueryText(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]/gu, '')
}

/** 字符二元组集合（轻量相关度，不引入依赖）。 */
function bigramsOf(text) {
  const value = normalizeQueryText(text)
  const grams = new Set()
  for (let index = 0; index + 1 < value.length; index += 1) grams.add(value.slice(index, index + 2))
  return grams
}

/** 把 ISO 时间压成「月-日」短标签（召回原文时标注来源时间）；解析失败给「早前」。 */
function dayLabel(at) {
  const time = Date.parse(at ?? '')
  if (!Number.isFinite(time)) return '早前'
  const date = new Date(time)
  const pad = (value) => String(value).padStart(2, '0')
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/**
 * 原文召回来源标签：`11-21 14:30`（解析失败给「早前」）。
 * 召回条目按 lead 要求带「时间 + turn id」，方便人工核对来源。
 */
function recallTimeLabel(at) {
  const time = Date.parse(at ?? '')
  if (!Number.isFinite(time)) return '早前'
  const date = new Date(time)
  const pad = (value) => String(value).padStart(2, '0')
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** 保留 3 位 / 1 位小数（日志与 debug 用；非数字给 null，不写 NaN）。 */
function round3(value) {
  return Number.isFinite(Number(value)) ? Math.round(Number(value) * 1000) / 1000 : null
}
function round1(value) {
  return Number.isFinite(Number(value)) ? Math.round(Number(value) * 10) / 10 : null
}

/** 召回来源标签：优先会话内 turn 号，其次 seq。 */
function turnLabelOf(turn) {
  if (Number.isFinite(turn?.turn)) return `turn #${turn.turn}`
  if (Number.isFinite(turn?.seq)) return `seq ${turn.seq}`
  return '早前'
}

/**
 * 计算本轮「工作记忆」的字符预算（按人格/情绪做简单权重）。 *
 * - `persona.traits('user').detail` 高 → 用户希望细节，预算最多 +45%；低 → 收紧；
 * - `directness` 高 → 用户偏好直接，预算最多 -15%；
 * - `mood.self.affection` ≥ 0.6 → 关系类记忆更值得提，预算 +10%。
 * 最终预算还会被全局 `maxChars` 再夹一次（见 pack 阶段），保证不撑爆 prompt。
 */
function workingBudgetOf(config, moodState, traitsUser) {
  const base = Math.max(200, Number(config.recallMaxChars ?? config.workingMemoryMaxChars ?? 1200))
  const detail = Number(traitsUser?.detail ?? 0.5)
  const directness = Number(traitsUser?.directness ?? 0.5)
  const factor = Math.min(1.45, Math.max(0.6, 0.9 + 0.45 * detail - 0.15 * directness))
  const affection = Number(moodState?.self?.affection ?? 0.5)
  const relationBonus = affection >= 0.6 ? 1.1 : 1
  return Math.round(base * factor * relationBonus)
}

/**
 * 组装注入文本（纯函数，便于单测）。
 *
 * 结构（顺序即展示顺序）：
 *   【工作记忆 · 相关回忆】 从长期记忆捞出的相关情节 / 旧对话（有上限、带去重冷却）
 *   【关于你（用户）】      名字 / 画像事实 / 更早的印象 / 此刻状态 / 沟通偏好
 *   【关于我（这个助手）】  表达倾向 / 当前状态 / 我记得的承诺 / 关系进展
 *
 * 预算裁剪优先级（高的先留）：画像事实 > 相关记忆 > 摘要 > 情绪/人格。
 * `recallState` 是调用方持有的冷却状态（{round, seen}）：同一记忆默认 3 轮内不重复
 * 注入；本轮再次提到它的关键词时允许刷新。
 *
 * @param {object} input 输入。
 * @param {object} input.config 上下文配置（可只给部分字段，函数内补默认值）。
 * @param {object} [input.memory] brainMemory 服务。
 * @param {object} [input.mood] brainMood 服务。
 * @param {object} [input.persona] brainPersona 服务。
 * @param {string} [input.userText] 本轮用户输入（用于相关度）。
 * @param {string[]} [input.recentUserTexts] 最近 1–2 轮用户输入（扩展检索词）。
 * @param {{round: number, seen: Map<string, {round: number}>}} [input.recallState] 注入冷却状态。
 * @param {string} [input.competenceText] v2.3.6：能力档位那一行（已渲染）。
 * @param {string} [input.hardSafetyText] v2.3.6：命中硬安全时的"必须提示"约束（已渲染）。
 * @returns {{text: string, sections: string[], stats: object}}
 */
/** v3.5.2（Phase 3 规范残余）：认知段的默认总字符预算（约 1000）。 */
export const COGNITIVE_BUDGET = 1000

/** 认知段默认最多几行（预算之外的行数上限，最后一道保险）。 */
export const COGNITIVE_MAX_LINES = 16

/**
 * v3.5.2（Phase 3 规范残余）：认知段的优先级分组。
 *
 * 数组顺序 = 渲染顺序 = 预算不足时的保留顺序：
 *   当前观察 → 认知档案/状态 → 实体/Episode → 相关经历 → 观点 → 共享 → 长期。
 * `cap` 是这一档的软上限：高优先档不能一家吃光预算（否则观点/共享永远进不来），
 * 低优先档在总预算还有余量时仍可被回填进来；总预算不够时从最后一档起整档丢弃。
 */
const COGNITIVE_GROUPS = Object.freeze([
  { key: 'observation', cap: 260 },
  { key: 'archive', cap: 320 },
  // Phase 4.4：持续事项（匹配 Record 及其摘要/知识/未完成 Action/最近 Decision）。
  // 排在「相关经历」之前（§7 顺序：匹配 Record → 最近 Episode），低于当前观察与档案。
  { key: 'continuity', cap: 260 },
  { key: 'experience', cap: 220 },
  { key: 'relation', cap: 140 },
  { key: 'belief', cap: 180 },
  { key: 'shared', cap: 120 },
  { key: 'longterm', cap: 100 },
])

/**
 * v3.4.0（规范第九节）：把认知上下文渲染成带来源标签的短段落。
 *
 * v3.5.2：按规范优先级做**行级预算装箱**，不做字符级 `slice`：
 *   - 一行是原子的：要么整行进，要么整行不进（半句比没有更糟）；
 *   - 先按优先级 + 档位软上限装箱，再把被软上限压住的行按优先级回填；
 *   - SELF_OBSERVATION / SELF_MEMORY 关键项排在最前，所以先丢的永远是
 *     PUBLIC_KNOWLEDGE / SHARED_KNOWLEDGE / 长期关系这类低优先内容。
 *
 * Phase 4.4：`composed.continuity` 存在时追加「持续事项」行（当前事项 / 摘要 / 知识 /
 * 未完成 Action / 最近 Decision），与其它档位共用同一套行级预算；没有就不输出。
 *
 * @param {object|null} composed `memory.composeCognitiveContext()` 的结果。
 * @param {{maxChars?: number, maxLines?: number}} [options] 预算（默认 1000 字符 / 16 行）。
 * @returns {string} 空串表示没有可注入的认知内容。
 */
export function renderCognitiveContext(composed, options = {}) {
  if (!composed || typeof composed !== 'object') return ''
  const rawChars = Number(options.maxChars ?? COGNITIVE_BUDGET)
  const maxChars = Number.isFinite(rawChars) && rawChars > 0 ? Math.max(80, rawChars) : COGNITIVE_BUDGET
  const rawLines = Number(options.maxLines ?? COGNITIVE_MAX_LINES)
  const maxLines = Number.isFinite(rawLines) && rawLines > 0 ? Math.max(1, rawLines) : COGNITIVE_MAX_LINES
  /** 脏输入容错：非数组一律当空列表（纯函数不因脏数据抛错）。 */
  const rowsOf = (value) => (Array.isArray(value) ? value : [])
  /** @type {Array<{group: string, text: string, cost: number}>} 已按优先级排序。 */
  const candidates = []
  const push = (group, text) => {
    const value = String(text ?? '').trim()
    if (value.length === 0) return
    candidates.push({ group, text: value, cost: value.length + 1 })
  }
  const profileSummary = composed.profile?.summary ?? composed.profile?.cognitiveSummary
  const traits = composed.persona?.traits?.traits ?? composed.persona?.traits
  // 1) 当前观察 —— 最高优先，预算再紧也先保住它。
  for (const observation of rowsOf(composed.observations).slice(0, 4)) {
    push('observation', `[SELF_OBSERVATION] ${oneLine(observation.content, 100)}`)
  }
  // 2) 认知档案 / 当前状态 / 人格倾向 —— 同属 SELF_MEMORY 关键项。
  if (profileSummary) push('archive', `[SELF_MEMORY] 认知档案：${oneLine(profileSummary, 160)}`)
  if (traits && typeof traits === 'object' && Object.keys(traits).length > 0) {
    const entries = Object.entries(traits).filter(([, value]) => Number.isFinite(Number(value)))
    if (entries.length > 0) {
      push(
        'archive',
        `[SELF_MEMORY] 人格倾向：${entries
          .slice(0, 4)
          .map(([key, value]) => `${key}=${Number(value).toFixed(2)}`)
          .join(' / ')}`,
      )
    }
  }
  if (composed.mood) {
    push(
      'archive',
      `[SELF_MEMORY] 当前状态：valence=${Number(composed.mood.valence).toFixed(2)} energy=${Number(composed.mood.energy).toFixed(2)}`,
    )
  }
  // 3) 持续事项（Phase 4.4，§7）—— 匹配 Record → 摘要 → 关键知识 → 未完成 Action → 最近 Decision。
  // 只在 `composeCognitiveContext({ recordId })` 显式加载过事项时才有内容；
  // 没有 continuity 时一行都不输出（不猜最近事项）。
  const continuity = composed.continuity
  if (continuity !== null && typeof continuity === 'object' && continuity.record) {
    const record = continuity.record
    const tag = oneLine(continuity.sourceTag ?? 'SELF_EXPERIENCE', 32) || 'SELF_EXPERIENCE'
    const recordTitle = oneLine(record.title ?? '', 60)
    const recordStatus = oneLine(record.status ?? '', 24)
    if (recordTitle.length > 0) {
      push(
        'continuity',
        `[${tag}] 当前事项：${recordStatus.length > 0 ? `${recordTitle}（${recordStatus}）` : recordTitle}`,
      )
    }
    const recordSummary = oneLine(record.summary ?? record.description ?? '', 120)
    if (recordSummary.length > 0) push('continuity', `[${tag}] 事项摘要：${recordSummary}`)
    for (const item of rowsOf(continuity.knowledge).slice(0, 2)) {
      const content = oneLine(item.content ?? '', 90)
      if (content.length === 0) continue
      push('continuity', `[${tag}] 事项知识（${oneLine(item.knowledgeType ?? 'note', 24)}）：${content}`)
    }
    // 未完成 Action 排在最近 Decision 之前：正在进行的事情最该被接上。
    for (const item of rowsOf(continuity.actions).slice(0, 2)) {
      const actionTitle = oneLine(item.title ?? '', 80)
      if (actionTitle.length === 0) continue
      push('continuity', `[${tag}] 未完成：${actionTitle}（${oneLine(item.status ?? 'pending', 24)}）`)
    }
    for (const item of rowsOf(continuity.decisions).slice(0, 2)) {
      const decisionTitle = oneLine(item.title ?? '', 80)
      if (decisionTitle.length === 0) continue
      push('continuity', `[${tag}] 最近决策：${decisionTitle}（${oneLine(item.status ?? 'proposed', 24)}）`)
    }
    for (const item of rowsOf(continuity.episodes).slice(0, 2)) {
      const summary = oneLine(item.summary ?? item.title ?? '', 90)
      if (summary.length > 0) push('continuity', `[SELF_EXPERIENCE] 事项经历：${summary}`)
    }
    for (const item of rowsOf(continuity.artifacts).slice(0, 2)) {
      const title = oneLine(item.title ?? item.refId ?? '', 70)
      if (title.length > 0) push('continuity', `[${tag}] 事项资料：${title}`)
    }
    for (const item of rowsOf(continuity.relations).slice(0, 2)) {
      const target = oneLine(item.toRecordId ?? item.fromRecordId ?? '', 50)
      if (target.length > 0) {
        push('continuity', `[SELF_MEMORY] 事项关联：${oneLine(item.relationType ?? 'related_to', 24)} → ${target}`)
      }
    }
    // v3.8.1（U1）：领域扩展（已校验的业务字段）按短摘要注入，不再缺位。
    if (continuity.extension !== null && typeof continuity.extension === 'object') {
      const extended = continuity.extension
      const domain = oneLine(extended.domainKey ?? '', 40)
      const version = Number(extended.schemaVersion) || 0
      const data = extended.data
      const summary =
        data !== null && typeof data === 'object' && !Array.isArray(data)
          ? Object.keys(data)
              .slice(0, 4)
              .map((key) => `${key}=${oneLine(JSON.stringify(data[key]), 30)}`)
              .join('，')
          : ''
      if (domain.length > 0) {
        push(
          'continuity',
          `[${tag}] 领域扩展：${domain}@v${version}${extended.unknown ? '（未注册领域）' : ''}${summary.length > 0 ? ` ${summary}` : ''}`,
        )
      }
    }
  }
  // 4) 实体 / Episode —— 本轮相关的对象与经历。
  const entityName = oneLine(composed.entity?.name ?? composed.entity?.title ?? '', 40)
  if (entityName.length > 0) push('experience', `[SELF_MEMORY] 当前对象：${entityName}`)
  if (composed.episode) {
    push('experience', `[SELF_EXPERIENCE] 相关经历：${oneLine(composed.episode.summary ?? '', 120)}`)
  }
  // 5) 相关经历（关系互动状态）。
  for (const relationship of rowsOf(composed.relationships).slice(0, 2)) {
    const relationType = relationship.relationshipType ?? relationship.relationship_type ?? relationship.type ?? '关系'
    const state = { ...(relationship.state ?? {}) }
    delete state._lastTurn
    push(
      'relation',
      `[SELF_MEMORY] 与${relationship.targetType}:${relationship.targetId} 的${relationType}：${JSON.stringify(state)}`,
    )
  }
  // 6) 观点 —— 低一档，预算不够时先丢。
  for (const belief of rowsOf(composed.beliefs).slice(0, 3)) {
    push('belief', `[${belief.sourceTag ?? 'SELF_BELIEF'}] ${oneLine(belief.proposition, 100)}`)
  }
  // 7) 共享知识 —— 更低一档。
  for (const shared of rowsOf(composed.sharedKnowledge).slice(0, 3)) {
    push(
      'shared',
      `[SHARED_KNOWLEDGE] 来自 ${shared.sourceCharacterId} 的共享知识：${oneLine(shared.content, 100)}`,
    )
  }
  // 8) 长期知识 —— 最低一档，超预算时最先整档丢。
  for (const item of rowsOf(composed.publicKnowledge).slice(0, 3)) {
    push('longterm', `[PUBLIC_KNOWLEDGE] ${oneLine(item.title, 60)}：${oneLine(item.content, 100)}`)
  }
  if (candidates.length === 0) return ''

  const caps = new Map(COGNITIVE_GROUPS.map((group) => [group.key, group.cap]))
  const groupUsed = new Map()
  const picked = new Set()
  let used = 0
  // 第一遍：按优先级装箱，每档不超过自己的软上限（行是原子单位）。
  for (const candidate of candidates) {
    if (picked.size >= maxLines) break
    if (used + candidate.cost > maxChars) continue
    const cap = caps.get(candidate.group) ?? 0
    const spent = groupUsed.get(candidate.group) ?? 0
    if (spent + candidate.cost > cap) continue
    picked.add(candidate)
    used += candidate.cost
    groupUsed.set(candidate.group, spent + candidate.cost)
  }
  // 第二遍：总预算还有余量时，把被档位软上限压住的行按优先级补回来。
  for (const candidate of candidates) {
    if (picked.size >= maxLines) break
    if (picked.has(candidate)) continue
    if (used + candidate.cost > maxChars) continue
    picked.add(candidate)
    used += candidate.cost
  }
  const lines = []
  for (const candidate of candidates) if (picked.has(candidate)) lines.push(candidate.text)
  return lines.slice(0, maxLines).join('\n')
}

export function buildContextText(input) {
  const {
    config = {},
    memory,
    mood,
    persona,
    userText = '',
    recentUserTexts = [],
    recallState,
    // v2.3.1：预览（`/brain`）传 false —— 只算文本，不推进冷却轮次、不写 `seen`。
    advanceState = true,
    // v2.3.5（P0.5）：当前会话绑定的角色 / U 层字段（由 context 服务注入）。
    characterId = '',
    userProfile = [],
    // v2.5.0（Phase 1）：访问边界（denied 时不注入任何角色记忆/情绪/人格）。
    boundary,
    // v2.3.6（P0.6）：能力档位行 + 命中硬安全时的"必须提示"约束（由 context 服务注入）。
    competenceText = '',
    hardSafetyText = '',
    // v2.3.7（P2 即时体验 X）：felt 约束行（由 context 服务按 feltEnabled 注入）。
    feltText = '',
    // v2.3.8：服务层解析后的最终 access 模式（`legacy|shadow|active`；`auto` 由服务决议后传入）。
    accessMode: accessModeOverride = '',
    // v2.3.8：配置里的原始模式（`auto` 时 `accessMode` 已是决议结果，这里保留原值用于观测）。
    accessConfiguredMode = '',
    // Phase 4.4（§7）：显式指定要加载的持续事项；不传则不加载（由 Resolver 的强证据决定，见下）。
    recordId = '',
  } = input ?? {}
  const maxChars = Math.max(200, Number(config.maxChars ?? 1800))
  const factLimit = Number(config.factLimit ?? 6)
  const recallLimit = Math.max(0, Number(config.recallLimit ?? 3))
  const turnRecallLimit = Math.max(0, Number(config.turnRecallLimit ?? 2))
  const cooldownTurns = Math.max(0, Number(config.recallCooldownTurns ?? 3))
  const scopedCharacter = typeof characterId === 'string' ? characterId.trim() : ''
  const boundaryDenied = boundary !== undefined && boundary !== null && isDenied(boundary)
  /** v2.3.5：角色过滤参数（拿不到会话时不按角色过滤，保持旧行为）。 */
  const memoryScopeOptions = {
    ...(typeof sessionId === 'string' && sessionId.length > 0 ? { sessionId } : {}),
    ...(boundary !== undefined && boundary !== null ? { boundary } : {}),
  }
  const stats = {
    facts: { user: 0, self: 0 },
    hasSummary: false,
    mood: false,
    persona: false,
    layers: { memory: Boolean(memory), mood: Boolean(mood), persona: Boolean(persona) },
    workingMemory: { count: 0, chars: 0, ids: [], queryChars: 0 },
    recalls: { count: 0, candidates: 0 },
    // v2.3.4（P0a）：本轮注入的事实 id（下一轮用户确认/否定计数用）+ explain 明细。
    injectedFactIds: [],
    explain: [],
    // v2.3.5（P0.5）：当前角色（explain 日志与 /brain 观测用）。
    character: scopedCharacter || null,
  }
  /** v2.3.4：注入行 id（`fact:<id>`）→ explain 条目（含 conf / sourceKind）。 */
  const factExplain = new Map()

  const scopedPersonaCharacter = scopedCharacter.length > 0 ? scopedCharacter : 'self'
  const moodState =
    !boundaryDenied && mood && typeof mood.current === 'function' ? mood.current(scopedPersonaCharacter) : undefined
  const personaRender =
    !boundaryDenied && persona && typeof persona.render === 'function'
      ? persona.render(scopedPersonaCharacter)
      : undefined
  let traitsUser
  try {
    traitsUser =
      !boundaryDenied && persona && typeof persona.traits === 'function'
        ? persona.traits('user', scopedPersonaCharacter)
        : undefined
  } catch {
    traitsUser = undefined
  }
  // v2.5.0：摘要按当前角色取（拿不到角色时默认角色，但 denied 时 memory 已被上层置空）。
  const summaries =
    memory && typeof memory.summaries === 'function'
      ? memory.summaries({
          ...(typeof sessionId === 'string' && sessionId.length > 0 ? { sessionId } : {}),
          ...(boundary !== undefined && boundary !== null ? { boundary } : {}),
        })
      : undefined
  const profile = memory && typeof memory.profile === 'function' ? memory.profile() : undefined

  // ---- v2.3.0：实体优先 + 表意识槽位 + 激活扩散 ----
  // 本轮点了名就用它；没点名就用本会话最近焦点（「他今天怎么样」）；再顺带给出相关对象。
  let entityProfiles = []
  let entityRelated = []
  let entityViaFocus = false
  if (config.entityEnabled !== false && memory && typeof memory.entityResolveForTurn === 'function') {
    try {
      const resolved = memory.entityResolveForTurn({
        sessionId: input?.sessionId,
        text: userText,
        limit: Math.max(1, Number(config.entityLimit ?? 2)),
        factLimit: Math.max(1, Number(config.entityFactLimit ?? 6)),
        turnLimit: Math.max(1, Number(config.entityTurnLimit ?? 3)),
        ttlMs: Math.max(60, Number(config.entityFocusTtlMinutes ?? 30)) * 60 * 1000,
        spread: config.entitySpreadEnabled !== false,
      })
      entityProfiles = resolved?.profiles ?? []
      entityRelated = resolved?.related ?? []
      entityViaFocus = resolved?.viaFocus === true
    } catch {
      entityProfiles = []
    }
  }
  stats.entities = entityProfiles.length
  stats.entityViaFocus = entityViaFocus

  // ---- v2.3.2：事实按作用域取（global + 本会话 + 本轮焦点对象）----
  // fail-closed：没有会话 id 时只取 global，绝不把别场对话的事件事实硬塞进来；
  // 手机端多角色时传 `characterId`，就会额外带上该角色作用域的事实。
  const factScope = {
    sessionId: typeof input?.sessionId === 'string' && input.sessionId.length > 0 ? input.sessionId : undefined,
    // v2.3.5：优先用调用方显式给的角色；否则由 context 服务从会话绑定注入。
    characterId: scopedCharacter.length > 0 ? scopedCharacter : undefined,
    // v2.5.0（Phase 1）：边界为 denied 时事实查询直接返回空。
    ...(boundary !== undefined && boundary !== null ? { boundary } : {}),
    entityIds: entityProfiles
      .map((item) => item?.id)
      .filter((id) => typeof id === 'string' && id.length > 0),
    filterEnabled: config.factScopeFilter !== false,
  }
  let factsUser =
    memory && typeof memory.factsForPrompt === 'function'
      ? memory.factsForPrompt('user', userText, factLimit, factScope)
      : []
  let factsSelf =
    memory && typeof memory.factsForPrompt === 'function'
      ? memory.factsForPrompt('self', userText, factLimit, factScope)
      : []

  // ---- 检索查询：本轮输入 + 最近 1–2 轮（扩展召回面）----
  const query = [userText, ...(Array.isArray(recentUserTexts) ? recentUserTexts : [])]
    .map((value) => String(value ?? '').trim())
    .filter((value) => value.length > 0)
    .join(' ')
  const queryNorm = normalizeQueryText(query)
  const queryGrams = bigramsOf(query)
  stats.workingMemory.queryChars = query.length

  // ---- 注入冷却状态（同一记忆不要每轮重复注入）----
  const state = recallState ?? { round: 0, seen: new Map() }
  // v2.3.1：advanceState === false 时只读不写（预览不能让真实注入被冷却压制）。
  if (advanceState) state.round = (Number(state.round) || 0) + 1
  /** 是否因为「刚注入过且本轮没再提到」而应跳过。 */
  function cooling(id, termsText) {
    const seen = state.seen.get(id)
    if (seen === undefined) return false
    if (state.round - seen.round >= cooldownTurns) return false
    if (queryNorm.length === 0) return true
    const terms = String(termsText ?? '')
      .split(/\s+/u)
      .filter((term) => term.length >= 2)
    const mentioned = terms.some((term) => queryNorm.includes(normalizeQueryText(term)))
    return !mentioned
  }

  // ---- 候选：相关情节（episodes）----
  let episodeCandidates = []
  if (memory && typeof memory.recallEpisodes === 'function' && queryGrams.size > 0 && recallLimit > 0) {
    episodeCandidates =
      memory.recallEpisodes(query, { limit: Math.max(1, recallLimit * 2), ...memoryScopeOptions }) ?? []
  }
  const affection = Number(moodState?.self?.affection ?? 0.5)
  const featureWeights =
    memory && typeof memory.recallFeatureWeights === 'function'
      ? memory.recallFeatureWeights(scopedCharacter)
      : { relevance: 1, salience: 1, recency: 1, topic: 1, affection: 1 }
  if (affection >= 0.6) {
    // 好感度高 → 关系/陪伴类情节优先（学习到的 affection 特征权重可放大/收窄）。
    const boost = 0.08 * Number(featureWeights.affection ?? 1)
    for (const candidate of episodeCandidates) {
      if (RELATION_PATTERN.test(String(candidate.summary ?? ''))) candidate.score += boost
    }
  }
  episodeCandidates = [...episodeCandidates].sort((left, right) => (right.score ?? 0) - (left.score ?? 0))
  stats.recalls.candidates += episodeCandidates.length

  // ---- 候选：相关原文（v2.0.0 重点，返回的是原文片段而不是摘要）----
  // 打分：字符 bigram + IDF + 时间衰减 + 归档加成 + 话题连续性；归档段与当前话题无关时不召回。
  let oldTurns = []
  if (memory && typeof memory.recallOriginals === 'function' && queryGrams.size > 0 && turnRecallLimit > 0) {
    try {
      oldTurns =
        memory.recallOriginals(query, {
          limit: Math.max(recallLimit, turnRecallLimit),
          recentTexts: (Array.isArray(recentUserTexts) ? recentUserTexts : []).join(' '),
          topicShiftEnabled: config.topicShiftEnabled !== false,
          ...memoryScopeOptions,
        }) ?? []
    } catch {
      oldTurns = []
    }
  } else if (memory && typeof memory.recall === 'function' && queryGrams.size > 0 && recallLimit > 0) {
    try {
      oldTurns = memory.recall(query, { limit: recallLimit, ...memoryScopeOptions }) ?? []
    } catch {
      oldTurns = []
    }
  }

  // -------------------------------------------------------------------------
  // v2.3.7（P1 前置）：access 打分。
  // `shadow`（默认）：只算、只写 `access-shadow` 日志，**排序/注入/配额全不变**；
  // `active`：用 access 分数替换旧排序（配额仍按 v0.7 §5.3，即各类型 config 上限）；
  // `legacy`：完全不计算；`auto`（v2.3.8）由服务层决议成 shadow|active 后传入。
  // 失败一律静默（绝不影响注入）。
  // -------------------------------------------------------------------------
  const configuredAccess =
    typeof accessConfiguredMode === 'string' && ['legacy', 'shadow', 'auto', 'active'].includes(accessConfiguredMode)
      ? accessConfiguredMode
      : typeof accessModeOverride === 'string' && ['legacy', 'shadow', 'auto', 'active'].includes(accessModeOverride)
        ? accessModeOverride
        : ['legacy', 'shadow', 'auto', 'active'].includes(config.accessScoring)
          ? config.accessScoring
          : 'shadow'
  // 纯函数层不做自动切换：拿到 `auto` 且服务层没传最终模式时按 shadow 处理。
  // 服务层传入的 `accessMode` 是**已决议的最终模式**（legacy/shadow/active），优先采用。
  const resolvedAccessOverride =
    typeof accessModeOverride === 'string' && ['legacy', 'shadow', 'active'].includes(accessModeOverride)
      ? accessModeOverride
      : ''
  const accessMode =
    resolvedAccessOverride !== ''
      ? resolvedAccessOverride
      : configuredAccess === 'active'
        ? 'active'
        : configuredAccess === 'legacy'
          ? 'legacy'
          : 'shadow'
  const accessNow = Date.now()
  const accessOf = new Map()
  let accessItems = []
  let exposureState = { available: false, exposure: {} }
  if (accessMode !== 'legacy') {
    try {
      const ids = []
      for (const fact of [...factsUser, ...factsSelf]) {
        if (typeof fact?.id === 'string' && fact.id.length > 0) ids.push(fact.id)
      }
      for (const candidate of episodeCandidates) {
        if (typeof candidate?.id === 'string' && candidate.id.length > 0) ids.push(candidate.id)
      }
      for (const turn of oldTurns) {
        if (typeof turn?.id === 'string' && turn.id.length > 0) ids.push(turn.id)
      }
      if (memory && typeof memory.recallExposure === 'function' && ids.length > 0) {
        exposureState = memory.recallExposure(ids)
      }
    } catch {
      exposureState = { available: false, exposure: {} }
    }
    const exposureOf = (id) =>
      exposureState.available && Number.isFinite(Number(exposureState.exposure?.[id]))
        ? Number(exposureState.exposure[id])
        : 0
    const ageDaysOf = (at) => {
      const time = Date.parse(at ?? '')
      return Number.isFinite(time) ? Math.max(0, (accessNow - time) / 86400000) : 0
    }
    const relevanceOf = (text) => {
      if (queryGrams.size === 0) return 0
      const grams = bigramsOf(text)
      if (grams.size === 0) return 0
      let overlap = 0
      for (const gram of queryGrams) if (grams.has(gram)) overlap += 1
      return Math.min(1, overlap / Math.min(queryGrams.size, grams.size))
    }
    const kindPriority = (kind) => FACT_KIND_PRIORITY[kind] ?? FACT_KIND_PRIORITY.other
    const pushAccess = (info) => {
      if (accessOf.has(`${info.kind}:${info.id}`)) return
      accessOf.set(`${info.kind}:${info.id}`, info)
      accessItems.push(info)
    }
    for (const fact of [...factsUser, ...factsSelf]) {
      if (typeof fact?.id !== 'string' || fact.id.length === 0) continue
      const ageDays = ageDaysOf(fact.lastSeenAt ?? fact.createdAt)
      const legacy = {
        relevance: relevanceOf(fact.text),
        weight: Number(fact.weight) || 0.5,
        kindValue: fact.kind,
        recency: 1 / (1 + ageDays / 14),
      }
      const parts = toAccess({ kind: 'fact', legacy })
      const exposureCount = exposureOf(fact.id)
      const rec = normalizeRec(exposureCount, ageDays, TAU_DAYS.fact)
      const finalParts = { ...parts, rec }
      const access = scoreAccess(finalParts)
      const penalty = exposurePenalty(exposureCount)
      // 旧分（留档对拍用）：weight .45 + relevance .35 + kind .15 + recency .05。
      const legacyScore =
        (Number(fact.weight) || 0.5) * 0.45 +
        legacy.relevance * 0.35 +
        kindPriority(fact.kind) * 0.15 +
        legacy.recency * 0.05
      pushAccess({
        id: fact.id,
        kind: 'fact',
        legacyScore,
        access,
        parts: finalParts,
        exposure: exposureCount,
        ageDays,
        penalty,
        final: access * penalty,
      })
    }
    for (const candidate of episodeCandidates) {
      if (typeof candidate?.id !== 'string' || candidate.id.length === 0) continue
      const ageDays = ageDaysOf(candidate.at)
      const legacy = {
        relevance: Number(candidate.relevance) || 0,
        salience: Number(candidate.salience ?? 0.5),
        recency: Number(candidate.recency) || 0,
      }
      const parts = toAccess({ kind: 'episode', legacy })
      const exposureCount = exposureOf(candidate.id)
      const rec = normalizeRec(exposureCount, ageDays, TAU_DAYS.episode)
      const finalParts = { ...parts, rec }
      const access = scoreAccess(finalParts)
      const penalty = exposurePenalty(exposureCount)
      const learnedTerm = Number(candidate.learnedTerm) || 1
      pushAccess({
        id: candidate.id,
        kind: 'episode',
        legacyScore: Number(candidate.score) || 0,
        access,
        parts: finalParts,
        exposure: exposureCount,
        ageDays,
        penalty,
        final: access * penalty * learnedTerm,
      })
    }
    for (const turn of oldTurns) {
      if (typeof turn?.id !== 'string' || turn.id.length === 0) continue
      const ageDays = ageDaysOf(turn.at)
      const legacy = {
        relevance: Number(turn.relevance) || 0,
        topicOverlap: Number(turn.topicOverlap) || 0,
        recency: Number(turn.recency) || 0,
      }
      const parts = toAccess({ kind: 'turn', legacy })
      const exposureCount = exposureOf(turn.id)
      const rec = normalizeRec(exposureCount, ageDays, TAU_DAYS.turn)
      const finalParts = { ...parts, rec }
      const access = scoreAccess(finalParts)
      const penalty = exposurePenalty(exposureCount)
      const learnedTerm = Number(turn.learnedTerm) || 1
      pushAccess({
        id: turn.id,
        kind: 'turn',
        legacyScore: Number(turn.score) || 0,
        access,
        parts: finalParts,
        exposure: exposureCount,
        ageDays,
        penalty,
        final: access * penalty * learnedTerm,
      })
    }
    // active：按 access 排序替换旧排序（不改每类型配额上限）。
    if (accessMode === 'active' && accessItems.length > 0) {
      const rankOf = (kind, id) => accessOf.get(`${kind}:${id}`)?.final ?? -1
      episodeCandidates = [...episodeCandidates].sort((left, right) => rankOf('episode', right.id) - rankOf('episode', left.id))
      oldTurns = [...oldTurns].sort((left, right) => rankOf('turn', right.id) - rankOf('turn', left.id))
      factsUser = [...factsUser].sort((left, right) => rankOf('fact', right.id) - rankOf('fact', left.id))
      factsSelf = [...factsSelf].sort((left, right) => rankOf('fact', right.id) - rankOf('fact', left.id))
    }
  }

  // ---- 组装候选行（带优先级 tier / 段落 / 估算长度）----
  const items = []
  function push(text, tier, section, id) {
    const value = String(text ?? '').trim()
    if (value.length === 0) return
    items.push({ text: value, tier, section, id, cost: value.length + 3 })
  }

  if (profile && typeof profile.userName === 'string' && profile.userName.length > 0) {
    push(`名字：${profile.userName}`, 0, 'user')
  }
  if (factsUser.length > 0) {
    stats.facts.user = factsUser.length
    for (const fact of factsUser) {
      // v2.3.1：事实也进冷却（同一句画像不要每轮都灌一遍）。
      const id = `fact:${fact.id ?? normalizeQueryText(fact.text).slice(0, 24)}`
      if (cooling(id, '')) continue
      // v2.3.4（P0a）：置信/来源只加措辞前缀，行格式与预算逻辑不变。
      const conf = Number(fact.conf)
      const sourceKind = typeof fact.sourceKind === 'string' ? fact.sourceKind : 'consolidated'
      if (typeof fact.id === 'string' && fact.id.length > 0) {
        factExplain.set(id, {
          id: fact.id,
          kind: 'fact',
          side: 'user',
          score: null,
          components: null,
          conf: Number.isFinite(conf) ? conf : null,
          sourceKind,
        })
      }
      push(factWording({ conf, sourceKind }) + line(fact.text, 60), 1, 'user', id)
    }
  }
  if (factsSelf.length > 0) {
    stats.facts.self = factsSelf.length
    for (const fact of factsSelf) {
      const id = `fact:${fact.id ?? normalizeQueryText(fact.text).slice(0, 24)}`
      if (cooling(id, '')) continue
      const conf = Number(fact.conf)
      const sourceKind = typeof fact.sourceKind === 'string' ? fact.sourceKind : 'consolidated'
      if (typeof fact.id === 'string' && fact.id.length > 0) {
        factExplain.set(id, {
          id: fact.id,
          kind: 'fact',
          side: 'self',
          score: null,
          components: null,
          conf: Number.isFinite(conf) ? conf : null,
          sourceKind,
        })
      }
      push(factWording({ conf, sourceKind }) + line(fact.text, 60), 1, 'self', id)
    }
  }
  // 相关记忆（tier 2）：先情节（摘要索引），再旧对话原文兜底。
  // 原文永远在 memory_turns 里，这里注入的是「原文片段 + 来源标签」。
  const sources = []
  let workCount = 0
  for (const candidate of episodeCandidates) {
    if (workCount >= recallLimit) break
    const id = `ep:${candidate.id}`
    if (cooling(id, candidate.terms)) continue
    push(`你们之前聊到：${oneLine(candidate.summary, 110)}`, 2, 'work', id)
    sources.push({
      id: candidate.id,
      kind: 'episode',
      at: candidate.at,
      turnIds: Array.isArray(candidate.turnIds) ? candidate.turnIds : [],
      snippet: oneLine(candidate.summary, 110),
      // v2.1.0：召回学习用（注入的是哪些词、预测分与各特征值）。
      terms: splitTerms(candidate.terms),
      score: Number(candidate.score) || 0,
      relevance: Number(candidate.relevance) || 0,
      learnedTerm: Number(candidate.learnedTerm) || 1,
      components: candidate.components ?? null,
      features: {
        relevance: Number(candidate.relevance) || 0,
        salience: Number(candidate.salience) || 0.5,
        recency: Number(candidate.recency) || 0,
        topic: 0,
        affection: RELATION_PATTERN.test(String(candidate.summary ?? '')) && affection >= 0.6 ? 1 : 0,
      },
    })
    workCount += 1
  }
  if (workCount < recallLimit && typeof turnRecallLimit === 'number' && turnRecallLimit > 0) {
    let turnCount = 0
    for (const turn of oldTurns) {
      if (workCount >= recallLimit || turnCount >= turnRecallLimit) break
      const id = `turn:${turn.id}`
      if (cooling(id, '')) continue
      const snippet = oneLine(turn.snippet ?? turn.user, 120)
      // 格式：你以前说过（11-21 14:30，turn #12）："……原文片段……"
      push(`你以前说过（${recallTimeLabel(turn.at)}，${turnLabelOf(turn)}）："${snippet}"`, 2, 'work', id)
      sources.push({
        id: turn.id,
        kind: 'turn',
        at: turn.at,
        sessionId: turn.sessionId,
        seq: turn.seq,
        turn: turn.turn ?? null,
        archived: turn.archived === 1,
        score: turn.score ?? null,
        relevance: turn.relevance ?? null,
        topicOverlap: turn.topicOverlap ?? null,
        snippet,
        // v2.1.0：召回学习用。
        terms: splitTerms(turn.terms),
        learnedTerm: Number(turn.learnedTerm) || 1,
        components: turn.components ?? null,
        features: {
          relevance: Number(turn.relevance) || 0,
          salience: 0.5,
          recency: Number(turn.recency) || 0,
          topic: Number(turn.topicOverlap) || 0,
          affection: 0,
        },
      })
      workCount += 1
      turnCount += 1
    }
  }
  if (summaries && summaries.user && summaries.user.text.length > 0) {
    stats.hasSummary = true
    push(`更早的印象：${line(summaries.user.text, 120)}`, 3, 'user')
  }
  if (summaries && summaries.self && summaries.self.text.length > 0) {
    stats.hasSummary = true
    push(`更早的印象：${line(summaries.self.text, 120)}`, 3, 'self')
  }
  // 情绪行不再注入：用户累不累由用户自己说，不从一个随时间衰减的数值替他下结论
  // （工作会话里这行是噪音，还会误导助手去「关心」）。v2.3.1 起 `stats.mood` 只在
  // 真的注入了情绪行时才置 true —— 现在不注入，就保持 false。
  if (personaRender && Array.isArray(personaRender.lines?.user)) {
    stats.persona = true
    for (const traitLine of personaRender.lines.user.slice(0, 3)) push(traitLine, 4, 'user')
  }
  if (personaRender && Array.isArray(personaRender.lines?.self)) {
    stats.persona = true
    for (const traitLine of personaRender.lines.self.slice(0, 3)) push(traitLine, 4, 'self')
  }

  // ---- v2.3.1：实体段先算，长度计入总预算 ----
  // 原来实体段在装箱之后才拼上、完全不计预算，最后的 `slice(0, maxChars)` 会把收尾
  // 提示和最后一行切掉（还可能是半句）。现在先算实体段，把它占的字符从预算里扣掉。
  const entitySection = renderEntitySection(entityProfiles, {
    maxChars: Math.max(80, Number(config.entityMaxChars ?? 400)),
    turnLimit: Math.max(1, Number(config.entityTurnLimit ?? 3)),
    related: entityRelated,
    domains: memory?.domains,
  })
  // v3.5.2（Phase 3 规范残余）：认知段在**预算计算之前**渲染，长度从这里预留 ——
  // 否则它会像早期的实体段一样挤爆 `maxChars`，最后把收尾提示/最后一行切掉。
  // Phase 4.4（§7）：事务接线的唯一入口 —— 显式 recordId 优先；没给时只接受 Resolver 的
  // **强证据唯一命中**（status=matched 且只有一条 match）。候选/歧义/无法判断一律不加载，
  // 也绝不按「最近活动事项」补一个（§1：不猜当前事项）。
  let continuityRecordId = typeof recordId === 'string' ? recordId.trim() : ''
  if (
    continuityRecordId.length === 0 &&
    config.continuityAutoResolve !== false &&
    memory &&
    typeof memory.continuityResolve === 'function' &&
    typeof userText === 'string' &&
    userText.length > 0
  ) {
    try {
      const resolved = memory.continuityResolve({ text: userText, limit: 3 }, memoryScopeOptions)
      const matches = Array.isArray(resolved?.matches) ? resolved.matches : []
      if (resolved?.status === 'matched' && matches.length === 1) {
        continuityRecordId = String(matches[0]?.recordId ?? '').trim()
      }
    } catch {
      continuityRecordId = ''
    }
  }
  let cognitiveSection = ''
  const configuredCognitiveChars = Number(config.cognitiveMaxChars)
  const cognitiveBudget =
    Number.isFinite(configuredCognitiveChars) && configuredCognitiveChars > 0
      ? Math.max(80, configuredCognitiveChars)
      : COGNITIVE_BUDGET
  try {
    if (memory && typeof memory.composeCognitiveContext === 'function') {
      const focusEntityId = entityProfiles.map((item) => item?.id).find((id) => typeof id === 'string' && id.length > 0)
      cognitiveSection = renderCognitiveContext(
        memory.composeCognitiveContext({
          sessionId: typeof input?.sessionId === 'string' ? input.sessionId : undefined,
          ...(focusEntityId ? { entityId: focusEntityId } : {}),
          ...(continuityRecordId.length > 0 ? { recordId: continuityRecordId } : {}),
          limit: 6,
        }),
        { maxChars: cognitiveBudget },
      )
    }
  } catch {
    cognitiveSection = ''
  }
  // v2.3.5（P0.5）：U 层安全/共享字段先注入（预留预算、不参与配额/冷却），
  // 再加一行「当前角色 + 叙事态」——切换角色必须显式、且常驻可见。
  const profileSection = renderUserProfileSection(userProfile)
  const characterLine = renderCharacterLine(scopedCharacter)
  // v2.3.6（P0.6）：能力档位行 + 命中硬安全时的"必须提示"约束（两者都预留预算）。
  const normalizedCompetenceText = typeof competenceText === 'string' ? competenceText.trim() : ''
  const normalizedSafetyText = typeof hardSafetyText === 'string' ? hardSafetyText.trim() : ''
  const normalizedFeltText = typeof feltText === 'string' ? feltText.trim() : ''
  const reserved =
    (entitySection.length > 0 ? entitySection.length + 2 : 0) +
    (cognitiveSection.length > 0 ? cognitiveSection.length + 2 : 0) +
    (profileSection.length > 0 ? profileSection.length + 2 : 0) +
    (characterLine.length > 0 ? characterLine.length + 2 : 0) +
    (normalizedCompetenceText.length > 0 ? normalizedCompetenceText.length + 2 : 0) +
    (normalizedSafetyText.length > 0 ? normalizedSafetyText.length + 2 : 0) +
    (normalizedFeltText.length > 0 ? normalizedFeltText.length + 2 : 0)

  // ---- 预算裁剪：按 tier 从高优先级到低优先级装箱 ----
  const budget = Math.max(0, maxChars - PROMPT_HINT.length - reserved)
  const headerCost = { work: WORK_MEMORY_HEADER.length + 1, user: 14, self: 20 }
  const headerAdded = { work: false, user: false, self: false }
  const included = { work: [], user: [], self: [] } // [{ text, id }]
  const workCap = Math.min(budget, Math.max(0, workingBudgetOf(config, moodState, traitsUser) - reserved))
  let used = 0
  let workUsed = 0
  for (const tier of [0, 1, 2, 3, 4]) {
    for (const item of items) {
      if (item.tier !== tier) continue
      if (item.section === 'user' && config.includeUser === false) continue
      if (item.section === 'self' && config.includeSelf === false) continue
      const extra = headerAdded[item.section] ? 0 : headerCost[item.section]
      if (used + item.cost + extra > budget) continue
      if (item.section === 'work' && workUsed + item.cost + extra > workCap) continue
      included[item.section].push({ text: item.text, id: item.id })
      used += item.cost + extra
      if (item.section === 'work') workUsed += item.cost + extra
      headerAdded[item.section] = true
    }
  }

  // ---- 渲染：先按段拼，再整段丢弃（不做字符级 slice）----
  const parts = []
  // v2.3.5：U 层（设备级）在最前 —— 安全字段必须 100% 注入，不参与丢段。
  if (profileSection.length > 0) parts.push({ kind: 'profile', text: profileSection, ids: [] })
  // v2.3.6（P0.6）：命中硬安全时，"必须提示"约束紧跟 U 层（最关键、不参与丢段）。
  if (normalizedSafetyText.length > 0) parts.push({ kind: 'hardSafety', text: normalizedSafetyText, ids: [] })
  // v2.3.0：实体优先（本轮提到的对象档案）放在最前面 —— 预算不够时最后丢它。
  if (entitySection.length > 0) parts.push({ kind: 'entity', text: entitySection, ids: [] })
  // v3.4.0（规范第九节）：把角色认知上下文接入运行时组装（失败不影响 prompt）。
  // v3.5.2：内容已在预算阶段渲染（含优先级装箱），这里只做拼接；字符数记进 stats。
  if (cognitiveSection.length > 0) parts.push({ kind: 'cognitive', text: cognitiveSection, ids: [] })
  stats.cognitive = { chars: cognitiveSection.length, budget: cognitiveBudget }
  // Phase 4.4（§7）：只记「这一轮按哪个事项接的线」，不记录是否真的渲染出（渲染在预算内）。
  stats.continuity = { recordId: continuityRecordId.length > 0 ? continuityRecordId : null }
  const workItems = included.work
  if (workItems.length > 0) {
    parts.push({
      kind: 'work',
      text: [WORK_MEMORY_HEADER, ...workItems.map((item) => `- ${item.text}`)].join('\n'),
      ids: workItems.map((item) => item.id).filter((id) => id !== undefined),
    })
  }
  if (config.includeUser !== false && included.user.length > 0) {
    parts.push({
      kind: 'user',
      text: ['【关于你（用户）】', ...included.user.map((item) => `- ${item.text}`)].join('\n'),
      ids: included.user.map((item) => item.id).filter((id) => id !== undefined),
    })
  }
  if (config.includeSelf !== false && included.self.length > 0) {
    parts.push({
      kind: 'self',
      text: ['【关于我（这个助手）】', ...included.self.map((item) => `- ${item.text}`)].join('\n'),
      ids: included.self.map((item) => item.id).filter((id) => id !== undefined),
    })
  }
  if (parts.length === 0) return { text: '', sections: [], stats }
  // v2.3.5：有内容注入时才附「当前角色」行（空注入保持旧行为：返回空串）。
  if (characterLine.length > 0) parts.push({ kind: 'character', text: characterLine, ids: [] })
  // v2.3.6（P0.6）：能力档位行（只改说明深度，不改变"给不给"）。
  if (normalizedCompetenceText.length > 0) parts.push({ kind: 'competence', text: normalizedCompetenceText, ids: [] })
  // v2.3.7（P2）：即时体验约束行（只说这些标签，不新增情绪词；默认关闭时不注入）。
  if (normalizedFeltText.length > 0) parts.push({ kind: 'felt', text: normalizedFeltText, ids: [] })
  // v2.3.4（P0a）：元认知 —— 只有「真正被注入的低置信或推测事实」才加一句短约束；
  // 因为随段丢弃动态变化，所以放到 renderParts 里按当前 parts 现算。
  const needsUncertainHint = () => {
    for (const part of parts) {
      if (part.kind !== 'user' && part.kind !== 'self') continue
      for (const id of part.ids) {
        const info = factExplain.get(id)
        if (info === undefined) continue
        if ((typeof info.conf === 'number' && info.conf < LOW_CONF_THRESHOLD) || info.sourceKind === 'inferred') {
          return true
        }
      }
    }
    return false
  }
  const renderParts = () => {
    const hint = needsUncertainHint() ? UNCERTAIN_HINT : ''
    return [...parts.map((part) => part.text), ...(hint.length > 0 ? [hint] : []), PROMPT_HINT].join('\n\n')
  }
  // 丢弃顺序：self → user → work → cognitive（实体段最后，且只能按整行裁）。
  // v3.5.2：cognitive 进了预算预留，极端情况下也要能整段丢，保证总长不超 maxChars。
  for (const kind of ['self', 'user', 'work', 'cognitive']) {
    if (renderParts().length <= maxChars) break
    const index = parts.findIndex((part) => part.kind === kind)
    if (index >= 0) parts.splice(index, 1)
  }
  while (renderParts().length > maxChars) {
    const entityPart = parts.find((part) => part.kind === 'entity')
    if (entityPart === undefined) break
    const rows = entityPart.text.split('\n')
    if (rows.length <= 1) {
      parts.splice(parts.indexOf(entityPart), 1)
      break
    }
    entityPart.text = rows.slice(0, -1).join('\n')
  }
  // 极端预算下只剩 U 层 + 角色行：U 层按整行裁（标题保留），绝不字符级切半句。
  while (renderParts().length > maxChars) {
    const profilePart = parts.find((part) => part.kind === 'profile')
    if (profilePart === undefined) break
    const rows = profilePart.text.split('\n')
    if (rows.length <= 1) break
    profilePart.text = rows.slice(0, -1).join('\n')
  }
  if (parts.length === 0) return { text: '', sections: [], stats }

  const text = renderParts()
  const injectedIds = parts.flatMap((part) => part.ids)
  const keptWork = parts.some((part) => part.kind === 'work') ? workItems : []
  stats.chars = text.length
  stats.workingMemory.count = keptWork.length
  stats.workingMemory.ids = injectedIds
  stats.workingMemory.chars = keptWork.reduce((total, item) => total + item.text.length + 3, 0)
  // 来源元数据：episode 给 turnIds 指针，旧对话给 turn id / sessionId / seq / 时间——
  // 需要原文时调用 brainMemory.fetchTurn(id) / fetchRange(sessionId, from, to) 精确取回。
  const includedSet = new Set(injectedIds)
  stats.workingMemory.sources = sources.filter(
    (source) => includedSet.has(`ep:${source.id}`) || includedSet.has(`turn:${source.id}`),
  )
  stats.recalls.count = keptWork.length
  // 记录本轮真正注入过的记忆：下一轮起按冷却窗口抑制重复注入（预览时不写）。
  const round = state.round
  if (advanceState) for (const id of injectedIds) state.seen.set(id, { round })

  // v2.3.4（P0a）：本轮注入的事实 id（供下一轮确认/否定计数）+ explain 明细
  //（facts 与召回原文都给，缺分项/置信的用 null）。
  const factIds = []
  for (const part of parts) {
    if (part.kind !== 'user' && part.kind !== 'self') continue
    for (const id of part.ids) {
      const info = factExplain.get(id)
      if (info === undefined || factIds.includes(info.id)) continue
      factIds.push(info.id)
    }
  }
  const explainItems = factIds
    .map((id) => [...factExplain.values()].find((info) => info.id === id))
    .filter((info) => info !== undefined)
  for (const source of stats.workingMemory.sources ?? []) {
    explainItems.push({
      id: source.id,
      kind: source.kind,
      score: Number.isFinite(Number(source.score)) ? Number(source.score) : null,
      components: source.components ?? null,
      conf: null,
      sourceKind: null,
    })
  }
  stats.injectedFactIds = factIds
  stats.explain = explainItems
  // v2.3.7：access shadow —— 对**本轮已选中的**条目补充 access 分项、对比与 wouldDrop。
  // 只写 stats / 日志，不改注入内容、顺序与配额（active 模式下顺序已在候选阶段换过）。
  if (accessMode !== 'legacy' && accessItems.length > 0) {
    const items = []
    for (const item of explainItems) {
      const info = accessOf.get(`${item.kind}:${item.id}`)
      if (info === undefined) {
        items.push({ ...item, access: null, accessParts: null, legacyScore: item.score, exposure: null })
        continue
      }
      const enriched = {
        ...item,
        access: round3(info.access),
        accessParts: info.parts,
        legacyScore: round3(info.legacyScore),
        exposure: info.exposure,
        ageDays: round1(info.ageDays),
        penalty: round3(info.penalty),
        accessFinal: round3(info.final),
      }
      item.access = enriched.access
      item.accessParts = info.parts
      item.legacyScore = enriched.legacyScore
      item.accessFinal = enriched.accessFinal
      items.push(enriched)
    }
    const kinds = ['episode', 'fact', 'turn']
    const compare = {}
    const wouldDrop = {}
    const quotaLimits = {
      episode: recallLimit,
      fact: factLimit,
      turn: turnRecallLimit,
    }
    for (const kind of kinds) {
      const typed = items.filter((item) => item.kind === kind)
      const legacyTop = typed.map((item) => `${kind}:${item.id}`)
      const accessTop = [...typed]
        .sort((left, right) => (right.accessFinal ?? -1) - (left.accessFinal ?? -1))
        .map((item) => `${kind}:${item.id}`)
      compare[kind] = shadowCompare(legacyTop, accessTop)
      const picked = quotaPick(
        typed.map((item) => ({
          id: `${kind}:${item.id}`,
          kind,
          score: item.accessFinal ?? 0,
        })),
        { [kind]: quotaLimits[kind] ?? DEFAULT_QUOTA[kind] },
      )
      const pickedIds = new Set(picked.picked.map((entry) => entry.item.id))
      wouldDrop[kind] = legacyTop.filter((id) => !pickedIds.has(id))
    }
    compare.all = shadowCompare(
      items.map((item) => `${item.kind}:${item.id}`),
      [...items]
        .sort((left, right) => (right.accessFinal ?? -1) - (left.accessFinal ?? -1))
        .map((item) => `${item.kind}:${item.id}`),
    )
    stats.access = {
      mode: accessMode,
      // v2.3.8：配置里写的是哪一档（`auto` 时 mode 已是决议后的 shadow/active）。
      configuredMode: configuredAccess,
      auto: configuredAccess === 'auto',
      // 排序是否真的换了（shadow 恒 false；active 为 true）。
      reordered: accessMode === 'active',
      exposureAvailable: exposureState.available === true,
      items,
      compare,
      wouldDrop,
      quotas: quotaLimits,
    }
  }
  return { text, sections: parts.map((part) => part.text), stats }
}

/**
 * 创建上下文整理层服务（`brainContext`）。
 * @param {object} options 依赖。
 * @param {import('@deepseek-ai/cordis').Context} options.ctx Host 上下文。
 * @param {Readonly<import('./config.js').DEFAULT_CONTEXT_CONFIG>} options.config 归一化配置。
 * @param {(event: string, data?: Record<string, unknown>) => void} options.log 日志。
 */
export function createContextService({ ctx, config, log }) {
  const instanceId = `ctx-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
  let registered = false
  /** v2.2.0 域角色段是否已注册（与 context 段独立）。 */
  let roleRegistered = false
  /** v2.2.0 角色段（"我是谁"）是否已注册。 */
  let characterRegistered = false
  /** 最近用户消息（sessionId → 最近 3 条文本），用于工作记忆检索。 */
  const recentUserBySession = new Map()
  /**
   * v2.5.0（Phase 1）：注入冷却状态**按会话隔离**。
   * 旧实现是模块级单例：A 的注入会让 B 的记忆被冷却压制（并发串味）。
   */
  const recallStates = new Map()
  /** 最近注入的工作记忆（sessionId → 统计；供 /brain 与 snapshot 观测）。 */
  const lastRecallBySession = new Map()
  const OBSERVATION_MAX_SESSIONS = 128
  const emptyRecall = () => ({ count: 0, chars: 0, ids: [], sources: [], queryChars: 0, at: null })
  /** v2.5.0：冷却状态键 = 会话 + 角色（同一会话切角色不继承旧角色的冷却）。 */
  function observationKey(sessionId, characterId) {
    return `${typeof sessionId === 'string' ? sessionId : ''}\u0000${typeof characterId === 'string' ? characterId : ''}`
  }
  /** 按会话+角色取冷却状态（懒创建 + 上限淘汰最旧）。 */
  function recallStateFor(sessionId, characterId = '') {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return { round: 0, seen: new Map() }
    const key = observationKey(sessionId, characterId)
    if (!recallStates.has(key)) {
      recallStates.set(key, { round: 0, seen: new Map() })
      while (recallStates.size > OBSERVATION_MAX_SESSIONS) {
        const oldest = recallStates.keys().next().value
        if (oldest === undefined) break
        recallStates.delete(oldest)
      }
    }
    return recallStates.get(key)
  }
  /** 按会话读最近注入统计；没有会话时返回空统计（不再回退"最近一次"）。 */
  function lastRecallOf(sessionId, characterId = '') {
    const key = observationKey(sessionId, characterId)
    const value = key.length > 0 ? lastRecallBySession.get(key) : undefined
    return value ?? emptyRecall()
  }
  function rememberRecall(sessionId, characterId, stats) {
    const key = observationKey(sessionId, characterId)
    if (key.length === 0) return
    lastRecallBySession.set(key, stats)
    while (lastRecallBySession.size > OBSERVATION_MAX_SESSIONS) {
      const oldest = lastRecallBySession.keys().next().value
      if (oldest === undefined) break
      lastRecallBySession.delete(oldest)
    }
  }
  /** v2.1.0：上一轮注入、等待归因的片段（sessionId → {items, at, assistantText}）。 */
  const pendingInjections = new Map()
  /** llm judge 单轮最多 1 次（并发保护）。 */
  let judgeInFlight = false
  /** 后台消化器（由插件入口挂上；没有时 /brain consolidate 给中文原因）。 */
  let consolidator = null
  /** 归档器（由插件入口挂上；没有时 /brain archive 状态显示不可用）。 */
  let archiver = null
  /**
   * v2.3.8：access `auto` 模式的运行态。
   * - `stats`：从 meta 懒加载的 shadow 统计（null = 还没读）；
   * - `sessions`：已切到 active 的会话（`auto` 先按会话生效，符合"首轮先仅在本会话生效"）；
   * - `switchedAt` / `switchedSessionId`：首次切换的时间与会话（`/brain access` 展示用）。
   */
  const accessAuto = { stats: new Map(), sessions: new Map(), switchedAt: null, switchedSessionId: null, switchedCharacterId: null }

  /** v3.11.3（任务书 P1）：access 自动切换/统计按角色作用域；self 沿用旧 key 兼容迁移，其它角色独立 key。 */
  function accessScopeOf(characterId) {
    return typeof characterId === 'string' ? characterId.trim() : ''
  }

  function accessShadowStatsKey(characterId) {
    const scope = accessScopeOf(characterId)
    return scope.length === 0 || scope === 'self'
      ? ACCESS_SHADOW_STATS_KEY
      : `${ACCESS_SHADOW_STATS_KEY}:${encodeURIComponent(scope)}`
  }

  function accessSessionKey(sessionId, characterId) {
    return `${accessScopeOf(characterId)}\u0000${typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : '(unknown)'}`
  }

  /** 当前配置下要参与 ready 判定的类型（配额为 0 的类型豁免）。 */
  function accessRequiredKinds() {
    const kinds = []
    if (Number(config?.recallLimit ?? 0) > 0) kinds.push('episode')
    if (Number(config?.factLimit ?? 0) > 0) kinds.push('fact')
    if (Number(config?.turnRecallLimit ?? 0) > 0) kinds.push('turn')
    return kinds
  }

  /** 读 shadow 统计（meta 优先；缓存到运行态；失败按空统计，不写库）。 */
  function loadAccessShadowStats(memory, characterId = '') {
    const scope = accessScopeOf(characterId)
    if (accessAuto.stats.has(scope)) return accessAuto.stats.get(scope)
    let raw
    try {
      raw = memory && typeof memory.metaGet === 'function' ? memory.metaGet(accessShadowStatsKey(scope)) : undefined
    } catch {
      raw = undefined
    }
    let parsed
    if (typeof raw === 'string' && raw.length > 0) {
      try {
        parsed = JSON.parse(raw)
      } catch {
        parsed = undefined
      }
    }
    const stats = normalizeShadowStats(parsed)
    accessAuto.stats.set(scope, stats)
    return stats
  }

  /** 落库 shadow 统计（best-effort；失败只写日志，不影响注入）。 */
  function saveAccessShadowStats(memory, stats, characterId = '') {
    const scope = accessScopeOf(characterId)
    accessAuto.stats.set(scope, stats)
    try {
      if (memory && typeof memory.metaSet === 'function') {
        memory.metaSet(accessShadowStatsKey(scope), JSON.stringify(stats))
      }
    } catch (error) {
      try {
        log('access-shadow-stats-failed', { message: error?.message ?? String(error) })
      } catch {
        /* 静默 */
      }
    }
  }

  /** 配置里的原始 access 模式（`auto` 时用于观测/命令，区别于决议后的 effective）。 */
  function configuredAccessMode() {
    const value = typeof config?.accessScoring === 'string' ? config.accessScoring : 'shadow'
    return ['legacy', 'shadow', 'auto', 'active'].includes(value) ? value : 'shadow'
  }

  /**
   * 决议本轮实际 access 模式（v2.3.8）：
   * - 非 `auto` 直接返回配置值；
   * - `auto`：已切过 → active；否则读统计、ready 就**本会话**切 active 并写 `access-auto-switched`。
   */
  function effectiveAccessMode(memory, sessionId, characterId = '') {
    const configured = configuredAccessMode()
    if (configured !== 'auto') {
      return ['legacy', 'shadow', 'active'].includes(configured) ? configured : 'shadow'
    }
    const scope = accessScopeOf(characterId)
    const sid = typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : '(unknown)'
    const key = accessSessionKey(sid, scope)
    if (accessAuto.sessions.has(key)) return 'active'
    try {
      const stats = loadAccessShadowStats(memory, scope)
      const decision = resolveAccessMode({
        configured,
        autoActive: false,
        stats,
        requiredKinds: accessRequiredKinds(),
      })
      if (!decision.ready) return 'shadow'
      accessAuto.sessions.set(key, { sessionId: sid, characterId: scope })
      if (accessAuto.switchedAt === null) {
        accessAuto.switchedAt = new Date().toISOString()
        accessAuto.switchedSessionId = sid
        accessAuto.switchedCharacterId = scope
      }
      try {
        log('access-auto-switched', {
          instanceId,
          sessionId: sid,
          characterId: scope || null,
          mode: 'active',
          // 样本量/均值的证据快照（判据见 /brain access 与设计文档 §5）。
          kinds: Object.fromEntries(
            Object.entries(decision.readiness.kinds ?? {}).map(([kind, summary]) => [
              kind,
              {
                rounds: summary.rounds,
                samples: summary.samples,
                overlapRate: round3(summary.overlapRate),
                top1Same: round3(summary.top1Same),
              },
            ]),
          ),
          switchedAt: accessAuto.switchedAt,
        })
      } catch {
        /* 日志失败不影响切换 */
      }
      return 'active'
    } catch (error) {
      try {
        log('access-auto-failed', { message: error?.message ?? String(error) })
      } catch {
        /* 静默 */
      }
      return 'shadow'
    }
  }

  /**
   * 一轮 assemble/sectionText 之后：累积 shadow 统计（v2.3.8）。
   * 只在 shadow 模式（含 auto 尚未切换时）累积；active 后继续写 compare 日志但不污染判据样本。
   */
  function noteAccessShadowStats(memory, result, characterId = '') {
    const access = result?.stats?.access
    if (access === undefined || access === null || access.mode !== 'shadow') return
    const items = Array.isArray(access.items) ? access.items : []
    const required = accessRequiredKinds()
    if (required.length === 0) return
    try {
      const scope = accessScopeOf(characterId)
      let stats = loadAccessShadowStats(memory, scope)
      for (const kind of required) {
        const typed = items.filter((item) => item.kind === kind)
        if (typed.length === 0) continue
        stats = recordShadowObservation(stats, {
          kind,
          overlapRate: access.compare?.[kind]?.overlapRate ?? 0,
          top1Same: access.compare?.[kind]?.top1Same === true,
          sampleCount: typed.length,
          wouldDropCount: Array.isArray(access.wouldDrop?.[kind]) ? access.wouldDrop[kind].length : 0,
        })
      }
      saveAccessShadowStats(memory, stats, scope)
    } catch (error) {
      try {
        log('access-shadow-stats-failed', { message: error?.message ?? String(error) })
      } catch {
        /* 静默 */
      }
    }
  }

  /** `access-shadow-error` 也要计入"无 error"判据。 */
  function noteAccessShadowError(memory, characterId = '') {
    try {
      const scope = accessScopeOf(characterId)
      const stats = recordShadowError(loadAccessShadowStats(memory, scope))
      saveAccessShadowStats(memory, stats, scope)
    } catch {
      /* 静默 */
    }
  }

  /** `/brain access` 与 snapshot 用的状态（带 ready 判定原因）。 */
  function accessAutoStatus(memory, characterId = '') {
    const configured = typeof config?.accessScoring === 'string' ? config.accessScoring : 'shadow'
    const scope = accessScopeOf(characterId)
    const stats = loadAccessShadowStats(memory, scope)
    const required = accessRequiredKinds()
    const report = shadowStatsReport(stats, { requiredKinds: required })
    const activeSessions = [...accessAuto.sessions.values()].filter((item) => item.characterId === scope).length
    const active = activeSessions > 0
    return {
      configured,
      effective: configured === 'auto' ? (active ? 'active' : 'shadow') : configured,
      autoActive: configured === 'auto' && active,
      switchedAt: accessAuto.switchedAt,
      switchedSessionId: accessAuto.switchedSessionId,
      activeSessions,
      requiredKinds: required,
      ready: report.ready,
      reasons: report.reasons,
      errors: report.errors,
      criteria: report.criteria,
      kinds: report.kinds,
    }
  }

  /** `/brain access reset`：清空统计与 auto 切换态（回退到 shadow 观察期）。 */
  function clearAccessAuto(memory, characterId) {
    const hasScope = typeof characterId === 'string' && characterId.trim().length > 0
    if (hasScope) {
      const scope = accessScopeOf(characterId)
      accessAuto.stats.set(scope, normalizeShadowStats(undefined))
      for (const [key, item] of [...accessAuto.sessions]) {
        if (item.characterId === scope) accessAuto.sessions.delete(key)
      }
      try {
        if (memory && typeof memory.metaSet === 'function') memory.metaSet(accessShadowStatsKey(scope), '')
      } catch {
        /* 落库失败也把内存态清掉 */
      }
    } else {
      // 兼容旧 API：无 characterId 时清空全部角色作用域。
      const scopes = new Set([...accessAuto.stats.keys(), ...[...accessAuto.sessions.values()].map((item) => item.characterId)])
      accessAuto.stats.clear()
      accessAuto.sessions.clear()
      for (const scope of scopes) {
        try {
          if (memory && typeof memory.metaSet === 'function') memory.metaSet(accessShadowStatsKey(scope), '')
        } catch {
          /* ignore */
        }
      }
      accessAuto.switchedAt = null
      accessAuto.switchedSessionId = null
      accessAuto.switchedCharacterId = null
    }
    return true
  }

  /** 记录一条用户消息（只用于检索，不落任何会话数据）。 */
  function rememberUserText(sessionId, text, at, characterId = '') {
    const value = String(text ?? '').trim()
    if (value.length === 0) return
    const sid = typeof sessionId === 'string' ? sessionId : ''
    const cid = typeof characterId === 'string' ? characterId : ''
    // v2.5.1（P1/P2-4）：临时用户文本按会话+角色隔离；无角色不记录。
    if (sid.length === 0 || cid.length === 0) return
    const key = observationKey(sid, cid)
    const list = recentUserBySession.get(key) ?? []
    list.push(value)
    while (list.length > 3) list.shift()
    recentUserBySession.set(key, list)
  }

  /** 上一轮用户文本（遗忘信号补充主题词用）。 */
  function previousUserText(sessionId, characterId = '') {
    const sid = typeof sessionId === 'string' ? sessionId : ''
    const cid = typeof characterId === 'string' ? characterId : ''
    if (sid.length === 0 || cid.length === 0) return ''
    const list = recentUserBySession.get(observationKey(sid, cid))
    return Array.isArray(list) && list.length > 0 ? list[list.length - 1] : ''
  }

  /**
   * v2.1.0：记录本轮注入（只记注入计数 + 留待下一轮归因）。
   * @param {object} memory brainMemory。
   * @param {string} sessionId 当前会话。
   * @param {object} result buildContextText 的返回值。
   */
  function noteInjection(memory, sessionId, result, characterId = '') {
    const sources = Array.isArray(result?.stats?.workingMemory?.sources) ? result.stats.workingMemory.sources : []
    if (sources.length === 0) return
    // v2.5.0：没有会话就不记录归因（不再借用"最近活动会话"）。
    const key = typeof sessionId === 'string' ? sessionId : ''
    try {
      if (memory && typeof memory.recordRecallInjection === 'function') memory.recordRecallInjection(sources, characterId)
    } catch (error) {
      log('recall-injection-failed', { message: error?.message ?? String(error) })
    }
    if (key.length > 0) {
      pendingInjections.set(observationKey(key, characterId), {
        items: sources,
        at: Date.now(),
        assistantText: '',
        characterId: typeof characterId === 'string' ? characterId : '',
      })
    }
  }

  /** 把 rule 归因 + （可选）judge 结果应用掉。 */
  function applyAttribution(memory, items, attribution, sessionId, characterId = '') {
    try {
      memory.applyRecallAttribution({ items, attribution }, characterId)
      if (
        Array.isArray(attribution.missedTopicTerms) &&
        attribution.missedTopicTerms.length > 0 &&
        recallLearningEnabled(memory)
      ) {
        memory.recordRecallMiss({
          sessionId,
          characterId,
          at: new Date().toISOString(),
          terms: attribution.missedTopicTerms,
          sourceText: 'judge-missed-topic',
        })
      }
    } catch (error) {
      log('recall-attribution-failed', { message: error?.message ?? String(error) })
    }
  }

  /**
   * 下一轮用户消息到达时，给上一轮注入做归因。
   * rule 同步；llm 模式最多 1 次异步 judge（失败退回 rule）。
   */
  function finalizeInjection(memory, sessionId, nextUserText) {
    const key = typeof sessionId === 'string' ? sessionId : ''
    if (key.length === 0) return
    // v2.5.0：归因也按会话+角色定位；同一会话切角色后，旧角色的待归因直接丢弃（不继承）。
    let characterId = ''
    try {
      if (memory && typeof memory.characterForSession === 'function') {
        characterId = memory.characterForSession(key) ?? ''
      }
    } catch {
      characterId = ''
    }
    const injectionKey = observationKey(key, characterId)
    const pending = pendingInjections.get(injectionKey)
    if (pending === undefined) return
    pendingInjections.delete(injectionKey)
    if (pending.characterId !== undefined && pending.characterId !== characterId) return
    const info = memory && typeof memory.recallLearning === 'function' ? memory.recallLearning() : { enabled: false }
    if (info.enabled !== true) return
    const items = pending.items
    const attribution = attributeUse({
      injectedItems: items,
      assistantText: pending.assistantText,
      nextUserText,
      mode: info.mode,
    })
    if (info.mode !== 'llm' || judgeInFlight) {
      applyAttribution(memory, items, attribution, key, characterId)
      return
    }
    judgeInFlight = true
    judgeAttribution({ ctx, items, assistantText: pending.assistantText, nextUserText })
      .then((judged) => {
        if (judged !== undefined && judged !== null) {
          const scores = { ...attribution.scores }
          for (const id of judged.usedIds) scores[id] = 1
          for (const id of judged.ignoredIds) scores[id] = 0
          attribution.usedIds = [...new Set([...attribution.usedIds, ...judged.usedIds])]
          attribution.echoIds = attribution.echoIds.filter((id) => !judged.usedIds.includes(id))
          attribution.ignoredIds = [...new Set([...attribution.ignoredIds, ...judged.ignoredIds])].filter(
            (id) => !attribution.usedIds.includes(id),
          )
          attribution.scores = scores
          attribution.missedTopicTerms = judged.missedTopicTerms
        }
        applyAttribution(memory, items, attribution, key, characterId)
      })
      .catch((error) => {
        log('recall-judge-failed', { message: error?.message ?? String(error) })
        applyAttribution(memory, items, attribution, key, characterId)
      })
      .finally(() => {
        judgeInFlight = false
      })
  }

  /** 取本轮检索用的用户文本：优先事件跟踪，其次记忆层最近一轮（5 分钟内）。 */
  function queryTextFor(sessionId, memory, characterId = '') {
    const sid = typeof sessionId === 'string' ? sessionId : ''
    const cid = typeof characterId === 'string' ? characterId : ''
    if (sid.length === 0 || cid.length === 0) return ''
    const own = recentUserBySession.get(observationKey(sid, cid))
    if (own !== undefined && own.length > 0) return own[own.length - 1]
    // v2.5.0：只读本会话的轮次，绝不回退到"最近一条用户消息"。
    const latest =
      memory && typeof memory.recentTurns === 'function'
        ? memory.recentTurns(1, { sessionId: sid })[0]
        : undefined
    return typeof latest?.user === 'string' ? latest.user : ''
  }

  /** 取最近 1–N 轮用户文本（扩展检索词；去掉本轮那条）。N 由 recallTopicTurns 控制。 */
  function recentTextsFor(sessionId, memory, currentText, characterId = '') {
    const sid = typeof sessionId === 'string' ? sessionId : ''
    const cid = typeof characterId === 'string' ? characterId : ''
    if (sid.length === 0 || cid.length === 0) return []
    // v2.3.1：话题窗口不再写死 2，跟 config.recallTopicTurns 对齐（1..3，默认 2）。
    const topicTurns = Math.min(3, Math.max(1, Number(config.recallTopicTurns ?? 2)))
    const own = recentUserBySession.get(observationKey(sid, cid))
    if (own !== undefined && own.length > 1) {
      return own.slice(0, -1).slice(-topicTurns).filter((text) => text !== currentText)
    }
    if (memory && typeof memory.recentTurns === 'function') {
      return memory
        .recentTurns(topicTurns + 1, { sessionId: sid })
        .map((turn) => turn.user)
        .filter((text) => typeof text === 'string' && text.length > 0 && text !== currentText)
        .slice(-topicTurns)
    }
    return []
  }

  /** 召回学习是否开着（关闭时不记 miss、不写表；M 组会保证读写都短路）。 */
  function recallLearningEnabled(memory) {
    try {
      const info = memory && typeof memory.recallLearning === 'function' ? memory.recallLearning() : undefined
      return info?.enabled === true
    } catch {
      return false
    }
  }

  /** 订阅用户消息（只读事件，带回执 disposer）。 */
  function trackUserMessages() {
    if (!ctx || typeof ctx.on !== 'function') return () => {}
    let dispose
    try {
      dispose = ctx.on('session/event', (session, event) => {
        try {
          const sessionId = String(session?.id ?? session?.header?.id ?? '')
          const at = Number(event?.time) || Date.now()
          if (event?.type === 'assistant/message') {
            // 记下助手回复，等下一轮用户消息到达时再一起归因（单轮最多 1 次 judge）。
            const text = extractMessageText(event.data?.message)
            // pending 按「会话+角色」存；这里按会话前缀匹配到当前角色的那条。
            if (text.length > 0) {
              // v3.9.0（P1-01）：助手回复只更新当前角色的归因槽——旧实现按会话前缀
              // 广播给所有角色，B 的回复会污染 A 的 used/ignored 学习归因。
              const memoryForRole = layer(ctx, 'brainMemory')
              const activeCharacter =
                memoryForRole && typeof memoryForRole.characterForSession === 'function'
                  ? memoryForRole.characterForSession(sessionId) ?? ''
                  : ''
              const activeKey = `${sessionId}\u0000${activeCharacter}`
              for (const [key, pending] of pendingInjections) {
                if (activeCharacter.length > 0 && key === activeKey) pending.assistantText = text
              }
            }
            return
          }
          if (event?.type !== 'user/message') return
          const text = extractMessageText(event.data)
          if (text.length === 0 || looksSynthetic(text)) return
          if (classifyMessage(event.data, { collectSubagents: false }) !== 'user') return
          const memory = layer(ctx, 'brainMemory')
          const collectCharacter =
            memory && typeof memory.characterForSession === 'function' ? memory.characterForSession(sessionId) ?? '' : ''
          // 1) 上一轮注入的归因（用本轮 user 文本 + 上一轮 assistant 回复）。
          finalizeInjection(memory, sessionId, text)
          // 1.5) v2.3.4（P0a）：上一轮注入的事实被用户确认/否定 → conf 计数。
          //      只进置信度，不混进 used/ignored 的召回归因（v0.3 §7.1）。
          if (memory && typeof memory.observeFactFeedback === 'function') {
            try {
              // v2.5.1（P1-3）：反馈按会话+角色隔离；未绑定角色时 characterId 为空，不会误确认。
              const feedbackCharacter =
                typeof memory.characterForSession === 'function' ? memory.characterForSession(sessionId) ?? '' : ''
              memory.observeFactFeedback(text, { sessionId, characterId: feedbackCharacter })
            } catch {
              /* 反馈计数失败不影响任何流程 */
            }
          }
          // 2) 遗忘信号：记 miss 并加权相关词，下一轮召回优先（学习关闭时不落表）。
          if (memory && typeof memory.recordRecallMiss === 'function' && recallLearningEnabled(memory)) {
            const signal = detectForgetSignal(text)
            if (signal !== null) {
              const terms = forgetTopicTerms(text, previousUserText(sessionId, collectCharacter))
              if (terms.length > 0) {
                memory.recordRecallMiss({
                  sessionId,
                  characterId: collectCharacter,
                  turn: Number.isFinite(event.data?.turn) ? Number(event.data.turn) : null,
                  at: new Date(at).toISOString(),
                  terms,
                  sourceText: signal,
                })
              }
            }
          }
          rememberUserText(sessionId, text, at, collectCharacter)
        } catch {
          /* 跟踪失败不影响任何流程 */
        }
      })
    } catch (error) {
      log('user-track-failed', { instanceId, message: error?.message ?? String(error) })
      return () => {}
    }
    return () => {
      try {
        dispose?.()
      } catch {
        /* 注销失败忽略 */
      }
    }
  }

  /**
   * v2.3.5（P0.5）：取当前会话的角色 / U 层可注入字段。
   * 任何一层不可用都静默降级（空角色 = 旧行为）。
   */
  function characterContextFor(sessionId, memory) {
    let characterId = ''
    let userProfile = []
    let boundary
    try {
      if (memory && typeof memory.boundaryFor === 'function') {
        // v2.5.0（Phase 1）：统一走边界；denied 时 characterId 为空，记忆层不注入。
        boundary = memory.boundaryFor(typeof sessionId === 'string' ? sessionId : '')
        const result = boundaryResult(boundary)
        characterId = result.allowed ? result.characterId : ''
      } else if (
        memory &&
        typeof memory.characterOf === 'function' &&
        typeof sessionId === 'string' &&
        sessionId.length > 0
      ) {
        characterId = memory.characterOf(sessionId) || ''
      }
      if (memory && typeof memory.userProfileForPrompt === 'function') {
        userProfile = memory.userProfileForPrompt() ?? []
      }
    } catch {
      /* 角色/U 层不可用不影响注入 */
    }
    return { characterId, userProfile, boundary }
  }

  /**
   * v2.3.6（P0.6）：能力档位行 + 命中硬安全时的"必须提示"约束。
   *
   * 域取域角色的 `domain`（没配就用 `title`，再退 `general`）；规则/红线来自同一份域角色配置。
   * **硬安全与能力档位无关**：即使没有配置能力档案，U 层的过敏/禁忌也照样参与评估。
   */
  function competenceContextFor(memory, sessionId, userText) {
    const role = config?.role ?? {}
    const configuredDomain = typeof role.domain === 'string' && role.domain.trim().length > 0
      ? role.domain.trim()
      : typeof role.title === 'string' && role.title.trim().length > 0
        ? role.title.trim()
        : ''
    const domain = configuredDomain.length > 0 ? configuredDomain : 'general'
    let turn
    try {
      if (memory && typeof memory.recentTurns === 'function' && typeof sessionId === 'string' && sessionId.length > 0) {
        const latest = memory.recentTurns(1, { sessionId })[0]
        turn = Number.isFinite(latest?.turn) ? latest.turn : Number.isFinite(latest?.seq) ? latest.seq : undefined
      }
    } catch {
      turn = undefined
    }
    try {
      if (memory && typeof memory.competencePromptLines === 'function') {
        const info = memory.competencePromptLines({
          domain,
          text: userText,
          rules: Array.isArray(role.rules) ? role.rules : [],
          redlines: Array.isArray(role.redlines) ? role.redlines : [],
          sessionId,
          turn,
        })
        // 只有配置了域角色、或已有能力档案（声明/证据）时才显示档位行，避免无配置时的噪音。
        const record = typeof memory.competenceOf === 'function' ? memory.competenceOf(domain) : undefined
        const showLine = configuredDomain.length > 0 || record?.declared !== null || record?.hasRecord === true
        return {
          competenceText: showLine ? info.line : '',
          hardSafetyText: info.hardSafetyLine,
          guardrail: info.result ?? null,
        }
      }
    } catch (error) {
      log('competence-context-failed', { message: error?.message ?? String(error) })
    }
    return { competenceText: '', hardSafetyText: '', guardrail: null }
  }

  /**
   * v2.3.7（P2）：即时体验 X —— 每轮 felt 标签 + 注入约束行 + 稀疏落库。
   *
   * 默认关闭（`feltEnabled:false`）：关闭时返回空串、不写表（零影响）。
   * 信号全部来自**已有**信号：本轮用户文本的确认/否定（`detectFactFeedback`）+ 助手侧情绪。
   */
  function feltContextFor(memory, sessionId, userText, moodState) {
    if (config?.feltEnabled !== true) return { feltText: '', felt: null }
    try {
      const moodSelf = moodState?.self ?? {}
      const feedback = detectFactFeedback(userText)
      // v2.3.8：阈值来自 config.feltThresholds（默认 = v2.3.7 行为）。
      const feltThresholds = normalizeFeltThresholds(config?.feltThresholds)
      const felt = feltForTurn({
        mood: { valence: moodSelf.valence, energy: moodSelf.energy, affection: moodSelf.affection },
        userText,
        feedback,
        thresholds: feltThresholds,
      })
      const feltText = renderFeltLine(felt)
      // 稀疏落库（同会话同 turn 幂等；拿不到 turn 时不写，避免污染）。
      if (memory && typeof memory.recordExperience === 'function' && sessionId) {
        let turn
        try {
          const latest = typeof memory.recentTurns === 'function' ? memory.recentTurns(1, { sessionId })[0] : undefined
          turn = Number.isFinite(latest?.turn) ? latest.turn : Number.isFinite(latest?.seq) ? latest.seq : undefined
        } catch {
          turn = undefined
        }
        if (Number.isFinite(turn)) {
          memory.recordExperience({
            sessionId,
            turn,
            labels: felt.labels,
            at: new Date().toISOString(),
          })
        }
      }
      return { feltText, felt }
    } catch (error) {
      log('felt-context-failed', { message: error?.message ?? String(error) })
      return { feltText: '', felt: null }
    }
  }

  /** 现算一次注入文本（异常返回 ''）。 */
  /**
   * v2.3.7：写一条 `access-shadow` 日志（shadow/active 都会写；字段见 DESIGN-access-shadow.md §4.3）。
   * 失败只写 `access-shadow-error`，绝不影响注入。
   */
  function logAccessShadow(sessionId, result, startedAt, memory, characterId = '') {
    const access = result?.stats?.access
    if (access === undefined || access === null) return
    try {
      log('access-shadow', {
        instanceId,
        sessionId: sessionId ?? null,
        mode: access.mode,
        configuredMode: access.configuredMode ?? null,
        reordered: access.reordered === true,
        // 排序仍用旧分（shadow）/已换成 access（active）。
        exposureAvailable: access.exposureAvailable === true,
        items: (access.items ?? []).map((item) => ({
          id: item.id,
          kind: item.kind,
          legacy: item.legacyScore,
          access: item.access,
          final: item.accessFinal,
          exposure: item.exposure,
          ageDays: item.ageDays,
        })),
        compare: access.compare,
        wouldDrop: access.wouldDrop,
        quotas: access.quotas,
        ms: Date.now() - startedAt,
      })
    } catch (error) {
      log('access-shadow-error', { message: error?.message ?? String(error) })
      // v2.3.8：错误要计入 auto 判据（"无 error"），否则坏了还自动切。
      noteAccessShadowError(memory, characterId)
    }
  }

  function sectionText(sessionId) {
    let memory
    let mood
    let persona
    try {
      const startedAt = Date.now()
      memory = layer(ctx, 'brainMemory')
      mood = layer(ctx, 'brainMood')
      persona = layer(ctx, 'brainPersona')
      // v2.5.0：sectionText 只接受显式 sessionId（由 assembly context 传入），绝不借用最近活动会话。
      const effectiveSession = typeof sessionId === 'string' ? sessionId : ''
      // 先定边界：拒绝时连"最近用户文本"都不读（degraded 服务的 handle 可能不可用）。
      const characterCtx = characterContextFor(effectiveSession, memory)
      const boundaryDenied = characterCtx.boundary !== undefined && isDenied(characterCtx.boundary)
      if (boundaryDenied) {
        memory = undefined
        mood = undefined
        persona = undefined
      }
      const userText = queryTextFor(effectiveSession, memory, characterCtx.characterId)
      const recentUserTexts = recentTextsFor(effectiveSession, memory, userText, characterCtx.characterId)
      // v2.3.6（P0.6）：能力档位 + 硬安全（每次评估都会在 guardrail_log 留一行）。
      const competenceCtx = competenceContextFor(memory, effectiveSession, userText)
      // v2.3.7（P2）：即时体验（默认关闭 → 空串、零写表）。
      const feltCtx = feltContextFor(
        memory,
        effectiveSession,
        userText,
        typeof mood?.current === 'function' ? mood.current() : undefined,
      )
      // v2.3.8：`auto` 在这里决议成本会话的 shadow|active（首轮先仅本会话生效）。
      const accessMode = effectiveAccessMode(memory, effectiveSession, characterCtx.characterId)
      const result = buildContextText({
        config,
        memory,
        mood,
        persona,
        userText,
        recentUserTexts,
        recallState: recallStateFor(effectiveSession, characterCtx.characterId),
        sessionId: effectiveSession,
        ...characterCtx,
        competenceText: competenceCtx.competenceText,
        hardSafetyText: competenceCtx.hardSafetyText,
        feltText: feltCtx.feltText,
        accessMode,
        accessConfiguredMode: configuredAccessMode(),
      })
      noteInjection(memory, effectiveSession, result, characterCtx.characterId)
      // v2.3.8：累积 shadow 统计（供 auto 判据与 /brain access）。
      noteAccessShadowStats(memory, result, characterCtx.characterId)
      // v2.3.4（P0a）：记住本轮注入的事实 —— 下一轮用户文本命中确认/否定词时给它计数。
      if (memory && typeof memory.markFactsInjected === 'function') {
        try {
          memory.markFactsInjected(result.stats.injectedFactIds ?? [], {
            sessionId: effectiveSession,
            characterId: characterCtx.characterId,
          })
        } catch {
          /* 记录失败不影响注入 */
        }
      }
      rememberRecall(effectiveSession, characterCtx.characterId, {
        count: result.stats.workingMemory.count,
        chars: result.stats.workingMemory.chars,
        ids: result.stats.workingMemory.ids,
        sources: result.stats.workingMemory.sources ?? [],
        queryChars: result.stats.workingMemory.queryChars,
        at: new Date().toISOString(),
      })
      // v2.3.7：access shadow/active 日志（每次组装一条；shadow 不改注入）。
      logAccessShadow(effectiveSession, result, startedAt, memory, characterCtx.characterId)
      if (config?.debugSection) {
        // v2.3.4（P0a）：可解释日志 —— 每条注入的 fact/召回原文都带 id/kind/score(或分项)/conf/sourceKind。
        log('recall-explain', {
          instanceId,
          sessionId: effectiveSession ?? null,
          character: result.stats.character ?? null,
          // v2.3.6（P0.6）：这一轮按什么能力档位、命中哪些硬检查、要不要确认。
          competence: competenceCtx.guardrail === null
            ? null
            : {
                domain: competenceCtx.guardrail.domain,
                level: competenceCtx.guardrail.level,
                tier: competenceCtx.guardrail.tier,
                requiresConfirm: competenceCtx.guardrail.requiresConfirm,
                hardChecks: competenceCtx.guardrail.hardChecks,
              },
          items: result.stats.explain ?? [],
          hint: result.text.includes('没把握/是猜的'),
        })
        log('section-text', {
          instanceId,
          chars: result.text.length,
          sections: result.sections.length,
          layers: { memory: Boolean(memory), mood: Boolean(mood), persona: Boolean(persona) },
          latestUserChars: userText.length,
          workingMemory: lastRecallOf(effectiveSession, characterCtx.characterId),
          stats: result.stats,
        })
      }
      return result.text
    } catch (error) {
      try {
        log('context-text-failed', {
          instanceId,
          message: error?.message ?? String(error),
          layers: { memory: Boolean(memory), mood: Boolean(mood), persona: Boolean(persona) },
        })
      } catch {
        /* 连日志都失败就彻底静默 */
      }
      return ''
    }
  }

  /** 组装一次完整上下文（供其它插件 / 命令 / 测试使用）。 */
  function assemble(input = {}) {
    const startedAt = Date.now()
    let memory = layer(ctx, 'brainMemory')
    let mood = layer(ctx, 'brainMood')
    let persona = layer(ctx, 'brainPersona')
    const sessionId = typeof input.sessionId === 'string' ? input.sessionId : undefined
    // v2.3.1：预览传 advanceState:false —— 不动冷却状态、不记「已注入」。
    const advanceState = input.advanceState !== false
    const characterCtx = characterContextFor(sessionId, memory)
    const userText =
      typeof input.userText === 'string' && input.userText.length > 0
        ? input.userText
        : queryTextFor(sessionId, memory, characterCtx.characterId)
    const recentUserTexts = Array.isArray(input.recentUserTexts)
      ? input.recentUserTexts
      : recentTextsFor(sessionId, memory, userText, characterCtx.characterId)
    // v2.5.0（Phase 1）：拒绝边界时预览/组装也不读任何角色层。
    if (characterCtx.boundary !== undefined && isDenied(characterCtx.boundary)) {
      memory = undefined
      mood = undefined
      persona = undefined
    }
    // v2.3.8：`auto` 决议（assemble 与 sectionText 用同一套状态/判据）。
    const accessMode = effectiveAccessMode(memory, sessionId, characterCtx.characterId)
    const result = buildContextText({
      config,
      memory,
      mood,
      persona,
      userText,
      recentUserTexts,
      recallState:
        advanceState === true
          ? recallStateFor(sessionId, characterCtx.characterId)
          : typeof sessionId === 'string' && recallStates.has(observationKey(sessionId, characterCtx.characterId))
            ? recallStates.get(observationKey(sessionId, characterCtx.characterId))
            : undefined,
      sessionId,
      advanceState,
      accessMode,
      accessConfiguredMode: configuredAccessMode(),
      ...characterCtx,
      ...(typeof input.recordId === 'string' && input.recordId.trim().length > 0
        ? { recordId: input.recordId }
        : {}),
      ...competenceContextFor(memory, sessionId, userText),
      // v2.3.7（P2）：felt 只在 feltEnabled 时注入；关闭时是空串。
      feltText: feltContextFor(memory, sessionId, userText, typeof mood?.current === 'function' ? mood.current() : undefined)
        .feltText,
    })
    // v2.3.8：预览（advanceState:false）不累积 shadow 统计——否则看一次 /brain 就污染切换判据。
    if (advanceState) noteAccessShadowStats(memory, result, characterCtx.characterId)
    if (advanceState) noteInjection(memory, sessionId, result, characterCtx.characterId)
    // v2.3.4（P0a）：只有真实注入（advanceState）才记待反馈事实；预览不污染。
    if (advanceState && memory && typeof memory.markFactsInjected === 'function') {
      try {
        memory.markFactsInjected(result.stats.injectedFactIds ?? [], {
          sessionId,
          characterId: characterCtx.characterId,
        })
      } catch {
        /* 记录失败不影响注入 */
      }
    }
    rememberRecall(sessionId, characterCtx.characterId, {
      count: result.stats.workingMemory.count,
      chars: result.stats.workingMemory.chars,
      ids: result.stats.workingMemory.ids,
      queryChars: result.stats.workingMemory.queryChars,
      at: new Date().toISOString(),
    })
    logAccessShadow(sessionId, result, startedAt, memory, characterCtx.characterId)
    return {
      systemSections: result.sections,
      text: result.text,
      stats: { ...result.stats, sessionId: sessionId ?? null, layers: result.stats.layers },
    }
  }

  /** 预览（命令 / 调试用）。 */
  function preview() {
    // v2.3.1：预览不得推进注入冷却、不得写召回学习统计（原来每看一次 `/brain`
    // 都会让下一轮真实注入被冷却压制）。
    const assembled = assemble({ advanceState: false })
    return {
      text: assembled.text,
      sections: assembled.systemSections,
      stats: assembled.stats,
      sectionName: SECTION_NAME,
      order: config.sectionOrder,
      role: {
        name: ROLE_SECTION_NAME,
        enabled: config.roleEnabled,
        registered: roleRegistered,
        order: config.roleSectionOrder,
        text: roleSectionText(),
      },
      character: {
        name: CHARACTER_SECTION_NAME,
        enabled: config.characterEnabled,
        registered: characterRegistered,
        order: config.characterSectionOrder,
        text: characterSectionText(),
      },
    }
  }

  /** 挂上后台消化器（插件入口调用；保持上下文层不直接依赖具体实现）。 */
  function attachConsolidator(instance) {
    consolidator = instance
  }

  /** 挂上归档器（插件入口调用）。 */
  function attachArchiver(instance) {
    archiver = instance
  }

  /** 归档器统计（/brain 与 snapshot 用）。 */
  function archiveStats() {
    return archiver && typeof archiver.stats === 'function' ? archiver.stats() : null
  }

  /**
   * 立即整理一个会话（只触发后台消化，不写会话、不压缩）。
   * @param {string} sessionId 会话 id。
   * @returns {Promise<{ok: boolean, reason?: string, turns?: number, episodeId?: string|null, error?: string}>}
   */
  async function consolidateNow(sessionId) {
    if (consolidator === null || typeof consolidator.consolidateNow !== 'function') {
      return { ok: false, reason: 'unavailable' }
    }
    return consolidator.consolidateNow(sessionId, { reason: 'manual' })
  }

  /** 最近一次工作记忆注入统计（/brain 与 snapshot 用；v2.5.0 按会话+角色取）。 */
  function lastRecallStats(sessionId = '', characterId = '') {
    const value = lastRecallOf(sessionId, characterId)
    return { ...value, ids: [...value.ids], sources: [...(value.sources ?? [])] }
  }

  /** 长期记忆 / 整理状态（失败给空值，不影响命令）。 */
  function memoryStatus() {
    try {
      const memory = layer(ctx, 'brainMemory')
      if (memory === undefined || typeof memory.counts !== 'function') return null
      return memory.counts()
    } catch {
      return null
    }
  }

  /**
   * 域角色注入文本（v2.2.0）。
   *
   * 纯静态：配置不变，文本就不变 → 适合放在动态 context 段之前，让 system prompt
   * 前缀稳定、能命中缓存。异常一律返回空串（宁可少一段，不能让组装失败）。
   */
  function roleSectionText() {
    try {
      if (!config.roleEnabled) return ''
      return buildRoleText(config.role)
    } catch (error) {
      try {
        log('role-text-failed', { instanceId, message: error?.message ?? String(error) })
      } catch {
        /* 连日志都失败就彻底静默 */
      }
      return ''
    }
  }

  /**
   * 角色段注入文本（v2.2.0，"我是谁"）。
   *
   * 内容来自 DB 里模型写出的自我定义（不是配置里的人设）；还没 bootstrap 时返回空串。
   * 定义变化很慢（攒够证据才修订），所以放在静态规范之后、动态上下文之前。
   */
  function characterSectionText(scope) {
    try {
      if (!config.characterEnabled) return ''
      const memory = layer(ctx, 'brainMemory')
      if (!memory) return ''
      // P0：角色段必须按当前会话绑定的角色读取；切换到 B 后不能继续注入 A 的“我是谁”。
      const sessionId = typeof scope?.session?.id === 'string' ? scope.session.id : typeof scope?.sessionId === 'string' ? scope.sessionId : ''
      let characterId =
        sessionId.length > 0 && typeof memory.characterForSession === 'function'
          ? memory.characterForSession(sessionId) ?? ''
          : ''
      if (!characterId && typeof memory.identityPolicyNow === 'function' && memory.identityPolicyNow() === 'self-fallback') {
        characterId = 'self'
      }
      if (!characterId) return ''
      const character = typeof memory.characterRow === 'function' ? memory.characterRow(characterId) : null
      if (!character) return ''
      return renderCharacterSection(character, { maxChars: config.characterMaxChars })
    } catch (error) {
      try {
        log('character-text-failed', { instanceId, message: error?.message ?? String(error) })
      } catch {
        /* 静默 */
      }
      return ''
    }
  }

  /**
   * 注册 system prompt 注入段。由插件入口调用；返回 disposer（未注册时返回 undefined）。
   *
   * v2.2.0 起注册**两段**：
   *   - `dsh-brain:role`（静态域角色，order 默认 90，更靠前）；
   *   - `dsh-brain:context`（每轮现算的工作记忆，order 默认 100）。
   * 静态段放前面，动态段变化时不会把稳定前缀一起打掉。
   */
  function registerPromptSection() {
    if (!config.enabled || registered) return undefined
    try {
      const systemPrompt = ctx.get('systemPrompt')
      if (!systemPrompt || typeof systemPrompt.section !== 'function') {
        log('section-skip', { reason: 'systemPrompt 不可用' })
        return undefined
      }
      const disposers = []
      const disposer = systemPrompt.section({
        name: SECTION_NAME,
        order: config.sectionOrder,
        // v2.5.0：从 assembly context 取当前会话（DSH 支持 context.session），不再用全局最近会话。
        text: (context) => sectionText(context?.session?.id ?? context?.sessionId),
      })
      disposers.push(disposer)
      registered = true
      log('section-registered', { instanceId, name: SECTION_NAME, order: config.sectionOrder, maxChars: config.maxChars })

      // v2.2.0：角色段（模型写出的自我定义，慢变）放在静态规范与动态上下文之间。
      //
      // **无条件注册**：bootstrap 发生在注册之后（第一次后台整理才写第一版）。
      // 早先版本在注册时检查「已有定义」，结果本轮永远挂不上这一段，必须重启才生效。
      // 文本回调是现算的：没定义时返回空串，不会注入空段。
      if (config.characterEnabled) {
        try {
          disposers.push(
            systemPrompt.section({
              name: CHARACTER_SECTION_NAME,
              order: config.characterSectionOrder,
              text: (scope) => characterSectionText(scope),
            }),
          )
          characterRegistered = true
          log('character-section-registered', {
            instanceId,
            name: CHARACTER_SECTION_NAME,
            order: config.characterSectionOrder,
            chars: characterSectionText().length,
          })
        } catch (error) {
          log('character-section-failed', { instanceId, message: error?.message ?? String(error) })
        }
      }

      if (config.roleEnabled) {
        const roleText = roleSectionText()
        if (roleText.length > 0) {
          try {
            disposers.push(
              systemPrompt.section({
                name: ROLE_SECTION_NAME,
                order: config.roleSectionOrder,
                text: () => roleText,
              }),
            )
            roleRegistered = true
            log('role-section-registered', {
              instanceId,
              name: ROLE_SECTION_NAME,
              order: config.roleSectionOrder,
              chars: roleText.length,
            })
          } catch (error) {
            log('role-section-failed', { instanceId, message: error?.message ?? String(error) })
          }
        } else {
          log('role-section-skip', { reason: 'role 配置为空' })
        }
      }

      return () => {
        registered = false
        roleRegistered = false
        characterRegistered = false
        log('section-disposed', { instanceId, name: SECTION_NAME })
        for (const dispose of disposers) {
          try {
            dispose?.()
          } catch {
            /* 注销失败不影响卸载 */
          }
        }
      }
    } catch (error) {
      log('section-failed', { instanceId, message: error?.message ?? String(error) })
      return undefined
    }
  }

  const service = {
    name: 'dsh-context',
    config,
    assemble,
    preview,
    registerPromptSection,
    sectionText,
    trackUserMessages,
    attachConsolidator,
    attachArchiver,
    consolidateNow,
    lastRecallStats,
    /**
     * v3.12.2（Phase 5 D5）：从 context 层组织 Phase 5 召回证据为当前上下文文本。
     * 只读召回结果；不修改长期记忆；原文与派生信息使用不同标签与来源引用。
     */
    recallEvidence(options = {}) {
      const memory = layer(ctx, 'brainMemory')
      if (!memory) return { ok: false, reason: 'memory-unavailable', evidence: [], text: '' }
      const sessionId = typeof options.sessionId === 'string' ? options.sessionId : ''
      const characterId =
        sessionId.length > 0 && typeof memory.characterForSession === 'function'
          ? memory.characterForSession(sessionId) ?? null
          : null
      if (!characterId) return { ok: false, reason: 'character-required', evidence: [], text: '' }
      const mode = options.mode === 'original' ? 'original' : 'search'
      let query = String(options.query ?? options.text ?? '').trim()
      // v3.12.6：任务变化/未显式给 query 时，可从当前工作记忆锚点重建检索线索。
      if (query.length === 0 && options.useAnchors !== false && typeof memory.recallAnchors === 'function') {
        try {
          const anchors = memory.recallAnchors({ sessionId })
          const parts = []
          for (const anchor of anchors) {
            if (anchor.kind === 'task') parts.push(typeof anchor.value === 'string' ? anchor.value : anchor.key)
            else if (anchor.kind === 'topic' || anchor.kind === 'question' || anchor.kind === 'clue') parts.push(anchor.key)
          }
          query = parts.join(' ').trim()
        } catch {
          query = ''
        }
      }
      const limit = Math.max(1, Math.min(20, Number(options.limit) || 5))
      const result = Array.isArray(options.evidence)
        ? { ok: true, evidence: options.evidence, total: options.evidence.length }
        : mode === 'original'
          ? memory.recallOriginal(query, { sessionId, limit, cursor: options.cursor })
          : memory.recallSearch({ sessionId, query, limit, cursor: options.cursor })
      if (!result?.ok) {
        return {
          ok: false,
          reason: result?.reason ?? 'no-evidence',
          evidence: [],
          text: '',
          characterId,
          nextCursor: result?.nextCursor ?? null,
          hasMore: result?.hasMore === true,
        }
      }
      const evidence = Array.isArray(result.evidence) ? result.evidence : []
      const lines = []
      for (const item of evidence) {
        if (item.kind === 'turn') {
          const sourceIds = (item.sourceTurnIds ?? [item.id]).map((id) => `[turn:${id}]`).join(' ')
          const roleTag = item.characterId ? `[character:${item.characterId}]` : ''
          lines.push(`${sourceIds}${roleTag} [原文]`)
          lines.push(`用户：${item.originalText?.user ?? item.user ?? ''}`)
          lines.push(`助手：${item.originalText?.assistant ?? item.assistant ?? ''}`)
        } else {
          const refs = (item.sourceTurnIds ?? []).map((id) => `[turn:${id}]`).join(' ')
          const roleTag = item.characterId ? `[character:${item.characterId}]` : ''
          lines.push(`[${item.kind}:${item.id}]${roleTag} [派生:${item.trust ?? 'derived-unverified'}]${refs ? ` ${refs}` : ''}`)
          lines.push(String(item.text ?? ''))
        }
      }
      // v3.12.4：组织上下文时同步记录“已召回引用”锚点（只写工作记忆锚点表，不改长期记忆）。
      if (options.updateAnchors !== false && typeof memory.recallAnchorSet === 'function') {
        for (const item of evidence) {
          if (!item || typeof item.id !== 'string' || item.id.length === 0) continue
          const key = `${item.kind ?? 'memory'}:${item.id}`
          try {
            memory.recallAnchorSet(
              'recalled_ref',
              key,
              {
                kind: item.kind ?? null,
                id: item.id,
                trust: item.trust ?? null,
                sourceTurnId: item.sourceTurnId ?? null,
                sourceEpisodeId: item.sourceEpisodeId ?? null,
              },
              {
                sessionId,
                sourceTurnId: typeof item.sourceTurnId === 'string' ? item.sourceTurnId : undefined,
                sourceEpisodeId: typeof item.sourceEpisodeId === 'string' ? item.sourceEpisodeId : undefined,
              },
            )
          } catch {
            /* 锚点更新失败不影响本轮上下文组织 */
          }
        }
      }
      return {
        ok: true,
        mode,
        characterId,
        query,
        evidence,
        text: lines.join('\n'),
        total: result.total ?? evidence.length,
        nextCursor: result.nextCursor ?? null,
        hasMore: result.hasMore === true,
      }
    },
    archiveStats,
    memoryStatus,
    /** v2.3.8：`/brain access` 与观测用的 access 自动切换状态。 */
    accessStatus(characterId = '') {
      return accessAutoStatus(layer(ctx, 'brainMemory'), characterId)
    },
    /** v2.5.0（Phase 1）：上下文层健康面。 */
    health() {
      const reasons = []
      if (!registered) reasons.push('section-not-registered')
      const memory = layer(ctx, 'brainMemory')
      if (memory !== undefined && typeof memory.health === 'function') {
        const status = memory.health().status
        if (status !== 'ok') reasons.push(`memory:${status}`)
      }
      return {
        layer: 'context',
        status: reasons.length > 0 ? 'degraded' : 'ok',
        registered,
        reasons,
      }
    },
    /** v2.3.8：`/brain access reset` —— 清空 shadow 统计与 auto 切换态。 */
    resetAccessAuto(characterId) {
      return clearAccessAuto(layer(ctx, 'brainMemory'), characterId)
    },
    snapshot() {
      const counts = memoryStatus()
      const organization = consolidator && typeof consolidator.stats === 'function' ? consolidator.stats() : null
      return {
        enabled: config.enabled,
        sectionName: SECTION_NAME,
        order: config.sectionOrder,
        maxChars: config.maxChars,
        workingMemoryMaxChars: config.workingMemoryMaxChars,
        registered,
        // v2.2.0：域角色段（静态，单独观测）。
        role: {
          name: ROLE_SECTION_NAME,
          enabled: config.roleEnabled,
          registered: roleRegistered,
          order: config.roleSectionOrder,
          chars: roleSectionText().length,
          summary: roleSummary(config.role, { enabled: config.roleEnabled, order: config.roleSectionOrder }),
        },
        // v2.2.0：角色段（模型写出的自我定义，慢变）。
        character: {
          name: CHARACTER_SECTION_NAME,
          enabled: config.characterEnabled,
          registered: characterRegistered,
          order: config.characterSectionOrder,
          chars: characterSectionText().length,
        },
        consolidated: counts?.consolidated ?? 0,
        unconsolidated: counts?.unconsolidated ?? 0,
        episodes: counts?.episodes ?? 0,
        lastConsolidateAt: counts?.lastConsolidateAt ?? null,
        workingMemory: lastRecallStats(),
        organization,
        archive: {
          enabled: config.archiveEnabled === true,
          dryRun: config.archiveDryRun !== false,
          archivedTurns: counts?.archived ?? 0,
          archives: counts?.archives ?? 0,
          stats: archiveStats(),
        },
        learning: (() => {
          const memory = layer(ctx, 'brainMemory')
          return memory && typeof memory.learningStats === 'function' ? memory.learningStats() : null
        })(),
        layers: {
          memory: Boolean(layer(ctx, 'brainMemory')),
          mood: Boolean(layer(ctx, 'brainMood')),
          persona: Boolean(layer(ctx, 'brainPersona')),
        },
      }
    },
  }
  return service
}

/** 一层不可用时的中文提示。 */
function missing(layerName) {
  return `（${layerName}层当前不可用）`
}

/**
 * `/brain access`（v2.3.8）：access shadow 统计 + 自动切换判据 + 回退。
 *
 * - `/brain access`        当前模式/判据/各类型样本与均值/是否 ready/不能切的原因；
 * - `/brain access reset`  清空统计与 auto 切换态（回到 shadow 观察期）。
 */
function accessView({ context, args, characterId = '' }) {
  if (!context || typeof context.accessStatus !== 'function') {
    return { kind: 'error', text: missing('上下文整理') }
  }
  const action = String(args?.[1] ?? '').toLowerCase()
  if (action === 'reset' || action === '重置') {
    context.resetAccessAuto(characterId)
    return { kind: 'success', text: '已清空 access shadow 统计并回到观察期（模式仍按配置；auto 会重新累计）。' }
  }
  const status = context.accessStatus(characterId)
  const pct = (value) => `${(Number(value) * 100).toFixed(1)}%`
  const modeText =
    status.configured === 'auto'
      ? status.autoActive
        ? `auto → active（已切换：${status.switchedAt ?? '—'}，会话 ${status.switchedSessionId ?? '—'}）`
        : 'auto（尚未满足判据，当前按 shadow 只量不切）'
      : `${status.configured}（当前 ${status.effective}）`
  const lines = [
    '可及性打分（access）',
    `模式：${modeText}`,
    `判据：每类型 ≥${status.criteria.minSamplesPerKind} 条 或 ≥${status.criteria.minRoundsPerKind} 轮；overlapRate ≥${status.criteria.minOverlapRate}；top1Same ≥${status.criteria.minTop1Same}；无 error（当前 ${status.errors} 次）`,
  ]
  for (const kind of ['episode', 'fact', 'turn']) {
    const item = status.kinds?.[kind]
    if (item === undefined) continue
    const flag = item.required ? (item.ready ? '✅ 就绪' : '⏳ 未就绪') : '（配额 0，豁免）'
    lines.push(
      `${kind}：样本 ${item.samples} / 轮 ${item.rounds} · overlapRate ${pct(item.overlapRate)} · top1Same ${pct(item.top1Same)} · wouldDrop ${pct(item.wouldDropRate)} ${flag}`,
    )
  }
  lines.push(status.ready ? '结论：已满足自动切换判据（配置为 auto 时下一轮起按会话切 active）。' : `结论：未就绪${status.reasons.length > 0 ? `（${status.reasons.slice(0, 4).join('；')}）` : ''}。`)
  lines.push('回退：/brain access reset 清空统计；或把 accessScoring 改回 shadow / legacy（active 下也随时可退）。')
  return { kind: 'success', text: lines.join('\n') }
}

/**
 * 构造 `/brain` 命令定义（由上下文层插件注册）。
 * @param {object} options 依赖。
 * @param {import('@deepseek-ai/cordis').Context} options.ctx Host 上下文。
 * @param {Readonly<import('./config.js').DEFAULT_CONTEXT_CONFIG>} options.config 上下文配置。
 * @param {(event: string, data?: Record<string, unknown>) => void} options.log 日志。
 * @returns {object} CommandDefinition
 */
export function buildCommandDefinition({ ctx, config, log }) {
  /** 执行一条 /brain 子命令（绝不抛出）。 */
  async function execute(invocation) {
    const rawInput = invocation?.rawInput
    const sessionId = typeof invocation?.agent?.id === 'string' ? invocation.agent.id : ''
    try {
      const args = String(rawInput ?? '').trim().toLowerCase().split(/\s+/u).filter((item) => item.length > 0)
      // v2.3.5：角色 id 可能带大小写，命令关键字用小写 args，取值用原始 rawArgs。
      const rawArgs = String(rawInput ?? '').trim().split(/\s+/u).filter((item) => item.length > 0)
      const command = args[0] ?? ''
      const memory = layer(ctx, 'brainMemory')
      const mood = layer(ctx, 'brainMood')
      const persona = layer(ctx, 'brainPersona')
      const context = layer(ctx, 'brainContext')

      if (command === '' || command === 'status') {
        return overview({ memory, mood, persona, context, config, sessionId })
      }
      // v2.5.0（Phase 1）：降级/健康面必须可见。
      if (command === 'health' || command === '健康' || command === '健康状态') {
        return healthView({ memory, mood, persona, context, sessionId })
      }
      if (command === 'memory') {
        const query = args.slice(1).join(' ').trim()
        return query.length > 0
          ? memorySearchView({ memory, query, sessionId })
          : memoryView({ memory, context, sessionId })
      }
      if (command === 'recall') {
        const query = args.slice(1).join(' ').trim()
        return recallView({ memory, context, query, sessionId })
      }
      if (command === 'learn' || command === '学习') return learningView({ memory, sessionId })
      if (command === 'mood') return moodView({ mood, memory, sessionId })
      if (command === 'persona') return personaView({ persona, memory, sessionId })
      if (command === 'profile' || command === '角色') return profileView({ config })
      if (command === 'who' || command === '我') {
        return whoView({ ctx, memory, config, log, args: args.slice(1), sessionId })
      }
      // v3.7.2（Phase 2 目录级迁移）：拆分医疗语义入口与通用实体入口。
      // `/brain patient` 只属于 medical 领域扩展：域关闭时明确拒绝，**不**退回
      // 通用实体查询，也不读 `cases` / `encounters` / `case_notes`。
      if (command === 'patient') {
        if (!medicalDomainEnabled(memory)) {
          return {
            kind: 'error',
            text: '医疗扩展未启用（domains.medical=false）：/brain patient 不可用。通用对象请用 /brain entity。',
          }
        }
        return patientView({ memory, args: args.slice(1), sessionId, medical: true })
      }
      // 通用实体入口：与域开关解耦，永远只读通用 `entities` / `entity_facts` 等核心表。
      if (command === 'entity' || command === '对象') {
        return patientView({ memory, args: args.slice(1), sessionId, medical: medicalDomainEnabled(memory) })
      }
      // v2.3.5（P0.5）：角色隔离相关命令。
      if (command === 'character' || command === 'card' || command === '角色卡') {
        const ownerId =
          typeof invocation?.ownerId === 'string'
            ? invocation.ownerId
            : typeof invocation?.userId === 'string'
              ? invocation.userId
              : typeof invocation?.agent?.ownerId === 'string'
                ? invocation.agent.ownerId
                : undefined
        return characterView({ memory, sessionId, args, rawArgs, ownerId })
      }
      if (command === 'user' || command === '用户档案') {
        return userProfileView({ memory, args, rawArgs })
      }
      // v2.3.6（P0.6）：能力档案 K（用户级）+ 三级护栏观测。
      if (command === 'competence' || command === '能力' || command === '能力档案') {
        return competenceView({ memory, config, args, rawArgs })
      }
      // v2.3.8：access 自动切换（观测 / 回退）。
      if (command === 'access' || command === '可及性') {
        const accessCharacterId =
          typeof memory?.characterForSession === 'function' ? memory.characterForSession(sessionId) ?? '' : ''
        return accessView({ context, args, characterId: accessCharacterId })
      }
      if (command === 'consolidate' || command === '整理') {
        return consolidateView({ context, sessionId })
      }
      if (command === 'reset') {
        if (!args.includes('confirm') && !args.includes('确认')) {
          return { kind: 'error', text: '重置需要确认：/brain reset confirm' }
        }
        return resetAll({ memory, mood, persona })
      }
      return {
        kind: 'error',
        text: '用法：/brain [memory|recall|learn|mood|persona|profile|who|patient|entity|character|user|competence|access|consolidate|reset confirm]',
      }
    } catch (error) {
      log('command-failed', { message: error?.message ?? String(error) })
      return { kind: 'error', text: `brain 命令执行失败：${error?.message ?? String(error)}` }
    }
  }

  return {
    name: 'brain',
    description:
      '查看/整理 DSH 助手大脑（双向记忆、情绪、人格、域角色、角色自我定义、工作记忆、召回学习、角色隔离、用户档案、能力档案与护栏、可及性打分）',
    input: {
      hint: '[memory|recall|learn|mood|persona|profile|who|patient|entity|character|user|competence|access [reset]|consolidate|reset confirm]',
    },
    handler: (invocation) => execute(invocation),
  }
}

/** `/brain consolidate`：只触发后台消化，不写会话、不压缩。 */
async function consolidateView({ context, sessionId }) {
  if (!context || typeof context.consolidateNow !== 'function') {
    return { kind: 'error', text: missing('上下文整理') }
  }
  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    return { kind: 'error', text: '拿不到当前会话 id，暂时无法整理。' }
  }
  const result = await context.consolidateNow(sessionId)
  if (result?.ok === true) {
    const pieces = [`已整理 ${result.turns ?? 0} 轮原文`]
    if (result.episodeId !== undefined && result.episodeId !== null) pieces.push('新增 1 条情节记忆')
    pieces.push('长期摘要已更新（原文无损保留，未改任何会话内容）')
    return { kind: 'success', text: `后台整理完成：${pieces.join('，')}。` }
  }
  const reasons = {
    nothing: '没有待整理的轮次（都整理过了）。',
    'not-enough': '待整理的轮次还不够，再聊几轮会自动整理。',
    busy: '这个会话正在整理中，稍后再试。',
    disabled: '后台整理已在配置里关闭（consolidateEnabled: false）。',
    'memory-unavailable': '记忆层当前不可用，无法整理。',
    disposed: '插件正在卸载，稍后再试。',
    unavailable: '整理器没有挂载（上下文层可能被单独停用）。',
    'no-session': '拿不到当前会话 id。',
  }
  const reason = reasons[result?.reason] ?? `整理没有完成（${result?.reason ?? '未知原因'}）。`
  return { kind: 'error', text: reason }
}

/** 命令视图用：按会话解析当前角色（拒绝时返回空串，不猜测）。 */
function sessionCharacterOf(memory, sessionId) {
  try {
    if (memory && typeof memory.characterForSession === 'function' && typeof sessionId === 'string') {
      return memory.characterForSession(sessionId) ?? ''
    }
  } catch {
    /* 降级为无角色 */
  }
  return ''
}

/** `/brain` 总览。 */
function overview({ memory, mood, persona, context, config, sessionId = '' }) {
  const lines = ['DSH 助手大脑']
  if (memory && typeof memory.snapshot === 'function') {
    const snapshot = memory.snapshot({ sessionId })
    const counts = snapshot.counts
    lines.push(`记忆：${counts.turns} 轮，user 侧 ${counts.facts.user} 条事实，self 侧 ${counts.facts.self} 条事实`)
    const summaries = memory.summaries({ sessionId })
    lines.push(`摘要：user ${summaries.user.text.length} 字 / self ${summaries.self.text.length} 字`)
    const parts = [
      `长期记忆：事实 ${counts.facts.user + counts.facts.self} / 情节 ${counts.episodes ?? 0} / 摘要 ${summaries.user.text.length + summaries.self.text.length} 字`,
      `上次整理：${counts.lastConsolidateAt ?? '（还没有）'}`,
    ]
    if (context && typeof context.lastRecallStats === 'function') {
      const recall = context.lastRecallStats(sessionId, sessionCharacterOf(memory, sessionId))
      parts.push(`本轮工作记忆注入：${recall.count} 条 ${recall.chars} 字`)
    }
    lines.push(parts.join(' · '))
    lines.push(
      `角色隔离：system/工具轮 ${counts.systemTurns ?? 0} 条（隔离事件 ${counts.events ?? 0}） · 召回学习：${snapshot.learning?.enabled ? `开（${snapshot.learning.mode}）` : '关'}`,
    )
    lines.push(
      `归档：${counts.archived ?? 0} 轮已从会话移除（${counts.archives ?? 0} 次，原文全存） · 开关 ${config.archiveEnabled ? '开' : '关'}${config.archiveDryRun ? ' · dryRun' : ''}`,
    )
  } else {
    lines.push(`记忆：${missing('记忆')}`)
  }
  if (mood && typeof mood.current === 'function') {
    const state = mood.current()
    lines.push(`用户情绪：${levelWord(state.user)}；助手状态：${state.self.status}`)
  } else {
    lines.push(`情绪：${missing('情绪')}`)
  }
  if (persona && typeof persona.traits === 'function') {
    lines.push(`人格：用户沟通偏好已收集，助手倾向已收集`)
  } else {
    lines.push(`人格：${missing('人格')}`)
  }
  if (context && typeof context.preview === 'function') {
    const preview = context.preview()
    lines.push(`注入：${config.enabled ? '已注册' : '已关闭'}，${preview.text.length} 字${preview.text.length > 0 ? '' : '（当前为空）'}`)
    const role = preview.role
    if (role && role.enabled) {
      lines.push(
        role.text.length > 0
          ? `域角色：${config?.role?.title || config?.role?.domain || '已配置'}（${role.text.length} 字，order ${role.order}${role.registered ? '' : '，未注册'}）`
          : '域角色：已开启但内容为空（/brain profile 看详情）',
      )
    } else {
      lines.push('域角色：未开启（roleEnabled: false）')
    }
    const self = preview.character
    if (self && self.enabled) {
      lines.push(
        self.text.length > 0
          ? `角色（我是谁）：已有定义 ${self.text.length} 字（order ${self.order}${self.registered ? '' : '，未注册'}）· /brain who 看全文`
          : '角色（我是谁）：还没有定义（等后台整理 bootstrap）· /brain who revise 可立即生成',
      )
    } else {
      lines.push('角色（我是谁）：未开启（characterEnabled: false）')
    }
  }
  lines.push(
    '明细：/brain memory | /brain mood | /brain persona | /brain profile | /brain who | /brain consolidate（立即整理一次）',
  )
  return { kind: 'success', text: lines.join('\n') }
}

/** 用文字描述一侧情绪（不暴露数值）。 */
function levelWord(state) {
  if (!state) return '未知'
  const energy = describeLevel(state.energy, { high: '精力不错', mid: '精力一般', low: '有点累' })
  const valence = describeLevel(state.valence, { high: '心情不错', mid: '心情平稳', low: '心情偏低' })
  return `${energy}，${valence}`
}

/** `/brain recall <关键词>`：召回调试（显示打分构成与原文片段）。 */
function recallView({ memory, context, query, sessionId }) {
  if (query.length === 0) return { kind: 'error', text: '用法：/brain recall <关键词>（看召回打分与原文片段）' }
  if (!memory || typeof memory.recallOriginals !== 'function') return { kind: 'error', text: missing('记忆') }
  // v2.5.1（P1-2）：无条件走边界；缺失 sessionId（undefined/null/''）同样拒绝，绝不无边界查询。
  let boundary
  try {
    boundary = typeof memory.boundaryFor === 'function' ? memory.boundaryFor(sessionId ?? '') : undefined
  } catch {
    boundary = undefined
  }
  if (boundary === undefined || !boundaryResult(boundary).allowed) {
    return { kind: 'success', text: '当前会话没有可确认的角色归属，召回调试已拒绝（fail-closed）。' }
  }
  let results = []
  try {
    results =
      memory.recallOriginals(query, {
        limit: 8,
        recentTexts: '',
        topicShiftEnabled: false,
        boundary,
      }) ?? []
  } catch (error) {
    return { kind: 'error', text: `召回失败：${error?.message ?? String(error)}` }
  }
  const lines = [`召回调试：${oneLine(query, 50)}（未开话题过滤，便于看全量候选）`]
  if (results.length === 0) {
    lines.push('没有命中任何原文；换更短的关键词试试（记忆库是全存的）。')
  }
  for (const result of results) {
    const components = result.components
    const parts = []
    if (components !== null && typeof components === 'object') {
      parts.push(`相关 ${Number(components.relevance ?? 0).toFixed(2)}`)
      if (result.kind === 'episode') parts.push(`重要 ${Number(components.salience ?? 0).toFixed(2)}`)
      parts.push(`话题 ${Number(components.topic ?? 0).toFixed(2)}`)
      parts.push(`新近 ${Number(components.recency ?? 0).toFixed(2)}`)
      parts.push(`学习词 ×${Number(result.learnedTerm ?? 1).toFixed(2)}`)
    } else {
      parts.push(`相关 ${Number(result.relevance).toFixed(2)}`)
      parts.push(`话题 ${Number(result.topicOverlap).toFixed(2)}`)
    }
    lines.push(
      `- [${recallTimeLabel(result.at)} · ${turnLabelOf(result)} · ${result.archived === 1 ? '已归档' : '在库'}] ` +
        `score ${Number(result.score).toFixed(3)}（${parts.join(' · ')}）`,
    )
    lines.push(`  "${oneLine(result.snippet, 100)}"`)
  }
  lines.push('提示：实际注入会按话题连续性过滤无关归档，并受 recallMaxChars 预算限制；学习词 ×N 为自学习 term 权重倍率。')
  return { kind: 'success', text: lines.join('\n') }
}

/** `/brain learn`：召回自学习效果（命中率 / top 学到的词 / 最近 misses / 特征权重）。 */
function learningView({ memory, sessionId = '' }) {
  if (!memory || typeof memory.learningStats !== 'function') return { kind: 'error', text: missing('记忆') }
  let stats
  try {
    const characterId =
      typeof memory.characterForSession === 'function' ? memory.characterForSession(sessionId) ?? '' : ''
    stats = memory.learningStats(characterId)
  } catch (error) {
    return { kind: 'error', text: `读取学习统计失败：${error?.message ?? String(error)}` }
  }
  const lines = ['召回学习']
  if (stats.enabled !== true) {
    lines.push('状态：已关闭（memory 配置 recallLearningEnabled: false）')
    return { kind: 'success', text: lines.join('\n') }
  }
  const items = stats.items ?? {}
  lines.push(
    `状态：开（${stats.mode === 'llm' ? 'llm judge' : 'rule 归因'}）· 跟踪 ${items.tracked ?? 0} 条 · ` +
      `注入 ${items.injected ?? 0} 次 · 命中率 ${(Number(items.hitRate ?? 0) * 100).toFixed(0)}%（used ${items.used ?? 0} / ignored ${items.ignored ?? 0}）`,
  )
  const top = Array.isArray(stats.topTerms) ? stats.topTerms : []
  if (top.length === 0) {
    lines.push('学到的词：（还没有；多聊几轮、召回被接话后会开始学）')
  } else {
    lines.push(
      `学到的词：${top
        .slice(0, 6)
        .map((entry) => `${entry.term}×${Number(entry.weight).toFixed(2)}(${entry.hits}/${entry.misses})`)
        .join(' · ')}`,
    )
  }
  const features = stats.features ?? {}
  lines.push(
    `特征权重：相关 ${Number(features.relevance ?? 1).toFixed(2)} · 重要 ${Number(features.salience ?? 1).toFixed(2)} · ` +
      `新近 ${Number(features.recency ?? 1).toFixed(2)} · 话题 ${Number(features.topic ?? 1).toFixed(2)} · 好感 ${Number(features.affection ?? 1).toFixed(2)}`,
  )
  const misses = Array.isArray(stats.recentMisses) ? stats.recentMisses : []
  if (misses.length === 0) {
    lines.push('最近的 miss：（无）')
  } else {
    lines.push('最近的 miss：')
    for (const miss of misses.slice(0, 3)) {
      lines.push(`  - [${recallTimeLabel(miss.at)}] ${miss.terms.join(' / ')}${miss.sourceText ? ` ← ${oneLine(miss.sourceText, 50)}` : ''}`)
    }
  }
  lines.push(`已记录 ${stats.misses ?? 0} 次「你忘了/不记得」信号；关闭学习：memory 配置 recallLearningEnabled: false。`)
  return { kind: 'success', text: lines.join('\n') }
}

/** `/brain health`：各层状态与降级原因（v2.5.0 Phase 1）。 */
function healthView({ memory, mood, persona, context, sessionId }) {
  const lines = ['大脑健康']
  const layerLine = (health, fallback = 'unavailable') => {
    if (health === undefined || health === null) return `${fallback}（未提供）`
    const reasons = Array.isArray(health.reasons) && health.reasons.length > 0 ? `（${health.reasons.join(', ')}）` : ''
    return `${health.status}${reasons}`
  }
  const memoryHealth = memory && typeof memory.health === 'function' ? memory.health() : undefined
  lines.push(`记忆：${layerLine(memoryHealth)}`)
  if (memoryHealth !== undefined) {
    lines.push(`  schema：${memoryHealth.schemaVersion ?? '?'} / 期望 ${memoryHealth.expectedSchema ?? '?'}`)
    lines.push(`  身份策略：${memoryHealth.identityPolicy ?? '?'} · 隔离区：${memoryHealth.quarantine ?? 0} 条`)
  }
  lines.push(`情绪：${layerLine(mood && typeof mood.health === 'function' ? mood.health() : undefined)}`)
  lines.push(`人格：${layerLine(persona && typeof persona.health === 'function' ? persona.health() : undefined)}`)
  lines.push(`上下文：${layerLine(context && typeof context.health === 'function' ? context.health() : undefined)}`)
  if (memory && typeof memory.boundaryFor === 'function') {
    let boundary
    try {
      boundary = memory.boundaryFor(sessionId)
    } catch {
      boundary = undefined
    }
    if (boundary !== undefined) {
      lines.push(
        `本会话边界：${boundary.mode}（角色 ${boundary.characterId ?? '—'}，${boundary.reason ?? 'ok'}）`,
      )
    }
  }
  const degraded = lines.some((line) => line.includes('degraded') || line.includes('unavailable'))
  lines.push(degraded ? '结论：存在降级组件；角色记忆相关能力按 fail-closed 处理。' : '结论：各层正常。')
  return { kind: 'success', text: lines.join('\n') }
}

/** `/brain memory <关键词>`：按关键词列出原文（截断展示，供人工核查）。 */
function memorySearchView({ memory, query, sessionId }) {
  if (!memory || typeof memory.searchTurns !== 'function') return { kind: 'error', text: missing('记忆') }
  // v2.5.0（Phase 1）：原文检索必须落在当前会话的角色边界内。
  let boundary
  try {
    boundary = typeof memory.boundaryFor === 'function' ? memory.boundaryFor(sessionId ?? '') : undefined
  } catch {
    boundary = undefined
  }
  if (boundary === undefined || !boundaryResult(boundary).allowed) {
    return { kind: 'success', text: '当前会话没有可确认的角色归属，原文检索已拒绝（fail-closed）。' }
  }
  let rows = []
  try {
    rows = memory.searchTurns(query, { limit: 5, boundary }) ?? []
  } catch (error) {
    return { kind: 'error', text: `原文检索失败：${error?.message ?? String(error)}` }
  }
  if (rows.length === 0) {
    return {
      kind: 'success',
      text: `没有在原文里找到「${oneLine(query, 40)}」。原文都在 memory_turns 里，可以换更短的关键词再试。`,
    }
  }
  const lines = [`原文检索：${oneLine(query, 40)}（命中 ${rows.length} 轮）`]
  for (const turn of rows) {
    lines.push(
      `- [${dayLabel(turn.at)} · ${turn.sessionId ?? '未知会话'} · seq ${turn.seq ?? '-'}] 用户：${oneLine(turn.user, 80)}`,
    )
    lines.push(`  助手：${oneLine(turn.assistant, 80)}`)
    lines.push(`  id：${turn.id}（原文完整保留，可按 id 精确取回）`)
  }
  lines.push('提示：/brain memory 看长期记忆概览；关键词越短越容易命中。')
  return { kind: 'success', text: lines.join('\n') }
}

/** `/brain memory`。 */
function memoryView({ memory, context, sessionId = '' }) {
  if (!memory || typeof memory.snapshot !== 'function') return { kind: 'error', text: missing('记忆') }
  const snapshot = memory.snapshot({ sessionId })
  const memoryConfig = memory.config ?? {}
  const lines = ['记忆层']
  lines.push(`采集：${snapshot.counts.collected} 轮（原文保留 ${snapshot.counts.turns} 轮；system 隔离 ${snapshot.counts.systemTurns ?? 0} 条 / 事件 ${snapshot.counts.events ?? 0}）`)
  const kindList = (facts) =>
    facts.length === 0
      ? '（空）'
      : facts
          .slice(0, 8)
          .map((fact) => `  - [${fact.kind}] ${oneLine(fact.text, 50)}`)
          .join('\n')
  // v2.5.0：命令面同样走边界——只列本会话角色的私有事实，避免管理视图变成跨角色泄漏通道。
  const viewCharacter = sessionCharacterOf(memory, sessionId)
  const scopedFacts =
    viewCharacter.length > 0 && typeof memory.facts === 'function'
      ? { user: memory.facts('user', { sessionId }), self: memory.facts('self', { sessionId }) }
      : { user: [], self: [] }
  lines.push(
    viewCharacter.length > 0
      ? `本角色（${viewCharacter}）用户侧事实：\n${kindList(scopedFacts.user)}`
      : '本角色事实：（当前会话没有可确认的角色，已按 fail-closed 隐藏）',
  )
  lines.push(
    viewCharacter.length > 0
      ? `本角色（${viewCharacter}）助手侧事实：\n${kindList(scopedFacts.self)}`
      : '本角色助手侧事实：（已隐藏）',
  )
  // v2.3.2：事实作用域分布（global 跨会话可见；session 只在本会话注入；entity 只在本轮焦点对象时注入）。
  const byScope = snapshot.counts.factsByScope
  if (byScope !== undefined && byScope !== null) {
    lines.push(
      `事实作用域：全局 ${byScope.global ?? 0} · 会话 ${byScope.session ?? 0} · 对象 ${byScope.entity ?? 0} · 角色 ${byScope.character ?? 0}` +
        `（过滤 ${memoryConfig.factScopeFilter === false ? '关' : '开'}）`,
    )
  }
  // v2.5.0：摘要同样按角色取，命令面不展示其他角色。
  const viewSummaries =
    viewCharacter.length > 0 && typeof memory.summaries === 'function'
      ? memory.summaries({ sessionId })
      : { user: { text: '' }, self: { text: '' } }
  if (viewSummaries.user.text.length > 0) lines.push(`本角色用户侧摘要：${oneLine(viewSummaries.user.text, 120)}`)
  if (viewSummaries.self.text.length > 0) lines.push(`本角色助手侧摘要：${oneLine(viewSummaries.self.text, 120)}`)
  // 情节记忆：后台消化产出的小摘要（原文仍在 memory_turns，这里只是指针摘要）。
  const counts = snapshot.counts
  lines.push(
    `长期记忆：已整理 ${counts.consolidated ?? 0} 轮 / 待整理 ${counts.unconsolidated ?? 0} 轮，情节 ${counts.episodes ?? 0} 条`,
  )
  const episodes =
    viewCharacter.length > 0 && typeof memory.episodes === 'function'
      ? memory.episodes(12, { sessionId })
      : []
  if (episodes.length === 0) {
    lines.push('情节记忆：（空）')
  } else {
    lines.push('情节记忆：')
    for (const episode of episodes.slice(0, 3)) {
      lines.push(`  - [${episode.at}] ${oneLine(episode.summary, 90)}（重要度 ${episode.salience.toFixed(2)}）`)
    }
  }
  if (context && typeof context.lastRecallStats === 'function') {
    const recall = context.lastRecallStats(sessionId, sessionCharacterOf(memory, sessionId))
    lines.push(`本轮工作记忆：注入 ${recall.count} 条 ${recall.chars} 字${recall.ids.length > 0 ? `（${recall.ids.join(', ')}）` : ''}`)
  }
  lines.push(
    `采集模式：每 ${memoryConfig.factExtractInterval ?? 3} 轮抽取一次；过滤 subagent=${memoryConfig.collectSubagents ? '是' : '否'}`,
  )
  const collector = snapshot.counts.collector
  if (collector !== undefined && collector !== null) {
    const skipReasons = Object.entries(collector.skippedByReason ?? {})
      .sort((left, right) => right[1] - left[1])
      .slice(0, 4)
      .map(([reason, count]) => `${reason}:${count}`)
      .join(' ')
    const filterReasons = Object.entries(collector.filteredByReason ?? {})
      .sort((left, right) => right[1] - left[1])
      .slice(0, 3)
      .map(([reason, count]) => `${reason}:${count}`)
      .join(' ')
    lines.push(
      `采集诊断：已采 ${collector.collected}${skipReasons.length > 0 ? `，跳过 ${skipReasons}` : ''}${filterReasons.length > 0 ? `，过滤 ${filterReasons}` : ''}`,
    )
  }
  lines.push('原文检索：/brain memory <关键词>（按关键词列出原文，截断展示）')
  return { kind: 'success', text: lines.join('\n') }
}

/** `/brain mood`。 */
function moodView({ mood, memory, sessionId = '' }) {
  if (!mood || typeof mood.current !== 'function') return { kind: 'error', text: missing('情绪') }
  // v2.5.1：命令面读取当前会话绑定角色，而不是默认 self。
  const characterId = sessionCharacterOf(memory, sessionId)
  if (characterId.length === 0) {
    return { kind: 'success', text: '当前会话没有可确认的角色，情绪读取已拒绝（fail-closed）。' }
  }
  const state = mood.current(characterId)
  const lines = ['情绪层', `角色：${characterId}`]
  lines.push(`用户：${levelWord(state.user)}`)
  lines.push(`助手：状态「${state.self.status}」，${describeLevel(state.self.energy, { high: '精力充沛', mid: '精力一般', low: '有点疲惫' })}，${describeLevel(state.self.affection, { high: '和用户很熟', mid: '和用户相处自然', low: '和用户还在熟悉中' })}`)
  const userHistory = mood.history('user', 3, characterId)
  const selfHistory = mood.history('self', 3, characterId)
  if (userHistory.length > 0) lines.push(`用户近期：${userHistory.map((entry) => entry.reason || '平稳').join(' → ')}`)
  if (selfHistory.length > 0) {
    lines.push(`助手近期：${selfHistory.map((entry) => `${entry.status}(${entry.reason || '平稳'})`).join(' → ')}`)
  }
  return { kind: 'success', text: lines.join('\n') }
}

/**
 * `/brain who`（v2.2.0 角色层）：看"我是谁"。
 *
 * - `/brain who`            当前定义 + 版本 + 证据轮数 + 最近几版
 * - `/brain who revise`     立刻让模型按对话重写一版（bootstrap 或 revise 自判）
 * - `/brain who name 名字`   改角色名（不产生新版本）
 */
async function whoView({ ctx, memory, config, log, args, sessionId = '' }) {
  const store = memory && typeof memory.characters === 'function' ? memory.characters() : null
  if (!store) return { kind: 'error', text: missing('记忆') }
  const sub = String(args?.[0] ?? '').toLowerCase()
  // P0：角色人格命令也必须绑定当前会话的角色；多角色未绑定不得回退 self。
  let characterId =
    typeof sessionId === 'string' && sessionId.length > 0 && typeof memory.characterForSession === 'function'
      ? memory.characterForSession(sessionId) ?? ''
      : ''
  if (!characterId && typeof memory.identityPolicyNow === 'function' && memory.identityPolicyNow() === 'self-fallback') {
    characterId = 'self'
  }
  if (!characterId) {
    return { kind: 'error', text: '无法确定当前会话的角色（多角色部署请先执行 /brain character set <角色 id>）。' }
  }

  if (sub === 'name' || sub === '改名' || sub === 'rename') {
    const name = String(args.slice(1).join(' ') ?? '').trim()
    if (name.length === 0) return { kind: 'error', text: '用法：/brain who name <角色名>' }
    memory.renameCharacter({ name }, characterId)
    return { kind: 'success', text: `角色名已改为「${name}」（定义不变）。` }
  }

  if (sub === 'revise' || sub === '重写') {
    const totalTurns =
      typeof memory.characterTurnCount === 'function' ? Number(memory.characterTurnCount(characterId)) || 0 : 0
    const turns = memory.recentOriginal(8, { sessionId })
    const evidenceTexts = turns.map((turn) => `用户：${oneLine(turn.user ?? '', 120)}\n助手：${oneLine(turn.assistant ?? '', 120)}`)
    const current = memory.characterRow(characterId)
    const mode = current && current.version > 0 ? 'revise' : 'bootstrap'
    const result = await runCharacterStep({
      ctx,
      config,
      memory,
      log,
      mode,
      characterId,
      payload: {
        name: current?.name ?? '',
        evidenceTurns: totalTurns,
        evidenceTexts,
        evidenceTurnIds: turns.map((turn) => turn?.id).filter((id) => typeof id === 'string' && id.length > 0),
        lastEvidenceSeq: 0,
      },
    })
    if (!result.ok) return { kind: 'error', text: `重写失败：${result.reason ?? '未知原因'}` }
    return {
      kind: 'success',
        text: [
          `已按 ${totalTurns} 轮对话${mode === 'bootstrap' ? '写出第一版' : '重写一版'}（来源：${result.source === 'llm' ? '模型' : '规则兜底'}，v${result.character.version}）。`,
        '',
        result.character.definition,
      ].join('\n'),
    }
  }

  const character = memory.characterRow(characterId)
  if (!character || character.version === 0 || character.definition.trim().length === 0) {
    return {
      kind: 'info',
      text: [
        '角色还没有定义（等第一轮后台整理后，由模型按对话写出第一版）。',
        `开关：characterEnabled = ${config?.characterEnabled === false ? '关' : '开'}；攒够 ${config?.characterReviseEveryTurns ?? 6} 轮证据才修订一次。`,
        '想立刻生成：/brain who revise',
      ].join('\n'),
    }
  }
  const lines = [
    `角色：${character.name || '（未命名）'} · v${character.version} · 来自${character.source === 'llm' ? '模型' : character.source === 'fallback' ? '规则兜底' : character.source} · 证据 ${character.evidenceTurns} 轮`,
    '',
    character.definition,
  ]
  const versions = memory.characterVersions(characterId, 3)
  if (versions.length > 1) {
    lines.push('', `历史版本：${versions.filter((item) => item.version !== character.version).map((item) => `v${item.version}(${item.reason})`).join(' · ')}`)
  }
  lines.push('', '操作：/brain who revise（立刻重写） · /brain who name <名字>')
  return { kind: 'success', text: lines.join('\n') }
}

/**
 * `/brain character [set <id>]`（v2.3.5 P0.5）：当前会话绑定的角色。
 *
 * 切角色必须显式（= 换一个人）；旧角色的记忆留在旧 character_id 下，新角色读不到。
 */
function characterView({ memory, sessionId, args, rawArgs, ownerId }) {
  if (!memory || typeof memory.characterOf !== 'function') return { kind: 'error', text: missing('记忆') }
  const hasSession = typeof sessionId === 'string' && sessionId.length > 0
  const sub = args?.[1] ?? ''
  if (sub === 'set' || sub === '切换') {
    if (!hasSession) return { kind: 'error', text: '拿不到当前会话 id，无法绑定角色。' }
    // 角色 id 用原始大小写（args 被小写化过）。
    const next = String(rawArgs?.[2] ?? '').trim()
    if (next.length === 0) return { kind: 'error', text: '用法：/brain character set <角色 id>' }
    const checked =
      typeof memory.setCharacterChecked === 'function'
        ? memory.setCharacterChecked(sessionId, next, { ownerId })
        : memory.setCharacter(sessionId, next, { ownerId }) !== null
          ? { ok: true, characterId: next }
          : { ok: false, reason: 'unknown' }
    if (!checked?.ok) {
      const reasonText = {
        'invalid-session': '拿不到当前会话 id',
        'unknown-character': `角色 ${next} 不存在`,
        'owner-mismatch': '无权修改该会话的角色绑定（owner 不匹配）',
        'character-required': '需要显式指定角色',
      }[checked?.reason]
      return { kind: 'error', text: `绑定失败：${reasonText ?? checked?.reason ?? '未知原因'}` }
    }
    return {
      kind: 'success',
      text: [`已切换角色：${checked.characterId}（显式切换，旧角色的记忆不会带过来）`].join('\n'),
    }
  }
  if (!hasSession) return { kind: 'error', text: '拿不到当前会话 id，看不到绑定的角色。' }
  const characterId = typeof memory.characterForSession === 'function' ? memory.characterForSession(sessionId) : null
  if (!characterId) {
    return { kind: 'error', text: '当前会话未绑定角色（多角色部署请先执行 /brain character set <角色 id>）。' }
  }
  const lines = [
    `当前角色：${characterId}`,
    '',
    '切换角色：/brain character set <角色 id>（显式，切角色=换一个人）',
  ]
  return { kind: 'success', text: lines.join('\n') }
}

/** `/brain user [set <field> <value> ...]`（v2.3.5 P0.5）：U 层（设备级用户档案）。 */
function userProfileView({ memory, args, rawArgs }) {
  if (!memory || typeof memory.listUserProfile !== 'function') return { kind: 'error', text: missing('记忆') }
  const sub = args?.[1] ?? ''
  if (sub === 'set') {
    const field = String(rawArgs?.[2] ?? '').trim()
    const values = (rawArgs ?? []).slice(3)
    const flags = {}
    const words = []
    for (const item of values) {
      const match = /^(share|safety|pinned|confirmed)=([01])$/iu.exec(item)
      if (match) {
        flags[match[1].toLowerCase()] = Number(match[2])
        continue
      }
      words.push(item)
    }
    const value = words.join(' ').trim()
    if (field.length === 0 || value.length === 0) {
      return { kind: 'error', text: '用法：/brain user set <field> <value> [share=1|0] [safety=1|0]' }
    }
    const result = memory.upsertUserProfile({ field, value, ...flags })
    if (!result?.ok) {
      const reason = result?.reason === 'unknown-field' ? `不认识的字段「${field}」` : '值不能为空'
      return {
        kind: 'error',
        text: `${reason}。可写字段：name / language / timezone / allergy / contraindication / medical_warning / emergency_contact`,
      }
    }
    return { kind: 'success', text: `已写入用户档案：${field} = ${value}（设备级，所有角色共享）` }
  }
  const rows = memory.listUserProfile()
  if (rows.length === 0) {
    return {
      kind: 'info',
      text: '用户档案（U 层）还是空的。只有你显式声明或安全字段会写这里；自动抽取不会写。\n写：/brain user set name 小林',
    }
  }
  const lines = ['用户档案（设备级，所有角色共享）：']
  for (const row of rows) {
    const flags = []
    if (row.safety === 1) flags.push('安全')
    if (row.pinned === 1) flags.push('固定注入')
    if (row.shareable === 1) flags.push('共享')
    if (row.confirmed === 1) flags.push('已确认')
    const label = USER_PROFILE_LABELS[row.field] ?? row.field
    lines.push(`- ${label}：${row.value}${flags.length > 0 ? `（${flags.join(' · ')}）` : ''}`)
  }
  lines.push('', '写：/brain user set <field> <value> [share=1|0] [safety=1|0]')
  return { kind: 'success', text: lines.join('\n') }
}

/**
 * `/brain competence [set <domain> <level>]`（v2.3.6 P0.6）。
 *
 * 能力是**用户级**（不按角色卡）；证据只能把档位抬到"熟手"，专家必须用户声明。
 * 这里同时展示分项（可解释）并说明硬安全与档位无关。
 */
function competenceView({ memory, config, args, rawArgs }) {
  if (!memory || typeof memory.competenceOf !== 'function') return { kind: 'error', text: missing('记忆') }
  const role = config?.role ?? {}
  const configuredDomain =
    typeof role.domain === 'string' && role.domain.trim().length > 0
      ? role.domain.trim()
      : typeof role.title === 'string' && role.title.trim().length > 0
        ? role.title.trim()
        : ''
  const defaultDomain = configuredDomain.length > 0 ? configuredDomain : 'general'
  const action = args?.[1] ?? ''
  if (action === 'set' || action === '改') {
    const domain = String(rawArgs?.[2] ?? '').trim() || defaultDomain
    const rawLevel = String(rawArgs?.[3] ?? '').trim()
    if (rawLevel.length === 0) {
      return { kind: 'error', text: '用法：/brain competence set <domain> <novice|practitioner|expert|auto>' }
    }
    const level = rawLevel.toLowerCase() === 'auto' || rawLevel === '自动' ? 'auto' : rawLevel.toLowerCase()
    if (level !== 'auto' && !['novice', 'practitioner', 'expert'].includes(level)) {
      return { kind: 'error', text: '档位只能是 novice / practitioner / expert / auto（自动=按证据）' }
    }
    const record = memory.setDeclaredLevel(domain, level)
    if (!record) return { kind: 'error', text: '改档失败（能力层不可用）。' }
    return {
      kind: 'success',
      text: `已改档：${record.domain} → ${record.levelLabel}（声明：${record.declared ?? 'auto'}，E=${record.evidence}）`,
    }
  }
  const formatRecord = (record, { title } = {}) => {
    const components = record.components ?? {}
    const parts = [
      `产出 ${components.produce.toFixed(2)}`,
      `确认 ${components.confirm.toFixed(2)}`,
      `纠正 ${components.reject.toFixed(2)}`,
      `术语 ${components.term.toFixed(2)}（启发式）`,
      `回退 ${components.fallback.toFixed(2)}`,
      `坚持 ${components.insist.toFixed(2)}`,
    ]
    return [
      `${title ? `${title}：` : ''}${record.domain} 按 ${record.levelLabel} 对待（声明：${record.declared ?? 'auto'}）`,
      `证据 E=${record.evidence}（上限 0.75，证据只能到熟手；衰减 ×${record.decay}${record.capped ? '，已封顶' : ''}）`,
      `分项：${parts.join(' · ')}`,
    ]
  }
  const list = typeof memory.competenceList === 'function' ? memory.competenceList() : []
  const records = list.length > 0 ? list : [memory.competenceOf(defaultDomain)].filter(Boolean)
  const lines = ['能力档案（用户级，不按角色卡）：']
  for (const record of records) {
    if (!record) continue
    lines.push(...formatRecord(record, {}).map((line, index) => (index === 0 ? `- ${line}` : `  ${line}`)))
  }
  lines.push('', '改档：/brain competence set <domain> <novice|practitioner|expert|auto>')
  lines.push('护栏：硬安全（剂量上限/配伍禁忌/过敏禁忌/法定红线）与档位无关，命中一律提示；不可逆动作永远要确认（不提供"拒绝"档）。')
  const logs = typeof memory.guardrailLog === 'function' ? memory.guardrailLog(5) : []
  if (logs.length > 0) {
    lines.push('', `最近护栏评估 ${logs.length} 条：`)
    for (const entry of logs) {
      const hits = Array.isArray(entry.hardChecks) && entry.hardChecks.length > 0 ? `硬检查 ${entry.hardChecks.length} 项` : '无硬检查'
      lines.push(`- ${String(entry.at ?? '').slice(0, 16)} ${entry.domain} · ${entry.tier ?? '?'} · ${entry.level ?? '?'} · ${hits} · ${entry.action}`)
    }
  }
  return { kind: 'success', text: lines.join('\n') }
}

/**
 * v3.7.2（Phase 2 目录级迁移）：医疗扩展是否启用。
 *
 * 只读 memory 服务上的 `domains` 快照（`createMemoryService` 暴露的只读对象）；
 * 拿不到或非 true 一律按**关闭**处理（fail-closed：不启用医疗语义）。
 */
function medicalDomainEnabled(memory) {
  return memory?.domains?.medical === true
}

/**
 * 对象视图（v2.3.0 实体层）。
 *
 * - `/brain patient [名字]`：医疗扩展语义入口（仅 `domains.medical=true` 时可达；
 *   域关闭时命令层直接拒绝，不会进到这里）；
 * - `/brain entity [名字]` / `/brain 对象 [名字]`：通用实体入口，与域开关无关。
 * - 不带参数：列出已知对象（类型、被聊过的轮数）
 * - 带名字：这个对象的档案（带时间要点 + 最近聊到的原文片段）
 * - v2.3.5：都限定在当前会话绑定的角色内。
 *
 * @param {object} options
 * @param {boolean} [options.medical] 是否按医疗域渲染（标签与提示措辞）。
 */
function patientView({ memory, args, sessionId, medical = false }) {
  if (!memory || typeof memory.entityList !== 'function') return { kind: 'error', text: missing('记忆') }
  const scope = { sessionId }
  const query = String(args?.join(' ') ?? '').trim()
  if (query.length === 0) {
    const items = memory.entityList(20, scope)
    if (items.length === 0) {
      return {
        kind: 'info',
        text: medical
          ? '还没有识别出任何对象。规则只认明确信号（「患者张三」「客户：李姐」「张三先生」），宁缺毋滥。'
          : '还没有识别出任何对象。规则只认明确信号（「客户：李姐」「张三先生」「白鲸项目」），宁缺毋滥。',
      }
    }
    const lines = [`已知对象 ${items.length} 个：`]
    for (const entity of items) {
      const profile = memory.entityProfile(entity.id, { factLimit: 0, turnLimit: 0, ...scope })
      lines.push(`- ${entity.name}（${labelOfKind(entity.kind, medical)}，聊过 ${profile?.turnCount ?? 0} 轮）`)
    }
    lines.push('', medical ? '看详情：/brain patient <名字>' : '看详情：/brain entity <名字>')
    return { kind: 'success', text: lines.join('\n') }
  }
  const profile = memory.entityProfile(query, { factLimit: 8, turnLimit: 4, ...scope })
  if (!profile) return { kind: 'error', text: `没有找到对象「${query}」。` }
  const lines = [`${profile.name}（${labelOfKind(profile.kind, medical)}）· 关联 ${profile.turnCount} 轮`]
  if (profile.facts.length > 0) {
    lines.push('', '带时间的要点：')
    for (const fact of profile.facts) {
      lines.push(`- ${String(fact.at ?? '').slice(0, 16)} ${oneLine(fact.text, 100)}`)
    }
  }
  if (profile.turns.length > 0) {
    lines.push('', '最近聊到：')
    for (const turn of profile.turns) {
      lines.push(`- ${String(turn.at ?? '').slice(0, 16)} ${oneLine(turn.user, 80)}`)
    }
  }
  return { kind: 'success', text: lines.join('\n') }
}

/**
 * 实体类型的中文名（命令输出用）。
 *
 * v3.7.2：`patient` 是医疗域标签，只在医疗启用时渲染；通用入口把旧数据的
 * `kind='patient'` 显示为「人物」（可读、不贴医疗语义）。
 */
function labelOfKind(kind, medical = false) {
  switch (kind) {
    case 'patient':
      return medical ? '患者' : '人物'
    case 'client':
      return '客户'
    case 'project':
      return '项目'
    case 'pet':
      return '宠物'
    default:
      return '对象'
  }
}

/**
 * `/brain profile`（v2.2.0 域角色）：把**实际会注入的原文**打出来。
 *
 * 为什么要能看原文：角色/红线是"模型看到的东西"，如果只能看配置，很容易出现
 * 「以为写了红线，其实这一段没注册」的情况。
 */
function profileView({ config }) {
  const role = config?.role
  const lines = [roleSummary(role, { enabled: config?.roleEnabled, order: config?.roleSectionOrder })]
  const text = config?.roleEnabled ? buildRoleText(role) : ''
  if (text.length === 0) {
    lines.push('')
    lines.push(
      '这一层没有注入任何内容。在 `dsh-context` 的 config 里填 `roleEnabled: true` + `role`（domain / title / identity / expertise / rules / redlines / referrals）后生效。',
    )
    return { kind: 'info', text: lines.join('\n') }
  }
  lines.push('')
  lines.push(`—— 注入原文（${text.length} 字，order ${config?.roleSectionOrder}）——`)
  lines.push(text)
  return { kind: 'success', text: lines.join('\n') }
}

/** `/brain persona`。 */
function personaView({ persona, memory, sessionId = '' }) {
  if (!persona || typeof persona.render !== 'function') return { kind: 'error', text: missing('人格') }
  // v2.5.1：命令面读取当前会话绑定角色，而不是默认 self。
  const characterId = sessionCharacterOf(memory, sessionId)
  if (characterId.length === 0) {
    return { kind: 'success', text: '当前会话没有可确认的角色，人格读取已拒绝（fail-closed）。' }
  }
  const rendered = persona.render(characterId)
  return { kind: 'success', text: ['人格层', `角色：${characterId}`, rendered.text].join('\n') }
}

/** `/brain reset confirm`。 */
function resetAll({ memory, mood, persona }) {
  const backups = []
  const details = []
  let aborted = false
  for (const [name, service] of [
    ['记忆', memory],
    ['情绪', mood],
    ['人格', persona],
  ]) {
    if (!service || typeof service.reset !== 'function') {
      details.push(`${name}：不可用，跳过`)
      continue
    }
    try {
      const result = service.reset({ backup: true })
      if (result?.ok === false) {
        aborted = true
        details.push(`${name}：重置中止（${result.reason ?? 'backup-failed'}，未删除）`)
        continue
      }
      backups.push(...(result?.backups ?? []))
      details.push(`${name}：已重置`)
    } catch (error) {
      details.push(`${name}：重置失败（${error?.message ?? String(error)}）`)
    }
  }
  return {
    kind: aborted ? 'error' : 'success',
    text: [
      aborted ? '重置未完成（部分层因备份失败被中止，未删除）' : '已重置大脑（已备份原文件）',
      ...details,
      backups.length > 0 ? `备份：${backups.length} 个文件` : '备份：无',
    ].join('\n'),
  }
}
