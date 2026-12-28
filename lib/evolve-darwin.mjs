// dsh-selfmem · 自进化信号 → 达尔文技能（宿主进程触发，不靠模型自觉）
//
// 字段对齐 darwin-skill/results.tsv：
//   timestamp / skill / status / dimension / note / eval_mode
// 额外带 agentId / turns / interval / command / skillDir / source / run_id 供触发回填与复现。
// source 区分来源：turn-（回合触发，默认） / weekly-（周日兜底任务），碰撞时按来源前缀可辨。
// 触发在 agent/turn-stopping 内由宿主直接写盘，写后读回校验；模型只消费 reminder 与命令。

import { readFileSync, writeFileSync, existsSync, appendFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { HOME, LEGACY_HOME, PKG_ROOT, nextId } from './store.mjs'

export const TRIGGER_FILE = join(HOME, 'evolve-triggers.jsonl')
const DEFAULT_SKILL_NAME = 'darwin-skill'

// 触发状态值域（严格枚举）：pending → done，单向，不可回退或删行。
// 注意：这里的 status 是「触发条处理状态」，与 darwin-skill/results.tsv 的裁决状态
// （keep / revert / hardfix / baseline）不是同一语义，不要互相覆盖或混用。
export const TRIGGER_STATUS = Object.freeze({ PENDING: 'pending', DONE: 'done' })
const DARWIN_VERDICT_STATUS = Object.freeze(['keep', 'revert', 'hardfix', 'baseline'])
void DARWIN_VERDICT_STATUS

function assertTriggerStatus(status) {
  if (status !== TRIGGER_STATUS.PENDING && status !== TRIGGER_STATUS.DONE) {
    throw new Error(`触发状态非法：${String(status)}（只允许 pending / done；达尔文裁决状态请写 results.tsv）`)
  }
}

function resolveSkillDir() {
  if (process.env.DSH_EVOLVE_DARWIN_SKILL) return process.env.DSH_EVOLVE_DARWIN_SKILL
  const legacy = join(LEGACY_HOME, 'skills', 'darwin-skill')
  if (existsSync(join(legacy, 'SKILL.md'))) return legacy
  return join(PKG_ROOT, '..', 'darwin-skill')
}

export const DARWIN_SKILL_DIR = resolveSkillDir()
export const DARWIN_SKILL_MD = join(DARWIN_SKILL_DIR, 'SKILL.md')
export const RESULTS_TSV = join(DARWIN_SKILL_DIR, 'results.tsv')

/** note 中是否含 token 且其后不紧跟数字/字母（避免 #2 命中 #20、run_id-#2 命中 run_id-#20）。 */
function noteHasToken(note, token) {
  if (!token) return false
  let from = 0
  for (;;) {
    const i = note.indexOf(token, from)
    if (i < 0) return false
    const next = note.charAt(i + token.length)
    if (!/[0-9A-Za-z]/.test(next)) return true
    from = i + 1
  }
}

/** 消费判据：results.tsv 中存在 timestamp 不早于触发条、且 note 含 run_id 或 #id 的行。
 *  未消费的 pending 绝不能被 resolve 成 done，否则会吞掉一次尚未执行的进化触发。 */
export function consumptionEvidence(row) {
  if (!row || !existsSync(RESULTS_TSV)) return null
  const lines = readFileSync(RESULTS_TSV, 'utf8').split('\n').filter(Boolean)
  // results.tsv 的 timestamp 是本地时钟（YYYY-MM-DDTHH:MM，分钟精度），触发条 timestamp 是 UTC ISO（含 Z、含秒）；
  // 都按 Date.parse 解析到同一 epoch 并向下取整到分钟再比较，避免 UTC/本地 8 小时错位、以及同分钟秒数截断把新证据误判成旧行。
  const MIN = 60000
  const sinceRaw = Date.parse(String(row.timestamp || ''))
  const sinceMs = Number.isFinite(sinceRaw) ? Math.floor(sinceRaw / MIN) * MIN : NaN
  // run_id 子串为主、#id 为辅；匹配前 trim，兼容 results.tsv note 手工填写时的首尾空格。
  const runId = String(row.run_id || '').trim()
  const idToken = `#${row.id}`
  for (const line of lines.slice(1)) {
    const cols = line.split('\t')
    const ts = String(cols[0] || '').trim()
    const note = String(cols[7] || '').trim()
    const tsRaw = Date.parse(ts)
    const tsMs = Number.isFinite(tsRaw) ? Math.floor(tsRaw / MIN) * MIN : NaN
    if (Number.isFinite(sinceMs) && Number.isFinite(tsMs) && tsMs < sinceMs) continue
    if (noteHasToken(note, runId) || noteHasToken(note, idToken)) {
      return { timestamp: ts, status: String(cols[5] || '').trim(), dimension: String(cols[6] || '').trim(), note, eval_mode: String(cols[8] || '').trim() }
    }
  }
  return null
}

export function darwinCheckCommand(skillDir = DARWIN_SKILL_DIR) {
  const py = process.platform === 'win32' ? 'python' : 'python3'
  return `PYTHONIOENCODING=utf-8 ${py} "${join(skillDir, 'scripts', 'darwin.py').replace(/\\/g, '/')}" check "${skillDir.replace(/\\/g, '/')}"`
}

export function listTriggers(n = 20) {
  if (!existsSync(TRIGGER_FILE)) return []
  return readFileSync(TRIGGER_FILE, 'utf8')
    .split('\n').filter(Boolean)
    .map((line) => { try { return JSON.parse(line) } catch { return null } })
    .filter(Boolean)
    .slice(-Math.max(1, Number(n) || 20))
}

export function latestPending(agentId) {
  return listTriggers(200).reverse().find((r) => r.status === 'pending' && (!agentId || r.agentId === agentId)) || null
}

/** 宿主进程写触发条：严格 JSONL 一行 + 写后读回校验，失败抛错由调用方隔离。 */
export function recordTrigger({ agentId, turns, interval, skill = DEFAULT_SKILL_NAME, note, source = 'turn', runId }) {
  mkdirSync(HOME, { recursive: true })
  const rows = listTriggers(100000)
  assertTriggerStatus(TRIGGER_STATUS.PENDING)
  const ts = new Date().toISOString()
  const id = nextId(rows)
  const row = {
    id,
    timestamp: ts,
    skill,
    status: TRIGGER_STATUS.PENDING,
    dimension: '-',
    note: note || `evolve due: ${turns}/${interval} human turns on ${agentId}`,
    eval_mode: 'e0',
    agentId,
    turns,
    interval,
    command: darwinCheckCommand(),
    skillDir: DARWIN_SKILL_DIR.replace(/\\/g, '/'),
    source,
    // run_id 带 #id 后缀保证同日同 agent 的多次触发互不撞车（#1 与 #2 曾共用同一 run_id 导致误判）
    run_id: runId || `turn-${ts.slice(0, 10)}-${agentId}-#${id}`,
  }
  const line = JSON.stringify(row)
  appendFileSync(TRIGGER_FILE, line + '\n')
  const actual = readFileSync(TRIGGER_FILE, 'utf8').split('\n').filter(Boolean).at(-1)
  if (actual !== line) throw new Error(`触发写入校验失败：${TRIGGER_FILE} 读回与写入不一致`)
  return row
}

/** 单向回填 pending → done；要求 results.tsv 有对应消费证据，拒绝回退/非法值域/删行；写后读回校验。
 *  注：「拒删行」是防御性校验——正常入口（evolve_darwin schema 仅收
 *  action=list|command|resolve、status=['done']，无 delete action）不可达，
 *  仅防直接调用 resolveTrigger 或工具配置被篡改后的改写/删行路径。 */
export function resolveTrigger(id, status, note) {
  assertTriggerStatus(status)
  if (status !== TRIGGER_STATUS.DONE) return { ok: false, error: '触发条只允许单向回填 done，拒绝回退为 pending' }
  const rows = listTriggers(100000)
  const target = id ? rows.find((r) => Number(r.id) === Number(id)) : [...rows].reverse().find((r) => r.status === TRIGGER_STATUS.PENDING)
  if (!target || target.status !== TRIGGER_STATUS.PENDING) {
    return { ok: false, error: id ? `触发条 #${id} 不存在或已回填（禁止改写/删行）` : '没有 pending 触发条' }
  }
  const evidence = consumptionEvidence(target)
  if (!evidence) {
    return { ok: false, error: `触发条 #${target.id} 尚未被达尔文流程消费（${RESULTS_TSV.replace(/\\/g, '/')} 无 run_id=${target.run_id} 或 #${target.id} 的新行），拒绝回填 done`, consumed: false }
  }
  target.status = TRIGGER_STATUS.DONE
  if (note) target.note = `${target.note} | ${note}`
  else target.note = `${target.note} | consumed:${evidence.timestamp}`
  const payload = rows.map((r) => JSON.stringify(r)).join('\n') + '\n'
  writeFileSync(TRIGGER_FILE, payload)
  if (readFileSync(TRIGGER_FILE, 'utf8') !== payload) throw new Error(`触发回填校验失败：${TRIGGER_FILE}`)
  return { ok: true, row: target, evidence }
}

/** 一次性数据修复：status=done 但 results.tsv 无消费证据的行恢复 pending（幂等，写后读回校验）。
 *  用于修复 v0.3.6 消费判据时钟错位 + run_id 撞车造成的误回填；正常调用不会走到这里。
 *  步骤：先修判据再跑修复；不删行、不改有证据的行。 */
export function repairFalseDone() {
  if (!existsSync(TRIGGER_FILE)) return { ok: true, repaired: [] }
  const rows = listTriggers(100000)
  const repaired = []
  for (const r of rows) {
    if (r.status !== TRIGGER_STATUS.DONE) continue
    if (consumptionEvidence(r)) continue
    r.status = TRIGGER_STATUS.PENDING
    r.note = `${r.note} | repaired(v0.3.7): done 无消费证据，恢复 pending`
    repaired.push(r.id)
  }
  if (!repaired.length) return { ok: true, repaired }
  const payload = rows.map((r) => JSON.stringify(r)).join('\n') + '\n'
  writeFileSync(TRIGGER_FILE, payload)
  if (readFileSync(TRIGGER_FILE, 'utf8') !== payload) throw new Error(`修复写后校验失败：${TRIGGER_FILE}`)
  return { ok: true, repaired }
}
