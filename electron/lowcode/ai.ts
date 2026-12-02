import type {
  LowCodeCategory,
  LowCodeGenerateProtocolRequest,
  LowCodeGenerateProtocolResult,
} from '../../shared/lowcode/types'
import { BUILTIN_PROTOCOLS } from '../../shared/lowcode/builtin-protocols'
import { PROTOCOL_CATEGORIES, normalizeProtocol } from '../../shared/lowcode/protocol'
import { completeJson } from './model'

/**
 * 「描述一句话 → 生成一个可拖拽的原子模块」。
 *
 * 这里是整个低代码模块最需要克制的地方：模型很容易生成一个「看起来对、但协议缺字段」
 * 的对象（少 propsSchema、render.template 写成不认识的值、category 乱填），
 * 直接丢给左栏会在渲染时炸掉。所以流程刻意分三步：
 *
 *   1. 提示词里给出**完整协议约定** + 一个内置模块的真实样例（模型只需模仿结构）；
 *   2. 拿到文本后宽松解析（剥掉 ```json 围栏、截第一个 { 到最后一个 }）；
 *   3. `normalizeProtocol` 逐字段兜底并补齐缺省 —— 宁可降级成「一段文本」，
 *      也不让一个坏协议进入模块库（进库之后用户拖到画布上会一直报错）。
 *
 * 生成出来的模块只允许**纯 HTML 模板**（`render.engine = 'html'`），渲染层会用
 * DOMPurify 净化，脚本一律丢弃。因此模型即使写了 <script>，也不会被执行。
 *
 * 规范化本身住在 `shared/lowcode/protocol.ts`：手动粘贴 JSON 源码、二次编辑自定义
 * 模块源码（渲染层）与 AI 生成（这里）必须走**同一套**兜底，否则同一份 JSON
 * 从 AI 出来能用、手动粘贴就报错，用户完全无法理解差异从哪来。
 */

/** 这里再导出一次，供既有校验脚本（scripts/lowcode-verify-bindable-fallback.mjs）引用 */
export { normalizeProtocol }

const CATEGORIES: LowCodeCategory[] = PROTOCOL_CATEGORIES

/**
 * 一次生成最多带几张参考截图。
 *
 * 与渲染层 `LowCodeGenerateModal` 的 MAX_IMAGES 保持一致；主进程这里再截一次，
 * 是因为 IPC 参数来自渲染层，不做兜底就等着被一张 20MB 的图把请求撑爆。
 */
const MAX_GENERATE_IMAGES = 4

/** 协议约定给模型看的「说明书」。内容必须与 shared/lowcode/types.ts 保持一致。 */
function buildSystemPrompt(hasImages = false): string {
  const sample = BUILTIN_PROTOCOLS.find((item) => item.id === 'builtin.metric') ?? BUILTIN_PROTOCOLS[0]
  return [
    '你是 8-forge-ai「AI 低代码」模块的模块生成器。',
    '用户会用自然语言描述他想要的一个页面原子模块，你要输出**一个 JSON 对象**（不要输出任何解释、不要用 markdown 围栏）。',
    '',
    '## JSON 协议（必须严格遵守）',
    '```',
    '{',
    '  "name": "模块名称（中文，<=8字）",',
    '  "icon": "一个字符或 emoji",',
    '  "category": "layout | text | data | media | action | chart | custom",',
    '  "description": "一句话说明这个模块展示什么",',
    '  "propsSchema": {',
    '    "groups": [',
    '      {',
    '        "key": "content",',
    '        "title": "内容",',
    '        "fields": {',
    '          "属性名": {',
    '            "type": "string | textarea | number | boolean | color | select | list | table | json",',
    '            "title": "属性中文名",',
    '            "default": "默认值",',
    '            "bindable": true,',
    '            "options": ["仅 select 使用"],',
    '            "min": 0, "max": 100, "step": 1,',
    '            "itemFields": { "仅 list 使用": { "type": "string", "title": "字段名" } },',
    '            "columns": [{ "key": "仅 table 使用", "label": "列名" }]',
    '          }',
    '        }',
    '      }',
    '    ]',
    '  },',
    '  "render": {',
    '    "engine": "html",',
    '    "template": "<div class=\\"my-block\\">{{props.title}}</div>"',
    '  },',
    '  "data": { "accepts": ["http", "base"], "binding": "需要绑定数据的属性名", "shape": "数据形状说明", "mapFields": [{ "key": "title", "title": "主标题" }] },',
    '  "elements": [{ "key": "card.title", "title": "卡片标题" }, { "key": "card.row", "title": "每一行", "perRow": true }],',
    '  "docs": "给用户的使用说明"',
    '}',
    '```',
    '',
    '## 硬性规则',
    '1. `render.engine` 固定为 `"html"`；`render.template` 是一段**纯 HTML 片段**（不要 <html>/<body>）。',
    '2. 模板里用 `{{props.属性名}}` 插值；数组属性用 `{{#each props.属性名}}...{{/each}}` 循环，循环体内用 `{{this.字段名}}` 取字段。',
    '3. 模板里**禁止**出现 <script>、<style>、on* 事件、javascript: 协议、<iframe>。样式请用内联 style 属性。',
    '4. 每个属性都必须给 `default`，否则空实例会显示空白。',
    '5. 想展示列表/表格/图表数据时，给该属性设 `"bindable": true`，并在 `data.binding` 写上同一个属性名。',
    '6. 属性不超过 8 个，只保留真正影响展示的。',
    '7. 不要输出注释、不要输出多余文字，只输出 JSON 本体。',
    '',
    ...(hasImages
      ? [
          '## 用户粘贴了参考截图时',
          '- 截图是这个模块的**视觉目标**：按它还原分栏、间距、圆角、边框、底色与字号层级，',
          '  尺寸可等比换算成相对单位（px 直接写死也可以，模块宽度由画布决定）。',
          '- 截图里的示例文字直接用作文案属性的 `default`；能看出结构的部分（列表 / 表格 / 指标）',
          '  请做成数组属性 + `{{#each}}`，不要把整屏内容硬编码成一堆静态 div。',
          '- 只还原**一个模块**：截图里如果是一整个页面，取其中最完整、最独立的那一块，',
          '  不要把一个页面拆成多个协议，也不要输出整页布局。',
          '- 截图看不清的地方按同类模块的常规做法补全，不要留 `TODO` 或占位英文。',
          '',
        ]
      : []),
    '## 事件约定（interaction）',
    '- 本页面支持「模块内元素挂 JS 事件」，用户在属性面板的「事件」区绑定。',
    '- 协议里的 `elements` 用来列出你这个模块**有内容的元素**，让用户在下拉里能选到，',
    '  不要输出 `elements` 时，用户只能手写 CSS 选择器。',
    '- `elements[].key` 建议写成 `模板名.元素名`（全局唯一）；按行重复的元素加 `"perRow": true`。',
    '- 模板里最好给这些元素加上 `data-lc-el="<同一个 key>"`，这样宿主能精确命中；',
    '  即使不加，用户在事件里写 CSS 选择器（如 `.my-block h3`）也照样能用。',
    '- 事件代码里可用的上下文：`ctx.el`（命中的 DOM）、`ctx.row`（按行元素该行的数据）、',
    '  `ctx.data`（模块绑定的数据源结果）、`ctx.page`（页面基座，可读可写）、`ctx.log()`、`ctx.toast()`。',
    '',
    '## 运行环境（决定了模块该怎么取数据）',
    '这是一个「假数据也能看，真数据能接」的页面基座：',
    '- 模块自己不请求接口。所有数据都由**页面数据源**提供，通过属性绑定灌进模块的属性里。',
    '- 数据源只有两种：`http`（外部接口，由宿主进程代发请求）与 `base`（页面基座变量，页面初始化时注入的主数据）。',
    '- 所以列表型模块请把「数组数据」做成一个 bindable 属性（如 `items` / `rows`），',
    '  渲染时按数组遍历；数组元素字段名尽量用常见写法（title/name/label、value/count、desc/description），',
    '  宿主对该模块的兜底取值就是按这几个通用字段名匹配的。',
    '- `data.shape` 要写清期望的数据形状，用户在右侧看到这句提示才知道接口该返回什么。',
    '- 如果模块会按数组逐行渲染，把「每行要取哪几样」写进 `data.mapFields`（如主标题 / 副标题 / 数值）。',
    '  宿主会用它生成字段映射下拉，让用户把接口字段（可能是 `type_name` 这种）对到你的角色名上 ——',
    '  模板里仍用 `{{this.title}}` 这类角色名取值，和接口字段名无关。',
    '',
    '## 参考：一个内置模块的真实协议（模仿它的结构即可）',
    '```json',
    JSON.stringify(sample, null, 2),
    '```',
  ].join('\n')
}

/** 从模型输出里抠出 JSON：容忍 ```json 围栏、前后废话、以及被截断的情况。 */
export function extractJsonObject(text: string): unknown {
  if (!text) throw new Error('模型没有返回内容')
  let body = text.trim()
  const fence = body.match(/```(?:json)?\s*([\s\S]*?)```/i)
  if (fence) body = fence[1].trim()
  const start = body.indexOf('{')
  const end = body.lastIndexOf('}')
  if (start < 0 || end <= start) throw new Error('模型输出里没有 JSON 对象')
  const sliced = body.slice(start, end + 1)
  try {
    return JSON.parse(sliced)
  } catch (error) {
    throw new Error(`模型输出的 JSON 解析失败：${error instanceof Error ? error.message : String(error)}`)
  }
}

/** 主流程：调模型 → 解析 → 规范化。失败时把原始输出回传给上层做排查。 */
export async function generateProtocol(
  request: LowCodeGenerateProtocolRequest,
  modelId?: string,
): Promise<LowCodeGenerateProtocolResult> {
  const description = request.description?.trim() ?? ''
  /**
   * 只粘贴截图、一个字都没写也允许生成。
   *
   * 实际上「照着这张图做一个模块」比用文字描述更精确，所以门槛从
   * 「描述必填」放宽成「描述或截图至少有一样」。都没有才拦下来。
   * 上限 4 张与渲染层一致：多图只会稀释注意力，不会让结果更准。
   */
  const images = (request.images ?? [])
    .filter((image) => image?.data?.trim())
    .slice(0, MAX_GENERATE_IMAGES)
  if (!description && !images.length) return { ok: false, error: '请先描述你想要的模块' }

  const category = (request.category && CATEGORIES.includes(request.category)
    ? request.category
    : 'custom') as LowCodeCategory

  const user = [
    description ? `我要的模块：${description}` : '',
    images.length
      ? `参考截图：${images.length} 张，请照着截图还原这个模块的结构、配色与文字层级（截图里的示例文字可以直接用作默认值）。`
      : '',
    request.name?.trim() ? `模块名请用：${request.name.trim()}` : '',
    `分类：${category}`,
  ]
    .filter(Boolean)
    .join('\n')

  let raw = ''
  try {
    raw = await completeJson({
      system: buildSystemPrompt(images.length > 0),
      user,
      modelId,
      images,
      maxTokens: 4096,
    })
    const parsed = extractJsonObject(raw)
    const protocol = normalizeProtocol(parsed, category)
    if (request.name?.trim()) protocol.name = request.name.trim().slice(0, 16)
    return { ok: true, protocol, raw }
  } catch (error) {
    return {
      ok: false,
      raw,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}
