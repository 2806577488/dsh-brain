/**
 * Phase 4.3 回归：Domain Registry（领域注册表 / 扩展数据校验 / 领域附加生命周期）。
 *
 * 覆盖：内置 5 域、自定义域注册与重复/升级、未知域受控降级、schemaVersion 校验、
 * 非法 extension_data 聚合错误、medical 可选注册、附加生命周期隔离、
 * list/get 不泄露内部对象、注册期校验与 fallback 保护、校验函数受控降级、
 * 字段约束边界、确定性与无副作用。
 *
 *   node test/phase4-3.test.mjs
 */
import assert from 'node:assert/strict'

import { CONTINUITY_STATUSES } from '../src/continuity.js'
import {
  BUILTIN_DOMAIN_KEYS,
  CORE_LIFECYCLE_STATUSES,
  MEDICAL_DOMAIN_DEFINITION,
  REGISTRY_FALLBACK_DOMAIN_KEY,
  createDomainRegistry,
} from '../src/domain-registry.js'

let passed = 0
function check(name, fn) {
  fn()
  passed += 1
  console.log(`ok ${passed} - ${name}`)
}

const logs = []
const registry = createDomainRegistry({ log: (event, data) => logs.push({ event, data }) })

// 1. 内置域 ---------------------------------------------------------------
check('内置域：5 个通用域默认注册，核心状态与 continuity 白名单一致', () => {
  assert.deepEqual(CORE_LIFECYCLE_STATUSES, CONTINUITY_STATUSES)
  assert.deepEqual([...BUILTIN_DOMAIN_KEYS], [
    'software_project',
    'general_task',
    'technical_issue',
    'personal_goal',
    'general_event',
  ])
  assert.equal(REGISTRY_FALLBACK_DOMAIN_KEY, 'general_event')
  assert.equal(registry.fallbackDomainKey, 'general_event')

  const views = registry.list()
  assert.equal(views.length, 5)
  assert.deepEqual(views.map((view) => view.domainKey), [...BUILTIN_DOMAIN_KEYS])
  for (const view of views) {
    assert.equal(view.builtin, true)
    assert.equal(view.schemaVersion, 1)
    assert.equal(typeof view.displayMetadata.label, 'string')
    assert.equal(view.lifecycle.core.length, 5)
    assert.deepEqual(view.lifecycle.core, [...CORE_LIFECYCLE_STATUSES])
  }

  assert.equal(registry.has('software_project'), true)
  assert.equal(registry.has('medical'), false, 'medical 默认不注册')
  const issue = registry.get('technical_issue')
  assert.equal(issue.known, true)
  assert.equal(issue.unknown, false)
  assert.equal(issue.fallbackDomainKey, null)
  assert.equal(issue.supportedRecordTypes.includes('incident'), true)
  assert.equal(registry.list().some((view) => view.domainKey === 'medical'), false)
})

// 2. 自定义注册 -----------------------------------------------------------
const TRAVEL_DEFINITION = {
  domainKey: 'travel_plan',
  version: 1,
  schemaVersion: 1,
  supportedRecordTypes: ['trip', 'itinerary'],
  extensionSchema: {
    destination: { type: 'string', required: true },
    budget: { type: 'number', min: 0 },
    companions: { type: 'string[]' },
  },
  validationRules: [
    function alwaysTrue() {
      return true
    },
    { field: 'destination', rule: 'maxLength', value: 100 },
  ],
  optionalLifecycle: {
    states: ['booked', 'travelling', 'visited'],
    transitions: { booked: ['travelling'], travelling: ['visited'] },
  },
  displayMetadata: { label: '旅行计划', description: '行程/预算/同行人' },
}

check('自定义域：注册后可见、重复注册拒绝、replace 显式升级版本', () => {
  const created = registry.register(TRAVEL_DEFINITION)
  assert.equal(created.ok, true)
  assert.equal(created.domainKey, 'travel_plan')
  assert.equal(created.definition.version, 1)
  assert.equal(created.definition.schemaVersion, 1)
  assert.equal(registry.list().length, 6)

  const travel = registry.get('travel_plan')
  assert.equal(travel.known, true)
  assert.equal(travel.builtin, false)
  assert.equal(travel.extensionSchema.length, 3)
  assert.equal(travel.validationRules.fieldRules.length, 1)
  assert.equal(travel.validationRules.customRuleCount, 1)
  assert.deepEqual(travel.lifecycle.optional, ['booked', 'travelling', 'visited'])

  // 重复注册返回拒绝，原定义不变（无半成品、不静默覆盖）。
  const duplicate = registry.register(TRAVEL_DEFINITION)
  assert.equal(duplicate.ok, false)
  assert.equal(duplicate.errors[0].code, 'already-registered')
  assert.equal(registry.list().length, 6)
  assert.equal(registry.get('travel_plan').version, 1)

  // 显式 replace 才允许升级。
  const upgraded = registry.register(
    { ...TRAVEL_DEFINITION, version: 2, schemaVersion: 2, supportedRecordTypes: ['trip'] },
    { replace: true },
  )
  assert.equal(upgraded.ok, true)
  assert.equal(registry.get('travel_plan').version, 2)
  assert.equal(registry.get('travel_plan').schemaVersion, 2)
  assert.equal(registry.get('travel_plan').supportedRecordTypes.length, 1)
  assert.equal(registry.validateExtension('travel_plan', 1, { destination: '东京' }).errors[0].code, 'schema-version-mismatch')
})

// 3. 未知域降级 -----------------------------------------------------------
check('未知域：get/validateExtension 降级 general_event 并标记 unknown', () => {
  const marks = logs.length
  const view = registry.get('healthcare_xyz')
  assert.equal(view.known, false)
  assert.equal(view.unknown, true)
  assert.equal(view.domainKey, 'general_event')
  assert.equal(view.requestedDomainKey, 'healthcare_xyz')
  assert.equal(view.fallbackDomainKey, 'general_event')
  const unknownLog = logs.slice(marks).find((entry) => entry.event === 'domain-registry-unknown')
  assert.notEqual(unknownLog, undefined)
  assert.equal(unknownLog.data.requestedDomainKey, 'healthcare_xyz')

  // 降级域宽松：未声明字段不阻塞（医疗/未知领域的历史数据可读）。
  const result = registry.validateExtension('healthcare_xyz', 1, { when: '明天', 任意字段: '保留' })
  assert.equal(result.ok, true)
  assert.equal(result.known, false)
  assert.equal(result.unknown, true)
  assert.equal(result.domainKey, 'general_event')
  assert.equal(result.warnings[0].code, 'unknown-domain')
  assert.equal(registry.has('healthcare_xyz'), false)

  // 空值 / 非字符串 domainKey 同样降级，不抛异常。
  for (const badKey of ['', null, 42, undefined]) {
    const fallback = registry.validateExtension(badKey, 1, {})
    assert.equal(fallback.unknown, true)
    assert.equal(fallback.domainKey, 'general_event')
  }
  // 未知域的附加状态来自 fallback，不是任意域的。
  const lifecycle = registry.getLifecycle('healthcare_xyz')
  assert.equal(lifecycle.unknown, true)
  assert.deepEqual(lifecycle.optional, ['planned', 'occurred', 'cancelled'])
})

// 4. schemaVersion --------------------------------------------------------
check('schemaVersion 校验：不匹配拒绝、缺省当前版本、非法版本拒绝', () => {
  const mismatch = registry.validateExtension('technical_issue', 2, { severity: 'low' })
  assert.equal(mismatch.ok, false)
  assert.equal(mismatch.errors.length, 1)
  assert.equal(mismatch.errors[0].code, 'schema-version-mismatch')
  assert.equal(mismatch.errors[0].expected, 1)
  assert.equal(mismatch.errors[0].received, 2)
  assert.equal(mismatch.receivedSchemaVersion, 2)
  assert.equal(mismatch.schemaVersion, 1)

  const omitted = registry.validateExtension('technical_issue', undefined, { severity: 'low' })
  assert.equal(omitted.ok, true)
  assert.equal(omitted.receivedSchemaVersion, 1)
  assert.equal(registry.validateExtension('technical_issue', '1', { severity: 'low' }).ok, true)

  for (const badVersion of ['v1', 0, -1, 1.5, {}]) {
    const result = registry.validateExtension('technical_issue', badVersion, { severity: 'low' })
    assert.equal(result.ok, false)
    assert.equal(result.errors[0].code, 'invalid-schema-version')
  }

  // 版本不匹配时不再继续校验数据，只报版本错误。
  const bothWrong = registry.validateExtension('technical_issue', 2, { severity: 123 })
  assert.equal(bothWrong.errors.length, 1)
  assert.equal(bothWrong.errors[0].code, 'schema-version-mismatch')
})

// 5. 非法 extension data --------------------------------------------------
check('非法 extension data：类型/枚举/未知字段/长度/自定义规则聚合为 errors', () => {
  const invalid = registry.validateExtension('software_project', 1, {
    repo_path: 42,
    tech_stack: 'not-array',
    risk_level: 'extreme',
    unknown_field: true,
  })
  assert.equal(invalid.ok, false)
  const codes = invalid.errors.map((error) => error.code)
  assert.equal(codes.includes('type-mismatch'), true)
  assert.equal(codes.includes('enum-mismatch'), true)
  assert.equal(codes.includes('unknown-field'), true)
  assert.deepEqual(
    invalid.errors.filter((error) => error.code === 'type-mismatch').map((error) => error.field).sort(),
    ['repo_path', 'tech_stack'],
  )
  assert.equal(invalid.errors.some((error) => error.code === 'unknown-field' && error.field === 'unknown_field'), true)

  // 可选字段缺省不报错。
  assert.equal(registry.validateExtension('software_project', 1, { tech_stack: ['node'] }).ok, true)
  // 字段规则 maxLength。
  const tooLong = registry.validateExtension('software_project', 1, { repo_path: 'x'.repeat(501) })
  assert.equal(tooLong.ok, false)
  assert.equal(tooLong.errors[0].code, 'max-length')
  // 自定义函数规则：high 风险必须写缓解措施。
  const highRisk = registry.validateExtension('software_project', 1, { risk_level: 'high' })
  assert.equal(highRisk.ok, false)
  assert.equal(highRisk.errors[0].code, 'rule-failed')
  assert.equal(registry.validateExtension('software_project', 1, { risk_level: 'high', mitigation: '灰度发布' }).ok, true)

  // data 不是普通对象。
  for (const badData of [null, [], 'text', 42]) {
    const result = registry.validateExtension('software_project', 1, badData)
    assert.equal(result.ok, false)
    assert.equal(result.errors[0].code, 'invalid-data')
    assert.equal(
      result.errors[0].received,
      badData === null ? 'null' : Array.isArray(badData) ? 'array' : typeof badData,
    )
  }
})

// 6. medical 可选域 -------------------------------------------------------
check('medical 可选域：默认未注册、显式注册后可用、幂等且不污染其它域', () => {
  assert.equal(registry.has('medical'), false)
  const before = registry.get('medical')
  assert.equal(before.known, false)
  assert.equal(before.domainKey, 'general_event')
  assert.equal(registry.validateExtension('medical', 1, { patient_ref: 'p-1' }).unknown, true)

  const registered = registry.registerMedical()
  assert.equal(registered.ok, true)
  assert.equal(registered.alreadyRegistered, false)
  const view = registry.get('medical')
  assert.equal(view.known, true)
  assert.equal(view.domainKey, 'medical')
  assert.equal(view.sensitive, true)
  assert.equal(view.displayMetadata.requiresOptIn, true)
  assert.deepEqual(view.supportedRecordTypes, ['case', 'encounter', 'diagnosis', 'medication'])
  assert.equal(view.lifecycle.optional.includes('in_treatment'), true)

  const again = registry.registerMedical()
  assert.equal(again.ok, true)
  assert.equal(again.alreadyRegistered, true)
  assert.equal(registry.list().length, 7)

  assert.equal(
    registry.validateExtension('medical', 1, { patient_ref: 'p-1', encounter_type: 'inpatient' }).ok,
    true,
  )
  const missingPatient = registry.validateExtension('medical', 1, { encounter_type: 'inpatient' })
  assert.equal(missingPatient.ok, false)
  assert.equal(missingPatient.errors[0].code, 'required')
  const badEncounter = registry.validateExtension('medical', 1, { patient_ref: 'p-1', encounter_type: 'telepathy' })
  assert.equal(badEncounter.errors[0].code, 'enum-mismatch')
  assert.equal(
    registry.validateExtension('medical', 2, { patient_ref: 'p-1' }).errors[0].code,
    'schema-version-mismatch',
  )

  // 其它域完全不受影响。
  assert.equal(registry.get('software_project').known, true)
  assert.equal(registry.validateExtension('software_project', 1, { risk_level: 'low' }).ok, true)

  // 独立注册表用 includeMedical 直接启用；与上面的注册表互不影响。
  const medicalRegistry = createDomainRegistry({ includeMedical: true })
  assert.equal(medicalRegistry.has('medical'), true)
  assert.equal(medicalRegistry.list().length, 6)
  assert.equal(medicalRegistry.get('medical').sensitive, true)
  assert.equal(registry.list().length, 7)
  assert.equal(MEDICAL_DOMAIN_DEFINITION.domainKey, 'medical')
  assert.equal(MEDICAL_DOMAIN_DEFINITION.displayMetadata.sensitive, true)
  assert.equal(createDomainRegistry().has('medical'), false)
})

// 7. 生命周期隔离 ---------------------------------------------------------
check('领域生命周期：附加状态只属于声明域，核心状态全域可用，未知状态拒绝', () => {
  const softwareLifecycle = registry.getLifecycle('software_project')
  assert.equal(softwareLifecycle.known, true)
  assert.deepEqual(softwareLifecycle.optional, ['blocked', 'in_review', 'released'])
  assert.deepEqual(softwareLifecycle.core, [...CORE_LIFECYCLE_STATUSES])
  assert.equal(softwareLifecycle.statuses.length, CORE_LIFECYCLE_STATUSES.length + 3)

  assert.equal(registry.validateStatus('software_project', 'blocked').ok, true)
  assert.equal(registry.validateStatus('software_project', 'blocked').isOptional, true)
  // 同一个附加状态在别的领域无效（领域隔离）。
  const wrongDomain = registry.validateStatus('general_task', 'blocked')
  assert.equal(wrongDomain.ok, false)
  assert.equal(wrongDomain.errors[0].code, 'unknown-status')
  assert.equal(registry.validateStatus('general_task', 'waiting').ok, true)
  assert.equal(registry.validateStatus('software_project', 'waiting').ok, false)

  for (const coreStatus of CORE_LIFECYCLE_STATUSES) {
    const result = registry.validateStatus('personal_goal', coreStatus)
    assert.equal(result.ok, true)
    assert.equal(result.isCore, true)
  }
  assert.equal(registry.validateStatus('technical_issue', 'nonsense').ok, false)
  assert.equal(registry.validateStatus('technical_issue', '').ok, false)

  // 未知域的状态来自 fallback，而不是任意领域。
  const unknownLifecycle = registry.validateStatus('ghost_domain', 'planned')
  assert.equal(unknownLifecycle.unknown, true)
  assert.equal(unknownLifecycle.ok, true)
  assert.equal(registry.validateStatus('ghost_domain', 'blocked').ok, false)

  // 核心状态迁移委托 continuity.js，本模块不复制第二套状态机。
  const delegated = registry.canTransition('software_project', 'active', 'completed')
  assert.equal(delegated.ok, true)
  assert.equal(delegated.delegated, true)
  assert.equal(delegated.described, false)
  assert.equal(registry.canTransition('software_project', 'blocked', 'active').delegated, true)

  // 附加状态之间的迁移按 domain 声明判断。
  const releasedToBlocked = registry.canTransition('software_project', 'released', 'blocked')
  assert.equal(releasedToBlocked.ok, false)
  assert.equal(releasedToBlocked.errors[0].code, 'invalid-transition')
  assert.equal(registry.canTransition('software_project', 'blocked', 'released').ok, true)
  assert.equal(registry.canTransition('software_project', 'ghost', 'blocked').ok, false)
  assert.equal(registry.canTransition('software_project', 'blocked', 'ghost').ok, false)

  assert.equal(registry.getLifecycle('general_task').optional.includes('blocked'), false)
  assert.equal(registry.supportsRecordType('software_project', 'milestone').ok, true)
  assert.equal(registry.supportsRecordType('software_project', 'recipe').ok, false)
  assert.equal(registry.supportsRecordType('general_event', 'anything').ok, true)
})

// 8. 不泄露内部对象 -------------------------------------------------------
check('list/get 不泄露内部对象：返回值冻结、改动不回写、无内部 Map/闭包暴露', () => {
  const first = registry.list()
  const snapshot = JSON.stringify(first)
  assert.equal(Object.isFrozen(first), true)
  assert.throws(() => {
    first.push({})
  }, TypeError)
  assert.equal(Object.isFrozen(first[0]), true)
  assert.throws(() => {
    first[0].supportedRecordTypes.push('hacked')
  }, TypeError)
  assert.throws(() => {
    first[0].displayMetadata.label = 'hacked'
  }, TypeError)
  assert.equal(JSON.stringify(registry.list()), snapshot, '修改 list 返回值不得影响后续读取')

  const softwareA = registry.get('software_project')
  const softwareB = registry.get('software_project')
  assert.notEqual(softwareA, softwareB, 'get 每次返回新对象')
  assert.deepEqual(softwareA, softwareB)
  assert.equal(Object.isFrozen(softwareA), true)
  assert.throws(() => {
    softwareA.extensionSchema[0].required = true
  }, TypeError)

  for (const view of registry.list()) {
    assert.equal('declaredFields' in view, false)
    assert.equal('schemaRules' in view, false)
    assert.equal('transitions' in view.validationRules, false)
    assert.equal(Array.isArray(view.validationRules.customRuleLabels), true)
  }
  assert.equal('definitions' in registry, false)
  assert.equal('domains' in registry, false)
  assert.equal(Object.isFrozen(registry), true)
  assert.equal(JSON.stringify(registry.list()).includes('function'), false)

  // 视图里的 pattern 是字符串而不是内部 RegExp。
  const targetDate = registry.get('personal_goal').extensionSchema.find((descriptor) => descriptor.name === 'target_date')
  assert.equal(typeof targetDate.pattern, 'string')
})

// 9. 注册期校验 -----------------------------------------------------------
check('注册期校验：非法定义整体拒绝且不污染注册表，fallback 受保护', () => {
  const sizeBefore = registry.list().length
  const cases = [
    [null, 'invalid-definition'],
    [{ domainKey: 'Bad-Key' }, 'invalid-domain-key'],
    [{ domainKey: 'ok_key', supportedRecordTypes: 'nope' }, 'invalid-record-types'],
    [{ domainKey: 'ok_key2', extensionSchema: { a: { type: 'currency' } } }, 'unknown-field-type'],
    [{ domainKey: 'ok_key3', validationRules: [{ field: 'a', rule: 'magic' }] }, 'unknown-rule'],
    [{ domainKey: 'ok_key4', validationRules: [{ field: 'a', rule: 'pattern', value: '[' }] }, 'invalid-pattern'],
    [{ domainKey: 'ok_key5', optionalLifecycle: ['active'] }, 'core-state-conflict'],
    [{ domainKey: 'ok_key6', optionalLifecycle: { transitions: { ghost: ['active'] } } }, 'unknown-transition-state'],
    [{ domainKey: 'ok_key7', extensionSchema: { 'bad name': 'string' } }, 'invalid-field-name'],
    [{ domainKey: 'ok_key8', extensionSchema: { score: { type: 'number', min: 10, max: 1 } } }, 'invalid-range'],
    [{ domainKey: 'ok_key9', extensionSchema: { tags: { type: 'string[]', min: 1 } } }, 'range-requires-number'],
  ]
  for (const [definition, expectedCode] of cases) {
    const result = registry.register(definition)
    assert.equal(result.ok, false, `应拒绝：${expectedCode}`)
    assert.equal(
      result.errors.some((error) => error.code === expectedCode),
      true,
      `缺少错误码 ${expectedCode}：${JSON.stringify(result.errors.map((error) => error.code))}`,
    )
  }
  assert.equal(registry.list().length, sizeBefore, '被拒绝的定义不得进入注册表')
  assert.equal(registry.has('ok_key'), false)

  // fallback 域必须保持宽松，不能被覆盖成严格模式。
  const fallbackOverride = registry.register(
    { domainKey: 'general_event', allowUnknownFields: false },
    { replace: true },
  )
  assert.equal(fallbackOverride.ok, false)
  assert.equal(fallbackOverride.errors[0].code, 'fallback-requires-unknown-fields')
  assert.equal(registry.get('general_event').allowUnknownFields, true)
})

// 10. 校验函数受控降级 ----------------------------------------------------
check('校验函数受控降级：抛错/异步/异常返回不冒泡，其它域不受影响', () => {
  const created = registry.register({
    domainKey: 'unstable_domain',
    extensionSchema: { note: { type: 'string' } },
    validationRules: [
      function throwsUp() {
        throw new Error('boom')
      },
      function returnsPromise() {
        return Promise.resolve(true)
      },
      function returnsString() {
        return '自定义规则失败原因'
      },
      function returnsFalse() {
        return false
      },
      function returnsObject() {
        return { ok: false, errors: [{ code: 'custom-code', field: 'note', message: '对象错误' }] }
      },
    ],
  })
  assert.equal(created.ok, true, '注册期不执行校验函数')

  let result
  assert.doesNotThrow(() => {
    result = registry.validateExtension('unstable_domain', 1, { note: 'x' })
  })
  assert.equal(result.ok, false)
  const codes = result.errors.map((error) => error.code)
  assert.equal(codes.includes('rule-threw'), true)
  assert.equal(codes.includes('rule-async-unsupported'), true)
  assert.equal(codes.includes('rule-failed'), true)
  assert.equal(codes.includes('custom-code'), true)
  assert.equal(
    result.errors.find((error) => error.code === 'custom-code').field,
    'note',
  )

  // 同一注册表其它域不受影响；类型错误本身仍是第一优先。
  assert.equal(registry.validateExtension('software_project', 1, { risk_level: 'low' }).ok, true)
  assert.equal(registry.validateExtension('unstable_domain', 1, { note: 42 }).errors[0].code, 'type-mismatch')
  assert.equal(registry.list().length >= 8, true)
})

// 11. 字段约束边界 --------------------------------------------------------
check('extensionSchema 边界：min/max、长度、pattern、数组元素、enum、required 语义', () => {
  const metrics = registry.register({
    domainKey: 'metrics_domain',
    extensionSchema: {
      score: { type: 'number', min: 0, max: 100 },
      code: { type: 'string', pattern: '^[A-Z]{3}$' },
      tags: { type: 'string[]', maxLength: 3 },
      note: { type: 'string', minLength: 2 },
      priority: { type: 'number', enum: [1, 2, 3] },
    },
  })
  assert.equal(metrics.ok, true)

  assert.equal(
    registry.validateExtension('metrics_domain', 1, {
      score: 50,
      code: 'ABC',
      tags: ['a'],
      note: 'ok',
      priority: 2,
    }).ok,
    true,
  )
  assert.equal(registry.validateExtension('metrics_domain', 1, { score: -1 }).errors[0].code, 'below-min')
  assert.equal(registry.validateExtension('metrics_domain', 1, { score: 101 }).errors[0].code, 'above-max')
  assert.equal(registry.validateExtension('metrics_domain', 1, { code: 'abcd' }).errors[0].code, 'pattern-mismatch')
  assert.equal(
    registry.validateExtension('metrics_domain', 1, { tags: ['a', 'b', 'c', 'd'] }).errors[0].code,
    'max-length',
  )
  assert.equal(registry.validateExtension('metrics_domain', 1, { note: 'x' }).errors[0].code, 'min-length')

  const badPriority = registry.validateExtension('metrics_domain', 1, { priority: 4 })
  assert.equal(badPriority.errors[0].code, 'enum-mismatch')
  assert.deepEqual(badPriority.errors[0].expected, [1, 2, 3])

  const badTags = registry.validateExtension('metrics_domain', 1, { tags: ['a', 2] })
  assert.equal(badTags.errors[0].code, 'type-mismatch')
  assert.equal(badTags.errors[0].field, 'tags')

  // 未声明字段默认拒绝（不会把领域字段塞进未校验 JSON）。
  assert.equal(registry.validateExtension('metrics_domain', 1, { extra: 1 }).errors[0].code, 'unknown-field')

  // required 语义：undefined / null / 纯空白都算缺失。
  assert.equal(
    registry.register({ domainKey: 'strict_domain', extensionSchema: { title: { type: 'string', required: true } } }).ok,
    true,
  )
  assert.equal(registry.validateExtension('strict_domain', 1, {}).errors[0].code, 'required')
  assert.equal(registry.validateExtension('strict_domain', 1, { title: '   ' }).errors[0].code, 'required')
  assert.equal(registry.validateExtension('strict_domain', 1, { title: 'ok' }).ok, true)
})

// 12. 确定性与无副作用 ----------------------------------------------------
check('确定性与无副作用：同输入同输出、不改输入、注册表不随校验变化', () => {
  const input = { repo_path: 'repo/a', tech_stack: ['node'], risk_level: 'low' }
  const before = JSON.parse(JSON.stringify(input))
  const first = registry.validateExtension('software_project', 1, input)
  const second = registry.validateExtension('software_project', 1, input)
  assert.equal(first.ok, true)
  assert.deepEqual(first, second)
  assert.deepEqual(input, before, '校验不得修改调用方数据')

  const sizeSnapshot = JSON.stringify(registry.list())
  const invalid = registry.validateExtension('software_project', 1, { risk_level: 'high', unknown: 1 })
  assert.equal(invalid.ok, false)
  assert.equal(JSON.stringify(registry.list()), sizeSnapshot, '失败校验不得改变注册表')

  const signature = (result) => result.errors.map((error) => `${error.code}:${error.field ?? ''}`)
  assert.deepEqual(
    signature(registry.validateExtension('software_project', 1, { repo_path: 1, tech_stack: 2 })),
    signature(registry.validateExtension('software_project', 1, { repo_path: 1, tech_stack: 2 })),
    '错误顺序必须确定',
  )

  assert.equal(Object.isFrozen(registry), true)
  assert.throws(() => {
    registry.custom = 1
  }, TypeError)

  // 注册成功事件的形状稳定（只带元数据，不复制定义正文）。
  const registeredEvents = logs.filter((entry) => entry.event === 'domain-registry-registered')
  assert.equal(registeredEvents.length >= 9, true)
  for (const entry of registeredEvents) {
    assert.equal(typeof entry.data.domainKey, 'string')
    assert.equal(typeof entry.data.schemaVersion, 'number')
    assert.equal(typeof entry.data.version, 'number')
  }
})

console.log(`\nphase4-3: ${passed} passed`)
