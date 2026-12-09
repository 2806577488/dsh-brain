# 迁移清单：v2.3.1 → v2.3.2（给 Flutter / 手机端实现）

v2.3.2 **只做一件事**：给「事实」加上作用域（scope），让"讲的是谁/哪场对话"在**写入时**就落到数据里，
而不是靠检索层事后猜。设计全文见 [`DESIGN-fact-scope-v2.3.2.md`](DESIGN-fact-scope-v2.3.2.md)。

手机端（keepsake）要做的是：给事实表加两列 + 一个来源列，写入时按规则归因，注入时按当前上下文过滤。
标 ⚠️ 的是必改，✅ 是照抄基线，🚫 是别照抄 v2.3.1 的行为。

---

## 1. DB：给事实表加三列（⚠️ 必改）

基线（DSH 插件）的表是 `memory_facts`；手机端是 drift 的等价事实表。改法相同：

```sql
-- 旧：UNIQUE(side, norm)
-- 新：
scope_kind     TEXT NOT NULL DEFAULT 'global'   -- global | session | entity | character
scope_id       TEXT NOT NULL DEFAULT ''         -- 会话 id / 实体 id / characterId；global 为空
source_session TEXT                             -- 写入时的来源会话（只做溯源，不参与可见性）
-- 唯一键：UNIQUE(side, scope_kind, scope_id, norm)
CREATE INDEX idx_facts_scope ON <facts>(side, scope_kind, scope_id);
```

- 旧数据：全部 `scope_kind='global'`、`scope_id=''`、`source_session=NULL`。
  已知取舍：v2.3.1 存下来的事件类事实仍是全局的（没有来源可回溯），
  新写入的才会真正按会话隔离。
- 手机端如果用 drift：`schemaVersion + 1`，`onUpgrade` 里重建表（SQLite 改不了约束）：
  改名旧表 → 建新表 → `INSERT ... SELECT`（补默认值）→ 删旧表 → 建索引。
  基线仓库 `src/db.js` 的 `migrateFactScope()` 是可照抄的实现（含幂等与失败兜底）。

## 2. 写入归因（⚠️ 必改）

抽取一条事实时，除了 `side/kind/text/weight`，还要决定它属于谁：

| 事实类型 | scope_kind | scope_id |
|---|---|---|
| `profile` / `preference` / `style` / `promise` / `project` | `global` | `''` |
| `event` / `other` | `session` | 这条事实**来源轮次**的会话 id |
| self 侧 `relation` / `habit` / `memory` / `promise` | `global` | `''` |
| 手工/用户显式编辑 | 默认 `global`，可指定 | 可指定 |
| 手机端多角色（如果事实要按角色隔离） | `character` | `characterId` |
| （预留）挂在某个患者/客户上的事实 | `entity` | 实体 id |

规则一句话：**"关于这个人/这段关系"的长期画像跨会话；"这场对话里发生的事"只属于这场会话。**

细节：
- 没有会话 id 的写入 → 一律 `global`（宁可全局可见，也不静默丢事实）。
- LLM 补充抽取看不到具体来源：整批来自同一会话 → 归该会话；跨会话 → `global`。
- 手机端已有"按 characterId 隔离实体"的设计（见 `docs/brain-port-2026-11-27.md`），
  事实层建议同样支持 `character` 作用域（不填就统一 `global`，不破坏现有行为）。

## 3. 注入时过滤（⚠️ 必改，fail-closed）

拼 `【关于你】【关于我】` 前，先按当前上下文筛选：

```
可见 ⇔ scope_kind == 'global'
     ∨ (scope_kind == 'session'   && scope_id == 当前会话 id)
     ∨ (scope_kind == 'character' && scope_id == 当前 characterId)
     ∨ (scope_kind == 'entity'    && scope_id ∈ 本轮【当前对象】的实体 id 列表)
```

- **拿不到当前会话 → 不注入 session 事实**（不是"注入全部"，是"只注入 global"）。
- `entity` 作用域的可见性只看**本轮解析出的当前对象**（含表意识焦点），不是全库实体。
- 需要滚动升级/排障时给个开关（基线叫 `factScopeFilter`）：关掉 = 退回 v2.3.1 全池行为，
  默认开。手机端设置页可以只放一个高级开关，别默认关。

## 4. 兼容与接口（✅ 照抄）

- 基线方法签名只**追加可选参数**，手机端可以照这个形状：
  - `facts(side, { scopeKind, scopeId })` —— 不传 = 返回全部（旧行为）
  - `factsForPrompt(side, query, limit, { sessionId, characterId, entityIds, filterEnabled })`
  - `upsertFact({ side, text, kind, weight, scopeKind, scopeId, sourceSession })`
  - `applyFacts(turns, llmFacts)`（旧 `applyFacts(userTexts, selfTexts, llmFacts)` 仍兼容，按 global 写）
- 统计：`snapshot().counts.factsByScope = { global, session, entity, character }`；
  `/brain memory` 会打印"事实作用域：全局 X · 会话 Y · 对象 Z · 角色 W（过滤 开/关）"。
- `/brain reset` 语义不变（整张事实表清空）。

## 5. 验收清单

- [ ] 会话 A 说"我明天要面试" → 事实落在 `session:A`；在会话 B 问面试，**不出现**这条
- [ ] 会话 A 说"我喜欢吃辣" → 事实落在 `global`；会话 B 也能看到
- [ ] 拿不到会话 id 的调用 → 只返回 `global`，不返回 session 事实（fail-closed）
- [ ] 同一句"张三青霉素过敏"分别写入 `session:A` 和 `entity:张三` → **两条**，
      不会因为相似度被合并成一条
- [ ] 只有【当前对象】是张三时，`entity:张三` 的事实才进注入
- [ ] 手机端多角色：`character:c1` 的事实只在角色 c1 的会话出现
- [ ] 旧库升级：原事实一条不少，`scope_kind` 全为 `global`，`hits` 保留
- [ ] 老库升级后 schema 版本 +1，重启两次不重复迁移
- [ ] 关掉过滤开关 → 行为回到 v2.3.1（能拿到别的会话事实），再打开恢复
- [ ] `/brain memory` 能看到作用域分布

## 6. 已知未做（别在手机端提前实现）

- **自动把规则事实绑到实体**：需要"这句话属于哪个患者"的判定，容易造出错归属，本版不做；
  现在只有 `entity_facts` 承载「关于张三的要点」。
- **session 事实的 TTL/清理**：会话变多会增长，下一版做保留策略。
- **跨作用域"提升"**（同一事实在多个会话出现后升级为 global）：涉及置信度与冲突解决，留给记忆巩固层。
