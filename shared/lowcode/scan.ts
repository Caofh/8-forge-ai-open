/**
 * 代码里的总线调用扫描（**静态**，不执行代码）。
 *
 * 为什么需要「静态」这一份：总线的两个典型故障在运行时的表现完全一样 ——
 * 「事件没反应」。但原因分得很清：
 *
 *   A. emit 的名字打错了 / 没人监听   → 发射了 0 个监听器
 *   B. 监听器注册了，但里面写错了     → 发射了 ≥1 个监听器，只是没效果
 *   C. ctx.on 写在事件里，点一次多一个 → 第一次对、第二次翻倍
 *
 * B / C 运行时能看出来（命中数、监听器条数），但 **A 需要知道「用户本来想
 * 监听什么名字」** —— 运行时的清单只能告诉你「现在谁在听」，不能告诉你
 * 「代码里有没有人打算听这个名字」。所以这里把代码里的字面量名字扫出来，
 * 与运行时清单交叉比对：
 *
 *   emitNames - (listenNames ∪ 运行时监听) = 「发射了但没人听」→ 一定是名字打错
 *
 * ── 为什么用扫描而不是解析器 ──────────────────────────────────────────
 * 这些名字在用户代码里几乎总是字面量（`ctx.emit('row-picked', row)`），
 * 而动态拼出来的名字（`ctx.emit('row-' + id)`）静态本来就不可知，
 * 扫不到时这里**不报错、只是不计入**。引入一个 JS 解析器只为这件事，
 * 会让产物构建体积和依赖都变重，收益不成比例。
 *
 * ── 误报的代价很高 ────────────────────────────────────────────────────
 * 这套检查的价值全在「用户愿意相信它」。一旦它在不该报警的地方报警，
 * 用户就会学会无视整块告警，等于没做。所以扫描要同时躲开三类假命中：
 *
 *  1. **注释里的示例**（默认事件代码的注释里就写着 `ctx.emit()`）；
 *  2. **字符串里的文案**（`ctx.toast('用 ctx.emit("x") 广播')`）；
 *  3. **拼接出来的名字**（`ctx.emit('row-' + id)` 不是字面量，不当成 `row-`）。
 *
 * 三者分别由「剥注释 + 字符串区间掩码 + 要求右括号紧跟」处理，见 scanBusCalls。
 */

import type { LowCodeBlockInstance, LowCodePage } from './types'

/** 一次扫描的结果：代码里出现的字面量事件名 */
export interface LowCodeBusScan {
  /** `ctx.emit('x')` 里出现过的名字（按出现顺序去重） */
  emits: string[]
  /** `ctx.on / ctx.once / ctx.off` 里出现过的名字 */
  listens: string[]
  /**
   * 有没有**注册监听**的调用（`ctx.on` / `ctx.once`）。
   *
   * 与 `listens` 分开是因为两边回答的问题不同：
   *  - `listens` 是「想听哪些名字」（可能为空但确实调了 on）；
   *  - 这个布尔是「有没有在监听」——事件里出现它就是「点一次多一个」的风险来源，
   *    哪怕名字是动态拼的、扫不出字面量。
   */
  hasRegister: boolean
  /** 有没有取消监听的调用（`ctx.off`）—— 用来判断用户是否已经意识到要对冲 */
  hasOff: boolean
}

/**
 * 分析一段代码：剥注释 + 记下字符串字面量的区间。
 *
 * 两件事必须一起做，因为后面的判定要同时用到：
 *  - 剥注释：避免把示例代码当成真的调用；
 *  - 字符串区间：避免把文案里的 `ctx.emit("x")` 当成真的调用
 *    （注释剥完之后它仍然是一段普通字符，正则照样会命中）。
 *
 * `clean` 的长度与原文一致（注释字符换成空格），所以两者的下标可以直接对齐 ——
 * 这样「这个匹配落在字符串里吗」可以直接用区间判断。
 */
function analyze(code: string): { clean: string; stringRanges: Array<[number, number]> } {
  const text = String(code ?? '')
  const chars = text.split('')
  const stringRanges: Array<[number, number]> = []
  let index = 0

  const blank = (from: number, to: number) => {
    for (let i = from; i < to; i += 1) {
      /* 保留换行，行号才对得上（报错定位用） */
      if (chars[i] !== '\n') chars[i] = ' '
    }
  }

  while (index < text.length) {
    const char = text[index]
    const next = text[index + 1]

    if (char === '/' && next === '/') {
      const start = index
      while (index < text.length && text[index] !== '\n') index += 1
      blank(start, index)
      continue
    }
    if (char === '/' && next === '*') {
      const start = index
      index += 2
      while (index < text.length && !(text[index] === '*' && text[index + 1] === '/')) index += 1
      index = Math.min(index + 2, text.length)
      blank(start, index)
      continue
    }
    if (char === '"' || char === "'" || char === '`') {
      const quote = char
      const start = index
      index += 1
      while (index < text.length) {
        const inner = text[index]
        /* 反斜杠转义：`\'` 不能当成字符串结束 */
        if (inner === '\\') {
          index += 2
          continue
        }
        index += 1
        if (inner === quote) break
      }
      stringRanges.push([start, index])
      continue
    }
    index += 1
  }

  return { clean: chars.join(''), stringRanges }
}

/**
 * 剥掉 JS 代码里的注释，保留字符串字面量。
 *
 * 只处理 `//` 与 `/* *\/` 两种。刻意不做完整词法分析：
 * 目标是「别把注释里的示例当成真代码」，而不是精确解析。
 * 字符串里的 `//`（如 URL）必须保住，所以遇到引号要整体跳过。
 */
export function stripCodeComments(code: string): string {
  return analyze(code).clean
}

/** 某个下标是否落在字符串字面量里（含引号本身） */
function insideString(ranges: Array<[number, number]>, position: number): boolean {
  for (const [start, end] of ranges) {
    if (position >= start && position < end) return true
  }
  return false
}

/**
 * 扫一段代码里的总线调用。
 *
 * 匹配的写法（都是文档里给出的那几种，用户不会自己发明别的）：
 *   ctx.emit('a')  ctx.on('a', fn)  ctx.once('a', fn)  ctx.off('a')
 *   window.__LC_BUS__.emit('a')      console 里那种
 *   this.emit(...) 之类不算 —— 那是别名对象，不是本框架的 ctx。
 *
 * 三道假命中过滤（顺序有意义，见文件头「误报的代价」）：
 *  1. `ctx` 这个词本身落在字符串里 → 是文案，不是代码；
 *  2. 名字后面必须是 `)` 或 `,` → 否则是拼接（`'row-' + id`），名字不可知；
 *  3. 名字为空 → 运行时也会被忽略，不算。
 */
export function scanBusCalls(code: string): LowCodeBusScan {
  const { clean, stringRanges } = analyze(code)
  const emits: string[] = []
  const listens: string[] = []

  /**
   * 收进清单。空名字丢掉（`ctx.emit('')` 运行时本来就会被忽略）；
   * 但 **`'*'` 必须留在监听清单里** —— 它是「监听一切」，
   * deadEmitNames 靠它直接判定「不可能没人听」，丢了这个标记就会全量误报。
   */
  const push = (list: string[], name: string) => {
    const value = name.trim()
    if (!value) return
    if (!list.includes(value)) list.push(value)
  }

  /**
   * 名字后面紧跟的「有用字符」是不是右括号 / 逗号。
   *
   * 拼接（`'row-' + id`）与变量（`'row-' + suffix`）都过不了这一关，
   * 于是动态名字被安静地跳过 —— 这正是想要的：静态不可知的事情不猜。
   */
  const looksLiteral = (endIndex: number): boolean => {
    let cursor = endIndex
    while (cursor < clean.length && /\s/.test(clean[cursor])) cursor += 1
    const next = clean[cursor]
    return next === ')' || next === ','
  }

  /**
   * 逐个 exec 收集第 2 个捕获组（名字）；/g 正则必须在同一实例上连续 exec。
   * `ctxPos` 用 indexOf 反查：正则前缀允许一个非标识符字符，下标不能直接换算。
   */
  const collect = (pattern: RegExp, list: string[], ctxToken: string) => {
    pattern.lastIndex = 0
    let match: RegExpExecArray | null = pattern.exec(clean)
    while (match) {
      const ctxPos = clean.indexOf(ctxToken, match.index)
      const ok = ctxPos >= 0
        && !insideString(stringRanges, ctxPos)
        && looksLiteral(match.index + match[0].length)
      if (ok) push(list, match[2])
      match = pattern.exec(clean)
    }
  }

  /**
   * 允许 `ctx` 前有 `window.` 之类前缀，也允许中间有空白 / 换行
   * （`ctx\n  .emit('x')` 这种格式化很常见）。
   */
  const emitPattern = /(?:^|[^A-Za-z0-9_$])ctx\s*\.\s*emit\s*\(\s*(['"`])((?:[^\\]|\\.)*?)\1/g
  const listenPattern = /(?:^|[^A-Za-z0-9_$])ctx\s*\.\s*(?:on|once)\s*\(\s*(['"`])((?:[^\\]|\\.)*?)\1/g
  const offPattern = /(?:^|[^A-Za-z0-9_$])ctx\s*\.\s*off\s*\(\s*(['"`])((?:[^\\]|\\.)*?)\1/g
  const busEmitPattern = /__LC_BUS__\s*\.\s*emit\s*\(\s*(['"`])((?:[^\\]|\\.)*?)\1/g

  collect(emitPattern, emits, 'ctx')
  collect(listenPattern, listens, 'ctx')
  /* ctx.off 不算「注册」，但要记名单：它说明用户打算取消这个事件的监听 */
  collect(offPattern, listens, 'ctx')
  /* 控制台里的 window.__LC_BUS__.emit('x') 也算一次发射 */
  collect(busEmitPattern, emits, '__LC_BUS__')

  return {
    emits,
    listens,
    /* 注册判定同样要躲开字符串：`ctx.toast('ctx.on("x")')` 不是真的注册 */
    hasRegister: /(?:^|[^A-Za-z0-9_$])ctx\s*\.\s*(?:on|once)\s*\(/.test(
      maskStrings(clean, stringRanges),
    ),
    hasOff: /(?:^|[^A-Za-z0-9_$])ctx\s*\.\s*off\s*\(/.test(maskStrings(clean, stringRanges)),
  }
}

/** 把字符串字面量的内容换成空格，供「是否存在某个调用」这类布尔判定使用 */
function maskStrings(clean: string, ranges: Array<[number, number]>): string {
  if (!ranges.length) return clean
  const chars = clean.split('')
  for (const [start, end] of ranges) {
    for (let i = start; i < end; i += 1) {
      if (chars[i] !== '\n') chars[i] = ' '
    }
  }
  return chars.join('')
}

/** 一段「代码 + 出处」：静态检查要能回答「哪个模块/哪条事件里的代码」 */
export interface LowCodeCodeUnit {
  /** 出处标识：page / block.id / block.id#event.id */
  id: string
  /** 人话标签（面板展示用）：page / 标题 / 标题 · 点击 */
  label: string
  /** 属于哪个模块（页面级为 null） */
  blockId: string | null
  /** 代码种类：初始化代码还是事件（决定「在事件里 ctx.on」要不要告警） */
  kind: 'init' | 'event'
  code: string
}

/** 把一页里所有会跑的代码摊平成清单（页面代码 + 各模块代码 + 各事件代码） */
export function codeUnitsOf(page: LowCodePage | null | undefined): LowCodeCodeUnit[] {
  const units: LowCodeCodeUnit[] = []
  if (!page) return units
  const pageCode = typeof page.initCode === 'string' ? page.initCode : ''
  if (pageCode.trim()) {
    units.push({ id: 'page', label: 'page', blockId: null, kind: 'init', code: pageCode })
  }
  for (const block of page.blocks ?? []) {
    const title = block.title || block.protocolId
    const init = typeof block.initCode === 'string' ? block.initCode : ''
    if (init.trim()) {
      units.push({ id: block.id, label: title, blockId: block.id, kind: 'init', code: init })
    }
    for (const event of block.events ?? []) {
      if (!event.code?.trim()) continue
      units.push({
        id: `${block.id}#${event.id}`,
        label: `${title} · ${event.trigger === 'hover' ? 'hover' : '点击'}`,
        blockId: block.id,
        kind: 'event',
        code: event.code,
      })
    }
  }
  return units
}

/**
 * 事件代码里注册监听的清单（风险项）。
 *
 * 这是本轮最该被看见的一条：`ctx.on` 写在**事件**里，每触发一次就多注册一个监听器。
 * 症状是「第一次点对、第二次效果翻倍」，而代码看起来完全正常 —— 用户几乎不可能
 * 自己想到这一层。所以面板要指名道姓地说出「哪条事件、注册了哪个名字」。
 */
export interface LowCodeEventOnRisk {
  blockId: string
  eventId: string
  /** 事件人话标签 */
  label: string
  /** 注册监听的那个事件名（动态名字为空数组） */
  names: string[]
  /** 有没有配 ctx.off 对冲 */
  hasOff: boolean
}

export function eventOnRisks(page: LowCodePage | null | undefined): LowCodeEventOnRisk[] {
  const risks: LowCodeEventOnRisk[] = []
  for (const block of page?.blocks ?? []) {
    const title = block.title || block.protocolId
    for (const event of block.events ?? []) {
      const scan = scanBusCalls(event.code ?? '')
      if (!scan.hasRegister) continue
      risks.push({
        blockId: block.id,
        eventId: event.id,
        label: `${title} · ${event.trigger === 'hover' ? 'hover' : '点击'}`,
        names: scan.listens,
        hasOff: scan.hasOff,
      })
    }
  }
  return risks
}

/**
 * 「发射了但没人听」的名字。
 *
 * 判定用的是三份来源的并集，缺任何一份都会误报：
 *  1. 代码里静态写了 `ctx.on('x')` 的地方（含写在没跑到的分支里的）；
 *  2. 运行时实际注册上的监听（`bus.all()`）—— 覆盖动态名字、覆盖 for 循环注册；
 *  3. `'*'` 通配监听：只要有人监听一切，任何 emit 都有接收方。
 *
 * 返回的每一项都带「谁在发射」：名字打错时用户要改的是发射处，
 * 而不是监听处（他一般都是先写 emit 再去别处挂 on，然后忘了改哪边）。
 *
 * `blockIds` 是给模块面板用的**精确**归属：不能按备注名筛，
 * 一是备注名可以重复（两个模块都叫「标题」），
 * 二是事件标签是「备注名 · 点击」，与备注名本身并不相等。
 */
export interface LowCodeDeadEmit {
  name: string
  /** 发射它的出处（人话标签，可能多处） */
  from: string[]
  /** 发射它的出处（模块 id，页面级为 null） */
  blockIds: Array<string | null>
}

export function deadEmitNames(
  page: LowCodePage | null | undefined,
  runtimeListeners: Record<string, string[]> = {},
): LowCodeDeadEmit[] {
  const units = codeUnitsOf(page)
  const scanned = units.map((unit) => ({ unit, scan: scanBusCalls(unit.code) }))
  const staticListen = new Set<string>()
  let wildcard = false

  for (const { scan } of scanned) {
    for (const name of scan.listens) {
      if (name === '*') wildcard = true
      staticListen.add(name)
    }
  }
  for (const names of Object.values(runtimeListeners)) {
    for (const name of names) {
      if (name === '*') wildcard = true
      staticListen.add(name)
    }
  }
  if (wildcard) return []

  const found = new Map<string, LowCodeDeadEmit>()
  for (const { unit, scan } of scanned) {
    for (const name of scan.emits) {
      if (staticListen.has(name)) continue
      const item = found.get(name) ?? { name, from: [], blockIds: [] }
      if (!item.from.includes(unit.label)) item.from.push(unit.label)
      if (!item.blockIds.includes(unit.blockId)) item.blockIds.push(unit.blockId)
      found.set(name, item)
    }
  }
  return [...found.values()]
}

/**
 * 某个模块自己的「发射 / 监听」静态清单 —— 面板在模块里展示用。
 *
 * 分开给（而不是复用 deadEmitNames）是因为模块面板要的是**全部**名字，
 * 包括已经有人听的那些：用户看着 `ctx.emit('row-picked')` 想知道
 * 「这个有人接吗」，答案可能是「有，在页面那行」。
 */
export function blockBusNames(block: LowCodeBlockInstance | null | undefined): {
  emits: string[]
  listens: string[]
  /** 事件代码里注册了监听（有累积风险） */
  eventRegisters: number
} {
  if (!block) return { emits: [], listens: [], eventRegisters: 0 }
  const emits: string[] = []
  const listens: string[] = []
  let eventRegisters = 0

  const take = (code: string) => {
    const scan = scanBusCalls(code)
    for (const name of scan.emits) if (!emits.includes(name)) emits.push(name)
    for (const name of scan.listens) if (!listens.includes(name)) listens.push(name)
    return scan
  }

  if (block.initCode?.trim()) take(block.initCode)
  for (const event of block.events ?? []) {
    if (!event.code?.trim()) continue
    const scan = take(event.code)
    if (scan.hasRegister) eventRegisters += 1
  }
  return { emits, listens, eventRegisters }
}
