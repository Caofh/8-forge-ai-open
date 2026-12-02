/**
 * 「选中文字 → 添加到右侧 AI 会话」的载荷与格式化。
 *
 * 与预制写作提示词（`document-writing-presets.ts`）的区别，也是这份文件存在的理由：
 *
 *  - 预制提示词是**直接下发一轮**（`writing-preset`）：点一下就开始执行任务；
 *  - 这里是**只把选段放进输入框**：引用块 + 选段所在的位置，由用户接着写问题、
 *    自己按发送。所以这里没有 prompt，只有「喂给输入框的那段内容」。
 *
 * 两者共用同一份「选段原文」的来源（富文本当前选区），但落地方式不同，
 * 因此各自一个事件、各自一份载荷，互不牵连。
 */

export interface DocumentSelectionQuoteRequest {
  /** 选中的原文（保留缩进，只裁掉首尾换行） */
  selection: string
  /**
   * 选段所在的位置：一~三级标题组成的路径，如「概述 › 交互流程」。
   * 文档在选段之前没有任何一~三级标题时是空串（此时不显示位置那一行）。
   */
  location: string
}

/**
 * 引用块：逐行加 `>`。
 *
 * 空行也要带上 `>` 而不是留空 —— 留空会把引用块从中间截断成两段，
 * 选区里本来就有空行的情况（多段一起选中）会渲染成两个互不相干的引用。
 */
export function quoteSelectionLines(selection: string): string {
  return selection
    .replace(/^\n+|\n+$/g, '')
    .split('\n')
    .map((line) => (line.length ? `> ${line}` : '>'))
    .join('\n')
}

/**
 * 塞进输入框的内容 = （可选）位置行 + 引用块 + 末尾空行。
 *
 * 末尾特意留一个空行、光标落在最后：用户接着打字就是「引用 + 提问」的常见形态，
 * 不用先敲两个回车；模型侧也因此把引用块与问题分得清。
 */
export function buildSelectionQuoteDraft(request: DocumentSelectionQuoteRequest): string {
  const quote = quoteSelectionLines(request.selection)
  if (!quote) return ''
  const location = request.location.trim()
  const head = location ? `（位置：${location}）\n\n` : ''
  return `${head}${quote}\n\n`
}
