/**
 * `{{@变量}}` 插值的**共享层**单测（不启浏览器，跑得快）。
 *
 * 三个实现必须完全一致，否则会出现「编辑器里对、产物里错」或「主进程里错」：
 *  1. `shared/lowcode/request.ts`        —— 编辑器 / 主进程 / 试跑共用；
 *  2. `dynamic-runtime.ts` 的 interpolate —— 产物（String.raw 里的 ES5，不能 import）；
 *  3. `useLowCodePage.fetchInBrowser`     —— 浏览器预览兜底（复用第 1 个）。
 *
 * 这里只验第 1 个（另外两个由 lowcode-verify-block-var-ifx.mjs 在真实浏览器里验）。
 * 重点不是「能取到值」，而是那几条**不该生效**的边界：
 *  - `{{@x}}` 不回落基座；
 *  - `{{x}}` 不回落模块变量；
 *  - 跨模块同名互不影响（靠调用键带 blockId）。
 *
 * 用法：node scripts/lowcode-verify-block-var-unit.mjs
 */
import path from 'node:path'
import { createJiti } from 'jiti'

const jiti = createJiti(import.meta.url, {
  interopDefault: true,
  alias: { '@shared': path.resolve('shared'), '@': path.resolve('src') },
})
const {
  interpolateValue,
  blockVarRefsOf,
  hasBlockVarRefs,
  callKeyOf,
  buildHttpCall,
} = await jiti.import('../shared/lowcode/request.ts')

const results = []
const eq = (name, actual, expected) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  results.push({ ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `  → 实际=${JSON.stringify(actual)} 期望=${JSON.stringify(expected)}`}`)
}

const base = { title: '基座标题', id: 'BASE', nested: { deep: 'DEEP' } }
const vars = { title: '模块标题', id: 'BLOCK', rows: [{ id: 'R1' }] }

/* ── 基本取值 ──────────────────────────────────────────────── */
eq('{{title}} 读基座', interpolateValue('{{title}}', base, vars), '基座标题')
eq('{{@title}} 读本模块', interpolateValue('{{@title}}', base, vars), '模块标题')
eq('{{@title}} 与 {{title}} 在同一条里各取各的',
  interpolateValue('{{title}}/{{@title}}', base, vars), '基座标题/模块标题')

/* ── 路径 ──────────────────────────────────────────────────── */
eq('{{@rows.0.id}} 走数组下标',
  interpolateValue('{{@rows.0.id}}', base, vars), 'R1')
eq('{{nested.deep}} 基座深层路径',
  interpolateValue('{{nested.deep}}', base, vars), 'DEEP')

/* ── 关键边界：互不兜底 ─────────────────────────────────────── */
eq('基座有、模块没有 → {{@id}} 为空串（不回落基座）',
  interpolateValue('{{@nonexistent}}', base, vars), '')
eq('模块有、基座没有 → {{id}} 按基座查（有值）',
  interpolateValue('{{id}}', vars, vars), 'BLOCK')
eq('基座没有该 key 时 {{x}} 是空串，不读模块变量',
  interpolateValue('{{onlyInBlock}}', { ...base }, { onlyInBlock: 'ONLY-BLOCK' }), '')
eq('模块命名空间整体缺失时 {{@x}} 是空串而不是抛错',
  interpolateValue('{{@x}}', base, undefined), '')
eq('{{@}} 空名字按取不到处理',
  interpolateValue('{{@}}', base, vars), '')

/* ── 对象序列化（与既有 {{{{x}}}} 行为一致）──────────────────── */
eq('{{@rows}} 对象序列化成 JSON',
  interpolateValue('{{@rows}}', base, vars), '[{"id":"R1"}]')

/* ── 内置变量不受影响 ──────────────────────────────────────── */
eq('$now 仍然可用（不受 @ 改动影响）',
  typeof interpolateValue('{{$now}}', base, vars), 'string')
eq('$timestamp 仍然是纯数字串',
  /^\d+$/.test(interpolateValue('{{$timestamp}}', base, vars)), true)

/* ── 引用摘取 ──────────────────────────────────────────────── */
eq('blockVarRefsOf 摘出名字（去重、保持顺序）',
  blockVarRefsOf('a={{@rows}} b={{@id}} c={{@rows}}'), ['rows', 'id'])
eq('blockVarRefsOf 保留路径写法',
  blockVarRefsOf('{{@rows.0.id}}'), ['rows.0.id'])
eq('blockVarRefsOf 对普通 {{x}} 返回空', blockVarRefsOf('{{title}}'), [])
eq('blockVarRefsOf 对空输入返回空', blockVarRefsOf(''), [])
eq('hasBlockVarRefs：query 里的 @ 引用',
  hasBlockVarRefs({ query: [{ key: 'id', value: '{{@rows}}' }] }), true)
eq('hasBlockVarRefs：body 里的 @ 引用',
  hasBlockVarRefs({ body: '{"id":"{{@rows}}"}' }), true)
eq('hasBlockVarRefs：只有基座插值时为 false',
  hasBlockVarRefs({ query: [{ key: 'id', value: '{{title}}' }] }), false)
eq('hasBlockVarRefs：空覆盖为 false', hasBlockVarRefs(null), false)

/* ── 缓存键 ────────────────────────────────────────────────── */
const req = { query: [{ key: 'id', value: '{{@rowId}}' }] }
const k1 = callKeyOf('src', req, 'block1')
const k2 = callKeyOf('src', req, 'block2')
eq('同样文字、不同模块 → 调用键不同', k1 !== k2, true)
eq('同样文字、同模块 → 调用键相同', callKeyOf('src', req, 'block1') === k1, true)
eq('不带 @ 的覆盖 → 键与 blockId 无关',
  callKeyOf('src', { query: [{ key: 'id', value: '{{title}}' }] }, 'block1')
  === callKeyOf('src', { query: [{ key: 'id', value: '{{title}}' }] }, 'block2'), true)
eq('没有覆盖 → 键就是 sourceId（老页面行为不变）',
  callKeyOf('src', null, 'block1'), 'src')
eq('键里带的是 blockId 而不是变量值（编译期可算）',
  k1.indexOf('block1') >= 0 && k1.indexOf('rowId') >= 0, true)

/* ── buildHttpCall 端到端 ──────────────────────────────────── */
const call = buildHttpCall(
  { method: 'GET', url: 'http://x/api?id={{@id}}&page=1' },
  {
    query: [{ key: 'q', value: '{{@title}}' }],
    headers: [{ key: 'x-token', value: '{{@id}}' }],
  },
  base,
  vars,
)
/** `buildHttpCall` 的返回只有 url / method / headers / body —— query 已经并进 url 了 */
eq('URL 里的 {{@id}} 用的是模块值', call.url.indexOf('BLOCK') >= 0, true)
eq('地址里原本的 {{@id}} 被替换掉（不留基座值）', call.url.indexOf('BASE') < 0, true)
eq('query 覆盖项被插值后进了 url',
  decodeURIComponent(call.url).indexOf('q=模块标题') >= 0, true)
eq('headers 里的 {{@id}} 被插值', call.headers['x-token'], 'BLOCK')
eq('未覆盖的地址参数原样保留（page=1）', call.url.indexOf('page=1') >= 0, true)

/* 不传 blockVars 时 {{@x}} 必须是空串（初始化动作 / 试跑那一档） */
const noVars = buildHttpCall(
  { method: 'GET', url: 'http://x/api' },
  { query: [{ key: 'id', value: '{{@id}}' }] },
  base,
)
eq('不给 blockVars 时 {{@id}} 是空串（页面级调用）',
  decodeURIComponent(noVars.url).indexOf('id=') >= 0
  && decodeURIComponent(noVars.url).indexOf('id=BLOCK') < 0, true)

const pass = results.filter((r) => r.ok).length
console.log(`\n${pass}/${results.length} 通过`)
process.exit(pass === results.length ? 0 : 1)
