/**
 * 学员登录（#/student/login）。
 *
 * 为什么是这套凭证：学员是培训机构的学生，不是企业员工，拿不到平台员工身份，
 * 也没有邮箱/密码体系。老师登记名单后，学员用「姓名 + 手机后四位」登录（班级邀请码可选填，
 * 填了仍会核对），不需要机构逐个发账号。当前 C 端不强制邀请码。
 *
 * 安全边界（页面侧只是提示，真正判定在云函数）：
 * - 登录失败不区分「邀请码错」还是「姓名/手机错」，避免被用来枚举同学
 * - 凭证是云函数签发的高熵 token，存 localStorage，7 天有效
 * - 页面绝不保存姓名/手机号，登录成功后立即清空表单
 */
import { useCallback, useEffect, useState } from 'react'
import {
  Alert,
  Button,
  Card,
  Descriptions,
  Form,
  Input,
  List,
  Space,
  Spin,
  Tag,
  Typography
} from 'antd'
import { ArrowLeftOutlined, LoginOutlined, ReadOutlined } from '@ant-design/icons'
import ErrorBanner from '../../components/ErrorBanner.jsx'
import LoadingBlock from '../../components/LoadingBlock.jsx'
import {
  readStudentToken,
  studentLogin,
  studentLogout,
  studentMe,
  writeStudentToken
} from '../../lib/api.js'

const EMPTY_FORM = { inviteCode: '', name: '', phoneSuffix: '' }

export default function StudentLogin({ route, me, onNavigate }) {
  const [form, setForm] = useState(EMPTY_FORM)
  const [session, setSession] = useState({ checking: false, student: null, expiresAt: '' })
  const [login, setLogin] = useState({ busy: false, error: null, result: null })

  const checkSession = useCallback(async () => {
    const token = readStudentToken()
    if (!token) {
      setSession({ checking: false, student: null, expiresAt: '' })
      return
    }
    setSession({ checking: true, student: null, expiresAt: '' })
    try {
      const data = await studentMe()
      setSession({ checking: false, student: data.student, expiresAt: data.expires_at })
    } catch (error) {
      // 凭证失效就清掉，避免一直带着无效 token 请求
      writeStudentToken('')
      setSession({ checking: false, student: null, expiresAt: '' })
    }
  }, [])

  useEffect(() => {
    checkSession()
  }, [checkSession])

  const handleSubmit = useCallback(
    async (event) => {
      event.preventDefault()
      setLogin({ busy: true, error: null, result: null })

      const inviteCode = form.inviteCode.trim()
      const name = form.name.trim()
      const phoneSuffix = form.phoneSuffix.trim()

      if (!name || !phoneSuffix) {
        setLogin({
          busy: false,
          error: { code: 'BAD_ARGUMENT', message: '请填写姓名和手机号后四位' },
          result: null
        })
        return
      }

      try {
        const data = await studentLogin(inviteCode, name, phoneSuffix)
        writeStudentToken(data.student_token)
        // 登录成功立刻清空表单：不要把姓名/手机留在页面状态里
        setForm(EMPTY_FORM)
        setLogin({ busy: false, error: null, result: data })
        setSession({ checking: false, student: data.student, expiresAt: data.expires_at })
        // 直接进入学员作业页：登录后停在原地会让人以为没成功
        if (typeof onNavigate === 'function') {
          onNavigate('#/student/assignments')
        }
      } catch (error) {
        setLogin({ busy: false, error, result: null })
      }
    },
    [form]
  )

  const handleLogout = useCallback(async () => {
    try {
      await studentLogout()
    } catch (error) {
      // 后端失败也要清本地，否则用户无法退出
    }
    writeStudentToken('')
    setSession({ checking: false, student: null, expiresAt: '' })
    setLogin({ busy: false, error: null, result: null })
    setForm(EMPTY_FORM)
  }, [])

  const signedIn = Boolean(session.student)

  return (
    <div className="student-login">
      <Space style={{ marginBottom: 12 }}>
        <Button href="#/" icon={<ArrowLeftOutlined />}>
          返回应用首页
        </Button>
      </Space>

      <Card>
        <Space align="center" size={12} style={{ marginBottom: 4 }}>
          <span className="app-brand__mark">
            <ReadOutlined />
          </span>
          <div>
            <Typography.Title level={4} style={{ margin: 0 }}>
              学员登录
            </Typography.Title>
            <Typography.Text type="secondary">使用姓名和手机号后四位进入</Typography.Text>
          </div>
        </Space>
        <Typography.Paragraph type="secondary" style={{ marginTop: 10 }}>
          姓名和手机后四位需与老师登记的信息完全一致；班级邀请码可留空，填写时会同时核对。
          忘记信息请联系任课老师核对。
        </Typography.Paragraph>

        {session.checking ? (
          <Space style={{ padding: '8px 0' }}>
            <Spin size="small" />
            <LoadingBlock message="正在检查登录状态…" />
          </Space>
        ) : null}

        {signedIn ? (
          <Space direction="vertical" size={14} style={{ width: '100%' }}>
            <Space>
              <Typography.Text strong>已登录</Typography.Text>
              <Tag color="green">学员</Tag>
            </Space>
            <Descriptions size="small" column={1} bordered>
              <Descriptions.Item label="姓名">{session.student.name || '—'}</Descriptions.Item>
              <Descriptions.Item label="班级">
                {session.student.class_name || session.student.class_id || '—'}
              </Descriptions.Item>
              <Descriptions.Item label="学号">
                <span className="mono">{session.student.student_no || '—'}</span>
              </Descriptions.Item>
              <Descriptions.Item label="凭证到期">{session.expiresAt || '—'}</Descriptions.Item>
            </Descriptions>
            <Space wrap>
              {/*
                用 <a href> 而不是按钮 + JS 跳转：
                链接在任何情况下都能用（不依赖 onNavigate 是否传入），
                自动跳转失效时用户仍有一条明确的路可走。
              */}
              <Button type="primary" href="#/student/assignments">
                进入我的作业
              </Button>
              <Button href="#/student/submit">上传作答</Button>
              <Button href="#/student/reports">我的报告</Button>
              <Button onClick={checkSession}>刷新状态</Button>
              <Button danger onClick={handleLogout}>
                退出登录
              </Button>
            </Space>
          </Space>
        ) : (
          <Form layout="vertical" onSubmitCapture={handleSubmit} style={{ maxWidth: 480 }}>
            <Form.Item
              label="班级邀请码（可选）"
              extra="可留空：仅凭姓名 + 手机后四位登录；填写时仍会核对老师发的邀请码。"
            >
              <Input
                className="mono"
                autoComplete="off"
                spellCheck={false}
                value={form.inviteCode}
                onChange={(event) =>
                  setForm({ ...form, inviteCode: event.target.value.toUpperCase() })
                }
                placeholder="例如 AB12CD"
              />
            </Form.Item>

            <Form.Item label="姓名" required>
              <Input
                autoComplete="off"
                value={form.name}
                onChange={(event) => setForm({ ...form, name: event.target.value })}
                placeholder="与老师登记的姓名一致"
              />
            </Form.Item>

            <Form.Item label="手机号后四位" required extra="只取后四位用于核对身份，不收集完整手机号。">
              <Input
                className="mono"
                inputMode="numeric"
                autoComplete="off"
                maxLength={11}
                value={form.phoneSuffix}
                onChange={(event) =>
                  setForm({ ...form, phoneSuffix: event.target.value.replace(/\D/g, '') })
                }
                placeholder="4 位数字"
              />
            </Form.Item>

            <Button type="primary" htmlType="submit" block loading={login.busy} icon={<LoginOutlined />}>
              {login.busy ? '登录中…' : '登录'}
            </Button>
          </Form>
        )}

        {login.error ? (
          <div style={{ marginTop: 16 }}>
            <ErrorBanner
              code={login.error.code}
              message={login.error.message}
              title="登录失败"
            />
          </div>
        ) : null}

        {login.error && login.error.detail && login.error.detail.problems ? (
          <ul className="muted" style={{ paddingLeft: 18, marginTop: 8 }}>
            {login.error.detail.problems.map((problem) => (
              <li key={problem.code}>{problem.message}</li>
            ))}
          </ul>
        ) : null}

        {login.result ? (
          <Alert
            type="success"
            showIcon
            style={{ marginTop: 16 }}
            message={`登录成功：${login.result.student.name}（${
              login.result.student.class_name || login.result.student.class_id
            }）`}
            description={login.result.note}
          />
        ) : null}
      </Card>

      <Card title="说明" size="small">
        <List
          size="small"
          dataSource={[
            '学员身份独立于企业员工账号，不需要企业邮箱或员工工号。',
            '登录凭证有效期 7 天；老师停用账号后需要重新登录。',
            '班级邀请码当前可不填；若有多名同名且手机后四位相同的学员，仍需填写邀请码区分。',
            '换手机或换浏览器都需要重新登录，凭证不会自动迁移。',
            '页面不保存你的姓名和手机号，登录成功后输入框会被清空。'
          ]}
          renderItem={(item) => (
            <List.Item style={{ paddingInline: 0 }}>
              <Typography.Text type="secondary">{item}</Typography.Text>
            </List.Item>
          )}
        />
        <Typography.Paragraph type="secondary" style={{ margin: 0 }}>
          老师或管理员请到「班级管理」登记学员并查看邀请码（可选填）。
        </Typography.Paragraph>
      </Card>
    </div>
  )
}
