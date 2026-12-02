<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { bridge } from '@/bridge'
import { isIpcAvailable } from '@/bridge/client'
import type { LowCodeComponentExportRequest, LowCodeComponentExportTarget, LowCodePage, LowCodeReferenceProject } from '@shared/lowcode/types'
import { buildLogicInventory } from '@shared/lowcode/logic-inventory'

const props = defineProps<{ framework: LowCodeComponentExportTarget; page: LowCodePage; renderedHtml?: string }>()
const emit = defineEmits<{ close: []; back: []; success: [message: string] }>()
const { t } = useI18n({ useScope: 'global' })
const projectRoot = ref('')
const project = ref<LowCodeReferenceProject | null>(null)
const prompt = ref('')
const loading = ref(false)
const picking = ref(false)
const submitting = ref(false)
const error = ref('')
/** 当前是第几次尝试（1 起）；>1 时按钮与提示都显示「重试中」。 */
const attempt = ref(0)
/** 关窗 / 返回时置位，正在跑的自动重试据此停下，避免弹窗关掉后还在写文件。 */
let cancelled = false

/**
 * 「其他技术栈」（auto）：不预设框架，由模型先分析参考项目再按结论生成。
 *
 * 与 vue / react 的差别只在三点，其余输入（参考项目、提示词、逻辑清单）完全一致：
 *  1. 不校验参考项目技术栈（本来就没有预期），选了任何项目都能继续；
 *  2. 弹窗多一段说明，告诉用户「会先分析参考项目的技术栈」；
 *  3. 确定时把 `framework: 'auto'` 交给主进程，由提示词要求模型先给 stack 结论。
 */
const isAuto = computed(() => props.framework === 'auto')

const frameworkLabel = computed(() => {
  if (props.framework === 'auto') return t('lowcode.exportOtherStackLabel')
  return props.framework === 'vue' ? 'Vue' : 'React'
})
/** 参考项目技术栈是否与目标冲突；auto 永远不冲突。 */
const mismatch = computed(() => Boolean(
  project.value && !isAuto.value && project.value.framework !== props.framework,
))
const canConfirm = computed(() => Boolean(project.value && !mismatch.value && !submitting.value))

/**
 * 这次导出会被逐项校验的 JS 逻辑条目。
 *
 * 只用来在弹窗里显示「已识别 N 项逻辑」，让用户知道「不要遗漏 JS 逻辑」不是
 * 提示词里的一句口号 —— 主进程会按这份清单硬校验。清单为空时不说这句话，
 * 免得纯静态页面也显示「逐项校验」而让人以为漏了东西。
 */
const logicSummary = computed(() => {
  const inventory = buildLogicInventory(props.page)
  if (!inventory.hasLogic) return null
  const counts = {
    events: inventory.units.filter((unit) => unit.kind === 'event').length,
    init: inventory.units.filter((unit) => unit.kind === 'page-init' || unit.kind === 'block-init').length,
    api: inventory.units.filter((unit) => unit.kind === 'data-source').length,
  }
  return { total: inventory.units.length, ...counts }
})

/**
 * 导出失败最多自动重跑几次。
 *
 * 主进程内部已经对「模型输出被截断 / JSON 不闭合 / 网关抖动」做过 4 次自愈，
 * 能走到这里的通常是整体链路抖动（网关 5xx、连接被重置、落盘时文件被占用）。
 * 这类失败原样重跑一次往往就过了，所以这里再包一层，用户不用自己再点一遍确定。
 */
const EXPORT_MAX_ATTEMPTS = 3
/** 两次自动重试之间的等待：稍微拉开一点，避开网关短暂限流窗口。 */
const RETRY_DELAY_MS = 1500
/**
 * 自动重试的总时长上限。
 *
 * 一次成功的导出本来就要一两分钟（模型要把组件和路由都写完），所以重试不能
 * 无限续着来：最坏情况「主进程 4 次内部自愈 × 外层 3 轮」会让用户盯着一个
 * 转圈的弹窗等二十分钟。超过这个时长就不再发起新一轮（当前这轮会跑完并给出
 * 真实原因），让用户决定是改提示词重来、还是换个模型。
 */
const EXPORT_TOTAL_BUDGET_MS = 8 * 60 * 1000

const submitLabel = computed(() => {
  if (!submitting.value) return t('lowcode.exportConfirm')
  return attempt.value > 1
    ? t('lowcode.componentExportRetrying', { attempt: attempt.value, total: EXPORT_MAX_ATTEMPTS })
    : t('lowcode.componentExporting')
})

/**
 * 这类错误重跑也没用，直接停手：技术栈不匹配、没有 IPC、浏览器模式。
 * 其余（模型侧 / 网络侧 / 落盘侧）一律当可重试。
 */
function isFatalError(message: string): boolean {
  const text = message.toLowerCase()
  return text.includes('技术栈')
    || text.includes('framework')
    || text.includes('ipc')
    || text.includes('浏览器模式')
}

function close() {
  cancelled = true
  emit('close')
}

function back() {
  cancelled = true
  emit('back')
}

async function pickProject() {
  if (!isIpcAvailable()) { error.value = t('lowcode.exportNoIpc'); return }
  picking.value = true; error.value = ''
  try {
    const picked = await bridge.app.pickDirectory(projectRoot.value || undefined)
    if (!picked) return
    projectRoot.value = picked
    loading.value = true
    project.value = await bridge.lowcode.inspectReferenceProject(picked)
    // auto 不比对技术栈：参考项目是 Angular / Svelte / 原生也允许继续（见 isAuto 注释）
    if (!isAuto.value && project.value.framework !== props.framework) error.value = t('lowcode.componentExportMismatch')
  } catch (e) { project.value = null; error.value = e instanceof Error ? e.message : String(e) } finally { loading.value = false; picking.value = false }
}

async function confirm() {
  if (!canConfirm.value) return
  cancelled = false
  submitting.value = true; error.value = ''
  const request: LowCodeComponentExportRequest = {
    framework: props.framework,
    projectRoot: projectRoot.value,
    prompt: prompt.value.trim(),
    // props.page 可能是由父组件传入的 Vue reactive Proxy。Electron IPC 使用
    // structured clone 传参，不能直接克隆 Proxy（会抛出 “An object could not
    // be cloned.”），因此在跨进程前固定成只包含 JSON 数据的普通对象。
    page: JSON.parse(JSON.stringify(props.page)) as LowCodePage,
    renderedHtml: props.renderedHtml,
  }
  let lastMessage = ''
  const startedAt = Date.now()
  try {
    for (let round = 1; round <= EXPORT_MAX_ATTEMPTS; round += 1) {
      if (cancelled) return
      attempt.value = round
      try {
        const result = await bridge.lowcode.exportComponent(request)
        if (result.ok) {
          /**
           * auto 模式把技术栈结论一起报给用户：
           * 「按什么技术栈生成的」是这个模式唯一多出来的信息，用户需要看到它才
           * 能判断注入结果是否符合预期（尤其参考项目是 Angular / Svelte 时）。
           */
          emit('success', isAuto.value
            ? t('lowcode.componentExportSuccessAuto', {
              project: result.projectName ?? project.value?.name ?? '',
              files: (result.files ?? []).join('、'),
              stack: result.stack || t('lowcode.componentExportStackUnknown'),
            })
            : t('lowcode.componentExportSuccess', {
              project: result.projectName ?? project.value?.name ?? '',
              files: (result.files ?? []).join('、'),
            }))
          return
        }
        lastMessage = result.error ?? t('lowcode.componentExportFailed', { error: '未知错误' })
      } catch (e) {
        lastMessage = t('lowcode.componentExportFailed', { error: e instanceof Error ? e.message : String(e) })
      }
      if (cancelled) return
      const exhausted = Date.now() - startedAt > EXPORT_TOTAL_BUDGET_MS
      // 还能再试时先把上轮原因显示出来，让用户看得见系统在自己重跑。
      if (round < EXPORT_MAX_ATTEMPTS && !exhausted && !isFatalError(lastMessage)) {
        error.value = t('lowcode.componentExportRetryingHint', {
          message: lastMessage,
          attempt: round + 1,
          total: EXPORT_MAX_ATTEMPTS,
        })
        await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS))
        continue
      }
      break
    }
    error.value = lastMessage
  } finally {
    submitting.value = false
    attempt.value = 0
  }
}
</script>

<template>
  <div class="lc-modal-mask" @click.self="!submitting && close()">
    <div class="lc-modal lc-component-export-modal" role="dialog" aria-modal="true">
      <header class="lc-modal-head">
        <div class="lc-modal-head-main">
          <button type="button" class="lc-modal-back" :title="t('lowcode.exportBackToTypes')" :disabled="submitting" @click="back">‹</button>
          <div><h3>{{ isAuto ? t('lowcode.componentExportTitleAuto') : t('lowcode.componentExportTitle', { framework: frameworkLabel }) }}</h3><p>{{ t('lowcode.componentExportHint') }}</p></div>
        </div>
        <button type="button" class="lc-modal-close" :disabled="submitting" @click="close">×</button>
      </header>
      <div class="lc-modal-body">
        <label class="lc-modal-field"><span>{{ t('lowcode.componentExportProjectPath') }}</span>
          <div class="lc-project-picker">
            <input v-model="projectRoot" readonly type="text" :title="projectRoot" :placeholder="t('lowcode.componentExportProjectPathPlaceholder')" :disabled="submitting" class="lc-component-select" />
            <button type="button" class="lc-path-btn" :disabled="picking || submitting" @click="pickProject">{{ picking ? t('lowcode.componentExportPicking') : t('lowcode.componentExportPickDir') }}</button>
          </div>
        </label>
        <p v-if="project && !loading" class="lc-component-tech" :class="{ 'is-error': mismatch }">
          {{ t('lowcode.componentExportTech', { stack: project.frameworkLabel }) }}<span v-if="mismatch"> · {{ t('lowcode.componentExportMismatch') }}</span>
        </p>
        <!-- auto：技术栈由参考项目决定，先说清楚「确定后会先分析参考项目」 -->
        <p v-if="isAuto" class="lc-modal-hint">{{ t('lowcode.componentExportAutoHint') }}</p>
        <label class="lc-modal-field"><span>{{ t('lowcode.componentExportPrompt') }}</span>
          <textarea v-model="prompt" :disabled="submitting" :placeholder="t('lowcode.componentExportPromptPlaceholder')" rows="4" class="lc-component-prompt" />
        </label>
        <p v-if="logicSummary" class="lc-logic-summary">
          {{ t('lowcode.componentExportLogicSummary', {
            total: logicSummary.total,
            events: logicSummary.events,
            init: logicSummary.init,
            api: logicSummary.api,
          }) }}
        </p>
        <p v-if="error" class="lc-modal-error" :class="{ 'is-retrying': submitting }">{{ error }}</p>
      </div>
      <footer class="lc-modal-foot">
        <button type="button" class="lc-modal-btn" :disabled="submitting" @click="close">{{ t('lowcode.exportCancel') }}</button>
        <button type="button" class="lc-modal-btn is-primary" :disabled="!canConfirm" @click="confirm"><span v-if="submitting" class="lc-spinner" aria-hidden="true" />{{ submitLabel }}</button>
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
  width: min(38rem, 100%);
  max-height: 82vh;
  border-radius: 16px;
  background: var(--surface-raised);
  box-shadow: 0 24px 60px rgba(0, 0, 0, 0.24);
  overflow: hidden;
}
.lc-modal-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 1rem; padding: 1rem 1.1rem 0.7rem; border-bottom: 1px solid var(--border); }
.lc-modal-head-main { display: flex; align-items: flex-start; gap: .5rem; min-width: 0; }
.lc-modal-back { flex: 0 0 auto; width: 1.5rem; height: 1.5rem; margin-top: .1rem; padding: 0; border: 1px solid var(--border); border-radius: 8px; background: var(--surface); box-shadow: none; color: var(--text-muted); font-size: 1rem; line-height: 1; }
.lc-modal-back:hover:not(:disabled) { border-color: var(--primary); color: var(--primary-hover); }
.lc-modal-back:disabled { opacity: .5; }
.lc-modal-head h3 { margin: 0 0 .2rem; font-size: var(--text-xl); font-weight: 700; color: var(--text-heading); }
.lc-modal-head p { margin: 0; font-size: var(--text-sm); color: var(--text-muted); line-height: 1.55; }
.lc-modal-close { flex: 0 0 auto; width: 1.6rem; height: 1.6rem; padding: 0; border: 0; border-radius: 8px; background: transparent; box-shadow: none; color: var(--text-faint); font-size: 1.1rem; line-height: 1; }
.lc-modal-close:hover:not(:disabled) { background: var(--danger-light); color: var(--danger); }
.lc-modal-body { flex: 1; min-height: 0; overflow-y: auto; padding: .85rem 1.1rem; display: flex; flex-direction: column; gap: .65rem; }
.lc-modal-field { display: flex; flex-direction: column; gap: .22rem; min-width: 0; }
.lc-modal-field > span { font-size: var(--text-xs); font-weight: 650; color: var(--text-muted); }
.lc-modal-hint { margin: 0; padding: .45rem .55rem; border-radius: 8px; background: rgba(184, 149, 106, .1); color: var(--text-muted); font-size: var(--text-xs); line-height: 1.55; }
.lc-modal-error { margin: 0; padding: .45rem .55rem; border-radius: 8px; background: var(--danger-light); color: var(--danger); font-size: var(--text-sm); line-height: 1.55; }
/* 自动重试中：同一块区域改成「进行中」的语气，用户不会以为已经彻底失败。 */
.lc-modal-error.is-retrying { background: rgba(184, 149, 106, .12); color: var(--text-secondary); }
.lc-modal-foot { display: flex; justify-content: flex-end; gap: .45rem; padding: .7rem 1.1rem .9rem; border-top: 1px solid var(--border); }
.lc-modal-btn { display: inline-flex; align-items: center; gap: .3rem; padding: .4rem .9rem; border: 1px solid var(--border-strong); border-radius: 9px; background: var(--surface); box-shadow: none; font-size: var(--text-sm); font-weight: 650; color: var(--text-secondary); }
.lc-modal-btn.is-primary { border-color: transparent; background: var(--primary); color: #fff; }
.lc-modal-btn.is-primary:hover:not(:disabled) { background: var(--primary-hover); }
.lc-modal-btn:disabled { opacity: .55; }
.lc-component-export-modal { width: min(38rem, 100%); }
.lc-project-picker { display: flex; align-items: center; gap: .45rem; }
.lc-component-select, .lc-component-prompt { width: 100%; border: 1px solid var(--border); border-radius: 8px; background: var(--surface); color: var(--text); font: inherit; padding: .5rem .6rem; }
.lc-path-btn { flex: 0 0 auto; padding: .5rem .7rem; border: 1px solid var(--border-strong); border-radius: 8px; background: var(--surface-raised); color: var(--text-secondary); font-size: var(--text-xs); font-weight: 650; white-space: nowrap; }
.lc-path-btn:hover:not(:disabled) { border-color: var(--primary); color: var(--primary-hover); }
.lc-component-prompt { resize: vertical; line-height: 1.5; }
.lc-component-tech { margin: 0; color: var(--text-muted); font-size: var(--text-xs); }
.lc-component-tech.is-error { color: var(--danger); }
/* 逻辑清单摘要：中性底色，与下方红色错误区区分开，避免看起来像警告。 */
.lc-logic-summary { margin: 0; padding: .45rem .55rem; border-radius: 8px; background: rgba(184, 149, 106, .1); color: var(--text-secondary); font-size: var(--text-xs); line-height: 1.55; }
</style>
