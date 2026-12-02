/**
 * 验证「模块级全局变量」的静态规则。
 *
 * 覆盖三件事：
 *  1. 变量名规范化（`my list` → `my_list`、保留名改名）；
 *  2. 从模块属性里收集变量的顺序与去重；
 *  3. 「有没有需要联网的变量」这个判定 —— 它决定产物要不要带运行时脚本，
 *     判错的表现是「产物里事件读到的变量永远是 undefined」，而编辑器里看不出来。
 *
 * 跑的是仓库里的真实实现（jiti 直载 TS），不是另写一份等价逻辑。
 *
 * 用法：node scripts/lowcode-verify-vars.mjs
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

const vars = await jiti.import('../shared/lowcode/vars.ts')
const utils = await jiti.import('../shared/lowcode/utils.ts')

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

console.log('===== 变量名规范化 =====')
check('合法名原样保留', vars.normalizeVarName('articles'), 'articles')
check('空格变下划线', vars.normalizeVarName('my list'), 'my_list')
check('中横线变下划线', vars.normalizeVarName('article-list'), 'article_list')
check('数字开头补下划线', vars.normalizeVarName('1st'), '_1st')
check('$ 与 _ 允许', vars.normalizeVarName('$_a1'), '$_a1')
check('保留名改写', vars.normalizeVarName('data'), 'data_var')
check('关键字改写', vars.normalizeVarName('class'), 'class_var')
check('空串仍为空', vars.normalizeVarName('   '), '')

check('isUsableVarName(articles)', vars.isUsableVarName('articles'), true)
check('isUsableVarName(my list)', vars.isUsableVarName('my list'), false)
check('isUsableVarName(data) 视为不可用', vars.isUsableVarName('data'), false)

console.log('\n===== 提示文案 =====')
check(
  '非法名给出「会规范成」提示',
  vars.varNameProblem('my list'),
  '「my list」不是合法的变量名（只能用字母、数字、下划线和 $，且不能以数字开头），会规范成「my_list」',
)
check('合法名无提示', vars.varNameProblem('articles'), '')
check('保留名提示', vars.varNameProblem('data').includes('保留名'), true)
check('未填无提示', vars.varNameProblem(''), '')

console.log('\n===== 从模块收集变量 =====')
const block = {
  id: 'blk-1',
  protocolId: 'builtin.list',
  title: '列表',
  props: {
    title: { kind: 'literal', value: '列表' },
    items: { kind: 'binding', sourceId: 'src-api', path: 'data', global: 'articles' },
  },
}
const collected = vars.blockVars(block)
check('收集到 1 个变量', collected.length, 1)
check('变量名', collected[0].name, 'articles')
check('挂在哪个属性', collected[0].propKey, 'items')
check('数据源 id', collected[0].sourceId, 'src-api')
check('取值路径', collected[0].path, 'data')

const multi = {
  id: 'blk-2',
  props: {
    a: { kind: 'binding', sourceId: '', path: 'tit', global: 'title1' },
    b: { kind: 'literal', value: 'x', global: 'ignored' },
    c: { kind: 'binding', sourceId: '', path: 'list', global: 'my list' },
  },
}
const multiVars = vars.blockVars(multi)
check('字面量上的 global 被忽略', multiVars.length, 2)
check('基座变量 sourceId 为空串', multiVars[0].sourceId, '')
check('非法名被规范化后收集', multiVars[1].name, 'my_list')
check('原始值保留用于回显', multiVars[1].raw, 'my list')

console.log('\n===== 同名变量 =====')
const dup = {
  id: 'blk-3',
  props: {
    a: { kind: 'binding', sourceId: 'src-a', path: '', global: 'rows' },
    b: { kind: 'binding', sourceId: 'src-b', path: '', global: 'rows' },
  },
}
check('同名只留一条', vars.blockVars(dup).length, 1)
check('后者覆盖前者（sourceId 取 b）', vars.blockVars(dup)[0].sourceId, 'src-b')
check('重名可被检测出来', vars.duplicateVarNames(dup), ['rows'])
check('无重名返回空数组', vars.duplicateVarNames(block), [])

console.log('\n===== 命名空间路径 =====')
check(
  '模块路径带引号，控制台可直接复制',
  vars.moduleNamespacePath('blk-1'),
  'window.__LC_MODULES__["blk-1"]',
)

console.log('\n===== 产物是否需要联网（hasHttpVars） =====')
const page = {
  id: 'p',
  dataSources: [
    { id: 'src-api', name: '接口', kind: 'http', method: 'GET', url: 'http://x', headers: {}, path: '', refreshInterval: 0 },
    { id: 'src-base', name: '基座', kind: 'base', path: '' },
  ],
  blocks: [
    { ...block, dataMode: 'static' },
  ],
}
check('静态模块 + 接口变量 → 需要运行时', utils.hasHttpVars(page), true)

const pageBaseOnly = {
  ...page,
  blocks: [
    {
      ...block,
      dataMode: 'static',
      props: { items: { kind: 'binding', sourceId: 'src-base', path: '', global: 'rows' } },
    },
  ],
}
check('静态模块 + 基座变量 → 不需要运行时', utils.hasHttpVars(pageBaseOnly), false)

const pageNoVars = {
  ...page,
  blocks: [{ ...block, props: { items: { kind: 'binding', sourceId: 'src-api', path: '' } } }],
}
check('只有绑定、没有变量名 → 不需要运行时', utils.hasHttpVars(pageNoVars), false)

const pageNoSource = { ...page, dataSources: [], blocks: [{ ...block }] }
check('数据源被删了 → 不误报', utils.hasHttpVars(pageNoSource), false)

console.log(`\n${pass}/${pass + fail} 通过`)
process.exit(fail ? 1 : 0)
