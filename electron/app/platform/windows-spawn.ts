import fs from 'node:fs'
import path from 'node:path'

/**
 * Windows 上的可执行文件解析 + spawn 适配。
 *
 * ------------------------------------------------------------------ 为什么必须要这一层
 *
 * POSIX 上 `spawn('npx', [...])` 会用到 PATH 里的 `npx` 脚本（带 shebang），能直接跑。
 * Windows 上没有 shebang 机制：npm/pnpm 装出来的是 `npx.cmd`、`uvx.exe` 这种带扩展名的
 * 批处理/可执行文件，而 `spawn('npx')` **不会**自动补 `.CMD`，结果就是：
 *
 *     Error: spawn npx ENOENT
 *
 * 本项目内置的两个 MCP 服务（codegraph / code-review-graph）正好都是 `npx` 启动的，
 * 因此这一条不处理，Windows 上 MCP 全挂。
 *
 * 三种处理方式，各自的坑：
 *  1. `spawn(name, args)`：找不到 `.cmd`，ENOENT；
 *  2. `spawn(name, args, { shell: true })`：能跑，但 Node 会把 args 拼成一条命令行字符串，
 *     路径里带空格/`&`/`^` 时被 cmd 二次解释（Windows 上用户目录常含空格）；
 *  3. `spawn('cmd.exe', ['/d','/s','/c', '""<file>"', ...args])`：唯一能保证
 *     「参数原样传递」的写法。**本文件采用这种方式。**
 *
 * 注意 `windowsVerbatimArguments`：交给 cmd 时必须让它自己按 cmd 规则拼，
 * 同时我们用 `""` 包住可执行文件路径（cmd 的怪癖：`cmd /c ""a b.exe""` 才正确）。
 */

const PATH_EXT = (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD')
  .split(';')
  .map((ext) => ext.trim().toLowerCase())
  .filter(Boolean)

/** 这些扩展名在 Windows 上无法被 spawn 直接执行，需要经 cmd.exe。 */
const SCRIPT_EXTENSIONS = ['.cmd', '.bat']

/**
 * 在 PATH 里解析可执行文件（自动补 PATHEXT）。
 *
 * 返回空串表示没找到——调用方应保留原名，让 spawn 报一个更直观的错。
 */
export function resolveExecutableOnWindows(command: string): string {
  if (!command) return ''
  // 已经是绝对/相对路径：直接判断存在性（仍要补扩展名）
  if (command.includes('\\') || command.includes('/') || path.isAbsolute(command)) {
    if (fs.existsSync(command)) return command
    for (const ext of PATH_EXT) {
      const candidate = `${command}${ext}`
      if (fs.existsSync(candidate)) return candidate
    }
    return ''
  }

  const lower = command.toLowerCase()
  const hasKnownExt = PATH_EXT.some((ext) => lower.endsWith(ext))
  const names = hasKnownExt ? [command] : PATH_EXT.map((ext) => `${command}${ext}`)

  // PATH 条目在 Windows 上可能带引号（Git for Windows 装完就写成 `"C:\Program Files\Git\cmd"`），
  // 不去掉的话拼出的路径永远 existsSync=false，表现为「装了却检测不到」。
  const dirs = (process.env.PATH || '')
    .split(path.delimiter)
    .map((dir) => dir.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean)
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = path.join(dir, name)
      try {
        if (fs.existsSync(candidate)) return candidate
      } catch {
        // 忽略无权限目录
      }
    }
  }
  return ''
}

export interface WindowsSpawnPlan {
  file: string
  args: string[]
  /** 是否需要在 argv 里使用 verbatim 模式（经 cmd.exe 时必须为 true）。 */
  windowsVerbatimArguments: boolean
}

/**
 * 按 cmd.exe 的规则给单个参数加引号。
 *
 * 只含普通字符的参数原样返回（`git status` 这类命令不会被无谓地加引号）；
 * 含空白或 cmd 元字符（`& | < > ^ ( )`）的才包双引号，内部引号用 `""` 转义。
 */
function quoteCmdArgument(value: string): string {
  const text = String(value ?? '')
  if (!text) return '""'
  if (!/[\s"&|<>^()]/.test(text)) return text
  return `"${text.replace(/"/g, '""')}"`
}

/**
 * 构造 `cmd.exe /d /s /c` 后面的那**一整段**命令行文本。
 *
 * ---------------------------------------------------------------- 为什么是这个形状
 *
 * `cmd /s /c` 的解析规则（`cmd /?` 文档里的第 2 条，「/S 存在时强制走这条」）：
 *
 *   > 如果第一个字符是引号，则剥掉最外层第一个引号，并去掉命令行上最后一个引号。
 *
 * 因此想让它把 `"C:\Program Files\...\code.cmd" "D:\my project"` 原样交给下层，
 * 就必须**在最外面再多包一层引号**：
 *
 *     ""C:\Program Files\...\code.cmd" "D:\my project""
 *      ↑                                      ↑
 *      剥掉这两个                                    → 得到干净的实参
 *
 * ---------------------------------------------------------------- 之前踩过的坑
 *
 * 旧实现是 `['/d','/s','/c', `"${file}"`, ...args]` —— 只给 exe 路径加了引号。
 * 这样有两个独立的故障点：
 *
 *  1. `windowsVerbatimArguments` 为 false 时，Node 会**再加一次**引号，得到
 *     `\"C:\...\code.cmd\"`，cmd 剥外层后剩 `\"C:\Program Files\...` → 命令找不到；
 *  2. 就算开了 verbatim，cmd 剥掉最外层那对引号后，`"C:\...\code.cmd"` 只剩
 *     `C:\...\code.cmd`（引号被吃掉），路径里的空格又把命令切成两段。
 *
 * 两者表现都是**静默失败**：`spawn` 本身成功（cmd.exe 起来了），所以只在
 * `spawn` 事件里 resolve 的调用方永远看不到错误。
 */
export function buildWindowsCmdCommandLine(file: string, args: string[]): string {
  const tail = args.length ? ` ${args.map(quoteCmdArgument).join(' ')}` : ''
  return `""${file}"${tail}"`
}

/**
 * 把「逻辑命令 + 参数」翻译成 Windows 上真正能 spawn 的形式。
 *
 * - `.cmd` / `.bat`：`cmd.exe /d /s /c "<buildWindowsCmdCommandLine(...)>"`（verbatim）
 * - `.exe`：直接 spawn（不经 shell，参数最安全）
 * - 解析不到：原样返回，让上层拿到 ENOENT 并给出可读提示
 */
export function planWindowsSpawn(command: string, args: string[]): WindowsSpawnPlan {
  const resolved = resolveExecutableOnWindows(command) || command
  const lower = resolved.toLowerCase()

  if (SCRIPT_EXTENSIONS.some((ext) => lower.endsWith(ext))) {
    const comspec = process.env.ComSpec || 'cmd.exe'
    return {
      file: comspec,
      args: ['/d', '/s', '/c', buildWindowsCmdCommandLine(resolved, args)],
      // 整段命令行由 buildWindowsCmdCommandLine 按 cmd 规则拼好，
      // 必须让 Node 原样传递，否则会被二次加引号（见上面的注释）。
      windowsVerbatimArguments: true,
    }
  }

  return { file: resolved, args, windowsVerbatimArguments: false }
}
