// dsh-selfmem 数据修复：status=done 但 results.tsv 无消费证据的触发条恢复 pending。
// 病灶：v0.3.6 的 consumptionEvidence 用字符串比较本地/UTC 时间且 run_id 同日撞车，
// 旧证据被误判成新证据，触发条被提前 resolve 成 done（会吞掉一次未执行的进化）。
// 用法：node scripts/repair-triggers.mjs          # 只报告
//       node scripts/repair-triggers.mjs --apply  # 执行修复（写后读回校验，幂等）
// 修复范围：只把「done 且无证据」行改回 pending 并在 note 留痕；不删行、不改有证据的行。
import { listTriggers, consumptionEvidence, repairFalseDone, TRIGGER_FILE } from '../lib/evolve-darwin.mjs'

const apply = process.argv.includes('--apply')
const rows = listTriggers(100000)
const suspects = rows.filter(r => r.status === 'done' && !consumptionEvidence(r))
console.log('触发文件:', TRIGGER_FILE)
console.log('总行数:', rows.length, '| done 但无消费证据:', suspects.map(r => `#${r.id}`).join(',') || '无')
if (!apply) {
  if (suspects.length) console.log('未加 --apply，只报告不改动。')
  process.exit(0)
}
const res = repairFalseDone()
console.log('本次恢复 pending:', res.repaired.map(id => `#${id}`).join(',') || '无（幂等）')
const after = listTriggers(100000)
const broken = after.filter(r => r.status === 'done' && !consumptionEvidence(r))
if (broken.length) {
  console.error('读回校验失败：仍有 done 无证据行', broken.map(r => `#${r.id}`))
  process.exit(1)
}
console.log('读回校验通过：done 行均有消费证据；当前 pending:', after.filter(r => r.status === 'pending').map(r => `#${r.id}`).join(',') || '无')
