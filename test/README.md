# 自测

不依赖 DSH、不联网：用 `fs.mkdtemp` 建临时目录（SQLite 临时库）+ 极简假 Cordis ctx
（`get` / `provide` / `effect` / `on` / `emit` / `inject`）、假 `systemPrompt`、
假 `commands`、假 `llm` 装载四个插件行，模拟 `session/event` 投递。

```powershell
$node = 'C:\Users\Administrator\.dsh\dsh-runtimes\dsh-next-primary-runtime\dependencies\node\bin\node.exe'
& $node test\smoke.mjs            # 149 项：存储/采集/记忆/情绪/人格/上下文/命令/降级
& $node test\e2e.mjs              # 14 项：整理→角色 bootstrap→实体抽取→注入 全链路
& $node test\entity.test.mjs      # 26 项：实体层（通用语境；抽取/关联/扩散/槽位/结构化字段）
& $node test\character.test.mjs   # 10 项：角色层（版本化存储/降级）
& $node test\role.test.mjs        # 16 项：域角色（通用规范 + 红线不丢 + 信号否定词）
& $node test\fixes.test.mjs       # 9 项：v2.3.1 修复回归
& $node test\scope.test.mjs       # 13 项：v2.3.2 事实作用域 + schema 6→7 迁移
& $node test\case.test.mjs        # 12 项：v2.3.3 匿名病例（没有名字也能认人）
& $node test\confidence.test.mjs  # 22 项：v2.3.4 置信度/来源/元认知/explain（P0a）
& $node test\isolation.test.mjs   # 20 项：v2.3.5 角色隔离/U 层（P0.5, schema 14；narrative 已删）
& $node test\competence.test.mjs  # 24 项：v2.3.6 能力档案/三级护栏/日志（P0.6, schema 14）
& $node test\access.test.mjs      # 26 项：P1 前置 access 打分/归一化/shadow（纯函数）
& $node test\access-shadow.test.mjs # 13 项：v2.3.7 access shadow 接线（不改输出/active 换序/日志）
& $node test\access-auto.test.mjs # 17 项：v2.3.8 access auto 切换判据（统计/ready/切序/meta/命令）
& $node test\felt.test.mjs        # 17 项：v2.3.7 即时体验 felt（7 标签/顺序/注入/落库/开关）
& $node test\felt-regression.test.mjs # 20 项：v2.3.8 felt 阈值边界/幂等/阈值配置/阈值版本
& $node test\phase1.test.mjs       # 26 项：v2.5.0 Phase 1 + v2.5.1 P1 补丁（schema 14）
& $node test\phase2-1.test.mjs     # 10 项：v2.6.0 Phase 2.1 实体/别名/角色认知
& $node test\phase2-2.test.mjs     # 10 项：v2.7.0 Phase 2.2 结构化 Episode
& $node test\phase2-3.test.mjs     # 11 项：v2.8.0 Phase 2.3 自动解析/指代
& $node test\phase2-4.test.mjs     # 13 项：v2.9.0 Phase 2.4 患者/病例/就诊
& $node test\phase3-1.test.mjs     # 11 项：v3.0.0 Phase 3.1 认知档案/观察/观点
& $node test\phase3-2.test.mjs     # 11 项：v3.1.0 Phase 3.2 人格演化/关系
& $node test\phase3-3.test.mjs     # 13 项：v3.2.0 Phase 3.3 跨角色授权/共享
& $node test\phase3-4.test.mjs     # 10 项：v3.3.0 Phase 3.4 知识交流/Composer
& $node test\phase3-5.test.mjs     # 9 项：v3.3.1 H1/H2 安全回归
& $node test\phase3-6.test.mjs     # 14 项：v3.3.2 M1–M7 / 部分 L 修复回归
& $node test\phase2-5.test.mjs     # 10 项：v3.3.3 Phase 2 审查修复回归
& $node test\review-followup.test.mjs # 24 项：v3.3.4–3.3.9 复核跟进回归
& $node test\phase3-spec.test.mjs # 18 项：Phase 3 规范（自动认知/Composer/人格历史/curated）
& $node test\phase4-1.test.mjs # 10 项：Phase 4.1 Continuity Record
& $node test\phase3-public.test.mjs # 10 项：公共知识域隔离/软删除
& $node test\phase4-2.test.mjs # 13 项：Structured Knowledge/Decision/Action/Artifact
& $node test\phase4-resolver.test.mjs # 12 项：Record Resolver 状态机
& $node test\phase2-generic.test.mjs # 15 项：无医疗的通用 Entity/Episode 验收
& $node test\phase4-3.test.mjs # 18 项：Domain Registry / extension 校验与落库
& $node test\phase4-context.test.mjs # 10 项：Resolver/事项上下文接线
& $node test\followup-v382.test.mjs # 14 项：v3.8.2 Phase 2/3/4 残余收口（密钥/角色/门槛/唯一约束/领域状态/迁移器/Composer/shared continuity）
& $node test\mood-fix-check.mjs   # 情绪回归探针
& $node tools\verify-learning.mjs # 召回自学习端到端
```

全部跑完都是退出码 0（`e2e.mjs` 在 v2.3.1 修好了收尾的 EPERM）。

## v3.3.6 统一访问上下文（`test/review-followup.test.mjs`）

- 裸 `characterId` 与伪造 boundary 对 `facts`/`recentTurns`/`recallOriginals`/
  `recallEpisodes`/`recentExperience`/`factsForPrompt` 全部返回空；
- 正常 `sessionId` 仍可读同角色数据；
- 单角色 self 回退保留，多角色无绑定 fail-closed。

## v3.3.4 复核跟进（`test/review-followup.test.mjs`）

- `entityApplyExtraction` 未绑定/显式 characterId 拒绝；正常 session 可用。
- `entityIngest` 混合会话拆分，A/B 不互相写入。
- observation 共享来源/未知来源拒绝；setPrivateSummary 归档拒绝。
- 「该/其」接回焦点，「其他/其中」不触发。
- merged 患者病例落 active 目标；过去 expiresAt 创建即 expired。
- M3 reevaluate 失败回滚、重试补历史；M5 来源一致性与 grant 校验。
- matchAliases 英文词边界。

## v3.3.3 修复回归（`test/phase2-5.test.mjs`）

- **S1**：未绑定会话的实体写入/读取 fail-closed。
- **S2**：归档实体不复用；merged 落到目标；归档不可写别名/认知。
- **M1/M2**：歧义不被焦点升级；「其他患者…」不被焦点接管。
- **M4**：事务内 Episode 不丢失/不抛嵌套事务错误。
- **M5**：迁移别名 confidence=0.85，可按别名 matched。
- **M6/M7/L2**：归档/合并患者不可建病例；encounter 跨病例冲突返回 null；
  addAlias 冲突返回既有。

## v3.3.2 修复回归（`test/phase3-6.test.mjs`）

- **M1**：重复撤销只 challenge 一次；**M4**：证据合并不覆盖。
- **M3**：belief / relationship 历史写入失败时整体回滚。
- **M2/M6**：懒过期 shared 可查且不注入；非法 `expiresAt` 拒绝；过期 pending 不能激活。
- **M5**：伪造 shared 来源被拒绝；observation 不再接受 shared 来源。
- **L1/L3/L4/L6/L7**：评估部分更新、撤销后交付 null、初始 status、观察引用、superseded 状态。
- **M7**：reset 清理评估表。

## v3.3.1 安全回归（`test/phase3-5.test.mjs`）

- **H1**：显式 `characterId` 不再成为身份来源；手工 boundary 对象被拒绝；
  `boundaryFor()` 生成的可信上下文可用；正常 sessionId 路径不变。
- **H2**：active shared 可读；撤销 grant / 撤销 shared / 过期后 get 返回 null；
  审计列表仍可见；Composer 不注入失效 shared。
- **不回归**：未绑定会话、跨角色仍拒绝。

## v3.3.0 回归（`test/phase3-4.test.mjs`；schema 14 增量）

- **知识交流**：评估共享知识（幂等更新）；形成接收角色自己的 belief，
  `source_type=shared_knowledge`、`shared_knowledge_id`。
- **不冒充亲历**：共享内容不写入 observation/episode。
- **重新评估**：撤销 grant、撤销 shared、过期 → 相关 belief challenged，历史保留。
- **Composer**：来源标签完整；A 看不到 B 的共享知识；撤销后不注入。
- **隔离**：C 不能评估/转化 B 的共享知识；未绑定拒绝。

## v3.2.0 回归（`test/phase3-3.test.mjs`；schema 14 增量）

- **授权**：无授权拒绝；单资源授权只交付该资源；不能扩大范围。
- **生命周期**：pending 不生效；撤销后立即拒绝并级联 shared revoked；过期拒绝。
- **接收者**：B 不能冒用 C 的授权；不能撤销 A 的授权或替 A 创建。
- **未来记忆**：旧授权不覆盖新增资源；共享知识内容为快照。
- **隔离**：未绑定会话拒绝授权与共享知识读写。

## v3.1.0 回归（`test/phase3-2.test.mjs`；schema 14 增量）

- **人格基线**：按角色读取；普通变化不覆盖 baseline；元信息仅显式设置。
- **人格变化**：提议→批准→应用；未批准不能应用；单次负面反馈拒绝后不变；
  长期重复应用形成可演化特征并保留历史。
- **关系**：按角色创建/合并状态，每次变化写历史；A/B 对同一目标互不影响。
- **边界**：B 不能批准/应用 A 的变化；未绑定会话拒绝；情绪不自动改人格。

## v3.0.0 回归（`test/phase3-1.test.mjs`；schema 14 增量）

- **认知档案**：每角色独立、版本递增、历史可查。
- **观察**：来源类型/时间/实体过滤；同 source_turn 幂等；可关联 Episode。
- **观点**：创建/更新/挑战/替代，全部写变化历史；同对象多观点不压缩。
- **上下文**：带 SELF_OBSERVATION / SELF_BELIEF 标签，只含当前角色。
- **隔离**：同一实体 A/B 观点互不覆盖；未绑定会话拒绝读写。

## v2.9.0 回归（`test/phase2-4.test.mjs`；schema 14 增量）

- **病例模型**：患者实体 + 多段病例；病例生命周期与非法迁移拒绝；
  同一患者多病例、不同患者互不混淆。
- **就诊/时间线**：`source_turn_id` 幂等；要点类型/来源/发生时间；时间线按时间排序。
- **冲突保护**：显式换患者新建；症状重叠复用；症状/药物完全不重叠新建候选；
  多开放病例 ambiguous。
- **隔离**：B 不能读 A 的病例/就诊/要点；未绑定拒绝；越权患者被拒绝。

## v2.8.0 回归（`test/phase2-3.test.mjs`；无 schema 变更）

- **候选排序**：名字/高置信别名 resolved；低置信别名 candidate；多候选 ambiguous。
- **指代**：先建立焦点，「他」接回同一实体；无焦点或普通陈述不猜测；kind 过滤生效。
- **自动记录**：resolved → captured Episode + 参与者且重复 turn 幂等；
  candidate/ambiguous → candidate Episode 无参与者；unresolved 不建 Episode。
- **隔离**：B 解析不到 A 的实体；未绑定 denied。

## v2.7.0 回归（`test/phase2-2.test.mjs`；schema 14 增量）

- **Episode**：创建/读取、类型与来源、同一实体多段经历、多参与者与按实体反查。
- **生命周期**：合法迁移 + 审计事件；非法迁移拒绝；同状态 no-op；归档后仍可检索。
- **幂等**：同 `(character, source_turn_id)` 只建一个。
- **隔离**：B 不能读/关联 A 的 Episode；未绑定会话拒绝创建/查询/改状态；
  参与者必须属于同一角色。

## v2.6.0 回归（`test/phase2-1.test.mjs`；schema 14 增量）

- **实体连续性**：同角色跨会话识别同一实体（matched）；别名（含来源/置信度）可匹配；
  同别名多实体返回 ambiguous；无命中返回 new 且不自动建；candidate 状态返回 candidate。
- **角色隔离**：B 读不到 A 的实体、别名、私有认知；未绑定会话返回 denied；
  merged/archived 不参与常规解析。
- **迁移**：旧 `entities.aliases` 文本导入结构化别名与 known 认知；重复打开不重复导入。

## v2.5.0 回归（`test/phase1.test.mjs`；schema 14）

- **边界**：`bound` / `degraded` / `denied`；`auto` 只在单角色部署回退 `self`，多角色未绑定即拒绝；
  缺会话即拒绝；`space:<character>` 1:1 映射。
- **容量**：`maxFactsPerSide` 按角色淘汰（A 写满不淘汰 B）；`maxFactsTotal` 只拒绝当前角色新写入。
- **会话隔离**：绑定会话的事实/原文互不可见；未绑定会话不注入；注入冷却按会话隔离。
- **情绪/人格**：`mood_state` / `persona_traits` 按 `character_id` 读写，互不影响。
- **迁移 13→14**：单角色旧情绪/人格/摘要归 `self`；多角色进 `memory_quarantine` 且不被继承；
  `cognitive_spaces` 覆盖角色卡与会话绑定角色。
- **降级**：`init` 失败 `health()=unavailable`、不注入角色记忆、`/brain health` 可见。
- **采集顺序**：落库失败保留 pending、不推进助手水位；成功后清理并可重放。
- **验收补强**：`/brain memory <关键词>` 跨角色隔离、情节/摘要隔离、未绑定原文检索拒绝、
  多角色缺绑定写入进隔离区、同会话切角色不继承上下文/冷却、Pending 重放幂等。
- **v2.5.1 P1 补丁**：facts 唯一键含角色（A/B 同事实各留一条）、搜索/召回缺 `sessionId`
  （`undefined`/`null`/空串）一律拒绝、注入反馈按会话+角色、临时用户文本按角色、
  关系权重按角色轮数、`/brain mood|persona` 读取当前角色。

## v2.3.8 回归（`test/access-auto.test.mjs` + `test/felt-regression.test.mjs`；schema 13 不变、默认行为不变）

- **access 自动切换判据**：`accessScoring` 四态（默认仍 `shadow`）；shadow 统计存 `meta`
  （`access.shadow.stats`，**有上限/幂等**：每类型轮/样本 ≤1000、错误 ≤1000，`normalizeShadowStats` 幂等）；
  ready 边界：每类型「样本 ≥200 或 轮 ≥20」+ `overlapRate ≥0.85` + `top1Same ≥0.90` + `errors === 0`；
  样本不足 / overlap 不达标 → 不切；ready 后按会话切 `active`（写 `access-auto-switched`）且**注入顺序真的变**；
  `active` 下继续写 `access-shadow` compare 日志但不再累计判据样本；`legacy` 不算不写不落统计；
  预览（`advanceState:false`）不污染统计；`/brain access` 输出形状、`/brain access reset` 回退观察期。
- **felt 回归**：7 标签固定顺序、每轮 ≤2、冲突 → 说不上来、平静不描写；阈值边界
  （`|valence−0.5| = 0.15`、`energy = 0.3`、`turns = 10`、`curiosityEnergy = 0.5`、`conf = 0.5`）；
  同一输入幂等；空/脏值不崩；`feltThresholds` 可配置（非法值回落默认、越界夹紧、归一化幂等）；
  `feltForTurn` 透传 `thresholds`；`feltSnapshot` 带 `felt_v`；元认知仍只有两条；
  `feltEnabled=false` 零注入、不写 `experience`。

## v2.3.7 回归（`test/access-shadow.test.mjs` + `test/felt.test.mjs` + `test/isolation.test.mjs`）

- **narrative 删除（schema 12）**：四列已不存在；服务方法 `narrativeOf/setNarrative` 与
  `/brain narrative` 命令移除；旧参数被忽略（不再过滤）；schema 11→12 删列迁移后旧数据/角色绑定完整。
- **access shadow**：`accessScoring` 默认 `shadow`、非法值回落；shadow 注入与 legacy **逐字相同**；
  stats/日志含每项 access/旧分/曝光/ageDays + compare/wouldDrop；`exposureAvailable` 缺失标记；
  `active` 换排序且可回退、配额上限仍生效；`quotaPick` 集成。
- **felt**：7 标签固定顺序、每轮最多 2 个、各命中条件/冲突/平静；注入行含"不新增情绪词"；
  元认知只有"没把握/猜的"两条；schema 13（`experience` + `episode.felt`）；稀疏落库幂等；
  `feltEnabled` 默认 false（零注入/零写表）、开启后注入并落库。

## v2.3.6 回归（`test/competence.test.mjs`）

- schema 13（v2.3.6 时是 11）：`user_competence` / `guardrail_log` 两表 + 索引；旧库幂等建表。
- 证据：产出边际递减 `1−e^(−n/20)`、确认几轮接近上限、纠正单次即满权重（**纠正 > 确认**）、
  术语密度 +0.15（启发式）、回退单次 −0.30、"坚持"最多 +0.05；沉默不计分；
  `E = clamp(Σ,0,0.75)`；180 天半衰期。
- 档位：`combineLevel` —— 证据最多到熟手，**专家只能声明**；声明硬覆盖；`auto` 回证据档。
- 服务：能力是**用户级**（切角色不变）；`noteSignal` 落库；`explainCompetence` 分项齐全。
- 护栏：tier 映射（说明/提示/跟随）；**同一请求 expert / novice 硬检查结果完全相同**；
  剂量上限/下限、区间、配伍禁忌、U 层过敏命中；**不可逆动作永远 requiresConfirm**；无"拒绝"档。
- 日志：`memory.evaluateGuardrail` 每次落一行 `guardrail_log`（session/turn/domain/tier/level/
  hard_checks/action），`/brain competence` 可回看最近评估。
- 注入：配置了域角色时出现「能力档位：…」；命中硬安全时出现「硬安全（必须提示…）」且不含"拒绝"。
- 命令：`/brain competence`、`/brain competence set <domain> <level|auto>`。
- `reset confirm` 连能力档案与护栏日志一起清。

## v2.3.5 回归（`test/isolation.test.mjs`）

- schema 13（v2.3.5 时是 10）：四张表补 `character_id`（turns/facts/episodes/entities），
  新表 `session_character` / `user_profile`，按角色索引 4 条；旧库幂等迁移；
  v2.3.5 的 `narrative` 列已删除（断言列不存在）。
- 默认会话角色 `self`；单角色默认行为与 v2.3.4 逐字不变。
- 角色隔离：A 会话写的事实/轮次/情节/实体（含匿名病例）B 角色读不到；A 自己读得到；
  切换角色后同一会话读新角色（旧角色数据不可见，切回来又能读到）；焦点不跨角色继承。
- U 层：白名单字段 + 非法字段拒绝；安全字段强制 `safety/pinned/shareable=1` 且**不被预算挤掉**；
  `shareable=0` 的字段不注入；U 对所有角色共享（设备级）。
- narrative：v2.3.7 起列已不存在——服务方法 `narrativeOf/setNarrative` 移除、旧参数被忽略
  （不再过滤，等同普通检索）；旧库 11→12 删列迁移后数据/角色绑定完整。
- 迁移 9→12：旧 `global` 事实 → `character/self`；`profile.user_name` → U 层 `name`（inferred）。
- 命令：`/brain character`、`/brain character set <id>`、`/brain user`、`/brain user set …`
  （形状 + 白名单报错）；`/brain narrative` 已移除（返回用法错误）。

## v2.3.4 回归（`test/confidence.test.mjs`）

- schema 8 → 9：`memory_facts` 补 `source_kind / n_plus / n_minus`，旧事实默认
  `consolidated / 0 / 0`（`conf = 0.5`，不假装有数字）。
- `conf = (n_plus+1)/(n_plus+n_minus+2)`（保留 3 位）；`used/ignored` 不参与 conf。
- 来源标记：规则抽取 → `user_said`；LLM 补充 → `inferred`；`upsertFact` 默认 `user_said`、可显式指定。
- 注入措辞：`conf < 0.4` →「（没把握）」、`inferred` →「（推测）」、两者只加一个「（没把握，推测）」；
  高置信事实不加前缀（旧格式不变）。
- 元认知：注入了低置信/推测事实时，段尾（收尾提示之前）出现「不确定的记忆要明说没把握/是猜的」；
  没有这类事实就不加。
- 确认/否定：句首 `对/是的/没错/就是这样` → `n_plus+1`；`不对/不是/错了/你记错了` → `n_minus+1`
  且 `weight−0.05`（下限 0.05）；「对不起」「对不对？」不误判；应用后清空（不会被连点）。
- explain：`debugSection:true` 时 `recall-explain` 每条含 `id / kind / score(或 null) / conf / sourceKind`。

## v2.3.3 回归（`test/case.test.mjs`）

- 锚点规则：症状 + 患者语境才算；「我头疼」是用户自己，不建；闲聊不建；「另一个病人」标记换人。
- 同一会话多轮 → 同一个病例；换人词 → 同会话新建第二个病例；病例渲染成
  「未命名患者（病例 · 头晕）」，不把症状当人名。
- 后来给出真名 → 病例并入具名对象、病例让出「当前对象」；升级时轮次与要点一起搬走。
- `resolveForTurn`：没点名时用本会话病例兜底；闲聊不注入；首次说症状就能建档。
- schema 8：`entities.session_id` 让同名症状在不同会话不互相复用。

## v2.3.2 回归（`test/scope.test.mjs`）

- schema 6 → 7：旧库重建表后事实一条不少、全按 `global`、`hits` 保留；重复打开不重复迁移。
- 写入归因：`event` 归来源会话、`preference` 归全局。
- 读取：会话事实只在本会话注入；换会话 / 没有会话 id 都不注入（fail-closed）；全局画像处处可见。
- `entity` 作用域只在【当前对象】命中时注入；`character` 作用域按 characterId 过滤。
- 同一句话在 session / entity 作用域各存一条（不被跨作用域合并）；`factScopeFilter:false` 退回全池。
- 旧签名 `applyFacts(userTexts, selfTexts, llmFacts)` 仍兼容（按 global 写）。

## v2.3.1 回归（`test/fixes.test.mjs`）

- `M1`：已归档 / 已后台消化的原文**不被 `maxTurns` 裁掉**；未归档未消化的仍按上限裁。
- `M2`：`/brain reset` 真的忘掉实体档案 / 归档记录 / 角色定义与版本 / 事实 / 原文。
- `M4`：零重叠的病例事实不再硬塞进别的对象；长期画像类（profile/preference/style/promise）例外。
- `D2`：assistant 角色的消息不进用户侧；连发两条用户消息不丢前一条。
- `R6`：注入总长不超 `maxChars` 且收尾提示必留；预览（`/brain`）不推进冷却状态。
- 插件层：`enabled: false` 的层不建库、不 provide、不注段、不注册命令。

## 端到端（v2.3.0，`test/e2e.mjs`）

假模型按 system prompt 判断"这次是谁在调"（角色 / 实体抽取 / 摘要 / 情节），
然后把整条链跑一遍：

- 两轮医患对话 → `turn/end` 触发后台整理；
- 整理顺带 bootstrap 角色（模型写「我是谁」）、结构化抽取患者字段（主诉/处方）；
- 再算注入：`【我是谁】` + `【当前对象 · 张三】` 都在，且角色段 order 在上下文段之前；
- 表意识槽位：「他今天怎么样」接回张三；激活扩散：提到张三时带出李四。

**这组测试证明"不装也能验证"**：插件装进 profile 前，整条链已经在这个假 Host 上跑通过。

覆盖（149 条断言，当前全过；跑完自动删除临时目录）：

## SQLite 存储（v1.1.0 新增）

- `db.single-shared-connection`：四层共享同一个 `DatabaseSync` 连接（引用计数单例）
- `db.file-created` / `db.tables-created` / `db.schema-version`：建表幂等 + meta/user_version=1
- `db.turn-write-query`：写入并查询轮次
- `db.unique-session-seq`：同一 `(session_id, seq)` 重复写入不重复（采集幂等）
- `db.transaction-rollback`：事务内抛错回滚，不留下脏数据
- `db.fact-norm-unique-merge`：事实 `UNIQUE(side, norm)` 兜底 + 相似度合并
- `db.max-turns-prune`：超过 `maxTurns` 自动删最旧轮次（v2.3.1：只删未归档未消化的）
- `db.connection-released` / `db.reopen-persists`：退出释放连接、重开后数据仍在
- `db.side-isolation`：user / self 两侧数据隔离
- `db.no-json-files`：不再写 memory.json / mood.json / persona.json / state.json
- `migrate.json-to-db` / `migrate.files-renamed` / `migrate.idempotent` / `migrate.collector-seq`：
  旧 JSON 幂等导入、文件改名 `*.imported-<ts>`、重复导入不重复
- `migrate.system-origin-only`：v2.3.1 起历史 system 行只标 `origin=system`，不再复制进 `memory_events`
- `db.reset-backup-file`：`/brain reset confirm` 前生成 `brain.db.bak-<ts>`
- `db.pending-user-persisted` / `db.pending-survives-reload` / `db.pending-cleared-after-pair`：
  用户消息在等助手回复期间持久化，插件重载后仍能配对（v1.1.1 修复「人类消息丢失」）
- `collector.skip-no-pending`：孤立 assistant 不会配成轮，统计里出现 `no-pending-user`
- `collect.subagent-agent-message-accepted`：`collectSubagents` 开关决定是否接受 agent-message 来源

## 采集

- `collect.pairs-turn`：user/message + assistant/message 配对成一轮
- `collect.filters`：subagent 会话 / id 命中 `pet` / 过短消息 / 合成注入消息跳过
- `collect.session-included-rules`：include/exclude/subagent 规则
- `collect.truncate`：超长消息截断到 `maxTextChars`
- `collector.direct-events`：采集器直测（未配对的助手消息不记一轮）

## 记忆

- `facts.user-extract-profile-project`、`facts.user-ignore-question`、`facts.self-promise`
- `facts.similarity-threshold`、`facts.pure-max-cap`
- `facts.extracted-after-interval`、`facts.self-relation`、`memory.profile-name`
- `memory.remove-fact`、`memory.dual-summary-db`、`memory.summary-row-count`、`facts.llm-supplement`
- v2.3.1：`selectFacts` 相关性下限（零重叠的非画像事实不注入）、截断不再导致不同事实合并丢失

## 情绪

- `mood.decay-toward-baseline` / `mood.decay-skip-fresh`：过期才衰减、新鲜不动，深夜惩罚
- `mood.user-energy-drop`、`mood.self-affection-up`、`mood.history-db`
- v2.3.1：好感度渐近增长（不饱和到 1.0）、负面会回落；`我不累` 不再算累

## 人格

- `persona.self-warmth-on-praise`、`persona.user-detail`、`persona.daily-regression`
- `persona.bounded-negativity`、`persona.render-natural-language`、`persona.both-sides-db`
- v2.3.1：`dynamicsEnabled: false` 时渲染基线（不读演化后的 traits）

## 上下文

- `context.build-text`、`context.section-registered`、`context.section-text-content`
- `context.error-returns-empty`（异常 → `''`）、`context.disabled-no-section`（v2.3.1：禁用即不 provide）
- `degrade.context-still-injects`

## 命令

- `command.overview`、`command.memory-reads-db`、`command.mood`、`command.persona`
- `command.reset-needs-confirm`、`command.reset-confirm-db`、`command.unknown`、`command.definition-shape`

## 降级

- `services.provided`：四个 Service 全部注册
- `degrade.mood-disabled-memory-collects`：单层停用不影响其它层
- v2.3.1：`enabled: false` 是整层不工作（不建库、不订阅、不 provide）

## 实体层（v2.3.0，v2.3.1 收紧，`test/entity.test.mjs`）

```powershell
& $node test\entity.test.mjs
```

- 规则抽取（通用语境，v3.8.8 起不借用医疗示例）：身份前缀（客户/项目/宠物）、敬称后缀、敬称算代号（王先生）；
  `今天天气不错` 这类普通句子**不产生对象**
- v2.3.1：`这位大姐` / `一个阿姨` / `项目一起做` / `客户好多了` / `我们下一个客户再看` 都不建号；
  `kindLabelOf('person') === '人物'`；`upsert` 的 id 不再出现 `ent-undefined-`
- 存储：`upsert` 幂等（按归一化名字）、按名字/别名查找、`ingestTurns` 抽实体 + 关联轮次
  （v2.3.1 起不再把整句用户原话写成 `mention` 事实）
- `resolveMentions`：本轮提到谁（全表匹配，不受 500 条窗口影响）；渲染「当前对象」段
  （结构化要点带 `[要点]` 标签、空对象整块跳过、超预算按整行裁）
- `resolveForTurn`：没点名且没有指代词（他/她/这位…）时不继承上一个对象

## 角色层（v2.2.0，`test/character.test.mjs`）

```powershell
& $node test\character.test.mjs
```

- 定义去围栏/去标题/限长；无模型兜底只写看得见的事实（不编造性格）
- bootstrap / revise 的 messages 形状；渲染「没定义不注入、有定义带标题」
- 存储：`ensure` 幂等建 v0 → `save` 产生 v1 + 历史 → 攒不够证据不修订、够了才修订
- 改名不动版本与定义；空定义拒绝保存
- 模型不可用 → 写规则兜底定义并标 `fallback`（走 `runCharacterStep` 全链路）

## 域角色层（v2.2.0，`test/role.test.mjs`）

单独一支，纯函数、不需要 DSH 与数据库：

```powershell
& $node test\role.test.mjs
```

- `空配置 → 空角色，不注入`：默认不会凭空多出一段 system prompt
- `垃圾输入被收敛，不抛异常`：非字符串、重复项、超长、列表上限
- `注入文本包含该有的段`：角色 / 画像 / 规范 / 红线 / 红旗 / 不确定策略
- `预算再紧也不丢红线与规范`：`maxChars` 压到 200 时只丢画像项；v2.3.1 再加"rules 超预算时
  红线逐字仍在"与"仅标题+身份+红线仍超预算时保留红线并允许超出"
- `可以从实体上关掉共享记忆说明`（多患者场景默认要它）
- `缺 uncertainty 时给默认兜底策略`
- `dsh-context 接受 role 三项且不报未知配置`
- `默认关闭域角色`
- `/brain profile` 摘要条目数、注入段名字固定
- v2.3.1：信号否定词（`我不累`/`不开心`/`没成功`/`并不爽` 不反判）、`好吧` 不算提问
