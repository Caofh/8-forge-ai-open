import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { getDocumentsDbDir, migrateLegacyDocumentsDatabase } from '../agents/sql-DB/db-path'
import type {
  DocumentFeishuShare,
  FeishuChannelStatus,
  FeishuConfigInitResult,
  FeishuDryRunResult,
  FeishuLoginStartResult,
  FeishuLoginStatus,
  FeishuPublishResult,
} from '../../shared/documents/types'
import { uploadLocalDocumentImages } from './online-images'
import { saveDocumentContent } from './db'
import { withGlobalShellEnv } from '../app/shell-path'

/**
 * 「文档分享 · 飞书通道」：把本地文档的 Markdown 推到飞书云文档。
 *
 * 与同目录的 `online-document.ts`（自建服务通道）是**两条并列的出口**，不是彼此的替代：
 * 自建服务走自建接口（id 即凭证、无用户维度），飞书走官方云文档（归属跟着身份走、
 * 有完整的权限模型）。两者的记账、id 体系、失败语义都不一样，因此刻意不共用一份实现。
 *
 * ------------------------------------------------------------------ 为什么是子进程
 *
 * 飞书没有可用的 Node SDK 通道：`lark-cli` 是一个 Go 编译出来的**单文件二进制**
 * （实测 1.0.98，约 46MB，Mach-O arm64），不是 JS 包。因此这里只能：
 *
 *   1. 用登录 shell 解析出它的**绝对路径**（见 `resolveLarkCli`）；
 *   2. 用 `spawn` 直接执行该绝对路径，**不经 shell**（见 `runLark`）；
 *   3. 把正文从 stdin 喂进去，而不是拼进命令行（见 `runLark` 的 `stdin` 参数）。
 *
 * 第 1 步为什么要 source 用户配置：实测在无登录 shell 的环境里 `command -v lark-cli`
 * 返回 NOT_FOUND（它装在 nvm 的 bin 下）。项目里已有同款范式 ——
 * `electron/agents/tools/shell.ts` 的 `POSIX_PROFILE_PREFIX` 与
 * `electron/bridge/handlers/app.ts` 的 `runEnvCheckCommand`，这里沿用同一套写法而不是新造。
 *
 * 第 2 步为什么不复用 `runCommand`：那个函数是给 agent 用的通用通道，它把**整条命令**
 * 交给 shell 解释（`spawn(shell, ['-lc', prefix + cmd])`）。而这里要把**用户文档正文**
 * 交给子进程 —— 正文里出现 `$(...)`、反引号、引号是家常便饭，一旦经过 shell 就是命令注入。
 * 唯一的稳妥姿势是 argv 数组 + stdin：正文永不进入命令行。
 *
 * ------------------------------------------------------------------ 身份与「看得见」的关系
 *
 * 这是本模块最需要说清楚的一件事，也是实测撞到的第一个坑：
 *
 *   飞书云文档的 owner 跟着**身份**走。以 bot 身份创建，owner 是一个 appid
 *   （实测 `+member-list` 只有 `{"member_id":"cli_a97044ad6a785bef","member_type":"appid"}`），
 *   于是用户在自己的飞书里打开那条链接会看到「没有权限访问」—— 文档确实建成了，
 *   但归属应用，人打不开。
 *
 *   CLI 在 bot 模式下会尽力补救：创建后尝试给「当前 CLI 用户」授 full_access，
 *   并把这个结果放在 `permission_grant` 里（`granted` / `skipped` / `failed`）。
 *   但在 bot-only 状态下（`lark-cli auth status` 显示 `User identity: missing`）
 *   没有可用的 open_id 可授，这一步必然是 `skipped`。
 *
 * 因此本模块**不把「返回 ok」直接等同于「成功分享」**：它把 `identity` 与
 * `permissionGrant` 一起回传给界面（见 `FeishuPublishResult`），并据此产出一条
 * 面向用户的告警。用户要的是「点开链接能看到」，而不是「CLI 说成功了」。
 *
 * ------------------------------------------------------------------ 记账
 *
 * 与自建服务侧同理：不记「这篇本地文档对应哪个飞书 token」，每次分享都会新建一篇，
 * 已经发出去的旧链接永远停在旧内容上。落在 `.document-feishu-shares`，
 * 与 `.document-shares` **并列**而不是合并 —— 两条通道的 id 类型不同（数字 vs 字符串），
 * 合并后每个消费点都要先判别「这到底是哪条通道的记录」。
 *
 * 落点同样跟文档库走（`migrateLegacyDocumentsDatabase().resolvedPath` 的所在目录），
 * 理由与 online-document.ts 里那段说明完全一致：多个实例（主实例 / 独立文档窗口）
 * 共用同一份 documents.sqlite，各自独立的 userData 会让记账分裂。
 *
 * ------------------------------------------------------------------ 正文里的本地图片
 *
 * 与自建服务通道**共用**同一套处理（`uploadLocalDocumentImages`）：把
 * `forge-document-image://` / `forge-markdown-image://` 传到图床换成公开 URL。
 *
 * 为什么不去调飞书的媒体上传接口：`docs +media-insert` 的语义是「在文档末尾插入」，
 * 而这里要处理的是**正文任意位置**的行内图片。用「末尾插入 + 回填 block_id」去拼一篇
 * 带图长文，复杂度远超本次目标；而图床方案已被 自建服务通道验证过，代价是这几张图
 * 的实际托管方是 自建服务的图床（对「文档能不能正常显示」这件事没有影响）。
 * 这是一个明确的取舍，不是遗漏 —— 换成飞书原生媒体需要按块重建正文，另说。
 */

/** 记账文件名。扩展名故意不是 `.json`（数据备份 / 导出只认那个后缀），与自建服务侧同款。 */
const FEISHU_SHARE_MAP_FILENAME = '.document-feishu-shares'

/** 定位 `lark-cli` 的命令。输出用 marker 包裹，避免用户 shell 配置里的噪声混进来。 */
const CLI_BIN_MARKER = '__FORGE_LARK_BIN__'

/**
 * 同一次探针里顺带回传登录 shell 的 `PATH`。
 *
 * 为什么值得多打一行：`lark-cli` 是 nvm 下的 `#!/usr/bin/env node` 脚本，
 * 而**真正执行它时并不经过 shell**（见 `execCapture` 的 `shell: false`）。
 * 那一步的 `env` 若只有应用自己继承来的 PATH（Finder 启动的打包应用只有
 * `/usr/bin:/bin:/usr/sbin:/sbin`），脚本内的 `env node` 就找不到 node，
 * 子进程将以 127 退出 —— 表现为「点推送，弹窗闪一下就关」。
 *
 * 从登录 shell 里读回来的这份 PATH 最贴近用户的真实终端，因此优先采用；
 * `electron/app/shell-path.ts` 再补上磁盘扫描的兜底目录作为保险。
 */
const CLI_PATH_MARKER = '__FORGE_LARK_PATH__'

/**
 * 与 `electron/agents/tools/shell.ts` 的 `POSIX_PROFILE_PREFIX` 保持同形。
 *
 * 这里没有从那里 import：那个常量是模块私有的，为了取一个字符串而把
 * 「agent 工具的执行环境」这套东西引入文档模块，耦合面比复制一行大得多。
 * 两处都是「重新加载用户 shell 配置以拿到工具路径」，语义相同、各自独立演进。
 */
const POSIX_PROFILE_PREFIX = 'source ~/.zshrc >/dev/null 2>&1 || true; source ~/.bash_profile >/dev/null 2>&1 || true; '

/** 探测类命令（auth status / 定位二进制）的超时：CLI 自身很快，留足冷启动即可。 */
const PROBE_TIMEOUT_MS = 20000

/**
 * 写入类命令的超时。
 *
 * 给得比探测宽得多：`docs +create` 走的是 `docs_ai` 的**异步任务**接口
 * （请求体里带 `open_create_async:true`），CLI 内部会轮询任务结果，
 * 正文越长这一轮越久。它是一次用户可感知的显式动作，但等 20 秒就判死太苛刻。
 */
const WRITE_TIMEOUT_MS = 60000

/* ------------------------------------------------------------------ 二进制定位 */

/**
 * `lark-cli` 绝对路径的缓存。
 *
 * 用「一次解析、终身复用」而不是每次 spawn 都过一遍登录 shell：解析要跑一次
 * `zsh -lc`（含 source ~/.zshrc），冷启动下可能上百毫秒 —— 而分享一次要连打
 * 好几条 CLI 命令，每次都付这个成本没有意义。
 *
 * 只缓存**成功**的结果：失败时留空，下次调用重新解析。理由很实际 ——
 * 用户很可能就是「装完 CLI 立刻点分享」，把失败也缓存住会让这一次安装白装。
 */
let cachedBinPath: string | null = null

/**
 * 登录 shell 里的 `PATH`，与 `cachedBinPath` 同生命周期（一次解析、复用）。
 *
 * 缓存理由同 `cachedBinPath`：解析一次要付一次 `zsh -lc` 的冷启动成本，
 * 而分享一次要连打好几条 CLI 命令。
 */
let cachedShellPath: string | null = null

/**
 * 解析 `lark-cli` 的绝对路径（找不到返回空串）。
 *
 * 输出形如 `__FORGE_LARK_BIN__/Users/xxx/.nvm/.../lark-cli`，用 marker 而不是直接取
 * 整行 stdout：用户 shell 配置里 `echo` 一句欢迎语是常见做法，直接读整行会把它一起带走。
 *
 * 同一次探针里把登录 shell 的 PATH 也捞回来（见 `CLI_PATH_MARKER`）：这两件事的代价
 * 都是「起一个 zsh」，分开做等于把这份成本付两遍；而少了 PATH，即便路径解析成功，
 * 后续 spawn 依然会因找不到 node 而失败。
 */
async function resolveLarkCli(): Promise<string> {
  if (cachedBinPath) return cachedBinPath

  /*
   * 整段包在 try 里：`/bin/zsh` 起不来是极端情况（macOS 上它必然存在），但这里一旦抛出去，
   * 调用方 `getFeishuStatus` 是在 try 块**外**调用的 —— 异常会直接穿过 IPC，
   * 界面上就变成一句「IPC 调用失败」，而不是「飞书通道不可用」。宁可在这里吞掉并返回空，
   * 让上层走那条已经写好的「未找到 CLI」分支。
   */
  try {
    const script = `${POSIX_PROFILE_PREFIX}printf '${CLI_BIN_MARKER}%s\\n' "$(command -v lark-cli)"; printf '${CLI_PATH_MARKER}%s\\n' "$PATH"`
    const { stdout } = await execCapture('/bin/zsh', ['-lc', script], null, PROBE_TIMEOUT_MS)

    // PATH 先取：它与「CLI 是否找到」无关，用户装 CLI 之前也该能拿到一份可用的 PATH。
    const pathLine = stdout.split('\n').find((item) => item.startsWith(CLI_PATH_MARKER))
    const shellPath = pathLine ? pathLine.slice(CLI_PATH_MARKER.length).trim() : ''
    if (shellPath) cachedShellPath = shellPath

    const line = stdout.split('\n').find((item) => item.startsWith(CLI_BIN_MARKER))
    const binPath = line ? line.slice(CLI_BIN_MARKER.length).trim() : ''
    if (!binPath) return ''
    if (!fs.existsSync(binPath)) return ''
    cachedBinPath = binPath
    return binPath
  } catch (error) {
    console.warn('[documents] failed to locate lark-cli:', error)
    return ''
  }
}

/* ------------------------------------------------------------------ 子进程 */

interface CaptureResult {
  stdout: string
  stderr: string
  exitCode: number | null
}

/**
 * 杀掉一个子进程（以及它的整棵进程树，若它是进程组组长）。
 *
 * 为什么需要这一层而不是 `child.kill()`：见 `ExecCaptureOptions.detachedGroup`
 * —— `lark-cli` 是 node 包装壳 + 真二进制两层，只杀外壳留下的真进程会继续跑
 * （实测）。`detachedGroup` 为真时用 `kill(-pid)` 发给整个进程组；
 * 不是组长时退回单进程 kill（负 pid 在那种情况下会误伤，不能用）。
 */
function killChildTree(child: ChildProcess, detachedGroup: boolean): void {
  const pid = child.pid
  if (!pid) return
  if (detachedGroup) {
    try {
      process.kill(-pid, 'SIGTERM')
      return
    } catch {
      // 组杀失败（已经不是组长 / 组已解散）时退回单进程，下面那条兜住。
    }
  }
  try { child.kill('SIGTERM') } catch { /* 进程可能已经自己退了 */ }
}

interface ExecCaptureOptions {
  /**
   * 拿到刚 spawn 出来的子进程。只有一个调用方需要它：登录授权要能在用户点
   * 「取消等待」时**主动杀掉**那个阻塞中的进程。其余调用都是「跑完就完」。
   */
  onSpawn?: (child: ChildProcess) => void
  /**
   * 让子进程自成进程组（`detached: true`），从而可以 `kill(-pid)` 整组杀掉。
   *
   * 为什么必须整组：`lark-cli` 在 macOS 上是 npm 装出来的 **node 包装壳**
   * （`#!/usr/bin/env node`，内部再用 `execFileSync` 拉起真正 46MB 的 Go 二进制）。
   * 实测只对包装壳发 SIGTERM，那个真进程会活下来继续等 —— 取消就形同虚设。
   * 自成进程组后 `kill(-pid)` 一次带走整组（实测有效）。
   */
  detachedGroup?: boolean
}

/**
 * 执行一个进程并收全 stdout / stderr。
 *
 * `stdin` 是**唯一**需要传给 CLI 的自由文本通道（文档正文），刻意只支持这个入口：
 * 正文绝不进 argv，从根上排除 shell 元字符带来的注入与转义问题。
 *
 * 退出码不在这里判成败：`lark-cli` 在业务失败时（例如缺 scope）同样可能以 0 退出，
 * 把错误写在 JSON 的 `ok=false` 里。判定统一交给 `parseCliJson`，这里只负责把
 * 「进程跑起来了没有」这件事讲清楚。
 */
function execCapture(
  command: string,
  args: string[],
  stdin: string | null,
  timeoutMs: number,
  options: ExecCaptureOptions = {},
): Promise<CaptureResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      // 不经 shell：argv 原样交给 execve，正文只在 stdin 里。
      shell: false,
      /*
       * env 必须补过 PATH，不能直接用 `process.env`。
       *
       * 打包应用从 Finder 启动时只继承系统最小环境（实测 `PATH` 就是
       * `/usr/bin:/bin:/usr/sbin:/sbin`）。而 `lark-cli` 是 nvm 下
       * `#!/usr/bin/env node` 的脚本：绝对路径能 execve 到脚本本身，但脚本里的
       * `env node` 要在**这份继承的 PATH** 里找 node —— 找不到就以 127 退出。
       * 于是界面上表现为「点推送，弹窗闪一下就关闭」：通道探测失败，弹窗随即收起。
       *
       * `cachedShellPath` 来自登录 shell（最贴近用户终端），`withGlobalShellEnv`
       * 再补上磁盘扫描出的兜底目录；两者都不改其它变量。
       */
      env: withGlobalShellEnv(process.env, cachedShellPath ?? ''),
      // 只有显式要求的调用才脱离当前进程组（见 `detachedGroup` 的说明）。
      detached: options.detachedGroup === true,
    })

    let stdout = ''
    let stderr = ''
    let settled = false

    const finish = (fn: () => void) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      fn()
    }

    const timer = setTimeout(() => {
      killChildTree(child, options.detachedGroup === true)
      finish(() => reject(new Error(`命令超时（${Math.round(timeoutMs / 1000)} 秒）`)))
    }, timeoutMs)

    child.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString() })
    child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString() })
    child.on('error', (error) => finish(() => reject(error)))
    child.on('close', (code) => finish(() => resolve({ stdout, stderr, exitCode: code })))
    options.onSpawn?.(child)

    if (stdin === null) {
      // 没有输入可给：直接关掉 stdin，避免子进程读到挂起的管道而等待。
      child.stdin?.end()
      return
    }
    child.stdin?.end(stdin)
  })
}

/* ------------------------------------------------------------------ CLI 调用 */

/** `lark-cli` 输出里 `ok=false` 时的错误体（字段名来自实测）。 */
interface CliErrorBody {
  type?: string
  subtype?: string
  code?: number
  message?: string
  hint?: string
  /** 缺 scope 时 CLI 会直接给出申请链接，原样透传给用户最省事 */
  console_url?: string
  missing_scopes?: string[]
}

interface CliEnvelope {
  ok?: boolean
  identity?: string
  error?: CliErrorBody
  data?: Record<string, unknown>
  /** 部分命令（auth status）不走 { ok, data } 信封，直接平铺字段 */
  [key: string]: unknown
}

/**
 * 把 CLI 的 stdout 解析成 JSON。
 *
 * 两层容错都来自实测：
 *  1. CLI 会先打一行人类可读的提示（例如 `Querying app scopes...`）再打 JSON，
 *     因此不能直接 `JSON.parse(stdout)` —— 要取**第一个 `{` 起始**的那一段。
 *  2. 结尾可能混入 stderr 之外的东西，用「最后一个 `}`」收口。
 *
 * 解析不出来时把原始输出带进错误里：这类失败几乎都是 CLI 版本升级导致输出形态变了，
 * 不给原文就只能靠用户复述。
 */
function parseCliJson(raw: string): CliEnvelope {
  const text = raw.trim()
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) {
    throw new Error(`无法解析 lark-cli 的输出：${text.slice(0, 300) || '(空)'}`)
  }
  try {
    return JSON.parse(text.slice(start, end + 1)) as CliEnvelope
  } catch {
    throw new Error(`lark-cli 输出不是合法 JSON：${text.slice(start, start + 300)}`)
  }
}

/**
 * 「目标文档这个身份写不了」类失败的错误码。
 *
 * 这一类失败是**可以自愈**的：文档多半属于用户的个人账号或另一个应用，
 * 只要本机登录了个人身份，换 `--as user` 重试一次就能成功。
 * 判定它必须靠错误码 —— 从已经拼好的中文文案里反推属于给自己挖坑。
 */
const PERMISSION_ERROR_CODES = new Set([3380004, 131006])

/**
 * 带错误码的 CLI 失败。
 *
 * 大多数调用方只把这个错误当文本往上抛，但「权限类失败」需要往上多传一个信号
 * （见 `runLarkWithIdentityFallback`），所以单独开一个类而不是往 message 里编码。
 */
class LarkCliError extends Error {
  readonly code: number | null

  constructor(message: string, code: number | null) {
    super(message)
    this.name = 'LarkCliError'
    this.code = code
  }
}

/**
 * 已知错误码 -> 「这说明什么 + 怎么办」。
 *
 * 这些是实测撞到过的两类，都是**身份与文档归属**的问题，而不是配置错误：
 * `config init` 配的那个应用只能改「它有权限的」文档 —— 用户粘贴进来的 wiki 页面
 * 属于他自己的账号，应用既不是创建者也不是协作者，于是 API 一律回「没有权限」。
 */
function describeKnownCode(code: number | null): string {
  if (code === 3380004) {
    return [
      '当前应用身份没有这篇文档的编辑权限 —— 它是由你的个人账号（或另一个应用）创建的，没有把这个应用加为协作者。',
      '三种处理方式：① 清空「飞书文档链接」，让当前应用新建一篇；② 在飞书文档的「分享」里把该应用加为协作者；③ 执行 lark-cli auth login 后用个人身份推送（可选）。',
    ].join('\n')
  }
  if (code === 131006) {
    return [
      '当前应用身份无法访问这个 wiki 节点 —— 它所在的 wiki 空间没有把这个应用加为成员。',
      '三种处理方式：① 清空「飞书文档链接」，让当前应用新建一篇；② 在 wiki 空间成员里加入该应用；③ 执行 lark-cli auth login 后用个人身份推送（可选）。',
    ].join('\n')
  }
  return ''
}

/**
 * 把 `ok=false` 的错误体摊成用户能读的话。
 *
 * 三点取舍：
 *  1. **绝不整段透传 JSON**：原始体里 `troubleshooter` 是一条几百字符的搜索 URL、
 *     `log_id` 是 32 位十六进制。原样进界面就是谁也读不下去的一坨（实测被用户直接
 *     截图反馈过）。这里只取 message / hint / console_url / missing_scopes。
 *  2. 已知错误码换成中文的「这是什么 + 怎么办」，并把 CLI 的英文 message 留在后面 ——
 *     要搜飞书官方文档、或者粘给管理员时，那段原文仍然是最有用的关键词。
 *  3. `log_id` 保留一行：真需要找飞书支持时它是唯一凭据，但它不该占据正文位置。
 */
function describeCliError(error: CliErrorBody | undefined, raw: string): string {
  if (!error) return raw.trim().slice(0, 500) || 'lark-cli 执行失败'
  const code = typeof error.code === 'number' ? error.code : null
  const parts: string[] = []

  const known = describeKnownCode(code)
  if (known) parts.push(known)

  parts.push(`${known ? '飞书返回：' : ''}${error.message || 'lark-cli 执行失败'}`)

  if (error.missing_scopes?.length) {
    parts.push(`缺少应用权限：${error.missing_scopes.join('、')}`)
  }
  if (error.console_url) parts.push(`申请地址：${error.console_url}`)
  else if (error.hint && !known) parts.push(error.hint)

  return parts.join('\n')
}

interface RunLarkOptions {
  /** 文档正文（走 stdin）；不传则关闭 stdin */
  stdin?: string
  timeoutMs?: number
}

/**
 * 执行一次 `lark-cli` 调用并返回解析后的信封。
 *
 * 空跑（`--dry-run`）同样走这里：它的输出结构与真跑一致（只是没有副作用），
 * 共用一条通道才能保证「空跑说会发生什么」与「真跑实际做什么」用的是同一份代码。
 *
 * ------------------------------------------------------------ 为什么还要看 stderr
 *
 * CLI 1.0.98 的输出分两路，而**业务失败只走 stderr**（实测）：
 *
 *   成功 → stdout: `{ ok:true, identity, data }`，stderr 空，退出码 0
 *   失败 → stdout **完全为空**，`{ ok:false, identity, error }` 整段进 stderr，退出码非 0
 *
 * 早期只解析 stdout，于是每一次业务失败都掉进「未产生输出」那条兜底分支，
 * 把整段 JSON（含 `troubleshooter` 那条几百字符的搜索 URL）原样拼进了错误信息 ——
 * 界面上就是一大坨看不懂的英文 JSON。这里改成：stdout 没有就给 stderr 一次机会，
 * 能解析出 `ok:false` 信封就走 `describeCliError` 说人话。
 *
 * 仍然保留「未产生输出」这条兜底：那是**进程没跑起来**的情形（exit 127 找不到 node、
 * 二进制损坏），stderr 里不会有 JSON，此时原文才是唯一线索。
 */
async function runLark(args: string[], options: RunLarkOptions = {}): Promise<CliEnvelope> {
  const binPath = await resolveLarkCli()
  if (!binPath) {
    throw new Error('未找到 lark-cli。请先安装飞书命令行工具（npm 包 @larksuite/cli）后重试。')
  }

  const result = await execCapture(
    binPath,
    args,
    options.stdin ?? null,
    options.timeoutMs ?? WRITE_TIMEOUT_MS,
  )

  // 正常路径：stdout 有 JSON 信封。
  if (result.stdout.trim()) {
    const envelope = parseCliJson(result.stdout)
    if (envelope.ok === false) {
      throw new LarkCliError(
        describeCliError(envelope.error, result.stdout),
        typeof envelope.error?.code === 'number' ? envelope.error.code : null,
      )
    }
    return envelope
  }

  /*
   * 失败路径：stdout 空，去 stderr 里找信封。
   *
   * `parseCliJson` 在解析失败时会抛「无法解析…」—— 那种情况说明 stderr 是纯文本
   * （找不到 node、flag 拼错被 cobra 打回等），不能让那句「无法解析」盖掉真正的原因，
   * 所以这里吞掉解析异常并继续走下面的兜底。
   */
  if (result.stderr.trim()) {
    try {
      const envelope = parseCliJson(result.stderr)
      if (envelope.ok === false) {
        throw new LarkCliError(
          describeCliError(envelope.error, result.stderr),
          typeof envelope.error?.code === 'number' ? envelope.error.code : null,
        )
      }
    } catch (error) {
      if (error instanceof LarkCliError) throw error
      // 不是 JSON 信封：落到下面按纯文本处理。
    }
  }

  // 走到这里说明进程压根没跑起来：把原文（截断）带出去，这是唯一线索。
  const detail = result.stderr.trim() || `退出码 ${result.exitCode ?? '未知'}`
  throw new Error(`lark-cli 未能执行：${detail.slice(0, 500)}`)
}

/**
 * 跑一次写命令，遇到「这个身份没有目标文档权限」时换另一个身份重试一次。
 *
 * ------------------------------------------------------------ 这一步在解决什么
 *
 * 「写进用户指定的那篇飞书文档」这个功能有一个天然错配：
 *
 *   - `config init` 配的是**应用**凭据，应用身份（bot）只能改「应用有权限的」文档；
 *   - 用户粘贴进来的链接，绝大多数是他自己账号下的 wiki 页面 / docx ——
 *     应用既不是创建者也不是协作者，于是 API 一律回 3380004 / 131006（没有权限）。
 *
 * 而这两个错误码**不代表用户操作错了**：文档是真的存在、链接也没粘错，
 * 只是「谁在写」和「这篇归谁」对不上。原地报错让人去飞书里加协作者，
 * 是最麻烦的那条路。反过来，如果本机登录过个人身份（`auth status` 的
 * `identities.user.available`），换成 `--as user` 写一次**大概率直接成功** ——
 * 文档本来就是用户自己的，个人身份天然有编辑权限。
 *
 * 因此这里做一件事：只在**权限类错误**上换身份重试**一次**，其它错误码（缺 scope、
 * 网络、参数）直接抛出去 —— 那些换身份也解决不了，重试只会让用户多等一轮超时。
 *
 * ------------------------------------------------------------ 重试也没成时说什么
 *
 * 换到 user 身份后最常见的第二轮失败是 `need_user_authorization`（code 缺失、
 * 只有英文 hint）：用户的个人身份**存在但缺 scope**，或者 token 已经过期。
 * 这一句英文原样丢给用户等于没解释，所以这里把它换成一句中文说明 —— 并且明确
 * 告诉他「这一步是可选的」：文档已经确认存在、链接也粘对了，剩下的只是身份授权。
 *
 * ------------------------------------------------------------ 为什么是「事后重试」而不是「事先判断」
 *
 * 事先看 `userAvailable` 并不能决定用哪个身份：一个是「该用谁」取决于**目标文档**归谁
 * （写自己新建的那篇该用 bot，写自己账号里的那篇该用 user），本地无从得知；
 * 另一个是 bot 身份对「应用自己建的文档」是更快的那条路。让 CLI 先按它自己的 auto
 * 规则跑一次，撞到权限墙再换人 —— 只有失败时才付这一次额外代价。
 */
async function runLarkWithIdentityFallback(
  args: string[],
  options: RunLarkOptions = {},
): Promise<{ envelope: CliEnvelope; switchedToUser: boolean }> {
  try {
    return { envelope: await runLark(args, options), switchedToUser: false }
  } catch (error) {
    const code = error instanceof LarkCliError ? error.code : null
    if (code === null || !PERMISSION_ERROR_CODES.has(code)) throw error

    // 已经指定过身份就不再重试（避免与调用方显式选择打架），且必须有可用的个人身份。
    if (args.includes('--as')) throw error
    const userAvailable = await isUserIdentityAvailable()
    if (!userAvailable) throw error

    try {
      const envelope = await runLark([...args, '--as', 'user'], options)
      return { envelope, switchedToUser: true }
    } catch (retryError) {
      /*
       * 重试失败有两种，处理方式不同：
       *  - 又是权限错误（个人账号也没有这篇的权限，或者文档被删了）：把**原始**的
       *    bot 权限错误抛回去，那句「三种处理方式」仍然是准确的指引；
       *  - 授权不足（need_user_authorization 等）：CLI 给的是英文 hint，
       *    换成中文，并说明这是**可选**的一步。
       */
      const retryCode = retryError instanceof LarkCliError ? retryError.code : null
      if (retryCode !== null && PERMISSION_ERROR_CODES.has(retryCode)) throw error
      throw new Error(
        [
          '已尝试改用个人身份推送，但本机的个人身份授权不足（或已过期）。',
          `原始错误：${retryError instanceof Error ? retryError.message.split('\n')[0] : String(retryError)}`,
          '处理方式：① 清空「飞书文档链接」，让当前应用新建一篇（最快）；② 可选地在终端执行 lark-cli auth login 后重试。',
        ].join('\n'),
      )
    }
  }
}

/**
 * 本机是否登录了个人身份（只回答这一个问题，不关心应用 id / note）。
 *
 * 读失败一律当「没有」：这只影响「要不要多试一次」，判断错方向的代价是
 * 多报一次原来的权限错误，而不是把能成功的事判死。
 */
async function isUserIdentityAvailable(): Promise<boolean> {
  try {
    const envelope = await runLark(['auth', 'status'], { timeoutMs: PROBE_TIMEOUT_MS })
    const identities = (envelope.identities ?? {}) as Record<string, { available?: boolean } | undefined>
    return identities.user?.available === true
  } catch {
    return false
  }
}

/* ------------------------------------------------------------------ 记账读写 */

function feishuShareMapPath(): string {
  return path.join(
    path.dirname(migrateLegacyDocumentsDatabase().resolvedPath),
    FEISHU_SHARE_MAP_FILENAME,
  )
}

function normalizeFeishuRecord(value: unknown): DocumentFeishuShare | null {
  if (!value || typeof value !== 'object') return null
  const raw = value as Record<string, unknown>
  const documentId = typeof raw.documentId === 'string' ? raw.documentId.trim() : ''
  const token = typeof raw.token === 'string' ? raw.token.trim() : ''
  if (!documentId || !token) return null
  return {
    documentId,
    token,
    url: typeof raw.url === 'string' ? raw.url : '',
    mode: raw.mode === 'push' ? 'push' : 'create',
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : '',
    title: typeof raw.title === 'string' ? raw.title : '',
    identity: typeof raw.identity === 'string' ? raw.identity : '',
  }
}

function readFeishuShareMap(): Record<string, DocumentFeishuShare> {
  try {
    const parsed = JSON.parse(fs.readFileSync(feishuShareMapPath(), 'utf-8')) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const map: Record<string, DocumentFeishuShare> = {}
    for (const [, value] of Object.entries(parsed as Record<string, unknown>)) {
      const record = normalizeFeishuRecord(value)
      if (record) map[record.documentId] = record
    }
    return map
  } catch {
    // 文件不存在 / 内容损坏：都当「还没绑定过飞书文档」。
    // 代价只是下次分享会新建一篇，不会影响本地文档本身。
    return {}
  }
}

function writeFeishuShareMap(map: Record<string, DocumentFeishuShare>): void {
  const target = feishuShareMapPath()
  // 与 自建服务记账同款：先写临时文件再改名，中途被杀时原文件仍是完整的上一版。
  const temp = `${target}.${randomUUID()}.tmp`
  fs.writeFileSync(temp, JSON.stringify(map, null, 2), 'utf-8')
  fs.renameSync(temp, target)
}

/** 已绑定时返回这条本地文档的飞书信息（界面据此决定按钮是「推送」还是「更新」）。 */
export function getDocumentFeishuShare(documentId: string): DocumentFeishuShare | null {
  const record = readFeishuShareMap()[documentId]
  return record ? { ...record } : null
}

/** 解除绑定（只删本地记账）。 */
export function unbindDocumentFeishuShare(documentId: string): boolean {
  const map = readFeishuShareMap()
  if (!map[documentId]) return false
  delete map[documentId]
  writeFeishuShareMap(map)
  return true
}

/** 记账文件所在目录（诊断用）。 */
export function feishuShareMapDirectory(): string {
  return getDocumentsDbDir()
}

/* ------------------------------------------------------------------ 通道探测 */

/**
 * 探测飞书通道当前能不能用、会以什么身份推。
 *
 * 走到界面上的每一个字段都只做「转发 CLI 的自报值」，不在本地猜：
 *  - 身份由 `auth status` 的 `identity` 给出（CLI 在两者都可用时按 auto 判定，
 *    而 auto 的取值依赖具体命令，本地复现这套规则只会与 CLI 版本脱节）；
 *  - `userAvailable` 取 `identities.user.available`，是「有没有可授权的用户」的答案，
 *    也是判读 `permission_grant: skipped` 的依据。
 *
 * 注意 `auth status` **不走** `{ ok, data }` 信封（实测：直接平铺 appId / identities / …），
 * 因此这里不能用 `runLark` 的 data 字段，要读顶层。
 */
export async function getFeishuStatus(): Promise<FeishuChannelStatus> {
  const empty: FeishuChannelStatus = {
    available: false,
    binPath: '',
    error: '',
    identity: '',
    userAvailable: false,
    appId: '',
    note: '',
  }

  const binPath = await resolveLarkCli()
  if (!binPath) {
    return {
      ...empty,
      error: '未找到 lark-cli。请先安装飞书命令行工具（npm 包 @larksuite/cli）后重试。',
    }
  }

  try {
    const envelope = await runLark(['auth', 'status'], { timeoutMs: PROBE_TIMEOUT_MS })
    const identities = (envelope.identities ?? {}) as Record<string, { available?: boolean } | undefined>
    const userAvailable = identities.user?.available === true
    const rawIdentity = String(envelope.identity ?? '').trim()
    const identity: FeishuChannelStatus['identity'] =
      rawIdentity === 'user' || rawIdentity === 'bot' ? rawIdentity : ''

    return {
      available: true,
      binPath,
      error: '',
      identity,
      userAvailable,
      appId: String(envelope.appId ?? ''),
      note: String(envelope.note ?? ''),
    }
  } catch (error) {
    /*
     * CLI 装了但状态读不出来 —— 仍然按「不可用」上报，但把二进制路径一起给出去。
     *
     * 不把 available 判成 true：后续每一条命令都会走同一段解析，这里读不出来说明
     * CLI 本身有问题（版本不兼容 / 配置损坏），让界面直接说「通道不可用」比
     * 让用户点一次分享再报错更省事。
     */
    return {
      ...empty,
      binPath,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

/* ------------------------------------------------------------------ 切换应用身份 */

/**
 * `lark-cli` 的配置文件路径。
 *
 * 优先**问 CLI 自己**：`config show` 的输出末尾会带一行 `Config file path: …`。
 * 这一句是关键 —— 配置文件的落点会随 CLI 的工作区 / `$HOME` 变化（实测普通场景是
 * `~/.lark-cli/config.json`，但在 Agent 工作区里另有一套），靠本地拼路径去回滚，
 * 一旦猜错就会在**别处**留下那份坏配置，等于没回滚。
 *
 * 读不出来时（最常见：本来就没配置，`config show` 直接报 not_configured）
 * 退回默认路径 —— 那种情况下 `config init` 恰恰就是往默认路径写，回滚也是删这一份。
 */
async function resolveLarkCliConfigPath(binPath: string): Promise<string> {
  const fallback = path.join(os.homedir(), '.lark-cli', 'config.json')
  try {
    const result = await execCapture(binPath, ['config', 'show'], null, PROBE_TIMEOUT_MS)
    const line = `${result.stdout}\n${result.stderr}`
      .split('\n')
      .find((item) => item.trim().toLowerCase().startsWith('config file path:'))
    const resolved = line ? line.slice(line.indexOf(':') + 1).trim() : ''
    return resolved || fallback
  } catch {
    return fallback
  }
}

/**
 * 切换 `lark-cli` 的应用身份：用用户给的 appId / appSecret 跑一次 `lark-cli config init`。
 *
 * ---------------------------------------------------------------- 为什么不走交互式
 *
 * 用户提的原始动作是「执行 `lark-cli config init`，然后手动输入 appId、appSecret」。
 * 但 CLI 的交互模式在**没有 TTY** 时会直接拒绝（实测输出
 * `config init requires a terminal for interactive mode`）—— 应用里用 spawn 起的子进程
 * 没有终端，这条路走不通。好在 CLI 提供了等价的一对非交互参数：
 * `--app-id` + `--app-secret-stdin`（后者把 secret 从 stdin 读，避免出现在进程列表里），
 * 语义与交互式两次输入完全一致，因此这里用它。
 *
 * ---------------------------------------------------------------- 为什么失败要回滚
 *
 * `config init` 是**先落盘、后校验**：CLI 把新凭据写进 config.json，再拿它去换 token。
 * 凭据错时它退出码非 0、stderr 里带 `invalid_client`，但磁盘上那份坏配置**留了下来** ——
 * 于是用户只是打错一次 secret，整条飞书通道就变成「应用不存在」，连原本能用的那个应用
 * 也被顶掉了。这里因此在失败时把配置文件恢复成调用前的那一份：
 *
 *  - 调用前有配置 → 把原文写回去（并清掉本次可能新建的文件）；
 *  - 调用前没有配置 → 删掉本次新建的 config.json，回到「未配置」。
 *
 * 回滚只覆盖 `config.json`：appSecret 在 macOS 上落的是**钥匙串**（`source: keychain`），
 * 失败的那一份会留在钥匙串里（键名形如 `appsecret:<appId>`）。那只是按 appId 分键的一条
 * 无效记录，既不影响当前 appId（新 appId 用新键），也不该由我们去删别的东西；
 * 而同一个 appId 重试时会被覆盖，不构成堆积。
 */
export async function initFeishuConfig(payload: {
  appId: string
  appSecret: string
}): Promise<FeishuConfigInitResult> {
  const appId = String(payload?.appId ?? '').trim()
  const appSecret = String(payload?.appSecret ?? '').trim()
  const fail = (message: string, restored = false): FeishuConfigInitResult => ({
    ok: false,
    appId,
    message,
    restored,
  })

  if (!appId) return fail('请填写 App ID')
  if (!appSecret) return fail('请填写 App Secret')

  const binPath = await resolveLarkCli()
  if (!binPath) {
    return fail('未找到 lark-cli。请先安装飞书命令行工具（npm 包 @larksuite/cli）后重试。')
  }

  // 调用前的整份配置（含不存在的情形）：失败时按它回滚。
  const configPath = await resolveLarkCliConfigPath(binPath)
  let backup: string | null = null
  try {
    backup = fs.readFileSync(configPath, 'utf-8')
  } catch {
    backup = null
  }

  /*
   * secret 只经 stdin 传，不进 argv：argv 在 macOS 上对同机其它进程是可见的
   * （`ps -ww` 就能读到），而 appSecret 是该应用的完全凭据。
   * `--brand feishu` 显式给死：CLI 的默认值是 feishu，但默认值会随版本变，
   * 而本应用推的是飞书（不是国际版 Lark），不该由 CLI 的默认值决定。
   *
   * 异常（超时 / 二进制跑不起来）同样走回滚：`execCapture` 在超时时会 SIGTERM 子进程，
   * 而 CLI 很可能已经把配置写完了 —— 那条「没等到结果」的路径留下的凭据必然是未校验过的。
   */
  let result: CaptureResult
  try {
    result = await execCapture(
      binPath,
      ['config', 'init', '--app-id', appId, '--app-secret-stdin', '--brand', 'feishu'],
      // CLI 读一行 secret；补换行是因为它按行读（不补会等到超时）。
      `${appSecret}\n`,
      PROBE_TIMEOUT_MS,
    )
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return restoreLarkCliConfig(configPath, backup)
      ? fail(`lark-cli 配置失败：${message}`, true)
      : fail(`lark-cli 配置失败：${message}`)
  }

  /*
   * 成败判定刻意**不看退出码**的单一信号，而是看「有没有拿到一份可用的配置」：
   *
   *  - 成功：stdout 是 `{ appId, appSecret: "****", brand }`，退出码 0；
   *  - 失败：stdout 同样是那份 `****` 回显，但 stderr 里跟一段
   *    `{ ok:false, error:{...} }`，退出码非 0（实测为 3）。
   *
   * 两者 stdout 长得一样，差别只在 stderr 有没有那段 `ok:false`。因此判据是：
   * 退出码为 0 **且** stderr 里没有 ok:false 那段。
   */
  const failureText = extractCliFailureText(result.stderr)
  if (result.exitCode !== 0 || failureText) {
    if (restoreLarkCliConfig(configPath, backup)) {
      return fail(failureText || `lark-cli 配置失败（退出码 ${result.exitCode ?? '未知'}）`, true)
    }
    return fail(
      `${failureText || `lark-cli 配置失败（退出码 ${result.exitCode ?? '未知'}）`}\n（原配置未能自动恢复，请检查 ${configPath}）`,
    )
  }

  /*
   * 成功时不做任何本地"记住新应用"的动作：身份与应用 id 一律由下一次
   * `getFeishuStatus()` 现问 CLI（它本来就不缓存），界面据此刷成新应用。
   * 在这里顺手存一份，只会多出一处需要跟 CLI 真实状态对齐的副本。
   *
   * 但**上一次的登录会话要作废**：user 身份是「这个 appId 下的某个人」，
   * 换了应用之后那份登录结果不再代表任何可用的身份。留着它，界面会继续显示
   * 一个属于旧应用的成功状态，等于骗用户「已经登录好了」。
   *
   * 用 `cancelFeishuLogin` 而不是只清会话：那条正在阻塞等待的子进程也要一起杀掉，
   * 否则它会用旧应用的凭据继续轮询飞书。
   */
  cancelFeishuLogin()
  return { ok: true, appId, message: '', restored: false }
}

/**
 * 从 CLI 的 stderr 里抠出失败原因。
 *
 * 成功时 stderr 只有一行 `OK: Configuration saved to …`，失败时多一段 `{ ok:false, … }`。
 * 取那段 JSON 里的 `error.message`（拿不到就取 `error.hint`），比把整段原文糊到界面上好读；
 * 完全解析不出时返回空串，调用方按退出码兜底。
 *
 * 不把 stderr 直接透传：它是**写给终端**的多段输出（含 OK 行），原样展示会让人以为
 * 「保存成功了怎么还报错」。
 */
function extractCliFailureText(raw: string): string {
  const text = String(raw ?? '')
  const start = text.indexOf('{')
  if (start < 0) return ''
  const end = text.lastIndexOf('}')
  if (end <= start) return ''
  try {
    const parsed = JSON.parse(text.slice(start, end + 1)) as CliEnvelope
    if (parsed.ok !== false) return ''
    const error = parsed.error
    if (!error) return 'lark-cli 配置失败'
    const parts = [error.message || 'lark-cli 配置失败']
    if (error.hint) parts.push(error.hint)
    return parts.join('\n')
  } catch {
    return ''
  }
}

/**
 * 把 `config.json` 恢复成调用前的那一份（返回是否真的恢复了）。
 *
 * `backup === null` 表示调用前**没有**配置文件：此时若本次已经写出一个，删掉即回到原状；
 * 若没写出来，什么也不用做 —— 两种都算「已恢复」（最终状态与调用前一致）。
 */
function restoreLarkCliConfig(configPath: string, backup: string | null): boolean {
  try {
    if (backup === null) {
      if (fs.existsSync(configPath)) fs.rmSync(configPath, { force: true })
      return true
    }
    // 先写临时文件再改名：与记账同款，中途被杀时原文件仍是完整的上一版。
    const temp = `${configPath}.${randomUUID()}.tmp`
    fs.mkdirSync(path.dirname(configPath), { recursive: true })
    fs.writeFileSync(temp, backup, 'utf-8')
    fs.renameSync(temp, configPath)
    return true
  } catch (error) {
    console.warn('[documents] failed to restore lark-cli config:', error)
    return false
  }
}

/* ------------------------------------------------------------------ 登录授权 */

/**
 * 登录授权要申请的权限。
 *
 * 与用户提的那条命令**逐字一致**（`lark-cli auth login --scope "docx:document:readonly"`）：
 * 这个 scope 是「读云文档」的权限集合，登录之后 CLI 才能在个人身份下解析文档。
 * 不在这里自作主张加 `docx:document`（写权限）——那会让用户在飞书授权页上看到
 * 一长串自己没预期的权限，而且改写权限属于产品决定，不该顺手带上。
 */
const LOGIN_SCOPE = 'docx:document:readonly'

/**
 * 后台等待授权的会话。
 *
 * 为什么需要它：CLI 的 `auth login` 是**阻塞**的（进程一直挂着，直到用户在浏览器里
 * 点完「授权」），而 IPC 不能挂十分钟。所以把它拆成两半：
 *
 *   1. `auth login --no-wait --json` 立刻返回 `device_code` + `verification_url`；
 *   2. 用 `auth login --device-code <code>` 在**后台**等，界面轮询本模块的会话状态。
 *
 * 这份状态只活在主进程内存里：它描述的是一次「正在进行中的浏览器授权」，
 * 进程退出即无意义（用户下次点授权会拿到一条新链接）。不落盘是刻意的 ——
 * `device_code` 是一次性凭据，写进磁盘只会多一处泄漏面。
 */
interface FeishuLoginSession {
  state: 'pending' | 'success' | 'failed'
  verificationUrl: string
  message: string
  identity: string
  /** 会话开始时间（毫秒），仅用于诊断 */
  startedAt: number
  /** 结束时间（毫秒）；`pending` 期间为 0 */
  finishedAt: number
}

let loginSession: FeishuLoginSession | null = null

/**
 * 正在阻塞等待用户授权的那个子进程。
 *
 * 只为了「取消等待」能被真正执行：不杀掉它，用户点了取消之后进程还在后台轮询飞书，
 * 而且 `startFeishuLogin` 会因为「会话还在 pending」把**那条已经放弃的链接**再交回去 ——
 * 用户下次点登录，打开的是一个他自己已经关掉的授权页。
 */
let loginChild: ChildProcess | null = null

/**
 * 结束态的保留时长。
 *
 * `success` / `failed` 是给用户的**一次性结论**（「现在可以推送了」/「链接过期了」）。
 * 留着它们对界面没用，反而会误导：几小时后打开弹窗还顶着「登录成功！现在可以推送了」，
 * 用户会以为刚才自己做了点什么。5 分钟刚好覆盖「关掉弹窗 → 浏览器里点完 → 回来再看」，
 * 再久的「已登录」由 `auth status` 的 `identities.user.available` 回答，
 * 那才是权威且不会过期的来源。
 */
const LOGIN_RESULT_TTL_MS = 5 * 60 * 1000

/**
 * 发起一次登录授权，返回需要用户在浏览器里打开的链接。
 *
 * 已有一次「正在等待」的会话时**直接复用**那条链接，不再起新一轮：
 * 用户点了两次「登录授权」时，他想要的是同一个页面，而不是让第一条链接失效
 * （CLI 每个 device flow 一条链接，覆盖掉等于把用户刚才在浏览器里打开的页面作废）。
 */
export async function startFeishuLogin(): Promise<FeishuLoginStartResult> {
  if (loginSession?.state === 'pending') {
    return { ok: true, verificationUrl: loginSession.verificationUrl, message: '' }
  }

  const binPath = await resolveLarkCli()
  if (!binPath) {
    return {
      ok: false,
      verificationUrl: '',
      message: '未找到 lark-cli。请先安装飞书命令行工具（npm 包 @larksuite/cli）后重试。',
    }
  }

  let result: CaptureResult
  try {
    result = await execCapture(
      binPath,
      ['auth', 'login', '--scope', LOGIN_SCOPE, '--no-wait', '--json'],
      null,
      PROBE_TIMEOUT_MS,
    )
  } catch (error) {
    return {
      ok: false,
      verificationUrl: '',
      message: error instanceof Error ? error.message : String(error),
    }
  }

  /*
   * 输出是纯 JSON（`--json` 下 CLI 不打人类可读的提示行），但失败同样可能走 stderr，
   * 因此两路都试一次。取不到合法信封时，把原文截一段带出去 —— 这类失败几乎都是
   * CLI 版本差异，不给原文就只能靠用户复述。
   */
  const envelope = parseEnvelopeQuietly(result.stdout) ?? parseEnvelopeQuietly(result.stderr)
  if (!envelope) {
    const raw = `${result.stdout}\n${result.stderr}`.trim()
    return {
      ok: false,
      verificationUrl: '',
      message: raw ? `无法解析 lark-cli 的输出：${raw.slice(0, 300)}` : 'lark-cli 未产生输出',
    }
  }

  if (envelope.ok === false) {
    return {
      ok: false,
      verificationUrl: '',
      message: describeLoginError(envelope.error, result.stderr || result.stdout),
    }
  }

  const deviceCode = String(envelope.device_code ?? '').trim()
  const verificationUrl = String(envelope.verification_url ?? '').trim()
  if (!deviceCode || !verificationUrl) {
    return {
      ok: false,
      verificationUrl: '',
      message: 'lark-cli 未返回授权链接（输出里缺少 device_code / verification_url）',
    }
  }

  const expiresIn = Number(envelope.expires_in) > 0 ? Number(envelope.expires_in) : 600
  loginSession = {
    state: 'pending',
    verificationUrl,
    message: '',
    identity: '',
    startedAt: Date.now(),
    finishedAt: 0,
  }

  /*
   * 后台等待，**不 await**（等它等于把 IPC 挂十分钟）。超时给 `expires_in` 再加一分钟：
   * 飞书侧的 device code 到期后 CLI 自己会以失败收尾，多出来的这一分钟只是让
   * 「CLI 已经在收尾」与「我们抢先判超时」不要撞在一起。
   */
  void waitForLoginCompletion(binPath, deviceCode, (expiresIn + 60) * 1000)

  return { ok: true, verificationUrl, message: '' }
}

/**
 * 取消当前这次登录授权（用户点了「取消等待」）。
 *
 * 做两件事，缺一不可：
 *  1. **杀掉**后台那个阻塞进程 —— 否则它会一直轮询飞书到 device code 过期；
 *  2. 清掉会话 —— 否则下一次 `startFeishuLogin` 会把这条已经放弃的链接再交回去。
 *
 * 不主动向飞书「撤销」这次 device flow：CLI 没有这条命令，而 device code 本身
 * 也会在 `expires_in` 后自然失效（实测试 10 分钟）。这里的目标只是「本地不再等」。
 */
export function cancelFeishuLogin(): void {
  if (loginChild) {
    // 整组杀：这个 CLI 是 node 包装壳 + 真二进制两层，只杀外壳的话真进程会继续等
    // （实测），取消就变成了只是「界面不再显示」。
    killChildTree(loginChild, true)
    loginChild = null
  }
  loginSession = null
}

/**
 * 清掉指定的那个进程句柄 —— 只在它**仍然是当前那个**时才清。
 *
 * 为什么不能直接 `loginChild = null`：一轮等待结束时，`loginChild` 可能已经指向
 * 用户取消后重新发起的那一轮。这里一清，新一轮的「取消等待」就再也杀不掉它自己的进程了。
 */
function clearLoginChild(child: ChildProcess | null): void {
  if (!child) return
  if (loginChild === child) loginChild = null
}

/** 读取当前登录授权的进展（界面轮询用）。没有任何会话时返回 `idle`。 */
export function getFeishuLoginStatus(): FeishuLoginStatus {
  if (!loginSession) {
    return { state: 'idle', verificationUrl: '', message: '', identity: '' }
  }
  /*
   * 过期的结束态按「没有会话」上报：`success` / `failed` 是一次性结论，
   * 留着它只会让界面上一直顶着一句早就过时的话（见 `LOGIN_RESULT_TTL_MS`）。
   * 顺手把会话清掉，省得它继续占着内存。
   */
  if (loginSession.state !== 'pending' && Date.now() - loginSession.finishedAt > LOGIN_RESULT_TTL_MS) {
    loginSession = null
    return { state: 'idle', verificationUrl: '', message: '', identity: '' }
  }
  return {
    state: loginSession.state,
    verificationUrl: loginSession.verificationUrl,
    message: loginSession.message,
    identity: loginSession.identity,
  }
}

/**
 * 后台等授权完成，并把结果写回会话。
 *
 * 成败**以 `auth status` 为准**，而不是以子进程退出码为准：
 * 退出码只说明「CLI 跑完了这条命令」，而「登录到底生效没有」是 `identities.user.available`
 * 回答的问题 —— 后者才是后续推送能不能换到个人身份的依据。
 */
async function waitForLoginCompletion(
  binPath: string,
  deviceCode: string,
  timeoutMs: number,
): Promise<void> {
  /*
   * 记住这一次等待属于哪个会话（用 `startedAt` 当身份）。
   *
   * 用户在等待期间完全可能点「取消等待」再重新发起一次；那时 `loginSession` 已经是新的
   * 那个了。若不校验，上一轮迟到的结果会写到新一轮上 —— 表现为「刚点登录，
   * 立刻显示授权失败」。
   */
  const sessionId = loginSession?.startedAt ?? 0
  /** 本轮 spawn 出来的那个进程；`catch` 里也要用它来「只清自己」。 */
  let spawned: ChildProcess | null = null

  try {
    const result = await execCapture(
      binPath,
      ['auth', 'login', '--device-code', deviceCode, '--json'],
      null,
      timeoutMs,
      {
        // 自成进程组 + 交出句柄：让「取消等待」能真的杀掉这个阻塞中的进程（含它的
        // 真二进制子进程，见 `ExecCaptureOptions.detachedGroup`）。
        detachedGroup: true,
        onSpawn: (child) => {
          spawned = child
          loginChild = child
        },
      },
    )
    /*
     * 只清**自己这一个**句柄。
     *
     * 直接写 `loginChild = null` 会误伤：用户可能在这一轮还在等的时候点了取消、
     * 又立刻重新发起，此时 `loginChild` 已经指向新一轮的进程 —— 这里一清，
     * 新一轮的「取消」就再也杀不掉那个进程了。
     */
    clearLoginChild(spawned)

    const status = await probeUserIdentity()
    if (status.userAvailable) {
      setLoginSession(sessionId, {
        state: 'success',
        identity: status.identity,
        message: '',
      })
      return
    }

    const envelope = parseEnvelopeQuietly(result.stdout) ?? parseEnvelopeQuietly(result.stderr)
    const message =
      envelope?.ok === false
        ? describeLoginError(envelope.error, result.stderr || result.stdout)
        : result.stderr.trim() || result.stdout.trim() || '授权未完成（未检测到已登录的个人身份）'
    setLoginSession(sessionId, { state: 'failed', message })
  } catch (error) {
    /*
     * 超时 / 二进制异常 / 被取消。
     *
     * 被「取消等待」杀掉时也会走到这里，此时 `loginSession` 已经是 null，
     * `setLoginSession` 会自行丢弃 —— 不需要在这里特判「是不是被取消的」。
     *
     * 仍然先问一次 `auth status`：用户在最后一刻完成授权、而 CLI 恰好已经到点被杀，
     * 是真实会发生的时序，此时身份其实已经生效。
     */
    clearLoginChild(spawned)
    const status = await probeUserIdentity().catch(() => ({ userAvailable: false, identity: '' }))
    if (status.userAvailable) {
      setLoginSession(sessionId, { state: 'success', identity: status.identity, message: '' })
      return
    }
    const message = error instanceof Error ? error.message : String(error)
    setLoginSession(sessionId, { state: 'failed', message: `授权失败：${message}` })
  }
}

/**
 * 写会话状态。
 *
 * `sessionId` 是发起这一轮时记下的 `startedAt`：只有它和当前会话对得上才写。
 * 对不上说明用户已经取消或重新发起过，「这一轮的结果」对新的那一轮毫无意义。
 */
function setLoginSession(
  sessionId: number,
  patch: Pick<FeishuLoginSession, 'state'> & Partial<FeishuLoginSession>,
) {
  if (!loginSession || loginSession.startedAt !== sessionId) return
  if (loginSession.state !== 'pending') return
  loginSession = { ...loginSession, ...patch, finishedAt: Date.now() }
}

/** 问一次 `auth status`，只取「有没有可用的个人身份」。失败按「没有」处理。 */
async function probeUserIdentity(): Promise<{ userAvailable: boolean; identity: string }> {
  const status = await getFeishuStatus()
  return { userAvailable: status.userAvailable, identity: status.identity }
}

/**
 * 登录授权失败的说明：在通用的 `describeCliError` 之上补一条针对性提示。
 *
 * 补这条的原因来自实际反馈的报错：
 *   `device authorization failed: The provided scope list contains invalid or
 *    malformed scopes. Please ensure all scopes are valid.`
 * CLI 这句是纯英文且不自解释。但**不能断言**「就是应用没开权限」——
 * 同一个 scope 在别的时刻可能又成功了（实测过），所以这里用条件式措辞：
 * 给出一个最可能的排查方向，而不是替 CLI 下结论。
 */
function describeLoginError(error: CliErrorBody | undefined, raw: string): string {
  const base = describeCliError(error, raw)
  const text = `${error?.message ?? ''} ${raw}`.toLowerCase()
  if (text.includes('scope') && /(invalid|malformed)/.test(text)) {
    return [
      base,
      '若反复出现：请确认该应用已在飞书开放平台「权限管理」里申请 `docx:document:readonly`（云文档-读取）并已发布。',
    ].join('\n')
  }
  return base
}

/**
 * 尝试把一段文本解析成 CLI 信封，解析不出来返回 null。
 *
 * 与 `parseCliJson` 的差别只在**不抛异常**：这里面对的原始输出来自失败路径
 * （可能压根不是 JSON），抛出去只会把「CLI 说了什么」变成一句笼统的解析错误。
 */
function parseEnvelopeQuietly(raw: string): CliEnvelope | null {
  try {
    return parseCliJson(raw)
  } catch {
    return null
  }
}

/* ------------------------------------------------------------------ 推送实现 */

/**
 * `docs +create` / `docs +update` 的响应里我们真正需要的字段。
 *
 * 两个命令的返回形状不同但交集明确：
 *  - create：`data.document.{document_id,url,revision_id}` + `data.warnings`
 *  - update：`data.result = "success"` + `data.document.{revision_id,url}` + `data.warnings`
 *
 * `permission_grant` 的**挂载位置**在实测里只见过顶层与 `data` 两种可能，
 * 因此两处都找一遍 —— 这是一个「丢了它用户就会撞上没权限」的字段，值得防御性读取。
 */
function readDocumentPayload(envelope: CliEnvelope): {
  documentId: string
  url: string
  warnings: string[]
  permissionGrant: { status: string; message: string }
} {
  const data = (envelope.data ?? {}) as Record<string, unknown>
  const document = (data.document ?? {}) as Record<string, unknown>
  const warnings = Array.isArray(data.warnings) ? data.warnings.map((item) => String(item)) : []

  const rawGrant = (data.permission_grant ?? envelope.permission_grant) as
    | { status?: unknown; message?: unknown }
    | undefined
  const permissionGrant = rawGrant
    ? {
        status: String(rawGrant.status ?? ''),
        message: String(rawGrant.message ?? ''),
      }
    : { status: '', message: '' }

  return {
    documentId: String(document.document_id ?? '').trim(),
    url: String(document.url ?? '').trim(),
    warnings,
    permissionGrant,
  }
}

/**
 * 依据身份与授权结果，产出面向用户的判读。
 *
 * 这是本模块存在感最强的一段文案逻辑，因为**它替代的是一个静默失败**：
 * bot 身份能「成功」创建文档、接口返回 ok、链接也能复制出来，唯一致命的细节是
 * 用户点开时看到「没有权限访问」。不解掉这个信息差，用户会以为是我们推错了内容。
 *
 * 判读规则（按优先级）：
 *  - 已绑定到用户指定的文档（push 模式）时不说身份问题 —— 那篇文档本来就属于用户，
 *    正文写进去了就是写进去了，能不能看是用户自己的权限设置决定的。
 *  - user 身份：没有额外要说的（文档就在用户自己的空间里）。
 *  - bot 身份 + grant 成功：可以看，但仍然提示「归属应用」这一层 —— 别处的用户
 *    或后续的权限调整都可能让它变回打不开，说清楚比不说好。
 *  - bot 身份 + grant 未成功：说明「归属在应用」这一层事实，并把 `auth login`
 *    明确标成**可选**的改善手段 —— 它不是使用前提（推送已经成功了），
 *    只是让文档归到用户自己名下的那条路。
 *
 * 这里最容易写坏的一句话是把 `auth login` 说成「解决办法」。它不是：`config init`
 * 写过应用凭据之后，应用身份本来就能直接推、也确实推成功了。把它讲成必做步骤，
 * 用户会拿着一条能用的链接，却以为自己还得去终端里做点什么。
 */
function buildIdentityWarnings(
  identity: string,
  mode: DocumentFeishuShare['mode'],
  grant: { status: string; message: string },
): string[] {
  if (mode === 'push') return []

  if (identity === 'user') return []

  if (identity === 'bot') {
    if (grant.status === 'granted') {
      return ['文档由应用身份创建，已自动为你授予访问权限。若其它人需要查看，请在飞书中按需添加协作者。']
    }
    return [
      '文档已成功写入，可正常使用。它以应用身份创建（`lark-cli config init` 配置的应用），归属该应用而不是你的飞书账号，因此你本人打开链接可能显示「没有权限访问」。',
      '无需先登录 lark-cli 才能推送 —— 上面这条只是「归属」带来的权限差异。若想让文档归你自己所有、打开即有权限，可选地执行 lark-cli auth login 登录个人身份后重新推送。',
    ]
  }

  return ['文档已写入，但无法确认本次推送使用的身份。若打开链接提示无权限，可执行 lark-cli auth login 登录个人身份后重试（可选步骤，不是使用前提）。']
}

export interface PublishToFeishuOptions {
  /** 本地文档 id（记账的键） */
  documentId: string
  /** 要推送的正文（渲染层持有「用户此刻看到的那一份」，可能还没落库） */
  markdown: string
  /** 文档标题；飞书侧标题不做列宽截断（那是 自建服务接口的限制） */
  title?: string
  /** 标题为空时的兜底 */
  fallbackTitle?: string
  /**
   * 指定一个**已有的**飞书文档链接 / token 作为推送目标。
   *
   * 传入时进入 push 模式：只覆盖正文，不动标题（标题由用户在飞书里维护），
   * 并把这组映射写进记账 —— 于是「下次更新」也走同一篇。
   */
  targetUrl?: string
  /** 忽略已有绑定，强制新建一篇 */
  forceNew?: boolean
  /** 与自建服务通道同义：正文被改写（图片地址）后是否由主进程写回文档库 */
  persistRewrittenContent?: boolean
}

/**
 * 把本地文档推到飞书云文档，返回可直接打开的链接。
 *
 * 三种走向，按优先级：
 *  1. `targetUrl` 有值 → push 到指定文档（用户说「就发到这一篇上」）；
 *  2. 记账里有绑定且未 `forceNew` → 更新那一篇（链接不变，内容跟上）；
 *  3. 其余 → 新建一篇。
 *
 * `+update --command overwrite` 的取舍：飞书侧还提供 `str_replace` / `block_replace`
 * 等**定点**编辑命令，它们对「只改了几行」的场景更友好（不会重建全文、不会打断协作者的
 * 局部编辑）。但本地文档与飞书文档之间**没有行级对应关系** —— Markdown 一旦经过飞书的
 * 块模型往返（实测：段落变成 `<p>`、表格变成 `<table>`、`##` 变成 `<h2>`），
 * 行号与块 id 都对不上了。在没有「到底哪几段变了」的可信 diff 之前，
 * 全量覆盖是唯一不会写错的选择。要做增量编辑，前提是先建立块级映射，另说。
 */
export async function publishDocumentToFeishu(
  options: PublishToFeishuOptions,
): Promise<FeishuPublishResult> {
  const documentId = String(options.documentId ?? '').trim()
  if (!documentId) throw new Error('缺少文档 id')

  const title = String(options.title ?? '').trim() || String(options.fallbackTitle ?? '').trim()
  const targetUrl = String(options.targetUrl ?? '').trim()

  /*
   * 图片先处理（复用 自建服务通道那套：本地协议地址 -> 公开图床地址）。
   *
   * 顺序与自建服务侧完全一致，理由也一样：反过来的话云端会先存下一份带
   * `forge-document-image://` 的正文 —— 那个协议只有本机主进程认得，飞书上就是一排破图。
   * 见文件头「正文里的本地图片」一节的取舍说明。
   */
  const prepared = await uploadLocalDocumentImages(String(options.markdown ?? ''))

  const map = readFeishuShareMap()
  const existing = options.forceNew ? undefined : map[documentId]

  /*
   * 本地库里的正文同样要跟上（图片地址已被换成线上地址），否则第二次推送会把同一张图
   * 再传一遍。与自建服务侧同款取舍：`persistRewrittenContent === false` 表示渲染层
   * 自己会用 `imageReplacements` 改写编辑器并落库，主进程再写一次就成了两条路径改同一份正文。
   */
  const changed = prepared.markdown !== String(options.markdown ?? '')
  if (changed && options.persistRewrittenContent !== false) {
    try {
      saveDocumentContent(documentId, prepared.markdown)
    } catch (error) {
      // 文档已在别处被删：不阻断推送（推送是「把这篇文章发出去」，与本地是否还留着无关）。
      console.warn('[documents] failed to persist rewritten image sources for feishu:', error)
    }
  }

  /*
   * 目标判定。括号不能省：`||` 的优先级高于三元，少一层括号会让
   * 「existing?.mode === 'push'」变成整条三元的条件而不是 `||` 的右操作数。
   */
  const mode: DocumentFeishuShare['mode'] =
    (targetUrl || existing?.mode === 'push') ? 'push' : 'create'
  // push 模式下「目标文档」的来源：本次指定 > 记账里记着的。
  const pushToken = targetUrl || (existing?.mode === 'push' ? existing.token : '')
  const updateToken = pushToken || existing?.token || ''

  let token = ''
  let url = ''
  let created = false
  let identity = ''
  let serverWarnings: string[] = []
  let permissionGrant = { status: '', message: '' }

  if (updateToken) {
    /*
     * 更新已绑定的那一篇。
     *
     * `overwrite` 只覆盖正文，**不传 `--title`**：飞书的 `+update` 没有改标题的能力，
     * 改名要走 `drive +update-title`。而 push 模式下标题本来就归用户管，
     * 顺手替用户改名反而是一种越权；create 模式下标题在首次创建时已经写对，
     * 之后本地改名要不要同步过去，属于一个独立的产品决定，这里不擅自替你定。
     *
     * 走 `runLarkWithIdentityFallback`：更新**别人的文档**是本模块唯一会撞权限墙的地方，
     * 若本机登录了个人身份，换过去通常一次就成了（详见该函数的说明）。
     */
    const outcome = await runLarkWithIdentityFallback([
      'docs', '+update',
      '--doc', updateToken,
      '--command', 'overwrite',
      '--doc-format', 'markdown',
      '--content', '-',
    ], { stdin: prepared.markdown })

    const payload = readDocumentPayload(outcome.envelope)
    token = payload.documentId || updateToken
    url = payload.url || existing?.url || ''
    identity = String(outcome.envelope.identity ?? '')
    serverWarnings = payload.warnings
    created = false
  } else {
    const args = [
      'docs', '+create',
      '--doc-format', 'markdown',
      '--content', '-',
    ]
    if (title) args.push('--title', title)

    const envelope = await runLark(args, { stdin: prepared.markdown })

    const payload = readDocumentPayload(envelope)
    token = payload.documentId
    url = payload.url
    identity = String(envelope.identity ?? '')
    serverWarnings = payload.warnings
    permissionGrant = payload.permissionGrant
    created = true
    if (!token) throw new Error('飞书未返回文档 token，无法完成记账')
  }

  if (!url) {
    /*
     * 只有 token、没有链接时自己拼一条：飞书 docx 的链接形态是
     * `https://<tenant>.feishu.cn/docx/<token>`，但 tenant 域名本地无从得知
     * （实测 `+inspect` 会把换来的规范链接给全，因此这里不猜，只在真的缺链接时兜底为 token 本身）。
     */
    url = token
  }

  const binding: DocumentFeishuShare = {
    documentId,
    token,
    url,
    mode,
    updatedAt: new Date().toISOString(),
    title,
    identity,
  }
  map[documentId] = binding
  writeFeishuShareMap(map)

  return {
    ...binding,
    created,
    permissionGrant,
    warnings: buildIdentityWarnings(identity, mode, permissionGrant),
    serverWarnings,
    images: prepared.images,
    imageReplacements: prepared.replacements,
  }
}

/**
 * 空跑：把要发的请求打出来，但不真的发。
 *
 * 为什么值得单独开放一个口子：**用 bot 身份真跑一次的代价是一篇用户打不开的文档**。
 * 而在动手之前，「会以什么身份、发到哪一篇」恰好是用户最需要先确认的两件事。
 * `--dry-run` 恰好只回答这两件，且没有任何副作用。
 *
 * 正文照旧走 stdin：空跑的输出是 CLI 打印的请求体，正文不会因此泄漏到命令行里
 * （`--content -` 在 dry-run 下也不会被读进请求体，实测输出里的 content 只含标题）。
 */
export async function dryRunDocumentToFeishu(
  options: PublishToFeishuOptions,
): Promise<FeishuDryRunResult> {
  const targetUrl = String(options.targetUrl ?? '').trim()
  const title = String(options.title ?? '').trim() || String(options.fallbackTitle ?? '').trim()
  const existing = options.forceNew ? undefined : readFeishuShareMap()[String(options.documentId ?? '').trim()]
  const updateToken = targetUrl || existing?.token || ''

  const args = updateToken
    ? [
        'docs', '+update',
        '--doc', updateToken,
        '--command', 'overwrite',
        '--doc-format', 'markdown',
        '--content', '-',
        '--dry-run',
      ]
    : [
        'docs', '+create',
        '--doc-format', 'markdown',
        '--content', '-',
        ...(title ? ['--title', title] : []),
        '--dry-run',
      ]

  const envelope = await runLark(args, { stdin: String(options.markdown ?? '') })

  return {
    action: updateToken ? 'update' : 'create',
    token: updateToken,
    command: (await resolveLarkCli()) ? buildCommandPreview('lark-cli', args) : '',
    request: JSON.stringify(envelope.data ?? envelope, null, 2),
    identity: String(envelope.identity ?? ''),
  }
}

/**
 * 生成给人看的命令预览。
 *
 * `--content -` 是「正文走 stdin」的标记，这里额外把这一点写进预览里：
 * 直接照抄这行命令去终端跑会**卡住等输入**，标注清楚比让人自己踩一次好。
 */
function buildCommandPreview(bin: string, args: string[]): string {
  const parts = [bin, ...args.map((arg) => (/[\s"'$`\\]/.test(arg) ? JSON.stringify(arg) : arg))]
  if (args.includes('-')) parts.push('  # 正文经 stdin 传入；在终端里执行时需自行喂入内容')
  return parts.join(' ')
}
