/**
 * 验证「模块里配的参数覆盖掉地址里写死的同名参数」。
 *
 * 真实工单：接口地址是
 *   .../getArticleList?article_type=1&limit=20&page=1&r=1795419771635&test=1
 * 模块里填「本次调用参数 page=2」，结果 DevTools 里同时出现了 page=1 与 page=2，
 * 模块参数看起来「没生效，反倒多了一个」。
 *
 * 根因：`mergeRequest` 只合并 `source.query` 数组，从来没解析过 URL 里的参数，
 * 于是 `appendQuery` 把 `page=2` 追加在已有的 `page=1` 后面。
 *
 * 修法：`composeCallUrl` 把「地址自带参数」当成最低优先级参与合并。
 * 这里验证三处的行为一致（编辑器 / 产物运行时 / 主进程），以及不破坏老行为。
 *
 * 用法：node scripts/lowcode-verify-url-merge.mjs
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

function countKey(url, key) {
  const head = url.split('#')[0]
  const qAt = head.indexOf('?')
  if (qAt < 0) return 0
  return head
    .slice(qAt + 1)
    .split('&')
    .filter((chunk) => chunk.split('=')[0] === key).length
}

function valueOf(url, key) {
  const head = url.split('#')[0]
  const qAt = head.indexOf('?')
  if (qAt < 0) return undefined
  for (const chunk of head.slice(qAt + 1).split('&')) {
    const eq = chunk.indexOf('=')
    if ((eq >= 0 ? chunk.slice(0, eq) : chunk) === key) {
      return eq >= 0 ? decodeURIComponent(chunk.slice(eq + 1)) : ''
    }
  }
  return undefined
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

/* 复现场景用的示例地址（任意带同名 query 的接口都能触发该分支） */
const REAL_URL =
  'https://api.example.com/articleList/get?article_type=1&limit=20&page=1&r=1795419771635'

const realSource = { method: 'GET', url: REAL_URL, headers: {} }

console.log('===== ① 工单场景：地址里的 page=1 被 page=2 替换 =====')
const overridden = request.buildHttpCall(realSource, { query: [{ key: 'page', value: '2' }] }, {})
check('page 只出现一次', countKey(overridden.url, 'page'), 1)
check('page 的值是覆盖后的 2', valueOf(overridden.url, 'page'), '2')
check('其它参数原样保留', [
  valueOf(overridden.url, 'article_type'),
  valueOf(overridden.url, 'limit'),
  valueOf(overridden.url, 'test'),
], ['1', '20', '1'])
check('随机参数 r 也保留', valueOf(overridden.url, 'r'), '1795419771635')
check('参数顺序没有被重排（page 仍在原位置）', overridden.url.indexOf('page=2') < overridden.url.indexOf('r='), true)

console.log('\n===== ② 不覆盖时地址一字不改 =====')
const untouched = request.buildHttpCall(realSource, null, {})
check('无覆盖 → 地址与配置完全一致', untouched.url, REAL_URL)
check('空覆盖也不改地址', request.buildHttpCall(realSource, {}, {}).url, REAL_URL)

console.log('\n===== ③ 新增参数是追加，不是替换 =====')
const appended = request.buildHttpCall(realSource, { query: [{ key: 'type', value: '9' }] }, {})
check('新参数被追加', valueOf(appended.url, 'type'), '9')
check('原有参数一个不少', countKey(appended.url, 'page'), 1)
check('原有 page 值不变', valueOf(appended.url, 'page'), '1')

console.log('\n===== ④ 三层优先级：地址 < 默认参数 < 模块覆盖 =====')
const layered = request.buildHttpCall(
  { method: 'GET', url: 'https://a.com/p?size=1&from=url', headers: {}, query: [{ key: 'size', value: '2' }] },
  { query: [{ key: 'size', value: '3' }, { key: 'only', value: 'ov' }] },
  {},
)
check('同名最终取模块覆盖值 3', valueOf(layered.url, 'size'), '3')
check('size 只有一个', countKey(layered.url, 'size'), 1)
check('只有地址里有的参数保留', valueOf(layered.url, 'from'), 'url')
check('只有覆盖里有的参数追加', valueOf(layered.url, 'only'), 'ov')

console.log('\n===== ⑤ 编码形态：未覆盖的参数原样保留 =====')
const encoded = request.buildHttpCall(
  { method: 'GET', url: 'https://d.com/p?select=title,description&q=a%20b', headers: {} },
  { query: [{ key: 'limit', value: '4' }] },
  {},
)
check('逗号不会被重新编码', encoded.url.includes('select=title,description'), true)
check('%20 保持原样', encoded.url.includes('q=a%20b'), true)
check('新增参数正常编码', encoded.url.includes('limit=4'), true)

console.log('\n===== ⑥ 地址里的 {{占位符}} 仍然插值 =====')
const interp = request.buildHttpCall(
  { method: 'GET', url: 'https://d.com/p?id={{currentId}}&fixed=1', headers: {} },
  null,
  { currentId: 'A 9' },
)
check('占位符被替换', interp.url.includes('id=A%209'), true)
check('不再残留 {{', interp.url.includes('{{'), false)
check('后面的参数保留', interp.url.includes('fixed=1'), true)

console.log('\n===== ⑦ 两个 ? 的手误：先纠正再合并 =====')
const doubleQ = { method: 'GET', url: 'https://t.cn/x/getList?r=1795?test=1', headers: {} }
check('无覆盖时纠正为 &', request.buildHttpCall(doubleQ, null, {}).url, 'https://t.cn/x/getList?r=1795&test=1')
check(
  '覆盖 test 时不再重复追加',
  request.buildHttpCall(doubleQ, { query: [{ key: 'test', value: '1' }] }, {}).url,
  'https://t.cn/x/getList?r=1795&test=1',
)

console.log('\n===== ⑧ hash 不被吞掉 =====')
const withHash = request.buildHttpCall(
  { method: 'GET', url: 'https://d.com/p?a=1#section', headers: {} },
  { query: [{ key: 'b', value: '2' }] },
  {},
)
check('hash 仍在末尾', withHash.url.endsWith('#section'), true)
check('参数插入在 hash 之前', withHash.url, 'https://d.com/p?a=1&b=2#section')

console.log('\n===== ⑨ 产物运行时与编辑器算出同一个地址 =====')
const page = {
  id: 'p-url',
  name: 'URL 合并验证',
  description: '',
  version: 1,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  style: { background: '#fff', padding: 24, gap: 16, maxWidth: 960 },
  baseData: {},
  initActions: [],
  dataSources: [
    {
      id: 'src-article',
      name: '接口3',
      kind: 'http',
      method: 'GET',
      url: REAL_URL,
      headers: {},
      path: '',
      refreshInterval: 0,
    },
  ],
  blocks: [
    {
      id: 'blk-heading',
      protocolId: 'builtin.heading',
      title: '标题',
      dataMode: 'dynamic',
      props: {
        text: {
          kind: 'binding',
          sourceId: 'src-article',
          path: 'data[0].article_name',
          request: { query: [{ key: 'page', value: '2' }] },
        },
      },
      style,
      visible: true,
    },
  ],
}

const calls = request.pageCallsOf(page)
check('调用清单只算一条（同一接口同参数）', calls.length, 1)
const editorUrl = request.buildHttpCall(page.dataSources[0], calls[0].request, {}).url
check('编辑器算出的地址里 page 只有一个', countKey(editorUrl, 'page'), 1)
check('编辑器算出的地址里 page=2', valueOf(editorUrl, 'page'), '2')

const payload = buildRuntimePayload(page, BUILTIN_PROTOCOLS)
check('产物载荷带上了覆盖参数', payload.calls[0].request, { query: [{ key: 'page', value: '2' }] })

/**
 * 运行时那段脚本是字符串常量、无法 import，所以这里做的是「源码契约检查」：
 * 它必须调用了 composeUrl，而不是旧的「直接往 address 后面拼 &」。
 * 少了这条断言，产物会出现「编辑器对、产物错」——而那种错只有在浏览器里才发现。
 */
const { RUNTIME_SCRIPT } = await jiti.import('../src/components/lowcode/dynamic-runtime.ts')
check('运行时脚本体用 composeUrl 拼地址', RUNTIME_SCRIPT.includes('composeUrl('), true)
check('运行时脚本不再只做字符串拼接', RUNTIME_SCRIPT.includes("head.indexOf('?') >= 0 ? '&' : '?'"), false)

console.log('\n===== ⑩ urlQueryOf 能列出地址里的参数（面板提示用） =====')
const listed = request.urlQueryOf(REAL_URL)
check('能列出 5 个参数', listed.length, 5)
check('第一个是 article_type', listed[0], { key: 'article_type', value: '1' })
check('page 的值是 1', listed.find((item) => item.key === 'page')?.value, '1')

console.log('\n===== ⑪ 面板提示：只列出「真的被替换了」的那几项 =====')
/** 面板里那块提示的计算与 `LowCodePropField.overriddenUrlParams` 完全同构 */
const overriddenNotice = (url, query) =>
  request.urlQueryOf(url).filter((item) => query.some((entry) => entry.key === item.key))
check(
  '覆盖 page 时只提示 page',
  overriddenNotice(REAL_URL, [{ key: 'page', value: '2' }]).map((item) => `${item.key}=${item.value}`),
  ['page=1'],
)
check(
  '覆盖多个时按地址里的顺序列出',
  overriddenNotice(REAL_URL, [{ key: 'limit', value: '5' }, { key: 'page', value: '2' }])
    .map((item) => item.key),
  ['limit', 'page'],
)
check(
  '覆盖里全是新参数时不提示（没有替换发生）',
  overriddenNotice(REAL_URL, [{ key: 'type', value: '9' }]),
  [],
)
check('地址里没有参数时不提示', overriddenNotice('https://a.com/p', [{ key: 'a', value: '1' }]), [])

console.log(`\n${pass}/${pass + fail} 通过`)
if (fail) process.exit(1)
