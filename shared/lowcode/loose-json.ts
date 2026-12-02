/**
 * 「宽松 JSON」解析器：基座数据这类手写对象的专用解析。
 *
 * 为什么不能只用 `JSON.parse`：
 * 基座数据最后是**当成 JS 对象**用的 —— 它会被复制成运行时的 `base`，代码里
 * `ctx.get('titleMain')` / `page.titleMain` 直接取。用户很自然地写成
 *
 *   {
 *     titleMain: "gg",     ← key 不加引号
 *     text: '花擦',         ← 单引号
 *     a: 888,              ← 尾逗号
 *   }
 *
 * 这在浏览器里是**完全合法的 JS 对象字面量**（丢进 `new Function` 里 return 出来
 * 就是一个对象），但 `JSON.parse` 会一路报 `Expected double-quoted property name`。
 * 于是出现「明明是对的，点应用却报错」—— 限制的是写法，不是数据。
 *
 * 所以这里做一个「JSON 的宽松超集」解析：严格 JSON 一定通过，另外额外接受
 *  - 不加引号的 key（`a` / `titleMain` / `$row` / 中文 key）；
 *  - 单引号字符串；
 *  - 尾逗号（对象 / 数组）；
 *  - `//` 与 `/* *\/` 注释（调页面时最常见的临时停用一行）；
 *  - `undefined` / `NaN` / `Infinity`；
 *  - `\x` 这类非标准转义（按原字符留用）。
 *
 * 为什么不直接 `new Function('return (' + text + ')')`：
 * 那是 eval —— 文本里的 `{"a": (function(){ ... })()}` 会**真的执行**。基座数据
 * 可能来自 AI 生成、导入的页面包、别人给的示例，这种「打开就执行」不该发生在
 * 「我只是想改个字段」的地方。这里用逐字符的递归下降，纯字符串处理，不执行任何东西。
 *
 * 与 `JSON.parse` 一致的部分：解析失败返回 `{ ok: false, error }`，`error` 带
 * 「第 N 行第 M 列」，属性面板直接展示给用户（比原生那句英文位置提示好定位）。
 */

/** 解析结果：成功带值，失败带人话错误（含行列号） */
export type LooseJsonResult =
  | {
      ok: true
      value: unknown
      /**
       * 是否用了「超出严格 JSON」的写法。目前只用于让调用方决定要不要提一句
       * （面板自身不需要，保留给将来「保存时顺手规范化」这类需求）。
       */
      loose: boolean
    }
  | { ok: false; error: string }

class LooseJsonError extends Error {}

/** key / 裸值能不能从某个字符开始（含中文：用户会把 key 写成 `标题`） */
const IDENT_START = /[A-Za-z_$\u4e00-\u9fa5]/
/** 裸名字的后续字符（不允许 `-` / `.`，否则 `a-b` 会被读成一个 key） */
const IDENT_PART = /[A-Za-z0-9_$\u4e00-\u9fa5]/

/** 偏移量 → 行列号（从 1 开始），错误信息里给人看 */
function locate(text: string, pos: number): { line: number; column: number } {
  const before = text.slice(0, pos)
  const lineBreak = before.lastIndexOf('\n')
  return {
    line: before.split('\n').length,
    column: pos - lineBreak,
  }
}

/** 出错位置附近的一小段文本，方便在长文本里找到地方 */
function preview(text: string, pos: number): string {
  const snippet = text.slice(pos, pos + 24).replace(/\n/g, '⏎')
  return snippet.length >= 24 ? `${snippet}…` : snippet
}

class LooseParser {
  private pos = 0

  private loose = false

  constructor(private readonly text: string) {}

  parse(): { value: unknown; loose: boolean } {
    this.skipSpace()
    if (this.pos >= this.text.length) return { value: {}, loose: false }
    const value = this.parseValue()
    this.skipSpace()
    if (this.pos < this.text.length) {
      this.fail(`这里多出了内容：${preview(this.text, this.pos)}`)
    }
    return { value, loose: this.loose }
  }

  /* ------------------------------------------------------------ 基础 */

  private fail(reason: string): never {
    const { line, column } = locate(this.text, this.pos)
    throw new LooseJsonError(`第 ${line} 行第 ${column} 列：${reason}`)
  }

  /** 跳过空白与 `//` / `/* *\/` 注释 */
  private skipSpace(): void {
    for (;;) {
      const char = this.text[this.pos]
      if (char === undefined) return
      if (char === ' ' || char === '\t' || char === '\n' || char === '\r' || char === '\uFEFF') {
        this.pos += 1
        continue
      }
      if (char === '/' && this.text[this.pos + 1] === '/') {
        this.loose = true
        while (this.pos < this.text.length && this.text[this.pos] !== '\n') this.pos += 1
        continue
      }
      if (char === '/' && this.text[this.pos + 1] === '*') {
        this.loose = true
        const end = this.text.indexOf('*/', this.pos + 2)
        if (end < 0) this.fail('块注释没有闭合（缺少 */）')
        this.pos = end + 2
        continue
      }
      return
    }
  }

  /* ------------------------------------------------------------ 值 */

  private parseValue(): unknown {
    this.skipSpace()
    const char = this.text[this.pos]
    if (char === undefined) this.fail('这里还缺一个值')
    if (char === '{') return this.parseObject()
    if (char === '[') return this.parseArray()
    if (char === '"' || char === "'") return this.parseString(char)
    if (char === '-' || char === '+' || char === '.' || (char >= '0' && char <= '9')) {
      return this.parseNumber()
    }
    if (IDENT_START.test(char)) return this.parseKeyword()
    this.fail(`这里不认识这个字符「${char}」`)
  }

  /**
   * 数字：正负号、小数、指数，顺带 `0x` 十六进制（JS 字面量习惯）。
   * 用「从头匹配」而不是 sticky 正则：sticky 的 lastIndex 一改错就静默不匹配。
   */
  private parseNumber(): number {
    const rest = this.text.slice(this.pos)
    const match = /^[+-]?(?:0[xX][0-9a-fA-F]+|(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)/.exec(rest)
    if (!match) this.fail(`这里的数字写得不完整：${preview(this.text, this.pos)}`)
    const raw = match[0]
    const signed = raw.startsWith('+') ? raw.slice(1) : raw
    if (signed.startsWith('-')) this.loose = this.loose // 负号本身是合法 JSON，无需标记
    if (raw.startsWith('+')) this.loose = true
    if (/^0[xX]/.test(signed.replace(/^-/, ''))) this.loose = true
    this.pos += raw.length
    const value = Number(signed)
    if (Number.isNaN(value)) this.fail(`这里认不出这个数字：${raw}`)
    return value
  }

  /** `true` / `false` / `null` / `undefined` / `NaN` / `Infinity` */
  private parseKeyword(): unknown {
    const start = this.pos
    while (this.pos < this.text.length && IDENT_PART.test(this.text[this.pos])) this.pos += 1
    const token = this.text.slice(start, this.pos)
    switch (token) {
      case 'true':
        return true
      case 'false':
        return false
      case 'null':
        return null
      case 'undefined':
        this.loose = true
        return undefined
      case 'NaN':
        this.loose = true
        return Number.NaN
      case 'Infinity':
        this.loose = true
        return Number.POSITIVE_INFINITY
      default:
        this.pos = start
        this.fail(`这里认不出「${token}」（如果想当字符串用，请加引号）`)
    }
  }

  private parseString(quote: string): string {
    /* 单引号是「宽松」写法：JSON 只认双引号 */
    if (quote === "'") this.loose = true
    this.pos += 1
    let out = ''
    while (this.pos < this.text.length) {
      const char = this.text[this.pos]
      if (char === '\\') {
        const next = this.text[this.pos + 1]
        if (next === undefined) this.fail('字符串结尾的反斜杠后面什么都没有')
        if (next === 'u') {
          const hex = this.text.slice(this.pos + 2, this.pos + 6)
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) this.fail('\\u 后面要跟 4 位十六进制数字')
          out += String.fromCharCode(Number.parseInt(hex, 16))
          this.pos += 6
          continue
        }
        const escapes: Record<string, string> = {
          '"': '"',
          "'": "'",
          '\\': '\\',
          '/': '/',
          b: '\b',
          f: '\f',
          n: '\n',
          r: '\r',
          t: '\t',
          '0': '\0',
        }
        const mapped = escapes[next]
        if (mapped !== undefined) {
          out += mapped
        } else {
          /* `\x`、`\d` 这类非标准转义：按原字符留用，别把用户辛苦打的字吃掉 */
          this.loose = true
          out += next
        }
        this.pos += 2
        continue
      }
      if (char === quote) {
        this.pos += 1
        return out
      }
      if (char === '\n') this.fail('字符串里不能直接换行（换行要写成 \\n）')
      out += char
      this.pos += 1
    }
    this.fail('字符串没有闭合（缺少结尾的引号）')
  }

  private parseKey(): string {
    const char = this.text[this.pos]
    if (char === '"' || char === "'") return this.parseString(char)
    if (char === undefined) this.fail('对象没有闭合（缺少 }）')
    /* 不加引号的 key：`a` / `titleMain` / `标题` / `1`（数字 key 也放过） */
    if (IDENT_START.test(char) || (char >= '0' && char <= '9')) {
      this.loose = true
      const start = this.pos
      while (this.pos < this.text.length && IDENT_PART.test(this.text[this.pos])) this.pos += 1
      return this.text.slice(start, this.pos)
    }
    this.fail(`这里需要一个字段名（要么加引号，要么直接写名字），却遇到「${char}」`)
  }

  /* ------------------------------------------------------------ 容器 */

  private parseObject(): Record<string, unknown> {
    this.pos += 1 // {
    const out: Record<string, unknown> = {}
    this.skipSpace()
    if (this.text[this.pos] === '}') {
      this.pos += 1
      return out
    }
    for (;;) {
      this.skipSpace()
      /* 走到这里只可能是在逗号之后：`{...,}` 的尾逗号，放过但要标记 */
      if (this.text[this.pos] === '}') {
        this.loose = true
        this.pos += 1
        return out
      }
      const key = this.parseKey()
      this.skipSpace()
      if (this.text[this.pos] !== ':') this.fail(`「${key}」后面缺少冒号`)
      this.pos += 1
      const value = this.parseValue()
      /* 重复 key：后写的覆盖先写的（与 JS 一致），只是提示「你写了两遍」 */
      if (Object.prototype.hasOwnProperty.call(out, key)) this.loose = true
      out[key] = value
      this.skipSpace()
      const char = this.text[this.pos]
      if (char === ',') {
        this.pos += 1
        continue
      }
      if (char === '}') {
        this.pos += 1
        return out
      }
      if (char === undefined) this.fail('对象没有闭合（缺少 }）')
      this.fail(`「${key}」的值后面缺少逗号或 }`)
    }
  }

  private parseArray(): unknown[] {
    this.pos += 1 // [
    const out: unknown[] = []
    this.skipSpace()
    if (this.text[this.pos] === ']') {
      this.pos += 1
      return out
    }
    for (;;) {
      this.skipSpace()
      if (this.text[this.pos] === ']') {
        this.loose = true
        this.pos += 1
        return out
      }
      out.push(this.parseValue())
      this.skipSpace()
      const char = this.text[this.pos]
      if (char === ',') {
        this.pos += 1
        continue
      }
      if (char === ']') {
        this.pos += 1
        return out
      }
      if (char === undefined) this.fail('数组没有闭合（缺少 ]）')
      this.fail('数组元素后面缺少逗号或 ]')
    }
  }
}

/**
 * 解析一段「基座数据风格」的对象文本。
 *
 * 空文本返回 `{}`（与面板里「清空 = 没有基座数据」的语义一致）。
 * 失败时 `error` 已带行列号，可以直接丢进 toast / 面板里给用户看。
 */
export function parseLooseJson(text: string): LooseJsonResult {
  const source = String(text ?? '')
  if (!source.trim()) return { ok: true, value: {}, loose: false }
  try {
    const { value, loose } = new LooseParser(source).parse()
    return { ok: true, value, loose }
  } catch (error) {
    if (error instanceof LooseJsonError) return { ok: false, error: error.message }
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

/**
 * 解析结果能不能当基座用（对象，或数组 —— 数组沿用原来的行为，不新增拦阻）。
 *
 * 只挡住数字 / 字符串 / 布尔 / null 这类「肯定写错了」的顶层值：运行时会
 * `for (var k in base)` 拿它铺一层，字符串与数字会铺出下标或空，后面所有绑定
 * 都取不到值，而面板上只会显示「可用基座字段：空」—— 这种静默失败比直接
 * 说一句难查得多。
 */
export function isBaseDataValue(value: unknown): value is Record<string, unknown> | unknown[] {
  return typeof value === 'object' && value !== null
}
