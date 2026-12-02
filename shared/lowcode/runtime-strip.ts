/**
 * 从预览 HTML 里剥掉低代码运行时引擎。
 *
 * 预览产物为了能双击就打开，把整段运行时（`RUNTIME_SCRIPT`，几十 KB）和页面载荷
 * 内联进了 HTML。对「人看」这是优点，对「模型读」是灾难：真正属于用户的 script
 * 只有几十行，却和上千行引擎代码挤在同一个文件里，模型很容易只照着 DOM 抄结构、
 * 把逻辑当成引擎的一部分忽略掉（这正是组件导出「只剩静态结构」的直接原因）。
 *
 * 所以给模型的参考快照先剥掉这些内联脚本：结构与样式（DOM、CSS）留在原位，
 * 逻辑改由清单文件逐条给出（见 `./logic-inventory`）。
 *
 * 判定用引擎自己的特征串，而不是「删掉所有 script」：用户配的外链脚本、
 * 以及模板里自带的内联脚本都要留着，它们本身也是需要被转换的逻辑。
 *
 * 放在 shared 而不是 electron 里，是为了能被单独验证（不牵出 electron 依赖）。
 */

const RUNTIME_MARKERS = ['window.__LC_PAGE__', '__LC_MODULES__', 'lc-toast']

export interface StrippedSnapshot {
  html: string
  /** 被剥掉的字节数（提示词 / 日志里用来确认真的剥掉了东西） */
  strippedBytes: number
  /** 被剥掉的脚本段数 */
  strippedScripts: number
}

export function stripInlineRuntime(html: string): StrippedSnapshot {
  if (!html) return { html: '', strippedBytes: 0, strippedScripts: 0 }
  let strippedBytes = 0
  let strippedScripts = 0
  const output = html.replace(/<script\b[^>]*>([\s\S]*?)<\/script>/gi, (match: string, body: string) => {
    // 带 src 的外链脚本没有 body，不会被命中；内联脚本里出现引擎特征串才算引擎。
    const looksLikeRuntime = RUNTIME_MARKERS.some((marker) => body.includes(marker))
    if (!looksLikeRuntime) return match
    strippedBytes += match.length
    strippedScripts += 1
    return ''
  })
  return { html: output, strippedBytes, strippedScripts }
}
