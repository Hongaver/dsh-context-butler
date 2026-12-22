// DSH 上下文管家：时区/日期工具（纯函数、零依赖）

const formatters = new Map()

function formatter(tz) {
  let f = formatters.get(tz)
  if (!f) {
    f = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    })
    formatters.set(tz, f)
  }
  return f
}

export const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/

export function isValidTimezone(tz) {
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: tz })
    return true
  } catch {
    return false
  }
}

function zonedParts(ms, tz) {
  const out = {}
  const parts = formatter(tz).formatToParts(new Date(ms))
  for (const p of parts) {
    if (p.type !== 'literal') out[p.type] = p.value
  }
  if (out.hour === '24') out.hour = '00'
  return out
}

export function parseDateKey(key) {
  if (typeof key !== 'string' || !DATE_KEY_RE.test(key)) {
    throw new Error(`日期格式应为 YYYY-MM-DD：${key}`)
  }
  const [y, m, d] = key.split('-').map(Number)
  const dt = new Date(Date.UTC(y, m - 1, d))
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) {
    throw new Error(`无效日期：${key}`)
  }
  return { y, m, d }
}

export function dateKeyOf(ms, tz) {
  const p = zonedParts(ms, tz)
  return `${p.year}-${p.month}-${p.day}`
}

export function formatDateTime(ms, tz) {
  const p = zonedParts(ms, tz)
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`
}

export function formatClock(ms, tz) {
  const p = zonedParts(ms, tz)
  return `${p.hour}:${p.minute}`
}

function offsetMinutesAt(utcMs, tz) {
  const p = zonedParts(utcMs, tz)
  const asUtc = Date.UTC(
    Number(p.year),
    Number(p.month) - 1,
    Number(p.day),
    Number(p.hour),
    Number(p.minute),
    Number(p.second),
  )
  return Math.round((asUtc - utcMs) / 60000)
}

export function startOfDayMs(key, tz) {
  const { y, m, d } = parseDateKey(key)
  const guess = Date.UTC(y, m - 1, d)
  let t = guess - offsetMinutesAt(guess, tz) * 60000
  for (let i = 0; i < 2; i++) {
    const nt = guess - offsetMinutesAt(t, tz) * 60000
    if (nt === t) break
    t = nt
  }
  return t
}

export function dayRangeMs(key, tz) {
  const [y, m, d] = key.split('-').map(Number)
  const next = new Date(Date.UTC(y, m - 1, d + 1))
  const nextKey = `${next.getUTCFullYear()}-${String(next.getUTCMonth() + 1).padStart(2, '0')}-${String(next.getUTCDate()).padStart(2, '0')}`
  return [startOfDayMs(key, tz), startOfDayMs(nextKey, tz)]
}

export function shiftDateKey(key, days) {
  const { y, m, d } = parseDateKey(key)
  const t = new Date(Date.UTC(y, m - 1, d + days))
  return `${t.getUTCFullYear()}-${String(t.getUTCMonth() + 1).padStart(2, '0')}-${String(t.getUTCDate()).padStart(2, '0')}`
}
