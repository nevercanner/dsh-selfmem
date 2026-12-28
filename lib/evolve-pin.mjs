// dsh-selfmem · 重启后自动激活的验收挂针
//
// 目的：宿主完全重启后自动对「待验证清单」跑一次只读验收，并给出 PASS/FAIL。
// 铁律（PRINCIPLES.md 验收与探针纪律）：
//   1) 对 evolve-triggers.jsonl / results.tsv 严格只读；绝不调 resolveTrigger、
//      repairFalseDone、evolve_status complete，绝不向生产账写一行。
//   2) 唯一允许写入的是独立报告文件 data/evolve-pin-report.json（写后读回校验）。
//   3) 通过宿主 systemPrompt.context 通道在重启后自动激活（不需人工触发、不需新事件），
//      目标尚未落盘时保持 waiting，落盘当回合立即评估并注入结论。

import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { HOME } from './store.mjs'
import { consumptionEvidence, listTriggers, RESULTS_TSV, TRIGGER_FILE } from './evolve-darwin.mjs'

export const DEFAULT_PIN_REPORT = join(HOME, 'evolve-pin-report.json')
export const DEFAULT_TARGET_ID = 3

function sha256(p) {
  if (!existsSync(p)) return null
  return createHash('sha256').update(readFileSync(p)).digest('hex')
}

function check(name, pass, actual, expect) {
  return { name, status: pass ? 'PASS' : 'FAIL', actual, expect }
}

/** 纯只读评估：输入文件可注入，便于隔离测试；不修改任何生产数据。 */
export function evaluatePin(options = {}) {
  const targetId = Number(options.targetId ?? DEFAULT_TARGET_ID)
  const triggerFile = options.triggerFile || TRIGGER_FILE
  const resultsTsv = options.resultsTsv || RESULTS_TSV
  const before = { triggers: sha256(triggerFile), results: sha256(resultsTsv) }
  const rows = existsSync(triggerFile)
    ? readFileSync(triggerFile, 'utf8').split('\n').filter(Boolean).map((line) => { try { return JSON.parse(line) } catch { return null } }).filter(Boolean)
    : []
  const target = rows.find((r) => Number(r.id) === targetId)

  if (!target) {
    const report = {
      ok: true, pass: null, state: 'waiting', targetId,
      generatedAt: new Date().toISOString(),
      summary: `目标触发条 #${targetId} 尚未落盘，挂针已激活并等待。`,
      checks: [], target: null,
      noProductionWrite: { status: 'PASS', triggers: before.triggers === sha256(triggerFile), results: before.results === sha256(resultsTsv) },
    }
    return report
  }

  const checks = []
  const hasRunId = typeof target.run_id === 'string' && target.run_id.length > 0
  const suffix = `-#${targetId}`
  const uniqueRunId = hasRunId && target.run_id.endsWith(suffix)
    && rows.filter((r) => r.run_id === target.run_id).length === 1
  checks.push(check(
    'run_id 带 -#id 且全账唯一', uniqueRunId,
    hasRunId ? target.run_id : '(缺失)',
    `以 ${suffix} 结尾且不与其它触发条撞号`,
  ))

  checks.push(check(
    '触发条来源与字段', target.source === 'turn' && (target.status === 'pending' || target.status === 'done') && target.eval_mode === 'e0',
    { source: target.source, status: target.status, eval_mode: target.eval_mode, turns: target.turns },
    'source=turn, status=pending|done, eval_mode=e0',
  ))

  // 未消费时不得命中 #1/#2 旧行；若确实已消费，证据行必须含本次完整 run_id 或 #id token。
  const ev = consumptionEvidence(target)
  let evidencePass = true
  let evidenceDetail = '未消费，未误命中旧行'
  if (ev) {
    const note = String(ev.note || '')
    const hasOwn = (hasRunId && note.includes(target.run_id)) || new RegExp(`#${targetId}(?![0-9A-Za-z])`).test(note)
    evidencePass = Boolean(hasOwn)
    evidenceDetail = evidencePass ? `已真实消费：${ev.timestamp} ${ev.status}` : `误命中旧行：${ev.timestamp} ${note}`
  }
  checks.push(check('未消费时无假证据 / 消费时证据归属本条', evidencePass, evidenceDetail, 'evidence=null 或归属本条 run_id/#id'))

  // 合成探针（纯内存，不写盘）：验证分钟 epoch 时钟归一与 #id 数字边界。
  const fakeSince = { ...target, id: 990001, run_id: 'probe-nonexistent-run-id-zzz' }
  checks.push(check('时钟归一探针（旧行不被当新证据）', consumptionEvidence(fakeSince) === null,
    consumptionEvidence(fakeSince) ? '命中(异常)' : '未命中', 'null'))

  const fakeBoundary = { ...target, id: 20, timestamp: '2099-01-01T00:00:00.000Z', run_id: 'probe-no-such-token-20' }
  checks.push(check('#id 边界探针（#3 不命中 #20）', consumptionEvidence(fakeBoundary) === null,
    consumptionEvidence(fakeBoundary) ? '命中(异常)' : '未命中', 'null'))

  const after = { triggers: sha256(triggerFile), results: sha256(resultsTsv) }
  const noProductionWrite = before.triggers === after.triggers && before.results === after.results
  const pass = checks.every((c) => c.status === 'PASS') && noProductionWrite
  const failed = checks.filter((c) => c.status === 'FAIL').map((c) => c.name).join('、')

  return {
    ok: true,
    pass,
    state: pass ? 'pass' : 'fail',
    targetId,
    generatedAt: new Date().toISOString(),
    summary: pass
      ? `挂针验收 PASS：#${targetId} 的 run_id 带 -#${targetId}、来源完整、未消费时无假证据、时钟/边界探针通过，生产账零写入。`
      : `挂针验收 FAIL：#${targetId} 未通过 ${failed || '生产账只读校验'}，详见报告。`,
    checks,
    target: { id: target.id, status: target.status, source: target.source, run_id: target.run_id, turns: target.turns, timestamp: target.timestamp },
    noProductionWrite: { status: noProductionWrite ? 'PASS' : 'FAIL', triggers: before.triggers === after.triggers, results: before.results === after.results },
  }
}

/** 写独立报告并读回校验（唯一允许的写操作）。 */
export function writePinReport(report, reportPath = DEFAULT_PIN_REPORT) {
  const line = JSON.stringify(report, null, 2) + '\n'
  writeFileSync(reportPath, line, 'utf8')
  if (readFileSync(reportPath, 'utf8') !== line) throw new Error(`挂针报告写后读回不一致：${reportPath}`)
  return reportPath
}

/** 重启后由宿主 systemPrompt 通道自动激活；状态不变时不重复注入，节省 token。 */
export function createRebootPin(ctx, options = {}) {
  const targetId = Number(options.targetId ?? process.env.DSH_SELFMEM_PIN_TARGET ?? DEFAULT_TARGET_ID)
  const reportPath = options.reportPath || DEFAULT_PIN_REPORT
  let lastState = null

  function run() {
    const report = evaluatePin({ targetId })
    if (report.state !== lastState) {
      try { writePinReport(report, reportPath) } catch (err) { console.error('[dsh-selfmem] 挂针报告落盘失败:', String(err)) }
      lastState = report.state
    }
    return report
  }

  const pin = { run, reportPath, targetId }
  if (typeof ctx?.systemPrompt?.context === 'function') {
    try {
      ctx.effect(() => ctx.systemPrompt.context({
        name: 'selfmem:evolve-pin',
        order: 92,
        text: () => {
          try {
            const report = run()
            if (report.state === 'waiting') return ''
            return '\n\n📌【dsh-selfmem · 重启验收挂针】' + report.summary + ' 报告：' + reportPath.replace(/\\/g, '/')
          } catch { return '' }
        },
      }), 'dsh-selfmem: reboot pin')
    } catch (err) {
      console.error('[dsh-selfmem] 挂针注入注册跳过:', String(err))
    }
  }
  return pin
}
