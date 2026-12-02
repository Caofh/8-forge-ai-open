/**
 * renderMd 落地页的数据源：按 id 从 8ForgeAi 的 Markdown 文档接口取源码。
 *
 * 接口实现：服务端 `8ForgeAi/mdDocument` 控制器
 *   GET /8ForgeAi/mdDocument/get?id=13&test=1
 *   → { data: { list: [{ id, md_text, create_time, update_time, is_set_password, password }], total },
 *       code, status, msg }
 *
 * 这里写死的两点约束都来自接口自身实现，不是猜测：
 *
 * 1. 必须带 `test=1`。路由上挂了 `tokenParse` 中间件，取不到 `header.token` 时
 *    直接返回 `{ code: 500, msg: 'header中请传入token' }`；而中间件第一句就是
 *    `if (para.test == 1) { await next() }` —— 落地页是分享出去的链接、没有任何
 *    token 可传，只能走这个免鉴权开关（实测：不带 test 返回「header中请传入token」，
 *    带上才返回 list）。
 *
 * 2. 不能再追加任何额外 query 字段。`get` 里做了入参白名单校验，允许的只有
 *    `id / md_text / limit / page`（外加中间件会用到的 `test / mid`），多一个字段就整体
 *    失败。实测连 `_t=123` 都会被拒（`存在不允许的字段: _t`），所以缓存放穿透不能靠
 *    时间戳参数，只能靠 `cache: 'no-store'`。
 *
 * 3. 密码是**落地页自己校验**的（见 ./password-hash.ts）：接口把 `password` 一起返回，
 *    且没有任何「校验密码」的接口可用。**不要**试图给这个 URL 加 `password=…` 参数 ——
 *    会直接命中第 2 条的白名单校验（`存在不允许的字段: password`），整条请求失败。
 */

import { MD5_HEX_PATTERN } from './password-hash'
import { MD_DOCUMENT_GET_API } from '@shared/config/endpoints'

/** 线上文档接口地址。落地页与接口同源，Electron 下走 CORS。 */
export const MD_DOCUMENT_API = MD_DOCUMENT_GET_API

export interface MdDocumentResult {
  /** 接口返回的文档 id */
  id: number
  /**
   * 文档标题（接口的 `title` 字段）。
   *
   * 线上标题由**分享方**写入，是落地页 hero 的首选来源：正文首个 h1 只是兜底 ——
   * 同一篇文档在不同作者手里不一定以 h1 开头，而标题是分享时明确指定的那一个。
   * 老数据（title 为 null）返回空串，落地页自动退回「抽正文首个 h1」的旧逻辑。
   */
  title: string
  /** Markdown 源码 */
  markdown: string
  /** 接口返回的更新时间（ISO 串，可能为空） */
  updateTime: string
  /**
   * 这篇文档是否设置了访问密码（接口的 `is_set_password`：'1' 不设置 / '2' 设置）。
   *
   * ⚠️ 服务端只「保存」密码，**不做任何校验**（服务端的 checkPassword 只负责入库，
   * `get` 也不校验），它照样把 `md_text` 直出给任何人。拦截是**落地页自己**做的：
   * 拿接口一并返回的 `passwordHash` 与用户输入比对，比对不上就不渲染正文
   * （见 ./password-hash.ts 与 RenderMdPage 的密码弹窗）。
   *
   * 因此这里的语义要理解成「这篇文档被标记了密码，落地页应当拦一道」，
   * 而不是「服务端会拦」。
   */
  passwordProtected: boolean
  /**
   * 线上保存的密码哈希（`md5(明文 + 固定盐)`，见 ./password-hash.ts），
   * 仅当 `passwordProtected` 为 true 且确实拿到了一个 32 位十六进制值时才非空。
   *
   * 为什么这个字段可以在前端出现：`get` 本来就把整行直出，任何拿到链接的人
   * 用 curl 都能看到它 —— 落地页读它并不会多泄露一个字节。真正的秘密只有「明文」，
   * 而明文是**不可逆**的（服务端自己也只存哈希、不留明文）。
   *
   * 空串的两种情况都不该拦人（拦了就谁也算不出来，包括作者自己）：
   *   a. `is_set_password` 不是 '2'；
   *   b. 标记了密码但库里没值 / 值不是合法 MD5（历史脏数据）——
   *      见文件末尾对 `is_set_password='2'` 与 `hasPasswordValue` 的组合判定。
   */
  passwordHash: string
}

/** 接口返回体（只声明用得到的字段）。 */
interface MdDocumentRecord {
  id?: number | string
  title?: unknown
  md_text?: unknown
  create_time?: string
  update_time?: string
  is_set_password?: unknown
  password?: unknown
}

interface MdDocumentResponse {
  data?: {
    list?: MdDocumentRecord[]
    total?: number
  }
  msg?: string
  code?: number
  status?: string
}

/** 正整数（接口侧校验规则：id 必须为正整数，`abc` / `-1` 都会被拒）。 */
const POSITIVE_INT = /^\d+$/

/**
 * 按 id 取文档源码。
 *
 * 失败一律抛 `Error`，`message` 优先透传接口返回的 `msg`（例如
 * 「参数错误(id必须为正整数)」），调用方直接把 message 显示在错误态即可。
 */
export async function fetchMdDocument(id: string, signal?: AbortSignal): Promise<MdDocumentResult> {
  const raw = id.trim()
  // 本地先拦一道：接口在 id 非法时返回的是 fail，但错误态里能给出更明确的提示。
  if (!POSITIVE_INT.test(raw) || Number(raw) <= 0) {
    throw new Error('id 参数不合法：请传入正整数，例如 ?id=13')
  }

  const url = new URL(MD_DOCUMENT_API)
  url.searchParams.set('id', raw)
  url.searchParams.set('test', '1') // 见文件头注释 1：无 token 时的免鉴权放行开关

  const response = await fetch(url.toString(), {
    // 见文件头注释 2：加不了时间戳字段，只能显式禁用缓存，保证每次打开都是最新文档。
    cache: 'no-store',
    headers: { Accept: 'application/json' },
    signal,
  })
  if (!response.ok) throw new Error(`请求失败：HTTP ${response.status}`)

  let payload: MdDocumentResponse
  try {
    payload = (await response.json()) as MdDocumentResponse
  } catch {
    throw new Error('接口返回的不是合法 JSON')
  }

  if (payload.status !== 'success') {
    throw new Error(payload.msg || '接口返回失败')
  }

  const record = payload.data?.list?.[0]
  if (!record) throw new Error(`没有找到 id=${raw} 的文档`)

  const markdown = typeof record.md_text === 'string' ? record.md_text : ''
  if (!markdown.trim()) throw new Error(`id=${raw} 的文档内容为空`)

  /*
   * 密码校验依据：只有「标记了密码」+「拿到的确实是一串合法 MD5」两条同时成立，
   * 落地页才拦人。
   *
   * 第二条不是冗余：`is_set_password='2'` 但库里 `password` 为 NULL / 不是 32 位
   * 十六进制（早期数据或人工改库）时，任何输入都算不出相等的值 —— 那种情况下
   * 拦一道等于把这篇文章锁死给所有人，包括作者自己。此时宁可放行。
   */
  const passwordHash = typeof record.password === 'string' ? record.password.trim() : ''
  const passwordProtected = String(record.is_set_password ?? '') === '2'
    && MD5_HEX_PATTERN.test(passwordHash)

  return {
    id: Number(record.id ?? raw),
    // 老数据 title 为 null（接口直出 DB 值，不做兜底），统一收敛成空串交给调用方判定。
    title: typeof record.title === 'string' ? record.title.trim() : '',
    markdown,
    updateTime: typeof record.update_time === 'string' ? record.update_time : '',
    // 与服务端的 PASSWORD_FLAG_SET（=2）对齐；值来自 char(1) 列，可能是 '2' 也可能是 2。
    passwordProtected,
    passwordHash: passwordProtected ? passwordHash.toLowerCase() : '',
  }
}
