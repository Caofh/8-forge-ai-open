import { agentFetch, httpStatusLabel } from '../agents/http'
import {
  clipRawResponse,
  detectBusinessError,
  getByPath,
  normalizeQueryUrl,
  pathMissNotice,
  topLevelKeysOf,
} from '../../shared/lowcode/utils'
import { buildHttpCall } from '../../shared/lowcode/request'
import type {
  LowCodeDataSource,
  LowCodeDataSourceResult,
  LowCodeRequestOverride,
} from '../../shared/lowcode/types'

/**
 * 数据源解析：把「页面里配置的一条数据源」变成一份真实数据。
 *
 * 为什么放在主进程而不是渲染层直接 fetch：
 *  - 渲染层受 CORS 限制，大量内部接口 / 第三方 API 在浏览器里直接调会被拦掉；
 *  - 复用 `agentFetch`（Electron net.fetch，走系统证书库），公司内网自签证书的接口
 *    在渲染层拿不到，在主进程可以；
 *  - 请求头里常带 token，渲染层发起会写进 DevTools 的网络面板，主进程只留结果。
 *
 * 两条链路刻意保持同一个返回结构（`LowCodeDataSourceResult`），
 * 于是「换数据源不改模块」成立：`base` 与 `http` 在画布上的消费方式完全一样。
 */

/** 单次请求超时，避免一个卡死的接口把整页数据加载挂住 */
const REQUEST_TIMEOUT_MS = 20_000

function withTimeout(signalMs: number) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), signalMs)
  return {
    signal: controller.signal,
    done: () => clearTimeout(timer),
  }
}

async function resolveHttpSource(
  dataSource: Extract<LowCodeDataSource, { kind: 'http' }>,
  request?: LowCodeRequestOverride,
  scope?: Record<string, unknown>,
  blockVars?: Record<string, unknown>,
): Promise<LowCodeDataSourceResult> {
  const startedAt = Date.now()
  const rawUrl = dataSource.url?.trim()
  if (!rawUrl) {
    return { ok: false, error: '接口地址为空', durationMs: 0 }
  }

  /**
   * 组装请求只走一个入口（`buildHttpCall`），它已经把「插值 → 合并 → 拼 query」
   * 的顺序固定好了；主进程这里只负责发出去和解释响应。
   *
   * `blockVars` 是本模块变量（`{{@name}}` 的来源）：渲染层算好带上来，
   * 主进程不持有页面上下文，自己算不出来。
   */
  const call = buildHttpCall(dataSource, request, scope, blockVars)

  /**
   * 「地址里有两个 `?`」的判定必须基于**用户写的原始地址**。
   *
   * `buildHttpCall` 在合并参数时已经把参数区里多余的 `?` 当成 `&` 处理了
   * （否则 `test=1` 根本不算一个参数名，也就无法被模块覆盖），
   * 所以再看 `call.url` 永远看不到这个问题 —— 提示会静默消失。
   */
  const rawUrlNotice = String(dataSource.url ?? '').includes('?')
    && String(dataSource.url ?? '').slice(String(dataSource.url ?? '').indexOf('?') + 1).includes('?')

  // 兜底再纠正一次：用户可能在模块覆盖参数里也写了 `?`。
  const normalized = normalizeQueryUrl(call.url)
  const url = normalized.url

  const method = call.method
  const headers: Record<string, string> = { ...call.headers }
  const init: RequestInit = { method, headers }
  if (method !== 'GET' && method !== 'DELETE') {
    const body = call.body?.trim()
    if (body) {
      headers['Content-Type'] = headers['Content-Type'] ?? 'application/json'
      init.body = body
    }
  }

  const urlNotice = rawUrlNotice || normalized.fixed
    ? '地址里有两个「?」，已自动把第二个改成「&」——原地址会让后面的参数失效'
    : undefined

  const { signal, done } = withTimeout(REQUEST_TIMEOUT_MS)
  init.signal = signal
  try {
    const res = await agentFetch(url, init)
    const raw = await res.text().catch(() => '')
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        ...clipRawResponse(raw),
        error: `${httpStatusLabel(res)}${raw ? `：${raw.slice(0, 300)}` : ''}`,
        notice: urlNotice,
        durationMs: Date.now() - startedAt,
      }
    }
    let parsed: unknown = raw
    try {
      parsed = raw ? JSON.parse(raw) : null
    } catch {
      // 非 JSON 响应（HTML / 纯文本）原样返回，让用户在属性面板里自己决定怎么用
      parsed = raw
    }

    // HTTP 200 不等于业务成功：内部接口普遍用 `{code:500,msg:...}` 承载错误，
    // 不当成失败的话画布上只剩「暂无数据」，用户无法区分「没权限」和「真没数据」。
    const businessError = detectBusinessError(parsed)
    if (businessError) {
      return {
        ok: false,
        status: res.status,
        ...clipRawResponse(raw),
        error: businessError,
        notice: urlNotice,
        durationMs: Date.now() - startedAt,
      }
    }

    const data = getByPath(parsed, dataSource.path)
    return {
      ok: true,
      status: res.status,
      ...clipRawResponse(raw),
      data,
      // 顶层字段名：面板要用它提示「取值路径里能填什么」
      topKeys: topLevelKeysOf(parsed),
      notice: urlNotice ?? pathNotice(data, dataSource.path, parsed),
      durationMs: Date.now() - startedAt,
    }
  } catch (error) {
    const aborted = signal.aborted
    return {
      ok: false,
      error: aborted ? `请求超时（${REQUEST_TIMEOUT_MS / 1000}s）` : messageFromError(error),
      notice: urlNotice,
      durationMs: Date.now() - startedAt,
    }
  } finally {
    done()
  }
}

/**
 * 请求成功但「取不到东西」时给一句能照着改的提示。
 *
 * 空数组是合法结果（真的没有数据），只在**路径写错**时提示 ——
 * 把 `path` 未命中列出来，再把响应顶层字段报给用户，比只说「暂无数据」有用得多。
 */
function pathNotice(
  data: unknown,
  path: string | undefined,
  parsed: unknown,
): string | undefined {
  // 与渲染层的基座数据源共用同一套提示语，避免两处说法不一致
  return pathMissNotice(data, path, parsed, 'response')
}

function resolveBaseSource(
  dataSource: Extract<LowCodeDataSource, { kind: 'base' }>,
  baseData: Record<string, unknown> | undefined,
): LowCodeDataSourceResult {
  const startedAt = Date.now()
  const value = getByPath(baseData ?? {}, dataSource.path)
  return {
    ok: true,
    data: value,
    durationMs: Date.now() - startedAt,
  }
}

export async function resolveDataSource(
  dataSource: LowCodeDataSource,
  baseData?: Record<string, unknown>,
  request?: LowCodeRequestOverride,
  blockVars?: Record<string, unknown>,
): Promise<LowCodeDataSourceResult> {
  if (!dataSource) {
    return { ok: false, error: '缺少数据源配置', durationMs: 0 }
  }
  if (dataSource.kind === 'base') return resolveBaseSource(dataSource, baseData)
  /**
   * `baseData` 就是 `{{path}}` 插值的取值来源（页面基座 + 初始化注入）。
   *
   * 这里**刻意不读** `dataSource.testRequest`：模块调用必须只认接口默认值 +
   * 自己的覆盖参数。试跑那组调试参数一旦混进来，「面板上点了试跑的地址」
   * 和「画布真实请求的地址」就会不一致 —— 这正是要避免的假象。
   * 试跑走独立的 `testDataSource`。
   */
  return resolveHttpSource(dataSource, request, baseData ?? {}, blockVars)
}

/**
 * 「试跑」专用入口：忽略模块覆盖，强制使用 `testRequest`。
 *
 * 单独开一个函数而不是给 `resolveDataSource` 加开关，是为了让「试跑」的语义
 * 在调用处就一目了然 —— 面板点试跑、画布刷新数据，这两件事不能混。
 */
export async function testDataSource(
  dataSource: LowCodeDataSource,
  baseData?: Record<string, unknown>,
): Promise<LowCodeDataSourceResult> {
  if (dataSource.kind === 'base') return resolveBaseSource(dataSource, baseData)
  return resolveHttpSource(dataSource, dataSource.testRequest, baseData ?? {})
}

/** 供面板展示「这次调用最终会打到哪个地址」—— 不发请求，纯拼装 */
export function previewHttpUrl(
  dataSource: Extract<LowCodeDataSource, { kind: 'http' }>,
  request?: LowCodeRequestOverride,
  scope?: Record<string, unknown>,
): string {
  return normalizeQueryUrl(buildHttpCall(dataSource, request, scope).url).url
}

function messageFromError(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error ?? '未知错误')
}
