// DSH 上下文管家：日报模型构建、待办提取、memport 导出

import { createHash } from 'node:crypto'
import { dayRangeMs, formatClock, formatDateTime } from './time.js'
import { textOfMessageContent, titleOf } from './sessions.js'
import { normalizeKey } from './store.js'

export const MEMPORT_COLS = ['type', 'created', 'updated', 'vf', 'vt', 'st', 'cf', 'rw', 'tags', 'content']
export const MAX_RECORD_CHARS = 590

export function clip(text, max = 200) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (s.length <= max) return s
  if (max <= 1) return s.slice(0, max)
  return s.slice(0, max - 1).trimEnd() + '…'
}

export function extractUncheckedTodos(text) {
  const out = []
  const re = /^\s*[-*]\s*\[ \]\s+(.+?)\s*$/gm
  let m
  while ((m = re.exec(String(text ?? '')))) {
    const t = clip(m[1], 200)
    if (t && t.length >= 2) out.push(t)
  }
  return out
}

/** 汇总一个会话在指定时间区间内的活动 */
export function summarizeSession(parsed, info, range) {
  const users = []
  const assistants = []
  const toolCounts = Object.create(null)
  let firstActivityAt = Infinity
  let lastActivityAt = -Infinity
  for (const ev of parsed.events) {
    const t = typeof ev.time === 'number' ? ev.time : null
    if (t === null || t < range.startMs || t >= range.endMs) continue
    if (ev.type === 'user/message') {
      if (ev.data?.source?.kind !== 'user') continue
      const text = textOfMessageContent(ev.data?.content)
      if (!text) continue
      users.push({ time: t, text })
    } else if (ev.type === 'assistant/message') {
      const text = textOfMessageContent(ev.data?.message?.content)
      if (!text) continue
      assistants.push({ time: t, text })
    } else if (ev.type === 'tool/call') {
      const name = String(ev.data?.name ?? 'unknown')
      toolCounts[name] = (toolCounts[name] ?? 0) + 1
    } else {
      continue
    }
    if (t < firstActivityAt) firstActivityAt = t
    if (t > lastActivityAt) lastActivityAt = t
  }
  const active = users.length + assistants.length + Object.keys(toolCounts).length > 0
  const firstUser = users[0]?.text ?? ''
  const rawCreated = parsed.header?.createdAt
  let createdAtMs = typeof rawCreated === 'number' ? rawCreated : Date.parse(String(rawCreated ?? ''))
  if (!Number.isFinite(createdAtMs)) createdAtMs = info.mtimeMs
  const title = clip(titleOf(parsed) || firstUser || '未命名会话', 80)
  const cwd = typeof parsed.header?.cwd === 'string' ? parsed.header.cwd : ''
  return {
    id: info.id,
    file: info.file,
    title,
    cwd,
    createdAtMs,
    users,
    assistants,
    toolCounts,
    active,
    firstActivityAt: active ? firstActivityAt : 0,
    lastActivityAt: active ? lastActivityAt : 0,
  }
}

/** 为 dsh-prime-memory 的 memory_write/memory_import 生成 records */
export function buildDigestRecords({ dateKey, tz, sessions, generatedMs }) {
  const [startMs, endMs] = dayRangeMs(dateKey, tz)
  const iso = (ms) => new Date(ms).toISOString()
  const created = iso(generatedMs)
  const records = []
  const bits = []
  for (const s of sessions) {
    const ask = s.users.length ? clip(s.users[0].text, 110) : '（无用户输入）'
    const head = s.assistants.length ? clip(s.assistants[s.assistants.length - 1].text, 140) : ''
    const content = clip(
      `DSH 会话「${clip(s.title, 50)}」(${dateKey}) 用户：${ask}${head ? `；助手：${head}` : ''}`,
      MAX_RECORD_CHARS,
    )
    records.push({
      content,
      type: 'episodic',
      priority: 55,
      hall: 'work',
      persistence: 'p',
      valid_from: iso(startMs),
      valid_to: iso(endMs),
      created_at: created,
      updated_at: created,
      origin: 'dsh-context-butler',
      dedupe_key: `butler|session|${dateKey}|${s.id}`,
    })
    bits.push(`${clip(s.title, 40)}：${clip(ask, 60)}`)
  }
  const overview = clip(`DSH 上下文日报 ${dateKey}：活跃会话 ${sessions.length} 个。${bits.join('；')}`, MAX_RECORD_CHARS)
  records.unshift({
    content: overview,
    type: 'episodic',
    priority: 45,
    hall: 'work',
    persistence: 'p',
    valid_from: iso(startMs),
    valid_to: iso(endMs),
    created_at: created,
    updated_at: created,
    origin: 'dsh-context-butler',
    dedupe_key: `butler|day|${dateKey}`,
  })
  return records
}

export function buildDigest({ dateKey, tz, sessions, generatedMs, scannedFiles = 0, skippedBefore = 0, failed = 0 }) {
  const totalUser = sessions.reduce((a, s) => a + s.users.length, 0)
  const totalAssist = sessions.reduce((a, s) => a + s.assistants.length, 0)
  const totalTools = sessions.reduce(
    (a, s) => a + Object.values(s.toolCounts).reduce((x, y) => x + y, 0),
    0,
  )
  const lines = []
  lines.push(`# DSH 上下文日报 · ${dateKey}`)
  lines.push('')
  lines.push(
    `> 生成时间 ${formatDateTime(generatedMs, tz)}（${tz}）· 扫描 ${scannedFiles} 个会话文件 · 当日活跃会话 ${sessions.length} 个 · 用户消息 ${totalUser} 条 · 助手回复 ${totalAssist} 条 · 工具调用 ${totalTools} 次`,
  )
  lines.push('')
  lines.push('## 概览')
  if (!sessions.length) lines.push('- 当日没有活跃会话。')
  for (const s of sessions) {
    lines.push(`- **${s.title}** — ${s.users.length ? clip(s.users[0].text, 100) : '（无用户输入）'}`)
  }
  lines.push('')
  lines.push('## 会话明细')
  const todos = []
  const todoSeen = new Set()
  const pushTodo = (t, s, time) => {
    const k = normalizeKey(t)
    if (!k || todoSeen.has(k)) return
    todoSeen.add(k)
    todos.push({ text: t, sessionId: s.id, time })
  }
  if (!sessions.length) lines.push('（无）')
  sessions.forEach((s, idx) => {
    lines.push('')
    lines.push(`### ${idx + 1}. ${s.title}`)
    lines.push(
      `- 会话 \`${s.id}\` · 创建 ${formatDateTime(s.createdAtMs, tz)}` + (s.cwd ? ` · 目录 \`${s.cwd}\`` : ''),
    )
    if (s.users.length) {
      lines.push('- 用户消息：')
      for (const u of s.users.slice(0, 3)) lines.push(`  - [${formatClock(u.time, tz)}] ${clip(u.text, 240)}`)
      if (s.users.length > 3) lines.push(`  - …另有 ${s.users.length - 3} 条`)
    }
    if (s.assistants.length) {
      lines.push('- 助手回复：')
      for (const a of s.assistants.slice(-3)) lines.push(`  - [${formatClock(a.time, tz)}] ${clip(a.text, 240)}`)
      if (s.assistants.length > 3) lines.push(`  - …另有 ${s.assistants.length - 3} 条`)
    }
    const tools = Object.entries(s.toolCounts)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 6)
    if (tools.length) lines.push(`- 工具调用：${tools.map(([n, c]) => `${n}×${c}`).join('、')}`)
    for (const u of s.users) for (const t of extractUncheckedTodos(u.text)) pushTodo(t, s, u.time)
    for (const a of s.assistants) for (const t of extractUncheckedTodos(a.text)) pushTodo(t, s, a.time)
  })
  lines.push('')
  lines.push('## 当日提取待办')
  if (!todos.length) lines.push('（无）')
  for (const t of todos.slice(0, 40)) lines.push(`- [ ] ${t.text}`)
  lines.push('')

  const records = buildDigestRecords({ dateKey, tz, sessions, generatedMs })
  const stats = {
    activeSessions: sessions.length,
    userMessages: totalUser,
    assistantMessages: totalAssist,
    toolCalls: totalTools,
    records: records.length,
    scannedFiles,
    skippedBefore,
    failed,
  }
  return { markdown: lines.join('\n') + '\n', todos, records, stats }
}

export function escapeContent(s) {
  const CR = String.fromCharCode(13)
  const LF = String.fromCharCode(10)
  const BSL = String.fromCharCode(92)
  return String(s).split(BSL).join(BSL + BSL).split(CR + LF).join(LF).split(LF).join(BSL + 'n')
}

/** 生成 MMF v1.1 记忆包文本（与 dsh-prime-memory memport/format.js 对齐） */
export function buildMemportText(records, { dateKey = '' } = {}) {
  const flag = (b) => (b === true ? '1' : '0')
  const rows = records.map((r) => {
    const tags = ['source:dsh-context-butler', dateKey ? `date:${dateKey}` : ''].filter(Boolean).join(';')
    return [
      r.type,
      r.created_at,
      r.updated_at,
      r.valid_from || '-',
      r.valid_to || '-',
      r.persistence || '?',
      flag(r.conflict),
      flag(r.rewritten),
      tags,
      escapeContent(r.content),
    ].join('|')
  })
  const sha = createHash('sha256').update(rows.join('\n'), 'utf8').digest('hex').slice(0, 12)
  return ['#memport 1.1', '#cols=' + MEMPORT_COLS.join('|'), '#count=' + rows.length, '#sha256=' + sha, ...rows, ''].join(
    '\n',
  )
}
