/**
 * 「工具参数里的反斜杠」补救（纯函数，主进程与渲染层共用）。
 *
 * ------------------------------------------------------------------ 问题是什么
 *
 * Windows 的目录分隔符是 `\`，而工具参数又是 JSON：
 *
 *     { "command": "cd C:\Users\admin" }
 *
 * 这段 JSON 是**非法**的 —— `\U` 不是合法转义序列，`JSON.parse` 直接抛异常。
 * 上层拿到解析失败后只能把参数当成空对象，用户在界面上看到的现象是
 * 「命令是空的」或者「工作流跑了个寂寞」，完全联想不到是自己写了个反斜杠。
 *
 * macOS 上不会遇到这个：路径用 `/`，压根不需要转义。
 *
 * ------------------------------------------------------------------ 两种坏法
 *
 * 1. **解析直接失败** —— `C:\Users`、`D:\work\app` 这类（`\U`、`\w` 不是合法转义）。
 *
 * 2. **解析"成功"但结果被篡改** —— 更隐蔽：
 *
 *        { "command": "cd C:\temp" }        → 命令变成 cd C:<TAB>emp
 *        { "command": "dir D:\build" }      → 命令变成 dir D:<BACKSPACE>uild
 *
 *    `\t` / `\b` 恰好是合法转义，`JSON.parse` 一声不响地过了，命令却在一个看不见的
 *    字符处断掉。这种比第一种更难排查。
 *
 * ------------------------------------------------------------------ 修法：按字段名区别对待
 *
 * 判断一个反斜杠是「路径分隔符」还是「真转义」，唯一可靠的依据是**字段名**：
 *
 *  - 路径类字段（`command` / `cwd` / `path` …）：值不可能是带换行的文本，
 *    因此其中**所有**单个反斜杠都当分隔符；
 *  - 其它字段（`content` / `new_string` / `prompt` …）：`\n` `\t` 是真换行缩进，
 *    只修**非法**转义，合法的一律原样保留。
 *
 * 按这个规则重排一遍反斜杠，再要求 `JSON.parse` 能成功 —— 两条都满足才返回修复结果，
 * 否则返回 `null`，让调用方保持原有的「解析失败」行为（缺逗号、键名没引号这类
 * 真语法错误不会被"修"成一段看似正常的内容）。
 *
 * 本文件不判断平台：是否启用由调用方决定（主进程看 `IS_WINDOWS`，渲染层看
 * `usePlatformCapabilities().isWindows`）。非 Windows 上不调用它，行为一字不变。
 */

/** 值一定是路径 / 命令的字段名：其中的控制字符不可能是本意。 */
const PATH_LIKE_KEYS = [
  'command',
  'cmd',
  'cwd',
  'workingDirectory',
  'working_directory',
  'path',
  'file_path',
  'filePath',
  'dir',
  'target',
]

/** `\t` `\n` `\r` `\b` `\f` 解析后得到的控制字符。 */
const CONTROL_CHARS = /[\t\n\r\b\f]/

/** JSON 标准允许的转义字符（`\u` 另需 4 位十六进制，单独判断）。 */
const STANDARD_ESCAPES = new Set(['"', '\\', '/', 'b', 'f', 'n', 'r', 't'])

/**
 * 重排一段字符串字面量（含两侧引号）里的反斜杠。
 *
 * @param treatAllAsPath true = 所有单个反斜杠都当分隔符（路径类字段）；
 *                       false = 只修非法转义，`\n` `\t` 这些保留（文本字段）。
 *
 * 两种模式下 `\\` 与 `\"` 都原样保留：前者已经是字面反斜杠，后者是字符串边界。
 */
function rewriteLiteralBackslashes(literal: string, treatAllAsPath: boolean): string {
  let output = ''
  for (let index = 0; index < literal.length; index += 1) {
    const char = literal[index]
    if (char !== '\\') {
      output += char
      continue
    }

    const next = literal[index + 1]

    // 已经写对的两种：整体保留。
    if (next === '\\' || next === '"') {
      output += char + next
      index += 1
      continue
    }

    if (!treatAllAsPath) {
      // 文本字段：合法转义原样保留。
      if (next !== undefined && STANDARD_ESCAPES.has(next)) {
        output += char + next
        index += 1
        continue
      }
      if (next === 'u' && /^[0-9a-fA-F]{4}$/.test(literal.slice(index + 2, index + 6))) {
        output += literal.slice(index, index + 6)
        index += 5
        continue
      }
    }

    // 补成 `\\`（即一个字面反斜杠）。
    output += '\\\\'
  }
  return output
}

/**
 * 按「字段名是否路径类」重写所有 `"key": "literal"` 片段。
 *
 * 只处理 key 直接跟字符串字面量的形式 —— 这正是工具参数的全部形状
 * （`{"command": "..."}`、`{"path": "...", "content": "..."}`）。
 * 数组元素等其它位置不碰，交给 `JSON.parse` 判定。
 *
 * @param options.onlyPathKeys true = 只重写路径类字段（用于严格解析已成功、
 *                             只是路径里混进控制字符的情形）。
 */
function rewriteLiterals(
  text: string,
  options: { onlyPathKeys?: boolean } = {},
): { text: string; changed: boolean } {
  const pattern = /"([^"\\]*(?:\\.[^"\\]*)*)"\s*:\s*("(?:[^"\\]|\\.)*")/g

  let changed = false
  const output = text.replace(
    pattern,
    (_match, key: string, literal: string) => {
      const isPathLike = PATH_LIKE_KEYS.includes(key)
      if (options.onlyPathKeys && !isPathLike) return `"${key}": ${literal}`
      const next = rewriteLiteralBackslashes(literal, isPathLike)
      if (next !== literal) changed = true
      return `"${key}": ${next}`
    },
  )

  return { text: output, changed }
}

/** 解析后，路径类字段里是否混进了控制字符。 */
function hasControlCharInPathFields(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  for (const [key, field] of Object.entries(value as Record<string, unknown>)) {
    if (!PATH_LIKE_KEYS.includes(key)) continue
    if (typeof field === 'string' && CONTROL_CHARS.test(field)) return true
  }
  return false
}

/** 试解析：成功返回 `{ ok: true, value }`，失败返回 `{ ok: false }`。 */
function tryParse(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) }
  } catch {
    return { ok: false }
  }
}

/**
 * 尝试把一段「反斜杠没转义」的 JSON 修好。
 *
 * @returns 修好且能 `JSON.parse` 的文本；无需修复、或修不好时返回 `null`
 *          —— 调用方据此保持原有（解析失败）的行为。
 */
export function repairBackslashJson(text: string): string | null {
  const source = text.trim()
  if (!source) return null
  if (!source.includes('\\')) return null

  const strict = tryParse(source)

  /**
   * 严格解析通过：只有「路径字段里混进控制字符」才需要动
   * （`cd C:\temp` 被读成 `cd C:<TAB>emp`）。此时只重写路径类字段，
   * 文本字段里的真换行原样保留。
   */
  if (strict.ok) {
    if (!hasControlCharInPathFields(strict.value)) return null
    const rewritten = rewriteLiterals(text, { onlyPathKeys: true })
    if (!rewritten.changed) return null
    const reparsed = tryParse(rewritten.text)
    if (!reparsed.ok) return null
    if (hasControlCharInPathFields(reparsed.value)) return null
    return rewritten.text
  }

  /**
   * 严格解析失败：整段文本本来就用不了，按字段名重排反斜杠。
   * 路径类字段全部当分隔符，其它字段只修非法转义（保住 `\n` 这类真换行）。
   */
  const rewritten = rewriteLiterals(text)
  if (!rewritten.changed) return null
  const reparsed = tryParse(rewritten.text)
  if (!reparsed.ok) return null
  return rewritten.text
}
