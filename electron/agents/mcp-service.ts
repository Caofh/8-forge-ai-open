import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { BrowserWindow } from 'electron'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { getAgentsDir } from '../app/paths'
import { planWindowsSpawn } from '../app/platform/windows-spawn'
import { decodeProcessOutput } from '../app/platform/windows-process-output'
import { listProjects } from './project-storage'
import type {
  McpCallToolPayload,
  McpImportOptions,
  McpImportResult,
  McpServerConfig,
  McpServerSummary,
  McpServerUpdatePayload,
  McpToolCatalogItem,
  McpToolInfo,
  McpTransportType,
} from '../../shared/agents/mcp-types'
import { createMcpServerConfig } from '../../shared/agents/mcp-types'

const MCP_CONFIG_FILE = 'mcp-servers.json'
const DEFAULT_MCP_CONNECT_TIMEOUT_MS = 60_000
const DEFAULT_MCP_REQUEST_TIMEOUT_MS = 30_000
const MCP_CLIENT_IDLE_TTL_MS = 10 * 60_000
const MAX_MCP_INPUT_BUFFER_BYTES = 8 * 1024 * 1024
const MAX_MCP_STDERR_BYTES = 64 * 1024
const MCP_PROTOCOL_VERSION = '2024-11-05'
const DEFAULT_GLOBAL_MCP_SERVER_ID = 'codegraph'
const CODE_REVIEW_GRAPH_SERVER_ID = 'code-review-graph'
const DEFAULT_GLOBAL_MCP_SERVERS: Partial<McpServerConfig>[] = [
  {
    id: DEFAULT_GLOBAL_MCP_SERVER_ID,
    name: 'codegraph',
    type: 'stdio',
    enabled: true,
    builtIn: true,
    docUrl: 'https://colbymchenry.github.io/codegraph/',
    command: 'npx',
    args: ['-y', '@colbymchenry/codegraph', 'serve', '--mcp'],
    env: {},
  },
]
const CONDITIONAL_GLOBAL_MCP_SERVERS: Partial<McpServerConfig>[] = [
  {
    id: CODE_REVIEW_GRAPH_SERVER_ID,
    name: 'code-review-graph',
    type: 'stdio',
    enabled: true,
    builtIn: true,
    docUrl: 'https://code-review-graph.com/',
    command: 'code-review-graph',
    args: ['serve'],
    env: {},
  },
]
const GLOBAL_BUILT_IN_MCP_SERVERS = [
  ...DEFAULT_GLOBAL_MCP_SERVERS,
  ...CONDITIONAL_GLOBAL_MCP_SERVERS,
]

type JsonObject = Record<string, unknown>
type JsonRpcMessage = JsonObject & { id?: string | number; method?: string; result?: unknown; error?: unknown }
type PendingMcpRequest = {
  resolve: (value: JsonRpcMessage) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
}
type McpConfigFile = {
  servers?: Partial<McpServerConfig>[]
  initializedDefaultServerIds?: string[]
}

type CachedStdioClient = {
  fingerprint: string
  client: StdioMcpClient
}

type StdioFraming = 'json-lines' | 'content-length'

const stdioClientCache = new Map<string, CachedStdioClient>()
const mcpSummaryCache = new Map<string, { fingerprint: string; summary: McpServerSummary }>()
const mcpSummaryRefreshInFlight = new Set<string>()
let summaryChangeNotificationTimer: NodeJS.Timeout | null = null
let codeReviewGraphSetupState: 'idle' | 'running' | 'ready' | 'failed' = 'idle'
let codeReviewGraphSetupPromise: Promise<void> | null = null

function mcpConfigPath() {
  return path.join(getAgentsDir(), MCP_CONFIG_FILE)
}

function projectMcpConfigPath(projectId: string) {
  return path.join(getAgentsDir(), 'projects', projectId, MCP_CONFIG_FILE)
}

function resolveProjectMcpConfigPath(projectId: string) {
  const project = listProjects().find((item) => item.id === projectId)
  if (!project) throw new Error(`Project not found: ${projectId}`)
  return projectMcpConfigPath(project.id)
}

function resolveProjectIdByRoot(workspaceRoot?: string) {
  const root = workspaceRoot?.trim()
  if (!root) return ''
  const resolved = path.resolve(root)
  return listProjects().find((project) => project.rootPath?.trim() && path.resolve(project.rootPath) === resolved)?.id ?? ''
}

function readJson<T>(file: string, fallback: T): T {
  try {
    if (!fs.existsSync(file)) return fallback
    return JSON.parse(fs.readFileSync(file, 'utf-8')) as T
  } catch {
    return fallback
  }
}

function writeJson(file: string, data: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, 'utf-8')
}

function now() {
  return new Date().toISOString()
}

function safeId(value: string) {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
}

function uniqueId(base: string, used: Set<string>) {
  const normalized = safeId(base) || `mcp-${Date.now().toString(36)}`
  if (!used.has(normalized)) return normalized
  for (let index = 2; index < 1000; index += 1) {
    const candidate = `${normalized}-${index}`
    if (!used.has(candidate)) return candidate
  }
  return `${normalized}-${Date.now().toString(36)}`
}

function normalizeStringMap(value: unknown): Record<string, string> {
  if (!value || Array.isArray(value) || typeof value !== 'object') return {}
  const out: Record<string, string> = {}
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (!key.trim()) continue
    if (raw === undefined || raw === null) continue
    out[key] = String(raw)
  }
  return out
}

function normalizeStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.map((item) => String(item)) : []
}

function normalizeTransportType(value: unknown, fallback: McpTransportType = 'stdio'): McpTransportType {
  const raw = String(value || '').trim().toLowerCase()
  if (raw === 'http' || raw === 'sse' || raw === 'stdio') return raw
  return fallback
}

function normalizeUrlString(value: unknown) {
  const raw = typeof value === 'string' ? value.trim() : ''
  if (!raw) return undefined
  try {
    const url = new URL(raw)
    if (url.protocol === 'http:' || url.protocol === 'https:') return url.toString()
  } catch {
  }
  return undefined
}

function normalizeDisabled(raw: Partial<McpServerConfig>) {
  if (typeof raw.disabled === 'boolean') return raw.disabled
  if (typeof raw.enabled === 'boolean') return !raw.enabled
  return false
}

function findDefaultGlobalServer(server: Partial<McpServerConfig>) {
  return GLOBAL_BUILT_IN_MCP_SERVERS.find((item) => (
    (server.id && item.id === server.id) || (server.name && item.name === server.name)
  ))
}

function isBuiltInServerIdentity(server: Partial<McpServerConfig>) {
  return Boolean(findDefaultGlobalServer(server))
}

/**
 * 某个 id / name 是否是系统内置 MCP 的保留标识。
 *
 * 插件市场安装前要先拦这一条：内置服务的名称不可改、不可删（见 mcpService.upsertServerInPath
 * 的校验），市场直接往里塞同名条目会被拒绝，不如提前报一个能翻译的错误。
 */
export function isReservedMcpServerId(id: string) {
  const key = id.trim()
  if (!key) return false
  return GLOBAL_BUILT_IN_MCP_SERVERS.some((server) => server.id === key || server.name === key)
}

function isGlobalConfigPath(configPath: string) {
  return path.resolve(configPath) === path.resolve(mcpConfigPath())
}

function normalizeServer(raw: Partial<McpServerConfig>, usedIds: Set<string>): McpServerConfig | null {
  const inferredType = raw.url ? 'http' : 'stdio'
  const type = normalizeTransportType(raw.type, inferredType)
  const name = String(raw.name || raw.id || raw.command || raw.url || '').trim()
  if (!name) return null
  const id = uniqueId(String(raw.id || name), usedIds)
  usedIds.add(id)
  const timestamp = now()
  return createMcpServerConfig({
    ...raw,
    id,
    name,
    type,
    docUrl: normalizeUrlString(raw.docUrl),
    command: raw.command?.trim() || undefined,
    args: normalizeStringArray(raw.args),
    url: raw.url?.trim() || undefined,
    headers: normalizeStringMap(raw.headers),
    env: normalizeStringMap(raw.env),
    disabled: normalizeDisabled(raw),
    createdAt: raw.createdAt || timestamp,
    updatedAt: timestamp,
  })
}

function loadServers(configPath = mcpConfigPath()): McpServerConfig[] {
  const raw = readJson<McpConfigFile | Partial<McpServerConfig>[]>(configPath, { servers: [] })
  let items = Array.isArray(raw) ? [...raw] : [...(raw.servers ?? [])]

  if (isGlobalConfigPath(configPath)) {
    const initializedDefaultServerIds = new Set(Array.isArray(raw) ? [] : raw.initializedDefaultServerIds ?? [])
    // 系统内置服务先以配置摘要展示，耗时的安装、启动和 tools/list 在后台异步进行。
    // 这样首次打开设置页不会被 Python/pipx 或其他 stdio MCP 阻塞。
    const activeBuiltInServers = GLOBAL_BUILT_IN_MCP_SERVERS
    const builtInServers = activeBuiltInServers.map((defaultServer) => {
      const existing = items.find((item) => (
        item.id === defaultServer.id || item.name === defaultServer.name
      ))
      const defaultId = String(defaultServer.id ?? '')
      const isConditional = CONDITIONAL_GLOBAL_MCP_SERVERS.some((server) => server.id === defaultServer.id)
      if (defaultId && (!isConditional || codeReviewGraphSetupState === 'ready' || existing)) {
        initializedDefaultServerIds.add(defaultId)
      }
      return {
        ...defaultServer,
        ...existing,
        id: defaultServer.id,
        name: defaultServer.name,
        builtIn: true,
        disabled: existing ? normalizeDisabled(existing) : normalizeDisabled(defaultServer),
        createdAt: existing?.createdAt,
      }
    })
    const builtInIds = new Set(GLOBAL_BUILT_IN_MCP_SERVERS.map((server) => server.id))
    const builtInNames = new Set(GLOBAL_BUILT_IN_MCP_SERVERS.map((server) => server.name))
    const customServers = items.filter((item) => !builtInIds.has(item.id) && !builtInNames.has(item.name))
    items = [...builtInServers, ...customServers]

    const nextFile: McpConfigFile = {
      servers: [...builtInServers, ...customServers],
      initializedDefaultServerIds: [...initializedDefaultServerIds],
    }
    const currentFile: McpConfigFile = Array.isArray(raw)
      ? { servers: raw, initializedDefaultServerIds: [] }
      : { servers: raw.servers ?? [], initializedDefaultServerIds: raw.initializedDefaultServerIds ?? [] }
    if (JSON.stringify(currentFile) !== JSON.stringify(nextFile)) writeJson(configPath, nextFile)
  } else {
    const projectServers = items
      .filter((item) => !isBuiltInServerIdentity(item))
      .map((item) => ({ ...item, builtIn: false }))
    if (projectServers.length !== items.length) {
      writeJson(configPath, { servers: projectServers })
    }
    items = projectServers
  }

  const usedIds = new Set<string>()
  return items
    .map((item) => normalizeServer(item, usedIds))
    .filter((item): item is McpServerConfig => Boolean(item))
}

function saveServers(servers: McpServerConfig[], configPath = mcpConfigPath()) {
  const isGlobalConfig = isGlobalConfigPath(configPath)
  const raw = readJson<McpConfigFile | Partial<McpServerConfig>[]>(configPath, { servers: [] })
  const initializedDefaultServerIds = !Array.isArray(raw) ? raw.initializedDefaultServerIds : undefined
  writeJson(configPath, {
    servers,
    ...(isGlobalConfig && initializedDefaultServerIds?.length
      ? { initializedDefaultServerIds }
      : {}),
  })
}

function activateConditionalGlobalServer(defaultServer: Partial<McpServerConfig>) {
  const configPath = mcpConfigPath()
  const raw = readJson<McpConfigFile | Partial<McpServerConfig>[]>(configPath, { servers: [] })
  const items = Array.isArray(raw) ? [...raw] : [...(raw.servers ?? [])]
  const existing = items.find((item) => (
    item.id === defaultServer.id || item.name === defaultServer.name
  ))
  const server = {
    ...defaultServer,
    ...existing,
    id: defaultServer.id,
    name: defaultServer.name,
    builtIn: true,
    disabled: existing ? normalizeDisabled(existing) : normalizeDisabled(defaultServer),
    createdAt: existing?.createdAt,
  }
  const servers = [
    ...items.filter((item) => item.id !== defaultServer.id && item.name !== defaultServer.name),
    server,
  ]
  const initializedDefaultServerIds = new Set(Array.isArray(raw) ? [] : raw.initializedDefaultServerIds ?? [])
  const defaultId = String(defaultServer.id ?? '')
  if (defaultId) initializedDefaultServerIds.add(defaultId)
  writeJson(configPath, {
    servers,
    initializedDefaultServerIds: [...initializedDefaultServerIds],
  })
}

function scheduleCodeReviewGraphSetup() {
  if (codeReviewGraphSetupState !== 'idle') return
  setTimeout(() => {
    void ensureCodeReviewGraphAvailable().catch(() => undefined)
  }, 0)
}

function commandLabel(server: McpServerConfig) {
  if (server.type === 'stdio') return [server.command, ...(server.args ?? [])].filter(Boolean).join(' ')
  return server.url || server.type
}

function serverSummary(
  server: McpServerConfig,
  tools: McpToolInfo[] = [],
  status: McpServerSummary['status'] = 'unknown',
  error?: string,
): McpServerSummary {
  const disabled = server.disabled === true
  return {
    id: server.id,
    name: server.name,
    type: server.type,
    docUrl: server.docUrl,
    disabled,
    builtIn: server.builtIn === true,
    status: disabled ? 'disabled' : status,
    commandLabel: commandLabel(server),
    command: server.command,
    args: server.args ?? [],
    url: server.url,
    headers: server.headers ?? {},
    env: server.env ?? {},
    toolCount: disabled ? 0 : tools.length,
    tools: disabled ? [] : tools,
    error,
    updatedAt: server.updatedAt,
  }
}

function summaryCacheKey(server: McpServerConfig, workspaceRoot?: string) {
  return `${server.id}:${path.resolve(workspaceRoot?.trim() || process.cwd())}`
}

function scheduleMcpSummaryNotification() {
  if (summaryChangeNotificationTimer) return
  summaryChangeNotificationTimer = setTimeout(() => {
    summaryChangeNotificationTimer = null
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
        window.webContents.send('agent:mcp-servers-changed')
      }
    }
  }, 0)
}

/**
 * 外部（插件市场安装 / 删除）改动了 MCP 配置后，主动通知一次渲染层。
 *
 * 设置页的「全局 MCP 服务」面板靠 `agent:mcp-servers-changed` 更新摘要；
 * upsertServer / deleteServer 本身只在调用方是它自己时才刷新，市场上装完这一条
 * 不该要求用户手动点「重新连接」。
 */
export function notifyMcpServersChanged() {
  scheduleMcpSummaryNotification()
}

function clearMcpSummaryCache(serverId?: string) {
  if (!serverId) {
    mcpSummaryCache.clear()
    return
  }
  for (const key of mcpSummaryCache.keys()) {
    if (key.startsWith(`${serverId}:`)) mcpSummaryCache.delete(key)
  }
}

function scheduleServerSummaryRefresh(server: McpServerConfig, workspaceRoot?: string) {
  // code-review-graph 必须先完成版本检查/安装，避免在 pipx 安装前提前 spawn。
  if (server.id === CODE_REVIEW_GRAPH_SERVER_ID && codeReviewGraphSetupState !== 'ready') return
  const key = summaryCacheKey(server, workspaceRoot)
  const fingerprint = serverFingerprint(server)
  if (mcpSummaryRefreshInFlight.has(key)) return
  mcpSummaryRefreshInFlight.add(key)
  setTimeout(() => {
    void (async () => {
      try {
        const summary = server.disabled
          ? serverSummary(server, [], 'disabled')
          : await summarizeServer(server)
        const previous = mcpSummaryCache.get(key)?.summary
        mcpSummaryCache.set(key, { fingerprint, summary })
        if (JSON.stringify(previous) !== JSON.stringify(summary)) {
          scheduleMcpSummaryNotification()
        }
      } catch {
        // summarizeServer 已将连接失败转换为 error；这里仅防止后台任务产生未处理拒绝。
      } finally {
        mcpSummaryRefreshInFlight.delete(key)
      }
    })()
  }, 0)
}

async function summarizeServer(server: McpServerConfig): Promise<McpServerSummary> {
  if (server.disabled) return serverSummary(server, [], 'disabled')
  try {
    const tools = await listServerTools(server)
    return serverSummary(server, tools, 'connected')
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return serverSummary(server, [], 'error', message)
  }
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label = 'request'): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`MCP ${label} timeout after ${timeoutMs}ms`)), timeoutMs)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

function expandEnvValue(value: string) {
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, key: string) => process.env[key] ?? '')
}

function expandRecordValues(record: Record<string, string> | undefined) {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(record ?? {})) {
    out[key] = expandEnvValue(value)
  }
  return out
}

function parsePositiveInteger(value: unknown) {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : null
}

function resolveConnectTimeoutMs(server: McpServerConfig) {
  const envTimeout = parsePositiveInteger(expandRecordValues(server.env).MCP_CONNECT_TIMEOUT_MS)
  if (envTimeout) return envTimeout

  const commandAndArgs = [server.command ?? '', ...(server.args ?? [])].join(' ')
  if (/[@/]modelcontextprotocol\/server-puppeteer\b/.test(commandAndArgs)) return 180_000

  return DEFAULT_MCP_CONNECT_TIMEOUT_MS
}

function resolveStdioFraming(server: McpServerConfig): StdioFraming {
  const configured = expandRecordValues(server.env).MCP_STDIO_FRAMING?.trim().toLowerCase()
  if (configured === 'content-length' || configured === 'header') return 'content-length'
  if (configured === 'json-lines' || configured === 'jsonl' || configured === 'line') return 'json-lines'
  return 'json-lines'
}

function stringifyMcpContent(content: unknown) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content.map((item) => {
      if (item && typeof item === 'object') {
        const obj = item as { type?: unknown; text?: unknown; data?: unknown; mimeType?: unknown }
        if (typeof obj.text === 'string') return obj.text
        if (obj.data !== undefined) return JSON.stringify(obj)
      }
      return typeof item === 'string' ? item : JSON.stringify(item)
    }).join('\n')
  }
  return content === undefined ? '' : JSON.stringify(content, null, 2)
}

function serverFingerprint(server: McpServerConfig) {
  return JSON.stringify({
    type: server.type,
    command: server.command ?? '',
    args: server.args ?? [],
    url: server.url ?? '',
    headers: server.headers ?? {},
    env: server.env ?? {},
    disabled: server.disabled === true,
  })
}

function shellQuote(value: string) {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

function expandPathList(paths: string[]) {
  const home = os.homedir()
  return paths.map((item) => {
    if (item === '~') return home
    if (item.startsWith('~/')) return `${home}${item.slice(1)}`
    return item
  })
}

function getLoginShellPath() {
  const shell = process.env.SHELL?.trim()
  if (shell && path.isAbsolute(shell) && fs.existsSync(shell)) return shell
  if (process.platform === 'win32') return process.env.ComSpec || 'cmd.exe'
  return '/bin/zsh'
}

function listExistingDirectories(root: string) {
  try {
    if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) return []
    return fs.readdirSync(root)
      .map((name) => path.join(root, name))
      .filter((item) => fs.statSync(item).isDirectory())
  } catch {
    return []
  }
}

function parseNodeVersionNumber(dir: string) {
  const match = path.basename(dir).match(/^v?(\d+)\.(\d+)\.(\d+)/)
  if (!match) return 0
  return Number(match[1]) * 1_000_000 + Number(match[2]) * 1_000 + Number(match[3])
}

function getNodeManagerSearchPaths() {
  const home = os.homedir()
  const nvmVersionBins = listExistingDirectories(path.join(home, '.nvm', 'versions', 'node'))
    .sort((a, b) => parseNodeVersionNumber(b) - parseNodeVersionNumber(a))
    .map((dir) => path.join(dir, 'bin'))
  const fnmVersionBins = listExistingDirectories(path.join(home, '.local', 'share', 'fnm', 'node-versions'))
    .sort((a, b) => parseNodeVersionNumber(b) - parseNodeVersionNumber(a))
    .map((dir) => path.join(dir, 'installation', 'bin'))

  return [
    '~/.local/bin',
    '~/.nvm/current/bin',
    ...nvmVersionBins,
    '~/.volta/bin',
    '~/.asdf/shims',
    '~/.nodenv/shims',
    ...fnmVersionBins,
  ]
}

/**
 * Windows 上需要补进 PATH 的常见目录。
 *
 * 应用从开始菜单/桌面启动时继承的是系统 PATH，通常**不含**用户级的
 * `%APPDATA%\npm`（npm 全局 bin，`npx` 在这里）、Scoop、pnpm、Volta、
 * nvm-windows 的符号链接目录。这些目录不补进来，MCP 服务就找不到 `npx`。
 */
function getWindowsExecutableSearchPaths(): string[] {
  const env = process.env
  const paths: string[] = []
  const push = (value?: string) => {
    const trimmed = (value || '').trim()
    if (trimmed) paths.push(trimmed)
  }

  // npm / pnpm 全局 bin
  push(env.APPDATA ? `${env.APPDATA}\\npm` : '')
  push(env.LOCALAPPDATA ? `${env.LOCALAPPDATA}\\pnpm` : '')
  push(env.ProgramFiles ? `${env.ProgramFiles}\\nodejs` : '')
  push(env['ProgramFiles(x86)'] ? `${env['ProgramFiles(x86)']}\\nodejs` : '')
  // Volta / Scoop / nvm-windows / fnm
  push(env.VOLTA_HOME ? `${env.VOLTA_HOME}\\bin` : '')
  push(env.USERPROFILE ? `${env.USERPROFILE}\\scoop\\shims` : '')
  push(env.NVM_SYMLINK ? `${env.NVM_SYMLINK}` : '')
  push(env.FNM_MULTISHELL_PATH || '')
  push(env.LOCALAPPDATA ? `${env.LOCALAPPDATA}\\Microsoft\\WindowsApps` : '')
  // bun
  push(env.USERPROFILE ? `${env.USERPROFILE}\\.bun\\bin` : '')

  return paths
}

function getFallbackExecutableSearchPaths() {
  const pathSet = new Set<string>()
  const platformDefaults = process.platform === 'win32'
    ? getWindowsExecutableSearchPaths().join(path.delimiter)
    : '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin'

  for (const item of [
    process.env.PATH || '',
    platformDefaults,
    ...getNodeManagerSearchPaths(),
  ]) {
    for (const part of item.split(path.delimiter)) {
      const trimmed = part.trim()
      if (trimmed) pathSet.add(trimmed)
    }
  }
  return expandPathList([...pathSet])
}

function resolveExecutablePath(command: string) {
  if (!command || command.includes('/') || process.platform === 'win32') return command
  for (const dir of getFallbackExecutableSearchPaths()) {
    const candidate = path.join(dir, command)
    try {
      if (fs.existsSync(candidate)) return candidate
    } catch {
      // ignore inaccessible PATH entries
    }
  }
  return command
}

function runSetupCommand(command: string, args: string[], timeoutMs: number) {
  return new Promise<void>((resolve, reject) => {
    // Windows 上 `npx` 等命令是 `.cmd`，必须解析并走 cmd.exe（见 windows-spawn.ts）；
    // 其它平台保持原来的 resolveExecutablePath + 直接 spawn。
    const plan = process.platform === 'win32'
      ? planWindowsSpawn(command, args)
      : { file: resolveExecutablePath(command), args, windowsVerbatimArguments: false }
    const child = spawn(plan.file, plan.args, {
      env: {
        ...process.env,
        PATH: getFallbackExecutableSearchPaths().join(path.delimiter),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsVerbatimArguments: plan.windowsVerbatimArguments,
      windowsHide: true,
    })
    let stderr = ''
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      child.kill()
      reject(new Error(`MCP setup command ${command} ${args.join(' ')} timeout after ${timeoutMs}ms`))
    }, timeoutMs)
    const finish = (error?: Error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (error) reject(error)
      else resolve()
    }

    child.stderr.on('data', (chunk) => {
      stderr += decodeProcessOutput(chunk)
    })
    child.on('error', (error) => {
      finish(error instanceof Error ? error : new Error(String(error)))
    })
    child.on('exit', (code, signal) => {
      if (code === 0) {
        finish()
        return
      }
      const detail = stderr.trim()
      finish(new Error(`${command} ${args.join(' ')} failed: ${detail || (code ?? signal ?? 'unknown')}`))
    })
  })
}

/**
 * 卸载 code-review-graph 的 Python 环境（pipx）。
 * 当启动依赖检测发现 python3 不满足要求（缺失或版本 < 3.14.6）时调用：
 * code-review-graph 是 Python 工具，其 venv 依赖系统 python3，python3 不可用时该工具无法正常运行。
 * 仅当检测到已通过 pipx 安装（存在 code-review-graph 可执行文件）时才执行卸载。
 * 同时重置 MCP setup 状态，使后续能重新检测/安装。
 */
export async function uninstallCodeReviewGraph() {
  const executable = resolveExecutablePath('code-review-graph')
  const installed = executable !== 'code-review-graph' && fs.existsSync(executable)
  if (!installed) return false

  codeReviewGraphSetupState = 'idle'
  codeReviewGraphSetupPromise = null
  clearCachedStdioClient(CODE_REVIEW_GRAPH_SERVER_ID)
  clearMcpSummaryCache(CODE_REVIEW_GRAPH_SERVER_ID)

  try {
    await runSetupCommand('pipx', ['uninstall', 'code-review-graph'], 10 * 60_000)
    return true
  } catch (error) {
    console.warn('[MCP] failed to uninstall code-review-graph:', error)
    return false
  } finally {
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
        window.webContents.send('agent:mcp-servers-changed')
      }
    }
  }
}

export function ensureCodeReviewGraphAvailable() {
  if (codeReviewGraphSetupState === 'ready') return Promise.resolve()
  if (codeReviewGraphSetupPromise) return codeReviewGraphSetupPromise

  codeReviewGraphSetupState = 'running'
  codeReviewGraphSetupPromise = (async () => {
    try {
      try {
        await runSetupCommand('code-review-graph', ['-v'], 15_000)
      } catch {
        await runSetupCommand('pipx', ['install', 'code-review-graph'], 10 * 60_000)
        await runSetupCommand('code-review-graph', ['-v'], 15_000)
      }
      activateConditionalGlobalServer(CONDITIONAL_GLOBAL_MCP_SERVERS[0])
      codeReviewGraphSetupState = 'ready'
      for (const window of BrowserWindow.getAllWindows()) {
        if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
          window.webContents.send('agent:mcp-servers-changed')
        }
      }
    } catch (error) {
      codeReviewGraphSetupState = 'failed'
      console.warn('[MCP] code-review-graph is unavailable:', error)
      throw error
    } finally {
      codeReviewGraphSetupPromise = null
    }
  })()
  return codeReviewGraphSetupPromise
}

function buildStdioSpawnOptions(server: McpServerConfig, workspaceRoot?: string) {
  const command = server.command?.trim() || ''
  const args = server.args ?? []
  const cwd = workspaceRoot?.trim() ? path.resolve(workspaceRoot) : undefined
  const env = {
    ...process.env,
    PATH: getFallbackExecutableSearchPaths().join(path.delimiter),
    ...expandRecordValues(server.env),
  }

  if (process.platform === 'win32') {
    // Windows：`npx` / `uvx` 这类命令实际是 `.cmd` / `.exe`，
    // `spawn('npx')` 不会自动补扩展名，会直接 ENOENT（内置的 codegraph /
    // code-review-graph 两个 MCP 都靠 npx 启动）。这里解析成真正的可执行文件，
    // 并把「需要经 cmd.exe 的 .cmd/.bat」翻译成对应的 argv（见 windows-spawn.ts）。
    const plan = planWindowsSpawn(command, args)
    return {
      command: plan.file,
      args: plan.args,
      env,
      cwd,
      windowsVerbatimArguments: plan.windowsVerbatimArguments,
    }
  }

  const resolvedCommand = resolveExecutablePath(command)
  if (resolvedCommand !== command) {
    return { command: resolvedCommand, args, env, cwd }
  }

  const shell = getLoginShellPath()
  const shellCommand = [command, ...args].map(shellQuote).join(' ')
  return {
    command: shell,
    args: ['-lc', shellCommand],
    cwd,
    env: {
      ...env,
      SHELL: shell,
    },
  }
}

function stdioClientCacheKey(server: McpServerConfig, workspaceRoot?: string) {
  return `${server.id}:${path.resolve(workspaceRoot?.trim() || process.cwd())}:${serverFingerprint(server)}`
}

function clearCachedStdioClient(serverId: string) {
  for (const [key, cached] of stdioClientCache) {
    if (!key.startsWith(`${serverId}:`)) continue
    stdioClientCache.delete(key)
    cached.client.close()
  }
}

export function disposeMcpService() {
  for (const cached of stdioClientCache.values()) cached.client.close()
  stdioClientCache.clear()
  mcpSummaryCache.clear()
  mcpSummaryRefreshInFlight.clear()
  if (summaryChangeNotificationTimer) {
    clearTimeout(summaryChangeNotificationTimer)
    summaryChangeNotificationTimer = null
  }
}

function getCachedStdioClient(server: McpServerConfig, workspaceRoot?: string) {
  const fingerprint = serverFingerprint(server)
  const cacheKey = stdioClientCacheKey(server, workspaceRoot)
  const cached = stdioClientCache.get(cacheKey)
  if (cached && cached.fingerprint === fingerprint) return cached.client
  if (cached) {
    stdioClientCache.delete(cacheKey)
    cached.client.close()
  }
  const client = new StdioMcpClient(server, workspaceRoot, () => {
    stdioClientCache.delete(cacheKey)
  })
  stdioClientCache.set(cacheKey, { fingerprint, client })
  return client
}

function shouldResetStdioClient(error: unknown) {
  const message = error instanceof Error ? error.message : String(error)
  return /MCP client closed|MCP server exited|MCP stdio server command is required|MCP client is not connected|spawn .* ENOENT|ENOENT|EPIPE|ECONNRESET/i.test(message)
}

class StdioMcpClient {
  private child: ChildProcessWithoutNullStreams | null = null
  private seq = 1
  private buffer = Buffer.alloc(0)
  private readonly framing: StdioFraming
  private pending = new Map<number, PendingMcpRequest>()
  private lastUsedAt = Date.now()
  private idleTimer: NodeJS.Timeout | null = null
  private disposed = false
  private readonly connectPromise: Promise<void>

  constructor(
    private server: McpServerConfig,
    private workspaceRoot?: string,
    private onClose?: () => void,
  ) {
    this.framing = resolveStdioFraming(server)
    this.connectPromise = this.start()
  }

  async connect() {
    await this.connectPromise
    this.armIdleTimer()
  }

  async listTools(): Promise<McpToolInfo[]> {
    const result = await this.request('tools/list', {}) as { tools?: Array<{ name?: string; description?: string; inputSchema?: JsonObject }> }
    return (result.tools ?? [])
      .map((tool) => ({
        name: String(tool.name ?? ''),
        description: tool.description,
        inputSchema: tool.inputSchema,
      }))
      .filter((tool) => tool.name)
  }

  async callTool(name: string, args: JsonObject) {
    const result = await this.request('tools/call', { name, arguments: args }) as { content?: unknown; isError?: boolean }
    const content = stringifyMcpContent(result.content ?? result)
    return result.isError ? `Error: ${content}` : content
  }

  close() {
    if (this.disposed) return
    this.disposed = true
    this.clearIdleTimer()
    this.rejectAll(new Error('MCP client closed'))
    this.child?.kill()
    this.child = null
    this.onClose?.()
  }

  private async start() {
    const command = this.server.command?.trim()
    if (!command) throw new Error('MCP stdio server command is required')

    const spawnOptions = buildStdioSpawnOptions(this.server, this.workspaceRoot)
    this.child = spawn(spawnOptions.command, spawnOptions.args, {
      cwd: spawnOptions.cwd,
      env: spawnOptions.env,
      stdio: 'pipe',
      // 仅在经 cmd.exe 拉起 .cmd/.bat 时为 true（见 windows-spawn.ts），
      // 这样路径里的空格、& 不会被二次解释。
      windowsVerbatimArguments: spawnOptions.windowsVerbatimArguments,
      windowsHide: true,
    })
    this.child.stdout.on('data', (chunk) => this.onData(Buffer.from(chunk)))
    this.child.stderr.on('data', (chunk) => this.onStderr(Buffer.from(chunk)))
    this.child.on('error', (error) => {
      this.rejectAll(error instanceof Error ? error : new Error(String(error)))
      this.close()
    })
    this.child.on('exit', (code, signal) => {
      this.clearIdleTimer()
      if (this.pending.size) this.rejectAll(new Error(`MCP server exited: ${code ?? signal ?? 'unknown'}`))
      this.buffer = Buffer.alloc(0)
      this.child = null
      this.onClose?.()
    })

    try {
      await withTimeout(
        this.sendRequest('initialize', {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: '8-forge-ai', version: '0.2.34' },
        }, resolveConnectTimeoutMs(this.server)),
        resolveConnectTimeoutMs(this.server),
        'connect',
      )
      this.notify('notifications/initialized', {})
    } catch (error) {
      this.close()
      throw error
    }
  }

  private async request(method: string, params: JsonObject): Promise<unknown> {
    await this.connectPromise
    const result = this.sendRequest(method, params)
    this.lastUsedAt = Date.now()
    this.armIdleTimer()
    return await withTimeout(result, DEFAULT_MCP_REQUEST_TIMEOUT_MS, 'request')
  }

  private sendRequest(method: string, params: JsonObject, timeoutMs = DEFAULT_MCP_REQUEST_TIMEOUT_MS): Promise<unknown> {
    const id = this.seq++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const pending = this.pending.get(id)
        if (!pending) return
        this.pending.delete(id)
        pending.reject(new Error(`MCP request ${method} timed out after ${timeoutMs}ms`))
      }, timeoutMs)

      this.pending.set(id, {
        timer,
        resolve: (message) => {
          clearTimeout(timer)
          if (message.error) {
            reject(new Error(JSON.stringify(message.error)))
          } else {
            resolve(message.result)
          }
        },
        reject: (error) => {
          clearTimeout(timer)
          reject(error)
        },
      })

      try {
        this.write({ jsonrpc: '2.0', id, method, params })
      } catch (error) {
        const pending = this.pending.get(id)
        if (pending) {
          this.pending.delete(id)
          clearTimeout(pending.timer)
        }
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  private notify(method: string, params: JsonObject) {
    this.write({ jsonrpc: '2.0', method, params })
  }

  private write(message: JsonObject) {
    if (!this.child) throw new Error('MCP client is not connected')
    const body = JSON.stringify(message)
    if (this.framing === 'content-length') {
      const bytes = Buffer.from(body, 'utf-8')
      this.child.stdin.write(`Content-Length: ${bytes.length}\r\n\r\n`)
      this.child.stdin.write(bytes)
      return
    }
    this.child.stdin.write(`${body}\n`)
  }

  private onData(chunk: Buffer) {
    if (this.disposed) return
    this.buffer = Buffer.concat([this.buffer, chunk])
    if (this.buffer.length > MAX_MCP_INPUT_BUFFER_BYTES) {
      this.close()
      return
    }
    if (this.framing === 'content-length') {
      this.onContentLengthData()
    } else {
      this.onJsonLineData()
    }
  }

  private onContentLengthData() {
    while (true) {
      const headerEnd = this.buffer.indexOf('\r\n\r\n')
      if (headerEnd < 0) return
      const header = this.buffer.slice(0, headerEnd).toString('utf-8')
      const length = Number(header.match(/Content-Length:\s*(\d+)/i)?.[1] ?? 0)
      if (length > MAX_MCP_INPUT_BUFFER_BYTES) {
        this.close()
        return
      }
      if (!length) {
        this.buffer = this.buffer.slice(headerEnd + 4)
        continue
      }
      const totalLength = headerEnd + 4 + length
      if (this.buffer.length < totalLength) return
      const body = this.buffer.slice(headerEnd + 4, totalLength).toString('utf-8')
      this.buffer = this.buffer.slice(totalLength)
      this.handleMessage(body)
    }
  }

  private onJsonLineData() {
    while (true) {
      const lineEnd = this.buffer.indexOf('\n')
      if (lineEnd < 0) return
      const line = this.buffer.slice(0, lineEnd).toString('utf-8').trim()
      this.buffer = this.buffer.slice(lineEnd + 1)
      if (line) this.handleMessage(line)
    }
  }

  private onStderr(chunk: Buffer) {
    const text = chunk.toString('utf-8').trim()
    if (!text) return
    console.warn(`[MCP:${this.server.name}] ${text.slice(0, MAX_MCP_STDERR_BYTES)}`)
  }

  private handleMessage(body: string) {
    let message: JsonRpcMessage
    try {
      message = JSON.parse(body) as JsonRpcMessage
    } catch {
      return
    }
    const id = typeof message.id === 'number' ? message.id : Number(message.id)
    if (!Number.isFinite(id)) return
    const pending = this.pending.get(id)
    if (!pending) return
    this.pending.delete(id)
    pending.resolve(message)
  }

  private clearIdleTimer() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
  }

  private armIdleTimer() {
    if (this.disposed) return
    this.clearIdleTimer()
    this.idleTimer = setTimeout(() => {
      if (Date.now() - this.lastUsedAt >= MCP_CLIENT_IDLE_TTL_MS) {
        this.close()
      } else {
        this.armIdleTimer()
      }
    }, MCP_CLIENT_IDLE_TTL_MS)
  }

  private rejectAll(error: Error) {
    for (const [, pending] of this.pending) {
      clearTimeout(pending.timer)
      pending.reject(error)
    }
    this.pending.clear()
    this.buffer = Buffer.alloc(0)
  }
}

async function withStdioClient<T>(
  server: McpServerConfig,
  workspaceRoot: string | undefined,
  fn: (client: StdioMcpClient) => Promise<T>,
) {
  const client = getCachedStdioClient(server, workspaceRoot)
  try {
    await client.connect()
    return await fn(client)
  } catch (error) {
    if (shouldResetStdioClient(error)) {
      clearCachedStdioClient(server.id)
    }
    throw error
  }
}

async function postJsonRpc(server: McpServerConfig, method: string, params: JsonObject): Promise<unknown> {
  if (!server.url) throw new Error('MCP remote server URL is required')
  const res = await fetch(server.url, {
    method: 'POST',
    headers: {
      Accept: 'application/json, text/event-stream',
      'Content-Type': 'application/json',
      ...expandRecordValues(server.headers),
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: crypto.randomUUID(),
      method,
      params,
    }),
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${res.statusText}`)
  const text = await res.text()
  const jsonLine = text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => line.startsWith('data:') ? line.slice(5).trim() : line)
    .find((line) => line.startsWith('{')) || text
  const message = JSON.parse(jsonLine) as JsonRpcMessage
  if (message.error) throw new Error(JSON.stringify(message.error))
  return message.result
}

async function listServerTools(server: McpServerConfig, workspaceRoot?: string): Promise<McpToolInfo[]> {
  if (server.disabled) return []
  if (server.type === 'stdio') return await withStdioClient(server, workspaceRoot, (client) => client.listTools())
  try {
    await postJsonRpc(server, 'initialize', {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: '8-forge-ai', version: '0.2.34' },
    })
  } catch {
    // Some gateways do not require initialize per request.
  }
  const result = await postJsonRpc(server, 'tools/list', {}) as { tools?: Array<{ name?: string; description?: string; inputSchema?: JsonObject }> }
  return (result.tools ?? [])
    .map((tool) => ({ name: String(tool.name ?? ''), description: tool.description, inputSchema: tool.inputSchema }))
    .filter((tool) => tool.name)
}

async function callServerTool(
  server: McpServerConfig,
  tool: string,
  args: JsonObject,
  workspaceRoot?: string,
): Promise<string> {
  if (server.disabled) throw new Error(`MCP server is disabled: ${server.name}`)
  if (server.type === 'stdio') return await withStdioClient(server, workspaceRoot, (client) => client.callTool(tool, args))
  const result = await postJsonRpc(server, 'tools/call', { name: tool, arguments: args }) as { content?: unknown; isError?: boolean }
  const content = stringifyMcpContent(result.content ?? result)
  return result.isError ? `Error: ${content}` : content
}

function parseMcpServersJson(text: string, extra?: { docUrl?: string }): Partial<McpServerConfig>[] {
  const parsed = JSON.parse(text) as unknown
  const mcpServers = (parsed as { mcpServers?: unknown })?.mcpServers ?? parsed
  if (!mcpServers || typeof mcpServers !== 'object' || Array.isArray(mcpServers)) {
    throw new Error('MCP JSON must be an object or contain mcpServers object')
  }
  const docUrl = normalizeUrlString(extra?.docUrl)
  return Object.entries(mcpServers as Record<string, JsonObject>).map(([name, value]) => {
    const type = normalizeTransportType(value.type, value.url ? 'http' : 'stdio')
    return {
      id: safeId(name),
      name,
      type,
      docUrl,
      command: typeof value.command === 'string' ? value.command : undefined,
      args: normalizeStringArray(value.args),
      url: typeof value.url === 'string' ? value.url : undefined,
      headers: normalizeStringMap(value.headers),
      env: normalizeStringMap(value.env),
      enabled: typeof value.enabled === 'boolean' ? value.enabled : undefined,
      disabled: typeof value.disabled === 'boolean' ? value.disabled : undefined,
    }
  })
}

export const mcpService = {
  getConfigPath() {
    return mcpConfigPath()
  },

  getProjectConfigPath(projectId: string) {
    return resolveProjectMcpConfigPath(projectId)
  },

  getProjectIdByRoot(workspaceRoot?: string) {
    return resolveProjectIdByRoot(workspaceRoot)
  },

  listConfiguredServers() {
    scheduleCodeReviewGraphSetup()
    return loadServers()
  },

  async listServers(): Promise<McpServerSummary[]> {
    scheduleCodeReviewGraphSetup()
    const servers = loadServers()
    const summaries = servers.map((server) => {
      const key = summaryCacheKey(server)
      const fingerprint = serverFingerprint(server)
      const cached = mcpSummaryCache.get(key)
      scheduleServerSummaryRefresh(server)
      return cached?.fingerprint === fingerprint
        ? cached.summary
        : serverSummary(server, [], server.disabled ? 'disabled' : 'unknown')
    })
    return summaries
  },

  async listProjectServers(projectId: string): Promise<McpServerSummary[]> {
    const servers = loadServers(resolveProjectMcpConfigPath(projectId))
    const summaries = servers.map((server) => {
      const key = summaryCacheKey(server)
      const fingerprint = serverFingerprint(server)
      const cached = mcpSummaryCache.get(key)
      scheduleServerSummaryRefresh(server)
      return cached?.fingerprint === fingerprint
        ? cached.summary
        : serverSummary(server, [], server.disabled ? 'disabled' : 'unknown')
    })
    return summaries
  },

  async listEnabledTools(workspaceRoot?: string): Promise<McpToolCatalogItem[]> {
    scheduleCodeReviewGraphSetup()
    const projectId = resolveProjectIdByRoot(workspaceRoot)
    const canStartServer = (server: McpServerConfig) => (
      server.id !== CODE_REVIEW_GRAPH_SERVER_ID || codeReviewGraphSetupState === 'ready'
    )
    const servers = [
      ...loadServers().filter((server) => !server.disabled && canStartServer(server)),
      ...(projectId
        ? loadServers(projectMcpConfigPath(projectId)).filter((server) => !server.disabled && canStartServer(server))
        : []),
    ]
    const toolLists = await Promise.all(servers.map(async (server) => {
      try {
        const tools = await listServerTools(server, workspaceRoot)
        return tools.map((tool) => ({ ...tool, serverId: server.id, serverName: server.name }))
      } catch {
        return [] as McpToolCatalogItem[]
      }
    }))
    return toolLists.flat()
  },

  async isServerAvailable(serverName: string, workspaceRoot?: string, requiredTools: string[] = []) {
    const server = loadServers().find((item) => item.id === serverName || item.name === serverName)
    if (!server || server.disabled) return false
    try {
      const tools = await listServerTools(server, workspaceRoot)
      const toolNames = new Set(tools.map((tool) => tool.name))
      return requiredTools.every((toolName) => toolNames.has(toolName))
    } catch {
      return false
    }
  },

  upsertServer(payload: McpServerUpdatePayload) {
    return this.upsertServerInPath(payload, mcpConfigPath())
  },

  upsertProjectServer(projectId: string, payload: McpServerUpdatePayload) {
    return this.upsertServerInPath(payload, resolveProjectMcpConfigPath(projectId))
  },

  deleteServer(id: string) {
    this.deleteServerInPath(id, mcpConfigPath())
  },

  deleteProjectServer(projectId: string, id: string) {
    this.deleteServerInPath(id, resolveProjectMcpConfigPath(projectId))
  },

  async setServerDisabled(id: string, disabled: boolean): Promise<McpServerSummary> {
    return await this.setServerDisabledInPath(id, disabled, mcpConfigPath())
  },

  async setProjectServerDisabled(projectId: string, id: string, disabled: boolean): Promise<McpServerSummary> {
    return await this.setServerDisabledInPath(id, disabled, resolveProjectMcpConfigPath(projectId))
  },

  async importJson(text: string, options?: McpImportOptions): Promise<McpImportResult> {
    return await this.importJsonInPath(text, options, mcpConfigPath())
  },

  async importProjectJson(projectId: string, text: string, options?: McpImportOptions): Promise<McpImportResult> {
    return await this.importJsonInPath(text, options, resolveProjectMcpConfigPath(projectId))
  },

  upsertServerInPath(payload: McpServerUpdatePayload, configPath: string) {
    const servers = loadServers(configPath)
    const currentServer = payload.id ? servers.find((server) => server.id === payload.id) : undefined
    const editingBuiltIn = currentServer?.builtIn === true
    const isBuiltInIdentityUpdate = isBuiltInServerIdentity(payload)
    if (
      (editingBuiltIn && (!isGlobalConfigPath(configPath) || payload.name !== currentServer.name))
      || (isBuiltInIdentityUpdate && !editingBuiltIn)
    ) {
      throw new Error('系统内置 MCP 名称为保留名称，仅支持编辑配置、启用或禁用，不能删除')
    }
    const existingIndex = payload.id ? servers.findIndex((server) => server.id === payload.id) : -1
    const used = new Set(servers.map((server, index) => index === existingIndex ? '' : server.id).filter(Boolean))
    const current = existingIndex >= 0 ? servers[existingIndex] : undefined
    const normalized = normalizeServer({
      ...current,
      ...payload,
      id: payload.id || payload.name,
      updatedAt: now(),
    }, used)
    if (!normalized) throw new Error('MCP server name is required')
    if (existingIndex >= 0) servers.splice(existingIndex, 1, normalized)
    else servers.push(normalized)
    saveServers(servers, configPath)
    clearCachedStdioClient(normalized.id)
    clearMcpSummaryCache(normalized.id)
    return normalized
  },

  deleteServerInPath(id: string, configPath: string) {
    const servers = loadServers(configPath)
    const server = servers.find((item) => item.id === id)
    if (server?.builtIn) throw new Error('系统内置 MCP 不可删除')
    saveServers(servers.filter((item) => item.id !== id), configPath)
    clearCachedStdioClient(id)
    clearMcpSummaryCache(id)
  },

  async setServerDisabledInPath(id: string, disabled: boolean, configPath: string): Promise<McpServerSummary> {
    const servers = loadServers(configPath)
    const server = servers.find((item) => item.id === id)
    if (!server) throw new Error(`MCP server not found: ${id}`)
    server.disabled = disabled
    server.updatedAt = now()
    saveServers(servers, configPath)
    clearCachedStdioClient(id)
    clearMcpSummaryCache(id)
    const summary = serverSummary(server, [], disabled ? 'disabled' : 'unknown')
    if (!disabled) scheduleServerSummaryRefresh(server)
    return summary
  },

  async importJsonInPath(text: string, options: McpImportOptions | undefined, configPath: string): Promise<McpImportResult> {
    const imported = parseMcpServersJson(text, { docUrl: options?.docUrl })
    if (imported.some((server) => isBuiltInServerIdentity(server))) {
      throw new Error('系统内置 MCP 名称为保留名称，仅支持在全局设置中启用或禁用')
    }

    const configured = loadServers(configPath)
    const existing = options?.mode === 'replace'
      ? configured.filter((server) => server.builtIn)
      : configured
    const used = new Set(existing.map((server) => server.id))
    let importedCount = 0
    for (const raw of imported) {
      const existingIndex = raw.id ? existing.findIndex((server) => server.id === raw.id) : -1
      if (existingIndex >= 0) {
        const usedWithoutCurrent = new Set(existing.map((server, index) => index === existingIndex ? '' : server.id).filter(Boolean))
        const normalized = normalizeServer({ ...existing[existingIndex], ...raw }, usedWithoutCurrent)
        if (normalized) {
          existing[existingIndex] = normalized
          importedCount += 1
        }
      } else {
        const normalized = normalizeServer(raw, used)
        if (normalized) {
          existing.push(normalized)
          importedCount += 1
        }
      }
    }
    saveServers(existing, configPath)
    for (const server of stdioClientCache.values()) {
      server.client.close()
    }
    stdioClientCache.clear()
    const saved = loadServers(configPath)
    return {
      servers: await Promise.all(saved.map((server) => summarizeServer(server))),
      importedCount,
    }
  },

  async callTool(payload: McpCallToolPayload) {
    const projectServers = payload.projectId
      ? loadServers(resolveProjectMcpConfigPath(payload.projectId))
      : []
    const server = projectServers.find((item) => item.id === payload.server || item.name === payload.server)
      ?? loadServers().find((item) => item.id === payload.server || item.name === payload.server)
    if (!server) throw new Error(`MCP server not found: ${payload.server}`)
    return await callServerTool(
      server,
      payload.tool,
      payload.arguments ?? {},
      payload.workspaceRoot,
    )
  },
}
