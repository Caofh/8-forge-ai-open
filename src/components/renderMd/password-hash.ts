/**
 * 落地页的密码校验：把用户输入的明文算成与线上一致的那串哈希。
 *
 * 为什么是「算哈希比对」而不是「调接口校验」——接口侧根本没有校验接口：
 * 服务端的 `app/controller/8ForgeAi/mdDocument.js` 只做「保存密码」，
 * `get` 不校验、也没有任何比对的入口。`get` 会把库里的 `password` **一并吐出来**，
 * 所以链接的可阅读性本来就只能由落地页自己收口。
 *
 * 算法必须与服务端的密码工具模块 的 `md5()` 逐字节一致：
 *
 *     md5(password + '<salt>')            // 明文在后、固定盐在前？—— 盐在后
 *
 * 源码是 `data += secretKey; return CryptoJS.MD5(data).toString()`（CryptoJS 默认 UTF-8）。
 * 实测核对（线上 id=45 的 password 列 = `68a54b54e50c5fbf99a6145f5e7af489`）：
 *
 *     md5('123456' + '<salt>') === '68a54b54e50c5fbf99a6145f5e7af489'   ✓
 *
 * 所以只要这里算错一个字节，**谁也解不开**（包括设密码的人自己）——见文件末尾的
 * `md5HexUtf8Fallback` 已知向量，任何改动都必须先跑过那组向量。
 *
 * ---------------------------------------------------------------- 为什么有两条实现
 *
 * 主路径用 `crypto.subtle.digest('MD5')`。注意：**MD5 不在 WebCrypto 的规范算法表里**，
 * Chromium 之所以支持它，是为了实现 `Content-Security-Policy` 的 hash-source
 * （`script-src 'sha256-…'` 之类，其中也包含 md5）。也就是说这是一条
 * 「浏览器实现了、但规范不承诺」的路径 —— 换了引擎（Firefox 至今不认 'MD5'）或
 * 将来收紧白名单，它都可能直接抛。
 *
 * 更现实的一条：`crypto.subtle` 只在**安全上下文**（https / localhost）才存在。
 * 线上分享链接是 https、本地开发是 localhost，都没问题；但这个落地页的定位是
 * 「纯静态站也能跑」（见 App.vue 的路由判定说明），一旦被部署在 http 站上，
 * `crypto.subtle` 就是 undefined。那种情况下如果只留主路径，**带密码的文档会变成
 * 谁也打不开**——而且报错会发生在「校验」这一步，看起来像是密码错了。
 *
 * 因此：主路径失败（无 subtle / 不认识 'MD5' / 任何异常）时自动退到纯 JS 实现。
 * 两条实现输出同一串十六进制，`md5HexUtf8Fallback` 被导出**只为测试**能直接钉住它。
 */

/**
 * 服务端的固定盐，来自服务端的密码工具模块 的 `secretKey`。
 *
 * 它不是「密钥」意义上的秘密（前后端都要用、也写死在这个开源仓库里），
 * 但改它必须与服务端同步改 —— 单独改一边 = 所有密码都验不过。
 */
export const MD_DOCUMENT_PASSWORD_SALT = 'api-2020'

/** `Uint8Array` → 小写十六进制。 */
function toHex(bytes: Uint8Array): string {
  let out = ''
  for (const byte of bytes) out += byte.toString(16).padStart(2, '0')
  return out
}

/**
 * 纯 JS 的 MD5（RFC 1321），输入按 UTF-8 编码 —— 即 CryptoJS.MD5 对字符串的行为。
 *
 * 用 `TextEncoder` 而不是 `unescape(encodeURIComponent(…))`：后者在遇到落单的
 * 代理对时会抛 URIError，而 TextEncoder 会老老实实编码成 U+FFFD（与 CryptoJS 一致）。
 */
export function md5HexUtf8Fallback(message: string): string {
  const bytes = new TextEncoder().encode(message)
  const bitLength = bytes.length * 8

  /*
   * 填充：0x80 + 若干个 0，直到长度 ≡ 56 (mod 64)，末尾补 8 字节小端长度。
   * (((len + 8) >> 6) + 1) << 6 一次算到位：(len+8) 需要占多少个 64 字节块。
   */
  const buffer = new Uint8Array((((bytes.length + 8) >> 6) + 1) << 6)
  buffer.set(bytes)
  buffer[bytes.length] = 0x80
  const view = new DataView(buffer.buffer)
  // 长度是「比特数」，可能超过 2^32：低 32 位用 >>> 0（ToUint32 本身就是模 2^32），高 32 位单独写。
  view.setUint32(buffer.length - 8, bitLength >>> 0, true)
  view.setUint32(buffer.length - 4, Math.floor(bitLength / 4294967296), true)

  const S = [
    7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
    5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
    4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
    6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
  ]
  // K[i] = floor(2^32 × |sin(i + 1)|)：官方表就是这么来的，double 精度足以精确复现。
  const K = new Uint32Array(64)
  for (let i = 0; i < 64; i += 1) K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296) >>> 0

  let a0 = 0x67452301
  let b0 = 0xefcdab89
  let c0 = 0x98badcfe
  let d0 = 0x10325476

  const M = new Uint32Array(16)
  for (let offset = 0; offset < buffer.length; offset += 64) {
    for (let i = 0; i < 16; i += 1) M[i] = view.getUint32(offset + i * 4, true)

    let a = a0
    let b = b0
    let c = c0
    let d = d0

    for (let i = 0; i < 64; i += 1) {
      let f = 0
      let g = 0
      if (i < 16) {
        f = (b & c) | (~b & d)
        g = i
      } else if (i < 32) {
        f = (d & b) | (~d & c)
        g = (5 * i + 1) % 16
      } else if (i < 48) {
        f = b ^ c ^ d
        g = (3 * i + 5) % 16
      } else {
        f = c ^ (b | ~d)
        g = (7 * i) % 16
      }

      const previous = d
      d = c
      c = b
      // a + f + K + M 最大约 4×2^32 ≈ 1.7e10，远小于 2^53，先加后截断不会丢位。
      const sum = (a + f + K[i] + M[g]) >>> 0
      const rotated = ((sum << S[i]) | (sum >>> (32 - S[i]))) >>> 0
      b = (b + rotated) >>> 0
      a = previous
    }

    a0 = (a0 + a) >>> 0
    b0 = (b0 + b) >>> 0
    c0 = (c0 + c) >>> 0
    d0 = (d0 + d) >>> 0
  }

  // 输出是小端：a 的低字节在前。
  const digest = new Uint8Array(16)
  const digestView = new DataView(digest.buffer)
  digestView.setUint32(0, a0, true)
  digestView.setUint32(4, b0, true)
  digestView.setUint32(8, c0, true)
  digestView.setUint32(12, d0, true)
  return toHex(digest)
}

/**
 * `md5(明文 + 盐)`，十六进制小写 —— 与线上 `crypto.md5()` 的输出可直接字符串比较。
 *
 * 异步是因为主路径要走 `crypto.subtle`；校验只有点「解锁」时一次，不构成压力。
 */
export async function mdDocumentPasswordHash(password: string): Promise<string> {
  const message = `${password}${MD_DOCUMENT_PASSWORD_SALT}`
  const subtle = globalThis.crypto?.subtle
  if (subtle) {
    try {
      const digest = await subtle.digest('MD5', new TextEncoder().encode(message))
      return toHex(new Uint8Array(digest))
    } catch {
      /*
       * 引擎不认 'MD5'（Firefox 就是这么干的）或任何其它原因：
       * 落到纯 JS，而不是把异常抛给调用方 —— 抛出去的表现是「密码校验坏掉了」，
       * 用户完全无从判断，实际却只是少了一条可选路径。
       */
    }
  }
  return md5HexUtf8Fallback(message)
}

/**
 * 合法的 MD5 十六进制串。用于判断线上那列 `password` 到底有没有可校验的值：
 * `is_set_password='2'` 但 `password` 为空 / 不是 32 位十六进制（历史脏数据）时，
 * 拿它比对必然失败 —— 那就不能拦人，否则这篇文档谁（包括作者）都打不开。
 */
export const MD5_HEX_PATTERN = /^[0-9a-f]{32}$/i
