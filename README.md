# dsh-context-butler · DSH 上下文管家

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

跨会话全量检索 + 按天上下文日报 + 跨会话待办清单 + 与 `dsh-prime-memory` 兼容的记忆包导出。

> 记忆库（prime-memory）负责长期语义记忆、画像与召回；上下文管家负责每日原文沉淀、待办与原始会话检索，两者互补。

## 功能

- **日报**：按天（默认 Asia/Shanghai）汇总本机 DSH 全部会话：用户消息、助手回复、工具调用统计，自动提取消息中的 `- [ ] ...` 清单项进待办。写入 `~/.dsh/butler/digests/<日期>.md` 与 `.json`。
- **检索**：在所有历史会话的用户/助手消息（以及已有日报）里全文检索，多关键词空格分隔为 AND，返回时间、会话标题、角色与原文片段。
- **待办**：跨会话持久化在 `~/.dsh/butler/todos.json`，支持 add/list/done/reopen/remove，自动去重。
- **记忆包导出**：把某天日报记录 + 未完成待办导出为 JSON 与 MMF v1.1 `.mem`，字段与 `dsh-prime-memory` 的 `memory_write (action="import")` / `memory_import` 对齐；`source_id=dsh-context-butler`，同一 source_id 幂等。
- **定时任务**：插件加载后每 10 分钟刷新当天日报，启动时补齐昨天的日报。

## 模型可调用的工具

| 工具 | 作用 |
|---|---|
| `butler_digest` | `build` / `show` / `list` 日报 |
| `butler_search` | 跨会话全文检索（AND 关键词，返回片段） |
| `butler_todo` | 待办 list / add / done / reopen / remove |
| `butler_memory` | `export` / `show` 记忆导入 JSON（含 `.mem` 文件）/ `status` |

## 数据目录

默认 `~/.dsh/butler/`（Windows 下即 `C:\Users\<你>\.dsh\butler\`）：

```
butler/
  digests/2026-12-22.md      # 日报 Markdown
  digests/2026-12-22.json    # 日报结构化数据（统计、待办、记忆 records）
  exports/butler-2026-12-22.json   # 记忆导入 payload
  exports/butler-2026-12-22.mem    # MMF v1.1 记忆包
  todos.json                 # 跨会话待办
  state.json                 # 运行状态（最近构建、导出、lastError）
  log.txt                    # 插件日志
```

## 配置

在 profile 的 `cordis.patch.yml` 顶层覆盖：

```yaml
- id: context-butler
  name: dsh-context-butler
  config:
    timezone: Asia/Shanghai
    auto: true
    intervalMinutes: 10
    catchUpYesterday: true
```

其他可选键：`dataDir`（默认 `~/.dsh/butler`）、`sessionsDir`（默认 `~/.dsh/sessions`）、`dshHome`。

## 安装

### 通过 DSH 插件管理器（推荐）

在插件管理器里输入：

```
github:Hongaver/dsh-context-butler
```

或完整地址 `https://github.com/Hongaver/dsh-context-butler`。DSH 的插件安装规范支持 git shorthand、仓库 URL 与本地绝对路径。
按 git 来源安装需要本机 PATH 中有可用的 `git`。

### 手动安装

1. 克隆仓库到任意目录：`git clone https://github.com/Hongaver/dsh-context-butler.git`。
2. 在 DSH profile 的 `package.json` 里：
   - `dependencies` 加 `"dsh-context-butler": "link:<本地绝对路径>"`（Windows 路径用 `/`，如 `link:D:/dsh-plugins/dsh-context-butler`）；
   - `dsh.profile.bundles` 末尾加 `"dsh-context-butler"`。
   profile 目录通常在 `~/.dsh/profiles/desktop/`（以本机安装为准）。
3. 在 profile 目录执行 DSH 自带运行时里的 pnpm 安装（或重启 DSH 由插件管理器完成），例如：
   `node <DSH 运行时>/node/bin/node.exe <DSH 运行时>/dependencies/pnpm/bin/pnpm.cjs install`。
4. 刷新或重启 DSH；新会话中应能看到 `butler_*` 工具。

## 依赖

零运行时依赖（只用 Node 内置模块：`node:fs`、`node:path`、`node:zlib`、`node:crypto`、`node:os`）。
要求 Node ≥ 22.15（需要 `zlib.zstdDecompressSync`），DSH 自带运行时满足。

## 测试

```
node --test test/core.test.mjs
```

测试覆盖：时区与日期区间、zstd 多帧解码、会话定位、日报构建与待办提取、检索、待办 CRUD、`.mem` 官方解析器校验、插件入口四工具注册与执行。

## 与 dsh-prime-memory 配合

- `butler_memory action=export date=YYYY-MM-DD` 产出 JSON 与 `.mem`；
- 在会话中让模型调用 `memory_write(action="import", records=<payload.records>, source_id="dsh-context-butler")`；
- 同一 `source_id` 重复导入幂等；记录类型为 `episodic` / `work_task`，场景 `上下文管家`。

## 已知限制

- 会话扫描上限 300 个（按文件修改时间倒序）；更久远的日期请先确认目标会话在最近 300 个文件内。
- 日报基于会话文件片段生成，长回复只取每会话最近 3 条、每条 240 字；完整内容可用 `butler_search` 或 `.json` 导出查看。
- 记忆入库依赖模型在会话中调用 `memory_write`；`.mem` 也可作为 prime-memory 外部来源扫描（memport）导入。

## License

[MIT](LICENSE) © 2026 Hongaver
