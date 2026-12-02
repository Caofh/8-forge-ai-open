# 8-forge-ai

[English](./README.md)

**8-forge-ai** 是一款本地优先的桌面 AI Agent 工作台。接入 OpenAI 兼容或 Anthropic 接口，在项目目录中执行工具调用，会话、Skill 与日志均保存在本机。

技术栈：**Electron + Vue 3 + Vite + TypeScript**。

**官网地址：** https://tpdoc.cn/8ForgeAi/introduction

---

## 产品特点

| 能力 | 说明 |
|------|------|
| **多项目空间** | 绑定多个本地文件夹为项目，每个项目独立对话，工具默认在该目录下执行 |
| **工具型 Agent** | 读 / 改 / 写文件、执行 Shell、打开 macOS 终端、联网搜索（百度） |
| **Skill 体系** | 可复用指令包（`SKILL.md`），支持全局与项目内 Skill，启用后注入系统提示词 |
| **过程可观测** | 工作过程面板、文件变更 Diff、流式回复 |
| **数据本地化** | 配置、会话、Skill、模型日志存放在 `~/8-forge-ai/`（Windows 为盘符根目录 `8-forge-ai/`） |
| **密钥不上云** | API Key 仅存本地 `agents/config.json`，应用本身不向第三方后端上传对话 |
| **国际化** | 简体中文 / English 界面 |

---

## 典型使用流程

1. 在侧边栏 **添加项目**，选择本地仓库路径（如 `/Users/you/my-app`）。
2. 打开 **设置**，配置模型（Base URL、API Key、Model ID、协议类型）。
3. 在项目中 **新建对话**，Agent 可在工作区内改文件、跑命令、联网搜索，并遵循已启用的 **Skill**。
4. 在 **工作过程** 与 **文件变更** 面板中查看工具执行与 Diff。

---

## Agent 工具

| 工具 | 作用 |
|------|------|
| `read_file` | 读取当前项目工作区内的文本文件 |
| `search_replace` | 在工作区文件中做精确单次替换 |
| `write_file` | 创建或覆盖工作区文件 |
| `run_command` | 后台执行 Shell 命令并返回 stdout/stderr |
| `open_terminal` | 在 **macOS Terminal.app** 中打开并执行命令（工作目录为项目根） |
| `web_search` | 通过百度搜索，返回标题、摘要与链接 |

Agent 被约束为：改代码必须用文件类工具；工作区外的路径（如 `~/data/`）用 `run_command` 读取，不能用 `read_file` 越界访问。

---

## Skill 说明

Skill 用于在系统提示词中追加领域指令（类似 Cursor Agent Skills）。

### 全局 Skill

- **目录：** `~/8-forge-ai/agents/skills/<skill-id>/SKILL.md`
- **启用：** 设置 → **Skill** → 勾选 → 保存  
- 启用后对 **所有项目** 生效（若项目内有同名 Skill 则以项目为准）。

### 项目 Skill

- **目录：** `<项目根>/.agents/skills/<skill-id>/SKILL.md`
- **默认：** **不会** 自动注入，也不会传给大模型。
- **启用：** 项目行 **齿轮按钮** → 勾选 → 保存  

### `SKILL.md` 示例

```markdown
---
name: my-skill
description: 给模型看的简短说明
---

# 指令正文

描述在该 Skill 适用时 Agent 应如何行动…
```

---

## 环境要求

- **Node.js** 22+
- **npm** 9+
- **macOS** / **Windows** / **Linux**（「打开终端」工具仅 macOS）
- 可用的模型接口：OpenAI 兼容（`/v1/chat/completions`）或 Anthropic Messages API

---

## 本地开发

```bash
git clone https://github.com/<your-org>/8-forge-ai.git
cd 8-forge-ai
npm install
npm run dev
```

需通过 Electron 运行（Vite + `vite-plugin-electron` 启动）。纯浏览器预览无法使用完整 Agent 能力。

---

## 打包安装包

```bash
npm run build
```

产物位于 `release/<version>/`：

- macOS：`.dmg`
- Windows：`.exe`（NSIS）
- Linux：`.AppImage`

> **关于内置 Node 解释器**
>
> macOS 包的 git 能力由 nodegit worker 提供，它必须由一个真实 Node 启动（Electron 的
> Node ABI 与 nodegit 预编译包不匹配）。这个解释器约 108 MB，超过 GitHub 单文件 100 MB
> 限制，因此**不入库**，由 `scripts/fetch-node.cjs` 在构建时按目标架构自动下载到
> `resources/node/<arch>/node`（已在 `.gitignore` 中忽略）。
>
> 本机 Node 架构与产物一致时直接复用本机 Node，不会触发下载；交叉打包（如 arm64 机器出
> x64 包）才会下载对应架构的官方二进制。也可手动预取：
>
> ```bash
> npm run fetch-node -- --arch x64
> ```
>
> 安装 macOS `.dmg` 后，如需观察软件控制台报错等信息，可通过终端启动软件：

```bash
/Applications/8-forge-ai.app/Contents/MacOS/8-forge-ai
```

---

## 本地数据目录

| 路径 | 内容 |
|------|------|
| `~/8-forge-ai/agents/config.json` | 模型配置、API Key、全局已启用 Skill |
| `~/8-forge-ai/agents/workspace.json` | 项目列表、当前项目、各项目已启用 Skill |
| `~/8-forge-ai/agents/sessions/` | 对话会话（JSON） |
| `~/8-forge-ai/agents/sessions/<id>/` | 单会话运行时事件（`events.jsonl`） |
| `~/8-forge-ai/agents/skills/` | 全局 Skill |
| `~/8-forge-ai/agents/logs/` | 模型 API 请求/响应日志 |

---

## 仓库结构

```
8-forge-ai/
├── electron/              # 主进程：Agent、工具、IPC、存储
│   ├── agents/            # OpenAI/Anthropic、Skill、会话
│   ├── bridge/            # IPC 处理
│   └── main/              # Electron 入口
├── shared/                # 主进程与渲染进程共享类型与逻辑
│   ├── agents/            # 工具定义、Skill、提示词
│   └── bridge/            # IPC 契约
├── src/                   # Vue 3 渲染进程
│   ├── components/agent/  # 聊天、侧边栏、设置、Skill 面板
│   ├── bridge/            # 渲染进程 IPC 客户端
│   └── i18n/              # 中英文文案
└── vite.config.ts
```

---

## 设置项概览

- **模型** — 多模型配置，在输入框旁切换当前模型
- **模型日志** — 按日期查看原始 API 报文
- **历史对话** — 跨项目浏览与跳转会话
- **Skill** — 管理全局 Skill（新建 / 编辑 / 启用）

---

## 参与贡献

欢迎 Issue 与 Pull Request。请保持改动聚焦，并遵循现有 TypeScript / Vue 代码风格。

---

## 开源协议

采用 [MIT License](./LICENSE)：**完全开源，允许个人与商业免费使用、修改、再分发**。完整条款见 [LICENSE](./LICENSE) 文件。
