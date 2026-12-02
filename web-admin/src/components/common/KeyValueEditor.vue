<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { Delete, Plus } from '@element-plus/icons-vue'

/**
 * 键值对编辑器（用于 MCP 的 headers / env）。
 *
 * 两个细节：
 * 1. 空 key 的行不在这里删，只在提交时被过滤掉 —— 否则用户刚点「添加」还没敲
 *    第一个字符，这一行就会自己消失。
 * 2. 支持「粘贴整段 JSON」：线上很多 MCP 文档直接给一段
 *    `{"Authorization": "Bearer xxx"}`，整段粘进来比一行行敲省事得多。
 */
const props = defineProps<{
  modelValue: Record<string, string>
  keyPlaceholder?: string
  valuePlaceholder?: string
  keyMaxlength?: number
  valueMaxlength?: number
}>()

const emit = defineEmits<{
  (e: 'update:modelValue', value: Record<string, string>): void
}>()

interface KvRow {
  key: string
  value: string
}

/** 用「有序的行数组」编辑：对象本身不保证 key 顺序，直接用对象会让行乱跳 */
const localRows = ref<KvRow[]>([])

function toRows(source: Record<string, string> | null | undefined): KvRow[] {
  return Object.entries(source || {}).map(([key, value]) => ({ key, value: String(value) }))
}

watch(
  () => props.modelValue,
  (value) => {
    localRows.value = toRows(value)
  },
  { immediate: true, deep: true },
)

function commit() {
  const next: Record<string, string> = {}
  for (const row of localRows.value) {
    const key = row.key.trim()
    if (!key) continue
    next[key] = row.value
  }
  emit('update:modelValue', next)
}

function addRow() {
  localRows.value = [...localRows.value, { key: '', value: '' }]
}

function removeRow(index: number) {
  const next = localRows.value.slice()
  next.splice(index, 1)
  localRows.value = next
  commit()
}

/** 粘贴整段 JSON 对象；解析失败返回 false，由调用方提示 */
function importFromText(raw: string): boolean {
  const text = raw.trim()
  if (!text) {
    localRows.value = []
    commit()
    return true
  }

  try {
    const parsed = JSON.parse(text)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false
    localRows.value = Object.entries(parsed).map(([key, value]) => ({ key, value: String(value) }))
    commit()
    return true
  } catch {
    return false
  }
}

const rowCount = computed(() => localRows.value.length)

defineExpose({ importFromText })
</script>

<template>
  <div class="kv-editor">
    <div v-for="(row, index) in localRows" :key="index" class="kv-editor__row">
      <el-input
        v-model="row.key"
        :placeholder="keyPlaceholder || '名称'"
        :maxlength="keyMaxlength || 128"
        class="kv-editor__key"
        @change="commit"
        @blur="commit"
      />
      <span class="kv-editor__eq">=</span>
      <el-input
        v-model="row.value"
        :placeholder="valuePlaceholder || '值'"
        :maxlength="valueMaxlength || 500"
        class="kv-editor__value"
        @change="commit"
        @blur="commit"
      />
      <el-button link type="danger" :icon="Delete" @click="removeRow(index)" />
    </div>

    <div class="kv-editor__actions">
      <el-button size="small" :icon="Plus" @click="addRow">添加一项</el-button>
      <span v-if="!rowCount" class="kv-editor__empty">暂未配置</span>
    </div>
  </div>
</template>

<style scoped>
.kv-editor {
  width: 100%;
}

.kv-editor__row {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-bottom: 6px;
}

.kv-editor__key {
  flex: 0 0 38%;
}

.kv-editor__eq {
  flex: 0 0 auto;
  font-size: 12px;
  color: var(--text-muted);
}

.kv-editor__value {
  flex: 1;
  min-width: 0;
}

.kv-editor__actions {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-top: 2px;
}

.kv-editor__empty {
  font-size: 12px;
  color: var(--text-muted);
}
</style>
