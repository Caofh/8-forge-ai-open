<script setup lang="ts">
import { computed, onMounted, ref, shallowRef } from 'vue'
import { ElMessage } from 'element-plus'
import { Refresh, Search } from '@element-plus/icons-vue'
import { fetchSkillMarketList } from '@/api/skill-market'
import { fetchMcpMarketList } from '@/api/mcp-market'
import { useClientTable } from '@/composables/useClientTable'
import type { McpMarketItem, SkillMarketItem } from '@/types/market'
import SkillMarketTable from './SkillMarketTable.vue'
import McpMarketTable from './McpMarketTable.vue'

/**
 * 插件市场管理（后台的唯一业务页）。
 *
 * 两个 tab 对应两张表、两套接口：
 *   技能 → 8ForgeAi_skill_market（客户端「插件市场 · 技能」）
 *   MCP  → 8ForgeAi_mcp_market  （客户端「插件市场 · MCP」）
 *
 * 权限：整个页面只对 role=1 的超级管理员开放（见 router/index.ts 的守卫）。
 * 组件本身不再判断权限 —— 能渲染出来就说明守卫已经放行，
 * 重复判断只会让「为什么这个按钮是灰的」变得难以追踪。
 *
 * 加载策略：两个 tab 的数据按需加载（切到哪个拉哪个），各自保留搜索词与缓存，
 * 来回切不会重复请求；「刷新」按钮才强制重拉。
 */
type TabKey = 'skill' | 'mcp'

const activeTab = ref<TabKey>('skill')

/* ------------------------------- 技能 ------------------------------- */

const skillRows = shallowRef<SkillMarketItem[]>([])
const skillLoading = ref(false)
const skillLoaded = ref(false)
const skillError = ref('')
const skillKeyword = ref('')

const {
  page: skillPage,
  pageSize: skillPageSize,
  paged: skillPaged,
  total: skillTotal,
} = useClientTable({
  rows: skillRows,
  keyword: skillKeyword,
  searchFields: (row) => [row.skill_key, row.skill_name, row.skill_desc, row.install_type, row.version],
})

/* -------------------------------- MCP ------------------------------- */

const mcpRows = shallowRef<McpMarketItem[]>([])
const mcpLoading = ref(false)
const mcpLoaded = ref(false)
const mcpError = ref('')
const mcpKeyword = ref('')

const {
  page: mcpPage,
  pageSize: mcpPageSize,
  paged: mcpPaged,
  total: mcpTotal,
} = useClientTable({
  rows: mcpRows,
  keyword: mcpKeyword,
  searchFields: (row) => [row.mcp_key, row.mcp_name, row.mcp_desc, row.type, row.command, row.url],
})

/* ------------------------------ 派生状态 ----------------------------- */

const currentLoading = computed(() => (activeTab.value === 'skill' ? skillLoading.value : mcpLoading.value))
const currentError = computed(() => (activeTab.value === 'skill' ? skillError.value : mcpError.value))

/** 上架数量：给运营一个「线上到底有几个能装」的直观数字 */
const skillOnline = computed(() => skillRows.value.filter((row) => row.status === '1').length)
const mcpOnline = computed(() => mcpRows.value.filter((row) => row.status === '1').length)

/* ------------------------------- 加载 ------------------------------- */

async function loadSkills(force = false) {
  if (skillLoading.value) return
  if (skillLoaded.value && !force) return

  skillLoading.value = true
  skillError.value = ''
  try {
    const result = await fetchSkillMarketList()
    skillRows.value = result.list
    skillLoaded.value = true
  } catch (error) {
    skillError.value = error instanceof Error ? error.message : '加载技能列表失败'
    ElMessage.error(skillError.value)
  } finally {
    skillLoading.value = false
  }
}

async function loadMcp(force = false) {
  if (mcpLoading.value) return
  if (mcpLoaded.value && !force) return

  mcpLoading.value = true
  mcpError.value = ''
  try {
    const result = await fetchMcpMarketList()
    mcpRows.value = result.list
    mcpLoaded.value = true
  } catch (error) {
    mcpError.value = error instanceof Error ? error.message : '加载 MCP 列表失败'
    ElMessage.error(mcpError.value)
  } finally {
    mcpLoading.value = false
  }
}

function handleRefresh() {
  if (activeTab.value === 'skill') loadSkills(true)
  else loadMcp(true)
}

function handleTabChange(name: string | number) {
  if (name === 'skill') loadSkills()
  else loadMcp()
}

/**
 * 子组件保存 / 删除后的局部更新：
 * 不重新请求接口，直接把变更落进本地列表 —— 避免「保存成功但表格还是旧值」，
 * 也省掉一次多余的往返（列表数据本来就是接口返回的那条记录）。
 */

/**
 * 按 sort_num 升序、同值按 id 升序重排。
 *
 * 接口 get 的返回就是 `ORDER BY sort_num ASC`，本地新增 / 改排序后必须维持同一个顺序，
 * 否则「刷新一下位置就跳了」—— 运营会以为排序没生效。
 */
function sortBySortNum<T extends { sort_num?: number | string; id: number }>(rows: T[]): T[] {
  return rows.slice().sort((a, b) => {
    const diff = Number(a.sort_num ?? 0) - Number(b.sort_num ?? 0)
    if (diff !== 0) return diff
    return a.id - b.id
  })
}

function upsertSkill(row: SkillMarketItem) {
  const index = skillRows.value.findIndex((item) => item.id === row.id)
  const next = skillRows.value.slice()
  if (index >= 0) next[index] = row
  else next.push(row)
  skillRows.value = sortBySortNum(next)
  skillLoaded.value = true
}

function removeSkill(id: number) {
  skillRows.value = skillRows.value.filter((item) => item.id !== id)
}

function upsertMcp(row: McpMarketItem) {
  const index = mcpRows.value.findIndex((item) => item.id === row.id)
  const next = mcpRows.value.slice()
  if (index >= 0) next[index] = row
  else next.push(row)
  mcpRows.value = sortBySortNum(next)
  mcpLoaded.value = true
}

function removeMcp(id: number) {
  mcpRows.value = mcpRows.value.filter((item) => item.id !== id)
}

onMounted(() => {
  loadSkills()
})
</script>

<template>
  <div class="page">
    <div class="page__head">
      <div>
        <h1 class="page__title">插件市场管理</h1>
        <p class="page__desc">
          维护客户端「插件市场」里可安装的技能与 MCP 服务。这里的改动会直接生效到所有客户端，不需要发版。
        </p>
      </div>

      <div class="page__actions">
        <el-button :icon="Refresh" :loading="currentLoading" @click="handleRefresh">刷新</el-button>
      </div>
    </div>

    <el-tabs v-model="activeTab" class="market-tabs" @tab-change="handleTabChange">
      <el-tab-pane name="skill">
        <template #label>
          <span class="tab-label">
            技能
            <span class="tab-label__count">{{ skillLoaded ? `${skillOnline}/${skillRows.length}` : '-' }}</span>
          </span>
        </template>

        <div class="toolbar">
          <el-input
            v-model="skillKeyword"
            placeholder="搜索 key / 名称 / 描述 / 安装方式 / 版本"
            clearable
            :prefix-icon="Search"
            class="toolbar__search"
          />
          <span class="toolbar__hint">
            共 {{ skillTotal }} 条<span v-if="skillKeyword.trim()">（已过滤）</span>
          </span>
        </div>

        <el-alert
          v-if="currentError"
          :title="currentError"
          type="error"
          show-icon
          :closable="false"
          class="page__error"
        />

        <SkillMarketTable
          v-model:page="skillPage"
          v-model:page-size="skillPageSize"
          :rows="skillPaged"
          :total="skillTotal"
          :loading="skillLoading"
          @saved="upsertSkill"
          @removed="removeSkill"
        />
      </el-tab-pane>

      <el-tab-pane name="mcp">
        <template #label>
          <span class="tab-label">
            MCP
            <span class="tab-label__count">{{ mcpLoaded ? `${mcpOnline}/${mcpRows.length}` : '-' }}</span>
          </span>
        </template>

        <div class="toolbar">
          <el-input
            v-model="mcpKeyword"
            placeholder="搜索 key / 名称 / 描述 / 连接方式"
            clearable
            :prefix-icon="Search"
            class="toolbar__search"
          />
          <span class="toolbar__hint">
            共 {{ mcpTotal }} 条<span v-if="mcpKeyword.trim()">（已过滤）</span>
          </span>
        </div>

        <el-alert
          v-if="currentError"
          :title="currentError"
          type="error"
          show-icon
          :closable="false"
          class="page__error"
        />

        <McpMarketTable
          v-model:page="mcpPage"
          v-model:page-size="mcpPageSize"
          :rows="mcpPaged"
          :total="mcpTotal"
          :loading="mcpLoading"
          @saved="upsertMcp"
          @removed="removeMcp"
        />
      </el-tab-pane>
    </el-tabs>
  </div>
</template>

<style scoped>
.page {
  max-width: 1360px;
  margin: 0 auto;
  padding: 28px 24px 64px;
}

.page__head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 24px;
  margin-bottom: 8px;
}

.page__title {
  margin: 0 0 6px;
  font-size: 21px;
  font-weight: 600;
  color: var(--text-heading);
  letter-spacing: -0.2px;
}

.page__desc {
  margin: 0;
  max-width: 720px;
  font-size: 13px;
  line-height: 1.7;
  color: var(--text-muted);
}

.page__actions {
  flex-shrink: 0;
  padding-top: 4px;
}

.page__error {
  margin-bottom: 12px;
}

.market-tabs {
  margin-top: 4px;
}

.tab-label {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  font-size: 14px;
}

.tab-label__count {
  font-size: 11.5px;
  line-height: 1;
  padding: 3px 6px;
  border-radius: 5px;
  color: var(--text-muted);
  background: rgba(158, 142, 122, 0.12);
  font-variant-numeric: tabular-nums;
}

.toolbar {
  display: flex;
  align-items: center;
  gap: 14px;
  margin: 4px 0 14px;
}

.toolbar__search {
  width: 340px;
  max-width: 100%;
}

.toolbar__hint {
  font-size: 12.5px;
  color: var(--text-muted);
}
</style>
