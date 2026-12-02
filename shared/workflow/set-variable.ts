
/**
 * 「设置变量」节点的数据模型。
 *
 * 一个节点可以写入**多个**变量：`data.vars = [{ key, valueExpr }, …]`。
 * 早期版本一个节点只能写一个变量，保存在 `data.key` / `data.valueExpr` 两个字段里；
 * 这里统一读成「变量行数组」，让老工作流（没有 `vars`）照常运行，
 * 新节点则以 `vars` 为唯一来源，同时把首行镜像回 `key` / `valueExpr`，
 * 使旧版本客户端 / 已分享的工作流仍能读到至少第一个变量。
 *
 * 为什么不直接用 JSON 对象（`{ name: "abc", hobby: "滑雪" }`）：
 * 画布上的「变量值」是**表达式**而不是字面量（`{{last.result}}`、`{{input.path}}`、
 * `{"a": {{input.n}}}` 这类要按模板求值），塞进一份 JSON 里就得做「字符串 vs 表达式」
 * 的猜测，容易把字面量字符串和模板混为一谈；保留「一行一个变量」也让运行面板、
 * 结束节点输出参数能逐行对应，而不是面对一坨不透明的对象。
 */

export interface WorkflowVariableBinding {
  /** 变量名（下游用 {{variables.变量名}} 引用） */
  key: string
  /** 变量值表达式：JSON 结构、{{input.xxx}} / {{last.result}} 模板或字面量 */
  valueExpr: string
}

function text(value: unknown): string {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return ''
}

/** 兼容模型/手写的几种写法：`vars` / `variables`，值可用 `valueExpr` / `expr` / `value` */
function readRows(raw: unknown): WorkflowVariableBinding[] | null {
  if (!Array.isArray(raw)) return null
  return raw
    .filter((item) => item !== null && typeof item === 'object' && !Array.isArray(item))
    .map((item) => {
      const record = item as Record<string, unknown>
      return {
        key: text(record.key ?? record.name),
        valueExpr: text(record.valueExpr ?? record.expr ?? record.value),
      }
    })
}

/**
 * 从 Agent 工具的节点写法解析变量行（`vars` 数组 / `variables` 映射 / 旧单变量）。
 * 什么都没给时返回 null，让调用方保留 `defaultNodeData` 的默认值。
 *
 * 值允许是非字符串（模型常常直接给对象/数字），统一序列化成 JSON 文本 ——
 * 变量值本身是**表达式字符串**，后续由执行器按模板求值。
 */
export function parseAgentVariableRows(raw: Record<string, unknown>): WorkflowVariableBinding[] | null {
  const vars = raw.vars
  if (Array.isArray(vars)) {
    return vars
      .filter((item) => item !== null && typeof item === 'object' && !Array.isArray(item))
      .map((item) => {
        const record = item as Record<string, unknown>
        return {
          key: text(record.key ?? record.name),
          valueExpr: normalizeAgentValue(record.valueExpr ?? record.expr ?? record.value),
        }
      })
  }

  const mapped = raw.variables
  if (mapped && typeof mapped === 'object' && !Array.isArray(mapped)) {
    const entries = Object.entries(mapped as Record<string, unknown>)
    if (entries.length) {
      return entries.map(([key, value]) => ({ key, valueExpr: normalizeAgentValue(value) }))
    }
  }

  if (raw.key !== undefined || raw.valueExpr !== undefined) {
    return [{
      key: text(raw.key) || 'var',
      valueExpr: text(raw.valueExpr),
    }]
  }

  return null
}

function normalizeAgentValue(value: unknown): string {
  if (value === undefined || value === null) return ''
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

/**
 * 编辑态：原样读出变量行。
 *
 * 与运行态不同，这里**保留空行** —— 点「+ 添加变量」刚追加的空行要能留在面板上，
 * 否则输入框会在下一次渲染时立刻消失。空行由运行态过滤，不影响执行。
 */
export function parseVariableBindings(data: Record<string, unknown>): WorkflowVariableBinding[] {
  const rows = readRows(data.vars)
  // 显式写了 vars（哪怕是空数组）就以它为准：用户把行删光后不应该让旧字段「复活」
  if (rows) return rows
  if (!('key' in data) && !('valueExpr' in data)) return [{ key: '', valueExpr: '' }]
  return [{ key: text(data.key), valueExpr: text(data.valueExpr) }]
}

/**
 * 运行态：只保留变量名非空的行（空行是还没填完的行，不写变量）。
 *
 * 老节点没有 `vars` 时沿用原行为：变量名留空回落成 `var`。
 */
export function resolveVariableBindings(data: Record<string, unknown>): WorkflowVariableBinding[] {
  const rows = readRows(data.vars)
  if (!rows) {
    return [{ key: text(data.key).trim() || 'var', valueExpr: text(data.valueExpr) }]
  }

  const result: WorkflowVariableBinding[] = []
  for (const row of rows) {
    const key = row.key.trim()
    if (!key) continue
    result.push({ key, valueExpr: row.valueExpr })
  }
  return result
}

/**
 * 把变量行写回节点 data：`vars` 为唯一来源，同时镜像首行到旧的 `key` / `valueExpr`。
 * 返回传入的 data（原地写入），便于在构造节点数据时链式使用。
 */
export function writeVariableBindings(
  data: Record<string, unknown>,
  rows: WorkflowVariableBinding[],
): Record<string, unknown> {
  const vars = rows.map((row) => ({ key: row.key, valueExpr: row.valueExpr }))
  const first = vars[0]
  data.vars = vars
  data.key = first?.key ?? ''
  data.valueExpr = first?.valueExpr ?? ''
  return data
}

/**
 * 把「填入示例」的变量合并进当前行：
 * 同名变量只更新它的取值（不重复追加），新名字追加到末尾。
 * 合并前先扔掉完全空白的行，避免示例旁边留着一个空壳。
 */
export function mergeVariableBindings(
  current: WorkflowVariableBinding[],
  incoming: WorkflowVariableBinding[],
): WorkflowVariableBinding[] {
  const kept = current.filter((row) => row.key.trim() || row.valueExpr.trim())
  const next = kept.map((row) => ({ ...row }))

  for (const item of incoming) {
    const key = item.key.trim()
    if (!key) continue
    const index = next.findIndex((row) => row.key.trim() === key)
    if (index >= 0) next[index] = { ...next[index], valueExpr: item.valueExpr }
    else next.push({ key: item.key, valueExpr: item.valueExpr })
  }

  return next.length ? next : [{ key: '', valueExpr: '' }]
}

/** 读节点里所有变量名（去重、保序），供结束节点输出参数等场景列举 */
export function listVariableKeys(data: Record<string, unknown>): string[] {
  const keys: string[] = []
  for (const row of resolveVariableBindings(data)) {
    if (!keys.includes(row.key)) keys.push(row.key)
  }
  return keys
}
