/**
 * 格式化按钮条的「当前格式」状态。
 *
 * 抽成独立模块而不是就地写在 `DocumentRichEditor` 里，是因为它有两个使用者：
 * 选中文本时浮出的浮层、以及空文档里的命令条。两处必须用同一套取值口径 ——
 * 否则会出现「同一个按钮在两个地方高亮不一致」这种极难排查的问题
 * （本仓库此前就发生过同款：行内代码样式在富文本与预览各写一份后漂移，见
 * `DocumentEditorPane` 里「行内代码（三种模式共用）」一节）。
 *
 * 取值只依赖一个 `isActive` 回调（签名与 TipTap 的 `editor.isActive` 一致），
 * 因此本模块不引入 TipTap，也便于单独验证。
 */

export interface DocumentFormatState {
  bold: boolean
  italic: boolean
  strike: boolean
  code: boolean
  /** 0 = 当前不在标题上；1 / 2 / 3 = 对应级标题（与按钮一一对应） */
  heading: 0 | 1 | 2 | 3
  bullet: boolean
  ordered: boolean
  quote: boolean
  codeBlock: boolean
}

/** 与 TipTap `editor.isActive(name, attrs?)` 同签名的查询函数。 */
export type IsActiveCheck = (name: string, attrs?: Record<string, unknown>) => boolean

/** 全 false 的初始态：命令条在编辑器就绪前用它渲染，避免读到上一份残留。 */
export function createEmptyDocumentFormatState(): DocumentFormatState {
  return {
    bold: false,
    italic: false,
    strike: false,
    code: false,
    heading: 0,
    bullet: false,
    ordered: false,
    quote: false,
    codeBlock: false,
  }
}

/** 按当前编辑器状态读出全部按钮的高亮态。 */
export function readDocumentFormatState(isActive: IsActiveCheck): DocumentFormatState {
  return {
    bold: isActive('bold'),
    italic: isActive('italic'),
    strike: isActive('strike'),
    code: isActive('code'),
    heading: isActive('heading', { level: 1 })
      ? 1
      : isActive('heading', { level: 2 })
        ? 2
        : isActive('heading', { level: 3 })
          ? 3
          : 0,
    bullet: isActive('bulletList'),
    ordered: isActive('orderedList'),
    quote: isActive('blockquote'),
    codeBlock: isActive('codeBlock'),
  }
}
