#!/usr/bin/env node
/**
 * access-explain：只读工具——把 brain.db 里最近的 episodes / facts 按 access 公式算分并打印，
 * 用于 shadow 阶段对拍（旧三套打分器 vs access 排序）。
 *
 * 用法：
 *   node tools/access-explain.mjs
 *   node tools/access-explain.mjs --query "患者张三 复诊" --limit 8
 *   node tools/access-explain.mjs --db "%USERPROFILE%\.dsh\dsh-brain\brain.db"
 *
 * 说明：
 *   - 只读打开（readOnly），不创建/不修改数据库；数据库不存在时打印用法并以 0 退出（方便 CI 冒烟）。
 *   - 只依赖 `node:` 内置模块 + `src/access.js`（纯函数），不 import memory.js/context.js。
 *   - rel 的计算是 memory.js 打分的**近似复刻**（bigram 重叠；无 query 时 rel=0），仅用于对拍排序，
 *     不是线上真值；真值以 shadow 阶段 context.js 写出的 recall-explain 日志为准。
 *   - exposure 取 `recall_item_stats.injected`；没有该表/行时按 0（不罚）。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import {
  DEFAULT_QUOTA,
  TAU_DAYS,
  exposurePenalty,
  formatExplain,
  normalizeRec,
  quotaPick,
  scoreAccess,
  shadowCompare,
  toAccess,
} from '../src/access.js'

const USAGE = `access-explain：按 access 公式给 brain.db 里的 episodes / facts 算分（只读，shadow 对拍用）

用法：
  node tools/access-explain.mjs [--db <brain.db>] [--query <当前用户输入>] [--limit <N>]

选项：
  --db <路径>     默认 %USERPROFILE%\\.dsh\\dsh-brain\\brain.db
  --query <文本>   当前用户输入；参与 rel(bigram 重叠)。不给时 rel=0，只能对拍 rec/imp/配额
  --limit <N>     每类最多显示几条（默认 8）
  -h, --help      打印本用法

公式（docs/DESIGN-mind-loop-v0.3 §5.2 / v0.5 §5.2 / v0.7 §5）：
  access = clamp01(0.30·rec + 0.35·rel + 0.20·imp + 0.10·goal + 0.05·mood − inh)
  rec    = [(1+ln(1+n))·exp(−Δt/τ)] / (1+ln(1+capN))，capN=50
  τ      = episode 14d / fact 90d / entity 180d
  曝光   = 排序分 × 1/(1+0.3·ln(1+exposure))
  goal / mood 目前无数据源（G/X 未实现），一律按 0（宁缺毋滥）
`

/** 解析命令行。 */
function parseArgs(argv) {
  const options = { dbFile: '', query: '', limit: 8, help: false }
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (token === '--db') {
      options.dbFile = argv[index + 1] ?? ''
      index += 1
    } else if (token === '--query' || token === '-q') {
      options.query = argv[index + 1] ?? ''
      index += 1
    } else if (token === '--limit') {
      const value = Number(argv[index + 1])
      options.limit = Number.isFinite(value) && value > 0 ? Math.min(100, Math.round(value)) : 8
      index += 1
    } else if (token === '-h' || token === '--help') {
      options.help = true
    }
  }
  return options
}

/** 默认数据库路径（与 docs/DETAIL.md 一致）。 */
function defaultDbFile() {
  return path.join(os.homedir(), '.dsh', 'dsh-brain', 'brain.db')
}

/** 只读打开；不存在返回 undefined（调用方打印用法退出 0）。 */
function openDb(dbFile) {
  const resolved = path.resolve(dbFile)
  if (!fs.existsSync(resolved)) return { resolved, db: undefined }
  let db
  try {
    db = new DatabaseSync(resolved, { readOnly: true })
  } catch {
    // WAL 头存在但 -shm/-wal 缺失时 readOnly 可能失败；退化为普通打开（仍只跑 SELECT）。
    db = new DatabaseSync(resolved)
  }
  return { resolved, db }
}

/** 安全查询：缺表/旧库返回 []。 */
function rows(db, sql, params = []) {
  try {
    return db.prepare(sql).all(...params)
  } catch {
    return []
  }
}

/** 文本归一化（近似 memory.js 的 normalizeFactText：只留字母/数字/汉字）。 */
function normalizeText(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '')
}

/** 字符二元组。 */
function bigrams(text) {
  const value = normalizeText(text)
  const grams = new Set()
  for (let index = 0; index + 1 < value.length; index += 1) grams.add(value.slice(index, index + 2))
  return grams
}

/** 天数差。 */
function ageDaysOf(at, now) {
  const parsed = Date.parse(at ?? '')
  return Number.isFinite(parsed) ? Math.max(0, (now - parsed) / 86400000) : 14
}

/** 单行截断。 */
function oneLine(text, max = 44) {
  const flat = String(text ?? '').replace(/\s+/gu, ' ').trim()
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`
}

/** id → exposure（recall_item_stats.injected）。 */
function exposureMap(db) {
  const map = new Map()
  for (const row of rows(db, 'SELECT memory_id, injected FROM recall_item_stats')) {
    if (typeof row.memory_id === 'string') map.set(row.memory_id, Number(row.injected) || 0)
  }
  return map
}

/** 把一组候选打成带 access 分项的条目。 */
function scoreEntries(kind, candidates, query, now) {
  const queryGrams = bigrams(query)
  const tau = TAU_DAYS[kind] ?? TAU_DAYS.episode
  return candidates.map((candidate) => {
    const ageDays = ageDaysOf(candidate.at, now)
    const legacyRecency = 1 / (1 + ageDays / 14)
    let relevance = 0
    if (queryGrams.size > 0) {
      const haystack = kind === 'episode' ? `${candidate.terms} ${candidate.summary}` : candidate.text
      const grams = bigrams(haystack)
      let overlap = 0
      for (const gram of queryGrams) if (grams.has(gram)) overlap += 1
      const denominator =
        kind === 'episode' ? Math.min(queryGrams.size, 12) : Math.min(queryGrams.size, Math.max(1, grams.size))
      relevance = Math.min(1, overlap / Math.max(1, denominator))
    }
    const legacy = {
      relevance,
      recency: legacyRecency,
      ...(kind === 'episode'
        ? { salience: Number(candidate.salience) || 0.5 }
        : { weight: Number(candidate.weight) || 0.5, kind: candidate.kind }),
    }
    const parts = toAccess({ kind, legacy })
    // rec 用真·归一化公式（引用次数 + τ 衰减），而不是旧的 1/(1+Δt/14)。
    parts.rec = normalizeRec(candidate.exposure, ageDays, tau)
    const penalty = exposurePenalty(candidate.exposure)
    const base = scoreAccess(parts)
    return {
      id: candidate.id,
      kind,
      ageDays,
      exposure: candidate.exposure,
      legacy: candidate.legacyScore,
      parts,
      inh: 0,
      access: base,
      penalty,
      final: base * penalty,
      summary: candidate.summary,
    }
  })
}

/** 读 episodes 并算分。 */
function loadEpisodes(db, query, now, limit) {
  const exposures = exposureMap(db)
  const list = rows(
    db,
    'SELECT id, at, summary, salience, terms FROM memory_episodes ORDER BY at DESC, rowid DESC LIMIT ?',
    [Math.max(40, limit * 8)],
  ).map((row) => ({
    id: row.id,
    at: row.at,
    summary: row.summary,
    salience: row.salience,
    terms: typeof row.terms === 'string' ? row.terms : '',
    exposure: exposures.get(row.id) ?? 0,
  }))
  for (const item of list) {
    const legacyRel = episodeLegacyRelevance(item, query)
    item.legacyScore = legacyRel * 0.55 + (Number(item.salience) || 0.5) * 0.3 + (1 / (1 + ageDaysOf(item.at, now) / 14)) * 0.15
  }
  return scoreEntries('episode', list, query, now)
}

/** episode 旧相关度（terms/summary 命中，和 scoreEpisode 同式）。 */
function episodeLegacyRelevance(episode, query) {
  const queryGrams = bigrams(query)
  if (queryGrams.size === 0) return 0
  const terms = String(episode.terms ?? '')
    .split(/\s+/u)
    .filter((term) => term.length > 0)
  const summaryNorm = normalizeText(episode.summary)
  let overlap = 0
  for (const gram of queryGrams) if (terms.includes(gram) || summaryNorm.includes(gram)) overlap += 1
  return Math.min(1, overlap / Math.max(1, Math.min(queryGrams.size, 12)))
}

/** 读 facts 并算分（用 selectFacts 的旧系数）。 */
function loadFacts(db, query, now, limit) {
  const exposures = exposureMap(db)
  const list = rows(
    db,
    'SELECT id, side, kind, text, weight, last_seen_at FROM memory_facts ORDER BY weight DESC, last_seen_at DESC LIMIT ?',
    [Math.max(40, limit * 8)],
  ).map((row) => ({
    id: row.id,
    at: row.last_seen_at,
    text: row.text,
    summary: `${row.side === 'self' ? '我' : '用户'}｜${row.kind}｜${row.text}`,
    kind: row.kind,
    weight: row.weight,
    exposure: exposures.get(row.id) ?? 0,
  }))
  for (const item of list) {
    const queryGrams = bigrams(query)
    const factGrams = bigrams(item.text)
    let overlap = 0
    if (queryGrams.size > 0) for (const gram of queryGrams) if (factGrams.has(gram)) overlap += 1
    const relevance = queryGrams.size > 0 && factGrams.size > 0 ? overlap / Math.min(queryGrams.size, factGrams.size) : 0
    const kindPriority = kindPriorityOf(item.kind)
    const recency = 1 / (1 + ageDaysOf(item.at, now) / 14)
    item.relevance = relevance
    item.kindPriority = kindPriority
    item.legacyScore = (Number(item.weight) || 0.5) * 0.45 + relevance * 0.35 + kindPriority * 0.15 + recency * 0.05
  }
  return scoreEntries('fact', list, query, now)
}

/** selectFacts 的 kind 优先级（与 memory.js:232 KIND_PRIORITY 同步）。 */
function kindPriorityOf(kind) {
  const table = {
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
  }
  return table[kind] ?? 0.3
}

/** 打印一类结果。 */
function printKind(label, entries, limit) {
  console.log(`\n== ${label}（候选 ${entries.length} 条，显示 top ${Math.min(limit, entries.length)}）==`)
  if (entries.length === 0) {
    console.log('  （无数据：先聊几轮让后台消化产出 episodes/facts）')
    return
  }
  const ranked = [...entries].sort((left, right) => right.final - left.final || String(left.id).localeCompare(String(right.id)))
  for (const [index, entry] of ranked.slice(0, limit).entries()) {
    const line = formatExplain({
      rank: index + 1,
      kind: entry.kind,
      score: entry.access,
      parts: entry.parts,
      inh: entry.inh,
    })
    console.log(`${line}`)
    console.log(
      `    legacy=${entry.legacy.toFixed(3)}  exposure=${entry.exposure}  ×曝光惩罚=${entry.penalty.toFixed(3)}  ` +
        `final=${entry.final.toFixed(3)}  age=${entry.ageDays.toFixed(1)}d  ${oneLine(entry.summary ?? '', 44)}`,
    )
  }
  return ranked
}

/** 主流程。 */
function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    console.log(USAGE)
    return 0
  }
  const { resolved, db } = openDb(options.dbFile.length > 0 ? options.dbFile : defaultDbFile())
  if (db === undefined) {
    console.log(`数据库不存在：${resolved}\n（access-explain 是只读对拍工具，不会创建数据库）\n`)
    console.log(USAGE)
    return 0
  }
  try {
    const now = Date.now()
    console.log('access-explain（只读对拍，不改任何排序/数据）')
    console.log(`数据库：${resolved}`)
    console.log(
      `查询词：${options.query.length > 0 ? options.query : '（未给 --query：rel=0，只能对拍 rec/imp/配额）'}`,
    )
    console.log(
      `公式：rec 用 capN=50、τ(episode/fact)=14/90 天；goal/mood 无数据源按 0；曝光 = ×1/(1+0.3·ln(1+n))`,
    )

    const episodes = loadEpisodes(db, options.query, now, options.limit)
    const facts = loadFacts(db, options.query, now, options.limit)
    const rankedEpisodes = printKind('episodes', episodes, options.limit) ?? []
    const rankedFacts = printKind('facts', facts, options.limit) ?? []

    // 配额模拟：和真实接线一致——逐类型配额，其余给跳过原因。
    const pool = [...rankedEpisodes, ...rankedFacts].map((entry) => ({ ...entry, score: entry.final }))
    const quota = quotaPick(pool)
    console.log('\n== 配额模拟（quotaPick）==')
    console.log(`  上限：${JSON.stringify(DEFAULT_QUOTA)}`)
    console.log(`  选中：${quota.picked.length} 条（${JSON.stringify(quota.counts)}）`)
    const skippedQuota = quota.skipped.filter((entry) => entry.reason === 'quota').length
    if (skippedQuota > 0) console.log(`  因配额跳过：${skippedQuota} 条`)

    // shadow 对拍：旧排序 top-N vs access 排序 top-N（同类型内比，不跨类型混排）。
    console.log('\n== shadow 对拍（legacy top-N vs access top-N）==')
    const compareLine = (label, ranked) => {
      const accessTop = ranked
        .slice()
        .sort((left, right) => right.final - left.final || String(left.id).localeCompare(String(right.id)))
        .slice(0, DEFAULT_QUOTA[label.split(' ')[0]] ?? 3)
        .map((entry) => entry.id)
      const legacyTop = ranked
        .slice()
        .sort((left, right) => right.legacy - left.legacy || String(left.id).localeCompare(String(right.id)))
        .slice(0, accessTop.length)
        .map((entry) => entry.id)
      const result = shadowCompare(legacyTop, accessTop)
      console.log(
        `  ${label}：overlap=${result.overlap}/${Math.max(legacyTop.length, accessTop.length)}  jaccard=${result.jaccard.toFixed(2)}  ` +
          `top1Same=${result.top1Same}  overlapRate=${(result.overlapRate * 100).toFixed(0)}%`,
      )
    }
    compareLine('episode', rankedEpisodes)
    compareLine('fact', rankedFacts)
    console.log('\n提示：把 --query 设成真实用户输入、多跑几次，观察 overlapRate 是否稳定 ≥85%（切换判据见 docs/DESIGN-access-shadow.md §5）。')
    return 0
  } finally {
    try {
      db.close()
    } catch {
      /* 关闭失败不影响输出 */
    }
  }
}

process.exitCode = main()
