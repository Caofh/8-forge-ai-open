import { WorkflowErrors } from './errors'
import type { WorkflowDefinition } from './types'

/** 找到开始节点（工作流唯一入口） */
function findStartNode(workflow: WorkflowDefinition) {
  return workflow.nodes.find((node) => node.type === 'start') ?? null
}

function parseJsonObject(raw: unknown, errorKey: string): Record<string, unknown> {
  const text = String(raw ?? '').trim()
  if (!text) return {}

  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new Error(errorKey)
  }

  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(errorKey)
  }

  return parsed as Record<string, unknown>
}

/** 任意 JSON 文本 → 对象；空文本视为 {}。用于引用方（预设任务 / 定时任务）的选填参数。 */
export function parseRunInputJson(raw: unknown): Record<string, unknown> {
  return parseJsonObject(raw, WorkflowErrors.INVALID_CALLER_INPUT)
}

/** 从开始节点 data.input（JSON 字符串）解析工作流运行参数 */
export function parseWorkflowRunInput(workflow: WorkflowDefinition): Record<string, unknown> {
  return parseJsonObject(findStartNode(workflow)?.data?.input, WorkflowErrors.INVALID_RUN_INPUT)
}

function readPath(root: unknown, path: string): unknown {
  let current: unknown = root
  for (const part of path.split('.')) {
    if (current == null || typeof current !== 'object') return undefined
    current = (current as Record<string, unknown>)[part]
  }
  return current
}

/**
 * 对「运行参数」里的值做模板求值。
 *
 * - 整个字符串就是 `{{path}}` → 直接返回原值（保留对象 / 数字 / 布尔类型）
 * - 字符串内含 `{{path}}` → 字符串插值；解析不到则留空
 * - 数组 / 对象 → 递归
 * - 整个值是模板但解析不到（如外部没传）→ 原样保留，方便在运行面板里看出是参数缺失而非配错
 */
export function resolveRunInputTemplateValue(
  value: unknown,
  context: Record<string, unknown>,
): unknown {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    const whole = trimmed.match(/^\{\{(.+)\}\}$/)
    if (whole) {
      const resolved = readPath(context, whole[1].trim())
      return resolved === undefined ? value : resolved
    }

    return value.replace(/\{\{([^}]+)\}\}/g, (_, raw: string) => {
      const resolved = readPath(context, raw.trim())
      if (resolved === undefined || resolved === null) return ''
      if (typeof resolved === 'string') return resolved
      return JSON.stringify(resolved)
    })
  }

  if (Array.isArray(value)) {
    return value.map((item) => resolveRunInputTemplateValue(item, context))
  }

  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, child]) => [
        key,
        resolveRunInputTemplateValue(child, context),
      ]),
    )
  }

  return value
}

/**
 * 从开始节点「运行参数」里提取它对「引用方传入参数」的引用名（如 para）。
 *
 * 用途：引用方（项目预设任务 / 定时任务）选中这条工作流时，提示它该传哪些字段。
 * 只做正则收集 `{{last.x}}` / `{{input.x}}`，不做求值——引用方只是需要一份提示。
 */
export function getWorkflowCallerParamNames(workflow: WorkflowDefinition): string[] {
  let raw = ''
  try {
    raw = JSON.stringify(parseWorkflowRunInput(workflow))
  } catch {
    return []
  }

  const names = new Set<string>()
  for (const match of raw.matchAll(/\{\{\s*(?:last|input)\.([A-Za-z0-9_$-]+)[^}]*\}\}/g)) {
    names.add(match[1])
  }
  return [...names]
}

/** 「追加传入参数」示例骨架里用的示例值（可直接执行，如 pwd） */
const CALLER_INPUT_SAMPLE_VALUE = 'pwd'

/**
 * 引用方（项目预设任务 / 定时任务）「追加传入参数」编辑框的示例骨架。
 *
 * - 开始节点声明了 `{{last.x}}` / `{{input.x}}` 时，按声明的字段名给出同名示例；
 * - 没有声明、或工作流详情还没拉回来时，给一份 `{"para": "pwd"}` 的通用示例。
 *
 * 值统一用可执行示例值 `pwd`，不再填 `{{x}}`——`{{x}}` 看着像模板，容易被误认为
 * 还要再引用一次，默认填好后直接点执行即可跑通。
 */
export function buildWorkflowCallerInputSample(
  workflow: WorkflowDefinition | null | undefined,
): string {
  const names = workflow ? getWorkflowCallerParamNames(workflow) : []
  const sample = names.length
    ? Object.fromEntries(names.map((name) => [name, CALLER_INPUT_SAMPLE_VALUE]))
    : { para: CALLER_INPUT_SAMPLE_VALUE }
  return JSON.stringify(sample, null, 2)
}

/**
 * 合成一次运行的最终入参。
 *
 * 场景：这条工作流在本系统内被其它模块（项目预设任务、定时任务…）引用时，
 * 引用方可以在运行时传入任意 JSON 参数（external）。开始节点的「运行参数」里
 * 既可以直接写字面量，也可以用 `{{last.xxx}}` / `{{input.xxx}}` 引用引用方传入的字段
 * （两个名字指向同一份参数，写法都不至于让用户困惑）。
 *
 * 优先级（后者覆盖前者）：开始节点运行参数（含模板求值结果）→ 引用方传入的参数。
 * 引用方传参最直接，因此同名时以引用方为准。
 *
 * builtinContext 是主进程注入的机器相关值（如 homeDir），仅参与模板求值，
 * 保证开始节点里写 {{input.homeDir}} 与下游节点的行为一致。
 */
export function mergeWorkflowRunInput(
  workflow: WorkflowDefinition,
  external: Record<string, unknown> = {},
  builtinContext: Record<string, unknown> = {},
): Record<string, unknown> {
  const declared = parseWorkflowRunInput(workflow)

  /**
   * 没有任何引用方参数时保持原样：模板不求值。
   *
   * 这样「在工作流模块里直接点运行」的行为和以前完全一致（{{last.xxx}} 原样留着，
   * 不会被悄悄替换成空串），只有被其它模块引用时才开始按引用方参数求值。
   */
  if (!Object.keys(external).length) return declared

  const templateContext = { ...builtinContext, ...external }
  const resolved = resolveRunInputTemplateValue(declared, {
    input: templateContext,
    last: templateContext,
  })
  const base = resolved && typeof resolved === 'object' && !Array.isArray(resolved)
    ? (resolved as Record<string, unknown>)
    : {}

  return { ...base, ...external }
}
