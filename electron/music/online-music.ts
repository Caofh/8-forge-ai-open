import { DEFAULT_OFFICIAL_MUSIC } from '../../shared/music/default-tracks'
import type { OfficialMusicResult, OfficialMusicTrack } from '../../shared/music/types'
import { MUSIC_API as MUSIC_ENDPOINT } from '../../shared/config/endpoints'

/**
 * 「官方推荐音乐」：从线上表 `8ForgeAi_md_music` 拉列表。
 *
 * 接口实现：服务端 `8ForgeAi/music` 控制器
 *
 *   GET /8ForgeAi/music/get?test=1&status=1  → data.list[]（按 sort_num 升序）
 *
 * 两条约束来自接口自身实现（与文档分享 / 工作流分享同源）：
 *
 * 1. **必须带 `test=1`**。路由上挂了 `tokenParse` 中间件，取不到 `header.token` 时直接返回
 *    `header中请传入token`；而中间件第一句就是 `if (para.test == 1)`。客户端没有 token 可传。
 *
 * 2. **入参是白名单**。多带一个字段就被整体拒绝（`存在不允许的字段: xxx`），
 *    所以缓存放穿透不能靠时间戳参数，只能靠 `cache: 'no-store'`。
 *
 * 失败处置：不抛给渲染层，而是退回内置的 8 首（`DEFAULT_OFFICIAL_MUSIC`）并带上原因。
 * 理由见 shared/music/types.ts 的 `OfficialMusicResult` 注释 —— 音乐是附加氛围，
 * 网络抖动不该让「官方推荐」整栏空掉。**但绝不静默**：`message` 会带到界面上。
 */

/** 线上接口基地址（新增 / 更新 / 查询 / 删除共用）。 */
const MUSIC_API = (process.env['8_FORGE_MUSIC_API'] || '').trim()
  || MUSIC_ENDPOINT

/** 请求超时：打开弹窗时拉一次，不能让界面无限转圈。 */
const REQUEST_TIMEOUT_MS = 8000

/** 接口返回的单条记录（字段按线上表命名）。 */
interface MusicApiItem {
  id?: number | string
  track_key?: unknown
  music_name?: unknown
  music_artist?: unknown
  music_url?: unknown
  sort_num?: unknown
}

interface MusicApiResponse {
  data?: { list?: MusicApiItem[]; total?: number }
  msg?: string
  code?: number
  status?: string
}

function toText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * 把接口记录转成客户端条目。
 *
 * 只认「有 trackKey + 有 url」的行：缺 key 无法做去重与「应用」关联，
 * 缺 url 直接没法播 —— 这类脏数据丢掉比让界面出现一行点不动的记录好。
 */
function normalizeTrack(item: MusicApiItem): OfficialMusicTrack | null {
  const trackKey = toText(item.track_key)
  const url = toText(item.music_url)
  if (!trackKey || !url) return null
  const sortNum = Number(item.sort_num)
  return {
    id: Number(item.id) || 0,
    trackKey,
    name: toText(item.music_name) || trackKey,
    artist: toText(item.music_artist),
    url,
    sortNum: Number.isFinite(sortNum) ? sortNum : 0,
  }
}

/**
 * 拉取官方推荐列表。
 *
 * 注意返回的是「结果对象」而不是裸数组：调用方（渲染层）需要知道这份列表是线上来的
 * 还是兜底的，才能决定要不要提示用户。
 */
export async function fetchOfficialMusic(): Promise<OfficialMusicResult> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
  try {
    const response = await fetch(`${MUSIC_API}/get?test=1&status=1`, {
      method: 'GET',
      // 白名单接口不能加时间戳参数，只能靠这个头避开 HTTP 缓存。
      cache: 'no-store',
      signal: controller.signal,
    })
    if (!response.ok) throw new Error(`接口不可用：HTTP ${response.status}`)

    let payload: MusicApiResponse
    try {
      payload = (await response.json()) as MusicApiResponse
    } catch {
      throw new Error('接口返回的不是合法 JSON')
    }
    if (payload.status !== 'success') {
      throw new Error(payload.msg || `接口返回失败（HTTP ${response.status}）`)
    }

    const rawList = Array.isArray(payload.data?.list) ? payload.data.list : []
    const tracks = rawList
      .map(normalizeTrack)
      .filter((item): item is OfficialMusicTrack => item !== null)
      // 接口已按 sort_num 排过，这里再排一次是为了「接口以后改排序也不影响展示」。
      .sort((a, b) => (a.sortNum - b.sortNum) || (a.id - b.id))

    // 线上表为空时同样走兜底：一栏空白比几首内置曲子更像「功能坏了」。
    if (!tracks.length) {
      return {
        tracks: DEFAULT_OFFICIAL_MUSIC.slice(),
        source: 'fallback',
        message: '线上官方推荐列表为空，已显示内置曲目',
      }
    }

    return { tracks, source: 'online', message: '' }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return {
      tracks: DEFAULT_OFFICIAL_MUSIC.slice(),
      source: 'fallback',
      message,
    }
  } finally {
    clearTimeout(timer)
  }
}
