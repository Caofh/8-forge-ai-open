import { diffLines } from 'diff'
import type { DocumentChangeHunk, DocumentChangeSummary } from '@shared/documents/types'

/**
 * 「AI 改动了正文」的改动明细：把「改写前 → 改写后」算成若干处改动。
 *
 * 为什么要在客户端算 diff，而不是让模型顺手列一遍：
 * 模型自述的「改了什么」只是一句自然语言（主进程提示词里就是这么要求的），
 * 它可能漏报、概括，甚至与真正写回正文的内容对不上 —— 那句说明还得进对话记录，
 * 句句都拉一轮结构化输出既贵又慢。正文改动是**本进程亲眼所见的事实**
 * （before / after 两份字符串都在手上），直接算 diff 才是可靠来源。
 *
 * 行号按**修改后**的正文计：用户看到的是「这一处现在在第几行」。
 * 用统一 diff 的行号，用户还得自己换算旧文档的行号 —— 而旧文档他手上并没有了。
 */

/**
 * 最多记录多少处改动。
 *
 * 超出的只计数不落库：模型整篇重写时，diff 会退化成「删掉全文 + 新增全文」
 * 一两处巨块（而不是几百处小改），因此这个上限实际很少触及；
 * 它的作用是兜住「模型输出了大段互不相关的碎片改动」这种极端形态，
 * 避免一条会话消息里塞进几百条记录。
 */
const MAX_HUNKS = 30

/**
 * 按行拆分一段 diff 片段，并丢掉尾部换行带来的空串。
 *
 * diff 的 `value` 保留行尾 `\n`（`newlineIsToken` 默认关闭），
 * 直接 `split('\n')` 会多出一个空串，把「3 行改动」数成 4 行。
 */
function splitChangeLines(value: string): string[] {
  const lines = value.split('\n')
  if (lines.length && lines[lines.length - 1] === '') lines.pop()
  return lines
}

/**
 * 计算改动明细；无差异时返回空明细（hunks 为空、增删为 0）。
 *
 * `ignoreNewlineAtEof`：避免「文件末尾有没有换行」被算成一行改动 ——
 * 模型给出的完整文档常常末尾无换行，正文里却有，这不是用户关心的改动。
 */
export function buildDocumentChangeSummary(before: string, after: string): DocumentChangeSummary {
  const summary: DocumentChangeSummary = { added: 0, removed: 0, hunks: [], omitted: 0 }
  if (before === after) return summary

  let newLineNo = 1
  /** 累积中的一处改动：紧邻的删除组 + 新增组合成一处（替换）。 */
  let pending: DocumentChangeHunk | null = null

  const flush = () => {
    if (!pending) return
    const hunk = pending
    pending = null
    if (summary.hunks.length >= MAX_HUNKS) {
      summary.omitted += 1
      return
    }
    summary.hunks.push(hunk)
  }

  for (const part of diffLines(before, after, { ignoreNewlineAtEof: true })) {
    const lines = splitChangeLines(part.value)

    if (part.removed) {
      summary.removed += lines.length
      // 已有删除组：与当前这处无关，先结算（diffLines 不会把两组删除连在一起，
      // 这里是防御性处理）。
      if (pending && pending.removed.length) flush()
      if (!pending) pending = { line: newLineNo, removed: [], added: [] }
      pending.removed.push(...lines)
      continue
    }

    if (part.added) {
      // 紧跟在删除组之后的新增 = 同一处的替换，合并；否则是纯插入，另起一处。
      if (pending && pending.added.length === 0 && pending.removed.length) {
        pending.added.push(...lines)
      } else {
        flush()
        pending = { line: newLineNo, removed: [], added: [...lines] }
      }
      summary.added += lines.length
      newLineNo += lines.length
      continue
    }

    // 未改动的上下文：结算当前这处，并把新正文行号推进。
    flush()
    newLineNo += lines.length
  }
  flush()

  return summary
}
