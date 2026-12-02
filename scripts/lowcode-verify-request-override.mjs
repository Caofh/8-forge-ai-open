/**
 * 验证「模块自己给接口传动态参数」这一整套分层。
 *
 * 场景来自真实工单：页面设置 → 数据源里配了接口，但模块需要传入动态参数
 * （列表 A 要 `type=1`、列表 B 要 `type=2`；或按当前选中行的 id 再查一次）。
 * 旧实现只能靠复制出「接口2」「接口3」来硬凑，参数永远无法跟页面数据联动。
 *
 * 现在的分层（见 shared/lowcode/request.ts 顶部说明）：
 *  - 页面级数据源 = 接口定义：接口类型、名称、地址、默认请求头 / 参数 / 取值路径；
 *  - 试跑参数（`testRequest`）= 只测连通性，**不参与**模块调用；
 *  - 绑定上的 `request` = 本次调用覆盖：与默认值按 key 合并。
 *
 * 这里验证的是「三处必须一致」的那条链：
 *  1. `pageCallsOf` 算出的调用清单（同一接口两套参数 = 两次调用）；
 *  2. `buildHttpCall` 合并 + 插值 + 拼 query 的结果；
 *  3. 产物载荷 `payload.calls` 与编辑器完全一致；
 *  4. 试跑参数不会泄漏进模块调用。
 *
 * 用法：node scripts/lowcode-verify-request-override.mjs
 */
import path from 'node:path'
import { createJiti } from 'jiti'

const jiti = createJiti(import.meta.url, {
  interopDefault: true,
  alias: {
    '@shared': path.resolve('shared'),
    '@': path.resolve('src'),
  },
})

const request = await jiti.import('../shared/lowcode/request.ts')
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
const bind = (sourceId, p = '', extra = {}) => ({
  kind: 'binding',
  sourceId,
  path: p,
  ...extra,
})

/** 一个接口 + 一个列表模块，表单参数由 overrides 决定 */
function makePage(overrides = {}) {
  return {
    id: 'p-req',
    name: '未命名页面',
    description: '',
    version: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    style: { background: '#fff', padding: 24, gap: 16, maxWidth: 960 },
    baseData: { currentId: 'A-9', user: { token: 'tk-1' } },
    initActions: [],
    dataSources: [
      {
        id: 'src-list',
        name: '文章列表',
        kind: 'http',
        method: 'GET',
        url: 'https://api.example.com/articles',
        headers: { 'X-Client': 'lc' },
        query: [{ key: 'limit', value: '20' }],
        path: 'data.list',
        refreshInterval: 0,
        /**
         * 试跑参数：故意写在接口上。
         * 模块调用绝对不能读到它 —— 这是「试跑不影响模块」的核心断言。
         */
        testRequest: { query: [{ key: 'type', value: 'DEBUG' }] },
      },
    ],
    blocks: [
      {
        id: 'blk-list',
        protocolId: 'builtin.list',
        title: '列表',
        props: { title: lit('列表'), items: bind('src-list', '') },
        style,
        dataMode: 'dynamic',
        visible: true,
      },
    ],
    ...overrides,
  }
}

console.log('===== ① 同一接口 + 两套参数 = 两次调用 =====')
const twoParams = makePage({
  blocks: [
    {
      ...makePage().blocks[0],
      id: 'blk-a',
      props: {
        title: lit('A'),
        items: bind('src-list', '', { request: { query: [{ key: 'type', value: '1' }] } }),
      },
    },
    {
      ...makePage().blocks[0],
      id: 'blk-b',
      props: {
        title: lit('B'),
        items: bind('src-list', '', { request: { query: [{ key: 'type', value: '2' }] } }),
      },
    },
  ],
})
const calls = request.pageCallsOf(twoParams)
check('调用清单有两条', calls.length, 2)
check('两条都指向同一个接口', calls.map((c) => c.sourceId), ['src-list', 'src-list'])
check('两条的缓存键不同', new Set(calls.map((c) => c.key)).size, 2)

console.log('\n===== ② 合并规则：默认 + 覆盖按 key 合并 =====')
const source = twoParams.dataSources[0]
const callA = request.buildHttpCall(source, calls[0].request, twoParams.baseData)
check('默认 limit 保留', callA.url.includes('limit=20'), true)
check('覆盖的 type 生效', callA.url.includes('type=1'), true)
check('默认 header 保留', callA.headers['X-Client'], 'lc')
check('GET 不带 body', callA.body, '')

/** 同名参数：覆盖必须赢（这也是「不同模块不同参数」真正生效的地方） */
const overrideLimit = request.buildHttpCall(
  source,
  { query: [{ key: 'limit', value: '5' }] },
  {},
)
check('同名参数以覆盖为准', overrideLimit.url.includes('limit=5'), true)
check('默认值没有重复拼接', overrideLimit.url.split('limit=').length - 1, 1)

console.log('\n===== ③ 插值：参数跟着页面数据走 =====')
const withInterp = request.buildHttpCall(
  source,
  { query: [{ key: 'id', value: '{{currentId}}' }], headers: [{ key: 'Authorization', value: 'Bearer {{user.token}}' }] },
  { currentId: 'A-9', user: { token: 'tk-1' } },
)
check('query 插值命中基座', withInterp.url.includes('id=A-9'), true)
check('header 插值命中基座', withInterp.headers['Authorization'], 'Bearer tk-1')

/** 取不到值时给空串，而不是把 {{x}} 原样发出去 */
const missing = request.buildHttpCall(source, { query: [{ key: 'id', value: '{{nope}}' }] }, {})
check('取不到值 → 空串', missing.url.includes('id=&') || missing.url.endsWith('id='), true)
check('不会把占位符发出去', missing.url.includes('{{'), false)

console.log('\n===== ④ 试跑参数不泄漏进模块调用 =====')
const callWithTest = request.buildHttpCall(source, calls[0].request, twoParams.baseData)
check('模块调用里没有试跑的 DEBUG', callWithTest.url.includes('DEBUG'), false)
const runtimePayload = buildRuntimePayload(twoParams, BUILTIN_PROTOCOLS)
check('产物载荷只带两条调用', runtimePayload.calls.length, 2)
check(
  '产物载荷里的调用键与编辑器一致',
  runtimePayload.calls.map((c) => c.key).sort(),
  calls.map((c) => c.key).sort(),
)

console.log('\n===== ⑤ 无覆盖时行为与改造前一致 =====')
const plain = makePage()
const plainCalls = request.pageCallsOf(plain)
check('一条调用', plainCalls.length, 1)
check('缓存键退化为 sourceId（老页面不变）', plainCalls[0].key, 'src-list')
check('空覆盖不算覆盖', request.hasRequestOverride({ query: [] }), false)
check('只填空 key 不算覆盖', request.hasRequestOverride({ query: [{ key: '  ', value: 'x' }] }), false)

/*
 * 「草稿行」与「真实覆盖」是两件事，必须分别验证：
 *  - 草稿行（参数名还没填）不能让调用键变指纹 —— 否则点一下「+ 参数」
 *    就凭空多出一次请求；
 *  - 但编辑器要留住这一行，否则按钮看起来没反应（真实工单）。
 */
const draftOnly = { query: [{ key: '', value: '' }] }
check('草稿行不算覆盖', request.hasRequestOverride(draftOnly), false)
check('草稿行会被编辑器保留', request.hasRequestDraft(draftOnly), true)
check('草稿行的调用键仍是 sourceId', request.callKeyOf('src-list', draftOnly), 'src-list')
check(
  '草稿行不污染合并结果（空 key 被跳过）',
  request.mergeRequest({ method: 'GET', query: [{ key: 'type', value: '1' }] }, draftOnly).query,
  [{ key: 'type', value: '1' }],
)
check('清空所有行 = 没有覆盖', request.hasRequestDraft({ query: [], headers: [] }), false)
check('空白行删除后不触发草稿', request.hasRequestDraft({ body: '   ' }), false)
check('真实覆盖仍算覆盖', request.hasRequestOverride({ query: [{ key: 'type', value: '2' }] }), true)

console.log('\n===== ⑥ 初始化动作 / 全局变量也走同一清单 =====')
const withInit = makePage({
  initActions: [{ id: 'init-1', key: 'main', sourceId: 'src-list', path: 'data.list' }],
})
check('只被初始化动作引用也算调用', request.pageCallsOf(withInit).length, 1)

const withVar = makePage({
  blocks: [
    {
      ...makePage().blocks[0],
      props: {
        title: bind('src-list', 'data.list', {
          global: 'rows',
          request: { query: [{ key: 'type', value: '3' }] },
        }),
        items: lit([]),
      },
    },
  ],
})
const varCalls = request.pageCallsOf(withVar)
check('变量带覆盖参数 → 单独一条调用', varCalls.length, 1)
check('变量调用的键带参数指纹', varCalls[0].key !== 'src-list', true)
const varPayload = buildRuntimePayload(withVar, BUILTIN_PROTOCOLS)
check(
  '运行时变量读的键与调用清单一致',
  varPayload.blocks[0].vars.rows.key,
  varCalls[0].key,
)

console.log(`\n${pass}/${pass + fail} 通过`)
process.exit(fail ? 1 : 0)
