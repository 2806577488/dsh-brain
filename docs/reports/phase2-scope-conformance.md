# Phase 2 范围一致性复核（独立审查报告）

**审查对象：** `@shenyue/dsh-brain` v3.5.0，commit `7a06cf5`
**审查依据：** [`docs/ARCHITECTURE-unified.md`](../docs/ARCHITECTURE-unified.md) §4 / §7 第 2 条；[`docs/PHASE2-scope-revision.md`](../docs/PHASE2-scope-revision.md)
**审查席位：** 独立架构审查员（不属于实现方）
**审查时间：** 2026-12-14
**约束：** 只读审查，未修改任何源码/测试/package.json；仅新增本报告（`_review/`）与临时探测脚本（`%TEMP%\dsh-review\`，不在仓库内）
**Node：** `C:\Users\Administrator\AppData\Local\Programs\DSH NEXT\resources\runtime\x64\primary-runtime\dependencies\node\bin\node.exe`（v24.22.3）

---

## 0. 结论

**Phase 2 当前实现仍以医疗场景为核心，`docs/PHASE2-scope-revision.md` 只完成了「步骤 1：标记」，R2/R3 的全部实质迁移未发生。** v3.5.0 相对该文档基线 v3.4.1 只多了一条 CHANGELOG 说明（[README.md:28](../README.md)），代码、schema、核心流程、核心枚举、通用测试的医疗耦合**一处未减**。

判定依据（可复现）：

| 判据 | 当前事实 | 结论 |
|---|---|---|
| 核心 schema 是否内建医疗表 | `db.js` 的 `SCHEMA_SQL` 仍含 `cases`/`encounters`/`case_notes` 3 表（[db.js:414-455](../src/db.js)）+ 3 索引（[db.js:723-725](../src/db.js)） | ❌ 未解耦 |
| 核心是否 import 医疗模块 | [memory.js:51](../src/memory.js) `import { createCaseStore } from './cases.js'` | ❌ 未解耦 |
| 核心流程是否依赖医疗表 | [memory.js:3470-3473](../src/memory.js) `reset()` 无条件 `DELETE FROM cases/encounters/case_notes` | ❌ 未解耦（实测删表即崩，见 §2.3） |
| 通用核心是否有医疗字段污染 | `entities.js` 主诉/辨证/处方字段白名单、医患提示词、54 条症状词表、匿名病例（[entities.js:47-58](../src/entities.js)、[69-76](../src/entities.js)、[180-217](../src/entities.js)、[954-1054](../src/entities.js)） | ❌ 污染严重 |
| 通用枚举是否含医疗值 | `EPISODE_TYPES` 含 `'case'`（[episodes.js:14](../src/episodes.js)）、`PARTICIPANT_ROLES` 含 `patient`/`doctor`（[episodes.js:37](../src/episodes.js)）、Phase 4 `DOMAIN_KEYS` 含 `'medical'`（[continuity.js:22](../src/continuity.js)，本文件 §1.4 未记录） | ❌ 未解耦 |
| 核心测试是否仍把医疗当 Phase 2 验收 | `test/README.md:29` 仍把 `phase2-4` 列为标准回归入口；`PHASE2-EVIDENCE.md:79-90` 仍写作「2.6 Phase 2.4 交付」；`phase2-5` 仍含 M6/M7 医疗项；`review-followup` 含 2 项医疗 | ❌ 未分层 |
| 通用 Phase 2 验收测试是否存在 | `test/phase2-6-generic.test.mjs` **不存在** | ❌ 未建立 |
| 域开关是否存在 | `config.js` `DEFAULT_MEMORY_CONFIG`（[config.js:37-94](../src/config.js)）**无 `domains` 字段** | ❌ 未实现 |

**量化：** 本轮实测 7 个套件全绿（phase2-1 10 项、phase2-2 10 项、phase2-3 11 项、phase2-4 13 项、phase2-5 10 项、entity 27 项、case 12 项）。按归属拆开：
- **医疗验收项 29 个**：phase2-4 13 项全医疗 + case 12 项全医疗 + phase2-5 的 M6/M7（2 项）+ review-followup 的 2 项（本轮未跑，代码路径确定）；
- **通用套件内的医疗断言 32 处**：`kind:'patient'` 16 处（phase2-1 2、phase2-2 1、phase2-3 3、entity 8、fixes 1、phase3-1 1）+ `role:'patient'` 3 处（phase2-2）+ `kindLabelOf('patient')` 2 处（entity）+ `'主诉'/'处方'/'辨证'` 11 处（entity 10、fixes 1）；
- 另有 `'patient'` 字面量共 23 处（phase2-1 3、phase2-2 4、phase2-3 3、entity 11、fixes 1、phase3-1 1）。

---

## 1. 审查方法与证据

1. 全文比对 `docs/PHASE2-scope-revision.md` 的每一处行号引用与当前 3.5.0 代码（脚本逐条打印目标行内容，见 §3 表格）。
2. 源码静态审查：`db.js`、`memory.js`、`entities.js`、`episodes.js`、`context.js`、`cases.js`、`resolver.js`、`continuity.js`、`guardrail.js`、`config.js`、`consolidator.js`、`src/plugins/*`、`index.js`、`ui/*`。
3. 运行期实验：在临时库中删除三张医疗表，观察核心 `reset()`/`case*`/通用 API 行为（§2.3），不修改任何源文件。
4. 运行 7 个相关测试套件并记录退出码与项数（§6）。
5. 复跑文档 §5.2 的 `findstr` 检查命令，复核其「当前基线」数字（§3.2）。

---

## 2. 实现缺陷（不设数量上限）

### 2.1 核心 schema / 模块对医疗的硬依赖

**I-1【严重】核心 `SCHEMA_SQL` 内建 3 张医疗表 + 3 条医疗索引。**
[db.js:411-455](../src/db.js) 的三张表与 [db.js:723-725](../src/db.js) 的三条索引，与 Entity/Episode 表混排在同一个 `SCHEMA_SQL` 数组里，由 [db.js:792-793](../src/db.js) 的 `ensureSchema()` 无条件 `applySql`。这是「反向污染核心 schema」的直接形态：医疗 schema 演进必须动核心文件、必须升 `SCHEMA_VERSION`（当前 14，[db.js:33](../src/db.js)）。

**I-2【严重】核心静态 import 医疗模块。**
[memory.js:51](../src/memory.js) `import { createCaseStore } from './cases.js'`；箭头永远从核心指向扩展，与 `ARCHITECTURE-unified.md` §4「医疗扩展只能通过 Domain Extension 加载」相反。

**I-3【严重】核心 `reset()` 无条件删除医疗表 —— 实测会把整个 reset 打挂。**
[memory.js:3470-3473](../src/memory.js)：
```js
// v2.9.0：病例 / 就诊 / 病例要点同属记忆域。
handle.db.exec('DELETE FROM cases')
handle.db.exec('DELETE FROM encounters')
handle.db.exec('DELETE FROM case_notes')
```
运行期实验（§2.3）证明：三张表不存在时 `memory.reset({backup:false})` 抛 `no such table: cases`。只要医疗扩展关闭（不建表），`/brain reset confirm`（`test/smoke.mjs:927-941`）、`test/competence.test.mjs:466`、`test/fixes.test.mjs:180`、`test/phase3-6.test.mjs:293` 等核心路径全部连带失败——这是「核心流程硬依赖医疗表」最硬的证据，也是 R2 的第一优先项（与文档 §1.2 判断一致，但文档引用的行号已过期，见 D-1）。

**I-4【高】核心服务无条件暴露 11 个医疗 API，且门禁点是「句柄存在」而非「域启用」。**
[memory.js:4019-4086](../src/memory.js) 的 `caseCreate/caseGet/caseList/caseForPatient/caseSetStatus/caseResolve/encounterCreate/encounterList/caseAddNote/caseNotes/caseTimeline` 全部走 `caseStore()`（[memory.js:1004-1011](../src/memory.js)），而 `caseStore()` 只在 `handle === undefined` 时返回 `null`。因此「未启用医疗」时**不会**走 `if (!store)` 降级分支，而是直接执行 `prepare('SELECT * FROM cases …')` → `no such table`（§2.3 实测 `core.caseCreate: THREW -> no such table: cases`）。文档 §4.4「现有降级分支已就绪、不抛错」的说法不成立（见 D-4）。

**I-5【高】`memory.js` 的 `caseRegistry` 生命期耦合：三处释放逻辑绑定医疗槽位。**
[memory.js:776](../src/memory.js) `let caseRegistry`、[memory.js:3520](../src/memory.js)、[memory.js:3550](../src/memory.js) 置 `null`。这属于可拆分但必须与 I-3 同批处理，否则关库/释放流程会漏槽位。

### 2.2 通用核心（Entity / Alias / Episode / Reference / Knowledge）的医疗字段污染

**I-6【严重】`entities.js` 的「通用结构化字段白名单」就是中医字段表。**
[entities.js:47-58](../src/entities.js) `ENTITY_FACT_KINDS = ['主诉','症状','辨证','治法','处方','医嘱','复诊','检查','过敏','备注']`——10 个字段中 8 个是中医/医疗专用，只有「备注」通用。任何调用 `entityApplyExtraction` 的都只能产出医疗字段（[entities.js:115](../src/entities.js) 把不认识的 kind 一律兜底成 `'备注'`）。

**I-7【严重】通用抽取提示词写死医患场景。**
[entities.js:69-76](../src/entities.js) `ENTITY_EXTRACT_PROMPT` 首句「你在后台整理一段**医患/客户**对话里的对象要点」，示例 JSON 是「主诉：咳嗽三天/处方：止嗽散加减」。这是直接进入 LLM 的通用核心提示词。

**I-8【严重】匿名病例（`entities(kind='case')`）占用核心实体表、核心列与核心采集路径。**
- [db.js:305-306](../src/db.js)：`entities.session_id` 注释明说「只给匿名病例（kind='case'）用」；
- [entities.js:954-1054](../src/entities.js)：`sessionCase/createCase/currentCase/ensureSessionCase/upgradeCaseToEntity`；
- [entities.js:1106-1128](../src/entities.js)、[1257-1280](../src/entities.js)：**每一轮通用采集**都会先跑「病例锚」——`extractCaseAnchor` → `ensureSessionCase` → `upgradeCaseToEntity`；
- [entities.js:1358-1361](../src/entities.js)：把 5 个匿名病例 API 作为 store 公开导出。

**运行期证据：** 跑 `test/phase2-1.test.mjs`（纯通用实体测试）时日志出现
`case-created {anchor:"头痛"}`、`case-upgraded {caseId:…, entityId:…}`——即**通用测试的每一轮都在触发医疗匿名病例逻辑**，不是「借标签」，而是「通用路径内嵌医疗分支」。

**I-9【高】54 条症状词表 + 患者语境/换人正则进入核心。**
[entities.js:180-186](../src/entities.js) `CASE_SYMPTOM_TERMS`（54 个症状词）、[189-193](../src/entities.js) `CASE_CONTEXT_RE` / `CASE_STRONG_CONTEXT_RE` / `CASE_SWITCH_RE`、[207-217](../src/entities.js) `extractCaseAnchor`。文档称「调用方可自行扩展」，但实现是 `Object.freeze` 的常量且被 [entities.js:1106](../src/entities.js) 直接调用，没有注入点。

**I-10【高】`ENTITY_KINDS` 与 `kindLabelOf` 内置医疗类型。**
[entities.js:31-33](../src/entities.js) `患者/病人/病号 → 'patient'`；[entities.js:483-484](../src/entities.js) `patient → 患者`；[entities.js:494-496](../src/entities.js) `case → 病例`。`ENTITY_KINDS` 是核心类型词表，不是扩展注册表。

**I-11【高】名字校验通用规则被医疗标签影响。**
[entities.js:371](../src/entities.js) `requireSurname = kind === 'patient' || kind === 'client' || kind === 'person'`——医疗 kind 与通用 kind 在同一判定式里，删除 `patient` 会改变 `client/person` 之外的行为分组。

**I-12【高】`NOT_NAMES` 里塞医疗名词充当「非人名」。**
[entities.js:130-133](../src/entities.js) 含 `'病历','处方','复诊','随访'`——这是用医疗域知识修补通用名字抽取，属隐蔽耦合。

**I-13【高】Episode 通用枚举含医疗值。**
[episodes.js:13-14](../src/episodes.js) 注释「病例语义留 2.4」+ `EPISODE_TYPES` 含 `'case'`；[episodes.js:37](../src/episodes.js) `PARTICIPANT_ROLES = ['patient','doctor','owner','observer','other']`。核心枚举里 5 个合法参与者角色有 2 个是医疗专用。

**I-14【中·文档未记录】Phase 4 `DOMAIN_KEYS` 硬编码 `'medical'`。**
[continuity.js:16-23](../src/continuity.js) `DOMAIN_KEYS = ['software_project','general_task','technical_issue','personal_goal','general_event','medical']`。这与「医疗是可选的、可注册的扩展」矛盾：即使 Phase 2 解耦，Phase 4 仍把医疗当核心领域键。`docs/PHASE2-scope-revision.md` §1.4 完全未列此项。

**I-15【中·文档未记录】安全护栏词表含医疗域词。**
[guardrail.js:145-168](../src/guardrail.js) `STOP_TOKENS` 含「患者」「剂量」「配伍」「服用」等，[guardrail.js:170-171](../src/guardrail.js) `KEYWORD_NOISE` 含「患者」。这是安全能力，不一定算污染，但属「医疗词汇固化在核心模块」，迁移时应改为领域词表注入，文档未列。

**I-16【中】上下文命令与视图写死医疗入口。**
[context.js:2355-2356](../src/context.js) `/brain patient|entity|对象` 分支到 `patientView`；[context.js:2384](../src/context.js)、[2397](../src/context.js) 用法/hint 字符串含 `patient`；[context.js:3030-3053](../src/context.js) `patientView()`；[context.js:3077-3083](../src/context.js) `patient → 患者` 标签分支。文档建议改为「扩展注册的子命令」，实现为 0。

**I-17【低】注释层面的医疗语义遍布核心（比文档列的更多）。**
文档仅列 `memory.js:1615/1655/3699/3712`（且已失效，见 D-1），实际还包括：
- [db.js:304-306](../src/db.js)「实体（患者/客户/项目/宠物…）」+「匿名病例」；
- [db.js:389](../src/db.js)「同一 Episode 可以有多个参与者（患者/医生/项目…）」；
- [db.js:607-609](../src/db.js)「他今天怎么样」「那个患者呢」；
- [memory.js:1637](../src/memory.js)「实体层（患者/客户/项目…）」、[1677](../src/memory.js)「/brain patient 也据此判断是否为空」；
- [config.js:204](../src/config.js)「让后台低频抽取『主诉 / 辨证 / 处方 / 复诊』」；
- [consolidator.js:318](../src/consolidator.js)、[consolidator.js:628](../src/consolidator.js) 同类医疗措辞；
- [resolver.js:29](../src/resolver.js)「实体类型过滤（patient/project…）」示例。

### 2.3 运行期实验（证明解耦面与崩溃点）

在临时目录建库（schema 14，三张医疗表存在）后 `DROP TABLE cases/encounters/case_notes`，模拟「医疗扩展未启用」：

```text
schema_version = 14
医疗表存在 = ["cases","encounters","case_notes"]
core.reset(backup:false): THREW -> no such table: cases
core.caseCreate: THREW -> no such table: cases
core.upsertFact: OK
core.episodeCreate: OK
core.entityResolveForTurn: OK
```

结论：
1. I-3 的崩溃是**真实存在**的，不是理论风险；
2. I-4 的「降级分支」只在 `caseStore()` 返回 `null` 时生效，当前代码不会返回 `null`，所以「关域后 case* 不抛错」必须先改 `caseStore()`（文档步骤 2.2 已写，但 §4.4 表述误导）；
3. **好消息**：除 `reset()` 与 `case*` API 外，通用读写（`upsertFact`/`episodeCreate`/`entityResolveForTurn`）不碰医疗表——解耦面可控，迁移成本主要在 `entities.js` 的匿名病例与字段/提示词注入。

---

## 3. 文档缺陷（`docs/PHASE2-scope-revision.md`）

### 3.1 错误/失效行号（按影响排序）

| # | 文档位置 | 文档声称 | 3.5.0 实际 | 影响 |
|---|---|---|---|---|
| D-1① | §1.2 表、§3 步骤 2.3、§5.2 表 | `memory.js:3448-3451` 是 `DELETE FROM cases/encounters/case_notes` | 实际 `3448-3451` 是 `VACUUM INTO` 备份 + `backups.push`；DELETE 在 **3470-3473** | **严重**：按文档行号改会改到备份逻辑 |
| D-1② | §1.2 表 | `caseCreate` 在 `3997-4002`，11 个 API 区段 `3997-4064` | 实际 `3997-4002` 是 `episodeCreate` 内部 turn-id 表达式；11 个 API 在 **4019-4086** | **严重**：步骤 2.2 会改错目标 |
| D-1③ | §1.2 表 | `let caseRegistry` 在 `774` | 实际 **776**（774 是 `let entities`） | 中 |
| D-1④ | §1.2 表 | `caseStore()` 在 `1000-1006` | 实际 **1005-1011** | 中 |
| D-1⑤ | §1.2 表 | `caseRegistry = null` 在 `3498`、`3528` | 实际 **3520**、**3550**（3498=`DELETE FROM user_profile`，3528=`competence = undefined`） | 中 |
| D-1⑥ | §1.2 表 | 指代门控正则在 `3900` | 实际 **3922**（3900 是 Phase 2.3 注释） | 中 |
| D-1⑦ | §1.2 表 | 医疗注释在 `1615`、`1655`、`3699`、`3712` | 实际 1637/1677 为医疗措辞；**3699/3712 处无医疗内容**（3699=access shadow 注释，3712=`explainCompetence`） | 中：4 处中 2 处指向不存在的内容 |
| D-1⑧ | §1.5、§3 步骤 4.4 | `phase3-6.test.mjs:283` 调 `memory.reset()` | 实际 283 是 `memory.beliefSupersede`；`reset()` 在 **293** | 中 |
| D-1⑨ | §1.1 | `db.js:414-455`、`723-725`、`803-804`、`791`、`304-306` | **全部准确** | — |
| D-1⑩ | §1.3 | `cases.js` 全部行号（1-28、30-33、75-103、105、200-210、212/253/276/280、298/341、353/395/413、428-473、475-488） | **全部准确**（文件 489 行，末尾 `}` 在 488） | — |
| D-1⑪ | §1.4 | `entities.js` 行号（31-33、44-58、68-76、180-217、371、441、483-500、954-1054、1106-1128、1257-1280、1358-1361） | **基本准确**（`ENTITY_FACT_KINDS` 数组实体在 47-58，44-46 是注释；其余逐条命中） | — |
| D-1⑫ | §1.4 | `episodes.js:14`、`37` | **准确** | — |
| D-1⑬ | §1.4 | `context.js:2355-2356`、`3030-3053`、`3077-3083` | **准确** | — |
| D-1⑭ | §1.5 | `test/entity.test.mjs:32/37/66/82/100-110/161/191/285-286`、`phase2-1:114-115`、`phase2-2:65-114/177-192`、`phase2-3:65-92/118-119`、`case.test:144/155/174/191/223/236/239`、`review-followup:125-128/227-228`、`phase2-5:160-186` | **全部准确** | — |

> 注：`db.js`、`cases.js`、`entities.js`、`episodes.js`、`context.js`、测试的行号仍然准确；**失效集中在 `memory.js`——3.5.0 在 16xx 前新增了约 22 行，导致全部引用整体漂移 +22 或内容错位**。这恰好覆盖了 R2 最关键的 3 处（import、reset DELETE、11 个 API），使步骤 2 目前**不可直接照做**。

### 3.2 数字与口径错误

**D-2【中】「29 个入口」过期。** §1.5 开头称「当前 29 个入口中的医疗部分」；实际 `test/` 下 `.mjs` 为 **33 个**（含 `e2e.mjs`、`smoke.mjs`、`mood-fix-check.mjs`），CHANGELOG v3.5.0/README 自称「32 个入口」。三处数字互不一致。

**D-3【中】「patient 标签 12 处」口径不可复现。** §5.2 表称 `test/phase2-1/2-2/2-3` 中 `patient` 标签「12 处」。实测（`findstr /n /i "patient"` 逐行 + 正则计数）：
- `kind:'patient'` 构造/断言：**6 处**（phase2-1:114、115；phase2-2:65；phase2-3:65、66、118）；
- `role:'patient'`：**3 处**（phase2-2:76、107、177）；
- 仅作变量名/别名文本/`patient.id` 引用的行：**14 行**（phase2-1:187 SQL 直插；phase2-2:114/156/185/192；phase2-3:72/77/80/84/87/91/92/102）；
- 三个文件含 `patient` 的行合计 **23 行**。
文档的「12 处」既不是 kind 数、也不是 role 数、也不是行数，检查项无法作为门禁基线。

**D-4【中】「降级分支已就绪、不抛错」表述不准确。** §3 步骤 2.2 与 §4.4 称 11 个 API「已按 `if (!store) return null / [] / {ok:false}` 写好降级分支，无需改形状」「现有降级分支已就绪」。事实：分支存在，但 `caseStore()` 永不返回 `null`（除未打开库），所以当前 `caseCreate` 抛 `no such table`（§2.3）。正确表述应为「API 形状可复用，但必须先改 `caseStore()` 才生效」。

**D-5【中】`caseResolve` 的降级返回与文档不一致。** 代码返回 `{ status:'unavailable', reason:'no-store' }`（[memory.js:4052](../src/memory.js)），文档 §4.4 写 `{ok:false, reason:'unavailable'}`。迁移时按文档写断言会挂。

**D-6【中】§5.4 建议的 CI 门禁脚本不存在。** 计划文件 `tools/check-domain-boundary.mjs` 未创建；`tools/` 现有 6 个脚本均为演示/诊断工具，无域边界检查（这使 §5 的硬规则目前完全靠人工）。

### 3.3 迁移步骤的可执行性缺陷

**D-7【严重】§4.2 替代验收清单的第 5–8 项在通用核心**没有实现**。**
清单第 5–8 项要求「显式切换实体 → 新建」「线索重叠 → 复用」「线索完全冲突 → 新建候选」「多个 open Episode → ambiguous」。通用 Episode 层只有 `create/list/get/linkEntity/participants/forEntity/events/setStatus`（[episodes.js:53-370](../src/episodes.js)），`resolveTurnAndRecord` 只做「解析→建一条 Episode」（[memory.js:3965-4014](../src/memory.js)），**没有复用/新建/歧义判定**。唯一实现是 `assessCaseContinuity`（[cases.js:75-103](../src/cases.js)），它绑定 `cases` 表语义（`openCases`、`patientEntityId`）。
→ 结论：§4.2 这 4 项**不可直接落地**，文档既没给通用化方案（把 `assessCaseContinuity` 改造成 `assessEpisodeContinuity`），也没把它们列为实现任务。

**D-8【高】§4.2「9 项覆盖 13 项中的 11 项」的门禁等价性当前不成立。** 11 项中有 4 项无通用实现（D-7），1 项（时间线排序）在通用侧无测试（见 §4 缺口）。等价性需在实现 + 测试落地后才能声明。

**D-9【高】§3 步骤 3 未处理 schema 版本策略。** 步骤 3.2 只说「核心 `SCHEMA_SQL` 删除 3 表 3 索引」。但：
- `SCHEMA_VERSION = 14`（[db.js:33](../src/db.js)）未说明是否升版；
- 旧库已存在医疗表时，删除 `SCHEMA_SQL` **不会**删除旧表，`reset()` 守卫仍会看到表（表存在则 DELETE 成功，无害），但 `phase2-4` 测试在旧库上会「表在但无 schema 管理」；
- 文档未定义：旧库残留表是否清理、`schema_version` 是否递增、扩展升级如何与核心版本对齐。
→ 这是一个会产生「半迁移状态」的空洞，必须补。

**D-10【高】§3 步骤 3.3 只给「注入钩子」，未覆盖匿名病例迁移路径。** 匿名病例（`entities.js:954-1054`、`1106-1128`、`1257-1280`、`1358-1361`）依赖：`entities.session_id` 列、`entities(kind='case')`、焦点机制（`rememberFocus`/`focusEntities`）、`ingestTurns`/`resolveForTurn` 的通用采集流程。步骤 3.3 只写「`extractCaseAnchor` 钩子点 + 词表注入」，不足以指导实现者把这些 API 从 `entities.js` 搬走（而且搬走会同时影响 `ingestTurns` 与 `resolveForTurn` 两个通用入口）。

**D-11【中】§3 步骤 2.1 的 `config.domains` 未实现，且对象型配置无深合并。** 当前 `config.js` 无 `domains` 字段（[config.js:37-94](../src/config.js)）。文档「未识别键记 warning（沿用该文件既有做法）」基本成立——`prepare()` 确在 [config.js:235-245](../src/config.js) 对未知顶层键记 warning；但 `prepare` **不做深合并**，`domains` 作为对象一旦新增，用户只传 `{ medical: true }` 时会整体覆盖默认对象。文档只写「归一化为布尔」，未提对象级合并策略，实现时容易留下「部分配置丢默认」的坑。

**D-12【低】§3 步骤 2.3 的 `tableExists` 在 `db.js` 不存在。** 文档笼统说「用 `SELECT 1 FROM sqlite_master …`」，但 `db.js` 只有 `ensureColumn`/`applySql`（[db.js:791-793](../src/db.js)），需要新增 helper 或就地写查询，文档未说明放哪、是否导出。

**D-13【中】§3 步骤 4.3（测试分层）与步骤 5（文档收口）全部未执行。**
- `test/README.md:29` 仍把 `phase2-4` 列为标准回归；
- `PHASE2-EVIDENCE.md:79-90` 仍为「2.6 Phase 2.4 交付」；
- `docs/MIGRATION-phase2-4.md` 未标「可选扩展」；
- `docs/DESIGN-phase2-case.md` 未标领域扩展；
- `README.md:211` 仍写「v2.9.0：Phase 2.4 Patient / Case / Encounter 分离」，与同文件 28 行的「标记为可选」自相矛盾；
- `README.md`/`CHANGELOG.md` 均无域开关说明。

**D-14【中】文档基线与当前版本不一致。** 文档写「版本基线 v3.4.1（schema 14）」，当前是 3.5.0 / commit 7a06cf5。这正是 D-1 全部行号漂移的根因；文档没有「行号锚点随版本更新」的机制。

**D-15【低】§1.4 遗漏多个医疗耦合点。** 遗漏：`continuity.js:22`（`'medical'` domain key）、`guardrail.js:159/171`（患者/剂量等）、`config.js:204`、`consolidator.js:318/628`、`resolver.js:29`、`db.js:389/607-609`。这些使「相邻医疗耦合」清单不完整，迁移工作量被低估。

**D-16【低】§1.5 测试归属遗漏医疗断言。** 未列：`test/entity.test.mjs:161-165`（`kind:'patient'` + `{kind:'主诉'}` 渲染断言）、`261-275`（主诉/处方抽取）、`e2e.mjs:53-54`（主诉/处方端到端）、`fixes.test.mjs:199/264-270/292-294`（患者/主诉）、`phase2-1:187`（SQL 直插 `'patient'`）、`phase2-5:214`（旧别名 migration 用 patient）。

**D-17【低】§6.1 的「未做任何 git 提交（本机 PATH 中无 git）」在当前环境仍成立，但与任务检查点「commit 7a06cf5」矛盾**——说明提交发生在别的环境。属流程信息不同步，不影响代码判定，记录备查。

---

## 4. 通用 Phase 2 验收：替代清单与当前缺失

目标：用「软件项目 / 人物 / 公司 / 生活事件」替代医疗场景，且不依赖 `cases`/`encounters`/`case_notes`、不依赖 `kind='patient'`。

| # | 验收项（通用） | 现有覆盖 | 状态 | 缺口 |
|---|---|---|---|---|
| G1 | 同一实体多段独立 Episode（项目 A 两段 task，各自标题/时间/参与者） | `phase2-2.test.mjs` 项 3（但主体是 `kind='patient'`） | ⚠️ 部分 | 需改 `project` 主体；断言「标题/时间独立」当前只断言条数 |
| G2 | 不同实体互不混淆（项目 A/B 的 Episode/参与者/要点互不串） | `phase2-2` 项 4、项 7（A/B 角色隔离） | ⚠️ 部分 | 缺「同角色下两个项目实体互不串」的断言 |
| G3 | Episode 幂等（同一 `source_turn_id` 只建一条） | `phase2-2` 项 2 | ✅ 已覆盖（主体需换 `project`） | — |
| G4 | 时间范围与排序（`started_at`/`occurred_at` 排序、来源类型保留） | `phase2-4` 项 6（医疗要点时间线） | ❌ 缺失 | 通用 Episode 无排序测试；`episodes.js` list 的 ORDER BY 未被断言 |
| G5 | 显式切换实体 → 新建、不串对象 | 仅 `cases.js` 的 `assessCaseContinuity`（医疗） | ❌ 缺失 | 通用层无「复用/新建」判定能力（D-7） |
| G6 | 线索重叠 → 复用当前 open Episode | 仅 `cases.js` | ❌ 缺失 | 同上，需通用化连续性判定 |
| G7 | 线索冲突 → 新建候选、不合并 | 仅 `cases.js` | ❌ 缺失 | 同上 |
| G8 | 多个 open Episode → ambiguous、不擅自选择 | 仅 `cases.js` | ❌ 缺失 | 同上 |
| G9 | 角色隔离 + 未绑定 fail-closed（A 不能读 B；未绑定创建/查询/解析全拒绝；越权实体不能关联） | `phase2-2` 项 7/8/9、`phase2-3` 项 11、`phase2-1` 项 6/7、`phase2-5` S1 | ✅ 已覆盖 | 需把主体从 `patient` 改为 `project/person` |
| G10 | `memory.reset()` 在医疗表缺失时仍成功（核心不依赖医疗表） | 无 | ❌ 缺失（新增门禁） | 这是 I-3 的验收点，必须有专门用例 |
| G11 | 未启用医疗扩展：`cases` 表不存在、`case*` API 返回 `null/[]/{ok:false}` 且不抛错 | 无 | ❌ 缺失（新增门禁） | 依赖 I-4 修复后才能测 |
| G12 | 通用实体档案/注入渲染不含医疗标签（`kindLabelOf` 通用集） | `entity.test.mjs` 项 9（person→人物） | ⚠️ 部分 | 缺 `project/organization` 标签断言；`patient` 断言应移出通用套件 |
| G13 | Character Entity Knowledge 私有性（`private_summary` 仅本角色可读） | `phase2-1.test.mjs` 项 6（138-146）：A 设 `privateSummary`，B 读 `entityKnowledge` 返回 `null`、别名返回 `[]` | ✅ 已覆盖 | 仅主体为 `patient`（应换 `person`）；无实质缺口 |
| G14 | Alias 归一化冲突 / 合并纠错（`merged_into` 落到 active 目标） | `phase2-5` 项 2/3/9 | ✅ 已覆盖 | 主体含 `patient`，需改 |

**结论：** 文档 §4.2 的 9 项中，**4 项（G5–G8）在通用核心无实现**、**1 项（G4）无测试**、**2 项（G1/G2）仅覆盖一半且用医疗主体**。可以立即建立的门禁：G3/G9/G13/G14 的「改名版」（去 `patient` 主体）+ 新增 G10/G11（关域后 reset/`case*` 行为），G12 补 `project/organization` 标签断言即可。真正需要新实现的只有 G4（排序断言）与 G5–G8（通用 Episode 连续性判定）。

建议的落地顺序：
1. **先建 G10/G11 两条最小门禁**（它们把 I-3/I-4 钉死，且不依赖任何新能力）；
2. 把 phase2-2/2-3/phase2-1 的 `patient` 主体与断言换成 `project/organization/person`（纯文本替换 + 3 处 `role:'patient'`），使 G1/G2/G9/G14 通用化；
3. 补 G4（排序）与 G12 的 `project/organization` 标签断言；
4. **再决定 G5–G8**：要么把 `assessCaseContinuity` 抽成通用 `assessEpisodeContinuity`（推荐，与 §4.2 断言一致），要么从 Phase 2 验收中移除并明确「Episode 连续性属 Phase 4 Continuity」。当前文档把它当 Phase 2 验收但没有实现计划，是最大的范围空洞。

---

## 5. 迁移步骤逐条可执行性判定

| 步骤 | 文档状态 | 可执行性判定 | 关键问题 |
|---|---|---|---|
| 1 标记 `cases.js` | ✅ 自称完成 | ✅ 已落地（`cases.js:1-21`、`24-28`） | `DOMAIN_KEY`/`OPTIONAL` 全仓库无消费者（`grep` 0 处引用），是纯注释性标记 |
| 2 配置门禁（`config.domains` + 动态 import + reset 守卫） | ⏳ 未做 | ⚠️ **按文档行号不可直接执行** | 行号全错（D-1①③④⑤），`config.domains` 无对象级深合并（D-11），`tableExists` 不存在（D-12），`caseResolve` 降级形状不符（D-5） |
| 3 独立目录/插件（搬 schema、搬 cases.js、注入词表/提示词、枚举解耦、命令注册） | ⏳ 未做 | ⚠️ 方向可执行，**细节不足** | schema 版本策略缺失（D-9）；匿名病例迁移路径缺失（D-10）；`continuity.js:22 'medical'` 未纳入（D-15） |
| 4 测试分层（通用门禁 / 医疗套件 / `reset` 用例） | ⏳ 未做 | ⚠️ 可执行，但基线不可复现 | `29 个入口`、`patient 12 处`、`phase3-6:283` 均错（D-2/D-3/D-1⑧）；`phase2-5-medical` 拆分后 M1/M2 的医疗措辞（「那位病患」「其他患者」）文档只说改 `kind`，未说改文本 |
| 5 文档收口 | ⏳ 未做 | ✅ 可执行 | 6 处目标文档均未改（D-13）；另需同步 `README.md:211` 与 `continuity.js:22` |

---

## 6. 回归测试记录（本次实测）

运行方式：`node.exe test/<name>.test.mjs`，工作目录 `dsh-brain-main`，串行执行。

| 测试 | 退出码 | 项数 | 医疗依赖 |
|---|---|---|---|
| `test/phase2-1.test.mjs` | 0 | 10 项 | 借用 `kind='patient'`（114-115、187）；运行期触发匿名病例（日志 `case-created`/`case-upgraded`） |
| `test/phase2-2.test.mjs` | 0 | 10 项 | 借用 `patient` 实体 + `role:'patient'`（65、76、107、177） |
| `test/phase2-3.test.mjs` | 0 | 11 项 | 借用 `patient` 实体 + 医疗别名文本（65-66、84、91-92、118） |
| `test/phase2-4.test.mjs` | 0 | 13 项 | **全量医疗**（`cases/encounters/case_notes`） |
| `test/phase2-5.test.mjs` | 0 | 10 项 | M6/M7 医疗（160-186），M1/M2 借 `patient`（118-137） |
| `test/entity.test.mjs` | 0 | 27 项 | 医疗 kind/字段/提示词断言（32、37、66、82、100-110、161-165、191、261-275、285-286） |
| `test/case.test.mjs` | 0 | 12 项 | **全量医疗**（匿名病例/`kind='case'`/`主诉`） |

全部通过（合计 93 项），说明「当前代码是自洽的、可回归的」；**但这恰好证明医疗分支仍是核心路径的一部分**——把医疗表/模块关掉，上述 7 个套件中至少 3 个会崩（phase2-4/2-5/case），2 个通用套件会被 `reset` 连带（competence/fixes，本轮未跑但代码路径确定）。

未运行但受 I-3 影响的套件（代码路径确定）：`competence.test.mjs:466`、`fixes.test.mjs:180`、`phase3-6.test.mjs:293`、`smoke.mjs` 的 `/brain reset confirm` 用例。

---

## 7. 优先级建议（给实现方）

1. **P0（破坏性风险）**：I-3 `reset()` 医疗表守卫 + I-4 `caseStore()` 域门禁（两者必须同批，否则关域即崩）；同时按 **当前行号** 修正文档 `memory.js` 的 3 处关键引用（3470-3473、1005-1011、4019-4086）。
2. **P0（验收空洞）**：先落 G10/G11 两条门禁测试，把「关域仍可 reset / case* 不抛错」钉住。
3. **P1（核心污染）**：I-6/I-7/I-8——`ENTITY_FACT_KINDS`、`ENTITY_EXTRACT_PROMPT`、匿名病例从 `entities.js` 注入化/搬离；这是最大工作量。
4. **P1（测试分层）**：`test/README.md`、`PHASE2-EVIDENCE.md` 去医疗化；`phase2-4`/`case` 标为可选套件；`phase2-5` 拆出 M6/M7。
5. **P2（枚举/命令/文档）**：I-13/I-14/I-16 枚举解耦与 `continuity.js:22`；`context.js` 子命令注册化；D-13 文档收口；README/CHANGELOG 域开关说明。
6. **P2（可维护性）**：建 `tools/check-domain-boundary.mjs`（§5.4 伪代码可直接用），并把它接进测试 README 的「门禁」段落，避免行号再次漂移后无人发现。

---

## 附录 A：3.5.0 正确行号索引（供后续迁移直接引用）

- 医疗 schema：`src/db.js:411-455`（表 414-427 / 428-441 / 443-455）；索引 `src/db.js:723-725`；`session_id` 补列 `src/db.js:803-804`
- 核心 import：`src/memory.js:51`
- 医疗槽位：`src/memory.js:776`（声明）、`1004-1011`（`caseStore()`）、`3520`/`3550`（置 null）
- reset 硬依赖：`src/memory.js:3470-3473`
- 11 个医疗 API：`src/memory.js:4019`（caseCreate）、`4025`（caseGet）、`4031`（caseList）、`4037`（caseForPatient）、`4043`（caseSetStatus）、`4050`（caseResolve）、`4057`（encounterCreate）、`4063`（encounterList）、`4069`（caseAddNote）、`4075`（caseNotes）、`4081`（caseTimeline）
- 医疗实现：`src/cases.js:1-28`（标注）、`30-40`（常量/状态机）、`75-103`（连续性纯函数）、`105-135`（SQL/仓储）、`200-210`（patientById）、`212`（create）、`253`（list）、`276`（patientCases）、`280`（setStatus）、`298`（createEncounter）、`341`（encounters）、`353`（addNote）、`395`（notes）、`413`（timeline）、`428-473`（resolveForPatient）、`475-488`（导出）
- 实体层污染：`src/entities.js:31-33`（patient kind）、`47-58`（ENTITY_FACT_KINDS）、`69-76`（抽取提示词）、`130-133`（NOT_NAMES 医疗词）、`180-217`（症状词表/语境/锚）、`371`（名字门槛）、`441-442`（渲染）、`483-496`（kindLabel）、`954-1054`（匿名病例）、`1106-1128`（采集路径）、`1257-1280`（resolveForTurn）、`1358-1361`（导出）
- 枚举：`src/episodes.js:14`（`'case'`）、`37`（`patient/doctor`）；`src/continuity.js:22`（`'medical'`）
- 命令/视图：`src/context.js:2355-2356`、`2384`、`2397`、`3030-3053`、`3077-3083`
- 其它：`src/guardrail.js:159/171`、`src/config.js:37-94`（无 domains）、`src/config.js:204`、`src/consolidator.js:318/628`、`src/resolver.js:29`
- 测试：`test/phase2-4.test.mjs:1-249`（13 项）、`test/phase2-5.test.mjs:118-137`（M1/M2）、`160-176`（M6）、`178-186`（M7）、`test/review-followup.test.mjs:125-133`、`227-236`、`test/case.test.mjs`（12 项）、`test/entity.test.mjs:161-165/261-275`、`test/e2e.mjs:53-54`
- 版本：`src/db.js:33`（SCHEMA_VERSION=14）、`src/db.js:791`（ensureSchema）

## 附录 B：与 ARCHITECTURE-unified §4 / §7 的逐条对照

| 架构条款 | 当前实现 | 判定 |
|---|---|---|
| §4 保留核心 Entity/Alias/Knowledge/Episode/Participants/Reference | 存在，但 Entity 类型词表、字段白名单、抽取提示词被医疗主导 | ⚠️ 形式保留、语义污染 |
| §4 移出核心 Patient/Case/Encounter/Diagnosis/Medication/检查/时间线 | 仍在核心 schema、核心服务、核心 API | ❌ 未移出 |
| §4 cases.js 标记为 medical domain extension（可选） | 仅注释 + 常量，无运行时语义 | ⚠️ 标记完成、解耦未开始 |
| §4 通用核心不得依赖医疗表 | `reset()` 硬依赖（实测崩溃） | ❌ 违反 |
| §4 医疗扩展只能通过 Domain Extension 加载 | 静态 import + 同一 `SCHEMA_SQL` | ❌ 违反 |
| §4 实体身份分层（公共/私人，别名不跨角色） | `character_entity_knowledge` 私有性存在，`phase2-1` 项 6 已验私有字段 | ✅ 实现与验收均有（主体待去 `patient` 化） |
| §7 第 2 条：Phase 2 医疗降级，核心测试改通用 | 未执行 | ❌ 未开始 |

---

*本报告只陈述事实与可复现证据；未对源码做任何修改。审查脚本位于 `%TEMP%\dsh-review\`（`check-lines.mjs`、`check-lines2.mjs`、`probe-decouple.mjs`），可复跑。*
