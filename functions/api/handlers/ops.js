'use strict'

/**
 * 运营自检与用户角色管理 handler 组（薄 handler，自 functions/api/index.js 抽出）：
 * 系统运行状态（ops.status，逐表计数/一致性提醒/最近审计与 AI 调用，只读）、
 * 用户角色设置（user.setRole，仅管理员、最后管理员防降级）。
 *
 * 本模块只编排只读统计/审计与角色写回；角色策略纯逻辑在
 * shared/backend/identity/policy.js 与 modules/identity；依赖由入口在加载时注入
 * （DB 原语、鉴权、审计），模块自身不持有连接或密钥。action 名、返回信封与错误码不变。
 */
const OPS_TABLES = Object.freeze([
  'papers',
  'questions',
  'rubrics',
  'assignments',
  'submissions',
  'reviews',
  'classes',
  'students',
  'users',
  'submission_pages',
  'submission_events',
  'class_members',
  'audit_logs',
  'ai_usage',
  'ai_reports'
])

function createOpsHandlers(deps) {
  const {
    APP_VERSION,
    MAX_LIMIT,
    ROLES,
    ROLE_WHITELIST,
    asArray,
    asString,
    countRows,
    draftIsPending,
    fail,
    getById,
    hasAnyAdmin,
    isPlainObject,
    isPurgedRubricRow,
    nowIso,
    ok,
    query,
    queryAll,
    rdb,
    requireAdmin,
    requireIdentity,
    storedRole,
    tableOf,
    writeAudit
  } = deps || {}

function summarizeAuditDetail(detail) {
  if (!isPlainObject(detail)) return ''
  const keys = Object.keys(detail).slice(0, 8)
  return keys
    .map(function (key) {
      const value = detail[key]
      if (value === null || value === undefined) return ''
      if (typeof value === 'object') return key + '=…'
      const text = asString(value, '').replace(/\s+/g, ' ').trim()
      return text ? key + '=' + text.slice(0, 40) : ''
    })
    .filter(Boolean)
    .join(' ')
    .slice(0, 240)
}

async function handleOpsStatus() {
  await requireAdmin()

  // 1. 各表行数（逐表 catch：单表失败不影响其它表，也说明连通性）
  const tables = {}
  const tableErrors = []
  for (let i = 0; i < OPS_TABLES.length; i += 1) {
    const name = OPS_TABLES[i]
    try {
      tables[name] = await countRows(name)
    } catch (error) {
      tables[name] = null
      tableErrors.push({
        table: name,
        code: (error && error.code) || 'DB_ERROR',
        message: (error && error.message) || String(error)
      })
    }
  }

  // 2. 最近写操作审计
  let recentAudits = []
  try {
    const rows = await query('audit_logs', function (q) {
      return q.order('created_at', { ascending: false }).limit(30)
    })
    recentAudits = rows.map(function (row) {
      const data = isPlainObject(row.data) ? row.data : {}
      return {
        id: row.id,
        action: asString(data.action, ''),
        actor_uid: asString(data.actor_uid, ''),
        at: asString(data.created_at, '') || asString(row.created_at, ''),
        summary: summarizeAuditDetail(data.detail)
      }
    })
  } catch (error) {
    tableErrors.push({
      table: 'audit_logs',
      code: (error && error.code) || 'DB_ERROR',
      message: (error && error.message) || String(error)
    })
  }

  // 3. 最近 AI 调用
  let recentAi = []
  try {
    const rows = await query('ai_usage', function (q) {
      return q.order('created_at', { ascending: false }).limit(15)
    })
    recentAi = rows.map(function (row) {
      const data = isPlainObject(row.data) ? row.data : {}
      const usage = isPlainObject(data.usage) ? data.usage : {}
      return {
        id: row.id,
        at: asString(data.created_at, '') || asString(row.created_at, ''),
        submission_id: asString(data.submission_id, ''),
        rubric_id: asString(data.rubric_id, ''),
        outcome: asString(data.outcome, ''),
        model: asString(data.model, ''),
        elapsed_ms: data.elapsed_ms === undefined || data.elapsed_ms === null ? null : Number(data.elapsed_ms),
        total_tokens: usage.total_tokens === undefined ? null : Number(usage.total_tokens)
      }
    })
  } catch (error) {
    tableErrors.push({
      table: 'ai_usage',
      code: (error && error.code) || 'DB_ERROR',
      message: (error && error.message) || String(error)
    })
  }

  // 4. 数据一致性提醒（最多各取 200 行样本，超出标注 truncated）
  const issues = []
  let questionRows = []
  let paperRows = []
  let questionSampled = false
  let paperSampled = false
  try {
    questionRows = await query('questions', function (q) {
      return q.limit(MAX_LIMIT)
    })
    questionSampled = (tables.questions || 0) > questionRows.length
    paperRows = await query('papers', function (q) {
      return q.limit(MAX_LIMIT)
    })
    paperSampled = (tables.papers || 0) > paperRows.length

    const unbound = []
    const orphan = []
    const countByPaper = {}
    questionRows = questionRows.filter(function (row) {
      const d = isPlainObject(row.data) ? row.data : {}
      return d.is_deleted !== true
    })
    paperRows = paperRows.filter(function (row) {
      const d = isPlainObject(row.data) ? row.data : {}
      return d.is_deleted !== true
    })
    const paperIds = {}
    paperRows.forEach(function (row) {
      paperIds[row.id] = true
    })
    // 采分点记录存在性：核对「有 rubric_id 但版本缺失 / 对应版本不存在」的残缺绑定
    const rubricRecordIds = {}
    let rubricCheckAvailable = true
    try {
      const rubricRows = await queryAll('rubrics')
      rubricRows.forEach(function (row) {
        if (!isPurgedRubricRow(row)) rubricRecordIds[row.id] = true
      })
    } catch (error) {
      rubricCheckAvailable = false
      tableErrors.push({
        table: 'rubrics',
        code: (error && error.code) || 'DB_ERROR',
        message: (error && error.message) || String(error)
      })
    }
    questionRows.forEach(function (row) {
      const data = isPlainObject(row.data) ? row.data : {}
      const pid = asString(data.paper_id, '').trim()
      if (pid && countByPaper[pid] !== undefined) countByPaper[pid] += 1
      else if (pid) countByPaper[pid] = 1
      // 清洗导入未就绪的「待修改」草稿题不是正式未绑定题：不进 unbound/orphan 提醒
      if (draftIsPending(data)) return
      const rid = asString(data.rubric_id, '').trim()
      const rv = data.rubric_version
      const versionValid =
        rv !== undefined && rv !== null && rv !== '' && Number.isInteger(Number(rv)) && Number(rv) >= 1
      const bindingIncomplete =
        !rid ||
        !versionValid ||
        (rubricCheckAvailable && !rubricRecordIds[rid + '@v' + Number(rv)])
      if (bindingIncomplete) {
        unbound.push({
          id: row.id,
          paper_id: pid,
          question_no: asString(data.question_no, ''),
          title: asString(data.title, '').slice(0, 40),
          reason: !rid
            ? 'missing_rubric_id'
            : !versionValid
              ? 'missing_or_invalid_rubric_version'
              : 'rubric_version_not_found'
        })
      }
      if (pid && !paperIds[pid]) {
        orphan.push({ id: row.id, paper_id: pid, question_no: asString(data.question_no, '') })
      }
    })
    if (unbound.length) {
      issues.push({
        code: 'QUESTION_RUBRIC_UNBOUND',
        message: `有 ${unbound.length} 道题还没有绑定采分点（发布前必须绑定；样本${questionSampled ? '前 200 行' : ''}）`,
        samples: unbound.slice(0, 8)
      })
    }
    if (orphan.length) {
      issues.push({
        code: 'QUESTION_PAPER_NOT_FOUND',
        message: `有 ${orphan.length} 道题的 paper_id 在试卷表里找不到（孤题）`,
        samples: orphan.slice(0, 8)
      })
    }
    const emptyPapers = paperRows
      .filter(function (row) {
        const n = countByPaper[row.id] || 0
        return n === 0
      })
      .map(function (row) {
        const data = isPlainObject(row.data) ? row.data : {}
        return { id: row.id, title: asString(data.title, '').slice(0, 60) }
      })
    if (emptyPapers.length) {
      issues.push({
        code: 'PAPER_NO_QUESTIONS',
        message: `有 ${emptyPapers.length} 套试卷还没有题目`,
        samples: emptyPapers.slice(0, 8)
      })
    }
  } catch (error) {
    tableErrors.push({
      table: 'questions/papers',
      code: (error && error.code) || 'DB_ERROR',
      message: (error && error.message) || String(error)
    })
  }

  return ok({
    server_time: nowIso(),
    api_version: APP_VERSION,
    node_version: process.version,
    database: {
      ok: tableErrors.length === 0,
      tables: tables,
      table_errors: tableErrors
    },
    recent_audits: recentAudits,
    recent_ai: recentAi,
    integrity: {
      sampled: questionSampled || paperSampled,
      sample_size: { questions: questionRows.length, papers: paperRows.length },
      issues: issues
    }
  })
}

async function countAdmins() {
  // 在数据库侧按角色过滤，避免「只取前 200 行」把管理员截在样本之外
  const rows = await query('users', function (q) {
    return q.eq('data->>role', ROLES.ADMIN).limit(MAX_LIMIT)
  })
  return rows.filter(function (row) {
    const data = isPlainObject(row.data) ? row.data : {}
    return asString(data.role, '').trim() === ROLES.ADMIN
  }).length
}

async function handleUserSetRole(payload) {
  const actor = requireIdentity()
  const targetUid = asString(payload.uid, '').trim() || actor.uid
  const role = asString(payload.role, '').trim()

  if (ROLE_WHITELIST.indexOf(role) === -1) {
    return fail('BAD_ARGUMENT', '角色不合法', { role: role, allowed: ROLE_WHITELIST.slice() })
  }

  const actorRole = await storedRole(actor.uid)
  const adminExists = await hasAnyAdmin()

  const isSelf = targetUid === actor.uid
  const isAdmin = actorRole === ROLES.ADMIN
  const isBootstrap = !adminExists && isSelf

  if (!isAdmin && !isBootstrap) {
    return fail('FORBIDDEN', '无权修改角色', {
      caller_role: actorRole || '(未登记)',
      target_uid: targetUid,
      caller_uid: actor.uid,
      admin_exists: adminExists,
      hint: adminExists
        ? '系统里已有管理员，请联系管理员调整你的角色。'
        : '系统里没有管理员时，只允许给自己设定角色。'
    })
  }

  const existing = await getById('users', targetUid)
  const existingData = isPlainObject(existing && existing.data) ? existing.data : {}
  const fromRole = asString(existingData.role, '').trim()

  // 最后一个管理员降级：需要显式确认，但**允许**。
  //
  // 为什么改（原先一律拒绝）：这条保护过度保守，实际把「管理员切到学员端做验收」
  // 这条唯一可行的自测路径堵死了。而系统本来就有初始化通道——
  // 降级后 adminExists 变为 false，isBootstrap 条件重新成立，
  // 该用户可以立刻把自己设回管理员，因此**不是死锁**。
  //
  // 仍然拦默认操作：必须是本人明确点「确认降级」，
  // 避免误触后系统短暂处于「无管理员」状态（那段时间人人都能自我初始化）。
  if (fromRole === ROLES.ADMIN && role !== ROLES.ADMIN) {
    const adminCount = await countAdmins()

    const isLastAdmin = adminCount <= 1
    const confirmed = payload.confirm_self_demote === true

    if (isLastAdmin && !(isSelf && confirmed)) {
      return fail('LAST_ADMIN_PROTECTED', '这是最后一个管理员，降级需要确认', {
        target_uid: targetUid,
        current_role: fromRole,
        admin_count: adminCount,
        can_force: isSelf,
        recoverable: isSelf,
        hint: isSelf
          ? '降级后系统将暂时没有管理员，但「初始化通道」会重新打开：你可以在本页把自己设回管理员。确认请带上 confirm_self_demote。'
          : '请先把另一个人设为管理员，再降级当前管理员。'
      })
    }
  }

  const at = nowIso()
  const attempts = []
  let saved = null

  // 优先 upsert：既能建新行，也能改已有行，且不受 RLS SELECT 可见性的影响
  try {
    const result = await rdb()
      .from(tableOf('users'))
      .upsert(
        {
          id: targetUid,
          owner_id: targetUid,
          data: Object.assign({}, existingData, {
            role: role,
            role_assigned_by: actor.uid,
            role_assigned_at: at,
            revision: (Number(existingData.revision) || 1) + 1
          }),
          created_at: existing ? existing.created_at : at,
          updated_at: at
        },
        { onConflict: 'id' }
      )
      .select()

    const rows = asArray(result.data)
    attempts.push({
      strategy: 'upsert',
      error: result.error ? String(result.error.message || result.error) : null,
      rows: rows.length
    })
    if (!result.error && rows.length) saved = rows[0]
  } catch (error) {
    attempts.push({ strategy: 'upsert', thrown: (error && error.message) || String(error) })
  }

  // 兜底：upsert 未返回行时退化为 insert（仅当记录确实不存在才可能成功）
  if (!saved) {
    try {
      const result = await rdb()
        .from(tableOf('users'))
        .insert({
          id: targetUid,
          owner_id: targetUid,
          data: {
            role: role,
            role_assigned_by: actor.uid,
            role_assigned_at: at,
            revision: 1
          },
          created_at: at,
          updated_at: at
        })
        .select()

      const rows = asArray(result.data)
      attempts.push({
        strategy: 'insert',
        error: result.error ? String(result.error.message || result.error) : null,
        rows: rows.length
      })
      if (!result.error && rows.length) saved = rows[0]
    } catch (error) {
      attempts.push({ strategy: 'insert', thrown: (error && error.message) || String(error) })
    }
  }

  if (!saved) {
    return fail('ROLE_WRITE_FAILED', '角色写入失败', {
      target_uid: targetUid,
      attempts: attempts,
      hint: '两种写入都没返回行。请把 attempts 原文发给开发者，通常是行级安全策略拦截。'
    })
  }

  // 回读确认，以数据库真实值为准
  const verified = await getById('users', targetUid)
  const verifiedRole = verified && isPlainObject(verified.data) ? asString(verified.data.role, '') : ''

  const audit = await writeAudit(actor, 'user.setRole', {
    target_uid: targetUid,
    from_role: fromRole || '(无)',
    to_role: role,
    operator_uid: actor.uid,
    operator_role: actorRole || '(无)',
    bootstrap: isBootstrap,
    // 记录「最后一个管理员自我降级」这一高风险动作，便于事后追溯
    self_demote_last_admin:
      fromRole === ROLES.ADMIN && role !== ROLES.ADMIN && targetUid === actor.uid,
    verified_role: verifiedRole
  })

  return ok({
    target_uid: targetUid,
    from_role: fromRole,
    role: role,
    verified_role: verifiedRole,
    readback_ok: verifiedRole === role,
    bootstrap: isBootstrap,
    audit_recorded: Boolean(audit),
    assigned_at: at,
    note:
      fromRole === ROLES.ADMIN && role !== ROLES.ADMIN && targetUid === actor.uid
        ? '已自降级。系统此刻没有管理员，但你可以随时回到本页把自己设回管理员（初始化通道已重新打开）。'
        : isBootstrap
          ? '系统此前没有管理员，已按初始化规则为你设定角色。'
          : '角色已更新并回读确认。'
  })
}

  return {
    summarizeAuditDetail,
    handleOpsStatus,
    countAdmins,
    handleUserSetRole
  }
}

module.exports = { createOpsHandlers }
