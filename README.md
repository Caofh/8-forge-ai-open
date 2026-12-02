# 8-forge-ai

[中文文档](./README.zh-CN.md)

**8-forge-ai** is a local-first desktop AI agent workbench. It connects to OpenAI-compatible or Anthropic APIs, runs tools against your project folders, and keeps sessions, skills, and logs on your machine.

Built with **Electron + Vue 3 + Vite + TypeScript**.

**Official website:** https://tpdoc.cn/8ForgeAi/introduction

---

## Highlights

| Area | What you get |
|------|----------------|
| **Multi-project workspace** | Bind several local folders as projects; each project has its own chats and default shell cwd |
| **Tool-using agent** | Read / edit / write files, run shell commands, open macOS Terminal, web search (Baidu) |
| **Skills** | Reusable instruction packs (`SKILL.md`) — global and per-project — injected into the system prompt when enabled |
| **Transparent execution** | Step-by-step work process panel, file change diff viewer, streaming assistant output |
| **Local data** | Config, sessions, skills, and model API logs stay under `~/8-forge-ai/` (Windows: drive root `8-forge-ai/`) |
| **Privacy-friendly** | API keys stored locally in `agents/config.json`; nothing is uploaded to a vendor backend by this app |
| **i18n** | Simplified Chinese and English UI |

---

## Screenshots & workflow

Typical flow:

1. Add a **project** pointing at a local repo (e.g. `/Users/you/my-app`).
2. Pick a **model** in Settings (Base URL, API Key, Model ID, protocol).
3. Chat — the agent can edit files in the workspace, run commands, search the web, and follow enabled **Skills**.
4. Review **file changes** and **tool steps** in the side panels before continuing.

---

## Agent tools

| Tool | Purpose |
|------|---------|
| `read_file` | Read a text file inside the current project workspace |
| `search_replace` | Exact single-match text replace in a workspace file |
| `write_file` | Create or overwrite a workspace file |
| `run_command` | Run a shell command and return stdout/stderr (background) |
| `open_terminal` | Open **macOS Terminal.app** with a command in the project directory |
| `web_search` | Search via Baidu and return titles, snippets, and URLs |

The agent is instructed to use file tools for code edits (not `sed`/`echo` hacks) and to use `run_command` for paths outside the workspace.

---

## Skills

Skills extend the system prompt with domain-specific instructions (similar to Cursor Agent Skills).

### Global skills

- **Directory:** `~/8-forge-ai/agents/skills/<skill-id>/SKILL.md`
- **Enable:** Settings → **Skills** → check skills → Save  
- Applied to **all projects** when enabled (unless overridden by a project skill with the same id).

### Project skills

- **Directory:** `<project-root>/.agents/skills/<skill-id>/SKILL.md`
- **Default:** **not** injected — opt-in only.
- **Enable:** Project row → **gear icon** → check skills → Save  
- Same-id project skills override global skills for that project.

### `SKILL.md` format

```markdown
---
name: my-skill
description: Short summary for the model
---

# Instructions

Write what the agent should do when this skill applies…
```

---

## Requirements

- **Node.js** 22+
- **npm** 9+
- **macOS** / **Windows** / **Linux** (Terminal tool is macOS-only)
- An API endpoint: OpenAI-compatible (`/v1/chat/completions`) or Anthropic Messages API

---

## Development

```bash
git clone https://github.com/<your-org>/8-forge-ai.git
cd 8-forge-ai
npm install
npm run dev
```

The app must run inside Electron (started by Vite + `vite-plugin-electron`). Do not expect full agent features in a browser-only preview.

---

## Build installers

```bash
npm run build
```

Outputs under `release/<version>/`:

- macOS: `.dmg`
- Windows: `.exe` (NSIS)
- Linux: `.AppImage`

> **Bundled Node interpreter**
>
> The macOS build's git support runs through a nodegit worker that must be started by a real
> Node binary (Electron's Node ABI does not match nodegit's prebuilt package). That interpreter
> is ~108 MB, above GitHub's 100 MB per-file limit, so it is **not committed**. Instead
> `scripts/fetch-node.cjs` downloads the official binary for the target architecture into
> `resources/node/<arch>/node` at build time (ignored via `.gitignore`).
>
> When your local Node matches the target architecture it is reused and no download happens;
> only cross-arch builds (e.g. producing an x64 package on an arm64 machine) fetch the binary.
> To prefetch manually:
>
> ```bash
> npm run fetch-node -- --arch x64
> ```
>
> After installing the macOS `.dmg`, you can launch the app from Terminal to inspect console errors and other diagnostic output:

```bash
/Applications/8-forge-ai.app/Contents/MacOS/8-forge-ai
```

---

## Local data layout

| Path | Contents |
|------|----------|
| `~/8-forge-ai/agents/config.json` | Models, API keys, globally enabled skill ids |
| `~/8-forge-ai/agents/workspace.json` | Projects, active project, per-project enabled skills |
| `~/8-forge-ai/agents/sessions/` | Chat sessions (JSON) |
| `~/8-forge-ai/agents/sessions/<id>/` | Runtime events (`events.jsonl`) per session |
| `~/8-forge-ai/agents/skills/` | Global skills |
| `~/8-forge-ai/agents/logs/` | Model API request/response logs |

---

## Project structure

```
8-forge-ai/
├── electron/              # Main process: agents, tools, IPC, storage
│   ├── agents/            # OpenAI/Anthropic agents, skills, sessions
│   ├── bridge/            # IPC handlers
│   └── main/              # Electron entry
├── shared/                # Types & logic shared by main and renderer
│   ├── agents/            # Tools, skills, prompts, types
│   └── bridge/            # IPC contract
├── src/                   # Vue 3 renderer
│   ├── components/agent/  # Chat UI, sidebar, settings, skills panels
│   ├── bridge/            # Renderer IPC client
│   └── i18n/              # zh-CN / en locales
└── vite.config.ts
```

---

## Settings overview

- **Models** — add multiple profiles, switch active model in the composer
- **Model logs** — inspect raw API traffic by date
- **Sessions** — browse and reopen history across projects
- **Skills** — manage global skills (create / edit / enable)

---

## Contributing

Issues and pull requests are welcome. Please keep changes focused and match existing TypeScript / Vue style.

---

## License

[MIT License](./LICENSE) — fully open source, free for personal and **commercial** use, modification, and distribution. See [LICENSE](./LICENSE) for the full text.
