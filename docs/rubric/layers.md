# 评分标准两层模型：可复用层 / 不可复用层

> 一句话：**复用只发生在「出题」这一步，冻结以后只剩实例。**
> 模板（题型骨架 + 通用维度）在实例化时展开成具体规则，和逐题内容要点一起冻结成
> `rubric_id@version`。评分只读冻结实例，不再回读模板。

---

## 一、为什么分两层

申论采分点是「从本题给定资料里提炼的要点」，脱离材料就没有意义：同一套内容要点
换到另一道题上就是错误判据。但题型维度（结构条理、文种格式、字数、语言、卷面）
与考试级校准跟具体题目无关，每题重写一遍既浪费教研时间，也容易出现同类题标准漂移。

所以把评分标准拆成两半，各自有明确的归属和冻结方式：

| 层 | 名称 | 归属 | 是否可复用 | 变更影响 |
|---|---|---|---|---|
| L1 | 可复用层（模板） | 题型级，`src/data/rubricTemplates.json` | 一模板对多题 | 只影响**之后**用新模板实例化的题；历史实例不受影响 |
| L2 | 不可复用层（内容要点） | 题目级，逐题编写 | **一题一套**，不可跨题复制 | 只影响本题的新版本 |

两层合起来产出一份**冻结的题目级 rubric**（`rubric_id@version`）。它才是
`questions.rubric_id@rubric_version` 指向的东西，也是评分引擎唯一读取的输入。

---

## 二、可复用层包含什么（L1）

数据文件：`src/data/rubricTemplates.json`（目录级，`layer: "reusable"`）。
每个模板由 `template_id` + `template_version` 唯一确定，版本只增不减。

### 2.1 题型骨架 `groups[]`

| 字段 | 说明 |
|---|---|
| `name` | 分组名，必须与实例化后的 `group` 一致（四项校验按名闭合） |
| `layer` | `content`：该组必须由教研逐题填内容要点；`generic`：该组规则全部由模板展开 |
| `required` | 题型是否必须有该组 |
| `min_rules` / `max_rules` | 骨架的条数约束，实例化时强制检查 |
| `note` | 给教研看的填写说明 |

现有模板骨架：

| 模板 | 题型 | content 分组 | generic 分组 / 通用规则 |
|---|---|---|---|
| `TPL-SUMMARY` | 归纳概括 `summary` | 内容要点（1–12 条） | 结构与条理：`SUMMARY-STRUCTURE-1`（1 分，必选） |
| `TPL-ANALYSIS` | 综合分析 `analysis` | 释义（1）/ 分析（1–6）/ 收束（0–2） | 作答条理：`ANALYSIS-LENGTH-1`（2 分，可选） |
| `TPL-MEASURE` | 提出对策 `measure` | 对策要点（1–12） | 对策要点：`MEASURE-PERTINENCE-1`（2 分，可选）；作答语言：`MEASURE-LANG-1`（2 分，可选） |
| `TPL-EXECUTION` | 贯彻执行 `execution` | 内容（1–12） | 格式：`EXECUTION-FORMAT-1/2/3`（共 6 分，必选） |
| `TPL-ESSAY` | 文章写作 `essay` | — | 档位制 `tiered`，`supported: false`，**不可实例化** |

### 2.2 通用规则 `generic_rules[]`

可复用维度规则。每条规则：

| 字段 | 说明 |
|---|---|
| `template_rule_id` | 模板内唯一 id，冻结后写入实例的 `template_rule_id` 审计 |
| `code_hint` | 实例里默认采分点编号（如 `S1`、`F1`） |
| `group` | 必须落在模板已声明的分组上 |
| `max_score` | 该通用规则固定分值 |
| `required` | `true` 必选自动展开；`false` 可选，需 `include_optional_generic` 显式启用 |
| `criterion` / `negative_example` | 判据与负面示例模板，支持 `{{变量}}` 占位 |
| `tags` | 考点标签（走同一套互斥标签校验） |
| `variables` | 判据里会用到、必须由调用方提供的占位变量名 |

**边界规则**：通用规则可以挂在 `content` 分组上（例如「针对性」与对策要点共用分组），但
必须是 `required: false`——否则它会挤占逐题内容要点的分值预算，且让 content 层不再完全
由教研逐题掌控（校验器会直接拒绝这种模板）。

### 2.3 占位变量

支持 `{{word_min}}`、`{{word_max}}`、`{{word_limit}}`、`{{doc_type}}`，来源优先级：
`question` 同名字段 → `variables` 入参覆盖。实例化时：

- 使用了未在 `variables` 声明的占位符 → 模板校验失败；
- 运行时缺值 → `TEMPLATE_VAR_MISSING`，**拒绝实例化**，不会留下 `{{word_max}}` 这种半成品；
- 展开后判据/负面示例仍走原有四项校验（形容词、必填、标签互斥）。

### 2.4 作文模板（档位制）

`TPL-ESSAY` 只登记结构：`scoring_strategy: "tiered"`、`supported: false`、四档
（一类文 33–40 / 二类文 25–32 / 三类文 17–24 / 四类文 0–16）与可复用维度
（立意、结构、论证、语言、卷面）。**不能**被 `instantiateTemplate` 展开，
调用会得到 `TEMPLATE_UNSUPPORTED`——不会用 assign 模型硬算档位制分数。

---

## 三、不可复用层包含什么（L2）

只有一样东西：**逐题编写的内容要点**（`contentRules`），以及把内容要点分值补到满分的
具体分配。它们跟随题目，必须满足：

- 分组必须落在模板声明的 `content` 分组内，不能自造分组；
- 不能声明 `layer: "generic"`（`LAYER_OVERRIDE_FORBIDDEN`）；
- 不能放进 `generic` 分组（`CONTENT_RULE_IN_GENERIC_GROUP`）；
- 每条都要有可检验判据与负面示例（原四项校验）；
- 内容要点分值合计必须等于 `total_score − 本实例展开的通用规则总分`，否则 `SCORE_NOT_CLOSED`。

参考前缀：内容要点 `K*`，结构 `S*`，格式 `F*`，针对/通用 `P*`/`T*`/`L*`。

---

## 四、实例化流程（唯一允许的复用时机）

```
模板（题型骨架 + 通用规则）
   + question（rubric_id, version, title, total_score, word_limit/doc_type…）
   + contentRules（逐题内容要点）
   + include_optional_generic（可选通用规则）
        │
        ▼
instantiateTemplate()  ← scripts/rubric/template.mjs
   1. 模板结构校验（validateTemplate / 目录校验）
   2. 未实现策略直接拒绝（essay tiered）
   3. 逐题内容要点越层/错组/未声明分组拒绝
   4. 展开必选 + 显式启用的可选通用规则，替换占位变量
   5. 分组条数约束检查（min_rules / max_rules）
   6. 原有四项校验（分值闭合、编号唯一、判据可检验、标签互斥）
   7. 按模板分组顺序排列规则 → buildRubric 计算 checksum
        │
        ▼
冻结实例 rubric：
   template_ref: { template_id, template_version, template_checksum }
   layer_summary: { reusable_rule_count, non_reusable_rule_count }
   rules[].layer: "generic" | "content"
   rules[].template_rule_id / template_id / template_version（仅 generic）
   checksum（只覆盖计分内容，不含层级审计字段）
```

`template_ref` 与 `layer_*` 是**审计信息**，不参与 checksum，评分引擎不读模板。

---

## 五、冻结规则（与原有版本策略一致）

1. `rubric_id + version` 一经入库不可覆盖；改任何内容都要升 `version`（`RUBRIC_VERSION_FROZEN`）。
2. 模板同样按 `template_id + template_version` 冻结；模板改版不改旧实例——旧实例的
   判据、分值、checksum 完全自包含。新题只能显式引用新版本模板或按新版本升版。
3. 同一输入重复实例化得到相同 `checksum`（便于审计比对）。
4. 历史提交/作业/评分依据全部指向冻结实例，**模板改版不会改写任何历史分数来源**。

### 出错时不会发生什么

- 不会「模板改了一半」就落库：所有校验失败返回 `rubric: null`。
- 不会把未声明占位变量或未实现策略的规则静默放行。
- 不会自动重试或覆盖已有版本（未知结果不重放）。

---

## 六、示例：2024 山东 A 卷 Q1（15 分）

模板：`TPL-SUMMARY@v1`

```json
// 提问参数
{ "rubric_id": "SD-2024-A-Q1-GK", "version": 1, "question_type": "summary", "total_score": 15 }
// variables
{ "word_min": 220, "word_max": 245 }
// contentRules（逐题，合计 14 分）
K1 内容要点 3 分 · 打包办/一件事 + 23 项/流程全覆盖
K2 内容要点 3 分 · 数据共享/数据比对 + 主动提醒/主动办理
K3 内容要点 3 分 · 流程压缩数字 + 一窗办理
K4 内容要点 3 分 · 平台/制度支撑
K5 内容要点 2 分 · 满意度/反馈 + 现场征询/电话回访/实地走访
```

实例化后自动得到：

- `S1 结构与条理 1 分`（`layer: "generic"`，`template_rule_id: "SUMMARY-STRUCTURE-1"`），
  判据里字数已替换为 `220—245`，负面示例同步替换；
- `K1–K5`（`layer: "content"`），完全来自本题给定资料；
- `layer_summary = { reusable_rule_count: 1, non_reusable_rule_count: 5 }`；
- 合计 15 分，四项校验通过，checksum 稳定。

Q2（TPL-ANALYSIS，20 分）：4 条内容要点填进 释义/分析/收束，不启用可选条理规则。
Q3（TPL-EXECUTION，25 分）：通用 `F1 标题观点 2 + F2 文种体例 2 + F3 语言字数 2 = 6`，
+ 内容 `K1–K5 = 19`，合计 25。

---

## 六点五、管理端两块采分点（页面入口）

「采分点库」管理员页按两层拆成两个 tab：

1. **可复用采分点（题型模板）**：展示 `rubricTemplates.json` 的模板骨架与通用维度规则明细（只读）；
   模板改版即升 `template_version`，不影响任何已冻结实例。
2. **不可复用采分点（逐题绑定题目）**：
   - 先选题目（或从试卷详情某道题点「导入采分点」自动带入 `#/admin/rubrics/:questionId`）；
   - 表单按题目题型自动选模板，预填 `total_score` / `title`，`version` = 该题已绑版本 + 1；
   - 填逐题内容要点（`content` 层），勾选可选通用规则 → 浏览器内 `instantiateTemplate` 四项校验 →
     `rubric.import` 入库 → `question.update` 把 `rubric_id/rubric_version` 绑定到该题；
   - 同一版本同 checksum 已存在视为复用（不覆盖）；不同内容必须升版本。
   - 绑定后题目详情/试卷详情显示该题采分点版本；未绑定采分点的题**不能发布**（`RUBRIC_NOT_BOUND`）。

题库按「一套试卷」管理：`papers` 存试卷与共享给定资料，`questions.paper_id` 归属试卷；
详见 `HANDOFF.md §3.1.1`。

「题库」页默认展开「**直接输入题目与赋分要点**」：粘贴题目+赋分要点 → 后端 `paper.compose`
（DeepSeek，只抄录/不猜分值）→ 前端可编辑表单（`src/lib/paperCompose.js` 校验、`buildAssignedRubric`
生成逐题 content 规则的 rubric）→ 管理员核对修改后一次保存（建试卷→建题→导入采分点→绑定）。
同页另有**文档清洗 → 标准试卷包**（`AdminCleanPanel.jsx` + `paperPack.js` + `paperPackClean.js`），
支持一次提交多份相关文档（题本 / 评分标准 / 答案 / 解析）并点「综合清洗并归类」：
`paper.standardize` 分多步小输出——先 `mode:'plan'`（`buildStandardizePlanPrompt`）归类文档用途并拆出 sets，
再对每套 `mode:'outline'`（题目骨架）与 `mode:'material'`（给定资料，上限 2000 字）并行，随后逐题
`mode:'question'`（参考答案/解析/命题意图/采分点，长度有上限）——避免单次输出过大被截断；
所有采分点强制 pending、待人工确认，与单文件规则清洗共用校对/导出/入库流程：
把非标准原件（解析册 PDF / Word / 扫描件）清洗成 `shenlun.paper/1` 标准包（一题一题块，含采分点与来源），
可人工校对 / AI 归纳采分点（标待确认）/ 导出 JSON 与 Markdown / 按题入库；采分点规则经确认且分值闭合后才允许入库。
同页仍保留**上传文档导入试卷**（`AdminDocImportPanel.jsx`，支持一次多选文件、每个文件独立预览与确认；
部署更新后旧标签页的懒加载分包 404 会由 `src/lib/staleChunk.js` + `main.jsx` 的 `vite:preloadError`
自动刷新一次并提示重新选择文件；
解析阶段暂不设页数/长度/题量上限，缺标题/缺题干/缺分值/没有题目都仅提醒不拦截（预览里标题、题干、满分列直接补填，没有题目可编辑解析结果添加；`validateForImport` 只在确认导入前校验齐全）；
`.doc` 二进制用内置 OLE+分片表抽取；解析未通过时可在预览里「编辑解析结果」
补填分值/改题干，经 `paperDocEdit.js` 走同一套校验后才可确认导入）：`.md/.txt/.docx/.pdf（文字层）`
解析为试卷 + 题目，预览确认后写入（不自动绑定采分点）——导入完成后再按题导入采分点。
PDF 由 `pdfjs-dist` 抽文本（浏览器端同源 worker，`src/lib/pdfBrowser.js`）；扫描版/图片版 PDF（无文字层）
自动转 `src/lib/pdfOcr.js` 浏览器本机 OCR（tesseract.js chi_sim，最多 30 页），识别文本经 `normalizeOcrText`
归一后进入同一预览确认流程；运行文件由 `vite.config.js` 构建时输出到 `dist/tessdata/`，不走 CDN、无密钥。
规则解析兼容 `【题目一】/材料一/字号题`、解析册常见版式（题号与分值分行、`题 目` 独立标签、
分值粘连题干行尾、全角数字、`字数 1000—1200 字` 跨行、忽略章节号/时间表/自评表行）；
仍失败时管理员可手动点「用 AI 按版式整理」：
后端 `paper.structure` 用已配置模型把 OCR 文字抄录为结构（不猜分值、不写库），结果再经
`validateStructuredPaper` 校验后进入同一预览确认流程（`functions/api/lib/paperLayout.js`）。
文档格式约定与示例见该模块的 `PAPER_DOC_SAMPLE` 与页面「查看文档格式约定与示例」。

## 七、代码与测试入口

| 文件 | 作用 |
|---|---|
| `src/data/rubricTemplates.json` | 可复用层数据（题型模板目录） |
| `scripts/rubric/template.mjs` | 模板校验、实例化、模板 checksum |
| `scripts/rubric/validate.mjs` | 原有四项校验（实例化后必跑） |
| `scripts/rubric/import.mjs` | 原有清单导入器；`buildRubric` 被实例化复用 |
| `scripts/rubric/__tests__/template.test.mjs` | 两层边界、展开、冻结、错误码测试 |
| `src/pages/admin/AdminRubrics.jsx` | 管理员页展示两层模板与题型对应关系 |
| `src/data/shenlunTaxonomy.json` · `src/lib/taxonomy.js` · `scripts/rubric/taxonomy.md` | 题目类目（5 大类 32 子类）与评分标准类目（10 维度/5 规则类型/3 给分方式/12 证据类型/11 分组映射/作文 4 档），采分点管理「三、标准类目」tab 只读展示 |
| `functions/api/lib/shenlunTaxonomy.json` | 云函数目录附带的同一份类目表（测试要求与 src 完全一致）；AI 整理/清洗 prompt 与 sanitize 全部按它收敛题型/子类/要素/材料范围/应用文四要素/采分点分组 |

实例化产物（含 `template_ref` / `layer_summary` / `rules[].layer`）可直接走现有
`rubric.import` 入库；后端会保存 `template_ref`、`layer_summary` 审计字段。
