'use strict'

/**
 * 并发受限映射（纯工具内核，不读 DB/网络/密钥）：
 * 最多 limit 个 worker 并发，保持结果顺序与输入一致；单个 worker 失败向上抛出。
 */

async function mapWithConcurrency(items, limit, worker) {
  const list = Array.isArray(items) ? items : []
  const results = new Array(list.length)
  let cursor = 0
  const runner = async function () {
    while (cursor < list.length) {
      const index = cursor
      cursor += 1
      results[index] = await worker(list[index], index)
    }
  }
  const runners = []
  for (let i = 0; i < Math.min(limit, list.length); i += 1) runners.push(runner())
  await Promise.all(runners)
  return results
}

/* ESM-BRIDGE:START */
module.exports = { mapWithConcurrency }
/* ESM-BRIDGE:END */
