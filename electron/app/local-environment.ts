import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type {
  LocalBrewInfo,
  LocalBrewPackageInfo,
  LocalEnvironmentScanResult,
  LocalInstalledAppInfo,
  LocalInstalledAppsResult,
  LocalNodePackageInfo,
  LocalNodeVersionInfo,
  LocalNrmInfo,
  LocalNrmRegistryInfo,
  LocalNvmInfo,
  LocalToolInfo,
} from '@shared/bridge/ipc'

/**
 * 本机环境扫描（「环境-软件 → 本机已安装 / 本机已安装软件」两个 tab 的数据源）。
 *
 * 设计要点：
 *  - 只读：全部通过「读文件 + 读取式命令」拿信息，不写用户磁盘、不改任何配置；
 *  - 一次性：把所有命令拼成**一条** `zsh -lc` 脚本，用 `@@SECTION@@` 分隔各段输出。
 *    比逐条 spawn 快一个数量级（每条 zsh 启动都要重新 source .zshrc，单次 ~0.4s），
 *    也避免十几次进程创建把主进程事件循环拖慢；
 *  - 宽容：任一命令失败/缺失都只让对应分区为空，不抛错，界面按空态展示。
 */

/** 单次扫描的命令超时：brew 在冷缓存下也可能要几秒，给足 30 秒。 */
const SCAN_TIMEOUT_MS = 30_000
/** 结果缓存：同一进程内 30 秒内复用，避免用户连点刷新时反复扫描。 */
const SCAN_CACHE_TTL_MS = 30_000

/**
 * 与 app.ts 的 buildEnvCheckEnv 同一套清洗规则：source 用户 shell 配置以拿到 nvm / brew，
 * 但剔除继承来的 nvm 状态变量与版本目录，保证扫描结果 = 用户新开一个终端的真实环境。
 */
const PROFILE_PREFIX = 'source ~/.zshrc >/dev/null 2>&1 || true; source ~/.bash_profile >/dev/null 2>&1 || true; '

const SECTION_SEPARATOR = '@@FORGE_SECTION@@'

/** 待扫描的命令行工具：key 同时是可执行文件名。 */
const TOOL_SPECS: Array<{ key: string; name: string; versionArgs: string }> = [
  { key: 'node', name: 'Node.js', versionArgs: 'node -v' },
  { key: 'npm', name: 'npm', versionArgs: 'npm -v' },
  { key: 'pnpm', name: 'pnpm', versionArgs: 'pnpm -v' },
  { key: 'yarn', name: 'Yarn', versionArgs: 'yarn -v' },
  { key: 'nvm', name: 'NVM', versionArgs: 'nvm --version' },
  { key: 'nrm', name: 'NRM', versionArgs: 'nrm -V' },
  { key: 'brew', name: 'Homebrew', versionArgs: 'brew --version | head -n 1' },
  { key: 'git', name: 'Git', versionArgs: 'git --version' },
  { key: 'python3', name: 'Python3', versionArgs: 'python3 --version' },
  { key: 'pyenv', name: 'pyenv', versionArgs: 'pyenv --version' },
  { key: 'go', name: 'Go', versionArgs: 'go version' },
  { key: 'corepack', name: 'corepack', versionArgs: 'corepack -v' },
]

/**
 * 生成「输出 `key<TAB>值` 且必定带换行」的一行脚本。
 *
 * 为什么必须显式补换行：`command -v nvm`、`yarn -v` 这类命令在某些情况下**不输出任何内容**，
 * 若用 `printf 'key\t'; cmd`（无换行）写法，下一个分区头就会接到同一行上，
 * 导致分区被整体吞掉（曾出现版本号里混进 `@@FORGE_SECTION@@nrm` 的现象）。
 * 统一改成 `printf 'key\t%s\n' "$(cmd)"`：命令替换本身会去掉尾部换行，printf 负责补回来。
 */
function emitLine(key: string, command: string) {
  return `printf '${key}\\t%s\\n' "$(${command} 2>/dev/null | head -n 1 || true)"`
}

/** 与 emitLine 同理，但值由多行折叠成一行（用于版本列表）。 */
function emitJoinedLine(key: string, command: string) {
  return `printf '${key}\\t%s\\n' "$(${command} 2>/dev/null | tr '\\n' ',' || true)"`
}

/**
 * 构造扫描脚本。
 *
 * 每段输出都用 `@@名称@@` 头紧跟内容，段内再失败也不会污染其它段；
 * nvm 相关段落统一先 `command -v nvm` 判断，未加载时才按「$NVM_DIR/nvm.sh 是否存在」决定是否 source，
 * 避免 homebrew 的 nvm 包装层因为一次「检测」在用户磁盘上凭空建出目录（与 app.ts 里同一处坑）。
 */
function buildScanScript(): string {
  // nvm 加载放在最前面：工具分区里也要能读到 nvm 的版本
  const nvmLoader = [
    'if command -v nvm >/dev/null 2>&1; then',
    '  :;',
    'else',
    '  __forge_nvm_dir="${NVM_DIR:-$HOME/.nvm}";',
    '  if [ -e "${__forge_nvm_dir}/nvm.sh" ]; then',
    '    . "${__forge_nvm_dir}/nvm.sh" >/dev/null 2>&1 || true;',
    '  fi;',
    'fi;',
    'export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"',
  ].join('\n')

  const parts: string[] = [nvmLoader]
  parts.push(`echo "${SECTION_SEPARATOR}tools"`)
  for (const spec of TOOL_SPECS) {
    // 用 zsh 的 `whence -p` 强制走 PATH 查找：`command -v` 对 shell 函数会回显函数名（如 pyenv），
    // 那样拿不到真实可执行文件路径；只保留绝对路径结果，界面才好直接复制。
    parts.push(`printf '${spec.key}\\t%s\\n' "$(whence -p ${spec.key} 2>/dev/null || true)"`)
    parts.push(emitLine(`${spec.key}:version`, spec.versionArgs))
  }

  // nvm：版本、根目录、当前版本、default 别名、已安装版本列表（只读目录，不跑 nvm ls 以免等待网络）
  parts.push(`echo "${SECTION_SEPARATOR}nvm"`)
  parts.push(emitLine('nvm.dir', 'echo "${NVM_DIR:-$HOME/.nvm}"'))
  parts.push(emitLine('nvm.current', 'nvm current'))
  parts.push(`printf 'nvm.default\\t%s\\n' "$(nvm alias default 2>/dev/null | sed -n 's/^default -> \\([^ ]*\\).*/\\1/p' | head -n 1 || true)"`)
  parts.push(emitJoinedLine('nvm.versions', 'ls -1 "${NVM_DIR:-$HOME/.nvm}/versions/node"'))

  // nrm：当前镜像源 + 镜像源列表（nrm ls 会访问网络，失败时只有 current 可用）
  parts.push(`echo "${SECTION_SEPARATOR}nrm"`)
  parts.push(emitLine('nrm.current', 'nrm current'))
  parts.push(`echo 'nrm.list'`)
  parts.push(`nrm ls 2>/dev/null || true`)

  // brew：前缀 + formula / cask 列表（--versions 输出「名字 版本」，版本可能含多列）
  parts.push(`echo "${SECTION_SEPARATOR}brew"`)
  parts.push(emitLine('brew.prefix', 'brew --prefix'))
  parts.push(emitLine('brew.version', 'brew --version'))
  parts.push(`echo 'brew.formulae'`)
  parts.push(`brew list --formula --versions 2>/dev/null || true`)
  parts.push(`echo 'brew.casks'`)
  parts.push(`brew list --cask --versions 2>/dev/null || true`)

  // 全局 Node 包：npm 用 --json 便于解析；pnpm 无全局包时输出一行提示文本，解析时按 JSON 解析失败即跳过
  parts.push(`echo "${SECTION_SEPARATOR}nodePackages"`)
  parts.push(`echo 'npm-global'`)
  parts.push(`npm ls -g --depth=0 --json 2>/dev/null || true`)
  parts.push(`echo 'pnpm-global'`)
  parts.push(`pnpm ls -g --depth=0 --json 2>/dev/null || true`)

  return `${PROFILE_PREFIX}${parts.join('\n')}`
}

/**
 * 剔除从应用进程继承来的 nvm 版本目录。
 *
 * 与 app.ts 的 sanitizeEnvCheckPath 同一处坑：应用自身 PATH 可能带着
 * `/…/.nvm/versions/node/v20.19.2/bin`（从跑过 `nvm use` 的终端 / IDE 启动），
 * nvm.sh 加载后 `nvm_auto use` 只认 `which node`，会让继承来的旧版本覆盖 `nvm alias default`，
 * 于是「当前版本」显示成用户并不在用的那个版本。剔掉这些目录后结果与新开终端一致。
 */
function sanitizeInheritedPath(rawPath: string): string {
  const home = os.homedir()
  return rawPath
    .split(':')
    .filter((dir) => {
      if (!dir) return false
      if (dir.startsWith(`${home}/.nvm/versions/node/`)) return false
      return true
    })
    .join(':')
}

/** 环境变量清洗 + shell 固定为 zsh，和 app.ts 的环境校验保持一致的语义。 */
function buildScanEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  delete env.NVM_BIN
  delete env.NVM_INC
  const nvmDir = (env.NVM_DIR || '').trim()
  delete env.NVM_DIR
  // 仅当用户确实使用自定义 nvm 目录（~/.nvm 不可用）时才保留，避免误伤自定义安装。
  if (nvmDir && nvmDir !== path.join(os.homedir(), '.nvm')) env.NVM_DIR = nvmDir
  env.SHELL = '/bin/zsh'
  // 兜底补上 brew 的两个标准前缀：应用从 Finder 启动时继承的 PATH 往往不含它们，
  // 不补的话「本机已安装」会把已经装好的 brew / pyenv 报成未安装。
  env.PATH = `/opt/homebrew/bin:/usr/local/bin:${sanitizeInheritedPath(env.PATH || '')}`
  return env
}

function runScanScript(script: string): Promise<{ stdout: string; failed: boolean }> {
  return new Promise((resolve) => {
    const child = spawn('/bin/zsh', ['-lc', script], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: buildScanEnv(),
    })
    let stdout = ''
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try {
        child.kill('SIGTERM')
      } catch {
        /* ignore */
      }
      resolve({ stdout, failed: true })
    }, SCAN_TIMEOUT_MS)

    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString()
    })
    child.on('error', () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ stdout: '', failed: true })
    })
    child.on('close', () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ stdout, failed: false })
    })
  })
}

/** 按分隔符把整段输出切成「分区名 → 行数组」。 */
function splitSections(stdout: string): Map<string, string[]> {
  const sections = new Map<string, string[]>()
  let current = ''
  for (const line of stdout.split(/\r?\n/)) {
    if (line.startsWith(SECTION_SEPARATOR)) {
      current = line.slice(SECTION_SEPARATOR.length).trim()
      sections.set(current, [])
      continue
    }
    if (!current) continue
    sections.get(current)?.push(line)
  }
  return sections
}

/** 读取工具分区：`<key>` 行是可执行文件路径，`<key>:version` 行是版本输出。 */
function parseTools(lines: string[]): LocalToolInfo[] {
  const paths = new Map<string, string>()
  const versions = new Map<string, string>()
  for (const line of lines) {
    const tabIndex = line.indexOf('\t')
    if (tabIndex < 0) continue
    const key = line.slice(0, tabIndex).trim()
    const value = line.slice(tabIndex + 1).trim()
    if (key.endsWith(':version')) versions.set(key.slice(0, -':version'.length), value)
    else paths.set(key, value)
  }

  return TOOL_SPECS.map((spec) => {
    const toolPath = paths.get(spec.key) || null
    const rawVersion = versions.get(spec.key) || ''
    const version = rawVersion || null
    return {
      key: spec.key,
      name: spec.name,
      version,
      installed: Boolean(toolPath || rawVersion),
      // 路径由 `whence -p` 给出，只会是 PATH 里的真实可执行文件；其余形态（函数名等）当没找到。
      path: toolPath && toolPath.startsWith('/') ? toolPath : null,
    }
  })
}

function parseNvm(lines: string[], tools: LocalToolInfo[]): LocalNvmInfo {
  const value = (key: string) => {
    const row = lines.find((line) => line.startsWith(`${key}\t`))
    return row ? row.slice(key.length + 1).trim() : ''
  }

  const dir = value('nvm.dir') || path.join(os.homedir(), '.nvm')
  const current = value('nvm.current') || null
  const defaultAlias = value('nvm.default') || null
  const versionsRaw = value('nvm.versions')
  const versions: LocalNodeVersionInfo[] = versionsRaw
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
    .map((version) => ({
      version,
      path: path.join(dir, 'versions', 'node', version),
      current: version === current,
      // default 别名可能是 22 / 22.18 / v22.18.0，做前缀匹配
      isDefault: Boolean(defaultAlias) && (
        version === defaultAlias
        || version === `v${defaultAlias}`
        || version.startsWith(`v${defaultAlias}.`)
      ),
    }))
  // 稳定排序：版本号降序（新的在前），便于界面直接展示
  versions.sort((a, b) => b.version.localeCompare(a.version, undefined, { numeric: true }))

  const nvmTool = tools.find((tool) => tool.key === 'nvm')
  return {
    installed: Boolean(nvmTool?.installed),
    version: nvmTool?.version ?? null,
    dir,
    current,
    defaultAlias,
    versions,
  }
}

function parseNrm(lines: string[], tools: LocalToolInfo[]): LocalNrmInfo {
  const currentRow = lines.find((line) => line.startsWith('nrm.current\t'))
  const rawCurrent = currentRow ? currentRow.slice('nrm.current\t'.length).trim() : ''
  // `nrm current` 的原文是 "You are using mipm registry."，只取镜像源名
  const currentMatch = rawCurrent.match(/using\s+(\S+)\s+registry/i)
  const current = currentMatch ? currentMatch[1] : null

  const registries: LocalNrmRegistryInfo[] = []
  for (const line of lines) {
    // `nrm ls` 形如：`* company --------- https://registry.example.com/...`
    const match = line.match(/^\s*(\*?)\s*([A-Za-z0-9._-]+)\s*-+\s*(https?:\/\/\S+)\s*$/)
    if (!match) continue
    registries.push({
      name: match[2],
      url: match[3].replace(/\/+$/, ''),
      isCurrent: match[1] === '*' || match[2] === current,
    })
  }

  const nrmTool = tools.find((tool) => tool.key === 'nrm')
  return {
    installed: Boolean(nrmTool?.installed),
    version: nrmTool?.version ?? null,
    current,
    registries,
  }
}

/** `brew list --versions` 输出 `名字 版本 [旧版本…]`，只保留最新（第一列版本组合）。 */
function parseBrewPackages(lines: string[], kind: LocalBrewPackageInfo['kind']): LocalBrewPackageInfo[] {
  return lines
    .map((line) => line.trim())
    .filter(Boolean)
    .flatMap((line) => {
      const [name, ...versions] = line.split(/\s+/)
      if (!name || versions.length === 0) return []
      return [{ name, version: versions.join(' '), kind }]
    })
}

function parseBrew(lines: string[], tools: LocalToolInfo[]): LocalBrewInfo {
  const value = (key: string) => {
    const row = lines.find((line) => line.startsWith(`${key}\t`))
    return row ? row.slice(key.length + 1).trim() : ''
  }

  const formulae: string[] = []
  const casks: string[] = []
  let bucket: string[] | null = null
  for (const line of lines) {
    if (line.trim() === 'brew.formulae') {
      bucket = formulae
      continue
    }
    if (line.trim() === 'brew.casks') {
      bucket = casks
      continue
    }
    if (line.startsWith('brew.')) {
      bucket = null
      continue
    }
    if (bucket) bucket.push(line)
  }

  const brewTool = tools.find((tool) => tool.key === 'brew')
  const prefix = value('brew.prefix') || null
  const version = value('brew.version') || brewTool?.version || null
  return {
    installed: Boolean(brewTool?.installed),
    version,
    prefix,
    formulae: parseBrewPackages(formulae, 'formula'),
    casks: parseBrewPackages(casks, 'cask'),
  }
}

/** 解析 `npm/pnpm ls -g --json` 的输出；两个来源都是 `dependencies` 映射。 */
function parseNodePackages(lines: string[]): LocalNodePackageInfo[] {
  const buckets: Array<{ manager: string; payload: string }> = []
  let manager = ''
  let buffer: string[] = []
  const flush = () => {
    if (manager && buffer.length) buckets.push({ manager, payload: buffer.join('\n') })
    buffer = []
  }

  for (const line of lines) {
    if (line.trim() === 'npm-global') {
      flush()
      manager = 'npm'
      continue
    }
    if (line.trim() === 'pnpm-global') {
      flush()
      manager = 'pnpm'
      continue
    }
    buffer.push(line)
  }
  flush()

  const packages: LocalNodePackageInfo[] = []
  const seen = new Set<string>()
  for (const bucket of buckets) {
    let parsed: unknown
    try {
      parsed = JSON.parse(bucket.payload.trim() || '{}')
    } catch {
      continue
    }
    // pnpm 在无全局包时返回数组（[{ path, dependencies: {} }]），npm 返回对象
    const candidates = Array.isArray(parsed) ? parsed : [parsed]
    for (const candidate of candidates) {
      const dependencies = (candidate as { dependencies?: Record<string, { version?: unknown }> } | null)?.dependencies
      if (!dependencies || typeof dependencies !== 'object') continue
      for (const [name, info] of Object.entries(dependencies)) {
        const version = info && typeof info === 'object' && typeof info.version === 'string' ? info.version : ''
        if (!version || seen.has(`${bucket.manager}:${name}`)) continue
        seen.add(`${bucket.manager}:${name}`)
        packages.push({ name, version, manager: bucket.manager })
      }
    }
  }

  return packages.sort((a, b) => a.name.localeCompare(b.name))
}

function emptyEnvironmentResult(errors: string[], scannedAt: number): LocalEnvironmentScanResult {
  return {
    ok: errors.length === 0,
    scannedAt,
    tools: TOOL_SPECS.map((spec) => ({
      key: spec.key,
      name: spec.name,
      version: null,
      installed: false,
      path: null,
    })),
    nvm: {
      installed: false,
      version: null,
      dir: path.join(os.homedir(), '.nvm'),
      current: null,
      defaultAlias: null,
      versions: [],
    },
    nrm: { installed: false, version: null, current: null, registries: [] },
    brew: { installed: false, version: null, prefix: null, formulae: [], casks: [] },
    nodePackages: [],
    errors,
  }
}

let environmentCache: { at: number; result: LocalEnvironmentScanResult } | null = null
let environmentInflight: Promise<LocalEnvironmentScanResult> | null = null

/** 扫描本机开发环境；force=true 时跳过 30 秒内的缓存。 */
export async function scanLocalEnvironment(options: { force?: boolean } = {}): Promise<LocalEnvironmentScanResult> {
  const now = Date.now()
  if (!options.force && environmentCache && now - environmentCache.at < SCAN_CACHE_TTL_MS) {
    return environmentCache.result
  }
  if (environmentInflight) return environmentInflight

  environmentInflight = (async () => {
    const { stdout, failed } = await runScanScript(buildScanScript())
    const errors: string[] = []
    if (failed && !stdout.trim()) {
      errors.push('扫描命令执行失败或超时')
      const result = emptyEnvironmentResult(errors, Date.now())
      environmentCache = { at: Date.now(), result }
      return result
    }

    const sections = splitSections(stdout)
    const tools = parseTools(sections.get('tools') ?? [])
    const result: LocalEnvironmentScanResult = {
      ok: true,
      scannedAt: Date.now(),
      tools,
      nvm: parseNvm(sections.get('nvm') ?? [], tools),
      nrm: parseNrm(sections.get('nrm') ?? [], tools),
      brew: parseBrew(sections.get('brew') ?? [], tools),
      nodePackages: parseNodePackages(sections.get('nodePackages') ?? []),
      errors,
    }
    if (failed) errors.push('部分扫描命令超时，结果可能不完整')
    environmentCache = { at: Date.now(), result }
    return result
  })().finally(() => {
    environmentInflight = null
  })

  return environmentInflight
}

// ---------------------------------------------------------------------------
// 本机已安装的 macOS 应用
// ---------------------------------------------------------------------------

/** 扫描的应用目录：/Applications、~/Applications 与 /Applications/Utilities。 */
function appDirectories(): Array<{ dir: string; location: string }> {
  const home = os.homedir()
  return [
    { dir: '/Applications', location: '/Applications' },
    { dir: path.join(home, 'Applications'), location: '~/Applications' },
    { dir: '/Applications/Utilities', location: '/Applications/Utilities' },
  ]
}

interface AppPlistInfo {
  bundleId: string | null
  version: string | null
  /**
   * Info.plist 里声明的名称（CFBundleDisplayName → CFBundleName）。
   * 仅作系统显示名取不到时的兜底：本地化名称不在 Info.plist 里，见 readAppDisplayNames。
   */
  displayName: string | null
  /** Info.plist 里声明的图标文件名（可能不带扩展名），供查找 .icns 用 */
  iconFile: string | null
}

/** plutil 读取失败时的空结果，避免每处都重复字面量。 */
function emptyAppPlistInfo(): AppPlistInfo {
  return { bundleId: null, version: null, displayName: null, iconFile: null }
}

/**
 * 用 plutil 把 Info.plist 转 JSON 后取字段：比正则解析二进制 plist 可靠。
 *
 * 注意：这里读到的 CFBundleName / CFBundleDisplayName 是「开发时写死的那份」。
 * 大量应用把真正的中文名放在 `Contents/Resources/<语言>.lproj/InfoPlist.strings` 里
 * （微信开发者工具的 Info.plist 里就叫 `wechatwebdevtools`，中文名只存在于 zh_CN.lproj），
 * 所以这里的值只当兜底，主名称由 readAppDisplayNames 向系统要。
 */
function readAppPlist(appPath: string): Promise<AppPlistInfo> {
  return new Promise((resolve) => {
    const plistPath = path.join(appPath, 'Contents', 'Info.plist')
    const child = spawn('/usr/bin/plutil', ['-convert', 'json', '-o', '-', plistPath], {
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    let stdout = ''
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString()
    })
    child.on('error', () => resolve(emptyAppPlistInfo()))
    child.on('close', () => {
      try {
        const info = JSON.parse(stdout) as Record<string, unknown>
        const text = (value: unknown) => (typeof value === 'string' && value.trim() ? value : null)
        resolve({
          bundleId: text(info.CFBundleIdentifier),
          version: text(info.CFBundleShortVersionString) ?? text(info.CFBundleVersion),
          displayName: text(info.CFBundleDisplayName) ?? text(info.CFBundleName),
          iconFile: text(info.CFBundleIconFile),
        })
      } catch {
        resolve(emptyAppPlistInfo())
      }
    })
  })
}

/**
 * 取一批 .app 的系统显示名（`微信开发者工具` / `微信` / `网易云音乐` …）。
 *
 * 为什么不用 Info.plist 里的名字：那是开发时写死的一份，本地化名称放在
 * `Contents/Resources/<语言>.lproj/InfoPlist.strings` 里，而「用户当前语言该取哪个 .lproj」
 * 这套解析是 macOS 自己的事——`NSFileManager.displayName(atPath:)` 就是 Finder 显示名的来源
 * （与 `mdls kMDItemDisplayName` 一致）。自己拼 lproj / 读 strings 会在
 * zh-Hans / zh_CN / zh-Hans-CN / Base + en 的差异上不断踩坑，直接问系统最稳。
 *
 * 实现走一次 osascript（JXA）批量调用，把全部路径作为 argv 传入、JSON 返回：
 * 一次进程启动覆盖所有 App，避免 30 多次 fork；取不到名字的项直接不出现在结果里，
 * 由调用方回退到 Info.plist 名 / 目录名。
 */
function readAppDisplayNames(appPaths: string[]): Promise<Map<string, string>> {
  const names = new Map<string, string>()
  if (process.platform !== 'darwin' || !appPaths.length) return Promise.resolve(names)

  // 名字本身可能带引号，JSON.stringify 负责转义，脚本里用 JSON.parse 还原。
  const script = [
    "ObjC.import('Foundation')",
    'function run(argv) {',
    '  const fm = $.NSFileManager.defaultManager',
    '  const result = {}',
    '  for (const target of argv) {',
    '    const name = fm.displayNameAtPath($(target))',
    "    if (!name.isNil()) result[target] = ObjC.unwrap(name)",
    '  }',
    '  return JSON.stringify(result)',
    '}',
  ].join('\n')

  return new Promise((resolve) => {
    const child = spawn('/usr/bin/osascript', ['-l', 'JavaScript', '-e', script, ...appPaths], {
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    let stdout = ''
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString()
    })
    child.on('error', () => resolve(names))
    child.on('close', () => {
      try {
        const parsed = JSON.parse(stdout.trim() || '{}') as Record<string, unknown>
        for (const [key, value] of Object.entries(parsed)) {
          if (typeof value === 'string' && value.trim()) names.set(key, value.trim())
        }
      } catch {
        // 解析失败：全部回退到 Info.plist 名 / 目录名
      }
      resolve(names)
    })
  })
}

/** 图标缓存：同一个 App 在 30 秒内的重复扫描直接复用，避免反复 sips。 */
const appIconCache = new Map<string, string | null>()
let appsCache: { at: number; result: LocalInstalledAppsResult } | null = null
let appsInflight: Promise<LocalInstalledAppsResult> | null = null

/**
 * 取 .app 的图标并转成 PNG dataURL。
 *
 * macOS 取图标的常规手段 `NSWorkspace` 只在主进程可用、且需要原生模块，
 * 这里改用 `sips`：把 .icns 转成 64px PNG 再读成 base64。
 * 注意 sips 的 `--out` 不接受 `-`（会报 bad parameter），只能先写临时文件再读；
 * 临时文件放在系统临时目录，读完立即删除，不在用户磁盘留下痕迹。
 * 找不到 .icns 时返回 null，界面回退到首字母头像，不影响列表可用性。
 */
function readAppIcon(appPath: string, iconFile: string | null): Promise<string | null> {
  const cached = appIconCache.get(appPath)
  if (cached !== undefined) return Promise.resolve(cached)

  const resourcesDir = path.join(appPath, 'Contents', 'Resources')
  const candidates: string[] = []
  if (iconFile) {
    candidates.push(path.join(resourcesDir, iconFile))
    if (!iconFile.toLowerCase().endsWith('.icns')) {
      candidates.push(path.join(resourcesDir, `${iconFile}.icns`))
    }
  }
  candidates.push(path.join(resourcesDir, 'icon.icns'), path.join(resourcesDir, 'AppIcon.icns'))

  return (async () => {
    for (const source of candidates) {
      const exists = await fs.access(source).then(() => true).catch(() => false)
      if (!exists) continue
      const dataUrl = await convertIcnsToPngDataUrl(source)
      if (dataUrl) {
        appIconCache.set(appPath, dataUrl)
        return dataUrl
      }
    }
    appIconCache.set(appPath, null)
    return null
  })()
}

/** 把一张 .icns 转成 64px PNG 的 dataURL；失败返回 null。 */
async function convertIcnsToPngDataUrl(source: string): Promise<string | null> {
  const target = path.join(os.tmpdir(), `8-forge-app-icon-${randomUUID()}.png`)
  const converted = await new Promise<boolean>((resolve) => {
    const child = spawn('/usr/bin/sips', ['-s', 'format', 'png', '-Z', '64', source, '--out', target], {
      stdio: ['ignore', 'ignore', 'ignore'],
    })
    child.on('error', () => resolve(false))
    child.on('close', (code) => resolve(code === 0))
  })
  if (!converted) return null

  try {
    const buffer = await fs.readFile(target)
    if (!buffer.length) return null
    return `data:image/png;base64,${buffer.toString('base64')}`
  } catch {
    return null
  } finally {
    await fs.rm(target, { force: true }).catch(() => undefined)
  }
}

/** 扫描本机已安装的 .app；force=true 时跳过 30 秒内的缓存。 */
export async function scanLocalApps(options: { force?: boolean } = {}): Promise<LocalInstalledAppsResult> {
  const now = Date.now()
  if (!options.force && appsCache && now - appsCache.at < SCAN_CACHE_TTL_MS) {
    return appsCache.result
  }
  if (appsInflight) return appsInflight

  appsInflight = (async () => {
    const apps: LocalInstalledAppInfo[] = []
    const errors: string[] = []
    const seen = new Set<string>()
    /** 待补齐信息的候选：先只做目录列举，拿到全量路径后再统一向系统要显示名。 */
    const candidates: Array<{ appPath: string; folderName: string; location: string }> = []

    for (const { dir, location } of appDirectories()) {
      const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => null)
      if (!entries) continue
      for (const entry of entries) {
        if (!entry.name.endsWith('.app')) continue
        const appPath = path.join(dir, entry.name)
        if (seen.has(appPath)) continue
        seen.add(appPath)
        candidates.push({ appPath, folderName: entry.name.replace(/\.app$/, ''), location })
      }
    }

    // 系统显示名（本地化后的中文名等）一次性取完：osascript 只启动一次进程。
    const displayNames = await readAppDisplayNames(candidates.map(item => item.appPath))

    for (const { appPath, folderName, location } of candidates) {
      // 先读 Info.plist 拿到图标文件名，再按名字找 .icns；找不到时回退到 icon.icns
      const plist = await readAppPlist(appPath)
      const icon = await readAppIcon(appPath, plist.iconFile)
      apps.push({
        // 优先级：系统显示名 → Info.plist 名称 → 目录名。
        // 目录名最后兜底，形如 wechatwebdevtools 的目录也能显示成「微信开发者工具」。
        name: displayNames.get(appPath) || plist.displayName || folderName,
        path: appPath,
        bundleId: plist.bundleId,
        version: plist.version,
        location,
        iconDataUrl: icon,
      })
    }

    apps.sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'))
    const result: LocalInstalledAppsResult = {
      ok: errors.length === 0,
      scannedAt: Date.now(),
      apps,
      errors,
    }
    appsCache = { at: Date.now(), result }
    return result
  })().finally(() => {
    appsInflight = null
  })

  return appsInflight
}
