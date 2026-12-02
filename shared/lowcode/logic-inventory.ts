/**
 * 「JS 逻辑清单」—— 把一份低代码页面里所有**会执行的逻辑**抽成结构化条目。
 *
 * 为什么需要它（真实问题）：
 *   组件导出（Vue / React）以前把整份预览 HTML 塞给模型当参考。可那份 HTML 里
 *   嵌着几十 KB 的低代码运行时引擎（`RUNTIME_SCRIPT`），用户真正写的 JS ——
 *   页面初始化代码、模块初始化代码、事件回调、接口参数 —— 混在
 *   `window.__LC_PAGE__` 的 JSON 里，模型读到的绝大部分是引擎代码，逻辑就成了
 *   「顺带看一眼」的东西；再叠加 5 万字符截断，导出的组件经常只剩静态结构。
 *
 * 现在改成：先用本模块把逻辑**逐项点名**（带 id、带原样代码），清单作为权威来源
 * 进提示词，并要求模型回传 `coverage` 逐项交代落在哪个文件、用哪段代码实现，
 * 主进程按清单硬校验（见 `verifyLogicCoverage`）。少一项就重新生成。
 *
 * 设计约束：
 *  - 只依赖 shared，主进程与渲染层都能用（导出在主进程里跑）；
 *  - 条目 id 稳定（L1、L2…按固定顺序生成），重试时可精确点名「哪一项丢了」；
 *  - `markers` 是这项逻辑在代码里的可识别痕迹（字符串字面量、接口地址），
 *    用于「模型声称实现了、但其实没写」的兜底判定。
 */

import type {
  LowCodeBaseInitAction,
  LowCodeBlockInstance,
  LowCodePage,
  LowCodeProtocol,
  LowCodeRequestOverride,
} from './types'
import { activeExternalScripts, blockInitCode, pageInitCode } from './utils'
import { blockVars } from './vars'

export type LogicUnitKind =
  | 'page-init'
  | 'external-script'
  | 'data-source'
  | 'init-action'
  | 'block-init'
  | 'event'
  | 'binding-var'
  | 'field-map'

/** 一条必须在新组件里被实现的逻辑。 */
export interface LogicUnit {
  /** 稳定 id：L1、L2… */
  id: string
  kind: LogicUnitKind
  /** 一句话标题（会显示给模型，也会出现在「哪一项没实现」的报错里） */
  title: string
  /** 定位信息：哪个模块 / 哪条事件 / 哪个接口 */
  note: string
  /** 原样 JS 源码（事件、初始化代码才有） */
  code?: string
  /** 结构化定义（接口、变量、映射…） */
  detail?: unknown
  /**
   * 这项逻辑在生成代码里的可识别痕迹。
   * 用字符串字面量而不是变量名：转换到 Vue / React 时变量名合法地会变，
   * 但接口地址、提示文案、字段名、事件名这些一般会被保留。
   */
  markers: string[]
}

export interface LogicInventory {
  units: LogicUnit[]
  /** 给模型看的分节文本（Markdown + 代码块） */
  text: string
  /** 页面里是否存在「会执行的逻辑」—— 没有时不必要求 coverage */
  hasLogic: boolean
}

/** 从一段源码里摘出稳定的字符串字面量（跳过纯数字 / 纯符号 / 模板插值）。 */
function literalsIn(code: string): string[] {
  const out: string[] = []
  const pattern = /(['"`])((?:\\[\s\S]|(?!\1)[^\\])*)\1/g
  let match: RegExpExecArray | null
  while ((match = pattern.exec(code))) {
    const raw = match[2].trim()
    if (raw.length < 2) continue
    if (raw.includes('${')) continue
    if (/^[\s\d.,:;()[\]{}+\-*/]*$/.test(raw)) continue
    if (!out.includes(raw)) out.push(raw)
  }
  return out
}

/** 一段代码用到的 ctx 能力（只用于提示词里「这些能力都要落到目标框架」） */
export function ctxApisIn(code: string): string[] {
  const out: string[] = []
  const pattern = /\bctx\.([A-Za-z_$][\w$]*)/g
  let match: RegExpExecArray | null
  while ((match = pattern.exec(code))) {
    const name = match[1]
    if (!out.includes(name)) out.push(name)
  }
  return out
}

function overrideMarkers(request?: LowCodeRequestOverride | null): string[] {
  const out: string[] = []
  if (!request) return out
  for (const item of request.query ?? []) {
    if (item.value?.trim().length >= 2) out.push(item.value.trim())
  }
  if ((request.body ?? '').trim().length >= 2) out.push((request.body ?? '').trim())
  return out
}

function blockLabel(block: LowCodeBlockInstance, index: number): string {
  const title = (block.title ?? '').trim() || `模块 ${index + 1}`
  return `${title}（${block.protocolId}${block.id ? ` · ${block.id}` : ''}）`
}

function protocolOf(protocols: LowCodeProtocol[] | undefined, id: string): LowCodeProtocol | undefined {
  return protocols?.find((item) => item.id === id)
}

/**
 * 初始化动作交给 AI 的样子：剔掉 `valueText`。
 *
 * `valueText` 只是编辑器回显用的原文（用户在框里敲的排版），和 `value` 是同一份
 * 数据的两种表示。把它一起交给模型只会重复，而且它是转义过的字符串，
 * 更容易让模型误以为「注入的内容就是一串 JSON 文本」而不是一个结构。
 */
function initActionDetail(action: LowCodeBaseInitAction): Omit<LowCodeBaseInitAction, 'valueText'> {
  const { valueText: _valueText, ...rest } = action
  void _valueText
  return rest
}

/**
 * 生成整份清单。
 *
 * 顺序固定为「页面级 → 数据 → 模块级」，与用户配置页面时的思路一致，
 * 也让 id 在重试之间保持稳定（模型上一轮漏了 L7，下一轮还是 L7）。
 */
export function buildLogicInventory(
  page: LowCodePage | null | undefined,
  protocols?: LowCodeProtocol[],
): LogicInventory {
  const units: LogicUnit[] = []
  const nextId = () => `L${units.length + 1}`
  if (!page) return { units, text: '', hasLogic: false }

  const pageCode = pageInitCode(page)
  if (pageCode.trim()) {
    units.push({
      id: nextId(),
      kind: 'page-init',
      title: '页面初始化代码',
      note: '页面打开时最先执行（早于接口请求与事件绑定）。转换后必须放在组件挂载阶段（Vue onMounted / React useEffect）的最前面，按原顺序执行。',
      code: pageCode,
      markers: literalsIn(pageCode),
    })
  }

  for (const script of activeExternalScripts(page)) {
    units.push({
      id: nextId(),
      kind: 'external-script',
      title: `页面级外链脚本：${script.name?.trim() || script.src}`,
      note: `整页前置依赖，必须比页面初始化代码、模块代码、事件代码先就位（type=${script.type ?? 'classic'}）。在目标项目里用等价的依赖方式引入（npm 依赖或在 index.html / 组件内按顺序加载），不能丢。`,
      detail: { src: script.src, type: script.type ?? 'classic', name: script.name },
      markers: [script.src.trim()],
    })
  }

  for (const source of page.dataSources ?? []) {
    if (source.kind !== 'http') continue
    const detail = {
      method: source.method,
      url: source.url,
      headers: source.headers ?? {},
      query: source.query ?? [],
      body: source.body ?? '',
      path: source.path ?? '',
      refreshInterval: source.refreshInterval ?? 0,
    }
    units.push({
      id: nextId(),
      kind: 'data-source',
      title: `数据接口：${source.name}`,
      note: [
        `必须真的发起这次请求（编辑里可以封装成 api 函数 / hooks），不能改成静态假数据。`,
        `取值路径 path=${source.path || '（整份响应）'} 的语义要保留（相当于把响应按这个路径取子字段再交给页面）。`,
        source.refreshInterval ? `自动刷新间隔 ${source.refreshInterval}ms 也要保留（定时重新请求）。` : '只在页面加载时请求一次。',
      ].join(''),
      detail,
      markers: [source.url.trim(), ...overrideMarkers({ query: source.query, body: source.body })],
    })
  }

  for (const action of page.initActions ?? []) {
    units.push({
      id: nextId(),
      kind: 'init-action',
      title: `初始化注入：${action.key}`,
      note: action.sourceId
        ? `页面加载时把数据源结果注入到基座 ${action.key}（取值路径 ${action.path || '（整份结果）'}）；后续模块与代码读的都是这份数据。`
        : `页面加载时往基座注入常量 ${action.key}。`,
      /*
       * `valueText` 只是编辑器回显用的原文，交给 AI 会和 `value` 完全重复
       * （而且它是转义过的字符串，更容易让模型误以为那就是数据本身），先剔掉。
       */
      detail: initActionDetail(action),
      markers: [action.key.trim(), ...(action.path ? [action.path.trim()] : [])].filter((item) => item.length >= 2),
    })
  }

  ;(page.blocks ?? []).forEach((block, index) => {
    if (block.visible === false) return
    const label = blockLabel(block, index)
    const protocol = protocolOf(protocols, block.protocolId)

    const init = blockInitCode(block)
    if (init.trim()) {
      units.push({
        id: nextId(),
        kind: 'block-init',
        title: `模块初始化代码：${label}`,
        note: '在这个模块渲染之前执行，是本模块最先跑的一段逻辑（派生显示数据、写回基座、挂工具函数）。必须保留在本组件对应的区域逻辑里。',
        code: init,
        markers: literalsIn(init),
      })
    }

    for (const [eventIndex, event] of (block.events ?? []).entries()) {
      if (event.enabled === false) continue
      if (!(event.code ?? '').trim()) continue
      const perRow = protocol?.elements?.find((item) => item.key === event.target)?.perRow
      units.push({
        id: nextId(),
        kind: 'event',
        title: `事件：${label} → ${event.trigger === 'hover' ? 'hover' : '点击'} ${event.target}`,
        note: [
          '这是用户真实会触发的交互，必须绑定到对应的 DOM 元素上并保留完整回调逻辑。',
          perRow ? '该目标在列表 / 表格里是按行重复的，回调要能拿到当前行数据（原 ctx.row）。' : '',
          eventIndex > 0 ? '同一模块存在多条事件，注意不要只实现其中一条。' : '',
        ].filter(Boolean).join(''),
        code: event.code,
        detail: { target: event.target, trigger: event.trigger, perRow: Boolean(perRow) },
        markers: literalsIn(event.code),
      })
    }

    for (const item of blockVars(block)) {
      /**
       * 变量条的 markers 只用取数路径，不放变量名。
       *
       * 变量名（`articles` / `list`）太短也太常见：模型只要在任意位置出现这个词
       * （哪怕只是把数据源命名成同名），校验就会判「已实现」，等于把这一项豁免掉。
       * 取数路径（`data.list`）能与数据漂移无关地证明「确实按这份数据取值」。
       */
      const pathMarker = (item.path ?? '').trim()
      units.push({
        id: nextId(),
        kind: 'binding-var',
        title: `模块变量：${item.name}（${label}）`,
        note: `事件 / 初始化代码里以裸标识符 ${item.name} 直接读到这份数据（取数路径 ${pathMarker || '（整份数据）'}）。转换后要作为该模块对应的状态 / 计算值存在，作用域只在本模块。`,
        detail: { name: item.name, sourceId: item.sourceId, path: item.path, propKey: item.propKey },
        markers: pathMarker.length >= 4 ? [pathMarker] : [],
      })
    }

    const fieldMap = block.fieldMap ?? {}
    const mapped = Object.entries(fieldMap).filter(([, value]) => (value ?? '').trim())
    if (mapped.length) {
      units.push({
        id: nextId(),
        kind: 'field-map',
        title: `字段映射：${label}`,
        note: '接口真实字段名到展示角色的映射，必须按这份映射取值，否则列表 / 表格会整列取不到数据。',
        detail: Object.fromEntries(mapped),
        markers: mapped.map(([, value]) => value.trim()).filter((text) => text.length >= 2),
      })
    }
  })

  const text = renderInventoryText(units)
  return { units, text, hasLogic: units.length > 0 }
}

/** 清单 → 提示词里的文本（id 与标题必须显式写出，模型要照着回传 coverage）。 */
function renderInventoryText(units: LogicUnit[]): string {
  if (!units.length) return ''
  const parts: string[] = []
  for (const unit of units) {
    parts.push(`#### ${unit.id} ${unit.title}`)
    parts.push(unit.note)
    if (unit.detail !== undefined) {
      parts.push('```json')
      parts.push(JSON.stringify(unit.detail, null, 2))
      parts.push('```')
    }
    if (unit.code) {
      const apis = ctxApisIn(unit.code)
      if (apis.length) parts.push(`用到的中间层能力：${apis.map((name) => `ctx.${name}`).join('、')}`)
      parts.push('```js')
      parts.push(unit.code.trim())
      parts.push('```')
    }
    parts.push('')
  }
  return parts.join('\n').trim()
}

/** 空白与引号差异不该影响「这段代码在不在」的判定：格式化工具会改这两样。 */
export function normalizeForMatch(text: string): string {
  return String(text ?? '').replace(/[\s"'`\\]/g, '')
}

export interface LogicCoverageItem {
  id?: string
  file?: string
  evidence?: string
}

export interface CoverageCheckInput {
  files: Array<{ path: string; content: string }>
  coverage: LogicCoverageItem[]
}

export interface CoverageCheckResult {
  /** 没被实现的逻辑条目（用于重试时逐项点名） */
  missing: LogicUnit[]
  /** 模型回传了、但证据与文件对不上的条目（说明只是嘴上说实现了） */
  unsupported: LogicUnit[]
  /**
   * 无法校验的条目（没有可识别痕迹）。
   *
   * 单独列出来而不是塞进 missing：校验不了的东西不能当作「没实现」，
   * 否则这类页面会陷入「重试到上限仍然失败」的死循环，用户永远拿不到产物。
   */
  unverifiable: LogicUnit[]
  /**
   * 模板里引用了、但脚本里没有定义的标识符。
   *
   * 这是实测里抓到的一类真实缺陷：模型把数据源接上了 `articles`，
   * 模板却写成 `v-for="row in items"`（`items` 是低代码里「列表模块」的属性名，
   * 它照着页面 JSON 抄了过来），结果是**编译通过、页面空白**。
   * 任何 coverage 都可能写得很漂亮，只有把模板的引用和脚本的声明对一遍才发现。
   */
  brokenBindings: string[]
}

function samePath(left: string, right: string): boolean {
  const normalize = (value: string) => String(value ?? '').replaceAll('\\', '/').replace(/^\.?\//, '').trim()
  return normalize(left) === normalize(right)
}

/**
 * 校验模型的 `coverage` 是否真的覆盖了清单。
 *
 * 判定顺序是「声明优先、字面量兜底」，宁可放过也不误杀 —— 误判会让用户白等
 * 一次完整生成，甚至把本来合格的导出判成失败：
 *  1. 该条目有 coverage 且证据（去掉空白 / 引号后）能在声明的文件里搜到 → 通过；
 *  2. 没有 coverage，或证据太含糊：退一步看这项逻辑自己的关键字面量
 *     （接口地址、提示文案、事件名）是否出现在任意生成文件里 —— 模型即使没写
 *     coverage，只要真的把逻辑写进去了，这些字面量一般都在；
 *  3. 两条都不成立才算缺失。有 coverage 但证据对不上记 `unsupported`
 *     （嘴上说实现了），没有 coverage 记 `missing`（根本没交代）。
 */
export function verifyLogicCoverage(
  inventory: LogicInventory,
  input: CoverageCheckInput,
): CoverageCheckResult {
  /**
   * 参与校验的条目：只有「会执行的代码」和「必须发起的请求」。
   *
   * `binding-var`（模块变量）与 `field-map`（字段映射）刻意不在这里：
   *  - 变量条本身不是可执行逻辑，它描述的是「数据从哪来」，而读它的代码都在
   *    事件 / 初始化里 —— 那些条目已经各自校验过，再算一遍只会重复计数；
   *  - 更现实的原因是它几乎无法自证（判定门槛放到能自证就等于放行），
   *    让这种条目参与重试判定，会把用户拖进注定失败的重试。
   */
  const required = inventory.units.filter(
    (unit) => unit.kind !== 'binding-var' && unit.kind !== 'field-map'
      && (unit.code?.trim() || unit.kind === 'data-source'),
  )
  const brokenBindings = findBrokenTemplateBindings(input.files)
  if (!required.length) return { missing: [], unsupported: [], unverifiable: [], brokenBindings }
  const coverage = Array.isArray(input.coverage) ? input.coverage : []
  const haystack = input.files.map((file) => ({ path: file.path, text: normalizeForMatch(file.content) }))

  /**
   * 关键痕迹是否出现。
   *
   * 优先在模型**声明**的那个文件里找；找不到再全量找一次 —— 模型常把逻辑拆到
   * 单独的 api / hooks 文件里，却仍把 coverage 的 file 写成组件路径。这种「落了
   * 但落错文件」不该算缺失。
   */
  const markerHit = (unit: LogicUnit, declaredPath: string): boolean => {
    const needles = unit.markers
      .map((marker) => normalizeForMatch(marker))
      .filter((needle) => needle.length >= 4)
    if (!needles.length) return false
    const declared = haystack.find((file) => samePath(file.path, declaredPath))
    if (declared && needles.some((needle) => declared.text.includes(needle))) return true
    return needles.some((needle) => haystack.some((file) => file.text.includes(needle)))
  }

  const missing: LogicUnit[] = []
  const unsupported: LogicUnit[] = []
  const unverifiable: LogicUnit[] = []

  for (const unit of required) {
    const item = coverage.find((entry) => String(entry.id ?? '').trim().toUpperCase() === unit.id)
    const declaredPath = String(item?.file ?? '')
    const markerOk = markerHit(unit, declaredPath)
    if (item) {
      const declared = haystack.find((file) => samePath(file.path, declaredPath))
      const evidence = normalizeForMatch(String(item.evidence ?? ''))
      if (declared && evidence.length >= 3 && declared.text.includes(evidence)) continue
      // 有证据但文件对不上：再用痕迹兜一层（逻辑可能落在别的文件里）。
      if (markerOk) continue
      unsupported.push(unit)
      continue
    }
    // 没有 coverage：能靠痕迹自证就算过，否则才算缺失。
    if (markerOk) continue
    if (unit.markers.every((marker) => normalizeForMatch(marker).length < 4)) unverifiable.push(unit)
    else missing.push(unit)
  }

  return { missing, unsupported, unverifiable, brokenBindings }
}

/**
 * 找出「模板里用了、脚本里没定义」的标识符。
 *
 * 只做**高置信度**判定，宁漏不误报 —— 误报会让合格的导出被退回重做：
 *  - 只看 Vue SFC 的 `<template>` 与 JSX 里最常见的绑定位置
 *    （`v-if` / `v-for` 的集合、`{{ }}` 插值、`:prop` 绑定的裸标识符）；
 *  - 排除模板局部变量（`v-for` 声明的 item / index）、字面量、属性访问、
 *    脚本里定义过的（const / let / function / import / props 解构）；
 *  - 只对「大驼峰或复数名词」这类明显是状态的词报警，`$event`、`item` 之类不碰。
 */
export function findBrokenTemplateBindings(files: Array<{ path: string; content: string }>): string[] {
  const problems: string[] = []
  for (const file of files) {
    if (!/\.(vue|tsx|jsx)$/i.test(file.path)) continue
    const source = file.content
    const templateMatch = /<template>([\s\S]*?)<\/template>/i.exec(source)
    const script = templateMatch ? source.replace(templateMatch[0], '') : source
    if (!templateMatch && !/return\s*\(/.test(source)) continue
    const template = templateMatch ? templateMatch[1] : source

    // 脚本里声明过的一切标识符（宽松收集：宁可多认，避免误报）
    const declared = new Set<string>()
    const declPatterns = [
      /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)/g,
      /\bfunction\s+([A-Za-z_$][\w$]*)/g,
      /\bimport\s+([A-Za-z_$][\w$]*)/g,
      /\bimport\s*\{([^}]*)\}/g,
      /\b(?:const|let|var)\s*\{([^}]*)\}/g,
      /\b(?:const|let|var)\s*\[([^\]]*)\]/g,
    ]
    for (const pattern of declPatterns) {
      let match: RegExpExecArray | null
      while ((match = pattern.exec(script))) {
        for (const piece of match[1].split(',')) {
          const name = piece.split(':').pop()?.trim().replace(/^\.\.\./, '')
          if (name && /^[A-Za-z_$][\w$]*$/.test(name)) declared.add(name)
        }
      }
    }

    // 模板局部变量：v-for / slot-scope 里声明的名字
    const locals = new Set<string>(['$event', '$slots', '$attrs', '$props', '$refs', 'event', 'props'])
    const forPattern = /\bv-for\s*=\s*"\s*\(?([^)"]*?)\)?\s+(?:in|of)\s/g
    let forMatch: RegExpExecArray | null
    while ((forMatch = forPattern.exec(template))) {
      for (const piece of forMatch[1].split(',')) {
        const name = piece.trim()
        if (/^[A-Za-z_$][\w$]*$/.test(name)) locals.add(name)
      }
    }

    // 收集模板里「被当成状态用」的标识符
    const used = new Set<string>()
    const collect = (expression: string) => {
      // 去掉字符串字面量与数字，避免把文案当标识符
      const cleaned = expression.replace(/(['"`])(?:\\.|(?!\1)[^\\])*\1/g, ' ').replace(/\b\d+(\.\d+)?\b/g, ' ')
      const identifiers = cleaned.match(/(?<![.\w$])[A-Za-z_$][\w$]*/g) ?? []
      for (const name of identifiers) used.add(name)
    }
    const bindings = [
      /\bv-(?:if|else-if|show|for|model)(?:\.[\w.]+)?\s*=\s*"([^"]*)"/g,
      /\b:[\w.-]+\s*=\s*"([^"]*)"/g,
      /\{\{([\s\S]*?)\}\}/g,
      /\b(?:v-text|v-html)\s*=\s*"([^"]*)"/g,
    ]
    for (const pattern of bindings) {
      let match: RegExpExecArray | null
      while ((match = pattern.exec(template))) {
        // v-for 的右边是集合，左边是局部变量：只收集 `in` 之后的部分
        const expr = /\bin\b|\bof\b/.test(match[1])
          ? match[1].split(/\bin\b|\bof\b/).slice(1).join(' ')
          : match[1]
        collect(expr)
      }
    }

    const keywords = new Set([
      'true', 'false', 'null', 'undefined', 'this', 'new', 'typeof', 'in', 'of', 'instanceof',
      'if', 'else', 'return', 'function', 'await', 'async', 'const', 'let', 'var', 'void',
      'String', 'Number', 'Boolean', 'Object', 'Array', 'JSON', 'Math', 'Date', 'console',
      'window', 'document', 'localStorage', 'setTimeout', 'parseInt', 'parseFloat', 'encodeURIComponent',
    ])
    const missing = [...used].filter((name) => {
      if (locals.has(name) || declared.has(name) || keywords.has(name)) return false
      // 只看「像状态」的词：首字母小写且长度 >= 3，或全大写常量
      if (name.length < 3) return false
      return /^[a-z][A-Za-z0-9]*$/.test(name) && !/^[a-z]$/.test(name)
    })
    if (missing.length) problems.push(`${file.path}: ${missing.slice(0, 6).join(', ')}`)
  }
  return problems
}
