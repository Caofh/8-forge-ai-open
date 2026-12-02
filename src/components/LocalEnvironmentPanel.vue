<script setup lang="ts">
/**
 * 「环境-软件 → 本机已安装」面板：展示本机已装好的开发环境。
 *
 * 与「环境安装」tab 的区别：那个 tab 是**安装入口**（远程脚本 + 一键装），
 * 这个 tab 是**现状只读视图**——nvm 装了哪些 Node、当前用哪个、nrm 指向哪个镜像源、
 * Homebrew 装了哪些包、npm/pnpm 全局装了哪些包。
 *
 * 数据全部来自主进程 `bridge:scan-local-environment`（见 electron/app/local-environment.ts），
 * 本组件只负责排版，不做任何检测逻辑，也不写任何东西。
 */
import { computed, onMounted, ref, watch } from 'vue'
import { bridge } from '@/bridge'
import { isIpcAvailable } from '@/bridge/client'
import FloatingTooltip from '@/components/agent/FloatingTooltip.vue'
import { useFloatingTooltip } from '@/composables/useFloatingTooltip'
import { useToast } from '@/composables/useToast'
import type {
  LocalBrewPackageInfo,
  LocalEnvironmentScanResult,
  LocalToolInfo,
} from '@shared/bridge/ipc'

const emit = defineEmits<{
  'update:loading': [value: boolean]
}>()

const { show: showToast } = useToast()

/** 工具 path 的悬浮提示（沿用项目里 Git-tree / Agent 面板的浮动 tooltip）。 */
const { tooltip: pathTooltip, show: showPathTooltipRaw, hide: hidePathTooltip } = useFloatingTooltip()

/**
 * 加载态。
 *
 * loading 初值为 true：面板每次切 tab 都会重新挂载，若初值为 false，
 * 首帧会先渲染一屏「0 / 0 已安装 + 空列表」，下一帧才变骨架，出现肉眼可见的闪烁。
 * scanning 是内部的防并发标记——loading 初值为 true 时不能再拿它做「是否已在请求」的判断。
 */
const loading = ref(true)
const scanning = ref(false)
const loadError = ref('')
const result = ref<LocalEnvironmentScanResult | null>(null)
/** Homebrew 包列表的筛选关键字（brew 装上几十个包时很需要）。 */
const brewFilter = ref('')
/** Node 全局包列表的筛选关键字。 */
const packageFilter = ref('')

const tools = computed<LocalToolInfo[]>(() => result.value?.tools ?? [])
const installedTools = computed(() => tools.value.filter((tool) => tool.installed))
const missingTools = computed(() => tools.value.filter((tool) => !tool.installed))
const nvm = computed(() => result.value?.nvm ?? null)
const nrm = computed(() => result.value?.nrm ?? null)
const brew = computed(() => result.value?.brew ?? null)
const nodePackages = computed(() => result.value?.nodePackages ?? [])

const brewPackages = computed<LocalBrewPackageInfo[]>(() => [
  ...(brew.value?.formulae ?? []),
  ...(brew.value?.casks ?? []),
])

const filteredBrewPackages = computed(() => {
  const keyword = brewFilter.value.trim().toLowerCase()
  if (!keyword) return brewPackages.value
  return brewPackages.value.filter((item) => item.name.toLowerCase().includes(keyword))
})

const filteredNodePackages = computed(() => {
  const keyword = packageFilter.value.trim().toLowerCase()
  if (!keyword) return nodePackages.value
  return nodePackages.value.filter((item) => item.name.toLowerCase().includes(keyword))
})

/** 扫描时间：让用户知道这屏数据是什么时候拿到的（数据来自 30 秒缓存）。 */
const scannedAtText = computed(() => {
  const at = result.value?.scannedAt
  if (!at) return ''
  const date = new Date(at)
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
})

// ---------------------------------------------------------------------------
// 加载态：首屏用骨架屏占位，刷新时保留旧数据
// ---------------------------------------------------------------------------

/**
 * 是否处于「首屏加载」：此时没有任何数据可展示，用骨架屏把版面撑起来，
 * 而不是直接渲染一屏「0 / 0 已安装」的空壳（切 tab 时会一闪而过，很刺眼）。
 * 已扫过至少一次后再刷新，就走下面的 refreshing —— 保留旧数据、只给个提示条。
 */
const firstLoad = computed(() => loading.value && !result.value)
/** 已有数据时的刷新：数据留在原位，只显示顶部一条「正在重新扫描…」。 */
const refreshing = computed(() => loading.value && Boolean(result.value))
/** 骨架卡片数量：与本机常见工具数（12 个）对齐，避免骨架和真实内容高度差太多。 */
const toolSkeletonCount = 12

/**
 * 工具 path 的 tooltip 文案。
 *
 * 分三种情况：可点击复制的路径 / 由 shell 函数提供（如 nvm，没有独立可执行文件）/ 未找到。
 */
function pathTooltipText(tool: LocalToolInfo) {
  if (tool.path) return `${tool.path}\n单击复制路径`
  if (tool.installed) return '由 shell 函数提供（如 nvm.sh），无独立可执行文件'
  return '未在 PATH 中找到'
}

/**
 * 只有「可复制的路径」才提示「单击复制路径」。
 *
 * 否则会误导：未安装的工具没有路径可复制，nvm 这类由 shell 函数提供的工具也没有。
 */
function showPathTooltip(event: Event, tool: LocalToolInfo) {
  if (!tool.path) return
  showPathTooltipRaw(event, pathTooltipText(tool))
}

async function load(force = false) {
  if (!isIpcAvailable()) {
    loading.value = false
    loadError.value = '请在桌面客户端中查看本机环境'
    return
  }
  if (scanning.value) return
  scanning.value = true
  loading.value = true
  loadError.value = ''
  try {
    result.value = await bridge.app.scanLocalEnvironment({ force })
  } catch (error) {
    loadError.value = error instanceof Error ? error.message : '本机环境扫描失败'
  } finally {
    scanning.value = false
    loading.value = false
  }
}

/**
 * 把加载状态同步给父面板（顶部「刷新本机」按钮要靠它转圈 + 置灰）。
 *
 * immediate: true —— 挂载瞬间就先发一次初始值 true，父面板在切 tab 的那一帧
 * 就能显示「加载中…」，不用等扫描结束才收到通知。
 */
watch(loading, (value) => emit('update:loading', value), { immediate: true })

/** 复制版本 / 路径这类需要贴到终端里的文本。 */
async function copyText(text: string, label: string) {
  if (!text) return
  try {
    const ok = await bridge.app.copyText(text)
    showToast(ok ? `已复制${label}` : `复制${label}失败`, ok ? undefined : 'error')
  } catch (error) {
    showToast(error instanceof Error ? error.message : `复制${label}失败`, 'error')
  }
}

function initials(name: string) {
  const words = name.replace(/[^a-zA-Z0-9\u4e00-\u9fa5]+/g, ' ').trim().split(/\s+/)
  if (words.length > 1) return words.slice(0, 2).map((word) => word[0]).join('').toUpperCase()
  return Array.from(name).slice(0, 2).join('').toUpperCase()
}

onMounted(() => {
  void load()
})

defineExpose({ refresh: () => load(true) })
</script>

<template>
  <div class="local-env">
    <p v-if="loadError" class="local-env-warning">{{ loadError }}</p>
    <p v-else-if="result?.errors?.length" class="local-env-warning">{{ result.errors.join('；') }}</p>

    <!-- 已有数据时刷新：旧数据留在原位，只在顶部提示一句，避免整屏闪一下 -->
    <p v-if="refreshing" class="local-env-refreshing" role="status" aria-live="polite">
      <span class="mini-spinner" aria-hidden="true"></span>
      正在重新扫描本机环境…
    </p>

    <!-- 开发工具：先在 PATH 里把常用命令行工具扫一遍 -->
    <section class="env-group">
      <div class="group-heading">
        <div class="group-heading-copy">
          <span class="group-icon tools-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24"><path d="M14.7 6.3a4 4 0 0 0 5 5l-8.4 8.4a2.1 2.1 0 0 1-3-3z"/><path d="M5 4l4 4"/></svg>
          </span>
          <div>
            <div class="group-title-row">
              <h3>开发工具</h3>
              <!-- 骨架期先用占位徽标：数字在扫完之前没有意义 -->
              <span v-if="!firstLoad" class="count-badge">{{ installedTools.length }} / {{ tools.length }} 已安装</span>
              <span v-else class="badge-skeleton" aria-hidden="true"></span>
            </div>
            <p>本机 PATH 中可直接调用的命令行工具及其版本。</p>
          </div>
        </div>
        <span v-if="scannedAtText && !firstLoad" class="scanned-at">扫描于 {{ scannedAtText }}</span>
      </div>

      <!-- 首屏骨架：切 tab 时立刻给出「正在读取本机环境」的反馈 -->
      <div v-if="firstLoad" class="tool-grid" aria-busy="true" aria-label="正在扫描本机开发工具">
        <div v-for="index in toolSkeletonCount" :key="`tool-skeleton-${index}`" class="tool-card tool-card-skeleton">
          <div class="skeleton-row">
            <span class="skeleton-block skeleton-avatar"></span>
            <span class="skeleton-block skeleton-pill"></span>
          </div>
          <span class="skeleton-block skeleton-line skeleton-line-title"></span>
          <span class="skeleton-block skeleton-line skeleton-line-version"></span>
          <span class="skeleton-block skeleton-line skeleton-line-path"></span>
        </div>
      </div>

      <div v-else-if="tools.length" class="tool-grid">
        <article
          v-for="tool in tools"
          :key="tool.key"
          class="tool-card"
          :class="{ 'is-missing': !tool.installed }"
        >
          <div class="tool-topline">
            <span class="item-avatar" :class="tool.installed ? 'avatar-installed' : 'avatar-missing'">
              {{ initials(tool.name) }}
            </span>
            <span class="item-kind" :class="{ 'kind-missing': !tool.installed }">
              {{ tool.installed ? '已安装' : '未安装' }}
            </span>
          </div>
          <h4>{{ tool.name }}</h4>
          <p class="tool-version" :title="tool.version || '—'">{{ tool.version || '—' }}</p>
          <p
            class="tool-path"
            :class="{ 'is-function': tool.installed && !tool.path }"
            :title="tool.path ? undefined : (tool.installed ? '由 shell 函数提供（如 nvm.sh），无独立可执行文件' : '未在 PATH 中找到')"
            @mouseenter="showPathTooltip($event, tool)"
            @mouseleave="hidePathTooltip"
            @click="tool.path && copyText(tool.path, '路径')"
          >
            {{ tool.path || (tool.installed ? '由 shell 函数提供' : '未在 PATH 中找到') }}
          </p>
        </article>
      </div>
      <div v-else class="empty-list">暂无扫描结果</div>
    </section>

    <!-- NVM：当前版本 / default 别名 / 已安装版本 -->
    <section class="env-group">
      <div class="group-heading">
        <div class="group-heading-copy">
          <span class="group-icon nvm-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24"><path d="M12 3v6"/><path d="M12 21v-6"/><circle cx="12" cy="12" r="3"/><path d="M4 6h4M16 18h4"/></svg>
          </span>
          <div>
            <div class="group-title-row">
              <h3>NVM</h3>
              <span v-if="!firstLoad" class="count-badge">
                {{ nvm?.installed ? `v${nvm?.version || ''}` : '未安装' }} · {{ nvm?.versions?.length || 0 }} 个 Node 版本
              </span>
              <span v-else class="badge-skeleton" aria-hidden="true"></span>
            </div>
            <p>Node 版本管理器的当前选中版本、默认别名与全部已安装版本。</p>
          </div>
        </div>
      </div>

      <template v-if="firstLoad">
        <div class="meta-strip" aria-busy="true">
          <div v-for="index in 3" :key="`nvm-skeleton-${index}`" class="meta-item">
            <span class="skeleton-block skeleton-line skeleton-line-label"></span>
            <span class="skeleton-block skeleton-line skeleton-line-value"></span>
          </div>
        </div>
        <div class="line-skeleton-group" aria-hidden="true">
          <span class="skeleton-block skeleton-line"></span>
          <span class="skeleton-block skeleton-line skeleton-line-short"></span>
        </div>
      </template>

      <template v-else>
        <div class="meta-strip">
          <div class="meta-item">
            <span>当前版本</span>
            <b>{{ nvm?.current || '—' }}</b>
          </div>
          <div class="meta-item">
            <span>default 别名</span>
            <b>{{ nvm?.defaultAlias || '—' }}</b>
          </div>
          <div class="meta-item is-wide">
            <span>NVM 目录</span>
            <b class="is-mono" :title="nvm?.dir || ''" @click="nvm?.dir && copyText(nvm.dir, 'NVM 目录')">
              {{ nvm?.dir || '—' }}
            </b>
          </div>
        </div>

        <div v-if="nvm?.versions?.length" class="chip-row">
          <span
            v-for="version in nvm.versions"
            :key="version.version"
            class="version-chip"
            :class="{ 'is-current': version.current, 'is-default': version.isDefault }"
            :title="version.path"
          >
            {{ version.version }}
            <em v-if="version.current">当前</em>
            <em v-else-if="version.isDefault">默认</em>
          </span>
        </div>
        <div v-else class="empty-inline">未发现 nvm 管理的 Node 版本目录</div>
      </template>
    </section>

    <!-- NRM：当前镜像源与全部可选源 -->
    <section class="env-group">
      <div class="group-heading">
        <div class="group-heading-copy">
          <span class="group-icon nrm-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a15 15 0 0 1 0 18 15 15 0 0 1 0-18"/></svg>
          </span>
          <div>
            <div class="group-title-row">
              <h3>NRM</h3>
              <span v-if="!firstLoad" class="count-badge">
                {{ nrm?.installed ? `v${nrm?.version || ''}` : '未安装' }} · {{ nrm?.registries?.length || 0 }} 个镜像源
              </span>
              <span v-else class="badge-skeleton" aria-hidden="true"></span>
            </div>
            <p>npm 镜像源管理器当前指向的 registry，以及可切换的全部镜像源。</p>
          </div>
        </div>
      </div>

      <template v-if="firstLoad">
        <div class="current-registry is-skeleton" aria-hidden="true">
          <span class="skeleton-block skeleton-line skeleton-line-label"></span>
          <span class="skeleton-block skeleton-line skeleton-line-value"></span>
        </div>
        <div class="registry-list" aria-busy="true">
          <div v-for="index in 6" :key="`nrm-skeleton-${index}`" class="registry-row">
            <span class="skeleton-block skeleton-line skeleton-line-name"></span>
            <span class="skeleton-block skeleton-line"></span>
          </div>
        </div>
      </template>

      <template v-else>
        <div v-if="nrm?.current" class="current-registry">
          <span class="current-label">当前镜像源</span>
          <b>{{ nrm.current }}</b>
          <span v-if="nrm.registries.find(item => item.isCurrent)?.url" class="current-url">
            {{ nrm.registries.find(item => item.isCurrent)?.url }}
          </span>
        </div>

        <div v-if="nrm?.registries?.length" class="registry-list">
          <div
            v-for="registry in nrm.registries"
            :key="registry.name"
            class="registry-row"
            :class="{ 'is-current': registry.isCurrent }"
          >
            <span class="registry-name">{{ registry.name }}</span>
            <span class="registry-url" :title="registry.url">{{ registry.url }}</span>
            <span v-if="registry.isCurrent" class="registry-flag">使用中</span>
          </div>
        </div>
        <div v-else class="empty-inline">未读取到镜像源列表（nrm 未安装或命令不可用）</div>
      </template>
    </section>

    <!-- Homebrew：formula / cask 包列表 -->
    <section class="env-group">
      <div class="group-heading">
        <div class="group-heading-copy">
          <span class="group-icon brew-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24"><path d="M7 3h7v3a5 5 0 0 1 5 5v3a5 5 0 0 1-5 5H9a5 5 0 0 1-5-5v-2a5 5 0 0 1 3-4.6z"/><path d="M17 11h2a2 2 0 0 1 0 4h-2"/></svg>
          </span>
          <div>
            <div class="group-title-row">
              <h3>Homebrew</h3>
              <span v-if="!firstLoad" class="count-badge">
                {{ brew?.installed ? (brew?.version || '已安装') : '未安装' }} ·
                命令行 {{ brew?.formulae?.length || 0 }} · 应用 {{ brew?.casks?.length || 0 }}
              </span>
              <span v-else class="badge-skeleton" aria-hidden="true"></span>
            </div>
            <p>brew 已安装的命令行包（formula）与图形应用（cask）。</p>
          </div>
        </div>
        <div v-if="!firstLoad" class="group-actions">
          <span v-if="brew?.prefix" class="brew-prefix" :title="brew.prefix">{{ brew.prefix }}</span>
          <input
            v-if="brewPackages.length > 12"
            v-model="brewFilter"
            class="filter-input"
            type="search"
            placeholder="筛选包名"
          />
        </div>
      </div>

      <div v-if="firstLoad" class="package-grid" aria-busy="true">
        <div v-for="index in 8" :key="`brew-skeleton-${index}`" class="package-card">
          <div class="package-topline">
            <span class="skeleton-block skeleton-line skeleton-line-name"></span>
            <span class="skeleton-block skeleton-line skeleton-line-pill"></span>
          </div>
          <span class="skeleton-block skeleton-line skeleton-line-version-sm"></span>
        </div>
      </div>

      <div v-else-if="filteredBrewPackages.length" class="package-grid">
        <article v-for="item in filteredBrewPackages" :key="`${item.kind}:${item.name}`" class="package-card">
          <div class="package-topline">
            <span class="package-name" :title="item.name">{{ item.name }}</span>
            <span class="package-kind" :class="item.kind === 'cask' ? 'kind-cask' : 'kind-formula'">
              {{ item.kind === 'cask' ? 'cask' : 'formula' }}
            </span>
          </div>
          <span class="package-version">{{ item.version }}</span>
        </article>
      </div>
      <div v-else class="empty-inline">
        {{ brewPackages.length ? '没有匹配的包' : 'brew 未安装或未安装任何包' }}
      </div>
    </section>

    <!-- Node 全局包 -->
    <section class="env-group">
      <div class="group-heading">
        <div class="group-heading-copy">
          <span class="group-icon node-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24"><path d="M12 3l8 4.5v9L12 21l-8-4.5v-9z"/><path d="M12 12l8-4.5M12 12v9M12 12L4 7.5"/></svg>
          </span>
          <div>
            <div class="group-title-row">
              <h3>Node 全局包</h3>
              <span v-if="!firstLoad" class="count-badge">{{ nodePackages.length }} 个</span>
              <span v-else class="badge-skeleton" aria-hidden="true"></span>
            </div>
            <p>通过 npm / pnpm 全局安装的包（`npm ls -g` 与 `pnpm ls -g`）。</p>
          </div>
        </div>
        <div v-if="!firstLoad" class="group-actions">
          <input
            v-if="nodePackages.length > 12"
            v-model="packageFilter"
            class="filter-input"
            type="search"
            placeholder="筛选包名"
          />
        </div>
      </div>

      <div v-if="firstLoad" class="package-grid" aria-busy="true">
        <div v-for="index in 8" :key="`node-pkg-skeleton-${index}`" class="package-card">
          <div class="package-topline">
            <span class="skeleton-block skeleton-line skeleton-line-name"></span>
            <span class="skeleton-block skeleton-line skeleton-line-pill"></span>
          </div>
          <span class="skeleton-block skeleton-line skeleton-line-version-sm"></span>
        </div>
      </div>

      <div v-else-if="filteredNodePackages.length" class="package-grid">
        <article
          v-for="item in filteredNodePackages"
          :key="`${item.manager}:${item.name}`"
          class="package-card"
        >
          <div class="package-topline">
            <span class="package-name" :title="item.name">{{ item.name }}</span>
            <span class="package-kind" :class="item.manager === 'pnpm' ? 'kind-cask' : 'kind-formula'">
              {{ item.manager }}
            </span>
          </div>
          <span class="package-version">{{ item.version }}</span>
        </article>
      </div>
      <div v-else class="empty-inline">
        {{ nodePackages.length ? '没有匹配的包' : '未发现全局安装的 Node 包' }}
      </div>
    </section>

    <!-- 未安装的工具单列一行：避免用户误以为没被扫到 -->
    <p v-if="!firstLoad && missingTools.length" class="missing-note">
      未检测到：{{ missingTools.map(tool => tool.name).join('、') }}
    </p>

    <FloatingTooltip :tooltip="pathTooltip" />
  </div>
</template>

<style scoped>
.local-env {
  display: flex;
  flex-direction: column;
  gap: 1.25rem;
}

.local-env-warning {
  margin: 0;
  padding: 0.65rem 0.8rem;
  border: 1px solid rgba(199, 139, 66, 0.23);
  border-radius: var(--radius-sm);
  background: rgba(229, 174, 85, 0.09);
  color: #94652d;
  font-size: var(--text-sm);
}

/* 已有数据时刷新：一条轻提示，不动现有内容 */
.local-env-refreshing {
  display: flex;
  align-items: center;
  gap: 0.45rem;
  margin: 0;
  padding: 0.5rem 0.8rem;
  border: 1px solid rgba(184, 149, 106, 0.24);
  border-radius: var(--radius-sm);
  background: rgba(184, 149, 106, 0.08);
  color: var(--primary-hover);
  font-size: var(--text-sm);
  font-weight: 700;
}

.mini-spinner {
  flex: 0 0 auto;
  width: 0.78rem;
  height: 0.78rem;
  border: 2px solid rgba(154, 125, 88, 0.25);
  border-top-color: currentColor;
  border-radius: 999px;
  animation: localEnvSpin 0.7s linear infinite;
}

@keyframes localEnvSpin {
  to { transform: rotate(360deg); }
}

/*
 * 骨架屏。
 *
 * 沿用 Git-tree / Agent 面板里既有的 shimmer 手法（浅金色块 + 背景位移），
 * 让「切 tab 到本机已安装」这件事立刻有反馈，而不是先闪一屏空数据。
 */
.badge-skeleton,
.skeleton-block {
  display: block;
  border-radius: 999px;
  background: linear-gradient(
    90deg,
    rgba(184, 149, 106, 0.12),
    rgba(184, 149, 106, 0.28),
    rgba(184, 149, 106, 0.12)
  );
  background-size: 200% 100%;
  animation: localEnvShimmer 1.4s ease-in-out infinite;
}

.badge-skeleton {
  width: 6.5rem;
  height: 1rem;
  border-radius: 999px;
}

.skeleton-row {
  display: flex;
  align-items: center;
  gap: 0.55rem;
}

.skeleton-avatar {
  width: 2.1rem;
  height: 2.1rem;
  flex: 0 0 auto;
  border-radius: 0.68rem;
}

.skeleton-pill {
  width: 3.2rem;
  height: 1.05rem;
  margin-left: auto;
}

.skeleton-line {
  height: 0.72rem;
}

.skeleton-line-title {
  width: 58%;
  height: 0.9rem;
  margin: 0.55rem 0 0.3rem;
}

.skeleton-line-version {
  width: 42%;
  margin-bottom: 0.32rem;
}

.skeleton-line-path {
  width: 82%;
  height: 0.62rem;
}

.skeleton-line-label {
  width: 4.5rem;
  height: 0.6rem;
}

.skeleton-line-value {
  width: 6.5rem;
  height: 0.85rem;
}

.skeleton-line-name {
  width: 46%;
}

.skeleton-line-pill {
  width: 2.6rem;
  height: 0.9rem;
  margin-left: auto;
  flex: 0 0 auto;
}

.skeleton-line-version-sm {
  width: 36%;
  height: 0.62rem;
}

.skeleton-line-short {
  width: 45%;
}

.line-skeleton-group {
  display: grid;
  gap: 0.55rem;
}

.tool-card-skeleton {
  display: flex;
  flex-direction: column;
  gap: 0.18rem;
}

.current-registry.is-skeleton {
  gap: 0.6rem;
  border-color: rgba(158, 142, 122, 0.16);
  background: rgba(255, 255, 255, 0.66);
}

@keyframes localEnvShimmer {
  0% { background-position: 200% 0; }
  100% { background-position: -200% 0; }
}

@media (prefers-reduced-motion: reduce) {
  .badge-skeleton,
  .skeleton-block,
  .mini-spinner {
    animation: none;
  }
}

.env-group {
  padding: 1.2rem;
  border: 1px solid rgba(158, 142, 122, 0.18);
  border-radius: var(--radius-lg);
  background: rgba(255, 255, 255, 0.52);
}

.group-heading,
.group-heading-copy,
.group-title-row,
.group-actions,
.tool-topline,
.package-topline {
  display: flex;
  align-items: center;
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

.tools-icon {
  background: rgba(91, 135, 101, 0.12);
  color: #52775b;
}

.nvm-icon {
  background: rgba(120, 108, 170, 0.12);
  color: #6b5f9c;
}

.nrm-icon {
  background: rgba(100, 119, 159, 0.12);
  color: #5b6d92;
}

.brew-icon {
  background: rgba(184, 149, 106, 0.14);
  color: #8a6f4c;
}

.node-icon {
  background: rgba(84, 140, 96, 0.12);
  color: #4c7a58;
}

.group-title-row {
  gap: 0.6rem;
}

.group-title-row h3 {
  margin: 0;
  font-size: var(--text-xl);
}

.group-heading p {
  margin: 0.18rem 0 0;
  color: var(--text-muted);
  font-size: var(--text-sm);
}

.count-badge,
.item-kind,
.package-kind,
.registry-flag {
  border-radius: 999px;
  font-size: var(--text-2xs);
  font-weight: 700;
}

.count-badge {
  padding: 0.12rem 0.5rem;
  background: rgba(184, 149, 106, 0.12);
  color: var(--text-muted);
}

.scanned-at {
  flex: 0 0 auto;
  color: var(--text-faint);
  font-size: var(--text-2xs);
  font-weight: 650;
}

.group-actions {
  justify-content: flex-end;
  gap: 0.5rem;
  flex-wrap: wrap;
}

.brew-prefix {
  padding: 0.2rem 0.5rem;
  border-radius: 999px;
  background: rgba(184, 149, 106, 0.1);
  color: var(--text-muted);
  font-family: var(--font-mono);
  font-size: 11px;
}

.filter-input {
  width: 10rem;
  padding: 0.32rem 0.55rem;
  border: 1px solid rgba(158, 142, 122, 0.26);
  border-radius: 0.6rem;
  background: rgba(255, 255, 255, 0.8);
  font-size: var(--text-sm);
}

/* 开发工具 */
.tool-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(13rem, 1fr));
  gap: 0.8rem;
}

.tool-card {
  min-width: 0;
  padding: 0.6rem 0.8rem 0.7rem;
  border: 1px solid rgba(158, 142, 122, 0.18);
  border-radius: var(--radius-md);
  background: linear-gradient(145deg, rgba(255, 255, 255, 0.9), rgba(249, 246, 240, 0.72));
}

.tool-card.is-missing {
  background: linear-gradient(145deg, rgba(250, 249, 247, 0.9), rgba(243, 241, 238, 0.7));
}

.tool-topline {
  gap: 0.55rem;
}

.item-avatar {
  display: grid;
  place-items: center;
  width: 2.1rem;
  height: 2.1rem;
  flex: 0 0 auto;
  border-radius: 0.68rem;
  font-size: var(--text-xs);
  font-weight: 850;
  letter-spacing: -0.02em;
}

.avatar-installed {
  background: linear-gradient(145deg, #edf4ed, #dceadc);
  color: #4e7256;
}

.avatar-missing {
  background: linear-gradient(145deg, #f2f1ef, #e6e4e0);
  color: #96908a;
}

.item-kind {
  margin-left: auto;
  padding: 0.15rem 0.48rem;
  background: rgba(91, 135, 101, 0.13);
  color: #4e7256;
}

.item-kind.kind-missing {
  background: rgba(150, 144, 138, 0.14);
  color: #8b857f;
}

.tool-card h4 {
  margin: 0.35rem 0 0.25rem;
  overflow-wrap: anywhere;
  color: var(--text-heading);
  font-size: var(--text-md);
  line-height: 1.4;
}

.tool-version {
  margin: 0;
  color: var(--primary-hover);
  font-family: var(--font-mono);
  font-size: 11.5px;
  font-weight: 700;
}

.tool-path {
  margin: 0.2rem 0 0;
  overflow: hidden;
  color: var(--text-faint);
  font-family: var(--font-mono);
  font-size: 10.5px;
  text-overflow: ellipsis;
  white-space: nowrap;
  cursor: pointer;
}

.tool-path.is-function {
  font-family: var(--font-ui);
  font-style: italic;
  cursor: default;
}

.tool-path:hover {
  color: var(--text-link);
}

/* NVM */
.meta-strip {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(10rem, 1fr));
  gap: 0.6rem;
  margin-bottom: 0.85rem;
}

.meta-item {
  display: flex;
  flex-direction: column;
  gap: 0.2rem;
  padding: 0.5rem 0.7rem;
  border: 1px solid rgba(158, 142, 122, 0.16);
  border-radius: 0.7rem;
  background: rgba(255, 255, 255, 0.66);
}

.meta-item.is-wide {
  grid-column: span 2;
}

.meta-item span {
  color: var(--text-faint);
  font-size: var(--text-2xs);
  font-weight: 700;
}

.meta-item b {
  overflow: hidden;
  color: var(--text-heading);
  font-size: var(--text-md);
  font-weight: 800;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.meta-item b.is-mono {
  font-family: var(--font-mono);
  font-size: 11.5px;
  cursor: pointer;
}

.chip-row {
  display: flex;
  flex-wrap: wrap;
  gap: 0.45rem;
}

.version-chip {
  display: inline-flex;
  align-items: center;
  gap: 0.3rem;
  padding: 0.22rem 0.55rem;
  border: 1px solid rgba(158, 142, 122, 0.22);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.78);
  color: var(--text-secondary);
  font-family: var(--font-mono);
  font-size: 11.5px;
  font-weight: 700;
}

.version-chip.is-default {
  border-color: rgba(184, 149, 106, 0.42);
  background: rgba(184, 149, 106, 0.12);
  color: var(--primary-hover);
}

.version-chip.is-current {
  border-color: rgba(91, 135, 101, 0.42);
  background: rgba(91, 135, 101, 0.14);
  color: #456b4d;
}

.version-chip em {
  padding: 0 0.28rem;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.72);
  font-family: var(--font-ui);
  font-size: 10px;
  font-style: normal;
  font-weight: 800;
}

/* NRM */
.current-registry {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  margin-bottom: 0.7rem;
  padding: 0.5rem 0.7rem;
  border: 1px solid rgba(100, 119, 159, 0.26);
  border-radius: 0.7rem;
  background: rgba(100, 119, 159, 0.08);
}

.current-label {
  color: var(--text-faint);
  font-size: var(--text-2xs);
  font-weight: 750;
}

.current-registry b {
  color: var(--text-heading);
  font-size: var(--text-md);
  font-weight: 850;
}

.current-url {
  overflow: hidden;
  color: var(--text-muted);
  font-family: var(--font-mono);
  font-size: 11px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.registry-list {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(16rem, 1fr));
  gap: 0.45rem;
}

.registry-row {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  min-width: 0;
  padding: 0.4rem 0.6rem;
  border: 1px solid rgba(158, 142, 122, 0.16);
  border-radius: 0.6rem;
  background: rgba(255, 255, 255, 0.66);
}

.registry-row.is-current {
  border-color: rgba(100, 119, 159, 0.34);
  background: rgba(100, 119, 159, 0.08);
}

.registry-name {
  flex: 0 0 auto;
  color: var(--text-heading);
  font-size: var(--text-sm);
  font-weight: 800;
}

.registry-url {
  min-width: 0;
  overflow: hidden;
  color: var(--text-faint);
  font-family: var(--font-mono);
  font-size: 10.5px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.registry-flag {
  margin-left: auto;
  flex: 0 0 auto;
  padding: 0.1rem 0.42rem;
  background: rgba(100, 119, 159, 0.16);
  color: #4f6087;
}

/* 包列表 */
.package-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(13rem, 1fr));
  gap: 0.45rem;
}

.package-card {
  display: flex;
  flex-direction: column;
  gap: 0.18rem;
  min-width: 0;
  padding: 0.42rem 0.6rem;
  border: 1px solid rgba(158, 142, 122, 0.16);
  border-radius: 0.6rem;
  background: rgba(255, 255, 255, 0.66);
}

.package-topline {
  gap: 0.4rem;
  min-width: 0;
}

.package-name {
  min-width: 0;
  overflow: hidden;
  color: var(--text-heading);
  font-size: var(--text-sm);
  font-weight: 750;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.package-kind {
  margin-left: auto;
  flex: 0 0 auto;
  padding: 0.08rem 0.4rem;
}

.kind-formula {
  background: rgba(91, 135, 101, 0.13);
  color: #4e7256;
}

.kind-cask {
  background: rgba(184, 149, 106, 0.16);
  color: #8a6f4c;
}

.package-version {
  overflow: hidden;
  color: var(--text-faint);
  font-family: var(--font-mono);
  font-size: 10.5px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.empty-list,
.empty-inline {
  border: 1px dashed rgba(158, 142, 122, 0.28);
  border-radius: var(--radius-md);
  color: var(--text-faint);
  font-size: var(--text-sm);
}

.empty-list {
  display: grid;
  place-items: center;
  min-height: 8rem;
}

.empty-inline {
  padding: 0.8rem 0.9rem;
}

.missing-note {
  margin: 0;
  color: var(--text-faint);
  font-size: var(--text-sm);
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

  .meta-item.is-wide {
    grid-column: span 1;
  }
}
</style>
