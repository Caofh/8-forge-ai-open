/**
 * 验证「总线静态检查」这一层（shared/lowcode/scan.ts）。
 *
 * 这三件事都属于「运行时不报错、界面没反应」的问题，只能靠静态扫描 + 交叉比对：
 *  1. emit 的名字没人听（名字打错）；
 *  2. 事件里注册 ctx.on（点一次多一个监听器，效果翻倍）；
 *  3. 发射历史要带「命中几个监听器」这一列。
 *
 * 重点守的是「不误报」：扫描器一旦误报，用户就会学会无视它，
 * 那这套检查等于没做。所以每条都配了「不该报警」的反例。
 *
 * 用法：node scripts/lowcode-verify-bus-scan.mjs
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

const {
  stripCodeComments,
  scanBusCalls,
  codeUnitsOf,
  eventOnRisks,
  deadEmitNames,
  blockBusNames,
} = await jiti.import('../shared/lowcode/scan.ts')
const { createBus, busPayloadPreview } = await jiti.import('../shared/lowcode/bus.ts')

const results = []
const check = (name, ok, detail = '') => {
  results.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  → ${detail}` : ''}`)
}

/* ------------------------------------------------------ 注释剥离 */
{
  check('行注释被剥掉', stripCodeComments("ctx.emit('a') // ctx.emit('b')").includes("'a'")
    && !stripCodeComments("ctx.emit('a') // ctx.emit('b')").includes("emit('b')"),
  stripCodeComments("ctx.emit('a') // ctx.emit('b')"))
  check('块注释被剥掉', !stripCodeComments("/* ctx.on('x') */ ctx.emit('a')").includes("on('x')"))
  check('URL 字符串里的 // 被保住', stripCodeComments("const u = 'https://a.com/x'").includes('https://a.com/x'))
  check('转义引号不会提前结束字符串', stripCodeComments("const s = 'it\\'s ctx.emit(\\'x\\')'").includes("it\\'s"))
  check('模板字符串整体保留', stripCodeComments('const t = `a ${b} // not comment`').includes('// not comment'))
}

/* ------------------------------------------------------ 基础扫描 */
{
  const scan = scanBusCalls("ctx.emit('row-picked', row); ctx.on('ready', fn); ctx.once('go', fn)")
  check('扫出 emit 名字', scan.emits.join(',') === 'row-picked', scan.emits.join(','))
  check('扫出 on / once 名字', scan.listens.join(',') === 'ready,go', scan.listens.join(','))
  check('hasRegister 为 true', scan.hasRegister === true, String(scan.hasRegister))
}

{
  const scan = scanBusCalls('ctx.emit(\'a\'); ctx.emit("a"); ctx.emit(`a`)')
  check('同名去重（三种引号算同一个）', scan.emits.length === 1, scan.emits.join(','))
}

{
  const scan = scanBusCalls("ctx\n  .emit(\n    'wrapped'\n  )")
  check('跨行 / 空白的链式调用能扫到', scan.emits[0] === 'wrapped', scan.emits.join(','))
}

{
  const scan = scanBusCalls("ctx.off('gone')")
  check('ctx.off 不算注册', scan.hasRegister === false, String(scan.hasRegister))
  check('ctx.off 的名字进入监听名单', scan.listens.includes('gone'), scan.listens.join(','))
  check('hasOff 为 true', scan.hasOff === true, String(scan.hasOff))
}

{
  const scan = scanBusCalls("ctx.emit('*'); ctx.on('*', fn)")
  check('通配符保留在监听名单里（deadEmit 靠它兜底）', scan.listens.includes('*'), scan.listens.join(','))
}

{
  check('注释里的 emit 不算真发射', scanBusCalls("// ctx.emit('ghost')").emits.length === 0,
    scanBusCalls("// ctx.emit('ghost')").emits.join(','))
  check('字符串里的 ctx.emit 不算（模板文案）', scanBusCalls("ctx.toast('用 ctx.emit(\"x\") 广播')").emits.length === 0,
    scanBusCalls("ctx.toast('用 ctx.emit(\"x\") 广播')").emits.join(','))
  check('动态拼接的名字扫不到、也不报错', scanBusCalls("ctx.emit('row-' + id)").emits.length === 0,
    scanBusCalls("ctx.emit('row-' + id)").emits.join(','))
  check('别的对象上的 emit 不算（this.emit）', scanBusCalls("this.emit('x')").emits.length === 0,
    scanBusCalls("this.emit('x')").emits.join(','))
  check('myctx.emit 不算（前缀必须是独立 ctx）', scanBusCalls("myctx.emit('x')").emits.length === 0,
    scanBusCalls("myctx.emit('x')").emits.join(','))
}

/* ------------------------------------------------------ 代码摊平 */
{
  const page = {
    name: 'p',
    blocks: [
      {
        id: 'b1',
        title: '标题',
        protocolId: 'builtin.heading',
        props: {},
        initCode: "ctx.on('page-ready', fn)",
        events: [
          { id: 'e1', trigger: 'click', target: 'heading.main', code: "ctx.emit('clicked')" },
          { id: 'e2', trigger: 'hover', target: 'heading.sub', code: '   ' },
        ],
      },
      { id: 'b2', title: '列表', protocolId: 'builtin.list', props: {}, events: [] },
    ],
    initCode: "ctx.on('row-picked', fn)",
  }
  const units = codeUnitsOf(page)
  check('摊平后包含页面代码 + 模块代码 + 事件代码', units.length === 3, String(units.length))
  check('空代码被跳过', !units.some((unit) => unit.id.startsWith('b1#e2')), units.map((u) => u.id).join(','))
  check('事件标签带触发方式', units.some((unit) => unit.label === '标题 · 点击'), units.map((u) => u.label).join(' | '))
  check('页面代码标签为 page', units.some((unit) => unit.kind === 'init' && unit.blockId === null))
}

/* ------------------------------------------------------ 事件里 ctx.on 的风险 */
{
  const page = {
    name: 'p',
    blocks: [
      {
        id: 'b1',
        title: '列表',
        protocolId: 'builtin.list',
        props: {},
        events: [
          { id: 'e1', trigger: 'click', target: 'list.row', code: "ctx.on('picked', function () {})" },
          { id: 'e2', trigger: 'click', target: 'list.row', code: "ctx.emit('picked')" },
        ],
      },
    ],
  }
  const risks = eventOnRisks(page)
  check('能抓到「事件里 ctx.on」', risks.length === 1, JSON.stringify(risks))
  check('风险项点名到具体事件', risks[0]?.label === '列表 · 点击', risks[0]?.label ?? '')
  check('风险项带事件名', (risks[0]?.names ?? []).includes('picked'), JSON.stringify(risks[0]?.names))
  check('没配 ctx.off 时报 hasOff=false', risks[0]?.hasOff === false, String(risks[0]?.hasOff))
}

{
  const page = {
    name: 'p',
    blocks: [{
      id: 'b1',
      title: '列表',
      protocolId: 'builtin.list',
      props: {},
      events: [{ id: 'e1', trigger: 'click', target: 'x', code: "const off = ctx.on('picked', fn); off()" }],
    }],
  }
  check('事件里注册但同一段里也取消，仍标记为风险（注册动作本身仍会累积）',
    eventOnRisks(page).length === 1, JSON.stringify(eventOnRisks(page)))
}

/* ------------------------------------------------------ 「发射了但没人听」 */
{
  const page = {
    name: 'p',
    blocks: [{
      id: 'b1',
      title: '列表',
      protocolId: 'builtin.list',
      props: {},
      events: [{ id: 'e1', trigger: 'click', target: 'x', code: "ctx.emit('row-pick')" }],
    }],
    initCode: "ctx.on('row-picked', fn)",
  }
  const dead = deadEmitNames(page, {})
  check('名字打错时被判为「没人听」', dead.length === 1 && dead[0].name === 'row-pick', JSON.stringify(dead))
  check('给出是谁在发射', (dead[0]?.from ?? []).includes('列表 · 点击'), JSON.stringify(dead[0]?.from))
}

{
  const page = {
    name: 'p',
    blocks: [{
      id: 'b1',
      title: '列表',
      protocolId: 'builtin.list',
      props: {},
      events: [{ id: 'e1', trigger: 'click', target: 'x', code: "ctx.emit('row-picked')" }],
    }],
    initCode: "ctx.on('row-picked', fn)",
  }
  check('名字对上时不报警', deadEmitNames(page, {}).length === 0, JSON.stringify(deadEmitNames(page, {})))
}

{
  const page = {
    name: 'p',
    blocks: [{
      id: 'b1',
      title: '列表',
      protocolId: 'builtin.list',
      props: {},
      events: [{ id: 'e1', trigger: 'click', target: 'x', code: "ctx.emit('dynamic-only')" }],
    }],
  }
  check('运行时注册了同名监听时不报警（覆盖动态注册）',
    deadEmitNames(page, { 'some-block': ['dynamic-only'] }).length === 0,
    JSON.stringify(deadEmitNames(page, { 'some-block': ['dynamic-only'] })))
}

{
  const page = {
    name: 'p',
    blocks: [{
      id: 'b1',
      title: '列表',
      protocolId: 'builtin.list',
      props: {},
      events: [{ id: 'e1', trigger: 'click', target: 'x', code: "ctx.emit('anything')" }],
    }],
  }
  check('有 * 通配监听时不报警', deadEmitNames(page, { page: ['*'] }).length === 0,
    JSON.stringify(deadEmitNames(page, { page: ['*'] })))
  check('静态代码里的 * 也生效', deadEmitNames({ ...page, initCode: "ctx.on('*', fn)" }, {}).length === 0,
    JSON.stringify(deadEmitNames({ ...page, initCode: "ctx.on('*', fn)" }, {})))
}

{
  const page = {
    name: 'p',
    blocks: [{
      id: 'b1',
      title: '列表',
      protocolId: 'builtin.list',
      props: {},
      events: [{ id: 'e1', trigger: 'click', target: 'x', code: "ctx.emit('a'); ctx.emit('b')" }],
    }],
  }
  const dead = deadEmitNames(page, {})
  check('多个未监听的名字都列出', dead.map((item) => item.name).join(',') === 'a,b', JSON.stringify(dead))
}

/* ------------------------------------------------------ 模块级清单 */
{
  const block = {
    id: 'b1',
    title: '列表',
    protocolId: 'builtin.list',
    props: {},
    initCode: "ctx.on('ready', fn)",
    events: [
      { id: 'e1', trigger: 'click', target: 'x', code: "ctx.emit('picked')" },
      { id: 'e2', trigger: 'click', target: 'x', code: "ctx.on('other', fn)" },
      { id: 'e3', trigger: 'hover', target: 'x', code: "ctx.emit('picked')" },
    ],
  }
  const names = blockBusNames(block)
  check('模块 emit 清单去重', names.emits.join(',') === 'picked', names.emits.join(','))
  check('模块 listen 清单含初始化代码与事件里的', names.listens.join(',') === 'ready,other', names.listens.join(','))
  check('统计事件里注册监听的条数', names.eventRegisters === 1, String(names.eventRegisters))
}

/* ------------------------------------------------------ 运行时的命中数 / 预览 */
{
  const bus = createBus()
  bus.on('blk-b', 'hit', () => {})
  bus.on('blk-b', 'hit', () => {})
  bus.emit({ id: 'blk-a', title: 'A', protocolId: 'builtin.list' }, 'hit', { row: 1 })
  const trace = bus.trace()
  check('trace 记录命中数', trace[0]?.listeners === 2, JSON.stringify(trace[0]))
  check('trace 记录 payload 预览', trace[0]?.preview === '{"row":1}', trace[0]?.preview ?? '')

  bus.emit(null, 'nobody')
  const last = bus.trace().at(-1)
  check('没人听时命中数为 0（不是 undefined）', last?.listeners === 0, JSON.stringify(last))
}

{
  check('preview: 字符串原样', busPayloadPreview('abc') === 'abc', busPayloadPreview('abc'))
  check('preview: null 显示 null', busPayloadPreview(null) === 'null', busPayloadPreview(null))
  check('preview: undefined 为空串', busPayloadPreview(undefined) === '', JSON.stringify(busPayloadPreview(undefined)))
  check('preview: 长字符串被截断', busPayloadPreview('x'.repeat(200)).endsWith('…'),
    busPayloadPreview('x'.repeat(200)).length + '')
  check('preview: 数字', busPayloadPreview(42) === '42', busPayloadPreview(42))
  const circular = {}
  circular.self = circular
  check('preview: 循环引用不抛错', typeof busPayloadPreview(circular) === 'string', busPayloadPreview(circular))
}

/* ------------------------------------------------------ reset 后历史清空 */
{
  const bus = createBus()
  bus.emit(null, 'x')
  bus.reset()
  check('reset 清空 trace（避免上一轮的命中数被当成这一轮）', bus.trace().length === 0, String(bus.trace().length))
}

const failed = results.filter((item) => !item.ok)
console.log(`\n${results.length - failed.length}/${results.length} 通过`)
process.exit(failed.length ? 1 : 0)
