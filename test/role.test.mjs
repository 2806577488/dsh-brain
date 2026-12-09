/**
 * v2.3.1 域角色层自测：配置归一化 + 注入文本（红线永不丢）+ 信号否定判定 + 好感度渐近。
 *
 * 跑法：node test/role.test.mjs
 */
import assert from 'node:assert/strict'

import { DEFAULT_CONTEXT_CONFIG, normalizeContextConfig } from '../src/config.js'
import { applyMoodRules } from '../src/mood.js'
import { analyzeUserText } from '../src/signals.js'
import {
  buildRoleText,
  normalizeRoleConfig,
  roleHasContent,
  roleSummary,
  ROLE_SECTION_NAME,
} from '../src/role.js'

let passed = 0
function check(name, fn) {
  fn()
  passed += 1
  console.log(`ok ${passed} - ${name}`)
}

// ---- 1. 配置归一化 ---------------------------------------------------------
check('空配置 → 空角色，不注入', () => {
  const role = normalizeRoleConfig(undefined)
  assert.equal(roleHasContent(role), false)
  assert.equal(buildRoleText(role), '')
})

check('垃圾输入被收敛，不抛异常', () => {
  const role = normalizeRoleConfig({
    domain: '  中医  ',
    title: 123,
    identity: 'a'.repeat(500),
    expertise: ['经方', '经方', '', null, '  时方 ', 42],
    redlines: 'not-an-array',
    habits: Array.from({ length: 20 }, (_, i) => `习惯${i}`),
  })
  assert.equal(role.domain, '中医')
  assert.equal(role.title, '')
  assert.ok(role.identity.length <= 400)
  assert.deepEqual([...role.expertise], ['经方', '时方'], '去重 + 去空 + 丢掉非字符串')
  assert.deepEqual([...role.redlines], [])
  assert.equal(role.habits.length, 6, '每个列表有条目上限')
})

// ---- 2. 注入文本 -----------------------------------------------------------
const TCM = normalizeRoleConfig({
  domain: '中医',
  title: '中医临床协作助手',
  identity: '你是用户的长期中医临床协作助手。',
  preferences: ['回答能直接抄进病历'],
  rules: ['先辨证再议方'],
  redlines: ['毒性药必须给用量上限', '十八反十九畏不要开'],
  referrals: ['剧烈胸痛、大出血'],
  uncertainty: ['缺四诊信息先问'],
})

check('注入文本包含该有的段', () => {
  const text = buildRoleText(TCM)
  assert.ok(text.startsWith('【角色 · 中医临床协作助手】'))
  assert.ok(text.includes('【用户画像 · 偏好】'))
  assert.ok(text.includes('【专业规范 · 必须遵守】'))
  assert.ok(text.includes('【红线 · 违反就不要给答案】'))
  // 标题必须是通用措辞：字段叫 referrals，但不能印成「红旗症状」这种行业词
  assert.ok(text.includes('【必须转人工 / 线下确认】'))
  assert.ok(!text.includes('红旗症状'), '不能出现医疗专用词')
  assert.ok(text.includes('【不确定时】'))
  assert.ok(text.includes('所有会话共享同一份记忆'), '多线程/多对象场景的共享记忆说明')
})

check('预算再紧也不丢红线与规范', () => {
  const text = buildRoleText(TCM, { maxChars: 200 })
  assert.ok(text.includes('十八反十九畏不要开'), '红线必须保留')
  assert.ok(text.includes('先辨证再议方'), '专业规范必须保留')
})

// v2.3.1：命令式收缩顺序 = preferences → habits → expertise → identity →
// rules → referrals → uncertainty，且红线永不丢。旧实现的字符级 slice 会把
// 排在 rules 后面的 redlines 整段切掉（承诺"红线永远不丢"实际不成立）。
check('rules 超预算时红线仍在（红线永不丢）', () => {
  const rules = Array.from({ length: 12 }, (_, index) => `规范${index}：${'甲'.repeat(150)}`)
  const redlines = [
    '红线一：毒性药必须给用量上限与炮制说明',
    '红线二：十八反十九畏涉及到的配伍不要开',
    '红线三：妊娠哺乳婴幼儿逐条核对禁忌',
  ]
  const role = normalizeRoleConfig({
    domain: '中医',
    title: '中医临床协作助手',
    identity: '你是用户的长期中医临床协作助手。',
    rules,
    redlines,
  })
  const text = buildRoleText(role, { maxChars: 900 })
  for (const redline of redlines) assert.ok(text.includes(redline), `红线必须完整保留：${redline}`)
  assert.ok(text.includes('【红线 · 违反就不要给答案】'), '红线段标题必须保留')
  assert.ok(text.length <= 900, '仍可收缩时应收缩到预算内')
  assert.ok(!text.includes('规范11'), '预算不够时 rules 从末尾整条丢，而不是切半句')
  const ruleLines = text.split('\n').filter((line) => line.startsWith('- 规范'))
  assert.ok(ruleLines.length > 0, '预算内应仍保留至少一条规范')
  for (const line of ruleLines) assert.ok(line.length >= 150, '规范必须整条保留，不能切半句')
})

check('仅标题+身份+红线仍超预算时：保留红线并允许超出', () => {
  const redlines = Array.from({ length: 8 }, (_, index) => `红线${index}：${'乙'.repeat(150)}`)
  const role = normalizeRoleConfig({
    title: '中医临床协作助手',
    identity: '丙'.repeat(400),
    redlines,
  })
  const text = buildRoleText(role, { maxChars: 200 })
  for (const redline of redlines) assert.ok(text.includes(redline), `超预算也必须保留红线：${redline}`)
  assert.ok(text.length > 200, '不可丢内容超预算时允许超出，不做字符级切割')
  assert.ok(!text.includes('丙'.repeat(121)), 'identity 已按上限截到 120 字')
})

check('可以从实体上关掉共享记忆说明', () => {
  const text = buildRoleText(normalizeRoleConfig({ title: 'X', sharedMemoryNote: false }))
  assert.ok(!text.includes('所有会话共享同一份记忆'))
})

check('身份说明自己讲了共享记忆就不重复补一句', () => {
  const text = buildRoleText(
    normalizeRoleConfig({ title: 'X', identity: '所有会话共享同一套患者档案，算同一次合作。' }),
  )
  assert.equal(text.split('所有会话共享').length - 1, 1, '同义句只出现一次')
})

check('缺 uncertainty 时给默认兜底策略', () => {
  const text = buildRoleText(normalizeRoleConfig({ title: 'X' }))
  assert.ok(text.includes('【不确定时】'))
  assert.ok(text.includes('先问'))
})

// ---- 3. 接进 dsh-context 配置 ----------------------------------------------
check('dsh-context 接受 role 三项且不报未知配置', () => {
  const { config, warnings } = normalizeContextConfig({
    roleEnabled: true,
    roleSectionOrder: 90,
    role: { domain: '中医', title: '中医助手', redlines: ['不要开毒药'] },
  })
  assert.deepEqual(warnings, [])
  assert.equal(config.roleEnabled, true)
  assert.equal(config.roleSectionOrder, 90)
  assert.equal(config.role.title, '中医助手')
  assert.ok(buildRoleText(config.role).includes('不要开毒药'))
})

check('默认关闭域角色（不写配置不会突然多一段注入）', () => {
  assert.equal(DEFAULT_CONTEXT_CONFIG.roleEnabled, false)
  assert.equal(buildRoleText(DEFAULT_CONTEXT_CONFIG.role), '')
})

check('/brain profile 用到的摘要能给出条目数', () => {
  const summary = roleSummary(TCM, { enabled: true, order: 90 })
  assert.ok(summary.includes('中医临床协作助手'))
  assert.ok(summary.includes('红线 2'))
})

check('注入段名字固定（卸载/排查靠它）', () => {
  assert.equal(ROLE_SECTION_NAME, 'dsh-brain:role')
})

// ---- 4. 信号：否定词不能反判（v2.3.1，P1）--------------------------------
check('信号：否定词不反判', () => {
  assert.equal(analyzeUserText('我不累').tired, false, '「不累」不是累')
  assert.equal(analyzeUserText('不困').tired, false, '「不困」不是困')
  assert.equal(analyzeUserText('今天不加班了').tired, false, '「不加班」不是加班')
  assert.equal(analyzeUserText('今天不太累').tired, false, '「不太累」不是累')
  assert.equal(analyzeUserText('不开心').joy, false, '「不开心」不是开心')
  assert.equal(analyzeUserText('没成功').joy, false, '「没成功」不是成功')
  assert.equal(analyzeUserText('并不爽').joy, false, '「并不爽」不是爽')
  assert.equal(analyzeUserText('太累了').tired, true, '「太累了」仍然是累')
  assert.equal(analyzeUserText('特别累').tired, true, '「特别累」不是否定')
  assert.equal(analyzeUserText('开心').joy, true)
})

check('信号：question 不再把「吧」当疑问', () => {
  assert.equal(analyzeUserText('好吧').question, false)
  assert.equal(analyzeUserText('好的吧').question, false)
  assert.equal(analyzeUserText('是吗').question, true)
  assert.equal(analyzeUserText('这样合适吗？').question, true)
})

// ---- 5. 情绪：好感度渐近增量（v2.3.1，P4）--------------------------------
// 旧实现每轮固定 +0.06，10 轮「谢谢」必然 clamp 到 1.0 且下不来；
// 改成 `+= 0.06 * (1 - affection)` 后只能逼近 1.0，且负面信号能把它拉下来。
check('情绪：好感度渐近不饱和、负面会回落', () => {
  const now = Date.now()
  const state = {
    user: { valence: 0.55, energy: 0.6, updatedAt: new Date(now).toISOString() },
    self: { valence: 0.62, energy: 0.6, affection: 0.45, status: '平静', updatedAt: new Date(now).toISOString() },
  }
  for (let index = 0; index < 10; index += 1) applyMoodRules(state, { userText: '谢谢你' }, { now })
  const afterThanks = state.self.affection
  assert.ok(afterThanks > 0.45 && afterThanks < 1, `10 轮感谢应渐近但不到 1.0，实际 ${afterThanks}`)
  for (let index = 0; index < 5; index += 1) applyMoodRules(state, { userText: '今天好难过' }, { now })
  assert.ok(state.self.affection < afterThanks, '负面信号应让好感度回落')
  assert.ok(state.self.affection >= 0, '好感度不低于 0')
})

// 英文词边界逻辑已实现（signals.js 的 `hit`），但词表目前全是中文（注释写的是
// "英文关键词预留"），因此这里不做英文断言——加英文关键词属于功能扩张，不在本轮范围。

console.log(`\n全部通过：${passed} 项`)
