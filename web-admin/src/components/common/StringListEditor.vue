<script setup lang="ts">
import { Delete, Plus } from '@element-plus/icons-vue'

/**
 * 字符串数组编辑器（用于 MCP 的 args）。
 *
 * 为什么不用一个「JSON 文本框」：args 最常见的操作是「加一个 -y」「改一个包名」，
 * 用行编辑点两下就完成；让它手写 `["-y","howtocook-mcp"]` 只会制造引号和逗号的语法错误。
 * 需要粘贴整段 JSON 的场景在下面留了「批量导入」入口。
 */
const props = defineProps<{
  modelValue: string[]
  /** 单项最大长度提示（服务端整体上限是 2000 字符） */
  maxlength?: number
  placeholder?: string
}>()

const emit = defineEmits<{
  (e: 'update:modelValue', value: string[]): void
}>()

function update(next: string[]) {
  emit('update:modelValue', next)
}

function addItem() {
  update([...props.modelValue, ''])
}

function removeItem(index: number) {
  const next = props.modelValue.slice()
  next.splice(index, 1)
  update(next)
}

function setItem(index: number, value: string) {
  const next = props.modelValue.slice()
  next[index] = value
  update(next)
}

/**
 * 批量导入：接受两种输入
 *   1. JSON 数组：["-y","howtocook-mcp"]
 *   2. 空格式命令行：-y howtocook-mcp   （按空白切分）
 * 解析失败时什么都不做，由调用方通过 ElMessage 提示。
 */
function importFromText(raw: string): boolean {
  const text = raw.trim()
  if (!text) {
    update([])
    return true
  }

  if (text.startsWith('[')) {
    try {
      const parsed = JSON.parse(text)
      if (!Array.isArray(parsed)) return false
      update(parsed.map((item) => String(item)))
      return true
    } catch {
      return false
    }
  }

  update(text.split(/\s+/).filter(Boolean))
  return true
}

defineExpose({ importFromText })
</script>

<template>
  <div class="list-editor">
    <div v-for="(item, index) in modelValue" :key="index" class="list-editor__row">
      <span class="list-editor__index">{{ index + 1 }}</span>
      <el-input
        :model-value="item"
        :placeholder="placeholder || '参数项'"
        :maxlength="maxlength || 255"
        @update:model-value="(value: string) => setItem(index, value)"
      />
      <el-button link type="danger" :icon="Delete" @click="removeItem(index)" />
    </div>

    <el-button class="list-editor__add" :icon="Plus" size="small" @click="addItem">添加参数</el-button>
  </div>
</template>

<style scoped>
.list-editor {
  width: 100%;
}

.list-editor__row {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 6px;
}

.list-editor__index {
  flex: 0 0 18px;
  font-size: 11.5px;
  color: var(--text-muted);
  text-align: right;
  font-variant-numeric: tabular-nums;
}

.list-editor__add {
  margin-top: 2px;
}
</style>
