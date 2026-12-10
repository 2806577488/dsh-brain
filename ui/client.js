/**
 * @shenyue/dsh-brain-ui 的浏览器端：设置 → 大脑。
 *
 * 数据全部来自 Host 侧 `dsh-brain-ui` 行注册的两个认证浏览器路由
 * （`/api/dsh-brain/state`、`/api/dsh-brain/action`）；这里不读别的插件 DOM、
 * 不写 document.body，只用宿主主题变量画自己的卡片。
 *
 * 注意：`id` 必须等于本包名（不是 @shenyue/dsh-brain）——模块系统按包名核对注册。
 */
window.__ModuleLoader__.load({
  id: '@shenyue/dsh-brain-ui',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const NS = 'dsh-brain'
    const STATE_URL = '/api/dsh-brain/state'
    const SETTINGS_URL = '/api/dsh-brain/settings'
    const ACTION_URL = '/api/dsh-brain/action'

    const DICTS = {
      en: {
        nav: 'Brain',
        title: 'Assistant brain',
        subtitle: 'Memory, mood and persona read from the local brain.db. Source text is never rewritten.',
        refresh: 'Refresh',
        consolidate: 'Consolidate now',
        reset: 'Reset memory',
        confirmReset: 'Reset everything',
        cancel: 'Cancel',
        resetHint:
          'Reset clears turns, facts, episodes, mood and persona. Each layer backs up brain.db first (brain.db.bak-<time>).',
        loading: 'Loading…',
        emptyFacts: 'No facts captured yet. They appear after a few turns.',
        emptyEpisodes: 'No episodes yet. Background consolidation creates them.',
        emptyTurns: 'No turns captured yet.',
        statTurns: 'Turns',
        statFacts: 'Facts',
        statEpisodes: 'Episodes',
        statArchived: 'Archived',
        aboutUser: 'About you',
        aboutSelf: 'About me',
        episodes: 'Recent episodes',
        turns: 'Recent turns',
        mood: 'Mood',
        persona: 'Persona',
        status: 'Runtime',
        valence: 'Valence',
        energy: 'Energy',
        affection: 'Affection',
        lastConsolidate: 'Last consolidation',
        unconsolidated: 'Pending turns',
        dataDir: 'Data folder',
        never: 'never',
        consolidateOk: 'Consolidation requested.',
        nothingPending: 'Nothing pending — everything is already consolidated.',
        resetOk: 'Memory reset.',
        resetNeedConfirm: 'Reset needs explicit confirmation.',
        failure: 'Action failed',
        unknownError: 'Unknown error',
        retry: 'Retry',
        youSaid: 'you said',
        inferred: 'inferred',
        old: 'consolidated',
        unsure: 'low confidence',
        archiveOn: 'archive on',
        archiveDry: 'archive dry-run',
        roleOn: 'role on',
        feltOn: 'felt on',
        settingsTitle: 'Settings',
        settingsHint: 'Saved through the profile config layer (same path as the Plugins page).',
        settingsUnavailable: 'The config editor is unavailable in this profile, so settings cannot be saved here.',
        saving: 'Saving…',
        saved: 'Saved',
        saveFailed: 'Save failed',
        restartHint: 'Some changes apply immediately; layer switches apply on the next activation.',
        archiveDryBanner: 'Dry run: the archiver only computes a plan and writes one archive-dry-run line to brain.log — it does not archive.',
        archiveLiveBanner: 'Live archiving is ON: it persists the originals to memory_turns and replaces that span of the session surface. DSH compaction may touch the same span — consider the archiveSessionIds whitelist first.',
        hintArchiveEnabled: 'With dry run also on, enabling this only produces a plan and a log line; nothing is archived.',
        hintArchiveDryRun: 'Dry run = compute only (no DB writes, no surface change). Turn it off to archive for real.',
        hintArchiveAtPercent: 'Archive attempts start once context use passes this share.',
        hintKeepRecentTurns: 'Recent turns never enter the archive span.',
        hintArchiveMaxTurnsPerBatch: 'How many turns one batch may archive. Larger frees more at once and lowers the sawtooth.',
      },
      'zh-CN': {
        nav: '大脑',
        title: '助手大脑',
        subtitle: '记忆、情绪、人格都读自本机 brain.db。原文永不改写，这里只读。',
        refresh: '刷新',
        consolidate: '立即整理',
        reset: '重置记忆',
        confirmReset: '确认重置',
        cancel: '取消',
        resetHint: '重置会清空轮次、事实、情节、情绪与人格；每层会先自动备份 brain.db（brain.db.bak-时间）。',
        loading: '读取中…',
        emptyFacts: '还没有抽取到事实，聊几轮后会自动出现。',
        emptyEpisodes: '还没有情节记忆，后台整理后会出现。',
        emptyTurns: '还没有采集到对话。',
        statTurns: '轮次',
        statFacts: '事实',
        statEpisodes: '情节',
        statArchived: '已归档',
        aboutUser: '关于你',
        aboutSelf: '关于我',
        episodes: '最近的情节',
        turns: '最近的对话',
        mood: '情绪',
        persona: '人格',
        status: '运行状态',
        valence: '愉悦度',
        energy: '精力',
        affection: '好感度',
        lastConsolidate: '上次整理',
        unconsolidated: '待整理轮次',
        dataDir: '数据目录',
        never: '还没有',
        consolidateOk: '已触发整理。',
        nothingPending: '没有待整理的轮次，已经是整理过的状态。',
        resetOk: '记忆已重置。',
        resetNeedConfirm: '重置需要显式确认。',
        failure: '操作失败',
        unknownError: '未知错误',
        retry: '重试',
        youSaid: '你说的',
        inferred: '推测',
        old: '已固化',
        unsure: '没把握',
        archiveOn: '归档开',
        archiveDry: '归档演练',
        roleOn: '角色开',
        feltOn: '感受开',
        settingsTitle: '设置',
        settingsHint: '改动写回 profile 的配置层（和「插件」页改配置是同一条路径）。',
        settingsUnavailable: '这个 profile 没有 configEditor，设置在这里存不了。',
        saving: '保存中…',
        saved: '已保存',
        saveFailed: '保存失败',
        restartHint: '开关类改动即时生效；整层开关在下次激活时生效。',
        archiveDryBanner: '演练中：归档器只算一遍并往 brain.log 写一行 archive-dry-run，不会真的归档。',
        archiveLiveBanner: '真归档已开启：会把原文落进 memory_turns 并替换会话 surface。DSH 自己的压缩可能改同一段，建议先用 archiveSessionIds 白名单小范围试。',
        hintArchiveEnabled: '同时开着「归档演练」时，这个开关只产出计划 + 一行日志，不会真归档。',
        hintArchiveDryRun: '演练 = 只算不写（不落库、不改 surface）。关掉它才会真归档。',
        hintArchiveAtPercent: '上下文占用超过这个比例才开始尝试归档。',
        hintKeepRecentTurns: '最近这些轮次永远不进入归档区间。',
        hintArchiveMaxTurnsPerBatch: '一批最多归档多少轮。调大 = 一次腾出更多空间、锯齿更低。',
      },
    }

    const STYLE = `
.dsh-brain-page{display:flex;flex-direction:column;gap:14px;padding:2px 0 28px;color:var(--dsw-alias-label-primary);font-size:13px;line-height:1.6}
.dsh-brain-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap}
.dsh-brain-title{margin:0;font-size:16px;font-weight:600}
.dsh-brain-sub{margin:4px 0 0;font-size:12px;color:var(--dsw-alias-label-secondary)}
.dsh-brain-actions{display:flex;gap:8px;flex-wrap:wrap}
.dsh-brain-btn{appearance:none;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);border-radius:8px;padding:6px 12px;font-size:12px;font-family:inherit;cursor:pointer;transition:background .12s ease}
.dsh-brain-btn:hover:enabled{background:var(--dsw-alias-bg-layer-2)}
.dsh-brain-btn:disabled{opacity:.55;cursor:default}
.dsh-brain-btn--danger{border-color:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-state-error-primary)}
.dsh-brain-btn--danger:hover:enabled{background:var(--dsw-alias-bg-layer-2)}
.dsh-brain-grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px}
.dsh-brain-card{background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);border-radius:10px;padding:12px;min-width:0}
.dsh-brain-stat-label{font-size:11px;color:var(--dsw-alias-label-secondary)}
.dsh-brain-stat-value{margin-top:4px;font-size:20px;font-weight:600;font-variant-numeric:tabular-nums}
.dsh-brain-cols{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}
.dsh-brain-card-title{margin:0 0 6px;font-size:12px;font-weight:600;display:flex;align-items:center;justify-content:space-between;gap:8px}
.dsh-brain-fact{padding:7px 0;border-top:1px solid var(--dsw-alias-border-l1)}
.dsh-brain-fact:first-child{border-top:0;padding-top:0}
.dsh-brain-fact-text{word-break:break-word}
.dsh-brain-tags{display:flex;gap:6px;flex-wrap:wrap;margin-top:3px}
.dsh-brain-tag{font-size:10px;padding:0 6px;border-radius:999px;border:1px solid var(--dsw-alias-border-l1);color:var(--dsw-alias-label-secondary);line-height:16px}
.dsh-brain-tag--warn{color:var(--dsw-alias-state-warn-primary);border-color:currentColor}
.dsh-brain-meter{margin-top:10px}
.dsh-brain-meter:first-of-type{margin-top:4px}
.dsh-brain-meter-top{display:flex;justify-content:space-between;gap:8px;font-size:11px;color:var(--dsw-alias-label-secondary)}
.dsh-brain-meter-track{height:6px;border-radius:999px;background:var(--dsw-alias-bg-layer-2);margin-top:4px;overflow:hidden}
.dsh-brain-meter-fill{height:100%;border-radius:999px;background:var(--dsw-alias-brand-primary)}
.dsh-brain-row{display:flex;gap:10px;padding:7px 0;border-top:1px solid var(--dsw-alias-border-l1)}
.dsh-brain-row:first-child{border-top:0;padding-top:0}
.dsh-brain-row-time{flex:none;width:74px;font-size:11px;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}
.dsh-brain-row-body{min-width:0;flex:1;word-break:break-word}
.dsh-brain-empty{padding:8px 0;font-size:12px;color:var(--dsw-alias-label-secondary)}
.dsh-brain-error{font-size:12px;color:var(--dsw-alias-state-error-primary)}
.dsh-brain-notice{border-radius:8px;padding:8px 10px;font-size:12px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary)}
.dsh-brain-notice--error{color:var(--dsw-alias-state-error-primary)}
.dsh-brain-confirm{display:flex;align-items:center;gap:8px;flex-wrap:wrap;border:1px solid var(--dsw-alias-state-error-primary);border-radius:10px;padding:10px 12px;font-size:12px}
.dsh-brain-confirm-text{flex:1 1 220px;min-width:0}
.dsh-brain-foot{display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap;font-size:11px;color:var(--dsw-alias-label-secondary)}
.dsh-brain-path{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;word-break:break-all}
.dsh-brain-group{margin-top:12px}
.dsh-brain-group-title{font-size:11px;font-weight:600;color:var(--dsw-alias-label-secondary);text-transform:none;margin-bottom:4px}
.dsh-brain-setting{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:7px 0;border-top:1px solid var(--dsw-alias-border-l1)}
.dsh-brain-setting:first-of-type{border-top:0}
.dsh-brain-setting-label{min-width:0}
.dsh-brain-setting-key{font-size:10px;color:var(--dsw-alias-label-secondary);font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
.dsh-brain-hint{font-size:11px;line-height:1.45;color:var(--dsw-alias-label-secondary);margin-top:3px;max-width:46ch}
.dsh-brain-banner{margin:6px 0 2px;padding:7px 9px;border-radius:6px;font-size:11px;line-height:1.5;color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l1)}
.dsh-brain-banner--warn{color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-state-warn-primary);background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 12%,transparent)}
.dsh-brain-switch{position:relative;flex:none;width:34px;height:20px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2);cursor:pointer;padding:0;transition:background .12s ease}
.dsh-brain-switch:disabled{opacity:.55;cursor:default}
.dsh-brain-switch--on{background:var(--dsw-alias-brand-primary);border-color:transparent}
.dsh-brain-switch-dot{position:absolute;top:2px;left:2px;width:14px;height:14px;border-radius:50%;background:#fff;box-shadow:0 1px 2px rgba(0,0,0,.25);transition:left .12s ease}
.dsh-brain-switch--on .dsh-brain-switch-dot{left:16px}
.dsh-brain-select,.dsh-brain-number{flex:none;box-sizing:border-box;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);border:1px solid var(--dsw-alias-border-l1);border-radius:6px;padding:4px 8px;font-size:12px;font-family:inherit}
.dsh-brain-number{width:96px;text-align:right;font-variant-numeric:tabular-nums}
.dsh-brain-select{min-width:96px}
.dsh-brain-select:disabled,.dsh-brain-number:disabled{opacity:.55}
@media (max-width:720px){.dsh-brain-grid{grid-template-columns:repeat(2,minmax(0,1fr))}.dsh-brain-cols{grid-template-columns:minmax(0,1fr)}}
`

    /** 取快照。 */
    async function fetchState() {
      const response = await fetch(STATE_URL, {
        headers: { accept: 'application/json' },
        cache: 'no-store',
        credentials: 'same-origin',
      })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const data = await response.json()
      if (data === null || typeof data !== 'object' || data.ok !== true) {
        throw new Error(String(data?.reason ?? 'bad payload'))
      }
      return data
    }

    /** 触发一个 Host 动作。 */
    async function postAction(action, extra) {
      const response = await fetch(ACTION_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        cache: 'no-store',
        credentials: 'same-origin',
        body: JSON.stringify({ action, ...(extra ?? {}) }),
      })
      const data = await response.json().catch(() => ({}))
      if (!response.ok || data?.ok !== true) {
        throw new Error(String(data?.reason ?? `HTTP ${response.status}`))
      }
      return data
    }

    /** 取可改的配置值。 */
    async function fetchSettings() {
      const response = await fetch(SETTINGS_URL, {
        headers: { accept: 'application/json' },
        cache: 'no-store',
        credentials: 'same-origin',
      })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const data = await response.json()
      if (data === null || typeof data !== 'object' || data.ok !== true) {
        throw new Error(String(data?.reason ?? 'bad payload'))
      }
      return data
    }

    /** 保存一项（或几项）配置。 */
    async function saveSettings(row, values) {
      return postAction('save', { row, values })
    }

    /**
     * 可改的配置项。`kind`: boolean | number | enum。
     * `zh`/`en` 是标签，`hint` 是可选说明；`group` 用来分组。
     */
    const FIELD_GROUPS = [
      {
        row: 'dsh-context',
        en: 'Context (working memory)',
        zh: '上下文（工作记忆）',
        fields: [
          { key: 'enabled', kind: 'boolean', en: 'Context layer', zh: '上下文层' },
          { key: 'maxChars', kind: 'number', min: 200, max: 8000, step: 100, en: 'Injection budget (chars)', zh: '注入总预算（字符）' },
          { key: 'workingMemoryMaxChars', kind: 'number', min: 200, max: 6000, step: 100, en: 'Working memory budget', zh: '工作记忆预算' },
          { key: 'recallLimit', kind: 'number', min: 0, max: 12, step: 1, en: 'Recall items per turn', zh: '每轮召回条数' },
          { key: 'factLimit', kind: 'number', min: 0, max: 20, step: 1, en: 'Profile facts per turn', zh: '每轮画像事实条数' },
          { key: 'accessScoring', kind: 'enum', options: ['legacy', 'shadow', 'auto', 'active'], en: 'Ranking mode', zh: '排序打分' },
          { key: 'feltEnabled', kind: 'boolean', en: 'Immediate feeling', zh: '即时感受' },
          { key: 'entityEnabled', kind: 'boolean', en: 'Entity profiles', zh: '对象档案' },
          { key: 'entityExtractMode', kind: 'enum', options: ['rule', 'llm', 'off'], en: 'Entity extraction', zh: '实体抽取' },
          { key: 'roleEnabled', kind: 'boolean', en: 'Domain role', zh: '域角色' },
          { key: 'characterEnabled', kind: 'boolean', en: 'Character narrative', zh: '角色自述' },
        ],
      },
      {
        row: 'dsh-context',
        en: 'Archive & consolidation',
        zh: '归档与整理',
        fields: [
          { key: 'archiveEnabled', kind: 'boolean', en: 'Archive old turns', zh: '归档旧轮次' },
          { key: 'archiveDryRun', kind: 'boolean', en: 'Archive dry run', zh: '归档演练（只写日志）' },
          { key: 'archiveAtPercent', kind: 'number', min: 0.1, max: 0.95, step: 0.05, en: 'Trigger at context use', zh: '触发占用比例' },
          { key: 'keepRecentTurns', kind: 'number', min: 1, max: 20, step: 1, en: 'Keep recent turns', zh: '保留最近轮次' },
          { key: 'archiveMaxTurnsPerBatch', kind: 'number', min: 1, max: 50, step: 1, en: 'Turns archived per batch', zh: '每批归档轮数' },
          { key: 'consolidateEnabled', kind: 'boolean', en: 'Background consolidation', zh: '后台整理' },
          { key: 'consolidateEveryTurns', kind: 'number', min: 1, max: 30, step: 1, en: 'Consolidate every N turns', zh: '每 N 轮整理' },
          { key: 'idleConsolidateMs', kind: 'number', min: 10000, max: 600000, step: 10000, en: 'Idle consolidate (ms)', zh: '空闲整理（毫秒）' },
        ],
      },
      {
        row: 'dsh-memory',
        en: 'Memory',
        zh: '记忆',
        fields: [
          { key: 'enabled', kind: 'boolean', en: 'Memory layer', zh: '记忆层' },
          { key: 'maxTurns', kind: 'number', min: 10, max: 500, step: 10, en: 'Turns kept per session', zh: '每会话保留轮数' },
          { key: 'summaryEnabled', kind: 'boolean', en: 'Rolling summary', zh: '滚动摘要' },
          { key: 'factExtractInterval', kind: 'number', min: 1, max: 50, step: 1, en: 'Fact extraction interval', zh: '事实抽取间隔' },
          { key: 'factExtractMode', kind: 'enum', options: ['rule', 'llm'], en: 'Fact extraction mode', zh: '事实抽取模式' },
          { key: 'factScopeFilter', kind: 'boolean', en: 'Scope-filter facts', zh: '事实按作用域过滤' },
          { key: 'recallLearningEnabled', kind: 'boolean', en: 'Recall self-learning', zh: '召回自学习' },
          { key: 'maxFactsPerSide', kind: 'number', min: 10, max: 500, step: 10, en: 'Max facts per side', zh: '每侧事实上限' },
        ],
      },
      {
        row: 'dsh-mood',
        en: 'Mood',
        zh: '情绪',
        fields: [{ key: 'enabled', kind: 'boolean', en: 'Mood layer', zh: '情绪层' }],
      },
      {
        row: 'dsh-persona',
        en: 'Persona',
        zh: '人格',
        fields: [
          { key: 'enabled', kind: 'boolean', en: 'Persona layer', zh: '人格层' },
          { key: 'dynamicsEnabled', kind: 'boolean', en: 'Evolve with conversation', zh: '随对话演化' },
        ],
      },
      {
        row: 'dsh-brain-ui',
        en: 'This page',
        zh: '本页',
        fields: [
          { key: 'factsLimit', kind: 'number', min: 0, max: 200, step: 10, en: 'Facts listed per side', zh: '每侧事实条数' },
          { key: 'episodesLimit', kind: 'number', min: 0, max: 50, step: 1, en: 'Episodes listed', zh: '情节条数' },
          { key: 'turnsLimit', kind: 'number', min: 0, max: 50, step: 1, en: 'Turns listed', zh: '对话条数' },
          { key: 'maxTextChars', kind: 'number', min: 40, max: 2000, step: 20, en: 'Text chars per row', zh: '每条文本字符数' },
          { key: 'allowReset', kind: 'boolean', en: 'Allow reset button', zh: '允许重置按钮' },
        ],
      },
    ]

    /** 布尔开关（自己画，不依赖宿主 primitives）。 */
    function Switch({ checked, disabled, onChange, label }) {
      return h('button', {
        type: 'button',
        role: 'switch',
        'aria-checked': checked === true,
        'aria-label': label,
        disabled: disabled === true,
        className: `dsh-brain-switch${checked === true ? ' dsh-brain-switch--on' : ''}`,
        onClick: () => { onChange(checked !== true) },
      }, h('span', { className: 'dsh-brain-switch-dot' }))
    }

    function SettingsRow({ field, value, t, locale, onSave, disabled, hint }) {
      const label = locale.active !== undefined && String(locale.active).startsWith('zh') ? field.zh : field.en
      const save = (next) => { onSave(field.key, next) }
      let control
      if (field.kind === 'boolean') {
        control = h(Switch, {
          checked: value === true,
          disabled,
          label,
          onChange: (next) => { save(next) },
        })
      } else if (field.kind === 'enum') {
        control = h('select', {
          className: 'dsh-brain-select',
          value: String(value ?? ''),
          disabled,
          onChange: (event) => { save(event.target.value) },
        }, field.options.map((option) => h('option', { key: option, value: option }, option)))
      } else {
        control = h('input', {
          className: 'dsh-brain-number',
          type: 'number',
          value: typeof value === 'number' ? value : '',
          min: field.min,
          max: field.max,
          step: field.step,
          disabled,
          onChange: (event) => {
            const parsed = Number(event.target.value)
            if (!Number.isFinite(parsed)) return
            save(parsed)
          },
        })
      }
      return h('div', { className: 'dsh-brain-setting' },
        h('div', { className: 'dsh-brain-setting-label' },
          h('div', null, label),
          h('div', { className: 'dsh-brain-setting-key' }, field.key),
          hint === undefined || hint === null || hint.length === 0
            ? null
            : h('div', { className: 'dsh-brain-hint' }, hint),
        ),
        control,
      )
    }

    function SettingsPanel({ settings, status, onSave, t, locale }) {
      if (settings === null) return h('div', { className: 'dsh-brain-empty' }, t('loading'))
      if (settings.available !== true) {
        return h('div', { className: 'dsh-brain-card' },
          h('div', { className: 'dsh-brain-card-title' }, t('settingsTitle')),
          h('div', { className: 'dsh-brain-empty' }, t('settingsUnavailable')),
        )
      }
      const disabled = status !== null && status.busy === true
      return h('div', { className: 'dsh-brain-card' },
        h('div', { className: 'dsh-brain-card-title' },
          t('settingsTitle'),
          h('span', { className: 'dsh-brain-stat-label' },
            status === null
              ? t('settingsHint')
              : status.busy === true
                ? t('saving')
                : status.error !== null && status.error !== undefined
                  ? `${t('saveFailed')}: ${status.error}`
                  : t('saved'),
          ),
        ),
        FIELD_GROUPS.map((group) => {
          const isZh = locale.active !== undefined && String(locale.active).startsWith('zh')
          const archiveRow = settings.rows?.['dsh-context'] ?? {}
          const archiveOn = archiveRow.archiveEnabled === true
          const archiveDry = archiveRow.archiveDryRun !== false
          const banner = group.zh !== '归档与整理'
            ? null
            : archiveOn !== true
              ? null
              : h('div', {
                  className: `dsh-brain-banner${archiveDry ? '' : ' dsh-brain-banner--warn'}`,
                }, t(archiveDry ? 'archiveDryBanner' : 'archiveLiveBanner'))
          return h('div', { className: 'dsh-brain-group', key: `${group.row}-${group.zh}` },
            h('div', { className: 'dsh-brain-group-title' }, isZh ? group.zh : group.en),
            banner,
            group.fields.map((field) => {
              const hintKey = `hint${field.key.charAt(0).toUpperCase()}${field.key.slice(1)}`
              const hintText = ['archiveEnabled', 'archiveDryRun', 'archiveAtPercent', 'keepRecentTurns', 'archiveMaxTurnsPerBatch'].includes(field.key)
                ? t(hintKey)
                : null
              return h(SettingsRow, {
                key: `${group.row}-${field.key}`,
                field,
                value: settings.rows?.[group.row]?.[field.key],
                t,
                locale,
                disabled,
                hint: hintText,
                onSave: (key, next) => { onSave(group.row, key, next) },
              })
            }),
          )
        }),
        h('div', { className: 'dsh-brain-foot' }, t('restartHint')),
      )
    }


    function formatTime(value) {
      if (typeof value !== 'string' || value.length === 0) return '—'
      const date = new Date(value)
      if (Number.isNaN(date.getTime())) return '—'
      const now = new Date()
      const sameDay =
        date.getFullYear() === now.getFullYear() &&
        date.getMonth() === now.getMonth() &&
        date.getDate() === now.getDate()
      const pad = (input) => String(input).padStart(2, '0')
      const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`
      if (sameDay) return time
      return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${time}`
    }

    const SOURCE_LABEL = { user_said: 'youSaid', inferred: 'inferred', consolidated: 'old', tool_result: 'old' }

    function StatCard({ label, value }) {
      return h('div', { className: 'dsh-brain-card' },
        h('div', { className: 'dsh-brain-stat-label' }, label),
        h('div', { className: 'dsh-brain-stat-value' }, String(value ?? 0)),
      )
    }

    function Meter({ label, value }) {
      const ratio = Math.max(0, Math.min(1, Number(value) || 0))
      return h('div', { className: 'dsh-brain-meter' },
        h('div', { className: 'dsh-brain-meter-top' },
          h('span', null, label),
          h('span', null, ratio.toFixed(2)),
        ),
        h('div', { className: 'dsh-brain-meter-track' },
          h('div', { className: 'dsh-brain-meter-fill', style: { width: `${Math.round(ratio * 100)}%` } }),
        ),
      )
    }

    function FactList({ facts, t }) {
      if (!Array.isArray(facts) || facts.length === 0) {
        return h('div', { className: 'dsh-brain-empty' }, t('emptyFacts'))
      }
      return h('div', null, facts.map((fact, index) => {
        const tags = []
        const sourceKey = SOURCE_LABEL[fact.sourceKind]
        if (sourceKey !== undefined) tags.push(h('span', { className: 'dsh-brain-tag', key: 'src' }, t(sourceKey)))
        if (fact.kind !== 'other') tags.push(h('span', { className: 'dsh-brain-tag', key: 'kind' }, String(fact.kind)))
        if (Number(fact.conf) < 0.4) {
          tags.push(h('span', { className: 'dsh-brain-tag dsh-brain-tag--warn', key: 'conf' }, t('unsure')))
        }
        return h('div', { className: 'dsh-brain-fact', key: `${index}-${fact.text.slice(0, 12)}` },
          h('div', { className: 'dsh-brain-fact-text' }, fact.text),
          tags.length > 0 ? h('div', { className: 'dsh-brain-tags' }, tags) : null,
        )
      }))
    }

    function BrainView() {
      const [snapshot, setSnapshot] = React.useState({ status: 'loading', data: null, error: null })
      const [settings, setSettings] = React.useState(null)
      const [saveStatus, setSaveStatus] = React.useState(null)
      const [busy, setBusy] = React.useState('')
      const [notice, setNotice] = React.useState(null)
      const [confirming, setConfirming] = React.useState(false)

      const locale = React.useContext(BrainLocaleContext)
      const t = locale.t
      // 语言切换时重渲染一次。
      const [, forceRender] = React.useState(0)
      React.useEffect(() => locale.subscribe(() => forceRender((value) => value + 1)), [locale])

      const load = React.useCallback(async () => {
        setSnapshot((previous) => ({ status: previous.data === null ? 'loading' : 'refreshing', data: previous.data, error: null }))
        try {
          const data = await fetchState()
          setSnapshot({ status: 'ready', data, error: null })
        } catch (error) {
          setSnapshot((previous) => ({
            status: previous.data === null ? 'error' : 'ready',
            data: previous.data,
            error: String(error?.message ?? error),
          }))
        }
      }, [])

      const loadSettings = React.useCallback(async () => {
        try {
          setSettings(await fetchSettings())
        } catch (error) {
          setSettings({ ok: false, available: false, rows: {}, error: String(error?.message ?? error) })
        }
      }, [])

      const saveField = React.useCallback(async (row, key, next) => {
        setSaveStatus({ busy: true, error: null })
        try {
          await saveSettings(row, { [key]: next })
          setSaveStatus({ busy: false, error: null })
          await loadSettings()
          await load()
        } catch (error) {
          setSaveStatus({ busy: false, error: String(error?.message ?? error) })
        }
      }, [load, loadSettings])

      React.useEffect(() => {
        let alive = true
        load().then(() => { if (!alive) return })
        loadSettings()
        return () => { alive = false }
      }, [load, loadSettings])

      async function runAction(action, extra) {
        setBusy(action)
        setNotice(null)
        try {
          const result = await postAction(action, extra)
          if (action === 'consolidate') {
            const count = Array.isArray(result.results) ? result.results.length : 0
            setNotice({ kind: 'info', text: count === 0 ? t('nothingPending') : `${t('consolidateOk')} (${count})` })
          } else if (action === 'reset') {
            setNotice({ kind: 'info', text: t('resetOk') })
            setConfirming(false)
          }
          await load()
        } catch (error) {
          setNotice({ kind: 'error', text: `${t('failure')}: ${String(error?.message ?? error)}` })
        } finally {
          setBusy('')
        }
      }

      const data = snapshot.data
      const counts = data?.counts ?? null
      const runtime = data?.runtime ?? null
      const mood = data?.mood ?? null
      const persona = data?.persona ?? null
      const facts = data?.facts ?? { user: [], self: [] }

      const header = h('div', { className: 'dsh-brain-head' },
        h('div', null,
          h('h3', { className: 'dsh-brain-title' }, t('title')),
          h('p', { className: 'dsh-brain-sub' }, t('subtitle')),
        ),
        h('div', { className: 'dsh-brain-actions' },
          h('button', {
            type: 'button', className: 'dsh-brain-btn', disabled: busy !== '',
            onClick: () => { load() },
          }, t('refresh')),
          h('button', {
            type: 'button', className: 'dsh-brain-btn', disabled: busy !== '',
            onClick: () => { runAction('consolidate') },
          }, t('consolidate')),
          h('button', {
            type: 'button', className: 'dsh-brain-btn dsh-brain-btn--danger', disabled: busy !== '',
            onClick: () => { setConfirming(true); setNotice(null) },
          }, t('reset')),
        ),
      )

      if (snapshot.status === 'loading') {
        return h('div', { className: 'dsh-brain-page' }, h('style', null, STYLE), header,
          h('div', { className: 'dsh-brain-empty' }, t('loading')))
      }

      if (snapshot.status === 'error' && data === null) {
        return h('div', { className: 'dsh-brain-page' }, h('style', null, STYLE), header,
          h('div', { className: 'dsh-brain-error' }, `${t('failure')}: ${snapshot.error}`),
          h('div', null, h('button', {
            type: 'button', className: 'dsh-brain-btn', onClick: () => { load() },
          }, t('retry'))),
        )
      }

      const confirmBar = confirming
        ? h('div', { className: 'dsh-brain-confirm' },
            h('div', { className: 'dsh-brain-confirm-text' }, t('resetHint')),
            h('button', {
              type: 'button', className: 'dsh-brain-btn dsh-brain-btn--danger', disabled: busy !== '',
              onClick: () => { runAction('reset', { confirm: 'RESET' }) },
            }, t('confirmReset')),
            h('button', {
              type: 'button', className: 'dsh-brain-btn', disabled: busy !== '',
              onClick: () => { setConfirming(false) },
            }, t('cancel')),
          )
        : null

      const noticeBar = notice === null
        ? null
        : h('div', { className: `dsh-brain-notice${notice.kind === 'error' ? ' dsh-brain-notice--error' : ''}` }, notice.text)

      const stats = h('div', { className: 'dsh-brain-grid' },
        h(StatCard, { label: t('statTurns'), value: counts?.turns ?? 0 }),
        h(StatCard, { label: t('statFacts'), value: (counts?.facts?.user ?? 0) + (counts?.facts?.self ?? 0) }),
        h(StatCard, { label: t('statEpisodes'), value: counts?.episodes ?? 0 }),
        h(StatCard, { label: t('statArchived'), value: counts?.archived ?? 0 }),
      )

      const factsCols = h('div', { className: 'dsh-brain-cols' },
        h('div', { className: 'dsh-brain-card' },
          h('div', { className: 'dsh-brain-card-title' }, t('aboutUser'),
            h('span', { className: 'dsh-brain-stat-label' }, String(facts.user?.length ?? 0))),
          h(FactList, { facts: facts.user, t }),
        ),
        h('div', { className: 'dsh-brain-card' },
          h('div', { className: 'dsh-brain-card-title' }, t('aboutSelf'),
            h('span', { className: 'dsh-brain-stat-label' }, String(facts.self?.length ?? 0))),
          h(FactList, { facts: facts.self, t }),
        ),
      )

      const moodCard = h('div', { className: 'dsh-brain-card' },
        h('div', { className: 'dsh-brain-card-title' }, t('mood'),
          mood?.self?.status !== undefined ? h('span', { className: 'dsh-brain-stat-label' }, String(mood.self.status)) : null),
        mood === null
          ? h('div', { className: 'dsh-brain-empty' }, '—')
          : h('div', null,
              h(Meter, { label: `${t('valence')} · user`, value: mood.user?.valence }),
              h(Meter, { label: `${t('energy')} · user`, value: mood.user?.energy }),
              h(Meter, { label: `${t('valence')} · self`, value: mood.self?.valence }),
              h(Meter, { label: `${t('energy')} · self`, value: mood.self?.energy }),
              h(Meter, { label: `${t('affection')} · self`, value: mood.self?.affection }),
            ),
      )

      const metrics = moodCard

      const personaTraits = persona?.traits ?? null
      const personaCard = h('div', { className: 'dsh-brain-card' },
        h('div', { className: 'dsh-brain-card-title' }, t('persona')),
        personaTraits === null || typeof personaTraits !== 'object'
          ? h('div', { className: 'dsh-brain-empty' }, '—')
          : h('div', null,
              ['user', 'self'].map((side) => {
                const traits = personaTraits[side]
                if (traits === null || typeof traits !== 'object') return null
                return h('div', { key: side },
                  h('div', { className: 'dsh-brain-stat-label', style: { marginTop: '6px' } }, side),
                  Object.keys(traits).slice(0, 8).map((key) => h(Meter, {
                    key: `${side}-${key}`,
                    label: String(key),
                    value: traits[key],
                  })),
                )
              }),
            ),
      )

      const episodeRows = Array.isArray(data?.episodes) && data.episodes.length > 0
        ? data.episodes.map((episode, index) => h('div', { className: 'dsh-brain-row', key: `ep-${index}` },
            h('div', { className: 'dsh-brain-row-time' }, formatTime(episode.at)),
            h('div', { className: 'dsh-brain-row-body' }, episode.summary),
          ))
        : h('div', { className: 'dsh-brain-empty' }, t('emptyEpisodes'))

      const turnRows = Array.isArray(data?.turns) && data.turns.length > 0
        ? data.turns.map((turn, index) => h('div', { className: 'dsh-brain-row', key: `turn-${index}` },
            h('div', { className: 'dsh-brain-row-time' }, formatTime(turn.at)),
            h('div', { className: 'dsh-brain-row-body' },
              h('div', null, `${t('aboutUser')} · ${turn.user}`),
              h('div', { className: 'dsh-brain-stat-label' }, `${t('aboutSelf')} · ${turn.assistant}`),
            ),
          ))
        : h('div', { className: 'dsh-brain-empty' }, t('emptyTurns'))

      const flags = []
      if (runtime?.archive?.enabled === true) flags.push(runtime.archive.dryRun ? t('archiveDry') : t('archiveOn'))
      if (runtime?.role?.enabled === true) flags.push(t('roleOn'))
      if (data?.config?.feltEnabled === true) flags.push(t('feltOn'))

      const foot = h('div', { className: 'dsh-brain-foot' },
        h('span', null, `${t('lastConsolidate')}: ${runtime?.lastConsolidateAt == null ? t('never') : formatTime(runtime.lastConsolidateAt)}`),
        h('span', null, `${t('unconsolidated')}: ${runtime?.unconsolidated ?? 0}`),
        h('span', null, `${t('dataDir')}: `, h('span', { className: 'dsh-brain-path' }, String(data?.dir ?? '—'))),
        flags.length > 0 ? h('span', null, flags.join(' · ')) : null,
      )

      return h('div', { className: 'dsh-brain-page' },
        h('style', null, STYLE),
        header,
        noticeBar,
        confirmBar,
        h(SettingsPanel, { settings, status: saveStatus, onSave: saveField, t, locale }),
        stats,
        factsCols,
        h('div', { className: 'dsh-brain-cols' }, metrics, personaCard),
        h('div', { className: 'dsh-brain-card' },
          h('div', { className: 'dsh-brain-card-title' }, t('episodes')),
          episodeRows,
        ),
        h('div', { className: 'dsh-brain-card' },
          h('div', { className: 'dsh-brain-card-title' }, t('turns')),
          turnRows,
        ),
        foot,
      )
    }

    function BrainNavIcon() {
      return h('svg', {
        viewBox: '0 0 24 24', width: 16, height: 16, 'aria-hidden': true, focusable: 'false',
        fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round',
        style: { display: 'block' },
      },
        h('path', { d: 'M9.5 4.2a3 3 0 0 0-3 3v.3a3.2 3.2 0 0 0-1.4 5.6 3.4 3.4 0 0 0 1.9 5.9 3 3 0 0 0 5 1.2V6.9a2.7 2.7 0 0 0-2.5-2.7Z' }),
        h('path', { d: 'M14.5 4.2a3 3 0 0 1 3 3v.3a3.2 3.2 0 0 1 1.4 5.6 3.4 3.4 0 0 1-1.9 5.9 3 3 0 0 1-5 1.2V6.9a2.7 2.7 0 0 1 2.5-2.7Z' }),
        h('path', { d: 'M9.5 9.2h-2M16.5 9.2h2M9.5 13.6H7M16.5 13.6H19' }),
      )
    }

    // 语言订阅：用 context 把 t 和 subscribe 传给页面。
    const BrainLocaleContext = React.createContext({ t: (key) => key, subscribe: () => () => {} })

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        const disposers = []
        const registerLocale = (locale, dict) => {
          try {
            disposers.push(ctx.locale.register(NS, locale, dict))
          } catch {
            /* 同一 locale 重复注册会抛，忽略即可 */
          }
        }
        registerLocale('en', DICTS.en)
        registerLocale('zh-CN', DICTS['zh-CN'])
        registerLocale('zh', DICTS['zh-CN'])
        const t = ctx.locale.bind(NS)

        const localeFacade = {
          t,
          get active() {
            try {
              return ctx.locale.getLocale().active
            } catch {
              return 'en'
            }
          },
          subscribe(listener) {
            try {
              return ctx.locale.subscribe(listener)
            } catch {
              return () => {}
            }
          },
        }

        const Page = () => h(BrainLocaleContext.Provider, { value: localeFacade }, h(BrainView))

        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'brain',
          order: 30,
          label: () => t('nav'),
        }, Page))

        ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
          name: 'settings.section.icon',
          id: 'brain',
          order: 30,
        }, BrainNavIcon))

        ctx.effect(() => () => {
          for (const dispose of disposers) {
            try {
              dispose()
            } catch {
              /* 卸载失败忽略 */
            }
          }
        })
      },
    }
  },
})
