# AI 申论批改

申论智能批改工作台：AI 取证初批 + 老师逐条终审 + 能力诊断/批改分析报告 + AI 个性化报告，面向管理员、老师与学员三种角色。

## 技术栈

- 前端：Vite 5 + React 18 + Ant Design 5（`antd`、`@ant-design/icons`），单页 hash 路由
- 后端：CloudBase 云函数（Node.js 20.19，CommonJS）
  - `functions/api`（Event 函数）：业务接口、AI 调用、权限校验、审计
  - `functions/student-api`（HTTP 函数，路径 `/mcp`）：学员自建登录与学员端接口
- 数据：CloudBase PostgreSQL（`app.rdb()`），每表 `id | owner_id | data jsonb | created_at | updated_at`，强制 RLS
- 存储：`submission_images` 存储桶（学员作答图片）

## 核心口径

- AI 初批只按采分点作答取证（命中 / 部分命中 / 未命中 + 证据摘句），**不产出分数**；分数由后端按冻结的采分点版本机械累加。
- AI 初批快照只读，不可被覆盖；老师终审后以老师终审结果为最终成绩。
- 采分点版本冻结：已发布作业与已提交记录按当时快照计分。
- 学员整卷提交统一由视觉模型（`ocr_vision`）处理：图片方向判断与转正（转正后复核一次方向，明显仍偏转则追加旋转；默认不裁页面边缘，避免切掉正文与作答框边框；**不做去水印/水印擦除**，水印原样保留）、题目归属与按题裁切区域全部由模型给出并换算，**不做尺寸猜测、不做页序兜底**；上传时另存 `original_image_data`，每次重新切分/重试都从原图重新派生，不在已处理图上二次旋转/裁边；同一道题在同一页有多块作答时按 `crops` 拆成多个切片（结合跨页续写），模型 crop 必须完整包含作答框边框（右侧/底部至少留 5% 余量），落库切片统一外扩 3.5% 且右/下再额外扩 3%（合计 6.5%）防止右侧/底部显示不全或切掉笔迹，未配置视觉模型、模型失败/置信度不足或识别不出题目时明确报错并阻止提交，提示学员重试或管理员配置模型。
- 学员端只查看题目与提交记录：整卷图片在未点击「提交整卷」前仅缓存在浏览器（state + sessionStorage），不写数据库；点击「提交整卷」后**只做清晰度/曝光/分辨率/空白检查**（`paper.submission.checkImage` + 上传时二次校验，不通过返回第几页与具体原因、不写库），全部通过才保存入库并进入后台队列、立即提示提交成功；学员端不参与后台处理、不轮询/不重试。
- 后台队列与学员端解耦：`student-api` 服务端队列 worker（`runPaperQueueWorker`，整卷任务并发 2、单份图片并发 2、单次预算 25s、租约/幂等/失败重试 3 次）按 `queued_initial` 整卷列表逐页做方向判断/转正去边、题目归属与按题切分；触发来源为提交后服务端入队、服务端自续跑（队列未空时续跑）、老师/管理员查看整卷提交（`paper.processing.kick`）及列表加载（`paper.processing.queue`，HMAC 签名内部通道），切片生成后老师端自动轮询刷新。提交记录支持查看状态/报告与删除（`paper.submission.remove`，已终审/报告阶段不可删除）。
- 整卷图片方向：后台先用专用方向提示词单独判断文字朝向并转正/去边，再把正立后的最终图交给视觉模型识别题目归属与裁切区域（crop 直接以最终图为坐标），不再依赖尺寸猜测或页序兜底。
- 模型 API 由管理员在「应用设置」中录入并绑定应用（默认 DeepSeek 兼容接口）：
  - `ai_grade`：AI 初批（取证）
  - `paper_authoring`：AI 整理 / 清洗（试卷与采分点）
  - `ai_report`：AI 个性化报告（老师终审后生成文字点评）
  - `ocr_vision`：云端 OCR 方案B（视觉模型）；方案A 为云函数内置 Tesseract（无需模型）
- 旧版「AI 密钥 / OCR 设置」配置已移除，首次访问应用设置会自动清理旧数据。
- 接口密钥只保存在服务端（`app_config` 系统行或环境变量），前端只显示掩码。

## 主要页面

| 路由 | 角色 | 说明 |
| --- | --- | --- |
| `#/admin/classes` | 管理员 | 班级管理、登记学员 |
| `#/admin/assignments` | 管理员 | 试卷库、试卷详情、手动录入/AI 整理题目与赋分要点 |
| `#/admin/rubrics` | 管理员 | 采分点库（模板 + 逐题冻结采分点） |
| `#/ai-grade` | 管理员 / 老师 | AI 初批、批改结果报告、AI 个性化报告 |
| `#/teacher/queue`、`#/teacher/review/:id` | 老师 / 管理员 | 待审核队列、审核工作台（老师终审） |
| `#/report/:id` | 全部角色 | 批改报告（逐条规则、AI 初批 vs 老师终审差异） |
| `#/admin/stats` | 管理员 | 数据统计 |
| `#/admin/ops` | 管理员 | 运行状态（只读健康自检） |
| `#/admin/reports` | 管理员 | 报告管理（基于老师终审结果生成 AI 个性化报告、查看/重新生成/删除） |
| `#/admin/settings` | 管理员 | 应用设置（模型 API 管理 + 应用绑定 + OCR 模式） |

侧边导航支持拖拽排序（顺序保存在浏览器本地，可按角色重置）。

## 本地开发与校验

```bash
pnpm install --frozen-lockfile
pnpm test          # 539 条 Node 测试（scripts/rubric/__tests__，完整仓库自带）
pnpm run build     # 产物输出 dist/
pnpm run dev       # 本地 Vite（仅前端；正式预览走平台的云端开发环境）
```

### 云端源码包体积策略（测试/文档与运行时分离）

平台按「上传的工作区/解压后源码总量 ≤ 4 MiB」限制，而本仓库的测试（约 665KB）、样例、规划/设计文档（`docs/`）与 `HANDOFF.md` 不属于运行时。因此：

- **Git 完整仓库**（本仓库）：包含全部运行时代码 + `scripts/rubric/__tests__` + `scripts/rubric/samples` + `docs/` + `HANDOFF.md`；测试在这里跑。
- **云端工作区 / 源码包**：只含运行时文件。用同步脚本生成或裁剪：

```bash
node scripts/sync-git.mjs stage --src . --dest ../cloud-stage   # 生成纯运行时目录（CI/上传用）
node scripts/sync-git.mjs pull  --repo <本仓库克隆> --workspace <云端工作区>  # 把运行时同步进云端工作区并删除其中的测试/文档
node scripts/sync-git.mjs push  --workspace <云端工作区> --repo <本仓库克隆>  # 云端工作区改动回写到完整仓库（保留测试/文档）
```

GitHub Actions 的 `build-source-zip` 工作流即按此执行：先在本仓库跑 `pnpm test`（全部测试）→ 构建 → `stage` 出纯运行时目录 → 校验并打成 `ai-shenlun-review-deploy.zip`（不含测试/文档，体积远低于 4 MiB）。

> 说明：本地 `dev` 仅用于纯前端调试；接口依赖平台注入的 `sesapp.js`（员工登录）、`cloudbase-config.json`、`cloudbase-release.json`，这些文件由平台提供，**不要提交到仓库**。

## GitHub Actions：自动校验并产出可上传的干净源码包

平台目前没有「填 GitHub 链接直接构建」的能力，因此本仓库用 GitHub Actions 在云端完成测试、构建与打包，产出的 ZIP 可直接导入任意企业的云应用创作空间。

触发方式：

- 推送版本 tag（如 `git tag v0.1.127 && git push origin v0.1.127`）：自动跑 `pnpm install --frozen-lockfile --prod=false` → `pnpm test`（425 条）→ `pnpm run build` → 按平台打包规则校验文件数（≤512）、解压总量（≤4 MiB）、ZIP（≤12 MiB）、扩展名白名单、禁止隐藏路径/`node_modules`/`dist`/平台注入文件 → 用 `git archive` 产出 **`ai-shenlun-review-deploy.zip`**（根目录直接是 `package.json`，不含 `.github`、`.gitignore`、`.gitattributes`、`node_modules`、`dist`、密钥）→ 上传 artifact 并附加到同名 GitHub Release。
- 在 Actions 页面手动 `workflow_dispatch` 运行（只出 artifact，不建 Release）。

获取并导入到新企业：

1. 打开仓库 **Releases** 页面，下载对应 tag 的 `ai-shenlun-review-deploy.zip`（或在 Actions 运行详情页下载 `ai-shenlun-review-source` artifact）。
2. 在目标企业的应用创作空间新建同类型云应用，把该 ZIP 作为源码导入/上传。
3. 走平台的云端构建与开发环境部署，然后按下一节完成管理员与模型 API 初始化。

> 说明：`.github/`、`.gitignore`、`.gitattributes` 仅存在于 GitHub 仓库，通过 `.gitattributes` 的 `export-ignore` 保证不会进入源码包，也不需要放进平台工作区。

## 目录结构

```
cloudbase.app.json       集合与存储桶声明（首次部署自动建表 / 建桶）
cloudbaserc.json         云应用与云函数构建声明
functions/api/           Event 云函数：业务接口 + AI / OCR / 模型注册表
functions/student-api/   HTTP 云函数：学员登录与学员端接口（/mcp）
scripts/rubric/          采分点导入工具、模板校验、Node 测试
src/pages/               管理员 / 老师 / 学员页面
src/components/          通用组件（外壳、报告面板、批注层等）
src/lib/                 前端纯逻辑（报告、模型调用、导航顺序等）
```

数据集合（17 个）：`papers`、`questions`、`rubrics`、`assignments`、`submissions`、`submission_pages`、`submission_events`、`reviews`、`classes`、`class_members`、`teacher_scopes`、`students`、`users`、`audit_logs`、`ai_usage`、`app_config`、`ai_reports`。

## 在新企业环境部署

1. 在目标企业的应用创作平台新建同类型云应用，导入本仓库根目录源码（ZIP 根目录直接包含 `package.json`、`pnpm-lock.yaml`、`cloudbase.app.json`、`cloudbaserc.json`、`index.html`、`src/`、`functions/`；排除 `.git`、`.gitignore`、`node_modules`、`dist`）。
2. 由平台云端执行 `pnpm install --frozen-lockfile` 与 `pnpm run build` 并部署开发环境；首次部署按 `cloudbase.app.json` 自动创建 17 个集合和 `submission_images` 存储桶。
3. 部署完成后初始化：
   - 打开「身份与角色」页，将当前账号设为管理员（系统无管理员时开放初始化）；
   - 进入「应用设置」，录入模型 API（接口地址、API Key，按服务商选择并勾选要用的模型），绑定 `ai_grade`、`paper_authoring`、`ai_report`（`ai_report` 未单独绑定时自动回退到前两者），需要视觉 OCR 时再绑定 `ocr_vision`；
   - 新建班级、登记学员、创建试卷并录入题目与采分点、发布作业。
4. 数据与密钥不随源码迁移：目标企业为全新空库，需要单独初始化。

## 环境变量（可选兜底）

云函数支持通过环境变量兜底（未在模型注册表绑定时）：

| 变量 | 用途 |
| --- | --- |
| `DEEPSEEK_API_KEY` | 文本模型兜底（`ai_grade` / `paper_authoring` / `ai_report`） |
| `OCR_VISION_ENDPOINT` / `OCR_VISION_MODEL` / `OCR_VISION_API_KEY` | 视觉 OCR 兜底 |

密钥请只配置在平台环境变量或应用设置中，不要写入源码。
