import { AgentErrors } from '../../../shared/agents/errors'
import { loadAgentConfig } from '../storage'

const SEARCH_URL = 'https://www.baidu.com/s'
const DEFAULT_LIMIT = 5
const MAX_LIMIT = 8

const BROWSER_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
}

function buildSearchHeaders(): Record<string, string> {
  const headers: Record<string, string> = { ...BROWSER_HEADERS }
  const cookie = loadAgentConfig().baiduSearchCookie?.trim()
  if (cookie) {
    headers.Cookie = cookie
    headers.Referer = 'https://www.baidu.com/'
  }
  return headers
}

export interface BaiduSearchResult {
  title: string
  snippet: string
  url?: string
}

function decodeHtmlEntities(text: string) {
  return text
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
}

function stripTags(html: string) {
  return decodeHtmlEntities(html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim())
}

/** 从百度天气卡片提取当前实况（正则，避免解析整段 s-data JSON） */
export function parseBaiduWeatherCard(html: string): string | null {
  if (!html.includes('weather_forecast')) return null

  const current = html.match(
    /"showHour":"现在"[\s\S]{0,600}?"listValue":"([^"]+)"[\s\S]{0,200}?"temperature":(\d+)[\s\S]{0,400}?"windPower":"([^"]+)"[\s\S]{0,200}?"windDirectionText":"([^"]+)"/,
  )
  if (!current) return null

  const [, airQuality, temperature, windPower, windDirection] = current
  return `百度天气卡片: 现在 ${temperature}°C，${windDirection} ${windPower}，空气质量 ${airQuality}`
}

/** 解析百度搜索结果页 HTML（结构可能变化，含多种 fallback） */
export function parseBaiduSearchHtml(html: string, limit: number): BaiduSearchResult[] {
  const results: BaiduSearchResult[] = []
  const seen = new Set<string>()

  const containerPattern = /<div[^>]*class="[^"]*\bresult\b[^"]*\bc-container\b[^"]*"[^>]*>([\s\S]*?)<\/div>\s*<\/div>/gi
  let match: RegExpExecArray | null

  while ((match = containerPattern.exec(html)) !== null && results.length < limit) {
    const block = match[1]
    const titleMatch = block.match(/<h3[^>]*class="[^"]*\bt\b[^"]*"[^>]*>[\s\S]*?<a[^>]*>([\s\S]*?)<\/a>/i)
    const urlMatch = block.match(/<a[^>]*href="([^"]+)"/i)
    const snippetMatch = block.match(/class="[^"]*\bc-abstract\b[^"]*"[^>]*>([\s\S]*?)<\//i)
      ?? block.match(/class="[^"]*content-right[^"]*"[^>]*>([\s\S]*?)<\//i)

    const title = stripTags(titleMatch?.[1] ?? '')
    if (!title || seen.has(title)) continue
    seen.add(title)

    results.push({
      title,
      snippet: stripTags(snippetMatch?.[1] ?? ''),
      url: decodeHtmlEntities(urlMatch?.[1] ?? '').replace(/&amp;/g, '&'),
    })
  }

  if (results.length) return results

  const titlePattern = /<h3[^>]*class="[^"]*\bt\b[^"]*"[^>]*>[\s\S]*?<a[^>]*>([\s\S]*?)<\/a>/gi
  while ((match = titlePattern.exec(html)) !== null && results.length < limit) {
    const title = stripTags(match[1])
    if (!title || seen.has(title)) continue
    seen.add(title)
    results.push({ title, snippet: '' })
  }

  return results
}

function formatResults(query: string, results: BaiduSearchResult[], weatherCard?: string | null) {
  const lines = results.map((item, index) => {
    const parts = [`${index + 1}. ${item.title}`]
    if (item.snippet) parts.push(`   摘要: ${item.snippet}`)
    if (item.url) parts.push(`   链接: ${item.url}`)
    return parts.join('\n')
  })
  const header = [
    `联网搜索结果 (provider: baidu)`,
    `query: ${query}`,
    `count: ${results.length}`,
  ]
  if (weatherCard) header.push(weatherCard)
  return [...header, '', ...lines].join('\n')
}

export async function baiduSearch(query: string, limit = DEFAULT_LIMIT, signal?: AbortSignal) {
  const q = query.trim()
  if (!q) throw new Error(AgentErrors.SEARCH_QUERY_EMPTY)
  if (signal?.aborted) throw new Error(AgentErrors.ABORTED)

  const count = Math.min(Math.max(limit, 1), MAX_LIMIT)
  const url = `${SEARCH_URL}?wd=${encodeURIComponent(q)}&rn=${count}`

  const res = await fetch(url, { headers: buildSearchHeaders(), signal })
  if (!res.ok) throw new Error(`${AgentErrors.SEARCH_FAILED}:${res.status}`)

  const html = await res.text()

  if (
    html.includes('wappass.baidu.com')
    || html.includes('安全验证')
    || html.includes('网络不给力')
  ) {
    throw new Error(AgentErrors.SEARCH_BLOCKED)
  }

  const results = parseBaiduSearchHtml(html, count)
  const weatherCard = parseBaiduWeatherCard(html)
  if (!results.length && !weatherCard) {
    throw new Error(AgentErrors.SEARCH_NO_RESULTS)
  }

  return formatResults(q, results.length ? results : [{ title: '(无常规结果，仅天气卡片)', snippet: '' }], weatherCard)
}
