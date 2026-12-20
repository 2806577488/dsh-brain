# 未完成项与风险报告（v3.8.8 收口后）

**版本：** v3.8.8
**测试基线：** 全量 38 个入口 `TOTAL=38 FAIL=0`（`docs/evidence/full-suite-v388.txt`）
**依据：** `docs/reports/phase3-phase4-audit-v4.md`、`phase2-audit-v3.md`、`phase4-audit-v3.md`、`v382-change-report.md`

---

## 1. 已关闭（v3.8.2–v3.8.6）

- 审批密钥三路注入（config / env / 文件）；无密钥时 fail-closed。
- `setCharacter` 角色存在性校验（characters 非空时拒绝未注册角色）。
- 观察 Entity/Episode 归属校验；`cognitiveIngest` 把 consolidator 的 summary episode
  幂等映射为结构化 Episode（S1 真正生效）。
- 人格证据门槛接入 `persona.collect`（首次放行，后续 ≥2 条证据且跨度 ≥1 天）。
- `shared_knowledge` 唯一约束；公共知识写入票据。
- 领域附加状态、extension 校验/迁移、Composer 扩展、shared continuity。
- 实体层默认 `domains.medical=false`；reset 去医疗硬编码；Episode 注册表实例级。
- 扩展迁移器无 registry 时 fail-closed（S8）；旧库去重注释修正（S7）。

## 2. 本轮关闭（v3.8.8）

| ID | 原未完成项 | 处置 |
|---|---|---|
| S5 | 公共知识票据只绑定 domain+title，不绑定正文 | 票据签名加入正文 SHA-256（`contentHash`）；`issuePublicKnowledgeTicket` 必须带 `content`，换正文不能再复用旧票据。 |
| S9 | 同一事项多次授权产生多条 shared_knowledge | 唯一键改为（接收者, 来源角色, 资源类型, 资源 id）；重复授权复用同一条快照。多张有效授权按最晚有效期绑定、撤销时回落其它有效授权；已撤销快照只允许撤销后新签发的 grant 重新交付；旧库升级合并重复行并迁移评估/观点引用（含 subject_id）。 |
| S10 | 未知域的附加状态按 fallback 域判定 | 未知领域只接受核心 5 态；`validateStatus` 对未知域的附加状态返回 `unknown-domain-status`，`updateStatus` 按 `rawDomainKey` 校验。 |
| P2-12 | 少量通用测试仍有医疗示例 | `entity.test` 改为客户/项目/人物语境；`isolation`、`fixes`、`phase3-1`、`e2e`、`role` 的残留示例/措辞清理；医疗示例保留在显式开域的医疗套件。 |

## 3. 仍存在的非阻塞项

| 项 | 说明 | 建议 |
|---|---|---|
| 部署：审批密钥 | 宿主未配置 `approvalKey` / `DSH_BRAIN_APPROVAL_KEY` / `DSH_BRAIN_APPROVAL_KEY_FILE` 时，跨角色授权与公共知识写入 fail-closed（一直 pending / 不可写）。 | 部署时必须配置三者之一；`/brain health` 可看 `approvalKey` 状态。 |
| 设计占位：access 的 goal/mood | access 打分的 goal、mood 分量目前恒为 0（G 未实现；X/felt 已实现但未接 access 打分），不影响现有召回但这两项权重不生效。 | 后续阶段接数据源时一起接入。 |
| 设计占位：公共知识检索 | 关键词搜索仍是 `LIKE '%kw%'` 线性扫描，FTS5 / 标题前缀降级未实现；单域 1000 条规模下实测亚毫秒。 | 单域到数万条量级时再改。 |

以上三项不在审计遗留清单内、不阻塞重启/使用。

## 4. 验证与证据

- 全量：`docs/evidence/full-suite-v388.txt`（38 个入口，`TOTAL=38 FAIL=0`）
- `test/followup-v382.test.mjs` 增补 S5（换正文拒绝）、S9（重复授权去重、撤销回落、旧库合并迁移）、
  S10（未知域附加状态拒绝）回归
- 独立复核：`docs/reports/phase3-verify-v3.json`（PASS=53 / FAIL=0）
- 审查报告：`docs/reports/` 下全部报告
- 最近 tag：`v3.8.8`

## 5. 结论

Phase 1–4 的主链路、角色隔离、授权审批、事项连续性、医疗解耦已通过当前回归与独立复核。
v3.8.6 报告中的 S5、S9、S10、P2-12 已全部关闭；剩余只有部署必须配置的审批密钥，
以及两项不影响放行的后续设计占位。
