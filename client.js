/* dsh-subagent-lite — browser half (T08).
 *
 * One hand-written, build-free module in the DSH client module-loader format.
 * It renders only inside its own slot roots and a single `.dsl-*` style scope;
 * it uses `require('react')` and host theme tokens only. All labels come from
 * the `subagentLite` locale dictionaries below; the host route returns stable
 * ids (`group`, `status`, `wait_kind`, ...), never display text.
 *
 * The transport is the host's owner-only exact Fetch route (see
 * `src/host/ui-routes.js`); no typert generator and no internal client package
 * is imported. Opening a native child session uses the host's own
 * `ctx.uiWorkspace.openSession(sessionId)` navigation service when available.
 */
window.__ModuleLoader__.load({
  id: 'dsh-subagent-lite',
  factory: function (require) {
    'use strict'
    var React = require('react')
    var h = React.createElement

    var NS = 'subagentLite'
    var PANEL_ID = 'subagent-lite'
    var STATE_ROUTE = '/api/subagent-lite/state'
    var ACTION_ROUTE = '/api/subagent-lite/action'
    var GROUP_ORDER = ['verify', 'running', 'waiting', 'review', 'handled']
    var POLL_MS = 15000
    var NARROW_QUERY = '(max-width: 767px)'

    // ---- pure view model (exported for tests; no React or DOM here) --------

    function statusKey(status) {
      return 'status.' + String(status)
    }

    function waitKey(kind) {
      return 'wait.' + String(kind || 'none')
    }

    /** Keys of extra text lines the row shows besides status and wait reason. */
    function rowDetailKeys(item) {
      var keys = []
      if (item.delivery && item.delivery.state === 'unknown') keys.push('delivery.unknown')
      if (item.delivery && item.delivery.notification === 'unknown') keys.push('delivery.unknown')
      if (item.recovery && (item.recovery.state === 'pending-confirmation' || item.recovery.state === 'needs-verification')) keys.push('wait.recovery')
      if (item.task_return_summary && (item.task_return_summary.conflict > 0 || item.task_return_summary.unknown > 0)) keys.push('row.returnConflict')
      if (Array.isArray(item.task_blocks) && item.task_blocks.length > 0) keys.push('row.taskBlocked')
      var closedCurrent = item.closed_version !== undefined && item.closed_version !== null
        && (item.result_version === undefined || item.closed_version === item.result_version)
      if (item.status === 'failed' && closedCurrent !== true) keys.push('row.failureOpen')
      if (item.external_only === true) keys.push('row.externalOnly')
      if (item.status === 'stopping') keys.push('row.stoppingKeepsSlot')
      return keys
    }

    /** Project/Lead filtering: case-insensitive, no auto-selection, stable order. */
    function filterProjects(projects, query) {
      var needle = typeof query === 'string' ? query.trim().toLowerCase() : ''
      var list = Array.isArray(projects) ? projects : []
      if (needle === '') return list
      var matched = []
      for (var index = 0; index < list.length; index++) {
        var project = list[index]
        var projectHit = String(project.title || '').toLowerCase().indexOf(needle) >= 0
          || String(project.path || '').toLowerCase().indexOf(needle) >= 0
        var leads = Array.isArray(project.leads) ? project.leads : []
        var keptLeads = []
        for (var leadIndex = 0; leadIndex < leads.length; leadIndex++) {
          var lead = leads[leadIndex]
          var leadHit = projectHit
            || String(lead.title || '').toLowerCase().indexOf(needle) >= 0
            || String(lead.tree_id || '').toLowerCase().indexOf(needle) >= 0
          if (leadHit) keptLeads.push(lead)
        }
        if (keptLeads.length > 0) matched.push(Object.assign({}, project, { leads: keptLeads }))
      }
      return matched
    }

    function findLead(projects, treeId) {
      var list = Array.isArray(projects) ? projects : []
      for (var index = 0; index < list.length; index++) {
        var leads = Array.isArray(list[index].leads) ? list[index].leads : []
        for (var leadIndex = 0; leadIndex < leads.length; leadIndex++) {
          if (leads[leadIndex].tree_id === treeId) return { project: list[index], lead: leads[leadIndex] }
        }
      }
      return null
    }

    function activeCount(lead) {
      var counts = lead && lead.counts ? lead.counts : null
      if (!counts) return 0
      return (counts.verify || 0) + (counts.running || 0) + (counts.waiting || 0) + (counts.review || 0)
    }

    /**
     * Selection reducer. Switching trees increments `generation` so any
     * in-flight response for the previous tree is ignored, and drops the
     * previous detail and any confirm dialog immediately.
     */
    function nextPanelState(state, action) {
      var current = state || { query: '', selectedTreeId: null, generation: 0, dialog: null, detail: null }
      switch (action && action.type) {
        case 'query':
          return Object.assign({}, current, { query: typeof action.value === 'string' ? action.value : '' })
        case 'clearQuery':
          return Object.assign({}, current, { query: '' })
        case 'select':
          if (current.selectedTreeId === action.treeId) return current
          return Object.assign({}, current, {
            selectedTreeId: action.treeId,
            generation: (current.generation || 0) + 1,
            dialog: null,
            detail: null,
          })
        case 'back':
          return Object.assign({}, current, {
            selectedTreeId: null,
            generation: (current.generation || 0) + 1,
            dialog: null,
            detail: null,
          })
        case 'dialog':
          return Object.assign({}, current, { dialog: action.dialog || null })
        case 'detail':
          return Object.assign({}, current, { detail: action.detail || null })
        default:
          return current
      }
    }

    /** A response is applied only when it belongs to the current selection generation. */
    function responseIsCurrent(state, generation) {
      return state !== null && state !== undefined && state.generation === generation
    }

    /** Where focus goes after returning from the narrow detail view. */
    function restoreFocusTarget(projects, query, treeId) {
      var visible = filterProjects(projects, query)
      for (var index = 0; index < visible.length; index++) {
        var leads = Array.isArray(visible[index].leads) ? visible[index].leads : []
        for (var leadIndex = 0; leadIndex < leads.length; leadIndex++) {
          if (leads[leadIndex].tree_id === treeId) return { kind: 'row', treeId: treeId }
        }
      }
      return { kind: 'heading' }
    }

    function draftFromSettings(settings) {
      var values = settings && settings.values ? settings.values : {}
      var raw = {}
      for (var key in values) {
        if (!Object.prototype.hasOwnProperty.call(values, key)) continue
        raw[key] = typeof values[key] === 'boolean' ? values[key] : String(values[key])
      }
      return {
        revision: settings && Number.isInteger(settings.revision) ? settings.revision : 0,
        values: raw,
        dirty: false,
        notice: null,
      }
    }

    function fieldByKey(settings, key) {
      var fields = settings && Array.isArray(settings.fields) ? settings.fields : []
      for (var index = 0; index < fields.length; index++) {
        if (fields[index].key === key) return fields[index]
      }
      return null
    }

    /** Validate one field value; returns a dictionary key or null. */
    function validateField(field, raw) {
      if (!field) return null
      if (field.kind === 'boolean') {
        return typeof raw === 'boolean' ? null : 'settings.error.boolean'
      }
      var text = raw === null || raw === undefined ? '' : String(raw).trim()
      if (text === '' || !/^-?\d+$/.test(text)) return 'settings.error.integer'
      var value = Number(text)
      if (!Number.isFinite(value) || Math.floor(value) !== value) return 'settings.error.integer'
      if (field.min !== undefined && value < field.min) return 'settings.error.min'
      if (field.max !== undefined && value > field.max) return 'settings.error.max'
      return null
    }

    /** Validate the whole draft; returns { ok, errors, values }. */
    function validateDraft(settings, draft) {
      var errors = {}
      var values = {}
      var fields = settings && Array.isArray(settings.fields) ? settings.fields : []
      var ok = true
      for (var index = 0; index < fields.length; index++) {
        var field = fields[index]
        var raw = draft && draft.values ? draft.values[field.key] : undefined
        var error = validateField(field, raw)
        if (error !== null) {
          errors[field.key] = error
          ok = false
          continue
        }
        values[field.key] = field.kind === 'boolean' ? raw === true : Number(String(raw).trim())
      }
      return { ok: ok, errors: errors, values: values }
    }

    /** Only changed fields are sent; a save never touches unchanged settings. */
    function buildPatch(settings, draft) {
      var baseline = settings && settings.values ? settings.values : {}
      var patch = {}
      var values = draft && draft.values ? draft.values : {}
      for (var key in values) {
        if (!Object.prototype.hasOwnProperty.call(values, key)) continue
        var field = fieldByKey(settings, key)
        var raw = values[key]
        var next = field && field.kind === 'boolean' ? raw === true
          : field ? (/^-?\d+$/.test(String(raw).trim()) ? Number(String(raw).trim()) : raw)
            : raw
        var previous = baseline[key]
        var same = typeof previous === 'boolean' ? previous === next : previous === next
        if (!same) patch[key] = next
      }
      return patch
    }

    /**
     * Fold a save response into the draft. Success adopts the Host revision;
     * a revision conflict re-reads the newer values instead of overwriting
     * them; a validation refusal keeps the user's draft.
     */
    function settingsAfterSave(draft, response) {
      var payload = response && response.payload ? response.payload : null
      if (response && response.ok === true && payload && payload.settings) {
        var next = draftFromSettings(payload.settings)
        next.notice = 'settings.saved'
        return next
      }
      var code = payload && payload.error ? payload.error.code : null
      if (code === 'SETTINGS_CONFLICT' && payload.settings) {
        var conflict = draftFromSettings(payload.settings)
        conflict.notice = 'settings.conflict'
        return conflict
      }
      return Object.assign({}, draft, { notice: code === 'INVALID_SETTINGS' ? 'settings.error.invalid' : 'settings.failed' })
    }

    function restoreRequestGuard() {
      return { generation: 0, begin: function () { this.generation += 1; return this.generation }, isCurrent: function (token) { return token === this.generation } }
    }

    function noticeText(notice, t) {
      if (!notice) return ''
      var key = 'notice.' + String(notice.code || '')
      var text = typeof t === 'function' ? t(key) : null
      if (typeof text === 'string' && text !== '' && text !== key) return text
      return typeof notice.message === 'string' ? notice.message : ''
    }

    /** Localized lines for the read-only trust diff (no interpolation in `t`). */
    function describeTrustChange(change, t) {
      var lines = []
      if (!change || !Array.isArray(change.changes)) return lines
      for (var index = 0; index < change.changes.length; index++) {
        var item = change.changes[index]
        var kind = item.kind
        if (kind === 'body') lines.push(t('settings.trust.diff.body'))
        else if (kind === 'model') lines.push(t('settings.trust.diff.model') + ': ' + (item.from || t('settings.trust.none')) + ' -> ' + (item.to || t('settings.trust.none')))
        else if (kind === 'thinking') lines.push(t('settings.trust.diff.thinking') + ': ' + (item.from || t('settings.trust.none')) + ' -> ' + (item.to || t('settings.trust.none')))
        else if (kind === 'max_steps') lines.push(t('settings.trust.diff.maxSteps') + ': ' + (item.from === null || item.from === undefined ? t('settings.trust.none') : String(item.from)) + ' -> ' + (item.to === null || item.to === undefined ? t('settings.trust.none') : String(item.to)))
        else if (kind === 'tools_added') lines.push(t('settings.trust.diff.toolsAdded') + ': ' + (item.names || []).join(', '))
        else if (kind === 'tools_removed') lines.push(t('settings.trust.diff.toolsRemoved') + ': ' + (item.names || []).join(', '))
        else if (kind === 'skills_added') lines.push(t('settings.trust.diff.skillsAdded') + ': ' + (item.names || []).join(', '))
        else if (kind === 'skills_removed') lines.push(t('settings.trust.diff.skillsRemoved') + ': ' + (item.names || []).join(', '))
        else if (kind === 'preload_added') lines.push(t('settings.trust.diff.preloadAdded') + ': ' + (item.names || []).join(', '))
        else if (kind === 'preload_removed') lines.push(t('settings.trust.diff.preloadRemoved') + ': ' + (item.names || []).join(', '))
        else if (kind === 'skill_source') {
          var parts = []
          for (var sourceIndex = 0; sourceIndex < (item.items || []).length; sourceIndex++) {
            var source = item.items[sourceIndex]
            parts.push(source.name + ': ' + (source.from || t('settings.trust.none')) + ' -> ' + (source.to || t('settings.trust.none')))
          }
          lines.push(t('settings.trust.diff.skillSource') + ': ' + parts.join('; '))
        } else if (kind === 'tools' || kind === 'skills') {
          lines.push(kind + ': ' + t('settings.trust.diff.changed'))
        }
      }
      return lines
    }

    function listText(value, t) {
      if (value === 'inherit') return t('settings.trust.inherit')
      if (Array.isArray(value)) return value.length === 0 ? t('settings.trust.none') : value.join(', ')
      return value === null || value === undefined ? t('settings.trust.none') : String(value)
    }

    var uiModel = {
      GROUP_ORDER: GROUP_ORDER,
      statusKey: statusKey,
      waitKey: waitKey,
      rowDetailKeys: rowDetailKeys,
      filterProjects: filterProjects,
      findLead: findLead,
      activeCount: activeCount,
      nextPanelState: nextPanelState,
      responseIsCurrent: responseIsCurrent,
      restoreFocusTarget: restoreFocusTarget,
      draftFromSettings: draftFromSettings,
      fieldByKey: fieldByKey,
      validateField: validateField,
      validateDraft: validateDraft,
      buildPatch: buildPatch,
      settingsAfterSave: settingsAfterSave,
      restoreRequestGuard: restoreRequestGuard,
      noticeText: noticeText,
      describeTrustChange: describeTrustChange,
      listText: listText,
    }

    // ---- dictionaries ------------------------------------------------------

    var zh = {
      'panel.title': '子智能体委派',
      'panel.refresh': '刷新',
      'panel.retry': '重试',
      'panel.loading': '正在读取…',
      'panel.errorTitle': '读取失败',
      'panel.errorBody': '无法读取委派状态。',
      'panel.emptyTitle': '还没有可查看的项目',
      'panel.emptyBody': '打开一个有主会话的项目后，再回到这里查看委派。',
      'panel.pickLead': '选择主会话，查看委派',
      'panel.noMatches': '没有匹配的主会话',
      'panel.search': '搜索项目或主会话',
      'panel.searchClear': '清除搜索',
      'panel.back': '全部主会话',
      'panel.sessionFallback': '主会话',
      'panel.projectsHeading': '项目',
      'panel.activeCount': '未完成',
      'panel.queueLength': '等待队列',
      'panel.noDelegations': '这棵树里还没有委派。',
      'panel.loadingDetail': '正在读取这棵树的委派…',
      'panel.noSession': '不可用',
      'panel.truncated': '列表过长，仅显示每组的最近一部分；计数是完整数量。',
      'group.verify': '需要核对',
      'group.running': '执行中',
      'group.waiting': '等待',
      'group.review': '待验收',
      'group.handled': '已处理',
      'group.external': '仅监测（外部执行）',
      'panel.externalNote': '这些子会话不是由 Lite 接管的；这里只展示，不提供取消或停止。',
      'status.pending-validation': '待校验',
      'status.accepted': '已受理',
      'status.waiting-dependency': '等依赖',
      'status.waiting-capacity': '等名额',
      'status.frozen': '冻结',
      'status.starting': '启动中',
      'status.running': '执行中',
      'status.waiting-lead': '等待 Lead',
      'status.stopping': '停止中',
      'status.pending-acceptance': '待验收',
      'status.failed': '执行失败',
      'status.needs-verification': '待核对',
      'status.closed': '已结案',
      'status.accepted-result': '已验收',
      'status.in-retention': '保留期内',
      'status.reclaimed': '已回收',
      'wait.none': '',
      'wait.dependency': '等依赖 · 依赖未完成',
      'wait.capacity': '等名额 · 就绪队列中',
      'wait.frozen': '冻结 · 条件变化，需 Lead 确认',
      'wait.lead': '等待 Lead · 已交还控制权',
      'wait.stop-pending': '停止中 · 仍占用名额，任务归属不变',
      'wait.recovery': '需要核对 · 恢复前由 Lead 确认',
      'wait.delivery-unknown': '投递未知 · 等待 Lead 核对，不会自动重发',
      'wait.validation': '待校验',
      'wait.accepted': '已受理 · 等待派发',
      'wait.acceptance': '待验收 · 等待 Lead 验收',
      'wait.failure': '执行失败 · 等待 Lead 结案',
      'wait.starting': '启动中',
      'wait.running': '执行中',
      'wait.closed': '已结案',
      'wait.cancelled': '已取消 · 未派发',
      'wait.accepted-result': '已验收 · 保留期内',
      'wait.retention': '保留期内',
      'wait.reclaimed': '已回收 · 原生历史仍保留',
      'actor.lead': 'Lead',
      'actor.lite': 'Lite 调度器',
      'actor.subagent': '子智能体',
      'actor.none': '无需处理',
      'actor.user': '用户',
      'actor.watchdog': 'Watchdog',
      'delivery.none': '无',
      'delivery.pending-delivery': '待投递',
      'delivery.received': '已接收',
      'delivery.failed': '明确失败',
      'delivery.unknown': '投递未知',
      'row.returnConflict': '归还冲突 · 需要核对',
      'row.taskBlocked': '任务归属不确定 · 需要核对',
      'row.failureOpen': '失败结案 · 由 Lead 确认',
      'row.externalOnly': '仅监测 · 外部执行',
      'row.stoppingKeepsSlot': '停止中仍占用名额，任务归属不变',
      'row.expand': '展开细节',
      'row.collapse': '收起细节',
      'action.cancel': '取消排队',
      'action.stop': '请求停止',
      'action.openSession': '打开子会话',
      'action.openUnavailable': '会话不可用',
      'action.stopTitle': '请求停止这个执行？',
      'action.stopBody': '只停止这一个执行；停止回执不等于已结束。结束前仍占用名额和任务归属。',
      'action.stopConfirm': '请求停止',
      'action.cancelFailed': '无法取消：该请求已开始或状态已变化。',
      'action.stopFailed': '停止请求未被接受。',
      'action.openFailed': '无法打开这个子会话。',
      'action.stopRequested': '已请求停止，等待结束证据。',
      'action.cancelled': '已取消排队请求。',
      'action.leadOnly': '派单、恢复确认、验收和失败结案由 Lead 负责。',
      'detail.title': '细节',
      'detail.nextActor': '下一步由谁处理',
      'detail.role': '角色',
      'detail.delegationId': '委派编号',
      'detail.member': '成员',
      'detail.execution': '当前执行',
      'detail.childSession': '子会话',
      'detail.task': '团队任务',
      'detail.taskRevision': '任务版本',
      'detail.resultVersion': '成果版本',
      'detail.delivery': '投递',
      'detail.notification': '通知',
      'detail.recovery': '恢复',
      'detail.recoveryCategory': '恢复类别',
      'detail.recoveryRequires': '恢复要求',
      'detail.frozen': '冻结原因',
      'detail.handoff': '待决问题',
      'detail.taskReturns': '任务归还',
      'detail.openTasks': '仍在进行、归该成员所有的任务',
      'detail.taskBlocks': '任务冲突',
      'detail.retention': '保留期',
      'detail.remainingSteps': '剩余 Lead 步数',
      'detail.watchdog': '监测',
      'detail.preset': '冷恢复保护',
      'preset.state.protected': '已登记 Lite 预设，插件卸载后冷恢复会被拒绝（失败即关闭）',
      'preset.state.unprotected': '未登记 Lite 预设',
      'preset.state.fork-gap': 'Fork 无法携带 Lite 预设',
      'preset.state.unknown': '旧记录，无保护信息',
      'preset.reason': '原因',
      'preset.forkWarning': 'Fork 子会话无法携带 Lite 预设：插件卸载或断开后，对它的冷恢复可能以超出其角色的权限运行。需要失败即关闭的冷恢复时请改用 Spawn。',
      'detail.forkWarning': 'Fork 保护缺口',
      'detail.watchdogAlert': '告警',
      'detail.watchdogEscalation': '停止升级提醒',
      'detail.error': '错误',
      'detail.diagnostic': '诊断',
      'detail.queuePosition': '就绪队列位置',
      'detail.readyAt': '就绪时间',
      'detail.waitingSince': '等待起点',
      'detail.lifetime': '保留属性',
      'detail.origin': '来源',
      'detail.originLite': 'Lite 派发',
      'detail.originAdopted': '接入的原生执行',
      'detail.updatedAt': '更新时间',
      'detail.createdAt': '创建时间',
      'detail.sessionUnavailable': '没有可打开的子会话',
      'detail.sessionAccess': '会话可访问',
      'detail.stopRequestedBy': '停止由谁请求',
      'lifecycle.temporary': '临时',
      'lifecycle.persistent': '长期',
      'recovery.category.unstarted': '未启动',
      'recovery.category.possibly-executed': '可能已执行',
      'recovery.category.terminal': '已有终局证据',
      'recovery.state.pending-confirmation': '待 Lead 确认',
      'recovery.state.needs-verification': '待逐项核对',
      'recovery.state.not-required': '无需确认',
      'recovery.state.confirmed': '已确认',
      'recovery.state.restored': '已恢复',
      'recovery.requires.lead-confirmation': 'Lead 确认',
      'recovery.requires.item-verification': '逐项核对',
      'recovery.requires.none': '无',
      'retention.state.pending': '保留期内',
      'retention.state.satisfied': '最短保留期已满',
      'retention.state.review-required': '等待 Lead 验收或结案',
      'retention.state.not-captured': '未记录基准',
      'retention.state.reclaimed': '已逻辑回收',
      'return.outcome.returned': '已归还',
      'return.outcome.completed': '已完成',
      'return.outcome.reassigned': '已改派',
      'return.outcome.conflict': '冲突',
      'return.outcome.unknown': '无法确认',
      'return.outcome.skipped': '已跳过',
      'return.unknown': '未知',
      'common.cancel': '取消',
      'common.close': '关闭',
      'common.confirm': '确认',
      'common.dismiss': '知道了',
      'common.yes': '是',
      'common.no': '否',
      'common.none': '无',
      'common.refresh': '刷新',
      'notice.title': '提示',
      'notice.CAPABILITY_SUBAGENTS_UNAVAILABLE': '缺少子智能体服务：已停止接管新委派，原生入口保持不变。',
      'notice.PRESET_PROTECTION_UNAVAILABLE': 'Spawn 子会话无法登记 Lite 预设：委派仍可运行，但插件卸载后对它的冷恢复可能以超出其角色的权限运行。',
      'notice.CAPABILITY_TOOL_BOUNDARY_UNAVAILABLE': '缺少运行时工具限制：已停止接管新委派，原生入口保持不变。',
      'notice.CAPABILITY_STORAGE_UNAVAILABLE': 'Lite 存储不可用：已停止接管新委派，原生入口保持不变。',
      'notice.TEAMS_UNAVAILABLE': '原生 Agent Teams 不可用：绑定任务的委派被关闭，普通委派仍可用。',
      'notice.UI_SLOTS_UNAVAILABLE': '宿主界面插槽缺失：只关闭面板这一项增强。',
      'notice.MONITORING_SIGNALS_INSUFFICIENT': '监测信号不足：自动停止必须保持关闭。',
      'notice.STORAGE_READ_FAILED': '读取失败，请重试。',
      'notice.DEGRADED': '无法接管新委派，原生入口保持不变。',
      'mode.managed': '受管模式',
      'mode.degraded': '降级模式',
      'settings.title': '子智能体委派 Lite',
      'settings.description': '管理默认行为、角色信任和 Lite 数据清理；原生子智能体设置仍在 DSH 中。',
      'settings.loading': '正在读取设置…',
      'settings.errorTitle': '读取设置失败',
      'settings.retry': '重试',
      'settings.save': '保存设置',
      'settings.saving': '正在保存…',
      'settings.saved': '设置已保存并生效。',
      'settings.failed': '保存失败，已保留你的输入。',
      'settings.conflict': '设置已被其他窗口更新，已重新读取较新的值；请确认后再修改。',
      'settings.error.invalid': '部分字段无效，未保存任何更改。',
      'settings.error.integer': '请输入整数',
      'settings.error.boolean': '请输入是或否',
      'settings.error.number': '请输入数字',
      'settings.error.min': '数值低于允许的最小值',
      'settings.error.max': '数值高于允许的最大值',
      'settings.readOnly': '当前无法保存设置。',
      'settings.project': '项目',
      'settings.project.none': '没有可查看的项目',
      'settings.section.retention': '保留与队列',
      'settings.section.queue': '等待上限与提醒',
      'settings.section.watchdog': '异常监测与自动停止',
      'settings.section.trust': '角色与信任',
      'settings.section.cleanup': 'Lite 数据清理',
      'settings.field.max_unstarted_per_tree': '每树未启动请求上限',
      'settings.field.capacity_wait_reminder_ms': '等名额提醒（毫秒）',
      'settings.field.dependency_wait_reminder_ms': '等依赖提醒（毫秒）',
      'settings.field.retention_min_lead_steps': '最短保留期（Lead 步数）',
      'settings.field.watchdog_check_ms': '监测间隔（毫秒）',
      'settings.field.watchdog_no_progress_ms': '无进展告警阈值（毫秒）',
      'settings.field.watchdog_same_tool_ms': '同一工具持续派发告警阈值（毫秒）',
      'settings.field.watchdog_auto_stop_enabled': '启用自动停止',
      'settings.field.watchdog_auto_stop_min_wait_ms': '告警后最短等待（毫秒）',
      'settings.field.watchdog_auto_stop_checks': '告警后复查次数',
      'settings.field.stop_escalation_ms': '停止确认升级提醒（毫秒）',
      'settings.help.max_unstarted_per_tree': '只限制 Lite 等待名额的未启动请求；它不是原生子智能体并发上限。',
      'settings.help.capacity_wait_reminder_ms': '等名额超过此时间提醒一次；不会丢弃请求。',
      'settings.help.dependency_wait_reminder_ms': '等依赖超过此时间提醒一次；不会丢弃请求。',
      'settings.help.retention_min_lead_steps': '从最新结果返回起按 Lead 步数计算；设为 0 仍须显式验收或结案，修改不追溯。',
      'settings.help.watchdog_check_ms': '每轮监测的间隔。',
      'settings.help.watchdog_no_progress_ms': '排除审批、用户等待和队友等待后，无可见进展达到此时间才告警。',
      'settings.help.watchdog_same_tool_ms': '同一工具持续派发达到此时间才告警；与无进展阈值取其一。',
      'settings.help.watchdog_auto_stop_enabled': '默认关闭；只对可核实、可控制的 Lite 执行生效。',
      'settings.help.watchdog_auto_stop_min_wait_ms': '告警后至少等待 10 分钟；设置只能提高，不能低于 10 分钟。',
      'settings.help.watchdog_auto_stop_checks': '告警后至少两次复查；仍无进展才请求停止。',
      'settings.help.stop_escalation_ms': '停止请求后未见结束证据时提醒一次；提醒不是停止成功。',
      'settings.queue.nativeNote': '原生子智能体的并发上限在 DSH 设置中；这里的“未启动请求上限”只约束 Lite 队列，不改变原生并发。',
      'settings.autoStop.note': '自动停止默认关闭。开启后仅对可核实、可控制的 Lite 执行生效：告警后至少 10 分钟并完成至少两次复查，仍无进展才请求停止。',
      'settings.trust.title': '角色与信任',
      'settings.trust.description': '只读查看角色来源、有效配置和正文；项目角色需要用户单独批准，常规保存不会附带信任。',
      'settings.trust.notAvailable': '这个项目没有可读的角色目录。',
      'settings.trust.empty': '这个项目还没有角色定义。',
      'settings.trust.source.project': '项目',
      'settings.trust.source.user': '用户',
      'settings.trust.source.builtin': '内置',
      'settings.trust.state.trusted': '已信任',
      'settings.trust.state.untrusted': '未信任',
      'settings.trust.state.stale': '定义已变化，待重新确认',
      'settings.trust.state.invalid': '无效',
      'settings.trust.state.not-required': '无需信任',
      'settings.trust.state.builtin': '内置角色',
      'settings.trust.state.unknown': '未知',
      'settings.trust.effective': '当前生效',
      'settings.trust.inactive': '未生效',
      'settings.trust.review': '查看变更',
      'settings.trust.confirm': '信任此角色',
      'settings.trust.revoke': '撤销信任',
      'settings.trust.revoked': '已撤销信任。',
      'settings.trust.approved': '已信任所见版本。',
      'settings.trust.approveFailed': '信任未更新；请重新查看角色定义。',
      'settings.trust.changed': '角色定义在查看后已变化，请重新查看后再确认。',
      'settings.trust.reviewAgain': '重新查看当前定义',
      'settings.trust.confirmTitle': '信任这个角色？',
      'settings.trust.confirmIntro': '只确认下方所见版定义。信任后，同名项目角色会整份替代用户角色，仍受 DSH 授权限制。',
      'settings.trust.revokeTitle': '撤销这个角色的信任？',
      'settings.trust.revokeIntro': '撤销后，这个项目角色不再生效；角色文件与原生记录保持不变。',
      'settings.trust.section.source': '来源',
      'settings.trust.section.config': '有效配置',
      'settings.trust.section.body': '正文',
      'settings.trust.section.diff': '与已批准版本的差异',
      'settings.trust.section.diagnostic': '诊断',
      'settings.trust.config.tools': '业务工具',
      'settings.trust.config.skills': '可调用技能',
      'settings.trust.config.preload': '预加载技能',
      'settings.trust.config.model': '模型',
      'settings.trust.config.thinking': '推理强度',
      'settings.trust.config.maxSteps': '最大步数',
      'settings.trust.inherit': '继承宿主允许范围',
      'settings.trust.none': '无',
      'settings.trust.bodyEmpty': '正文为空。',
      'settings.trust.bodyTruncated': '正文过长，仅显示前一部分。',
      'settings.trust.diff.body': '正文实质变化',
      'settings.trust.diff.model': '模型',
      'settings.trust.diff.thinking': '推理强度',
      'settings.trust.diff.maxSteps': '最大步数',
      'settings.trust.diff.toolsAdded': '新增工具',
      'settings.trust.diff.toolsRemoved': '移除工具',
      'settings.trust.diff.skillsAdded': '新增技能',
      'settings.trust.diff.skillsRemoved': '移除技能',
      'settings.trust.diff.preloadAdded': '新增预加载技能',
      'settings.trust.diff.preloadRemoved': '移除预加载技能',
      'settings.trust.diff.skillSource': '技能来源变化',
      'settings.trust.diff.changed': '范围变化',
      'settings.trust.fingerprint': '所见版本指纹',
      'settings.trust.approvedAt': '批准时间',
      'settings.trust.reviewReadOnly': '只读对照；正文不能在这里编辑。',
      'settings.trust.noDiff': '与已批准版本没有变化。',
      'settings.cleanup.title': 'Lite 数据清理',
      'settings.cleanup.description': '清理只处理所选项目的可见树和这个项目的 Lite 信任：不删除原生会话、看板或角色文件，也不修改 Lite 设置。',
      'settings.cleanup.scope': '清理范围',
      'settings.cleanup.scopeNote': '只清理这个项目的可见 Lead 树；其他项目和不可见的树不会被计数或清理。',
      'settings.cleanup.unavailable': '没有可清理的项目。',
      'settings.cleanup.projectLabel': '项目',
      'settings.cleanup.ended': '清理这个项目已结束的 Lite 记录',
      'settings.cleanup.endedBody': '只移除这个项目可见树中已验收、已结案或已逻辑回收的 Lite 记录；未处理工作与投递未知的记录会保留。',
      'settings.cleanup.trust': '重置这个项目的信任',
      'settings.cleanup.trustBody': '只移除这个项目的 Lite 信任记录；角色文件保持原样。',
      'settings.cleanup.all': '清理这个项目的全部 Lite 数据',
      'settings.cleanup.allBody': '只清理这个项目可见树中的 Lite 记录和这个项目的信任；角色文件、原生会话、看板与 Lite 设置保持不变。有未处理工作时会被阻止。',
      'settings.cleanup.blockedTitle': '现在不能清理这个项目的全部 Lite 数据',
      'settings.cleanup.blocked.unresolved-work': '还有未处理的工作',
      'settings.cleanup.blocked.delivery-unknown': '有投递未知的记录',
      'settings.cleanup.blocked.security-association': '有需要保留的安全关联',
      'settings.cleanup.blocked.storage-unavailable': 'Lite 存储暂时无法读取',
      'settings.cleanup.preserved': '保留：原生会话、看板、角色文件、Lite 设置',
      'settings.cleanup.confirmAllTitle': '清理这个项目的 Lite 数据？',
      'settings.cleanup.confirmAllBody': '只清理这个项目可见树中的 Lite 记录和这个项目的信任；角色文件、原生会话、看板和 Lite 设置保持不变。',
      'settings.cleanup.confirmEndedTitle': '清理这个项目已结束的 Lite 记录？',
      'settings.cleanup.confirmEndedBody': '只移除这个项目可见树中已结束的 Lite 记录；原生会话、历史与 Lite 设置保持不变。',
      'settings.cleanup.confirmTrustTitle': '重置这个项目的信任？',
      'settings.cleanup.confirmTrustBody': '只移除 Lite 信任记录，不修改角色文件。',
      'settings.cleanup.confirmButton': '清理 Lite 数据',
      'settings.cleanup.done': '清理完成。',
      'settings.cleanup.failed': '清理未完成。',
      'settings.cleanup.count': '可清理数量',
      'settings.cleanup.blockedCount': '阻止项',
      'settings.cleanup.refresh': '刷新清理状态',
      'error.forbidden': '当前会话无法执行这个动作。',
      'error.requestFailed': '请求失败，请稍后重试。',
      'error.badResponse': '读取到无法识别的响应。',
      'time.unknown': '未知',
    }

    var en = {
      'panel.title': 'Subagent delegations',
      'panel.refresh': 'Refresh',
      'panel.retry': 'Retry',
      'panel.loading': 'Loading…',
      'panel.errorTitle': 'Could not load',
      'panel.errorBody': 'The delegation state could not be read.',
      'panel.emptyTitle': 'No projects to show',
      'panel.emptyBody': 'Open a project with a Lead session, then come back to see its delegations.',
      'panel.pickLead': 'Select a Lead session to view delegations',
      'panel.noMatches': 'No matching Lead sessions',
      'panel.search': 'Search projects or Lead sessions',
      'panel.searchClear': 'Clear search',
      'panel.back': 'All Lead sessions',
      'panel.sessionFallback': 'Lead session',
      'panel.projectsHeading': 'Projects',
      'panel.activeCount': 'unfinished',
      'panel.queueLength': 'Waiting queue',
      'panel.noDelegations': 'No delegations in this tree yet.',
      'panel.loadingDetail': 'Loading delegations for this tree…',
      'panel.noSession': 'Unavailable',
      'panel.truncated': 'The list is long; only the first part of each group is shown. Counts are complete.',
      'group.verify': 'Needs checking',
      'group.running': 'Running',
      'group.waiting': 'Waiting',
      'group.review': 'Needs review',
      'group.handled': 'Handled',
      'group.external': 'Monitored only (external)',
      'panel.externalNote': 'These child sessions were not created through Lite; they are shown only, with no cancel or stop action.',
      'status.pending-validation': 'Validating',
      'status.accepted': 'Accepted',
      'status.waiting-dependency': 'Waiting for dependency',
      'status.waiting-capacity': 'Waiting for a slot',
      'status.frozen': 'Frozen',
      'status.starting': 'Starting',
      'status.running': 'Running',
      'status.waiting-lead': 'Waiting for Lead',
      'status.stopping': 'Stopping',
      'status.pending-acceptance': 'Awaiting acceptance',
      'status.failed': 'Failed',
      'status.needs-verification': 'Needs verification',
      'status.closed': 'Closed',
      'status.accepted-result': 'Accepted',
      'status.in-retention': 'In retention',
      'status.reclaimed': 'Reclaimed',
      'wait.none': '',
      'wait.dependency': 'Waiting for dependency · upstream task not complete',
      'wait.capacity': 'Waiting for a slot · in the ready queue',
      'wait.frozen': 'Frozen · condition changed, Lead confirmation required',
      'wait.lead': 'Waiting for Lead · control handed back',
      'wait.stop-pending': 'Stopping · still holds a slot and task ownership',
      'wait.recovery': 'Needs verification · Lead confirms before recovery',
      'wait.delivery-unknown': 'Delivery unknown · Lead verifies, never auto-resent',
      'wait.validation': 'Validating',
      'wait.accepted': 'Accepted · waiting to dispatch',
      'wait.acceptance': 'Awaiting acceptance · waiting for the Lead',
      'wait.failure': 'Failed · waiting for the Lead to close',
      'wait.starting': 'Starting',
      'wait.running': 'Running',
      'wait.closed': 'Closed',
      'wait.cancelled': 'Cancelled · never dispatched',
      'wait.accepted-result': 'Accepted · in retention',
      'wait.retention': 'In retention',
      'wait.reclaimed': 'Reclaimed · native history retained',
      'actor.lead': 'Lead',
      'actor.lite': 'Lite scheduler',
      'actor.subagent': 'Subagent',
      'actor.none': 'No action needed',
      'actor.user': 'User',
      'actor.watchdog': 'Watchdog',
      'delivery.none': 'None',
      'delivery.pending-delivery': 'Pending delivery',
      'delivery.received': 'Received',
      'delivery.failed': 'Explicitly failed',
      'delivery.unknown': 'Delivery unknown',
      'row.returnConflict': 'Task return conflict · needs checking',
      'row.taskBlocked': 'Task ownership uncertain · needs checking',
      'row.failureOpen': 'Failure closure · Lead confirms',
      'row.externalOnly': 'Monitored only · external execution',
      'row.stoppingKeepsSlot': 'Stopping still holds a slot and task ownership',
      'row.expand': 'Expand details',
      'row.collapse': 'Collapse details',
      'action.cancel': 'Cancel queued',
      'action.stop': 'Request stop',
      'action.openSession': 'Open child session',
      'action.openUnavailable': 'Session unavailable',
      'action.stopTitle': 'Request stop for this execution?',
      'action.stopBody': 'Only this one execution is stopped; a stop receipt is not end evidence. It keeps its slot and task ownership until the end.',
      'action.stopConfirm': 'Request stop',
      'action.cancelFailed': 'Not cancellable: the request already started or changed state.',
      'action.stopFailed': 'The stop request was not accepted.',
      'action.openFailed': 'Could not open this child session.',
      'action.stopRequested': 'Stop requested; waiting for end evidence.',
      'action.cancelled': 'Queued request cancelled.',
      'action.leadOnly': 'Dispatch, recovery confirmation, acceptance and failure closure belong to the Lead.',
      'detail.title': 'Details',
      'detail.nextActor': 'Who acts next',
      'detail.role': 'Role',
      'detail.delegationId': 'Delegation id',
      'detail.member': 'Member',
      'detail.execution': 'Current execution',
      'detail.childSession': 'Child session',
      'detail.task': 'Team task',
      'detail.taskRevision': 'Task revision',
      'detail.resultVersion': 'Result version',
      'detail.delivery': 'Delivery',
      'detail.notification': 'Notification',
      'detail.recovery': 'Recovery',
      'detail.recoveryCategory': 'Recovery category',
      'detail.recoveryRequires': 'Recovery requirement',
      'detail.frozen': 'Frozen because',
      'detail.handoff': 'Open question',
      'detail.taskReturns': 'Task returns',
      'detail.openTasks': 'Tasks still in progress and owned by the member',
      'detail.taskBlocks': 'Task conflicts',
      'detail.retention': 'Retention',
      'detail.remainingSteps': 'Remaining Lead steps',
      'detail.watchdog': 'Monitoring',
      'detail.preset': 'Cold-resume protection',
      'preset.state.protected': 'Lite preset registered · fails closed after unload',
      'preset.state.unprotected': 'No Lite preset registered',
      'preset.state.fork-gap': 'A Fork cannot carry a Lite preset',
      'preset.state.unknown': 'Older record · no protection data',
      'preset.reason': 'Reason',
      'preset.forkWarning': 'A Fork child cannot carry the Lite preset: after the plugin is unloaded or disconnected, a cold resume of it may run wider than its role. Use Spawn when fail-closed cold resume matters.',
      'detail.forkWarning': 'Fork protection gap',
      'detail.watchdogAlert': 'Alert',
      'detail.watchdogEscalation': 'Stop escalation',
      'detail.error': 'Error',
      'detail.diagnostic': 'Diagnostic',
      'detail.queuePosition': 'Ready-queue position',
      'detail.readyAt': 'Ready at',
      'detail.waitingSince': 'Waiting since',
      'detail.lifetime': 'Lifetime',
      'detail.origin': 'Origin',
      'detail.originLite': 'Dispatched by Lite',
      'detail.originAdopted': 'Adopted native execution',
      'detail.updatedAt': 'Updated at',
      'detail.createdAt': 'Created at',
      'detail.sessionUnavailable': 'No child session to open',
      'detail.sessionAccess': 'Session accessible',
      'detail.stopRequestedBy': 'Stop requested by',
      'lifecycle.temporary': 'Temporary',
      'lifecycle.persistent': 'Long-lived',
      'recovery.category.unstarted': 'Not started',
      'recovery.category.possibly-executed': 'Possibly executed',
      'recovery.category.terminal': 'Has terminal evidence',
      'recovery.state.pending-confirmation': 'Awaiting Lead confirmation',
      'recovery.state.needs-verification': 'Item-by-item verification',
      'recovery.state.not-required': 'No confirmation needed',
      'recovery.state.confirmed': 'Confirmed',
      'recovery.state.restored': 'Restored',
      'recovery.requires.lead-confirmation': 'Lead confirmation',
      'recovery.requires.item-verification': 'Item verification',
      'recovery.requires.none': 'None',
      'retention.state.pending': 'In retention',
      'retention.state.satisfied': 'Minimum retention met',
      'retention.state.review-required': 'Waiting for Lead acceptance or closure',
      'retention.state.not-captured': 'No baseline recorded',
      'retention.state.reclaimed': 'Logically reclaimed',
      'return.outcome.returned': 'Returned',
      'return.outcome.completed': 'Completed',
      'return.outcome.reassigned': 'Reassigned',
      'return.outcome.conflict': 'Conflict',
      'return.outcome.unknown': 'Unverified',
      'return.outcome.skipped': 'Skipped',
      'return.unknown': 'Unknown',
      'common.cancel': 'Cancel',
      'common.close': 'Close',
      'common.confirm': 'Confirm',
      'common.dismiss': 'Dismiss',
      'common.yes': 'Yes',
      'common.no': 'No',
      'common.none': 'None',
      'common.refresh': 'Refresh',
      'notice.title': 'Notice',
      'notice.CAPABILITY_SUBAGENTS_UNAVAILABLE': 'The host subagent service is unavailable: new managed delegations are off and the native entry is unchanged.',
      'notice.PRESET_PROTECTION_UNAVAILABLE': 'Spawn children cannot be preset-protected: they still run, but after the plugin is unloaded a cold resume may run wider than its role.',
      'notice.CAPABILITY_TOOL_BOUNDARY_UNAVAILABLE': 'Runtime tool restrictions are unavailable: new managed delegations are off and the native entry is unchanged.',
      'notice.CAPABILITY_STORAGE_UNAVAILABLE': 'Lite storage is unavailable: new managed delegations are off and the native entry is unchanged.',
      'notice.TEAMS_UNAVAILABLE': 'Native Agent Teams is unavailable: task-bound delegations are off; ordinary delegations still work.',
      'notice.UI_SLOTS_UNAVAILABLE': 'Host UI slots are missing: only the panel enhancement is off.',
      'notice.MONITORING_SIGNALS_INSUFFICIENT': 'Monitoring signals are insufficient: auto-stop must stay off.',
      'notice.STORAGE_READ_FAILED': 'The read failed; retry.',
      'notice.DEGRADED': 'New managed delegations are off; the native entry is unchanged.',
      'mode.managed': 'Managed mode',
      'mode.degraded': 'Degraded mode',
      'settings.title': 'Subagent Lite',
      'settings.description': 'Manage defaults, role trust and Lite data cleanup; native subagent settings stay in DSH.',
      'settings.loading': 'Loading settings…',
      'settings.errorTitle': 'Could not load settings',
      'settings.retry': 'Retry',
      'settings.save': 'Save settings',
      'settings.saving': 'Saving…',
      'settings.saved': 'Settings saved and applied.',
      'settings.failed': 'Save failed; your input was kept.',
      'settings.conflict': 'Settings were changed elsewhere; newer values were re-read. Review before editing again.',
      'settings.error.invalid': 'Some fields are invalid; nothing was saved.',
      'settings.error.integer': 'Enter an integer',
      'settings.error.boolean': 'Enter yes or no',
      'settings.error.number': 'Enter a number',
      'settings.error.min': 'Below the allowed minimum',
      'settings.error.max': 'Above the allowed maximum',
      'settings.readOnly': 'Settings cannot be saved right now.',
      'settings.project': 'Project',
      'settings.project.none': 'No project to show',
      'settings.section.retention': 'Retention and queue',
      'settings.section.queue': 'Waiting limits and reminders',
      'settings.section.watchdog': 'Monitoring and auto-stop',
      'settings.section.trust': 'Roles and trust',
      'settings.section.cleanup': 'Lite data cleanup',
      'settings.field.max_unstarted_per_tree': 'Unstarted requests per tree',
      'settings.field.capacity_wait_reminder_ms': 'Waiting-for-slot reminder (ms)',
      'settings.field.dependency_wait_reminder_ms': 'Waiting-for-dependency reminder (ms)',
      'settings.field.retention_min_lead_steps': 'Minimum retention (Lead steps)',
      'settings.field.watchdog_check_ms': 'Check interval (ms)',
      'settings.field.watchdog_no_progress_ms': 'No-progress alert after (ms)',
      'settings.field.watchdog_same_tool_ms': 'Same-tool dispatch alert after (ms)',
      'settings.field.watchdog_auto_stop_enabled': 'Enable auto-stop',
      'settings.field.watchdog_auto_stop_min_wait_ms': 'Minimum wait after alert (ms)',
      'settings.field.watchdog_auto_stop_checks': 'Rechecks after alert',
      'settings.field.stop_escalation_ms': 'Stop escalation reminder (ms)',
      'settings.help.max_unstarted_per_tree': 'Limits only how many unstarted requests wait for a Lite slot; it is not the native subagent concurrency limit.',
      'settings.help.capacity_wait_reminder_ms': 'Reminds once after this long waiting for a slot; the request is never dropped.',
      'settings.help.dependency_wait_reminder_ms': 'Reminds once after this long waiting for a dependency; the request is never dropped.',
      'settings.help.retention_min_lead_steps': 'Measured in Lead steps after the latest result; 0 still requires explicit acceptance or closure, and changes are not retroactive.',
      'settings.help.watchdog_check_ms': 'Interval between monitoring checks.',
      'settings.help.watchdog_no_progress_ms': 'Alerts only after this long without visible progress, excluding approvals, user waits and teammate waits.',
      'settings.help.watchdog_same_tool_ms': 'Alerts only after the same tool keeps dispatching this long; the two thresholds are alternatives.',
      'settings.help.watchdog_auto_stop_enabled': 'Off by default; applies only to verifiable, controllable Lite executions.',
      'settings.help.watchdog_auto_stop_min_wait_ms': 'At least 10 minutes after the alert; settings can only raise it.',
      'settings.help.watchdog_auto_stop_checks': 'At least two rechecks after the alert before requesting a stop.',
      'settings.help.stop_escalation_ms': 'One reminder when no end evidence arrives after a stop request; it is not stop success.',
      'settings.queue.nativeNote': 'Native subagent concurrency is a DSH setting; the unstarted-request limit here only bounds the Lite queue and never changes native concurrency.',
      'settings.autoStop.note': 'Auto-stop is off by default. When enabled it applies only to verifiable, controllable Lite executions: at least 10 minutes and two rechecks after the alert, still no progress, then a stop request.',
      'settings.trust.title': 'Roles and trust',
      'settings.trust.description': 'Read-only source, effective config and body; project roles need a separate user approval, and a normal save never carries trust.',
      'settings.trust.notAvailable': 'This project has no readable role catalog.',
      'settings.trust.empty': 'No role definitions in this project yet.',
      'settings.trust.source.project': 'Project',
      'settings.trust.source.user': 'User',
      'settings.trust.source.builtin': 'Built-in',
      'settings.trust.state.trusted': 'Trusted',
      'settings.trust.state.untrusted': 'Not trusted',
      'settings.trust.state.stale': 'Definition changed, needs re-confirmation',
      'settings.trust.state.invalid': 'Invalid',
      'settings.trust.state.not-required': 'No trust needed',
      'settings.trust.state.builtin': 'Built-in role',
      'settings.trust.state.unknown': 'Unknown',
      'settings.trust.effective': 'Effective now',
      'settings.trust.inactive': 'Not effective',
      'settings.trust.review': 'Review changes',
      'settings.trust.confirm': 'Trust this role',
      'settings.trust.revoke': 'Revoke trust',
      'settings.trust.revoked': 'Trust revoked.',
      'settings.trust.approved': 'The reviewed version is trusted.',
      'settings.trust.approveFailed': 'Trust was not updated; review the role definition again.',
      'settings.trust.changed': 'The role definition changed after you opened it; review the current definition before confirming.',
      'settings.trust.reviewAgain': 'Review the current definition',
      'settings.trust.confirmTitle': 'Trust this role?',
      'settings.trust.confirmIntro': 'Only the exact definition below is confirmed. A trusted project role fully replaces the same-name user role and still stays within DSH authorization.',
      'settings.trust.revokeTitle': 'Revoke trust for this role?',
      'settings.trust.revokeIntro': 'After revoking, this project role is no longer effective; role files and native records stay unchanged.',
      'settings.trust.section.source': 'Source',
      'settings.trust.section.config': 'Effective config',
      'settings.trust.section.body': 'Body',
      'settings.trust.section.diff': 'Changes from the approved version',
      'settings.trust.section.diagnostic': 'Diagnostic',
      'settings.trust.config.tools': 'Business tools',
      'settings.trust.config.skills': 'Invocable skills',
      'settings.trust.config.preload': 'Preloaded skills',
      'settings.trust.config.model': 'Model',
      'settings.trust.config.thinking': 'Reasoning effort',
      'settings.trust.config.maxSteps': 'Maximum steps',
      'settings.trust.inherit': 'Inherits what the host allows',
      'settings.trust.none': 'None',
      'settings.trust.bodyEmpty': 'The body is empty.',
      'settings.trust.bodyTruncated': 'The body is long; only its beginning is shown.',
      'settings.trust.diff.body': 'Body changed materially',
      'settings.trust.diff.model': 'Model',
      'settings.trust.diff.thinking': 'Reasoning effort',
      'settings.trust.diff.maxSteps': 'Maximum steps',
      'settings.trust.diff.toolsAdded': 'Tools added',
      'settings.trust.diff.toolsRemoved': 'Tools removed',
      'settings.trust.diff.skillsAdded': 'Skills added',
      'settings.trust.diff.skillsRemoved': 'Skills removed',
      'settings.trust.diff.preloadAdded': 'Preloads added',
      'settings.trust.diff.preloadRemoved': 'Preloads removed',
      'settings.trust.diff.skillSource': 'Skill source changed',
      'settings.trust.diff.changed': 'Scope changed',
      'settings.trust.fingerprint': 'Reviewed fingerprint',
      'settings.trust.approvedAt': 'Approved at',
      'settings.trust.reviewReadOnly': 'Read-only comparison; the Markdown body cannot be edited here.',
      'settings.trust.noDiff': 'No changes from the approved version.',
      'settings.cleanup.title': 'Lite data cleanup',
      'settings.cleanup.description': 'Cleanup touches only the selected project\u2019s visible trees and this project\u2019s Lite trust: no native sessions, boards or role files are deleted, and Lite settings are not changed.',
      'settings.cleanup.scope': 'Cleanup scope',
      'settings.cleanup.scopeNote': 'Only the visible Lead trees of this project are planned or cleaned; other projects and inaccessible trees are neither counted nor removed.',
      'settings.cleanup.unavailable': 'No project to clean.',
      'settings.cleanup.projectLabel': 'Project',
      'settings.cleanup.ended': 'Clean ended Lite records in this project',
      'settings.cleanup.endedBody': 'Removes only accepted, closed or reclaimed Lite records in this project\u2019s visible trees; unresolved and unknown-delivery records are kept.',
      'settings.cleanup.trust': 'Reset trust for this project',
      'settings.cleanup.trustBody': 'Removes only this project\u2019s Lite trust rows; role files stay unchanged.',
      'settings.cleanup.all': 'Clear all Lite data for this project',
      'settings.cleanup.allBody': 'Clears only Lite records in this project\u2019s visible trees and this project\u2019s trust; role files, native sessions, boards and Lite settings stay. Blocked while unresolved work exists.',
      'settings.cleanup.blockedTitle': 'Full cleanup for this project is blocked now',
      'settings.cleanup.blocked.unresolved-work': 'There is unresolved work',
      'settings.cleanup.blocked.delivery-unknown': 'Some delivery state is unknown',
      'settings.cleanup.blocked.security-association': 'A security association must be kept',
      'settings.cleanup.blocked.storage-unavailable': 'Lite storage cannot be read right now',
      'settings.cleanup.preserved': 'Preserved: native sessions, boards, role files, Lite settings',
      'settings.cleanup.confirmAllTitle': 'Clear Lite data for this project?',
      'settings.cleanup.confirmAllBody': 'Only Lite records in this project\u2019s visible trees and this project\u2019s trust are cleared; role files, native sessions, boards and Lite settings are preserved.',
      'settings.cleanup.confirmEndedTitle': 'Clean ended Lite records in this project?',
      'settings.cleanup.confirmEndedBody': 'Only ended Lite records in this project\u2019s visible trees are removed; native sessions, history and Lite settings stay.',
      'settings.cleanup.confirmTrustTitle': 'Reset trust for this project?',
      'settings.cleanup.confirmTrustBody': 'Only Lite trust rows are removed; role files are not modified.',
      'settings.cleanup.confirmButton': 'Clear Lite data',
      'settings.cleanup.done': 'Cleanup finished.',
      'settings.cleanup.failed': 'Cleanup did not finish.',
      'settings.cleanup.count': 'Removable',
      'settings.cleanup.blockedCount': 'Blocked by',
      'settings.cleanup.refresh': 'Refresh cleanup state',
      'error.forbidden': 'This session cannot perform that action.',
      'error.requestFailed': 'The request failed; try again.',
      'error.badResponse': 'The response could not be read.',
      'time.unknown': 'Unknown',
    }

    // ---- styles (one scoped root, host theme tokens only) ------------------

    var STYLE_TEXT = [
      '.dsl-root{display:flex;flex-direction:column;box-sizing:border-box;height:100%;min-height:0;min-width:0;color:var(--dsw-alias-label-primary,#111);background:var(--dsw-alias-bg-base,transparent);font-family:inherit;font-size:var(--dsh-content-font-size,14px);line-height:1.55;}',
      '.dsl-root *{box-sizing:border-box;}',
      '.dsl-header{display:flex;align-items:center;gap:12px;flex:none;min-height:52px;padding:8px 16px;border-bottom:1px solid var(--dsw-alias-border-l1,currentColor);}',
      '.dsl-title{margin:0;font-size:16px;line-height:24px;font-weight:600;overflow-wrap:anywhere;min-width:0;flex:1 1 auto;}',
      '.dsl-body{display:flex;flex:1 1 auto;min-height:0;min-width:0;}',
      '.dsl-list-pane{display:flex;flex-direction:column;flex:0 0 260px;max-width:260px;min-height:0;border-right:1px solid var(--dsw-alias-border-l1,currentColor);}',
      '.dsl-detail-pane{flex:1 1 auto;min-width:0;min-height:0;overflow:auto;padding:12px 20px 32px;}',
      '.dsl-search-row{display:flex;align-items:center;gap:8px;padding:12px 14px;}',
      '.dsl-search{flex:1 1 auto;min-width:0;height:32px;padding:4px 10px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2,currentColor);background:var(--dsw-alias-bg-layer-1,transparent);color:var(--dsw-alias-label-primary,inherit);font:inherit;font-size:14px;}',
      '.dsl-scroll{flex:1 1 auto;min-height:0;overflow:auto;padding:0 8px 16px;}',
      '.dsl-project{margin:8px 0 4px;font-size:12px;font-weight:600;color:var(--dsw-alias-label-tertiary,var(--dsw-alias-label-secondary,currentColor));padding:4px 8px;overflow-wrap:anywhere;}',
      '.dsl-lead{display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%;min-height:44px;padding:6px 8px;border:0;border-radius:8px;background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer;overflow-wrap:anywhere;}',
      '.dsl-lead[aria-current="true"]{background:color-mix(in srgb,var(--dsw-alias-label-primary,currentColor) 10%,transparent);background:var(--dsw-alias-interactive-bg-hover,var(--dsw-alias-bg-layer-2,currentColor));}',
      '.dsl-lead:focus-visible,.dsl-btn:focus-visible,.dsl-row-toggle:focus-visible,.dsl-search:focus-visible,.dsl-input:focus-visible,.dsl-switch:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-brand-primary,currentColor));outline-offset:2px;}',
      '.dsl-lead-count{flex:none;font-size:12px;color:var(--dsw-alias-label-tertiary,var(--dsw-alias-label-secondary,currentColor));font-variant-numeric:tabular-nums;}',
      '.dsl-btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:36px;padding:6px 12px;border-radius:10px;border:1px solid var(--dsw-alias-border-l2,currentColor);background:var(--dsw-alias-bg-layer-1,transparent);color:var(--dsw-alias-label-primary,inherit);font:inherit;font-size:14px;cursor:pointer;overflow-wrap:anywhere;}',
      '.dsl-btn[disabled]{opacity:.55;cursor:default;}',
      '.dsl-btn-primary{border-color:transparent;background:var(--dsw-alias-label-primary,currentColor);color:var(--dsw-alias-bg-base,var(--dsw-alias-bg-base,#fff));}',
      '.dsl-btn-compact{min-height:28px;padding:2px 8px;font-size:12px;border-radius:8px;}',
      '.dsl-detail-head{display:flex;align-items:flex-start;gap:10px;flex-wrap:wrap;margin-bottom:8px;}',
      '.dsl-detail-heading{margin:0;font-size:16px;line-height:24px;font-weight:600;overflow-wrap:anywhere;min-width:0;}',
      '.dsl-muted{color:var(--dsw-alias-label-secondary,currentColor);font-size:12px;line-height:18px;overflow-wrap:anywhere;}',
      '.dsl-caption{color:var(--dsw-alias-label-tertiary,var(--dsw-alias-label-secondary,currentColor));font-size:12px;line-height:18px;overflow-wrap:anywhere;}',
      '.dsl-back{display:inline-flex;align-items:center;min-height:44px;padding:4px 8px;margin:-4px 0 4px -8px;border:0;border-radius:8px;background:transparent;color:var(--dsw-alias-label-secondary,currentColor);font:inherit;font-size:13px;cursor:pointer;}',
      '.dsl-group{margin:16px 0 0;}',
      '.dsl-group-head{display:flex;align-items:baseline;gap:8px;margin:0 0 4px;font-size:13px;font-weight:600;color:var(--dsw-alias-label-secondary,currentColor);}',
      '.dsl-group-count{font-weight:400;font-size:12px;color:var(--dsw-alias-label-tertiary,var(--dsw-alias-label-secondary,currentColor));font-variant-numeric:tabular-nums;}',
      '.dsl-row{border-bottom:1px solid var(--dsw-alias-border-l1,currentColor);padding:6px 0;}',
      '.dsl-row-head{display:flex;align-items:flex-start;gap:10px;flex-wrap:wrap;}',
      '.dsl-row-toggle{display:flex;align-items:flex-start;gap:8px;flex:1 1 220px;min-width:0;min-height:44px;padding:4px 2px;border:0;border-radius:8px;background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer;}',
      '.dsl-caret{flex:none;width:16px;color:var(--dsw-alias-label-tertiary,currentColor);display:inline-flex;align-items:center;margin-top:2px;}',
      '.dsl-row-text{min-width:0;flex:1 1 auto;}',
      '.dsl-row-line{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:14px;line-height:22px;overflow-wrap:anywhere;}',
      '.dsl-row-sub{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,currentColor);overflow-wrap:anywhere;}',
      '.dsl-dot{flex:none;width:10px;height:10px;border-radius:50%;display:inline-flex;align-items:center;justify-content:center;}',
      '.dsl-dot-inner{width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-state-idle-primary,currentColor);}',
      '.dsl-tone-warn .dsl-dot-inner{background:var(--dsw-alias-state-warn-primary,currentColor);}',
      '.dsl-tone-error .dsl-dot-inner{background:var(--dsw-alias-state-error-primary,currentColor);}',
      '.dsl-tone-ok .dsl-dot-inner{background:var(--dsw-alias-state-success-primary,currentColor);}',
      '.dsl-tone-running .dsl-dot-inner{background:transparent;border:1.5px solid var(--dsw-alias-state-idle-primary,currentColor);animation:dsl-spin 1.5s linear infinite;}',
      '.dsl-row-actions{display:flex;align-items:center;gap:6px;flex-wrap:wrap;flex:none;}',
      '.dsl-row-detail{margin:8px 0 4px 24px;display:grid;gap:6px;}',
      '.dsl-detail-grid{display:grid;grid-template-columns:minmax(120px,auto) minmax(0,1fr);gap:4px 16px;margin:0;}',
      '.dsl-detail-grid dt{color:var(--dsw-alias-label-secondary,currentColor);font-size:12px;line-height:18px;}',
      '.dsl-detail-grid dd{margin:0;font-size:12px;line-height:18px;overflow-wrap:anywhere;}',
      '.dsl-mono{font-family:var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,monospace);font-variant-numeric:tabular-nums;overflow-wrap:anywhere;}',
      '.dsl-inline-error{color:var(--dsw-alias-state-error-primary,currentColor);font-size:12px;line-height:18px;margin:4px 0 0;overflow-wrap:anywhere;}',
      '.dsl-banner{display:flex;gap:8px;align-items:flex-start;margin:8px 16px 0;padding:8px 10px;border-radius:10px;border:1px solid var(--dsw-alias-border-l2,currentColor);background:var(--dsw-alias-bg-layer-1,transparent);font-size:12px;line-height:18px;overflow-wrap:anywhere;}',
      '.dsl-banner-error{border-color:var(--dsw-alias-state-error-primary,currentColor);}',
      '.dsl-notices{display:grid;gap:4px;margin:8px 0 0;}',
      '.dsl-empty{display:flex;flex-direction:column;gap:8px;align-items:center;justify-content:center;min-height:160px;padding:24px;text-align:center;}',
      '.dsl-skeleton{display:grid;gap:10px;padding:16px;}',
      '.dsl-skeleton-line{height:14px;border-radius:6px;background:var(--dsw-alias-bg-layer-2,currentColor);opacity:.5;}',
      '.dsl-settings{max-width:960px;padding:16px 20px 40px;display:grid;gap:20px;overflow:auto;min-height:0;flex:1 1 auto;}',
      '.dsl-section{display:grid;gap:8px;}',
      '.dsl-section-title{margin:0;font-size:13px;line-height:20px;font-weight:600;color:var(--dsw-alias-label-primary,inherit);}',
      '.dsl-hint{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary,var(--dsw-alias-label-secondary,currentColor));overflow-wrap:anywhere;}',
      '.dsl-fields{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:12px 16px;}',
      '.dsl-field{display:grid;gap:4px;min-width:0;}',
      '.dsl-field-label{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,currentColor);}',
      '.dsl-input{height:32px;max-width:100%;padding:4px 8px;border-radius:10px;border:1px solid var(--dsw-alias-border-l2,currentColor);background:var(--dsw-alias-bg-layer-1,transparent);color:var(--dsw-alias-label-primary,inherit);font:inherit;font-size:14px;}',
      '.dsl-input[aria-invalid="true"]{border-color:var(--dsw-alias-state-error-primary,currentColor);}',
      '.dsl-switch{display:inline-flex;align-items:center;gap:8px;min-height:44px;padding:2px;border:0;background:transparent;color:inherit;font:inherit;cursor:pointer;text-align:left;}',
      '.dsl-switch-track{flex:none;width:36px;height:20px;border-radius:10px;border:1px solid var(--dsw-alias-border-l2,currentColor);position:relative;background:var(--dsw-alias-bg-layer-2,transparent);transition:background-color 120ms;}',
      '.dsl-switch-thumb{position:absolute;top:1px;left:1px;width:16px;height:16px;border-radius:50%;background:var(--dsw-alias-label-secondary,currentColor);transition:transform 120ms;}',
      '.dsl-switch[aria-checked="true"] .dsl-switch-track{background:var(--dsw-alias-label-primary,currentColor);}',
      '.dsl-switch[aria-checked="true"] .dsl-switch-thumb{transform:translateX(16px);background:var(--dsw-alias-bg-base,currentColor);}',
      '.dsl-actions-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap;}',
      '.dsl-dialog-mask{position:fixed;inset:0;z-index:90;display:flex;align-items:center;justify-content:center;padding:24px;background:var(--dsw-alias-bg-overlay,var(--dsw-alias-bg-overlay,rgba(0,0,0,.4)));}',
      '.dsl-dialog{width:min(420px,100%);max-height:min(80vh,720px);overflow:auto;border-radius:20px;background:var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-base,#fff));color:var(--dsw-alias-label-primary,#111);box-shadow:var(--dsw-elevation-panel,0 8px 30px rgba(0,0,0,.25));padding:20px;display:grid;gap:12px;}',
      '.dsl-dialog-title{margin:0;font-size:16px;line-height:24px;font-weight:600;overflow-wrap:anywhere;}',
      '.dsl-dialog-body{margin:0;font-size:14px;line-height:22px;overflow-wrap:anywhere;}',
      '.dsl-dialog-actions{display:flex;justify-content:flex-end;gap:8px;flex-wrap:wrap;}',
      '.dsl-role{border-top:1px solid var(--dsw-alias-border-l1,currentColor);padding:10px 0;display:grid;gap:4px;}',
      '.dsl-role-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;}',
      '.dsl-role-name{font-size:14px;line-height:22px;font-weight:600;overflow-wrap:anywhere;}',
      '.dsl-badge{display:inline-block;padding:0 6px;border-radius:6px;border:1px solid var(--dsw-alias-border-l2,currentColor);font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,currentColor);}',
      '.dsl-pre{margin:0;padding:8px 10px;border-radius:10px;border:1px solid var(--dsw-alias-border-l1,currentColor);background:var(--dsw-alias-bg-layer-2,transparent);font:12px/18px var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,monospace);white-space:pre-wrap;overflow-wrap:anywhere;max-height:220px;overflow:auto;}',
      '.dsl-blocked{display:flex;gap:8px;align-items:flex-start;flex-wrap:wrap;font-size:12px;line-height:18px;color:var(--dsw-alias-state-warn-primary,currentColor);}',
      '.dsl-inline-link{background:transparent;border:0;padding:0;color:var(--dsw-alias-brand-primary,var(--dsw-alias-label-primary,currentColor));text-decoration:underline;cursor:pointer;font:inherit;}',
      '.dsl-visually-hidden{position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0;}',
      '.dsl-icon{display:inline-flex;align-items:center;justify-content:center;color:currentColor;}',
      '@keyframes dsl-spin{to{transform:rotate(360deg)}}',
      '@media (max-width:767px){.dsl-root[data-narrow="true"] .dsl-body{display:block;}.dsl-root[data-narrow="true"] .dsl-list-pane{flex:1 1 auto;max-width:none;width:100%;border-right:0;height:100%;}.dsl-root[data-narrow="true"] .dsl-detail-pane{height:100%;padding:12px 16px 32px;}.dsl-root[data-narrow="true"] [data-dsl-pane][hidden]{display:none;}}',
      '@media (hover:hover){.dsl-btn:hover:not([disabled]),.dsl-lead:hover,.dsl-row-toggle:hover,.dsl-back:hover{background:var(--dsw-alias-interactive-bg-hover,var(--dsw-alias-bg-layer-2,transparent));}}',
      '@media (pointer:coarse){.dsl-search,.dsl-input{font-size:16px;}.dsl-btn,.dsl-btn-compact,.dsl-lead,.dsl-back,.dsl-row-toggle,.dsl-switch{min-height:44px;}.dsl-btn-compact{padding:6px 10px;}}',
      '@media (prefers-reduced-motion:reduce){.dsl-root *{transition:none !important;animation:none !important;}.dsl-tone-running .dsl-dot-inner{animation:none !important;}}',
      '@media (forced-colors:active){.dsl-btn,.dsl-lead,.dsl-row-toggle,.dsl-input,.dsl-switch-track,.dsl-badge{border:1px solid CanvasText;}.dsl-lead[aria-current="true"]{outline:2px solid Highlight;}.dsl-root [aria-disabled="true"]{color:GrayText;}}',
    ].join('')

    function injectStyles() {
      if (typeof document === 'undefined' || document.head === undefined) return function () {}
      var style = document.createElement('style')
      style.setAttribute('data-dsh-subagent-lite', 'styles')
      style.textContent = STYLE_TEXT
      document.head.appendChild(style)
      return function () {
        if (style.parentNode !== null) style.parentNode.removeChild(style)
      }
    }

    // ---- transport ---------------------------------------------------------

    function queryString(params) {
      var parts = []
      if (params && params.tree) parts.push('tree=' + encodeURIComponent(params.tree))
      if (params && params.project) parts.push('project=' + encodeURIComponent(params.project))
      if (params && params.roles === '1') parts.push('roles=1')
      if (params && params.cleanup === '1') parts.push('cleanup=1')
      return parts.length === 0 ? '' : '?' + parts.join('&')
    }

    function fetchState(params, signal) {
      return fetch(STATE_ROUTE + queryString(params), {
        method: 'GET',
        credentials: 'same-origin',
        headers: { accept: 'application/json' },
        ...(signal === undefined ? {} : { signal: signal }),
      }).then(function (response) {
        return response.json().catch(function () { return null }).then(function (payload) {
          if (!response.ok) {
            return { ok: false, status: response.status, payload: payload, error: payload && payload.error ? payload.error : { code: 'HTTP_' + response.status } }
          }
          if (payload === null || typeof payload !== 'object') return { ok: false, status: response.status, error: { code: 'BAD_RESPONSE' } }
          return { ok: true, status: response.status, payload: payload }
        })
      })
    }

    function postAction(body) {
      return fetch(ACTION_ROUTE, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(body),
      }).then(function (response) {
        return response.json().catch(function () { return null }).then(function (payload) {
          if (!response.ok) return { ok: false, status: response.status, payload: payload, error: payload && payload.error ? payload.error : { code: 'HTTP_' + response.status } }
          return { ok: true, status: response.status, payload: payload }
        })
      }).catch(function (error) {
        return { ok: false, status: 0, error: { code: 'NETWORK', message: String(error && error.message ? error.message : error) } }
      })
    }

    function openNativeSession(ctx, sessionId) {
      var workspace
      try {
        workspace = typeof ctx.get === 'function' ? ctx.get('uiWorkspace') : ctx.uiWorkspace
      } catch (error) {
        workspace = undefined
      }
      if (workspace === undefined || workspace === null || typeof workspace.openSession !== 'function') {
        return { ok: false, code: 'NAVIGATION_UNAVAILABLE' }
      }
      try {
        workspace.openSession(sessionId)
        return { ok: true }
      } catch (error) {
        return { ok: false, code: 'NAVIGATION_FAILED' }
      }
    }

    // ---- small components --------------------------------------------------

    function Icon({ size, active, kind }) {
      var dimension = typeof size === 'number' && size > 0 ? size : 16
      var stroke = active === true ? 'currentColor' : 'currentColor'
      if (kind === 'settings') {
        return h('svg', { width: dimension, height: dimension, viewBox: '0 0 24 24', fill: 'none', stroke: stroke, strokeWidth: 1.5, 'aria-hidden': 'true', focusable: 'false' },
          h('circle', { cx: 12, cy: 12, r: 3.2 }),
          h('path', { d: 'M12 3.5v2.2M12 18.3v2.2M4.2 7.9l1.9 1.1M17.9 15l1.9 1.1M4.2 16.1l1.9-1.1M17.9 9l1.9-1.1' })
        )
      }
      // A single monochrome branch line for the sidebar entry.
      return h('svg', { width: dimension, height: dimension, viewBox: '0 0 24 24', fill: 'none', stroke: stroke, strokeWidth: 1.5, strokeLinecap: 'round', 'aria-hidden': 'true', focusable: 'false' },
        h('path', { d: 'M6 4v9a3 3 0 0 0 3 3h9' }),
        h('circle', { cx: 6, cy: 4, r: 1.6, fill: 'currentColor', stroke: 'none' }),
        h('circle', { cx: 18, cy: 16, r: 1.8 }),
        h('circle', { cx: 18, cy: 10, r: 1.8, fill: 'currentColor', stroke: 'none' })
      )
    }

    function PanelIcon(props) {
      return h('span', { className: 'dsl-icon', 'data-dsl-icon': 'panel' }, h(Icon, { size: props.size, active: props.active, kind: 'panel' }))
    }

    function SettingsIcon(props) {
      return h('span', { className: 'dsl-icon', 'data-dsl-icon': 'settings' }, h(Icon, { size: props.size, active: props.active, kind: 'settings' }))
    }

    function toneOf(item) {
      if (item.group === 'verify') return 'warn'
      if (item.status === 'failed') return 'error'
      if (item.group === 'handled') return 'ok'
      if (item.group === 'running') return 'running'
      return 'idle'
    }

    function Dot({ item }) {
      var tone = toneOf(item)
      return h('span', { className: 'dsl-dot dsl-tone-' + tone, 'aria-hidden': 'true' }, h('span', { className: 'dsl-dot-inner' }))
    }

    function useDialogLayer(open, onClose, dialogRef) {
      React.useEffect(function () {
        if (!open) return undefined
        if (typeof document === 'undefined') return undefined
        var previous = document.activeElement
        var dialog = dialogRef && dialogRef.current ? dialogRef.current : null
        if (dialog !== null && typeof dialog.querySelector === 'function') {
          var focusable = dialog.querySelector('button:not([disabled]),[href],input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])')
          if (focusable !== null && typeof focusable.focus === 'function') focusable.focus()
        }
        function onKeyDown(event) {
          if (event.key === 'Escape' || event.key === 'Esc') {
            event.preventDefault()
            event.stopPropagation()
            onClose()
            return
          }
          if (event.key !== 'Tab' || dialog === null || typeof dialog.querySelectorAll !== 'function') return
          var nodes = dialog.querySelectorAll('button:not([disabled]),[href],input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])')
          if (nodes.length === 0) return
          var first = nodes[0]
          var last = nodes[nodes.length - 1]
          if (event.shiftKey && document.activeElement === first) {
            event.preventDefault()
            last.focus()
          } else if (!event.shiftKey && document.activeElement === last) {
            event.preventDefault()
            first.focus()
          }
        }
        document.addEventListener('keydown', onKeyDown, true)
        return function () {
          document.removeEventListener('keydown', onKeyDown, true)
          if (previous !== null && previous !== undefined && typeof previous.focus === 'function' && previous.isConnected !== false) {
            try { previous.focus() } catch (error) { /* the trigger is gone */ }
          }
        }
      }, [open])
      return dialogRef
    }

    function Dialog({ title, body, children, confirmLabel, cancelLabel, onConfirm, onClose, danger, t, busy }) {
      var dialogRef = React.useRef(null)
      useDialogLayer(true, onClose, dialogRef)
      var titleId = 'dsl-dialog-title'
      return h('div', {
        className: 'dsl-dialog-mask',
        role: 'presentation',
        onMouseDown: function (event) { if (event.target === event.currentTarget) onClose() },
      },
      h('div', { className: 'dsl-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': titleId, ref: dialogRef },
        h('h2', { className: 'dsl-dialog-title', id: titleId }, title),
        body === undefined || body === null ? null : h('p', { className: 'dsl-dialog-body' }, body),
        children || null,
        h('div', { className: 'dsl-dialog-actions' },
          h('button', { type: 'button', className: 'dsl-btn', onClick: onClose }, cancelLabel || t('common.cancel')),
          onConfirm === undefined || onConfirm === null
            ? null
            : h('button', {
              type: 'button',
              className: danger === true ? 'dsl-btn' : 'dsl-btn dsl-btn-primary',
              disabled: busy === true,
              onClick: onConfirm,
            }, confirmLabel || t('common.confirm'))
        )
      ))
    }

    function ErrorBanner({ text, onRetry, t }) {
      return h('div', { className: 'dsl-banner dsl-banner-error', role: 'alert' },
        h('span', { style: { flex: '1 1 auto' } }, text),
        onRetry === undefined ? null : h('button', { type: 'button', className: 'dsl-btn dsl-btn-compact', onClick: onRetry }, t('panel.retry'))
      )
    }

    // ---- panel -------------------------------------------------------------

    function DetailRow({ item, treeId, expanded, onToggle, onCancel, onStop, onOpenSession, busyKey, rowError, t }) {
      var detailKeys = rowDetailKeys(item)
      var waitText = item.wait_kind === 'none' ? '' : t(waitKey(item.wait_kind))
      var openable = item.session && item.session.openable === true
      return h('div', { className: 'dsl-row', 'data-delegation': item.delegation_id },
        h('div', { className: 'dsl-row-head' },
          h('button', {
            type: 'button',
            className: 'dsl-row-toggle',
            'aria-expanded': expanded === true,
            'aria-label': (expanded === true ? t('row.collapse') : t('row.expand')) + ' ' + item.delegation_id,
            onClick: onToggle,
          },
          h('span', { className: 'dsl-caret', 'aria-hidden': 'true' },
            h('svg', { width: 12, height: 12, viewBox: '0 0 12 12', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5 },
              h('path', { d: expanded === true ? 'M2 4l4 4 4-4' : 'M4 2l4 4-4 4' })
            )
          ),
          h('span', { className: 'dsl-row-text' },
            h('span', { className: 'dsl-row-line' },
              h(Dot, { item: item }),
              h('strong', { className: 'dsl-status' }, t(statusKey(item.status))),
              waitText === '' ? null : h('span', { className: 'dsl-muted' }, waitText)
            ),
            h('span', { className: 'dsl-row-sub' },
              h('span', null, item.role || ''),
              h('span', { className: 'dsl-mono' }, item.delegation_id),
              detailKeys.map(function (key) { return h('span', { key: key, className: 'dsl-muted' }, t(key)) })
            )
          )),
          h('span', { className: 'dsl-row-actions' },
            item.can && item.can.cancel === true && item.status !== 'stopping'
              ? h('button', { type: 'button', className: 'dsl-btn dsl-btn-compact', disabled: busyKey === 'cancel:' + item.delegation_id, onClick: onCancel }, t('action.cancel'))
              : null,
            item.can && item.can.stop === true
              ? h('button', { type: 'button', className: 'dsl-btn dsl-btn-compact', disabled: busyKey === 'stop:' + item.delegation_id, onClick: onStop }, t('action.stop'))
              : null,
            item.child_session_id === undefined || item.child_session_id === null
              ? null
              : h('button', {
                type: 'button',
                className: 'dsl-btn dsl-btn-compact',
                disabled: openable !== true,
                title: openable === true ? undefined : t('action.openUnavailable'),
                'aria-label': t('action.openSession') + ' ' + item.child_session_id,
                onClick: onOpenSession,
              }, t('action.openSession'))
          )
        ),
        rowError === undefined || rowError === null ? null : h('p', { className: 'dsl-inline-error', role: 'alert' }, rowError),
        expanded === true
          ? h('div', { className: 'dsl-row-detail' },
            h('dl', { className: 'dsl-detail-grid' },
              h('dt', null, t('detail.nextActor')),
              h('dd', null, t('actor.' + (item.next_actor || 'none'))),
              h('dt', null, t('detail.role')),
              h('dd', null, item.role || t('common.none')),
              h('dt', null, t('detail.delegationId')),
              h('dd', { className: 'dsl-mono' }, item.delegation_id),
              h('dt', null, t('detail.lifetime')),
              h('dd', null, t('lifecycle.' + item.lifetime)),
              item.member_name === undefined ? null : [h('dt', { key: 'm-dt' }, t('detail.member')), h('dd', { key: 'm-dd' }, item.member_name)],
              item.execution_id === undefined ? null : [h('dt', { key: 'e-dt' }, t('detail.execution')), h('dd', { key: 'e-dd', className: 'dsl-mono' }, item.execution_id)],
              item.child_session_id === undefined ? null : [h('dt', { key: 'c-dt' }, t('detail.childSession')), h('dd', { key: 'c-dd', className: 'dsl-mono' }, item.child_session_id)],
              item.task_id === undefined ? null : [h('dt', { key: 't-dt' }, t('detail.task')), h('dd', { key: 't-dd', className: 'dsl-mono' }, item.task_id + (item.task_revision === undefined ? '' : ' @ ' + item.task_revision))],
              item.result_version === undefined ? null : [h('dt', { key: 'r-dt' }, t('detail.resultVersion')), h('dd', { key: 'r-dd', className: 'dsl-mono' }, String(item.result_version))],
              h('dt', null, t('detail.delivery')),
              h('dd', null, t('delivery.' + (item.delivery ? item.delivery.state : 'none'))),
              item.delivery && item.delivery.notification && item.delivery.notification !== 'none'
                ? [h('dt', { key: 'n-dt' }, t('detail.notification')), h('dd', { key: 'n-dd' }, t('delivery.' + item.delivery.notification))]
                : null,
              item.queue_position === undefined ? null : [h('dt', { key: 'q-dt' }, t('detail.queuePosition')), h('dd', { key: 'q-dd', className: 'dsl-mono' }, String(item.queue_position))],
              item.frozen === undefined ? null : [h('dt', { key: 'f-dt' }, t('detail.frozen')), h('dd', { key: 'f-dd' }, item.frozen.reason + (item.frozen.detail ? ' (' + item.frozen.detail + ')' : ''))],
              item.handoff_question === undefined ? null : [h('dt', { key: 'h-dt' }, t('detail.handoff')), h('dd', { key: 'h-dd' }, item.handoff_question)],
              item.recovery === undefined ? null : [h('dt', { key: 'rc-dt' }, t('detail.recovery')), h('dd', { key: 'rc-dd' }, t('recovery.category.' + item.recovery.category) + ' · ' + t('recovery.state.' + item.recovery.state) + ' · ' + t('recovery.requires.' + item.recovery.requires))],
              item.retention === undefined ? null : [h('dt', { key: 'rt-dt' }, t('detail.retention')), h('dd', { key: 'rt-dd' }, t('retention.state.' + item.retention.state) + (item.retention.remaining_lead_steps === undefined || item.retention.remaining_lead_steps === null ? '' : ' · ' + t('detail.remainingSteps') + ' ' + item.retention.remaining_lead_steps))],
              item.preset_state === undefined ? null : [h('dt', { key: 'p-dt' }, t('detail.preset')), h('dd', { key: 'p-dd' }, [
                t('preset.state.' + item.preset_state),
                item.preset_id ? ' · ' + item.preset_id : null,
                item.preset_unprotected_reason ? ' · ' + t('preset.reason') + ': ' + item.preset_unprotected_reason : null,
              ].filter(function (part) { return part !== null }).join(''))],
              item.fork_protection_warning === true ? [h('dt', { key: 'fp-dt' }, t('detail.forkWarning')), h('dd', { key: 'fp-dd', className: 'dsl-inline-error' }, t('preset.forkWarning'))] : null,
              item.watchdog === undefined ? null : [h('dt', { key: 'w-dt' }, t('detail.watchdog')), h('dd', { key: 'w-dd' }, [
                item.watchdog.alert_kind ? t('detail.watchdogAlert') + ': ' + item.watchdog.alert_kind : null,
                item.watchdog.escalated_at ? t('detail.watchdogEscalation') : null,
              ].filter(function (part) { return part !== null }).join(' · ') || t('common.none'))],
              item.stop_requested_by === undefined ? null : [h('dt', { key: 's-dt' }, t('detail.stopRequestedBy')), h('dd', { key: 's-dd' }, t('actor.' + item.stop_requested_by))],
              item.origin === 'adopted' ? [h('dt', { key: 'o-dt' }, t('detail.origin')), h('dd', { key: 'o-dd' }, t('detail.originAdopted'))] : null,
              item.error_code === undefined && item.diagnostic === undefined ? null : [
                h('dt', { key: 'er-dt' }, t('detail.error')),
                h('dd', { key: 'er-dd' }, (item.error_code || '') + (item.diagnostic ? ' — ' + item.diagnostic : '')),
              ]
            ),
            Array.isArray(item.task_returns) && item.task_returns.length > 0
              ? h('div', { className: 'dsl-detail-grid' },
                h('div', { className: 'dsl-caption' }, t('detail.taskReturns')),
                item.task_returns.map(function (entry, index) {
                  return h('div', { key: 'tr-' + index, className: 'dsl-muted' }, (entry.task_id || '?') + ' · ' + t('return.outcome.' + entry.outcome) + (entry.reason ? ' · ' + entry.reason : ''))
                })
              )
              : null,
            Array.isArray(item.open_tasks) && item.open_tasks.length > 0
              ? h('div', null,
                h('div', { className: 'dsl-caption' }, t('detail.openTasks')),
                h('div', { className: 'dsl-muted dsl-mono' }, item.open_tasks.map(function (entry) { return entry.task_id + (entry.revision === undefined ? '' : '@' + entry.revision) }).join(', '))
              )
              : null,
            Array.isArray(item.task_blocks) && item.task_blocks.length > 0
              ? h('div', { className: 'dsl-inline-error' }, t('detail.taskBlocks') + ': ' + item.task_blocks.map(function (entry) { return (entry.task_id || '?') + (entry.reason ? ' · ' + entry.reason : '') }).join('; '))
              : null
          )
          : null
      )
    }

    function PanelRoot(props) {
      var t = typeof props.t === 'function' ? props.t : function (key) { return key }
      var api = props.dslApi || {}
      var narrow = typeof props.useMediaQuery === 'function' ? props.useMediaQuery(NARROW_QUERY) === true : false

      var panelStateRef = React.useRef(nextPanelState(undefined, {}))
      var stateRef = React.useRef({ overview: null, status: 'loading', error: null })
      var detailRef = React.useRef({ status: 'idle', tree: null, error: null })
      var expandedRef = React.useRef({})
      var busyRef = React.useRef(null)
      var rowErrorRef = React.useRef({})
      var dialogRef = React.useRef(null)
      var announcementRef = React.useRef('')
      var listScrollRef = React.useRef(0)
      var listHeadingRef = React.useRef(null)
      var focusAfterRef = React.useRef(null)
      var abortRef = React.useRef(null)
      var mountedRef = React.useRef(true)
      var tickRef = React.useRef(0)
      var forceRef = React.useState(0)
      var rerender = forceRef[1]
      var bump = function () { if (mountedRef.current) rerender(function (value) { return value + 1 }) }

      var panel = panelStateRef.current
      var state = stateRef.current
      var detail = detailRef.current
      var selected = panel.selectedTreeId
      var dialog = panel.dialog
      var expanded = expandedRef.current
      var busyKey = busyRef.current
      var rowErrors = rowErrorRef.current

      function setPanel(next) {
        panelStateRef.current = next
        bump()
      }

      function loadDetail(treeId, generation) {
        if (typeof api.state !== 'function') return Promise.resolve()
        detailRef.current = { status: 'loading', tree: detailRef.current.tree && detailRef.current.tree.tree_id === treeId ? detailRef.current.tree : null, error: null }
        bump()
        var controller = typeof AbortController === 'function' ? new AbortController() : null
        abortRef.current = controller
        return api.state({ tree: treeId }, controller ? controller.signal : undefined).then(function (result) {
          if (!mountedRef.current) return
          var current = panelStateRef.current
          if (current.selectedTreeId !== treeId || !responseIsCurrent(current, generation)) return
          if (!result.ok) {
            detailRef.current = { status: 'error', tree: null, error: result.error || { code: 'FAILED' } }
          } else if (!result.payload.tree) {
            detailRef.current = { status: 'empty', tree: null, error: null }
          } else {
            detailRef.current = { status: 'ready', tree: result.payload.tree, error: null }
          }
          bump()
        }).catch(function () {
          if (!mountedRef.current) return
          var current = panelStateRef.current
          if (current.selectedTreeId !== treeId || !responseIsCurrent(current, generation)) return
          detailRef.current = { status: 'error', tree: null, error: { code: 'NETWORK' } }
          bump()
        })
      }

      function loadOverview() {
        if (typeof api.state !== 'function') return Promise.resolve()
        return api.state({}).then(function (result) {
          if (!mountedRef.current) return
          if (!result.ok) {
            if (stateRef.current.overview === null) stateRef.current = { overview: null, status: 'error', error: result.error || { code: 'FAILED' } }
            else stateRef.current = Object.assign({}, stateRef.current, { error: result.error || { code: 'FAILED' } })
            bump()
            return
          }
          stateRef.current = { overview: result.payload, status: 'ready', error: null }
          // If the selected tree became inaccessible (or vanished), its detail
          // and actions disappear with it.
          var current = panelStateRef.current
          if (current.selectedTreeId !== null && findLead(result.payload.projects, current.selectedTreeId) === null) {
            panelStateRef.current = nextPanelState(current, { type: 'back' })
          }
          bump()
          var selectedNow = panelStateRef.current.selectedTreeId
          if (selectedNow !== null && detailRef.current.status === 'ready') {
            return loadDetail(selectedNow, panelStateRef.current.generation)
          }
          return undefined
        }).catch(function () {
          if (!mountedRef.current) return
          stateRef.current = Object.assign({}, stateRef.current, { status: stateRef.current.overview === null ? 'error' : stateRef.current.status, error: { code: 'NETWORK' } })
          bump()
        })
      }

      React.useEffect(function () {
        mountedRef.current = true
        loadOverview()
        function schedule() {
          if (!mountedRef.current) return
          tickRef.current = setTimeout(tick, POLL_MS)
        }
        function tick() {
          if (!mountedRef.current) return
          // Never poll a hidden document: a background tab must not read state.
          var hidden = typeof document !== 'undefined' && document.visibilityState === 'hidden'
          if (hidden) {
            schedule()
            return
          }
          loadOverview().then(schedule, schedule)
        }
        schedule()
        var onVisibility = null
        if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
          onVisibility = function () {
            if (document.visibilityState !== 'hidden' && mountedRef.current) loadOverview()
          }
          document.addEventListener('visibilitychange', onVisibility)
        }
        return function () {
          mountedRef.current = false
          if (tickRef.current !== null && tickRef.current !== undefined) clearTimeout(tickRef.current)
          if (onVisibility !== null) document.removeEventListener('visibilitychange', onVisibility)
          if (abortRef.current !== null && abortRef.current !== undefined) abortRef.current.abort()
        }
      }, [])

      // Refresh the detail when the selection changes; the previous detail is
      // dropped immediately by `select`.
      React.useEffect(function () {
        if (selected === null) {
          detailRef.current = { status: 'idle', tree: null, error: null }
          return
        }
        expandedRef.current = {}
        rowErrorRef.current = {}
        loadDetail(selected, panelStateRef.current.generation)
      }, [selected])

      function selectTree(treeId) {
        if (abortRef.current !== null && abortRef.current !== undefined) abortRef.current.abort()
        expandedRef.current = {}
        rowErrorRef.current = {}
        if (narrow) {
          var scroller = typeof document !== 'undefined' ? document.getElementById('dsl-list-scroll') : null
          if (scroller !== null) listScrollRef.current = scroller.scrollTop
          focusAfterRef.current = { kind: 'detail' }
        }
        setPanel(nextPanelState(panelStateRef.current, { type: 'select', treeId: treeId }))
      }

      function goBack() {
        if (abortRef.current !== null && abortRef.current !== undefined) abortRef.current.abort()
        var treeId = panelStateRef.current.selectedTreeId
        focusAfterRef.current = restoreFocusTarget(stateRef.current.overview ? stateRef.current.overview.projects : [], panelStateRef.current.query, treeId)
        setPanel(nextPanelState(panelStateRef.current, { type: 'back' }))
      }

      // Restore focus (and the list scroll) after returning from the detail
      // pane, once the list is rendered again.
      React.useEffect(function () {
        var target = focusAfterRef.current
        if (target === null || selected !== null) return
        if (narrow && typeof document !== 'undefined') {
          var scroller = document.getElementById('dsl-list-scroll')
          if (scroller !== null) scroller.scrollTop = listScrollRef.current
          if (target.kind === 'row') {
            var row = document.querySelector('[data-tree-id="' + String(target.treeId).replace(/"/g, '\\"') + '"]')
            if (row !== null && typeof row.focus === 'function') {
              row.focus()
              focusAfterRef.current = null
              return
            }
          }
        }
        if (target.kind === 'heading' || narrow) {
          if (listHeadingRef.current !== null && typeof listHeadingRef.current.focus === 'function') listHeadingRef.current.focus()
        }
        focusAfterRef.current = null
      })

      function announce(text) {
        announcementRef.current = text
        bump()
      }

      function performAction(body, onOk) {
        if (typeof api.action !== 'function') return
        api.action(body).then(function (result) {
          if (!mountedRef.current) return
          if (result.ok) {
            if (onOk) onOk()
          } else {
            var message = result.error && result.error.message ? result.error.message : t('error.requestFailed')
            announce(message)
          }
          loadOverview()
        })
      }

      function cancelItem(item) {
        busyRef.current = 'cancel:' + item.delegation_id
        bump()
        if (typeof api.action !== 'function') return
        api.action({ action: 'cancel_queued', tree_id: selected, delegation_id: item.delegation_id }).then(function (result) {
          busyRef.current = null
          if (!mountedRef.current) return
          if (result.ok) {
            delete rowErrorRef.current[item.delegation_id]
            announce(t('action.cancelled'))
          } else {
            rowErrorRef.current[item.delegation_id] = t('action.cancelFailed')
          }
          bump()
          loadOverview()
          if (selected !== null) loadDetail(selected, panelStateRef.current.generation)
        })
      }

      function confirmStop() {
        var pending = dialog
        setPanel(nextPanelState(panelStateRef.current, { type: 'dialog', dialog: null }))
        if (!pending || !pending.item) return
        busyRef.current = 'stop:' + pending.item.delegation_id
        bump()
        if (typeof api.action !== 'function') return
        api.action({ action: 'stop_execution', tree_id: selected, delegation_id: pending.item.delegation_id, execution_id: pending.item.execution_id }).then(function (result) {
          busyRef.current = null
          if (!mountedRef.current) return
          if (result.ok) {
            delete rowErrorRef.current[pending.item.delegation_id]
            announce(t('action.stopRequested'))
          } else {
            rowErrorRef.current[pending.item.delegation_id] = t('action.stopFailed')
          }
          bump()
          loadOverview()
          if (selected !== null) loadDetail(selected, panelStateRef.current.generation)
        })
      }

      function openSession(item) {
        if (typeof api.action !== 'function') return
        // Ask the server to re-check that this is a real, accessible child
        // session right now; only then navigate with the host's own service.
        api.action({ action: 'open_session', tree_id: selected, child_session_id: item.child_session_id }).then(function (result) {
          if (!mountedRef.current) return
          if (!result.ok) {
            rowErrorRef.current[item.delegation_id] = t('action.openFailed')
            bump()
            return
          }
          var outcome = typeof api.openSession === 'function' ? api.openSession(item.child_session_id) : { ok: false }
          if (outcome && outcome.ok === true) {
            delete rowErrorRef.current[item.delegation_id]
            announce(t('action.openSession'))
            bump()
          } else {
            rowErrorRef.current[item.delegation_id] = t('action.openFailed')
            bump()
          }
        }, function () {
          if (!mountedRef.current) return
          rowErrorRef.current[item.delegation_id] = t('action.openFailed')
          bump()
        })
      }

      function toggleRow(item) {
        var next = Object.assign({}, expandedRef.current)
        if (next[item.delegation_id] === true) delete next[item.delegation_id]
        else next[item.delegation_id] = true
        expandedRef.current = next
        bump()
      }

      function retry() {
        loadOverview()
        if (selected !== null) loadDetail(selected, panelStateRef.current.generation)
      }

      var projects = state.overview ? state.overview.projects : []
      var notices = state.overview ? state.overview.notices : []
      var visible = filterProjects(projects, panel.query)
      var currentLead = selected === null ? null : findLead(projects, selected)
      var hasProjects = projects.length > 0

      var header = h('div', { className: 'dsl-header' },
        h('h1', { className: 'dsl-title' }, t('panel.title')),
        h('button', { type: 'button', className: 'dsl-btn dsl-btn-compact', onClick: retry }, t('panel.refresh'))
      )

      var noticeBlock = notices.length === 0 ? null : h('div', { className: 'dsl-notices', role: 'status' },
        notices.map(function (notice) {
          return h('div', { key: notice.code, className: 'dsl-banner', 'data-notice': notice.code }, noticeText(notice, t))
        })
      )

      var listPane = h('div', { className: 'dsl-list-pane', 'data-dsl-pane': 'list', hidden: narrow && selected !== null },
        h('div', { className: 'dsl-search-row' },
          h('input', {
            type: 'search',
            className: 'dsl-search',
            value: panel.query,
            placeholder: t('panel.search'),
            'aria-label': t('panel.search'),
            onChange: function (event) { setPanel(nextPanelState(panelStateRef.current, { type: 'query', value: event.target.value })) },
            onKeyDown: function (event) {
              if (event.key === 'Escape' || event.key === 'Esc') {
                event.preventDefault()
                setPanel(nextPanelState(panelStateRef.current, { type: 'clearQuery' }))
              }
            },
          }),
          panel.query === '' ? null : h('button', { type: 'button', className: 'dsl-btn dsl-btn-compact', onClick: function () { setPanel(nextPanelState(panelStateRef.current, { type: 'clearQuery' })) } }, t('panel.searchClear'))
        ),
        h('h2', { className: 'dsl-visually-hidden', ref: listHeadingRef, tabIndex: -1 }, t('panel.projectsHeading')),
        h('div', { className: 'dsl-scroll', id: 'dsl-list-scroll' },
          state.status === 'loading' && state.overview === null
            ? h('div', { className: 'dsl-skeleton', 'aria-hidden': 'true' }, [0, 1, 2].map(function (index) { return h('div', { key: index, className: 'dsl-skeleton-line' }) }))
            : null,
          state.overview === null && state.status === 'error'
            ? h('div', { className: 'dsl-empty', role: 'alert' },
              h('p', { className: 'dsl-dialog-body' }, t('panel.errorTitle')),
              h('button', { type: 'button', className: 'dsl-btn', onClick: retry }, t('panel.retry')))
            : null,
          state.overview !== null && projects.length === 0
            ? h('div', { className: 'dsl-empty' },
              h('p', { className: 'dsl-dialog-body' }, t('panel.emptyTitle')),
              h('p', { className: 'dsl-hint' }, t('panel.emptyBody')))
            : null,
          state.overview !== null && projects.length > 0 && visible.length === 0
            ? h('p', { className: 'dsl-empty dsl-muted' }, t('panel.noMatches'))
            : null,
          visible.map(function (project) {
            return h('div', { key: project.id || project.path || 'project' },
              h('h3', { className: 'dsl-project' }, project.title || project.path || t('panel.projectsHeading')),
              (project.leads || []).map(function (lead) {
                var active = activeCount(lead)
                return h('button', {
                  key: lead.tree_id,
                  type: 'button',
                  className: 'dsl-lead',
                  'data-tree-id': lead.tree_id,
                  'aria-current': selected === lead.tree_id ? 'true' : undefined,
                  onClick: function () { selectTree(lead.tree_id) },
                },
                h('span', { style: { minWidth: 0, overflowWrap: 'anywhere' } }, lead.title || (t('panel.sessionFallback') + ' ' + String(lead.tree_id).slice(0, 8))),
                h('span', { className: 'dsl-lead-count' }, active > 0 ? String(active) + ' ' + t('panel.activeCount') : ''))
              })
            )
          })
        )
      )

      var detailBody = null
      if (selected === null) {
        detailBody = h('div', { className: 'dsl-empty' },
          h('p', { className: 'dsl-muted' }, t('panel.pickLead')))
      } else if (currentLead === null) {
        detailBody = h('div', { className: 'dsl-empty' },
          h('p', { className: 'dsl-muted' }, t('panel.noMatches')))
      } else if (detail.status === 'loading' && detail.tree === null) {
        detailBody = h('div', { className: 'dsl-skeleton', 'aria-hidden': 'true' }, [0, 1, 2].map(function (index) { return h('div', { key: index, className: 'dsl-skeleton-line' }) }))
      } else if (detail.status === 'error') {
        detailBody = h('div', { className: 'dsl-empty', role: 'alert' },
          h('p', { className: 'dsl-dialog-body' }, t('panel.errorTitle')),
          h('p', { className: 'dsl-hint' }, t('panel.errorBody')),
          h('button', { type: 'button', className: 'dsl-btn', onClick: retry }, t('panel.retry')))
      } else if (detail.tree !== null) {
        var tree = detail.tree
        var groups = Array.isArray(tree.groups) ? tree.groups : []
        detailBody = h('div', null,
          narrow
            ? h('button', { type: 'button', className: 'dsl-back', onClick: goBack }, '\u2039 ' + t('panel.back'))
            : null,
          h('div', { className: 'dsl-detail-head' },
            h('h2', { className: 'dsl-detail-heading', tabIndex: -1 }, currentLead.lead.title || (t('panel.sessionFallback') + ' ' + String(selected).slice(0, 8))),
            h('span', { className: 'dsl-caption' }, currentLead.project.title || currentLead.project.path || ''),
            h('span', { className: 'dsl-caption' }, t('panel.queueLength') + ' ' + String(tree.queue_length || 0))
          ),
          tree.truncated === true ? h('p', { className: 'dsl-hint' }, t('panel.truncated')) : null,
          groups.length === 0
            ? h('p', { className: 'dsl-muted' }, t('panel.noDelegations'))
            : h('div', null, groups.map(function (group) {
              return h('section', { key: group.id, className: 'dsl-group', 'aria-label': t('group.' + group.id) },
                h('h3', { className: 'dsl-group-head' },
                  h('span', null, t('group.' + group.id)),
                  h('span', { className: 'dsl-group-count' }, String(group.total))
                ),
                group.items.map(function (item) {
                  return h(DetailRow, {
                    key: item.delegation_id,
                    item: item,
                    treeId: selected,
                    expanded: expanded[item.delegation_id] === true,
                    onToggle: function () { toggleRow(item) },
                    onCancel: function () { cancelItem(item) },
                    onStop: function () { setPanel(nextPanelState(panelStateRef.current, { type: 'dialog', dialog: { kind: 'stop', item: item } })) },
                    onOpenSession: function () { openSession(item) },
                    busyKey: busyKey,
                    rowError: rowErrors[item.delegation_id],
                    t: t,
                  })
                })
              )
            })),
          Array.isArray(tree.external) && tree.external.length > 0
            ? h('section', { className: 'dsl-group', 'aria-label': t('group.external') },
              h('h3', { className: 'dsl-group-head' }, h('span', null, t('group.external')), h('span', { className: 'dsl-group-count' }, String(tree.external.length))),
              h('p', { className: 'dsl-hint' }, t('panel.externalNote')),
              tree.external.map(function (entry) {
                return h('div', { key: entry.session_id, className: 'dsl-row' },
                  h('div', { className: 'dsl-row-line' },
                    h('span', { className: 'dsl-badge' }, t('row.externalOnly')),
                    h('span', { className: 'dsl-mono' }, entry.session_id),
                    entry.member_name ? h('span', { className: 'dsl-muted' }, entry.member_name) : null
                  ))
              }))
            : null,
          h('p', { className: 'dsl-hint', style: { marginTop: '12px' } }, t('action.leadOnly'))
        )
      } else {
        detailBody = h('div', { className: 'dsl-empty' }, h('p', { className: 'dsl-muted' }, t('panel.noDelegations')))
      }

      var detailPane = h('div', { className: 'dsl-detail-pane', 'data-dsl-pane': 'detail', hidden: narrow && selected === null }, detailBody)

      var dialogNode = null
      if (dialog !== null && dialog.kind === 'stop' && dialog.item) {
        dialogNode = h(Dialog, {
          title: t('action.stopTitle'),
          body: t('action.stopBody') + ' (' + (dialog.item.execution_id || '') + ')',
          confirmLabel: t('action.stopConfirm'),
          cancelLabel: t('common.cancel'),
          danger: true,
          onConfirm: confirmStop,
          onClose: function () { setPanel(nextPanelState(panelStateRef.current, { type: 'dialog', dialog: null })) },
          t: t,
        })
      } else if (dialog !== null) {
        dialogNode = h(Dialog, {
          title: t('common.confirm'),
          body: String(dialog.message || ''),
          confirmLabel: t('common.confirm'),
          onConfirm: function () { setPanel(nextPanelState(panelStateRef.current, { type: 'dialog', dialog: null })) },
          onClose: function () { setPanel(nextPanelState(panelStateRef.current, { type: 'dialog', dialog: null })) },
          t: t,
        })
      }

      return h('div', { className: 'dsl-root dsl-panel', 'data-narrow': narrow ? 'true' : 'false' },
        header,
        state.overview !== null && state.overview.degraded === true ? h('div', { className: 'dsl-banner', role: 'status' }, t('notice.DEGRADED')) : null,
        state.overview !== null && state.error !== null
          ? h(ErrorBanner, { text: t('panel.errorTitle'), onRetry: retry, t: t })
          : null,
        noticeBlock,
        h('p', { className: 'dsl-visually-hidden', role: 'status', 'aria-live': 'polite' }, announcementRef.current),
        h('div', { className: 'dsl-body' }, listPane, detailPane),
        dialogNode
      )
    }

    // ---- settings page -----------------------------------------------------

    function FieldInput({ field, value, error, onChange, t, disabled, inputRef }) {
      var label = t('settings.field.' + field.key)
      var help = t('settings.help.' + field.key)
      var describedBy = 'dsl-' + field.key + '-help' + (error ? ' dsl-' + field.key + '-error' : '')
      if (field.kind === 'boolean') {
        return h('div', { className: 'dsl-field' },
          h('button', {
            type: 'button',
            role: 'switch',
            className: 'dsl-switch',
            'aria-checked': value === true,
            'aria-label': label,
            'aria-describedby': describedBy,
            disabled: disabled === true,
            onClick: function () { onChange(!(value === true)) },
          },
          h('span', { className: 'dsl-switch-track', 'aria-hidden': 'true' }, h('span', { className: 'dsl-switch-thumb' })),
          h('span', null, label)),
          h('p', { className: 'dsl-hint', id: 'dsl-' + field.key + '-help' }, help),
          error ? h('p', { className: 'dsl-inline-error', id: 'dsl-' + field.key + '-error', role: 'alert' }, t(error)) : null
        )
      }
      return h('div', { className: 'dsl-field' },
        h('label', { className: 'dsl-field-label', htmlFor: 'dsl-' + field.key }, label),
        h('input', {
          id: 'dsl-' + field.key,
          ref: inputRef,
          type: 'text',
          inputMode: 'numeric',
          className: 'dsl-input dsl-mono',
          value: typeof value === 'boolean' ? String(value) : (value === undefined || value === null ? '' : value),
          'aria-invalid': error ? 'true' : undefined,
          'aria-describedby': describedBy,
          disabled: disabled === true,
          onChange: function (event) { onChange(event.target.value) },
        }),
        h('p', { className: 'dsl-hint', id: 'dsl-' + field.key + '-help' }, help),
        error ? h('p', { className: 'dsl-inline-error', id: 'dsl-' + field.key + '-error', role: 'alert' }, t(error)) : null
      )
    }

    function TrustDialog({ entry, t, onClose, onApprove, busy, errorText, changed, onReviewAgain }) {
      var dialogRef = React.useRef(null)
      useDialogLayer(true, onClose, dialogRef)
      var cfg = entry.config || {}
      var diffLines = describeTrustChange(entry.change, t)
      return h('div', { className: 'dsl-dialog-mask', role: 'presentation', onMouseDown: function (event) { if (event.target === event.currentTarget) onClose() } },
        h('div', { className: 'dsl-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'dsl-trust-title', ref: dialogRef },
          h('h2', { className: 'dsl-dialog-title', id: 'dsl-trust-title' }, t('settings.trust.confirmTitle') + ' ' + entry.name),
          h('p', { className: 'dsl-dialog-body' }, t('settings.trust.confirmIntro')),
          h('div', { className: 'dsl-detail-grid' },
            h('span', { className: 'dsl-caption' }, t('settings.trust.section.source')),
            h('span', { className: 'dsl-muted' }, t('settings.trust.source.' + entry.source) + ' · ' + (entry.fingerprint || '')),
            h('span', { className: 'dsl-caption' }, t('settings.trust.config.tools')),
            h('span', { className: 'dsl-muted' }, listText(cfg.tools && cfg.tools.mode === 'inherit' ? 'inherit' : (cfg.tools ? cfg.tools.names : null), t)),
            h('span', { className: 'dsl-caption' }, t('settings.trust.config.skills')),
            h('span', { className: 'dsl-muted' }, listText(cfg.skills && cfg.skills.mode === 'inherit' ? 'inherit' : (cfg.skills ? cfg.skills.names : null), t)),
            h('span', { className: 'dsl-caption' }, t('settings.trust.config.preload')),
            h('span', { className: 'dsl-muted' }, listText(cfg.preload_skills, t)),
            h('span', { className: 'dsl-caption' }, t('settings.trust.config.model')),
            h('span', { className: 'dsl-muted' }, cfg.model === null || cfg.model === undefined ? t('settings.trust.none') : String(cfg.model)),
            h('span', { className: 'dsl-caption' }, t('settings.trust.config.thinking')),
            h('span', { className: 'dsl-muted' }, cfg.thinking === null || cfg.thinking === undefined ? t('settings.trust.none') : String(cfg.thinking)),
            h('span', { className: 'dsl-caption' }, t('settings.trust.config.maxSteps')),
            h('span', { className: 'dsl-muted' }, cfg.max_steps === null || cfg.max_steps === undefined ? t('settings.trust.none') : String(cfg.max_steps))
          ),
          diffLines.length > 0
            ? h('div', null,
              h('p', { className: 'dsl-caption' }, t('settings.trust.section.diff')),
              h('ul', { className: 'dsl-muted' }, diffLines.map(function (line, index) { return h('li', { key: index }, line) })))
            : h('p', { className: 'dsl-hint' }, t('settings.trust.noDiff')),
          entry.body ? h('pre', { className: 'dsl-pre dsl-mono' }, entry.body) : h('p', { className: 'dsl-hint' }, t('settings.trust.bodyEmpty')),
          entry.body_truncated === true ? h('p', { className: 'dsl-hint' }, t('settings.trust.bodyTruncated')) : null,
          h('p', { className: 'dsl-hint' }, t('settings.trust.reviewReadOnly')),
          changed === true ? h('p', { className: 'dsl-inline-error', role: 'alert' }, t('settings.trust.changed')) : null,
          errorText ? h('p', { className: 'dsl-inline-error', role: 'alert' }, errorText) : null,
          h('div', { className: 'dsl-dialog-actions' },
            h('button', { type: 'button', className: 'dsl-btn', onClick: onClose }, t('common.cancel')),
            changed === true ? h('button', { type: 'button', className: 'dsl-btn', onClick: onReviewAgain }, t('settings.trust.reviewAgain')) : null,
            h('button', { type: 'button', className: 'dsl-btn dsl-btn-primary', disabled: busy === true || changed === true, onClick: onApprove }, t('settings.trust.confirm'))
          )
        )
      )
    }

    function SettingsRoot(props) {
      var t = typeof props.t === 'function' ? props.t : function (key) { return key }
      var api = props.dslApi || {}

      var dataRef = React.useRef({ status: 'loading', payload: null, error: null })
      var draftRef = React.useRef(null)
      var errorsRef = React.useRef({})
      var noticeRef = React.useRef(null)
      var busyRef = React.useRef(false)
      var dialogRef = React.useRef(null)
      var trustBaselineRef = React.useRef(null)
      var errorTextRef = React.useRef(null)
      var projectRef = React.useRef(null)
      var mountedRef = React.useRef(true)
      var forceRef = React.useState(0)
      var rerender = forceRef[1]
      var bump = function () { if (mountedRef.current) rerender(function (value) { return value + 1 }) }

      var data = dataRef.current
      var draft = draftRef.current
      var errors = errorsRef.current
      var busy = busyRef.current
      var dialog = dialogRef.current
      var projectId = projectRef.current

      function ensureDraft(payload) {
        if (!payload || !payload.settings) return
        if (draftRef.current === null || draftRef.current.revision !== payload.settings.revision && draftRef.current.dirty !== true) {
          draftRef.current = draftFromSettings(payload.settings)
        }
      }

      function load() {
        if (typeof api.state !== 'function') return Promise.resolve()
        var params = {}
        if (projectRef.current) params.project = projectRef.current
        else params.roles = '1'
        var requestProject = projectRef.current
        return api.state(params).then(function (result) {
          if (!mountedRef.current) return
          if (!result.ok) {
            dataRef.current = Object.assign({}, dataRef.current, { status: dataRef.current.payload === null ? 'error' : dataRef.current.status, error: result.error || { code: 'FAILED' } })
            bump()
            return
          }
          dataRef.current = { status: 'ready', payload: result.payload, error: null }
          var projects = Array.isArray(result.payload.projects) ? result.payload.projects : []
          if (requestProject === null && projects.length > 0) {
            projectRef.current = projects[0].path || null
            if (projectRef.current !== null) {
              bump()
              load()
              return
            }
          }
          ensureDraft(result.payload)
          bump()
        }).catch(function () {
          if (!mountedRef.current) return
          dataRef.current = Object.assign({}, dataRef.current, { error: { code: 'NETWORK' } })
          bump()
        })
      }

      React.useEffect(function () {
        mountedRef.current = true
        load()
        return function () { mountedRef.current = false }
      }, [])

      function save() {
        var payload = dataRef.current.payload
        if (!payload || !payload.settings || busyRef.current) return
        var checked = validateDraft(payload.settings, draftRef.current)
        errorsRef.current = checked.errors
        if (!checked.ok) {
          noticeRef.current = 'settings.error.invalid'
          bump()
          return
        }
        var patch = {}
        var built = buildPatch(payload.settings, draftRef.current)
        for (var key in built) {
          if (!Object.prototype.hasOwnProperty.call(built, key)) continue
          patch[key] = built[key]
        }
        if (Object.keys(patch).length === 0) {
          noticeRef.current = 'settings.saved'
          bump()
          return
        }
        busyRef.current = true
        noticeRef.current = null
        bump()
        api.action({ action: 'update_settings', values: patch, revision: draftRef.current.revision }).then(function (result) {
          busyRef.current = false
          if (!mountedRef.current) return
          var folded = settingsAfterSave(draftRef.current, result)
          draftRef.current = folded
          if (result.ok !== true && result.error && result.error.code === 'INVALID_SETTINGS') {
            noticeRef.current = 'settings.error.invalid'
            if (result.payload && result.payload.settings) {
              // Keep the draft; validation stays the user's to fix.
              errorsRef.current = errorsRef.current || {}
            }
          } else {
            errorsRef.current = {}
            noticeRef.current = folded.notice || null
          }
          bump()
          if (result.ok === true || (result.error && result.error.code === 'SETTINGS_CONFLICT')) load()
        }, function () {
          busyRef.current = false
          if (!mountedRef.current) return
          noticeRef.current = 'settings.failed'
          bump()
        })
      }

      function openTrustDialog(entry) {
        trustBaselineRef.current = entry.fingerprint || null
        errorTextRef.current = null
        dialogRef.current = { kind: 'trust', entry: entry }
        bump()
      }

      function currentEntryFor(entry) {
        var payload = dataRef.current.payload
        var roles = payload && payload.roles && Array.isArray(payload.roles.entries) ? payload.roles.entries : []
        for (var index = 0; index < roles.length; index++) {
          if (roles[index].name === entry.name && roles[index].source === entry.source) return roles[index]
        }
        return null
      }

      function approveTrust() {
        var active = dialogRef.current
        if (!active || active.kind !== 'trust') return
        var payload = dataRef.current.payload
        var baseFingerprint = trustBaselineRef.current
        var current = currentEntryFor(active.entry)
        if (current === null || baseFingerprint === null || current.fingerprint !== baseFingerprint) {
          // The definition changed after review: never approve a version the
          // user did not see.
          dialogRef.current = { kind: 'trust', entry: current || active.entry, changed: true }
          bump()
          return
        }
        busyRef.current = true
        bump()
        var body = { action: 'approve_role_trust', role_name: current.name, fingerprint: current.fingerprint }
        if (projectRef.current) body.project_id = projectRef.current
        else if (payload && payload.tree) body.tree_id = payload.tree.tree_id
        api.action(body).then(function (result) {
          busyRef.current = false
          if (!mountedRef.current) return
          if (result.ok) {
            dialogRef.current = null
            trustBaselineRef.current = null
            errorTextRef.current = null
            noticeRef.current = 'settings.trust.approved'
          } else {
            errorTextRef.current = t('settings.trust.approveFailed')
            if (result.error && result.error.code === 'TRUST_STALE') dialogRef.current = { kind: 'trust', entry: current, changed: true }
            else dialogRef.current = { kind: 'trust', entry: current, errorText: errorTextRef.current }
          }
          bump()
          load()
        }, function () {
          busyRef.current = false
          if (!mountedRef.current) return
          dialogRef.current = { kind: 'trust', entry: current, errorText: t('settings.trust.approveFailed') }
          bump()
        })
      }

      function revokeTrust(entry) {
        errorTextRef.current = null
        dialogRef.current = { kind: 'revoke-trust', entry: entry }
        bump()
      }

      function confirmRevokeTrust() {
        var active = dialogRef.current
        if (!active || active.kind !== 'revoke-trust') return
        busyRef.current = true
        bump()
        var body = { action: 'revoke_role_trust', role_name: active.entry.name }
        if (projectRef.current) body.project_id = projectRef.current
        api.action(body).then(function (result) {
          busyRef.current = false
          if (!mountedRef.current) return
          dialogRef.current = null
          noticeRef.current = result.ok ? 'settings.trust.revoked' : 'settings.trust.approveFailed'
          bump()
          load()
        }, function () {
          busyRef.current = false
          if (!mountedRef.current) return
          dialogRef.current = null
          noticeRef.current = 'settings.trust.approveFailed'
          bump()
        })
      }

      function openCleanupDialog(kind) {
        errorTextRef.current = null
        dialogRef.current = { kind: 'cleanup', cleanupKind: kind }
        bump()
      }

      function confirmCleanup() {
        var active = dialogRef.current
        if (!active || active.kind !== 'cleanup') return
        busyRef.current = true
        bump()
        var body = { action: 'cleanup', kind: active.cleanupKind, confirmed: true }
        if (projectRef.current) body.project_id = projectRef.current
        api.action(body).then(function (result) {
          busyRef.current = false
          if (!mountedRef.current) return
          dialogRef.current = null
          noticeRef.current = result.ok ? 'settings.cleanup.done' : 'settings.cleanup.failed'
          bump()
          load()
        }, function () {
          busyRef.current = false
          if (!mountedRef.current) return
          dialogRef.current = null
          noticeRef.current = 'settings.cleanup.failed'
          bump()
        })
      }

      function setField(key, value) {
        if (!draftRef.current) return
        var next = Object.assign({}, draftRef.current, {
          values: Object.assign({}, draftRef.current.values, { [key]: value }),
          dirty: true,
        })
        draftRef.current = next
        var settings = dataRef.current.payload ? dataRef.current.payload.settings : null
        var field = fieldByKey(settings, key)
        var error = validateField(field, value)
        var nextErrors = Object.assign({}, errorsRef.current)
        if (error === null) delete nextErrors[key]
        else nextErrors[key] = error
        errorsRef.current = nextErrors
        noticeRef.current = null
        bump()
      }

      function selectProject(path) {
        projectRef.current = path
        dataRef.current = { status: 'loading', payload: dataRef.current.payload, error: null }
        draftRef.current = null
        bump()
        load()
      }

      var payload = data.payload
      var settings = payload ? payload.settings : null
      var projects = payload ? payload.projects : []
      var rolesBlock = payload ? payload.roles : null
      var cleanup = payload ? payload.cleanup : null
      var readOnly = settings === null || settings.writable !== true
      var noticeKey = noticeRef.current

      var header = h('div', { className: 'dsl-header' },
        h('h1', { className: 'dsl-title' }, t('settings.title')),
        h('button', { type: 'button', className: 'dsl-btn dsl-btn-compact', onClick: load }, t('settings.retry'))
      )

      if (data.status === 'loading' && payload === null) {
        return h('div', { className: 'dsl-root dsl-settings-root' }, header, h('p', { className: 'dsl-settings dsl-muted' }, t('settings.loading')))
      }
      if (payload === null) {
        return h('div', { className: 'dsl-root dsl-settings-root' }, header,
          h('div', { className: 'dsl-settings' },
            h(ErrorBanner, { text: t('settings.errorTitle'), onRetry: load, t: t })
          ))
      }

      var projectSelect = projects.length <= 1 ? null : h('div', { className: 'dsl-field' },
        h('label', { className: 'dsl-field-label', htmlFor: 'dsl-project-select' }, t('settings.project')),
        h('select', {
          id: 'dsl-project-select',
          className: 'dsl-input',
          value: projectRef.current || '',
          onChange: function (event) { selectProject(event.target.value) },
        }, projects.map(function (project) {
          return h('option', { key: project.id || project.path || 'p', value: project.path || '' }, project.title || project.path || t('settings.project.none'))
        }))
      )

      var noticeLine = noticeKey === null ? null : h('p', { className: 'dsl-hint', role: 'status', 'aria-live': 'polite' }, t(noticeKey))

      var sections = []
      if (settings !== null) {
        var fields = Array.isArray(settings.fields) ? settings.fields : []
        var byGroup = function (group) { return fields.filter(function (field) { return field.group === group }) }
        sections.push(h('section', { key: 'retention', className: 'dsl-section', 'aria-label': t('settings.section.retention') },
          h('h2', { className: 'dsl-section-title' }, t('settings.section.retention')),
          h('div', { className: 'dsl-fields' }, byGroup('retention').map(function (field) {
            return h(FieldInput, { key: field.key, field: field, value: draft && draft.values ? draft.values[field.key] : '', error: errors[field.key], onChange: function (value) { setField(field.key, value) }, t: t, disabled: readOnly })
          })),
          h('p', { className: 'dsl-hint' }, t('settings.help.retention_min_lead_steps'))
        ))
        sections.push(h('section', { key: 'queue', className: 'dsl-section', 'aria-label': t('settings.section.queue') },
          h('h2', { className: 'dsl-section-title' }, t('settings.section.queue')),
          h('p', { className: 'dsl-hint' }, t('settings.queue.nativeNote')),
          h('div', { className: 'dsl-fields' }, byGroup('queue').map(function (field) {
            return h(FieldInput, { key: field.key, field: field, value: draft && draft.values ? draft.values[field.key] : '', error: errors[field.key], onChange: function (value) { setField(field.key, value) }, t: t, disabled: readOnly })
          }))
        ))
        sections.push(h('section', { key: 'watchdog', className: 'dsl-section', 'aria-label': t('settings.section.watchdog') },
          h('h2', { className: 'dsl-section-title' }, t('settings.section.watchdog')),
          h('p', { className: 'dsl-hint' }, t('settings.autoStop.note')),
          h('div', { className: 'dsl-fields' }, byGroup('watchdog').map(function (field) {
            return h(FieldInput, { key: field.key, field: field, value: draft && draft.values ? draft.values[field.key] : '', error: errors[field.key], onChange: function (value) { setField(field.key, value) }, t: t, disabled: readOnly })
          }))
        ))
        sections.push(h('div', { key: 'save', className: 'dsl-actions-row' },
          h('button', { type: 'button', className: 'dsl-btn dsl-btn-primary', disabled: readOnly || busy === true || draft === null, onClick: save }, busy === true ? t('settings.saving') : t('settings.save')),
          readOnly ? h('span', { className: 'dsl-hint' }, t('settings.readOnly')) : null
        ))
      }

      // Roles and trust: read-only catalog, approval only for the reviewed version.
      if (rolesBlock !== null && rolesBlock !== undefined) {
        var entries = rolesBlock.available === true && Array.isArray(rolesBlock.entries) ? rolesBlock.entries : []
        sections.push(h('section', { key: 'trust', className: 'dsl-section', 'aria-label': t('settings.section.trust') },
          h('h2', { className: 'dsl-section-title' }, t('settings.section.trust')),
          h('p', { className: 'dsl-hint' }, t('settings.trust.description')),
          rolesBlock.available !== true
            ? h('p', { className: 'dsl-hint' }, t('settings.trust.notAvailable'))
            : entries.length === 0
              ? h('p', { className: 'dsl-hint' }, t('settings.trust.empty'))
              : entries.map(function (entry) {
                var trustState = 'settings.trust.state.' + (entry.trust || 'unknown')
                var isProject = entry.source === 'project'
                var canApprove = isProject && (entry.trust === 'untrusted' || entry.trust === 'stale')
                var canRevoke = isProject && entry.trust === 'trusted'
                return h('div', { key: entry.name + ':' + entry.source, className: 'dsl-role', 'data-role': entry.name },
                  h('div', { className: 'dsl-role-head' },
                    h('span', { className: 'dsl-role-name' }, entry.name),
                    h('span', { className: 'dsl-badge' }, t('settings.trust.source.' + entry.source)),
                    h('span', { className: 'dsl-badge' }, t(trustState)),
                    entry.effective === true ? h('span', { className: 'dsl-badge' }, t('settings.trust.effective')) : h('span', { className: 'dsl-badge' }, t('settings.trust.inactive'))
                  ),
                  entry.description ? h('p', { className: 'dsl-muted' }, entry.description) : null,
                  entry.diagnostic ? h('p', { className: 'dsl-inline-error' }, entry.diagnostic) : null,
                  h('div', { className: 'dsl-actions-row' },
                    canApprove
                      ? h('button', { type: 'button', className: 'dsl-btn dsl-btn-compact', onClick: function () { openTrustDialog(entry) } }, t('settings.trust.review'))
                      : null,
                    canRevoke
                      ? h('button', { type: 'button', className: 'dsl-btn dsl-btn-compact', onClick: function () { revokeTrust(entry) } }, t('settings.trust.revoke'))
                      : null
                  )
                )
              })
        ))
      }

      // Cleanup: separate confirmations, project-scoped, blocked reasons shown.
      if (cleanup !== null && cleanup !== undefined) {
        var blocked = Array.isArray(cleanup.blocked) ? cleanup.blocked : []
        var actions = cleanup.actions || {}
        var cleanupAvailable = cleanup.available === true
        var cleanupScope = cleanup.scope || {}
        var cleanupScopeText = cleanupScope.project_title || cleanupScope.project_id || ''
        sections.push(h('section', { key: 'cleanup', className: 'dsl-section', 'aria-label': t('settings.section.cleanup') },
          h('h2', { className: 'dsl-section-title' }, t('settings.section.cleanup')),
          h('p', { className: 'dsl-hint' }, t('settings.cleanup.description')),
          cleanupAvailable
            ? h('p', { className: 'dsl-hint', 'data-cleanup-scope': cleanupScope.project_id || '' }, t('settings.cleanup.scope') + ': ' + cleanupScopeText)
            : null,
          h('p', { className: 'dsl-hint' }, cleanupAvailable ? t('settings.cleanup.scopeNote') : t('settings.cleanup.unavailable')),
          blocked.length === 0
            ? null
            : h('div', { className: 'dsl-blocked', role: 'status' },
              h('strong', null, t('settings.cleanup.blockedTitle')),
              blocked.map(function (item) {
                return h('span', { key: item.reason }, t('settings.cleanup.blocked.' + item.reason) + (item.count ? ' (' + item.count + ')' : ''))
              })),
          h('div', { className: 'dsl-actions-row' },
            h('button', {
              type: 'button',
              className: 'dsl-btn dsl-btn-compact',
              disabled: busy === true || cleanupAvailable !== true || !(actions.ended && actions.ended.allowed === true),
              onClick: function () { openCleanupDialog('ended') },
            }, t('settings.cleanup.ended') + (actions.ended ? ' (' + actions.ended.count + ')' : '')),
            h('button', {
              type: 'button',
              className: 'dsl-btn dsl-btn-compact',
              disabled: busy === true || cleanupAvailable !== true || !(actions.trust && actions.trust.allowed === true),
              onClick: function () { openCleanupDialog('trust') },
            }, t('settings.cleanup.trust') + (actions.trust ? ' (' + actions.trust.count + ')' : '')),
            h('button', {
              type: 'button',
              className: 'dsl-btn dsl-btn-compact',
              disabled: busy === true || cleanupAvailable !== true || cleanup.eligible !== true,
              onClick: function () { openCleanupDialog('all') },
            }, t('settings.cleanup.all') + (actions.all ? ' (' + actions.all.count + ')' : ''))
          ),
          h('p', { className: 'dsl-hint' }, t('settings.cleanup.preserved'))
        ))
      }

      var settingsDialog = null
      if (dialog !== null && dialog.kind === 'trust') {
        var entryNow = currentEntryFor(dialog.entry) || dialog.entry
        var changed = dialog.changed === true || (trustBaselineRef.current !== null && entryNow.fingerprint !== trustBaselineRef.current)
        settingsDialog = h(TrustDialog, {
          entry: entryNow,
          t: t,
          busy: busy === true,
          changed: changed === true,
          errorText: dialog.errorText || null,
          onReviewAgain: function () {
            trustBaselineRef.current = entryNow.fingerprint || null
            dialogRef.current = { kind: 'trust', entry: entryNow }
            bump()
          },
          onApprove: approveTrust,
          onClose: function () { dialogRef.current = null; trustBaselineRef.current = null; bump() },
        })
      } else if (dialog !== null && dialog.kind === 'revoke-trust') {
        settingsDialog = h(Dialog, {
          title: t('settings.trust.revokeTitle'),
          body: t('settings.trust.revokeIntro') + ' ' + dialog.entry.name,
          confirmLabel: t('settings.trust.revoke'),
          danger: true,
          busy: busy === true,
          onConfirm: confirmRevokeTrust,
          onClose: function () { dialogRef.current = null; bump() },
          t: t,
        })
      } else if (dialog !== null && dialog.kind === 'cleanup') {
        var titleKey = dialog.cleanupKind === 'all' ? 'settings.cleanup.confirmAllTitle' : dialog.cleanupKind === 'trust' ? 'settings.cleanup.confirmTrustTitle' : 'settings.cleanup.confirmEndedTitle'
        var bodyKey = dialog.cleanupKind === 'all' ? 'settings.cleanup.confirmAllBody' : dialog.cleanupKind === 'trust' ? 'settings.cleanup.confirmTrustBody' : 'settings.cleanup.confirmEndedBody'
        settingsDialog = h(Dialog, {
          title: t(titleKey),
          body: t(bodyKey) + ' ' + t('settings.cleanup.preserved'),
          confirmLabel: t('settings.cleanup.confirmButton'),
          danger: true,
          busy: busy === true,
          onConfirm: confirmCleanup,
          onClose: function () { dialogRef.current = null; bump() },
          t: t,
        })
      }

      return h('div', { className: 'dsl-root dsl-settings-root' },
        header,
        payload.degraded === true ? h('div', { className: 'dsl-banner', role: 'status' }, t('notice.DEGRADED')) : null,
        payload.notices && payload.notices.length > 0
          ? h('div', { className: 'dsl-notices', role: 'status' }, payload.notices.map(function (notice) {
            return h('div', { key: notice.code, className: 'dsl-banner', 'data-notice': notice.code }, noticeText(notice, t))
          }))
          : null,
        h('p', { className: 'dsl-visually-hidden', role: 'status', 'aria-live': 'polite' }, noticeKey === null ? '' : t(noticeKey)),
        h('div', { className: 'dsl-settings' },
          projectSelect,
          noticeLine,
          sections,
          h('button', { type: 'button', className: 'dsl-btn dsl-btn-compact', onClick: function () { load() } }, t('settings.cleanup.refresh'))
        ),
        settingsDialog
      )
    }

    // ---- plugin entry ------------------------------------------------------

    var inject = ['slots', 'locale', 'uiResponsive']

    function apply(ctx) {
      if (ctx === null || ctx === undefined) return
      ctx.effect(function () { return ctx.locale.register(NS, { zh: zh, en: en }) }, 'subagent-lite: dictionaries')
      ctx.effect(injectStyles, 'subagent-lite: styles')
      var t = ctx.locale.bind(NS)
      var api = {
        state: function (params, signal) { return fetchState(params, signal) },
        action: function (body) { return postAction(body) },
        openSession: function (sessionId) { return openNativeSession(ctx, sessionId) },
      }
      ctx.slots.inject('sidebar.panellist', function () {
        return ctx.slots.register({
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: 30,
          label: function () { return t('panel.title') },
          locale: NS,
        }, PanelIcon)
      })
      ctx.slots.inject('main', function () {
        return ctx.slots.register({
          name: 'main',
          key: PANEL_ID,
          locale: NS,
          inject: function () { return { dslApi: api } },
        }, PanelRoot)
      })
      ctx.slots.inject('settings.section', function () {
        return ctx.slots.register({
          name: 'settings.section',
          id: PANEL_ID,
          order: 100,
          label: function () { return t('settings.title') },
          locale: NS,
          inject: function () { return { dslApi: api } },
        }, SettingsRoot)
      })
      ctx.slots.inject('settings.section.icon', function () {
        return ctx.slots.register({
          name: 'settings.section.icon',
          id: PANEL_ID,
          order: 100,
        }, SettingsIcon)
      })
    }

    var module = { exports: {} }
    module.exports.apply = apply
    module.exports.inject = inject
    module.exports.uiModel = uiModel
    module.exports.__ids = {
      NS: NS,
      PANEL_ID: PANEL_ID,
      STATE_ROUTE: STATE_ROUTE,
      ACTION_ROUTE: ACTION_ROUTE,
      GROUP_ORDER: GROUP_ORDER,
      POLL_MS: POLL_MS,
      NARROW_QUERY: NARROW_QUERY,
    }
    module.exports.__dict = { zh: zh, en: en }
    module.exports.__styleText = STYLE_TEXT
    return module.exports
  },
})
