# Agent Workbench

一个本地优先的个人研发任务看板与 Codex Agent 工作台：以任务看板为中心，打通任务管理、跨仓库 Codex 会话、Slack 自动扫描建卡与本地 SQLite 持久化。

## 核心特性

- **五列研发看板**：支持「已计划 / 进行中 / 待验收 / 阻塞中 / 已完成」五列结构，提供优先级排序、搜索筛选、列表/看板视图切换、归档与不可变事件时间线。
- **Codex App Server 原生集成**：
  - 直接复用本机 Codex CLI / App 已配置的端点与鉴权，动态探测可用模型、思考等级与 `$skill` 列表。
  - 支持右侧覆盖式抽屉会话（可自由拖拽调整宽度并记忆）、实时 SSE 流式展示 AI 思考与命令执行（默认折叠）、**引导模式（Steer / 强制打断）**、审批确认卡片与 GFM Markdown / 代码高亮渲染。
  - 会话列表支持置顶、归档、运行状态动画与回复未读提示。
- **跨仓库关键字索引 & Worktree 约束**：
  - 界面弱化项目概念，通过设置页维护轻量化「仓库关键字索引」。
  - 启动会话时自动按任务内容多选匹配关联仓库、计算共同父目录并注入上下文；通过内置提示词约束在修改代码前为对应仓库创建独立 Git Worktree。
- **Slack 增量扫描**：
  - 支持定时窗口与手动触发增量扫描，经过本地规则预筛选、敏感信息脱敏与去重后，自动推断优先级并直接写入看板「已计划」列。
- **本地优先与数据安全**：
  - 默认仅监听 `127.0.0.1`，数据存储在本地 SQLite（WAL 模式），支持一键原子备份与 SHA-256 校验恢复。
  - 支持三档操作批准策略（请求批准 / 帮我批准（工作区可写） / 自动批准（工作区沙箱）），默认安全模式。

## 技术栈

- **后端**：Node.js 22+（内置 `node:sqlite`）、TypeScript、Express 5、SSE
- **前端**：React 19、Vite 6、Lucide Icons、`react-markdown` + `remark-gfm` + `highlight.js`
- **Agent 集成**：Codex App Server (`codex app-server --stdio` JSON-RPC v2)
- **测试**：Vitest

## 环境要求

- Node.js `>= 22.0.0`
- Git（用于独立 Worktree 隔离）
- 可选：本机已安装并登录 [Codex CLI](https://github.com/openai/codex)（未连接时自动降级为本地模拟模式）

## 快速开始

```bash
# 1. 安装依赖
npm install

# 2. 开发模式（前端 5173 + 后端 4310）
npm run dev

# 3. 生产构建与启动（单端口访问 http://127.0.0.1:4310）
npm run build
npm start
```

打开浏览器访问 `http://127.0.0.1:4310` 即可使用。

## 常用脚本与 CLI

```bash
# 类型检查
npm run typecheck

# 运行测试套件
npm test

# 使用内置 CLI 管理任务与备份
npm run cli -- card list
npm run cli -- card create "修复登录回调幂等性" --priority P1 --status planned
npm run cli -- card move <CARD_ID> in_progress
npm run cli -- card history <CARD_ID>
npm run cli -- backup
npm run cli -- export
```

## 环境变量配置

| 变量名 | 默认值 | 说明 |
|---|---|---|
| `WORKBENCH_PORT` | `4310` | 服务监听端口 |
| `WORKBENCH_DATA_DIR` | `./data` | SQLite 数据库、附件与备份存储目录 |
| `WORKBENCH_ALLOWED_ROOTS` | 当前目录与数据目录 | 允许访问的仓库/导出根目录列表（路径分隔符分隔） |
| `WORKBENCH_TIMEZONE` | `Asia/Shanghai` | 界面时间显示与 Slack 扫描时区 |
| `WORKBENCH_ALLOW_LAN` | `false` | 是否允许局域网访问（开启时**必须**同时配置 `WORKBENCH_LAN_KEY`，否则拒绝访问） |
| `WORKBENCH_WEBHOOK_SECRET` | 空（默认关闭） | Webhook HMAC-SHA256 验签密钥（签名格式：`${source}.${timestamp}.${replayId}.${rawBody}`） |
| `WORKBENCH_CODEX_MOCK` | 未设置 | 设为 `1` 时强制启用 Codex 本地模拟模式 |

## 目录结构

```text
src/
├── shared/          # 领域类型、状态流转矩阵、自然语言意图解析与时间工具
├── server/
│   ├── db/          # SQLite WAL 连接、Schema 迁移与原子备份恢复
│   ├── services/    # 看板、卡片、Codex 适配、会话、Worktree、Slack、Webhook 服务
│   └── routes/      # REST API 与 SSE 实时事件流
├── cli/             # 命令行工具
└── web/             # React 前端（看板、任务详情、Codex 抽屉会话、设置页）
tests/               # Vitest 自动化测试套件
```

## License

MIT
