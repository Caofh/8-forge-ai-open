/**
 * 「模块内可交互元素」目录。
 *
 * 事件面板要让用户点选「模块里的哪一块」来挂点击 / hover，但内置模块是写死的
 * Vue 模板，DOM 结构不在协议里。这里按内置模板名声明每个模板暴露了哪些元素，
 * 渲染层则在这些元素上打 `data-lc-el="<key>"` —— 两边共用同一份 key，
 * 选中预览 / 产物里的元素就能被精确命中的。
 *
 * 设计约束：
 *  - key 用「模板名.元素」的形式（`list.row`），全局唯一，事件里也不必再拼 ID；
 *  - `perRow` 标记的是一行一个的元素（列表行 / 表格行 / 时间轴节点），
 *    事件回调里能拿到那一行的数据（`ctx.row`），否则只能拿到整块模块；
 *  - 只列「有内容」的元素，纯装饰（分割线、进度轨道）不列 —— 挂上去也没有点击的意义。
 *
 * HTML 模板（AI 生成）模块不在目录里：它的结构由模板自己决定，
 * 事件目标直接写 CSS 选择器，见 `eventTargetHint()`。
 */

import type { LowCodeElementSpec, LowCodeProtocol } from './types'
import { RESERVED_VARS } from './vars'

/** 内置模板 → 可交互元素 */
const BUILTIN_ELEMENTS: Record<string, LowCodeElementSpec[]> = {
  heading: [
    { key: 'heading.main', title: '主标题' },
    { key: 'heading.sub', title: '副标题' },
  ],
  text: [{ key: 'text.body', title: '正文' }],
  metric: [
    { key: 'metric.label', title: '指标名称' },
    { key: 'metric.value', title: '指标数值' },
    { key: 'metric.trend', title: '趋势说明' },
  ],
  list: [
    { key: 'list.title', title: '列表标题' },
    { key: 'list.row', title: '每一行', perRow: true },
    { key: 'list.row.title', title: '每行的标题', perRow: true },
    { key: 'list.row.tag', title: '每行的徽标', perRow: true },
  ],
  table: [
    { key: 'table.caption', title: '表格标题' },
    { key: 'table.head', title: '表头' },
    { key: 'table.row', title: '每一行', perRow: true },
    { key: 'table.cell', title: '每个单元格', perRow: true },
  ],
  image: [
    { key: 'image.media', title: '图片' },
    { key: 'image.caption', title: '图注' },
  ],
  button: [{ key: 'button.body', title: '按钮' }],
  card: [
    { key: 'card.body', title: '整张卡片' },
    { key: 'card.title', title: '卡片标题' },
    { key: 'card.desc', title: '卡片描述' },
    { key: 'card.footer', title: '卡片页脚' },
  ],
  tag: [{ key: 'tag.item', title: '每个标签', perRow: true }],
  divider: [{ key: 'divider.label', title: '分割线文字' }],
  'bar-chart': [
    { key: 'bars.title', title: '图表标题' },
    { key: 'bars.row', title: '每一根柱子', perRow: true },
  ],
  progress: [
    { key: 'progress.label', title: '进度名称' },
    { key: 'progress.value', title: '进度数值' },
  ],
  timeline: [
    { key: 'timeline.title', title: '时间轴标题' },
    { key: 'timeline.row', title: '每个节点', perRow: true },
  ],
  html: [],
}

/**
 * 一个协议可绑定的元素清单。
 *
 * 优先用协议自己声明的 `elements`（AI 生成模块可以自带），
 * 其次按内置模板查目录；HTML 模板模块的 template 就是整段 HTML，查不到目录，
 * 返回空数组让面板切换到「手写选择器」模式。
 */
export function elementsOf(protocol: LowCodeProtocol | null | undefined): LowCodeElementSpec[] {
  if (!protocol) return []
  if (protocol.elements?.length) return protocol.elements
  if (protocol.render.engine !== 'builtin') return []
  return BUILTIN_ELEMENTS[protocol.render.template] ?? []
}

/** HTML 模板模块的事件目标提示：直接写选择器 */
export function eventTargetHint(protocol: LowCodeProtocol | null | undefined): string {
  if (!protocol) return ''
  if (protocol.render.engine === 'html') return '.card h3 / #submit / [data-action="ok"]'
  return 'list.row / metric.value'
}

/**
 * 新建一条事件时的默认代码：给出可以直接改的骨架，比空白容易上手。
 *
 * `varNames` 只用来在注释里列出「这个模块现在能用哪些全局变量」——
 * 不列出来的话，用户配完变量名仍然会继续写 `ctx.data` 猜路径。
 */
export function defaultEventCode(
  trigger: 'click' | 'hover',
  varNames: string[] = [],
): string {
  const builtins = [...RESERVED_VARS]
  const userVars = varNames.filter(
    (name) => Boolean(name) && !builtins.includes(name as 'data' | 'page'),
  )
  const varLines = userVars.length
    ? [
        '// 本模块可用的全局变量（挂在 window.__LC_MODULES__，模块间互不干扰）：',
        `//   ${builtins.join(' / ')}   内置（本模块数据 / 页面基座）`,
        ...userVars.map((name) => `//   ${name}   你在「数据」区配置的变量`),
        `// 例：${userVars[0]}[0] 即可取到第一条`,
      ]
    : [
        '// 提示：在「数据」区给某个属性绑定数据源后，可以填一个「全局变量」名，',
        '//       之后在这个模块的事件里就能直接写那个名字（如 articles[0].title）。',
        '//       现在只有内置的 data（本模块数据）与 page（页面基座）。',
      ]

  if (trigger === 'hover') {
    return [
      '// hover 进入时执行；ctx.el 是命中的 DOM 元素',
      '// ctx.block 是当前模块 { id / title / protocolId }，写日志时用它区分模块',
      ...varLines,
      '',
      'ctx.el.style.transition = "transform .15s ease"',
      'ctx.el.style.transform = "translateY(-2px)"',
      '',
      '// 想还原样式，用 onLeave（同一条事件里可以挂）',
      'ctx.onLeave(() => {',
      '  ctx.el.style.transform = ""',
      '})',
    ].join('\n')
  }
  return [
    '// 点击时执行。可用变量：',
    '//   ctx.el       命中的 DOM 元素',
    '//   ctx.row      该元素所在行的数据（列表 / 表格行才有）',
    '//   ctx.data     模块绑定的数据源结果',
    '//   ctx.page     页面基座数据（可读可写）',
    '//   ctx.block    当前模块 { id / title / protocolId }',
    '//   ctx.setProp(k,v) 改本模块的属性值并自动重绘（推荐，不用碰 DOM）',
    '//                 k 写属性名（sub / text）或该属性上配的变量名（titleMain）都可以',
    '//   ctx.set(k,v) 改页面基座并重绘整页',
    '//   ctx.refresh() 原地改数组后强制重绘',
    '//   ctx.var(k,v) 写进本模块命名空间，本模块其它事件里直接可用',
    '//   ctx.emit(名字, 数据) 广播事件，别的模块 / 页面里 ctx.on 能接到（返回值=几个监听器）',
    '//   ctx.on(名字, fn) 监听别处的事件，返回取消函数；ctx.once 只接一次',
    '//   ctx.log(msg) / ctx.toast(msg)',
    ...varLines,
    'ctx.log("clicked", ctx.block.title, ctx.row)',
    '// 通知其它模块「这一行被点了」；返回 0 说明没人听（名字打错或没注册）',
    'ctx.emit("row-picked", ctx.row)',
    'ctx.toast(ctx.row?.title ?? "已点击")',
  ].join('\n')
}
