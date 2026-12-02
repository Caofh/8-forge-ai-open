<script setup lang="ts">
/**
 * 「音乐」底部弹窗（三击会话区音乐按钮打开）。
 *
 * 形态：从窗口底部缓动上滑，高度随内容（表头 + 一页 5 行 + 分页 + 底部文案条）自适应，
 * 窗口过矮时才封顶并让列表内部滚动；背后是一层半透明蒙层，点蒙层关闭。
 * 内容：左右两栏 —— 左侧「官方推荐背景音乐」是线上表 `8ForgeAi_md_music` 的曲目
 * （勾选后可「应用」到右侧），右侧「我的音乐」是本机 SQLite 里用户自己的列表，
 * 两栏都带分页。
 *
 * 为什么挂在 App 根部而不是 AgentPanel 里：
 * 顶部 tab 是 v-if 切换、模块组件会被真实卸载，弹窗放进模块里会在切 tab 时被连带销毁。
 * 开关状态在 useBackgroundMusic 单例里（musicLibraryOpen），触发按钮在 AgentPanel，
 * 两者共享同一份状态。
 *
 * 数据侧：两栏都不是组件内存了 —— 官方列表每次打开弹窗从线上拉一次（运营改表即时生效），
 * 我的音乐由主进程读写本机 SQLite（agents/sql-DB/music.sqlite）。组件只负责渲染与交互，
 * 增删都走 composable 里的方法，避免「组件里改了一份、单例里还是旧值」。
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useBackgroundMusic } from '@/composables/useBackgroundMusic'
import { openExternalHttpUrl } from '@/utils/external-link'
import { isUserAddedTrackKey } from '@shared/music/track-key'
import type { MyMusicRecord, OfficialMusicTrack } from '@shared/music/types'

const { t } = useI18n({ useScope: 'global' })
const {
  playlist,
  officialTracks,
  myMusicRecords,
  officialFallbackMessage,
  mineLoaded,
  currentMusicKey,
  musicPlaying,
  musicVolume,
  musicMuted,
  musicLibraryOpen,
  setMusicVolume,
  commitMusicVolume,
  toggleMusicMute,
  playMusicTrack,
  toggleOfficialPreview,
  toggleMusicPlayback,
  closeMusicLibrary,
  addTrackToMyMusic,
  openAddMusic,
  openEditMusic,
  removeTrackFromMyMusic,
  removeTracksFromMyMusic,
  isTrackInMyMusic,
  loadMusicLibrary,
} = useBackgroundMusic()

/**
 * 每页条数：与设计稿一致 —— 一栏一页排 5 行，底部用页码翻页。
 */
const PAGE_SIZE = 5

/** 左侧「官方推荐」当前页（从 1 开始） */
const officialPage = ref(1)
/** 右侧「我的音乐」当前页 */
const minePage = ref(1)
/** 左侧勾选的曲目 trackKey（准备「应用」到我的音乐） */
const selectedKeys = ref<string[]>([])
/** 右侧勾选的行 id（准备批量「删除」） */
const selectedMineIds = ref<number[]>([])
/** 正在加载官方列表（首次打开 / 手动刷新时给个转圈状态） */
const officialRefreshing = ref(false)

const officialTotalPages = computed(() =>
  Math.max(1, Math.ceil(officialTracks.value.length / PAGE_SIZE)),
)
const mineTotalPages = computed(() =>
  Math.max(1, Math.ceil(myMusicRecords.value.length / PAGE_SIZE)),
)

function pageSlice<T>(list: T[], page: number) {
  const start = (page - 1) * PAGE_SIZE
  return list.slice(start, start + PAGE_SIZE)
}

const officialPageTracks = computed(() =>
  pageSlice(officialTracks.value, officialPage.value),
)
const minePageTracks = computed(() =>
  pageSlice(myMusicRecords.value, minePage.value),
)

/** 页码按钮序列：页数不多时全列，多了就只给当前页附近（避免撑爆一栏宽度）。 */
function pageNumbers(total: number, current: number) {
  const pages: number[] = []
  for (let i = 1; i <= total; i += 1) {
    if (total <= 7 || Math.abs(i - current) <= 1 || i === 1 || i === total) {
      pages.push(i)
    }
  }
  return pages
}

/* ------------------------------------------------------------ 官方推荐 */

/** 官方条目的播放列表 id：与 composable 里 toOfficialTrackData 保持一致（= trackKey）。 */
function officialTrackId(track: OfficialMusicTrack) {
  return track.trackKey
}

function isSelected(trackKey: string) {
  return selectedKeys.value.includes(trackKey)
}

function toggleSelect(trackKey: string) {
  selectedKeys.value = isSelected(trackKey)
    ? selectedKeys.value.filter((key) => key !== trackKey)
    : [...selectedKeys.value, trackKey]
}

/** 「应用」：把曲目加进我的音乐（已在其中的不重复加）。 */
async function applyTrack(track: OfficialMusicTrack) {
  const added = await addTrackToMyMusic(track)
  if (added) {
    // 加入成功后从勾选集里去掉，避免「应用选中」把它再算一遍。
    selectedKeys.value = selectedKeys.value.filter((key) => key !== track.trackKey)
    minePage.value = mineTotalPages.value
  }
}

/** 「应用选中」：批量把勾选的曲目加进我的音乐。 */
async function applySelected() {
  const keys = selectedKeys.value.slice()
  if (!keys.length) return
  for (const key of keys) {
    const track = officialTracks.value.find((item) => item.trackKey === key)
    if (track) await addTrackToMyMusic(track)
  }
  selectedKeys.value = []
  minePage.value = mineTotalPages.value
}

/* ------------------------------------------------------------ 我的音乐 */

function isMineSelected(id: number) {
  return selectedMineIds.value.includes(id)
}

function toggleMineSelect(id: number) {
  selectedMineIds.value = isMineSelected(id)
    ? selectedMineIds.value.filter((item) => item !== id)
    : [...selectedMineIds.value, id]
}

/** 「删除」：从我的音乐里移除（不影响官方推荐；正在播放的这首不会被打断）。 */
async function removeTrack(id: number) {
  const removed = await removeTrackFromMyMusic(id)
  if (removed) {
    selectedMineIds.value = selectedMineIds.value.filter((item) => item !== id)
    if (minePage.value > mineTotalPages.value) minePage.value = mineTotalPages.value
  }
}

/** 「删除选中」：批量从我的音乐移除。 */
async function removeSelectedMine() {
  const ids = selectedMineIds.value.slice()
  if (!ids.length) return
  const removed = await removeTracksFromMyMusic(ids)
  if (removed > 0) {
    selectedMineIds.value = []
    if (minePage.value > mineTotalPages.value) minePage.value = mineTotalPages.value
  }
}

/** 点曲名播放：官方条目与我的音乐条目用各自的播放列表 id（左侧亮左行、右侧亮右行）。 */
function playOfficial(track: OfficialMusicTrack) {
  playMusicTrack(officialTrackId(track), true)
}

function playMine(id: number) {
  playMusicTrack(`mine-${id}`, true)
}

function isMinePlaying(id: number) {
  return currentMusicKey.value === `mine-${id}`
}

/**
 * 这一行此刻是不是「正在播放」（用于按钮显示暂停图标）。
 *
 * 与 `isMinePlaying` 的差别：那个只判断「是不是当前曲目」，暂停时也返回 true（用于高亮）。
 * 按钮的语义是「点它会暂停 / 点它会播放」，所以必须再叠一个「此刻真的在播」。
 */
function isMinePlayingToggled(id: number) {
  return isMinePlaying(id) && musicPlaying.value
}

/**
 * 我的音乐行的「播放 / 暂停」：
 *  - 这一行正在播 → 暂停；
 *  - 这一行是当前曲目但已暂停 → 继续（保留进度）；
 *  - 别的曲目 → 换成这一首并播放。
 *
 * `musicPreviewMode` 由 setPlayingTrack 按曲目来源自动清掉（我的音乐不是试听），
 * 因此这里不必额外传参：放完会正常接着随机下一首。
 */
async function toggleMinePlayback(record: { id: number }) {
  // 「不是当前这一首」→ 换歌并播放；「就是当前这一首」→ 交给统一切换（暂停 / 继续）。
  // 后一种必须走 toggleMusicPlayback：它才是唯一知道「暂停后应从原进度继续」的地方。
  if (!isMinePlaying(record.id)) {
    playMusicTrack(`mine-${record.id}`, true)
    return
  }
  await toggleMusicPlayback()
}

/**
 * 这一行能不能编辑：**只有用户自己手动添加的**曲目可以（`user-url-*` / `user-file-*`）。
 *
 * 从官方推荐点「应用」过来的那一行是对线上表某条曲目的引用，就地改名 / 换源会让它
 * 与官方表脱节，因此这类行不给编辑入口（主进程也拒绝，见 updateMyMusic）。
 * 判据在共享层，和主进程用的是同一份。
 */
function canEditMine(record: { trackKey: string }) {
  return isUserAddedTrackKey(record.trackKey)
}

/** 「编辑」：打开同一个表单弹窗，由它按 editingMusicRecord 回填并切换到编辑模式。 */
function editTrack(record: MyMusicRecord) {
  openEditMusic(record)
}

/** 官方推荐这一行此刻是不是「试听中」（按钮显示暂停图标）。 */
function isOfficialTrackPlaying(track: OfficialMusicTrack) {
  return currentMusicKey.value === officialTrackId(track) && musicPlaying.value
}

/* ------------------------------------------------------------ 音量与播放指示 */

/** 当前曲目名（指示盘的 title / aria-label 用；找不到时退回空串，不显示 undefined）。 */
const playingTrackName = computed(
  () => playlist.value.find((track) => track.id === currentMusicKey.value)?.name ?? '',
)

/**
 * 指示盘上的「暂停」：只暂停，不做「继续」。
 *
 * 这里不做 toggle 分支 —— 指示盘只在播放中可见，停播后整块淡出且按钮 disabled，
 * 它没有机会被当成「继续播放」用。走 toggleMusicPlayback 而不是直接 audio.pause()：
 * 单例才是同步 musicPlaying / 列表里「播放中」标签的唯一入口，
 * 绕过它直接 pause，右侧那一行会停在「暂停」按钮上，两处状态对不上。
 */
async function pauseFromIndicator() {
  if (!musicPlaying.value) return
  await toggleMusicPlayback()
}

/** 音量百分比：单例里存 0–1，滑杆是 0–100 的整数。 */
const musicVolumePercent = computed(() => Math.round(musicVolume.value * 100))

/**
 * 拖音量滑杆：只改响度，不动播放状态。
 * 拖动过程中每一帧都会触发 input，这里只写内存里的音量（不落盘、不碰播放/暂停）；
 * 松手（change）时再由 handleVolumeCommit 写一次 localStorage。
 */
function handleVolumeInput(event: Event) {
  const target = event.target as HTMLInputElement | null
  if (!target) return
  setMusicVolume(Number(target.value) / 100)
}

/** 松手 / 键盘调节结束：把最终音量落盘，下次启动沿用。 */
function handleVolumeCommit() {
  commitMusicVolume()
}

/* ------------------------------------------------------------ 推荐音乐网站 */

/**
 * 推荐音乐网站：只做外链跳转，不在应用内加载 / 代理。
 *
 * 为什么不把它们的曲目抓进「官方推荐」：这些站点的曲目授权条款各站不一（多为 CC0 或
 * 免费商用，但要逐条确认），把它们镜像进应用等于替用户承诺可用范围；留在「点一下去
 * 官网自己下」的位置，协议以站点页面为准，责任边界清楚。
 *
 * 名称是站名（品牌原文，不翻译），说明放在 tooltip 里，避免把页脚撑成两行。
 */
const RECOMMENDED_MUSIC_SITES = [
  { key: 'pixabay', name: 'Pixabay Music', url: 'https://pixabay.com/music/' },
  { key: 'soundimage', name: 'SoundImage', url: 'https://soundimage.org/' },
] as const

/** 交给系统默认浏览器打开（与文档里的外链同一条链路，不会把应用窗口导航走）。 */
function openRecommendedSite(url: string) {
  openExternalHttpUrl(url)
}

/** 手动刷新官方列表（运营刚改完表时不想重启应用）。 */
async function refreshOfficial() {
  if (officialRefreshing.value) return
  officialRefreshing.value = true
  try {
    await loadMusicLibrary(true)
  } finally {
    officialRefreshing.value = false
    if (officialPage.value > officialTotalPages.value) {
      officialPage.value = officialTotalPages.value
    }
  }
}

function handleKeydown(event: KeyboardEvent) {
  if (!musicLibraryOpen.value) return
  if (event.key === 'Escape') {
    event.stopPropagation()
    closeMusicLibrary()
  }
}

// 每次打开都回到初始视图：页码归位、勾选清空（数据由 openMusicLibrary 触发刷新）
watch(musicLibraryOpen, (open) => {
  if (!open) return
  officialPage.value = 1
  minePage.value = 1
  selectedKeys.value = []
  selectedMineIds.value = []
})

onMounted(() => document.addEventListener('keydown', handleKeydown))
onBeforeUnmount(() => document.removeEventListener('keydown', handleKeydown))
</script>

<template>
  <Teleport to="body">
    <Transition name="music-lib">
      <div
        v-if="musicLibraryOpen"
        class="music-lib-overlay"
        @click.self="closeMusicLibrary"
      >
        <section
          class="music-lib-sheet"
          role="dialog"
          aria-modal="true"
          :aria-label="t('agent.musicLibraryTitle')"
        >
          <header class="music-lib-head">
            <div class="music-lib-head-text">
              <h3>{{ t('agent.musicLibraryTitle') }}</h3>
              <p>{{ t('agent.musicLibrarySubtitle') }}</p>
            </div>

            <!--
              播放指示盘（占据标题与音量条之间的空框）：只在**真的在播放**时显示。
              外层圆环是一条留了缺口的弧线，顺时针匀速转动；
              中间的竖条是「波纹」，各自不同相位上下缓动，模拟音乐在响。

              停播时用 is-idle 淡出而不是 v-if 移除：这个槽位一旦消失，
              右侧音量条就会横移近 3rem，一暂停一播放整条控件都在跳。
              槽位常驻、图形淡入淡出，指针与位置都不变。

              悬浮时中间浮出「暂停」按钮（见 .music-lib-now-toggle）：
              指示盘是「此刻在放哪首」的唯一提示，悬上去能就地停掉，比去右侧列表里
              找那一行的「暂停」近得多。按钮常驻在 DOM 里、停播时 disabled，
              这样它天然退出 tab 序列，也不必再判一次焦点。
            -->
            <div class="music-lib-now" :class="{ 'is-idle': !musicPlaying }">
              <span
                class="music-lib-now-disc"
                role="img"
                :aria-label="
                  musicPlaying ? t('agent.musicLibraryPlayingNow', { name: playingTrackName }) : ''
                "
                :aria-hidden="!musicPlaying"
              >
                <svg class="music-lib-now-ring" viewBox="0 0 36 36">
                  <!-- 外圈：留缺口的弧线（顺时针转动的就是它） -->
                  <circle
                    cx="18"
                    cy="18"
                    r="15.4"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="1.7"
                    stroke-linecap="round"
                    stroke-dasharray="21 76"
                  />
                  <!-- 内侧一小段：转起来时与外圈形成节奏差，不至于像加载转圈 -->
                  <circle
                    cx="18"
                    cy="18"
                    r="12.4"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="1.2"
                    stroke-linecap="round"
                    stroke-dasharray="5 73"
                    opacity="0.55"
                  />
                </svg>
                <span class="music-lib-now-wave">
                  <i></i><i></i><i></i><i></i>
                </span>
              </span>

              <button
                type="button"
                class="music-lib-now-toggle"
                :disabled="!musicPlaying"
                :title="t('agent.musicLibraryPauseNow')"
                :aria-label="t('agent.musicLibraryPauseNow')"
                @click="pauseFromIndicator"
              >
                <!-- 暂停图标：两条竖杠，与行内「暂停」按钮同一副字形 -->
                <svg viewBox="0 0 16 16" aria-hidden="true">
                  <rect x="4.5" y="3.2" width="2.5" height="9.6" rx="1.05" fill="currentColor" />
                  <rect x="9" y="3.2" width="2.5" height="9.6" rx="1.05" fill="currentColor" />
                </svg>
              </button>
            </div>

            <!--
              音量调节：喇叭图标（点击静音 / 取消静音）+ 进度条样式滑杆 + 百分比。
              滑杆只改响度，不动播放状态；音量值存在单例里并落 localStorage，
              下次启动沿用（见 useBackgroundMusic 的 setMusicVolume）。
            -->
            <div class="music-lib-volume" :class="{ 'is-muted': musicMuted }">
              <button
                type="button"
                class="music-lib-volume-btn"
                :aria-label="musicMuted ? t('agent.musicLibraryUnmute') : t('agent.musicLibraryMute')"
                :title="musicMuted ? t('agent.musicLibraryUnmute') : t('agent.musicLibraryMute')"
                @click="toggleMusicMute"
              >
                <svg v-if="musicMuted" viewBox="0 0 16 16" aria-hidden="true">
                  <path
                    fill="currentColor"
                    d="M8.6 2.3a.55.55 0 0 1 .9.43v10.54a.55.55 0 0 1-.9.43L5.6 11.1H3.4a.6.6 0 0 1-.6-.6V5.5a.6.6 0 0 1 .6-.6h2.2l3-2.6Z"
                  />
                  <path
                    fill="none"
                    stroke="currentColor"
                    stroke-linecap="round"
                    stroke-width="1.4"
                    d="m10.9 6.1 3.4 3.4m0-3.4-3.4 3.4"
                  />
                </svg>
                <svg v-else viewBox="0 0 16 16" aria-hidden="true">
                  <path
                    fill="currentColor"
                    d="M8.6 2.3a.55.55 0 0 1 .9.43v10.54a.55.55 0 0 1-.9.43L5.6 11.1H3.4a.6.6 0 0 1-.6-.6V5.5a.6.6 0 0 1 .6-.6h2.2l3-2.6Z"
                  />
                  <!--
                    响度弧线：按当前音量显示 1~3 层（>18% 一层、>55% 三层），
                    避免静音 / 很小声时还画着「满格有声」的图形。
                    三条弧起点与半径依次外扩，不互相重叠。
                  -->
                  <path
                    v-if="musicVolumePercent >= 18"
                    fill="none"
                    stroke="currentColor"
                    stroke-linecap="round"
                    stroke-width="1.4"
                    d="M11.3 6.6a2.6 2.6 0 0 1 0 2.8"
                  />
                  <path
                    v-if="musicVolumePercent >= 55"
                    fill="none"
                    stroke="currentColor"
                    stroke-linecap="round"
                    stroke-width="1.4"
                    d="M11.6 5.4a4.6 4.6 0 0 1 0 5.2"
                  />
                  <path
                    v-if="musicVolumePercent >= 55"
                    fill="none"
                    stroke="currentColor"
                    stroke-linecap="round"
                    stroke-width="1.4"
                    d="M13.2 4.6a6.2 6.2 0 0 1 0 6.8"
                  />
                </svg>
              </button>
              <input
                type="range"
                class="music-lib-volume-slider"
                min="0"
                max="100"
                step="1"
                :value="musicVolumePercent"
                :style="{ '--vol-ratio': String(musicVolumePercent / 100) }"
                :aria-label="t('agent.musicLibraryVolume')"
                :aria-valuetext="`${musicVolumePercent}%`"
                @input="handleVolumeInput"
                @change="handleVolumeCommit"
              />
              <span class="music-lib-volume-value">{{ musicVolumePercent }}%</span>
            </div>

            <button
              type="button"
              class="music-lib-close"
              :aria-label="t('common.close')"
              @click="closeMusicLibrary"
            >
              ×
            </button>
          </header>

          <div class="music-lib-body">
            <!-- 左：官方推荐背景音乐（线上表 8ForgeAi_md_music） -->
            <section class="music-lib-col">
              <div class="music-lib-col-head">
                <span class="music-lib-col-title">
                  {{ t('agent.musicLibraryOfficial') }}
                  <span class="music-lib-count">{{ officialTracks.length }}</span>
                </span>
                <div class="music-lib-col-actions">
                  <button
                    type="button"
                    class="music-lib-refresh"
                    :disabled="officialRefreshing"
                    :title="t('agent.musicLibraryRefresh')"
                    :aria-label="t('agent.musicLibraryRefresh')"
                    @click="refreshOfficial"
                  >
                    <svg viewBox="0 0 16 16" aria-hidden="true" :class="{ spinning: officialRefreshing }">
                      <path
                        fill="none"
                        stroke="currentColor"
                        stroke-linecap="round"
                        stroke-width="1.6"
                        d="M13.2 8a5.2 5.2 0 1 1-1.6-3.75M13.2 2.6v2.4h-2.4"
                      />
                    </svg>
                  </button>
                  <button
                    type="button"
                    class="music-lib-bulk"
                    :disabled="!selectedKeys.length"
                    @click="applySelected"
                  >
                    {{ t('agent.musicLibraryApplySelected', { count: selectedKeys.length }) }}
                  </button>
                </div>
              </div>

              <!-- 线上接口不可用时退回内置曲目，这里如实说明，不含糊成「就是这些」 -->
              <p v-if="officialFallbackMessage" class="music-lib-hint is-warn">
                {{ t('agent.musicLibraryFallback', { message: officialFallbackMessage }) }}
              </p>

              <ul class="music-lib-list">
                <li
                  v-for="track in officialPageTracks"
                  :key="track.trackKey"
                  class="music-lib-row"
                  :class="{
                    'is-current': currentMusicKey === officialTrackId(track),
                    'is-selected': isSelected(track.trackKey),
                  }"
                >
                  <button
                    type="button"
                    class="music-lib-check"
                    role="checkbox"
                    :aria-checked="isSelected(track.trackKey)"
                    :aria-label="t('agent.musicLibrarySelect', { name: track.name })"
                    @click="toggleSelect(track.trackKey)"
                  >
                    <svg v-if="isSelected(track.trackKey)" viewBox="0 0 16 16" aria-hidden="true">
                      <path
                        fill="none"
                        stroke="currentColor"
                        stroke-linecap="round"
                        stroke-linejoin="round"
                        stroke-width="2"
                        d="m3.4 8.4 3 3 6.2-6.4"
                      />
                    </svg>
                  </button>

                  <div
                    type="button"
                    class="music-lib-name"
                    :title="t('agent.musicLibraryPlay', { name: track.name })"
                  >
                    <span class="music-lib-name-text">{{ track.name }}</span>
                    <span class="music-lib-name-artist">{{ track.artist || '—' }}</span>
                  </div>

                  <span
                    v-if="currentMusicKey === officialTrackId(track)"
                    class="music-lib-playing"
                    :class="{ 'is-paused': !musicPlaying }"
                  >
                    {{ musicPlaying ? t('agent.musicLibraryPlaying') : t('agent.musicLibraryPaused') }}
                  </span>

                  <!--
                    试听 / 暂停：二者互斥（按「这一行是不是当前曲目、且此刻正在播」判定）。
                    官方推荐只作候选池，试听不受「我的音乐」是否为空影响；
                    但试听不进循环队列 —— 放完就停，不会接着播用户没添加过的歌。
                  -->
                  <button
                    type="button"
                    class="music-lib-action is-preview"
                    :class="{ 'is-previewing': isOfficialTrackPlaying(track) }"
                    :aria-label="
                      isOfficialTrackPlaying(track)
                        ? t('agent.musicLibraryPausePreview', { name: track.name })
                        : t('agent.musicLibraryPreview', { name: track.name })
                    "
                    @click="toggleOfficialPreview(track)"
                  >
                    <svg v-if="isOfficialTrackPlaying(track)" viewBox="0 0 16 16" aria-hidden="true">
                      <path fill="currentColor" d="M4.6 3.2h2.2v9.6H4.6V3.2Zm4.6 0h2.2v9.6H9.2V3.2Z" />
                    </svg>
                    <svg v-else viewBox="0 0 16 16" aria-hidden="true">
                      <path
                        fill="currentColor"
                        d="M5.1 3.05a.6.6 0 0 1 .91-.51l6.7 4.95a.6.6 0 0 1 0 .97l-6.7 4.95a.6.6 0 0 1-.91-.51V3.05Z"
                      />
                    </svg>
                    <span>
                      {{ isOfficialTrackPlaying(track)
                        ? t('agent.musicLibraryPause')
                        : t('agent.musicLibraryPreviewShort') }}
                    </span>
                  </button>

                  <button
                    type="button"
                    class="music-lib-action"
                    :disabled="isTrackInMyMusic(track.trackKey)"
                    @click="applyTrack(track)"
                  >
                    {{ isTrackInMyMusic(track.trackKey) ? t('agent.musicLibraryApplied') : t('agent.musicLibraryApply') }}
                  </button>
                </li>
              </ul>

              <div class="music-lib-pager">
                <button
                  type="button"
                  class="music-lib-pager-arrow"
                  :disabled="officialPage <= 1"
                  :aria-label="t('agent.musicLibraryPrevPage')"
                  @click="officialPage -= 1"
                >
                  ‹
                </button>
                <button
                  v-for="page in pageNumbers(officialTotalPages, officialPage)"
                  :key="`official-${page}`"
                  type="button"
                  class="music-lib-pager-num"
                  :class="{ 'is-active': page === officialPage }"
                  @click="officialPage = page"
                >
                  {{ page }}
                </button>
                <button
                  type="button"
                  class="music-lib-pager-arrow"
                  :disabled="officialPage >= officialTotalPages"
                  :aria-label="t('agent.musicLibraryNextPage')"
                  @click="officialPage += 1"
                >
                  ›
                </button>
              </div>
            </section>

            <span class="music-lib-divider" aria-hidden="true" />

            <!-- 右：我的音乐（本机 SQLite：agents/sql-DB/music.sqlite） -->
            <section class="music-lib-col">
              <div class="music-lib-col-head">
                <span class="music-lib-col-title">
                  {{ t('agent.musicLibraryMine') }}
                  <span class="music-lib-count">{{ myMusicRecords.length }}</span>
                </span>
                <div class="music-lib-col-actions">
                  <!-- 添加：打开「添加我的音乐」弹窗（音乐地址 / 本地文件两种模式） -->
                  <button
                    type="button"
                    class="music-lib-bulk is-add"
                    :title="t('agent.musicLibraryAdd')"
                    @click="openAddMusic"
                  >
                    + {{ t('agent.musicLibraryAdd') }}
                  </button>
                  <button
                    type="button"
                    class="music-lib-bulk is-danger"
                    :disabled="!selectedMineIds.length"
                    @click="removeSelectedMine"
                  >
                    {{ t('agent.musicLibraryRemoveSelected', { count: selectedMineIds.length }) }}
                  </button>
                </div>
              </div>

              <p v-if="mineLoaded && !myMusicRecords.length" class="music-lib-empty">
                {{ t('agent.musicLibraryMineEmpty') }}
              </p>

              <ul v-else class="music-lib-list">
                <li
                  v-for="record in minePageTracks"
                  :key="record.id"
                  class="music-lib-row"
                  :class="{
                    'is-current': isMinePlaying(record.id),
                    'is-selected': isMineSelected(record.id),
                  }"
                >
                  <button
                    type="button"
                    class="music-lib-check"
                    role="checkbox"
                    :aria-checked="isMineSelected(record.id)"
                    :aria-label="t('agent.musicLibrarySelect', { name: record.name })"
                    @click="toggleMineSelect(record.id)"
                  >
                    <svg v-if="isMineSelected(record.id)" viewBox="0 0 16 16" aria-hidden="true">
                      <path
                        fill="none"
                        stroke="currentColor"
                        stroke-linecap="round"
                        stroke-linejoin="round"
                        stroke-width="2"
                        d="m3.4 8.4 3 3 6.2-6.4"
                      />
                    </svg>
                  </button>

                  <div
                    type="button"
                    class="music-lib-name"
                    :title="t('agent.musicLibraryPlay', { name: record.name })"
                  >
                    <span class="music-lib-name-text">{{ record.name }}</span>
                    <span class="music-lib-name-artist">{{ record.artist || '—' }}</span>
                  </div>

                  <span
                    v-if="isMinePlaying(record.id)"
                    class="music-lib-playing"
                    :class="{ 'is-paused': !musicPlaying }"
                  >
                    {{ musicPlaying ? t('agent.musicLibraryPlaying') : t('agent.musicLibraryPaused') }}
                  </span>

                  <!--
                    播放 / 暂停：我的音乐每行都有自己的按钮，判定按「这一行」而不是全局状态，
                    否则点第 3 行时第 1 行也会跟着显示「暂停」。
                  -->
                  <button
                    type="button"
                    class="music-lib-action is-play"
                    :class="{ 'is-playing': isMinePlayingToggled(record.id) }"
                    :aria-label="
                      isMinePlayingToggled(record.id)
                        ? t('agent.musicLibraryPauseTrack', { name: record.name })
                        : t('agent.musicLibraryPlayTrack', { name: record.name })
                    "
                    @click="toggleMinePlayback(record)"
                  >
                    <svg v-if="isMinePlayingToggled(record.id)" viewBox="0 0 16 16" aria-hidden="true">
                      <path fill="currentColor" d="M4.6 3.2h2.2v9.6H4.6V3.2Zm4.6 0h2.2v9.6H9.2V3.2Z" />
                    </svg>
                    <svg v-else viewBox="0 0 16 16" aria-hidden="true">
                      <path
                        fill="currentColor"
                        d="M5.1 3.05a.6.6 0 0 1 .91-.51l6.7 4.95a.6.6 0 0 1 0 .97l-6.7 4.95a.6.6 0 0 1-.91-.51V3.05Z"
                      />
                    </svg>
                    <span>
                      {{ isMinePlayingToggled(record.id)
                        ? t('agent.musicLibraryPause')
                        : t('agent.musicLibraryPlayShort') }}
                    </span>
                  </button>

                  <!--
                    编辑：只有「用户自己手动添加」的曲目才有这个入口（canEditMine）。
                    从官方推荐「应用」过来的行不显示 —— 它引用的是线上表里的曲目，
                    就地改名 / 换源会让两边脱节（主进程同样会拒绝，见 updateMyMusic）。
                  -->
                  <button
                    v-if="canEditMine(record)"
                    type="button"
                    class="music-lib-action is-edit"
                    :aria-label="t('agent.musicLibraryEditTrack', { name: record.name })"
                    @click="editTrack(record)"
                  >
                    {{ t('agent.musicLibraryEdit') }}
                  </button>

                  <button
                    type="button"
                    class="music-lib-action is-danger"
                    @click="removeTrack(record.id)"
                  >
                    {{ t('agent.musicLibraryRemove') }}
                  </button>
                </li>
              </ul>

              <div class="music-lib-pager">
                <button
                  type="button"
                  class="music-lib-pager-arrow"
                  :disabled="minePage <= 1"
                  :aria-label="t('agent.musicLibraryPrevPage')"
                  @click="minePage -= 1"
                >
                  ‹
                </button>
                <button
                  v-for="page in pageNumbers(mineTotalPages, minePage)"
                  :key="`mine-${page}`"
                  type="button"
                  class="music-lib-pager-num"
                  :class="{ 'is-active': page === minePage }"
                  @click="minePage = page"
                >
                  {{ page }}
                </button>
                <button
                  type="button"
                  class="music-lib-pager-arrow"
                  :disabled="minePage >= mineTotalPages"
                  :aria-label="t('agent.musicLibraryNextPage')"
                  @click="minePage += 1"
                >
                  ›
                </button>
              </div>
            </section>
          </div>

          <!--
            底部固定条：中列一句轻提示，右列「推荐音乐网站」外链。
            三列网格（1fr | 中列按内容宽 | 1fr）让提示文案始终落在弹窗几何中线上，
            右侧挂上外链也不会把它顶偏（用 flex + margin:auto 就会被顶偏）。
            外链只做 `shell.openExternal` 跳转，不在应用内加载站点内容（见脚本里的说明）。
          -->
          <footer class="music-lib-foot">
            <p class="music-lib-foot-tip">
              <svg viewBox="0 0 16 16" aria-hidden="true">
                <path
                  fill="currentColor"
                  d="M13.2 2.1a.6.6 0 0 0-.73-.58L6.5 2.9a.6.6 0 0 0-.47.58v6.3a2.55 2.55 0 1 0 1.2 2.16V5.62l4.77-1.13v3.6a2.55 2.55 0 1 0 1.2 2.16V2.1Z"
                />
              </svg>
              <span>{{ t('agent.musicLibraryFooterTip') }}</span>
            </p>

            <div class="music-lib-foot-sites">
              <span class="music-lib-foot-sites-label">{{ t('agent.musicLibrarySitesLabel') }}</span>
              <button
                v-for="site in RECOMMENDED_MUSIC_SITES"
                :key="site.key"
                type="button"
                class="music-lib-foot-site"
                :title="t('agent.musicLibrarySiteOpen', { name: site.name })"
                :aria-label="t('agent.musicLibrarySiteOpen', { name: site.name })"
                @click="openRecommendedSite(site.url)"
              >
                <span>{{ site.name }}</span>
                <!-- 外链箭头：暗示「会跳出应用」，与行内按钮区分开 -->
                <svg viewBox="0 0 16 16" aria-hidden="true">
                  <path
                    fill="none"
                    stroke="currentColor"
                    stroke-linecap="round"
                    stroke-linejoin="round"
                    stroke-width="1.6"
                    d="M6.2 3.6h6.2v6.2M12.4 3.6 4.2 11.8M11 9.6v2.8H4.2V5.6h2.6"
                  />
                </svg>
              </button>
            </div>
          </footer>
        </section>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
/*
  蒙层：半透明暖灰 + 轻模糊（与图片放大弹层同一套语言），
  点蒙层空白处关闭；弹窗本体拦住冒泡（@click.self 已保证）。
*/
.music-lib-overlay {
  position: fixed;
  inset: 0;
  z-index: 5800;
  display: flex;
  align-items: flex-end;
  justify-content: center;
  background: rgba(46, 41, 36, 0.28);
  backdrop-filter: blur(3px);
  -webkit-app-region: no-drag;
}

/*
  底部弹窗：高度跟着内容走（表头 + 一页 5 行 + 分页），顶部圆角、上滑入场。
  之前固定 50vh：表头占掉一大块，一页只有 5 行又撑不满，空档全被挤到底部，
  分页贴着窗口下沿 → 视觉上头重脚轻。改成内容高度后上下留白对称、分页紧接列表。
  max-height 兜住很矮的窗口（此时列表内部滚动），dvh 兜住窗口高度变化。
*/
.music-lib-sheet {
  display: flex;
  flex-direction: column;
  width: 100%;
  height: auto;
  min-height: 20rem;
  max-height: 82vh;
  max-height: min(82dvh, 760px);
  border-radius: var(--radius-xl) var(--radius-xl) 0 0;
  border: 1px solid var(--border);
  border-bottom: none;
  background: var(--surface);
  box-shadow: 0 -18px 48px rgba(82, 68, 52, 0.18);
  overflow: hidden;
  -webkit-app-region: no-drag;
}

.music-lib-head {
  position: relative; /* 播放指示盘的绝对居中定位基准（见 .music-lib-now） */
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 0.6rem;
  padding: 0.8rem 1.35rem 0.6rem;
  border-bottom: 1px solid var(--border);
  background: var(--bg);
}

/*
  标题块按内容宽排（不 flex:1 吃满）：它不再负责给指示盘让位——
  指示盘已改为绝对定位居中，标题与音量条各占一端，位置的稳定性与标题文字长短无关。
  min-width:0 让窄窗口下标题文字自行省略，而不是把音量条挤出容器。
*/
.music-lib-head-text {
  flex: 0 1 auto;
  min-width: 0;
}

.music-lib-head-text h3 {
  margin: 0;
  color: var(--text-heading);
  font-size: var(--text-lg);
  font-weight: 850;
  letter-spacing: 0.01em;
}

.music-lib-head-text p {
  margin: 0.12rem 0 0;
  color: var(--text-faint);
  font-size: var(--text-2xs);
  font-weight: 700;
  /* 单行省略：表头高度固定，副标题一旦折行会把整条控件挤高、把正文往下顶 */
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/*
  播放指示盘：设计稿里表头「标题」与右侧控件之间那段空框的正中。
  音乐正在播放时才显示（停播淡出，但槽位常驻，右侧音量条位置不会左右跳）。
  结构是一个圆形唱片 + 中间四条波纹：
   - 圆环用 SVG 的虚线弧画出「留缺口的一圈」，整体顺时针匀速旋转；
   - 波纹竖条用 scaleY 缓动，四条给不同的时长与延时，形成起伏而不是整齐的一条。

  定位用 left:50% + translateX(-50%) 绝对居中，而不是靠两侧 auto 外边距：
  auto 外边距把「标题到音量条」这段宽度三等分，圆心会随标题 / 副标题文字长短、
  音量条宽度变化而漂移（用户看到的就是「没在中间」）。绝对定位后圆心恒定在
  表头几何中点，与两侧内容无关；表头窄到放不下时由断点整体收起（见文件末尾）。
*/
.music-lib-now {
  position: absolute;
  /*
    top 多给 0.1rem：绝对定位的 50% 是「padding 盒」的中点，而表头上下内边距不等
    （上 0.8rem、下 0.6rem），两者中点差 (0.8-0.6)/2 = 0.1rem。
    补上这 0.1rem，圆心才与 align-items:center 居中后的标题行落在同一条水平线上。
  */
  top: calc(50% + 0.1rem);
  left: 50%;
  transform: translate(-50%, -50%);
  display: grid;
  place-items: center;
  width: 2.35rem;
  height: 2.35rem;
  border-radius: 50%;
  color: var(--primary-hover);
  /*
    平时不拦指针（它是装饰，点不到也摸不着）；
    播放中才允许 hover —— 否则停播时这块透明区域会在表头空档里留下一片
    隐形的「热区」，鼠标划过莫名其妙的指针变化会让人以为有按钮。
  */
  pointer-events: none;
  background: radial-gradient(
    circle at 50% 45%,
    rgba(184, 149, 106, 0.16),
    rgba(184, 149, 106, 0.06) 62%,
    transparent 72%
  );
  opacity: 1;
  transition: opacity 0.24s var(--ease-out);
}

/* 播放中：接收悬浮（暂停按钮的触发区域就是这张唱片） */
.music-lib-now:not(.is-idle) {
  pointer-events: auto;
}

/* 停播：整个图形淡出（槽位常驻、尺寸不变，右侧音量条不会被挤动） */
.music-lib-now.is-idle {
  opacity: 0;
}

/* 停播时同时暂停动效：不可见还在转只是白烧 GPU */
.music-lib-now.is-idle .music-lib-now-ring,
.music-lib-now.is-idle .music-lib-now-wave i {
  animation-play-state: paused;
}

.music-lib-now-disc {
  position: relative;
  display: grid;
  place-items: center;
  width: 100%;
  height: 100%;
}

.music-lib-now-ring {
  width: 100%;
  height: 100%;
  /* 旋转中心放在 viewBox 圆心（18,18 → 50% 50%），否则圆环会绕着左上角甩。
     1.9s 一圈：比加载转圈慢，读起来像唱片转速而不是「在等结果」。 */
  transform-origin: 50% 50%;
  will-change: transform;
  animation: music-lib-now-spin 1.9s linear infinite;
}

@keyframes music-lib-now-spin {
  from {
    transform: rotate(0deg);
  }
  to {
    transform: rotate(360deg);
  }
}

/* 波纹：四条竖条，居中排布，各自不同相位做 scaleY 缓动 */
.music-lib-now-wave {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 1.5px;
  pointer-events: none;
}

.music-lib-now-wave i {
  display: block;
  width: 1.6px;
  height: 38%;
  border-radius: 999px;
  background: currentColor;
  transform-origin: center;
  opacity: 0.9;
  animation: music-lib-now-wave 1.15s ease-in-out infinite;
}

.music-lib-now-wave i:nth-child(2) {
  animation-duration: 0.86s;
  animation-delay: 0.12s;
}

.music-lib-now-wave i:nth-child(3) {
  animation-duration: 1.32s;
  animation-delay: 0.24s;
}

.music-lib-now-wave i:nth-child(4) {
  animation-duration: 0.98s;
  animation-delay: 0.36s;
}

@keyframes music-lib-now-wave {
  0%,
  100% {
    transform: scaleY(0.34);
  }
  50% {
    transform: scaleY(1);
  }
}

/*
  悬浮暂停按钮：铺满整张唱片（点击热区 = 整圈），视觉上只有中间一枚小圆垫 + 图标。

  为什么不直接把整块唱片刷白：那会把转动中的圆环整片盖住，读起来像「已经停了」。
  所以「热区铺满、视觉只占中间」：按钮底色透明，白垫做成 ::before 的小圆，
  圆环留在外圈继续转 —— 「还在放」和「点这里能停」两件事同时成立。
  白垫保持一定透明度（0.86）：它正好盖住中间那 4 根波纹，波纹仍以极淡的影
  透出来（还在动，能看出音乐没停），又不至于像贴了一块纯白膏药。

  显隐靠 opacity + scale，不用 v-if / display：
  display 切换没法过渡，鼠标一进一出会「啪」地闪；
  opacity 过渡还能和按钮自己的放大咬在一起，看起来是浮出来的。
*/
.music-lib-now-toggle {
  position: absolute;
  inset: 0;
  display: grid;
  place-items: center;
  padding: 0;
  border: none;
  border-radius: 50%;
  background: transparent;
  color: var(--primary-hover);
  box-shadow: none;
  cursor: pointer;
  opacity: 0;
  transform: scale(0.82);
  transition:
    opacity 0.18s var(--ease-out),
    transform 0.18s var(--ease-out),
    background-color 0.18s var(--ease-out);
}

/*
  图标背后的白色圆垫：直径 1.3rem，比内圈虚线弧（半径约 0.8rem）小，
  所以两层圆环都露在外面；同时完整盖住那 4 根波纹（高约 0.9rem），
  图标周围不会有一圈不停起伏的竖条。
*/
.music-lib-now-toggle::before {
  content: '';
  position: absolute;
  width: 1.3rem;
  height: 1.3rem;
  border-radius: 50%;
  background: rgba(255, 253, 249, 0.86);
  transition: background-color 0.18s var(--ease-out);
}

.music-lib-now-toggle svg {
  position: relative; /* 压在 ::before 之上 */
  width: 0.7rem;
  height: 0.7rem;
}

/*
  悬浮 / 键盘聚焦时浮出（focus-within 兜住「只用键盘」的人）。
  限定 :not(:disabled)：停播时按钮不该因为鼠标还停在原处而浮出来 ——
  那时整块已经淡出，浮出来的按钮会孤零零挂在表头空档里。

  浮出后停在 0.92 而不是 1：它是临时浮在唱片上的控件，全实心会显得像
  表头多了一块常驻按钮；留一点透明既满足「一定透明度」，也让下面的圆环透出来。
*/
.music-lib-now:hover .music-lib-now-toggle:not(:disabled),
.music-lib-now:focus-within .music-lib-now-toggle:not(:disabled) {
  opacity: 0.92;
  transform: scale(1);
}

/*
  悬在按钮上时白垫再实一点，作为「这一下点得到」的反馈。
  同一条规则里把全局 button:hover 的位移与阴影压掉（src/style.css 里所有
  button 默认都会浮起 + 打一圈新拟态投影）：这颗按钮是贴在唱片上的一层热区，
  跟着浮起来会从圆里脱出去。
*/
.music-lib-now:hover .music-lib-now-toggle {
  box-shadow: none;
}

.music-lib-now:hover .music-lib-now-toggle:not(:disabled)::before {
  background: #fffdf9;
}

.music-lib-now-toggle:focus-visible {
  outline: 2px solid var(--primary-hover);
  outline-offset: 2px;
}

/*
  按下时收一点。必须自己写：上面那条 hover 规则的特异性（0,3,0）高于全局的
  button:active:not(:disabled)（0,2,1），全局的按压缩放会被顶掉，
  不补这一条就是「按下去毫无反馈」。
*/
.music-lib-now:hover .music-lib-now-toggle:active {
  transform: scale(0.94);
}

/*
  停播（disabled）：指针语义退回「不可点」，表头空档不该出现按钮光标。

  opacity 也在这里钉成 0：全局有 `button:disabled { opacity: 0.48 }`（src/style.css），
  它的特异性高于 `.music-lib-now-toggle`，不覆盖的话停播瞬间父级淡出的 0.24s 里
  这枚按钮会以半透明状态闪一下。
*/
.music-lib-now-toggle:disabled {
  opacity: 0;
  cursor: default;
}

/*
  音量调节：喇叭图标 + 进度条样式滑杆 + 百分比。
  滑杆的填充色靠内联的 --vol-ratio（0–1 的音量比例）在轨道渐变里算端点，
  这样 `<input type=range>` 在不引入第三方组件的前提下也能画出
  「已用部分实色、剩余部分浅色」的进度效果。
*/
.music-lib-volume {
  flex: 0 0 auto;
  /* 把控件组推到最右端：指示盘已改为绝对居中，不参与这一行 flex 的宽度分配 */
  margin-left: auto;
  display: inline-flex;
  align-items: center;
  gap: 0.4rem;
  padding: 0.16rem 0.55rem 0.16rem 0.3rem;
  border: 1px solid rgba(184, 149, 106, 0.26);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.66);
}

.music-lib-volume.is-muted {
  border-color: rgba(158, 142, 122, 0.22);
  background: rgba(255, 255, 255, 0.5);
}

.music-lib-volume-btn {
  width: 1.35rem;
  height: 1.35rem;
  display: grid;
  place-items: center;
  padding: 0;
  border: none;
  border-radius: 50%;
  background: transparent;
  color: var(--primary-hover);
  box-shadow: none;
}

.music-lib-volume-btn svg {
  width: 0.86rem;
  height: 0.86rem;
}

.music-lib-volume.is-muted .music-lib-volume-btn {
  color: var(--text-faint);
}

.music-lib-volume-btn:hover {
  background: rgba(184, 149, 106, 0.14);
  color: var(--primary-hover);
}

/*
  滑杆：原生 range 的拇指在 WebKit 里是贴着「轨道盒」顶部摆的，
  而轨道盒高度就是 input 的高度 —— 原来 input 高 0.28rem、拇指 0.66rem，
  拇指只向上溢出，视觉上就偏在轴线上方。

  这里的做法让两种对齐规则（顶对齐 / 居中）都落在同一条中线上：
  把轨道盒高度做成与拇指同高（0.66rem），那条 0.28rem 的细线用
  background-size: 100% 0.28rem + center 画在盒子正中。
  顶对齐时线在 0.19–0.47rem、拇指 0–0.66rem；居中对齐时两者同心 —— 圆心恒在轴线上。
*/
.music-lib-volume-slider {
  width: 5.6rem;
  height: 0.66rem;
  margin: 0;
  padding: 0;
  border: none;
  background: transparent;
  appearance: none;
  -webkit-appearance: none;
  cursor: pointer;
}

/* 轨道（同时也是进度条）：底色 + 已用色都画在这条 0.28rem 的细线上 */
.music-lib-volume-slider::-webkit-slider-runnable-track {
  height: 0.66rem;
  border-radius: 999px;
  /*
    填充终点不直接用音量百分比：原生滑杆的拇指中心行程是
    「0.33rem → 宽度-0.66rem+0.33rem」，从 0 走到 100% 并不等于从轨道左端走到右端，
    直接用百分比会让已用色停在圆点左边一小段。
    这里按拇指实际行程算终点，已用色正好收在圆点圆心处。
  */
  background-image: linear-gradient(
    90deg,
    var(--primary-hover) 0,
    var(--primary-hover) calc(0.33rem + (100% - 0.66rem) * var(--vol-ratio, 1)),
    rgba(158, 142, 122, 0.26) calc(0.33rem + (100% - 0.66rem) * var(--vol-ratio, 1)),
    rgba(158, 142, 122, 0.26) 100%
  );
  background-repeat: no-repeat;
  background-position: center;
  background-size: 100% 0.28rem;
}

/*
  拇指：0.66rem 的小圆点。
  这里不画 border 来当白圈：thumb 伪元素的 box-sizing 由 UA 样式决定，
  加 2px 描边后实际外径可能变成「0.66rem + 4px」，比轨道盒高，
  圆心又会偏离轴线。改用径向渐变在圆内画一圈白边，
  外径严格等于 0.66rem，任何引擎下都与轨道盒同心。
*/
.music-lib-volume-slider::-webkit-slider-thumb {
  width: 0.66rem;
  height: 0.66rem;
  border: none;
  border-radius: 50%;
  background: radial-gradient(
    circle at 50% 50%,
    var(--primary-hover) 0 62%,
    #fffdf9 62% 100%
  );
  box-shadow: 0 1px 3px rgba(82, 68, 52, 0.28);
  appearance: none;
  -webkit-appearance: none;
  cursor: pointer;
}

/* 静音时音量必为 0：整条轨道同色（不再需要按进度分段） */
.music-lib-volume.is-muted .music-lib-volume-slider::-webkit-slider-runnable-track {
  background-image: linear-gradient(
    90deg,
    rgba(158, 142, 122, 0.26) 0,
    rgba(158, 142, 122, 0.26) 100%
  );
}

.music-lib-volume.is-muted .music-lib-volume-slider::-webkit-slider-thumb {
  background: radial-gradient(
    circle at 50% 50%,
    rgba(133, 124, 114, 0.85) 0 62%,
    #fffdf9 62% 100%
  );
}

.music-lib-volume-slider:focus-visible {
  outline: 2px solid rgba(184, 149, 106, 0.45);
  outline-offset: 3px;
}

.music-lib-volume-value {
  min-width: 2rem;
  color: var(--text-faint);
  font-size: var(--text-2xs);
  font-weight: 800;
  font-variant-numeric: tabular-nums;
  text-align: right;
}

.music-lib-close {
  flex: 0 0 auto;
  width: 1.85rem;
  height: 1.85rem;
  display: grid;
  place-items: center;
  padding: 0;
  border: 1px solid transparent;
  border-radius: 50%;
  background: transparent;
  color: var(--text-muted);
  box-shadow: none;
  font-size: 21px;
  font-weight: 650;
  line-height: 1;
}

.music-lib-close:hover {
  border-color: rgba(184, 149, 106, 0.18);
  background: rgba(184, 149, 106, 0.1);
  color: var(--text);
}

/* 两栏布局：左 官方推荐 / 右 我的音乐，中间一条细分割线（对应设计稿竖线） */
.music-lib-body {
  flex: 1 1 auto;
  min-height: 420px;
  display: flex;
  align-items: stretch;
  gap: 0;
  overflow: hidden;
}

.music-lib-col {
  flex: 1 1 0;
  min-width: 0;
  display: flex;
  flex-direction: column;
  padding: 0.7rem 1.35rem 0.6rem;
}

.music-lib-divider {
  flex: 0 0 auto;
  width: 1px;
  margin: 0.7rem 0 0.6rem;
  background: var(--border);
}

.music-lib-col-head {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.6rem;
  padding-bottom: 0.55rem;
}

.music-lib-col-title {
  display: inline-flex;
  align-items: baseline;
  gap: 0.4rem;
  color: var(--text-heading);
  font-size: 14.5px;
  font-weight: 850;
  /* 「官方推荐背景音乐」比原标题长，禁止换行，窄窗口下也不会把栏头挤成两行 */
  white-space: nowrap;
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
}

/* 数量角标：一眼看出这栏里有多少首（翻页时也有个参照） */
.music-lib-count {
  color: var(--text-faint);
  font-size: var(--text-2xs);
  font-weight: 750;
}

.music-lib-col-actions {
  display: inline-flex;
  align-items: center;
  gap: 0.35rem;
}

/* 刷新：运营刚改完线上表时，不必重启应用 */
.music-lib-refresh {
  width: 1.5rem;
  height: 1.5rem;
  display: grid;
  place-items: center;
  padding: 0;
  border: 1px solid transparent;
  border-radius: 50%;
  background: transparent;
  color: var(--text-muted);
  box-shadow: none;
}

.music-lib-refresh svg {
  width: 0.85rem;
  height: 0.85rem;
}

.music-lib-refresh:hover:not(:disabled) {
  border-color: rgba(184, 149, 106, 0.28);
  background: rgba(184, 149, 106, 0.1);
  color: var(--text);
}

.music-lib-refresh:disabled {
  cursor: default;
  opacity: 0.5;
  box-shadow: none;
}

.music-lib-refresh svg.spinning {
  animation: music-lib-spin 0.9s linear infinite;
}

@keyframes music-lib-spin {
  to {
    transform: rotate(360deg);
  }
}

.music-lib-bulk {
  padding: 0.18rem 0.6rem;
  border: 1px solid rgba(184, 149, 106, 0.34);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.6);
  color: var(--primary-hover);
  box-shadow: none;
  font-size: var(--text-xs);
  font-weight: 800;
}

.music-lib-bulk:hover:not(:disabled) {
  background: var(--primary-light);
  color: var(--primary-hover);
}

.music-lib-bulk:disabled {
  cursor: not-allowed;
  opacity: 0.42;
  box-shadow: none;
}

.music-lib-bulk.is-danger {
  border-color: rgba(178, 92, 76, 0.32);
  color: #a8513f;
}

.music-lib-bulk.is-danger:hover:not(:disabled) {
  background: rgba(178, 92, 76, 0.1);
  color: #8f4232;
}

/* 兜底提示：线上取不到时的说明，不占太多高度 */
.music-lib-hint {
  flex: 0 0 auto;
  margin: 0 0 0.35rem;
  color: var(--text-faint);
  font-size: var(--text-2xs);
  font-weight: 700;
  line-height: 1.5;
}

.music-lib-hint.is-warn {
  color: #a8513f;
}

/* 列表：与设计稿一致的分隔方式 —— 行与行之间一条细线，行内左勾选 / 名称 / 应用。
   行高固定：一页 5 行高度可预期，列表与分页之间不再出现一大坨空白；
   窗口很矮时由列表内部滚动（flex-shrink 生效），行高不被压扁。 */
.music-lib-list {
  flex: 0 1 auto;
  min-height: 0;
  display: flex;
  flex-direction: column;
  margin: 0;
  padding: 0;
  list-style: none;
  overflow-y: auto;
  overscroll-behavior: contain;
}

.music-lib-row {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 0.6rem;
  min-height: 2.9rem;
  padding: 0.3rem 0.15rem;
  border-bottom: 1px solid var(--border);
}

.music-lib-row.is-selected {
  background: linear-gradient(90deg, rgba(184, 149, 106, 0.1), transparent 72%);
}

.music-lib-row.is-current .music-lib-name-text {
  color: var(--primary-hover);
}

.music-lib-check {
  flex: 0 0 auto;
  width: 1rem;
  height: 1rem;
  display: grid;
  place-items: center;
  padding: 0;
  border: 1.6px solid rgba(154, 125, 88, 0.5);
  border-radius: 4px;
  background: #fffdf9;
  color: #fffdf9;
  box-shadow: none;
}

.music-lib-check svg {
  width: 0.72rem;
  height: 0.72rem;
}

.music-lib-row.is-selected .music-lib-check {
  border-color: var(--primary-hover);
  background: var(--primary-hover);
}

.music-lib-name {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 0.05rem;
  padding: 0.1rem 0;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--text);
  text-align: left;
  box-shadow: none;
}

.music-lib-name:hover {
  background: transparent;
  color: var(--primary-hover);
}

.music-lib-name-text {
  max-width: 100%;
  overflow: hidden;
  font-size: 13.5px;
  font-weight: 800;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.music-lib-name-artist {
  max-width: 100%;
  overflow: hidden;
  color: var(--text-faint);
  font-size: var(--text-2xs);
  font-weight: 650;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.music-lib-playing {
  flex: 0 0 auto;
  padding: 0.08rem 0.42rem;
  border-radius: 999px;
  background: var(--primary-light);
  color: var(--primary-hover);
  font-size: var(--text-2xs);
  font-weight: 800;
}

.music-lib-playing.is-paused {
  background: rgba(133, 124, 114, 0.12);
  color: var(--text-faint);
}

/* 「应用」/「删除」：与设计稿一致，行右侧一个小圆角按钮 */
.music-lib-action {
  flex: 0 0 auto;
  padding: 0.2rem 0.66rem;
  border: 1px solid rgba(184, 149, 106, 0.36);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.72);
  color: var(--primary-hover);
  box-shadow: none;
  font-size: var(--text-xs);
  font-weight: 800;
  min-width: 58px;
}

.music-lib-action:hover:not(:disabled) {
  background: var(--primary-light);
  color: var(--primary-hover);
}

.music-lib-action:disabled {
  cursor: default;
  border-color: rgba(158, 142, 122, 0.2);
  background: transparent;
  color: var(--text-faint);
  box-shadow: none;
}

/* 「编辑」：与「删除」并列，但用中性描边而不是危险色 —— 它不是破坏性操作，
   也不该和右侧正在播/暂停的按钮抢注意力。 */
.music-lib-action.is-edit {
  border-color: rgba(158, 142, 122, 0.34);
  color: var(--text-muted);
}

.music-lib-action.is-edit:hover:not(:disabled) {
  background: rgba(184, 149, 106, 0.1);
  color: var(--text);
}

.music-lib-action.is-danger {
  border-color: rgba(178, 92, 76, 0.32);
  color: #a8513f;
}

.music-lib-action.is-danger:hover:not(:disabled) {
  background: rgba(178, 92, 76, 0.1);
  color: #8f4232;
}

/* 试听 / 播放按钮：图标 + 文字。
   限制最小宽度，避免在「试听 ↔ 暂停」之间切换时整行抖动
   （两行只有文字长度不同，行高与按钮宽度一变，列表就会左右跳）。 */
.music-lib-action.is-preview,
.music-lib-action.is-play {
  display: inline-flex;
  align-items: center;
  gap: 0.24rem;
  min-width: 3.5rem;
  justify-content: center;
  padding: 0.2rem 0.5rem;
}

.music-lib-action.is-preview svg,
.music-lib-action.is-play svg {
  width: 0.66rem;
  height: 0.66rem;
  flex: 0 0 auto;
}

/* 正在（试听）播放时不换底色，只换图标与文字：改成实心会让整行过于抢眼 */
.music-lib-action.is-previewing,
.music-lib-action.is-playing {
  border-color: rgba(184, 149, 106, 0.6);
  background: var(--primary-light);
}

/* 「添加」：主色实心，与「删除选中」区分开（一个是新增、一个是危险操作） */
.music-lib-bulk.is-add {
  border-color: rgba(184, 149, 106, 0.5);
  background: rgba(184, 149, 106, 0.14);
  color: var(--primary-hover);
}

.music-lib-bulk.is-add:hover:not(:disabled) {
  background: rgba(184, 149, 106, 0.24);
}

.music-lib-empty {
  flex: 1 1 auto;
  min-height: 11rem;
  display: grid;
  place-content: center;
  margin: 0;
  padding: 0 1.4rem;
  color: var(--text-faint);
  font-size: 13px;
  font-weight: 700;
  line-height: 1.8;
  text-align: center;
}

/* 分页：设计稿底部 1|2|3|4|5 + 左右箭头。
   margin-top:auto 让两栏的分页都贴在自己那栏底部 —— 左栏 5 行、右栏 1 行时，
   两条分页仍落在同一条水平线上，不会被内容高度差拉开。 */
.music-lib-pager {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 0.3rem;
  margin-top: auto;
  padding-top: 0.5rem;
}

.music-lib-pager-arrow,
.music-lib-pager-num {
  min-width: 1.5rem;
  height: 1.5rem;
  display: grid;
  place-items: center;
  padding: 0 0.3rem;
  border: 1px solid transparent;
  border-radius: 7px;
  background: transparent;
  color: var(--text-muted);
  box-shadow: none;
  font-size: var(--text-xs);
  font-weight: 800;
}

.music-lib-pager-num.is-active {
  border-color: rgba(184, 149, 106, 0.4);
  background: var(--primary-light);
  color: var(--primary-hover);
}

.music-lib-pager-arrow:hover:not(:disabled),
.music-lib-pager-num:hover:not(.is-active) {
  background: rgba(184, 149, 106, 0.1);
  color: var(--text);
}

.music-lib-pager-arrow:disabled {
  cursor: default;
  opacity: 0.36;
  box-shadow: none;
}

/*
  底部固定条：左侧一句轻提示、右侧推荐音乐网站，把两栏内容与窗口下沿隔开。
  上边框 + 略深的底色（--bg）与表头呼应，形成「上表头 / 下页脚」的闭环。

  布局用三列网格：中列是提示文案（auto，即按文案实际宽度），左右各一个 1fr。
  两个 1fr 等宽 → 中列自然落在弹窗几何中线上，与外链块宽度无关（实测偏移 0）。
  为什么不用「提示居中 + 外链绝对定位到右边」：绝对定位会让外链与长文案在窄窗口下
  直接叠字；网格里右列的 min-content 下限（= 标签 + 两个站名）会先顶住，
  中列再退让成省略号，两者永远不会互相压字。
*/
.music-lib-foot {
  flex: 0 0 auto;
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, auto) minmax(min-content, 1fr);
  align-items: center;
  gap: 0.6rem;
  padding: 0.52rem 1.35rem;
  border-top: 1px solid var(--border);
  background: var(--bg);
}

.music-lib-foot-tip {
  grid-column: 2;
  display: inline-flex;
  align-items: center;
  gap: 0.42rem;
  margin: 0;
  min-width: 0;
  color: var(--text-muted);
  font-size: var(--text-2xs);
  font-weight: 750;
  letter-spacing: 0.02em;
  line-height: 1.4;
}

/* 文案过长（窄窗口）时省略，不换行把页脚撑高 */
.music-lib-foot-tip span {
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.music-lib-foot-tip svg {
  width: 0.82rem;
  height: 0.82rem;
  flex: 0 0 auto;
  color: rgba(184, 149, 106, 0.85);
}

/* 右列：标签 + 两个外链按钮，不参与中间列的对齐 */
.music-lib-foot-sites {
  grid-column: 3;
  justify-self: end;
  display: inline-flex;
  align-items: center;
  gap: 0.3rem;
  min-width: 0;
}

.music-lib-foot-sites-label {
  flex: 0 0 auto;
  color: var(--text-faint);
  font-size: var(--text-2xs);
  font-weight: 750;
  letter-spacing: 0.02em;
  white-space: nowrap;
}

/*
  外链按钮：比行内动作按钮更轻（无阴影、无位移），因为它是常驻的页脚信息，
  不该在弹窗底部一直「抢」视觉重量；hover 只加深描边与底色。
  箭头图标提示「会跳出应用」。
*/
.music-lib-foot-site {
  display: inline-flex;
  align-items: center;
  gap: 0.18rem;
  padding: 0.16rem 0.46rem;
  border: 1px solid transparent;
  border-radius: 999px;
  background: transparent;
  color: var(--text-muted);
  box-shadow: none;
  font-size: var(--text-2xs);
  font-weight: 800;
  white-space: nowrap;
}

.music-lib-foot-site svg {
  width: 0.62rem;
  height: 0.62rem;
  flex: 0 0 auto;
  opacity: 0.72;
}

.music-lib-foot-site:hover:not(:disabled) {
  border-color: rgba(184, 149, 106, 0.36);
  background: rgba(184, 149, 106, 0.1);
  color: var(--primary-hover);
  box-shadow: none;
  transform: none;
}

.music-lib-foot-site:active:not(:disabled) {
  transform: none;
  box-shadow: none;
}

/*
  窄窗口逐级让位（阈值按实测宽度算，含英文文案）：
  中列按内容宽（中文约 298px、英文约 552px），右列的下限是「标签 + 两个站名」约 296px；
  两列都要塞进两个 1fr 里，中列才真正居中。实测所需宽度：
    带标签：英文 552 + 2×296 + 间距 ≈ 1210px
    去标签：英文 552 + 2×218 + 间距 ≈ 1050px
  所以先收「推荐音乐网站」标签（≤1230），再收提示文案、只留音符图标（≤1060）。
  站名永远保留 —— 那是这次要加的内容。窗口最小宽度是 1280
  （见 electron/main/window-manager.ts），平时这两条都用不上，只为窄屏兜住不叠字。
*/
@media (max-width: 1230px) {
  .music-lib-foot-sites-label {
    display: none;
  }
}

@media (max-width: 1060px) {
  /* 提示文案退化成只留音符图标：中列宽度归零，两个 1fr 重新等宽 */
  .music-lib-foot-tip span {
    display: none;
  }
}

/* 入场/退场：蒙层淡入，弹窗从下往上缓动（与「从下缓动到上」的需求一致） */
.music-lib-enter-active,
.music-lib-leave-active {
  transition: opacity 0.22s var(--ease-out);
}

.music-lib-enter-active .music-lib-sheet,
.music-lib-leave-active .music-lib-sheet {
  transition: transform 0.34s var(--ease-out);
}

.music-lib-enter-from,
.music-lib-leave-to {
  opacity: 0;
}

.music-lib-enter-from .music-lib-sheet,
.music-lib-leave-to .music-lib-sheet {
  transform: translateY(100%);
}

@media (max-width: 720px) {
  .music-lib-col {
    padding: 0.7rem 0.85rem 0.6rem;
  }

  .music-lib-foot {
    padding: 0.5rem 0.85rem;
    gap: 0.4rem;
  }

  .music-lib-foot-site {
    padding: 0.14rem 0.34rem;
  }

  .music-lib-name-artist {
    display: none;
  }

  /* 窄窗口：音量条让位给标题与记录点，滑杆收窄、百分比藏起来 */
  .music-lib-volume {
    gap: 0.3rem;
    padding-right: 0.4rem;
  }

  .music-lib-volume-slider {
    width: 3.4rem;
  }

  .music-lib-volume-value {
    display: none;
  }

  /* 表头太挤时先收起指示盘：它是氛围装饰，不能盖住标题或挡住音量条 */
  .music-lib-now {
    display: none;
  }
}

/*
  降低动效偏好：转圈与波纹都停下来（图形保留，但不再动）。
*/
@media (prefers-reduced-motion: reduce) {
  .music-lib-now-ring,
  .music-lib-now-wave i {
    animation: none;
  }

  .music-lib-now-wave i {
    transform: scaleY(0.62);
  }
}
</style>
