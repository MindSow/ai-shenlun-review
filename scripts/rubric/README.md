# 采分点导入器（第 1 项交付物）

把教研给的 Excel / Markdown 清单，一路变成可入库的冻结版本 `rubric.json`，并给出四项校验报告。

## 跑法

```sh
# 单份清单
node scripts/rubric/import.mjs --in scripts/rubric/samples/healthy.md

# 指定产出目录
node scripts/rubric/import.mjs --in 教研清单.txt --out rubric-out

# 跑自测（不需要任何依赖）
node --test scripts/rubric/__tests__/
# 或
pnpm rubric:test
```

退出码：`0` 全过并产出 `rubric.json`；`1` 四项校验失败（有报告、无 rubric.json）；`2` 解析或读文件失败。

## 四项校验

| 校验码 | 拦什么 |
| --- | --- |
| `SCORE_NOT_CLOSED` | 分值不闭合：各采分点合计 ≠ 声明满分，或与 `group_scores` 分组小分不符 |
| `CODE_DUPLICATED` | 编号重复（全角/半角、大小写、空格与连字符归一后比较） |
| `CRITERION_EMPTY` | 判据为空、判据只有形容词无可检验条件、负面示例为空或被写成与判据同文 |
| `TAG_CONFLICT` | 同一采分点内同时出现互斥标签对 |

规则表在 `tag-rules.json`：形容词黑名单、可检验标记词、标签互斥对都由教研直接改，不用改代码。

## 输入格式

见 [`schema.md`](./schema.md)。支持 Markdown 表格与 Excel 复制粘贴的制表符文本（`.txt`）。
项目源码白名单不含 `.csv`，所以 Excel 请另存为「文本(制表符分隔)」。

## 样例

| 文件 | 预期 |
| --- | --- |
| `samples/healthy.md` | 四项全 PASS，产出 `rubric.json` |
| `samples/bad-score.md` | 只命中 `SCORE_NOT_CLOSED`（声明 22，实际 20） |
| `samples/bad-dup-code.md` | 只命中 `CODE_DUPLICATED`（`K1` 与全角 `Ｋ１`） |
| `samples/bad-criterion.md` | 只命中 `CRITERION_EMPTY`（`adjective_only` + `missing_negative_example`） |
| `samples/bad-tag.md` | 只命中 `TAG_CONFLICT`（必答点 / 可选加分点） |

## 产出

- `rubric-out/rubric.<id>.v<version>.json` —— 冻结版本，含 `checksum`
- `rubric-out/validation-report.<id>.v<version>.md` —— 无论成败都写

`checksum` 只覆盖影响计分的内容（分值、判据、负面示例、标签、策略、满分、版本），
同一份清单换文件名重复导入得到相同值；任何影响分数的改动都会改变它。
因此它可以作为「这份规则有没有被偷偷改过」的指纹，配合 `rubric_id + version` 做版本冻结。

## 边界（本项刻意不做）

- 不写云数据库：入库是第 2 项 `rubric.import` 云函数的事，需要先确认 `rubrics` 集合（当前 12 个集合里没有它）。
- 不做扣分制：`scoring_strategy` 只接受 `assign`，`deduct` 仅预留端口。
- 不判定采分点「对不对」：判据内容是否贴合材料，只能由教研负责人签字负责。
