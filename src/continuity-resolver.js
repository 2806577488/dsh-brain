/**
 * Phase 4.4：Continuity Record Resolver（事项识别）。
 *
 * 职责：把一条消息（文本 + 已识别的 Entity/Episode id + 可能的显式 record_id）
 * 解析到角色自己的 Continuity Record 上，或在证据不足时说清楚「不确定」。
 *
 * 硬边界（`docs/PHASE4-continuity.md` §1/§5/§8）：
 * - **纯确定性、只读**：不写库、不改记录、没有全局状态；同一个输入永远得到同一个输出；
 * - **禁止默认绑定最近事项**：结果排序只按证据置信度（同分按 record_id 字典序），
 *   从不参考 `updated_at` / 最近活动；没有任何记录沾边时返回 `unrelated` / `new_record`，
 *   绝不「顺手」返回最近那条；
 * - **证据不足就承认**：显式 id / 标题命中 → matched；单一实体或 Episode 关联 → candidate；
 *   同一证据同时指向多个记录 → ambiguous；多个事项各有独立证据 → multi_related；
 *   输入不足以判断 → unresolved；
 * - **角色隔离**：所有读取都带 `characterId`，并本地再校验一次记录归属（兼容假 store）；
 * - 不复制 Phase 2/3 的正文：Entity/Episode 只比较 id，不读别名或经历正文。
 *
 * `continuity` 可以是 `createContinuityStore()` 的返回值，也可以是任何提供同名只读方法的
 * 兼容对象（鸭子类型）：`listRecords` / `getRecord` / `listEntities` / `listEpisodes`。
 * 缺失或抛错的方法一律受控降级为「没有该证据」，不阻塞其它证据。
 */

/** Resolver 输出状态（与 `docs/PHASE4-continuity.md` §5 一致）。 */
export const RESOLVER_STATUSES = Object.freeze([
  'matched',
  'new_record',
  'candidate',
  'ambiguous',
  'multi_related',
  'unrelated',
  'unresolved',
])

/** 判定阈值：显式/标题强证据才 matched；单一实体/Episode 关联只到 candidate。 */
export const RESOLVER_THRESHOLDS = Object.freeze({
  /** ≥ 该置信度视为「强证据」，可作为 matched 依据。 */
  match: 0.72,
  /** ≥ 该置信度才进入候选集合。 */
  candidate: 0.3,
  /** 两个候选置信度差小于该值视为「接近」，无法区分 → ambiguous。 */
  nearTie: 0.12,
})

/**
 * 证据权重（概率式合并：`1 - Π(1 - w)`）。
 *
 * 单实体/单 Episode 关联刻意压在 match 阈值以下：Phase 4 的验收要求
 * 「实体/Episode 关联属于中置信证据」，不能仅凭一个共享实体就改写事项边界。
 */
export const RESOLVER_EVIDENCE_WEIGHTS = Object.freeze({
  titleExact: 0.88,
  titleContains: 0.78,
  titlePartial: 0.5,
  entity: 0.55,
  episode: 0.5,
  keyword: 0.6,
})

/** 扫描上限：单角色最多比较最近更新的 200 条记录（store 自身也以 200 封顶）。 */
const SCAN_LIMIT = 200
/** 输出 matches 默认条数 / 上限。 */
const DEFAULT_MATCH_LIMIT = 5
const MAX_MATCH_LIMIT = 50

/** 只有未结束的事项参与自动识别；completed/archived 只能被显式 record_id 命中。 */
const ACTIVE_STATUSES = Object.freeze(['candidate', 'active', 'paused'])

/** 中文/英文虚词：既不做关键词证据，也不参与标题分词，避免「同一个字」造成假匹配。 */
const STOPWORDS = new Set([
  '的', '了', '是', '在', '和', '就', '也', '都', '不', '有', '我', '你', '他', '她', '它',
  '们', '这', '那', '个', '一', '上', '下', '中', '要', '会', '说', '对', '与', '及', '或',
  '但', '而', '把', '被', '从', '到', '给', '让', '还', '又', '很', '太', '更', '最', '些',
  '么', '呢', '吧', '啊', '吗', '着', '过', '地', '得', '之', '其', '以', '于', '为', '由',
  '将', '已', '未', '无', '非', '可', '能', '应', '该', '如', '若', '则', '即', '并', '且',
  '等', '各', '每', '某', '此', '彼', '们', '做', '想', '来', '去', '好', '多', '少',
  'the', 'a', 'an', 'and', 'or', 'but', 'if', 'then', 'is', 'are', 'was', 'were', 'be',
  'been', 'being', 'to', 'of', 'in', 'on', 'at', 'for', 'by', 'with', 'from', 'as', 'it',
  'its', 'this', 'that', 'these', 'those', 'i', 'you', 'he', 'she', 'we', 'they', 'me',
  'my', 'your', 'our', 'their', 'not', 'no', 'do', 'does', 'did', 'have', 'has', 'had',
  'will', 'would', 'can', 'could', 'should', 'may', 'might', 'just', 'also', 'so', 'than',
  'too', 'very', 'about', 'into', 'over', 'after', 'before', 'up', 'out',
])

/**
 * 「这是一件需要追踪的事项」的弱信号词。
 *
 * 只用于在**完全没有匹配**时区分「建议新建事项」（new_record）与「和事项追踪无关」（unrelated）。
 * 它不参与评分，因此不会让任何记录被错误匹配。
 */
const MATTER_SIGNALS = Object.freeze([
  '任务', '事项', '项目', '计划', '需求', '目标', '进度', '实现', '修复', '问题', '风险',
  '决策', '安排', '跟进', '待办', '处理', '方案', '设计', '测试', '部署', '上线', '评审',
  'bug', 'task', 'project', 'plan', 'requirement', 'goal', 'progress', 'implement', 'fix',
  'issue', 'risk', 'decision', 'todo', 'review', 'test', 'deploy', 'design', 'feature',
  'milestone', 'deadline', 'story', 'sprint',
])

const cleanId = (value) => (typeof value === 'string' && value.trim().length > 0 ? value.trim() : '')

const normalize = (value) =>
  String(value ?? '')
    .toLowerCase()
    .replace(/[\u3000\s]+/gu, ' ')
    .trim()

/** 去标点压缩：只留 Unicode 字母/数字，让「Phase 4：连续性」与「phase 4 连续性」可比。 */
const compact = (value) => normalize(value).replace(/[^\p{L}\p{N}]+/gu, '')

const round3 = (value) => Math.round(value * 1000) / 1000

/** 概率式合并：多个独立证据叠加，结果单调递增且不超过 1。 */
const combine = (weights) => (weights.length === 0 ? 0 : 1 - weights.reduce((left, weight) => left * (1 - weight), 1))

const uniqueIds = (value) => {
  if (!Array.isArray(value)) return []
  const seen = new Set()
  const ids = []
  for (const item of value) {
    const id = cleanId(item)
    if (id.length === 0 || seen.has(id)) continue
    seen.add(id)
    ids.push(id)
  }
  return ids
}

const clampLimit = (value) => {
  const number = Number(value)
  if (!Number.isFinite(number)) return DEFAULT_MATCH_LIMIT
  return Math.min(MAX_MATCH_LIMIT, Math.max(1, Math.trunc(number)))
}

/** 只读调用的受控降级：缺失方法 / 查询抛错一律视为「无该证据」。 */
const safe = (fn, fallback) => {
  try {
    const value = fn()
    return value === undefined || value === null ? fallback : value
  } catch {
    return fallback
  }
}

/**
 * 关键词分词：英文/数字按词，中文按 2-gram（不引入分词依赖）。
 * 停用词在这里剔除，避免「的 / 了 / 一个」这类字符造成假重叠。
 */
function tokenize(value) {
  const tokens = new Set()
  const text = normalize(value)
  for (const word of text.match(/[a-z0-9][a-z0-9_-]*/gu) ?? []) {
    if (word.length >= 2 && !STOPWORDS.has(word)) tokens.add(word)
  }
  for (const segment of text.match(/[\u4e00-\u9fff]+/gu) ?? []) {
    if (segment.length < 2) continue
    for (let index = 0; index + 2 <= segment.length; index += 1) {
      const gram = segment.slice(index, index + 2)
      if (!STOPWORDS.has(gram)) tokens.add(gram)
    }
  }
  return tokens
}

const hasMatterSignal = (value) => {
  const text = normalize(value)
  if (text.length === 0) return false
  return MATTER_SIGNALS.some((signal) => text.includes(signal))
}

const isActiveRecord = (record) => {
  const status = cleanId(record?.status)
  return status.length === 0 || ACTIVE_STATUSES.includes(status)
}

/** 标题证据：完全一致 > 消息包含标题 > 标题包含消息（弱候选）。 */
function titleEvidence(messageCompact, title) {
  const titleCompact = compact(title)
  if (messageCompact.length === 0 || titleCompact.length === 0) return null
  const key = `title:${titleCompact.slice(0, 200)}`
  if (messageCompact === titleCompact) {
    return { key, weight: RESOLVER_EVIDENCE_WEIGHTS.titleExact, reason: 'title-exact' }
  }
  // 短标题（< 4 字）只允许完全一致，避免「项目」二字出现在任何句子里就命中。
  if (titleCompact.length >= 4 && messageCompact.includes(titleCompact)) {
    return { key, weight: RESOLVER_EVIDENCE_WEIGHTS.titleContains, reason: 'title-contains' }
  }
  if (messageCompact.length >= 6 && titleCompact.includes(messageCompact)) {
    return { key, weight: RESOLVER_EVIDENCE_WEIGHTS.titlePartial, reason: 'title-partial' }
  }
  return null
}

/**
 * 关键词证据：消息分词覆盖标题分词的比例。
 *
 * 单 token 标题不参与（信息量太低）；至少 2 个 token 命中或覆盖率 ≥ 60% 才算证据，
 * 且权重上限低于 match 阈值 —— 关键词永远只能把记录送进候选，不能单独确认事项。
 */
function keywordEvidence(messageTokens, titleTokens) {
  if (messageTokens.size === 0 || titleTokens.size === 0) return null
  if (titleTokens.size < 2) return null
  const overlap = [...titleTokens].filter((token) => messageTokens.has(token)).sort()
  if (overlap.length === 0) return null
  const coverage = overlap.length / titleTokens.size
  if (overlap.length < 2 && coverage < 0.6) return null
  const weight = Math.min(RESOLVER_EVIDENCE_WEIGHTS.keyword, RESOLVER_EVIDENCE_WEIGHTS.keyword * coverage)
  return { key: `keyword:${overlap.join('|')}`, weight, reason: `keyword-overlap:${overlap.length}` }
}

const compareRanked = (left, right) => {
  if (right.confidence !== left.confidence) return right.confidence - left.confidence
  // 同分只按 record_id 字典序：不引入任何时间/最近活动偏好。
  return left.recordId < right.recordId ? -1 : left.recordId > right.recordId ? 1 : 0
}

/** 多个强证据是否共享同一来源（同一实体 / 同一 Episode / 同一标题 / 同一批关键词）。 */
function sharesEvidence(items) {
  const seen = new Set()
  for (const item of items) {
    for (const key of item.evidenceKeys) {
      if (seen.has(key)) return true
      seen.add(key)
    }
  }
  return false
}

/**
 * 创建事项识别器。
 *
 * @param {object} input
 * @param {object} input.continuity `createContinuityStore()` 或兼容的只读对象
 * @param {object} [input.thresholds] 覆盖判定阈值（测试/调参用）
 * @param {boolean} [input.includeInactive=false] 是否让 completed/archived 记录参与自动识别
 * @returns {{resolve: (input?: object) => {status: string, matches: Array<{recordId: string, confidence: number, reasons: string[]}>, reason: string}}}
 */
export function createContinuityResolver({ continuity, thresholds = {}, includeInactive = false } = {}) {
  const store = continuity ?? {}
  const limits = { ...RESOLVER_THRESHOLDS, ...thresholds }
  const canListRecords = typeof store.listRecords === 'function'
  const canGetRecord = typeof store.getRecord === 'function'
  const canListEntities = typeof store.listEntities === 'function'
  const canListEpisodes = typeof store.listEpisodes === 'function'

  const finish = (status, ranked, limit, reason) => ({
    status,
    matches: ranked.slice(0, limit).map(({ recordId, confidence, reasons }) => ({ recordId, confidence, reasons })),
    reason,
  })

  const readRecord = (recordId, characterId) => {
    if (!canGetRecord) return null
    const record = safe(() => store.getRecord(recordId, { characterId }), null)
    if (!record) return null
    // 本地再校验一次归属：兼容不守角色边界的假 store / 旧实现。
    if (cleanId(record.recordId) !== recordId || cleanId(record.characterId) !== characterId) return null
    return record
  }

  const scanRecords = (characterId) => {
    if (!canListRecords) return []
    const rows = safe(() => store.listRecords({ characterId, limit: SCAN_LIMIT }), [])
    if (!Array.isArray(rows)) return []
    return rows.filter((row) => row && cleanId(row.recordId).length > 0 && cleanId(row.characterId) === characterId)
  }

  const resolve = (input = {}) => {
    const characterId = cleanId(input?.characterId)
    if (characterId.length === 0) {
      return { status: 'unresolved', matches: [], reason: 'missing-character' }
    }

    const message = normalize(input?.text)
    const messageCompact = compact(message)
    const messageTokens = tokenize(message)
    const entityIds = uniqueIds(input?.entityIds)
    const episodeIds = uniqueIds(input?.episodeIds)
    const explicitRecordId = cleanId(input?.explicitRecordId)
    const limit = clampLimit(input?.limit)
    const hasInput =
      messageCompact.length > 0 || entityIds.length > 0 || episodeIds.length > 0 || explicitRecordId.length > 0

    // 没有任何可用输入：这不是「无关」，而是「无法判断」，绝不拿最近记录顶替。
    if (!hasInput) return { status: 'unresolved', matches: [], reason: 'no-signal' }
    if (!canListRecords && !canGetRecord) {
      return { status: 'unresolved', matches: [], reason: 'resolver-unavailable' }
    }

    // 关联 id 只读一次，避免同一条记录被重复查询。
    const entityLinks = new Map()
    const episodeLinks = new Map()
    const linkedIds = (recordId, cache, listFn, canList, key) => {
      if (cache.has(recordId)) return cache.get(recordId)
      const ids = new Set()
      if (canList) {
        const links = safe(() => listFn(recordId, { characterId }), [])
        for (const link of Array.isArray(links) ? links : []) {
          if (!link) continue
          const owner = cleanId(link.characterId)
          if (owner.length > 0 && owner !== characterId) continue
          const id = cleanId(link[key])
          if (id.length > 0) ids.add(id)
        }
      }
      cache.set(recordId, ids)
      return ids
    }
    const linkedEntityIds = (recordId) =>
      linkedIds(recordId, entityLinks, (id, scope) => store.listEntities(id, scope), canListEntities, 'entityId')
    const linkedEpisodeIds = (recordId) =>
      linkedIds(recordId, episodeLinks, (id, scope) => store.listEpisodes(id, scope), canListEpisodes, 'episodeId')

    /** 给一条记录打分：证据只来自显式/标题/实体/Episode/关键词，彼此独立叠加。 */
    const evaluate = (record) => {
      const recordId = cleanId(record.recordId)
      const evidence = []

      const title = titleEvidence(messageCompact, record.title)
      if (title) evidence.push(title)

      for (const entityId of entityIds) {
        if (linkedEntityIds(recordId).has(entityId)) {
          evidence.push({ key: `entity:${entityId}`, weight: RESOLVER_EVIDENCE_WEIGHTS.entity, reason: `entity:${entityId}` })
        }
      }
      for (const episodeId of episodeIds) {
        if (linkedEpisodeIds(recordId).has(episodeId)) {
          evidence.push({ key: `episode:${episodeId}`, weight: RESOLVER_EVIDENCE_WEIGHTS.episode, reason: `episode:${episodeId}` })
        }
      }

      const keyword = keywordEvidence(messageTokens, tokenize(record.title))
      if (keyword) evidence.push(keyword)

      if (evidence.length === 0) return null
      const confidence = round3(combine(evidence.map((item) => item.weight)))
      if (confidence < limits.candidate) return null
      return {
        recordId,
        confidence,
        reasons: evidence.map((item) => item.reason),
        evidenceKeys: evidence.map((item) => item.key),
      }
    }

    const records = scanRecords(characterId)
    const byId = new Map()
    for (const record of records) byId.set(cleanId(record.recordId), record)

    // 1) 显式 record_id：最高置信，直接 matched（显式点名 = 调用方已经确定事项）。
    //    已完成/归档记录也允许被显式命中（re-open 语义），但绝不自动匹配。
    const explicit = explicitRecordId.length > 0 ? readRecord(explicitRecordId, characterId) : null
    if (explicit) {
      byId.set(cleanId(explicit.recordId), explicit)
      const others = []
      for (const record of byId.values()) {
        if (cleanId(record.recordId) === cleanId(explicit.recordId)) continue
        if (!includeInactive && !isActiveRecord(record)) continue
        const scored = evaluate(record)
        if (scored) others.push(scored)
      }
      others.sort(compareRanked)
      const matches = [{ recordId: cleanId(explicit.recordId), confidence: 1, reasons: ['explicit-record-id'] }, ...others]
      return finish('matched', matches, limit, 'explicit-record-id')
    }
    // v3.8.1（P4V-14）：显式 id 不存在时不得改判到其它文本命中的记录。
    if (explicitRecordId.length > 0) {
      return { status: 'new_record', matches: [], reason: 'explicit-record-id-missing' }
    }

    // 2) 普通识别：只看未结束事项；排序与「最近更新」完全无关。
    const ranked = []
    for (const record of byId.values()) {
      if (!includeInactive && !isActiveRecord(record)) continue
      const scored = evaluate(record)
      if (scored) ranked.push(scored)
    }
    ranked.sort(compareRanked)

    if (ranked.length === 0) {
      if (explicitRecordId.length > 0) {
        // 给了 id 但当前角色下没有这条记录（不存在或属于别人）：只能建议新建。
        return { status: 'new_record', matches: [], reason: 'explicit-record-id-missing' }
      }
      const matters = entityIds.length > 0 || episodeIds.length > 0 || hasMatterSignal(message)
      if (matters) {
        return {
          status: 'new_record',
          matches: [],
          reason: records.length === 0 ? 'no-existing-record' : 'no-matching-record',
        }
      }
      return {
        status: 'unrelated',
        matches: [],
        reason: records.length === 0 ? 'no-existing-record' : 'no-matching-record',
      }
    }

    const top = ranked[0]
    const second = ranked[1]
    const strong = ranked.filter((item) => item.confidence >= limits.match)

    // 3) 多个记录都达到强证据：共享来源 = 分不清（ambiguous）；来源独立 = 多事项（multi_related）。
    if (strong.length >= 2) {
      if (sharesEvidence(strong)) return finish('ambiguous', ranked, limit, 'shared-evidence')
      return finish('multi_related', ranked, limit, 'independent-evidence')
    }

    if (strong.length === 1) {
      if (second && second.confidence >= limits.candidate && top.confidence - second.confidence < limits.nearTie) {
        return finish('ambiguous', ranked, limit, sharesEvidence(ranked) ? 'shared-evidence' : 'near-tie')
      }
      return finish('matched', ranked, limit, 'strong-evidence')
    }

    // 4) 只有中置信证据：两个候选接近时仍是 ambiguous，否则 candidate。
    if (second && top.confidence - second.confidence < limits.nearTie) {
      return finish('ambiguous', ranked, limit, sharesEvidence(ranked) ? 'shared-evidence' : 'near-tie')
    }
    return finish('candidate', ranked, limit, 'weak-evidence')
  }

  return { resolve }
}
