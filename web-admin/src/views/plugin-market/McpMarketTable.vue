<script setup lang="ts">
import { computed, ref } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { Delete, Edit, Plus, View } from '@element-plus/icons-vue'
import { removeMcpMarketItem, updateMcpMarketStatus } from '@/api/mcp-market'
import type { McpMarketItem } from '@/types/market'
import McpMarketFormDialog from './McpMarketFormDialog.vue'
import MarketDetailDrawer from './MarketDetailDrawer.vue'

/**
 * MCP 列表（表格 + 操作）。
 *
 * 表格里刻意把「连接摘要」单独占一列：MCP 装完能不能用，全看 command / args / url 这几项，
 * 运营一眼要能看出「这条是 stdio 还是一条远程 http」，而不是点进编辑才知道。
 */
const props = defineProps<{
  rows: McpMarketItem[]
  total: number
  loading: boolean
  page: number
  pageSize: number
}>()

const emit = defineEmits<{
  (e: 'update:page', value: number): void
  (e: 'update:pageSize', value: number): void
  (e: 'saved', row: McpMarketItem): void
  (e: 'removed', id: number): void
  (e: 'reload'): void
}>()

const formVisible = ref(false)
const editing = ref<McpMarketItem | null>(null)

const detailVisible = ref(false)
const detailRow = ref<McpMarketItem | null>(null)

const statusPendingId = ref<number | null>(null)

/**
 * el-table 的插槽行类型是 element-plus 的 DefaultRow，与业务类型不兼容。
 * 读取字段的辅助函数直接收宽松行，真正构造业务对象时（编辑 / 删除 / 切状态）
 * 再用 toItem 收窄，模板里就不用到处写 as。
 */
type TableRow = Record<PropertyKey, any>

const toItem = (row: TableRow) => row as McpMarketItem

/** 连接摘要：stdio 显示「命令 + 参数」，http/sse 显示 url */
function connectionSummary(row: TableRow): string {
  if (row.type === 'stdio') {
    const args = Array.isArray(row.args) ? row.args : []
    return [row.command, ...args].filter(Boolean).join(' ') || '（未配置启动命令）'
  }
  return row.url || '（未配置服务地址）'
}

const envCount = (row: TableRow) => Object.keys(row.env || {}).length
const headerCount = (row: TableRow) => Object.keys(row.headers || {}).length

function openCreate() {
  editing.value = null
  formVisible.value = true
}

function openEdit(row: TableRow) {
  const item = toItem(row)
  editing.value = {
    ...item,
    args: Array.isArray(item.args) ? [...item.args] : [],
    headers: { ...(item.headers || {}) },
    env: { ...(item.env || {}) },
  }
  formVisible.value = true
}

function openDetail(row: TableRow) {
  detailRow.value = toItem(row)
  detailVisible.value = true
}

async function handleStatusChange(row: TableRow, next: string | number | boolean) {
  const item = toItem(row)
  const status = next ? '1' : '0'
  if (status === item.status) return

  statusPendingId.value = item.id
  try {
    await updateMcpMarketStatus(item.id, status)
    emit('saved', { ...item, status })
    ElMessage.success(status === '1' ? '已上架，客户端可见' : '已下架，客户端不再展示')
  } catch (error) {
    // 开关是单向绑定（真值来自 row.status），失败时它自己停在原位
    ElMessage.error(error instanceof Error ? error.message : '操作失败')
  } finally {
    statusPendingId.value = null
  }
}

async function handleDelete(row: TableRow) {
  const item = toItem(row)
  try {
    await ElMessageBox.confirm(
      `删除后客户端将无法再安装「${item.mcp_name || item.mcp_key}」，已安装的用户不受影响。确定删除吗？`,
      '删除 MCP',
      { confirmButtonText: '删除', cancelButtonText: '取消', type: 'warning' },
    )
  } catch {
    return
  }

  try {
    await removeMcpMarketItem(item.id)
    emit('removed', item.id)
    ElMessage.success('已删除')
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : '删除失败')
  }
}

function handleSaved(row: McpMarketItem) {
  emit('saved', row)
  formVisible.value = false
}

/**
 * el-pagination 的 pager-count 只接受 5~21 的奇数（传其它值组件会警告并回落默认值）。
 * 页码很少时不传这个 prop，让组件按默认值自己收敛 —— 比手工算一个合法奇数更稳。
 */
const pagerCount = computed(() => (props.total / props.pageSize > 7 ? 7 : undefined))
</script>

<template>
  <div class="table-card">
    <div class="table-card__head">
      <div class="table-card__meta">
        MCP 列表
        <span class="table-card__sub">客户端「插件市场 · MCP」tab 的数据来源</span>
      </div>
      <el-button type="primary" :icon="Plus" @click="openCreate">新增 MCP</el-button>
    </div>

    <el-table :data="rows" v-loading="loading" stripe row-key="id" class="table">
      <el-table-column label="排序" prop="sort_num" width="72" align="center" />
      <el-table-column label="标识 / 名称" min-width="210">
        <template #default="{ row }">
          <div class="cell-main">
            <span class="cell-title">{{ row.mcp_name || row.mcp_key }}</span>
            <span class="cell-key code-text">{{ row.mcp_key }}</span>
          </div>
        </template>
      </el-table-column>

      <el-table-column label="描述" min-width="240">
        <template #default="{ row }">
          <span class="cell-desc">{{ row.mcp_desc || '—' }}</span>
        </template>
      </el-table-column>

      <el-table-column label="连接" min-width="250">
        <template #default="{ row }">
          <div class="cell-conn">
            <el-tag size="small" effect="plain" :type="row.type === 'stdio' ? 'info' : 'success'">
              {{ row.type }}
            </el-tag>
            <span class="cell-conn__cmd code-text" :title="connectionSummary(row)">
              {{ connectionSummary(row) }}
            </span>
          </div>
          <div v-if="envCount(row) || headerCount(row)" class="cell-sub">
            <span v-if="envCount(row)">env {{ envCount(row) }} 项</span>
            <span v-if="headerCount(row)" class="cell-sub__sep">headers {{ headerCount(row) }} 项</span>
          </div>
        </template>
      </el-table-column>

      <el-table-column label="上架" width="82" align="center">
        <template #default="{ row }">
          <el-switch
            :model-value="row.status === '1'"
            :loading="statusPendingId === row.id"
            inline-prompt
            active-text="上"
            inactive-text="下"
            @change="(value: string | number | boolean) => handleStatusChange(row, value)"
          />
        </template>
      </el-table-column>

      <el-table-column label="更新时间" width="152">
        <template #default="{ row }">
          <span class="cell-time">{{ row.update_time || '—' }}</span>
        </template>
      </el-table-column>

      <el-table-column label="操作" width="196" fixed="right" class-name="col-actions">
        <template #default="{ row }">
          <div class="row-actions">
            <el-button link type="primary" :icon="View" @click="openDetail(row)">详情</el-button>
            <el-button link type="primary" :icon="Edit" @click="openEdit(row)">编辑</el-button>
            <el-button link type="danger" :icon="Delete" @click="handleDelete(row)">删除</el-button>
          </div>
        </template>
      </el-table-column>

      <template #empty>
        <div class="table-empty">
          <p>还没有 MCP 服务</p>
          <el-button type="primary" plain size="small" @click="openCreate">新增第一个 MCP</el-button>
        </div>
      </template>
    </el-table>

    <div class="table-card__foot">
      <el-pagination
        :current-page="page"
        :page-size="pageSize"
        :page-sizes="[10, 20, 50, 100]"
        :total="total"
        :pager-count="pagerCount"
        layout="total, sizes, prev, pager, next"
        background
        @update:current-page="(value: number) => emit('update:page', value)"
        @update:page-size="(value: number) => emit('update:pageSize', value)"
      />
    </div>

    <McpMarketFormDialog
      v-model="formVisible"
      :item="editing"
      @saved="handleSaved"
      @reload="emit('reload')"
    />

    <MarketDetailDrawer v-model="detailVisible" kind="mcp" :mcp="detailRow" />
  </div>
</template>

<style scoped>
.table-card {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  box-shadow: var(--shadow-card);
  overflow: hidden;
}

.table-card__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 16px 18px;
  border-bottom: 1px solid var(--border);
}

.table-card__meta {
  font-size: 14px;
  font-weight: 600;
  color: var(--text-heading);
}

.table-card__sub {
  margin-left: 8px;
  font-size: 12px;
  font-weight: 400;
  color: var(--text-muted);
}

.table {
  width: 100%;
}

.cell-main {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}

.cell-title {
  font-size: 13.5px;
  font-weight: 600;
  color: var(--text-heading);
}

.cell-key {
  font-size: 12px;
  color: var(--text-muted);
}

.cell-desc {
  display: -webkit-box;
  -webkit-line-clamp: 2;
  line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  font-size: 12.5px;
  line-height: 1.6;
  color: var(--text-secondary);
}

.cell-conn {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.cell-conn__cmd {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.cell-sub {
  margin-top: 4px;
  font-size: 11.5px;
  color: var(--text-muted);
}

.cell-sub__sep {
  margin-left: 8px;
}

.cell-time {
  font-size: 12px;
  color: var(--text-muted);
  font-variant-numeric: tabular-nums;
}

.row-actions {
  display: flex;
  align-items: center;
  gap: 2px;
}

.table-empty {
  padding: 34px 0;
  text-align: center;
  color: var(--text-muted);
  font-size: 13px;
}

.table-empty p {
  margin: 0 0 10px;
}

.table-card__foot {
  display: flex;
  justify-content: flex-end;
  padding: 14px 18px;
  border-top: 1px solid var(--border);
}
</style>
