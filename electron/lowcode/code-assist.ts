import type {
  LowCodeAssistSurface,
  LowCodeCodeAssistRequest,
  LowCodeCodeAssistResult,
} from '../../shared/lowcode/types'
import { BUILTIN_PROTOCOLS } from '../../shared/lowcode/builtin-protocols'
import { completeJson } from './model'

/**
 * 代码编辑器里的「AI 助手」：改编辑器里**已经有内容**的那一段代码。
 *
 * 与 `ai.ts` 的 `generateProtocol` 是两件事，别合并：
 *  - 那边是「从零造一个模块协议」，产物是一份 JSON，要过 `normalizeProtocol`；
 *  - 这边是「按要求改这一段代码」，产物还是代码，原样交回渲染层覆盖 Monaco。
 * 合并成一个提示词的话，模型要么给模块加 `propsSchema`，要么在协议里塞 JS。
 *
 * 三个约束决定了这里的实现：
 *
 * 1. **必须知道代码跑在哪**（`surface`）。页面初始化代码里没有 ctx.setProp / ctx.el，
 *    事件代码里才有的 ctx.row 在初始化代码里写了只会得到 undefined —— 这类错误
 *    代码看着完全正常，是运行时静默无效，用户根本查不出来。所以提示词按作用域
 *    给**交集**：宁可用不到，也不要给不存在的（与 code-snippets.ts 同一条约定）。
 *
 * 2. **返回整段而不是 diff**。渲染层用 `executeEdits` 整段替换即可进 Monaco 的
 *    撤销栈，一次 Cmd+Z 就能退回；让模型给 patch 反而要自己做三方合并，
 *    模型少写一个上下文行就会合错位置。
 *
 * 3. **只用固定围栏**。要求模型把代码放在唯一一个 ```js / ```json 块里，
 *    前面一句话说明改动。解析用按行扫围栏（不是非贪婪正则）：代码里本身
 *    常有 ``` 围栏（模板字符串里拼 HTML），非贪婪会从中间截断。
 */

/** 每段代码能用的 ctx 能力（= 运行时真实存在的那个子集，与 ctx-api-help 一致）。 */
const CTX_BY_SURFACE: Record<'page-init' | 'block-init' | 'event', string[]> = {
  'page-init': [
    'ctx.page / ctx.base —— 页面基座对象，可读可写',
    'ctx.set(key, value) —— 改基座并重绘整页，支持 a.b 路径',
    'ctx.get(key) —— 读基座，支持 a.b 路径',
    'ctx.refresh() —— 原地改数组后强制重绘',
    'ctx.storage.get(key, fallback) / ctx.storage.set(key, value)',
    'ctx.fetch(sourceId, request) —— 按新参数取一次数，request 形如 { method, query: [{key,value}], headers, body }',
    'ctx.emit(name, payload, opts) / ctx.on(name, fn) / ctx.once(name, fn) / ctx.off(name) / ctx.listeners()',
    'ctx.log / ctx.warn / ctx.error / ctx.toast',
    'ctx.now() —— 当前时间',
    '形参 page 就是基座本身',
    '（页面级没有 ctx.setProp / ctx.var / ctx.block / ctx.el / ctx.row —— 那时还没有「当前模块」）',
  ],
  'block-init': [
    'ctx.block —— 本模块 { id, title, protocolId }',
    'ctx.setProp(key, value) —— 只改本模块属性值并只重绘本模块',
    'ctx.var(name, value) —— 写进本模块命名空间，本模块其它代码可直接用',
    'ctx.getVar(name, fallback) —— 读本模块变量（属性上配的全局变量 + ctx.var 写的，同一份）',
    'ctx.page / ctx.base —— 页面基座对象，可读可写',
    'ctx.set(key, value) / ctx.get(key) / ctx.refresh()',
    'ctx.storage.get / ctx.storage.set',
    'ctx.fetch(sourceId, request)',
    'ctx.emit / ctx.on / ctx.once / ctx.off / ctx.listeners',
    'ctx.log / ctx.warn / ctx.error / ctx.toast / ctx.now()',
    '形参 page 就是基座本身',
    '（模块初始化代码里没有 ctx.el / ctx.row / ctx.data —— 还没有 DOM，也没有被点的行）',
  ],
  event: [
    'ctx.el —— 命中的 DOM 元素（可直接改样式 / 文本）',
    'ctx.row —— 被点那一条的数据（按行元素才有，列表 / 表格行）',
    'ctx.data —— 本模块绑定的数据源结果',
    'ctx.block —— 本模块 { id, title, protocolId }',
    'ctx.setProp(key, value) —— 只改本模块属性值并只重绘本模块',
    'ctx.var(name, value) —— 写进本模块命名空间',
    'ctx.getVar(name, fallback) —— 读本模块变量（属性上配的全局变量 + ctx.var 写的，同一份）',
    'ctx.page / ctx.base —— 页面基座对象，可读可写',
    'ctx.set(key, value) / ctx.get(key) / ctx.refresh()',
    'ctx.storage.get / ctx.storage.set',
    'ctx.fetch(sourceId, request)',
    'ctx.emit / ctx.on / ctx.once / ctx.off / ctx.listeners',
    'ctx.log / ctx.warn / ctx.error / ctx.toast / ctx.now()',
    'ctx.onLeave(fn) —— 鼠标离开时执行',
  ],
}

const SURFACE_LABEL: Record<LowCodeAssistSurface, string> = {
  'page-init': '页面初始化代码（整页最先执行的一段 JS）',
  'block-init': '模块初始化代码（单个模块渲染前执行的 JS）',
  event: '模块内元素的事件代码（点击 / 悬停时执行）',
  protocol: '自定义模块的协议 JSON 源码',
  code: '一段低代码里的 JS 代码',
}

/**
 * 「AI 助手」一次最多带几张参考截图（与 LowCodeGenerateModal 的 MAX_IMAGES 一致）。
 * 多图只会稀释注意力，不会让结果更准。
 */
const MAX_ASSIST_IMAGES = 4

/**
 * 通用 JS 助手的系统提示词。
 *
 * 刻意把它写成「只输出一个围栏块」而不是 JSON：模型给 JSON 时会把代码里的
 * 换行、缩进、引号全部转义一遍，读起来和原代码完全不同，用户无法校对；
 * 而围栏块里就是能直接跑的原文。
 */
function buildJsSystemPrompt(surface: 'page-init' | 'block-init' | 'event', label?: string): string {
  const apis = CTX_BY_SURFACE[surface]
  return [
    '你是 8-forge-ai「AI 低代码」里的代码助手，负责修改用户正在编辑的一段 JavaScript（低代码里用 new Function 执行，不是模块化环境）。',
    '',
    `## 这段代码是什么`,
    `${SURFACE_LABEL[surface]}${label ? `（面板标题：${label}）` : ''}`,
    '',
    '## 这段代码里真实可用的上下文（只允许使用这些，不要发明别的）',
    ...apis.map((line) => `- ${line}`),
    '',
    '## 硬性规则',
    '1. 只能用上面列出的 API；不要写 import / export / require / DOM 查询选择器之外的宿主能力。',
    '2. 改动必须是「整段代码」：在原有的基础上改，保留与本次要求无关的既有逻辑与注释。',
    '3. 不要写 try/catch 之外的兜底空实现，也不要把原有功能删掉换取「看起来更短」。',
    '4. 需要防止重复注册监听时，用 ctx.on 的返回值保存并在离开时调用（或改用 ctx.once）。',
    '5. 输出格式固定：先用**一句话**说明你改了什么（中文，不要用列表），然后输出唯一一个 ```js 代码块，块里是改好后的完整代码。',
    '6. 除这一句话和一个代码块之外，不要输出任何其它文字。',
    '7. 如果用户只是在提问（例如「这行为什么报错」），不要给代码块，直接用两三句话回答。',
  ].join('\n')
}

/** 协议源码的提示词：与 AI 生成模块共用一个「协议的形状」，但这里只改已有那一份。 */
function buildProtocolSystemPrompt(label?: string): string {
  const sample = BUILTIN_PROTOCOLS.find((item) => item.id === 'builtin.metric') ?? BUILTIN_PROTOCOLS[0]
  return [
    '你是 8-forge-ai「AI 低代码」里的模块协议助手，负责修改用户正在编辑的一份**自定义模块协议 JSON**。',
    label ? `面板标题：${label}` : '',
    '',
    '## 协议约定（必须严格遵守）',
    '```json',
    JSON.stringify(sample, null, 2),
    '```',
    '',
    '## 硬性规则',
    '1. 只改用户要求改的部分，其余字段原样保留（尤其是 `id`：页面里的模块实例按它关联，换了 id 就等于全部失联）。',
    '2. `render.engine` 固定 `"html"`，`render.template` 是纯 HTML 片段；模板里禁止 <script> / <style> / on* 事件 / javascript: 协议。',
    '3. 数组属性用 `{{#each props.属性名}}...{{/each}}`，循环体内用 `{{this.字段名}}`；每个属性都要有 `default`。',
    '4. 新增属性时要同时更新 `data.binding` / `data.mapFields` / `elements`（如果它们与这次改动相关）。',
    '5. 输出必须是**合法 JSON**：不要注释、不要尾逗号、不要把 JSON 包在字符串里。',
    '6. 输出格式固定：先用**一句话**说明你改了什么（中文），然后输出唯一一个 ```json 代码块，块里是改好后的完整协议。',
    '7. 除这一句话和一个代码块之外，不要输出任何其它文字。',
  ].filter(Boolean).join('\n')
}

function buildUserPrompt(request: LowCodeCodeAssistRequest, imageCount = 0): string {
  const code = request.code ?? ''
  const lines: string[] = [
    request.prompt.trim() ? `我的要求：${request.prompt.trim()}` : '请检查这段代码并给出必要的修正。',
  ]
  if (imageCount > 0) {
    lines.push(
      `我另外贴了 ${imageCount} 张截图（可能是目标效果、报错信息或接口返回），请结合截图理解我的要求；截图只作为参考，不要因此改写与要求无关的部分。`,
    )
  }
  lines.push('', '当前代码：', '```', code.trim() || '（空）', '```')
  return lines.join('\n')
}

/**
 * 从模型输出里切出「说明」与「代码块」。
 *
 * 按行扫围栏而不是非贪婪正则：围栏里常常还有内层 ```（模型给的代码里拼了
 * 一段 HTML 模板字符串），`/```[\s\S]*?```/` 会在内层第一个围栏就收尾，
 * 交给 Monaco 的代码会从中间断掉 —— 用户点「应用」就把自己的代码截断了。
 *
 * 收尾取**最后一个**合法围栏行（同种符号、不短于开启围栏、没有语言标记）：
 * 提示词要求「只给一个代码块」，所以代码块之后不该再有围栏；而模型内层写的
 * 裸围栏（` ``` ` 进、` ``` ` 出）与开启围栏完全同形，无法靠形状区分，
 * 只有取最后一个才能把它包在代码里，而不是在那里提前收尾。
 * 漏写收尾时一个都匹配不到，按 CommonMark 认为延伸到文末。
 */
export function splitAssistOutput(text: string): { explanation: string; code: string } {
  const lines = text.split('\n')
  const fenceRe = /^\s{0,3}(`{3,}|~{3,})(.*)$/
  let openIndex = -1
  let marker = ''
  for (let index = 0; index < lines.length; index += 1) {
    const match = fenceRe.exec(lines[index])
    if (!match) continue
    openIndex = index
    marker = match[1]
    break
  }
  if (openIndex < 0) return { explanation: text.trim(), code: '' }

  /** 最后一个合法收尾行；找不到就是 -1（模型漏写围栏，按延伸到文末处理） */
  let closeIndex = -1
  for (let cursor = openIndex + 1; cursor < lines.length; cursor += 1) {
    const match = fenceRe.exec(lines[cursor])
    if (match && match[1][0] === marker[0] && match[1].length >= marker.length && !match[2].trim()) {
      closeIndex = cursor
    }
  }

  const body = lines.slice(openIndex + 1, closeIndex < 0 ? lines.length : closeIndex)
  const code = body.join('\n').replace(/\s+$/, '')
  const explanation = lines.slice(0, openIndex).join('\n').trim()
  return { explanation, code }
}

export async function assistLowCodeCode(
  request: LowCodeCodeAssistRequest,
): Promise<LowCodeCodeAssistResult> {
  const prompt = request?.prompt?.trim() ?? ''
  /**
   * 截图与生成模块同口径：最多 4 张。
   *
   * 与「生成模块」不同，这里**要求必须有文字要求** —— 截图只能补充「目标效果 /
   * 报错信息」，单给一张图模型不知道要改哪一行。所以下面先拦空 prompt，再决定带几张图。
   * 主进程再截一次（渲染层已限 4 张）：IPC 参数来自渲染层，不做兜底就等着被一张
   * 20MB 的图把请求撑爆。
   */
  const images = (request?.images ?? [])
    .filter((image) => image?.data?.trim())
    .slice(0, MAX_ASSIST_IMAGES)
  if (!prompt) return { ok: false, error: '请先说明你想让 AI 怎么改这段代码' }

  const surface: LowCodeAssistSurface = request.surface ?? 'code'
  const system = surface === 'protocol'
    ? buildProtocolSystemPrompt(request.label)
    : buildJsSystemPrompt(
      surface === 'page-init' || surface === 'block-init' ? surface : 'event',
      request.label,
    )

  /**
   * 历史只回带「要求 + 结论」，不回带上一版代码：
   * 当前代码每轮都由渲染层从 Monaco 现取，回带旧代码只会让模型在
   * 两个版本之间来回搬（表现为「改了一次又改回去」）。
   */
  const history = (request.history ?? [])
    .filter((item) => item?.content?.trim())
    .slice(-6)
    .map((item) => `${item.role === 'user' ? '我' : '你'}：${item.content.trim()}`)
    .join('\n')

  const user = [history ? `之前的对话：\n${history}` : '', buildUserPrompt(request, images.length)]
    .filter(Boolean)
    .join('\n\n')

  let raw = ''
  try {
    raw = await completeJson({ system, user, modelId: request.modelId, images, maxTokens: 8192 })
    const { explanation, code } = splitAssistOutput(raw)
    if (!code && !explanation) return { ok: false, raw, error: '模型没有返回内容' }
    return { ok: true, explanation, code, raw }
  } catch (error) {
    return {
      ok: false,
      raw,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}
