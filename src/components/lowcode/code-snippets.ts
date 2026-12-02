/**
 * 「快捷编码」清单 —— 放大编辑时右侧那列可直接插入的示例代码。
 *
 * 渲染在 LowCodeSnippetPane.vue（放大态右半屏），点击后由 LowCodeCodeEditor 的
 * insertSnippet() 插到 Monaco 光标处（走 executeEdits，可 Cmd+Z 撤销）。
 *
 * 为什么要有它：
 *  编辑器下方的「内置函数使用方法」（LowCodeCtxApiHelp）回答的是「有哪些能力」，
 *  但用户真正卡住的是「这一段该怎么写」：ctx.fetch 的第二个参数长什么样、
 *  ctx.on 的回调有几个形参、POST 的 body 到底是对象还是字符串。
 *  之前这些只能靠翻其它模块里碰巧写过的代码 —— 而新页面一个模块都没有。
 *
 * ── 三条约定 ────────────────────────────────────────────────────────
 *
 * 1. **代码写字面量、说明走 i18n**。签名（`ctx.setProp(key, value)`）本身就是代码，
 *    翻译了反而没法照抄，所以 `sig` 不进 i18n；只有「什么时候用它」那一句是文案。
 *    这与 LowCodeCtxApiHelp 的 `sig` / `key` 分工一致。
 *
 * 2. **示例必须真的能跑**。每一条都是照着 `useLowCodePage`（页面 / 模块初始化代码）
 *    与 `dynamic-runtime`（事件）里真实的 ctx 实现写的 —— 插进去就是能执行的一行，
 *    而不是伪代码。ctx 上不存在的方法绝不出现（例如初始化代码里没有 ctx.row）。
 *
 * 3. **按作用域给最少的量，取值来源不同的换写法**。页面初始化代码拿不到
 *    ctx.setProp / ctx.var / ctx.block，事件里才有的 ctx.el / ctx.row / ctx.data
 *    也不该出现在初始化代码旁边。但 ctx.fetch 是三层都有的 —— 差别只在
 *    「参数从哪来」：事件里是 `ctx.row.id`（被点的那一行），初始化代码里没有 row，
 *    只能从基座取（`ctx.get`）。这种条目用 `codeByScope` 给两套写法，
 *    而不是干脆不列 —— 用户最需要的恰恰是「初始化代码里怎么取数」这一个示例。
 */

/** 代码跑在哪：页面初始化代码 / 模块初始化代码 / 事件代码 */
export type SnippetScope = 'page' | 'block' | 'event'

export interface CodeSnippet {
  /** 稳定 id：模板 key，也是搜索时的兜底标识 */
  id: string
  /** 签名 —— 照抄即用，故不进 i18n */
  sig: string
  /** 说明文字的 i18n key（`lowcode.snipXxxDesc`） */
  descKey: string
  /** 插入到光标处的代码（多行用 \n，缩进由调用点按当前行补） */
  code: string
  /**
   * 同一件事在不同作用域要写的代码不一样时（例如取「当前这条数据的 id」，
   * 事件里是 `ctx.row.id`，初始化代码里根本没有 row），在这里按作用域覆盖。
   * snippetGroups() 会按当前作用域挑一份，取不到才回落到 `code`。
   */
  codeByScope?: Partial<Record<SnippetScope, string>>
  scopes: SnippetScope[]
}

export interface SnippetGroup {
  id: string
  labelKey: string
  items: CodeSnippet[]
}

const PAGE: SnippetScope[] = ['page']
const BLOCK: SnippetScope[] = ['block', 'event']
const EVENT: SnippetScope[] = ['event']
const ALL: SnippetScope[] = ['page', 'block', 'event']

/**
 * 「取数用的参数从哪来」这件事，事件与初始化代码是两个世界：
 *
 *  - 事件里是「用户在界面上点了某个元素」—— `ctx.row` 就是被点的那一行，
 *    按它的 id 取详情是这里最典型的写法；
 *  - 初始化里没有「被点的元素」这回事，参数只能来自基座（`ctx.get`）或
 *    本模块变量。照抄 `ctx.row.id` 虽然因为可选链不报错，但取到的永远是
 *    undefined —— 请求打出去带空参数、界面上只是一片空白，比报错更难查。
 *
 * 所以下面几条 fetch 示例给 `codeByScope` 两套：事件一套、初始化一套。
 */
const FETCH_GET_EVENT = [
  "// 按新参数再取一次数；id 是「数据源」卡片上那串 source-xxx（可一键复制）",
  '// 第二个参数与属性面板里的「本次调用参数」同一形状：一条一个 { key, value }',
  "ctx.fetch('数据源 id', {",
  '  query: [',
  "    { key: 'article_type', value: ctx.row?.article_type ?? 1 },",
  "    { key: 'limit', value: 20 },",
  "    { key: 'page', value: ctx.row?.page ?? 1 },",
  "    { key: 'test', value: 1 },",
  "    { key: 'keyword', value: ctx.row?.title ?? '' },",
  "    { key: 'id', value: ctx.row?.id },",
  '  ],',
  '}).then((data) => {',
  "  ctx.log('拿到', data)",
  '}).catch((err) => {',
  "  ctx.error('取数失败', err)",
  '})',
].join('\n')

const FETCH_GET_INIT = [
  "// 按新参数取一次数；id 是「数据源」卡片上那串 source-xxx（可一键复制）",
  '// 参数值从基座取 —— 初始化代码里没有 ctx.row；一条一个 { key, value }',
  "ctx.fetch('数据源 id', {",
  '  query: [',
  "    { key: 'article_type', value: ctx.get('article_type') ?? 1 },",
  "    { key: 'limit', value: 20 },",
  "    { key: 'page', value: ctx.get('page') ?? 1 },",
  "    { key: 'test', value: 1 },",
  "    { key: 'keyword', value: ctx.get('keyword') ?? '' },",
  "    { key: 'id', value: ctx.get('id') },",
  '  ],',
  '}).then((data) => {',
  '  // 结果已写进结果表并重绘，这里只做「拿到之后」的额外处理',
  "  ctx.log('拿到', data)",
  '}).catch((err) => {',
  "  ctx.error('取数失败', err)",
  '})',
].join('\n')

const FETCH_POST_EVENT = [
  '// POST：body 是**字符串**（自己 JSON.stringify），headers 按 key 覆盖',
  "ctx.fetch('数据源 id', {",
  "  method: 'POST',",
  "  headers: [{ key: 'Content-Type', value: 'application/json' }],",
  "  body: JSON.stringify({ title: ctx.row?.title }),",
  '}).then((data) => {',
  "  ctx.toast('已保存')",
  '})',
].join('\n')

const FETCH_POST_INIT = [
  '// POST：body 是**字符串**（自己 JSON.stringify），headers 按 key 覆盖',
  "ctx.fetch('数据源 id', {",
  "  method: 'POST',",
  "  headers: [{ key: 'Content-Type', value: 'application/json' }],",
  '  body: JSON.stringify({',
  "    // 要提交的内容从基座取（初始化代码里没有 ctx.row）",
  "    keyword: ctx.get('keyword'),",
  '  }),',
  '}).then((data) => {',
  "  ctx.toast('已保存')",
  '})',
].join('\n')

/**
 * 两段式：先取列表、再拿第一行的 id 取详情。
 * 初始化代码里最常见的真实需求，事件里没有意义（事件本身就是被点出来的）。
 */
const FETCH_CHAIN_INIT = [
  '// 两段式：先取列表，再拿第一行的 id 取详情',
  "ctx.fetch('列表接口 id').then((rows) => {",
  '  const first = (rows ?? [])[0]',
  '  if (!first) return',
  "  return ctx.fetch('详情接口 id', {",
  "    query: [{ key: 'id', value: first.id }],",
  '  })',
  '}).then((detail) => {',
  "  ctx.log('详情', detail)",
  '}).catch((err) => {',
  "  ctx.error('加载失败', err)",
  '})',
].join('\n')

/**
 * 分组顺序 = 写代码时的真实顺序：先改数据 → 再跨模块通信 → 取数 → 记状态 →
 * 调试 → 事件里专属的那几个上下文 → 最后才是 if / for 这类纯语法结构。
 * 语法结构放最后：它不是「这个框架的能力」，需要的人自然会往下翻。
 */
const GROUPS: SnippetGroup[] = [
  {
    id: 'data',
    labelKey: 'lowcode.snippetGroupData',
    items: [
      {
        id: 'setProp',
        sig: 'ctx.setProp(key, value)',
        descKey: 'snipSetPropDesc',
        scopes: BLOCK,
        code: [
          '// 只改本模块的某个属性，只重绘本模块',
          '// key 写属性名（text / sub）或该属性上配的变量名（titleMain）都行',
          "ctx.setProp('text', '新的文案')",
        ].join('\n'),
      },
      {
        id: 'set',
        sig: 'ctx.set(key, value)',
        descKey: 'snipSetDesc',
        scopes: ALL,
        code: [
          '// 改页面基座（支持 a.b 路径），整页重绘；别的模块读同一个 key 也会跟着变',
          "ctx.set('keyword', '低代码')",
        ].join('\n'),
      },
      {
        id: 'get',
        sig: 'ctx.get(key)',
        descKey: 'snipGetDesc',
        scopes: ALL,
        code: [
          '// 读基座里的值，支持 a.b 路径',
          "const keyword = ctx.get('keyword')",
          "ctx.log('当前关键词', keyword)",
        ].join('\n'),
      },
      {
        id: 'page',
        sig: 'ctx.page',
        descKey: 'snipPageDesc',
        scopes: ALL,
        code: [
          '// ctx.page 就是基座对象本身，可读可写（写它同样会自动重绘）',
          'const list = ctx.page.list ?? []',
          'ctx.page.total = list.length',
        ].join('\n'),
      },
      {
        id: 'refresh',
        sig: 'ctx.refresh()',
        descKey: 'snipRefreshDesc',
        scopes: ALL,
        code: [
          '// 原地改了数组 / 深层对象（push / splice）后，手动重绘一次',
          'const list = ctx.page.list ?? []',
          "list.push({ title: '新增一条' })",
          'ctx.page.list = list',
          'ctx.refresh()',
        ].join('\n'),
      },
      {
        id: 'var',
        sig: 'ctx.var(name, value)',
        descKey: 'snipVarDesc',
        scopes: BLOCK,
        code: [
          '// 写进本模块命名空间：本模块的其它事件里可以直接用这个名字',
          "const list = ctx.get('list') ?? []",
          "ctx.var('list', list)",
        ].join('\n'),
      },
      {
        id: 'getVar',
        sig: 'ctx.getVar(name, fallback?)',
        descKey: 'snipGetVarDesc',
        scopes: BLOCK,
        code: [
          '// 读本模块变量：属性上配的全局变量 + ctx.var() 写的是同一份',
          "const list = ctx.getVar('list', [])",
          "ctx.log('第一条', list[0] && list[0].title)",
        ].join('\n'),
      },
    ],
  },
  {
    id: 'bus',
    labelKey: 'lowcode.snippetGroupBus',
    items: [
      {
        id: 'emit',
        sig: 'ctx.emit(name, payload)',
        descKey: 'snipEmitDesc',
        scopes: ALL,
        code: [
          '// 广播一个事件；返回值是同步命中的监听器个数（0 = 没人听，通常是名字打错了）',
          "const hit = ctx.emit('row-picked', { id: ctx.row?.id })",
          "ctx.log('接收端数量', hit)",
        ].join('\n'),
      },
      {
        id: 'on',
        sig: 'ctx.on(name, fn)',
        descKey: 'snipOnDesc',
        scopes: ALL,
        code: [
          '// 监听别处 emit 的事件，返回取消函数',
          "const off = ctx.on('row-picked', (payload, meta) => {",
          "  ctx.log('收到', payload, meta.from && meta.from.title)",
          "  // 本模块改显示用 ctx.setProp，改整页用 ctx.set",
          '})',
          '// 需要时取消：off()',
        ].join('\n'),
      },
      {
        id: 'once',
        sig: 'ctx.once(name, fn)',
        descKey: 'snipOnceDesc',
        scopes: ALL,
        code: [
          '// 只接住一次就自动取消，适合「第一次就绪」这类场景',
          "ctx.once('app-ready', (payload) => {",
          "  ctx.toast('已就绪')",
          '})',
        ].join('\n'),
      },
      {
        id: 'off',
        sig: 'ctx.off(name)',
        descKey: 'snipOffDesc',
        scopes: ALL,
        code: [
          '// 取消本作用域对该事件的监听；不写事件名则全部取消',
          "ctx.off('row-picked')",
        ].join('\n'),
      },
      {
        id: 'listeners',
        sig: 'ctx.listeners()',
        descKey: 'snipListenersDesc',
        scopes: ALL,
        code: [
          '// 本作用域当前注册了哪些事件（排查「我到底在听什么」）',
          'ctx.log(ctx.listeners())',
        ].join('\n'),
      },
    ],
  },
  {
    id: 'fetch',
    labelKey: 'lowcode.snippetGroupFetch',
    items: [
      {
        id: 'fetchGet',
        sig: 'ctx.fetch(id, { query })',
        descKey: 'snipFetchGetDesc',
        scopes: ALL,
        code: FETCH_GET_EVENT,
        codeByScope: { page: FETCH_GET_INIT, block: FETCH_GET_INIT },
      },
      {
        id: 'fetchPost',
        sig: 'ctx.fetch(id, { method: POST, body })',
        descKey: 'snipFetchPostDesc',
        scopes: ALL,
        code: FETCH_POST_EVENT,
        codeByScope: { page: FETCH_POST_INIT, block: FETCH_POST_INIT },
      },
      {
        id: 'fetchAsync',
        sig: 'await ctx.fetch(...)',
        descKey: 'snipFetchAsyncDesc',
        scopes: ALL,
        code: [
          '// 也可以直接 await（代码允许 async 写法）',
          'async function load() {',
          '  try {',
          "    const data = await ctx.fetch('数据源 id', { query: [{ key: 'type', value: 1 }] })",
          '    ctx.log(data)',
          '  } catch (err) {',
          '    ctx.error(err)',
          '  }',
          '}',
          'load()',
        ].join('\n'),
      },
      {
        id: 'fetchChain',
        sig: 'ctx.fetch(a).then(() => ctx.fetch(b))',
        descKey: 'snipFetchChainDesc',
        scopes: ['page', 'block'],
        code: FETCH_CHAIN_INIT,
      },
    ],
  },
  {
    id: 'storage',
    labelKey: 'lowcode.snippetGroupStorage',
    items: [
      {
        id: 'storageGet',
        sig: 'ctx.storage.get(key, fallback)',
        descKey: 'snipStorageGetDesc',
        scopes: ALL,
        code: [
          '// 读 localStorage（自动 JSON 解析），没有则返回第二个参数',
          "const filters = ctx.storage.get('page-filters', {})",
        ].join('\n'),
      },
      {
        id: 'storageSet',
        sig: 'ctx.storage.set(key, value)',
        descKey: 'snipStorageSetDesc',
        scopes: ALL,
        code: [
          '// 写 localStorage（自动 JSON 序列化），常用于记住上次的筛选条件',
          "ctx.storage.set('page-filters', { keyword: ctx.get('keyword') })",
        ].join('\n'),
      },
    ],
  },
  {
    id: 'debug',
    labelKey: 'lowcode.snippetGroupDebug',
    items: [
      {
        id: 'log',
        sig: 'ctx.log(...)',
        descKey: 'snipLogDesc',
        scopes: ALL,
        code: ["ctx.log('调试', ctx.page)"].join('\n'),
      },
      {
        id: 'toast',
        sig: 'ctx.toast(msg)',
        descKey: 'snipToastDesc',
        scopes: ALL,
        code: ["ctx.toast('操作成功')"].join('\n'),
      },
      {
        id: 'warnError',
        sig: 'ctx.warn(...) / ctx.error(...)',
        descKey: 'snipWarnErrorDesc',
        scopes: ALL,
        code: [
          "ctx.warn('参数为空，已跳过')",
          "ctx.error('请求失败', err)",
        ].join('\n'),
      },
      {
        id: 'now',
        sig: 'ctx.now()',
        descKey: 'snipNowDesc',
        scopes: ALL,
        code: ['const now = ctx.now()', 'ctx.log(now.toLocaleString())'].join('\n'),
      },
      {
        id: 'block',
        sig: 'ctx.block',
        descKey: 'snipBlockDesc',
        scopes: BLOCK,
        code: [
          '// 当前模块 { id, title, protocolId }，写日志时用它区分模块',
          'ctx.log(ctx.block.title, ctx.block.id)',
        ].join('\n'),
      },
    ],
  },
  {
    id: 'event',
    labelKey: 'lowcode.snippetGroupEvent',
    items: [
      {
        id: 'row',
        sig: 'ctx.row',
        descKey: 'snipRowDesc',
        scopes: EVENT,
        code: [
          '// 这一行所在的数据（列表 / 表格行才有，其它元素是 undefined）',
          'const row = ctx.row ?? {}',
          "ctx.setProp('text', row.title ?? '')",
        ].join('\n'),
      },
      {
        id: 'el',
        sig: 'ctx.el',
        descKey: 'snipElDesc',
        scopes: EVENT,
        code: [
          '// ctx.el 是命中的 DOM 元素，可以直接改样式',
          "ctx.el.style.transition = 'all .15s ease'",
          "ctx.el.style.opacity = '0.6'",
        ].join('\n'),
      },
      {
        id: 'data',
        sig: 'ctx.data',
        descKey: 'snipDataDesc',
        scopes: EVENT,
        code: [
          '// 本模块绑定的数据源结果（与属性绑定读的是同一份）',
          "ctx.log('本模块数据', ctx.data)",
        ].join('\n'),
      },
      {
        id: 'onLeave',
        sig: 'ctx.onLeave(fn)',
        descKey: 'snipOnLeaveDesc',
        scopes: EVENT,
        code: [
          '// 鼠标移出时执行（常用来还原 hover 时改过的样式）',
          'ctx.onLeave(() => {',
          "  ctx.el.style.opacity = '1'",
          '})',
        ].join('\n'),
      },
    ],
  },
  {
    id: 'syntax',
    labelKey: 'lowcode.snippetGroupSyntax',
    items: [
      {
        id: 'if',
        sig: 'if / else',
        descKey: 'snipIfDesc',
        scopes: ALL,
        code: [
          "if (ctx.get('keyword')) {",
          "  ctx.log('有关键词')",
          '} else {',
          "  ctx.log('没有关键词')",
          '}',
        ].join('\n'),
      },
      {
        id: 'for',
        sig: 'for…of',
        descKey: 'snipForDesc',
        scopes: ALL,
        code: [
          'const list = ctx.page.list ?? []',
          'let total = 0',
          'for (const item of list) {',
          '  total += Number(item.value ?? 0)',
          '}',
          "ctx.set('total', total)",
        ].join('\n'),
      },
      {
        id: 'try',
        sig: 'try / catch',
        descKey: 'snipTryDesc',
        scopes: ALL,
        code: [
          '// 包一层 try/catch，避免一处报错中断后面的代码',
          'try {',
          "  ctx.log('可能出错的代码')",
          '} catch (err) {',
          "  ctx.error('执行失败', err)",
          '}',
        ].join('\n'),
      },
    ],
  },
]

/**
 * 按作用域过滤：空分组整块不出现。
 *
 * 不做「灰掉不可用」的处理：初始化代码里点 ctx.setProp 之类的示例照样插进去、
 * 照样报错，灰着反而更让人以为「只是暂时不可用」。
 *
 * 有的条目同一件事在不同位置写法不同（事件里取 `ctx.row.id`，初始化代码里
 * 根本没有 row），这种用 `codeByScope` 覆盖：这里按作用域挑一份，取不到回落到
 * `code`。挑代码这件事必须在过滤这一层做完 —— 组件只会把 `code` 原样插进去，
 * 让它自己判断作用域等于把同一份规则抄两遍。
 */
export function snippetGroups(scope: SnippetScope): SnippetGroup[] {
  return GROUPS.map((group) => ({
    ...group,
    items: group.items
      .filter((item) => item.scopes.includes(scope))
      .map((item) => {
        const scoped = item.codeByScope?.[scope]
        return scoped ? { ...item, code: scoped } : item
      }),
  })).filter((group) => group.items.length > 0)
}
