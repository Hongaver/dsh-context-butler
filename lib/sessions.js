// DSH 上下文管家：会话文件定位、zstd 多帧解码、事件读取

import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { zstdDecompressSync } from 'node:zlib'

const ZSTD_MAGIC = 0xFD2FB528
const CANDIDATES = [
  'session.v4.jsonl.zstd',
  'session.v4.jsonl',
  'session.v3.jsonl.zstd',
  'session.v3.jsonl',
  'session.jsonl.zstd',
  'session.jsonl',
]

/**
 * 把 DSH 追加式 zstd 会话文件切成独立帧。
 * DSH 每次追加一条事件就追加一个独立的 zstd 帧；zlib.zstdDecompressSync
 * 只解第一帧，所以必须自己按帧边界切出来后逐帧解压。
 */
export function scanZstdFrames(buf) {
  if (!Buffer.isBuffer(buf)) throw new TypeError('scanZstdFrames 需要 Buffer')
  const frames = []
  let off = 0
  while (off < buf.length) {
    const start = off
    if (buf.length - off < 5) throw new Error(`zstd 帧头不完整（偏移 ${off}）`)
    if (buf.readUInt32LE(off) !== ZSTD_MAGIC) throw new Error(`zstd 魔数不符（偏移 ${off}）`)
    off += 4
    const desc = buf.readUInt8(off++)
    const fcsFlag = desc >>> 6
    const singleSegment = (desc & 0x20) !== 0
    const checksum = (desc & 0x04) !== 0
    const dictFlag = desc & 0x03
    const dictSize = dictFlag === 3 ? 4 : dictFlag
    const fcsSize = fcsFlag === 0 ? (singleSegment ? 1 : 0) : 1 << fcsFlag
    off += (singleSegment ? 0 : 1) + dictSize + fcsSize
    if (off > buf.length) throw new Error(`zstd 帧头截断（帧起点 ${start}）`)
    for (;;) {
      if (off + 3 > buf.length) throw new Error(`zstd 块头截断（偏移 ${off}）`)
      const bh = buf.readUIntLE(off, 3)
      off += 3
      const last = bh & 1
      const type = (bh >>> 1) & 3
      const size = bh >>> 3
      if (type === 3) throw new Error(`zstd 保留块类型（偏移 ${off - 3}）`)
      off += type === 1 ? 1 : size
      if (off > buf.length) throw new Error(`zstd 块数据截断（偏移 ${off}）`)
      if (last) break
    }
    if (checksum) {
      off += 4
      if (off > buf.length) throw new Error('zstd 校验和截断')
    }
    frames.push(buf.subarray(start, off))
  }
  return frames
}

export function decodeSessionBuffer(buf) {
  const frames = scanZstdFrames(buf)
  const parts = []
  for (const f of frames) parts.push(zstdDecompressSync(f))
  return Buffer.concat(parts).toString('utf8')
}

export function parseJsonlEvents(text) {
  const events = []
  let header = null
  let badLines = 0
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (!line) continue
    let j
    try {
      j = JSON.parse(line)
    } catch {
      badLines++
      continue
    }
    if (j && j.type === 'session') {
      header = j
      continue
    }
    if (!j || typeof j !== 'object') {
      badLines++
      continue
    }
    events.push(j)
  }
  return { header, events, badLines }
}

export function readSessionEvents(file) {
  if (file.endsWith('.zstd')) {
    return parseJsonlEvents(decodeSessionBuffer(readFileSync(file)))
  }
  return parseJsonlEvents(readFileSync(file, 'utf8'))
}

export function listSessionFiles(sessionsRoot) {
  const sessions = []
  let slugs = []
  try {
    slugs = readdirSync(sessionsRoot, { withFileTypes: true })
  } catch {
    return sessions
  }
  for (const slug of slugs) {
    if (!slug.isDirectory()) continue
    const slugDir = path.join(sessionsRoot, slug.name)
    let dirs = []
    try {
      dirs = readdirSync(slugDir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const sj of dirs) {
      if (!sj.isDirectory()) continue
      const dir = path.join(slugDir, sj.name)
      for (const name of CANDIDATES) {
        const file = path.join(dir, name)
        try {
          const st = statSync(file)
          if (st.isFile()) {
            sessions.push({ id: sj.name, slug: slug.name, dir, file, size: st.size, mtimeMs: st.mtimeMs })
            break
          }
        } catch {
          /* 候选文件名不存在，试下一个 */
        }
      }
    }
  }
  sessions.sort((a, b) => b.mtimeMs - a.mtimeMs)
  return sessions
}

export function textOfMessageContent(content) {
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n').trim()
}

export function titleOf(parsed) {
  let title = ''
  for (const ev of parsed.events) {
    if (ev.type === 'session/title') {
      const t = ev.data?.title ?? ev.title
      if (typeof t === 'string' && t.trim()) title = t.trim()
    }
  }
  if (!title && typeof parsed.header?.title === 'string') title = parsed.header.title.trim()
  return title
}
