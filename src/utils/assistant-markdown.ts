/**
 * 助手消息分块：把模型回答里的 ```markdown 代码块切出来，
 * 交给渲染层换成「应用到文档 / 追加到文档」卡片。
 *
 * 为什么不能用 `/```(?:markdown|md)\s*\n([\s\S]*?)```/` 这类非贪婪正则：
 *
 * 模型返回的文档正文里**经常自带围栏代码块**（用户要求「加代码栗子」时必然如此）：
 *
 *   ```markdown
 *   # 标题
 *   ```js
 *   console.log(1)
 *   ```
 *   ```
 *
 * 非贪婪正则会在正文里第一个 ``` 就收尾，于是：
 *  - 文档块被从中间截断（用户点「应用到文档」只会得到半篇）；
 *  - 剩下的部分（以 `js` 开头、夹着裸围栏）落进「普通文本」分支，再被 marked
 *    重新按 Markdown 解析 —— 表现为语言标记 `js` 变成正文段落、代码行变成等宽段落、
 *    末尾多出一个空代码块，整条消息样式错乱。
 *
 * 因此改为按行扫描围栏状态：
 *  1. 外层 ` ```markdown ` / ` ```md ` 开启文档块；
 *  2. 块内出现**带语言标记**的围栏（如 ```js）视为内层代码块开启，直到同种、
 *     不短于它的裸围栏收尾 —— 这符合模型成对书写的本意；
 *  3. 只有「同种符号、不短于开启围栏、且没有语言标记」的围栏才能闭合**外层**文档块
 *     （即 CommonMark 的收尾条件）；
 *  4. 未闭合的围栏按 CommonMark 处理：延伸到文末。模型偶尔漏写收尾围栏，
 *     这时整段都该作为文档块给出，而不是退化成一大坨代码。
 *
 * 围栏符号支持 ``` 与 ~~~，两者不能互相闭合 —— 与 `document-outline.ts`、
 * `document-rich-extensions.ts` 里的围栏判定保持同一套规则。
 */

export interface AssistantSegment {
  /** text：按 Markdown 渲染的普通回答；doc：可一键应用的文档块 */
  kind: 'text' | 'doc'
  content: string
}

/** 一个围栏行：符号串 + 后续的 info string（语言标记）。 */
const FENCE_LINE_RE = /^\s{0,3}(`{3,}|~{3,})(.*)$/

/** 文档块开启行：info string 恰好是 markdown / md。 */
const DOC_FENCE_OPEN_RE = /^\s{0,3}(`{3,}|~{3,})[ \t]*(?:markdown|md)[ \t]*$/i

export function splitAssistantMessage(content: string): AssistantSegment[] {
  const lines = content.split('\n')
  const segments: AssistantSegment[] = []
  let textLines: string[] = []

  const flushText = () => {
    if (!textLines.length) return
    segments.push({ kind: 'text', content: textLines.join('\n') })
    textLines = []
  }

  let index = 0
  while (index < lines.length) {
    const opener = DOC_FENCE_OPEN_RE.exec(lines[index])
    if (!opener) {
      textLines.push(lines[index])
      index += 1
      continue
    }

    const marker = opener[1]
    const body: string[] = []
    /** 块内正在书写的内层代码块（记录其符号串），null 表示不在内层。 */
    let inner: string | null = null
    let cursor = index + 1
    let closed = false

    for (; cursor < lines.length; cursor += 1) {
      const fence = FENCE_LINE_RE.exec(lines[cursor])
      if (fence) {
        const symbol = fence[1]
        const info = fence[2].trim()
        if (inner) {
          // 内层：同种、不短于开启围栏、无语言标记才算收尾。
          if (symbol[0] === inner[0] && symbol.length >= inner.length && !info) inner = null
        } else if (symbol[0] === marker[0] && symbol.length >= marker.length && !info) {
          closed = true
          break
        } else if (info) {
          // 带语言标记 → 内层代码块开启（裸围栏不能开内层，避免把收尾围栏误吞）。
          inner = symbol
        }
      }
      body.push(lines[cursor])
    }

    flushText()
    segments.push({ kind: 'doc', content: body.join('\n').trim() })
    index = closed ? cursor + 1 : cursor
  }

  flushText()
  return segments.filter((segment) => segment.content.trim())
}
