# Phase 2 范围修正：医疗模型降级为可选领域扩展

**版本基线：** `@shenyue/dsh-brain` v3.4.1（schema 14）
**依据：** [ARCHITECTURE-unified.md](ARCHITECTURE-unified.md) §4「Phase 2 的范围修正」、§7 迁移顺序第 2 条
**任务：** team task `task-3`（Phase 2 医疗模型降级）
**结论：** Patient / Case / Encounter / CaseNote 是 **medical domain extension（可选）**，不属于 Phase 2 通用核心；Phase 2 的验收项只有通用 Entity / Alias / Character Entity Knowledge / Episode / Participant / Reference Resolver。

---

## 0. 本轮做了什么、没做什么

| 项目 | 状态 | 说明 |
|---|---|---|
| `src/cases.js` 顶部标注「medical domain extension（可选）」 | ✅ 已完成 | 只加注释，见 `src/cases.js:1-21` |
| 导出 `DOMAIN_KEY='medical'` / `OPTIONAL=true` | ✅ 已完成 | `src/cases.js:24-28` |
| 函数行为、表结构、API 名、测试 | ✅ 未改 | 无删除、无改名、无逻辑改动 |
| 审计报告（本文件） | ✅ 已完成 | 含表/API/测试清单、迁移顺序、验收改动、边界检查清单 |
| `memory.js` 去掉 `import './cases.js'`、门禁化 | ⏳ 未做（本轮无写权限） | 见 §3 步骤 2；属后续 R2 任务 |
| `db.js` 医疗表移出核心 `SCHEMA_SQL` | ⏳ 未做（本轮无写权限） | 见 §3 步骤 3；属后续 R2 任务 |
| `entities.js` / `context.js` 医疗措辞与匿名病例 | ⏳ 未做（本轮无写权限） | 见 §1.4；属后续 R3 任务 |
| 测试分层（core gate / medical suite） | ⏳ 未做（本轮无写权限，禁止改 test/） | 见 §4.3 |

> 本轮把「归属标记」先落地，让后续迁移有唯一事实来源；因为 `memory.js`、`db.js`、`test/` 不在本轮写权限内，解耦的实质改动留到 R2/R3，顺序见 §3。

---

## 1. 审计：当前哪些表 / API / 测试属于医疗扩展

### 1.1 Schema（`src/db.js`）

| 对象 | 位置 | 性质 | 处置 |
|---|---|---|---|
| 表 `cases` | `src/db.js:414-427` | 医疗扩展（病例） | 移出核心 schema，由扩展自建 |
| 表 `encounters` | `src/db.js:428-441` | 医疗扩展（就诊） | 同上 |
| 表 `case_notes` | `src/db.js:443-455` | 医疗扩展（症状/诊断/药物/检查要点） | 同上 |
| 索引 `idx_cases_patient` | `src/db.js:723` | 医疗扩展 | 随表移出 |
| 索引 `idx_encounters_case` | `src/db.js:724` | 医疗扩展 | 随表移出 |
| 索引 `idx_case_notes_case` | `src/db.js:725` | 医疗扩展 | 随表移出 |
| 注释「实体（患者/客户/项目/宠物…）」 | `src/db.js:304-306` | 医疗语义出现在核心 `entities` 注释 | 改为通用措辞（R3） |
| `entities.session_id` 补列 | `src/db.js:803-804` | 核心列，但用途是「匿名病例」 | 列保留（核心兼容），匿名病例逻辑属扩展（R3） |
| 迁移说明 | `docs/MIGRATION-phase2-4.md:10-13` | 医疗表自动建表流程 | 改标为可选扩展迁移 |
| Phase 2.4 设计 | `docs/DESIGN-phase2-case.md` | 医疗模型设计 | 标注「可选领域扩展」，不计入 Phase 2 验收 |

医疗表总量：**3 张表 + 3 条索引**，全部写在核心 `SCHEMA_SQL` 数组里（与 Entity/Episode 表混排），这是「反向污染核心 schema」的具体形态。

### 1.2 服务层（`src/memory.js`）

| 符号 | 位置 | 性质 |
|---|---|---|
| `import { createCaseStore } from './cases.js'` | `src/memory.js:51` | **核心 import 医疗模块（必须解除）** |
| `let caseRegistry` | `src/memory.js:774` | 医疗仓库懒加载槽位 |
| `caseStore()`（懒创建） | `src/memory.js:1000-1006` | 医疗模块唯一入口 |
| `reset()` 清表 `cases` / `encounters` / `case_notes` | `src/memory.js:3448-3451` | 核心流程硬依赖医疗表 |
| `caseCreate` | `src/memory.js:3997-4002` | 医疗 API |
| `caseGet` | `src/memory.js:4003-4008` | 医疗 API |
| `caseList` | `src/memory.js:4009-4014` | 医疗 API |
| `caseForPatient` | `src/memory.js:4015-4020` | 医疗 API |
| `caseSetStatus` | `src/memory.js:4021-4027` | 医疗 API |
| `caseResolve` | `src/memory.js:4028-4034` | 医疗 API |
| `encounterCreate` | `src/memory.js:4035-4040` | 医疗 API |
| `encounterList` | `src/memory.js:4041-4046` | 医疗 API |
| `caseAddNote` | `src/memory.js:4047-4052` | 医疗 API |
| `caseNotes` | `src/memory.js:4053-4058` | 医疗 API |
| `caseTimeline` | `src/memory.js:4059-4064` | 医疗 API |
| `caseRegistry = null`（释放/关闭库） | `src/memory.js:3498`、`src/memory.js:3528` | 医疗槽位清理 |
| 注释医疗措辞 | `src/memory.js:1615`、`1655`、`3699`、`3712` | 文档/命令注释（`/brain patient`） |
| 指代门控正则含「患者/病例/病」 | `src/memory.js:3900` | 通用指代逻辑里的医疗词表（R3 拆成词表注入） |

**关键风险点：** `src/memory.js:3448-3451` 在核心 `reset()` 里无条件 `DELETE FROM cases/encounters/case_notes`。只要表不存在（扩展未启用）就会抛 SQL 错，把整个 reset 打挂 —— 这是「核心依赖医疗表」最硬的证据，也是迁移时第一优先要拆的点。

核心 API 共 **11 个**（`caseCreate/caseGet/caseList/caseForPatient/caseSetStatus/caseResolve/encounterCreate/encounterList/caseAddNote/caseNotes/caseTimeline`）。

### 1.3 领域实现（`src/cases.js`，本轮只加注释/常量）

| 内容 | 位置（含本轮标注后的行号） |
|---|---|
| 模块头 + 领域归属标注 | `src/cases.js:1-21` |
| `DOMAIN_KEY = 'medical'` / `OPTIONAL = true` | `src/cases.js:24-28` |
| 状态/类型常量（医疗专用） | `src/cases.js:30-33` |
| 病例状态机 `CASE_TRANSITIONS` | `src/cases.js:35-40` |
| `assessCaseContinuity()` 纯函数（复用/新建/歧义） | `src/cases.js:75-103` |
| `createCaseStore()` | `src/cases.js:105` |
| SQL 依赖 `cases` / `encounters` / `case_notes` | `src/cases.js:106`、`109`、`120`、`122`、`270`、`346`、`391`、`406` |
| `patientById()`（要求 `entities.kind='patient'` 且 active/merged 解析） | `src/cases.js:200-210` |
| `create` / `list` / `patientCases` / `setStatus` | `src/cases.js:212`、`253`、`276`、`280` |
| `createEncounter` / `encounters` | `src/cases.js:298`、`341` |
| `addNote` / `notes` / `timeline` | `src/cases.js:353`、`395`、`413` |
| `resolveForPatient()`（医疗连续性判断） | `src/cases.js:428-473` |
| 对外返回对象（11 个方法） | `src/cases.js:475-488` |

### 1.4 相邻医疗耦合（不在本轮写权限内，但决定了后续迁移工作量）

| 位置 | 内容 | 归类 |
|---|---|---|
| `src/entities.js:31-33` | `患者/病人/病号 → kind='patient'` 身份前缀 | 医疗（类型词表） |
| `src/entities.js:44-58` | `ENTITY_FACT_KINDS = 主诉/症状/辨证/治法/处方/医嘱/复诊/检查/过敏/备注` | **医疗（中医结构化字段）** |
| `src/entities.js:68-76` | `ENTITY_EXTRACT_PROMPT`：医患对话的 LLM 抽取提示词 | **医疗（提示词）** |
| `src/entities.js:180-217` | `CASE_SYMPTOM_TERMS`（54 个症状词）、`CASE_CONTEXT_RE`、`CASE_SWITCH_RE`、`extractCaseAnchor()` | 医疗（匿名病例锚） |
| `src/entities.js:371` | 人名门槛对 `patient/client/person` 的区别处理 | 医疗标签影响通用规则 |
| `src/entities.js:441`、`483-500` | `kindLabelOf()` 中 `patient→患者`、`case→病例` | 医疗标签 |
| `src/entities.js:954-1054` | 匿名病例：`sessionCase` / `createCase` / `currentCase` / `ensureSessionCase` / `upgradeCaseToEntity` | 医疗（v2.3.3） |
| `src/entities.js:1106-1128`、`1257-1280` | 采集轮次时的病例锚/换人/升级流程 | 医疗（自动流程） |
| `src/entities.js:1358-1361` | store 导出上述 5 个匿名病例 API | 医疗 API |
| `src/episodes.js:14` | `EPISODE_TYPES` 含 `'case'` | 医疗枚举值混入通用 Episode 类型 |
| `src/episodes.js:37` | `PARTICIPANT_ROLES` 含 `patient` / `doctor` | 医疗枚举值混入通用参与者角色 |
| `src/context.js:2355-2356` | `/brain patient|entity|对象` 命令分发 | 医疗命令入口 |
| `src/context.js:3030-3053` | `patientView()`（档案视图） | 医疗视图 |
| `src/context.js:3077-3083` | `patient/client/project/pet` 标签分支 | 医疗分支 |
| `test/case.test.mjs:144/155/174/191/223/236/239` | 匿名病例 12 项（`sessionCase`/`currentCase`/`upgradeCaseToEntity`） | 医疗测试 |

> `src/plugins/*`（memory/context/mood/persona/util）、`index.js`、`ui/*`、`locale/*` **零医疗引用**：已用 `findstr /n /i "patient case encounter"` 核验，仅 `ui/client.js:440` 的 `hintKey` 误匹配，无关。插件层是干净的，这降低了迁移成本。

### 1.5 测试归属（当前 29 个入口中的医疗部分）

| 测试 | 医疗相关项 | 归属判定 |
|---|---|---|
| `test/phase2-4.test.mjs`（1-249，13 项） | 全部（创建/生命周期/多病例/就诊幂等/要点时间线/连续性/冲突/歧义/隔离/未绑定/归属） | **医疗扩展套件**，Phase 2 门禁不得依赖 |
| `test/phase2-5.test.mjs`（10 项） | 真医疗：M6（`:160-176`，`caseCreate`）、M7（`:178-186`，`encounterCreate`）；仅借标签：M1（`:119-120`）、M2（`:132`）用 `kind='patient'` 当示例实体（S2/S2-merged 已用 `kind='person'`） | 混合：项 1/2/3/4/6/9/10 纯通用；项 7/8 拆入医疗套件；借标签两项改 `person` 即可 |
| `test/review-followup.test.mjs` | `:125-128`（合并患者建病例）、`:227-228`（读取侧病例） | 混合：这两项属医疗 |
| `test/case.test.mjs`（12 项） | 全部（匿名病例） | **医疗扩展套件** |
| `test/phase2-1.test.mjs:114-115` | 用 `kind='patient'` 当示例实体（改名/删除标签会破坏） | 通用测试，仅借标签 |
| `test/phase2-2.test.mjs:65-114、177-192` | 用患者实体 + `role:'patient'` 参与者 | 通用测试，借标签 |
| `test/phase2-3.test.mjs:65-92、118-119` | 用患者实体与「那个病人/病患」别名 | 通用测试，借标签 |
| `test/phase3-1.test.mjs:65-220` | 用患者实体做 Observation/Belief 主体 | 通用测试，借标签 |
| `test/entity.test.mjs:32/37/66/82/100-110/161/191/285-286` | `kind='patient'`、`kindLabelOf('patient')==='患者'` | 通用测试，借标签 |
| `test/fixes.test.mjs:292` | `kind:'patient'` | 通用测试，借标签 |
| `test/isolation.test.mjs`、`test/scope.test.mjs`、`test/e2e.mjs`、`test/smoke.mjs` | 无 cases/encounters 依赖 | 纯通用 |
| `test/competence.test.mjs:466`、`test/fixes.test.mjs:180`、`test/phase3-6.test.mjs:283`、`test/smoke.mjs:927-941` | 调 `memory.reset()` / `/brain reset confirm` | 通用测试，但**被 `memory.js:3449-3451` 的医疗表 DELETE 间接绑定** |

三条结论：

1. 真正「医疗验收」的只有 `phase2-4`（13 项）+ `case`（12 项）+ `phase2-5` 的 2 项（M6/M7）+ `review-followup` 的 2 项；
2. `phase2-1/2-2/2-3/3-1/entity/fixes` 只是**借 `kind='patient'` 当示例**，属于通用测试，但会被「删除 patient 标签」误伤；
3. `reset()` 的四条清理语句让 4 个纯通用测试也隐式依赖医疗表 —— 解耦必须同步处理，否则医疗扩展关掉后 reset 直接崩。

---

## 2. 通用核心保留项 vs 医疗扩展移出项

### 2.1 保留核心（Phase 2 验收范围）

| 概念 | 实现位置 | 状态 |
|---|---|---|
| Entity（持续存在的人/对象） | `src/db.js:307-339`、`src/entities.js`、`src/memory.js` 实体 API | 保留 |
| Alias（实体别名） | `src/db.js:344-355`、`entityAddAlias` / `entityAliases` | 保留 |
| Character Entity Knowledge | `src/db.js:359-369`、`entityKnowledge*` | 保留 |
| Episode（有边界的经历/事件） | `src/db.js:373-410`、`src/episodes.js`、`episodeCreate/episodeList/episodeLinkEntity/episodeForEntity` | 保留（但 `EPISODE_TYPES`/`PARTICIPANT_ROLES` 的医疗枚举值 R3 处理） |
| Episode Participants | `episode_entities`（`src/db.js:390-399`） | 保留 |
| Memory ↔ Entity/Episode 关联 | `entity_facts` / `entity_turns` / Episode 关联 API | 保留 |
| Reference Resolver / 合并 / 歧义 / 纠错 | `src/resolver.js`、`src/entities.js` 的 merge/ambiguous 逻辑 | 保留 |
| 实体身份分层（公共 vs 私人） | ARCHITECTURE-unified §4 末段；`character_entity_knowledge` 私有性 | 保留并补测试 |

### 2.2 移出核心（医疗扩展）

| 概念 | 当前实现位置 | 移出后归属 |
|---|---|---|
| Patient | `entities(kind='patient')`（表是核心的，语义是医疗的） | 扩展只**约定** kind 取值，不再占用核心类型词表 |
| Case / 病例生命周期 | `cases` 表 + `src/cases.js:280-296` | `medical` 扩展 |
| Encounter / 就诊 | `encounters` 表 + `src/cases.js:298-351` | `medical` 扩展 |
| Diagnosis / Medication / 检查结果 | `case_notes.kind`（`src/cases.js:32`）+ `ENTITY_FACT_KINDS` | `medical` 扩展 |
| 病例时间线 | `src/cases.js:413-422` | `medical` 扩展 |
| 匿名病例（按症状建对象） | `src/entities.js:954-1054`、`src/context.js:3030-3053` | `medical` 扩展 |
| 医疗提示词/字段白名单 | `src/entities.js:44-76` | 通用核心只保留「结构化字段白名单」机制，具体词表由扩展注入 |

### 2.3 为什么必须移出（三条判据）

1. **概念唯一职责**：ARCHITECTURE-unified §2 定义 Episode 不得被重新定义为「项目/任务」，同理 Case 也不能成为「会话级对象容器」；医疗模型把「事项」塞进 Entity，会与 Phase 4 的 Continuity Record 职责冲突。
2. **反向污染**：医疗表在核心 `SCHEMA_SQL` 内（`src/db.js:414-455`），核心 `reset()` `DELETE` 医疗表（`src/memory.js:3449-3451`），核心 `import` 医疗模块（`src/memory.js:51`）—— 一旦医疗 schema 演进就要动核心。
3. **验收可替代性**：`phase2-4` 的 13 项里有 9 项本质是「同一实体多段 Episode / 参与者不混淆 / 幂等 / 歧义不擅自选择 / 角色隔离」，这些用软件项目、人物、公司、生活事件同样能测（§4.2），不需要医疗表。

---

## 3. 迁移顺序

原则：**先标记 → 再门禁 → 再独立目录 → 再测试分层 → 最后文档收口**，每一步都可单独回滚，且每步完成后 `phase2-1/2-2/2-3` 必须仍全绿。

### 步骤 1：标记（本轮 ✅ 已完成）

- `src/cases.js:1-28`：模块头声明 medical domain extension（可选）+ `DOMAIN_KEY='medical'` + `OPTIONAL=true`。
- 本文件 `docs/PHASE2-scope-revision.md`：唯一事实来源。
- 不改任何函数、不改表、不改测试。
- 验证：`node test/phase2-4.test.mjs`、`node test/phase2-5.test.mjs`、`node test/case.test.mjs` 全绿（本节 §6 有实测）。

### 步骤 2：配置门禁（R2，需改 `memory.js` / `config.js`）

目标：未启用医疗扩展时，核心不 import、不建表、不 DELETE 医疗表。

1. `src/config.js` 的 `DEFAULT_MEMORY_CONFIG`（`src/config.js:37` 起）新增域开关：
   ```js
   /** v3.5.0：领域扩展开关。默认全关，核心只依赖通用 Entity/Episode。 */
   domains: { medical: false },
   ```
   在 `normalizeMemoryConfig` 里归一化为布尔，未识别键记 warning（沿用该文件既有做法）。
2. `src/memory.js:51` 的静态 import 改为**条件动态加载**：
   ```js
   let casesModule
   async function loadCaseStore() {
     if (!config.domains?.medical) return null
     casesModule ??= await import('./cases.js')
     return casesModule.createCaseStore({ db: handle.db, log })
   }
   ```
   惰性函数 `caseStore()`（`src/memory.js:1000-1006`）改为返回 `null`（未启用时）；11 个 `case*/encounter*` API 已按 `if (!store) return null / [] / {ok:false}` 写好降级分支（`src/memory.js:3997-4064`），无需改形状。
3. `src/memory.js:3448-3451` 的 `DELETE` 改为**表存在性守卫**：
   ```js
   for (const table of ['cases', 'encounters', 'case_notes']) {
     if (tableExists(handle.db, table)) handle.db.exec(`DELETE FROM ${table}`)
   }
   ```
   （`tableExists` 用 `SELECT 1 FROM sqlite_master WHERE type='table' AND name=?`。）
4. 验证：
   - 关域：`node test/phase2-1.test.mjs`、`phase2-2`、`phase2-3`、`entity`、`isolation`、`scope`、`smoke` 全绿（`smoke` 含 reset 用例）；
   - 开域：`phase2-4`、`phase2-5`、`case` 全绿。

### 步骤 3：独立目录 / 插件（R2-R3）

1. 新建 `src/extensions/medical/index.js`（或 `src/plugins/medical.js`）：
   - 自建 schema：把 `src/db.js:411-455` 的三张表 + `:722-725` 的三条索引挪到扩展内的 `ensureMedicalSchema(db)`（`CREATE TABLE IF NOT EXISTS` 幂等，仍用核心连接）；
   - 搬 `src/cases.js` 全部内容为扩展实现，`DOMAIN_KEY`/`OPTIONAL` 作为注册元数据；
   - 注册到 Domain Registry（Phase 4 预留）：`{ key: 'medical', optional: true, schemaVersion, ensureSchema, mount(memory) }`。
2. 核心 `src/db.js` 的 `SCHEMA_SQL` 删除上述 3 表 3 索引（**注意**：`entities.session_id`（`src/db.js:804`）保留，它是核心列）；`ensureSchema()`（`src/db.js:791`）在域启用时调用扩展的 `ensureMedicalSchema`。
3. 匿名病例（`src/entities.js:954-1054`）与医疗词表/提示词（`src/entities.js:44-76`、`180-217`）改为**注入式**：核心只留 `extractCaseAnchor` 钩子点，具体 `CASE_SYMPTOM_TERMS` / `ENTITY_FACT_KINDS` / 提示词由扩展提供。
4. 枚举解耦：`src/episodes.js:14` 的 `'case'` 与 `:37` 的 `patient/doctor` 保留为「扩展可注册的合法值」，核心默认集合不含医疗值（避免旧数据读取失败：读取时放宽、写入时按注册表校验）。
5. `/brain patient`（`src/context.js:2355-2356`、`3030-3053`）改为扩展注册的子命令；未启用时回落到 `/brain entity` 的通用档案视图。

### 步骤 4：测试分层（R2）

1. 通用门禁套件（必须全绿才可发布）：`phase1`、`phase2-1`、`phase2-2`、`phase2-3`、`phase2-6-generic`（新增，见 §4.2）、`entity`、`isolation`、`scope`、`smoke`、`e2e`。
2. 医疗扩展套件（可选、独立入口）：`phase2-4`、`case`、以及从 `phase2-5` 拆出的 `phase2-5-medical`（只含 M6/M7 两项：`:160-186`）。
3. `test/phase2-5.test.mjs` 拆分原则：保留通用断言（S1/S2/S2-merged/M4/M5/L2）在原文件；把 `M6`（`test/phase2-5.test.mjs:160-176`）、`M7`（`:178-186`）移到医疗套件；`M1`（`:119-120`）与 `M2`（`:132`）的 `kind:'patient'` 改成 `person` 后留在通用门禁。
4. `memory.reset()` 相关用例（`test/competence.test.mjs:466`、`test/fixes.test.mjs:180`、`test/phase3-6.test.mjs:283`、`test/smoke.mjs:927-941`）在「关域」配置下必须全绿 —— 这是步骤 2 守卫的验收点。

### 步骤 5：文档收口（R3）

- 本文件（唯一事实来源）；
- `docs/MIGRATION-phase2-4.md` 顶部加「可选医疗扩展，非 Phase 2 核心迁移」；
- `docs/DESIGN-phase2-case.md` 标注领域扩展；
- `docs/PHASE2-EVIDENCE.md` 第 2.6 节（`docs/PHASE2-EVIDENCE.md:79-90`）改为「医疗扩展交付（不计入 Phase 2 验收）」；
- `README.md` / `CHANGELOG.md` 增加域开关说明；
- `docs/ARCHITECTURE-unified.md` §4 已是权威依据，不需改。

### 3.1 删除 / 改名会破坏哪些测试（破坏面清单）

| 动作 | 直接破坏 | 连带 |
|---|---|---|
| 删除 `src/cases.js` 或 `createCaseStore` | `test/phase2-4.test.mjs` 13 项全挂；`test/phase2-5.test.mjs` 项 7、8 挂（`caseCreate`/`encounterCreate` undefined） | `test/case.test.mjs` 不受影响（它测 `entities(kind='case')`，不是本文件） |
| 删除 `cases` / `encounters` / `case_notes` 表 | `test/phase2-4.test.mjs` 全挂；`test/phase2-5.test.mjs:160-186` 挂 | **`memory.reset()` 抛错** → `test/competence.test.mjs:466`、`test/fixes.test.mjs:180`、`test/phase3-6.test.mjs:283`、`test/smoke.mjs:927-941` 连带挂（因为 `src/memory.js:3449-3451` 无条件 DELETE） |
| 删除 `memory.case*` / `encounter*` 11 个 API | 同上 + `test/review-followup.test.mjs:125-128`、`:227-228` 挂 | 外部调用方（`/brain` 未用，`src/context.js` 未调用）无影响 |
| 表改名 `cases` → `medical_cases` 等 | `src/cases.js` 内 8 处 SQL（`106/109/120/122/270/346/391/406`）全部失效 → `phase2-4`、`phase2-5` 医疗项全挂 | `src/memory.js:3449-3451` 若不同步改会抛错 |
| API 改名 `caseCreate` → `medicalCaseCreate` | `test/phase2-4.test.mjs`（约 30 处调用）、`test/phase2-5.test.mjs:164/173/180-181`、`test/review-followup.test.mjs:125/227` 全挂 | 无生产调用方，改名成本低 |
| 删除 `kind='patient'` 支持（`src/entities.js:31-33`、`483-484`） | `test/phase2-1.test.mjs:114-115`、`test/phase2-2.test.mjs:65`、`test/phase2-3.test.mjs:65-92`、`test/phase3-1.test.mjs:65-220`、`test/entity.test.mjs:32/37/66/82/100-110/161/191/285-286`、`test/fixes.test.mjs:292`、`test/review-followup.test.mjs:67/105/111/119-120/221-222/347`、`test/case.test.mjs:187/238` 全挂 | 这些是通用测试「借标签」，应改为 `kind='person'/'project'` 而不是删除标签 |
| 删除 `EPISODE_TYPES` 的 `'case'`（`src/episodes.js:14`） | 无测试直接断言该枚举值，但历史库行读取可能失败（`episodeCreate` 落库旧值） | `test/phase2-2.test.mjs` 使用 `'task'/'event'`，不受影响 |
| 删除 `PARTICIPANT_ROLES` 的 `patient/doctor`（`src/episodes.js:37`） | `test/phase2-2.test.mjs:76/107/177` 使用 `role:'patient'`，落库校验会变 `'other'` → 断言失败 | 与 `kind='patient'` 同批改 |
| 删除 `/brain patient`（`src/context.js:2355-2356`） | 无测试覆盖该子命令（`test/isolation.test.mjs:473-493` 只测 `character/user`） | `patientView` 渲染断言仅在 `smoke`/`e2e` 中间接；建议迁移时补一条「未启用域时不出现 patient 子命令」的断言 |
| 删除匿名病例（`src/entities.js:954-1054`） | `test/case.test.mjs` 12 项全挂；`test/phase2-5.test.mjs` 项 5（M2，`:132` 用 `kind='patient'` 建示例实体）会连带 | 匿名病例属医疗扩展，移出时 `test/case.test.mjs` 一并移入医疗套件 |

---

## 4. Phase 2 验收如何改为通用场景

### 4.1 通用场景矩阵（替换医疗场景）

| 场景 | Entity kind | Episode type | 参与者 role | 复用旧医疗验收点 |
|---|---|---|---|---|
| 软件项目（如「白鲸项目」） | `project` | `task` | `owner` | 同一项目多段独立迭代（对应「同一患者多段病例」）、参与人不混淆（对应「不同患者互不混淆」） |
| 人物（如「张三」「老李」） | `person`（默认） | `conversation` / `event` | `observer` | 别名解析、歧义不擅自选择（对应 `phase2-3` 场景） |
| 公司（如「恒星科技」） | `organization`（新增或复用 `client`） | `event` | `owner` | 公共实体身份可共享 entity_id、私人别名不共享（ARCHITECTURE-unified §4 身份分层） |
| 生活事件（如「买房」「搬家」「体检」） | `event` / `project` | `event` | `owner` | 时间范围、状态流转、幂等、来源溯源 |

约束：**通用验收不得依赖 `cases` / `encounters` / `case_notes` 三张表，也不得依赖 `kind='patient'`**。

### 4.2 替代验收清单（建议新增 `test/phase2-6-generic.test.mjs`，9 项）

| # | 验收项（通用） | 断言要点 | 替代的旧医疗项 |
|---|---|---|---|
| 1 | 同一实体多段独立 Episode | 项目 A 建两段 `task` Episode，标题/时间/参与者各自独立，`episodeList` 返回 2 条 | `phase2-4` 项 3「同一患者多段病例」 |
| 2 | 不同实体不混淆 | 项目 A、B 各自的 Episode/参与者/要点互不串；按 entity 过滤只返回自己的 | 项 4「不同患者…互不混淆」 |
| 3 | Episode 幂等 | 同一 `source_turn_id` 建两次只留一条；关联不重复 | 项 5「就诊幂等」 |
| 4 | 时间线排序 | 参与者事件按 `started_at`/`occurred_at` 排序，来源类型（user_said/inferred/verified 的通用等价物）保留 | 项 6「要点时间线排序」 |
| 5 | 显式切换实体 → 新建 | `explicitSwitch` 时新建 Episode，不复用 | 项 7「显式换患者」 |
| 6 | 线索重叠 → 复用 | 同一主题词重叠时复用当前 open Episode | 项 8「症状重叠复用」 |
| 7 | 线索完全冲突 → 新建候选 | 两组主题词完全不重叠时新建 candidate，不合并 | 项 9「冲突保护」 |
| 8 | 多个 open Episode → ambiguous | 不擅自选择，返回候选 | 项 10 |
| 9 | 角色隔离 + 未绑定 fail-closed | A 不能读 B 的 Episode；未绑定会话创建/查询/解析全部拒绝；越权实体不能关联 | 项 11/12/13 |

门禁等价性：这 9 项覆盖了 `phase2-4` 13 项中的 11 项（剩 2 项是 Case/Encounter 特有的生命周期与状态机，属扩展自测）。

### 4.3 套件分层与门禁

```
# Phase 2 通用门禁（必须全绿）
node test/phase1.test.mjs
node test/phase2-1.test.mjs
node test/phase2-2.test.mjs
node test/phase2-3.test.mjs
node test/phase2-6-generic.test.mjs   # 新增：通用场景验收
node test/entity.test.mjs
node test/isolation.test.mjs
node test/scope.test.mjs
node test/smoke.mjs

# medical domain extension（可选，不计入 Phase 2 门禁）
node test/phase2-4.test.mjs
node test/case.test.mjs
node test/phase2-5-medical.test.mjs   # 从 phase2-5 拆出
```

`docs/PHASE2-EVIDENCE.md` 的「Phase 2 已全部交付」表述改为：通用核心（2.1/2.2/2.3）已交付并门禁；2.4 医疗模型降级为可选扩展，证据保留但不作验收项。

### 4.4 医疗只作可选：加载与默认值

- 默认 `domains.medical = false`：不建 `cases`/`encounters`/`case_notes`，`/brain patient` 不注册，匿名病例不启用；
- 启用方式：配置 `domains: { medical: true }`（或 Domain Registry 显式 `mount('medical')`）；
- 未启用时 `memory.case*` / `encounter*` 返回 `null` / `[]` / `{ok:false, reason:'unavailable'}`（现有降级分支已就绪，`src/memory.js:3997-4064`），**不抛错**；
- 启用后行为与 v3.4.1 完全一致（`src/cases.js` 未改行为）。

---

## 5. 明确 core 不得 import cases/medical 的检查清单

### 5.1 硬规则（R3 完成后必须为 0）

1. **禁止 import**：`src/*.js`（除 `src/extensions/**`）与 `src/plugins/*` 不得出现 `from './cases.js'` / `from '../extensions/medical/'`。
2. **禁止建表**：`src/db.js` 的 `SCHEMA_SQL` 不得含 `cases` / `encounters` / `case_notes` 及其索引。
3. **禁止直接 SQL**：核心代码不得出现 `FROM cases` / `FROM encounters` / `FROM case_notes`（含 `DELETE FROM`）。
4. **禁止核心流程依赖**：`memory.reset()` / `archive` / `consolidate` / `collect` 不得无条件操作医疗表。
5. **禁止医疗类型词表进入核心枚举**：核心默认集合不含 `patient` / `case` / `doctor`（只允许作为「扩展注册的合法值」在读取时容忍）。
6. **禁止医疗提示词进入核心**：`src/entities.js` 默认提示词不得含「主诉/辨证/处方/医患」等词（改为扩展注入）。
7. **禁止核心测试依赖医疗数据**：`phase1`、`phase2-1/2-2/2-3`、`phase2-6-generic`、`entity`、`isolation`、`scope` 不得调用 `caseCreate`/`encounterCreate`，不得断言 `kind='patient'`（改用 `person`/`project`/`organization`）。
8. **允许的唯一方向**：扩展 → 核心（扩展可 import `db.js`/`store.js`/`memory.js` 的通用能力），核心 → 扩展只能通过注册表接口（`mount(ctx)` / `ensureSchema(db)`），不得静态 import。

### 5.2 可执行检查（当前基线 → 目标）

| 检查 | 命令 | 当前基线（v3.4.1） | 目标 |
|---|---|---|---|
| 核心 import 医疗模块 | `findstr /s /n /c:"from './cases.js'" src\*.js src\plugins\*.js` | 1 处：`src/memory.js:51` | 0（仅 `src/extensions/medical/**` 内部允许） |
| 核心直写医疗表名 | `findstr /n /c:"FROM cases" /c:"FROM encounters" /c:"FROM case_notes" src\*.js` | 8 处（全在 `src/cases.js`）+ `src/memory.js:3449-3451` 的 3 处 `DELETE FROM` | 仅 `src/extensions/medical/**` |
| 核心 schema 含医疗表 | `findstr /n /c:"CREATE TABLE IF NOT EXISTS cases" /c:"CREATE TABLE IF NOT EXISTS encounters" /c:"CREATE TABLE IF NOT EXISTS case_notes" src\db.js` | 3 处（`414`/`428`/`443`），索引 `723-725` | 0 |
| 核心医疗 API | `findstr /n /c:"caseCreate(" /c:"encounterCreate(" src\*.js src\plugins\*.js` | 仅定义于 `src/memory.js:3997` / `:4035`；核心内部与插件层无调用点 | 改为注册表代理（`domainCall('medical','caseCreate')`）或移出核心 |
| 核心测试医疗依赖 | `findstr /n /i "caseCreate encounterCreate kind: 'patient'" test\phase2-1.test.mjs test\phase2-2.test.mjs test\phase2-3.test.mjs` | `patient` 标签 12 处 | 0（改 `person`/`project`） |
| 插件层是否干净 | `findstr /n /i "patient case encounter" src\plugins\*.js` | 0（已核验） | 保持 0 |

### 5.3 方向矩阵

| 方向 | 允许 | 说明 |
|---|---|---|
| core → extension（静态 import） | ❌ | 本清单第 1 条 |
| core → extension（注册表接口） | ✅ | `mount` / `ensureSchema` / `callDomain` 三种窄接口 |
| extension → core 通用能力 | ✅ | `db.js`、`store.js`、`memory.js` 的通用 API、Boundary |
| extension → 其他 extension | ⚠️ | 需通过 Domain Registry 声明依赖，禁止直接 import |
| 测试 core → 医疗扩展 | ❌ | 通用门禁套件不得依赖医疗表/API |

### 5.4 建议的 CI 门禁脚本（`tools/check-domain-boundary.mjs`，R2 引入）

```js
// 伪代码：失败即 exit 1
const CORE = ['src/db.js', 'src/memory.js', 'src/entities.js', 'src/episodes.js',
              'src/resolver.js', 'src/context.js', ...plugins]
const FORBIDDEN = [
  /from\s+['"].*cases\.js['"]/,
  /from\s+['"].*extensions\/medical/,
  /CREATE TABLE IF NOT EXISTS (cases|encounters|case_notes)\b/,
  /\b(FROM|DELETE FROM)\s+(cases|encounters|case_notes)\b/,
]
for (const file of CORE) {
  const text = read(file)
  for (const re of FORBIDDEN) if (re.test(text)) fail(`${file} 违反域边界：${re}`)
}
```

---

## 6. 本轮改动与验证证据

### 6.1 改动清单（严格限定写权限）

| 文件 | 改动 |
|---|---|
| `src/cases.js` | 仅 `:1-21` 头部注释（新增「medical domain extension（可选）」四段标注）+ `:24-28` 新增 `export const DOMAIN_KEY = 'medical'` / `export const OPTIONAL = true`。**零函数改动、零表改动、零 API 改名**。 |
| `docs/PHASE2-scope-revision.md` | 本文件（新建） |

未触碰：`src/memory.js`、`src/db.js`、`src/entities.js`、`src/context.js`、`src/episodes.js`、`test/**`、`package.json`、`index.js`、`ui/**`。未做任何 git 提交（本机 PATH 中无 `git` 命令，已核验）。

### 6.2 实测（Node：`primary-runtime/.../node.exe`，工作目录 `dsh-brain-main`）

| 命令 | 退出码 | 结果 |
|---|---|---|
| `node test/phase2-4.test.mjs` | **0** | `全部通过：13 项`（改动后复跑，与改动前一致） |
| `node test/phase2-5.test.mjs` | **0** | `全部通过：10 项` |
| `node test/case.test.mjs` | **0** | `全部通过：12 项`（附加验证：匿名病例未受影响） |

改动前后 `phase2-4` 均为 13 项通过、`phase2-5` 均为 10 项通过，证明「只加注释与常量」没有改变运行时行为。

### 6.3 复跑命令

```powershell
cd C:\Users\Administrator\Documents\deepseek-harness\default-workspace\dsh-brain-main
& "C:\Users\Administrator\AppData\Local\Programs\DSH NEXT\resources\runtime\x64\primary-runtime\dependencies\node\bin\node.exe" test/phase2-4.test.mjs
& "C:\Users\Administrator\AppData\Local\Programs\DSH NEXT\resources\runtime\x64\primary-runtime\dependencies\node\bin\node.exe" test/phase2-5.test.mjs
```

---

## 附录 A：行号索引（v3.4.1 + 本轮标注）

- 医疗表：`src/db.js:414-455`；索引：`src/db.js:723-725`；补列：`src/db.js:803-804`
- 医疗服务：`src/memory.js:51`、`774`、`1000-1006`、`3448-3451`、`3498`、`3528`、`3993-4064`
- 医疗实现：`src/cases.js:1-28`（标注）、`75`、`105-135`、`200-210`、`212`、`253`、`276`、`280`、`298`、`341`、`353`、`395`、`413`、`428-488`
- 相邻耦合：`src/entities.js:31-33`、`44-76`、`180-217`、`371`、`441`、`483-500`、`954-1054`、`1106-1128`、`1257-1280`、`1358-1361`
- 枚举耦合：`src/episodes.js:14`、`37`
- 命令/视图：`src/context.js:2355-2356`、`3030-3053`、`3077-3083`
- 医疗测试：`test/phase2-4.test.mjs:1-249`、`test/phase2-5.test.mjs:160-186`、`test/review-followup.test.mjs:125-128`、`227-228`、`test/case.test.mjs:1-249`
- 配置入口：`src/config.js:37`（`DEFAULT_MEMORY_CONFIG`）、`src/db.js:791`（`ensureSchema`）

## 附录 B：与统一架构文档的对应

| ARCHITECTURE-unified 条款 | 本文件落点 |
|---|---|
| §4 保留核心（Entity/Alias/Knowledge/Episode/Participants/Reference） | §2.1 |
| §4 移出核心（Patient/Case/Encounter/Diagnosis/Medication/检查/时间线） | §2.2、§1 |
| §4「现有 cases.js 标记为 medical domain extension（可选），不再作为 Phase 2 验收项」 | §0、§6.1 |
| §4「通用核心不得依赖医疗表；删除/重构时先保证通用 Entity/Episode 测试仍通过」 | §3、§3.1、§5 |
| §4「医疗扩展只能通过 Domain Extension 加载，不能反向污染核心 schema」 | §3 步骤 3、§5.3 |
| §4 实体身份分层 | §2.1 末行、§4.1 |
| §7 迁移顺序第 2 条 | 本文件整体 |
