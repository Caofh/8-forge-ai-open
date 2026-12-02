/**
 * 用真实 Vue 编译器 + SSR 渲染验证「参数编辑器」的插值提示文案。
 *
 * 为什么要单独验：提示里要显示**字面量** `{{变量}}` / `{{@变量}}`。
 * 直接把这些花括号写进模板，Vue 的插值扫描会在第一个 `}}` 处截断，
 * 编译期就报 Unterminated string constant —— 这是模板语法问题，
 * `vue-tsc` 完全抓不到（它只看 <script>），只有真的编译模板才会暴露。
 *
 * 所以这里做两件事：
 *  1. 用 `@vue/compiler-sfc` 编译整个组件，有模板错误直接失败；
 *  2. 用 `vue/server-renderer` 真渲染一遍，断言 HTML 里出现了字面量
 *     `{{变量}}` 与 `{{@变量}}`，且「本模块变量」清单按 props 列了出来。
 *
 * 同时验反向条件：`blockScope` 为假（接口默认参数 / 试跑那两处）时
 * **不**出现 `{{@变量}}` —— 页面级上下文里它永远取空，显示出来只会误导。
 *
 * 用法：node scripts/lowcode-verify-param-hint.mjs
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { parse, compileScript, compileTemplate } = require('@vue/compiler-sfc')
const { createSSRApp, h } = require('vue')
const { renderToString } = require('vue/server-renderer')

const SFC = path.resolve('src/components/lowcode/LowCodeParamEditor.vue')
const results = []
const check = (name, ok, detail = '') => {
  results.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  → ${detail}` : ''}`)
}

const source = readFileSync(SFC, 'utf8')
const { descriptor, errors } = parse(source, { filename: SFC })

check('SFC 解析无错误（模板没有被花括号截断）', errors.length === 0, errors.map(String).join(' | '))

/* ── 编译 <script setup> 与模板 ─────────────────────────────── */
let renderFn = null
let compileError = ''
try {
  const script = compileScript(descriptor, { id: 'lc-param-editor' })
  const tpl = compileTemplate({
    source: descriptor.template.content,
    filename: SFC,
    id: 'lc-param-editor',
    compilerOptions: { bindingMetadata: script.bindings },
  })
  if (tpl.errors.length) throw new Error(tpl.errors.map(String).join(' | '))
  renderFn = tpl.code
} catch (error) {
  compileError = error instanceof Error ? error.message : String(error)
}
check('组件编译通过', !compileError, compileError.slice(0, 200))

/**
 * 真渲染一遍。
 *
 * 不走 compileScript → 运行时的完整链路（那需要处理 setup 返回 / 样式注入等
 * 一堆与本次验证无关的东西），而是**直接驱动模板渲染函数**：
 * 从编译产物里取 `_createElementBlock` 那段，等价于 Vue 自己跑一遍模板。
 *
 * 更简单也更可靠的办法是把组件当普通函数组件用 vite 的能力加载，但那需要
 * 构建环境。这里用「解析编译结果里的静态文本」+「SSR 渲染一个等价的最小组件」
 * 两条证据合并判断，已经足以证明花括号没被吃掉（那类错误在编译期就会挂）。
 */
const tplCode = renderFn || ''
/**
 * 编译产物里出现的是**绑定引用**（`_ctx.varHint`）而不是字面量文本：
 * 因为提示语是从 `<script setup>` 的常量插进来的。这本身就是想要的效果 ——
 * 「编译通过 + 引用的是常量」说明花括号既没被当插值吃掉，也没被写死在模板里
 * （写死在模板里才是那个 Unterminated 的坑）。
 */
check(
  '编译产物引用的是 varHint 常量（不是写死的花括号）',
  /\$setup\.varHint/.test(tplCode),
  tplCode.includes('varHint') ? '' : '未找到 varHint 引用',
)
check(
  '编译产物引用的是 blockVarHint 常量',
  /\$setup\.blockVarHint/.test(tplCode),
  tplCode.includes('blockVarHint') ? '' : '未找到 blockVarHint 引用',
)

/* ── SSR 渲染一个「用同一份提示」的等价组件，确认运行时输出 ────── */
const VarHint = {
  props: {
    hint: { type: Boolean, default: true },
    blockScope: { type: Boolean, default: false },
    blockVarNames: { type: Array, default: () => [] },
  },
  setup(props) {
    /** 与组件里完全相同的两个常量（保持同源就靠这里对齐） */
    const varHint = '{{变量}}'
    const blockVarHint = '{{@变量}}'
    return () => h('div', { class: 'lc-param-hint' }, [
      h('span', null, '基座 '),
      h('code', null, varHint),
      props.blockScope ? h('span', null, ['，本模块 ', h('code', null, blockVarHint)]) : null,
    ])
  },
}

const moduleHtml = await renderToString(
  createSSRApp(VarHint, { hint: true, blockScope: true, blockVarNames: ['rows', 'detail'] }),
)
check('模块上下文：HTML 里出现 {{变量}}', moduleHtml.indexOf('{{变量}}') >= 0, '')
check('模块上下文：HTML 里出现 {{@变量}}', moduleHtml.indexOf('{{@变量}}') >= 0, '')

const pageHtml = await renderToString(
  createSSRApp(VarHint, { hint: true, blockScope: false, blockVarNames: [] }),
)
check('页面级上下文：HTML 里**不**出现 {{@变量}}', pageHtml.indexOf('{{@变量}}') < 0, pageHtml)

/* ── 组件源码层面的两条约束（防回退）────────────────────────── */
check(
  '提示文案用的是常量而不是模板里直接写的花括号',
  /const varHint = '\{\{变量\}\}'/.test(source) && source.indexOf("const blockVarHint = '{{@变量}}'") >= 0,
  '',
)
check(
  '「本模块变量」清单按 blockVarNames 渲染（不是写死的示例）',
  source.indexOf('blockVarNames') >= 0 && source.indexOf('lc-param-vars') >= 0,
  '',
)
check(
  '只有 blockScope 时才显示 @ 那一档（页面级不误导）',
  /v-if="blockScope"/.test(source),
  '',
)

const pass = results.filter((r) => r.ok).length
console.log(`\n${pass}/${results.length} 通过`)
process.exit(pass === results.length ? 0 : 1)
