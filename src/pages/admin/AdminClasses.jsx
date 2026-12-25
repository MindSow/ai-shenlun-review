/**
 * 管理员 —— 班级管理（Ant Design 组件）。
 *
 * 数据只经 listClasses() / listClassMembers(id) 取得；新建班级走后端 action
 * class.create（api.callRaw），后端未注册该 action 时如实显示「后端未实现」，
 * 绝不假装创建成功、也不在本地伪造一条班级。
 */
import { useCallback, useEffect, useState } from 'react'
import {
  Alert,
  Button,
  Card,
  Form,
  Input,
  Space,
  Table,
  Tag,
  Typography
} from 'antd'
import {
  CopyOutlined,
  PlusOutlined,
  ReloadOutlined,
  SafetyCertificateOutlined,
  TeamOutlined
} from '@ant-design/icons'
import { LoginRequired } from '../../components/AppShell.jsx'
import EmptyState from '../../components/EmptyState.jsx'
import ErrorBanner from '../../components/ErrorBanner.jsx'
import LoadingBlock from '../../components/LoadingBlock.jsx'
import { notifySuccess } from '../../lib/uiFeedback.js'
import {
  addStudent,
  createClass,
  getClassInviteCode,
  listClassMembers,
  listClasses,
  listStudents,
  setStudentStatus
} from '../../lib/api.js'

function pickList(data, keys) {
  if (Array.isArray(data)) return data
  if (data && typeof data === 'object') {
    for (let i = 0; i < keys.length; i += 1) {
      if (Array.isArray(data[keys[i]])) return data[keys[i]]
    }
  }
  return []
}

function readText(item, keys) {
  if (!item) return ''
  for (let i = 0; i < keys.length; i += 1) {
    const value = item[keys[i]]
    if (typeof value === 'string' && value) return value
    if (typeof value === 'number') return String(value)
  }
  return ''
}

function rawTime(value) {
  if (value && typeof value === 'object') {
    if (value.$date) return value.$date
    if (value.seconds) return value.seconds * 1000
    if (value.time) return value.time
  }
  return value
}

function formatTime(value) {
  const raw = rawTime(value)
  if (!raw) return '—'
  const date = new Date(raw)
  if (Number.isNaN(date.getTime())) return String(raw)
  return date.toLocaleString('zh-CN', { hour12: false })
}

function classIdOf(item) {
  if (!item) return ''
  return String(item._id || item.id || item.class_id || '')
}

export default function AdminClasses({ route, me, onNavigate }) {
  const signedIn = Boolean(me && me.signedIn)
  const [classesState, setClassesState] = useState({ loading: false, error: null, items: [] })
  const [selectedId, setSelectedId] = useState('')
  const [membersState, setMembersState] = useState({ loading: false, error: null, items: [] })
  const [form, setForm] = useState({ name: '', note: '' })
  const [createState, setCreateState] = useState({ busy: false, error: null, result: null, unsupported: false })

  /* 学员名单（自建身份：学员不是企业员工，需要单独登记） */
  const [studentsState, setStudentsState] = useState({ loading: false, error: null, items: [] })
  const [inviteState, setInviteState] = useState({ busy: false, error: null, code: '' })
  const [studentForm, setStudentForm] = useState({ name: '', phoneSuffix: '', studentNo: '' })
  const [addState, setAddState] = useState({ busy: false, error: null, result: null })
  const [statusState, setStatusState] = useState({ busy: '', error: null, result: null })

  const loadClasses = useCallback(async () => {
    setClassesState({ loading: true, error: null, items: [] })
    try {
      const data = await listClasses()
      setClassesState({
        loading: false,
        error: null,
        items: pickList(data, ['classes', 'items', 'list'])
      })
    } catch (error) {
      setClassesState({ loading: false, error, items: [] })
    }
  }, [])

  useEffect(() => {
    if (!signedIn) return
    loadClasses()
  }, [signedIn, loadClasses])

  async function handleSelect(classId) {
    setSelectedId(classId)
    setMembersState({ loading: true, error: null, items: [] })
    try {
      const data = await listClassMembers(classId)
      setMembersState({
        loading: false,
        error: null,
        items: pickList(data, ['members', 'items', 'list', 'students'])
      })
    } catch (error) {
      setMembersState({ loading: false, error, items: [] })
    }

    // 同时加载自建学员名单与班级邀请码
    loadStudents(classId)
  }

  async function handleCreate(event) {
    if (event && typeof event.preventDefault === 'function') event.preventDefault()
    const name = form.name.trim()
    if (!name) {
      setCreateState({
        busy: false,
        error: { code: 'BAD_ARGUMENT', message: '班级名称不能为空。' },
        result: null,
        unsupported: false
      })
      return
    }

    setCreateState({ busy: true, error: null, result: null, unsupported: false })
    try {
      const data = await createClass({
        name,
        note: form.note.trim(),
        client_at: new Date().toISOString()
      })
      setCreateState({ busy: false, error: null, result: data, unsupported: false })
      setForm({ name: '', note: '' })
      loadClasses()
    } catch (error) {
      const unsupported = Boolean(error && error.code === 'UNKNOWN_ACTION')
      setCreateState({ busy: false, error, result: null, unsupported })
    }
  }

  /* ---------------- 学员名单（自建身份） ---------------- */

  /** 复制邀请码。剪贴板不可用（http、隐私模式）时退回手动选中提示。 */
  const [copyHint, setCopyHint] = useState('')
  const [copyHintTone, setCopyHintTone] = useState('success')

  function copyCode(code) {
    if (!code) return
    const text = String(code)

    function done() {
      // 只走统一反馈（Toast）；页内 Alert 用于「复制失败/不支持」这类需要读的提示
      notifySuccess('已复制：' + text)
    }

    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      navigator.clipboard.writeText(text).then(done, function () {
        setCopyHintTone('warning')
        setCopyHint('复制失败，请手动记下：' + text)
      })
      return
    }
    setCopyHintTone('warning')
    setCopyHint('当前环境不支持自动复制，请手动记下：' + text)
  }

  /** 为指定班级生成/获取邀请码（旧班级可能还没有） */
  async function handleGenerateFor(classId) {
    if (!classId) return
    setInviteState({ busy: true, error: null, code: '' })
    try {
      const data = await getClassInviteCode(classId, false)
      setInviteState({ busy: false, error: null, code: data.invite_code || '' })
      if (data.invite_code) {
        setCopyHintTone('success')
        setCopyHint('已生成邀请码：' + data.invite_code)
        window.setTimeout(() => setCopyHint(''), 3000)
      }
      loadClasses()
    } catch (error) {
      setInviteState({ busy: false, error, code: '' })
    }
  }

  /** 加载某班学员名单 + 邀请码。两者一起取，避免学员拿着旧码登录失败。 */
  async function loadStudents(classId) {
    if (!classId) return
    setStudentsState({ loading: true, error: null, items: [] })
    setInviteState({ busy: true, error: null, code: '' })

    try {
      const data = await listStudents(classId)
      setStudentsState({
        loading: false,
        error: null,
        items: pickList(data, ['items', 'students', 'list'])
      })
    } catch (error) {
      setStudentsState({ loading: false, error, items: [] })
    }

    try {
      const invite = await getClassInviteCode(classId, false)
      setInviteState({ busy: false, error: null, code: invite.invite_code || '' })
    } catch (error) {
      setInviteState({ busy: false, error, code: '' })
    }
  }

  async function handleRotateInvite() {
    if (!selectedId) return
    setInviteState({ busy: true, error: null, code: inviteState.code })
    try {
      const data = await getClassInviteCode(selectedId, true)
      setInviteState({ busy: false, error: null, code: data.invite_code || '' })
      // 重置后已登记学员的邀请码也同步更新，重新拉一次名单
      loadStudents(selectedId)
    } catch (error) {
      setInviteState({ busy: false, error, code: inviteState.code })
    }
  }

  async function handleAddStudent(event) {
    if (event && typeof event.preventDefault === 'function') event.preventDefault()
    if (!selectedId) return

    const name = studentForm.name.trim()
    const phoneSuffix = studentForm.phoneSuffix.replace(/\D/g, '')

    if (!name) {
      setAddState({ busy: false, error: { code: 'EMPTY_NAME', message: '姓名不能为空' }, result: null })
      return
    }
    if (phoneSuffix.length !== 4) {
      setAddState({
        busy: false,
        error: { code: 'PHONE_SUFFIX_INVALID', message: '手机号后四位必须是 4 位数字' },
        result: null
      })
      return
    }

    setAddState({ busy: true, error: null, result: null })
    try {
      const data = await addStudent(selectedId, name, phoneSuffix, studentForm.studentNo.trim())
      setAddState({ busy: false, error: null, result: data })
      setStudentForm({ name: '', phoneSuffix: '', studentNo: '' })
      loadStudents(selectedId)
    } catch (error) {
      setAddState({ busy: false, error, result: null })
    }
  }

  async function handleToggleStatus(student) {
    const id = String((student && (student._id || student.id)) || '')
    if (!id) return
    const next = String(student.status || 'active') === 'active' ? 'disabled' : 'active'

    setStatusState({ busy: id, error: null, result: null })
    try {
      const data = await setStudentStatus(id, next)
      setStatusState({ busy: '', error: null, result: data })
      loadStudents(selectedId)
    } catch (error) {
      setStatusState({ busy: '', error, result: null })
    }
  }

  if (!signedIn) {
    return <LoginRequired me={me} title="登录后管理班级" />
  }

  const classes = classesState.items
  // 列表搜索（本地过滤）：班级按名称/邀请码；学员按姓名/学号/手机后四位
  const [classKeyword, setClassKeyword] = useState('')
  const [studentKeyword, setStudentKeyword] = useState('')
  const visibleClasses = (() => {
    const kw = String(classKeyword || '').trim().toLowerCase()
    if (!kw) return classes
    return classes.filter((c) => {
      const hay = [c && (c.name || c.class_name || c.title), c && c.invite_code].filter(Boolean).join(' ').toLowerCase()
      return hay.includes(kw)
    })
  })()
  const visibleStudents = (() => {
    const kw = String(studentKeyword || '').trim().toLowerCase()
    if (!kw) return studentsState.items
    return studentsState.items.filter((s) => {
      const hay = [s && s.name, s && s.student_no, s && (s.phone_suffix || s.phone_last4 || s.phoneSuffix)].filter(Boolean).join(' ').toLowerCase()
      return hay.includes(kw)
    })
  })()
  const members = membersState.items
  const selectedClass = classes.find((item) => classIdOf(item) === selectedId) || null
  const selectedName = selectedClass
    ? readText(selectedClass, ['name', 'title', 'class_name']) || selectedId
    : selectedId

  const classColumns = [
    {
      title: '班级',
      key: 'name',
      render: (_, item) => (
        <div>
          <Typography.Text strong>
            {readText(item, ['name', 'title', 'class_name']) || '未命名班级'}
          </Typography.Text>
          {item && item.note ? (
            <Typography.Text type="secondary" style={{ display: 'block', fontSize: 12 }}>
              {String(item.note)}
            </Typography.Text>
          ) : null}
        </div>
      )
    },
    {
      title: '邀请码',
      key: 'invite_code',
      render: (_, item) => {
        const realId = classIdOf(item)
        const code = String((item && item.invite_code) || '')
        if (code) {
          return (
            <Space size={6}>
              <Typography.Text code strong style={{ letterSpacing: 1.5 }}>
                {code}
              </Typography.Text>
              <Button size="small" icon={<CopyOutlined />} onClick={() => copyCode(code)}>
                复制
              </Button>
            </Space>
          )
        }
        if (!realId) return <Typography.Text type="secondary">—</Typography.Text>
        return (
          <Button
            size="small"
            disabled={inviteState.busy}
            onClick={() => handleGenerateFor(realId)}
          >
            {inviteState.busy ? '生成中…' : '生成'}
          </Button>
        )
      }
    },
    {
      title: '班级 ID',
      key: 'id',
      render: (_, item) => {
        const realId = classIdOf(item)
        return (
          <Typography.Text type={realId ? undefined : 'secondary'} className="mono" style={{ fontSize: 12 }}>
            {realId || 'ID 未返回'}
          </Typography.Text>
        )
      }
    },
    {
      title: '创建时间',
      key: 'created_at',
      render: (_, item) => formatTime(item && (item.created_at || item.updated_at))
    },
    {
      title: '成员',
      key: 'action',
      render: (_, item) => {
        const realId = classIdOf(item)
        if (!realId) {
          return <Typography.Text type="secondary">缺少班级 ID，无法查询成员</Typography.Text>
        }
        const active = realId === selectedId
        return (
          <Button
            type={active ? 'primary' : 'default'}
            size="small"
            icon={<TeamOutlined />}
            onClick={() => handleSelect(realId)}
          >
            {active ? '已选中' : '查看成员'}
          </Button>
        )
      }
    }
  ]

  const studentColumns = [
    {
      title: '姓名',
      key: 'name',
      render: (_, student) => student.name || '—'
    },
    {
      title: '手机后四位',
      key: 'phone_suffix',
      render: (_, student) => <span className="mono">{student.phone_suffix || '—'}</span>
    },
    {
      title: '学号',
      key: 'student_no',
      render: (_, student) => <span className="mono">{student.student_no || '—'}</span>
    },
    {
      title: '状态',
      key: 'status',
      render: (_, student) => {
        const active = String(student.status || 'active') === 'active'
        return (
          <Space size={4}>
            <Tag color={active ? 'green' : 'red'}>{active ? '启用' : '已停用'}</Tag>
            {student.has_session ? <Typography.Text type="secondary">已登录</Typography.Text> : null}
          </Space>
        )
      }
    },
    {
      title: '最近登录',
      key: 'last_login_at',
      render: (_, student) => (
        <Typography.Text type="secondary">{student.last_login_at || '从未'}</Typography.Text>
      )
    },
    {
      title: '操作',
      key: 'toggle',
      render: (_, student) => {
        const id = String(student._id || student.id || '')
        const active = String(student.status || 'active') === 'active'
        return (
          <Button
            size="small"
            danger={active}
            onClick={() => handleToggleStatus(student)}
            disabled={statusState.busy === id}
          >
            {statusState.busy === id ? '处理中…' : active ? '停用' : '恢复'}
          </Button>
        )
      }
    }
  ]

  const memberColumns = [
    {
      title: '姓名',
      key: 'name',
      render: (_, member) => readText(member, ['name', 'nickname', 'student_name']) || '—'
    },
    {
      title: '账号',
      key: 'account',
      render: (_, member) => (
        <span className="mono">
          {readText(member, ['username', 'login', 'account', 'uid']) || '—'}
        </span>
      )
    },
    {
      title: '角色',
      key: 'role',
      render: (_, member) => readText(member, ['role', 'member_role']) || '—'
    },
    {
      title: '加入时间',
      key: 'joined_at',
      render: (_, member) => formatTime(member && (member.joined_at || member.created_at))
    }
  ]

  return (
    <>
      {copyHint ? (
        <Alert type={copyHintTone} showIcon message={copyHint} style={{ marginBottom: 12 }} />
      ) : null}
      {classesState.error ? (
        <ErrorBanner error={classesState.error} title="班级列表加载失败" onRetry={loadClasses} />
      ) : null}

      {classesState.loading ? <LoadingBlock message="正在加载班级…" /> : null}

      <Card
        className="admin-classes__create"
        title={
          <Space size={8}>
            <PlusOutlined style={{ color: '#1677ff' }} />
            <span>新建班级</span>
          </Space>
        }
        extra={
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            调用 class.create · 未实现会如实提示
          </Typography.Text>
        }
        style={{ marginBottom: 16 }}
      >
        <Form layout="vertical" onFinish={handleCreate} style={{ maxWidth: 720 }}>
          <Space wrap align="end" size={12}>
            <Form.Item
              label="班级名称（必填）"
              required
              style={{ marginBottom: 0, width: 320 }}
            >
              <Input
                value={form.name}
                onChange={(event) => setForm({ ...form, name: event.target.value })}
                placeholder="例如：2026 省考申论冲刺 A 班"
                maxLength={60}
              />
            </Form.Item>
            <Form.Item label="备注" style={{ marginBottom: 0, width: 240 }}>
              <Input
                value={form.note}
                onChange={(event) => setForm({ ...form, note: event.target.value })}
                placeholder="选填"
                maxLength={120}
              />
            </Form.Item>
            <Button type="primary" htmlType="submit" loading={createState.busy} icon={<PlusOutlined />}>
              {createState.busy ? '创建中…' : '创建班级'}
            </Button>
          </Space>
        </Form>

        <div style={{ marginTop: 12 }}>
          {createState.unsupported ? (
            <Alert
              type="error"
              showIcon
              message="后端未实现"
              description={
                <span>
                  <Tag>{createState.error && createState.error.code}</Tag>
                  云函数 api 未登记 action class.create，本次新建未生效。
                </span>
              }
            />
          ) : null}

          {createState.error && !createState.unsupported ? (
            <ErrorBanner error={createState.error} title="创建班级失败" />
          ) : null}

          {createState.result ? (
            <Alert
              type="success"
              showIcon
              message={
                <span>
                  班级已创建
                  {createState.result.name ? '：' + createState.result.name : ''}
                </span>
              }
              description={
                createState.result.invite_code ? (
                  <Space direction="vertical" size={6}>
                    <Space size={8}>
                      <span>邀请码：</span>
                      <Typography.Text strong style={{ fontSize: 18, letterSpacing: 3 }}>
                        {createState.result.invite_code}
                      </Typography.Text>
                      <Button
                        size="small"
                        icon={<CopyOutlined />}
                        onClick={() => copyCode(createState.result.invite_code)}
                      >
                        复制
                      </Button>
                    </Space>
                    <Typography.Text type="secondary">
                      把邀请码发给学员，配合「姓名 + 手机后四位」即可在学员端登录。随时可在下方班级列表里查看或重置。
                    </Typography.Text>
                  </Space>
                ) : (
                  '后端未返回邀请码（可能是旧数据）。请在下方列表该班级行的「邀请码」列点「生成」。'
                )
              }
            />
          ) : null}
        </div>
      </Card>

      {!classesState.loading && !classesState.error && classes.length === 0 ? (
        <EmptyState
          message="暂无班级"
          hint="班级由管理员创建；若创建接口未实现，需要后端补齐 class.create。"
          actionLabel="刷新列表"
          onAction={loadClasses}
        />
      ) : null}

      {!classesState.loading && !classesState.error && classes.length > 0 ? (
        <Card
          className="admin-classes"
          title={`班级列表（${classes.length}）`}
          extra={
            <Space size={8}>
              <Input.Search
                allowClear
                size="small"
                style={{ width: 200 }}
                placeholder="搜索班级 / 邀请码"
                value={classKeyword}
                onChange={(event) => setClassKeyword(event.target.value)}
              />
              <Button icon={<ReloadOutlined />} loading={classesState.loading} onClick={loadClasses}>
                刷新
              </Button>
            </Space>
          }
          styles={{ body: { padding: 0 } }}
          style={{ marginBottom: 16 }}
        >
          <Table
            className="admin-classes__table"
            size="middle"
            rowKey={(item, index) => classIdOf(item) || `row-${index}`}
            columns={classColumns}
            dataSource={visibleClasses}
            pagination={false}
            locale={{ emptyText: classKeyword.trim() ? '没有匹配的班级，清空搜索关键字试试' : '还没有班级，先在上方创建' }}
            rowClassName={(item) => (classIdOf(item) === selectedId ? 'admin-classes__row--active' : '')}
            scroll={{ x: 'max-content' }}
          />
        </Card>
      ) : null}

      {selectedId ? (
        <Card
          className="admin-classes__students"
          title="学员名单（自建身份）"
          extra={
            <Space size={8}>
              <Input.Search
                allowClear
                size="small"
                style={{ width: 200 }}
                placeholder="搜索学员 / 学号 / 手机后四位"
                value={studentKeyword}
                onChange={(event) => setStudentKeyword(event.target.value)}
              />
              <Typography.Text type="secondary">{selectedName}</Typography.Text>
            </Space>
          }
          style={{ marginBottom: 16 }}
        >
          <Alert
            type="info"
            showIcon
            icon={<SafetyCertificateOutlined />}
            style={{ marginBottom: 14 }}
            message={
              <Space size={8} wrap>
                <span>班级邀请码：</span>
                {inviteState.busy ? (
                  <Typography.Text type="secondary">读取中…</Typography.Text>
                ) : inviteState.code ? (
                  <Typography.Text strong copyable style={{ fontSize: 16, letterSpacing: 2 }}>
                    {inviteState.code}
                  </Typography.Text>
                ) : (
                  <Typography.Text type="secondary">未生成</Typography.Text>
                )}
                <Button
                  size="small"
                  onClick={handleRotateInvite}
                  disabled={inviteState.busy}
                >
                  {inviteState.busy ? '处理中…' : '重置邀请码'}
                </Button>
              </Space>
            }
            description="学员用「邀请码 + 姓名 + 手机后四位」在 #/student/login 自助登录，不需要发账号密码。重置后旧码立即失效，已登记学员的邀请码会同步更新。"
          />

          {inviteState.error ? (
            <ErrorBanner error={inviteState.error} title="邀请码读取失败" />
          ) : null}

          <Form
            layout="vertical"
            onFinish={handleAddStudent}
            style={{ marginTop: 4, marginBottom: 8 }}
          >
            <Space wrap align="end" size={12}>
              <Form.Item label="姓名（必填）" required style={{ marginBottom: 0, width: 180 }}>
                <Input
                  value={studentForm.name}
                  onChange={(event) => setStudentForm({ ...studentForm, name: event.target.value })}
                  placeholder="与学员证件一致"
                  maxLength={30}
                />
              </Form.Item>
              <Form.Item label="手机号后四位（必填）" required style={{ marginBottom: 0, width: 180 }}>
                <Input
                  inputMode="numeric"
                  maxLength={4}
                  value={studentForm.phoneSuffix}
                  onChange={(event) =>
                    setStudentForm({
                      ...studentForm,
                      phoneSuffix: event.target.value.replace(/\D/g, '')
                    })
                  }
                  placeholder="4 位数字"
                />
              </Form.Item>
              <Form.Item label="学号（选填）" style={{ marginBottom: 0, width: 180 }}>
                <Input
                  value={studentForm.studentNo}
                  onChange={(event) =>
                    setStudentForm({ ...studentForm, studentNo: event.target.value })
                  }
                  placeholder="内部编号"
                  maxLength={30}
                />
              </Form.Item>
              <Button type="primary" htmlType="submit" loading={addState.busy} icon={<PlusOutlined />}>
                {addState.busy ? '登记中…' : '登记学员'}
              </Button>
            </Space>
          </Form>
          <Typography.Paragraph type="secondary" style={{ fontSize: 12 }}>
            只保存手机后四位，不收集完整手机号。相同班级内姓名 + 后四位重复会被拒绝。
          </Typography.Paragraph>

          {addState.error ? <ErrorBanner error={addState.error} title="登记失败" /> : null}

          {addState.result ? (
            <Alert
              type="success"
              showIcon
              style={{ marginBottom: 12 }}
              message={`已登记：${addState.result.student.name}（手机后四位 ${addState.result.student.phone_suffix}）`}
              description={addState.result.note}
            />
          ) : null}

          {statusState.error ? <ErrorBanner error={statusState.error} title="状态更新失败" /> : null}

          {studentsState.error ? (
            <ErrorBanner
              error={studentsState.error}
              title="学员名单加载失败"
              onRetry={() => loadStudents(selectedId)}
            />
          ) : null}
          {studentsState.loading ? <LoadingBlock message="正在加载学员名单…" /> : null}
          {!studentsState.loading && !studentsState.error && studentsState.items.length === 0 ? (
            <EmptyState message="该班级还没有登记学员" hint="用上方表单登记，学员才能登录。" />
          ) : null}

          {!studentsState.loading && !studentsState.error && studentsState.items.length > 0 ? (
            <Table
              className="admin-classes__students-table"
              size="small"
              rowKey={(student, index) => String(student._id || student.id || `student-${index}`)}
              columns={studentColumns}
              dataSource={visibleStudents}
              pagination={false}
              locale={{ emptyText: studentKeyword.trim() ? '没有匹配的学员，清空搜索关键字试试' : '该班级还没有登记学员' }}
              scroll={{ x: 'max-content' }}
            />
          ) : null}
        </Card>
      ) : null}

      {selectedId ? (
        <Card
          className="admin-classes__members"
          title="成员名单"
          extra={<Typography.Text type="secondary">{selectedName}</Typography.Text>}
        >
          {membersState.error ? (
            <ErrorBanner
              error={membersState.error}
              title="成员加载失败"
              onRetry={() => handleSelect(selectedId)}
            />
          ) : null}
          {membersState.loading ? <LoadingBlock message="正在加载成员…" /> : null}
          {!membersState.loading && !membersState.error && members.length === 0 ? (
            <EmptyState
              message="该班级暂无成员"
              hint="成员关系由后端维护；本页只展示，不提供本地增删。"
            />
          ) : null}
          {!membersState.loading && !membersState.error && members.length > 0 ? (
            <Table
              className="admin-classes__members-table"
              size="small"
              rowKey={(member, index) =>
                String((member && (member._id || member.id || member.uid)) || `member-${index}`)
              }
              columns={memberColumns}
              dataSource={members}
              pagination={false}
              scroll={{ x: 'max-content' }}
            />
          ) : null}
        </Card>
      ) : null}
    </>
  )
}
