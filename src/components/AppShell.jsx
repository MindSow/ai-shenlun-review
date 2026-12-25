/**
 * 应用外壳（Ant Design Layout）：顶栏 + 按角色渲染的侧边导航 + 内容区。
 *
 * 由 App.jsx 在路由外层统一渲染，页面只输出内容，不再各自包一层壳。
 *
 * 铁律依据：
 * - 角色只决定「展示哪些导航」，不等同权限边界；越权一律由后端裁决。
 * - 高亮由 props.active 决定（路由归 App.jsx），组件内部不读 window.location。
 * - 角色来自后端 users.role；未返回时只提示「本地预览」，不伪造权限。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Alert,
  Avatar,
  Button,
  Drawer,
  Dropdown,
  Grid,
  Layout,
  Menu,
  Result,
  Space,
  Tag,
  Tooltip,
  Typography
} from 'antd'
import {
  AuditOutlined,
  BarChartOutlined,
  CloudUploadOutlined,
  DatabaseOutlined,
  EditOutlined,
  FileTextOutlined,
  HolderOutlined,
  IdcardOutlined,
  LoginOutlined,
  MenuFoldOutlined,
  MenuUnfoldOutlined,
  MonitorOutlined,
  ProfileOutlined,
  ReadOutlined,
  RobotOutlined,
  SettingOutlined,
  TeamOutlined,
  UserOutlined
} from '@ant-design/icons'
import { ROLE_LABEL, ROLES } from '../lib/constants.js'
import { tickPaperProcessingQueue } from '../lib/api.js'
import { login } from '../lib/ses.js'
import {
  applyNavOrder,
  clearStoredOrder,
  isCustomOrder,
  normalizeOrder,
  readStoredOrder,
  reorderHashes,
  writeStoredOrder
} from '../lib/navOrder.js'
import InfoTip from './InfoTip.jsx'

const { Header, Sider, Content } = Layout

const NAV_ITEMS = Object.freeze({
  [ROLES.STUDENT]: [
    { hash: '#/student/assignments', label: '我的作业', icon: <FileTextOutlined /> },
    { hash: '#/student/submit', label: '上传作答', icon: <CloudUploadOutlined /> },
    { hash: '#/student/reports', label: '我的报告', icon: <BarChartOutlined /> }
  ],
  [ROLES.TEACHER]: [
    { hash: '#/teacher/queue', label: '待审核队列', icon: <AuditOutlined /> },
    { hash: '#/ai-grade', label: 'AI 初批', icon: <RobotOutlined /> },
    { hash: '#/teacher/review', label: '审核工作台', icon: <EditOutlined /> }
  ],
  [ROLES.ADMIN]: [
    { hash: '#/admin/classes', label: '班级管理', icon: <TeamOutlined /> },
    { hash: '#/admin/assignments', label: '试卷库', icon: <DatabaseOutlined /> },
    { hash: '#/admin/rubrics', label: '采分点库', icon: <ProfileOutlined /> },
    { hash: '#/ai-grade', label: 'AI 初批', icon: <RobotOutlined /> },
    { hash: '#/admin/stats', label: '数据统计', icon: <BarChartOutlined /> },
    { hash: '#/admin/ops', label: '运行状态', icon: <MonitorOutlined /> },
    { hash: '#/admin/reports', label: '报告管理', icon: <FileTextOutlined /> },
    { hash: '#/admin/settings', label: '应用设置', icon: <SettingOutlined /> }
  ]
})

const ROLE_TAG_COLOR = Object.freeze({
  [ROLES.ADMIN]: 'blue',
  [ROLES.TEACHER]: 'green',
  [ROLES.STUDENT]: 'purple'
})

export default function AppShell({
  me,
  active,
  onNavigate,
  title,
  tip,
  tipTitle,
  roleUnresolved,
  children
}) {
  const role = me && me.role ? me.role : ''
  const items = NAV_ITEMS[role] || []
  const roleLabel = ROLE_LABEL[role] || '未识别角色'
  const signedIn = Boolean(me && me.signedIn)
  const userName = me && (me.name || me.uid) ? me.name || me.uid : '未命名用户'

  const [collapsed, setCollapsed] = useState(false)
  const [mobileOpen, setMobileOpen] = useState(false)
  const screens = Grid.useBreakpoint()
  const isMobile = screens.lg === false

  // 侧边导航拖拽排序：顺序按角色保存在浏览器本地；只影响展示顺序，不影响路由与权限
  const defaultHashes = useMemo(() => items.map((item) => item.hash), [items])
  const [navOrder, setNavOrder] = useState(() => normalizeOrder([], defaultHashes))
  const [draggingHash, setDraggingHash] = useState('')
  const [dragOverHash, setDragOverHash] = useState('')
  const dragMetaRef = useRef({ hash: '', suppressClickUntil: 0 })

  useEffect(() => {
    setNavOrder(readStoredOrder(role, defaultHashes))
    setDraggingHash('')
    setDragOverHash('')
  }, [role, defaultHashes])

  // 方案 A：在线页面心跳（仅教师/管理员、页面可见时运行）
  // 云应用发布通道不允许源码声明定时触发器，用「有人开着页面」等价补上定时巡检：
  // 每 50 秒调一次 paper.processing.tick，服务端 20 秒共享节流 + 无积压直接返回；
  // 页面隐藏/关闭即停，不阻塞 UI，失败静默忽略（不弹错、不影响业务）。
  const staffRole = role === ROLES.ADMIN || role === ROLES.TEACHER
  useEffect(() => {
    if (!staffRole || !signedIn || typeof window === 'undefined') return undefined
    let alive = true
    let timer = null
    const beat = () => {
      if (!alive || (typeof document !== 'undefined' && document.visibilityState !== 'visible')) return
      tickPaperProcessingQueue().catch(() => {})
    }
    const schedule = () => {
      if (timer) window.clearInterval(timer)
      timer = window.setInterval(beat, 50000)
    }
    const onVisibility = () => {
      if (document.visibilityState === 'visible') beat()
    }
    schedule()
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      alive = false
      if (timer) window.clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [staffRole, signedIn])

  const orderedItems = useMemo(() => applyNavOrder(items, navOrder), [items, navOrder])
  const hasCustomOrder = useMemo(
    () => isCustomOrder(navOrder, defaultHashes),
    [navOrder, defaultHashes]
  )
  const dragEnabled = !collapsed

  const selectedKey = useMemo(() => {
    for (let i = 0; i < orderedItems.length; i += 1) {
      const hash = orderedItems[i].hash
      if (active === hash || (typeof active === 'string' && active.indexOf(hash + '/') === 0)) return hash
    }
    return ''
  }, [orderedItems, active])

  function go(event, hash) {
    // 拖拽排序松手后浏览器可能补发 click：短时间内拦截，避免误跳页面
    if (Date.now() < dragMetaRef.current.suppressClickUntil) return
    if (event) event.preventDefault()
    setMobileOpen(false)
    if (typeof onNavigate === 'function') onNavigate(hash)
  }

  const handleDragStart = useCallback((event, hash) => {
    if (!dragEnabled) return
    dragMetaRef.current.hash = hash
    setDraggingHash(hash)
    setDragOverHash('')
    try {
      if (event.dataTransfer) {
        event.dataTransfer.effectAllowed = 'move'
        event.dataTransfer.setData('text/plain', hash)
      }
    } catch (error) {
      // 某些环境 dataTransfer 只读：内部用 ref 跟踪拖拽项即可
    }
  }, [dragEnabled])

  const handleDragOver = useCallback((event, hash) => {
    if (!dragEnabled) return
    const from = dragMetaRef.current.hash
    if (!from) return
    event.preventDefault()
    try {
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
    } catch (error) {
      // 忽略
    }
    if (hash !== from) setDragOverHash((prev) => (prev === hash ? prev : hash))
  }, [dragEnabled])

  const handleDrop = useCallback((event, targetHash) => {
    if (!dragEnabled) return
    event.preventDefault()
    event.stopPropagation()
    let from = dragMetaRef.current.hash
    if (!from) {
      try {
        from = event.dataTransfer ? event.dataTransfer.getData('text/plain') : ''
      } catch (error) {
        from = ''
      }
    }
    if (!from || from === targetHash) {
      setDraggingHash('')
      setDragOverHash('')
      dragMetaRef.current.hash = ''
      return
    }
    const next = reorderHashes(navOrder, from, targetHash, defaultHashes)
    setNavOrder(next)
    writeStoredOrder(role, next)
    dragMetaRef.current.hash = ''
    dragMetaRef.current.suppressClickUntil = Date.now() + 220
    setDraggingHash('')
    setDragOverHash('')
  }, [dragEnabled, navOrder, defaultHashes, role])

  const handleDragEnd = useCallback(() => {
    dragMetaRef.current.hash = ''
    dragMetaRef.current.suppressClickUntil = Date.now() + 220
    setDraggingHash('')
    setDragOverHash('')
  }, [])

  const handleResetOrder = useCallback(() => {
    clearStoredOrder(role)
    setNavOrder(normalizeOrder([], defaultHashes))
    setDraggingHash('')
    setDragOverHash('')
  }, [role, defaultHashes])

  const menuItems = orderedItems.map((item) => {
    const isDragging = draggingHash === item.hash
    const isOver = Boolean(dragOverHash) && dragOverHash === item.hash && draggingHash !== item.hash
    return {
      key: item.hash,
      icon: item.icon,
      className:
        'app-nav-item' + (isDragging ? ' app-nav-item--dragging' : '') + (isOver ? ' app-nav-item--over' : ''),
      label: (
        <span
          className="app-nav-label"
          draggable={dragEnabled}
          title={dragEnabled ? '拖拽调整菜单顺序' : item.label}
          onDragStart={(event) => handleDragStart(event, item.hash)}
          onDragOver={(event) => handleDragOver(event, item.hash)}
          onDrop={(event) => handleDrop(event, item.hash)}
          onDragEnd={handleDragEnd}
        >
          <span className="app-nav-label__text">{item.label}</span>
          {dragEnabled ? <HolderOutlined className="app-nav-handle" aria-hidden="true" /> : null}
        </span>
      )
    }
  })

  const menu = (
    <Menu
      mode="inline"
      selectedKeys={selectedKey ? [selectedKey] : []}
      items={menuItems}
      onClick={({ key }) => go(null, key)}
      style={{ borderInlineEnd: 0, background: 'transparent' }}
    />
  )

  const brand = (
    <div className="app-brand" onClick={() => go(null, '#/')} role="button" tabIndex={0}>
      <span className="app-brand__mark">
        <ReadOutlined />
      </span>
      <span className="app-brand__text">
        <strong>AI 申论批改</strong>
        <span>智能批改工作台</span>
      </span>
    </div>
  )

  const userMenuItems = [
    { key: 'account', icon: <IdcardOutlined />, label: '身份与角色' },
    {
      key: 'refresh',
      icon: <UserOutlined />,
      label: '刷新身份信息'
    }
  ]

  function onUserMenuClick(info) {
    if (info.key === 'account') go(null, '#/account')
    if (info.key === 'refresh' && typeof onNavigate === 'function') {
      // 重新走一遍路由刷新，让 App 重新读取身份
      onNavigate(active || '#/')
    }
  }

  const navEmpty = items.length === 0

  return (
    <Layout className="app-layout">
      {!isMobile ? (
        <Sider
          className="app-sider"
          theme="light"
          width={228}
          collapsedWidth={72}
          collapsed={collapsed}
          trigger={null}
        >
          <div className={collapsed ? 'app-sider__head app-sider__head--collapsed' : 'app-sider__head'}>
            {collapsed ? (
              <Tooltip title="展开侧边导航" placement="right">
                <Button
                  type="text"
                  className="app-sider__toggle"
                  aria-label="展开侧边导航"
                  icon={<MenuUnfoldOutlined />}
                  onClick={() => setCollapsed(false)}
                />
              </Tooltip>
            ) : (
              <>
                {brand}
                <Tooltip title="收起侧边导航">
                  <Button
                    type="text"
                    className="app-sider__toggle"
                    aria-label="收起侧边导航"
                    icon={<MenuFoldOutlined />}
                    onClick={() => setCollapsed(true)}
                  />
                </Tooltip>
              </>
            )}
          </div>
          <div className="app-sider__menu">
            {navEmpty ? (
              <Typography.Paragraph type="secondary" style={{ padding: '8px 16px', fontSize: 12 }}>
                {signedIn ? '角色未登记，暂无可用导航。请在右侧「初始化」按钮登记角色，或打开顶栏「身份」页。' : '未登录，暂无可用导航。'}
              </Typography.Paragraph>
            ) : (
              menu
            )}
          </div>
          <div className="app-sider__foot">
            {!collapsed ? (
              <>
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  申论批改 · v0.1.218
                </Typography.Text>
                {hasCustomOrder ? (
                  <Button
                    type="link"
                    size="small"
                    className="app-sider__reset-order"
                    onClick={handleResetOrder}
                  >
                    重置菜单顺序
                  </Button>
                ) : (
                  <Typography.Text type="secondary" style={{ fontSize: 12, display: 'block' }}>
                    拖拽菜单项可调整顺序
                  </Typography.Text>
                )}
              </>
            ) : null}
          </div>
        </Sider>
      ) : (
        <Drawer
          placement="left"
          open={mobileOpen}
          onClose={() => setMobileOpen(false)}
          width={264}
          styles={{ body: { padding: 0 }, header: { display: 'none' } }}
        >
          <div className="app-sider__head" style={{ height: 64 }}>
            {brand}
          </div>
          <div className="app-sider__menu">{menu}</div>
        </Drawer>
      )}

      <Layout className="app-main">
        <Header className="app-header">
          <Space size={8} align="center">
            {isMobile ? (
              <Button
                type="text"
                className="app-header__toggle"
                aria-label="打开导航菜单"
                icon={<MenuUnfoldOutlined />}
                onClick={() => setMobileOpen(true)}
              />
            ) : null}
            <div className="app-header__title">
              <Space size={6} align="center">
                <Typography.Title level={4} style={{ margin: 0 }}>
                  {title || 'AI 申论批改'}
                </Typography.Title>
                {tip ? <InfoTip title={tipTitle || '说明'}>{tip}</InfoTip> : null}
              </Space>
            </div>
          </Space>

          <Space size={12} align="center" className="app-header__user">
            {signedIn ? (
              <Tag color={ROLE_TAG_COLOR[role] || 'default'}>{roleLabel}</Tag>
            ) : (
              <Tag color="orange">未登录</Tag>
            )}
            {me && me.picture ? (
              <Avatar size={30} src={me.picture} />
            ) : (
              <Avatar size={30} style={{ background: '#1677ff' }} icon={<UserOutlined />} />
            )}
            <span className="app-header__username">{userName}</span>
            {signedIn ? (
              <Dropdown menu={{ items: userMenuItems, onClick: onUserMenuClick }} trigger={['click']} placement="bottomRight">
                <Tooltip title="账号与身份">
                  <Button type="text" size="small" icon={<IdcardOutlined />}>
                    <span className="app-header__identity">身份</span>
                  </Button>
                </Tooltip>
              </Dropdown>
            ) : null}
          </Space>
        </Header>

        <Content className="app-content">
          <div className="app-content__inner">
            {roleUnresolved ? (
              <Alert
                type="warning"
                showIcon
                style={{ marginBottom: 16 }}
                message="当前会话未返回角色"
                description="以下界面按本地预览角色展示，仅影响可见导航；真正的权限与状态判定仍由云函数裁决，前端不放宽任何权限。若这是首次部署、系统尚无管理员，请用右侧「初始化」按钮把第一个管理员登记上。"
              />
            ) : null}

            {children}
          </div>
        </Content>
      </Layout>
    </Layout>
  )
}

/**
 * 登录引导块。只在用户点击时调用 login()，不在加载时自动跳转。
 * 失败时如实展示错误码，不假装已登录。
 */
export function LoginRequired({ me, title, message }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)

  async function handleLogin() {
    setBusy(true)
    setError(null)
    try {
      await login()
    } catch (err) {
      setError(err)
    } finally {
      setBusy(false)
    }
  }

  const lastError = me && me.login_error ? me.login_error : ''

  return (
    <div className="app-state-card">
      <Result
        status="info"
        icon={<ReadOutlined style={{ color: '#1677ff' }} />}
        title={title || '需要登录'}
        subTitle={
          message || '本页面需要平台员工身份才能取数。点击下方按钮登录；页面不会在加载时自动跳转。'
        }
        extra={
          <Space direction="vertical" size={10} style={{ width: '100%' }}>
            {lastError ? <Alert type="info" showIcon message={`身份读取提示：${lastError}`} /> : null}
            {error ? (
              <Alert
                type="error"
                showIcon
                message={`登录未完成（${error.code || 'LOGIN_FAILED'}）`}
                description={error.message || '登录 SDK 未返回原因'}
              />
            ) : null}
            <Button type="primary" size="large" loading={busy} onClick={handleLogin}>
              {busy ? '正在登录…' : '员工登录'}
            </Button>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              登录成功后若页面未刷新，请手动刷新一次。
            </Typography.Text>
          </Space>
        }
      />
    </div>
  )
}
