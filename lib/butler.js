// DSH 上下文管家：核心服务（日报 / 搜索 / 待办 / 记忆包导出）

import { appendFileSync, existsSync, readdirSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { dayRangeMs, dateKeyOf, formatClock, isValidTimezone, parseDateKey } from './time.js'
import { listSessionFiles, readSessionEvents, textOfMessageContent, titleOf } from './sessions.js'
import { buildDigest, buildMemportText, clip, summarizeSession } from './digest.js'
import {
  ensureDir,
  normalizeKey,
  readJson,
  readTextOptional,
  shortId,
  writeJsonAtomic,
  writeTextAtomic,
} from './store.js'

export const DEFAULT_CONFIG = {
  timezone: 'Asia/Shanghai',
  auto: true,
  intervalMinutes: 10,
  dataDir: '',
  sessionsDir: '',
  dshHome: '',
  catchUpYesterday: true,
}

export function resolveConfig(raw) {
  const cfg = { ...DEFAULT_CONFIG }
  if (raw && typeof raw === 'object') {
    for (const k of Object.keys(DEFAULT_CONFIG)) {
      if (raw[k] !== undefined && raw[k] !== null) cfg[k] = raw[k]
    }
  }
  if (!isValidTimezone(cfg.timezone)) cfg.timezone = DEFAULT_CONFIG.timezone
  cfg.intervalMinutes = Math.min(1440, Math.max(1, Number(cfg.intervalMinutes) || DEFAULT_CONFIG.intervalMinutes))
  cfg.auto = cfg.auto !== false
  cfg.catchUpYesterday = cfg.catchUpYesterday !== false
  return cfg
}

function snippetOf(text, terms, before = 40, after = 130) {
  const flat = String(text).replace(/\s+/g, ' ').trim()
  const lower = flat.toLowerCase()
  let idx = -1
  for (const t of terms) {
    const i = lower.indexOf(t)
    if (i !== -1 && (idx === -1 || i < idx)) idx = i
  }
  if (idx === -1) return clip(flat, before + after)
  const start = Math.max(0, idx - before)
  const end = Math.min(flat.length, idx + after)
  return (start > 0 ? '…' : '') + flat.slice(start, end) + (end < flat.length ? '…' : '')
}

export class Butler {
  constructor({ config = {}, homeDir = os.homedir(), now = () => Date.now() } = {}) {
    this.config = resolveConfig(config)
    this.homeDir = homeDir
    this.now = now
    this.tz = this.config.timezone
    this.dshHome = this.config.dshHome
      ? path.resolve(this.config.dshHome)
      : process.env.DSH_HOME
        ? path.resolve(process.env.DSH_HOME)
        : path.join(homeDir, '.dsh')
    this.root = this.config.dataDir ? path.resolve(this.config.dataDir) : path.join(this.dshHome, 'butler')
    this.sessionsRoot = this.config.sessionsDir
      ? path.resolve(this.config.sessionsDir)
      : path.join(this.dshHome, 'sessions')
    this.digestsDir = path.join(this.root, 'digests')
    this.exportsDir = path.join(this.root, 'exports')
    this.stateFile = path.join(this.root, 'state.json')
    this.todosFile = path.join(this.root, 'todos.json')
    this.logFile = path.join(this.root, 'log.txt')
    this._cache = new Map()
    ensureDir(this.root)
    ensureDir(this.digestsDir)
    ensureDir(this.exportsDir)
  }

  log(line) {
    try {
      appendFileSync(this.logFile, `[${new Date(this.now()).toISOString()}] ${line}\n`, 'utf8')
    } catch {
      /* 日志写入失败不影响主流程 */
    }
  }

  // ---------- 日报 ----------

  digestPath(dateKey) {
    parseDateKey(dateKey)
    return path.join(this.digestsDir, `${dateKey}.md`)
  }

  digestDataPath(dateKey) {
    parseDateKey(dateKey)
    return path.join(this.digestsDir, `${dateKey}.json`)
  }

  hasDigest(dateKey) {
    return existsSync(this.digestPath(dateKey))
  }

  readDigest(dateKey) {
    return readTextOptional(this.digestPath(dateKey))
  }

  readDigestData(dateKey) {
    return readJson(this.digestDataPath(dateKey), null)
  }

  listDigests() {
    const out = []
    let files = []
    try {
      files = readdirSync(this.digestsDir)
    } catch {
      return out
    }
    for (const f of files) {
      if (!f.endsWith('.md')) continue
      try {
        const st = statSync(path.join(this.digestsDir, f))
        out.push({ date: f.slice(0, -3), bytes: st.size, mtimeMs: st.mtimeMs })
      } catch {
        /* 文件刚被替换，跳过 */
      }
    }
    out.sort((a, b) => (a.date < b.date ? 1 : -1))
    return out
  }

  _state() {
    const st = readJson(this.stateFile, { version: 1, digests: {}, exports: {}, lastError: null })
    if (!st.digests) st.digests = {}
    if (!st.exports) st.exports = {}
    return st
  }

  _saveState(st) {
    st.updatedAt = new Date(this.now()).toISOString()
    writeJsonAtomic(this.stateFile, st)
  }

  _loadSession(info) {
    const key = info.file
    const hit = this._cache.get(key)
    if (hit && hit.mtimeMs === info.mtimeMs && hit.size === info.size) return hit.parsed
    const parsed = readSessionEvents(info.file)
    this._cache.delete(key)
    this._cache.set(key, { mtimeMs: info.mtimeMs, size: info.size, parsed })
    while (this._cache.size > 500) {
      const first = this._cache.keys().next().value
      this._cache.delete(first)
    }
    return parsed
  }

  buildDigest(dateKey) {
    parseDateKey(dateKey)
    const [startMs, endMs] = dayRangeMs(dateKey, this.tz)
    const range = { startMs, endMs }
    const infos = listSessionFiles(this.sessionsRoot)
    const sessions = []
    let skippedBefore = 0
    let failed = 0
    for (const info of infos) {
      if (info.mtimeMs < range.startMs) {
        skippedBefore++
        continue
      }
      let parsed
      try {
        parsed = this._loadSession(info)
      } catch (err) {
        failed++
        this.log(`会话解码失败 ${info.id}: ${err?.message ?? err}`)
        continue
      }
      const s = summarizeSession(parsed, info, range)
      if (s.active) sessions.push(s)
    }
    sessions.sort((a, b) => (a.firstActivityAt || 0) - (b.firstActivityAt || 0))
    const generatedMs = this.now()
    const model = buildDigest({
      dateKey,
      tz: this.tz,
      sessions,
      generatedMs,
      scannedFiles: infos.length,
      skippedBefore,
      failed,
    })
    writeTextAtomic(this.digestPath(dateKey), model.markdown)
    writeJsonAtomic(this.digestDataPath(dateKey), {
      date: dateKey,
      generatedAt: new Date(generatedMs).toISOString(),
      timezone: this.tz,
      stats: model.stats,
      todos: model.todos,
      records: model.records,
    })
    const synced = this.syncTodos(model.todos, dateKey, generatedMs)
    const st = this._state()
    st.digests[dateKey] = {
      builtAt: new Date(generatedMs).toISOString(),
      ...model.stats,
      todos: model.todos.length,
    }
    st.lastError = null
    this._saveState(st)
    return {
      dateKey,
      path: this.digestPath(dateKey),
      markdown: model.markdown,
      records: model.records,
      stats: model.stats,
      todos: model.todos,
      syncedTodos: synced,
    }
  }

  // ---------- 待办 ----------

  _todos() {
    const d = readJson(this.todosFile, { version: 1, items: [] })
    if (!Array.isArray(d.items)) d.items = []
    return d
  }

  _saveTodos(d) {
    writeJsonAtomic(this.todosFile, d)
  }

  listTodos({ includeDone = false } = {}) {
    const d = this._todos()
    const items = d.items
      .filter((t) => includeDone || !t.done)
      .slice()
      .sort((a, b) => {
        if (a.done !== b.done) return a.done ? 1 : -1
        return String(a.createdAt).localeCompare(String(b.createdAt))
      })
    return { items }
  }

  addTodo(text, meta = {}) {
    const raw = clip(text, 500)
    const key = normalizeKey(raw)
    if (key.length < 2) throw new Error('待办内容太短')
    const d = this._todos()
    const existing = d.items.find((t) => !t.done && normalizeKey(t.text) === key)
    if (existing) return { item: existing, created: false }
    const item = {
      id: shortId('td', key),
      text: raw,
      done: false,
      createdAt: new Date(this.now()).toISOString(),
      sourceDate: meta.sourceDate ?? null,
      sourceSession: meta.sourceSession ?? null,
    }
    d.items.push(item)
    if (d.items.length > 500) d.items.splice(0, d.items.length - 500)
    this._saveTodos(d)
    return { item, created: true }
  }

  syncTodos(todos, dateKey, generatedMs = this.now()) {
    const d = this._todos()
    const keys = new Set(d.items.map((t) => normalizeKey(t.text)))
    let added = 0
    for (const t of todos ?? []) {
      const key = normalizeKey(t.text)
      if (key.length < 2 || keys.has(key)) continue
      d.items.push({
        id: shortId('td', key),
        text: clip(t.text, 500),
        done: false,
        createdAt: new Date(generatedMs).toISOString(),
        sourceDate: dateKey ?? null,
        sourceSession: t.sessionId ?? null,
      })
      keys.add(key)
      added++
      if (d.items.length >= 500) break
    }
    if (added) this._saveTodos(d)
    return added
  }

  _findTodo(d, query) {
    const q = String(query ?? '').trim()
    if (!q) return null
    let item = d.items.find((t) => t.id === q)
    if (item) return item
    const key = normalizeKey(q)
    item = d.items.find((t) => normalizeKey(t.text) === key)
    if (item) return item
    const partial = d.items.filter((t) => normalizeKey(t.text).includes(key))
    return partial.length === 1 ? partial[0] : null
  }

  completeTodo(query) {
    const d = this._todos()
    const item = this._findTodo(d, query)
    if (!item) throw new Error(`未找到待办：${query}`)
    item.done = true
    item.doneAt = new Date(this.now()).toISOString()
    this._saveTodos(d)
    return item
  }

  reopenTodo(query) {
    const d = this._todos()
    const item = this._findTodo(d, query)
    if (!item) throw new Error(`未找到待办：${query}`)
    item.done = false
    delete item.doneAt
    this._saveTodos(d)
    return item
  }

  removeTodo(query) {
    const d = this._todos()
    const item = this._findTodo(d, query)
    if (!item) throw new Error(`未找到待办：${query}`)
    d.items = d.items.filter((t) => t !== item)
    this._saveTodos(d)
    return item
  }

  // ---------- 全文检索 ----------

  searchText(query, { limit = 8, scope = 'all' } = {}) {
    const terms = String(query ?? '')
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean)
    if (!terms.length) return { text: '查询词为空。', hits: [], scanned: 0 }
    const maxHits = Math.max(1, Math.min(50, Number(limit) || 8))
    const hits = []
    let scanned = 0
    if (scope === 'all' || scope === 'sessions') {
      const infos = listSessionFiles(this.sessionsRoot).slice(0, 300)
      for (const info of infos) {
        scanned++
        let parsed
        try {
          parsed = this._loadSession(info)
        } catch {
          continue
        }
        const title = titleOf(parsed) || '未命名会话'
        for (const ev of parsed.events) {
          let role = ''
          let text = ''
          if (ev.type === 'user/message' && ev.data?.source?.kind === 'user') {
            role = 'user'
            text = textOfMessageContent(ev.data?.content)
          } else if (ev.type === 'assistant/message') {
            role = 'assistant'
            text = textOfMessageContent(ev.data?.message?.content)
          } else {
            continue
          }
          if (!text) continue
          const lower = text.toLowerCase()
          if (!terms.every((t) => lower.includes(t))) continue
          const tMs = typeof ev.time === 'number' ? ev.time : 0
          hits.push({
            kind: 'session',
            timeMs: tMs,
            date: tMs ? dateKeyOf(tMs, this.tz) : '',
            title,
            role,
            sessionId: info.id,
            snippet: snippetOf(text, terms),
          })
          if (hits.length >= maxHits * 4) break
        }
        if (hits.length >= maxHits * 4) break
      }
    }
    if (scope === 'all' || scope === 'digests') {
      let mdFiles = []
      try {
        mdFiles = readdirSync(this.digestsDir)
          .filter((f) => f.endsWith('.md'))
          .sort()
          .reverse()
          .slice(0, 30)
      } catch {
        /* 目录不可读则跳过日报检索 */
      }
      for (const f of mdFiles) {
        const text = readTextOptional(path.join(this.digestsDir, f)) ?? ''
        for (const line of text.split('\n')) {
          const lower = line.toLowerCase()
          if (!line.trim() || !terms.every((t) => lower.includes(t))) continue
          hits.push({
            kind: 'digest',
            timeMs: 0,
            date: f.slice(0, -3),
            title: '日报',
            role: 'digest',
            sessionId: '',
            snippet: clip(line, 220),
          })
          if (hits.length >= maxHits * 4) break
        }
      }
    }
    hits.sort((a, b) => b.timeMs - a.timeMs)
    const top = hits.slice(0, maxHits)
    const lines = [`检索「${query}」：扫描 ${scanned} 个会话 / 命中 ${top.length} 条（上限 ${maxHits}）`]
    top.forEach((h, i) => {
      const label =
        h.kind === 'digest'
          ? `日报 ${h.date}`
          : `${h.date} ${formatClock(h.timeMs, this.tz)} · 会话「${clip(h.title, 30)}」· ${h.role === 'user' ? '用户' : '助手'}`
      lines.push(`${i + 1}. [${label}]`)
      lines.push(`   ${h.snippet}`)
      if (h.sessionId) lines.push(`   session=${h.sessionId}`)
    })
    if (!top.length) lines.push('没有命中。可以换个关键词，或减少关键词个数（空格分隔表示全部都要出现）。')
    return { text: lines.join('\n'), hits: top, scanned }
  }

  // ---------- 记忆包导出 ----------

  exportMemory(dateKey) {
    parseDateKey(dateKey)
    let recordsBase
    let data = this.readDigestData(dateKey)
    if (data && Array.isArray(data.records)) {
      recordsBase = data.records
    } else {
      const built = this.buildDigest(dateKey)
      recordsBase = built.records
    }
    const records = recordsBase.map((r) => ({ ...r }))
    const created = new Date(this.now()).toISOString()
    for (const t of this.listTodos().items.filter((x) => !x.done).slice(0, 30)) {
      records.push({
        content: clip(`待办：${t.text}`, 500),
        type: 'work_task',
        priority: 60,
        hall: 'work',
        persistence: 'o',
        valid_from: t.createdAt || created,
        created_at: t.createdAt || created,
        updated_at: created,
        origin: 'dsh-context-butler',
        dedupe_key: `butler|todo|${t.id}`,
      })
    }
    const payload = {
      source_id: 'dsh-context-butler',
      scene: '上下文管家',
      date: dateKey,
      exported_at: created,
      records,
    }
    const jsonPath = path.join(this.exportsDir, `butler-${dateKey}.json`)
    const memPath = path.join(this.exportsDir, `butler-${dateKey}.mem`)
    writeTextAtomic(jsonPath, JSON.stringify(payload, null, 2) + '\n')
    writeTextAtomic(memPath, buildMemportText(records, { dateKey }))
    const st = this._state()
    st.exports[dateKey] = { exportedAt: created, records: records.length, jsonPath, memPath }
    this._saveState(st)
    return { payload, jsonPath, memPath }
  }

  readExport(dateKey) {
    return readJson(path.join(this.exportsDir, `butler-${dateKey}.json`), null)
  }

  status() {
    const st = this._state()
    const digests = this.listDigests()
    return {
      root: this.root,
      sessionsRoot: this.sessionsRoot,
      timezone: this.tz,
      auto: this.config.auto,
      intervalMinutes: this.config.intervalMinutes,
      digests: digests.map((d) => d.date),
      openTodos: this.listTodos().items.length,
      exports: st.exports ?? {},
      lastError: st.lastError ?? null,
      scheduler: this.config.auto ? `every ${this.config.intervalMinutes}m` : 'off',
    }
  }
}
