# Phase 2 范围修正：医疗模型降级为可选领域扩展

**版本基线：** `@shenyue/dsh-brain` v3.7.1（schema 14，未升版；`package.json` 版本号未改）
**依据：** [ARCHITECTURE-unified.md](ARCHITECTURE-unified.md) §4「Phase 2 的范围修正」、§7 迁移顺序第 2 条
**任务：** team task `task-3`（范围审计）→ `task-5`（R2 行为解耦）→ `task-12`（v3.7.2 目录级迁移 + `/brain patient` 域门禁）
**结论：** Patient / Case / Encounter / CaseNote 是 **medical domain extension（可选）**，不属于 Phase 2 通用核心。医疗已从**核心 schema、核心 import、核心流程、核心枚举、核心字段白名单/提示词/匿名病例分支、`/brain patient` 命令入口**里解耦，并已**物理搬到 `src/extensions/medical/`**；默认 `domains.medical=false`，核心只依赖通用 Entity / Alias / Character Entity Knowledge / Episode / Participant / Reference Resolver。

---

## 0. 本轮做了什么、没做什么

| 项目 | 状态 | 落点 |
|---|---|---|
| 医疗 3 表 + 3 索引移出核心 `SCHEMA_SQL` / `INDEX_SQL` | ✅ 已完成 | `src/db.js:411-414`、`src/db.js:682` |
| 医疗 schema 由扩展自建（`CREATE TABLE IF NOT EXISTS`，旧库幂等） | ✅ 已完成 | `src/extensions/medical/cases.js:47-105`、`:178-186` |
| `config.js` 增加 `domains.medical`（默认 false，对象级逐键合并） | ✅ 已完成 | `src/config.js:44-52`、`src/config.js:60`、`src/config.js:288-309`、`src/config.js:319` |
| 核心不再静态 import `cases.js`；改为按开关同步惰性 `require` | ✅ 已完成 | `src/memory.js:66-81`（`createRequire` + `MEDICAL_CASES_MODULE`）、`src/memory.js:1046-1067` |
| `caseStore()` 关域返回 null；11 个医疗 API 全走 null/[]/{ok:false} 降级、不抛错 | ✅ 已完成 | `src/memory.js:1046-1067`、`src/memory.js:4166-4233` |
| `reset()` 改为**表存在性守卫**（`tableExists`），不依赖医疗表 | ✅ 已完成 | `src/memory.js:3592`、`src/db.js:725-732` |
| `entities.js` 中医字段白名单 / 医患提示词 / 匿名病例分支按 `domains.medical` 门禁 | ✅ 已完成 | `src/entities.js:77-145`、`src/entities.js:592-597`、`src/entities.js:1059-1168`、`src/entities.js:1374-1425` |
| `episodes.js` 的 `case` / `patient` / `doctor` 改为可注册扩展；核心默认不含医疗值 | ✅ 已完成 | `src/episodes.js:20-95`、`src/episodes.js:110-133`、`src/episodes.js:213-218` |
| 医疗测试显式开启 `domains:{medical:true}` | ✅ 已完成 | `test/phase2-4.test.mjs:55`、`test/phase2-5.test.mjs:60`、`test/case.test.mjs:140/205/236` |
| `phase2-1/2/3` 改用通用 project/person/client 示例 | ✅ 已完成 | 见 §4.3 |
| 新增通用验收门禁 `test/phase2-generic.test.mjs`（15 项） | ✅ 已完成 | `test/phase2-generic.test.mjs` |
| 全量入口回归 | ✅ 37/37 通过（v3.7.2 复跑） | 35 个 `*.test.mjs` + `e2e.mjs` + `smoke.mjs`，见 §6.2 |
| `context.js` 的 `/brain patient` 域门禁（关域拒绝、不读通用/医疗表） | ✅ 已完成（v3.7.2） | `src/context.js:2528-2539`、`:3212-3220`，见 §7 |
| `/brain patient` 子命令完全注册化（扩展注册子命令表）、`consolidator.js` 接线 `domains` | ⏳ 未做（consolidator 仍不在写权限） | 见 §6.4 残余风险 R2/R3 |
| `continuity.js` 的 `DOMAIN_KEYS` 含 `'medical'` | ⏳ 未做（写权限外） | 见 §6.4 R4 |
| 新目录 `src/extensions/medical/`（物理搬离） | ✅ 已完成（v3.7.2） | 实现：`src/extensions/medical/cases.js`（565 行）；兼容 shim：`src/cases.js`（14 行 `export *`） |

> 解耦先做到**行为级**（v3.5.1）：默认关域后核心不建表、不加载医疗模块、不走医疗分支；旧库残留的医疗表保持原样（不删、不迁移），扩展一旦启用仍按原 schema 工作。
> v3.7.2 补上**物理级**：实现搬到 `src/extensions/medical/cases.js`，`src/cases.js` 只剩 re-export；`/brain patient` 关域返回「医疗扩展未启用」，`/brain entity` 成为通用入口。见 §7。

---

## 1. 解耦后的归属图谱（v3.7.2 实测行号）

### 1.1 Schema（`src/db.js`）

| 对象 | 位置 | 现状 |
|---|---|---|
| 表 `cases` / `encounters` / `case_notes` | 已从 `SCHEMA_SQL` 删除 | 核心 schema 无医疗表；原位置改为说明注释（`src/db.js:411-414`） |
| 索引 `idx_cases_patient` 等 3 条 | 已从 `INDEX_SQL` 删除 | `src/db.js:682` 仅留注释 |
| 医疗表 DDL 的新家 | `src/extensions/medical/cases.js:47-105` `MEDICAL_SCHEMA_SQL`；`:99-103` `ensureMedicalSchema` | 由扩展 `createCaseStore` 初始化时幂等自建（`:178-186`） |
| `entities` 注释 | `src/db.js:304-306` | 改为通用措辞；`session_id` 是核心列，语义由扩展解释 |
| `tableExists(db, table)` | `src/db.js:725-732` | 新增导出：核心流程先探测可选表再操作 |
| `SCHEMA_VERSION` | `src/db.js:33` | **仍为 14**：删 DDL 不影响旧库（旧表保留），新库少建表，故不升版（见 §6.4 R3） |

### 1.2 服务层（`src/memory.js`）

| 符号 | 位置 | 现状 |
|---|---|---|
| `createRequire(import.meta.url)` | `src/memory.js:75` | 模块级惰性加载器；核心**没有** `import './cases.js'` |
| `MEDICAL_CASES_MODULE` | `src/memory.js:81` | v3.7.2：`'./extensions/medical/cases.js'`，核心唯一允许的医疗加载路径 |
| `domains` / `medicalEnabled` | `src/memory.js:789-790` | 由 `config.domains.medical === true` 派生（默认 false） |
| `service.domains`（只读快照） | `src/memory.js:3684` | v3.7.2：命令面（`/brain patient`）据此门禁 |
| `casesModule` 槽位 | `src/memory.js:802` | 仅开域时被赋值 |
| `episodeStore()` | `src/memory.js:1023-1036` | 开域时传 `domainTypes:['case']`、`domainRoles:['patient','doctor']` |
| `caseStore()` | `src/memory.js:1046-1067` | 关域直接 `return null`；开域惰性 `require('./extensions/medical/cases.js')` + 自建 schema，失败记日志并降级 |
| `reset()` 医疗表清理 | `src/memory.js:3592` | `if (tableExists(handle.db, table)) DELETE …`，不再 try/catch 吞错 |
| 11 个医疗 API | `src/memory.js:4166-4233` | 形状不变；`caseStore()` 返回 null 时走既有降级分支 |
| 实体 store 创建 | `src/memory.js:3872` | `createEntityStore({ db, log, domains })`，核心默认关闭医疗分支 |

**关键行为：** 关域时 `caseCreate/caseGet/encounterCreate/caseAddNote/caseTimeline` → `null`；`caseList/caseForPatient/encounterList/caseNotes` → `[]`；`caseSetStatus` → `{ok:false,reason:'unavailable'}`；`caseResolve` → `{status:'unavailable',reason:'no-store'}`。全部**不抛错**（由 `test/phase2-generic.test.mjs` 第 13 项钉住）。

### 1.3 领域实现（`src/extensions/medical/cases.js`，v3.7.2 迁入，行为未改）

| 内容 | 位置 |
|---|---|
| 模块头 + 领域归属标注 + 迁移说明 | `src/extensions/medical/cases.js:1-25` |
| `DOMAIN_KEY='medical'` / `OPTIONAL=true` / `EXTENSION_PATH` | `src/extensions/medical/cases.js:29-35` |
| `MEDICAL_SCHEMA_SQL`（3 表 + 3 索引） | `src/extensions/medical/cases.js:47-105` |
| `ensureMedicalSchema(db)` | `src/extensions/medical/cases.js:99-103` |
| 状态机 / 连续性纯函数 | `src/extensions/medical/cases.js:107-176` |
| `createCaseStore()`（首行 ensure schema） | `src/extensions/medical/cases.js:178-186` |
| 11 个方法 + `resolveForPatient` | `src/extensions/medical/cases.js:204-565`（文件共 565 行） |
| **兼容 shim** | `src/cases.js:1-14`：`export * from './extensions/medical/cases.js'`（无实现） |

### 1.4 通用实体层（`src/entities.js`）

| 内容 | 位置 | 门禁方式 |
|---|---|---|
| 医疗身份前缀（患者/病人/病号 → patient） | `src/entities.js:37-47` | 仅开域生效；关域退化 `person`（`:70-72`、`:435-456`） |
| 核心类型词表 `CORE_ENTITY_KINDS` | `src/entities.js:49-56` | 不含医疗值 |
| 中医字段白名单 `MEDICAL_FACT_KINDS` | `src/entities.js:77-88` | 仅开域参与解析/写回 |
| 核心字段白名单 `CORE_FACT_KINDS` | `src/entities.js:90` | `备注/要点/约定/进展` |
| 兼容导出 `ENTITY_FACT_KINDS` | `src/entities.js:100` | = 医疗列表 + 备注（供旧调用方） |
| `factKindsOf(domains)` | `src/entities.js:103-105` | 按域切换白名单 |
| 医患提示词 `ENTITY_EXTRACT_PROMPT` | `src/entities.js:119-126` | 仅开域使用 |
| 通用提示词 `GENERIC_ENTITY_EXTRACT_PROMPT` | `src/entities.js:134-142` | 关域使用（无主诉/辨证/处方/医患措辞） |
| `entityExtractPromptOf(domains)` | `src/entities.js:144-146` | 提示词选择器 |
| `parseEntityExtraction(text,{domains})` | `src/entities.js:170-210` | 关域时白名单外 kind **原样保留**（不清洗扩展字段） |
| `extractCaseAnchor` / 症状词表 | `src/entities.js:181-285` | 纯函数保留，调用点门禁 |
| 匿名病例 5 API | `src/entities.js:1059-1168` | 关域全部返回 null / 0 |
| 采集路径病例分支 | `src/entities.js:1169-1210` | `if (medicalEnabled)` 包裹 |
| 通用指代兜底 `recentSessionEntities` | `src/entities.js:1341-1372` | 新增：关域后「他/她」仍接回本会话最近对象 |
| `resolveForTurn` 病例分支 | `src/entities.js:1374-1425` | 关域跳过病例；保留焦点/最近对象 |
| `applyExtraction` 字段白名单 | `src/entities.js:1457-1480` | 开域旧行为；关域不清洗未知 kind |

### 1.5 枚举（`src/episodes.js`）

| 内容 | 位置 | 现状 |
|---|---|---|
| 核心 Episode 类型 | `src/episodes.js:20-23` | `conversation/task/event/other`；`'case'` 已移出 |
| 核心参与者角色 | `src/episodes.js:52-55` | `owner/observer/other`；`patient/doctor` 已移出 |
| 扩展注册 API | `src/episodes.js:65-92` | `registerEpisodeTypes` / `registerParticipantRoles` / `episodeTypes()` / `participantRoles()` |
| 实例级注册参数 | `src/episodes.js:110-133` | `createEpisodeStore({ domainTypes, domainRoles })`（避免多实例串味） |
| 写入校验 / 读取放宽 | `src/episodes.js:128-129`、`:213-218` | 写入未注册 → `event`/`other`；读取按原值过滤（旧数据可查） |

### 1.6 测试归属

| 测试 | 归属 | 本轮改动 |
|---|---|---|
| `test/phase2-4.test.mjs`（13 项） | 医疗扩展套件 | boot 显式开域（`:55`） |
| `test/phase2-5.test.mjs`（10 项） | 混合（含 M6/M7） | boot 显式开域（`:60`） |
| `test/case.test.mjs`（12 项） | 医疗扩展套件（匿名病例） | 三处 store 显式开域（`:140/205/236`） |
| `test/phase2-1/2/3.test.mjs`（10/10/11 项） | 通用门禁 | 改 project/person/client 主语与通用别名文本，默认关域 |
| `test/phase2-generic.test.mjs`（15 项，新增） | 通用门禁 | 覆盖 Entity/Alias/Episode/隔离/幂等/关域降级/reset |
| `test/entity.test.mjs`（27 项） | 低层实体套件 | 未改；低层 `createEntityStore` 缺省医疗开以保持兼容 |
| `test/isolation.test.mjs`（20 项） | 通用门禁 | 未改；匿名病例断言由 `recentSessionEntities` 通用兜底通过 |
| `test/review-followup.test.mjs`（24 项） | 混合 | boot 显式开域（`:54`；lead 授权只加配置，断言未动） |

---

## 2. 通用核心保留项 vs 医疗扩展移出项

### 2.1 保留核心（Phase 2 验收范围）

| 概念 | 实现位置 | 状态 |
|---|---|---|
| Entity | `src/db.js:307-323`、`src/entities.js`、memory 实体 API | 保留 |
| Alias | `src/db.js:344-355`、`entityAddAlias` / `entityAliases` | 保留 |
| Character Entity Knowledge | `src/db.js:359-369`、`entityKnowledge*` | 保留 |
| Episode | `src/db.js:373-388`、`src/episodes.js` | 保留（枚举去医疗化） |
| Episode Participants | `src/db.js:390-399` | 保留（角色去医疗化） |
| Memory ↔ Entity/Episode 关联 | `entity_facts` / `entity_turns` / Episode 关联 API | 保留 |
| Reference Resolver / 合并 / 歧义 / 纠错 | `src/resolver.js`、`src/entities.js` | 保留 |
| 实体身份分层（公共 vs 私人） | `character_entity_knowledge` 私有性 | 保留 |

### 2.2 移出核心（医疗扩展）

| 概念 | 现归属 | 核心是否还依赖 |
|---|---|---|
| Patient（kind='patient'） | 扩展约定；核心默认词表不含 | 否（旧数据可读、可渲染标签） |
| Case / 病例生命周期 | `src/extensions/medical/cases.js` + `cases` 表（扩展自建） | 否 |
| Encounter / 就诊 | `src/extensions/medical/cases.js` + `encounters` 表 | 否 |
| Diagnosis / Medication / 检查 | `case_notes.kind` + `MEDICAL_FACT_KINDS` | 否 |
| 病例时间线 | `src/extensions/medical/cases.js::timeline` | 否 |
| 匿名病例 | `src/entities.js:1059-1168` 的医疗分支 | 否（关域不执行） |
| 医疗提示词/字段表 | `ENTITY_EXTRACT_PROMPT` / `MEDICAL_FACT_KINDS` | 否（关域用通用版） |
| `case` / `patient` / `doctor` 枚举 | `src/episodes.js` 扩展注册表 | 否（核心默认集合不含） |

---

## 3. 迁移步骤与状态

### 步骤 1：标记（已完成，v3.4.1）

- `src/extensions/medical/cases.js:1-35` 模块头 + `DOMAIN_KEY` / `OPTIONAL` / `EXTENSION_PATH`（v3.7.2 随实现迁入）。

### 步骤 2：配置门禁（✅ 本轮完成）

1. `src/config.js:44-52` 新增 `DOMAIN_DEFAULTS = { medical: false }`；`DEFAULT_MEMORY_CONFIG.domains` 默认引用它（`:60`）。
2. `domainsConfig()`（`:288-309`）做**对象级逐键合并**：只认已知键、未知键记 warning、非布尔回落默认；`normalizeMemoryConfig` 把结果放进 `config.domains`（`:319`）。
3. `src/memory.js:789-790` 派生 `medicalEnabled`；`caseStore()`（`:1046-1067`）关域返回 null；`reset()` 用 `tableExists` 守卫（`:3592`）。
4. 关卡验证：phase2-1/2/3、phase2-generic、entity、isolation、scope、smoke 全绿（§6）。

### 步骤 3：独立 schema / 惰性加载（✅ 本轮完成行为解耦）

1. 三表三索引搬到 `src/extensions/medical/cases.js` 的 `MEDICAL_SCHEMA_SQL` + `ensureMedicalSchema`（`:47-105`），`createCaseStore` 初始化即自建（`:178-186`）。
2. 核心 `src/db.js` 的 `SCHEMA_SQL` / `INDEX_SQL` 删除医疗表与索引（`:411-414`、`:682`）；`entities.session_id` 保留为核心列。
3. `entities.js` 的字段白名单/提示词/匿名病例全部门禁化（§1.4）。
4. `episodes.js` 枚举改为「核心默认 + 可注册扩展」，写入校验、读取放宽（§1.5）。
5. ✅ v3.7.2 已完成物理迁移：实现整体搬到 `src/extensions/medical/cases.js`，`src/cases.js` 只剩 re-export shim；`memory.js` 的惰性路径改为 `MEDICAL_CASES_MODULE`。见 §7。

### 步骤 4：测试分层（✅ 本轮完成主体）

1. 通用门禁：`phase1`、`phase2-1`、`phase2-2`、`phase2-3`、`phase2-generic`（新增）、`entity`、`isolation`、`scope`、`smoke`、`e2e`。
2. 医疗套件：`phase2-4`、`case`；`phase2-5` 保留为混合套件并显式开域。
3. `review-followup` 的 2 项医疗用例：boot 显式开域（只改配置，断言未动）。

### 步骤 5：文档收口（✅ 本轮完成本文档）

- 本文档更新为「已实施」与准确行号；
- 未改 `docs/MIGRATION-phase2-4.md` / `docs/DESIGN-phase2-case.md` / `README.md` / `CHANGELOG.md`（写权限外），见 §6.4 R6。

---

## 4. Phase 2 验收如何改为通用场景

### 4.1 通用场景矩阵（替换医疗场景）

| 场景 | Entity kind | Episode type | 参与者 role | 复用旧医疗验收点 |
|---|---|---|---|---|
| 软件项目（白鲸项目） | `project` | `task` | `owner` | 同一项目多段独立迭代、参与人不混淆 |
| 人物（林工/张三） | `person` / `client` | `conversation` / `event` | `observer` | 别名解析、指代接回、歧义不擅自选择 |
| 公司/客户（甲客户） | `client` | `event` | `owner` | 公共实体身份共享、私人别名不共享 |
| 生活事件（搬家/体检） | `event` / `project` | `event` | `owner` | 时间范围、状态流转、幂等、来源溯源 |

约束：通用验收**不得依赖** `cases` / `encounters` / `case_notes`，也不得依赖 `kind='patient'` / `role='patient'` / `主诉/处方`。

### 4.2 通用验收清单（`test/phase2-generic.test.mjs`，15 项）

| # | 验收项 | 断言要点 |
|---|---|---|
| 1 | 默认配置关域 | `normalizeMemoryConfig({}).domains.medical === false`，无 warning |
| 2 | 通用 Entity + 幂等 | project/person 可建；同规范名 upsert 返回同 id |
| 3 | Alias / Reference Resolver | 结构化别名 `matched`、`alias-match`、知识置信度 > 0 |
| 4 | 歧义不擅自选择 | 同一别名两个实体 → `ambiguous` + 2 候选 |
| 5 | 同一实体多段独立 Episode | 两段 task 标题/时间各自独立，`episodeForEntity` 2 条 |
| 6 | Episode 幂等 | 同 `(character, source_turn_id)` 只建一条 |
| 7 | 参与者关联/反查/不串 | 2 参与者；按实体反查；另一实体为空 |
| 8 | 时间线排序 | `episodeList` 按 `started_at` 倒序；初始事件存在 |
| 9 | 生命周期 | 合法迁移通过、非法迁移 `invalid-transition` |
| 10 | A/B 隔离 | B 解析不到 A 的实体/别名/Episode |
| 11 | 未绑定 fail-closed | 实体/Episode 创建与查询全部拒绝 |
| 12 | 关域不建医疗表 | `sqlite_master` 无 cases/encounters/case_notes；通用表在 |
| 13 | 11 个医疗 API 降级 | 全部 null/[]/{ok:false}，`doesNotThrow` |
| 14 | 通用抽取无医疗分支 | 「患者张三」→ `person`；ingest 不产 `patient`/`case` |
| 15 | 关域 reset 不崩 | 表缺失下 `reset({backup:false})` 成功，通用表清空 |

### 4.3 通用套件去医疗化改动

- `phase2-1`：`患者张三主诉头痛` → `客户张三提到头痛三天`；`甲患者/乙患者` → `甲客户/乙客户`；别名「那个病患」→「那位负责人」；legacy 行 `kind='client'`。
- `phase2-2`：`患者甲/医生乙` → `白鲸项目/负责人乙`；`role:'patient'/'doctor'` → `'owner'/'observer'`；标题/摘要改通用（评审/迭代）。
- `phase2-3`：`患者甲/乙` → `白鲸项目/星河项目`；医疗别名 → 「那个客户/那位负责人」；类型过滤 `patient` → `person`；文本改「评审/进度」。

### 4.4 医疗只作可选：加载与默认值

- 默认 `domains.medical = false`：不建 `cases`/`encounters`/`case_notes`，不加载 `src/extensions/medical/cases.js`，匿名病例不启用，`/brain patient` 返回「医疗扩展未启用」，核心字段白名单/提示词为通用版；
- 启用方式：`domains: { medical: true }`（`src/config.js:288-309` 归一化）；
- 未启用时 11 个医疗 API 返回 `null` / `[]` / `{ok:false}` / `{status:'unavailable'}`，**不抛错**；
- 启用后行为与 v3.5.1 之前一致（迁移到 `src/extensions/medical/cases.js` 时零函数改动，只改了 import 路径与注释）。

---

## 5. 核心不得依赖医疗的检查清单（本轮实测）

### 5.1 硬规则

| # | 规则 | 本轮结果 | 验证命令/位置 |
|---|---|---|---|
| 1 | 核心（`src/*.js`、`src/plugins/*.js`、`src/extensions/` 之外）不得静态 `import` 医疗模块 | ✅ 0 处 | `findstr /s /c:"from './cases.js'" /c:"extensions/medical" src\*.js src\plugins\*.js`；`src/cases.js` 只允许 re-export |
| 2 | `db.js` 的 `SCHEMA_SQL` 不得含医疗表/索引 | ✅ 0 处 | `findstr /c:"CREATE TABLE IF NOT EXISTS cases" … src\db.js` → 无输出 |
| 3 | 核心代码不得出现医疗表 SQL | ✅ 0 处 | `findstr /c:"FROM cases" … src\db.js src\memory.js src\entities.js src\episodes.js src\context.js` → 无输出 |
| 4 | `reset()` 不得无条件操作医疗表 | ✅ 表存在性守卫 | `src/memory.js:3592` |
| 5 | 核心默认枚举不含 `patient/case/doctor` | ✅ | `src/episodes.js:20-23`、`:52-55` |
| 6 | 核心默认提示词/字段白名单不含医疗词 | ✅ | `src/entities.js:90`、`:134-142` |
| 7 | 通用测试不依赖医疗数据 | ✅ | `phase2-1/2/3`、`phase2-generic` |
| 8 | 唯一允许方向：扩展 → 核心 | ✅ | `memory.js` 仅惰性 `require('./extensions/medical/cases.js')`；扩展 import 核心 `../../store.js` |
| 9 | 医疗语义命令不得在关域时读通用/医疗表 | ✅ 命令层直接拒绝 | `src/context.js:2528-2534`（v3.7.2 新增门禁） |

### 5.2 可执行检查（当前基线）

| 检查 | 命令 | 结果 |
|---|---|---|
| 核心 import 医疗模块 | `findstr /s /n /c:"extensions/medical" src\*.js src\plugins\*.js`（`cases.js` 只有 re-export） | 1 处（`src/cases.js` shim，允许） |
| 核心直写医疗表名 | `findstr /n /c:"FROM cases" /c:"FROM encounters" /c:"FROM case_notes" src\*.js src\plugins\*.js` | 0 处（只有 `src/extensions/medical/cases.js` 出现） |
| 核心 schema 含医疗表 | `findstr /n /c:"CREATE TABLE IF NOT EXISTS cases" /c:"…encounters" /c:"…case_notes" src\db.js` | 0 处 |
| 医疗 API 门禁 | `test/phase2-generic.test.mjs` 第 13 项 | 全部降级、不抛错 |
| reset 守卫 | `test/phase2-generic.test.mjs` 第 15 项 | 通过 |
| 核心测试医疗依赖 | `findstr /n /i "caseCreate kind: 'patient' role: 'patient'" test\phase2-1/2-3.test.mjs` | 0 处 |
| 插件层是否干净 | `findstr /n /i "patient case encounter" src\plugins\*.js` | 0 处（未改动插件） |
| `/brain patient` 域门禁 | 临时验证脚本（12 项，见 §7.3） | 关域拒绝、开域原行为 |

### 5.3 方向矩阵

| 方向 | 允许 | 说明 |
|---|---|---|
| core → extension（静态 import） | ❌ | 本轮已清零 |
| core → extension（运行时按开关加载） | ✅ | `memory.js` 的 `requireFromHere(MEDICAL_CASES_MODULE)` → `./extensions/medical/cases.js` |
| core → extension（`src/cases.js` 兼容 shim） | ⚠️ 允许但已无必要 | 只有 `export *`，核心不再使用；保留给包外调用方 |
| extension → core 通用能力 | ✅ | 扩展只 import `../../store.js` |
| extension → 其他 extension | ⚠️ | 需 Domain Registry，本轮未涉及 |
| 测试 core → 医疗扩展 | ❌ | 医疗套件显式开域；通用套件不依赖 |

### 5.4 建议的 CI 门禁脚本（仍未创建，写权限外）

原计划的 `tools/check-domain-boundary.mjs` 本轮未创建（`tools/` 不在写权限），上述命令可先手工执行；建议后续补脚本并接入测试 README。

---

## 6. 本轮改动与验证证据

### 6.1 改动清单（严格限定写权限）

| 文件 | 改动 |
|---|---|
| `src/db.js` | 删除核心 `SCHEMA_SQL` 的 3 医疗表与 `INDEX_SQL` 的 3 索引；新增导出 `tableExists`；`entities` 注释改通用措辞。**未升 schema 版本**。 |
| `src/config.js` | 新增 `DOMAIN_DEFAULTS`、`DEFAULT_MEMORY_CONFIG.domains`、`domainsConfig()` 逐键归一化、`normalizeMemoryConfig` 输出 `domains`。 |
| `src/extensions/medical/cases.js` | **v3.7.2 新增（565 行）**：`src/cases.js` 的完整实现原样迁入，相对 import 改为 `../../store.js`；新增 `EXTENSION_PATH` 常量与迁移注释。函数行为零改动。 |
| `src/cases.js` | **v3.7.2 改为 re-export shim（14 行）**：只剩 `export * from './extensions/medical/cases.js'`，无任何实现。v3.5.1 期间它曾承载 `MEDICAL_SCHEMA_SQL` / `ensureMedicalSchema`。 |
| `src/memory.js` | v3.5.1：去掉 `import './cases.js'`；`createRequire` 惰性加载；`domains`/`medicalEnabled`；`caseStore()` 门禁与降级；`episodeStore()` 注册扩展枚举；`entities()` 传 `domains`；`reset()` 改 `tableExists` 守卫。**v3.7.2**：新增 `MEDICAL_CASES_MODULE` 指向 `./extensions/medical/cases.js`；在 service 上暴露只读 `domains` 快照（`:3684`）。 |
| `src/context.js` | **v3.7.2**：拆分 `/brain patient`（医疗语义，关域返回「医疗扩展未启用」）与 `/brain entity`/`对象`（通用入口）；新增 `medicalDomainEnabled()`；`patientView`/`labelOfKind` 增加 `medical` 参数（关域时旧数据 `kind='patient'` 渲染为「人物」）；用法/hint 加入 `entity`。 |
| `src/entities.js` | 医疗类型/字段白名单/提示词/匿名病例按 `domains.medical` 门禁；新增 `CORE_*` 常量、`entityKindsOf`/`factKindsOf`/`entityExtractPromptOf`、`GENERIC_ENTITY_EXTRACT_PROMPT`、`recentSessionEntities` 通用兜底；`parseEntityExtraction`/`extractEntityCandidates`/`createEntityStore` 增加可选 `domains`（缺省=医疗开启以兼容低层调用）。 |
| `src/episodes.js` | 核心枚举去掉 `case`/`patient`/`doctor`；新增 `CORE_*` 常量、`registerEpisodeTypes`/`registerParticipantRoles`、实例级 `domainTypes`/`domainRoles`；写入校验/读取放宽。 |
| `test/phase2-4.test.mjs` | boot 显式 `domains:{medical:true}`。 |
| `test/phase2-5.test.mjs` | boot 显式 `domains:{medical:true}`。 |
| `test/case.test.mjs` | 三处 `createEntityStore` 显式 `domains:{medical:true}`。 |
| `test/phase2-1/2/3.test.mjs` | 改通用主语与别名文本，默认关域。 |
| `test/phase2-generic.test.mjs` | **新增**，15 项通用验收。 |
| `test/review-followup.test.mjs` | boot 显式 `domains:{medical:true}`（仅配置，lead 授权；断言未动）。 |
| `docs/PHASE2-scope-revision.md` | 本文件更新为「已实施」+ 准确行号 + 实测 + 残余风险。 |

未触碰：`src/db.js` 以外的核心表定义、`src/entities.js`、`src/episodes.js`、`src/config.js`（v3.7.2 未改）、`src/sharing.js`、`src/continuity.js`、`src/public-knowledge.js`、`src/plugins/**`、`src/consolidator.js`、`test/**`（v3.7.2 全程未改测试）、`package.json`、`index.js`、`ui/**`、`tools/**`。未做任何 git 提交（本机无 `git` 命令）。

### 6.2 实测（Node `v24.22.3`，工作目录 `dsh-brain-main`）

关键套件（每项独立进程，退出码）：

| 命令 | 退出码 | 结果 |
|---|---|---|
| `node test/phase2-1.test.mjs` | **0** | 10 项 |
| `node test/phase2-2.test.mjs` | **0** | 10 项 |
| `node test/phase2-3.test.mjs` | **0** | 11 项 |
| `node test/phase2-4.test.mjs` | **0** | 13 项（显式开域） |
| `node test/phase2-5.test.mjs` | **0** | 10 项（显式开域） |
| `node test/phase2-generic.test.mjs` | **0** | 15 项（默认关域） |
| `node test/case.test.mjs` | **0** | 12 项（显式开域） |
| `node test/entity.test.mjs` | **0** | 27 项（低层默认医疗开） |

全量 **37 入口**（v3.7.2 复跑，35 个 `*.test.mjs` + `e2e.mjs` + `smoke.mjs`）：**37 PASS / 0 FAIL**（退出码全部为 0）。v3.5.1 当时为 33 入口全绿。

- 全绿入口：access-auto(17)、access-shadow(13)、access(26)、case(12)、character(10)、competence(24)、confidence(22)、entity(27)、felt-regression(20)、felt(17)、fixes(9)、isolation(20)、phase1(26)、phase2-1(10)、phase2-2(10)、phase2-3(11)、phase2-4(13)、phase2-5(10)、phase2-generic(15)、phase3-1(11)、phase3-2(11)、phase3-3(15)、phase3-4(10)、phase3-5(9)、phase3-6(14)、phase3-public(10)、phase3-spec(15)、phase4-1(14)、phase4-2(13)、phase4-3(18)、phase4-context(10)、phase4-resolver(12)、review-followup(24)、role(16)、scope(13)、e2e(14/14)、smoke(149/149)。
- 无失败入口。

### 6.3 曾失败项的收口记录（review-followup）

**`test/review-followup.test.mjs`**：`:126-140`「merged 患者建病例」与 `:229-240`「读取侧病例」直接调用 `memory.caseCreate`。默认 `domains.medical=false` 时按新契约返回 `null`（不抛错），断言读取属性会失败。

- **定级：** 这 2 项属医疗扩展验收，不是通用 Phase 2 门禁；默认关域下失败符合分层预期。
- **修复：** 经 lead 授权，只在其 `boot()` 加 `domains: { medical: true }`（`test/review-followup.test.mjs:54`），**未改任何断言、未改测试逻辑**。
- **复跑：** `node test/review-followup.test.mjs` → 退出码 **0**，24 项全过；v3.5.1 时全量 33/33，v3.7.2 复跑全量 37/37。

### 6.4 残余风险

| # | 风险 | 影响 | 建议 |
|---|---|---|---|
| R1 | `review-followup` 2 项医疗用例 | **已关闭**：boot 显式开域（只改配置，断言未动） | 后续可进一步移入独立医疗套件 |
| R2 | `/brain patient` 子命令仍是硬编码分支，不是扩展注册表 | **行为已关闭（v3.7.2）**：关域直接返回「医疗扩展未启用」，不读通用实体、不碰医疗表；开域保持原行为。`/brain entity` 已独立为通用入口 | 后续可把子命令改为扩展注册；当前行为已符合「关域不可用」 |
| R3 | `src/consolidator.js` 调用 `buildEntityExtractMessages` 未传 `domains` | 真实后台 LLM 抽取仍用医疗提示词（函数默认=医疗开）；`memory` 的 store 写入不再清洗未知 kind，数据不丢 | 在 consolidator/context 层接线 `domains`；不在本轮写权限 |
| R4 | `src/continuity.js:22` 的 `DOMAIN_KEYS` 仍含 `'medical'` | Phase 4 仍把医疗当核心领域键 | 改 Domain Registry；不在本轮写权限 |
| R5 | 医疗代码物理位置 | **已关闭（v3.7.2）**：实现搬到 `src/extensions/medical/cases.js`（565 行），`src/cases.js` 只剩 14 行 re-export shim | 无。包内零调用方依赖旧路径；包外 `import './cases.js'` 仍可用 |
| R6 | `README.md` / `CHANGELOG.md` / `docs/MIGRATION-phase2-4.md` / `docs/PHASE2-EVIDENCE.md` 未同步域开关 | 文档信息滞后 | 文档收口任务 |
| R7 | `SCHEMA_VERSION` 未升（仍 14） | 旧库医疗表残留（无害、不删）；新库不建 | 如需强制清理旧表，另开迁移 |
| R8 | 惰性加载依赖 `require(ESM)`（Node ≥22.12） | 更低 Node 版本时 `medical-module-load-failed` + case API 降级（不崩） | 记录在 README；本机 24.22.3 已验证 |
| R9 | 低层 `createEntityStore` / 纯函数缺省医疗开 | 直接调用（含 `entity.test`/`case.test`）行为不变 | 核心入口 `memory.js` 总是显式传 `domains`；文档已注明 |
| R10 | `kindLabelOf('patient')==='患者'` 与匿名病例渲染保留 | 仅读取旧数据渲染兼容，不参与抽取决策；v3.7.2 起 `/brain entity`（关域）把旧 `kind='patient'` 渲染为「人物」，只有 `/brain patient`（开域）才显示「患者」 | 如需彻底移除，需同步改 `entity.test`（写权限外） |
| R11 | 扩展内部相对 import 深度 | `src/extensions/medical/cases.js` 用 `../../store.js`；若将来再嵌套一层目录需同步改 | 迁移新文件时用 `EXTENSION_PATH` + 冒烟测试校验导出 |
| R12 | `src/db.js:412`、`:682` 与 `src/config.js:40`、`:58` 的注释仍写 `src/cases.js` | 纯注释陈旧，无功能影响；不在本任务写权限 | 下次改这些文件时顺手改为 `src/extensions/medical/cases.js` |

### 6.5 复跑命令

```powershell
cd C:\Users\Administrator\Documents\deepseek-harness\default-workspace\dsh-brain-main
$node = 'C:\Users\Administrator\AppData\Local\Programs\DSH NEXT\resources\runtime\x64\primary-runtime\dependencies\node\bin\node.exe'
& $node test/phase2-generic.test.mjs
& $node test/phase2-4.test.mjs
& $node test/phase2-5.test.mjs
& $node test/case.test.mjs
& $node test/entity.test.mjs
```

---

## 7. v3.7.2：目录级迁移 + `/brain patient` 域门禁

### 7.1 文件迁移

| 项目 | v3.7.1 之前 | v3.7.2 |
|---|---|---|
| 医疗实现 | `src/cases.js`（559 行，全部实现） | `src/extensions/medical/cases.js`（565 行，实现整体搬迁；新增的 6 行是注释/常量） |
| 兼容入口 | — | `src/cases.js`（14 行）：`export * from './extensions/medical/cases.js'` |
| memory 惰性加载路径 | `requireFromHere('./cases.js')` | `requireFromHere(MEDICAL_CASES_MODULE)`，常量 = `'./extensions/medical/cases.js'`（`src/memory.js:81`） |
| 扩展内部 import | `import { shortId } from './store.js'` | `import { shortId } from '../../store.js'` |
| 新增导出 | — | `EXTENSION_PATH = 'src/extensions/medical/cases.js'`（诊断/文档用，无运行时依赖） |
| 函数行为 | — | **零改动**（`MEDICAL_SCHEMA_SQL`、`ensureMedicalSchema`、`assessCaseContinuity`、`createCaseStore` 与搬迁前逐函数一致） |
| memory 服务面 | — | 新增只读 `domains` 快照（`src/memory.js:3684`），供命令面门禁 |

迁移后包内**没有任何文件**再 `import`/`require` `src/cases.js`；该文件只为包外调用方保留。

### 7.2 `/brain patient` 行为（v3.7.2）

| 场景 | `domains.medical=false`（默认） | `domains.medical=true` |
|---|---|---|
| `/brain patient` | `kind:'error'`，文案 `医疗扩展未启用（domains.medical=false）：/brain patient 不可用。通用对象请用 /brain entity。`，**不调用** `entityList`/`entityProfile` | 原行为：列出对象（患者标签 + 聊过几轮） |
| `/brain patient <名字>` | 同上直接拒绝（文案不含该名字，不读档案） | 原行为：档案 + 带时间要点 + 最近原文 |
| `/brain entity` / `/brain 对象` | 通用实体入口：只读 `entities` / `entity_facts` / `entity_turns`；旧 `kind='patient'` 渲染为「人物」 | 同左（标签仍显示「患者」） |
| 医疗表访问 | 不建、不读 `cases` / `encounters` / `case_notes` | `ensureMedicalSchema` 幂等建表 |

实现位置：`src/context.js:2528-2539`（命令分支）、`:3212-3220`（`medicalDomainEnabled`）、`:3235`（`patientView`）、`:3281`（`labelOfKind`）；开关快照 `src/memory.js:3684`。

### 7.3 验证证据（v3.7.2，Node `v24.22.3`）

- 关键套件（各独立进程，退出码）：`phase2-4` **0**（13 项）、`phase2-5` **0**（10 项）、`case` **0**（12 项）、`phase2-generic` **0**（15 项）；开域日志确认 `medical-module-loaded {module: "./extensions/medical/cases.js"}`。
- 全量 **37/37 PASS**（35 个 `*.test.mjs` + `e2e.mjs` + `smoke.mjs`，退出码全 0）。
- `/brain patient` 行为：仓库内**没有**该命令的既有测试（`grep "brain patient" test/` → 0 处）；受「不改测试」权限约束**未补测**，改用仓库外一次性临时脚本验证 12 项（已删除）：关域拒绝、`/brain patient <名字>` 拒绝、`/brain entity` 关域通用列表/档案、关域不建医疗表、开域 `/brain patient` 原行为、开域病例可建、`memory.js` 加载路径、`src/cases.js` re-export 兼容（6 个符号）。12/12 通过，退出码 0。

### 7.4 未做（写权限外/未在本任务范围）

- `src/consolidator.js` 仍未传 `domains`（R3）。
- `/brain patient` 仍是硬编码分支，未做扩展注册表（R2）。
- `src/continuity.js:22` 的 `DOMAIN_KEYS` 仍含 `'medical'`（R4）。
- 未补 `/brain patient` 正式测试（本任务不改测试）。

---

## 附录 A：v3.7.2 行号索引

- **配置**：`src/config.js:44-52`（`DOMAIN_DEFAULTS`）、`:60`（默认 domains）、`:288-309`（`domainsConfig`）、`:319`（归一化写入）
- **核心 schema**：`src/db.js:33`（SCHEMA_VERSION=14）、`:304-306`（entities 通用注释）、`:411-414`（医疗表移除说明）、`:682`（医疗索引移除说明）、`:725-732`（`tableExists`）、`:769`（`ensureSchema`）
- **医疗实现（v3.7.2 新家）**：`src/extensions/medical/cases.js:47-105`（`MEDICAL_SCHEMA_SQL`）、`:99-103`（`ensureMedicalSchema`）、`:178-186`（`createCaseStore` 自建）、`:204-565`（原实现，行为未改）、文件共 565 行
- **医疗兼容 shim**：`src/cases.js:1-14`（只有 `export * from './extensions/medical/cases.js'`）
- **记忆层**：`src/memory.js:75`（`createRequire`）、`:81`（`MEDICAL_CASES_MODULE`）、`:789-790`（domains/medicalEnabled）、`:802`（casesModule）、`:1023-1036`（episodeStore 注册扩展枚举）、`:1046-1067`（caseStore 门禁/加载）、`:1750`（init）、`:3562`（reset）、`:3592`（reset 医疗表守卫）、`:3684`（service.domains）、`:3686`（close）、`:3872`（entities store 传 domains）、`:4166-4233`（11 个医疗 API）
- **实体层**：`src/entities.js:37-56`（医疗/核心类型词表）、`:64-72`（domainsOf/entityKindsOf）、`:77-105`（医疗/核心字段白名单、factKindsOf）、`:119-146`（医疗/通用提示词）、`:170-210`（parse 门禁）、`:285`（extractCaseAnchor）、`:435-456`（extractEntityCandidates 门禁）、`:592-597`（createEntityStore domains）、`:1059-1168`（匿名病例 5 API 门禁）、`:1169-1210`（ingest 病例分支）、`:1341-1372`（recentSessionEntities 通用兜底）、`:1374-1425`（resolveForTurn）、`:1457-1480`（applyExtraction）
- **枚举**：`src/episodes.js:20-23`、`:52-55`、`:65-92`、`:110-133`、`:213-218`
- **测试**：`test/phase2-4.test.mjs:55`、`test/phase2-5.test.mjs:60`、`test/case.test.mjs:140/205/236`、`test/phase2-generic.test.mjs`（15 项）
- **命令层**：`src/context.js:2528-2539`（`/brain patient` 门禁 + `/brain entity` 通用入口）、`:2567`/`:2580`（用法/hint）、`:3212-3220`（`medicalDomainEnabled`）、`:3235-3279`（`patientView`）、`:3281-3295`（`labelOfKind`）
- **仍相关未改**：`src/continuity.js:22`（`DOMAIN_KEYS` 含 medical）、`src/consolidator.js:346`（提示词调用点）

## 附录 B：与统一架构文档的对应

| ARCHITECTURE-unified 条款 | 本文件落点 |
|---|---|
| §4 保留核心（Entity/Alias/Knowledge/Episode/Participants/Reference） | §2.1、§4.2 |
| §4 移出核心（Patient/Case/Encounter/Diagnosis/Medication/检查/时间线） | §2.2、§1 |
| §4「cases.js 标记为 medical domain extension（可选）」 | §0、§1.3 |
| §4「通用核心不得依赖医疗表」 | §1.1、§1.2、§5、§6.2 |
| §4「医疗扩展只能通过 Domain Extension 加载」 | §1.2（惰性 require）、§1.3（自建 schema）、§5.3 |
| §4 实体身份分层 | §2.1 末行、§4.1 |
| §7 迁移顺序第 2 条 | 本文件整体（步骤 2–4 已落地） |
