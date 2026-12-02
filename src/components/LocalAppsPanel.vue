<script setup lang="ts">
/**
 * 「环境-软件 → 本机已安装软件」面板：列出这台 Mac 上装了什么软件。
 *
 * 数据来自主进程 `bridge:scan-local-apps`（见 electron/app/local-environment.ts）：
 * 扫描 /Applications、~/Applications、/Applications/Utilities 下的 .app，
 * 用 plutil 读 Info.plist 取版本/包名，用 sips 把 .icns 转成 PNG 做图标。
 *
 * 同样的定位：只读展示，不安装、不卸载、不改任何东西。
 */
import { computed, onMounted, ref, watch } from 'vue'
import { bridge } from '@/bridge'
import { isIpcAvailable } from '@/bridge/client'
import { useToast } from '@/composables/useToast'
import type { LocalInstalledAppInfo, LocalInstalledAppsResult } from '@shared/bridge/ipc'

const emit = defineEmits<{
  'update:loading': [value: boolean]
}>()

const { show: showToast } = useToast()

const loading = ref(true)
/**
 * 防并发标记。
 *
 * loading 初值为 true（切 tab 时先渲染骨架屏，避免闪一屏空数据），
 * 因此不能再用它判断「是否已在请求」，单独用 scanning 记。
 */
const scanning = ref(false)
const loadError = ref('')
const result = ref<LocalInstalledAppsResult | null>(null)
const keyword = ref('')
/** 目录筛选：'all' | '/Applications' | '~/Applications' | '/Applications/Utilities' */
const locationFilter = ref('all')
/** 正在打开/定位的 App 路径，避免连点。 */
const busyPath = ref('')

/** 首屏加载：还没有任何数据，用骨架屏占位。 */
const firstLoad = computed(() => loading.value && !result.value)
/** 已有数据时刷新：旧列表留在原位，只提示一句。 */
const refreshing = computed(() => loading.value && Boolean(result.value))
/** 骨架卡片数量：一屏大致能看到这么多张，撑住版面高度。 */
const appSkeletonCount = 12

const apps = computed(() => result.value?.apps ?? [])

/** 实际出现过的目录（避免固定项里空着还显示筛选项）。 */
const locations = computed(() => {
  const counts = new Map<string, number>()
  for (const app of apps.value) counts.set(app.location, (counts.get(app.location) || 0) + 1)
  return Array.from(counts.entries())
    .map(([location, count]) => ({ location, count }))
    .sort((a, b) => b.count - a.count)
})

const filteredApps = computed(() => {
  const text = keyword.value.trim().toLowerCase()
  return apps.value.filter((app) => {
    if (locationFilter.value !== 'all' && app.location !== locationFilter.value) return false
    if (!text) return true
    return app.name.toLowerCase().includes(text)
      || (app.bundleId || '').toLowerCase().includes(text)
      || app.path.toLowerCase().includes(text)
  })
})

/** 该 App 的「版本」是否可用：取不到时界面显示 —，不要留空。 */
function appVersion(app: LocalInstalledAppInfo) {
  return app.version || '—'
}

async function load(force = false) {
  if (!isIpcAvailable()) {
    loading.value = false
    loadError.value = '请在桌面客户端中查看本机软件'
    return
  }
  if (scanning.value) return
  scanning.value = true
  loading.value = true
  loadError.value = ''
  try {
    result.value = await bridge.app.scanLocalApps({ force })
  } catch (error) {
    loadError.value = error instanceof Error ? error.message : '本机软件扫描失败'
  } finally {
    scanning.value = false
    loading.value = false
  }
}

/**
 * 把加载状态同步给父面板（顶部「刷新本机」按钮靠它转圈 + 置灰）。
 * immediate: true 保证切 tab 的那一帧父面板就已经是「加载中…」。
 */
watch(loading, (value) => emit('update:loading', value), { immediate: true })

/** 打开 App（.app 是目录，走 shell.openPath，等价于双击）。 */
async function openApp(app: LocalInstalledAppInfo) {
  if (busyPath.value) return
  busyPath.value = app.path
  try {
    await bridge.app.openLocalPath({ path: app.path })
    showToast(`已打开 ${app.name}`)
  } catch (error) {
    showToast(error instanceof Error ? error.message : `打开 ${app.name} 失败`, 'error')
  } finally {
    busyPath.value = ''
  }
}

/** 在 Finder 中显示 .app，方便用户拖拽/查看所在目录。 */
async function revealApp(app: LocalInstalledAppInfo) {
  if (busyPath.value) return
  busyPath.value = app.path
  try {
    await bridge.app.revealInFinder({ path: app.path })
  } catch (error) {
    showToast(error instanceof Error ? error.message : '在 Finder 中显示失败', 'error')
  } finally {
    busyPath.value = ''
  }
}

async function copyPath(app: LocalInstalledAppInfo) {
  try {
    await bridge.app.copyText(app.path)
    showToast(`已复制 ${app.name} 路径`)
  } catch (error) {
    showToast(error instanceof Error ? error.message : '复制路径失败', 'error')
  }
}

onMounted(() => {
  void load()
})

defineExpose({ refresh: () => load(true) })
</script>

<template>
  <div class="local-apps">
    <p v-if="loadError" class="local-apps-warning">{{ loadError }}</p>

    <!-- 已有数据时刷新：列表留在原位，只提示一句 -->
    <p v-if="refreshing" class="local-apps-refreshing" role="status" aria-live="polite">
      <span class="mini-spinner" aria-hidden="true"></span>
      正在重新扫描本机软件…
    </p>

    <div class="apps-toolbar">
      <input v-model="keyword" class="apps-search" type="search" placeholder="搜索软件名 / 包名 / 路径" :disabled="firstLoad" />
      <div v-if="!firstLoad && locations.length > 1" class="location-filter">
        <button
          type="button"
          :class="{ active: locationFilter === 'all' }"
          @click="locationFilter = 'all'"
        >
          全部 {{ apps.length }}
        </button>
        <button
          v-for="item in locations"
          :key="item.location"
          type="button"
          :class="{ active: locationFilter === item.location }"
          :title="item.location"
          @click="locationFilter = item.location"
        >
          {{ item.location }} {{ item.count }}
        </button>
      </div>
    </div>

    <!-- 首屏骨架：切 tab 到「本机已安装软件」时立刻给出反馈 -->
    <div v-if="firstLoad" class="apps-grid" aria-busy="true" aria-label="正在扫描本机已安装软件">
      <div v-for="index in appSkeletonCount" :key="`app-skeleton-${index}`" class="app-card app-card-skeleton">
        <div class="app-topline">
          <span class="skeleton-block skeleton-icon"></span>
          <div class="skeleton-titles">
            <span class="skeleton-block skeleton-line skeleton-line-title"></span>
            <span class="skeleton-block skeleton-line skeleton-line-version"></span>
          </div>
        </div>
        <span class="skeleton-block skeleton-line skeleton-line-path"></span>
        <span class="skeleton-block skeleton-line skeleton-line-bundle"></span>
        <div class="app-actions">
          <span v-for="btn in 3" :key="btn" class="skeleton-block skeleton-button"></span>
        </div>
      </div>
    </div>

    <div v-else-if="filteredApps.length" class="apps-grid">
      <article
        v-for="app in filteredApps"
        :key="app.path"
        class="app-card"
        :class="{ 'is-busy': busyPath === app.path }"
      >
        <div class="app-topline">
          <img
            v-if="app.iconDataUrl"
            class="app-icon"
            :src="app.iconDataUrl"
            :alt="app.name"
            loading="lazy"
          />
          <span v-else class="app-icon app-icon-fallback">{{ app.name.slice(0, 2) }}</span>
          <div class="app-titles">
            <h4 :title="app.name">{{ app.name }}</h4>
            <span class="app-version">{{ appVersion(app) }}</span>
          </div>
        </div>

        <p class="app-meta" :title="app.path">{{ app.path }}</p>
        <p v-if="app.bundleId" class="app-bundle" :title="app.bundleId">{{ app.bundleId }}</p>

        <div class="app-actions">
          <button type="button" class="app-action-btn" :disabled="Boolean(busyPath)" @click="openApp(app)">
            打开
          </button>
          <button type="button" class="app-action-btn" :disabled="Boolean(busyPath)" @click="revealApp(app)">
            定位
          </button>
          <button type="button" class="app-action-btn" :disabled="Boolean(busyPath)" @click="copyPath(app)">
            复制路径
          </button>
        </div>
      </article>
    </div>

    <div v-else class="empty-list">
      {{ apps.length ? '没有匹配的软件' : '未在 /Applications 与 ~/Applications 发现已安装的应用' }}
    </div>

    <p v-if="!firstLoad" class="apps-note">
      共 {{ apps.length }} 个应用，展示 {{ filteredApps.length }} 个；数据来源于 /Applications、~/Applications、/Applications/Utilities。
    </p>
  </div>
</template>

<style scoped>
.local-apps {
  display: flex;
  flex-direction: column;
  gap: 1rem;
}

.local-apps-warning {
  margin: 0;
  padding: 0.65rem 0.8rem;
  border: 1px solid rgba(199, 139, 66, 0.23);
  border-radius: var(--radius-sm);
  background: rgba(229, 174, 85, 0.09);
  color: #94652d;
  font-size: var(--text-sm);
}

/* 已有数据时刷新：一条轻提示，不动现有列表 */
.local-apps-refreshing {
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
  animation: localAppsSpin 0.7s linear infinite;
}

@keyframes localAppsSpin {
  to { transform: rotate(360deg); }
}

/*
 * 骨架屏。
 *
 * 沿用 Git-tree / Agent 面板里既有的 shimmer 手法（浅金色块 + 背景位移）：
 * 切 tab 到「本机已安装软件」时立刻有内容占位，而不是先闪一屏空列表。
 */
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
  animation: localAppsShimmer 1.4s ease-in-out infinite;
}

.app-card-skeleton {
  gap: 0.5rem;
}

.skeleton-icon {
  width: 2.6rem;
  height: 2.6rem;
  flex: 0 0 auto;
  border-radius: 0.6rem;
}

.skeleton-titles {
  display: grid;
  gap: 0.35rem;
  flex: 1;
  min-width: 0;
}

.skeleton-line {
  height: 0.7rem;
}

.skeleton-line-title {
  width: 62%;
  height: 0.85rem;
}

.skeleton-line-version {
  width: 34%;
  height: 0.6rem;
}

.skeleton-line-path {
  width: 88%;
  height: 0.6rem;
}

.skeleton-line-bundle {
  width: 55%;
  height: 0.6rem;
}

.skeleton-button {
  flex: 1;
  height: 1.55rem;
  border-radius: 0.6rem;
}

@keyframes localAppsShimmer {
  0% { background-position: 200% 0; }
  100% { background-position: -200% 0; }
}

@media (prefers-reduced-motion: reduce) {
  .skeleton-block,
  .mini-spinner {
    animation: none;
  }
}

.apps-toolbar {
  display: flex;
  align-items: center;
  gap: 0.75rem;
  flex-wrap: wrap;
}

.apps-search {
  width: 18rem;
  max-width: 100%;
  padding: 0.45rem 0.7rem;
  border: 1px solid rgba(158, 142, 122, 0.26);
  border-radius: 0.7rem;
  background: rgba(255, 255, 255, 0.82);
  font-size: var(--text-sm);
}

.location-filter {
  display: inline-flex;
  flex-wrap: wrap;
  gap: 0.18rem;
  padding: 0.18rem;
  border: 1px solid rgba(184, 149, 106, 0.18);
  border-radius: 8px;
  background: rgba(184, 149, 106, 0.08);
}

.location-filter button {
  padding: 0.36rem 0.6rem;
  border: 0;
  border-radius: 6px;
  background: transparent;
  box-shadow: none;
  color: var(--text-secondary);
  font-size: var(--text-2xs);
  font-weight: 750;
}

.location-filter button:hover:not(:disabled) {
  background: rgba(184, 149, 106, 0.14);
  transform: none;
  box-shadow: none;
}

.location-filter button.active {
  background: rgba(255, 255, 255, 0.94);
  color: var(--primary-hover);
  box-shadow: 0 0.25rem 0.7rem rgba(128, 102, 73, 0.08);
}

.apps-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(15rem, 1fr));
  gap: 0.8rem;
}

.app-card {
  display: flex;
  flex-direction: column;
  min-width: 0;
  padding: 0.7rem 0.8rem 0.75rem;
  border: 1px solid rgba(158, 142, 122, 0.18);
  border-radius: var(--radius-md);
  background: linear-gradient(145deg, rgba(255, 255, 255, 0.92), rgba(249, 246, 240, 0.74));
  transition: transform var(--transition-fast), border-color var(--transition-normal), box-shadow var(--transition-normal);
}

.app-card:hover {
  transform: translateY(-2px);
  border-color: rgba(184, 149, 106, 0.34);
  box-shadow: 0 0.7rem 1.7rem rgba(97, 78, 58, 0.09), inset 0 1px 0 rgba(255, 255, 255, 0.96);
}

.app-card.is-busy {
  opacity: 0.7;
}

.app-topline {
  display: flex;
  align-items: center;
  gap: 0.6rem;
  min-width: 0;
}

.app-icon {
  width: 2.6rem;
  height: 2.6rem;
  flex: 0 0 auto;
  border-radius: 0.6rem;
  object-fit: contain;
}

.app-icon-fallback {
  display: grid;
  place-items: center;
  background: linear-gradient(145deg, #eef0f7, #dfe4f0);
  color: #586a8d;
  font-size: var(--text-xs);
  font-weight: 850;
}

.app-titles {
  min-width: 0;
  flex: 1;
}

.app-titles h4 {
  margin: 0;
  overflow: hidden;
  color: var(--text-heading);
  font-size: var(--text-md);
  font-weight: 800;
  line-height: 1.35;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.app-version {
  color: var(--text-faint);
  font-family: var(--font-mono);
  font-size: 10.5px;
}

.app-meta {
  margin: 0.45rem 0 0;
  overflow: hidden;
  color: var(--text-muted);
  font-family: var(--font-mono);
  font-size: 10.5px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.app-bundle {
  margin: 0.15rem 0 0;
  overflow: hidden;
  color: var(--text-faint);
  font-size: 10.5px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.app-actions {
  display: flex;
  gap: 0.35rem;
  margin-top: 0.6rem;
}

.app-action-btn {
  flex: 1;
  padding: 0.3rem 0;
  border-color: rgba(184, 149, 106, 0.26);
  background: rgba(184, 149, 106, 0.11);
  color: var(--primary-hover);
  box-shadow: none;
  font-size: 11.5px;
  font-weight: 750;
}

.app-action-btn:hover:not(:disabled) {
  background: linear-gradient(135deg, #b8956a, #9a7d58);
  color: #fffdf8;
  transform: none;
}

.empty-list {
  display: grid;
  place-items: center;
  min-height: 10rem;
  border: 1px dashed rgba(158, 142, 122, 0.28);
  border-radius: var(--radius-md);
  color: var(--text-faint);
  font-size: var(--text-sm);
}

.apps-note {
  margin: 0;
  color: var(--text-faint);
  font-size: var(--text-sm);
}
</style>
