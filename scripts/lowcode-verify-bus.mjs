/**
 * 验证事件总线（shared/lowcode/bus.ts）的语义。
 *
 * 为什么单独测这一层：它是「模块间通信」的唯一真相，而且有两份实现
 * （这份 TS + dynamic-runtime 里的纯 ES5，产物用）。两份必须行为一致，
 * 所以这里对**语义**下断言，产物那份由 lowcode-verify-bus-browser.mjs 兜。
 *
 * 重点覆盖的都是「出问题时不报错、只是看起来没反应」的地方：
 *  - 同步广播：emit 返回时监听器已经跑完（否则「先 emit 再读结果」会时对时错）
 *  - 匹配：精确名 + '*' 通配
 *  - 一次性：once 只回一次；广播中取消自己不丢别的
 *  - 取消：返回函数 / off(name) / off() 全清
 *  - retain：后注册的监听也能收到之前那次发射（页面先 emit、模块后 on 的解法）
 *  - 隔离：同名的监听分属不同 owner，off 只清自己的
 *  - 容错：监听器抛错不打断后面的监听器
 *  - 重复注册：超过软上限给出警告（事件里反复 on 的典型症状）
 *
 * 用法：node scripts/lowcode-verify-bus.mjs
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
const { createBus, PAGE_OWNER, busOwnerOf, busEventProblem } = await jiti.import(
  '../shared/lowcode/bus.ts',
)

const results = []
const check = (name, ok, detail = '') => {
  results.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  → ${detail}` : ''}`)
}

const blockA = { id: 'blk-a', title: '模块 A', protocolId: 'builtin.list' }
const blockB = { id: 'blk-b', title: '模块 B', protocolId: 'builtin.text' }

/* ---------------------------------------------------------- 基本广播 */
{
  const bus = createBus()
  const seen = []
  bus.on('blk-a', 'ping', (payload, meta) => seen.push({ payload, meta }))
  const count = bus.emit(blockA, 'ping', { value: 1 })

  check('emit 返回命中的监听器数', count === 1, String(count))
  check('监听器被调用', seen.length === 1, String(seen.length))
  check('payload 原样送达', seen[0]?.payload?.value === 1, JSON.stringify(seen[0]?.payload))
  check('meta.from 是发射方模块', seen[0]?.meta?.from?.id === 'blk-a', JSON.stringify(seen[0]?.meta?.from))
  check('meta.scope 为 block', seen[0]?.meta?.scope === 'block', String(seen[0]?.meta?.scope))
  check('meta.seq 从 1 开始', seen[0]?.meta?.seq === 1, String(seen[0]?.meta?.seq))
}

/* ---------------------------------------------------- 同步：emit 返回即跑完 */
{
  const bus = createBus()
  let flag = ''
  bus.on('blk-b', 'sync', (payload) => {
    /* 故意延迟赋值：异步派发的话这行不会在 emit 返回前生效 */
    flag = payload
  })
  bus.emit(blockA, 'sync', 'done')
  check('同步广播：emit 返回时监听器已执行', flag === 'done', flag)
}

/* ---------------------------------------------------------- 通配符 */
{
  const bus = createBus()
  const names = []
  bus.on('blk-a', '*', (_payload, meta) => names.push(meta.name))
  bus.emit(blockA, 'one')
  bus.emit(blockA, 'two')
  check('"*" 能收到任意事件', names.join(',') === 'one,two', names.join(','))
}

/* ---------------------------------------------------------- 一次性 */
{
  const bus = createBus()
  let hits = 0
  bus.on('blk-a', 'once-me', () => { hits += 1 }, true)
  bus.emit(blockA, 'once-me')
  bus.emit(blockA, 'once-me')
  check('once 只回调一次', hits === 1, String(hits))
}

/* --------------------------------------------- 广播中取消自己 / 注册新监听 */
{
  const bus = createBus()
  const order = []
  let offSelf = () => {}
  offSelf = bus.on('blk-a', 'tick', () => {
    order.push('first')
    offSelf()
  })
  bus.on('blk-a', 'tick', () => order.push('second'))
  bus.emit(blockA, 'tick')
  check('广播中取消自己不影响同一轮的其它监听器', order.join(',') === 'first,second', order.join(','))

  const order2 = []
  bus.reset()
  bus.on('blk-b', 'add', () => {
    order2.push('a')
    bus.on('blk-b', 'add', () => order2.push('new'))
  })
  bus.emit(blockA, 'add')
  check('广播中新注册的监听器不在本轮被调用（用切片遍历）', order2.join(',') === 'a', order2.join(','))
}

/* ---------------------------------------------------------- 取消 */
{
  const bus = createBus()
  let hits = 0
  const off = bus.on('blk-a', 'x', () => { hits += 1 })
  bus.emit(blockA, 'x')
  off()
  bus.emit(blockA, 'x')
  check('on 返回的函数能取消监听', hits === 1, String(hits))

  let hits2 = 0
  bus.on('blk-a', 'y', () => { hits2 += 1 })
  bus.on('blk-a', 'y', () => { hits2 += 1 })
  const removed = bus.off('blk-a', 'y')
  bus.emit(blockA, 'y')
  check('off(name) 一次清掉该作用域该事件的全部监听', removed === 2 && hits2 === 0, `removed=${removed} hits=${hits2}`)

  bus.on('blk-a', 'z', () => {})
  bus.on('blk-a', 'w', () => {})
  const all = bus.off('blk-a')
  check('off() 不传名字则清空该作用域全部监听', all === 2, String(all))
}

/* ---------------------------------------------------------- retain */
{
  const bus = createBus()
  bus.emit(null, 'ready', { n: 7 }, { retain: true })
  const got = []
  bus.on('blk-a', 'ready', (payload, meta) => got.push({ payload, meta }))
  check('retain: 后注册的监听立刻收到之前那次发射', got.length === 1, String(got.length))
  check('retain: payload / meta 一致', got[0]?.payload?.n === 7 && got[0]?.meta?.scope === 'page', JSON.stringify(got[0]?.payload))
  bus.emit(null, 'ready', { n: 8 }, { retain: true })
  check('retain: 只保留最近一次', got[got.length - 1]?.payload?.n === 8, String(got.length))

  const bus2 = createBus()
  bus2.emit(null, 'no-retain', 1)
  let hits = 0
  bus2.on('blk-a', 'no-retain', () => { hits += 1 })
  check('不配 retain 时后注册的收不到', hits === 0, String(hits))
}

/* ---------------------------------------------------------- 隔离 */
{
  const bus = createBus()
  const names = []
  bus.on('blk-a', 'shared', () => names.push('a'))
  bus.on('blk-b', 'shared', () => names.push('b'))
  bus.emit(blockA, 'shared')
  check('同名事件会送到所有作用域', names.join(',') === 'a,b', names.join(','))
  bus.off('blk-a', 'shared')
  names.length = 0
  bus.emit(blockA, 'shared')
  check('off 只清自己那一份', names.join(',') === 'b', names.join(','))
}

/* ---------------------------------------------------------- 容错 */
{
  const errors = []
  const bus = createBus({ onError: (error, meta) => errors.push(`${meta.name}:${error.message}`) })
  const order = []
  bus.on('blk-a', 'boom', () => { throw new Error('监听器挂了') })
  bus.on('blk-a', 'boom', () => order.push('still-ran'))
  const count = bus.emit(blockA, 'boom')
  check('一个监听器抛错不影响后面的监听器', order.join(',') === 'still-ran', order.join(','))
  check('错误被 onError 收走', errors.length === 1 && errors[0].startsWith('boom:'), errors.join(' ; '))
  check('返回值仍统计了所有命中的监听器', count === 2, String(count))
}

/* ---------------------------------------------------------- 重复注册警告 */
{
  const warns = []
  const bus = createBus({ onWarn: (message) => warns.push(message) })
  for (let i = 0; i < 21; i += 1) bus.on('blk-a', 'loop', () => {})
  check('超过软上限时给出「疑似反复 on」警告', warns.length === 1, warns[0] ?? '')
  check('警告里点明了取消方式', (warns[0] ?? '').includes('ctx.on'), warns[0]?.slice(0, 40) ?? '')
}

/* ---------------------------------------------------------- 诊断信息 */
{
  const bus = createBus()
  bus.on('blk-a', 'one', () => {})
  bus.on('blk-a', 'two', () => {})
  bus.on(PAGE_OWNER, 'three', () => {})
  const all = bus.all()
  check('all() 列出「谁在听什么」', (all['blk-a'] ?? []).join(',') === 'one,two', JSON.stringify(all))
  check('all() 把页面作用域单列', (all[PAGE_OWNER] ?? []).join(',') === 'three', JSON.stringify(all))
  check('owned() 只列本作用域', bus.owned('blk-a').join(',') === 'one,two', bus.owned('blk-a').join(','))

  bus.emit(blockA, 'one')
  bus.emit(null, 'three')
  const trace = bus.trace()
  check('trace() 记录发射顺序', trace.map((item) => item.name).join(',') === 'one,three', trace.map((item) => item.name).join(','))
  check('trace() 记下了发射方', trace[0].from?.id === 'blk-a' && trace[1].from === null, JSON.stringify(trace.map((item) => item.from?.id ?? null)))
}

/* ---------------------------------------------------------- reset */
{
  const bus = createBus()
  bus.on('blk-a', 'x', () => {})
  bus.emit(null, 'kept', 1, { retain: true })
  bus.reset()
  check('reset() 清空监听', Object.keys(bus.all()).length === 0, JSON.stringify(bus.all()))
  let hits = 0
  bus.on('blk-a', 'kept', () => { hits += 1 })
  check('reset() 清空保留值', hits === 0, String(hits))
  check('reset() 清空发射历史', bus.trace().length === 0, String(bus.trace().length))
}

/* ---------------------------------------------------------- 工具函数 */
{
  check('busOwnerOf 模块返回 id', busOwnerOf(blockA) === 'blk-a', busOwnerOf(blockA))
  check('busOwnerOf 空值返回 page', busOwnerOf(null) === PAGE_OWNER, busOwnerOf(null))
  check('空事件名被判为问题', busEventProblem('') !== '', busEventProblem(''))
  check('带冒号的事件名合法', busEventProblem('order:selected') === '', busEventProblem('order:selected'))
}

/* ---------------------------------------------------------- 空名字容错 */
{
  const warns = []
  const bus = createBus({ onWarn: (message) => warns.push(message) })
  const n = bus.emit(blockA, '   ')
  bus.on('blk-a', '', () => {})
  check('空事件名 emit 返回 0 且给警告', n === 0 && warns.length === 2, warns.join(' ; '))
}

const failed = results.filter((item) => !item.ok)
console.log(`\n${results.length - failed.length}/${results.length} 通过`)
process.exit(failed.length ? 1 : 0)
