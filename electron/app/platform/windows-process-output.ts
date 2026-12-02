import { IS_WINDOWS } from './index'

/**
 * Windows 子进程的输出解码。
 *
 * ------------------------------------------------------------------ 为什么必须单独解
 *
 * 这是「Windows 上工作流工具节点跑 `pwd`，输出整屏菱形问号」的直接原因。
 *
 * `run_command` 在 Windows 上走 `cmd.exe`，而 cmd 自己的报错（`'pwd' 不是内部或外部
 * 命令…`）、`dir` / `ipconfig` / `where` 这类内建命令的输出，都按**控制台代码页**
 * 编码 —— 中文 Windows 的默认代码页是 936（GBK）。Node 侧 `chunk.toString()` 一律
 * 按 UTF-8 解码，GBK 中文就被解成一屏替换字符（`���`）。
 *
 * ------------------------------------------------------------------ 处理策略
 *
 * **按行分别判断编码**，先严格 UTF-8，失败再按 GB18030：
 *  - 现代开发工具（git / node / npm / python）输出都是 UTF-8，走第一步；
 *  - cmd 内建命令与系统工具的本地化报错走第二步；
 *  - 两者都失败时退回宽松 UTF-8（带替换字符，但不会抛异常）。
 *
 * 为什么是「按行」而不是「整段」：一条命令里完全可能既有 UTF-8 输出（`npm -v`）又有
 * GBK 报错（cmd 的 “不是内部或外部命令”）。整段判断会用一个编码覆盖另一种，把本来
 * 正常的那半段也弄成乱码；而控制台输出恰好是按行独立的，逐行判断即可各归各位。
 *
 * 用 GB18030 而不是 GBK：它是 GBK 的超集，且 Node / Electron 内置的 ICU 自带该编码，
 * 不需要引入 iconv 之类的原生依赖（那会又多一个 Windows 编译负担）。
 *
 * 另外，**必须先合并 Buffer 再解码，不能逐 chunk 解**：一个中文字符的 3 个字节完全
 * 可能被切在两个 chunk 里，逐段解同样会出 `�`。调用方因此先收集 Buffer、最后统一解
 * （见 `decodeProcessOutputChunks`）。
 *
 * macOS / Linux 上不改变任何行为：直接按 UTF-8 解，等价于原来的 `chunk.toString()`。
 */

const NEWLINE = 0x0a

/** 严格 UTF-8 解码（失败返回 null，而不是抛异常）。 */
function tryDecodeUtf8(buffer: Buffer): string | null {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer)
  } catch {
    return null
  }
}

/** GB18030 解码；运行环境不认这个编码时返回 null。 */
function tryDecodeGb18030(buffer: Buffer): string | null {
  try {
    return new TextDecoder('gb18030').decode(buffer)
  } catch {
    return null
  }
}

/** 单行（不含换行符）的解码：UTF-8 → GB18030 → 宽松 UTF-8。 */
function decodeLine(line: Buffer): string {
  if (!line.length) return ''

  const utf8 = tryDecodeUtf8(line)
  if (utf8 !== null) return utf8

  const gb = tryDecodeGb18030(line)
  if (gb !== null) return gb

  return line.toString()
}

/**
 * 「Windows 控制台输出」的解码规则本体（不判断平台，便于单测）。
 */
export function decodeWindowsConsoleOutput(buffer: Buffer): string {
  if (!buffer.length) return ''

  // 快速路径：整段都是合法 UTF-8（绝大多数现代工具）时不必按行拆。
  const whole = tryDecodeUtf8(buffer)
  if (whole !== null) return whole

  let output = ''
  let start = 0
  for (let index = 0; index < buffer.length; index += 1) {
    if (buffer[index] !== NEWLINE) continue
    // 连同换行符一起切出来，保持原始行数与结尾换行不变。
    output += decodeLine(buffer.subarray(start, index)) + '\n'
    start = index + 1
  }
  if (start < buffer.length) output += decodeLine(buffer.subarray(start))
  return output
}

/**
 * 把一个子进程输出缓冲区解码成字符串。
 *
 * 非 Windows 平台：等价于 `buffer.toString()`（行为与改动前完全一致）。
 */
export function decodeProcessOutput(buffer: Buffer): string {
  if (!buffer.length) return ''
  if (!IS_WINDOWS) return buffer.toString()
  return decodeWindowsConsoleOutput(buffer)
}

/** 合并多个 chunk 后统一解码（避免多字节字符被 chunk 边界切断）。 */
export function decodeProcessOutputChunks(chunks: Buffer[]): string {
  if (!chunks.length) return ''
  if (chunks.length === 1) return decodeProcessOutput(chunks[0])
  return decodeProcessOutput(Buffer.concat(chunks))
}

/**
 * 把 CRLF 规整成 LF。
 *
 * cmd.exe / 绝大多数 Windows 命令行工具都用 `\r\n` 换行，而本项目里凡是**解析**
 * 命令输出的地方（最典型的是 `workflow/executor.ts` 的
 * `extractCommandResultValue`：`/stdout:\n([\s\S]*?)\n\nstderr:/`）都假定是 LF。
 * 带着 `\r` 时那条正则匹配不到分隔符，会一路吃到结尾，把 stderr 也算进 stdout ——
 * 界面上的「输出原始数据 / resultValue」就会变成一整段混着报错的文本。
 *
 * 因此 Windows 上在把结果交出去之前统一折成 LF；macOS / Linux 不调用本函数，
 * 输出保持原样。
 */
export function normalizeWindowsLineEndings(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
}
