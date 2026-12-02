<script setup lang="ts">
/**
 * 顶栏「备份全部数据」入口：一个图标按钮 + 下拉菜单。
 *
 * 菜单两项（与用户需求一一对应）：
 *  1. 导出所有数据：打包整个应用数据目录成一个 tar.gz，由用户自己选保存位置；
 *  2. 导入所有数据：选择备份包 → 校验 → 解包 → 替换本地数据（完成后需重启应用）。
 *
 * 两个操作都耗时（GB 级甚至几十 GB），因此：
 *  - 进行中显示进度蒙层并禁用入口，避免重复触发；
 *  - 覆盖「导出 / 导入」共用一块进度区域（同一时间只会有一个任务）。
 */
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { bridge } from '@/bridge'
import { bridgeClient } from '@/bridge/client'
import { useToast } from '@/composables/useToast'
import type { AppRestartingPayload } from '@shared/bridge/ipc'
import type { DataBackupManifest, DataBackupProgress } from '@shared/agents/data-backup'

const props = defineProps<{
  /** 模型生成中：备份/导入都需要数据静止，此时禁用入口 */
  disabled?: boolean
}>()

const { t } = useI18n({ useScope: 'global' })
const { show: showToast } = useToast()

const menuRef = ref<HTMLElement | null>(null)
const triggerRef = ref<HTMLButtonElement | null>(null)
const menuOpen = ref(false)
const busy = ref(false)
const progress = ref<DataBackupProgress | null>(null)
/** 导入完成后提示重启的浮层 */
const restartHintVisible = ref(false)
const restarting = ref(false)
/**
 * 应用正在重启（导入完成后由主进程发起，或用户点「立即重启」）。
 *
 * 该状态下界面保持「正在重启」蒙层并禁用所有入口，直到新进程起来 —— 否则用户会看到
 * 界面突然失去响应、数据又刚被替换，很容易误以为导入把应用搞坏了。
 */
const restartPending = ref(false)
/** 校验通过、等待用户确认的导入任务 */
const pendingImport = ref<{ filePath: string; manifest: DataBackupManifest } | null>(null)
const importConfirmVisible = ref(false)

const menuDisabled = computed(() => props.disabled || busy.value || restartPending.value)
/** 备份范围速览（打开菜单时拉一次，用于提示将打包多少数据） */
const scopeSize = ref('')

const percentText = computed(() => {
  const value = progress.value?.percent ?? -1
  return value < 0 ? '' : `${Math.round(value)}%`
})

/** 把结构化进度翻译成当前语言下的提示文案（主进程不感知语言，文案统一在渲染层拼）。 */
const progressText = computed(() => {
  const payload = progress.value
  if (!payload) return ''
  const done = payload.doneBytes ?? 0
  const total = payload.totalBytes ?? 0
  switch (payload.phase) {
    case 'preparing':
      return t('agent.dataBackupPreparing')
    case 'snapshot':
      if (payload.detail === 'sessions') return t('agent.dataBackupSnapshotSessions')
      if (payload.detail) return t('agent.dataBackupSnapshotOne', { name: payload.detail })
      return t('agent.dataBackupSnapshotAll', { size: formatBytes(total) })
    case 'compressing':
      return t('agent.dataBackupCompressing', {
        done: formatBytes(done),
        total: formatBytes(total),
      })
    case 'verifying':
      return t('agent.dataBackupVerifying')
    case 'extracting':
      return payload.detail
        ? t('agent.dataBackupExtractingOne', { name: payload.detail })
        : t('agent.dataBackupExtracting', {
            done: formatBytes(done),
            total: formatBytes(total),
          })
    case 'applying':
      return t('agent.dataBackupApplying')
    case 'done':
      return t('agent.dataBackupDone')
    case 'restarting':
      return t('agent.dataBackupRestarting')
    default:
      return ''
  }
})

/** 进度文案当前显示的是不是文件路径（解压阶段逐条文件），用于套用小字样式。 */
const progressTextIsPath = computed(() => progress.value?.phase === 'extracting' && !!progress.value?.detail)

function blurTrigger() {
  triggerRef.value?.blur()
}

function toggleMenu() {
  if (menuDisabled.value) return
  menuOpen.value = !menuOpen.value
  if (menuOpen.value) {
    void refreshScope()
  } else {
    blurTrigger()
  }
}

/** 打开菜单时刷新「将打包多少数据」的提示（只读目录元数据，毫秒级）。 */
async function refreshScope() {
  try {
    const scope = await bridge.agent.getDataBackupScope()
    scopeSize.value = formatBytes(scope.totalBytes)
  } catch (error) {
    console.warn('[data-backup] failed to load backup scope:', error)
    scopeSize.value = ''
  }
}

function handleDocumentClick(event: MouseEvent) {
  if (!menuOpen.value) return
  const target = event.target as Node | null
  if (menuRef.value && target && !menuRef.value.contains(target)) {
    menuOpen.value = false
    blurTrigger()
  }
}

function handleKeydown(event: KeyboardEvent) {
  if (event.key !== 'Escape') return
  if (menuOpen.value) {
    menuOpen.value = false
    return
  }
  if (restartHintVisible.value) restartHintVisible.value = false
}

let offProgress: (() => void) | undefined
let offRestarting: (() => void) | undefined

onMounted(() => {
  document.addEventListener('click', handleDocumentClick)
  document.addEventListener('keydown', handleKeydown)
  offProgress = bridgeClient.on('agent:data-backup-progress', (payload: DataBackupProgress) => {
    progress.value = payload
  })
  // 导入完成后主进程会直接发起重启，此时渲染层没有 await 任何接口：
  // 靠这个事件把界面切成「正在重启」并保持蒙层，避免看起来像闪退。
  offRestarting = bridgeClient.on('bridge:restarting', (payload: AppRestartingPayload) => {
    if (payload?.reason && payload.reason !== 'restore') return
    restartPending.value = true
    restartHintVisible.value = false
    busy.value = true
    progress.value = { phase: 'restarting', percent: 100 }
  })
})

onBeforeUnmount(() => {
  document.removeEventListener('click', handleDocumentClick)
  document.removeEventListener('keydown', handleKeydown)
  offProgress?.()
  offProgress = undefined
  offRestarting?.()
  offRestarting = undefined
})

function formatBytes(bytes: number) {
  const value = Number(bytes) || 0
  if (value <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  const index = Math.min(Math.floor(Math.log(value) / Math.log(1024)), units.length - 1)
  const size = value / 1024 ** index
  return `${size >= 10 || index === 0 ? Math.round(size) : size.toFixed(1)} ${units[index]}`
}

function messageFromError(cause: unknown) {
  const message = cause instanceof Error ? cause.message : String(cause)
  // 主进程抛回的错误可能带 IPC 前缀，这里只取最后一段可读文案。
  return message.replace(/^Error invoking remote method '[^']+':\s*(Error:)?\s*/, '')
}

function formatDuration(ms: number) {
  const seconds = Math.max(0, Math.round(ms / 1000))
  if (seconds < 60) return t('agent.dataBackupDurationSeconds', { seconds })
  const minutes = Math.floor(seconds / 60)
  return t('agent.dataBackupDurationMinutes', { minutes, seconds: seconds % 60 })
}

/** 导出所有数据：弹保存对话框（范围与不参与备份的内容在结果与菜单里说明），开始打包。 */
async function startExport() {
  if (menuDisabled.value) return
  menuOpen.value = false
  blurTrigger()

  busy.value = true
  progress.value = { phase: 'preparing', percent: 0 }
  try {
    const result = await bridge.agent.exportAllData()
    if (!result) {
      // 用户取消保存对话框
      return
    }
    showToast(
      t('agent.dataBackupExportDone', {
        path: result.filePath,
        size: formatBytes(result.bytes),
        duration: formatDuration(result.elapsedMs),
      }),
      'success',
      12000,
    )
  } catch (error) {
    showToast(messageFromError(error), 'error', 9000)
  } finally {
    busy.value = false
    progress.value = null
  }
}

/**
 * 导入所有数据：选文件 → 校验 → 二次确认 → 解包替换。
 *
 * 导入会整体替换本地数据（旧数据改名保留），因此确认弹窗里明确写清楚「用备份覆盖当前数据」。
 */
async function startImport() {
  if (menuDisabled.value) return
  menuOpen.value = false
  blurTrigger()

  let filePath: string | null = null
  try {
    filePath = await bridge.agent.pickDataBackupFile()
  } catch (error) {
    showToast(messageFromError(error), 'error')
    return
  }
  if (!filePath) return

  busy.value = true
  progress.value = { phase: 'verifying', percent: 0 }
  try {
    const inspection = await bridge.agent.inspectDataBackup(filePath)
    if (!inspection.ok || !inspection.manifest) {
      throw new Error(inspection.error || t('agent.dataBackupInvalidFile'))
    }
    // 校验通过后先让用户确认：这一步只是读文件，不动任何数据。
    pendingImport.value = { filePath, manifest: inspection.manifest }
    importConfirmVisible.value = true
  } catch (error) {
    showToast(messageFromError(error), 'error', 12000)
  } finally {
    busy.value = false
    progress.value = null
  }
}

/** 确认后真正执行导入。 */
async function confirmImport() {
  const pending = pendingImport.value
  if (!pending) return
  importConfirmVisible.value = false
  pendingImport.value = null

  busy.value = true
  progress.value = { phase: 'extracting', percent: 0 }
  try {
    const result = await bridge.agent.restoreAllData(pending.filePath)
    if (result.restartScheduled) {
      // 主进程已发起重启（正常情况下面这个接口调用会直接被进程退出中断，走到这里说明
      // 重启还在进行中）：保持「正在重启」蒙层，不弹结果提示。
      restartPending.value = true
      progress.value = { phase: 'restarting', percent: 100 }
      return
    }
    // 自动重启失败：给出结果提示，并保留手动重启入口。
    restartHintVisible.value = true
    showToast(
      t('agent.dataBackupImportDone', {
        files: result.restoredFiles,
        size: formatBytes(result.restoredBytes),
        duration: formatDuration(result.elapsedMs),
        suffix: result.preservedSuffix || '—',
      }),
      'success',
      12000,
    )
  } catch (error) {
    showToast(messageFromError(error), 'error', 12000)
  } finally {
    // 已进入重启流程时保持蒙层，直到进程退出。
    if (!restartPending.value) {
      busy.value = false
      progress.value = null
    }
  }
}

async function restartNow() {
  if (restarting.value) return
  restarting.value = true
  // 先切到「正在重启」状态：主进程退出前会再推一次 `bridge:restarting`，
  // 这里先设上是为了让用户点击后立刻有反馈（同一状态重复设置无副作用）。
  restartPending.value = true
  busy.value = true
  progress.value = { phase: 'restarting', percent: 100 }
  try {
    await bridge.app.restartApp()
  } catch (error) {
    // 没重启成功：退出该状态并提示，避免界面卡在「正在重启」。
    restarting.value = false
    restartPending.value = false
    busy.value = false
    progress.value = null
    showToast(messageFromError(error), 'error')
  }
}
</script>

<template>
  <div ref="menuRef" class="data-backup">
    <button
      ref="triggerRef"
      type="button"
      class="app-refresh-btn data-backup-trigger c-flex-x-center"
      :class="{ 'is-busy': busy }"
      aria-haspopup="menu"
      :aria-expanded="menuOpen"
      :disabled="menuDisabled"
      :title="
        disabled
          ? t('agent.dataBackupDisabledBusy')
          : busy
            ? t('agent.dataBackupRunning')
            : t('agent.dataBackupTitle')
      "
      @click.stop="toggleMenu"
    >
      <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
        <path d="M4 7.5A2.5 2.5 0 0 1 6.5 5h3l1.6 2H18a2 2 0 0 1 2 2v7.5A2.5 2.5 0 0 1 17.5 19h-11A2.5 2.5 0 0 1 4 16.5Z" />
        <path d="M12 10.5v6" />
        <path d="M9.4 13.1 12 15.7l2.6-2.6" />
      </svg>
      <span>{{ busy ? percentText || t('agent.dataBackupRunning') : t('agent.dataBackupTitle') }}</span>
      <svg class="data-backup-chevron" :class="{ open: menuOpen }" viewBox="0 0 16 16" aria-hidden="true">
        <path fill="currentColor" d="M4 6l4 4 4-4H4z" />
      </svg>
    </button>

    <Transition name="data-backup-menu">
      <div v-if="menuOpen" class="data-backup-menu" role="menu">
        <button type="button" class="data-backup-item" role="menuitem" @click="startExport">
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="M12 4v10" />
            <path d="M8.6 10.6 12 14l3.4-3.4" />
            <path d="M5 17.5h14" />
          </svg>
          <span class="data-backup-item-text">
            <strong>{{ t('agent.dataBackupExport') }}</strong>
            <em>{{ t('agent.dataBackupExportDesc') }}</em>
          </span>
        </button>
        <button type="button" class="data-backup-item" role="menuitem" @click="startImport">
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="M12 14V4" />
            <path d="M8.6 7.4 12 4l3.4 3.4" />
            <path d="M5 17.5h14" />
          </svg>
          <span class="data-backup-item-text">
            <strong>{{ t('agent.dataBackupImport') }}</strong>
            <em>{{ t('agent.dataBackupImportDesc') }}</em>
          </span>
        </button>
        <!-- <p class="data-backup-excluded">
          {{ scopeSize ? t('agent.dataBackupScopeHint', { size: scopeSize }) + ' ' : '' }}{{ t('agent.dataBackupExcludedHint') }}
        </p> -->
      </div>
    </Transition>

    <Teleport to="body">
      <Transition name="modal-fade">
        <div
          v-if="(busy || restartPending) && progress"
          class="data-backup-overlay"
        >
          <div class="data-backup-dialog" role="alertdialog" aria-modal="true">
            <h3>{{ t('agent.dataBackupRunningTitle') }}</h3>
            <p class="data-backup-progress-text" :class="{ 'is-path': progressTextIsPath }">{{ progressText }}</p>
            <div class="data-backup-progress-track" aria-hidden="true">
              <span
                class="data-backup-progress-fill"
                :style="{ width: `${Math.max(2, Math.min(100, progress.percent < 0 ? 30 : progress.percent))}%` }"
              ></span>
            </div>
            <p class="data-backup-progress-hint">
              {{ restartPending ? t('agent.dataBackupRestartingHint') : t('agent.dataBackupRunningHint') }}
            </p>
          </div>
        </div>
      </Transition>
    </Teleport>

    <Teleport to="body">
      <Transition name="modal-fade">
        <div
          v-if="importConfirmVisible && pendingImport"
          class="data-backup-overlay"
          @click.self="importConfirmVisible = false"
        >
          <div class="data-backup-dialog" role="alertdialog" aria-modal="true">
            <h3>{{ t('agent.dataBackupImportConfirmTitle') }}</h3>
            <p class="data-backup-progress-text">{{ t('agent.dataBackupImportConfirm') }}</p>
            <ul class="data-backup-manifest">
              <li>
                <span>{{ t('agent.dataBackupManifestCreatedAt') }}</span>
                <strong>{{ new Date(pendingImport.manifest.createdAt).toLocaleString() }}</strong>
              </li>
              <li>
                <span>{{ t('agent.dataBackupManifestVersion') }}</span>
                <strong>{{ pendingImport.manifest.appVersion }}</strong>
              </li>
              <li>
                <span>{{ t('agent.dataBackupManifestSize') }}</span>
                <strong>{{ formatBytes(pendingImport.manifest.uncompressedBytes) }}</strong>
              </li>
              <li>
                <span>{{ t('agent.dataBackupManifestPath') }}</span>
                <strong class="path">{{ pendingImport.filePath }}</strong>
              </li>
            </ul>
            <p class="data-backup-progress-hint">{{ t('agent.dataBackupImportOverwriteHint') }}</p>
            <div class="data-backup-dialog-actions">
              <button type="button" class="data-backup-btn ghost" @click="importConfirmVisible = false">
                {{ t('common.cancel') }}
              </button>
              <button type="button" class="data-backup-btn primary" @click="confirmImport">
                {{ t('agent.dataBackupImportConfirmAction') }}
              </button>
            </div>
          </div>
        </div>
      </Transition>
    </Teleport>

    <Teleport to="body">
      <Transition name="modal-fade">
        <div v-if="restartHintVisible" class="data-backup-overlay" @click.self="restartHintVisible = false">
          <div class="data-backup-dialog" role="dialog" aria-modal="true">
            <h3>{{ t('agent.dataBackupRestartTitle') }}</h3>
            <p class="data-backup-progress-text">{{ t('agent.dataBackupRestartDesc') }}</p>
            <div class="data-backup-dialog-actions">
              <button type="button" class="data-backup-btn ghost" @click="restartHintVisible = false">
                {{ t('agent.dataBackupRestartLater') }}
              </button>
              <button type="button" class="data-backup-btn primary" :disabled="restarting" @click="restartNow">
                {{ restarting ? t('agent.dataBackupRestarting') : t('agent.dataBackupRestartNow') }}
              </button>
            </div>
          </div>
        </div>
      </Transition>
    </Teleport>
  </div>
</template>

<style scoped>
.data-backup {
  position: relative;
  display: inline-flex;
  align-items: center;
}

.data-backup-trigger {
  cursor: pointer;
}

.data-backup-trigger:disabled {
  cursor: not-allowed;
}

/* 外观沿用 App.vue 的 .app-refresh-btn，但那条规则编译后是
   `.app-refresh-btn svg[data-v-AppScope]`，而本组件的 <svg> 只带自己的
   scopeId，父组件的后代选择器命中不到，于是图标会回落成 SVG 默认的
   300x150 巨图。这里在自身作用域内补齐同等规则。 */
/* 文字与图标垂直居中：二者行盒高度不同，靠 align-items 对齐即可，
   再补一点行高收紧，避免文字把胶囊撑高后视觉上显得「上重下轻」。 */
.data-backup-trigger > span {
  /* line-height: 1.2; */
  font-size: var(--text-sm);
  margin-left: 0.25rem;
}

/* 主图标：比「刷新」按钮略大（1.15rem），与文字基线视觉重心对齐。
   让 svg 参与 flex 布局并用 align-self 居中，避免跟随文字基线漂移。 */
.data-backup-trigger svg {
  align-self: center;
  width: 1.15rem;
  height: 1.15rem;
  fill: none;
  stroke: currentColor;
  stroke-width: 2;
  stroke-linecap: round;
  stroke-linejoin: round;
}

/* 比上面的 `.data-backup-trigger svg` 更具体，避免下拉箭头被撑成 1.15rem */
.data-backup-trigger .data-backup-chevron {
  align-self: center;
  width: 0.72rem;
  height: 0.72rem;
  fill: currentColor;
  stroke: none;
  color: var(--text-muted);
  transition: transform 0.2s var(--ease-out);
}

.data-backup-chevron.open {
  transform: rotate(180deg);
}

.data-backup-menu {
  position: absolute;
  top: calc(100% + 0.45rem);
  right: 0;
  z-index: 60;
  width: 20rem;
  padding: 0.35rem;
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--surface-raised);
  box-shadow: var(--shadow-float);
}

.data-backup-item {
  display: flex;
  align-items: flex-start;
  gap: 0.55rem;
  width: 100%;
  padding: 0.6rem 0.65rem;
  border: none;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text);
  text-align: left;
  cursor: pointer;
  transition: background 0.15s var(--ease-out);
}

.data-backup-item:hover {
  background: var(--primary-light);
}

.data-backup-item svg {
  flex-shrink: 0;
  width: 1.05rem;
  height: 1.05rem;
  margin-top: 0.15rem;
  fill: none;
  stroke: var(--primary);
  stroke-width: 1.8;
  stroke-linecap: round;
  stroke-linejoin: round;
}

.data-backup-item-text {
  display: flex;
  flex-direction: column;
  gap: 0.15rem;
  min-width: 0;
}

.data-backup-item-text strong {
  font-size: var(--text-md);
  font-weight: 700;
  color: var(--text-heading);
}

.data-backup-item-text em {
  font-size: var(--text-xs);
  font-style: normal;
  line-height: 1.5;
  color: var(--text-muted);
}

.data-backup-excluded {
  margin: 0.35rem 0.2rem 0.15rem;
  padding-top: 0.4rem;
  border-top: 1px dashed var(--border);
  font-size: var(--text-xs);
  line-height: 1.5;
  color: var(--text-faint);
}

.data-backup-overlay {
  position: fixed;
  inset: 0;
  z-index: 210;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(58, 54, 50, 0.35);
  backdrop-filter: blur(6px);
}

.data-backup-dialog {
  width: min(520px, 92vw);
  max-width: min(520px, 92vw);
  min-width: 0;
  padding: 1.4rem 1.5rem;
  border: 1px solid var(--border);
  border-radius: var(--radius-xl);
  background: var(--surface);
  box-shadow: var(--shadow-float);
}

.data-backup-dialog h3 {
  margin: 0 0 0.6rem;
  font-size: var(--text-xl);
  color: var(--text-heading);
}

.data-backup-progress-text {
  margin: 0 0 0.75rem;
  font-size: var(--text-base);
  line-height: 1.6;
  color: var(--text-secondary);
  /* 解压阶段这里是文件/目录路径，浏览器默认不会在「/」处断行，
     整条路径会被当成一个不可断词撑出弹窗（如图中的溢出）。
     这里允许在任意字符处换行，长路径按容器宽度自然折行。 */
  overflow-wrap: anywhere;
  word-break: break-word;
}

/* 路径类文案（进度里的当前文件、确认弹窗里的备份包路径）统一按等宽小字展示，便于扫读 */
.data-backup-progress-text.is-path {
  font-size: var(--text-sm);
  color: var(--text-muted);
}

.data-backup-progress-track {
  height: 0.5rem;
  border-radius: 999px;
  background: var(--bg-deep);
  overflow: hidden;
}

.data-backup-progress-fill {
  display: block;
  height: 100%;
  border-radius: 999px;
  background: linear-gradient(90deg, var(--primary), var(--primary-hover));
  transition: width 0.25s var(--ease-out);
}

.data-backup-progress-hint {
  margin: 0.7rem 0 0;
  font-size: var(--text-xs);
  color: var(--text-faint);
}

.data-backup-manifest {
  margin: 0 0 0.6rem;
  padding: 0.65rem 0.75rem;
  list-style: none;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: color-mix(in srgb, var(--bg-deep) 60%, transparent);
  font-size: var(--text-sm);
}

.data-backup-manifest li {
  display: flex;
  align-items: baseline;
  gap: 0.6rem;
  padding: 0.18rem 0;
}

.data-backup-manifest li span {
  flex-shrink: 0;
  min-width: 6rem;
  color: var(--text-muted);
}

.data-backup-manifest li strong {
  min-width: 0;
  color: var(--text-heading);
  font-weight: 600;
  word-break: break-all;
}

.data-backup-manifest li strong.path {
  font-size: var(--text-xs);
  font-weight: 500;
  color: var(--text-secondary);
}

.data-backup-dialog-actions {
  display: flex;
  justify-content: flex-end;
  gap: 0.5rem;
  margin-top: 0.4rem;
}

.data-backup-btn {
  padding: 0.42rem 0.9rem;
  border-radius: var(--radius-sm);
  font-size: var(--text-md);
  cursor: pointer;
}

.data-backup-btn.ghost {
  border: 1px solid var(--border);
  background: transparent;
  color: var(--text-secondary);
}

.data-backup-btn.primary {
  border: none;
  background: linear-gradient(145deg, var(--primary), var(--primary-hover));
  color: #fff;
  font-weight: 700;
}

.data-backup-btn.primary:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}

.data-backup-menu-enter-active,
.data-backup-menu-leave-active {
  transition:
    opacity 0.18s var(--ease-out),
    transform 0.18s var(--ease-spring);
}

.data-backup-menu-enter-from,
.data-backup-menu-leave-to {
  opacity: 0;
  transform: translateY(-6px) scale(0.97);
}

.modal-fade-enter-active,
.modal-fade-leave-active {
  transition: opacity 0.22s var(--ease-out);
}

.modal-fade-enter-from,
.modal-fade-leave-to {
  opacity: 0;
}
</style>
