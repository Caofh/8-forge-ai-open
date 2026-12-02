<script setup lang="ts">
/**
 * 「导出」第一步：选导出类型。
 *
 * 之前工具栏上是三个并排的按钮（导出 / 导出 Vue 组件 / 导出 React 组件），
 * 占掉一大截横向空间，而且把一个「动作」拆成了三个平级入口。
 * 现在收成一个「导出」按钮，点开先在这里挑类型，再进入各自的详细弹窗：
 *  - html → LowCodeExportModal（路径 / 文件名 / 压缩）
 *  - vue / react / auto → LowCodeComponentExportModal（参考项目 / 提示词）
 *    auto 是「其他技术栈」：弹窗条件与 vue / react 完全一致，只是不预设框架，
 *    确定后由模型先分析参考项目的技术栈再按它生成。
 *
 * 这里只负责「选哪一类」，不碰任何参数，所以它没有输入框、没有确定按钮：
 * 点哪一行就直接进入下一步，少一次「选完再点确定」。
 */
import { onBeforeUnmount, onMounted } from 'vue'
import { useI18n } from 'vue-i18n'
import type { LowCodeExportType } from '@shared/lowcode/types'

defineProps<{
  /** 页面名，放在副标题里让用户确认导的是哪一页 */
  pageName?: string
  /** 模块数量，同样只为了「确认导的是这一页」 */
  blockCount?: number
}>()

const emit = defineEmits<{
  close: []
  select: [kind: LowCodeExportType]
}>()

const { t } = useI18n({ useScope: 'global' })

function onKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape') emit('close')
}

onMounted(() => window.addEventListener('keydown', onKeydown))
onBeforeUnmount(() => window.removeEventListener('keydown', onKeydown))
</script>

<template>
  <div class="lc-modal-mask" @click.self="emit('close')">
    <div class="lc-modal" role="dialog" aria-modal="true">
      <header class="lc-modal-head">
        <div>
          <h3>{{ t('lowcode.exportTypeTitle') }}</h3>
          <p>
            {{ t('lowcode.exportTypeDesc') }}
            <span v-if="pageName" class="lc-export-type-page">· {{ pageName }}<template v-if="blockCount"> · {{ t('lowcode.inspectorScopePageMeta', { count: blockCount }) }}</template></span>
          </p>
        </div>
        <button type="button" class="lc-modal-close" @click="emit('close')">×</button>
      </header>

      <div class="lc-modal-body">
        <button type="button" class="lc-export-option" @click="emit('select', 'html')">
          <span class="lc-export-option-icon" aria-hidden="true">
            <svg viewBox="0 0 20 20" width="16" height="16">
              <path
                d="M7.4 5.6 3.8 10l3.6 4.4M12.6 5.6 16.2 10l-3.6 4.4"
                fill="none"
                stroke="currentColor"
                stroke-width="1.4"
                stroke-linecap="round"
                stroke-linejoin="round"
              />
            </svg>
          </span>
          <span class="lc-export-option-text">
            <strong>{{ t('lowcode.exportTypeHtml') }}</strong>
            <em>{{ t('lowcode.exportTypeHtmlDesc') }}</em>
          </span>
          <span class="lc-export-option-arrow" aria-hidden="true">›</span>
        </button>

        <button type="button" class="lc-export-option" @click="emit('select', 'vue')">
          <span class="lc-export-option-icon" aria-hidden="true">
            <svg viewBox="0 0 20 20" width="16" height="16">
              <path
                d="M2.6 4.4h3.2L10 11l4.2-6.6h3.2L10 16.4Z"
                fill="none"
                stroke="currentColor"
                stroke-width="1.3"
                stroke-linejoin="round"
              />
            </svg>
          </span>
          <span class="lc-export-option-text">
            <strong>{{ t('lowcode.exportVueComponent') }}</strong>
            <em>{{ t('lowcode.exportTypeVueDesc') }}</em>
          </span>
          <span class="lc-export-option-arrow" aria-hidden="true">›</span>
        </button>

        <button type="button" class="lc-export-option" @click="emit('select', 'react')">
          <span class="lc-export-option-icon" aria-hidden="true">
            <svg viewBox="0 0 20 20" width="16" height="16">
              <circle cx="10" cy="10" r="1.6" fill="currentColor" />
              <ellipse cx="10" cy="10" rx="7.4" ry="3" fill="none" stroke="currentColor" stroke-width="1.2" />
              <ellipse cx="10" cy="10" rx="7.4" ry="3" fill="none" stroke="currentColor" stroke-width="1.2" transform="rotate(60 10 10)" />
              <ellipse cx="10" cy="10" rx="7.4" ry="3" fill="none" stroke="currentColor" stroke-width="1.2" transform="rotate(120 10 10)" />
            </svg>
          </span>
          <span class="lc-export-option-text">
            <strong>{{ t('lowcode.exportReactComponent') }}</strong>
            <em>{{ t('lowcode.exportTypeReactDesc') }}</em>
          </span>
          <span class="lc-export-option-arrow" aria-hidden="true">›</span>
        </button>

        <!-- 其他技术栈：不预设框架，先分析参考项目再按它生成（见 component-prompt.ts 的 stackAnalysisRule） -->
        <button type="button" class="lc-export-option" @click="emit('select', 'auto')">
          <span class="lc-export-option-icon" aria-hidden="true">
            <svg viewBox="0 0 20 20" width="16" height="16">
              <path
                d="M10 2.8v14.4M2.8 10h14.4M4.9 4.9l10.2 10.2M15.1 4.9 4.9 15.1"
                fill="none"
                stroke="currentColor"
                stroke-width="1.2"
                stroke-linecap="round"
              />
              <circle cx="10" cy="10" r="2.4" fill="none" stroke="currentColor" stroke-width="1.2" />
            </svg>
          </span>
          <span class="lc-export-option-text">
            <strong>{{ t('lowcode.exportOtherStackComponent') }}</strong>
            <em>{{ t('lowcode.exportTypeOtherDesc') }}</em>
          </span>
          <span class="lc-export-option-arrow" aria-hidden="true">›</span>
        </button>
      </div>

      <footer class="lc-modal-foot">
        <button type="button" class="lc-modal-btn" @click="emit('close')">
          {{ t('lowcode.exportCancel') }}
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
  width: min(28rem, 100%);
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

.lc-export-type-page {
  color: var(--text-faint);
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

.lc-modal-close:hover {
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
  gap: 0.5rem;
}

/**
 * 一整行都可以点，视觉上是一张「卡片」而不是一个按钮：
 * 左边图标定调（html / vue / react / auto），右边说明「拿到手是什么」。
 */
.lc-export-option {
  display: flex;
  align-items: center;
  gap: 0.7rem;
  width: 100%;
  padding: 0.62rem 0.7rem;
  border: 1px solid var(--border);
  border-radius: 12px;
  background: var(--surface);
  box-shadow: none;
  text-align: left;
  cursor: pointer;
  transition:
    border-color var(--transition-fast),
    background var(--transition-fast),
    transform var(--transition-fast);
}

.lc-export-option:hover {
  border-color: var(--primary);
  background: var(--primary-light);
  transform: translateX(2px);
}

.lc-export-option:focus-visible {
  outline: none;
  border-color: var(--primary);
  box-shadow: 0 0 0 3px var(--primary-ring);
}

.lc-export-option-icon {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 1.9rem;
  height: 1.9rem;
  border-radius: 9px;
  background: var(--primary-light);
  color: var(--primary-hover);
}

.lc-export-option:hover .lc-export-option-icon {
  background: var(--surface-raised);
}

.lc-export-option-text {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 0.1rem;
}

.lc-export-option-text strong {
  font-size: var(--text-sm);
  font-weight: 650;
  color: var(--text-heading);
}

.lc-export-option-text em {
  font-style: normal;
  font-size: var(--text-xs);
  color: var(--text-muted);
  line-height: 1.45;
}

.lc-export-option-arrow {
  flex: 0 0 auto;
  color: var(--text-faint);
  font-size: 1rem;
  line-height: 1;
}

.lc-export-option:hover .lc-export-option-arrow {
  color: var(--primary-hover);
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
</style>
