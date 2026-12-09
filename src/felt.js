/**
 * 深月桌面脑：**即时体验 X / felt**（v2.3.7 / 心智回路 P2）。
 *
 * 设计真源：`docs/DESIGN-mind-loop-v0.3.md` §6（两层、7 词表、判定顺序、反编造、元认知），
 * v0.6 §6 / v0.7 §6 沿用。
 *
 * 边界（`DESIGN-wenyou-boundary.md` §1）：felt 属于"通用体验"的 brain 侧最小实现——
 * 每轮稀疏标签（最多 2 个）+ episode 快照；**默认关闭（`feltEnabled:false`）**，
 * 开启后只影响措辞约束，不写 `wy_*`、不引入任何叙事概念。
 *
 * 7 个标签、**固定判定顺序**：
 *   1 拿不准（conf<0.5 或证据冲突；可叠加"好奇"）
 *   2 被顶（用户否定/打断）
 *   3 被认可（用户确认/致谢）
 *   4 好奇（新信息且 energy ≥ 0.5）
 *   5 疲惫（energy < 0.3 或连续轮次过多）
 *   6 平静（默认；无 X 且 |valence−0.5|<0.15 → 不描写情绪）
 *   7 说不上来（多标签冲突或全部低于阈值 → 如实说，不编词）
 *
 * 反编造：插件没有 assistant 输出后置 hook，所以只做 **prompt 软约束 + 可观测**：
 * 注入"只用这些词、不新增情绪词"；`平静` 时明确"不描写情绪"。
 *
 * 元认知：只保留已有的两条（`conf<0.4` → 没把握；`sourceKind=inferred` → 猜的），
 * **不新增 access 版**（access shadow 阶段不下"想不起来了"的结论）。
 */

/** 固定词表（7 个；顺序即判定顺序）。 */
export const FELT_LABELS = Object.freeze(['拿不准', '被顶', '被认可', '好奇', '疲惫', '平静', '说不上来'])

/** 每轮最多几个标签。 */
export const FELT_MAX_LABELS = 2

/** 标签低于该强度视为"不够格"（全部不够格 → 说不上来）。 */
export const FELT_MIN_INTENSITY = 0.2

/** 默认阈值（先手调，之后用对话样本回归）。 */
export const FELT_THRESHOLDS = Object.freeze({
  /** 拿不准：置信度低于它。 */
  uncertain: 0.5,
  /** 好奇：energy 至少这么高。 */
  curiosityEnergy: 0.5,
  /** 疲惫：energy 低于它。 */
  tiredEnergy: 0.3,
  /** 疲惫：连续轮次超过它。 */
  tiredTurns: 10,
  /** 平静：|valence−0.5| 小于它时不描写情绪。 */
  calmValence: 0.15,
})

/** 元认知措辞（只约束"记忆类断言"；不新增 access 版）。 */
export const METACOGNITION_LINES = Object.freeze({
  lowConf: '（没把握）',
  inferred: '（推测）',
  hint: '（不确定的记忆要明说没把握/是猜的。）',
})

function clamp01(value, fallback = 0.5) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(1, Math.max(0, number))
}

function round2(value) {
  return Math.round(value * 100) / 100
}

/**
 * 投射 felt（纯函数）：按固定顺序判定，**每轮最多 2 个**。
 *
 * @param {object} [input]
 * @param {{valence?: number, energy?: number, affection?: number}} [input.mood] 助手侧当前情绪（0..1）。
 * @param {{conf?: number, corrected?: boolean, confirmed?: boolean, thanks?: boolean,
 *          interrupted?: boolean, newInfo?: boolean, conflict?: boolean, turns?: number}} [input.signals]
 *   本轮信号（全部来自**已有**信号：事实确认/否定、新信息、情绪聚合；不新造事件）。
 * @param {Partial<typeof FELT_THRESHOLDS>} [input.thresholds]
 * @returns {{labels: Array<{label: string, intensity: number}>, describe: boolean,
 *            reason: string, heuristic: boolean}}
 *   `describe:false` 表示"平静，不描写情绪"。
 */
export function projectFelt(input = {}) {
  const mood = input.mood ?? {}
  const signals = input.signals ?? {}
  const thresholds = { ...FELT_THRESHOLDS, ...(input.thresholds ?? {}) }
  const valence = clamp01(mood.valence, 0.5)
  const energy = clamp01(mood.energy, 0.6)
  const affection = clamp01(mood.affection, 0.5)
  const conf = clamp01(signals.conf, 0.5)
  const turns = Number.isFinite(Number(signals.turns)) ? Number(signals.turns) : 0
  const labels = []
  const add = (label, intensity) => {
    if (labels.some((item) => item.label === label)) return
    labels.push({ label, intensity: round2(clamp01(intensity, 0.3)) })
  }

  // 多标签冲突（被顶 + 被认可同时出现）→ 说不上来（如实说，不编词）。
  // 先于固定顺序判断：两种相反信号并存时，任何单一标签都是编造。
  if (signals.corrected === true && signals.confirmed === true) {
    add('说不上来', 0.4)
    return { labels, describe: true, reason: 'conflict', heuristic: true }
  }

  // 1. 拿不准（conf 低 / 证据冲突）→ 可叠加"好奇"。
  if (conf < thresholds.uncertain || signals.conflict === true) {
    add('拿不准', 1 - conf)
    if (signals.newInfo === true && energy >= thresholds.curiosityEnergy) add('好奇', 0.6)
  } else if (signals.corrected === true || signals.interrupted === true) {
    // 2. 被顶：用户否定/打断 → 先澄清不辩解。
    add('被顶', 1 - valence)
  } else if (signals.confirmed === true || signals.thanks === true) {
    // 3. 被认可：用户确认/致谢 → 简短回应不邀功。
    add('被认可', Math.max(0.3, affection))
  } else if (signals.newInfo === true && energy >= thresholds.curiosityEnergy) {
    // 4. 好奇：新信息且精力够 → 追问一个点。
    add('好奇', 0.6)
  } else if (energy < thresholds.tiredEnergy || (turns > thresholds.tiredTurns && turns > 0)) {
    // 5. 疲惫：收缩篇幅、提议暂停。
    add('疲惫', 1 - energy)
  }

  // 多标签冲突（上面已提前处理；这里兜底）→ 说不上来。
  const names = labels.map((item) => item.label)
  if (names.includes('被顶') && names.includes('被认可')) {
    labels.length = 0
    add('说不上来', 0.4)
  }

  // 全部低于阈值：够格标签为空 → 说不上来（但如果本来就是"平静"语境，见下）。
  const strong = labels.filter((item) => item.intensity >= FELT_MIN_INTENSITY)
  if (strong.length === 0) {
    labels.length = 0
    // 6. 平静：默认；无 X 且 |valence−0.5| < calmValence → 不描写情绪。
    if (Math.abs(valence - 0.5) < thresholds.calmValence) {
      add('平静', 0.2)
      return { labels, describe: false, reason: 'calm', heuristic: true }
    }
    // 7. 说不上来：如实说，不编词。
    add('说不上来', 0.4)
    return { labels, describe: true, reason: 'unclear', heuristic: true }
  }
  labels.length = 0
  for (const item of strong.slice(0, FELT_MAX_LABELS)) labels.push(item)
  return { labels, describe: true, reason: 'projected', heuristic: true }
}

/** 标签数组的中文串（`拿不准/好奇`）。 */
export function feltLabelText(labels) {
  const list = Array.isArray(labels) ? labels : []
  return list
    .map((item) => (typeof item === 'string' ? item : item?.label))
    .filter((label) => typeof label === 'string' && label.length > 0)
    .slice(0, FELT_MAX_LABELS)
    .join('/')
}

/**
 * 注入用的约束行（v0.3 §6.3 的"prompt 软约束"）。
 *
 * @param {{labels: Array<{label: string, intensity: number}>, describe?: boolean}} felt
 * @returns {string} 空串表示不注入。
 */
export function renderFeltLine(felt) {
  const text = feltLabelText(felt?.labels)
  if (text.length === 0) return ''
  if (felt?.describe === false || text === '平静') {
    return `【即时】当前感受：${text}（不描写情绪；只用这个标签，不新增情绪词）`
  }
  return `【即时】当前感受：${text}（只说这些，不新增情绪词；没把握就说没把握，别猜）`
}

/** 元认知两条（已有的两条；**不新增 access 版**）。 */
export function metacognitionLines({ conf, sourceKind } = {}) {
  const lines = []
  if (Number.isFinite(Number(conf)) && Number(conf) < 0.4) lines.push('我没把握')
  if (sourceKind === 'inferred') lines.push('这是我猜的')
  return lines
}

/** episode 快照（存 JSON 用；带 heuristic 标记）。 */
export function feltSnapshot(felt) {
  const labels = Array.isArray(felt?.labels) ? felt.labels : []
  return {
    labels: labels.slice(0, FELT_MAX_LABELS).map((item) => ({
      label: String(item?.label ?? ''),
      intensity: round2(clamp01(item?.intensity, 0.3)),
    })),
    describe: felt?.describe !== false,
    heuristic: true,
    at: new Date().toISOString(),
  }
}

/**
 * 从"本轮用户文本 + 情绪"得到 felt（服务层复用；全部信号都是已有的）。
 *
 * @param {{mood?: object, userText?: string, feedback?: 'confirm'|'deny'|null, turns?: number,
 *          conf?: number, sourceKind?: string, conflict?: boolean}} input
 */
export function feltForTurn(input = {}) {
  const userText = String(input.userText ?? '').trim()
  const feedback = input.feedback ?? null
  const newInfo = userText.length >= 4 && feedback === null
  return projectFelt({
    mood: input.mood,
    signals: {
      conf: input.conf,
      corrected: feedback === 'deny',
      confirmed: feedback === 'confirm',
      newInfo,
      conflict: input.conflict === true,
      turns: input.turns,
    },
  })
}
