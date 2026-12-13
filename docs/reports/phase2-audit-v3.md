# Phase 2 医疗解耦独立审查（v3）

**对象：** `@shenyue/dsh-brain` v3.8.0（`package.json` 版本号 3.8.0），仓库 `dsh-brain-main`，声称 commit `5a91e2f`。
**基准：** `docs/ARCHITECTURE-unified.md` §4 / §7.2、`docs/PHASE2-scope-revision.md`（v3.7.2 实施记录）。
**Node：** `v24.22.3`（DSH 运行时内置 node）。
**审查日期：** 2026-12-14（Asia/Shanghai）。
**方式：** 只读静态审查 + 独立行为脚本（26 项）+ 37 个测试入口独立进程复跑。**未修改任何源码/测试。**
**限制：** 本机没有 `git` 命令，无法核对工作区与 `5a91e2f` 的差异，也无法确认工作区是否干净；以下结论针对**当前工作区内容**。

---

## 0. 结论摘要

| # | 检查项 | 结论 | 一句话证据 |
|---|---|---|---|
| 1 | 核心 `db.js` 的 `SCHEMA_SQL`/`INDEX_SQL` 无医疗表；`memory.js` 无静态 import；`cases.js` 是 shim；实际加载在 `extensions/medical` | **通过** | `src/db.js:411-414`、`:682` 仅注释；医疗 DDL 全在 `src/extensions/medical/cases.js:47-93`；`src/cases.js` 14 行纯 re-export；`memory.js:81` 惰性 `require` |
| 2 | `domains.medical=false` 时：11 个 case API 不崩、`/brain patient` 不可用、实体抽取无医疗分支、Episode 无医疗枚举 | **功能通过，但有 3 个「关域仍出现医疗语义」的缺陷** | A3/A9/A7/A4 全 PASS；但 A11/A11b/A13/A14/D-01 复现关域残留（见 §3） |
| 3 | 医疗开启时行为回归 | **通过** | B1–B6 全 PASS；医疗套件 phase2-4(13)/phase2-5(10)/case(12)/review-followup(24) 开域全绿 |
| 4 | `phase2-generic` 是否覆盖通用核心 | **部分覆盖** | 覆盖 Entity/Alias/Episode/隔离/幂等/11 API 降级/reset；缺枚举层、命令层、提示词层、旧库层（§2.7、D-13） |
| 5 | 残余：consolidator 提示词、continuity `DOMAIN_KEYS`、db/config 注释、测试 patient 示例 | **部分未清** | consolidator 提示词已修、**解析侧未修**（D-01）；continuity 未修（D-03）；db/config 注释未修（D-06）；通用测试仍有 patient 示例（D-12） |
| 6 | 实际跑 phase2-1..5、case、generic、entity、全量 | **全绿** | 关键 8 套件退出码全 0；37 入口 0 失败（§4） |

**总体判断：** 行为级解耦（关域不建表、不加载模块、不抛错、命令门禁、枚举去医疗化）已经成立，**通用核心可以独立通过 Phase 2 验收**。但「关域后不再出现医疗语义」这一层还没闭环：**旧库数据的渲染、Phase 4 领域键、后台 LLM 解析白名单**三处仍会漏出医疗语义；`phase2-generic` 的 15 项覆盖不到这些层，所以当前测试全绿并不能证明它们不存在。缺陷/风险清单共 **24 条**（§3）：**P0 3 条、P1 10 条、P2 11 条**（P2 中 D-16/D-22/D-24 为设计/观察项，已逐条标注，不是功能缺陷）。

---

## 1. 审查环境与证据产物

| 产物 | 路径 | 说明 |
|---|---|---|
| 行为验证脚本 | `_review/verify-phase2-audit-v3.mjs` | 26 项，临时库 + 假 Cordis ctx，起 memory/context 两插件 |
| 行为验证结果 | `_review/phase2-audit-v3-results.json` | `total=26 failures=0`（含 5 项 `DEFECT-*`：PASS = 缺陷已复现） |
| 全量复跑脚本 | `_review/run-all-tests-v3.mjs` | 37 入口独立进程 |
| 全量结果 | `_review/phase2-run-all-v3.json`、`_review/phase2-run-all-v3.log` | `total=37 failed=0` |

复跑命令（工作目录 `dsh-brain-main`）：

```powershell
$node = 'C:\Users\Administrator\AppData\Local\Programs\DSH NEXT\resources\runtime\x64\primary-runtime\dependencies\node\bin\node.exe'
& $node _review/verify-phase2-audit-v3.mjs      # 26 项，0 失败
& $node _review/run-all-tests-v3.mjs            # 37 入口，0 失败
& $node test/phase2-1.test.mjs                  # 10 项
& $node test/phase2-2.test.mjs                  # 10 项
& $node test/phase2-3.test.mjs                  # 11 项
& $node test/phase2-4.test.mjs                  # 13 项（显式开域）
& $node test/phase2-5.test.mjs                  # 10 项（显式开域）
& $node test/case.test.mjs                      # 12 项（显式开域）
& $node test/phase2-generic.test.mjs            # 15 项（默认关域）
& $node test/entity.test.mjs                    # 27 项（低层默认医疗开）
```

---

## 2. 逐项核查

### 2.1 核心 schema（`src/db.js`）

| 核查点 | 结论 | 行号 / 证据 |
|---|---|---|
| `SCHEMA_SQL` 无 `cases`/`encounters`/`case_notes` | ✅ | 医疗表原位置改为注释：`src/db.js:411-414`；`grep "CREATE TABLE IF NOT EXISTS (cases\|encounters\|case_notes)"` 只命中 `src/extensions/medical/cases.js:48/62/77` |
| `INDEX_SQL` 无医疗索引 | ✅ | `src/db.js:681-682` 仅注释；3 条医疗索引只在扩展 `:90-92` |
| `tableExists` 守卫导出 | ✅ | `src/db.js:725-735`（只读 `sqlite_master`，异常 fail-closed） |
| `entities.session_id` 保留为核心列 | ✅（但注释仍医疗化） | 列定义 `src/db.js:307-320`；说明注释 `:304-306` 写「如医疗匿名病例」→ D-08 |
| 核心仍保留医疗专用索引 | ⚠️ | `src/db.js:663-664`：`idx_entities_session ON entities(kind, session_id)`，注释「v2.3.3：匿名病例按会话查」；通用路径不用 `entities.session_id`（`entities.js:1341-1365` 走 `entity_turns.session_id`）→ D-07 |
| `SCHEMA_VERSION` | 仍 14 | `src/db.js:33`；与文档 R7 一致（旧库医疗表不删、新库不建） |

**实测：** 关域新库 48 张表、109 条索引，无医疗表/索引（A1/A2）；开域首次医疗 API 调用后出现 3 表 + 3 索引（B1）。

### 2.2 服务层（`src/memory.js`）

| 核查点 | 结论 | 行号 / 证据 |
|---|---|---|
| 无静态 `import './cases.js'` | ✅ | `grep` 全 `src/` 只有注释提及 `cases.js`；import 图里没有医疗模块 |
| 惰性加载器 | ✅ | `createRequire` `:75`；`MEDICAL_CASES_MODULE='./extensions/medical/cases.js'` `:81` |
| `domains` 快照 | ✅ | `:789-790`（`Object.freeze`，默认 false）；service 暴露 `:3685` |
| `caseStore()` 门禁 | ✅ | `:1046-1067`：`handle===undefined || !medicalEnabled → null`；加载失败/导出非法 → 记日志降级，不抛 |
| `episodeStore()` 扩展枚举 | ✅ | `:1023-1035`：开域传 `domainTypes:['case']`、`domainRoles:['patient','doctor']`，关域传空 |
| 11 个医疗 API 降级 | ✅ | `:4167-4234`；实测返回值与文档 §1.2 完全一致（A3） |
| `reset()` 医疗表守卫 | ✅ 行为 / ⚠️ 结构 | `:3590-3593` 用 `tableExists` 逐表 `DELETE`，不删表；但**表名硬编码在核心** → D-04 |
| `entities()` 传 domains | ✅ | `:3869-3875` |
| reset 后缓存清理 | ✅ | `:3658-3665`（含 `caseRegistry=null`） |
| `domainRegistry` 按域注册 | ✅ | `:1169-1175`（`includeMedical: config.domains.medical===true`） |
| `domainRegistryRegisterMedical()` 门禁 | ⚠️ | `:4976-4978` 无域开关判断 → D-05 |

### 2.3 兼容 shim（`src/cases.js`）

✅ 14 行，只有注释 + `export * from './extensions/medical/cases.js'`（`src/cases.js:14`），无任何实现（`grep "createCaseStore("` 0 命中）。
✅ 实测 `casesShim.createCaseStore === medicalExtension.createCaseStore`（同函数引用），`MEDICAL_SCHEMA_SQL.length===6`（C1）。
✅ 包内零调用方（`grep` 只有注释与文档引用）。

### 2.4 领域实现（`src/extensions/medical/cases.js`）

| 核查点 | 结论 | 行号 |
|---|---|---|
| 领域标注 | ✅ | `:29-35`（`DOMAIN_KEY='medical'`、`OPTIONAL=true`、`EXTENSION_PATH`） |
| 自建 schema | ✅ | `:47-93`（3 表 + 3 索引）；`ensureMedicalSchema` `:99-101`；`createCaseStore` 首行建表 `:182` |
| 只依赖核心通用能力 | ✅ | 唯一 import `import { shortId } from '../../store.js'`（`:26`，C2 实测 import 列表 = `['../../store.js']`） |
| 开域行为 | ✅ | B2–B6：匿名病例、`patient/doctor` Episode、11 API 读写、`/brain patient`、reset 全通过 |
| 内部复制核心纯函数 | ⚠️ | `clamp01`/`oneLine` 在 `:115-124` 重新实现（与 `store.js:95-110` 等价，但 `oneLine` 无默认 `max`）→ D-15 |

### 2.5 关域行为（`domains.medical=false`，默认）

| 验收点（用户指定） | 结论 | 实测 |
|---|---|---|
| 11 个 case API 不崩 | ✅ | A3：`null/null/[]/[]/{ok:false,reason:'unavailable'}/{status:'unavailable',reason:'no-store'}/null/[]/null/[]/null`，`doesNotThrow` |
| `/brain patient` 不可用 | ✅ | A9：`kind:'error'`，文案「医疗扩展未启用（domains.medical=false）…」；`/brain patient 张三` 同样拒绝且不回显姓名；monkey-patch 计数确认**未调用** `entityList`/`entityProfile`（0/0） |
| `/brain entity` 通用入口 | ✅ | A10：旧 `kind='patient'` 渲染为「人物」，详情/列表均可用 |
| 实体抽取无医疗分支 | ✅ | A7：`患者张三今天复诊` → `[{kind:'person',name:'张三'}]`；`entityIngest` 后库内无 `case`/`patient` |
| 通用提示词无医疗词 | ✅ | A8：`buildEntityExtractMessages({domains:{medical:false}})` 与 `GENERIC_ENTITY_EXTRACT_PROMPT` 全等，且不含医患/主诉/辨证/处方/复诊 |
| Episode 核心枚举无 `case/patient/doctor` | ✅ | A4：`CORE_EPISODE_TYPES=['conversation','task','event','other']`、`CORE_PARTICIPANT_ROLES=['owner','observer','other']`、`episodeTypes()/participantRoles()` 不含医疗值 |
| 写入校验 / 读取放宽 | ✅ | A5：写 `type:'case'` → 落 `event`、`role:'patient'` → 落 `other`；A6：旧行 `episode_type='case'` 仍能按原值读取 |
| 不建医疗表 | ✅ | A1 |
| reset 兼容旧库残留医疗表 | ✅ | A12：手工造旧 `cases` 表 + 1 行数据 → `reset({backup:false})` 不崩、表保留、数据清空 |
| 旧库数据渲染 | ❌ | A11/A11b：核心注入段仍输出「【当前对象 · 旧患者甲（患者）】」「【当前对象 · 未命名患者（病例 · 头晕）】」→ D-02 |
| Phase 4 领域 | ❌ | A13：`continuityCreate({domainKey:'medical'})` 关域仍成功 → D-03 |
| Domain Registry | ⚠️ | A14：初始列表不含 medical（符合）；但 `domainRegistryRegisterMedical()` 仍可显式注册 → D-05 |
| 后台 LLM 字段解析 | ❌ | A15：`parseEntityExtraction(text)`（consolidator 的真实调用形态，`consolidator.js:362`）把通用 `要点/约定` 洗成 `备注`，反而保留 `主诉` → D-01 |

### 2.6 开域行为（`domains.medical=true`）

| 验收点 | 结论 | 实测 |
|---|---|---|
| 扩展自建 3 表 + 3 索引 | ✅ | B1（首次医疗 API 调用时触发，惰性建表见 D-16） |
| 实体抽取认 `patient` | ✅ | B2：`患者张三今天复诊` → `patient` |
| 匿名病例分支 | ✅ | B2：`患者头晕得厉害` → 新建 `kind='case'`，`kindLabel='病例'` |
| Episode 扩展枚举 | ✅ | B3：`type:'case'`、`role:'patient'` 原值写入 |
| 11 API 读写 + 角色隔离 | ✅ | B4：create/get/list/forPatient/encounter/note/timeline/setStatus/resolve 全通过；B 角色读不到 A 的病例 |
| `/brain patient` | ✅ | B5：列表 + 详情恢复原行为（「看详情：/brain patient <名字>」） |
| reset | ✅ | B6：医疗 + 通用表均清空 |

### 2.7 `phase2-generic` 覆盖评估

现有 15 项（`test/phase2-generic.test.mjs`）覆盖：默认配置（:82）、Entity 幂等（:93）、Alias/Resolver（:105）、歧义（:121）、多段 Episode（:161）、Episode 幂等（:171）、参与者（:180）、时间排序（:190）、生命周期（:199）、A/B 隔离（:210）、未绑定 fail-closed（:217）、不建医疗表（:227）、11 API 降级（:241）、抽取无医疗分支（:260）、reset（:273）。

**缺口（D-13）：**

| 缺口 | 为什么重要 | 对应本次复现的缺陷 |
|---|---|---|
| Episode 枚举层（`CORE_*` 常量、写 `case`→`event`、读放宽） | 文档 §5.1 #5 把「核心默认枚举不含医疗」列为硬规则，但无测试钉住 | 无（当前正确），但回归无保护 |
| `/brain patient` / `/brain entity` 命令层 | 文档 §7.3 自认「仓库内没有该命令测试」 | D-02 的同类风险 |
| 提示词选择 + 解析白名单 | 关域下「提示词通用、解析医疗」的错位正是 D-01 | **D-01** |
| 旧库兼容（残留医疗表 + `kind='patient'/'case'` 数据） | 真实升级路径；A11/A11b 证明会漏医疗文案 | **D-02** |
| `createEntityStore`/`parseEntityExtraction` 缺省语义 | 缺省=医疗开（R9），任何新调用点忘传 domains 就回到旧行为 | **D-01** 的根因 |
| Phase 4 `continuity` 领域键 | 关域仍可写 `medical` 域 | **D-03** |

结论：**覆盖了通用核心的「新建/读写/隔离/降级」，没有覆盖「枚举/命令/提示词/旧库/Phase 4」四层**，因此无法防止本轮复现的 P0/P1 缺陷回归。

### 2.8 残余扫描（用户点 4）

| 残余 | 状态 | 位置 |
|---|---|---|
| consolidator 提示词 | **半修**：`buildEntityExtractMessages` 已传 `domains`（`src/consolidator.js:346-350`），但紧接的 `parseEntityExtraction(text)` 没传（`:362`） | D-01 |
| `continuity.py` 的 `DOMAIN_KEYS`（仓库内是 **`continuity.js`**，无 `.py` 文件） | **未修**：`'medical'` 仍在白名单（`src/continuity.js:24`），关域仍接受该域（`normalizeDomain` `:332`、读取过滤 `:918`、写入兜底 `:977-985`） | D-03 |
| db/config 注释 | **未修**：`src/db.js:412`、`:682`、`src/config.js:40`、`:58` 仍写「`src/cases.js` 的 `ensureMedicalSchema`」；另有 12 处核心注释带医疗语义 | D-06 / D-08 |
| 测试仍有 patient 示例 | **部分**：医疗套件（case/phase2-4/phase2-5/review-followup）显式开域，合理；但**通用/混合套件**仍用 `patient`：`e2e.mjs:199/204/216/220`、`fixes.test.mjs:173/197-204/292-295`、`isolation.test.mjs:239-255`、`phase3-1.test.mjs:65-220`（低层 `entity.test.mjs` 按 R9 保持） | D-12 |
| 文档同步 | **部分**：README/CHANGELOG 已写域开关；`test/README.md`、`docs/PHASE2-EVIDENCE.md`、`docs/MIGRATION-phase2-4.md` 无 `domains/medical` 记录；`PHASE2-scope-revision.md` 的 R3 描述过时、部分行号 ±1~2 漂移 | D-14 |
| CI 边界门禁脚本 | **未做**：文档 §5.4 自认未建 `tools/check-domain-boundary.mjs`；`tools/` 现有 6 个脚本无此文件 | D-18 |

---

## 3. 缺陷清单（24 条，不设上限）

> 严重度：**P0** = 关域后仍产生/写入医疗语义，影响数据或注入内容；**P1** = 架构契约或测试门禁缺口；**P2** = 文档/注释/可维护性。

### P0

#### D-01 后台 LLM 字段解析漏传 `domains`，关域下通用字段被洗成「备注」
- **位置：** `src/consolidator.js:362`（`const parsed = parseEntityExtraction(text)`；对照 `:346-350` 已传 `domains: config?.domains`）
- **机制：** `parseEntityExtraction` 的 `options.domains` 缺省 → `factKindsOf(undefined)` → `domainsOf(undefined).medical !== false` → **医疗开**（`src/entities.js:64-67`、`:182-183`）。因此关域时 allowedKinds = `ENTITY_FACT_KINDS`（主诉/症状/辨证/治法/处方/医嘱/复诊/检查/过敏/备注）。
- **实测（A15）：**
  - 无 domains：`要点、约定、主诉` → `备注、备注、主诉`
  - 关域（正确传参）：`要点、约定、主诉` → `要点、约定、主诉`
- **影响：** v3.7.1 修了「提示词」但没修「解析」，后台抽取的通用字段（要点/约定/进展）全部坍缩为「备注」，字段语义丢失；同时医疗 kind 反而被保留。这是当前关域最实质的数据质量缺陷，且文档 R3 的描述（「真实后台 LLM 抽取仍用医疗提示词」）已过时，掩盖了真实故障点。
- **建议：** `parseEntityExtraction(text, { domains: config?.domains })`；并补 `phase2-generic` 门禁（构造 LLM 返回 → 断言关域 kind 不被洗）。

#### D-02 核心注入段对旧 `patient`/`case` 数据仍输出医疗文案（无域门禁）
- **位置：**
  - `src/entities.js:524-528`：`renderEntitySection` 硬编码 `kind === 'case' ? '【当前对象 · 未命名患者（病例 · …）】'`
  - `src/entities.js:566-585`：`kindLabelOf('patient')='患者'`、`kindLabelOf('case')='病例'`，无 `domains` 参数
  - `src/entities.js:979-993`：`profile()` 无条件 `kindLabel: kindLabelOf(entity.kind)`
  - 注入链路：`src/context.js:951`（`renderEntitySection(entityProfiles, …)` ← `context.js:521-523` ← `memory.entityResolveForTurn` ← `entities.js:1374-1447`）
- **实测（A11/A11b）：** 关域 + 旧库数据
  - `【当前对象 · 旧患者甲（患者）】`
  - `【当前对象 · 未命名患者（病例 · 旧头晕病例）】`
  - 真实旧库形态（`kind='case', name='头晕'`）+ 用户说「还是头晕」→ 指代解析接回 → 注入 `【当前对象 · 未命名患者（病例 · 头晕）】`
- **影响：** 关域后核心 system prompt 仍向模型注入「患者/病例」语义；与 §4「医疗扩展不能反向污染核心」、§5.1 #6 的精神（以及 §7.2 对命令面的要求）不一致。命令面已修（`context.js:3281-3294` 有 `medical` 参数），注入段漏了。
- **建议：** `profile()`/`renderEntitySection()` 接收 `medical`（或 `domains`），关域时 `patient→人物`、`case→对象` 且匿名病例头改为通用措辞；补旧库注入测试。

#### D-03 Phase 4 `continuity` 领域白名单仍含 `medical`，绕过 Domain Registry 的 opt-in
- **位置：** `src/continuity.js:18-25`（`DOMAIN_KEYS` 含 `'medical'`）、`:332`（`normalizeDomain`）、`:918`（列表过滤）、`:977-985`（写入前「白名单或 registry 已注册」二选一）
- **实测（A13）：** 关域 `memory.continuityCreate({domainKey:'medical', …})` → 成功，`record.domainKey==='medical'`。
- **影响：** 关域时 Phase 4 仍接受医疗领域标签，且 `MEDICAL_DOMAIN_DEFINITION` 的 `sensitive:true` / `requiresOptIn:true`（`src/domain-registry.js:850-881`）被绕过；两个领域白名单（`DOMAIN_KEYS` vs `BUILTIN_DOMAIN_KEYS`）长期不一致。
- **建议：** `DOMAIN_KEYS` 去掉 `medical`，有效性只认 registry；或把 medical 从 DOMAIN_KEYS 改为「registry 注册后才有效」，与 `memory.js:1172` 的 `includeMedical` 对齐。文档 R4 建议同步关闭。

### P1

#### D-04 `reset()` 在核心硬编码医疗表名清单
- **位置：** `src/memory.js:3590-3593`（`for (const table of ['cases','encounters','case_notes'])`）
- **现状：** `tableExists` 守卫保证不崩（A12 通过），但核心仍「知道」医疗表名；扩展改表名/加表时 reset 会漏清，且与「核心不得依赖医疗表」（§5.1 #2/#3）的严格口径冲突。
- **建议：** 暴露一个可选的 `resetDomainData()` 钩子由扩展注册，核心只调钩子；或在 Phase 4 Domain Extension 统一登记「可选表清单」。

#### D-05 `domainRegistryRegisterMedical()` 不受 `domains.medical` 门禁
- **位置：** `src/memory.js:4976-4978` → `src/domain-registry.js:998-1004`（`registerMedical()` 不检查开关）
- **实测（A14）：** 关域初始列表无 medical；调用后列表含 medical。
- **影响：** 「关域 = 医疗不可用」被一个显式 API 打破（纯内存、不落库、不建表，影响有限；但 `extension_data` 白名单/敏感标记会生效）。
- **建议：** 开关关闭时返回 `{ok:false, reason:'domain-disabled'}`，或让 `domainRegistryStore()` 的 `includeMedical` 同时控制该 API。

#### D-06 db/config 注释仍指向旧 shim 路径（R12 遗留）
- **位置：** `src/db.js:412`、`:682`、`src/config.js:40`、`:58`（均写「`src/cases.js` 的 `ensureMedicalSchema`」）
- **影响：** 读者会以为实现仍在 shim；实际 `src/cases.js` 已无实现（`src/extensions/medical/cases.js:99-101`）。
- **建议：** 改为 `src/extensions/medical/cases.js` 或「medical 扩展」。

#### D-07 核心 `INDEX_SQL` 保留医疗专用索引 `idx_entities_session`
- **位置：** `src/db.js:663-664`（`ON entities(kind, session_id)`，注释「匿名病例按会话查」）
- **现状：** 关域通用路径不用 `entities.session_id`（`entities.js:1341-1365` 用 `entity_turns.session_id`）；该索引只为旧匿名病例查询存在。
- **影响：** 「核心 schema 无医疗结构」不完全成立（表列可解释，索引是纯医疗需求）；写入时多一条索引维护成本（可忽略）。
- **建议：** 保留列、把索引移到扩展 schema，或至少把注释改为通用措辞并注明「历史兼容索引」。

#### D-08 核心非扩展文件仍含大量医疗语义注释/词表（不改行为，但违反文档口径）
- **`src/db.js`：** `:305-306`（session_id「医疗匿名病例」）、`:321`（`entity_facts`「主诉/处方」）、`:389`（`episode_entities`「患者/医生/项目」）、`:566-568`（`wm_state`「那个患者呢」「上一个患者」）、`:780`（迁移「匿名病例」）
- **`src/config.js`：** `:222`（`factExtractMode`「主诉/辨证/处方/复诊」）
- **`src/consolidator.js`：** `:318`、`:632`
- **`src/entities.js`：** `:6-19`（模块头医疗叙事）、`:210`（NOT_NAMES「病历/处方/复诊」）、`:235-239`（停用词「复诊/随访」）、`:266-269`（`CASE_CONTEXT_RE`/`CASE_STRONG_CONTEXT_RE`）、`:347`（`ANAPHOR_RE`「该患者」）、`:1046-1048`（构造时无条件 prepare `SELECT … kind='case' …`，虽被 `sessionCase` 门禁挡住）、`:1043-1230`（匿名病例注释，逻辑已门禁）
- **`src/memory.js`：** `:1756`、`:1796`、`:3589`、`:3868`、`:4070`（指代正则「该(?=患者|…)」）、`:4164`、`:5204`
- **`src/role.js:59`、`src/resolver.js:29`**（注释示例）
- **`src/guardrail.js:159`、`:171`**（关键词噪声表含「患者/服用/剂量/配伍」）——属 Phase 1 U 层安全字段（allergy/contraindication/medical_warning）语境，**不算 Phase 2 医疗模型耦合**，但同属「核心出现医疗词」的口径问题。
- **影响：** 不影响运行；影响「核心默认词表/提示词不含医疗词」的可审计性，也容易让后续改动把医疗语义重新带回逻辑。
- **建议：** 统一改为通用措辞；词表保留的（`CASE_*_RE`、`ANAPHOR_RE` 的「该患者」）加「仅医疗扩展调用」注释或迁入扩展。

#### D-09 低层函数缺省「医疗开」，是 D-01 的根因
- **位置：** `src/entities.js:64-67`（`domainsOf`：缺省 `medical=true`）、`:144-146`、`:170-202`、`:592-599`
- **现状：** 文档 R9 已知并解释为「兼容低层调用」。但当前唯一的真实后台调用点（consolidator）**恰好漏传**，证明「缺省开」把风险实体化了。
- **建议：** 缺省改为关闭（或让 `domains` 必传并在缺省时 `log` 一次 warning），同步调整 `entity.test`/`case.test` 显式开域。

#### D-10 Episode 双轨注册表：进程级注册会污染关域实例
- **位置：** `src/episodes.js:57-91`（`REGISTERED_TYPES`/`REGISTERED_ROLES` 进程级）、`:118-127`（store 创建时并入核心+进程级+实例级）
- **现状：** 当前仓库无 `registerEpisodeTypes`/`registerParticipantRoles` 调用方，所以行为正确；一旦扩展/测试调用，**同进程所有 store（含关域实例）都会接受 `case`/`patient`**，实例级 `domainTypes` 的隔离失效。
- **建议：** 删掉进程级注册表，只保留实例级；或让 `createMemoryService` 每次创建 store 时重置/隔离。

#### D-11 `/brain` 用法与 hint 仍列 `patient`
- **位置：** `src/context.js:2567`、`:2580`
- **现状：** 关域时命令门禁正确拒绝（A9），但用法提示仍把 `patient` 列为可用子命令。
- **建议：** 按 `domains.medical` 动态拼接用法字符串。

#### D-12 通用/混合测试套件仍用 `patient` 示例，且部分靠关域 fallback 才通过
- **位置：**
  - `test/e2e.mjs:33`（角色文本「留意患者」）、`:61`（摘要「辨证」）、`:66`（episode 摘要「患者张三」）、`:199/204`（患者张三/李四）、`:216/220`（断言「识别出患者张三/李四」，但只看名字、不看 kind）——boot **未开域**，靠「患者→person」fallback 通过
  - `test/fixes.test.mjs:173/197-204/292-295`（`kind:'patient'`、`kindLabel:'患者'`）
  - `test/isolation.test.mjs:12/236/239-255`（用例名「匿名病例按角色隔离」，实际关域靠 `recentSessionEntities` 通用兜底；名实不符）
  - `test/phase3-1.test.mjs:65-220`（`kind:'patient'` 作认知示例）
  - `test/entity.test.mjs:30-286`（低层默认医疗开，R9 声明；仍大量 patient）
- **性质：** 医疗套件（case/phase2-4/phase2-5/review-followup）显式开域是**正确**的；上述通用套件则既没开域、也没去医疗化，属于「测试分层不彻底」。
- **影响：** 这些测试通过不代表通用语义正确（e2e 尤其：它验证的是「关域仍能认人名」）；若按 D-09 收紧缺省值，会成片失败，掩盖真实回归。
- **建议：** e2e 改通用主语（客户/项目）或显式开域；isolation 用例改名并加通用断言；fixes/phase3-1 用 `person`/`client`；`entity.test` 显式开域并在文件头注明医疗套件。

#### D-13 `phase2-generic` 覆盖缺口
见 §2.7 表格。核心结论：缺「枚举/命令/提示词/旧库/Phase 4」五类门禁，无法防 D-01/D-02/D-03 回归。

### P2

#### D-14 文档行号与状态漂移
- `docs/PHASE2-scope-revision.md` §1.2：`memory.js:3684`/`:3872`/`:4166-4233` 在 3.8.0 实测为 `:3685`/`:3873`/`:4167-4234`；`reset` 守卫 `:3592` 实测为 `:3590-3593`。
- §1.4：`entities.js:592-597`→`:592-599`、`:1059-1168`→`:1058-1153`、`:1457-1480`→`:1457-1477`。
- §1.5：`episodes.js:213-218`→`:211-216`。
- §6.4 R3 已过时（提示词已修、解析未修，见 D-01）；R12 仍成立（D-06）；R6 部分关闭（README/CHANGELOG 已同步，`test/README.md`、`PHASE2-EVIDENCE.md`、`MIGRATION-phase2-4.md` 未同步）。
- **建议：** 更新实施记录并把 R3 改写为「解析侧漏传 domains」。

#### D-15 扩展内部复制 `clamp01`/`oneLine`
- **位置：** `src/extensions/medical/cases.js:115-124` vs `src/store.js:95-110`
- **现状：** 等价实现，`oneLine` 少了默认 `max=200`；当前 3 处调用都传 max（`:312/402/443`），无行为差异。文档 §7.1 写「函数行为零改动」，实际是复制而非 import，未来两边漂移。
- **建议：** 直接 `import { clamp01, oneLine, shortId } from '../../store.js'`。

#### D-16 惰性建表时点未在文档说明
- **位置：** `src/memory.js:1046-1067` + `src/extensions/medical/cases.js:182`
- **现状：** 开域后**不调用任何医疗 API 就不建表**（B1 需先 `caseList` 触发）。文档 §0/§1.3 只说「扩展自建 schema」，未说清时点；备份/巡检/迁移若期望「开域即建表」会误判。
- **建议：** 文档补一句「首次医疗 API 调用时建表」；或 `init()` 时显式 `ensureMedicalSchema`。

#### D-17 `e2e` 断言过宽，掩盖关域字段语义
- **位置：** `test/e2e.mjs:216/220`
- **现状：** 只断言名字存在，不断言 `kind`；关域下「患者张三」是 `person`，测试仍绿。与 D-12 相关。

#### D-18 无 CI 边界门禁脚本
- **位置：** 文档 §5.4 自认未建 `tools/check-domain-boundary.mjs`；`tools/` 实测 6 个文件（access-explain/brain-db/organize-demo/render-profile/session-surface/verify-learning），无该脚本。
- **影响：** D-01/D-02/D-03 这类「调用点漏传 domains」「渲染无门禁」只能人肉审查。
- **建议：** 落一个静态检查：核心 `src/*.js` 出现医疗表名/`kind='case'`/`parseEntityExtraction(` 不带 `domains` 时失败。

#### D-19 关域下显式 API 仍可写医疗 kind 实体
- **位置：** `src/entities.js:903-940`（`upsert` 不校验 kind）、`memory.entities()` 公开 store；`src/entities.js:193`（关域解析保留白名单外 kind）
- **现状：** 这不是抽取路径，而是「显式调用方传 `kind:'patient'`」；关域不阻止。文档 §1.4 把「保留未知 kind」解释为「不清洗存量」，但没覆盖「新写入医疗 kind」。
- **建议：** 明确边界：关域允许写（兼容）但注入/命令按通用渲染（D-02 修完后即自洽）；或关域 upsert 拒绝医疗 kind。

#### D-20 `kindLabelOf` 与 `labelOfKind` 双实现
- **位置：** `src/entities.js:566-585`（无门禁）vs `src/context.js:3281-3294`（有 `medical` 参数）
- **影响：** D-02 的根因之一；两处标签表未来会继续分叉。
- **建议：** 合并为一个接收 `{medical}` 的纯函数，命令面与注入段共用。

#### D-21 `service.domains` 与 `service.config.domains` 双入口
- **位置：** `src/memory.js:3678`（`config`）、`:3685`（`domains`）
- **现状：** 两者都 frozen、值一致；命令面用 `domains`（`context.js:3218-3220`）。不影响正确性，只是「哪个是权威快照」不明确。
- **建议：** 文档注明 `service.domains` 为命令面唯一权威。

#### D-22 `reset()` 后旧医疗表仍留在库中（设计）
- **位置：** `src/memory.js:3590-3593`；文档 R7
- **现状：** 表保留、数据清空（A12）。这是文档声明的设计（不删旧表），但「reset = 忘掉一切」与「医疗表结构仍在」并存，审计时容易被误读为「没清干净」。
- **建议：** 文档在 reset 章节显式写「表结构保留、仅清数据」。

#### D-23 `memory` 层仍暴露医疗语义注释的 API 名
- **位置：** `src/memory.js:4185`（`caseForPatient`）、`:3882`（`entityProfile` 注释「/brain patient <名字>」）、`:5204`（`entityApplyExtraction` 注释「主诉/辨证/处方/复诊」）
- **现状：** API 形状必须保留（兼容），但注释可以改为通用措辞。

#### D-24 `domains` 未知键 warning 与文档一致性（观察）
- **位置：** `src/config.js:296-298`
- **现状：** 未知键记 warning、非布尔回落 false（A0b 通过）；但 `dsh-memory` 之外（如 context 层）是否也有 domains 配置入口？实测 `normalizeContextConfig` 无 domains，仅 memory 层有开关。命令面读 `memory.domains`，OK。
- **结论：** 无缺陷，仅记录「域开关只存在于 memory 层」这一架构事实，未来 context/consolidator 若各自加开关需避免第三套白名单。

---

## 4. 测试实测

### 4.1 关键套件（独立进程）

| 命令 | 退出码 | 项数 |
|---|---|---|
| `node test/phase2-1.test.mjs` | 0 | 10 |
| `node test/phase2-2.test.mjs` | 0 | 10 |
| `node test/phase2-3.test.mjs` | 0 | 11 |
| `node test/phase2-4.test.mjs`（开域） | 0 | 13 |
| `node test/phase2-5.test.mjs`（开域） | 0 | 10 |
| `node test/case.test.mjs`（开域） | 0 | 12 |
| `node test/phase2-generic.test.mjs`（关域） | 0 | 15 |
| `node test/entity.test.mjs`（低层默认开） | 0 | 27 |

### 4.2 全量 37 入口

`_review/phase2-run-all-v3.json`：`node=v24.22.3`，`total=37`，`failed=0`。
逐入口退出码：access-auto(17)、access-shadow(13)、access(26)、case(12)、character(10)、competence(24)、confidence(22)、entity(27)、felt-regression(20)、felt(17)、fixes(9)、isolation(20)、phase1(26)、phase2-1(10)、phase2-2(10)、phase2-3(11)、phase2-4(13)、phase2-5(10)、phase2-generic(15)、phase3-1(11)、phase3-2(11)、phase3-3(15)、phase3-4(10)、phase3-5(9)、phase3-6(14)、phase3-public、phase3-spec(18)、phase4-1、phase4-2、phase4-3、phase4-context、phase4-resolver、review-followup(24)、role(16)、scope(13)、e2e、smoke —— **全部 exit=0**。

### 4.3 独立行为验证（26 项）

`_review/phase2-audit-v3-results.json`：`total=26`，`failures=0`。
其中 5 项为**缺陷复现**（PASS = 问题存在）：`DEFECT-A11`、`DEFECT-A11b`、`DEFECT-A13`、`DEFECT-A14`、`DEFECT-A15`；其余为正向验收（A0–A12、B1–B6、C1–C2）。

---

## 5. 与基准文档的逐条对照

| 基准条款 | 要求 | 实测 | 结论 |
|---|---|---|---|
| ARCHITECTURE §4「保留核心」 | Entity/Alias/Knowledge/Episode/Participants/关联/Resolver/合并 | 核心表齐全（A1）；phase2-1/2/3/generic 全绿 | ✅ |
| §4「移出核心」 | Patient/Case/Encounter/Diagnosis/Medication/检查/时间线 | schema 无医疗表（A1）；扩展 3 表 + 3 索引（B1）；字段白名单/提示词/匿名病例已门禁（A7/A8/B2） | ✅（行为层） |
| §4「cases.js 标记为 medical domain extension（可选）」 | 标记 + 可加载 | `DOMAIN_KEY/OPTIONAL/EXTENSION_PATH`（`extensions/medical/cases.js:29-35`）；shim 纯转发 | ✅ |
| §4「通用核心不得依赖医疗表」 | 无表依赖 | 核心无医疗表 SQL（grep 0）；**但 reset 硬编码表名（D-04）、保留医疗索引（D-07）、注释/词表残留（D-08）** | ⚠️ |
| §4「医疗扩展只能通过 Domain Extension 加载，不能反向污染核心 schema」 | 惰性加载 + 自建 schema | `memory.js:1046-1067` 惰性 `require`；`ensureMedicalSchema` 自建；扩展 import 只有 `store.js` | ✅ |
| §4「实体身份分层」 | 公共/私人 entity_id 共享、别名/观察不共享 | phase2-generic 第 10/11 项 + phase2-1 隔离项通过 | ✅ |
| §7.2 迁移顺序第 2 条 | 医疗降级为可选、核心测试改通用 Entity/Episode | phase2-1/2/3 去医疗主语；phase2-generic 新增 | ✅（测试分层有 D-12/D-13 缺口） |
| PHASE2-scope-revision §1.2「11 API 降级形状」 | null/[]/{ok:false}/{status:'unavailable'} | A3 逐值一致 | ✅ |
| §1.4「旧数据 kind=patient 仍可读、渲染兼容」 | 读取放宽 | A6/A10（命令面）✅；**注入段仍医疗文案（D-02）** | ⚠️ |
| §1.5「核心枚举去医疗、扩展注册」 | `CORE_*` + 注册表 | A4/A5/B3 ✅；**D-10 双轨注册风险** | ⚠️ |
| §7.2 `/brain patient` 关域拒绝 | 拒绝且不读表 | A9 ✅（0 次实体读取） | ✅ |
| §6.4 R3（consolidator） | 未修/已修？ | 提示词已修（`:349`）、解析未修（`:362`） | ❌ D-01 |
| §6.4 R4（continuity DOMAIN_KEYS） | 仍含 medical | A13 复现 | ❌ D-03 |
| §5.1 #2/#3「核心不得出现医疗表 SQL」 | 0 处 | grep 0 处（仅注释/数组表名） | ✅（注释 D-06/D-08） |

---

## 6. 建议修复顺序（仅建议，本次不改源码）

1. **P0 D-01**：`parseEntityExtraction(text, { domains: config?.domains })` —— 一行修复，直接恢复后台抽取的通用字段语义。
2. **P0 D-02**：`kindLabelOf`/`renderEntitySection`/`profile` 接收 `medical`（或 `domains`），命令面与注入段共用；补旧库注入测试。
3. **P0 D-03**：`continuity.js` 的 `DOMAIN_KEYS` 去掉 `medical`，只认 registry（配合 `memory.js:1172` 的 `includeMedical`）。
4. **P1 D-13**：给 `phase2-generic` 补「枚举层 / 命令层 / 提示词层 / 旧库层 / Phase 4 层面」5 组门禁，把本次 A4/A6/A9/A11/A13/A15 固化成测试。
5. **P1 D-04/D-05/D-09/D-10/D-12**：结构收口（reset 钩子、registerMedical 门禁、缺省值收紧、删进程级枚举、通用测试去医疗化）。
6. **P2 D-06/D-08/D-14**：注释与文档收口，并把 R3/R12/R6 的结论更新为实测状态。

---

## 7. 附录

### 7.1 关键行号索引（本次实测）

- 核心 schema：`src/db.js:33`（SCHEMA_VERSION=14）、`:304-306`（entities 注释）、`:321`（entity_facts 注释）、`:389`（episode_entities 注释）、`:411-414`（医疗表移除说明）、`:566-568`（wm_state 注释）、`:663-664`（`idx_entities_session`）、`:681-682`（医疗索引移除说明）、`:725-735`（`tableExists`）、`:780`（entities.session_id 迁移）
- 配置：`src/config.js:36-46`（`DOMAIN_DEFAULTS`）、`:55-60`（默认 domains 注释）、`:222`（factExtractMode 注释）、`:288-306`（`domainsConfig`）、`:311-319`（归一化写入）
- 记忆层：`src/memory.js:66-81`（惰性加载器）、`:787-790`（domains/medicalEnabled）、`:1023-1035`（episodeStore）、`:1046-1067`（caseStore）、`:1169-1175`（domainRegistry includeMedical）、`:3589-3593`（reset 守卫）、`:3676-3685`（service.domains）、`:3868-3875`（entities store）、`:4163-4234`（11 API）、`:4976-4978`（registerMedical）
- 实体层：`src/entities.js:37-56`（ENTITY_KINDS/CORE_ENTITY_KINDS）、`:64-72`（domainsOf/entityKindsOf）、`:77-105`（字段白名单/factKindsOf）、`:119-146`（提示词选择）、`:170-202`（parse）、`:210`（NOT_NAMES）、`:266-269`（CASE 语境）、`:347`（ANAPHor）、`:435-479`（extractEntityCandidates）、`:516-544`（renderEntitySection）、`:566-585`（kindLabelOf）、`:592-599`（createEntityStore domains）、`:979-993`（profile）、`:1046-1048`（selectCaseBySession）、`:1058-1107`（匿名病例 API）、`:1169-1230`（ingest 医疗分支）、`:1341-1365`（recentSessionEntities）、`:1374-1447`（resolveForTurn）、`:1457-1477`（applyExtraction）
- 枚举：`src/episodes.js:20-23`、`:45-55`、`:57-91`、`:110-129`、`:202-225`
- 命令面：`src/context.js:2525-2540`、`:2567`、`:2580`、`:3212-3220`、`:3235-3273`、`:3281-3294`
- 后台抽取：`src/consolidator.js:317-374`（`:346-350` 传 domains、`:362` 未传）
- Phase 4：`src/continuity.js:18-25`、`:332`、`:918`、`:977-985`；`src/domain-registry.js:850-881`、`:983-988`、`:998-1004`
- 扩展：`src/extensions/medical/cases.js:1-35`、`:47-93`、`:99-101`、`:115-124`、`:178-186`
- shim：`src/cases.js:1-14`

### 7.2 文档 R1–R12 状态对照

| 编号 | 文档声明 | 本次实测 | 结论 |
|---|---|---|---|
| R1 | review-followup 医疗用例已开域 | `test/review-followup.test.mjs:54` 开域，24 项过 | ✅ 已关闭 |
| R2 | `/brain patient` 硬编码分支 | `context.js:2528-2539` 仍硬编码；行为门禁已具备 | 行为已关闭、结构未变 |
| R3 | consolidator 未传 domains | 提示词已传、解析未传 | **半关闭（D-01）** |
| R4 | continuity DOMAIN_KEYS 含 medical | 仍含 | **未关闭（D-03）** |
| R5 | 医疗代码物理位置 | 扩展 565 行 + shim 14 行 | ✅ 已关闭 |
| R6 | README/CHANGELOG/MIGRATION/PHASE2-EVIDENCE 未同步 | README/CHANGELOG 已同步；其余未同步 | 部分 |
| R7 | SCHEMA_VERSION 仍 14 | 仍 14 | 与文档一致 |
| R8 | 惰性加载依赖 require(ESM) | Node 24.22.3 实测可用 | 与文档一致 |
| R9 | 低层缺省医疗开 | 实测确认；且成为 D-01 根因 | 风险仍在（D-09） |
| R10 | `kindLabelOf('patient')==='患者'` | 实测确认；命令面已按域切换，注入段未（D-02） | 部分 |
| R11 | 扩展相对 import 深度 | `../../store.js` 正确 | 与文档一致 |
| R12 | db/config 注释写 src/cases.js | 仍写（`db.js:412/682`、`config.js:40/58`） | **未关闭（D-06）** |
