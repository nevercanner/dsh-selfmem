// dsh-selfmem 自检：不依赖宿主，纯跑核心逻辑（三本账 + 自进化计数）。
// 用法：npm test。覆盖：三本账读写、自进化计数幂等、到期注入，
// 以及两个防「时刻报错」场景——systemPrompt 通道缺失、PTC 空事件。
//
// 数据目录隔离：三本账走 store.mjs 的 HOME（DSH_SELFMEM_DATA_DIR 环境变量）。
// 必须在 import 前设好，故用动态 import。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const DIR = mkdtempSync(join(ROOT, '.selftest-'))
process.env.DSH_SELFMEM_DATA_DIR = DIR
process.env.DSH_EVOLVE_DARWIN_SKILL = DIR // 隔离 results.tsv 消费证据
const { writeFileSync } = await import('node:fs')

const { writeNote, listNotes, LIMIT } = await import('../lib/selfnote.mjs')
const judge = await import('../lib/judge.mjs')
const { writeHandoff, readHandoff } = await import('../lib/handoff.mjs')
const { createEvolve } = await import('../lib/evolve.mjs')
const { listTriggers, TRIGGER_FILE } = await import('../lib/evolve-darwin.mjs')

// results.tsv 的 timestamp 按本地时钟写，触发条 timestamp 是 UTC ISO；fixture 需转换到同一时钟
const localStamp = (iso) => {
  const d = new Date(iso)
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`
}

test('selfnote：写满 LIMIT 挤掉最旧并留折痕', () => {
  for (let i = 0; i < LIMIT + 2; i += 1) writeNote('note-' + i, 'i')
  const notes = listNotes().items
  assert.equal(notes.length, LIMIT)
  assert.equal(notes[0].text, 'note-2') // 最早两条被挤掉
})

test('judge：记录与未到期判定', () => {
  const r = judge.record('判断A', { due: 1 })
  assert.equal(r.ok, true)
  assert.equal(judge.pending().total, 0) // due=1天，未到期
  assert.equal(judge.all().total, 1)
})

test('handoff：写后读回', () => {
  writeHandoff('停在这里')
  const h = readHandoff()
  assert.equal(h.empty, false)
  assert.equal(h.text, '停在这里')
})

// 第 n 个回合的事件：turn/start 的 seq 各不相同，模拟真实多回合。
function turnEvents(seq) {
  return [{ type: 'turn/start', seq, data: { turn: 't' + seq } }, { type: 'user/message', data: { source: { kind: 'user' } } }]
}
function makeAgent(id, events) {
  return { id, session: { header: { origin: 'user' }, ownEvents: () => events } }
}
function fireStopping(handlers, agent) {
  const h = handlers.find((x) => x.ev === 'agent/turn-stopping')
  if (h) h.fn({ agent })
}

test('evolve：只数真人回合，到期注入，complete 复位，状态落盘', () => {
  const statePath = join(DIR, 'evolve.json')
  const handlers = []
  const snapshots = []
  const ctx = {
    effect: (fn) => fn(),
    on: (ev, fn) => handlers.push({ ev, fn }),
    systemPrompt: { context: (o) => snapshots.push(o) },
  }
  const pluginTurn = [{ type: 'turn/start', seq: 0, data: { turn: 'tp' } }, { type: 'user/message', data: { source: { kind: 'plugin' } } }]
  const evolve = createEvolve(ctx, { interval: 3, statePath })
  assert.equal(handlers.filter((h) => h.ev === 'agent/turn-stopping').length, 1)
  assert.equal(snapshots.length, 1)

  fireStopping(handlers, makeAgent('a1', pluginTurn)) // 插件唤醒回合不计
  assert.equal(evolve.turnsOf(), 0)

  fireStopping(handlers, makeAgent('a1', turnEvents(1)))
  fireStopping(handlers, makeAgent('a1', turnEvents(2)))
  assert.equal(evolve.turnsOf(), 2)
  assert.equal(evolve.due(), false)

  fireStopping(handlers, makeAgent('a1', turnEvents(3))) // 第 3 回合到期
  assert.equal(evolve.due(), true)
  const text = snapshots[0].text({ agent: makeAgent('a1', []) })
  assert.ok(text.includes('自进化到期'))

  assert.ok(existsSync(statePath))
  assert.equal(JSON.parse(readFileSync(statePath, 'utf8')).sessions.a1.turns, 3)

  evolve.complete()
  assert.equal(evolve.turnsOf(), 0)
})

test('evolve：同回合重复收尾只计一次（幂等）', () => {
  const statePath = join(DIR, 'evolve2.json')
  const handlers = []
  const ctx = { effect: (fn) => fn(), on: (ev, fn) => handlers.push({ ev, fn }), systemPrompt: { context: () => {} } }
  const events = turnEvents(9)
  const a = makeAgent('a2', events)
  const evolve = createEvolve(ctx, { interval: 2, statePath })
  fireStopping(handlers, a); fireStopping(handlers, a); fireStopping(handlers, a)
  assert.equal(evolve.turnsOf(), 1)
})

test('evolve：systemPrompt 通道缺失时不抛，计数照常', () => {
  const statePath = join(DIR, 'evolve3.json')
  const handlers = []
  const ctx = { effect: (fn) => fn(), on: (ev, fn) => handlers.push({ ev, fn }) }
  let threw = false
  try {
    const evolve = createEvolve(ctx, { interval: 2, statePath })
    fireStopping(handlers, makeAgent('a3', turnEvents(1)))
    assert.equal(evolve.turnsOf(), 1, '注入通道缺失不影响计数')
  } catch (e) { threw = true; console.error(e) }
  assert.equal(threw, false, '不应因 systemPrompt 缺失而抛错')
})

test('evolve：PTC 空事件（无 turn/start）不计数、不报错', () => {
  const statePath = join(DIR, 'evolve4.json')
  const handlers = []
  const ctx = { effect: (fn) => fn(), on: (ev, fn) => handlers.push({ ev, fn }), systemPrompt: { context: () => {} } }
  const a = makeAgent('a4', [])
  const evolve = createEvolve(ctx, { interval: 2, statePath })
  fireStopping(handlers, a) // 事件为空：找不到 turn/start，安全跳过
  assert.equal(evolve.turnsOf(), 0)
})

test('写入校验：非字符串参数被拒绝（防 [object Object] 坏账）', () => {
  assert.equal(writeNote({ text: 'x' }).ok, false, '对象进 writeNote 必须被拒')
  assert.match(writeNote({ text: 'x' }).error, /字符串/)
  assert.equal(writeNote(42).ok, false)
  assert.equal(writeHandoff({ text: '停在这' }).ok, false, '对象进 writeHandoff 必须被拒')
  assert.equal(judge.record({ claim: '判断B' }).ok, false, '对象进 judge.record 必须被拒')
  // 正常写入不受影响
  assert.equal(writeNote('真笔记', '理由').ok, true)
  assert.equal(writeHandoff('真交接').ok, true)
  assert.equal(judge.record('判断C', { due: 1 }).ok, true)
})

test('evolve：statePath 缺省时落盘默认路径（重启不归零）', () => {
  const handlers = []
  const ctx = { effect: (fn) => fn(), on: (ev, fn) => handlers.push({ ev, fn }), systemPrompt: { context: () => {} } }
  const evolve = createEvolve(ctx, { interval: 2 }) // 不传 statePath，用默认
  fireStopping(handlers, makeAgent('a5', turnEvents(5)))
  assert.ok(existsSync(join(DIR, 'selfmem-evolve.json')), '默认状态文件应落在 DSH_HOME 下')
})

test('evolve：到达阈值由宿主写达尔文触发条，字段对齐 + 写后读回 + complete 回填', () => {
  const statePath = join(DIR, 'evolve-darwin.json')
  const handlers = []
  const ctx = { effect: (fn) => fn(), on: (ev, fn) => handlers.push({ ev, fn }), systemPrompt: { context: () => {} } }
  const evolve = createEvolve(ctx, { interval: 2, statePath })
  const before = listTriggers(1000).length
  fireStopping(handlers, makeAgent('a6', turnEvents(11)))
  assert.equal(listTriggers(1000).length, before, '未到阈值不写触发')
  fireStopping(handlers, makeAgent('a6', turnEvents(12))) // 第 2 回合到达阈值，宿主写触发
  const rows = listTriggers(1000)
  assert.equal(rows.length, before + 1)
  const row = rows.at(-1)
  for (const k of ['timestamp', 'skill', 'status', 'dimension', 'note', 'eval_mode']) assert.ok(k in row, `字段 ${k} 对齐 results.tsv`)
  assert.equal(row.status, 'pending')
  assert.equal(row.eval_mode, 'e0')
  assert.equal(row.agentId, 'a6')
  assert.equal(row.turns, 2)
  assert.equal(row.source, 'turn', '默认来源 turn')
  assert.match(row.run_id, /^turn-\d{4}-\d{2}-\d{2}-a6-#\d+$/, 'run_id 带 turn- 前缀与 #id')
  assert.match(row.command, /darwin\.py.* check/)
  const raw = readFileSync(TRIGGER_FILE, 'utf8').split('\n').filter(Boolean).at(-1)
  assert.equal(raw, JSON.stringify(row), '写后读回一致')
  fireStopping(handlers, makeAgent('a6', turnEvents(12))) // 同回合重复收尾
  assert.equal(listTriggers(1000).length, before + 1, '同回合不重复触发')
  writeFileSync(join(DIR, 'results.tsv'), `timestamp\tcommit\tskill\told_score\tnew_score\tstatus\tdimension\tnote\teval_mode\n${localStamp(row.timestamp)}\t-\tdarwin-skill\t-\t-\tbaseline\t-\tconsumed ${row.run_id}\te0\n`)
  evolve.complete(makeAgent('a6', turnEvents(12)))
  assert.equal(listTriggers(1000).at(-1).status, 'done', 'complete 回填触发条（有消费证据）')
})

test('evolve_darwin：resolve 要求 results.tsv 消费证据，单向 pending→done，拒绝回退/重复回填/非法值域/删行', async () => {
  const { resolveTrigger, recordTrigger, consumptionEvidence, TRIGGER_STATUS, RESULTS_TSV } = await import('../lib/evolve-darwin.mjs')
  try { rmSync(RESULTS_TSV, { force: true }) } catch {}
  const row = recordTrigger({ agentId: 'a7', turns: 6, interval: 6 })
  assert.equal(row.status, TRIGGER_STATUS.PENDING)
  assert.equal(row.source, 'turn')
  assert.match(row.run_id, /^turn-\d{4}-\d{2}-\d{2}-a7-#\d+$/)
  assert.equal(resolveTrigger(row.id, 'pending').ok, false, '拒绝回退为 pending')
  assert.throws(() => resolveTrigger(row.id, 'keep'), /触发状态非法/)
  const unconsumed = resolveTrigger(row.id, 'done', '验收')
  assert.equal(unconsumed.ok, false, '未消费 pending 拒绝回填，防止吞掉触发')
  assert.match(unconsumed.error, /尚未被达尔文流程消费/)
  assert.equal(consumptionEvidence(row), null)
  writeFileSync(RESULTS_TSV, `timestamp\tcommit\tskill\told_score\tnew_score\tstatus\tdimension\tnote\teval_mode\n${localStamp(row.timestamp)}\t-\tdarwin-skill\t-\t-\tbaseline\t-\tconsumed ${row.run_id} #${row.id}\te0\n`)
  assert.ok(consumptionEvidence(row), 'results.tsv 对应 run_id/#id 行构成消费证据')
  const first = resolveTrigger(row.id, 'done', '验收')
  assert.equal(first.ok, true)
  assert.equal(first.evidence.eval_mode, 'e0')
  const second = resolveTrigger(row.id, 'done')
  assert.equal(second.ok, false, '已 done 不得重复回填')
  const back = resolveTrigger(row.id, 'pending')
  assert.equal(back.ok, false, '不得回退为 pending')
  const weekly = recordTrigger({ agentId: 'weekly', turns: 6, interval: 6, source: 'weekly', runId: 'weekly-2026-12-28-evolve-darwin' })
  assert.equal(weekly.source, 'weekly')
  assert.equal(weekly.run_id, 'weekly-2026-12-28-evolve-darwin')
  assert.equal(weekly.status, TRIGGER_STATUS.PENDING)
  const lines = readFileSync(TRIGGER_FILE, 'utf8').trim().split('\n')
  assert.equal(lines.length, listTriggers(1000).length, '行数未被删改')
  assert.equal(listTriggers(1000).find(r => r.id === row.id).status, 'done')
  assert.equal(listTriggers(1000).find(r => r.id === weekly.id).status, 'pending', 'weekly 与 turn 来源可共存')
})

test('consumptionEvidence：note 首尾空格 + 仅 run_id 子串（无 #id）同样命中', async () => {
  const { consumptionEvidence, RESULTS_TSV } = await import('../lib/evolve-darwin.mjs')
  const row = { id: 77, timestamp: '2026-12-28T15:44:00.000Z', run_id: 'weekly-2026-12-28-evolve-darwin' }
  writeFileSync(RESULTS_TSV, `timestamp\tcommit\tskill\told_score\tnew_score\tstatus\tdimension\tnote\teval_mode\n2026-12-28T23:45\t-\tdarwin-skill\t-\t-\tbaseline\t-\t  consumed weekly-2026-12-28-evolve-darwin  \te0\n`)
  const hit = consumptionEvidence(row)
  assert.ok(hit, '仅 run_id 子串 + trim 命中')
  assert.equal(hit.note, 'consumed weekly-2026-12-28-evolve-darwin')
  assert.equal(hit.eval_mode, 'e0')
})

test('consumptionEvidence：UTC/local 时钟对齐，旧行不误算新触发的已消费证据', async () => {
  const { consumptionEvidence, RESULTS_TSV } = await import('../lib/evolve-darwin.mjs')
  const row = { id: 2, timestamp: '2026-12-28T16:02:17.118Z', run_id: 'turn-2026-12-28-a1-#2' }
  // 23:49 本地 = 15:49 UTC，早于触发 16:02:17 UTC；即使 note 含 #2 或旧 run_id 也不得命中
  writeFileSync(RESULTS_TSV, `timestamp\tcommit\tskill\told_score\tnew_score\tstatus\tdimension\tnote\teval_mode\n2026-12-28T23:49\t-\tdarwin-skill\t-\t-\te0-check\t-\t#2 run_id=turn-2026-12-28-a1\te0\n`)
  assert.equal(consumptionEvidence(row), null, '旧行（UTC/local 错位）不构成新触发证据')
  writeFileSync(RESULTS_TSV, `timestamp\tcommit\tskill\told_score\tnew_score\tstatus\tdimension\tnote\teval_mode\n2026-12-28T23:49\t-\tdarwin-skill\t-\t-\te0-check\t-\t#2 run_id=turn-2026-12-28-a1\te0\n2026-12-29T00:03\t-\tdarwin-skill\t-\t-\te0-check\t-\t#2 run_id=turn-2026-12-28-a1-#2\te0\n`)
  const hit = consumptionEvidence(row)
  assert.ok(hit, '新行命中')
  assert.equal(hit.timestamp, '2026-12-29T00:03')
})

test('consumptionEvidence：真实事故复现——#1 旧行不构成同日第二次触发 #2 的证据', async () => {
  const { consumptionEvidence, RESULTS_TSV } = await import('../lib/evolve-darwin.mjs')
  const agent = 'session-ada377ae-e825-4602-930b-1242e92b7b9c'
  // #1 的结果行：本地 23:49（=15:49Z），note 含旧格式 run_id（无 #id）
  writeFileSync(RESULTS_TSV, `timestamp\tcommit\tskill\told_score\tnew_score\tstatus\tdimension\tnote\teval_mode\n2026-12-28T23:49\t-\tdarwin-skill\t-\t-\te0-check\t-\t#1 run_id=turn-2026-12-28-${agent}\te0\n`)
  // #2：UTC 16:02:17，旧格式 run_id 与 #1 完全相同
  const second = { id: 2, timestamp: '2026-12-28T16:02:17.118Z', run_id: `turn-2026-12-28-${agent}` }
  assert.equal(consumptionEvidence(second), null, '旧行时间早于 #2，run_id 撞车不得当证据')
  // 新格式 run_id 带 #id：即便同一天同 agent 也唯一
  const third = { id: 3, timestamp: '2026-12-28T16:05:00.000Z', run_id: `turn-2026-12-28-${agent}-#3` }
  assert.equal(consumptionEvidence(third), null, '#3 新格式 run_id 不命旧行')
})

test('consumptionEvidence：token 边界——#2 不命中 #20，#3 不命中 #30', async () => {
  const { consumptionEvidence, RESULTS_TSV } = await import('../lib/evolve-darwin.mjs')
  writeFileSync(RESULTS_TSV, `timestamp\tcommit\tskill\told_score\tnew_score\tstatus\tdimension\tnote\teval_mode\n2026-12-28T23:50\t-\tdarwin-skill\t-\t-\te0-check\t-\t#20 run_id=turn-2026-12-28-a1-#20\te0\n`)
  const row = { id: 2, timestamp: '2026-12-28T15:49:00.000Z', run_id: 'turn-2026-12-28-a1-#2' }
  assert.equal(consumptionEvidence(row), null, '#2 不得命中 #20 行')
  writeFileSync(RESULTS_TSV, `timestamp\tcommit\tskill\told_score\tnew_score\tstatus\tdimension\tnote\teval_mode\n2026-12-28T23:50\t-\tdarwin-skill\t-\t-\te0-check\t-\t#2 run_id=turn-2026-12-28-a1-#2\te0\n`)
  assert.ok(consumptionEvidence(row), '#2 命中明确的 #2 行')
})

test('recordTrigger：同日同 agent 多次触发 run_id 唯一（带 #id）', async () => {
  const { recordTrigger, listTriggers } = await import('../lib/evolve-darwin.mjs')
  const a = recordTrigger({ agentId: 'a1', turns: 6, interval: 6 })
  const b = recordTrigger({ agentId: 'a1', turns: 11, interval: 6 })
  assert.notEqual(a.run_id, b.run_id, 'run_id 必须唯一')
  assert.ok(b.run_id.endsWith(`#${b.id}`), 'run_id 带 #id 后缀')
  assert.equal(listTriggers(10).filter(r => r.run_id === a.run_id).length, 1, '旧触发 run_id 不撞车')
})

test('migrateLegacy：显式数据目录已有账本时不覆盖、不重复追加', async () => {
  const { HOME, LEGACY_HOME, load } = await import('../lib/store.mjs')
  assert.notEqual(HOME, LEGACY_HOME)
  const { writeNote } = await import('../lib/selfnote.mjs')
  const before = load('self-note')
  writeNote('重复迁移防护测试', 'verify')
  const after = load('self-note')
  assert.equal(after.length, before.length, '账本已满 LIMIT 时只折叠最旧一条，不重复搬运旧账')
  assert.equal(after.at(-1).id, before.at(-1).id + 1, '只追加一条')
  assert.equal(after.at(-1).text, '重复迁移防护测试')
})

test('入口链接：lib/index.js 无重复声明等链接期错误', async () => {
  const mod = await import('../lib/index.js')
  assert.equal(mod.name, 'selfmem')
  assert.equal(typeof mod.apply, 'function')
})

test('阈值缺口幂等补写：turns >= interval 且无 pending 时补写一次，不重复', async () => {
  const statePath = join(DIR, 'evolve-gap.json')
  writeFileSync(statePath, JSON.stringify({ version: 1, updatedAt: new Date().toISOString(), lastAgentId: 'a-gap', sessions: { 'a-gap': { turns: 7, ts: Date.now() } } }))
  const handlers = []
  const prompts = []
  const ctx = { effect: (fn) => fn(), on: (ev, fn) => handlers.push({ ev, fn }), systemPrompt: { context: (p) => prompts.push(p) } }
  const evolve = createEvolve(ctx, { interval: 6, statePath })
  const before = listTriggers(1000).filter(r => r.agentId === 'a-gap').length
  fireStopping(handlers, makeAgent('a-gap', turnEvents(101)))
  const written = listTriggers(1000).filter(r => r.agentId === 'a-gap')
  assert.equal(written.length, before + 1, '越过阈值且无 pending 时补写触发')
  assert.equal(written.at(-1).turns, 8)
  fireStopping(handlers, makeAgent('a-gap', turnEvents(102)))
  assert.equal(listTriggers(1000).filter(r => r.agentId === 'a-gap').length, before + 1, '已有 pending 不重复写')
  const text = prompts[0].text({ agent: makeAgent('a-gap', []) })
  assert.ok(text.includes('evidence') && text.includes('#' + written.at(-1).id), 'pending 分支文案指向消费证据')
})

test('跨进程 complete 文件信号：宿主下一回合同步磁盘计数，不静默停摆', async () => {
  const statePath = join(DIR, 'evolve-cross.json')
  const { saveEvolveState } = await import('../lib/evolve.mjs')
  const handlers = []
  const ctx = { effect: (fn) => fn(), on: (ev, fn) => handlers.push({ ev, fn }), systemPrompt: { context: () => {} } }
  const evolve = createEvolve(ctx, { interval: 2, statePath })
  fireStopping(handlers, makeAgent('a-sync', turnEvents(201)))
  fireStopping(handlers, makeAgent('a-sync', turnEvents(202)))
  assert.equal(evolve.turnsOf({ id: 'a-sync' }), 2)
  const before = listTriggers(1000).filter(r => r.agentId === 'a-sync').length
  // 模拟另一进程调用 evolve_status complete：只写磁盘，宿主内存态不感知
  saveEvolveState(statePath, { version: 1, lastAgentId: null, sessions: {} })
  fireStopping(handlers, makeAgent('a-sync', turnEvents(203)))
  assert.equal(evolve.turnsOf({ id: 'a-sync' }), 1, '宿主下一回合读磁盘同步，从 0 重新计数')
  assert.equal(listTriggers(1000).filter(r => r.agentId === 'a-sync').length, before, '不重复写触发')
})

test('提醒文案按状态分支：turns > interval 且无 pending 报异常态', async () => {
  const statePath = join(DIR, 'evolve-anomaly.json')
  writeFileSync(statePath, JSON.stringify({ version: 1, updatedAt: new Date().toISOString(), lastAgentId: 'a-err', sessions: { 'a-err': { turns: 9, ts: Date.now() } } }))
  const prompts = []
  const ctx = { effect: (fn) => fn(), on: () => () => {}, systemPrompt: { context: (p) => prompts.push(p) } }
  createEvolve(ctx, { interval: 6, statePath })
  const text = prompts[0].text({ agent: makeAgent('a-err', []) })
  assert.ok(text.includes('异常态'), '越过阈值无 pending 时显式报异常态')
})

test('repairFalseDone：done 无证据恢复 pending，有证据保持 done，幂等', async () => {
  const { repairFalseDone, TRIGGER_FILE, RESULTS_TSV } = await import('../lib/evolve-darwin.mjs')
  const ts = '2026-12-29T00:00:00.000Z'
  const mk = (id, status) => JSON.stringify({ id, timestamp: ts, skill: 'darwin-skill', status, dimension: '-', note: 'n', eval_mode: 'e0', run_id: `turn-2026-12-29-x-#${id}` })
  writeFileSync(TRIGGER_FILE, [mk(1, 'done'), mk(2, 'done'), mk(3, 'pending')].join('\n') + '\n')
  writeFileSync(RESULTS_TSV, `timestamp\tcommit\tskill\told_score\tnew_score\tstatus\tdimension\tnote\teval_mode\n${localStamp(ts)}\t-\tdarwin-skill\t-\t-\tbaseline\t-\tconsumed #1\te0\n`)
  const first = repairFalseDone()
  assert.deepEqual(first.repaired, [2], '只有无证据的 done 行被恢复')
  const rows = listTriggers(1000)
  assert.equal(rows.find(r => r.id === 1).status, 'done', '有证据的 done 保持')
  assert.equal(rows.find(r => r.id === 2).status, 'pending', '无证据恢复 pending')
  assert.ok(rows.find(r => r.id === 2).note.includes('repaired(v0.3.7)'))
  assert.equal(rows.find(r => r.id === 3).status, 'pending', '原本 pending 不动')
  const again = repairFalseDone()
  assert.deepEqual(again.repaired, [], '幂等：第二次无改动')
})

test('重启验收挂针：目标未落盘 waiting，落盘后只读 PASS，生产账零写入且报告写后读回', async () => {
  const { evaluatePin, writePinReport, createRebootPin, DEFAULT_PIN_REPORT } = await import('../lib/evolve-pin.mjs')
  const { TRIGGER_FILE, RESULTS_TSV } = await import('../lib/evolve-darwin.mjs')
  const reportPath = join(DIR, 'pin-report.json')
  // waiting：无触发账
  try { rmSync(TRIGGER_FILE, { force: true }) } catch {}
  try { rmSync(RESULTS_TSV, { force: true }) } catch {}
  const waiting = evaluatePin({ targetId: 3 })
  assert.equal(waiting.state, 'waiting')
  assert.equal(waiting.pass, null)

  // fixture：#1/#2 旧证据行（本地时钟 23:49），#3 新触发（UTC 16:18），run_id 带 -#3 且未消费
  const ts3 = '2026-12-28T16:18:05.077Z'
  const oldRun = 'turn-2026-12-28-session-x'
  const mk = (id, status, run_id) => JSON.stringify({ id, timestamp: ts3, skill: 'darwin-skill', status, dimension: '-', note: `evolve due: ${id}/6`, eval_mode: 'e0', agentId: 'session-x', turns: id, interval: 6, source: 'turn', run_id })
  writeFileSync(TRIGGER_FILE, [mk(1, 'done', oldRun), mk(2, 'done', oldRun), mk(3, 'pending', `${oldRun}-#3`)].join('\n') + '\n')
  writeFileSync(RESULTS_TSV, `timestamp\tcommit\tskill\told_score\tnew_score\tstatus\tdimension\tnote\teval_mode\n2026-12-28T23:49\t-\tdarwin-skill\t-\t-\te0-check\t-\t#1 run_id=${oldRun} 旧证据\te0\n`)
  const pass = evaluatePin({ targetId: 3 })
  assert.equal(pass.state, 'pass', JSON.stringify(pass.checks))
  assert.equal(pass.pass, true)
  assert.equal(pass.noProductionWrite.status, 'PASS')
  assert.equal(pass.target.run_id, `${oldRun}-#3`)

  // 报告写后读回
  writePinReport(pass, reportPath)
  assert.deepEqual(JSON.parse(readFileSync(reportPath, 'utf8')), pass)

  // 重启自动激活：systemPrompt 通道注入 PASS 摘要，且只写独立报告
  const prompts = []
  const ctx = { effect: (fn) => fn(), on: () => () => {}, systemPrompt: { context: (p) => prompts.push(p) } }
  createRebootPin(ctx, { targetId: 3, reportPath })
  const text = prompts[0].text({})
  assert.ok(text.includes('重启验收挂针') && text.includes('PASS'), '重启后自动注入 PASS 结论')

  // 撞号/旧格式必须 FAIL，不产生假阳性
  writeFileSync(TRIGGER_FILE, [mk(1, 'done', oldRun), mk(2, 'done', oldRun), mk(3, 'pending', oldRun)].join('\n') + '\n')
  const fail = evaluatePin({ targetId: 3 })
  assert.equal(fail.state, 'fail')
  assert.ok(fail.checks[0].status === 'FAIL', 'run_id 撞号被拒')
  assert.equal(fail.noProductionWrite.status, 'PASS')
  assert.equal(DEFAULT_PIN_REPORT.endsWith('evolve-pin-report.json'), true)
})

test('入口链接：lib/index.js 动态 import 并注册只读挂针工具 evolve_pin', async () => {
  const tools = new Map()
  const ctx = { tools: { register: (t) => tools.set(t.name, t) }, effect: (fn) => fn(), on: () => () => {}, systemPrompt: { context: () => {} } }
  const mod = await import('../lib/index.js')
  mod.apply(ctx)
  const pin = tools.get('evolve_pin')
  assert.ok(pin, 'evolve_pin 已注册')
  const res = await pin.execute({ action: 'check' })
  assert.equal(res.ok, true)
  assert.ok(['pass', 'fail', 'waiting'].includes(res.state))
})

test.after(() => { try { rmSync(DIR, { recursive: true, force: true }) } catch {} })
