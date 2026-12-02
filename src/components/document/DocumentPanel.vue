<script setup lang="ts">
/**
 * 「文档」模块容器：左侧目录（办公空间 / 文档）+ 中间编辑器 + 右侧 AI 助手。
 *
 * 职责划分：
 *  - 本组件负责数据（SQLite 目录树 / 当前文档 / 落库防抖）与窗口级交互（可拖拽分栏）；
 *  - 编辑语义在 DocumentEditorPane，AI 会话在 DocumentAssistantPane。
 * 这样两个子面板都不直接碰 IPC 存储，避免同一份文档被两处写入。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { bridge } from '@/bridge'
import { useToast } from '@/composables/useToast'
import { openExternalHttpUrl } from '@/utils/external-link'
import DocumentTreePane from './DocumentTreePane.vue'
import DocumentHomePane from './DocumentHomePane.vue'
import DocumentEditorPane from './DocumentEditorPane.vue'
import DocumentAssistantPane from './DocumentAssistantPane.vue'
import DocumentShareModal from './DocumentShareModal.vue'
import DocumentFeishuModal from './DocumentFeishuModal.vue'
import ImagePreviewModal from '@/components/agent/ImagePreviewModal.vue'
import ImageContextMenu from '@/components/common/ImageContextMenu.vue'
import { useImageContextMenu } from '@/composables/useImageContextMenu'
import { imageItemFromSrc, useImagePreview } from '@/composables/useImagePreview'
import type { DocumentWritingPresetRequest } from '@/utils/document-writing-presets'
import type { DocumentLibraryChangePayload } from '@shared/documents/types'
import type { DocumentSelectionQuoteRequest } from '@/utils/document-selection-quote'
import { auditDocumentMarkdownFidelity } from '@/utils/document-rich-extensions'
import { stripDocumentTextColorSyntax } from '@/utils/document-text-color'
import type { DocumentCompatRepairOutcome } from '@/utils/document-compat-repair'
import {
  OPEN_DOCUMENT_EVENT,
  takePendingDocumentTarget,
} from '@/composables/useDocumentNavigation'
import { copyImageToClipboard } from '@/utils/image-copy'
import { rewriteUploadedDocumentImageSources } from '@/utils/document-images'
import type {
  DocumentDetail,
  DocumentEditMode,
  DocumentFeishuShare,
  DocumentPublishImages,
  DocumentSharingAccess,
  DocumentSpaceNode,
  FeishuChannelStatus,
  FeishuDryRunResult,
  FeishuLoginStatus,
} from '@shared/documents/types'

const { t } = useI18n({ useScope: 'global' })
const { show: showToast } = useToast()

const SAVE_DEBOUNCE_MS = 600
const TITLE_DEBOUNCE_MS = 900
const MODE_KEY = '8-forge-ai-document-edit-mode'
const TREE_WIDTH_KEY = '8-forge-ai-document-tree-width'
const ASSISTANT_WIDTH_KEY = '8-forge-ai-document-assistant-width'

const tree = ref<DocumentSpaceNode[]>([])
const treeLoading = ref(true)
const activeDocumentId = ref('')
const activeDocument = ref<DocumentDetail | null>(null)
const documentLoading = ref(false)
const mode = ref<DocumentEditMode>('rich')
const saving = ref(false)
const dirty = ref(false)
const saveError = ref('')
const filter = ref('')
/**
 * 已折叠的空间 id。进模块时默认全部收起，**不落 localStorage**
 * （见 `collapseAllSpaces`：持久化会与「下次进来也默认收起」直接冲突）。
 */
const collapsedSpaceIds = ref<string[]>([])
/**
 * 搜索期间被临时展开的那批空间 id。
 *
 * 为什么需要它：进模块时所有空间收起，若折叠状态对搜索结果照样生效，
 * 命中的文档全被藏在收起的分组里，用户只会看到「没有匹配的文档」，搜索等于失效。
 *
 * 为什么不干脆「搜索时无视折叠名单」：那样箭头图标仍显示为收起，用户点分组头
 * 想收起/展开没有任何反馈，像坏掉了。这里改成**换掉传给子组件的值**，
 * 箭头与列表始终用同一份状态，点一下就有正常反馈。
 *
 * 搜索框清空时它交回 `null`，用户搜索前的手动展开/收起不受影响。
 */
const searchExpandedSpaceIds = ref<string[] | null>(null)
const treeCollapsedSpaceIds = computed(() =>
  searchExpandedSpaceIds.value ?? collapsedSpaceIds.value,
)
const assistantBusy = ref(false)
const assistantPaneVisible = ref(true)
/**
 * 「修复兼容」这一轮正在进行：提示条上的按钮据此切成「修复中」并禁用。
 *
 * 为什么不直接用 `assistantBusy`：那是「助手在跑任何一轮」的宽泛状态，
 * 用户自己发一条消息时也会亮。这里只关心这一条通路自己的生命周期 ——
 * 它由 `onCompatRepair` 置位、由助手回报的结论复位（见 `compat-repair-done`）。
 */
const compatRepairing = ref(false)
/** 刚创建的空间 id：让左侧面板直接进入「重命名」输入态（替代不可用的 window.prompt） */
const pendingRenameSpaceId = ref('')

/* ------------------------------------------------------------ 分享到线上 */

/**
 * 分享状态与弹窗。
 *
 * 分三层，各自只做一件事：
 *  - `shareUrl`：当前文档已分享出去的链接（主进程记账），只决定「···」菜单里那一项的文案；
 *  - `shareModalOpen` / `shareLoading` / `shareError`：分享弹窗的展示状态；
 *  - `shareContent` / `shareDocId` / `shareTitle`：这一次真正推上去的「目标快照」。
 *
 * 为什么要快照：发布成功后当前文档可能已经被改名 / 切换，弹窗里写的
 * 「你刚刚分享的这一版」必须对应发起时的内容，不能跟着后续编辑漂移。
 */
const shareUrl = ref('')
/**
 * 弹窗当前对应的**线上 id**（= `shareUrl` 里那个 id 的数値形态）。
 *
 * 单独存一份而不是每次从 url 里解析：权限那组接口要的是数字 id，拼接/解析字符串
 * 只会多一处可能出错的地方。写入时机与 `shareUrl` 完全一致（打开文档时回读、
 * 发布成功后取返回体），两者必须同步更新，否则会出现「链接是新的、权限改到旧的上面」。
 */
const shareRemoteId = ref(0)
const shareModalOpen = ref(false)
const shareLoading = ref(false)
const shareError = ref('')
const shareResult = ref('')
const shareCreated = ref(false)
const shareContent = ref('')
/**
 * 发起分享时那篇文档的 id 与标题（同 `shareContent` 一起构成「这一次发布的目标快照」）。
 *
 * 为什么标题和 id 也要快照：弹窗开着的时候用户完全可以切到另一篇文档、或者改个标题再点
 * 「重试 / 改为新建一条」。若那时才去读 `activeDocument`，就会把 A 的正文推成 B 的分享记录，
 * 或者把正文与标题拆成两篇文档的。这三者必须同源。
 */
const shareDocId = ref('')
const shareTitle = ref('')
/**
 * 本次写入云端的标题（主进程截断后的值）。
 *
 * 与 `shareContent` 一样属于「这一次的结果快照」而不是当前文档的属性：发布成功后用户可能
 * 已经改了标题甚至切了文档，弹窗里要说明的是「你刚刚那一版在云端长什么样」。
 */
const shareCloudTitle = ref('')
/**
 * 本次分享时正文里本地图片的处理结果（上传了几张、哪些没上去）。
 *
 * 与 `shareCloudTitle` 同一个理由做快照：图片是在**发起分享那一刻的正文**里收集的，
 * 之后用户继续编辑正文，这份结果也不该跟着变 —— 弹窗说的是「你刚分享的这一版」。
 */
const shareImages = ref<DocumentPublishImages>(emptyShareImages())

/**
 * 线上那条记录的访问权限（「所有人可访问 / 设置密码」）。
 *
 * 与链接同源：都从线上回读，而不是靠本地记账猜。原因很实在 —— 记账文件只记「本机分享过
 * 这条 id」，管不了别人在别处把密码改成了什么；而权限的真相在服务端那一行里。
 *
 * 存的是**整份** `DocumentSharingAccess` 而不是「是否设了密码」一个布尔：弹窗里还要
 * 回显用户设过的那串密码，而服务端存的是不可逆哈希、回不出来 —— 那份明文只能由本机
 * 记着（主进程加密落盘），随这个对象一起带回来。回读是异步的，所以空值表示「还没读到」，
 * 与「读到了，是所有人可访问」是两种状态，弹窗里不能混为一谈。
 *
 * `shareAccessError` 是「上一次权限改动为什么失败」，成功后立即清空（它有值就压过状态说明行）。
 */
const shareAccess = ref<DocumentSharingAccess | null>(null)
const shareAccessSaving = ref(false)
const shareAccessError = ref('')

/* ------------------------------------------------------------ 推送到飞书 */

/**
 * 飞书通道的状态与弹窗。
 *
 * 与上面自建服务那一组同款分层，但多了一份**通道状态**（`feishuStatus`）：
 * 它回答「lark-cli 在不在、会以什么身份推」—— 前者是能不能用，后者决定了
 * **推送成功的含义**（应用身份建出的文档，用户自己打不开）。
 * 这两件事都无法从本地配置推出来，只能问 CLI，因此打开弹窗时必须现探一次。
 */
const feishuMap = ref<Record<string, DocumentFeishuShare>>({})
const feishuModalOpen = ref(false)
const feishuStatus = ref<FeishuChannelStatus | null>(null)
const feishuStatusLoading = ref(false)
const feishuBinding = ref<DocumentFeishuShare | null>(null)
const feishuPublishing = ref(false)
const feishuError = ref('')
const feishuUrl = ref('')
const feishuCreated = ref(false)
const feishuPushedToTarget = ref(false)
const feishuWarnings = ref<string[]>([])
const feishuServerWarnings = ref<string[]>([])
const feishuImages = ref<DocumentPublishImages>(emptyShareImages())
const feishuDryRunning = ref(false)
const feishuDryRunResult = ref<FeishuDryRunResult | null>(null)
/** 正在写入 lark-cli 应用配置（切换应用身份） */
const feishuConfigSaving = ref(false)
const feishuConfigError = ref('')
/**
 * 登录授权（`lark-cli auth login --scope "docx:document:readonly"`）的进展。
 *
 * `null` = 还没发起过（或者上一次的会话已经被主进程作废，比如换了应用）。
 * 与 `feishuStatus` 分开持有：后者回答「现在会以什么身份推」，是**已经生效**的状态；
 * 这里回答的是「浏览器里那次授权走到了哪一步」，是**正在进行中**的过程。
 */
const feishuLoginStatus = ref<FeishuLoginStatus | null>(null)
const feishuLoginStarting = ref(false)
const feishuLoginError = ref('')

/**
 * 轮询间隔。
 *
 * 1.5 秒：授权完成到界面上显示出来之间，用户最多多等这么久。再密一点（比如 300ms）
 * 换来的只是主进程里一次几毫秒的内存读取，却让「一直没反应」的窗口感觉更短 ——
 * 但这个流程本来就要用户去浏览器里点几下，1.5 秒已经远小于人的操作节奏。
 */
const FEISHU_LOGIN_POLL_MS = 1500

/** 轮询定时器句柄；`null` 表示当前没在轮询。 */
let feishuLoginTimer: number | null = null

function stopFeishuLoginPolling() {
  if (feishuLoginTimer === null) return
  window.clearInterval(feishuLoginTimer)
  feishuLoginTimer = null
}

/** 当前文档是否已绑定飞书文档（决定菜单文案：推送 / 更新）。 */
const feishuBound = computed(() => Boolean(activeDocument.value && feishuMap.value[activeDocument.value.id]))

/**
 * 读当前这一篇的飞书绑定。
 *
 * 与 `refreshShareState` 同一条时机（打开文档时）：菜单文案要立刻正确，
 * 而不是等整份绑定表刷完才变。
 */
async function refreshActiveFeishuShare(documentId: string | undefined) {
  if (!documentId) return
  try {
    const record = await bridge.document.getFeishuShare(documentId)
    // 期间可能已经切走：只认当前这一篇。
    if (activeDocument.value?.id !== documentId) return
    const next = { ...feishuMap.value }
    if (record) next[documentId] = record
    else delete next[documentId]
    feishuMap.value = next
  } catch {
    // 读不到就按「未绑定」处理：它只影响菜单文案，不该在界面上报错。
  }
}

/** 探测飞书通道（用户可能刚在终端里装完 / 登录完，因此每次打开面板都现探）。 */
async function refreshFeishuStatus() {
  feishuStatusLoading.value = true
  try {
    feishuStatus.value = await bridge.document.feishuStatus()
  } catch (error) {
    feishuStatus.value = {
      available: false,
      binPath: '',
      error: messageFromError(error),
      identity: '',
      userAvailable: false,
      appId: '',
      note: '',
    }
  } finally {
    feishuStatusLoading.value = false
  }
}

/**
 * 打开「推送到飞书」面板。
 *
 * 依序做三件事，顺序有讲究：先取绑定（决定弹窗里预填哪条链接），再探通道
 * （决定身份与可用性），最后**不自动推送** —— 与 自建服务分享不同，飞书那边
 * 动一次就是往别人的云文档里写东西，且 bot 身份的代价是不可逆的（建出一篇
 * 用户打不开的文档）。因此这里只把现场摆好，推不推由用户点。
 */
async function openFeishuPublish() {
  const doc = activeDocument.value
  if (!doc) return
  feishuModalOpen.value = true
  feishuError.value = ''
  feishuConfigError.value = ''
  /*
   * 登录相关的提示**先清空**再由 `syncFeishuLoginState()` 按主进程的真实状态写回：
   * 上一次那条失败原因只在那次会话还有效（5 分钟内）时才该重新出现，
   * 无条件留着会让用户一打开弹窗就顶着一条早就无关的红字。
   */
  feishuLoginError.value = ''
  feishuUrl.value = ''
  feishuCreated.value = false
  feishuPushedToTarget.value = false
  feishuWarnings.value = []
  feishuServerWarnings.value = []
  feishuImages.value = emptyShareImages()
  feishuDryRunResult.value = null
  feishuBinding.value = feishuMap.value[doc.id] ?? null
  if (!feishuBinding.value) {
    // 记账可能还没刷新（例如刚在另一个窗口里推过），补一次单点查询。
    feishuBinding.value = await bridge.document.getFeishuShare(doc.id).catch(() => null)
  }
  if (activeDocument.value?.id !== doc.id) return
  await refreshFeishuStatus()
  await syncFeishuLoginState()
}

/**
 * 打开弹窗时补读一次登录状态。
 *
 * 必须问主进程而不是复用内存里的 `feishuLoginStatus`：用户完全可能在弹窗关着的时候
 * 已经去浏览器里点了授权（那条子进程一直在主进程里等），此时**唯一**能知道
 * 「已经登录好了」的地方就是主进程。只在 `pending` 态补起轮询 —— 已经结束的会话
 * 不需要继续问。
 */
async function syncFeishuLoginState() {
  try {
    const status = await bridge.document.feishuLoginStatus()
    feishuLoginStatus.value = status.state === 'idle' ? null : status
    if (status.state === 'pending') {
      startFeishuLoginPolling()
      return
    }
    stopFeishuLoginPolling()
    /*
     * 上一次的失败原因也要接回来：用户很可能是在弹窗关着的时候（切去浏览器）失败的，
     * 重开时唯一能说明「刚才哪里没成」的就是主进程里这条 message。
     * 成功态不需要额外写 error —— 面板由 `loginStatus.state` 直接决定。
     */
    if (status.state === 'failed') feishuLoginError.value = status.message
  } catch {
    // 读不到就按「没有进行中的授权」处理：它只影响提示块，不该在界面上报错。
  }
}

function closeFeishuModal() {
  feishuModalOpen.value = false
  feishuConfigError.value = ''
  /*
   * 停轮询但**不清状态**：用户关掉弹窗不代表放弃授权（他可能正要切到浏览器），
   * 再打开时应当能看到「还在等」这件事 —— 见 `openFeishuPublish` 里那次补读。
   */
  stopFeishuLoginPolling()
}

/**
 * 切换 lark-cli 的应用身份：跑一次 `lark-cli config init`，成功后重新探测通道。
 *
 * 判据是返回体的 `ok`（而不是「有没有抛异常」）：凭据不对时主进程**正常返回**
 * `ok:false`（并已把 `~/.lark-cli/config.json` 回滚成操作前那一份），那不是异常。
 *
 * 成功后必须重探一次 `feishuStatus`：身份、appId、甚至「通道是否可用」都可能因此改变
 * （原本没配置 → 现在配好了），而这几个值主进程不缓存，只有现问 CLI 才准。
 */
async function runFeishuConfigInit(payload: { appId: string; appSecret: string }) {
  feishuConfigSaving.value = true
  feishuConfigError.value = ''
  try {
    const result = await bridge.document.feishuConfigInit(payload)
    if (!result.ok) {
      /*
       * 失败文案带上「原配置已恢复」这一句：否则用户会以为自己把原本能用的飞书通道
       * 弄坏了（CLI 是先写盘后校验的，见 `FeishuConfigInitResult` 的说明）。
       */
      feishuConfigError.value = result.restored
        ? `${result.message}\n${t('document.feishuConfigRolledBack')}`
        : result.message
      return
    }
    // 推送相关的残留状态全部作废：换应用之后，上一次那个「已写入的链接」已经不属于这个身份。
    feishuError.value = ''
    feishuUrl.value = ''
    feishuWarnings.value = []
    feishuServerWarnings.value = []
    feishuDryRunResult.value = null
    /*
     * 登录会话一并作废（主进程那边也已经把它清掉了，见 `initFeishuConfig`）：
     * 换应用之后「已登录」这件事不再成立，界面上不该还挂着上一次的成功状态。
     */
    stopFeishuLoginPolling()
    feishuLoginStatus.value = null
    feishuLoginError.value = ''
    await refreshFeishuStatus()
    showToast(t('document.feishuConfigSaved', { appId: result.appId }), 'success')
    /*
     * 接着走登录授权。
     *
     * 这是用户在终端里的真实操作顺序（`config init` 填 appId/appSecret，紧接着
     * `auth login` 拿个人身份），也是「换了应用就等于换了身份」这一事实的自然延续：
     * 新应用的 user 身份一定是空的（见 `initFeishuConfig` 里作废会话那段），
     * 不接这一步，用户立刻会看到「应用身份 / 文档归应用所有」。
     *
     * 不 await、也不阻断 config init 的成功反馈：万一登录那一步失败（例如新应用没开
     * docx 权限），换应用本身是成功的，界面应当先确认这件事，再把失败原因摊在
     * 登录那一块里。
     */
    void runFeishuLoginStart()
  } catch (error) {
    feishuConfigError.value = messageFromError(error)
  } finally {
    feishuConfigSaving.value = false
  }
}

/**
 * 发起登录授权：拿授权链接 → 打开系统浏览器 → 开始轮询结果。
 *
 * 三步由父级一条线做完（而不是拆给组件），因为 `config init` 成功后也要接上同一个流程：
 * 用户的实际操作顺序就是「先 config init 再 auth login」，两处必须走同一段代码，
 * 否则迟早出现「在终端里跑」与「在弹窗里跑」行为不一致。
 *
 * `scope` 用 `docx:document:readonly`（与那条命令一致），由主进程固定，渲染层不传 ——
 * 它不是一个可以按调用点变化的参数，透传只会多一处需要校验的输入。
 *
 * 浏览器**必须在这里打开**而不是等界面渲染：链接拿到的那一刻就是该跳转的时刻，
 * 让它绕一圈 props 再读，弱网时读到的会是空值，于是浏览器不开、界面却写着「等待授权…」。
 */
async function runFeishuLoginStart() {
  feishuLoginStarting.value = true
  feishuLoginError.value = ''
  try {
    const result = await bridge.document.feishuLoginStart()
    if (!result.ok) {
      /*
       * 顺手把上一次的会话结论清掉：否则「上一轮已成功」这个状态会继续命中
       * 成功提示块，把这次失败的原因压住 —— 用户点了登录，却看见一句
       * 「登录成功！现在可以推送了」，而 CLI 明明报了错。
       */
      feishuLoginStatus.value = null
      feishuLoginError.value = result.message
      return
    }
    /*
     * 先把「等待中」摆在界面上，再开始轮询：否则从拿到链接到第一次读到状态之间
     * 会有一小段「什么都没发生」的空档，用户会重复点按钮。
     */
    feishuLoginStatus.value = {
      state: 'pending',
      verificationUrl: result.verificationUrl,
      message: '',
      identity: '',
    }
    startFeishuLoginPolling()
    /*
     * 打开浏览器。失败（例如链接不是 http/https）时 `openExternalHttpUrl` 返回 false，
     * 但**不当作授权失败**：链接已经完整显示在弹窗里了，用户仍可以复制出去打开 ——
     * 那正是我们把 URL 摊在界面上的理由。
     */
    openExternalHttpUrl(result.verificationUrl)
  } catch (error) {
    feishuLoginError.value = messageFromError(error)
  } finally {
    feishuLoginStarting.value = false
  }
}

/**
 * 开始轮询登录进展。
 *
 * 只在 `pending` 期间跑：读到 `success` / `failed` 就停 —— 继续轮询只会
 * 每秒问一次「有没有变」，而答案已经定了。
 */
function startFeishuLoginPolling() {
  stopFeishuLoginPolling()
  feishuLoginTimer = window.setInterval(() => {
    void pollFeishuLoginOnce()
  }, FEISHU_LOGIN_POLL_MS)
}

async function pollFeishuLoginOnce() {
  let status: FeishuLoginStatus
  try {
    status = await bridge.document.feishuLoginStatus()
  } catch {
    /*
     * 单次读取失败不当作授权失败：IPC 偶发失败（主进程正忙）不该把一次
     * 已经成功了的浏览器授权判死。下一轮再读即可。
     */
    return
  }
  feishuLoginStatus.value = status

  if (status.state === 'pending' || status.state === 'idle') {
    /*
     * `idle` 出现在「主进程的会话被清掉了」（例如中途切过应用）：这次授权已经
     * 无从追踪，停掉轮询并如实说明，而不是让界面一直停在「等待授权…」。
     */
    if (status.state === 'idle') {
      stopFeishuLoginPolling()
      feishuLoginError.value = t('document.feishuLoginExpired')
    }
    return
  }

  stopFeishuLoginPolling()

  if (status.state === 'success') {
    /*
     * 登录成功后必须重探通道：`identity` / `userAvailable` 都会变，
     * 而弹窗里「推送身份」那一段正是靠它渲染的 —— 不重探，用户会看到
     * 「已授权成功」却仍写着「无法确认身份」。
     */
    await refreshFeishuStatus()
    showToast(t('document.feishuLoginSucceeded'), 'success')
    return
  }

  // failed：原因原样交给界面（可能是链接过期、用户拒绝，或 CLI 报错）。
  feishuLoginError.value = status.message || t('document.feishuLoginFailed')
}

/**
 * 用户主动放弃等待。
 *
 * 不只是停轮询：必须让主进程**杀掉**那条阻塞中的子进程并清掉会话，
 * 否则会留下两处尾巴 —— 后台进程继续轮询飞书到 device code 过期；
 * 下次点「登录」时 `startFeishuLogin` 会把这条已经放弃的链接原样交回来。
 */
async function stopFeishuLoginWaiting() {
  stopFeishuLoginPolling()
  feishuLoginStatus.value = null
  feishuLoginError.value = ''
  try {
    await bridge.document.feishuLoginCancel()
  } catch {
    // 取消失败不阻断界面：状态已经清掉了，最坏情况是那条子进程自己等到过期。
  }
}

/**
 * 空跑一次：不发任何请求，只把「会以什么身份、发到哪一篇」摆出来。
 *
 * 这是本通道最重要的一个预防动作。bot-only 状态下真跑一次会建出一篇归属应用、
 * 用户自己打不开的文档，而「会不会这样」在空跑的输出里写得清清楚楚。
 */
async function runFeishuDryRun(payload: { targetUrl: string; forceNew: boolean }) {
  const doc = activeDocument.value
  if (!doc) return
  feishuDryRunning.value = true
  feishuError.value = ''
  try {
    feishuDryRunResult.value = await bridge.document.feishuDryRun({
      documentId: doc.id,
      content: doc.content,
      title: doc.title,
      fallbackTitle: t('document.untitled'),
      targetUrl: payload.targetUrl,
      forceNew: payload.forceNew,
    })
  } catch (error) {
    feishuError.value = feishuErrorFrom(error)
  } finally {
    feishuDryRunning.value = false
  }
}

/**
 * 推送到飞书云文档。
 *
 * 与 `runShare`（自建服务）同款：正文 / 标题取发起时的那一份快照，
 * 并且 `persistRewrittenContent: false` —— 图片地址的落库交给本层，
 * 因为只有这里持有编辑代数（理由见 `runShare` 的说明）。
 *
 * 与自建服务侧的一处**关键不同**：失败时**不会**自动回退成「新建」。
 * 那边 `pushDocument` 遇到「线上记录已不存在」会静默新建一条，因为 id 即凭证、
 * 重建没有副作用；而在飞书这边「更新失败」可能意味着目标文档已被删除或
 * 我们没有它的权限，此时擅自新建会悄悄把内容写进一篇**用户没打算用的**新文档里。
 */
async function runFeishuPublish(payload: { targetUrl: string; forceNew: boolean }) {
  const doc = activeDocument.value
  if (!doc) return
  feishuPublishing.value = true
  feishuError.value = ''
  try {
    const result = await bridge.document.publishFeishu({
      documentId: doc.id,
      content: doc.content,
      title: doc.title,
      fallbackTitle: t('document.untitled'),
      targetUrl: payload.targetUrl,
      forceNew: payload.forceNew,
      persistRewrittenContent: false,
    })
    feishuUrl.value = result.url
    feishuCreated.value = result.created
    feishuPushedToTarget.value = Boolean(payload.targetUrl) || result.mode === 'push'
    feishuWarnings.value = result.warnings ?? []
    feishuServerWarnings.value = result.serverWarnings ?? []
    feishuImages.value = result.images ?? emptyShareImages()
    feishuBinding.value = { ...result }
    feishuMap.value = { ...feishuMap.value, [doc.id]: { ...result } }

    /*
     * 上传成功的图片：把编辑器里的正文也换成线上地址（与自建服务侧同一段逻辑：
     * 只在「用户此刻看到的内容仍然是发起推送时那一份」时才改，否则会抹掉他刚写的字）。
     */
    const replacements = result.imageReplacements ?? {}
    if (Object.keys(replacements).length && activeDocument.value?.id === doc.id) {
      if (activeDocument.value.content === doc.content) {
        const next = rewriteUploadedDocumentImageSources(doc.content, replacements)
        if (next !== doc.content) editorRef.value?.replaceAllContent(next)
      }
    }

    // 有告警时用 toast 再提醒一次：告警里最要紧的那条（bot 身份导致打不开）
    // 恰恰是用户最容易忽略的 —— 它不影响「复制链接」这个动作的成功感。
    if (feishuWarnings.value.length) showToast(feishuWarnings.value[0], 'error')
    else showToast(result.created ? t('document.feishuReadyNew') : t('document.shareToastUpdated'), 'success')
  } catch (error) {
    feishuError.value = feishuErrorFrom(error)
  } finally {
    feishuPublishing.value = false
  }
}

/** 解除本地绑定（飞书上的文档不动 —— 我们没有删它的权限，也不该替他删）。 */
async function runFeishuUnbind() {
  const doc = activeDocument.value
  if (!doc) return
  await bridge.document.unbindFeishuShare(doc.id).catch(() => false)
  feishuBinding.value = null
  const next = { ...feishuMap.value }
  delete next[doc.id]
  feishuMap.value = next
  showToast(t('document.feishuUnbound'), 'success')
}

/** 空报告：初始状态与「这篇文档正文里没有本地图片」共用同一个形状。 */
function emptyShareImages(): DocumentPublishImages {
  return { total: 0, uploaded: 0, skipped: 0, failed: 0, issues: [] }
}

/**
 * 读取当前文档的分享状态。
 *
 * 打在文档打开时（而不是渲染时逐次查询）：主进程要读一次记账文件，没必要每帧问。
 * 失败静默当「没分享过」—— 这只是一个文案开关，读不到不该在界面上报错。
 */
async function refreshShareState() {
  const docId = activeDocument.value?.id
  if (!docId) {
    shareUrl.value = ''
    shareRemoteId.value = 0
    return
  }
  try {
    const share = await bridge.document.getShare(docId)
    // 期间可能已经切走：只认当前这一篇的状态。
    if (activeDocument.value?.id !== docId) return
    shareUrl.value = share?.url ?? ''
    shareRemoteId.value = share?.id ?? 0
    await refreshSharingAccess(share?.id ?? null, docId)
  } catch {
    shareUrl.value = ''
    shareRemoteId.value = 0
  }
}

/**
 * 回读线上那条记录的访问权限。
 *
 * 单独一个请求而不是搭在 get-share 里：`get-share` 只读本地记账文件（快、离线也能答），
 * 而权限必须问线上。两者耦合在一起会让「没网时连菜单文案都刷不出来」。
 *
 * 调用时机有两处：**打开文档**时（见 `refreshShareState`）与**打开分享弹窗**时
 * （见 `shareDocument`）。后者不能省 —— 权限可以在这台机器之外被改（另一个客户端、
 * 甚至同一进程里的其它入口），只在打开文档时读一次，弹窗里显示的就是一个可能已经过期的说法。
 *
 * 失败静默按「未设密码」处理：这只是弹窗里的一组选项，读不到不该在界面上报错，
 * 用户真要改的时候点一下保存，那一次请求自然会给出明确结果。
 */
async function refreshSharingAccess(remoteId: number | null | undefined, docId: string) {
  shareAccessError.value = ''
  if (!remoteId) {
    shareAccess.value = null
    return
  }
  try {
    const access = await bridge.document.getSharingAccess(remoteId)
    // 期间已经切走文档、或者线上 id 换了一条（重新分享成新建）：这次的结果已经不作数。
    if (activeDocument.value?.id !== docId || shareRemoteId.value !== remoteId) return
    shareAccess.value = access.exists ? access : null
  } catch {
    if (activeDocument.value?.id !== docId || shareRemoteId.value !== remoteId) return
    shareAccess.value = null
  }
}

/**
 * 提交访问权限改动（弹窗里 radio / 密码框的落库出口）。
 *
 * 走一次**独立的 update**：只带 is_set_password（+ password），不碰 md_text 与 title ——
 * 内容一个字没改就不该重推，何况重新推 md 还会把正文里已经上传好的图片地址再处理一遍。
 *
 * 成功后立刻回收权限状态：不回读一次，而是直接采用**写入返回的那一份**。这次写入的结果
 * 是确定的（接口返回 affectedRows 才放行），而「再读一次」既多一次往返，又可能与
 * 别的客户端的并发修改混在一起。返回体里还带着本机刚记下的那串密码 —— 回显就是靠它
 * 落到弹窗输入框里的（见 DocumentSharingAccess 的字段说明）。
 *
 * 失败把 message 摊在弹窗里（**不弹 toast**）：错误发生在弹窗内部那一组控件上，
 * 提示就该出现在那里，用户才能照着改；弹窗关掉反而找不到上下文。
 */
async function runUpdateSharingAccess(payload: { isSetPassword: boolean; password: string }) {
  const remoteId = shareRemoteId.value
  if (!remoteId) {
    shareAccessError.value = t('document.shareAccessMissing')
    return
  }
  shareAccessSaving.value = true
  shareAccessError.value = ''
  try {
    const result = await bridge.document.updateSharingAccess({
      id: remoteId,
      isSetPassword: payload.isSetPassword,
      password: payload.password,
    })
    shareAccess.value = result
    showToast(
      result.isSetPassword ? t('document.shareAccessToastOn') : t('document.shareAccessToastOff'),
      'success',
    )
  } catch (error) {
    shareAccessError.value = messageFromError(error)
  } finally {
    shareAccessSaving.value = false
  }
}

/**
 * 分享（或更新分享）到线上。
 *
 * 取 `activeDocument.content` 而不是 agent 的 `lastSavedContent`：用户可能刚打完字、
 * 内容还在 600ms 的落库防抖窗口里，分享出去的必须是他此刻看到的那一份。
 * 落库仍走原有防抖通道，这里不为分享额外打乱保存节奏。
 */
async function shareDocument() {
  const doc = activeDocument.value
  if (!doc) return
  shareDocId.value = doc.id
  shareTitle.value = doc.title
  shareContent.value = doc.content
  shareModalOpen.value = true
  /*
   * 打开弹窗时清掉上一轮留下的权限报错：那说的是「上一次改动为什么失败」，
   * 与这一轮无关。权限的**显示值**刻意不在这里复位 —— 下面会从线上回读一次，
   * 本地凭空清一下只会让「已设密码」的文档在弹窗刚打开那一瞬间显示成「所有人可访问」。
   */
  shareAccessError.value = ''
  // 权限的显示值以线上为准：可能被别的客户端改过，也可能被本进程里的其它入口改过。
  void refreshSharingAccess(shareRemoteId.value || null, doc.id)
  await runShare(false)
}

/**
 * 发起一次发布；`forceNew` 为 true 时忽略已有链接，另起一条线上记录。
 *
 * 正文 / 标题 / 文档 id 全部取自发起时的快照（见 `shareDocId` 的注释）：
 * 重试与「改为新建一条」都走这里，用户中途切文档或改标题都不该影响这一轮的结果。
 * 标题为空时用本地默认名兜底 —— 线上标题是落地页 hero 的来源，空着会退化成抽正文首个 h1。
 *
 * ## 图片地址的落库为什么由本层做（而不是主进程）
 *
 * 上传成功的图片，地址会被换成图床地址，那份正文要写回本地 —— 否则第二次分享时正文里
 * 还是本地地址，同一张图会被再传一遍（见 `DocumentPublishImages` 的接口侧约束）。
 *
 * 主进程有能力直接写库（`document:save-content` 那套），但它不知道用户此刻有没有继续打字：
 * 写库的「编辑代数」校验只在本层有。若两边都写，就会出现「主进程写的是发起分享时那一份、
 * 本层写的是最新那一份」这种交错，谁后到谁赢 —— 用户刚敲的字可能被吞掉。
 * 因此这里传 `persistRewrittenContent: false`，把落库唯一地交给本层：编辑器写回正文后
 * 照常走既有的防抖通道（`scheduleSave`），与「AI 应用到文档」是同一条路径。
 */
async function runShare(forceNew: boolean) {
  const docId = shareDocId.value
  if (!docId) return
  shareLoading.value = true
  shareError.value = ''
  try {
    const result = await bridge.document.publishOnline({
      documentId: docId,
      content: shareContent.value,
      title: shareTitle.value,
      fallbackTitle: t('document.untitled'),
      forceNew,
      // 见本函数开头的说明：正文的落库由本层做（编辑器 + 编辑代数）。
      persistRewrittenContent: false,
    })
    shareResult.value = result.url
    shareCreated.value = result.created
    shareCloudTitle.value = result.title
    shareImages.value = result.images ?? emptyShareImages()
    shareUrl.value = result.url
    /*
     * 上传成功的图片：把**编辑器里**的正文也换成线上地址。
     *
     * 主进程已经改过落库的那一份（documentId 对应的正文）；这里改的是用户眼前这一份，
     * 两者都改完，本地库与编辑器就都是线上地址 —— 第二次分享时正文里已经没有本地图片
     * 可收集，同一张图不会再被上传一遍。
     *
     * 只在「用户此刻看到的内容仍然就是发起分享时那一份」时才改。图片上传要花几秒，
     * 用户在这期间改了正文的话，`imageReplacements` 对应的已经是过时的正文 ——
     * 照着它改写、再整体替换回去，会把他刚写的东西抹掉。此时刻意什么都不做：
     * 图片已经传上去了，只是这次没把地址写回本地，下一次分享会对这些图再传一遍
     * （退化成与改动前一样，而不是拿旧正文覆盖新正文）。这条路径在界面上几乎撞不到
     * （分享弹窗遮住了编辑器），但代码不能靠「撞不到」来正确。
     *
     * 改写走编辑器而不是直接改 `activeDocument.content`：编辑器持有富文本的块视图与
     * Markdown 真源，只改父级那份数据会让两种模式短暂地各显示一份内容。它 emit 出来的
     * `update:content` 会走本层既有的 `onContentChange` → 防抖落库，落的正是这份新正文。
     */
    const replacements = result.imageReplacements ?? {}
    if (Object.keys(replacements).length && activeDocument.value?.id === docId) {
      if (activeDocument.value.content === shareContent.value) {
        const next = rewriteUploadedDocumentImageSources(shareContent.value, replacements)
        // 一个地址都没命中（正文在两次分享之间被改写过）时不做无谓的整体替换。
        if (next !== shareContent.value) editorRef.value?.replaceAllContent(next)
      }
    }
    /*
     * 线上 id 跟着链接一起更新 —— 两者必须同源（见 `shareRemoteId` 的注释）。
     *
     * 这里有一个必须处理的岔路：`forceNew`（「改为新建一条」）或「线上那条被删过、
     * 于是本次回退成新建」都会让 id 变成**另一个**。若还沿用旧 id，用户接下来改的权限
     * 会写到那条被放弃的旧记录上 —— 改了个寂寞，而且错误不可见。
     */
    shareRemoteId.value = result.id
    /*
     * 访问权限的本地说法与线上保持一致。
     *
     * 只有**新建**出来的记录才一定是「所有人可访问」（add 不带 is_set_password 时服务端默认 1）；
     * `created === false`（在原记录上更新）时密码状态由服务端原样保留 —— 实测「重新分享」不会
     * 清掉已设的密码，所以这里**不能**无条件重置，否则界面会显示成「所有人可访问」，
     * 而链接实际上仍然要密码，用户对着一个说谎的控件再去点一次「保存权限」也只会把密码改坏。
     */
    if (result.created) {
      /*
       * 新建出来的记录一定是「所有人可访问」（add 不带 is_set_password 时服务端默认 1），
       * 且本机不会有它的密码记录 —— 这里把整份状态摆成干净的默认值，
       * 免得弹窗里还挂着上一条线上记录的密码回显。
       */
      shareAccess.value = {
        exists: true,
        title: '',
        isSetPassword: false,
        password: '',
        passwordIsCurrent: false,
        passwordRecallable: false,
      }
    }
    showToast(
      result.created ? t('document.shareToastNew') : t('document.shareToastUpdated'),
      'success',
    )
  } catch (error) {
    shareResult.value = ''
    shareCloudTitle.value = ''
    shareImages.value = emptyShareImages()
    shareError.value = messageFromError(error)
  } finally {
    shareLoading.value = false
  }
}

function closeShareModal() {
  shareModalOpen.value = false
  shareError.value = ''
  shareResult.value = ''
  shareCloudTitle.value = ''
  shareImages.value = emptyShareImages()
}

const editorRef = ref<InstanceType<typeof DocumentEditorPane> | null>(null)
const assistantRef = ref<InstanceType<typeof DocumentAssistantPane> | null>(null)

/** 放大预览弹层的全局态（与 Ai-agent 共用同一个；`ImagePreviewModal` 见模板）。 */
const { open: openImagePreview } = useImagePreview()

/* ------------------------------------------------- 图片右键「放大图片 / 复制图片」 */

/** 放大预览弹层的根选择器（`ImagePreviewModal` 的 `.image-preview-overlay`）。 */
const PREVIEW_OVERLAY_SELECTOR = '.image-preview-overlay'

/**
 * 文档模块的图片右键菜单（与 Ai-agent 同款，多一项「放大图片」）。
 *
 * 挂在文档容器上，因此助手消息里的 Markdown 图片、附件缩略图、仅预览正文图片、
 * 富文本正文图片、以及放大预览弹层里的图片都能命中；
 * 通过 `.doc-shell` 限定作用域，App 头部品牌 logo 不受影响。
 */
const { menu: imageContextMenu, hide: hideImageContextMenu } = useImageContextMenu({
  /**
   * 已经在放大弹层里的图片不再提供「放大图片」——那正是它此刻的状态，点了没有任何反应。
   * 判据用「元素是否在弹层内」而不是「src 是否等于当前预览项」：比 src 稳
   * （弹层换图、工具栏只改样式等情况下都成立）。
   */
  canPreview: (_src, img) => !img.closest(PREVIEW_OVERLAY_SELECTOR),
})

/**
 * 右键菜单里的「放大图片」。
 *
 * 复用 Ai-agent 的放大弹层（同一个 `useImagePreview` 全局态、同一个
 * `ImagePreviewModal` 实例，已挂在本组件模板里），因此缩放 / 旋转 / 拖动 / 下载
 * 这些能力一并就有了 —— 这就是「目前已有现成组件」的那一个，无需另写弹层。
 */
function previewContextImage() {
  const src = imageContextMenu.value.src
  if (!src) return
  hideImageContextMenu()
  openImagePreview(imageItemFromSrc(src))
}

async function copyContextImage() {
  const src = imageContextMenu.value.src
  if (!src) return
  hideImageContextMenu()
  try {
    await copyImageToClipboard(src)
    showToast(t('document.imageCopied'), 'success')
  } catch (error) {
    showToast(
      t('document.imageCopyFailed', { message: messageFromError(error) }),
      'error',
    )
  }
}

/** 助手面板的根选择器：用来判断 ⌘F 时焦点落在哪一侧。 */
const ASSISTANT_PANE_SELECTOR = '.doc-assistant'

/* -------------------------------------------------------------- 搜索仲裁 */

/**
 * ⌘/Ctrl+F 的唯一入口。
 *
 * 两个面板如果各自监听这个按键，一次按下会同时弹出两个搜索条。所以按键只在这里
 * 处理，再按「焦点在哪个面板」分派给对应的一侧：
 *  - 先看焦点落在助手面板里（用户正读对话）→ 搜对话；
 *  - 否则一律搜正文（正文是主工作区，包含从编辑器里按下的情况）。
 *
 * 再按一次 ⌘F 只聚焦已展开的输入框，不重开（与编辑器一致）。
 */
function onGlobalKeydown(event: KeyboardEvent) {
  const isFind =
    (event.metaKey || event.ctrlKey) &&
    !event.altKey &&
    !event.shiftKey &&
    event.key.toLowerCase() === 'f'
  if (!isFind) return

  const focusInAssistant = isFocusInAssistant()
  const assistant = assistantRef.value
  const editor = editorRef.value

  if (focusInAssistant && assistantPaneVisible.value && assistant) {
    event.preventDefault()
    if (assistant.isSearchOpen()) assistant.focusSearchInput()
    else {
      editor?.closeSearch()
      assistant.openSearch()
    }
    return
  }

  /*
   * 停在首页时编辑器并不存在（中间那一栏被 `DocumentHomePane` 顶掉，`editorRef` 为 null）。
   * 此时若照旧 `preventDefault` 再调 `editor?.openSearch()`，等于把 ⌘F 吞掉、什么都不发生 ——
   * 干脆原样放行，不拦这个按键。
   */
  if (!editor) return
  event.preventDefault()

  if (editor.isSearchOpen()) {
    editor.focusSearchInput()
  } else {
    assistant?.closeSearch()
    editor.openSearch()
  }
}

/**
 * 焦点是否在助手面板内（含其搜索框、输入框、消息里的 contenteditable）。
 *
 * 用 closest 判断而不是模板 ref：组件上的 ref 拿到的是组件实例而非 DOM 元素，
 * 要拿根元素还得再补一个根 ref，不如直接按类名找更省事、也不会随面板显隐失效。
 */
function isFocusInAssistant(): boolean {
  const active = document.activeElement
  if (!(active instanceof Element)) return false
  return Boolean(active.closest(ASSISTANT_PANE_SELECTOR))
}

onMounted(() => {
  mode.value = readMode()
  // 进模块默认停在首页（不自动打开任何文档）。
  // 挂载前若已有挂起目标（例如「沉淀技术文档」先产生目标、App 再切模块），
  // 树加载完再把它打开 —— 目标由 `openExternalDocument` 消费。
  const initialPending = takePendingDocumentTarget()
  void loadTree({ collapseAll: true }).then(() => {
    if (initialPending) void openExternalDocument(initialPending.documentId, { treeFresh: true })
  })
  document.addEventListener('keydown', onGlobalKeydown, true)
  window.addEventListener(OPEN_DOCUMENT_EVENT, onOpenDocumentEvent)
  stopLibraryChangeListener = bridge.document.onLibraryChanged(handleLibraryChange)
})

/**
 * 文档库被 Ai-agent 的文档工具改过。
 *
 * 只重拉目录树，不主动切文档：用户可能正在写另一篇，把他从编辑器里拽走比目录晚一秒更新更糟。
 * 例外是「当前打开的这篇被删了」—— 那时编辑器停在一篇不存在的文档上，必须退回首页，
 * 否则下一次输入会以为还有这篇、把正文写进空气。
 */
async function handleLibraryChange(payload: DocumentLibraryChangePayload) {
  await loadTree()
  if (payload.action !== 'delete') return
  if (activeDocument.value?.id !== payload.documentId) return
  activeDocumentId.value = ''
  switchModeToDefault()
}

function onOpenDocumentEvent(event: Event) {
  const detail = (event as CustomEvent<{ documentId?: string } | null>).detail
  // 优先消费挂起目标（并清掉它，避免组件每次重挂载都重复打开这篇文档），
  // 事件 detail 只在目标缺失时兜底。
  const documentId = takePendingDocumentTarget()?.documentId || detail?.documentId || ''
  if (documentId) void openExternalDocument(documentId)
}

/**
 * 打开来自其它模块（如 Ai-agent「沉淀技术文档」）的文档。
 *
 * 必须先刷新目录树再去 get：新文档是在本组件之外创建的，本地 tree 里还没有它，
 * 不刷新会打开一篇「树上看不到」的孤儿文档。`treeFresh` 表示调用方刚刷过树，
 * 可跳过重复刷新（此时消费方自己已经刷过，不会再触发任何默认打开行为）。
 */
async function openExternalDocument(documentId: string, options: { treeFresh?: boolean } = {}) {
  await flushPendingSaves()
  if (!options.treeFresh) await loadTree()
  const exists = tree.value.some((node) => node.documents.some((doc) => doc.id === documentId))
  if (!exists) return
  // 清掉当前 id：即便用户当前正停在同一篇（例如重复点击沉淀），也重新读取最新正文。
  activeDocumentId.value = ''
  switchModeToDefault()
  await openDocument(documentId)
}

// 切模块（组件卸载）前把未落库的内容写回，避免「刚打完字就切走」丢内容。
onBeforeUnmount(() => {
  document.removeEventListener('keydown', onGlobalKeydown, true)
  window.removeEventListener(OPEN_DOCUMENT_EVENT, onOpenDocumentEvent)
  stopLibraryChangeListener?.()
  stopResize?.()
  void flushPendingSaves()
  if (saveTimer) clearTimeout(saveTimer)
  if (titleTimer) clearTimeout(titleTimer)
})

const charCount = computed(() =>
  stripDocumentTextColorSyntax(activeDocument.value?.content ?? '').replace(/\s/g, '').length,
)

/**
 * 正在写库的文档 id：左侧列表据此显示「保存中」。
 *
 * 防抖窗口内（用户还在打字）就开始提示，而不是等 IPC 真正发出——否则输入暂停后
 * 那 600ms 里界面看起来「什么都没发生」。
 */
const pendingDocumentIds = computed(() => {
  const docId = activeDocument.value?.id
  if (!docId) return []
  return dirty.value || saving.value ? [docId] : []
})

let saveTimer: ReturnType<typeof setTimeout> | null = null
let titleTimer: ReturnType<typeof setTimeout> | null = null
let pendingContent: string | null = null
let pendingTitle: string | null = null
/**
 * 正文 / 标题的「编辑代数」，每次内容变化（输入、撤销、重做、AI 应用）自增。
 *
 * 落库是异步的：写库期间用户可能继续输入、甚至撤销。落库回来时若不校验代数就把
 * 「本次写入的内容」回填进 activeDocument，会用旧值覆盖更新的正文——表现为
 * 「撤销后界面又自己变回刚撤销掉的内容」，且该旧值还会经 watch 流回编辑器。
 */
let contentEpoch = 0
let titleEpoch = 0

/* --------------------------------------------------------------- 偏好读写 */

function readNumber(key: string, fallback: number, min: number, max: number) {
  try {
    const raw = localStorage.getItem(key)
    const parsed = raw ? Number.parseFloat(raw) : Number.NaN
    if (Number.isFinite(parsed)) return Math.min(max, Math.max(min, parsed))
  } catch {
    /* ignore */
  }
  return fallback
}

function readMode(): DocumentEditMode {
  try {
    const raw = localStorage.getItem(MODE_KEY)
    if (raw === 'rich' || raw === 'source' || raw === 'preview') return raw
  } catch {
    /* ignore */
  }
  return 'rich'
}

/* ---------------------------------------------------------------- 目录树 */

/**
 * 刷新目录树。
 *
 * **不再**在「当前没有选中文档」时自动打开第一篇：进入模块默认停在首页
 * （见 `DocumentHomePane`），打开哪一篇由用户点。旧行为还有一处副作用 ——
 * 删除当前文档后紧接着的这次刷新会把用户悄悄丢进另一篇文档里，
 * 而现在删完就停在首页，与「刚删掉一篇」的心理预期一致。
 *
 * `collapseAll` 只在进模块那一次传：它与树赋值写在同一个同步块里，
 * 保证渲染出的第一帧就是「全部收起」——放进 `.then()` 里会先画一帧全部展开的目录。
 */
async function loadTree(options: { collapseAll?: boolean } = {}) {
  treeLoading.value = true
  try {
    tree.value = await bridge.document.listTree()
    if (options.collapseAll) collapseAllSpaces()
  } catch (error) {
    showToast(`加载文档列表失败：${messageFromError(error)}`, 'error')
  } finally {
    treeLoading.value = false
  }
}

/**
 * 把所有空间收起 —— 进模块时的初始状态。
 *
 * 只在 `onMounted` 刷完树后调一次，**不**放进 `loadTree`：那是「增删改之后刷新」，
 * 用户刚展开某个空间再新建一篇文档，刷新时若又全部收起，目录会自己合上。
 * 同理，之后新建的空间默认是展开的（不在折叠名单里），符合「刚建完就想往里放文档」。
 */
function collapseAllSpaces() {
  collapsedSpaceIds.value = tree.value.map((node) => node.space.id)
}

/**
 * 搜索时把树临时全部展开，清空搜索后交回用户自己的折叠状态。
 *
 * 写在父级而不是子组件里：`collapsed-space-ids` 只有一个来源，
 * 分组箭头、文档列表、以及「点箭头收起」这个动作全都读同一份值。
 */
watch(filter, (next) => {
  searchExpandedSpaceIds.value = next.trim() ? [] : null
})

/**
 * 切文档时把编辑模式推回默认（富文本）。
 *
 * 模式是**上一篇**的选择：`mode` 由本组件持有，切文档时并不会自己复位。三档之中
 * 「仅预览」是只读的（新文档点进去想改却改不动，得先发现右上角那枚按钮），用户点左侧
 * 另一篇文档的本意是「打开它、继续写」，所以每次切文档都回到默认那一档。
 *
 * 写成 `'rich'` 是**声明意图**，不代表一定落在富文本：编辑器那边还有一道门禁
 * （`richEligible`，见 DocumentEditorPane 的 `effectiveMode`），不合格的文档会被立刻
 * 打回源码并显示顶部提示条。这里不能自作聪明地写 `'source'` —— 门禁只会把 `rich`
 * **降级**成 `source`，反向不成立，写 `source` 等于把每一篇都按源码打开。
 *
 * 门禁的复核时机与切文档是同帧的（`props.document.id` 的 watch 里 `auditFidelityNow`），
 * 所以不合格的新文档不会先以富文本渲染一帧、把正文改写一遍再切走。
 */
function switchModeToDefault() {
  mode.value = 'rich'
}

/**
 * 把某个空间设为「收起 / 展开」。
 *
 * 只动**当前生效**的那份名单：搜索期间是 `searchExpandedSpaceIds`（临时的），
 * 平时是 `collapsedSpaceIds`（用户自己的）。区分两者的理由 —— 搜索时点箭头、
 * 或搜索时点开某组里的文档，这些动作不该写进「清空搜索后」的折叠状态，
 * 否则用户搜完一串关键词回来，目录已经全乱了。
 */
function setSpaceCollapsed(spaceId: string, isCollapsed: boolean) {
  const source = treeCollapsedSpaceIds.value
  const isCurrentlyCollapsed = source.includes(spaceId)
  if (isCollapsed === isCurrentlyCollapsed) return
  const next = isCollapsed
    ? [...source, spaceId]
    : source.filter((id) => id !== spaceId)
  if (searchExpandedSpaceIds.value) {
    searchExpandedSpaceIds.value = next
    return
  }
  collapsedSpaceIds.value = next
}

/**
 * 把某篇文档所在的空间展开。
 *
 * 打开来源不止左侧目录树 —— 首页「最近编辑」是**跨空间平铺**的，用户点的可能是
 * 一个已被折叠、甚至在可视区之外的空间里的文档。此时只把正文打开、左侧却仍收着，
 * 会让人以为「这篇文档不在树里」。所以打开文档时顺手展开它所属的空间。
 *
 * 进模块时所有空间都是收起的（见 `collapseAllSpaces`），所以这条展开是必要的：
 * 否则从首页点开任意一篇，左侧那一行始终藏着，用户得自己找空间再点开。
 */
function revealSpaceOf(documentId: string) {
  const spaceId = tree.value.find((node) => node.documents.some((doc) => doc.id === documentId))
    ?.space.id
  if (spaceId) setSpaceCollapsed(spaceId, false)
}

async function openDocument(documentId: string) {
  if (documentId === activeDocumentId.value && activeDocument.value) return
  switchModeToDefault()
  await flushPendingSaves()
  documentLoading.value = true
  try {
    const detail = await bridge.document.get(documentId)
    activeDocument.value = detail
    activeDocumentId.value = detail?.id ?? ''
    revealSpaceOf(detail?.id ?? '')
    dirty.value = false
    saveError.value = ''
    // 分享状态随文档一起刷新：菜单里那一项的文案（分享 / 更新分享链接）依赖它。
    void refreshShareState()
    // 飞书那一项的文案同理（推送 / 更新飞书文档）。
    void refreshActiveFeishuShare(detail?.id)
  } catch (error) {
    showToast(`打开文档失败：${messageFromError(error)}`, 'error')
  } finally {
    documentLoading.value = false
  }
}

/* ------------------------------------------------------------ 落库（防抖） */

function scheduleSave(content: string) {
  pendingContent = content
  contentEpoch += 1
  dirty.value = true
  saveError.value = ''
  if (saveTimer) clearTimeout(saveTimer)
  saveTimer = setTimeout(() => {
    saveTimer = null
    void flushPendingSaves()
  }, SAVE_DEBOUNCE_MS)
}

function scheduleTitleSave(title: string) {
  pendingTitle = title
  titleEpoch += 1
  dirty.value = true
  if (titleTimer) clearTimeout(titleTimer)
  titleTimer = setTimeout(() => {
    titleTimer = null
    void flushPendingSaves()
  }, TITLE_DEBOUNCE_MS)
}

/**
 * 丢掉所有待落库的内容（不写库）。
 *
 * 只给「文档已经不存在了」的场景用（删除当前文档）：这时写库只会换来一条
 * 「保存失败」的红字，而用户的本意就是不要这篇内容了。
 * 与 `flushPendingSaves` 的区别只在最后一步 —— 那边是写回去，这边是扔掉。
 */
function discardPendingSaves() {
  if (saveTimer) {
    clearTimeout(saveTimer)
    saveTimer = null
  }
  if (titleTimer) {
    clearTimeout(titleTimer)
    titleTimer = null
  }
  pendingContent = null
  pendingTitle = null
  dirty.value = false
  saveError.value = ''
}

/**
 * 立即落库：
 *  - 切文档 / 切模块 / 关闭窗口前都会先调用，保证不丢最后几百毫秒的输入；
 *  - 没有待写内容时直接返回，避免无谓的 IPC 往返。
 */
async function flushPendingSaves() {
  if (saveTimer) {
    clearTimeout(saveTimer)
    saveTimer = null
  }
  if (titleTimer) {
    clearTimeout(titleTimer)
    titleTimer = null
  }

  const docId = activeDocument.value?.id
  if (!docId) return

  if (pendingTitle !== null) {
    const title = pendingTitle
    pendingTitle = null
    const epoch = titleEpoch
    let titleSaved = false
    try {
      const meta = await bridge.document.rename(docId, title)
      // 写库期间标题又被改过：只更新时间戳，不回填旧标题（避免覆盖用户新输入）。
      if (activeDocument.value?.id === docId) {
        activeDocument.value = titleEpoch === epoch
          ? { ...activeDocument.value, title: meta.title, updatedAt: meta.updatedAt }
          : { ...activeDocument.value, updatedAt: meta.updatedAt }
      }
      titleSaved = true
      await loadTree()
    } catch (error) {
      saveError.value = messageFromError(error)
    }
    /*
     * 标题落库成功后也要收尾 `dirty`，否则「保存中」会永远挂着。
     *
     * `scheduleTitleSave` 与 `scheduleSave` 共用同一个 `dirty`，但下面正文分支里那句
     * `dirty = false` 只在**有正文待写**时才会执行到。只改标题、不改正文时（标题栏输入、
     * 左侧行内改名），正文分支整段跳过，`dirty` 就永远停在 true —— 左侧列表那一行的
     * 「保存中」再也不会消失，而标题其实早写进库了。
     *
     * 三个条件缺一不可：写库成功（失败要留着提示 + 报错）、没有更新一代的标题
     * （写库期间用户又敲了字）、也没有待写正文（同一轮里正文还没落库）。
     */
    if (titleSaved && titleEpoch === epoch && pendingTitle === null && pendingContent === null) {
      dirty.value = false
    }
  }

  if (pendingContent !== null) {
    const content = pendingContent
    pendingContent = null
    const epoch = contentEpoch
    saving.value = true
    try {
      const meta = await bridge.document.saveContent(docId, content)
      // 同理：写库期间又编辑过（含撤销 / 重做 / AI 应用）就不回填正文，
      // 只同步字数与更新时间，避免旧内容经 watch 冲回编辑器。
      if (activeDocument.value?.id === docId) {
        activeDocument.value = contentEpoch === epoch
          ? {
              ...activeDocument.value,
              content,
              charCount: meta.charCount,
              updatedAt: meta.updatedAt,
            }
          : { ...activeDocument.value, charCount: meta.charCount, updatedAt: meta.updatedAt }
      }
      // 仅当没有更新一代的待写内容时才认为「已保存」。
      if (contentEpoch === epoch && pendingContent === null) dirty.value = false
      await loadTree()
    } catch (error) {
      saveError.value = messageFromError(error)
    } finally {
      saving.value = false
    }
  }
}

watch(mode, (next) => {
  try {
    localStorage.setItem(MODE_KEY, next)
  } catch {
    /* ignore */
  }
})

/* ---------------------------------------------------------------- 目录操作 */

async function createSpace() {
  // 不用 window.prompt（Electron 渲染进程默认禁用对话框）：
  // 先按默认名创建，再让左侧面板就地进入重命名输入态。
  const space = await bridge.document.createSpace(t('document.untitledSpace')).catch((error) => {
    showToast(`新建办公空间失败：${messageFromError(error)}`, 'error')
    return null
  })
  if (!space) return
  await loadTree()
  pendingRenameSpaceId.value = space.id
}

/** 左侧面板完成「新建后重命名」，清掉一次性标记。 */
function onPendingRenameConsumed() {
  pendingRenameSpaceId.value = ''
}

async function renameSpace(spaceId: string, name: string) {
  await bridge.document.renameSpace(spaceId, name).catch((error) => {
    showToast(`重命名失败：${messageFromError(error)}`, 'error')
  })
  await loadTree()
}

async function deleteSpace(spaceId: string) {
  await flushPendingSaves()
  const removingActive = activeDocument.value?.spaceId === spaceId
  await bridge.document.deleteSpace(spaceId).catch((error) => {
    showToast(`删除失败：${messageFromError(error)}`, 'error')
  })
  if (removingActive) {
    // 空间连同其中的文档一起没了：待写内容同样写不进去，直接丢弃（见 deleteDocument）。
    discardPendingSaves()
    activeDocument.value = null
    activeDocumentId.value = ''
  }
  await loadTree()
}

async function createDocument(spaceId: string) {
  const doc = await bridge.document.create(spaceId, t('document.untitled')).catch((error) => {
    showToast(`新建文档失败：${messageFromError(error)}`, 'error')
    return null
  })
  if (!doc) return
  await loadTree()
  await openDocument(doc.id)
}

/**
 * 兜底推断「首页上的新建 / 导入该落在哪个办公空间」。
 *
 * 只有在**不需要用户选**的情形才会走到这里（空间 0 个或 1 个）——
 * 空间多于一个时，首页会先让用户自己选定并把 spaceId 传进来，
 * 不再由这里替他猜（见 DocumentHomePane 的 openPicker）。
 *
 * 三级兜底：
 *  1. 上一次停留的文档所在空间（切到首页前的位置，最接近用户预期）；
 *  2. 目录树里的第一个空间；
 *  3. 一个空间都没有 → 先建一个默认空间，与「极端情况也要能直接写」同款兜底。
 * 这三级兜底都失败时返回空串，由调用方直接放弃（已 toast 过原因）。
 */
async function resolveTargetSpaceId(): Promise<string> {
  const activeSpaceId = activeDocument.value?.spaceId
  if (activeSpaceId && tree.value.some((node) => node.space.id === activeSpaceId)) {
    return activeSpaceId
  }
  const firstSpaceId = tree.value[0]?.space.id
  if (firstSpaceId) return firstSpaceId
  const space = await bridge.document.createSpace(t('document.untitledSpace')).catch((error) => {
    showToast(`新建办公空间失败：${messageFromError(error)}`, 'error')
    return null
  })
  return space?.id ?? ''
}

/**
 * 首页的「新建文档」。
 *
 * `spaceId` 由首页给出：空间多于一个时是用户选的那一个，0 / 1 个时是空串，
 * 空串才需要在这里兜底推断（含「先建默认空间」）。
 */
async function createDocumentFromHome(spaceId: string) {
  const targetSpaceId = spaceId || (await resolveTargetSpaceId())
  if (!targetSpaceId) return
  await createDocument(targetSpaceId)
}

/** 首页的「导入 Markdown」：同上，落库后自动打开新导入的那篇。 */
async function importMarkdownFromHome(spaceId: string) {
  const targetSpaceId = spaceId || (await resolveTargetSpaceId())
  if (!targetSpaceId) return
  await importMarkdown(targetSpaceId)
}

async function renameDocument(documentId: string, title: string) {
  await bridge.document.rename(documentId, title).catch((error) => {
    showToast(`重命名失败：${messageFromError(error)}`, 'error')
  })
  if (activeDocument.value?.id === documentId) {
    activeDocument.value = { ...activeDocument.value, title }
  }
  await loadTree()
}

async function deleteDocument(documentId: string) {
  await bridge.document.remove(documentId).catch((error) => {
    showToast(`删除失败：${messageFromError(error)}`, 'error')
  })
  if (activeDocumentId.value === documentId) {
    /*
     * 丢掉这篇文档还没落库的输入。
     *
     * 删掉之后编辑器会随 `activeDocument = null` 卸载、界面切到首页，
     * 若还留着防抖定时器，它到点仍会朝一个**已经不存在**的 id 写库 ——
     * 结果是首页上空留一条「保存失败：文档不存在」的红字。
     * 用户删这篇文档的意图就是「不要了」，这些待写内容一并丢弃。
     */
    discardPendingSaves()
    activeDocument.value = null
    activeDocumentId.value = ''
  }
  await loadTree()
}

/**
 * 收起 / 展开某个空间（左侧分组头被点击）。
 *
 * 与 `setSpaceCollapsed` 分开命名只是为了模板绑定的可读性，行为完全一致。
 */
function toggleSpace(spaceId: string) {
  setSpaceCollapsed(spaceId, !treeCollapsedSpaceIds.value.includes(spaceId))
}

/** 把文档移动到另一个办公空间。 */
async function moveDocument(documentId: string, spaceId: string) {
  // 先落库再移动，否则「编辑中内容 + 切换空间」会出现写入旧文档 id 的竞态。
  await flushPendingSaves()
  const moved = await bridge.document.move(documentId, spaceId).catch((error) => {
    showToast(`移动失败：${messageFromError(error)}`, 'error')
    return null
  })
  if (!moved) return
  if (activeDocument.value?.id === documentId) {
    activeDocument.value = { ...activeDocument.value, spaceId: moved.spaceId }
  }
  await loadTree()
}

/* ------------------------------------------------------------ 导入 / 导出 */

/** 导入本地 .md 文件：主进程弹选择框并落库，这里只负责刷新目录并打开新文档。 */
async function importMarkdown(spaceId: string) {
  const imported = await bridge.document.importMarkdown(spaceId).catch((error) => {
    showToast(`导入失败：${messageFromError(error)}`, 'error')
    return null
  })
  if (!imported) return
  await loadTree()
  await openDocument(imported.id)
}

/** 导出当前文档为本地 .md 文件。 */
async function exportMarkdown() {
  const doc = activeDocument.value
  if (!doc) return
  // 先把编辑中的内容落库，导出的才是用户此刻看到的内容。
  await flushPendingSaves()
  const saved = await bridge.document.exportMarkdown({
    title: doc.title || t('document.untitled'),
    content: activeDocument.value?.content ?? doc.content,
  }).catch((error) => {
    showToast(`导出失败：${messageFromError(error)}`, 'error')
    return null
  })
  if (!saved) return
  showToast(t('document.exportSuccess', { path: saved }), 'success', 6000)
}

/* ------------------------------------------------------------ 编辑器事件 */

/**
 * 富文本选中浮层里的预制提示词：交给右侧办公助手**直接发送**。
 *
 * 面板被收起时浮层也能用（正文照常可选），所以这里顺手把它打开 —— 否则助手在
 * 卸载状态，`assistantRef` 是 null，这一轮会静默丢掉（用户看到的就是「点了没反应」）。
 * 打开后 ref 要等一帧才有值：助手是 `v-if` 挂载的，紧接着调用会拿到旧的 null。
 */
function onWritingPreset(request: DocumentWritingPresetRequest) {
  if (!activeDocument.value) return
  const dispatch = () => assistantRef.value?.runPreset(request)
  if (!assistantPaneVisible.value) {
    assistantPaneVisible.value = true
    void nextTick(dispatch)
    return
  }
  dispatch()
}

/**
 * 富文本选中浮层里的「添加到 AI 会话」：把选段原文与位置写进右侧助手的输入框。
 *
 * 与上面的 `onWritingPreset` 是两种交互，唯一相同的是「面板收起时先把它打开」——
 * 面板是 `v-if` 卸载的，此刻 `assistantRef` 为 null，不先打开这一笔就会静默丢掉。
 * 差别在于这里**不发送**：只入框，问题由用户接着写。
 */
function onAddSelectionToChat(request: DocumentSelectionQuoteRequest) {
  if (!activeDocument.value) return
  const dispatch = () => assistantRef.value?.addSelectionQuote(request)
  if (!assistantPaneVisible.value) {
    assistantPaneVisible.value = true
    void nextTick(dispatch)
    return
  }
  dispatch()
}

/**
 * 回退提示条里的「修复兼容」：**用当前正文重算一次门禁**，再交给右侧办公助手修一轮。
 *
 * ## 为什么不复用编辑器手上的那份结论
 * 编辑器算门禁是**延后**的（输入停顿 180ms，见 `scheduleFidelityAudit`）：用户完全可能
 * 刚停下打字就点按钮，此刻落库的 `activeDocument.content` 已经是新内容，而编辑器那份
 * 结论还是上一次的。以落库内容为准，指令里给模型的位置与正文才是一致的。
 *
 * ## 为什么这一笔不能静默丢掉
 * 与 `onWritingPreset` 同因：助手面板是 `v-if` 卸载的，`assistantRef` 此刻为 null。
 * 差别是这里还会把面板打开 —— 用户马上要看到「修复兼容」的任务在右侧跑起来。
 */
function onCompatRepair() {
  const doc = activeDocument.value
  if (!doc) return
  const fidelity = auditDocumentMarkdownFidelity(doc.content)
  if (fidelity.eligible) {
    // 门禁已放行：说明文档此刻是好的，没必要跑模型。提示条本身也会随下次门禁复核消失。
    showToast(t('document.compatRepairAlreadyOk'), 'info')
    return
  }
  compatRepairing.value = true
  const dispatch = () => {
    void assistantRef.value?.runCompatRepair(fidelity)
  }
  if (!assistantPaneVisible.value) {
    assistantPaneVisible.value = true
    void nextTick(dispatch)
    return
  }
  dispatch()
}

/**
 * 「修复兼容」一轮的结论。
 *
 * 三种结局都要有可见反馈，否则按钮点完就像没反应：
 *  1. 已写回正文 —— 成功提示（正文随之变化，门禁自动重算，提示条消失）；
 *  2. 模型没给出完整文档 —— 提示重试；
 *  3. 改完仍不合格 —— 把门禁原因与本地定位到的病灶一并说清，让用户知道卡在哪。
 */
function onCompatRepairDone(result: DocumentCompatRepairOutcome) {
  compatRepairing.value = false
  if (result.applied) {
    showToast(t('document.compatRepairApplied'), 'success', 6000)
    return
  }
  // 这几条已经在助手侧给出过提示 / 用户自己中止了，不必重复打扰。
  if (
    result.failure === 'aborted' ||
    result.failure === 'failed' ||
    result.failure === 'busy' ||
    result.failure === 'no-model' ||
    result.failure === 'no-document'
  ) {
    return
  }
  if (result.failure === 'empty') {
    showToast(t('document.compatRepairEmpty'), 'error', 8000)
    return
  }
  if (result.failure === 'truncated') {
    /*
     * 取回的文档明显短于原文：多半是模型用三个反引号包了整篇，而文档自己含 ```，
     * 于是解析在文档内层围栏处提前闭合、只剩前半截。
     * 这一条**绝不能**放行 —— 放行就等于把用户正文静默截断。
     */
    showToast(t('document.compatRepairTruncated'), 'error', 10000)
    return
  }
  if (result.failure === 'still-ineligible') {
    // 门禁已放行的那条路径（用户在点之前自己修好了）走的是 info 提示，不在这里重复。
    if (result.reason === 'eligible') return
    const where = result.symptoms?.length
      ? t('document.compatRepairStuckAt', {
          line: result.symptoms.find((item) => item.line)?.line ?? '',
        })
      : ''
    showToast(
      t('document.compatRepairStillBroken', {
        reason: result.reason ? t(`document.richFallbackWhy.${result.reason}`) : '',
        where,
      }),
      'error',
      10000,
    )
  }
}

function onContentChange(content: string) {
  if (!activeDocument.value) return
  activeDocument.value = { ...activeDocument.value, content }
  scheduleSave(content)
}

function onTitleChange(title: string) {
  if (!activeDocument.value) return
  activeDocument.value = { ...activeDocument.value, title }
  scheduleTitleSave(title)
}

/**
 * AI 确认修改后写回正文：整体替换（走编辑器以保证块视图一并刷新）。
 */
function onApplyFromAssistant(markdown: string) {
  editorRef.value?.replaceAllContent(markdown)
}

/* ---------------------------------------------------------------- 分栏拖拽 */

const shellRef = ref<HTMLElement | null>(null)
const treeWidth = ref(readNumber(TREE_WIDTH_KEY, 248, 200, 420))
const assistantWidth = ref(readNumber(ASSISTANT_WIDTH_KEY, 340, 280, 560))
let stopResize: (() => void) | null = null
let stopLibraryChangeListener: (() => void) | null = null

function clampTreeWidth(value: number) {
  const shellWidth = shellRef.value?.getBoundingClientRect().width ?? window.innerWidth
  const max = Math.max(200, Math.min(420, shellWidth - assistantWidth.value - 420))
  return Math.min(max, Math.max(200, value))
}

function clampAssistantWidth(value: number) {
  const shellWidth = shellRef.value?.getBoundingClientRect().width ?? window.innerWidth
  const max = Math.max(280, Math.min(560, shellWidth - treeWidth.value - 420))
  return Math.min(max, Math.max(280, value))
}

function startResize(kind: 'tree' | 'assistant', event: MouseEvent) {
  if (event.button !== 0) return
  event.preventDefault()
  stopResize?.()

  const startX = event.clientX
  const startTree = treeWidth.value
  const startAssistant = assistantWidth.value

  function onMove(moveEvent: MouseEvent) {
    const delta = moveEvent.clientX - startX
    if (kind === 'tree') treeWidth.value = clampTreeWidth(startTree + delta)
    else assistantWidth.value = clampAssistantWidth(startAssistant - delta)
  }

  function cleanup() {
    document.removeEventListener('mousemove', onMove)
    document.removeEventListener('mouseup', cleanup)
    document.body.style.cursor = ''
    document.body.style.userSelect = ''
    stopResize = null
    try {
      localStorage.setItem(TREE_WIDTH_KEY, String(Math.round(treeWidth.value)))
      localStorage.setItem(ASSISTANT_WIDTH_KEY, String(Math.round(assistantWidth.value)))
    } catch {
      /* ignore */
    }
  }

  stopResize = cleanup
  document.addEventListener('mousemove', onMove)
  document.addEventListener('mouseup', cleanup)
  document.body.style.cursor = 'col-resize'
  document.body.style.userSelect = 'none'
}

function messageFromError(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 飞书通道的错误文案。
 *
 * 走 IPC 的错误会被 Electron 包一层
 * `Error invoking remote method 'document:publish-feishu': Error: …`。
 * 那一层是**通道信息、不是失败原因**，而这个弹窗里真正要读的信息（权限说明、
 * CLI 原文）全都排在它后面 —— 不剥掉就等于让用户先读一长串他无法处理的英文前缀。
 *
 * 这里**不复用** `unwrapErrorMessage`：它的正则是 `/…(.+)$/i`，没有 `s` 标志，
 * `.` 不跨行，而本模块的权限类错误恰恰是多行的（说明 + 三种处理方式 + 飞书原文），
 * 于是它一行都匹配不上、前缀会原样留着（实测）。改为「只削开头那一层」：
 * 锚定 `^`、不贪婪、不碰后面的换行，无论后面有几行都能正确剥离。
 */
function feishuErrorFrom(error: unknown) {
  const message = error instanceof Error ? error.message : String(error)
  return message.replace(/^Error invoking remote method ['"][^'"]+['"]:\s*(?:Error:\s*)?/, '').trim()
}

/* ------------------------------------------------------------------ 生命周期 */

// 切模块（组件卸载）前把未落库的内容写回，避免「刚打完字就切走」丢内容。
onBeforeUnmount(() => {
  stopResize?.()
  void flushPendingSaves()
  if (saveTimer) clearTimeout(saveTimer)
  if (titleTimer) clearTimeout(titleTimer)
  // 轮询定时器必须自己停：它是 window 级的，组件卸载不会带走。
  stopFeishuLoginPolling()
})

// 助手面板被收起时，它内部的搜索条也随之卸载 —— 顺手清掉高亮注册，
// 否则 CSS.highlights 里会残留永远匹配不到 DOM 的 Range。
watch(assistantPaneVisible, (visible) => {
  if (!visible) assistantRef.value?.closeSearch()
})
</script>

<template>
  <div
    ref="shellRef"
    class="doc-shell"
    :class="{ 'assistant-hidden': !assistantPaneVisible }"
    :style="{ '--doc-tree-width': `${treeWidth}px`, '--doc-assistant-width': `${assistantWidth}px` }"
  >
    <DocumentTreePane
      :tree="tree"
      :active-document-id="activeDocumentId"
      :loading="treeLoading"
      :collapsed-space-ids="treeCollapsedSpaceIds"
      :filter="filter"
      :pending-document-ids="pendingDocumentIds"
      :auto-rename-space-id="pendingRenameSpaceId"
      @update:filter="filter = $event"
      @select-document="openDocument"
      @toggle-space="toggleSpace"
      @create-space="createSpace"
      @rename-space="renameSpace"
      @delete-space="deleteSpace"
      @create-document="createDocument"
      @import-document="importMarkdown"
      @rename-document="renameDocument"
      @delete-document="deleteDocument"
      @move-document="moveDocument"
      @auto-rename-consumed="onPendingRenameConsumed"
    />

    <div class="doc-resizer" @mousedown="startResize('tree', $event)"></div>

    <!--
      中间一栏：没有选中文档时是首页，选了就是编辑器。
      两者互斥（`v-if` / `v-else`）而不是叠着盖一层：首页没有编辑语义，
      留着编辑器在底下空转只会多一份无用的真源与工具栏状态。

      判据只用 `activeDocument`，**不**把 `documentLoading` 也算进来：
      从首页点开一篇时正文要等 IPC 回来，那几十毫秒里若切到编辑器，
      看到的是「未命名文档 + 一排禁用按钮 + 加载中」的空壳（此刻 document 还是 null），
      比在首页多停一瞬刺眼得多。
    -->
    <DocumentHomePane
      v-if="!activeDocument"
      :tree="tree"
      :loading="treeLoading"
      @select-document="openDocument"
      @create-document="createDocumentFromHome"
      @import-document="importMarkdownFromHome"
    />

    <DocumentEditorPane
      v-else
      ref="editorRef"
      :document="activeDocument"
      :mode="mode"
      :saving="saving"
      :dirty="dirty"
      :loading="documentLoading"
      :save-error="saveError"
      :busy="assistantBusy"
      :assistant-visible="assistantPaneVisible"
      :compat-repairing="compatRepairing"
      :share-url="shareUrl"
      :feishu-bound="feishuBound"
      @update:content="onContentChange"
      @update:title="onTitleChange"
      @update:mode="mode = $event"
      @export-document="exportMarkdown"
      @toggle-assistant="assistantPaneVisible = !assistantPaneVisible"
      @writing-preset="onWritingPreset"
      @add-selection-to-chat="onAddSelectionToChat"
      @compat-repair="onCompatRepair"
      @share-document="shareDocument"
      @feishu-document="openFeishuPublish"
    />

    <div
      v-if="assistantPaneVisible"
      class="doc-resizer"
      @mousedown="startResize('assistant', $event)"
    ></div>

        <!--
          助手面板：从正文浮层点预制提示词时若它处于收起状态，父级会先把它打开
          （见 onWritingPreset），所以这里是 `v-if` 而不是 `v-show` —— 关掉即卸载，
          不会留着在后台跑流式。
        -->
    <DocumentAssistantPane
      v-if="assistantPaneVisible"
      ref="assistantRef"
      :document="activeDocument"
      :mode="mode"
      :char-count="charCount"
      @apply="onApplyFromAssistant"
      @busy-changed="assistantBusy = $event"
      @compat-repair-done="onCompatRepairDone"
    />

    <!-- 图片附件放大预览：与 Ai-agent 共用同一个全局态（useImagePreview）。
         挂在面板容器里而不是 App.vue，是为了让「文档独享窗口」也有预览。 -->
    <ImagePreviewModal />

    <!-- 图片右键菜单：「放大图片」+「复制图片」。 -->
    <ImageContextMenu
      :menu="imageContextMenu"
      @copy="copyContextImage"
      @preview="previewContextImage"
    />

    <!--
      「分享文档」弹窗（由编辑器头部「···」菜单里的分享项打开）。
      发布动作在本组件完成（见 shareDocument），弹窗只负责展示链接与复制 ——
      因此这里的 open / loading / error / url 都是被动接收的状态。
      挂在面板容器里而不是编辑器内部：切文档时弹窗不该跟着编辑器一起重建，
      它展示的是「刚刚分享出去的那一版」，与当前选中的文档可以不是同一篇。
    -->
    <DocumentShareModal
      :open="shareModalOpen"
      :title="shareTitle"
      :loading="shareLoading"
      :error="shareError"
      :url="shareResult"
      :created="shareCreated"
      :cloud-title="shareCloudTitle"
      :images="shareImages"
      :access="shareAccess"
      :access-saving="shareAccessSaving"
      :access-error="shareAccessError"
      @retry="runShare"
      @update-access="runUpdateSharingAccess"
      @close="closeShareModal"
    />

    <!--
      「推送到飞书云文档」弹窗（由编辑器头部「···」菜单里的飞书项打开）。
      与 自建服务分享弹窗并列而不是合并：两条通道要展示的东西几乎没有交集
      （那条是链接 + 访问密码，这条是身份 + 目标文档 + 空跑结果）。

      注意这里**不自动发起推送**（与 自建服务分享不同）：飞书那边动一次就是往
      云文档里写东西，且以应用身份推送的代价是不可逆的（建出一篇用户打不开的文档）。
      面板打开后先探通道、把身份摆出来，推不推由用户点。
    -->
    <DocumentFeishuModal
      :open="feishuModalOpen"
      :title="shareTitle || activeDocument?.title || ''"
      :status-loading="feishuStatusLoading"
      :status="feishuStatus"
      :binding="feishuBinding"
      :publishing="feishuPublishing"
      :error="feishuError"
      :url="feishuUrl"
      :created="feishuCreated"
      :pushed-to-target="feishuPushedToTarget"
      :warnings="feishuWarnings"
      :server-warnings="feishuServerWarnings"
      :images="feishuImages"
      :dry-running="feishuDryRunning"
      :dry-run-result="feishuDryRunResult"
      :config-saving="feishuConfigSaving"
      :config-error="feishuConfigError"
      :login-status="feishuLoginStatus"
      :login-starting="feishuLoginStarting"
      :login-error="feishuLoginError"
      @publish="runFeishuPublish"
      @dry-run="runFeishuDryRun"
      @refresh="refreshFeishuStatus"
      @unbind="runFeishuUnbind"
      @config-init="runFeishuConfigInit"
      @login-start="runFeishuLoginStart"
      @login-cancel="stopFeishuLoginWaiting"
      @close="closeFeishuModal"
    />

    <!--
      办公助手开关（右下角那枚星标圆钮）**已移到编辑器头部工具栏最右端**。
      原先它是浮在这里右下角的一枚绝对定位圆钮：实测正压在助手的发送按钮上，
      且窗口缩放时位置随视口浮动。移到头部后位置稳定，不再遮挡内容。
      开合状态仍由本组件持有 —— 它还牵动分栏拖拽条与 ⌘F 的仲裁。
    -->
  </div>
</template>

<style scoped>
.doc-shell {
  position: relative;
  display: flex;
  align-items: stretch;
  min-width: 0;
  min-height: 0;
  height: 100%;
  overflow: hidden;
  background: var(--surface);
}

.doc-shell > :deep(.doc-tree) {
  flex: 0 0 var(--doc-tree-width);
  width: var(--doc-tree-width);
  border-right: 1px solid var(--border);
}

/* 中间一栏（首页 / 编辑器）占据剩余宽度；开启侧栏时再让出助手面板宽度。 */
.doc-shell > :deep(.doc-editor),
.doc-shell > :deep(.doc-home) {
  flex: 1 1 auto;
  min-width: 0;
}

.doc-shell > :deep(.doc-assistant) {
  flex: 0 0 var(--doc-assistant-width);
  width: var(--doc-assistant-width);
  border-left: 1px solid var(--border);
}

.doc-resizer {
  flex: 0 0 auto;
  width: 5px;
  margin: 0 -2px;
  cursor: col-resize;
  background: transparent;
  transition: background var(--transition-fast);
  z-index: 5;
}

.doc-resizer:hover {
  background: rgba(184, 149, 106, 0.35);
}

/* 办公助手开关的定位样式已随之移到 DocumentEditorPane（头部工具栏内）。 */
</style>
