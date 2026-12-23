'use strict'

/**
 * 评分标准（采分点）handler 组（薄 handler，自 functions/api/index.js 抽出）：
 * 采分点导入台账写入/修订（rubric.import）、列表（rubric.list）、详情（rubric.get）、
 * 以及提交/题目绑定的采分点解析（resolveRubricBind）。
 *
 * 结构校验/草稿检查/编码归一在 shared/backend/rubric 与 modules/rubric；本模块只编排
 * 读写、乐观锁、快照冻结与审计。依赖由入口在加载时注入（DB 原语、鉴权、审计、共享
 * 内核门面），模块自身不持有连接或密钥。action 名与返回/错误码不变。
 */
function createRubricHandlers(deps) {
  const {
    MAX_LIMIT,
    ROLES,
    asArray,
    asString,
    fail,
    getById,
    insertRow,
    isPlainObject,
    isPurgedRubricRow,
    nowIso,
    ok,
    pickLimit,
    project,
    projectList,
    query,
    queryAll,
    requireIdentity,
    requireStaffRole,
    storedRole,
    toScore,
    validateRubricDocument,
    writeAudit
  } = deps || {}

async function handleRubricImport(payload) {
  const actor = requireIdentity()
  const role = await storedRole(actor.uid)
  if (role !== ROLES.ADMIN && role !== ROLES.TEACHER) {
    return fail('FORBIDDEN', '仅管理员或老师可导入采分点')
  }

  const rubric = payload.rubric
  const problems = validateRubricDocument(rubric)
  if (problems.length) {
    return fail('VALIDATION_FAILED', '采分点校验未通过，拒绝入库', { errors: problems })
  }

  const importSource = asString(payload && payload.source, '').trim().slice(0, 100)
  const humanConfirmed = Boolean(payload && payload.confirmed === true)
  // 直接输入 / AI 整理（direct-input）的采分点必须先由管理员逐条核对并勾选确认，才允许入库
  if (importSource === 'direct-input' && !humanConfirmed) {
    return fail('HUMAN_CONFIRM_REQUIRED', 'AI 整理或直接录入的采分点必须先逐条核对并确认后才能入库', {
      source: importSource
    })
  }

  const rubricId = asString(rubric.rubric_id, '').trim()
  const version = Number(rubric.version)
  const recordId = rubricId + '@v' + version

  // 版本冻结：同一 rubric_id + version 不允许覆盖
  const existing = await getById('rubrics', recordId)
  if (existing) {
    const existingData = isPlainObject(existing.data) ? existing.data : {}
    const sameChecksum =
      asString(existingData.checksum, '') === asString(rubric.checksum, '') &&
      asString(rubric.checksum, '') !== ''

    return fail('RUBRIC_VERSION_FROZEN', '该版本已存在且不可覆盖，请升 version 后重新导入', {
      rubric_id: rubricId,
      version: version,
      record_id: recordId,
      same_checksum: sameChecksum
    })
  }

  let record = null
  try {
    record = await insertRow(
    'rubrics',
    actor.uid,
    {
      rubric_id: rubricId,
      version: version,
      title: asString(rubric.title, ''),
      question_type: asString(rubric.question_type, ''),
      total_score: toScore(rubric.total_score),
      scoring_strategy: asString(rubric.scoring_strategy, 'assign'),
      rule_count: asArray(rubric.rules).length,
      rules: asArray(rubric.rules),
      groups: asArray(rubric.groups),
      checksum: asString(rubric.checksum, ''),
      // 两层模型审计：模板引用只是「这份实例从哪套骨架展开」的凭证，
      // 评分时只读本记录内的 rules，不会回查模板文件。
      template_ref: isPlainObject(rubric.template_ref)
        ? {
            template_id: asString(rubric.template_ref.template_id, ''),
            template_version: Number(rubric.template_ref.template_version),
            template_checksum: asString(rubric.template_ref.template_checksum, '')
          }
        : null,
      layer_summary: isPlainObject(rubric.layer_summary)
        ? {
            reusable_rule_count: Number(rubric.layer_summary.reusable_rule_count) || 0,
            non_reusable_rule_count: Number(rubric.layer_summary.non_reusable_rule_count) || 0
          }
        : null,
      version_policy: 'append_only',
      source: importSource,
      human_confirmed: humanConfirmed,
      confirmed_by: humanConfirmed ? actor.uid : null,
      confirmed_at: humanConfirmed ? nowIso() : null,
      imported_by: actor.uid,
      imported_at: nowIso()
    },
    recordId
    )
  } catch (error) {
    // 并发导入同版本：主键冲突也按版本冻结返回，而不是未分类 DB_ERROR
    const raced = await getById('rubrics', recordId).catch(function () { return null })
    if (raced) {
      return fail('RUBRIC_VERSION_FROZEN', '该版本已存在且不可覆盖，请升 version 后重新导入', {
        rubric_id: rubricId,
        version: version,
        record_id: recordId,
        same_checksum: asString((raced.data || {}).checksum, '') === asString(rubric.checksum, '')
      })
    }
    throw error
  }

  await writeAudit(actor, 'rubric.import', {
    rubric_id: rubricId,
    version: version,
    record_id: record.id,
    rule_count: asArray(rubric.rules).length,
    source: importSource,
    human_confirmed: humanConfirmed,
    confirmed_by: humanConfirmed ? actor.uid : null
  })

  return ok({
    rubric_id: rubricId,
    version: version,
    record_id: record.id,
    checksum: asString(rubric.checksum, ''),
    rule_count: asArray(rubric.rules).length
  })
}

async function handleRubricList(payload) {
  await requireIdentity()
  const limit = pickLimit(payload.limit, 50)

  const allRows = await queryAll('rubrics')
  const rows = allRows
    .filter(function (row) { return !isPurgedRubricRow(row) })
    .sort(function (a, b) { return String(b.created_at || '').localeCompare(String(a.created_at || '')) })
    .slice(0, limit)

  // 「被哪些题引用」是决定能不能改它的前提：
  // 一套采分点被 3 道题引用，重导或改判据会同时影响 3 道题的历史评分依据。
  const questionRows = await query('questions', function (q) {
    return q.limit(MAX_LIMIT)
  }).catch(function () {
    return []
  })

  const refCount = {}
  for (let i = 0; i < questionRows.length; i += 1) {
    const d = isPlainObject(questionRows[i].data) ? questionRows[i].data : {}
    const rid = asString(d.rubric_id, '')
    const rv = d.rubric_version
    if (!rid) continue
    const key = rid + '@v' + (rv === undefined || rv === null ? '' : rv)
    refCount[key] = (refCount[key] || 0) + 1
  }

  const items = projectList(rows).map(function (item) {
    const key = asString(item.rubric_id, '') + '@v' + (item.version === undefined ? '' : item.version)
    return {
      rubric_id: item.rubric_id,
      version: item.version,
      title: item.title,
      question_type: item.question_type,
      total_score: item.total_score,
      scoring_strategy: item.scoring_strategy,
      rule_count: item.rule_count,
      source: asString(item.source, ''),
      checksum: item.checksum,
      imported_at: item.imported_at,
      referenced_question_count: refCount[key] || 0,
      _id: item._id
    }
  })

  return ok({ items: items, total: items.length })
}

async function handleRubricGet(payload) {
  await requireStaffRole([ROLES.ADMIN, ROLES.TEACHER])
  const rubricId = asString(payload.rubric_id, '').trim()
  if (!rubricId) return fail('BAD_ARGUMENT', '缺少 rubric_id')

  const versionRaw = payload.version
  if (versionRaw === undefined || versionRaw === null || versionRaw === '') {
    // 未指定版本时取最新版本（版本号最大者）；已 purge 的墓碑版本不可用
    const rows = (
      await queryAll('rubrics', function (q) {
        return q.eq('data->>rubric_id', rubricId)
      })
    ).filter(function (row) { return !isPurgedRubricRow(row) })
    if (!rows.length) {
      return fail('RUBRIC_NOT_FOUND', '采分点版本不存在', { rubric_id: rubricId })
    }
    const sorted = rows.slice().sort(function (a, b) {
      const av = Number((a.data || {}).version) || 0
      const bv = Number((b.data || {}).version) || 0
      return bv - av
    })
    return ok(project(sorted[0]))
  }

  const version = Number(versionRaw)
  if (!Number.isInteger(version) || version < 1) {
    return fail('BAD_ARGUMENT', 'version 必须是 >= 1 的整数', { version: versionRaw })
  }

  const row = await getById('rubrics', rubricId + '@v' + version)
  if (!row || isPurgedRubricRow(row)) {
    return fail('RUBRIC_NOT_FOUND', '采分点版本不存在', {
      rubric_id: rubricId,
      version: version
    })
  }
  return ok(project(row))
}

async function resolveRubricBind(rawId, rawVersion, options) {
  const opts = options || {}
  const rubricId = asString(rawId, '').trim()
  if (!rubricId) {
    if (opts.required) {
      return { ok: false, code: 'RUBRIC_REQUIRED', message: '必须绑定采分点版本，否则无法计分' }
    }
    return { ok: true, rubric_id: '', version: null, row: null }
  }

  if (rawVersion !== undefined && rawVersion !== null && rawVersion !== '') {
    const version = Number(rawVersion)
    if (!Number.isFinite(version) || version <= 0) {
      return { ok: false, code: 'BAD_ARGUMENT', message: '采分点版本号不合法', detail: { rubric_version: rawVersion } }
    }
    const row = await getById('rubrics', rubricId + '@v' + version)
    if (!row || isPurgedRubricRow(row)) {
      return {
        ok: false,
        code: 'RUBRIC_NOT_FOUND',
        message: '指定的采分点版本不存在',
        detail: { rubric_id: rubricId, version: version }
      }
    }
    return { ok: true, rubric_id: rubricId, version: version, row: row }
  }

  const rows = await queryAll('rubrics', function (q) {
    return q.eq('data->>rubric_id', rubricId)
  })
  const sorted = rows.filter(function (row) { return !isPurgedRubricRow(row) }).sort(function (a, b) {
    return (Number((b.data || {}).version) || 0) - (Number((a.data || {}).version) || 0)
  })
  if (!sorted.length) {
    return { ok: false, code: 'RUBRIC_NOT_FOUND', message: '采分点不存在', detail: { rubric_id: rubricId } }
  }
  const top = sorted[0]
  return { ok: true, rubric_id: rubricId, version: Number((top.data || {}).version) || null, row: top }
}

  return {
    handleRubricImport,
    handleRubricList,
    handleRubricGet,
    resolveRubricBind
  }
}

module.exports = { createRubricHandlers }
