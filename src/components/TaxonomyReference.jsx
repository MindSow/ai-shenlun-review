/**
 * 标准类目参考页（只读，Ant Design 组件）：展示「题目类目」与「评分标准类目」。
 * 数据全部来自 shared/backend/paper/shenlunTaxonomy.json；这里只负责呈现，不写库、不改任何规则。
 */
import { Card, Collapse, Space, Table, Tag, Typography } from 'antd'
import InfoTip from './InfoTip.jsx'
import {
  TAXONOMY,
  QUESTION_TYPES,
  RUBRIC_DIMENSIONS,
  GROUP_MAPPING,
  RULE_KINDS,
  SCORING_MODELS,
  EVIDENCE_TYPES,
  ESSAY_TIERS,
  ANSWER_ELEMENTS,
  MATERIAL_SCOPES,
  CONTROLLED_TAGS
} from '../features/rubric/taxonomy.js'

const LAYER_LABEL = {
  content: '内容层（逐题）',
  generic: '通用层（模板展开）',
  tiered: '作文档位层',
  penalty: '扣分/降档层'
}

const TYPE_STRATEGY_LABEL = {
  assign: '按点给分',
  tiered: '按档给分'
}

const tableProps = {
  size: 'small',
  pagination: false,
  rowKey: 'code',
  scroll: { x: 'max-content' }
}

function SectionTitle({ children }) {
  return (
    <Typography.Title level={4} className="admin-rubrics__heading" style={{ marginTop: 0 }}>
      {children}
    </Typography.Title>
  )
}

function Code({ children }) {
  return <Typography.Text code>{children}</Typography.Text>
}

export default function TaxonomyReference() {
  const typeColumns = [
    {
      title: '一级题型',
      dataIndex: 'label',
      key: 'label',
      render: (label, type) => (
        <Space direction="vertical" size={0}>
          <Typography.Text strong>{label}</Typography.Text>
          <Typography.Text type="secondary" className="mono">
            {type.code}
          </Typography.Text>
        </Space>
      )
    },
    { title: '考查能力', dataIndex: 'ability', key: 'ability', width: 240 },
    {
      title: '模板',
      dataIndex: 'template_id',
      key: 'template_id',
      render: (v) => <span className="mono">{v}</span>
    },
    {
      title: '给分方式',
      key: 'scoring_strategy',
      render: (_, type) => (
        <Tag color={type.scoring_strategy === 'tiered' ? 'purple' : 'blue'}>
          {TYPE_STRATEGY_LABEL[type.scoring_strategy] || type.scoring_strategy}
        </Tag>
      )
    },
    {
      title: '典型分值 / 字数',
      key: 'defaults',
      render: (_, type) => (
        <span>
          {(type.default_total_score || []).join('–')} 分
          <Typography.Text type="secondary" style={{ display: 'block', fontSize: 12 }}>
            {(type.default_word_limit || []).join('–')} 字
          </Typography.Text>
        </span>
      )
    },
    { title: '得分焦点', dataIndex: 'score_focus', key: 'score_focus', width: 260 }
  ]

  const subtypeColumns = [
    {
      title: '子类',
      dataIndex: 'label',
      key: 'label',
      render: (label, sub) => (
        <Space direction="vertical" size={0}>
          <Typography.Text>{label}</Typography.Text>
          <Typography.Text type="secondary" className="mono">
            {sub.code}
          </Typography.Text>
        </Space>
      )
    },
    {
      title: '判定特征（题干设问）',
      key: 'prompt_markers',
      render: (_, sub) => (
        <span style={{ whiteSpace: 'pre-line', lineHeight: 1.7 }}>
          {(sub.prompt_markers || []).length ? sub.prompt_markers.map((item) => '· ' + item).join('\n') : '—'}
        </span>
      )
    },
    { title: '评分焦点', dataIndex: 'score_focus', key: 'score_focus', width: 200 },
    {
      title: '常见失误',
      key: 'common_mistakes',
      width: 240,
      render: (_, sub) => (
        <span style={{ whiteSpace: 'pre-line', lineHeight: 1.7 }}>
          {(sub.common_mistakes || []).length ? sub.common_mistakes.map((item) => '· ' + item).join('\n') : '—'}
        </span>
      )
    }
  ]

  const dimensionColumns = [
    {
      title: '维度',
      dataIndex: 'label',
      key: 'label',
      render: (label, dim) => (
        <Space direction="vertical" size={0}>
          <Typography.Text strong>{label}</Typography.Text>
          <Typography.Text type="secondary" className="mono">
            {dim.code}
          </Typography.Text>
        </Space>
      )
    },
    { title: '适用题型', key: 'applies_to', render: (_, dim) => (dim.applies_to || []).join('、') },
    { title: '层级', dataIndex: 'layer', key: 'layer', render: (l) => <Tag>{LAYER_LABEL[l] || l}</Tag> },
    { title: '对应分组', key: 'groups', render: (_, dim) => (dim.groups || []).join('、') || '—' },
    {
      title: '判据 / 负面示例口径',
      key: 'patterns',
      width: 320,
      render: (_, dim) => (
        <Space direction="vertical" size={0}>
          <span>{dim.definition}</span>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            判据：{dim.criterion_pattern}
          </Typography.Text>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            负面：{dim.negative_pattern}
          </Typography.Text>
        </Space>
      )
    }
  ]

  const groupRows = Object.entries(GROUP_MAPPING).map(([groupName, entry]) => ({
    code: groupName,
    groupName,
    dimension: entry.dimension,
    layer: entry.layer,
    owner: entry.owner
  }))

  const groupColumns = [
    {
      title: '分组名',
      dataIndex: 'groupName',
      key: 'groupName',
      render: (v) => <Typography.Text strong>{v}</Typography.Text>
    },
    {
      title: '归属维度',
      key: 'dimension',
      render: (_, row) => {
        const dim = RUBRIC_DIMENSIONS.find((d) => d.code === row.dimension) || {}
        return (
          <span>
            <span className="mono">{row.dimension}</span>
            <Typography.Text type="secondary">（{dim.label || '—'}）</Typography.Text>
          </span>
        )
      }
    },
    { title: '层级', dataIndex: 'layer', key: 'layer', render: (l) => <Tag>{LAYER_LABEL[l] || l}</Tag> },
    { title: '归属题型', dataIndex: 'owner', key: 'owner' }
  ]

  const ruleKindColumns = [
    {
      title: '规则类型',
      dataIndex: 'label',
      key: 'label',
      render: (label, kind) => (
        <span>
          {label} <Typography.Text type="secondary" className="mono">{kind.code}</Typography.Text>
        </span>
      )
    },
    { title: '层级', dataIndex: 'layer', key: 'layer', render: (l) => <Tag>{LAYER_LABEL[l] || l}</Tag> },
    { title: '说明', dataIndex: 'description', key: 'description' }
  ]

  const scoringColumns = [
    {
      title: '给分方式',
      dataIndex: 'label',
      key: 'label',
      render: (label, model) => (
        <span>
          {label} <Typography.Text type="secondary" className="mono">{model.code}</Typography.Text>
        </span>
      )
    },
    {
      title: '实现状态',
      key: 'implemented',
      render: (_, model) =>
        model.implemented ? <Tag color="green">已实现（按点累加）</Tag> : <Tag>预留/未实现自动评分</Tag>
    },
    { title: '取值/档位', key: 'status_values', render: (_, model) => (model.status_values || []).join(' / ') || '—' },
    { title: '说明', dataIndex: 'note', key: 'note' }
  ]

  const evidenceColumns = [
    {
      title: '证据类型',
      dataIndex: 'label',
      key: 'label',
      render: (label, ev) => (
        <span>
          {label} <Typography.Text type="secondary" className="mono">{ev.code}</Typography.Text>
        </span>
      )
    },
    { title: '说明', dataIndex: 'label', key: 'label2' },
    { title: '示例', dataIndex: 'example', key: 'example' }
  ]

  const tierColumns = [
    {
      title: '档位',
      dataIndex: 'name',
      key: 'name',
      render: (v) => <Typography.Text strong>{v}</Typography.Text>
    },
    {
      title: '分数区间',
      key: 'range',
      render: (_, tier) => (
        <span className="mono">
          {tier.min_score}–{tier.max_score}
        </span>
      )
    },
    { title: '评档描述', dataIndex: 'description', key: 'description' }
  ]

  const elementColumns = [
    {
      title: '作答要素标签',
      dataIndex: 'label',
      key: 'label',
      render: (label, el) => (
        <span>
          {label} <Typography.Text type="secondary" className="mono">{el.code}</Typography.Text>
        </span>
      )
    },
    { title: '题干识别词', key: 'markers', render: (_, el) => (el.markers || []).join('、') }
  ]

  const tagColumns = [
    {
      title: '标签组',
      dataIndex: 'key',
      key: 'key',
      render: (v) => <span className="mono">{v}</span>
    },
    {
      title: '允许取值',
      key: 'values',
      render: (_, row) => (
        <Space wrap size={[6, 6]}>
          {(row.values || []).map((v) => (
            <Tag key={v}>{v}</Tag>
          ))}
        </Space>
      )
    }
  ]

  const tagRows = Object.entries(CONTROLLED_TAGS || {})
    .filter(([key]) => key !== 'exclusive_pairs')
    .map(([key, values]) => ({ key, values: Array.isArray(values) ? values : [] }))

  const exampleRows = (((TAXONOMY && TAXONOMY.crosswalk) || {}).example_question_profiles || []).map(
    (item, index) => Object.assign({ key: 'example-' + index }, item)
  )

  const exampleColumns = [
    { title: '示例题干', dataIndex: 'example', key: 'example', width: 360 },
    { title: '题型', dataIndex: 'question_type', key: 'question_type', render: (v) => <Tag color="blue">{v}</Tag> },
    { title: '子类', dataIndex: 'subtype', key: 'subtype', render: (v) => <span className="mono">{v}</span> },
    { title: '模板', dataIndex: 'template_id', key: 'template_id', render: (v) => <span className="mono">{v}</span> },
    { title: '得分焦点', dataIndex: 'score_focus', key: 'score_focus' }
  ]

  const collapseItems = QUESTION_TYPES.map((type) => ({
    key: type.code,
    label: (
      <span>
        <strong>{type.label}</strong>（{type.code}）· {type.subtypes.length} 个子类
      </span>
    ),
    children: (
      <Space direction="vertical" size={10} style={{ width: '100%' }}>
        <Typography.Paragraph type="secondary" style={{ marginBottom: 0 }}>
          {type.definition}
          {type.required_context ? (
            <>
              <br />
              必备上下文：{type.required_context.map((x) => `${x.label}（${x.code}）`).join('、')}
            </>
          ) : null}
        </Typography.Paragraph>
        <Table
          size="small"
          pagination={false}
          rowKey="code"
          columns={subtypeColumns}
          dataSource={type.subtypes || []}
          scroll={{ x: 'max-content' }}
        />
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          维度权重：
          {(type.dimensions || []).map((d) => `${d.group}（${d.weight_percent}%）`).join('、')}
        </Typography.Text>
        <Table
          size="small"
          pagination={false}
          rowKey={(record, index) => `${type.code}-dim-${index}`}
          columns={[
            { title: '评分维度', dataIndex: 'dimension', key: 'dimension', render: (v) => <Code>{v}</Code> },
            { title: '建议分组', dataIndex: 'group', key: 'group' },
            { title: '权重', key: 'weight', render: (_, d) => `${d.weight_percent}%` },
            { title: '必选', key: 'required', render: (_, d) => (d.required ? '是' : '否') },
            { title: '说明', dataIndex: 'note', key: 'note' }
          ]}
          dataSource={type.dimensions || []}
          scroll={{ x: 'max-content' }}
        />
      </Space>
    )
  }))

  return (
    <>
      <Card>
        <SectionTitle>
          标准类目：题目 × 评分标准
          <InfoTip title="三条硬规则">
            <p style={{ marginBottom: 6 }}>
              <strong>三条硬规则：</strong>
              ① 一级题型固定 5 类，与 <Code>QUESTION_TYPES</Code> / 模板目录一一对应；
              ② 作文按档给分（先定档再档内浮动），其余四类按点给分（可机械累加）；
              ③ 采分点分组名必须落在下方「分组映射表」内，判据必须是可检验条件且负面示例必填。
            </p>
            <p style={{ marginBottom: 0 }}>
              题目与评分标准拆成两张正交的有限枚举表：题目类目规定「这道题考什么、按什么维度给分」，
              评分标准类目规定「每个采分点属于哪个维度、怎么判定、怎么给分」。
              类目表是唯一枚举来源（<Code>shared/backend/paper/shenlunTaxonomy.json</Code>），机器可校验；
              模板与实例化规则不变（仍见 <Code>scripts/rubric/layers.md</Code>），本页只读展示。
            </p>
          </InfoTip>
        </SectionTitle>
      </Card>

      <Card>
        <SectionTitle>一、题目类目（5 大类 · 32 子类）</SectionTitle>
        <Table {...tableProps} columns={typeColumns} dataSource={QUESTION_TYPES} />
        <Collapse
          style={{ marginTop: 16 }}
          defaultActiveKey={['summary']}
          items={collapseItems}
        />
      </Card>

      <Card>
        <SectionTitle>二、评分标准类目：评分维度</SectionTitle>
        <Table {...tableProps} columns={dimensionColumns} dataSource={RUBRIC_DIMENSIONS} rowKey="code" />
      </Card>

      <Card>
        <SectionTitle>
          三、采分点分组映射（rubric.rules[].group → 维度）
          <InfoTip title="分组映射">规则的分组必须使用上表名称，否则无法归入评分维度；题型模板里的分组已全部覆盖。</InfoTip>
        </SectionTitle>
        <Table {...tableProps} columns={groupColumns} dataSource={groupRows} rowKey="code" />
      </Card>

      <Card>
        <SectionTitle>四、规则类型、给分方式与证据类型</SectionTitle>
        <Table {...tableProps} columns={ruleKindColumns} dataSource={RULE_KINDS} rowKey="code" />
        <Table
          {...tableProps}
          style={{ marginTop: 12 }}
          columns={scoringColumns}
          dataSource={SCORING_MODELS}
          rowKey="code"
        />
        <Table
          {...tableProps}
          style={{ marginTop: 12 }}
          columns={evidenceColumns}
          dataSource={EVIDENCE_TYPES}
          rowKey="code"
        />
      </Card>

      <Card>
        <SectionTitle>
          五、文章写作档位（tiered）与要素/范围标签
          <InfoTip title="文章写作档位">
            当前 <Code>paper.rubric</Code> 归纳与综合清洗只产出按点给分的规则；文章写作模板
            <Code>TPL-ESSAY</Code> 仅登记档位结构，未实现自动评分与实例化，不会用按点模型硬算档位分。
          </InfoTip>
        </SectionTitle>
        <Table {...tableProps} columns={tierColumns} dataSource={ESSAY_TIERS} rowKey="name" />
        <Table
          {...tableProps}
          style={{ marginTop: 8 }}
          columns={elementColumns}
          dataSource={ANSWER_ELEMENTS}
          rowKey="code"
        />
        <Typography.Paragraph type="secondary" style={{ marginTop: 10, marginBottom: 0, fontSize: 12.5 }}>
          材料范围：
          {(MATERIAL_SCOPES || []).map((s) => `${s.label}（${s.code}）`).join('；')}。
        </Typography.Paragraph>
      </Card>

      <Card>
        <SectionTitle>六、受控标签（采分点 tags 只允许这些值）</SectionTitle>
        <Table {...tableProps} columns={tagColumns} dataSource={tagRows} rowKey="key" />
        <Typography.Paragraph type="secondary" style={{ marginTop: 10, marginBottom: 0, fontSize: 12.5 }}>
          互斥标签对（同一采分点不得同时打两个）：
          {((CONTROLLED_TAGS && CONTROLLED_TAGS.exclusive_pairs) || [])
            .map((pair) => (Array.isArray(pair) ? pair.join(' ／ ') : String(pair)))
            .join('；') || '—'}
          。
        </Typography.Paragraph>
      </Card>

      <Card>
        <SectionTitle>七、示例：题目画像与模板对照</SectionTitle>
        <Table {...tableProps} columns={exampleColumns} dataSource={exampleRows} rowKey="key" />
        <Typography.Paragraph type="secondary" style={{ marginTop: 10, marginBottom: 0, fontSize: 12.5 }}>
          模板与题型映射：
          {Object.entries(((TAXONOMY && TAXONOMY.crosswalk) || {}).template_to_question_type || {})
            .map(([tpl, type]) => `${tpl} → ${type}`)
            .join('；')}
        </Typography.Paragraph>
      </Card>
    </>
  )
}
