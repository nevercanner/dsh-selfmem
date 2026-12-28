// dsh-selfmem · 自进化信号 → 达尔文技能（宿主进程触发，不靠模型自觉）
//
// 字段对齐 darwin-skill/results.tsv：
//   timestamp / skill / status / dimension / note / eval_mode
// 额外带 agentId / turns / interval / command / skillDir 供触发回填与复现。
// 触发在 agent/turn-stopping 内由宿主直接写盘，写后读回校验；模型只消费 reminder 与命令。

import { readFileSync, writeFileSync, existsSync, appendFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { HOME, LEGACY_HOME, PKG_ROOT, nextId } from './store.mjs'

export const TRIGGER_FILE = join(HOME, 'evolve-triggers.jsonl')
const DEFAULT_SKILL_NAME = 'darwin-skill'

function resolveSkillDir() {
  if (process.env.DSH_EVOLVE_DARWIN_SKILL) return process.env.DSH_EVOLVE_DARWIN_SKILL
  const legacy = join(LEGACY_HOME, 'skills', 'darwin-skill')
  if (existsSync(join(legacy, 'SKILL.md'))) return legacy
  return join(PKG_ROOT, '..', 'darwin-skill')
}

export const DARWIN_SKILL_DIR = resolveSkillDir()
export const DARWIN_SKILL_MD = join(DARWIN_SKILL_DIR, 'SKILL.md')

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
export function recordTrigger({ agentId, turns, interval, skill = DEFAULT_SKILL_NAME, note }) {
  mkdirSync(HOME, { recursive: true })
  const rows = listTriggers(100000)
  const row = {
    id: nextId(rows),
    timestamp: new Date().toISOString(),
    skill,
    status: 'pending',
    dimension: '-',
    note: note || `evolve due: ${turns}/${interval} human turns on ${agentId}`,
    eval_mode: 'e0',
    agentId,
    turns,
    interval,
    command: darwinCheckCommand(),
    skillDir: DARWIN_SKILL_DIR.replace(/\\/g, '/'),
  }
  const line = JSON.stringify(row)
  appendFileSync(TRIGGER_FILE, line + '\n')
  const actual = readFileSync(TRIGGER_FILE, 'utf8').split('\n').filter(Boolean).at(-1)
  if (actual !== line) throw new Error(`触发写入校验失败：${TRIGGER_FILE} 读回与写入不一致`)
  return row
}

/** 回填触发状态（done / skipped / error），写后读回校验。 */
export function resolveTrigger(id, status, note) {
  const rows = listTriggers(100000)
  const target = id ? rows.find((r) => Number(r.id) === Number(id)) : [...rows].reverse().find((r) => r.status === 'pending')
  if (!target) return null
  target.status = status
  if (note) target.note = `${target.note} | ${note}`
  const payload = rows.map((r) => JSON.stringify(r)).join('\n') + '\n'
  writeFileSync(TRIGGER_FILE, payload)
  if (readFileSync(TRIGGER_FILE, 'utf8') !== payload) throw new Error(`触发回填校验失败：${TRIGGER_FILE}`)
  return target
}
