// dsh-selfmem · 自进化节奏器
//
// 旧版（2026-11-23~12-03）有 review loop + idle trigger，直接调 LLM 做复盘，
// 频繁 review llm timeout after 60000ms。dsh 升级清空 D:\deepseek 后源码丢失，
// 12-09 恢复的源码只带回了三本账工具，自进化引擎没了。
//
// 现在的做法（参照 dsh-memory/lib/review.mjs，已验证稳定）：不直接调 LLM，
// 每 N 个真人回合在 systemPrompt 注入一段提醒，让主 LLM 自己决定用三本账做什么——
// 写自我笔记、核到期判断、留交接条。计数状态落盘（原子写 + TTL），重启不归零。

import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { HOME } from './store.mjs'
import { recordTrigger, resolveTrigger, latestPending, DARWIN_SKILL_MD, darwinCheckCommand } from './evolve-darwin.mjs'

export const DEFAULT_INTERVAL = 6
// 默认状态文件：跟三本账同一个数据目录（DSH_HOME 可覆盖），保证重启不归零。
// 旧版 statePath 传 null，saveEvolveState(null) 直接 return false——计数只活在内存里。
export const DEFAULT_STATE_PATH = join(HOME, 'selfmem-evolve.json')
// 超过这个时长没被推进的会话计数直接丢弃，避免状态文件无限增长。
const STATE_TTL_MS = 30 * 24 * 60 * 60 * 1000

const EMPTY_STATE = () => ({ version: 1, updatedAt: null, lastAgentId: null, sessions: {} })

function normalizeState(raw) {
  const state = EMPTY_STATE()
  const now = Date.now()
  const sessions = raw?.version === 1 && raw.sessions && typeof raw.sessions === 'object' ? raw.sessions : {}
  for (const [id, v] of Object.entries(sessions)) {
    const turns = Number(v?.turns)
    if (!Number.isFinite(turns) || turns <= 0) continue
    const ts = Number(v?.ts) || 0
    if (ts && now - ts > STATE_TTL_MS) continue
    state.sessions[id] = { turns, ts: ts || now }
  }
  state.lastAgentId = typeof raw?.lastAgentId === 'string' ? raw.lastAgentId : null
  state.updatedAt = typeof raw?.updatedAt === 'string' ? raw.updatedAt : null
  return state
}

/** 读自进化计数状态；文件缺失/损坏都退化为空状态，绝不抛。 */
export function loadEvolveState(file) {
  if (!file || !existsSync(file)) return EMPTY_STATE()
  try {
    return normalizeState(JSON.parse(readFileSync(file, 'utf8')))
  } catch (err) {
    console.error('[dsh-selfmem] evolve-state 读取失败，按空状态继续:', String(err))
    return EMPTY_STATE()
  }
}

/** 原子写自进化计数状态（先写 .tmp 再 rename）；失败只记日志，不影响回合。 */
export function saveEvolveState(file, state) {
  if (!file) return false
  try {
    mkdirSync(dirname(file), { recursive: true })
    const updatedAt = new Date().toISOString()
    const payload = normalizeState({ ...state, updatedAt })
    const tmp = file + '.tmp'
    writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n', 'utf8')
    renameSync(tmp, file)
    return updatedAt
  } catch (err) {
    console.error('[dsh-selfmem] evolve-state 落盘失败（计数仍在内存）:', String(err))
    return false
  }
}

export function createEvolve(ctx, options = {}) {
  const interval = Math.max(1, Number(options.interval) || DEFAULT_INTERVAL)
  const statePath = options.statePath || DEFAULT_STATE_PATH
  const loaded = loadEvolveState(statePath)
  const perSession = new Map(Object.entries(loaded.sessions))
  let lastAgent = loaded.lastAgentId ? { id: loaded.lastAgentId } : null
  let lastPersistedUpdatedAt = loaded.updatedAt

  function persist() {
    const ts = saveEvolveState(statePath, {
      version: 1,
      lastAgentId: lastAgent?.id ?? null,
      sessions: Object.fromEntries(perSession),
    })
    if (ts) lastPersistedUpdatedAt = ts
  }

  /** 跨进程文件信号：若磁盘 updatedAt 与本进程上次写入不同，说明别的进程
   *  调了 evolve_status complete / reload，下一回合收尾前重读磁盘同步内存态，
   *  避免「只复位磁盘、宿主内存态继续涨」导致触发链路停摆。 */
  function syncFromDiskIfChanged() {
    const disk = loadEvolveState(statePath)
    if (!disk.updatedAt || disk.updatedAt === lastPersistedUpdatedAt) return false
    perSession.clear()
    for (const [id, v] of Object.entries(disk.sessions)) perSession.set(id, v)
    lastAgent = disk.lastAgentId ? { id: disk.lastAgentId } : null
    lastPersistedUpdatedAt = disk.updatedAt
    return true
  }

  // 只数真人消息回合：注入/唤醒（source.kind==='plugin'）不算。
  // DSH 0.1.2+ Session 不暴露 .events，用 ownEvents?.() 兜底。
  function lastTurnWasMessage(agent) {
    const events = agent?.session?.ownEvents?.() ?? agent?.session?.events ?? []
    let startIndex = -1
    for (let i = events.length - 1; i >= 0; i -= 1) {
      if (events[i]?.type === 'turn/start') { startIndex = i; break }
    }
    if (startIndex < 0) return false
    for (let i = startIndex + 1; i < events.length; i += 1) {
      const e = events[i]
      if (e?.type === 'turn/start') break
      if (e?.type === 'user/message') {
        const k = e.data?.source?.kind
        return k === undefined || k === 'user'
      }
    }
    return false
  }

  // 一个真人回合可能多次进入 stopping 钩子。用「会话 + 当前 turn/start 的事件身份」做幂等键；
  // complete 时把当前回合记为已结清，随后同一回合的收尾钩子不得把计数重新加回 1。
  const settledTurn = new Map()

  function turnIdentity(agent) {
    const events = agent?.session?.ownEvents?.() ?? agent?.session?.events ?? []
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const e = events[i]
      if (e?.type !== 'turn/start') continue
      const seq = e.seq ?? e.id ?? i
      const turn = e.data?.turn ?? ''
      return agent.id + ':' + String(seq) + ':' + String(turn)
    }
    return null
  }

  function onTurnStopping(payload) {
    try {
      syncFromDiskIfChanged()
      const agent = payload?.agent ?? payload
      if (!agent?.session) return
      if (agent.session.header?.origin === 'subagent') return
      if (!lastTurnWasMessage(agent)) return
      const turn = turnIdentity(agent)
      if (turn === null) return
      if (settledTurn.get(agent.id) === turn) return
      lastAgent = agent
      const st = perSession.get(agent.id) ?? { turns: 0 }
      st.turns += 1
      st.ts = Date.now()
      perSession.set(agent.id, st)
      settledTurn.set(agent.id, turn)
      // 状态 sticky：不在这里清零，直到模型 evolve_status complete，漏掉的回合不会被静默丢弃。
      persist()
      // 到达阈值那一刻由宿主进程直接落触发条（写后读回校验），不依赖模型自觉。
      // 用 >= + 无 pending 幂等补写：跨进程复位失败或写触发时崩溃，都不会让链路静默停摆。
      if (st.turns >= interval && !latestPending(agent.id)) {
        try {
          recordTrigger({ agentId: agent.id, turns: st.turns, interval })
        } catch (err) {
          console.error('[dsh-selfmem] 达尔文触发写入失败（已隔离，不影响回合）:', String(err))
        }
      }
    } catch (err) {
      console.error('[dsh-selfmem] 自进化计数失败（已隔离，不影响回合）:', String(err))
    }
  }

  try {
    ctx.effect(() => ctx.on('agent/turn-stopping', onTurnStopping), 'dsh-selfmem: evolve counter')
  } catch (err) {
    console.error('[dsh-selfmem] evolve counter 注册跳过:', String(err))
  }

  const keyOf = (a) => (a ?? lastAgent)?.id
  const counter = {
    interval,
    statePath,
    turnsOf: (a) => perSession.get(keyOf(a))?.turns ?? 0,
    due: (a) => (perSession.get(keyOf(a))?.turns ?? 0) >= interval,
    complete: (activeAgent) => {
      const agent = activeAgent?.id ? activeAgent : lastAgent
      if (agent?.id) {
        const pending = latestPending(agent.id)
        if (pending) {
          try {
            const r = resolveTrigger(pending.id, 'done', 'evolve_status complete')
            if (!r?.ok) console.error('[dsh-selfmem] 触发回填被拒（pending 保留，未消费）:', r?.error)
          } catch (err) {
            console.error('[dsh-selfmem] 触发回填失败:', String(err))
          }
        }
        perSession.delete(agent.id)
        const turn = turnIdentity(agent)
        if (turn !== null) settledTurn.set(agent.id, turn)
      }
      lastAgent = agent ?? null
      persist()
      return 0
    },
    reload: () => {
      const next = loadEvolveState(statePath)
      perSession.clear()
      for (const [id, v] of Object.entries(next.sessions)) perSession.set(id, v)
      if (next.lastAgentId) lastAgent = { id: next.lastAgentId }
      return counter.turnsOf()
    },
  }

  // systemPrompt 通道可能不可用（精简宿主/PTC 变体）。判空降级：提醒跳过，计数器照常。
  if (typeof ctx.systemPrompt?.context !== 'function') {
    console.warn('[dsh-selfmem] systemPrompt 通道不可用，自进化提醒跳过（计数器仍正常）')
  } else {
    try {
      ctx.effect(() => ctx.systemPrompt.context({
        name: 'selfmem:evolve',
        order: 91,
        text: (context) => {
          try {
            syncFromDiskIfChanged()
            const turns = counter.turnsOf(context.agent)
            if (turns < interval) return ''
            const head = '\n\n⚠️【dsh-selfmem · 自进化到期】已累计 ' + turns + ' 个用户回合。'
            const pending = latestPending(context.agent?.id)
            if (!pending) {
              return head + (turns > interval
                ? '异常态：计数已越过阈值但无 pending 触发条（可能跨进程复位或宿主异常）；宿主将在下一回合补写触发条，或检查宿主内存态/重启。'
                : '已达阈值，宿主将在下一回合收尾写入触发条；请勿手动造触发。')
                + '按需做一次自我进化复盘（selfnote / judge / handoff）。'
            }
            return head + '宿主进程已在 data/evolve-triggers.jsonl 写入 pending 触发条 #' + pending.id + '（字段对齐 darwin-skill/results.tsv）。'
              + '先用 evolve_darwin evidence 核对 results.tsv 是否有对应消费证据；未消费前 resolve 会被拒。'
              + '本回合收尾前按需做一次自我进化复盘，别为了凑数：'
              + '1) 达尔文技能自进化：读 ' + DARWIN_SKILL_MD.replace(/\\/g, '/') + '，先跑 E0 体检命令 '
              + darwinCheckCommand() + '；确有值得进化的 skill 再按 SKILL.md 走 E2 实证裁决（执行者与评委独立、留出集最后跑）。'
              + '2) selfnote write：这一轮我认下了什么、改了哪条规矩、哪句话当时没懂后来懂了（不是记流水账）；'
              + '3) judge pending：有到期该核的判断就去核；'
              + '4) handoff write：如果这轮活干完了、要重启、或知道自己快没上下文，写下一轮第一件事做什么。'
              + '没有值得记的直接跳过。完成后调用 evolve_status complete 复位计数器并把触发条标 done。'
          } catch { return '' }
        },
      }), 'dsh-selfmem: evolve snapshot')
    } catch (err) {
      console.error('[dsh-selfmem] evolve snapshot 注册跳过:', String(err))
    }
  }

  return counter
}
