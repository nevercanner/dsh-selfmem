// 修复 dsh-selfmem 旧版写入的坏账：text/claim/of 为 "[object Object]" 或非字符串的行。
// 病灶：writeNote/writeHandoff/judge.record 旧版用 String(text) 强转，对象进去就写坏；
// 坏行内容不可恢复（原对象内容从未落盘），只能整行清掉。
// 用法：node scripts/repair-selfmem.mjs [--dry]   （DSH_HOME 可覆盖数据目录，默认 ~/.dsh）
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { HOME } from '../lib/store.mjs'

const BOOKS = ['self-note', 'self-note-crease', 'handoff', 'judgments']
const dry = process.argv.includes('--dry')
const corruptSig = (v) => typeof v !== 'string' || v.includes('[object Object]')
let removed = 0
for (const name of BOOKS) {
  const p = join(HOME, name + '.jsonl')
  if (!existsSync(p)) { console.log(name + ': 无文件，跳过'); continue }
  const lines = readFileSync(p, 'utf8').split('\n').filter(Boolean)
  const bad = []
  const rows = lines.map((line, i) => {
    let row = null
    try { row = JSON.parse(line) } catch { return null }
    if (!row || typeof row !== 'object') { bad.push(i); return null } // 解析不出的行也算坏行
    const hit = ['text', 'claim', 'of'].some((k) => k in row && corruptSig(row[k]))
    if (hit) { bad.push(i); return null }
    return row
  }).filter(Boolean)
  removed += bad.length
  console.log(name + ': ' + lines.length + ' 行，坏行 ' + bad.length + ' 条' + (dry ? '（dry-run 未写回）' : ''))
  if (!dry && bad.length) writeFileSync(p, rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''), 'utf8')
}
console.log('共清掉坏行 ' + removed + ' 条' + (dry ? '（dry-run）' : '，数据已写回'))
