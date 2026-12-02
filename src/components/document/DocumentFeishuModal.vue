<script setup lang="ts">
/**
 * 「推送到飞书云文档」弹窗。
 *
 * 与 `DocumentShareModal`（自建服务分享）刻意做成两个组件而不是给那个加一个 mode 开关：
 * 两条通道要展示的东西**几乎没有交集** —— 自建服务那边是「链接 + 访问密码」，
 * 这边是「身份 + 目标文档 + 空跑结果」。塞进一个组件后，任何一处改动都要先判
 * 「现在是哪条通道」，两组控件还会在模板里互相穿插。
 *
 * ## 这个弹窗真正要解决的问题
 *
 * 飞书云文档的 owner 跟着**身份**走：以应用身份（bot）创建，文档归属应用，
 * 用户在自己的飞书里打开会看到「没有权限访问」——CLI 却返回成功。因此本弹窗把
 * **身份**提到最上面单独一段，在用户动手之前就摆清楚「推完你能不能打开」。
 * 这不是锦上添花的信息，是这条通道唯一的真实风险（见 shared/documents/types.ts
 * 里 `FeishuChannelStatus.identity` 的说明）。
 *
 * ## 分工
 *
 * 与 自建服务弹窗同款：**动作在父级**（它持有文档、防抖落库与 toast），
 * 这里只负责展示状态、收集草稿（目标链接输入框）并把动作 emit 出去。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { openExternalHttpUrl } from '@/utils/external-link'
import type {
  DocumentFeishuShare,
  DocumentPublishImages,
  FeishuChannelStatus,
  FeishuDryRunResult,
  FeishuLoginStatus,
} from '@shared/documents/types'

const props = defineProps<{
  open: boolean
  /** 文档标题，作为弹窗副标题 */
  title: string
  /** 正在探测通道（刚打开弹窗那一下） */
  statusLoading: boolean
  /** 通道状态；null = 还没读到 */
  status: FeishuChannelStatus | null
  /** 这篇文档与飞书文档的绑定；null = 还没推送过 */
  binding: DocumentFeishuShare | null
  /** 正在写入飞书 */
  publishing: boolean
  /** 推送失败的原因；与 url 互斥 */
  error: string
  /** 推送成功后的链接；为空表示还没成功 */
  url: string
  /**
   * 这一次的结果是不是「写进了用户指定的文档」。
   *
   * 与 `FeishuPublishResult` 同源，用来换一句结果文案：新建 / 更新绑定 / 写入指定文档
   * 是三种不同的事，用户需要能分清自己刚才做的是哪一种。
   */
  pushedToTarget: boolean
  /** 本次是否新建了飞书文档（false = 更新了已有的那一篇） */
  created: boolean
  /** 上一次结果里的告警（身份判读，可直接展示） */
  warnings: string[]
  /** 服务端对本次写入的技术性告警 */
  serverWarnings: string[]
  /** 图片处理结果 */
  images: DocumentPublishImages
  /** 正在空跑 */
  dryRunning: boolean
  /** 上一次空跑的结果；null = 还没跑过 */
  dryRunResult: FeishuDryRunResult | null
  /** 正在写入 lark-cli 应用配置（切换应用身份） */
  configSaving: boolean
  /** 切换应用身份失败的原因；成功后为空串 */
  configError: string
  /**
   * 登录授权（`lark-cli auth login --scope "docx:document:readonly"`）的进展。
   * `null` = 没有进行中的授权。
   */
  loginStatus: FeishuLoginStatus | null
  /** 正在向 CLI 申请授权链接 */
  loginStarting: boolean
  /** 发起授权失败 / 授权失败的原因；成功后为空串 */
  loginError: string
}>()

const emit = defineEmits<{
  close: []
  /** 发起推送。`targetUrl` 非空表示写进用户指定的那一篇 */
  publish: [payload: { targetUrl: string; forceNew: boolean }]
  /** 空跑一次（无副作用） */
  'dry-run': [payload: { targetUrl: string; forceNew: boolean }]
  /** 重新探测通道（用户可能刚在终端里登录完） */
  refresh: []
  /** 解除本地绑定 */
  unbind: []
  /** 用这组凭据重新初始化 lark-cli（等价于 lark-cli config init） */
  'config-init': [payload: { appId: string; appSecret: string }]
  /**
   * 发起登录授权：拿授权链接 → 打开系统浏览器 → 开始轮询结果。
   *
   * 三步都由父级一条线做完，组件只负责「把这件事显示出来」——
   * 因为 `config init` 成功后也会自动接上同一个流程（见 `runFeishuConfigInit`），
   * 那样才与「先 config init 再 auth login」这个真实操作顺序一致。
   */
  'login-start': []
  /** 放弃本次等待（停轮询 + 让主进程杀掉后台进程） */
  'login-cancel': []
}>()

const { t } = useI18n({ useScope: 'global' })

/** 目标链接草稿。打开弹窗时用绑定里的链接预填 —— 多数时候用户就是往同一篇里写。 */
const targetDraft = ref('')

/**
 * 「新建一篇」的勾选态。
 *
 * 用 checkbox 而不是按钮：它是**本次推送的一个选项**（是否忽略已有绑定），
 * 与「推送到飞书」这个动作本身正交，混成两个并列按钮会让人以为要二选一。
 */
const forceNewDraft = ref(false)

watch(
  () => props.open,
  (open) => {
    if (!open) return
    /*
     * 预填的是**绑定里的链接**而不是「上一次推送的结果链接」：用户关掉弹窗再打开，
     * 想要继续往同一篇里写，而不是被上一次的结果覆盖成别的东西。
     *
     * 刻意只在**打开的那一下**填：弹窗开着时用户完全可能正在粘贴一条新链接，
     * 此时 `binding` 若因为一次推送成功而变化，把输入框冲掉就是灾难性的
     * （用户粘贴到一半的内容被抹掉，且他会以为已经生效了）。
     */
    targetDraft.value = props.binding?.url ?? ''
    forceNewDraft.value = false
  },
)

/** 通道可用性。`available` 为 false 时整个动作区都禁用（并说明为什么）。 */
const channelReady = computed(() => props.status?.available === true)

/**
 * 安装 / 配置教程地址。
 *
 * 放在组件里而不是 i18n：地址与界面语言无关，写进 locales 只会变成两份需要同步维护的
 * 常量（改一次 id 要记得改两个文件，忘一个就出现中英不一致的链接）。
 */
const FEISHU_TUTORIAL_URL = 'https://open.feishu.cn/document/'

/**
 * 身份判读。
 *
 * 三种情形必须区分开，否则用户会拿到一个错误的安心感：
 *  - `user`：文档进用户自己的空间，没有风险；
 *  - `bot`：文档归属应用 —— **这是本弹窗存在的主要理由**，要醒目地说；
 *  - 空串（读不出来）：不能假装没问题，也不能断言有问题，如实说「无法确认」。
 */
const identityTone = computed<'ok' | 'warn' | 'unknown'>(() => {
  const identity = props.status?.identity
  if (identity === 'user') return 'ok'
  if (identity === 'bot') return 'warn'
  return 'unknown'
})

const identityText = computed(() => {
  const identity = props.status?.identity
  if (identity === 'user') return t('document.feishuIdentityUser')
  if (identity === 'bot') return t('document.feishuIdentityBot')
  return t('document.feishuIdentityUnknown')
})

/* -------------------------------------------------------------- 登录授权 */

/**
 * 「登录个人身份」这一块。
 *
 * 它解决的是「推送身份」那一段里 bot 身份带来的**归属问题**：应用身份建出来的文档
 * 归属应用，用户打开会看到「没有权限访问」。终端里的解法是
 * `lark-cli auth login --scope "docx:document:readonly"` —— 但那条命令会阻塞，
 * 等用户在浏览器里点完授权才返回，对不想开终端的人就是一道墙。
 *
 * 这里把它做成「点一下 → 弹出授权链接 → 后台等 → 成功后提示可以推送了」，
 * 与 `config init` 那一块并列：那边换的是**用哪个应用**，这边换的是**以谁的身份**。
 */
const loginPending = computed(() => props.loginStatus?.state === 'pending')
const loginSucceeded = computed(() => props.loginStatus?.state === 'success')

/**
 * 已经有明确的成功状态时，按钮改成「重新登录」—— 同一个入口，两种含义：
 * 已登录的人点它是「换个人 / 重新授权」，没登录的人点它是第一次登录。
 *
 * `status.userAvailable` 也算「已登录」：本机可能早就在终端里登录过
 * （或者上一次在本应用里登录完、弹窗重开），此时把按钮写成「登录个人身份」
 * 会让人以为之前那次没生效。
 */
const loginButtonLabel = computed(() => {
  if (loginSucceeded.value || props.status?.userAvailable) return t('document.feishuLoginAgains')
  return t('document.feishuLoginAction')
})

/**
 * 点「登录个人身份」：交给父级去发起。
 *
 * 这里只做一次防重（正在申请 / 已在等待时不再发第二次），
 * 真正的三步（拿链接 → 开浏览器 → 轮询）在 `DocumentPanel.runFeishuLoginStart` 里，
 * 因为 `config init` 成功后也要能接上同一条流程。
 */
function startLogin() {
  if (props.loginStarting || loginPending.value) return
  emit('login-start')
}

/** 手动重新打开授权页（用户关掉了浏览器标签时用）。 */
function reopenLoginUrl() {
  const url = props.loginStatus?.verificationUrl ?? ''
  if (url) openExternalHttpUrl(url)
}

/* -------------------------------------------------------------- 切换应用身份 */

/**
 * 「切换 lark-cli 应用身份」子弹窗。
 *
 * 这一块对应的是**本机 CLI 的应用配置**（`~/.lark-cli/config.json`），不是本应用的配置：
 * 换掉它等于换掉「以哪个应用的身份去调飞书」。原来的入口只有教程里那句「去终端跑
 * lark-cli config init」，对不想开终端的人来说就是一道墙。
 *
 * 展示条件是「系统里存在 lark-cli」（`status.binPath` 非空），而**不是** `status.available`：
 * 后者在「CLI 装了但还没配置」时是 false —— 而那恰好是最需要这个入口的情形
 * （配置好就通了）。用 available 判，会把唯一能自救的按钮一起藏掉。
 */
const cliPresent = computed(() => Boolean(props.status?.binPath))

const configOpen = ref(false)
const configAppId = ref('')
const configAppSecret = ref('')
const configAppIdRef = ref<HTMLInputElement | null>(null)
const configAppSecretRef = ref<HTMLInputElement | null>(null)

/**
 * 子弹窗内显示的失败原因。
 *
 * 本地留一份而不是直接用 `props.configError`，且**只在一次提交结束时**取值（见下面
 * `configSaving` 的那条 watch）：
 *
 *  - 直接用 prop：关掉子弹窗再打开时，上一次那条错误仍留在父级上（父级只在整个飞书弹窗
 *    关闭时才清），新的一次尝试会一打开就顶着上一轮的红色提示 —— 看着像刚填的又错了；
 *  - 用 `watch(props.configError)` 镜像：两次失败的原因**文字完全相同时**父级的 ref 不会变化
 *    （Vue 的 ref 赋值先做 Object.is 比较），watch 不触发，界面上就变成「点了确定，什么都没发生」。
 *
 * 所以在「saving 由 true 落回 false」这一刻直接把 prop 拷一份 —— 这个状态转移是确定的，
 * 与文本是否重复无关。
 */
const configErrorLocal = ref('')

const configIdFilled = computed(() => configAppId.value.trim().length > 0)
const configSecretFilled = computed(() => configAppSecret.value.trim().length > 0)

/**
 * 本地提交锁。
 *
 * `props.configSaving` 要等到父级下一次渲染才会传回来（props 更新是异步的），
 * 而 emit 是同步的 —— 双击「确定」的两下都在这段空隙里，两次都会发出请求，
 * 于是两个 `lark-cli config init` 并发写同一份 config.json，谁最后落盘说不准。
 * 这里按下就立刻锁上，`configSaving` 落回 false 时再解开。
 */
const configSubmitting = ref(false)

const configCanSubmit = computed(
  () =>
    !configSubmitting.value &&
    !props.configSaving &&
    configIdFilled.value &&
    configSecretFilled.value,
)

/**
 * 打开子弹窗。
 *
 * appId 预填成当前生效的那一个，secret 留空（我们从来不读回它 —— CLI 存的是 Keychain 引用，
 * 本应用也没有必要把那串凭据拿到渲染层）。于是这个弹窗两种用法都顺手：
 * 「同一个应用换了 secret」直接把新 secret 贴进来；「换应用」则连 appId 一起改掉。
 */
function openConfigDialog() {
  configAppId.value = props.status?.appId ?? ''
  configAppSecret.value = ''
  // 清掉上一轮的失败提示与锁状态：这一次提交之前不该带着上一次的任何结论。
  configErrorLocal.value = ''
  configSubmitting.value = false
  configOpen.value = true
  void nextTick(() => {
    // appId 已预填时焦点直接落在 secret 上 —— 少一次 Tab。
    const target = configAppId.value ? configAppSecretRef.value : configAppIdRef.value
    target?.focus()
  })
}

/** 关闭子弹窗。写入过程中不接受关闭：那不是「取消」，CLI 已经在写盘了。 */
function closeConfigDialog() {
  if (props.configSaving) return
  configOpen.value = false
}

function submitConfig() {
  if (!configCanSubmit.value) return
  configSubmitting.value = true
  emit('config-init', {
    appId: configAppId.value.trim(),
    appSecret: configAppSecret.value.trim(),
  })
}

/**
 * 一次提交的收尾（成功 / 失败都在这一刻定稿）。
 *
 * 判据是「`configSaving` 为 false 且本次提交还挂在锁上」——刻意**不用
 * `new/old` 比较**（`!previous → return`）：
 *
 *  - 收尾真正要认的是「这一轮结束了」，而锁（`configSubmitting`）才是「有没有一轮在跑」的
 *    权威来源，它不是从 props 镜像出来的，不会因为 flush 时序而错位；
 *  - 若父级在同一 tick 里把 saving 写成 true 再写回 false，Vue 的 watcher 只会以最终值
 *    触发一次、`old` 也是 false —— 按 `old` 判就永远收不了尾，锁会一直挂在那个按钮上。
 *
 *  - 成功（`configError` 为空）：关掉子弹窗并清掉 secret —— 它已经交给 CLI 了，
 *    没必要在渲染层的内存里多留一份凭据；
 *  - 失败：把原因拷进 `configErrorLocal` 展示，并**保持打开** —— 输入框里那两串还得
 *    留着让用户改一个字符重试，关掉等于把「刚才填了什么」全部丢掉。
 */
watch(
  () => props.configSaving,
  (saving) => {
    if (saving || !configSubmitting.value) return
    configSubmitting.value = false
    if (props.configError) {
      configErrorLocal.value = props.configError
      return
    }
    configOpen.value = false
    configAppSecret.value = ''
  },
)

/** 会不会写进用户指定的那一篇（决定目标那一行的文案与预览动作）。 */
const willWriteToTarget = computed(() => targetDraft.value.trim().length > 0)

const targetText = computed(() => {
  if (willWriteToTarget.value) return t('document.feishuTargetCustom')
  if (props.binding) return t('document.feishuTargetUpdate')
  return t('document.feishuTargetCreate')
})

const ready = computed(() => !props.publishing && !props.error && Boolean(props.url))

const resultText = computed(() => {
  if (props.pushedToTarget) return t('document.feishuReadyPush')
  /*
   * 新建与更新要分开说：两者的后果不同 —— 新建意味「之前那条链接已经不再被这个文档更新」，
   * 用户需要知道这一点（尤其在他刚点了「新建一篇」之后）。
   */
  return props.created ? t('document.feishuReadyNew') : t('document.feishuReadyUpdated')
})

/** 上次推送时间：本地时区显示，读不出来时不显示这一行。 */
const lastPushedAt = computed(() => {
  const raw = props.binding?.updatedAt ?? ''
  if (!raw) return ''
  const time = new Date(raw)
  if (Number.isNaN(time.getTime())) return ''
  return time.toLocaleString()
})

const hasImages = computed(() => (props.images?.total ?? 0) > 0)
const imageIssueCount = computed(() => (props.images?.failed ?? 0) + (props.images?.skipped ?? 0))

/* -------------------------------------------------------------- 剪贴板 */

/**
 * 写入剪贴板。
 *
 * 与 `DocumentShareModal` 同款双通道：非安全上下文（file:// / 旧版 Electron）里
 * `navigator.clipboard` 会被直接拒，退回 textarea + execCommand。
 */
async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    try {
      const textarea = document.createElement('textarea')
      textarea.value = text
      textarea.setAttribute('readonly', '')
      textarea.style.position = 'fixed'
      textarea.style.opacity = '0'
      document.body.appendChild(textarea)
      textarea.select()
      const ok = document.execCommand('copy')
      document.body.removeChild(textarea)
      return ok
    } catch {
      return false
    }
  }
}

const copied = ref(false)
const copyFailed = ref(false)
let copyResetTimer: number | null = null

const copyLabel = computed(() => {
  if (copyFailed.value) return t('document.shareCopiedFailed')
  if (copied.value) return t('document.feishuCopied')
  return t('document.feishuCopy')
})

async function copyUrl() {
  if (!props.url) return
  const ok = await copyText(props.url)
  copied.value = ok
  copyFailed.value = !ok
  if (copyResetTimer) window.clearTimeout(copyResetTimer)
  copyResetTimer = window.setTimeout(() => {
    copied.value = false
    copyFailed.value = false
  }, 1800)
}

/** 跳转：交给系统浏览器（窗口内导航会把整个应用界面顶掉）。 */
function openUrl() {
  if (props.url) openExternalHttpUrl(props.url)
}

/**
 * 打开教程。
 *
 * 与上面的 `openUrl` 同款：必须 `preventDefault` —— 弹窗是 Teleport 到 body 的，
 * 一旦让浏览器默认处理 `<a href>`，整个 Electron 窗口会被导航到外站而无法返回。
 * 主进程的 `will-navigate` 虽然兜了这一层，但兜底是给漏网的，不该被依赖。
 */
function openTutorial(event: MouseEvent) {
  event.preventDefault()
  openExternalHttpUrl(FEISHU_TUTORIAL_URL)
}

function doPublish() {
  emit('publish', { targetUrl: targetDraft.value.trim(), forceNew: forceNewDraft.value })
}

function doDryRun() {
  emit('dry-run', { targetUrl: targetDraft.value.trim(), forceNew: forceNewDraft.value })
}

function close() {
  emit('close')
}

function handleKeydown(event: KeyboardEvent) {
  if (!props.open || event.key !== 'Escape') return
  // 子弹窗开着时 Esc 只关它：一次按键关掉两层，用户会不知道自己刚才取消到哪一层。
  if (configOpen.value) {
    closeConfigDialog()
    return
  }
  close()
}

/** 每次打开都复位「已复制」的反馈（上一次的绿色对勾不该出现在这一次）。 */
watch(() => props.open, (open) => {
  if (!open) {
    copied.value = false
    copyFailed.value = false
    // 主弹窗关闭时子弹窗一并收起：下次打开不该直接看见上一次那层输入框。
    configOpen.value = false
    configAppSecret.value = ''
  }
})

onMounted(() => document.addEventListener('keydown', handleKeydown))
onBeforeUnmount(() => {
  document.removeEventListener('keydown', handleKeydown)
  if (copyResetTimer) window.clearTimeout(copyResetTimer)
})
</script>

<template>
  <Teleport to="body">
    <Transition name="doc-feishu-fade">
      <div v-if="open" class="doc-feishu-overlay" @click.self="close">
        <section
          class="doc-feishu-modal"
          role="dialog"
          aria-modal="true"
          :aria-label="t('document.feishuTitle')"
        >
          <header class="doc-feishu-head">
            <div class="doc-feishu-head-text">
              <h3>{{ t('document.feishuTitle') }}</h3>
              <p v-if="title" class="doc-feishu-subtitle" :title="title">{{ title }}</p>
            </div>
            <button type="button" class="doc-feishu-close" :aria-label="t('common.close')" @click="close">
              ×
            </button>
          </header>

          <div class="doc-feishu-body">
            <!--
              教程入口：**常驻**在正文最顶部（先于身份 / 目标 / 结果），不做条件展示。
              它在语义上是「环境怎么准备」的前置说明，而不是某次失败的结果 ——
              一旦按 status/error 判条件，通道正常时它就消失，用户反而找不到；
              而这个入口最需要被看见的时刻，往往正是用户还没意识到 lark-cli 有问题的时候。
              位置固定在第一行，也避免了它随下面的块出现/消失而上下跳动。
            -->
            <div class="doc-feishu-tutorial">
              <p class="doc-feishu-tutorial-text">{{ t('document.feishuTutorialHint') }}</p>
              <a
                class="doc-feishu-tutorial-link"
                :href="FEISHU_TUTORIAL_URL"
                rel="noreferrer noopener"
                target="_blank"
                @click="openTutorial"
              >
                {{ t('document.feishuTutorialLink') }}
                <span class="doc-feishu-tutorial-url">{{ FEISHU_TUTORIAL_URL }}</span>
              </a>
            </div>

            <!-- 通道探测中 -->
            <p v-if="statusLoading" class="doc-feishu-hint">
              <span class="doc-feishu-spinner" aria-hidden="true" />
              {{ t('document.feishuChecking') }}
            </p>

            <!-- 通道不可用：先说清楚缺什么，动作区整体禁用 -->
            <template v-else-if="status && !channelReady">
              <p class="doc-feishu-error">{{ t('document.feishuUnavailable') }}</p>
              <p class="doc-feishu-hint doc-feishu-hint-weak">{{ status.error }}</p>
              <p class="doc-feishu-hint doc-feishu-hint-weak">{{ t('document.feishuInstallHint') }}</p>
              <p v-if="status.binPath" class="doc-feishu-hint doc-feishu-hint-weak">
                {{ t('document.feishuCliPath', { path: status.binPath }) }}
              </p>
              <!--
                CLI 在、但状态读不出来（最常见的原因就是还没配置应用）——
                这一块必须留着：否则用户在这个弹窗里看到「不可用」，却找不到任何一个
                能把它变可用的按钮。条件与身份块下面那块一致（binPath 非空）。
              -->
              <div v-if="cliPresent" class="doc-feishu-cli is-standalone">
                <div class="doc-feishu-cli-text">
                  <p class="doc-feishu-identity-title">{{ t('document.feishuConfigLabel') }}</p>
                  <p class="doc-feishu-cli-hint">{{ t('document.feishuConfigHint') }}</p>
                </div>
                <button type="button" class="doc-feishu-cli-btn" @click="openConfigDialog">
                  {{ t('document.feishuConfigAction') }}
                </button>
              </div>
            </template>

            <template v-else>
              <!--
                身份：这一段是本弹窗的核心。
                以应用身份推出去的文档，用户自己打开会提示「没有权限访问」——
                界面上必须在这里说清楚，而不是等用户点开链接才发现。
              -->
              <div v-if="status" class="doc-feishu-identity" :class="`is-${identityTone}`">
                <p class="doc-feishu-identity-title">{{ t('document.feishuIdentityLabel') }}</p>
                <p class="doc-feishu-identity-text">{{ identityText }}</p>
                <p v-if="identityTone === 'warn'" class="doc-feishu-identity-tip">
                  {{ t('document.feishuLoginHint') }}
                </p>
                <p v-if="status.appId" class="doc-feishu-identity-meta">
                  {{ t('document.feishuAppId', { appId: status.appId }) }}
                </p>
              </div>

              <!--
                切换 lark-cli 应用身份：紧跟在「推送身份」下面单独一块。

                展示条件是**系统里存在 lark-cli**（`binPath` 非空），刻意不按 `status.available`：
                后者在「CLI 装了但还没配置应用」时是 false，而那恰好是最需要这个入口的情形 ——
                用 available 判会把唯一能自救的按钮一起藏掉。
              -->
              <div v-if="cliPresent" class="doc-feishu-cli">
                <div class="doc-feishu-cli-text">
                  <p class="doc-feishu-identity-title">{{ t('document.feishuConfigLabel') }}</p>
                  <p class="doc-feishu-cli-hint">{{ t('document.feishuConfigHint') }}</p>
                </div>
                <button type="button" class="doc-feishu-cli-btn" @click="openConfigDialog">
                  {{ t('document.feishuConfigAction') }}
                </button>
              </div>

              <!--
                登录个人身份：紧跟在「lark-cli 应用身份」下面，同样只在系统里有 lark-cli 时出现。

                它和上面那一块是**两件事**：上面换的是「用哪个应用」（config init），
                这里换的是「以谁的身份推」（auth login）。而后者正是上面「推送身份」那段
                一直在解释的归属问题的解法 —— 三段放在一起，用户才能把因果连起来。
              -->
              <div v-if="cliPresent" class="doc-feishu-cli doc-feishu-login">
                <div class="doc-feishu-cli-text">
                  <p class="doc-feishu-identity-title">{{ t('document.feishuLoginLabel') }}</p>
                  <p class="doc-feishu-cli-hint">{{ t('document.feishuLoginBlockHint') }}</p>
                </div>
                <button
                  type="button"
                  class="doc-feishu-cli-btn"
                  :disabled="loginStarting || loginPending"
                  @click="startLogin"
                >
                  {{ loginStarting ? t('document.feishuLoginStarting') : loginButtonLabel }}
                </button>
              </div>

              <!--
                等待授权：把链接摊出来而不是只说「已打开浏览器」——
                用户可能用了不带浏览器唤起的环境，或者标签页被自己关掉了，
                此时链接是他唯一能继续下去的东西。
              -->
              <div
                v-if="loginPending"
                class="doc-feishu-login-panel is-pending"
              >
                <p class="doc-feishu-hint">
                  <span class="doc-feishu-spinner" aria-hidden="true" />
                  {{ t('document.feishuLoginWaiting') }}
                </p>
                <p class="doc-feishu-login-url" :title="loginStatus?.verificationUrl">
                  {{ loginStatus?.verificationUrl }}
                </p>
                <div class="doc-feishu-login-actions">
                  <button type="button" class="doc-feishu-mini" @click="reopenLoginUrl">
                    {{ t('document.feishuLoginReopen') }}
                  </button>
                  <button type="button" class="doc-feishu-mini" @click="emit('login-cancel')">
                    {{ t('document.feishuLoginCancel') }}
                  </button>
                </div>
              </div>

              <!-- 登录成功：明确告诉用户「现在可以推送了」，这是这条流程的终点 -->
              <div v-else-if="loginSucceeded" class="doc-feishu-login-panel is-ok">
                <p class="doc-feishu-login-ok">{{ t('document.feishuLoginReady') }}</p>
              </div>

              <!-- 失败原因（链接过期 / 用户拒绝 / CLI 报错），原样摊出来便于判断怎么办 -->
              <p v-else-if="loginError" class="doc-feishu-error doc-feishu-login-error">
                {{ loginError }}
              </p>

              <!-- 推送中 -->
              <p v-if="publishing" class="doc-feishu-hint">
                <span class="doc-feishu-spinner" aria-hidden="true" />
                {{ t('document.feishuPublishing') }}
              </p>

              <template v-else-if="error">
                <p class="doc-feishu-error">{{ t('document.feishuFailed', { message: error }) }}</p>
                <p class="doc-feishu-hint doc-feishu-hint-weak">{{ t('document.feishuFailedHint') }}</p>
              </template>

              <!--
                目标文档：留空即自动（新建 / 更新绑定），填了就写进这一篇。
                这是「推送到飞书云文档的链接上」这条需求的落点 —— 用户粘贴一条
                已有的飞书文档链接，正文就直接覆盖进那一篇。
              -->
              <div class="doc-feishu-target">
                <label class="doc-feishu-target-label" for="doc-feishu-target-input">
                  {{ t('document.feishuTargetLabel') }}
                </label>
                <input
                  id="doc-feishu-target-input"
                  v-model="targetDraft"
                  class="doc-feishu-target-input"
                  type="text"
                  autocomplete="off"
                  spellcheck="false"
                  :placeholder="t('document.feishuTargetPlaceholder')"
                  :disabled="publishing"
                >
                <p class="doc-feishu-target-hint">{{ t('document.feishuTargetHint') }}</p>
                <p class="doc-feishu-target-preview">{{ targetText }}</p>
                <label v-if="binding" class="doc-feishu-force-new">
                  <input v-model="forceNewDraft" type="checkbox" :disabled="publishing">
                  <span>{{ t('document.feishuForceNew') }}</span>
                </label>
                <p v-if="binding && lastPushedAt" class="doc-feishu-hint doc-feishu-hint-weak">
                  {{ t('document.feishuLastPushedAt', { time: lastPushedAt }) }}
                </p>
              </div>

              <!-- 推送成功 -->
              <template v-if="ready">
                <p class="doc-feishu-desc">{{ resultText }}</p>
                <div class="doc-feishu-url-row">
                  <span class="doc-feishu-url" :title="url">{{ url }}</span>
                  <button
                    type="button"
                    class="doc-feishu-copy"
                    :aria-label="copyLabel"
                    @click="copyUrl"
                  >
                    {{ copyLabel }}
                  </button>
                </div>

                <!--
                  告警：身份判读的结果（例如 bot 身份建出的文档用户打不开）。
                  这类问题**在接口层面是成功的**，不在这里摊出来，用户会拿着一条
                  自己能复制、却打不开的链接去发给别人。
                -->
                <ul v-if="warnings.length" class="doc-feishu-warnings">
                  <li v-for="(warning, index) in warnings" :key="index">{{ warning }}</li>
                </ul>

                <!-- 图片处理结果：有图就摊（全部成功也摊），用户才能确认图跟着上去了 -->
                <div
                  v-if="hasImages"
                  class="doc-feishu-images"
                  :class="{ 'is-warning': imageIssueCount > 0 }"
                >
                  <p class="doc-feishu-images-title">
                    {{ t('document.feishuImagesTitle', { total: images.total }) }}
                  </p>
                  <p class="doc-feishu-images-summary">
                    {{ t('document.feishuImageSummary', {
                      uploaded: images.uploaded,
                      skipped: images.skipped,
                      failed: images.failed,
                    }) }}
                  </p>
                </div>

                <!--
                  服务端告警：与上面的 `warnings`（本地对身份/授权结果的判读）分开摊 ——
                  那组是我们的话，可以直接照办；这组是服务端对**本次写入**的技术性告警
                  （例如某段 Markdown 降级了），措辞面向开发者，因此折进 details 里，
                  需要时再看，不与「你打不开这篇文档」这种要紧事抢注意力。
                -->
                <details v-if="serverWarnings.length" class="doc-feishu-dry">
                  <summary>
                    {{ t('document.feishuServerWarnings', { count: serverWarnings.length }) }}
                  </summary>
                  <ul class="doc-feishu-server-warnings">
                    <li v-for="(warning, index) in serverWarnings" :key="index">{{ warning }}</li>
                  </ul>
                </details>
              </template>

              <!--
                空跑结果。默认折叠成一行摘要（它是诊断信息，不是每次都要看的），
                但**可展开** —— 用户要拿去报障或核对请求时，原文比摘要有用。
              -->
              <details v-if="dryRunResult" class="doc-feishu-dry">
                <summary>
                  {{ t('document.feishuDryRunResult') }}
                  <span class="doc-feishu-dry-meta">
                    {{ dryRunResult.action === 'create' ? t('document.feishuTargetCreate') : t('document.feishuTargetUpdate') }}
                    · {{ dryRunResult.identity }}
                  </span>
                </summary>
                <pre class="doc-feishu-dry-request">{{ dryRunResult.request }}</pre>
              </details>
            </template>
          </div>

          <footer class="doc-feishu-actions">
            <button
              v-if="channelReady"
              type="button"
              class="doc-feishu-ghost"
              :disabled="dryRunning || publishing"
              :title="t('document.feishuDryRunHint')"
              @click="doDryRun"
            >
              {{ dryRunning ? t('document.feishuDryRunRunning') : t('document.feishuDryRun') }}
            </button>
            <button
              v-if="channelReady"
              type="button"
              class="doc-feishu-ghost"
              @click="emit('refresh')"
            >
              {{ t('document.feishuRefresh') }}
            </button>
            <button v-if="ready" type="button" class="doc-feishu-ghost" @click="openUrl">
              {{ t('document.feishuOpen') }}
            </button>
            <button
              v-if="ready"
              type="button"
              class="doc-feishu-ghost"
              :disabled="publishing"
              @click="doPublish"
            >
              {{ t('document.feishuRepublish') }}
            </button>
            <span class="doc-feishu-actions-spacer" />
            <button
              v-if="binding && !ready"
              type="button"
              class="doc-feishu-ghost"
              @click="emit('unbind')"
            >
              {{ t('document.feishuUnbind') }}
            </button>
            <button
              v-if="channelReady && !ready && !publishing"
              type="button"
              class="doc-feishu-primary"
              @click="doPublish"
            >
              {{ binding ? t('document.feishuRepublish') : t('document.feishuPublish') }}
            </button>
            <button type="button" class="doc-feishu-primary" :disabled="publishing" @click="close">
              {{ t('common.close') }}
            </button>
          </footer>
        </section>
      </div>
    </Transition>

    <!--
      「切换 lark-cli 应用身份」子弹窗。

      做成**另起一层**而不是在主弹窗里展开一段：它是一次独立的小任务
      （填两个串 → 写本机配置 → 回读身份），展开在主弹窗里会把「推送目标」那一块顶下去；
      而它一旦开着，用户的注意力就只在这两行输入框上。

      挂在 Teleport 根下（与主弹窗的遮罩平级）而不是塞进遮罩里面：主遮罩有
      `backdrop-filter`，那会让它成为 fixed 后代的**包含块**，子弹窗的 `inset: 0`
      就会按遮罩的 padding box 计算 —— 现在尺寸恰好一样，但主弹窗改 padding 时
      这一层会跟着歪，而这种歪掉只在特定尺寸下才看得见。平级放置没有这个耦合。
    -->
    <Transition name="doc-feishu-fade">
      <div
        v-if="open && configOpen"
        class="doc-feishu-config-overlay"
        @click.self="closeConfigDialog"
      >
        <section
          class="doc-feishu-config-modal"
          role="dialog"
          aria-modal="true"
          :aria-label="t('document.feishuConfigTitle')"
        >
          <header class="doc-feishu-head">
            <div class="doc-feishu-head-text">
              <h3>{{ t('document.feishuConfigTitle') }}</h3>
              <p class="doc-feishu-subtitle">{{ t('document.feishuConfigSubtitle') }}</p>
            </div>
            <button
              type="button"
              class="doc-feishu-close"
              :aria-label="t('common.close')"
              :disabled="configSaving"
              @click="closeConfigDialog"
            >
              ×
            </button>
          </header>

          <div class="doc-feishu-body">
            <div class="doc-feishu-config-field">
              <label class="doc-feishu-target-label" for="doc-feishu-config-appid">
                {{ t('document.feishuConfigAppIdLabel') }}
              </label>
              <input
                id="doc-feishu-config-appid"
                ref="configAppIdRef"
                v-model="configAppId"
                class="doc-feishu-target-input"
                type="text"
                autocomplete="off"
                spellcheck="false"
                placeholder="cli_a1b2c3d4e5f6g7h8"
                :disabled="configSaving"
                @keydown.enter.prevent="submitConfig"
              >
            </div>

            <div class="doc-feishu-config-field">
              <label class="doc-feishu-target-label" for="doc-feishu-config-secret">
                {{ t('document.feishuConfigAppSecretLabel') }}
              </label>
              <input
                id="doc-feishu-config-secret"
                ref="configAppSecretRef"
                v-model="configAppSecret"
                class="doc-feishu-target-input"
                type="password"
                autocomplete="off"
                spellcheck="false"
                :placeholder="t('document.feishuConfigAppSecretPlaceholder')"
                :disabled="configSaving"
                @keydown.enter.prevent="submitConfig"
              >
            </div>

            <p class="doc-feishu-target-hint">{{ t('document.feishuConfigHintDetail') }}</p>

            <p v-if="configSaving" class="doc-feishu-hint">
              <span class="doc-feishu-spinner" aria-hidden="true" />
              {{ t('document.feishuConfigSaving') }}
            </p>
            <!-- 失败原因原样摊出来：多半是 app 不存在 / secret 不对，改哪一处得靠它判断 -->
            <p v-else-if="configErrorLocal" class="doc-feishu-error">{{ configErrorLocal }}</p>
          </div>

          <footer class="doc-feishu-actions">
            <span class="doc-feishu-actions-spacer" />
            <button
              type="button"
              class="doc-feishu-ghost"
              :disabled="configSaving"
              @click="closeConfigDialog"
            >
              {{ t('common.cancel') }}
            </button>
            <button
              type="button"
              class="doc-feishu-primary"
              :disabled="!configCanSubmit"
              @click="submitConfig"
            >
              {{ configSaving ? t('document.feishuConfigSaving') : t('document.feishuConfigConfirm') }}
            </button>
          </footer>
        </section>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
/*
 * 视觉沿用文档模块的弹窗语言（见 DocumentShareModal）：同一套暖色调、
 * 同一个圆角与阴影变量，只是把宽度放宽了一点 —— 这个弹窗要放的东西更多
 * （身份 + 目标 + 告警 + 图片 + 可展开的空跑原文）。
 */
.doc-feishu-overlay {
  position: fixed;
  inset: 0;
  z-index: 2200;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 2.2rem;
  background: rgba(58, 54, 50, 0.32);
  backdrop-filter: blur(10px);
  -webkit-app-region: no-drag;
}

.doc-feishu-overlay * {
  box-sizing: border-box;
  -webkit-app-region: no-drag;
}

.doc-feishu-modal {
  display: flex;
  flex-direction: column;
  width: min(620px, calc(100vw - 4rem));
  max-height: min(640px, calc(100vh - 4rem));
  overflow: hidden;
  border: 1px solid rgba(184, 149, 106, 0.24);
  border-radius: var(--radius-xl);
  background:
    linear-gradient(145deg, rgba(255, 253, 249, 0.98), rgba(248, 240, 230, 0.94)),
    var(--surface);
  box-shadow: var(--shadow-float), 0 30px 90px rgba(65, 50, 35, 0.26);
}

.doc-feishu-head {
  flex-shrink: 0;
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 1rem;
  padding: 1.1rem 1.3rem 0.95rem 1.4rem;
  border-bottom: 1px solid rgba(184, 149, 106, 0.16);
  background: rgba(255, 255, 255, 0.58);
  backdrop-filter: blur(12px);
}

.doc-feishu-head-text {
  min-width: 0;
}

.doc-feishu-head h3 {
  margin: 0;
  color: var(--text-heading);
  font-family: var(--font-ui);
  font-size: var(--text-xl);
  font-weight: 850;
}

.doc-feishu-subtitle {
  margin: 0.3rem 0 0;
  overflow: hidden;
  color: var(--text-muted);
  font-size: 13px;
  font-weight: 700;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.doc-feishu-close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  width: 2rem;
  height: 2rem;
  padding: 0 0 0.06rem;
  border: 1px solid transparent;
  border-radius: 50%;
  background: transparent;
  color: var(--text-muted);
  box-shadow: none;
  font-size: 22px;
  font-weight: 650;
  line-height: 1;
}

.doc-feishu-close:hover {
  border-color: rgba(184, 149, 106, 0.18);
  background: rgba(184, 149, 106, 0.1);
  color: var(--text);
}

.doc-feishu-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 1.15rem 1.4rem 1.25rem;
}

.doc-feishu-desc {
  margin: 0 0 0.85rem;
  color: var(--text-secondary);
  font-size: 13.5px;
  font-weight: 700;
  line-height: 1.75;
}

/*
 * 教程入口：用中性的提示色而不是报错色。
 * 它出现的场合包含「通道完全不可用」这种硬故障，但内容本身是**指路**而非结论，
 * 跟真正的错误块（`.doc-feishu-error`）抢红只会让用户以为还有第二个错误。
 */
.doc-feishu-tutorial {
  margin: 0 0 0.9rem;
  padding: 0.6rem 0.85rem;
  border: 1px dashed rgba(184, 149, 106, 0.42);
  border-radius: 0.66rem;
  background: rgba(184, 149, 106, 0.06);
}

.doc-feishu-tutorial-text {
  margin: 0;
  color: var(--text-secondary);
  font-size: 12.5px;
  font-weight: 700;
  line-height: 1.6;
}

.doc-feishu-tutorial-link {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 0.4rem;
  margin-top: 0.35rem;
  color: var(--primary-hover);
  font-size: 12.5px;
  font-weight: 800;
  text-decoration: underline;
  text-underline-offset: 2px;
  cursor: pointer;
}

.doc-feishu-tutorial-link:hover {
  color: var(--primary);
}

/* 地址本身也摊出来：便于用户复制到别处打开（例如公司网络里系统浏览器不通时） */
.doc-feishu-tutorial-url {
  color: var(--text-faint);
  font-family: var(--font-mono);
  font-size: 11.5px;
  font-weight: 600;
  text-decoration: none;
  word-break: break-all;
}

/*
 * 身份这一段：三种语气共用一套骨架，靠 is-* 类切换边框与底色。
 * 用整块高亮而不是一行小字 —— 它回答的是「推完你能不能打开」，
 * 是本通道唯一的真实风险所在。
 */
.doc-feishu-identity {
  margin: 0 0 0.9rem;
  padding: 0.7rem 0.85rem;
  border: 1px solid rgba(184, 149, 106, 0.28);
  border-radius: 0.7rem;
  background: rgba(184, 149, 106, 0.08);
}

.doc-feishu-identity.is-ok {
  border-color: rgba(96, 150, 96, 0.32);
  background: rgba(96, 150, 96, 0.08);
}

.doc-feishu-identity.is-warn {
  border-color: rgba(199, 130, 60, 0.45);
  background: rgba(199, 130, 60, 0.11);
}

.doc-feishu-identity-title {
  margin: 0;
  color: var(--text-faint);
  font-size: var(--text-2xs);
  font-weight: 800;
  letter-spacing: 0.12em;
  text-transform: uppercase;
}

.doc-feishu-identity-text {
  margin: 0.32rem 0 0;
  color: var(--text);
  font-size: 13px;
  font-weight: 700;
  line-height: 1.65;
}

.doc-feishu-identity-tip {
  margin: 0.4rem 0 0;
  color: #8a5a2f;
  font-size: 12.5px;
  font-weight: 700;
  line-height: 1.65;
}

.doc-feishu-identity-meta {
  margin: 0.35rem 0 0;
  color: var(--text-faint);
  font-family: var(--font-mono);
  font-size: 11.5px;
  font-weight: 600;
}

.doc-feishu-target {
  margin: 0 0 0.9rem;
  padding: 0.75rem 0.85rem 0.8rem;
  border: 1px solid rgba(184, 149, 106, 0.22);
  border-radius: 0.7rem;
  background: rgba(255, 255, 255, 0.5);
}

/*
 * 「lark-cli 应用身份」那一块：紧跟在「推送身份」下方，横向排布（说明 + 切换按钮）。
 * 用比身份块更淡的底色 —— 它是**环境配置**入口，不是本次推送的判读结论，
 * 两者抢视觉权重会让用户以为还得先处理这一块才能推送。
 */
.doc-feishu-cli {
  display: flex;
  align-items: center;
  gap: 0.75rem;
  margin: 0 0 0.9rem;
  padding: 0.6rem 0.85rem;
  border: 1px solid rgba(184, 149, 106, 0.22);
  border-radius: 0.7rem;
  background: rgba(255, 255, 255, 0.55);
}

/* 独立成块时（通道不可用分支）纵向排：那里宽度更窄，横排会把按钮挤到换行 */
.doc-feishu-cli.is-standalone {
  flex-direction: column;
  align-items: flex-start;
  gap: 0.35rem;
  margin-top: 0.75rem;
}

.doc-feishu-cli-text {
  flex: 1;
  min-width: 0;
}

.doc-feishu-cli-hint {
  margin: 0.25rem 0 0;
  color: var(--text-faint);
  font-size: 12px;
  font-weight: 600;
  line-height: 1.6;
}

.doc-feishu-cli-btn {
  flex: 0 0 auto;
  min-height: 1.95rem;
  padding: 0 0.85rem;
  border: 1px solid rgba(154, 101, 48, 0.28);
  border-radius: 999px;
  background: rgba(184, 149, 106, 0.14);
  color: var(--primary-hover);
  font-size: var(--text-xs);
  font-weight: 800;
  white-space: nowrap;
}

.doc-feishu-cli-btn:hover {
  background: rgba(184, 149, 106, 0.24);
}

.doc-feishu-cli-btn:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

/*
 * 「登录个人身份」那一块。
 *
 * 底色比上面的 config init 再淡一点：它是**可选**的改善手段（不登录也能推，只是文档
 * 归属应用）。做成和 config init 一样重，用户会以为这是推送的必经步骤，
 * 而那不是事实 —— 文案里也一直是这么写的。
 */
.doc-feishu-login {
  background: rgba(255, 255, 255, 0.4);
}

/*
 * 等待 / 成功的面板：与身份卡同样用整块底色，但语气由 is-* 控制。
 * 单独成块而不是塞在 `.doc-feishu-cli` 里：它承载的是**过程**（等待中有链接、成功有结论），
 * 而 cli 那一行是「入口」—— 混在一起后，等待中的链接会把那一行撑成两段，
 * 按钮位置也跟着跳。
 */
.doc-feishu-login-panel {
  margin: 0 0 0.9rem;
  padding: 0.65rem 0.85rem 0.7rem;
  border: 1px solid rgba(184, 149, 106, 0.26);
  border-radius: 0.7rem;
  background: rgba(184, 149, 106, 0.07);
}

.doc-feishu-login-panel.is-ok {
  border-color: rgba(96, 150, 96, 0.36);
  background: rgba(96, 150, 96, 0.09);
}

/* 授权地址要能整条读出来（有时用户得手动复制），因此允许换行且用等宽字体 */
.doc-feishu-login-url {
  margin: 0.35rem 0 0;
  color: var(--text-secondary);
  font-family: var(--font-mono);
  font-size: 11.5px;
  font-weight: 600;
  line-height: 1.55;
  word-break: break-all;
}

.doc-feishu-login-actions {
  display: flex;
  gap: 0.5rem;
  margin-top: 0.5rem;
}

/* 面板里的小按钮：比底部动作区那排小一档，避免与「推送到飞书」抢注意力 */
.doc-feishu-mini {
  min-height: 1.7rem;
  padding: 0 0.7rem;
  border: 1px solid rgba(184, 149, 106, 0.3);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.6);
  color: var(--text-secondary);
  font-size: 11.5px;
  font-weight: 800;
}

.doc-feishu-mini:hover {
  background: rgba(184, 149, 106, 0.16);
  color: var(--primary-hover);
}

.doc-feishu-login-ok {
  margin: 0;
  color: #38663a;
  font-size: 12.5px;
  font-weight: 800;
  line-height: 1.65;
}

/*
 * 登录失败的那条红字。
 *
 * 比默认的 `.doc-feishu-error` 低一档字号与字重：它上面紧跟着「个人身份授权」这一整块
 * 可选配置，把失败提示做成和「通道不可用」一样重，会让人以为推送本身出了问题。
 * 保留 `pre-wrap`（继承自 `.doc-feishu-error`）—— 这段文案可能是多行
 * （CLI 原文 + 一句「去哪儿开通权限」），挤成一行就读不清了。
 */
.doc-feishu-login-error {
  margin-bottom: 0.9rem;
  font-size: 12.5px;
  font-weight: 600;
}

/* 子弹窗：盖在主弹窗之上，只遮它自己那一层 */
.doc-feishu-config-overlay {
  position: fixed;
  inset: 0;
  z-index: 2300;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 2.2rem;
  background: rgba(58, 54, 50, 0.34);
  backdrop-filter: blur(8px);
  -webkit-app-region: no-drag;
}

.doc-feishu-config-overlay * {
  box-sizing: border-box;
  -webkit-app-region: no-drag;
}

/*
 * 比主弹窗窄一档：里面只有两行输入框 + 一句说明，宽度与主弹窗等宽会显得空。
 * 其余视觉（圆角、暖色底、阴影）与主弹窗同源，保证是同一套东西的第二层。
 */
.doc-feishu-config-modal {
  display: flex;
  flex-direction: column;
  width: min(460px, calc(100vw - 4rem));
  max-height: min(560px, calc(100vh - 4rem));
  overflow: hidden;
  border: 1px solid rgba(184, 149, 106, 0.24);
  border-radius: var(--radius-xl);
  background:
    linear-gradient(145deg, rgba(255, 253, 249, 0.98), rgba(248, 240, 230, 0.94)),
    var(--surface);
  box-shadow: var(--shadow-float), 0 30px 90px rgba(65, 50, 35, 0.26);
}

.doc-feishu-config-field + .doc-feishu-config-field {
  margin-top: 0.75rem;
}

.doc-feishu-target-label {
  display: block;
  color: var(--text-faint);
  font-size: var(--text-2xs);
  font-weight: 800;
  letter-spacing: 0.12em;
  text-transform: uppercase;
}

.doc-feishu-target-input {
  width: 100%;
  min-height: 2.1rem;
  margin-top: 0.45rem;
  padding: 0 0.7rem;
  border: 1px solid rgba(184, 149, 106, 0.3);
  border-radius: 0.5rem;
  background: rgba(255, 255, 255, 0.82);
  color: var(--text);
  font-family: var(--font-mono);
  font-size: 12.5px;
  font-weight: 600;
}

.doc-feishu-target-input:focus,
.doc-feishu-target-input:focus-visible {
  border-color: rgba(184, 149, 106, 0.5);
  box-shadow: var(--shadow-inset-sm), 0 0 0 2px var(--primary-ring);
}

.doc-feishu-target-hint,
.doc-feishu-target-preview {
  margin: 0.42rem 0 0;
  color: var(--text-faint);
  font-size: 12px;
  font-weight: 600;
  line-height: 1.6;
}

/* 目标判读：比提示语重一档 —— 它是「这一按下去会发生什么」的结论 */
.doc-feishu-target-preview {
  color: var(--text-secondary);
  font-weight: 700;
}

.doc-feishu-force-new {
  display: flex;
  align-items: center;
  gap: 0.42rem;
  margin-top: 0.5rem;
  color: var(--text-secondary);
  font-size: 12.5px;
  font-weight: 700;
  cursor: pointer;
}

.doc-feishu-force-new input[type='checkbox'] {
  width: 0.95rem;
  height: 0.95rem;
  margin: 0;
  accent-color: var(--primary);
  cursor: inherit;
}

.doc-feishu-url-row {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  padding: 0.5rem 0.5rem 0.5rem 0.75rem;
  border: 1px solid rgba(184, 149, 106, 0.28);
  border-radius: 0.7rem;
  background: rgba(255, 255, 255, 0.72);
}

.doc-feishu-url {
  flex: 1;
  min-width: 0;
  overflow-x: auto;
  color: var(--text);
  font-family: var(--font-mono);
  font-size: 12.5px;
  font-weight: 600;
  white-space: nowrap;
}

.doc-feishu-copy {
  flex: 0 0 auto;
  min-height: 1.9rem;
  padding: 0 0.7rem;
  border: 1px solid rgba(154, 101, 48, 0.28);
  border-radius: 0.5rem;
  background: rgba(184, 149, 106, 0.12);
  color: var(--primary-hover);
  font-size: var(--text-xs);
  font-weight: 800;
}

.doc-feishu-copy:hover {
  background: rgba(184, 149, 106, 0.22);
}

.doc-feishu-hint {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  margin: 0.7rem 0 0;
  color: var(--text-secondary);
  font-size: 13px;
  font-weight: 700;
}

.doc-feishu-hint-weak {
  color: var(--text-faint);
  font-weight: 600;
}

/* 告警：身份判读的落点，用警示色与选项说明拉开层级 */
.doc-feishu-warnings {
  margin: 0.75rem 0 0;
  padding: 0.65rem 0.85rem 0.65rem 1.9rem;
  border: 1px solid rgba(199, 130, 60, 0.42);
  border-radius: 0.66rem;
  background: rgba(199, 130, 60, 0.1);
  color: #8a5a2f;
  font-size: 12.5px;
  font-weight: 700;
  line-height: 1.7;
}

.doc-feishu-warnings li + li {
  margin-top: 0.3rem;
}

.doc-feishu-images {
  margin: 0.75rem 0 0;
  padding: 0.7rem 0.85rem;
  border: 1px solid rgba(184, 149, 106, 0.24);
  border-radius: 0.66rem;
  background: rgba(184, 149, 106, 0.07);
}

.doc-feishu-images.is-warning {
  border-color: rgba(199, 130, 60, 0.42);
  background: rgba(199, 130, 60, 0.1);
}

.doc-feishu-images-title {
  margin: 0;
  color: var(--text-secondary);
  font-size: 13px;
  font-weight: 800;
}

.doc-feishu-images-summary {
  margin: 0.28rem 0 0;
  color: var(--text-faint);
  font-size: 12.5px;
  font-weight: 600;
  line-height: 1.7;
}

/* 空跑结果：默认折叠，展开后给原文（诊断用） */
.doc-feishu-dry {
  margin: 0.85rem 0 0;
  border: 1px solid rgba(184, 149, 106, 0.24);
  border-radius: 0.66rem;
  background: rgba(255, 255, 255, 0.55);
}

.doc-feishu-dry summary {
  padding: 0.55rem 0.85rem;
  color: var(--text-secondary);
  font-size: 12.5px;
  font-weight: 800;
  cursor: pointer;
}

.doc-feishu-dry-meta {
  margin-left: 0.45rem;
  color: var(--text-faint);
  font-weight: 600;
}

.doc-feishu-dry-request {
  max-height: 15rem;
  margin: 0;
  padding: 0 0.85rem 0.7rem;
  overflow: auto;
  color: var(--text-secondary);
  font-family: var(--font-mono);
  font-size: 11.5px;
  font-weight: 600;
  line-height: 1.6;
  white-space: pre-wrap;
  word-break: break-all;
}

/* 服务端告警列表：与空跑原文共用 details 外壳，只是内容是列表而非等宽原文 */
.doc-feishu-server-warnings {
  margin: 0;
  padding: 0 0.85rem 0.7rem 2rem;
  color: var(--text-secondary);
  font-size: 12px;
  font-weight: 600;
  line-height: 1.7;
}

.doc-feishu-server-warnings li + li {
  margin-top: 0.25rem;
}

.doc-feishu-spinner {
  flex: 0 0 auto;
  width: 0.85rem;
  height: 0.85rem;
  border: 2px solid rgba(184, 149, 106, 0.32);
  border-top-color: var(--primary-hover);
  border-radius: 50%;
  animation: doc-feishu-spin 0.8s linear infinite;
}

@keyframes doc-feishu-spin {
  to {
    transform: rotate(360deg);
  }
}

.doc-feishu-error {
  margin: 0;
  padding: 0.65rem 0.8rem;
  border: 1px solid rgba(199, 91, 91, 0.24);
  border-radius: 0.66rem;
  background: rgba(199, 91, 91, 0.09);
  color: #8a3b2f;
  font-size: 13px;
  font-weight: 700;
  line-height: 1.7;
  white-space: pre-wrap;
}

.doc-feishu-actions {
  flex-shrink: 0;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.55rem;
  padding: 0.9rem 1.4rem 1.1rem;
  border-top: 1px solid rgba(184, 149, 106, 0.16);
  background: rgba(255, 255, 255, 0.5);
}

/* 把「解除绑定」（一个次要的破坏性动作）推到右边，与主按钮区分开 */
.doc-feishu-actions-spacer {
  flex: 1 1 auto;
}

.doc-feishu-ghost {
  min-height: 2.35rem;
  padding: 0 1rem;
  border: 1px solid rgba(184, 149, 106, 0.32);
  border-radius: 999px;
  background: transparent;
  color: var(--text-secondary);
  font-size: var(--text-sm);
  font-weight: 800;
}

.doc-feishu-ghost:hover:not(:disabled) {
  background: rgba(184, 149, 106, 0.14);
  color: var(--primary-hover);
}

.doc-feishu-ghost:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.doc-feishu-primary {
  min-height: 2.35rem;
  padding: 0 1.15rem;
  border: 1px solid rgba(154, 101, 48, 0.34);
  border-radius: 999px;
  background: linear-gradient(135deg, #d9a65b, #b98545);
  color: #fffaf5;
  font-size: var(--text-sm);
  font-weight: 850;
  box-shadow: 0 0.6rem 1.3rem rgba(184, 124, 62, 0.22);
}

.doc-feishu-primary:hover:not(:disabled) {
  background: linear-gradient(135deg, #e0af69, #aa793c);
}

.doc-feishu-primary:disabled {
  opacity: 0.6;
  cursor: default;
}

.doc-feishu-fade-enter-active,
.doc-feishu-fade-leave-active {
  transition: opacity 0.18s ease;
}

.doc-feishu-fade-enter-active .doc-feishu-modal,
.doc-feishu-fade-leave-active .doc-feishu-modal {
  transition: transform 0.2s var(--ease-out), opacity 0.18s ease;
}

/* 子弹窗共用同一个 Transition 名字，只是里面那层容器的类名不同（.doc-feishu-config-modal） */
.doc-feishu-fade-enter-active .doc-feishu-config-modal,
.doc-feishu-fade-leave-active .doc-feishu-config-modal {
  transition: transform 0.2s var(--ease-out), opacity 0.18s ease;
}

.doc-feishu-fade-enter-from,
.doc-feishu-fade-leave-to {
  opacity: 0;
}

.doc-feishu-fade-enter-from .doc-feishu-modal,
.doc-feishu-fade-leave-to .doc-feishu-modal {
  opacity: 0;
  transform: translateY(10px) scale(0.985);
}

.doc-feishu-fade-enter-from .doc-feishu-config-modal,
.doc-feishu-fade-leave-to .doc-feishu-config-modal {
  opacity: 0;
  transform: translateY(8px) scale(0.987);
}

@media (max-width: 720px) {
  .doc-feishu-overlay {
    padding: 0.75rem;
  }

  .doc-feishu-modal {
    width: calc(100vw - 1.5rem);
    max-height: calc(100vh - 1.5rem);
  }

  .doc-feishu-config-overlay {
    padding: 0.75rem;
  }

  .doc-feishu-config-modal {
    width: calc(100vw - 1.5rem);
    max-height: calc(100vh - 1.5rem);
  }
}
</style>
