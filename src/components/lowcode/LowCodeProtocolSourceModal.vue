<script setup lang="ts">
/**
 * 「编辑模块源代码」弹窗 —— 直接改一个**已存在**自定义模块的协议 JSON。
 *
 * 与「AI 生成新模块 → 手动增加」那页的编辑器是同一件事的两个时机：
 * 那边是「从零写一个」，这里是「改已经躺在模块库里、页面里可能已经用着的那一个」。
 * 因此两条硬约束：
 *
 *  1. **id 必须沿用原协议**：页面里模块实例存的是 `protocolId`，换了 id 就等于
 *     把这些实例全部指向一个不存在的协议（画布上会显示「模块协议不存在」）。
 *     `parseProtocolSource` 的 `{ id }` 参数专门用来锁住它。
 *  2. **允许改名 / 改分类 / 改图标，但 `builtin` 永远是 false**：内置模块只能由
 *     代码定义，落盘一份会让「代码改了、盘上还是旧的」变得难以察觉
 *     （主进程 `saveProtocol` 也会再拦一次，这里只是提前把按钮关掉）。
 *
 * 不做「另存为新模块」：那个需求用「手动增加」页签更直接，两个入口做同一件事
 * 只会让人犹豫该点哪个。
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { parseProtocolSource } from '@shared/lowcode/protocol'
import LowCodeCodeEditor from './LowCodeCodeEditor.vue'
import LowCodeBlockView from './LowCodeBlockView.vue'
import { createDefaultProps } from '@shared/lowcode/utils'
import { protocolAssistKey } from '@/utils/lowcode-assist-store'
import type { LowCodeProtocol } from '@shared/lowcode/types'

const props = defineProps<{
  /** 被编辑的模块协议 */
  protocol: LowCodeProtocol
}>()

const emit = defineEmits<{
  close: []
  /** 保存：带着「沿用原 id、版本 +1」的协议交给上层落库 */
  save: [protocol: LowCodeProtocol]
}>()

/**
 * 编辑器内容。
 *
 * 深拷贝一份再序列化：直接 `JSON.stringify(props.protocol)` 也行，但弹窗打开期间
 * 上层若因为别的原因刷新了 `protocols`，这里编辑到一半会被覆盖 —— 用 `watch`
 * 只在「换了一个模块」时重置，用户已经写了一半的内容不会被冲掉。
 */
function toSource(protocol: LowCodeProtocol) {
  return JSON.stringify(protocol, null, 2)
}

const source = ref(toSource(props.protocol))

/**
 * 「AI 助手」对话记录按**模块**存（协议 id）：同一个模块不管从哪个页面打开，
 * 历史都是同一条；一个模块同一时间只留一条，模块被删时整条清掉。
 */
const assistKey = computed(() => protocolAssistKey(props.protocol.id))

watch(
  () => props.protocol.id,
  () => {
    source.value = toSource(props.protocol)
  },
)

/**
 * 解析结果。
 *
 * 锁 id 与版本：`options.id` 保证不新建协议，`options.version` 由保存时计算，
 * 这里只做展示（「当前第 N 版」），不参与解析。
 */
const parsed = computed(() => parseProtocolSource(source.value, { id: props.protocol.id }))

const dirty = computed(() => source.value.trim() !== toSource(props.protocol).trim())

/** 预览：用改后的协议渲染，保存前就能看到样子变了没有 */
const previewProtocol = computed<LowCodeProtocol | null>(() =>
  parsed.value.ok ? parsed.value.protocol : null,
)

const previewValues = computed<Record<string, unknown>>(() => {
  const protocol = previewProtocol.value
  if (!protocol) return {}
  const values: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(createDefaultProps(protocol))) {
    values[key] = entry.kind === 'literal' ? entry.value : undefined
  }
  return values
})

/** 字段级差异摘要：让用户保存前知道「我这次动了什么」，而不是盲存 */
const diff = computed(() => {
  const next = previewProtocol.value
  if (!next) return null
  const prev = props.protocol
  const changed: string[] = []
  if (next.name !== prev.name) changed.push(`名称：${prev.name} → ${next.name}`)
  if (next.category !== prev.category) changed.push(`分类：${prev.category} → ${next.category}`)
  if (next.render.template !== prev.render.template) changed.push('模板有改动')
  const prevFields = countFields(prev)
  const nextFields = countFields(next)
  if (prevFields !== nextFields) changed.push(`属性数：${prevFields} → ${nextFields}`)
  if ((prev.description ?? '') !== (next.description ?? '')) changed.push('简介有改动')
  return changed
})

function countFields(protocol: LowCodeProtocol): number {
  return protocol.propsSchema.groups.reduce(
    (total, group) => total + Object.keys(group.fields).length,
    0,
  )
}

/**
 * 提示语里要展示的模板占位符写法。
 *
 * 不写成模板里的字面量 `{{props.xxx}}`：那会被 Vue 当成插值去求值
 * （`props` 在模板作用域里是 undefined，直接编译报错）。用字符串常量渲染，
 * 既能在页面上原样显示花括号，也不会被编译器解析。
 */
const propsPattern = '{{props.xxx}}'

function submit() {
  const state = parsed.value
  if (!state.ok) return
  emit('save', {
    ...state.protocol,
    id: props.protocol.id,
    // 版本号只增不减：用户想靠它判断「现在跑的是改过几版的那个」
    version: (props.protocol.version || 1) + 1,
    builtin: false,
  })
}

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
          <h3>编辑模块源代码</h3>
          <p>
            直接改这个模块的协议 JSON。保存后，页面里所有用到它的模块会立刻按新协议重绘；
            模块 id 与已填写的属性值都会保留。
          </p>
        </div>
        <button type="button" class="lc-modal-close" @click="emit('close')">×</button>
      </header>

      <div class="lc-modal-body">
        <div class="lc-src-meta">
          <code>{{ protocol.id }}</code>
          <span>第 {{ protocol.version || 1 }} 版</span>
          <em v-if="dirty">未保存</em>
        </div>

        <!-- live-update：输入即提交，下面的「本次改动 / 预览」才能跟着字走 -->
        <LowCodeCodeEditor
          v-model:value="source"
          language="json"
          :height="340"
          :expandable="true"
          :live-update="true"
          assist-surface="protocol"
          :assist-key="assistKey"
          label="模块 JSON 源码"
        />

        <p v-if="!parsed.ok" class="lc-modal-error">源码有问题：{{ parsed.error }}</p>

        <div v-if="diff" class="lc-src-diff">
          <span class="lc-src-diff-title">{{ diff.length ? '本次改动' : '与已保存内容一致' }}</span>
          <span v-for="item in diff" :key="item" class="lc-src-diff-item">{{ item }}</span>
        </div>

        <div class="lc-src-preview">
          <div class="lc-src-preview-head">
            <span>预览（按新源码渲染）</span>
          </div>
          <div class="lc-src-preview-stage">
            <LowCodeBlockView
              v-if="previewProtocol"
              :protocol="previewProtocol"
              :values="previewValues"
            />
            <span v-else class="lc-src-preview-empty">源码可解析后这里会显示模块长相</span>
          </div>
        </div>

        <p class="lc-src-tip">
          改字段名要谨慎：模板里的 <code>{{ propsPattern }}</code> 与页面里已填的值都按字段名对应。
          删掉一个字段不会报错，但那个属性面板控件会一起消失。
        </p>
      </div>

      <footer class="lc-modal-foot">
        <button type="button" class="lc-modal-btn" @click="emit('close')">取消</button>
        <button
          type="button"
          class="lc-modal-btn is-primary"
          :disabled="!parsed.ok || !dirty"
          @click="submit"
        >
          保存并生效
        </button>
      </footer>
    </div>
  </div>
</template>

<style scoped>
.lc-modal-mask {
  position: fixed;
  inset: 0;
  z-index: 3050;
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
  width: min(52rem, 100%);
  max-height: 86vh;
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
  line-height: 1.55;
  color: var(--text-muted);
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

.lc-src-meta {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  font-size: 10px;
  color: var(--text-faint);
}

.lc-src-meta code {
  font-family: var(--font-mono, monospace);
  font-size: 10px;
  color: var(--text-muted);
}

.lc-src-meta em {
  font-style: normal;
  padding: 0 0.3rem;
  border-radius: 4px;
  background: var(--warning-light, rgba(184, 149, 106, 0.16));
  color: var(--primary-hover);
  font-weight: 650;
}

.lc-src-diff {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.35rem;
  padding: 0.35rem 0.5rem;
  border-radius: 8px;
  background: var(--bg-base);
  font-size: 10.5px;
  color: var(--text-muted);
}

.lc-src-diff-title {
  font-weight: 650;
  color: var(--text-secondary);
}

.lc-src-diff-item {
  padding: 0.02rem 0.35rem;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: var(--surface);
}

.lc-src-preview {
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--surface);
  overflow: hidden;
}

.lc-src-preview-head {
  padding: 0.35rem 0.6rem;
  border-bottom: 1px dashed var(--border);
  font-size: 10px;
  color: var(--text-faint);
}

.lc-src-preview-stage {
  min-height: 4.5rem;
  padding: 0.6rem;
  background-color: var(--bg-base);
}

.lc-src-preview-empty {
  display: block;
  padding: 0.6rem 0;
  text-align: center;
  font-size: 10.5px;
  color: var(--text-faint);
}

.lc-src-tip {
  margin: 0;
  font-size: 10px;
  line-height: 1.6;
  color: var(--text-faint);
}

.lc-src-tip code {
  font-family: var(--font-mono, monospace);
  color: var(--text-muted);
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
</style>
