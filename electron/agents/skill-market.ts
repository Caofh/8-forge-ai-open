import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { net } from 'electron'
import { getAgentsDir, getAgentSkillsDir } from '../app/paths'
import { decodeProcessOutput } from '../app/platform/windows-process-output'
import { AgentErrors } from '../../shared/agents/errors'
import { invalidateCachedFile, readTextFileCached } from './fs-cache'
import { loadAgentConfig, saveAgentConfig } from './storage'
import {
  forgetSkillEntryPath,
  isValidSkillId,
  listSkills,
  normalizeSkillEntryPath,
  resolveSkillEntryFile,
  setSkillEntryPath,
} from './skill-storage'
import { extractZipEntries, findSkillEntryName, readZipEntries, stripCommonSkillRoot } from './zip-extract'
import { fetchSkillMarketItems, findCachedSkillMarketItem, resolveSkillMarketItem } from './online-skill-market'
import { compareSkillVersion, parseSkillMarkdownVersion } from '../../shared/agents/skill-market'
import type {
  SkillMarketEntry,
  SkillMarketItem,
  SkillMarketMutationResult,
} from '../../shared/agents/skill-market'

const SKILL_FILE = 'SKILL.md'
const DOWNLOAD_TIMEOUT_MS = 60_000
/**
 * 指令安装的超时。首次 `npx` 要下载整个包（dashi-ppt 这类带生成器的技能有几十 MB），
 * 给足 5 分钟；超时就杀掉整棵进程树，绝不让界面一直转「安装中…」。
 */
const COMMAND_INSTALL_TIMEOUT_MS = 5 * 60_000
/**
 * 与 electron/agents/tools/shell.ts 同一段 profile 前缀：应用从 Finder / Dock 启动时
 * 继承的 PATH 往往不含 nvm、brew 的 bin，直接跑 `npx` 会 command not found。
 * 先 source 用户 shell 配置，再补两个标准前缀兜底。
 */
const POSIX_PROFILE_PREFIX = 'source ~/.zshrc >/dev/null 2>&1 || true; source ~/.bash_profile >/dev/null 2>&1 || true; '
/** 解包时的临时目录前缀：以点开头，因此不会被 listSkills 当成一个 skill */
const TEMP_DIR_PREFIX = '.install-'
/**
 * 本机已安装版本的记录文件（`agents/skill-versions.json`）。
 *
 * 为什么不从磁盘上的 SKILL.md 反推版本：压缩包里的 frontmatter 只有 name / description，
 * 没有任何版本信息（见 2026-11 线上的 feishu-send-message.zip）。所以「当前版本」只能在
 * 安装 / 升级那一刻，把当时线上的 version 记下来，之后再拿来和线上比。
 *
 * 放在 agents 根目录而不是 skills 里面：skills 下每个子目录都是一个技能，多一个文件
 * 容易被误当成技能目录；放根目录也和 config.json 之类的平级，语义更清楚。
 */
const VERSIONS_FILE = 'skill-versions.json'

const ERROR_ITEM_NOT_FOUND = AgentErrors.SKILL_MARKET_ITEM_NOT_FOUND

function skillsRoot() {
  return getAgentSkillsDir()
}

function versionsPath() {
  return path.join(getAgentsDir(), VERSIONS_FILE)
}

/**
 * 读取「id → 已安装版本」记录。
 *
 * 只做最小防御：文件缺失 / 损坏 / 存了非对象都当成空记录。这份数据是纯展示辅助，
 * 读失败不该让整个插件市场列表报错（最多退化成「版本未知」）。
 */
function readInstalledVersions(): Record<string, string> {
  try {
    const raw = JSON.parse(fs.readFileSync(versionsPath(), 'utf-8')) as unknown
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
    const result: Record<string, string> = {}
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof value === 'string' && value.trim()) result[key] = value.trim()
    }
    return result
  } catch {
    return {}
  }
}

function writeInstalledVersions(versions: Record<string, string>) {
  try {
    fs.mkdirSync(path.dirname(versionsPath()), { recursive: true })
    fs.writeFileSync(versionsPath(), `${JSON.stringify(versions, null, 2)}\n`, 'utf-8')
  } catch {
    // 版本记录写失败不影响功能：下次还会按「版本未知」提示升级，重装一次即可修好。
  }
}

/** 记录某个 skill 安装后的版本；version 为空时不写入（线上没维护版本号，记也没意义）。 */
function rememberInstalledVersion(id: string, version: string) {
  const trimmed = version.trim()
  if (!trimmed) return
  const versions = readInstalledVersions()
  if (versions[id] === trimmed) return
  versions[id] = trimmed
  writeInstalledVersions(versions)
}

/** 卸载 / 删除一个 skill 时顺手清掉它的版本记录，避免下次重装读到旧值。 */
function forgetInstalledVersion(id: string) {
  const versions = readInstalledVersions()
  if (!(id in versions)) return
  delete versions[id]
  writeInstalledVersions(versions)
}

/**
 * 从**已安装的** `agents/skills/<id>/SKILL.md` 里读出版本号（读不到返回空串）。
 *
 * 只给 `cmd`（指令安装）用：那种方式由 npm 包直接写盘，客户端没有任何可靠的版本来源，
 * 包内 SKILL.md 里那一行版本就是唯一的事实来源（如 dashi-ppt 的 `当前版本: \`0.4.5\``）。
 * `zip` 方式不走这里，仍然只认 `skill-versions.json` 里记下的线上版本。
 *
 * 走 stat 指纹缓存（readTextFileCached）：列表每打开一次会给每一行读一遍，
 * 而这个文件只在安装 / 升级时变；cmd 安装成功后已显式 invalidateCachedFile，
 * 不会读到旧内容。
 */
function readVersionFromInstalledSkill(id: string): string {
  // 主入口不一定在根目录（可能被用户改成子目录里的文件），按解析结果读。
  const entry = resolveSkillEntryFile(skillsRoot(), id)
  if (!entry) return ''
  const content = readTextFileCached(entry.absolutePath)
  if (content === null) return ''
  return parseSkillMarkdownVersion(content)
}

function removeDirQuietly(dir: string) {
  try {
    fs.rmSync(dir, { recursive: true, force: true })
  } catch {
    // 清理失败不应掩盖真正的错误（下次安装会重新用随机目录名，不会撞车）
  }
}

/**
 * 下载 skill 压缩包。
 *
 * 地址来自服务端 `download_url`。服务端登记的地址有可能只写了 `http://`，而服务器
 * 只监听 443、80 端口连不上 —— 直接照抄地址会让「安装」在所有机器上必然失败。因此在
 * http 请求失败时自动升到 https 再试一次；两次都失败才把真实错误抛给界面。
 */
async function downloadSkillZip(url: string): Promise<Buffer> {
  const candidates = [url]
  const httpsUrl = url.startsWith('http://') ? `https://${url.slice('http://'.length)}` : ''
  if (httpsUrl) candidates.push(httpsUrl)

  const failures: string[] = []
  for (const candidate of candidates) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS)
    try {
      const response = await net.fetch(candidate, { signal: controller.signal })
      if (!response.ok) {
        failures.push(`${candidate} → HTTP ${response.status}`)
        continue
      }
      return Buffer.from(await response.arrayBuffer())
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      failures.push(`${candidate} → ${reason}`)
    } finally {
      clearTimeout(timer)
    }
  }
  throw new Error(`${AgentErrors.SKILL_DOWNLOAD_FAILED}:${failures.join(' | ')}`)
}

/**
 * 把压缩包解到 `<skills>/.install-xxxx`，校验通过后再整体 rename 成正式目录。
 *
 * 分两步是为了「装一半」不留残骸：解包 / 校验失败时删掉临时目录，正式目录完全没被碰过；
 * rename 与 skills 目录同一层，不会跨卷，因此是原子的。
 */
function installSkillPackage(item: SkillMarketItem, zipBuffer: Buffer) {
  const root = skillsRoot()
  const entries = stripCommonSkillRoot(readZipEntries(zipBuffer))
  const tempDir = path.join(root, `${TEMP_DIR_PREFIX}${randomUUID()}`)
  const targetDir = path.join(root, item.id)

  try {
    fs.mkdirSync(tempDir, { recursive: true })
    extractZipEntries(entries, tempDir)
    // 主入口不一定在包根目录（第三方来源的包会把它放在子目录里），按包内实际位置校验。
    const entryName = findSkillEntryName(entries)
    if (!entryName) throw new Error(AgentErrors.SKILL_PACKAGE_INVALID)
    if (!fs.existsSync(path.join(tempDir, ...entryName.split('/')))) {
      throw new Error(AgentErrors.SKILL_PACKAGE_INVALID)
    }

    removeDirQuietly(targetDir)
    fs.renameSync(tempDir, targetDir)
  } catch (error) {
    removeDirQuietly(tempDir)
    throw error
  }

  // 覆盖安装后目录结构可能变了，之前手工配置的主入口路径不再可信，清掉回落到新的 SKILL.md。
  forgetSkillEntryPath(root, item.id)
  invalidateCachedFile(path.join(targetDir, SKILL_FILE))
  applyMarketEntryPath(root, item)
  return targetDir
}

/**
 * 把服务端登记的「主入口路径」写成这个 skill 在本机的主入口记录。
 *
 * 只在文件**真的存在**时才写：写一个不存在的路径会让这个技能从列表里消失，
 * 用户反而没法再把它改回来。文件不在时不动记录，交给 resolveSkillEntryFile
 * 的自动探测（根 SKILL.md → 目录里搜到的第一份）兜底 —— 至少技能是可用的。
 *
 * 根目录 `SKILL.md` 是默认值，不写记录（setSkillEntryPath 内部也会这么处理）。
 */
function applyMarketEntryPath(root: string, item: SkillMarketItem) {
  const entryPath = normalizeSkillEntryPath(item.entryPath)
  if (!entryPath || entryPath === SKILL_FILE) return
  const absolute = path.join(root, item.id, ...entryPath.split('/'))
  try {
    if (!fs.statSync(absolute).isFile()) return
  } catch {
    return
  }
  try {
    setSkillEntryPath(root, item.id, entryPath)
    invalidateCachedFile(absolute)
  } catch {
    // 写记录失败（目录权限、文件刚好被删）不该让「安装成功」变成失败：
    // 技能本身已经落在磁盘上了，入口最多退化成自动探测。
  }
}

/** POSIX 单引号包裹，避免路径里的空格 / `$` / 反引号被 shell 解释。 */
function shellQuote(value: string) {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

/**
 * 把服务端登记的安装指令，拼成一条可执行的命令。
 *
 * 约定（写在表里 `install_command` 列，仅 install_type=cmd 的条目有值）：
 *  - 指令里出现 `{dir}` 占位符 → 换成**本机** skills 目录。开发环境是 `~/8-forge-ai-dev/agents/skills`，
 *    生产是 `~/8-forge-ai/agents/skills`，所以绝不能把绝对路径固化在表里。
 *  - 既没有 `{dir}` 也没有 `--dir` → 自动补一个 `--dir <skills>`（各类 skill 安装器的通用参数）。
 *
 * 例：`npx dashi-ppt-skill@latest --dir {dir}` → `npx dashi-ppt-skill@latest --dir '/Users/x/8-forge-ai/agents/skills'`
 */
function buildInstallCommand(rawCommand: string) {
  const root = skillsRoot()
  const quotedRoot = shellQuote(root)
  const template = rawCommand.trim()
  /*
   * 先处理被引号包住的占位符：指令若写成 `--dir "{dir}"`，直接替换会得到 `--dir "'/path'"`
   * （引号里套引号），路径就错了。两种引号都吃掉，统一用我们自己拼的单引号。
   */
  // 用函数式替换：路径里的 `$` 在字符串替换里会被当成 `$&` 之类的占位符展开。
  const quotedPlaceholder = /(["'])\{dir\}\1/gi
  if (/\{dir\}/i.test(template)) {
    return template
      .replace(quotedPlaceholder, () => quotedRoot)
      .replace(/\{dir\}/gi, () => quotedRoot)
  }
  if (/(^|\s)--dir(\s|=|$)/.test(template)) return template
  return `${template} --dir ${quotedRoot}`
}

/**
 * 执行安装指令用的 shell。
 *
 * 与 electron/agents/tools/shell.ts 的 resolveRunCommandShell 保持同一套判定：
 * 用户 SHELL 本身是 zsh 就用它的绝对路径（Homebrew 装的 zsh 在 /opt/homebrew/bin 下，
 * 硬编码 /bin/zsh 会丢掉用户环境），否则退回 /bin/zsh —— 安装指令都是 POSIX 语法，
 * fish / csh 跑不了。
 */
function resolveInstallShell() {
  if (process.platform === 'win32') {
    return { command: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c'], profilePrefix: '' }
  }
  const shell = process.env.SHELL || ''
  const useZsh = shell.endsWith('/zsh') || shell === 'zsh'
  return {
    command: useZsh ? shell : '/bin/zsh',
    args: ['-lc'],
    profilePrefix: POSIX_PROFILE_PREFIX,
  }
}

/**
 * 指令安装：把安装指令交给用户自己的 shell 跑，装完再校验目录是否真的落到了
 * `agents/skills/<id>/SKILL.md`。
 *
 * 全程在后台子进程里执行（不弹终端窗口），界面只看到原来的「安装」按钮 —— 这正是需求里
 * 说的「用户无感知」。几个关键点：
 *
 * 1. **source 用户 profile**：应用从 Dock 启动时 PATH 里通常没有 nvm / brew 的 bin，
 *    `npx` 会直接 command not found。
 * 2. **npm_config_yes=true**：`npx` 首次运行会问「Ok to proceed? (y)」，没有 TTY 时
 *    这个交互会卡住（直到超时）。用环境变量让它自动确认，不改写服务端给的指令。
 * 3. **超时 + 杀进程树**：npx 会派生子进程，只 kill 父进程会留下孤儿把目录写一半。
 * 4. **装完必须校验**：命令 exit code 为 0 不等于装成功（安装器可能因参数不认而什么都没做），
 *    只有 `SKILL.md` 真的在才算装好，否则如实报错 —— 否则界面上会出现「已安装」但技能不可用。
 */
function runInstallCommand(rawCommand: string, id: string): Promise<void> {
  const command = buildInstallCommand(rawCommand)
  const targetDir = path.join(skillsRoot(), id)
  const targetFile = path.join(targetDir, SKILL_FILE)
  /*
   * 装之前目录是否已存在（= 这是「升级」而不是首次安装）。
   *
   * 用途只有一个：失败时的收尾。首次安装失败时安装器可能已经把半个目录写下去了，
   * 留着会让列表显示「已安装」而技能残缺 —— 这种情况直接删掉；
   * 但升级失败必须保留**原有那份**（用户至少还能继续用旧版本），所以已有目录时一律不动。
   * 与 zip 方式「先解到临时目录再原子 rename、失败不碰正式目录」是同一个目标。
   */
  const hadDirectoryBefore = fs.existsSync(targetDir)

  return new Promise<void>((resolve, reject) => {
    const runInShell = process.platform !== 'win32'
    const shell = resolveInstallShell()
    const child = spawn(
      shell.command,
      [...shell.args, `${shell.profilePrefix}${command}`],
      {
        cwd: os.homedir(),
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
        // POSIX 下自成进程组（detached），超时/失败时才能 kill 掉整棵 npx 进程树。
        detached: runInShell,
        env: {
          ...process.env,
          // 让 npx 在非交互环境里自动确认安装；已有值时不覆盖（用户可在自己的配置里关掉）。
          npm_config_yes: process.env.npm_config_yes ?? 'true',
          // 安装器有时会按 CI 判断是否输出进度条，这里不设 CI（npx 会因此拒绝执行），
          // 只用 NO_COLOR 去掉 ANSI 转义，报错文本才能原样展示给用户。
          NO_COLOR: '1',
          ...(runInShell ? { SHELL: shell.command } : {}),
        },
      },
    )

    let output = ''
    let settled = false
    /**
     * Windows 上这条命令经 cmd.exe 拉起（`npx` 是 .cmd），安装器的报错里混着
     * GBK 的本地化文案；按 UTF-8 直接 `chunk.toString()` 会得到一屏乱码，
     * 用户看到的就是「安装失败：锟斤拷」。这里走平台解码（mac 上等价于原实现）。
     */
    const append = (chunk: Buffer) => {
      // 只留尾部 4K：安装器的进度条 / npm 日志可能有几万行，全存下来没意义。
      output = (output + decodeProcessOutput(chunk)).slice(-4000)
    }

    /** 失败收尾：首次安装留下的半成品目录要清掉，已有目录（升级）绝不碰。 */
    const cleanupOnFailure = () => {
      if (hadDirectoryBefore) return
      removeDirQuietly(targetDir)
    }

    const finish = (fn: () => void) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      fn()
    }

    const fail = (reason: string) => {
      cleanupOnFailure()
      finish(() => reject(new Error(`${AgentErrors.SKILL_COMMAND_INSTALL_FAILED}:${reason}`)))
    }

    const killTree = () => {
      try {
        if (runInShell && child.pid) process.kill(-child.pid, 'SIGTERM')
        else child.kill('SIGTERM')
      } catch {
        /* ignore */
      }
    }

    const timer = setTimeout(() => {
      killTree()
      fail(`安装指令超时（${Math.round(COMMAND_INSTALL_TIMEOUT_MS / 60000)} 分钟）`)
    }, COMMAND_INSTALL_TIMEOUT_MS)

    child.stdout?.on('data', append)
    child.stderr?.on('data', append)
    child.on('error', (error) => {
      const reason = error instanceof Error ? error.message : String(error)
      fail(reason)
    })
    child.on('close', (code) => {
      if (code !== 0) {
        // 只取末尾 8 行：npm 的报错结论在最后，前面全是进度条。
        const reason = output.trim().split(/\r?\n/).slice(-8).join(' ').trim()
        fail(reason || `退出码 ${code}`)
        return
      }
      if (!fs.existsSync(targetFile)) {
        // 退出码 0 但目录里没有根 SKILL.md：安装器可能改名落盘、或参数不被识别而静默跳过。
        // 主入口在子目录的第三方包也接受，先按自动探测再看一次，仍找不到才算失败。
        const detected = resolveSkillEntryFile(skillsRoot(), id)
        if (detected) {
          invalidateCachedFile(detected.absolutePath)
          finish(() => resolve())
          return
        }
        // 这里必须报错 —— 否则界面显示「已安装」，技能实际不可用。
        fail(`指令执行完成，但未找到 skills/${id}/${SKILL_FILE}（安装器可能落到了别的目录名）`)
        return
      }
      // 目录是外部进程新建的，读缓存必须显式失效，否则「已安装」判定会读到旧快照。
      invalidateCachedFile(targetFile)
      finish(() => resolve())
    })
  })
}

function toEntry(
  item: SkillMarketItem,
  installedIds: Set<string>,
  enabledIds: string[],
  installedVersions: Record<string, string> = {},
): SkillMarketEntry {
  const installed = installedIds.has(item.id)
  /**
   * 本机已安装版本：
   * - `cmd`：以包内 `SKILL.md` 里写的版本为准（指令安装没有别的来源）；文件里没写版本时
   *   退回 `skill-versions.json` 的历史记录（这一条若曾用 zip 方式装过，那份记录仍然成立）。
   * - `zip`：只认安装时记下的线上版本，逻辑与改动前完全一致。
   */
  const installedVersion = installed
    ? (item.installType === 'cmd'
      ? (readVersionFromInstalledSkill(item.id) || installedVersions[item.id] || '')
      : (installedVersions[item.id] ?? ''))
    : ''
  return {
    ...item,
    installed,
    // 「已安装」与「已启用」是两件事：装了但没勾选时列表要显示「启用」而不是「停用」。
    enabled: installed && enabledIds.includes(item.id),
    installedVersion,
    /**
     * 升级按钮的显示条件：
     *  - 没装 → 按钮本来就是「安装」，不该再显示升级；
     *  - `cmd` 方式 → 只要装了就常驻。指令里的 `@latest` / 包自身版本由发布方控制，
     *    客户端既不知道装的是哪一版也无从比较，界面上因此也不显示「最新版本」；
     *  - `zip` 方式 → 已安装 + 线上有版本号 + 本机版本更低（版本未知按需要升级处理，
     *    理由见 SkillMarketEntry.hasUpdate 的注释）。
     */
    hasUpdate: item.installType === 'cmd'
      ? installed
      : installed
        && Boolean(item.version)
        && (!installedVersion || compareSkillVersion(installedVersion, item.version) < 0),
  }
}

/**
 * 「停用 / 启用」时目录里可能已经没有这一条了（服务端下架）。
 *
 * 这时不能因为「接口里找不到」就拒绝操作 —— 用户本机装着、界面上还显示着这个技能，
 * 他要的只是把开关关掉。因此按 id 补一条最小信息，功能上只用到 id，名称用 id 兜底。
 */
function fallbackItem(id: string): SkillMarketItem {
  return { id, name: id, description: '', downloadUrl: '', installCommand: '', installType: 'zip', entryPath: SKILL_FILE, version: '', usageGuide: '' }
}

/**
 * 拉取「技能」tab 的完整列表：线上目录 + 本机安装 / 启用 / 版本状态。
 *
 * 顺序与内容完全由服务端决定（sort_num），客户端不再重排，也不追加本地条目：
 * 列表里出现的每一项都必须是「线上当前可装」的，否则用户点安装会拿到一个空壳。
 * 已安装但线上已下架的技能，仍然可以在「全局 Skill」设置里启停（那里读的是磁盘）。
 *
 * 拉取失败时带上 i18n key 与真实原因抛出：界面上要能区分「网络 / 服务端挂了」
 * （可以重试）与「本机状态读不出来」，而不是甩一串 fetch 异常。
 */
export async function listSkillMarket(): Promise<SkillMarketEntry[]> {
  let items: SkillMarketItem[]
  try {
    items = await fetchSkillMarketItems()
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    throw new Error(`${AgentErrors.SKILL_MARKET_FETCH_FAILED}:${reason}`)
  }
  const installedIds = new Set(listSkills().map((skill) => skill.id))
  const enabled = loadAgentConfig().enabledSkillIds ?? []
  const installedVersions = readInstalledVersions()
  return items.map((item) => toEntry(item, installedIds, enabled, installedVersions))
}

/**
 * 安装 / 升级的统一入口，按服务端登记的安装方式分两条路：
 *
 * - `zip`：下载 → 解包 → 记版本（原有逻辑，完全不变）。安装时顺手加进全局启用列表；
 *   升级时 `installSkillPackage` 会先删旧目录再 rename 新目录，**绝不碰启用列表**
 *   （用户已经停用的技能，升级后必须还是停用）。
 * - `cmd`：后台跑安装指令，由 npm 包自己把文件写进 skills 目录。指令安装的版本号不落到
 *   `skill-versions.json`（那个文件记的是「线上登记的版本」，对 cmd 没有意义），而是在读列表时
 *   直接从包内 `SKILL.md` 解析（见 readVersionFromInstalledSkill）；界面只展示「当前版本」、
 *   不展示「最新版本」。
 *
 * 两条路的共同点：装完都要把 id 补进启用列表（仅首次安装时），并返回最新条目让列表就地刷新。
 */
async function installFromItemAsync(item: SkillMarketItem, options: { enable: boolean }) {
  if (item.installType === 'cmd') {
    await runInstallCommand(item.installCommand, item.id)
    // 指令安装由 npm 包自己决定目录结构：装完按服务端登记的主入口路径落一次记录，
    // 文件不存在时 applyMarketEntryPath 会安静跳过（自动探测兜底）。
    applyMarketEntryPath(skillsRoot(), item)
    /*
     * 指令安装不写版本记录：`skill-versions.json` 的语义是「线上登记的版本」，而 cmd 的版本
     * 由 npm 包自己决定（`@latest`），两回事，写进去只会让「最新版本」的比较变得可疑。
     * 也**不清**已有记录 —— 这一条若之前用 zip 方式装过，那份版本号仍然成立，
     * 包内 SKILL.md 万一没写版本时还能靠它显示一个真实数字。
     */
  } else {
    const zipBuffer = await downloadSkillZip(item.downloadUrl)
    installSkillPackage(item, zipBuffer)
    rememberInstalledVersion(item.id, item.version)
  }

  const config = loadAgentConfig()
  const enabledSkillIds = [...(config.enabledSkillIds ?? [])]
  if (options.enable && !enabledSkillIds.includes(item.id)) enabledSkillIds.push(item.id)
  saveAgentConfig({ ...config, enabledSkillIds })

  return {
    entry: toEntry(item, new Set([item.id]), enabledSkillIds, readInstalledVersions()),
    enabledSkillIds,
  }
}

export async function installSkillMarketItemAsync(id: string): Promise<SkillMarketMutationResult> {
  const item = await resolveSkillMarketItem(id)
  if (!item) throw new Error(ERROR_ITEM_NOT_FOUND)
  // 目录名即 skill id：服务端已约束，这里按同一套规则再挡一次非法值。
  if (!isValidSkillId(item.id)) throw new Error(ERROR_ITEM_NOT_FOUND)
  return installFromItemAsync(item, { enable: true })
}

/**
 * 「升级」：按安装方式重装到线上最新的一份。
 *
 * - `zip`：重新下载线上压缩包，替换本机目录。与安装走同一条路径（下载 → 解包到临时目录 →
 *   校验 → 删旧目录 → rename），所以升级失败时旧版本完好无损。
 * - `cmd`：重跑安装指令（`@latest` 由包自己解析到最新版），装完照样校验 SKILL.md。
 *
 * 与安装唯一不同的是不动启用列表（见 installFromItemAsync 的 options）。
 */
export async function upgradeSkillMarketItemAsync(id: string): Promise<SkillMarketMutationResult> {
  const key = id.trim()
  if (!key || !isValidSkillId(key)) throw new Error(ERROR_ITEM_NOT_FOUND)

  const item = await resolveSkillMarketItem(key)
  if (!item) throw new Error(ERROR_ITEM_NOT_FOUND)

  const installedIds = new Set(listSkills().map((skill) => skill.id))
  if (!installedIds.has(item.id)) throw new Error(AgentErrors.SKILL_NOT_FOUND)

  return installFromItemAsync(item, { enable: false })
}

/** 删除已安装 skill 时同步清掉版本记录（由 service 的 deleteSkill 调用）。 */
export function forgetSkillMarketVersion(id: string) {
  forgetInstalledVersion(id.trim())
}

/**
 * 「卸载」：把这一条从本机 `agents/skills/<id>` 删掉，并把它从全局启用列表里摘掉。
 *
 * 与「停用」的区别：停用只改启用列表、目录留着；卸载是真的删目录，之后想用必须重新安装。
 * 也没做成「删除即禁用」的软删除 —— 用户点卸载的诉求就是腾出本地目录。
 *
 * 三件事必须一起做，否则界面上会留下对不上的状态：
 *  1. 删目录（id 先校验，`../..` 之类的值绝不能带出 skills 目录）；
 *  2. 清掉版本记录，否则下次重装读到旧版本号会误报「已是最新」；
 *  3. 从启用列表移除，否则会留一个指向不存在目录的悬空 id。
 *
 * 返回的 entry 让列表能就地覆盖这一行（installed / enabled / hasUpdate 全部归位），
 * 不用整表重拉。名称 / 描述取自进程内缓存（用户刚在这个列表里点的卸载，缓存必然命中），
 * 缓存没命中时按 id 兜底，不影响卸载结果。
 *
 * 整个过程是纯本地的（不联网），因此是同步函数：删除该不该成功只看本地目录在不在。
 */
export function uninstallSkillMarketItem(id: string): SkillMarketMutationResult {
  const key = id.trim()
  if (!key || !isValidSkillId(key)) throw new Error(ERROR_ITEM_NOT_FOUND)

  const installedIds = new Set(listSkills().map((skill) => skill.id))
  if (!installedIds.has(key)) throw new Error(AgentErrors.SKILL_NOT_FOUND)

  // 名称 / 描述 / 版本 / 资源地址只用于回填这一行：卸载后列表里留下的是「未安装」的完整条目，
  // 而不是一条只剩 id 的空壳。只查进程内缓存（列表刚展示过，必然命中），不为一次本地删除去等网络。
  const item = findCachedSkillMarketItem(key) ?? fallbackItem(key)

  const targetDir = path.join(skillsRoot(), key)
  // 这里**不能**用 removeDirQuietly：它会把失败咽掉，界面上就会显示「已卸载」而目录还在。
  // 删不掉（权限、目录被占用）必须如实抛错，让用户知道这一步没成功 —— 抛的是可翻译的 i18n key，
  // 而不是 `EACCES: permission denied, rm ...` 这种原文。
  try {
    fs.rmSync(targetDir, { recursive: true, force: true })
  } catch {
    throw new Error(AgentErrors.SKILL_UNINSTALL_FAILED)
  }
  if (fs.existsSync(targetDir)) throw new Error(AgentErrors.SKILL_UNINSTALL_FAILED)
  invalidateCachedFile(path.join(targetDir, SKILL_FILE))
  forgetInstalledVersion(key)
  // 卸载后目录没了，主入口记录也要清掉，否则同 id 重装会读到旧路径。
  forgetSkillEntryPath(skillsRoot(), key)

  const config = loadAgentConfig()
  const enabledSkillIds = (config.enabledSkillIds ?? []).filter((skillId) => skillId !== key)
  if (enabledSkillIds.length !== (config.enabledSkillIds ?? []).length) {
    saveAgentConfig({ ...config, enabledSkillIds })
  }

  // 目录已删除，installedIds 也要同步去掉这一条，否则返回的 entry 还会显示「已安装」。
  installedIds.delete(key)
  return {
    entry: toEntry(item, installedIds, enabledSkillIds, readInstalledVersions()),
    enabledSkillIds,
  }
}

/** 「停用 / 启用」已安装的市场 skill：只改启用列表，不动磁盘文件。 */
export async function setSkillMarketItemEnabled(id: string, enabled: boolean): Promise<SkillMarketMutationResult> {
  const key = id.trim()
  if (!key || !isValidSkillId(key)) throw new Error(ERROR_ITEM_NOT_FOUND)

  // 名称 / 描述只是回显用，取不到（下架、断网）不该挡住「关掉一个本机已装技能」这件事。
  const item = (await resolveSkillMarketItem(key).catch(() => null)) ?? fallbackItem(key)

  const installedIds = new Set(listSkills().map((skill) => skill.id))
  if (!installedIds.has(item.id)) throw new Error(AgentErrors.SKILL_NOT_FOUND)

  const config = loadAgentConfig()
  const current = [...(config.enabledSkillIds ?? [])]
  const enabledSkillIds = enabled
    ? (current.includes(item.id) ? current : [...current, item.id])
    : current.filter((skillId) => skillId !== item.id)
  saveAgentConfig({ ...config, enabledSkillIds })

  return {
    entry: toEntry(item, installedIds, enabledSkillIds, readInstalledVersions()),
    enabledSkillIds,
  }
}
