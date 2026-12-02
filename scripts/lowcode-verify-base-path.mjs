/**
 * 验证「基座数据源两层路径」的诊断与修复。
 *
 * 场景来自真实工单：基座里是 `{ titleMain: 888 }`，用户新建了一个基座数据源、
 * 把它的「基座取值路径」填成 `main-data`（一个不存在的 key），再在标题模块里
 * 把主标题绑定到同一个基座源、路径填 `titleMain`。结果画布上是默认的「标题」，
 * 用户找不到原因 —— 因为第一层就取空了，而且没有任何提示。
 *
 * 这里跑的是仓库里的真实实现（jiti 直载 TS），不是另写一份逻辑。
 *
 * 用法：node scripts/lowcode-verify-base-path.mjs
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

/** 复刻 useLowCodePage 里基座源的求值（resolved[id].data + notice） */
function resolveBaseSource(baseData, sourcePath) {
  const value = utils.getByPath(baseData, sourcePath)
  return {
    ok: true,
    data: value,
    notice: utils.pathMissNotice(value, sourcePath, baseData, 'base'),
  }
}

/** 复刻 resolveProp 对基座源的取值（数据源 → 模块绑定，两层依次取） */
function resolveBoundProp(source, blockPath) {
  return utils.getByPath(source.data, blockPath)
}

const baseData = { titleMain: 888 }

console.log('===== 用户的原始配置：基座源路径 = "main-data"（不存在） =====')
const broken = resolveBaseSource(baseData, 'main-data')
check('① 基座源自身取到 undefined', broken.data, undefined)
check(
  '② 给出「路径没命中 + 基座现有字段」提示',
  broken.notice,
  '取值路径「main-data」没有命中，基座现有字段：titleMain',
)
check('③ 模块绑定再取 titleMain 仍然是空', resolveBoundProp(broken, 'titleMain'), undefined)

console.log('\n===== 修复方式 A：基座源路径留空（推荐） =====')
const fixedEmpty = resolveBaseSource(baseData, '')
check('① 基座源拿到整份基座', fixedEmpty.data, { titleMain: 888 })
check('② 不再有误导性提示', fixedEmpty.notice, undefined)
check('③ 模块绑定取到 888', resolveBoundProp(fixedEmpty, 'titleMain'), 888)

console.log('\n===== 修复方式 B：基座源直指字段、模块路径留空 =====')
const fixedDirect = resolveBaseSource(baseData, 'titleMain')
check('① 基座源拿到 888', fixedDirect.data, 888)
check('② 无提示', fixedDirect.notice, undefined)
check('③ 模块路径留空 → 直接用数据源的值', resolveBoundProp(fixedDirect, ''), 888)

console.log('\n===== 不应误报的三种合法情况 =====')
const emptyArray = resolveBaseSource({ list: [] }, 'list')
check('① 空数组是合法结果，不提示', emptyArray.notice, undefined)
const zero = resolveBaseSource({ count: 0 }, 'count')
check('② 数字 0 是合法结果，不提示', zero.notice, undefined)
const nested = resolveBaseSource({ user: { profile: { name: 'A' } } }, 'user.profile')
check('③ 嵌套路径能取到', nested.data, { name: 'A' })
check('④ 嵌套路径不提示', nested.notice, undefined)

console.log(`\n${pass}/${pass + fail} 通过`)
process.exit(fail ? 1 : 0)
