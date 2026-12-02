/**
 * 验证 `normalizeProtocol` 里「`data.binding` ↔ 字段 `bindable`」的一致性兜底。
 *
 * ── 为什么需要这条兜底 ────────────────────────────────────────────────
 * 属性面板里那个「⛓ 绑定数据源」按钮只在 `field.bindable === true` 时才渲染
 * （见 `LowCodePropField.vue`）。而「模块属性」里原来还有一个不依赖 bindable
 * 的模块级「数据源」下拉 —— 它已经按设计删掉了（与链条读写同一份状态，
 * 两处显示同一个值只会让人分不清哪个生效）。于是模型输出只要有一点不一致，
 * 用户就彻底没有绑定入口，且界面上看不出任何异常，只是**没有那个按钮**：
 *
 *  - `data.binding` 指到一个**存在但没标 bindable** 的字段；
 *  - `data.binding` 指到一个**根本不存在**的字段。
 *
 * 这里就是验证这两种情况都被 `normalizeProtocol` 修好，并且正常协议不受影响。
 *
 * 用法：node scripts/lowcode-verify-bindable-fallback.mjs
 */
import path from 'node:path'
import { createJiti } from 'jiti'

/**
 * `electron/lowcode/ai.ts` → `model.ts` → `../agents/http.ts` 顶层 `import { net } from 'electron'`。
 *
 * 这里只测 `normalizeProtocol`（纯函数，不碰网络），所以把 `electron` 指到一个桩模块，
 * 让这次 import 能在普通 node 里跑起来。alias 只影响解析，不改任何被测代码。
 */
const electronStub = path.resolve('scripts/lowcode-verify-electron-stub.mjs')

const jiti = createJiti(import.meta.url, {
  interopDefault: true,
  alias: {
    '@shared': path.resolve('shared'),
    '@': path.resolve('src'),
    electron: electronStub,
  },
})

const { normalizeProtocol } = await jiti.import('../electron/lowcode/ai.ts')

let pass = 0
let fail = 0
const check = (name, ok, detail = '') => {
  if (ok) pass += 1
  else fail += 1
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`)
}

const fieldOf = (protocol, key) => {
  for (const group of protocol.propsSchema.groups) {
    if (group.fields[key]) return group.fields[key]
  }
  return undefined
}

/* ---------- 1) binding 指向存在但漏标 bindable 的字段 ---------- */
const caseNoBindable = normalizeProtocol(
  {
    name: '漏标模块',
    propsSchema: {
      groups: [
        {
          key: 'content',
          title: '内容',
          fields: {
            items: { type: 'list', title: '列表项', default: [] },
            title: { type: 'string', title: '标题', default: 'x' },
          },
        },
      ],
    },
    render: { engine: 'html', template: '<div>{{props.title}}</div>' },
    data: { accepts: ['http', 'base'], binding: 'items', shape: '数组' },
  },
  'custom',
)
check(
  'binding 指向的字段被补上 bindable（否则面板里没有 ⛓ 按钮）',
  fieldOf(caseNoBindable, 'items')?.bindable === true,
  JSON.stringify(fieldOf(caseNoBindable, 'items')),
)
check(
  'data.binding 保持模型原本的意图，不被改写',
  caseNoBindable.data?.binding === 'items',
  caseNoBindable.data?.binding,
)
check(
  '没被 binding 指到的字段不会被乱加 bindable',
  fieldOf(caseNoBindable, 'title')?.bindable !== true,
  JSON.stringify(fieldOf(caseNoBindable, 'title')),
)

/* ---------- 2) binding 指向不存在的字段 → 落到可绑定的数组属性 ---------- */
const caseGhost = normalizeProtocol(
  {
    name: '幽灵字段',
    propsSchema: {
      groups: [
        {
          key: 'content',
          title: '内容',
          fields: {
            items: { type: 'list', title: '列表项', bindable: true, default: [] },
          },
        },
      ],
    },
    render: { engine: 'html', template: '<div></div>' },
    data: { accepts: ['http'], binding: 'rows', shape: '数组' },
  },
  'custom',
)
check(
  'binding 指向不存在字段时改落到可绑定的数组属性',
  caseGhost.data?.binding === 'items',
  caseGhost.data?.binding,
)

/* ---------- 3) 没有可绑定的数组属性 → binding 清空，不留悬空引用 ---------- */
const caseNone = normalizeProtocol(
  {
    name: '标量模块',
    propsSchema: {
      groups: [
        {
          key: 'content',
          title: '内容',
          fields: { text: { type: 'string', title: '文本', default: 'a' } },
        },
      ],
    },
    render: { engine: 'html', template: '<div>{{props.text}}</div>' },
    data: { accepts: ['base'], binding: 'nope' },
  },
  'custom',
)
check(
  '没有任何可绑定属性时 binding 被清空',
  caseNone.data?.binding === undefined,
  String(caseNone.data?.binding),
)
check(
  '清空 binding 后 data 的其它字段（accepts）仍然完整',
  Array.isArray(caseNone.data?.accepts) && caseNone.data.accepts.length === 1,
  JSON.stringify(caseNone.data),
)

/* ---------- 4) 正常协议：完全不动 ---------- */
const caseOk = normalizeProtocol(
  {
    name: '正常模块',
    propsSchema: {
      groups: [
        {
          key: 'content',
          title: '内容',
          fields: {
            members: { type: 'list', title: '成员', bindable: true, default: [] },
          },
        },
      ],
    },
    render: { engine: 'html', template: '<div></div>' },
    data: { accepts: ['http', 'base'], binding: 'members', shape: '数组' },
  },
  'custom',
)
check(
  '正常协议保持原样（binding 与 bindable 都不变）',
  caseOk.data?.binding === 'members' && fieldOf(caseOk, 'members')?.bindable === true,
)

/* ---------- 5) 没有 data 声明的模块：不凭空造 data ---------- */
const casePlain = normalizeProtocol(
  {
    name: '纯文案',
    propsSchema: {
      groups: [
        {
          key: 'content',
          title: '内容',
          fields: { text: { type: 'string', title: '文本', default: 'a' } },
        },
      ],
    },
    render: { engine: 'html', template: '<div>{{props.text}}</div>' },
  },
  'custom',
)
check(
  '没有 data 声明的模块不会凭空多出 data',
  casePlain.data === undefined,
  JSON.stringify(casePlain.data),
)

/* ---------- 6) 回归：完全空输出仍降级成「可改文字的模块」 ---------- */
const caseEmpty = normalizeProtocol({ name: '空' }, 'custom')
check(
  '完全空输出降级成可改文字的模块',
  caseEmpty.propsSchema.groups.length === 1 &&
    caseEmpty.propsSchema.groups[0].fields.text?.bindable === true &&
    caseEmpty.render.template.includes('props.text'),
  JSON.stringify(caseEmpty.propsSchema),
)

console.log(`\n${pass}/${pass + fail} 通过`)
process.exit(fail ? 1 : 0)
