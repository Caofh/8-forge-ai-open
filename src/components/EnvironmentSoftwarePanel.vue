<script setup lang="ts">
import { computed, nextTick, onMounted, ref } from 'vue'
import { bridge } from '@/bridge'
import { isIpcAvailable } from '@/bridge/client'
import { useToast } from '@/composables/useToast'
import CustomInstallModal from '@/components/CustomInstallModal.vue'
import LocalEnvironmentPanel from '@/components/LocalEnvironmentPanel.vue'
import LocalAppsPanel from '@/components/LocalAppsPanel.vue'
import {
  DEV_ENV_LIST_URL as DEV_ENV_LIST_ENDPOINT,
  SOFTWARE_LIST_URL as SOFTWARE_LIST_ENDPOINT,
} from '@shared/config/endpoints'

interface InstallListItem {
  id?: number | string
  name: string
  type?: string
}

interface DevEnvItem extends InstallListItem {
  shUrl: string
}

interface SoftwareItem extends InstallListItem {
  url: string
  app: string
}

/** 用户自定义的 sh 脚本安装项（存本机 localStorage，支持增删改查）。 */
interface CustomInstallItem {
  id: string
  name: string
  script: string
  createdAt: number
  updatedAt: number
}

const DEV_ENV_LIST_URL = DEV_ENV_LIST_ENDPOINT
const SOFTWARE_LIST_URL = SOFTWARE_LIST_ENDPOINT
const SOFTWARE_WEBSITE_URL = 'https://example.com/docs/software'
const INSTALL_DMG_SCRIPT_URL = 'https://example.com/scripts/install-dmg.sh'
const DEV_ENV_CACHE_KEY = '8-forge-ai:dev-env-list'
const SOFTWARE_CACHE_KEY = '8-forge-ai:software-list'
const CUSTOM_INSTALL_CACHE_KEY = '8-forge-ai:custom-install-list'
/**
 * 早期版本用于「记住上次所在 tab」的 localStorage 键。
 *
 * 现在每次进入模块都固定停在第一个 tab（安装），因此不再读写这个键；
 * 保留常量只为在挂载时清掉历史遗留值，避免旧数据一直留在用户机器上。
 */
const LEGACY_ACTIVE_TAB_CACHE_KEY = '8-forge-ai:environment-software-tab'
/** 自定义安装项的名称兜底前缀，例如「自定义安装 1」。 */
const CUSTOM_INSTALL_NAME_FALLBACK = '自定义命令'
/** 自定义安装项的数量上限，避免误操作写入过量脚本。 */
const CUSTOM_INSTALL_MAX = 200

/**
 * 面板内的三个 tab。
 *
 * 三个 tab 是同一件事的三个视角，因此放在同一个模块内切换，而不是拆成顶部三个模块：
 *  - install：「装什么」——远程脚本 / 自定义脚本的安装入口（原有内容，保持不动）；
 *  - environment：「装了什么」——本机已安装的开发环境（nvm / nrm / brew / 全局包）；
 *  - apps：「这台电脑装了什么软件」——/Applications 下的 .app 列表。
 */
type PanelTab = 'install' | 'environment' | 'apps'

const PANEL_TABS: Array<{ key: PanelTab; label: string }> = [
  { key: 'install', label: '环境·软件安装' },
  { key: 'environment', label: '本机已安装环境' },
  { key: 'apps', label: '本机已安装软件' },
]

// 本地兜底注入的开发环境卡片：远程静态 JSON 未包含时也始终保持展示。
const LOCAL_DEV_ENV_EXTRAS: DevEnvItem[] = [
  {
    id: 101,
    name: '安装python3.14.6环境',
    shUrl: 'https://example.com/scripts/install-python3.sh',
  },
  {
    id: 'pipx',
    name: 'pipx',
    shUrl: 'https://example.com/scripts/install-pipx.sh',
  },
]

const { show: showToast } = useToast()
const activeTab = ref<PanelTab>('install')
/** 子面板实例：点「刷新列表」时按当前 tab 转发给对应子面板刷新。 */
const localEnvironmentPanelRef = ref<InstanceType<typeof LocalEnvironmentPanel> | null>(null)
const localAppsPanelRef = ref<InstanceType<typeof LocalAppsPanel> | null>(null)
const devEnvList = ref<DevEnvItem[]>([])
const softwareList = ref<SoftwareItem[]>([])
const selectedDevEnvKeys = ref<Set<string>>(new Set())
const selectedSoftwareKeys = ref<Set<string>>(new Set())
const installingKey = ref('')
const batchInstallingGroup = ref<'environment' | 'software' | ''>('')
const loading = ref(false)
const loadWarning = ref('')

/** 自定义安装：本地持久化的脚本列表 + 弹窗状态。 */
const customInstallList = ref<CustomInstallItem[]>([])
const customInstallModalOpen = ref(false)
const customInstallEditingId = ref('')
const customInstallDraftName = ref('')
const customInstallDraftScript = ref('')
const customInstallRunningKey = ref('')
const customInstallDeleteId = ref('')

const customInstallModalMode = computed<'create' | 'edit'>(() => (customInstallEditingId.value ? 'edit' : 'create'))
const customInstallDeleteTarget = computed(() => customInstallList.value.find(item => item.id === customInstallDeleteId.value) || null)

const isBusy = computed(() => Boolean(installingKey.value || batchInstallingGroup.value || customInstallRunningKey.value))
const selectedDevEnvItems = computed(() => devEnvList.value.filter(item => selectedDevEnvKeys.value.has(itemKey(item))))
const installableSoftwareList = computed(() => softwareList.value.filter(item => item.type !== 'document'))
const selectedSoftwareItems = computed(() => installableSoftwareList.value.filter(item => selectedSoftwareKeys.value.has(itemKey(item))))
const allDevEnvSelected = computed(() => devEnvList.value.length > 0 && selectedDevEnvItems.value.length === devEnvList.value.length)
const allSoftwareSelected = computed(() => installableSoftwareList.value.length > 0 && selectedSoftwareItems.value.length === installableSoftwareList.value.length)

function itemKey(item: InstallListItem) {
  return String(item.id ?? item.name)
}

function shellQuote(value: string) {
  return `"${value.replace(/"/g, '\\"')}"`
}

function withCacheBust(url: string) {
  const separator = url.includes('?') ? '&' : '?'
  return `${url}${separator}r=${Date.now()}`
}

function buildDevEnvInstallCommand(item: DevEnvItem) {
  return `curl -fsSL ${shellQuote(withCacheBust(item.shUrl))} | bash`
}

function buildSoftwareInstallCommand(item: SoftwareItem) {
  return [
    `curl -fsSL ${shellQuote(withCacheBust(INSTALL_DMG_SCRIPT_URL))} | bash -s --`,
    `--url ${shellQuote(item.url)}`,
    `--app ${shellQuote(item.app)}`,
    `--name ${shellQuote(item.name)}`,
  ].join(' ')
}

function normalizeDevEnvList(value: unknown): DevEnvItem[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((raw, index) => {
    if (!raw || typeof raw !== 'object') return []
    const item = raw as Partial<DevEnvItem>
    if (typeof item.name !== 'string' || typeof item.shUrl !== 'string') return []
    const name = item.name.trim()
    const shUrl = item.shUrl.trim()
    return name && shUrl ? [{ id: index + 1, name, shUrl }] : []
  })
}

function normalizeSoftwareList(value: unknown): SoftwareItem[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((raw, index) => {
    if (!raw || typeof raw !== 'object') return []
    const item = raw as Partial<SoftwareItem>
    if (typeof item.name !== 'string' || typeof item.url !== 'string' || typeof item.app !== 'string') return []
    const name = item.name.trim()
    const url = item.url.trim()
    const app = item.app.trim()
    if (!name || !url || !app) return []
    return [{
      id: index + 1,
      name,
      url,
      app,
      ...(item.type ? { type: item.type } : {}),
    }]
  })
}

function readCache<T>(key: string, normalize: (value: unknown) => T[]) {
  try {
    return normalize(JSON.parse(localStorage.getItem(key) || '[]'))
  } catch {
    return []
  }
}

function writeCache(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value))
  } catch {
    // Storage may be unavailable in privacy-restricted browser contexts.
  }
}

// ---------------------------------------------------------------------------
// 自定义安装（本地持久化，支持增删改查）
// ---------------------------------------------------------------------------

function normalizeCustomInstallList(value: unknown): CustomInstallItem[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((raw) => {
    if (!raw || typeof raw !== 'object') return []
    const item = raw as Partial<CustomInstallItem>
    if (typeof item.name !== 'string' || typeof item.script !== 'string') return []
    const script = item.script.trim()
    if (!script) return []
    const now = Date.now()
    const createdAt = typeof item.createdAt === 'number' ? item.createdAt : now
    return [{
      id: typeof item.id === 'string' && item.id ? item.id : `custom-${createdAt}-${Math.random().toString(36).slice(2, 8)}`,
      name: item.name.trim() || CUSTOM_INSTALL_NAME_FALLBACK,
      script,
      createdAt,
      updatedAt: typeof item.updatedAt === 'number' ? item.updatedAt : createdAt,
    }]
  }).slice(0, CUSTOM_INSTALL_MAX)
}

function loadCustomInstallList() {
  customInstallList.value = readCache(CUSTOM_INSTALL_CACHE_KEY, normalizeCustomInstallList)
}

function persistCustomInstallList() {
  writeCache(CUSTOM_INSTALL_CACHE_KEY, customInstallList.value)
}

/** 生成不重复的默认名称，例如「自定义命令 2」。 */
function nextCustomInstallName() {
  const used = new Set(customInstallList.value.map(item => item.name))
  for (let index = 1; index <= CUSTOM_INSTALL_MAX + 1; index += 1) {
    const candidate = `${CUSTOM_INSTALL_NAME_FALLBACK} ${index}`
    if (!used.has(candidate)) return candidate
  }
  return `${CUSTOM_INSTALL_NAME_FALLBACK} ${Date.now()}`
}

function openCustomInstallCreate() {
  customInstallEditingId.value = ''
  customInstallDraftName.value = ''
  customInstallDraftScript.value = ''
  customInstallModalOpen.value = true
}

function openCustomInstallEdit(item: CustomInstallItem) {
  customInstallEditingId.value = item.id
  customInstallDraftName.value = item.name
  customInstallDraftScript.value = item.script
  customInstallModalOpen.value = true
}

/** 复制一条自定义安装：弹窗预填原内容，名称自动加「副本」，确定后生成新的一条。 */
function openCustomInstallDuplicate(item: CustomInstallItem) {
  customInstallEditingId.value = ''
  customInstallDraftName.value = `${item.name} 副本`
  customInstallDraftScript.value = item.script
  customInstallModalOpen.value = true
}

function closeCustomInstallModal() {
  customInstallModalOpen.value = false
  customInstallEditingId.value = ''
  customInstallDraftName.value = ''
  customInstallDraftScript.value = ''
}

function submitCustomInstall(payload: { name: string; script: string }) {
  const script = payload.script.trim()
  if (!script) {
    showToast('脚本内容不能为空', 'info')
    return
  }

  const now = Date.now()
  const editingId = customInstallEditingId.value
  const fallbackName = nextCustomInstallName()
  const name = payload.name.trim() || (editingId
    ? customInstallList.value.find(item => item.id === editingId)?.name || fallbackName
    : fallbackName)

  if (editingId) {
    const target = customInstallList.value.find(item => item.id === editingId)
    if (!target) {
      showToast('该自定义安装已不存在，请重新添加', 'error')
      closeCustomInstallModal()
      return
    }
    target.name = name
    target.script = script
    target.updatedAt = now
    // 修改后置顶，方便确认改完的结果。
    customInstallList.value = [target, ...customInstallList.value.filter(item => item.id !== editingId)]
    showToast(`已更新自定义安装「${name}」`)
  } else {
    if (customInstallList.value.length >= CUSTOM_INSTALL_MAX) {
      showToast(`自定义安装最多 ${CUSTOM_INSTALL_MAX} 条，请先删除多余项`, 'error')
      return
    }
    customInstallList.value = [{
      id: `custom-${now}-${Math.random().toString(36).slice(2, 8)}`,
      name,
      script,
      createdAt: now,
      updatedAt: now,
    }, ...customInstallList.value]
    showToast(`已添加到自定义安装「${name}」`)
  }

  persistCustomInstallList()
  closeCustomInstallModal()
}

/** 执行自定义安装：与内置卡片一致，在独立终端里跑脚本。 */
async function runCustomInstall(item: CustomInstallItem) {
  if (isBusy.value || customInstallRunningKey.value) return
  customInstallRunningKey.value = item.id
  const opened = await openTerminal(item.script, `安装 ${item.name}`)
  if (opened) showToast(`已在独立终端中开始执行 ${item.name}`)
  customInstallRunningKey.value = ''
}

function requestDeleteCustomInstall(item: CustomInstallItem) {
  customInstallDeleteId.value = item.id
}

function cancelDeleteCustomInstall() {
  customInstallDeleteId.value = ''
}

function confirmDeleteCustomInstall() {
  const target = customInstallList.value.find(item => item.id === customInstallDeleteId.value)
  if (!target) {
    customInstallDeleteId.value = ''
    return
  }
  customInstallList.value = customInstallList.value.filter(item => item.id !== target.id)
  customInstallDeleteId.value = ''
  persistCustomInstallList()
  showToast(`已删除自定义安装「${target.name}」`)
}

function customInstallSubtitle(item: CustomInstallItem) {
  const line = item.script.split('\n').map(text => text.trim()).find(Boolean) || ''
  return line || '在独立终端中执行自定义 Shell 脚本。'
}

function customScriptLineCount(script: string) {
  return script.split('\n').length
}

// ---------------------------------------------------------------------------
// 面板内 tab 切换
// ---------------------------------------------------------------------------

/**
 * 面板内 tab 的初始 tab 固定为第一个（安装）。
 *
 * 早期版本把上次所在 tab 记在 localStorage 里，再从别处切回来会「莫名」停在上次的 tab
 * （从顶部「环境-软件」进来时看到的不是首页），因此不再恢复记忆值，只清理遗留数据。
 */
function resetActiveTab() {
  activeTab.value = PANEL_TABS[0].key
  try {
    localStorage.removeItem(LEGACY_ACTIVE_TAB_CACHE_KEY)
  } catch {
    // localStorage 不可用时无需处理：本来也没有要清理的值
  }
}

/**
 * 切换 tab。
 *
 * 只需切状态：三个 tab 的内容用 v-if / v-else 分支渲染，切走即卸载、切回即重新挂载，
 * 子面板在 onMounted 里自己会拉一次数据，因此这里不再重复触发刷新。
 * 想让数据强制重扫（例如刚在终端里装完东西）由顶部「刷新本机」按钮负责。
 *
 * 注意：这里**不写** localStorage——tab 只在本次会话内有效，下次进模块回到第一个 tab。
 */
function switchTab(tab: PanelTab) {
  if (activeTab.value === tab) return
  activeTab.value = tab
  // 切到本机 tab：子面板会重新挂载并立即开始扫描，先手动置为加载态，
  // 否则这一帧顶部按钮还显示可点的「刷新本机」，下一帧才变「加载中…」。
  if (tab !== 'install') localPanelLoading.value = true
  // 内容区是独立的滚动容器（头部固定），不重置会沿用上一个 tab 的滚动位置，
  // 切过去第一眼可能已经停在中间。等新内容渲染后归零。
  void nextTick(() => {
    if (installerScrollRef.value) installerScrollRef.value.scrollTop = 0
  })
}

/** 内容滚动区（头部固定，只有它自身滚动） */
const installerScrollRef = ref<HTMLElement | null>(null)

/**
 * 子面板的加载状态。两个本机 tab 的数据在主进程里扫描，需要 1 秒左右；
 * 期间它们自己会渲染骨架屏，这里同步一份，用来驱动顶部按钮的转圈与文案。
 */
const localPanelLoading = ref(false)

/**
 * 当前 tab 是否正在加载。
 *
 * 安装 tab 看自己的 loading；两个本机 tab 由子面板通过 update:loading 冒泡上来——
 * 子面板的 loading 初值就是 true，切 tab 的那一帧按钮直接是「加载中…」，
 * 不用等它挂载后才收到通知。
 */
const isActiveTabLoading = computed(() => {
  if (activeTab.value === 'install') return loading.value
  return localPanelLoading.value
})

/** 子面板通过 update:loading 同步自己的加载状态。 */
function setLocalPanelLoading(value: boolean) {
  localPanelLoading.value = value
}

/**
 * 顶部「刷新列表」按钮：安装 tab 刷新远程列表，两个本机 tab 刷新本机扫描。
 *
 * 本机扫描在主进程有 30 秒缓存，这里统一走 force 强制重扫——
 * 用户主动点刷新，语义就是「我刚装了东西，现在重新看一遍」。
 */
function refreshActiveTab() {
  if (activeTab.value === 'install') {
    void loadLists()
    return
  }
  // 本机扫描要 1 秒左右，先把加载态置上，按钮立刻变「加载中…」，
  // 而不是等子面板 emit 上来（那是 watch 的下一微任务）才有反馈。
  const panelLoading = activeTab.value === 'environment'
    ? () => localEnvironmentPanelRef.value?.refresh()
    : () => localAppsPanelRef.value?.refresh()
  localPanelLoading.value = true
  void panelLoading()
}

/** 顶部刷新按钮的文案：三个 tab 各自的数据源不同，文案跟着当前 tab 走。 */
const refreshButtonLabel = computed(() => {
  if (isActiveTabLoading.value) return '加载中…'
  return activeTab.value === 'install' ? '刷新列表' : '刷新本机'
})

/** hero 标题与说明跟着 tab 走：三个 tab 的语义不同，统一说「软件安装」会误导。 */
const heroCopy = computed(() => {
  if (activeTab.value === 'environment') {
    return {
      kicker: 'MACOS SETUP',
      title: '本机已安装环境',
      desc: '这台电脑上已经装好的开发环境：命令行工具、nvm 版本、nrm 镜像源、Homebrew 与全局 Node 包。',
    }
  }
  if (activeTab.value === 'apps') {
    return {
      kicker: 'MACOS SETUP',
      title: '本机已安装软件',
      desc: '这台电脑上已经装好的 macOS 应用，来自 /Applications 与 ~/Applications。',
    }
  }
  return {
    kicker: 'MACOS SETUP',
    title: '环境 · 软件安装',
    desc: '选择开发环境或常用软件，在独立终端中完成自动安装。',
  }
})

function mergeDevEnvList(localList: DevEnvItem[], onlineList: DevEnvItem[]) {
  const result: DevEnvItem[] = []
  const seen = new Set<string>()
  for (const item of [...LOCAL_DEV_ENV_EXTRAS, ...localList, ...onlineList]) {
    const key = item.shUrl ? `url:${item.shUrl}` : `name:${item.name}`
    if (seen.has(key)) continue
    seen.add(key)
    result.push({ ...item, id: result.length + 1 })
  }
  return result
}

function mergeSoftwareList(localList: SoftwareItem[], onlineList: SoftwareItem[]) {
  const result: SoftwareItem[] = []
  const seen = new Set<string>()
  for (const item of [...localList, ...onlineList]) {
    const key = `url:${item.url}|app:${item.app}|name:${item.name}`
    if (seen.has(key)) continue
    seen.add(key)
    result.push({ ...item, id: result.length + 1 })
  }
  return result
}

async function fetchJson(url: string) {
  const response = await fetch(withCacheBust(url), { cache: 'no-store' })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  return response.json() as Promise<unknown>
}

async function loadLists() {
  if (loading.value) return
  loading.value = true
  loadWarning.value = ''

  const cachedDevEnv = readCache(DEV_ENV_CACHE_KEY, normalizeDevEnvList)
  const cachedSoftware = readCache(SOFTWARE_CACHE_KEY, normalizeSoftwareList)
  const [devEnvResult, softwareResult] = await Promise.allSettled([
    fetchJson(DEV_ENV_LIST_URL),
    fetchJson(SOFTWARE_LIST_URL),
  ])

  const onlineDevEnv = devEnvResult.status === 'fulfilled' ? normalizeDevEnvList(devEnvResult.value) : []
  const onlineSoftware = softwareResult.status === 'fulfilled' ? normalizeSoftwareList(softwareResult.value) : []
  devEnvList.value = onlineDevEnv.length ? mergeDevEnvList(cachedDevEnv, onlineDevEnv) : mergeDevEnvList(cachedDevEnv, [])
  softwareList.value = onlineSoftware.length ? mergeSoftwareList(cachedSoftware, onlineSoftware) : cachedSoftware
  writeCache(DEV_ENV_CACHE_KEY, devEnvList.value)
  writeCache(SOFTWARE_CACHE_KEY, softwareList.value)

  if (devEnvResult.status === 'rejected' || softwareResult.status === 'rejected') {
    loadWarning.value = '部分在线列表加载失败，已展示本机缓存内容。'
  }
  loading.value = false
}

type SelectionGroup = 'environment' | 'software'

function selectionSet(group: SelectionGroup) {
  return group === 'environment' ? selectedDevEnvKeys.value : selectedSoftwareKeys.value
}

function replaceSelection(group: SelectionGroup, next: Set<string>) {
  if (group === 'environment') selectedDevEnvKeys.value = next
  else selectedSoftwareKeys.value = next
}

function toggleSelection(item: InstallListItem, group: SelectionGroup) {
  if (isBusy.value || item.type === 'document') return
  const key = itemKey(item)
  const next = new Set(selectionSet(group))
  if (next.has(key)) next.delete(key)
  else next.add(key)
  replaceSelection(group, next)
}

function setSelected(item: InstallListItem, selected: boolean, group: SelectionGroup) {
  if (isBusy.value || item.type === 'document') return
  const next = new Set(selectionSet(group))
  if (selected) next.add(itemKey(item))
  else next.delete(itemKey(item))
  replaceSelection(group, next)
}

function toggleAll(items: InstallListItem[], selected: boolean, group: SelectionGroup) {
  if (isBusy.value) return
  replaceSelection(group, selected
    ? new Set(items.filter(item => item.type !== 'document').map(itemKey))
    : new Set())
}

async function openTerminal(command: string, title: string) {
  if (!isIpcAvailable()) {
    showToast('请在桌面客户端中使用', 'info')
    return false
  }
  try {
    await bridge.app.openTerminalCommand({ command, title })
    return true
  } catch (error) {
    showToast(error instanceof Error ? error.message : String(error), 'error')
    return false
  }
}

async function installDevEnv(item: DevEnvItem) {
  if (isBusy.value) return
  installingKey.value = `environment:${itemKey(item)}`
  const opened = await openTerminal(buildDevEnvInstallCommand(item), `安装 ${item.name}`)
  if (opened) showToast(`已在独立终端中开始安装 ${item.name}`)
  installingKey.value = ''
}

async function installSoftware(item: SoftwareItem) {
  if (isBusy.value) return
  installingKey.value = `software:${itemKey(item)}`
  if (item.type === 'document') {
    try {
      await bridge.app.openExternal(item.url)
      showToast(`已在浏览器中打开 ${item.name}`)
    } catch (error) {
      showToast(error instanceof Error ? error.message : `${item.name} 打开链接失败`, 'error')
    } finally {
      installingKey.value = ''
    }
    return
  }

  const opened = await openTerminal(buildSoftwareInstallCommand(item), `安装 ${item.name}`)
  if (opened) showToast(`已在独立终端中开始安装 ${item.name}`)
  installingKey.value = ''
}

function sleep(ms: number) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

async function batchInstall<T extends InstallListItem>(
  group: 'environment' | 'software',
  items: T[],
  commandBuilder: (item: T) => string,
) {
  if (!items.length || isBusy.value) return
  batchInstallingGroup.value = group
  let successCount = 0
  const failedNames: string[] = []

  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]
    const opened = await openTerminal(commandBuilder(item), `安装 ${item.name}`)
    if (opened) successCount += 1
    else failedNames.push(item.name)
    if (index < items.length - 1) await sleep(300)
  }

  const entityLabel = group === 'environment' ? '工具' : '软件'
  if (successCount === items.length) {
    showToast(`已为 ${successCount} 个${entityLabel}打开独立终端`)
  } else if (successCount > 0) {
    showToast(`已打开 ${successCount} 个终端，${failedNames.length} 个失败：${failedNames.join('、')}`, 'info')
  } else {
    showToast('批量安装失败，未能打开终端', 'error')
  }
  batchInstallingGroup.value = ''
}

async function openSoftwareWebsites() {
  try {
    await bridge.app.openExternal(SOFTWARE_WEBSITE_URL)
  } catch (error) {
    showToast(error instanceof Error ? error.message : '打开软件官网失败', 'error')
  }
}

function initials(name: string) {
  const words = name.replace(/[^a-zA-Z0-9\u4e00-\u9fa5]+/g, ' ').trim().split(/\s+/)
  if (words.length > 1) return words.slice(0, 2).map(word => word[0]).join('').toUpperCase()
  return Array.from(name).slice(0, 2).join('').toUpperCase()
}

onMounted(() => {
  resetActiveTab()
  loadCustomInstallList()
  void loadLists()
})
</script>

<template>
  <main class="installer-panel">
    <!--
      头部（hero + 面板 tab）固定在顶部，只有下面的内容区滚动。
      之前两者同在一个 .installer-scroll 里，滚动时整屏一起上移，
      现在拆成 flex 列：header 固定、scroll 单独承载溢出。
    -->
    <div class="installer-header">
      <section class="installer-hero">
        <div>
          <span class="installer-kicker">{{ heroCopy.kicker }}</span>
          <h2>{{ heroCopy.title }}</h2>
          <p>{{ heroCopy.desc }}</p>
        </div>
        <div class="installer-hero-actions">
          <button
            type="button"
            class="refresh-list-btn"
            :disabled="isActiveTabLoading || isBusy"
            :aria-busy="isActiveTabLoading"
            :title="activeTab === 'install' ? '重新拉取在线安装列表' : '重新扫描本机（跳过 30 秒缓存）'"
            @click="refreshActiveTab"
          >
            <svg v-if="!isActiveTabLoading" viewBox="0 0 24 24" aria-hidden="true">
              <path d="M20 12a8 8 0 1 1-2.34-5.66" />
              <path d="M20 4v5h-5" />
            </svg>
            <!-- 刷新按钮自己也转圈：数据在扫的时候，用户点不到「刷新本机」，得看到它在干活 -->
            <span v-else class="refresh-spinner" aria-hidden="true"></span>
            {{ refreshButtonLabel }}
          </button>
          <button
            v-if="activeTab === 'install'"
            type="button"
            class="custom-install-btn"
            :disabled="isBusy"
            @click="openCustomInstallCreate"
          >
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M12 5v14" />
              <path d="M5 12h14" />
            </svg>
            自定义
          </button>
        </div>
      </section>

      <!-- 面板内 tab：安装 / 本机已安装 / 本机已安装软件 -->
      <div class="panel-tabs" role="tablist" aria-label="环境与软件视图">
        <button
          v-for="tab in PANEL_TABS"
          :key="tab.key"
          type="button"
          role="tab"
          :aria-selected="activeTab === tab.key"
          :class="{ active: activeTab === tab.key }"
          @click="switchTab(tab.key)"
        >
          {{ tab.label }}
        </button>
      </div>
    </div>

    <!-- 内容滚动区：只有这一块随滚轮移动 -->
    <div ref="installerScrollRef" class="installer-scroll">
      <p v-if="activeTab === 'install' && loadWarning" class="load-warning">{{ loadWarning }}</p>

      <section v-if="activeTab === 'install'" class="install-group custom-group">
        <div class="group-heading">
          <div class="group-heading-copy">
            <span class="group-icon custom-icon" aria-hidden="true">
              <svg viewBox="0 0 24 24"><path d="M8 5 3 12l5 7M16 5l5 7-5 7M14 4l-4 16"/></svg>
            </span>
            <div>
              <div class="group-title-row">
                <h3>自定义安装</h3>
                <span class="count-badge">{{ customInstallList.length }} 项</span>
              </div>
              <p>你自己维护的 Shell 脚本，可在独立终端中执行，支持新增、编辑、复制与删除。</p>
            </div>
          </div>
          <div class="group-actions">
            <button type="button" class="custom-group-add-btn" :disabled="isBusy" @click="openCustomInstallCreate">
              新增自定义
            </button>
          </div>
        </div>

        <div v-if="customInstallList.length" class="install-grid custom-grid">
          <article
            v-for="item in customInstallList"
            :key="item.id"
            class="install-card custom-card"
          >
            <div class="card-topline">
              <span class="item-avatar custom-avatar">{{ initials(item.name) }}</span>
              <span class="item-kind">自定义脚本</span>
            </div>
            <h4>{{ item.name }}</h4>
            <p :title="customInstallSubtitle(item)">{{ customInstallSubtitle(item) }}</p>
            <span class="custom-card-meta">{{ customScriptLineCount(item.script) }} 行脚本</span>
            <button type="button" class="install-btn" :disabled="isBusy" @click.stop="runCustomInstall(item)">
              <span v-if="customInstallRunningKey === item.id" class="mini-spinner"></span>
              {{ customInstallRunningKey === item.id ? '正在打开…' : '安装' }}
            </button>
            <div class="custom-card-tools">
              <button type="button" class="custom-tool-btn" :disabled="isBusy" @click="openCustomInstallEdit(item)">编辑</button>
              <button type="button" class="custom-tool-btn" :disabled="isBusy" @click="openCustomInstallDuplicate(item)">复制</button>
              <button type="button" class="custom-tool-btn is-danger" :disabled="isBusy" @click="requestDeleteCustomInstall(item)">删除</button>
            </div>
          </article>
        </div>
        <div v-else class="empty-list custom-empty">
          <p>还没有自定义安装，点击右上角「自定义」新增一个 Shell 脚本。</p>
          <button type="button" class="custom-empty-btn" :disabled="isBusy" @click="openCustomInstallCreate">新增自定义</button>
        </div>
      </section>

      <section v-if="activeTab === 'install'" class="install-group">
        <div class="group-heading">
          <div class="group-heading-copy">
            <span class="group-icon environment-icon" aria-hidden="true">
              <svg viewBox="0 0 24 24"><path d="M12 3v3M12 18v3M4.22 4.22l2.12 2.12M17.66 17.66l2.12 2.12M3 12h3M18 12h3M4.22 19.78l2.12-2.12M17.66 6.34l2.12-2.12"/><circle cx="12" cy="12" r="4"/></svg>
            </span>
            <div>
              <div class="group-title-row">
                <h3>环境安装</h3>
                <span class="count-badge">{{ devEnvList.length }} 项</span>
              </div>
              <p>安装 Homebrew、Git、Node.js、pnpm 等开发环境工具。</p>
            </div>
          </div>
          <div class="group-actions">
            <label class="select-all-control">
              <input
                type="checkbox"
                :checked="allDevEnvSelected"
                :disabled="isBusy || !devEnvList.length"
                @change="toggleAll(devEnvList, ($event.target as HTMLInputElement).checked, 'environment')"
              />
              <span>全选</span>
            </label>
            <button
              type="button"
              class="batch-btn"
              :disabled="isBusy || !selectedDevEnvItems.length"
              @click="batchInstall('environment', selectedDevEnvItems, buildDevEnvInstallCommand)"
            >
              {{ batchInstallingGroup === 'environment' ? '正在打开…' : `批量安装${selectedDevEnvItems.length ? ` (${selectedDevEnvItems.length})` : ''}` }}
            </button>
          </div>
        </div>

        <div v-if="devEnvList.length" class="install-grid">
          <article
            v-for="item in devEnvList"
            :key="itemKey(item)"
            class="install-card is-selectable"
            :class="{ selected: selectedDevEnvKeys.has(itemKey(item)) }"
            @click="toggleSelection(item, 'environment')"
          >
            <div class="card-topline">
              <label class="item-checkbox" @click.stop>
                <input
                  type="checkbox"
                  :checked="selectedDevEnvKeys.has(itemKey(item))"
                  :disabled="isBusy"
                  :aria-label="`选择 ${item.name}`"
                  @change="setSelected(item, ($event.target as HTMLInputElement).checked, 'environment')"
                />
              </label>
              <span class="item-avatar environment-avatar">{{ initials(item.name) }}</span>
              <span class="item-kind">开发环境</span>
            </div>
            <h4>{{ item.name }}</h4>
            <p>通过远程 Shell 脚本在 macOS 终端中安装。</p>
            <button type="button" class="install-btn" :disabled="isBusy" @click.stop="installDevEnv(item)">
              <span v-if="installingKey === `environment:${itemKey(item)}`" class="mini-spinner"></span>
              {{ installingKey === `environment:${itemKey(item)}` ? '正在打开…' : '安装' }}
            </button>
          </article>
        </div>
        <div v-else-if="!loading" class="empty-list">暂无可用开发环境</div>
      </section>

      <section v-if="activeTab === 'install'" class="install-group software-group">
        <div class="group-heading">
          <div class="group-heading-copy">
            <span class="group-icon software-icon" aria-hidden="true">
              <svg viewBox="0 0 24 24"><rect x="4" y="4" width="16" height="16" rx="4"/><path d="M9 9h6v6H9zM9 2v2M15 2v2M9 20v2M15 20v2M2 9h2M2 15h2M20 9h2M20 15h2"/></svg>
            </span>
            <div>
              <div class="group-title-row">
                <h3>软件安装</h3>
                <span class="count-badge">{{ softwareList.length }} 项</span>
              </div>
              <p>自动下载并安装常用 macOS 软件，文档类项目会打开下载页面。</p>
            </div>
          </div>
          <div class="group-actions">
            <button type="button" class="website-link" @click="openSoftwareWebsites">各个软件官网 ↗</button>
            <label class="select-all-control">
              <input
                type="checkbox"
                :checked="allSoftwareSelected"
                :disabled="isBusy || !installableSoftwareList.length"
                @change="toggleAll(installableSoftwareList, ($event.target as HTMLInputElement).checked, 'software')"
              />
              <span>全选</span>
            </label>
            <button
              type="button"
              class="batch-btn"
              :disabled="isBusy || !selectedSoftwareItems.length"
              @click="batchInstall('software', selectedSoftwareItems, buildSoftwareInstallCommand)"
            >
              {{ batchInstallingGroup === 'software' ? '正在打开…' : `批量安装${selectedSoftwareItems.length ? ` (${selectedSoftwareItems.length})` : ''}` }}
            </button>
          </div>
        </div>

        <div v-if="softwareList.length" class="install-grid software-grid">
          <article
            v-for="item in softwareList"
            :key="itemKey(item)"
            class="install-card"
            :class="{ 'is-selectable': item.type !== 'document', selected: selectedSoftwareKeys.has(itemKey(item)) }"
            @click="item.type !== 'document' && toggleSelection(item, 'software')"
          >
            <div class="card-topline">
              <label v-if="item.type !== 'document'" class="item-checkbox" @click.stop>
                <input
                  type="checkbox"
                  :checked="selectedSoftwareKeys.has(itemKey(item))"
                  :disabled="isBusy"
                  :aria-label="`选择 ${item.name}`"
                  @change="setSelected(item, ($event.target as HTMLInputElement).checked, 'software')"
                />
              </label>
              <span v-else class="document-mark" aria-hidden="true">↗</span>
              <span class="item-avatar software-avatar">{{ initials(item.name) }}</span>
              <span class="item-kind">{{ item.type === 'document' ? '下载页面' : '应用软件' }}</span>
            </div>
            <h4>{{ item.name }}</h4>
            <p>{{ item.type === 'document' ? '打开官方或说明页面，按照页面指引下载。' : `安装至 ${item.app}` }}</p>
            <button type="button" class="install-btn" :disabled="isBusy" @click.stop="installSoftware(item)">
              <span v-if="installingKey === `software:${itemKey(item)}`" class="mini-spinner"></span>
              {{ installingKey === `software:${itemKey(item)}` ? '正在打开…' : item.type === 'document' ? '打开' : '安装' }}
            </button>
          </article>
        </div>
        <div v-else-if="!loading" class="empty-list">暂无可用软件</div>
      </section>

      <LocalEnvironmentPanel
        v-if="activeTab === 'environment'"
        ref="localEnvironmentPanelRef"
        @update:loading="setLocalPanelLoading"
      />

      <LocalAppsPanel
        v-if="activeTab === 'apps'"
        ref="localAppsPanelRef"
        @update:loading="setLocalPanelLoading"
      />
    </div>

    <CustomInstallModal
      :open="customInstallModalOpen"
      :mode="customInstallModalMode"
      :initial-name="customInstallDraftName"
      :initial-script="customInstallDraftScript"
      @close="closeCustomInstallModal"
      @submit="submitCustomInstall"
    />

    <Teleport to="body">
      <Transition name="modal-fade">
        <div v-if="customInstallDeleteTarget" class="custom-delete-overlay" @mousedown.self="cancelDeleteCustomInstall">
          <section class="custom-delete-modal" role="dialog" aria-modal="true">
            <p class="custom-delete-eyebrow">删除自定义安装</p>
            <h3>确认删除「{{ customInstallDeleteTarget.name }}」？</h3>
            <p class="custom-delete-desc">删除后该脚本将从「自定义安装」模块中移除，且无法恢复。</p>
            <footer class="custom-delete-actions">
              <button type="button" @click="cancelDeleteCustomInstall">取消</button>
              <button type="button" class="custom-delete-primary" @click="confirmDeleteCustomInstall">删除</button>
            </footer>
          </section>
        </div>
      </Transition>
    </Teleport>
  </main>
</template>

<style scoped>
.installer-panel {
  /* 纵向 flex：头部固定高度、内容区吃掉剩余空间并自行滚动 */
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  overflow: hidden;
  /* 全出血：去掉外层卡片描边/圆角/投影 */
  border: none;
  border-radius: 0;
  background: rgba(253, 252, 250, 0.72);
  box-shadow: none;
}

/*
 * 固定头部：hero + 面板 tab 不参与滚动，避免整屏跟着滚轮一起动。
 * 用一条细线与下方滚动区分开，滚动内容不会盖到头部。
 */
.installer-header {
  flex-shrink: 0;
  padding: 1.35rem 1.75rem 0;
  background: rgba(253, 252, 250, 0.94);
  border-bottom: 1px solid rgba(158, 142, 122, 0.14);
}

.installer-scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  /* 横向留白与头部一致，上下略收（头部已自带上方留白与下边框） */
  padding: 1.15rem 1.75rem 2.5rem;
}

.installer-hero,
.group-heading,
.group-heading-copy,
.group-title-row,
.group-actions,
.card-topline {
  display: flex;
  align-items: center;
}

.installer-hero {
  justify-content: space-between;
  gap: 1.5rem;
  margin-bottom: 1.35rem;
  padding: 1.35rem 1.5rem;
  border: 1px solid rgba(184, 149, 106, 0.19);
  border-radius: var(--radius-lg);
  background:
    radial-gradient(circle at 82% 10%, rgba(219, 187, 142, 0.2), transparent 17rem),
    linear-gradient(135deg, rgba(255, 253, 249, 0.98), rgba(245, 238, 226, 0.88));
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.9);
}

.installer-hero > div:first-child {
  min-width: 0;
  flex: 1;
}

.installer-hero-actions {
  display: flex;
  align-items: center;
  gap: 0.6rem;
  flex-shrink: 0;
}

.installer-kicker {
  color: var(--primary-hover);
  font-size: var(--text-2xs);
  font-weight: 800;
  letter-spacing: 0.14em;
}

.installer-hero h2 {
  margin: 0.22rem 0 0.3rem;
  font-family: var(--font-ui);
  font-size: 25px;
  letter-spacing: -0.035em;
}

.installer-hero p,
.group-heading p,
.install-card p {
  margin: 0;
  color: var(--text-muted);
}

.installer-hero p {
  font-size: var(--text-md);
}

.refresh-list-btn,
.website-link,
.batch-btn,
.install-btn {
  white-space: nowrap;
}

.refresh-list-btn,
.custom-install-btn,
.custom-group-add-btn {
  display: inline-flex;
  align-items: center;
  gap: 0.4rem;
}

.refresh-list-btn {
  border-color: rgba(184, 149, 106, 0.24);
  background: rgba(255, 255, 255, 0.72);
}

/* 刷新中的转圈：替换按钮里的刷新图标，占位大小与图标一致，文案不会跳 */
.refresh-spinner {
  width: 1rem;
  height: 1rem;
  flex: 0 0 auto;
  border: 2px solid rgba(154, 125, 88, 0.25);
  border-top-color: currentColor;
  border-radius: 999px;
  animation: refreshSpin 0.7s linear infinite;
}

@keyframes refreshSpin {
  to { transform: rotate(360deg); }
}

@media (prefers-reduced-motion: reduce) {
  .refresh-spinner {
    animation: none;
  }
}

.refresh-list-btn svg,
.custom-install-btn svg {
  width: 1rem;
  height: 1rem;
  fill: none;
  stroke: currentColor;
  stroke-width: 2;
  stroke-linecap: round;
  stroke-linejoin: round;
}

.custom-install-btn {
  border-color: rgba(154, 125, 88, 0.38);
  background: linear-gradient(135deg, #b8956a, #9a7d58);
  color: #fffdf8;
  box-shadow: 0 0.45rem 1.1rem rgba(154, 125, 88, 0.18);
}

.custom-install-btn:hover:not(:disabled) {
  color: #fff;
}

.custom-group-add-btn {
  border-color: rgba(184, 149, 106, 0.3);
  background: rgba(184, 149, 106, 0.13);
  color: var(--primary-hover);
  box-shadow: none;
}

.custom-group-add-btn:hover:not(:disabled) {
  background: linear-gradient(135deg, #b8956a, #9a7d58);
  color: #fffdf8;
}

.load-warning {
  /* 现在它是滚动区的第一个元素（原先紧跟在面板 tab 下方），去掉负上边距 */
  margin: 0 0 1rem;
  padding: 0.65rem 0.8rem;
  border: 1px solid rgba(199, 139, 66, 0.23);
  border-radius: var(--radius-sm);
  background: rgba(229, 174, 85, 0.09);
  color: #94652d;
  font-size: var(--text-sm);
}

/*
 * 面板内 tab：与 hero 卡片一起构成「模块头」。
 * 视觉沿用项目里既有的分段控件（见 GitTreePanel 的 .branch-manage-tabs）：
 * 浅底凹槽 + 白底选中块，保证和 Git-tree 等模块的操作区观感一致。
 */
.panel-tabs {
  display: inline-flex;
  gap: 0.25rem;
  margin-bottom: 1.25rem;
  padding: 0.25rem;
  border: 1px solid rgba(184, 149, 106, 0.16);
  border-radius: 0.75rem;
  background: rgba(246, 241, 233, 0.72);
}

.panel-tabs button {
  min-width: 8.5rem;
  height: 2.2rem;
  padding: 0 0.9rem;
  border: 0;
  border-radius: 0.55rem;
  background: transparent;
  box-shadow: none;
  color: var(--text-secondary);
  font-size: var(--text-sm);
  font-weight: 850;
  white-space: nowrap;
}

.panel-tabs button:hover:not(:disabled) {
  transform: none;
  background: rgba(184, 149, 106, 0.1);
}

.panel-tabs button.active {
  background: rgba(255, 255, 255, 0.94);
  color: var(--primary-hover);
  box-shadow: 0 0.25rem 0.7rem rgba(128, 102, 73, 0.1);
}

.install-group {
  padding: 1.2rem;
  border: 1px solid rgba(158, 142, 122, 0.18);
  border-radius: var(--radius-lg);
  background: rgba(255, 255, 255, 0.52);
}

.software-group {
  margin-top: 1.25rem;
}

.custom-group {
  margin-bottom: 1.25rem;
  border-color: rgba(154, 125, 88, 0.26);
  background:
    radial-gradient(circle at 96% 0%, rgba(219, 187, 142, 0.14), transparent 15rem),
    rgba(255, 255, 255, 0.58);
}

.custom-icon {
  background: rgba(154, 125, 88, 0.14);
  color: #8a6f4c;
}

.custom-avatar {
  background: linear-gradient(145deg, #f5ede1, #e8dac6);
  color: #8a6f4c;
}

.custom-grid .custom-card {
  display: flex;
  flex-direction: column;
  padding-bottom: 0.65rem;
}

.custom-grid .custom-card p {
  min-height: 2.4rem;
  margin-bottom: 0.15rem;
  font-family: var(--font-mono);
  font-size: 11.5px;
  white-space: pre-wrap;
  word-break: break-all;
}

.custom-card-meta {
  color: var(--text-faint);
  font-size: 11.5px;
  font-weight: 650;
}

.custom-card-tools {
  display: flex;
  align-items: center;
  gap: 0.35rem;
  margin-top: 0.45rem;
}

.custom-tool-btn {
  flex: 1;
  padding: 0.3rem 0;
  border-color: rgba(184, 149, 106, 0.24);
  background: rgba(255, 255, 255, 0.72);
  color: var(--text-secondary);
  box-shadow: none;
  font-size: 12px;
  font-weight: 700;
}

.custom-tool-btn:hover:not(:disabled) {
  border-color: rgba(184, 149, 106, 0.42);
  color: var(--primary-hover);
  transform: none;
  box-shadow: none;
}

.custom-tool-btn.is-danger {
  color: #b4544a;
}

.custom-tool-btn.is-danger:hover:not(:disabled) {
  border-color: rgba(180, 84, 74, 0.42);
  color: #a13f35;
}

.custom-empty {
  gap: 0.7rem;
  padding: 1.4rem 1rem;
  text-align: center;
}

.custom-empty p {
  margin: 0;
  color: var(--text-faint);
  font-size: var(--text-sm);
}

.custom-empty-btn {
  border-color: rgba(184, 149, 106, 0.3);
  background: rgba(184, 149, 106, 0.13);
  color: var(--primary-hover);
  box-shadow: none;
}

.custom-empty-btn:hover:not(:disabled) {
  background: linear-gradient(135deg, #b8956a, #9a7d58);
  color: #fffdf8;
}

/* 删除自定义安装的确认弹窗 */
.custom-delete-overlay {
  position: fixed;
  inset: 0;
  z-index: 1210;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 1.25rem;
  background: rgba(58, 54, 50, 0.34);
  backdrop-filter: blur(6px);
}

.custom-delete-modal {
  width: min(26rem, 92vw);
  padding: 1.1rem 1.2rem 1.15rem;
  border: 1px solid var(--border);
  border-radius: var(--radius-xl);
  background: var(--surface);
  box-shadow: var(--shadow-float);
}

.custom-delete-eyebrow {
  margin: 0 0 0.35rem;
  color: var(--text-faint);
  font-size: 11.5px;
  font-weight: 850;
}

.custom-delete-modal h3 {
  margin: 0 0 0.4rem;
  color: var(--text-heading);
  font-size: 16px;
  font-weight: 850;
  line-height: 1.42;
  overflow-wrap: anywhere;
}

.custom-delete-desc {
  margin: 0 0 0.9rem;
  color: var(--text-muted);
  font-size: var(--text-sm);
  line-height: 1.55;
}

.custom-delete-actions {
  display: flex;
  justify-content: flex-end;
  gap: 0.5rem;
}

.custom-delete-primary {
  border-color: rgba(163, 63, 53, 0.36);
  background: linear-gradient(135deg, #c4625a, #a13f35);
  color: #fffaf8;
}

.custom-delete-primary:hover:not(:disabled) {
  color: #fff;
}

.modal-fade-enter-active,
.modal-fade-leave-active {
  transition: opacity var(--transition-normal);
}

.modal-fade-enter-from,
.modal-fade-leave-to {
  opacity: 0;
}

.group-heading {
  justify-content: space-between;
  gap: 1.25rem;
  margin-bottom: 1rem;
}

.group-heading-copy {
  gap: 0.8rem;
  min-width: 0;
}

.group-icon {
  flex: 0 0 auto;
  display: grid;
  place-items: center;
  width: 2.7rem;
  height: 2.7rem;
  border-radius: 0.85rem;
}

.group-icon svg {
  width: 1.35rem;
  height: 1.35rem;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.7;
  stroke-linecap: round;
  stroke-linejoin: round;
}

.environment-icon {
  background: rgba(91, 135, 101, 0.12);
  color: #52775b;
}

.software-icon {
  background: rgba(100, 119, 159, 0.12);
  color: #5b6d92;
}

.group-title-row {
  gap: 0.6rem;
}

.group-title-row h3 {
  margin: 0;
  font-size: var(--text-xl);
}

.count-badge,
.item-kind {
  border-radius: 999px;
  background: rgba(184, 149, 106, 0.12);
  color: var(--text-muted);
  font-size: var(--text-2xs);
  font-weight: 700;
}

.count-badge {
  padding: 0.12rem 0.5rem;
}

.group-heading p {
  margin-top: 0.18rem;
  font-size: var(--text-sm);
}

.group-actions {
  justify-content: flex-end;
  gap: 0.65rem;
  flex-wrap: wrap;
}

.select-all-control {
  display: inline-flex;
  align-items: center;
  gap: 0.38rem;
  color: var(--text-secondary);
  font-size: var(--text-sm);
  font-weight: 650;
  cursor: pointer;
}

input[type='checkbox'] {
  width: 1rem;
  height: 1rem;
  margin: 0;
  accent-color: var(--primary-hover);
  cursor: pointer;
}

.batch-btn {
  border-color: rgba(154, 125, 88, 0.38);
  background: linear-gradient(135deg, #b8956a, #9a7d58);
  color: #fffdf8;
}

.batch-btn:hover:not(:disabled),
.install-btn:hover:not(:disabled) {
  color: #fff;
}

.website-link {
  padding: 0.35rem 0.2rem;
  border: none;
  background: transparent;
  color: var(--text-link);
  box-shadow: none;
  font-size: var(--text-sm);
}

.website-link:hover:not(:disabled) {
  box-shadow: none;
  transform: none;
  text-decoration: underline;
}

.install-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(14rem, 1fr));
  gap: 0.8rem;
}

.install-card {
  position: relative;
  min-width: 0;
  padding: 0.5rem 0.8rem;
  overflow: hidden;
  border: 1px solid rgba(158, 142, 122, 0.18);
  border-radius: var(--radius-md);
  background: linear-gradient(145deg, rgba(255, 255, 255, 0.9), rgba(249, 246, 240, 0.72));
  box-shadow: 0 0.35rem 1.15rem rgba(97, 78, 58, 0.055), inset 0 1px 0 rgba(255, 255, 255, 0.92);
  transition: transform var(--transition-fast), border-color var(--transition-normal), box-shadow var(--transition-normal);
}

.install-card.is-selectable {
  cursor: pointer;
}

.install-card:hover {
  transform: translateY(-2px);
  border-color: rgba(184, 149, 106, 0.36);
  box-shadow: 0 0.7rem 1.7rem rgba(97, 78, 58, 0.09), inset 0 1px 0 rgba(255, 255, 255, 0.96);
}

.install-card.selected {
  border-color: rgba(154, 125, 88, 0.52);
  box-shadow: 0 0 0 2px rgba(184, 149, 106, 0.12), 0 0.7rem 1.7rem rgba(97, 78, 58, 0.08);
}

.card-topline {
  gap: 0.55rem;
}

.item-checkbox,
.document-mark {
  display: grid;
  place-items: center;
  width: 1rem;
  height: 1rem;
  flex: 0 0 auto;
}

.document-mark {
  color: var(--text-link);
  font-weight: 800;
}

.item-avatar {
  display: grid;
  place-items: center;
  width: 2.35rem;
  height: 2.35rem;
  flex: 0 0 auto;
  border-radius: 0.72rem;
  font-size: var(--text-xs);
  font-weight: 850;
  letter-spacing: -0.02em;
}

.environment-avatar {
  background: linear-gradient(145deg, #edf4ed, #dceadc);
  color: #4e7256;
}

.software-avatar {
  background: linear-gradient(145deg, #eef0f7, #dfe4f0);
  color: #586a8d;
}

.item-kind {
  margin-left: auto;
  padding: 0.15rem 0.48rem;
}

.install-card h4 {
  min-height: 1rem;
  margin: 0.3rem 0 0.3rem;
  overflow-wrap: anywhere;
  color: var(--text-heading);
  font-size: var(--text-md);
  line-height: 1.42;
}

.install-card p {
  min-height: 2.4rem;
  overflow: hidden;
  font-size: var(--text-xs);
  line-height: 1.55;
  text-overflow: ellipsis;
}

.install-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.4rem;
  width: 100%;
  margin-top: 0.5rem;
  border-color: rgba(184, 149, 106, 0.3);
  background: rgba(184, 149, 106, 0.13);
  color: var(--primary-hover);
  box-shadow: none;
}

.install-btn:hover:not(:disabled) {
  background: linear-gradient(135deg, #b8956a, #9a7d58);
  box-shadow: 0 0.45rem 1rem rgba(154, 125, 88, 0.18);
}

.mini-spinner {
  width: 0.78rem;
  height: 0.78rem;
  border: 2px solid rgba(154, 125, 88, 0.25);
  border-top-color: currentColor;
  border-radius: 999px;
  animation: spinner 0.7s linear infinite;
}

.empty-list {
  display: grid;
  place-items: center;
  min-height: 8rem;
  border: 1px dashed rgba(158, 142, 122, 0.28);
  border-radius: var(--radius-md);
  color: var(--text-faint);
}

@keyframes spinner {
  to { transform: rotate(360deg); }
}

@media (max-width: 980px) {
  .group-heading {
    align-items: flex-start;
    flex-direction: column;
  }

  .group-actions {
    justify-content: flex-start;
    width: 100%;
  }
}
</style>
