import type { MessageAttachment } from '../agents/types'

/**
 * 「文档」模块（D）主进程 / 渲染进程共享类型。
 *
 * 文档数据落在 agents/sql-DB 目录下的 documents.sqlite（与其它 SQLite 库同目录）：
 *  - document_spaces：文档空间
 *  - documents：空间内的文档（Markdown 正文）
 *  - document_chat_messages：每个文档的 AI 助手对话记录
 *
 * 对话消息的附件（粘贴的截图 / 选择的本地文件）复用 Ai-agent 的 MessageAttachment 结构，
 * 因此这里从 agents 模块引入类型，保证两处附件的序列化格式一致。
 */

export interface DocumentSpace {
  id: string
  name: string
  position: number
  createdAt: string
  updatedAt: string
}

export interface DocumentMeta {
  id: string
  spaceId: string
  title: string
  position: number
  createdAt: string
  updatedAt: string
  /** 正文字符数（不含空白），用于左侧列表展示 */
  charCount: number
}

/**
 * 文档来源：由哪个 agent 会话「沉淀技术文档」而来。
 *
 * 只存 id、不存名字：会话标题可以被用户随时重命名，项目名也可以改，
 * 名字快照一旦落库就会过期。展示时按 id 回查实时名字，查不到（会话已归档删除 /
 * 项目已移除）时按「-」处理 —— 与「本来就不是沉淀来的」在界面上同款，
 * 宁可少显示一行，也不显示一个已经对不上的旧名字。
 */
export interface DocumentOrigin {
  projectId: string
  sessionId: string
}

export interface DocumentDetail extends DocumentMeta {
  content: string
  /** 从 agent 会话沉淀而来时才有值（见 `DocumentOrigin`） */
  origin?: DocumentOrigin
}

/**
 * 「文档详情」弹窗的数据：创建 / 更新时间 + 来源会话的可读名称。
 *
 * 由主进程一次性拼好，渲染层不再自己翻项目与会话表：
 * 会话与项目都在主进程侧存储，渲染层没有直接读它们的接口。
 */
export interface DocumentInfo {
  id: string
  title: string
  createdAt: string
  updatedAt: string
  /**
   * 来源会话的可读标识：`项目名 - 会话名`；不是沉淀来的、或来源已不可解析时为 null。
   * 名字多长都由渲染层截断，这里给完整值。
   */
  originLabel: string | null
}

/** 左侧目录树：空间 + 空间内文档 */
export interface DocumentSpaceNode {
  space: DocumentSpace
  documents: DocumentMeta[]
}

/**
 * 「文档」库的物理位置。
 *
 * 文档正文不在工作区里，模型的 read_file 读不到；把库文件位置与可直接执行的
 * sqlite3 查询命令交给它，它才可能用 run_command 自行回查（例如引入的正文在
 * 历史轮次里被省略之后）。
 *
 * 目录由主进程按当前运行环境解析（线上 ~/8-forge-ai、本地开发 ~/8-forge-ai-dev），
 * 独立文档窗口还会指回主实例的 sql-DB，因此不能让渲染层自己拼。
 */
export interface DocumentStorageInfo {
  /** 库所在目录的绝对路径 */
  dir: string
  /** 库文件名（documents.sqlite） */
  fileName: string
  /** 库文件的绝对路径 */
  filePath: string
  /** 展示用路径：用户主目录替换成 ~（提示词里给人 / 给模型都更好读） */
  displayDir: string
  /** 展示用库文件路径（~ 开头） */
  displayFilePath: string
}

/**
 * 「文档库被本窗口之外的写入方改动了」的通知载荷。
 *
 * 只带定位信息（哪篇文档、什么动作），不带正文：消费方（DocumentPanel）要做的是
 * 重新拉一次目录树，正文始终以库里为准。`action` 让界面能区分「新建了」和
 * 「刚被删掉」这两种需要在本地收拾状态的情况。
 */
export interface DocumentLibraryChangePayload {
  action: 'create' | 'update' | 'delete'
  documentId: string
  title: string
  spaceId: string
  /** 发起方：目前只有 agent 的文档工具会推送这条事件 */
  source: 'agent'
}

/**
 * 文档的线上分享状态。
 *
 * `id` / `url` 来自线上 md 文档接口（服务端的 8ForgeAi/mdDocument，见主进程
 * `electron/documents/online-document.ts`）。接口侧没有任何用户维度，id 即凭证，
 * 因此分享链接就是 renderMd 落地页地址 + id，不需要带 token。
 */
export interface DocumentShare extends DocumentPublishResult {
  /** 本地文档 id */
  documentId: string
  /** 上一次成功推送到线上的时间（ISO 串） */
  updatedAt: string
}

/** 一次「分享到线上」的结果。 */
export interface DocumentPublishResult {
  /** 线上文档 id */
  id: number
  /** 分享链接：`<分享落地页>?id=<id>` */
  url: string
  /** true = 本次新建了线上文档；false = 更新了此前分享出去的那一条 */
  created: boolean
  /**
   * 本次一并写入云端的标题（已按服务端 `varchar(255)` 上限截断）。
   *
   * 回传给界面是为了让弹窗能显示「云端标题」，用户一眼能看出是否被截断 ——
   * 截断本身无法报错（接口只会静默截断），只能摊出来。
   */
  title: string
  /**
   * 正文内嵌图片的处理结果（见 `DocumentPublishImages`）
   */
  images: DocumentPublishImages
  /**
   * **本次真正被换掉的图片地址**：key 是分享前正文里的原样地址，value 是上传后的线上地址。
   *
   * 为什么要把这份映射回传给界面：正文会被改两次，各改各的一份 ——
   *  1. 主进程把「图片地址已是线上地址」的那份写回**文档库**（本地库因此不再持有本地地址，
   *     第二次分享时没有本地图片可收集，同一张图不会再被上传一遍）；
   *  2. 渲染层用同一份映射改写**编辑器里**的正文（用户眼前立刻变成线上地址，也不用他再
   *     手工保存一次）。渲染层不能照着 `images` 报告自己去推地址，那份报告只有张数与原因，
   *     没有逐条对应关系。
   *
   * 只含**上传成功**的那几张；被跳过的（本地文件不存在 / 格式不支持 / 超过 8MB）与上传失败
   * 的都不在其中 —— 它们没有线上地址可换，正文里保留本地地址是设计如此（静默删掉引用
   * 等于改掉用户的正文）。
   *
   * 没有可换的地址时为空对象，调用方据此直接跳过改写（不必白跑一次字符串替换）。
   */
  imageReplacements: Record<string, string>
}

/**
 * 分享时正文里**本地图片**的处理结果。
 *
 * 正文里的图片在本地是 `forge-document-image://local/<文件名>`（或 markdown-images 的
 * `forge-markdown-image://`），这个协议只有本机能解析 —— 直接分享出去，别人打开的落地页
 * 只会看到破图。因此发布前会把这些图片先传到云端图床，并把正文里的地址换成返回的
 * `https://<图床域名>/img/saveImg/<文件名>`（见主进程
 * `electron/documents/online-images.ts`）。
 *
 * 这份报告存在的理由与 `title` 一样：**失败不能只是静默**。图片上传失败时分享本身
 * 仍然会成功（md 已经推上去了），用户不去打开落地页就永远发现不了有几张图是破的。
 */
export interface DocumentPublishImages {
  /** 正文里引用的本地图片数（按「目录 + 文件名」去重，同一张图出现多次只算一张） */
  total: number
  /** 成功上传并替换为线上地址的数量 */
  uploaded: number
  /** 没有上传的数量：本地文件不存在、或后缀不在服务端白名单内 */
  skipped: number
  /** 上传尝试失败的数量（网络不通 / 接口报错 / 返回体里没有 url） */
  failed: number
  /** 逐条问题（文件名 + 原因），供分享弹窗原文摊给用户 */
  issues: Array<{ name: string; reason: string }>
}

/**
 * 线上文档的访问权限状态（「所有人可访问」/「设置密码」）。
 *
 * 对应接口表 8ForgeAi_md_document 的两个字段（服务端 `8ForgeAi/mdDocument` 控制器）：
 *   is_set_password  char(1)     '1' = 不设置（默认）；'2' = 设置密码
 *   password         varchar(1000)  仅设置密码时存在；存的是 `md5(密码 + 服务端私钥)`，不是明文
 *
 * 两点来自接口实现、不是猜测：
 *
 * 1. **查询接口会把 password 原样回吐**（`get` 走通用 select，直出 DB 值）。客户端只读
 *    `is_set_password` 这一位来判断「是否已设密码」，从不读、也不存储 password 的值 ——
 *    那是服务端的哈希，对本地没有任何用处，落进日志 / 界面只会白白扩散。
 *
 * 2. **`update` 不带这两个字段时不会改动密码状态**（接口只有在入参出现 is_set_password 时才
 *    走组合校验与写库）。所以「重新分享」（只推 title / md_text）会保留此前设好的密码，
 *    访问权限的改动必须由一次**独立的 update** 完成 —— 见主进程 `setDocumentSharingAccess`。
 */
export interface DocumentSharingAccess {
  /**
   * 线上记录是否还在。
   *
   * 记账文件只记「本机分享过」，线上那条可能已被别的客户端删掉；此时读写密码都会失败，
   * 界面据此提示「重新分享会新建一条」。
   */
  exists: boolean
  /** 云端标题（服务端 varchar(255) 截断后的值；读不到时为空串），仅供诊断与提示 */
  title: string
  /** 是否设置了访问密码 */
  isSetPassword: boolean
  /**
   * 本机记下的密码明文（用于弹窗里**回显**用户刚设的那一串）。
   *
   * 来源只能是本机：服务端存的是 `md5(明文 + 私钥)`，单向不可逆（服务端的密码工具模块），
   * 没有任何接口能把明文还回来。所以主进程在写入成功时顺手把明文加密记在
   * `.document-share-secrets`（AES-256-GCM，密钥是本机 `.document-share-key`），
   * 读的时候解密交回。刻意不用系统钥匙串：那会在打开文档时弹一次系统授权框，
   * 见 electron/documents/online-document.ts 里「为什么不再用 safeStorage」一节。
   *
   * 三点约定：
   *  1. **它不决定「是否设了密码」** —— 那一位永远以线上 `is_set_password` 为准；
   *     线上说没设时这里一律是空串（过期的本机记录会被顺手清掉）。
   *  2. 在别的机器上设过密码时这里是空串 —— 本机确实不知道内容，不假装知道。
   *  3. 只用于显示与「有没有改动」的比较，不参与任何鉴权判断（服务端根本不校验密码）。
   */
  password: string
  /**
   * `password` 是不是「当前线上生效的那一个」。
   *
   * 与 `password` 分开，是因为二者在同一台机器上也可能分叉：用户在**另一个客户端**
   * 把密码改成了别的值，本机记的还是旧的 —— 此时仍会把旧值回显到输入框（那是本机
   * 唯一知道的说法），但界面要能区分「这就是当前密码」与「这是本机记得的旧密码」。
   */
  passwordIsCurrent: boolean
  /**
   * 这台机器是否有能力记住密码（密钥文件能否落到磁盘上）。
   *
   * 为 false 时（磁盘只读、目录权限异常等）密码**不会落盘**：关掉应用再打开
   * 输入框就是空的（本次运行内仍能回显）。界面据此说明原因，而不是让用户以为是
   * 「没保存成功」或者「下次打开还在」。
   *
   * 注意它**不是**「系统给不给钥匙串」：这一版改成写本机密钥文件，判定只读文件系统，
   * 不会触发任何系统授权对话框（旧实现调 safeStorage 会在打开文档时弹一次框）。
   */
  passwordRecallable: boolean
}

/* ------------------------------------------------------------------ 飞书通道 */

/**
 * 飞书通道的可用性探测结果（由 `document:feishu-status` 返回）。
 *
 * 这一组字段回答的是「现在能不能推、以谁的身份推、推完会发生什么」三个问题 ——
 * 它们都无法从本应用的配置里推出来，只能问 `lark-cli` 与飞书服务端。
 *
 * 关于 `identity` 为什么必须摊到界面上（而不是内部消化）：飞书云文档的**归属**跟着身份走。
 *   - `user`：文档建在用户自己的空间里，用户当然打得开；
 *   - `bot`：文档归属**应用**（owner 是一个 appid），用户在自己的飞书里打开会看到
 *     「没有权限访问」—— 这不是 bug，是权限模型决定的。
 * 因此「以 bot 身份创建成功」与「用户能看到这篇文档」是**两件独立的事**，
 * 前端必须在推之前就把这件事说清楚，而不是等用户点开链接才发现打不开。
 */
export interface FeishuChannelStatus {
  /** `lark-cli` 是否可用（找不到可执行文件时为 false） */
  available: boolean
  /** 解析到的可执行文件绝对路径（未找到时为空串） */
  binPath: string
  /** 不可用的原因（已可用时为空串） */
  error: string
  /**
   * 当前会生效的身份：`user` / `bot`。
   *
   * 空串表示还没读到（CLI 报错、输出无法解析），与「探测到是 bot」是两种状态：
   * 前者应当提示「无法确认」，后者才是确定的「将以应用身份创建」。
   */
  identity: 'user' | 'bot' | ''
  /**
   * user 身份是否已登录（`lark-cli auth status` 里的 `identities.user.available`）。
   *
   * 只有它为 true 时 `identity` 才可能取到 `user` —— CLI 在两者都可用时默认 `auto`，
   * 而 auto 的取值受命令类型影响，这里不猜，一律以 CLI 自报的 `identity` 为准。
   */
  userAvailable: boolean
  /** 应用 id（诊断 / 报障时用，非机密） */
  appId: string
  /** CLI 自身给出的说明（原样透传，例如「User identity is missing…」） */
  note: string
}

/**
 * 「切换 lark-cli 应用身份」的结果（由 `document:feishu-config-init` 返回）。
 *
 * 这一组字段存在的理由：`lark-cli config init` **不是原子的** —— 它会先把 appId / appSecret
 * 写进 `~/.lark-cli/config.json`（于是原有的那个应用的配置就被顶掉了），再拿这份新凭据去
 * 换一次 token 做校验。凭据是错的（app 不存在 / secret 不对）时，CLI 以非 0 退出并把错误
 * 打在 stderr，**磁盘上却已经留着那份坏配置** —— 用户下一次点推送会撞上「应用不存在」，
 * 而他刚刚什么都没做错，只是填错了一次 secret。
 *
 * 因此主进程在失败时会回滚配置文件，界面据 `restored` 如实说明「原来的配置已经恢复」，
 * 而不是让用户以为整个通道被自己弄坏了。
 */
export interface FeishuConfigInitResult {
  /** CLI 是否接受并生效了这份凭据 */
  ok: boolean
  /** 本次写入的应用 id（原样回显，便于界面确认写的是哪一份） */
  appId: string
  /** 失败原因（CLI 原始错误体摊成的一句话；成功时为空串） */
  message: string
  /**
   * 失败时是否已把配置文件回滚到本次操作之前的那一份。
   *
   * 成功、或者本次操作之前本来就没有配置（无从回滚）时为 false。
   */
  restored: boolean
}

/**
 * 「发起 lark-cli 登录授权」的结果（由 `document:feishu-login-start` 返回）。
 *
 * 对应终端里的 `lark-cli auth login --scope "docx:document:readonly"`：那条命令会**阻塞**，
 * 直到用户在浏览器里点完授权。应用里不能这么干（IPC 会一直挂着、界面无从提示），
 * 因此拆成两半 —— 这一条只负责「拿到授权链接并开始在后台等」，
 * 之后由界面轮询 `document:feishu-login-status` 得知结果。
 */
export interface FeishuLoginStartResult {
  /** 是否成功拿到授权链接并进入等待。false 时 `message` 是原因 */
  ok: boolean
  /**
   * 需要用户在浏览器里打开的授权地址（CLI 返回的 `verification_url`）。
   *
   * 刻意**原样透传**：它是 CLI 生成的一次性链接（含 flow_id / user_code），
   * 任何在本地的拼接或转义都会让它失效。
   */
  verificationUrl: string
  /** 失败原因（CLI 原始错误摊成的一句话；成功时为空串） */
  message: string
}

/**
 * 登录授权的当前进展（由 `document:feishu-login-status` 返回，由界面轮询）。
 *
 * 四个状态位不是「进度百分比」那类装饰信息，每一个都对应界面上的一个不同画面：
 *  - `idle`：没有在等（重新打开弹窗时的初值）；
 *  - `pending`：CLI 正在后台轮询飞书，`verificationUrl` 要给用户看；
 *  - `success`：`auth status` 已确认 user 身份可用 —— 此时才可以告诉用户「可以推送了」；
 *  - `failed`：链接失效 / 用户拒绝 / 超时，`message` 是原因。
 */
export interface FeishuLoginStatus {
  state: 'idle' | 'pending' | 'success' | 'failed'
  /** 授权地址；非 pending 时保留最后一次的那一条（便于界面上重试时对照） */
  verificationUrl: string
  /** 失败原因（其余状态为空串） */
  message: string
  /**
   * 登录成功后 CLI 自报的身份。
   *
   * 取值来自 `auth status` 的 `identity`：登录成功的**权威判据**是
   * `identities.user.available === true`，而不是「子进程退出码为 0」——
   * 后者只说明 CLI 自己认为跑完了，能推出什么身份仍由 CLI 现算。
   */
  identity: string
}

/**
 * 「本地文档 → 飞书云文档」的绑定记录。
 *
 * 与自建服务那条通道（`.document-shares`）是**并列的两份记账**，各记各的：
 * 两条通道的 id 体系完全不同（自建服务是数字 id，飞书是字符串 token），
 * 合并成一份只会让「这篇文档到底绑定到哪个平台」变成一个需要额外判别的联合类型。
 *
 * 记账的必要性与自建服务侧同理：不记就无从知道「这篇本地文档上一次推到哪个飞书文档」，
 * 每次都会新建一篇，用户手上那条已经发出去的链接永远停在旧内容上。
 */
export interface DocumentFeishuShare {
  /** 本地文档 id */
  documentId: string
  /** 飞书文档 token（形如 `KzoxdQMKaouswexJdVKcofwunKf`） */
  token: string
  /** 飞书文档链接 */
  url: string
  /**
   * 这次绑定是怎么来的：
   *  - `create`：由本应用新建（标题 + 正文一起写进去）；
   *  - `push`：用户指定了一篇**已有的**飞书文档，我们只覆盖它的正文。
   *
   * 需要区分，是因为两者的「更新语义」不同：create 出来的文档可以连标题一起改；
   * 而 push 进来的文档标题由用户在飞书里维护，我们只动正文（见 `publishDocumentToFeishu`）。
   */
  mode: 'create' | 'push'
  /** 上一次推送成功的时间（ISO 串） */
  updatedAt: string
  /** 上一次真正写进云端的标题（create 模式下才有意义） */
  title: string
  /** 上一次推送时实际使用的身份（`user` / `bot`） */
  identity: string
}

/**
 * 一次「推送到飞书」的结果。
 *
 * 与 自建服务的 `DocumentPublishResult` 刻意不共用：两者除了「成功 / 失败」之外没有共同字段
 * （id 类型、权限模型、图片处理、告警结构都不同），硬凑一个父类型只会让消费点到处做判别。
 */
export interface FeishuPublishResult extends DocumentFeishuShare {
  /** true = 本次新建了飞书文档；false = 更新了已绑定的那一篇 */
  created: boolean
  /**
   * 飞书侧的权限授予结果（**仅 bot 身份创建时**返回）。
   *
   * `status`：`granted` 已给当前 CLI 用户授予 full_access；`skipped` 没有可用的用户
   * open_id（也就是 bot-only 状态，等同于「用户大概率打不开」）；`failed` 文档已建好但授权失败。
   *
   * 这一项必须回传：它是「创建成功」与「你能打开」之间唯一的线索，丢了它，
   * 用户看到的就是「提示成功 + 打开链接说没权限」这种自相矛盾的现场。
   */
  permissionGrant: { status: string; message: string }
  /**
   * 面向用户的告警（本地生成的判读，不是服务端原文）。
   *
   * 与 `serverWarnings` 分开，是因为两者性质不同：这一条是**我们**根据身份 / 授权结果
   * 得出的「你接下来会遇到什么」，可以直接展示；`serverWarnings` 是服务端对本次写入的
   * 技术性告警（例如某段 Markdown 降级了），措辞面向开发者，只适合摊在诊断里。
   */
  warnings: string[]
  /** 服务端返回的写入告警原文（`ok = true` 也可能非空） */
  serverWarnings: string[]
  /** 正文内嵌图片的处理结果（复用 自建服务通道同一套图床机制，见 online-feishu.ts 的说明） */
  images: DocumentPublishImages
  /** 本次真正被换掉的图片地址（含义与 `DocumentPublishResult.imageReplacements` 完全一致） */
  imageReplacements: Record<string, string>
}

/**
 * 「空跑」探测的结果：把要发的请求打出来，但不真的发。
 *
 * 用途是在动手之前回答「能不能发、会发到哪一篇、以什么身份」—— 尤其是身份：
 * 用 bot 身份真跑一次的代价是一篇归属应用、用户打不开的文档，试错成本太高。
 *
 * 注意 `request` 是 `lark-cli` 自己打印的请求体（已脱敏：正文一律走 stdin，
 * 不会出现在命令行里），本模块只做转发，不解析其中的业务字段。
 */
export interface FeishuDryRunResult {
  /** 本次会命中的动作 */
  action: 'create' | 'update'
  /** 目标飞书文档 token（create 时为空串 —— 还没有这篇文档） */
  token: string
  /** 实际会执行的命令（正文以 stdin 传入，故命令行里不含正文） */
  command: string
  /** CLI 打印出的请求（原始字符串，便于诊断时逐字比对） */
  request: string
  /** 本次会使用的身份 */
  identity: string
}

/**
 * 「AI 改动了正文」的一处改动（对应统一 diff 里的一个 hunk）。
 *
 * 行号按**修改后**的正文计：用户看到的是「现在这一处在第几行」，
 * 而不是需要自己换算的旧行号。纯删除的改动沿用删除点在新正文里的落点。
 */
export interface DocumentChangeHunk {
  /** 改动落在修改后正文的第几行（1 起） */
  line: number
  /** 被删掉的行（已去掉前导 `-`） */
  removed: string[]
  /** 新增的行（已去掉前导 `+`） */
  added: string[]
}

/**
 * 「本次改写改了什么」的明细。
 *
 * 与助手消息一起持久化（而不是只存在内存里）：用户重开文档 / 切走再回来，
 * 仍然能看到这条消息当时改了哪几处 —— 只存在内存的话，重新读会话就只剩
 * 一大段「完整文档」，改动点得自己逐行比对。
 */
export interface DocumentChangeSummary {
  /** 新增行数（真实值，不受展示截断影响） */
  added: number
  /** 删除行数（真实值，不受展示截断影响） */
  removed: number
  hunks: DocumentChangeHunk[]
  /** 因超出展示上限被省略的改动处数 */
  omitted: number
}

/**
 * 一个「已应用」的文档块。
 *
 * 「已应用」是**按钮状态**（这条消息的这个块不再提供「确定」），
 * 与「改了哪几处」的明细是两件事，因此这里只记块序号 ——
 * 明细挂在**真正改了正文的那条消息**上（见 `DocumentChatApplyState`）。
 *
 * `summary` 保留为可选，只为了读得回升级前已经落库的老记录（那时明细记在这里）。
 * 不留这个字段，「已应用」会被解析成「没应用过」，按钮重新长出来 ——
 * 对同一段改写再点一次「确定」，就是在已经改过的正文上白跑一轮模型。
 */
export interface DocumentChatAppliedBlock {
  /** 文档块在助手消息里的序号（0 起，只数 ```markdown 块） */
  blockIndex: number
  /** 老数据兼容：升级前把明细记在这里；新记录不再写入（明细见 `kind: 'result'`） */
  summary?: DocumentChangeSummary
}

/**
 * 一条助手消息与「写回正文」的关系。
 *
 * 有两种角色，界面在两种消息上都要收起「确定」按钮 —— 但收起的理由不同：
 *
 *  - `source`：**改写结果消息**，用户就是在这条消息的文档块上点的「确定」。
 *    按 `blocks` 精确到块：模型偶尔会给出多个 ```markdown 块，只有点过的那一个
 *    收起按钮，其余保持可点。用**数组**而不是单个块 —— 否则先应用块 0、
 *    再应用块 1 时，块 0 的「已应用」会被覆盖掉，按钮重新长出来，
 *    用户可以对同一段改写再点一次（正文其实已经改过，再点就是白跑一轮模型）。
 *  - `result`：**应用轮的产出消息**（模型对着当前正文改完后回的那一篇）。
 *    它的文档块本身就是已经写回正文的内容，再给一个「确定」是荒谬的：
 *    正文早就改好了，点下去只会白跑一轮模型。因此整条消息都不再提供按钮。
 *
 * 「这次改了哪几处」的明细挂在 `result` 上（`blocks` 里存再多的 `summary` 也没用）：
 * 明细要展示在**刚刚改了正文的那条回复**后面，也就是应用轮的产出消息 ——
 * 挂在改写结果那条消息上，用户看到的是「上一条写着已应用 + 改动列表，
 * 而真正落笔的最新回复反而没有任何说明」，因果顺序是反的。
 *
 * 顺带解决了另一件事：明细与「已应用」解耦后，一条消息可以应用多个文档块
 * （`blocks` 只记按钮状态），而改动明细始终只有一份、挂在产出消息上，
 * 不会出现「同一批改动在一条消息里被列两遍」。
 */
export type DocumentChatApplyState =
  | { kind: 'source'; blocks: DocumentChatAppliedBlock[] }
  | DocumentChatApplyResult

/**
 * 应用轮的产出消息所记录的状态（`DocumentChatApplyState` 的 `result` 分支）。
 *
 * `summary` 之外还留着**这次的改写前 / 改写后正文**：改动面板底栏上的「撤销」
 * 要能把文档还原到「本次改动之前」，而撤销发生的时间点可能离这次改写很久
 * （用户看完改动才决定撤），当下手上的 `props.document.content` 已经是改后的内容，
 * 无从反推。两份正文都存下来，撤销就是把 `before` 原样写回正文。
 *
 * 只在**真正改动了正文**的那一轮写入这两份内容（`summary` 有增删行时）：
 * 模型白跑一轮（内容没变）时存下来的两份是一样的，撤销按钮也不该出现。
 *
 * `reverted`：这一轮的改动已经被撤销过。界面据此把「撤销」换成一句结果说明
 * （并保留「查看改动」）—— 不落这个标记的话，重开文档按钮又会回来，
 * 用户能对同一处改动反复「撤销」，每次把文档写回同一个旧版本，
 * 而期间的人工编辑会被静默抹掉。
 */
export interface DocumentChatApplyResult {
  kind: 'result'
  summary?: DocumentChangeSummary
  /** 本轮写回正文**之前**的正文（即「撤销」要还原到的那一份） */
  before?: string
  /** 本轮写回的正文（撤销后再点撤销时的比对基准，也用于判断内容是否已被改回去） */
  after?: string
  /** 这一轮的改动已被撤销 */
  reverted?: boolean
}

/**
 * 一次「标记已应用」的入参（见 `markDocumentChatMessageApplied`）。
 *
 * 单独定义而不是复用 `DocumentChatApplyState`：前者是**一次增量更新**
 * （标记某一个块，或标记整条为应用轮产出），后者是消息上的**最终状态**。
 * 两者形状相似但语义不同，混用会让人以为一次调用就能整体覆盖。
 *
 * `result` 的 `summary`：这一轮应用带来的改动明细，随这条产出消息一起落库。
 * 它是**覆盖**语义（新的一轮应用就是新的明细），与 `source` 的逐块合并不一样。
 * 同一条更新里也带上 `before` / `after`（改写前后的正文，供改动面板上的「撤销」用）；
 * 省略时保留已落库的那两份，避免「只更新撤销标记」的一次写入把正文快照抹掉。
 */
export type DocumentChatApplyUpdate =
  | { kind: 'source'; block: DocumentChatAppliedBlock }
  | {
      kind: 'result'
      summary?: DocumentChangeSummary
      /** 改写前的正文（`revertDocumentChatChange` 要还原到的那一份） */
      before?: string
      /** 本轮写回的正文 */
      after?: string
      /** 标记这一轮的改动是否已被撤销 */
      reverted?: boolean
    }

/**
 * 「引用 agent 会话」的一份快照。
 *
 * 办公助手的输入框里敲 `/` 可以引用某个项目里的 agent 会话，作为本轮写作的参考材料
 * （例如「按上次那轮讨论的结论改写这一段」）。
 *
 * 为什么要把整段会话记录快照进这里，而不是只存 sessionId：
 * 文档助手刻意不带工具循环（见 electron/documents/chat.ts 的文件头注释），
 * 模型没有 `read_file`，也没有任何读 agent 会话库的工具。只给 id / 标题，
 * 它拿到的只是一句「引用了一个叫 X 的会话」，等于什么也没给。
 *
 * `content` 是渲染层按会话详情压好的纯文本记录（见 `@/utils/document-session-reference`），
 * 与消息一起落库：重开文档后仍能看到「这一轮引用了哪个会话」，
 * 后续轮次也可以按需把它重新带进上下文。
 */
export interface DocumentSessionReference {
  /** agent 会话 id（同时作为去重键：同一会话在一个输入框里只出现一次） */
  sessionId: string
  projectId: string
  /** 项目名（展示用；会话列表按项目分组，用户需要它来区分同名会话） */
  projectName: string
  /** 项目工作区根路径（模型据此理解会话里提到的相对路径） */
  projectRootPath?: string
  /** 会话标题（已按当前语言翻译过的展示值） */
  title: string
  /**
   * 快照格式版本。
   *
   * 早期版本按 60k 总量 + 单条 6k 做**前缀截断**，落库的快照普遍是被砍掉尾巴的
   * （用户要的最新那条回答恰好被砍）。带旧版本号的快照在下次发送前会被重建一次，
   * 否则老文档会一直拿着一份残缺记录在对话。
   *
   * 缺省（无此字段）= 版本 1，即需要重建。
   */
  contentVersion?: number
  /** 会话消息条数（展示用，也让模型知道记录有多长） */
  messageCount?: number
  /** 会话记录的纯文本快照，下发时受长度上限截断 */
  content: string
}

export interface DocumentChatMessageRecord {
  id: string
  documentId: string
  role: 'user' | 'assistant'
  content: string
  createdAt: string
  /** 用户消息携带的附件（图片 / 文件）；助手消息恒为空 */
  attachments?: MessageAttachment[]
  /** 用户消息引用的 agent 会话；助手消息恒为空 */
  references?: DocumentSessionReference[]
  /**
   * 这条助手消息与「写回正文」的关系。
   *
   * **有值即表示相关文档块已经写回正文**，界面据此收起「确定」按钮。
   * 无值表示从未应用过，按钮保持可点。
   */
  apply?: DocumentChatApplyState
}

export interface DocumentChatHistoryMessage {
  role: 'user' | 'assistant'
  content: string
  /** 历史轮次里的附件：随消息发给模型（图片走多模态、文件走文本/路径） */
  attachments?: MessageAttachment[]
  /** 历史轮次里引用的 agent 会话（正文按轮次省略，标题行始终保留） */
  references?: DocumentSessionReference[]
}

/** 文档编辑模式：富文本（极简块编辑） / 源码编辑 / 仅预览 */
export type DocumentEditMode = 'rich' | 'source' | 'preview'

export interface DocumentChatRequest {
  /** 本次运行 id：渲染层据此过滤流式进度事件，并可中途取消 */
  runId: string
  documentId: string
  documentTitle: string
  documentContent: string
  /** 当前编辑模式，供提示词区分写作语境 */
  mode?: DocumentEditMode
  /** 历史对话（仅文本 + 附件，最新一轮由 prompt 传入） */
  history: DocumentChatHistoryMessage[]
  prompt: string
  /** 本轮用户消息附带的图片 / 文件（粘贴截图、选择本地文件） */
  attachments?: MessageAttachment[]
  /** 本轮用户消息引用的 agent 会话（输入框 `/` 菜单里选的，已经压成纯文本快照） */
  references?: DocumentSessionReference[]
  /** 指定模型；缺省时使用当前启用模型 */
  modelId?: string
}

export interface DocumentChatResult {
  content: string
  reasoning?: string
  tokenUsage?: {
    inputTokens?: number
    outputTokens?: number
  }
  /** 已向用户展示过流式内容的失败原因；为空表示成功 */
  error?: string
  /** 用户主动中断 */
  aborted?: boolean
}

export type DocumentChatProgressKind = 'status' | 'reasoning_delta' | 'text_delta'

export interface DocumentChatProgressEvent {
  runId: string
  documentId: string
  kind: DocumentChatProgressKind
  timestamp: string
  message?: string
  delta?: string
}

export interface DocumentChatModelOption {
  id: string
  name: string
  modelId: string
  reasoningEffort?: string
  active: boolean
}
