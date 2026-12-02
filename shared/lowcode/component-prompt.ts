/**
 * 组件导出的提示词构建 —— 纯函数，不碰文件系统、不碰模型。
 *
 * 为什么单独抽出来：
 *  1. 「有没有真正把 JS 逻辑交给模型」是这次修复的核心，它必须能被**逐字验证**
 *     （见 `scripts/verify-logic-export.mjs`），而不是只能靠读代码相信它；
 *  2. 提示词原本埋在 `exportComponent` 的一百多行里，与重试、校验、落盘混在一起，
 *     改一句话都要重新理解整个函数。
 *
 * 输入全部是普通数据，输出是 `{ system, user }` 两段文本 —— 这样提示词的任何
 * 变化（清单有没有带进去、有没有要求 coverage）都能在测试里直接断言。
 */

import type { LowCodeComponentExportTarget, LowCodePage } from './types'
import type { LogicInventory } from './logic-inventory'

export interface ComponentPromptInput {
  framework: LowCodeComponentExportTarget
  page: LowCodePage
  /** 用户填的自定义提示词 */
  prompt?: string
  inventory: LogicInventory
  /** 参考项目的 package.json（截断后） */
  packageJson: string
  /** 参考项目文件列表 */
  projectFiles: string[]
  /** 参考项目里读到的路由源码（每项已带「文件：路径」前缀） */
  routerSources: string[]
  /** 已剥离运行时引擎的结构快照 HTML；空串表示没有快照 */
  structureHtml: string
  /** 参考件落盘路径（可空，模型读不到本地文件时也不会因此失去清单） */
  referencePaths?: { htmlPath: string; logicPath: string } | null
}

/** 结构快照内联给模型的字符上限：再多也没人逐行读，只会挤掉别的上下文。 */
const SNAPSHOT_INLINE_LIMIT = 24000

export interface ComponentPrompt {
  system: string
  user: string
}

export function buildComponentExportPrompt(input: ComponentPromptInput): ComponentPrompt {
  const { inventory } = input
  const isAuto = input.framework === 'auto'
  const isVue = input.framework === 'vue'
  const stack = isAuto
    ? '由参考项目决定：先分析参考项目 package.json 与源码，判断它实际使用的框架（Vue / React / Angular / Svelte / 小程序 / 原生等）、版本与工程规范，再按该技术栈生成页面组件'
    : isVue
      ? 'Vue 3 SFC，使用 <script setup lang="ts">'
      : 'React + TypeScript，优先使用项目现有路由与组件风格'

  /**
   * 「其他技术栈」模式下，模型必须先给出技术栈分析结论再写代码。
   * 这段要求放在 system 最前面：结论是后面所有生成规则（挂载阶段、
   * 事件绑定、状态写法）的依据，位置靠后容易被当成补充说明。
   */
  const stackAnalysisRule = isAuto
    ? [
      '**第一步必须先分析参考项目的技术栈**，不要先写组件：',
      '1. 从 package.json 的 dependencies / devDependencies 判断框架与版本（如 vue@3、react@18、@angular/core、svelte、next、nuxt、taro 等）；',
      '2. 从文件列表和已给路由源码判断语言（TS / JS）、脚本风格（<script setup> / Options API / 函数组件 / 类组件）、样式方案（scoped css / css module / tailwind / less / sass）、路由方案（vue-router / react-router / 文件路由）；',
      '3. 把结论写进返回结果的 `stack` 字段（一句话，含框架名 + 版本 + 关键依赖），后续文件必须严格按这一技术栈实现；',
      '4. 无法判断时按参考项目 package.json 中最主要的前端框架推断，并在 `stack` 里说明依据，**不要**默认按 Vue 或 React 生成。',
    ].join('\n')
    : ''

  const logicBlock = inventory.hasLogic
    ? `当前页面的完整 JS 逻辑清单（共 ${inventory.units.length} 项，这是**权威依据**，不是参考）：\n${inventory.text}`
    : '当前页面没有配置任何 JS 逻辑（没有初始化代码、没有事件、没有接口），只需还原结构、样式与文案。'

  /**
   * 纯静态页面不要求 coverage：没有逻辑可交代，强制返回只会让模型编造条目，
   * 反过来让校验失去意义。
   *
   * 返回格式只写一次 —— 之前 JSON 骨架在「只返回 JSON」和 coverage 说明里各写一遍，
   * 模型看到的是一段自相重复的指令，容易在第二遍里把 coverage 漏掉。
   */
  const responseShape = inventory.hasLogic
    ? `{"files":[{"path":"相对项目根目录的文件路径","content":"完整文件内容"}],"entry":"入口文件路径",${isAuto ? '"stack":"参考项目的技术栈结论",' : ''}`
      + '"coverage":[{"id":"L1","file":"相对路径","evidence":"该文件里实现这条逻辑的代码片段（原样摘 15~80 个字符，必须能在文件里搜到）"}]}'
    : `{"files":[{"path":"相对项目根目录的文件路径","content":"完整文件内容"}],"entry":"入口文件路径"${isAuto ? ',"stack":"参考项目的技术栈结论"' : ''}}`

  const coverageRule = inventory.hasLogic
    ? 'coverage 必须覆盖清单里的每一项（L1、L2…），逐项说明它落在哪个文件、用哪段代码实现：'
      + '`evidence` 必须是从该文件里**原样摘出**的片段，能被搜到，不能写成「已实现」这类描述。'
      + '缺项或证据对不上都会被视为导出失败并退回重做。'
    : ''

  const system = [
    stackAnalysisRule,
    `你是资深前端工程师。把一个低代码页面转换为可直接注入参考项目的新页面组件。目标技术栈是 ${stack}。`,
    `只返回 JSON，不要 markdown。返回结构：${responseShape}`,
    coverageRule,
    '必须生成独立组件，并更新参考项目的路由，将新页面注册为可访问路由；需要同时返回组件文件和必要的路由修改文件。',
    '这是严格的增量修改：路由文件必须在原有源码基础上只追加新 import 和新 route，'
      + '必须逐字保留原有所有 import、路由对象、路由顺序及配置，绝对不能重写、删除、合并或格式化已有路由。'
      + '除新增组件文件和必要的路由文件外，不得返回其他已有业务文件。',
    '请按照参考项目的结构或规则继续追加逻辑，不要修改参考项目现有规则的代码逻辑。不得覆盖 package.json、锁文件或无关业务文件。',
    /**
     * 这一段是「不要遗漏 JS 逻辑」的落点：不是一句口号，而是逐类给出**转换规则**。
     * 之前的版本只说「必须完整保留」，模型仍然会把它当成静态结构任务，
     * 因为它看不到「有哪些逻辑」；现在清单在 user 里，这里给的是怎么落地。
     */
    '这是功能等价转换，不是静态截图复刻：**不要遗漏任何 JS 逻辑**。清单里的每一项都要在新组件里有等价实现：',
    '- 页面 / 模块初始化代码 → 组件挂载阶段按原顺序执行（Vue onMounted / React useEffect'
      + (isAuto ? '，其他框架用其自身的生命周期 / 初始化钩子' : '') + '）；',
    '- 每条事件 → 绑定到对应元素上，回调逻辑完整保留（含条件判断、状态更新、请求、弹窗），按行的事件要能拿到当前行数据；',
    '- 每个接口 → 真的发请求（可封装成 api 函数 / hooks），保留 method / query / header / body / 取值路径 / 刷新间隔，不能换成静态假数据；',
    '- 模块变量 → 作为该模块的状态或计算值存在，作用域只在本模块；',
    '- 字段映射 → 按映射后的真实字段名取值；',
    '- 外链脚本 → 用目标项目等价的依赖方式引入，且保持先于业务代码执行。',
    '低代码的中间层能力要翻译成目标框架的等价写法，不要照抄：'
      + 'ctx.set / ctx.page → 组件状态；ctx.setProp → 该模块自己的状态；ctx.get → 读状态；'
      + 'ctx.var → 局部状态（必要时 ref）；ctx.refresh → 重新渲染（响应式更新即可，通常不需要显式调用）；'
      + 'ctx.fetch → 重新请求并写回状态；ctx.toast / ctx.log / ctx.warn / ctx.error → 对应的提示与日志；'
      + 'ctx.emit / ctx.on / ctx.once / ctx.off → 组件内的事件总线或状态提升；'
      + 'ctx.storage → localStorage；ctx.block → 模块自身的静态标识。',
    '如果原逻辑依赖 DOM 选择器或 jQuery，用目标框架的等价方式重写，但交互效果必须一致。'
      + '不能因为「不知道数据长什么样」就删掉逻辑或改成占位文案。生成后请逐项对照清单自检 coverage。',
    /**
     * 这一条来自实测：模型会把页面 JSON 里「列表模块的 items 属性」直接当成
     * 组件状态写进模板（`v-for="row in items"`），而脚本里赋值的是 `articles`。
     * 结果编译通过、页面空白 —— 比漏逻辑更难发现。
     */
    '命名一致性：模板 / JSX 里读到的每一个状态、计算值、方法，都必须在脚本中真实声明并赋值；'
      + '不要把低代码页面 JSON 里的属性名（如列表模块的 `items`、标题模块的 `text`）直接当作组件状态使用。'
      + '模板里用到的名字与脚本里赋值给它的名字必须是同一个。',
  ].join('\n')

  const snapshot = input.structureHtml.trim()
  const user = [
    input.prompt?.trim() ? `用户补充要求：\n${input.prompt.trim()}` : '',
    `参考项目 package.json：\n${input.packageJson}`,
    `参考项目文件列表：\n${input.projectFiles.join('\n')}`,
    input.routerSources.length
      ? `参考项目现有路由源码（必须原样保留，只能追加）：\n${input.routerSources.join('\n\n')}`
      : '参考项目未找到可读取的路由源码，请不要猜测或重建路由文件。',
    // 清单放在结构快照**之前**：上下文靠前的内容对生成影响更大，
    // 而结构只是「长什么样」，逻辑才是这次转换要保住的东西。
    logicBlock,
    input.referencePaths
      ? [
        '同时已落盘两份参考件（方便你自己在浏览器 / 编辑器里核对，也便于人工复查）：',
        `- 结构 / 样式快照：${input.referencePaths.htmlPath}`,
        `- JS 逻辑清单：${input.referencePaths.logicPath}`,
        // 必须说清楚：导出走的是纯 API 调用，模型没有本地文件读取能力。
        // 之前写成「请读取该文件」，模型会默认自己读过，实际上只看得到本提示词里的内容。
        '注意：你没有本地文件读取能力，这两个文件的内容并不在你眼前 —— 上面的清单与下面的快照就是你需要的全部输入。'
          + '快照里已剥离低代码运行时引擎，所以**不要因为 HTML 里没有 script 就认为这个页面是纯静态的**。',
      ].join('\n')
      : '',
    snapshot
      ? `当前页面渲染快照（结构 + 样式；运行时引擎已剥离，业务脚本见逻辑清单）：\n${snapshot.slice(0, SNAPSHOT_INLINE_LIMIT)}`
      : '',
    `当前低代码页面 JSON：\n${JSON.stringify(input.page)}`,
    '请将当前页面作为参考项目中的一个全新、独立页面组件注入，保留页面结构、文案、数据展示与全部交互意图。',
  ].filter(Boolean).join('\n\n')

  return { system, user }
}
