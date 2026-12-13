/**
 * Phase 2.3：实体候选排序与指代解析（纯函数）。
 *
 * 输入都是已由 store 读取、且已限定在当前角色内的候选；本模块不访问数据库、
 * 不做权限判断，只负责给候选打分并决定 resolved / candidate / ambiguous / unresolved。
 *
 * 设计约束：
 * - 名字匹配优先于别名，别名优先于焦点/上下文；
 * - 低置信度不强行归属（candidate / ambiguous）；
 * - 多个候选分数接近时保持歧义，调用方可追问；
 * - 不合并实体、不写库。
 */

const clamp01 = (value) => Math.min(1, Math.max(0, Number(value) || 0))

const addCandidate = (map, entity, confidence, reason) => {
  if (entity === null || entity === undefined || typeof entity.id !== 'string') return
  const current = map.get(entity.id) ?? { entity, confidence: 0, reasons: [] }
  current.confidence = Math.max(current.confidence, clamp01(confidence))
  if (!current.reasons.includes(reason)) current.reasons.push(reason)
  map.set(entity.id, current)
}

/**
 * 排序并给出解析状态。
 *
 * @param {object} input
 * @param {string} input.query 本轮文本。
 * @param {string} [input.kind] 实体类型过滤（patient/project…）。
 * @param {{status: string, entity?: object, candidates?: object[], confidence?: number, reason?: string}} [input.exact]
 *   `entities.resolveEntity()` 的结果。
 * @param {object[]} [input.mentioned] `resolveMentions()` 命中的实体（active）。
 * @param {object[]} [input.focused] 本会话焦点实体。
 * @param {object[]} [input.episodeParticipants] 最近 Episode 参与者实体。
 * @param {number} [input.limit]
 * @returns {{status: 'resolved'|'candidate'|'ambiguous'|'unresolved', matches: Array,
 *   focusUsed: boolean, query: string, reasons: string[]}}
 */
export function rankEntityResolution({
  query = '',
  kind = '',
  exact,
  aliasHits = [],
  mentioned = [],
  focused = [],
  episodeParticipants = [],
  limit = 5,
} = {}) {
  const map = new Map()
  const reasons = []
  const lowConfidence = new Map()
  const lowAlias = new Set()

  if (exact !== undefined && exact !== null) {
    if (exact.status === 'matched' && exact.entity) {
      addCandidate(
        map,
        exact.entity,
        clamp01(exact.confidence ?? (exact.reason === 'alias-match' ? 0.85 : 0.95)),
        exact.reason === 'alias-match' ? 'alias' : 'name',
      )
      reasons.push(exact.reason ?? 'exact')
    } else if (exact.status === 'candidate' && exact.entity) {
      addCandidate(map, exact.entity, clamp01(exact.confidence ?? 0.6), 'alias-low-confidence')
      lowConfidence.set(exact.entity.id, clamp01(exact.confidence ?? 0.6))
      lowAlias.add(exact.entity.id)
      reasons.push('candidate')
    } else if (exact.status === 'ambiguous') {
      for (const entity of Array.isArray(exact.candidates) ? exact.candidates : []) {
        addCandidate(map, entity, 0.5, 'ambiguous')
      }
      reasons.push('ambiguous')
    }
  }

  // 描述性/低置信别名：按别名自身的 confidence 打分，低于 0.8 的不抬高为 mention。
  for (const hit of Array.isArray(aliasHits) ? aliasHits : []) {
    if (hit === null || typeof hit !== 'object' || !hit.entity) continue
    const confidence = clamp01(hit.alias?.confidence ?? 0.6)
    addCandidate(map, hit.entity, confidence, 'alias-substring')
    if (confidence < 0.8) {
      lowConfidence.set(hit.entity.id, confidence)
      lowAlias.add(hit.entity.id)
    }
  }

  for (const entity of Array.isArray(mentioned) ? mentioned : []) {
    addCandidate(map, entity, lowConfidence.has(entity.id) ? lowConfidence.get(entity.id) : 0.8, 'mention')
  }
  for (const entity of Array.isArray(focused) ? focused : []) {
    addCandidate(map, entity, 0.7, 'focus')
  }
  for (const entity of Array.isArray(episodeParticipants) ? episodeParticipants : []) {
    addCandidate(map, entity, 0.6, 'episode-participant')
  }

  let matches = [...map.values()]
    .filter((item) => (kind.length === 0 ? true : item.entity.kind === kind))
    .sort((left, right) => right.confidence - left.confidence)

  if (matches.length === 0) {
    return { status: 'unresolved', matches: [], focusUsed: focused.length > 0, query, reasons }
  }

  // v3.3.2（审查 Phase 2 M1）：exact 已判 ambiguous 时，焦点/提及不得把它
  // 升级成 resolved；保留全部候选交给调用方追问。
  if (exact?.status === 'ambiguous' && matches.length > 1) {
    return {
      status: 'ambiguous',
      matches: matches.slice(0, Math.max(1, Number(limit) || 5)),
      focusUsed: focused.length > 0,
      query,
      reasons: [...reasons, 'ambiguity-locked'],
    }
  }

  const top = matches[0]
  const second = matches[1]
  let status
  const focusResolved =
    top.confidence >= 0.7 &&
    top.reasons.includes('focus') &&
    !lowAlias.has(top.entity.id) &&
    (second === undefined || top.confidence - second.confidence >= 0.15)
  if (
    (top.confidence >= 0.8 &&
      !lowAlias.has(top.entity.id) &&
      (second === undefined || top.confidence - second.confidence >= 0.15)) ||
    focusResolved
  ) {
    status = 'resolved'
  } else if (second !== undefined && top.confidence - second.confidence < 0.15 && top.confidence >= 0.5) {
    status = 'ambiguous'
  } else {
    status = 'candidate'
  }

  if (status !== 'resolved') matches = matches.filter((item) => item.confidence >= 0.4)
  matches = matches.slice(0, Math.max(1, Number(limit) || 5))

  return {
    status,
    matches,
    focusUsed: focused.length > 0 && (status !== 'resolved' || top.reasons.includes('focus')),
    query,
    reasons,
  }
}
