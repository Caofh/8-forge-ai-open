import fs from 'node:fs'
import path from 'node:path'
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto'
import { getDocumentsDbDir, migrateLegacyDocumentsDatabase } from '../agents/sql-DB/db-path'
import { MD_DOCUMENT_API as MD_DOCUMENT_ENDPOINT, RENDER_MD_BASE_URL as RENDER_MD_ENDPOINT } from '../../shared/config/endpoints'

/**
 * 「文档分享」：把本地文档的 Markdown 源码推到线上（8ForgeAi 的 Markdown 文档接口）。
 *
 * 接口实现：服务端 `8ForgeAi/mdDocument` 控制器
 *
 *   POST /8ForgeAi/mdDocument/add      { title, md_text }        → data.insertId
 *   POST /8ForgeAi/mdDocument/update   { id, title, md_text }
 *   GET  /8ForgeAi/mdDocument/get?id=  → data.list[0]（含 title）
 *   POST /8ForgeAi/mdDocument/remove   { id }
 *
 * 四点约束都来自接口自身实现，不是猜测（见 src/components/renderMd/document-api.ts 的同类说明）：
 *
 * 1. 必须带 `test=1`。路由上挂了 `tokenParse` 中间件，取不到 `header.token` 时直接返回
 *    `{ code: 500, msg: 'header中请传入token' }`；而中间件第一句就是 `if (para.test == 1)`。
 *    客户端没有 token 可传（uid 由服务端 crypto 解析，本地无从伪造），只能走这个免鉴权开关。
 *
 * 2. 不能再追加任何额外 query 字段。`get` 对入参做白名单校验（只认 `id / md_text / limit /
 *    page`，外加中间件会用到的 `test / mid`），多一个字段就整体失败 —— 因此缓存放穿透不能
 *    靠时间戳参数，只能靠 `cache: 'no-store'`。`title` 只作为**写入**字段（add / update 的
 *    body），`get` 侧不接收它。
 *
 * 3. **接口没有任何用户维度**：表里只有 id / title / md_text / create_time / update_time，
 *    没有 uid 列，谁都能按 id 读到、谁都能 update / remove 任意 id。所以：
 *    - 分享链接不需要带 token，id 即凭证；
 *    - 客户端必须记账「哪个本地文档对应哪个线上 id」，否则第二次分享只能新建一条，
 *      既产生垃圾数据，也让已经发出去的旧链接永远停在旧内容上。
 *
 * 4. `title` 是服务端 `varchar(255)`（2026-10-12 实测；此前一度是 `char(20)`），超长会被
 *    MySQL **静默截断**（响应仍是「操作成功」）。因此写入前必须自己按同一把尺子截断，
 *    见 shared/documents/md-document-title.ts。
 *
 * 5. **`title` 是必填字段**。同一时间的线上实测（2026-10-12）：
 *    - `add {title, md_text}` → 收下 title，按 id 回读逐字一致；
 *    - `add {md_text}`（不带 title）→ `{ msg: '参数错误(请传入title)', status: 'fail' }`；
 *    - `add {title, md_text, 未知字段}` → `{ msg: '存在不允许的字段: …', status: 'fail' }`。
 *    所以每次写入都带 title，并且只带白名单内的字段（见第 2 点）。
 *
 *    这里原先有一段「旧服务端不认 title → 去掉该字段重发」的探测回退。它依赖的前提
 *    （服务端可能把 title 当未知字段拒绝、且不带 title 也能成功）现在已经两面都不成立：
 *    线上不但认识 title，还把它列为必填 —— 按旧逻辑重发的那个请求**必然**失败，
 *    用户看到的会是「分享失败」而不是降级成功。故该分支已移除。
 *
 * 这份对应关系落在**文档库旁边的 sidecar 文件**里而不是 documents.sqlite 加列。理由：
 * 应用里有多个实例（主实例、按 workspace 划分的实例、独立文档窗口），它们共用同一份
 * documents.sqlite，却各自有独立的 userData —— 把线上 id 写进库、在另一个实例里被读到，
 * 就会按那边不存在 / 不匹配的 id 去更新（甚至改错线上文档）。文档库路径是应用内唯一
 * 与文档强绑定的稳定位置，记账文件读不出来也不过是「退化成多建一条」，不会写坏任何东西。
 *
 * **6. 服务端不校验密码、也不回吐明文。** `get` 把 `password` 列（`md5(明文 + 服务端私钥)`，
 *    见 服务端的密码工具模块）原样直出，而接口侧**没有任何一处拿它做过比对** ——
 *    密码只是被存下来。更关键的是这个哈希**不可逆**：客户端拿它算不出用户当初打的是什么。
 *    因此「设置密码后回显那串密码」只能靠**本机自己记住明文**，落在同目录下的
 *    `.document-share-secrets`（密钥在同目录的 `.document-share-key`；
 *    见下方「密码回显」一节的取舍说明）。
 */
import type { DocumentPublishResult, DocumentSharingAccess } from '../../shared/documents/types'
import { normalizeMdDocumentTitle } from '../../shared/documents/md-document-title'
import { uploadLocalDocumentImages } from './online-images'
import { saveDocumentContent } from './db'

/**
 * 线上文档接口基地址（新增 / 更新 / 查询 / 删除共用）。
 *
 * 允许用 `8_FORGE_MD_DOCUMENT_API` 覆盖，只为**联调 / 验证脚本**服务：分享链路是「主进程直连
 * 线上接口」，改服务端行为时先在本地后端（`yarn dev`，7001 端口）上跑通再上线；
 * 没有这个开关就只能等部署后才能验证。生产运行时该变量不存在，走的就是线上地址。
 *
 * 只覆盖接口，不动 `RENDER_MD_BASE_URL`：分享链接必须始终指向线上站点，否则本地一跑就会把
 * 指向 localhost 的链接发给别人。
 */
const MD_DOCUMENT_API = (process.env['8_FORGE_MD_DOCUMENT_API'] || '').trim()
  || MD_DOCUMENT_ENDPOINT

/** 分享链接的站点根，与 renderMd 落地页的路由判定一致（见 src/App.vue）。 */
const RENDER_MD_BASE_URL = RENDER_MD_ENDPOINT

/**
 * 「哪个本地文档 → 哪个线上 id」的记账文件。
 *
 * 文件名以 `.` 开头（不进用户的视线），扩展名不是 `.json` —— 免得被「按后缀扫目录」的逻辑
 * 当成配置文件读走。注意它**仍会**进「备份全部数据」包（该功能递归打包整个数据目录）。
 */
const SHARE_MAP_FILENAME = '.document-shares'

/**
 * 接口侧的「是否设置密码」标记（见服务端 `8ForgeAi/mdDocument` 控制器）。
 *
 * 1 = 不设置（默认，所有人可访问）；2 = 已设置密码。故意与接口保持同一组字面值，
 * 免得在两个仓库之间来回换算 —— 这个值会原样进 body。
 */
const PASSWORD_FLAG_NOT_SET = 1
const PASSWORD_FLAG_SET = 2

/** 请求超时：分享是一次用户可感知的显式动作，不能让界面无限转圈。 */
const REQUEST_TIMEOUT_MS = 15000

/** 单条记账：某个本地文档当前外发的那条线上记录。 */
export interface DocumentShareRecord {
  /** 线上文档 id */
  id: number
  /** 分享链接（= `RENDER_MD_BASE_URL?id=<id>`） */
  url: string
  /** ISO 串：上一次推送成功的时间 */
  updatedAt: string
}

type ShareMap = Record<string, DocumentShareRecord>

interface MdDocumentResponse {
  data?: {
    /** add 返回数据库写入结果（insertId 为新增行 id） */
    insertId?: number
    affectedRows?: number
    changedRows?: number
    /** get 返回列表 */
    list?: Array<{ id?: number | string; title?: unknown; md_text?: unknown; is_set_password?: unknown }>
  }
  msg?: string
  code?: number
  status?: string
}

/* ------------------------------------------------------------ 记账文件读写 */

/**
 * 记账文件落点。
 *
 * 用 `migrateLegacyDocumentsDatabase().resolvedPath` 而不是 `getDocumentsDbPath()`：
 * 库还停在旧位置（迁移失败 / 迁移前）时，记账要跟着库走，否则「同一份文档库、两处记账」，
 * 分享会退化成每次新建一条。该函数幂等（已迁过只是一次文件存在性判断）。
 */
function shareMapPath(): string {
  return path.join(path.dirname(migrateLegacyDocumentsDatabase().resolvedPath), SHARE_MAP_FILENAME)
}

function normalizeRecord(value: unknown): DocumentShareRecord | null {
  if (!value || typeof value !== 'object') return null
  const raw = value as Record<string, unknown>
  const id = Number(raw.id)
  if (!Number.isInteger(id) || id <= 0) return null
  return {
    id,
    url: typeof raw.url === 'string' && raw.url ? raw.url : shareUrl(id),
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : '',
  }
}

function readShareMap(): ShareMap {
  try {
    const text = fs.readFileSync(shareMapPath(), 'utf-8')
    const parsed = JSON.parse(text) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const map: ShareMap = {}
    for (const [documentId, value] of Object.entries(parsed as Record<string, unknown>)) {
      const record = normalizeRecord(value)
      if (record) map[documentId] = record
    }
    return map
  } catch {
    // 文件不存在 / 被手动删掉 / 内容损坏：都当成「还没分享过」。
    // 代价只是下一次分享会多建一条线上记录，不会影响本地文档。
    return {}
  }
}

function writeShareMap(map: ShareMap): void {
  const target = shareMapPath()
  // 先写临时文件再改名：中途断电 / 进程被杀时，原文件仍然是完整的上一版。
  const temp = `${target}.${randomUUID()}.tmp`
  fs.writeFileSync(temp, JSON.stringify(map, null, 2), 'utf-8')
  fs.renameSync(temp, target)
}

/* -------------------------------------------------------------- 密码回显存储 */

/**
 * 「线上文档的访问密码」在本机的密文存放处。
 *
 * ---- 为什么需要它 ----
 *
 * 服务端只存 `md5(明文 + 私钥)`（服务端的密码工具模块），是**单向**的：
 * 用户在弹窗里设完密码、关掉再打开，服务端没有任何办法把那串明文还给我们。
 * 而用户的心理预期是「我刚设的密码应该还在那个框里」—— 这正是本次要做的回显。
 * 两条路里：
 *   1. 回读线上的哈希 —— 做不到，算不出明文（也不该假装可以）；
 *   2. 本机记住明文 —— 唯一可行，代价是本地多存一份机密，因此单独放一个文件、
 *      用本机密钥加密（见下）、并在界面上直说「密码保存在这台电脑上」。
 *
 * ---- 为什么是单独一个文件而不是塞进 `.document-shares` ----
 *
 * 记账文件是**纯缓存性质**（丢了顶多多建一条线上记录），文件名的扩展名特意不是 `.json`，
 * 免得被「按后缀扫目录」的逻辑当成配置读走。密码是另一种东西：它必须与记账**同生命周期**
 * （取消分享 / 记录被删时一起清掉，否则留一堆永远读不到的密文），但**不能**和记账混在
 * 同一个文件里 —— 记账出问题（被清、被手改、解析失败）时不该连累密码，反过来也一样。
 * 分开存，两种风险就不会互相传染。
 *
 * ---- 为什么**不再**用 Electron safeStorage ----
 *
 * 早先用的是 `safeStorage.encryptString`（macOS 钥匙串 / Windows DPAPI / Linux kwallet）。
 * 安全性确实更高，但代价是 macOS 上那**唯一**的实现方式就是去读登录钥匙串里
 * `8-forge-ai Safe Storage` 那一条 —— 而 `isEncryptionAvailable()` 本身就是一次读取。
 * 两件事叠在一起出了问题：
 *
 *   1. 本项目是 ad-hoc 签名（electron-builder.json / mac.identity = "-"，TeamIdentifier
 *      为空），钥匙串 ACL 认的是二进制 cdhash，**每次重新打包都变**，于是「始终允许」
 *      对下一版无效，系统反复弹「想要使用钥匙串」并要用户输登录密码；
 *   2. 那句能力探测被放在了**打开文档**的热路径上（`resolveSharingAccess` 里
 *      `passwordRecallable` 与 `readShareSecrets` 各问一次），于是「只是点开一篇文章」
 *      也会弹框 —— 而弹的是一份**可能根本不存在**的密文（密文文件为空时也照问）。
 *
 * 于是改成「本机密钥文件 + AES-256-GCM」，彻底与系统钥匙串、与代码签名解耦：
 * 打开文档、回显密码都不再有任何系统授权交互。
 *
 * ---- 代价必须说清楚（别自己骗自己）----
 *
 * 这是**降级**，从「系统级锁」退到「文件权限级」：
 *
 *   | 攻击者                        | safeStorage | 本机密钥文件 0600 |
 *   | 另一个用户登录这台机器        | 读不到      | 读不到            |
 *   | 同一个用户跑的任意程序 / 脚本 | 读不到      | **能读**（两个文件一起解） |
 *   | 整目录被拷走 / 云备份         | 解不开      | **能解**          |
 *
 * 愿意接受这个降级的理由：这一份「机密」是**用户给分享链接设的访问密码**，本来就是要
 * 发出去、写在分享消息里的东西；而且服务端根本不校验它（服务端的密码工具模块
 * 的 `secretKey` 甚至明文写在仓库里，`serverPasswordHash` 靠它做本地比对）。为这个等级
 * 的秘密付「每次打包后都要输一次登录密码」的代价明显错配。仓库里更敏感的东西
 * （`agents/config.json` 里的 apiKey）本来就是明文 JSON —— 这里至少还多一层加密 + 0600。
 *
 * 密钥文件与密文文件**同目录、同前缀**：两者必须一起走才解得开，分开存放只会让人误以为
 * 密钥单独泄露无所谓。
 *
 * 注意「备份全部数据」是**递归打包整个应用数据目录**（electron/app/data-backup.ts 的排除项
 * 只有 model-logs* / SQLite 的 -wal、-shm / node_modules），所以这两个文件会一起进备份包。
 * 好在方向是对的：还原之后密码照样能回显。它同时意味着**备份包本身要当作机密对待** ——
 * 这和换成密钥文件之前的取舍不一样（那时备份包里的密文没有钥匙串解不开），必须说清楚。
 */
const SHARE_SECRETS_FILENAME = '.document-share-secrets'

/** 本机加密密钥文件（32 字节裸二进制，0600）。与密文表同目录，会一起进「备份全部数据」包。 */
const SHARE_SECRETS_KEYFILE = '.document-share-key'

/** AES-256-GCM 的参数：12 字节 IV + 16 字节认证标签是 Node / TLS 侧的通行取值。 */
const SECRET_IV_LENGTH = 12
const SECRET_TAG_LENGTH = 16
const SECRET_KEY_LENGTH = 32

/** 一份密文对的落盘形状（JSON 里存 base64，避免二进制）。 */
interface ShareSecretEntry {
  /** 写这份密文的实现标识（见 `secretCipherKey`）：对不上就丢弃，而不是硬解 */
  key: string
  /** `iv | tag | ciphertext` 拼起来的密文（base64） */
  value: string
}

type ShareSecretMap = Record<string, ShareSecretEntry>

/**
 * 服务端给密码加的盐（服务端的密码工具模块 里的 `secretKey`）。
 *
 * 客户端**不需要**它来写密码（明文直接交给服务端，由服务端加盐）。这里只为一件事：
 * 把本机记着的明文算成哈希，与 `get` 回吐的哈希比一下，判断「本机记的这个密码是不是
 * 线上当前生效的那一个」—— 也就是界面上「回显出来的密码是否可信」。
 *
 * 说明这个常量为什么可以出现在客户端：它本来就明文写在服务端的仓库里，不是客户端的
 * 机密；而且这里只用于**读取时的一次相等比较**，绝不用于生成写入值（自己算一份传上去，
 * 一旦服务端换盐就会存下错的哈希）。万一服务端真的换了盐，比较必然失配，界面退化成
 * 「本机记录的密码可能不是当前的」这种保守说法（见 `passwordIsCurrent` 的消费方），
 * 而不是给出一个错误的肯定。
 */
const SERVER_PASSWORD_SALT = 'api-2020'

/** 与服务端同算法的密码哈希（`md5(明文 + 盐)`，小写 hex —— 与 crypto.js 一致）。 */
function serverPasswordHash(password: string): string {
  return createHash('md5').update(`${password}${SERVER_PASSWORD_SALT}`).digest('hex')
}

/**
 * 与「同一把钥匙」无关的实现标识：加密方式换了就丢弃旧密文。
 *
 * 从 `safeStorage:<platform>` 改成 `aes-gcm-filekey:v1` 是**有意**的：老密文是用系统钥匙串
 * 那把钥匙加的，本机的新密钥解不开。标识对不上时 `readShareSecret` 不解密、按「本机记过但
 * 读不出来」处理（`recorded: true, password: ''`）—— 与原先「换了机器 / 换了实现」同一套语义。
 *
 * 实际代价为零：旧实现因为授权框一直被拦在前面，从来没能把密文写进盘（`putShareSecret`
 * 的第一步就问钥匙串，被拒即返回），所以磁盘上并无需要迁移的老密文。
 */
function secretCipherKey(): string {
  return 'aes-gcm-filekey:v1'
}

function shareSecretsPath(): string {
  return path.join(path.dirname(migrateLegacyDocumentsDatabase().resolvedPath), SHARE_SECRETS_FILENAME)
}

function shareSecretsKeyPath(): string {
  return path.join(path.dirname(migrateLegacyDocumentsDatabase().resolvedPath), SHARE_SECRETS_KEYFILE)
}

/**
 * 只读本机密钥，**不创建**。
 *
 * 读取路径（解密）必须没有副作用：密钥文件不在了就说明这份密文永远解不开
 * （新生成的钥匙只会换来一次认证标签失败），此时应当老实报「读不出来」，
 * 而不是在磁盘上凭空留下一个没用的密钥。
 */
function readLocalSecretKey(): Buffer | null {
  try {
    const existing = fs.readFileSync(shareSecretsKeyPath())
    return existing.length === SECRET_KEY_LENGTH ? existing : null
  } catch {
    return null
  }
}

/**
 * 取本机加密密钥；没有就生成一份（仅供**写入**路径调用）。
 *
 * 为什么不用 safeStorage、也不用 `app.getPath('userData')` 下的某个「受保护」目录：
 * 这里要的就是**零系统交互** —— 任何一次钥匙串 / 权限对话框都会毁掉「点开文档不该弹框」
 * 这个前提。密钥落在文档库同目录（与密文表同级），靠文件系统权限（`0o600`，仅当前用户
 * 可读写）做隔离。
 *
 * 失败时返回 null 而不是抛错：调用方（回显）的约定是「存不住就不回显」，不该让一次磁盘
 * 异常把整个分享面板打成错误。
 */
function ensureLocalSecretKey(): Buffer | null {
  const existing = readLocalSecretKey()
  if (existing) return existing
  const file = shareSecretsKeyPath()
  try {
    const key = randomBytes(SECRET_KEY_LENGTH)
    // mode 只在**创建**时生效。若文件已存在但长度不对（被截断 / 手工改过），这里会覆盖它 ——
    // 那种情况下旧密文本来也解不开，重建一把反而是唯一能让回显重新工作的做法。
    fs.writeFileSync(file, key, { mode: 0o600 })
    return key
  } catch {
    return null
  }
}

/** AES-256-GCM 加密 → base64（`iv | tag | ciphertext`）。失败返回空串（调用方按「存不住」处理）。 */
function encryptShareSecret(plain: string): string {
  const key = ensureLocalSecretKey()
  if (!key) return ''
  try {
    const iv = randomBytes(SECRET_IV_LENGTH)
    const cipher = createCipheriv('aes-256-gcm', key, iv)
    const body = Buffer.concat([cipher.update(plain, 'utf-8'), cipher.final()])
    return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64')
  } catch {
    return ''
  }
}

/** 解密 `encryptShareSecret` 的产物；密钥不在 / 换了 / 密文损坏 / 标签不匹配都返回空串。 */
function decryptShareSecret(value: string): string {
  const key = readLocalSecretKey()
  if (!key) return ''
  try {
    const buffer = Buffer.from(value, 'base64')
    if (buffer.length < SECRET_IV_LENGTH + SECRET_TAG_LENGTH) return ''
    const decipher = createDecipheriv('aes-256-gcm', key, buffer.subarray(0, SECRET_IV_LENGTH))
    decipher.setAuthTag(buffer.subarray(SECRET_IV_LENGTH, SECRET_IV_LENGTH + SECRET_TAG_LENGTH))
    return Buffer.concat([
      decipher.update(buffer.subarray(SECRET_IV_LENGTH + SECRET_TAG_LENGTH)),
      decipher.final(),
    ]).toString('utf-8')
  } catch {
    return ''
  }
}

/**
 * 本机能不能记住密码。
 *
 * 换成本机密钥文件后，这个问题从「系统给不给」变成了「密钥文件能不能落在磁盘上」。
 * 这里有一条硬约束：**不能在热路径上做有副作用的探测** —— 旧实现就是在这一行调
 * `safeStorage.isEncryptionAvailable()`，而那等于一次钥匙串读取，正是弹框的源头。
 *
 * 因此这里只做两件纯文件系统的事，没有任何系统授权交互：
 *   1. 上次写盘失败过 → false（`lastSecretStoreFailed`，由 `writeShareSecrets` 置位）；
 *   2. 已有密钥文件且长度正常 → true；否则看目录可不可写（只 stat / access，不创建文件）。
 */
let lastSecretStoreFailed = false

function canStoreSecret(): boolean {
  if (lastSecretStoreFailed) return false
  try {
    if (fs.statSync(shareSecretsKeyPath()).size === SECRET_KEY_LENGTH) return true
  } catch {
    // 还没有密钥文件：退到「目录可写吗」——首次真写密码时才会创建它。
  }
  try {
    fs.accessSync(path.dirname(shareSecretsPath()), fs.constants.W_OK)
    return true
  } catch {
    return false
  }
}

/**
 * 读取密文表。
 *
 * 任何一步失败（文件不在、JSON 坏了、读不动）都返回空表 ——
 * 与记账文件同样的取舍：这份东西丢了只是「密码框不回显」，不该让分享功能整体不可用。
 * 唯一**不**静默的地方是「钥匙换了」（见 `readShareSecret`）：那种情况下
 * 密文虽然解不开，但指纹还在，界面能据此说清「本机记过、但这台机器解不开了」。
 *
 * 注意这里**没有**任何「先问能不能加密」的前置判断：那正是旧实现弹框的根源。现在的
 * 顺序是「先读文件（纯 IO），真有密文才解密」—— 没有密文时一个字节都不会碰密钥文件。
 */
function readShareSecrets(): ShareSecretMap {
  try {
    const text = fs.readFileSync(shareSecretsPath(), 'utf-8')
    const parsed = JSON.parse(text) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const map: ShareSecretMap = {}
    for (const [remoteId, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!value || typeof value !== 'object') continue
      const raw = value as Record<string, unknown>
      if (typeof raw.value !== 'string' || !raw.value) continue
      map[remoteId] = {
        key: typeof raw.key === 'string' ? raw.key : '',
        value: raw.value,
      }
    }
    return map
  } catch {
    return {}
  }
}

/** 落盘密文表。写失败时把 `lastSecretStoreFailed` 置真，界面据此给出「这台机器存不住」的说明。 */
function writeShareSecrets(map: ShareSecretMap): void {
  const target = shareSecretsPath()
  try {
    // 与记账文件同款：先写临时文件再改名，避免写到一半被杀留下半截密文表。
    const temp = `${target}.${randomUUID()}.tmp`
    fs.writeFileSync(temp, JSON.stringify(map, null, 2), 'utf-8')
    fs.renameSync(temp, target)
    lastSecretStoreFailed = false
  } catch {
    lastSecretStoreFailed = true
  }
}

/**
 * 记下某个线上文档的访问密码明文（加密后落盘）。
 *
 * `null` 表示**删除**这一条（取消密码、或取消分享）—— 用户明确表示不想再用它了。
 * 加密失败（密钥读写不了）时直接不写，并把 `lastSecretStoreFailed` 置真 ——
 * 本次运行内仍能回显（调用方手里就有明文），只是关掉应用后没有了。
 */
function putShareSecret(id: number, password: string | null): void {
  const map = readShareSecrets()
  if (password === null) {
    if (!(String(id) in map)) return
    delete map[String(id)]
    writeShareSecrets(map)
    return
  }
  const value = encryptShareSecret(password)
  if (!value) {
    lastSecretStoreFailed = true
    return
  }
  map[String(id)] = { key: secretCipherKey(), value }
  writeShareSecrets(map)
}

/**
 * 「密码回显」用到的解密结果。
 *
 * `recorded` 与 `password` 分开返回，是因为它们回答的是两个不同的问题：
 *   `recorded` = 本机记过这条链接的密码吗（用来决定界面要不要给「回显未能读取」的说明）；
 *   `password` = 能不能解开并交回那一串明文。
 * 只在「记过、但钥匙换了解不开」时两者不一致。
 */
interface RecalledSecret {
  recorded: boolean
  password: string
}

/**
 * 读出某个线上文档的密码明文（解不开时 `password` 为空、`recorded` 仍为真）。
 *
 * 只有「文件里确实有这一条、且实现标识对得上」时才会去碰密钥文件 ——
 * 没有密文的机器上（绝大多数情况），这条路径只读一个 JSON，零系统交互。
 */
function readShareSecret(id: number): RecalledSecret {
  const entry = readShareSecrets()[String(id)]
  if (!entry) return { recorded: false, password: '' }
  const recorded = { recorded: true, password: '' }
  if (entry.key !== secretCipherKey()) return recorded
  const password = decryptShareSecret(entry.value)
  return password ? { recorded: true, password } : recorded
}

/* ------------------------------------------------------------------ 接口调用 */

/** 线上文档 id 与分享链接的组装（`renderMd` 落地页地址 + id）。 */
function shareUrl(id: number): string {
  return `${RENDER_MD_BASE_URL}?id=${id}`
}

async function withTimeout<T>(run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
  try {
    return await run(controller.signal)
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 解析接口响应。
 *
 * 失败一律抛 `Error`，message 优先透传接口的 `msg`：接口的失败文案本身已经很清楚
 * （「参数错误(请传入md_text)」「header中请传入token」），再包一层只会让用户更难定位。
 */
async function readPayload(response: Response): Promise<MdDocumentResponse> {
  if (response.status >= 500) throw new Error(`接口不可用：HTTP ${response.status}`)
  let payload: MdDocumentResponse
  try {
    payload = (await response.json()) as MdDocumentResponse
  } catch {
    throw new Error('接口返回的不是合法 JSON')
  }
  if (payload.status !== 'success') throw new Error(payload.msg || `接口返回失败（HTTP ${response.status}）`)
  return payload
}

/**
 * 推送结果。
 *
 * `missing` 只在 update 时出现：接口对不存在的 id 也返回「请求成功」，
 * 必须自己看 affectedRows 才能区分「更新成功」与「这一行没了」。
 */
type PushOutcome =
  | { kind: 'updated' }
  | { kind: 'missing' }
  | { kind: 'created'; id: number }

/**
 * 推送内容：id 为空走 add（拿新 id），否则走 update；标题与正文一并写入。
 *
 * `title` **每次都发**：线上服务端把它列为必填，且正文/标题都由调用方传值
 * （见文件头第 5 点）。这里不再有「标题为空就不带该字段」的分支 —— 那种请求
 * 在现在的服务端上会被 `参数错误(请传入title)` 整体拒绝。空标题的兜底已在
 * `publishDocumentOnline` 里由 `normalizeMdDocumentTitle` 处理掉。
 */
async function pushDocument(
  markdown: string,
  title: string,
  id: number | null,
): Promise<PushOutcome> {
  return withTimeout(async (signal) => {
    const body: Record<string, unknown> = id === null
      ? { title, md_text: markdown }
      : { id, title, md_text: markdown }
    const response = await fetch(`${MD_DOCUMENT_API}/${id === null ? 'add' : 'update'}?test=1`, {
      method: 'POST',
      // 见文件头第 2 点：只带白名单内的字段，多余 query 一律会被接口拒绝。
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body),
      cache: 'no-store',
      signal,
    })
    const payload = await readPayload(response)

    if (id !== null) {
      /*
       * update 对不存在的 id 也是「请求成功」：MySQL 的 update 只回
       * affectedRows / changedRows = 0，接口并不把它当失败。
       *
       * changedRows = 0 不算异常 —— 内容没变时它就是 0，此时行确实在。
       * 只有 affectedRows 也为 0 才说明「这一行根本没匹配到」：线上记录被删了，
       * 此时回退到新建，否则这个文档的分享链接会永远停在旧内容、且用户看不到任何报错。
       */
      return Number(payload.data?.affectedRows ?? 0) > 0 ? { kind: 'updated' } : { kind: 'missing' }
    }

    const insertId = Number(payload.data?.insertId)
    if (!Number.isInteger(insertId) || insertId <= 0) throw new Error('接口未返回新增文档 id')
    return { kind: 'created', id: insertId }
  })
}

/** 查询线上文档是否真的存在（分享前的自检 + update 报「行不存在」时的复核）。 */
async function fetchDocumentExists(id: number): Promise<boolean> {
  return withTimeout(async (signal) => {
    const response = await fetch(`${MD_DOCUMENT_API}/get?id=${id}&test=1`, {
      cache: 'no-store',
      headers: { Accept: 'application/json' },
      signal,
    })
    const payload = await readPayload(response)
    return (payload.data?.list ?? []).length > 0
  })
}

/**
 * 读取线上那条记录的访问权限（`get` 直出 DB 值，这里只取「是否设了密码」这一位）。
 *
 * `password` 列（md5 哈希）照样会被接口吐出来，但客户端**不把它当密码用** ——
 * 它只被拿去与「本机记的明文」比一次，用来判断本机那份回显是不是仍然有效
 * （见 `resolveSharingAccess`），既不返回给渲染层也不落进任何本地文件。
 */
async function fetchDocumentSharingAccess(id: number): Promise<Omit<DocumentSharingAccess, 'password' | 'passwordIsCurrent' | 'passwordRecallable'> & { passwordHash: string }> {
  return withTimeout(async (signal) => {
    const response = await fetch(`${MD_DOCUMENT_API}/get?id=${id}&test=1`, {
      cache: 'no-store',
      headers: { Accept: 'application/json' },
      signal,
    })
    const payload = await readPayload(response)
    const record = payload.data?.list?.[0]
    if (!record) {
      return { exists: false, title: '', isSetPassword: false, passwordHash: '' }
    }
    return {
      exists: true,
      title: typeof record.title === 'string' ? record.title.trim() : '',
      // 接口里是 char(1)，不同驱动下可能回 '2' 或 2，两种都认。
      isSetPassword: String(record.is_set_password ?? '') === String(PASSWORD_FLAG_SET),
      // 仅在「确实设了密码」时才留着这个哈希用于比对；没设时它必然是 NULL。
      passwordHash: typeof record.password === 'string' ? record.password.toLowerCase() : '',
    }
  })
}

/**
 * 对外出口：线上标记 + 本机回显，合成一份界面能直接用的状态。
 *
 * 合并规则两句话：**「是否设了密码」以线上为准，「密码是什么」以本机为准。**
 *
 *  - 线上说 `is_set_password = 1`（没设），本机却记着密文 —— 那是历史残留（比如在另一台
 *    机器上取消了密码）。此时必须按「没设」显示，并且**把过期的明文清掉**：留着它只会在
 *    用户下次打开弹窗时，把一个早已不生效的密码回显成一个正在生效的密码。
 *  - 线上说 2（已设），本机没有密文 —— 在别的机器上设的密码。`password` 给空串，
 *    界面显示「已设置密码」但输入框为空（`passwordRecallable: false`），不假装知道内容。
 *  - 两边都有时再比一次哈希，确认回显的这串就是线上生效的那串（`passwordIsCurrent`）：
 *    用户在另一个客户端改过密码的话，本机记的还是旧的，界面要能说出这一层区别。
 */
async function resolveSharingAccess(id: number): Promise<DocumentSharingAccess> {
  const access = await fetchDocumentSharingAccess(id)
  const recalled = readShareSecret(id)

  if (!access.isSetPassword) {
    if (recalled.recorded) putShareSecret(id, null)
    return {
      exists: access.exists,
      title: access.title,
      isSetPassword: false,
      password: '',
      passwordIsCurrent: false,
      passwordRecallable: false,
    }
  }

  return {
    exists: access.exists,
    title: access.title,
    isSetPassword: true,
    password: recalled.password,
    passwordIsCurrent: Boolean(recalled.password) && serverPasswordHash(recalled.password) === access.passwordHash,
    passwordRecallable: canStoreSecret(),
  }
}

/**
 * 设置 / 取消线上文档的访问密码。
 *
 * 走一次**独立的 update**（不复用 pushDocument）：pushDocument 只推 title / md_text，
 * 接口在入参没有 is_set_password 时不会动密码状态 —— 反过来，一次「重新分享」也不会
 * 把用户设好的密码冲掉（实测确认）。
 *
 * `password` 传明文，服务端 `checkPassword` 自行加密（`md5(明文 + 服务端私钥)`）后入库；
 * 客户端不掌握那把私钥，也**不做**本地哈希 —— 自己算一份再传上去只会存成错的哈希。
 */
async function updateDocumentSharingAccess(id: number, isSetPassword: boolean, password: string): Promise<void> {
  const body: Record<string, unknown> = {
    id,
    is_set_password: isSetPassword ? PASSWORD_FLAG_SET : PASSWORD_FLAG_NOT_SET,
  }
  // 取消密码时不带 password：接口对「不设置密码 + 携带 password」的组合是直接拒绝的。
  if (isSetPassword) body.password = password

  await withTimeout(async (signal) => {
    const response = await fetch(`${MD_DOCUMENT_API}/update?test=1`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body),
      cache: 'no-store',
      signal,
    })
    const payload = await readPayload(response)
    /*
     * 与 pushDocument 同一个坑：update 对不存在的 id 也返回「请求成功」，
     * 只有 affectedRows = 0 才能区分「写进去了」与「线上那条已经没了」。
     * 不查这一下，用户会以为密码设上了，实际上他拿到的是一个指向空记录的链接。
     */
    if (Number(payload.data?.affectedRows ?? 0) <= 0) {
      throw new Error('线上文档不存在或已被删除，请重新分享后再设置')
    }
  })
}

async function removeDocument(id: number): Promise<void> {
  await withTimeout(async (signal) => {
    const response = await fetch(`${MD_DOCUMENT_API}/remove?test=1`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ id }),
      cache: 'no-store',
      signal,
    })
    await readPayload(response)
  })
}

/* ------------------------------------------------------------------ 对外动作 */

/**
 * 把文档源码分享到线上：先按记账里的 id 更新，没有记账（或线上那条已不存在）就新建。
 *
 * 顺序（不能颠倒）：**先**把正文里的本地图片传到云端图床并替换地址，**再**推 md。
 * 反过来的话云端会先存下一份带 `forge-document-image://` 的正文 —— 那个协议只有本机
 * 主进程认得，落地页上就是一排破图，而且用户点开链接的瞬间正好看到这一版。
 *
 * `forceNew = true` 时跳过已分享的 id 直接新建一条 —— 用于「线上那条被别的客户端删了」
 * 或用户想在重新分享时另起一份的场景。
 *
 * `title` 由调用方传入（渲染层持有「用户此刻看到的标题」，可能还在防抖落库窗口里），
 * 这里只负责按服务端上限收口；标题为空时退到 `fallbackTitle`（调用方传本地默认名）。
 *
 * 返回体里的 `title` 就是**真的写进云端的那个值**：`safeTitle` 按服务端列宽收口后原样发出，
 * 服务端不再有「认不认识 title」的分别（见文件头第 5 点），界面据此显示「云端标题」。
 * `images` 同理是「这一次图片处理的结果」，失败的那几张在落地页上仍是本地协议地址。
 *
 * 最后顺带做一件本地的事：图片地址被换掉之后，把那份正文写回文档库（见
 * `PublishDocumentOptions.persistRewrittenContent`）—— 「上传过的图以后不再重复上传」
 * 这条靠的就是它。
 */
export interface PublishDocumentOptions {
  /**
   * 本地库里的正文与「要推的正文」不一致时，是否把后者写回文档库。
   *
   * 默认 true（分享按钮那条路径）：用户点「分享」之后，正文里的图片地址就地变成线上
   * 地址，本地库同步跟上 —— 不需要他再手工保存一次，而且第二次分享时正文里已经没有
   * 本地图片可收集，同一张图不会再被上传一遍。
   *
   * 调用方显式传 false 的唯一场景是「正文由渲染层自己写回编辑器」：那种情况下渲染层
   * 会用返回的 `imageReplacements` 走既有的落库通道（带编辑代数校验，避免覆盖用户刚打的
   * 字），主进程再写一次就是两条路径同时改同一份正文。
   */
  persistRewrittenContent?: boolean
}

export async function publishDocumentOnline(
  documentId: string,
  markdown: string,
  title = '',
  fallbackTitle = '',
  forceNew = false,
  options: PublishDocumentOptions = {},
): Promise<DocumentPublishResult> {
  const safeTitle = normalizeMdDocumentTitle(title, fallbackTitle)
  /*
   * 图片上传不做任何记账（见 online-images.ts 文件尾说明），因此每次分享都重新走一遍。
   *
   * 但**收集**这一步本身是有界的：正文里留下的本地图片只会越来越少（传成功的那些在
   * 上一次分享时就已经被换成了线上地址），一张都已经没有时这里直接返回，不产生任何请求。
   */
  const prepared = await uploadLocalDocumentImages(markdown)
  const map = readShareMap()
  const existing = forceNew ? undefined : map[documentId]

  /*
   * 先把本地库里的正文换成「图片地址已经是线上地址」的那一份，**再**推 md。
   *
   * 顺序不能反：先推的话，本地库与线上会短暂地指向不同的图片地址，而这一次落库失败
   * （磁盘满 / 库被占）本不该影响分享本身 —— 写成「推成功但库没跟上」，用户的观感是
   * 「分享出去了，但我这边的图还是本地的」，下一次分享会对同一张图再传一遍。
   * 反过来先落库，落库失败就直接抛出去，用户看到「分享失败」，本地与线上都还是旧状态，
   * 不存在任何一半一半的现场。
   *
   * 落库在推 md 之前还有一层实际收益：图片刚传上去、本地文件大多还在页缓存里，
   * 这一步（纯本地 SQLite 写）比网络快得多，串行的总耗时基本不变。
   */
  const changed = prepared.markdown !== markdown
  if (changed && options.persistRewrittenContent !== false) {
    try {
      saveDocumentContent(documentId, prepared.markdown)
    } catch (error) {
      /*
       * 本地文档已被删除（在别的实例 / 另一个窗口里删的）时这里会抛「文档不存在」。
       *
       * 这不该阻断分享：分享是「把这篇文章发出去」，与本地是否还留着这一篇无关，
       * 而线上记录（如果有）仍然要按原逻辑处理。只在控制台留一条记录。
       */
      console.warn('[documents] failed to persist rewritten image sources:', error)
    }
  }

  let id: number
  let created: boolean

  if (existing) {
    const outcome = await pushDocument(prepared.markdown, safeTitle, existing.id)
    if (outcome.kind === 'updated') {
      id = existing.id
      created = false
    } else {
      // 推送时线上记录已不在（被其它客户端删了）：新建一条并覆盖记账，
      // 否则这个文档的分享链接会永远停在旧内容。
      id = await createDocumentOnline(prepared.markdown, safeTitle)
      created = true
    }
  } else {
    id = await createDocumentOnline(prepared.markdown, safeTitle)
    created = true
  }

  const url = shareUrl(id)
  map[documentId] = { id, url, updatedAt: new Date().toISOString() }
  writeShareMap(map)
  return {
    id,
    url,
    created,
    title: safeTitle,
    images: prepared.images,
    // 见 `DocumentPublishResult.imageReplacements`：让渲染层也能把编辑器里的地址换掉。
    imageReplacements: prepared.replacements,
  }
}

/** 新建线上文档并返回 id（add 的唯一出口，方便调用点读起来是「新建」而不是「推送」）。 */
async function createDocumentOnline(markdown: string, title: string): Promise<number> {
  const outcome = await pushDocument(markdown, title, null)
  if (outcome.kind !== 'created') throw new Error('接口未返回新增文档 id')
  return outcome.id
}

/**
 * 取消分享：删掉线上那条文档。
 *
 * 线上记录已经不存在时也按成功处理（返回 false 表示「本来就没了」）——
 * 这种情况下用户的意图已经达成，再抛错只会让人以为「取消失败」，从而反复去点。
 */
export async function unpublishDocumentOnline(documentId: string): Promise<boolean> {
  const map = readShareMap()
  const existing = map[documentId]
  if (!existing) return false

  let removed = true
  try {
    await removeDocument(existing.id)
  } catch (error) {
    // 网络失败与「记录已不存在」在这里分不开（remove 从不报 not found），
    // 因此删除前先确认一次：确认不到就当作已删除，确认得到才把错误抛回界面。
    if (await fetchDocumentExists(existing.id).catch(() => true)) throw error
    removed = false
  }

  delete map[documentId]
  writeShareMap(map)
  /*
   * 线上记录已经删掉了，本机记下的密码明文也一起清 —— 那条 id 不会再被访问
   * （服务端 id 不复用），留着只会是一份永远读不到的机密。
   */
  if (existing) putShareSecret(existing.id, null)
  return removed
}

/** 已分享时返回这条文档的线上信息（分享按钮 / 面板据此展示当前链接）。 */
export function getDocumentShare(documentId: string): DocumentShareRecord | null {
  const record = readShareMap()[documentId]
  return record ? { ...record } : null
}

/** 全部「本地文档 → 线上文档」记账（清库 / 诊断 / 批量对账用）。 */
export function getSharedDocuments(): ShareMap {
  return readShareMap()
}

/**
 * 读取某个线上文档当前的访问权限（是否设了密码 + 本机记下的密码明文）。
 *
 * 存疑点：这条记录**不在记账里**也能查（入参就是线上 id），因此调用方可以拿任意 id 调；
 * 界面侧只会在「已分享」的文档上问，这里不做额外约束 —— 接口本身也没有用户维度。
 */
export async function getDocumentSharingAccess(id: number): Promise<DocumentSharingAccess> {
  if (!Number.isInteger(id) || id <= 0) throw new Error('线上文档 id 不合法')
  return resolveSharingAccess(id)
}

/**
 * 设置 / 取消某个线上文档的访问密码。
 *
 * 与「分享」解耦成两次独立动作的理由：分享是「把内容推上去」，权限是「这条链接谁能看」，
 * 用户可能只想改后者（内容一个字没动）。而接口侧两者确实也是独立的 —— 一次 update 里
 * 只带 is_set_password / password 就不会碰到 md_text。
 *
 * 写成功后**顺手记下明文**（密文落盘，见 `putShareSecret`），这是「回显」的来源：
 * 明文在本地只存在于这一段调用栈里，交给服务端之后就没有第二份了 —— 不在这里记，
 * 关掉弹窗就再也拿不回来。取消密码时把记录删掉（用户明确不要它了，留着是负担）。
 *
 * 返回设置后的状态，供渲染层刷新开关的显示值；`password` 回传的是**本机记忆里**的明文。
 */
export async function setDocumentSharingAccess(
  id: number,
  isSetPassword: boolean,
  password = '',
): Promise<DocumentSharingAccess> {
  if (!Number.isInteger(id) || id <= 0) throw new Error('线上文档 id 不合法')
  if (isSetPassword && !password) throw new Error('请填写访问密码')
  const result = await updateDocumentSharingAccess(id, isSetPassword, password)
  /*
   * 顺手记下明文（密文落盘，见 `putShareSecret`）—— 这是回显的来源：
   * 明文在本地只存在于这一段调用栈里，交给服务端之后就没有第二份了，
   * 不在这里记，用户关掉弹窗就再也拿不回那串密码（服务端存的是不可逆哈希）。
   */
  putShareSecret(id, isSetPassword ? password : null)
  return {
    exists: true,
    title: '',
    isSetPassword,
    password: isSetPassword ? password : '',
    // 刚写进去的这一串就是本机记下的那一串，不必再算一次哈希去比：
    // `passwordIsCurrent` 要回答的是「回显出来的密码是否可信」，此刻它当然是。
    passwordIsCurrent: isSetPassword,
    // `passwordRecallable` 说的却是另一件事：这台机器**存不存得住**（密钥文件能否落盘）。
    // 存不住时（磁盘只读 / 目录权限异常）本次运行内仍能回显，但关掉应用就没了 ——
    // 界面据此说明，而不是让用户以为「下次打开还在」。
    passwordRecallable: canStoreSecret(),
  }
}

/** 记账文件所在目录（与文档库同目录，诊断 / 日志用）。 */
export function shareMapDirectory(): string {
  return getDocumentsDbDir()
}
