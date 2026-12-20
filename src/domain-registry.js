/**
 * Phase 4.3：Domain Registry（领域注册表 / 扩展数据校验 / 领域附加生命周期）。
 *
 * 边界（`docs/PHASE4-continuity.md` §4/§9、`docs/ARCHITECTURE-unified.md` §6）：
 * - 领域只增加「业务字段 + 校验 + 附加状态」，**不改核心权限、不改核心状态机、不建表**；
 *   本模块是纯内存实现：无数据库依赖、无全局状态、无网络、无可变单例；
 * - `domain_key` 不是权限：谁能读哪个角色的事项仍由 Phase 1 Boundary 决定；
 * - 未知领域受控降级为 `general_event`（结果里 `unknown: true`），不阻塞核心记忆；
 * - `extension_data` 必须先经过 `validateExtension` 再写入：非法数据返回
 *   `{ ok: false, errors }`，绝不抛异常、绝不做隐式修正（§1「不把领域字段塞进未校验 JSON」）；
 * - 领域生命周期只声明**附加状态**；核心 5 个状态与核心迁移裁决仍属于
 *   `continuity.js`（本模块不复制第二套状态机：`canTransition` 对核心迁移一律委托）；
 * - 不是每类事项都需要领域结构：没有领域结构的内容走 `general_event`（默认宽松）。
 *
 * 设计要点：
 * - 注册定义在入库前完成规范化与校验，失败的定义**不会**进入注册表（无半成品）；
 * - 所有对外返回值都是深拷贝 + 冻结的视图，不暴露内部定义对象 / 内部 Map / 校验闭包；
 * - 校验错误按 `{ code, field?, message }` 聚合返回，单次最多 50 条（超出截断）。
 */

/** 核心生命周期状态；与 `continuity.js` 的 `CONTINUITY_STATUSES` 保持一致（不复制状态机）。 */
export const CORE_LIFECYCLE_STATUSES = Object.freeze([
  'candidate',
  'active',
  'paused',
  'completed',
  'archived',
])

/** 未知领域的统一降级目标（§4「未知 domain 失败必须受控降级」）。 */
export const REGISTRY_FALLBACK_DOMAIN_KEY = 'general_event'

/** `extensionSchema` 允许的字段类型（轻量描述，不做 JSON Schema 全家桶）。 */
export const EXTENSION_FIELD_TYPES = Object.freeze([
  'any',
  'string',
  'string[]',
  'number',
  'number[]',
  'boolean',
  'object',
  'array',
])

/** 字段级校验规则名（`validationRules` 的声明式部分）。 */
export const FIELD_RULE_NAMES = Object.freeze([
  'required',
  'type',
  'min',
  'max',
  'minLength',
  'maxLength',
  'enum',
  'pattern',
  'notEqual',
])

/** 单个 `validateExtension` 最多返回的错误条数（防止超大对象刷爆返回值）。 */
const MAX_ERRORS = 50

/** 领域键 / 状态 / recordType / 字段名的合法形状。 */
const IDENTIFIER = /^[a-z][a-z0-9_]{0,63}$/
const FIELD_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/

const isFiniteNumber = (value) => typeof value === 'number' && Number.isFinite(value)

function isPlainObject(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function oneLine(value, max = 200) {
  if (typeof value !== 'string') return ''
  const text = value.replace(/\s+/g, ' ').trim()
  return text.length > max ? text.slice(0, max) : text
}

function deepFreeze(value) {
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze(item)
    return Object.freeze(value)
  }
  if (isPlainObject(value)) {
    for (const key of Object.keys(value)) deepFreeze(value[key])
    return Object.freeze(value)
  }
  return value
}

/** 深拷贝（RegExp 收敛为 source 字符串，避免把内部对象带出去）。 */
function cloneValue(value) {
  if (Array.isArray(value)) return value.map(cloneValue)
  if (value instanceof RegExp) return value.source
  if (isPlainObject(value)) {
    const copy = {}
    for (const [key, item] of Object.entries(value)) copy[key] = cloneValue(item)
    return copy
  }
  return value
}

function describeType(value) {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  return typeof value
}

function typeMatches(type, value) {
  if (type === 'any') return true
  if (type === 'string') return typeof value === 'string'
  if (type === 'string[]') return Array.isArray(value) && value.every((item) => typeof item === 'string')
  if (type === 'number') return isFiniteNumber(value)
  if (type === 'number[]') return Array.isArray(value) && value.every(isFiniteNumber)
  if (type === 'boolean') return typeof value === 'boolean'
  if (type === 'object') return isPlainObject(value)
  if (type === 'array') return Array.isArray(value)
  return false
}

/** `required` 与必填校验的统一语义：`undefined` / `null` / 纯空白字符串都算缺失。 */
function isPresent(value) {
  if (value === undefined || value === null) return false
  if (typeof value === 'string') return value.trim() !== ''
  return true
}

function valueLength(value) {
  if (typeof value === 'string') return value.length
  if (Array.isArray(value)) return value.length
  return null
}

function pushError(errors, error) {
  if (errors.length < MAX_ERRORS) {
    errors.push(error)
    return
  }
  if (errors.length === MAX_ERRORS) {
    errors.push({ code: 'errors-truncated', message: `错误超过 ${MAX_ERRORS} 条，后续已截断` })
  }
}

/** 把 `1` / `'1'` 归一化为正整数版本号；其它返回 `null`。 */
function toSchemaVersion(value) {
  if (typeof value === 'number' && Number.isInteger(value) && value > 0) return value
  if (typeof value === 'string' && /^[0-9]+$/.test(value.trim())) {
    const parsed = Number(value.trim())
    return parsed > 0 ? parsed : null
  }
  return null
}

/** 编译正则（去掉 g/y，避免 `lastIndex` 状态污染）；非法返回 `null`。 */
function compilePattern(raw) {
  const source = raw instanceof RegExp ? raw.source : typeof raw === 'string' ? raw : null
  if (source === null) return null
  try {
    return new RegExp(source)
  } catch {
    return null
  }
}

/** 归一化调用方传入的 domainKey：非字符串一律视为空（→ 未知域走 fallback）。 */
function normalizeRequestedKey(value) {
  if (typeof value !== 'string') return ''
  return value.trim().slice(0, 64)
}

// ---------------------------------------------------------------------------
// 定义规范化
// ---------------------------------------------------------------------------

function normalizeFieldDescriptor(name, raw, errors) {
  if (!FIELD_NAME.test(name)) {
    pushError(errors, {
      code: 'invalid-field-name',
      field: name,
      message: 'extensionSchema 字段名必须是 1–64 位字母开头的字母/数字/下划线',
    })
    return null
  }

  const descriptor = {
    name,
    type: 'any',
    required: false,
    description: '',
    enumValues: null,
    min: null,
    max: null,
    minLength: null,
    maxLength: null,
    pattern: null,
  }

  if (typeof raw === 'string') {
    descriptor.type = raw
  } else if (isPlainObject(raw)) {
    if (raw.type !== undefined) descriptor.type = raw.type
    descriptor.required = raw.required === true
    if (typeof raw.description === 'string') descriptor.description = oneLine(raw.description, 200)
    if (raw.enum !== undefined) {
      if (!Array.isArray(raw.enum) || raw.enum.length === 0) {
        pushError(errors, { code: 'invalid-enum', field: name, message: 'enum 必须是非空数组' })
      } else {
        descriptor.enumValues = [...raw.enum]
      }
    }
    for (const key of ['min', 'max', 'minLength', 'maxLength']) {
      if (raw[key] === undefined) continue
      if (!isFiniteNumber(raw[key])) {
        pushError(errors, { code: 'invalid-constraint', field: name, constraint: key, message: `${key} 必须是有限数字` })
        continue
      }
      descriptor[key] = raw[key]
    }
    if (raw.pattern !== undefined) {
      const compiled = compilePattern(raw.pattern)
      if (!compiled) {
        pushError(errors, { code: 'invalid-pattern', field: name, message: 'pattern 必须是合法正则表达式' })
      } else {
        descriptor.pattern = compiled
      }
    }
  } else {
    pushError(errors, {
      code: 'invalid-field-descriptor',
      field: name,
      message: '字段描述必须是类型字符串或 { type, required, enum, ... } 对象',
    })
    return null
  }

  if (!EXTENSION_FIELD_TYPES.includes(descriptor.type)) {
    pushError(errors, { code: 'unknown-field-type', field: name, type: descriptor.type, message: `未知字段类型 ${descriptor.type}` })
    return null
  }

  if (descriptor.enumValues) {
    if (descriptor.type !== 'string' && descriptor.type !== 'number') {
      pushError(errors, { code: 'enum-requires-scalar', field: name, message: 'enum 只能用于 string / number 字段' })
    } else {
      for (const candidate of descriptor.enumValues) {
        const matches = descriptor.type === 'number' ? isFiniteNumber(candidate) : typeof candidate === 'string'
        if (!matches) {
          pushError(errors, { code: 'enum-value-type-mismatch', field: name, message: 'enum 取值类型必须与字段类型一致' })
          break
        }
      }
    }
  }

  if ((descriptor.min !== null || descriptor.max !== null) && descriptor.type !== 'number') {
    pushError(errors, { code: 'range-requires-number', field: name, message: 'min / max 只能用于 number 字段' })
  }
  if ((descriptor.minLength !== null || descriptor.maxLength !== null) && !['string', 'string[]', 'number[]', 'array'].includes(descriptor.type)) {
    pushError(errors, { code: 'length-requires-collection', field: name, message: 'minLength / maxLength 只能用于 string 或数组字段' })
  }
  if (descriptor.pattern && descriptor.type !== 'string') {
    pushError(errors, { code: 'pattern-requires-string', field: name, message: 'pattern 只能用于 string 字段' })
  }
  if (descriptor.min !== null && descriptor.max !== null && descriptor.min > descriptor.max) {
    pushError(errors, { code: 'invalid-range', field: name, message: 'min 不能大于 max' })
  }

  return descriptor
}

function normalizeFieldRule(raw, errors) {
  if (typeof raw.field !== 'string' || !FIELD_NAME.test(raw.field)) {
    pushError(errors, { code: 'invalid-rule-field', message: '字段规则的 field 必须是合法字段名' })
    return null
  }
  if (typeof raw.rule !== 'string' || !FIELD_RULE_NAMES.includes(raw.rule)) {
    pushError(errors, { code: 'unknown-rule', field: raw.field, rule: raw.rule, message: `未知字段规则 ${String(raw.rule)}` })
    return null
  }

  const rule = {
    field: raw.field,
    rule: raw.rule,
    value: null,
    message: typeof raw.message === 'string' ? oneLine(raw.message, 200) : '',
  }

  switch (raw.rule) {
    case 'required':
      break
    case 'type':
      if (!EXTENSION_FIELD_TYPES.includes(raw.value)) {
        pushError(errors, { code: 'unknown-field-type', field: raw.field, type: raw.value, message: `未知字段类型 ${String(raw.value)}` })
        return null
      }
      rule.value = raw.value
      break
    case 'min':
    case 'max':
    case 'minLength':
    case 'maxLength':
      if (!isFiniteNumber(raw.value)) {
        pushError(errors, { code: 'invalid-constraint', field: raw.field, rule: raw.rule, message: `${raw.rule} 必须是有限数字` })
        return null
      }
      rule.value = raw.value
      break
    case 'enum':
      if (!Array.isArray(raw.value) || raw.value.length === 0) {
        pushError(errors, { code: 'invalid-enum', field: raw.field, message: 'enum 规则需要非空数组' })
        return null
      }
      rule.value = [...raw.value]
      break
    case 'pattern': {
      const compiled = compilePattern(raw.value)
      if (!compiled) {
        pushError(errors, { code: 'invalid-pattern', field: raw.field, message: 'pattern 规则需要合法正则表达式' })
        return null
      }
      rule.value = compiled
      break
    }
    case 'notEqual':
      rule.value = raw.value
      break
    default:
      pushError(errors, { code: 'unknown-rule', field: raw.field, rule: raw.rule, message: `未知字段规则 ${raw.rule}` })
      return null
  }

  return rule
}

function normalizeRules(raw, errors) {
  const result = { fieldRules: [], customRules: [] }
  if (raw === undefined || raw === null) return result

  const items = Array.isArray(raw) ? raw : [raw]
  items.forEach((item, index) => {
    if (typeof item === 'function') {
      result.customRules.push({ label: item.name || `custom-${index + 1}`, check: item })
      return
    }
    if (!isPlainObject(item)) {
      pushError(errors, { code: 'invalid-rule', index, message: 'validationRules 每个条目必须是函数、字段规则对象或 { check }' })
      return
    }
    if (item.rule !== undefined) {
      const rule = normalizeFieldRule(item, errors)
      if (rule) result.fieldRules.push(rule)
      return
    }
    if (typeof item.check === 'function') {
      const label = typeof item.label === 'string' && item.label.trim() ? oneLine(item.label, 80) : item.check.name || `custom-${index + 1}`
      result.customRules.push({ label, check: item.check })
      return
    }
    pushError(errors, { code: 'invalid-rule', index, message: '字段规则必须带 rule；自定义规则请用函数或 { check }' })
  })
  return result
}

function normalizeLifecycle(raw, errors) {
  const result = { optionalStates: [], transitions: {}, description: '' }
  if (raw === undefined || raw === null) return result

  let states = null
  let transitions = null
  if (Array.isArray(raw)) {
    states = raw
  } else if (isPlainObject(raw)) {
    states = raw.states ?? raw.optionalStates ?? []
    transitions = raw.transitions ?? null
    if (typeof raw.description === 'string') result.description = oneLine(raw.description, 200)
  } else {
    pushError(errors, { code: 'invalid-lifecycle', message: 'optionalLifecycle 必须是状态数组或 { states, transitions }' })
    return result
  }

  if (!Array.isArray(states)) {
    pushError(errors, { code: 'invalid-lifecycle', message: 'optionalLifecycle.states 必须是数组' })
    states = []
  }

  const seen = new Set()
  for (const state of states) {
    if (typeof state !== 'string' || !IDENTIFIER.test(state)) {
      pushError(errors, { code: 'invalid-lifecycle-state', state, message: '附加状态必须是 2–64 位小写字母/数字/下划线，且以字母开头' })
      continue
    }
    if (CORE_LIFECYCLE_STATUSES.includes(state)) {
      pushError(errors, { code: 'core-state-conflict', state, message: `附加状态不能复用核心状态 ${state}` })
      continue
    }
    if (seen.has(state)) {
      pushError(errors, { code: 'duplicate-lifecycle-state', state, message: `附加状态 ${state} 重复声明` })
      continue
    }
    seen.add(state)
    result.optionalStates.push(state)
  }

  if (transitions !== null) {
    if (!isPlainObject(transitions)) {
      pushError(errors, { code: 'invalid-lifecycle', message: 'optionalLifecycle.transitions 必须是对象' })
      return result
    }
    const allowed = new Set([...CORE_LIFECYCLE_STATUSES, ...result.optionalStates])
    for (const [from, targets] of Object.entries(transitions)) {
      if (!allowed.has(from)) {
        pushError(errors, { code: 'unknown-transition-state', state: from, message: `迁移起点 ${from} 不是已声明状态` })
        continue
      }
      if (!Array.isArray(targets)) {
        pushError(errors, { code: 'invalid-transition-targets', state: from, message: `迁移目标列表必须是数组（${from}）` })
        continue
      }
      const list = []
      for (const target of targets) {
        if (typeof target !== 'string' || !allowed.has(target)) {
          pushError(errors, { code: 'unknown-transition-state', state: target, from, message: `迁移目标 ${String(target)} 不是已声明状态` })
          continue
        }
        if (!list.includes(target)) list.push(target)
      }
      result.transitions[from] = list
    }
  }

  return result
}

function normalizeDisplayMetadata(raw, domainKey, errors) {
  const metadata = {
    label: domainKey || '未命名领域',
    description: '',
    icon: '',
    locale: '',
    sensitive: false,
    requiresOptIn: false,
  }
  if (raw === undefined || raw === null) return metadata
  if (!isPlainObject(raw)) {
    pushError(errors, { code: 'invalid-display-metadata', message: 'displayMetadata 必须是对象' })
    return metadata
  }
  if (typeof raw.label === 'string' && raw.label.trim()) metadata.label = oneLine(raw.label, 80)
  if (typeof raw.description === 'string') metadata.description = oneLine(raw.description, 300)
  if (typeof raw.icon === 'string') metadata.icon = oneLine(raw.icon, 40)
  if (typeof raw.locale === 'string') metadata.locale = oneLine(raw.locale, 20)
  metadata.sensitive = raw.sensitive === true
  metadata.requiresOptIn = raw.requiresOptIn === true
  return metadata
}

function buildSchemaRules(descriptor) {
  const rules = []
  if (descriptor.required) rules.push({ field: descriptor.name, rule: 'required', value: null, message: '' })
  if (descriptor.type !== 'any') rules.push({ field: descriptor.name, rule: 'type', value: descriptor.type, message: '' })
  if (descriptor.enumValues) rules.push({ field: descriptor.name, rule: 'enum', value: descriptor.enumValues, message: '' })
  if (descriptor.min !== null) rules.push({ field: descriptor.name, rule: 'min', value: descriptor.min, message: '' })
  if (descriptor.max !== null) rules.push({ field: descriptor.name, rule: 'max', value: descriptor.max, message: '' })
  if (descriptor.minLength !== null) rules.push({ field: descriptor.name, rule: 'minLength', value: descriptor.minLength, message: '' })
  if (descriptor.maxLength !== null) rules.push({ field: descriptor.name, rule: 'maxLength', value: descriptor.maxLength, message: '' })
  if (descriptor.pattern) rules.push({ field: descriptor.name, rule: 'pattern', value: descriptor.pattern, message: '' })
  return rules
}

/**
 * 规范化并校验一个领域定义。
 *
 * @returns {{ definition: object|null, errors: object[], domainKey: string|null }}
 *   `definition` 为 `null` 表示定义非法（调用方不得入库）。
 */
function normalizeDefinition(raw, { builtin, now }) {
  const errors = []
  if (!isPlainObject(raw)) {
    pushError(errors, { code: 'invalid-definition', message: '领域定义必须是对象' })
    return { definition: null, errors, domainKey: null }
  }

  const requestedDomainKey = typeof raw.domainKey === 'string' ? raw.domainKey.trim() : ''
  if (!IDENTIFIER.test(requestedDomainKey)) {
    pushError(errors, {
      code: 'invalid-domain-key',
      domainKey: requestedDomainKey,
      message: 'domainKey 必须是 2–64 位小写字母/数字/下划线，且以字母开头',
    })
  }

  const rawVersion = raw.schemaVersion ?? raw.version ?? 1
  const schemaVersion = toSchemaVersion(rawVersion)
  if (schemaVersion === null) {
    pushError(errors, { code: 'invalid-schema-version', message: 'schemaVersion 必须是正整数' })
  }
  let version = schemaVersion ?? 1
  if (raw.version !== undefined) {
    const parsedVersion = toSchemaVersion(raw.version)
    if (parsedVersion === null) {
      pushError(errors, { code: 'invalid-version', message: 'version 必须是正整数' })
    } else {
      version = parsedVersion
    }
  }

  const supportedRecordTypes = []
  if (raw.supportedRecordTypes !== undefined) {
    if (!Array.isArray(raw.supportedRecordTypes)) {
      pushError(errors, { code: 'invalid-record-types', message: 'supportedRecordTypes 必须是数组（空数组表示不限制）' })
    } else {
      for (const recordType of raw.supportedRecordTypes) {
        if (typeof recordType !== 'string' || !IDENTIFIER.test(recordType)) {
          pushError(errors, { code: 'invalid-record-type', recordType, message: 'recordType 必须是 2–64 位小写字母/数字/下划线' })
          continue
        }
        if (!supportedRecordTypes.includes(recordType)) supportedRecordTypes.push(recordType)
      }
    }
  }

  const extensionSchema = []
  if (raw.extensionSchema !== undefined && raw.extensionSchema !== null) {
    if (!isPlainObject(raw.extensionSchema)) {
      pushError(errors, { code: 'invalid-extension-schema', message: 'extensionSchema 必须是 { 字段名: 描述 } 对象' })
    } else {
      for (const [name, descriptor] of Object.entries(raw.extensionSchema)) {
        const normalized = normalizeFieldDescriptor(name, descriptor, errors)
        if (normalized) extensionSchema.push(normalized)
      }
    }
  }

  const validationRules = normalizeRules(raw.validationRules, errors)
  const lifecycle = normalizeLifecycle(raw.optionalLifecycle, errors)
  const displayMetadata = normalizeDisplayMetadata(raw.displayMetadata, requestedDomainKey, errors)
  const allowUnknownFields = raw.allowUnknownFields === true

  // fallback 域必须宽松：否则「未知领域 → general_event」会因未知字段反而整体失败。
  if (requestedDomainKey === REGISTRY_FALLBACK_DOMAIN_KEY && !allowUnknownFields) {
    pushError(errors, {
      code: 'fallback-requires-unknown-fields',
      message: `${REGISTRY_FALLBACK_DOMAIN_KEY} 作为降级域必须 allowUnknownFields: true`,
    })
  }

  const definition = {
    domainKey: requestedDomainKey,
    schemaVersion: schemaVersion ?? 1,
    version,
    supportedRecordTypes,
    extensionSchema,
    declaredFields: new Set(extensionSchema.map((descriptor) => descriptor.name)),
    schemaRules: extensionSchema.flatMap(buildSchemaRules),
    validationRules,
    optionalStates: lifecycle.optionalStates,
    transitions: lifecycle.transitions,
    lifecycleDescription: lifecycle.description,
    allowUnknownFields,
    displayMetadata,
    builtin: builtin === true,
    registeredAt: now(),
  }

  return { definition: errors.length === 0 ? definition : null, errors, domainKey: requestedDomainKey || null }
}

// ---------------------------------------------------------------------------
// 校验执行
// ---------------------------------------------------------------------------

function normalizeRuleError(item, label) {
  if (typeof item === 'string') {
    return { code: 'rule-failed', rule: label, message: oneLine(item, 200) }
  }
  if (isPlainObject(item)) {
    return {
      code: typeof item.code === 'string' && item.code.trim() ? oneLine(item.code, 80) : 'rule-failed',
      rule: label,
      ...(typeof item.field === 'string' ? { field: item.field } : {}),
      message: oneLine(item.message ?? '', 200),
    }
  }
  return { code: 'rule-failed', rule: label, message: `自定义校验 ${label} 返回了无法识别的错误项` }
}

/** 把自定义校验的返回值收敛为错误数组：`true`/`undefined` 表示通过。 */
function collectRuleOutcome(outcome, label) {
  if (outcome === undefined || outcome === null || outcome === true) return []
  if (outcome === false) return [{ code: 'rule-failed', rule: label, message: `自定义校验 ${label} 未通过` }]
  if (typeof outcome === 'string') return [{ code: 'rule-failed', rule: label, message: oneLine(outcome, 200) }]
  if (Array.isArray(outcome)) return outcome.flatMap((item) => collectRuleOutcome(item, label))
  if (isPlainObject(outcome)) {
    if (Array.isArray(outcome.errors) && outcome.errors.length > 0) {
      return outcome.errors.flatMap((item) => normalizeRuleError(item, label))
    }
    if (typeof outcome.message === 'string' && outcome.message.trim()) {
      return [{ code: typeof outcome.code === 'string' ? oneLine(outcome.code, 80) : 'rule-failed', rule: label, message: oneLine(outcome.message, 200) }]
    }
    if (outcome.ok === true) return []
    if (outcome.ok === false) return [{ code: 'rule-failed', rule: label, message: `自定义校验 ${label} 未通过` }]
  }
  return [{ code: 'rule-failed', rule: label, message: `自定义校验 ${label} 返回了无法识别的结果` }]
}

function evaluateFieldRule(rule, data, errors) {
  const present = isPresent(data[rule.field])
  const value = data[rule.field]

  switch (rule.rule) {
    case 'required':
      if (!present) {
        pushError(errors, { code: 'required', field: rule.field, message: rule.message || `缺少必填字段 ${rule.field}` })
      }
      return
    case 'type':
      if (present && !typeMatches(rule.value, value)) {
        pushError(errors, {
          code: 'type-mismatch',
          field: rule.field,
          expected: rule.value,
          received: describeType(value),
          message: rule.message || `字段 ${rule.field} 应为 ${rule.value}`,
        })
      }
      return
    case 'enum':
      if (present && !rule.value.some((candidate) => candidate === value)) {
        pushError(errors, {
          code: 'enum-mismatch',
          field: rule.field,
          expected: rule.value,
          received: value,
          message: rule.message || `字段 ${rule.field} 的值不在允许范围内`,
        })
      }
      return
    case 'min':
      if (present && isFiniteNumber(value) && value < rule.value) {
        pushError(errors, { code: 'below-min', field: rule.field, expected: rule.value, received: value, message: rule.message || `字段 ${rule.field} 不能小于 ${rule.value}` })
      }
      return
    case 'max':
      if (present && isFiniteNumber(value) && value > rule.value) {
        pushError(errors, { code: 'above-max', field: rule.field, expected: rule.value, received: value, message: rule.message || `字段 ${rule.field} 不能大于 ${rule.value}` })
      }
      return
    case 'minLength': {
      const length = valueLength(value)
      if (present && length !== null && length < rule.value) {
        pushError(errors, { code: 'min-length', field: rule.field, expected: rule.value, received: length, message: rule.message || `字段 ${rule.field} 长度不能小于 ${rule.value}` })
      }
      return
    }
    case 'maxLength': {
      const length = valueLength(value)
      if (present && length !== null && length > rule.value) {
        pushError(errors, { code: 'max-length', field: rule.field, expected: rule.value, received: length, message: rule.message || `字段 ${rule.field} 长度不能大于 ${rule.value}` })
      }
      return
    }
    case 'pattern':
      if (present && typeof value === 'string' && rule.value && !rule.value.test(value)) {
        pushError(errors, { code: 'pattern-mismatch', field: rule.field, expected: rule.value.source, message: rule.message || `字段 ${rule.field} 格式不匹配` })
      }
      return
    case 'notEqual':
      if (present && value === rule.value) {
        pushError(errors, { code: 'not-equal', field: rule.field, message: rule.message || `字段 ${rule.field} 不能等于 ${String(rule.value)}` })
      }
      return
    default:
      pushError(errors, { code: 'unknown-rule', field: rule.field, rule: rule.rule, message: `未知字段规则 ${rule.rule}` })
  }
}

function evaluateSchema(definition, data, errors) {
  const rules = definition.schemaRules.concat(definition.validationRules.fieldRules)

  // 先做类型检查：类型不匹配时跳过同字段的其它约束，避免同一问题报多条互相矛盾的错误。
  const brokenTypeFields = new Set()
  for (const rule of rules) {
    if (rule.rule !== 'type') continue
    const before = errors.length
    evaluateFieldRule(rule, data, errors)
    if (errors.length !== before) brokenTypeFields.add(rule.field)
  }
  for (const rule of rules) {
    if (rule.rule === 'type') continue
    if (brokenTypeFields.has(rule.field)) continue
    evaluateFieldRule(rule, data, errors)
  }

  if (!definition.allowUnknownFields) {
    for (const key of Object.keys(data)) {
      if (!definition.declaredFields.has(key)) {
        pushError(errors, { code: 'unknown-field', field: key, message: `字段 ${key} 未在 extensionSchema 中声明` })
      }
    }
  }

  for (const custom of definition.validationRules.customRules) {
    let outcome
    try {
      outcome = custom.check(data)
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      pushError(errors, { code: 'rule-threw', rule: custom.label, message: `自定义校验 ${custom.label} 抛错：${oneLine(detail, 120)}` })
      continue
    }
    // 异步校验不在同步契约内：显式报错，而不是静默当作通过。
    if (outcome && typeof outcome.then === 'function') {
      pushError(errors, { code: 'rule-async-unsupported', rule: custom.label, message: `自定义校验 ${custom.label} 返回 Promise，validateExtension 是同步契约` })
      continue
    }
    for (const error of collectRuleOutcome(outcome, custom.label)) pushError(errors, error)
  }
}

// ---------------------------------------------------------------------------
// 内置领域定义
// ---------------------------------------------------------------------------

/** 通用软件项目：仓库/技术栈/里程碑/风险，附加 blocked / in_review / released。 */
const SOFTWARE_PROJECT_DEFINITION = {
  domainKey: 'software_project',
  version: 1,
  schemaVersion: 1,
  supportedRecordTypes: ['project', 'milestone', 'release', 'incident'],
  extensionSchema: {
    repo_path: { type: 'string', maxLength: 500, description: '仓库路径或 URL，只存引用不存内容' },
    tech_stack: { type: 'string[]', description: '技术栈标签' },
    milestone: { type: 'string' },
    risk_level: { type: 'string', enum: ['low', 'medium', 'high'] },
    mitigation: { type: 'string', description: '高风险时的缓解措施' },
  },
  validationRules: [
    function requireMitigationForHighRisk(data) {
      if (data.risk_level !== 'high') return true
      if (typeof data.mitigation === 'string' && data.mitigation.trim() !== '') return true
      return ['风险等级为 high 时必须写 mitigation（缓解措施）']
    },
  ],
  optionalLifecycle: {
    states: ['blocked', 'in_review', 'released'],
    transitions: {
      blocked: ['active', 'released'],
      in_review: ['active', 'released'],
      released: ['archived'],
    },
    description: '项目可被阻塞、等待评审或已发布；核心迁移仍由 continuity.js 裁决',
  },
  displayMetadata: { label: '软件项目', description: '跨会话跟踪的软件项目/里程碑' },
}

/** 通用任务：一次性任务/清单/例行事项。 */
const GENERAL_TASK_DEFINITION = {
  domainKey: 'general_task',
  version: 1,
  schemaVersion: 1,
  supportedRecordTypes: ['task', 'checklist', 'routine'],
  extensionSchema: {
    due_hint: { type: 'string', description: '自然语言截止提示（不替代 record.due_at）' },
    effort: { type: 'string', enum: ['small', 'medium', 'large'] },
    dependencies: { type: 'string[]' },
  },
  validationRules: [
    function requireDueHintForLargeEffort(data) {
      if (data.effort !== 'large') return true
      if (typeof data.due_hint === 'string' && data.due_hint.trim() !== '') return true
      return ['effort 为 large 的任务需要 due_hint']
    },
  ],
  optionalLifecycle: ['waiting', 'delegated'],
  displayMetadata: { label: '通用任务', description: '日常任务/清单/例行事项' },
}

/** 技术问题：缺陷、事故、回归与根因分析。 */
const TECHNICAL_ISSUE_DEFINITION = {
  domainKey: 'technical_issue',
  version: 1,
  schemaVersion: 1,
  supportedRecordTypes: ['bug', 'incident', 'regression', 'rca'],
  extensionSchema: {
    severity: { type: 'string', enum: ['low', 'medium', 'high', 'critical'] },
    repro_steps: { type: 'string[]' },
    affected_versions: { type: 'string[]' },
    root_cause: { type: 'string' },
  },
  validationRules: [
    function requireReproForCritical(data) {
      if (data.severity !== 'critical') return true
      if (Array.isArray(data.repro_steps) && data.repro_steps.length > 0) return true
      return ['critical 问题必须提供 repro_steps']
    },
  ],
  optionalLifecycle: {
    states: ['triaged', 'fixing', 'verified'],
    transitions: { triaged: ['fixing', 'verified'], fixing: ['verified'], verified: ['archived'] },
  },
  displayMetadata: { label: '技术问题', description: '故障/缺陷/事故的持续跟踪' },
}

/** 个人目标：目标、习惯与阶段回顾。 */
const PERSONAL_GOAL_DEFINITION = {
  domainKey: 'personal_goal',
  version: 1,
  schemaVersion: 1,
  supportedRecordTypes: ['goal', 'habit', 'review'],
  extensionSchema: {
    target_date: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$', description: '目标日期，YYYY-MM-DD' },
    motivation: { type: 'string' },
    progress: { type: 'number', min: 0, max: 100 },
    habits: { type: 'string[]' },
  },
  validationRules: [],
  optionalLifecycle: ['on_track', 'at_risk', 'achieved'],
  displayMetadata: { label: '个人目标', description: '长期目标/习惯养成' },
}

/** 通用事件：默认降级域，宽松（允许未声明字段），不限制 recordType。 */
const GENERAL_EVENT_DEFINITION = {
  domainKey: 'general_event',
  version: 1,
  schemaVersion: 1,
  allowUnknownFields: true,
  supportedRecordTypes: [],
  extensionSchema: {
    when: { type: 'string' },
    location: { type: 'string' },
    participants: { type: 'string[]' },
  },
  validationRules: [],
  optionalLifecycle: ['planned', 'occurred', 'cancelled'],
  displayMetadata: { label: '通用事件', description: '没有专门领域结构的事项（默认降级目标）' },
}

/** 内置领域定义（顺序即 `list()` 的自然顺序）；全部深冻结，调用方不能改。 */
export const BUILTIN_DOMAIN_DEFINITIONS = deepFreeze([
  SOFTWARE_PROJECT_DEFINITION,
  GENERAL_TASK_DEFINITION,
  TECHNICAL_ISSUE_DEFINITION,
  PERSONAL_GOAL_DEFINITION,
  GENERAL_EVENT_DEFINITION,
])

/** 默认注册的 5 个内置领域键。 */
export const BUILTIN_DOMAIN_KEYS = Object.freeze(BUILTIN_DOMAIN_DEFINITIONS.map((definition) => definition.domainKey))

/**
 * 医疗领域：**可选**注册（默认不注册；§4「医疗扩展作为第三方示例，不作为验收前置」）。
 *
 * 只是 `extension_data` 的字段白名单与附加状态，不新建 Patient/Case/Encounter 表，
 * 也不改核心 schema；`displayMetadata.sensitive` 明确标记为敏感域。
 */
export const MEDICAL_DOMAIN_DEFINITION = deepFreeze({
  domainKey: 'medical',
  version: 1,
  schemaVersion: 1,
  supportedRecordTypes: ['case', 'encounter', 'diagnosis', 'medication'],
  extensionSchema: {
    patient_ref: { type: 'string', required: true, description: '患者引用 id，不复制姓名/正文' },
    chief_complaint: { type: 'string' },
    encounter_type: { type: 'string', enum: ['outpatient', 'inpatient', 'emergency'] },
    diagnosis_codes: { type: 'string[]' },
    medications: { type: 'string[]' },
  },
  validationRules: [
    { field: 'patient_ref', rule: 'maxLength', value: 200 },
  ],
  optionalLifecycle: {
    states: ['diagnosed', 'in_treatment', 'follow_up'],
    transitions: { diagnosed: ['in_treatment', 'follow_up'], in_treatment: ['follow_up'], follow_up: ['archived'] },
  },
  displayMetadata: {
    label: '医疗（可选领域扩展）',
    description: '可选示例域：只在显式注册后可用，不污染核心 schema',
    sensitive: true,
    requiresOptIn: true,
  },
})

// ---------------------------------------------------------------------------
// 注册表
// ---------------------------------------------------------------------------

/** 对外视图：只含元数据，不含内部校验闭包 / Map / Set。 */
function buildView(definition) {
  return {
    domainKey: definition.domainKey,
    schemaVersion: definition.schemaVersion,
    version: definition.version,
    builtin: definition.builtin,
    supportedRecordTypes: [...definition.supportedRecordTypes],
    restrictedRecordTypes: definition.supportedRecordTypes.length > 0,
    extensionSchema: definition.extensionSchema.map((descriptor) => ({
      name: descriptor.name,
      type: descriptor.type,
      required: descriptor.required,
      description: descriptor.description,
      enumValues: descriptor.enumValues ? [...descriptor.enumValues] : null,
      min: descriptor.min,
      max: descriptor.max,
      minLength: descriptor.minLength,
      maxLength: descriptor.maxLength,
      pattern: descriptor.pattern ? descriptor.pattern.source : null,
    })),
    allowUnknownFields: definition.allowUnknownFields,
    validationRules: {
      fieldRules: definition.validationRules.fieldRules.map((rule) => ({
        field: rule.field,
        rule: rule.rule,
        value: cloneValue(rule.value),
        message: rule.message,
      })),
      customRuleCount: definition.validationRules.customRules.length,
      customRuleLabels: definition.validationRules.customRules.map((custom) => custom.label),
    },
    lifecycle: {
      core: [...CORE_LIFECYCLE_STATUSES],
      optional: [...definition.optionalStates],
      statuses: [...CORE_LIFECYCLE_STATUSES, ...definition.optionalStates],
      transitions: cloneValue(definition.transitions),
      description: definition.lifecycleDescription,
    },
    displayMetadata: cloneValue(definition.displayMetadata),
    sensitive: definition.displayMetadata.sensitive === true,
    registeredAt: definition.registeredAt,
  }
}

/**
 * 创建领域注册表。
 *
 * @param {{
 *   log?: (event: string, data?: object) => void,
 *   now?: () => string,
 *   includeMedical?: boolean,
 * }} [options]
 *   `includeMedical: true` 时额外注册可选医疗域；默认不注册（medical 需显式 opt-in）。
 */
export function createDomainRegistry(options = {}) {
  const log = typeof options?.log === 'function' ? options.log : null
  const now = typeof options?.now === 'function' ? options.now : () => new Date().toISOString()
  /** @type {Map<string, object>} 内部定义（已冻结），永不直接返回给调用方。 */
  const definitions = new Map()

  function resolveDomain(requestedDomainKey) {
    const known = requestedDomainKey.length > 0 && definitions.has(requestedDomainKey)
    const definition = known
      ? definitions.get(requestedDomainKey)
      : definitions.get(REGISTRY_FALLBACK_DOMAIN_KEY) ?? null
    return { known, definition }
  }

  function registerDefinition(rawDefinition, { builtin = false, replace = false } = {}) {
    const { definition, errors, domainKey } = normalizeDefinition(rawDefinition, { builtin, now })
    if (!definition) {
      log?.('domain-registry-rejected', { domainKey, errors: errors.map((error) => error.code) })
      return { ok: false, domainKey, errors }
    }
    if (definitions.has(definition.domainKey) && !replace) {
      const error = {
        code: 'already-registered',
        domainKey: definition.domainKey,
        message: `领域 ${definition.domainKey} 已注册；升级定义请显式 { replace: true }`,
      }
      log?.('domain-registry-rejected', { domainKey: definition.domainKey, errors: [error.code] })
      return { ok: false, domainKey: definition.domainKey, errors: [error] }
    }
    const replaced = definitions.has(definition.domainKey)
    // v3.8.1（P4V-10）：`replace` 只用于升级，不允许把 schemaVersion 回退。
    // 已落库的 extension_data 是按当前版本写入的，降版本会让存量数据永久无法校验。
    if (replaced) {
      const current = definitions.get(definition.domainKey)
      if (definition.schemaVersion < current.schemaVersion) {
        const error = {
          code: 'schema-version-regression',
          domainKey: definition.domainKey,
          expected: current.schemaVersion,
          received: definition.schemaVersion,
          message: `领域 ${definition.domainKey} 的 schemaVersion 不能从 ${current.schemaVersion} 回退到 ${definition.schemaVersion}`,
        }
        log?.('domain-registry-rejected', { domainKey: definition.domainKey, errors: [error.code] })
        return { ok: false, domainKey: definition.domainKey, errors: [error] }
      }
    }
    definitions.set(definition.domainKey, deepFreeze(definition))
    log?.('domain-registry-registered', {
      domainKey: definition.domainKey,
      schemaVersion: definition.schemaVersion,
      version: definition.version,
      builtin: definition.builtin,
      replaced,
    })
    return { ok: true, domainKey: definition.domainKey, definition: deepFreeze(buildView(definition)) }
  }

  for (const builtinDefinition of BUILTIN_DOMAIN_DEFINITIONS) {
    registerDefinition(builtinDefinition, { builtin: true })
  }
  if (options?.includeMedical === true) {
    registerDefinition(MEDICAL_DOMAIN_DEFINITION, { builtin: true })
  }

  /** 注册领域定义；返回 `{ ok, domainKey, definition?, errors }`。 */
  function register(rawDefinition, registerOptions = {}) {
    return registerDefinition(rawDefinition, {
      builtin: false,
      replace: registerOptions?.replace === true,
    })
  }

  /** 显式注册可选医疗域（幂等）。 */
  function registerMedical() {
    if (definitions.has(MEDICAL_DOMAIN_DEFINITION.domainKey)) {
      return { ok: true, domainKey: MEDICAL_DOMAIN_DEFINITION.domainKey, alreadyRegistered: true }
    }
    return { ...registerDefinition(MEDICAL_DOMAIN_DEFINITION, { builtin: true }), alreadyRegistered: false }
  }

  function has(domainKey) {
    const requestedDomainKey = normalizeRequestedKey(domainKey)
    return requestedDomainKey.length > 0 && definitions.has(requestedDomainKey)
  }

  function get(domainKey) {
    const requestedDomainKey = normalizeRequestedKey(domainKey)
    const { known, definition } = resolveDomain(requestedDomainKey)
    if (!definition) {
      return { ok: false, known: false, unknown: true, requestedDomainKey, errors: [{ code: 'registry-unavailable', message: '注册表没有 fallback 定义' }] }
    }
    if (!known) log?.('domain-registry-unknown', { requestedDomainKey, domainKey: definition.domainKey, source: 'get' })
    return deepFreeze({
      ...buildView(definition),
      ok: true,
      known,
      unknown: !known,
      requestedDomainKey,
      fallbackDomainKey: known ? null : REGISTRY_FALLBACK_DOMAIN_KEY,
    })
  }

  function list() {
    return deepFreeze([...definitions.values()].map((definition) => buildView(definition)))
  }

  function validateExtension(domainKey, schemaVersion, data) {
    const requestedDomainKey = normalizeRequestedKey(domainKey)
    const { known, definition } = resolveDomain(requestedDomainKey)
    if (!definition) {
      return {
        ok: false,
        known: false,
        unknown: true,
        requestedDomainKey,
        domainKey: REGISTRY_FALLBACK_DOMAIN_KEY,
        schemaVersion: null,
        errors: [{ code: 'registry-unavailable', message: '注册表没有 fallback 定义' }],
        warnings: [],
      }
    }
    if (!known) {
      log?.('domain-registry-unknown', { requestedDomainKey, domainKey: definition.domainKey, source: 'validateExtension' })
    }

    const warnings = known
      ? []
      : [{ code: 'unknown-domain', message: `未知领域 ${requestedDomainKey || '(empty)'}，按 ${definition.domainKey} 校验` }]
    const base = {
      known,
      unknown: !known,
      requestedDomainKey,
      domainKey: definition.domainKey,
      schemaVersion: definition.schemaVersion,
    }

    const version = schemaVersion === undefined || schemaVersion === null
      ? definition.schemaVersion
      : toSchemaVersion(schemaVersion)
    if (version === null) {
      return {
        ...base,
        ok: false,
        receivedSchemaVersion: schemaVersion,
        errors: [{ code: 'invalid-schema-version', expected: definition.schemaVersion, received: schemaVersion, message: 'schemaVersion 必须是正整数' }],
        warnings,
      }
    }
    if (version !== definition.schemaVersion) {
      return {
        ...base,
        ok: false,
        receivedSchemaVersion: version,
        errors: [{
          code: 'schema-version-mismatch',
          expected: definition.schemaVersion,
          received: version,
          message: `领域 ${definition.domainKey} 只接受 schemaVersion ${definition.schemaVersion}，收到 ${version}`,
        }],
        warnings,
      }
    }
    if (!isPlainObject(data)) {
      return {
        ...base,
        ok: false,
        receivedSchemaVersion: version,
        errors: [{ code: 'invalid-data', expected: 'object', received: describeType(data), message: 'extension_data 必须是普通对象' }],
        warnings,
      }
    }

    const errors = []
    evaluateSchema(definition, data, errors)
    const ok = errors.length === 0
    if (!ok) {
      log?.('domain-registry-invalid-extension', {
        requestedDomainKey,
        domainKey: definition.domainKey,
        errors: errors.map((error) => error.code).slice(0, 10),
      })
    }
    return { ...base, ok, receivedSchemaVersion: version, errors, warnings }
  }

  function getLifecycle(domainKey) {
    const requestedDomainKey = normalizeRequestedKey(domainKey)
    const { known, definition } = resolveDomain(requestedDomainKey)
    if (!definition) {
      return { ok: false, known: false, unknown: true, requestedDomainKey, errors: [{ code: 'registry-unavailable', message: '注册表没有 fallback 定义' }] }
    }
    if (!known) log?.('domain-registry-unknown', { requestedDomainKey, domainKey: definition.domainKey, source: 'getLifecycle' })
    return deepFreeze({
      ok: true,
      known,
      unknown: !known,
      requestedDomainKey,
      domainKey: definition.domainKey,
      fallbackDomainKey: known ? null : REGISTRY_FALLBACK_DOMAIN_KEY,
      core: [...CORE_LIFECYCLE_STATUSES],
      optional: [...definition.optionalStates],
      statuses: [...CORE_LIFECYCLE_STATUSES, ...definition.optionalStates],
      transitions: cloneValue(definition.transitions),
      description: definition.lifecycleDescription,
    })
  }

  /**
   * 校验某状态在该领域是否可用：核心状态全域可用，附加状态只属于声明它的领域。
   * v3.8.8（S10）：未知领域只允许核心状态；fallback 域的附加状态不借给未知域。
   */
  function validateStatus(domainKey, status) {
    const requestedDomainKey = normalizeRequestedKey(domainKey)
    const { known, definition } = resolveDomain(requestedDomainKey)
    if (!definition) {
      return { ok: false, known: false, unknown: true, requestedDomainKey, status, errors: [{ code: 'registry-unavailable', message: '注册表没有 fallback 定义' }] }
    }
    if (!known) log?.('domain-registry-unknown', { requestedDomainKey, domainKey: definition.domainKey, source: 'validateStatus' })
    const normalizedStatus = typeof status === 'string' ? status.trim() : ''
    const isCore = CORE_LIFECYCLE_STATUSES.includes(normalizedStatus)
    const isOptional = known && definition.optionalStates.includes(normalizedStatus)
    const errors = []
    if (!isCore && !isOptional) {
      if (!known && definition.optionalStates.includes(normalizedStatus)) {
        pushError(errors, {
          code: 'unknown-domain-status',
          status: normalizedStatus,
          message: `未知领域 ${requestedDomainKey} 不接受附加状态 ${normalizedStatus}`,
        })
      } else {
        pushError(errors, {
          code: 'unknown-status',
          status: normalizedStatus,
          message: `状态 ${normalizedStatus || '(empty)'} 不在领域 ${definition.domainKey} 的允许状态中`,
        })
      }
    }
    return {
      ok: errors.length === 0,
      known,
      unknown: !known,
      requestedDomainKey,
      domainKey: definition.domainKey,
      status: normalizedStatus,
      isCore,
      isOptional,
      errors,
    }
  }

  /**
   * 描述某次状态迁移是否落在领域附加生命周期里。
   *
   * 核心状态之间的迁移**不在本模块裁决**（`delegated: true`，以 `continuity.js` 为准）；
   * 只有「附加状态 ↔ 附加状态」才按 domain 声明的 transitions 判断。
   */
  function canTransition(domainKey, fromStatus, toStatus) {
    const requestedDomainKey = normalizeRequestedKey(domainKey)
    const { known, definition } = resolveDomain(requestedDomainKey)
    if (!definition) {
      return { ok: false, known: false, unknown: true, requestedDomainKey, errors: [{ code: 'registry-unavailable', message: '注册表没有 fallback 定义' }] }
    }
    if (!known) log?.('domain-registry-unknown', { requestedDomainKey, domainKey: definition.domainKey, source: 'canTransition' })

    const from = typeof fromStatus === 'string' ? fromStatus.trim() : ''
    const to = typeof toStatus === 'string' ? toStatus.trim() : ''
    const errors = []
    const knownFrom = CORE_LIFECYCLE_STATUSES.includes(from) || definition.optionalStates.includes(from)
    const knownTo = CORE_LIFECYCLE_STATUSES.includes(to) || definition.optionalStates.includes(to)
    if (!knownFrom) pushError(errors, { code: 'unknown-status', status: from, message: `状态 ${from || '(empty)'} 不在领域 ${definition.domainKey} 的允许状态中` })
    if (!knownTo) pushError(errors, { code: 'unknown-status', status: to, message: `状态 ${to || '(empty)'} 不在领域 ${definition.domainKey} 的允许状态中` })
    if (errors.length > 0) {
      return { ok: false, known, unknown: !known, requestedDomainKey, domainKey: definition.domainKey, from, to, delegated: false, described: false, errors }
    }

    const fromIsCore = CORE_LIFECYCLE_STATUSES.includes(from)
    const toIsCore = CORE_LIFECYCLE_STATUSES.includes(to)
    if (fromIsCore || toIsCore) {
      return { ok: true, known, unknown: !known, requestedDomainKey, domainKey: definition.domainKey, from, to, delegated: true, described: false, errors: [] }
    }

    const declared = definition.transitions[from]
    if (!declared) {
      // 未声明的附加状态迁移不凭空禁止（不制造第二套状态机），但明确告诉调用方「未描述」。
      return { ok: true, known, unknown: !known, requestedDomainKey, domainKey: definition.domainKey, from, to, delegated: false, described: false, errors: [] }
    }
    if (!declared.includes(to)) {
      pushError(errors, { code: 'invalid-transition', from, to, message: `领域 ${definition.domainKey} 不允许 ${from} → ${to}` })
      return { ok: false, known, unknown: !known, requestedDomainKey, domainKey: definition.domainKey, from, to, delegated: false, described: true, errors }
    }
    return { ok: true, known, unknown: !known, requestedDomainKey, domainKey: definition.domainKey, from, to, delegated: false, described: true, errors: [] }
  }

  /** recordType 是否被该领域限制允许（空 `supportedRecordTypes` 表示不限制）。 */
  function supportsRecordType(domainKey, recordType) {
    const requestedDomainKey = normalizeRequestedKey(domainKey)
    const { known, definition } = resolveDomain(requestedDomainKey)
    if (!definition) {
      return { ok: false, known: false, unknown: true, requestedDomainKey, supported: false, restricted: false, errors: [{ code: 'registry-unavailable', message: '注册表没有 fallback 定义' }] }
    }
    const normalized = typeof recordType === 'string' ? recordType.trim() : ''
    const restricted = definition.supportedRecordTypes.length > 0
    const supported = restricted ? definition.supportedRecordTypes.includes(normalized) : true
    const errors = []
    if (!supported) {
      pushError(errors, {
        code: 'unsupported-record-type',
        recordType: normalized,
        message: `领域 ${definition.domainKey} 不支持 recordType ${normalized || '(empty)'}`,
      })
    }
    return { ok: errors.length === 0, known, unknown: !known, requestedDomainKey, domainKey: definition.domainKey, recordType: normalized, supported, restricted, errors }
  }

  return Object.freeze({
    register,
    registerMedical,
    get,
    list,
    has,
    validateExtension,
    getLifecycle,
    validateStatus,
    canTransition,
    supportsRecordType,
    fallbackDomainKey: REGISTRY_FALLBACK_DOMAIN_KEY,
  })
}
