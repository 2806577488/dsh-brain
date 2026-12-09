# 迁移清单：v2.3.5 → v2.3.6（给 Flutter / 手机端实现）

v2.3.6 是**心智回路 P0.6**：能力档案 K（**用户级**，不按角色卡）+ 三级护栏
（跟随/提示/说明）+ 护栏日志。核心铁律：**硬安全不随能力变、不可逆动作永远确认、
不提供"拒绝"档**。本版**不做** access/配额/抑制（P1）、即时体验 X（P2）、
以及任何叙事/文游相关内容（那些属于 App 的独立可选插件，不在 brain 的职责里）。

设计全文：[`DESIGN-mind-loop-v0.7.md`](DESIGN-mind-loop-v0.7.md)（§2.4 / §8 / §9）。

---

## 1. DB：schema 10 → 11（⚠️ 必改）

```sql
-- 1) 能力档案 K（用户级；不按角色卡，不按会话）
CREATE TABLE IF NOT EXISTS user_competence (
  domain      TEXT PRIMARY KEY,
  declared    TEXT,               -- novice | practitioner | expert | NULL(=auto)
  evidence    REAL NOT NULL DEFAULT 0,   -- 派生 E（0..0.75），可随时按衰减重算
  level       TEXT,
  updated_at  TEXT
);

-- 2) 护栏日志（每次评估一行，可回放"当时按什么档位 / 命中哪些硬检查 / 是直接给还是等确认"）
CREATE TABLE IF NOT EXISTS guardrail_log (
  id          TEXT PRIMARY KEY,
  session_id  TEXT,
  turn        INTEGER,
  domain      TEXT,
  tier        TEXT,               -- follow | prompt | explain
  level       TEXT,               -- novice | practitioner | expert
  hard_checks TEXT,               -- JSON 数组
  action      TEXT,               -- answer | confirm
  at          TEXT
);
CREATE INDEX IF NOT EXISTS idx_guardrail_log_at ON guardrail_log(at DESC);
CREATE INDEX IF NOT EXISTS idx_guardrail_log_session ON guardrail_log(session_id, at DESC);
```

- 手机端 drift：`schemaVersion` 10 → 11，`onUpgrade` 里 `createTable`（无列迁移，旧数据不动）。
- 证据的**原始计数**放 `meta` 的 `competence.counters.<domain>`（JSON：produce/confirm/reject/
  term/fallback/insist/lastUsedAt）；`user_competence.evidence` 只存派生的 E。
- `/brain reset` 语义：连 `user_competence` + `guardrail_log` + `meta competence.*` 一起清
  （能力与护栏日志也是"关于这个人的数据"）。

## 2. 能力档案 K（⚠️ 必改）

| 项 | 规则 |
|---|---|
| 归属 | **用户级**（设备/账号级），不按角色卡；切角色不改能力档案 |
| 域 | 取域角色配置的 `domain`（没配用 `title`，再退 `general`）；App 可用自己的专业域 id |
| 声明 | `declared ∈ novice/practitioner/expert` 或空（=auto）；**用户一键覆盖**，`auto` 回证据档 |
| 证据 | 0.30 产出（`1−e^(−n/20)`）/ 0.25 确认复用（`1−e^(−c/2)`）/ −0.40 纠正（单次满权重）/ 0.15 术语密度（**heuristic**）/ −0.30 回退（单次）/ +0.05 坚持上限 |
| 合并 | `E = clamp(Σ, 0, 0.75)`，`0.5^(未用天数/180)` 衰减；**证据最多到熟手，专家只能声明**；声明是硬覆盖（声明 novice 不会被证据抬档） |
| 证据来源 | 只接已有信号：事实确认/否定、召回 used、miss、规则抽取产出；**不要为新"证据"造事件** |
| 可解释 | 每个域可打印 `declared / E / 逐项分项 / decay / heuristic`（App 设置页"当前按 X 对待"） |

## 3. 三级护栏（⚠️ 必改）

| 档位 | tier | 行为（只改说明深度/确认，不改"给不给"） |
|---|---|---|
| expert | 跟随 | 直接给结论；末尾一行关键提示（剂量/配伍） |
| practitioner | 提示 | 给结论，标出不寻常处，等一句确认 |
| novice / 未声明 | 说明 | 给结论并附依据与禁忌，建议复核 |

**硬安全（与 tier / 能力档位无关，命中即提示）**：
1. 剂量：从域角色 `rules`/`redlines` 解析 `上限/最多/不超过/≤ + X g/克/mg`、`X 以内`、
   区间 `a–b`（上界为上限）、`至少/≥ + X`（下限）；用户输入里的具体用量超限 → 硬检查。
2. 配伍禁忌 / 法定红线：`redlines` 里带 `禁止/忌/不能/不可/严禁/禁用/同用/配伍` 的条目，
   回复涉及其中关键词 → 硬检查。
3. 过敏 / 禁忌：U 层 `safety=1`（或 `pinned=1`）字段（过敏、禁忌、医疗警告、紧急联系人）——
   回复涉及其中关键词 → 硬检查。

**不可逆动作**（工具调用、写操作）：永远 `requiresConfirm: true`，与 tier 无关。
**不提供"拒绝"档**：`refuseAllowed` 默认 false，只在调用方显式允许**且动作不可逆**时才为 true；
"因为安全所以不给"不要在能力/护栏层实现（那是调用方的业务决定）。

## 4. 注入与命令（⚠️ 必改）

- 注入新增两行（都**预留预算**，不参与配额/冷却；不提供"拒绝"）：
  - `能力档位：<domain> 按 <新手|熟手|专家> 对待（<跟随|提示|说明>）`；
  - 命中硬安全时：`硬安全（必须提示，不因能力档位跳过）：<具体命中条目>`。
- 命令：
  - `/brain competence`：能力档案（用户级）+ E/分项 + 最近护栏评估；
  - `/brain competence set <domain> <novice|practitioner|expert|auto>`：一键改档。
- `debugSection: true` 时 `recall-explain` 增加 `competence: {domain, level, tier, requiresConfirm, hardChecks}`。
- 护栏日志：每次评估落一行（App 可做"为什么这次要确认"的可解释页）。

## 5. 验收清单

- [ ] schema 11：两张新表 + 两条索引；旧库打开不报错
- [ ] `E` 公式：产出边际递减、确认几轮接近上限、纠正单次即满权重、术语密度标 heuristic、
      回退单次即扣、坚持最多 0.05、沉默不计分；`E ≤ 0.75`；180 天半衰期
- [ ] 证据不能把档位抬成 expert；声明 expert 后无证据也是 expert；`auto` 回证据档
- [ ] 同一请求在 expert / novice 下：**硬检查结果完全相同**（只有说明深度/tier 不同）
- [ ] 命中剂量超限 / 配伍禁忌 / 过敏禁忌 → 注入必有"必须提示"，且 requiresConfirm
- [ ] 不可逆动作在 expert 跟随档下也 requiresConfirm
- [ ] 任何档位都没有"拒绝"输出（refuseAllowed 默认 false）
- [ ] `/brain competence` 能看分项；`set` 能改档；`/brain reset confirm` 清能力与日志
- [ ] 切角色不影响能力档案（用户级）

## 6. 未做（别提前实现）

- `access`（shadow→active）、配额、曝光惩罚、抑制表、supersession —— P1；
- 即时体验 X（felt/投影表）—— P2；
- 能力证据的自动拟合（当前权重是 v0.6 的启发式，先记录分项、样本够了再拟合）；
- 领域术语表 / 术语密度的自动计算（App 可先按用户消息里的领域词粗略估计，标 heuristic）；
- 任何叙事/文游相关能力（不在 brain 的职责里）。
