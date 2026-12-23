# AI 申论批改 — 交接文档

> **用途**：把本项目迁移到另一个企业账号时，接手方（人和 AI）读这一份就能继续。
> **最后更新**：2026-12-23
> **本版状态**：v0.1.178 对话开发体验修正（工作区 `pnpm test` 直测最新代码）：① `scripts/run-tests.mjs` 改为：在云端工作区执行时先自动调用 `sync-git.mjs push`（把工作区最新运行时代码同步进 Git 完整仓库），再在仓库里跑全部测试——不需要先手工 push，对话里改完工作区代码可直接 `pnpm test`；② 修正子进程启动：本机 `node` 是 Electron 桌面端 shim（`process.execPath` 为桌面 exe），脚本内设置 `ELECTRON_RUN_AS_NODE=1` 后所有子进程才以 Node 模式运行（否则 pnpm 下起 GUI 失败）；③ 验证：`node scripts/run-tests.mjs` 472/472 通过，`pnpm exec node scripts/run-tests.mjs` 472/472 通过（注：本沙箱 pnpm run 的 PATH 无 `node`，`pnpm test` 需在普通装有 Node 的机器/终端运行；Git 用户本机无此限制）；`pnpm run build` 通过；版本 0.1.178；数据准备 `prep-20261223-shenlun-178`（operationId `894edbfc3ab316b13ca74dd2b1f5e31523380b642aa2f9827dfd6c6179844309`，2,960,678 字节 / 239 文件）→ 开发环境部署请求 `desktop-f0216695-ab82-4169-8144-458bf50911d3`（operationId `0fdb28e9bf5f285fd6974fc5f5342709d9588995285dadb7b89d47068114f192`，已受理入队）。
>
> **上一个版本状态**：v0.1.177 云端包与开发资料分离（Git 完整仓库 + 纯运行时云端工作区）：① 布局调整——`C:\github-export\ai-shenlun-review` 作为 **Git 完整仓库工作树**（运行时代码 + 测试 43 文件 + samples + `docs/` 规划与设计文档 + HANDOFF.md + README/.github；总计 301 文件/3.80MB，提交推送由用户本机 Git 执行）；`C:\dshws` 作为 **云端运行时工作区**（只含运行时文件，239 文件/**2,923,815 字节 ≈ 2.79MiB**，距 4MiB 上限余量约 1.27MiB）；② 新增 `scripts/sync-git.mjs` 三类操作：`push` 云端运行时→Git 仓库（只镜像运行时文件，保留测试/文档）、`pull` Git 仓库→云端工作区（清掉开发资料）、`stage --src --dest` 生成纯运行时目录（CI/上传用）；开发资料判定：`*.md`、`docs/**`、`.github/**`、`.gitignore/.gitattributes`、`node_modules/dist`、`scripts/rubric/__tests__/**`、`scripts/rubric/samples/**`、`scripts/_*` 临时脚本；③ 新增 `scripts/run-tests.mjs` 测试入口（从脚本目录/`SHENLUN_GIT_REPO`/默认仓库找 `scripts/rubric/__tests__` 显式执行；云端工作区无测试时自动转到本地完整仓库执行）；`package.json` 的 `test`/`rubric:test` 改用它；测试文件仅存 Git 仓库（云端包移除测试 665KB、样例 17KB、HANDOFF 39KB），`sharedKernel.test.mjs` 文档漂移测试在 HANDOFF 缺失（公开克隆/CI）时跳过；④ GitHub Actions workflow 更新：先在仓库跑 `pnpm test`（472 条）→ 构建 → `node scripts/sync-git.mjs stage . cloud-stage` → 校验纯运行时目录（含禁止混入 `__tests__`/`docs` 断言）→ 压缩 `ai-shenlun-review-deploy.zip`；`.gitignore` 忽略 `cloud-stage/`/zip；README 更新测试数与体积策略说明；⑤ 本地备份：`C:\dshws-archive\source-v0.1.176\`（分离前完整云端工作区快照 289 文件/3,655,571 字节）；⑥ 验证：全量 472/472 测试通过（在完整仓库跑；云端工作区经 `run-tests.mjs` 回退仓库亦通过）；`pnpm run build` 通过；版本 0.1.177；数据准备 `prep-20261223-shenlun-177`（operationId `ec34dcb2330d54edad16beb91614b7b90baf3fdf8c48072d538e4a9654cdd7f9`，2,959,531 字节 / 239 文件，距 4MiB 余量约 1.24MiB）→ 开发环境部署请求 `desktop-2166248d-2343-4a53-8940-8e3e6a71db82`（operationId `3c1c1c749838c5b26a1e7fecd3904ae69849eef53a0abf0b6808ca18ecd5a018`，已受理入队；上一版 v0.1.176 `ready: true`，部署版本 `ses-8d19d217386f79c5ecdc03e2702c-001`）。注：本沙箱未安装 `git` 命令，仓库工作树已就绪，由用户在其装有 Git 的环境执行 init/remote/commit/push。
>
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
| **后端入口已达标（api + student-api）** | `functions/api/index.js` **160 行**、`functions/student-api/server.js` **174 行**（均 ≤300）；基础设施在 `functions/api/kernel.js`、`functions/student-api/kernel.js`，业务在 `handlers/*.js` 与 `student-api/actions.js` | 保持入口只装配路由与外壳，继续前端 features 展示组件整理与文档收尾 |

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

---

## 七之三、契约表（当前共享契约与 action 约定）

**共享契约文件（单一源码 `shared/contracts/`，`node scripts/sync-shared.mjs` 同步两端与前端）**

| 契约 | 文件 | 消费方 | 说明 |
|---|---|---|---|
| 提交状态机 | `shared/contracts/submission.json` | `shared/backend/submission/state.js`、前端 `src/lib/shared/submission.js` | 九态枚举、中文标签、流程、合法迁移表、时间戳字段、报告可见态、待审核队列/学员待办枚举 |
| 错误码目录 | `shared/contracts/errorCodes.json` | 两端 `lib/shared/contracts/`、前端 `src/lib/shared/errorCodes.js` | 10 个域错误码（GENERAL/AUTH/RUBRIC/PAPER/SUBMISSION/GRADING/REVIEW/REPORT/OCR/IMAGE）、统一信封形状、可重试域（GRADING/OCR） |
| 逐 action 契约 | `shared/contracts/actions.json`（校验器 `shared/backend/contracts/actionSchema.js`） | 两端 `lib/shared/{contracts,backend/contracts}/`、前端 `src/lib/shared/actions.js`（自动生成） | 72 个已注册 action（API 62 + student-api 21 去重）的入参必填/可选/互斥必填/上限/枚举、响应信封与投影口径、错误域；前端可复用 `validateActionRequest` 做即时提示（不作为放行依据） |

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

> 说明：逐 action 契约以单文件清单 `shared/contracts/actions.json` 落盘（72 个 action 全覆盖；非每 action 拆文件，控制源码包 512 文件上限），字段级校验见 `shared/backend/contracts/actionSchema.js`。当前为**契约与轻量校验器齐备**态：入口未默认开启全量前置拦截（避免改变既有 handler 业务错误码与兼容行为），后续可在 handler 包装层按需启用。业务规则（状态迁移/四项校验/计分/角色范围）仍由领域内核唯一裁决。

---

## 八、测试

```bash
# 必须显式列出文件（Node 24 下目录 glob 会失败）
node --test scripts/rubric/__tests__/*.test.mjs
```

**当前 472 条全绿（43 个测试文件，存于 Git 完整仓库 scripts/rubric/__tests__）；重构相关共享内核/契约/分层检查集中在 `sharedKernel.test.mjs`（7 条），覆盖：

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
| `functions/api/index.js` | Event 云函数入口：路由表 + 外壳（160 行，≤300 达标；handler 与基础设施已迁出） |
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
| `functions/student-api/server.js` | HTTP 学员端入口壳层（路由表 ACTIONS + HTTP 服务，177 行） |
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
2. 跑 `node --test scripts/rubric/__tests__/*.test.mjs`，确认 472 条全绿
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
