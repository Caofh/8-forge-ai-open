/**
 * Windows 上把「POSIX 惯用命令」映射成 cmd.exe 的等价命令。
 *
 * ------------------------------------------------------------------ 为什么需要这一层
 *
 * `run_command` 的用法示例（`WorkflowInspector` 里 run_command 的默认参数）、历史
 * 工作流、以及模型早期生成的命令里充满了 `pwd` / `ls` / `cat` / `cd ~/xxx`。cmd.exe
 * 里并没有这些东西，于是：
 *
 *     $ pwd
 *     'pwd' 不是内部或外部命令，也不是可运行的程序或批处理文件。
 *     exit code: 1
 *
 * 用户看到的就是「工作流跑失败了」，而模型也常会因此反复重试同一条命令。
 *
 * ------------------------------------------------------------------ 路径：这是最容易踩的一层
 *
 * 从 macOS 迁过来的工作流几乎都是这个写法：
 *
 *     cd ~/work/projects && pwd
 *
 * 在 cmd 里它有三处不成立：
 *  1. `~` 不会被展开（那是 POSIX shell 的约定）；
 *  2. 分隔符是 `\` 不是 `/`；
 *  3. `cd` 换盘符要加 `/d`，否则切到别的盘只是「换目录不换盘」。
 *
 * 因此本层会：
 *  - 把**行首或空白后**的 `~/xxx`、`~\xxx` 展开成 `%USERPROFILE%\xxx`
 *    （双引号内不展开，与 POSIX 一致：mac 上 `cd "~/x"` 同样不会展开）；
 *  - 把 `cd <路径>` 改写成 `cd /d <路径>`，并把路径里的 `/` 换成 `\`；
 *  - 允许路径写成正斜杠 —— 这一条对工作流尤其重要：工具参数是 JSON，
 *    手写 `"command": "cd C:\Users\admin"` 里的 `\U` 是非法转义，整段 JSON 会解析
 *    失败（界面表现为「命令为空」）。改成正斜杠就没有转义问题。
 *
 * ------------------------------------------------------------------ 刻意做得很窄
 *
 * 只做**整条命令完全匹配**的映射，不做任何词法替换：
 *  - 管道 `|`、重定向 `>`/`<`、单 `&`、`;` 出现时，整段原样返回（`ls *.ts | head`
 *    交给 cmd 自己报错，比翻成 `dir *.ts | head` 再报一个更难懂的错误要好）；
 *  - 参数以 `-` / `/` 开头（`ls -la`、`cat -n x`、`cd /d C:\x`）时也原样返回：
 *    那是选项，cmd 的对应命令根本没有等价参数；
 *  - 唯一被拆开的组合符是 `&&`：它是 cmd 与 POSIX 共有语义，逐段翻译后原样拼回去，
 *    所以 `cd ~/work/projects && pwd` 这种迁移写法能整条跑通。
 *
 * 其余命令（`rm -rf`、`find`、`sed` 等）**不做猜测性翻译**：语义并不等价，
 * 猜错比报错更糟。这类命令仍会以 cmd 的报错形式返回，而报错本身会被
 * `windows-process-output.ts` 解码成可读中文。
 */

interface AliasRule {
  pattern: RegExp
  build: (match: RegExpMatchArray) => string
}

/** cmd 里展开成用户主目录的变量。`%VAR%` 在双引号内同样会被展开。 */
const HOME_TILDE = '%USERPROFILE%'

/**
 * 除 `&&` 之外的组合符。
 *
 * `&&` 在进入本函数前已被 `splitCommandChain` 切走，所以剩下出现的 `&` 都是单个的
 * （cmd 里表示「无论上一条成败都继续」），与 POSIX 语义不同，不猜。
 */
function hasUnsupportedOperator(segment: string): boolean {
  return /[|&;<>()]/.test(segment)
}

/** 参数看起来像 POSIX 选项（`-la`、`--color`）或 cmd 开关（`/d`）：不做翻译。 */
function isOptionLike(value: string): boolean {
  if (!value) return false
  return value.startsWith('-') || value.startsWith('/')
}

/**
 * 按顶层 `&&` 切分命令链（双引号内的 `&&` 不切）。
 *
 * 之所以只认 `&&`：它是 cmd 与 POSIX 语义一致的唯一连接符，逐段翻译后再拼回去
 * 不会改变执行顺序；其余组合符一律整段放弃翻译。
 */
function splitCommandChain(command: string): string[] {
  const parts: string[] = []
  let current = ''
  let inDoubleQuote = false
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index]
    if (char === '"') {
      inDoubleQuote = !inDoubleQuote
      current += char
      continue
    }
    if (!inDoubleQuote && char === '&' && command[index + 1] === '&') {
      parts.push(current)
      current = ''
      index += 1
      continue
    }
    current += char
  }
  parts.push(current)
  return parts
}

/**
 * 把 `~/xxx` / `~\xxx` 展开成 `%USERPROFILE%\xxx`。
 *
 * 只认「行首或空白/引号后」的 `~` 且后面必须紧跟分隔符，因此 `echo ~`、`a~b`
 * 这类正常文本不会被误改。双引号内的内容不处理（与 POSIX 语义一致）。
 */
function expandHomeTilde(command: string): string {
  let output = ''
  let inDoubleQuote = false
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index]
    if (char === '"') {
      inDoubleQuote = !inDoubleQuote
      output += char
      continue
    }
    if (!inDoubleQuote && char === '~') {
      const previous = output[output.length - 1]
      const next = command[index + 1]
      const atTokenStart = previous === undefined || /[\s"'=]/.test(previous)
      if (atTokenStart && (next === '/' || next === '\\')) {
        output += HOME_TILDE
        continue
      }
    }
    output += char
  }
  return output
}

/** 只有含空白时才加双引号：cmd 的引号在 spawn 传参时最容易被转义滑掉，能不加就不加。 */
function quoteIfNeeded(value: string): string {
  return /\s/.test(value) ? `"${value}"` : value
}

function toWindowsPath(value: string): string {
  return value.replace(/\//g, '\\')
}

/**
 * 拆掉包裹参数的一层引号。
 *
 * 只处理「整段被同一个引号包住」的情况；内部还有引号的复杂写法直接放弃（返回 null），
 * 交给 cmd 自己处理。单引号也认 —— mac 用户习惯 `cd '~/My Projects'`，而 `'` 在 cmd
 * 里只是普通字符，不转换的话路径会带上两个单引号。
 */
function stripWrappingQuotes(value: string): { text: string; quoted: boolean } | null {
  const trimmed = value.trim()
  if (!trimmed) return null
  const first = trimmed[0]
  const last = trimmed[trimmed.length - 1]
  if ((first === '"' || first === "'") && last === first && trimmed.length >= 2) {
    const inner = trimmed.slice(1, -1)
    if (inner.includes(first)) return null
    return { text: inner, quoted: true }
  }
  if (trimmed.includes('"') || trimmed.includes("'")) return null
  return { text: trimmed, quoted: false }
}

/**
 * POSIX 绝对路径（`/Users/you/...`）在 Windows 上没有任何对应物。
 *
 * 与其让 cmd 报「系统找不到指定的路径」（用户完全不知道是自己写法的问题），
 * 不如直接回一段**纯 ASCII** 的提示并让命令以非 0 退出 —— 中文不能走这条通道，
 * cmd 的输出按控制台代码页编码，塞 UTF-8 中文过去只会变成乱码。
 */
function posixAbsoluteHint(target: string): string {
  return [
    `echo [8-forge-ai] POSIX absolute path can not be used on Windows: ${target}`,
    'echo [8-forge-ai] Use a Windows path instead, for example: cd /d %USERPROFILE%\\work\\projects',
    'exit /b 1',
  ].join(' & ')
}

/**
 * `cd <目标>` 的改写。
 *
 * 返回 null 表示「不翻译，原样交给 cmd」。
 */
function buildCdCommand(rawTarget: string): string | null {
  const parsed = stripWrappingQuotes(rawTarget)
  if (!parsed) return null

  let text = parsed.text.trim()
  if (!text) return null

  // `cd /d C:\x` 是用户自己写对了 cmd 语法，别动它；`cd -` 同理（POSIX 的返回上一级，
  // Windows 没有等价语义）。
  if (/^-/.test(text) || /^\/[dD](?:\s|$)/.test(text)) return null

  if (text === '~') text = HOME_TILDE
  else if (/^~[\\/]/.test(text)) text = HOME_TILDE + text.slice(1)

  if (/^\/(?!\/)/.test(text)) return posixAbsoluteHint(text)

  // 未加引号却含空白：说明是多个参数，不猜。
  if (!parsed.quoted && /\s/.test(text)) return null

  // `cd /d` 对相对路径同样安全（/d 只影响「是否切换盘符」），统一加上省一个分支。
  return `cd /d ${quoteIfNeeded(toWindowsPath(text))}`
}

/** 取一个「单一路径参数」并转成 Windows 形式；不认识的写法返回 null。 */
function resolvePathArgument(raw: string): string | null {
  const parsed = stripWrappingQuotes(raw)
  if (!parsed) return null
  const text = parsed.text.trim()
  if (!text) return null
  if (!parsed.quoted && /\s/.test(text)) return null
  if (text.startsWith('-')) return null
  // 引号里的 `~` 不做展开（与 POSIX 一致），此处必须放弃翻译：否则会得到
  // `~\work\projects` 这种「以字面量 ~ 为目录名」的路径，比原样报错更难排查。
  if (text.startsWith('~')) return null
  if (/^\/(?!\/)/.test(text)) return null
  return toWindowsPath(text)
}

const ALIAS_RULES: AliasRule[] = [
  // 打印当前目录。cmd 的 `cd`（不带参数）就是打印当前目录，语义完全一致。
  { pattern: /^pwd$/i, build: () => 'cd' },
  // 清屏
  { pattern: /^clear$/i, build: () => 'cls' },
  /**
   * 打印当前日期时间。
   *
   * 注意**不能**直接映射成 `date`：cmd 的 `date` 不带 `/t` 时会进入「输入新日期」
   * 的交互提示，stdin 被 ignore 后会立刻 EOF，命令以非 0 退出 —— 界面看到的就是
   * 「工作流示例跑失败」。而 POSIX `date` 的语义（打印日期时间）对应的是这两个变量。
   * 带参数的形式（`date +%Y`、`date /t`）一律不翻译。
   */
  { pattern: /^date$/i, build: () => 'echo %date% %time%' },
  /**
   * 切换目录。
   *
   * 这是从 macOS 迁过来的工作流最常用的一句（`cd ~/work/projects && npm run dev`）。
   * 不带参数时与 POSIX 一致（`cd` 打印当前目录），带参数时补 `/d` 并规范化分隔符。
   */
  {
    pattern: /^cd(?:\s+(.+))?$/i,
    build: (match) => {
      const target = match[1]
      if (target === undefined || !target.trim()) return 'cd'
      return buildCdCommand(target) ?? match[0]
    },
  },
  // 列目录：只接受「无参数」或「一个路径」
  {
    pattern: /^ls(?:\s+(.+))?$/i,
    build: (match) => {
      const target = match[1]
      if (target === undefined || !target.trim()) return 'dir'
      if (isOptionLike(target.trim())) return match[0]
      const resolved = resolvePathArgument(target)
      return resolved === null ? match[0] : `dir ${quoteIfNeeded(resolved)}`
    },
  },
  // 查看文件内容
  {
    pattern: /^cat\s+(.+)$/i,
    build: (match) => {
      if (isOptionLike(match[1].trim())) return match[0]
      const resolved = resolvePathArgument(match[1])
      return resolved === null ? match[0] : `type ${quoteIfNeeded(resolved)}`
    },
  },
  // 查命令位置（参数是命令名，不是路径，因此不做分隔符转换）
  {
    pattern: /^which\s+([^\s"'|&;<>]+)$/i,
    build: (match) => (isOptionLike(match[1]) ? match[0] : `where ${match[1]}`),
  },
]

/** 翻译单个命令片段；无法翻译时返回传入值（调用方据此判断是否改动过）。 */
function translateSegment(segment: string): string {
  const core = segment.trim()
  if (!core) return segment
  /**
   * 含管道 / 重定向 / 单个 `&` / `;` 时整段放弃翻译 —— 包括**不做** `~` 展开。
   *
   * 反过来做就会得到半成品：`cd ~/a > nul` 会被展开成 `cd %USERPROFILE%/a > nul`，
   * 而 cmd 的 `cd` 会把正斜杠当开关解析，报出来的错跟原意完全对不上。这种时候
   * 原样交给 cmd 反而更容易看懂。
   */
  if (hasUnsupportedOperator(core)) return segment

  const expanded = expandHomeTilde(core)

  for (const rule of ALIAS_RULES) {
    const match = expanded.match(rule.pattern)
    if (!match) continue
    const next = rule.build(match)
    // 规则内部放弃翻译时会返回匹配到的原文，此时保留片段原貌（含两侧空格）。
    return next === match[0] ? segment : next
  }

  // 没有规则匹配：只有在 `~` 被展开时才返回新值（例如 `node ~/x.js`），否则原样保留。
  return expanded === core ? segment : expanded
}

/**
 * 把 POSIX 惯用命令翻译成 cmd.exe 的等价命令。
 *
 * 不匹配任何规则时**原样返回**，因此对手写正确命令、PowerShell 命令、以及所有
 * macOS/Linux 场景都没有影响（mac 侧调用点根本不会进这个函数）。
 */
export function normalizeWindowsCommand(command: string): string {
  const trimmed = command.trim()
  if (!trimmed) return command

  /**
   * 只按顶层 `&&` 分段：它是 cmd 与 POSIX 唯一语义一致的连接符，逐段翻译后拼回去
   * 不会改变执行顺序，于是 `cd ~/work/projects && npm run dev` 这种迁移写法能整条跑通。
   */
  const segments = splitCommandChain(trimmed)
  const originalJoined = segments.map((segment) => segment.trim()).join(' && ')
  const translatedJoined = segments.map((segment) => translateSegment(segment).trim()).join(' && ')

  // 一段都没改（含没做 `~` 展开）就返回原字符串，避免平白调整空格。
  return translatedJoined === originalJoined ? trimmed : translatedJoined
}
