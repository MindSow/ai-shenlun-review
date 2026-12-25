/**
 * 管理员 —— 应用设置（#/admin/settings）。
 *
 * 模型 API 管理 + 应用绑定：
 * - 每个「模型 API 服务」= 一个 OpenAI 兼容接口（chat/completions 地址 + API Key）；
 * - 保存时后端会真实请求 /models 拉取可用模型；「模型列表地址」可留空自动推导；
 * - 应用绑定（AI 初批 / AI 整理清洗 / 云端 OCR 方案B）只能从服务已拉取的模型中选择；
 * - API Key 提交后仅保存在服务端，页面只显示掩码；编辑时留空沿用已保存密钥；
 * - 旧版「AI 密钥」「OCR 设置」已移除，打开本页时服务端会清空其残留数据并写审计。
 */
import { useCallback, useEffect, useState } from 'react'
import { Alert, Button, Card, Checkbox, Input, Select, Space, Table, Tag, Typography } from 'antd'
import { LoginRequired } from '../../components/AppShell.jsx'
import ErrorBanner from '../../components/ErrorBanner.jsx'
import InfoTip from '../../components/InfoTip.jsx'
import LoadingBlock from '../../components/LoadingBlock.jsx'
import { confirmAction } from '../../lib/uiFeedback.js'
import {
  bindModelConfig,
  getModelConfig,
  refreshModelConfig,
  removeModelConfig,
  saveModelConfig,
  testModelConfig,
  getProcessingToken,
  rotateProcessingToken,
  disableProcessingToken,
  getOcrAnchorConfig,
  saveOcrAnchorConfig
} from '../../lib/api.js'

const { Option, OptGroup } = Select

import {
  EMPTY_FORM,
  parseModelIdList,
  findPreset,
  OCR_MODE_OPTIONS,
  initialBindingDraft,
  formatTime,
  parseBindingValue
} from '../../features/admin/adminSettingsView.js'

export default function AdminSettings({ route, me, onNavigate }) {
  const signedIn = Boolean(me && me.signedIn)
  const isAdmin = Boolean(me && me.role === 'admin')

  const [registry, setRegistry] = useState({ loading: false, error: null, data: null })
  const [form, setForm] = useState(EMPTY_FORM)
  const [saving, setSaving] = useState({ busy: false, error: null, result: null })
  const [refreshing, setRefreshing] = useState({ id: '', busy: false, error: null, result: null })
  const [removing, setRemoving] = useState({ id: '', busy: false, error: null, result: null })
  const [testing, setTesting] = useState({ key: '', busy: false, error: null, result: null })

  const [bindingDraft, setBindingDraft] = useState({})
  const [ocrMode, setOcrMode] = useState('auto')
  const [bindingSave, setBindingSave] = useState({ busy: false, error: null, result: null })

  const applyRemoteState = useCallback((data) => {
    setRegistry({ loading: false, error: null, data: data })
    setBindingDraft(initialBindingDraft(data))
    setOcrMode((data && data.ocr_mode) || 'auto')
  }, [])

  const load = useCallback(async () => {
    if (!signedIn || !isAdmin) return
    setRegistry((prev) => Object.assign({}, prev, { loading: true, error: null }))
    try {
      const data = await getModelConfig()
      applyRemoteState(data)
    } catch (error) {
      setRegistry({ loading: false, error: error, data: null })
    }
  }, [signedIn, isAdmin, applyRemoteState])

  useEffect(() => {
    load()
  }, [load])

  const applyMutationResult = useCallback(
    (result) => {
      const nextData = registry.data || {}
      applyRemoteState(Object.assign({}, nextData, result))
    },
    [registry.data, applyRemoteState]
  )

  const editingId = form.id

  const handleEditService = useCallback(
    (service) => {
      const presets = registry.data && Array.isArray(registry.data.providers) ? registry.data.providers : []
      let presetId = service.provider_preset || ''
      if (!presetId) {
        const byEndpoint = presets.find(
          (preset) =>
            preset.endpoint && preset.endpoint.toLowerCase() === String(service.endpoint || '').toLowerCase()
        )
        presetId = byEndpoint ? byEndpoint.id : 'custom'
      }
      const modelIds = Array.isArray(service.selected_model_ids) && service.selected_model_ids.length
        ? service.selected_model_ids.slice()
        : (service.models || []).map((model) => model.id)
      setForm({
        id: service.id || '',
        provider_preset: presetId,
        selected_model_ids: modelIds,
        manual_model_ids: '',
        name: service.name || '',
        provider: service.provider || '',
        endpoint: service.endpoint || '',
        models_url: service.models_url || '',
        api_key: '',
        note: service.note || '',
        assume_vision: Boolean(service.assume_vision)
      })
      setSaving({ busy: false, error: null, result: null })
    },
    [registry.data]
  )

  const handleResetForm = useCallback(() => {
    setForm(EMPTY_FORM)
    setSaving({ busy: false, error: null, result: null })
  }, [])

  /** 选择服务商预设：直接带出接口地址与候选模型；自定义则清空由管理员手填 */
  const handleProviderPresetChange = useCallback(
    (value) => {
      const preset = findPreset(registry.data, value)
      const isCustom = !preset || preset.id === 'custom'
      setForm((prev) => {
        const editing = Boolean(prev.id)
        return Object.assign({}, prev, {
          provider_preset: value || '',
          name: isCustom ? (editing ? prev.name : '') : preset.label,
          provider: isCustom ? (editing ? prev.provider : '') : preset.provider,
          endpoint: isCustom ? (editing ? prev.endpoint : '') : preset.endpoint,
          models_url: isCustom ? (editing ? prev.models_url : '') : preset.models_url,
          selected_model_ids: isCustom ? (editing ? prev.selected_model_ids : []) : [],
          manual_model_ids: ''
        })
      })
      setSaving({ busy: false, error: null, result: null })
    },
    [registry.data]
  )

  const handleSaveService = useCallback(
    async (event) => {
      if (event && typeof event.preventDefault === 'function') event.preventDefault()
      if (saving.busy) return

      const services = registry.data && Array.isArray(registry.data.services) ? registry.data.services : []
      const editingService = form.id ? services.find((service) => service.id === form.id) || null : null
      const preset = findPreset(registry.data, form.provider_preset)
      const isCustom = !preset || preset.id === 'custom'
      const candidateModels = preset && preset.models.length
        ? preset.models
        : editingService
          ? editingService.models || []
          : []
      const selected = isCustom && !candidateModels.length
        ? parseModelIdList(form.manual_model_ids)
        : Array.isArray(form.selected_model_ids)
          ? form.selected_model_ids.slice()
          : []

      if (!isCustom && preset.models.length && !selected.length) {
        setSaving({
          busy: false,
          error: {
            code: 'MODEL_SELECTION_REQUIRED',
            message: '请先勾选「' + preset.label + '」需要使用的模型（例如只用 flash 就只勾 flash，不勾 pro）'
          },
          result: null
        })
        return
      }
      if (isCustom && candidateModels.length && !selected.length) {
        setSaving({
          busy: false,
          error: { code: 'MODEL_SELECTION_REQUIRED', message: '请至少勾选一个需要保留的模型' },
          result: null
        })
        return
      }

      setSaving({ busy: true, error: null, result: null })
      try {
        const result = await saveModelConfig({
          id: form.id || undefined,
          provider_preset: form.provider_preset || 'custom',
          selected_model_ids: selected,
          name: form.name.trim(),
          provider: form.provider.trim(),
          endpoint: form.endpoint.trim(),
          models_url: form.models_url.trim(),
          api_key: form.api_key.trim(),
          note: form.note.trim(),
          assume_vision: Boolean(form.assume_vision)
        })
        // 密钥提交后立即清空
        setForm(EMPTY_FORM)
        applyRemoteState(result)
        setSaving({ busy: false, error: null, result: result })
      } catch (error) {
        setSaving({ busy: false, error: error, result: null })
      }
    },
    [form, saving.busy, registry.data, applyRemoteState]
  )

  const handleRefreshService = useCallback(
    async (service) => {
      setRefreshing({ id: service.id, busy: true, error: null, result: null })
      try {
        const result = await refreshModelConfig(service.id)
        applyRemoteState(result)
        setRefreshing({ id: service.id, busy: false, error: null, result: result })
      } catch (error) {
        setRefreshing({ id: service.id, busy: false, error: error, result: null })
      }
    },
    [applyRemoteState]
  )

  const handleRemoveService = useCallback(
    async (service) => {
      const boundApps = (registry.data && registry.data.apps ? registry.data.apps : [])
        .filter((app) => app.bound && app.bound.service_id === service.id)
        .map((app) => app.label)
      const confirmed = await confirmAction({
        title: '删除模型 API 服务',
        content:
          '确定删除「' +
          (service.name || service.endpoint) +
          '」吗？已拉取的 ' +
          service.model_count +
          ' 个模型与密钥将从服务端清除' +
          (boundApps.length ? '；以下应用绑定会一并解除：' + boundApps.join('、') : '') +
          '。',
        okText: '删除',
        cancelText: '取消',
        danger: true
      })
      if (!confirmed) return
      setRemoving({ id: service.id, busy: true, error: null, result: null })
      try {
        const result = await removeModelConfig(service.id)
        if (form.id === service.id) setForm(EMPTY_FORM)
        applyRemoteState(result)
        setRemoving({ id: service.id, busy: false, error: null, result: result })
      } catch (error) {
        setRemoving({ id: service.id, busy: false, error: error, result: null })
      }
    },
    [registry.data, form.id, applyRemoteState]
  )

  const handleTestModel = useCallback(async (service, model) => {
    const key = service.id + '::' + model.id
    setTesting({ key: key, busy: true, error: null, result: null })
    try {
      const result = await testModelConfig(service.id, model.id)
      setTesting({ key: key, busy: false, error: null, result: result })
    } catch (error) {
      setTesting({ key: key, busy: false, error: error, result: null })
    }
  }, [])

  const handleSaveBindings = useCallback(
    async (event) => {
      if (event && typeof event.preventDefault === 'function') event.preventDefault()
      if (bindingSave.busy) return
      const apps = registry.data && Array.isArray(registry.data.apps) ? registry.data.apps : []
      const bindings = {}
      apps.forEach((app) => {
        bindings[app.id] = parseBindingValue(bindingDraft[app.id])
      })
      setBindingSave({ busy: true, error: null, result: null })
      try {
        const result = await bindModelConfig({ bindings: bindings, ocr_mode: ocrMode })
        applyRemoteState(result)
        setBindingSave({ busy: false, error: null, result: result })
      } catch (error) {
        setBindingSave({ busy: false, error: error, result: null })
      }
    },
    [registry.data, bindingDraft, ocrMode, bindingSave.busy, applyRemoteState]
  )

  // 方案 B：外部定时批处理调度凭证（token 只显示一次）
  const [procToken, setProcToken] = useState({ loading: false, error: null, data: null })
  const [tokenAction, setTokenAction] = useState({ busy: false, error: null, token: '', result: null })

  const loadProcessingToken = useCallback(async () => {
    if (!signedIn || !isAdmin) return
    setProcToken((prev) => Object.assign({}, prev, { loading: true, error: null }))
    try {
      const data = await getProcessingToken()
      setProcToken({ loading: false, error: null, data: data || null })
    } catch (error) {
      setProcToken({ loading: false, error: error, data: null })
    }
  }, [signedIn, isAdmin])

  useEffect(() => {
    loadProcessingToken()
  }, [loadProcessingToken])

  const handleRotateToken = useCallback(async () => {
    if (tokenAction.busy) return
    setTokenAction({ busy: true, error: null, token: '', result: null })
    try {
      const result = await rotateProcessingToken()
      setTokenAction({ busy: false, error: null, token: (result && result.token) || '', result: result || null })
      setProcToken({ loading: false, error: null, data: result || null })
    } catch (error) {
      setTokenAction({ busy: false, error: error, token: '', result: null })
    }
  }, [tokenAction.busy])

  const handleDisableToken = useCallback(async () => {
    if (tokenAction.busy) return
    setTokenAction({ busy: true, error: null, token: '', result: null })
    try {
      const result = await disableProcessingToken()
      setTokenAction({ busy: false, error: null, token: '', result: result || null })
      setProcToken({ loading: false, error: null, data: result || null })
    } catch (error) {
      setTokenAction({ busy: false, error: error, token: '', result: null })
    }
  }, [tokenAction.busy])

  // 腾讯云 OCR 题号锚点（路线1）配置：默认 off；shadow 只写审计，commit 才改切分
  const [ocrAnchor, setOcrAnchor] = useState({ loading: false, error: null, data: null })
  const [ocrAnchorForm, setOcrAnchorForm] = useState({
    mode: 'off',
    engine: 'GeneralHandwritingOCR',
    region: 'ap-guangzhou',
    sample_rate: 1,
    timeout_ms: 12000,
    diff_tol_ratio: 0.02,
    secret_id: '',
    secret_key: ''
  })
  const [ocrAnchorSave, setOcrAnchorSave] = useState({ busy: false, error: null, result: null })

  const applyOcrAnchorData = useCallback((data) => {
    const d = data || {}
    setOcrAnchor({ loading: false, error: null, data: d })
    setOcrAnchorForm((prev) =>
      Object.assign({}, prev, {
        mode: d.mode || 'off',
        engine: d.engine || 'GeneralHandwritingOCR',
        region: d.region || 'ap-guangzhou',
        sample_rate: d.sample_rate === undefined ? 1 : d.sample_rate,
        timeout_ms: d.timeout_ms === undefined ? 12000 : d.timeout_ms,
        diff_tol_ratio: d.diff_tol_ratio === undefined ? 0.02 : d.diff_tol_ratio,
        secret_id: '',
        secret_key: ''
      })
    )
  }, [])

  const loadOcrAnchor = useCallback(async () => {
    if (!signedIn || !isAdmin) return
    setOcrAnchor((prev) => Object.assign({}, prev, { loading: true, error: null }))
    try {
      const data = await getOcrAnchorConfig()
      applyOcrAnchorData(data)
    } catch (error) {
      setOcrAnchor({ loading: false, error: error, data: null })
    }
  }, [signedIn, isAdmin, applyOcrAnchorData])

  useEffect(() => {
    loadOcrAnchor()
  }, [loadOcrAnchor])

  const handleSaveOcrAnchor = useCallback(async () => {
    if (ocrAnchorSave.busy) return
    setOcrAnchorSave({ busy: true, error: null, result: null })
    try {
      const payload = {
        mode: ocrAnchorForm.mode,
        engine: ocrAnchorForm.engine,
        region: ocrAnchorForm.region,
        sample_rate: Number(ocrAnchorForm.sample_rate),
        timeout_ms: Number(ocrAnchorForm.timeout_ms),
        diff_tol_ratio: Number(ocrAnchorForm.diff_tol_ratio)
      }
      if (String(ocrAnchorForm.secret_id || '').trim()) payload.secret_id = String(ocrAnchorForm.secret_id).trim()
      if (String(ocrAnchorForm.secret_key || '').trim()) payload.secret_key = String(ocrAnchorForm.secret_key).trim()
      const result = await saveOcrAnchorConfig(payload)
      const next = Object.assign({}, ocrAnchor.data, result || {})
      applyOcrAnchorData(next)
      setOcrAnchorSave({ busy: false, error: null, result: result || null })
    } catch (error) {
      setOcrAnchorSave({ busy: false, error: error, result: null })
    }
  }, [ocrAnchorForm, ocrAnchor.data, ocrAnchorSave.busy, applyOcrAnchorData])

  if (!signedIn) {
    return <LoginRequired me={me} title="登录后查看应用设置" />
  }

  if (!isAdmin) {
    return (
      <Card title="无权访问">
        <Typography.Paragraph type="secondary">应用设置仅管理员可见。当前角色不是管理员。</Typography.Paragraph>
        <Button type="primary" onClick={() => onNavigate('#/')}>
          返回首页
        </Button>
      </Card>
    )
  }

  const data = registry.data
  const services = data && Array.isArray(data.services) ? data.services : []
  const apps = data && Array.isArray(data.apps) ? data.apps : []
  const providers = data && Array.isArray(data.providers) ? data.providers : []
  const editingService = form.id ? services.find((service) => service.id === form.id) || null : null
  const activePreset = providers.find((preset) => preset.id === form.provider_preset) || null
  const isCustomPreset = !activePreset || activePreset.id === 'custom'
  let candidateModels = []
  if (activePreset && Array.isArray(activePreset.models) && activePreset.models.length) {
    candidateModels = activePreset.models.slice()
    if (editingService) {
      ;(editingService.models || []).forEach((model) => {
        if (!candidateModels.some((item) => item.id === model.id)) candidateModels.push(model)
      })
    }
  } else if (editingService) {
    candidateModels = editingService.models || []
  }
  const useManualModelInput = isCustomPreset && candidateModels.length === 0

  return (
    <>
      {registry.loading ? <LoadingBlock message="正在读取模型 API 配置…" /> : null}
      {registry.error ? (
        <ErrorBanner
          error={registry.error}
          code={registry.error.code}
          message={registry.error.message}
          title="模型配置读取失败"
          onRetry={load}
        />
      ) : null}

      {data && (data.legacy_cleaned || data.converted) ? (
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 16 }}
          message={<strong>已清理旧版设置</strong>}
          description={
            <Typography.Text type="secondary">
              {data.legacy_cleaned ? '旧版「AI 密钥」「OCR 方案B」配置数据已清空。' : ''}
              {data.converted ? '旧模型配置已转换为「API 服务 + 模型列表」结构。' : ''}
              请重新录入模型 API 并绑定应用。
            </Typography.Text>
          }
        />
      ) : null}

      <Card title="模型 API 管理" style={{ marginBottom: 16 }}>
        <Typography.Paragraph type="secondary">
          每个服务对应一个 OpenAI 兼容模型接口。按「选服务商 → 勾选需要的模型 → 填 API Key」录入：服务端保存时会真实请求 /models 校验所选模型，只保留勾选的模型；应用绑定只能从保留的模型里选。密钥只保存服务端，页面只显示掩码。
        </Typography.Paragraph>

        {services.length === 0 ? (
          <Alert
            type="info"
            showIcon
            style={{ marginBottom: 12 }}
            message="还没有录入模型 API"
            description="请在下方先选服务商（如 DeepSeek）、勾选需要的模型（如只选 flash），再填 API Key；服务端会请求 /models 校验并只保留勾选的模型。"
          />
        ) : (
          <Table
            size="small"
            pagination={false}
            rowKey="id"
            scroll={{ x: 980 }}
            style={{ marginBottom: 16 }}
            dataSource={services}
            expandable={{
              expandedRowRender: (service) => (
                <div style={{ padding: '4px 0' }}>
                  {service.models.length === 0 ? (
                    <Typography.Text type="warning">尚未保留可用模型；请点击本服务行的「刷新模型」或编辑重新勾选。</Typography.Text>
                  ) : (
                    <Table
                      size="small"
                      pagination={false}
                      rowKey="id"
                      dataSource={service.models}
                      columns={[
                        {
                          title: '模型 ID（调用时使用）',
                          dataIndex: 'id',
                          key: 'id',
                          width: 240,
                          render: (value) => <span className="mono">{value}</span>
                        },
                        { title: '展示名', dataIndex: 'name', key: 'name', width: 220 },
                        {
                          title: '能力',
                          key: 'capability',
                          width: 120,
                          render: (_, model) =>
                            model.supports_vision ? <Tag color="purple">支持图片输入</Tag> : <Tag>文本</Tag>
                        },
                        {
                          title: '上下文',
                          dataIndex: 'context_window',
                          key: 'context_window',
                          width: 110,
                          render: (value) => (value ? String(value) : '—')
                        },
                        {
                          title: '输出上限',
                          dataIndex: 'max_output_tokens',
                          key: 'max_output_tokens',
                          width: 110,
                          render: (value) => (value ? String(value) : '—')
                        },
                        {
                          title: '操作',
                          key: 'actions',
                          width: 100,
                          render: (_, model) => (
                            <Button
                              size="small"
                              onClick={() => handleTestModel(service, model)}
                              loading={testing.busy && testing.key === service.id + '::' + model.id}
                              disabled={
                                testing.busy && testing.key !== service.id + '::' + model.id
                              }
                            >
                              测试
                            </Button>
                          )
                        }
                      ]}
                    />
                  )}
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    最近校验：{formatTime(service.models_discovered_at)} ｜ 模型列表地址：{service.models_url || '—'}
                  </Typography.Text>
                </div>
              )
            }}
            columns={[
              {
                title: '服务名称',
                key: 'name',
                width: 220,
                render: (_, service) => (
                  <Space direction="vertical" size={0}>
                    <Typography.Text strong>{service.name}</Typography.Text>
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                      {service.provider ? service.provider + ' · ' : ''}
                      {service.note || '—'}
                    </Typography.Text>
                    {service.assume_vision ? <Tag color="purple">按不支持模态信息视为支持图片</Tag> : null}
                  </Space>
                )
              },
              {
                title: '接口地址（chat/completions）',
                dataIndex: 'endpoint',
                key: 'endpoint',
                width: 260,
                render: (value) => <span className="mono">{value}</span>
              },
              {
                title: '已保留模型',
                key: 'models',
                width: 170,
                render: (_, service) => (
                  <Space size={4} wrap>
                    <Tag color={service.model_count > 0 ? 'green' : 'orange'}>{service.model_count} 个</Tag>
                    {service.vision_model_count > 0 ? (
                      <Tag color="purple">图片 {service.vision_model_count}</Tag>
                    ) : null}
                  </Space>
                )
              },
              {
                title: 'API Key（掩码）',
                key: 'masked',
                width: 140,
                render: (_, service) => <span className="mono">{service.masked || '—'}</span>
              },
              {
                title: '操作',
                key: 'actions',
                width: 240,
                render: (_, service) => (
                  <Space size={4} wrap>
                    <Button
                      size="small"
                      onClick={() => handleRefreshService(service)}
                      loading={refreshing.busy && refreshing.id === service.id}
                      disabled={
                        (refreshing.busy && refreshing.id !== service.id) ||
                        (removing.busy && removing.id === service.id) ||
                        saving.busy
                      }
                    >
                      刷新模型
                    </Button>
                    <Button size="small" onClick={() => handleEditService(service)} disabled={saving.busy}>
                      编辑
                    </Button>
                    <Button
                      size="small"
                      danger
                      onClick={() => handleRemoveService(service)}
                      loading={removing.busy && removing.id === service.id}
                      disabled={(removing.busy && removing.id !== service.id) || saving.busy}
                    >
                      删除
                    </Button>
                  </Space>
                )
              }
            ]}
          />
        )}

        {refreshing.error ? (
          <ErrorBanner
            error={refreshing.error}
            code={refreshing.error.code}
            message={refreshing.error.message}
            title="刷新模型列表失败"
          />
        ) : null}
        {refreshing.result ? (
          <Alert
            type="success"
            showIcon
            role="status"
            style={{ marginBottom: 12 }}
            message={<strong>模型列表已刷新</strong>}
            description={<Typography.Text type="secondary">{refreshing.result.note}</Typography.Text>}
          />
        ) : null}
        {removing.error ? (
          <ErrorBanner
            error={removing.error}
            code={removing.error.code}
            message={removing.error.message}
            title="删除模型 API 服务失败"
          />
        ) : null}
        {removing.result ? (
          <Alert
            type="warning"
            showIcon
            role="status"
            style={{ marginBottom: 12 }}
            message={removing.result.note || '模型 API 服务已删除'}
          />
        ) : null}
        {testing.error ? (
          <ErrorBanner
            error={testing.error}
            code={testing.error.code}
            message={testing.error.message}
            title="模型连通性测试未通过"
          />
        ) : null}
        {testing.result ? (
          <Alert
            type="success"
            showIcon
            role="status"
            style={{ marginBottom: 12 }}
            message={
              <strong>
                模型连通性正常：{testing.result.model_id}（{testing.result.service_name}）
              </strong>
            }
            description={
              <Typography.Text type="secondary">
                HTTP {testing.result.status} ｜ 耗时 {testing.result.elapsed_ms}ms
                {testing.result.reply ? ` ｜ 返回：${testing.result.reply}` : ''} ｜ {testing.result.note}
              </Typography.Text>
            }
          />
        ) : null}

        <form onSubmit={handleSaveService}>
          <Typography.Title level={5} style={{ marginTop: 4, marginBottom: 10 }}>
            {editingId ? '编辑模型 API 服务' : '添加模型 API 服务'}
          </Typography.Title>

          <div className="field" style={{ marginBottom: 12 }}>
            <Typography.Text strong className="field__label">
              ① 选择服务商
              <InfoTip title="服务商预设怎么用">
                <div>
                  <div>
                    怎么填：先选服务商（DeepSeek / 通义千问）或「自定义」；选中后自动带出接口地址、模型列表地址与常用模型候选。
                  </div>
                  <div style={{ marginTop: 6 }}>
                    目的：不用记接口地址，并且能在填 API Key 之前直接看到该服务商可选模型（例如 DeepSeek 的 flash / pro），按需勾选。
                  </div>
                </div>
              </InfoTip>
            </Typography.Text>
            <Select
              style={{ width: '100%', marginTop: 6 }}
              value={form.provider_preset || undefined}
              onChange={handleProviderPresetChange}
              placeholder="选择服务商（DeepSeek / 通义千问 / 自定义）"
              options={providers.map((preset) => ({ value: preset.id, label: preset.label }))}
            />
            {activePreset && activePreset.note ? (
              <Typography.Text type="secondary" className="field__hint">
                {activePreset.note}
              </Typography.Text>
            ) : null}
          </div>

          <div className="field" style={{ marginBottom: 12 }}>
            <Typography.Text strong className="field__label">
              ② 选择需要的模型（只勾要用的）
              <InfoTip title="模型勾选怎么用">
                <div>
                  <div>
                    怎么填：从候选模型里只勾选需要用于应用的模型。例如选 DeepSeek 时只勾 deepseek-flash、不勾 deepseek-v4-pro；之后「应用模型绑定」的下拉里就只会出现勾选的模型。
                  </div>
                  <div style={{ marginTop: 6 }}>
                    目的：在填 API Key 前就确定模型范围；保存时后端仍会真实请求 /models 校验所选模型是否存在，未勾选的模型不保存、不能绑定，避免误用高成本模型。
                  </div>
                  <div style={{ marginTop: 6 }}>
                    自定义服务：可填模型 ID（逗号分隔），也可留空——留空表示保存后保留接口返回的全部模型，之后可在「编辑」里再勾选。
                  </div>
                </div>
              </InfoTip>
            </Typography.Text>
            {activePreset && candidateModels.length > 0 ? (
              <Checkbox.Group
                style={{ display: 'block', marginTop: 6 }}
                value={form.selected_model_ids}
                onChange={(values) => setForm(Object.assign({}, form, { selected_model_ids: values }))}
                options={candidateModels.map((model) => ({
                  value: model.id,
                  label: (
                    <span>
                      <span className="mono">{model.id}</span>
                      {model.name && model.name !== model.id ? ' · ' + model.name : ''}{' '}
                      {model.supports_vision ? <Tag color="purple">支持图片输入</Tag> : <Tag>文本</Tag>}
                    </span>
                  )
                }))}
              />
            ) : useManualModelInput ? (
              <Input
                style={{ marginTop: 6 }}
                value={form.manual_model_ids}
                onChange={(event) =>
                  setForm(Object.assign({}, form, { manual_model_ids: event.target.value }))
                }
                placeholder="模型 ID（可选，逗号分隔，例如 deepseek-flash, deepseek-v4-pro）；留空=保存后保留全部模型"
              />
            ) : (
              <Typography.Text type="secondary" className="field__hint" style={{ display: 'block', marginTop: 6 }}>
                {activePreset && activePreset.id !== 'custom'
                  ? '该服务商暂无预设候选模型：请先保存并校验所选模型列表，再点「编辑」勾选需要的模型。'
                  : '请先选择服务商。'}
              </Typography.Text>
            )}
            {activePreset && activePreset.id !== 'custom' && candidateModels.length > 0 ? (
              <Typography.Text type="secondary" className="field__hint" style={{ display: 'block' }}>
                只勾要用的：例如只用 flash 就只勾 deepseek-flash，不勾 pro；未勾选的模型不保存、不能绑定。
              </Typography.Text>
            ) : null}
            {isCustomPreset && candidateModels.length > 0 ? (
              <Typography.Text type="secondary" className="field__hint" style={{ display: 'block' }}>
                已按上次保存结果列出模型；可重新勾选需要保留的模型（至少勾一个）。
              </Typography.Text>
            ) : null}
          </div>

          <div className="grid">
            <div className="field">
              <Typography.Text strong className="field__label">
                服务名称
                <InfoTip title="服务名称怎么填">
                  <div>
                    <div>怎么填：给这个模型 API 服务起一个便于辨认的名字，例如「DeepSeek 开放平台」「通义百炼-视觉」；选预设时会自动填入，可改。</div>
                    <div style={{ marginTop: 6 }}>
                      目的：在服务列表与「应用模型绑定」的下拉分组里区分不同服务商/不同 Key；未填时会用接口地址兜底。
                    </div>
                  </div>
                </InfoTip>
              </Typography.Text>
              <Input
                value={form.name}
                onChange={(event) => setForm(Object.assign({}, form, { name: event.target.value }))}
                placeholder="例如 DeepSeek 开放平台"
              />
            </div>
            <div className="field">
              <Typography.Text strong className="field__label">
                服务商标识
                <InfoTip title="服务商标识怎么填">
                  <div>
                    <div>怎么填：可选的归类标签，例如 deepseek / qwen / custom；选预设时自动填入，只用于展示。</div>
                    <div style={{ marginTop: 6 }}>目的：在服务列表里快速看出该 Key 来自哪家平台，不参与接口调用。</div>
                  </div>
                </InfoTip>
              </Typography.Text>
              <Input
                value={form.provider}
                onChange={(event) => setForm(Object.assign({}, form, { provider: event.target.value }))}
                placeholder="例如 deepseek / qwen / custom"
              />
            </div>
            <div className="field">
              <Typography.Text strong className="field__label">
                接口地址
                <InfoTip title="接口地址怎么填">
                  <div>
                    <div>
                      怎么填：填服务商提供的 OpenAI 兼容对话接口完整地址（以 https:// 开头、通常以
                      /chat/completions 结尾），例如 DeepSeek 填 https://api.deepseek.com/chat/completions，
                      通义百炼填 https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions。
                      选服务商预设会自动填入；不要填官网首页，也不要带多余空格。
                    </div>
                    <div style={{ marginTop: 6 }}>
                      目的：系统执行 AI 初批、试卷整理/清洗、云端 OCR 方案B 时，会向这个地址发送
                      chat/completions 请求（携带下方 API Key 与绑定应用所选的模型名）。
                    </div>
                  </div>
                </InfoTip>
              </Typography.Text>
              <Input
                value={form.endpoint}
                onChange={(event) => setForm(Object.assign({}, form, { endpoint: event.target.value }))}
                placeholder="https://api.deepseek.com/chat/completions"
              />
            </div>
            <div className="field">
              <Typography.Text strong className="field__label">
                模型列表地址
                <InfoTip title="模型列表地址怎么填">
                  <div>
                    <div>
                      怎么填：填服务商查询可用模型的 GET 接口地址（以 https:// 开头、通常以 /models 结尾），
                      例如 DeepSeek 填 https://api.deepseek.com/models。可留空：系统会把「接口地址」里的
                      /chat/completions 自动替换为 /models 推导出来；只有服务商路径规则不同时才需要手动填写。
                    </div>
                    <div style={{ marginTop: 6 }}>
                      目的：点击「保存并校验所选模型」或「刷新模型」时，服务端会带 API Key 请求这个地址，校验勾选的模型
                      是否真实可用（模型 ID、是否支持图片输入等）；未勾选的模型不会保留，绑定只能从保留的模型里选。
                    </div>
                    <div style={{ marginTop: 6 }}>
                      提示：地址需返回 OpenAI 兼容格式 {'{ data: [{ id, ... }] }'}；若服务商没有 /models 接口，
                      请填写一个能返回该格式的代理地址，否则无法自动校验模型。
                    </div>
                  </div>
                </InfoTip>
              </Typography.Text>
              <Input
                value={form.models_url}
                onChange={(event) => setForm(Object.assign({}, form, { models_url: event.target.value }))}
                placeholder="https://api.deepseek.com/models"
              />
            </div>
            <div className="field">
              <Typography.Text strong className="field__label">
                API Key
                <InfoTip title="API Key 怎么填">
                  <div>
                    <div>
                      怎么填：填服务商控制台为该接口创建的 API Key（通常以 sk- 开头），直接粘贴、不要带引号或空格；
                      编辑已有服务时留空表示沿用已保存的密钥。
                    </div>
                    <div style={{ marginTop: 6 }}>
                      目的：服务端调用该服务的 /models 校验模型、执行 AI 初批/整理清洗/OCR 方案B 时用它鉴权。
                    </div>
                    <div style={{ marginTop: 6 }}>
                      安全说明：密钥只保存在服务端（app_config 的系统 owner 行），页面只显示掩码，保存成功后输入框立即清空，
                      前端接口永远不会返回密钥原文；保存时会用它真实请求模型列表接口校验是否可用。
                    </div>
                  </div>
                </InfoTip>
              </Typography.Text>
              <Input
                type="password"
                autoComplete="off"
                spellCheck={false}
                value={form.api_key}
                onChange={(event) => setForm(Object.assign({}, form, { api_key: event.target.value }))}
                placeholder={editingId ? '留空沿用已保存密钥' : 'sk-...'}
              />
            </div>
            <div className="field">
              <Typography.Text strong className="field__label">
                备注
                <InfoTip title="备注怎么填">
                  <div>
                    <div>怎么填：可选，写这个服务/Key 的用途说明，例如「用于 AI 初批与 OCR 方案B」。</div>
                    <div style={{ marginTop: 6 }}>目的：仅作管理员备忘，在服务列表和绑定下拉里辅助辨认，不影响调用。</div>
                  </div>
                </InfoTip>
              </Typography.Text>
              <Input
                value={form.note}
                onChange={(event) => setForm(Object.assign({}, form, { note: event.target.value }))}
                placeholder="例如 用于 AI 初批与 OCR 方案B"
              />
            </div>
          </div>
          <div style={{ marginTop: 10 }}>
            <Space size={4} wrap>
              <Checkbox
                checked={Boolean(form.assume_vision)}
                onChange={(event) =>
                  setForm(Object.assign({}, form, { assume_vision: event.target.checked }))
                }
              >
                接口 /models 未返回模态信息时，按「支持图片输入」处理
              </Checkbox>
              <InfoTip title="勾选与不勾选的区别">
                <div>
                  <div>
                    <strong>不勾选（默认）</strong>：只认 /models 明确返回的图片能力信息（input_modalities 含 image、
                    supports_vision 为 true 或 architecture.input_modalities 含 image）。没有声明图片能力的模型一律按
                    「纯文本」处理，不能绑定为云端 OCR 方案B，避免把纯文本模型误绑过去导致识别失败。
                  </div>
                  <div style={{ marginTop: 6 }}>
                    <strong>勾选</strong>：/models 没有返回任何模态信息时，把该服务勾选的模型都标记为「支持图片输入」。
                    只适用于你确认所选模型都是视觉模型、但接口不返回模态信息的场景；纯文本模型也会被允许绑定 OCR，需自行担责。
                  </div>
                  <div style={{ marginTop: 6 }}>
                    <strong>生效时机</strong>：只对勾选后「保存并校验所选模型」或「刷新模型」重新拉取到的模型生效；
                    之前已保存的模型要再点一次「刷新模型」才会按新设置重新判定。
                  </div>
                </div>
              </InfoTip>
            </Space>
          </div>
          <Space wrap style={{ marginTop: 12 }}>
            <Button type="primary" htmlType="submit" loading={saving.busy} disabled={saving.busy}>
              {saving.busy
                ? '正在校验所选模型并保存…'
                : editingId
                  ? '保存并重新校验所选模型'
                  : '保存并校验所选模型'}
            </Button>
            {editingId ? (
              <Button onClick={handleResetForm} disabled={saving.busy}>
                取消编辑
              </Button>
            ) : null}
          </Space>
        </form>

        {saving.error ? (
          <ErrorBanner
            error={saving.error}
            code={saving.error.code}
            message={saving.error.message}
            title="模型 API 服务保存失败（未能拉取模型列表）"
          />
        ) : null}
        {saving.error && saving.error.detail ? (
          <pre className="mono" style={{ whiteSpace: 'pre-wrap', marginTop: 8 }}>
            {JSON.stringify(saving.error.detail, null, 2)}
          </pre>
        ) : null}
        {saving.result ? (
          <Alert
            type="success"
            showIcon
            role="status"
            style={{ marginTop: 10 }}
            message={<strong>模型 API 服务已保存</strong>}
            description={<Typography.Text type="secondary">{saving.result.note}</Typography.Text>}
          />
        ) : null}
      </Card>

      <Card title="应用模型绑定" style={{ marginBottom: 16 }}>
        <Typography.Paragraph type="secondary">
          为应用选择调用的模型：下拉只列出各 API 服务已拉取到的模型；云端 OCR 方案B 只列出支持图片输入的模型。
          未绑定且无环境变量兜底时，对应功能会明确报错「未绑定模型」。
        </Typography.Paragraph>

        {services.length === 0 ? (
          <Alert
            type="info"
            showIcon
            style={{ marginBottom: 12 }}
            message="请先添加并拉取模型 API 服务"
            description="没有可用服务时，各应用无法绑定模型（仅能依赖环境变量兜底）。"
          />
        ) : null}

        {apps.map((app) => {
          const current = bindingDraft[app.id] || ''
          return (
            <div key={app.id} className="field" style={{ marginBottom: 14 }}>
              <Typography.Text strong>
                {app.label}{' '}
                <Tag color={app.kind === 'vision' ? 'purple' : 'blue'}>
                  {app.kind === 'vision' ? '图片视觉' : '文本'}
                </Tag>
                {app.bound ? (
                  <Tag color="green">
                    已绑定：{app.bound.model_id}（{app.bound.service_name}）
                  </Tag>
                ) : (
                  <Tag color="orange">未绑定</Tag>
                )}
              </Typography.Text>
              <Select
                style={{ width: '100%', marginTop: 6 }}
                value={current || ''}
                onChange={(value) =>
                  setBindingDraft((prev) => Object.assign({}, prev, { [app.id]: value || '' }))
                }
                placeholder="选择该应用调用的模型（来自已拉取列表）"
              >
                <Option value="">
                  {app.env_fallback_available
                    ? '不绑定（回退环境变量兜底：' + app.env_fallback + '）'
                    : '不绑定（无环境变量兜底）'}
                </Option>
                {services.map((service) => {
                  const options = service.models.filter(
                    (model) => !app.requires_vision || model.supports_vision
                  )
                  if (!options.length) return null
                  return (
                    <OptGroup key={service.id} label={service.name + '（' + service.endpoint + '）'}>
                      {options.map((model) => (
                        <Option key={service.id + '::' + model.id} value={service.id + '::' + model.id}>
                          {model.id}
                          {model.name && model.name !== model.id ? ' · ' + model.name : ''}
                          {model.supports_vision ? ' · 支持图片' : ''}
                          {model.context_window ? ' · 上下文 ' + model.context_window : ''}
                        </Option>
                      ))}
                    </OptGroup>
                  )
                })}
              </Select>
              <Typography.Text type="secondary" className="field__hint">
                {app.description}
                {app.env_fallback_available ? ` 已检测到环境变量 ${app.env_fallback} 可用。` : ''}
              </Typography.Text>
              {app.requires_vision &&
              services.length > 0 &&
              !services.some((service) => service.models.some((model) => model.supports_vision)) ? (
                <Typography.Text type="warning" className="field__hint">
                  当前所有服务的已拉取模型中都没有「支持图片输入」的模型；请选择支持图片的模型 API，或对未返回模态信息的接口在服务里勾选「按支持图片输入处理」后刷新模型。
                </Typography.Text>
              ) : null}
            </div>
          )
        })}

        <div className="field" style={{ marginBottom: 14 }}>
          <Typography.Text strong>OCR 模式（方案A / 方案B）</Typography.Text>
          <Select
            style={{ width: '100%', marginTop: 6 }}
            value={ocrMode}
            onChange={(value) => setOcrMode(value || 'auto')}
            options={
              Array.isArray(data && data.ocr_modes) && data.ocr_modes.length
                ? data.ocr_modes
                : OCR_MODE_OPTIONS
            }
          />
          <Typography.Text type="secondary" className="field__hint">
            方案A（云函数内置 Tesseract + chi_sim 字库）无需模型和密钥、始终可用；方案B 使用上方「云端 OCR 方案B」绑定的视觉模型。
            手写作答图片请务必绑定并选用方案B视觉模型：方案A的 Tesseract 只适合印刷体，手写置信度过低时会被拒绝，避免错字进入 AI 初批。
          </Typography.Text>
        </div>

        <Space wrap>
          <Button
            type="primary"
            onClick={handleSaveBindings}
            loading={bindingSave.busy}
            disabled={bindingSave.busy}
          >
            {bindingSave.busy ? '保存中…' : '保存应用绑定'}
          </Button>
        </Space>

        {bindingSave.error ? (
          <ErrorBanner
            error={bindingSave.error}
            code={bindingSave.error.code}
            message={bindingSave.error.message}
            title="应用绑定保存失败"
          />
        ) : null}
        {bindingSave.result ? (
          <Alert
            type="success"
            showIcon
            role="status"
            style={{ marginTop: 10 }}
            message={<strong>应用绑定已保存</strong>}
            description={<Typography.Text type="secondary">{bindingSave.result.note}</Typography.Text>}
          />
        ) : null}
      </Card>

      <Card
        title="腾讯云 OCR 题号锚点（路线1）"
        style={{ marginBottom: 16 }}
        extra={
          <Button onClick={loadOcrAnchor} loading={ocrAnchor.loading}>
            刷新
          </Button>
        }
      >
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 12 }}
          message="作用与风险"
          description={
            <Typography.Paragraph type="secondary" style={{ marginBottom: 0 }}>
              off（默认）不调用、不产生费用。shadow 每页 1 次 OCR，只把锚点与视觉 crop 的偏差写进审计（ocr_anchor），
              不改切分；commit 时探针 PASS 才用锚点切分替换视觉 crop。密钥只在服务端使用，接口只返回掩码。
              建议先 shadow 跑满阈值再切 commit。
            </Typography.Paragraph>
          }
        />
        {ocrAnchor.error ? (
          <ErrorBanner error={ocrAnchor.error} title="腾讯云 OCR 配置读取失败" onRetry={loadOcrAnchor} />
        ) : null}
        {ocrAnchor.loading && !ocrAnchor.data ? <LoadingBlock message="正在读取腾讯云 OCR 配置…" /> : null}
        {ocrAnchor.data ? (
          <>
            <Space wrap style={{ marginBottom: 10 }}>
              <Tag color={ocrAnchor.data.configured ? 'blue' : 'default'}>
                {ocrAnchor.data.configured ? '已配置密钥（' + (ocrAnchor.data.source === 'env' ? '环境变量' : 'app_config') + '）' : '未配置密钥'}
              </Tag>
              <Tag color={ocrAnchor.data.mode === 'commit' ? 'green' : ocrAnchor.data.mode === 'shadow' ? 'blue' : 'default'}>
                当前模式：{ocrAnchor.data.mode}
              </Tag>
              {ocrAnchor.data.updated_at ? (
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  更新于 {formatTime(ocrAnchor.data.updated_at)}
                </Typography.Text>
              ) : null}
            </Space>
            <div className="field">
              <label className="field__label">模式</label>
              <Select
                style={{ width: '100%' }}
                value={ocrAnchorForm.mode}
                onChange={(value) => setOcrAnchorForm((prev) => Object.assign({}, prev, { mode: value }))}
                options={[
                  { value: 'off', label: 'off · 不调用（默认，不产生费用）' },
                  { value: 'shadow', label: 'shadow · 影子：每页 OCR 一次，只记审计不改切分' },
                  { value: 'commit', label: 'commit · 命中 PASS 时用锚点切分替换视觉 crop' }
                ]}
              />
            </div>
            <div className="field">
              <label className="field__label">识别引擎</label>
              <Select
                style={{ width: '100%' }}
                value={ocrAnchorForm.engine}
                onChange={(value) => setOcrAnchorForm((prev) => Object.assign({}, prev, { engine: value }))}
                options={[
                  { value: 'GeneralHandwritingOCR', label: 'GeneralHandwritingOCR · 通用手写体（主，0.15 元/次）' },
                  { value: 'GeneralAccurateOCR', label: 'GeneralAccurateOCR · 高精度版（副，0.50 元/次；只用 WordsType=0）' }
                ]}
              />
            </div>
            <Space wrap size={12} style={{ width: '100%' }}>
              <div className="field" style={{ width: 200 }}>
                <label className="field__label">Region</label>
                <Input
                  value={ocrAnchorForm.region}
                  onChange={(event) => setOcrAnchorForm((prev) => Object.assign({}, prev, { region: event.target.value }))}
                  placeholder="ap-guangzhou"
                />
              </div>
              <div className="field" style={{ width: 140 }}>
                <label className="field__label">抽样比例（0–1）</label>
                <Input
                  value={ocrAnchorForm.sample_rate}
                  onChange={(event) => setOcrAnchorForm((prev) => Object.assign({}, prev, { sample_rate: event.target.value }))}
                  placeholder="1"
                />
              </div>
              <div className="field" style={{ width: 140 }}>
                <label className="field__label">超时（ms）</label>
                <Input
                  value={ocrAnchorForm.timeout_ms}
                  onChange={(event) => setOcrAnchorForm((prev) => Object.assign({}, prev, { timeout_ms: event.target.value }))}
                  placeholder="12000"
                />
              </div>
              <div className="field" style={{ width: 160 }}>
                <label className="field__label">diff 容差比例</label>
                <Input
                  value={ocrAnchorForm.diff_tol_ratio}
                  onChange={(event) => setOcrAnchorForm((prev) => Object.assign({}, prev, { diff_tol_ratio: event.target.value }))}
                  placeholder="0.02"
                />
              </div>
            </Space>
            <div className="field">
              <label className="field__label">SecretId</label>
              <Input
                value={ocrAnchorForm.secret_id}
                onChange={(event) => setOcrAnchorForm((prev) => Object.assign({}, prev, { secret_id: event.target.value }))}
                placeholder={ocrAnchor.data.secret_id_masked ? '已保存：' + ocrAnchor.data.secret_id_masked + '（留空沿用）' : '腾讯云 API 密钥 SecretId'}
                autoComplete="off"
              />
            </div>
            <div className="field">
              <label className="field__label">SecretKey</label>
              <Input.Password
                value={ocrAnchorForm.secret_key}
                onChange={(event) => setOcrAnchorForm((prev) => Object.assign({}, prev, { secret_key: event.target.value }))}
                placeholder={ocrAnchor.data.secret_key_masked ? '已保存：' + ocrAnchor.data.secret_key_masked + '（留空沿用）' : '腾讯云 API 密钥 SecretKey'}
                autoComplete="off"
              />
            </div>
            <Typography.Text type="secondary" className="field__hint">
              {ocrAnchor.data.env && (ocrAnchor.data.env.secret_id || ocrAnchor.data.env.secret_key)
                ? '检测到环境变量 TENCENT_OCR_* 已配置密钥；此处留空即沿用环境变量。'
                : '密钥保存后在 app_config（id=ocr_tencent_config）里，页面只回显掩码；建议先在 shadow 跑满阈值再切 commit。'}
            </Typography.Text>
            <Space wrap style={{ marginTop: 10 }}>
              <Button type="primary" onClick={handleSaveOcrAnchor} loading={ocrAnchorSave.busy} disabled={ocrAnchorSave.busy}>
                {ocrAnchorSave.busy ? '保存中…' : '保存腾讯云 OCR 配置'}
              </Button>
            </Space>
            {ocrAnchorSave.error ? (
              <ErrorBanner error={ocrAnchorSave.error} title="腾讯云 OCR 配置保存失败" />
            ) : null}
            {ocrAnchorSave.result ? (
              <Alert
                type="success"
                showIcon
                role="status"
                style={{ marginTop: 10 }}
                message={<strong>已保存</strong>}
                description={<Typography.Text type="secondary">{ocrAnchorSave.result.note || ''}</Typography.Text>}
              />
            ) : null}
          </>
        ) : null}
      </Card>

      <Card
        title="外部定时批处理（方案 B）"
        style={{ marginBottom: 16 }}
        extra={
          <Button onClick={loadProcessingToken} loading={procToken.loading}>
            刷新
          </Button>
        }
      >
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 12 }}
          message="说明"
          description={
            <Typography.Paragraph type="secondary" style={{ marginBottom: 0 }}>
              云应用发布通道不允许在源码里声明定时触发器。当前队列靠「教师/管理员页面可见时的心跳」自动推进（方案 A）；
              需要夜里无人值守时，用这里的调度凭证让外部定时器每分钟 POST 一次 <code>/mcp</code> 的{' '}
              <code>paper.processing.cron</code>。token 明文只在生成时显示一次，服务端只存哈希；轮换后旧 token 立即失效。
            </Typography.Paragraph>
          }
        />
        {procToken.error ? (
          <ErrorBanner error={procToken.error} title="调度凭证读取失败" onRetry={loadProcessingToken} />
        ) : null}
        {procToken.loading && !procToken.data ? <LoadingBlock message="正在读取调度凭证状态…" /> : null}
        {procToken.data ? (
          <Space wrap style={{ marginBottom: 10 }}>
            <Tag color={procToken.data.enabled ? 'green' : 'default'}>
              {procToken.data.enabled ? '已启用' : procToken.data.status === 'disabled' ? '已停用' : '未生成'}
            </Tag>
            {procToken.data.rotated_at ? (
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                轮换于 {formatTime(procToken.data.rotated_at)}
              </Typography.Text>
            ) : null}
            {procToken.data.created_at ? (
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                创建于 {formatTime(procToken.data.created_at)}
              </Typography.Text>
            ) : null}
          </Space>
        ) : null}
        <Space wrap>
          <Button type="primary" onClick={handleRotateToken} loading={tokenAction.busy} disabled={tokenAction.busy}>
            {tokenAction.busy ? '正在生成…' : procToken.data && procToken.data.enabled ? '轮换 token（旧 token 立即失效）' : '生成 token'}
          </Button>
          <Button danger onClick={handleDisableToken} loading={tokenAction.busy} disabled={tokenAction.busy || !(procToken.data && procToken.data.enabled)}>
            停用
          </Button>
        </Space>
        {tokenAction.error ? (
          <ErrorBanner error={tokenAction.error} title="调度凭证操作失败" />
        ) : null}
        {tokenAction.token ? (
          <Alert
            type="success"
            showIcon
            style={{ marginTop: 12 }}
            message={<strong>调度凭证已生成（明文只显示这一次）</strong>}
            description={
              <div>
                <Typography.Paragraph copyable style={{ marginBottom: 6, wordBreak: 'break-all' }}>
                  <span className="mono">{tokenAction.token}</span>
                </Typography.Paragraph>
                <Typography.Paragraph type="secondary" style={{ marginBottom: 0, fontSize: 12 }}>
                  外部定时器：POST <code>https://&lt;域&gt;/mcp</code>，请求头 <code>Authorization: Bearer &lt;token&gt;</code>，
                  body <code>{'{"action":"paper.processing.cron","payload":{"wait_ms":25000}}'}</code>；建议每 60 秒一次。token 请放在外部定时器的环境变量里，不要写进仓库或前端。
                </Typography.Paragraph>
              </div>
            }
          />
        ) : null}
        {tokenAction.result && !tokenAction.token ? (
          <Alert
            type="info"
            showIcon
            style={{ marginTop: 12 }}
            message={tokenAction.result.note || (tokenAction.result.enabled ? '调度凭证已启用' : '调度凭证已停用')}
          />
        ) : null}
      </Card>

      <Card title="说明">
        <ul className="muted" style={{ paddingLeft: 18 }}>
          <li>
            模型 API 服务、已拉取模型列表与应用绑定保存在 <code>app_config</code> 的{' '}
            <code>model_registry_config</code> 系统 owner 行；任何员工的浏览器都读不到密钥原文。
          </li>
          <li>只有云函数（服务端原生身份）能读取密钥调用模型；前端接口只返回掩码。</li>
          <li>配置页仅管理员可见；新增、编辑、刷新、删除、绑定、测试都会写入 <code>audit_logs</code>（不记录密钥原文）。</li>
          <li>
            未绑定模型的应用在配置了环境变量时仍会回退使用：文本 AI 用 <code>DEEPSEEK_API_KEY</code>（默认 DeepSeek 接口），
            OCR 方案B 用 <code>OCR_VISION_ENDPOINT</code> / <code>OCR_VISION_MODEL</code> /{' '}
            <code>OCR_VISION_API_KEY</code>。
          </li>
          <li>AI 初批铁律不变：模型只取证不产出最终分数，AI 初批快照只读，分数由后端按冻结采分点机械累加。</li>
        </ul>
      </Card>
    </>
  )
}
