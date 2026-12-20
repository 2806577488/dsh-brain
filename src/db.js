/**
 * 深月桌面脑：SQLite 持久化层（零依赖，使用 Node 内置 `node:sqlite`）。
 *
 * 四层（memory / mood / persona）共享同一个数据库文件，默认
 * `%USERPROFILE%\.dsh\dsh-brain\brain.db`（每层可用 `dbFile` 配置覆盖）：
 *   - 模块级单例：同一进程内按 `dbFile` 路径共享一个 `DatabaseSync` 连接（引用计数，
 *     最后一个使用者释放时才 close，避免四层各开一个连接互相抢锁）；
 *   - 打开时统一设置 WAL / synchronous=NORMAL / busy_timeout / foreign_keys；
 *   - `meta` 表记录 schema 版本，`CREATE TABLE IF NOT EXISTS` 幂等；
 *   - 预处理语句缓存 + 写操作事务包装（BEGIN IMMEDIATE / COMMIT / ROLLBACK）；
 *   - 首次打开时把同目录 v1.0.0 的 JSON 数据幂等导入（按唯一键去重），成功后把旧文件
 *     改名成 `*.imported-<ts>`，日志 `db-migrated`。
 *
 * 为什么不用 DSH 的 `storageDomain`：它要求 Zod/schemastery schema，而本包是零依赖的
 * link 安装，解析不到这两个包；`node:sqlite` 是 Node 内置模块，零依赖且 DSH 自己的
 * `dsh-session-query-sqlite` 也走这条路（见报告「选型说明」）。
 */

import fs from 'node:fs'
import path from 'node:path'

import { DatabaseSync } from 'node:sqlite'

import { classifyTextOrigin } from './roles.js'
import { readJsonFile, stampNow } from './store.js'

/**
 * 当前 schema 版本（`meta.schema_version`，同时写 `PRAGMA user_version`）。
 *
 * v14（Phase 1 认知隔离）：`cognitive_spaces`、隔离区 `memory_quarantine`，
 * 以及 `mood_state / mood_history / persona_traits / persona_baseline` 的 `character_id` 归属。
 */
export const SCHEMA_VERSION = 14

/**
 * v2.6.0（Phase 2.1）：实体别名归一化（只做文本层面，不做语义合并）。
 * 与 `entities.js` 共用同一规则，保证迁移导入与运行时查询能对上。
 */
export function normalizeEntityAlias(value) {
  return String(value ?? '')
    .toLowerCase()
    .replace(/[\s\u3000]+/gu, '')
    .replace(/[，,。.、;；:：!！?？"'“”‘’()（）[\]【】]/gu, '')
    .trim()
}

/** 召回学习：全局特征权重的初始行（v2.1.0）。 */
export const RECALL_FEATURES = Object.freeze(['relevance', 'salience', 'recency', 'topic', 'affection'])

/**
 * v2.3.2：事实的作用域（"这条事实讲的是谁/哪场对话"）。
 *
 * - `global`：跨会话都成立的长期画像（名字、偏好、习惯、承诺、在做的事）；
 * - `session`：只属于某一场对话的事件/上下文（`scope_id` = 会话 id）；
 * - `entity`：绑在某个对象上的事实（`scope_id` = 实体 id）；
 * - `character`：手机端多角色（`scope_id` = characterId），基线仓库不写，留给 App 用。
 *
 * 读取侧 fail-closed：拿不到当前会话就**不注入** session/entity 作用域的事实，
 * 只留 global（见 memory.factsForPrompt）。
 */
export const FACT_SCOPE_KINDS = Object.freeze(['global', 'session', 'entity', 'character'])

/**
 * v2.3.2 的 memory_facts 建表语句（迁移时复用同一份）。
 *
 * v2.3.4（心智回路 P0a）：加 `source_kind`（来源种类）/ `n_plus`（用户确认次数）/
 * `n_minus`（用户否定次数）——置信度由两个计数派生，**不存冗余分数**：
 *   `conf = (n_plus + 1) / (n_plus + n_minus + 2)`（初值 0.5 = 未知）。
 *
 * v2.3.5（心智回路 P0.5）：加 `character_id`（默认 `'self'`，单角色行为不变）与
 * `narrative`（1 = 叙事态写入；工作检索默认不读）。旧库靠 `ensureColumn` 幂等补列。
 *
 * v2.3.7：上述中性 `narrative` 列已**删除**（按 `DESIGN-wenyou-boundary.md` §4：语义归 App 侧文游插件，
 * brain 不再保留标记列；v2.3.5/v2.3.6 的列由 schema 12 迁移删除）。
 */
const MEMORY_FACTS_SQL = `CREATE TABLE IF NOT EXISTS memory_facts (
     id TEXT PRIMARY KEY,
     side TEXT NOT NULL CHECK(side IN ('user','self')),
     text TEXT NOT NULL,
     norm TEXT NOT NULL,
     kind TEXT NOT NULL,
     weight REAL NOT NULL DEFAULT 0.5,
     hits INTEGER NOT NULL DEFAULT 1,
     created_at TEXT NOT NULL,
     last_seen_at TEXT NOT NULL,
     scope_kind TEXT NOT NULL DEFAULT 'global',
     scope_id TEXT NOT NULL DEFAULT '',
     source_session TEXT,
     source_kind TEXT NOT NULL DEFAULT 'consolidated',
     n_plus INTEGER NOT NULL DEFAULT 0,
     n_minus INTEGER NOT NULL DEFAULT 0,
     character_id TEXT NOT NULL,
     UNIQUE(character_id, side, scope_kind, scope_id, norm)
   )`

/** dbFile → 连接句柄（进程内单例）。 */
const handles = new Map()

/** 建表 DDL（幂等）。 */
const SCHEMA_SQL = [
  `CREATE TABLE IF NOT EXISTS meta (
     key TEXT PRIMARY KEY,
     value TEXT
   )`,
  `CREATE TABLE IF NOT EXISTS memory_turns (
     id TEXT PRIMARY KEY,
     session_id TEXT,
     seq INTEGER,
     at TEXT NOT NULL,
     user_text TEXT NOT NULL,
     assistant_text TEXT NOT NULL,
     mood TEXT,
     provider TEXT,
     model TEXT,
     origin TEXT,
      character_id TEXT NOT NULL,
      UNIQUE(session_id, seq)
   )`,
  // v2.1.0：系统/工具事件隔离（永不进 user 侧、不参与「你以前说过」召回）。
  `CREATE TABLE IF NOT EXISTS memory_events (
     id TEXT PRIMARY KEY,
     session_id TEXT,
     seq INTEGER,
     at TEXT NOT NULL,
     kind TEXT NOT NULL,
     text TEXT NOT NULL,
     meta TEXT
   )`,
  MEMORY_FACTS_SQL,
  // v3.9.16（任务书 P1-02）：事实的多来源证据（同一事实可被多轮/多次抽取支持）。
  `CREATE TABLE IF NOT EXISTS memory_fact_evidence (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     fact_id TEXT NOT NULL,
     character_id TEXT NOT NULL,
     turn_id TEXT,
     session_id TEXT,
     source_kind TEXT,
     algorithm TEXT,
     model TEXT,
     created_at TEXT NOT NULL,
     UNIQUE(fact_id, turn_id)
   )`,
  `CREATE TABLE IF NOT EXISTS memory_summaries (
     character_id TEXT NOT NULL,
     side TEXT NOT NULL CHECK(side IN ('user','self')),
     summary TEXT NOT NULL DEFAULT '',
     chars INTEGER NOT NULL DEFAULT 0,
     updated_at TEXT,
     PRIMARY KEY(character_id, side)
   )`,
  // v3.9.3（任务书 P1-02）：摘要每次更新保留不可变历史版本（原 memory_summaries 仍为当前值）。
  `CREATE TABLE IF NOT EXISTS memory_summary_versions (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     character_id TEXT NOT NULL,
     side TEXT NOT NULL,
     summary TEXT NOT NULL,
     chars INTEGER NOT NULL DEFAULT 0,
     created_at TEXT NOT NULL,
     source_turn_ids TEXT NOT NULL DEFAULT '[]',
     source_algorithm TEXT,
     source_model TEXT
   )`,
  // v3.11.0（任务书阶段 B / P1）：原始轮次已入库后，对派生处理（entity/cognitive）的持久任务。
  // 与原始轮次解耦：失败可重试，completed 之后不改原始表、不丢原始内容。
  `CREATE TABLE IF NOT EXISTS memory_derived_jobs (
     job_id TEXT PRIMARY KEY,
     job_type TEXT NOT NULL,
     character_id TEXT NOT NULL,
     session_id TEXT,
     batch_key TEXT NOT NULL,
     turn_ids TEXT NOT NULL DEFAULT '[]',
     episode_id TEXT,
     status TEXT NOT NULL DEFAULT 'pending',
     attempts INTEGER NOT NULL DEFAULT 0,
     last_error TEXT,
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL,
     completed_at TEXT,
     UNIQUE(job_type, character_id, batch_key)
   )`,
  // v3.12.0（任务书 Phase 5 D1）：原文可重建倒排索引（派生数据，不改/不替代 memory_turns）。
  `CREATE TABLE IF NOT EXISTS memory_search_terms (
     character_id TEXT NOT NULL,
     source_type TEXT NOT NULL DEFAULT 'turn',
     source_id TEXT NOT NULL,
     term TEXT NOT NULL,
     weight REAL NOT NULL DEFAULT 1,
     updated_at TEXT NOT NULL,
     PRIMARY KEY(character_id, source_type, source_id, term)
   )`,
  'CREATE INDEX IF NOT EXISTS idx_memory_search_terms_lookup ON memory_search_terms(character_id, source_type, term)',
  // v3.12.1（任务书 Phase 5 D3）：工作记忆锚点（可按会话/角色清空重建；不存长期原文，不替代长期记忆）。
  `CREATE TABLE IF NOT EXISTS recall_anchors (
     anchor_id TEXT PRIMARY KEY,
     character_id TEXT NOT NULL,
     session_id TEXT NOT NULL,
     kind TEXT NOT NULL,
     key TEXT NOT NULL,
     value_json TEXT NOT NULL DEFAULT '{}',
     source_turn_id TEXT,
     source_episode_id TEXT,
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL,
     expires_at TEXT,
     UNIQUE(character_id, session_id, kind, key)
   )`,
  'CREATE INDEX IF NOT EXISTS idx_recall_anchors_scope ON recall_anchors(character_id, session_id, kind, updated_at DESC)',
  // v14（Phase 1）：情绪与人格也必须归属到角色——它们直接构成"角色独立人格"，
  // 不能跨角色共享。新库的 `character_id` **没有默认值**：写入必须显式给出角色（由 boundary 解析）。
  `CREATE TABLE IF NOT EXISTS mood_state (
     character_id TEXT NOT NULL,
     side TEXT NOT NULL CHECK(side IN ('user','self')),
     name TEXT,
     status TEXT,
     valence REAL NOT NULL,
     affection REAL,
     energy REAL NOT NULL,
     updated_at TEXT,
     PRIMARY KEY(character_id, side)
   )`,
  `CREATE TABLE IF NOT EXISTS mood_history (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     character_id TEXT NOT NULL,
     side TEXT NOT NULL CHECK(side IN ('user','self')),
     at TEXT NOT NULL,
     name TEXT,
     valence REAL NOT NULL,
     affection REAL,
     energy REAL NOT NULL,
     reason TEXT
   )`,
  `CREATE TABLE IF NOT EXISTS persona_traits (
     character_id TEXT NOT NULL,
     side TEXT NOT NULL CHECK(side IN ('user','self')),
     trait TEXT NOT NULL,
     value REAL NOT NULL,
     updated_at TEXT,
     PRIMARY KEY(character_id, side, trait)
   )`,
  `CREATE TABLE IF NOT EXISTS persona_baseline (
     character_id TEXT NOT NULL,
     side TEXT NOT NULL CHECK(side IN ('user','self')),
     trait TEXT NOT NULL,
     value REAL NOT NULL,
     PRIMARY KEY(character_id, side, trait)
   )`,
  // v14（Phase 1）：角色认知空间。
  // Phase 1 与 `characters` 1:1 派生（`space:<character_id>`），只做权威映射与迁移落点；
  // 不复制 `owner_character_id` 到各记忆表（现有 `character_id` 即 owner，避免双写）。
  `CREATE TABLE IF NOT EXISTS cognitive_spaces (
     id TEXT PRIMARY KEY,
     owner_character_id TEXT NOT NULL UNIQUE,
     memory_policy TEXT NOT NULL DEFAULT '{}',
     created_at TEXT NOT NULL
   )`,
  // v14（Phase 1）：隔离暂存区。
  // 无法确认归属的历史数据（跨角色共享的旧情绪/人格、空角色、残留 global 事实）只进这里，
  // 不允许默认给任何角色看到；保留原始快照以便人工核对或后续迁移。
  `CREATE TABLE IF NOT EXISTS memory_quarantine (
     id TEXT PRIMARY KEY,
     source_table TEXT NOT NULL,
     source_id TEXT,
     payload TEXT NOT NULL,
     reason TEXT NOT NULL,
     schema_from INTEGER,
     created_at TEXT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS collector_state (
     session_id TEXT NOT NULL,
     layer TEXT NOT NULL,
     last_seq INTEGER NOT NULL,
     updated_at TEXT,
     PRIMARY KEY(session_id, layer)
   )`,
  `CREATE TABLE IF NOT EXISTS collector_pending (
     session_id TEXT NOT NULL,
     layer TEXT NOT NULL,
     character_id TEXT NOT NULL DEFAULT '',
     user_text TEXT NOT NULL,
     seq INTEGER NOT NULL,
     at TEXT,
     PRIMARY KEY(session_id, layer, character_id)
   )`,
  // 情节记忆：后台消化把一段对话压成「第三人称小摘要 + 原文指针 + 当时情绪 + 重要度」，
  // 用于工作记忆检索。原文仍完整保留在 memory_turns（本表只存指针，不删任何原文）。
  `CREATE TABLE IF NOT EXISTS memory_episodes (
     id TEXT PRIMARY KEY,
     session_id TEXT,
     at TEXT NOT NULL,
     summary TEXT NOT NULL,
     turn_ids TEXT NOT NULL DEFAULT '[]',
     mood TEXT,
     salience REAL NOT NULL DEFAULT 0.5,
     terms TEXT NOT NULL DEFAULT '',
     created_at TEXT NOT NULL,
     character_id TEXT NOT NULL
   )`,
  // 归档记录：把哪些轮次从当前会话 surface 换成了标记（原文仍在 memory_turns）。
  `CREATE TABLE IF NOT EXISTS memory_archives (
     id TEXT PRIMARY KEY,
     session_id TEXT NOT NULL,
     at TEXT NOT NULL,
     start_seq INTEGER NOT NULL,
     end_seq INTEGER NOT NULL,
     turn_count INTEGER NOT NULL DEFAULT 0,
     tokens_before INTEGER,
     tokens_after INTEGER,
     marker_seq INTEGER,
     marker_message_id TEXT,
     turn_ids TEXT NOT NULL DEFAULT '[]',
     status TEXT NOT NULL DEFAULT 'done',
     created_at TEXT NOT NULL
   )`,
  // v2.1.0：召回自学习。
  // 每条被注入过的记忆的注入/命中/忽略计数与 usefulness（EMA）。
  `CREATE TABLE IF NOT EXISTS recall_item_stats (
     memory_id TEXT PRIMARY KEY,
     injected INTEGER NOT NULL DEFAULT 0,
     used INTEGER NOT NULL DEFAULT 0,
     ignored INTEGER NOT NULL DEFAULT 0,
     usefulness REAL NOT NULL DEFAULT 0.5,
     updated_at TEXT
   )`,
  // 检索词权重：used 的词慢慢变强，ignored 的词慢慢变弱，按天向 1 回落。
  `CREATE TABLE IF NOT EXISTS recall_term_weights (
     term TEXT PRIMARY KEY,
     weight REAL NOT NULL DEFAULT 1,
     hits INTEGER NOT NULL DEFAULT 0,
     misses INTEGER NOT NULL DEFAULT 0,
     updated_at TEXT
   )`,
  // 遗忘信号（用户说「你忘了 / 不记得 / 上次…」）：记录缺失主题，下一轮优先召回。
  `CREATE TABLE IF NOT EXISTS recall_misses (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     session_id TEXT,
     turn INTEGER,
     at TEXT NOT NULL,
     terms TEXT NOT NULL DEFAULT '',
     source_text TEXT
   )`,
  // 全局特征权重（relevance / salience / recency / topic / affection）。
  `CREATE TABLE IF NOT EXISTS recall_feature_weights (
     feature TEXT PRIMARY KEY,
     weight REAL NOT NULL DEFAULT 1,
     updated_at TEXT
   )`,
  // v2.2.0：角色（"我是谁"）。
  //
  // 这是**模型从对话里长出来的自我定义**，不是配置里写死的人设：
  // 创建时由模型根据初始对话写第一版（bootstrap），之后在"睡眠期"（后台消化）按新证据
  // 修订，每次修订都留一版历史，可回看"这个角色是怎么变成现在这样的"。
  // 静态的只有领域规范（rules/redlines），那是"这个职业要守什么"，不是"这个人是谁"。
  `CREATE TABLE IF NOT EXISTS characters (
     id TEXT PRIMARY KEY,
     name TEXT NOT NULL,
     emoji TEXT,
     definition TEXT NOT NULL DEFAULT '',
     evidence_turns INTEGER NOT NULL DEFAULT 0,
     last_evidence_seq INTEGER NOT NULL DEFAULT 0,
     version INTEGER NOT NULL DEFAULT 0,
     source TEXT NOT NULL DEFAULT 'bootstrap',
     updated_at TEXT,
     created_at TEXT NOT NULL
   )`,
  // 角色定义的版本历史（只增不改）。
  `CREATE TABLE IF NOT EXISTS character_versions (
     character_id TEXT NOT NULL,
     version INTEGER NOT NULL,
     definition TEXT NOT NULL,
     reason TEXT NOT NULL DEFAULT 'revise',
     evidence_turns INTEGER NOT NULL DEFAULT 0,
     created_at TEXT NOT NULL,
     PRIMARY KEY(character_id, version)
   )`,
  // 实体（人 / 客户 / 项目 / 宠物…）：跨会话的对象档案。
  // `session_id` 是核心列：可选领域扩展（如医疗匿名病例）需要「本会话对象」时使用，
  // 核心不解释它的语义；扩展未启用时该列保持 NULL。
  `CREATE TABLE IF NOT EXISTS entities (
     id TEXT PRIMARY KEY,
     kind TEXT NOT NULL DEFAULT 'person',
     name TEXT NOT NULL,
     aliases TEXT NOT NULL DEFAULT '',
     attrs TEXT NOT NULL DEFAULT '{}',
     source TEXT NOT NULL DEFAULT 'rule',
     session_id TEXT,
     character_id TEXT NOT NULL,
     status TEXT NOT NULL DEFAULT 'active',
     merged_into TEXT,
     created_at TEXT NOT NULL,
     updated_at TEXT
   )`,
  // 实体事实：挂到具体对象上的、带时间的要点（主诉 / 处方 / 约定…）。
  `CREATE TABLE IF NOT EXISTS entity_facts (
     id TEXT PRIMARY KEY,
     entity_id TEXT NOT NULL,
     kind TEXT NOT NULL DEFAULT 'note',
     text TEXT NOT NULL,
     at TEXT,
     turn_id TEXT,
     session_id TEXT,
     created_at TEXT NOT NULL
   )`,
  // 实体 ↔ 轮次：用于"这个对象最近聊过什么"和原文溯源。
  `CREATE TABLE IF NOT EXISTS entity_turns (
     entity_id TEXT NOT NULL,
     turn_id TEXT NOT NULL,
     at TEXT,
     session_id TEXT,
     PRIMARY KEY(entity_id, turn_id)
   )`,
  // v2.6.0（Phase 2.1）：实体别名表。
  // 同一别名文本可以对应多个实体（不同角色、不同实体），因此**不做 alias_text 全局唯一**；
  // 唯一性只限定在「同角色 + 同实体 + 同归一化别名」。别名匹配必须再结合实体类型、
  // 当前角色认知与上下文，不能仅凭字符串相同就合并。
  `CREATE TABLE IF NOT EXISTS entity_aliases (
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
   )`,
  // v2.6.0（Phase 2.1）：角色对实体的认知状态。
  // 这不是实体的共享属性，而是"这个角色知道/怀疑/归档了这个实体"的私有记录；
  // private_summary 只能由该角色读取。Phase 2 不实现跨角色授权。
  `CREATE TABLE IF NOT EXISTS character_entity_knowledge (
     character_id TEXT NOT NULL,
     entity_id TEXT NOT NULL,
     knowledge_status TEXT NOT NULL DEFAULT 'candidate',
     first_observed_at TEXT,
     last_observed_at TEXT,
     confidence REAL NOT NULL DEFAULT 0.5,
     private_summary TEXT NOT NULL DEFAULT '',
     updated_at TEXT NOT NULL,
     PRIMARY KEY(character_id, entity_id)
   )`,
  // v2.7.0（Phase 2.2）：结构化 Episode（认知事件/经历）。
  // 与 `memory_episodes`（对话摘要）语义分离：这里是"发生过什么"，
  // 有生命周期、参与者、来源消息与时间范围。
  `CREATE TABLE IF NOT EXISTS episodes (
     id TEXT PRIMARY KEY,
     character_id TEXT NOT NULL,
     episode_type TEXT NOT NULL DEFAULT 'event',
     title TEXT NOT NULL DEFAULT '',
     summary TEXT NOT NULL DEFAULT '',
     started_at TEXT,
     ended_at TEXT,
     status TEXT NOT NULL DEFAULT 'captured',
     source_session_id TEXT,
     source_turn_id TEXT,
     confidence REAL NOT NULL DEFAULT 0.5,
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL,
     UNIQUE(character_id, source_turn_id)
   )`,
  // Episode ↔ 实体参与者：同一 Episode 可以有多个参与者（患者/医生/项目…）。
  `CREATE TABLE IF NOT EXISTS episode_entities (
     episode_id TEXT NOT NULL,
     entity_id TEXT NOT NULL,
     character_id TEXT NOT NULL,
     participant_role TEXT NOT NULL DEFAULT 'other',
     confidence REAL NOT NULL DEFAULT 0.5,
     source TEXT NOT NULL DEFAULT 'rule',
     created_at TEXT NOT NULL,
     PRIMARY KEY(character_id, episode_id, entity_id, participant_role)
   )`,
  // Episode 生命周期变更审计（每次状态变化留来源与时间）。
  `CREATE TABLE IF NOT EXISTS episode_events (
     id TEXT PRIMARY KEY,
     episode_id TEXT NOT NULL,
     character_id TEXT NOT NULL,
     from_status TEXT,
     to_status TEXT NOT NULL,
     reason TEXT,
     source_turn_id TEXT,
     at TEXT NOT NULL
   )`,
  // v3.5.1（Phase 2 解耦）：医疗表（cases / encounters / case_notes）**不在核心 schema 里**。
  // 它们是可选 medical domain extension 的结构，由 `src/extensions/medical/cases.js` 的
  // `ensureMedicalSchema(db)` 在扩展首次加载时 `CREATE TABLE IF NOT EXISTS` 自建
  // （与核心共用同一连接）。旧库残留的医疗表不会被删除，也不影响核心读写。
  // v3.0.0（Phase 3.1）：认知主体——档案 / 观察 / 观点 / 变化历史。
  // 全部按 character_id 独立；不建立全局 Profile，也不允许跨角色读取。
  `CREATE TABLE IF NOT EXISTS cognitive_profiles (
     profile_id TEXT,
     character_id TEXT PRIMARY KEY,
     profile_version INTEGER NOT NULL DEFAULT 1,
     cognitive_summary TEXT NOT NULL DEFAULT '',
     updated_at TEXT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS observations (
     id TEXT PRIMARY KEY,
     character_id TEXT NOT NULL,
     entity_id TEXT,
     episode_id TEXT,
     observation_type TEXT NOT NULL DEFAULT 'observation',
     content TEXT NOT NULL,
     source_type TEXT NOT NULL DEFAULT 'user_said',
     source_id TEXT,
     source_turn_id TEXT,
     confidence REAL NOT NULL DEFAULT 0.5,
     observed_at TEXT,
     created_at TEXT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS beliefs (
     id TEXT PRIMARY KEY,
     character_id TEXT NOT NULL,
     subject_type TEXT NOT NULL DEFAULT 'user',
     subject_id TEXT NOT NULL DEFAULT '',
     proposition TEXT NOT NULL,
     confidence REAL NOT NULL DEFAULT 0.5,
     status TEXT NOT NULL DEFAULT 'active',
     evidence_refs TEXT NOT NULL DEFAULT '[]',
     source_type TEXT NOT NULL DEFAULT 'self_inference',
     shared_knowledge_id TEXT,
     source_turn_id TEXT,
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS belief_changes (
     id TEXT PRIMARY KEY,
     belief_id TEXT NOT NULL,
     character_id TEXT NOT NULL,
     change_type TEXT NOT NULL,
     old_confidence REAL,
     new_confidence REAL,
     old_status TEXT,
     new_status TEXT,
     reason TEXT,
     evidence_refs TEXT,
     source_turn_id TEXT,
     at TEXT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS cognitive_profile_events (
     id TEXT PRIMARY KEY,
     character_id TEXT NOT NULL,
     profile_version INTEGER NOT NULL,
     cognitive_summary TEXT NOT NULL,
     reason TEXT,
     at TEXT NOT NULL
   )`,
  // v3.1.0（Phase 3.2）：人格演化的变更提议/批准/应用，以及关系状态与历史。
  // persona_traits / persona_baseline 已有，增量补变化历史与 baseline 元信息。
  `CREATE TABLE IF NOT EXISTS persona_changes (
     id TEXT PRIMARY KEY,
     character_id TEXT NOT NULL,
     side TEXT NOT NULL CHECK(side IN ('user','self')),
     trait TEXT NOT NULL,
     old_value REAL,
     new_value REAL NOT NULL,
     status TEXT NOT NULL DEFAULT 'proposed',
     reason TEXT,
     evidence_refs TEXT NOT NULL DEFAULT '[]',
     confidence REAL NOT NULL DEFAULT 0.5,
     created_at TEXT NOT NULL,
     approved_at TEXT,
     applied_at TEXT
   )`,
  `CREATE TABLE IF NOT EXISTS persona_baseline_meta (
     character_id TEXT PRIMARY KEY,
     identity_description TEXT NOT NULL DEFAULT '',
     core_values TEXT NOT NULL DEFAULT '',
     updated_at TEXT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS relationships (
     relationship_id TEXT PRIMARY KEY,
     character_id TEXT NOT NULL,
     target_type TEXT NOT NULL,
     target_id TEXT NOT NULL,
     relationship_type TEXT NOT NULL,
     state TEXT NOT NULL DEFAULT '{}',
     confidence REAL NOT NULL DEFAULT 0.5,
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL,
     UNIQUE(character_id, target_type, target_id, relationship_type)
   )`,
  `CREATE TABLE IF NOT EXISTS relationship_history (
     history_id TEXT PRIMARY KEY,
     relationship_id TEXT NOT NULL,
     character_id TEXT NOT NULL,
     old_state TEXT NOT NULL DEFAULT '{}',
     new_state TEXT NOT NULL DEFAULT '{}',
     reason TEXT,
     evidence_refs TEXT NOT NULL DEFAULT '[]',
     created_at TEXT NOT NULL
   )`,
  // v3.2.0（Phase 3.3）：跨角色授权与共享知识。
  // 授权与普通检索分离；只有明确授权、未撤销/未过期的资源可以交付。
  `CREATE TABLE IF NOT EXISTS memory_access_grants (
     grant_id TEXT PRIMARY KEY,
     owner_character_id TEXT NOT NULL,
     recipient_character_id TEXT NOT NULL,
     resource_type TEXT NOT NULL,
     resource_id TEXT,
     scope TEXT NOT NULL,
     permission TEXT NOT NULL,
     status TEXT NOT NULL DEFAULT 'active',
     granted_by TEXT,
     created_at TEXT NOT NULL,
     expires_at TEXT,
     revoked_at TEXT,
     metadata TEXT NOT NULL DEFAULT '{}'
   )`,
  `CREATE TABLE IF NOT EXISTS shared_knowledge (
     shared_knowledge_id TEXT PRIMARY KEY,
     recipient_character_id TEXT NOT NULL,
     source_character_id TEXT NOT NULL,
     source_resource_type TEXT NOT NULL,
     source_resource_id TEXT,
     grant_id TEXT NOT NULL,
     content TEXT NOT NULL,
     provenance TEXT NOT NULL DEFAULT '{}',
     received_at TEXT NOT NULL,
     status TEXT NOT NULL DEFAULT 'active',
     confidence REAL NOT NULL DEFAULT 0.5,
     revoked_at TEXT,
     expires_at TEXT
   )`,
  // v3.3.0（Phase 3.4）：接收角色对共享知识的独立评估。
  `CREATE TABLE IF NOT EXISTS shared_knowledge_assessments (
     assessment_id TEXT PRIMARY KEY,
     shared_knowledge_id TEXT NOT NULL,
     recipient_character_id TEXT NOT NULL,
     assessment TEXT NOT NULL,
     confidence REAL NOT NULL DEFAULT 0.5,
     note TEXT,
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL,
     UNIQUE(recipient_character_id, shared_knowledge_id)
   )`,
  // v3.9.7（任务书 P1-03）：共享快照被重交付/撤销/换绑前的不可变历史副本。
  `CREATE TABLE IF NOT EXISTS shared_knowledge_history (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     shared_knowledge_id TEXT NOT NULL,
     payload TEXT NOT NULL,
     reason TEXT NOT NULL DEFAULT 'superseded',
     archived_at TEXT NOT NULL
   )`,
  // v2.3.0：表意识槽位（"眼下在说谁"）。
  //
  // 会话是线性的，用户下一句常说「他今天怎么样」「那个患者呢」——没有名字。
  // 这里给每个会话存一小份"当前焦点"（实体 id + 时间），下一轮解析不到名字时用它兜底。
  // 有 TTL：隔太久再提"他"，不该还接回上一个患者。
  `CREATE TABLE IF NOT EXISTS wm_state (
     session_id TEXT NOT NULL,
     kind TEXT NOT NULL DEFAULT 'entity',
     character_id TEXT NOT NULL DEFAULT 'self',
     data TEXT NOT NULL DEFAULT '{}',
     updated_at TEXT NOT NULL,
     PRIMARY KEY(session_id, kind, character_id)
   )`,
  // v2.3.5（心智回路 P0.5）：会话 → 角色卡绑定。
  // 记忆挂卡不挂会话：一个会话只决定"和哪张卡说话"，卡上的记忆跨会话累积。
  `CREATE TABLE IF NOT EXISTS session_character (
     session_id TEXT PRIMARY KEY,
     character_id TEXT NOT NULL DEFAULT 'self',
     owner_id TEXT,
     updated_at TEXT NOT NULL
   )`,
  // v2.3.5（心智回路 P0.5）：U 层（设备级用户档案，跨角色共享，仅白名单字段）。
  // 写入只允许用户显式声明 / 安全字段；自动抽取永远不写这张表。
  `CREATE TABLE IF NOT EXISTS user_profile (
     field TEXT PRIMARY KEY,
     value TEXT NOT NULL,
     shareable INTEGER NOT NULL DEFAULT 0,
     safety INTEGER NOT NULL DEFAULT 0,
     pinned INTEGER NOT NULL DEFAULT 0,
     confirmed INTEGER NOT NULL DEFAULT 0,
     source TEXT NOT NULL DEFAULT 'user_declared',
     updated_at TEXT NOT NULL
   )`,
  // v2.3.6（心智回路 P0.6）：能力档案 K —— **用户级**（不按角色卡）。
  // 能力描述的是"这个用户在这个域的水平"，证据是启发式的；E/level 是派生结果，
  // 原始计数在 `meta` 的 `competence.counters.<domain>`（见 src/competence.js）。
  `CREATE TABLE IF NOT EXISTS user_competence (
     domain TEXT PRIMARY KEY,
     declared TEXT,
     evidence REAL NOT NULL DEFAULT 0,
     level TEXT,
     updated_at TEXT
   )`,
  // v2.3.6（心智回路 P0.6）：护栏日志 —— 每次护栏评估落一行（可回放"当时按什么档位、
  // 命中哪些硬检查、最后是直接给还是等确认"）。
  `CREATE TABLE IF NOT EXISTS guardrail_log (
     id TEXT PRIMARY KEY,
     session_id TEXT,
     turn INTEGER,
     domain TEXT,
     tier TEXT,
     level TEXT,
     hard_checks TEXT,
     action TEXT,
     at TEXT
   )`,
  // v2.3.7（P2 即时体验 X）：每轮稀疏标签（最多 2 个），episode 存聚合快照（`memory_episodes.felt`）。
  `CREATE TABLE IF NOT EXISTS experience (
     id TEXT PRIMARY KEY,
     character_id TEXT NOT NULL,
     session_id TEXT,
     turn INTEGER,
     label TEXT NOT NULL,
     intensity REAL NOT NULL DEFAULT 0.5,
     at TEXT NOT NULL
   )`,
]

/** 索引 DDL（幂等）。 */
const INDEX_SQL = [
  'CREATE INDEX IF NOT EXISTS idx_memory_turns_at ON memory_turns(at)',
  'CREATE INDEX IF NOT EXISTS idx_memory_turns_session ON memory_turns(session_id)',
  'CREATE INDEX IF NOT EXISTS idx_memory_facts_side_kind_weight ON memory_facts(side, kind, weight)',
  'CREATE INDEX IF NOT EXISTS idx_mood_history_side_at ON mood_history(side, at DESC)',
  // v14（Phase 1）：情绪/人格按角色过滤。
  'CREATE INDEX IF NOT EXISTS idx_mood_history_character ON mood_history(character_id, side, id DESC)',
  // v14（Phase 1）：隔离区按来源/时间核对。
  'CREATE INDEX IF NOT EXISTS idx_memory_quarantine_source ON memory_quarantine(source_table, created_at)',
  'CREATE INDEX IF NOT EXISTS idx_collector_state_updated ON collector_state(updated_at)',
  'CREATE INDEX IF NOT EXISTS idx_collector_pending_layer ON collector_pending(layer)',
  'CREATE INDEX IF NOT EXISTS idx_memory_episodes_at ON memory_episodes(at DESC)',
  'CREATE INDEX IF NOT EXISTS idx_memory_episodes_session ON memory_episodes(session_id)',
  'CREATE INDEX IF NOT EXISTS idx_memory_episodes_salience ON memory_episodes(salience DESC)',
  'CREATE INDEX IF NOT EXISTS idx_memory_archives_session ON memory_archives(session_id)',
  'CREATE INDEX IF NOT EXISTS idx_memory_archives_at ON memory_archives(at DESC)',
  'CREATE INDEX IF NOT EXISTS idx_memory_events_session ON memory_events(session_id)',
  'CREATE INDEX IF NOT EXISTS idx_memory_events_at ON memory_events(at DESC)',
  'CREATE INDEX IF NOT EXISTS idx_memory_events_kind ON memory_events(kind)',
  'CREATE INDEX IF NOT EXISTS idx_recall_misses_at ON recall_misses(at DESC)',
  'CREATE INDEX IF NOT EXISTS idx_recall_misses_session ON recall_misses(session_id)',
  'CREATE INDEX IF NOT EXISTS idx_recall_term_weights_weight ON recall_term_weights(weight DESC)',
  // v2.2.0：角色 / 实体
  'CREATE INDEX IF NOT EXISTS idx_character_versions_created ON character_versions(created_at DESC)',
  'CREATE INDEX IF NOT EXISTS idx_entities_kind_name ON entities(kind, name)',
  'CREATE INDEX IF NOT EXISTS idx_entity_facts_entity ON entity_facts(entity_id, at DESC)',
  'CREATE INDEX IF NOT EXISTS idx_entity_turns_entity ON entity_turns(entity_id, at DESC)',
  // v2.3.1：按名字查实体（resolveMentions / findByName 会扫全表）、实体事实按文本去重。
  // 注：`memory_turns` 的 `UNIQUE(session_id, seq)` 已自动生成等价的 (session_id, seq) 索引，
  // 不再重复建 `idx_memory_turns_session_seq`。
  'CREATE INDEX IF NOT EXISTS idx_entities_name ON entities(name)',
  'CREATE INDEX IF NOT EXISTS idx_entity_facts_entity_text ON entity_facts(entity_id, text)',
  // v2.3.3：匿名病例按会话查（一个会话一个「当前病例」）。
  'CREATE INDEX IF NOT EXISTS idx_entities_session ON entities(kind, session_id)',
  // v2.3.2：事实作用域查询（factsForPrompt 会按 side + scope 过滤）。
  'CREATE INDEX IF NOT EXISTS idx_memory_facts_scope ON memory_facts(side, scope_kind, scope_id)',
  // v2.3.5（P0.5）：按角色过滤（过滤在打分之前）。
  'CREATE INDEX IF NOT EXISTS idx_memory_turns_character ON memory_turns(character_id, at)',
  'CREATE INDEX IF NOT EXISTS idx_memory_facts_character ON memory_facts(character_id, side)',
  'CREATE INDEX IF NOT EXISTS idx_memory_episodes_character ON memory_episodes(character_id, at)',
  'CREATE INDEX IF NOT EXISTS idx_entities_character ON entities(character_id, kind)',
  // v2.6.0（Phase 2.1）：别名按角色+归一化文本查；认知按角色+状态查。
  'CREATE INDEX IF NOT EXISTS idx_entity_aliases_lookup ON entity_aliases(character_id, alias_norm)',
  'CREATE INDEX IF NOT EXISTS idx_entity_aliases_entity ON entity_aliases(entity_id)',
  'CREATE INDEX IF NOT EXISTS idx_entity_knowledge_status ON character_entity_knowledge(character_id, knowledge_status)',
  // v2.7.0（Phase 2.2）：Episode 检索按角色/状态/时间；参与者按实体反查。
  'CREATE INDEX IF NOT EXISTS idx_episodes_character_status ON episodes(character_id, status, started_at DESC)',
  'CREATE INDEX IF NOT EXISTS idx_episodes_character_type ON episodes(character_id, episode_type, started_at DESC)',
  'CREATE INDEX IF NOT EXISTS idx_episode_entities_entity ON episode_entities(entity_id, character_id)',
  'CREATE INDEX IF NOT EXISTS idx_episode_events_episode ON episode_events(episode_id, at DESC)',
  // v3.5.1（Phase 2 解耦）：病例/就诊/要点的索引随医疗表一起移出核心，
  // 由 `src/extensions/medical/cases.js` 的 `ensureMedicalSchema(db)` 自建。
  // v3.0.0（Phase 3.1）：认知按角色/实体/时间检索；观点按对象与状态。
  'CREATE INDEX IF NOT EXISTS idx_observations_character ON observations(character_id, observed_at DESC)',
  'CREATE INDEX IF NOT EXISTS idx_observations_entity ON observations(character_id, entity_id)',
  'CREATE INDEX IF NOT EXISTS idx_beliefs_subject ON beliefs(character_id, subject_type, subject_id)',
  'CREATE INDEX IF NOT EXISTS idx_belief_changes_belief ON belief_changes(belief_id, at DESC)',
  'CREATE INDEX IF NOT EXISTS idx_profile_events_character ON cognitive_profile_events(character_id, at DESC)',
  // v3.1.0（Phase 3.2）：人格变化按角色/状态；关系按角色/目标。
  'CREATE INDEX IF NOT EXISTS idx_persona_changes_character ON persona_changes(character_id, status, created_at DESC)',
  'CREATE INDEX IF NOT EXISTS idx_relationships_target ON relationships(character_id, target_type, target_id)',
  'CREATE INDEX IF NOT EXISTS idx_relationship_history_rel ON relationship_history(relationship_id, created_at DESC)',
  // v3.2.0（Phase 3.3）：授权按所有者/接收者；共享知识按接收者/授权。
  'CREATE INDEX IF NOT EXISTS idx_access_grants_owner ON memory_access_grants(owner_character_id, status)',
  'CREATE INDEX IF NOT EXISTS idx_access_grants_recipient ON memory_access_grants(recipient_character_id, status)',
  'CREATE INDEX IF NOT EXISTS idx_shared_knowledge_recipient ON shared_knowledge(recipient_character_id, status)',
  'CREATE INDEX IF NOT EXISTS idx_shared_knowledge_grant ON shared_knowledge(grant_id)',
  // v3.3.0（Phase 3.4）：观点按共享知识来源反查；评估按接收者。
  'CREATE INDEX IF NOT EXISTS idx_beliefs_shared ON beliefs(character_id, shared_knowledge_id)',
  'CREATE INDEX IF NOT EXISTS idx_shared_assessments_recipient ON shared_knowledge_assessments(recipient_character_id, updated_at DESC)',
  // v2.3.6（P0.6）：护栏日志按时间/会话回放。
  'CREATE INDEX IF NOT EXISTS idx_guardrail_log_at ON guardrail_log(at DESC)',
  'CREATE INDEX IF NOT EXISTS idx_guardrail_log_session ON guardrail_log(session_id, at DESC)',
  // v2.3.7（P2）：即时体验按角色/会话回看。
  'CREATE INDEX IF NOT EXISTS idx_experience_character ON experience(character_id, at DESC)',
  'CREATE INDEX IF NOT EXISTS idx_experience_session ON experience(session_id, at DESC)',
]

/** 旧版本（v1.0.0）在同一目录写的 JSON 文件。 */
const LEGACY_FILES = ['memory.json', 'mood.json', 'persona.json', 'state.json']

/** 执行一组 DDL。 */
function applySql(db, statements) {
  for (const sql of statements) db.exec(sql)
}

/**
 * v3.8.8（S9）：`shared_knowledge` 的 (接收者, 来源角色, 资源类型, 资源 id) 唯一约束。
 *
 * 同一事项多次授权给同一接收者只保留一条共享快照（grant 只是当前凭据，不再进唯一键）。
 * 旧库先按旧键 (grant_id, 类型, 资源 id) 和新键 (接收者, 来源角色, 类型, 资源 id) 合并重复行：
 * 优先保留仍有效的行，其次 active、最近 received_at、最大 rowid；被合并行的评估与
 * 观点引用（evidence_refs / shared_knowledge_id / subject_id）迁移到保留行，再删除重复行。
 * 去重与建索引都失败时只记日志，不阻塞打开（读取侧仍按 active 过滤）。
 *
 * @param {import('node:sqlite').DatabaseSync} db 核心连接。
 * @param {(event: string, data?: object) => void} [log] 日志回调。
 */
function ensureSharedKnowledgeUnique(db, log) {
  const nowMs = Date.now()
  const isActiveNow = (row) => {
    if (row.status !== 'active') return false
    if (row.expires_at === null || row.expires_at === '') return true
    const time = Date.parse(row.expires_at)
    return Number.isFinite(time) ? time > nowMs : true
  }
  const sortKey = (row) => {
    const received = Date.parse(row.received_at ?? '')
    return [
      isActiveNow(row) ? 1 : 0,
      row.status === 'active' ? 1 : 0,
      Number.isFinite(received) ? received : 0,
      Number(row.row_id) || 0,
    ]
  }
  const replaceRef = (serialized, fromId, toId) => {
    try {
      const refs = JSON.parse(serialized)
      if (!Array.isArray(refs) || !refs.includes(fromId)) return serialized
      return JSON.stringify([...new Set(refs.map((ref) => (ref === fromId ? toId : ref)))])
    } catch {
      return serialized
    }
  }
  try {
    const duplicates = db
      .prepare(
        `SELECT recipient_character_id, source_character_id, source_resource_type, source_resource_id
           FROM shared_knowledge
          WHERE source_resource_id IS NOT NULL
          GROUP BY recipient_character_id, source_character_id, source_resource_type, source_resource_id
         HAVING COUNT(*) > 1`,
      )
      .all()
    if (duplicates.length > 0) {
      const selectRows = db.prepare(
        `SELECT rowid AS row_id, * FROM shared_knowledge
          WHERE recipient_character_id = ? AND source_character_id = ? AND source_resource_type = ? AND source_resource_id = ?`,
      )
      const selectAssessment = db.prepare(
        'SELECT * FROM shared_knowledge_assessments WHERE recipient_character_id = ? AND shared_knowledge_id = ?',
      )
      const moveAssessment = db.prepare(
        'UPDATE shared_knowledge_assessments SET shared_knowledge_id = ? WHERE assessment_id = ?',
      )
      const deleteAssessment = db.prepare('DELETE FROM shared_knowledge_assessments WHERE assessment_id = ?')
      const selectBeliefs = db.prepare(
        'SELECT id, shared_knowledge_id, subject_type, subject_id, evidence_refs FROM beliefs WHERE shared_knowledge_id = ? OR subject_id = ? OR evidence_refs LIKE ?',
      )
      const updateBelief = db.prepare(
        'UPDATE beliefs SET shared_knowledge_id = ?, subject_id = ?, evidence_refs = ? WHERE id = ?',
      )
      const selectBeliefChanges = db.prepare('SELECT id, evidence_refs FROM belief_changes WHERE evidence_refs LIKE ?')
      const updateBeliefChange = db.prepare('UPDATE belief_changes SET evidence_refs = ? WHERE id = ?')
      const deleteShared = db.prepare('DELETE FROM shared_knowledge WHERE shared_knowledge_id = ?')
      // v3.9.4（P1-03）：合并前的旧重复快照保留到隔离区（不可变审计副本，不静默删除）。
      const archiveShared = db.prepare(
        `INSERT OR IGNORE INTO memory_quarantine(id, source_table, source_id, payload, reason, schema_from, created_at)
         VALUES(?, 'shared_knowledge', ?, ?, 'shared-knowledge-merged', ?, ?)`,
      )
      // v3.9.18（P1-03）：被合并评估淘汰掉的旧评估也保留审计副本，不静默删除。
      const archiveAssessment = db.prepare(
        `INSERT OR IGNORE INTO memory_quarantine(id, source_table, source_id, payload, reason, schema_from, created_at)
         VALUES(?, 'shared_knowledge_assessments', ?, ?, 'shared-assessment-superseded', ?, ?)`,
      )
      db.exec('BEGIN IMMEDIATE')
      try {
        for (const group of duplicates) {
          const rows = selectRows
            .all(
              group.recipient_character_id,
              group.source_character_id,
              group.source_resource_type,
              group.source_resource_id,
            )
            .sort((left, right) => {
              const a = sortKey(left)
              const b = sortKey(right)
              for (let index = 0; index < a.length; index += 1) {
                if (a[index] !== b[index]) return b[index] - a[index]
              }
              return 0
            })
          const keeper = rows[0]
          for (const loser of rows.slice(1)) {
            const keeperId = keeper.shared_knowledge_id
            const loserId = loser.shared_knowledge_id
            const keeperAssessment = selectAssessment.get(group.recipient_character_id, keeperId)
            const loserAssessment = selectAssessment.get(group.recipient_character_id, loserId)
            if (loserAssessment) {
              if (keeperAssessment === undefined) {
                moveAssessment.run(keeperId, loserAssessment.assessment_id)
              } else if (String(loserAssessment.updated_at ?? '') > String(keeperAssessment.updated_at ?? '')) {
                archiveAssessment.run(
                  `q-shared-assess-${keeperAssessment.assessment_id}`,
                  keeperAssessment.assessment_id,
                  JSON.stringify(keeperAssessment),
                  SCHEMA_VERSION,
                  new Date().toISOString(),
                )
                deleteAssessment.run(keeperAssessment.assessment_id)
                moveAssessment.run(keeperId, loserAssessment.assessment_id)
              } else {
                archiveAssessment.run(
                  `q-shared-assess-${loserAssessment.assessment_id}`,
                  loserAssessment.assessment_id,
                  JSON.stringify(loserAssessment),
                  SCHEMA_VERSION,
                  new Date().toISOString(),
                )
                deleteAssessment.run(loserAssessment.assessment_id)
              }
            }
            for (const belief of selectBeliefs.all(loserId, loserId, `%${loserId}%`)) {
              updateBelief.run(
                belief.shared_knowledge_id === loserId ? keeperId : belief.shared_knowledge_id,
                belief.subject_type === 'shared_knowledge' && belief.subject_id === loserId ? keeperId : belief.subject_id,
                replaceRef(belief.evidence_refs, loserId, keeperId),
                belief.id,
              )
            }
            for (const change of selectBeliefChanges.all(`%${loserId}%`)) {
              updateBeliefChange.run(replaceRef(change.evidence_refs, loserId, keeperId), change.id)
            }
            archiveShared.run(
              `q-shared-merge-${loserId}`,
              loserId,
              JSON.stringify(loser),
              SCHEMA_VERSION,
              new Date().toISOString(),
            )
            deleteShared.run(loserId)
          }
        }
        db.exec('COMMIT')
        log?.('shared-knowledge-duplicates-merged', { groups: duplicates.length })
      } catch (error) {
        try {
          db.exec('ROLLBACK')
        } catch {
          /* 回滚失败保留原错误 */
        }
        throw error
      }
    }
    db.exec('DROP INDEX IF EXISTS idx_shared_knowledge_grant_resource')
    // 部分索引：`source_resource_id` 为 NULL 的 curated 交付不参与唯一性（SQLite 语义）。
    db.exec(
      'CREATE UNIQUE INDEX IF NOT EXISTS idx_shared_knowledge_recipient_resource ON shared_knowledge(recipient_character_id, source_character_id, source_resource_type, source_resource_id) WHERE source_resource_id IS NOT NULL',
    )
  } catch (error) {
    log?.('shared-knowledge-unique-failed', { message: error?.message ?? String(error) })
  }
}

/**
 * 表是否存在（v3.5.1：可选领域扩展的表可能不存在，核心流程先探测再操作）。
 *
 * 只读 `sqlite_master`，不抛错；连接不可用或表名非法时一律返回 false（fail-closed）。
 * @param {import('node:sqlite').DatabaseSync} db 核心连接（扩展与核心共用）。
 * @param {string} table 表名。
 * @returns {boolean}
 */
export function tableExists(db, table) {
  const name = String(table ?? '').trim()
  if (name.length === 0) return false
  try {
    return (
      db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined
    )
  } catch {
    return false
  }
}

/** 读 meta 值。 */
function getMeta(db, key) {
  try {
    const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key)
    return row?.value
  } catch {
    return undefined
  }
}

/** 写 meta 值（UPSERT，直接对 db）。 */
function writeMeta(db, key, value) {
  db.prepare('INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(
    key,
    String(value),
  )
}

/** 写 meta 值（对外，用连接缓存）。 */
export function setMeta(handle, key, value) {
  handle.prepare('INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(
    key,
    String(value),
  )
}

/** 读 meta 值（对外的便捷函数）。 */
export function getMetaValue(handle, key) {
  return getMeta(handle.db, key)
}

/** 建立 schema（幂等；首次写入版本号）。 */
function ensureSchema(db, meta) {
  applySql(db, SCHEMA_SQL)
  // v2.3.2：v6 的 memory_facts 只有 `UNIQUE(side, norm)`，没有作用域列；
  // 唯一键变了，SQLite 不能 ALTER 约束，只能重建表。索引放到补列之后统一创建。
  migrateFactScope(db, meta.log)
  // 旧库补列（幂等）：memory_turns 增加 consolidated / turn / archived / archive_id / origin。
  ensureColumn(db, 'memory_turns', 'consolidated', 'consolidated INTEGER NOT NULL DEFAULT 0')
  ensureColumn(db, 'memory_turns', 'turn', 'turn INTEGER')
  ensureColumn(db, 'memory_turns', 'archived', 'archived INTEGER NOT NULL DEFAULT 0')
  ensureColumn(db, 'memory_turns', 'archive_id', 'archive_id TEXT')
  ensureColumn(db, 'memory_turns', 'origin', 'origin TEXT')
  // v2.3.3：匿名病例（kind='case'）按会话区分，旧库补列。
  ensureColumn(db, 'entities', 'session_id', 'session_id TEXT')
  // v2.6.0（Phase 2.1）：实体状态与合并审计。
  ensureColumn(db, 'entities', 'status', "status TEXT NOT NULL DEFAULT 'active'")
  ensureColumn(db, 'entities', 'merged_into', 'merged_into TEXT')
  // v3.3.0（Phase 3.4）：观点来源标记（共享知识不能伪装成亲身经历）。
  ensureColumn(db, 'beliefs', 'source_type', "source_type TEXT NOT NULL DEFAULT 'self_inference'")
  ensureColumn(db, 'beliefs', 'shared_knowledge_id', 'shared_knowledge_id TEXT')
  // v3.4.0（规范 5.3）：人格特征补齐证据元数据。
  ensureColumn(db, 'persona_traits', 'trait_id', 'trait_id TEXT')
  ensureColumn(db, 'persona_traits', 'confidence', 'confidence REAL NOT NULL DEFAULT 0.5')
  ensureColumn(db, 'persona_traits', 'evidence_count', 'evidence_count INTEGER NOT NULL DEFAULT 1')
  ensureColumn(db, 'persona_traits', 'last_evidence_at', 'last_evidence_at TEXT')
  // v3.4.0（规范 5.1）：认知档案补 profile_id。
  ensureColumn(db, 'cognitive_profiles', 'profile_id', 'profile_id TEXT')
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_cognitive_profiles_profile_id ON cognitive_profiles(profile_id) WHERE profile_id IS NOT NULL')
  // v2.3.4（心智回路 P0a）：置信度来源与确认/否定计数。旧库幂等补列，
  // 旧行按 `consolidated` / 0 / 0 处理（conf = 0.5 = 未知，不假装有数字）。
  ensureColumn(db, 'memory_facts', 'source_kind', "source_kind TEXT NOT NULL DEFAULT 'consolidated'")
  ensureColumn(db, 'memory_facts', 'n_plus', 'n_plus INTEGER NOT NULL DEFAULT 0')
  ensureColumn(db, 'memory_facts', 'n_minus', 'n_minus INTEGER NOT NULL DEFAULT 0')
  // v2.3.5（P0.5）：角色隔离。旧库幂等补列，旧数据 character_id='self'（单角色行为逐字不变）。
  ensureColumn(db, 'memory_turns', 'character_id', "character_id TEXT NOT NULL DEFAULT 'self'")
  ensureColumn(db, 'memory_facts', 'character_id', "character_id TEXT NOT NULL DEFAULT 'self'")
  // v3.9.1（任务书 P1-02）：事实的证据轮次与生成算法（旧库补列，旧行为 null=不可追溯，不伪造）。
  ensureColumn(db, 'memory_facts', 'source_turn_id', 'source_turn_id TEXT')
  ensureColumn(db, 'memory_facts', 'source_algorithm', 'source_algorithm TEXT')
  // v3.9.5（任务书 P0-03）：系统/工具事件也按角色归属，events() 不再全角色返回。
  ensureColumn(db, 'memory_events', 'character_id', 'character_id TEXT')
  // v3.9.6（任务书 P0-03）：归档记录归属角色（从被归档轮次推导；无轮次时用 session 边界）。
  ensureColumn(db, 'memory_archives', 'character_id', 'character_id TEXT')
  // v3.9.11（任务书 P1-02）：情绪轨迹记录来源会话/事件序号，可回溯到对应轮次。
  ensureColumn(db, 'mood_history', 'source_session_id', 'source_session_id TEXT')
  ensureColumn(db, 'mood_history', 'source_seq', 'source_seq INTEGER')
  ensureColumn(db, 'memory_summary_versions', 'source_turn_ids', "source_turn_ids TEXT NOT NULL DEFAULT '[]'")
  ensureColumn(db, 'memory_summary_versions', 'source_algorithm', 'source_algorithm TEXT')
  // v3.9.20（任务书 P1-02）：人格自动变化记录来源会话/事件序号。
  ensureColumn(db, 'persona_changes', 'source_session_id', 'source_session_id TEXT')
  ensureColumn(db, 'persona_changes', 'source_seq', 'source_seq INTEGER')
  // v3.9.21（任务书 P1-02）：角色版本记录来源轮次与生成算法（llm / fallback）。
  ensureColumn(db, 'character_versions', 'evidence_turn_ids', "evidence_turn_ids TEXT NOT NULL DEFAULT '[]'")
  ensureColumn(db, 'character_versions', 'source_algorithm', 'source_algorithm TEXT')
  // v3.9.25（任务书 P1-02）：记录 LLM 生成来源的模型（缺失/规则来源保持 NULL，不伪造）。
  ensureColumn(db, 'memory_facts', 'source_model', 'source_model TEXT')
  ensureColumn(db, 'memory_fact_evidence', 'model', 'model TEXT')
  ensureColumn(db, 'memory_summary_versions', 'source_model', 'source_model TEXT')
  // v3.9.26（任务书 P1-03）：共享评估记录其评估时的正文哈希，内容变更后可识别陈旧评估。
  ensureColumn(db, 'shared_knowledge_assessments', 'assessed_content_hash', 'assessed_content_hash TEXT')
  // v3.9.27（任务书 P1-02）：角色版本的 LLM 来源模型名。
  ensureColumn(db, 'character_versions', 'source_model', 'source_model TEXT')
  // v3.9.30（任务书 P1-02）：认知档案版本事件记录来源 episode 与轮次 ids。
  ensureColumn(db, 'cognitive_profile_events', 'source_episode_id', 'source_episode_id TEXT')
  ensureColumn(db, 'cognitive_profile_events', 'source_turn_ids', "source_turn_ids TEXT NOT NULL DEFAULT '[]'")
  // v3.10.0（P0 人格隔离/来源）：角色版本记录更新前版本与相关 Episode ids。
  ensureColumn(db, 'character_versions', 'previous_version', 'previous_version INTEGER')
  ensureColumn(db, 'character_versions', 'evidence_episode_ids', "evidence_episode_ids TEXT NOT NULL DEFAULT '[]'")
  // v3.11.4（任务书 P1：自适应状态角色隔离）：学习归因/遗忘 misses 记录角色；词/特征权重用带角色前缀的 key。
  ensureColumn(db, 'recall_misses', 'character_id', 'character_id TEXT')
  ensureColumn(db, 'recall_item_stats', 'character_id', 'character_id TEXT')
  ensureColumn(db, 'memory_episodes', 'character_id', "character_id TEXT NOT NULL DEFAULT 'self'")
  ensureColumn(db, 'entities', 'character_id', "character_id TEXT NOT NULL DEFAULT 'self'")
  // v2.3.7（schema 12）：删除 v2.3.5 的中性 narrative 标记列（语义归 App 文游插件，brain 不再保留）。
  // 先删列再建索引：删列用 `ALTER TABLE … DROP COLUMN`（SQLite 3.35+；等价于重建表且保留数据/约束）。
  dropNarrativeColumns(db, meta.log)
  // v2.3.7（schema 13）：episode 存 felt 快照（JSON；旧库幂等补列）。
  ensureColumn(db, 'memory_episodes', 'felt', 'felt TEXT')
  // v2.3.5：schema 9 → 10 的一次性数据迁移（旧 global 事实按角色隔离、用户名迁到 U 层）。
  // 必须排在 v14 认知迁移之前：否则 v14 会把尚未归属的旧 global 事实收进隔离区，
  // 单角色老库的用户事实就会"消失"（v10 迁移的单角色连续性优先）。
  migrateCharacterSchema(db, meta.log)
  // v2.5.0（schema 14）：Phase 1 认知隔离迁移（认知空间 / 情绪人格归属 / 隔离区）。
  const cognitiveMigration = migrateCognitiveSchema(db, meta.log)
  // 摘要表补迁移必须幂等且不依赖版本号（旧 v14 快照里摘要仍是 side 主键）。
  ensureSummaryCharacter(db, meta.log)
  // 事实唯一键补 character_id（旧 v14 库的 UNIQUE 不含角色，会跨角色吞事实）。
  ensureFactCharacterUniqueness(db, meta.log)
  // Phase 2.1：实体别名 / 角色认知的幂等补迁移。
  migrateEntityPhase2(db, meta.log)
  // v3.3.4（复核 B5）：已迁移过的旧库也要把 migration 别名置信度补齐到 0.85，
  // 否则存量用户的别名会永久停留在 candidate。
  try {
    db.prepare(
      // 只回填迁移默认值 0.5，不覆盖人工降权后的其它置信度。
      "UPDATE entity_aliases SET confidence = 0.85 WHERE source = 'migration' AND ABS(confidence - 0.5) < 0.001",
    ).run()
  } catch {
    /* 旧库缺表时忽略（SCHEMA 会创建） */
  }
  // v3.9.0（任务书 P0-01 / P1-01）：Pending 与工作记忆按角色隔离（旧表重建 + 归属不明数据隔离）。
  migrateCollectorPendingV39(db, meta.log)
  migrateWmStateV39(db, meta.log)
  // 迁移失败时的兜底：保证下面的索引引用的列一定存在（旧代码仍按默认 self 工作）。
  ensureColumn(db, 'mood_history', 'character_id', "character_id TEXT NOT NULL DEFAULT 'self'")
  // 索引在补列之后创建：v2.3.5 的角色索引引用了上面才补出来的 `character_id`。
  applySql(db, INDEX_SQL)
  // v3.8.1（R-S1）：共享知识 (grant_id, 资源类型, 资源 id) 唯一；旧库先去重再建索引。
  ensureSharedKnowledgeUnique(db, meta.log)
  // v2.1.0：召回特征权重初始化（幂等；只补缺的行）。
  seedRecallFeatures(db)
  // 注意：历史 origin 清洗（migrateTurnOrigins）已挪到 `acquireDatabase` 里、旧 JSON 导入之后执行——
  // 旧 JSON 导入的轮次不带 origin，先清洗后导入会让它们在本进程内被当成 user 侧记忆。
  const existing = Number(getMeta(db, 'schema_version'))
  if (!Number.isFinite(existing) || existing <= 0) {
    writeMeta(db, 'schema_version', SCHEMA_VERSION)
    writeMeta(db, 'created_at', new Date().toISOString())
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
    meta.log?.('db-schema-created', { schemaVersion: SCHEMA_VERSION })
  } else if (existing < SCHEMA_VERSION) {
    if (cognitiveMigration === 'failed') {
      // v14 关键迁移失败：版本号停在旧值（下次打开重试），读取侧由 health/boundary fail-closed。
      meta.log?.('db-schema-pending', { from: existing, to: SCHEMA_VERSION })
    } else {
      db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
      writeMeta(db, 'schema_version', SCHEMA_VERSION)
      meta.log?.('db-schema-upgraded', { from: existing, to: SCHEMA_VERSION })
    }
  }
}

/** 初始化召回特征权重行（v2.1.0；供打开时与 reset 后重建调用）。 */export function seedRecallFeatures(db) {
  try {
    const statement = db.prepare(
      'INSERT OR IGNORE INTO recall_feature_weights(feature, weight, updated_at) VALUES(?, 1, ?)',
    )
    const at = new Date().toISOString()
    for (const feature of RECALL_FEATURES) statement.run(feature, at)
  } catch {
    // 建表失败时读取侧会按默认 1 兜底。
  }
}

/**
 * v2.3.5（心智回路 P0.5）：schema 9 → 10 的一次性数据迁移。
 *
 * 1. 旧的 `scope_kind='global'` 事实 → `scope_kind='character', scope_id='self'`
 *    （新语义：global 只留给 U 层白名单；历史 user 事实不再跨角色）；
 * 2. `meta.profile.user_name` → `user_profile(field='name', source='inferred')`（存在才迁）。
 *
 * 只在 `meta.schema_version` 为 1..9 时做一次；新库（无版本）与已迁移库跳过。
 * 失败不阻塞打开（记录日志，下次打开会重试，因为版本号还没写）。
 *
 * @returns {boolean} 是否真的做了迁移。
 */
function migrateCharacterSchema(db, log) {
  const existing = Number(getMeta(db, 'schema_version'))
  if (!Number.isFinite(existing) || existing <= 0 || existing >= 10) return false
  let globalFacts = 0
  let userName = null
  db.exec('BEGIN IMMEDIATE')
  try {
    // 旧行缺角色的一律归默认单角色 'self'（列默认已覆盖，这里兜底显式空串/NULL）。
    db.exec("UPDATE memory_facts SET character_id = 'self' WHERE character_id IS NULL OR character_id = ''")
    db.exec("UPDATE memory_turns SET character_id = 'self' WHERE character_id IS NULL OR character_id = ''")
    db.exec("UPDATE memory_episodes SET character_id = 'self' WHERE character_id IS NULL OR character_id = ''")
    db.exec("UPDATE entities SET character_id = 'self' WHERE character_id IS NULL OR character_id = ''")
    // global 事实 → 归属默认角色（新语义不再有"跨角色全局画像"）。
    const moved = db
      .prepare("UPDATE memory_facts SET scope_kind = 'character', scope_id = character_id WHERE scope_kind = 'global'")
      .run()
    globalFacts = Number(moved.changes) || 0
    // 旧用户名 → U 层 name（设备级、可共享；来源标记 inferred，需要用户确认才算 confirmed）。
    const metaName = getMeta(db, 'profile.user_name')
    if (typeof metaName === 'string' && metaName.trim().length > 0) {
      const exists = db.prepare("SELECT 1 AS ok FROM user_profile WHERE field = 'name'").get()
      if (exists === undefined) {
        db.prepare(
          `INSERT INTO user_profile(field, value, shareable, safety, pinned, confirmed, source, updated_at)
           VALUES('name', ?, 1, 0, 0, 0, 'inferred', ?)`,
        ).run(metaName.trim(), new Date().toISOString())
        userName = metaName.trim()
      }
    }
    db.exec('COMMIT')
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      /* 回滚失败保留原错误 */
    }
    log?.('schema-migrate-failed', { from: existing, message: error?.message ?? String(error) })
    return false
  }
  log?.('schema-migrated', { from: existing, to: 10, globalFacts, userName })
  return true
}

/**
 * v2.5.0（schema 13 → 14）：Phase 1 认知隔离的一次性迁移。
 *
 * 原则（对应架构文档 §2.1 / §14）：
 * 1. 已有明确 `character_id` 的行原样保留，不复制到其它角色；
 * 2. 旧情绪/人格行没有角色归属：**单角色部署**归默认角色 `'self'`（保持连续性），
 *    **多角色部署**全部进 `memory_quarantine`，不允许任何角色"继承"；
 * 3. 残留的 `global` 事实、空角色行进隔离区——宁可不可见，也不默认给所有角色看；
 * 4. `cognitive_spaces` 只做 1:1 权威映射，不把数据复制成多份。
 *
 * 幂等：靠列存在性 + `schema_version < 14` 判断；失败只记日志、不阻塞打开，
 * 但此时读取侧会 fail-closed（见 `src/boundary.js` 与 memory 服务）。
 *
 * @returns {boolean} 是否执行了迁移。
 */
function migrateCognitiveSchema(db, log) {
  const existing = Number(getMeta(db, 'schema_version'))
  if (!Number.isFinite(existing) || existing <= 0 || existing >= SCHEMA_VERSION) return 'skipped'

  const tableInfo = (table) => {
    try {
      return db.prepare(`PRAGMA table_info(${table})`).all()
    } catch {
      return []
    }
  }
  const tableExists = (table) => tableInfo(table).length > 0
  const hasColumn = (table, column) => tableInfo(table).some((row) => row.name === column)

  let characterCount = 0
  try {
    characterCount = Number(db.prepare('SELECT COUNT(*) AS c FROM characters').get()?.c) || 0
  } catch {
    characterCount = 0
  }
  let foreignBindings = 0
  try {
    foreignBindings =
      Number(
        db
          .prepare(
            "SELECT COUNT(*) AS c FROM session_character WHERE character_id IS NOT NULL AND character_id <> '' AND character_id <> 'self'",
          )
          .get()?.c,
      ) || 0
  } catch {
    foreignBindings = 0
  }
  const singleRole = characterCount <= 1 && foreignBindings === 0

  const summary = { singleRole, spaces: 0, mood: 0, moodHistory: 0, persona: 0, summaries: 0, quarantined: 0 }
  let quarantineSeq = 0
  const quarantineStatement = db.prepare(
    `INSERT INTO memory_quarantine(id, source_table, source_id, payload, reason, schema_from, created_at)
     VALUES(?, ?, ?, ?, ?, ?, ?)`,
  )
  const quarantine = (sourceTable, sourceId, payload, reason) => {
    try {
      quarantineSeq += 1
      const id = `q-${Date.now().toString(36)}-${quarantineSeq}-${Math.random().toString(36).slice(2, 6)}`
      quarantineStatement.run(
        id,
        sourceTable,
        sourceId === undefined || sourceId === null ? null : String(sourceId),
        JSON.stringify(payload),
        reason,
        existing,
        new Date().toISOString(),
      )
      summary.quarantined += 1
    } catch (error) {
      log?.('quarantine-failed', { table: sourceTable, id: sourceId, message: error?.message ?? String(error) })
    }
  }

  db.exec('BEGIN IMMEDIATE')
  try {
    // 1) 认知空间：characters + 默认角色（幂等；不复制任何记忆行）。
    const characterIds = new Set(['self'])
    for (const row of db.prepare('SELECT id FROM characters').all()) {
      if (typeof row.id === 'string' && row.id.length > 0) characterIds.add(row.id)
    }
    // 已有会话绑定但还没建角色卡的角色也要有空间（否则迁移后无处归属）。
    try {
      for (const row of db.prepare('SELECT DISTINCT character_id AS id FROM session_character').all()) {
        if (typeof row.id === 'string' && row.id.length > 0) characterIds.add(row.id)
      }
    } catch {
      /* 没有 session_character 表时忽略 */
    }
    const insertSpace = db.prepare(
      'INSERT OR IGNORE INTO cognitive_spaces(id, owner_character_id, memory_policy, created_at) VALUES(?, ?, ?, ?)',
    )
    const at = new Date().toISOString()
    for (const characterId of characterIds) {
      insertSpace.run(`space:${characterId}`, characterId, '{}', at)
      summary.spaces += 1
    }

    // 2) mood_state：旧表主键只有 side，必须重建才能按角色隔离。
    if (tableExists('mood_state') && !hasColumn('mood_state', 'character_id')) {
      db.exec('ALTER TABLE mood_state RENAME TO mood_state_legacy_v13')
      db.exec(`CREATE TABLE mood_state (
        character_id TEXT NOT NULL,
        side TEXT NOT NULL CHECK(side IN ('user','self')),
        name TEXT,
        status TEXT,
        valence REAL NOT NULL,
        affection REAL,
        energy REAL NOT NULL,
        updated_at TEXT,
        PRIMARY KEY(character_id, side)
      )`)
      if (singleRole) {
        db.exec(`INSERT INTO mood_state(character_id, side, name, status, valence, affection, energy, updated_at)
                 SELECT 'self', side, name, status, valence, affection, energy, updated_at FROM mood_state_legacy_v13`)
        summary.mood = Number(db.prepare('SELECT COUNT(*) AS c FROM mood_state').get()?.c) || 0
      } else {
        for (const row of db.prepare('SELECT * FROM mood_state_legacy_v13').all()) {
          quarantine('mood_state', row.side, row, 'unowned-multi-role')
        }
      }
      db.exec('DROP TABLE mood_state_legacy_v13')
    }

    // 3) mood_history：补列即可；多角色部署的旧轨迹进隔离区。
    if (tableExists('mood_history') && !hasColumn('mood_history', 'character_id')) {
      db.exec("ALTER TABLE mood_history ADD COLUMN character_id TEXT NOT NULL DEFAULT 'self'")
      if (singleRole) {
        db.exec("UPDATE mood_history SET character_id = 'self'")
      } else {
        for (const row of db.prepare('SELECT * FROM mood_history').all()) {
          quarantine('mood_history', row.id, row, 'unowned-multi-role')
        }
        db.exec('DELETE FROM mood_history')
      }
    }

    // 4) persona_traits / persona_baseline：同样按角色重建。
    const personaTables = [
      {
        table: 'persona_traits',
        ddl: `CREATE TABLE persona_traits (
          character_id TEXT NOT NULL,
          side TEXT NOT NULL CHECK(side IN ('user','self')),
          trait TEXT NOT NULL,
          value REAL NOT NULL,
          updated_at TEXT,
          PRIMARY KEY(character_id, side, trait)
        )`,
        columns: 'side, trait, value, updated_at',
        select: "'self', side, trait, value, updated_at",
      },
      {
        table: 'persona_baseline',
        ddl: `CREATE TABLE persona_baseline (
          character_id TEXT NOT NULL,
          side TEXT NOT NULL CHECK(side IN ('user','self')),
          trait TEXT NOT NULL,
          value REAL NOT NULL,
          PRIMARY KEY(character_id, side, trait)
        )`,
        columns: 'side, trait, value',
        select: "'self', side, trait, value",
      },
    ]
    for (const spec of personaTables) {
      if (!tableExists(spec.table) || hasColumn(spec.table, 'character_id')) continue
      db.exec(`ALTER TABLE ${spec.table} RENAME TO ${spec.table}_legacy_v13`)
      db.exec(spec.ddl)
      if (singleRole) {
        db.exec(
          `INSERT INTO ${spec.table}(character_id, ${spec.columns}) SELECT ${spec.select} FROM ${spec.table}_legacy_v13`,
        )
        summary.persona += Number(db.prepare(`SELECT COUNT(*) AS c FROM ${spec.table}`).get()?.c) || 0
      } else {
        for (const row of db.prepare(`SELECT * FROM ${spec.table}_legacy_v13`).all()) {
          quarantine(spec.table, `${row.side}:${row.trait}`, row, 'unowned-multi-role')
        }
      }
      db.exec(`DROP TABLE ${spec.table}_legacy_v13`)
    }

    // 5) 残留 global 事实 / 空角色行 → 隔离区，绝不让默认角色"继承"。
    if (tableExists('memory_facts') && hasColumn('memory_facts', 'character_id')) {
      const scopeColumn = hasColumn('memory_facts', 'scope_kind')
      const where = scopeColumn
        ? "scope_kind = 'global' OR character_id IS NULL OR character_id = ''"
        : "character_id IS NULL OR character_id = ''"
      for (const row of db.prepare(`SELECT * FROM memory_facts WHERE ${where}`).all()) {
        quarantine('memory_facts', row.id, row, scopeColumn && row.scope_kind === 'global' ? 'unowned-global' : 'missing-character')
      }
      db.exec(`DELETE FROM memory_facts WHERE ${where}`)
    }
    for (const table of ['memory_turns', 'memory_episodes', 'entities']) {
      if (!tableExists(table) || !hasColumn(table, 'character_id')) continue
      for (const row of db.prepare(`SELECT * FROM ${table} WHERE character_id IS NULL OR character_id = ''`).all()) {
        quarantine(table, row.id, row, 'missing-character')
      }
      db.exec(`DELETE FROM ${table} WHERE character_id IS NULL OR character_id = ''`)
    }

    db.exec('COMMIT')
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      /* 回滚失败保留原错误 */
    }
    log?.('schema-migrate-failed', {
      from: existing,
      to: SCHEMA_VERSION,
      step: 'cognitive',
      message: error?.message ?? String(error),
    })
    // 记下失败：版本号不前进，下次打开重试；健康面据此显示 degraded（fail-closed）。
    try {
      writeMeta(db, 'schema_migration_failed', String(SCHEMA_VERSION))
    } catch {
      /* 标记失败也不阻塞打开 */
    }
    return 'failed'
  }
  try {
    db.prepare("DELETE FROM meta WHERE key = 'schema_migration_failed'").run()
  } catch {
    /* 清理失败不影响迁移成功 */
  }
  log?.('schema-migrated', { from: existing, to: SCHEMA_VERSION, ...summary })
  return 'done'
}

/**
 * v2.5.0（验收修订）：`memory_summaries` 角色归属的**幂等补迁移**。
 *
 * 旧 v14 快照里摘要表仍是 `side` 主键（没有角色列）。这里不依赖 `schema_version`，
 * 每次打开都检查列是否存在：缺列就重建——单角色部署归 `self`，多角色部署进隔离区。
 */
function ensureSummaryCharacter(db, log) {
  let columns
  try {
    columns = db.prepare('PRAGMA table_info(memory_summaries)').all()
  } catch {
    return false
  }
  if (!Array.isArray(columns) || columns.length === 0) return false
  if (columns.some((row) => row.name === 'character_id')) return false

  let characterCount = 0
  try {
    characterCount = Number(db.prepare('SELECT COUNT(*) AS c FROM characters').get()?.c) || 0
  } catch {
    characterCount = 0
  }
  let foreignBindings = 0
  try {
    foreignBindings =
      Number(
        db
          .prepare(
            "SELECT COUNT(*) AS c FROM session_character WHERE character_id IS NOT NULL AND character_id <> '' AND character_id <> 'self'",
          )
          .get()?.c,
      ) || 0
  } catch {
    foreignBindings = 0
  }
  const singleRole = characterCount <= 1 && foreignBindings === 0

  db.exec('BEGIN IMMEDIATE')
  try {
    db.exec('DROP TABLE IF EXISTS memory_summaries_legacy_v13')
    db.exec('ALTER TABLE memory_summaries RENAME TO memory_summaries_legacy_v13')
    db.exec(`CREATE TABLE memory_summaries (
      character_id TEXT NOT NULL,
      side TEXT NOT NULL CHECK(side IN ('user','self')),
      summary TEXT NOT NULL DEFAULT '',
      chars INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT,
      PRIMARY KEY(character_id, side)
    )`)
    if (singleRole) {
      db.exec(`INSERT INTO memory_summaries(character_id, side, summary, chars, updated_at)
               SELECT 'self', side, summary, chars, updated_at FROM memory_summaries_legacy_v13`)
    } else {
      const insert = db.prepare(
        `INSERT INTO memory_quarantine(id, source_table, source_id, payload, reason, schema_from, created_at)
         VALUES(?, 'memory_summaries', ?, ?, 'unowned-multi-role', ?, ?)`,
      )
      let seq = 0
      for (const row of db.prepare('SELECT * FROM memory_summaries_legacy_v13').all()) {
        seq += 1
        insert.run(
          `q-${Date.now().toString(36)}-s${seq}-${Math.random().toString(36).slice(2, 6)}`,
          row.side,
          JSON.stringify(row),
          SCHEMA_VERSION,
          new Date().toISOString(),
        )
      }
    }
    db.exec('DROP TABLE memory_summaries_legacy_v13')
    db.exec('COMMIT')
    log?.('summary-ownership-migrated', { singleRole })
    return true
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      /* 回滚失败保留原错误 */
    }
    log?.('summary-ownership-migrate-failed', { message: error?.message ?? String(error) })
    return false
  }
}

/**
 * v2.5.1（P1-1）：`memory_facts` 唯一键补 `character_id`。
 *
 * 旧约束 `UNIQUE(side, scope_kind, scope_id, norm)` 不含角色：A 与 B 写同一条事实时，
 * 第二条会被 `INSERT OR IGNORE` 静默忽略（跨角色唯一冲突）。这里重建表为
 * `UNIQUE(character_id, side, scope_kind, scope_id, norm)`。
 *
 * 幂等：检查 `sqlite_master` 里的建表 SQL；空角色行进隔离区，不复制。
 */
function ensureFactCharacterUniqueness(db, log) {
  let table
  try {
    table = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'memory_facts'").get()
  } catch {
    return false
  }
  if (table === undefined || typeof table.sql !== 'string') return false
  if (/UNIQUE\s*\(\s*character_id\s*,/iu.test(table.sql)) return false

  db.exec('BEGIN IMMEDIATE')
  try {
    db.exec('DROP TABLE IF EXISTS memory_facts_legacy_v14')
    db.exec('ALTER TABLE memory_facts RENAME TO memory_facts_legacy_v14')
    db.exec(MEMORY_FACTS_SQL)
    // 空角色行进隔离区，绝不默认归某个角色。
    const insertQuarantine = db.prepare(
      `INSERT INTO memory_quarantine(id, source_table, source_id, payload, reason, schema_from, created_at)
       VALUES(?, 'memory_facts', ?, ?, 'missing-character', ?, ?)`,
    )
    for (const row of db
      .prepare("SELECT * FROM memory_facts_legacy_v14 WHERE character_id IS NULL OR character_id = ''")
      .all()) {
      insertQuarantine.run(
        `q-${Date.now().toString(36)}-f-${Math.random().toString(36).slice(2, 6)}`,
        row.id,
        JSON.stringify(row),
        SCHEMA_VERSION,
        new Date().toISOString(),
      )
    }
    db.exec(`INSERT INTO memory_facts(
        id, side, text, norm, kind, weight, hits, created_at, last_seen_at,
        scope_kind, scope_id, source_session, source_kind, n_plus, n_minus, character_id)
      SELECT id, side, text, norm, kind, weight, hits, created_at, last_seen_at,
        scope_kind, scope_id, source_session, source_kind, n_plus, n_minus, character_id
        FROM memory_facts_legacy_v14
       WHERE character_id IS NOT NULL AND character_id <> ''`)
    db.exec('DROP TABLE memory_facts_legacy_v14')
    db.exec('COMMIT')
    log?.('facts-character-unique-migrated', {})
    return true
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      /* 回滚失败保留原错误 */
    }
    log?.('facts-character-unique-migrate-failed', { message: error?.message ?? String(error) })
    return false
  }
}

/**
 * v2.6.0（Phase 2.1）：实体别名与角色认知的幂等补迁移。
 *
 * - `entities.aliases`（逗号文本）→ `entity_aliases`（结构化、带类型/来源/置信度）；
 * - 每个既有实体 → `character_entity_knowledge`（known，首次/最近观察时间取自实体时间）；
 * - 用 `meta.entity_phase2_migrated` 标记只跑一次；插入全部 `INSERT OR IGNORE`，可安全重试。
 *
 * 不改变任何实体的 `character_id`：别名与认知都归属于实体已有的角色。
 */
function migrateEntityPhase2(db, log) {
  try {
    const names = new Set(
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('entities','entity_aliases','character_entity_knowledge')",
        )
        .all()
        .map((row) => row.name),
    )
    if (!names.has('entities') || !names.has('entity_aliases') || !names.has('character_entity_knowledge')) return false
  } catch {
    return false
  }
  if (getMeta(db, 'entity_phase2_migrated') === '1') return false

  const at = new Date().toISOString()
  const selectEntities = db.prepare('SELECT id, character_id, aliases, created_at, updated_at FROM entities')
  const insertKnowledge = db.prepare(
    `INSERT OR IGNORE INTO character_entity_knowledge(
       character_id, entity_id, knowledge_status, first_observed_at, last_observed_at, confidence, private_summary, updated_at)
     VALUES(?, ?, 'known', ?, ?, 0.6, '', ?)`,
  )
  const insertAlias = db.prepare(
    `INSERT OR IGNORE INTO entity_aliases(
       id, character_id, entity_id, alias_text, alias_norm, alias_type, source, confidence, created_at)
     VALUES(?, ?, ?, ?, ?, 'reference', 'migration', 0.85, ?)`,
  )
  let aliases = 0
  let knowledge = 0
  db.exec('BEGIN IMMEDIATE')
  try {
    for (const row of selectEntities.all()) {
      const characterId = typeof row.character_id === 'string' ? row.character_id.trim() : ''
      if (characterId.length === 0) continue
      const observedAt = typeof row.created_at === 'string' ? row.created_at : at
      const lastAt = typeof row.updated_at === 'string' && row.updated_at.length > 0 ? row.updated_at : observedAt
      knowledge += Number(insertKnowledge.run(characterId, row.id, observedAt, lastAt, at).changes) || 0
      for (const piece of String(row.aliases ?? '').split(/[,，;；]/u)) {
        const text = piece.trim()
        if (text.length < 2) continue
        const norm = normalizeEntityAlias(text)
        if (norm.length < 2) continue
        aliases +=
          Number(
            insertAlias.run(
              `ea-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
              characterId,
              row.id,
              text,
              norm,
              at,
            ).changes,
          ) || 0
      }
    }
    writeMeta(db, 'entity_phase2_migrated', '1')
    db.exec('COMMIT')
    log?.('entity-phase2-migrated', { aliases, knowledge })
    return true
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      /* 回滚失败保留原错误 */
    }
    log?.('entity-phase2-migrate-failed', { message: error?.message ?? String(error) })
    return false
  }
}

/**
 * v2.3.7（schema 12）：删除 v2.3.5 的**中性** narrative 标记列。
 *
 * 背景：`DESIGN-wenyou-boundary.md` §4 决定 brain 不再保留叙事标记（语义归 App 侧文游插件）。
 * 删列用 `ALTER TABLE … DROP COLUMN`（SQLite 3.35+）：它会保留全部数据、其它列、UNIQUE 约束，
 * 等价于重建表；配合幂等检查，重复打开不会出错。失败只记日志、不阻塞打开（版本号照写，
 * 下次打开会再试——列还在也不影响旧代码，因为新代码完全不读它）。
 *
 * 删除目标：`memory_turns.narrative`、`memory_facts.narrative`、`memory_episodes.narrative`、
 * `session_character.narrative_level`。
 *
 * @returns {boolean} 是否真的删了至少一列。
 */
function dropNarrativeColumns(db, log) {
  const targets = [
    ['memory_turns', 'narrative'],
    ['memory_facts', 'narrative'],
    ['memory_episodes', 'narrative'],
    ['session_character', 'narrative_level'],
  ]
  const dropped = []
  db.exec('BEGIN IMMEDIATE')
  try {
    for (const [table, column] of targets) {
      let columns
      try {
        columns = db.prepare(`PRAGMA table_info(${table})`).all()
      } catch {
        continue
      }
      if (!Array.isArray(columns) || columns.length === 0) continue
      if (!columns.some((item) => item.name === column)) continue
      db.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`)
      dropped.push(`${table}.${column}`)
    }
    db.exec('COMMIT')
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      /* 回滚失败保留原错误 */
    }
    log?.('schema-migrate-failed', { from: 10, to: 12, step: 'drop-narrative', dropped, message: error?.message ?? String(error) })
    return false
  }
  if (dropped.length > 0) log?.('schema-migrated', { from: 10, to: 12, dropped })
  return dropped.length > 0
}

/**
 * v2.3.2：把 v6 的 `memory_facts` 迁移到带作用域的新表。
 *
 * 旧库的唯一键是 `UNIQUE(side, norm)`，新库是 `UNIQUE(side, scope_kind, scope_id, norm)`——
 * SQLite 不支持改约束，只能「改名旧表 → 建新表 → 拷贝 → 删旧表」。
 * 旧事实没有来源信息，一律按 `scope_kind = 'global'` 处理（跨会话仍可见，行为不比 v2.3.1 差；
 * 新写入的事实才会按会话/对象隔离）。
 *
 * @returns {boolean} 是否真的做了迁移（新库/已迁移返回 false）。
 */
function migrateFactScope(db, log) {
  try {
    const columns = db.prepare('PRAGMA table_info(memory_facts)').all()
    if (!Array.isArray(columns) || columns.length === 0) return false
    if (columns.some((column) => column.name === 'scope_kind')) {
      // 上次迁移中断留下的中间表：清掉，避免旧数据一直占空间。
      try {
        db.exec('DROP TABLE IF EXISTS memory_facts_v6')
      } catch {
        /* 忽略 */
      }
      return false
    }
    db.exec('BEGIN IMMEDIATE')
    try {
      db.exec('DROP TABLE IF EXISTS memory_facts_v6')
      db.exec('ALTER TABLE memory_facts RENAME TO memory_facts_v6')
      db.exec(MEMORY_FACTS_SQL)
      db.exec(
        `INSERT INTO memory_facts(id, side, text, norm, kind, weight, hits, created_at, last_seen_at, scope_kind, scope_id, source_session, character_id)
         SELECT id, side, text, norm, kind, weight, hits, created_at, last_seen_at, 'global', '', NULL, 'self'
           FROM memory_facts_v6`,
      )
      const moved = Number(db.prepare('SELECT COUNT(*) AS c FROM memory_facts').get()?.c) || 0
      db.exec('DROP TABLE memory_facts_v6')
      db.exec('COMMIT')
      log?.('facts-scope-migrated', { facts: moved, note: '旧事实按 global 处理' })
      return true
    } catch (error) {
      try {
        db.exec('ROLLBACK')
      } catch {
        /* 回滚失败保留原错误 */
      }
      throw error
    }
  } catch (error) {
    // 迁移失败不阻塞打开：旧表结构仍可读（读取侧会按缺列兜底成 global）。
    log?.('facts-scope-migrate-failed', { message: error?.message ?? String(error) })
    return false
  }
}

/**
 * v2.1.0/v2.3.1 历史清洗：给 `memory_turns.origin` 为空的行按内容判定 user/system。
 * system 行从此不参与 user 侧召回 / 事实抽取。
 *
 * v2.3.1 起**不再把 system 文本复制进 `memory_events`**：`includeSystemEvents` 默认 false，
 * 迁移也不该绕过"只隔离不存"的承诺；原文仍完整留在 `memory_turns`。
 *
 * 只处理 origin 为空的行，幂等。必须在 `migrateLegacyJson` **之后**执行（见 acquireDatabase）。
 */
function migrateTurnOrigins(db, log) {
  let scanned = 0
  let system = 0
  let user = 0
  try {
    const rows = db
      .prepare("SELECT id, user_text FROM memory_turns WHERE origin IS NULL OR origin = ''")
      .all()
    if (rows.length === 0) return { scanned: 0, system: 0, user: 0 }
    const update = db.prepare('UPDATE memory_turns SET origin = ? WHERE id = ?')
    db.exec('BEGIN IMMEDIATE')
    try {
      for (const row of rows) {
        scanned += 1
        const origin = classifyTextOrigin(row.user_text)
        update.run(origin, row.id)
        if (origin === 'system') {
          system += 1
        } else {
          user += 1
        }
      }
      db.exec('COMMIT')
    } catch (error) {
      try {
        db.exec('ROLLBACK')
      } catch {
        /* 回滚失败保留原错误 */
      }
      throw error
    }
    log?.('turns-origin-migrated', { scanned, user, system })
    return { scanned, system, user }
  } catch {
    // 清洗失败不阻塞打开：读取侧仍会用 origin 兜底（NULL 按 user 处理）。
    return { scanned, system, user }
  }
}

/** 表缺列时补列（幂等；SQLite 的 ALTER TABLE ADD COLUMN 支持带默认值）。 */
function ensureColumn(db, table, column, ddl) {
  try {
    const columns = db.prepare(`PRAGMA table_info(${table})`).all()
    if (Array.isArray(columns) && columns.some((row) => row.name === column)) return false
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`)
    return true
  } catch {
    // 补列失败不阻塞打开：读取侧对缺列做了兜底（rowToTurn 默认 0）。
    return false
  }
}

/** 设置连接级 PRAGMA。 */
/**
 * v3.9.0（任务书 P0-01）：collector_pending 的主键加入 character_id。
 *
 * 旧表只有 (session_id, layer) 一个槽位，切换角色会互相覆盖。重建为
 * (session_id, layer, character_id)；旧行归属在首次接收时没有记录，不能拿当前绑定去猜，
 * 因此统一落 character_id=''（未认领，不会被任何角色配对）——原文保留不删。
 */
function migrateCollectorPendingV39(db, log) {
  try {
    const columns = db.prepare('PRAGMA table_info(collector_pending)').all().map((row) => row.name)
    if (columns.includes('character_id')) return false
    db.exec('BEGIN IMMEDIATE')
    try {
      db.exec('DROP TABLE IF EXISTS collector_pending_v38')
      db.exec('ALTER TABLE collector_pending RENAME TO collector_pending_v38')
      db.exec(`CREATE TABLE collector_pending (
         session_id TEXT NOT NULL,
         layer TEXT NOT NULL,
         character_id TEXT NOT NULL DEFAULT '',
         user_text TEXT NOT NULL,
         seq INTEGER NOT NULL,
         at TEXT,
         PRIMARY KEY(session_id, layer, character_id)
       )`)
      const legacy = db
        .prepare('SELECT session_id, layer, user_text, seq, at FROM collector_pending_v38')
        .all()
      const insert = db.prepare(
        "INSERT INTO collector_pending(session_id, layer, character_id, user_text, seq, at) VALUES(?, ?, '', ?, ?, ?)",
      )
      for (const row of legacy) insert.run(row.session_id, row.layer, row.user_text, row.seq, row.at ?? null)
      db.exec('DROP TABLE collector_pending_v38')
      db.exec('COMMIT')
      log?.('collector-pending-owner-migrated', { unownedPreserved: legacy.length })
      return true
    } catch (error) {
      try {
        db.exec('ROLLBACK')
      } catch {
        /* 回滚失败保留原错误 */
      }
      throw error
    }
  } catch (error) {
    log?.('collector-pending-owner-migrate-failed', { message: error?.message ?? String(error) })
    return false
  }
}

/**
 * v3.9.0（任务书 P1-01）：wm_state 主键从 session_id 改为
 * (session_id, kind, character_id)。旧行按焦点里的实体归属反推角色；推不出唯一角色
 * 的整行进隔离区（不删除、不猜角色），可回退重新构建焦点。
 */
function migrateWmStateV39(db, log) {
  try {
    const columns = db.prepare('PRAGMA table_info(wm_state)').all().map((row) => row.name)
    if (columns.includes('character_id')) return false
    db.exec('BEGIN IMMEDIATE')
    try {
      const legacy = db.prepare('SELECT rowid AS row_id, * FROM wm_state').all()
      db.exec('ALTER TABLE wm_state RENAME TO wm_state_v38')
      db.exec(`CREATE TABLE wm_state (
         session_id TEXT NOT NULL,
         kind TEXT NOT NULL DEFAULT 'entity',
         character_id TEXT NOT NULL DEFAULT 'self',
         data TEXT NOT NULL DEFAULT '{}',
         updated_at TEXT NOT NULL,
         PRIMARY KEY(session_id, kind, character_id)
       )`)
      const insertFocus = db.prepare(
        'INSERT INTO wm_state(session_id, kind, character_id, data, updated_at) VALUES(?, ?, ?, ?, ?)',
      )
      const insertQuarantine = db.prepare(
        `INSERT OR IGNORE INTO memory_quarantine(id, source_table, source_id, payload, reason, schema_from, created_at)
         VALUES(?, 'wm_state', ?, ?, 'wm-state-unknown-owner', ?, ?)`,
      )
      const selectEntityCharacter = db.prepare('SELECT character_id FROM entities WHERE id = ?')
      let quarantined = 0
      for (const row of legacy) {
        let parsed = null
        try {
          parsed = JSON.parse(row.data ?? '{}')
        } catch {
          parsed = null
        }
        const ids = Array.isArray(parsed?.ids) ? parsed.ids : []
        const owners = new Set()
        for (const id of ids) {
          const found = selectEntityCharacter.get(id)
          if (found && typeof found.character_id === 'string' && found.character_id.length > 0) {
            owners.add(found.character_id)
          }
        }
        if (owners.size === 1) {
          insertFocus.run(row.session_id, row.kind ?? 'entity', [...owners][0], row.data ?? '{}', row.updated_at)
        } else {
          insertQuarantine.run(
            `q-wmstate-v39-${row.row_id}`,
            `${row.session_id}:${row.kind ?? 'entity'}`,
            JSON.stringify(row),
            SCHEMA_VERSION,
            new Date().toISOString(),
          )
          quarantined += 1
        }
      }
      db.exec('DROP TABLE wm_state_v38')
      db.exec('COMMIT')
      log?.('wm-state-owner-migrated', { migrated: legacy.length - quarantined, quarantined })
      return true
    } catch (error) {
      try {
        db.exec('ROLLBACK')
      } catch {
        /* 回滚失败保留原错误 */
      }
      throw error
    }
  } catch (error) {
    log?.('wm-state-owner-migrate-failed', { message: error?.message ?? String(error) })
    return false
  }
}

function applyPragmas(db) {
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA synchronous = NORMAL')
  db.exec('PRAGMA busy_timeout = 5000')
  db.exec('PRAGMA foreign_keys = ON')
}

/** 把旧 JSON 的一个轮次数组导入 DB（按 id / session+seq 去重）。 */
function importTurns(db, turns) {
  let imported = 0
  const statement = db.prepare(
    `INSERT OR IGNORE INTO memory_turns(id, session_id, seq, at, user_text, assistant_text, mood, provider, model, character_id)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, 'self')`,
  )
  for (const turn of Array.isArray(turns) ? turns : []) {
    if (turn === null || typeof turn !== 'object' || typeof turn.user !== 'string' || typeof turn.assistant !== 'string') {
      continue
    }
    const result = statement.run(
      typeof turn.id === 'string' ? turn.id : `turn-import-${imported}-${Date.now()}`,
      typeof turn.sessionId === 'string' ? turn.sessionId : null,
      Number.isFinite(turn.seq) ? turn.seq : null,
      typeof turn.at === 'string' ? turn.at : new Date().toISOString(),
      turn.user,
      turn.assistant,
      typeof turn.mood === 'string' ? turn.mood : null,
      typeof turn.provider === 'string' ? turn.provider : null,
      typeof turn.model === 'string' ? turn.model : null,
    )
    imported += Number(result.changes) || 0
  }
  return imported
}

/** 把旧 JSON 的一侧事实导入 DB（v2.3.5：按默认角色 'self' + 角色作用域去重）。 */
function importFacts(db, facts) {
  let imported = 0
  const statement = db.prepare(
    `INSERT OR IGNORE INTO memory_facts(id, side, text, norm, kind, weight, hits, created_at, last_seen_at, scope_kind, scope_id, source_session, character_id)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, 'character', 'self', NULL, 'self')`,
  )
  for (const side of ['user', 'self']) {
    for (const fact of Array.isArray(facts?.[side]) ? facts[side] : []) {
      if (fact === null || typeof fact !== 'object' || typeof fact.text !== 'string' || fact.text.trim().length === 0) {
        continue
      }
      const norm = normalizeForDb(fact.text)
      const result = statement.run(
        typeof fact.id === 'string' ? fact.id : `fact-import-${side}-${imported}-${Date.now()}`,
        side,
        fact.text.trim(),
        norm,
        typeof fact.kind === 'string' ? fact.kind : 'other',
        Number.isFinite(fact.weight) ? fact.weight : 0.5,
        Number.isFinite(fact.hits) ? Math.round(fact.hits) : 1,
        typeof fact.createdAt === 'string' ? fact.createdAt : new Date().toISOString(),
        typeof fact.lastSeenAt === 'string' ? fact.lastSeenAt : new Date().toISOString(),
      )
      imported += Number(result.changes) || 0
    }
  }
  return imported
}

/** 与 memory 层一致的归一化（用于 norm 唯一键）。 */
export function normalizeForDb(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]/gu, '')
    .trim()
}

/**
 * 把同目录 v1.0.0 的 JSON 数据导入 DB（幂等），成功后把文件改名。
 * @returns {{files: string[], imported: Record<string, number>}}
 */
export function migrateLegacyJson(handle, dataDir, log) {
  if (typeof dataDir !== 'string' || dataDir.length === 0) return { files: [], imported: {} }
  const present = LEGACY_FILES.filter((name) => fs.existsSync(path.join(dataDir, name)))
  if (present.length === 0) return { files: [], imported: {} }

  const imported = { turns: 0, facts: 0, summaries: 0, mood: 0, moodHistory: 0, persona: 0, collector: 0 }
  const db = handle.db
  const stamp = stampNow()

  runTransaction(handle, () => {
    for (const name of present) {
      const file = path.join(dataDir, name)
      const data = readJsonFile(file)
      if (data === null || typeof data !== 'object' || Array.isArray(data)) continue

      if (name === 'memory.json') {
        imported.turns += importTurns(db, data.turns)
        imported.facts += importFacts(db, data.facts ?? {})
        for (const side of ['user', 'self']) {
          const text = data.summaries?.[side]
          if (typeof text === 'string' && text.trim().length > 0) {
            const result = db
              .prepare(
                `INSERT OR IGNORE INTO memory_summaries(character_id, side, summary, chars, updated_at) VALUES('self', ?, ?, ?, ?)`,
              )
              .run(side, text.trim(), text.trim().length, data.summaryUpdatedAt?.[side] ?? null)
            imported.summaries += Number(result.changes) || 0
          }
        }
        if (typeof data.profile?.userName === 'string' && data.profile.userName.length > 0) {
          setMeta(handle, 'profile.user_name', data.profile.userName)
        }
        for (const [sessionId, seq] of Object.entries(data.lastSeq ?? {})) {
          if (Number.isFinite(seq)) {
            db.prepare(
              `INSERT INTO collector_state(session_id, layer, last_seq, updated_at) VALUES(?, 'memory', ?, ?)
               ON CONFLICT(session_id, layer) DO UPDATE SET last_seq = MAX(last_seq, excluded.last_seq), updated_at = excluded.updated_at`,
            ).run(sessionId, seq, new Date().toISOString())
            imported.collector += 1
          }
        }
        if (data.collect?.turnsSinceExtract) setMeta(handle, 'memory.turns_since_extract', data.collect.turnsSinceExtract)
        if (data.collect?.turnsSinceSummary) setMeta(handle, 'memory.turns_since_summary', data.collect.turnsSinceSummary)
      }

      if (name === 'mood.json') {
        const seed = (side) => {
          const value = data[side]
          if (value === null || typeof value !== 'object') return
          const result = db
            .prepare(
              `INSERT OR IGNORE INTO mood_state(character_id, side, name, status, valence, affection, energy, updated_at)
               VALUES('self', ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
              side,
              typeof value.name === 'string' ? value.name : null,
              typeof value.status === 'string' ? value.status : null,
              Number.isFinite(value.valence) ? value.valence : 0.55,
              Number.isFinite(value.affection) ? value.affection : null,
              Number.isFinite(value.energy) ? value.energy : 0.6,
              typeof value.updatedAt === 'string' ? value.updatedAt : new Date().toISOString(),
            )
          imported.mood += Number(result.changes) || 0
          // 历史只在目标侧为空时导入，保证幂等且不覆盖新数据。
          const history = Array.isArray(data.history?.[side]) ? data.history[side] : []
          const exists = db.prepare('SELECT COUNT(*) AS count FROM mood_history WHERE side = ?').get(side)
          if (Number(exists?.count) === 0) {
            for (const entry of history) {
              if (entry === null || typeof entry !== 'object') continue
              db.prepare(
                `INSERT INTO mood_history(character_id, side, at, name, valence, affection, energy, reason) VALUES('self', ?, ?, ?, ?, ?, ?, ?)`,
              ).run(
                side,
                typeof entry.at === 'string' ? entry.at : new Date().toISOString(),
                typeof entry.name === 'string' ? entry.name : null,
                Number.isFinite(entry.valence) ? entry.valence : 0.5,
                Number.isFinite(entry.affection) ? entry.affection : null,
                Number.isFinite(entry.energy) ? entry.energy : 0.5,
                typeof entry.reason === 'string' ? entry.reason : null,
              )
              imported.moodHistory += 1
            }
          }
        }
        seed('user')
        seed('self')
        for (const [sessionId, seq] of Object.entries(data.lastSeq ?? {})) {
          if (Number.isFinite(seq)) {
            db.prepare(
              `INSERT INTO collector_state(session_id, layer, last_seq, updated_at) VALUES(?, 'mood', ?, ?)
               ON CONFLICT(session_id, layer) DO UPDATE SET last_seq = MAX(last_seq, excluded.last_seq), updated_at = excluded.updated_at`,
            ).run(sessionId, seq, new Date().toISOString())
          }
        }
      }

      if (name === 'persona.json') {
        for (const side of ['user', 'self']) {
          for (const [trait, value] of Object.entries(data.traits?.[side] ?? {})) {
            if (!Number.isFinite(value)) continue
            const result = db
              .prepare(
                `INSERT OR IGNORE INTO persona_traits(character_id, side, trait, value, updated_at) VALUES('self', ?, ?, ?, ?)`,
              )
              .run(side, trait, value, data.updatedAt?.[side] ?? null)
            imported.persona += Number(result.changes) || 0
          }
          for (const [trait, value] of Object.entries(data.baseline?.[side] ?? {})) {
            if (!Number.isFinite(value)) continue
            db.prepare("INSERT OR IGNORE INTO persona_baseline(character_id, side, trait, value) VALUES('self', ?, ?, ?)").run(
              side,
              trait,
              value,
            )
          }
          if (typeof data.updatedAt?.[side] === 'string') {
            setMeta(handle, `persona.updated_at.${side}`, data.updatedAt[side])
          }
        }
        for (const [sessionId, seq] of Object.entries(data.lastSeq ?? {})) {
          if (Number.isFinite(seq)) {
            db.prepare(
              `INSERT INTO collector_state(session_id, layer, last_seq, updated_at) VALUES(?, 'persona', ?, ?)
               ON CONFLICT(session_id, layer) DO UPDATE SET last_seq = MAX(last_seq, excluded.last_seq), updated_at = excluded.updated_at`,
            ).run(sessionId, seq, new Date().toISOString())
          }
        }
      }

      if (name === 'state.json') {
        if (Number.isFinite(data.exchanges)) setMeta(handle, 'legacy.exchanges', data.exchanges)
        if (typeof data.lastTurnAt === 'string') setMeta(handle, 'legacy.last_turn_at', data.lastTurnAt)
        for (const [sessionId, seq] of Object.entries(data.lastSeq ?? {})) {
          if (Number.isFinite(seq)) {
            db.prepare(
              `INSERT INTO collector_state(session_id, layer, last_seq, updated_at) VALUES(?, 'memory', ?, ?)
               ON CONFLICT(session_id, layer) DO UPDATE SET last_seq = MAX(last_seq, excluded.last_seq), updated_at = excluded.updated_at`,
            ).run(sessionId, seq, new Date().toISOString())
          }
        }
      }
    }
  })

  // 导入成功后改名（即使部分行为 0，也说明该文件处理过；改名避免重复导入）。
  const renamed = []
  for (const name of present) {
    const file = path.join(dataDir, name)
    const target = `${file}.imported-${stamp}`
    try {
      fs.renameSync(file, target)
      renamed.push(target)
    } catch {
      /* 改名失败不影响 DB 数据 */
    }
  }
  log?.('db-migrated', { files: present, renamed: renamed.length, imported, schemaVersion: SCHEMA_VERSION })
  return { files: present, imported }
}

/**
 * 获取（或创建）数据库连接。
 * @param {object} options 依赖。
 * @param {string} options.dbFile 数据库文件绝对路径。
 * @param {string} [options.dataDir] 同目录旧 JSON 所在目录（用于迁移）。
 * @param {(event: string, data?: Record<string, unknown>) => void} [options.log] 日志。
 * @returns {object} 连接句柄（须调用 release()）。
 */
export function acquireDatabase({ dbFile, dataDir, log }) {
  const key = path.resolve(dbFile)
  let handle = handles.get(key)
  if (handle !== undefined) {
    handle.refs += 1
    return handle
  }

  fs.mkdirSync(path.dirname(key), { recursive: true })
  const db = new DatabaseSync(key)
  applyPragmas(db)

  handle = {
    db,
    dbFile: key,
    dataDir: dataDir ?? path.dirname(key),
    refs: 1,
    closed: false,
    statements: new Map(),
    inTransaction: false,
    log,
    /** 预处理语句缓存。 */
    prepare(sql) {
      let statement = handle.statements.get(sql)
      if (statement === undefined) {
        statement = db.prepare(sql)
        handle.statements.set(sql, statement)
      }
      return statement
    },
    /** 事务包装；嵌套调用直接加入外层事务。 */
    transaction(fn) {
      return runTransaction(handle, fn)
    },
    /** 释放引用；最后一个使用者释放时关闭连接。 */
    release() {
      if (handle.closed) return
      handle.refs -= 1
      if (handle.refs > 0) return
      handle.closed = true
      try {
        db.close()
      } catch {
        /* 关闭失败忽略 */
      }
      handles.delete(key)
    },
  }
  handles.set(key, handle)

  try {
    ensureSchema(db, { log })
    migrateLegacyJson(handle, handle.dataDir, log)
    // v2.3.1：历史 origin 清洗必须在旧 JSON 导入**之后**：导入行不带 origin，
    // 先导入后清洗才能一次到位（否则本进程内系统文本会被当成 user 侧记忆）。
    migrateTurnOrigins(db, log)
  } catch (error) {
    handle.release()
    throw error
  }
  log?.('db-open', { dbFile: key, schemaVersion: SCHEMA_VERSION })
  return handle
}

/**
 * 在事务里执行回调；嵌套调用加入外层事务。
 * @param {object} handle 连接句柄。
 * @param {() => any} fn 回调。
 */
export function runTransaction(handle, fn) {
  if (handle.inTransaction) return fn()
  handle.db.exec('BEGIN IMMEDIATE')
  handle.inTransaction = true
  try {
    const result = fn()
    handle.db.exec('COMMIT')
    return result
  } catch (error) {
    try {
      handle.db.exec('ROLLBACK')
    } catch {
      /* 回滚失败保留原错误 */
    }
    throw error
  } finally {
    handle.inTransaction = false
  }
}

/** 当前进程里打开的连接数（测试/工具用）。 */
export function openDatabaseCount() {
  return handles.size
}

/** 关闭所有连接（测试/工具用；插件卸载走 release()）。 */
export function closeAllDatabases() {
  for (const handle of [...handles.values()]) {
    handle.refs = 0
    handle.release()
  }
}
