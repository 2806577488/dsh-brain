# DESIGN：Phase 2.3 自动实体解析与指代消歧

**版本：** v2.8.0（无 schema 变更）
**前置：** 2.1（实体/别名/认知）、2.2（结构化 Episode）
**范围：** 候选排序、指代解析、低置信隔离、自动记录 Episode。
**不做：** Patient/Case/Encounter 分离（2.4）、跨角色共享。

---

## 1. 模块分工

| 模块 | 职责 |
|---|---|
| `src/resolver.js` | 纯函数：候选打分与状态判定（resolved/candidate/ambiguous/unresolved） |
| `src/entities.js` | 提供名字/别名/提及/焦点查询；`matchAliases()` 做子串匹配 |
| `src/episodes.js` | 提供最近 Episode 参与者；自动记录只调用 2.2 的幂等 `create()` |
| `src/memory.js` | 组合数据、解析角色、Boundary 判定、写 Episode |

`resolver.js` 不查库、不判断权限，输入已限定在当前角色内。

---

## 2. 候选来源与打分

| 来源 | 分值 | 说明 |
|---|---|---|
| 名字精确 | 0.95 | `resolveEntity` 的 `name-match` |
| 结构化别名（整句） | 别名 confidence | 高置信 ≥0.8；低置信进入候选 |
| 别名子串（描述性指代） | 别名 confidence | `matchAliases()`；低置信不抬高 |
| 提及 | 0.8 | `resolveMentions`；若同一实体已有低置信别名，按低值 |
| 会话焦点 | 0.7 | **仅在出现指代/回溯信号时参与** |
| 最近 Episode 参与者 | 0.6 | 与焦点实体相关的事件参与者 |

同一个实体取最高分，记录全部 reasons（`name/alias/alias-substring/mention/focus/episode-participant`）。

---

## 3. 状态判定

```text
top >= 0.8 且（无第二候选 或 领先 >= 0.15）→ resolved
top >= 0.5 且第二候选接近（差 < 0.15）       → ambiguous
其余有候选                                   → candidate
无候选                                       → unresolved
```

附加规则：

- **低置信别名**（confidence < 0.8）命中时，即使有焦点也不升级为 resolved，保持 candidate；
- **焦点只在指代信号存在时参与**：`他/她/它/这个/那个/这位/那位/该/其/上面/刚才/之前/上次/后来`；
  普通陈述句（“今天天气不错”）不会被最近焦点强行接管；
- 多候选保持 ambiguous，不自动选择；调用方可追问或暂存；
- 空文本 → unresolved。

---

## 4. 自动记录 Episode

`memory.resolveTurnAndRecord(turn, options)`：

| 解析结果 | Episode |
|---|---|
| resolved | `status='captured'`，参与者取 confidence ≥0.8 的候选（最多 3） |
| candidate / ambiguous | `status='candidate'`，**不写参与者** |
| unresolved / denied | 不建 Episode |

- 只调用 2.2 的 `createEpisode()`，不新增写入路径；
- `source_turn_id` 优先用 `turn.id`，否则用 `turn-<session>-<seq>`；同 id 幂等；
- 标题/摘要来自用户文本（截断），置信度取最高候选。

---

## 5. 角色边界

`resolveTurnEntities` / `resolveTurnAndRecord` 都先经 `entityCharacterOf(options)`：

- `boundary` 优先，其次 `sessionId` 绑定，再次显式 `characterId`；
- 单角色部署才允许回退 `self`；
- 多角色未绑定 → `denied`，不返回任何实体或 Episode；
- 所有候选查询都带 `character_id`；B 解析不到 A 的实体/焦点。

---

## 6. 测试映射（`test/phase2-3.test.mjs`，11 项）

| # | 覆盖 |
|---|---|
| 1 | 名字精确 → resolved |
| 2 | 高置信别名 → resolved |
| 3 | 低置信别名 → candidate |
| 4 | 同一别名多实体 → ambiguous |
| 5 | 焦点指代「他」接回同一实体 |
| 6 | 无焦点指代 → unresolved |
| 7 | kind 过滤 |
| 8 | resolved → captured Episode + 参与者；重复 turn 幂等 |
| 9 | candidate/ambiguous → candidate Episode，无错误参与者 |
| 10 | unresolved 不建 Episode |
| 11 | A/B 隔离与未绑定 denied |

---

## 7. 为 2.4 预留

- `episode.type='case'` 仍只是事件类型；2.4 将引入 Patient / Case / Encounter 关系，
  不把 Episode 当患者；
- 当前 `resolveTurnAndRecord` 可由后续 Context/采集层按配置调用，2.3 不默认接入
  自动采集，避免改变既有会话行为。
