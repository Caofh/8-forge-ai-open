<script setup lang="ts">
/**
 * 「导出 html 页面文件」弹窗。
 *
 * 产物就是预览用的那份自包含 HTML（`buildPreviewHtml`），弹窗只做三件事：
 *  1. 选目录（系统目录选择框，由主进程弹，渲染层拿不到可靠路径）；
 *  2. 选文件名（扩展名固定 `.html`，不让用户改 —— 改了就得自己负责后缀）；
 *  3. 选是否压缩（默认不压缩：导出的东西应该是「所见即所得」，压不压是优化选项）。
 *
 * 文件名与目录都是**可编辑输入框**而不是只读展示：用户经常想直接敲一个目录，
 * 或者把文件名从「开发demo」改成「demo-线上」，每次都点两遍系统对话框太慢。
 * 「选择…」按钮只是辅助填值，两条路径写的是同一份状态。
 */
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { bridge } from '@/bridge'
import { isIpcAvailable } from '@/bridge/client'

const { t } = useI18n({ useScope: 'global' })

const props = defineProps<{
  /** 默认文件名主体（不带扩展名），一般就是页面名 */
  defaultName: string
  /** 页面就是空的（没有模块）时禁用导出，与预览保持同一套判断 */
  disabled?: boolean
  disabledHint?: string
  /**
   * 页面配了几条会真正加载的 script 外链。
   *
   * 大于 0 时弹窗的说明要改：产物不再是「断网也能看」的自包含文件，
   * 它要靠网络去拿那几个库。这个前提必须写在用户点确定的同一个界面上，
   * 否则他会在离线环境打开产物、发现一片空白，然后认为是导出坏了。
   */
  externalScriptCount?: number
  /**
   * 页面配了几条会真正插入的 CSS 外链。
   *
   * 与脚本那个分开传：两者的后果不同 —— 脚本挂了功能就没了（一片白），
   * 样式挂了只是难看（排版错乱）。合并成「有外链」一句话会说不清是哪种情况，
   * 而用户需要知道的恰恰是「我这页面到底能不能离线打开」。
   */
  externalStyleCount?: number
}>()

const emit = defineEmits<{
  close: []
  /** 回到「选择导出类型」那一步，让用户改主意时不用关两次弹窗 */
  back: []
  /** 用户点了确定：上层负责真正生成 HTML 并落盘 */
  confirm: [payload: { dir: string; fileName: string; compress: boolean }]
}>()

const dir = ref('')
const fileName = ref(sanitize(props.defaultName))
/** 默认不压缩 */
const compress = ref(false)
const picking = ref(false)
/** 上层在写文件时置 true，弹窗保持打开以便显示结果 */
const submitting = ref(false)
const error = ref('')

function sanitize(name: string): string {
  return (name || '')
    .replace(/[\\/:*?"<>|]/g, '')
    .replace(/\s+/g, '-')
    .trim()
    .slice(0, 60) || 'page'
}

const canConfirm = computed(
  () => !props.disabled && !submitting.value && fileName.value.trim().length > 0,
)

/** 目录为空时由主进程兜底到下载目录，所以这里不强制必填 */
const dirPlaceholder = computed(() => t('lowcode.exportPathPlaceholder'))

/** 配了外链时，产物的「自包含」是有前提的 —— 说明文字要跟着改 */
const hasExternalScripts = computed(() => (props.externalScriptCount ?? 0) > 0)
const hasExternalStyles = computed(() => (props.externalStyleCount ?? 0) > 0)
const dialogDesc = computed(() => {
  const scriptCount = props.externalScriptCount ?? 0
  const styleCount = props.externalStyleCount ?? 0
  /** 两种都有：必须分别点名，否则用户不知道「断网会少什么」 */
  if (hasExternalScripts.value && hasExternalStyles.value) {
    return t('lowcode.exportDialogDescWithBoth', { scripts: scriptCount, styles: styleCount })
  }
  if (hasExternalScripts.value) return t('lowcode.exportDialogDescWithScripts', { count: scriptCount })
  if (hasExternalStyles.value) return t('lowcode.exportDialogDescWithStyles', { count: styleCount })
  return t('lowcode.exportDialogDesc')
})

async function pickDir() {
  if (!isIpcAvailable()) {
    error.value = t('lowcode.exportNoIpc')
    return
  }
  picking.value = true
  error.value = ''
  try {
    const picked = await bridge.app.pickDirectory(dir.value.trim() || undefined)
    if (picked) dir.value = picked
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err)
  } finally {
    picking.value = false
  }
}

function confirm() {
  if (!canConfirm.value) return
  error.value = ''
  emit('confirm', {
    dir: dir.value.trim(),
    fileName: sanitize(fileName.value),
    compress: compress.value,
  })
}

/**
 * 让上层能拿到「写文件结果」的回填口。
 *
 * 没走 v-model：这份状态只在上层写盘那一刻才有值，弹窗自己不产生结果。
 */
function setSubmitting(value: boolean) {
  submitting.value = value
}

function setError(message: string) {
  error.value = message
  submitting.value = false
}

defineExpose({ setSubmitting, setError })

function onKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape' && !submitting.value) emit('close')
}

onMounted(() => window.addEventListener('keydown', onKeydown))
onBeforeUnmount(() => window.removeEventListener('keydown', onKeydown))
</script>

<template>
  <div class="lc-modal-mask" @click.self="!submitting && emit('close')">
    <div class="lc-modal" role="dialog" aria-modal="true">
      <header class="lc-modal-head">
        <div class="lc-modal-head-main">
          <button
            type="button"
            class="lc-modal-back"
            :title="t('lowcode.exportBackToTypes')"
            :disabled="submitting"
            @click="emit('back')"
          >
            ‹
          </button>
          <div>
            <h3>{{ t('lowcode.exportDialogTitle') }}</h3>
            <p>{{ dialogDesc }}</p>
          </div>
        </div>
        <button type="button" class="lc-modal-close" :disabled="submitting" @click="emit('close')">
          ×
        </button>
      </header>

      <div class="lc-modal-body">
        <label class="lc-modal-field">
          <span>{{ t('lowcode.exportPath') }}</span>
          <div class="lc-path-row">
            <input
              v-model="dir"
              type="text"
              :placeholder="dirPlaceholder"
              :disabled="submitting"
            />
            <button
              type="button"
              class="lc-path-btn"
              :disabled="submitting || picking"
              @click="pickDir"
            >
              {{ picking ? t('lowcode.exportPicking') : t('lowcode.exportPickDir') }}
            </button>
          </div>
        </label>

        <label class="lc-modal-field">
          <span>{{ t('lowcode.exportFileName') }}</span>
          <div class="lc-name-row">
            <input
              v-model="fileName"
              type="text"
              placeholder="page"
              :disabled="submitting"
              @keydown.enter.prevent="confirm"
            />
            <em class="lc-name-ext">.html</em>
          </div>
        </label>

        <div class="lc-modal-field">
          <span>{{ t('lowcode.exportCompress') }}</span>
          <div class="lc-radio-group">
            <label class="lc-radio">
              <input v-model="compress" type="radio" :value="false" :disabled="submitting" />
              <span>{{ t('lowcode.exportCompressNone') }}</span>
            </label>
            <label class="lc-radio">
              <input v-model="compress" type="radio" :value="true" :disabled="submitting" />
              <span>{{ t('lowcode.exportCompressOn') }}</span>
            </label>
          </div>
        </div>

        <p v-if="props.disabled && props.disabledHint" class="lc-modal-hint">
          {{ props.disabledHint }}
        </p>

        <p v-if="error" class="lc-modal-error">{{ error }}</p>
      </div>

      <footer class="lc-modal-foot">
        <button type="button" class="lc-modal-btn" :disabled="submitting" @click="emit('close')">
          {{ t('lowcode.exportCancel') }}
        </button>
        <button type="button" class="lc-modal-btn is-primary" :disabled="!canConfirm" @click="confirm">
          <span v-if="submitting" class="lc-spinner" aria-hidden="true" />
          {{ submitting ? t('lowcode.exporting') : t('lowcode.exportConfirm') }}
        </button>
      </footer>
    </div>
  </div>
</template>

<style scoped>
.lc-modal-mask {
  position: fixed;
  inset: 0;
  z-index: 3000;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 2rem;
  background: rgba(30, 26, 22, 0.4);
  backdrop-filter: blur(2px);
}

.lc-modal {
  display: flex;
  flex-direction: column;
  width: min(32rem, 100%);
  max-height: 82vh;
  border-radius: 16px;
  background: var(--surface-raised);
  box-shadow: 0 24px 60px rgba(0, 0, 0, 0.24);
  overflow: hidden;
}

.lc-modal-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 1rem;
  padding: 1rem 1.1rem 0.7rem;
  border-bottom: 1px solid var(--border);
}

/* 标题区左侧留一个「‹ 返回上一步（选类型）」的位置 */
.lc-modal-head-main {
  display: flex;
  align-items: flex-start;
  gap: 0.5rem;
  min-width: 0;
}

.lc-modal-back {
  flex: 0 0 auto;
  width: 1.5rem;
  height: 1.5rem;
  margin-top: 0.1rem;
  padding: 0;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--surface);
  box-shadow: none;
  color: var(--text-muted);
  font-size: 1rem;
  line-height: 1;
}

.lc-modal-back:hover:not(:disabled) {
  border-color: var(--primary);
  color: var(--primary-hover);
}

.lc-modal-back:disabled {
  opacity: 0.5;
}

.lc-modal-head h3 {
  margin: 0 0 0.2rem;
  font-size: var(--text-xl);
  font-weight: 700;
  color: var(--text-heading);
}

.lc-modal-head p {
  margin: 0;
  font-size: var(--text-sm);
  color: var(--text-muted);
  line-height: 1.55;
}

.lc-modal-close {
  flex: 0 0 auto;
  width: 1.6rem;
  height: 1.6rem;
  padding: 0;
  border: none;
  border-radius: 8px;
  background: transparent;
  box-shadow: none;
  color: var(--text-faint);
  font-size: 1.1rem;
  line-height: 1;
}

.lc-modal-close:hover:not(:disabled) {
  background: var(--danger-light);
  color: var(--danger);
}

.lc-modal-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 0.85rem 1.1rem;
  display: flex;
  flex-direction: column;
  gap: 0.65rem;
}

.lc-modal-field {
  display: flex;
  flex-direction: column;
  gap: 0.22rem;
  min-width: 0;
}

.lc-modal-field > span {
  font-size: var(--text-xs);
  font-weight: 650;
  color: var(--text-muted);
}

.lc-modal-field input[type='text'] {
  width: 100%;
  padding: 0.4rem 0.5rem;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--surface);
  font-size: var(--text-sm);
  color: var(--text);
}

.lc-path-row,
.lc-name-row {
  display: flex;
  align-items: center;
  gap: 0.4rem;
}

.lc-path-btn {
  flex: 0 0 auto;
  padding: 0.4rem 0.6rem;
  border: 1px solid var(--border-strong);
  border-radius: 8px;
  background: var(--surface-raised);
  box-shadow: none;
  font-size: var(--text-xs);
  font-weight: 650;
  color: var(--text-muted);
  white-space: nowrap;
}

.lc-path-btn:hover:not(:disabled) {
  border-color: var(--primary);
  color: var(--primary-hover);
}

.lc-name-ext {
  flex: 0 0 auto;
  font-style: normal;
  font-size: var(--text-xs);
  color: var(--text-faint);
}

.lc-radio-group {
  display: flex;
  flex-direction: column;
  gap: 0.3rem;
  padding-top: 0.1rem;
}

.lc-radio {
  display: flex;
  align-items: center;
  gap: 0.4rem;
  font-size: var(--text-sm);
  color: var(--text);
  cursor: pointer;
}

.lc-radio em {
  font-style: normal;
  color: var(--text-faint);
  font-size: var(--text-xs);
}

.lc-modal-hint {
  margin: 0;
  padding: 0.45rem 0.55rem;
  border-radius: 8px;
  background: rgba(184, 149, 106, 0.1);
  color: var(--text-muted);
  font-size: var(--text-xs);
  line-height: 1.55;
}

.lc-modal-error {
  margin: 0;
  padding: 0.45rem 0.55rem;
  border-radius: 8px;
  background: var(--danger-light);
  color: var(--danger);
  font-size: var(--text-sm);
}

.lc-modal-foot {
  display: flex;
  justify-content: flex-end;
  gap: 0.45rem;
  padding: 0.7rem 1.1rem 0.9rem;
  border-top: 1px solid var(--border);
}

.lc-modal-btn {
  display: inline-flex;
  align-items: center;
  gap: 0.3rem;
  padding: 0.4rem 0.9rem;
  border: 1px solid var(--border-strong);
  border-radius: 9px;
  background: var(--surface);
  box-shadow: none;
  font-size: var(--text-sm);
  font-weight: 650;
  color: var(--text-secondary);
}

.lc-modal-btn.is-primary {
  border-color: transparent;
  background: var(--primary);
  color: #fff;
}

.lc-modal-btn.is-primary:hover:not(:disabled) {
  background: var(--primary-hover);
}

.lc-modal-btn:disabled {
  opacity: 0.55;
}

.lc-spinner {
  width: 0.72rem;
  height: 0.72rem;
  border: 1.5px solid currentColor;
  border-top-color: transparent;
  border-radius: 50%;
  animation: lc-spin 0.7s linear infinite;
}

@keyframes lc-spin {
  to { transform: rotate(360deg); }
}
</style>
