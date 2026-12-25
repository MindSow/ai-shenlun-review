import React, { Suspense, lazy, useCallback, useEffect, useMemo, useState } from 'react'
import { Alert, Button, Card, Result, Space, Tag, Typography } from 'antd'
import { LoginOutlined, ReadOutlined } from '@ant-design/icons'
import { ROLES, ROLE_HOME, ROLE_LABEL, canTransition } from './lib/constants.js'
import { getIdentity, login } from './lib/ses.js'
import { getUserMe, setUserRole, readStudentToken } from './lib/api.js'
import AppShell from './components/AppShell.jsx'
import LoadingBlock from './components/LoadingBlock.jsx'
import ErrorBanner from './components/ErrorBanner.jsx'

import { handleDynamicImportFailure } from './lib/staleChunk.js'

/**
 * 按路由懒加载页面：每个页面打成独立分包，浏览器只下载当前角色/当前页面需要的代码，
 * 不再把管理端、学员端、老师端全部页面塞进首包（首包减少约 30%，切换页面时才拉取对应分包）。
 * 动态 import 失败（版本更新后旧分包已下线）时走统一兜底：自动刷新一次页面；
 * 冷却期内仍失败则由 PageLoadBoundary 显示错误与手动刷新入口，避免整页白屏。
 */
function lazyPage(loader) {
  return lazy(() =>
    loader().catch((error) => {
      handleDynamicImportFailure(error, typeof window !== 'undefined' ? window : undefined)
      throw error
    })
  )
}

const StudentAssignments = lazyPage(() => import('./pages/student/StudentAssignments.jsx'))
const StudentPaperDetail = lazyPage(() => import('./pages/student/StudentPaperDetail.jsx'))
const StudentSubmit = lazyPage(() => import('./pages/student/StudentSubmit.jsx'))
const StudentReports = lazyPage(() => import('./pages/student/StudentReports.jsx'))
const TeacherQueue = lazyPage(() => import('./pages/teacher/TeacherQueue.jsx'))
const TeacherReview = lazyPage(() => import('./pages/teacher/TeacherReview.jsx'))
const TeacherPaperReview = lazyPage(() => import('./pages/teacher/TeacherPaperReview.jsx'))
const AdminClasses = lazyPage(() => import('./pages/admin/AdminClasses.jsx'))
const AdminAssignments = lazyPage(() => import('./pages/admin/AdminAssignments.jsx'))
const AdminPaperDetail = lazyPage(() => import('./pages/admin/AdminPaperDetail.jsx'))
const AdminQuestionDetail = lazyPage(() => import('./pages/admin/AdminQuestionDetail.jsx'))
const AdminRubrics = lazyPage(() => import('./pages/admin/AdminRubrics.jsx'))
const AdminStats = lazyPage(() => import('./pages/admin/AdminStats.jsx'))
const AdminOps = lazyPage(() => import('./pages/admin/AdminOps.jsx'))
const AdminReports = lazyPage(() => import('./pages/admin/AdminReports.jsx'))
const AdminSettings = lazyPage(() => import('./pages/admin/AdminSettings.jsx'))
const ReportView = lazyPage(() => import('./pages/ReportView.jsx'))
const AccountPage = lazyPage(() => import('./pages/AccountPage.jsx'))
const AiGradePage = lazyPage(() => import('./pages/AiGradePage.jsx'))
const StudentLogin = lazyPage(() => import('./pages/student/StudentLogin.jsx'))

/** 页面分包加载失败时的错误边界：显示原因与手动刷新按钮，不整页白屏 */
class PageLoadBoundary extends React.Component {
  constructor(props) {
    super(props)
    this.state = { error: null }
  }
  static getDerivedStateFromError(error) {
    return { error }
  }
  render() {
    if (!this.state.error) return this.props.children
    return (
      <Card>
        <Result
          status="warning"
          title="页面加载失败"
          subTitle={(this.state.error && this.state.error.message) || '页面资源加载失败，请刷新后重试'}
          extra={
            <Button type="primary" onClick={() => window.location.reload()}>
              刷新页面
            </Button>
          }
        />
      </Card>
    )
  }
}

/** 统一包裹懒加载页面：Suspense 加载态 + 加载失败边界 */
function SuspendedPage({ component: Component, ...props }) {
  return (
    <PageLoadBoundary>
      <Suspense fallback={<div style={{ padding: 24 }}><LoadingBlock message="正在加载页面…" /></div>}>
        <Component {...props} />
      </Suspense>
    </PageLoadBoundary>
  )
}

/**
 * 采分点库「前后端契约」说明：原先占内容区顶部一整张卡片，现收进顶栏标题旁的悬浮提示。
 * 内容为开发/运维向的接口说明（列表/导入/模板实例化/命令行导入器）。
 */
const RUBRIC_CONTRACT_TIP = [
  '列表：页面调用 api.listRubrics()，底层为云函数 action rubric.list。',
  '导入：页面调用 api.importRubric(payload)，底层为 rubric.import；payload 为 { rubric, source }。',
  '模板实例化：页面按题型模板 + 逐题内容要点在本机实例化（复用 rubricTemplate.instantiateTemplate），经四项校验后调用 rubric.import 冻结入库并绑定题目；同版本同内容可直接复用，不伪造成功。',
  '命令行导入器：scripts/rubric/import.mjs，产出 rubric.json + 校验报告。'
].join('\n')

/**
 * hash 路由：不引入 react-router。
 * 路由表把「路径模式 + 页面组件 + 允许角色」写在一处，避免散落。
 */
const ROUTES = [
  // 学员区：用自建 token 进入（学员没有员工身份，不能走 roles 判定）
  { pattern: '#/student/assignments', name: 'student.assignments', component: StudentAssignments, roles: [ROLES.STUDENT], nav: true, studentArea: true, title: '我的作业' },
  // 学员试卷详情：先给定资料，下面按题号排列各题（从「我的作业」按试卷列表点进）
  { pattern: '#/student/paper/:id', name: 'student.paper', component: StudentPaperDetail, roles: [ROLES.STUDENT], nav: false, studentArea: true, title: '试卷详情' },
  { pattern: '#/student/submit', name: 'student.submit', component: StudentSubmit, roles: [ROLES.STUDENT], nav: true, studentArea: true, title: '上传作答' },
  { pattern: '#/student/reports', name: 'student.reports', component: StudentReports, roles: [ROLES.STUDENT], nav: true, studentArea: true, title: '我的报告' },
  // 审核队列/工作台：后端 review.get / review.save 允许管理员与老师共同使用（AI 初批页两个角色都能进，
  // 管理员从这里跳审核工作台不能只给老师；否则前端会先拦成 403，与后端权限不一致）
  { pattern: '#/teacher/queue', name: 'teacher.queue', component: TeacherQueue, roles: [ROLES.TEACHER, ROLES.ADMIN], nav: true, title: '待审核队列' },
  { pattern: '#/teacher/review/:id', name: 'teacher.review', component: TeacherReview, roles: [ROLES.TEACHER, ROLES.ADMIN], nav: false, title: '审核工作台' },
  // 整卷批阅：学员整份提交后按整份试卷逐题 OCR 转写 / AI 初批 / 终审，全部确认后生成整卷报告
  { pattern: '#/teacher/paper-review/:id', name: 'teacher.paperReview', component: TeacherPaperReview, roles: [ROLES.TEACHER, ROLES.ADMIN], nav: false, title: '整卷批阅' },
  // AI 初批工作台：老师与管理员都可用（模型只取证，分数后端算）
  { pattern: '#/ai-grade', name: 'ai.grade', component: AiGradePage, roles: [ROLES.TEACHER, ROLES.ADMIN], nav: true, title: 'AI 初批', tipTitle: 'AI 初批口径', tip: '铁律：模型不产出任何分数；字符区间由后端在原文里定位，不采信模型报的坐标；\n取证结果 schema 不过则不生成分数，直接降级为「待人工批改」。' },
  { pattern: '#/admin/classes', name: 'admin.classes', component: AdminClasses, roles: [ROLES.ADMIN], nav: true, title: '班级管理' },
  { pattern: '#/admin/assignments', name: 'admin.assignments', component: AdminAssignments, roles: [ROLES.ADMIN], nav: true, title: '试卷库', tipTitle: '管理顺序', tip: '先建试卷，或用「手动录入（新建试卷 / AI 整理）/ 文档录入（文档清洗标准包）」录入题目（给定资料在试卷上共享一份；没有采分点的题可只导入题目稍后补）→ 录入题目后再到题后提醒「导入采分点」→ 逐题导入采分点 → 进入题目详情发布给班级。\n\n采分点逐题附在题目后面，不是建试卷库的前提；但未绑定采分点的题不能发布，已发布作业的历史评分依据不会被后续采分点升级改动。' },
  // 试卷详情：按「一套试题」管理题目与共享给定资料
  { pattern: '#/admin/papers/:id', name: 'admin.paper.detail', component: AdminPaperDetail, roles: [ROLES.ADMIN], nav: false, title: '试卷详情' },
  // 题目详情：发题是「某道题」的动作，不占菜单位
  { pattern: '#/admin/questions/:id', name: 'admin.question.detail', component: AdminQuestionDetail, roles: [ROLES.ADMIN], nav: false, title: '题目详情' },
  { pattern: '#/admin/rubrics', name: 'admin.rubrics', component: AdminRubrics, roles: [ROLES.ADMIN], nav: true, title: '采分点库', tipTitle: '前后端契约', tip: RUBRIC_CONTRACT_TIP },
  // 从试卷的某道题点「导入采分点」进入：同一采分点页并预选该题
  { pattern: '#/admin/rubrics/:questionId', name: 'admin.rubrics.question', component: AdminRubrics, roles: [ROLES.ADMIN], nav: false, title: '采分点库', tipTitle: '前后端契约', tip: RUBRIC_CONTRACT_TIP },
  { pattern: '#/admin/stats', name: 'admin.stats', component: AdminStats, roles: [ROLES.ADMIN], nav: true, title: '数据统计', tipTitle: '统计口径', tip: '条形长度只用于相对比较（按该维度最大值归一），数值直接取自后端返回的计数。口径：已排除软删除记录；整卷提交按父提交计 1 份（逐题切片子提交不重复计数）。' },
  { pattern: '#/admin/ops', name: 'admin.ops', component: AdminOps, roles: [ROLES.ADMIN], nav: true, title: '运行状态' },
  { pattern: '#/admin/reports', name: 'admin.reports', component: AdminReports, roles: [ROLES.ADMIN], nav: true, title: '报告管理', tipTitle: '报告管理口径', tip: '基于老师终审确认的最终结果 + 固定标准模板，由 AI 生成贴合考生本次考试情况的个性化批改报告。\n分数、判定与证据摘句全部来自后端老师终审冻结结果；AI 只生成个性化文字点评（总体评价 / 亮点 / 逐条点评 / 薄弱点 / 靶向任务 / 寄语），不改写分数与判定。\n仅老师终审完成的提交可生成；每份提交保留一份当前报告，重新生成会覆盖并记录生成次数，删除为软删除。' },
  { pattern: '#/admin/settings', name: 'admin.settings', component: AdminSettings, roles: [ROLES.ADMIN], nav: true, title: '应用设置' },
  // 报告页角色不限：学员看自己的，老师看批改过的
  { pattern: '#/report/:id', name: 'report', component: ReportView, roles: Object.values(ROLES), nav: false, studentArea: true, title: '批改报告' },
  // 身份与角色设置：任何已登录用户都能进——角色登记错时的逃生出口
  { pattern: '#/account', name: 'account', component: AccountPage, roles: Object.values(ROLES), nav: false, anyRole: true, title: '身份与角色' },
  // 学员登录：不需要平台员工身份。学员不是企业通讯录成员，
  // 因此这条路由必须绕过角色判定（public: true），否则永远进不去。
  { pattern: '#/student/login', name: 'student.login', component: StudentLogin, roles: Object.values(ROLES), nav: false, public: true, title: '学员登录' }
]

function parseHash(hash) {
  const raw = hash && hash.startsWith('#/') ? hash : '#/'
  // 支持查询串（如 #/admin/assignments?tab=manage）：路径段照常匹配，? 之后的键值放进 route.query
  const body = raw.slice(1)
  const queryIndex = body.indexOf('?')
  const pathPart = queryIndex >= 0 ? body.slice(0, queryIndex) : body
  const query = {}
  if (queryIndex >= 0) {
    body
      .slice(queryIndex + 1)
      .split('&')
      .filter(Boolean)
      .forEach((pair) => {
        const eq = pair.indexOf('=')
        const key = decodeURIComponent(eq >= 0 ? pair.slice(0, eq) : pair)
        const value = eq >= 0 ? decodeURIComponent(pair.slice(eq + 1).replace(/\+/g, ' ')) : ''
        if (key) query[key] = value
      })
  }
  const segments = pathPart.split('/').filter(Boolean)

  for (const route of ROUTES) {
    const patternSegments = route.pattern.slice(1).split('/').filter(Boolean)
    if (patternSegments.length !== segments.length) continue

    const params = {}
    let matched = true
    for (let i = 0; i < patternSegments.length; i += 1) {
      const p = patternSegments[i]
      if (p.startsWith(':')) {
        params[p.slice(1)] = decodeURIComponent(segments[i])
      } else if (p !== segments[i]) {
        matched = false
        break
      }
    }
    if (matched) return { name: route.name, params, query }
  }
  return { name: 'not_found', params: {}, query, raw }
}

function readHash() {
  return typeof window === 'undefined' ? '#/' : window.location.hash || '#/'
}

export default function App() {
  const [hash, setHash] = useState(readHash)
  const [identity, setIdentity] = useState(null)
  const [identityError, setIdentityError] = useState(null)
  const [identityLoading, setIdentityLoading] = useState(true)
  // 角色真值来自后端 users 表（user.me）。取不到时保持 null 并显式说明，
  // 不用前端猜测角色（越权判定绝不放前端）。
  const [role, setRole] = useState(null)
  const [roleError, setRoleError] = useState(null)
  const [userName, setUserName] = useState('')
  // 系统里一个管理员都没有时，后端会打开「初始化通道」：允许本人给自己设角色。
  // 这是新账号首次进入的唯一落地路径，前端必须把入口显式给出来，
  // 否则首装状态下页面上只有一句「请联系管理员」，而管理员根本还不存在。
  const [canSelfAssign, setCanSelfAssign] = useState(false)
  const [bootstrapBusy, setBootstrapBusy] = useState(false)
  const [bootstrapError, setBootstrapError] = useState(null)

  useEffect(() => {
    const onHashChange = () => setHash(readHash())
    window.addEventListener('hashchange', onHashChange)
    if (!window.location.hash) window.location.hash = '#/'
    return () => window.removeEventListener('hashchange', onHashChange)
  }, [])

  const loadIdentity = useCallback(async () => {
    setIdentityLoading(true)
    setIdentityError(null)
    setRoleError(null)
    try {
      const me = await getIdentity(true)
      setIdentity(me)
      if (me && me.error) {
        setIdentityError({ code: me.error, message: me.login_error || '身份加载失败' })
        return
      }
      if (me && me.signedIn) {
        // 角色真值来自后端 users 表；失败时如实告知，不猜角色
        try {
          const userMe = await getUserMe()
          setRole(userMe && userMe.role ? userMe.role : null)
          setUserName(userMe && userMe.name ? userMe.name : '')
          setCanSelfAssign(Boolean(userMe && userMe.can_self_assign))
          if (!userMe || !userMe.role) {
            setRoleError({
              code: 'ROLE_UNREGISTERED',
              message:
                (userMe && userMe.role_source) === 'users.row_missing'
                  ? 'users 表里没有当前员工记录，无法确定角色'
                  : 'users 表里未登记有效角色'
            })
          }
        } catch (error) {
          setRole(null)
          setCanSelfAssign(false)
          setRoleError({ code: error.code || 'ROLE_LOOKUP_FAILED', message: error.message })
        }
      }
    } catch (error) {
      setIdentityError({ code: error.code || 'IDENTITY_FAILED', message: error.message })
    } finally {
      setIdentityLoading(false)
    }
  }, [])

  useEffect(() => {
    loadIdentity()
  }, [loadIdentity])

  const navigate = useCallback((target) => {
    if (!target) return
    if (window.location.hash === target) {
      setHash(target)
      return
    }
    window.location.hash = target
  }, [])

  const route = useMemo(() => parseHash(hash), [hash])

  const me = useMemo(
    () => ({
      signedIn: Boolean(identity && identity.signedIn),
      uid: identity && identity.uid,
      name: userName || (identity && (identity.name || identity.uid)) || '',
      picture: identity && identity.picture,
      role
    }),
    [identity, role, userName]
  )

  const matchedRoute = ROUTES.find((r) => r.name === route.name)

  // 根地址（#/、空 hash）不是页面，而是入口：按当前身份/角色落到各自首页。
  // 之前没有这条归一，直接进 #/ 会落到「页面不存在（未匹配的路由：#/）」。
  const isRootHash = !hash || hash === '#' || hash === '#/'
  const hasStudentToken = Boolean(readStudentToken())
  const roleHome =
    hasStudentToken && !(me && me.signedIn)
      ? ROLE_HOME[ROLES.STUDENT]
      : role && ROLE_HOME[role]
        ? ROLE_HOME[role]
        : ''

  useEffect(() => {
    if (identityLoading || !isRootHash || !roleHome) return
    if (window.location.hash !== roleHome) window.location.hash = roleHome
  }, [identityLoading, isRootHash, roleHome])

  const handleLogin = useCallback(async () => {
    try {
      await login()
    } catch (error) {
      setIdentityError({ code: error.code || 'LOGIN_FAILED', message: error.message || '登录未启动' })
    }
  }, [])

  // 公开路由（学员登录）：必须先于「未登录」分支渲染。
  //
  // 为什么顺序这么重要：学员不是企业员工，`ses.identity.ready()` 对他们永远是
  // signedIn:false。如果把这段放在未登录分支之后，学员只会看到「员工登录」按钮，
  // 学员端入口彻底消失——这不是样式问题，是功能不可达。
  if (matchedRoute && matchedRoute.public) {
    const PublicPage = matchedRoute.component
    return (
      <div className="app-public">
        <SuspendedPage key={hash} component={PublicPage} route={route} me={me} onNavigate={navigate} />
      </div>
    )
  }

  // 学员区（作业/提交/报告）：有自建 token 即可进入，不看员工 signedIn/role。
  //
  // 学员永远 signedIn:false，因此这些页面不能走下面的角色判定，
  // 否则学员登录成功后仍然进不到任何功能页——等于没有学员端。
  // 权限边界由云函数按 token 判定，前端这里只负责「渲染不渲染」。
  if (hasStudentToken && matchedRoute && matchedRoute.studentArea) {
    const StudentPage = matchedRoute.component
    return (
      <div className="app-student">
        <header className="app-student__bar">
          <span className="app-student__brand">
            <span className="app-brand__mark" style={{ width: 28, height: 28, flexBasis: 28, fontSize: 14, borderRadius: 8 }}>
              <ReadOutlined />
            </span>
            AI 申论批改
          </span>
          <Tag color="green" style={{ marginInlineEnd: 0 }}>
            学员
          </Tag>
          <nav className="app-student__nav">
            <Button type="text" size="small" href="#/student/assignments">
              我的作业
            </Button>
            <Button type="text" size="small" href="#/student/submit">
              上传作答
            </Button>
            <Button type="text" size="small" href="#/student/reports">
              我的报告
            </Button>
            <Button type="text" size="small" href="#/student/login">
              学员登录
            </Button>
          </nav>
        </header>
        <main className="app-student__main">
          <SuspendedPage key={hash} component={StudentPage} route={route} me={me} onNavigate={navigate} />
        </main>
      </div>
    )
  }

  if (identityLoading) {
    return (
      <div className="app-boot">
        <LoadingBlock message="正在读取员工身份…" />
      </div>
    )
  }

  // 根地址且已解析出角色：正在改写 hash，不闪现「页面不存在」
  if (isRootHash && roleHome) {
    return (
      <div className="app-boot">
        <LoadingBlock message="正在进入工作台…" />
      </div>
    )
  }

  // 未登录：只展示公开说明 + 登录入口，绝不在加载时自动跳转登录
  if (!me.signedIn) {
    return (
      <div className="app-boot">
        <Card className="app-boot__card" variant="borderless">
          <Space direction="vertical" size={16} style={{ width: '100%' }}>
            <div>
              <div className="app-brand" style={{ cursor: 'default', marginBottom: 12 }}>
                <span className="app-brand__mark">
                  <ReadOutlined />
                </span>
                <span className="app-brand__text">
                  <strong>AI 申论批改</strong>
                  <span>智能批改工作台</span>
                </span>
              </div>
              <Typography.Title level={2} className="app-boot__title">
                可审核、可追溯、可降级的批改工作流
              </Typography.Title>
              <Typography.Paragraph type="secondary" style={{ marginBottom: 0 }}>
                AI 取证初批，老师校对裁决，报告逐条可回溯到原文证据。
              </Typography.Paragraph>
            </div>
            {identityError ? (
              <ErrorBanner code={identityError.code} message={identityError.message} onRetry={loadIdentity} />
            ) : null}
            <Space wrap>
              <Button type="primary" size="large" icon={<LoginOutlined />} onClick={handleLogin}>
                员工登录
              </Button>
              <Button size="large" onClick={loadIdentity}>
                刷新身份
              </Button>
            </Space>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              当前未登录，可继续浏览公开内容；业务数据需要企业员工身份。
            </Typography.Text>
            <Button type="link" style={{ paddingInline: 0 }} onClick={() => navigate('#/student/login')}>
              我是学员，用姓名和手机后四位登录
            </Button>
          </Space>
        </Card>
      </div>
    )
  }

  // 已登录但角色未登记：**不**用任何角色兜底。
  //
  // 这里曾经写成 `role || ROLES.STUDENT`，后果是：users 表没有当前员工记录时，
  // 界面直接按「学员」渲染导航与页面，看起来像"已经进了学员角色"，
  // 把「角色未登记」这个真实状态掩盖掉了。
  // 角色是权限判定的输入，不能有默认值——未登记就必须显式呈现未登记。
  const needsRole = !role
  const roleForView = role || null
  const homeFor = (r) => (r && ROLE_HOME[r] ? ROLE_HOME[r] : '#/')

  const PageComponent = matchedRoute ? matchedRoute.component : null
  const roleAllowsPage = Boolean(role) && matchedRoute ? matchedRoute.roles.includes(role) : false

  return (
    <AppShell
      me={{ ...me, role: roleForView }}
      active={hash}
      onNavigate={navigate}
      roleUnresolved={needsRole}
      title={matchedRoute && matchedRoute.title ? matchedRoute.title : undefined}
      tip={matchedRoute && matchedRoute.tip ? matchedRoute.tip : undefined}
      tipTitle={matchedRoute && matchedRoute.tipTitle ? matchedRoute.tipTitle : undefined}
      onPickRole={(picked) => {
        setRole(picked)
        navigate(homeFor(picked))
      }}
    >
      {needsRole ? (
        <Card>
          <Typography.Title level={4} style={{ marginTop: 0 }}>
            还没有分配角色
          </Typography.Title>

          {/* 未登记角色不是错误，是首次进入的正常状态。
              这里刻意不用 ErrorBanner：红条会让人以为系统坏了，
              而实际要做的是「把第一份角色登记上」。 */}
          <Alert
            type="info"
            showIcon
            style={{ marginBottom: 12 }}
            message={`已登录为「${me.name || me.uid || '当前员工'}」，但 users 表里还没有角色记录`}
            description={
              <span>
                角色真值来自后端 <code>users</code> 表的 <code>data.role</code> 字段，前端不做越权判定，
                也不会给你任何默认角色——未登记就如实呈现未登记。
                {roleError && roleError.code ? (
                  <span style={{ display: 'block', marginTop: 6 }}>
                    后端返回：<span className="mono">[{roleError.code}]</span> {roleError.message}
                  </span>
                ) : null}
              </span>
            }
          />

          {canSelfAssign ? (
            <>
              <Typography.Paragraph>
                系统里目前<strong>一个管理员都没有</strong>，因此初始化通道是打开的：
                你现在可以给自己登记角色。一旦出现管理员，这条通道会自动关闭。
              </Typography.Paragraph>
              {bootstrapError ? (
                <ErrorBanner
                  code={bootstrapError.code}
                  message={bootstrapError.message}
                  title="角色写入失败"
                  onRetry={loadIdentity}
                />
              ) : null}
              <Space wrap style={{ marginTop: 12 }}>
                <Button
                  type="primary"
                  loading={bootstrapBusy}
                  onClick={async () => {
                    setBootstrapBusy(true)
                    setBootstrapError(null)
                    try {
                      // 只写自己的角色；真正的授权判定在云函数（初始化通道）里。
                      await setUserRole(undefined, ROLES.ADMIN)
                      await loadIdentity()
                    } catch (error) {
                      setBootstrapError({
                        code: error.code || 'SET_ROLE_FAILED',
                        message: error.message || '角色写入失败'
                      })
                    } finally {
                      setBootstrapBusy(false)
                    }
                  }}
                >
                  {bootstrapBusy ? '正在写入…' : '初始化：把自己设为管理员'}
                </Button>
                <Button onClick={() => navigate('#/account')}>打开身份页</Button>
              </Space>
              <Typography.Paragraph type="secondary" style={{ marginTop: 10, marginBottom: 0 }}>
                写入后会回读确认并记入 <code>audit_logs</code>；若不想做管理员，
                也可以在身份页里选择其他角色。
              </Typography.Paragraph>
            </>
          ) : (
            <>
              <Typography.Paragraph>
                系统里已有管理员，角色由管理员分配。请把下面的员工 ID 交给管理员：
              </Typography.Paragraph>
              <Typography.Paragraph>
                员工 ID：<span className="mono">{me.uid || '（未返回）'}</span>
              </Typography.Paragraph>
              <Button onClick={loadIdentity}>刷新身份</Button>
            </>
          )}

          <Typography.Paragraph type="secondary" style={{ marginTop: 18 }}>
            或仅本地预览界面（不写任何后端，不改变权限）：
          </Typography.Paragraph>
          <Space wrap>
            {Object.values(ROLES).map((r) => (
              <Button
                key={`local-${r}`}
                onClick={() => {
                  setRole(r)
                  navigate(ROLE_HOME[r] || '#/')
                }}
              >
                预览为{ROLE_LABEL[r]}
              </Button>
            ))}
          </Space>
        </Card>
      ) : null}

      {/* 身份页任何已登录用户都能进——角色登记错时这是唯一的逃生出口，
          所以它必须排在 needsRole 之前，且不受角色限制。 */}
      {matchedRoute && matchedRoute.anyRole ? (
        <SuspendedPage
          key={hash}
          component={PageComponent}
          route={route}
          me={{ ...me, role: roleForView }}
          onNavigate={navigate}
          onIdentityChanged={loadIdentity}
        />
      ) : /* 角色未登记时，只显示上面的引导卡片，绝不渲染任何角色页面。
             这是刻意的：角色是权限输入，没有默认值。 */
      needsRole ? null : !matchedRoute ? (
        <Card>
          <Result
            status="404"
            title="页面不存在"
            subTitle={
              <span>
                未匹配的路由：<span className="mono">{hash}</span>
              </span>
            }
            extra={
              <Button type="primary" onClick={() => navigate(homeFor(roleForView))}>
                返回首页
              </Button>
            }
          />
        </Card>
      ) : roleAllowsPage ? (
        <SuspendedPage
          key={hash}
          component={PageComponent}
          route={route}
          me={{ ...me, role: roleForView }}
          onNavigate={navigate}
          onIdentityChanged={loadIdentity}
        />
      ) : (
        <Card>
          <Result
            status="403"
            title="无权访问"
            subTitle={
              <span>
                当前角色「{ROLE_LABEL[roleForView] || roleForView}」不能打开该页面。注意：这只是界面提示，
                真正的权限由云函数校验。
              </span>
            }
            extra={
              <Button type="primary" onClick={() => navigate(homeFor(roleForView))}>
                返回我的首页
              </Button>
            }
          />
        </Card>
      )}
    </AppShell>
  )
}

/** 供页面复用的迁移提示（不改变后端裁决） */
export function transitionHint(from, to) {
  return canTransition(from, to)
}
