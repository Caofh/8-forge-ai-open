/**
 * 工具节点输出的结构化处理（目前只服务 `run_javascript`）。
 *
 * `run_javascript` 拿到的是**字符串**：脚本里 `console.log({a: 1})`、或者
 * `console.log(JSON.stringify(x))`，工具层都只会把文本原样交回来。于是下游要么
 * 再串一个 run_javascript 去 `JSON.parse(last.result)`，要么就只能拿一段 JSON 文本。
 *
 * 这里把「以 { 或 [ 开头的文本」解析成真正的结构，并把对象的字段**打散进节点输出**
 * （下游 `{{last.a}}` 直接可用），但**不覆盖**节点自己的运行信息字段
 * （ok / toolName / arguments / result / resultValue），否则下游按 `{{last.result}}`
 * 取原始回显的老工作流会突然拿到对象。
 */

/**
 * 工具节点输出里的「运行信息字段」，结构化展开时不会被同名键覆盖。
 *
 * - `ok` / `toolName` / `arguments` / `result` / `resultValue`：面板与下游引用的既有契约；
 * - `workflowId` / `workflowName` / `runId`：`run_workflow` 工具节点的输出字段；
 * - `final` / `finalValue`：**结束节点的定位键**。`run-summary.ts` 的 `findEndNodeOutput`
 *   靠 `'final' in output` 认出结束节点，`getWorkflowRunResultValue` 靠 `finalValue` 取结果；
 *   `end-output.ts` 的 `pickDefaultEndOutput` / `pickUpstreamResultValue` 也会误读这两个键。
 *   所以它们必须留在保留表里 —— 否则一段 `console.log({final: '...'})` 会让
 *   「工具节点 → 结束节点」这条链把**工具节点自己**当成结束节点，或者让 final 取到
 *   用户脚本里的同名字段而不是上游的 result 回显。
 * - `outputKey` / `results`：`end-output.ts` 的 `pickDefaultEndOutput` 取值顺序是
 *   `results → result → content → outputKey`，`results` 排在 `result` **前面**。
 *   不挡掉它，一段 `console.log({results: [1,2]})` 会让结束节点的 `final` 从小写
 *   原文变成这个数组。
 * - `__proto__` / `constructor` / `prototype`：来自用户脚本的 JSON，展开时必须挡掉，
 *   不能让它去碰对象原型链。
 * - `toString`：同理来自用户脚本。JSON 里的 `toString` 是**字符串**（不可调用），
 *   一旦成为节点输出自己的键，整个 node output 的 `String(obj)` 就会抛
 *   `Cannot convert object to primitive value`；`executor.ts` 的 `evaluateCondition`
 *   正是对非字符串值走 `String(value)`，外层 catch 会把它吞成 `false` ——
 *   于是条件节点静默走错分支。`valueOf` / `toJSON` 不需要挡：`String()` 会回落到
 *   原型上仍可调用的方法，实测无影响。
 */
export const TOOL_OUTPUT_META_KEYS = [
  'ok',
  'toolName',
  'arguments',
  'result',
  'resultValue',
  'workflowId',
  'workflowName',
  'runId',
  'final',
  'finalValue',
  'outputKey',
  'results',
  '__proto__',
  'constructor',
  'prototype',
  'toString',
] as const

const TOOL_OUTPUT_META_KEY_SET = new Set<string>(TOOL_OUTPUT_META_KEYS)

export function isToolOutputMetaKey(key: string): boolean {
  return TOOL_OUTPUT_META_KEY_SET.has(key)
}

/**
 * 判断 run_javascript 的文本输出能否当成 JSON 结构使用。
 *
 * 只认 `{` / `[` 开头的输出：`console.log('a', 'b')` 这类多参数拼接的普通文本
 * 不该被当成 JSON 尝试（也解析不出来），避免把一句提示语吞成结构。
 */
export function parseJsJsonOutput(raw: string): { parsed: true; value: unknown } | { parsed: false } {
  const text = raw.trim()
  if (!text) return { parsed: false }
  const first = text[0]
  if (first !== '{' && first !== '[') return { parsed: false }
  try {
    return { parsed: true, value: JSON.parse(text) }
  } catch {
    return { parsed: false }
  }
}

/**
 * 把 run_javascript 的结构化输出打散成「可以直接注入节点输出」的字段。
 *
 * - 对象：按 key 展开成同级字段（`{a: 1, b: 2}` → `a` / `b`），下游用 `{{last.a}}`。
 * - 数组：不按下标展开（`{{last.0}}` 既不好读也会与真字段撞名），改为给
 *   `items` + `count` 两个字段，循环节点直接连 `{{last.items}}`。
 *
 * 与运行信息字段（`result` / `resultValue` / `ok` …）同名的 key **不展开**：那几项
 * 是既有工作流的契约（`{{last.result}}` 永远是原始回显文本），不能被一次展开改类型；
 * 用户 script 里真的输出这些 key 时，值仍能在「输出原始数据」里看到。
 *
 * 返回 null 表示「没什么可展开的」。
 */
export function spreadJsOutputFields(value: unknown): Record<string, unknown> | null {
  if (Array.isArray(value)) {
    return { items: value, count: value.length }
  }
  if (!value || typeof value !== 'object') return null

  const fields: Record<string, unknown> = {}
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (isToolOutputMetaKey(key)) continue
    fields[key] = child
  }
  return Object.keys(fields).length ? fields : null
}

/** 节点输出里属于「展开字段」的那些键（渲染层展示用） */
export function listSpreadOutputKeys(output: Record<string, unknown> | null | undefined): string[] {
  if (!output) return []
  return Object.keys(output).filter((key) => !isToolOutputMetaKey(key))
}
