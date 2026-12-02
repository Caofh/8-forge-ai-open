<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import LanguageSwitcher from '@/components/LanguageSwitcher.vue'
import DataBackupMenu from '@/components/DataBackupMenu.vue'
import AgentPanel from '@/components/agent/AgentPanel.vue'
import WorkflowPanel from '@/components/workflow/WorkflowPanel.vue'
import LowCodePanel from '@/components/lowcode/LowCodePanel.vue'
import GitTreePanel from '@/components/GitTreePanel.vue'
import DocumentPanel from '@/components/document/DocumentPanel.vue'
import RequirementPanel from '@/components/requirement/RequirementPanel.vue'
import ScreenshotOverlay from '@/components/screenshot/ScreenshotOverlay.vue'
import ScreenshotEditor from '@/components/screenshot/ScreenshotEditor.vue'
import PortalPage from '@/components/portal/PortalPage.vue'
// renderMd 落地页按需加载：/…/renderMd 之外完全不参与解析，见 components/renderMd/index.ts
import { RenderMdPage } from '@/components/renderMd'
import EnvironmentSoftwarePanel from '@/components/EnvironmentSoftwarePanel.vue'
import EnvDependencySetupModal from '@/components/EnvDependencySetupModal.vue'
import ToastHost from '@/components/common/ToastHost.vue'
import MusicLibraryPanel from '@/components/agent/MusicLibraryPanel.vue'
import AddMusicModal from '@/components/agent/AddMusicModal.vue'
import MusicEmptyPrompt from '@/components/agent/MusicEmptyPrompt.vue'
import brandLogoUrl from '@/assets/images/logo-128*128.png'
import { bridge } from '@/bridge'
import { isIpcAvailable } from '@/bridge/client'
import { useToast } from '@/composables/useToast'
import { useBackgroundMusic } from '@/composables/useBackgroundMusic'
import { loadPlatformCapabilities } from '@/composables/usePlatformCapabilities'
import { OPEN_DOCUMENT_EVENT } from '@/composables/useDocumentNavigation'
import { OPEN_AGENT_SESSION_EVENT } from '@/composables/useAgentSessionNavigation'
import type {
  AppSystemNotificationPermissionStatus,
  AppUpdateCheckResult,
  EnvDependencyCheckProgress,
} from '@shared/bridge/ipc'

const { t } = useI18n({ useScope: 'global' })
const { show: showToast } = useToast()

type AppSection = 'agent' | 'workflow' | 'lowcode' | 'gitTree' | 'document' | 'environmentSoftware' | 'requirement'
const UPDATE_POLL_INTERVAL_MS = 10 * 60 * 1000
const section = ref<AppSection>('agent')

/**
 * 全局背景音乐播放器：承载音频的 <audio> 挂在 App 根部（见模板里 .app-shell 内），
 * 整个窗口生命周期只创建一次。顶部 tab 切换（section 变化）只会卸载/重建模块组件，
 * 不会碰这个元素，因此音乐在切 tab 时不会被打断，播放状态也由单例统一维护。
 * 曲目列表循环 + 每次随机选曲的逻辑都在 useBackgroundMusic 单例里
 * （一曲播完由 handleMusicEnded 随机换下一首续播，而非 <audio loop> 原地重播）。
 *
 * 但「全局」只在**单个窗口**内成立：同一进程里「打开新窗口」多开的窗口是独立渲染进程，
 * 每个进程都会建自己的 `<audio>`，都播就会多路音乐叠加。因此背景音乐只由窗口 1 负责，
 * 窗口 2+ 既不渲染播放器、也不显示音乐按钮（见模板上的 v-if 与 loadWindowMeta）。
 */
const { currentMusicUrl, setMusicAudioEl, syncMusicState, handleMusicEnded, musicControlEnabled, setMusicControlEnabled, loadMusicLibrary } =
  useBackgroundMusic()
const agentBusy = ref(false)
const gitTreeProjects = ref<import('@shared/agents/types').GitTreeProjectSummary[]>([])
/** git-tree 左侧项目列表使用的项目分组：与 agent 模块共用同一份 workspace.json 分组数据 */
const gitTreeGroups = ref<import('@shared/agents/types').ProjectGroup[]>([])
const parallelRequirementQueueRunning = ref(false)
const parallelPanelOpen = ref(false)
/** 智能 CR 阶段二「AI 审查」执行中：此时禁止切换主模块，避免 AgentPanel 卸载中断正在进行的审查。 */
const codeReviewExecuting = ref(false)
const currentPath = ref(window.location.pathname)
const appHeaderRef = ref<HTMLElement | null>(null)
const windowNumber = ref(1)
const isTempInstance = ref(false)

/** git-tree 独享实例：URL 带 forge_mode=git-tree-only，默认进入 git-tree 模块并隐藏其余模块 */
const isGitTreeOnlyMode = /[?&]forge_mode=git-tree-only/.test(window.location.search)
/** 文档独享实例：顶部 D 图标「打开独立文档窗口」拉起的进程，默认进入文档模块并隐藏其余模块 */
const isDocumentOnlyMode = /[?&]forge_mode=document-only/.test(window.location.search)
/**
 * 截图浮层：主进程用同一个渲染包拉起、整窗只画一张截图的 BrowserWindow。
 *
 * 它与上面两个「独享实例」不同：那两个是独立**进程**（有 temp 数据目录、要跑完整
 * 启动流程），而截图浮层只是主进程里多开的一个窗口。因此这里要短路掉**全部**
 * 启动期副作用——环境校验、更新检查、项目列表、背景音乐——否则按一次 ⌘⇧S
 * 会连带拉起一串与截图无关的请求（最明显的是背景音乐，会突然响一声）。
 */
const isScreenshotMode = /[?&]forge_mode=screenshot(&|$)/.test(window.location.search)
/**
 * 截图编辑器：与截图浮层同一套「独立窗口渲染单个功能」的模式，但它是**另一扇窗口**
 * （大画布 + 工具条，且必须抢焦点），见 electron/screenshot/editor.ts 文件头。
 *
 * 判断顺序很重要：`forge_mode=screenshot` 是它的前缀，因此编辑器必须先用更长的
 * 模式串匹配，否则 `screenshot-editor` 会被浮层那条正则命中、渲出错误的面板。
 */
const isScreenshotEditorMode = /[?&]forge_mode=screenshot-editor/.test(window.location.search)
/**
 * 截图窗口必须**主动**关掉背景音乐，而不是「不打开」。
 *
 * `musicControlEnabled` 在 composable 里的初值是 `true`，且 `loadWindowMeta`
 * （正常窗口里打开音乐的时机）在截图模式下会被整个跳过；若只依赖「跳过」，
 * 这里的初值就会让 <audio> 照常渲染并播放——按一次 ⌘⇧S 突然响一声音乐。
 * 因此这里直接置为 false，与是否调用 loadWindowMeta 解耦。
 */
if (isScreenshotMode || isScreenshotEditorMode) setMusicControlEnabled(false)
/** 任一「独享」实例：只跑单一模块，隐藏其余模块入口 */
const isSingleModuleMode = isGitTreeOnlyMode || isDocumentOnlyMode
const updateCheckResult = ref<AppUpdateCheckResult | null>(null)
const updateChecking = ref(false)
const updateDialogVisible = ref(false)
const updateInstalling = ref(false)
const updateProgress = ref(0)
const updateMessage = ref('')
const updateError = ref('')
const updateSuccess = ref('')
const updateRestartCountdown = ref(0)
const isWindowFullScreen = ref(false)
const closeConfirmVisible = ref(false)
const closeConfirmClosing = ref(false)
const notificationPermissionDialogVisible = ref(false)
const notificationPermissionOpening = ref(false)
const notificationPermissionStatus = ref<AppSystemNotificationPermissionStatus>('default')
/** 是否运行在 Electron 运行时（渲染进程可通过 IPC 访问主进程）。 */
const isElectronRuntime = /Electron/i.test(navigator.userAgent) && isIpcAvailable()
/**
 * 是否运行在 Windows 的 Electron 运行时。
 *
 * 这里用 `navigator.platform` 而不是等主进程的能力快照，是因为下面
 * `shouldCheckStartupEnvDependencies` / `envDependencyChecking` 必须在**首帧之前**
 * 就有确定值（否则会先闪一层启动蒙层再消失）。能力快照是异步的，赶不上首帧。
 *
 * 注意：这里只用在「不需要异步信息就能判断」的场景；具体某项功能支不支持，
 * 一律走 `usePlatformCapabilities()`（主进程是唯一出处）。
 */
const isWindowsElectron = isElectronRuntime && /win/i.test(navigator.platform)
const envDependencyMissing = ref(false)
/**
 * 是否需要做启动环境校验（Node.js / NVM / Python3）。
 * git-tree 独享实例（点击「打开独立git-tree窗口」拉起的临时进程）只跑 git-tree 模块，
 * 不依赖 nvm / node / python3 环境，因此跳过校验，避免多余的启动蒙层与依赖弹窗。
 * 文档独享实例同理：只写文档 + 调模型，不需要本地开发环境。
 *
 * Windows 也跳过：这套校验与「一键安装」都是 macOS 专有实现（zsh + Homebrew +
 * 安装脚本），Windows 上必然判定为「缺失」，而安装按钮又装不了 —— 会变成一个
 * 关不掉、也解决不了的启动阻塞。因此 Windows 直接不校验。
 */
const shouldCheckStartupEnvDependencies = isElectronRuntime && !isSingleModuleMode && !isWindowsElectron
/** 启动时依赖检测是否进行中：先覆盖全屏模糊蒙层，检测完成后才取消，避免暴露系统内容。 */
const envDependencyChecking = ref(shouldCheckStartupEnvDependencies)
/** 启动蒙层展示的当前校验进度（文案 + 百分比），由主进程实时推送。 */
const envDependencyProgress = ref<EnvDependencyCheckProgress>({ text: '正在进行环境校验…', percent: 0 })
/** 注册用系统通知是否已投递（每次运行最多一次，避免重复打扰用户）。 */
let systemNotificationPrimed = false
let updatePollTimer: ReturnType<typeof setInterval> | null = null
let updateRestartTimer: ReturnType<typeof setInterval> | null = null
let notifiedUpdateVersion = ''
const SYSTEM_NOTIFICATION_DEBUG = true

function logSystemNotificationDebug(...args: unknown[]) {
  if (!SYSTEM_NOTIFICATION_DEBUG) return
  console.warn('[system-notification]', ...args)
}
const isLocalDev = import.meta.env.DEV
const isMacElectron = isElectronRuntime && navigator.platform.toLowerCase().includes('mac')
const isPortalRoute = computed(() => {
  const normalizedPath = currentPath.value.replace(/\/+$/, '')
  return normalizedPath === '/introduction'
    || normalizedPath === '/8-forge-ai/introduction'
    || normalizedPath.endsWith('/introduction')
})
/**
 * renderMd 落地页：URL 以 `renderMd` 结尾时接管整个窗口，渲染传入的 markdown
 * （`?id=` 按 id 取线上文档，另支持 `?markdown=` / `?source=`，
 * 见 `components/renderMd/RenderMdPage.vue`）。
 *
 * 与 `isPortalRoute` 同一套判定方式（本项目没有路由表，只看 pathname），
 * 因此 `/renderMd`、`/8-forge-ai/renderMd`、任意子路径下的 `…/renderMd` 都能命中，
 * 静态部署不需要额外的 history fallback。
 */
const isRenderMdRoute = computed(() => {
  const normalizedPath = currentPath.value.replace(/\/+$/, '')
  return normalizedPath.endsWith('/renderMd')
})
/** 整窗接管的「全屏页」路由：门户页与 renderMd 落地页，二者共用退出逻辑。 */
const isFullPageRoute = computed(() => isPortalRoute.value || isRenderMdRoute.value)
/**
 * 是否有可用更新。
 *
 * Windows 上先恒为 false：现有发布链路（`update-info-latest.json` 里的 dmg 地址 +
 * `curl | bash` 安装脚本）只覆盖 macOS，Windows 的 NSIS 包还没有对应的更新描述。
 * 露出一个点了必然失败的「立即更新」比不露更糟，因此这里直接关掉。
 * 后续补上 Windows 更新源时，把 `!isWindowsElectron` 去掉即可。
 */
const updateAvailable = computed(
  () => Boolean(updateCheckResult.value?.hasUpdate) && !isWindowsElectron,
)

const unsubscribeUpdateInstallProgress = isElectronRuntime
  ? bridge.app.onUpdateInstallProgress((progress) => {
    // console.log('progress', progress)
    if (progress.message) updateMessage.value = progress.message
    if (progress.percent !== undefined) {
      updateProgress.value = Math.max(updateProgress.value, progress.percent)
    }
  })
  : null

const unsubscribeSystemNotification = isElectronRuntime
  ? bridge.app.onSystemNotificationClicked((payload) => {
    openSystemNotificationTarget(payload.target)
  })
  : null

/**
 * 通知权限引导弹窗的触发点：只有主进程在「真的要推送系统通知」时才回推该事件。
 * 渲染层不再在启动时主动检查 / 弹窗，权限判断统一收敛在主进程通知接口内。
 */
const unsubscribeSystemNotificationPermissionRequired = isElectronRuntime
  ? bridge.app.onSystemNotificationPermissionRequired(() => {
    showNotificationPermissionDialog()
  })
  : null

const unsubscribeWindowFullScreenChanged = isElectronRuntime
  ? bridge.app.onWindowFullScreenChanged((payload) => {
    isWindowFullScreen.value = payload.isFullScreen
  })
  : null

const unsubscribeCloseWithAgentBusyConfirm = isElectronRuntime
  ? bridge.app.onConfirmCloseWithAgentBusy(() => {
    closeConfirmClosing.value = false
    closeConfirmVisible.value = true
  })
  : null

/** 环境校验进度推送：让启动蒙层实时展示「正在进行环境校验：xxx 环境校验中…」。 */
const unsubscribeEnvDependencyCheckProgress = isElectronRuntime
  ? bridge.app.onEnvDependencyCheckProgress((payload) => {
    envDependencyProgress.value = payload
  })
  : null

function leavePortalRoute() {
  if (!isFullPageRoute.value) return
  // 从 renderMd 退出时先清掉 hash：它指向正文小节，带回工作台会变成无效锚点。
  window.history.pushState({}, '', '/')
  syncCurrentPath()
}

const disabledWhileBusyTitle = computed(() => agentBusy.value ? '模型进行中，此功能不可用' : '')
const disabledWhileParallelPanelTitle = computed(() => parallelPanelOpen.value ? '多需求隔离串行面板打开中，此功能不可用' : '')
const disabledWhileCodeReviewTitle = computed(() => codeReviewExecuting.value ? 'AI 审查进行中，此功能不可用' : '')
const workflowDisabled = computed(() => agentBusy.value || parallelPanelOpen.value || codeReviewExecuting.value)
const refreshDisabled = computed(() => agentBusy.value || parallelPanelOpen.value || codeReviewExecuting.value)
/** 模块切换/刷新被禁用时的统一提示文案（按优先级取第一个生效原因）。 */
const modulesDisabledTitle = computed(
  () => disabledWhileBusyTitle.value
    || disabledWhileCodeReviewTitle.value
    || disabledWhileParallelPanelTitle.value
    || '',
)

function openSystemNotificationTarget(target: 'agent' | 'update') {
  leavePortalRoute()
  if (target === 'agent') {
    section.value = 'agent'
    return
  }
  openUpdateDialog()
}

async function loadGitTreeProjects() {
  if (!isElectronRuntime) return

  console.log('[git-tree] loadGitTreeProjects')
  const projects = await bridge.agent.listGitTreeProjects().catch(() => [])
  console.log('[git-tree] projects', projects)
  gitTreeProjects.value = projects.map((project) => ({
    projectId: project.projectId,
    name: project.name,
    rootPath: project.rootPath,
    isRepo: project.isRepo,
    currentBranch: project.currentBranch,
    aheadCount: project.aheadCount,
    hasChanges: project.hasChanges,
    groupId: project.groupId,
  }))
  // 分组与项目同源（同一份 workspace.json），确保 git-tree 左侧列表与 agent 模块的分组一一对应。
  await loadGitTreeGroups()
}

/** 读取项目分组；失败时保持上一次结果，避免分组标题闪没。 */
async function loadGitTreeGroups() {
  if (!isElectronRuntime) return
  const groups = await bridge.agent.listProjectGroups().catch(() => null)
  if (groups) gitTreeGroups.value = groups
}

function openGitTreeSection() {
  if (workflowDisabled.value) return
  section.value = 'gitTree'
  void loadGitTreeProjects()
}

/**
 * 切到「AI 低代码」模块。
 *
 * 与其它模块一致：先退出全页路由（renderMd 等），再切 section，
 * 并复用同一个「模型进行中不可切换」的禁用判断。
 */
function openLowCodeSection() {
  if (workflowDisabled.value) return
  leavePortalRoute()
  section.value = 'lowcode'
}

/**
 * 切到「文档-写作」模块。
 *
 * 只负责切模块：具体要打开哪篇文档由 DocumentPanel 自己从挂起目标里消费
 * （见 useDocumentNavigation），这样即使文档面板尚未挂载也不会丢目标。
 */
function openDocumentSection() {
  if (workflowDisabled.value) return
  leavePortalRoute()
  section.value = 'document'
}

/**
 * 切到「需求管理」模块。
 *
 * 与文档模块同理：只负责切模块，需要打开哪条需求由面板自己决定
 * （它按「最近更新」自动选中第一条）。需求数据是应用级共享库，不受当前项目影响，
 * 因此这里不做任何项目上下文准备。
 */
function openRequirementSection() {
  if (workflowDisabled.value) return
  leavePortalRoute()
  section.value = 'requirement'
}

/**
 * 「资源中心」下拉分组：把 Git-tree / 环境-软件 / 文档-写作 三个本地资产类模块
 * 收进一个可下拉的入口，顶栏只留一个按钮 + 当前模块 tag。
 *
 * 注意：这里只改变**入口形态**，不影响各模块自身的 section 值与渲染逻辑
 * （section === 'gitTree' / 'environmentSoftware' / 'document' 全部照旧），
 * 因此独享实例模式（forge_mode）、跨模块跳转、刷新按钮等既有链路都不受影响。
 */
type ResourceCenterKey = 'gitTree' | 'environmentSoftware' | 'document' | 'requirement'

interface ResourceCenterItem {
  key: ResourceCenterKey
  label: string
  desc: string
  active: boolean
  disabled: boolean
}

const resourceCenterOpen = ref(false)
const resourceCenterRef = ref<HTMLElement | null>(null)

/** 组内可选项：与原来三个独立 tab 的显隐条件保持一致，只是换成了菜单项。 */
const resourceCenterItems = computed<ResourceCenterItem[]>(() => {
  const items: ResourceCenterItem[] = []
  /*
   * 需求管理页面：它管理的是「开发过程中的独立需求」，
   * 跨项目、跨会话，与上面两个一样属于开发过程类资产，因此入口形态与开关条件保持一致。
   * 用 !isSingleModuleMode：git-tree 独享实例只跑 git 面板、文档独享实例只跑文档，
   * 两个独立实例里都不该出现需求入口（它们各有自己的一份临时数据目录）。
   */
  if (!isSingleModuleMode) {
    items.push({
      key: 'requirement',
      label: t('nav.requirement'),
      desc: t('nav.resourceCenterRequirementDesc'),
      active: section.value === 'requirement',
      disabled: workflowDisabled.value,
    })
  }
  if (!isDocumentOnlyMode) {
    items.push({
      key: 'gitTree',
      label: 'Git-tree',
      desc: t('nav.resourceCenterGitTreeDesc'),
      active: section.value === 'gitTree',
      disabled: workflowDisabled.value,
    })
  }
  if (!isSingleModuleMode && !isWindowsElectron) {
    items.push({
      key: 'environmentSoftware',
      label: t('nav.environmentSoftware'),
      desc: t('nav.resourceCenterEnvironmentDesc'),
      active: section.value === 'environmentSoftware',
      disabled: workflowDisabled.value,
    })
  }
  if (!isGitTreeOnlyMode) {
    items.push({
      key: 'document',
      label: t('nav.documentWriting'),
      desc: t('nav.resourceCenterDocumentDesc'),
      active: section.value === 'document',
      disabled: workflowDisabled.value,
    })
  }
  return items
})

/** 当前落在组内哪个模块：决定按钮后面那枚 tag 的文案（不在组内时为 null）。 */
const activeResourceItem = computed(
  () => resourceCenterItems.value.find((item) => item.active) ?? null,
)

/**
 * tag 收起时的过渡文案：宽度做 0→自然宽缓动期间 tag 仍在 DOM 里，
 * 若此时文案立刻变成空串，会出现「宽度还在缩、字已经消失」的跳变。
 * 这里记住最后一次进入过的模块名，只在兜底时使用（默认取组内第一项）。
 */
const resourceCenterTagFallback = ref(
  resourceCenterItems.value[0]?.label ?? t('nav.resourceCenter'),
)
watch(activeResourceItem, (item) => {
  if (item) resourceCenterTagFallback.value = item.label
})
const resourceCenterTagLabel = computed(
  () => activeResourceItem.value?.label ?? resourceCenterTagFallback.value,
)

/*
 * 组内换模块时 tag 文案会变（Git-tree / 环境-软件 / 文档-写作 宽度各不相同）。
 * 上一版只做了 `grid-template-columns: 0fr → 1fr`，只能覆盖「无 tag → 有 tag」；
 * 组内切换时是 `1fr → 1fr`，计算值没变，浏览器不插值，宽度仍然是瞬间跳变。
 *
 * 现在改成显式像素宽补间（宽度加在 tag 容器上，pill 始终自然宽）：
 *   1. 文案变化的那一帧（watch 默认 flush: 'pre'，DOM 还是旧文案）读旧宽；
 *   2. 立刻把容器宽度钉在旧宽上 —— 否则 Vue 把新文案 patch 进来时，
 *      宽度已经按新文案重算过了，过渡起点的信息就丢了；
 *   3. nextTick 里临时释放一次宽度量出「新文案的自然宽」，再立刻恢复旧宽。
 *      这几步都在同一个微任务里，浏览器还没绘制，所以看不到任何闪动；
 *   4. 下一帧写入新宽，由 CSS transition 补间；
 *   5. transitionend（另有超时兜底）后解除内联宽，回到 auto。
 *
 * 宽度加在容器而不是 pill 上，是为了让 pill 保持自然宽、由容器裁切逐步揭示：
 * 若压 pill 的宽度，变宽过程中文字会被自己的 text-overflow 切成「文档-…」。
 */
const resourceTagRef = ref<HTMLElement | null>(null)

function readResourceTagWidth(): number {
  const el = resourceTagRef.value
  if (!el) return 0
  return Math.round(el.getBoundingClientRect().width * 100) / 100
}

/** 内联 width 覆盖类上的 width: 0 / auto，用来在过渡期钉住中间宽度。 */
function freezeResourceTagWidth(px: number) {
  const el = resourceTagRef.value
  if (el) el.style.width = `${px}px`
}

/** 解除内联宽，交回类上的 auto / 0。 */
function releaseResourceTagWidth() {
  const el = resourceTagRef.value
  if (el) el.style.width = ''
}

let resourceTagRaf = 0

function cancelResourceTagRaf() {
  if (resourceTagRaf) {
    cancelAnimationFrame(resourceTagRaf)
    resourceTagRaf = 0
  }
}

/**
 * 用「当前模块 + tag 文案」作为触发键：进组、出组、组内换模块都会命中。
 * 文案单独参与是因为出组时 activeResourceItem 变 null、但文案保留上一个模块名。
 */
const resourceTagSignature = computed(
  () => `${activeResourceItem.value?.key ?? ''}\u0000${resourceCenterTagLabel.value}`,
)

async function syncResourceTagWidth() {
  const el = resourceTagRef.value
  if (!el) return

  cancelResourceTagRaf()
  clearTimeout(resourceTagSettleTimer)

  const inGroupAfter = !!activeResourceItem.value
  const from = readResourceTagWidth()

  // 先把旧宽钉住：紧接着 Vue 就会把新文案 patch 进 DOM。
  freezeResourceTagWidth(from)

  await nextTick()

  if (!inGroupAfter) {
    // 出组：宽度补间到 0（pill 文案仍保留兜底模块名，由容器裁掉）。
    resourceTagRaf = requestAnimationFrame(() => {
      resourceTagRaf = 0
      freezeResourceTagWidth(0)
      scheduleResourceTagSettle()
    })
    return
  }

  // 临时放开内联宽，量出新文案的自然宽；量完立刻恢复，浏览器还没绘制，
  // 所以这一步不会闪。放开瞬间如果元素刚好被 display:none 之类藏起来，
  // 量到 0 就按「量不到」处理。
  releaseResourceTagWidth()
  const to = readResourceTagWidth()
  freezeResourceTagWidth(from)

  if (to <= 0) {
    releaseResourceTagWidth()
    return
  }

  // 新旧宽度相同（两段文案刚好等宽）不会有 width 过渡，也就不会有
  // transitionend；此时直接落回 auto，否则会被这枚内联宽长期钉住。
  if (Math.abs(to - from) < 0.5) {
    releaseResourceTagWidth()
    return
  }

  resourceTagRaf = requestAnimationFrame(() => {
    resourceTagRaf = 0
    freezeResourceTagWidth(to)
    scheduleResourceTagSettle()
  })
}

/**
 * 兜底解除内联宽：transitionend 在「窗口切后台」「被 reduce-motion 关掉过渡」
 * 等情况下可能不触发，留一个略长于过渡时长的定时器。
 */
let resourceTagSettleTimer: ReturnType<typeof setTimeout> | undefined

function scheduleResourceTagSettle() {
  clearTimeout(resourceTagSettleTimer)
  resourceTagSettleTimer = setTimeout(releaseResourceTagWidth, 380)
}

watch(resourceTagSignature, syncResourceTagWidth)

/** 补间结束后解除内联宽，回到内容自然宽。 */
function handleResourceTagTransitionEnd(event: TransitionEvent) {
  if (event.target !== resourceTagRef.value) return
  if (event.propertyName !== 'width') return
  clearTimeout(resourceTagSettleTimer)
  releaseResourceTagWidth()
}

onBeforeUnmount(() => {
  cancelResourceTagRaf()
  clearTimeout(resourceTagSettleTimer)
})

/** 组内还有可选项时才渲染下拉入口（独享实例下可能只剩 1 个）。 */
const resourceCenterVisible = computed(() => resourceCenterItems.value.length > 0)

/** 整个分组入口是否禁用：组内全部不可用时也禁用（与单个 tab 原来的禁用语义一致）。 */
const resourceCenterDisabled = computed(
  () => !resourceCenterItems.value.some((item) => !item.disabled),
)

function toggleResourceCenter() {
  if (resourceCenterDisabled.value) return
  resourceCenterOpen.value = !resourceCenterOpen.value
}

function selectResourceItem(item: ResourceCenterItem) {
  if (item.disabled) return
  resourceCenterOpen.value = false
  if (item.key === 'gitTree') {
    openGitTreeSection()
    return
  }
  if (item.key === 'document') {
    openDocumentSection()
    return
  }
  if (item.key === 'requirement') {
    openRequirementSection()
    return
  }
  leavePortalRoute()
  section.value = 'environmentSoftware'
}

function closeResourceCenter() {
  resourceCenterOpen.value = false
}

function handleResourceCenterDocumentClick(event: MouseEvent) {
  if (!resourceCenterOpen.value) return
  const target = event.target as Node | null
  if (resourceCenterRef.value && target && !resourceCenterRef.value.contains(target)) {
    closeResourceCenter()
  }
}

function handleResourceCenterKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape' && resourceCenterOpen.value) closeResourceCenter()
}

// 模型生成中 / 审查进行中时入口整体禁用，菜单若开着必须先收起，
// 否则会出现一个永远点不动、也停在那里的浮层。
watch(workflowDisabled, (disabled) => {
  if (disabled) closeResourceCenter()
})

function onOpenDocumentEvent() {
  openDocumentSection()
}

/**
 * 「需求管理里点了绑定会话」→ 切回 Ai-agent。
 *
 * 只负责切模块：具体打开哪条会话由 AgentPanel 消费挂起目标（见
 * useAgentSessionNavigation）。这里必须走 section 直接赋值而不是 openAgentSection，
 * 因为后者会被「工作流不可切换」的判断拦下 —— 用户只是要回来看一眼会话，
 * 那个拦截的本意是不打断进行中的任务，切回 Ai-agent 恰恰不会打断它。
 */
function onOpenAgentSessionEvent() {
  leavePortalRoute()
  section.value = 'agent'
}

async function syncSystemNotificationPermissionStatus() {
  if (isMacElectron) {
    const result = await bridge.app.getSystemNotificationPermission().catch(() => null)
    if (result?.status) {
      notificationPermissionStatus.value = result.status
      logSystemNotificationDebug('native permission status:', result)
      return notificationPermissionStatus.value
    }
  }

  notificationPermissionStatus.value = "Notification" in window
    ? window.Notification.permission
    : 'unsupported'
  return notificationPermissionStatus.value
}

async function openSystemNotificationSettings() {
  if (!isElectronRuntime || notificationPermissionOpening.value) return
  notificationPermissionOpening.value = true
  try {
    const result = await bridge.app.openSystemNotificationSettings()
    if (!result.opened) {
      showToast('无法自动打开通知设置，请在 macOS 系统设置 > 通知 中手动开启 8-forge-ai。', 'error')
      return
    }
    showToast('已打开 macOS 通知设置，请开启 8-forge-ai 的“允许通知”。', 'info', 7000)
  } catch (error) {
    showToast(`打开通知设置失败：${messageFromError(error)}`, 'error')
  } finally {
    notificationPermissionOpening.value = false
  }
}

/**
 * 投递一次「注册用」系统通知。
 *
 * macOS 只有在本 App 真正投递过至少一条通知后，才会把它注册进通知中心的应用列表；
 * 新电脑上从未推送过时，系统设置 → 通知里根本找不到 8-forge-ai，用户无法开启通知权限，
 * 弹窗上的「打开通知设置」也就等于扑空。因此展示通知权限弹窗时先直接调用一次推送 API，
 * 让 8-forge-ai 出现在系统通知列表里（主进程侧会跳过已注册的场景，不会重复打扰）。
 */
async function primeSystemNotificationOnce() {
  if (!isElectronRuntime || !isMacElectron || systemNotificationPrimed) return
  systemNotificationPrimed = true
  try {
    const result = await bridge.app.primeSystemNotification({
      title: t('common.appName'),
      body: t('agent.notificationPrimeBody'),
    })
    logSystemNotificationDebug('prime system notification:', result)
    if (result.primed) {
      // 注册用通知已投递：稍等系统写入 ncprefs，再刷新一次权限状态。
      await syncSystemNotificationPermissionStatus()
    }
  } catch (error) {
    logSystemNotificationDebug('prime system notification failed:', error)
  }
}

/**
 * 展示通知权限弹窗：弹窗出现前先投递一次注册用通知，保证系统通知列表里有本 App。
 *
 * 注意：本函数只应由主进程的「要推送通知但权限未开启」事件（
 * bridge:system-notification-permission-required）触发，不在应用启动时调用。
 */
function showNotificationPermissionDialog() {
  void primeSystemNotificationOnce()
  void syncSystemNotificationPermissionStatus()
  notificationPermissionDialogVisible.value = true
}

function closeNotificationPermissionDialog() {
  notificationPermissionDialogVisible.value = false
  void syncSystemNotificationPermissionStatus()
}

/**
 * 启动时校验项目所需的环境依赖（Node.js / NVM / Python3）。
 * 若存在缺失或版本不满足，则展示不可关闭的依赖安装弹窗。
 * 检测过程中先覆盖全屏模糊蒙层，检测完成后才取消，避免暴露系统内容。
 */
async function checkStartupEnvDependencies() {
  // git-tree / 文档独享实例跳过环境校验：不检测、不展示蒙层、不弹依赖安装窗。
  if (!shouldCheckStartupEnvDependencies) {
    envDependencyChecking.value = false
    envDependencyMissing.value = false
    return
  }
  try {
    const result = await bridge.app.checkEnvDependencies()
    envDependencyMissing.value = !result.ok
  } catch {
    // 依赖检测失败不阻塞启动，静默忽略。
    envDependencyMissing.value = false
  } finally {
    // 无论检测成功/失败，检测一旦完成都取消启动蒙层。
    envDependencyChecking.value = false
  }
}

/** 依赖安装完成后的「重启项目」：重新加载当前渲染页面。 */
function restartCurrentProject() {
  refreshCurrentPage()
}

async function openSystemNotificationSettingsFromDialog() {
  await openSystemNotificationSettings()
  notificationPermissionDialogVisible.value = false
}

/**
 * 推送系统通知：渲染层只做「窗口聚焦」这类与系统权限无关的前置判断，
 * 通知权限校验与权限引导弹窗统一由主进程通知接口（bridge:show-system-notification）负责。
 */
async function showSystemNotification(payload: Parameters<typeof bridge.app.showSystemNotification>[0]) {
  if (!isElectronRuntime) return false
  if (payload.onlyWhenUnfocused && document.hasFocus()) {
    logSystemNotificationDebug('skipped because window is focused:', payload.target)
    return false
  }
  const shown = await bridge.app.showSystemNotification(payload).catch(() => false)
  logSystemNotificationDebug('main notification result:', shown, payload.target)
  return shown
}

async function notifyUpdateAvailable(result: AppUpdateCheckResult) {
  if (!result.hasUpdate || notifiedUpdateVersion === result.latestVersion) return
  const shown = await showSystemNotification({
    title: t('agent.updateNotificationTitle'),
    body: `${t('agent.updateNotificationBody')} v${result.latestVersion}`,
    target: 'update',
  })
  if (shown) notifiedUpdateVersion = result.latestVersion
}

function installSystemNotificationDebugHook() {
  if (!import.meta.env.DEV) return
  const debugWindow = window as typeof window & { __testSystemNotification?: () => Promise<boolean> }
  debugWindow.__testSystemNotification = () => {
    return showSystemNotification({
      title: '8-forge-ai 通知测试',
      body: '如果看到这条，说明系统通知链路正常。',
      target: 'agent',
    })
  }
}

function uninstallSystemNotificationDebugHook() {
  const debugWindow = window as typeof window & { __testSystemNotification?: () => Promise<boolean> }
  delete debugWindow.__testSystemNotification
}

function notifyAgentReplyCompleted() {
  showSystemNotification({
    title: t('agent.agentReplyNotificationTitle'),
    body: t('agent.agentReplyNotificationBody'),
    target: 'agent',
    onlyWhenUnfocused: true,
  })
}

/** 同一会话 ask-me 系统通知的最小间隔（模型一轮里可能并发发起多个提问）。 */
const ASK_NOTIFY_MIN_INTERVAL_MS = 5000
const askNotifyLastAt = new Map<string, number>()

/**
 * ask-me 卡片弹出：任务没有跑完，模型停下来等用户决策。
 *
 * 链路与「回复完成」完全一致（同一个系统通知通道、同样只在窗口失焦时推送、
 * 点击都回到当前会话），只有文案不同 —— 必须让人一眼看出这是「等你做决定」，
 * 不是「已经做完了」。
 *
 * 不弹右上角 toast：那条提示由 AgentPanel 负责（它知道会话标题，也负责点击后
 * 把用户带到那个会话；现在它对「当前正在看的会话」同样会弹，不再做去重）。
 * App 这里只承担系统通知。
 */
function notifyAgentAskPending(sessionId = '') {
  /*
   * 同一会话短时间内只推一次：模型可能在一轮里并发发出两三个 ask-me 调用
   *（一次返回多个 tool_call），逐条推送会让通知中心连响几声。
   * 只按会话节流，不同会话同时提问仍然各推一条。
   */
  const now = Date.now()
  const last = askNotifyLastAt.get(sessionId)
  if (last !== undefined && now - last < ASK_NOTIFY_MIN_INTERVAL_MS) return
  askNotifyLastAt.set(sessionId, now)
  showSystemNotification({
    title: t('agent.agentAskNotificationTitle'),
    body: t('agent.agentAskNotificationBody'),
    target: 'agent',
    onlyWhenUnfocused: true,
  })
}

function syncCurrentPath() {
  currentPath.value = window.location.pathname
}

/**
 * 右上角提示条（toast）的纵向落点：压进顶栏（全局工具带）这条带子里。
 *
 * 过去它挂在顶栏下方 12px 处，而顶栏下方第一行正是各模块自己的操作按钮
 *（需求详情的「删除」实测在 89px 处、文档的「保存」、列表的「新建」等同理）
 * —— 提示条一出现就正好盖住用户下一步要点的那颗按钮。
 *
 * 现在改为「贴顶栏上沿往下排」：单条提示实测高 36~52px，顶栏高 67px，
 * 因此常规提示都完整落在顶栏带内，碰不到下面的内容区。
 * 代价是会被顶栏右侧的「备份 / 刷新 / 语言」临时盖住两三秒，而这几颗是
 * 全局低频入口，且提示条自带 × 可立即关掉 —— 比盖住模块主操作代价小。
 */
function syncToastPosition() {
  const header = appHeaderRef.value
  if (!header) return
  const { top } = header.getBoundingClientRect()
  document.documentElement.style.setProperty('--toast-top', `${Math.round(top) + 6}px`)
}

async function loadWindowMeta() {
  if (!isElectronRuntime) return
  const meta = await bridge.app.getWindowMeta().catch(() => null)
  if (typeof meta?.windowNumber === 'number' && meta.windowNumber > 0) {
    windowNumber.value = meta.windowNumber
  }
  // 背景音乐只由窗口 1 负责：窗口 2+ 不显示音乐按钮、不渲染播放器元素，
  // 否则多开窗口会各自播放同一份背景音乐（多路声音叠加）。
  // 截图浮层即使被算作「窗口 1」也必须关掉：它整窗只有一张截图，
  // 在这里放音乐等于按一次快捷键就突然响一声。
  setMusicControlEnabled(windowNumber.value === 1 && !isScreenshotMode && !isScreenshotEditorMode)
  // 启动时预热一次曲库：官方列表来自线上表、我的音乐来自本机 SQLite。
  // 放在这里（而不是等用户三击打开弹窗）是为了让首次单击就有真实曲目可播 ——
  // 否则第一次播放会先用内置的 8 首兜底，等线上列表回来后再跳一次索引。
  if (musicControlEnabled.value) void loadMusicLibrary()
  if (typeof meta?.isTempInstance === 'boolean') {
    isTempInstance.value = meta.isTempInstance
  }
  // 兜底：若 window meta 尚未返回 isTempInstance，可直接查询主进程。
  if (meta?.isTempInstance === undefined) {
    const temp = await bridge.app.isTempInstance().catch(() => false)
    isTempInstance.value = temp
  }
}

function isHeaderInteractiveTarget(target: EventTarget | null) {
  return target instanceof Element
    && Boolean(target.closest('button, a, input, select, textarea, [role="button"]'))
}

function sendWindowDragPoint(channel: 'bridge:window-drag-start' | 'bridge:window-drag-move', event: PointerEvent) {
  if (!isElectronRuntime) return
  if (!Number.isFinite(event.screenX) || !Number.isFinite(event.screenY)) return
  window.ipcRenderer.send(channel, {
    screenX: event.screenX,
    screenY: event.screenY,
  })
}

function stopHeaderWindowDrag() {
  window.removeEventListener('pointermove', handleHeaderWindowDragMove)
  window.removeEventListener('pointerup', stopHeaderWindowDrag)
  window.removeEventListener('pointercancel', stopHeaderWindowDrag)
  if (isElectronRuntime) window.ipcRenderer.send('bridge:window-drag-end')
}

function handleHeaderWindowDragMove(event: PointerEvent) {
  if (event.buttons !== 1) {
    stopHeaderWindowDrag()
    return
  }
  sendWindowDragPoint('bridge:window-drag-move', event)
}

function handleHeaderPointerDown(event: PointerEvent) {
  if (!isElectronRuntime) return
  // Windows：顶栏已有 `-webkit-app-region: drag`，由系统原生处理拖拽（并支持
  // Aero Snap / 双击最大化）。再叠一层 JS 拖拽会与系统拖拽互相抢，表现为窗口抖动，
  // 因此这里直接交给系统。
  if (isWindowsElectron) return
  if (event.button !== 0 || isHeaderInteractiveTarget(event.target)) return
  event.preventDefault()
  sendWindowDragPoint('bridge:window-drag-start', event)
  appHeaderRef.value?.setPointerCapture?.(event.pointerId)
  window.addEventListener('pointermove', handleHeaderWindowDragMove)
  window.addEventListener('pointerup', stopHeaderWindowDrag, { once: true })
  window.addEventListener('pointercancel', stopHeaderWindowDrag, { once: true })
}

function minimizeWindow() {
  if (!isElectronRuntime) return
  bridge.app.minimizeWindow().catch(() => {})
}

function toggleWindowFullScreen() {
  if (!isElectronRuntime) return
  // Windows：无边框窗口没有系统最大化按钮，用户习惯是「最大化 / 还原」，
  // 不是 macOS 那种「占满整屏且隐藏标题栏」的全屏。因此这里走最大化，
  // 图标与 tooltip 也随之切换（见模板里的 isWindowsElectron 分支）。
  if (isWindowsElectron) {
    bridge.app.toggleWindowMaximize().catch(() => {})
    return
  }
  bridge.app.toggleWindowFullScreen()
    .then((nextFullScreen) => {
      isWindowFullScreen.value = nextFullScreen
    })
    .catch(() => {})
}

function closeWindow() {
  if (!isElectronRuntime) return
  bridge.app.closeWindow().catch(() => {})
}

function cancelCloseWindow() {
  closeConfirmVisible.value = false
  closeConfirmClosing.value = false
}

function confirmCloseWindow() {
  if (!isElectronRuntime || closeConfirmClosing.value) return
  closeConfirmClosing.value = true
  bridge.app.forceCloseWindow().catch(() => {
    closeConfirmClosing.value = false
  })
}

function messageFromError(error: unknown) {
  if (error instanceof Error) return error.message
  return String(error || 'Unknown error')
}

function clearUpdateRestartTimer() {
  if (!updateRestartTimer) return
  clearInterval(updateRestartTimer)
  updateRestartTimer = null
}

function startUpdateRestartCountdown() {
  clearUpdateRestartTimer()
  showSystemNotification({
    title: t('agent.updateRestartNotificationTitle'),
    body: t('agent.updateRestartNotificationBody'),
    target: 'update',
  })
  updateRestartCountdown.value = 8
  updateRestartTimer = setInterval(() => {
    updateRestartCountdown.value -= 1
    if (updateRestartCountdown.value <= 0) {
      clearUpdateRestartTimer()
      void bridge.app.restartApp()
    }
  }, 1000)
}

async function checkAppUpdate(options: { openDialog?: boolean; silent?: boolean } = {}) {
  if (!isElectronRuntime) return null
  if (updateChecking.value) return updateCheckResult.value
  updateChecking.value = true
  if (!options.silent) {
    updateError.value = ''
    updateSuccess.value = ''
  }

  try {
    const result = await bridge.app.checkUpdate()
    updateCheckResult.value = result
    notifyUpdateAvailable(result)
    if (result.hasUpdate && options.openDialog) {
      updateMessage.value = ''
      updateProgress.value = 0
      updateDialogVisible.value = true
    }
    return result
  } catch (error) {
    if (!options.silent) {
      updateError.value = t('agent.updateCheckFailed', { message: messageFromError(error) })
      updateDialogVisible.value = true
    }
    return null
  } finally {
    updateChecking.value = false
  }
}

function openUpdateDialog() {
  if (updateCheckResult.value?.hasUpdate) {
    updateMessage.value = ''
    updateProgress.value = 0
    updateError.value = ''
    updateSuccess.value = ''
    updateDialogVisible.value = true
    return
  }
  void checkAppUpdate({ openDialog: true })
}

function refreshCurrentPage() {
  window.location.reload()
}

function resetWindowSize() {
  if (!isElectronRuntime) return
  // 只重置窗口尺寸，不动左右两侧面板：用户此后手动开关即可。
  bridge.app.resetWindowSize().catch((error) => {
    showToast(`重置窗口尺寸失败：${messageFromError(error)}`, 'error')
  })
}

/**
 * 打开新窗口：在当前主进程内新开一个 BrowserWindow（共用主进程，渲染进程独立）。
 */
async function openNewWindow() {
  if (!isElectronRuntime) return
  try {
    await bridge.app.openNewWindow()
  } catch (error) {
    showToast(`打开新窗口失败：${messageFromError(error)}`, 'error')
  }
}

/**
 * 多开（独立进程）：从主实例再拉起一个完全独立的 8-forge-ai 进程（临时实例）。
 * 打开的是“git-tree 独享”实例：默认进入 git-tree 模块，隐藏其余模块。
 * 每个临时实例使用独立临时数据目录，与主实例完全隔离，关闭时自动删除。
 */
async function openMultiInstance() {
  if (!isElectronRuntime) return
  try {
    const result = await bridge.app.openTempInstance({ gitTreeOnly: true })
    if (!result.ok) {
      showToast(`多开失败：${result.error || '未知错误'}`, 'error')
      return
    }
    showToast('已独立启动 git-tree 实例', 'info', 4000)
  } catch (error) {
    showToast(`多开失败：${messageFromError(error)}`, 'error')
  }
}

/**
 * 打开独立文档窗口：与 git-tree 同理拉起独立进程，
 * 但只跑文档模块，并复用主实例 agents/sql-DB 下的 documents.sqlite（两个窗口看到同一份文档）。
 */
async function openDocumentWindow() {
  if (!isElectronRuntime) return
  try {
    const result = await bridge.app.openTempInstance({ documentOnly: true })
    if (!result.ok) {
      showToast(`打开独立文档窗口失败：${result.error || '未知错误'}`, 'error')
      return
    }
    showToast('已独立启动文档窗口', 'info', 4000)
  } catch (error) {
    showToast(`打开独立文档窗口失败：${messageFromError(error)}`, 'error')
  }
}

async function installUpdate() {
  if (!isElectronRuntime) return
  if (updateInstalling.value) return
  updateInstalling.value = true
  updateError.value = ''
  updateSuccess.value = ''
  updateMessage.value = t('agent.updateInstalling')
  updateProgress.value = 1

  try {
    await bridge.app.installUpdate()
    updateProgress.value = 100
    updateMessage.value = t('agent.updateInstallFinished')
    updateSuccess.value = t('agent.updateInstallFinished')
    await checkAppUpdate({ silent: true })
    startUpdateRestartCountdown()
  } catch (error) {
    clearUpdateRestartTimer()
    updateRestartCountdown.value = 0
    updateMessage.value = ''
    updateProgress.value = Math.min(updateProgress.value, 95)
    updateError.value = t('agent.updateInstallFailed', { message: messageFromError(error) })
  } finally {
    updateInstalling.value = false
  }
}

let headerObserver: ResizeObserver | null = null

onMounted(() => {
  installSystemNotificationDebugHook()
  syncToastPosition()
  // 截图浮层 / 截图编辑器到此为止：它们整窗只有一张截图，不碰窗口元信息、不做环境校验、
  // 不查更新、不拉项目列表，也不起更新轮询定时器。
  if (isScreenshotMode || isScreenshotEditorMode) return
  void loadWindowMeta()
  // git-tree 独享实例：默认进入 git-tree 模块。
  if (isGitTreeOnlyMode) {
    section.value = 'gitTree'
    void loadGitTreeProjects()
  }
  // 文档独享实例：默认进入文档模块。
  if (isDocumentOnlyMode) {
    section.value = 'document'
  }
  if (isElectronRuntime) {
    // 平台能力快照（截图 / 划词翻译 / SourceTree / 自更新 等入口的显隐依据）。
    // 失败时不抛错，保持「全部不支持」的保守默认值。
    void loadPlatformCapabilities()
    // 通知权限不再在启动时校验 / 弹窗：等真正要推送通知时，由主进程回推事件再弹引导弹窗。
    void checkStartupEnvDependencies()
    void checkAppUpdate({ silent: true })
    void loadGitTreeProjects()
    updatePollTimer = setInterval(() => {
      void checkAppUpdate({ silent: true })
    }, UPDATE_POLL_INTERVAL_MS)
  }
  if (appHeaderRef.value) {
    headerObserver = new ResizeObserver(syncToastPosition)
    headerObserver.observe(appHeaderRef.value)
  }
  window.addEventListener('resize', syncToastPosition)
  window.addEventListener('popstate', syncCurrentPath)
  document.addEventListener('click', handleResourceCenterDocumentClick)
  document.addEventListener('keydown', handleResourceCenterKeydown)
  // 「沉淀技术文档」完成落库后，由 Ai-agent 侧发起跨模块跳转到文档模块。
  window.addEventListener(OPEN_DOCUMENT_EVENT, onOpenDocumentEvent)
  window.addEventListener(OPEN_AGENT_SESSION_EVENT, onOpenAgentSessionEvent)
})

watch(section, () => {
  requestAnimationFrame(syncToastPosition)
})

onBeforeUnmount(() => {
  uninstallSystemNotificationDebugHook()
  headerObserver?.disconnect()
  if (updatePollTimer) clearInterval(updatePollTimer)
  clearUpdateRestartTimer()
  unsubscribeUpdateInstallProgress?.()
  unsubscribeSystemNotification?.()
  unsubscribeSystemNotificationPermissionRequired?.()
  unsubscribeWindowFullScreenChanged?.()
  unsubscribeCloseWithAgentBusyConfirm?.()
  unsubscribeEnvDependencyCheckProgress?.()
  stopHeaderWindowDrag()
  window.removeEventListener('resize', syncToastPosition)
  window.removeEventListener('popstate', syncCurrentPath)
  document.removeEventListener('click', handleResourceCenterDocumentClick)
  document.removeEventListener('keydown', handleResourceCenterKeydown)
  window.removeEventListener(OPEN_DOCUMENT_EVENT, onOpenDocumentEvent)
  window.removeEventListener(OPEN_AGENT_SESSION_EVENT, onOpenAgentSessionEvent)
})
</script>

<template>
  <!--
    截图浮层优先级最高：它是同一个渲染包被主进程以 forge_mode=screenshot 拉起
    的独立窗口，必须整窗接管。放在最前面是为了连 PortalPage / RenderMdPage 的路由
    判定都跳过——浮层的 URL 上不会有那些路径，但显式短路比「碰巧不匹配」可靠。
  -->
  <ScreenshotOverlay v-if="isScreenshotMode" />
  <!-- 截图编辑器同理：另一扇窗口（大画布 + 工具条），同样整窗接管。 -->
  <ScreenshotEditor v-else-if="isScreenshotEditorMode" />
  <PortalPage v-else-if="isPortalRoute" />
  <RenderMdPage v-else-if="isRenderMdRoute" />
  <div v-else class="app-shell" :class="{ 'electron-mac': isMacElectron }">
    <header
      ref="appHeaderRef"
      class="app-header"
      @pointerdown="handleHeaderPointerDown"
    >
      <div class="app-header-left">
        <div
          v-if="isElectronRuntime"
          class="window-controls"
          role="group"
          aria-label="窗口控制"
        >
          <button
            type="button"
            class="window-control window-control-close"
            aria-label="关闭"
            title="关闭"
            @click="closeWindow"
          >
            <span aria-hidden="true">×</span>
          </button>
          <button
            type="button"
            class="window-control window-control-minimize"
            aria-label="最小化"
            title="最小化"
            @click="minimizeWindow"
          >
            <span aria-hidden="true">−</span>
          </button>
          <button
            type="button"
            class="window-control window-control-fullscreen"
            :class="{ 'is-fullscreen': isWindowFullScreen }"
            :aria-label="isWindowsElectron ? '最大化' : (isWindowFullScreen ? '退出全屏' : '全屏')"
            :title="isWindowsElectron ? '最大化' : (isWindowFullScreen ? '退出全屏' : '全屏')"
            @click="toggleWindowFullScreen"
          >
            <!-- Windows：无边框窗口用「最大化 / 还原」语义，图标也换成方形边框 -->
            <svg
              v-if="isWindowsElectron"
              class="window-control-icon window-control-icon-enter-fullscreen"
              viewBox="0 0 12 12"
              aria-hidden="true"
              focusable="false"
            >
              <rect x="1.7" y="1.7" width="8.6" height="8.6" rx="1.2" />
            </svg>
            <svg
              v-else-if="!isWindowFullScreen"
              class="window-control-icon window-control-icon-enter-fullscreen"
              viewBox="0 0 12 12"
              aria-hidden="true"
              focusable="false"
            >
              <path d="M4.35 1.7H1.7v2.65" />
              <path d="M1.9 1.9l3.2 3.2" />
              <path d="M7.65 10.3h2.65V7.65" />
              <path d="M10.1 10.1 6.9 6.9" />
            </svg>
            <svg
              v-else
              class="window-control-icon window-control-icon-exit-fullscreen"
              viewBox="0 0 12 12"
              aria-hidden="true"
              focusable="false"
            >
              <path d="M1.7 4.35h2.65V1.7" />
              <path d="M4.1 4.1.9.9" />
              <path d="M10.3 7.65H7.65v2.65" />
              <path d="M7.9 7.9l3.2 3.2" />
            </svg>
          </button>
        </div>
        <div class="brand">
          <img class="brand-mark" :src="brandLogoUrl" alt="" aria-hidden="true" />
          <h1>{{ t('common.appName') }}</h1>
        </div>
        <span v-if="isElectronRuntime && windowNumber > 1" class="window-meta-badge" :title="`当前是第 ${windowNumber} 个窗口`">
          窗口{{ windowNumber }}
        </span>
        <!-- <span
          v-if="isElectronRuntime && isTempInstance"
          class="window-meta-badge window-meta-badge-temp"
          title="这是一个临时实例：使用独立临时数据目录，关闭后自动清除"
        >
          临时实例
        </span> -->
        <div v-if="isElectronRuntime" class="app-window-shortcuts">
          <button
            type="button"
            class="app-icon-btn"
            aria-label="打开新窗口"
            data-tooltip="打开新窗口"
            @click="openNewWindow"
          >
            <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
              <path d="M14 5h5v5" />
              <path d="M13 11 19 5" />
              <path d="M10 7H7a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2v-3" />
            </svg>
          </button>
          <button
            type="button"
            class="app-icon-btn"
            aria-label="重置窗口尺寸"
            data-tooltip="重置窗口尺寸"
            @click="resetWindowSize"
          >
            <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
              <path d="M4 9V4h5" />
              <path d="M20 15v5h-5" />
              <path d="M9 4 4 9" />
              <path d="m15 20 5-5" />
              <rect x="7" y="7" width="10" height="10" rx="2" />
            </svg>
          </button>
          <button
            type="button"
            class="app-icon-btn"
            aria-label="打开独立git-tree窗口"
            data-tooltip="打开独立git-tree窗口"
            @click="openMultiInstance"
          >
            <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
              <text
                x="12"
                y="12"
                text-anchor="middle"
                dominant-baseline="central"
                font-family="inherit"
                font-size="20"
                font-weight="700"
                fill="currentColor"
                stroke="none"
              >G</text>
            </svg>
          </button>
          <button
            type="button"
            class="app-icon-btn"
            aria-label="打开独立文档窗口"
            data-tooltip="打开独立文档窗口"
            @click="openDocumentWindow"
          >
            <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
              <text
                x="12"
                y="12"
                text-anchor="middle"
                dominant-baseline="central"
                font-family="inherit"
                font-size="20"
                font-weight="700"
                fill="currentColor"
                stroke="none"
              >D</text>
            </svg>
          </button>
        </div>
        <span v-if="isLocalDev" class="dev-env-badge" title="本地开发环境">dev</span>
      </div>

      <nav class="app-sections" :aria-label="t('nav.sections')">
        <button
          v-if="!isSingleModuleMode"
          type="button"
          class="app-section-btn"
          :class="{ active: section === 'agent' }"
          @click="section = 'agent'"
        >
          {{ t('nav.agent') }}
        </button>
        <button
          v-if="!isSingleModuleMode"
          type="button"
          class="app-section-btn"
          :class="{ active: section === 'workflow' }"
          :disabled="workflowDisabled"
          :title="modulesDisabledTitle || t('nav.workflow')"
          @click="!workflowDisabled && (section = 'workflow')"
        >
          {{ t('nav.workflow') }}
        </button>
        <button
          v-if="!isSingleModuleMode"
          type="button"
          class="app-section-btn"
          :class="{ active: section === 'lowcode' }"
          :disabled="workflowDisabled"
          :title="modulesDisabledTitle || t('nav.lowcode')"
          @click="openLowCodeSection"
        >
          {{ t('nav.lowcode') }}
        </button>
        <div
          v-if="resourceCenterVisible"
          ref="resourceCenterRef"
          class="app-section-group"
        >
          <button
            v-if="resourceCenterItems.length === 1"
            type="button"
            class="app-section-btn"
            :class="{ active: resourceCenterItems[0].active }"
            :disabled="resourceCenterItems[0].disabled"
            :title="modulesDisabledTitle || resourceCenterItems[0].label"
            @click="selectResourceItem(resourceCenterItems[0])"
          >
            {{ resourceCenterItems[0].label }}
          </button>
          <button
            v-else
            type="button"
            class="app-section-btn app-section-dropdown-trigger"
            :class="{ active: !!activeResourceItem, open: resourceCenterOpen }"
            :disabled="resourceCenterDisabled"
            aria-haspopup="menu"
            :aria-expanded="resourceCenterOpen"
            :title="modulesDisabledTitle || t('nav.resourceCenter')"
            @click.stop="toggleResourceCenter"
          >
            <span class="app-section-dropdown-label">{{ t('nav.resourceCenter') }}</span>
            <!--
              当前模块 tag：选了哪个模块，就在「资源中心」后面显示哪一枚。
              始终渲染（不 v-if），出现/收起/换模块都由 syncResourceTagWidth
              逐个补间宽度（见脚本里那段注释），这里只管把节点挂上。
              文案取 resourceCenterTagLabel，收起过程中仍保留上一个模块名，
              避免宽度还在缩、字已经没了。
            -->
            <span
              ref="resourceTagRef"
              class="app-section-current-tag"
              :class="{ 'is-visible': !!activeResourceItem }"
              :aria-hidden="activeResourceItem ? undefined : 'true'"
              @transitionend="handleResourceTagTransitionEnd"
            >
              <span class="app-section-current-tag-clip">
                <span class="app-section-current-tag-pill">{{ resourceCenterTagLabel }}</span>
              </span>
            </span>
            <svg class="app-section-chevron" :class="{ open: resourceCenterOpen }" viewBox="0 0 16 16" aria-hidden="true">
              <path fill="currentColor" d="M4 6l4 4 4-4H4z" />
            </svg>
          </button>
          <Transition name="app-section-menu">
            <div v-if="resourceCenterOpen" class="app-section-menu" role="menu">
              <button
                v-for="item in resourceCenterItems"
                :key="item.key"
                type="button"
                class="app-section-menu-item"
                :class="{ 'is-active': item.active }"
                role="menuitemradio"
                :aria-checked="item.active"
                :disabled="item.disabled"
                @click.stop="selectResourceItem(item)"
              >
                <span class="app-section-menu-text">
                  <strong>{{ item.label }}</strong>
                  <em>{{ item.desc }}</em>
                </span>
                <svg v-if="item.active" class="app-section-menu-check" viewBox="0 0 16 16" aria-hidden="true">
                  <path
                    fill="none"
                    stroke="currentColor"
                    stroke-width="1.9"
                    stroke-linecap="round"
                    stroke-linejoin="round"
                    d="M3.4 8.4 6.4 11.4 12.6 5"
                  />
                </svg>
              </button>
            </div>
          </Transition>
        </div>
      </nav>

      <div class="app-header-actions">
        <DataBackupMenu v-if="isElectronRuntime" :disabled="refreshDisabled" />
        <button
          type="button"
          class="app-refresh-btn"
          aria-label="刷新当前页面"
          :disabled="refreshDisabled"
          :title="modulesDisabledTitle || '刷新当前页面'"
          @click="!refreshDisabled && refreshCurrentPage()"
        >
          <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
            <path d="M20 12a8 8 0 1 1-2.34-5.66" />
            <path d="M20 4v5h-5" />
          </svg>
          <span>刷新</span>
        </button>
        <LanguageSwitcher />
      </div>
    </header>

    <!--
      版本更新提示：不再占用顶栏，改为 fixed 悬浮在窗口右侧中部（竖排小标签）。
      位置与样式见下方 .app-update-notice。
    -->
    <button
      v-if="updateAvailable"
      type="button"
      class="app-update-notice"
      :title="t('agent.updateNoticeText')"
      @click="openUpdateDialog"
    >
      <span class="app-update-dot" aria-hidden="true"></span>
      <span class="app-update-text">{{ t('agent.updateNoticeText') }}</span>
    </button>

    <AgentPanel
      v-if="section === 'agent'"
      class="main-panel"
      :music-enabled="musicControlEnabled"
      @agent-reply-completed="notifyAgentReplyCompleted"
      @agent-ask-pending="notifyAgentAskPending"
      @agent-busy-changed="agentBusy = $event"
      @code-review-executing-changed="codeReviewExecuting = $event"
      @parallel-requirement-queue-running-changed="parallelRequirementQueueRunning = $event"
      @parallel-panel-open-changed="parallelPanelOpen = $event"
    />
    <WorkflowPanel v-else-if="section === 'workflow'" class="main-panel" />
    <LowCodePanel v-else-if="section === 'lowcode'" class="main-panel" />
    <!--
      「资源中心」组内三个模块：切换时做交叉淡入淡出。
      外面这一层 .main-panel-stage 是必需的——过渡期间新旧两个面板会同时存在，
      若它们仍是 .app-shell 的 flex 子项，会被 flex 排成一列、各自压缩半屏；
      放进 relative 舞台后各面板 absolute inset:0 完全重叠，才是真正的交叉过渡。
      注意作用域：只包组内模块，Ai-agent / 工作流不进过渡（体量大，且不属这次需求）。
    -->
    <div v-else class="main-panel-stage">
      <!--
        appear：从 Ai-agent / 工作流 首次进入组内模块时，舞台是新建的、
        没有「旧面板」可交叉，只有新面板挂载。加 appear 让这一路也是淡入，
        避免从其他一级 tab 进来时「啪」地整块切换。
      -->
      <Transition name="main-panel-swap" appear>
        <GitTreePanel
          v-if="section === 'gitTree'"
          key="gitTree"
          class="main-panel"
          :projects="gitTreeProjects"
          :groups="gitTreeGroups"
          @git-tree-projects-changed="loadGitTreeProjects"
        />
        <DocumentPanel v-else-if="section === 'document'" key="document" class="main-panel" />
        <RequirementPanel v-else-if="section === 'requirement'" key="requirement" class="main-panel" />
        <EnvironmentSoftwarePanel v-else key="environmentSoftware" class="main-panel" />
      </Transition>
    </div>
    <ToastHost />

    <!--
      全局背景音乐播放器（唯一实例，窗口生命周期内常驻）。
      放在 App 根部而不是 AgentPanel 内部，是因为顶部 tab 是 v-if 切换、
      模块组件会被真实卸载：放模块里会导致切 tab 时 <audio> 被销毁、音乐中断。
      这里只承载线上音频（preload="none"，播放时才实时加载），
      播放/暂停/切歌由 useBackgroundMusic 单例与各模块的按钮驱动。
      循环方式：不用 <audio loop>（那会把同一首原地重播），
      而是 @ended → handleMusicEnded() 随机换列表里的另一首接着播，实现列表循环。

      只在窗口 1 渲染：多开的窗口是独立渲染进程，各自建 <audio> 会多路叠加播放。
      启动瞬间 windowNumber 还是 1（元信息未回），此时照常渲染，
      等 loadWindowMeta 拿到实测窗口号后若不是窗口 1，这里会连同按钮一起消失。
    -->
    <audio
      v-if="musicControlEnabled"
      :ref="setMusicAudioEl"
      class="app-background-music-audio"
      :src="currentMusicUrl"
      preload="none"
      @play="syncMusicState"
      @pause="syncMusicState"
      @ended="handleMusicEnded"
    ></audio>

    <!--
      「音乐」底部弹窗（三击会话区音乐按钮打开）。
      与播放器一样挂在 App 根部：顶部 tab 切换会真实卸载模块组件，
      弹窗放进 AgentPanel 就会在切 tab 时被连带销毁。
      打开状态存在 useBackgroundMusic 单例里（musicLibraryOpen），
      弹窗自身从窗口底部缓动上滑、占据界面下半部分，背后是半透明蒙层。
      只在窗口 1 展示：它控制的正是窗口 1 独有的那个播放器。
    -->
    <MusicLibraryPanel v-if="musicControlEnabled" />
    <!-- 「添加我的音乐」弹窗：由曲库弹窗右栏的「添加」按钮打开，挂在同一处便于管理层级 -->
    <AddMusicModal v-if="musicControlEnabled" />
    <!-- 我的音乐为空时单击音乐按钮的引导弹窗（此时不会播放任何曲目） -->
    <MusicEmptyPrompt v-if="musicControlEnabled" />

    <!-- 启动依赖检测蒙层：检测完成前覆盖全屏模糊内容，避免系统内容先暴露 -->
    <div
      v-if="envDependencyChecking"
      class="env-dep-startup-overlay"
      role="status"
      aria-live="polite"
      :aria-label="envDependencyProgress.text"
    >
      <div class="env-dep-startup-body">
        <span class="env-dep-startup-spinner" aria-hidden="true"></span>
        <p class="env-dep-startup-text">{{ envDependencyProgress.text }}</p>
        <div class="env-dep-startup-progress" aria-hidden="true">
          <span
            class="env-dep-startup-progress-fill"
            :style="{ width: `${envDependencyProgress.percent}%` }"
          ></span>
        </div>
        <p class="env-dep-startup-percent">{{ Math.round(envDependencyProgress.percent) }}%</p>
      </div>
    </div>

    <EnvDependencySetupModal
      v-if="envDependencyMissing"
      @restart-project="restartCurrentProject"
    />

    <Teleport to="body">
      <Transition name="close-confirm-fade">
        <div
          v-if="closeConfirmVisible"
          class="close-confirm-overlay"
          @click.self="cancelCloseWindow"
        >
          <section
            class="close-confirm-dialog"
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="close-confirm-title"
            aria-describedby="close-confirm-desc"
          >
            <div class="close-confirm-hero" aria-hidden="true">
              <span class="close-confirm-orb close-confirm-orb-primary"></span>
              <span class="close-confirm-orb close-confirm-orb-secondary"></span>
              <svg class="close-confirm-icon" viewBox="0 0 48 48" focusable="false">
                <path d="M24 5 45 41H3L24 5Z" />
                <path d="M24 17v11" />
                <path d="M24 35h.01" />
              </svg>
            </div>
            <div class="close-confirm-content">
              <p class="close-confirm-kicker">任务仍在运行</p>
              <h3 id="close-confirm-title">模型有任务在进行中</h3>
              <p id="close-confirm-desc">
                关闭应用可能会中断当前模型请求和工具执行，建议等待任务完成后再退出。
              </p>
            </div>
            <div class="close-confirm-actions">
              <button
                type="button"
                class="close-confirm-btn close-confirm-btn-ghost"
                :disabled="closeConfirmClosing"
                @click="cancelCloseWindow"
              >
                取消
              </button>
              <button
                type="button"
                class="close-confirm-btn close-confirm-btn-danger"
                :disabled="closeConfirmClosing"
                @click="confirmCloseWindow"
              >
                <span v-if="closeConfirmClosing" class="close-confirm-spinner" aria-hidden="true"></span>
                <span>{{ closeConfirmClosing ? '正在关闭…' : '继续关闭' }}</span>
              </button>
            </div>
          </section>
        </div>
      </Transition>
    </Teleport>

    <Teleport to="body">
      <Transition name="modal-fade">
        <div
          v-if="notificationPermissionDialogVisible"
          class="notification-permission-overlay"
          @click.self="closeNotificationPermissionDialog"
        >
          <section
            class="notification-permission-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="notification-permission-title"
          >
            <div class="notification-permission-icon" aria-hidden="true">
              <svg viewBox="0 0 24 24" focusable="false">
                <path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 7h18s-3 0-3-7" />
                <path d="M13.73 21a2 2 0 0 1-3.46 0" />
              </svg>
            </div>
            <div class="notification-permission-content">
              <p class="notification-permission-kicker">系统通知权限</p>
              <h3 id="notification-permission-title">需要开启 8-forge-ai 通知</h3>
              <p>
                当前 macOS 未允许本项目发送通知。开启后，Agent 回复完成、版本更新和定时任务完成时才能在系统右上角提醒你。
              </p>
              <p class="notification-permission-status">
                当前状态：{{ notificationPermissionStatus === 'denied' ? '已关闭' : '未设置' }}
              </p>
            </div>
            <div class="notification-permission-actions">
              <button
                type="button"
                class="notification-permission-btn notification-permission-btn-ghost"
                @click="closeNotificationPermissionDialog"
              >
                稍后再说
              </button>
              <button
                type="button"
                class="notification-permission-btn notification-permission-btn-primary"
                :disabled="notificationPermissionOpening"
                @click="openSystemNotificationSettingsFromDialog"
              >
                <span v-if="notificationPermissionOpening" class="notification-permission-spinner" aria-hidden="true"></span>
                <span>{{ notificationPermissionOpening ? '正在打开…' : '打开通知设置' }}</span>
              </button>
            </div>
          </section>
        </div>
      </Transition>
    </Teleport>

    <Teleport to="body">
      <Transition name="modal-fade">
        <div v-if="updateDialogVisible" class="update-dialog-overlay">
          <div class="update-dialog" role="dialog" aria-modal="true">
            <h3>{{ t('agent.updateDialogTitle') }}</h3>
            <p class="update-dialog-desc">
              {{ t('agent.updateDialogDesc') }}
            </p>
            <div class="update-version-box">
              <div>
                <span>{{ t('agent.currentVersion') }}</span>
                <strong>{{ updateCheckResult?.currentVersion || '--' }}</strong>
              </div>
              <div>
                <span>{{ t('agent.latestVersion') }}</span>
                <strong>{{ updateCheckResult?.latestVersion || '--' }}</strong>
              </div>
            </div>
            <p v-if="updateCheckResult?.info?.description" class="update-description">
              {{ updateCheckResult.info.description }}
            </p>
            <div v-if="updateInstalling || updateProgress > 0" class="update-progress-wrap">
              <div class="update-progress-meta">
                <span class="meta-title">{{ updateMessage || t('agent.updateInstalling') }}</span>
                <strong>{{ updateProgress }}%</strong>
              </div>
              <div class="update-progress-track">
                <div
                  class="update-progress-bar"
                  :style="{ width: `${updateProgress}%` }"
                ></div>
              </div>
            </div>
            <div v-if="updateError" class="modal-error update-dialog-message">
              {{ updateError }}
            </div>
            <div
              v-if="updateSuccess && updateProgress >= 100"
              class="modal-success update-dialog-message update-restart-message"
            >
              <span>{{ updateSuccess }}</span>
              <strong v-if="updateRestartCountdown > 0">
                {{ t('agent.updateRestartCountdown', { seconds: updateRestartCountdown }) }}
              </strong>
            </div>
            <div class="update-dialog-actions">
              <button
                v-if="updateProgress < 100"
                type="button"
                :disabled="updateInstalling"
                @click="updateDialogVisible = false"
              >
                {{ t('common.cancel') }}
              </button>
              <button
                v-if="updateProgress < 100"
                type="button"
                class="btn-primary"
                :disabled="updateInstalling"
                @click="installUpdate"
              >
                {{ updateInstalling ? t('agent.updateInstalling') : t('agent.updateNow') }}
              </button>
              <button
                v-else
                type="button"
                class="btn-primary"
                @click="updateDialogVisible = false"
              >
                {{ t('common.close') }}
              </button>
            </div>
          </div>
        </div>
      </Transition>
    </Teleport>
  </div>
</template>

<style scoped>
/*
  全局背景音乐播放器元素：只承载线上音频，不进布局、不可见。
  播放时才发起网络请求（preload="none"），切换曲目靠 src 变化实时加载。
*/
.app-background-music-audio {
  display: none;
}

.app-shell {
  --mac-titlebar-offset: 4.95rem;
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  /* 全出血：内容区不再被外层留白包住，让工作区真正铺满窗口 */
  padding: 0;
  overflow: hidden;
}

.app-header {
  position: relative;
  flex-shrink: 0;
  display: grid;
  grid-template-columns: 1fr auto 1fr;
  align-items: center;
  gap: 1rem;
  /* 顶栏贴边：取消悬浮卡片的外边距与圆角，仅用一条细线分隔内容 */
  margin-bottom: 0;
  padding: 0.8rem 1.25rem 0.65rem;
  border-radius: 0;
  border-bottom: 1px solid var(--border);
  background: var(--surface);
  box-shadow: none;
  user-select: none;
  -webkit-user-select: none;
  -webkit-app-region: drag;
}

.app-header :where(.window-controls, .app-sections, .app-header-actions, button, a, input, select, textarea, [role="button"]) {
  -webkit-app-region: no-drag;
}

.header-tooltip {
  position: absolute;
  top: 100%;
  left: 50%;
  transform: translateX(-50%);
  margin-top: 0.5rem;
  padding: 0.4rem 0.8rem;
  border-radius: 6px;
  background: var(--text-heading);
  color: #fff;
  font-size: var(--text-xs);
  font-weight: 600;
  white-space: nowrap;
  pointer-events: none;
  animation: tooltip-in 0.2s ease-out;
  z-index: 100;
}

.header-tooltip::before {
  content: '';
  position: absolute;
  bottom: 100%;
  left: 50%;
  transform: translateX(-50%);
  border: 5px solid transparent;
  border-bottom-color: var(--text-heading);
}

@keyframes tooltip-in {
  from {
    opacity: 0;
    transform: translateX(-50%) translateY(-4px);
  }
  to {
    opacity: 1;
    transform: translateX(-50%) translateY(0);
  }
}

.app-shell.electron-mac .app-header::before {
  content: none;
}

.app-header-left {
  display: flex;
  align-items: center;
  gap: 0.8rem;
  justify-self: start;
  min-width: 0;
}

.window-controls {
  display: inline-flex;
  align-items: center;
  gap: 0.55rem;
  padding: 0 0.15rem;
}

.window-controls::after {
  content: '';
  width: 1px;
  height: 1.65rem;
  margin-left: 0.45rem;
  background: rgba(184, 149, 106, 0.28);
  border-radius: 999px;
}

.window-control {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 0.9rem;
  height: 0.9rem;
  padding: 0;
  border: 1px solid transparent;
  border-radius: 999px;
  color: rgba(64, 50, 39, 0);
  font-size: 11.5px;
  font-weight: 800;
  line-height: 1;
  cursor: default;
  box-shadow: none;
  transition: filter var(--transition-fast), transform var(--transition-fast), color var(--transition-fast);
}

.window-controls:hover .window-control {
  color: rgba(64, 50, 39, 0.62);
}

.window-control:hover {
  filter: brightness(0.96) saturate(1.05);
  transform: none;
}

.window-control:active {
  filter: brightness(0.9) saturate(1.1);
}

.window-control-close {
  background: #ff5f57;
  border-color: #e04b44;
}

.window-control-minimize {
  background: #febc2e;
  border-color: #de9f22;
}

.window-control-fullscreen {
  background: #28c840;
  border-color: #20aa35;
}

.window-control span {
  display: block;
  transform: translateY(-0.02rem);
}

.window-control-minimize span {
  transform: translateY(-0.06rem);
}

.window-control-icon {
  width: 0.62rem;
  height: 0.62rem;
  color: rgba(32, 78, 39, 0.9);
  stroke: currentColor;
  stroke-width: 1.45;
  stroke-linecap: round;
  stroke-linejoin: round;
  fill: none;
  opacity: 0;
  transform: scale(0.92);
  transition: opacity var(--transition-fast), transform var(--transition-fast);
}

.window-controls:hover .window-control-icon,
.window-control-fullscreen:hover .window-control-icon {
  opacity: 1;
  transform: scale(1);
}

.window-control-icon-exit-fullscreen {
  width: 0.64rem;
  height: 0.64rem;
}

.brand {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  justify-self: start;
}

.window-meta-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 1.35rem;
  padding: 0 0.55rem;
  border: 1px solid rgba(214, 139, 60, 0.28);
  border-radius: 999px;
  background: rgba(214, 139, 60, 0.1);
  color: #9a6530;
  font-size: var(--text-xs);
  font-weight: 800;
  letter-spacing: 0.02em;
  line-height: 1;
  white-space: nowrap;
}

.window-meta-badge-temp {
  border-color: rgba(199, 91, 91, 0.3);
  background: rgba(199, 91, 91, 0.1);
  color: #8a3b2f;
}

.app-window-shortcuts {
  position: relative;
  z-index: 1;
  display: inline-flex;
  align-items: center;
  gap: 0.42rem;
  overflow: visible;
}

.app-icon-btn {
  position: relative;
  z-index: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  width: 2rem;
  height: 2rem;
  padding: 0;
  border: 1px solid rgba(184, 149, 106, 0.24);
  border-radius: 999px;
  background: linear-gradient(145deg, rgba(255, 249, 239, 0.96), rgba(246, 235, 219, 0.9));
  color: var(--text-secondary);
  box-shadow: var(--shadow-raised-sm);
}

.app-icon-btn::before,
.app-icon-btn::after {
  position: absolute;
  top: 50%;
  left: calc(100% + 0.55rem);
  opacity: 0;
  visibility: hidden;
  pointer-events: none;
  transition:
    opacity var(--transition-fast),
    visibility var(--transition-fast),
    transform var(--transition-fast);
  z-index: 20;
}

.app-icon-btn::before {
  content: attr(data-tooltip);
  transform: translate(0.28rem, -50%);
  padding: 0.36rem 0.55rem;
  border: 1px solid rgba(184, 149, 106, 0.22);
  border-radius: 7px;
  background: rgba(255, 255, 255, 0.98);
  color: var(--text);
  font-size: var(--text-xs);
  font-weight: 650;
  line-height: 1.35;
  white-space: nowrap;
  box-shadow:
    0 8px 24px rgba(82, 68, 52, 0.12),
    0 2px 6px rgba(82, 68, 52, 0.08);
}

.app-icon-btn::after {
  content: '';
  width: 8px;
  height: 8px;
  transform: translate(-0.02rem, -50%) rotate(45deg);
  border-left: 1px solid rgba(184, 149, 106, 0.22);
  border-bottom: 1px solid rgba(184, 149, 106, 0.22);
  background: rgba(255, 255, 255, 0.98);
}

.app-icon-btn:hover:not(:disabled),
.app-icon-btn:focus-visible {
  z-index: 30;
  border-color: rgba(184, 149, 106, 0.4);
  background: var(--surface);
  color: var(--primary-hover);
}

.app-icon-btn:hover::before,
.app-icon-btn:hover::after,
.app-icon-btn:focus-visible::before,
.app-icon-btn:focus-visible::after {
  opacity: 1;
  visibility: visible;
}

.app-icon-btn:hover::before,
.app-icon-btn:focus-visible::before {
  transform: translate(0, -50%);
}

.app-icon-btn:hover::after,
.app-icon-btn:focus-visible::after {
  transform: translate(-0.3rem, -50%) rotate(45deg);
}

.app-icon-btn:active:not(:disabled) {
  transform: translateY(0) scale(0.97);
}

.app-icon-btn svg {
  width: 1rem;
  height: 1rem;
  fill: none;
  stroke: currentColor;
  stroke-width: 2.1;
  stroke-linecap: round;
  stroke-linejoin: round;
}

.brand-mark {
  width: 1.95rem;
  height: 1.95rem;
  object-fit: cover;
  -webkit-user-drag: none;
}

.app-header h1 {
  margin: 0;
  font-family: var(--font-ui);
  font-size: var(--text-2xl);
  font-weight: 700;
  letter-spacing: -0.03em;
  background: linear-gradient(135deg, var(--text-heading) 0%, #5c4f3f 100%);
  -webkit-background-clip: text;
  background-clip: text;
  -webkit-text-fill-color: transparent;
}

.dev-env-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 1.15rem;
  padding: 0 0.42rem;
  border: 1px solid rgba(214, 139, 60, 0.36);
  border-radius: 999px;
  background: rgba(214, 139, 60, 0.12);
  color: #9a6530;
  font-family: var(--font-ui);
  font-size: var(--text-xs);
  font-weight: 850;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  line-height: 1;
  position: absolute;
  top: 4px;
}

.app-sections {
  display: flex;
  align-items: center;
  gap: 0.35rem;
  padding: 0.2rem;
  border-radius: 999px;
  background: rgba(184, 149, 106, 0.08);
  border: 1px solid rgba(184, 149, 106, 0.16);
  justify-self: center;
}

.app-section-btn {
  padding: 0.4rem 0.95rem;
  border: none;
  border-radius: 999px;
  background: transparent;
  color: var(--text-muted);
  font-size: var(--text-md);
  font-weight: 600;
  cursor: pointer;
  box-shadow: none;
}

.app-section-btn.active {
  background: var(--surface);
  color: var(--text);
  box-shadow: var(--shadow-raised-sm);
  transform: none;
}

.app-section-btn:hover:not(.active) {
  color: var(--text-secondary);
}

/* ---------- 「资源中心」下拉分组 ---------- */
/* 分组容器只是定位锚点：菜单要贴着按钮下方展开，而 .app-sections 是
   一条横向 flex 胶囊，这里不能让它参与弹性拉伸，故固定为 relative + 内容宽。 */
.app-section-group {
  position: relative;
  display: inline-flex;
  align-items: center;
}

/*
  下拉触发器：与普通 tab 同一颗胶囊，但额外用一圈常驻描边 + 常驻 chevron
  明示「这里点开还有内容」。未进入组内模块时只有淡描边，进入后（.active）
  变成实心胶囊 + 投射阴影，与普通 tab 的选中态区分开来。

  描边用 inset box-shadow 而不是 border：border 会让这颗胶囊比旁边的
  「工作流」高出 2px，在顶栏这条横向胶囊里就会高低不齐；内阴影环视觉等效、
  但不占盒模型。
*/
.app-section-dropdown-trigger {
  display: inline-flex;
  align-items: center;
  gap: 0.34rem;
  box-shadow: inset 0 0 0 1px rgba(184, 149, 106, 0.45);
  background: rgba(184, 149, 106, 0.06);
  color: var(--text-secondary);
  /* 内部元素不换行，tag 出现时按钮只变宽不折行 */
  white-space: nowrap;
}

.app-section-dropdown-trigger:hover:not(:disabled) {
  box-shadow: inset 0 0 0 1px rgba(184, 149, 106, 0.75);
  background: rgba(184, 149, 106, 0.12);
  color: var(--text);
}

.app-section-dropdown-trigger.active {
  background: var(--surface);
  color: var(--text);
  box-shadow: var(--shadow-raised-sm), inset 0 0 0 1px rgba(184, 149, 106, 0.42);
}

.app-section-dropdown-trigger.open {
  background: var(--surface);
  box-shadow: var(--shadow-raised-sm), inset 0 0 0 1px var(--primary);
}

.app-section-dropdown-label {
  font-weight: 650;
}

/*
  当前模块 tag：小胶囊，跟在「资源中心」文字后面。

  宽度缓动：以前是 v-if，tag 一出现按钮（连带整条导航胶囊）瞬间变宽。
  中间版本用 inline-grid + `grid-template-columns: 0fr → 1fr`，只解决了
  「无 tag → 有 tag」；组内换模块时是 1fr → 1fr，计算值不变，浏览器不插值，
  所以宽度依然瞬间跳变（Git-tree 与 文档-写作 差十几个像素）。

  现在宽度改由脚本逐个补间（见 syncResourceTagWidth）：
  稳定态 width: auto（由内容决定、换语言自动贴合），过渡期用内联 px 宽
  把旧宽 → 新宽连起来。CSS 这里只负责把 width 纳入同一条时间曲线。

  折叠态额外给 -0.34rem 的负 margin-left，正好抵消触发器的 flex gap：
  否则 0 宽的 tag 两侧仍各留一道 gap，收起后「资源中心」和箭头之间会莫名
  多出 0.68rem。这段负 margin 与宽度同一条时间曲线，所以两者一起消失。
*/
.app-section-current-tag {
  display: inline-flex;
  align-items: center;
  /* 触发器里的 flex item：不参与收缩，宽度完全由上面说的 px / auto 决定 */
  flex: 0 0 auto;
  width: 0;
  margin-left: -0.34rem;
  opacity: 0;
  transform: translateX(-0.15rem);
  /* 容器负责把超出部分裁掉：pill 始终保持自然宽，动画过程中是「逐步揭示」，
     不会出现文字被自己压窄、跳省略号的情况。 */
  overflow: hidden;
  /* 曲线用标准的对称缓和（0.4/0/0.2/1），不用全局 --ease-out：
     后者前段极陡，宽度会在头两帧就弹掉七成，看起来像「瞬间撑开再慢慢
     挤完」。宽度这类尺寸过渡需要能被看清的加速—减速过程。 */
  transition:
    width 0.28s cubic-bezier(0.4, 0, 0.2, 1),
    margin-left 0.28s cubic-bezier(0.4, 0, 0.2, 1),
    opacity 0.2s cubic-bezier(0.4, 0, 0.2, 1),
    transform 0.28s cubic-bezier(0.4, 0, 0.2, 1);
}

/* 稳定态：交给内容决定宽度（过渡期会被内联 px 宽覆盖） */
.app-section-current-tag.is-visible {
  width: auto;
  margin-left: 0;
  opacity: 1;
  transform: translateX(0);
}

/* 裁剪层：pill 始终保持自然宽，超出的部分由最外层 .app-section-current-tag
   的绝对宽度裁掉，所以宽度动画看起来是「逐步揭示」，而不是文字被自身压窄后
   跳省略号。min-width: 0 让它能被压到 0。 */
.app-section-current-tag-clip {
  position: relative;
  display: flex;
  flex: 0 0 auto;
  min-width: 0;
}

.app-section-current-tag-pill {
  display: inline-flex;
  align-items: center;
  /* 不参与 flex 收缩：pill 始终保持自然宽度，宽度变化全部由外层容器完成，
     视觉上才是「从左侧推出来」，而不是文字被压扁/省略号跳动。 */
  flex: 0 0 auto;
  max-width: 8.5rem;
  padding: 0.1rem 0.42rem;
  border-radius: 999px;
  background: var(--primary-light);
  color: var(--primary-hover);
  font-size: var(--text-xs);
  font-weight: 700;
  line-height: 1.4;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 尊重「减少动态效果」偏好：只保留透明度变化 */
@media (prefers-reduced-motion: reduce) {
  .app-section-current-tag {
    transition: opacity 0.16s linear;
    transform: none;
  }
}

/* 下拉箭头：常驻显示（这是「可下拉」的主要视觉线索），展开时翻转 */
.app-section-chevron {
  flex-shrink: 0;
  width: 0.62rem;
  height: 0.62rem;
  color: var(--text-muted);
  transition: transform 0.2s var(--ease-out);
}

.app-section-chevron.open {
  transform: rotate(180deg);
}

.app-section-dropdown-trigger.active .app-section-chevron,
.app-section-dropdown-trigger:hover:not(:disabled) .app-section-chevron {
  color: var(--primary-hover);
}

.app-section-menu {
  position: absolute;
  /* 1rem 而不是贴着按钮：按钮底部还在顶栏的内边距里，只留 0.4rem 时
     浮层上沿会压住顶栏那条分隔线，看起来像粘在顶栏上。 */
  top: calc(100% + 1rem);
  left: 50%;
  transform: translateX(-50%);
  z-index: 60;
  width: 17.5rem;
  padding: 0.32rem;
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--surface-raised);
  box-shadow: var(--shadow-float);
}

.app-section-menu-item {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  width: 100%;
  padding: 0.5rem 0.6rem;
  border: none;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text);
  text-align: left;
  cursor: pointer;
  transition: background 0.15s var(--ease-out);
}

.app-section-menu-item:hover:not(:disabled) {
  background: var(--primary-light);
}

.app-section-menu-item.is-active {
  background: rgba(184, 149, 106, 0.16);
}

.app-section-menu-item:disabled {
  cursor: not-allowed;
  opacity: 0.5;
}

.app-section-menu-text {
  display: flex;
  flex-direction: column;
  gap: 0.1rem;
  min-width: 0;
  flex: 1;
}

.app-section-menu-text strong {
  font-size: var(--text-md);
  font-weight: 700;
  color: var(--text-heading);
}

.app-section-menu-text em {
  font-size: var(--text-xs);
  font-style: normal;
  line-height: 1.45;
  color: var(--text-muted);
}

.app-section-menu-check {
  flex-shrink: 0;
  width: 0.95rem;
  height: 0.95rem;
  color: var(--primary);
}

/* 菜单进出场：只做轻微上移+淡入，避免在顶栏下方出现明显跳动 */
.app-section-menu-enter-active,
.app-section-menu-leave-active {
  transition: opacity 0.14s var(--ease-out), transform 0.14s var(--ease-out);
}

.app-section-menu-enter-from,
.app-section-menu-leave-to {
  opacity: 0;
  transform: translateX(-50%) translateY(-4px);
}

.app-section-btn:disabled,
.app-section-btn:disabled:hover {
  color: var(--text-faint);
  cursor: not-allowed;
  opacity: 0.55;
  transform: none;
}

.app-header-actions {
  justify-self: end;
  display: flex;
  align-items: center;
  gap: 0.75rem;
}

.app-refresh-btn {
  display: inline-flex;
  align-items: center;
  gap: 0.36rem;
  min-height: 2.1rem;
  padding: 0.35rem 0.72rem;
  border: 1px solid rgba(184, 149, 106, 0.24);
  border-radius: 999px;
  background: linear-gradient(145deg, rgba(255, 249, 239, 0.96), rgba(246, 235, 219, 0.92));
  color: var(--text-secondary);
  font-family: var(--font-ui);
  font-size: var(--text-sm);
  font-weight: 700;
  box-shadow: var(--shadow-raised-sm);
}

.app-refresh-btn:hover:not(:disabled) {
  color: var(--primary-hover);
  border-color: rgba(184, 149, 106, 0.42);
  background: var(--surface);
}

.app-refresh-btn:disabled {
  cursor: not-allowed;
  opacity: 0.55;
  box-shadow: none;
}

.app-refresh-btn svg {
  width: 1rem;
  height: 1rem;
  fill: none;
  stroke: currentColor;
  stroke-width: 2;
  stroke-linecap: round;
  stroke-linejoin: round;
}

.app-refresh-btn:active svg {
  transform: rotate(18deg);
}

/*
 * 版本更新提示：fixed 悬浮在窗口右侧中部，贴着右边框，形如竖排「书签 / 标签」。
 * 顶栏不再占用位置，任何模块下都可见；不遮挡内容（默认只占很窄一条）。
 */
.app-update-notice {
  position: fixed;
  top: 30%;
  right: 0;
  /* z-index 低于弹窗（120/121/130）与环境校验蒙层（199），高于常规内容 */
  z-index: 90;
  display: inline-flex;
  flex-direction: column;
  align-items: center;
  gap: 0.4rem;
  padding: 0.72rem 0.42rem;
  border: 1px solid rgba(184, 149, 106, 0.3);
  border-right: none;
  border-radius: 0.7rem 0 0 0.7rem;
  background: linear-gradient(145deg, rgba(255, 249, 239, 0.98), rgba(246, 235, 219, 0.96));
  color: var(--primary-hover);
  font-family: var(--font-ui);
  font-size: var(--text-sm);
  font-weight: 700;
  box-shadow:
    -0.35rem 0.45rem 1.1rem rgba(82, 68, 52, 0.16),
    0 0.15rem 0.4rem rgba(82, 68, 52, 0.08);
  cursor: pointer;
  /* 贴住右边缘、垂直居中；不能超出窗口，否则会被裁切 */
  transform: translate(0, -50%);
  transition: box-shadow var(--transition-fast), color var(--transition-fast), border-color var(--transition-fast), background var(--transition-fast);
}

.app-update-text {
  /* 竖排显示，保持右侧标签的窄条形态 */
  writing-mode: vertical-rl;
  letter-spacing: 0.14em;
  line-height: 1.2;
}

.app-update-notice:hover {
  color: var(--primary);
  border-color: rgba(184, 149, 106, 0.5);
  background: var(--surface);
  box-shadow:
    -0.55rem 0.6rem 1.5rem rgba(82, 68, 52, 0.2),
    0 0.15rem 0.4rem rgba(82, 68, 52, 0.1);
}

/*
 * 必须显式覆盖全局 button 的 hover / active 变换：
 *   src/style.css 里 `button:hover:not(:disabled)` / `button:active:not(:disabled)`
 *   会把 transform 改成 translateY(-1px) / translateY(0) scale(0.97)，
 *   那会丢掉这里的 translate(0, -50%)，按钮在按下瞬间整体下滑半个高度，
 *   鼠标随即脱离按钮 → click 落到别的元素上，按钮就「点不动」了。
 * 因此这两条规则里同样带上 translate(0, -50%)，保持垂直居中不动。
 */
.app-update-notice:hover:not(:disabled),
.app-update-notice:active:not(:disabled) {
  transform: translate(0, -50%);
}

.app-update-notice:active:not(:disabled) {
  transform: translate(0, -50%) scale(0.98);
}

.app-update-dot {
  width: 0.45rem;
  height: 0.45rem;
  border-radius: 999px;
  background: #d68b3c;
  box-shadow: 0 0 0 0 rgba(214, 139, 60, 0.38);
  animation: update-dot-pulse 5s ease-in-out infinite;
}

.main-panel {
  flex: 1;
  min-height: 0;
}

/*
  「资源中心」组内面板的切换舞台。

  为什么需要这一层：交叉过渡期间新旧两个面板会同时在 DOM 里，如果它们还是
  .app-shell 的 flex 子项，会被 flex 排成左右两列、各占一半宽度（切换瞬间
  明显「挤一下」）。放进 relative 舞台后，面板统一 absolute inset:0 完全重叠，
  才是真正的淡入淡出。
*/
.main-panel-stage {
  position: relative;
  flex: 1;
  min-height: 0;
  overflow: hidden;
  /*
    这里刻意不设 background：环境-软件面板自身是 rgba(253,252,250,0.72) 半透明，
    铺一层不透明底色会改变它原本叠在 body 渐变上的观感（稳定态就不一致了）。
    交叉过渡的中间帧两块面板各半透明、叠加起来仍接近不透明，视觉上不会透底。
  */
}

/* 只作用于舞台内的面板，Ai-agent / 工作流仍走上面的 .main-panel */
.main-panel-stage > .main-panel {
  position: absolute;
  inset: 0;
  min-height: 0;
}

/*
  切换缓动：新面板淡入 + 旧面板淡出（默认 simultaneous 模式，两者重叠）。

  只动 opacity、不用 transform：这三个面板内部有 position: fixed 的浮层
  （Git-tree 的弹窗/右键菜单、环境-软件的删除确认），一旦给面板加上
  transform，这些 fixed 元素会改以面板为包含块定位，过渡期间会跳位。
  纯 opacity 不产生包含块，行为和切换前完全一致。

  时长上「入稍慢于出」：旧面板 180ms 先退干净，新面板 240ms 多留一点余量，
  视觉重心落在新面板上，避免看起来像两张图互相拉扯。
*/
.main-panel-swap-enter-active {
  transition: opacity 0.24s cubic-bezier(0.4, 0, 0.2, 1);
}

.main-panel-swap-leave-active {
  transition: opacity 0.18s cubic-bezier(0.4, 0, 0.2, 1);
}

.main-panel-swap-enter-from,
.main-panel-swap-leave-to {
  opacity: 0;
}

/* 尊重「减少动态效果」：直接换，不做淡入淡出 */
@media (prefers-reduced-motion: reduce) {
  .main-panel-swap-enter-active,
  .main-panel-swap-leave-active {
    transition: none;
  }
}

.env-dep-startup-overlay {
  position: fixed;
  inset: 0;
  z-index: 199;
  display: flex;
  align-items: center;
  justify-content: center;
  background:
    radial-gradient(circle at 50% 42%, rgba(255, 247, 235, 0.4), transparent 28rem),
    rgba(244, 239, 231, 0.82);
  backdrop-filter: blur(18px) saturate(0.92);
}

/* 启动校验蒙层内容：与 public/loading.html 的文案 / 进度条视觉保持一致 */
.env-dep-startup-body {
  display: flex;
  flex-direction: column;
  align-items: center;
  padding: 0 1.5rem;
  text-align: center;
}

.env-dep-startup-text {
  margin-top: 1.55rem;
  color: #5c544a;
  font-size: 18.5px;
  font-weight: 700;
  line-height: 1.4;
  letter-spacing: 0.02em;
}

.env-dep-startup-progress {
  position: relative;
  width: min(21rem, 72vw);
  height: 0.42rem;
  margin-top: 1.6rem;
  overflow: hidden;
  border-radius: 999px;
  background: rgba(158, 142, 122, 0.18);
  box-shadow:
    inset 3px 3px 8px rgba(168, 150, 130, 0.22),
    inset -3px -3px 8px rgba(255, 252, 247, 0.8);
}

.env-dep-startup-progress-fill {
  position: absolute;
  inset: 0 auto 0 0;
  width: 0;
  border-radius: inherit;
  background: linear-gradient(90deg, #caa97d 0%, #b8956a 55%, #8f6746 100%);
  box-shadow: 0 0 18px rgba(184, 149, 106, 0.36);
  transition: width 0.24s ease;
}

.env-dep-startup-progress-fill::after {
  content: '';
  position: absolute;
  inset: 0;
  background: linear-gradient(90deg, transparent, rgba(255, 255, 255, 0.42), transparent);
  animation: env-dep-shimmer 1.8s ease-in-out infinite;
}

@keyframes env-dep-shimmer {
  0% { transform: translateX(-100%); }
  100% { transform: translateX(100%); }
}

.env-dep-startup-percent {
  margin-top: 1.05rem;
  color: #857c72;
  font-size: 16px;
  font-weight: 800;
  line-height: 1;
  font-variant-numeric: tabular-nums;
}

.env-dep-startup-spinner {
  width: 2rem;
  height: 2rem;
  border: 3px solid rgba(154, 125, 88, 0.22);
  border-top-color: #9a6530;
  border-radius: 999px;
  animation: env-dep-spin 0.75s linear infinite;
}

@keyframes env-dep-spin {
  to { transform: rotate(360deg); }
}

.close-confirm-overlay {
  position: fixed;
  inset: 0;
  z-index: 130;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 1.5rem;
  background:
    radial-gradient(circle at 50% 42%, rgba(255, 247, 235, 0.34), transparent 24rem),
    rgba(38, 34, 30, 0.42);
  backdrop-filter: blur(14px) saturate(0.95);
}

.close-confirm-dialog {
  position: relative;
  width: min(28rem, calc(100vw - 3rem));
  padding: 1.45rem;
  overflow: hidden;
  border: 1px solid rgba(184, 149, 106, 0.24);
  border-radius: 1.45rem;
  background:
    linear-gradient(180deg, rgba(255, 253, 249, 0.96), rgba(250, 244, 234, 0.96)),
    var(--surface);
  box-shadow:
    0 1.5rem 4rem rgba(39, 31, 24, 0.22),
    0 0.25rem 1rem rgba(184, 149, 106, 0.16),
    inset 0 1px 0 rgba(255, 255, 255, 0.82);
  text-align: center;
}

.close-confirm-dialog::before {
  content: '';
  position: absolute;
  inset: 0;
  pointer-events: none;
  background:
    radial-gradient(circle at 50% -18%, rgba(217, 166, 91, 0.24), transparent 12rem),
    linear-gradient(90deg, transparent, rgba(255, 255, 255, 0.55), transparent);
}

.close-confirm-hero,
.close-confirm-content,
.close-confirm-actions {
  position: relative;
  z-index: 1;
}

.close-confirm-hero {
  display: grid;
  place-items: center;
  width: 5rem;
  height: 5rem;
  margin: 0 auto 0.7rem;
}

.close-confirm-orb {
  position: absolute;
  border-radius: 999px;
  filter: blur(0.2px);
}

.close-confirm-orb-primary {
  width: 4.5rem;
  height: 4.5rem;
  background: linear-gradient(145deg, rgba(255, 238, 197, 0.92), rgba(255, 207, 86, 0.28));
  box-shadow: 0 0.75rem 2rem rgba(214, 139, 60, 0.2);
}

.close-confirm-orb-secondary {
  right: 0.45rem;
  bottom: 0.45rem;
  width: 1.45rem;
  height: 1.45rem;
  background: #253044;
  box-shadow: 0 0.35rem 0.85rem rgba(37, 48, 68, 0.22);
}

.close-confirm-icon {
  position: relative;
  width: 3.25rem;
  height: 3.25rem;
  filter: drop-shadow(0 0.35rem 0.42rem rgba(160, 109, 42, 0.2));
}

.close-confirm-icon path:first-child {
  fill: #f6bd27;
  stroke: #fff8e8;
  stroke-width: 3.2;
  stroke-linejoin: round;
}

.close-confirm-icon path:not(:first-child) {
  fill: none;
  stroke: #fffdf7;
  stroke-width: 4;
  stroke-linecap: round;
}

.close-confirm-content {
  max-width: 21.5rem;
  margin: 0 auto;
}

.close-confirm-kicker {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  margin: 0 0 0.55rem;
  padding: 0.22rem 0.62rem;
  border: 1px solid rgba(214, 139, 60, 0.2);
  border-radius: 999px;
  background: rgba(214, 139, 60, 0.1);
  color: #9a6530;
  font-size: var(--text-xs);
  font-weight: 800;
  letter-spacing: 0.08em;
}

.close-confirm-content h3 {
  margin: 0;
  color: var(--text-heading);
  font-family: var(--font-ui);
  font-size: 21.5px;
  font-weight: 800;
  letter-spacing: -0.03em;
}

.close-confirm-content p:not(.close-confirm-kicker) {
  margin: 0.75rem 0 0;
  color: var(--text-secondary);
  font-size: var(--text-sm);
  font-weight: 600;
  line-height: 1.75;
}

.close-confirm-actions {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 0.75rem;
  margin-top: 1.35rem;
}

.close-confirm-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.45rem;
  min-height: 2.7rem;
  padding: 0 1rem;
  border-radius: 0.85rem;
  font-family: var(--font-ui);
  font-size: var(--text-md);
  font-weight: 800;
  transition: transform var(--transition-fast), box-shadow var(--transition-fast), border-color var(--transition-fast), background var(--transition-fast);
}

.close-confirm-btn:hover:not(:disabled) {
  transform: translateY(-1px);
}

.close-confirm-btn:disabled {
  cursor: wait;
  opacity: 0.72;
}

.close-confirm-btn-ghost {
  border: 1px solid rgba(184, 149, 106, 0.22);
  background: rgba(255, 255, 255, 0.68);
  color: var(--text-secondary);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.8);
}

.close-confirm-btn-ghost:hover:not(:disabled) {
  border-color: rgba(184, 149, 106, 0.36);
  background: rgba(255, 255, 255, 0.92);
}

.close-confirm-btn-danger {
  border: 1px solid rgba(205, 95, 73, 0.32);
  background: linear-gradient(135deg, #e68067, #c95549);
  color: #fffaf5;
  box-shadow: 0 0.7rem 1.5rem rgba(201, 85, 73, 0.22);
}

.close-confirm-btn-danger:hover:not(:disabled) {
  background: linear-gradient(135deg, #ec8b72, #bf4b42);
  box-shadow: 0 0.85rem 1.75rem rgba(201, 85, 73, 0.28);
  color: #fffaf5;
}

.close-confirm-spinner {
  width: 0.9rem;
  height: 0.9rem;
  border: 2px solid rgba(255, 255, 255, 0.45);
  border-top-color: #fff;
  border-radius: 999px;
  animation: close-confirm-spin 0.75s linear infinite;
}

.close-confirm-fade-enter-active,
.close-confirm-fade-leave-active {
  transition: opacity var(--transition-normal);
}

.close-confirm-fade-enter-active .close-confirm-dialog,
.close-confirm-fade-leave-active .close-confirm-dialog {
  transition: transform var(--transition-normal), opacity var(--transition-normal);
}

.close-confirm-fade-enter-from,
.close-confirm-fade-leave-to {
  opacity: 0;
}

.close-confirm-fade-enter-from .close-confirm-dialog,
.close-confirm-fade-leave-to .close-confirm-dialog {
  opacity: 0;
  transform: translateY(14px) scale(0.94);
}

@keyframes close-confirm-spin {
  to {
    transform: rotate(360deg);
  }
}

.notification-permission-overlay {
  position: fixed;
  inset: 0;
  z-index: 121;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 1.5rem;
  background:
    radial-gradient(circle at 50% 38%, rgba(255, 247, 235, 0.36), transparent 24rem),
    rgba(37, 33, 29, 0.46);
  backdrop-filter: blur(12px);
}

.notification-permission-dialog {
  width: min(31rem, calc(100vw - 3rem));
  padding: 1.45rem;
  border: 1px solid rgba(184, 149, 106, 0.24);
  border-radius: 1.35rem;
  background:
    linear-gradient(180deg, rgba(255, 253, 249, 0.98), rgba(250, 244, 234, 0.97)),
    var(--surface);
  box-shadow:
    0 1.45rem 4rem rgba(39, 31, 24, 0.22),
    0 0.25rem 1rem rgba(184, 149, 106, 0.14),
    inset 0 1px 0 rgba(255, 255, 255, 0.82);
}

.notification-permission-icon {
  display: grid;
  place-items: center;
  width: 3.6rem;
  height: 3.6rem;
  margin-bottom: 1rem;
  border-radius: 1.1rem;
  background: linear-gradient(145deg, rgba(246, 224, 190, 0.95), rgba(217, 166, 91, 0.26));
  color: #9a6530;
  box-shadow: 0 0.7rem 1.7rem rgba(154, 101, 48, 0.16);
}

.notification-permission-icon svg {
  width: 1.55rem;
  height: 1.55rem;
  fill: none;
  stroke: currentColor;
  stroke-width: 2;
  stroke-linecap: round;
  stroke-linejoin: round;
}

.notification-permission-kicker {
  margin: 0 0 0.45rem;
  color: #9a6530;
  font-size: var(--text-xs);
  font-weight: 850;
  letter-spacing: 0.08em;
}

.notification-permission-content h3 {
  margin: 0;
  color: var(--text-heading);
  font-family: var(--font-ui);
  font-size: 21.5px;
  font-weight: 850;
  letter-spacing: -0.03em;
}

.notification-permission-content p:not(.notification-permission-kicker) {
  margin: 0.75rem 0 0;
  color: var(--text-secondary);
  font-size: var(--text-sm);
  font-weight: 600;
  line-height: 1.7;
}

.notification-permission-status {
  display: inline-flex;
  padding: 0.34rem 0.62rem;
  border: 1px solid rgba(214, 139, 60, 0.22);
  border-radius: 999px;
  background: rgba(214, 139, 60, 0.1);
  color: #9a6530 !important;
}

.notification-permission-actions {
  display: flex;
  justify-content: flex-end;
  gap: 0.75rem;
  margin-top: 1.35rem;
}

.notification-permission-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.45rem;
  min-height: 2.55rem;
  padding: 0 1rem;
  border-radius: 0.85rem;
  font-family: var(--font-ui);
  font-size: var(--text-sm);
  font-weight: 850;
}

.notification-permission-btn-ghost {
  border: 1px solid rgba(184, 149, 106, 0.22);
  background: rgba(255, 255, 255, 0.68);
  color: var(--text-secondary);
}

.notification-permission-btn-primary {
  border: 1px solid rgba(214, 139, 60, 0.34);
  background: linear-gradient(135deg, #d9a65b, #b98545);
  color: #fffaf5;
  box-shadow: 0 0.7rem 1.4rem rgba(184, 124, 62, 0.22);
}

.notification-permission-btn-primary:hover:not(:disabled) {
  background: linear-gradient(135deg, #e0af69, #aa793c);
  color: #fffaf5;
}

.notification-permission-btn:disabled {
  cursor: wait;
  opacity: 0.72;
}

.notification-permission-spinner {
  width: 0.9rem;
  height: 0.9rem;
  border: 2px solid rgba(255, 255, 255, 0.45);
  border-top-color: #fff;
  border-radius: 999px;
  animation: close-confirm-spin 0.75s linear infinite;
}

.update-dialog-overlay {
  position: fixed;
  inset: 0;
  z-index: 120;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 1.5rem;
  background: rgba(37, 33, 29, 0.52);
  backdrop-filter: blur(10px);
}

.update-dialog {
  width: min(34rem, calc(100vw - 3rem));
  padding: 1.65rem;
  border-radius: var(--radius-lg);
  background: var(--surface);
  box-shadow: var(--shadow-modal);
  border: 1px solid rgba(184, 149, 106, 0.2);
}

.update-dialog h3 {
  margin: 0 0 0.7rem;
  font-family: var(--font-ui);
  font-size: var(--text-2xl);
  color: var(--text-heading);
}

.update-dialog-desc,
.update-description {
  margin: 0 0 1rem;
  color: var(--text-muted);
  line-height: 1.65;
}

.update-version-box {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 0.75rem;
  margin-bottom: 1rem;
}

.update-version-box > div {
  padding: 0.85rem 0.95rem;
  border-radius: var(--radius-sm);
  border: 1px solid rgba(184, 149, 106, 0.22);
  background: rgba(184, 149, 106, 0.1);
}

.update-version-box span,
.update-version-box strong {
  display: block;
}

.update-version-box span {
  margin-bottom: 0.35rem;
  color: var(--text-muted);
  font-size: var(--text-sm);
  font-weight: 600;
}

.update-version-box strong {
  color: var(--text-heading);
  font-size: var(--text-lg);
}

.update-progress-wrap {
  margin-top: 1rem;
}

.update-progress-meta {
  display: flex;
  justify-content: space-between;
  gap: 1rem;
  margin-bottom: 0.45rem;
  color: var(--text-muted);
  font-size: var(--text-sm);
  font-weight: 600;
}

.update-progress-meta .meta-title {
  max-width: 300px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.update-progress-track {
  height: 0.5rem;
  overflow: hidden;
  border-radius: 999px;
  background: rgba(184, 149, 106, 0.16);
}

.update-progress-bar {
  height: 100%;
  border-radius: inherit;
  background: linear-gradient(90deg, var(--primary), var(--primary-hover));
  transition: width 0.2s ease;
}

.update-dialog-message {
  margin-top: 0.8rem;
}

.modal-error,
.modal-success {
  padding: 0.7rem 0.85rem;
  border-radius: var(--radius-sm);
  font-size: var(--text-sm);
  font-weight: 600;
  line-height: 1.55;
}

.modal-error {
  color: #8a3b2f;
  background: rgba(199, 91, 91, 0.1);
  border: 1px solid rgba(199, 91, 91, 0.2);
  white-space: pre-wrap;
}

.modal-success {
  color: #4c6b3a;
  background: rgba(104, 153, 82, 0.12);
  border: 1px solid rgba(104, 153, 82, 0.22);
}

.update-restart-message {
  display: flex;
  justify-content: space-between;
  gap: 1rem;
}

.update-dialog-actions {
  display: flex;
  justify-content: flex-end;
  gap: 0.75rem;
  margin-top: 1rem;
}

@keyframes update-notice-nudge {
  0%,
  84%,
  100% {
    transform: translateY(0) scale(1);
  }
  88% {
    transform: translateY(-1px) scale(1.035);
  }
  92% {
    transform: translateY(0) scale(0.985);
  }
  96% {
    transform: translateY(-1px) scale(1.012);
  }
}

@keyframes update-dot-pulse {
  0%,
  84%,
  100% {
    box-shadow: 0 0 0 0 rgba(214, 139, 60, 0.34);
  }
  92% {
    box-shadow: 0 0 0 0.42rem rgba(214, 139, 60, 0);
  }
}

.modal-fade-enter-active,
.modal-fade-leave-active {
  transition: opacity var(--transition-normal);
}

.modal-fade-enter-active .update-dialog,
.modal-fade-leave-active .update-dialog {
  transition: transform var(--transition-normal), opacity var(--transition-normal);
}

.modal-fade-enter-from,
.modal-fade-leave-to {
  opacity: 0;
}

.modal-fade-enter-from .update-dialog,
.modal-fade-leave-to .update-dialog {
  opacity: 0;
  transform: translateY(12px) scale(0.96);
}

@media (max-height: 499px) {
  .app-shell {
    height: auto;
    min-height: 500px;
    overflow: visible;
  }
}
</style>
