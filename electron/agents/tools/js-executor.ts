import vm from 'node:vm'

export interface JsExecutorContext {
  /** 循环节点当前元素 */
  item?: unknown
  /** 开始节点运行参数 */
  input?: Record<string, unknown>
  /** 上游节点输出 */
  last?: Record<string, unknown>
  /** 工作流全局变量 */
  variables?: Record<string, unknown>
}

/**
 * 在沙箱中执行 JavaScript 代码并返回结果。
 *
 * 规则：
 * 1. 代码中可使用 console.log() 输出，所有输出会以换行拼接返回。
 * 2. 如果没有 console.log，则返回最后一行表达式的值。
 * 3. 代码可通过 `item`、`input`、`last`、`variables` 访问上下文。
 */
export function executeJsScript(
  code: string,
  context: JsExecutorContext = {},
): string {
  const logs: string[] = []

  const sandbox = {
    item: context.item,
    input: context.input ?? {},
    last: context.last ?? {},
    variables: context.variables ?? {},
    console: {
      log: (...args: unknown[]) => {
        logs.push(
          args
            .map((a) =>
              typeof a === 'object'
                ? JSON.stringify(a, null, 2)
                : String(a),
            )
            .join(' '),
        )
      },
      warn: (...args: unknown[]) => {
        logs.push(
          args
            .map((a) =>
              typeof a === 'object'
                ? JSON.stringify(a, null, 2)
                : String(a),
            )
            .join(' '),
        )
      },
      error: (...args: unknown[]) => {
        logs.push(
          args
            .map((a) =>
              typeof a === 'object'
                ? JSON.stringify(a, null, 2)
                : String(a),
            )
            .join(' '),
        )
      },
    },
    JSON,
    Math,
    Date,
    Number,
    String,
    Boolean,
    Array,
    Object,
    RegExp,
    parseInt,
    parseFloat,
    isNaN,
    isFinite,
    undefined,
    NaN,
    Infinity,
  }

  const contextObj = vm.createContext(sandbox)

  const wrappedCode = `(() => {\n${code}\n})()`

  const script = new vm.Script(wrappedCode, {
    filename: 'js_script.js',
  })

  const result = script.runInContext(contextObj, {
    timeout: 10_000,
  })

  // 优先返回 console.log 捕获的内容
  if (logs.length > 0) {
    return logs.join('\n')
  }

  // 返回表达式值
  if (result === undefined || result === null) {
    return ''
  }
  if (typeof result === 'object') {
    return JSON.stringify(result, null, 2)
  }
  return String(result)
}
