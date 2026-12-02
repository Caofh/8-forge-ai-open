/**
 * textarea 里「光标是否停在最后一个视觉行」。
 *
 * 用途：标题框是 textarea（长标题按栏宽自动折行，最多三行），`↓` 只有在
 * **最后一个视觉行**上才该跳到正文；若停在第一行就跳，多行标题里「往下走一行」
 * 这个最基本的动作就没了。
 *
 * ## 为什么必须照一份镜像来量
 *
 * 标题是可折行的文本，而「第几行」是**排版结果**，不是数据：
 * `selectionEnd` 只告诉你光标在字符串里的偏移，同一偏移在窄栏宽下可能落在第二行。
 * textarea 内部没有可查询的 caret 矩形（Chromium 不支持 textarea 里的 Range /
 * getClientRects），所以只能把同样的文字、同样的样式排到屏幕外的一只 div 里量——
 * 这正是所有「textarea 跟随光标」实现的通用做法。
 *
 * ## 为什么用「末尾标记」而不是「行高 × 行数」
 *
 * 折行后的真实行数拿不到（行高可能不是整数、`white-space: pre-wrap` 下还受
 * 尾随空格影响）。这里改成比较两个标记的 `offsetTop`：一个放在光标处，一个放在
 * **整段文本末尾**。末尾标记所在的那一行就是最后一个视觉行 —— 不依赖任何行高换算。
 */

/** 需要从 textarea 抄到镜像上的样式：凡是会影响**换行位置**或**行盒高度**的都要抄。 */
const MIRRORED_STYLE_KEYS = [
  'fontFamily',
  'fontSize',
  'fontStyle',
  'fontWeight',
  'fontVariant',
  'fontStretch',
  'lineHeight',
  'letterSpacing',
  'wordSpacing',
  'textTransform',
  'textIndent',
  'wordBreak',
  'tabSize',
  'textRendering',
] as const

/**
 * 光标是否停在最后一个视觉行。
 *
 * 量不到（元素不可见 / 宽度为 0）时返回 `true`：调用方只在「按 ↓ 想进入正文」时问，
 * 拿不准就按单行处理，跳进正文仍符合直觉；反之返回 false 会让 ↓ 彻底失灵。
 */
export function isCaretOnLastVisualLine(el: HTMLTextAreaElement): boolean {
  const caret = el.selectionEnd
  const value = el.value
  const styles = window.getComputedStyle(el)

  // 镜像的排版宽度必须等于 textarea 的**内容宽度**：clientWidth 含左右内边距，
  // 镜像这边不设内边距，所以要把它们减掉，否则镜像比真实排版宽出一截、少折一行。
  const padLeft = Number.parseFloat(styles.paddingLeft) || 0
  const padRight = Number.parseFloat(styles.paddingRight) || 0
  const contentWidth = el.clientWidth - padLeft - padRight
  if (!(contentWidth > 0)) return true

  const mirror = document.createElement('div')
  const marker = document.createElement('span')

  mirror.style.position = 'absolute'
  mirror.style.top = '-9999px'
  mirror.style.left = '-9999px'
  mirror.style.visibility = 'hidden'
  mirror.style.boxSizing = 'content-box'
  mirror.style.width = `${contentWidth}px`
  mirror.style.padding = '0'
  mirror.style.border = '0'
  mirror.style.margin = '0'
  // 与 `.doc-title-input` 同一条折行规则（见 DocumentEditorPane 的样式）。
  mirror.style.whiteSpace = 'pre-wrap'
  mirror.style.overflowWrap = 'anywhere'

  for (const key of MIRRORED_STYLE_KEYS) {
    mirror.style[key] = styles[key]
  }

  /* 零宽空格：让标记自身占住一个字形位，否则行末的标记可能被当成折叠空白、量不到行盒。 */
  marker.textContent = '\u200b'

  /** 在「前 `text` 个字符之后」放一个标记，返回该标记所在视觉行的顶边。 */
  const markerTopAt = (text: string): number => {
    mirror.textContent = text
    mirror.appendChild(marker)
    return marker.offsetTop
  }

  document.body.appendChild(mirror)
  try {
    // 0.5px 容差：offsetTop 是取整后的值，同一行的两个标记理论上完全相等。
    return markerTopAt(value.slice(0, caret)) >= markerTopAt(value) - 0.5
  } finally {
    mirror.remove()
  }
}
