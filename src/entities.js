/**
 * 深月桌面脑：**实体层**（v2.3.0，schema 6）。
 *
 * ## 解决什么
 *
 * 记忆层是「关于用户」「关于我」两条平铺的线：张三的主诉、李四的处方、你妈的复诊
 * 全混在 `user` 侧的事实里，取回时只能靠字面相似度碰运气。真实工作里对象是**分开的**：
 * 一个患者一条时间线，换个会话照样能接着上次说。
 *
 * 这一层把「对象」抽出来：
 *   - `entities`：患者 / 客户 / 项目 / 宠物…（带别名）
 *   - `entity_turns`：这个对象在哪几轮里被聊过（原文溯源到 memory_turns）
 *   - `entity_facts`：挂在对象上的带时间要点（主诉 / 处方 / 复诊…；v2.3.0 先留接口，
 *     规则只写"轮次关联"，结构化要点留给低频 LLM 或手工补）
 *
 * ## 抽取策略：宁缺毋滥
 *
 * 中文人名没有分隔符，硬抽会把「今天」「这个」当成人名。所以规则只认**明确信号**：
 *   - 身份前缀：`患者张三` / `病人：李姐` / `客户王先生`;
 *   - 敬称后缀：`张三先生` / `李姐`（且整体不是常用词）；
 *   - 已有实体的名字或别名在本轮出现（用于"接着上次说"）。
 *
 * 抽不出来的，不会造假数据；宁可这个对象只被"说过一次"，也不建一张错档案。
 */

import { shortId } from './store.js'
import { normalizeEntityAlias } from './db.js'

/**
 * 实体类型（按身份前缀推断）。
 *
 * v3.5.1（Phase 2 解耦）：`患者 / 病人 / 病号 → patient` 是**医疗领域**的类型词表，
 * 只有启用 `domains.medical` 时才生效；医疗关闭时这些前缀退化为通用 `person`
 * （「患者张三」仍然是一个可识别的人，只是不贴医疗标签）。
 * 核心默认词表见 `CORE_ENTITY_KINDS`，不含任何医疗类型。
 */
export const ENTITY_KINDS = Object.freeze({
  患者: 'patient',
  病人: 'patient',
  病号: 'patient',
  客户: 'client',
  来访者: 'client',
  案主: 'client',
  项目: 'project',
  宠物: 'pet',
})

/** 核心默认实体类型（不含医疗值）。 */
export const CORE_ENTITY_KINDS = Object.freeze({
  客户: 'client',
  来访者: 'client',
  案主: 'client',
  项目: 'project',
  宠物: 'pet',
})

/**
 * 归一化领域开关。
 *
 * 缺省（未传）= 医疗关闭（S6）；只有显式 `domains: { medical: true }` 才开启。
 */
function domainsOf(domains) {
  const value = domains !== null && typeof domains === 'object' ? domains : {}
  return { medical: value.medical === true }
}

/** 按领域开关取实体类型词表（关闭医疗时不返回 `patient`）。 */
export function entityKindsOf(domains) {
  return domainsOf(domains).medical ? ENTITY_KINDS : CORE_ENTITY_KINDS
}

/**
 * 医疗扩展的结构化字段白名单（中医/医疗专用）。核心默认不包含这些字段。
 */
export const MEDICAL_FACT_KINDS = Object.freeze([
  '主诉',
  '症状',
  '辨证',
  '治法',
  '处方',
  '医嘱',
  '复诊',
  '检查',
  '过敏',
])

/** 核心默认结构化字段白名单（通用；不含医疗字段）。 */
export const CORE_FACT_KINDS = Object.freeze(['备注', '要点', '约定', '进展'])

/**
 * 结构化字段的白名单（v2.3.0「睡眠期巩固」用）。
 *
 * 规则抽取只能记住"原话片段"；真正有用的是字段化的东西。v3.5.1 起医疗字段
 * （主诉/辨证/处方…）属于 `MEDICAL_FACT_KINDS`，只在启用 `domains.medical`
 * 时参与解析与写回；核心默认使用 `CORE_FACT_KINDS`。本导出保留「医疗开启时」
 * 的完整列表，用于兼容直接用该常量的旧调用方。
 */
export const ENTITY_FACT_KINDS = Object.freeze([...MEDICAL_FACT_KINDS, '备注'])

/** 按领域开关取结构化字段白名单。 */
export function factKindsOf(domains) {
  return domainsOf(domains).medical ? ENTITY_FACT_KINDS : CORE_FACT_KINDS
}

/**
 * 渲染时**不显示**类型标签的通用 fact.kind（v2.3.1）。
 *
 * 只给「主诉 / 处方 / 复诊…」这类结构化要点加 `[类型]` 前缀；mention/note/备注 是
 * 「轮次关联」或人工补记的兜底类型，加了标签只是噪声。
 */
const GENERIC_FACT_KINDS = new Set(['', 'note', 'mention', '备注', '通用', '普通'])

/**
 * 医疗域结构化抽取的 system prompt（`domains.medical: true` 时使用）。
 * 默认提示词仍然指向医疗字段，保持低层直接调用（测试/旧调用方）的行为。
 */
export const ENTITY_EXTRACT_PROMPT = [
  '你在后台整理一段医患/客户对话里的对象要点。给你若干轮对话和一份已知对象名单。',
  '只输出一个 JSON 对象，不要 Markdown：',
  '{"entities":[{"name":"张三","facts":[{"kind":"主诉","text":"咳嗽三天，夜间加重"},{"kind":"处方","text":"止嗽散加减：紫菀10g、百部10g"}]}]}',
  `kind 只能取：${ENTITY_FACT_KINDS.join(' / ')}。`,
  '要求：只写对话里明确出现的信息；每条 ≤ 40 字；不确定就不写；',
  'name 必须来自给定名单；没有可整理的返回 {"entities":[]}。',
].join('\n')

/**
 * 通用结构化抽取的 system prompt（`domains.medical: false` 时使用）。
 *
 * v3.5.1（Phase 2 解耦）：核心提示词不再出现「医患 / 主诉 / 辨证 / 处方」等医疗措辞，
 * 只描述通用的「对象要点」，字段白名单也用核心的 `CORE_FACT_KINDS`。
 */
export const GENERIC_ENTITY_EXTRACT_PROMPT = [
  '你在后台整理一段对话里的对象要点。给你若干轮对话和一份已知对象名单。',
  '只输出一个 JSON 对象，不要 Markdown：',
  '{"entities":[{"name":"张三","facts":[{"kind":"要点","text":"下周三前给出方案"},{"kind":"约定","text":"周五一起对齐进度"}]}]}',
  `kind 只能取：${CORE_FACT_KINDS.join(' / ')}。`,
  '要求：只写对话里明确出现的信息；每条 ≤ 40 字；不确定就不写；',
  'name 必须来自给定名单；没有可整理的返回 {"entities":[]}。',
].join('\n')

/** 按领域开关取结构化抽取提示词（缺省 = 医疗关闭；只有显式开启医疗才用医疗提示词）。 */
export function entityExtractPromptOf(domains) {
  return domainsOf(domains).medical ? ENTITY_EXTRACT_PROMPT : GENERIC_ENTITY_EXTRACT_PROMPT
}

/** 组装结构化抽取的 messages（纯函数）。 */
export function buildEntityExtractMessages({ turns = [], names = [], domains } = {}) {
  const body = [
    `已知对象：${names.join('、')}`,
    '',
    '对话：',
    ...turns.slice(0, 12).map((turn, index) => {
      const user = flatten(turn?.user ?? '', 300)
      const assistant = flatten(turn?.assistant ?? '', 300)
      return `${index + 1}. 用户：${user}\n   助手：${assistant}`
    }),
  ].join('\n')
  return { system: entityExtractPromptOf(domains), messages: [{ role: 'user', content: body }] }
}

/**
 * 解析模型返回的抽取 JSON（失败返回空数组，绝不抛）。
 *
 * v3.5.1：`options.domains` 控制字段白名单。医疗关闭时白名单只剩核心字段，
 * 但**白名单外的 kind 原样保留**（不再静默改写成「备注」）——核心不再替扩展/
 * 旧数据决定字段名，避免关闭域后存量字段被洗掉。
 */
export function parseEntityExtraction(text, options = {}) {
  const raw = String(text ?? '').replace(/```[a-zA-Z]*\n?/g, '')
  const start = raw.indexOf('{')
  const end = raw.lastIndexOf('}')
  if (start < 0 || end <= start) return []
  let decoded
  try {
    decoded = JSON.parse(raw.slice(start, end + 1))
  } catch {
    return []
  }
  if (!decoded || typeof decoded !== 'object' || !Array.isArray(decoded.entities)) return []
  const allowedKinds = factKindsOf(options.domains)
  const medical = domainsOf(options.domains).medical
  const out = []
  for (const item of decoded.entities) {
    if (!item || typeof item !== 'object') continue
    const name = String(item.name ?? '').trim()
    if (name.length === 0) continue
    const facts = []
    for (const fact of Array.isArray(item.facts) ? item.facts : []) {
      if (!fact || typeof fact !== 'object') continue
      const kindRaw = String(fact.kind ?? '').trim()
      const kind = allowedKinds.includes(kindRaw) ? kindRaw : medical ? '备注' : kindRaw || '备注'
      const factText = flatten(fact.text ?? '', 120)
      if (factText.length === 0) continue
      facts.push({ kind, text: factText })
      if (facts.length >= 8) break
    }
    if (facts.length > 0) out.push({ name, facts })
  }
  return out
}

/** 敬称后缀 → 该后缀不算名字的一部分。 */
const HONORIFICS = ['先生', '女士', '老师', '阿姨', '叔叔', '伯伯', '婶婶', '大姐', '大哥', '哥', '姐']

/** 明显不是名字的词（防止「今天先生」这种误抽）。 */
const NOT_NAMES = new Set([
  '今天', '明天', '昨天', '上午', '下午', '晚上', '这个', '那个', '现在', '刚才',
  '情况', '问题', '时候', '样子', '地方', '东西', '病历', '处方', '复诊', '随访',
])

/**
 * 一定不是名字的词（v2.3.1）：量词 / 代词 / 虚词 / 通用称呼。
 *
 * 用户实际看到的是「一个」「不是」「一起」「这些」被当成对象建了档。原来只有 15 个
 * 词的 NOT_NAMES 挡不住量词和指示代词，`pickName` 又会把 1 个字兜底成名字；这里把
 * 高频虚词一次列全，宁可少建一个对象，也不建错档案。
 */
const BAD_NAMES = new Set([
  '一个', '一位', '这位', '那位', '各位', '每个', '某个', '一起', '一些', '这些', '那些',
  '我们', '你们', '他们', '她们', '它们', '这个', '那个', '这里', '那里', '现在', '今天',
  '明天', '昨天', '时候', '问题', '情况', '东西', '地方', '样子', '不是', '没有', '什么',
  '怎么', '为何', '因为', '所以', '但是', '如果', '已经', '还是', '就是', '可以', '应该',
  '需要', '觉得', '知道', '看到', '听到', '上次', '下次', '这次', '那次', '朋友', '大夫',
  '医生', '护士', '老师', '阿姨', '叔叔', '大姐', '大哥', '对方', '自己', '别人',
])

/** 名字首字不能是数量/指示字（`一个`/`这位` 这类候选的第一道闸）。 */
const QUANTITY_HEAD_CHARS = new Set('一二三四五六七八九十几每各某这那上下多少'.split(''))

/**
 * 名字里不该出现的常用字（动词/代词/虚词）。
 *
 * 中文没有分隔符，`患者张三今天来复诊` 用正则会把整串都吃掉；于是先取 1–3 字候选，
 * 再按「首字是姓 + 不含这些常用字」筛一遍，宁可退回短名字也不建错档案。
 */
const STOP_NAME_CHARS = new Set(
  '的了在是我你他她它们这那今明昨上下上来去说问讲要会能想把被给和与就都也很还不没个之其所以因为但如果已经过着到从对为以时候情况问题复诊随访'.split(
    '',
  ),
)

/** 常见姓氏（只用于 2 字以上的名字做首字校验）。 */
const SURNAMES = new Set(
  '王李张刘陈杨黄赵吴周徐孙马朱胡郭何高林罗郑梁谢宋唐许韩冯邓曹彭曾肖田董袁潘于蒋蔡余杜叶程苏魏吕丁任沈姚卢姜崔钟谭陆汪范金石廖贾夏韦付方白邹孟熊秦邱江尹薛闫段雷侯龙史陶黎贺顾毛郝龚邵万钱严覃武戴莫孔向汤欧阳司马诸葛'.split(
    '',
  ),
)

/** 名字长度上限（汉字/字母都算一个字符）。 */
const MAX_NAME_CHARS = 12

/**
 * v2.3.3：**通用症状词表** —— 用户通常不知道患者姓名（「这个病人头晕三天」），
 * 所以对象不能只靠名字识别。这里只用通用症状词，不绑定任何科室；调用方可自行扩展。
 */
export const CASE_SYMPTOM_TERMS = Object.freeze([
  '头晕', '头痛', '头疼', '偏头痛', '眩晕', '咳嗽', '咳痰', '发烧', '发热', '低烧', '高烧',
  '咽痛', '嗓子疼', '鼻塞', '流鼻涕', '胃胀', '胃痛', '腹胀', '腹痛', '腹泻', '便秘',
  '恶心', '呕吐', '反酸', '烧心', '食欲不振', '失眠', '多梦', '嗜睡', '乏力', '疲劳',
  '胸闷', '心悸', '心慌', '气短', '气喘', '腰痛', '腿麻', '关节痛', '水肿', '口干', '口苦',
  '盗汗', '怕冷', '出汗', '皮疹', '瘙痒', '过敏', '月经', '痛经', '白带', '尿频', '尿痛', '便血',
])

/** 患者语境词（出现这些才算「在说某个患者」）。 */
const CASE_CONTEXT_RE = /患者|病人|病号|这位|那位|对方|他|她|复诊|来看|又来|主诉|病例|一例/u
/** 强语境词（有它就不怕句首是「我」）。 */
const CASE_STRONG_CONTEXT_RE = /患者|病人|病号|复诊|主诉|病例/u
/** 显式换人（另一个病人 / 换个病人 / 下一位…）。 */
const CASE_SWITCH_RE = /另一个|换个|换一个|下一个|下一位|又来一个|新病人|另一位|又一例|再看一个/u

/**
 * 从一条用户消息里抽「病例锚」（v2.3.3）。
 *
 * 规则（宁缺毋滥）：
 *   - 必须命中一个症状词；
 *   - 必须有患者语境词；
 *   - 句首是「我/咱/本人」且没有强语境词 → 这是用户自己的症状，不建病例；
 *   - 锚点取最长的症状词（更具体、更稳定），并标记是否显式换人。
 *
 * @param {string} text 用户消息。
 * @returns {{anchor: string, switched: boolean}|null}
 */
export function extractCaseAnchor(text) {
  const source = String(text ?? '')
  if (source.trim().length === 0) return null
  const symptoms = CASE_SYMPTOM_TERMS.filter((term) => source.includes(term))
  if (symptoms.length === 0) return null
  if (!CASE_CONTEXT_RE.test(source)) return null
  const strong = CASE_STRONG_CONTEXT_RE.test(source)
  if (!strong && /^\s*(我|咱|本人)/u.test(source)) return null
  const anchor = [...symptoms].sort((left, right) => right.length - left.length)[0]
  return { anchor, switched: CASE_SWITCH_RE.test(source) }
}

/**
 * 候选名是否达到「可以建号」的门槛（v2.3.1）。
 *
 * 规则抽取的所有入口（前缀、敬称后缀、resolve 提及）都要过这一关，避免
 * `add()` 只管长度和 15 个词的 NOT_NAMES 就放行。长度下限从 1 收到 2：
 * 单字名在中文里几乎都是虚词/量词的残片（`一`、`有`），且 `resolveMentions`
 * 本来就要求 ≥2 字，建出来也永远接不上，属于纯污染。
 *
 * @param {string} name 候选名（已去空白）。
 * @param {string} [kind] 实体类型（保留给后续按类型分档，当前不区分）。
 * @returns {boolean}
 */
function isAcceptableName(name, kind) {
  const value = String(name ?? '').trim()
  if (value.length < 2 || value.length > MAX_NAME_CHARS) return false
  if (NOT_NAMES.has(value) || BAD_NAMES.has(value)) return false
  if ([...value].some((char) => STOP_NAME_CHARS.has(char))) return false
  if (QUANTITY_HEAD_CHARS.has(value[0])) return false
  // 项目/宠物等非人对象的名字同样不许是纯数字（前缀正则已挡，这里兜底）。
  if (/^[\d.]+$/.test(value)) return false
  // kind 目前不影响判定；保留参数是为了和调用点签名一致、后续按类型加分档。
  void kind
  return true
}

/** 纯 ASCII 名字（英文名/项目代号）：匹配时要求左右不是字母数字。 */
const ASCII_NAME_RE = /^[A-Za-z0-9]+$/

/**
 * 提及边界校验（v2.3.1）。
 *
 * 中文没有词边界，只能靠「名字已过白名单」兜底；英文/数字代号则需要真正的边界，
 * 否则 `Tom` 会命中 `Tomcat`。
 */
function mentionBoundaryOk(source, name) {
  if (!ASCII_NAME_RE.test(name)) return source.includes(name)
  let index = source.indexOf(name)
  while (index >= 0) {
    const before = index === 0 ? '' : source[index - 1]
    const after = index + name.length >= source.length ? '' : source[index + name.length]
    if (!/[A-Za-z0-9]/.test(before) && !/[A-Za-z0-9]/.test(after)) return true
    index = source.indexOf(name, index + 1)
  }
  return false
}

/**
 * 指代词集合（v2.3.1）：只有出现这些词，才允许把「上一个焦点对象」当成本轮对象。
 * 没有指代信号的无名轮次一律不注入对象档案（宁可不提，也不要串到别人身上）。
 */
const ANAPHOR_RE = /他|她|它|这位|那位|这个|那个|该患者|该客户|此对象/u

/** 去掉名字末尾的敬称。 */
function stripHonorific(name) {
  let value = String(name ?? '').trim()
  // 只去**多字**敬称（先生/女士/老师…）；「李姐」「王哥」这种单字称呼本身就是代号，保留。
  for (const honorific of HONORIFICS) {
    if (honorific.length < 2) continue
    if (value.length > honorific.length && value.endsWith(honorific)) {
      value = value.slice(0, -honorific.length)
      break
    }
  }
  return value
}

/** 复姓（3 字名只在这些前缀下启用）。 */
const COMPOUND_SURNAMES = [
  '欧阳', '司马', '诸葛', '上官', '东方', '独孤', '南宫', '西门', '夏侯', '皇甫',
  '尉迟', '公孙', '长孙', '宇文', '司徒', '令狐', '慕容', '端木', '百里', '东郭',
]

/** 名字片段是否干净（不含常用字/停用词）。 */
function isCleanName(candidate) {
  if (candidate.length === 0) return false
  if ([...candidate].some((char) => STOP_NAME_CHARS.has(char))) return false
  return !NOT_NAMES.has(candidate)
}

/**
 * 从一段连续汉字里挑一个像名字的片段。
 *
 * 为什么**优先 2 字**：中文没分隔符，`患者张三主诉咳嗽` 取 3 字会变成「张三主」。
 * 2 字（姓 + 单名）是多数情况，且**同一个人每次都会被截成同样的名字**，档案不会裂。
 * 3 字只在复姓（欧阳/司马…）或「姓 + 多字敬称」（王先生）时启用。
 *
 * @param {string} raw 连续字符（已排除标点/空白）。
 * @param {{requireSurname?: boolean}} [options]
 */
function pickName(raw, { requireSurname = true } = {}) {
  const text = String(raw ?? '')
  if (text.length === 0) return ''

  if (requireSurname) {
    // 1) 姓 + 多字敬称：王先生 / 李女士（敬称是代号的一部分）
    for (const honorific of HONORIFICS) {
      if (honorific.length < 2) continue
      if (SURNAMES.has(text[0]) && text.startsWith(honorific, 1)) {
        return text.slice(0, 1 + honorific.length)
      }
    }
    // 2) 复姓 + 单名：欧阳明
    for (const compound of COMPOUND_SURNAMES) {
      if (!text.startsWith(compound)) continue
      const candidate = text.slice(0, compound.length + 1)
      if (candidate.length === compound.length + 1 && isCleanName(candidate)) return candidate
    }
    // 3) 姓 + 单名：张三
    if (text.length >= 2 && SURNAMES.has(text[0]) && isCleanName(text.slice(0, 2))) {
      return text.slice(0, 2)
    }
    // 4) 没有单字兜底：`患者一个…` 曾把「一」建成年档案（v2.3.1 起一律放弃单字名）
    return ''
  }

  // 项目/宠物：2 字优先，其次 3 字；同样不再退单字。
  for (const length of [2, 3]) {
    if (text.length >= length && isCleanName(text.slice(0, length))) return text.slice(0, length)
  }
  return ''
}

/** 把文本压成一行（用于事实/片段展示）。 */
export function flatten(text, maxChars = 120) {
  const flat = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim()
  if (flat.length <= maxChars) return flat
  return `${flat.slice(0, maxChars - 1)}…`
}

/**
 * 从一句话里抽「候选实体」（规则；只认明确信号）。
 *
 * v3.5.1：`options.domains.medical === false` 时医疗身份前缀（患者/病人/病号）
 * 不再产出 `patient` 类型，而是退化为通用 `person`——通用抽取不贴医疗标签，
 * 但人名仍然可识别（不丢信息、不误建医疗档案）。
 */
export function extractEntityCandidates(text, options = {}) {
  const source = String(text ?? '')
  if (source.trim().length === 0) return []
  const found = new Map()
  const kinds = entityKindsOf(options.domains)

  const add = (kind, name) => {
    const clean = name.replace(/\s+/g, '').trim()
    // 统一入口校验（v2.3.1）：长度 2 起、停用词/虚词、首字数量字全在这一关挡掉。
    if (!isAcceptableName(clean, kind)) return
    const key = `${kind}:${clean}`
    if (found.has(key)) return
    found.set(key, { kind, name: clean })
  }

  // 1) 身份前缀：患者张三 / 病人：李姐 / 客户王先生
  const prefixPattern =
    /(患者|病人|病号|客户|来访者|案主|项目|宠物)\s*[:：]?\s*([\u4e00-\u9fa5A-Za-z][\u4e00-\u9fa5A-Za-z0-9]{1,11})/gu
  for (const match of source.matchAll(prefixPattern)) {
    const kind = kinds[match[1]] ?? 'person'
    // 只有「人」才要求首字是常见姓氏；项目/宠物名字随便叫。
    const requireSurname = kind === 'patient' || kind === 'client' || kind === 'person'
    const name = pickName(match[2], { requireSurname })
    if (name.length > 0 && isAcceptableName(name, kind)) add(kind, name)
  }

  // 2) 敬称后缀：张三先生 / 李姐（前缀已经抓到的会去重）
  const prefixChars = '患者病人号客户来访案主项目宠物'
  const suffixPattern = /([\u4e00-\u9fa5]{2,3})(先生|女士|老师|阿姨|叔叔|伯伯|婶婶|大姐|大哥)/gu
  for (const match of source.matchAll(suffixPattern)) {
    const start = match.index ?? 0
    const candidate = match[1]
    // 紧跟在身份前缀后面、或本身以身份字开头（「客户王先生」）时交给规则 1 处理，
    // 否则会被抽成「户王」「客户王」这种假名字。
    if (candidate.length > 0 && prefixChars.includes(candidate[0])) continue
    if (start > 0 && prefixChars.includes(source[start - 1])) continue
    // v2.3.1：`这位大姐`/`一个阿姨` 曾把「这位」「一个」建成对象；后缀规则必须和前缀
    // 规则同一套门槛，并且仍然是「姓 + 名字」才收。
    if (!isAcceptableName(candidate, 'person')) continue
    if (!SURNAMES.has(candidate[0])) continue
    add('person', candidate)
  }

  return [...found.values()]
}

/** 实体名归一化（比较用）。 */
export function normalizeEntityName(name) {
  return String(name ?? '')
    .replace(/\s+/g, '')
    .replace(/[「」“”'"《》()（）]/g, '')
    .trim()
    .toLowerCase()
}

/** 行 → 对象。 */
export function rowToEntity(row) {
  if (!row) return null
  return {
    id: row.id,
    kind: row.kind ?? 'person',
    name: row.name ?? '',
    aliases: String(row.aliases ?? '')
      .split(',')
      .map((item) => item.trim())
      .filter((item) => item.length > 0),
    attrs: row.attrs ?? '{}',
    source: row.source ?? 'rule',
    // v2.3.3：匿名病例按会话区分（命名实体为 null）。
    sessionId: typeof row.session_id === 'string' && row.session_id.length > 0 ? row.session_id : null,
    // v2.3.5（P0.5）：所属角色（旧库缺列时按默认单角色 'self' 兜底）。
    characterId: typeof row.character_id === 'string' && row.character_id.length > 0 ? row.character_id : 'self',
    // v2.6.0（Phase 2.1）：实体状态与合并审计。
    status: typeof row.status === 'string' && row.status.length > 0 ? row.status : 'active',
    mergedInto: typeof row.merged_into === 'string' && row.merged_into.length > 0 ? row.merged_into : null,
    createdAt: row.created_at ?? null,
    updatedAt: row.updated_at ?? null,
  }
}

/** 渲染「当前对象」注入段（纯函数）。 */
export function renderEntitySection(profiles, { maxChars = 400, turnLimit = 3, related = [], domains } = {}) {
  if (!Array.isArray(profiles) || profiles.length === 0) return ''
  const lines = []
  for (const profile of profiles.slice(0, 3)) {
    const facts = (profile.facts ?? []).slice(0, 6)
    const turns = (profile.turns ?? []).slice(0, turnLimit)
    // v2.3.1：既没有要点也没有轮次的对象整块跳过，避免空的「【当前对象 · xxx】」白占预算。
    if (facts.length === 0 && turns.length === 0) continue
    // v2.3.3：匿名病例显示成「未命名患者（病例 · 头晕）」，而不是把症状当人名。
    const medicalEnabled = domains?.medical !== false
    const label = kindLabelOf(profile.kind, { domains })
    const header =
      medicalEnabled && profile.kind === 'case'
        ? `【当前对象 · 未命名患者（病例 · ${profile.name}）】`
        : `【当前对象 · ${profile.name}${label && label !== '对象' ? `（${label}）` : ''}】`
    lines.push(header)
    for (const fact of facts) {
      const at = fact.at ? `${String(fact.at).slice(5, 10)} ` : ''
      // v2.3.1：结构化要点带类型（`- [主诉] 12-09 咳嗽三天`）；note/mention/备注 等
      // 通用类型不显示标签，免得每条都是 `[备注]` 噪声。
      const kind = String(fact.kind ?? '').trim()
      const kindLabel = GENERIC_FACT_KINDS.has(kind) ? '' : `[${kind}] `
      lines.push(`- ${kindLabel}${at}${flatten(fact.text, 80)}`)
    }
    for (const turn of turns) {
      const at = turn.at ? `${String(turn.at).slice(5, 10)} ` : ''
      lines.push(`- ${at}聊到：${flatten(turn.user, 70)}`)
    }
    lines.push('')
  }
  // v2.3.0 激活扩散：当前对象牵扯到的其他对象（同一段对话里一起出现过）。
  if (Array.isArray(related) && related.length > 0) {
    lines.push('【相关对象】')
    for (const item of related.slice(0, 3)) {
      const reason = item.reason ? `（${item.reason}）` : ''
      lines.push(`- ${item.name}${reason}`)
    }
  }
  const text = lines.join('\n').trim()
  if (text.length <= maxChars) return text
  // v2.3.1：超预算按整行丢（从末尾），不做字符级 slice——原来的 `slice(0, maxChars-1)`
  // 会把最后一条要点切成半句（用户看到的「但…」）。
  const kept = []
  for (const row of text.split('\n')) {
    const next = kept.length === 0 ? row : `${kept.join('\n')}\n${row}`
    if (next.length > maxChars) break
    kept.push(row)
  }
  return kept.join('\n').trim()
}

/** 类型的中文名（渲染用）。 */
export function kindLabelOf(kind, { domains } = {}) {
  const medicalEnabled = domains?.medical !== false
  switch (kind) {
    case 'patient':
      return medicalEnabled ? '患者' : '人物'
    case 'client':
      return '客户'
    case 'project':
      return '项目'
    case 'pet':
      return '宠物'
    // v2.3.1：后缀规则建的实体 kind 就是 person，原来掉进 default 显示成「对象」。
    case 'person':
      return '人物'
    // v2.3.3：没有名字、按症状建的匿名病例。
    case 'case':
      return medicalEnabled ? '病例' : '对象'
    default:
      return '对象'
  }
}

/**
 * 实体存取（只碰数据库）。
 *
 * @param {{db: import('node:sqlite').DatabaseSync, log?: Function, now?: () => string}} input
 */
export function createEntityStore({ db, log, now = () => new Date().toISOString(), domains } = {}) {
  // v3.5.1（Phase 2 解耦）：医疗扩展的字段白名单 / 匿名病例分支只在显式开启时生效。
  // v3.8.4（S6）：缺省（未传 domains）= 关闭；医疗套件（case.test 等）显式传 medical:true；
  // memory.js 作为核心入口总是显式传 `{ medical: config.domains.medical }`。
  const medicalEnabled = domainsOf(domains).medical
  const factKinds = medicalEnabled ? ENTITY_FACT_KINDS : CORE_FACT_KINDS
  /** 传给纯函数的领域选项（抽取/解析按同一开关，避免 store 与纯函数不一致）。 */
  const domainOptions = Object.freeze({ domains: Object.freeze({ medical: medicalEnabled }) })
  /** v2.3.5（P0.5）：角色过滤。缺省默认单角色 `'self'`（旧行为逐字不变）。 */
  const characterIdOf = (options = {}) =>
    typeof options?.characterId === 'string' && options.characterId.length > 0 ? options.characterId : 'self'
  const selectAll = db.prepare('SELECT * FROM entities WHERE character_id = ? ORDER BY updated_at DESC LIMIT ?')
  const selectOne = db.prepare('SELECT * FROM entities WHERE id = ?')
  const selectByName = db.prepare('SELECT * FROM entities WHERE name = ? AND character_id = ?')
  // v2.3.1：实体解析不再依赖「按 updated_at 排序的前 N 个」（之前 500/200 的窗口会让
  // 久未提及的对象静默失效）。实体量级是百级，全表读 + JS 过滤比加模糊索引更简单。
  // v2.3.5：全表读也要限定在本角色内（跨角色绝不互相看见）。
  const selectAllRows = db.prepare('SELECT * FROM entities WHERE character_id = ?')
  const selectAllNames = db.prepare('SELECT id, kind, name, aliases FROM entities WHERE character_id = ?')
  const insert = db.prepare(
    'INSERT INTO entities(id, kind, name, aliases, attrs, source, session_id, character_id, created_at, updated_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  )
  const touch = db.prepare('UPDATE entities SET updated_at = ? WHERE id = ?')
  const linkTurnStmt = db.prepare(
    'INSERT OR IGNORE INTO entity_turns(entity_id, turn_id, at, session_id) VALUES(?, ?, ?, ?)',
  )
  const insertFactStmt = db.prepare(
    'INSERT INTO entity_facts(id, entity_id, kind, text, at, turn_id, session_id, created_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?)',
  )
  const factsStmt = db.prepare(
    'SELECT * FROM entity_facts WHERE entity_id = ? ORDER BY COALESCE(at, created_at) DESC LIMIT ?',
  )
  // v2.3.1：去重走 SQL（原来每次 addFact 先取 200 行再 find，实体历史一长就线性变慢）。
  const findFactStmt = db.prepare('SELECT id FROM entity_facts WHERE entity_id = ? AND text = ? LIMIT 1')
  const turnsStmt = db.prepare(
    `SELECT t.id AS turn_id, t.at AS at, t.user_text AS user_text, t.assistant_text AS assistant_text, et.session_id AS session_id
       FROM entity_turns et JOIN memory_turns t ON t.id = et.turn_id
      WHERE et.entity_id = ?
      ORDER BY COALESCE(et.at, t.at) DESC
      LIMIT ?`,
  )
  const countTurnsStmt = db.prepare('SELECT COUNT(*) AS count FROM entity_turns WHERE entity_id = ?')

  // v2.6.0（Phase 2.1）：结构化别名与角色认知。
  const selectAliasesStmt = db.prepare('SELECT * FROM entity_aliases WHERE entity_id = ? ORDER BY created_at DESC')
  const selectAliasesByNormStmt = db.prepare(
    'SELECT * FROM entity_aliases WHERE character_id = ? AND alias_norm = ?',
  )
  const selectAliasesForCharacterStmt = db.prepare(
    'SELECT entity_id, alias_text FROM entity_aliases WHERE character_id = ?',
  )
  const selectAllAliasesStmt = db.prepare('SELECT * FROM entity_aliases WHERE character_id = ?')
  const insertAliasStmt = db.prepare(
    `INSERT OR IGNORE INTO entity_aliases(
       id, character_id, entity_id, alias_text, alias_norm, alias_type, source, confidence, created_at)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  const selectKnowledgeStmt = db.prepare(
    'SELECT * FROM character_entity_knowledge WHERE character_id = ? AND entity_id = ?',
  )
  const upsertKnowledgeStmt = db.prepare(
    `INSERT INTO character_entity_knowledge(
       character_id, entity_id, knowledge_status, first_observed_at, last_observed_at, confidence, private_summary, updated_at)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(character_id, entity_id) DO UPDATE SET
       knowledge_status = excluded.knowledge_status,
       last_observed_at = excluded.last_observed_at,
       confidence = MAX(confidence, excluded.confidence),
       private_summary = CASE
         WHEN excluded.private_summary <> '' THEN excluded.private_summary
         ELSE private_summary
       END,
       updated_at = excluded.updated_at`,
  )

  const ALIAS_TYPES = new Set(['nickname', 'abbreviation', 'description', 'reference'])
  const clampConfidence = (value, fallback = 0.6) => {
    const number = Number(value)
    if (!Number.isFinite(number)) return fallback
    return Math.min(1, Math.max(0, number))
  }
  const rowToAlias = (row) => ({
    id: row.id,
    characterId: row.character_id,
    entityId: row.entity_id,
    text: row.alias_text,
    type: row.alias_type,
    source: row.source,
    confidence: Number(row.confidence) || 0,
    createdAt: row.created_at,
  })

  /** 某角色下的实体列表（默认 `'self'`）。 */
  function list(limit = 50, options = {}) {
    return selectAll.all(characterIdOf(options), Math.max(1, Number(limit) || 50)).map(rowToEntity)
  }

  /** 按 id 取实体。给了 `characterId` 时校验归属（跨角色返回 null）。 */
  function get(id, options = {}) {
    const entity = rowToEntity(selectOne.get(String(id ?? '')))
    if (!entity) return null
    if (options?.characterId !== undefined && entity.characterId !== characterIdOf(options)) return null
    return entity
  }

  /**
   * 把命中实体解析为“可写入的 active 实体”：
   * - active：原样；
   * - merged：沿 merged_into 落到目标（目标必须 active）；
   * - archived / 其他：视为不可用（调用方新建或拒绝）。
   */
  function resolveUsable(entity, characterId) {
    if (!entity) return null
    if (entity.status === 'active') return entity
    if (entity.status === 'merged' && typeof entity.mergedInto === 'string' && entity.mergedInto.length > 0) {
      const target = get(entity.mergedInto, { characterId })
      return target && target.status === 'active' ? target : null
    }
    return null
  }

  /** 按名字（或别名）找；只返回 active（merged 沿 merged_into 解析）。 */
  function findByName(name, options = {}) {
    const characterId = characterIdOf(options)
    const target = normalizeEntityName(name)
    if (target.length === 0) return null
    const exact = resolveUsable(rowToEntity(selectByName.get(String(name ?? '').trim(), characterId)), characterId)
    if (exact) return exact
    // v2.3.1：原来只扫 `list(200)`（按 updated_at 排序的最近 200 个），实体一多，
    // 老对象的别名/归一化名字就查不到，会被当成新对象重复建号。实体量级是百级，
    // 直接扫全表（v2.3.5 起限定本角色）。
    for (const row of selectAllRows.all(characterId)) {
      const entity = rowToEntity(row)
      if (!entity) continue
      if (normalizeEntityName(entity.name) === target) {
        const usable = resolveUsable(entity, characterId)
        if (usable) return usable
      }
      if (entity.aliases.some((alias) => normalizeEntityName(alias) === target)) {
        const usable = resolveUsable(entity, characterId)
        if (usable) return usable
      }
    }
    // v2.6.0（Phase 2.1）：结构化别名表（同一别名可对应多个实体，这里返回第一个可访问的）。
    for (const row of selectAliasesByNormStmt.all(characterId, normalizeEntityAlias(name))) {
      const entity = resolveUsable(get(row.entity_id, { characterId }), characterId)
      if (entity) return entity
    }
    return null
  }

  /** 建或取一个实体（按归一化名字；v2.3.5 起按角色隔离）。 */
  /**
   * v3.3.9（复核 C1）：upsert 只按**规范名**合并，不按别名猜。
   * 同一别名对应多个实体时，调用方必须显式消歧，不能静默选第一个。
   */
  function findByCanonicalName(name, options = {}) {
    const characterId = characterIdOf(options)
    const target = normalizeEntityName(name)
    if (target.length === 0) return null
    const exact = resolveUsable(
      rowToEntity(selectByName.get(String(name ?? '').trim(), characterId)),
      characterId,
    )
    if (exact) return exact
    for (const row of selectAllRows.all(characterId)) {
      const entity = rowToEntity(row)
      if (!entity || normalizeEntityName(entity.name) !== target) continue
      const usable = resolveUsable(entity, characterId)
      if (usable) return usable
    }
    return null
  }

  /** 某实体的结构化别名（v2.6.0；限本角色，跨角色返回空）。 */
  function aliases(entityId, options = {}) {
    const scoped = characterIdOf(options)
    if (!get(entityId, { characterId: scoped })) return []
    return selectAliasesStmt.all(String(entityId)).map(rowToAlias)
  }

  /**
   * 给实体加一条别名（幂等：同角色+实体+归一化文本只留一条）。
   * 别名**不做全局唯一**：不同实体可以有相同别名，解析时必须结合上下文与角色。
   */
  function addAlias(entityId, { text, aliasType = 'reference', source = 'rule', confidence = 0.6, characterId } = {}) {
    const scoped = characterIdOf({ characterId })
    const entity = get(entityId, { characterId: scoped })
    // v3.3.2（审查 Phase 2 M8）：归档/合并实体不再接收新别名。
    if (!entity || entity.status !== 'active') return null
    const raw = flatten(text ?? '', 40)
    if (raw.length < 2) return null
    const norm = normalizeEntityAlias(raw)
    if (norm.length < 2) return null
    const type = ALIAS_TYPES.has(aliasType) ? aliasType : 'reference'
    const at = now()
    const id = shortId('ealias')
    insertAliasStmt.run(id, scoped, String(entityId), raw, norm, type, String(source ?? 'rule'), clampConfidence(confidence), at)
    touch.run(at, String(entityId))
    return (
      selectAliasesStmt
        .all(String(entityId))
        .map(rowToAlias)
        .find((alias) => normalizeEntityAlias(alias.text) === norm) ?? null
    )
  }

  /**
   * 记录/刷新角色对实体的认知（不覆盖已有 knowledge_status，只推进最近观察与置信度）。
   */
  function noteKnowledge(entityId, { status = 'known', confidence = 0.6, observedAt, characterId } = {}) {
    const scoped = characterIdOf({ characterId })
    const entity = get(entityId, { characterId: scoped })
    if (!entity || entity.status !== 'active') return null
    const at = observedAt ?? now()
    upsertKnowledgeStmt.run(
      scoped,
      String(entityId),
      String(status ?? 'known'),
      at,
      at,
      clampConfidence(confidence, 0.5),
      '',
      now(),
    )
    return knowledgeOf(entityId, { characterId: scoped })
  }

  /** 角色对某实体的认知（跨角色返回 null）。 */
  function knowledgeOf(entityId, options = {}) {
    const scoped = characterIdOf(options)
    if (!get(entityId, { characterId: scoped })) return null
    const row = selectKnowledgeStmt.get(scoped, String(entityId))
    if (!row) return null
    return {
      characterId: row.character_id,
      entityId: row.entity_id,
      status: row.knowledge_status,
      firstObservedAt: row.first_observed_at,
      lastObservedAt: row.last_observed_at,
      confidence: Number(row.confidence) || 0,
      privateSummary: row.private_summary ?? '',
      updatedAt: row.updated_at,
    }
  }

  /** 写当前角色自己的认知摘要（不是实体共享属性）。 */
  function setPrivateSummary(entityId, text, options = {}) {
    const scoped = characterIdOf(options)
    const entity = get(entityId, { characterId: scoped })
    // v3.3.4（复核 B8）：归档/合并实体不再接收私有认知摘要。
    if (!entity || entity.status !== 'active') return null
    const knowledge = knowledgeOf(entityId, { characterId: scoped })
    const at = now()
    upsertKnowledgeStmt.run(
      scoped,
      String(entityId),
      knowledge?.status ?? 'known',
      knowledge?.firstObservedAt ?? at,
      knowledge?.lastObservedAt ?? at,
      clampConfidence(knowledge?.confidence ?? 0.6, 0.6),
      flatten(text ?? '', 400),
      at,
    )
    return knowledgeOf(entityId, { characterId: scoped })
  }

  /**
   * Phase 2.1 的实体解析建议（不越权、不自动合并、不自动建实体）。
   *
   * 返回 `matched` / `new` / `candidate` / `ambiguous` / `unresolved`。
   * 同名或同别名命中多个实体时返回 `ambiguous` 与全部候选，由调用方决定是否追问。
   */
  function resolveEntity(text, options = {}) {
    const scoped = characterIdOf(options)
    const raw = flatten(text ?? '', 80)
    if (raw.length === 0) return { status: 'unresolved', reason: 'empty', candidates: [], confidence: 0 }
    const kind = typeof options.kind === 'string' && options.kind.length > 0 ? options.kind : ''
    const target = normalizeEntityName(raw)
    const aliasNorm = normalizeEntityAlias(raw)
    const rows = selectAllRows
      .all(scoped)
      .map(rowToEntity)
      .filter((entity) => entity && entity.status !== 'merged' && entity.status !== 'archived')
      .filter((entity) => kind.length === 0 || entity.kind === kind)
    const nameHits = rows.filter((entity) => normalizeEntityName(entity.name) === target)
    const aliasRows = selectAliasesByNormStmt.all(scoped, aliasNorm)
    const aliasIds = new Set(aliasRows.map((row) => row.entity_id))
    const hits = []
    for (const entity of [...nameHits, ...rows.filter((item) => aliasIds.has(item.id))]) {
      if (!hits.some((item) => item.id === entity.id)) hits.push(entity)
    }
    if (hits.length === 0) return { status: 'new', reason: 'no-match', candidates: [], confidence: 0 }
    if (hits.length > 1) {
      return { status: 'ambiguous', reason: 'multiple-matches', candidates: hits, confidence: 0.5 }
    }
    const entity = hits[0]
    const aliasRow = aliasRows.find((row) => row.entity_id === entity.id)
    const isName = nameHits.some((item) => item.id === entity.id)
    const confidence = isName ? 0.95 : clampConfidence(aliasRow?.confidence, 0.7)
    const status = entity.status === 'candidate' || confidence < 0.8 ? 'candidate' : 'matched'
    return {
      status,
      reason: isName ? 'name-match' : 'alias-match',
      entity,
      candidates: [entity],
      confidence,
    }
  }

  /** 建或取一个实体（按归一化名字；v2.3.5 起按角色隔离）。 */
  function upsert({ kind = 'person', name, aliases = [], source = 'rule', characterId } = {}) {
    const scoped = characterIdOf({ characterId })
    const cleanName = String(name ?? '').trim()
    if (cleanName.length === 0 || cleanName.length > MAX_NAME_CHARS) return null
    const existing = findByCanonicalName(cleanName, { characterId: scoped })
    if (existing) {
      if (existing.kind !== kind && kind !== 'person') {
        db.prepare('UPDATE entities SET kind = ? WHERE id = ?').run(kind, existing.id)
      }
      touch.run(now(), existing.id)
      noteKnowledge(existing.id, { characterId: scoped, confidence: 0.7 })
      for (const alias of Array.isArray(aliases) ? aliases : []) {
        addAlias(existing.id, { text: alias, source, characterId: scoped })
      }
      return get(existing.id)
    }
    // v2.3.1：原来 `ent-${shortId()}` 会生成 `ent-undefined-…`（shortId 需要前缀）。
    const id = shortId('ent')
    const at = now()
    insert.run(id, kind, cleanName, aliases.join(','), '{}', source, null, scoped, at, at)
    noteKnowledge(id, { characterId: scoped, confidence: 0.7 })
    for (const alias of Array.isArray(aliases) ? aliases : []) {
      addAlias(id, { text: alias, source, characterId: scoped })
    }
    log?.('entity-created', { id, kind, name: cleanName, characterId: scoped })
    return get(id)
  }

  /** 把一轮挂到实体上（幂等）。 */
  function linkTurn(entityId, { turnId, at, sessionId, characterId } = {}) {
    if (!entityId || !turnId) return 0
    if (characterId !== undefined && !get(entityId, { characterId: characterIdOf({ characterId }) })) return 0
    const result = linkTurnStmt.run(entityId, turnId, at ?? now(), sessionId ?? null)
    touch.run(now(), entityId)
    return Number(result.changes) || 0
  }

  /** 记一条实体事实（带时间；同一实体同一文本不重复）。 */
  function addFact(entityId, { kind = 'note', text, at, turnId, sessionId, characterId } = {}) {
    const clean = flatten(text, 200)
    if (!entityId || clean.length === 0) return null
    if (characterId !== undefined && !get(entityId, { characterId: characterIdOf({ characterId }) })) return null
    const existing = findFactStmt.get(entityId, clean)
    if (existing) return existing.id
    const id = shortId('efact')
    const stamp = at ?? now()
    insertFactStmt.run(id, entityId, kind, clean, stamp, turnId ?? null, sessionId ?? null, now())
    touch.run(now(), entityId)
    return id
  }

  function facts(entityId, limit = 10, options = {}) {
    const entity = get(entityId, { characterId: characterIdOf(options) })
    if (!entity) return []
    return factsStmt.all(entityId, Math.max(1, Number(limit) || 10)).map((row) => ({
      id: row.id,
      kind: row.kind,
      text: row.text,
      at: row.at,
      turnId: row.turn_id,
      sessionId: row.session_id,
    }))
  }

  function recentTurns(entityId, limit = 3, options = {}) {
    const entity = get(entityId, { characterId: characterIdOf(options) })
    if (!entity) return []
    return turnsStmt.all(entityId, Math.max(1, Number(limit) || 3)).map((row) => ({
      turnId: row.turn_id,
      at: row.at,
      sessionId: row.session_id,
      user: row.user_text ?? '',
      assistant: row.assistant_text ?? '',
    }))
  }

  /** 档案（`/brain patient <名字>` 与注入段共用；v2.3.5 按角色校验）。 */
  function profile(entityId, { factLimit = 6, turnLimit = 3, characterId, domains } = {}) {
    const entity = get(entityId, { characterId: characterIdOf({ characterId }) })
    if (!entity) return null
    return {
      ...entity,
      kindLabel: kindLabelOf(entity.kind, { domains }),
      turns: recentTurns(entityId, turnLimit, { characterId: characterIdOf({ characterId }) }),
      facts: facts(entityId, factLimit, { characterId: characterIdOf({ characterId }) }),
      turnCount: Number(countTurnsStmt.get(entityId)?.count) || 0,
      // v2.6.0（Phase 2.1）：结构化别名与角色私有认知。
      aliases: aliases(entityId, { characterId: characterIdOf({ characterId }) }),
      knowledge: knowledgeOf(entityId, { characterId: characterIdOf({ characterId }) }),
    }
  }

  /** 按别名文本找实体（可能多个；只返回本角色、active 的实体）。 */
  function findByAlias(aliasText, options = {}) {
    const scoped = characterIdOf(options)
    const norm = normalizeEntityAlias(aliasText)
    if (norm.length < 2) return []
    return selectAliasesByNormStmt
      .all(scoped, norm)
      .map((row) => get(row.entity_id, { characterId: scoped }))
      .filter((entity) => entity && entity.status === 'active')
  }

  /**
   * 文本中出现的结构化别名（子串匹配，按别名长度降序）。
   * 只返回本角色 active 实体；低置信别名由调用方决定是否作为候选。
   */
  function matchAliases(text, options = {}) {
    const scoped = characterIdOf(options)
    const source = String(text ?? '')
    if (source.trim().length === 0) return []
    // v3.3.4（复核 C1）：归一化后匹配，并给英文/数字别名加词边界，
    // 避免 Tom 命中 Tomcat；中文仍允许子串（小王/小王子属已知取舍）。
    const normalizedSource = normalizeEntityAlias(source)
    const alnum = /[a-z0-9]/i
    const hit = (aliasText) => {
      // 含小数点的版本号别名不在去标点后的文本里做模糊命中（1.0 ≠ 10）。
      if (/[.．]/.test(aliasText) && !source.includes(aliasText)) return false
      const needle = normalizeEntityAlias(aliasText)
      if (needle.length < 2) return false
      const index = normalizedSource.indexOf(needle)
      if (index < 0) return false
      const before = index > 0 ? normalizedSource[index - 1] : ''
      const after = index + needle.length < normalizedSource.length ? normalizedSource[index + needle.length] : ''
      if (alnum.test(needle[0]) && alnum.test(before)) return false
      if (alnum.test(needle[needle.length - 1]) && alnum.test(after)) return false
      return true
    }
    const hits = []
    for (const row of selectAllAliasesStmt.all(scoped)) {
      const alias = rowToAlias(row)
      if (!hit(alias.text)) continue
      const entity = get(row.entity_id, { characterId: scoped })
      if (!entity || entity.status !== 'active') continue
      hits.push({ entity, alias })
    }
    return hits.sort((left, right) => right.alias.text.length - left.alias.text.length)
  }

  // ---------------------------------------------------------------------------
  // v2.3.3：匿名病例（没有名字时按症状建的本会话对象）
  // ---------------------------------------------------------------------------

  const selectCaseBySession = db.prepare(
    "SELECT * FROM entities WHERE kind = 'case' AND session_id = ? AND character_id = ? ORDER BY updated_at DESC, rowid DESC LIMIT 1",
  )
  const updateTurnsEntity = db.prepare('UPDATE OR IGNORE entity_turns SET entity_id = ? WHERE entity_id = ?')
  const deleteTurnsOf = db.prepare('DELETE FROM entity_turns WHERE entity_id = ?')
  const updateFactsEntity = db.prepare('UPDATE OR IGNORE entity_facts SET entity_id = ? WHERE entity_id = ?')
  const deleteFactsOf = db.prepare('DELETE FROM entity_facts WHERE entity_id = ?')
  const deleteEntityById = db.prepare('DELETE FROM entities WHERE id = ?')
  const dedupeFactsOf = db.prepare(
    'DELETE FROM entity_facts WHERE entity_id = ? AND id NOT IN (SELECT MIN(id) FROM entity_facts WHERE entity_id = ? GROUP BY text)',
  )

  /** 本会话的匿名病例（没有就返回 null；v2.3.5 起同一会话里再按角色区分）。 */
  function sessionCase(sessionId, options = {}) {
    if (!medicalEnabled) return null
    const key = String(sessionId ?? '').trim()
    if (key.length === 0) return null
    return rowToEntity(selectCaseBySession.get(key, characterIdOf(options)))
  }

  /** 建一个匿名病例（kind='case'，名字=症状锚）。 */
  function createCase({ sessionId, anchor, characterId } = {}) {
    if (!medicalEnabled) return null
    const key = String(sessionId ?? '').trim()
    const scoped = characterIdOf({ characterId })
    const cleanAnchor = flatten(anchor ?? '未命名', 24)
    if (key.length === 0 || cleanAnchor.length === 0) return null
    const id = shortId('case')
    const at = now()
    insert.run(id, 'case', cleanAnchor, '', JSON.stringify({ sessionId: key }), 'case', key, scoped, at, at)
    log?.('case-created', { id, anchor: cleanAnchor, sessionId: key, characterId: scoped })
    // 建出来就记为「眼下在说谁」，这样下一轮「他/这个」能接回本病例。
    rememberFocus(key, [id], scoped)
    return get(id)
  }

  /** 本会话「眼下在说」的匿名病例（焦点里的 case；没有就 null）。 */
  function currentCase(sessionId, options = {}) {
    if (!medicalEnabled) return null
    const scoped = characterIdOf(options)
    return (
      focusEntities(sessionId, { characterId: scoped }).find((entity) => entity && entity.kind === 'case') ?? null
    )
  }

  /**
   * 确保本会话有「当前病例」：没有就按锚建；显式换人（另一个/换个…）就再建一个。
   * @returns {object|null}
   */
  function ensureSessionCase({ sessionId, anchor, switched = false, characterId } = {}) {
    if (!medicalEnabled) return null
    const key = String(sessionId ?? '').trim()
    if (key.length === 0) return null
    const scoped = characterIdOf({ characterId })
    const existing = sessionCase(key, { characterId: scoped })
    if (!existing) return createCase({ sessionId: key, anchor, characterId: scoped })
    if (!switched) {
      touch.run(now(), existing.id)
      return existing
    }
    return createCase({ sessionId: key, anchor, characterId: scoped })
  }

  /**
   * 后来知道了名字：把本会话匿名病例的轮次/要点并入具名实体，删掉病例。
   * @returns {number} 迁移的关联数
   */
  function upgradeCaseToEntity(caseId, entityId, options = {}) {
    if (!medicalEnabled) return 0
    if (!caseId || !entityId || caseId === entityId) return 0
    const scoped = characterIdOf(options)
    const caseEntity = get(caseId, { characterId: scoped })
    if (!caseEntity || caseEntity.kind !== 'case') return 0
    if (!get(entityId, { characterId: scoped })) return 0
    // v3.3.9（复核 L4）：多表迁移必须原子。
    let ownsTx = false
    try {
      db.exec('BEGIN IMMEDIATE')
      ownsTx = true
    } catch (error) {
      if (!/within a transaction/i.test(String(error?.message ?? ''))) throw error
    }
    let movedTurns = 0
    let movedFacts = 0
    try {
      movedTurns = Number(updateTurnsEntity.run(entityId, caseId).changes) || 0
      deleteTurnsOf.run(caseId)
      movedFacts = Number(updateFactsEntity.run(entityId, caseId).changes) || 0
      deleteFactsOf.run(caseId)
      dedupeFactsOf.run(entityId, entityId)
      deleteEntityById.run(caseId)
      touch.run(now(), entityId)
      // 知道了名字：焦点改指具名对象（旧病例不再是「当前对象」）。
      if (caseEntity.sessionId) rememberFocus(caseEntity.sessionId, [entityId], scoped)
      if (ownsTx) db.exec('COMMIT')
    } catch (error) {
      if (ownsTx) {
        try {
          db.exec('ROLLBACK')
        } catch {
          /* ignore */
        }
      }
      throw error
    }
    log?.('case-upgraded', { caseId, entityId, turns: movedTurns, facts: movedFacts })
    return movedTurns + movedFacts
  }

  /**
   * 从一批轮次里抽取实体并建立关联（规则；幂等）。
   *
   * 两类都要挂：
   *   1. 本轮**新出现**的对象（「患者张三…」）；
   *   2. 本轮**只提到名字**的既有对象（「张三复诊…」）——这才是"接着上次说"。
   *
   * v2.3.1：这里**只建立轮次关联**（entity_turns），不再把整句用户原话写成
   * `kind:'mention'` 的事实。之前那样做会让「当前对象」段的 6 条要点窗口被最近几句
   * 原话占满，结构化要点（主诉/处方）永远轮不到显示；提问也会被当成要点存下来。
   *
   * @param {Array<{id: string, at: string, user: string, assistant: string, sessionId?: string}>} turns
   * @returns {{entities: number, links: number}}
   */
  function ingestTurns(turns, options = {}) {
    const scoped = characterIdOf(options)
    let created = 0
    let links = 0
    const seenByTurn = new Map()
    const handleOne = (entity, turn) => {
      const key = `${turn.id}:${entity.id}`
      if (seenByTurn.has(key)) return
      seenByTurn.set(key, true)
      try {
        links += linkTurn(entity.id, { turnId: turn.id, at: turn.at, sessionId: turn.sessionId, characterId: scoped })
        noteKnowledge(entity.id, { characterId: scoped, confidence: 0.65 })
      } catch (error) {
        log?.('entity-ingest-link-failed', { message: error?.message ?? String(error) })
      }
    }

    for (const turn of Array.isArray(turns) ? turns : []) {
      const text = `${turn.user ?? ''}\n${turn.assistant ?? ''}`
      if (text.trim().length === 0) continue
      const namedHere = []
      for (const candidate of extractEntityCandidates(text, domainOptions)) {
        const before = findByName(candidate.name, { characterId: scoped })
        const entity = upsert({ kind: candidate.kind, name: candidate.name, characterId: scoped })
        if (!entity) continue
        if (!before) created += 1
        namedHere.push(entity)
        handleOne(entity, turn)
      }
      for (const entity of resolveMentions(text, 5, { characterId: scoped })) {
        if (!namedHere.some((item) => item.id === entity.id)) namedHere.push(entity)
        handleOne(entity, turn)
      }
      // v2.3.3：没有名字也行 —— 患者语境 + 症状 → 本会话匿名病例。
      // v3.5.1（Phase 2 解耦）：这是医疗扩展分支，未启用 `domains.medical` 时不执行。
      if (medicalEnabled) {
        const anchorInfo = extractCaseAnchor(turn.user)
        const namedEntity = namedHere.find((item) => item.kind !== 'case') ?? null
        if (anchorInfo) {
          const caseEntity = ensureSessionCase({
            sessionId: turn.sessionId,
            anchor: anchorInfo.anchor,
            switched: anchorInfo.switched,
            characterId: scoped,
          })
          if (caseEntity) {
            if (namedEntity) {
              // 同一轮/同会话里既说了症状又给了名字：病例并入具名对象。
              upgradeCaseToEntity(caseEntity.id, namedEntity.id, { characterId: scoped })
            } else {
              handleOne(caseEntity, turn)
            }
          }
        } else if (namedEntity) {
          // 之前是匿名病例，本轮才给出名字：并入具名对象（轮次/要点一起搬走）。
          const existingCase = sessionCase(turn.sessionId, { characterId: scoped })
          if (existingCase) upgradeCaseToEntity(existingCase.id, namedEntity.id, { characterId: scoped })
        }
      }
    }
    return { entities: created, links }
  }

  /** 本轮文本里出现的已知实体（按名字/别名；长名优先；v2.3.5 只在本角色内匹配）。 */
  function resolveMentions(text, limit = 2, options = {}) {
    const source = String(text ?? '')
    if (source.trim().length === 0) return []
    const scoped = characterIdOf(options)
    // v2.6.0：结构化别名（一次读出，避免逐实体查询）。
    const aliasMap = new Map()
    for (const row of selectAliasesForCharacterStmt.all(scoped)) {
      const list = aliasMap.get(row.entity_id) ?? []
      list.push(row.alias_text)
      aliasMap.set(row.entity_id, list)
    }
    const hits = []
    // v2.3.1：不再只扫 `list(500)`（按 updated_at 排序的前 500 个）。那个窗口会让
    // 一段时间没聊到的对象彻底「失联」——实测写入 620 个实体后，库里明明有「这些」，
    // resolveMentions('这些药一起吃') 却返回 []。改为全表读 + JS 过滤。
    // v2.3.5：全表读限定在本角色内（跨角色绝不互相看见）。
    for (const row of selectAllNames.all(scoped)) {
      const entity = rowToEntity(row)
      if (!entity) continue
      // 候选/已合并/归档的实体不参与常规提及（需要时走 resolveEntity 的候选列表）。
      if (entity.status !== 'active') continue
      const names = [entity.name, ...entity.aliases, ...(aliasMap.get(entity.id) ?? [])].filter(
        (name) => name.length >= 2 && isAcceptableName(name, entity.kind),
      )
      for (const name of names) {
        if (!mentionBoundaryOk(source, name)) continue
        hits.push({ entity, hit: name.length })
        break
      }
    }
    return hits
      .sort((left, right) => right.hit - left.hit)
      .slice(0, Math.max(1, limit))
      .map((item) => item.entity)
  }

  // ---------------------------------------------------------------------------
  // v2.3.0 激活扩散 + 表意识槽位
  // ---------------------------------------------------------------------------

  const relatedStmt = db.prepare(
    `SELECT e.*, COUNT(*) AS shared
       FROM entity_turns a
       JOIN entity_turns b ON b.turn_id = a.turn_id AND b.entity_id <> a.entity_id
       JOIN entities e ON e.id = b.entity_id
      WHERE a.entity_id = ? AND e.character_id = ?
      GROUP BY e.id
      ORDER BY shared DESC
      LIMIT ?`,
  )

  /** 跟某个对象一起出现过的其他对象（同一轮对话里共同出现 = 有牵连；限定同角色）。 */
  function related(entityId, limit = 3, options = {}) {
    if (!entityId) return []
    return relatedStmt
      .all(entityId, characterIdOf(options), Math.max(1, Number(limit) || 3))
      .map((row) => ({
        ...rowToEntity(row),
        sharedTurns: Number(row.shared) || 0,
      }))
  }

  const selectFocus = db.prepare("SELECT * FROM wm_state WHERE session_id = ? AND kind = 'entity' AND character_id = ?")
  const upsertFocus = db.prepare(
    `INSERT INTO wm_state(session_id, kind, character_id, data, updated_at) VALUES(?, 'entity', ?, ?, ?)
     ON CONFLICT(session_id, kind, character_id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`,
  )

  /** 记下"眼下在说谁"（最多 3 个，最近优先；v3.9.0 按角色独立一行）。 */
  function rememberFocus(sessionId, ids, characterId) {
    const key = String(sessionId ?? '').trim()
    if (key.length === 0) return
    const scoped = characterIdOf({ characterId })
    const clean = (Array.isArray(ids) ? ids : [])
      .filter((id) => typeof id === 'string' && id.length > 0)
      .slice(0, 3)
    upsertFocus.run(key, scoped, JSON.stringify({ ids: clean, at: now() }), now())
  }

  /** 取回焦点（有 TTL：隔太久再提「他」，不该还接回上一个患者；v2.3.5 按角色过滤）。 */
  function focusEntities(sessionId, { ttlMs = 30 * 60 * 1000, characterId } = {}) {
    const key = String(sessionId ?? '').trim()
    if (key.length === 0) return []
    const scoped = characterIdOf({ characterId })
    const row = selectFocus.get(key, scoped)
    if (!row) return []
    let data
    try {
      data = JSON.parse(row.data ?? '{}')
    } catch {
      return []
    }
    const ids = Array.isArray(data?.ids) ? data.ids : []
    const at = Date.parse(data?.at ?? row.updated_at ?? '')
    if (!Number.isFinite(at)) return []
    if (Date.now() - at > Math.max(1000, Number(ttlMs) || 0)) return []
    return ids
      .map((id) => get(id))
      .filter((entity) => entity && entity.characterId === scoped)
  }

  /**
   * v3.5.1（通用兜底）：本会话「最近提到过」的具名对象。
   *
   * 关闭医疗后没有匿名病例兜底，但指代词（他/她/这个）仍应接回本会话最近聊到的
   * 对象。只按 `entity_turns.session_id` + 角色过滤，不引入任何医疗语义。
   * 语句懒编译（旧库/精简测试库缺 `status` 列时也用 `e.*` 兼容）。
   */
  let recentSessionEntitiesStmt = null
  function recentSessionEntities(sessionId, limit = 2, options = {}) {
    const key = String(sessionId ?? '').trim()
    if (key.length === 0) return []
    const scoped = characterIdOf(options)
    const cap = Math.max(1, Number(limit) || 2)
    if (recentSessionEntitiesStmt === null) {
      recentSessionEntitiesStmt = db.prepare(
        `SELECT e.* FROM entity_turns et
           JOIN entities e ON e.id = et.entity_id
          WHERE et.session_id = ? AND e.character_id = ?
          GROUP BY e.id
          ORDER BY MAX(COALESCE(et.at, e.created_at)) DESC
          LIMIT ?`,
      )
    }
    try {
      return recentSessionEntitiesStmt
        .all(key, scoped, cap)
        .map(rowToEntity)
        .filter((entity) => entity && entity.status === 'active')
        .slice(0, cap)
    } catch {
      return []
    }
  }

  /**
   * 本轮「在说谁」的完整解析（表意识）。
   *
   * 1. 用户这一句点了名 → 用它，并把焦点记下来；
   * 2. 没点名 → 用本会话最近的焦点（所以「他今天怎么样」能接上）；
   * 3. 顺带给出相关对象（激活扩散）。
   */
  function resolveForTurn({
    sessionId,
    text,
    limit = 2,
    factLimit = 6,
    turnLimit = 3,
    ttlMs,
    spread = true,
    characterId,
  } = {}) {
    const scoped = characterIdOf({ characterId })
    const mentioned = resolveMentions(text, limit, { characterId: scoped })
    let viaFocus = false
    let entities = mentioned
    if (entities.length > 0) {
      rememberFocus(sessionId, entities.map((entity) => entity.id), scoped)
      // 本会话已有匿名病例、本轮却点名了：把病例并进具名对象。
      const existingCase = sessionCase(sessionId, { characterId: scoped })
      const named = entities.find((item) => item.kind !== 'case')
      if (existingCase && named) upgradeCaseToEntity(existingCase.id, named.id, { characterId: scoped })
    } else {
      const source = String(text ?? '')
      const hasAnaphor = ANAPHOR_RE.test(source)
      let caseEntity = null
      if (medicalEnabled) {
        // v2.3.3：没有名字时的对象识别 —— 先说「病例锚」，再退指代词。
        // v3.5.1（Phase 2 解耦）：医疗关闭时不进入任何病例分支。
        const anchorInfo = extractCaseAnchor(source)
        if (anchorInfo) {
          caseEntity = ensureSessionCase({
            sessionId,
            anchor: anchorInfo.anchor,
            switched: anchorInfo.switched,
            characterId: scoped,
          })
        } else if (hasAnaphor) {
          // 已有病例 + 本轮在说「他/这个」→ 继续当前病例（焦点里的 case）。
          caseEntity = currentCase(sessionId, { characterId: scoped })
        }
      }
      if (caseEntity) {
        entities = [caseEntity]
        viaFocus = true
      } else if (hasAnaphor) {
        // v2.3.1：焦点继承必须有**指代词**；没有病例时才退回历史焦点。
        entities = focusEntities(sessionId, ttlMs === undefined ? { characterId: scoped } : { ttlMs, characterId: scoped })
        // v3.5.1（通用兜底）：焦点未建立/已过期时，接回「本会话最近提到过的对象」。
        // 这替代了匿名病例在通用路径里的兜底作用，且不引入任何医疗语义。
        if (entities.length === 0) {
          entities = recentSessionEntities(sessionId, limit, { characterId: scoped })
        }
        viaFocus = entities.length > 0
      } else {
        return { profiles: [], viaFocus: false, related: [] }
      }
    }
    const profiles = entities
      .map((entity) => profile(entity.id, { factLimit, turnLimit, characterId: scoped }))
      .filter(Boolean)
    let relatedList = []
    if (spread && entities.length > 0) {
      const activeIds = new Set(entities.map((entity) => entity.id))
      const seen = new Set()
      for (const entity of entities) {
        for (const item of related(entity.id, 3, { characterId: scoped })) {
          if (activeIds.has(item.id) || seen.has(item.id)) continue
          seen.add(item.id)
          relatedList.push({ name: item.name, kind: item.kind, reason: `和${entity.name}在同一段对话里出现过` })
        }
      }
      relatedList = relatedList.slice(0, 3)
    }
    return { profiles, viaFocus, related: relatedList }
  }

  /**
   * 应用结构化抽取结果（v2.3.0 睡眠期巩固）。
   *
   * 只接受已知对象（名单由调用方给），同文本去重。
   * v3.5.1：`kind` 白名单按 `domains.medical` 切换；医疗关闭时未知 kind **原样保留**
   * （不再由核心替扩展决定字段名），医疗开启时保持旧行为（白名单外落「备注」）。
   * @returns {number} 新增字段条数
   */
  function applyExtraction(name, items, options = {}) {
    const scoped = characterIdOf(options)
    const entity = findByName(name, { characterId: scoped })
    if (!entity) return 0
    const existing = new Set(facts(entity.id, 500, { characterId: scoped }).map((row) => row.text))
    let created = 0
    for (const fact of Array.isArray(items) ? items : []) {
      if (!fact || typeof fact !== 'object') continue
      const factText = flatten(fact.text ?? '', 120)
      if (factText.length === 0 || existing.has(factText)) continue
      const rawKind = String(fact.kind ?? '').trim()
      const kind = factKinds.includes(rawKind) ? rawKind : medicalEnabled ? '备注' : rawKind || '备注'
      const id = addFact(entity.id, {
        kind,
        text: factText,
        characterId: scoped,
        turnId: typeof options.turnId === 'string' && options.turnId.length > 0 ? options.turnId : null,
        sessionId: typeof options.sessionId === 'string' && options.sessionId.length > 0 ? options.sessionId : null,
      })
      if (id) {
        created += 1
        existing.add(factText)
      }
    }
    if (created > 0) log?.('entity-facts-added', { name: entity.name, created, characterId: scoped })
    return created
  }

  return {
    list,
    get,
    findByName,
    // v2.6.0（Phase 2.1）：别名 / 角色认知 / 解析建议
    addAlias,
    aliases,
    findByAlias,
    matchAliases,
    resolveEntity,
    knowledgeOf,
    noteKnowledge,
    setPrivateSummary,
    upsert,
    linkTurn,
    addFact,
    facts,
    recentTurns,
    profile,
    ingestTurns,
    resolveMentions,
    // v2.3.3：匿名病例
    sessionCase,
    currentCase,
    ensureSessionCase,
    upgradeCaseToEntity,
    related,
    rememberFocus,
    focusEntities,
    resolveForTurn,
    applyExtraction,
  }
}
