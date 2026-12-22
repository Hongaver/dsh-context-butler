// DSH 上下文管家：核心单元测试（node --test）
// 运行：使用 DSH 自带运行时 node 运行本文件

import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { zstdCompressSync } from 'node:zlib'

import { decodeSessionBuffer, listSessionFiles, readSessionEvents, scanZstdFrames } from '../lib/sessions.js'
import { dateKeyOf, dayRangeMs, parseDateKey, shiftDateKey } from '../lib/time.js'
import { buildDigest, buildMemportText, extractUncheckedTodos } from '../lib/digest.js'
import { Butler } from '../lib/butler.js'
import { apply } from '../lib/index.js'

const TZ = 'Asia/Shanghai'

function ts(iso) {
  return Date.parse(iso)
}

function zstdLines(objs) {
  return Buffer.concat(objs.map((o) => zstdCompressSync(Buffer.from(JSON.stringify(o) + '\n', 'utf8'))))
}

function writeSession(root, slug, id, events) {
  const dir = path.join(root, slug, id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), zstdLines(events))
}

function fixtureEvents(id) {
  return [
    { type: 'session', version: 4, id, createdAt: ts('2026-12-22T15:00:00+08:00'), cwd: 'C:\\work\\demo' },
    { type: 'permission/preset', seq: 1, time: ts('2026-12-22T15:00:00+08:00') },
    { type: 'session/title', seq: 2, time: ts('2026-12-22T15:01:00+08:00'), data: { title: '测试日报会话' } },
    {
      type: 'user/message',
      seq: 3,
      time: ts('2026-12-22T15:02:00+08:00'),
      data: { role: 'user', id: 'u1', source: { kind: 'user', rpcId: 'r1' }, content: [{ type: 'text', text: '帮我看看测试结果' }] },
    },
    {
      type: 'assistant/message',
      seq: 4,
      time: ts('2026-12-22T15:05:00+08:00'),
      data: {
        turn: 1,
        step: 1,
        message: {
          role: 'assistant',
          content: [
            { type: 'reasoning', text: '内部推理不应出现' },
            { type: 'text', text: '看完了，结果正常。\n- [ ] 明天补充测试' },
          ],
        },
      },
    },
    { type: 'tool/call', seq: 5, time: ts('2026-12-22T15:06:00+08:00'), data: { turn: 1, step: 1, callId: 'c1', name: 'pwsh', arguments: '{}' } },
    {
      type: 'user/message',
      seq: 6,
      time: ts('2026-12-23T00:10:00+08:00'),
      data: { role: 'user', id: 'u2', source: { kind: 'user' }, content: [{ type: 'text', text: '第二天的消息' }] },
    },
  ]
}

test('时区工具：Asia/Shanghai 日期区间与日期键', () => {
  const [start, end] = dayRangeMs('2026-12-22', TZ)
  assert.equal(new Date(start).toISOString(), '2026-12-21T16:00:00.000Z')
  assert.equal(new Date(end).toISOString(), '2026-12-22T16:00:00.000Z')
  assert.equal(dateKeyOf(ts('2026-12-22T23:30:00+08:00'), TZ), '2026-12-22')
  assert.equal(dateKeyOf(ts('2026-12-22T23:30:00Z'), TZ), '2026-12-23')
  assert.equal(shiftDateKey('2026-12-22', -1), '2026-12-21')
  assert.throws(() => parseDateKey('2026-02-30'))
})

test('zstd 多帧：逐帧切分并解码全部事件', () => {
  const events = fixtureEvents('session-zstd')
  const buf = zstdLines(events)
  const frames = scanZstdFrames(buf)
  assert.equal(frames.length, events.length)
  const text = decodeSessionBuffer(buf)
  assert.equal(text.trim().split('\n').length, events.length)
  const first = JSON.parse(text.split('\n')[0])
  assert.equal(first.type, 'session')
})

test('会话文件定位与事件解析', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'butler-s1-'))
  try {
    writeSession(root, '--C-work-demo--', 'session-a', fixtureEvents('session-a'))
    const infos = listSessionFiles(root)
    assert.equal(infos.length, 1)
    assert.equal(infos[0].id, 'session-a')
    const parsed = readSessionEvents(infos[0].file)
    assert.equal(parsed.header.cwd, 'C:\\work\\demo')
    assert.equal(parsed.badLines, 0)
    assert.ok(parsed.events.length > 3)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('日报：只统计当日活动、跳过 reasoning、提取待办、生成记录', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'butler-s2-'))
  const data = mkdtempSync(path.join(tmpdir(), 'butler-d2-'))
  try {
    writeSession(root, '--C-work-demo--', 'session-a', fixtureEvents('session-a'))
    const b = new Butler({ config: { dataDir: data, sessionsDir: root, timezone: TZ, auto: false }, now: () => ts('2026-12-22T23:50:00+08:00') })
    const res = b.buildDigest('2026-12-22')
    assert.equal(res.stats.activeSessions, 1)
    assert.equal(res.stats.userMessages, 1)
    assert.equal(res.stats.assistantMessages, 1)
    assert.equal(res.stats.toolCalls, 1)
    assert.match(res.markdown, /测试日报会话/)
    assert.match(res.markdown, /帮我看看测试结果/)
    assert.ok(!res.markdown.includes('内部推理不应出现'))
    assert.ok(!res.markdown.includes('第二天的消息'))
    assert.equal(res.todos.length, 1)
    assert.equal(res.todos[0].text, '明天补充测试')
    assert.ok(res.records[0].content.length <= 600)
    assert.equal(res.records.length, 2)
    assert.ok(existsSync(b.digestPath('2026-12-22')))
    assert.equal(b.listTodos().items.length, 1)
    // 重复构建不重复加待办
    b.buildDigest('2026-12-22')
    assert.equal(b.listTodos().items.length, 1)
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(data, { recursive: true, force: true })
  }
})

test('检索：跨会话 AND 关键词命中用户与助手消息', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'butler-s3-'))
  const data = mkdtempSync(path.join(tmpdir(), 'butler-d3-'))
  try {
    writeSession(root, '--C-work-demo--', 'session-a', fixtureEvents('session-a'))
    const b = new Butler({ config: { dataDir: data, sessionsDir: root, timezone: TZ, auto: false }, now: () => ts('2026-12-22T23:50:00+08:00') })
    const hit = b.searchText('测试 结果')
    assert.ok(hit.hits.length >= 1)
    assert.match(hit.text, /session-a/)
    assert.equal(b.searchText('不存在的词').hits.length, 0)
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(data, { recursive: true, force: true })
  }
})

test('待办：添加去重、完成、重开、删除', () => {
  const data = mkdtempSync(path.join(tmpdir(), 'butler-d4-'))
  try {
    const b = new Butler({ config: { dataDir: data, timezone: TZ, auto: false } })
    const a = b.addTodo('写周报')
    assert.equal(a.created, true)
    const b2 = b.addTodo('  写周报 ')
    assert.equal(b2.created, false)
    assert.equal(b.listTodos().items.length, 1)
    b.completeTodo(a.item.id)
    assert.equal(b.listTodos().items.length, 0)
    assert.equal(b.listTodos({ includeDone: true }).items.length, 1)
    b.reopenTodo('写周报')
    assert.equal(b.listTodos().items.length, 1)
    b.removeTodo(a.item.id)
    assert.equal(b.listTodos({ includeDone: true }).items.length, 0)
  } finally {
    rmSync(data, { recursive: true, force: true })
  }
})

test('记忆包导出：JSON 与 MMF v1.1 .mem 通过官方解析器校验', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'butler-s5-'))
  const data = mkdtempSync(path.join(tmpdir(), 'butler-d5-'))
  try {
    writeSession(root, '--C-work-demo--', 'session-a', fixtureEvents('session-a'))
    const b = new Butler({ config: { dataDir: data, sessionsDir: root, timezone: TZ, auto: false }, now: () => ts('2026-12-22T23:50:00+08:00') })
    b.buildDigest('2026-12-22')
    b.addTodo('发布新版本')
    const res = b.exportMemory('2026-12-22')
    assert.ok(existsSync(res.jsonPath))
    assert.ok(existsSync(res.memPath))
    assert.equal(res.payload.source_id, 'dsh-context-butler')
    assert.ok(res.payload.records.some((r) => r.type === 'work_task'))
    const memText = readFileSync(res.memPath, 'utf8')
    assert.match(memText, /^#memport 1\.1/m)
    assert.match(memText, /^#count=\d+$/m)
    // 可选的交叉校验：若本机装了 dsh-prime-memory，用它的官方解析器验证 .mem 格式。
    // 可用环境变量 BUTLER_MEMPORT_FORMAT 指定 format.js 路径；找不到则跳过。
    const fmt = process.env.BUTLER_MEMPORT_FORMAT
      || path.join(homedir(), '.dsh', 'profiles', 'desktop', 'node_modules', 'dsh-prime-memory', 'dist', 'memport', 'format.js')
    if (existsSync(fmt)) {
      const mod = await import(pathToFileURL(fmt).href)
      const bundle = mod.parseBundle(memText)
      assert.deepEqual(bundle.errors, [])
      assert.equal(bundle.records.length, res.payload.records.length)
      assert.equal(bundle.declaredCount, res.payload.records.length)
      const first = bundle.records[0]
      assert.equal(first.typeFull, 'episodic')
      assert.ok(first.createdMs > 0)
      assert.ok(first.vfMs > 0)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(data, { recursive: true, force: true })
  }
})

test('插件入口：注册 4 个工具并可执行', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'butler-s6-'))
  const data = mkdtempSync(path.join(tmpdir(), 'butler-d6-'))
  try {
    writeSession(root, '--C-work-demo--', 'session-a', fixtureEvents('session-a'))
    const defs = []
    const ctx = {
      tools: { register(def) { defs.push(def) } },
      on() {},
    }
    apply(ctx, { dataDir: data, sessionsDir: root, timezone: TZ, auto: false })
    assert.deepEqual(defs.map((d) => d.name).sort(), ['butler_digest', 'butler_memory', 'butler_search', 'butler_todo'])
    const digest = defs.find((d) => d.name === 'butler_digest')
    const out = await digest.execute({ action: 'build', date: '2026-12-22' })
    assert.match(out, /已生成 2026-12-22 日报/)
    assert.match(out, /测试日报会话/)
    const render = digest.output.render({ action: 'build' }, out)
    assert.equal(render[0].type, 'text')
    assert.equal(render[0].text, out)
    const memTool = defs.find((d) => d.name === 'butler_memory')
    const memOut = await memTool.execute({ action: 'export', date: '2026-12-22' })
    assert.match(memOut, /已导出 2026-12-22 记忆包/)
    const search = defs.find((d) => d.name === 'butler_search')
    assert.match(await search.execute({ query: '测试结果' }), /session-a/)
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(data, { recursive: true, force: true })
  }
})
