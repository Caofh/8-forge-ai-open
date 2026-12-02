<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { bridge } from '@/bridge'
import { translateError } from '@/i18n/utils/translate'
import { renderMarkdown } from '@/utils/markdown'
import type { SkillMarketEntry } from '@shared/agents/skill-market'
import type { McpMarketEntry } from '@shared/agents/mcp-market'

const props = defineProps<{
  open: boolean
}>()

const emit = defineEmits<{
  close: []
  /** 安装 / 启停成功后通知父级：技能列表与启用状态都变了 */
  changed: []
}>()

const { t, te } = useI18n({ useScope: 'global' })

/**
 * 插件市场的两个 tab：
 *  - skills：可安装的 Skill 包（下载 zip → 解到本地 skills 目录）
 *  - mcp：可一键安装的 MCP 服务（把连接配置写进全局 MCP 配置）
 * 两者数据源不同（服务端的 skillMarket / mcpMarket），状态也各自独立，
 * 因此下面按 tab 维护两套列表与忙碌状态，切换 tab 时只加载当前 tab。
 */
type PluginMarketTab = 'skills' | 'mcp'
const tabs = computed<Array<{ id: PluginMarketTab; labelKey: string }>>(() => [
  { id: 'skills', labelKey: 'agent.pluginMarketTabSkills' },
  { id: 'mcp', labelKey: 'agent.pluginMarketTabMcp' },
])
const activeTab = ref<PluginMarketTab>('skills')

const items = ref<SkillMarketEntry[]>([])
const loading = ref(false)
const error = ref('')
/** 操作成功后的一次性提示（升级完成等），下次加载 / 下次操作时自动清掉 */
const notice = ref('')
/** 正在安装 / 切换的条目 id（同一时刻只允许一个操作，避免并发写同一个目录） */
const pendingId = ref('')
/**
 * 正在进行的操作类型。
 * `pendingId` 只能表示「哪一条在忙」，「按钮上写什么」需要靠它区分：
 * 升级时主操作（停用 / 启用）不该跟着变成「安装中…」。
 */
const pendingKind = ref<'' | 'install' | 'upgrade' | 'toggle' | 'uninstall'>('')
const searchQuery = ref('')

/* ---------------- 「MCP」tab 的独立状态 ----------------
 * 与技能那套完全分开：数据源不同、失败原因不同、忙碌的条目也不同。
 * 混用一份 loading / error 会在切换 tab 时把另一个 tab 的报错显示出来。
 */
const mcpItems = ref<McpMarketEntry[]>([])
const mcpLoading = ref(false)
const mcpError = ref('')
const mcpNotice = ref('')
const mcpPendingId = ref('')
const mcpPendingKind = ref<'' | 'install' | 'uninstall'>('')

/**
 * 「详情」弹窗状态。
 *
 * 两个 tab 共用同一个弹窗，因此这里存的是「当前在看的条目」，用 kind 区分它来自哪个 tab：
 * 技能侧重版本与资源地址，MCP 侧重连接方式与启动命令 / 地址 —— 头部元信息要按 kind 分支渲染。
 * 条目上的公共部分（id / name / usageGuide）两边完全一致，正文部分因此只有一份实现。
 *
 * 详情正文随列表一起从接口取回（usage_guide 字段），不再单独发请求：
 * 用户点开详情时不该再等一次网络，而且目录本来就是「一屏几条」的量级。
 */
type DetailTarget =
  | { kind: 'skill'; item: SkillMarketEntry }
  | { kind: 'mcp'; item: McpMarketEntry }

const detailTarget = ref<DetailTarget | null>(null)
const detailItem = computed(() => detailTarget.value?.item ?? null)
/* 模板里按 tab 分支渲染元信息；两个 computed 顺便把类型收窄成各自的条目类型，省掉模板里的断言 */
const detailSkill = computed(() =>
  detailTarget.value?.kind === 'skill' ? detailTarget.value.item : null,
)
const detailMcp = computed(() =>
  detailTarget.value?.kind === 'mcp' ? detailTarget.value.item : null,
)
const detailHtml = computed(() => renderMarkdown(detailTarget.value?.item.usageGuide ?? ''))

const filteredItems = computed(() => {
  const q = searchQuery.value.trim().toLowerCase()
  if (!q) return items.value
  return items.value.filter((item) =>
    item.id.toLowerCase().includes(q)
    || item.name.toLowerCase().includes(q)
    || item.description.toLowerCase().includes(q),
  )
})

const filteredMcpItems = computed(() => {
  const q = searchQuery.value.trim().toLowerCase()
  if (!q) return mcpItems.value
  return mcpItems.value.filter((item) =>
    item.id.toLowerCase().includes(q)
    || item.name.toLowerCase().includes(q)
    || item.description.toLowerCase().includes(q),
  )
})

function messageFromError(raw: unknown) {
  const message = raw instanceof Error ? raw.message : String(raw)
  return translateError({ t, te }, message)
}

async function loadItems() {
  loading.value = true
  error.value = ''
  notice.value = ''
  try {
    // 每次打开「技能」tab 都回源：目录由线上表维护，上架 / 下架必须立刻可见。
    items.value = await bridge.agent.listSkillMarket()
  } catch (e) {
    // 拉不到就清空列表：留着上一次的旧目录会让用户以为这些技能现在还能装。
    items.value = []
    error.value = messageFromError(e)
  } finally {
    loading.value = false
  }
}

/**
 * 拉取「MCP」tab 的目录（线上表 8ForgeAi_mcp_market + 本机安装状态）。
 *
 * 与技能一样每次切到该 tab 都回源：上架 / 下架 / 改连接参数只改表，客户端的列表必须立刻跟上。
 * 拉不到就清空列表并报错 —— 留着旧目录会让用户以为这些 MCP 现在还能装。
 */
async function loadMcpItems() {
  mcpLoading.value = true
  mcpError.value = ''
  mcpNotice.value = ''
  try {
    mcpItems.value = await bridge.agent.listMcpMarket()
  } catch (e) {
    mcpItems.value = []
    mcpError.value = messageFromError(e)
  } finally {
    mcpLoading.value = false
  }
}

/** 当前 tab 的刷新入口（右上角刷新按钮共用一颗） */
async function refreshActiveTab() {
  if (activeTab.value === 'mcp') {
    await loadMcpItems()
    return
  }
  await loadItems()
}

/**
 * 替换单条状态。
 *
 * 主进程的返回里带了最新的完整条目，因此这里可以直接覆盖而不是整表重拉：
 * 少一次 IPC，也避免「重拉期间列表闪一下 loading」。
 */
function replaceItem(entry: SkillMarketEntry) {
  items.value = items.value.map((item) => (item.id === entry.id ? entry : item))
}

async function installItem(item: SkillMarketEntry) {
  if (pendingId.value) return
  pendingId.value = item.id
  pendingKind.value = 'install'
  error.value = ''
  notice.value = ''
  try {
    const result = await bridge.agent.installSkillMarketItem(item.id)
    replaceItem(result.entry)
    emit('changed')
  } catch (e) {
    error.value = messageFromError(e)
  } finally {
    pendingId.value = ''
    pendingKind.value = ''
  }
}

/**
 * 升级：主进程会重新下载 zip、解包到临时目录、删掉本机旧目录再 rename 过去。
 * 成功后用返回的条目覆盖本行 —— `installedVersion` 变成线上版本、`hasUpdate` 变 false，
 * 升级按钮随即消失，不需要整表重拉。
 */
async function upgradeItem(item: SkillMarketEntry) {
  if (pendingId.value) return
  pendingId.value = item.id
  pendingKind.value = 'upgrade'
  error.value = ''
  notice.value = ''
  try {
    const result = await bridge.agent.upgradeSkillMarketItem(item.id)
    replaceItem(result.entry)
    notice.value = `${item.name}：${t('agent.pluginMarketUpgraded')}`
    emit('changed')
  } catch (e) {
    error.value = messageFromError(e)
  } finally {
    pendingId.value = ''
    pendingKind.value = ''
  }
}

async function toggleItem(item: SkillMarketEntry) {
  if (pendingId.value) return
  pendingId.value = item.id
  pendingKind.value = 'toggle'
  error.value = ''
  notice.value = ''
  try {
    const result = await bridge.agent.setSkillMarketItemEnabled(item.id, !item.enabled)
    replaceItem(result.entry)
    emit('changed')
  } catch (e) {
    error.value = messageFromError(e)
  } finally {
    pendingId.value = ''
    pendingKind.value = ''
  }
}

/**
 * 卸载：主进程删掉 `agents/skills/<id>` 目录、清版本记录、从启用列表摘掉。
 *
 * 与「停用」是两个不同的动作，所以按钮也分开：停用只关开关、目录还在（随时能再启用），
 * 卸载是真的把本地文件删掉，之后要用只能重新安装。删除目录不可撤销，先二次确认。
 */
async function uninstallItem(item: SkillMarketEntry) {
  if (pendingId.value) return
  const name = item.name.trim() || item.id
  if (!window.confirm(t('agent.pluginMarketUninstallConfirm', { name }))) return

  pendingId.value = item.id
  pendingKind.value = 'uninstall'
  error.value = ''
  notice.value = ''
  try {
    const result = await bridge.agent.uninstallSkillMarketItem(item.id)
    /*
     * 用「本行原有的名称 / 描述 / 版本 / 资源地址」+ 主进程回传的安装状态拼出新的条目：
     * 主进程回填名称时只查进程内缓存，缓存未命中时那份 entry 只有 id，
     * 直接覆盖会把这一行变成没有名称和描述的空壳。状态位仍然是主进程说了算。
     */
    const base = items.value.find((row) => row.id === item.id) ?? item
    replaceItem({
      ...base,
      installed: result.entry.installed,
      enabled: result.entry.enabled,
      installedVersion: result.entry.installedVersion,
      hasUpdate: result.entry.hasUpdate,
    })
    notice.value = `${name}：${t('agent.pluginMarketUninstalled')}`
    emit('changed')
  } catch (e) {
    error.value = messageFromError(e)
  } finally {
    pendingId.value = ''
    pendingKind.value = ''
  }
}

/**
 * 「MCP」tab 的安装：主进程把这一行的连接配置写进全局 MCP 配置并置为启用。
 * 成功后用返回的条目覆盖本行 —— installed 变 true，「安装」按钮随即换成「删除」。
 */
async function installMcpItem(item: McpMarketEntry) {
  if (mcpPendingId.value) return
  mcpPendingId.value = item.id
  mcpPendingKind.value = 'install'
  mcpError.value = ''
  mcpNotice.value = ''
  try {
    const result = await bridge.agent.installMcpMarketItem(item.id)
    replaceMcpItem(result.entry)
    mcpNotice.value = `${item.name}：${t('agent.pluginMarketMcpInstalled')}`
    // 全局 MCP 配置变了：让父级刷新一下（设置页 / slash 菜单都从配置派生）
    emit('changed')
  } catch (e) {
    mcpError.value = messageFromError(e)
  } finally {
    mcpPendingId.value = ''
    mcpPendingKind.value = ''
  }
}

/**
 * 「MCP」tab 的删除：把这一条从全局 MCP 配置里摘掉。
 *
 * 与技能卸载一样是不可撤销的（配置里的连接信息会被删掉，要用只能重新安装），先二次确认。
 * 名称 / 描述沿用本行的数据：主进程回传的 entry 在缓存未命中也只有 id，
 * 直接覆盖会把这一行变成没有名称和描述的空壳。
 */
async function uninstallMcpItem(item: McpMarketEntry) {
  if (mcpPendingId.value) return
  const name = item.name.trim() || item.id
  if (!window.confirm(t('agent.pluginMarketMcpUninstallConfirm', { name }))) return

  mcpPendingId.value = item.id
  mcpPendingKind.value = 'uninstall'
  mcpError.value = ''
  mcpNotice.value = ''
  try {
    const result = await bridge.agent.uninstallMcpMarketItem(item.id)
    const base = mcpItems.value.find((row) => row.id === item.id) ?? item
    replaceMcpItem({ ...base, installed: result.entry.installed })
    mcpNotice.value = `${name}：${t('agent.pluginMarketMcpUninstalled')}`
    emit('changed')
  } catch (e) {
    mcpError.value = messageFromError(e)
  } finally {
    mcpPendingId.value = ''
    mcpPendingKind.value = ''
  }
}

/** 就地覆盖一行（少一次 IPC，也不让列表在重拉期间闪一下 loading） */
function replaceMcpItem(entry: McpMarketEntry) {
  mcpItems.value = mcpItems.value.map((item) => (item.id === entry.id ? { ...item, ...entry } : item))
}

function mcpInstallLabel(item: McpMarketEntry) {
  return mcpPendingId.value === item.id && mcpPendingKind.value === 'install'
    ? t('agent.pluginMarketMcpInstalling')
    : t('agent.pluginMarketInstall')
}

function mcpUninstallLabel(item: McpMarketEntry) {
  return mcpPendingId.value === item.id && mcpPendingKind.value === 'uninstall'
    ? t('agent.pluginMarketMcpUninstalling')
    : t('agent.pluginMarketDelete')
}

/** MCP 条目的「连接方式」标签：stdio 显示实际命令，remote 显示 URL（与设置页一致） */
function mcpCommandLabel(item: McpMarketEntry) {
  if (item.type === 'stdio') return [item.command, ...item.args].filter(Boolean).join(' ')
  return item.url || item.type
}

/** 按钮文案与语义：未安装→安装；已安装未启用→启用；已安装且启用→停用 */
function primaryActionLabel(item: SkillMarketEntry) {
  if (pendingId.value === item.id && pendingKind.value === 'install') {
    return t('agent.pluginMarketInstalling')
  }
  if (!item.installed) return t('agent.pluginMarketInstall')
  return item.enabled ? t('agent.pluginMarketDisable') : t('agent.pluginMarketEnable')
}

/** 「升级」按钮文案：只有本行正在升级时才变成「升级中…」 */
function upgradeActionLabel(item: SkillMarketEntry) {
  return pendingId.value === item.id && pendingKind.value === 'upgrade'
    ? t('agent.pluginMarketUpgrading')
    : t('agent.pluginMarketUpgrade')
}

/** 「卸载」按钮文案：只有本行正在卸载时才变成「卸载中…」 */
function uninstallActionLabel(item: SkillMarketEntry) {
  return pendingId.value === item.id && pendingKind.value === 'uninstall'
    ? t('agent.pluginMarketUninstalling')
    : t('agent.pluginMarketUninstall')
}

/** 当前版本展示：已安装但版本未知时（老版本应用装的 / 手工放的目录）显示「未知」 */
function currentVersionLabel(item: SkillMarketEntry) {
  return item.installedVersion || t('agent.pluginMarketVersionUnknown')
}

/**
 * 列表 / 详情里的「版本行」是否出现。
 *
 * - `zip`：与原逻辑完全一致 —— 已安装或有线上版本号就显示（当前版本 / 最新版本）。
 * - `cmd`：只有**已安装**时才出现（展示「当前版本」，版本未知时沿用原有的「未知」文案）；
 *   未安装时整行不出现 —— 指令安装不展示「最新版本」，见下面 latestVersionOf()。
 */
function showVersionLine(item: SkillMarketEntry) {
  if (item.installType === 'cmd') return item.installed
  return item.installed || Boolean(item.version)
}

/**
 * 实际要展示的「最新版本」：指令安装一律为空。
 *
 * 需求：指令安装方式的 item 里**没有最新版本**。这是刻意的 —— 版本由 npx 那个包的 `@latest`
 * 决定，线上表里的 version 对它没有约束力，展示出来只会误导用户（以为能靠它对版本）。
 * 「升级」按钮则相反，只要装了就常驻（见 SkillMarketEntry.hasUpdate）。
 */
function latestVersionOf(item: SkillMarketEntry) {
  return item.installType === 'cmd' ? '' : item.version
}

function handlePrimaryAction(item: SkillMarketEntry) {
  if (!item.installed) {
    void installItem(item)
    return
  }
  void toggleItem(item)
}

/** 条目图标：取名称首字，避免为一个列表引入图标资源（目录由线上维护，图片地址不可控） */
function itemInitial(item: { id: string; name: string }) {
  const label = item.name.trim() || item.id
  return label.slice(0, 1).toUpperCase()
}

function requestClose() {
  // 任一 tab 在忙时不关闭：安装 / 删除正在进行时关掉弹窗，用户看不到结果。
  if (pendingId.value || mcpPendingId.value) return
  emit('close')
}

/** 打开某条技能的「详情」弹窗（使用方式 + 示例，正文由服务端 usage_guide 维护） */
function openDetail(item: SkillMarketEntry) {
  detailTarget.value = { kind: 'skill', item }
}

/** 打开某条 MCP 的「详情」弹窗：正文同样来自服务端 usage_guide，元信息换成连接方式 */
function openMcpDetail(item: McpMarketEntry) {
  detailTarget.value = { kind: 'mcp', item }
}

function closeDetail() {
  detailTarget.value = null
}

watch(
  () => props.open,
  (visible) => {
    if (!visible) {
      // 关闭时把 tab 复位到第一个：再次打开永远是「技能」，而不是上次停留的那一页。
      // 这里复位而不是在打开分支复位 —— 打开时再改 activeTab 会触发下面的 tab watcher，
      // 和 refreshActiveTab() 撞成一次重复请求。
      activeTab.value = tabs.value[0].id
      searchQuery.value = ''
      error.value = ''
      notice.value = ''
      pendingId.value = ''
      pendingKind.value = ''
      detailTarget.value = null
      mcpItems.value = []
      mcpError.value = ''
      mcpNotice.value = ''
      mcpPendingId.value = ''
      mcpPendingKind.value = ''
      return
    }
    // 打开时只加载当前 tab：另一个 tab 的目录等用户真的切过去再拉，少一次网络。
    void refreshActiveTab()
  },
  { immediate: true },
)

/** 切换 tab 时按需回源：MCP 目录同样由线上表维护，切过去必须看到最新的一份。 */
watch(activeTab, (tab) => {
  if (!props.open) return
  searchQuery.value = ''
  if (tab === 'mcp') {
    void loadMcpItems()
    return
  }
  void loadItems()
})
</script>

<template>
  <Transition name="modal-fade">
    <div v-if="open" class="modal-overlay plugin-market-overlay" @click.self="requestClose">
      <div class="plugin-market-modal" role="dialog" aria-modal="true" @click.stop>
        <header class="plugin-market-header">
          <div class="plugin-market-tabs" role="tablist">
            <button
              v-for="tab in tabs"
              :key="tab.id"
              type="button"
              role="tab"
              class="plugin-market-tab"
              :class="{ active: activeTab === tab.id }"
              :aria-selected="activeTab === tab.id"
              @click="activeTab = tab.id"
            >
              {{ t(tab.labelKey) }}
            </button>
          </div>
          <div class="plugin-market-header-actions">
            <button
              type="button"
              class="plugin-market-icon-btn"
              :aria-label="t('agent.pluginMarketRefresh')"
              :disabled="loading || mcpLoading || Boolean(pendingId) || Boolean(mcpPendingId)"
              @click="refreshActiveTab"
            >
              <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <path
                  d="M13.2 8a5.2 5.2 0 1 1-1.6-3.75"
                  stroke="currentColor"
                  stroke-width="1.3"
                  stroke-linecap="round"
                />
                <path
                  d="M13.4 2.6v2.9h-2.9"
                  stroke="currentColor"
                  stroke-width="1.3"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                />
              </svg>
            </button>
            <button
              type="button"
              class="plugin-market-icon-btn plugin-market-close"
              :aria-label="t('agent.pluginMarketClose')"
              :disabled="Boolean(pendingId) || Boolean(mcpPendingId)"
              @click="requestClose"
            >
              <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <path
                  d="m4 4 8 8M12 4l-8 8"
                  stroke="currentColor"
                  stroke-width="1.3"
                  stroke-linecap="round"
                />
              </svg>
            </button>
          </div>
        </header>

        <div class="plugin-market-search">
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path
              fill="currentColor"
              d="M7 2.5a4.5 4.5 0 1 1 0 9 4.5 4.5 0 0 1 0-9zm0 1a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7zm4.35 7.65-.7-.7 2.4-2.4.7.7-2.4 2.4z"
            />
          </svg>
          <input
            v-model="searchQuery"
            type="search"
            :placeholder="activeTab === 'mcp'
              ? t('agent.pluginMarketMcpSearchPlaceholder')
              : t('agent.pluginMarketSearchPlaceholder')"
          />
        </div>

        <!-- 两个 tab 各有一套提示条：错误 / 成功提示不跨 tab 串味 -->
        <template v-if="activeTab === 'skills'">
          <div v-if="error" class="plugin-market-error">{{ error }}</div>
          <div v-else-if="notice" class="plugin-market-notice">{{ notice }}</div>
        </template>
        <template v-else>
          <div v-if="mcpError" class="plugin-market-error">{{ mcpError }}</div>
          <div v-else-if="mcpNotice" class="plugin-market-notice">{{ mcpNotice }}</div>
        </template>

        <div v-if="activeTab === 'skills'" class="plugin-market-body">
          <div v-if="loading" class="plugin-market-state">{{ t('common.loading') }}</div>
          <!-- 拉取失败时列表已清空，上方已有错误条：这里不再重复一句「暂无可用技能」 -->
          <div v-else-if="!filteredItems.length && !error" class="plugin-market-state">
            {{ searchQuery.trim() ? t('agent.pluginMarketNoMatch') : t('agent.pluginMarketEmpty') }}
          </div>
          <ul v-else class="plugin-market-list">
            <li v-for="item in filteredItems" :key="item.id" class="plugin-market-item">
              <span class="plugin-market-item-icon" aria-hidden="true">{{ itemInitial(item) }}</span>
              <div class="plugin-market-item-body">
                <div class="plugin-market-item-head">
                  <span class="plugin-market-item-title">{{ item.name }}</span>
                  <span v-if="item.installed" class="plugin-market-badge">
                    {{ t('agent.pluginMarketInstalled') }}
                  </span>
                </div>
                <p class="plugin-market-item-desc">{{ item.description }}</p>
                <div v-if="showVersionLine(item)" class="plugin-market-item-versions">
                  <template v-if="item.installed">
                    <span class="plugin-market-version">
                      {{ t('agent.pluginMarketVersionCurrent') }}
                      <em>{{ currentVersionLabel(item) }}</em>
                    </span>
                    <span
                      v-if="latestVersionOf(item)"
                      class="plugin-market-version"
                      :class="{ 'is-outdated': item.hasUpdate }"
                    >
                      {{ t('agent.pluginMarketVersionLatest') }}
                      <em>{{ latestVersionOf(item) }}</em>
                    </span>
                  </template>
                  <span v-else-if="latestVersionOf(item)" class="plugin-market-version">
                    {{ t('agent.pluginMarketVersionLatest') }}
                    <em>{{ latestVersionOf(item) }}</em>
                  </span>
                </div>
                <!--
                  资源地址：两种安装方式都会展示（zip 是压缩包地址，cmd 是该 skill 的文档 url），
                  显示条件只看有没有地址 —— cmd 条目没填文档 url 时这一行不出现。
                  安装指令（install_command）不在此列：它是实现细节，界面上与原来的「安装」按钮
                  完全一致（需求：用户无感知），失败时错误信息里已带 npx 原始输出。
                -->
                <a
                  v-if="item.downloadUrl"
                  class="plugin-market-item-url"
                  :href="item.downloadUrl"
                  target="_blank"
                  rel="noreferrer"
                  :title="item.downloadUrl"
                >
                  {{ t('agent.pluginMarketResourceLabel') }}：{{ item.downloadUrl }}
                </a>
              </div>
              <div class="plugin-market-item-actions">
                <button
                  type="button"
                  class="plugin-market-action"
                  :class="{ 'is-ghost': item.installed && item.enabled }"
                  :disabled="Boolean(pendingId)"
                  @click="handlePrimaryAction(item)"
                >
                  {{ primaryActionLabel(item) }}
                </button>
                <!--
                  卸载：只对已安装的条目出现，位置在「停用 / 启用」与「详情」之间。
                  显示条件用 installed 而不是 enabled —— 停用的技能同样已经装在本地目录里，也要能卸掉。
                -->
                <button
                  v-if="item.installed"
                  type="button"
                  class="plugin-market-action is-danger"
                  :disabled="Boolean(pendingId)"
                  @click="uninstallItem(item)"
                >
                  {{ uninstallActionLabel(item) }}
                </button>
                <button
                  type="button"
                  class="plugin-market-action is-secondary"
                  @click="openDetail(item)"
                >
                  {{ t('agent.pluginMarketDetail') }}
                </button>
                <!-- 升级：已安装且本机版本低于线上时才多出来这一颗，排在原有按钮之后 -->
                <button
                  v-if="item.hasUpdate"
                  type="button"
                  class="plugin-market-action is-upgrade"
                  :disabled="Boolean(pendingId)"
                  @click="upgradeItem(item)"
                >
                  {{ upgradeActionLabel(item) }}
                </button>
              </div>
            </li>
          </ul>
        </div>

        <!--
          MCP tab：每一项只关心「装没装」。
          未安装 → 只有「安装」；已安装 → 只有「删除」。启用 / 停用留给设置里的全局 MCP 面板，
          市场里再放一个开关会变成两个入口改同一份配置。
        -->
        <div v-else class="plugin-market-body">
          <div v-if="mcpLoading" class="plugin-market-state">{{ t('common.loading') }}</div>
          <div v-else-if="!filteredMcpItems.length && !mcpError" class="plugin-market-state">
            {{ searchQuery.trim() ? t('agent.pluginMarketMcpNoMatch') : t('agent.pluginMarketMcpEmpty') }}
          </div>
          <ul v-else class="plugin-market-list">
            <li v-for="item in filteredMcpItems" :key="item.id" class="plugin-market-item">
              <span class="plugin-market-item-icon" aria-hidden="true">{{ itemInitial(item) }}</span>
              <div class="plugin-market-item-body">
                <div class="plugin-market-item-head">
                  <span class="plugin-market-item-title">{{ item.name }}</span>
                  <span v-if="item.installed" class="plugin-market-badge">
                    {{ t('agent.pluginMarketInstalled') }}
                  </span>
                </div>
                <p class="plugin-market-item-desc">{{ item.description }}</p>
                <div class="plugin-market-item-versions">
                  <span class="plugin-market-version">
                    {{ t('agent.pluginMarketMcpTransport') }}
                    <em>{{ item.type }}</em>
                  </span>
                </div>
                <code
                  v-if="mcpCommandLabel(item)"
                  class="plugin-market-item-command"
                  :title="mcpCommandLabel(item)"
                >
                  {{ mcpCommandLabel(item) }}
                </code>
                <a
                  v-if="item.docUrl"
                  class="plugin-market-item-url"
                  :href="item.docUrl"
                  target="_blank"
                  rel="noreferrer"
                  :title="item.docUrl"
                >
                  {{ t('agent.pluginMarketMcpDocLabel') }}：{{ item.docUrl }}
                </a>
              </div>
              <div class="plugin-market-item-actions">
                <button
                  v-if="!item.installed"
                  type="button"
                  class="plugin-market-action"
                  :disabled="Boolean(mcpPendingId)"
                  @click="installMcpItem(item)"
                >
                  {{ mcpInstallLabel(item) }}
                </button>
                <button
                  v-else
                  type="button"
                  class="plugin-market-action is-danger"
                  :disabled="Boolean(mcpPendingId)"
                  @click="uninstallMcpItem(item)"
                >
                  {{ mcpUninstallLabel(item) }}
                </button>
                <!-- 详情：两个 tab 的按钮位置与样式一致，只是打开后展示的元信息不同 -->
                <button
                  type="button"
                  class="plugin-market-action is-secondary"
                  @click="openMcpDetail(item)"
                >
                  {{ t('agent.pluginMarketDetail') }}
                </button>
              </div>
            </li>
          </ul>
        </div>

        <footer class="plugin-market-footer">
          <span class="plugin-market-hint">
            {{ activeTab === 'mcp'
              ? t('agent.pluginMarketMcpHint')
              : t('agent.pluginMarketInstalledHint') }}
          </span>
        </footer>
      </div>

      <!--
        详情弹窗：嵌在同一层 overlay 里（而不是再套一层 fixed overlay），
        这样点遮罩只会关掉详情、不会连带关掉插件市场；z-index 也不需要在两处对齐。
      -->
      <Transition name="plugin-detail-fade">
        <div
          v-if="detailItem"
          class="plugin-detail-overlay"
          @click.self="closeDetail"
        >
          <div class="plugin-detail-modal" role="dialog" aria-modal="true">
            <header class="plugin-detail-header">
              <div class="plugin-detail-heading">
                <h3>{{ detailItem.name }}</h3>
                <p class="plugin-detail-id">{{ detailItem.id }}</p>
              </div>
              <button
                type="button"
                class="plugin-market-icon-btn plugin-detail-close"
                :aria-label="t('agent.pluginMarketClose')"
                @click="closeDetail"
              >
                <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
                  <path
                    d="m4 4 8 8M12 4l-8 8"
                    stroke="currentColor"
                    stroke-width="1.3"
                    stroke-linecap="round"
                  />
                </svg>
              </button>
            </header>
            <!--
              元信息按条目来源分两套：技能看版本与资源地址，MCP 看连接方式与启动命令 / 地址。
              两者都不显示另一边的字段 —— MCP 没有版本和 zip，技能也没有传输方式。
            -->
            <div v-if="detailSkill" class="plugin-detail-meta">
              <span v-if="detailSkill.installed" class="plugin-market-badge">
                {{ t('agent.pluginMarketInstalled') }}
              </span>
              <!-- 版本信息与列表保持一致：指令安装不展示「最新版本」（原因见 latestVersionOf） -->
              <span
                v-if="showVersionLine(detailSkill) && detailSkill.installed"
                class="plugin-market-version"
              >
                {{ t('agent.pluginMarketVersionCurrent') }}
                <em>{{ currentVersionLabel(detailSkill) }}</em>
              </span>
              <span
                v-if="latestVersionOf(detailSkill)"
                class="plugin-market-version"
                :class="{ 'is-outdated': detailSkill.hasUpdate }"
              >
                {{ t('agent.pluginMarketVersionLatest') }}
                <em>{{ latestVersionOf(detailSkill) }}</em>
              </span>
              <span class="plugin-market-version">
                {{ t('agent.skillEntryLabel') }}
                <em>{{ detailSkill.entryPath || 'SKILL.md' }}</em>
              </span>
              <!--
                详情里保留来源信息，便于排查。
                资源地址两种方式都展示（cmd 是文档 url，可为空）；安装指令**不展示** ——
                那是实现细节，界面上的定位与原「安装」按钮完全一致（需求：用户无感知），
                失败时错误信息里已带 npx 原始输出。
              -->
              <a
                v-if="detailSkill.downloadUrl"
                class="plugin-market-item-url"
                :href="detailSkill.downloadUrl"
                target="_blank"
                rel="noreferrer"
                :title="detailSkill.downloadUrl"
              >
                {{ t('agent.pluginMarketResourceLabel') }}：{{ detailSkill.downloadUrl }}
              </a>
            </div>
            <div v-else-if="detailMcp" class="plugin-detail-meta plugin-detail-meta-mcp">
              <span v-if="detailMcp.installed" class="plugin-market-badge">
                {{ t('agent.pluginMarketInstalled') }}
              </span>
              <span class="plugin-market-version">
                {{ t('agent.pluginMarketMcpTransport') }}
                <em>{{ detailMcp.type }}</em>
              </span>
              <!-- 连接信息与列表里那一行同源：stdio 是命令行，http / sse 是地址 -->
              <code
                v-if="mcpCommandLabel(detailMcp)"
                class="plugin-market-item-command"
                :title="mcpCommandLabel(detailMcp)"
              >
                {{ mcpCommandLabel(detailMcp) }}
              </code>
              <a
                v-if="detailMcp.docUrl"
                class="plugin-market-item-url"
                :href="detailMcp.docUrl"
                target="_blank"
                rel="noreferrer"
                :title="detailMcp.docUrl"
              >
                {{ t('agent.pluginMarketMcpDocLabel') }}：{{ detailMcp.docUrl }}
              </a>
            </div>
            <div class="plugin-detail-body">
              <!-- 正文是服务端维护的 Markdown，走 renderMarkdown（内含 DOMPurify 净化） -->
              <div v-if="detailHtml" class="plugin-detail-markdown" v-html="detailHtml" />
              <!-- 空态文案跟着「这一条来自哪个 tab」走，而不是跟着当前 tab：两者可能不同 -->
              <p v-else class="plugin-detail-empty">
                {{ detailMcp ? t('agent.pluginMarketMcpDetailEmpty') : t('agent.pluginMarketDetailEmpty') }}
              </p>
            </div>
            <footer class="plugin-detail-footer">
              <button type="button" class="plugin-detail-done" @click="closeDetail">
                {{ t('agent.pluginMarketDetailClose') }}
              </button>
            </footer>
          </div>
        </div>
      </Transition>
    </div>
  </Transition>
</template>

<style scoped>
.modal-overlay {
  position: fixed;
  inset: 0;
  z-index: 100;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(58, 54, 50, 0.35);
  backdrop-filter: blur(6px);
}

/* 关闭按钮在安装中禁用，这里给一个明确的「不能点」的观感 */
.plugin-market-icon-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.plugin-market-modal {
  width: min(720px, 92vw);
  /*
   * 固定 80vh：高度不再随内容伸缩。
   * 之前用的是 max-height，加载中只有一行「加载中…」，弹窗会先缩成一小条再撑开，
   * 表现为「一打开就闪一下」。改成固定高度后，加载中 / 空列表 / 满屏列表都是同一个框。
   * 列表区域（.plugin-market-body）自己滚动，不再影响外框高度。
   */
  height: 80vh;
  display: flex;
  flex-direction: column;
  padding: 1rem 1.1rem;
  border-radius: var(--radius-xl);
  border: 1px solid var(--border);
  background: var(--surface);
  box-shadow: var(--shadow-float);
  overflow: hidden;
}

.plugin-market-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  margin-bottom: 0.85rem;
}

.plugin-market-tabs {
  display: flex;
  align-items: center;
  gap: 1.25rem;
}

.plugin-market-tab {
  padding: 0 0 0.4rem;
  border: none;
  border-bottom: 2px solid transparent;
  border-radius: 0;
  background: transparent;
  box-shadow: none;
  color: var(--text-muted);
  font-size: 15px;
  font-weight: 700;
}

.plugin-market-tab:hover {
  color: var(--text-secondary);
  transform: none;
  box-shadow: none;
}

.plugin-market-tab.active {
  color: var(--text);
  border-bottom-color: var(--primary);
}

.plugin-market-header-actions {
  display: flex;
  align-items: center;
  gap: 0.35rem;
}

.plugin-market-icon-btn {
  width: 1.9rem;
  height: 1.9rem;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 0;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--surface-raised);
  color: var(--text-secondary);
  box-shadow: none;
}

.plugin-market-icon-btn svg {
  width: 14px;
  height: 14px;
}

.plugin-market-icon-btn:hover:not(:disabled) {
  border-color: var(--border-strong);
  color: var(--text);
  transform: none;
}

.plugin-market-search {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  padding: 0.5rem 0.75rem;
  margin-bottom: 0.85rem;
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--bg-base);
  color: var(--text-faint);
}

.plugin-market-search svg {
  width: 14px;
  height: 14px;
  flex-shrink: 0;
}

.plugin-market-search input {
  flex: 1;
  min-width: 0;
  border: none;
  background: transparent;
  box-shadow: none;
  font-size: 13px;
  color: var(--text);
  outline: none;
}

.plugin-market-error {
  margin-bottom: 0.75rem;
  padding: 0.5rem 0.7rem;
  border-radius: var(--radius-sm);
  border: 1px solid var(--danger-light);
  background: var(--danger-light);
  color: var(--danger);
  font-size: 12.5px;
  line-height: 1.5;
  word-break: break-all;
}

/* 升级成功的一次性提示：和错误条同一位置，配色走成功系 */
.plugin-market-notice {
  margin-bottom: 0.75rem;
  padding: 0.5rem 0.7rem;
  border-radius: var(--radius-sm);
  border: 1px solid var(--success-border);
  background: var(--success-bg);
  color: var(--success-text);
  font-size: 12.5px;
  line-height: 1.5;
}

.plugin-market-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
}

.plugin-market-state {
  padding: 2.5rem 0;
  text-align: center;
  font-size: 13px;
  color: var(--text-muted);
}

.plugin-market-list {
  margin: 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
}

.plugin-market-item {
  display: flex;
  align-items: flex-start;
  gap: 0.75rem;
  padding: 0.85rem 0.15rem;
  border-bottom: 1px solid var(--border);
}

.plugin-market-item:last-child {
  border-bottom: none;
}

.plugin-market-item-icon {
  width: 2.1rem;
  height: 2.1rem;
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--radius-sm);
  background: var(--primary-light);
  color: var(--primary-hover);
  font-size: 14px;
  font-weight: 700;
}

.plugin-market-item-body {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 0.2rem;
}

.plugin-market-item-head {
  display: flex;
  align-items: center;
  gap: 0.45rem;
}

.plugin-market-item-title {
  font-size: 13.5px;
  font-weight: 700;
  color: var(--text);
}

.plugin-market-badge {
  padding: 0.05rem 0.4rem;
  border-radius: 999px;
  background: var(--success-bg);
  border: 1px solid var(--success-border);
  color: var(--success-text);
  font-size: 11px;
  font-weight: 600;
  line-height: 1.5;
}

.plugin-market-item-desc {
  margin: 0;
  font-size: 12.5px;
  line-height: 1.55;
  color: var(--text-secondary);
}

.plugin-market-item-url {
  font-size: 11.5px;
  color: var(--text-faint);
  text-decoration: none;
  word-break: break-all;
}

/* 版本行：当前版本 / 最新版本，跟在描述下方、资源地址上方 */
.plugin-market-item-versions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 0.55rem;
  margin: 0.1rem 0 0;
  font-size: 11.5px;
  color: var(--text-muted);
}

.plugin-market-version {
  display: inline-flex;
  align-items: center;
  gap: 0.3rem;
  white-space: nowrap;
  font-size: 11.5px;
  color: var(--text-muted);
}

.plugin-market-version em {
  font-style: normal;
  font-weight: 650;
  font-family: var(--font-mono, ui-monospace, monospace);
  color: var(--text-secondary);
}

/* 本机版本落后时，最新版本用强调色提示「有新版」 */
.plugin-market-version.is-outdated em {
  color: var(--primary-hover);
}

.plugin-market-item-url:hover {
  color: var(--text-link);
  text-decoration: underline;
}

/*
 * MCP 条目的启动命令 / 地址：等宽小字，一行截断（完整内容在 title 里）。
 * 用 code 而不是 span 是为了让「空格分隔的参数」在原样排版下也读得清。
 */
.plugin-market-item-command {
  display: block;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 11.5px;
  color: var(--text-muted);
  background: transparent;
  padding: 0;
}

.plugin-market-action {
  flex-shrink: 0;
  min-width: 4.2rem;
  padding: 0.35rem 0.85rem;
  border: 1px solid var(--primary);
  border-radius: var(--radius-sm);
  background: var(--primary);
  color: #fff;
  font-size: 12.5px;
  font-weight: 600;
  box-shadow: none;
}

/* 右侧按钮组：安装 / 停用 / 卸载 +「详情」，纵向对齐条目中线。
   已安装条目最多同时出现 4 颗按钮（停用 / 卸载 / 详情 / 升级），窗口窄时允许换行，
   否则它们会把左侧的名称与描述挤成一列。 */
.plugin-market-item-actions {
  flex-shrink: 0;
  align-self: center;
  display: flex;
  align-items: center;
  justify-content: flex-end;
  flex-wrap: wrap;
  gap: 0.4rem;
}

/* 主操作（安装 / 启用 / 停用）的悬浮态。
   必须显式指定文字颜色：全局 `button:hover` 会把 color 改成 --primary-hover，
   与这里同为 --primary-hover 的背景色撞成一个色值，按钮文字看起来就「消失」了。
   写在 is-secondary / is-ghost 之前，让那两个更高优先级的规则覆盖过来。 */
.plugin-market-action:hover:not(:disabled) {
  background: var(--primary-hover);
  border-color: var(--primary-hover);
  color: #fff;
}

/* 「详情」：中性描边，不与主操作抢视觉重心 */
.plugin-market-action.is-secondary {
  min-width: 3.4rem;
  border-color: var(--border-strong);
  background: var(--surface-raised);
  color: var(--text-secondary);
}

.plugin-market-action.is-secondary:hover:not(:disabled) {
  border-color: var(--primary);
  color: var(--primary-hover);
  background: var(--surface-raised);
}

/* 已安装且已启用 → 停用：弱化成描边按钮，避免和「安装」抢视觉重心 */
.plugin-market-action.is-ghost {
  background: var(--surface-raised);
  border-color: var(--border-strong);
  color: var(--text-secondary);
}

/*
 * 「升级」：处在主操作左边，视觉上强于「详情」、弱于「安装」——
 * 用主色的描边（而不是实心填充），只在版本真的落后时才出现，所以不需要更重的强调。
 */
.plugin-market-action.is-upgrade {
  min-width: 3.4rem;
  border-color: var(--primary);
  background: var(--primary-light);
  color: var(--primary-hover);
  font-weight: 650;
}

.plugin-market-action.is-upgrade:hover:not(:disabled) {
  background: var(--primary);
  border-color: var(--primary);
  color: #fff;
}

/*
 * 「卸载」：危险操作，用 danger 系的文字色 + 中性描边 ——
 * 默认状态下不抢「停用 / 启用」的视觉重心，hover 才把边框与底色染红，点下去前有明确暗示。
 * 与「停用」的样式（is-ghost）刻意区分开：两者都在已安装条目上出现，不能长得一样。
 */
.plugin-market-action.is-danger {
  min-width: 3.4rem;
  border-color: var(--border-strong);
  background: var(--surface-raised);
  color: var(--danger);
}

.plugin-market-action.is-danger:hover:not(:disabled) {
  border-color: var(--danger);
  background: var(--danger);
  color: #fff;
}

.plugin-market-action.is-ghost:hover:not(:disabled) {
  background: var(--surface-raised);
  border-color: var(--danger);
  color: var(--danger);
}

.plugin-market-action:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}

.plugin-market-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  margin-top: 0.75rem;
  padding-top: 0.7rem;
  border-top: 1px solid var(--border);
}

.plugin-market-hint {
  font-size: 12px;
  color: var(--text-muted);
}

/* ---------------- 详情弹窗 ---------------- */

.plugin-detail-overlay {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 1rem;
  background: rgba(58, 54, 50, 0.32);
  backdrop-filter: blur(3px);
}

.plugin-detail-modal {
  width: min(620px, 100%);
  max-height: min(72vh, 640px);
  display: flex;
  flex-direction: column;
  padding: 1rem 1.1rem 0.85rem;
  border-radius: var(--radius-xl);
  border: 1px solid var(--border);
  background: var(--surface);
  box-shadow: var(--shadow-float);
  overflow: hidden;
}

.plugin-detail-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 0.75rem;
}

.plugin-detail-heading h3 {
  margin: 0;
  font-size: 16px;
  font-weight: 750;
  color: var(--text-heading);
}

.plugin-detail-id {
  margin: 0.15rem 0 0;
  font-size: 11.5px;
  color: var(--text-faint);
  font-family: var(--font-mono, ui-monospace, monospace);
}

.plugin-detail-meta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 0.5rem;
  margin: 0.6rem 0 0;
  padding-bottom: 0.6rem;
  border-bottom: 1px solid var(--border);
}

/*
 * MCP 的元信息竖排：启动命令 / 地址通常比技能的资源地址长，
 * 与「已安装」「连接方式」挤在一行会被压缩成省略号，读不全反而失去意义。
 */
.plugin-detail-meta-mcp {
  flex-direction: column;
  align-items: flex-start;
  gap: 0.3rem;
}

/* 详情里允许命令换行：这里不截断，用户就是来读完整命令 / 地址的 */
.plugin-detail-meta-mcp .plugin-market-item-command {
  white-space: normal;
  overflow: visible;
  text-overflow: clip;
  word-break: break-all;
}

.plugin-detail-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding-right: 0.2rem;
}

.plugin-detail-empty {
  margin: 0;
  padding: 2rem 0;
  text-align: center;
  font-size: 13px;
  color: var(--text-muted);
}

.plugin-detail-footer {
  display: flex;
  justify-content: flex-end;
  gap: 0.5rem;
  margin-top: 0.7rem;
  padding-top: 0.7rem;
  border-top: 1px solid var(--border);
}

.plugin-detail-done {
  min-width: 4.5rem;
  padding: 0.35rem 0.9rem;
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-sm);
  background: var(--surface-raised);
  color: var(--text-secondary);
  font-size: 12.5px;
  font-weight: 600;
  box-shadow: none;
}

.plugin-detail-done:hover:not(:disabled) {
  border-color: var(--primary);
  color: var(--primary-hover);
  background: var(--surface-raised);
}

.plugin-detail-fade-enter-active,
.plugin-detail-fade-leave-active {
  transition: opacity var(--transition-normal);
}

.plugin-detail-fade-enter-from,
.plugin-detail-fade-leave-to {
  opacity: 0;
}

/*
 * 详情正文的 Markdown 样式。
 *
 * 正文来自 `v-html`，scoped 样式选不中它，必须用 :deep()；
 * 这里的排版只覆盖「读文档」需要的部分（标题 / 列表 / 代码 / 表格 / 引用），
 * 字号比对话正文略小，避免整篇详情读起来过长。
 */
.plugin-detail-markdown {
  padding: 0.7rem 0.1rem 0.2rem;
  font-family: var(--font-reading);
  font-size: 13px;
  line-height: 1.7;
  color: var(--text-secondary);
  word-break: break-word;
}

.plugin-detail-markdown :deep(:first-child) {
  margin-top: 0;
}

.plugin-detail-markdown :deep(:last-child) {
  margin-bottom: 0;
}

.plugin-detail-markdown :deep(p) {
  margin: 0.5em 0;
}

.plugin-detail-markdown :deep(h1),
.plugin-detail-markdown :deep(h2),
.plugin-detail-markdown :deep(h3),
.plugin-detail-markdown :deep(h4) {
  margin: 1em 0 0.4em;
  font-family: var(--font-ui);
  font-weight: 750;
  line-height: 1.35;
  letter-spacing: -0.01em;
  color: var(--text-heading);
}

.plugin-detail-markdown :deep(h1) { font-size: 1.25em; }
.plugin-detail-markdown :deep(h2) { font-size: 1.12em; }
.plugin-detail-markdown :deep(h3) { font-size: 1.02em; }
.plugin-detail-markdown :deep(h4) { font-size: 0.98em; }

.plugin-detail-markdown :deep(ul),
.plugin-detail-markdown :deep(ol) {
  margin: 0.45em 0;
  padding-left: 1.35em;
}

.plugin-detail-markdown :deep(li) {
  margin: 0.22em 0;
}

.plugin-detail-markdown :deep(li > p) {
  margin: 0.2em 0;
}

.plugin-detail-markdown :deep(a) {
  color: var(--text-link);
  text-decoration: none;
  border-bottom: 1px solid rgba(143, 107, 66, 0.28);
}

.plugin-detail-markdown :deep(strong) {
  font-weight: 750;
  color: var(--text-heading);
}

.plugin-detail-markdown :deep(blockquote) {
  margin: 0.6em 0;
  padding: 0.35em 0.85em;
  border-left: 3px solid var(--primary);
  border-radius: 0 var(--radius-sm) var(--radius-sm) 0;
  background: var(--primary-light);
  color: var(--text-secondary);
}

.plugin-detail-markdown :deep(blockquote p) {
  margin: 0.25em 0;
}

.plugin-detail-markdown :deep(hr) {
  margin: 0.85em 0;
  border: none;
  border-top: 1px solid var(--border);
}

.plugin-detail-markdown :deep(code) {
  padding: 0.12em 0.35em;
  border-radius: 4px;
  background: var(--code-bg);
  color: var(--code-text);
  font-size: 0.9em;
  font-weight: 650;
}

.plugin-detail-markdown :deep(pre) {
  margin: 0.6em 0;
  padding: 0.7rem 0.85rem;
  border-radius: 8px;
  border: 1px solid var(--code-panel-border);
  background: var(--code-panel-bg);
  overflow-x: auto;
}

.plugin-detail-markdown :deep(pre code) {
  padding: 0;
  background: transparent;
  color: var(--code-panel-text);
  font-size: 12px;
  line-height: 1.55;
}

.plugin-detail-markdown :deep(table) {
  width: 100%;
  margin: 0.6em 0;
  border-collapse: collapse;
  font-size: 0.92em;
}

.plugin-detail-markdown :deep(th),
.plugin-detail-markdown :deep(td) {
  padding: 0.4em 0.6em;
  border: 1px solid var(--border);
  text-align: left;
}

.plugin-detail-markdown :deep(th) {
  background: var(--bg-deep);
  font-weight: 700;
}
</style>
