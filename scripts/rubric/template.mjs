/**
 * 评分标准两层模型（Node 侧转出口）
 *
 * 纯逻辑实现在 src/lib/rubricTemplate.js（浏览器与 Node 共用，保证管理端与测试
 * 得到完全一致的实例与 checksum）。本文件只补一个便利：CLI/测试未显式传
 * tagRules 时，默认读取本目录的 tag-rules.json。
 */

import { readFileSync } from 'node:fs'
import { instantiateTemplate as instantiatePure } from '../../src/features/rubric/rubricTemplate.js'

export {
  TEMPLATE_CODES,
  TEMPLATE_LAYER,
  declaredVariableNames,
  findTemplate,
  sha256Hex,
  templateChecksum,
  validateTemplate,
  validateTemplateCatalog
} from '../../src/features/rubric/rubricTemplate.js'

let defaultTagRules = {}
try {
  defaultTagRules = JSON.parse(readFileSync(new URL('./tag-rules.json', import.meta.url), 'utf8'))
} catch (error) {
  defaultTagRules = {}
}

export function instantiateTemplate(params) {
  const input = params && typeof params === 'object' ? params : {}
  return instantiatePure(
    input.tagRules !== undefined ? input : Object.assign({}, input, { tagRules: defaultTagRules })
  )
}
