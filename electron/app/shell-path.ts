import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/**
 * 「给子进程补一份全局环境」的唯一实现。
 *
 * ------------------------------------------------------------------ 为什么需要它
 *
 * 从 Finder / Dock / LaunchServices 启动的**打包应用**只继承系统最小环境：
 * 实测线上包主进程的 `PATH` 就是 `/usr/bin:/bin:/usr/sbin:/sbin`，
 * 既没有 homebrew，也没有 nvm / pyenv / volta。开发时之所以看不出来，
 * 是因为 `pnpm dev` 是从终端拉起的，PATH 直接继承自用户终端（带 nvm 等）。
 *
 * 这会造成一类「开发正常、打包失效」的故障，且**报错位置很有迷惑性**：
 *
 *   - 需要**经 shell 执行**的路径（`zsh -lc 'source ~/.zshrc; <命令>'`）通常没事 ——
 *     shell 配置会把 PATH 补回来；
 *   - 而**绕过 shell、直接 spawn 绝对路径**的路径会挂：典型是 nvm 下的全局包，
 *     它们多是 `#!/usr/bin/env node` 脚本。绝对路径照样能 execve 到脚本本身，
 *     但脚本内的 `env node` 要在**继承的 PATH** 里找 node —— 那里面没有，
 *     于是子进程以 127 退出（stderr: `env: node: No such file or directory`）。
 *     飞书通道的 `lark-cli`（`@larksuite/cli` 的 run.js）正是这一类。
 *
 * 因此凡是「不经过用户 shell 直接执行外部程序」的地方，都应当用它补齐 PATH。
 *
 * ------------------------------------------------------------------ 补什么、什么顺序
 *
 * 优先级从高到低：
 *   1. `extraPath`：调用方从**登录 shell** 里读回来的 PATH（最贴近用户终端的那一份，
 *      连 nvm 的默认版本都一致）。没有就跳过；
 *   2. 进程自身的 PATH：保留原样，不删任何条目（不在此处插手 nvm 版本选择语义）；
 *   3. 静态兜底：homebrew 两个前缀、系统目录，以及从磁盘扫出来的
 *      nvm / fnm 各版本 bin（按版本号降序）、volta / asdf / ~/.local/bin。
 *
 * 第 3 步是「登录 shell 也起不来」时的最后一道保险 —— 目标不是复刻 `nvm use` 的
 * 选择规则，而是**先让 node 能被找到**。
 *
 * 与 `electron/agents/mcp-service.ts` 的 `getFallbackExecutableSearchPaths` 同源：
 * 那边是给 MCP / code-review-graph 找可执行文件，这里是给「直接 spawn 的子进程」造 PATH。
 * 两处场景不同（一个是查找，一个是继承），但兜底目录集合一致，改动时请一起看。
 */

/** 系统级兜底前缀（开发机与用户的 shell 配置里通常都有，这里只作保底）。 */
const SYSTEM_FALLBACK_PATHS = [
  '/opt/homebrew/bin',
  '/opt/homebrew/sbin',
  '/usr/local/bin',
  '/usr/bin',
  '/bin',
  '/usr/sbin',
  '/sbin',
]

/** 展开 `~` / `~/xxx`（配置里用波浪号写更直观）。 */
function expandHomePath(value: string): string {
  const home = os.homedir()
  if (value === '~') return home
  if (value.startsWith('~/')) return path.join(home, value.slice(2))
  return value
}

function listExistingDirectories(root: string): string[] {
  try {
    if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) return []
    return fs.readdirSync(root)
      .map((name) => path.join(root, name))
      .filter((item) => {
        try {
          return fs.statSync(item).isDirectory()
        } catch {
          return false
        }
      })
  } catch {
    return []
  }
}

/** 只用于排序：把 `v22.18.0` 压成一个可比较的数字，取不到版本号的排最后。 */
function parseNodeVersionNumber(dir: string): number {
  const match = path.basename(dir).match(/^v?(\d+)\.(\d+)\.(\d+)/)
  if (!match) return 0
  return Number(match[1]) * 1_000_000 + Number(match[2]) * 1_000 + Number(match[3])
}

function byVersionDescending(a: string, b: string): number {
  return parseNodeVersionNumber(b) - parseNodeVersionNumber(a)
}

/** 扫描磁盘上的 node 版本管理器目录（新版本在前）。 */
function nodeManagerPaths(): string[] {
  const home = os.homedir()
  const nvmVersionBins = listExistingDirectories(path.join(home, '.nvm', 'versions', 'node'))
    .sort(byVersionDescending)
    .map((dir) => path.join(dir, 'bin'))
  const fnmVersionBins = listExistingDirectories(path.join(home, '.local', 'share', 'fnm', 'node-versions'))
    .sort(byVersionDescending)
    .map((dir) => path.join(dir, 'installation', 'bin'))

  return [
    '~/.local/bin',
    '~/.nvm/current/bin',
    ...nvmVersionBins,
    '~/.volta/bin',
    '~/.asdf/shims',
    ...fnmVersionBins,
  ].map(expandHomePath)
}

/**
 * 磁盘扫描结果的缓存。
 *
 * 同一次运行里 node 版本目录不会变，而这里可能被「每推送一次要跑好几条 CLI 命令」
 * 的路径反复调用 —— 每次都 readdir 一遍没必要。只缓存扫描结果，
 * `extraPath` / `process.env.PATH` 每次照旧实时拼接。
 */
let cachedFallbackPaths: string[] | null = null

function fallbackPaths(): string[] {
  if (!cachedFallbackPaths) {
    cachedFallbackPaths = [...SYSTEM_FALLBACK_PATHS, ...nodeManagerPaths()]
  }
  return cachedFallbackPaths
}

/**
 * 造一份「带全局环境」的 PATH 字符串（去重，保持首次出现的顺序）。
 *
 * Windows 下不插手：那边的 PATH 语义与「Finder 最小环境」这套问题无关，
 * 补进去只会引入意料之外的查找顺序。
 */
export function buildGlobalPath(extraPath = '', basePath = process.env.PATH ?? ''): string {
  if (process.platform === 'win32') return basePath || extraPath

  const delimiter = path.delimiter
  const seen = new Set<string>()
  const result: string[] = []

  for (const group of [extraPath, basePath, fallbackPaths().join(delimiter)]) {
    for (const raw of String(group ?? '').split(delimiter)) {
      const dir = raw.trim()
      if (!dir || seen.has(dir)) continue
      seen.add(dir)
      result.push(dir)
    }
  }

  return result.join(delimiter)
}

/**
 * 返回一份可作为子进程 `env` 的环境：在 `base` 之上补齐 PATH。
 *
 * 刻意**不改动 base 的其它变量**：本函数只回答「工具能不能被找到」，
 * 至于 NVM_DIR / NVM_BIN 这类会影响版本选择的状态变量，仍由各自的调用方按需清洗
 * （例如 `electron/bridge/handlers/app.ts` 的 buildEnvCheckEnv）。
 */
export function withGlobalShellEnv(
  base: NodeJS.ProcessEnv = process.env,
  extraPath = '',
): NodeJS.ProcessEnv {
  return {
    ...base,
    PATH: buildGlobalPath(extraPath, base.PATH ?? ''),
  }
}
