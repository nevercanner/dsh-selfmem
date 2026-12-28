// 三个账本共用的读写。都是 JSONL —— 一行一条，坏了只坏一行，不会整本打不开。
import { readFileSync, writeFileSync, existsSync, appendFileSync, mkdirSync, copyFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// 落点：插件包内 data/（DSH_SELFMEM_DATA_DIR 可覆盖），不写 ~/.dsh——宿主进程持有
// ~/.dsh/self-note.jsonl 句柄时外部写入会 EPERM（2026-12-28 实证）。
// 首次使用把 ~/.dsh 下旧账一次性搬进新落点，之后统一只读写新落点。
export const PKG_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
export const HOME = process.env.DSH_SELFMEM_DATA_DIR || join(PKG_ROOT, 'data')
export const LEGACY_HOME = process.env.DSH_HOME || join(homedir(), '.dsh')

/** 旧账一次性迁移：只在目标不存在时整文件复制并读回校验，绝不覆盖已有新账或重复追加；
 *  目标已有账本时只做行数比对提示，交人工核对。 */
function migrateLegacy(name) {
  if (HOME === LEGACY_HOME) return
  const src = join(LEGACY_HOME, `${name}.jsonl`)
  if (!existsSync(src)) return
  const dst = pathOf(name)
  if (!existsSync(dst)) {
    mkdirSync(HOME, { recursive: true })
    copyFileSync(src, dst)
    if (readFileSync(dst, 'utf8') !== readFileSync(src, 'utf8')) {
      throw new Error(`旧账迁移校验失败：${dst} 与 ${src} 不一致`)
    }
    return
  }
  try {
    const srcLines = readFileSync(src, 'utf8').split('\n').filter(Boolean).length
    const dstLines = readFileSync(dst, 'utf8').split('\n').filter(Boolean).length
    if (dstLines < srcLines) {
      console.warn(`[dsh-selfmem] ${name} 新落点(${dstLines}行)少于旧账(${srcLines}行)，未自动合并以免重复追加；请人工核对`)
    }
  } catch {}
}

/** 写后读回：校验最后一行确实是刚写入的那条，防静默落空/截断。 */
function verifyLastLine(p, line) {
  const actual = readFileSync(p, 'utf8').split('\n').filter(Boolean).at(-1)
  if (actual !== line) throw new Error(`写入校验失败：${p} 读回与写入不一致`)
}

export function pathOf(name) {
  return join(HOME, `${name}.jsonl`)
}

/** 写入校验：只收字符串。String(obj) 会静默变成 "[object Object]"——
 *  旧版调用方传错参数（writeNote({text:...})）就写出一整本坏账，写入前必须拦。
 *  返回 { ok:false, error } 或 { ok:true, clean }。 */
export function requireText(v, what) {
  if (typeof v !== 'string' || !v.trim()) return { ok: false, error: what + ' 必须是非空字符串' }
  return { ok: true, clean: v.trim() }
}

export function load(name) {
  migrateLegacy(name)
  const p = pathOf(name)
  if (!existsSync(p)) return []
  return readFileSync(p, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line)
      } catch {
        return null
      }
    })
    .filter(Boolean)
}

export function append(name, row) {
  migrateLegacy(name)
  mkdirSync(HOME, { recursive: true })
  const p = pathOf(name)
  const line = JSON.stringify(row)
  appendFileSync(p, line + '\n')
  verifyLastLine(p, line)
}

export function saveAll(name, rows) {
  migrateLegacy(name)
  mkdirSync(HOME, { recursive: true })
  const p = pathOf(name)
  const payload = rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : '')
  writeFileSync(p, payload)
  if (readFileSync(p, 'utf8') !== payload) throw new Error(`写入校验失败：${p} 读回与写入不一致`)
}

export function nextId(rows) {
  return rows.reduce((m, r) => Math.max(m, Number(r.id) || 0), 0) + 1
}

export function ago(ms) {
  if (ms < 90_000) return '刚刚'
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)} 分钟前`
  if (ms < 86_400_000) return `${Math.round(ms / 3_600_000)} 小时前`
  return `${Math.round(ms / 86_400_000)} 天前`
}
