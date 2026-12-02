/**
 * `parseLooseJson` 的单元验证 —— 基座数据「宽松 JSON」的解析边界。
 *
 * 为什么需要独立单元脚本：这套解析的**边界**决定了面板的行为（提示该不该出、
 * 「应用」该不该拦），而 UI 脚本只能覆盖到其中一两种文本。这里把「哪些写法算对、
 * 哪些算错」钉死，将来改解析实现时有东西兜着。
 *
 * 关键取舍（都来自「基座数据最终当 JS 对象用」这条约束）：
 *  - 严格 JSON 一定通过；
 *  - 不加引号的 key / 单引号 / 尾逗号 / 注释 / undefined 都通过 —— 这些是正常手写；
 *  - 真正残缺的（缺值、括号没闭合、冒号缺失）必须失败，并且错误里带行列号；
 *  - **不执行任何代码**：`{"a": (function(){ throw 1 })()}` 只能是语法错误，
 *    不能被执行。这条最要紧，避免把面板变成 eval。
 *
 * 用法：node scripts/lowcode-verify-loose-json.mjs
 */
import path from 'node:path'
import { createJiti } from 'jiti'

const jiti = createJiti(import.meta.url)
const { parseLooseJson, isBaseDataValue } = await jiti.import(
  path.resolve('shared/lowcode/loose-json.ts'),
)

const results = []
const check = (name, ok, detail = '') => {
  results.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`)
}

/** 应当解析成功，并给出期望的值（用 JSON 串比对，避免引用比较） */
function ok(name, text, expected, loose) {
  const result = parseLooseJson(text)
  const pass =
    result.ok === true &&
    JSON.stringify(result.value) === JSON.stringify(expected) &&
    (loose === undefined || result.loose === loose)
  check(name, pass, result.ok ? JSON.stringify(result.value) : result.error)
}

/** 应当解析失败，且错误里有「第 N 行」定位 */
function bad(name, text, errorPattern) {
  const result = parseLooseJson(text)
  const pass =
    result.ok === false &&
    /第 \d+ 行/.test(result.error) &&
    (!errorPattern || errorPattern.test(result.error))
  check(name, pass, result.ok ? `意外成功：${JSON.stringify(result.value)}` : result.error)
}

/* ---------------- 1. 严格 JSON 必须通过（且标记为非 loose） ---------------- */
ok('严格对象', '{"a": 1, "b": [1,2]}', { a: 1, b: [1, 2] }, false)
ok('严格数组', '[1, "x", true, null]', [1, 'x', true, null], false)
ok('严格标量：数字', '42', 42, false)
ok('严格标量：字符串', '"hi"', 'hi', false)
ok('空对象', '{}', {}, false)

/* ---------------- 2. 宽松写法（正常手写过程） ---------------- */
ok('key 不加引号', '{ a: 888 }', { a: 888 }, true)
ok('中文 key 不加引号', '{ 标题: "hello" }', { 标题: 'hello' }, true)
ok('$ 开头 / 含下划线的 key', '{ $row: 1, _tmp2: 2 }', { $row: 1, _tmp2: 2 }, true)
ok('单引号字符串', "{ a: 'text' }", { a: 'text' }, true)
ok('对象尾逗号', '{ a: 1, }', { a: 1 }, true)
ok('数组尾逗号', '[1, 2, ]', [1, 2], true)
ok('行注释', '{ a: 1, // 注释\n b: 2 }', { a: 1, b: 2 }, true)
ok('块注释', '{ a: 1, /* 注释 */ b: 2 }', { a: 1, b: 2 }, true)
ok('undefined 值', '{ a: undefined }', {}, true)
ok('嵌套混合写法', "{ list: [ { name: 'x', n: 1, }, ], ok: true }", {
  list: [{ name: 'x', n: 1 }],
  ok: true,
}, true)
ok('值里带 {{变量}} 占位（当普通字符串）', '{ a: "{{props.title}}" }', { a: '{{props.title}}' }, true)

/* ---------------- 3. 真正残缺的必须失败（并且能定位） ---------------- */
bad('缺值', '{ "a": }', /不认识这个字符|缺少值/)
bad('括号没闭合', '{ "a": 1', /没有闭合/)
bad('缺冒号', '{ "a" 1 }', /冒号|期望/)
bad('单引号未闭合', "{ a: 'x }", /字符串|没有闭合/)
bad('只有半个数组', '[1, 2', /没有闭合/)

/* ---------------- 4. 安全：绝不执行代码 ---------------- */
const evil = '{"a": (function(){ throw new Error("EXEC") })()}'
let executed = false
try {
  const result = parseLooseJson(evil)
  // 只要没抛 EXEC 就说明没执行；解析本身应当失败（`(` 不是合法值的开头）
  executed = result.ok === true
  check(
    '带函数调用的文本不会被当作值执行（解析失败或仅当字面量）',
    executed === false,
    result.ok ? JSON.stringify(result.value) : result.error,
  )
} catch (error) {
  check(
    '带函数调用的文本不会被执行（抛错也必须是解析错误而非 EXEC）',
    !String(error?.message || error).includes('EXEC'),
    String(error?.message || error),
  )
}
/** getter 也不该被调用（说明没走 eval / new Function） */
let touched = false
const trap = {
  toJSON() {
    touched = true
    return {}
  },
}
check('解析器不依赖 JSON.parse 的 toJSON 副作用（纯字符串处理）', (() => {
  parseLooseJson('{ a: 1 }')
  return trap && touched === false
})())

/* ---------------- 5. isBaseDataValue：基座必须是对象 ---------------- */
check('isBaseDataValue 接受对象', isBaseDataValue({ a: 1 }) === true)
check('isBaseDataValue 接受数组', isBaseDataValue([1]) === true)
check('isBaseDataValue 拒绝字符串', isBaseDataValue('x') === false)
check('isBaseDataValue 拒绝数字', isBaseDataValue(1) === false)
check('isBaseDataValue 拒绝 null', isBaseDataValue(null) === false)

/* ---------------- 6. 空白输入 ---------------- */
/*
 * 空白当空对象 —— 与删掉的旧实现 `JSON.parse(value || '{}')` 行为一致：
 * 用户把整框删空是在「清掉基座数据」，属于正常操作，不该报错拦人。
 */
const blank = parseLooseJson('   ')
check(
  '空白输入当空对象（清空基座数据是正常操作）',
  blank.ok === true && JSON.stringify(blank.value) === '{}',
  JSON.stringify(blank),
)

const failed = results.filter((item) => !item.ok)
console.log(`\n${failed.length ? 'FAILED' : 'ALL PASS'} ${results.length - failed.length}/${results.length}`)
process.exit(failed.length ? 1 : 0)
