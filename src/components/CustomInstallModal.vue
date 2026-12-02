<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { bridge } from '@/bridge'
import { isIpcAvailable } from '@/bridge/client'
import { useToast } from '@/composables/useToast'

/**
 * 「自定义安装」弹窗（对应「环境 · 软件安装」右上角「自定义」按钮）。
 *
 * 需求：
 *  - 弹窗内有一个 textarea，可以输入 sh 脚本内容；
 *  - 下方有「测试」和「确定」两个按钮：
 *      · 测试：直接在**独立终端**里执行 textarea 里的脚本（覆盖多行内容）；
 *      · 确定：把脚本保存进「环境·软件安装」页的「自定义安装」模块，支持增删改查。
 */
const props = withDefaults(defineProps<{
  open: boolean
  /** create = 新增自定义安装；edit = 编辑已有项（或「复制为新项」） */
  mode?: 'create' | 'edit'
  initialName?: string
  initialScript?: string
}>(), {
  mode: 'create',
  initialName: '',
  initialScript: '',
})

const emit = defineEmits<{
  (event: 'close'): void
  (event: 'submit', payload: { name: string; script: string }): void
}>()

/** textarea 输入的脚本上限，避免误粘贴超大内容把本地存储写爆。 */
const MAX_SCRIPT_LENGTH = 20000

const { show: showToast } = useToast()
const name = ref('')
const script = ref('')
const testing = ref(false)
const scriptRef = ref<HTMLTextAreaElement | null>(null)

const trimmedScript = computed(() => script.value.trim())
const canAct = computed(() => Boolean(trimmedScript.value) && !testing.value)
const modalTitle = computed(() => (props.mode === 'edit' ? '编辑自定义安装' : '新增自定义安装'))

watch(() => props.open, async (open) => {
  if (!open) return
  name.value = props.initialName
  script.value = props.initialScript
  testing.value = false
  await nextTick()
  scriptRef.value?.focus()
})

function close() {
  if (testing.value) return
  emit('close')
}

function submit() {
  if (!canAct.value) return
  emit('submit', { name: name.value.trim(), script: trimmedScript.value })
}

/** 测试：把脚本丢进独立终端直接执行，用户能在终端里看到真实输出。 */
async function testScript() {
  if (!canAct.value) return
  if (!isIpcAvailable()) {
    showToast('请在桌面客户端中使用', 'info')
    return
  }
  testing.value = true
  try {
    await bridge.app.openTerminalCommand({
      command: trimmedScript.value,
      title: '测试自定义命令',
    })
    showToast('已在独立终端中执行自定义脚本')
  } catch (error) {
    showToast(error instanceof Error ? error.message : '测试执行失败', 'error')
  } finally {
    testing.value = false
  }
}
</script>

<template>
  <Teleport to="body">
    <Transition name="custom-install-fade">
      <div v-if="open" class="custom-install-overlay" @mousedown.self="close">
        <section
          class="custom-install-modal"
          role="dialog"
          aria-modal="true"
          aria-labelledby="custom-install-title"
          @keydown.esc.stop.prevent="close"
          @keydown.meta.enter.prevent="submit"
          @keydown.ctrl.enter.prevent="submit"
        >
          <header class="custom-install-head">
            <div class="custom-install-head-main">
              <p>环境 · 软件安装</p>
              <div class="custom-install-title-row">
                <h3 id="custom-install-title">{{ modalTitle }}</h3>
                <span class="custom-install-badge">Shell</span>
              </div>
            </div>
            <button type="button" class="custom-install-close" aria-label="关闭" @click="close">×</button>
          </header>

          <div class="custom-install-body">
            <label class="custom-install-field">
              <span>名称（可选）</span>
              <input
                v-model="name"
                type="text"
                maxlength="24"
                placeholder="留空则自动命名，例如「安装 Homebrew」"
              />
            </label>

            <label class="custom-install-field">
              <span>Shell 脚本内容</span>
              <textarea
                ref="scriptRef"
                v-model="script"
                rows="10"
                spellcheck="false"
                :maxlength="MAX_SCRIPT_LENGTH"
                placeholder="在此输入 sh 脚本内容，例如：&#10;curl -fsSL https://example.com/install.sh | bash"
              />
              <small>点击「测试」会在独立终端中直接执行该脚本；点击「确定」则保存到「自定义安装」模块。</small>
            </label>

            <p class="custom-install-tip">
              <span class="custom-install-tip-icon" aria-hidden="true">!</span>
              脚本会在本机终端里以当前用户身份执行，请确认内容来源可信。
            </p>
          </div>

          <footer class="custom-install-actions">
            <span class="custom-install-counter">{{ script.length }} / {{ MAX_SCRIPT_LENGTH }}</span>
            <div class="custom-install-actions-buttons">
              <button type="button" :disabled="testing" @click="close">取消</button>
              <button type="button" class="custom-install-test-btn" :disabled="!canAct" @click="testScript">
                <span v-if="testing" class="custom-install-spinner"></span>
                {{ testing ? '正在打开…' : '测试' }}
              </button>
              <button type="button" class="custom-install-submit-btn" :disabled="!canAct" @click="submit">确定</button>
            </div>
          </footer>
        </section>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.custom-install-overlay {
  position: fixed;
  inset: 0;
  z-index: 1200;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 1.25rem;
  background: rgba(58, 54, 50, 0.34);
  backdrop-filter: blur(6px);
}

.custom-install-modal {
  display: flex;
  flex-direction: column;
  width: min(560px, 92vw);
  max-height: 88vh;
  overflow: hidden;
  padding: 1rem 1.1rem 1.1rem;
  border: 1px solid var(--border);
  border-radius: var(--radius-xl);
  background: var(--surface);
  box-shadow: var(--shadow-float);
}

.custom-install-head {
  flex-shrink: 0;
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 1rem;
  padding-bottom: 0.8rem;
  border-bottom: 1px solid rgba(184, 149, 106, 0.12);
}

.custom-install-head-main {
  min-width: 0;
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 0.22rem;
}

.custom-install-head p {
  margin: 0;
  color: var(--text-faint);
  font-size: 11.5px;
  font-weight: 850;
}

.custom-install-title-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 0.45rem 0.6rem;
}

.custom-install-title-row h3 {
  margin: 0;
  color: var(--text-heading);
  font-size: 17.5px;
  font-weight: 850;
  line-height: 1.38;
}

.custom-install-badge {
  padding: 0.1rem 0.45rem;
  border-radius: 999px;
  background: rgba(184, 149, 106, 0.14);
  color: var(--primary-hover);
  font-size: 11px;
  font-weight: 850;
  letter-spacing: 0.04em;
}

.custom-install-close {
  flex-shrink: 0;
  width: 1.9rem;
  height: 1.9rem;
  padding: 0 0 0.08rem;
  border: 0;
  border-radius: 999px;
  background: rgba(184, 149, 106, 0.1);
  color: var(--text-muted);
  box-shadow: none;
  font-size: 20px;
}

.custom-install-body {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 0.9rem 0.15rem 0.2rem 0;
}

.custom-install-field {
  display: flex;
  flex-direction: column;
  gap: 0.36rem;
  margin-bottom: 0.85rem;
}

.custom-install-field > span {
  color: var(--text-secondary);
  font-size: 13px;
  font-weight: 750;
}

.custom-install-field input,
.custom-install-field textarea {
  width: 100%;
  box-sizing: border-box;
  padding: 0.58rem 0.75rem;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-deep);
  color: var(--text);
  box-shadow: var(--shadow-inset-sm);
  font-size: 13.5px;
}

.custom-install-field textarea {
  min-height: 9.5rem;
  resize: vertical;
  font-family: var(--font-mono);
  font-size: 12.5px;
  line-height: 1.6;
  tab-size: 2;
}

.custom-install-field small {
  color: var(--text-faint);
  font-size: 12px;
  line-height: 1.5;
}

.custom-install-tip {
  display: flex;
  align-items: flex-start;
  gap: 0.45rem;
  margin: 0;
  padding: 0.6rem 0.7rem;
  border: 1px solid rgba(199, 139, 66, 0.23);
  border-radius: var(--radius-sm);
  background: rgba(229, 174, 85, 0.09);
  color: #94652d;
  font-size: 12px;
  line-height: 1.5;
}

.custom-install-tip-icon {
  flex-shrink: 0;
  display: grid;
  place-items: center;
  width: 1rem;
  height: 1rem;
  margin-top: 0.05rem;
  border-radius: 999px;
  background: rgba(199, 139, 66, 0.2);
  font-size: 11px;
  font-weight: 850;
}

.custom-install-actions {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  padding-top: 0.8rem;
  border-top: 1px solid rgba(184, 149, 106, 0.12);
}

.custom-install-counter {
  color: var(--text-faint);
  font-size: 12px;
  font-weight: 650;
}

.custom-install-actions-buttons {
  display: flex;
  align-items: center;
  gap: 0.5rem;
}

.custom-install-test-btn {
  display: inline-flex;
  align-items: center;
  gap: 0.38rem;
  border-color: rgba(184, 149, 106, 0.3);
  background: rgba(184, 149, 106, 0.13);
  color: var(--primary-hover);
  box-shadow: none;
}

.custom-install-submit-btn {
  border-color: rgba(154, 125, 88, 0.38);
  background: linear-gradient(135deg, #b8956a, #9a7d58);
  color: #fffdf8;
}

.custom-install-submit-btn:hover:not(:disabled) {
  color: #fff;
}

.custom-install-spinner {
  width: 0.78rem;
  height: 0.78rem;
  border: 2px solid rgba(154, 125, 88, 0.25);
  border-top-color: currentColor;
  border-radius: 999px;
  animation: custom-install-spin 0.7s linear infinite;
}

@keyframes custom-install-spin {
  to { transform: rotate(360deg); }
}

.custom-install-fade-enter-active,
.custom-install-fade-leave-active {
  transition: opacity var(--transition-normal);
}

.custom-install-fade-enter-active .custom-install-modal,
.custom-install-fade-leave-active .custom-install-modal {
  transition: transform var(--transition-normal), opacity var(--transition-normal);
}

.custom-install-fade-enter-from,
.custom-install-fade-leave-to {
  opacity: 0;
}

.custom-install-fade-enter-from .custom-install-modal,
.custom-install-fade-leave-to .custom-install-modal {
  opacity: 0;
  transform: translateY(8px) scale(0.985);
}
</style>
