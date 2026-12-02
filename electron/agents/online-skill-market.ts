import type { SkillInstallType, SkillMarketItem } from '../../shared/agents/skill-market'
import { isValidSkillId } from './skill-storage'
import { SKILL_MARKET_API as SKILL_MARKET_ENDPOINT } from '../../shared/config/endpoints'

/**
 * 「插件市场 · 技能」：从线上表 `8ForgeAi_skill_market` 拉可安装技能列表。
 *
 * 接口实现：服务端 `8ForgeAi/skillMarket` 控制器
 *
 *   GET /8ForgeAi/skillMarket/get?test=1&status=1  → data.list[]（按 sort_num 升序）
 *
 * 三条约束来自接口自身实现（与官方推荐音乐 / 文档分享 / 工作流分享同源）：
 *
 * 1. **必须带 `test=1`**。路由上挂了 `tokenParse` 中间件，取不到 `header.token` 时直接返回
 *    `header中请传入token`；而中间件第一句就是 `if (para.test == 1)`。客户端没有 token 可传。
 *
 * 2. **入参是白名单**。多带一个字段就被整体拒绝（`存在不允许的字段: xxx`），
 *    所以缓存放穿透不能靠时间戳参数，只能靠 `cache: 'no-store'`。
 *
 * 3. 返回的 `skill_key` 会被当作安装后的目录名用（`agents/skills/<skill_key>/`），
 *    因此服务端已按 SKILL_ID_PATTERN 约束过；这里再校验一遍 —— 线上脏数据（手工改表、
 *    旧版本接口）不该让客户端写出一个非法目录名，或者让「安装」按钮点了必然失败。
 *
 * 与官方推荐音乐的区别：**这里不做兜底**。技能目录是显式的可用能力清单，退回一份本地
 * 内置列表只会让用户以为线上还能装某些其实已经下架的东西；拉不到就如实报错（见下面的
 * `SkillMarketFetchError`），界面上给出重试入口。
 */

/** 线上接口基地址（列表 / 新增 / 更新 / 删除共用）。允许环境变量覆盖，仅供联调脚本使用。 */
const SKILL_MARKET_API = (process.env['8_FORGE_SKILL_MARKET_API'] || '').trim()
  || SKILL_MARKET_ENDPOINT

/** 请求超时：打开「技能」tab 时拉一次，不能让弹窗无限转圈。 */
const REQUEST_TIMEOUT_MS = 8000

/** 接口返回的单条记录（字段按线上表命名）。 */
interface SkillMarketApiItem {
  id?: number | string
  skill_key?: unknown
  skill_name?: unknown
  skill_desc?: unknown
  /** zip 方式为安装包地址；cmd 方式为该 skill 的文档 url（可空，仅用于展示） */
  download_url?: unknown
  /**
   * 安装方式：`zip`（下载 zip 包，老方式）/ `cmd`（执行安装指令，如 npx）。
   * 旧数据没有这一列时按 `zip` 处理 —— 老链路的行为必须一模一样。
   */
  install_type?: unknown
  /** 安装指令原文，仅 cmd 方式有值（如 `npx dashi-ppt-skill@latest --dir {dir}`） */
  install_command?: unknown
  /**
   * 主入口路径（相对 skill 目录），默认 `SKILL.md`。
   * 第三方 skill 的入口可能在子目录里（如 `project/deck/SKILL.md`），安装后要落到本机记录里。
   */
  entry_path?: unknown
  /** 最新版本号（形如 "1.0.0"）。旧数据可能没有，按空串处理。 */
  version?: unknown
  /** 「详情」弹窗正文（Markdown）。旧数据可能没有这个字段，按空串处理。 */
  usage_guide?: unknown
}

interface SkillMarketApiResponse {
  data?: { list?: SkillMarketApiItem[]; total?: number }
  msg?: string
  code?: number
  status?: string
}

/**
 * 拉取失败时抛这个而不是普通 Error：调用方（IPC handler / 装配「已安装」状态的地方）
 * 需要把「线上没拉到」和「本机状态读不出来」区分开，前者是网络 / 服务端问题，重试有效。
 */
export class SkillMarketFetchError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SkillMarketFetchError'
  }
}

function toText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

/** 主入口默认值：skill 目录根下的 SKILL.md */
const SKILL_ENTRY_DEFAULT = 'SKILL.md'

/**
 * 规范化服务端给的主入口路径，非法值返回空串。
 *
 * 与 electron/agents/skill-storage.ts 的 normalizeSkillEntryPath 同一套口径：
 * 只接受 skill 目录内的相对路径，且必须以 SKILL.md 结尾。线上脏数据（手工改表、
 * 旧版本接口）不该让客户端把入口指向目录之外，或者让刚装好的技能直接「找不到入口」。
 */
function normalizeEntryPath(raw: string): string {
  const unified = raw.replace(/\\/g, '/')
  if (!unified) return ''
  if (unified.startsWith('/') || /^[a-zA-Z]:\//.test(unified)) return ''
  const segments = unified
    .split('/')
    .map((segment) => segment.trim())
    .filter((segment) => segment && segment !== '.')
  if (!segments.length || segments.includes('..')) return ''
  if (segments[segments.length - 1] !== SKILL_ENTRY_DEFAULT) return ''
  return segments.join('/')
}

/**
 * 详情正文保留原样的换行与缩进，只把首尾空白去掉。
 *
 * 不能用 `toText`：它 trim 的是整串，Markdown 正文里的代码块缩进不会受影响，
 * 但行尾的 `\r`（Windows 换行）会让代码块解析异常，这里统一成 `\n`。
 */
function toGuide(value: unknown): string {
  if (typeof value !== 'string') return ''
  return value.replace(/\r\n?/g, '\n').trim()
}

/**
 * 把接口记录转成客户端条目。
 *
 * 只认「有合法 id + 有安装来源」的行：id 是安装目录名，非法就没法装；
 * zip 方式没有下载地址、cmd 方式没有安装指令，点「安装」都必然失败 ——
 * 这类脏数据丢掉比在列表里摆一行装不了的条目好。
 *
 * 注意 cmd 方式的 `download_url` 只是文档 url（可空），**不是**安装来源，
 * 因此判定「有没有安装来源」要看 `install_command`。
 */
function normalizeItem(item: SkillMarketApiItem): SkillMarketItem | null {
  const id = toText(item.skill_key)
  if (!id || !isValidSkillId(id)) return null
  // 只认 'cmd'，其余（缺列、大小写不一致、脏值）一律按老的 zip 方式处理。
  const installType: SkillInstallType = toText(item.install_type).toLowerCase() === 'cmd' ? 'cmd' : 'zip'
  const downloadUrl = toText(item.download_url)
  let installCommand = installType === 'cmd' ? toText(item.install_command) : ''
  /*
   * 兼容「只加了 install_type 列、还没回填 install_command」的环境：
   * 上一版把安装指令放在 download_url 里，这一版才拆成独立字段。若 install_command 为空
   * 而 download_url 不是一个 http(s) 地址，就把它当成指令用 —— 否则这些行会在列表里直接消失。
   * 反过来，download_url 是正常 URL 时**绝不**当指令执行（那是链接不是命令）。
   *
   * 这种情况下 download_url 里放的是命令而不是文档地址，界面上不能再当「资源地址」展示，
   * 因此同时置空（否则会渲染出一个指向 `npx …` 的假链接）。
   */
  let docUrl = downloadUrl
  if (installType === 'cmd' && !installCommand && downloadUrl && !/^https?:\/\//i.test(downloadUrl)) {
    installCommand = downloadUrl
    docUrl = ''
  }
  if (installType === 'cmd') {
    // cmd：安装指令是唯一来源，缺了这一行装不了；文档 url 可以没有。
    if (!installCommand) return null
  } else if (!docUrl) {
    return null
  }
  return {
    id,
    name: toText(item.skill_name) || id,
    description: toText(item.skill_desc),
    downloadUrl: docUrl,
    installCommand,
    installType,
    // 只认「合法相对路径 + 以 SKILL.md 结尾」的值，其余（缺列、绝对路径、`..`）一律按默认值处理：
    // 装一个指向目录外的入口，等于这个技能直接不可用。
    entryPath: normalizeEntryPath(toText(item.entry_path)) || SKILL_ENTRY_DEFAULT,
    // version 线上是字符串（"1.0.0"），但数字类型的脏数据也要能用：统一转成文本。
    version: typeof item.version === 'number' ? String(item.version) : toText(item.version),
    usageGuide: toGuide(item.usage_guide),
  }
}

/**
 * 最近一次成功拉到的目录（进程内缓存）。
 *
 * 只为一件事服务：点「安装」时按 id 找下载地址。正常路径（打开 tab → 看到列表 → 点安装）
 * 不会因此多发请求；缓存空或找不到时才回源一次。
 */
let cachedItems: SkillMarketItem[] = []

function cacheItems(items: SkillMarketItem[]) {
  cachedItems = items.slice()
  return items
}

/** 拉取技能目录（不走缓存，总是回源）。 */
export async function fetchSkillMarketItems(): Promise<SkillMarketItem[]> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
  try {
    const response = await fetch(`${SKILL_MARKET_API}/get?test=1&status=1`, {
      method: 'GET',
      // 白名单接口不能加时间戳参数，只能靠这个头避开 HTTP 缓存。
      cache: 'no-store',
      signal: controller.signal,
    })
    if (!response.ok) throw new SkillMarketFetchError(`接口不可用：HTTP ${response.status}`)

    let payload: SkillMarketApiResponse
    try {
      payload = (await response.json()) as SkillMarketApiResponse
    } catch {
      throw new SkillMarketFetchError('接口返回的不是合法 JSON')
    }
    if (payload.status !== 'success') {
      throw new SkillMarketFetchError(payload.msg || `接口返回失败（HTTP ${response.status}）`)
    }

    const rawList = Array.isArray(payload.data?.list) ? payload.data.list : []
    // 接口已按 sort_num 排过，这里不再重排：顺序完全由服务端（运营侧）决定。
    return cacheItems(rawList.map(normalizeItem).filter((item): item is SkillMarketItem => item !== null))
  } catch (error) {
    if (error instanceof SkillMarketFetchError) throw error
    // AbortError / TypeError: fetch failed 本身不带信息量，把底层 cause（ECONNREFUSED、
    // SSL 证书问题等）拼出来，用户和日志才看得出是「网络不通」还是「接口地址不对」。
    const base = error instanceof Error ? error.message : String(error)
    const cause = error instanceof Error ? (error as { cause?: unknown }).cause : undefined
    const causeText = cause instanceof Error ? cause.message : (cause ? String(cause) : '')
    throw new SkillMarketFetchError(causeText ? `${base}（${causeText}）` : base)
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 按 id 找目录条目：先查缓存，找不到再回源一次。
 *
 * 回源是为了覆盖「列表是上一次打开的，服务端刚加了这个技能」以及「安装前一刻才启动过应用」
 * 两种时序；仍然找不到就是真的没有，返回 null 由调用方报「插件市场里没有这个技能」。
 */
export async function resolveSkillMarketItem(id: string): Promise<SkillMarketItem | null> {
  const key = id.trim()
  if (!key) return null

  const cached = cachedItems.find((item) => item.id === key)
  if (cached) return cached

  const items = await fetchSkillMarketItems()
  return items.find((item) => item.id === key) ?? null
}

/**
 * 只查进程内缓存的目录条目（**不发请求**）。
 *
 * 给「卸载」这类纯本地操作用：卸载该不该成功取决于本地目录在不在，而不是线上还能不能查到 ——
 * 让一次删除等 8 秒网络超时，既慢又会在断网时把「卸载失败」的结论建立在网络状况上。
 */
export function findCachedSkillMarketItem(id: string): SkillMarketItem | null {
  const key = id.trim()
  if (!key) return null
  return cachedItems.find((item) => item.id === key) ?? null
}
