// DSH 上下文管家：插件入口（注册模型工具 + 定时生成日报）

import { Butler, resolveConfig } from './butler.js'
import { clip } from './digest.js'
import { dateKeyOf, formatClock, formatDateTime, shiftDateKey } from './time.js'

export const name = 'dsh-context-butler'
export const inject = ['tools']

function textBlock(text) {
  return [{ type: 'text', text: String(text ?? '') }]
}

function makeTool({ name, description, parameters, run }) {
  return {
    name,
    description,
    parameters,
    output: {
      schema: { type: 'string' },
      render(_args, value) {
        return textBlock(value)
      },
    },
    async execute(args) {
      const a = args && typeof args === 'object' ? args : {}
      try {
        return await run(a)
      } catch (err) {
        return `上下文管家执行失败：${err?.message ?? err}`
      }
    },
  }
}

export function createTools(butler) {
  const tz = butler.tz

  const digestTool = makeTool({
    name: 'butler_digest',
    description:
      'DSH 上下文管家：按天汇总本机全部会话（用户消息、助手回复、工具调用、待办）。action=build 重新扫描并生成某天日报（写入 ~/.dsh/butler/digests/<日期>.md 与 .json）；action=show 读取日报，不存在则现场生成；action=list 列出已有日报。日期为 YYYY-MM-DD，默认今天。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['build', 'show', 'list'], description: 'build | show | list' },
        date: { type: 'string', description: 'YYYY-MM-DD，默认今天' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    async run(args) {
      if (args.action === 'list') {
        const rows = butler.listDigests()
        if (!rows.length) return '还没有任何日报。用 butler_digest { action: "build" } 生成今天的日报。'
        return (
          `已有日报 ${rows.length} 份：\n` +
          rows.map((r) => `- ${r.date} · ${(r.bytes / 1024).toFixed(1)} KB · ${formatDateTime(r.mtimeMs, tz)}`).join('\n')
        )
      }
      const dateKey = args.date ? String(args.date) : dateKeyOf(butler.now(), tz)
      if (args.action === 'build') {
        const res = butler.buildDigest(dateKey)
        const s = res.stats
        return [
          `已生成 ${dateKey} 日报：活跃会话 ${s.activeSessions} / 扫描会话文件 ${s.scannedFiles} 个 / 用户消息 ${s.userMessages} 条 / 助手回复 ${s.assistantMessages} 条 / 工具调用 ${s.toolCalls} 次 / 记忆记录 ${s.records} 条`,
          `文件：${res.path}`,
          '',
          clip(res.markdown, 8000),
        ].join('\n')
      }
      let md = butler.readDigest(dateKey)
      if (md === null) md = butler.buildDigest(dateKey).markdown
      return `日报 ${dateKey}（${butler.digestPath(dateKey)}）：\n\n` + clip(md, 8000)
    },
  })

  const searchTool = makeTool({
    name: 'butler_search',
    description:
      'DSH 上下文管家：在所有历史会话的用户/助手消息以及已生成的日报里按关键词全文检索。多个关键词用空格分隔，表示全部都要出现（AND）。返回日期时间、会话标题、角色与包含关键词的原文片段。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '检索关键词（空格分隔为 AND）' },
        limit: { type: 'integer', description: '最多返回条数，默认 8，最大 30' },
        scope: { type: 'string', enum: ['all', 'sessions', 'digests'], description: 'all | sessions | digests' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    async run(args) {
      const scope = ['all', 'sessions', 'digests'].includes(args.scope) ? args.scope : 'all'
      return butler.searchText(String(args.query ?? ''), {
        limit: Math.max(1, Math.min(30, Number(args.limit) || 8)),
        scope,
      }).text
    },
  })

  const todoTool = makeTool({
    name: 'butler_todo',
    description:
      'DSH 上下文管家：管理跨会话持久化的待办清单（存放在 ~/.dsh/butler/todos.json）。action=list 列出待办；add 添加（text 必填，自动去重）；done 完成（id 或 text）；reopen 重新打开；remove 删除。每天生成日报时，会自动把消息里的未勾选清单项 " - [ ] ..." 提取进待办。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'add', 'done', 'reopen', 'remove'], description: 'list | add | done | reopen | remove' },
        text: { type: 'string', description: 'add 时的待办内容；done/reopen/remove 时用于匹配' },
        id: { type: 'string', description: '待办 id（done/reopen/remove 用）' },
        includeDone: { type: 'boolean', description: 'list 时是否包含已完成项' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    async run(args) {
      const target = args.id ? String(args.id) : String(args.text ?? '')
      if (args.action === 'add') {
        const res = butler.addTodo(String(args.text ?? ''))
        return res.created
          ? `已添加待办 [${res.item.id}] ${res.item.text}`
          : `已有相同待办 [${res.item.id}] ${res.item.text}`
      }
      if (args.action === 'done') {
        const item = butler.completeTodo(target)
        return `已完成待办 [${item.id}] ${item.text}`
      }
      if (args.action === 'reopen') {
        const item = butler.reopenTodo(target)
        return `已重新打开待办 [${item.id}] ${item.text}`
      }
      if (args.action === 'remove') {
        const item = butler.removeTodo(target)
        return `已删除待办 [${item.id}] ${item.text}`
      }
      // list
      const { items } = butler.listTodos({ includeDone: args.includeDone === true })
      if (!items.length) return '待办清单为空。'
      return (
        `待办 ${items.length} 条：\n` +
        items
          .map(
            (t) =>
              `- [${t.done ? 'x' : ' '}] ${t.text}  (id=${t.id}${t.sourceDate ? ` · 来自 ${t.sourceDate}` : ''})`,
          )
          .join('\n')
      )
    },
  })

  const memoryTool = makeTool({
    name: 'butler_memory',
    description:
      'DSH 上下文管家：把某天日报（含未完成待办）导出为记忆库导入数据，与 dsh-prime-memory 的 memory_write/memory_import 兼容。action=export 写出 ~/.dsh/butler/exports/butler-<日期>.json 与 .mem（MMF v1.1）并返回 records 摘要；action=show 返回可直接传给 memory_write 的 JSON（source_id=dsh-context-butler，同一 source_id 幂等）；action=status 查看各日期导出情况。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['export', 'show', 'status'], description: 'export | show | status' },
        date: { type: 'string', description: 'YYYY-MM-DD，默认今天' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    async run(args) {
      if (args.action === 'status') {
        const st = butler.status()
        const exportsObj = st.exports
        const dates = Object.keys(exportsObj)
        if (!dates.length) return `还没有导出过记忆包。数据目录：${butler.root}`
        return (
          `记忆包导出 ${dates.length} 份：\n` +
          dates
            .sort()
            .reverse()
            .map((d) => `- ${d} · ${exportsObj[d].records} 条记录 · ${exportsObj[d].exportedAt}`)
            .join('\n')
        )
      }
      const dateKey = args.date ? String(args.date) : dateKeyOf(butler.now(), tz)
      if (args.action === 'export') {
        const res = butler.exportMemory(dateKey)
        const p = res.payload
        return [
          `已导出 ${dateKey} 记忆包：${p.records.length} 条记录（source_id=${p.source_id}，scene=${p.scene}）`,
          `JSON：${res.jsonPath}`,
          `MEM：${res.memPath}`,
          '',
          `入库方式：调用 memory_write（action="import"）或 memory_import，传入 source_id="${p.source_id}" 与上面 JSON 的 records 数组；同一 source_id 幂等，重复导入不会重复入库。`,
          '',
          '--- JSON（可直接作为 import 参数）---',
          JSON.stringify(p, null, 2),
        ].join('\n')
      }
      // show
      const payload = butler.readExport(dateKey)
      if (!payload) {
        const res = butler.exportMemory(dateKey)
        return [
          `尚未导出过 ${dateKey}，已自动导出：${res.payload.records.length} 条记录`,
          `JSON：${res.jsonPath}`,
          '',
          JSON.stringify(res.payload, null, 2),
        ].join('\n')
      }
      return JSON.stringify(payload, null, 2)
    },
  })

  return [digestTool, searchTool, todoTool, memoryTool]
}

export function apply(ctx, config = {}) {
  const cfg = resolveConfig(config)
  const butler = new Butler({ config: cfg })

  const defs = createTools(butler)
  for (const def of defs) {
    try {
      ctx.tools.register(def)
    } catch (err) {
      butler.log(`注册工具失败 ${def.name}: ${err?.stack ?? err}`)
    }
  }

  let timer = null
  let kick = null
  if (cfg.auto) {
    const tick = () => {
      try {
        const today = dateKeyOf(butler.now(), cfg.timezone)
        const yesterday = shiftDateKey(today, -1)
        if (cfg.catchUpYesterday && !butler.hasDigest(yesterday)) butler.buildDigest(yesterday)
        butler.buildDigest(today)
      } catch (err) {
        try {
          const st = butler._state()
          st.lastError = String(err?.message ?? err)
          butler._saveState(st)
        } catch {
          /* 状态写入失败也不能阻断定时器 */
        }
        butler.log(`自动日报失败: ${err?.stack ?? err}`)
      }
    }
    timer = setInterval(tick, Math.max(1, cfg.intervalMinutes) * 60_000)
    if (typeof timer.unref === 'function') timer.unref()
    kick = setTimeout(tick, 5000)
    if (typeof kick.unref === 'function') kick.unref()
  }

  if (typeof ctx.on === 'function') {
    ctx.on('dispose', () => {
      if (timer) clearInterval(timer)
      if (kick) clearTimeout(kick)
    })
  }
  butler.log(
    `插件已加载：auto=${cfg.auto} interval=${cfg.intervalMinutes}m tz=${cfg.timezone} sessions=${butler.sessionsRoot} data=${butler.root}`,
  )
  return { butler, tools: defs }
}
