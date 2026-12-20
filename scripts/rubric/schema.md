# 采分点清单输入规范（Rubric Source v1）

导入器把教研给的原始清单归一成 `rubric.json`。支持两种输入，二者共享同一套字段与校验：

1. **Markdown 表格（`.md`）** —— 推荐，可直接在 Git 里审阅差异。
2. **制表符/逗号分隔文本（`.txt`）** —— 用于从 Excel 直接复制粘贴（`Ctrl+C` 一列列粘出来即是 TSV）。

> 项目源码白名单不含 `.csv`，所以 Excel 另存时请选「文本(制表符分隔)」存成 `.txt`，或复制进 `.md` 表格。

---

## 一、文件头（front matter，可选但强烈建议）

```
---
rubric_id: RQ-SL-GL-2024-001
version: 2
title: 归纳概括·乡村振兴材料要点提炼
question_type: summary
total_score: 20
group_scores: 要点归纳=12, 结构表述=8
---
```

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `rubric_id` | 是 | 规则集业务主键，与 `version` 一起构成冻结版本 |
| `version` | 是 | 整数，只增不减；同 `rubric_id` 的历史版本永不被覆盖 |
| `title` | 建议 | 人可读标题 |
| `question_type` | 建议 | 取值 `summary` / `analysis` / `measure` / `execution` / `essay`，与 `src/lib/constants.js` 的 `QUESTION_TYPES` 一致 |
| `total_score` | 是 | 本题满分，分值闭合校验以此为基准 |
| `group_scores` | 可选 | 分组小分，形如 `组名=分值` 用逗号分隔；填了就会逐组校验 |
| `scoring_strategy` | 可选 | 仅允许 `assign`；`deduct` 为预留端口，本版会在导入时拒绝 |

不带文件头时，`rubric_id` 退化为输入文件名（去扩展名），`version` 为 `1`，`total_score` 由分值列自动求和并在校验报告里标注「已推断」。生产清单请显式写文件头。

## 二、表格列

列顺序任意、多余列（如「备注」）会被保留，按**表头名**识别，不按位置。

| 表头（任一别名均可） | 必填 | 说明 |
| --- | --- | --- |
| `编号` / `code` | 是 | 采分点编号，全局唯一（比对时忽略全角/半角、大小写、空格与连字符） |
| `分组` / `group` | 是 | 分组名，用于分组小分闭合与报告分区 |
| `序号` / `point_no` | 建议 | 组内展示序号 |
| `分值` / `max_score` | 是 | 该采分点分值，允许小数；`4分` 这类写法会被归一成 `4` |
| `判据` / `criterion` | 是 | **必须是可检验条件**，不能是「要点准确、表达清楚」这类形容词 |
| `负面示例` / `negative_example` | 是 | 明确写出「什么样不给分」，必填（铁律：负面示例必填） |
| `考点标签` / `tags` | 建议 | 多个标签用 `;`、`，`、`、` 或空格分隔 |
| `备注` / `note` | 可选 | 原样保留 |

最小示例：

```
| 编号 | 分组 | 序号 | 分值 | 判据 | 负面示例 | 考点标签 |
| --- | --- | --- | --- | --- | --- | --- |
| K1 | 要点归纳 | 1 | 4 | 必须点出「产业融合」并至少列举两类具体业态 | 只写「发展产业」而未出现任何具体业态名称 | 产业融合;必答点 |
```

## 三、四项校验

导入器只做四项硬校验，任一失败即**不产出 `rubric.json`**，并写出失败报告。

| 校验码 | 判定 | 失败后果 |
| --- | --- | --- |
| `SCORE_NOT_CLOSED` | 各规则分值之和 ≠ `total_score`（或与 `group_scores` 分组小分不符） | 阻止入库：分数不闭合就无法机械累加 |
| `CODE_DUPLICATED` | 归一化后出现重复编号 | 阻止入库：重复编号会让证据无法唯一回溯 |
| `CRITERION_EMPTY` | 判据为空、或只命中形容词黑名单且无任何可检验标记、或无数字 | 阻止入库：不可检验的判据等于让模型自由发挥 |
| `TAG_CONFLICT` | 同一采分点内同时出现互斥标签对 | 阻止入库：互斥标签会让计分路径自相矛盾 |

`CRITERION_EMPTY` 同时覆盖两条硬要求：**判据必须是可检验条件**、**负面示例必填**。具体原因写在报告 `detail.reason` 里：

- `missing_criterion` 判据为空
- `adjective_only` 判据只有形容词，没有「至少/必须/出现/不少于」等可检验标记，也没有数字
- `missing_negative_example` 负面示例为空
- `negative_equals_criterion` 负面示例与判据同文（等于没写）

## 四、退出码

| 退出码 | 含义 |
| --- | --- |
| `0` | 四项校验全过，已产出 `rubric.json` |
| `1` | 校验失败，已产出校验报告，未产出 `rubric.json` |
| `2` | 解析或读文件失败（表头缺列、行缺编号/分值、编码非 UTF-8） |

## 五、产出

`<out>/rubric.json` —— 冻结版本，含 `rubric_id` / `version` / `total_score` / `scoring_strategy: "assign"` / `rules[]` / `checksum`。
`<out>/validation-report.md` —— 无论成败都写，含四项校验的 PASS/FAIL 与逐条问题定位（回指原始行号）。

## 六、两层模型（模板实例化时）

本文件描述的是**不可复用层**（逐题冻结实例）的清单格式。可复用层见
[`layers.md`](layers.md)：题型骨架与通用维度规则在 `src/data/rubricTemplates.json`，
经 `scripts/rubric/template.mjs` 的 `instantiateTemplate` 与逐题内容要点合成后，
产出的 `rubric.json` 在原有字段上多出：

- `template_ref: { template_id, template_version, template_checksum }`（模板审计引用）
- `layer_summary: { reusable_rule_count, non_reusable_rule_count }`
- `rules[].layer: "content" | "generic"`；generic 规则另带 `template_rule_id` / `template_id` / `template_version`

`checksum` 只覆盖决定分数的内容，不包含上述层级审计字段。
