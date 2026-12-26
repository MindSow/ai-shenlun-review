# AI 申论批改 — 交接文档

> **用途**：把本项目迁移到另一个企业账号时，接手方（人和 AI）读这一份就能继续。
> **最后更新**：2026-12-23
> **部署记录**：v0.1.219 tag 已部署到当前企业开发环境（2026-12-26，平台版本号 `0.1.228`，`ses-54718157ab23631e81204ff841fb-001`，`ready:true`；数据准备 `prep-20261226-shenlun-219` / operationId `fe367d30ed05e396a87da33200e9e199fe1d9feed04e9de4dd055f14e583469b`）。页面标题核对为 v0.1.219；管理端设置分包含「腾讯云 OCR 题号锚点」卡片；`/mcp/health` 29 个 action（含 `paper.processing.cron`），无 token 调 cron 返回 `FORBIDDEN 调度凭证无效或已停用`；全量 538/538 通过。
> **本版状态**：v0.1.235 修复「重新切分后卡住、看不到进度/一直是旧切片」：① **根因（前端竞态）**：点「重新切分 / 删除切片与OCR文字 / 重试」后，后端在后台才把父提交 `split_done` 置回 false；页面紧接着 `load()` 拿到的仍是旧的 `split_done=true` 数据——`notifyResplitState` 误判为「重新切分完成：已生成 N 题切片」（假成功）并停止监听，`paperPending` 为 false 也不再轮询，页面就定格在旧切片上；② **根因（后端补救长任务租约过期）**：未覆盖题目补救逐页串行调视觉模型（每页最长 12s × 多页），期间不续租，45s 租约过期后每 4s 的轮询/其他实例就会重复接管，反复补救看起来「已识别 5/5 却一直不出切片」；api 侧 `fireStudentPaperInternal` 只给后台 12s 预算，进入补救阶段时往往已超出预算而跳过补救；③ **修复**：前端新增 `waitingReset` + `resetSeenRef`——点击后强制轮询直到观察到 `split_done=false` 才允许按完成提示（期间显示「正在启动后台重新切分…」），超过约 1 分钟仍未重置明确提示再点一次，不再误报成功/停轮询；`resetSeenRef` 在重试（失败记录本就 split_done=false）时直接置真；补救函数增加 `guard`（每页调用前续租 `lease.at`、检查预算），api 侧 background 内部调用 `wait_ms` 12s→28s（响应仍立即返回，不增加等待）；④ **测试**：`paperSubmission.test` 增补等待重置状态机、补救续租、28s 预算断言并更新相关正则；全量 **539** 通过；数据准备 `prep-20261226-shenlun-235`（operationId `f79365b186471cde72e0fcc16a5cef99bfc91656de67434cea75a447bb4ee465`，3,276,299 字节 / 265 文件）→ 开发环境部署 `desktop-c371775b-9c0e-4337-8651-d5c757aafca3`（operationId `ac7dda3721f56781e67f145fb87edf4eaac95635d0dc4fb2b4df22196d501fc7`，`ready:true`，版本 `ses-ac7dda3721f56781e67f145fb87e-001`）。
> **上一个版本状态**：v0.1.234 修复第二题跨页切片顺序颠倒——未手动调整过顺序时按来源整卷页号排序（不再被自动 slice_order 带反），只有上移/下移过才按手动顺序；`applyPaperSplit` 生成派生页前按来源整卷页号复排。
> 更早版本状态（v0.1.175 及更早）已归档到 `C:\dshws-archive\HANDOFF-history.md`（不随源码包）。

---

## 零、这个产品是什么

**不是 AI 打分器，而是可审核、可追溯、可降级的批改工作流。**

AI 做初批取证，老师只做校对与修正，系统把老师的最终裁决画回原图，
输出可复盘、可申诉的标准批阅报告。每份报告都要能回答两个问题：
**这个分数从哪来、由谁定的。**

### 六条铁律（违反即错）

1. **模型只取证、不算分** — 模型对每条规则只输出 `appeared / not_appeared / uncertain`
   + 原文逐字引句 + 字符区间 + 置信度。分数由后端代码按策略机械计算，
   禁止「模型自己汇总总分」。
2. **批注 = 坐标叠加，不重绘** — 原图不动 + 标注层（`kind/page/bbox/anchor_char/color`），
   前端 Canvas/SVG 渲染。禁止用生成式模型重画试卷。
3. **差异 ≠ 新知识** — 老师与 AI 的差异必须走五类归因：
   A 规则缺失 / B 规则歧义 / C 取证错误 / D 定位错误 / E 个案例外。
   只有 A、B 可进入规则候选池。
4. **密钥零前端** — AI/OCR 全部经云函数，前端不含任何凭据。
5. **状态机后端计算** — `draft → queued_initial → initial_done → pending_review →
   final_reviewed → annotating → reporting → read`（另有降级态 `manual_pending`）。
   前端不能跳步；每次迁移写 `submission_events`；提交后禁止物理删除。
6. **老师审核 KPI：3 分钟/份** — 所有设计决策服务于这个数字。

### 冻结的业务决策

- 计分策略先做 **assign（采分点累加）**；**deduct 只预留扩展口，不实现**。
  引擎不得硬编码策略。
- 采分点判据必须是**可检验条件**；纯形容词判据禁止；负面示例必填。

---

## 一、技术栈（都不要改）

| 项 | 值 |
|---|---|
| 前端 | Vite 5 + React 18 + `@cloudbase/js-sdk@3.10.4`（同源加载，禁止 CDN） |
| 包管理 | `pnpm@10.34.5`（`packageManager` 已锁定） |
| 构建 | `cloudbaserc.json`：framework `vite`、`app.root "."`、`outputDir "dist"` |
| 云函数 1 | `functions/api` — **Event** 型，Nodejs20.19，CommonJS `exports.main` |
| 云函数 2 | `functions/student-api` — **HTTP** 型，Nodejs20.19，监听 9000 |
| 数据库 | **PostgreSQL**（不是 NoSQL） |
| 身份 | 员工用平台注入的 `sesapp.js`；学员用**自建 token**（见第四节） |

---

## 二、环境铁律（踩过的坑，别重踩）

### 2.1 数据库是 PostgreSQL，不是 NoSQL

- 平台配置：`runtime_backends.nosql = false`、`database_mode = postgresql`
- 每张表结构固定：`id text PK | owner_id text DEFAULT auth.uid() | data jsonb |
  created_at | updated_at`，强制 RLS
- **数据访问必须用 `app.rdb()`，绝不用 `app.database()`**
- 业务字段全在 `data jsonb` 里；按字段查询用 `data->>字段名`

### 2.2 云函数名每次部署都会变

实际名字是 `ses-<操作id>-api`，**永远不要硬编码**。
前端用 `ses.resources.call('api', ...)`，兜底读 `./cloudbase-release.json`。
`student-api` 则挂在应用域名的 `/mcp` 路径上。

### 2.3 Windows 长路径（本项目开发时遇到）

工作区路径 338 字符，超过 Windows `MAX_PATH`（260），导致：
- `spawn` 报误导性的 `ENOENT`（其实是路径过长）
- `glob` / `grep` 工具失效，只能改用 `pwsh` + `node -e`
- 本地构建需 `robocopy` 到 `C:\build` 短路径再 `pnpm run build`

**解法**：创建 junction `C:\dshws` 指向真实工作区，在短路径下操作。
Linux/macOS 上没有这个问题。

### 2.4 其他平台限制

- `cloudbase.app.json` **不接受 `env_keys`**（试过，被 validator 拒绝）
- 包体：≤512 文件 / 解压 ≤4 MiB / ZIP ≤12 MiB
- 扩展名白名单：`.js .jsx .mjs .cjs .ts .tsx .json .html .css .scss .less .md
  .txt .svg .yaml .yml .jpg .jpeg .png .webp .woff2`
- **`.py` / `.sh` 严禁**（`scf_bootstrap` 除外），辅助脚本必须用 Node `.mjs`
- 云函数 `package.json` 禁止 `file:` / `link:` / `workspace:` 本地依赖
- **云应用发布通道不允许源码声明定时触发器**：`cloudbaserc.json` 出现 `triggers` 会被平台校验拒（`CLOUDBASE_OFFICIAL_MANIFEST_INVALID`）；入口仍保留 Timer 事件兼容，定时触发只能走平台侧配置能力
- **文件名/目录名不要含 `runtime`**（保留词，命中 `RESERVED_PATH`「源码包含私密或宿主文件」）；工具脚本用中性命名（如 `scripts/pkg-files.mjs`）
- 平台自动分配部署版本号：源码 `package.json` 版本（如 0.1.217）与部署记录版本（如 0.1.226）可能不同，页面标题显示的是源码版本

---

## 三、数据模型（17 个集合 + 1 个存储桶）

```
papers                 试卷（一套试题：标题/年份/地区/来源 + 共享的给定资料原文 material_text）
users                  员工记录（data.role: student/teacher/admin）
classes                班级（含 invite_code 邀请码）
class_members          员工版班级成员关系
teacher_scopes         老师可见班级范围
students               学员（自建身份，含 session_token_hash）
questions              题（题干/材料/参考答案/绑定采分点版本）← 一等对象
rubrics               采分点（版本冻结、四项校验、可复用）
assignments            发布记录（question_id + class_id + 版本快照，只是指针）
submissions            提交（含 answer_text + 采分点版本快照）
submission_pages       作答页（图片 + bbox 预留）
submission_events      状态迁移事件（每次迁移必写）
reviews                老师审核记录
audit_logs             审计日志
ai_usage               AI 调用计量
app_config             AI 密钥（owner 模式，owner_id='__mcp_system__'）
ai_reports             AI 个性化批改报告（老师终审后生成；id=report_<submission_id>，软删除 deleted=true）
```

存储桶：`submission_images`

### 3.1 关键模型决策：题是一等对象

```
questions（题干 + 材料 + 答案 + rubric_id@version）
    ↑ 被发布
assignments（question_id + class_id + 版本快照）
```

**为什么**：早先把题干/材料/参考答案挂在 `assignments` 上，同一道题发给两个班
就要复制两份内容，改一个错别字要改 N 处，漏一处两个班看到的题就不一样。

**版本快照**：`assignment` 和 `submission` 都各存一份采分点版本。
日后题目升级采分点 v1→v2，已发布的作业和已提交的记录仍按 v1 计分——
历史评分依据不可被悄悄改掉。

### 3.1.1 按一套试卷管理题库（考试卷 = 一套题）

- 管理员「题库」页 = **试卷列表**（含每题数、已导入采分点数、已发班级数），可新建试卷。
- 进入某套试卷（`#/admin/papers/:id`）后：
  - 编辑试卷信息与**给定资料原文**（整套试卷共享一份 `papers.material_text`；
    题目级 `material_text` 仅作历史兼容，题级优先）；
  - 添加题目（`question.create` 必须传 `paper_id`，题号自动 Q1/Q2…）；
  - 每道题后面 **「导入采分点」**（跳 `#/admin/rubrics/:questionId` 并预选该题）。
- 采分点管理页分两块 tab：
  1. **可复用采分点（题型模板）**：`rubricTemplates.json`（题型骨架 + 通用维度规则 + 作文档位制登记）；
  2. **不可复用采分点（逐题绑定题目）**：选题 → 按题型预选模板 → 填逐题内容要点 →
     浏览器内跑四项校验生成冻结实例 → `rubric.import` 入库 → `question.update` 绑定到该题。
- **发布前强制校验**：`assignment.create` 要求题目已绑定采分点版本（`RUBRIC_NOT_BOUND`）。
- 新增/修改接口：`paper.list/get/create/update`、`question.update`；
  `question.create` 改为可先不绑采分点（`rubric_id` 可选），一旦传入则仍校验满分闭合。
- 历史开发记录（0.1.37 ~ 0.1.139 期间的版本细节）已归档到 `C:\dshws-archive\HANDOFF-history.md`，
  当前有效口径以上文模型说明与代码为准；重构规划/设计文档已移到本地 `C:\dshws-archive\docs\`（不随云端源码包）。

### 3.2 评分标准两层模型（可复用 / 不可复用）

- **可复用层**：`src/data/rubricTemplates.json`（题型骨架 + 通用维度规则，按题型 1:多）。
  版本 `template_id@template_version` 只增不减；作文模板登记为 `tiered` 且 `supported:false`。
- **不可复用层**：逐题内容要点（`contentRules`），一题一套，必须来自本题给定资料。
- **合成时机**：仅出题/导入时，`scripts/rubric/template.mjs` 的 `instantiateTemplate()`
  展开通用规则、替换占位变量、合并逐题内容、跑原四项校验，产出冻结 `rubric`。
  冻结实例带 `template_ref` / `layer_summary` / `rules[].layer` 审计字段（不参与 checksum）。
- **评分只读冻结实例**，不回读模板；模板改版不影响任何历史实例与分数。
- 设计文档：`C:\dshws-archive\docs\scripts-rubric\layers.md`（已归档）；测试：`scripts/rubric/__tests__/template.test.mjs`。

---

## 四、学员身份为什么必须自建 + 走 HTTP 函数

### 4.1 问题

学员登录报 `SES_APP_FUNCTION_ERROR`。

### 4.2 根因（平台约束，不是代码 bug）

平台文档原文：
> Event 函数**自动携带当前员工身份**
> 禁止在云函数内传 `accessKey`：会跳过 SCF 原生身份改走匿名网关，
> 调 Event 函数会被 Rego 拒绝（`502 ACCESS_DENIED`）

培训机构学员是 C 端学生，**不在企业通讯录里**，永远拿不到员工身份，
因此无法调用 Event 函数。这是平台底层限制，前端怎么改都绕不过。

### 4.3 解法：HTTP 云函数公网端点

新增 `functions/student-api/`，`type: "HTTP"`，`path: "/mcp"`，
监听 9000（CloudBase HTTP 函数固定约定，不可配置），
靠**自建学员 token** 验证，不依赖 CloudBase 会话。

### 4.4 认证模型

学员登录凭证 = **姓名 + 手机后四位**（班级邀请码当前可选：填写时仍核对；0.1.105 起 C 端不强制邀请码）。

- 必核项：姓名 + 手机后四位 + 账号 active + 有 class_id；若填写邀请码，还要求与班级邀请码一致
- 不填邀请码且存在多名同名同手机后四位学员时返回 `STUDENT_AMBIGUOUS`，要求补充邀请码或联系老师，不擅自选一个
- 邀请码只含免混淆字符（去掉了 `0/O/1/I/L`），便于手抄口述
- 只存手机后四位，不收集完整手机号
- 云函数签发 64 位十六进制随机 token，**库里只存 sha256 哈希**
- token 有效期 7 天；停用学员则立即失效
- 登录失败**不区分**具体哪项不匹配，避免被用来枚举同学信息
- 安全提示：不强制邀请码时登录边界为姓名 + 手机后四位，弱于三者匹配；按用户要求先放开

### 4.5 双通道路由（`src/lib/api.js`）

```
员工已登录        → Event 函数 api（忽略学员 token，防混用）
否则有学员 token  → HTTP 函数 student-api
否则              → NOT_SIGNED_IN
```

### 4.6 HTTP 函数的安全边界（`node-sdk` 原生身份绕过 RLS，责任全在代码）

- 除 `student.login` 外，每个 action 必须校验 token
- 学员 uid 用 `student:<id>` 命名空间，与员工 uid 隔离
- 班级**只来自学员记录**，不接受请求参数指定（防跨班）
- 只能看自己的提交；只能 `draft → queued_initial`
- 不返回 token 哈希；请求体上限 256 KB

### 4.7 维护注意

`studentAuth` 唯一源码在 `shared/backend/identity/studentAuth.js`，由 `scripts/sync-shared.mjs` 同步到两端 `lib/shared/backend/identity/studentAuth.js`。
测试断言两份共享副本与 shared 逐字一致——改 shared 后必须运行同步脚本。

---

## 五、端到端链路（已验证的部分与未验证的部分）

### 5.1 已验证（用真实 curl 打过）

| 项 | 结果 |
|---|---|
| `GET /mcp/health` | 200，`config_loaded: true` |
| `POST /mcp student.login`（真实邀请码） | 200，返回 token |
| `student.me` / `assignment.list` / `submission.list` | 200 |
| 无 token | `STUDENT_TOKEN_MISSING` |
| 伪造 token | `STUDENT_SESSION_INVALID` |
| 越权推进状态 | `FORBIDDEN` |
| 学员尝试 `user.setRole` 提权 | 404（不在学员路由表内） |
| 管理员降级/角色切换 | 通过（含最后管理员确认降级） |
| 邀请码生成/重置/复制 | 通过 |

### 5.2 未验证（接手方要重点跑）

| 项 | 风险 |
|---|---|
| **学员完整提交链路**（`submission.create` → `transition`） | 代码已写、路由已在，但**没有真实跑过一次完整提交** |
| **OCR 通路** | 完全未接入；作答只能粘贴文本 |
| **老师审核端连通真实 rubric** | 界面存在，未跑通 |
| **报告页**（`#/report/:id`） | 界面存在，未用真实数据验证 |
| **材料原文** | 数据缺失，见第七节 |

---

## 六、从零部署到新企业账号（迁移步骤）

### 6.1 前置

1. 新企业管理员在「开放平台 → 接入 → MCP 服务 → 员工授权」启用接入
2. 拿到应用创作 MCP 的授权（`opem_` ID 或零配置接入 URL）
3. 新账号需要有创建云应用的权限

### 6.2 步骤

**第 1 步：取得源码包**

源码总量 77 文件 / 738 KB，完全合规。打包时排除：
`node_modules/`、`dist/`、`rubric-out/`、`.git/`

**第 2 步：在新账号的创作空间创建应用**

- 包名可沿用 `ai-shenlun-review`（新企业内不冲突即可）
- 上传源码 ZIP

**第 3 步：等待云端构建**

平台会自动 `pnpm install --frozen-lockfile` + `pnpm run build`。
首次部署会创建 17 个集合 + 1 个存储桶（依据 `cloudbase.app.json` 声明；新增 `ai_reports` 集合也在其中）。

**第 4 步：配置 AI 密钥**

进 **应用设置**（`#/admin/settings`），粘贴 DeepSeek API Key → 保存 → 测试连通性。

密钥存在 `app_config` 集合，`owner` 模式，`owner_id='__mcp_system__'`，
任何员工浏览器都读不到，只有云函数能读。接口只返回掩码。

**第 5 步：给自己设管理员**

新账号首次进入角色是未登记状态。系统会在「一个管理员都没有」时打开初始化通道，
在 **身份页**（`#/account`）可以给自己设角色。

**第 6 步：恢复内置内容（关键）**

题目与采分点**全部内置在源码 JSON 里**，不需要迁移数据库：

1. **采分点库 → 不可复用采分点** → 点「一键导入全部 3 份（60 分）」
   → 恢复山东 A 卷 Q1/Q2/Q3 的采分点（或按试卷详情里每道题后面的「导入采分点」逐题生成）
2. **题库** → 新建试卷（2024 山东省考 A 卷），在试卷详情录入/补录 **给定资料原文**
   → 点击「添加题目」录入 Q1、Q2、Q3（题干/要求/参考答案/命题意图）
   → 每道题后面点「导入采分点」把该题绑定到对应采分点版本

**第 7 步：建班 + 登记学员 + 发题**

1. 班级管理 → 新建班级（自动生成 6 位邀请码）
2. 同页「查看成员」→ 学员名单区登记姓名 + 手机后四位
3. 题库 → 进入试卷 → 点题目「题目详情 / 发题」→ 发布给班级
   （未绑定采分点的题会被 `RUBRIC_NOT_BOUND` 拒绝，需先导入采分点）

**第 8 步：验收**

1. 手机浏览器打开预览域，点「我是学员」→ 用姓名 + 手机后四位登录（邀请码可留空；若同名同后四位有多名学员则需填邀请码）
2. 看到作业卡片（含题干）→ 提交作答
3. 管理员端 **AI 初批** → 选该提交 → 运行

---

## 七、已知缺口（诚实清单）

| 缺口 | 影响 | 建议 |
|---|---|---|
| **材料原文缺失** | 学员看到「请根据给定资料 1」却看不到资料 1，实际无法作答。「真题解析与判分标准」PDF 只含题干/采分点/参考答案，**不含材料** | 教研补录，或线下发材料 |
| **Q4 大作文 40 分不支持** | 山东卷 100 分里只能批 60 分。大作文是「先定档（一类文 33-40…四类文 ≤16）再档内浮动 2-3 分」，**无法用采分点累加表达** | 需要扩 `scoring_mode: 'tiered'`，或 AI 只提供证据、老师定档 |
| **采分点非官方标准** | 材料自述「官方不公布阅卷细则，本书采分点系逆向整理」 | 正式上线前需教研负责人签字确认 |
| **作答图片识别准确率有限** | 学员作业页可拍照/选图上传作答图片（0.1.104，存 `submission_pages.image_data`）；识别为本机 tesseract.js chi_sim OCR 生成可改草稿（印刷体/工整手写较稳，潦草手写误差大），原图保留可对照；**未接多模态视觉模型** | 手写批改准确率要求高时，接云端多模态视觉模型或更高精度手写 OCR；铁律不变 |
| **小程序未验证** | 微信 web-view 能否带登录态存在不确定性；业务域名校验文件能否放域名根目录也未确认 | 先验收 H5，再评估小程序 |
| **deduct 策略未实现** | 只有 assign | 按任务书冻结决策，不实现 |
| **后端入口已达标（api + student-api）** | `functions/api/index.js` **179 行**、`functions/student-api/server.js` **188 行**（均 ≤300）；基础设施在 `functions/api/kernel.js`、`functions/student-api/kernel.js`，业务在 `handlers/*.js` 与 `student-api/actions.js` | 保持入口只装配路由与外壳，继续前端 features 展示组件整理与文档收尾 |

---

## 七之二、坑账（known unknowns）

> 每条记录：真实形态/现象 → 根因 → 已建立的防线。新坑直接追加一行。

| # | 现象 / 真实入口形态 | 根因 | 防线（已落地） |
|---|---|---|---|
| 1 | 部署后任何接口报 `SES_APP_FUNCTION_ERROR`（如班级列表加载失败） | 脚本整段替换入口函数体时残留悬空 `async` 顶层表达式；`node --check` 与静态文本测试均不报 | 入口不做整段文本替换；`sharedKernel.test.mjs` 真实加载两端入口并调用 action 的冒烟测试 + 悬空 `async` 扫描（v0.1.158） |
| 2 | 整卷提交页一直「加载中」、列表点开是死图 | 软删除的旧页/旧草稿未过滤，`page.image` 返回 PAGE_NOT_FOUND | `shared/backend/submission/pageView.js` 统一 `liveRows`/`pageHasImage`/`pageForView`；列表接口剥离 base64、图片走 `page.image` 懒加载 |
| 3 | 整卷提交报 HTTP 406 / 524 | 列表/视图随 JSON 下发多页 base64；提交接口同步多次调视觉模型 | 派生子提交不复制原图（`source_page_id`）；逐页预处理 `paper.submission.autoPage`；`submit` 零模型调用 |
| 4 | 提交份数虚增（1 份整卷显示 11 份） | 草稿子提交软删除未过滤 + 父提交与逐题切片重复计数 | `displaySubmissionItems` 合并展示；`handleSubmissionList` 过滤 `is_deleted`；整卷按 1 份计 |
| 5 | 采分点分值不闭合仍能入库 / 草稿题未就绪被当正式题 | 四项校验、草稿未满足条件清单散落在 handler 里 | `shared/backend/rubric/schema.js`（`validateRubricDocument`）与 `rubric/draft.js`（`draftIssueReport`/`draftIsPending`）唯一实现；分值不闭合 `SCORE_NOT_CLOSED`；草稿题 `pending_import` 阻止下发学员 |
| 6 | 扫描版 PDF 无文字层 / 新输入形态（新模型、新文档格式）接入时改内核 | 输入适配与领域纯逻辑混写 | 适配器池：OCR provider（tesseract/vision）与文档解析 provider（docx/doc/pdf）可增长，方案选择链 `chooseOcrProviderChain` 与降级态（`manual_pending`/引用找不到降级 `uncertain`）统一；新增形态只加转换器不改内核 |
| 7 | 抽函数脚本删除后入口 `submissionModule is not defined` 等大面积缺代码 | 删除时按正则把「前导注释」扩到过远处，把前面大段代码一起吞掉 | 删除函数只按起止区间精确切除；改完先 `node --check` + 桩 SDK 加载冒烟 + 从导出镜像恢复对照；导出目录即版本快照（可用作回滚源） |
| 8 | 分组模块被 `api.main` 调用时才抛 `ReferenceError: callAiJson/submissionModule... is not defined` | 入口经多行解构 `const { ... } = submissionModule.state/xxxHandlers` 得到的顶层名字未被抽取脚本的简易 free-vars 识别，模块 deps 解构遗漏；装载不报错、调用才崩 | `handlers/*.js` 的 deps 解构清单与入口传入对象双向齐全；`sharedKernel.test.mjs` 新增静态依赖完整性扫描（入口顶层名字引用必须都在 deps）；注入顺序按依赖拓扑排列（model→rubric→paper→admin→report→grading→ops→submission）防 TDZ |
| 9 | 入口改用 `{ ...runtime }` 注入后，分组间共享的函数（`callAiJson`/`statsForAdmin`/`enrichSubmissionItems`/`resolveRubricBind` 等）虽不在 runtime 导出中，但此前依靠解构顶层变量共享而未报错 | 顶层解构变量被移除后，跨组依赖必须显式累积：按 `model → rubric → paper → admin → report → grading → ops → submission` 顺序建组并把每组导出 `Object.assign(runtimeDeps, groupHandlers)`；依赖完整性测试改为按创建顺序验证，桩 SDK 实调 31 个 action 全部合法 |
| 10 | 数据准备 `prep-20261223-shenlun-167` 失败：`failureCode: RESERVED_PATH`「"functions/api/runtime.js": 源码包含私密或宿主文件」 | 平台保留路径规则拦截了 `runtime` 命名；`node --check`/本地测试/构建都不报 | 入口运行时内核改用 `functions/api/kernel.js`（学员端同为 `kernel.js`）；准备失败不会部署也不会改状态；踩坑记录写入本账，避免后续再以 runtime 命名源码文件 |
| 11 | 源码包逼近平台上限 4 MiB（512 文件 / 4 MiB 解压 / 12 MiB ZIP） | 共享内核双份/三份复制 + 文档与生成物持续增长；全量 72 份逐 action JSON 拆文件也会吃文件数上限 | `sync-shared.mjs` 按函数职责裁剪（api-only/student-only 不互打）；逐 action 契约用单文件 `shared/contracts/actions.json`；HANDOFF 归档旧状态不随包；当前 4,031,911 字节余量约 162KB，新增文件前先估体积 |
| 12 | 拆分入口/页面后，既有测试读取源码快照切片断言突然找不到函数文本 | 测试读的是 `functions/api/index.js`、`functions/student-api/server.js`、大页面 `.jsx` 原文，实现迁出后在原文件消失 | 测试统一按“入口/页面 + 迁出的 kernel/handlers/features 模块”原顺序拼接快照；入口/页面行数断言仍只量纯入口文件；features 展示模块不得反向请求数据 |
| 13 | 学员整卷切片「没有转正/没有去水印」：切片仍是原图方向或带边缘水印带 | ① 旧 `autoAnalyzePaperPages` 里视觉 crop 直接按「正立后」使用，若模型按输入原图给坐标会错位（旋转后切错区域）；② 流程只做旋转、没有任何自动裁边，水印/桌面/留白全留在切片；③ 视觉失败的页走整页兜底（crop=null） | 视觉提示词明确 crop 以输入原图为准 + 服务端 `rebaseCropAfterTrimAndRotation` 换算；`rotateAndTrimJpegDataUrl` 在转正同时自动裁掉四周留白/桌面/水印带（每边≤12%）并记录 `auto_trim`；提示词要求 crop 排除水印/时间戳/页边；473 条测试含合成图像去边与坐标换算用例（v0.1.179） |
| 14 | 学员答卷图方向判断/归属曾用「尺寸兜底 + 页序兜底」：横竖比例猜旋转、识别失败按页序硬分题 | 猜测结果看似总成功，实际旋转/归属可能错误且掩盖了视觉模型未配置或调用失败 | 删除尺寸兜底（`rotationFromDimensions`/`LANDSCAPE_RATIO_THRESHOLD`）与页序兜底（`fallbackQuestionIndexes`）；统一由视觉模型处理，未配置/失败/置信度不足/未识别出题目均明确报错并阻止提交，前端逐页识别失败即中止并提示页码与原因（v0.1.180） |
| 15 | 学员端显示逐题作答切片、上传即写库；误上传/误提交无法清理 | 旧流程选择图片时立即 `createPaperSubmission + page.add` 写库，形成大量草稿/半成品；详情页每题内嵌 `StudentAnswerBox`/`StudentPaperSlice` 与「只查看题目和提交记录」诉求不符 | 选择图片只走浏览器缓存（state + sessionStorage），点击「提交整卷」后才按序创建/保存/识别/提交，失败自动清理；详情页移除逐题组件，展示 `records` 提交记录并支持删除（`paper.submission.remove`，终审/报告阶段锁定）；提交记录与删除均走学员 token 校验（v0.1.181） |
| 16 | 数据统计数字偏大/对不上实际提交份数 | `countSubmissionsByState`/`statsForAdmin` 取 submissions 前 200 行、未过滤软删除、把整卷父提交与逐题切片子提交都算 1 份 | 统一 `isEffectiveSubmissionRow`：排除 `is_deleted` 与带 `paper_submission_id` 的切片子提交；`queryAll` 全量分页；返回 `counting_note` 与 `sampled` 并在统计页展示（v0.1.183） |
| 17 | 整卷切片方向始终没转正 | 方向判断与题目归属/裁切混在一次视觉调用，模型易照抄示例 `rotate:0`；后续归属又基于旋转后图片却未重新识别 | 方向用专用提示词单独判定→服务端转正去边→在最终正立图上识别归属与 crop（crop 直接是最终图坐标，不再 rebase）；提交只写库即成功，后台逐页识别 + `finalize` 切分，失败写回记录可重试（v0.1.185） |
| 18 | 学员提交整卷后一直「后台处理中」、老师/管理员端提示「未生成切片」 | 后台处理只靠学员页面异步回调驱动（逐页 autoPage + finalize），页面关闭/刷新/网络切换/单次失败后无人续跑，记录停在 queued_initial | 服务端自驱 `runPaperBackgroundProcessing`（带 lease/attempts 幂等可重试）；提交成功即 kick；学员读取视图顺带续跑；`paper.submission.tick` 轮询推进；`paper.submission.retryBackground` 手动重试；老师查看整卷提交时 api 用 HMAC 调 `paper.processing.kick` 代为推进并自动轮询刷新切片（v0.1.186） |
| 19 | 学员端后台处理超时/卡住、学员反复重试；模糊照片提交后才失败 | 后台处理由学员页面回调驱动（关闭页面即停），且提交只检查格式不看清晰度/曝光/分辨率，坏图进入队列后识别失败再回传学员 | 提交只做清晰度等质量检查（`paperQuality`：分辨率/亮度/对比度/拉普拉斯清晰度，失败返回页号+原因、不写库）；通过即入队 `queued_initial` 并立即成功；后台队列 `runPaperQueueWorker` 服务端自驱（整卷并发 2、单份页并发 2、25s 预算续跑、租约幂等、失败 3 次），学员端不轮询/不重试/不参与（v0.1.187） |
| 20 | 后台处理失败没有通知对象，或把失败提示给学员徒增焦虑 | 失败只写在父提交 `auto_processing`，学员端曾显示处理中/失败/重试；管理员/老师端无入口看不到 | 失败只通知管理员/老师：`paper.processing.issues` 失败列表（管理员全局、老师按班级范围）与 `paper.processing.retry` 重试（重置失败次数 + 内部通道推进 + 审计）；管理端运行状态、老师待审核队列、整卷批阅三处展示失败原因与重试；学员端不下发也不展示后台处理状态/失败信息，只显示提交成功（v0.1.188） |
| 21 | 老师/AI 初批只看到裁切后的作答图，无法核对整页清晰度、水印与切图位置 | 缩略图仅按 crop 裁切展示，无法查看学员上传的整页原图，质检缺依据 | 新增 `AnswerImageLightbox` 灯箱：点击任意作答缩略图打开整页原图（默认不裁切，可切换本题裁切区域对比、放大/缩小/适应窗口，显示原图尺寸与体积）；整卷批阅、AI 初批、报告页三处接入（v0.1.189） |
| 22 | 同一题作答被切成一刀/两块被合并或只框一块，边缘相机水印仍出现在切片里，crop 太紧切掉笔迹 | 旧 prompt 每题只给一个 crop、`planAutoAssignments` 按题去重、`planPageSplits` 拒绝同页同题多切片，页面 `auto_question_map` 只存每页每题第一条；去边只裁均匀留白，不识别白字水印；模型 crop 紧贴正文 | 一题多块：prompt 要求 `crops` 数组（一题多块必须各给一块、跨页续写逐页标），parser/plan 保留同页同题多块（仅精确重复去重），`planPageSplits` 允许同页同题多切片，`auto_question_map` 每块一条；crop 四周微扩 1.5% 防切字；`computeContentTrim` 新增边缘白色水印带检测（22% 内、中间 70% 带、近白基线 + 提升阈值）自动裁掉右侧相机水印带（v0.1.190） |
| 23 | 后台处理失败后点「重试后台处理」立即再次失败（原因相同） | 页面已识别标记为 true 时后台直接复用旧 `auto_question_map`，重试只重置 attempts 不重识别；模型首轮漏掉部分题目（未覆盖）也会被整卷判失败 | 重试/失败路径清空页面归属结果（保留已转正图与方向）重新调用视觉模型；未覆盖题目时自动用“只含缺失题目”的提示词逐页补找并合并切片（crop 外扩 1.5%、按题+坐标去重、受预算约束），错误原因列出缺失题号（v0.1.191） |
| 24 | 重试成功后切片仍倒着、第一题出现 9 个切片、多题混切片 | 上版重试保留 `orientation_checked`（旧模型判 0 的倒置图不会重转），补救把子集题单传给 `matchQuestionLabel`（序号回退把 Q1 标签误配到缺失题），模型按「一题多块」把一个连续作答区按 2×2 网格拆成 4 个 crop | 手动重试重置方向记录并重新调用方向模型（已处理过的图只旋转、禁用再次裁边）；补救用完整题单匹配、只收缺失题结果且重叠 ≥70% 去重；`mergeConnectedCrops` 合并相邻/重叠 crop（象限合成一块），提示词明确同页同题最多 2 块、禁止网格拆分、只标本页确有内容的题（v0.1.192） |
| 25 | 旧提交的切片已经切坏/倒置，重试只对「失败」记录生效，无法对已切分的历史数据重切 | 已经 `split_done` 的记录被视为完成，老师端只能重新上传；存储的旧切片（倒置、一题多片）无法修正 | 整卷批阅页新增「重新切分」：仅当 `split_done===true` 且无 OCR/初批/终审进度时显示，二次确认后 `paper.processing.retry` 带 `resplit:true`；后端 guard 检查有批改内容则 `PAPER_RESPLIT_LOCKED`，通过后作废旧子提交、重置父提交切分状态并重新判方向/识别/切分（v0.1.193） |
| 26 | 同一题（如第二题）第 1 页与第 2 页切片顺序颠倒 | `planPageSplits` 组内按 `upload_seq` 排序，且同页多块只按模型返回顺序；历史数据 `page_no` 与 `upload_seq` 不一致或模型返回的 crop 顺序倒置时，切片页序颠倒 | 排序优先来源页 `page_no`（与「整卷第 N 页」一致），同页多块按上下关系 y 从上到下、左右并排按 x 从左到右；前端 `compareAnswerPages` 统一同样顺序（历史记录展示也立即正确），「本题第 N 页」用展示序号（v0.1.194） |
| 27 | 后台批阅点击图片看到的是带水印整页原图，误以为没裁切；个别记录切片顺序自动排序仍不符合阅读顺序 | 原图灯箱默认展示未裁切整页，老师误判切图质量；`source_page_no`/crop 启发式排序在源页号与作答顺序不一致时仍可能颠倒，无人工修正入口 | 后台批阅/报告只展示按题裁切后的切片图，移除 `AnswerImageLightbox` 组件与所有查看原图入口；派生切片写 `slice_order`，`compareAnswerPages` 优先 `slice_order`；整卷批阅每题多页切片提供「上移/下移」按钮，经 `paper.slice.reorder`（仅员工、校验班级范围与切片集合、写审计）调整并刷新（v0.1.195） |
| 28 | 移除原图灯箱后切片图点不动、没有预览了 | 上一版为去掉整页原图入口直接删除了整个灯箱与点击事件，老师无法放大检查切片 | 新增 `SliceImagePreview`：点击切片缩略图打开灯箱，只渲染按题裁切后的切片图（不提供整页原图），支持放大/缩小/适应窗口并显示切片尺寸与裁切区域；整卷批阅与 AI 初批均接入点击预览（v0.1.196） |
| 29 | 同一题多张切片 OCR 只转写出第一页；切片过小把答题框边框切掉；重切后仍显示旧 OCR 文本 | OCR 单页失败即整题抛错（旧文本残留）；切片只在识别时扩 1.5% 且在合并前扩边，边框/笔迹仍被切；重切新建子提交后前端仍沿用旧 `answers` 文本 | 提示词要求 crop 包含完整作答框边框；识别保留原始 crop、落库时统一外扩 3.5%（派生 crop 与 page_assignments）；OCR `allowPartial` 逐页容错、成功页照常合并并显示逐页字数汇总、失败页明确提示；`answerOwnerRef` 按子提交归属文本，重切清空旧 OCR 状态（v0.1.197） |
| 30 | 整卷已有 OCR/批改内容时「重新切分」被保护拦截，管理员无法清理旧记录重新提交 | 删除只有学员端 `paper.submission.remove`（限本人、限可删状态），管理员/老师在整卷批阅页没有删除入口 | 管理员端整卷批阅页新增「删除整卷提交」（`paper.submission.delete`，仅管理员、二次确认、写审计）：软删除整卷父提交、全部逐题切片子提交、原图/派生图片与审核记录，幂等，成功后返回待审核队列；学员可重新提交（v0.1.198） |
| 31 | 管理员删除把学员原始提交和原图也删了，之后无法重切 | 上一版 `paper.submission.delete` 软删除整卷父提交、来源原图页、子提交与审核，整条记录消失 | 改为只清理切片与 OCR 文字：保留整卷父提交与 `page_role=source` 原始图片，只软删除逐题子提交（清空 answer_text）、派生切片页与审核记录；父提交重置切分/OCR/自动处理字段回 `queued_initial`，并立即内部 kick 按新规则重新判方向/切分；按钮改为「删除切片与OCR文字」，成功后留在整卷批阅页刷新（v0.1.199） |
| 32 | 清理切片重切后：Q1 变成 3 页切片、部分切片方向仍倒着、作答框边框被切掉 | ① `autoAnalyzePaperPages` 把旋转/裁边结果写回页面 `image_data`（原图被覆盖），再次重切在上次结果上重复旋转/裁边，损坏累积且无法恢复；② 旧版水印带裁剪按边缘近白像素占比裁最多 22%，白色答题纸边缘被整片裁掉连带作答框；③ 补救识别只发缺失题子集给每页，模型倾向在每页都判定有该题，一题被分配到所有来源页；④ 方向只问一次，模型对倒置图误返 0 | 上传另存 `original_image_data` 且视图剥离；每次重切从原图重新派生，不再覆盖原图；默认关闭水印带自动裁剪（仅安全留白≤12%）并把 0 解析修正；方向判定后复核一次并允许追加旋转、强化提示词；补救改用完整题目清单、单页（非作文）限制与重叠冲突/重复校验（v0.1.200） |
| 33 | 管理端「运行状态」页打不开/白屏（查不到运行状态） | v0.1.188 在 `AdminOps.jsx` 加了失败提醒卡片，用到 `Space`/`Alert` 和 `getPaperProcessingIssues`/`retryPaperProcessingIssue`，但忘了在文件顶部导入；`Space` 渲染即 ReferenceError，整页崩掉（构建不会报未定义标识符） | 补齐 antd 与 api 导入；增加防回归测试断言 AdminOps 的导入与 Alert 渲染；今后改 JSX 新增组件/接口后必须同时更新 import 并跑页面级导入扫描（v0.1.201） |
| 34 | 水印总是被「切掉」而不是「处理掉」：切片里水印被裁半/页面边框或正文被裁掉 | 旧方案把水印当边缘带用 `watermarkMaxTrimRatio` 裁掉，或让模型 crop 收紧避开右侧/边缘水印，实际是切页面/切 crop；`watermarkMaxTrimRatio` 置 0 后水印仍在图里；水印是覆盖在字迹/边框/桌面上的近白/浅灰笔画 | 新增 `eraseWatermarkRgba` 原位擦除：检测「外层纸面/边缘连通区 + 两侧夹深色」的近白水印笔画与边缘浅灰水印（排除字内封闭空白），用邻域扩散修复为周围纸色/墨色，不裁页面；`rotateAndTrimJpegDataUrl` 转正后先擦水印再去留白，仅擦水印也重编码输出，记录 `auto_watermark`；提示词明确水印由系统擦除、禁止为避水印缩小 crop/切边框（v0.1.202） |
| 35 | AI 初批里学员的提交突然消失（魏和平的两份提交不见了） | `handleSubmissionList` 先取最近 50 行再过滤软删与切片合并；清理切片/重切产生大量软删子提交、派生页记录与切片行，把更早的有效整卷提交挤出前 50 名；AI 初批页只取 50 行 | 列表改为按 id 游标取全量→内存按更新时间倒序→过滤→再截断 limit；AI 初批拉取上限提到 200；新增列表配额回归测试（v0.1.203） |
| 36 | 旧版 v0.1.198「删除整卷提交」把整卷父提交与原图一并软删，学员提交消失且无法重切 | 误删只打了软删标记但无恢复入口，后续修复版已改为只清切片，已删记录仍无法在界面找回 | 新增管理员 `paper.submission.restore` 与运行状态页「恢复误删的整卷提交」：按 `deleted_reason=admin_delete_paper_submission` 找回被旧版误删的整卷父提交+来源原图页、清空软删并重置回 `queued_initial` 自动重切（旧子提交/派生切片/审核保持作废，写审计、幂等）（v0.1.203） |
| 37 | AI 初批页报「提交列表加载失败 [INTERNAL_ERROR]」 | v0.1.203 把 `submission.list` 改为 `queryAll("submissions")`，但 `createSubmissionHandlers` 解构参数漏了 `queryAll`（只在 `paper.js` 解构了），运行时 ReferenceError → INTERNAL_ERROR；静态正则测试与构建都发现不了 | 在 `submission.js` 的 `createSubmissionHandlers(deps)` 解构中补 `queryAll`；用脚本比对 kernel 导出与各 handler 解构排除其它遗漏；新增解构回归断言（v0.1.204） |
| 38 | 去水印后切片还是「切多了」：行末与底部文字被切、作答框被裁 | ① `computeContentTrim` 默认仍开 `maxTrimRatio:0.12`，按「整行全亮」把照片四边白色纸边各裁最多 12%，纸边连着作答框/行末文字时整条裁掉；② v0.1.202 水印擦除按连通区/邻域过宽，误擦整片纸面与印刷表格长线；③ 旧记录无原图时只能基于已裁过的图再切 | `TRIM_DEFAULTS.maxTrimRatio` 默认改 0（不自动裁页面边缘，显式传参才裁）；`eraseWatermarkRgba` 只擦「边缘带内孤立小块」水印（亮块 ≤1% 页面、不触边；灰块 ≤0.5%、外接 ≤短边 12%、≥50% 在边缘带），并跳过紧邻墨迹的灰像素防削笔；提示词说明未裁页面边缘；需对旧记录点重新切分/清理切片（新版从原图重派生）（v0.1.205） |
| 39 | 后台处理报「方向检测模型请求超时」，点「重试后台处理」又报「无法连接后台处理服务」 | ① 失败重试无条件 `resetOrientation:true` 把所有页方向/归属清空重跑，5 页多批次超过内部调用 20s 客户端超时（`budget+8000`），前端只拿到连接失败；② 单批页面处理可能 15+5+12=32s，但 budget 只在批后检查；③ 方向 8s / 归属 7s 超时对较慢视觉模型过紧；④ 重试按钮/读取整卷前端等待 25–30s 小于一页最坏处理时间 | 显式重新切分才重置方向，普通重试只续跑未完成页（全部已识别才清空归属、保留方向）；每批开始前检查预算并触发队列续跑；方向 15s、归属 12s、复核 5s；内部调用等待 `min(52s, budget+33s)`，前端相关接口等待 48s（v0.1.206） |
| 40 | 切片又卡住：新提交/重切的整卷一直停在处理中，队列不自动推进，整卷批阅页不刷新 | ① `listPaperQueueCandidates` 先按 `updated_at` 取前 N 行再内存过滤；已完成的整卷同样是 `queued_initial` 且更新更早，数量超过 limit 后把待处理整卷挤出候选列表，worker 与 `countPendingPaperQueue` 都看不到 → 永不续跑；② 整卷批阅页没有轮询，重切/重试后不自动刷新 | 候选扫描改为按 id 游标分页扫全量 `queued_initial` 再过滤排序截断；整卷批阅页在未切分且未失败时每 4 秒自动轮询刷新、失败停止（v0.1.207） |
| 41 | 待处理队列里为什么存放着历史已完成记录 | 父提交整卷 `state` 一直保持 `queued_initial`（用于整卷状态/显示），切分完成只写 `split_done:true` 不改 state；队列候选按 state 查询再内存过滤，历史记录长期留在同一状态集合里越积越多 | 增加显式入队标记 `queue_active`：提交/重切/重试/恢复/清理后入队为 true，切分完成与失败到上限离队为 false；候选查询直接 `.eq('data->>queue_active', 'true')`，队列只装活动任务（v0.1.208） |
| 42 | 切片右侧/边框仍被切没，去水印管线越改越容易误伤；重新切分后不知道成功还是卡住 | ① 去水印（水印带裁剪/像素擦除）对真实答题纸边框误伤风险高，用户要求彻底去掉去水印功能；② 整卷批阅页重新切分只提示「稍后自动刷新」，没有完成/失败通知，无法判断是否卡住 | 彻底删除去水印实现（`eraseWatermarkRgba`/`ERASE_DEFAULTS`/`watermarkMaxTrimRatio`/水印带扫描、`erased/watermark` 字段、提示词与前后端文案），水印原样保留；重新切分增加 info 开始提示 + 轮询/加载检测到 `split_done` 后 success「重新切分完成：已生成 N 题切片」、失败 error 提示原因并关闭监听（v0.1.209） |
| 43 | 去水印移除后第二/三/五题右侧仍显示不全（右边框/行末被切） | 模型给的 crop 右侧/D 底部贴近作答框与行尾（模型倾向过紧），落库四周只等量外扩 3.5%，照片右侧/底部无额外余量；且去水印移除后未强调右/底余量 | `splitCropOf` 右/下额外多扩 3%（合计 6.5%，夹紧 1）；提示词强调右侧与底部至少留 5%、坐标须越过最右/最底边框并复核；旧记录点重新切分（v0.1.210） |
| 44 | 切片右侧总是显示不全，加大 crop 外扩多次仍无效（第二/三/五题右侧边框/行末被切）；清理切片/重新切分完成后没有结果提示 | ① **展示层 CSS 根因**：裁切展示把内层 img 宽设为 100/crop.width%，但旧样式 `.teacher-paper-review__page img` 给 img 加了 `max-height:260px; object-fit:contain`，把图缩小并居中在自己盒子里，裁切窗口显示错位、右侧被裁；容器还被传入 `maxHeight` 破坏宽高比；此前只改 crop 数据无效；② 清理切片（handleDeleteSubmission）与重试后台处理未开启完成监听，只有重新切分有监听且提示不够明确 | 内层 img 强制覆盖 maxHeight none/objectFit fill（放在 baseImgStyle 之后）；容器剥离 maxHeight/maxWidth；CSS 限定 `>` 直接子图；调用方改外层滚动容器；清理/重切/重试统一开启监听，完成弹「重新切分完成：已生成 N 题切片」/失败弹「重新切分失败：原因」并更新横幅（v0.1.211） |
| 45 | 删除切片后重新切分，第四、五题「无作答切片」；第二/三/五题右侧仍切边 | ① `loadPaperContextForStudent` 只取班级前 200 条 assignments（无排序/分页），班级记录超过 200 条后本卷第四、五题 assignment 被截掉，`publishedIds` 缺题 → 模型题目清单没有这两题 → 重新切分只生成前三题；② 切图右边界已到图片 100% 仍缺边框，说明来源页图片本身右侧已截断（旧版无原图记录无法恢复） | ① assignments 改按 id 游标分页读全部再过滤本卷，恢复第四/五题切片；② 派生切片写 `source_has_original_image`，整卷批阅顶部 Alert + 切片说明 + 预览标签明确提示旧版原图缺失需学员重新上传整卷（v0.1.212） |
| 46 | 同类设计普遍存在：历史/软删除记录与有效记录同表，查询用固定 limit + 内存过滤，历史累积后把有效记录挤出 | v0.1.207 队列、v0.1.212 班级发布记录只是两个实例；全仓审计出学员提交列表/子提交/页面/报告、老师整卷批阅/汇总/重切保护、发布重复检查、题目/试卷/作业列表、班级成员/重复学员、AI 报告列表、管理员计数等同类写法（详见 HANDOFF 本版状态） | 学员端新增 `queryAllRows`（id 游标分页）替换全部固定 limit 子提交/页面/本人提交查询；API 端全部改为 `queryAll` 分页后先过滤软删/历史再排序截断；保留的采样统计与容量上限已在清单注明（v0.1.213） |
| 47 | 切图不准确：切多（把下一题标题栏/作答框带进上一题）、漏题（第三题少一张）、并题（第四题把第三题带上）；单靠 prompt 与 3.5% 外扩无法稳定 | 模型给出的归一化 crop 边界有偏差，且一次识别后无输出校验；一页多题时相邻题边界容易互相侵入 | 初始提示词增加「题与题边界」硬规则；新增输出前校验层：对多题页/过大块调用二次视觉校对（8s 超时失败沿用初版）并按题合并（漏题补初版、新增题补入）；`planAutoAssignments` 输出前对跨题重叠按中点确定性切开；记录 `auto_assign_verified`（v0.1.214） |
| 48 | 源码包持续增长、前端存在不再使用的组件与生成物 | v0.1.194 学员端改为整卷提交后，逐题上传组件 `StudentAnswerBox`/`StudentPaperSlice` 与 `ScorePanel` 已不被页面引用但仍在包里；`sync-shared` 无条件给两端复制全部契约/未用内核、前端生成无人引用的 actions/errorCodes/chat；根 package.json 仍挂云函数专用 tesseract 依赖 | 删除 4 个死文件与专用测试；`sync-shared` 按 `RUNTIME_SKIP` / `CONTRACT_FILES_FOR` / 前端白名单只复制运行时真正用到的文件；根依赖去掉 tesseract 三件；包体 242→226 文件、3.19MB→3.02MB（v0.1.215） |
| 49 | 管理员打开页面也要下载学员/老师全部页面代码，首包过大 | `App.jsx` 静态 import 全部 20 个页面，Vite 打包为单个 2.66 MB 主包；下单页/老师页/管理端页功能互斥但被打进同一 chunk | 页面全部改 `React.lazy` 路由懒加载 + `Suspense`/错误边界 + 旧分包刷新兜底；主包 2.66MB→1.67MB（gzip 814→481 kB），57 个按页面分包（v0.1.216） |
| 50 | 本地 `pnpm test` 全绿，推 tag 后 GitHub Actions 在 Run tests 失败 | v0.1.215 删除根 `package.json` 的 tesseract 依赖后，测试仍通过是因为本机旧 `node_modules` 里残留着 tesseract 包；CI 干净安装后 `ocrCloud` 测试找不到 `@tesseract.js-data/chi_sim`（`functions/api/lib/ocr/tesseract.js` 从根 node_modules 解析） | 把 tesseract 三件（`tesseract.js`、`tesseract.js-core`、`@tesseract.js-data/chi_sim`）作为测试专用依赖放回根 `devDependencies` 并重生成 lock；用清空 node_modules 的冻结安装 + Node 20.19.0 验证 491/491 通过（v0.1.216） |
| 51 | 云应用部署失败：`CLOUDBASE_OFFICIAL_MANIFEST_INVALID`「cloudbaserc.json 包含平台不支持的字段 triggers」 | 云应用托管发布通道对 `cloudbaserc.json` 字段做白名单校验，不允许源码声明云函数定时触发器（CloudBase 本身有能力，但这条通道不放行）；平台在流水线阶段才报，本地构建与测试不报 | 从 `cloudbaserc.json` 删除 `api.triggers`（函数基本声明保留）；入口仍识别 `evt.Type === 'Timer'` 并走 `handlePaperProcessingQueueTick`；测试改为「不声明 triggers + 入口保留 Timer 兼容」；需要定时巡检只能走平台侧支持的触发方式（v0.1.217 / 部署 0.1.226） |
| 52 | 云应用源码准备失败：`RESERVED_PATH`「`scripts/runtime-files.mjs`: 源码包含私密或宿主文件」 | 与坑 10 同源：文件名命中平台保留词 `runtime` 被黑名单扫描拦下；该文件只是本地打包工具，不含密钥 | 改名 `scripts/pkg-files.mjs` 并同步 `scripts/sync-git.mjs`、`scripts/check-shape.mjs` 的 import；新增开发脚本避免用 `runtime` 命名 |
| 53 | 部署后页面标题显示 v0.1.217、平台部署记录却显示 0.1.226 | 发 tag 时 `package.json` 仍停在 0.1.216；平台按「向上递增」分配部署版本号 | 发 tag 前同步 `package.json` version 与 `AppShell.jsx` 标题版本，与 tag 对齐；平台版本号以部署记录为准（两者跑同一份源码） |
| 54 | 定时触发器被平台禁用后，队列无人访问就停着不动 | 云应用发布通道不允许源码声明 `triggers`（坑 51）；队列设计上依赖「有人提交/有人打开列表/点重试」触发 | 方案 A：`paper.processing.tick`（员工通道）现数积压 → 无积压直接返回 → `app_config` 一行 20s 共享节流 → 复用 `kickStudentPaperQueue(12s)`；`AppShell` 在教师/管理员页面**可见**时每 50 秒调一次心跳，隐藏/关闭即停。定时巡检仍不可用，需真无人值守时走方案 B（外部定时器 + 受保护入口，待平台确认能力） |
| 55 | 方案 B 外部定时器拿不到 `OPEN_SES_APP_SECRET`，无法对 `paper.processing.queue` 签名 | 平台托管密钥只在云函数进程内（坑 51 的约束延续）；外部定时器不在云应用内，无员工身份、也没有该密钥 | 新增专用调度通道：`paper.processing.cron`（student-api 匿名入口，handler 内校验调度 token 哈希：`HMAC-SHA256(OPEN_SES_APP_SECRET, 'paper-cron|'+token)`，常量时间比较，disabled 即拒）；管理端「应用设置」卡片生成/轮换/停用 token（`app_config.paper.processing.token` 只存哈希、明文只显示一次、写审计）；外部定时器 `Authorization: Bearer <token>` POST `/mcp` 即可（2026-12-26） |
| 56 | 腾讯云 OCR 题号锚点只有代码、默认 `off`，配置只能手写 `app_config` 或环境变量 | 路线1 接入时未做 Admin UI（文档 §7「后续可做」），管理员无法自助开启/切换 shadow→commit | 新增 `config.ocr.anchor.get/save`（仅管理员，读写 `app_config.ocr_tencent_config`，与 `anchorProbe.js` 同口径）+ 管理端「应用设置」卡片「腾讯云 OCR 题号锚点（路线1）」：mode/engine/抽样/超时/容差/密钥（回掩码、留空沿用、开启 shadow/commit 前必须有密钥、写审计不记密钥）。命名避开旧接口 `config.ocr.*` 的禁用正则（modelRegistry / qualityAudit 断言收紧为排除 `config.ocr.anchor.*`）（2026-12-26） |
| 57 | 点「删除切片与OCR文字 / 重新切分 / 重试后台处理」看起来没反应，加载整卷越来越慢 | api 交互接口同步等 student-api 把整批视觉识别跑完（单页 30~40s，多页超 60s 函数时限与前端 48s 超时）；删除重切/重试走 `callStudentPaperInternal`、读取整卷走 `kickStudentPaperProcessing(10000)`、心跳走 `kickStudentPaperQueue`，全部同步阻塞 | `paper.processing.kick`/`queue` 增加 `background:true`（立即回执、进程内继续处理）；api 侧 `fireStudentPaperInternal`（最多等 2s）替换读取/删除重切/重试/恢复/心跳/列表 6 处；整卷批阅页 pending 时显示「正在后台切分整卷… 已识别 X/Y 页」（v0.1.229） |
| 58 | 整卷后台处理第一步报「第 1 页：result is not defined」 | `autoAnalyze.js` 页面写回循环里 `auto_assign_verified: Boolean(result && result.verifyApplied)` 引用了不在作用域的 `result`（只有 `prep`）→ ReferenceError；v0.1.217 那条线修过，v0.1.219 分支未同步 | `verifyApplied` 存进 `preparedById[pageId]`，写回改读 `prep.verifyApplied`（v0.1.230） |
| 59 | 修完 result 后又报「第 1 页：verifyApplied is not defined」 | `autoAnalyzePaperPages` 有两个并列 for 循环：第一遍准备循环有 `const result`，第二遍写回循环两者都没有；v0.1.230 把 `result.verifyApplied` 改成裸 `verifyApplied` 放进第一遍循环 → 仍越界 | 第一遍循环存 `Boolean(result && result.verifyApplied)` 到 `preparedById`，写回循环读 `prep.verifyApplied`；用 AST 作用域核对确认全文件无未解析 result/verifyApplied（v0.1.231） |
| 60 | 后台报「未识别到部分题目的作答区域（1 题：Q4）」，重试多次仍失败、整卷 0 切片 | ① `parseAutoAssignModelText` 用严格 `normalizeCrop`，略超图片边缘（>1.0001）的框整题丢弃，而提示词正要求模型把框画到边缘/越过边框 → 贴边题（Q4）在首次识别/校对/补救三处全部被丢；② 补救后仍有题未覆盖就整卷判失败并清空识别结果，一题缺失拖死整卷 | ① 新增 `normalizeModelCrop`：≥60% 在图内的越界框夹回 [0,1]（大半在图外/过小/非数字仍丢）；② 补救后仍未覆盖时按已识别题目先切分，未识别题号记入 `auto_processing.uncovered_question_nos`，页面黄色提示、其余题可先批阅（v0.1.232） |
| 61 | 切片范围过大：每题切片底部多出下一题「第X题」标题栏与开头几行作答 | ① 模型把上一题 crop 底边画进下一题，`clampCrossQuestionCrops` 按重叠区中点均分，上一题保留到中点（含下一题前半）；② 落库 `splitCropOf` 无条件向四周扩 3.5%、右/下再 +3%，已紧贴下一题的 crop 又向下扩 6.5% 钻进下一题 | ① 重叠整段归下一题：上一题底边回剪到下一题顶 − 0.4%（异常同高度才退回中点）；② `neighbourPadBounds` 按同页相邻题 crop 限制上下左右外扩（留 0.3% 间隙，同题多块不限制，空白方向照常外扩），`splitCropOf` 按边界夹紧（v0.1.233） |
| 62 | 第二题跨页切片顺序总是颠倒：本题第 2 页来自整卷第 1 页，应互换 | `compareAnswerPages` 无条件优先 `slice_order`，自动切分写入的 `slice_order` 与来源整卷页号相反时跨页题两页就整题颠倒；`applyPaperSplit` 只按上游 `group.pages` 顺序编号 | 比较器只在两边都带 `slice_order_at`（手动上移/下移）时按 `slice_order`，否则按来源整卷页号升序、同页从上到下/从左到右；`applyPaperSplit` 生成派生页前按来源整卷页号重新稳定排序再编号（v0.1.234） |
| 63 | 点了「重新切分」像卡住：一直显示旧切片/假成功提示，或补救阶段「已识别 5/5」很久不出切片 | ① 前端：重切后立刻刷新拿到旧的 `split_done=true`，被误判为完成并停止轮询；② 后端：补救逐页调模型期间不续租（45s 租约到期被轮询重复接管），且 background 单次预算仅 12s 常跳过补救 | 前端 `waitingReset` + `resetSeenRef`：观察到 `split_done=false` 前不报完成、持续轮询并显示「正在启动后台重新切分…」；补救每页调用前续租（`guard.touch`），background 内部 wait_ms 提到 28s（v0.1.235） |

---

## 七之三、契约表（当前共享契约与 action 约定）

**共享契约文件（单一源码 `shared/contracts/`，`node scripts/sync-shared.mjs` 同步两端与前端）**

| 契约 | 文件 | 消费方 | 说明 |
|---|---|---|---|
| 提交状态机 | `shared/contracts/submission.json` | `shared/backend/submission/state.js`、前端 `src/lib/shared/submission.js` | 九态枚举、中文标签、流程、合法迁移表、时间戳字段、报告可见态、待审核队列/学员待办枚举 |
| 错误码目录 | `shared/contracts/errorCodes.json` | 两端 `lib/shared/contracts/`、前端 `src/lib/shared/errorCodes.js` | 10 个域错误码（GENERAL/AUTH/RUBRIC/PAPER/SUBMISSION/GRADING/REVIEW/REPORT/OCR/IMAGE）、统一信封形状、可重试域（GRADING/OCR） |
| 逐 action 契约 | `shared/contracts/actions.json`（校验器 `shared/backend/contracts/actionSchema.js`） | 两端 `lib/shared/{contracts,backend/contracts}/`、前端 `src/lib/shared/actions.js`（自动生成） | 78 个已注册 action（API 62 + student-api 21 去重）的入参必填/可选/互斥必填/上限/枚举、响应信封与投影口径、错误域；前端可复用 `validateActionRequest` 做即时提示（不作为放行依据） |

**统一信封（`shared/backend/envelope.js`）**

- 成功：`{ ok: true, data }`；失败：`{ ok: false, code, message, detail }`（`detail` 缺省归一为 `null`）
- 异常转换：`failFromError(error, fallbackCode, fallbackMessage)` 保留业务错误码与 detail，未知异常落兜底码
- 学员整卷上下文失败：`paperFail` / `failPaperContext`（`PAPER_EMPTY` 等原码透传，缺省兜底 `PAPER_LOAD_FAILED` 与「整卷提交加载失败」）

**action 约定（入口路由：`functions/api/index.js` 的 `HANDLERS`、`functions/student-api/server.js` 的 `ACTIONS`）**

| 域 | action 示例 | 入参要点 | 返回 / 错误码要点 |
|---|---|---|---|
| 身份/管理 | `health`、`user.me`、`student.login/me/logout/list/setStatus`、`class.list/create/members/inviteCode/addStudent`、`stats` | 员工走平台身份；学员走 `student_token`；写操作以 `revision` 乐观锁 | 未登录 `UNAUTHENTICATED`；角色不足 `FORBIDDEN`；学员登录失败见 AUTH 域错误码；`student.login` 返回当前会话 token 与班级信息 |
| 评分标准 | `rubric.import/get/list/revise`、`paper.rubric` | `rubric_id`、`version`、`rules[]`（`code/criterion/max_score/negative_example/layer`） | 结构校验失败返回问题列表（`SCORE_NOT_CLOSED`/`CODE_DUPLICATED`/`CRITERION_EMPTY`/`RUBRIC_VALIDATION_FAILED`） |
| 试卷/题目/发布 | `paper.list/get/create/update/delete/recycleList/restore/purge/compose/standardize`、`question.*`、`assignment.create/list/get` | 题目用 `paper_id` 归属；发布只传 `question_id + class_id`（不复制题干） | 软删除默认不进列表；`paper.purge` 有作业/提交引用拒绝并写审计；发布快照冻结采分点版本（`ASSIGNMENT_ALREADY_PUBLISHED` 阻止同题同班重复发布） |
| 提交/批改/审核 | `submission.create/get/list/transition/revise`、`ai.grade`、`review.save/get`、`paper.submission.get`、`submission.page.add/update/remove` | 学员仅能推送到 `queued_initial`；写答案 `submission.answer.set` | 非法迁移 `ILLEGAL_TRANSITION`（带 `from/to/allowed`）；差异项必须带五类 `attribution`；快照不可覆盖 |
| 报告 | `report.paper.get`、`report.grade.generate`、`report.ai.list/get/generate/remove` | 报告只读派生；未老师终审不生成报告 | 未确认 `NOT_TEACHER_CONFIRMED`；AI 报告 schema 失败 `AI_REPORT_BAD_SCHEMA` |
| 模型/OCR/配置 | `config.model.get/save/refresh/remove/bind/test`、`ocr.recognize` | 密钥仅服务端；公开状态脱敏 | `OCR_UNSUPPORTED`/`OCR_FAILED`/`INVALID_IMAGE`/`IMAGE_TOO_LARGE`；公开状态永不回密钥 |
| 学员 HTTP 通道 | `paper.submission.create/page.add/page.update/page.remove/split/submit/autoPage/view`、`page.image`、`assignment.list/get`、`submission.create/list/get`、`report.paper.get` | 全部要求 `student_token`；班级取自学员记录 | 仅能读写本人提交/本班作业；`page.image` 只返回目标页图片 |

> 说明：逐 action 契约以单文件清单 `shared/contracts/actions.json` 落盘（78 个 action 全覆盖；非每 action 拆文件，控制源码包 512 文件上限），字段级校验见 `shared/backend/contracts/actionSchema.js`。当前为**契约与轻量校验器齐备**态：入口未默认开启全量前置拦截（避免改变既有 handler 业务错误码与兼容行为），后续可在 handler 包装层按需启用。业务规则（状态迁移/四项校验/计分/角色范围）仍由领域内核唯一裁决。

---

## 八、测试

```bash
# 必须显式列出文件（Node 24 下目录 glob 会失败）
node --test scripts/rubric/__tests__/*.test.mjs
```

**当前 490 条全绿（42 个测试文件，存于 Git 完整仓库 scripts/rubric/__tests__）；重构相关共享内核/契约/分层检查集中在 `sharedKernel.test.mjs`（7 条），覆盖：

| 测试文件 | 覆盖内容 |
|---|---|
| `parse.test.mjs` | Markdown/TSV 解析（含全角/半角归一） |
| `validate.test.mjs` | 四项校验（分值闭合/编号唯一/判据可检验/标签冲突） |
| `import.test.mjs` | 导入器端到端 |
| `grading.test.mjs` | 取证纯逻辑（证据定位、降级、assign 计分） |
| `config.test.mjs` | 密钥掩码、形态校验、对外状态不含密钥 |
| `sampleData.test.mjs` | 内置样例答案能命中采分点 |
| `library.test.mjs` | 内置采分点库数据合法性 |
| `sdQ1Answer.test.mjs` | 山东 Q1 样例答案端到端（全部命中得满分、缺失要素只给对应分） |
| `rolePolicy.test.mjs` | 角色授权、最后管理员防降级 |
| `studentAuth.test.mjs` | 学员凭证逻辑（三者匹配、token 哈希、过期） |
| `studentEnroll.test.mjs` | 学员登记与邀请码契约 |
| `studentChannel.test.mjs` | 双通道契约、HTTP 安全边界、页面可达性 |
| `questionContent.test.mjs` | 题目内容模型、参考答案不下发学员 |
| `layout.test.mjs` | 信息架构（菜单是名词、动作挂对象） |

### 测试编写注意

- **必须显式列文件**，不能用目录：`node --test dir/` 在 Node 24 报 `Cannot find module`
- 路径用 `path.join(HERE, '..', '..', '..')` 反推项目根
- 断言要说明「为什么这条重要」，不要只写 `assert(x)`

---

## 九、代码入口索引

| 文件 | 作用 |
|---|---|
| `src/lib/api.js` | **唯一数据出口**，双通道路由在此 |
| `src/lib/constants.js` | **唯一枚举源**（状态机、角色、归因分类等） |
| `src/App.jsx` | hash 路由表 + 身份加载 + 学员区/公开路由分支 |
| `src/components/AppShell.jsx` | 员工端外壳与导航（学员端不用它） |
| `functions/api/index.js` | Event 云函数入口：路由表 + 外壳（179 行，≤300 达标；handler 与基础设施已迁出；含定时触发器队列推进分支） |
| `functions/api/handlers/admin.js` | 后台/身份 handler 组（班级/学员/用户/统计/健康检查/状态迁移/单题提交，依赖注入） |
| `functions/api/handlers/model.js` | 模型/配置/OCR handler 组（注册表读写、`config.model.*`、运行时解析、连通性测试、`ocr.recognize`，依赖注入） |
| `functions/api/handlers/report.js` | 报告 handler 组（`report.paper.get` 整卷数据包、`report.grade.generate`、`report.ai.*`，依赖注入） |
| `functions/api/handlers/rubric.js` | 评分标准 handler 组（`rubric.import/list/get`、`resolveRubricBind`，依赖注入） |
| `functions/api/handlers/grading.js` | AI 批改与辅助整理 handler 组（`ai.grade`、`paper.standardize/compose/rubric`，依赖注入） |
| `functions/api/handlers/ops.js` | 运营自检与角色管理 handler 组（`ops.status`、`user.setRole` + `OPS_TABLES`，依赖注入） |
| `functions/api/handlers/submission.js` | 提交/审核 handler 组（`submission.list/get/answer.set/revise`、`page.image`、`review.get/save`，依赖注入） |
| `functions/api/handlers/paper.js` | 试卷/题目/作业/批阅 handler 组（`paper.*`、`question.*`、`assignment.*`、`paper.submission.get`、统计聚合，依赖注入） |
| `functions/api/kernel.js` | 入口运行时内核（平台配置/SDK、返回与异常、DB 原语、状态机执行、鉴权与范围、投影、审计；导出 114 个名字供入口装配与各 handler 组注入） |
| `functions/api/modules/*` | 领域门面（identity/model/submission/paper/rubric/grading/review/report/model/admin/base + 领域 prompts.js） |
| `shared/backend/**` | 两端共享纯逻辑内核（含 `contracts/actionSchema.js`）+ `shared/contracts/{submission,errorCodes,actions}.json`，`node scripts/sync-shared.mjs` 同步并生成 `src/lib/shared/actions.js` |
| `src/features/{imaging,paper,report,review,rubric,submission,grading,admin}/` | 前端领域层（纯逻辑库 + 展示组件），每域 `index.js` 统一导出 |
| `src/features/*/*View.js(x)` | 页面展示辅助/纯展示子组件（只接收 props、不请求数据、不持业务状态）：`grading/gradingPresentation.jsx`（AI 批改页切片缩略图）、`review/teacherReviewPresentation.js`、`report/reportViewPresentation.js`、`report/gradeReportView.js`、`rubric/rubricBuilderView.js`、`paper/paperCleanView.js`、`admin/adminPaperView.js`、`admin/adminReportsView.jsx`（报告详情抽屉）、`admin/adminSettingsView.js`；旧 `src/lib/*` 兼容出口已删除（只保留重构后路径），页面与测试直接引用 `features/**` |
| `shared/backend/grading/engine.js` | 取证纯逻辑/策略引擎（唯一实现） |
| `shared/backend/identity/studentAuth.js` | 学员凭证逻辑（唯一实现） |
| `shared/backend/config.js` | AI 密钥掩码与校验（唯一实现） |
| `shared/backend/report/gradeReport.js` | 标准批改结果报告（只读拼装，不重算分数） |
| `shared/backend/report/aiReport.js` | AI 个性化报告 prompt / schema 清洗 / 标准模板 Markdown |
| `src/pages/admin/AdminReports.jsx` | 管理员报告管理页（#/admin/reports） |
| `src/components/GradeReportPanel.jsx` | 批改结果报告 + AI 个性化报告面板（AI 初批页） |
| `src/components/PaperReports.jsx` | 标准化批改报告壳层（未就绪提示 + Tabs 页签编排，49 行） |
| `src/features/report/paperReportsView.jsx` | 标准化报告展示子组件（作答页懒加载图/导出操作/能力诊断视图/分析视图） |
| `functions/student-api/server.js` | HTTP 学员端入口壳层（路由表 ACTIONS + HTTP 服务，186 行） |
| `functions/student-api/kernel.js` | 学员入口基础设施（配置/DB 原语/响应信封/学员身份/投影，导出 47 个名字） |
| `functions/student-api/actions.js` | 学员端全部 action 实现（作业/提交/整卷切分/报告/图片/审核读取，39 个导出） |
| `scripts/rubric/` | 采分点导入器（parse/validate/import/template）；测试与 samples 仅存 Git 仓库，不进云端包 |
| `scripts/sync-git.mjs` | 云端运行时工作区 ↔ Git 完整仓库同步（push/pull/stage；测试/文档不进云端包） |
| `scripts/run-tests.mjs` | 测试入口（完整仓库直接跑；云端工作区自动到本地完整仓库跑） |
| `scripts/rubric/samples/` | 解析/校验样例文本（测试用） |
| `shared/backend/paper/shenlunTaxonomy.json` | 标准类目唯一数据源（前端直接跨目录引用，云函数经 sync 同步） |

---

## 十、接手第一件事

按这个顺序，不要跳：

1. 读第六节，完成部署
2. 跑 `node --test scripts/rubric/__tests__/*.test.mjs`，确认 473 条全绿
3. 按 6.2 第 6-8 步恢复数据并走通一次真实链路
4. **重点补跑第五节 5.2 的未验证项**，尤其是学员完整提交链路
5. 再决定做哪一个缺口（建议先补材料原文，否则学员端不可用）

---

## 十一、Git 仓库与版本发布

- **远端**：`https://github.com/MindSow/ai-shenlun-review`（**公开**仓库，`main` 为默认分支）；完整仓库（运行时 + 测试 + docs + 本交接文档）都在 GitHub 上，云端运行时工作区 `C:\dshws` 只放运行时文件。
- **配置**：远端 `origin` 已设；提交身份 `mark <454215117@qq.com>`；本机 Git 为 PortableGit（`C:\Users\EDY\AppData\Local\Programs\GitPortable\cmd\git.exe`，已加入用户 PATH）。
- **日常提交**：改动经 `scripts/sync-git.mjs push` 进入完整仓库后，由用户指定时机提交并推送（`git add -A && git commit -m "..." && git push`）；普通推送到 `main` **不触发** Actions。
- **版本 tag**：`git tag vX.Y.Z && git push origin vX.Y.Z` 会触发 GitHub Actions `build-source-zip`：在完整仓库跑 `pnpm test` → `pnpm run build` → `scripts/sync-git.mjs stage` 生成纯运行时目录 → 校验平台打包规则（≤512 文件 / ≤4 MiB 解压 / ≤12 MiB ZIP）→ 打包 `ai-shenlun-review-deploy.zip` 并挂到同名 Release。公开仓库使用标准 `ubuntu-latest` runner **不计分钟数**；私有仓库会消耗每月 2000 分钟免费额度。
- **注意**：tag 名不可复用（重复推送同名 tag 会失败）；本交接文档含部署 operation ID 等内部记录，公开仓库可见，转私有/公开前留意。`HANDOFF.md` 属 `.md` 开发资料，`sync-git.mjs stage` 不会把它打进部署 zip，云端工作区也不含它。
