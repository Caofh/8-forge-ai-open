<script setup lang="ts">
/**
 * 「分享文档」弹窗。
 *
 * 展示线上分享链接，并提供「复制 / 打开 / 知道了」三个动作 —— 与 Ai-agent 的分享弹窗
 * （AgentPanel 里的 shareDialog）同款交互，视觉沿用文档模块的弹窗（见 DocumentInfoModal）。
 *
 * 弹窗只负责展示与复制，发布动作本身在 DocumentPanel 里（它才持有「用户此刻看到的内容」）：
 * 这里通过 `loading` / `url` / `error` 三个 props 被动呈现发布结果，重试回抛 `retry`。
 *
 * 底部「访问权限」那一组（所有人可访问 / 设置密码）同样遵循这条分工：**草稿态在本组件**
 * （选中的是哪一项、密码框里打了什么），**落库在父级**（它持有线上 id 与那一轮请求的
 * 结果），一次改动的成败通过 `access` / `accessSaving` / `accessError` 三个 props 回灌进来。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { openExternalHttpUrl } from '@/utils/external-link'
import type { DocumentPublishImages, DocumentSharingAccess } from '@shared/documents/types'

const props = defineProps<{
  open: boolean
  /** 文档标题，作为弹窗副标题 */
  title: string
  /** 正在推送到线上 */
  loading: boolean
  /** 发布失败的原因；与 url 互斥 */
  error: string
  /** 发布成功后的分享链接；为空表示还没成功 */
  url: string
  /** true = 本次新建了线上文档；false = 更新了此前分享出去的那一条 */
  created: boolean
  /**
   * 本次写入云端的标题（主进程按服务端 `varchar(255)` 上限截断后的值）。
   *
   * 弹窗里单独摊出来，是因为截断这件事**没有错误可报**：接口超长时只静默截断、照样返回成功。
   * 与其让用户在落地页上纳闷「标题怎么少了一截」，不如在分享那一刻就告诉他云端存的是什么。
   */
  cloudTitle: string
  /**
   * 本次分享时正文里本地图片的处理结果。
   *
   * 同样属于「没有错误可报」的一类：图片上传失败时分享依旧成功，链接照样能打开，
   * 只是落地页上那几张图是破的。不在这里摊出来，用户要等别人反馈才知道。
   */
  images: DocumentPublishImages
  /**
   * 线上那条记录当前的访问权限（含本机记下的密码明文，用于回显）。
   *
   * 与链接一样是**服务端的真实状态**而不是本组件的草稿：弹窗打开时会去线上回读一次
   * （见 DocumentPanel 的 refreshSharingAccess），所以换台机器、或者上一次操作没保存成功，
   * 这里显示的仍是链接真正生效的那一档。
   *
   * `null` = 还没读到 / 这条链接没有线上记录（两种都按「所有人可访问」显示）。
   * 密码明文只能来自本机（服务端存的是不可逆哈希），所以换台机器打开同一个链接时
   * `access.password` 是空串 —— 那串密码只有当初设置它的那台机器知道。
   */
  access: DocumentSharingAccess | null
  /** 权限那一次 update 正在提交 */
  accessSaving: boolean
  /** 上一次权限改动的失败原因；成功后为空串 */
  accessError: string
}>()

const emit = defineEmits<{
  close: []
  /** 重新发布（失败后重试 / 想另起一条线上记录时强制新建） */
  retry: [forceNew: boolean]
  /**
   * 提交访问权限改动。
   *
   * `password` 只在 `isSetPassword = true` 时有意义；取消密码时父级会走
   * `is_set_password = 1` 的那条分支（接口侧会把 password 置为 NULL）。
   */
  'update-access': [payload: { isSetPassword: boolean; password: string }]
}>()

const { t } = useI18n({ useScope: 'global' })

/** 访问权限的两档（radio 的取值域）。 */
type AccessMode = 'public' | 'password'

/**
 * 访问权限：草稿态。
 *
 * `accessMode` 直接绑在 radio 上（'public' / 'password'），`accessPassword` 是密码框内容。
 * 两者都是**本地草稿**：选中「设置密码」只是让输入框出现，真正落库要等用户点「保存权限」——
 * 密码这种字段边打字边提交既会存进一串半成品，也会让输入框在提交中途被父级的状态刷回去。
 */
const accessMode = ref<AccessMode>('public')
const accessPassword = ref('')
const accessInputRef = ref<HTMLInputElement | null>(null)

/** 密码是否填了（空密码按钮禁用：接口会直接拒「设置密码但没给 password」）。 */
const accessPasswordFilled = computed(() => accessPassword.value.trim().length > 0)

/** 线上那条记录是否设了密码（`access` 还没读到 / 没记录时都按「没设」）。 */
const accessIsSetPassword = computed(() => props.access?.isSetPassword === true)

/**
 * 上一次由本组件确认过的「用户当时的输入」。
 *
 * 它是 `accessDirty` 的基准，而这个基准只能靠**交互**确定，没法从 props 推：
 * 密码框里是用户自己打的字，组件无法判定「这串内容与已保存的那串是否相同」——
 * 唯一的依据是「从上次提交成功到现在，用户有没有动过这个框」。
 *
 * 每次拿到新的 `access`（打开弹窗回读、提交成功回灌）都会把它重置为「父级告诉我们的那一档」，
 * 于是「刚打开弹窗」与「刚保存成功」这两个时刻天然是干净的。
 */
const accessBaseline = ref<{ mode: AccessMode; password: string }>({ mode: 'public', password: '' })

/**
 * 当前草稿相对「最近一次确认过的状态」有没有改动。
 *
 * 两个条件缺一不可：选了密码档就得真填了密码（空密码接口会拒，按钮不该可点），
 * 并且与基准值不同（不把「改回原样」也当成一次待提交的改动 —— 否则用户点一下
 * 「设置密码」再点回「所有人可访问」，按钮还是亮的，点下去只平白发一次什么都没改的请求）。
 */
const accessDirty = computed(() => {
  if (accessMode.value !== accessBaseline.value.mode) return true
  return accessPassword.value !== accessBaseline.value.password
})

/**
 * 「保存权限」是否可点。
 *
 * 三个条件：不在提交中、确有改动（`accessDirty`）、选了密码档就得真填了密码。
 * 最后一个不能只落在 `accessDirty` 里：从「所有人可访问」切到「设置密码」时选项确实变了
 * （dirty 为 true），但密码框还空着 —— 此时若按钮可点，点下去只会静默什么都不发生
 * （提交函数会把空密码拦掉），看起来像坏了。
 */
const accessSavable = computed(() => (
  !props.accessSaving
  && accessDirty.value
  && (accessMode.value !== 'password' || accessPasswordFilled.value)
))

/**
 * 「已设置密码」这一档的补充说明。
 *
 * 密码回显依赖本机记忆，而本机记忆有三种"说不出密码"的情形，必须在界面上区分开，
 * 否则用户看到输入框是空的，会以为「我设的密码丢了 / 没保存成功」：
 *  a. 本机没记（在别的机器上设的）；
 *  b. 本机记着、但已不是当前生效的那个（在别处改过密码）；
 *  c. 这台机器存不住密文（密钥文件写不下去 / 磁盘只读）。
 * 其余情况（回显的就是当前密码）给一句「密码保存在这台电脑上」，顺带说明本机可看。
 */
const accessRecallNote = computed(() => {
  const access = props.access
  if (!access?.isSetPassword) return ''
  if (access.password && access.passwordIsCurrent) return t('document.shareAccessRecalled')
  if (access.password && !access.passwordIsCurrent) return t('document.shareAccessRecalledStale')
  if (!access.passwordRecallable) return t('document.shareAccessNotRecallable')
  return t('document.shareAccessNotRecalled')
})

/**
 * 把 `access` 落成草稿（打开弹窗、权限回读回来、写入成功，三处都走这一个函数）。
 *
 * 为什么必须收敛成一个函数：这里同时决定三件互相牵动的事 —— 选中的档位、输入框里的密码、
 * 以及「当前算不算有改动」的基准值。三者必须同源，任何一处漏改都会表现成
 * 「明明改了内容按钮却还是灰的」或者「刚打开弹窗按钮就是亮的」。
 *
 * 密码的来源只能是本机记忆（服务端存的是不可逆哈希）：`access.password` 是主进程解密
 * 交回来的明文。本机没记 / 记的不是当前那个时它是空串，输入框就是空的 ——
 * 那不算「密码没了」，界面上由 `accessRecallNote` 说明原因。
 */
function resetAccessDraft(access: DocumentSharingAccess | null) {
  const mode: AccessMode = access?.isSetPassword === true ? 'password' : 'public'
  const password = mode === 'password' ? (access?.password ?? '') : ''
  accessMode.value = mode
  accessPassword.value = password
  accessBaseline.value = { mode, password }
}

/**
 * 同步线上状态到草稿。
 *
 * **整体以传入的 `access` 为准**（它可能来自线上回读、也可能来自刚刚那次写入的返回体）——
 * 包括把本机记着的那串密码铺回输入框，这正是「回显」的落点。
 *
 * 刻意不监听 `accessSaving`：提交期间用户仍然可以改选项（改完再点一次即可），
 * 只有真正需要过渡的「状态本身变了」才复位草稿。
 */
watch(
  () => props.access,
  (access) => {
    if (!props.open) return
    resetAccessDraft(access)
  },
  { immediate: true },
)

/*
 * 弹窗打开时把上面那条同步再走一次。
 *
 * 不能只靠 `props.access` 的 watch：关掉弹窗时用户留在输入框里的草稿（比如改了半截没保存的
 * 密码）不会被重置，而 `access` 在下次打开时**很可能还是同一个对象引用**（父级没重新赋值），
 * watch 便不会触发 —— 于是上次没保存的残留内容会冒充「已保存的密码」出现在输入框里。
 * 这里显式重算一次草稿，保证每次打开看到的都是「当前真正保存着的那一份」。
 */
watch(() => props.open, (open) => {
  if (open) resetAccessDraft(props.access)
})

/** 选中「设置密码」时自动聚焦密码框：少一次点击，也让人看得见「这里要填东西」。 */
function pickAccessMode(mode: 'public' | 'password') {
  accessMode.value = mode
  if (mode === 'password') {
    void nextTick(() => accessInputRef.value?.focus())
  }
}

/** 提交权限改动（密码为空时不提交，按钮本身也已禁用）。 */
function submitAccess() {
  if (!accessDirty.value) return
  const isSetPassword = accessMode.value === 'password'
  if (isSetPassword && !accessPasswordFilled.value) return
  emit('update-access', {
    isSetPassword,
    password: isSetPassword ? accessPassword.value : '',
  })
}

/**
 * 提交成功后的收尾。
 *
 * 成功的判据与父级一致：`accessSaving` 由 true 落回 false 且没有 error。
 * 此刻把草稿与基准对齐成「刚刚保存的那一份」（`props.access` 已被父级换成写入返回体）——
 * 于是输入框里留着这串密码、按钮回到禁用（干净状态），这正是「设置密码，保存后回显」。
 *
 * 为什么必须显式对齐而不是只靠 `props.access` 的那条 watch：若保存的内容与上一次完全相同
 * （父级可能给出一个新对象，也可能给回同一个引用），watch 不一定触发；而这里的状态转移
 * 是确定的，用 `accessSaving` 这一条边来收尾更可靠，也顺带盖住「父级返回了等价对象」的情况。
 *
 * 失败时什么都不做：那串密码还得留着让用户重试。
 */
watch(
  () => props.accessSaving,
  (saving, previous) => {
    if (!previous || saving || props.accessError) return
    resetAccessDraft(props.access)
  },
)

const copied = ref(false)
/** 复制失败：给一句明确的「请手动复制」而不是静默什么都不发生。 */
const copyFailed = ref(false)
let copyResetTimer: number | null = null

const ready = computed(() => !props.loading && !props.error && Boolean(props.url))

/**
 * 复制按钮上的文案。
 *
 * 用 `document.*` 而不是 `common.copy`：`common` 里没有这个键，i18n 会把键名原样
 * 画到界面上（按钮上显示的就是 `common.copy`）。文案与弹窗其余部分同属文档模块，
 * 这里放 `document` 命名空间才一致。
 */
const copyLabel = computed(() => {
  if (copyFailed.value) return t('document.shareCopiedFailed')
  if (copied.value) return t('document.shareCopied')
  return t('document.shareCopy')
})

/**
 * 云端标题：与本地标题**逐字不同**时才单独显示。
 *
 * 标题超过服务端列宽（`varchar(255)`）时主进程会先截断再写入，两者就会出现可见差异；
 * 这时给一行「云端标题：…」，用户能立刻明白落地页上为什么短了一截。标题一致时这行不出现，
 * 避免重复信息。
 */
const cloudTitleDiffers = computed(() => {
  const cloud = (props.cloudTitle ?? '').trim()
  return Boolean(cloud) && cloud !== (props.title ?? '').trim()
})

/** 正文里有没有引用本地图片（没有的话整块提示都不出现）。 */
const hasImages = computed(() => (props.images?.total ?? 0) > 0)

/**
 * 是否要把图片处理结果摊出来。
 *
 * 有图就摊（哪怕是「全部上传成功」，用户也能确认图片确实跟着上去了），
 * 但**措辞分两档**：全部成功时是一句平静的说明，有问题时才是警示色 + 逐条原因。
 * 刻意不做「只在失败时显示」：那样用户永远不知道「这张图成功了吗」。
 */
const imageIssues = computed(() => props.images?.issues ?? [])
const hasImageIssues = computed(() => imageIssues.value.length > 0)

/**
 * 图片结果摘要。
 *
 * 「上传成功」的表述刻意用「已上传到云端」而不是「已替换」：后者是内部视角，
 * 用户关心的是「别人打开这个链接能不能看到图」。
 */
const imageSummary = computed(() => {
  const { uploaded, skipped, failed } = props.images
  return t('document.shareImageSummary', { uploaded, skipped, failed })
})

/**
 * 写入剪贴板。
 *
 * 与 AgentPanel / renderMd 落地页同款双通道：`navigator.clipboard` 在非安全上下文
 * （file:// / 旧版 Electron）会直接被拒，此时退回 textarea + execCommand。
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

/** 跳转：链接交给系统浏览器（窗口内导航会把整个应用界面顶掉）。 */
function openUrl() {
  if (!props.url) return
  openExternalHttpUrl(props.url)
}

function close() {
  emit('close')
}

function handleKeydown(event: KeyboardEvent) {
  if (props.open && event.key === 'Escape') close()
}

/** 每次打开都复位「已复制」的反馈：上一次的绿色对勾不该出现在这一次。 */
watch(() => props.open, (open) => {
  if (!open) {
    copied.value = false
    copyFailed.value = false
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
    <Transition name="doc-share-fade">
      <div v-if="open" class="doc-share-overlay" @click.self="close">
        <section
          class="doc-share-modal"
          role="dialog"
          aria-modal="true"
          :aria-label="t('document.shareTitle')"
        >
          <header class="doc-share-head">
            <div class="doc-share-head-text">
              <h3>{{ t('document.shareTitle') }}</h3>
              <p v-if="title" class="doc-share-subtitle" :title="title">{{ title }}</p>
            </div>
            <button type="button" class="doc-share-close" :aria-label="t('common.close')" @click="close">
              ×
            </button>
          </header>

          <div class="doc-share-body">
            <!-- 推送中：文档源码已经发出去了，这里给一个明确的「在做什么」 -->
            <p v-if="loading" class="doc-share-hint">
              <span class="doc-share-spinner" aria-hidden="true" />
              {{ t('document.sharePublishing') }}
            </p>

            <template v-else-if="error">
              <p class="doc-share-error">{{ t('document.shareFailed', { message: error }) }}</p>
              <p class="doc-share-hint doc-share-hint-weak">{{ t('document.shareFailedHint') }}</p>
            </template>

            <template v-else-if="ready">
              <p class="doc-share-desc">
                {{ created ? t('document.shareReadyNew') : t('document.shareReadyUpdated') }}
              </p>
              <div class="doc-share-url-row">
                <span class="doc-share-url" :title="url">{{ url }}</span>
                <button
                  type="button"
                  class="doc-share-copy"
                  :aria-label="copyLabel"
                  @click="copyUrl"
                >
                  {{ copyLabel }}
                </button>
              </div>
              <p class="doc-share-hint doc-share-hint-weak">
                {{ t('document.shareSyncHint') }}
              </p>

              <!--
                访问权限：所有人可访问（默认）/ 设置密码。
                放在链接提示语与底部按钮之间 —— 用户看完「这条链接是什么」之后，
                紧接着回答的自然是「谁能打开它」。
              -->
              <fieldset class="doc-share-access" :disabled="accessSaving">
                <legend class="doc-share-access-title">{{ t('document.shareAccessTitle') }}</legend>
                <label class="doc-share-radio">
                  <input
                    type="radio"
                    name="doc-share-access"
                    value="public"
                    :checked="accessMode === 'public'"
                    @change="pickAccessMode('public')"
                  >
                  <span class="doc-share-radio-text">
                    <span class="doc-share-radio-label">{{ t('document.shareAccessPublic') }}</span>
                    <span class="doc-share-radio-desc">{{ t('document.shareAccessPublicDesc') }}</span>
                  </span>
                </label>
                <label class="doc-share-radio">
                  <input
                    type="radio"
                    name="doc-share-access"
                    value="password"
                    :checked="accessMode === 'password'"
                    @change="pickAccessMode('password')"
                  >
                  <span class="doc-share-radio-text">
                    <span class="doc-share-radio-label">{{ t('document.shareAccessPassword') }}</span>
                    <span class="doc-share-radio-desc">{{ t('document.shareAccessPasswordDesc') }}</span>
                  </span>
                </label>

                <!-- 选中「设置密码」后才出现密码框；空密码时按钮禁用，接口也会拒 -->
                <div v-if="accessMode === 'password'" class="doc-share-password-row">
                  <input
                    ref="accessInputRef"
                    v-model="accessPassword"
                    class="doc-share-password"
                    type="text"
                    autocomplete="off"
                    spellcheck="false"
                    :placeholder="t('document.shareAccessPasswordPlaceholder')"
                    @keydown.enter.prevent="submitAccess"
                  >
                  <!--
                    回显来源说明：输入框里的内容是**本机记着的那串密码**（服务端存的是不可逆
                    哈希，回不出来）。说不清它的来历，用户会分不清「这是已保存的密码」还是
                    「我自己刚才打了一半的内容」；而本机没记 / 记的不是当前的 / 存不住密文
                    这三种情况，更要明说，否则空框看起来像「我设的密码丢了」。
                  -->
                  <p v-if="accessRecallNote" class="doc-share-password-note">
                    {{ accessRecallNote }}
                  </p>
                </div>

                <div class="doc-share-access-foot">
                  <p v-if="accessError" class="doc-share-access-error">{{ accessError }}</p>
                  <p v-else-if="accessIsSetPassword" class="doc-share-access-status">
                    {{ t('document.shareAccessCurrentPassword') }}
                  </p>
                  <p v-else class="doc-share-access-status">
                    {{ t('document.shareAccessCurrentPublic') }}
                  </p>
                  <button
                    type="button"
                    class="doc-share-access-save"
                    :disabled="!accessSavable"
                    @click="submitAccess"
                  >
                    {{ accessSaving ? t('document.shareAccessSaving') : t('document.shareAccessSave') }}
                  </button>
                </div>
              </fieldset>
              <!--
                云端标题与本地标题不一致时（超过服务端 255 字列宽被截断）单独摊出来：
                截断在接口侧是静默的，界面上不显示，用户只会觉得落地页的标题少了一截。
              -->
              <p v-if="cloudTitleDiffers" class="doc-share-hint doc-share-hint-weak">
                {{ t('document.shareCloudTitle', { title: cloudTitle }) }}
              </p>

              <!--
                正文里有本地图片时的处理结果。
                有图就显示（全部成功也显示），用户才能确认「图跟着上去了」；有问题的
                那几条用警示色逐条列出来 —— 图片上传失败时分享本身仍然是成功的，
                不在这里说清楚，用户只能等别人告诉他链接里的图打不开。
              -->
              <div v-if="hasImages" class="doc-share-images" :class="{ 'is-warning': hasImageIssues }">
                <p class="doc-share-images-title">
                  {{ t('document.shareImagesTitle', { total: images.total }) }}
                </p>
                <p class="doc-share-images-summary">{{ imageSummary }}</p>
                <ul v-if="hasImageIssues" class="doc-share-images-list">
                  <li v-for="issue in imageIssues" :key="issue.name">
                    <span class="doc-share-images-name">{{ issue.name }}</span>
                    <span class="doc-share-images-reason">{{ issue.reason }}</span>
                  </li>
                </ul>
                <p v-if="hasImageIssues" class="doc-share-images-tip">
                  {{ t('document.shareImageRetryHint') }}
                </p>
              </div>
            </template>
          </div>

          <footer class="doc-share-actions">
            <button v-if="error" type="button" class="doc-share-ghost" @click="emit('retry', false)">
              {{ t('document.shareRetry') }}
            </button>
            <button v-if="error" type="button" class="doc-share-ghost" @click="emit('retry', true)">
              {{ t('document.shareRetryNew') }}
            </button>
            <button v-if="ready" type="button" class="doc-share-ghost" @click="openUrl">
              {{ t('document.shareOpen') }}
            </button>
            <button type="button" class="doc-share-primary" :disabled="loading" @click="close">
              {{ t('common.close') }}
            </button>
          </footer>
        </section>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.doc-share-overlay {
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

.doc-share-overlay * {
  box-sizing: border-box;
  -webkit-app-region: no-drag;
}

.doc-share-modal {
  display: flex;
  flex-direction: column;
  width: min(560px, calc(100vw - 4rem));
  max-height: min(560px, calc(100vh - 4rem));
  overflow: hidden;
  border: 1px solid rgba(184, 149, 106, 0.24);
  border-radius: var(--radius-xl);
  background:
    linear-gradient(145deg, rgba(255, 253, 249, 0.98), rgba(248, 240, 230, 0.94)),
    var(--surface);
  box-shadow: var(--shadow-float), 0 30px 90px rgba(65, 50, 35, 0.26);
}

.doc-share-head {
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

.doc-share-head-text {
  min-width: 0;
}

.doc-share-head h3 {
  margin: 0;
  color: var(--text-heading);
  font-family: var(--font-ui);
  font-size: var(--text-xl);
  font-weight: 850;
}

.doc-share-subtitle {
  margin: 0.3rem 0 0;
  overflow: hidden;
  color: var(--text-muted);
  font-size: 13px;
  font-weight: 700;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.doc-share-close {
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

.doc-share-close:hover {
  border-color: rgba(184, 149, 106, 0.18);
  background: rgba(184, 149, 106, 0.1);
  color: var(--text);
}

.doc-share-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 1.15rem 1.4rem 1.25rem;
}

.doc-share-desc {
  margin: 0 0 0.85rem;
  color: var(--text-secondary);
  font-size: 13.5px;
  font-weight: 700;
  line-height: 1.75;
}

/*
 * 链接行：长 id 链接必须能横向滚动而不是把弹窗撑破。
 * 输入框本体只读（编辑器里选中 / 复制更顺手），因此用 span + 独立的复制按钮。
 */
.doc-share-url-row {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  padding: 0.5rem 0.5rem 0.5rem 0.75rem;
  border: 1px solid rgba(184, 149, 106, 0.28);
  border-radius: 0.7rem;
  background: rgba(255, 255, 255, 0.72);
}

.doc-share-url {
  flex: 1;
  min-width: 0;
  overflow-x: auto;
  color: var(--text);
  font-family: var(--font-mono);
  font-size: 12.5px;
  font-weight: 600;
  white-space: nowrap;
}

.doc-share-copy {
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

.doc-share-copy:hover {
  background: rgba(184, 149, 106, 0.22);
}

.doc-share-hint {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  margin: 0.7rem 0 0;
  color: var(--text-secondary);
  font-size: 13px;
  font-weight: 700;
}

/* 弱化的说明行：与关键信息（链接）拉开层级，不与错误提示同色 */
.doc-share-hint-weak {
  color: var(--text-faint);
  font-weight: 600;
}

/*
 * 访问权限一组。
 * 用 fieldset 而不是普通 div：radio 天然是「一组互斥选项」，语义上就该用 fieldset + legend，
 * 顺便拿到「整组一起禁用」的能力（提交期间 :disabled 会连带禁用两个 radio）。
 */
.doc-share-access {
  margin: 0.9rem 0 0;
  padding: 0.75rem 0.85rem 0.8rem;
  border: 1px solid rgba(184, 149, 106, 0.22);
  border-radius: 0.7rem;
  background: rgba(255, 255, 255, 0.5);
}

.doc-share-access[disabled] {
  opacity: 0.72;
}

.doc-share-access-title {
  padding: 0 0.35rem;
  color: var(--text-faint);
  font-size: var(--text-2xs);
  font-weight: 800;
  letter-spacing: 0.12em;
  text-transform: uppercase;
}

.doc-share-radio {
  display: flex;
  align-items: flex-start;
  gap: 0.5rem;
  margin-top: 0.55rem;
  cursor: pointer;
}

.doc-share-access[disabled] .doc-share-radio {
  cursor: default;
}

/* radio 本体：全局只对 input 做过字体设置，这里给足尺寸与主题色 */
.doc-share-radio input[type='radio'] {
  flex: 0 0 auto;
  width: 1rem;
  height: 1rem;
  margin: 0.15rem 0 0;
  accent-color: var(--primary);
  cursor: inherit;
}

.doc-share-radio-text {
  display: flex;
  flex-direction: column;
  gap: 0.1rem;
  min-width: 0;
}

.doc-share-radio-label {
  color: var(--text);
  font-size: 13px;
  font-weight: 800;
  line-height: 1.5;
}

/* 副说明：解释这一档的后果，比选项本身弱一档 */
.doc-share-radio-desc {
  color: var(--text-faint);
  font-size: 12px;
  font-weight: 600;
  line-height: 1.5;
}

.doc-share-password-row {
  margin: 0.6rem 0 0 1.5rem;
}

.doc-share-password {
  width: 100%;
  min-height: 2.05rem;
  padding: 0 0.7rem;
  border: 1px solid rgba(184, 149, 106, 0.3);
  border-radius: 0.5rem;
  background: rgba(255, 255, 255, 0.82);
  color: var(--text);
  font-family: var(--font-mono);
  font-size: 13px;
  font-weight: 600;
}

.doc-share-password:focus,
.doc-share-password:focus-visible {
  border-color: rgba(184, 149, 106, 0.5);
  box-shadow: var(--shadow-inset-sm), 0 0 0 2px var(--primary-ring);
}

/* 回显来源说明：比选项副说明更弱一档，只作注解，不与状态行抢注意力 */
.doc-share-password-note {
  margin: 0.4rem 0 0;
  color: var(--text-faint);
  font-size: 12px;
  font-weight: 600;
  line-height: 1.55;
}

.doc-share-access-foot {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
  margin-top: 0.7rem;
}

.doc-share-access-status {
  margin: 0;
  color: var(--text-faint);
  font-size: 12.5px;
  font-weight: 600;
}

.doc-share-access-error {
  margin: 0;
  flex: 1 1 100%;
  color: #8a3b2f;
  font-size: 12.5px;
  font-weight: 700;
  line-height: 1.6;
}

.doc-share-access-save {
  flex: 0 0 auto;
  min-height: 1.9rem;
  padding: 0 0.85rem;
  border: 1px solid rgba(154, 101, 48, 0.28);
  border-radius: 0.5rem;
  background: rgba(184, 149, 106, 0.12);
  color: var(--primary-hover);
  font-size: var(--text-xs);
  font-weight: 800;
}

.doc-share-access-save:hover:not(:disabled) {
  background: rgba(184, 149, 106, 0.22);
}

.doc-share-access-save:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

/*
 * 图片处理结果。
 * 全部成功时是安静的灰底（只是信息），有失败/跳过时切到警示色 —— 同一块区域、
 * 两种语气，用户一眼能分出「图都上去了」和「有几张没上去」。
 */
.doc-share-images {
  margin: 0.85rem 0 0;
  padding: 0.7rem 0.85rem;
  border: 1px solid rgba(184, 149, 106, 0.24);
  border-radius: 0.66rem;
  background: rgba(184, 149, 106, 0.07);
}

.doc-share-images.is-warning {
  border-color: rgba(199, 130, 60, 0.42);
  background: rgba(199, 130, 60, 0.1);
}

.doc-share-images-title {
  margin: 0;
  color: var(--text-secondary);
  font-size: 13px;
  font-weight: 800;
}

.doc-share-images-summary {
  margin: 0.28rem 0 0;
  color: var(--text-faint);
  font-size: 12.5px;
  font-weight: 600;
  line-height: 1.7;
}

.doc-share-images-list {
  margin: 0.5rem 0 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 0.3rem;
}

.doc-share-images-list li {
  display: flex;
  flex-wrap: wrap;
  gap: 0.4rem;
  font-size: 12.5px;
  line-height: 1.6;
}

.doc-share-images-name {
  flex: 0 1 auto;
  min-width: 0;
  overflow-wrap: anywhere;
  color: var(--text);
  font-family: var(--font-mono);
  font-weight: 700;
}

.doc-share-images-reason {
  flex: 1 1 auto;
  color: #8a5a2f;
  font-weight: 700;
}

.doc-share-images-tip {
  margin: 0.5rem 0 0;
  color: var(--text-faint);
  font-size: 12.5px;
  font-weight: 600;
  line-height: 1.7;
}

.doc-share-spinner {
  flex: 0 0 auto;
  width: 0.85rem;
  height: 0.85rem;
  border: 2px solid rgba(184, 149, 106, 0.32);
  border-top-color: var(--primary-hover);
  border-radius: 50%;
  animation: doc-share-spin 0.8s linear infinite;
}

@keyframes doc-share-spin {
  to {
    transform: rotate(360deg);
  }
}

.doc-share-error {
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

.doc-share-actions {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 0.55rem;
  padding: 0.9rem 1.4rem 1.1rem;
  border-top: 1px solid rgba(184, 149, 106, 0.16);
  background: rgba(255, 255, 255, 0.5);
}

.doc-share-ghost {
  min-height: 2.35rem;
  padding: 0 1rem;
  border: 1px solid rgba(184, 149, 106, 0.32);
  border-radius: 999px;
  background: transparent;
  color: var(--text-secondary);
  font-size: var(--text-sm);
  font-weight: 800;
}

.doc-share-ghost:hover {
  background: rgba(184, 149, 106, 0.14);
  color: var(--primary-hover);
}

.doc-share-primary {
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

.doc-share-primary:hover:not(:disabled) {
  background: linear-gradient(135deg, #e0af69, #aa793c);
}

.doc-share-primary:disabled {
  opacity: 0.6;
  cursor: default;
}

.doc-share-fade-enter-active,
.doc-share-fade-leave-active {
  transition: opacity 0.18s ease;
}

.doc-share-fade-enter-active .doc-share-modal,
.doc-share-fade-leave-active .doc-share-modal {
  transition: transform 0.2s var(--ease-out), opacity 0.18s ease;
}

.doc-share-fade-enter-from,
.doc-share-fade-leave-to {
  opacity: 0;
}

.doc-share-fade-enter-from .doc-share-modal,
.doc-share-fade-leave-to .doc-share-modal {
  opacity: 0;
  transform: translateY(10px) scale(0.985);
}

@media (max-width: 720px) {
  .doc-share-overlay {
    padding: 0.75rem;
  }

  .doc-share-modal {
    width: calc(100vw - 1.5rem);
    max-height: calc(100vh - 1.5rem);
  }
}
</style>
