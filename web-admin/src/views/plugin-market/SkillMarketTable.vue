<script setup lang="ts">
import { computed, ref } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { Delete, Edit, Plus, View } from '@element-plus/icons-vue'
import {
  removeSkillMarketItem,
  updateSkillMarketStatus,
} from '@/api/skill-market'
import type { SkillMarketItem } from '@/types/market'
import SkillMarketFormDialog from './SkillMarketFormDialog.vue'
import MarketDetailDrawer from './MarketDetailDrawer.vue'

/**
 * 技能列表（表格 + 操作）。
 *
 * 交互约定：
 * - 上下架用开关直接改（只发 status 一个字段，update 接口支持局部更新）；
 *   切换失败要把开关**改回去**，否则界面会显示一个没生效的状态。
 * - 删除是硬删除，二次确认里带上 skill_key —— 光说「确定删除？」很容易删错行。
 * - 「详情」是只读抽屉，用客户端同一份 usage_guide 渲染，方便运营确认线上效果。
 */
const props = defineProps<{
  rows: SkillMarketItem[]
  total: number
  loading: boolean
  page: number
  pageSize: number
}>()

const emit = defineEmits<{
  (e: 'update:page', value: number): void
  (e: 'update:pageSize', value: number): void
  (e: 'saved', row: SkillMarketItem): void
  (e: 'removed', id: number): void
  (e: 'reload'): void
}>()

const formVisible = ref(false)
const editing = ref<SkillMarketItem | null>(null)

const detailVisible = ref(false)
const detailRow = ref<SkillMarketItem | null>(null)

/** 正在切状态的记录 id：用于按行禁用开关，避免连点发出一串请求 */
const statusPendingId = ref<number | null>(null)

/**
 * el-table 的插槽行类型是 element-plus 的 DefaultRow（Record<PropertyKey, any>），
 * 与我们的业务类型不兼容。这里统一在模板入口处收窄：读取字段用的辅助函数直接接收
 * 宽松行，只有真正要构造业务对象时（编辑 / 提交）才转成 SkillMarketItem。
 * 好处是模板里保持干净（不需要层层 as），而写入路径仍然受类型约束。
 */
type TableRow = Record<PropertyKey, any>

const toItem = (row: TableRow) => row as SkillMarketItem

const installTypeText = (row: TableRow) => (row.install_type === 'cmd' ? '指令安装' : 'Zip 包')

function openCreate() {
  editing.value = null
  formVisible.value = true
}

function openEdit(row: TableRow) {
  editing.value = { ...toItem(row) }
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
    await updateSkillMarketStatus(item.id, status)
    emit('saved', { ...item, status })
    ElMessage.success(status === '1' ? '已上架，客户端可见' : '已下架，客户端不再展示')
  } catch (error) {
    // 开关是 `:model-value` 单向绑定的（真值来自 row.status），
    // 请求失败时列表里的那一行没变，开关会自己停在原位 —— 不需要额外回滚逻辑。
    ElMessage.error(error instanceof Error ? error.message : '操作失败')
  } finally {
    statusPendingId.value = null
  }
}

async function handleDelete(row: TableRow) {
  const item = toItem(row)
  try {
    await ElMessageBox.confirm(
      `删除后客户端将无法再安装「${item.skill_name || item.skill_key}」，且无法恢复。确定删除吗？`,
      '删除技能',
      { confirmButtonText: '删除', cancelButtonText: '取消', type: 'warning', confirmButtonClass: 'el-button--danger' },
    )
  } catch {
    return
  }

  try {
    await removeSkillMarketItem(item.id)
    emit('removed', item.id)
    ElMessage.success('已删除')
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : '删除失败')
  }
}

function handleSaved(row: SkillMarketItem) {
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
        技能列表
        <span class="table-card__sub">客户端「插件市场 · 技能」tab 的数据来源</span>
      </div>
      <el-button type="primary" :icon="Plus" @click="openCreate">新增技能</el-button>
    </div>

    <el-table :data="rows" v-loading="loading" stripe row-key="id" class="table">
      <el-table-column label="排序" prop="sort_num" width="72" align="center" />
      <el-table-column label="标识 / 名称" min-width="230">
        <template #default="{ row }">
          <div class="cell-main">
            <span class="cell-title">{{ row.skill_name || '（未命名）' }}</span>
            <span class="cell-key code-text">{{ row.skill_key }}</span>
          </div>
        </template>
      </el-table-column>

      <el-table-column label="描述" min-width="280">
        <template #default="{ row }">
          <span class="cell-desc">{{ row.skill_desc || '—' }}</span>
        </template>
      </el-table-column>

      <el-table-column label="安装方式" width="150">
        <template #default="{ row }">
          <el-tag size="small" :type="row.install_type === 'cmd' ? 'warning' : 'info'" effect="plain">
            {{ installTypeText(row) }}
          </el-tag>
          <div class="cell-sub code-text" :title="row.install_type === 'cmd' ? row.install_command : row.download_url">
            {{ row.install_type === 'cmd' ? row.install_command || '（未填写指令）' : row.download_url || '（未填写地址）' }}
          </div>
        </template>
      </el-table-column>

      <el-table-column label="版本" prop="version" width="96">
        <template #default="{ row }">
          <span class="code-text">{{ row.version || '—' }}</span>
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
          <p>还没有技能</p>
          <el-button type="primary" plain size="small" @click="openCreate">新增第一个技能</el-button>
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

    <SkillMarketFormDialog
      v-model="formVisible"
      :item="editing"
      @saved="handleSaved"
      @reload="emit('reload')"
    />

    <MarketDetailDrawer v-model="detailVisible" kind="skill" :skill="detailRow" />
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

.cell-sub {
  margin-top: 3px;
  font-size: 11.5px;
  color: var(--text-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 150px;
}

.cell-time {
  font-size: 12px;
  color: var(--text-muted);
  font-variant-numeric: tabular-nums;
}

.row-actions {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-wrap: nowrap;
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
