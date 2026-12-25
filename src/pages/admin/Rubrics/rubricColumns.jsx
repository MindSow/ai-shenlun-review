/**
 * 采分点库「已入库采分点」表格列定义（自 AdminRubrics.jsx 搬出，只搬不改）。
 * 唯一依赖组件内闭包的是「修改」按钮的 openRubricRevision → 以参数传入。
 */
import { Button, Tag } from 'antd'
import { readText, formatTime } from '../../../features/rubric/rubricBuilderView.js'

export function buildRubricColumns(openRubricRevision) {
  return [
      {
        title: '采分点（rubric_id）',
        key: 'rubric_id',
        render: (_, item) => (
          <>
            <div className="admin-rubrics__mono">{item.__rowKey}</div>
            <div className="muted">{readText(item, ['title', 'name']) || '—'}</div>
          </>
        )
      },
      {
        title: '版本',
        key: 'version',
        render: (_, item) => readText(item, ['version']) || '—'
      },
      {
        title: '题型',
        key: 'question_type',
        render: (_, item) => readText(item, ['question_type', 'type']) || '—'
      },
      {
        title: '规则数',
        key: 'rule_count',
        render: (_, item) => {
          const rules = item && (item.rules || item.rule_list)
          return Array.isArray(rules) ? rules.length : readText(item, ['rule_count']) || '—'
        }
      },
      {
        title: '满分',
        key: 'total_score',
        render: (_, item) => (
          <span className="admin-rubrics__mono">{readText(item, ['total_score']) || '—'}</span>
        )
      },
      {
        title: '来源',
        key: 'source',
        render: (_, item) => {
          const id = item.__rowKey
          const sourceRaw = String((item && item.source) || '').trim()
          const fromRevision = sourceRaw === 'admin-edit'
          const fromClean = sourceRaw === 'pack_clean' || id.startsWith('RQ-')
          return (
            <Tag color={fromRevision ? 'blue' : fromClean ? 'success' : undefined}>
              {fromRevision ? '修订' : fromClean ? '清洗入库' : '手工生成'}
            </Tag>
          )
        }
      },
      {
        title: '被引用',
        key: 'referenced',
        // 被引用数是「能不能改它」的判断依据：
        // 被 3 道题引用的采分点，重导或改判据会同时影响那 3 道题的评分依据。
        render: (_, item) => {
          const refCount = Number(item && item.referenced_question_count) || 0
          return refCount > 0 ? (
            <Tag color="warning">{refCount} 道题</Tag>
          ) : (
            <span className="muted">未被引用</span>
          )
        }
      },
      {
        title: '更新时间',
        key: 'updated_at',
        render: (_, item) => formatTime(item && (item.updated_at || item.imported_at || item.created_at))
      },
      {
        title: '操作',
        key: 'actions',
        render: (_, item) => (
          <Button size="small" type="link" onClick={() => openRubricRevision(item)}>
            修改
          </Button>
        )
      }
    ]
}
