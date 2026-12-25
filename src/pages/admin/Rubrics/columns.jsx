/**
 * 采分点库表格列定义（自 AdminRubrics.jsx 搬出，只搬不改）。
 * - templateColumns / templateRuleColumns：可复用层（题型模板）两张表
 * - genericRuleColumns(toggleOptional)：通用规则打勾列（toggleOptional 由组件传入）
 */
import { Button, Checkbox, Input, Select, Tag } from 'antd'

export function buildTemplateColumns() {
  return [
  {
    title: '题型',
    key: 'title',
    render: (_, template) => template.title
  },
  {
    title: '模板',
    key: 'template_id',
    render: (_, template) => (
      <span className="mono">
        {template.template_id} v{template.template_version}
      </span>
    )
  },
  {
    title: '可复用（generic 规则）',
    key: 'generic',
    render: (_, template) => {
      const genericRules = template.generic_rules || []
      if (!genericRules.length) return '—'
      return (
        <span style={{ whiteSpace: 'pre-line', lineHeight: 1.7 }}>
          {genericRules
            .map(
              (rule) =>
                `· ${rule.required ? '必选' : '可选'} ${rule.code_hint} ${rule.max_score} 分（${rule.template_rule_id}）`
            )
            .join('\n')}
        </span>
      )
    }
  },
  {
    title: '不可复用（content 分组占位）',
    key: 'content',
    render: (_, template) => {
      const contentText =
        (template.groups || [])
          .filter((group) => group.layer === 'content')
          .map((group) => `${group.name}（${group.min_rules}–${group.max_rules} 条）`)
          .join('、') || '—'
      return contentText
    }
  },
  {
    title: '策略',
    key: 'strategy',
    render: (_, template) =>
      template.supported
        ? template.scoring_strategy
        : `${template.scoring_strategy}（本版未实现，不可实例化）`
  }
]
}

export function buildTemplateRuleColumns() {
  return [
  {
    title: '模板',
    key: 'template_id',
    render: (_, rule) => <span className="mono">{rule.template_id}</span>
  },
  {
    title: '规则 id',
    key: 'template_rule_id',
    render: (_, rule) => <span className="mono">{rule.template_rule_id}</span>
  },
  {
    title: '编号',
    key: 'code_hint',
    render: (_, rule) => <span className="mono">{rule.code_hint}</span>
  },
  {
    title: '分组',
    key: 'group',
    render: (_, rule) => rule.group
  },
  {
    title: '必选',
    key: 'required',
    render: (_, rule) => (rule.required ? '必选' : '可选')
  },
  {
    title: '分值',
    key: 'max_score',
    render: (_, rule) => <span className="mono">{rule.max_score}</span>
  },
  {
    title: '判据',
    key: 'criterion',
    render: (_, rule) => (
      <>
        {rule.criterion}
        <div className="muted">不采分示例：{rule.negative_example}</div>
      </>
    )
  }
]
}

export function buildGenericRuleColumns(toggleOptional) {
  return [
  {
    title: '启用',
    key: 'enabled',
    render: (_, rule) => {
      const locked = rule.required === true
      const checked = locked || builder.includeOptional.includes(rule.template_rule_id)
      return (
        <Checkbox
          checked={checked}
          disabled={locked}
          onChange={() => toggleOptional(rule.template_rule_id)}
        >
          {locked ? ' 必选' : ' 可选'}
        </Checkbox>
      )
    }
  },
  {
    title: '编号',
    key: 'code_hint',
    render: (_, rule) => <span className="mono">{rule.code_hint}</span>
  },
  {
    title: '分组',
    key: 'group',
    render: (_, rule) => rule.group
  },
  {
    title: '分值',
    key: 'max_score',
    render: (_, rule) => <span className="mono">{rule.max_score}</span>
  },
  {
    title: '判据',
    key: 'criterion',
    render: (_, rule) => (
      <>
        {rule.criterion}
        <div className="muted">不采分示例：{rule.negative_example}</div>
      </>
    )
  }
]
}
