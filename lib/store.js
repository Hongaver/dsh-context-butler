// DSH 上下文管家：小型 JSON/文本落盘工具

import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'

export function ensureDir(dir) {
  mkdirSync(dir, { recursive: true })
}

export function readJson(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

export function readTextOptional(file) {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return null
  }
}

export function writeTextAtomic(file, text) {
  ensureDir(path.dirname(file))
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`
  writeFileSync(tmp, text, 'utf8')
  renameSync(tmp, file)
}

export function writeJsonAtomic(file, data) {
  writeTextAtomic(file, JSON.stringify(data, null, 2) + '\n')
}

export function normalizeKey(text) {
  return String(text ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
}

export function shortId(prefix, key) {
  return `${prefix}-${createHash('sha256').update(key, 'utf8').digest('hex').slice(0, 8)}`
}
