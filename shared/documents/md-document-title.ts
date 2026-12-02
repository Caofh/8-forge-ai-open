/**
 * 线上 Markdown 文档的**标题**：长度上限与规范化。
 *
 * 放在 shared 下由两端共用：主进程（分享时写入）与 renderMd 落地页（本地兜底时截断）
 * 必须按同一把尺子处理，否则会出现「本地显示 255 字、线上存 255 字、落地页又截一次」
 * 这种三处不一致。
 *
 * 上限为什么是 255 —— 来自服务端表结构，不是随手定的：
 * 服务端 `8ForgeAi_md_document.title` 是 `varchar(255)`（字符集 utf8）。
 *
 * 这一条在 2026-10-12 重新实测过（此前这里是 `char(20)`）：
 *   线上 `api_2020` 与本地开发库 `api_2020_test` 的 title 列都已是 `varchar(255)`；
 *   线上写 41 字标题 → 回读 41 字；写 300 字 → 回读 255 字（接口仍回「操作成功」，
 *   只多一条 warningCount）。也就是说「20 字」这个上限的对象已经不存在了。
 *
 * 仍然要在客户端收口，而不是把任意长度直接丢给服务端：
 * MySQL 非严格模式（实测 `sql_mode = IGNORE_SPACE,NO_AUTO_CREATE_USER,NO_ENGINE_SUBSTITUTION`，
 * 没有 STRICT）下超长写入是**静默截断** —— 接口照样回「操作成功」，库里只留下前几个字符。
 * 客户端先按同一把尺子截断，用户看到的与云端存的就是同一个值，落地页也不会被超长标题撑坏。
 *
 * 截断按**码点**（`Array.from`）而不是 `String.slice`：中文标题里若有 emoji，
 * slice 会把代理对切成两半，落到数据库里就是半个字符。按码点至少不会切坏字形。
 * 代价是「255 个字符」在个别组合字形（如 👨‍👩‍👧）下略少于 255 个字面符号 —— 宁可少一个，
 * 也不要在云端留半截字节。
 */

/** 服务端 `title varchar(255)` 对应的字符数上限。 */
export const MD_DOCUMENT_TITLE_MAX_CHARS = 255

/** 按码点截断到上限（超长部分丢弃，不追加省略号：省略号本身也会占用额度）。 */
export function truncateMdDocumentTitle(raw: string): string {
  const chars = Array.from(String(raw ?? '').trim())
  return chars.length <= MD_DOCUMENT_TITLE_MAX_CHARS
    ? chars.join('')
    : chars.slice(0, MD_DOCUMENT_TITLE_MAX_CHARS).join('')
}

/**
 * 规范化成最终写入云端的标题。
 *
 * `fallback` 兜的是「本地文档没有标题也不是正文 h1 能救」的情况（写入方传 `未命名文档`）。
 * 落地页读取时传空串即可 —— 线上真的没有标题时它自己会退回到「抽正文首个 h1」的老逻辑。
 */
export function normalizeMdDocumentTitle(raw: string, fallback = ''): string {
  return truncateMdDocumentTitle(raw) || truncateMdDocumentTitle(fallback)
}
