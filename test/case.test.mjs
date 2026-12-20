/**
 * v2.3.3 回归：**匿名病例** —— 用户不知道患者姓名时，按「症状 + 患者语境」建本会话对象。
 *
 *   node test/case.test.mjs
 *
 * 要证明的事：
 *   1. 有症状+患者语境 → 建匿名病例；纯「我头疼」/闲聊 → 不建；
 *   2. 同一会话多轮 → 还是同一个病例（名字=首个症状锚）；
 *   3. 显式换人（另一个/换个病人）→ 新建一个病例；
 *   4. 后来给出真名 → 病例的轮次/要点并入具名实体，病例消失；
 *   5. 注入渲染成「未命名患者（病例 · 头晕）」，不把症状当人名。
 *
 * v3.5.1（Phase 2 解耦）：匿名病例属于**可选医疗扩展**（`domains.medical`）。
 * 本套件是医疗扩展自测，创建 store 时显式开启；默认关域时核心不建病例。
 */
import assert from 'node:assert/strict'

import { DatabaseSync } from 'node:sqlite'

import { createEntityStore, extractCaseAnchor, kindLabelOf, renderEntitySection } from '../src/entities.js'

let passed = 0
function check(name, fn) {
  fn()
  passed += 1
  console.log(`ok ${passed} - ${name}`)
}

function createDb() {
  const db = new DatabaseSync(':memory:')
  db.exec(`CREATE TABLE entities(
     id TEXT PRIMARY KEY,
     kind TEXT NOT NULL DEFAULT 'person',
     name TEXT NOT NULL,
     aliases TEXT NOT NULL DEFAULT '',
     attrs TEXT NOT NULL DEFAULT '{}',
     source TEXT NOT NULL DEFAULT 'rule',
     session_id TEXT,
     character_id TEXT NOT NULL DEFAULT 'self',
     created_at TEXT NOT NULL,
     updated_at TEXT
   )`)
  db.exec(`CREATE TABLE entity_turns(
     entity_id TEXT NOT NULL,
     turn_id TEXT NOT NULL,
     at TEXT,
     session_id TEXT,
     PRIMARY KEY(entity_id, turn_id)
   )`)
  db.exec(`CREATE TABLE entity_facts(
     id TEXT PRIMARY KEY,
     entity_id TEXT NOT NULL,
     kind TEXT NOT NULL DEFAULT 'note',
     text TEXT NOT NULL,
     at TEXT,
     turn_id TEXT,
     session_id TEXT,
     created_at TEXT NOT NULL
   )`)
  // v2.6.0（Phase 2.1）：createEntityStore 会预编译这两张表的语句。
  db.exec(`CREATE TABLE entity_aliases(
     id TEXT PRIMARY KEY,
     character_id TEXT NOT NULL,
     entity_id TEXT NOT NULL,
     alias_text TEXT NOT NULL,
     alias_norm TEXT NOT NULL,
     alias_type TEXT NOT NULL DEFAULT 'reference',
     source TEXT NOT NULL DEFAULT 'rule',
     confidence REAL NOT NULL DEFAULT 0.6,
     created_at TEXT NOT NULL,
     UNIQUE(character_id, entity_id, alias_norm)
   )`)
  db.exec(`CREATE TABLE character_entity_knowledge(
     character_id TEXT NOT NULL,
     entity_id TEXT NOT NULL,
     knowledge_status TEXT NOT NULL DEFAULT 'candidate',
     first_observed_at TEXT,
     last_observed_at TEXT,
     confidence REAL NOT NULL DEFAULT 0.5,
     private_summary TEXT NOT NULL DEFAULT '',
     updated_at TEXT NOT NULL,
     PRIMARY KEY(character_id, entity_id)
   )`)
  db.exec(`CREATE TABLE memory_turns(
     id TEXT PRIMARY KEY,
     session_id TEXT,
     seq INTEGER,
     at TEXT NOT NULL,
     user_text TEXT NOT NULL,
     assistant_text TEXT NOT NULL,
     character_id TEXT NOT NULL DEFAULT 'self'
   )`)
  db.exec(`CREATE TABLE wm_state(
     session_id TEXT NOT NULL,
     kind TEXT NOT NULL DEFAULT 'entity',
     character_id TEXT NOT NULL DEFAULT 'self',
     data TEXT NOT NULL DEFAULT '{}',
     updated_at TEXT NOT NULL,
     PRIMARY KEY(session_id, kind, character_id)
   )`)
  return db
}

const now = () => new Date().toISOString()
let seq = 0
function addTurn(db, { sessionId, user, assistant = '好' }) {
  seq += 1
  const id = `t${seq}`
  const at = now()
  db.prepare(
    'INSERT INTO memory_turns(id, session_id, seq, at, user_text, assistant_text) VALUES(?, ?, ?, ?, ?, ?)',
  ).run(id, sessionId, seq, at, user, assistant)
  return { id, at, user, assistant, sessionId }
}

// ---------------------------------------------------------------------------
// 1. 锚点规则（纯函数）
// ---------------------------------------------------------------------------
check('病例锚：症状 + 患者语境才算数', () => {
  assert.deepEqual(extractCaseAnchor('这个病人头晕三天'), { anchor: '头晕', switched: false })
  assert.deepEqual(extractCaseAnchor('他咳嗽一周了'), { anchor: '咳嗽', switched: false })
  assert.equal(extractCaseAnchor('我头疼得厉害'), null, '「我」是用户自己，不该建病例')
  assert.equal(extractCaseAnchor('今天天气不错'), null)
  assert.equal(extractCaseAnchor('帮我看下这段代码'), null)
})

check('病例锚：显式换人会被标记', () => {
  const switched = extractCaseAnchor('来看另一个病人，胃胀两天')
  assert.equal(switched?.switched, true)
  assert.equal(switched?.anchor, '胃胀')
})

check('kindLabelOf：病例 → 病例', () => {
  assert.equal(kindLabelOf('case'), '病例')
})

// ---------------------------------------------------------------------------
// 2. 同一会话多轮 → 同一个匿名病例
// ---------------------------------------------------------------------------
{
  const db = createDb()
  const store = createEntityStore({ db, log: () => {}, domains: { medical: true } })
  const first = addTurn(db, { sessionId: 's1', user: '这个病人头晕三天' })
  const second = addTurn(db, { sessionId: 's1', user: '还是头晕，伴口干' })
  store.ingestTurns([first])
  store.ingestTurns([second])

  check('无名患者：按症状建出本会话病例', () => {
    const entity = store.sessionCase('s1')
    assert.ok(entity, '没有建出病例')
    assert.equal(entity.kind, 'case')
    assert.equal(entity.name, '头晕')
    assert.equal(entity.sessionId, 's1')
    const view = store.profile(entity.id, { factLimit: 6, turnLimit: 3 })
    assert.equal(view.turnCount, 2)
    assert.equal(view.turns.length, 2)
  })

  check('无名患者：注入渲染成「未命名患者（病例 · 头晕）」', () => {
    const entity = store.sessionCase('s1')
    const view = store.profile(entity.id)
    const text = renderEntitySection([view])
    assert.ok(text.includes('【当前对象 · 未命名患者（病例 · 头晕）】'), text)
    assert.ok(text.includes('聊到：这个病人头晕三天'), text)
  })

  check('无名患者：不会把症状当成名字，也不会建出人名的对象', () => {
    const all = store.list(50)
    const named = all.filter((entity) => entity.kind !== 'case')
    assert.deepEqual(named, [])
  })

  // -------------------------------------------------------------------------
  // 3. 显式换人 → 新建一个病例
  // -------------------------------------------------------------------------
  const third = addTurn(db, { sessionId: 's1', user: '来看另一个病人，胃胀两天' })
  store.ingestTurns([third])
  check('换人：显式「另一个病人」会新建病例', () => {
    const entity = store.sessionCase('s1')
    assert.equal(entity.name, '胃胀')
    assert.equal(store.list(50).filter((item) => item.kind === 'case').length, 2)
  })

  // -------------------------------------------------------------------------
  // 4. 后来给出真名 → 病例并入具名对象
  // -------------------------------------------------------------------------
  const namedTurn = addTurn(db, { sessionId: 's1', user: '患者张三，胃胀好些了' })
  store.ingestTurns([namedTurn])
  check('后来给名字：病例并入「张三」并让出「当前对象」', () => {
    const zhang = store.findByName('张三')
    assert.ok(zhang, '没建出张三')
    assert.equal(zhang.kind, 'patient')
    const view = store.profile(zhang.id, { factLimit: 10, turnLimit: 10 })
    assert.ok(view.turnCount >= 2, `张三关联轮次 ${view.turnCount}`)
    // 旧病例（另一个病人·头晕）仍然存在，但「当前对象」已经是指名后的张三。
    assert.equal(store.currentCase('s1'), null, '当前病例应让位给具名对象')
    assert.ok(store.focusEntities('s1').some((entity) => entity.id === zhang.id), '焦点没切到张三')
  })
  db.close()
}

// ---------------------------------------------------------------------------
// 5. 指代词接回本会话病例 / 闲聊不建病例
// ---------------------------------------------------------------------------
{
  const db = createDb()
  const store = createEntityStore({ db, log: () => {}, domains: { medical: true } })
  const turn = addTurn(db, { sessionId: 's2', user: '有个病人头晕' })
  store.ingestTurns([turn])

  check('resolveForTurn：没点名时用本会话病例兜底', () => {
    const resolved = store.resolveForTurn({ sessionId: 's2', text: '他今天怎么样？' })
    assert.equal(resolved.profiles.length, 1)
    assert.equal(resolved.profiles[0].kind, 'case')
    assert.equal(resolved.viaFocus, true)
  })

  check('resolveForTurn：闲聊不注入病例', () => {
    const resolved = store.resolveForTurn({ sessionId: 's2', text: '今天天气不错，出去走走' })
    assert.deepEqual(resolved.profiles, [])
  })

  check('resolveForTurn：首次说症状就能建病例并给出档案', () => {
    const resolved = store.resolveForTurn({ sessionId: 's3', text: '来了一个病人胃胀' })
    assert.equal(resolved.profiles.length, 1)
    assert.equal(resolved.profiles[0].kind, 'case')
    assert.equal(resolved.profiles[0].name, '胃胀')
    assert.ok(store.sessionCase('s3'))
  })
  db.close()
}

// ---------------------------------------------------------------------------
// 6. 病例上的结构化要点在升级时一起搬走
// ---------------------------------------------------------------------------
{
  const db = createDb()
  const store = createEntityStore({ db, log: () => {}, domains: { medical: true } })
  const turn = addTurn(db, { sessionId: 's4', user: '这个病人头痛' })
  store.ingestTurns([turn])
  const caseEntity = store.sessionCase('s4')
  store.addFact(caseEntity.id, { kind: '主诉', text: '头痛三天，胀痛' })
  const named = store.upsert({ kind: 'patient', name: '李四' })
  const moved = store.upgradeCaseToEntity(caseEntity.id, named.id)
  check('升级病例：要点随轮次一起搬到具名对象', () => {
    assert.ok(moved >= 1, `moved=${moved}`)
    const view = store.profile(named.id, { factLimit: 10 })
    assert.ok(view.facts.some((fact) => fact.kind === '主诉' && fact.text.includes('头痛三天')), JSON.stringify(view.facts))
    assert.equal(store.get(caseEntity.id), null)
  })
  db.close()
}

console.log(`\n全部通过：${passed} 项`)
