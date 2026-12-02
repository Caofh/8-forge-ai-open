<script setup lang="ts">
import { computed, ref } from 'vue'
import { bridge } from '@/bridge'
import { isIpcAvailable } from '@/bridge/client'
import { useToast } from '@/composables/useToast'
import type { EnvDependencyCheckResult, EnvDependencyItem } from '@shared/bridge/ipc'

const emit = defineEmits<{
  (event: 'restart-project'): void
}>()

const { show: showToast } = useToast()

const checkResult = ref<EnvDependencyCheckResult | null>(null)
const loading = ref(false)
/** 正在安装中的依赖 key */
const installingKey = ref('')
/** 是否已经触发过安装（安装结束后直接常驻显示「重启项目」按钮） */
const installTriggered = ref(false)
const restarting = ref(false)

const dependencyItems = computed<EnvDependencyItem[]>(() => checkResult.value?.items ?? [])
const missingItems = computed<EnvDependencyItem[]>(() => checkResult.value?.missing ?? [])
const hasMissing = computed(() => missingItems.value.length > 0)
/** 安装是否已触发，用于常驻显示「重启项目」按钮 */
const canRestart = computed(() => installTriggered.value)

async function refreshDependencies(options: { force?: boolean } = {}) {
  if (!isIpcAvailable()) return
  loading.value = true
  try {
    checkResult.value = await bridge.app.checkEnvDependencies(options)
  } catch (error) {
    showToast(error instanceof Error ? error.message : '环境依赖检测失败', 'error')
  } finally {
    loading.value = false
  }
}

/**
 * 手动重新检测（强制跳过 1 天缓存）。
 * 用于用户在应用外自行安装/升级了依赖（例如自己升级了 Python3）后立即刷新状态，
 * 无需重启应用，也不会读到安装前的旧检测结果。
 */
async function recheckDependencies() {
  if (loading.value) return
  await refreshDependencies({ force: true })
  if (hasMissing.value) {
    showToast('仍未检测到满足要求的依赖，请确认安装已完成', 'error')
  } else {
    showToast('环境依赖已满足', 'info')
  }
}

async function installItem(item: EnvDependencyItem): Promise<boolean> {
  if (installingKey.value) return false
  installingKey.value = item.key
  try {
    const result = await bridge.app.installEnvDependency(item.key)
    if (result.ok) {
      showToast(`已开始在独立终端安装 ${item.name}`, 'info')
      return true
    }
    showToast(result.error || `安装 ${item.name} 失败`, 'error')
    return false
  } catch (error) {
    showToast(error instanceof Error ? error.message : `安装 ${item.name} 失败`, 'error')
    return false
  } finally {
    installingKey.value = ''
  }
}

async function installAll() {
  if (!missingItems.value.length || installingKey.value || installTriggered.value) return
  let openedAny = false
  for (const item of missingItems.value) {
    // 逐个打开独立终端启动安装，避免一次性弹过多窗口。
    // eslint-disable-next-line no-await-in-loop
    const opened = await installItem(item)
    if (opened) openedAny = true
  }
  // 只要成功启动了任一安装，就常驻显示「重启项目」按钮，等待用户点击。
  if (openedAny) installTriggered.value = true
}

async function restartProject() {
  if (restarting.value) return
  restarting.value = true
  try {
    emit('restart-project')
  } finally {
    restarting.value = false
  }
}

refreshDependencies()
</script>

<template>
  <Teleport to="body">
    <div class="env-dep-overlay">
      <div class="env-dep-dialog" role="dialog" aria-modal="true" aria-labelledby="env-dep-title">
        <div class="env-dep-hero" aria-hidden="true">
          <span class="env-dep-orb env-dep-orb-primary"></span>
          <span class="env-dep-orb env-dep-orb-secondary"></span>
          <svg class="env-dep-icon" viewBox="0 0 48 48" focusable="false">
            <path d="M24 5 45 41H3L24 5Z" />
            <path d="M24 17v11" />
            <path d="M24 35h.01" />
          </svg>
        </div>
        <div class="env-dep-content">
          <p class="env-dep-kicker">环境依赖</p>
          <h3 id="env-dep-title">需要先安装项目依赖</h3>
          <p class="env-dep-desc">
            启动「8-forge-ai」需要以下开发环境，检测到缺失或版本不满足要求。请先完成安装，安装完成后即可重启项目。
          </p>

          <div v-if="loading && !checkResult" class="env-dep-loading">
            <span class="env-dep-spinner" aria-hidden="true"></span>
            正在检测环境依赖…
          </div>

          <div v-else class="env-dep-list">
            <div
              v-for="item in dependencyItems"
              :key="item.key"
              class="env-dep-item"
              :class="{ 'is-missing': !item.installed }"
            >
              <span class="env-dep-status" aria-hidden="true">
                <svg v-if="item.installed" viewBox="0 0 24 24"><path d="M20 6 9 17l-5-5" /></svg>
                <svg v-else viewBox="0 0 24 24"><path d="M12 8v5M12 16h.01" /></svg>
              </span>
              <div class="env-dep-item-main">
                <div class="env-dep-item-title">
                  <strong>{{ item.name }}</strong>
                  <span class="env-dep-version">{{ item.version || '未检测到' }}</span>
                </div>
                <p>要求：{{ item.required }}<template v-if="item.installed"> · 已满足</template></p>
              </div>
            </div>
          </div>

          <div v-if="canRestart" class="env-dep-restart">
            <span class="env-dep-restart-ok" aria-hidden="true">✓</span>
            <span>请确认安装完成后，再重启项目</span>
          </div>
        </div>

        <div class="env-dep-actions">
          <template v-if="!canRestart">
            <button
              type="button"
              class="env-dep-btn env-dep-btn-primary"
              :disabled="loading || !hasMissing || Boolean(installingKey)"
              @click="installAll"
            >
              <span v-if="installingKey" class="env-dep-spinner env-dep-spinner-white" aria-hidden="true"></span>
              <span>{{ installingKey ? '正在安装…' : `一键安装（${missingItems.length}）` }}</span>
            </button>
            <button
              type="button"
              class="env-dep-btn env-dep-btn-ghost"
              :disabled="loading"
              title="已在应用外自行安装/升级依赖后，点此重新检测（跳过检测缓存）"
              @click="recheckDependencies"
            >
              <span v-if="loading" class="env-dep-spinner" aria-hidden="true"></span>
              <span>{{ loading ? '检测中…' : '重新检测' }}</span>
            </button>
          </template>
          <template v-else>
            <button
              type="button"
              class="env-dep-btn env-dep-btn-primary env-dep-btn-restart"
              :disabled="restarting"
              @click="restartProject"
            >
              <span class="env-dep-restart-icon" aria-hidden="true">↻</span>
              <span>{{ restarting ? '正在重启…' : '重启项目' }}</span>
            </button>
          </template>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.env-dep-overlay {
  position: fixed;
  inset: 0;
  z-index: 200;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 1.5rem;
  background:
    radial-gradient(circle at 50% 38%, rgba(255, 247, 235, 0.36), transparent 24rem),
    rgba(37, 33, 29, 0.5);
  backdrop-filter: blur(14px);
}

.env-dep-dialog {
  position: relative;
  width: min(30rem, calc(100vw - 3rem));
  padding: 1.5rem;
  overflow: hidden;
  border: 1px solid rgba(184, 149, 106, 0.26);
  border-radius: 1.5rem;
  background:
    linear-gradient(180deg, rgba(255, 253, 249, 0.98), rgba(250, 244, 234, 0.97)),
    var(--surface);
  box-shadow:
    0 1.5rem 4rem rgba(39, 31, 24, 0.24),
    0 0.25rem 1rem rgba(184, 149, 106, 0.16),
    inset 0 1px 0 rgba(255, 255, 255, 0.82);
}

.env-dep-dialog::before {
  content: '';
  position: absolute;
  inset: 0;
  pointer-events: none;
  background:
    radial-gradient(circle at 50% -18%, rgba(217, 166, 91, 0.24), transparent 12rem),
    linear-gradient(90deg, transparent, rgba(255, 255, 255, 0.55), transparent);
}

.env-dep-hero,
.env-dep-content,
.env-dep-actions {
  position: relative;
  z-index: 1;
}

.env-dep-hero {
  display: grid;
  place-items: center;
  width: 5rem;
  height: 5rem;
  margin: 0 auto 0.7rem;
}

.env-dep-orb {
  position: absolute;
  border-radius: 999px;
  filter: blur(0.2px);
}

.env-dep-orb-primary {
  width: 4.5rem;
  height: 4.5rem;
  background: linear-gradient(145deg, rgba(255, 238, 197, 0.92), rgba(255, 207, 86, 0.28));
  box-shadow: 0 0.75rem 2rem rgba(214, 139, 60, 0.2);
}

.env-dep-orb-secondary {
  right: 0.45rem;
  bottom: 0.45rem;
  width: 1.45rem;
  height: 1.45rem;
  background: #253044;
  box-shadow: 0 0.35rem 0.85rem rgba(37, 48, 68, 0.22);
}

.env-dep-icon {
  position: relative;
  width: 3.25rem;
  height: 3.25rem;
  filter: drop-shadow(0 0.35rem 0.42rem rgba(160, 109, 42, 0.2));
}

.env-dep-icon path:first-child {
  fill: #f6bd27;
  stroke: #fff8e8;
  stroke-width: 3.2;
  stroke-linejoin: round;
}

.env-dep-icon path:not(:first-child) {
  fill: none;
  stroke: #fffdf7;
  stroke-width: 4;
  stroke-linecap: round;
}

.env-dep-content {
  text-align: center;
}

.env-dep-kicker {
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

.env-dep-content h3 {
  margin: 0;
  color: var(--text-heading);
  font-family: var(--font-ui);
  font-size: 21.5px;
  font-weight: 850;
  letter-spacing: -0.03em;
}

.env-dep-desc {
  margin: 0.75rem auto 1.1rem;
  max-width: 25rem;
  color: var(--text-secondary);
  font-size: var(--text-sm);
  font-weight: 600;
  line-height: 1.7;
}

.env-dep-loading {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 0.6rem;
  padding: 1.4rem 0;
  color: var(--text-muted);
  font-size: var(--text-sm);
  font-weight: 600;
}

.env-dep-spinner {
  width: 0.85rem;
  height: 0.85rem;
  border: 2px solid rgba(154, 125, 88, 0.25);
  border-top-color: currentColor;
  border-radius: 999px;
  animation: env-dep-spin 0.75s linear infinite;
}

.env-dep-spinner-white {
  border-color: rgba(255, 255, 255, 0.4);
  border-top-color: #fff;
}

.env-dep-list {
  display: grid;
  gap: 0.5rem;
  margin-bottom: 1rem;
}

.env-dep-item {
  display: flex;
  align-items: flex-start;
  gap: 0.7rem;
  padding: 0.65rem 0.75rem;
  border: 1px solid rgba(158, 142, 122, 0.18);
  border-radius: var(--radius-sm);
  background: rgba(255, 255, 255, 0.62);
  text-align: left;
}

.env-dep-item.is-missing {
  border-color: rgba(214, 139, 60, 0.3);
  background: rgba(214, 139, 60, 0.06);
}

.env-dep-status {
  display: grid;
  place-items: center;
  width: 1.4rem;
  height: 1.4rem;
  flex: 0 0 auto;
  margin-top: 0.05rem;
  border-radius: 999px;
  background: rgba(104, 153, 82, 0.14);
  color: #4c6b3a;
}

.env-dep-status svg {
  width: 0.8rem;
  height: 0.8rem;
  fill: none;
  stroke: currentColor;
  stroke-width: 2.4;
  stroke-linecap: round;
  stroke-linejoin: round;
}

.env-dep-item.is-missing .env-dep-status {
  background: rgba(199, 91, 91, 0.14);
  color: #8a3b2f;
}

.env-dep-item-main {
  min-width: 0;
}

.env-dep-item-title {
  display: flex;
  align-items: baseline;
  gap: 0.5rem;
  flex-wrap: wrap;
}

.env-dep-item-title strong {
  color: var(--text-heading);
  font-size: var(--text-md);
}

.env-dep-version {
  color: var(--text-muted);
  font-size: var(--text-xs);
  font-weight: 650;
}

.env-dep-item-main p {
  margin: 0.15rem 0 0;
  color: var(--text-muted);
  font-size: var(--text-xs);
  font-weight: 600;
}

.env-dep-restart {
  display: inline-flex;
  align-items: center;
  gap: 0.4rem;
  padding: 0.38rem 0.7rem;
  border: 1px solid rgba(104, 153, 82, 0.28);
  border-radius: 999px;
  background: rgba(104, 153, 82, 0.12);
  color: #4c6b3a;
  font-size: var(--text-sm);
  font-weight: 700;
}

.env-dep-restart-ok {
  font-weight: 900;
}

.env-dep-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: center;
  gap: 0.6rem;
  margin-top: 1.25rem;
}

.env-dep-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.45rem;
  min-height: 2.7rem;
  padding: 0 1.4rem;
  border-radius: 0.85rem;
  font-family: var(--font-ui);
  font-size: var(--text-md);
  font-weight: 820;
  transition: transform var(--transition-fast), box-shadow var(--transition-fast), border-color var(--transition-fast), background var(--transition-fast);
}

.env-dep-btn:hover:not(:disabled) {
  transform: translateY(-1px);
}

.env-dep-btn:disabled {
  cursor: not-allowed;
  opacity: 0.72;
}

.env-dep-btn-primary {
  border: 1px solid rgba(214, 139, 60, 0.34);
  background: linear-gradient(135deg, #d9a65b, #b98545);
  color: #fffaf5;
  box-shadow: 0 0.7rem 1.4rem rgba(184, 124, 62, 0.22);
}

.env-dep-btn-primary:hover:not(:disabled) {
  background: linear-gradient(135deg, #e0af69, #aa793c);
  color: #fffaf5;
}

.env-dep-btn-restart {
  border-color: rgba(104, 153, 82, 0.34);
  background: linear-gradient(135deg, #78a15e, #568044);
  box-shadow: 0 0.7rem 1.4rem rgba(86, 128, 68, 0.22);
}

.env-dep-btn-ghost {
  border: 1px solid rgba(154, 125, 88, 0.28);
  background: rgba(255, 253, 249, 0.9);
  color: var(--text-secondary);
  box-shadow: 0 0.45rem 1rem rgba(39, 31, 24, 0.06);
}

.env-dep-btn-ghost:hover:not(:disabled) {
  border-color: rgba(154, 125, 88, 0.42);
  background: rgba(255, 255, 255, 0.98);
  color: var(--text-heading);
}

.env-dep-btn-restart:hover:not(:disabled) {
  background: linear-gradient(135deg, #82ac68, #4c763c);
}

.env-dep-restart-icon {
  font-size: 17px;
  font-weight: 900;
}

@keyframes env-dep-spin {
  to { transform: rotate(360deg); }
}
</style>
