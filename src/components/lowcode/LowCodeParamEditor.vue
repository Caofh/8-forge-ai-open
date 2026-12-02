<script setup lang="ts">
/**
 * 参数表编辑器：一行一个 `key / value`。
 *
 * 三处都用它，保证「接口默认参数 / 试跑参数 / 模块调用参数」长得一样、
 * 用起来一样（用户只需要学一次）：
 *  1. 数据源卡片上的「默认参数」「试跑参数」；
 *  2. 模块绑定上的「本次调用参数」。
 *
 * 刻意用「加一行 / 删一行」而不是一个 JSON 输入框：参数是**有序**的键值对，
 * 用户在浏览器 DevTools 里看到什么就能照着填什么；JSON 里多一个逗号就整段失效，
 * 而这里最坏情况只是某一行没生效。
 */
import { computed } from 'vue'
import type { LowCodeRequestParam } from '@shared/lowcode/types'

const props = defineProps<{
  modelValue?: LowCodeRequestParam[]
  /** 空状态提示（各处语义不同：默认参数 / 试跑参数 / 覆盖参数） */
  placeholder?: string
  /** 是否显示「值支持 {{变量}} 插值」的提示 */
  hint?: boolean
  /**
   * 当前是否处在「某个模块」的上下文里。
   *
   * 只有模块绑定的参数才有 `{{@变量}}` 这一档（本模块命名空间）：
   * 接口默认参数 / 试跑参数都是页面级的，那里写 `{{@x}}` 只会取到空串 ——
   * 与其让人照着写错，不如不显示。
   */
  blockScope?: boolean
  /**
   * 本模块可用的变量名（属性上配的 + `ctx.var()` 写的）。
   *
   * 列出来是因为 `{{@name}}` 里的 name 是用户自己起的，抄错一个字符就静默取到
   * 空串，界面与日志都不报错。有了清单才能对着点。
   */
  blockVarNames?: string[]
}>()

const emit = defineEmits<{
  'update:modelValue': [value: LowCodeRequestParam[]]
}>()

const rows = computed<LowCodeRequestParam[]>(() => props.modelValue ?? [])

/**
 * 提示里要显示的字面量 `{{变量}}`。
 * 绝不能直接写进模板：Vue 的插值扫描找的是第一个 `}}`，会把 `'{{变量}}'`
 * 截成 `'{{变量`，直接报 Unterminated string constant。
 * 放在这里当普通字符串，模板里只做一次 `{{ varHint }}` 插值。
 */
const varHint = '{{变量}}'
const blockVarHint = '{{@变量}}'

/** 真有变量才显示清单 —— 空清单只会让提示区变成一句废话 */
const varNames = computed(() => {
  if (!props.blockScope) return []
  const seen = new Set<string>()
  return (props.blockVarNames ?? []).filter((name) => {
    const key = String(name ?? '').trim()
    if (!key || seen.has(key)) return false
    seen.add(key)
    return true
  })
})

function commit(next: LowCodeRequestParam[]) {
  emit('update:modelValue', next)
}

function updateRow(index: number, patch: Partial<LowCodeRequestParam>) {
  commit(rows.value.map((row, i) => (i === index ? { ...row, ...patch } : row)))
}

function addRow() {
  commit([...rows.value, { key: '', value: '' }])
}

function removeRow(index: number) {
  commit(rows.value.filter((_, i) => i !== index))
}
</script>

<template>
  <div class="lc-param-editor">
    <div v-if="!rows.length" class="lc-param-empty">{{ placeholder || '还没有参数' }}</div>
    <div v-for="(row, index) in rows" :key="index" class="lc-param-row">
      <input
        class="lc-param-key"
        type="text"
        spellcheck="false"
        placeholder="参数名"
        :value="row.key"
        @input="updateRow(index, { key: ($event.target as HTMLInputElement).value })"
      />
      <input
        class="lc-param-value"
        type="text"
        spellcheck="false"
        :placeholder="blockScope ? '值，可用 @ 取本模块变量' : '值'"
        :value="row.value"
        @input="updateRow(index, { value: ($event.target as HTMLInputElement).value })"
      />
      <button
        type="button"
        class="lc-param-remove"
        title="删除这一行"
        @click="removeRow(index)"
      >×</button>
    </div>
    <div class="lc-param-actions">
      <button type="button" class="lc-mini-action" @click="addRow">+ 参数</button>
      <span v-if="hint" class="lc-param-hint">
        基座 <code>{{ varHint }}</code><template v-if="blockScope">，本模块 <code>{{ blockVarHint }}</code></template>
      </span>
    </div>
    <!--
      本模块变量清单。
      单独一行而不是塞进上面那句提示：变量名一多，混在一行里会把「+ 参数」按钮
      挤到看不见（右栏很窄）。
    -->
    <div v-if="varNames.length" class="lc-param-vars">
      <span class="lc-param-vars-label">本模块变量</span>
      <code v-for="name in varNames" :key="name">{{ name }}</code>
    </div>
  </div>
</template>

<style scoped>
.lc-param-editor {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.lc-param-empty {
  font-size: 11px;
  color: var(--text-tertiary, #9a9187);
  padding: 2px 0;
}

.lc-param-row {
  display: grid;
  grid-template-columns: minmax(0, 0.8fr) minmax(0, 1.2fr) auto;
  gap: 4px;
  align-items: center;
}

.lc-param-row input {
  min-width: 0;
  font-size: 12px;
  padding: 4px 6px;
  border: 1px solid var(--border-subtle, rgba(0, 0, 0, 0.12));
  border-radius: 6px;
  background: var(--bg-base, #fff);
  color: inherit;
}

.lc-param-remove {
  border: none;
  background: transparent;
  color: var(--text-tertiary, #9a9187);
  font-size: 14px;
  line-height: 1;
  cursor: pointer;
  padding: 2px 4px;
}

.lc-param-remove:hover {
  color: #c0392b;
}

.lc-param-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 2px;
}

.lc-param-hint {
  font-size: 10.5px;
  color: var(--text-tertiary, #9a9187);
}

.lc-param-hint code {
  font-size: 10.5px;
}

.lc-param-vars {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
  margin-top: 2px;
}

.lc-param-vars-label {
  font-size: 10.5px;
  color: var(--text-tertiary, #9a9187);
}

.lc-param-vars code {
  font-size: 10.5px;
  padding: 0 4px;
  border-radius: 4px;
  background: var(--bg-subtle, rgba(0, 0, 0, 0.04));
  border-bottom: 1px dashed var(--border-subtle, rgba(0, 0, 0, 0.18));
}
</style>
