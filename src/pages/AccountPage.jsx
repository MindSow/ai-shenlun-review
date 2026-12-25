/**
 * 身份页（#/account）—— 任何已登录用户都能进入，**只读**。
 *
 * 用途：告诉用户「我是谁、我的角色是什么、角色从哪里来」。
 * 角色未登记或登记错时，这里能直接看到原因（users 记录是否存在、role 是否为空），
 * 但**不提供任何写入入口**——角色分配属于管理员在后台的操作，
 * 前端不应存在任何能修改角色的通道。
 */
import { useCallback, useEffect, useState } from 'react'
import {
  Alert,
  Button,
  Card,
  Descriptions,
  Space,
  Tag,
  Typography
} from 'antd'
import { LoginRequired } from '../components/AppShell.jsx'
import ErrorBanner from '../components/ErrorBanner.jsx'
import LoadingBlock from '../components/LoadingBlock.jsx'
import { getUserMe, setUserRole } from '../lib/api.js'
import { ROLE_HINT, ROLE_LABEL, ROLES } from '../lib/constants.js'

const ROLE_TAG_COLOR = Object.freeze({
  [ROLES.ADMIN]: 'blue',
  [ROLES.TEACHER]: 'green',
  [ROLES.STUDENT]: 'purple'
})

export default function AccountPage({ route, me, onNavigate, onIdentityChanged }) {
  const signedIn = Boolean(me && me.signedIn)
  const [state, setState] = useState({ loading: false, error: null, data: null })
  const [busyRole, setBusyRole] = useState('')
  const [writeError, setWriteError] = useState(null)
  const [writeResult, setWriteResult] = useState(null)
  // 记住被 LAST_ADMIN_PROTECTED 拦下的目标角色，用于展示「确认降级」按钮
  const [pendingRole, setPendingRole] = useState('')

  const load = useCallback(async () => {
    if (!signedIn) return
    setState({ loading: true, error: null, data: null })
    try {
      const data = await getUserMe()
      setState({ loading: false, error: null, data })
    } catch (error) {
      setState({ loading: false, error, data: null })
    }
  }, [signedIn])

  useEffect(() => {
    load()
  }, [load])

  const handleSetRole = useCallback(
    async (role, confirmSelfDemote) => {
      setBusyRole(role)
      setWriteError(null)
      setWriteResult(null)
      try {
        const result = await setUserRole(undefined, role, {
          confirmSelfDemote: confirmSelfDemote === true
        })
        setWriteResult(result)
        await load()
        // 通知顶层 App 重新读角色，否则导航与页面仍按旧角色渲染
        if (typeof onIdentityChanged === 'function') {
          await onIdentityChanged()
        }
      } catch (error) {
        setPendingRole(error && error.code === 'LAST_ADMIN_PROTECTED' ? role : '')
        setWriteError({
          code: error.code || 'SET_ROLE_FAILED',
          message: error.message,
          detail: error.detail
        })
      } finally {
        setBusyRole('')
      }
    },
    [load, onIdentityChanged]
  )

  if (!signedIn) {
    return <LoginRequired me={me} title="登录后查看身份" />
  }

  const data = state.data
  const currentRole = data && data.role ? data.role : ''
  const roleSource = data && data.role_source ? data.role_source : ''
  const rowMissing = roleSource === 'users.row_missing'

  return (
    <>
      <Space style={{ marginBottom: 12, display: 'flex', justifyContent: 'flex-end' }}>
        <Button onClick={load} loading={state.loading}>
          刷新身份
        </Button>
        <Button onClick={() => onNavigate('#/')}>返回首页</Button>
      </Space>

      {state.loading ? <LoadingBlock message="正在读取身份…" /> : null}

      {state.error ? (
        <ErrorBanner
          code={state.error.code}
          message={state.error.message}
          title="身份读取失败"
          onRetry={load}
        />
      ) : null}

      {data ? (
        <Card title="当前身份" style={{ marginBottom: 16 }}>
          <Descriptions column={1} size="small" bordered>
            <Descriptions.Item label="员工 ID">
              <span className="mono">{data.uid || '—'}</span>
            </Descriptions.Item>
            <Descriptions.Item label="姓名">{data.name || '—'}</Descriptions.Item>
            <Descriptions.Item label="角色">
              {currentRole ? (
                <Space wrap>
                  <Tag color={ROLE_TAG_COLOR[currentRole] || 'default'}>
                    {ROLE_LABEL[currentRole] || currentRole}
                  </Tag>
                  <Typography.Text type="secondary">{ROLE_HINT[currentRole] || ''}</Typography.Text>
                </Space>
              ) : (
                <Tag color="orange">未登记</Tag>
              )}
            </Descriptions.Item>
            <Descriptions.Item label="角色来源">
              <span className="mono">{roleSource || '—'}</span>
            </Descriptions.Item>
            <Descriptions.Item label="users 记录">
              {data.user_record_exists ? '存在' : <Tag color="red">不存在</Tag>}
            </Descriptions.Item>
          </Descriptions>

          {!currentRole ? (
            <Alert
              type="warning"
              showIcon
              style={{ marginTop: 12 }}
              message="角色未登记，业务功能暂不可用"
              description={
                <div>
                  <p style={{ marginBottom: 6 }}>
                    {rowMissing
                      ? '后端 users 表里没有你的员工记录。请把下面的员工 ID 交给管理员，由其在后台建立记录并分配角色。'
                      : 'users 记录存在，但 role 字段为空或不在允许范围内（student / teacher / admin）。'}
                  </p>
                  <p style={{ marginBottom: 0 }}>
                    你的员工 ID：<span className="mono">{data.uid || '（未返回）'}</span>
                  </p>
                </div>
              }
            />
          ) : null}
        </Card>
      ) : null}

      <Card title="修改角色" style={{ marginBottom: 16 }}>
        {data && data.can_manage_roles ? (
          <Alert
            type="info"
            showIcon
            style={{ marginBottom: 12 }}
            message="你是管理员，可以修改自己的角色"
            description="切换后导航与页面会立即按新角色重绘。若用于测试学员端或老师端，随时可以切回管理员。"
          />
        ) : data && data.can_self_assign ? (
          <Alert
            type="warning"
            showIcon
            style={{ marginBottom: 12 }}
            message="系统尚未初始化管理员"
            description="当前系统里一个管理员都没有，因此允许你给自己设定角色（初始化规则）。一旦存在管理员，这条通道会自动关闭，改角色需由管理员操作。"
          />
        ) : (
          <Alert
            type="warning"
            showIcon
            style={{ marginBottom: 12 }}
            message="你的角色由管理员分配"
            description={
              <span>
                系统里已有管理员，普通用户不能自行改角色。请把员工 ID{' '}
                <span className="mono">{data ? data.uid : ''}</span> 交给管理员处理。
              </span>
            }
          />
        )}

        {writeError ? (
          <ErrorBanner code={writeError.code} message={writeError.message} title="角色修改失败" />
        ) : null}

        {writeError && writeError.detail ? (
          <pre className="mono" style={{ whiteSpace: 'pre-wrap', marginTop: 8 }}>
            {JSON.stringify(writeError.detail, null, 2)}
          </pre>
        ) : null}

        {writeResult ? (
          <Alert
            type="success"
            showIcon
            style={{ marginBottom: 12 }}
            message={
              <span>
                角色已从「{ROLE_LABEL[writeResult.from_role] || writeResult.from_role || '未登记'}」
                改为「<strong>{ROLE_LABEL[writeResult.role] || writeResult.role}</strong>」
              </span>
            }
            description={
              <span>
                回读确认：{writeResult.readback_ok ? '一致' : '不一致，请刷新'}；
                审计留痕：{writeResult.audit_recorded ? '已写入' : '未写入'}
                {writeResult.note ? '。' + writeResult.note : ''}
              </span>
            }
          />
        ) : null}

        {writeError && writeError.code === 'LAST_ADMIN_PROTECTED' && pendingRole ? (
          <Alert
            type="warning"
            showIcon
            style={{ marginBottom: 12 }}
            message="你是唯一的系统管理员"
            description={
              <div>
                <p>
                  降级为「{ROLE_LABEL[pendingRole] || pendingRole}」后，系统会短暂没有管理员。
                  这**不是**死锁——初始化通道会重新打开，你可以随时回到本页把自己设回管理员。
                </p>
                <Space wrap>
                  <Button
                    danger
                    disabled={Boolean(busyRole)}
                    onClick={() => handleSetRole(pendingRole, true)}
                  >
                    确认降级为{ROLE_LABEL[pendingRole] || pendingRole}
                  </Button>
                  <Button
                    disabled={Boolean(busyRole)}
                    onClick={() => {
                      setPendingRole('')
                      setWriteError(null)
                    }}
                  >
                    取消
                  </Button>
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    确认后会写入审计日志（标记 self_demote_last_admin）。
                  </Typography.Text>
                </Space>
              </div>
            }
          />
        ) : null}

        <Space wrap size={[8, 8]}>
          {Object.values(ROLES).map((role) => (
            <Button
              key={role}
              type={role === currentRole ? 'primary' : 'default'}
              disabled={
                Boolean(busyRole) ||
                role === currentRole ||
                !(data && (data.can_manage_roles || data.can_self_assign))
              }
              loading={busyRole === role}
              onClick={() => handleSetRole(role)}
            >
              {busyRole === role
                ? '写入中…'
                : role === currentRole
                  ? `当前：${ROLE_LABEL[role]}`
                  : `切换为${ROLE_LABEL[role]}`}
            </Button>
          ))}
        </Space>

        <ul className="muted" style={{ marginTop: 12, paddingLeft: 18 }}>
          {Object.values(ROLES).map((role) => (
            <li key={`hint-${role}`}>{ROLE_HINT[role]}</li>
          ))}
        </ul>
        <Typography.Paragraph type="secondary" style={{ marginBottom: 0 }}>
          权限判定全部在云函数完成；页面上按钮可不可点只是提示，真正的放行由后端决定。
          每次修改都会写入 <code>audit_logs</code>。
        </Typography.Paragraph>
      </Card>
    </>
  )
}
