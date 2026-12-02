/**
 * 文档大纲解析：从 Markdown 真源里提取一~三级标题，供左侧标题锚点与底部摘要共用。
 *
 * 为什么不直接用 `/^(#{1,3})\s+/` 逐行扫：
 *
 *   ```js
 *   # 这不是标题，是注释
 *   ```
 *
 * 围栏代码块里的 `#` 行会被误判成标题。后果不只是摘要里多一条 ——
 * 左侧锚点要按**顺序**把大纲条目映射到正文里的标题元素上，多一条就会整体错位：
 * 点第 N 个锚点跳到第 N+1 个标题，越往后偏得越多。
 *
 * 因此这里成对扫描围栏（同种符号且不短于开启围栏才算闭合，``` 与 ~~~ 不能互相闭合），
 * 与 `document-rich-extensions.ts` 里的 `stripLiteralCode` 保持同一套判定。
 */

import { stripDocumentTextColorSyntax } from './document-text-color'

export interface DocumentOutlineItem {
  /** 标题层级（1~3） */
  level: 1 | 2 | 3
  /** 标题文本（已去掉结尾的可选 `#` 闭合串） */
  text: string
  /** 在 Markdown 里的行号，1 起。源码模式据此定位光标。 */
  line: number
}

/** 一行的围栏开启 / 闭合标记。 */
const FENCE_RE = /^\s*(`{3,}|~{3,})/

/**
 * ATX 标题。结尾的 `#` 闭合串按 GFM 规则要求**前面有空白**，
 * 所以 `## C#` 的标题文本是 `C#` 而不是 `C`。
 */
const HEADING_RE = /^(#{1,3})[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/

export function parseDocumentOutline(markdown: string): DocumentOutlineItem[] {
  const items: DocumentOutlineItem[] = []
  /** 当前所处的围栏：记录符号与长度，用于判断闭合。 */
  let fence: { char: string; length: number } | null = null

  const lines = markdown.split('\n')
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    const fenceMatch = FENCE_RE.exec(line)

    if (fence) {
      if (fenceMatch && fenceMatch[1][0] === fence.char && fenceMatch[1].length >= fence.length) {
        fence = null
      }
      continue
    }
    if (fenceMatch) {
      fence = { char: fenceMatch[1][0], length: fenceMatch[1].length }
      continue
    }

    const heading = HEADING_RE.exec(line)
    if (!heading) continue
    // 字色标记（`{color=#xxx}…{/color}`）是行内语法，不是标题文本的一部分：
    // 底栏摘要要给人看，锚点匹配又要和正文标题的 `textContent` 对齐，都得先剥掉。
    const text = stripDocumentTextColorSyntax(heading[2]).trim()
    if (!text) continue
    items.push({
      level: heading[1].length as 1 | 2 | 3,
      text,
      line: index + 1,
    })
  }

  return items
}
