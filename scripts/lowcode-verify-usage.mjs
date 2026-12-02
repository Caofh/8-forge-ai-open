/**
 * 验证「只请求真正用得到的数据源」。
 *
 * 场景来自真实工单：页面在「页面设置 → 数据源」里配了三个接口，
 * 但只有一个列表模块绑定到「接口3」。打开预览后，DevTools 的 Network 里
 * 三个接口全都发出了请求（接口1 dummyjson、接口2 getAppTypesList、
 * 接口3 getArticleList），用户问「应该只请求我已经应用的接口」。
 *
 * 根因：`buildRuntimePayload` 把 `page.dataSources` 全量下发给了运行时，
 * `resolveAll` 也按全量逐个请求。
 *
 * 这里跑仓库的真实实现（jiti 直载 TS），加上一个真实 HTTP 计数服务，
 * 从「产物 HTML 里带了哪些数据源」和「浏览器真的发了几个请求」两层验证。
 *
 * 用法：node scripts/lowcode-verify-usage.mjs
 */
import { createServer } from 'node:http'
import path from 'node:path'
import { createJiti } from 'jiti'

const jiti = createJiti(import.meta.url, {
  interopDefault: true,
  alias: {
    '@shared': path.resolve('shared'),
    '@': path.resolve('src'),
  },
})

const utils = await jiti.import('../shared/lowcode/utils.ts')
const { buildRuntimePayload } = await jiti.import('../src/components/lowcode/dynamic-runtime.ts')
const { BUILTIN_PROTOCOLS } = await jiti.import('../shared/lowcode/builtin-protocols.ts')

let pass = 0
let fail = 0

function check(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (ok) {
    pass += 1
    console.log(`PASS  ${name}`)
  } else {
    fail += 1
    console.log(`FAIL  ${name}`)
    console.log(`      实际 = ${JSON.stringify(actual)}`)
    console.log(`      期望 = ${JSON.stringify(expected)}`)
  }
}

const style = {
  width: 'full',
  align: 'left',
  marginTop: 0,
  padding: 0,
  background: 'transparent',
  radius: 12,
  border: false,
}

const lit = (value) => ({ kind: 'literal', value })
const bind = (sourceId, p = '', global) => {
  const entry = { kind: 'binding', sourceId, path: p }
  if (global) entry.global = global
  return entry
}

/**
 * 复刻用户那张页面的结构：三个接口，只有接口3 被列表绑定。
 * 接口1 / 接口2 是「先配了但还没接线」的草稿。
 */
function makePage(overrides = {}) {
  return {
    id: 'p-usage',
    name: '未命名页面',
    description: '',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    style: { background: '#faf9f6', padding: 32, gap: 16, maxWidth: 960 },
    baseData: {},
    initActions: [],
    dataSources: [
      {
        id: 'src-1',
        name: '接口1',
        kind: 'http',
        method: 'GET',
        url: 'https://dummyjson.com/products?limit=4',
        headers: {},
        path: '',
        refreshInterval: 0,
      },
      {
        id: 'src-2',
        name: '接口2',
        kind: 'http',
        method: 'GET',
        url: 'https://example.com/appTypes?test=1',
        headers: {},
        path: '',
        refreshInterval: 0,
      },
      {
        id: 'src-3',
        name: '接口3',
        kind: 'http',
        method: 'GET',
        url: 'https://example.com/articles?limit=20',
        headers: {},
        path: '',
        refreshInterval: 0,
      },
    ],
    blocks: [
      {
        id: 'blk-list',
        protocolId: 'builtin.list',
        title: '列表',
        props: {
          title: lit('数据列表'),
          items: bind('src-3', ''),
          dense: lit(false),
          showIndex: lit(true),
        },
        style,
        dataMode: 'dynamic',
        visible: true,
      },
    ],
    ...overrides,
  }
}

const page = makePage()

console.log('===== usedSourceIds：谁算「用得到」 =====')
check('只绑定接口3 → 只算接口3', [...utils.usedSourceIds(page)], ['src-3'])
check('未使用的有接口1 / 接口2', [...utils.unusedSourceIds(page)].sort(), ['src-1', 'src-2'])
check('模块用到的源 = [src-3]', utils.blockSourceIds(page.blocks[0]), ['src-3'])

console.log('\n===== 全局变量也算使用关系 =====')
/**
 * 注意：这里只换掉 `title` 的绑定，`items` 仍然指向接口3 ——
 * 所以「用得到」的是接口1（变量）+ 接口3（列表数据），两条都必须请求。
 * 变量本身不渲染内容，但事件里读它就必须有数据。
 */
const withVar = makePage({
  blocks: [
    {
      ...page.blocks[0],
      props: {
        ...page.blocks[0].props,
        title: bind('src-1', 'data', 'posts'),
      },
    },
  ],
})
check(
  '变量指向接口1 → 接口1 与接口3 都算使用',
  [...utils.usedSourceIds(withVar)].sort(),
  ['src-1', 'src-3'],
)

console.log('\n===== 初始化动作引用也算 =====')
const withInit = makePage({
  initActions: [{ id: 'init-1', key: 'apps', sourceId: 'src-2', path: 'data' }],
})
check('初始化动作引用接口2 → 也算使用', [...utils.usedSourceIds(withInit)].sort(), ['src-2', 'src-3'])

console.log('\n===== 产物载荷里只带用得到的接口 =====')
const payload = buildRuntimePayload(page, BUILTIN_PROTOCOLS)
check('载荷 dataSources 只有接口3', payload.dataSources.map((s) => s.name), ['接口3'])
check('载荷确实只带了一条', payload.dataSources.length, 1)

const payloadVar = buildRuntimePayload(withVar, BUILTIN_PROTOCOLS)
check(
  '带变量时载荷含接口1 与接口3',
  payloadVar.dataSources.map((s) => s.name).sort(),
  ['接口1', '接口3'],
)

console.log('\n===== 基座源一律保留（内存取值，不发请求） =====')
/**
 * 基座源即使没有模块直接引用，也要留在载荷里：
 * 它是内存求值，不会产生请求，所以没有「省掉」的收益；
 * 而初始化动作常常引用一个「模块并不直接绑定」的基座源来做中转，
 * 剔掉它就会让注入拿到空值。
 */
const baseOnly = makePage({
  dataSources: [
    ...page.dataSources,
    { id: 'src-base', name: '基座A', kind: 'base', path: '' },
  ],
  baseData: { raw: 1 },
  initActions: [{ id: 'init-b', key: 'via', sourceId: 'src-base', path: '' }],
})
const basePayload = buildRuntimePayload(baseOnly, BUILTIN_PROTOCOLS)
check(
  '未接线的基座源仍在载荷里',
  basePayload.dataSources.map((s) => s.name).sort(),
  ['基座A', '接口3'],
)

console.log('\n===== 真实请求计数：三个接口只打一个 =====')

/** 起一个计数服务，三个路径各自计数（模拟用户的三个接口） */
const hits = { '/api/1': 0, '/api/2': 0, '/api/3': 0 }
const server = createServer((req, res) => {
  const url = (req.url || '').split('?')[0]
  if (hits[url] !== undefined) hits[url] += 1
  res.writeHead(200, {
    'content-type': 'application/json',
    'access-control-allow-origin': '*',
  })
  res.end(JSON.stringify({ code: 200, data: [{ type_name: `来自${url}`, status: 'A' }] }))
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port

/** 把三个接口的 URL 都指向本地计数服务 */
const localPage = makePage({
  dataSources: page.dataSources.map((source, index) => ({
    ...source,
    url: `http://127.0.0.1:${port}/api/${index + 1}`,
  })),
})
const localPayload = buildRuntimePayload(localPage, BUILTIN_PROTOCOLS)

/** 复刻运行时 resolveAll：只请求载荷里带的数据源 */
const resolved = {}
await Promise.all(
  localPayload.dataSources
    .filter((source) => source.kind === 'http')
    .map(async (source) => {
      const res = await fetch(source.url)
      resolved[source.id] = { ok: res.ok, data: (await res.json()).data }
    }),
)

check('只发出 1 个请求', hits['/api/1'] + hits['/api/2'] + hits['/api/3'], 1)
check('被请求的是接口3', [hits['/api/1'], hits['/api/2'], hits['/api/3']], [0, 0, 1])
check('接口3 数据拿到了', resolved['src-3'].data[0].type_name, '来自/api/3')
check('接口1 完全没解析', resolved['src-1'], undefined)

server.close()

console.log('\n===== 边界 =====')
check('空页面不报错', [...utils.usedSourceIds(null)], [])
check('没有数据源', [...utils.usedSourceIds(makePage({ dataSources: [] }))], [])

/** 模块上遗留的历史 dataSourceId 也要算（老页面） */
const legacy = makePage({
  blocks: [
    {
      id: 'blk-old',
      protocolId: 'builtin.list',
      title: '老列表',
      props: { title: lit('x') },
      style,
      dataSourceId: 'src-2',
      visible: true,
    },
  ],
})
check('历史 dataSourceId 也算使用', [...utils.usedSourceIds(legacy)], ['src-2'])

/** 引用了已被删除的数据源 id：不能凭空造出一条，也不能崩 */
const dangling = makePage({
  blocks: [
    {
      ...page.blocks[0],
      props: { ...page.blocks[0].props, items: bind('src-gone', '') },
    },
  ],
})
check('引用不存在的源不报错也不计入', [...utils.usedSourceIds(dangling)], [])

/** 隐藏的模块仍然算使用：它可能被重新显示，事件/变量在产物里依然有效 */
const hidden = makePage({
  blocks: [{ ...page.blocks[0], visible: false }],
})
check('隐藏模块的绑定仍然算使用', [...utils.usedSourceIds(hidden)], ['src-3'])

console.log(`\n${pass}/${pass + fail} 通过`)
process.exit(fail ? 1 : 0)
